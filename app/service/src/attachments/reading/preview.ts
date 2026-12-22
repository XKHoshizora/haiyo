import { PREVIEW_LINES, shorten, type DocumentPreview } from "../making/document.ts";
import { PREVIEW_CELL_MAX, PREVIEW_COLUMNS, PREVIEW_ROWS, shortenCell, type Preview } from "../making/table.ts";
import { withoutText } from "../names.ts";
import type { ReadKind } from "./launch.ts";

/** How much of a file's text its preview is made from. */
export const PREVIEW_CHARS = 8_000;

/** Undo xlsx.ts's escaping in one pass so a literal backslash followed by a letter stays literal. */
function unescapeCell(value: string): string {
  return value.replace(/\\([tn\\])/g, (_, c) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));
}

const blank = (s: string): boolean => s.trim() === "";

/** A page can end in the middle of a sheet. Even a complete page gives no counts for the workbook. */
function workbook(lines: string[]): Preview | null {
  const kept: string[][] = [];
  let sheet = false;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (sheet) break;
      sheet = true;
      continue;
    }
    if (!sheet || !/^\d+\t/.test(line)) continue;
    const row = line.split("\t").slice(1).map(unescapeCell);
    if (!kept.length && row.every(blank)) continue;
    kept.push(row);
    if (kept.length === PREVIEW_ROWS + 1) break;
  }
  // A table that starts in column B is shown from there, not beside an empty column.
  const left = Math.min(...kept.map((row) => row.findIndex((s) => !blank(s))).filter((at) => at >= 0));
  const [columns, ...rows] = kept.map((row) => row.slice(left, left + PREVIEW_COLUMNS).map((s) => shortenCell(s, PREVIEW_CELL_MAX)));
  if (!columns) return null;
  // A merged heading can occupy just A1 above a table several columns wide.
  const width = Math.max(columns.length, ...rows.map((r) => r.length));
  while (columns.length < width) columns.push("");
  return { columns, rows };
}

/** The opening of a file as the reader actually found it, whatever its name and stored type. */
export function previewFromText(kind: ReadKind, text: string, end = true): Preview | DocumentPreview | null {
  const lines = text.split(/\r\n?|\n/);
  // A page that stopped before the file did may have stopped inside its last line: 12 is not what a cell holding 12345 says.
  if (!end) lines.pop();
  if (kind === "xlsx") return workbook(lines);
  // 「## 第 N 页」 is the reader's own heading of a slide; in a Word or a text file such a line is the person's own words.
  const [title, ...rest] = lines.map((s) => s.trim()).filter((s) => s !== "" && !(kind === "pptx" && /^## 第 \d+ 页$/.test(s)));
  return title ? { title: shorten(title), lines: rest.slice(0, PREVIEW_LINES).map(shorten) } : null;
}

/** The preview of a text file whose words are at hand (one an Agent wrote): the same as an upload's; null for a drawing. */
export const previewOfWritten = (file: { name: string; mime: string }, content: string): Preview | DocumentPreview | null =>
  withoutText({ ...file, inline: false }) ? null : previewFromText("text", content.slice(0, PREVIEW_CHARS), content.length <= PREVIEW_CHARS);
