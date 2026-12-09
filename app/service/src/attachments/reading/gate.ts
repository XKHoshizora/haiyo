import type { FastifyBaseLogger } from "fastify";
import { CHILD_MEMORY_BYTES, childScript, runChild, type ChildJob, type ChildOutcome, type Launcher } from "./launch.ts";
import { storedZip } from "./zip.ts";

/**
 * Whether reading what people send is on (design 2026-12-09 §3, "The start-up check, and failing closed"). The service runs this
 * once when it starts (`startReading`); until it has passed, and whenever it did not, reading is off and `read_file` answers Word,
 * Excel, PowerPoint and old-encoding files as before. On Linux three steps run with the real launcher, in order:
 *
 *   1. a known-good job (a tiny .docx built here) returns its expected text — the child starts and its modules load under the limit;
 *   2. the child reports its address-space limit from /proc/self/limits and it equals what was asked — the limit is in force;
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
    } catch {
      return { how: "died" };
    }
  };
  const off = (reason: string): false => {
    start.log.warn({ reason }, "reading what people send is off");
    return false;
  };

  const knownGood = async (launcher: Launcher): Promise<boolean> => {
    const got = await attempt(launcher, { kind: "office", from: 0, chars: 1000 }, knownGoodDocx());
    return got.how === "answered" && got.header.ok === true && got.header.end === true && got.body.toString("utf8") === KNOWN_GOOD_TEXT;
  };

  if (env.READING_UNBOUNDED === "1") {
    if (env.NODE_ENV === "production") return off("READING_UNBOUNDED is refused in production");
    const launcher = { limited: false, script };
    if (!(await knownGood(launcher))) return off("the child failed to start");
    current = launcher;
    start.log.warn("reading what people send is on WITHOUT a memory limit (READING_UNBOUNDED, tests only)");
    return true;
  }
  if (platform !== "linux") return off(`the limit does not work: no address-space limit on ${platform}`);

  const launcher = { limited: true, script };
  if (!(await knownGood(launcher))) return off("the child failed to start");
  const limits = await attempt(launcher, { kind: "limits" });
  if (limits.how !== "answered" || limits.header.ok !== true || limits.header.limit !== CHILD_MEMORY_BYTES) return off("the limit does not work: the child is not under it");
  // Only the child's own word that an allocation was refused shows the limit stopped it. A child that died says nothing of why: it
  // may not have started, or been killed for the container's memory (an OOM killer's SIGKILL looks like any other) — reading stays off.
  const alloc = await attempt(launcher, { kind: "alloc", upTo: CHILD_MEMORY_BYTES + PAST_THE_LIMIT });
  const refused = alloc.how === "answered" && alloc.header.ok === false && alloc.header.code === "memory";
  if (!refused) return off(`the limit does not work: memory past it was not refused by the limit (the child ${alloc.how === "answered" ? "got it" : alloc.how})`);
  current = launcher;
  start.log.info({ limitBytes: CHILD_MEMORY_BYTES }, "reading what people send is on");
  return true;
}
