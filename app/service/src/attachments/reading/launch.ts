import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BLOB_READ_TIMEOUT_MS } from "../../agents/context.ts";
import type { ReadCode } from "./zip.ts";

/**
 * The reading child, from the service's side (design 2026-12-09 §3): one fresh `node` process per call, started with an empty
 * environment, a V8 heap ceiling, Node's permission flags (it may read its own code and nothing else) and — where the start-up
 * check (gate.ts) showed the OS limit works — `ulimit` on its writable memory, CPU time and file writes. It is given one job and the
 * file's bytes on stdin and answers one header line and at most a page of text on stdout; its stderr goes nowhere, so a parser's
 * warning that quotes the document is never seen. It is killed at a deadline or when the tool call aborts. One runs at a time per
 * service process, a few calls wait, and nothing the child says is trusted beyond the header's shape (extract).
 */

/**
 * The child's memory ceiling, the design's 1 GiB target, as `RLIMIT_DATA` (`ulimit -d`): the private writable memory it may map —
 * what can become resident beside the `node` binary's own code. Not `RLIMIT_AS` (`ulimit -v`), the design's first choice: address
 * space counts what Node only reserves (V8's code range, glibc's 64 MiB arena per thread that mallocs, every thread's stack), near
 * 1 GiB before the first line of the child runs — under a 1 GiB `-v` node does not start, the likeliest reason the acceptance site
 * logged "the child failed to start". The kernel (Linux ≥ 4.7) refuses an `mmap`, `brk` or `mprotect` that would
 * take the data mappings past this, so an allocation past it fails in the child — which the start-up check's third step shows.
 */
export const CHILD_MEMORY_BYTES = 1024 * 1024 * 1024;
/** The child's V8 heap in MiB: only the earlier, cleaner failure — buffers live outside it. */
export const CHILD_HEAP_MB = 256;
/** CPU seconds the child may use (`ulimit -t`). */
export const CHILD_CPU_SECONDS = 20;
/** A child is killed this long after it was started: the figure the context gives a blob (agents/context.ts). */
export const CHILD_DEADLINE_MS = BLOB_READ_TIMEOUT_MS;
/** Calls that may wait for the one child at a time; one more is answered busy at once. */
export const WAITING_MAX = 4;
/** What the parent reads of a child's stdout at most, from byte zero: a page is about 36 KB at most. */
// (… and 64 bytes for the header's `kind`, added 2026-12-22: the page a call may ask for is as large as it was.)
export const CHILD_OUTPUT_MAX_BYTES = 64 * 1024 + 64;
/** The same for a whole table read for our own code (`raw`, page.ts `readTable`): it goes to the making worker as bytes, and nothing here looks at it. */
export const TABLE_OUTPUT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * One job for the child; `bytes`, the length of what follows the job's line on stdin, is added when it is sent. `raw`: a workbook's cells for
 * our own code (xlsx.ts), of which up to `TABLE_OUTPUT_MAX_BYTES` are read.
 */
export type ChildJob =
  | { kind: "office"; from: number; chars: number; raw?: true; view?: true }
  | { kind: "text"; from: number; chars: number; complete: boolean; raw?: true }
  | { kind: "limits" }
  | { kind: "alloc"; upTo: number };

/** How a child ended, as the parent saw it. */
export type ChildOutcome =
  /** It wrote a header line that is a JSON object, then `body`, and exited. */
  | { how: "answered"; header: Record<string, unknown>; body: Buffer }
  /**
   * It ended without a header that parses, was killed by anything but our deadline, or wrote more than `CHILD_OUTPUT_MAX_BYTES`.
   * `why`, for the log only (never the child's words): `spawn <code>` (the program could not be started), `signal <name>`,
   * `exit <n>`, `too much output`, `no header`, `a header that is not JSON`, `a header that is not an object`.
   */
  | { how: "died"; why: string }
  /** Killed at the deadline. */
  | { how: "timeout" };

/** How children are started: under the OS limit (`limited`) or not (tests only, gate.ts), and which script. */
export interface Launcher {
  limited: boolean;
  script: string;
}

/**
 * The child's entry beside this module: `child.js` in the build (dist/attachments/reading), `child.ts` when the service runs from
 * its sources (tests: Node strips the types).
 */
export function childScript(): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), `child${path.extname(here)}`);
}

/** The packages the child loads (its parsers' and `stripUnsafeText`'s): the folders they come from are what it may read beside its code. */
export const CHILD_PACKAGES = ["chardet", "zod"] as const;

/**
 * What the child may read (Node's `--allow-fs-read`): the tree of the script's code (`dist`, or `src` in tests — two levels up from
 * attachments/reading), the service's package.json (its module type), and the `node_modules` folders Node's resolver looks in for
 * the child's packages — each folder from the service's up to the one that holds the package, since a look into a folder it may not
 * read fails rather than moves on — each also as its real path (a linked folder is read through its target). On Linux also
 * `/proc/self/limits`, which the start-up check asks the child to report. In the image: `/app/service/dist`,
 * `/app/service/package.json`, `/app/service/node_modules`.
 */
export function readablePaths(script: string, platform: NodeJS.Platform = process.platform): string[] {
  const code = path.resolve(path.dirname(script), "..", "..");
  const service = path.dirname(code);
  const out = new Set<string>([code, path.join(service, "package.json")]);
  for (const name of CHILD_PACKAGES) {
    for (let dir = service; ; ) {
      const folder = path.join(dir, "node_modules");
      out.add(folder);
      if (existsSync(path.join(folder, name, "package.json"))) break;
      const up = path.dirname(dir);
      if (up === dir) break; // not installed: the child fails to start, which the start-up check reports
      dir = up;
    }
  }
  for (const p of [...out]) out.add(realpathOr(p));
  if (platform === "linux") out.add("/proc/self/limits");
  return [...out];
}

function realpathOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * The exit status of the shell when it could not set a limit: 125, the status wrappers such as `env` and `timeout` give for their own
 * failure — Node never exits with it, so the start-up check can tell it from the child's end. (An `exec` that fails is 126 or 127.)
 */
export const LIMIT_REFUSED_EXIT = 125;

/** The shell line that sets the limits and then becomes the child (`exec`): `$0` and `$@` are its arguments, never interpolated. */
export const LIMIT_LINE = `ulimit -d ${CHILD_MEMORY_BYTES / 1024} && ulimit -t ${CHILD_CPU_SECONDS} && ulimit -f 0 || exit ${LIMIT_REFUSED_EXIT}; exec "$0" "$@"`;

/** The program and arguments that start a child: `node` with its flags, through `sh` and `LIMIT_LINE` when `limited`. */
export function childCommand(launcher: Launcher, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  const node = [
    `--max-old-space-size=${CHILD_HEAP_MB}`,
    "--permission",
    ...readablePaths(launcher.script, platform).map((p) => `--allow-fs-read=${p}`),
    launcher.script,
  ];
  return launcher.limited ? { file: "/bin/sh", args: ["-c", LIMIT_LINE, process.execPath, ...node] } : { file: process.execPath, args: node };
}

/** The child's environment and place: nothing of the service's (no database address, key or blob store), at the file system's root. */
export function childOptions(): { env: Record<string, string>; cwd: string; stdio: ["pipe", "pipe", "ignore"]; windowsHide: true } {
  return { env: {}, cwd: path.parse(process.execPath).root, stdio: ["pipe", "pipe", "ignore"], windowsHide: true };
}

/** The child wrote more than is read of it. */
const TOO_MUCH = "too much output";

let started = 0;
// Test seam: Check that rejected inputs never start an extraction child.
export const childrenStarted = (): number => started;

/**
 * Runs `job` in a fresh child with `bytes` on stdin and waits until it is gone. Killed at `deadlineMs` after it was started
 * (`timeout`) or when `signal` aborts (then this rejects with the signal's reason, once the child is gone). Its output is read up
 * to `CHILD_OUTPUT_MAX_BYTES` (`TABLE_OUTPUT_MAX_BYTES`); more is `died`.
 */
export function runChild(launcher: Launcher, job: ChildJob, bytes: Uint8Array, signal: AbortSignal, deadlineMs: number = CHILD_DEADLINE_MS): Promise<ChildOutcome> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const { file, args } = childCommand(launcher);
  const most = "raw" in job && job.raw ? TABLE_OUTPUT_MAX_BYTES : CHILD_OUTPUT_MAX_BYTES;
  return new Promise<ChildOutcome>((resolve, reject) => {
    started++;
    const child = spawn(file, args, childOptions());
    const chunks: Buffer[] = [];
    let size = 0;
    let ending: "timeout" | "aborted" | "overflow" | null = null;
    const kill = (why: "timeout" | "aborted" | "overflow") => {
      ending ??= why;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => kill("timeout"), deadlineMs);
    const onAbort = () => kill("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (ending !== null) return;
      size += chunk.length;
      if (size > most) return kill("overflow");
      chunks.push(chunk);
    });
    // A child that is gone before it read its input: the write fails, and how it ended says the rest.
    child.stdin.on("error", () => {});
    let spawnError: string | null = null;
    child.on("error", (err: NodeJS.ErrnoException) => {
      spawnError ??= errorCode(err);
    });
    child.on("close", (code: number | null, killedBy: NodeJS.Signals | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      if (ending === "aborted") return reject(signal.reason);
      if (ending === "timeout") return resolve({ how: "timeout" });
      const died = (why: string) => resolve({ how: "died", why });
      if (ending === "overflow") return died(TOO_MUCH);
      if (spawnError !== null) return died(`spawn ${spawnError}`);
      // The header ends at the first newline, but the page that follows it has no end mark of its own. Even a complete
      // header and readable bytes can be the beginning of a longer page when the child ran out of memory or was killed.
      // Only a clean exit tells us the page is all there. A refusal written by the reader exits cleanly too.
      if (killedBy !== null) return died(`signal ${killedBy}`);
      if (code !== 0) return died(code === null ? "no exit status" : `exit ${code}`);
      const out = Buffer.concat(chunks);
      const line = out.indexOf(0x0a);
      if (line < 0) return died("no header");
      let header: unknown;
      try {
        header = JSON.parse(out.subarray(0, line).toString("utf8"));
      } catch {
        return died("a header that is not JSON");
      }
      if (typeof header !== "object" || header === null || Array.isArray(header)) return died("a header that is not an object");
      resolve({ how: "answered", header: header as Record<string, unknown>, body: out.subarray(line + 1) });
    });
    child.stdin.end(Buffer.concat([Buffer.from(`${JSON.stringify({ ...job, bytes: bytes.length })}\n`), bytes]));
  });
}

/** An error's code (`ENOENT`, `ERR_ACCESS_DENIED`) or else its name, when it is a plain identifier; else `error`. Never its message. */
export function errorCode(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown } | null;
  for (const v of [e?.code, e?.name]) if (typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v)) return v;
  return "error";
}

/** Why a file was not read: the child's own reasons (zip.ts `ReadCode`), the deadline, or a failure of ours. */
export type ReadFailure = ReadCode | "timeout" | "failed";
/** `markdown`: a Word document as Markdown, which only a person's view asks for (`view`). */
export type ReadKind = "docx" | "xlsx" | "pptx" | "text" | "markdown";
/** `pictures`: an Office file that holds pictures or charts, of which the text says nothing. */
export type Extracted = { ok: true; kind: ReadKind; text: string; end: boolean; pictures?: true } | { ok: false; code: ReadFailure };
export type ExtractedBytes = { ok: true; kind: ReadKind; body: Buffer; end: boolean; pictures?: true } | { ok: false; code: ReadFailure };

const CHILD_CODES: ReadonlySet<string> = new Set<ReadCode>(["too_big", "damaged", "not_document", "encoding"]);

/**
 * Runs `job` in a child and reads its answer, trusting nothing beyond its shape: a header `{ ok: true, kind, end, pictures? }` and UTF-8 text, or
 * `{ ok: false, code }` with a code the child has; anything else — and a child that died or wrote too much — is `failed` (a failure of
 * ours: nothing is kept, so the next call tries again). Killed at the deadline: `timeout`. Rejects with the signal's reason when the
 * call aborts, once the child is gone.
 */
export async function extract(launcher: Launcher, job: ChildJob, bytes: Uint8Array, signal: AbortSignal): Promise<Extracted> {
  const got = await extractBytes(launcher, job, bytes, signal);
  if (!got.ok) return got;
  const { body, ...rest } = got;
  try {
    return { ...rest, text: new TextDecoder("utf-8", { fatal: true }).decode(body) };
  } catch {
    return { ok: false, code: "failed" };
  }
}

/** The same with the text as the child's own bytes, not looked at: a whole table for the making worker (page.ts `readTable`). */
export async function extractBytes(launcher: Launcher, job: ChildJob, bytes: Uint8Array, signal: AbortSignal): Promise<ExtractedBytes> {
  const got = await runChild(launcher, job, bytes, signal);
  if (got.how === "timeout") return { ok: false, code: "timeout" };
  const failed = { ok: false, code: "failed" } as const;
  if (got.how === "died") return "raw" in job && job.raw && got.why === TOO_MUCH ? { ok: false, code: "too_big" } : failed;
  const { header, body } = got;
  if (header.ok === false) return typeof header.code === "string" && CHILD_CODES.has(header.code) ? { ok: false, code: header.code as ReadCode } : failed;
  if (header.ok !== true || typeof header.end !== "boolean") return failed;
  const kind = header.kind;
  if (kind !== "docx" && kind !== "xlsx" && kind !== "pptx" && kind !== "text" && !(kind === "markdown" && "view" in job && job.view === true)) return failed;
  if (job.kind !== (kind === "text" ? "text" : "office")) return failed;
  return { ok: true, kind, body, end: header.end, ...(header.pictures === true ? { pictures: true } : {}) };
}

// --- the one child at a time -------------------------------------------------------------------------------------------

/** The child slot a call holds: `waited` when it queued for it. Released exactly once (more calls do nothing). */
export interface Slot {
  waited: boolean;
  release(): void;
}

let running: "agent" | { abort?: () => void; view: boolean } | null = null;
const queue: Array<{ hand: (slot: Slot) => void }> = [];
/**
 * Those that wait without any Agent waiting for them: uploads' previews behind a running preview (three files sent together), never behind
 * an Agent; and people's views behind everybody. They are no part of `queue`, so an Agent finds the places it always had (`callsWaiting`).
 */
const previews: Array<{ hand: (slot: Slot | null) => void; abort: () => void; view: boolean }> = [];
// While a preview stops, its successor already has the place of the running Agent. Four more may still wait.
export const callsWaiting = (): number => (running === "agent" ? queue.length : Math.max(0, queue.length - 1));

/** An Agent's read is here: the uploads' previews that wait get none (their two seconds are not spent behind an Agent); a view goes on waiting. */
function dropWaitingPreviews(): void {
  for (const waiting of previews.splice(0)) {
    if (waiting.view) previews.push(waiting);
    else waiting.hand(null);
  }
}

/**
 * The slot for an upload's preview, which is disposable: at once when the slot is free; after the previews before it when a preview
 * runs and no Agent waits (files sent together each get theirs); null — no preview — when an Agent's read runs or waits. A person's
 * `view` waits then too, after every Agent: its own deadline (`signal`) is all that ends the wait. `abort` stops this preview when an
 * Agent's read arrives while it runs; a preview whose own `signal` aborts while it waits leaves and gets null.
 */
export function takePreviewSlot(signal: AbortSignal, abort: () => void, view = false): Promise<Slot | null> {
  if (signal.aborted || (!view && (running === "agent" || queue.length))) return Promise.resolve(null);
  if (!running) {
    running = { abort, view };
    return Promise.resolve(slot(false));
  }
  // A preview has one chance, at upload, and two seconds; a person's view (`view`) can be opened again and may run ten. So an upload's
  // preview that finds a view running stops it and goes next, before the views that wait.
  const opened = !view && running !== "agent" && running.view ? running : null;
  if (opened?.abort) {
    const stop = opened.abort;
    opened.abort = undefined;
    stop();
  }
  return new Promise<Slot | null>((resolve) => {
    const entry = {
      abort,
      view,
      hand: (s: Slot | null) => {
        signal.removeEventListener("abort", onAbort);
        resolve(s);
      },
    };
    const onAbort = () => {
      const at = previews.indexOf(entry);
      if (at >= 0) previews.splice(at, 1);
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (opened) previews.splice(previews.findIndex((p) => p.view) < 0 ? previews.length : previews.findIndex((p) => p.view), 0, entry);
    else previews.push(entry);
  });
}

function slot(waited: boolean): Slot {
  let held = true;
  return {
    waited,
    release() {
      if (!held) return;
      held = false;
      const next = queue.shift();
      if (next) {
        running = "agent";
        dropWaitingPreviews();
        next.hand(slot(true));
        return;
      }
      const preview = previews.shift();
      running = preview ? { abort: preview.abort, view: preview.view } : null;
      if (preview) preview.hand(slot(true));
    },
  };
}

/**
 * Takes the child slot of this process: at once when it is free; after the calls before it when one runs and fewer than
 * `WAITING_MAX` wait; null (busy) when `WAITING_MAX` already wait. A call that aborts while it waits leaves the queue, and this
 * rejects with the signal's reason.
 */
export function takeSlot(signal: AbortSignal): Promise<Slot | null> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (!running) {
    running = "agent";
    return Promise.resolve(slot(false));
  }
  if (callsWaiting() >= WAITING_MAX) return Promise.resolve(null);
  return new Promise<Slot | null>((resolve, reject) => {
    const entry = {
      hand: (s: Slot) => {
        signal.removeEventListener("abort", onAbort);
        resolve(s);
      },
    };
    const onAbort = () => {
      const at = queue.indexOf(entry);
      if (at >= 0) queue.splice(at, 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    queue.push(entry);
    dropWaitingPreviews();
    if (running && running !== "agent" && running.abort) {
      const abort = running.abort;
      running.abort = undefined;
      abort();
    }
  });
}
