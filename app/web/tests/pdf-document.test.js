// The PDFs of tests/pdf-files.js drawn by pdf.js itself, with the options of src/ui/pdfDocument.js that need no browser: no WebAssembly, the
// JavaScript decoders. In Node this is pdf.js's build for Node (`legacy`) on its own canvas; the build the page loads, its worker and the page's
// policy are the browser suite's (e2e/file-viewer.spec.mjs).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { describe, expect, it } from "vitest";
import { brokenPdf, firstPageBrokenPdf, lockedPdf, scannedPdf, twoPagePdf } from "./pdf-files.js";

const DIST = path.join(import.meta.dirname, "../node_modules/pdfjs-dist");

const opening = (bytes) =>
  getDocument({ data: new Uint8Array(bytes), useWasm: false, wasmUrl: `${pathToFileURL(DIST).href}/wasm/`, standardFontDataUrl: `${DIST}/standard_fonts/`, cMapUrl: `${DIST}/cmaps/` });
/** Each page as `{size, at(x, y)}`: how light the dot at that part of the page is (0 black, 255 white). */
async function draw(bytes) {
  const task = opening(bytes);
  const pdf = await task.promise;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n += 1) {
    const page = await pdf.getPage(n);
    const viewport = page.getViewport({ scale: 1 });
    const canvas = createCanvas(viewport.width, viewport.height);
    await page.render({ canvas, viewport }).promise;
    const context = canvas.getContext("2d");
    pages.push({ size: [viewport.width, viewport.height], at: (x, y) => context.getImageData(viewport.width * x, viewport.height * y, 1, 1).data[0] });
  }
  await task.destroy();
  return pages;
}

// (The view tells these two from a file that only cannot be fetched now by these names: src/ui/FileViewer.jsx `whyNot`.)
describe("a PDF that never opens", () => {
  it.each([["a password", lockedPdf, "PasswordException"], ["nothing of a PDF inside", brokenPdf, "InvalidPDFException"]])("%s: pdf.js names it", async (_what, bytes, name) => {
    await expect(draw(bytes())).rejects.toMatchObject({ name });
  });
});

// (The view keeps the other pages: src/ui/pdfDocument.js `firstRatio`.)
describe("a PDF whose first page is damaged", () => {
  it("opens, and only that page fails", async () => {
    const task = opening(firstPageBrokenPdf());
    const pdf = await task.promise;
    expect(pdf.numPages).toBe(2);
    await expect(pdf.getPage(1)).rejects.toThrow();
    const { width, height } = (await pdf.getPage(2)).getViewport({ scale: 1 });
    expect([width, height]).toEqual([400, 200]);
    await task.destroy();
  });
});

describe("a PDF drawn without WebAssembly", () => {
  it("draws each page of a two-page file in its own shape", async () => {
    const [one, two] = await draw(twoPagePdf());
    expect([one.size, two.size]).toEqual([[200, 200], [400, 200]]);
    expect([one.at(0.5, 0.5), one.at(0.05, 0.95)]).toEqual([0, 255]);
    expect([two.at(0.25, 0.5), two.at(0.75, 0.5)]).toEqual([0, 255]);
  });

  it("draws a scanned page: its picture goes through the JavaScript decoder", async () => {
    const [one] = await draw(scannedPdf());
    expect([one.at(0.5, 0.5), one.at(0.02, 0.02)]).toEqual([0, 255]);
  });
});
