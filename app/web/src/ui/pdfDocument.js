// A PDF drawn by pdf.js (pdfjs-dist, Mozilla). Its own chunk, loaded when a PDF is first opened (ui/FileViewer.jsx). Each page is a canvas and
// nothing else: no text layer, no link layer and no scripting, so nothing in somebody's PDF can move the app. The worker and every file it asks
// for come from our own origin (vite.config.mjs `pdfFiles`). The page's policy forbids WebAssembly: pdf.js decodes with its JavaScript.
// (Its `legacy` build: the ordinary one calls what only this year's browsers have — `Map.prototype.getOrInsertComputed`, `Math.sumPrecise` —
// and this one brings those with it, for about 60 kB more.)
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** The most pixels Safari on a phone draws a canvas of; a larger one stays empty without an error. */
const CANVAS_MAX_AREA = 16_777_216;
/** … and the longest side some phones draw at all (a long receipt stays under the area and still drew nothing). */
const CANVAS_MAX_SIDE = 4096;

/**
 * Opens the PDF at `url`: `ready` is `{pages, ratio, draw}` (`ratio`: the first page's height over its width, what a page not drawn yet is
 * taken to have) or fails; `close()` ends everything it holds, also while it still loads.
 */
export function openPdf(url) {
  // (Whole addresses: the worker asks for these itself, and it has another base than the page.)
  const files = new URL(`/assets/pdfjs-${pdfjs.version}/`, window.location.href).href;
  const task = pdfjs.getDocument({ url, cMapUrl: `${files}cmaps/`, standardFontDataUrl: `${files}standard_fonts/`, wasmUrl: `${files}wasm/`, useWasm: false });
  const ready = task.promise.then(async (pdf) => {
    const { width, height } = (await pdf.getPage(1)).getViewport({ scale: 1 });
    return { pages: pdf.numPages, ratio: height / width, draw: (number, box, onRatio) => drawPage(pdf, number, box, onRatio) };
  });
  return { ready, close: () => void task.destroy().catch(() => {}) };
}

/** Draws page `number` into `box`, as wide as it. `done` fails when it cannot be drawn; `stop()` ends the drawing and gives its memory back. */
function drawPage(pdf, number, box, onRatio) {
  const canvas = document.createElement("canvas");
  let stopped = false;
  let page = null;
  let task = null;
  const draw = async () => {
    page = await pdf.getPage(number);
    if (stopped) return;
    const { width, height } = page.getViewport({ scale: 1 });
    onRatio(height / width);
    const scale = Math.min((box.clientWidth * (window.devicePixelRatio || 1)) / width, Math.sqrt(CANVAS_MAX_AREA / (width * height)), CANVAS_MAX_SIDE / Math.max(width, height));
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    box.append(canvas);
    task = page.render({ canvas, viewport });
    await task.promise;
  };
  const done = draw().catch((err) => {
    if (!stopped) throw err;
  });
  const stop = () => {
    stopped = true;
    task?.cancel();
    canvas.remove();
    // (A canvas of no size: Safari keeps a removed one's memory until it is collected.)
    canvas.width = 0;
    canvas.height = 0;
    page?.cleanup();
  };
  return { done, stop };
}
