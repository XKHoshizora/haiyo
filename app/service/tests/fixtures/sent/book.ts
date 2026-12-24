import { columnLetters, dateSerial } from "../../../src/attachments/making/table.ts";
import { esc, xlsx } from "../reading/make.ts";

/**
 * Workbooks as people keep them, from a few lines of cells (design 2026-12-24): a number as its format shows it, a day as the serial it is
 * kept as, a formula with the value it was saved with or without one, merged and hidden cells. Invented, every one.
 */

/** Text; a number; `as`: under a number format; `day`: a day as Excel keeps one; `f`: a formula, `v` its saved value. */
export type Cell = string | number | null | { n: number; as: string } | { day: string; as?: string } | { f: string; v?: number | string; as?: string };
export interface Page {
  name: string;
  rows: Cell[][];
  merges?: string[];
  /** The numbers of rows that are hidden, and of columns. */
  hidden?: number[];
  hiddenColumns?: number[];
}

export function book(...pages: Page[]): Buffer {
  const codes = ["General"];
  const styleOf = (code: string | undefined): number => {
    if (code === undefined) return 0;
    if (!codes.includes(code)) codes.push(code);
    return codes.indexOf(code);
  };
  const shared: string[] = [];
  const text = (s: string): number => shared.push(s) - 1;
  const cellXml = (c: Cell, ref: string): string => {
    if (c === null) return "";
    if (typeof c === "string") return `<c r="${ref}" t="s"><v>${text(c)}</v></c>`;
    if (typeof c === "number") return `<c r="${ref}"><v>${c}</v></c>`;
    if ("day" in c) return `<c r="${ref}" s="${styleOf(c.as ?? "yyyy/m/d")}"><v>${dateSerial(c.day)}</v></c>`;
    if ("n" in c) return `<c r="${ref}" s="${styleOf(c.as)}"><v>${c.n}</v></c>`;
    const value = c.v === undefined ? "" : `<v>${esc(String(c.v))}</v>`;
    return `<c r="${ref}" s="${styleOf(c.as)}"${typeof c.v === "string" ? ' t="str"' : ""}><f>${esc(c.f)}</f>${value}</c>`;
  };
  const sheets = pages.map((p) => ({
    name: p.name,
    xml:
      ((p.hiddenColumns ?? []).length === 0 ? "" : `<cols>${p.hiddenColumns!.map((c) => `<col min="${c}" max="${c}" width="9" hidden="1"/>`).join("")}</cols>`) +
      `<sheetData>${p.rows.map((row, r) => (row.length === 0 ? "" : `<row r="${r + 1}"${p.hidden?.includes(r + 1) ? ' hidden="1"' : ""}>${row.map((c, i) => cellXml(c, `${columnLetters(i)}${r + 1}`)).join("")}</row>`)).join("")}</sheetData>` +
      ((p.merges ?? []).length === 0 ? "" : `<mergeCells count="${p.merges!.length}">${p.merges!.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>`),
  }));
  return xlsx({ sheets, shared, xfs: codes.map((_, i) => (i === 0 ? 0 : 163 + i)), formats: Object.fromEntries(codes.slice(1).map((c, i) => [164 + i, c])) });
}

export interface Sample {
  name: string;
  /** A workbook's bytes, or a delimited text. */
  file: Buffer | string;
  sheets?: unknown;
  chart?: unknown;
  only?: unknown;
  without?: unknown;
  /** What is drawn: its names, and each column's numbers as they are shown. */
  drawn?: { labels: string[]; values: string[][] };
  /** What the new file holds. */
  rows?: number;
  columns?: string[];
  /** The totals under it, and what its columns are counted in. */
  totals?: Record<string, number>;
  units?: Record<string, string | undefined>;
  /** Whole rows of the new file's first sheet, by their place. */
  cells?: Record<number, unknown[]>;
  /** What the model has to be told, and what it must not be. */
  says?: string[];
  never?: string[];
  /** Why nothing is made. */
  refused?: string[];
}
