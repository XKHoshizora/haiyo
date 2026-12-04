// @vitest-environment jsdom
// The app's shell on a faked visualViewport (AppShell.jsx uses `useVisibleLayer(ref, screenFrameFor)`): with the iOS keyboard up it is fixed to the visible
// part — its top, its height — and marked `data-keyboard`; panned, it follows; a pinch zoom or the keyboard gone leaves the stylesheet's own box.
import React, { useRef } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { screenFrameFor, useVisibleLayer } from "../src/ui/visualViewport.js";

let vv;
const listeners = {};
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
const fire = (type) => act(() => listeners[type]?.forEach((fn) => fn()));

function Shell() {
  const ref = useRef(null);
  useVisibleLayer(ref, screenFrameFor);
  return (
    <div className="app" ref={ref}>
      <header className="chat-head">对话</header>
    </div>
  );
}
const shell = () => document.querySelector(".app");

describe("the app's shell follows the visible part", () => {
  it("keyboard up: fixed to the visible part and marked; panned: it follows; the keyboard gone: the stylesheet's box again", () => {
    render(<Shell />);
    expect(shell().getAttribute("style")).toBeNull();
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
    vv.height = 520;
    fire("resize");
    expect(shell().style.position).toBe("fixed");
    expect(shell().style.top).toBe("0px");
    expect(shell().style.height).toBe("520px");
    expect(shell().style.width).toBe("402px");
    expect(shell().hasAttribute("data-frame")).toBe(true);
    expect(shell().hasAttribute("data-keyboard")).toBe(true);
    // The candidate bar takes 44px more.
    vv.height = 476;
    fire("resize");
    expect(shell().style.height).toBe("476px");
    // Safari pans the visible part down to the field: the shell's top is where the visible part now starts.
    vv.offsetTop = 398;
    fire("scroll");
    expect(shell().style.top).toBe("398px");
    vv.height = 874;
    vv.offsetTop = 0;
    fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().style.height).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });

  it("a pinch-zoomed page leaves the shell alone (no counter-scale of the whole app)", () => {
    render(<Shell />);
    Object.assign(vv, { scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 });
    fire("resize");
    expect(shell().style.transform).toBe("");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-frame")).toBe(false);
  });

  it("a window resized with the keyboard (Android Chrome): the visible part is all of it, nothing is written", () => {
    render(<Shell />);
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 520 });
    vv.height = 520;
    fire("resize");
    expect(shell().style.position).toBe("");
    expect(shell().hasAttribute("data-keyboard")).toBe(false);
  });
});
