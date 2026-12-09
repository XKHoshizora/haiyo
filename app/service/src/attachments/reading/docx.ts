import { NOTHING, scanPart, type Attrs, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A Word document (.docx) in the reading child (design 2026-12-09 §5): only `word/document.xml` is opened — never comments,
 * headers, footers, notes, properties or embedded files. It is counted whole first (scan.ts), then read.
 *
 * What the sender sees on the saved page, nothing else: paragraphs and table rows as lines (a row's cells by tabs, a cell's
 * paragraphs joined by a space); tracked insertions are shown, tracked deletions and moves away are not; neither is text formatted
 * hidden (`w:vanish`), a field's code (its result is shown), a picture's name or description, or the fallback copy of content
 * Word writes twice (`mc:Fallback`).
 */

/** The part that makes a zip a Word document. */
export const DOCX_MAIN = "word/document.xml";

/**
 * Paragraphs and tables as lines, for Word and PowerPoint alike: a row's cells by tabs and a row a line (in a table inside a table,
 * spaces); a cell's paragraphs joined by one space; a tab or a line break inside a table, a space.
 */
export class Flow {
  private readonly out: Emitter;
  private readonly tables: Array<{ cells: number; filled: boolean; pending: string }> = [];
  constructor(out: Emitter) {
    this.out = out;
  }
  text(s: string): void {
    if (s === "") return;
    const table = this.tables.at(-1);
    if (table !== undefined && table.pending !== "") {
      this.out.emit(table.pending);
      table.pending = "";
    }
    for (const t of this.tables) t.filled = true;
    this.out.emit(s);
  }
  tab(): void {
    this.text(this.tables.length > 0 ? " " : "\t");
  }
  lineBreak(): void {
    this.text(this.tables.length > 0 ? " " : "\n");
  }
  paragraphEnd(): void {
    const table = this.tables.at(-1);
    if (table === undefined) this.out.emit("\n");
    else if (table.filled) table.pending = " ";
  }
  tableStart(): void {
    this.tables.push({ cells: 0, filled: false, pending: "" });
  }
  tableEnd(): void {
    this.tables.pop();
  }
  rowStart(): void {
    const table = this.tables.at(-1);
    if (table !== undefined) table.cells = 0;
  }
  cellStart(): void {
    const table = this.tables.at(-1);
    if (table === undefined) return;
    if (table.cells > 0) this.out.emit(this.tables.length === 1 ? "\t" : " ");
    table.cells++;
    table.filled = false;
    table.pending = "";
  }
  rowEnd(): void {
    if (this.tables.length > 0) this.out.emit(this.tables.length === 1 ? "\n" : " ");
  }
}

/** Elements whose content is not on the page (or holds no text of it): skipped whole. */
const UNSEEN = new Set(["del", "moveFrom", "delText", "instrText", "Fallback", "pPr", "sdtPr", "tblPr", "trPr", "tcPr", "sectPr", "rPrChange", "pPrChange", "fldData", "object"]);

/** An on/off property's value: absent or anything but 0, false, off means on. */
const on = (attrs: Attrs): boolean => !["0", "false", "off"].includes(attrs.prefixed("val") ?? attrs.get("val") ?? "1");

export async function readDocx(zip: Zip, out: Emitter): Promise<void> {
  await scanPart(zip, DOCX_MAIN, NOTHING);
  const flow = new Flow(out);
  const stack: string[] = [];
  let skipping = -1; // the depth of the skipped element we are in; -1: none
  let hidden = false; // the current run is formatted hidden
  let inText = false;
  const parent = (k = 1) => stack[stack.length - k];
  await scanPart(zip, DOCX_MAIN, {
    open(name, attrs) {
      stack.push(name);
      if (skipping >= 0) return;
      if (UNSEEN.has(name)) {
        skipping = stack.length;
        return;
      }
      switch (name) {
        case "r":
          hidden = false;
          break;
        case "vanish":
          if (parent(2) === "rPr" && parent(3) === "r") hidden = on(attrs);
          break;
        case "t":
          inText = parent(2) === "r";
          break;
        case "tab":
          if (parent(2) === "r" && !hidden) flow.tab();
          break;
        case "br":
        case "cr":
          if (parent(2) === "r" && !hidden) flow.lineBreak();
          break;
        case "noBreakHyphen":
          if (!hidden) flow.text("-");
          break;
        case "tbl":
          flow.tableStart();
          break;
        case "tr":
          flow.rowStart();
          break;
        case "tc":
          flow.cellStart();
          break;
      }
    },
    close(name) {
      const depth = stack.length;
      stack.pop();
      if (skipping >= 0) {
        if (depth === skipping) skipping = -1;
        return;
      }
      switch (name) {
        case "t":
          inText = false;
          break;
        case "p":
          flow.paragraphEnd();
          break;
        case "tr":
          flow.rowEnd();
          break;
        case "tbl":
          flow.tableEnd();
          break;
      }
    },
    text(s) {
      if (inText && !hidden && skipping < 0) flow.text(s);
    },
  });
}
