import { NOTHING, relationships, scanPart, type Attrs, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A Word document (.docx) in the reading child (design 2026-12-09 §5): only `word/document.xml` is read for text, and its styles
 * (and relationships) for what they hide — never comments, headers, footers, notes, properties or embedded files. It is counted
 * whole first (scan.ts), then read.
 *
 * What the sender sees on the saved page, nothing else: paragraphs and table rows as lines (a row's cells by tabs, a cell's
 * paragraphs joined by a space); tracked insertions are shown, tracked deletions (of text, of a row, of a cell) and moves away are
 * not; neither is text hidden (`w:vanish`, set on the run or by a style it has), a hidden row, a field's code (its result is shown),
 * a picture's name or description, or the fallback copy of content Word writes twice (`mc:Fallback`).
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
const UNSEEN = new Set(["del", "moveFrom", "delText", "instrText", "Fallback", "sdtPr", "sectPr", "rPrChange", "pPrChange", "fldData", "object"]);
/** Property elements of which only what decides visibility is read (a style, a tracked deletion, a hidden row); the rest is skipped. */
const PROPERTIES = new Set(["pPr", "tblPr", "trPr", "tcPr"]);

/** An on/off property's value: absent or anything but 0, false, off means on. */
const on = (attrs: Attrs): boolean => !["0", "false", "off"].includes(attrs.prefixed("val") ?? attrs.get("val") ?? "1");

/**
 * Whether the styles make a run hidden (`w:vanish` in a style's run properties): the document's defaults, the table's, paragraph's
 * and run's styles, each style as its `basedOn` chain gives it (the nearest that says). Hidden when any of them says so — Word
 * toggles `vanish` across style kinds, so one hidden by two kinds would show; reading it as hidden only leaves more out.
 */
interface StyleVisibility {
  hidden(table: string | null, paragraph: string | null, run: string | null): boolean;
}

/** The styles parts: what the document's relationships name, and `word/styles.xml` if it is there (more parts only hide more). */
async function readStyles(zip: Zip): Promise<StyleVisibility> {
  const parts = new Set<string>();
  for (const rel of (await relationships(zip, DOCX_MAIN)).values()) if (rel.type === "styles") parts.add(rel.part);
  if (zip.entries.has("word/styles.xml")) parts.add("word/styles.xml");
  const styles = new Map<string, { basedOn: string | null; vanish: boolean | null }>();
  const defaults: Record<string, string> = {};
  let defaultHidden = false;
  for (const part of parts) {
    const stack: string[] = [];
    let style: { id: string; basedOn: string | null; vanish: boolean | null } | null = null;
    await scanPart(zip, part, {
      open(name, attrs) {
        stack.push(name);
        const at = (...path: string[]) => path.every((p, k) => stack[stack.length - 1 - k] === p);
        if (name === "style" && stack.length === 2) {
          const id = attrs.prefixed("styleId") ?? "";
          style = { id, basedOn: null, vanish: null };
          const type = attrs.prefixed("type") ?? "paragraph";
          const isDefault = attrs.prefixed("default");
          if (isDefault !== undefined && !["0", "false", "off"].includes(isDefault)) defaults[type] ??= id;
        } else if (style !== null && stack.length === 3 && name === "basedOn") style.basedOn = attrs.prefixed("val") ?? null;
        else if (style !== null && stack.length === 4 && at("vanish", "rPr", "style")) style.vanish = on(attrs);
        else if (at("vanish", "rPr", "rPrDefault", "docDefaults") && on(attrs)) defaultHidden = true;
      },
      close(name) {
        stack.pop();
        if (name === "style" && stack.length === 1 && style !== null) {
          styles.set(style.id, { basedOn: style.basedOn, vanish: style.vanish });
          style = null;
        }
      },
      text() {},
    });
  }
  const of = (id: string | null): boolean => {
    const seen = new Set<string>();
    for (let at = id; at !== null && !seen.has(at); ) {
      seen.add(at);
      const s = styles.get(at);
      if (s === undefined) return false;
      if (s.vanish !== null) return s.vanish;
      at = s.basedOn;
    }
    return false;
  };
  return {
    hidden: (table, paragraph, run) => defaultHidden || of(table) || of(paragraph ?? defaults.paragraph ?? null) || of(run ?? defaults.character ?? null),
  };
}

export async function readDocx(zip: Zip, out: Emitter): Promise<void> {
  await scanPart(zip, DOCX_MAIN, NOTHING);
  const styles = await readStyles(zip);
  const flow = new Flow(out);
  const stack: string[] = [];
  let skipping = -1; // the depth of the skipped element we are in; -1: none
  // The open tables', paragraphs' and runs' styles and direct `vanish` (a text box's paragraphs sit inside an outer run).
  const tables: Array<string | null> = [];
  const paragraphs: Array<string | null> = [];
  const runs: Array<{ style: string | null; vanish: boolean | null; paragraph: number; table: number }> = [];
  // A run is hidden by its own `vanish`, or else by the styles; inside a hidden run (a text box anchored in it), everything is hidden.
  const runHidden = (r: (typeof runs)[number]) => r.vanish ?? styles.hidden(tables[r.table - 1] ?? null, paragraphs[r.paragraph - 1] ?? null, r.style);
  let hidden = false;
  const rehide = () => {
    hidden = runs.some(runHidden);
  };
  let inText = false;
  const parent = (k = 1) => stack[stack.length - k];
  await scanPart(zip, DOCX_MAIN, {
    open(name, attrs) {
      stack.push(name);
      if (skipping >= 0) return;
      // First a property's own children: a row's `w:del` is the row's deletion, not deleted text.
      const holder = parent(2);
      if (holder !== undefined && PROPERTIES.has(holder)) {
        if (name === "pStyle" && holder === "pPr" && parent(3) === "p") paragraphs[paragraphs.length - 1] = attrs.prefixed("val") ?? null;
        else if (name === "tblStyle" && holder === "tblPr" && parent(3) === "tbl") tables[tables.length - 1] = attrs.prefixed("val") ?? null;
        // A row deleted as a tracked change, or a hidden row: the whole row is left out; a cell deleted as a tracked change, the cell.
        else if (holder === "trPr" && parent(3) === "tr" && (name === "del" || (name === "hidden" && on(attrs)))) skipping = stack.length - 2;
        else if (holder === "tcPr" && parent(3) === "tc" && name === "cellDel") skipping = stack.length - 2;
        if (skipping < 0) skipping = stack.length;
        rehide();
        return;
      }
      if (UNSEEN.has(name)) {
        skipping = stack.length;
        return;
      }
      switch (name) {
        case "p":
          paragraphs.push(null);
          break;
        case "r":
          runs.push({ style: null, vanish: null, paragraph: paragraphs.length, table: tables.length });
          rehide();
          break;
        case "rStyle":
          if (parent(2) === "rPr" && parent(3) === "r" && runs.length > 0) runs[runs.length - 1]!.style = attrs.prefixed("val") ?? null;
          rehide();
          break;
        case "vanish":
          if (parent(2) === "rPr" && parent(3) === "r" && runs.length > 0) runs[runs.length - 1]!.vanish = on(attrs);
          rehide();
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
          tables.push(null);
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
        case "r":
          runs.pop();
          rehide();
          break;
        case "p":
          paragraphs.pop();
          flow.paragraphEnd();
          break;
        case "tr":
          flow.rowEnd();
          break;
        case "tbl":
          tables.pop();
          flow.tableEnd();
          break;
      }
    },
    text(s) {
      if (inText && !hidden && skipping < 0) flow.text(s);
    },
  });
}
