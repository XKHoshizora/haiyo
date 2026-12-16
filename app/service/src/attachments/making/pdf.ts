import path from "node:path";
import { fileURLToPath } from "node:url";
import PDFDocument from "pdfkit";
import { linkText, textsOf, type Block, type Doc, type Run } from "./document.ts";
import type { Picture } from "./docx.ts";

/**
 * The PDF writer (design 2026-12-16 §1, §2): a checked document (document.ts) laid out by `pdfkit` on A4, with Noto Sans CJK SC or JP
 * (by the document's language: kana means Japanese) embedded — only the glyphs used. Loaded only inside the making worker (worker.ts
 * imports it when a PDF is asked for), so the 25 MB of fonts are read by the worker that needs them and by nothing at the service's
 * start; of the four files only those the document uses are opened.
 *
 *  - pdfkit has no fallback between fonts: a character the document's font lacks is drawn with the other one; a character neither has
 *    (a colour emoji, a script they do not cover) is never drawn as an empty box — the file is not made and the characters are said.
 *  - Lines break by the Unicode rules (pdfkit's `linebreak`): Chinese and Japanese wrap between characters and closing punctuation
 *    does not start a line. No automatic spacing between CJK and Latin.
 *  - A link is a link (http or https only); there is no script, form, launch action or attachment.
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

/** A fontkit font as pdfkit holds it, for its one question here. */
interface Glyphs {
  hasGlyphForCodePoint(cp: number): boolean;
}

export type PdfOutcome = { ok: true; bytes: Buffer; pages: number } | { ok: false; missing: string[] };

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
  const register = (name: string, file: string) => pdf.registerFont(name, path.join(FONTS_DIR, file));
  register("P", main.regular);
  register("PB", main.bold);
  register("S", other.regular);
  register("SB", other.bold);
  const glyphsOf = (name: string): Glyphs => {
    pdf.font(name);
    return (pdf as unknown as { _font: { font: Glyphs } })._font.font;
  };

  // Which font draws each character: the document's when it has it, else the other; neither: the file is not made.
  const primary = glyphsOf("P");
  let secondary: Glyphs | null = null;
  const missing = new Set<string>();
  const fontOf = new Map<string, "P" | "S">();
  const pick = (ch: string): "P" | "S" => {
    let f = fontOf.get(ch);
    if (f !== undefined) return f;
    const cp = ch.codePointAt(0)!;
    if (/\s/.test(ch) || primary.hasGlyphForCodePoint(cp)) f = "P";
    else {
      secondary ??= glyphsOf("S");
      if (secondary.hasGlyphForCodePoint(cp)) f = "S";
      else {
        // (A variation selector or joiner shows nothing by itself; the character it follows decides.)
        if (!/[\u200d\ufe00-\ufe0f]/.test(ch)) missing.add(ch);
        f = "P";
      }
    }
    fontOf.set(ch, f);
    return f;
  };
  for (const text of [...textsOf(doc.blocks), ...doc.blocks.flatMap((b) => (b.k === "picture" ? [b.alt] : [])), doc.title]) for (const ch of text) pick(ch);
  if (missing.size > 0) return { ok: false, missing: [...missing] };

  /** `runs` written as one flow of text: each stretch of one font, style and link a `text` call, the last ending the paragraph. */
  const write = (runs: readonly Run[], size: number, bold: boolean, options: { indent?: number; prefix?: string } = {}) => {
    type Piece = { text: string; font: string; link?: string; italic?: true };
    const pieces: Piece[] = [];
    const all: Run[] = options.prefix === undefined ? [...runs] : [{ text: options.prefix }, ...runs];
    for (const r of all) {
      const b = bold || r.bold === true;
      for (const ch of r.text) {
        const font = `${pick(ch)}${b ? "B" : ""}`;
        const last = pieces.at(-1);
        if (last && last.font === font && last.link === r.link && last.italic === r.italic) last.text += ch;
        else pieces.push({ text: ch, font, ...(r.link === undefined ? {} : { link: r.link }), ...(r.italic ? { italic: true as const } : {}) });
      }
    }
    if (pieces.length === 0) return;
    pdf.fontSize(size);
    pieces.forEach((p, i) => {
      pdf.font(p.font).fillColor(p.link ? LINK : INK);
      pdf.text(p.text, {
        continued: i < pieces.length - 1,
        lineGap: size * 0.35,
        ...(p.link ? { link: p.link, underline: true } : { link: null, underline: false }),
        oblique: p.italic === true,
        ...(i === 0 && options.indent !== undefined ? { indent: options.indent } : {}),
      });
    });
    pdf.fillColor(INK);
  };
  const gap = (lines: number) => pdf.moveDown(lines);
  const bottom = () => pdf.page.height - pdf.page.margins.bottom;

  let picture = 0;
  const block = (b: Block): void => {
    switch (b.k) {
      case "heading":
        if (pdf.y > pdf.page.margins.top) gap(0.4);
        write(b.runs, SIZES[b.level], true);
        gap(0.3);
        return;
      case "paragraph":
        write(b.runs, BODY, false);
        gap(0.5);
        return;
      case "list":
        b.items.forEach((item, i) => write(item, BODY, false, { prefix: b.ordered ? `${i + 1}. ` : "• " }));
        gap(0.5);
        return;
      case "table": {
        // Drawn here, not by pdfkit's own table (which takes seconds a table with these fonts): equal columns across the page, each
        // row as tall as its tallest cell, the header row bold and drawn again at the top of each page the table runs onto. A cell is
        // one font: the document's, or the other one where every character of it is the other's.
        const left = pdf.page.margins.left;
        const width = pdf.page.width - left - pdf.page.margins.right;
        const column = width / b.header.length;
        const size = BODY - 1;
        const cellsOf = (row: Run[][], header: boolean) =>
          row.map((runs) => {
            const text = runs.map(linkText).join("");
            const font = text !== "" && [...text].every((ch) => pick(ch) === "S") ? "S" : "P";
            return { text, font: header ? `${font}B` : font };
          });
        const options = { width: column - 2 * CELL_PADDING, lineGap: 2 };
        const heightOf = (cells: Array<{ text: string; font: string }>) =>
          Math.max(...cells.map((c) => pdf.font(c.font).fontSize(size).heightOfString(c.text === "" ? " " : c.text, options))) + 2 * CELL_PADDING;
        const draw = (cells: Array<{ text: string; font: string }>, y: number, height: number) => {
          cells.forEach((c, i) => {
            const x = left + i * column;
            pdf.lineWidth(0.5).strokeColor("#bfbfbf").rect(x, y, column, height).stroke();
            if (c.text !== "") pdf.font(c.font).fontSize(size).fillColor(INK).text(c.text, x + CELL_PADDING, y + CELL_PADDING, options);
          });
        };
        const header = cellsOf(b.header, true);
        const headerHeight = heightOf(header);
        const rows = b.rows.map((r) => cellsOf(r, false));
        let y = pdf.y;
        if (y + headerHeight + (rows.length > 0 ? heightOf(rows[0]!) : 0) > bottom()) {
          pdf.addPage();
          y = pdf.page.margins.top;
        }
        draw(header, y, headerHeight);
        y += headerHeight;
        for (const row of rows) {
          const height = heightOf(row);
          if (y + height > bottom()) {
            pdf.addPage();
            y = pdf.page.margins.top;
            draw(header, y, headerHeight);
            y += headerHeight;
          }
          draw(row, y, height);
          y += height;
        }
        pdf.x = left;
        pdf.y = y;
        gap(0.6);
        return;
      }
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
        if (b.alt !== "") write([{ text: b.alt }], BODY - 2, false);
        gap(0.6);
        return;
      }
    }
  };
  for (const b of doc.blocks) block(b);
  const pages = pdf.bufferedPageRange().count;
  pdf.end();
  await ended;
  return { ok: true, bytes: Buffer.concat(chunks), pages };
}
