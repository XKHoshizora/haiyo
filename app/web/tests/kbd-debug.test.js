// @vitest-environment jsdom
// The dark re-land, item 2: the keyboard readout (`?kbdebug=1`, ui/kbdDebug.js) — a fixed, pointer-less box above everything at the visible part's corner,
// numbers only, updated at the viewports' and the focus's events and every frame while a field has the focus; it changes no layout and no focus.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readout, startKbdDebug } from "../src/ui/kbdDebug.js";
import { resetComposerKeyboard } from "../src/ui/composerKeyboard.js";
import { resetKbdFlags, startKbdFlags } from "../src/ui/kbdFlags.js";
import { memoryStorage } from "./kbd-helpers.js";

/** The readout for the mode `search` asks for (`?kbd=3`, or "" for jsdom's own UA: old, auto). */
const startFor = (search) => {
  startKbdFlags(search, memoryStorage());
  return startKbdDebug();
};

let vv;
const listeners = {};
let stop = () => {};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  for (const key of Object.keys(listeners)) delete listeners[key];
  vv = {
    scale: 1,
    offsetLeft: 0,
    offsetTop: 0,
    width: 402,
    height: 874,
    addEventListener: (type, fn) => (listeners[type] ??= new Set()).add(fn),
    removeEventListener: (type, fn) => listeners[type]?.delete(fn),
  };
  Object.defineProperty(window, "visualViewport", { configurable: true, value: vv });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 874 });
  document.body.innerHTML = `
    <div id="root"><div class="app" data-reveal-resets="2">
      <button class="other">外面</button>
      <footer class="composer"><textarea aria-label="消息内容">秘密草稿 secret draft 12345</textarea></footer>
    </div></div>`;
  document.querySelector("textarea").getBoundingClientRect = () => ({ top: 790.25, bottom: 854.25, height: 64 });
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{}]);
});
afterEach(() => {
  stop();
  stop = () => {};
  delete window.visualViewport;
  resetComposerKeyboard();
  resetKbdFlags();
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});
const box = () => document.querySelector("[data-kbd-debug]");
const lines = () => box().textContent.split("\n");
const fire = (type) => listeners[type]?.forEach((fn) => fn());

describe("the keyboard readout", () => {
  it("a fixed box at the end of the body, above everything, takes no pointer, hidden from assistive tech; it moves no focus", () => {
    const field = document.querySelector("textarea");
    field.focus();
    stop = startFor("");
    expect(document.activeElement).toBe(field);
    expect(document.body.lastElementChild).toBe(box());
    expect(box().style.position).toBe("fixed");
    expect(box().style.pointerEvents).toBe("none");
    expect(box().style.zIndex).toBe("2147483647");
    expect(box().getAttribute("aria-hidden")).toBe("true");
    expect(document.querySelector("#root").contains(box())).toBe(false);
    // Once per page.
    startKbdDebug();
    expect(document.querySelectorAll("[data-kbd-debug]")).toHaveLength(1);
  });

  it("the eight lines, numbers and its own labels only (no text of the page), in either mode", () => {
    const app = document.querySelector(".app");
    app.setAttribute("data-frame", "");
    app.setAttribute("data-keyboard", "");
    app.style.height = "538px";
    Object.assign(vv, { height: 538, offsetTop: 12.5 });
    stop = startFor("?kbd=3");
    expect(lines()).toEqual([
      "kbd design3 forced",
      "vv 538.0 12.5 1.00",
      `ih 874 ch ${document.documentElement.clientHeight} sy 0.0`,
      "ta 790.3 854.3",
      "lift 0 cyc - fb 0",
      "frm 1 538.0 kb 1",
      "net 2",
      "t - rz 0",
    ]);
    expect(box().textContent).not.toMatch(/秘密|secret|12345/);
    // Every token is a number, "-", or one of the readout's own words.
    const own = new Set(["kbd", "plain", "design3", "old", "auto", "forced", "vv", "ih", "ch", "sy", "ta", "lift", "cyc", "fb", "frm", "kb", "net", "t", "rz", "-", "visual", "layout"]);
    for (const token of box().textContent.split(/\s+/)) expect(own.has(token) || /^-?\d+(\.\d+)?$/.test(token), token).toBe(true);
    stop();
    stop = startFor("");
    expect(lines()[0]).toBe("kbd old auto");
  });

  it("the first line follows a mode set late (our shell's hello after startup): kbd old auto, then kbd plain auto", async () => {
    let answer;
    startKbdFlags("", memoryStorage(), { inShell: () => true, hello: () => new Promise((done) => (answer = done)) });
    stop = startKbdDebug();
    expect(lines()[0]).toBe("kbd old auto");
    answer({ build: "4" });
    await Promise.resolve();
    await Promise.resolve();
    expect(lines()[0]).toBe("kbd plain auto");
  });

  it("at the visible part's corner: a panned page carries it along (a transform: no layout)", () => {
    stop = startFor("");
    vv.offsetTop = 336;
    fire("scroll");
    expect(box().style.transform).toBe("translate(0px, 336px)");
  });

  it("visualViewport resizes counted since the last focusin; ms since that focusin; updated every frame while a field has the focus, not after", () => {
    stop = startFor("?kbd=3");
    const field = document.querySelector("textarea");
    field.focus();
    expect(lines()[7]).toBe("t 0 rz 0");
    for (const h of [700, 538, 494]) {
      vv.height = h;
      fire("resize");
    }
    expect(lines()[7]).toBe("t 0 rz 3");
    expect(lines()[1]).toBe("vv 494.0 0.0 1.00");
    // A frame later (no event): the readout moved on by itself.
    vi.advanceTimersByTime(100);
    expect(lines()[7]).toMatch(/^t (9\d|1\d\d) rz 3$/);
    // A new focus: the count starts again.
    document.querySelector(".other").focus();
    field.focus();
    expect(lines()[7]).toBe("t 0 rz 0");
    // The focus on no field: the frame already asked for runs, then no more.
    document.querySelector(".other").focus();
    vi.advanceTimersByTime(20);
    const before = box().textContent;
    vi.advanceTimersByTime(500);
    expect(box().textContent).toBe(before);
  });

  it("stop: the box and its listeners go", () => {
    stop = startFor("");
    stop();
    stop = () => {};
    expect(box()).toBeNull();
    expect(listeners.resize?.size ?? 0).toBe(0);
  });
});
