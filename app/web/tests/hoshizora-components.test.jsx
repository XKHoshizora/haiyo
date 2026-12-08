// @vitest-environment jsdom
// The owner's two components (src/vendor/hoshizora-design), the real ones, through the page's wrappers: a reply's status line
// (ui/AiTypingIndicator.jsx) and a picture being drawn (ui/AiImageLoader.jsx). Every other test file sees stand-ins (tests/setup.js); here
// the vendored scripts run. jsdom has no 2D canvas, IntersectionObserver, ResizeObserver or matchMedia: they are given here — a canvas
// context that draws nothing, observers the test drives, a reduced-motion switch — so what is pinned is what the page does with the
// components (what they are told, one of each, nothing left running), and what the components claim about their frames (none off
// screen, none once settled, none after they are gone), through their own API.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";

vi.unmock("../src/vendor/hoshizora-design/ai-image-loader.mjs");
vi.unmock("../src/vendor/hoshizora-design/ai-typing-indicator.mjs");

/** The wrappers over the real components (the page's own modules were loaded with the stand-ins: loaded again here). */
let TypingStatus;
let PictureLoader;
beforeAll(async () => {
  vi.resetModules();
  ({ TypingStatus } = await import("../src/ui/AiTypingIndicator.jsx"));
  let loadImageLoader;
  ({ PictureLoader, loadImageLoader } = await import("../src/ui/AiImageLoader.jsx"));
  // (Its script is a chunk of its own, asked for with the first card: here, up front — the real one.)
  await loadImageLoader();
});

/** The observers made, to drive: `see(visible)` tells each that its element is (not) on screen. */
let observers = [];
class FakeIntersectionObserver {
  constructor(callback) {
    this.callback = callback;
    this.targets = [];
    observers.push(this);
  }
  observe(target) {
    this.targets.push(target);
  }
  disconnect() {
    this.targets = [];
  }
  see(visible) {
    if (this.targets.length) this.callback(this.targets.map((target) => ({ target, isIntersecting: visible })));
  }
}
class FakeResizeObserver {
  observe() {}
  disconnect() {}
}
let reduced = false;
const matchMedia = (query) => ({ matches: reduced && /reduced-motion/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
/** A 2D context that draws nothing: every method a no-op, `getImageData` grey pixels, gradients and patterns stand-ins. */
const context = () =>
  new Proxy(
    {},
    {
      get(target, key) {
        if (key in target) return target[key];
        if (key === "getImageData") return (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(200) });
        if (key === "createRadialGradient" || key === "createLinearGradient") return () => ({ addColorStop() {} });
        if (key === "createPattern") return () => ({});
        return () => {};
      },
      set(target, key, value) {
        target[key] = value;
        return true;
      },
    },
  );

beforeEach(() => {
  observers = [];
  reduced = false;
  // (The page's language, as index.html says it: the components take their Chinese from it.)
  document.documentElement.lang = "zh-CN";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "performance", "Date"] });
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("matchMedia", matchMedia);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(context);
  // (The card's canvas as laid out in a 280 px box.)
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ width: 280, height: 280, top: 0, left: 0, right: 280, bottom: 280 }));
});
afterEach(async () => {
  cleanup();
  await Promise.resolve();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Frames and timers still waiting to run (the components' own: nothing else runs here). */
const pending = () => vi.getTimerCount();
const frames = (ms) => act(() => vi.advanceTimersByTime(ms));
/** A decoded picture as the page hands it over (ImageBody's `<img>`, decoded: its size known). */
function decodedPicture(width = 1024, height = 683) {
  const img = document.createElement("img");
  img.setAttribute("src", "/api/attachments/x");
  Object.defineProperties(img, { complete: { value: true }, naturalWidth: { value: width }, naturalHeight: { value: height } });
  return img;
}

describe("the status line (AiTypingIndicator)", () => {
  it("shows the words and the icon it is told, in its shimmer form at the size of the text it sits in, hidden from assistive technology — the words given once, plainly", () => {
    const { container } = render(<TypingStatus label="正在上网查找…" icon="search" />);
    const root = container.querySelector(".typing-host > .ati-root");
    expect(root).not.toBeNull();
    expect(root.classList.contains("typing-indicator")).toBe(true);
    expect(root.style.fontSize).toBe("16px");
    expect(root.querySelector(".ati-text.ati-shimmer").textContent).toBe("正在上网查找…");
    expect(root.querySelector(".ati-lens")).not.toBeNull();
    // It announces nothing (no live region of its own: the stored reply is announced, ChatView); unannounced it is a named image, so it
    // is hidden and the line is read in place, as plain words.
    expect(container.querySelector(".typing-host").getAttribute("aria-hidden")).toBe("true");
    expect(root.getAttribute("role")).toBe("img");
    expect(root.getAttribute("aria-live")).toBeNull();
    expect(root.querySelector(".ati-status-text")).toBeNull();
    expect(container.querySelector(".typing-status > .sr-only").textContent).toBe("正在上网查找…");
    // One phrase and no elapsed time: it runs no timer of its own.
    expect(pending()).toBe(0);
  });

  it("is told the new words and icon when the reply's work changes; the icon is the caller's, never guessed from the words", () => {
    const { container, rerender } = render(<TypingStatus label="正在回复…" icon="write" />);
    expect(container.querySelectorAll(".ati-ink")).toHaveLength(3);
    rerender(<TypingStatus label="正在看文件…" icon="read" />);
    const root = container.querySelector(".ati-root");
    expect(root.querySelector(".ati-page")).not.toBeNull();
    expect(root.querySelector(".ati-ink")).toBeNull();
    expect([...root.querySelectorAll(".ati-text")].at(-1).textContent).toBe("正在看文件…");
    expect(container.querySelector(".sr-only").textContent).toBe("正在看文件…");
    // 正在看时间… carries no keyword of the component's own; it shows the icon it is given.
    rerender(<TypingStatus label="正在看时间…" icon="think" />);
    expect(root.querySelector(".ati-constellation")).not.toBeNull();
    expect(container.querySelectorAll(".ati-root")).toHaveLength(1);
  });

  it("the seconds of 正在思考… N 秒 follow the words as plain text, outside the component: they never change its words", () => {
    const { container, rerender } = render(<TypingStatus label="正在思考…" icon="think" after=" 3 秒" />);
    expect(container.querySelector(".typing-after").textContent).toBe(" 3 秒");
    expect(container.querySelector(".ati-root").contains(container.querySelector(".typing-after"))).toBe(false);
    const words = container.querySelector(".ati-text");
    rerender(<TypingStatus label="正在思考…" icon="think" after=" 4 秒" />);
    expect(container.querySelector(".typing-after").textContent).toBe(" 4 秒");
    expect(container.querySelector(".ati-text")).toBe(words);
    // Read in place: the words, then the count.
    expect([container.querySelector(".sr-only").textContent, container.querySelector(".typing-after").textContent].join("")).toBe("正在思考… 4 秒");
  });

  it("one indicator under StrictMode's second mount, and nothing of it once the line goes", () => {
    const { container, unmount } = render(
      <StrictMode>
        <TypingStatus label="正在回复…" icon="write" />
      </StrictMode>,
    );
    expect(container.querySelectorAll(".ati-root")).toHaveLength(1);
    expect(document.querySelectorAll(".ati-root")).toHaveLength(1);
    unmount();
    expect(document.querySelector(".ati-root")).toBeNull();
    expect(pending()).toBe(0);
  });
});

/** A box holding drawing `drawKey`'s card, as the page lays one out. */
function Box({ drawKey = "run-1", failed = false, result = null, onDone = null, aspect = "280 / 280", progress = null, canRetry = false, onRetry = null }) {
  return (
    <div style={{ position: "relative", width: 280, height: 280 }}>
      <PictureLoader drawKey={drawKey} aspect={aspect} failed={failed} result={result} onDone={onDone} progress={progress} canRetry={canRetry} onRetry={onRetry} />
    </div>
  );
}

describe("a picture being drawn (AiImageLoader)", () => {
  it("one card a drawing, started, under StrictMode's second mount too: no header, no pill shown, nothing to press, the page's words only, hidden from assistive technology", () => {
    const { container } = render(
      <StrictMode>
        <Box drawKey="strict" />
      </StrictMode>,
    );
    const slot = container.querySelector(".picture-loader");
    expect(slot.getAttribute("aria-hidden")).toBe("true");
    expect(slot.style.getPropertyValue("--ail-aspect")).toBe("280 / 280");
    expect(document.querySelectorAll(".ail")).toHaveLength(1);
    const card = slot.querySelector(".ail");
    expect(card.dataset.state).toBe("generating");
    expect(card.querySelector(".ail-head")).toBeNull();
    expect(card.dataset.pct).toBe("off");
    // No action is given to it: a group, out of the focus order, its retry hidden.
    expect(card.getAttribute("role")).toBe("group");
    expect(card.tabIndex).toBe(-1);
    // Nothing of the component's English: its words, its name and its status are the page's.
    const words = [slot.textContent, ...[...slot.querySelectorAll("[aria-label]")].map((n) => n.getAttribute("aria-label"))].join(" ");
    expect(words).not.toMatch(/[A-Za-z]/);
    // (The component's own Chinese, the page's language: its waiting name; it makes no live region of its own.)
    expect(card.getAttribute("aria-label")).toBe("图片。生成中");
    expect(slot.querySelector('[role="status"]')).toBeNull();
  });

  it("its progress pill, with no header above the card: absent until the vendor reports; then its percentage, never going back", () => {
    const { container, rerender } = render(<Box drawKey="pill" />);
    const card = container.querySelector(".ail");
    expect(card.querySelector(".ail-head")).toBeNull();
    expect(card.dataset.pct).toBe("off");
    rerender(<Box drawKey="pill" progress={0.42} />);
    expect(card.dataset.pct).toBe("on");
    expect(card.querySelector(".ail-percent").textContent).toBe("42%");
    rerender(<Box drawKey="pill" progress={0.3} />);
    expect(card.querySelector(".ail-percent").textContent).toBe("42%");
  });

  it("frames while it waits on screen; none off screen; none once it is gone", async () => {
    const { unmount } = render(<Box drawKey="screen" />);
    await frames(2000);
    expect(pending()).toBeGreaterThan(0);
    // Off screen: it stops drawing (no frame, no timer waits).
    await act(() => observers.forEach((o) => o.see(false)));
    expect(pending()).toBe(0);
    await frames(5000);
    expect(pending()).toBe(0);
    await act(() => observers.forEach((o) => o.see(true)));
    expect(pending()).toBeGreaterThan(0);
    unmount();
    await Promise.resolve();
    expect(document.querySelector(".ail")).toBeNull();
    expect(pending()).toBe(0);
  });

  it("a drawing that ends without a picture: its dots fall back and its frame says 没画成; it is not the page's to wait on (no onDone)", async () => {
    const done = vi.fn();
    const { container, rerender, unmount } = render(<Box drawKey="fails" onDone={done} />);
    rerender(<Box drawKey="fails" onDone={done} failed />);
    const card = container.querySelector(".ail");
    expect(card.dataset.state).toBe("failing");
    await frames(1000);
    expect(card.dataset.state).toBe("failed");
    expect(card.querySelector(".ail-fail-text").textContent).toBe("没画成");
    // Settled: no more frames.
    expect(pending()).toBe(0);
    expect(done).not.toHaveBeenCalled();
    unmount();
    expect(document.querySelector(".ail")).toBeNull();
  });

  it("handed from the box to the stored reply in one commit: the same card goes on; given the picture it develops, says it is done once, and draws nothing more", async () => {
    const done = vi.fn();
    function Chat({ landed, result = null }) {
      // (Each a component of its own, as the bubble and the stored reply are.)
      return landed ? (
        <section key="stored" className="stored">
          <Box drawKey="handed" result={result} onDone={done} aspect="280 / 187" />
        </section>
      ) : (
        <section key="bubble" className="bubble">
          <Box drawKey="handed" />
        </section>
      );
    }
    const { container, rerender, unmount } = render(<Chat landed={false} />);
    const card = container.querySelector(".bubble .ail");
    await frames(3000);
    rerender(<Chat landed />);
    await Promise.resolve();
    expect(document.querySelectorAll(".ail")).toHaveLength(1);
    expect(container.querySelector(".stored .ail")).toBe(card);
    expect(container.querySelector(".stored .picture-loader").style.getPropertyValue("--ail-aspect")).toBe("280 / 187");
    expect(card.dataset.state).toBe("generating");
    // The picture, decoded: it develops (about 0.8 s), then the page is told — once — and the card draws no more.
    rerender(<Chat landed result={decodedPicture()} />);
    await frames(400);
    expect(done).not.toHaveBeenCalled();
    await frames(1000);
    expect(done).toHaveBeenCalledTimes(1);
    expect(card.dataset.state).toBe("ready");
    expect(pending()).toBe(0);
    await frames(5000);
    expect(pending()).toBe(0);
    expect(done).toHaveBeenCalledTimes(1);
    unmount();
    expect(document.querySelector(".ail")).toBeNull();
  });

  it("a failed card goes on as the stored reply's in one commit, as it was (nothing played again); a picture that lands after a failure develops in a card of its own", async () => {
    function Chat({ stage }) {
      // (Each a component of its own, as the bubble and the stored reply are.)
      if (stage === "bubble") return <section key="bubble" className="bubble"><Box drawKey="lost" failed /></section>;
      if (stage === "stored") return <section key="stored" className="stored"><Box drawKey="lost" failed /></section>;
      return <section key="landed" className="landed"><Box drawKey="lost" /></section>;
    }
    const { container, rerender, unmount } = render(<Chat stage="bubble" />);
    const card = container.querySelector(".ail");
    await frames(1000);
    expect(card.dataset.state).toBe("failed");
    rerender(<Chat stage="stored" />);
    await Promise.resolve();
    expect(container.querySelector(".stored .ail")).toBe(card);
    expect(card.dataset.state).toBe("failed");
    expect(pending()).toBe(0);
    rerender(<Chat stage="landed" />);
    await Promise.resolve();
    const fresh = container.querySelector(".landed .ail");
    expect(fresh).not.toBe(card);
    expect(fresh.dataset.state).toBe("generating");
    expect(document.querySelectorAll(".ail")).toHaveLength(1);
    unmount();
  });

  it("a stored failed card nothing hands on starts and fails at once — its last moment plays once (0.8 s), then nothing runs", async () => {
    const { container, unmount } = render(<Box drawKey="message:m9" failed />);
    const card = container.querySelector(".ail");
    expect(card.dataset.state).toBe("failing");
    await frames(900);
    expect(card.dataset.state).toBe("failed");
    expect(card.querySelector(".ail-fail-text").textContent).toBe("没画成");
    expect(pending()).toBe(0);
    // Scrolled away and back: it stays as it was.
    await act(() => observers.forEach((o) => o.see(false)));
    await act(() => observers.forEach((o) => o.see(true)));
    expect(card.dataset.state).toBe("failed");
    await frames(2000);
    expect(pending()).toBe(0);
    unmount();
  });

  it("the owner's failed card: the arrow, and its 重新生成 a real button with a Chinese name; a press goes to the page, which turns the card back to waiting", async () => {
    const pressed = vi.fn();
    const { container, rerender } = render(<Box drawKey="mine" failed canRetry onRetry={pressed} />);
    const card = container.querySelector(".ail");
    await frames(1000);
    expect([card.dataset.state, card.dataset.fail]).toEqual(["failed", "glyph"]);
    expect([card.getAttribute("role"), card.tabIndex]).toEqual(["button", 0]);
    expect(card.getAttribute("aria-label")).toBe("图片。没画成。按下可重新生成");
    expect(card.querySelector(".ail-retry").textContent).toBe("重新生成");
    expect(container.querySelector(".picture-loader").hasAttribute("inert")).toBe(false);
    await act(() => card.click());
    expect(pressed).toHaveBeenCalledTimes(1);
    rerender(<Box drawKey="mine" failed={false} canRetry onRetry={null} />);
    expect(card.dataset.state).toBe("generating");
    // Not pressable now (the page says so): no button shown, nothing to reach.
    rerender(<Box drawKey="mine" failed canRetry onRetry={null} />);
    const slot = container.querySelector(".picture-loader");
    expect([slot.hasAttribute("inert"), slot.dataset.retry]).toEqual([true, "off"]);
  });

  it("someone else's failed card has no 重新生成: a group, out of the focus order", async () => {
    const { container } = render(<Box drawKey="theirs" failed />);
    const card = container.querySelector(".ail");
    await frames(1000);
    expect([card.getAttribute("role"), card.tabIndex]).toEqual(["group", -1]);
    expect(card.getAttribute("aria-label")).toBe("图片。没画成");
  });

  it("a card nothing takes over is destroyed once the commit is done: no frame or timer left", async () => {
    const { unmount } = render(<Box drawKey="alone" />);
    await frames(500);
    unmount();
    await Promise.resolve();
    expect(document.querySelector(".ail")).toBeNull();
    expect(pending()).toBe(0);
    await frames(5000);
    expect(pending()).toBe(0);
  });

  it("under reduced motion: a still cloud (no frames), and the picture shown at once — the page told at once", async () => {
    reduced = true;
    const done = vi.fn();
    const { container, rerender, unmount } = render(<Box drawKey="still" onDone={done} />);
    await frames(100);
    // (Only its clock: a timer a second for the waiting time it keeps, no animation frame.)
    expect(pending()).toBeLessThanOrEqual(1);
    rerender(<Box drawKey="still" onDone={done} result={decodedPicture()} />);
    expect(done).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ail").dataset.state).toBe("ready");
    unmount();
    expect(pending()).toBe(0);
  });
});
