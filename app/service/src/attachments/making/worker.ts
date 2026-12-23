import { parentPort, workerData } from "node:worker_threads";
import type { GuardedText } from "../../vault/verbatim.ts";
import { Emitter } from "../reading/scan.ts";
import { chartOf, chartSeen } from "./chart.ts";
import { readXlsx } from "../reading/xlsx.ts";
import { readZip } from "../reading/zip.ts";
import { checkDocument, documentChanges, documentPreview, glyphsMissing, linkText, pictureRefs, plainOf, storedContent, textsOf, type Doc, type DocumentKind, type DocumentPreview, type MadeDocument } from "./document.ts";
import type { Picture } from "./docx.ts";
import { documentVisible, guardFile, workbookVisible, type GuardWhere, type Seen, type Visible } from "./guard.ts";
import { withoutMarkToken } from "./mark.ts";
import { calculatedSaid, changesSince, checkTable, citedFiles, previewOf, readWritten, sizeSaid, sourceMisses, totalsSaid, withFileNames, type Preview, type Problem, type Table } from "./table.ts";
import { expectedText, workbookOf, writeXlsx } from "./xlsx.ts";

/**
 * The making worker (design 2026-12-16 §3): one fresh worker thread per file, started by run.ts with a heap limit and killed at a
 * deadline or when the reply is stopped. EVERYTHING is done here, never on the service's thread: the model's input arrives as it came
 * (with the run's mark, which is taken out here), and is read, checked, calculated, laid out, written, read back and guarded here. The
 * service answers one question only it can (`ask`: the names of the files a table cites and what the reply read of them; a document's
 * pictures). The place's guard runs here last, over the file as written (guard.ts), with the vault notes the job brought.
 *
 * The Word and PDF writers (and `docx`, `pdfkit` and the fonts) are loaded only by a worker asked for such a file; the outgoing guard
 * only where there are notes to hold the file to, and the mark's cleaner only where there is a mark.
 *
 * Erasable TypeScript only: in tests Node runs this file as it is.
 */

/**
 * What is to be made: the model's own input for a table or a document, and what it replaces; the chart asked of a table (chart.ts), and
 * `again`: the stored table it is asked of, when the model wrote no table with it.
 */
export type MakeWork = { kind: "xlsx"; sheets: unknown; written?: string; earlier: Table | null; chart?: unknown; again?: Table } | { kind: DocumentKind; content: unknown; earlier: string | null };
/**
 * The job a worker is given: the work; the file's name (cleaned); the largest the file may be; the run's mark outside the Agent's own
 * conversation (taken out of text where it stands as itself); the place's vault notes (none in the Agent's own conversation); the
 * arguments' own text, where the provider streamed it (gateway.ts `argumentText`).
 */
export type MakeJob = MakeWork & { name: string; maxBytes: number; mark: string | null; notes: GuardedText[] };

/** What the worker asks the service, once, before the file is made. */
export type MakeQuestion = { kind: "table"; cited: string[] } | { kind: "document"; pictures: string[] };
export type MakeReply =
  /** The cited files' names, and what this reply read of them, by number. */
  | { kind: "table"; names: Record<string, string>; read: Record<string, string> }
  /** What is wrong with the document's pictures; or the pictures, shrunk, in order. */
  | { kind: "document"; problems?: Problem[]; pictures?: Picture[] };

/** What the file came to, for the service to store and the model to be told. */
export interface MadeFile {
  bytes: Uint8Array;
  /** What is stored beside the file. */
  made: Table | MadeDocument;
  preview: Preview | DocumentPreview;
  /** What the answer says of it (its size, its totals). */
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
  | { ok: false; why: "vault"; where: GuardWhere }
  | { ok: false; why: "too_big" | "unreadable"; size?: number };

/** The run's mark taken out of a text where it stands as itself (mark.ts): never digits out of other text. */
const cleanerOf = (mark: string | null): ((text: string) => string) => (text) => withoutMarkToken(text, mark);

/** `visible` with more strings the guard reads (what is kept beside the file, and shown to a later reply). */
const withMore = (visible: Visible, more: readonly Seen[]): Visible => ({ ...visible, kept: [...(visible.kept ?? []), ...more] });

/** The outgoing guard over the job's notes, or null where there are none (the Agent's own conversation). */
async function guardOf(notes: readonly GuardedText[]): Promise<((text: string) => boolean) | null> {
  if (notes.length === 0) return null;
  const { guardFor } = await import("../../vault/verbatim.ts");
  return guardFor(notes);
}

/** What a Word file must read back as, all white space aside: every text of the document in order, a picture's caption with it. */
const documentText = (doc: Doc): string =>
  doc.blocks
    .flatMap((b) => (b.k === "picture" ? [b.alt] : b.k === "heading" || b.k === "paragraph" ? [b.runs.map(linkText).join("")] : textsOf([b])))
    .join("")
    .replace(/\s+/g, "");

async function makeTable(job: Extract<MakeJob, { kind: "xlsx" }>, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  // (The mark is taken out of text alone: numbers are digits, and a calc names columns by their cleaned titles.)
  // The model's own text, where the provider streamed it: every number as written, nothing lost to a double (table.ts `readWritten`).
  // (A stored table is read back the same way, each number from its own digits: checked, calculated and guarded like a new one.)
  const written = job.again !== undefined ? readWritten(JSON.stringify({ sheets: job.again.sheets })) : job.written === undefined ? null : readWritten(job.written);
  const sheets = written !== null && typeof written === "object" && "sheets" in written ? (written as { sheets: unknown }).sheets : job.sheets;
  const checked = checkTable(sheets, cleanerOf(job.mark), job.again !== undefined);
  if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  // (A stored table's source cells hold the files' names already: nothing in them is a number of this run.)
  const reply = await ask({ kind: "table", cited: job.again !== undefined ? [] : citedFiles(checked.checked.table) });
  const names = reply.kind === "table" ? reply.names : {};
  const read = reply.kind === "table" ? reply.read : {};
  const misses = sourceMisses(checked.checked.table, (f) => read[f] ?? null);
  const table = withFileNames(checked.checked.table, (f) => names[f] ?? null);
  const done = { ...checked.checked, table };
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
  const chart = job.chart === undefined ? null : chartOf(job.chart, table, cleanerOf(job.mark));
  // The place's guard, last, over the file as written, and over the chart: a sum can say what no cell says.
  const hit = await guardOf(job.notes);
  if (hit !== null) {
    // What the file shows, and what is kept beside it that it does not show (a calc no row uses, a unit its title already says).
    const kept: Seen[] = table.sheets.flatMap((s) => s.columns.flatMap((c): Seen[] => [...(c.calc === undefined ? [] : [{ where: "formula" as const, text: c.calc }]), ...(c.unit === undefined ? [] : [{ where: "cell" as const, text: c.unit }])]));
    const drawn = chart === null ? [] : chartSeen(chart).map((text): Seen => ({ where: "chart", text }));
    const where = guardFile(hit, job.name, withMore(await workbookVisible(bytes), [...kept, ...drawn]));
    if (where !== null) return { ok: false, why: "vault", where };
  }
  const totals = totalsSaid(table);
  const calculated = calculatedSaid(table);
  return {
    ok: true,
    bytes: new Uint8Array(bytes),
    made: { ...table, ...(chart?.chart ? { chart: chart.said } : {}) },
    preview: { ...previewOf(table), ...(chart?.chart ? { chart: chart.chart } : {}) },
    said: { table: sizeSaid(table), ...(chart === null ? {} : { chart: chart.said }), ...(totals.length > 0 ? { totals } : {}), ...(calculated.length > 0 ? { calculated } : {}) },
    changes: job.earlier === null ? null : changesSince(job.earlier, table),
    counts: { sheets: table.sheets.length, rows: table.sheets.reduce((n, sh) => n + sh.rows.length, 0), source_misses: misses, ...(chart === null ? {} : { charts: chart.chart === null ? 0 : 1 }) },
  };
}

async function makeDocument(job: Extract<MakeJob, { kind: DocumentKind }>, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  const clean = cleanerOf(job.mark);
  const content = typeof job.content === "string" ? clean(job.content) : job.content;
  const stem = job.name.includes(".") ? job.name.slice(0, job.name.lastIndexOf(".")) : job.name;
  const checked = checkDocument(content, stem);
  if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  const doc = checked.doc;
  const refs = pictureRefs(doc);
  const reply = await ask({ kind: "document", pictures: refs });
  if (reply.kind === "document" && reply.problems && reply.problems.length > 0) return { ok: false, why: "problems", problems: reply.problems };
  const pictures = reply.kind === "document" ? (reply.pictures ?? []) : [];
  let bytes: Buffer;
  let pages: number | undefined;
  let drawn: Visible | null = null;
  if (job.kind === "docx") bytes = await (await import("./docx.ts")).writeDocx(doc, pictures);
  else {
    const pdf = await (await import("./pdf.ts")).writePdf(doc, pictures);
    if (!pdf.ok) return { ok: false, why: "problems", problems: [{ check: "glyphs", text: glyphsMissing(pdf.missing.slice(0, 20)) }] };
    ({ bytes, pages, drawn } = pdf);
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
  // The place's guard, last: a Word file read back from its parts; a PDF by every string it drew (its glyph subsets read back as
  // nothing a guard could hold, so what it drew is what it shows); and the Markdown kept beside the file, which a later reply is shown.
  const hit = await guardOf(job.notes);
  if (hit !== null) {
    const visible = job.kind === "docx" ? await documentVisible(bytes) : drawn!;
    const where = guardFile(hit, job.name, withMore(visible, [{ where: "words", text: content as string }]));
    if (where !== null) return { ok: false, why: "vault", where };
  }
  const stored = storedContent(content as string, (s) => s, refs);
  return {
    ok: true,
    bytes: new Uint8Array(bytes),
    // (The pictures' attachments are the service's to name: it found them.)
    made: { kind: job.kind, content: stored, pictures: [], headings: doc.blocks.flatMap((b) => (b.k === "heading" ? [plainOf(b.runs)] : [])) },
    preview: documentPreview(doc, pages),
    said: {},
    changes: job.earlier === null ? null : documentChanges(job.earlier, stored),
    counts: { blocks: doc.blocks.length, pictures: pictures.length, chars: textsOf(doc.blocks).reduce((n, t) => n + t.length, 0) },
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
