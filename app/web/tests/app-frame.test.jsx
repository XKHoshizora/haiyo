// @vitest-environment jsdom
// The app's shell on a faked visualViewport, wired as AppShell.jsx wires it for the keyboard mode (ui/kbdFlags.js): as before design 3 (`kbd 0`, the
// default: `useVisibleLayer(ref, screenFrameFor)` for every field, the composer included — these are the pre-design-3 tests) and with design 3
// (`kbd 3`: ui/composerKeyboard.js `useShellFrame`, here for a field that is NOT the composer, which keeps `screenFrameFor`). With the keyboard up the
// shell is fixed to the visible part — its top, its height — and marked `data-keyboard`; panned, it follows; a pinch zoom or the keyboard gone leaves the
// stylesheet's own box. The composer's own design-3 path: composer-keyboard.test.jsx. The events of a frame are written once, before the next paint
// (`fire` waits for that frame).
import React, { useRef } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useShellFrame } from "../src/ui/composerKeyboard.js";
import { screenFrameFor, useVisibleLayer } from "../src/ui/visualViewport.js";
import { kbdMode, resetKbdFlags, startKbdFlags } from "../src/ui/kbdFlags.js";
import { memoryStorage } from "./kbd-helpers.js";

let vv;
const listeners = {};
afterEach(() => resetKbdFlags());
beforeEach(() => {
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
});
afterEach(() => {
  cleanup();
  delete window.visualViewport;
});
const frame = () => act(() => new Promise((done) => requestAnimationFrame(() => done())));
const fire = async (type) => {
  listeners[type]?.forEach((fn) => fn());
  await frame();
};

/** AppShell.jsx's wiring of the shell, by the mode read at startup. */
function Shell() {
  const ref = useRef(null);
  const design3 = kbdMode() === "design3";
  useShellFrame(ref, { enabled: design3 });
  useVisibleLayer(ref, screenFrameFor, !design3);
  return (
    <div className="app" ref={ref}>
      <header className="chat-head">对话</header>
    </div>
  );
}
const shell = () => document.querySelector(".app");

describe.each([
  ["old (jsdom's own UA: not iOS Safari; as before design 3): every field, the composer included", ""],
  ["design3 (?kbd=3): any field but the composer", "?kbd=3"],
])("the app's shell follows the visible part — %s", (_name, search) => {
  beforeEach(() => {
    startKbdFlags(search, memoryStorage());
  });

  it("keyboard up: fixed to the visible part and marked; panned: it follows; the keyboard gone: the stylesheet's box again", async () => {
    render(<Shell />);
    expect(shell().getAttribute("style") ?? "").toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    vv.height = 520;
    await fire("resize");
    expect(shell().style.position).toBe("fixed");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("520px");
    expect(shell().style.width).toBe("402px");
    expect(shell().hasAttribute("data-frame")).toBe(true);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    // The candidate bar takes 44px more.
    vv.height = 476;
    await fire("resize");
    expect(shell().style.height).toBe("476px");
    // Safari pans the visible part down to the field by the whole keyboard: the shell's top follows, and it is still the keyboard (fix round 1, #2).
    vv.offsetTop = 398;
    await fire("scroll");
    expect(shell().style.top).toBe("398px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    vv.height = 874;
    vv.offsetTop = 0;
    await fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().style.height).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });

  it("paired and repeated events write once before the next paint, and an unchanged frame is not written again (fix round 1)", async () => {
    render(<Shell />);
    const writes = [];
    const watcher = new MutationObserver((records) => writes.push(...records));
    watcher.observe(shell(), { attributes: true });
    // The keyboard opens: resize and scroll arrive together, twice — nothing is written until the frame.
    vv.height = 520;
    for (let i = 0; i < 2; i += 1) {
      listeners.resize.forEach((fn) => fn());
      listeners.scroll.forEach((fn) => fn());
    }
    expect(shell().style.height).toBe("");
    await frame();
    await act(() => Promise.resolve());
    expect(shell().style.height).toBe("520px");
    // Four events, one application: the frame's properties, each once.
    const once = writes.filter((r) => r.attributeName === "style").length;
    expect(once).toBeGreaterThan(0);
    expect(once).toBeLessThanOrEqual(6);
    expect(writes.filter((r) => r.attributeName === "data-frame")).toHaveLength(1);
    // The same frame again: nothing written.
    await fire("resize");
    await fire("scroll");
    await act(() => Promise.resolve());
    expect(writes.filter((r) => r.attributeName === "style").length).toBe(once);
    watcher.disconnect();
  });

  it("a pinch-zoomed page leaves the shell alone (no counter-scale of the whole app)", async () => {
    render(<Shell />);
    Object.assign(vv, { scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 });
    await fire("resize");
    expect(shell().style.transform).toBe("");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
  });

  it("Android, the window resized by the keyboard (resizes-content): the visible part is all of it, nothing is written", async () => {
    render(<Shell />);
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 538 });
    vv.height = 538;
    await fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });

  it("Android, only the visual viewport shrunk (Chrome's default resizes-visual): framed like iOS, keyboard marked (fix round 1, #1)", async () => {
    render(<Shell />);
    vv.height = 538;
    await fire("resize");
    expect(shell().style.position).toBe("fixed");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("538px");
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
  });
});
