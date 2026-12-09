import type { FastifyBaseLogger } from "fastify";
import { existsSync } from "node:fs";
import path from "node:path";
import { CHILD_MEMORY_BYTES, childScript, errorCode, LIMIT_REFUSED_EXIT, runChild, type ChildJob, type ChildOutcome, type Launcher } from "./launch.ts";
import { storedZip } from "./zip.ts";

/**
 * Whether reading what people send is on (design 2026-12-09 §3, "The start-up check, and failing closed"). The service runs this
 * once when it starts (`startReading`); until it has passed, and whenever it did not, reading is off and `read_file` answers Word,
 * Excel, PowerPoint and old-encoding files as before. On Linux three steps run with the real launcher, in order:
 *
 *   1. a known-good job (a tiny .docx built here) returns its expected text — the child starts and its modules load under the limit;
 *   2. the child reports its data limit (`RLIMIT_DATA`, launch.ts) from /proc/self/limits and it equals what was asked — the limit is in force;
 *   3. a job taking memory up to the limit and 128 MiB more answers that an allocation was refused — bounded by the limit step 2
 *      verified. Anything else fails closed: a child that did not start, died (a container's OOM kill among them) or got the memory.
 *
 * Anywhere else (Windows, where development runs; macOS) there is no such limit: off. Tests may opt in with `READING_UNBOUNDED=1`
 * — step 1 only, no limit — which `NODE_ENV=production` refuses.
 */

/** What the known-good job must return. */
export const KNOWN_GOOD_TEXT = "Haiyo 读取自检\n";

/** The known-good job's file: a .docx of one paragraph, `KNOWN_GOOD_TEXT` without its line break. */
export function knownGoodDocx(): Buffer {
  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    `<w:p><w:r><w:t>${KNOWN_GOOD_TEXT.trimEnd()}</w:t></w:r></w:p>` +
    "</w:body></w:document>";
  return storedZip([{ name: "word/document.xml", data: new TextEncoder().encode(xml) }]);
}

/** Memory the third step asks for beyond the limit. */
const PAST_THE_LIMIT = 128 * 1024 * 1024;

export interface ReadingStart {
  log: Pick<FastifyBaseLogger, "info" | "warn">;
  /** Default `process.env`: `READING_UNBOUNDED`, `NODE_ENV`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Default the child beside launch.ts (`childScript`). */
  script?: string;
  /** How a step's child is run; default `runChild`. Tests inject what a child would answer. */
  run?: (launcher: Launcher, job: ChildJob, bytes: Uint8Array) => Promise<ChildOutcome>;
}

let current: Launcher | null = null;

/** How reading children are started now; null: reading is off. */
export const readingLauncher = (): Launcher | null => current;

/** Runs the start-up check and turns reading on or leaves it off (logged either way, with which step failed). True: on. */
export async function startReading(start: ReadingStart): Promise<boolean> {
  current = null;
  const env = start.env ?? process.env;
  const platform = start.platform ?? process.platform;
  const script = start.script ?? childScript();
  const run = start.run ?? ((launcher, job, bytes) => runChild(launcher, job, bytes, new AbortController().signal));
  const attempt = async (launcher: Launcher, job: ChildJob, bytes: Uint8Array = Buffer.alloc(0)): Promise<ChildOutcome> => {
    try {
      return await run(launcher, job, bytes);
    } catch (err) {
      return { how: "died", why: `spawn ${errorCode(err)}` };
    }
  };
  const off = (reason: string): false => {
    start.log.warn({ reason }, "reading what people send is off");
    return false;
  };

  /** Null when the known-good job returned its text; else why the child did not, for "the child failed to start: …". */
  const knownGood = async (launcher: Launcher): Promise<string | null> => {
    // The entry the build has beside this module (child.js in dist, child.ts in the sources): its name only, never a path.
    if (!existsSync(launcher.script)) return `its entry file is not there (${path.basename(launcher.script)})`;
    const got = await attempt(launcher, { kind: "office", from: 0, chars: 1000 }, knownGoodDocx());
    if (got.how === "answered" && got.header.ok === true && got.header.end === true && got.body.toString("utf8") === KNOWN_GOOD_TEXT) return null;
    return notStarted(got, launcher.limited);
  };

  if (env.READING_UNBOUNDED === "1") {
    if (env.NODE_ENV === "production") return off("READING_UNBOUNDED is refused in production");
    const launcher = { limited: false, script };
    const failed = await knownGood(launcher);
    if (failed !== null) return off(`the child failed to start: ${failed}`);
    current = launcher;
    start.log.warn("reading what people send is on WITHOUT a memory limit (READING_UNBOUNDED, tests only)");
    return true;
  }
  if (platform !== "linux") return off(`the limit does not work: no data limit on ${platform}`);

  const launcher = { limited: true, script };
  const failed = await knownGood(launcher);
  if (failed !== null) return off(`the child failed to start: ${failed}`);
  const limits = await attempt(launcher, { kind: "limits" });
  if (limits.how !== "answered" || limits.header.ok !== true || limits.header.limit !== CHILD_MEMORY_BYTES) {
    const seen = limits.how !== "answered" ? `the child ${ended(limits)}` : typeof limits.header.limit === "number" ? `its limit is ${limits.header.limit} bytes` : "it reports no limit";
    return off(`the limit does not work: the child is not under it (${seen})`);
  }
  // Only the child's own word that an allocation was refused shows the limit stopped it. A child that died says nothing of why: it
  // may not have started, or been killed for the container's memory (an OOM killer's SIGKILL looks like any other) — reading stays off.
  const alloc = await attempt(launcher, { kind: "alloc", upTo: CHILD_MEMORY_BYTES + PAST_THE_LIMIT });
  const refused = alloc.how === "answered" && alloc.header.ok === false && alloc.header.code === "memory";
  if (!refused) return off(`the limit does not work: memory past it was not refused by the limit (the child ${alloc.how === "answered" ? "got it" : ended(alloc)})`);
  current = launcher;
  start.log.info({ limitBytes: CHILD_MEMORY_BYTES }, "reading what people send is on");
  return true;
}

/** How a child that did not answer ended, in a few words: the deadline, or its `why` (launch.ts). */
function ended(got: Exclude<ChildOutcome, { how: "answered" }>): string {
  return got.how === "timeout" ? "did not answer in time" : `died: ${got.why}`;
}

/**
 * Why the known-good job did not return its text, told apart so that the log says which part of the start failed: the program
 * (`sh`, or `node` when not limited) could not be started; the shell could not set a limit or could not run node; node refused its
 * flags (exit 9, Node's "invalid argument"); node ended on a signal before it answered (V8 aborts when it cannot reserve its memory,
 * and a kill from outside is a signal too); the child's own code did not load (the error's code: `ERR_ACCESS_DENIED` for a path
 * the permission flags do not grant, `ERR_MODULE_NOT_FOUND`); or it answered, wrongly. No path and nothing of the child's output.
 */
export function notStarted(got: ChildOutcome, limited: boolean): string {
  if (got.how === "timeout") return "it did not answer in time";
  if (got.how === "answered") {
    const { header } = got;
    if (header.ok === false && header.code === "load") {
      const code = typeof header.error === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(header.error) ? header.error : "error";
      return `its code did not load (${code})`;
    }
    return "it answered, but not the known-good file's text";
  }
  const { why } = got;
  if (why.startsWith("spawn ")) return `${limited ? "sh" : "node"} could not be started (${why.slice(6)})`;
  if (limited && why === `exit ${LIMIT_REFUSED_EXIT}`) return `sh could not set the limits (${why})`;
  if (limited && (why === "exit 126" || why === "exit 127")) return `sh could not run node (${why})`;
  if (why === "exit 9") return "node refused its flags (exit 9)";
  if (why.startsWith("signal ")) return `node ended on ${why.slice(7)} before it answered`;
  return `it ended before it answered (${why})`;
}
