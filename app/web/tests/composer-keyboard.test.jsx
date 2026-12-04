// @vitest-environment jsdom
// The chat composer and the on-screen keyboard, design 3 (ui/composerKeyboard.js; fix-kbd3-design.md, fix round 1: fix-kbd3-review-codex.md), on a faked
// visualViewport: a confirmed short opening tap lifts the ONE textarea and focuses it natively at touchend; while the composer's area has the focus the shell
// keeps top 0 and only its height follows the visible part; a reveal scroll is undone once per occurrence and counted; the focus leaving the area gives the
// full height back at once (a press inside the footer is followed to its click first). jsdom lays nothing out: the field's box is given (`boxOf`), its top at
// the shell's foot, moved up by the lift as a transform would move it.
import React, { useRef, useState } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIFT_DEADLINE_MS, TAP_MAX_MS, TAP_SLOP_PX, composerKeyboardState, resetComposerKeyboard, useComposerKeyboard, useShellFrame } from "../src/ui/composerKeyboard.js";

let vv;
const listeners = {};
const FIELD_HEIGHT = 64;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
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
    tap();
    await keyboard(336);
    act(() => document.querySelector(".emoji").focus());
    await frame();
    expect(shell().style.height).toBe("538px");
    act(() => field().focus());
    expect(lifted(), "a focus given back is never lifted").toBe(false);
    act(() => outside().focus());
    expect(shell().style.height).toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    expect(composerKeyboardState().session).toBe(false);
    await keyboard(0);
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
    // After the click: the focus is not in the footer — the frame goes.
    act(() => vi.advanceTimersByTime(1));
    expect(shell().style.height).toBe("");
    expect(composerKeyboardState().session).toBe(false);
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
    // (innerHeight and the visual viewport follow later: nothing changes then.)
    setLayout(538);
    vv.height = 538;
    await fire("resize");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    expect(shell().style.position, "the layout is the visible part: nothing framed").toBe("");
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
  it("no frame by arithmetic, the padding dropped; after such a cycle the lift is skipped, after an iOS-like one it is back", async () => {
    mount();
    await frame();
    tap();
    expect(lifted(), "unknown counts as lift").toBe(true);
    setLayout(538);
    vv.height = 538;
    await fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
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

  it("a desktop: nothing is written at all", async () => {
    setLayout(860, 1280);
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
