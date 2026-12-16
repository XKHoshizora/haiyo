/**
 * What the PDF writer (pdf.ts) uses of `pdfkit`, which ships no types of its own (no package is added for them): the calls made there,
 * typed as pdfkit 0.21 documents them.
 */
declare module "pdfkit" {
  interface TextOptions {
    continued?: boolean;
    lineGap?: number;
    link?: string | null;
    underline?: boolean;
    oblique?: boolean | number;
    indent?: number;
  }
  interface Page {
    width: number;
    height: number;
    margins: { top: number; bottom: number; left: number; right: number };
  }
  export default class PDFDocument {
    constructor(options?: Record<string, unknown>);
    x: number;
    y: number;
    page: Page;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    on(event: "end", listener: () => void): this;
    registerFont(name: string, src: string): this;
    font(name: string): this;
    fontSize(size: number): this;
    fillColor(color: string): this;
    text(text: string, options?: TextOptions): this;
    text(text: string, x: number, y: number, options?: TextOptions & { width?: number }): this;
    heightOfString(text: string, options?: { width?: number; lineGap?: number }): number;
    lineWidth(width: number): this;
    strokeColor(color: string): this;
    rect(x: number, y: number, w: number, h: number): this;
    stroke(): this;
    moveDown(lines?: number): this;
    image(src: Buffer, x: number, y: number, options?: { width?: number; height?: number }): this;
    addPage(): this;
    bufferedPageRange(): { start: number; count: number };
    end(): void;
  }
}
