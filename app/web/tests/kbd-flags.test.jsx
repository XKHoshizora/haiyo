// @vitest-environment jsdom
// The dark re-land of design 3 (2026-12-05), item 1: the per-device flag (ui/kbdFlags.js). `?kbd=3` stores design 3 in this browser, `?kbd=0` clears it,
// `?kbdebug=1` / `?kbdebug=0` the readout alike; read once at startup. Default OFF: the composer exactly as before design 3 (2516c519) — another field
// on the follow-the-viewport path (the shell follows the visible part's top too), no lift, `.app` 100dvh everywhere, 发送 `disabled`, the pickers absolute.
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { composerKeyboardState, resetComposerKeyboard } from "../src/ui/composerKeyboard.js";
import { kbdDebug, kbdMode, resetKbdFlags, startKbdFlags } from "../src/ui/kbdFlags.js";
import { ANN, D1, G1, ME, PRINCIPALS, direct, emptySocial, fakeTimers, fakeTransport, group, syncOf } from "./fixtures.js";
import { memoryStorage } from "./kbd-helpers.js";

afterEach(() => resetKbdFlags());

describe("the flags: stored per device from the URL, read once", () => {
  it("default OFF; ?kbd=3 stores it (and marks <html data-kbd=3>); a later page without the parameter is still ON; ?kbd=0 clears it", () => {
    const store = memoryStorage();
    expect(startKbdFlags("", store)).toEqual({ mode: 0, debug: false });
    expect(document.documentElement.hasAttribute("data-kbd")).toBe(false);
    expect(startKbdFlags("?kbd=3", store).mode).toBe(3);
    expect(document.documentElement.getAttribute("data-kbd")).toBe("3");
    expect(store.getItem("agent-family:kbd")).toBe("1");
    expect(startKbdFlags("?lang=en", store).mode).toBe(3);
    expect(startKbdFlags("?kbd=0", store).mode).toBe(0);
    expect(store.getItem("agent-family:kbd")).toBeNull();
    expect(document.documentElement.hasAttribute("data-kbd")).toBe(false);
    expect(startKbdFlags("", store).mode).toBe(0);
    // Anything but 3 and 0 changes nothing.
    startKbdFlags("?kbd=3", store);
    expect(startKbdFlags("?kbd=2", store).mode).toBe(3);
  });

  it("?kbdebug=1 stores the readout, ?kbdebug=0 clears it, independent of the mode", () => {
    const store = memoryStorage();
    expect(startKbdFlags("?kbdebug=1", store)).toEqual({ mode: 0, debug: true });
    expect(startKbdFlags("?kbd=3", store)).toEqual({ mode: 3, debug: true });
    expect(startKbdFlags("?kbdebug=0", store)).toEqual({ mode: 3, debug: false });
  });

  it("read once: kbdMode / kbdDebug keep what startup read, whatever the URL says later", () => {
    const store = memoryStorage();
    startKbdFlags("?kbd=3&kbdebug=1", store);
    store.removeItem("agent-family:kbd");
    expect(kbdMode()).toBe(3);
    expect(kbdDebug()).toBe(true);
  });

  it("a storage that refuses (private mode): the URL's word for this page only", () => {
    const refusing = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(startKbdFlags("?kbd=3", refusing).mode).toBe(3);
    expect(startKbdFlags("", refusing).mode).toBe(0);
  });
});

describe("the stylesheet: every design-3 rule hangs on html[data-kbd=\"3\"] (or on the lift's own attribute)", () => {
  const css = readFileSync("src/styles.css", "utf8");
  it(".app is 100dvh everywhere by default; 100% only inside the shell with design 3", () => {
    expect(css).toMatch(/\.app \{\s*display: flex; height: 100dvh;/);
    expect(css).toContain('html[data-kbd="3"][data-shell] .app { height: 100%; }');
    expect(css).not.toMatch(/^html\[data-shell\] \.app/m);
  });
  it("the composer and its pickers as before by default; design 3's footer scroller and fixed pickers scoped", () => {
    expect(css).toContain(".composer { position: relative; flex-shrink: 0; border-top: 1px solid var(--line); padding: 3px 22px 8px; }");
    expect(css).toContain(".emoji-picker, .mention-picker { position: absolute; z-index: 45; bottom: calc(100% + 8px);");
    expect(css).toContain('html[data-kbd="3"] .composer { flex-shrink: 1;');
    expect(css).toContain('html[data-kbd="3"] :is(.emoji-picker, .mention-picker) { position: fixed;');
    expect(css).toContain(".btn-primary:disabled { background: #a9a5c9;");
    expect(css).not.toMatch(/^\.btn[^{]*\[aria-disabled/m);
  });
});

// ───────── the real App in each mode
const NOW = new Date(2026, 10, 16, 12, 0).getTime();
let vv;
const listeners = {};
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

function setup(search) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
  history.replaceState(null, "", "/");
  startKbdFlags(search, memoryStorage());
  resetComposerKeyboard();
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
  window.scrollTo = vi.fn();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => setTimeout(() => fn(Date.now()), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => clearTimeout(id));
}
function teardown() {
  cleanup();
  delete window.visualViewport;
  resetComposerKeyboard();
  vi.useRealTimers();
  vi.restoreAllMocks();
}
const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  });
const keyboard = async (height, pan = 0) => {
  vv.height = 874 - height;
  vv.offsetTop = pan;
  listeners.resize?.forEach((fn) => fn());
  listeners.scroll?.forEach((fn) => fn());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
};
async function openGroup() {
  const sync = () => syncOf([direct(D1, ANN, { lastSeq: 0, readSeq: 0 }), group(G1, { lastSeq: 0, readSeq: 0 })], [], PRINCIPALS);
  const transport = fakeTransport({ sync, social: emptySocial });
  const api = { sendMessage: vi.fn(() => new Promise(() => {})), markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })), listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })) };
  let n = 0;
  const layer = createDataLayer({ transport, api, timers: fakeTimers(), now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  input().getBoundingClientRect = () => ({ top: 790, bottom: 854, height: 64, left: 22, right: 380, width: 358, x: 22, y: 790 });
}
const input = () => screen.getByLabelText("消息内容");
const app = () => document.querySelector(".app");
function tapInput() {
  for (const type of ["touchstart", "touchend"]) {
    const e = new Event(type, { bubbles: true, cancelable: true });
    const finger = { identifier: 0, clientX: 200, clientY: 820, target: input() };
    Object.defineProperty(e, "touches", { value: type === "touchend" ? [] : [finger] });
    Object.defineProperty(e, "changedTouches", { value: [finger] });
    act(() => void input().dispatchEvent(e));
    if (type === "touchstart") act(() => vi.advanceTimersByTime(60));
  }
}

describe("kbd 0 (the default): the composer exactly as before design 3", () => {
  beforeEach(() => setup(""));
  afterEach(teardown);

  it("the tap lifts nothing and starts no session; the composer is another field: with the keyboard up and the page panned, the shell is the visible part (its top follows offsetTop), the padding dropped; nothing is scrolled back", async () => {
    await openGroup();
    expect(document.documentElement.hasAttribute("data-kbd")).toBe(false);
    tapInput();
    expect(input().hasAttribute("data-lifted")).toBe(false);
    expect(document.activeElement, "the composer's tap focuses nothing itself (the platform's click does)").not.toBe(input());
    act(() => input().focus());
    expect(composerKeyboardState().session).toBe(false);
    await keyboard(336, 336);
    expect(app().style.top).toBe("336px");
    expect(app().style.height).toBe("538px");
    expect(app().hasAttribute("data-keyboard")).toBe(true);
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(app().getAttribute("data-reveal-resets")).toBeNull();
    // LIFT_FALLBACK_MS and more: nothing of design 3 happens.
    act(() => vi.advanceTimersByTime(2000));
    expect(composerKeyboardState().fallback).toBe(false);
    await keyboard(0);
    expect(app().getAttribute("style") ?? "").toBe("");
  });

  it("发送 with an empty composer is `disabled` (as before), not aria-disabled; its press is not held", async () => {
    await openGroup();
    const send = screen.getByRole("button", { name: "发送" });
    expect(send.disabled).toBe(true);
    expect(send.hasAttribute("aria-disabled")).toBe(false);
    act(() => input().focus());
    fireEvent.change(input(), { target: { value: "你好", selectionStart: 2, selectionEnd: 2 } });
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => void send.dispatchEvent(down));
    expect(down.defaultPrevented).toBe(false);
  });

  it("the pickers are not placed by script (absolute above the footer, as before)", async () => {
    await openGroup();
    fireEvent.click(screen.getByRole("button", { name: "表情" }));
    await flush();
    const picker = screen.getByRole("dialog", { name: "选择表情" });
    expect(picker.style.top).toBe("");
    expect(picker.style.getPropertyValue("--above-room")).toBe("");
  });
});

describe("kbd 3 (?kbd=3): design 3", () => {
  beforeEach(() => setup("?kbd=3"));
  afterEach(teardown);

  it("<html data-kbd=3>; the tap lifts and focuses; with the page panned the shell keeps top 0 and the reveal is scrolled back; 发送 aria-disabled", async () => {
    await openGroup();
    expect(document.documentElement.getAttribute("data-kbd")).toBe("3");
    expect(screen.getByRole("button", { name: "发送" }).getAttribute("aria-disabled")).toBe("true");
    tapInput();
    expect(document.activeElement).toBe(input());
    expect(input().hasAttribute("data-lifted")).toBe(true);
    await keyboard(336, 336);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(app().style.top).toBe("0px");
    expect(app().style.height).toBe("538px");
  });
});
