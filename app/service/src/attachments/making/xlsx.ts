import { deflateRawSync, crc32 } from "node:zlib";
import { cellText, columnLetters, dateSerial, formulaOf, languageOf, readLink, shownValue, tidy, type Checked, type ColumnType, type TotalKind } from "./table.ts";

/**
 * The Excel writer (design 2026-12-16 §1, §5: our own, no package): a checked table (table.ts) laid out (`workbookOf`) and written as
 * an Office Open XML workbook (`writeXlsx`) that Excel, Numbers, LibreOffice, Google Sheets and WPS open without a repair message —
 * the parts and their order as ECMA-376 requires them, nothing optional that could be wrong.
 *
 *  - The package: `[Content_Types].xml`, the relationships, the workbook, the styles, the shared strings, one part per sheet (and its
 *    relationships when it has links). No theme, no document properties, no calculation chain: every reader does without them.
 *  - Every text is a shared string (`t="s"`), never a formula and never an inline string; `_xHHHH_` in a text is escaped as Excel
 *    reads it (`_x005F_`), what XML cannot hold is taken out, and text columns are formatted as Text (`@`), so even retyping a cell
 *    in Excel keeps it text.
 *  - A formula only where we write one from `calc` or `total`, WITH the value we calculated beside it (`<v>`), so a phone's preview or
 *    our own reader shows the right number; the workbook asks to be calculated on open (`fullCalcOnLoad`).
 *  - Dates as serials of the 1900 system (with its 29 February 1900); numbers formatted by their column: money with separators and
 *    two decimals only when one is not whole, a percent with as many decimals as it needs (at most two), a date `yyyy-mm-dd`.
 *  - The header bold, frozen and filtered; column widths by the widest value, an East Asian wide character counting two; the source
 *    column grey; a link a real hyperlink (an http or https address only). Sheet names by Excel's rules: at most 31 characters, none
 *    of `\ / ? * [ ] :`, not starting or ending with `'`, not `History`, unique.
 *  - The font Office uses for the table's language: 等线 for Chinese, 游ゴシック for Japanese, Calibri otherwise.
 *
 * Runs in the making worker (worker.ts): erasable TypeScript only, no import beyond Node and table.ts.
 */

type Format = "general" | "text" | "int" | "dec2" | "pct0" | "pct1" | "pct2" | "date";
type Font = "plain" | "bold" | "grey" | "link";
/** A cell as the writer writes it: text (`s`) or a number (`n`, with its formula `f`); its format and font. */
export interface WCell {
  s?: string;
  n?: number;
  f?: string;
  /** A link's address as it parses (`URL.href`). */
  link?: string;
  format: Format;
  font: Font;
  wrap?: boolean;
}
export interface WSheet {
  name: string;
  /** Each column's width (Excel's unit: a digit's width), and its format and font for cells written later (`<col style>`). */
  columns: Array<{ width: number; format: Format; font: Font }>;
  header: string[];
  rows: Array<Array<WCell | null>>;
  totals: Array<WCell | null> | null;
}
export interface Workbook {
  font: { name: string; charset: number; family: number };
  sheets: WSheet[];
}

const FONTS = {
  zh: { name: "等线", charset: 134, family: 2 },
  ja: { name: "游ゴシック", charset: 128, family: 3 },
  en: { name: "Calibri", charset: 0, family: 2 },
} as const;

/** The words of a totals row's first cell, by the language and the kind of every total in the row (mixed: Excel's own word). */
const TOTAL_WORDS: Record<"zh" | "ja" | "en", Record<TotalKind | "mixed", string>> = {
  zh: { sum: "合计", average: "平均", min: "最小值", max: "最大值", count: "计数", mixed: "汇总" },
  ja: { sum: "合計", average: "平均", min: "最小", max: "最大", count: "個数", mixed: "集計" },
  en: { sum: "Total", average: "Average", min: "Min", max: "Max", count: "Count", mixed: "Total" },
};

/** Whether a code point is East Asian wide or full-width (two columns in a cell). */
function wide(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}
/** How wide a text shows: its widest line, a wide character counting two. */
export function displayWidth(text: string): number {
  let most = 0;
  for (const line of text.split("\n")) {
    let w = 0;
    for (const ch of line) w += wide(ch.codePointAt(0)!) ? 2 : 1;
    most = Math.max(most, w);
  }
  return most;
}

/** Excel's sheet-name rules applied to `wanted`, unique among `taken` (compared without case). */
export function sheetName(wanted: string, index: number, taken: Set<string>): string {
  let name = wanted.replace(/[\\/?*[\]:]/g, "_").replace(/[\t\n]/g, " ").trim().replace(/^'+|'+$/g, "").trim();
  if (name === "") name = `Sheet${index + 1}`;
  if (name.toUpperCase() === "HISTORY") name = `${name}_`;
  const fit = (s: string, max: number): string => {
    // At most `max` UTF-16 units (Excel counts them), never splitting a pair.
    let out = "";
    for (const ch of s) {
      if (out.length + ch.length > max) break;
      out += ch;
    }
    return out.replace(/'+$/, "");
  };
  let candidate = fit(name, 31);
  for (let n = 2; taken.has(candidate.toUpperCase()); n++) candidate = `${fit(name, 31 - ` (${n})`.length)} (${n})`;
  taken.add(candidate.toUpperCase());
  return candidate;
}

/**
 * The format a column's numbers show in: by its type and whether every value of it is whole (or how many decimals a percent needs).
 * `values` as the file holds them (a percent as a fraction of one).
 */
function formatOf(type: ColumnType, values: number[]): Format {
  switch (type) {
    case "text":
    case "source":
    case "link":
      return "text";
    case "date":
      return "date";
    case "money":
      return values.every((v) => Number.isInteger(tidy(v))) ? "int" : "dec2";
    case "percent": {
      const decimals = Math.max(0, ...values.map((v) => decimalsOf(tidy(v * 100))));
      return decimals === 0 ? "pct0" : decimals === 1 ? "pct1" : "pct2";
    }
    default:
      return "general";
  }
}
const decimalsOf = (n: number): number => {
  const s = String(Number(n.toFixed(2)));
  return s.includes(".") ? s.split(".")[1]!.length : 0;
};

/** The layout of a checked table: what each cell is, its format and font, the column widths, the totals row. */
export function workbookOf(checked: Checked): Workbook {
  const { table, calculated, totals, exprs } = checked;
  const texts: string[] = [];
  for (const s of table.sheets) {
    texts.push(s.name, ...s.columns.map((c) => c.title));
    for (const row of s.rows) for (const v of row) if (typeof v === "string") texts.push(v);
  }
  const language = languageOf(texts);
  const taken = new Set<string>();
  const sheets = table.sheets.map((sheet, s): WSheet => {
    const values = calculated[s]!;
    const formats = sheet.columns.map((col, c) => {
      // As the file holds them: a typed percent (15) as its fraction (0.15); a calc's value and a total are already.
      const held = col.type === "percent" && col.calc === undefined ? (v: number) => v / 100 : (v: number) => v;
      const ns = sheet.rows.flatMap((row, r): number[] => {
        const v = col.calc !== undefined ? values[r]![c] : row[c];
        return typeof v === "number" ? [held(v)] : [];
      });
      const t = totals[s]![c];
      return formatOf(col.type, col.total === "count" || t === undefined ? ns : [...ns, t]);
    });
    const fontOf = (type: ColumnType): Font => (type === "source" ? "grey" : type === "link" ? "link" : "plain");
    const rows = sheet.rows.map((row, r) =>
      sheet.columns.map((col, c): WCell | null => {
        const format = formats[c]!;
        if (col.calc !== undefined) {
          const v = values[r]![c];
          // A row a cell of whose calc is empty has nothing here: no formula that would show a number made of the others alone.
          if (v === null || v === undefined) return null;
          return { n: v, f: formulaOf(exprs[s]![c]!, r + 2), format, font: "plain" };
        }
        const v = row[c];
        if (v === null || v === undefined) return null;
        switch (col.type) {
          case "number":
          case "money":
            return { n: v as number, format, font: "plain" };
          case "percent":
            return { n: tidy((v as number) / 100), format, font: "plain" };
          case "date":
            return { n: dateSerial(v as string), format, font: "plain" };
          case "link": {
            const link = readLink(v as string);
            return { s: v as string, ...(link === null ? {} : { link }), format, font: "link" };
          }
          default:
            return { s: v as string, format, font: fontOf(col.type), ...((v as string).includes("\n") ? { wrap: true } : {}) };
        }
      }),
    );
    // The totals row: under the rows; the first text column left of every total names their kind (one word for one kind, Excel's own
    // word for several), when there is such a column.
    const kinds = [...new Set(sheet.columns.flatMap((c) => (c.total === undefined ? [] : [c.total])))];
    let totalRow: WSheet["totals"] = null;
    if (kinds.length > 0) {
      const last = sheet.rows.length + 1;
      totalRow = sheet.columns.map((col, c): WCell | null => {
        const t = totals[s]![c];
        if (t === undefined || col.total === undefined) return null;
        const range = `${columnLetters(c)}2:${columnLetters(c)}${last}`;
        const fn = { sum: "SUM", average: "AVERAGE", min: "MIN", max: "MAX", count: "COUNTA" }[col.total];
        const format: Format = col.total === "count" ? "general" : formats[c] === "text" ? "general" : formats[c]!;
        return { n: t, f: `${fn}(${range})`, format, font: "bold" };
      });
      const firstTotal = sheet.columns.findIndex((c) => c.total !== undefined);
      const labelAt = sheet.columns.findIndex((c, i) => i < firstTotal && c.type === "text" && c.calc === undefined);
      if (labelAt >= 0) totalRow[labelAt] = { s: TOTAL_WORDS[language][kinds.length === 1 ? kinds[0]! : "mixed"], format: "text", font: "bold" };
    }
    const widthOf = (c: number): number => {
      const col = sheet.columns[c]!;
      let most = displayWidth(col.title) + 3; // the filter's button beside the title
      for (const [r, row] of sheet.rows.entries()) {
        const v = col.calc !== undefined ? (values[r]![c] ?? null) : row[c] ?? null;
        most = Math.max(most, displayWidth(shownValue(col.type, v, col.calc !== undefined)) + 2);
      }
      const t = totals[s]![c];
      if (t !== undefined) most = Math.max(most, displayWidth(shownValue(col.type, t, true)) + 3);
      return Math.min(60, Math.max(6, most));
    };
    return {
      name: sheetName(sheet.name, s, taken),
      columns: sheet.columns.map((col, c) => ({ width: widthOf(c), format: formats[c]!, font: fontOf(col.type) })),
      header: sheet.columns.map((c) => c.title),
      rows,
      totals: totalRow,
    };
  });
  return { font: FONTS[language], sheets };
}

// --- XML ---------------------------------------------------------------------------------------------------------------------

/** What XML 1.0 cannot hold, taken out (table.ts `cellText` has already; a second time costs nothing). */
const xmlSafe = (s: string): string => cellText(s).replace(/[^\t\n\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
const escapeText = (s: string): string => xmlSafe(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeAttr = (s: string): string => escapeText(s).replace(/"/g, "&quot;").replace(/\n/g, "&#10;").replace(/\t/g, "&#9;");
/** Excel reads `_x0041_` in a text as the character it names: a text that holds such a sequence keeps it by escaping its `_`. */
export const escapeUnderscores = (s: string): string => s.replace(/_(x[0-9A-Fa-f]{4}_)/g, "_x005F_$1");

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL = "http://schemas.openxmlformats.org/package/2006/relationships";

/** The number formats: built-in where Excel has one, ours from 164. */
const NUMBER_FORMATS: Record<Format, number> = { general: 0, text: 49, int: 3, dec2: 4, pct0: 9, pct2: 10, pct1: 165, date: 164 };
const CUSTOM_FORMATS: Array<[number, string]> = [
  [164, "yyyy-mm-dd"],
  [165, "0.0%"],
];
const FONT_IDS: Record<Font, number> = { plain: 0, bold: 1, grey: 2, link: 3 };

/** The styles in use (`cellXfs`): index 0 the default, then each format, font and wrap met, in the order met. */
class Styles {
  private readonly ids = new Map<string, number>([["general|plain|", 0]]);
  private readonly list: Array<{ format: Format; font: Font; wrap: boolean }> = [{ format: "general", font: "plain", wrap: false }];
  of(format: Format, font: Font, wrap = false): number {
    const k = `${format}|${font}|${wrap ? "w" : ""}`;
    let id = this.ids.get(k);
    if (id === undefined) {
      id = this.list.length;
      this.ids.set(k, id);
      this.list.push({ format, font, wrap });
    }
    return id;
  }
  xml(font: Workbook["font"]): string {
    const face = `<sz val="11"/><name val="${escapeAttr(font.name)}"/><family val="${font.family}"/>${font.charset === 0 ? "" : `<charset val="${font.charset}"/>`}`;
    const fonts = [
      `<font>${face}</font>`,
      `<font><b/>${face}</font>`,
      `<font><sz val="11"/><color rgb="FF7F7F7F"/><name val="${escapeAttr(font.name)}"/><family val="${font.family}"/>${font.charset === 0 ? "" : `<charset val="${font.charset}"/>`}</font>`,
      `<font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="${escapeAttr(font.name)}"/><family val="${font.family}"/>${font.charset === 0 ? "" : `<charset val="${font.charset}"/>`}</font>`,
    ];
    const xfs = this.list.map(({ format, font: f, wrap }) => {
      const numFmtId = NUMBER_FORMATS[format];
      const attrs = `numFmtId="${numFmtId}" fontId="${FONT_IDS[f]}" fillId="0" borderId="0" xfId="0"${numFmtId === 0 ? "" : ' applyNumberFormat="1"'}${f === "plain" ? "" : ' applyFont="1"'}`;
      return wrap ? `<xf ${attrs} applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>` : `<xf ${attrs}/>`;
    });
    return (
      `${XML_HEAD}<styleSheet xmlns="${MAIN}">` +
      `<numFmts count="${CUSTOM_FORMATS.length}">${CUSTOM_FORMATS.map(([id, code]) => `<numFmt numFmtId="${id}" formatCode="${escapeAttr(code)}"/>`).join("")}</numFmts>` +
      `<fonts count="${fonts.length}">${fonts.join("")}</fonts>` +
      '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
      '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
      "</styleSheet>"
    );
  }
}

/** The shared strings in use, each once, in the order met. */
class Strings {
  private readonly ids = new Map<string, number>();
  private readonly list: string[] = [];
  count = 0;
  of(s: string): number {
    this.count++;
    let id = this.ids.get(s);
    if (id === undefined) {
      id = this.list.length;
      this.ids.set(s, id);
      this.list.push(s);
    }
    return id;
  }
  xml(): string {
    const items = this.list.map((s) => {
      const text = escapeText(escapeUnderscores(s));
      // Spaces at either end, or a line break, are kept only when said so.
      return /^\s|\s$|\n|\t/.test(s) ? `<si><t xml:space="preserve">${text}</t></si>` : `<si><t>${text}</t></si>`;
    });
    return `${XML_HEAD}<sst xmlns="${MAIN}" count="${this.count}" uniqueCount="${this.list.length}">${items.join("")}</sst>`;
  }
}

/** A number as a cell's `<v>` holds it: 15 significant digits, the exponent Excel reads. */
const numberText = (n: number): string => String(tidy(n)).replace("e+", "E+").replace("e-", "E-");

function sheetXml(sheet: WSheet, index: number, styles: Styles, strings: Strings): { xml: string; links: string[] } {
  const width = sheet.header.length;
  const last = columnLetters(width - 1);
  const dataEnd = sheet.rows.length + 1;
  const end = sheet.totals === null ? dataEnd : dataEnd + 1;
  const links: string[] = [];
  const hyperlinks: string[] = [];
  const cell = (c: WCell | null, ref: string): string => {
    if (c === null) return "";
    const s = styles.of(c.format, c.font, c.wrap === true);
    if (c.s !== undefined) {
      if (c.link !== undefined) {
        links.push(c.link);
        hyperlinks.push(`<hyperlink ref="${ref}" r:id="rId${links.length}"/>`);
      }
      return `<c r="${ref}" s="${s}" t="s"><v>${strings.of(c.s)}</v></c>`;
    }
    const formula = c.f === undefined ? "" : `<f>${escapeText(c.f)}</f>`;
    return `<c r="${ref}" s="${s}">${formula}<v>${numberText(c.n!)}</v></c>`;
  };
  const rowXml = (cells: Array<WCell | null>, r: number): string => `<row r="${r}">${cells.map((c, i) => cell(c, `${columnLetters(i)}${r}`)).join("")}</row>`;
  const header = sheet.header.map((title): WCell => ({ s: title, format: "text", font: "bold" }));
  const rows = [rowXml(header, 1), ...sheet.rows.map((row, i) => rowXml(row, i + 2)), ...(sheet.totals === null ? [] : [rowXml(sheet.totals, dataEnd + 1)])];
  const cols = sheet.columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" style="${styles.of(c.format, c.font)}" customWidth="1"/>`);
  const view =
    `<sheetViews><sheetView workbookViewId="0"${index === 0 ? ' tabSelected="1"' : ""}>` +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>' +
    "</sheetView></sheetViews>";
  const xml =
    `${XML_HEAD}<worksheet xmlns="${MAIN}" xmlns:r="${REL}">` +
    `<dimension ref="A1:${last}${end}"/>` +
    view +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    `<cols>${cols.join("")}</cols>` +
    `<sheetData>${rows.join("")}</sheetData>` +
    `<autoFilter ref="A1:${last}${dataEnd}"/>` +
    (hyperlinks.length > 0 ? `<hyperlinks>${hyperlinks.join("")}</hyperlinks>` : "") +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    `<ignoredErrors><ignoredError sqref="A1:${last}${end}" numberStoredAsText="1"/></ignoredErrors>` +
    "</worksheet>";
  return { xml, links };
}

/** A sheet's name inside a formula or a defined name: always quoted, a quote doubled. */
const quotedSheet = (name: string): string => `'${name.replace(/'/g, "''")}'`;

/** The workbook's files, in the order they are zipped. */
export function xlsxParts(book: Workbook): Array<{ name: string; data: string }> {
  const styles = new Styles();
  const strings = new Strings();
  const sheets = book.sheets.map((s, i) => sheetXml(s, i, styles, strings));
  const sheetParts = sheets.map((_, i) => `xl/worksheets/sheet${i + 1}.xml`);
  const types =
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheetParts.map((p) => `<Override PartName="/${p}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    "</Types>";
  const rootRels = `${XML_HEAD}<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const n = book.sheets.length;
  const workbookRels =
    `${XML_HEAD}<Relationships xmlns="${PACKAGE_REL}">` +
    sheetParts.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
    `<Relationship Id="rId${n + 1}" Type="${REL}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${n + 2}" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>` +
    "</Relationships>";
  const filters = book.sheets.map(
    (s, i) => `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escapeText(`${quotedSheet(s.name)}!$A$1:$${columnLetters(s.header.length - 1)}$${s.rows.length + 1}`)}</definedName>`,
  );
  const workbook =
    `${XML_HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}">` +
    "<workbookPr/>" +
    '<bookViews><workbookView activeTab="0"/></bookViews>' +
    `<sheets>${book.sheets.map((s, i) => `<sheet name="${escapeAttr(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>` +
    `<definedNames>${filters.join("")}</definedNames>` +
    '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
    "</workbook>";
  const parts: Array<{ name: string; data: string }> = [
    { name: "[Content_Types].xml", data: types },
    { name: "_rels/.rels", data: rootRels },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: workbookRels },
  ];
  for (const [i, s] of sheets.entries()) {
    parts.push({ name: sheetParts[i]!, data: s.xml });
    if (s.links.length > 0) {
      const rels = s.links.map((url, k) => `<Relationship Id="rId${k + 1}" Type="${REL}/hyperlink" Target="${escapeAttr(url)}" TargetMode="External"/>`);
      parts.push({ name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, data: `${XML_HEAD}<Relationships xmlns="${PACKAGE_REL}">${rels.join("")}</Relationships>` });
    }
  }
  // Written last: they hold every style and string the sheets used.
  parts.push({ name: "xl/styles.xml", data: styles.xml(book.font) }, { name: "xl/sharedStrings.xml", data: strings.xml() });
  return parts;
}

/** The workbook's bytes: its parts deflated into a zip. */
export function writeXlsx(book: Workbook): Buffer {
  return zipOf(xlsxParts(book).map((p) => ({ name: p.name, data: Buffer.from(p.data, "utf8") })));
}

/** 1980-01-01 00:00 in a zip's DOS date and time: a valid date (some readers refuse 0). */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;

/** A zip of `entries`, each deflated, in their order: local headers, the directory, its end. No Zip64: a workbook is far smaller. */
export function zipOf(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const out: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 6 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(packed.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt32LE(offset, 42);
    out.push(local, nameBytes, packed);
    central.push(dir, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...out, directory, end]);
}

/**
 * What our own reader (attachments/reading/xlsx.ts) must read back from the workbook, line for line: each sheet's `## name`, then
 * every row that shows something, its number and its cells to the last that shows anything — a number as written, a date as its
 * ISO day, a text as written with its `_x` escaped and its tab, line break and backslash written `\t`, `\n`, `\\`.
 */
export function expectedText(book: Workbook): string {
  const oneLine = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\r\n|\r|\n/g, "\\n");
  const shown = (c: WCell | null): string => {
    if (c === null) return "";
    if (c.s !== undefined) return oneLine(xmlSafe(escapeUnderscores(c.s)));
    if (c.format === "date") {
      const at = new Date(Date.UTC(1899, 11, 30) + (c.n! < 61 ? c.n! + 1 : c.n!) * 86_400_000).toISOString();
      return at.slice(0, 10);
    }
    return numberText(c.n!);
  };
  let out = "";
  for (const sheet of book.sheets) {
    out += `## ${oneLine(sheet.name)}\n`;
    const header = sheet.header.map((title): WCell => ({ s: title, format: "text", font: "bold" }));
    const all = [header, ...sheet.rows, ...(sheet.totals === null ? [] : [sheet.totals])];
    for (const [i, row] of all.entries()) {
      const cells = row.map(shown);
      let last = cells.length;
      while (last > 0 && cells[last - 1] === "") last--;
      if (last === 0) continue;
      out += `${i + 1}${cells.slice(0, last).map((c) => `\t${c}`).join("")}\n`;
    }
  }
  return out;
}
