import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { BLOB_READ_TIMEOUT_MS } from "../../agents/context.ts";
import type { GuardWhere } from "./guard.ts";
import type { Problem } from "./table.ts";

const GUARD_WHERE: readonly GuardWhere[] = ["name", "sheet", "cell", "formula", "link", "properties", "together", "words", "caption", "chart"];
import type { MadeFile, MakeAnswer, MakeJob, MakeQuestion, MakeReply } from "./worker.ts";

/**
 * Making a file, from the service's side (design 2026-12-16 §3): one fresh worker thread per file (worker.ts), its V8 heap held to
 * `MAKE_HEAP_MB` (`resourceLimits`; it does not bound Buffers — what goes in is our own small layout), killed at `MAKE_DEADLINE_MS`
 * or when the reply's call is aborted. One is made at a time in a process; `MAKING_WAITING_MAX` calls may wait, and one more is
 * answered busy at once — as reading a file is (attachments/reading/launch.ts). Nothing the worker says is trusted beyond its shape.
 */

export const MAKE_HEAP_MB = 256;
/** A worker is ended this long after it was started: the figure a blob is given (agents/context.ts). */
export const MAKE_DEADLINE_MS = BLOB_READ_TIMEOUT_MS;
export const MAKING_WAITING_MAX = 4;

export type MakeOutcome =
  | ({ ok: true; bytes: Buffer } & Omit<MadeFile, "bytes">)
  | { ok: false; why: "problems"; problems: Problem[] }
  | { ok: false; why: "vault"; where: GuardWhere }
  | { ok: false; why: "busy" | "unreadable" | "failed" | "timeout" | "memory" }
  | { ok: false; why: "too_big"; size: number };

/** The worker's entry beside this module: `worker.js` in the build, `worker.ts` when the service runs from its sources. */
export function workerScript(): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), `worker${path.extname(here)}`);
}

let running = false;
const queue: Array<() => void> = [];

/** A turn at making: at once, after the one making now, or null when `MAKING_WAITING_MAX` already wait. Rejects when `signal` aborts first. */
function turn(signal: AbortSignal): Promise<(() => void) | null> {
  if (signal.aborted) return Promise.reject(signal.reason);
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else running = false;
  };
  if (!running) {
    running = true;
    return Promise.resolve(release);
  }
  if (queue.length >= MAKING_WAITING_MAX) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const go = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(release);
    };
    const onAbort = () => {
      const at = queue.indexOf(go);
      if (at >= 0) queue.splice(at, 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    queue.push(go);
  });
}

/**
 * Makes one file in a worker of its own, answering the worker's one question with `ask` (the cited files' names, a document's
 * pictures: what only the service can say), which is handed a signal aborted the moment the making ends — a stop, the deadline, the
 * worker's end — so that it looks nothing more up. Rejects only when `signal` aborts (with its reason) or `ask` fails (the service's
 * own trouble, with its error); every other end is an outcome. The deadline counts from the worker's start, `ask` included.
 */
export async function makeFile(job: MakeJob, signal: AbortSignal, ask: (q: MakeQuestion, ended: AbortSignal) => Promise<MakeReply>, deadlineMs = MAKE_DEADLINE_MS): Promise<MakeOutcome> {
  const release = await turn(signal);
  if (release === null) return { ok: false, why: "busy" };
  try {
    signal.throwIfAborted();
    return await new Promise<MakeOutcome>((resolve, reject) => {
      const worker = new Worker(workerScript(), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: MAKE_HEAP_MB }, stdout: true, stderr: true });
      let settled = false;
      // Aborted the moment the making ends, however it ends: the service's answer to the worker's question stops looking anything up.
      const over = new AbortController();
      const end = (fn: () => void) => {
        if (settled) return;
        settled = true;
        over.abort();
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        void worker.terminate();
        fn();
      };
      const timer = setTimeout(() => end(() => resolve({ ok: false, why: "timeout" })), deadlineMs);
      const onAbort = () => end(() => reject(signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (message: { step?: unknown; question?: MakeQuestion; answer?: MakeAnswer }) => {
        if (message?.step === "ask" && message.question !== undefined) {
          ask(message.question, over.signal).then(
            (reply) => {
              if (!settled) worker.postMessage(reply);
            },
            (err: unknown) => end(() => reject(err)),
          );
          return;
        }
        const answer = message?.step === "done" ? message.answer : undefined;
        end(() => resolve(outcomeOf(answer)));
      });
      // (Its own words — a stack, a message — go nowhere: they could quote what the file holds.)
      worker.on("error", (err: NodeJS.ErrnoException) => end(() => resolve({ ok: false, why: err.code === "ERR_WORKER_OUT_OF_MEMORY" ? "memory" : "failed" })));
      worker.on("exit", () => end(() => resolve({ ok: false, why: "failed" })));
    });
  } finally {
    release();
  }
}

/** The worker's answer, held to its shape: nothing it says is trusted beyond that. */
function outcomeOf(answer: MakeAnswer | undefined): MakeOutcome {
  if (!answer || typeof answer !== "object") return { ok: false, why: "failed" };
  if (answer.ok === true) {
    if (!(answer.bytes instanceof Uint8Array) || typeof answer.made !== "object" || typeof answer.preview !== "object") return { ok: false, why: "failed" };
    const { bytes, ...rest } = answer;
    return { ...rest, ok: true, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), ...(Number.isSafeInteger(answer.pages) && answer.pages! > 0 ? { pages: answer.pages! } : {}) };
  }
  if (answer.why === "problems" && Array.isArray(answer.problems) && answer.problems.every((p) => typeof p?.text === "string" && typeof p?.check === "string")) return { ok: false, why: "problems", problems: answer.problems };
  if (answer.why === "too_big") return { ok: false, why: "too_big", size: Number.isSafeInteger(answer.size) ? answer.size! : 0 };
  if (answer.why === "vault") return GUARD_WHERE.includes(answer.where) ? { ok: false, why: "vault", where: answer.where } : { ok: false, why: "failed" };
  if (answer.why === "unreadable") return { ok: false, why: "unreadable" };
  return { ok: false, why: "failed" };
}
