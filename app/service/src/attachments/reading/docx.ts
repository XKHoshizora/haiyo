import { NOTHING, relationships, scanPart, type Attrs, type Emitter, type Relationship } from "./scan.ts";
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
 *
 * That is decided once, by `walk`, for both readings of a document: these lines, which an Agent reads (`Flow`), and the Markdown a person's
 * view draws (docx-view.ts), which is told of headings, numbers and bold as well (`Looks`).
 */

/** The part that makes a zip a Word document. */
export const DOCX_MAIN = "word/document.xml";

/** Where the visible words of a document go, with the paragraphs, tables, rows and cells they stand in. */
export interface Sink {
  text(s: string): void;
  tab(): void;
  lineBreak(): void;
  paragraphEnd(): void;
  tableStart(): void;
  tableEnd(): void;
  rowStart(): void;
  cellStart(): void;
  rowEnd(): void;
}

/** What the lines have no use for and the view does: told as the walk comes to it, always before the words it is about. */
export interface Looks {
  /** An element on the page or a property of one, with the two it stands in; none of what `walk` skips. */
  open(name: string, attrs: Attrs, parent: string | undefined, above: string | undefined): void;
  close(name: string): void;
  /** Something in a visible run that is not words: a symbol of a font, the mark of a note. */
  mark(name: string, attrs: Attrs): void;
  /** Words of a field's code. */
  code(s: string): void;
  /** A note begins (the notes' own part): whether it is read. */
  note(name: string, attrs: Attrs): boolean;
}

/**
 * Paragraphs and tables as lines, for Word and PowerPoint alike: a row's cells by tabs and a row a line (in a table inside a table,
 * spaces); a cell's paragraphs joined by one space; a tab or a line break inside a table, a space.
 */
export class Flow implements Sink {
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
export const on = (attrs: Attrs): boolean => !["0", "false", "off"].includes(attrs.prefixed("val") ?? attrs.get("val") ?? "1");

/**
 * Whether the styles make a run hidden (`w:vanish` in a style's run properties): the document's defaults, the table's, paragraph's
 * and run's styles, each style as its `basedOn` chain gives it (the nearest that says). Hidden when any of them says so — Word
 * toggles `vanish` across style kinds, so one hidden by two kinds would show; reading it as hidden only leaves more out.
 */
export interface Styles {
  hidden(table: string | null, paragraph: string | null, run: string | null): boolean;
  /** How a style looks, each thing as the nearest style of its chain says it; `id` null is the default one. Nothing without `look`. */
  look(kind: "paragraph" | "character", id: string | null): StyleLook;
}

/** What a style says of how its text looks; null: nothing. */
export interface StyleLook {
  /** Which heading it is, 1 to 9, by its name or else its outline level; 0: it says that it is none. */
  heading: number | null;
  numId: string | null;
  ilvl: string | null;
  /** How many levels further in Word's own list styles put it (`List Bullet 3`: 2). */
  further: number | null;
  bold: boolean | null;
  italic: boolean | null;
}
const NO_LOOK: StyleLook = { heading: null, numId: null, ilvl: null, further: null, bold: null, italic: null };
/** How many styles a look is taken through (Word keeps a chain far shorter; one that comes back to itself ends here). */
const CHAIN_MAX = 32;

/** What a style's name says: Word's own names, which it writes in English, and those of files that write them as they are shown. */
function named(name: string): StyleLook {
  const heading = /^(?:title|标题|標題|表題)$/i.test(name) ? "1" : /^(?:heading|标题|標題|見出し)\s*([1-9])$/i.exec(name)?.[1];
  const list = /^list (?:bullet|number) ([2-5])$/i.exec(name)?.[1];
  return { ...NO_LOOK, heading: heading === undefined ? null : Number(heading), further: list === undefined ? null : Number(list) - 1 };
}

/** An outline level (0 to 8, or 9: body text) as a heading's. */
export const outlined = (value: string | undefined): number | null => (value !== undefined && /^[0-9]$/.test(value) ? (Number(value) + 1) % 10 : null);

/** The value of a property (`w:val`). */
export const valueOf = (attrs: Attrs): string | undefined => attrs.prefixed("val") ?? attrs.get("val");

/** The parts of `type` the document names, and the one of the usual name if it is there. */
export function partsOf(zip: Zip, rels: Map<string, Relationship>, type: string): Set<string> {
  const parts = new Set<string>();
  for (const rel of rels.values()) if (rel.type === type) parts.add(rel.part);
  if (zip.entries.has(`word/${type}.xml`)) parts.add(`word/${type}.xml`);
  return parts;
}

/** The styles parts (more parts only hide more). `looks`: how the styles look is kept as well. */
export async function readStyles(zip: Zip, rels: Map<string, Relationship>, looks = false): Promise<Styles> {
  const parts = partsOf(zip, rels, "styles");
  const styles = new Map<string, { basedOn: string | null; vanish: boolean | null; look?: StyleLook }>();
  const defaults: Record<string, string> = {};
  let defaultHidden = false;
  for (const part of parts) {
    const stack: string[] = [];
    let style: { id: string; basedOn: string | null; vanish: boolean | null; look: StyleLook } | null = null;
    await scanPart(zip, part, {
      open(name, attrs) {
        stack.push(name);
        const at = (...path: string[]) => path.every((p, k) => stack[stack.length - 1 - k] === p);
        if (name === "style" && stack.length === 2) {
          const id = attrs.prefixed("styleId") ?? "";
          style = { id, basedOn: null, vanish: null, look: looks ? named(id) : NO_LOOK };
          const type = attrs.prefixed("type") ?? "paragraph";
          const isDefault = attrs.prefixed("default");
          if (isDefault !== undefined && !["0", "false", "off"].includes(isDefault)) defaults[type] ??= id;
        } else if (style !== null && stack.length === 3 && name === "basedOn") style.basedOn = attrs.prefixed("val") ?? null;
        else if (style !== null && stack.length === 4 && at("vanish", "rPr", "style")) style.vanish = on(attrs);
        else if (at("vanish", "rPr", "rPrDefault", "docDefaults") && on(attrs)) defaultHidden = true;
        else if (looks && style !== null) {
          if (at("name", "style")) style.look = named(valueOf(attrs) ?? "");
          else if (at("outlineLvl", "pPr", "style")) style.look.heading ??= outlined(valueOf(attrs));
          else if (at("numId", "numPr", "pPr", "style")) style.look.numId = valueOf(attrs) ?? null;
          else if (at("ilvl", "numPr", "pPr", "style")) style.look.ilvl = valueOf(attrs) ?? null;
          else if (at("b", "rPr", "style")) style.look.bold = on(attrs);
          else if (at("i", "rPr", "style")) style.look.italic = on(attrs);
        }
      },
      close(name) {
        stack.pop();
        if (name === "style" && stack.length === 1 && style !== null) {
          styles.set(style.id, { basedOn: style.basedOn, vanish: style.vanish, ...(looks ? { look: style.look } : {}) });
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
  const taken = new Map<string, StyleLook>();
  /** (A style the file does not hold may still say what it is by its id: `Heading1`.) */
  const look = (id: string | null): StyleLook => {
    if (id === null) return NO_LOOK;
    const known = taken.get(id);
    if (known !== undefined) return known;
    let out = NO_LOOK;
    let at: string | null = id;
    for (let k = 0; at !== null && k < CHAIN_MAX; k++) {
      const style = styles.get(at);
      const says = style?.look ?? named(at);
      out = {
        heading: out.heading ?? says.heading,
        numId: out.numId ?? says.numId,
        ilvl: out.ilvl ?? says.ilvl,
        further: out.further ?? says.further,
        bold: out.bold ?? says.bold,
        italic: out.italic ?? says.italic,
      };
      at = style?.basedOn ?? null;
    }
    taken.set(id, out);
    return out;
  };
  return {
    hidden: (table, paragraph, run) => defaultHidden || of(table) || of(paragraph ?? defaults.paragraph ?? null) || of(run ?? defaults.character ?? null),
    look: (kind, id) => look(id ?? defaults[kind] ?? null),
  };
}

export async function readDocx(zip: Zip, out: Emitter): Promise<void> {
  await scanPart(zip, DOCX_MAIN, NOTHING);
  await walk(zip, DOCX_MAIN, await readStyles(zip, await relationships(zip, DOCX_MAIN)), new Flow(out));
}

/** The visible words of `part` (the document's, or its notes'), into `flow`, with what `looks` wants to know of them. */
export async function walk(zip: Zip, part: string, styles: Styles, flow: Sink, looks?: Looks): Promise<void> {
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
  await scanPart(zip, part, {
    open(name, attrs) {
      stack.push(name);
      if (skipping >= 0) {
        // (Which list a paragraph is in stands inside a property of it.)
        if (skipping === stack.length - 1 && parent(2) === "numPr" && parent(3) === "pPr" && parent(4) === "p") looks?.open(name, attrs, "numPr", "pPr");
        return;
      }
      // First a property's own children: a row's `w:del` is the row's deletion, not deleted text.
      const holder = parent(2);
      if (holder !== undefined && PROPERTIES.has(holder)) {
        if (name === "pStyle" && holder === "pPr" && parent(3) === "p") paragraphs[paragraphs.length - 1] = attrs.prefixed("val") ?? null;
        else if (name === "tblStyle" && holder === "tblPr" && parent(3) === "tbl") tables[tables.length - 1] = attrs.prefixed("val") ?? null;
        // A row deleted as a tracked change, or a hidden row: the whole row is left out; a cell deleted as a tracked change, the cell.
        else if (holder === "trPr" && parent(3) === "tr" && (name === "del" || (name === "hidden" && on(attrs)))) skipping = stack.length - 2;
        else if (holder === "tcPr" && parent(3) === "tc" && name === "cellDel") skipping = stack.length - 2;
        if (skipping < 0) skipping = stack.length;
        looks?.open(name, attrs, holder, parent(3));
        rehide();
        return;
      }
      if (UNSEEN.has(name)) {
        skipping = stack.length;
        return;
      }
      looks?.open(name, attrs, holder, parent(3));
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
        case "sym":
        case "footnoteReference":
        case "endnoteReference":
          if (parent(2) === "r" && !hidden) looks?.mark(name, attrs);
          break;
        case "footnote":
        case "endnote":
          if (looks?.note(name, attrs) === false) skipping = stack.length;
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
      looks?.close(name);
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
      else if (looks !== undefined && skipping === stack.length && parent() === "instrText") looks.code(s);
    },
  });
}
