import { inflated, readZip } from "../reading/zip.ts";
import { textsOf, type Doc, type Run } from "./document.ts";
import { shownDecimals, shownValue, type Table } from "./table.ts";
import type { Workbook } from "./xlsx.ts";

/**
 * The place's guard over a file an Agent made (design 2026-12-16 §1; the second review's rule 4): ONE guard over everything a person
 * will see, run in the making worker after the file is written, so that its deadline and Stop cover it. Outside the Agent's own
 * conversation the owner's and the Agent's vault notes come with the job; every string the file holds is read BACK from its bytes —
 * every text and every attribute of every part: values, formula texts, sheet names, headers, links, document properties — and held
 * to the outgoing guard (vault/verbatim.ts `guardFor`) one by one, then each row joined and each sheet (or the whole document) joined,
 * so that nothing split across cells passes. Any hit and the whole file is not sent: never a file with holes in it. What hit is said
 * by its kind only, never its words.
 *
 * Erasable TypeScript only.
 */

/** Where a guarded text was: what the model is told (send-file.ts `fileNotHere`), never the text. */
export type GuardWhere = "name" | "sheet" | "cell" | "formula" | "link" | "properties" | "together" | "words" | "caption";
export interface Seen {
  where: GuardWhere;
  text: string;
  /** An attribute's value, not text a reader is shown in the flow of the document (never joined with its neighbours). */
  attribute?: true;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) =>
    e.startsWith("#x") ? String.fromCodePoint(parseInt(e.slice(2), 16)) : e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1))) : (ENTITIES[e] ?? m),
  );

/** What the writer stamps a package with itself — when and how often it was saved — never anything the model wrote. */
const STAMPS = new Set(["dcterms:created", "dcterms:modified", "cp:revision"]);

/** Where a part's strings are, by the part and, in a worksheet, the element they are in. */
function whereOf(part: string, element: string): GuardWhere {
  if (part.endsWith(".rels")) return "link";
  if (part.startsWith("docProps/")) return "properties";
  if (part === "xl/workbook.xml") return "sheet";
  if (part.startsWith("xl/worksheets/")) return element === "f" ? "formula" : "cell";
  if (part.startsWith("xl/")) return "cell";
  if (part.startsWith("word/")) return element === "wp:docPr" || element === "pic:cNvPr" ? "caption" : "words";
  return "properties";
}

/** Every text node and attribute value of every XML part of the zip `bytes`, by where it is. */
export async function partStrings(bytes: Buffer): Promise<Seen[]> {
  const zip = readZip(bytes);
  const out: Seen[] = [];
  for (const [name, entry] of zip.entries) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const chunks: Buffer[] = [];
    for await (const c of inflated(zip, entry)) chunks.push(c);
    const xml = Buffer.concat(chunks).toString("utf8");
    let element = "";
    // An opening tag (its name and attributes), any other tag (a closing one, the declaration), or text.
    for (const m of xml.matchAll(/<([^!?/\s>][^\s/>]*)([^>]*)>|<[^>]*>|([^<]+)/g)) {
      if (m[1] === undefined && m[3] === undefined) continue;
      if (m[1] !== undefined) {
        element = m[1];
        for (const a of m[2]!.matchAll(/([^\s=]+)\s*=\s*"([^"]*)"/g)) if (!a[1]!.startsWith("xmlns")) out.push({ where: whereOf(name, element), text: decode(a[2]!), attribute: true });
      } else if (m[3]!.trim() !== "" && !STAMPS.has(element)) out.push({ where: whereOf(name, element), text: decode(m[3]!) });
    }
  }
  return out;
}

/** Joined with a mark no guard reads as part of a word, a number or a date on either side. */
export const joined = (texts: readonly string[]): string => texts.join(" | ");

/** A document's texts in their order, joined: what a reader reads as one flow (attributes left out, so as not to come between). */
export const flowOf = (strings: readonly Seen[]): string => joined(strings.filter((s) => s.attribute !== true && s.where === "words").map((s) => s.text));

/**
 * What a workbook shows, joined as a person reads it: each row (its cells as shown — `12,000`, `15%` —, its numbers as held and its
 * formulas), then each whole sheet with its name and header.
 */
export function workbookTogether(table: Table, book: Workbook): string[] {
  const out: string[] = [];
  for (const [s, sheet] of table.sheets.entries()) {
    const w = book.sheets[s]!;
    const decimals = sheet.columns.map((col, c) => shownDecimals(col, sheet.rows.flatMap((r) => (typeof r[c] === "number" ? [r[c] as number] : []))));
    const rows = [w.header, ...w.rows.map((row, r) => row.flatMap((cell, c) => (cell === null ? [] : [shownValue(sheet.columns[c]!, sheet.rows[r]![c] ?? null, decimals[c]!), cell.v ?? "", cell.f ?? "", cell.s ?? ""].filter((t) => t !== ""))))];
    if (w.totals !== null) rows.push(w.totals.flatMap((cell) => (cell === null ? [] : [cell.v ?? "", cell.f ?? "", cell.s ?? ""].filter((t) => t !== ""))));
    const lines = rows.map(joined);
    out.push(...lines, joined([w.name, ...lines]));
  }
  return out;
}

/** What a document shows, as its writer draws it: its title, every text, each picture's caption and each link's address. */
export function documentStrings(doc: Doc): Seen[] {
  const out: Seen[] = [{ where: "properties", text: doc.title }];
  for (const b of doc.blocks) {
    if (b.k === "picture") out.push({ where: "caption", text: b.alt });
    else for (const t of textsOf([b])) out.push({ where: "words", text: t });
    const runs: Run[][] = b.k === "heading" || b.k === "paragraph" ? [b.runs] : b.k === "list" ? b.items : b.k === "table" ? [...b.header, ...b.rows.flat()] : [];
    for (const r of runs.flat()) if (r.link !== undefined) out.push({ where: "link", text: r.link });
  }
  return out;
}

/**
 * The guard over a file: `name` (its file name), each of `strings`, then each of `together` (rows, sheets, a whole document). Where the
 * first hit was, or null when nothing in it may not be sent. `hit` is the outgoing guard over the place's notes.
 */
export function guardFile(hit: (text: string) => boolean, name: string, strings: readonly Seen[], together: readonly string[]): GuardWhere | null {
  if (hit(name)) return "name";
  for (const s of strings) if (hit(s.text)) return s.where;
  for (const t of together) if (hit(t)) return "together";
  return null;
}
