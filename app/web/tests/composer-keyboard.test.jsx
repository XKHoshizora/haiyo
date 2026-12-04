// @vitest-environment jsdom
// The chat composer and the on-screen keyboard, design 3 (ui/composerKeyboard.js; fix-kbd3-design.md), on a faked visualViewport: the opening tap lifts the
// ONE textarea and focuses it natively at touchend; while the composer's area has the focus the shell keeps top 0 and only its height follows the visible
// part; a reveal scroll is undone once per occurrence and counted; the focus leaving the area gives the full height back at once. jsdom lays nothing out:
// the field's box is given (`boxOf`), its top at the shell's foot, moved up by the lift as a transform would move it.
import React, { useRef } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIFT_DEADLINE_MS, TAP_SLOP_PX, composerKeyboardState, resetComposerKeyboard, useComposerKeyboard, useShellFrame } from "../src/ui/composerKeyboard.js";

let vv;
const listeners = {};
const FIELD_HEIGHT = 64;
beforeEach(() => {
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
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 402 });
  // window.scrollTo pans the visual viewport back (what the platform does); jsdom has none.
  window.scrollTo = vi.fn(() => {
    vv.offsetTop = 0;
  });
});
afterEach(() => {
  cleanup();
  delete window.visualViewport;
  resetComposerKeyboard();
});
const frame = () => act(() => new Promise((done) => requestAnimationFrame(() => done())));
const fire = async (type) => {
  listeners[type]?.forEach((fn) => fn());
  await frame();
};
const keyboard = async (height, offsetTop = 0) => {
  vv.height = 874 - height;
  vv.offsetTop = offsetTop;
  await fire("resize");
};

function Chat() {
  const shell = useRef(null);
  const field = useRef(null);
  const area = useRef(null);
  useShellFrame(shell);
  useComposerKeyboard(field, area, { enabled: true, resetKey: "c1" });
  return (
    <div className="app" ref={shell}>
      <header className="chat-head">对话</header>
      <input aria-label="搜索" />
      <footer className="composer" ref={area}>
        <button type="button">表情</button>
        <div className="composer-field">
          <textarea ref={field} aria-label="消息内容" defaultValue="草稿" />
        </div>
      </footer>
      <button type="button">外面</button>
    </div>
  );
}
const shell = () => document.querySelector(".app");
const field = () => document.querySelector("textarea");
const lifted = () => field().hasAttribute("data-lifted");
const lift = () => -parseFloat(field().style.getPropertyValue("--composer-lift") || "0");
/** The field's box as a browser would give it: at the shell's foot, moved up by the lift's transform. */
function boxOf() {
  const shellHeight = parseFloat(shell().style.height) || window.innerHeight;
  const top = shellHeight - FIELD_HEIGHT - 10 - (lifted() ? lift() : 0);
  return { top, bottom: top + FIELD_HEIGHT, height: FIELD_HEIGHT, left: 22, right: 380, width: 358, x: 22, y: top };
}
const touch = (type, x = 200, y = 800, touches = 1) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const list = Array.from({ length: touches }, () => ({ clientX: x, clientY: y }));
  Object.defineProperty(e, "touches", { value: type === "touchend" || type === "touchcancel" ? [] : list });
  act(() => void field().dispatchEvent(e));
  return e;
};
const mount = () => {
  render(<Chat />);
  field().getBoundingClientRect = boxOf;
};

describe("the opening tap: one field, lifted on touchstart, focused natively on touchend", () => {
  it("touchstart lifts the textarea itself (a transform, a third of the visible height down) and makes it transparent; touchend focuses it, caret at the end", async () => {
    mount();
    const start = touch("touchstart");
    expect(start.defaultPrevented).toBe(false);
    expect(lifted()).toBe(true);
    expect(boxOf().top).toBeCloseTo(874 / 3, 0);
    expect(document.activeElement).not.toBe(field());
    const end = touch("touchend");
    expect(end.defaultPrevented, "no preventDefault: the platform's own tap goes on").toBe(false);
    expect(document.activeElement).toBe(field());
    expect(field().getAttribute("aria-label")).toBe("消息内容");
    expect([field().selectionStart, field().selectionEnd]).toEqual([2, 2]);
    expect(composerKeyboardState().session).toBe(true);
  });

  it("the keyboard's resize: the shell is the visible height at top 0, the padding dropped, and the lift goes once the field's own box is inside it", async () => {
    mount();
    touch("touchstart");
    touch("touchend");
    await frame();
    // No resize yet: the lift stays (the keyboard's geometry has not come).
    expect(lifted()).toBe(true);
    await keyboard(336);
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(lifted()).toBe(false);
    // The candidate bar: the height follows; still top 0.
    await keyboard(380);
    expect(shell().style.height).toBe("494px");
    expect(shell().style.top).toBe("0px");
  });

  it("a drag (more than the tap slop) or a cancelled touch drops the lift and focuses nothing", async () => {
    mount();
    touch("touchstart", 200, 800);
    touch("touchmove", 200, 800 - TAP_SLOP_PX - 1);
    expect(lifted()).toBe(false);
    touch("touchend");
    expect(document.activeElement).not.toBe(field());
    touch("touchstart");
    expect(lifted()).toBe(true);
    touch("touchmove", 200 + TAP_SLOP_PX - 2, 800);
    expect(lifted(), "within the slop it is still a tap").toBe(true);
    touch("touchcancel");
    expect(lifted()).toBe(false);
    touch("touchend");
    expect(document.activeElement).not.toBe(field());
  });

  it("a second finger drops it; a tap while focused is fully native (no lift)", async () => {
    mount();
    touch("touchstart");
    touch("touchstart", 200, 800, 2);
    expect(lifted()).toBe(false);
    touch("touchend");
    expect(document.activeElement).not.toBe(field());
    touch("touchstart");
    touch("touchend");
    await keyboard(336);
    expect(document.activeElement).toBe(field());
    field().setSelectionRange(0, 0);
    touch("touchstart");
    expect(lifted()).toBe(false);
    touch("touchend");
    expect(field().selectionStart, "the caret is left where the platform puts it").toBe(0);
  });

  it("the tap's own mouse events on the field's frame while lifted cannot take the focus away", () => {
    mount();
    touch("touchstart");
    touch("touchend");
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    document.querySelector(".composer-field").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("no resize ever comes (a hardware keyboard): a key typed with the box visible drops the lift at once; else the deadline does", async () => {
    mount();
    touch("touchstart");
    touch("touchend");
    await frame();
    expect(lifted()).toBe(true);
    act(() => void field().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })));
    expect(lifted()).toBe(false);
    act(() => field().blur());
    vi.useFakeTimers();
    try {
      touch("touchstart");
      touch("touchend");
      expect(lifted()).toBe(true);
      vi.advanceTimersByTime(LIFT_DEADLINE_MS - 1);
      expect(lifted()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(lifted()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("while the composer has the focus", () => {
  it("a reveal scroll (the page panned to the field) is scrolled back once per occurrence and counted; the top stays 0 throughout", async () => {
    mount();
    // Focus by code (Tab, VoiceOver, a sheet giving it back): no touch, no lift; the shell is still sized.
    act(() => field().focus());
    expect(lifted()).toBe(false);
    await keyboard(336, 336);
    // (The scroll event the scroll back itself causes: the occurrence is over.)
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(shell().getAttribute("data-reveal-resets")).toBe("1");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    // One occurrence, one scroll back: a pan that did not go is not chased.
    window.scrollTo.mockImplementation(() => {});
    vv.offsetTop = 200;
    await fire("scroll");
    vv.offsetTop = 120;
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledTimes(2);
    vv.offsetTop = 0;
    await fire("scroll");
    vv.offsetTop = 90;
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledTimes(3);
    expect(composerKeyboardState().resets).toBe(3);
    expect(shell().style.top).toBe("0px");
  });

  it("a pinch zoom's pan is the person's own: not scrolled back, nothing framed", async () => {
    mount();
    act(() => field().focus());
    Object.assign(vv, { scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 269 });
    await fire("resize");
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(shell().style.position).toBe("");
  });

  it("the focus on the composer's own buttons keeps it sized; leaving the area gives the full height and the padding back at once", async () => {
    mount();
    touch("touchstart");
    touch("touchend");
    await keyboard(336);
    act(() => document.querySelector(".composer button").focus());
    await frame();
    expect(shell().style.height).toBe("538px");
    act(() => field().focus());
    expect(lifted(), "a focus given back is never lifted").toBe(false);
    act(() => document.querySelector("button:not(.composer button)").focus());
    // At once: no frame waited for.
    expect(shell().style.height).toBe("");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    expect(composerKeyboardState().session).toBe(false);
    // Later resizes apply again (the keyboard going).
    await keyboard(0);
    expect(shell().getAttribute("style") ?? "").toBe("");
  });

  it("another field (a search box) keeps today's frame: it follows offsetTop", async () => {
    mount();
    act(() => document.querySelector("input").focus());
    await keyboard(336, 120);
    expect(shell().style.top).toBe("120px");
    expect(window.scrollTo).not.toHaveBeenCalled();
  });
});

describe("where the layout itself resizes (a web view sized to the keyboard, Android resizes-content, a desktop)", () => {
  it("no frame by arithmetic, the padding by 'the layout shrank since the focus'; after such a cycle the lift is skipped, after an iOS-like one it is back", async () => {
    mount();
    touch("touchstart");
    expect(lifted(), "unknown counts as lift").toBe(true);
    touch("touchend");
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 538 });
    vv.height = 538;
    await fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(lifted()).toBe(false);
    act(() => document.querySelector("button:not(.composer button)").focus());
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 874 });
    vv.height = 874;
    await fire("resize");
    expect(composerKeyboardState().lastCycle).toBe("layout");
    touch("touchstart");
    expect(lifted()).toBe(false);
    touch("touchend");
    // (No lift: the platform focuses the field on its own tap; here by code.)
    act(() => field().focus());
    await keyboard(336);
    act(() => document.querySelector("button:not(.composer button)").focus());
    expect(composerKeyboardState().lastCycle).toBe("visual");
    touch("touchstart");
    expect(lifted()).toBe(true);
  });

  it("a desktop: nothing is written at all", async () => {
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 860 });
    Object.assign(vv, { width: 1280, height: 860 });
    mount();
    act(() => field().focus());
    await frame();
    expect(shell().getAttribute("style") ?? "").toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    act(() => field().blur());
    expect(composerKeyboardState().lastCycle).toBeNull();
  });
});
