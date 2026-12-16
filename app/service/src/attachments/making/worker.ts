import { parentPort, workerData } from "node:worker_threads";
import { Emitter } from "../reading/scan.ts";
import { readXlsx } from "../reading/xlsx.ts";
import { readZip } from "../reading/zip.ts";
import { checkDocument, documentChanges, documentPreview, glyphsMissing, linkText, pictureRefs, plainOf, storedContent, textsOf, type Doc, type DocumentKind, type DocumentPreview, type MadeDocument } from "./document.ts";
import type { Picture } from "./docx.ts";
import {
  changesSince,
  checkTable,
  citedFiles,
  guardForms,
  previewOf,
  sizeSaid,
  sourceMisses,
  totalsSaid,
  withFileNames,
  withhold,
  type Preview,
  type Problem,
  type Spot,
  type Table,
} from "./table.ts";
import { expectedText, workbookOf, writeXlsx } from "./xlsx.ts";

/**
 * The making worker (design 2026-12-16 §3): one fresh worker thread per file, started by run.ts with a heap limit and killed at a
 * deadline or when the reply is stopped. EVERYTHING the model wrote is read, checked, calculated, laid out and written here, never on
 * the service's thread: the service hands over the model's input as it came (the run's mark already taken out of its strings), and
 * answers the one question only it can — the place's guard over what the file would show, the names of the files a table cites, a
 * document's pictures (`ask`). The file is then checked before it is handed over: a workbook or a Word file read back with the reader
 * people's files are read with (attachments/reading) must read as what it was made from; a PDF must have a glyph for every character.
 *
 * The Word and PDF writers, and with them `docx`, `pdfkit` and the fonts, are loaded only by a worker asked for such a file.
 *
 * Erasable TypeScript only: in tests Node runs this file as it is.
 */

/** What is to be made: the model's own input for a table or a document, and what the service knows that the input refers to. */
export type MakeWork =
  | { kind: "xlsx"; sheets: unknown; earlier: Table | null }
  | { kind: DocumentKind; content: unknown; stem: string; earlier: string | null };
/** The job a worker is given: the work, and the largest the file may be. */
export type MakeJob = MakeWork & { maxBytes: number };

/** What the worker asks the service, once, before the file is made. */
export type MakeQuestion =
  /** A table: what each of its places shows (for the guard), and the file numbers its source cells cite (for their names and texts). */
  | { kind: "table"; forms: string[]; cited: string[] }
  /** A document: all its words (for the guard), and its pictures' file numbers, in order. */
  | { kind: "document"; words: string; pictures: string[] };
export type MakeReply =
  /** The places whose words may not be sent here (by their index in `forms`); the cited files' names, and what this reply read of them. */
  | { kind: "table"; refuse?: true; withheld: number[]; names: Record<string, string>; read: Record<string, string> }
  /** The document may not be sent here (`refuse`); or what is wrong with its pictures; or the pictures, shrunk, in order. */
  | { kind: "document"; refuse?: true; problems?: Problem[]; pictures?: Picture[] };

/** What the file came to, for the service to store and the model to be told. */
export interface MadeFile {
  bytes: Uint8Array;
  /** What is stored beside the file. */
  made: Table | MadeDocument;
  preview: Preview | DocumentPreview;
  /** What the answer says of it (its size, its totals, a typed total row, what was left out). */
  said: Record<string, unknown>;
  /** What changed since the file it replaces: facts, counted here. */
  changes: string[] | null;
  /** What is counted of it (never a word of it). */
  counts: Record<string, number>;
  pages?: number;
}
export type MakeAnswer =
  | ({ ok: true } & MadeFile)
  | { ok: false; why: "problems"; problems: Problem[] }
  | { ok: false; why: "vault" }
  | { ok: false; why: "too_big" | "unreadable"; size?: number };

/** What a Word file must read back as, all white space aside: every text of the document in order, a picture's caption with it. */
const documentText = (doc: Doc): string =>
  doc.blocks
    .flatMap((b) => (b.k === "picture" ? [b.alt] : b.k === "heading" || b.k === "paragraph" ? [b.runs.map(linkText).join("")] : textsOf([b])))
    .join("")
    .replace(/\s+/g, "");

async function makeTable(job: Extract<MakeJob, { kind: "xlsx" }>, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  const checked = checkTable(job.sheets);
  if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  const forms = guardForms(checked.checked.table);
  const reply = await ask({ kind: "table", forms: forms.map((f) => f.text), cited: citedFiles(checked.checked.table) });
  if (reply.kind !== "table" || reply.refuse) return { ok: false, why: "vault" };
  // A name, a title or anything else that is not a cell or a total cannot be left out of a table: the whole file is not sent.
  const spots = reply.withheld.map((i) => forms[i]?.spot).filter((s): s is Spot => s !== undefined);
  if (spots.some((s) => !("r" in s) && !("total" in s))) return { ok: false, why: "vault" };
  const { checked: guarded, left } = withhold(checked.checked, spots as Array<Extract<Spot, { r: number }> | Extract<Spot, { total: number }>>);
  const misses = sourceMisses(guarded.table, (f) => reply.read[f] ?? null);
  const table = withFileNames(guarded.table, (f) => reply.names[f] ?? null);
  const done = { ...guarded, table };
  const book = workbookOf(done);
  const bytes = writeXlsx(book);
  if (bytes.length > job.maxBytes) return { ok: false, why: "too_big", size: bytes.length };
  const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
  try {
    await readXlsx(readZip(bytes), out);
  } catch {
    return { ok: false, why: "unreadable" };
  }
  if (out.page !== expectedText(book)) return { ok: false, why: "unreadable" };
  const totals = totalsSaid(table);
  return {
    ok: true,
    bytes: new Uint8Array(bytes),
    made: table,
    preview: previewOf(table),
    said: {
      table: sizeSaid(table),
      ...(totals.length > 0 ? { totals } : {}),
      ...(done.claimed.length > 0 ? { claimed: done.claimed.join("") } : {}),
      ...(left.length > 0 ? { left_out: `这些格子的内容这里不能发，文件里空着：${left.join("、")}。回复里也不要说出它们原来的内容。` } : {}),
    },
    changes: job.earlier === null ? null : changesSince(job.earlier, table),
    counts: { sheets: table.sheets.length, rows: table.sheets.reduce((n, sh) => n + sh.rows.length, 0), source_misses: misses, left_out: left.length },
  };
}

async function makeDocument(job: Extract<MakeJob, { kind: DocumentKind }>, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  const checked = checkDocument(job.content, job.stem);
  if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  const doc = checked.doc;
  const refs = pictureRefs(doc);
  const texts = textsOf(doc.blocks);
  const reply = await ask({ kind: "document", words: [doc.title, ...texts, ...doc.blocks.flatMap((b) => (b.k === "picture" ? [b.alt] : []))].join("\n"), pictures: refs });
  if (reply.kind !== "document" || reply.refuse) return { ok: false, why: "vault" };
  if (reply.problems && reply.problems.length > 0) return { ok: false, why: "problems", problems: reply.problems };
  const pictures = reply.pictures ?? [];
  let bytes: Buffer;
  let pages: number | undefined;
  if (job.kind === "docx") bytes = await (await import("./docx.ts")).writeDocx(doc, pictures);
  else {
    const pdf = await (await import("./pdf.ts")).writePdf(doc, pictures);
    if (!pdf.ok) return { ok: false, why: "problems", problems: [{ check: "glyphs", text: glyphsMissing(pdf.missing.slice(0, 20)) }] };
    ({ bytes, pages } = pdf);
  }
  if (bytes.length > job.maxBytes) return { ok: false, why: "too_big", size: bytes.length };
  if (job.kind === "docx") {
    const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
    try {
      await (await import("../reading/docx.ts")).readDocx(readZip(bytes), out);
    } catch {
      return { ok: false, why: "unreadable" };
    }
    if (out.page.replace(/\s+/g, "") !== documentText(doc)) return { ok: false, why: "unreadable" };
  } else if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-")) || !bytes.subarray(-8).toString("latin1").includes("%%EOF")) return { ok: false, why: "unreadable" };
  const content = storedContent(job.content as string, (s) => s, refs);
  return {
    ok: true,
    bytes: new Uint8Array(bytes),
    // (The pictures' attachments are the service's to name: it found them.)
    made: { kind: job.kind, content, pictures: [], headings: doc.blocks.flatMap((b) => (b.k === "heading" ? [plainOf(b.runs)] : [])) },
    preview: documentPreview(doc, pages),
    said: {},
    changes: job.earlier === null ? null : documentChanges(job.earlier, content),
    counts: { blocks: doc.blocks.length, pictures: pictures.length, chars: texts.reduce((n, t) => n + t.length, 0) },
    ...(pages === undefined ? {} : { pages }),
  };
}

/** Makes the file of `job`, asking the service its one question through `ask`. */
export async function make(job: MakeJob, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  return job.kind === "xlsx" ? makeTable(job, ask) : makeDocument(job, ask);
}

if (parentPort !== null) {
  const port = parentPort;
  const ask = (question: MakeQuestion): Promise<MakeReply> =>
    new Promise((resolve) => {
      port.once("message", (reply: MakeReply) => resolve(reply));
      port.postMessage({ step: "ask", question });
    });
  const answer = await make(workerData as MakeJob, ask);
  if (answer.ok) port.postMessage({ step: "done", answer }, [answer.bytes.buffer as ArrayBuffer]);
  else port.postMessage({ step: "done", answer });
}
