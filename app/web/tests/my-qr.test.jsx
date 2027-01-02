// @vitest-environment jsdom
// 我的二维码 (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 二): the card, its two entrances (my own page; the add dialog while nothing
// is typed), 复制链接, and the picture 保存图片 draws. The code itself is tests/qr.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ME, ME_ID, deferred, syncOf } from "./fixtures.js";
import { button, click, flush, goContacts, installBrowser, openApp, toastText } from "./harness.jsx";
import { QR_QUIET, qrMatrix } from "../src/ui/qr.js";
import { qrPicture } from "../src/ui/qrPicture.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const LINK = `${location.origin}/u/${ME_ID}`;
const SENTENCE = "用手机相机扫一扫，就能加我为好友";
const dialogs = () => [...document.querySelectorAll('[role="dialog"]')];
const card = () => within(screen.getByRole("dialog", { name: "我的二维码" }));
const entrance = (root = document.body) => within(root).queryByRole("button", { name: "我的二维码" });
const open = (social = false) => openApp({ sync: () => ({ ...syncOf([]), ...(social ? { social: { enabled: true } } : {}) }), api: { searchPrincipals: vi.fn(async () => ({ circle: [], exact: null })) } });
const goProfile = async () => {
  await click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: "设置" }));
};

/** The modules an `<svg>` of the card draws, read back from its path: rows of 0 and 1, with the quiet zone. */
function drawnBy(svg) {
  const [x0, y0, side] = svg.getAttribute("viewBox").split(" ").map(Number);
  const rows = Array.from({ length: side }, () => Array(side).fill(0));
  for (const [, x, y, width] of svg.querySelector("path").getAttribute("d").matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(width); i += 1) rows[Number(y) - y0][Number(x) - x0 + i] += 1;
  }
  return rows;
}
/** `matrix` with `QR_QUIET` light modules on every side. */
const framed = (matrix) => {
  const side = matrix.length + 2 * QR_QUIET;
  return Array.from({ length: side }, (_, y) => Array.from({ length: side }, (__, x) => matrix[y - QR_QUIET]?.[x - QR_QUIET] ?? 0));
};

describe("the card", () => {
  it("on my own page, beside my account name: who I am, the code of my link, the sentence and the two buttons", async () => {
    await open();
    await goProfile();
    await click(entrance(document.querySelector(".profile-head")));
    expect(card().getByText(ME.displayName)).toBeTruthy();
    expect(card().getByText(`@${ME.handle}`)).toBeTruthy();
    expect(card().getByText(SENTENCE)).toBeTruthy();
    const svg = card().getByRole("img", { name: `${ME.displayName}的二维码` });
    expect(drawnBy(svg)).toEqual(framed(qrMatrix(LINK)));
    // Black on white, drawn and not styled: no theme changes them. A module is a whole number of pixels.
    expect([svg.querySelector("rect").getAttribute("fill"), svg.querySelector("path").getAttribute("fill")]).toEqual(["#fff", "#000"]);
    expect(Number(svg.getAttribute("width")) % drawnBy(svg).length).toBe(0);
    expect(card().getAllByRole("button").map((b) => b.textContent || b.getAttribute("aria-label"))).toEqual(["关闭", "复制链接", "保存图片"]);
  });

  it("复制链接 puts my link on the clipboard, with the toasts of every copy", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await open();
      await goProfile();
      await click(entrance());
      await click(card().getByRole("button", { name: "复制链接" }));
      expect(writeText.mock.calls).toEqual([[LINK]]);
      expect(toastText()).toBe("已复制");
      writeText.mockRejectedValueOnce(new Error("no"));
      await click(card().getByRole("button", { name: "复制链接" }));
      expect(toastText()).toBe("没能复制，请再试一次");
    } finally {
      delete navigator.clipboard;
    }
  });

  it("is not offered before the first load has said who I am", async () => {
    const first = deferred();
    await openApp({ sync: () => first.promise });
    await goProfile();
    expect(entrance()).toBeNull();
    first.resolve(syncOf([]));
    await flush();
    expect(entrance()).toBeTruthy();
  });
});

describe.each([
  ["on", "昵称或账号名"],
  ["off", "对方的账号名"],
])("in the add dialog (the site's Agent social switch %s)", (social, label) => {
  const opened = async () => {
    await open(social === "on");
    await goContacts();
    await click(button("添加好友"));
  };

  it("opens over the dialog, and closed it leaves the dialog as it was, the focus back on the button", async () => {
    await opened();
    const [below] = dialogs();
    const way = entrance(below);
    act(() => way.focus());
    await click(way);
    expect(dialogs()).toHaveLength(2);
    expect(document.activeElement.closest('[role="dialog"]')).toBe(dialogs()[1]);
    await act(async () => void fireEvent.keyDown(document.activeElement, { key: "Escape" }));
    await flush();
    expect(dialogs()).toEqual([below]);
    expect(document.activeElement).toBe(way);
    expect(within(below).getByLabelText(label).value).toBe("");
  });

  it("only while nothing is typed: 完成 stays where it is", async () => {
    await opened();
    const field = within(dialogs()[0]).getByLabelText(label);
    fireEvent.change(field, { target: { value: "a" } });
    expect(entrance()).toBeNull();
    expect(within(dialogs()[0]).getByRole("button", { name: "完成" })).toBeTruthy();
    fireEvent.change(field, { target: { value: "" } });
    expect(entrance()).toBeTruthy();
  });
});

/** A canvas that notes what is drawn on it, in pixels (jsdom has none). Every character is as wide as half its font's size. */
function fakeCanvas({ png = new Blob(["png"], { type: "image/png" }) } = {}) {
  const drawn = { rects: [], texts: [], images: [], canvas: null };
  const stack = [];
  let [sx, sy, dx, dy] = [1, 1, 0, 0];
  const size = () => Number(/(\d+)px/.exec(ctx.font)?.[1] ?? 10);
  const ctx = {
    font: "10px sans-serif",
    fillStyle: "#000",
    measureText: (text) => ({ width: ([...text].length * size()) / 2 }),
    scale: (x, y) => ([sx, sy] = [sx * x, sy * y]),
    setTransform: (a, _b, _c, d, e, f) => ([sx, sy, dx, dy] = [a, d, e, f]),
    save: () => stack.push([sx, sy, dx, dy, ctx.font, ctx.fillStyle]),
    restore: () => ([sx, sy, dx, dy, ctx.font, ctx.fillStyle] = stack.pop()),
    beginPath() {},
    arc() {},
    clip() {},
    fillRect: (x, y, w, h) => drawn.rects.push({ x: x * sx + dx, y: y * sy + dy, w: w * sx, h: h * sy, fill: ctx.fillStyle }),
    fillText: (text, x, y) => drawn.texts.push({ text, x: x * sx + dx, y: y * sy + dy, width: ((([...text].length * size()) / 2) * sx), fill: ctx.fillStyle }),
    drawImage: (image, x, y, w, h) => drawn.images.push({ image, x, y, w, h }),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function context() {
    drawn.canvas = this;
    return ctx;
  });
  HTMLCanvasElement.prototype.toBlob = function toBlob(done) {
    done(png);
  };
  return drawn;
}
/** `new Image()` whose picture is there (`ok`), or not. */
const fakeImage = (ok, naturalWidth = 100, naturalHeight = 200) =>
  vi.stubGlobal("Image", class {
    naturalWidth = naturalWidth;
    naturalHeight = naturalHeight;
    decode = async () => (ok ? undefined : Promise.reject(new Error("no picture")));
  });
const WHO = { matrix: qrMatrix(LINK), face: "/face", name: "Mei", account: "@me_one", line: SENTENCE };

describe("保存图片", () => {
  it("draws the whole card: my face, name, account name, the code to the pixel with its light edge, the sentence; on white", async () => {
    const drawn = fakeCanvas();
    fakeImage(true);
    expect((await qrPicture(WHO)).type).toBe("image/png");
    const { width, height } = drawn.canvas;
    const [ground] = drawn.rects;
    expect(ground.fill).toBe("#fff");
    expect([ground.x, ground.y, ground.w >= width, ground.h >= height]).toEqual([0, 0, true, true]);
    expect(drawn.texts.map((t) => t.text)).toEqual(["Mei", "@me_one", SENTENCE]);
    // (A picture that is not square fills its circle and is cut, never squeezed.)
    expect(drawn.images[0].h / drawn.images[0].w).toBe(2);

    const black = drawn.rects.filter((r) => r.fill === "#000");
    const module = black[0].h;
    expect(Number.isInteger(module) && module >= 10).toBe(true);
    const [left, up] = [Math.min(...black.map((r) => r.x)), Math.min(...black.map((r) => r.y))];
    const rows = WHO.matrix.map((row) => row.map(() => 0));
    for (const { x, y, w } of black) for (let i = 0; i < w / module; i += 1) rows[(y - up) / module][(x - left) / module + i] += 1;
    expect(rows).toEqual(WHO.matrix);
    // Nothing else within the four light modules round it, and it stands in the middle.
    const side = WHO.matrix.length * module;
    const edge = QR_QUIET * module;
    expect(left).toBeGreaterThanOrEqual(edge);
    expect(Math.abs(left * 2 + side - width)).toBeLessThanOrEqual(1);
    for (const { y } of drawn.texts) expect(y <= up - edge || y >= up + side + edge).toBe(true);
    expect(Math.max(...drawn.texts.map((t) => t.y))).toBeLessThan(height);
  });

  it("a long name takes as many lines as it needs, all of it there and none wider than the card; words are kept whole", async () => {
    fakeImage(false);
    const long = "A".repeat(40);
    const words = "Maximiliana Alexandrina von Hohenstaufen";
    for (const name of [long, "名".repeat(40), words, "👨‍👩‍👧".repeat(8)]) {
      const drawn = fakeCanvas();
      await qrPicture({ ...WHO, name });
      const lines = drawn.texts.slice(1, -2); // (the first is the face's letter)
      expect(drawn.texts[0].text).toBe([...new Intl.Segmenter().segment(name)][0].segment);
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.map((t) => t.text).join(name === words ? " " : "")).toBe(name);
      for (const t of drawn.texts) expect([t.text, t.width <= drawn.canvas.width - 2 * 32 * 3]).toEqual([t.text, true]);
      expect(Math.max(...drawn.texts.map((t) => t.y))).toBeLessThan(drawn.canvas.height);
    }
  });

  it("the button downloads that picture by its name; a browser that makes none says so", async () => {
    const pressed = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function press() {
      pressed.push([this.href, this.download]);
    });
    URL.createObjectURL = vi.fn(() => "blob:card");
    URL.revokeObjectURL = vi.fn();
    fakeImage(true);
    fakeCanvas();
    await open();
    await goProfile();
    await click(entrance());
    await click(card().getByRole("button", { name: "保存图片" }));
    expect(pressed).toEqual([["blob:card", "我的二维码.png"]]);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    expect(toastText()).toBeNull();
    fakeCanvas({ png: null });
    await click(card().getByRole("button", { name: "保存图片" }));
    expect(pressed).toHaveLength(1);
    expect(toastText()).toBe("没能保存，再试一次");
    expect(card().getByRole("button", { name: "保存图片" }).disabled).toBe(false);
  });
});
