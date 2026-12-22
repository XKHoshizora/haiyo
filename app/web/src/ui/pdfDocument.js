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

/** A page's height over its width. */
function ratioOf(page) {
  const { width, height } = page.getViewport({ scale: 1 });
  return height / width;
}

/** `ratioOf` the first page that opens: a broken one takes only itself away. Where none does, neither does the file, for the first one's reason. */
async function firstRatio(pdf) {
  let failure;
  for (let number = 1; number <= pdf.numPages; number += 1) {
    try {
      return ratioOf(await pdf.getPage(number));
    } catch (err) {
      failure ??= err;
    }
  }
  throw failure;
}

/**
 * Opens the PDF at `url`: `ready` is `{pages, ratio, draw}` (`ratio`: what a page not drawn yet is taken to have, `firstRatio`) or fails;
 * `close()` ends everything it holds, also while it still loads.
 */
export function openPdf(url) {
  // (Whole addresses: the worker asks for these itself, and it has another base than the page.)
  const files = new URL(`/assets/pdfjs-${pdfjs.version}/`, window.location.href).href;
  const task = pdfjs.getDocument({ url, cMapUrl: `${files}cmaps/`, standardFontDataUrl: `${files}standard_fonts/`, wasmUrl: `${files}wasm/`, useWasm: false });
  const ready = task.promise.then(async (pdf) => ({
    pages: pdf.numPages,
    ratio: await firstRatio(pdf),
    draw: (number, box, onRatio) => drawPage(pdf, number, box, onRatio),
  }));
  return { ready, close: () => void task.destroy().catch(() => {}) };
}

/** One drawing of `page` for the width `box` has now, begun: `{canvas, width, done, drop()}`. Dropped, it gives its memory back and is no failure. */
function drawingOf(page, box) {
  const { width, height } = page.getViewport({ scale: 1 });
  const wide = box.clientWidth;
  const scale = Math.min((wide * (window.devicePixelRatio || 1)) / width, Math.sqrt(CANVAS_MAX_AREA / (width * height)), CANVAS_MAX_SIDE / Math.max(width, height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const task = page.render({ canvas, viewport });
  let dropped = false;
  const done = task.promise.catch((err) => {
    if (!dropped) throw err;
  });
  const drop = () => {
    dropped = true;
    task.cancel();
    canvas.remove();
    // (A canvas of no size: Safari keeps a removed one's memory until it is collected.)
    canvas.width = 0;
    canvas.height = 0;
  };
  return { canvas, width: wide, done, drop };
}

/**
 * Draws page `number` into `box`, as wide as it — and again when that width changes (a phone turned, a window resized): what is shown stays
 * until the new drawing is ready. `done` fails when it cannot be drawn; `stop()` ends the drawing and gives its memory back.
 */
function drawPage(pdf, number, box, onRatio) {
  let stopped = false;
  let page = null;
  let shown = null;
  /** The drawing under way for another width than the one shown. */
  let next = null;
  const watcher = new ResizeObserver(() => {
    if (box.clientWidth === (next ?? shown).width) return;
    next?.drop();
    const drawing = drawingOf(page, box);
    next = drawing;
    drawing.done.then(
      () => {
        if (next !== drawing) return;
        shown.drop();
        box.append(drawing.canvas);
        shown = drawing;
        next = null;
      },
      () => {}, // (It could be drawn once: what is shown stays.)
    );
  });
  const draw = async () => {
    page = await pdf.getPage(number);
    if (stopped) return;
    onRatio(ratioOf(page));
    shown = drawingOf(page, box);
    box.append(shown.canvas);
    watcher.observe(box);
    await shown.done;
  };
  const done = draw().catch((err) => {
    if (!stopped) throw err;
  });
  const stop = () => {
    stopped = true;
    watcher.disconnect();
    next?.drop();
    next = null;
    shown?.drop();
    page?.cleanup();
  };
  return { done, stop };
}
