import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import { linkText, textsOf, type Block, type Doc, type Run } from "./document.ts";
import type { Picture } from "./docx.ts";
import { joined, type Seen, type Visible } from "./guard.ts";

/**
 * The PDF writer (design 2026-12-16 §1, §2): a checked document (document.ts) laid out by `pdfkit` on A4, with Noto Sans CJK SC or JP
 * (by the document's language: kana means Japanese) embedded — only the glyphs used. Loaded only inside the making worker (worker.ts
 * imports it when a PDF is asked for), so the 25 MB of fonts are read by the worker that needs them and by nothing at the service's
 * start; of the four files only those the document uses are opened.
 *
 *  - pdfkit has no fallback between fonts: every character, wherever it is drawn (a paragraph, a list, a table cell, a caption), is drawn
 *    with the document's font when it has the character, else with the other (`glyphPicker`); a character neither has (a colour emoji, a
 *    script they do not cover) is never drawn as an empty box — the file is not made and the characters are said. A tab is drawn as
 *    four spaces.
 *  - Lines break by the Unicode rules (pdfkit's `linebreak`). A table row taller than what is left of a page goes on to the next; a row
 *    taller than a whole page is split between pages, the header drawn again on each.
 *  - A link is a link (http or https only); there is no script, form, launch action or attachment.
 *  - Every string it draws is recorded (`drawn`), for the place's guard: what the PDF shows is exactly that.
 *
 * Erasable TypeScript only.
 */

/** Where the fonts are: `assets/fonts` of the service, the same two levels above this file in `src` and in `dist`. */
export const FONTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "assets", "fonts");
const FILES = {
  sc: { regular: "NotoSansSC-Regular.otf", bold: "NotoSansSC-Bold.otf", lang: "zh-CN" },
  jp: { regular: "NotoSansJP-Regular.otf", bold: "NotoSansJP-Bold.otf", lang: "ja-JP" },
} as const;

const SIZES = { 1: 20, 2: 16, 3: 13 } as const;
const BODY = 11;
const INK = "#1d1b2e";
const LINK = "#0563c1";
const MARGIN = 64;
const CELL_PADDING = 4;
/** A tab as it is drawn. */
const TAB = "    ";

/** A fontkit font as pdfkit holds it, for its one question here. */
interface Glyphs {
  hasGlyphForCodePoint(cp: number): boolean;
}
/** Which of the two fonts draws a character: the document's own (`P`), the other (`S`), or neither (`null`). */
export type Pick = "P" | "S" | null;

/**
 * Which font draws each character of a document in `language`: the document's own (Noto Sans CJK JP for Japanese, SC otherwise) when it
 * has the character, else the other; white space always the document's. Opens the other font only when a character needs it. The Word
 * writer asks it too, so that both choose the same East Asian font for the same text.
 */
export function glyphPicker(language: "zh" | "ja" | "en", pdf: PDFDocument = new PDFDocument({ autoFirstPage: false })): { pick: (ch: string) => Pick; main: "jp" | "sc" } {
  const main = language === "ja" ? "jp" : "sc";
  const other = language === "ja" ? "sc" : "jp";
  pdf.registerFont("P", path.join(FONTS_DIR, FILES[main].regular));
  pdf.registerFont("S", path.join(FONTS_DIR, FILES[other].regular));
  const glyphsOf = (name: string): Glyphs => {
    pdf.font(name);
    return (pdf as unknown as { _font: { font: Glyphs } })._font.font;
  };
  const primary = glyphsOf("P");
  let secondary: Glyphs | null = null;
  const known = new Map<string, Pick>();
  const pick = (ch: string): Pick => {
    let f = known.get(ch);
    if (f !== undefined) return f;
    const cp = ch.codePointAt(0)!;
    // (A variation selector or joiner shows nothing by itself: the character it follows decides.)
    if (/\s/.test(ch) || /[‍︀-️]/.test(ch) || primary.hasGlyphForCodePoint(cp)) f = "P";
    else {
      secondary ??= glyphsOf("S");
      f = secondary.hasGlyphForCodePoint(cp) ? "S" : null;
    }
    known.set(ch, f);
    return f;
  };
  return { pick, main };
}

export type PdfOutcome = { ok: true; bytes: Buffer; pages: number; drawn: Visible } | { ok: false; missing: string[] };

export async function writePdf(doc: Doc, pictures: readonly Picture[]): Promise<PdfOutcome> {
  const main = doc.language === "ja" ? FILES.jp : FILES.sc;
  const other = doc.language === "ja" ? FILES.sc : FILES.jp;
  const pdf = new PDFDocument({
    size: "A4",
    margins: { top: MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN },
    bufferPages: true,
    info: { Title: doc.title, Creator: "Haiyo", Producer: "Haiyo" },
    lang: main.lang,
  });
  const chunks: Buffer[] = [];
  pdf.on("data", (c: Buffer) => chunks.push(c));
  const ended = new Promise<void>((done) => pdf.on("end", () => done()));
  const { pick } = glyphPicker(doc.language, pdf);
  pdf.registerFont("PB", path.join(FONTS_DIR, main.bold));
  pdf.registerFont("SB", path.join(FONTS_DIR, other.bold));

  const missing = new Set<string>();
  for (const text of [...textsOf(doc.blocks), ...doc.blocks.flatMap((b) => (b.k === "picture" ? [b.alt] : [])), doc.title]) for (const ch of text) if (pick(ch) === null) missing.add(ch);
  if (missing.size > 0) return { ok: false, missing: [...missing] };

  // What is drawn, for the place's guard: each piece of text by itself, each flow of text (a paragraph, a cell) whole, each table row.
  const strings: Seen[] = [{ where: "properties", text: doc.title }];
  const flows: string[] = [];
  const together: string[] = [];

  type Piece = { text: string; font: string; link?: string; italic?: true };
  /** `runs` as pieces of one font, style and link each (a tab drawn as spaces). */
  const piecesOf = (runs: readonly Run[], bold: boolean): Piece[] => {
    const pieces: Piece[] = [];
    for (const r of runs) {
      const b = bold || r.bold === true;
      for (const ch of r.text.replace(/\t/g, TAB)) {
        const font = `${pick(ch) ?? "P"}${b ? "B" : ""}`;
        const last = pieces.at(-1);
        if (last && last.font === font && last.link === r.link && last.italic === r.italic) last.text += ch;
        else pieces.push({ text: ch, font, ...(r.link === undefined ? {} : { link: r.link }), ...(r.italic ? { italic: true as const } : {}) });
      }
      if (r.link !== undefined) strings.push({ where: "link", text: r.link });
    }
    return pieces;
  };
  /** Pieces drawn as one flow of text: at `at` (a cell's box) or where the page is (`indent`), the last ending the flow. */
  const drawPieces = (pieces: readonly Piece[], size: number, options: { indent?: number; at?: { x: number; y: number; width: number } } = {}): void => {
    if (pieces.length === 0) return;
    pdf.fontSize(size);
    const flow = pieces.map((p) => p.text).join("");
    strings.push({ where: "words", text: flow });
    flows.push(flow);
    pieces.forEach((p, i) => {
      pdf.font(p.font).fillColor(p.link ? LINK : INK);
      const style = {
        continued: i < pieces.length - 1,
        lineGap: options.at ? 2 : size * 0.35,
        ...(p.link ? { link: p.link, underline: true } : { link: null, underline: false }),
        oblique: p.italic === true,
        ...(i === 0 && options.indent !== undefined ? { indent: options.indent } : {}),
      };
      if (i === 0 && options.at) pdf.text(p.text, options.at.x, options.at.y, { ...style, width: options.at.width });
      else pdf.text(p.text, style);
    });
    pdf.fillColor(INK);
  };
  const write = (runs: readonly Run[], size: number, bold: boolean, options: { indent?: number; prefix?: string } = {}) =>
    drawPieces(piecesOf(options.prefix === undefined ? runs : [{ text: options.prefix }, ...runs], bold), size, options);
  const gap = (lines: number) => pdf.moveDown(lines);
  const top = () => pdf.page.margins.top;
  const bottom = () => pdf.page.height - pdf.page.margins.bottom;

  let picture = 0;
  const block = (b: Block): void => {
    switch (b.k) {
      case "heading":
        if (pdf.y > top()) gap(0.4);
        write(b.runs, SIZES[b.level], true);
        gap(0.3);
        return;
      case "paragraph":
        write(b.runs, BODY, false);
        gap(0.5);
        return;
      case "list":
        b.items.forEach((item, i) => write(item, BODY, false, { prefix: b.ordered ? `${b.start + i}. ` : "• " }));
        gap(0.5);
        return;
      case "table":
        table(b);
        return;
      case "picture": {
        const p = pictures[picture++];
        if (p === undefined) return;
        const width = pdf.page.width - pdf.page.margins.left - pdf.page.margins.right;
        const scale = Math.min(1, width / p.width, 360 / p.height);
        const shown = { w: p.width * scale, h: p.height * scale };
        if (pdf.y + shown.h > bottom()) pdf.addPage();
        pdf.image(Buffer.from(p.data), pdf.page.margins.left + (width - shown.w) / 2, pdf.y, { width: shown.w, height: shown.h });
        pdf.y += shown.h + 4;
        pdf.x = pdf.page.margins.left;
        if (b.alt !== "") {
          write([{ text: b.alt }], BODY - 2, false);
          strings.push({ where: "caption", text: b.alt });
        }
        gap(0.6);
        return;
      }
    }
  };

  /**
   * A table, drawn here (pdfkit's own takes seconds a table with these fonts): equal columns across the page, each row as tall as its
   * tallest cell, the header bold and drawn again at the top of each page the table runs onto. Every cell is drawn as any other text
   * (`piecesOf`: each character in the font that has it). A row that does not fit what is left of a page goes on to the next; one
   * taller than a page is split there, each cell's text cut where the page ends.
   */
  const table = (b: Extract<Block, { k: "table" }>): void => {
    const left = pdf.page.margins.left;
    const width = pdf.page.width - left - pdf.page.margins.right;
    const column = width / b.header.length;
    const size = BODY - 1;
    const inner = column - 2 * CELL_PADDING;
    const textOf = (runs: Run[]) => runs.map(linkText).join("").replace(/\t/g, TAB);
    const measure = (text: string, bold: boolean) => pdf.font(bold ? "PB" : "P").fontSize(size).heightOfString(text === "" ? " " : text, { width: inner, lineGap: 2 });
    const heightOf = (texts: readonly string[], bold: boolean) => Math.max(...texts.map((t) => measure(t, bold))) + 2 * CELL_PADDING;
    const draw = (texts: readonly string[], bold: boolean, y: number, height: number) => {
      texts.forEach((text, i) => {
        const x = left + i * column;
        pdf.lineWidth(0.5).strokeColor("#bfbfbf").rect(x, y, column, height).stroke();
        if (text !== "") drawPieces(piecesOf([{ text }], bold), size, { at: { x: x + CELL_PADDING, y: y + CELL_PADDING, width: inner } });
      });
    };
    /** The longest start of `text` (in characters) that fits `room` high in a cell. */
    const fitting = (text: string, bold: boolean, room: number): number => {
      const chars = Array.from(text);
      let [low, high] = [0, chars.length];
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (measure(chars.slice(0, mid).join(""), bold) <= room) low = mid;
        else high = mid - 1;
      }
      return low;
    };
    const header = b.header.map(textOf);
    const headerHeight = heightOf(header, true);
    const newPage = (): number => {
      pdf.addPage();
      draw(header, true, top(), headerHeight);
      return top() + headerHeight;
    };
    let y = pdf.y;
    const rows = b.rows.map((r) => r.map(textOf));
    // The header with a first line of the first row, or a page of its own: never a header alone at a page's foot.
    const firstLine = measure("x", false) + 2 * CELL_PADDING;
    if (y > top() && y + headerHeight + firstLine > bottom()) {
      pdf.addPage();
      y = top();
    }
    draw(header, true, y, headerHeight);
    y += headerHeight;
    const fresh = () => Math.abs(y - (top() + headerHeight)) < 0.5;
    for (const row of rows) {
      let cells = row;
      together.push(joined(row));
      for (;;) {
        const height = heightOf(cells, false);
        if (y + height <= bottom()) {
          draw(cells, false, y, height);
          y += height;
          break;
        }
        // A row a fresh page could hold goes on to the next page whole; one no page holds is split where this page ends.
        if (!fresh() && height <= bottom() - top() - headerHeight) {
          y = newPage();
          continue;
        }
        const room = bottom() - y - 2 * CELL_PADDING;
        const cut = cells.map((t) => fitting(t, false, room));
        if (cut.every((k) => k === 0)) {
          y = newPage();
          continue;
        }
        draw(
          cells.map((t, i) => Array.from(t).slice(0, cut[i]).join("")),
          false,
          y,
          bottom() - y,
        );
        cells = cells.map((t, i) => Array.from(t).slice(cut[i]).join(""));
        if (cells.every((t) => t === "")) {
          y = bottom();
          break;
        }
        y = newPage();
      }
    }
    pdf.x = left;
    pdf.y = y;
    gap(0.6);
  };

  for (const b of doc.blocks) block(b);
  const pages = pdf.bufferedPageRange().count;
  pdf.end();
  await ended;
  return { ok: true, bytes: Buffer.concat(chunks), pages, drawn: { strings, together: [...together, joined(flows)] } };
}
