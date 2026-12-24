import { parentPort, workerData } from "node:worker_threads";
import { isRecord } from "../../record.ts";
import type { GuardedText } from "../../vault/verbatim.ts";
import { Emitter } from "../reading/scan.ts";
import { chartOf, chartSeen, type ChartOutcome } from "./chart.ts";
import { decimalText, div, rat, shortestDecimal, type Rat } from "./decimal.ts";
import { readXlsx } from "../reading/xlsx.ts";
import { readZip } from "../reading/zip.ts";
import { checkDocument, documentChanges, documentPreview, glyphsMissing, linkText, pictureRefs, plainOf, storedContent, textsOf, type Doc, type DocumentKind, type DocumentPreview, type MadeDocument } from "./document.ts";
import type { Picture } from "./docx.ts";
import { documentVisible, guardFile, workbookVisible, type GuardWhere, type Seen, type Visible } from "./guard.ts";
import { withoutMarkToken } from "./mark.ts";
import { madeOver, ONLY_OF_FROM, picksRows, SENT_CELLS_MAX, sentTables, withoutRows } from "./sent.ts";
import { numbersAmong, numbersOf, type SentFile } from "./sent-cells.ts";
import { drawnSaid, told, type Fact } from "./sent-receipt.ts";
import { calculatedSaid, changesSince, checkTable, citedFiles, previewOf, readNumber, readWritten, sizeSaid, sourceMisses, totalsSaid, withFileNames, type Author, type Preview, type Problem, type Table } from "./table.ts";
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

/** Numbers the model wrote into a table (`15%` in a column of percents), and the tables it had opened in the same reply, by their numbers: somebody's files, and ones made here. */
export type TypedNumbers = { numbers: string[]; refs: string[]; files: SentFile[]; tables: Table[] };
/**
 * What is to be made: the model's own input for a table or a document, and what it replaces; the chart asked of a table (chart.ts), and
 * the table whose rows are not the model's to write: one made here (`again`), or a file somebody sent (`sent`), and which of its rows are
 * wanted (`only`, `without`: sent.ts); or numbers the model wrote itself with tables open before it (`typed`). `answerMax`: what the answer
 * may weigh, of which what is told of a table takes less than half.
 */
export type MakeWork = { kind: "xlsx"; sheets: unknown; written?: string; answerMax?: number; earlier: Table | null; chart?: unknown; only?: unknown; without?: unknown; again?: Table; sent?: SentFile; typed?: TypedNumbers } | { kind: DocumentKind; content: unknown; earlier: string | null };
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

type TableJob = Extract<MakeJob, { kind: "xlsx" }>;
/** The tables asked for, and by whom each one's numbers are; of a file somebody sent also what was read of it, and the chart by its titles. */
interface Asked {
  sheets: unknown;
  by: Author | readonly Author[];
  chart: unknown;
  /** The one sheet the chart is of, where that is known already. */
  of?: number;
  /** Too large to be written again: only what the chart is made of is. */
  large?: boolean;
  read?: Fact[];
}

/** The most numbers named that the model wrote and no file has. */
const TYPED_MAX = 10;
/** What the model is told of the numbers it wrote that stand in none of the files it had opened: nothing where one of those cannot be read. */
function typedSaid({ numbers, refs, files, tables }: TypedNumbers): string[] {
  const plain = (n: Rat): string => decimalText(n).replace("-", "");
  const held = new Set<string>();
  try {
    for (const file of files) {
      const own = numbersOf(file);
      if (own === null) return [];
      for (const n of own) held.add(n);
    }
  } catch {
    return [];
  }
  for (const table of tables) {
    for (const { value } of totalsSaid(table)) held.add(plain(shortestDecimal(value)));
    for (const cell of table.sheets.flatMap((s) => [s.name, ...s.columns.map((c) => c.title), ...s.rows.flat()])) {
      if (typeof cell === "number") held.add(plain(shortestDecimal(cell)));
      else if (cell !== null) for (const n of numbersAmong(cell)) held.add(n);
    }
  }
  const strange = [...new Set(numbers)].filter((written) => {
    const n = readNumber(written.replace(/[,，\s]|%$/g, ""));
    return n !== null && !held.has(plain(n)) && !(written.endsWith("%") && held.has(plain(div(n, rat(100n)))));
  });
  if (strange.length === 0) return [];
  const from = refs.length === 1 ? `from: "${refs[0]}"` : "from（数在哪个文件就写哪个的编号）";
  return [`这些数${refs.map((f) => `〔${f}〕`).join("")}里没有，是你自己算的，系统没有核对过：${strange.slice(0, TYPED_MAX).join("、")}${strange.length > TYPED_MAX ? ` 等 ${strange.length} 个` : ""}。要系统算，就写 ${from} 再发一次，会换掉这一个。`];
}

/** What is asked for, its rows from where they are: the model's own input, a table made here, or a file somebody sent. */
function askedOf(job: TableJob, clean: (text: string) => string): Asked | { why: string } {
  // (The mark is taken out of text alone: numbers are digits, and a calc names columns by their cleaned titles.)
  // The model's own text, where the provider streamed it: every number as written, nothing lost to a double (table.ts `readWritten`).
  const text = job.written === undefined ? null : readWritten(job.written);
  const sheets = text !== null && typeof text === "object" && "sheets" in text ? (text as { sheets: unknown }).sheets : job.sheets;
  if (job.sent !== undefined) {
    const got = sentTables(job.sent, { ...job, sheets, chart: job.chart }, clean);
    if ("why" in got) return got;
    return { ...got, chart: got.chart?.asked ?? job.chart, ...(got.chart === null ? {} : { of: got.chart.of }) };
  }
  if (job.again === undefined) return picksRows(job) ? { why: ONLY_OF_FROM } : { sheets, by: "model", chart: job.chart };
  // (A stored table is read back the same way, each number from its own digits: checked, calculated and guarded like a new one.)
  const stored = (readWritten(JSON.stringify(job.again.sheets)) ?? []) as Parameters<typeof madeOver>[0];
  // (What theirs could not be read there is that still, and no nothing.)
  for (const [s, r, c, lost] of job.again.missing ?? []) if (Array.isArray(stored[s]?.rows[r])) (stored[s].rows[r] as unknown[])[c] = lost ? false : undefined;
  const laid = madeOver(stored, { ...job, sheets }, job.again.sent ? "theirs" : "ours", clean);
  return "why" in laid ? laid : { ...laid, chart: job.chart };
}

async function makeTable(job: TableJob, ask: (q: MakeQuestion) => Promise<MakeReply>): Promise<MakeAnswer> {
  const clean = cleanerOf(job.mark);
  const asked = askedOf(job, clean);
  if ("why" in asked) return { ok: false, why: "problems", problems: [{ check: "source", text: clean(asked.why) }] };
  let checked = checkTable(asked.sheets, clean, asked.by, isRecord(asked.chart) ? asked.chart.labels : undefined);
  if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  const left: Fact[] = [...checked.checked.left];
  const draw = (table: Table): ChartOutcome | null => (asked.chart === undefined ? null : chartOf(asked.chart, asked.of === undefined ? table : { ...table, sheets: [table.sheets[asked.of]!] }, clean, asked.large ? SENT_CELLS_MAX : undefined));
  let chart: ChartOutcome | null = null;
  if (asked.large) {
    // Too large to be written again: the file has a row for each name of the chart, and its numbers.
    chart = draw(checked.checked.table);
    if (chart?.rows === undefined) return { ok: false, why: "problems", problems: [{ check: "source", text: clean(chart?.said.why ?? "") }] };
    const { columns, rows } = chart.rows;
    left.push(`原表有 ${checked.checked.table.sheets[0]!.rows.length} 行，太大，没有整张放进新文件：新文件里只有图用到的数，${rows.length} 行。`);
    checked = checkTable([{ name: checked.checked.table.sheets[0]!.name, columns, rows }], (text) => text, "theirs");
    if (!checked.ok) return { ok: false, why: "problems", problems: checked.problems };
  }
  // (A stored table's source cells hold the files' names already: nothing in them is a number of this run.)
  const own = Array.isArray(job.sheets) && job.sheets.some((s) => !withoutRows(s));
  const reply = await ask({ kind: "table", cited: job.again !== undefined && !own ? [] : citedFiles(checked.checked.table) });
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
  if (!asked.large) chart = draw(table);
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
  const facts = told([...(chart === null ? [] : drawnSaid(chart)), ...(asked.read ?? []), ...left, ...(job.typed === undefined ? [] : typedSaid(job.typed))], chart, job.answerMax);
  return {
    ok: true,
    bytes: new Uint8Array(bytes),
    made: { ...table, ...(chart?.chart ? { chart: chart.said } : {}) },
    preview: { ...previewOf(table), ...(chart?.chart ? { chart: chart.chart } : {}) },
    // (An answer that is too long is cut at its end: what the figures are made of stands before them, and those of single rows give way first.)
    said: { table: sizeSaid(table), ...(facts.length > 0 ? { read: facts.map(clean) } : {}), ...(chart === null ? {} : { chart: chart.said }), ...(totals.length > 0 ? { totals } : {}), ...(calculated.length > 0 ? { calculated } : {}) },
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
