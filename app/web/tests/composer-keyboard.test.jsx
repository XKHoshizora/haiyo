// @vitest-environment jsdom
// The chat composer and the on-screen keyboard, design 3 (ui/composerKeyboard.js; fix-kbd3-design.md, fix round 1: fix-kbd3-review-codex.md), on a faked
// visualViewport: a confirmed short opening tap lifts the ONE textarea and focuses it natively at touchend; while the composer's area has the focus the shell
// keeps top 0 and only its height follows the visible part; a reveal scroll is undone once per occurrence and counted; the focus leaving the area gives the
// full height back at once (a press inside the footer is followed to its click first). jsdom lays nothing out: the field's box is given (`boxOf`), its top at
// the shell's foot, moved up by the lift as a transform would move it.
import { installViewport } from "./viewport.js";
import React, { useRef, useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { LIFT_DEADLINE_MS, LIFT_FALLBACK_MS, TAP_MAX_MS, TAP_SLOP_PX, composerKeyboardState, resetComposerKeyboard, useComposerKeyboard, useShellFrame, CLOSING_MAX_MS, PAN_SETTLE_MS, PUT_BACKS_PER_HEIGHT } from "../src/ui/composerKeyboard.js";
import { NO_LIFT, liftLeft } from "./kbd-helpers.js";

let vv;
const listeners = {};
const FIELD_HEIGHT = 64;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  resetComposerKeyboard();
  vv = installViewport(listeners);
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 402 });
  // window.scrollTo pans the visual viewport back (what the platform does, its scroll event included); jsdom has none.
  window.scrollTo = vi.fn(() => {
    vv.offsetTop = 0;
    listeners.scroll?.forEach((fn) => fn());
  });
});
afterEach(() => {
  cleanup();
  delete window.visualViewport;
  resetComposerKeyboard();
  vi.useRealTimers();
});
const frame = () => act(() => new Promise((done) => requestAnimationFrame(() => done())));
const fire = async (type) => {
  listeners[type]?.forEach((fn) => fn());
  await frame();
};
const keyboard = async (height, offsetTop = 0) => {
  vv.height = window.innerHeight - height;
  vv.offsetTop = offsetTop;
  await fire("resize");
};
const setLayout = (height, width = window.innerWidth) => {
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
};

function Chat({ resetKey = "c1", reply = false, onRemove = () => {} }) {
  const shell = useRef(null);
  const field = useRef(null);
  const area = useRef(null);
  const [opened, setOpened] = useState(0);
  useShellFrame(shell);
  useComposerKeyboard(field, area, { enabled: true, resetKey, onOpen: () => setOpened((n) => n + 1) });
  return (
    <div className="app" ref={shell} data-opened={opened}>
      <header className="chat-head">对话</header>
      <input aria-label="搜索" />
      <footer className="composer" ref={area}>
        {reply && (
          <button type="button" className="cancel-reply" onClick={onRemove}>
            取消回复
          </button>
        )}
        <button type="button" className="emoji">
          表情
        </button>
        <div className="composer-field">
          <textarea ref={field} aria-label="消息内容" defaultValue="草稿内容一二三四五六七" />
        </div>
      </footer>
      <button type="button" className="outside">
        外面
      </button>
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
  const shellTop = parseFloat(shell().style.top) || 0;
  const top = shellTop + shellHeight - FIELD_HEIGHT - 10 - (lifted() ? lift() : 0);
  return { top, bottom: top + FIELD_HEIGHT, height: FIELD_HEIGHT, left: 22, right: 380, width: 358, x: 22, y: top };
}
/** A touch event on `target` (the field by default); `id` the finger, `others` the other fingers still down. */
const touch = (type, { x = 200, y = 800, id = 0, others = [], target = field() } = {}) => {
  const e = new Event(type, { bubbles: true, cancelable: true });
  const mine = { identifier: id, clientX: x, clientY: y, target };
  const ending = type === "touchend" || type === "touchcancel";
  Object.defineProperty(e, "touches", { value: ending ? others : [...others, mine] });
  Object.defineProperty(e, "changedTouches", { value: [mine] });
  act(() => void target.dispatchEvent(e));
  return e;
};
/** A short tap on the field (or `target`): touchstart, a moment, touchend. */
const tap = (opts = {}) => {
  touch("touchstart", opts);
  vi.advanceTimersByTime(opts.hold ?? 80);
  return touch("touchend", opts);
};
const mount = (props = {}) => {
  const out = render(<Chat {...props} />);
  field().getBoundingClientRect = boxOf;
  return out;
};
const outside = () => document.querySelector(".outside");

describe("the opening tap: one field, lifted and focused natively at the end of a confirmed short tap", () => {
  it("touchstart alone lifts nothing; touchend of a short tap lifts the textarea itself (a third of the visible height down) and focuses it, caret at the end", async () => {
    mount();
    const start = touch("touchstart");
    expect(start.defaultPrevented).toBe(false);
    expect(lifted(), "nothing moves while the finger is down").toBe(false);
    vi.advanceTimersByTime(80);
    const end = touch("touchend");
    expect(end.defaultPrevented, "no preventDefault: the platform's own tap goes on").toBe(false);
    expect(lifted()).toBe(true);
    expect(boxOf().top).toBeCloseTo(874 / 3, 0);
    expect(document.activeElement).toBe(field());
    expect(field().getAttribute("aria-label")).toBe("消息内容");
    expect(field().selectionStart).toBe(field().value.length);
    expect(composerKeyboardState().session).toBe(true);
    expect(shell().getAttribute("data-opened"), "the composer is told (it settles the caret: the @ list)").toBe("1");
  });

  it("the keyboard's resize: the shell is the visible height at top 0, the padding dropped, and the lift goes once the field's own box is inside it", async () => {
    mount();
    tap();
    await frame();
    expect(lifted(), "no resize yet").toBe(true);
    await keyboard(336);
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(lifted()).toBe(false);
    await keyboard(380);
    expect(shell().style.height).toBe("494px");
    expect(shell().style.top).toBe("0px");
  });

  it("a drag (more than the tap slop) or a cancelled touch focuses nothing and lifts nothing", async () => {
    mount();
    touch("touchstart");
    touch("touchmove", { y: 800 - TAP_SLOP_PX - 1 });
    touch("touchend", { y: 800 - TAP_SLOP_PX - 1 });
    expect(lifted()).toBe(false);
    expect(document.activeElement).not.toBe(field());
    touch("touchstart");
    touch("touchcancel");
    touch("touchend");
    expect(lifted()).toBe(false);
    expect(document.activeElement).not.toBe(field());
  });

  it("#6 a long press is never lifted invisible: native selection is kept (nothing focused or moved by the app)", async () => {
    mount();
    touch("touchstart");
    vi.advanceTimersByTime(TAP_MAX_MS + 300);
    expect(lifted(), "held past the tap: still visible").toBe(false);
    // The platform's long press selects a word (and focuses the field itself).
    act(() => field().focus());
    field().setSelectionRange(4, 7);
    touch("touchend");
    expect(lifted()).toBe(false);
    expect([field().selectionStart, field().selectionEnd], "the selection is the platform's").toEqual([4, 7]);
  });

  it("#6 a second contact while the field is lifted puts it back at once (a hardware keyboard's second tap lands on the field, not the wrapper)", async () => {
    mount();
    tap();
    expect(lifted()).toBe(true);
    touch("touchstart", { target: document.querySelector(".composer-field") });
    expect(lifted()).toBe(false);
  });

  it("a tap while focused is fully native (no lift, the caret where the platform puts it)", async () => {
    mount();
    tap();
    await keyboard(336);
    field().setSelectionRange(0, 0);
    tap();
    expect(lifted()).toBe(false);
    expect(field().selectionStart).toBe(0);
  });

  it("the tap's own mouse events on the field's frame while lifted cannot take the focus away", () => {
    mount();
    tap();
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    document.querySelector(".composer-field").dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("nor once the keyboard's resize came before them (a slow page just opened): they land below the shortened shell; the next press outside does", async () => {
    mount();
    tap();
    await keyboard(336);
    expect(lifted(), "the field is in its place, the shell above the keyboard").toBe(false);
    const press = (target) => {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      return down.defaultPrevented;
    };
    expect(press(document.body), "the opening tap's own").toBe(true);
    expect(press(document.body), "another press there").toBe(false);
    // One whose mouse events never came leaves nothing behind either.
    act(() => outside().focus());
    await keyboard(0);
    tap();
    touch("touchstart", { target: outside() });
    expect(press(outside())).toBe(false);
  });

  it("no resize ever comes (a hardware keyboard): a key typed with the box visible drops the lift at once; else the deadline does", async () => {
    mount();
    tap();
    await frame();
    expect(lifted()).toBe(true);
    act(() => void field().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })));
    expect(lifted()).toBe(false);
    act(() => outside().focus());
    tap();
    expect(lifted()).toBe(true);
    act(() => vi.advanceTimersByTime(LIFT_DEADLINE_MS - 1));
    expect(lifted()).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(lifted()).toBe(false);
  });

  it("#7 a pinch-zoomed page: the visible editor is never moved out of the magnified part (no lift)", async () => {
    mount();
    Object.assign(vv, { scale: 2, offsetTop: 400, height: 437, width: 201 });
    tap();
    expect(lifted()).toBe(false);
  });

  it("#7 the keyboard already up for another field, the page panned, the editor visible: no lift (nothing moves out of the visible part); the focus is the platform's", async () => {
    mount();
    act(() => document.querySelector("input").focus());
    // Another field's keyboard, the page panned: the shell follows the visible part 336–874, the composer's box inside it.
    await keyboard(336, 336);
    tap();
    expect(lifted()).toBe(false);
    expect(document.activeElement, "left to the platform's own tap").not.toBe(field());
    act(() => document.querySelector("input").focus());
    await keyboard(336, 0);
    tap();
    expect(lifted()).toBe(false);
  });

  it("#8 the lift is released only after its own tap focused the field and the viewport contracted: a dismissal's growth or a toolbar's never does", async () => {
    mount();
    // The focus on the emoji button; the keyboard is finishing its dismissal.
    act(() => document.querySelector(".emoji").focus());
    await keyboard(0);
    tap();
    expect(lifted()).toBe(true);
    // The toolbar collapses (the visible part grows by 60): no release.
    vv.height = 874 + 60;
    await fire("resize");
    expect(lifted(), "a growth releases nothing").toBe(true);
    vv.height = 874;
    await fire("resize");
    expect(lifted(), "back to where it was: no contraction yet").toBe(true);
    await keyboard(336);
    expect(lifted()).toBe(false);
  });
});

describe("while the composer has the focus", () => {
  it("a reveal scroll is scrolled back once per occurrence and counted; the top stays 0 throughout", async () => {
    mount();
    act(() => field().focus());
    expect(lifted()).toBe(false);
    await keyboard(336, 336);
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
  });

  it("a pan that comes back and stands at the height already put back: one more put-back after PAN_SETTLE_MS, then the shell follows it (top = the offset); a new height starts over", async () => {
    mount();
    act(() => field().focus());
    // The put-backs do not hold: the browser keeps its pan (Safari's animated reveal after a taller keyboard).
    window.scrollTo.mockImplementation(() => {});
    await keyboard(336, 27);
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
    await fire("scroll");
    expect(window.scrollTo, "same height: not chased at once").toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(PAN_SETTLE_MS + 5));
    expect(window.scrollTo, "stood still: put back once more").toHaveBeenCalledTimes(2);
    expect(shell().style.top).toBe("0px");
    await fire("scroll");
    act(() => vi.advanceTimersByTime(PAN_SETTLE_MS + 5));
    await frame();
    expect(window.scrollTo, "no third put-back at this height").toHaveBeenCalledTimes(PUT_BACKS_PER_HEIGHT);
    expect(shell().style.top, "the shell follows the pan: the header whole").toBe("27px");
    expect(shell().style.height).toBe("538px");
    // The pan gone: top 0 again.
    vv.offsetTop = 0;
    await fire("scroll");
    expect(shell().style.top).toBe("0px");
  });

  it("HARDEN two reveal pans in one frame: the scroll listener that sees zero re-arms the net, so the second pan is scrolled back too", async () => {
    mount();
    act(() => field().focus());
    await keyboard(336, 336);
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
    // The correction reached zero (its scroll event came); a second pan comes before the next frame.
    vv.offsetTop = 70;
    listeners.scroll.forEach((fn) => fn());
    await frame();
    expect(window.scrollTo).toHaveBeenCalledTimes(2);
    expect(vv.offsetTop).toBe(0);
  });

  it("Safari, 2026-12-05: the keyboard 60px taller (emoji) with a 27px reveal — the new height is the frame within the resize's own task, the reveal is put back after it, once, and stays 0; shorter again: nothing to undo", async () => {
    mount();
    tap();
    await keyboard(336);
    expect(shell().style.height).toBe("538px");
    const scrolledY = (y) => Object.defineProperty(window, "scrollY", { configurable: true, value: y });
    // WebKit's rule, as a model: a focused field the keyboard covers is revealed again — here, a put-back while the shell still reaches under the keys.
    const atPutBack = [];
    window.scrollTo = vi.fn(() => {
      atPutBack.push(shell().style.height);
      const covered = parseFloat(shell().style.height) > vv.height + 0.5;
      vv.offsetTop = covered ? 27 : 0;
      scrolledY(vv.offsetTop);
      listeners.scroll?.forEach((fn) => fn());
    });
    try {
      // As measured: the visible part 60 shorter, the document scrolled by 27 (scrollY and offsetTop), innerHeight 27 shorter with it.
      vv.height = 874 - 396;
      vv.offsetTop = 27;
      scrolledY(27);
      setLayout(847);
      act(() => listeners.resize.forEach((fn) => fn()));
      expect(shell().style.height, "written in the resize's task, before any frame").toBe("478px");
      expect(shell().style.top).toBe("0px");
      expect(atPutBack, "one put-back, made with the frame already the new height").toEqual(["478px"]);
      expect([window.scrollY, vv.offsetTop]).toEqual([0, 0]);
      listeners.scroll.forEach((fn) => fn());
      await frame();
      await frame();
      expect(window.scrollTo).toHaveBeenCalledTimes(1);
      expect([window.scrollY, vv.offsetTop]).toEqual([0, 0]);
      expect(composerKeyboardState().resets).toBe(1);
      // Back to the letters: taller visible part, nothing panned, nothing to put back.
      vv.height = 538;
      await fire("resize");
      expect(shell().style.height).toBe("538px");
      expect(window.scrollTo).toHaveBeenCalledTimes(1);
    } finally {
      scrolledY(0);
    }
  });

  it("Safari, 2026-12-05: a put-back that did not take is not chased at the same height, but a new visible height is a new occurrence — one more put-back", async () => {
    mount();
    tap();
    await keyboard(336);
    window.scrollTo.mockImplementation(() => {});
    vv.offsetTop = 40;
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledTimes(1);
    vv.offsetTop = 45;
    await fire("scroll");
    expect(window.scrollTo, "the same geometry: no fight").toHaveBeenCalledTimes(1);
    vv.height -= 60;
    await fire("resize");
    expect(window.scrollTo, "the keyboard grew: a new occurrence").toHaveBeenCalledTimes(2);
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledTimes(2);
    expect(composerKeyboardState().resets).toBe(2);
  });

  it("a pinch zoom's pan is the person's own: not scrolled back, nothing framed", async () => {
    mount();
    act(() => field().focus());
    Object.assign(vv, { scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 269 });
    await fire("resize");
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(shell().style.position).toBe("");
  });

  it("the focus on the composer's own buttons keeps it sized; leaving the area, the frame follows the keyboard down and goes when it is gone", async () => {
    mount();
    tap();
    await keyboard(336);
    act(() => document.querySelector(".emoji").focus());
    await frame();
    expect(shell().style.height).toBe("538px");
    act(() => field().focus());
    expect(lifted(), "a focus given back is never lifted").toBe(false);
    act(() => outside().focus());
    // The session is over, the keyboard still up: the same fixed box, following the visible part (Safari, 2026-12-05: dropped at once, the list stayed put).
    expect(composerKeyboardState().session).toBe(false);
    expect(shell().style.height).toBe("538px");
    expect(shell().style.top).toBe("0px");
    await keyboard(200);
    expect(shell().style.height).toBe("674px");
    await keyboard(0);
    expect(shell().getAttribute("style") ?? "").toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });

  it("closing: no resize ever comes (the visible part stays short) — the frame goes after CLOSING_MAX_MS; another field's focus ends the closing at once", async () => {
    mount();
    tap();
    await keyboard(336);
    act(() => outside().focus());
    expect(shell().style.height).toBe("538px");
    act(() => vi.advanceTimersByTime(CLOSING_MAX_MS + 30));
    await frame();
    expect(shell().getAttribute("style") ?? "").toBe("");
  });

  it("#2 Safari's order — a press on a footer button blurs the field (relatedTarget null) before its click: the frame holds until the click, then follows the focus", async () => {
    mount();
    tap();
    await keyboard(336);
    const button = document.querySelector(".emoji");
    let atClick = null;
    button.addEventListener("click", () => {
      atClick = shell().style.height;
    });
    touch("touchstart", { target: button });
    touch("touchend", { target: button });
    act(() => field().blur());
    expect(shell().style.height, "blurred, the press not over: the button stays where the finger is").toBe("538px");
    await frame();
    expect(shell().style.height).toBe("538px");
    act(() => void button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(atClick).toBe("538px");
    // After the click: the focus is not in the footer — the session ends; the frame follows the keyboard down and goes with it.
    act(() => vi.advanceTimersByTime(1));
    expect(composerKeyboardState().session).toBe(false);
    expect(shell().style.height).toBe("538px");
    await keyboard(0);
    expect(shell().style.height).toBe("");
  });

  it("#2 …and when the click gives the focus back to the field (an emoji inserted), the session goes on", async () => {
    mount();
    tap();
    await keyboard(336);
    const button = document.querySelector(".emoji");
    button.addEventListener("click", () => field().focus({ preventScroll: true }));
    touch("touchstart", { target: button });
    touch("touchend", { target: button });
    act(() => field().blur());
    act(() => void button.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => vi.advanceTimersByTime(1));
    await frame();
    expect(composerKeyboardState().session).toBe(true);
    expect(shell().style.height).toBe("538px");
  });

  it("#2 a press that never clicks (released off the button, cancelled) still ends in a reconciliation", async () => {
    mount();
    tap();
    await keyboard(336);
    const button = document.querySelector(".emoji");
    touch("touchstart", { target: button });
    act(() => field().blur());
    touch("touchcancel", { target: button });
    act(() => vi.advanceTimersByTime(1));
    expect(composerKeyboardState().session).toBe(false);
  });

  it("#9 a focused footer button removed (focus to the page, no focusout): the next field's focus ends the stale session; its pan is its own", async () => {
    let remove;
    function Host() {
      const [reply, setReply] = useState(true);
      remove = () => setReply(false);
      return <Chat reply={reply} />;
    }
    render(<Host />);
    field().getBoundingClientRect = boxOf;
    act(() => field().focus());
    await keyboard(336);
    act(() => document.querySelector(".cancel-reply").focus());
    act(() => remove());
    expect(document.querySelector(".cancel-reply")).toBeNull();
    act(() => document.querySelector("input").focus());
    expect(composerKeyboardState().session).toBe(false);
    await keyboard(336, 120);
    expect(window.scrollTo, "the search field's pan is not undone").not.toHaveBeenCalled();
    expect(shell().style.top).toBe("120px");
  });

  it("#9 …and no reveal is undone while the focus is no longer in the footer", async () => {
    let remove;
    function Host() {
      const [reply, setReply] = useState(true);
      remove = () => setReply(false);
      return <Chat reply={reply} />;
    }
    render(<Host />);
    field().getBoundingClientRect = boxOf;
    act(() => field().focus());
    await keyboard(336);
    act(() => document.querySelector(".cancel-reply").focus());
    act(() => remove());
    await keyboard(336, 120);
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(composerKeyboardState().session).toBe(false);
  });

  it("another field (a search box) keeps today's frame: it follows offsetTop", async () => {
    mount();
    act(() => document.querySelector("input").focus());
    await keyboard(336, 120);
    expect(shell().style.top).toBe("120px");
    expect(window.scrollTo).not.toHaveBeenCalled();
  });
});

describe("#5 the safe-area padding follows the keyboard, across rotations and focus transfers", () => {
  it("focused in portrait, rotated, the keyboard dismissed with the focus kept: the padding is back", async () => {
    mount();
    await frame();
    tap();
    await keyboard(336);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    // Rotated to landscape: a 402-high layout, the keyboard over part of it; then it is dismissed while the editor keeps the focus.
    setLayout(402, 874);
    vv.width = 874;
    await keyboard(190);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    await keyboard(0);
    expect(shell().hasAttribute("data-keyboard"), "402 visible of a 402 layout: no keyboard").toBe(false);
  });

  it("a layout-resizing shell: through another field and back while the keyboard stays docked, the padding stays dropped", async () => {
    mount();
    await frame();
    tap();
    setLayout(538);
    await keyboard(0);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    act(() => document.querySelector("input").focus());
    await frame();
    act(() => field().focus());
    await frame();
    expect(shell().hasAttribute("data-keyboard"), "the layout is still 336 short of its keyboard-closed height").toBe(true);
    act(() => outside().focus());
    setLayout(874);
    await keyboard(0);
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });
});

describe("follow-up 2: in the shell that resizes its web view the padding goes in the frame the root shrinks (before innerHeight follows)", () => {
  /** The root's own height (the web view's), which the shell's relayout changes ~580ms before innerHeight and the safe-area inset follow. */
  let rootHeight;
  let observers;
  beforeEach(() => {
    rootHeight = 874;
    observers = [];
    Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => rootHeight });
    window.ResizeObserver = class {
      constructor(cb) {
        this.cb = cb;
        this.els = new Set();
        observers.push(this);
      }
      observe(el) {
        this.els.add(el);
      }
      unobserve(el) {
        this.els.delete(el);
      }
      disconnect() {
        this.els.clear();
      }
    };
  });
  afterEach(() => {
    document.documentElement.removeAttribute("data-shell");
    delete document.documentElement.clientHeight;
    delete window.ResizeObserver;
  });
  /** The root relayouts: every observer of <html> is told, as a ResizeObserver is, after layout and before paint. */
  const rootResized = (height) => {
    rootHeight = height;
    act(() => {
      for (const o of observers) if (o.els.has(document.documentElement)) o.cb([{ target: document.documentElement }], o);
    });
  };

  it("<html data-shell>: the root at 538 while innerHeight and the visual viewport still say 874 — data-keyboard at once, no frame waited for; back when the root grows", async () => {
    document.documentElement.setAttribute("data-shell", "");
    mount();
    await frame();
    tap();
    await frame();
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    rootResized(538);
    expect(shell().hasAttribute("data-keyboard"), "the padding goes in the frame the short layout first paints").toBe(true);
    // The frame is never taller than the root (the visual viewport still says 874): the root's height, at top 0.
    expect(shell().style.height).toBe("538px");
    // (innerHeight and the visual viewport follow later: nothing changes then.)
    setLayout(538);
    vv.height = 538;
    await fire("resize");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height, "the layout is the visible part: the same height").toBe("538px");
    // The keyboard dismissed with the focus kept: the layout and the visual viewport back to 874.
    rootResized(874);
    setLayout(874);
    vv.height = 874;
    await fire("resize");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });

  it("an ordinary browser (no data-shell): the root's height alone changes nothing — the rule reads innerHeight as before, and <html> is not observed", async () => {
    mount();
    await frame();
    tap();
    await frame();
    rootResized(538);
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    expect(observers.some((o) => o.els.has(document.documentElement))).toBe(false);
  });
});

describe("HARDEN the opening gesture's edges", () => {
  it("a touch carried into another conversation (the textarea reused) focuses nothing", async () => {
    const { rerender } = mount();
    touch("touchstart");
    rerender(<Chat resetKey="c2" />);
    field().getBoundingClientRect = boxOf;
    vi.advanceTimersByTime(80);
    touch("touchend");
    expect(document.activeElement).not.toBe(field());
    expect(lifted()).toBe(false);
  });

  it("a second finger elsewhere, released first, still cancels the opening", async () => {
    mount();
    touch("touchstart", { id: 0 });
    const other = outside();
    touch("touchstart", { id: 1, target: other, others: [{ identifier: 0, clientX: 200, clientY: 800, target: field() }] });
    touch("touchend", { id: 1, target: other, others: [{ identifier: 0, clientX: 200, clientY: 800, target: field() }] });
    touch("touchend", { id: 0 });
    expect(document.activeElement).not.toBe(field());
    expect(lifted()).toBe(false);
  });
});

describe("where the layout itself resizes (a web view sized to the keyboard, Android resizes-content, a desktop)", () => {
  it("the frame is the (shrunk) layout's height at top 0, the padding dropped; after such a cycle the lift is skipped, after an iOS-like one it is back", async () => {
    mount();
    await frame();
    tap();
    expect(lifted(), "unknown counts as lift").toBe(true);
    setLayout(538);
    vv.height = 538;
    await fire("resize");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(lifted()).toBe(false);
    act(() => outside().focus());
    setLayout(874);
    vv.height = 874;
    await fire("resize");
    expect(composerKeyboardState().lastCycle).toBe("layout");
    tap();
    expect(lifted()).toBe(false);
    act(() => field().focus());
    await keyboard(336);
    act(() => outside().focus());
    expect(composerKeyboardState().lastCycle).toBe("visual");
    await keyboard(0);
    tap();
    expect(lifted()).toBe(true);
  });

  it("a desktop: the frame is the whole window (the stylesheet's box, written), no padding dropped; gone with the focus", async () => {
    setLayout(860, 1280);
    Object.assign(vv, { width: 1280, height: 860 });
    mount();
    act(() => field().focus());
    await frame();
    expect(shell().style.top).toBe("0px");
    expect(shell().style.width).toBe("1280px");
    expect(shell().style.height).toBe("860px");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    act(() => field().blur());
    expect(shell().getAttribute("style") ?? "").toBe("");
    expect(composerKeyboardState().lastCycle).toBeNull();
  });
});

// ───────── the dark re-land (2026-12-05: on the owner's iPhone, a 9-key Chinese keyboard with an extra toolbar row, the shell was never shortened)

describe("dark re-land, item 3: the frame follows visualViewport.height for as long as the composer has the focus — every event, any size", () => {
  it("(a) no time window: a resize long after the focus (5s; past the lift's deadline and the fallback's moment) is followed", async () => {
    mount();
    await frame();
    // A focus with no touch (no lift, no net: no fallback either).
    act(() => field().focus());
    await frame();
    act(() => vi.advanceTimersByTime(5000));
    await keyboard(336);
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
  });

  it("(b) not only the first resize: each of a run of resizes (a keyboard that grows a toolbar row, changes, shrinks) is the shell's height", async () => {
    mount();
    await frame();
    tap();
    for (const height of [538, 494, 450, 538, 600, 520, 874 - 1, 494]) {
      vv.height = height;
      await fire("resize");
      expect(shell().style.height, `visible ${height}`).toBe(`${height}px`);
      expect(shell().style.top).toBe("0px");
    }
  });

  it("(c) no threshold for the frame: a shrink of half a pixel, of 14px (smaller than KEYBOARD_MIN_PX) is written", async () => {
    mount();
    await frame();
    act(() => field().focus());
    for (const height of [873.5, 860, 800]) {
      vv.height = height;
      await fire("resize");
      expect(shell().style.height).toBe(`${height}px`);
    }
  });
});

describe("dark re-land, item 4: LIFT_FALLBACK_MS after the focus, nothing shrank and no key — the reveal goes back to WebKit for this session", () => {
  let intoView;
  beforeEach(() => {
    intoView = vi.fn();
    Element.prototype.scrollIntoView = intoView;
  });
  afterEach(() => {
    delete Element.prototype.scrollIntoView;
  });

  it("the lift gone, the field refocused in place (the session and its selection kept), scrollIntoView({block: 'end'}); the net suspended, the old follow-the-viewport frame", async () => {
    expect(LIFT_FALLBACK_MS).toBe(1200);
    mount();
    await frame();
    tap();
    expect(lifted()).toBe(true);
    const blurs = vi.fn();
    field().addEventListener("blur", blurs);
    act(() => vi.advanceTimersByTime(LIFT_FALLBACK_MS - 1));
    expect(intoView).not.toHaveBeenCalled();
    expect(composerKeyboardState().fallback).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(composerKeyboardState()).toMatchObject({ session: true, fallback: true, lifted: false });
    expect(liftLeft(field())).toEqual(NO_LIFT);
    expect(blurs, "a blur and a focus of the same field, in one task").toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(field());
    expect(field().selectionStart).toBe(field().value.length);
    expect(intoView).toHaveBeenCalledWith({ block: "end", inline: "nearest" });
    // WebKit reveals the field now (it pans the page): not scrolled back, and the shell follows the visible part as before design 3.
    window.scrollTo.mockClear();
    vv.offsetTop = 300;
    await fire("scroll");
    expect(window.scrollTo).not.toHaveBeenCalled();
    expect(shell().style.top).toBe("300px");
    expect(shell().getAttribute("data-reveal-resets")).toBeNull();
  });

  it("a shrink that comes later after all: the frame is written at top 0, the document scrolled back (counted), and the session goes on as design 3", async () => {
    mount();
    await frame();
    tap();
    act(() => vi.advanceTimersByTime(LIFT_FALLBACK_MS));
    vv.offsetTop = 300;
    await fire("scroll");
    window.scrollTo.mockClear();
    await keyboard(336, 300);
    expect(composerKeyboardState().fallback).toBe(false);
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
    expect(shell().getAttribute("data-reveal-resets")).toBe("1");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    // Design 3's net again: a reveal is scrolled back.
    window.scrollTo.mockClear();
    vv.offsetTop = 120;
    await fire("scroll");
    expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("no fallback: a key typed; an input with no keydown (a third-party keyboard); any shrink, however small; a focus with no lift and nothing undone", async () => {
    const run = async (during) => {
      mount();
      await frame();
      await during();
      act(() => vi.advanceTimersByTime(LIFT_FALLBACK_MS + 50));
      const out = { fallback: composerKeyboardState().fallback, intoView: intoView.mock.calls.length };
      act(() => outside().focus());
      cleanup();
      resetComposerKeyboard();
      intoView.mockClear();
      vv.height = 874;
      return out;
    };
    const none = { fallback: false, intoView: 0 };
    expect(await run(async () => tap() && act(() => void field().dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }))))).toEqual(none);
    expect(await run(async () => tap() && act(() => void field().dispatchEvent(new Event("input", { bubbles: true }))))).toEqual(none);
    expect(
      await run(async () => {
        tap();
        vv.height = 873;
        await fire("resize");
      }),
    ).toEqual(none);
    expect(await run(async () => act(() => field().focus()))).toEqual(none);
    // (And the fallback itself, for comparison, with the same harness.)
    expect(await run(async () => tap())).toEqual({ fallback: true, intoView: 1 });
  });
});

describe("dark re-land, item 5: a page zoomed at the tap is WebKit's; no exit path leaves the textarea transformed or transparent", () => {
  /** The stylesheet's lift rule itself, so that a computed style can show what it would paint. */
  const liftCss = () => {
    const css = readFileSync("src/styles.css", "utf8");
    const rule = css.split("\n").find((l) => l.startsWith(".composer textarea[data-lifted]"));
    const style = document.createElement("style");
    style.textContent = rule;
    document.head.appendChild(style);
    return style;
  };
  let sheet;
  beforeEach(() => {
    sheet = liftCss();
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => {
    sheet.remove();
    delete Element.prototype.scrollIntoView;
  });

  it("zoomed at the tap: never lifted, never framed (any resize, the zoom gone later), no net, no fallback", async () => {
    vv.scale = 2;
    mount();
    await frame();
    tap();
    expect(lifted()).toBe(false);
    // The platform's own click focuses it.
    act(() => field().focus());
    await keyboard(336);
    expect(shell().getAttribute("style") ?? "").toBe("");
    vv.offsetTop = 200;
    window.scrollTo.mockClear();
    await fire("scroll");
    expect(window.scrollTo).not.toHaveBeenCalled();
    vv.scale = 1;
    await keyboard(336);
    expect(shell().getAttribute("style") ?? "", "the zoom gone within the session: still WebKit's").toBe("");
    act(() => vi.advanceTimersByTime(LIFT_FALLBACK_MS));
    expect(composerKeyboardState().fallback).toBe(false);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
    expect(liftLeft(field())).toEqual(NO_LIFT);
  });

  it("the check sees a lift: transformed and transparent while lifted", async () => {
    mount();
    await frame();
    tap();
    const left = liftLeft(field());
    expect(left.lifted).toBe(true);
    expect(left.opacity).toBe("0");
    expect(left.transform).not.toBe("");
  });

  it.each([
    ["blur", async () => act(() => outside().focus())],
    ["a route change (the conversation)", async ({ rerender }) => rerender(<Chat resetKey="c2" />)],
    ["unmount", async ({ unmount }) => unmount()],
    [
      "rotation",
      async () => {
        setLayout(402, 874);
        Object.assign(vv, { width: 874, height: 402 });
        await fire("resize");
      },
    ],
    ["the deadline", async () => act(() => vi.advanceTimersByTime(LIFT_DEADLINE_MS))],
    ["the fallback", async () => act(() => vi.advanceTimersByTime(LIFT_FALLBACK_MS))],
  ])("%s: no transform, no opacity, no lift left on the textarea", async (_name, exit) => {
    const out = mount();
    await frame();
    tap();
    const el = field();
    expect(el.hasAttribute("data-lifted")).toBe(true);
    await exit(out);
    expect(liftLeft(el)).toEqual(NO_LIFT);
    expect(composerKeyboardState().lifted).toBe(false);
  });
});
