// @vitest-environment jsdom
// The composer's keyboard mode (ui/kbdFlags.js, "Automatic mode"): `keyboardMode(env)` decides plain (our shell from build 4) / design3 (iOS Safari) /
// old (everything else) — table-tested with real user agents; at startup, with our shell's hello arriving late; the override `?kbd=3|0|plain` stored per
// device (`?kbd=auto` clears it), `?kbdebug=1` / `?kbdebug=0` the readout alike. "old": the composer exactly as before design 3 (2516c519) — another field
// on the follow-the-viewport path (the shell follows the visible part's top too), no lift, `.app` 100dvh everywhere, 发送 `disabled`, the pickers absolute.
// "plain": no frame, no lift, only the home indicator's padding dropped while the root is shorter than with the keyboard closed.
import { installKeyboardViewport } from "./viewport.js";
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { composerKeyboardState, resetComposerKeyboard } from "../src/ui/composerKeyboard.js";
import { NOT_SAFARI_MARKERS, buildOf, kbdDebug, kbdMode, keyboardMode, resetKbdFlags, startKbdFlags, watchKbdMode } from "../src/ui/kbdFlags.js";
import { COARSE_QUERY } from "../src/ui/pointer.js";
import { PLAIN_SETTLE_MS, plainPadding } from "../src/ui/plainShell.js";
import { ANN, D1, G1, ME, PRINCIPALS, direct, emptySocial, fakeTimers, fakeTransport, group, syncOf } from "./fixtures.js";
import { memoryStorage } from "./kbd-helpers.js";

afterEach(() => resetKbdFlags());

// Real user agents (2024–2026 releases).
const UA = {
  iPhoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iPadSafari: "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
  // iPadOS's Safari asks for desktop sites by default: a Mac's UA.
  macSafari: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  // Firefox on iPad, its desktop-class request: a Mac's Safari-like UA, no FxiOS (the review's #6).
  firefoxIpadDesktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  wechat: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50(0x1800322c) NetType/WIFI Language/zh_CN",
  qq: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 QQ/9.0.60.611 V1_IPH_SQ_9.0.60_1_APP_A Pixel/1290 MiniAppEnable SimpleUISwitch/0 StudyMode/0 CurrentMode/0 CurrentFontScale/1.000000 QQTheme/1000 Core/WKWebView Device/Apple(iPhone 15 Pro) NetType/WIFI QBWebViewType/1 WKType/1",
  weibo: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Weibo (iPhone15,2__weibo__14.6.2__iphone__os17.5)",
  chromeIos: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1",
  edgeIos: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 EdgiOS/126.2592.56 Mobile/15E148 Safari/605.1.15",
  firefoxIos: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/127.0 Mobile/15E148 Safari/605.1.15",
  googleApp: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/322.0.648915268 Mobile/15E148 Safari/604.1",
  // Our shell's WKWebView keeps the system's default: no Version/, no Safari/.
  shell: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148",
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.71 Mobile Safari/537.36",
  desktopChrome: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

describe("keyboardMode(env): the decision table", () => {
  it.each([
    ["iPhone Safari", { ua: UA.iPhoneSafari }, "design3"],
    // Only the iPhone: an iPad keeps the old path, Safari's own UA or the desktop-class one (which Firefox on iPad sends too, without FxiOS).
    ["iPad Safari (mobile UA)", { ua: UA.iPadSafari }, "old"],
    ["iPadOS Safari (desktop-class UA, a touch screen)", { ua: UA.macSafari, maxTouchPoints: 5 }, "old"],
    ["Firefox on iPad (desktop-class UA, no FxiOS, a touch screen)", { ua: UA.firefoxIpadDesktop, maxTouchPoints: 5 }, "old"],
    ["desktop Safari (the same UA, no touch)", { ua: UA.macSafari, maxTouchPoints: 0 }, "old"],
    ["Safari, a home-screen web app (navigator.standalone)", { ua: UA.iPhoneSafari, standalone: true }, "old"],
    ["WeChat on iOS", { ua: UA.wechat }, "old"],
    ["QQ on iOS", { ua: UA.qq }, "old"],
    ["Weibo on iOS", { ua: UA.weibo }, "old"],
    ["Chrome on iOS", { ua: UA.chromeIos }, "old"],
    ["Edge on iOS (its UA carries Version/… Safari/…)", { ua: UA.edgeIos }, "old"],
    ["Firefox on iOS", { ua: UA.firefoxIos }, "old"],
    ["the Google app on iOS", { ua: UA.googleApp }, "old"],
    ["Android Chrome", { ua: UA.androidChrome }, "old"],
    ["desktop Chrome", { ua: UA.desktopChrome }, "old"],
    ["our shell, build 4", { shell: true, build: 4, ua: UA.shell }, "plain"],
    ["our shell, build 7", { shell: true, build: 7, ua: UA.shell }, "plain"],
    ["our shell, build 3", { shell: true, build: 3, ua: UA.shell }, "old"],
    ["our shell, its hello not answered yet", { shell: true, build: null, ua: UA.shell }, "old"],
    // (Inside our shell the UA is never what decides, even one that reads like Safari's.)
    ["our shell, build 3, a Safari-like UA", { shell: true, build: 3, ua: UA.iPhoneSafari }, "old"],
    ["forced design3 in our shell build 4", { forced: "design3", shell: true, build: 4 }, "design3"],
    ["forced old in iPhone Safari", { forced: "old", ua: UA.iPhoneSafari }, "old"],
    ["forced plain on a desktop", { forced: "plain", ua: UA.desktopChrome }, "plain"],
    ["nothing known", {}, "old"],
  ])("%s → %s", (_name, env, mode) => {
    expect(keyboardMode(env)).toBe(mode);
  });

  it("every marker of NOT_SAFARI_MARKERS, put into iPhone Safari's own UA, makes it old", () => {
    for (const m of NOT_SAFARI_MARKERS) expect(keyboardMode({ ua: `${UA.iPhoneSafari} ${m}1.0` }), m).toBe("old");
  });

  it("buildOf: the hello reply's build as the shell sends it (a string) or a number; anything else unknown", () => {
    expect(buildOf({ build: "4" })).toBe(4);
    expect(buildOf({ build: 12 })).toBe(12);
    expect(buildOf({ build: "4.1" })).toBeNull();
    expect(buildOf({})).toBeNull();
    expect(buildOf(null)).toBeNull();
  });
});

describe("startKbdFlags: the mode at startup, our shell's hello arriving late, the override", () => {
  const nav = (ua) => ({ userAgent: ua });
  const settle = () => act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  /** A shell whose hello answers when the test says; `later(reply)`: a later hello published to `watchHello` (a refresh, a late original answer). */
  const lateShell = () => {
    const shell = { inShell: () => true, asked: 0, watchers: new Set() };
    shell.hello = () => {
      shell.asked += 1;
      return new Promise((done) => (shell.answer = done));
    };
    shell.watchHello = (fn) => {
      shell.watchers.add(fn);
      return () => shell.watchers.delete(fn);
    };
    shell.later = (reply) => shell.watchers.forEach((fn) => fn(reply));
    return shell;
  };

  it("iPhone Safari: design3 at once, <html data-kbd=3>, not forced; Chrome on iOS: old, no mark", () => {
    expect(startKbdFlags("", memoryStorage(), { nav: nav(UA.iPhoneSafari), inShell: () => false })).toEqual({ mode: "design3", forced: false, debug: false });
    expect(document.documentElement.getAttribute("data-kbd")).toBe("3");
    expect(startKbdFlags("", memoryStorage(), { nav: nav(UA.chromeIos), inShell: () => false }).mode).toBe("old");
    expect(document.documentElement.hasAttribute("data-kbd")).toBe(false);
  });

  it("our shell: old until hello answers; build 4 → plain (<html data-kbd=plain>), told to the watchers", async () => {
    const shell = lateShell();
    const seen = [];
    const stop = watchKbdMode((m) => seen.push(m));
    expect(startKbdFlags("", memoryStorage(), { nav: nav(UA.shell), ...shell }).mode).toBe("old");
    expect(shell.asked).toBe(1);
    expect(kbdMode()).toBe("old");
    shell.answer({ bridge: 1, build: "4" });
    await settle();
    expect(kbdMode()).toBe("plain");
    expect(document.documentElement.getAttribute("data-kbd")).toBe("plain");
    expect(seen.at(-1)).toBe("plain");
    stop();
  });

  it("our shell: build 3, or no answer at all → old stays", async () => {
    for (const reply of [{ build: "3" }, null]) {
      const shell = lateShell();
      startKbdFlags("", memoryStorage(), { nav: nav(UA.shell), ...shell });
      shell.answer(reply);
      await settle();
      expect(kbdMode()).toBe("old");
      expect(document.documentElement.hasAttribute("data-kbd")).toBe(false);
    }
  });

  it("hello arriving while a text field has the focus (search, then the composer): plain at once, the focus not moved", async () => {
    document.body.innerHTML = '<input aria-label="搜索"><textarea aria-label="消息内容"></textarea>';
    const [search, field] = [document.querySelector("input"), document.querySelector("textarea")];
    const shell = lateShell();
    startKbdFlags("", memoryStorage(), { nav: nav(UA.shell), ...shell });
    search.focus();
    shell.answer({ build: "4" });
    await settle();
    expect(kbdMode(), "set on arrival, under the focused field").toBe("plain");
    expect(document.activeElement).toBe(search);
    field.focus();
    expect(kbdMode(), "the composer's first focus is plain").toBe("plain");
    document.body.innerHTML = "";
  });

  it("a hello that timed out (null), then answered later (watchHello: a refresh, the late original answer): plain then; a later build 3 never takes it back", async () => {
    const shell = lateShell();
    startKbdFlags("", memoryStorage(), { nav: nav(UA.shell), ...shell });
    shell.answer(null);
    await settle();
    expect(kbdMode()).toBe("old");
    shell.later({ build: "3" });
    expect(kbdMode()).toBe("old");
    shell.later({ build: "4" });
    expect(kbdMode()).toBe("plain");
    expect(document.documentElement.getAttribute("data-kbd")).toBe("plain");
    expect(shell.watchers.size, "nothing more to wait for").toBe(0);
  });

  it("forced, or not in a shell: later hellos are not listened to", () => {
    const shell = lateShell();
    startKbdFlags("?kbd=0", memoryStorage(), { nav: nav(UA.shell), ...shell });
    expect(shell.watchers.size).toBe(0);
    startKbdFlags("", memoryStorage(), { nav: nav(UA.chromeIos), ...shell, inShell: () => false });
    expect(shell.watchers.size).toBe(0);
  });

  it("the override wins and is stored: ?kbd=3, ?kbd=0, ?kbd=plain; ?kbd=auto clears it; inside a forced shell hello is not waited for", async () => {
    const store = memoryStorage();
    const shell = lateShell();
    expect(startKbdFlags("?kbd=3", store, { nav: nav(UA.shell), ...shell })).toEqual({ mode: "design3", forced: true, debug: false });
    expect(store.getItem("agent-family:kbd")).toBe("3");
    expect(shell.asked, "forced: the shell's hello decides nothing").toBe(0);
    expect(startKbdFlags("", store, { nav: nav(UA.desktopChrome), inShell: () => false }).mode).toBe("design3");
    expect(startKbdFlags("?kbd=0", store, { nav: nav(UA.iPhoneSafari), inShell: () => false })).toEqual({ mode: "old", forced: true, debug: false });
    expect(startKbdFlags("?kbd=plain", store, { nav: nav(UA.desktopChrome), inShell: () => false }).mode).toBe("plain");
    expect(document.documentElement.getAttribute("data-kbd")).toBe("plain");
    expect(startKbdFlags("?kbd=auto", store, { nav: nav(UA.iPhoneSafari), inShell: () => false })).toEqual({ mode: "design3", forced: false, debug: false });
    expect(store.getItem("agent-family:kbd")).toBeNull();
    // Anything else changes nothing; design 3's stored flag from before the automatic mode ("1") is still design 3.
    expect(startKbdFlags("?kbd=2", store, { nav: nav(UA.desktopChrome), inShell: () => false }).mode).toBe("old");
    store.setItem("agent-family:kbd", "1");
    expect(startKbdFlags("", store, { nav: nav(UA.desktopChrome), inShell: () => false })).toMatchObject({ mode: "design3", forced: true });
  });

  it("?kbdebug=1 stores the readout, ?kbdebug=0 clears it, independent of the mode", () => {
    const store = memoryStorage();
    expect(startKbdFlags("?kbdebug=1", store)).toEqual({ mode: "old", forced: false, debug: true });
    expect(startKbdFlags("?kbd=3", store)).toEqual({ mode: "design3", forced: true, debug: true });
    expect(startKbdFlags("?kbdebug=0", store)).toEqual({ mode: "design3", forced: true, debug: false });
  });

  it("read once: kbdMode / kbdDebug keep what startup read, whatever the storage says later", () => {
    const store = memoryStorage();
    startKbdFlags("?kbd=3&kbdebug=1", store);
    store.removeItem("agent-family:kbd");
    expect(kbdMode()).toBe("design3");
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
    expect(startKbdFlags("?kbd=3", refusing).mode).toBe("design3");
    expect(startKbdFlags("", refusing).mode).toBe("old");
  });
});

describe("the stylesheet: every design-3 rule hangs on html[data-kbd=\"3\"] (or on the lift's own attribute)", () => {
  const css = readFileSync("src/styles.css", "utf8");
  it(".app is 100dvh everywhere by default; 100% only inside the shell with design 3", () => {
    expect(css).toMatch(/\.app \{\s*display: flex; height: 100dvh;/);
    expect(css).toContain('html[data-kbd="3"][data-shell] .app { height: 100%; }');
    expect(css).not.toMatch(/^html\[data-shell\] \.app/m);
    // The plain mode (our shell from build 4): the root's height too.
    expect(css).toContain('html[data-kbd="plain"][data-shell] .app { height: 100%; }');
  });
  it("the composer and its pickers as before by default; design 3's footer scroller and fixed pickers scoped", () => {
    expect(css).toContain(".composer { position: relative; flex-shrink: 0; border-top: 1px solid var(--line); padding: 3px 22px 8px; }");
    expect(css).toContain(".emoji-picker, .mention-picker { position: absolute; z-index: 45; bottom: calc(100% + 8px);");
    expect(css).toContain('html[data-kbd="3"] .composer { flex-shrink: 1;');
    expect(css).toContain('html[data-kbd="3"] :is(.emoji-picker, .mention-picker) { position: fixed;');
    // (发送 is `aria-disabled` in every mode, and looks as a disabled button does.)
    const look = (selector) => css.split("\n").find((l) => l.startsWith(`${selector} {`))?.slice(selector.length);
    expect(look(".btn-primary:disabled")).toContain("background: var(--disabled-fill);");
    expect(look('.btn.btn-primary[aria-disabled="true"]')).toBe(look(".btn-primary:disabled"));
    expect(css).not.toMatch(/data-kbd[^{]*\[aria-disabled/);
  });
});

// ───────── the real App in each mode
const NOW = new Date(2026, 10, 16, 12, 0).getTime();
let vv;
const listeners = {};
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});

/** (A phone's screen: a chat opened there does not take the focus by itself.) */
function setup(search) {
  vi.stubGlobal("matchMedia", (query) => ({ matches: query === COARSE_QUERY, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
  history.replaceState(null, "", "/");
  startKbdFlags(search, memoryStorage());
  resetComposerKeyboard();
  vv = installKeyboardViewport(listeners);
}
function teardown() {
  cleanup();
  delete window.visualViewport;
  resetComposerKeyboard();
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
  return { api };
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

describe("plainPadding: the plain shell's padding rule", () => {
  it("dropped while the root is shorter than its keyboard-closed height; the closed height read only with no field focused, a keyboard-short reading refused", () => {
    expect(plainPadding(874, undefined, false)).toEqual({ dropped: false, closed: 874, open: false });
    expect(plainPadding(538, { closed: 874 }, true)).toEqual({ dropped: true, closed: 874, open: true });
    // The dismissal: the field blurred, the web view still short for a moment.
    expect(plainPadding(538, { closed: 874, open: true }, false)).toEqual({ dropped: true, closed: 874, open: true });
    expect(plainPadding(874, { closed: 874, open: true }, false)).toEqual({ dropped: false, closed: 874, open: false });
    // Focused before any closed reading at this width (a rotation with the keyboard up): nothing known, nothing dropped.
    expect(plainPadding(300, undefined, true)).toEqual({ dropped: false, closed: undefined, open: false });
    // A small change with no field focused and no keyboard seen (not a keyboard): the new closed height.
    expect(plainPadding(860, { closed: 874 }, false)).toEqual({ dropped: false, closed: 860, open: false });
  });

  it("the dismissal keeps the pre-keyboard baseline: the root growing back through 800 (within a keyboard's height of 874) still drops the padding, until 874", () => {
    let kept = plainPadding(874, undefined, false);
    kept = plainPadding(538, kept, true);
    kept = plainPadding(538, kept, false);
    const mid = plainPadding(800, kept, false);
    expect(mid, "an intermediate height of the dismissal").toEqual({ dropped: true, closed: 874, open: true });
    expect(plainPadding(874, mid, false)).toEqual({ dropped: false, closed: 874, open: false });
    // A root that settles short of the baseline with no field focused (the shell's own layout changed meanwhile): that is the new closed height.
    expect(plainPadding(800, mid, false, true)).toEqual({ dropped: false, closed: 800, open: false });
    // …but not while a field has the focus.
    expect(plainPadding(800, mid, true, true)).toEqual({ dropped: true, closed: 874, open: true });
  });
});

describe("plain (our shell from build 4; here ?kbd=plain with <html data-shell>): no lift, no frame, no net; the padding goes with the root's own height", () => {
  let rootHeight = 874;
  beforeEach(() => {
    setup("?kbd=plain");
    document.documentElement.setAttribute("data-shell", "");
    rootHeight = 874;
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => rootHeight });
  });
  afterEach(() => {
    teardown();
    document.documentElement.removeAttribute("data-shell");
    delete document.documentElement.clientHeight;
  });
  const root = async (h) => {
    rootHeight = h;
    act(() => void window.dispatchEvent(new Event("resize")));
    await flush();
  };

  it("the web view shrinks: data-keyboard at the root's shrink, no inline style ever, no lift, nothing scrolled back; the root back: the padding back", async () => {
    await openGroup();
    expect(document.documentElement.getAttribute("data-kbd")).toBe("plain");
    expect(screen.getByRole("button", { name: "发送" }).getAttribute("aria-disabled"), "one 发送 in every mode").toBe("true");
    tapInput();
    expect(input().hasAttribute("data-lifted")).toBe(false);
    act(() => input().focus());
    expect(composerKeyboardState().session).toBe(false);
    // The shell sizes its web view: the root alone shrinks first (innerHeight follows later).
    await root(538);
    expect(app().hasAttribute("data-keyboard")).toBe(true);
    expect(app().getAttribute("style") ?? "").toBe("");
    // The visual viewport too, even panned: no frame, nothing scrolled back.
    await keyboard(336, 120);
    expect(app().getAttribute("style") ?? "").toBe("");
    expect(app().hasAttribute("data-frame")).toBe(false);
    expect(window.scrollTo).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(2000));
    expect(composerKeyboardState().fallback).toBe(false);
    // Dismissed: the field blurred while the web view is still short — still no room for the home indicator; then the root grows back.
    act(() => screen.getByRole("button", { name: "表情" }).focus());
    await flush();
    expect(app().hasAttribute("data-keyboard")).toBe(true);
    await keyboard(0);
    // Growing back through 800 (within a keyboard's height of the closed 874): still the dismissal, no padding yet.
    await root(800);
    expect(app().hasAttribute("data-keyboard"), "the padding returns only at the pre-keyboard baseline").toBe(true);
    await root(874);
    expect(app().hasAttribute("data-keyboard")).toBe(false);
    expect(app().getAttribute("style") ?? "").toBe("");
  });

  it("a root that stops short of the baseline after a dismissal (the shell's layout changed meanwhile): the padding back after PLAIN_SETTLE_MS", async () => {
    await openGroup();
    act(() => input().focus());
    await root(538);
    act(() => screen.getByRole("button", { name: "表情" }).focus());
    await root(800);
    // (The focus change's frame.)
    act(() => vi.advanceTimersByTime(20));
    expect(app().hasAttribute("data-keyboard")).toBe(true);
    act(() => vi.advanceTimersByTime(PLAIN_SETTLE_MS - 100));
    expect(app().hasAttribute("data-keyboard"), "not settled yet").toBe(true);
    act(() => vi.advanceTimersByTime(100));
    expect(app().hasAttribute("data-keyboard")).toBe(false);
  });
});

describe("our shell, its hello late (build 4) while the composer has the focus and the keyboard is up: old → plain at once, no jump", () => {
  let rootHeight = 874;
  let answer;
  beforeEach(() => {
    setup("");
    document.documentElement.setAttribute("data-shell", "");
    rootHeight = 874;
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => rootHeight });
    const env = { nav: { userAgent: UA.shell }, inShell: () => true, hello: () => new Promise((done) => (answer = done)), watchHello: () => () => {} };
    startKbdFlags("", memoryStorage(), env);
  });
  afterEach(() => {
    teardown();
    document.documentElement.removeAttribute("data-shell");
    delete document.documentElement.clientHeight;
  });

  it("the keyboard-closed height kept from the start: at the handoff the padding stays dropped, the old frame goes, the focus stays", async () => {
    await openGroup();
    expect(kbdMode()).toBe("old");
    act(() => input().focus());
    // The shell sizes its web view to the keyboard: the root and the visual viewport shrink (innerHeight follows later).
    rootHeight = 538;
    await keyboard(336);
    expect(app().hasAttribute("data-keyboard"), "old, before the handoff").toBe(true);
    await act(async () => answer({ bridge: 1, push: "granted", build: "4" }));
    await flush();
    expect(kbdMode()).toBe("plain");
    expect(document.activeElement, "the focus not moved").toBe(input());
    expect(app().hasAttribute("data-keyboard"), "no home-indicator padding shown at the handoff").toBe(true);
    expect(app().getAttribute("style") ?? "", "no frame in plain").toBe("");
  });
});

describe("old (jsdom's own UA, not iOS Safari): the keyboard's handling as before design 3", () => {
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

  it("a press on 发送 leaves the focus in the box, with something to send or nothing; with the focus elsewhere it is not held and opens no keyboard", async () => {
    await openGroup();
    const send = screen.getByRole("button", { name: "发送" });
    const held = (target) => {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      act(() => void target.dispatchEvent(down));
      return down.defaultPrevented;
    };
    expect(send.disabled, "a disabled button gets no mousedown to hold").toBe(false);
    expect(send.getAttribute("aria-disabled")).toBe("true");
    expect(held(send)).toBe(false);
    fireEvent.click(send);
    expect(document.activeElement).not.toBe(input());
    act(() => input().focus());
    expect(held(send)).toBe(true);
    fireEvent.change(input(), { target: { value: "你好", selectionStart: 2, selectionEnd: 2 } });
    expect(send.hasAttribute("aria-disabled")).toBe(false);
    expect(held(send)).toBe(true);
    // (What is meant to take the focus takes it; a press beside the buttons is the browser's own.)
    expect(held(screen.getByRole("button", { name: "表情" }))).toBe(false);
    expect(held(document.querySelector(".composer-hint") ?? document.querySelector(".composer-row"))).toBe(false);
  });

  it("发送 by keyboard: Enter or Space on the button sends once and puts the focus into the box; with nothing to send only the focus moves", async () => {
    const { api } = await openGroup();
    const send = screen.getByRole("button", { name: "发送" });
    for (const [n, key] of ["Enter", " "].entries()) {
      fireEvent.change(input(), { target: { value: "你好", selectionStart: 2, selectionEnd: 2 } });
      act(() => send.focus());
      expect(fireEvent.keyDown(send, { key }), "the browser's own click does not come on top").toBe(false);
      expect(api.sendMessage).toHaveBeenCalledTimes(n + 1);
      expect(document.activeElement).toBe(input());
      act(() => send.focus());
      fireEvent.keyDown(send, { key });
      expect(api.sendMessage).toHaveBeenCalledTimes(n + 1);
      expect(document.activeElement).toBe(input());
    }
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

describe("design3 (?kbd=3): design 3", () => {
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
