import { stripUnsafeText } from "../../schemas.ts";
import { DOCX_MAIN, on, outlined, partsOf, readStyles, valueOf, walk, type Looks, type Sink, type Styles } from "./docx.ts";
import { BULLET, Numbering, whole } from "./numbering.ts";
import { NOTHING, ReadError, relationships, scanPart, Stop, type Attrs, type Emitter } from "./scan.ts";
import type { Zip } from "./zip.ts";

/**
 * A Word document as Markdown, for the person who opens it in the app (`GET /api/attachment-text/:id`): the same visible words as the
 * lines an Agent reads (docx.ts `walk` decides them for both), with the headings, numbers, bullets, bold, italics, links and tables they
 * stand in. The page's Markdown reader draws it.
 *
 * - The file's own words never turn into Markdown: each ASCII mark in them is escaped, a line break and what stands right beside a mark of
 *   ours are written as character references. So every block is one line.
 * - A heading is one by its style's name, else by its outline level. A number is written as Word shows it: `1.` is Markdown's own list, any
 *   other (`1.1`, `一、`, `a)`) is words before its paragraph, as in a heading and in a table's cell.
 * - A table's first row is its heading row; a merged cell stands in its first place, the others are empty; a table inside a cell is lines
 *   of that cell, with `|` between its own cells; a table of one column is a frame, and its paragraphs stand as they are.
 * - A text box stands before the paragraph it hangs on. Notes are `[1]` where they are called and come after the text.
 * - The page is cut between characters of a paragraph or between rows, never inside a mark. A row that does not fit on a page less than half full is thrown.
 *
 * What cannot be read so (a broken or outsized part, whatever goes wrong) is thrown, and the child gives the lines (child.ts).
 */

/** How large the parts held in memory may be, unpacked (styles, numbering, the document's relationships). */
const HELD_PART_MAX = 8 * 1024 * 1024;
/** How long an address of a link may be: past it, its words alone are shown. */
const ADDRESS_MAX = 2000;
/** How long the words of a link may be: the page cuts longer ones (`LINK_TEXT_MAX`, app/web/src/ui/markdownRules.js), so they are words alone. */
const LINK_WORDS_MAX = 200;
/** How deep fields nest, and how long a field's code is read. */
const FIELDS_MAX = 64;

export async function readDocxView(zip: Zip, out: Emitter): Promise<void> {
  const held = (part: string) => {
    if ((zip.entries.get(part)?.size ?? 0) > HELD_PART_MAX) throw new ReadError("too_big", "a part too large to hold");
    return part;
  };
  await scanPart(zip, DOCX_MAIN, NOTHING);
  held("word/_rels/document.xml.rels");
  const addresses = new Map<string, string>();
  const rels = await relationships(zip, DOCX_MAIN, addresses);
  partsOf(zip, rels, "styles").forEach(held);
  const styles = await readStyles(zip, rels, true);
  const numbering = new Numbering();
  for (const part of partsOf(zip, rels, "numbering")) await numbering.read(zip, held(part));
  const view = new View(out, styles, numbering, addresses);
  await walk(zip, DOCX_MAIN, styles, view, view);
  if (view.notes.size > 0) view.rule();
  for (const kind of ["footnotes", "endnotes"]) {
    for (const part of view.notes.size > 0 ? partsOf(zip, rels, kind) : []) {
      held(`word/_rels/${part.slice(part.lastIndexOf("/") + 1)}.rels`);
      view.addresses = new Map();
      await relationships(zip, part, view.addresses);
      await walk(zip, part, styles, view, view);
    }
  }
  view.end();
}

/** How a character looks. (A link's words are only a link.) */
interface Look {
  bold: boolean;
  italic: boolean;
  link: string | null;
}
interface Char {
  c: string;
  look: Look;
}
const PLAIN: Look = { bold: false, italic: false, link: null };
const plain = (s: string): Char[] => Array.from(stripUnsafeText(s), (c) => ({ c, look: PLAIN }));

const escaped = (s: string): string => s.replace(/[!-/:-@[-`{-~]/g, "\\$&");
const reference = (c: string): string => `&#${c.codePointAt(0)};`;
const SPACE = /\s/u;
const BESIDE_A_MARK = /[\s\p{P}\p{S}]/u;
/** A space, a tab or a line break: left out at both ends of a paragraph, where Markdown does not keep them. */
const BLANK = new Set([" ", "\t", "\n"]);

/**
 * Characters as one line of Markdown. Bold is `**`, italics `_`, so that two marks side by side never read as one. A mark opens or closes
 * by what stands beside it: a reference stands for a letter outside it and for a space inside it, and then it always does.
 */
function inline(chars: readonly Char[]): string {
  let out = "";
  let last = "";
  const at = (k: number): Look => chars[k]?.look ?? PLAIN;
  /** What ends and what begins between the character `k` and the one before it. */
  const turn = (k: number) => {
    const [a, b] = [at(k - 1), at(k)];
    const [bold, italic] = [a.bold !== b.bold, a.italic !== b.italic || (a.italic && a.bold !== b.bold)];
    return { boldEnds: bold && a.bold, italicEnds: italic && a.italic, boldBegins: bold && b.bold, italicBegins: italic && b.italic };
  };
  let here = turn(0);
  for (let k = 0; k <= chars.length; k++) {
    const { link } = at(k);
    if (here.italicEnds) out += "_";
    if (here.boldEnds) out += "**";
    if (at(k - 1).link !== link) out += (at(k - 1).link === null ? "" : `](${escaped(at(k - 1).link!)})`) + (link === null ? "" : "[");
    if (here.boldBegins) out += "**";
    if (here.italicBegins) out += "_";
    if (k === chars.length) break;
    const next = turn(k + 1);
    let c = chars[k]!.c;
    if (c === "\t") c = "\u2003";
    // (Spaces in a row, and one that begins a line, are drawn as one or none: every other one is a space that is not.)
    else if (c === " " && (last === " " || last === "\n")) c = "\u00a0";
    const begins = here.boldBegins || here.italicBegins;
    const ends = next.boldEnds || next.italicEnds;
    const outside = (!begins && (here.boldEnds || here.italicEnds)) || (!ends && (next.boldBegins || next.italicBegins));
    out += c === "\n" || ((begins || ends) && SPACE.test(c)) || (outside && !BESIDE_A_MARK.test(c)) ? reference(c) : escaped(c);
    last = c;
    here = next;
  }
  return out;
}

/** Code points, as `Emitter` counts them. */
const lengthOf = (s: string): number => Array.from(s).length;

/** An address a link may open: a web page's, without a name or a password in it. */
function addressOf(target: string | undefined): string | null {
  try {
    const url = new URL(target ?? "");
    return /^https?:$/.test(url.protocol) && url.username === "" && url.password === "" && url.href.length <= ADDRESS_MAX ? url.href : null;
  } catch {
    return null;
  }
}
/** The address in a field's code (`HYPERLINK "https://…"`), as some programs write a link. */
const addressIn = (code: string): string | null => addressOf(/^\s*HYPERLINK\s+"([^"]+)"/i.exec(code)?.[1]);

/** The signs of Word's symbol fonts that say something: ticks and boxes, and what it makes of `-->` and `:)` as one types. */
const SYMBOLS: Record<string, string> = {
  "wingdings a8": "□", "wingdings 6f": "□", "wingdings 71": "□", "wingdings 72": "□", "wingdings fe": "☑", "wingdings fd": "☒", "wingdings fc": "✓", "wingdings fb": "✗",
  "wingdings 2 a3": "□", "wingdings 2 52": "☑", "wingdings 2 53": "☒", "wingdings 2 54": "☒", "wingdings 2 50": "✓", "wingdings 2 4f": "✗",
  "wingdings e0": "→", "wingdings 4a": "☺",
};
function symbolOf(attrs: Attrs): string {
  const code = Number.parseInt(attrs.prefixed("char") ?? "", 16);
  const own = SYMBOLS[`${(attrs.prefixed("font") ?? "").toLowerCase()} ${(code & 0xff).toString(16)}`];
  // (A font's own sign stands for no character: that there was one is all that can be said.)
  return own ?? (code >= 0x20 && code < 0xd800 ? String.fromCodePoint(code) : "[符号]");
}

interface Paragraph {
  style: string | null;
  outline: number | null;
  numId: string | null;
  ilvl: string | null;
  chars: Char[];
  /** Where the last characters of one link, or of none, begin. */
  link: number;
  /** The least its Markdown takes, with its marks and addresses (`add`). */
  size: number;
  /** It went on past what the page could ever hold. */
  over: boolean;
}
interface Run {
  style: string | null;
  bold: boolean | null;
  italic: boolean | null;
}
/** `cell`: the lines of the open cell; `span`: the columns it takes; `size`: what the row holds. */
interface Table {
  columns: number;
  row: string[];
  cell: string[] | null;
  span: number;
  size: number;
}
/** An open item of a list: where it stands, where its words begin, and its mark (`-`, `.`, `)`; none: its number is words). */
interface Item {
  level: number;
  at: number;
  inner: number;
  mark: "-" | "." | ")" | null;
  n: number;
}

class View implements Sink, Looks {
  addresses: Map<string, string>;
  private readonly out: Emitter;
  private readonly styles: Styles;
  private readonly numbering: Numbering;
  private readonly paragraphs: Paragraph[] = [];
  private readonly runs: Run[] = [];
  private readonly tables: Table[] = [];
  private readonly links: Array<string | null> = [];
  private readonly fields: Array<{ code: string; link: string | null }> = [];
  /** The notes the text calls, with the number each is called by. */
  readonly notes = new Map<string, number>();
  /** The number of the note that begins, until its first words. */
  private noted = "";
  private items: Item[] = [];
  /** The table whose row was written last: its next row goes on right under it. */
  private last: Table | null = null;

  constructor(out: Emitter, styles: Styles, numbering: Numbering, addresses: Map<string, string>) {
    this.out = out;
    this.styles = styles;
    this.numbering = numbering;
    this.addresses = addresses;
  }

  // --- what the walk tells ------------------------------------------------------------------------------------------------

  open(name: string, attrs: Attrs, parent: string | undefined, above: string | undefined): void {
    const paragraph = this.paragraphs.at(-1);
    const run = this.runs.at(-1);
    const table = this.tables.at(-1);
    if (name === "p") this.paragraphs.push({ style: null, outline: null, numId: null, ilvl: null, chars: [], link: 0, size: 0, over: false });
    else if (name === "r") this.runs.push({ style: null, bold: null, italic: null });
    else if (name === "hyperlink") this.links.push(addressOf(this.addresses.get(attrs.prefixed("id") ?? "")));
    else if (name === "fldSimple") this.links.push(addressIn(attrs.prefixed("instr") ?? ""));
    else if (name === "fldChar") this.field(attrs.prefixed("fldCharType"));
    else if (parent === "pPr" && above === "p" && paragraph !== undefined) {
      if (name === "pStyle") paragraph.style = valueOf(attrs) ?? null;
      else if (name === "outlineLvl") paragraph.outline = outlined(valueOf(attrs));
    } else if (parent === "numPr" && paragraph !== undefined) {
      if (name === "numId") paragraph.numId = valueOf(attrs) ?? null;
      else if (name === "ilvl") paragraph.ilvl = valueOf(attrs) ?? null;
    } else if (parent === "rPr" && above === "r" && run !== undefined) {
      if (name === "rStyle") run.style = valueOf(attrs) ?? null;
      else if (name === "b") run.bold = on(attrs);
      else if (name === "i") run.italic = on(attrs);
    } else if (table !== undefined) {
      if (name === "gridCol" && parent === "tblGrid" && above === "tbl") table.columns++;
      else if (name === "gridSpan" && parent === "tcPr" && above === "tc") table.span = columnsOf(attrs);
      else if (name === "gridBefore" && parent === "trPr" && above === "tr" && table.columns !== 1) this.empty(table, columnsOf(attrs));
    }
  }
  close(name: string): void {
    if (name === "r") this.runs.pop();
    else if (name === "hyperlink" || name === "fldSimple") this.links.pop();
  }
  mark(name: string, attrs: Attrs): void {
    if (name === "sym") return this.add(symbolOf(attrs));
    const id = `${name.slice(0, -"Reference".length)} ${attrs.prefixed("id")}`;
    const n = this.notes.get(id) ?? this.notes.size + 1;
    this.notes.set(id, n);
    this.add(`[${n}]`);
  }
  code(s: string): void {
    const field = this.fields.at(-1);
    if (field !== undefined && field.code.length < ADDRESS_MAX * 2) field.code += s;
  }
  note(name: string, attrs: Attrs): boolean {
    const n = this.notes.get(`${name} ${attrs.prefixed("id")}`);
    if (n === undefined) return false;
    this.noted = `[${n}] `;
    return true;
  }

  text(s: string): void {
    this.add(stripUnsafeText(s.replace(/[\r\n]+/g, " ")));
  }
  tab(): void {
    this.add("\t");
  }
  lineBreak(): void {
    this.add("\n");
  }

  paragraphEnd(): void {
    const p = this.paragraphs.pop();
    if (p === undefined) return;
    this.linkEnds(p);
    while (BLANK.has(p.chars.at(-1)?.c ?? "")) p.chars.pop();
    if (p.chars.length > 0) {
      p.chars.unshift(...plain(this.noted));
      this.noted = "";
    }
    const style = this.styles.look("paragraph", p.style);
    const numId = p.numId ?? style.numId ?? "0";
    // (The level that names a style is that style's; what the style itself says of a level counts only where none does.)
    const named = p.style === null ? null : this.numbering.levelOf(numId, p.style);
    const ilvl = numId === "0" ? 0 : Math.min(whole(p.ilvl) ?? named ?? whole(style.ilvl) ?? 0, 8);
    const label = numId === "0" ? null : this.numbering.next(numId, ilvl);
    const numbered = label === null ? p.chars : [...plain(label + (/[、，。：；）．]$/.test(label) ? "" : " ")), ...p.chars];

    const table = this.tables.findLast((t) => t.columns !== 1);
    if (table !== undefined) {
      // (A cell may hold a number alone: a column that counts its rows.)
      if (p.chars.length === 0 && (label === null || label === BULLET)) return;
      if (p.over) this.tooLong();
      const line = inline(numbered);
      this.fill(table, lengthOf(line));
      (table.cell ??= []).push(line);
      return;
    }
    if (p.chars.length === 0) return;
    const heading = style.heading || p.outline || 0;
    if (label !== null && heading === 0) return this.item(label, ilvl + (style.further ?? 0), p, numbered);
    this.items = [];
    // (A heading is bold as it is.)
    if (heading > 0) return this.put("\n\n", `${"#".repeat(Math.min(heading, 6))} `, numbered.map(({ c, look }) => ({ c, look: { ...look, bold: false } })), p.over);
    this.put("\n\n", "", p.chars, p.over);
  }

  tableStart(): void {
    this.tables.push({ columns: 0, row: [], cell: null, span: 1, size: 0 });
  }
  tableEnd(): void {
    this.tables.pop();
  }
  rowStart(): void {
    const table = this.tables.at(-1);
    if (table !== undefined) Object.assign(table, { row: [], cell: null, span: 1, size: 0 });
  }
  cellStart(): void {
    const table = this.tables.at(-1);
    if (table === undefined || table.columns === 1) return;
    this.cellEnd(table);
    table.cell = [];
    table.span = 1;
  }
  rowEnd(): void {
    const table = this.tables.at(-1);
    if (table === undefined || table.columns === 1) return;
    this.cellEnd(table);
    if (table.row.length === 0) return;
    const outer = this.tables.slice(0, -1).findLast((t) => t.columns !== 1);
    if (outer !== undefined) {
      // (An empty cell keeps its place, so that what stands under the second column is not read as the first's; the last ones may go.)
      const line = table.row.slice(0, table.row.findLastIndex((cell) => cell !== "") + 1).join(" \\| ").trimStart();
      this.fill(outer, lengthOf(line));
      if (line !== "") (outer.cell ??= []).push(line);
      return;
    }
    const row = `| ${table.row.join(" | ")} |`;
    const text = this.last === table ? `\n${row}` : `${this.out.count === 0 ? "" : "\n\n"}${row}\n|${" --- |".repeat(table.row.length)}`;
    if (lengthOf(text) > this.room()) this.tooLong();
    this.out.emit(text);
    this.last = table;
    this.items = [];
  }

  /** A line across the page: the text ends, its notes begin. */
  rule(): void {
    if (this.room() < 5) this.full();
    this.out.emit("\n\n---");
    this.last = null;
    this.items = [];
  }
  /** Everything has been told. */
  end(): void {
    if (this.out.count > 0) this.out.emit("\n");
  }

  // --- the page -----------------------------------------------------------------------------------------------------------

  private field(type: string | undefined): void {
    const field = this.fields.at(-1);
    if (type === "begin") {
      if (this.fields.length >= FIELDS_MAX) throw new ReadError("damaged", "fields too deep");
      this.fields.push({ code: "", link: null });
    } else if (type === "separate" && field !== undefined) field.link = addressIn(field.code);
    else if (type === "end") this.fields.pop();
  }

  private add(s: string): void {
    const p = this.paragraphs.at(-1);
    if (p === undefined) throw new ReadError("damaged", "words outside a paragraph");
    if (p.over) return;
    const run = this.runs.at(-1);
    const link = this.links.findLast((l) => l !== null) ?? this.fields.findLast((f) => f.link !== null)?.link ?? null;
    const [own, style] = [this.styles.look("character", run?.style ?? null), this.styles.look("paragraph", p.style)];
    const look = link !== null ? { ...PLAIN, link } : { bold: run?.bold ?? own.bold ?? style.bold ?? false, italic: run?.italic ?? own.italic ?? style.italic ?? false, link };
    // (A heading is bold as it is: no marks.)
    const bold = style.heading || p.outline ? 0 : 2;
    for (const c of s) {
      if (p.chars.length === 0 && BLANK.has(c)) continue;
      const before = p.chars.at(-1)?.look ?? PLAIN;
      if (before.link !== look.link) this.linkEnds(p);
      if (p.size > this.out.chars) {
        p.over = true;
        return;
      }
      p.size += (escaped(c) === c ? 1 : 2) + (before.bold === look.bold ? 0 : bold) + (before.italic === look.italic ? 0 : 1);
      p.chars.push({ c, look });
    }
  }
  /** The paragraph's last characters are all of their link: `[`, `](`, its address and `)` around them, or, too many for a link, words. */
  private linkEnds(p: Paragraph): void {
    const link = p.chars.at(-1)?.look.link ?? null;
    if (link !== null && p.chars.length - p.link <= LINK_WORDS_MAX) p.size += lengthOf(escaped(link)) + 4;
    else if (link !== null) for (let k = p.link; k < p.chars.length; k++) p.chars[k]!.look = PLAIN;
    p.link = p.chars.length;
  }

  /** `more` characters and the marks around them go into the open row: no more than a page holds, whatever else the row has. */
  private fill(table: Table, more: number): void {
    table.size += more + 3;
    if (table.size > this.out.chars) this.tooLong();
  }
  /** The open row does not fit on the page. */
  private tooLong(): never {
    // (Many a form is one table with most of its words in one row: left out, there would be little to see. Its lines show their beginning.)
    if (this.out.count < this.out.chars / 2) throw new ReadError("too_big", "a row longer than the page");
    this.full();
  }
  private empty(table: Table, columns: number): void {
    for (let k = 0; k < columns; k++) {
      this.fill(table, 0);
      table.row.push("");
    }
  }
  private cellEnd(table: Table): void {
    if (table.cell === null) return;
    this.fill(table, 0);
    table.row.push(table.cell.join(reference("\n")));
    this.empty(table, table.span - 1);
    table.cell = null;
  }

  /** A paragraph of a list, under the open item it belongs to. */
  private item(label: string, level: number, p: Paragraph, numbered: Char[]): void {
    const gone: Item[] = [];
    while ((this.items.at(-1)?.level ?? -1) >= level) gone.push(this.items.pop()!);
    const at = this.items.at(-1)?.inner ?? 0;
    const indent = " ".repeat(at);
    const number = label === BULLET ? 0 : whole(/^(0|[1-9][0-9]*)\.$/.exec(label)?.[1]);
    if (number === null) {
      // (Markdown has no list with such a number: it is words, further in for each such number it stands under.)
      const further = "\u2003".repeat(this.items.filter((item) => item.mark === null).length);
      this.items.push({ level, at, inner: at, mark: null, n: 0 });
      return this.put("\n\n", indent, [...plain(further), ...numbered], p.over);
    }
    // The item before it in the same place: Markdown counts on from that one, unless the mark is another.
    const before = gone.find((item) => item.at === at && item.mark !== null);
    const goesOn = before !== undefined && (label === BULLET ? before.mark === "-" : before.mark !== "-" && before.n + 1 === number);
    const mark = label === BULLET ? "-" : goesOn ? before.mark : before?.mark === "." ? ")" : ".";
    const lead = `${label === BULLET ? "" : number}${mark} `;
    this.items.push({ level, at, inner: at + lead.length, mark, n: number });
    // (Right under the words of the item it stands in only a bullet or a 1 begins a list.)
    const under = before === undefined && this.items.length > 1 && (label === BULLET || number === 1);
    this.put(goesOn || under ? "\n" : "\n\n", indent + lead, p.chars, p.over);
  }

  /** What the page still holds, but for the line break it ends with. */
  private room(): number {
    return this.out.chars - this.out.count - 1;
  }
  /** A block: `lead`, its mark, and as much of `chars` as the page holds. `over`: they are not all there are. */
  private put(sep: string, lead: string, chars: Char[], over: boolean): void {
    const start = (this.out.count === 0 ? "" : sep) + lead;
    const fits = (n: number) => lengthOf(start + inline(chars.slice(0, n))) <= this.room();
    let n = chars.length;
    if (over || !fits(n)) {
      n = 0;
      for (let [low, high] = [1, chars.length]; low <= high; ) {
        const middle = (low + high) >> 1;
        if (fits(middle)) low = (n = middle) + 1;
        else high = middle - 1;
      }
    }
    if (n > 0) this.out.emit(start + inline(chars.slice(0, n)));
    this.last = null;
    if (over || n < chars.length) this.full();
  }
  private full(): never {
    if (this.out.count > 0) this.out.emit("\n");
    throw new Stop();
  }
}

/** Columns a property counts (a table has 63 at most). */
const columnsOf = (attrs: Attrs): number => Math.min(whole(valueOf(attrs)) ?? 1, 63);
