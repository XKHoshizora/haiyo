// @vitest-environment jsdom
// When a page of a PDF is drawn, drawn again and given up (src/ui/pdfDocument.js): the drawing itself is a stand-in here (pdf.js draws in
// tests/pdf-document.test.js, the page's own build in e2e/file-viewer.spec.mjs).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pdfjs = vi.hoisted(() => ({ getDocument: null }));
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ version: "0", GlobalWorkerOptions: {}, getDocument: (...args) => pdfjs.getDocument(...args) }));
vi.mock("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url", () => ({ default: "/worker.mjs" }));

let openPdf;
/** Every drawing asked for: its canvas, how it ends (`finish()`, `fail(err)`) and whether it was called off. */
let drawings;
let watchers;
const page = {
  getViewport: ({ scale }) => ({ width: 200 * scale, height: 300 * scale }),
  render({ canvas }) {
    const drawing = { canvas, size: [canvas.width, canvas.height], cancelled: false };
    const promise = new Promise((resolve, reject) => Object.assign(drawing, { finish: resolve, fail: reject }));
    drawings.push(drawing);
    return {
      promise,
      cancel: () => {
        drawing.cancelled = true;
        drawing.fail(new Error("cancelled"));
      },
    };
  },
  cleanup: vi.fn(),
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
/** A page's box `width` wide, and what its width becomes when the phone is turned. */
function boxOf(width) {
  const box = document.createElement("div");
  let wide = width;
  Object.defineProperty(box, "clientWidth", { get: () => wide });
  return { box, turn: (to) => { wide = to; for (const w of watchers) if (w.node === box) w.run(); } };
}
const shown = (box) => [...box.querySelectorAll("canvas")];

beforeEach(async () => {
  drawings = [];
  watchers = [];
  page.cleanup.mockClear();
  vi.stubGlobal("devicePixelRatio", 2);
  vi.stubGlobal("ResizeObserver", class {
    constructor(run) {
      this.run = run;
    }
    observe(node) {
      this.node = node;
      watchers.push(this);
      this.run();
    }
    disconnect() {
      watchers = watchers.filter((w) => w !== this);
    }
  });
  pdfjs.getDocument = () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => page }), destroy: async () => {} });
  ({ openPdf } = await import("../src/ui/pdfDocument.js"));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** Page 1 in a box 100 wide, its first drawing under way. */
async function drawn() {
  const doc = await openPdf("/a.pdf").ready;
  const { box, turn } = boxOf(100);
  const drawing = doc.draw(1, box, () => {});
  await settle();
  return { box, turn, drawing };
}

describe("a page that does not open", () => {
  const broken = async () => Promise.reject(new Error("broken"));
  const wide = { ...page, getViewport: ({ scale }) => ({ width: 400 * scale, height: 200 * scale }) };
  const opens = (...pages) => {
    pdfjs.getDocument = () => ({ promise: Promise.resolve({ numPages: pages.length, getPage: (n) => pages[n - 1]() }), destroy: async () => {} });
    return openPdf("/a.pdf").ready;
  };

  it("the first one: the others are shown, a page not drawn yet in the shape of the first that opens", async () => {
    const doc = await opens(broken, async () => wide, async () => page);
    expect([doc.pages, doc.ratio]).toEqual([3, 0.5]);
    await expect(doc.draw(1, boxOf(100).box, () => {}).done).rejects.toThrow("broken");
    const { box } = boxOf(100);
    doc.draw(2, box, () => {});
    await settle();
    expect(shown(box)).toHaveLength(1);
  });

  it("not one of them does: neither does the file, for the reason of the first", async () => {
    await expect(opens(broken, async () => Promise.reject(new Error("another")))).rejects.toThrow("broken");
  });
});

describe("a page and its width", () => {
  it("is drawn as sharp as the screen, and once while its width stays", async () => {
    const { box, turn, drawing } = await drawn();
    expect(drawings.map((d) => d.size)).toEqual([[200, 300]]);
    drawings[0].finish();
    await drawing.done;
    turn(100);
    await settle();
    expect(drawings).toHaveLength(1);
    expect(shown(box)).toEqual([drawings[0].canvas]);
  });

  it("is drawn again when the phone is turned, and what was shown stays until that is ready", async () => {
    const { box, turn, drawing } = await drawn();
    drawings[0].finish();
    await drawing.done;
    turn(300);
    await settle();
    expect(drawings.map((d) => d.size)).toEqual([[200, 300], [600, 900]]);
    expect(shown(box)).toEqual([drawings[0].canvas]);
    // Turned on before that was ready: it is given up, not shown for a moment.
    turn(400);
    await settle();
    expect(drawings.map((d) => d.cancelled)).toEqual([false, true, false]);
    expect(shown(box)).toEqual([drawings[0].canvas]);
    drawings[2].finish();
    await settle();
    expect(shown(box)).toEqual([drawings[2].canvas]);
    expect(drawings[2].canvas.width).toBe(800);
    // (A canvas of no size gives its memory back.)
    expect(drawings.slice(0, 2).map((d) => d.canvas.width)).toEqual([0, 0]);
  });

  it("turned while it is first drawn: that is no failure, and the drawing of its new width is the one that stays", async () => {
    const { box, turn, drawing } = await drawn();
    turn(300);
    await settle();
    drawings[1].finish();
    await expect(drawing.done).resolves.toBeUndefined();
    await settle();
    expect(shown(box)).toEqual([drawings[1].canvas]);
  });

  it("a drawing for another width that fails leaves the one shown", async () => {
    const { box, turn, drawing } = await drawn();
    drawings[0].finish();
    await drawing.done;
    turn(300);
    await settle();
    drawings[1].fail(new Error("broken"));
    await settle();
    expect(shown(box)).toEqual([drawings[0].canvas]);
    expect(drawings[0].canvas.width).toBe(200);
  });

  it("left behind, it is neither drawn nor watched any more, and gives everything back", async () => {
    const { box, turn, drawing } = await drawn();
    turn(300);
    await settle();
    drawing.stop();
    await expect(drawing.done).resolves.toBeUndefined();
    expect(shown(box)).toEqual([]);
    expect(drawings.map((d) => [d.cancelled, d.canvas.width])).toEqual([[true, 0], [true, 0]]);
    expect(watchers).toEqual([]);
    expect(page.cleanup).toHaveBeenCalledTimes(1);
  });

  it("a page that cannot be drawn says so to whoever asked", async () => {
    const { drawing } = await drawn();
    drawings[0].fail(new Error("broken"));
    await expect(drawing.done).rejects.toThrow("broken");
  });
});
