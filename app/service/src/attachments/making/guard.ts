import { inflated, readZip } from "../reading/zip.ts";
import { parseDecimal } from "./decimal.ts";
import { isoOfSerial, shownExact, type Format } from "./table.ts";

/**
 * The place's guard over a file an Agent made (design 2026-12-16 §1; the reviews' rule 4): ONE guard over everything a person will
 * see, run in the making worker after the file is written, so that its deadline and Stop cover it. Outside the Agent's own conversation
 * the owner's and the Agent's vault notes come with the job.
 *
 * What a person sees is read BACK from the file's bytes, and only that — never a namespace, a schema's address or a part's internal
 * name: in a workbook, each cell as it shows (its number through its format), its formula, each sheet's name and each link's address;
 * in a Word file, each paragraph's text (its runs together: a date in a bold day is one date), each picture's description and the
 * document's title and author; in a PDF, every string it drew (pdf.ts records them). Each is held to the outgoing guard
 * (vault/verbatim.ts `guardFor`) by itself, then joined as a person reads them — a workbook's rows, columns and sheets, a document's
 * table rows and the whole document — so that nothing split across cells, runs or lines passes. Any hit and the whole file is not sent:
 * never a file with holes in it. What hit is said by where only, never its words.
 *
 * Erasable TypeScript only.
 */

/** Where a guarded text was: what the model is told (send-file.ts `fileNotHere`), never the text. */
export type GuardWhere = "name" | "sheet" | "cell" | "formula" | "link" | "properties" | "together" | "words" | "caption" | "chart";
export interface Seen {
  where: GuardWhere;
  text: string;
}
/** What a person can see of a file: each string by itself, and the strings joined as a person reads them together. */
export interface Visible {
  strings: Seen[];
  together: string[];
  /** What is kept beside the file and shown with it or to a later reply, though the file does not show it: held last. */
  kept?: Seen[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string): string =>
  s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) =>
    e.startsWith("#x") ? String.fromCodePoint(parseInt(e.slice(2), 16)) : e.startsWith("#") ? String.fromCodePoint(Number(e.slice(1))) : (ENTITIES[e] ?? m),
  );
/** Excel's `_xHHHH_` escapes as the characters they show. */
const unescapeOoxml = (s: string): string => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));

/** Joined as a person reads neighbouring texts: a space between (which the guard's comparison drops, and its date forms allow). */
export const joined = (texts: readonly string[]): string => texts.filter((t) => t !== "").join(" ");

async function partsOf(bytes: Buffer): Promise<Map<string, string>> {
  const zip = readZip(bytes);
  const out = new Map<string, string>();
  for (const [name, entry] of zip.entries) {
    if (!/\.(xml|rels)$/.test(name)) continue;
    const chunks: Buffer[] = [];
    for await (const c of inflated(zip, entry)) chunks.push(c);
    out.set(name, Buffer.concat(chunks).toString("utf8"));
  }
  return out;
}
const attr = (tag: string, name: string): string | undefined => {
  const m = new RegExp(`\\s${name.replace(":", "\\:")}="([^"]*)"`).exec(tag);
  return m ? decode(m[1]!) : undefined;
};
/** The text of every element named `name` in `xml`, in order. */
const textsIn = (xml: string, name: string): string[] => [...xml.matchAll(new RegExp(`<${name}(?:\\s[^>]*)?>([^<]*)</${name}>`, "g"))].map((m) => decode(m[1]!));
/** The addresses of the external links a part's relationships hold (a person sees where a link goes). */
const externalTargets = (rels: string | undefined): string[] =>
  rels === undefined ? [] : [...rels.matchAll(/<Relationship\s[^>]*>/g)].map((m) => m[0]).filter((t) => attr(t, "TargetMode") === "External").map((t) => attr(t, "Target") ?? "");
/** What a package's properties show (File › Properties): its title, subject, author, keywords and description. */
const propertiesOf = (parts: Map<string, string>): Seen[] => {
  const core = parts.get("docProps/core.xml");
  if (core === undefined) return [];
  return ["dc:title", "dc:subject", "dc:creator", "cp:keywords", "dc:description", "cp:lastModifiedBy", "cp:category"].flatMap((n) => textsIn(core, n)).map((text) => ({ where: "properties" as const, text }));
};

/** A number format code of ours (xlsx.ts `formatCode`) as how it shows a number; null for Excel's General. */
function formatOfCode(code: string): Format | null {
  if (code === "@") return { kind: "text", decimals: 0 };
  if (/^yyyy-mm-dd$/i.test(code)) return { kind: "date", decimals: 0 };
  const m = /^(#,##)?0(?:\.(0+))?(%)?$/.exec(code);
  if (!m) return null;
  return { kind: m[3] ? "percent" : m[1] ? "money" : "number", decimals: m[2]?.length ?? 0 };
}
const BUILT_IN: Record<number, string> = { 0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 14: "yyyy-mm-dd", 49: "@" };

/** What a person sees of a workbook, read back from its bytes. */
export async function workbookVisible(bytes: Buffer): Promise<Visible> {
  const parts = await partsOf(bytes);
  const strings: Seen[] = [];
  const together: string[] = [];
  const shared = [...(parts.get("xl/sharedStrings.xml") ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => unescapeOoxml(textsIn(m[1]!, "t").join("")));
  const styles = parts.get("xl/styles.xml") ?? "";
  const codes = new Map<number, string>(Object.entries(BUILT_IN).map(([k, v]) => [Number(k), v]));
  for (const m of styles.matchAll(/<numFmt\s[^>]*>/g)) codes.set(Number(attr(m[0], "numFmtId")), attr(m[0], "formatCode") ?? "General");
  const xfs = [...(/<cellXfs[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? "").matchAll(/<xf\s[^>]*>/g)].map((m) => Number(attr(m[0], "numFmtId") ?? 0));
  const workbook = parts.get("xl/workbook.xml") ?? "";
  const rels = parts.get("xl/_rels/workbook.xml.rels") ?? "";
  for (const m of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    const name = attr(m[0], "name") ?? "";
    strings.push({ where: "sheet", text: name });
    const id = attr(m[0], "r:id");
    const target = [...rels.matchAll(/<Relationship\s[^>]*>/g)].map((r) => r[0]).find((r) => attr(r, "Id") === id);
    const part = target === undefined ? undefined : `xl/${(attr(target, "Target") ?? "").replace(/^\/?xl\//, "")}`;
    const xml = part === undefined ? undefined : parts.get(part);
    if (xml === undefined) continue;
    for (const link of externalTargets(parts.get(part!.replace(/([^/]+)$/, "_rels/$1.rels")))) strings.push({ where: "link", text: link });
    // Each cell: as it shows, as it holds (what the formula bar shows of a typed number) and its formula.
    const grid: string[][] = [];
    for (const row of xml.matchAll(/<row\s[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const c of row[1]!.matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const tag = `<c ${c[1]}>`;
        const inner = c[2] ?? "";
        const col = columnIndex(attr(tag, "r") ?? "A1");
        const formula = textsIn(inner, "f")[0];
        const value = textsIn(inner, "v")[0] ?? "";
        const type = attr(tag, "t");
        let shown: string;
        if (type === "s") shown = shared[Number(value)] ?? "";
        else if (type === "inlineStr") shown = unescapeOoxml(textsIn(inner, "t").join(""));
        else if (type === "str" || type === "b" || type === "e") shown = value;
        else {
          const format = formatOfCode(codes.get(xfs[Number(attr(tag, "s") ?? 0)] ?? 0) ?? "General");
          shown = numberShown(value, format);
          if (value !== "" && value !== shown) strings.push({ where: "cell", text: value });
        }
        if (formula !== undefined) strings.push({ where: "formula", text: formula });
        strings.push({ where: "cell", text: shown });
        cells[col] = shown;
      }
      grid.push(cells);
    }
    const rowsJoined = grid.map((cells) => joined(Array.from(cells, (c) => c ?? "")));
    const width = Math.max(0, ...grid.map((r) => r.length));
    const columnsJoined = Array.from({ length: width }, (_, k) => joined(grid.map((r) => r[k] ?? "")));
    together.push(...rowsJoined, ...columnsJoined, joined([name, ...rowsJoined]));
  }
  return { strings, together };
}
/** A cell reference's column (`AB12` → 27). */
const columnIndex = (ref: string): number => {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? "A";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
};
/** A number cell's value as its format shows it (a date as its day); as it is under General or a format we do not write. */
function numberShown(value: string, format: Format | null): string {
  const exact = parseDecimal(value);
  if (format === null || exact === null || format.kind === "text") return value;
  if (format.kind === "date") return exact.q === 1n ? isoOfSerial(Number(exact.p)) : value;
  return shownExact(format, format.kind === "percent" ? { p: exact.p * 100n, q: exact.q } : exact);
}

/** What a person sees of a Word file, read back from its bytes: paragraphs (their runs together), table rows, the whole document. */
export async function documentVisible(bytes: Buffer): Promise<Visible> {
  const parts = await partsOf(bytes);
  const xml = parts.get("word/document.xml") ?? "";
  const strings: Seen[] = [...propertiesOf(parts)];
  for (const link of externalTargets(parts.get("word/_rels/document.xml.rels"))) strings.push({ where: "link", text: link });
  for (const m of xml.matchAll(/<wp:docPr\s[^>]*>/g)) for (const a of ["descr", "title"]) strings.push({ where: "caption", text: attr(m[0], a) ?? "" });
  const paragraphText = (p: string): string => [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:(tab|br)\b[^>]*\/>/g)].map((m) => (m[2] === "tab" ? "\t" : m[2] === "br" ? "\n" : decode(m[1]!))).join("");
  const paragraphs = [...xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].map((m) => paragraphText(m[0]));
  for (const text of paragraphs) strings.push({ where: "words", text });
  const rows = [...xml.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map((m) => joined([...m[0].matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].map((p) => paragraphText(p[0]))));
  return { strings, together: [...rows, joined(paragraphs)] };
}

/**
 * The guard over a file: `name` (its file name), each visible string, then each joined reading. Where the first hit was, or null when
 * nothing in it may not be sent. `hit` is the outgoing guard over the place's notes.
 */
export function guardFile(hit: (text: string) => boolean, name: string, visible: Visible): GuardWhere | null {
  if (hit(name)) return "name";
  for (const s of visible.strings) if (s.text !== "" && hit(s.text)) return s.where;
  for (const t of visible.together) if (t !== "" && hit(t)) return "together";
  for (const s of visible.kept ?? []) if (s.text !== "" && hit(s.text)) return s.where;
  return null;
}
