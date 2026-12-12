import { NOTHING, ReadError, relationships, scanPart, type Emitter, type XmlEvents } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * An Excel workbook (.xlsx) in the reading child (design 2026-12-09 §4, §5). Which sheets are visible is read from
 * `xl/workbook.xml`; a hidden sheet is never opened, named or counted. The shared strings, the styles and every visible sheet are
 * counted whole first — rows and cells over the bounds refuse the whole workbook, before any of it is read.
 *
 * What is read: `## <sheet name>` per visible sheet in workbook order, then one line per non-empty visible row — its number, then
 * its visible cells from column A to its last value, by tabs (an empty cell is an empty field; a hidden column is left out). Values
 * as last saved (a formula's cached value, never the formula); a date in ISO form; a value its number format shows blank is blank;
 * a tab, line break or backslash inside a cell is written `\t`, `\n`, `\\`. Not read: comments, phonetic guides, defined names.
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

// --- number formats ---------------------------------------------------------------------------------------------------

/** Built-in formats that show a date (with or without a time), and ones that show only a time. */
const BUILT_IN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILT_IN_TIMES = new Set([18, 19, 20, 21, 45, 46, 47]);

/** A format code's sections (split at `;` outside quotes, escapes and brackets). */
function sections(code: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === '"') {
      const close = code.indexOf('"', i + 1);
      const to = close < 0 ? code.length : close + 1;
      current += code.slice(i, to);
      i = to - 1;
    } else if (c === "\\") {
      current += code.slice(i, i + 2);
      i++;
    } else if (c === "[") {
      const close = code.indexOf("]", i + 1);
      const to = close < 0 ? code.length : close + 1;
      current += code.slice(i, to);
      i = to - 1;
    } else if (c === ";") {
      out.push(current);
      current = "";
    } else current += c;
  }
  out.push(current);
  return out;
}

/** A pair of quotes contributes no visible character, including in the text section of a number format. */
const blank = (section: string): boolean => section.replace(/\[[^\]]*\]|""/g, "").trim() === "";

/** Only the first two numeric sections can carry a comparison. Quoted and escaped brackets are literal text. */
function condition(section: string): ((n: number) => boolean) | null {
  const match = /\[(<=|>=|<>|=|<|>)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\]/i.exec(section.replace(/"[^"]*"|\\./g, ""));
  if (!match) return null;
  const limit = Number(match[2]);
  switch (match[1]) {
    case "<":
      return (n) => n < limit;
    case ">":
      return (n) => n > limit;
    case "<=":
      return (n) => n <= limit;
    case ">=":
      return (n) => n >= limit;
    case "<>":
      return (n) => n !== limit;
    default:
      return (n) => n === limit;
  }
}
/** What of a code says date or time: quoted text, escapes and brackets (but elapsed time) taken out. */
const dateLetters = (code: string): string =>
  code
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, "");

interface Style {
  /** The format's sections; none for a built-in format (none of which shows anything blank). */
  sections: string[];
  first?: ((n: number) => boolean) | null;
  second?: ((n: number) => boolean) | null;
  date: boolean;
  timeOnly: boolean;
}

function style(numFmtId: number, custom: ReadonlyMap<number, string>): Style {
  const code = custom.get(numFmtId);
  if (code === undefined) return { sections: [], date: BUILT_IN_DATES.has(numFmtId) || BUILT_IN_TIMES.has(numFmtId), timeOnly: BUILT_IN_TIMES.has(numFmtId) };
  const parts = sections(code);
  const letters = dateLetters(parts[0] ?? "");
  const date = /[dmyhs]/i.test(letters) && !/^general$/i.test(code.trim());
  return { sections: parts, first: condition(parts[0]!), second: condition(parts[1] ?? ""), date, timeOnly: date && !/[dy]/i.test(letters) };
}

/** Whether a number shows blank under `s`. */
function numberBlank(s: Style, n: number): boolean {
  const all = s.sections;
  if (all.length === 0) return false;
  // A visible alternative says nothing about this cell. Follow the comparisons in order, then the remaining numeric
  // section. In particular, the fourth section belongs to text and can never make a hidden number visible.
  if (s.first || s.second) {
    if (s.first ? s.first(n) : n >= 0) return blank(all[0]!);
    if (s.second ? s.second(n) : all.length >= 2) return blank(all[1]!);
    return all.length >= 3 && blank(all[2]!);
  }
  const section = all.length === 1 ? all[0]! : all.length === 2 ? (n < 0 ? all[1]! : all[0]!) : n > 0 ? all[0]! : n < 0 ? all[1]! : all[2]!;
  return blank(section);
}
/** Whether text shows blank under `s`: its fourth section is blank. */
const textBlank = (s: Style): boolean => s.sections.length >= 4 && blank(s.sections[3]!);
/** Whether everything shows blank under `s` (`;;;`). */
const allBlank = (s: Style): boolean => s.sections.length >= 3 && s.sections.every(blank);

const DAY_MS = 86_400_000;
/** An Excel serial date in ISO form (a date; a date and time; or a time only), or null when it is none. */
function isoDate(serial: number, date1904: boolean, timeOnly: boolean): string | null {
  if (!(serial >= 0) || serial > 2_958_465) return null;
  // The 1900 system counts a 29 February 1900 that never was: a serial before 1 March 1900 is one day later than it says.
  const days = !date1904 && serial < 61 ? serial + 1 : serial;
  const at = new Date((date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + Math.round((days * DAY_MS) / 1000) * 1000).toISOString();
  if (timeOnly) return at.slice(11, 19);
  return Number.isInteger(serial) ? at.slice(0, 10) : `${at.slice(0, 10)}T${at.slice(11, 19)}`;
}

/** A cell's text written on one line: a backslash, tab or line break as `\\`, `\t`, `\n`. */
const oneLine = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r\n|\r|\n/g, "\\n");

/** Column number of a cell reference (`AB12` → 28), or null. */
function columnOf(ref: string): number | null {
  const letters = /^([A-Z]{1,3})[0-9]+$/.exec(ref)?.[1];
  if (letters === undefined) return null;
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n <= 16_384 ? n : null;
}

const yes = (v: string | undefined): boolean => v === "1" || v === "true";

async function stylesOf(zip: Zip, part: string | null): Promise<Style[]> {
  if (part === null) return [];
  const custom = new Map<number, string>();
  const ids: number[] = [];
  let inCellXfs = false;
  await scanPart(zip, part, {
    open(name, attrs) {
      if (name === "numFmt") custom.set(Number(attrs.get("numFmtId")), attrs.get("formatCode") ?? "");
      else if (name === "cellXfs") inCellXfs = true;
      else if (name === "xf" && inCellXfs) ids.push(Number(attrs.get("numFmtId") ?? 0));
    },
    close(name) {
      if (name === "cellXfs") inCellXfs = false;
    },
    text() {},
  });
  return ids.map((id) => style(Number.isFinite(id) ? id : 0, custom));
}

async function sharedStrings(zip: Zip, part: string | null): Promise<string[]> {
  if (part === null) return [];
  const out: string[] = [];
  let current = "";
  let inText = false;
  let phonetic = 0;
  await scanPart(zip, part, {
    open(name) {
      if (name === "si") current = "";
      else if (name === "rPh") phonetic++;
      else if (name === "t") inText = true;
    },
    close(name) {
      if (name === "si") out.push(current);
      else if (name === "rPh") phonetic--;
      else if (name === "t") inText = false;
    },
    text(s) {
      if (inText && phonetic === 0) current += s;
    },
  });
  return out;
}

export async function readXlsx(zip: Zip, out: Emitter): Promise<void> {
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

  const styles = await stylesOf(zip, book.styles);
  const strings = await sharedStrings(zip, book.shared);
  const plain: Style = { sections: [], date: false, timeOnly: false };
  const shown = (type: string, s: Style, value: string, inline: string): string => {
    switch (type) {
      case "s":
        return textBlank(s) ? "" : (strings[Number(value)] ?? "");
      case "str":
        return textBlank(s) ? "" : value;
      case "inlineStr":
        return textBlank(s) ? "" : inline;
      case "b":
        return allBlank(s) ? "" : value === "1" ? "TRUE" : value === "0" ? "FALSE" : value;
      case "e":
      case "d":
        return allBlank(s) ? "" : value;
      default: {
        if (value === "") return "";
        const n = Number(value);
        if (!Number.isFinite(n)) return value;
        if (numberBlank(s, n)) return "";
        return s.date ? (isoDate(n, book.date1904, s.timeOnly) ?? value) : value;
      }
    }
  };

  for (const sheet of book.sheets) {
    out.emit(`## ${oneLine(sheet.name)}\n`);
    const hiddenColumns: Array<[number, number]> = [];
    const columnStyles: Array<{ lo: number; hi: number; style: Style }> = [];
    let rowStyle: Style | undefined;
    const columnHidden = (c: number) => hiddenColumns.some(([lo, hi]) => c >= lo && c <= hi);
    let row = 0;
    let rowHidden = false;
    let values = new Map<number, string>();
    let column = 0;
    let cell = { type: "n", style: plain, value: "", inline: "" };
    let where: "" | "v" | "is" = "";
    let inText = false;
    let phonetic = 0;
    await scanPart(zip, sheet.part, {
      open(name, attrs) {
        switch (name) {
          case "col":
            if (yes(attrs.get("hidden"))) hiddenColumns.push([Number(attrs.get("min")), Number(attrs.get("max"))]);
            if (attrs.get("style") !== undefined) {
              columnStyles.push({ lo: Number(attrs.get("min")), hi: Number(attrs.get("max")), style: styles[Number(attrs.get("style"))] ?? plain });
            }
            break;
          case "row": {
            const r = attrs.get("r");
            row = r === undefined ? row + 1 : Number(r);
            if (!Number.isSafeInteger(row) || row < 1) throw new ReadError("damaged", "a row without its number");
            rowHidden = yes(attrs.get("hidden"));
            rowStyle = yes(attrs.get("customFormat")) ? styles[Number(attrs.get("s") ?? 0)] : undefined;
            values = new Map();
            column = 0;
            break;
          }
          case "c": {
            const ref = attrs.get("r");
            const c = ref === undefined ? column + 1 : columnOf(ref);
            if (c === null) throw new ReadError("damaged", "a cell without its place");
            column = c;
            // An absent style can still hide the value through the row or column. An explicit zero, on the other hand,
            // selects the workbook's first style, even when the rest of the row is blank.
            const own = attrs.get("s");
            const s = own === undefined ? rowStyle ?? columnStyles.find(({ lo, hi }) => lo <= c && c <= hi)?.style : styles[Number(own)];
            cell = { type: attrs.get("t") ?? "n", style: s ?? styles[0] ?? plain, value: "", inline: "" };
            break;
          }
          case "v":
            where = "v";
            break;
          case "is":
            where = "is";
            break;
          case "t":
            inText = true;
            break;
          case "rPh":
            phonetic++;
            break;
        }
      },
      close(name) {
        switch (name) {
          case "v":
          case "is":
            where = "";
            break;
          case "t":
            inText = false;
            break;
          case "rPh":
            phonetic--;
            break;
          case "c":
            if (!rowHidden && !columnHidden(column)) {
              const text = shown(cell.type, cell.style, cell.value, cell.inline);
              if (text !== "") values.set(column, text);
            }
            break;
          case "row": {
            if (rowHidden || values.size === 0) break;
            const last = Math.max(...values.keys());
            // A few bytes in each cell can point at the same very long shared string. Building an escaped line first
            // multiplies that string by the width of the row before the page counter gets any say. Let it stop us at
            // any field, keeping the tabs for the empty places and the very same line ending across page boundaries.
            out.emit(String(row));
            for (let c = 1; c <= last; c++) if (!columnHidden(c)) out.emit(`\t${oneLine(values.get(c) ?? "")}`);
            out.emit("\n");
            break;
          }
        }
      },
      text(s) {
        if (where === "v") cell.value += s;
        else if (where === "is" && inText && phonetic === 0) cell.inline += s;
      },
    });
  }
}
