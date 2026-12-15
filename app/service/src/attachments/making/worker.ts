import { parentPort, workerData } from "node:worker_threads";
import { Emitter } from "../reading/scan.ts";
import { readXlsx } from "../reading/xlsx.ts";
import { readZip } from "../reading/zip.ts";
import { expectedText, writeXlsx, type Workbook } from "./xlsx.ts";

/**
 * The making worker (design 2026-12-16 §3): one fresh worker thread per file, started by run.ts with a heap limit and killed at a
 * deadline. Its input is our own checked layout (table.ts, xlsx.ts `workbookOf`), never a stranger's bytes. It writes the file,
 * then reads it back with the reader people's files are read with (attachments/reading) and compares that text with what the layout
 * says the file holds: a file our reader would read differently is never stored. It answers once and ends.
 *
 * Erasable TypeScript only: in tests Node runs this file as it is.
 */

export type MakeJob = { kind: "xlsx"; book: Workbook; maxBytes: number };
export type MakeAnswer = { ok: true; bytes: Uint8Array } | { ok: false; why: "too_big" | "unreadable"; size?: number };

async function make(job: MakeJob): Promise<MakeAnswer> {
  const bytes = writeXlsx(job.book);
  if (bytes.length > job.maxBytes) return { ok: false, why: "too_big", size: bytes.length };
  const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
  try {
    await readXlsx(readZip(bytes), out);
  } catch {
    return { ok: false, why: "unreadable" };
  }
  if (out.page !== expectedText(job.book)) return { ok: false, why: "unreadable" };
  // A copy of its own: a small Buffer may share its memory with others, which must not be handed over.
  return { ok: true, bytes: new Uint8Array(bytes) };
}

if (parentPort !== null) {
  const port = parentPort;
  const answer = await make(workerData as MakeJob);
  if (answer.ok) port.postMessage(answer, [answer.bytes.buffer as ArrayBuffer]);
  else port.postMessage(answer);
}
