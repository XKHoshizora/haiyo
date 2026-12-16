import { parentPort, workerData } from "node:worker_threads";
import { Emitter } from "../reading/scan.ts";
import { readXlsx } from "../reading/xlsx.ts";
import { readZip } from "../reading/zip.ts";
import { linkText, textsOf, type Doc } from "./document.ts";
import type { Picture } from "./docx.ts";
import { expectedText, writeXlsx, type Workbook } from "./xlsx.ts";

/**
 * The making worker (design 2026-12-16 §3): one fresh worker thread per file, started by run.ts with a heap limit and killed at a
 * deadline. Its input is our own checked layout (table.ts, xlsx.ts `workbookOf`; document.ts), never a stranger's bytes. It writes the
 * file and checks it before handing it over: a workbook or a Word file is read back with the reader people's files are read with
 * (attachments/reading) and must read as what it was made from; a PDF must have a glyph for every character. It answers once and ends.
 *
 * The Word and PDF writers, and with them `docx`, `pdfkit` and the fonts, are loaded only by a worker asked for such a file.
 *
 * Erasable TypeScript only: in tests Node runs this file as it is.
 */

/** What is to be made: a laid-out workbook, or a checked document with its pictures (already shrunk). */
export type MakeWork = { kind: "xlsx"; book: Workbook } | { kind: "docx" | "pdf"; doc: Doc; pictures: Picture[] };
/** The job a worker is given: the work, and the largest the file may be. */
export type MakeJob = MakeWork & { maxBytes: number };
export type MakeAnswer =
  | { ok: true; bytes: Uint8Array; pages?: number }
  | { ok: false; why: "too_big" | "unreadable"; size?: number }
  | { ok: false; why: "glyphs"; missing: string[] };

/** What a Word file must read back as, all white space aside: every text of the document in order, a picture's caption with it. */
const documentText = (doc: Doc): string =>
  doc.blocks
    .flatMap((b) => (b.k === "picture" ? [b.alt] : b.k === "heading" || b.k === "paragraph" ? [b.runs.map(linkText).join("")] : textsOf([b])))
    .join("")
    .replace(/\s+/g, "");

async function make(job: MakeJob): Promise<MakeAnswer> {
  let bytes: Buffer;
  let pages: number | undefined;
  if (job.kind === "xlsx") bytes = writeXlsx(job.book);
  else if (job.kind === "docx") bytes = await (await import("./docx.ts")).writeDocx(job.doc, job.pictures);
  else {
    const made = await (await import("./pdf.ts")).writePdf(job.doc, job.pictures);
    if (!made.ok) return { ok: false, why: "glyphs", missing: made.missing };
    ({ bytes, pages } = made);
  }
  if (bytes.length > job.maxBytes) return { ok: false, why: "too_big", size: bytes.length };
  if (job.kind !== "pdf") {
    const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
    try {
      if (job.kind === "xlsx") await readXlsx(readZip(bytes), out);
      else await (await import("../reading/docx.ts")).readDocx(readZip(bytes), out);
    } catch {
      return { ok: false, why: "unreadable" };
    }
    const right = job.kind === "xlsx" ? out.page === expectedText(job.book) : out.page.replace(/\s+/g, "") === documentText(job.doc);
    if (!right) return { ok: false, why: "unreadable" };
  } else if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !bytes.subarray(-8).toString("latin1").includes("%%EOF")) return { ok: false, why: "unreadable" };
  // A copy of its own: a small Buffer may share its memory with others, which must not be handed over.
  return { ok: true, bytes: new Uint8Array(bytes), ...(pages === undefined ? {} : { pages }) };
}

if (parentPort !== null) {
  const port = parentPort;
  const answer = await make(workerData as MakeJob);
  if (answer.ok) port.postMessage(answer, [answer.bytes.buffer as ArrayBuffer]);
  else port.postMessage(answer);
}
