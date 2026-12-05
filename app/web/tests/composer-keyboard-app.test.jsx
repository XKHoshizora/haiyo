// @vitest-environment jsdom
// The composer's keyboard handling in the whole app with design 3 on (`?kbd=3`, ui/kbdFlags.js; the default, as before design 3: kbd-flags.test.jsx)
// (fix round 1 of fix-kbd3: fix-kbd3-review-codex.md #1 and #2), on a faked visualViewport with the iOS
// keyboard up (874 → 538): the opening tap settles the caret as the platform's own click would (a draft ending in `@…` opens the @ list, so Enter picks and
// never sends an unfinished mention as plain text); and every footer control — 发送, attaching, 表情, the @ list — works in Safari's event order (the press,
// the field blurred with relatedTarget null, then the click) with the shell's frame held until its click, so the control never moves under the finger.
import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { resetComposerKeyboard } from "../src/ui/composerKeyboard.js";
import { resetKbdFlags, startKbdFlags } from "../src/ui/kbdFlags.js";
import { ANN, D1, G1, ME, PRINCIPALS, direct, emptySocial, fakeTimers, fakeTransport, group, syncOf } from "./fixtures.js";
import { memoryStorage } from "./kbd-helpers.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
let vv;
const listeners = {};

beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
  history.replaceState(null, "", "/");
  // Design 3 is dark: these run with the device's flag on (`?kbd=3`).
  startKbdFlags("?kbd=3", memoryStorage());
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
  // Animation frames on the fake clock (a frame is 16ms of it).
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((fn) => setTimeout(() => fn(Date.now()), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => clearTimeout(id));
});
afterEach(() => {
  cleanup();
  delete window.visualViewport;
  resetComposerKeyboard();
  resetKbdFlags();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  });
const frame = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
const keyboardUp = async () => {
  vv.height = 538;
  listeners.resize?.forEach((fn) => fn());
  await frame();
};

async function openGroup() {
  const sync = () => syncOf([direct(D1, ANN, { lastSeq: 0, readSeq: 0 }), group(G1, { lastSeq: 0, readSeq: 0 })], [], PRINCIPALS);
  const transport = fakeTransport({ sync, social: emptySocial });
  const api = {
    sendMessage: vi.fn(() => new Promise(() => {})),
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
  };
  let n = 0;
  const layer = createDataLayer({ transport, api, timers: fakeTimers(), now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  // jsdom lays nothing out: the box at the foot of the window.
  input().getBoundingClientRect = () => ({ top: 790, bottom: 854, height: 64, left: 22, right: 380, width: 358, x: 22, y: 790 });
  return { api };
}
const input = () => screen.getByLabelText("消息内容");
/** The @ list's options (read from the DOM: the role query also weighs styles jsdom does not compute here). */
const options = () => [...document.querySelectorAll(".mention-picker [role=option]")];
const shellHeight = () => document.querySelector(".app").style.height;
const edit = (value, caret = value.length) => fireEvent.change(input(), { target: { value, selectionStart: caret, selectionEnd: caret } });

/** One touch event on `target`, its finger 0. */
function touch(type, target) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const finger = { identifier: 0, clientX: 200, clientY: 820, target };
  Object.defineProperty(e, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : [finger] });
  Object.defineProperty(e, "changedTouches", { value: [finger] });
  act(() => void target.dispatchEvent(e));
}
/** Safari's order for a tap on a footer button while the field has the focus: touchstart, touchend, the field blurred (relatedTarget null), then mousedown/up and click. */
function safariPress(button, { blurs = true } = {}) {
  touch("touchstart", button);
  touch("touchend", button);
  if (blurs) act(() => input().blur());
  const heldAtBlur = shellHeight();
  fireEvent.mouseDown(button);
  fireEvent.mouseUp(button);
  fireEvent.click(button);
  return heldAtBlur;
}

describe("#1 the opening tap settles the caret as the platform's click would", () => {
  it("a draft ending in an unfinished @ — left for the chat's search and tapped back into — shows the @ list, and Enter picks instead of sending plain text", async () => {
    const { api } = await openGroup();
    act(() => input().focus());
    edit("@阿");
    expect(options().length).toBeGreaterThan(0);
    // The person taps the chat's search (a pointerdown outside closes the list), then taps back into the draft.
    const search = screen.getByRole("button", { name: "搜索本会话" });
    fireEvent.pointerDown(search);
    act(() => search.focus());
    expect(options()).toHaveLength(0);
    touch("touchstart", input());
    act(() => vi.advanceTimersByTime(60));
    touch("touchend", input());
    expect(document.activeElement).toBe(input());
    expect(input().selectionStart).toBe(2);
    expect(options().length, "the @ list is open again").toBeGreaterThan(0);
    fireEvent.keyDown(input(), { key: "Enter" });
    await flush();
    expect(api.sendMessage, "Enter picked the member; nothing was sent").not.toHaveBeenCalled();
    expect(input().value).toBe("@阿波 ");
  });
});

describe("#2 every footer control works with the keyboard up in Safari's event order; the frame holds until its click", () => {
  it("发送: blurred to nothing before the click, the button has not moved at the click, and the message is sent; then the frame follows the focus", async () => {
    const { api } = await openGroup();
    act(() => input().focus());
    await keyboardUp();
    expect(shellHeight()).toBe("538px");
    edit("你好");
    let atSend = null;
    api.sendMessage.mockImplementation(() => {
      atSend = shellHeight();
      return new Promise(() => {});
    });
    const held = safariPress(screen.getByRole("button", { name: "发送" }));
    expect(held, "after the blur, before the click").toBe("538px");
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(atSend).toBe("538px");
    // The click is over and the focus is on nothing in the footer: the frame follows the keyboard down, and goes when it is gone.
    expect(shellHeight()).toBe("538px");
    vv.height = window.innerHeight;
    listeners.resize?.forEach((fn) => fn());
    await frame();
    expect(shellHeight()).toBe("");
  });

  it("发送图片或视频: the picker is asked for at the click, the frame still held", async () => {
    await openGroup();
    act(() => input().focus());
    await keyboardUp();
    let atPick = null;
    vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(() => {
      atPick = shellHeight();
    });
    const held = safariPress(screen.getByRole("button", { name: "发送图片或视频" }));
    expect(held).toBe("538px");
    expect(atPick).toBe("538px");
  });

  it("表情: the picker opens at the click with the frame held; an emoji pressed in it is inserted and the field has the focus again, framed", async () => {
    await openGroup();
    act(() => input().focus());
    await keyboardUp();
    const held = safariPress(screen.getByRole("button", { name: "表情" }));
    expect(held).toBe("538px");
    expect(screen.getByRole("dialog", { name: "选择表情" })).toBeTruthy();
    const emoji = screen.getByRole("button", { name: "插入表情 😀" });
    safariPress(emoji, { blurs: false });
    await flush();
    await frame();
    expect(input().value).toContain("😀");
    expect(document.activeElement).toBe(input());
    await frame();
    expect(shellHeight()).toBe("538px");
  });

  it("follow-up 1: 发送 with an empty composer is unavailable but still receives the press — its mousedown is held so the field keeps the focus (Safari would blur it and close the keyboard); a screen reader hears it unavailable; nothing is sent", async () => {
    const { api } = await openGroup();
    act(() => input().focus());
    await keyboardUp();
    const send = screen.getByRole("button", { name: "发送" });
    // Unavailable, as a screen reader hears it (aria-disabled), and still an element that gets its events (not the `disabled` attribute).
    expect(send.getAttribute("aria-disabled")).toBe("true");
    expect(send.disabled).toBe(false);
    touch("touchstart", send);
    touch("touchend", send);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => void send.dispatchEvent(down));
    expect(down.defaultPrevented, "the press does not take the focus from the field").toBe(true);
    fireEvent.mouseUp(send);
    fireEvent.click(send);
    await flush();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input());
    expect(shellHeight()).toBe("538px");
  });

  it("follow-up 1: every footer control keeps the field's focus on its press (发送 enabled, @, 取消回复…), except those meant to take it: 表情 and the two pickers behave as before", async () => {
    await openGroup();
    act(() => input().focus());
    await keyboardUp();
    edit("你好");
    const pressed = (name) => {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      act(() => void screen.getByRole("button", { name }).dispatchEvent(down));
      return down.defaultPrevented;
    };
    expect(pressed("发送")).toBe(true);
    expect(pressed("@ 会话成员")).toBe(true);
    expect(pressed("表情")).toBe(false);
    expect(pressed("发送图片或视频")).toBe(false);
    expect(pressed("发送文件")).toBe(false);
    // With the field not focused nothing is held (a desktop click on 发送 after typing elsewhere behaves as ever).
    act(() => input().blur());
    expect(pressed("发送")).toBe(false);
  });

  it("the @ list: an option pressed (its mousedown keeps the focus) inserts the tag; the frame never moves", async () => {
    await openGroup();
    act(() => input().focus());
    await keyboardUp();
    edit("@");
    const option = options().find((o) => o.querySelector("strong").textContent === "阿波");
    touch("touchstart", option);
    touch("touchend", option);
    expect(shellHeight()).toBe("538px");
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    await flush();
    expect(input().value).toBe("@阿波 ");
    await frame();
    expect(shellHeight()).toBe("538px");
  });
});
