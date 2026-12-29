// @vitest-environment jsdom
// The menu of a message bubble: long-press on touch, right-click and the context-menu key on desktop, the one reusable
// BubbleMenu; and what its actions do in a conversation (回复, 复制, 保存图片, 下载).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { BubbleMenu, HOLD_MS, SLOP, placeMenu, useBubbleMenu } from "../src/ui/BubbleMenu.jsx";
import { plainText } from "../src/pages/messageActions.js";
import { ANN, BO, D1, G1, ME_ID, direct, group, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp } from "./harness.jsx";
import { readFileSync } from "node:fs";
import { parseCss, read, rulesFor } from "./css-rules.js";
import { album, albumFileId, storedPdf, storedPng } from "./albums.js";
import * as bridge from "../src/shell/bridge.js";
import { installShell } from "./shell-fake.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.matchMedia;
});

describe("placeMenu", () => {
  const bounds = { left: 0, top: 60, right: 400, bottom: 700 };
  const size = { w: 160, h: 100 };
  const at = (left, top, right = left + 100, bottom = top + 40) => ({ left, top, right, bottom });

  it("is below the bubble when there is room", () => {
    expect(placeMenu({ anchor: at(20, 200), size, bounds })).toEqual({ left: 20, top: 246, flipped: false });
  });

  it("flips above when the room below is too small and above is enough", () => {
    const place = placeMenu({ anchor: at(20, 640), size, bounds });
    expect(place.flipped).toBe(true);
    expect(place.top).toBe(640 - 6 - 100);
  });

  it("never leaves the bounds sideways", () => {
    expect(placeMenu({ anchor: at(380, 200), size, bounds }).left).toBe(400 - 8 - 160);
    expect(placeMenu({ anchor: at(-30, 200), size, bounds }).left).toBe(8);
  });

  it("a bubble as tall as the list: the menu stays inside the list, clear of the composer under it and the header over it", () => {
    const place = placeMenu({ anchor: at(20, 60, 300, 700), size, bounds });
    expect(place.top).toBeGreaterThanOrEqual(60 + 8);
    expect(place.top + size.h).toBeLessThanOrEqual(700 - 8);
  });

  it("a point (a right-click) is an anchor of no size", () => {
    expect(placeMenu({ anchor: { left: 50, top: 300, right: 50, bottom: 300 }, size, bounds })).toEqual({ left: 50, top: 306, flipped: false });
  });
});

// A bubble of the kind MessageItem draws, with the hook on its container.
const calls = [];
function Item({ actions = [{ id: "reply", label: "回复", run: () => calls.push("reply") }, { id: "copy", label: "复制", run: () => calls.push("copy") }], extra = null }) {
  const menu = useBubbleMenu(() => actions);
  return (
    <>
      <ol data-testid="message-list">
        <li className="msg" {...menu.bind}>
          <div className="msg-main">
            <div className="bubble">
              你好 <a href="https://example.test/x">链接</a>
            </div>
            <button type="button" className="msg-action">回复按钮</button>
            {extra}
          </div>
        </li>
      </ol>
      {menu.element}
    </>
  );
}
const bubble = () => document.querySelector(".bubble");
const touch = (el, type, x = 100, y = 100) => fireEvent[type](el, { pointerId: 1, pointerType: "touch", clientX: x, clientY: y, isPrimary: true });
const menu = () => screen.queryByRole("menu");

describe("long-press on touch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
  });

  it("opens the menu after the hold, not before", () => {
    render(<Item />);
    touch(bubble(), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS - 1));
    expect(menu()).toBeNull();
    act(() => vi.advanceTimersByTime(1));
    expect(menu()).not.toBeNull();
    expect(within(menu()).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制"]);
  });

  it("a finger that moves more than the slop, lifts, or is taken by a scroll (pointercancel) cancels it", () => {
    render(<Item />);
    touch(bubble(), "pointerDown");
    touch(bubble(), "pointerMove", 100 + SLOP + 1, 100);
    act(() => vi.advanceTimersByTime(HOLD_MS + 50));
    expect(menu()).toBeNull();
    touch(bubble(), "pointerDown");
    touch(bubble(), "pointerMove", 100 + SLOP - 1, 100); // a small tremble does not
    touch(bubble(), "pointerUp");
    act(() => vi.advanceTimersByTime(HOLD_MS + 50));
    expect(menu()).toBeNull();
    touch(bubble(), "pointerDown");
    touch(bubble(), "pointerCancel");
    act(() => vi.advanceTimersByTime(HOLD_MS + 50));
    expect(menu()).toBeNull();
  });

  it("a mouse press does not hold (the mouse has the right button)", () => {
    render(<Item />);
    fireEvent.pointerDown(bubble(), { pointerId: 1, pointerType: "mouse", clientX: 1, clientY: 1 });
    act(() => vi.advanceTimersByTime(HOLD_MS + 50));
    expect(menu()).toBeNull();
  });

  it("only a bubble holds: a press on the foot does nothing", () => {
    render(<Item />);
    touch(document.querySelector(".msg-action"), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS + 50));
    expect(menu()).toBeNull();
  });

  it("the click that follows the release is swallowed (it would open the viewer or a mention card)", () => {
    const opened = vi.fn();
    render(<Item extra={<button type="button" className="attachment-image" onClick={opened}>图</button>} />);
    const picture = document.querySelector(".attachment-image");
    touch(picture, "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS + 3000)); // (a long hold: the release is long after the menu opened)
    touch(picture, "pointerUp");
    fireEvent.click(picture);
    expect(opened).not.toHaveBeenCalled();
    // The next tap (a press of its own) works as ever.
    touch(picture, "pointerDown");
    touch(picture, "pointerUp");
    fireEvent.click(picture);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("only that one click, and never one that no pointer made (Enter, a screen reader)", () => {
    const opened = vi.fn();
    render(<Item extra={<button type="button" className="attachment-image" onClick={opened}>图</button>} />);
    const picture = document.querySelector(".attachment-image");
    const clicked = (pointerType) => act(() => void picture.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType })));
    const hold = () => {
      touch(picture, "pointerDown");
      act(() => vi.advanceTimersByTime(HOLD_MS));
    };
    hold();
    clicked("");
    expect(opened).toHaveBeenCalledTimes(1);
    touch(picture, "pointerUp");
    clicked("touch");
    expect(opened).toHaveBeenCalledTimes(1);
    clicked("touch");
    expect(opened).toHaveBeenCalledTimes(2);
    // Closed before the finger is lifted (Esc on a keyboard beside it): its release is still no tap.
    hold();
    fireEvent.keyDown(menu(), { key: "Escape" });
    touch(picture, "pointerUp");
    clicked("touch");
    expect(opened).toHaveBeenCalledTimes(2);
  });

  it("the release over the menu itself, where a tall one lies under the finger, takes no item: the next tap on it does", () => {
    render(<Item />);
    const clicked = (el, pointerType) => act(() => void el.dispatchEvent(new PointerEvent("click", { bubbles: true, cancelable: true, pointerType })));
    const item = () => screen.getByRole("menuitem", { name: "复制" });
    const hold = () => {
      touch(bubble(), "pointerDown");
      act(() => vi.advanceTimersByTime(HOLD_MS));
    };
    hold();
    touch(bubble(), "pointerUp");
    clicked(item(), "touch");
    expect([calls, menu() !== null]).toEqual([[], true]);
    touch(item(), "pointerDown");
    touch(item(), "pointerUp");
    clicked(item(), "touch");
    expect([calls, menu()]).toEqual([["copy"], null]);
    // One that no pointer made (Enter, a screen reader) takes it at once.
    hold();
    clicked(item(), "");
    expect(calls).toEqual(["copy", "copy"]);
  });

  it("an item runs its action and closes the menu; a tap elsewhere, a scroll and Esc close it", () => {
    render(<Item />);
    touch(bubble(), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    expect(calls).toEqual(["copy"]);
    expect(menu()).toBeNull();
    touch(bubble(), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.pointerDown(document.body, { pointerId: 2, pointerType: "touch" });
    expect(menu()).toBeNull();
    touch(bubble(), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    // The list's own scroll (a reply streaming in, a picture growing) leaves it; the person's (a finger, the wheel) closes it.
    fireEvent.scroll(document.querySelector("[data-testid=message-list]"));
    expect(menu()).not.toBeNull();
    fireEvent.touchMove(document.body);
    expect(menu()).toBeNull();
    touch(bubble(), "pointerDown");
    act(() => vi.advanceTimersByTime(HOLD_MS));
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(menu()).toBeNull();
  });
});

describe("right-click and the keyboard", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("a right-click on a bubble opens the menu at the pointer and keeps the browser's own menu away", () => {
    render(<Item />);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 90 });
    act(() => void bubble().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("a right-click with text selected is left to the browser", () => {
    render(<Item />);
    vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "你好" });
    const selected = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(selected));
    expect(selected.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });

  it("the order WebKit produces — the press, then the word under the pointer is selected, then contextmenu — opens our menu: what counts is the selection the person had BEFORE the press", () => {
    render(<Item />);
    const select = () => {
      const range = document.createRange();
      range.selectNodeContents(bubble());
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
    };
    window.getSelection().removeAllRanges();
    fireEvent.pointerDown(bubble(), { pointerId: 1, pointerType: "mouse", button: 2, clientX: 120, clientY: 90 });
    select(); // (the browser's own, before it fires contextmenu)
    expect(window.getSelection().toString()).not.toBe("");
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 90 });
    act(() => void bubble().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("the record of a press is spent where the gesture ends — by its click, by the contextmenu it brought — not by a clock: a context-menu with no press of its own is judged by the live selection", () => {
    render(<Item />);
    const range = () => {
      const r = document.createRange();
      r.selectNodeContents(bubble());
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(r);
    };
    window.getSelection().removeAllRanges();
    fireEvent.pointerDown(bubble(), { pointerId: 1, pointerType: "mouse", button: 0 });
    fireEvent.click(bubble()); // (the press is complete: its record is spent)
    range();
    const synthetic = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(synthetic));
    expect(synthetic.defaultPrevented).toBe(false); // (the live selection: the browser's menu)
    expect(menu()).toBeNull();
    // The contextmenu spends its press's record too: the next one with no press of its own is judged live.
    window.getSelection().removeAllRanges();
    fireEvent.pointerDown(bubble(), { pointerId: 2, pointerType: "mouse", button: 2 });
    const first = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(first));
    expect(first.defaultPrevented).toBe(true);
    fireEvent.keyDown(menu(), { key: "Escape" });
    range();
    const second = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(second));
    expect(second.defaultPrevented).toBe(false);
  });

  it("a selection the person made before the press, and presses on, keeps the browser's menu (copy); a selection somewhere else does not", () => {
    render(<Item extra={<p className="elsewhere">别处的字</p>} />);
    const range = document.createRange();
    range.selectNodeContents(bubble());
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    fireEvent.pointerDown(bubble(), { pointerId: 1, pointerType: "mouse", button: 2, clientX: 120, clientY: 90 });
    const selected = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(selected));
    expect(selected.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
    // Words selected away from the bubble that is pressed are not what the menu would copy: ours opens.
    const away = document.createRange();
    away.selectNodeContents(document.querySelector(".elsewhere"));
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(away);
    fireEvent.pointerDown(bubble(), { pointerId: 2, pointerType: "mouse", button: 2, clientX: 120, clientY: 90 });
    const other = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(other));
    expect(other.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
  });

  it("Shift+F10 and the context-menu key on a control of the message open it; the first item has the focus", () => {
    render(<Item />);
    const control = document.querySelector(".msg-action");
    control.focus();
    fireEvent.keyDown(control, { key: "F10", shiftKey: true });
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("menuitem", { name: "回复" }));
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(control); // back where it came from
    fireEvent.keyDown(control, { key: "ContextMenu" });
    expect(menu()).not.toBeNull();
  });

  it("arrows move between the items (and wrap), Home and End jump, Enter takes the one with the focus, Tab leaves", () => {
    render(<Item />);
    const control = document.querySelector(".msg-action");
    control.focus();
    fireEvent.keyDown(control, { key: "F10", shiftKey: true });
    const [first, second] = screen.getAllByRole("menuitem");
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "ArrowUp" });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: "Home" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(second);
    fireEvent.click(second); // (Enter on a button is a click)
    expect(calls).toEqual(["copy"]);
    expect(menu()).toBeNull();
    control.focus();
    fireEvent.keyDown(control, { key: "F10", shiftKey: true });
    fireEvent.keyDown(screen.getAllByRole("menuitem")[0], { key: "Tab" });
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(control); // (the focus is not dropped on the page)
  });

  it("the menu is a role=menu with a name, its items menuitems", () => {
    render(<Item />);
    act(() => void bubble().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    expect(menu().getAttribute("aria-label")).toBe("消息操作");
    for (const item of screen.getAllByRole("menuitem")) expect(item.tagName).toBe("BUTTON");
  });

  it("one menu at a time: opening on another message closes the first", () => {
    render(
      <>
        <Item />
        <Item actions={[{ id: "x", label: "另一个", run() {} }]} />
      </>,
    );
    const [one, two] = document.querySelectorAll(".bubble");
    act(() => void one.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    act(() => void two.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(screen.getByRole("menuitem", { name: "另一个" })).toBeTruthy();
  });

  it("a message with no action gets no menu and its right-click is the browser's", () => {
    render(<Item actions={[]} />);
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void bubble().dispatchEvent(event));
    expect(menu()).toBeNull();
    expect(event.defaultPrevented).toBe(false);
  });
});

describe("BubbleMenu as a component", () => {
  it("takes the actions it is given (more can be added): label, icon, run, and a disabled one", () => {
    const run = vi.fn();
    render(<BubbleMenu anchor={{ left: 10, top: 10, right: 10, bottom: 10 }} bounds={{ left: 0, top: 0, right: 400, bottom: 700 }} onClose={() => {}} actions={[{ id: "a", label: "甲", run }, { id: "b", label: "乙", disabled: true, run }]} />);
    fireEvent.click(screen.getByRole("menuitem", { name: "甲" }));
    expect(run).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menuitem", { name: "乙" }).disabled).toBe(true);
  });

  // (An album's menu on a phone: 回复 and ten 下载 {name} need more than the list's height at 360 px, and a name can be long.)
  const PHONE_LIST = { left: 0, top: 56, right: 360, bottom: 560 };
  const many = () => [{ id: "reply", label: "回复", run: vi.fn() }, ...Array.from({ length: 10 }, (_, i) => ({ id: `d${i}`, label: `下载 ${"很长的文件名".repeat(8)}${i}.pdf`, run: vi.fn() }))];

  it("is bounded to the message list's rectangle (less its margins): wider or taller, it scrolls inside", () => {
    render(<BubbleMenu anchor={{ left: 20, top: 300, right: 200, bottom: 340 }} bounds={PHONE_LIST} onClose={() => {}} actions={many()} />);
    const menu = screen.getByRole("menu");
    expect(menu.style.maxWidth).toBe(`${360 - 16}px`);
    expect(menu.style.maxHeight).toBe(`${560 - 56 - 16}px`);
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(11);
  });

  it("a finger scrolling inside it, or the wheel there, does not close it; outside it still does", () => {
    const onClose = vi.fn();
    render(<BubbleMenu anchor={{ left: 20, top: 300, right: 200, bottom: 340 }} bounds={PHONE_LIST} onClose={onClose} actions={many()} />);
    const inside = screen.getAllByRole("menuitem")[5];
    fireEvent.touchMove(inside);
    fireEvent.wheel(screen.getByRole("menu"));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.touchMove(document.body);
    expect(onClose).toHaveBeenCalledWith({ restore: false });
  });

  it("the stylesheet: it scrolls inside (contained), a long name wraps, and every item stays at least 44 px tall", () => {
    const rules = parseCss(read("src/styles.css"));
    const menu = rulesFor(rules, ".bubble-menu", null)[0].decl;
    expect(menu["overflow-y"]).toBe("auto");
    expect(menu["overscroll-behavior"]).toBe("contain");
    expect(menu["box-sizing"]).toBe("border-box");
    const label = rulesFor(rules, ".bubble-menu button span", null)[0].decl;
    expect(label["overflow-wrap"]).toBe("anywhere");
    expect(label["min-width"]).toBe("0");
    expect(rulesFor(rules, ".bubble-menu button", null)[0].decl["min-height"]).toBe("44px");
    expect(rulesFor(rules, ".bubble-menu button", null)[0].decl["flex-shrink"]).toBe("0");
  });
});

// ───────── in a conversation
const MENTIONED = "@阿波 你们好";
const sync = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 3, readSeq: 3 })],
    [
      wire(D1, 1, ANN, "早"),
      wire(G1, 1, ANN, MENTIONED, { mentions: [{ id: BO, start: 0, length: 3 }] }),
      wire(G1, 2, ME_ID, "我的话"),
      wire(G1, 3, ANN, "", { kind: "file", attachment: { id: "00000000-0000-4000-8000-00000000f001", name: "报告.pdf", size: 10, inline: false } }),
    ],
  );
const liOf = (text) => screen.getByText(text, { exact: false, selector: ".bubble" }).closest("li");

async function openGroup() {
  installBrowser();
  const app = await openApp({ sync });
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  return app;
}
const hold = async (el) => {
  fireEvent.pointerDown(el, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
  await act(async () => vi.advanceTimersByTimeAsync(HOLD_MS));
};

// (Intended change, migration 150: someone else's message ends its menu with 举报 — tests/content-report.test.jsx.)
describe("a message's menu in a conversation", () => {
  // 撤回 is in this menu alone, and a message may be nothing but a link.
  it("on a link in a message, held or right-clicked, it is this menu too, with 复制链接 in it; a tap still opens the link", async () => {
    installBrowser();
    const link = "https://example.org/books";
    const mine = wire(G1, 2, ME_ID, link, { createdAt: new Date().toISOString() });
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 2, readSeq: 2 })], [wire(G1, 1, ANN, "大家好"), mine]) });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const a = document.querySelector(".bubble a.said-link");
    const labels = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
    await hold(a);
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "复制链接", "撤回"]);
    // (The release of the hold opens nothing.)
    expect(fireEvent.click(a)).toBe(false);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制链接" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith(link);
    expect(document.querySelector(".toast").textContent).toBe("已复制");
    await act(async () => vi.advanceTimersByTimeAsync(1100));

    fireEvent.pointerDown(a, { pointerId: 2, pointerType: "mouse", button: 2 });
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => void a.dispatchEvent(event));
    expect([event.defaultPrevented, labels()]).toEqual([true, ["回复", "复制", "选择文字", "转发", "多选", "复制链接", "撤回"]]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    // Beside the link it is the message's menu as it was.
    await act(async () => vi.advanceTimersByTimeAsync(1100));
    await hold(a.closest(".bubble"));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "撤回"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.pointerDown(a, { pointerId: 3, pointerType: "touch", isPrimary: true });
    fireEvent.pointerUp(a, { pointerId: 3, pointerType: "touch", isPrimary: true });
    expect(fireEvent.click(a)).toBe(true);
  });

  it("long-press: 回复 puts the quote in the composer; 复制 copies the plain text, a mention as @name, no hidden words, and says so", async () => {
    await openGroup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const li = liOf("你们好");
    await hold(li.querySelector(".bubble"));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("@阿波 你们好");
    expect(document.querySelector(".toast").textContent).toBe("已复制");
    await hold(li.querySelector(".bubble"));
    fireEvent.click(screen.getByRole("menuitem", { name: "回复" }));
    await flush();
    expect(screen.getByText("回复 小安：@阿波 你们好", { exact: false })).toBeTruthy();
  });

  // (In the shell nothing on this page is pressed for it, so no press elsewhere closes the menu. A message is keyed by its number, which
  // every chat counts from 1: the rows of the chat that was open must not become the other chat's.)
  it("a tapped notification of another chat, where a message has the same number: the menu closes, and 撤回 there recalls that chat's message", async () => {
    installBrowser();
    const shell = installShell();
    await bridge.startShell();
    try {
      const mine = (conv, text) => wire(conv, 2, ME_ID, text, { createdAt: new Date().toISOString() });
      const recallMessage = vi.fn(() => new Promise(() => {}));
      await openApp({
        sync: () => syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 2 }), group(G1, { lastSeq: 2, readSeq: 2 })], [wire(D1, 1, ANN, "在吗"), mine(D1, "只给小安的话"), wire(G1, 1, ANN, "大家好"), mine(G1, "给大家的话")]),
        api: { recallMessage },
      });
      fireEvent.click(screen.getByText("小安", { selector: ".list-col .row-name" }));
      await flush();
      const row = liOf("只给小安的话");
      await hold(row.querySelector(".bubble"));
      expect(screen.getByRole("menuitem", { name: "撤回" })).toBeTruthy();

      act(() => shell.emit("open", { path: `/chat/${G1}` }));
      await flush();
      expect(liOf("给大家的话").dataset.msg).toBe(row.dataset.msg);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(row.isConnected).toBe(false);

      await hold(liOf("给大家的话").querySelector(".bubble"));
      fireEvent.click(screen.getByRole("menuitem", { name: "撤回" }));
      await flush();
      expect(recallMessage.mock.calls.map((call) => call.slice(0, 2))).toEqual([[G1, 2]]);
    } finally {
      bridge.stopShell();
      shell.remove();
    }
  });

  it("n5: the 回复 button names its shortcut and does not claim to open a menu", async () => {
    await openGroup();
    const button = liOf("你们好").querySelector(".msg-action");
    expect(button.getAttribute("aria-keyshortcuts")).toBe("Shift+F10");
    expect(button.hasAttribute("aria-haspopup")).toBe(false);
  });

  // (Intended change, several attachments in one message: a file can be replied to — design 2026-12-01 §7.1, §10. It was 下载 alone.)
  it("a file's menu is 回复, 选择文字 (its name) and 下载 (its link), no 复制", async () => {
    await openGroup();
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const card = document.querySelector(".file-card");
    await hold(card);
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "选择文字", "转发", "多选", "下载", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "下载" }));
    expect(click).toHaveBeenCalledTimes(1);
    await hold(card);
    fireEvent.click(screen.getByRole("menuitem", { name: "回复" }));
    await flush();
    expect(document.querySelector(".reply-chip").textContent).toBe("回复 小安：报告.pdf");
  });

  it("a press on a picture of an album opens its menu", async () => {
    installBrowser();
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [album(G1, 1, ANN, [storedPng(1), storedPng(2)])]) });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    await hold(document.querySelector(".album-cell"));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "转发", "多选", "下载 图1.png", "下载 图2.png", "举报"]);
  });

  it("an album of two and one of ten files in one list: each menu offers 回复, its own words and its own files' 下载, each under its name", async () => {
    installBrowser();
    const ten = Array.from({ length: 10 }, (_, i) => (i % 3 === 0 ? storedPdf(10 + i) : storedPng(10 + i)));
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 2, readSeq: 2 })], [album(G1, 1, ANN, [storedPng(1), storedPdf(2)], "两个"), album(G1, 2, BO, ten, "十个")]) });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    const saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      saved.push([this.getAttribute("href"), this.getAttribute("download")]);
    });
    const labels = () => within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
    await hold(document.querySelector("li[data-msg='m1'] .album-cell"));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", "下载 图1.png", "下载 文2.pdf", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "下载 文2.pdf" }));
    await hold(document.querySelector("li[data-msg='m2'] .album-files .file-card"));
    expect(labels()).toEqual(["回复", "复制", "选择文字", "转发", "多选", ...ten.map((f) => `下载 ${f.name}`), "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: `下载 ${ten[9].name}` }));
    expect(saved).toEqual([
      [`/api/attachments/${albumFileId(2)}`, "文2.pdf"],
      [`/api/attachments/${albumFileId(19)}`, ten[9].name],
    ]);
  });

  it("right-click on desktop opens the same menu; the hover 回复 button is still there", async () => {
    await openGroup();
    const li = liOf("我的话");
    expect(li.querySelector(".msg-action")).not.toBeNull();
    act(() => void li.querySelector(".bubble").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 30, clientY: 30 })));
    expect(screen.getByRole("menu")).toBeTruthy();
  });
});

describe("plainText", () => {
  const state = { people: { [BO]: { id: BO, name: "阿波改", displayName: "阿波改", handle: "bo" } }, agents: {} };
  it("a mention is @ and the name it shows now, a gone one keeps what was sent, markup stays text", () => {
    const msg = { kind: "text", text: "@阿波 和 @走了 <b>你们好</b>", mentions: [{ id: BO, start: 0, length: 3 }, { id: "gone", start: 6, length: 3 }] };
    expect(plainText({ people: state.people, agents: {}, ...{} }, msg)).toBe("@阿波改 和 @走了 <b>你们好</b>");
  });

  it("no mentions: the text as it is", () => {
    expect(plainText(state, { kind: "text", text: "早上好", mentions: [] })).toBe("早上好");
    expect(plainText(state, { kind: "text", text: "早上好" })).toBe("早上好");
  });
});

describe("a mention is drawn the same everywhere: bubble, quote, reply chip, chat list, copy", () => {
  const typed = "@bo 早"; // the handle as typed; the bubble shows the name chip
  const mentions = [{ id: BO, start: 0, length: 3 }];
  const quoteSync = () =>
    syncOf(
      [group(G1, { lastSeq: 2, readSeq: 2 })],
      [
        wire(G1, 1, ANN, typed, { mentions }),
        wire(G1, 2, ME_ID, "回它", { replyTo: { seq: 1, visible: true, senderId: ANN, text: typed, kind: "text", attachmentName: null, mentions } }),
      ],
    );

  it("the quote under a reply and the chat list line say @阿波, not @bo", async () => {
    installBrowser();
    await openApp({ sync: quoteSync });
    expect(document.querySelector(".list-col .row-preview").textContent).toBe("你：回它");
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    const quote = document.querySelector("li[data-msg] blockquote");
    expect(quote.textContent).toContain("@阿波 早");
    expect(quote.textContent).not.toContain("@bo");
  });

  it("the chat list line of a message that mentions says @阿波", async () => {
    installBrowser();
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, typed, { mentions })]) });
    expect(document.querySelector(".list-col .row-preview").textContent).toBe("小安：@阿波 早");
  });

  it("the reply chip over the composer and the copied text are the same form", async () => {
    installBrowser();
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, typed, { mentions })]) });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const bubble = document.querySelector("li[data-msg] .bubble");
    await hold(bubble);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
    await flush();
    expect(writeText).toHaveBeenCalledWith("@阿波 早");
    await hold(bubble);
    fireEvent.click(screen.getByRole("menuitem", { name: "回复" }));
    await flush();
    expect(document.querySelector(".reply-chip").textContent).toContain("@阿波 早");
  });
});

describe("plainText copies what is drawn", () => {
  const agentState = { people: {}, agents: { ag: { id: "ag", name: "小助手", displayName: "小助手", kind: "agent" } } };
  it("an Agent's text loses its marks and its bidi controls, as the bubble draws it", () => {
    const text = "ls ‮;txt.sh‏ -a﷐ ok";
    const copied = plainText(agentState, { kind: "text", from: "ag", text, mentions: [] });
    expect(copied).toBe("ls ;txt.sh -a ok");
    for (const char of ["‮", "‏", "﷐"]) expect(copied.includes(char)).toBe(false);
  });

  it("an Agent's text with a mention and no control: the mention is @name", () => {
    const state = { ...agentState, people: { [BO]: { id: BO, name: "阿波", displayName: "阿波" } } };
    expect(plainText(state, { kind: "text", from: "ag", text: "@阿波 好", mentions: [{ id: BO, start: 0, length: 3 }] })).toBe("@阿波 好");
  });
});

describe("a media bubble: a finger that rests anywhere on it opens the menu, one that moves is the player's", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    calls.length = 0;
  });

  it("a long press on the video or on the name line under it opens the menu; a scrub, and a tap on its controls, do not", () => {
    render(
      <Item
        extra={
          <figure className="attachment-media">
            <div className="media-frame">
              <video />
            </div>
            <p className="media-meta">
              <span className="media-name">clip.mp4</span>
            </p>
          </figure>
        }
      />,
    );
    const video = document.querySelector(".attachment-media video");
    const rest = () => act(() => void vi.advanceTimersByTime(HOLD_MS + 50));
    touch(video, "pointerDown");
    touch(video, "pointerMove", 100 + SLOP + 1);
    rest();
    touch(video, "pointerUp");
    expect(menu()).toBeNull();
    touch(video, "pointerDown");
    touch(video, "pointerUp");
    rest();
    expect(menu()).toBeNull();
    for (const part of [video, document.querySelector(".media-name")]) {
      touch(part, "pointerDown");
      rest();
      expect(menu()).not.toBeNull();
      // (Moved on after all — a slow start on the scrubber: the menu goes.)
      fireEvent.touchMove(part);
      expect(menu()).toBeNull();
      touch(part, "pointerUp");
    }
  });
});

describe("the stylesheet", () => {
  const css = readFileSync("src/styles.css", "utf8");
  it("on a touch screen the 回复 button is not drawn (the menu is the way) and a bubble, or a card standing in for one, has no callout or selection", () => {
    expect(css).toMatch(/@media \(pointer: coarse\) \{[\s\S]*?\.msg-action \{ position: absolute; width: 1px; height: 1px;[^}]*opacity: 0; \}/);
    expect(css).toMatch(/\.msg-action:focus-visible \{ position: static;[^}]*opacity: 1; \}/);
    expect(css).toMatch(/@media \(pointer: coarse\) \{[\s\S]*?\.bubble, \.attachment-image, \.attachment-media, \.file-card, \.table-preview, \.chart-preview, \.doc-preview, \.diagram-file, \.proposal-card, \.choice-card, \.errand-question, \.msg-picture-note, \.record-card \{ -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; \}/);
    expect(css).not.toMatch(/@media \(hover: none\) \{ \.msg-action/);
  });

  it("the menu has a z-index above the page and below the viewer", () => {
    expect(css).toMatch(/\.bubble-menu \{[^}]*z-index: 70;/);
  });
});
