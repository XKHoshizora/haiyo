// @vitest-environment jsdom
// 字号 (src/ui/textSize.js): five steps kept by this browser, 标准 by default; the one thing the page is told, the root's font size as a
// share of the browser's own; a storage that cannot be used, another tab's choice; the script that applies it before the first paint
// (public/theme.js) doing the same; the setting in the settings list; and what makes it work: no size of words in px anywhere, with the
// few that are not the page's words named here.
import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { TEXT_SIZES, TEXT_SIZE_KEY, applyTextSize, createTextSize, readTextSize, startTextSize } from "../src/ui/textSize.js";
import { AppearanceSetting } from "../src/pages/AppearanceSetting.jsx";
import { TEXT_SIZE_OPTIONS, TextSizeSetting } from "../src/pages/TextSizeSetting.jsx";
import { parseCss, read, rulesFor, stylesheet } from "./css-rules.js";
import { fakeWindow, keptElsewhere, memoryStorage as storageWith } from "./this-browser.js";

const memoryStorage = (options) => storageWith({ key: TEXT_SIZE_KEY, ...options });
const root = () => document.documentElement;
/** What the page was told. */
const told = () => root().style.fontSize;

let made = [];
const make = (options) => {
  const win = fakeWindow(options);
  const state = createTextSize(win);
  made.push(state);
  return { win, state };
};
beforeEach(() => root().removeAttribute("style"));
afterEach(() => {
  for (const state of made) state.stop();
  made = [];
  cleanup();
  root().removeAttribute("style");
});

describe("the choice", () => {
  it("is 标准 by default, which says nothing: the browser's own size of words is the page's", () => {
    const { state } = make();
    expect(state.get()).toEqual({ choice: "standard" });
    expect(told()).toBe("");
  });

  it("is a share of the browser's own size, each step larger than the one before", () => {
    const shares = Object.values(TEXT_SIZES).map((size) => (size === "" ? 100 : Number(/^(\d+)%$/.exec(size)[1])));
    expect(shares).toEqual([...shares].sort((a, b) => a - b));
    expect(new Set(shares).size).toBe(5);
    expect(TEXT_SIZES.standard).toBe("");
  });

  it("is told to the page at once, kept, and heard by those who listen", () => {
    const storage = memoryStorage();
    const { state } = make({ storage });
    const heard = vi.fn();
    state.subscribe(heard);
    state.set("larger");
    expect(state.get()).toEqual({ choice: "larger" });
    expect(told()).toBe(TEXT_SIZES.larger);
    expect(storage.items.get(TEXT_SIZE_KEY)).toBe("larger");
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("标准 again: nothing kept, nothing told", () => {
    const storage = memoryStorage({ value: "largest" });
    const { state } = make({ storage });
    expect(told()).toBe(TEXT_SIZES.largest);
    state.set("standard");
    expect(storage.items.has(TEXT_SIZE_KEY)).toBe(false);
    expect(told()).toBe("");
  });

  it("anything else kept, or asked for, is 标准", () => {
    for (const value of ["huge", "toString", ""]) expect(readTextSize(memoryStorage({ value }))).toBe("standard");
    const { state } = make({ storage: memoryStorage({ value: "small" }) });
    state.set("20px");
    expect(state.get()).toEqual({ choice: "standard" });
    expect(told()).toBe("");
  });

  it.each([
    ["one whose every call throws", () => memoryStorage({ broken: true })],
    ["one that is full", () => memoryStorage({ full: true })],
    ["a window whose localStorage itself throws", () => "throws"],
  ])("a storage that cannot be used, %s: 标准, and a choice still applies to the page", (_, storage) => {
    const { state } = make({ storage: storage() });
    expect(state.get()).toEqual({ choice: "standard" });
    expect(() => state.set("large")).not.toThrow();
    expect(told()).toBe(TEXT_SIZES.large);
  });

  it("another tab's is taken when it is written; another key's change is not ours", () => {
    const storage = memoryStorage();
    const { win, state } = make({ storage });
    keptElsewhere(win, storage, TEXT_SIZE_KEY, "largest");
    expect(state.get()).toEqual({ choice: "largest" });
    expect(told()).toBe(TEXT_SIZES.largest);
    storage.items.set(TEXT_SIZE_KEY, "small");
    keptElsewhere(win, storage, "haiyo.other", "1");
    expect(state.get().choice).toBe("largest");
  });
});

describe("before the first paint (public/theme.js)", () => {
  const boot = read("public/theme.js");
  const run = (win) => new Function("window", "document", boot)(Object.assign(win, { addEventListener() {} }), document);

  it.each([null, ...Object.keys(TEXT_SIZES), "huge", "toString", "blocked"])("kept %s: tells the page what the app does", (kept) => {
    const storage = kept === "blocked" ? memoryStorage({ broken: true }) : memoryStorage({ value: kept });
    run({ localStorage: storage, matchMedia: () => ({ matches: false }) });
    const fromBoot = told();
    root().removeAttribute("style");
    applyTextSize(document, readTextSize(storage));
    expect(fromBoot).toBe(told());
  });

  it("the app takes over before it is drawn", () => {
    const main = read("src/main.jsx");
    expect(main.indexOf("startTextSize();")).toBeGreaterThan(0);
    expect(main.indexOf("startTextSize();")).toBeLessThan(main.indexOf("createRoot("));
  });
});

describe("字号 in the settings list", () => {
  let storage;
  let win;
  beforeEach(() => {
    storage = memoryStorage();
    win = fakeWindow({ storage });
    made.push(startTextSize(win));
  });
  const list = () => render(<ul><AppearanceSetting /><TextSizeSetting /></ul>);

  it("asks one question with the five steps in their order, 标准 chosen by default", () => {
    list();
    const group = screen.getByRole("radiogroup", { name: "字号" });
    expect([...group.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["小", "标准", "大", "特大", "超大"]);
    expect(TEXT_SIZE_OPTIONS.map(([value]) => value)).toEqual(Object.keys(TEXT_SIZES));
    expect(within(group).getByRole("radio", { name: "标准" }).checked).toBe(true);
  });

  it("applies a step at once and keeps it in this browser, with no word about it", () => {
    const { container } = list();
    fireEvent.click(screen.getByRole("radio", { name: "特大" }));
    expect(screen.getByRole("radio", { name: "特大" }).checked).toBe(true);
    expect(told()).toBe(TEXT_SIZES.larger);
    expect(storage.items.get(TEXT_SIZE_KEY)).toBe("larger");
    expect(container.querySelector('[role="status"], [role="alert"]')).toBe(null);
  });

  // (One scrolls down to it, and everything above it grows too: without this, 超大 pushed the steps and the bubbles out of sight.)
  it.each([
    ["with room under it: the steps stay where they were", 40, 100],
    ["at the list's lower edge: and up as far as it takes to see the bubbles", 320, 160],
    ["higher than the list: no further than its own top", 500, 200],
  ])("keeps its place in the list, %s", (_name, height, scrolled) => {
    render(<ul className="rows"><TextSizeSetting /></ul>);
    const rows = document.querySelector(".rows");
    const setting = document.querySelector(".rows-setting");
    rows.getBoundingClientRect = () => ({ top: 100, bottom: 460 });
    // (Before: 100 below the list's top. Afterwards 100 further down, for what grew above it.)
    setting.getBoundingClientRect = () => (told() ? { top: 300, height } : { top: 200, height: 30 });
    fireEvent.click(screen.getByRole("radio", { name: "超大" }));
    expect(rows.scrollTop).toBe(scrolled);
  });

  it("shows another tab's choice", async () => {
    list();
    keptElsewhere(win, storage, TEXT_SIZE_KEY, "small");
    expect((await screen.findByRole("radio", { name: "小" })).checked).toBe(true);
  });

  it("has two bubbles of a chat under the steps, theirs and mine, said to be an example", () => {
    list();
    const sample = screen.getByRole("group", { name: "示例" });
    expect([...sample.querySelectorAll(".msg > .msg-main > .bubble")].map((b) => [b.closest(".msg").className, b.textContent])).toEqual([
      ["msg theirs", "今天下班一起吃饭吗？"],
      ["msg mine", "好呀，六点半老地方见。"],
    ]);
  });

  it("stands right under 外观 on the settings page", () => {
    expect(read("src/pages/Settings.jsx")).toMatch(/<AppearanceSetting \/>\s*<TextSizeSetting \/>/);
  });
});

describe("the sizes of words", () => {
  const sheets = ["src/styles.css", ...readdirSync(path.join(import.meta.dirname, "../src/styles")).map((file) => `src/styles/${file}`)];
  /** A field on a touch screen: the one size with px in it (an iPhone enlarges the whole page for a field under 16px). */
  const TOUCH_FIELD = "max(16px, 1rem) !important";
  /** And words that stand in a bar or on an icon, where there is room for so much and no more: as large as chosen, up to a number of px. */
  const AT_MOST = /^min\(\d(\.\d+)?rem, \d+px\)$/;
  const IN_BARS = [".badge", ".rail-item", ".file-view-bar h2"];

  it("are in rem or follow the words around them, never in px, in every stylesheet and in what stands before the app is drawn", () => {
    const opening = /<style>([^]*)<\/style>/.exec(read("index.html"))[1];
    const px = [...sheets.map((file) => [file, read(file)]), ["index.html", opening]].flatMap(([file, text]) =>
      parseCss(text).flatMap((rule) =>
        ["font-size", "font"].filter((p) => /\dpx/.test(rule.decl[p] ?? "") && rule.decl[p] !== TOUCH_FIELD && !(AT_MOST.test(rule.decl[p]) && rule.selectors.every((s) => IN_BARS.includes(s)))).map((p) => `${file} ${rule.selectors.join(", ")} { ${p}: ${rule.decl[p]} }`),
      ),
    );
    expect(px).toEqual([]);
  });

  it("the root has none of its own (the browser's is the measure), and the page's usual words are 14px of it at 标准", () => {
    for (const file of sheets) for (const rule of parseCss(read(file))) if (rule.selectors.some((s) => /^(:root|html)(\[[^\]]*\])*$/.test(s))) expect(rule.decl["font-size"] ?? rule.decl.font, `${file} ${rule.selectors}`).toBe(undefined);
    expect(rulesFor(stylesheet(), "body", null).map((r) => r.decl["font-size"]).filter(Boolean)).toEqual(["0.875rem"]);
  });

  it("have room to grow: no line is a number of px high but a finger's 44, and what gives its words a size gives its box no fixed height", () => {
    const ROOM_ENOUGH = {
      ".find-cal th": "a table's cell: its height is the least it has",
      ".find-cal td > button": "a day's circle, which two figures fill to half at the largest",
    };
    const PX = /^\d+(\.\d+)?px/;
    const fixed = sheets.flatMap((file) =>
      parseCss(read(file)).flatMap(({ selectors, decl }) => [
        ...(PX.test(decl["line-height"] ?? "") && decl["line-height"] !== "44px" ? [`${selectors} { line-height: ${decl["line-height"]} }`] : []),
        ...(PX.test(decl.height ?? "") && (decl["font-size"] ?? decl.font) !== undefined ? selectors.filter((s) => !(s in ROOM_ENOUGH)).map((s) => `${s} { height: ${decl.height} }`) : []),
      ]),
    );
    expect(fixed).toEqual([]);
  });

  it("are not set in px by a script either, except where what is written is not the page's words", () => {
    const NOT_THE_PAGES = {
      "ui/primitives.jsx": "the letter in a face without a picture: it fills the face, and faces keep their size",
      "ui/qrPicture.js": "the picture of my QR code that is saved: drawn in its own pixels",
      "ui/kbdDebug.js": "the developers' strip over the keyboard",
    };
    const src = path.join(import.meta.dirname, "../src");
    const found = readdirSync(src, { recursive: true })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.jsx?$/.test(file) && !file.startsWith("vendor/"))
      .filter((file) => {
        const text = readFileSync(path.join(src, file), "utf8").replace(/\/\*[^]*?\*\/|^\s*\/\/.*$/gm, "");
        return /fontSize:|\.fontSize\s*=(?!\s*TEXT_SIZES)|font-size\s*:|\.font\s*=(?!\s*`\$\{style\.)|\bfont:\s*["'`]/.test(text);
      });
    expect(found.sort()).toEqual(Object.keys(NOT_THE_PAGES).sort());
  });
});
