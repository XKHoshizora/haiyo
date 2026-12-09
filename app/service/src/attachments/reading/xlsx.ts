import { NOTHING, ReadError, relationships, scanPart, type Emitter, type XmlEvents } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * An Excel workbook (.xlsx) in the reading child (design 2026-12-09 §4, §5). Which sheets are visible is read from
 * `xl/workbook.xml`; a hidden sheet is never opened, named or counted. The shared strings, the styles and every visible sheet are
 * counted whole first — rows and cells over the bounds refuse the whole workbook, before any of it is read.
 */

/** The part that makes a zip a workbook. */
export const XLSX_MAIN = "xl/workbook.xml";
/** Rows, and cells, of the visible sheets together. */
export const SHEETS_MAX_ROWS = 200_000;
export const SHEETS_MAX_CELLS = 2_000_000;

interface Workbook {
  /** The visible sheets in workbook order: their names and parts. */
  sheets: Array<{ name: string; part: string }>;
  shared: string | null;
  styles: string | null;
  date1904: boolean;
}

async function workbook(zip: Zip): Promise<Workbook> {
  const listed: Array<{ name: string; state: string | undefined; rel: string | undefined }> = [];
  let date1904 = false;
  await scanPart(zip, XLSX_MAIN, {
    open(name, attrs) {
      if (name === "sheet") listed.push({ name: attrs.get("name") ?? "", state: attrs.get("state"), rel: attrs.prefixed("id") });
      else if (name === "workbookPr") date1904 = ["1", "true"].includes(attrs.get("date1904") ?? "");
    },
    close() {},
    text() {},
  });
  const rels = await relationships(zip, XLSX_MAIN);
  const sheets: Workbook["sheets"] = [];
  for (const s of listed) {
    if (s.state === "hidden" || s.state === "veryHidden") continue;
    const rel = s.rel === undefined ? undefined : rels.get(s.rel);
    if (rel === undefined) throw new ReadError("damaged", "a sheet without its part");
    // A chart sheet holds no cells: its picture is not read.
    if (rel.type === "worksheet") sheets.push({ name: s.name, part: rel.part });
  }
  const of = (type: string) => [...rels.values()].find((r) => r.type === type)?.part ?? null;
  return { sheets, shared: of("sharedStrings"), styles: of("styles"), date1904 };
}

export async function readXlsx(zip: Zip, _out: Emitter): Promise<void> {
  const book = await workbook(zip);
  if (book.shared !== null) await scanPart(zip, book.shared, NOTHING);
  if (book.styles !== null) await scanPart(zip, book.styles, NOTHING);
  let rows = 0;
  let cells = 0;
  const counting: XmlEvents = {
    open(name) {
      if (name === "row" && ++rows > SHEETS_MAX_ROWS) throw new ReadError("too_big", "too many rows");
      if (name === "c" && ++cells > SHEETS_MAX_CELLS) throw new ReadError("too_big", "too many cells");
    },
    close() {},
    text() {},
  };
  for (const sheet of book.sheets) await scanPart(zip, sheet.part, counting);
}
