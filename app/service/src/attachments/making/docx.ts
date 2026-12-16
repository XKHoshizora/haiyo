import { AlignmentType, BorderStyle, Document, HeadingLevel, ImageRun, LevelFormat, Packer, Paragraph, Table, TableCell, TableRow, TextRun, WidthType } from "docx";
import { linkText, type Block, type Doc, type Run } from "./document.ts";

/**
 * The Word writer (design 2026-12-16 §1, §2): a checked document (document.ts) as a .docx, by the `docx` package. Loaded only inside the
 * making worker (worker.ts imports it when a Word file is asked for), never by the service at start.
 *
 *  - Every run carries the East Asian font and language of the document's language (`w:rFonts w:eastAsia`, `w:lang w:eastAsia`), so Word
 *    wraps and substitutes by that language; the document's defaults say the same.
 *  - Nothing reaches outside the file: no external relationship (a link is written as its words and its address, never a hyperlink),
 *    no field, no template, no macro. Pictures are the chat's own, already shrunk and re-encoded (send-file.ts).
 *  - Headings are Word's own Heading 1–3, lists Word's own numbering (one level), tables with thin borders across the page.
 *
 * Erasable TypeScript only.
 */

/** Office's own body font for each language (Word: 等线 for Chinese, 游明朝 for Japanese). */
const FONTS = {
  zh: { font: "等线", lang: "zh-CN" },
  ja: { font: "游明朝", lang: "ja-JP" },
  en: { font: "Calibri", lang: "en-US" },
} as const;

/** A picture as the worker is handed it: its bytes as PNG or JPEG and the size it is shown at, in pixels at 96 to the inch. */
export interface Picture {
  data: Uint8Array;
  type: "png" | "jpg";
  width: number;
  height: number;
}

/** The most a picture is shown wide: A4's text width at Word's margins (about 16 cm). */
export const PICTURE_MAX_WIDTH = 600;

export async function writeDocx(doc: Doc, pictures: readonly Picture[]): Promise<Buffer> {
  const { font, lang } = FONTS[doc.language];
  const face = { ascii: font, hAnsi: font, eastAsia: font, cs: font };
  const language = { value: doc.language === "en" ? lang : "en-US", eastAsia: lang };
  const runsOf = (runs: readonly Run[], extra: { bold?: boolean } = {}): TextRun[] =>
    runs.flatMap((r) =>
      linkText(r)
        .split("\n")
        .map(
          (line, i) =>
            new TextRun({
              text: line,
              ...(i > 0 ? { break: 1 } : {}),
              ...(r.bold || extra.bold ? { bold: true } : {}),
              ...(r.italic ? { italics: true } : {}),
              ...(r.link !== undefined ? { underline: {}, color: "0563C1" } : {}),
              font: face,
              language,
            }),
        ),
    );
  let lists = 0;
  let picture = 0;
  const children: Array<Paragraph | Table> = [];
  const block = (b: Block): void => {
    switch (b.k) {
      case "heading":
        children.push(new Paragraph({ heading: b.level === 1 ? HeadingLevel.HEADING_1 : b.level === 2 ? HeadingLevel.HEADING_2 : HeadingLevel.HEADING_3, children: runsOf(b.runs) }));
        return;
      case "paragraph":
        children.push(new Paragraph({ children: runsOf(b.runs) }));
        return;
      case "list": {
        const instance = ++lists;
        for (const item of b.items) children.push(new Paragraph({ numbering: { reference: b.ordered ? "numbers" : "bullets", level: 0, instance }, children: runsOf(item) }));
        return;
      }
      case "table": {
        const width = b.header.length;
        const cell = (runs: Run[], header: boolean) =>
          new TableCell({ children: [new Paragraph({ children: runsOf(runs, header ? { bold: true } : {}) })], width: { size: Math.floor(100 / width), type: WidthType.PERCENTAGE } });
        const line = { style: BorderStyle.SINGLE, size: 4, color: "BFBFBF" };
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
            rows: [new TableRow({ tableHeader: true, children: b.header.map((c) => cell(c, true)) }), ...b.rows.map((r) => new TableRow({ children: r.map((c) => cell(c, false)) }))],
          }),
        );
        children.push(new Paragraph({ children: [] }));
        return;
      }
      case "picture": {
        const p = pictures[picture++];
        if (p === undefined) return;
        const scale = Math.min(1, PICTURE_MAX_WIDTH / p.width);
        children.push(
          new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [new ImageRun({ type: p.type, data: p.data, transformation: { width: Math.round(p.width * scale), height: Math.round(p.height * scale) }, altText: { name: "picture", description: b.alt, title: b.alt } })],
          }),
        );
        if (b.alt !== "") children.push(new Paragraph({ alignment: AlignmentType.CENTER, children: runsOf([{ text: b.alt }]) }));
        return;
      }
    }
  };
  for (const b of doc.blocks) block(b);
  const document = new Document({
    title: doc.title,
    creator: "Haiyo",
    styles: { default: { document: { run: { font: face, size: 21, language } } } },
    numbering: {
      config: [
        { reference: "bullets", levels: [{ level: 0, format: LevelFormat.BULLET, text: "•", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 420, hanging: 260 } } } }] },
        { reference: "numbers", levels: [{ level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT, style: { paragraph: { indent: { left: 420, hanging: 300 } } } }] },
      ],
    },
    sections: [{ children }],
  });
  return Packer.toBuffer(document);
}
