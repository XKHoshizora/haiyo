import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { BLOB_READ_TIMEOUT_MS } from "../../agents/context.ts";
import type { MakeAnswer, MakeJob } from "./worker.ts";

/**
 * Making a file, from the service's side (design 2026-12-16 §3): one fresh worker thread per file (worker.ts), its V8 heap held to
 * `MAKE_HEAP_MB` (`resourceLimits`; it does not bound Buffers — what goes in is our own small layout), killed at `MAKE_DEADLINE_MS`
 * or when the reply's call is aborted. One is made at a time in a process; `MAKE_WAITING_MAX` calls may wait, and one more is
 * answered busy at once — as reading a file is (attachments/reading/launch.ts). Nothing the worker says is trusted beyond its shape.
 */

export const MAKE_HEAP_MB = 256;
/** A worker is ended this long after it was started: the figure a blob is given (agents/context.ts). */
export const MAKE_DEADLINE_MS = BLOB_READ_TIMEOUT_MS;
export const MAKING_WAITING_MAX = 4;

export type MakeOutcome =
  | { ok: true; bytes: Buffer; pages?: number }
  | { ok: false; why: "busy" | "too_big" | "unreadable" | "failed" | "timeout"; size?: number }
  | { ok: false; why: "glyphs"; missing: string[] };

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

/** Makes one file in a worker of its own. Rejects only when `signal` aborts (with its reason); every other end is an outcome. */
export async function makeFile(job: MakeJob, signal: AbortSignal, deadlineMs = MAKE_DEADLINE_MS): Promise<MakeOutcome> {
  const release = await turn(signal);
  if (release === null) return { ok: false, why: "busy" };
  try {
    signal.throwIfAborted();
    return await new Promise<MakeOutcome>((resolve, reject) => {
      const worker = new Worker(workerScript(), { workerData: job, resourceLimits: { maxOldGenerationSizeMb: MAKE_HEAP_MB }, stdout: true, stderr: true });
      let settled = false;
      const end = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        void worker.terminate();
        fn();
      };
      const timer = setTimeout(() => end(() => resolve({ ok: false, why: "timeout" })), deadlineMs);
      const onAbort = () => end(() => reject(signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (answer: MakeAnswer) => {
        if (answer && answer.ok === true && answer.bytes instanceof Uint8Array) {
          const pages = Number.isSafeInteger(answer.pages) && answer.pages! > 0 ? { pages: answer.pages! } : {};
          end(() => resolve({ ok: true, bytes: Buffer.from(answer.bytes.buffer, answer.bytes.byteOffset, answer.bytes.byteLength), ...pages }));
        } else if (answer && answer.ok === false && (answer.why === "too_big" || answer.why === "unreadable")) end(() => resolve({ ok: false, why: answer.why, ...(Number.isSafeInteger(answer.size) ? { size: answer.size } : {}) }));
        else if (answer && answer.ok === false && answer.why === "glyphs" && Array.isArray(answer.missing) && answer.missing.every((c) => typeof c === "string")) {
          end(() => resolve({ ok: false, why: "glyphs", missing: answer.missing.slice(0, 20).map((c) => Array.from(c).slice(0, 2).join("")) }));
        } else end(() => resolve({ ok: false, why: "failed" }));
      });
      // (Its own words — a stack, a message — go nowhere: they could quote what the file holds.)
      worker.on("error", () => end(() => resolve({ ok: false, why: "failed" })));
      worker.on("exit", () => end(() => resolve({ ok: false, why: "failed" })));
    });
  } finally {
    release();
  }
}
