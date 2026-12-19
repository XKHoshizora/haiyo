// @vitest-environment jsdom
// The sign-in layer over exactly what is visible: AuthPage follows window.visualViewport by writing the layer's style directly (no React state per
// event), for the keyboard (a visual viewport shorter than the window, panned by the browser) and for a pinch-zoomed page; every screen that uses
// `.auth-page` (the cards, Loading, the crash fallback) has the same layer.
import { setupViewport } from "./viewport.js";
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AuthPage } from "../src/ui/AuthPage.jsx";
import { ChunkBoundary } from "../src/ui/ChunkBoundary.jsx";
import { Loading } from "../src/auth/screens.jsx";
import { layerStyleFor } from "../src/ui/visualViewport.js";

const viewport = setupViewport();
const { listeners, frame, fire } = viewport;
const layer = () => document.querySelector(".auth-page");

describe("layerStyleFor", () => {
  it("is nothing when the visible part is the whole window (the stylesheet's inset 0)", () => {
    expect(layerStyleFor(viewport.vv, 874)).toBeNull();
  });
  it("the keyboard: as high as what is left, where the visible part starts", () => {
    expect(layerStyleFor({ ...viewport.vv, height: 420 }, 874)).toMatchObject({ position: "fixed", top: 0, height: 420 });
    expect(layerStyleFor({ ...viewport.vv, height: 420, offsetTop: 120 }, 874)).toMatchObject({ top: 120, height: 420 });
  });
  it("a pinch-zoomed page: the zoom-aware box (shrunk back by the scale), never the keyboard's frame", () => {
    const zoomed = layerStyleFor({ ...viewport.vv, scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 }, 874);
    expect(zoomed).toMatchObject({ left: 100, top: 200, transform: "scale(0.5)" });
  });
});

describe("AuthPage on a faked visualViewport", () => {
  it("with the keyboard up its box is the visible part; resize and scroll events move it, and it returns to the full window when the keyboard goes", async () => {
    let renders = 0;
    const Counted = () => {
      renders += 1;
      return <p>内容</p>;
    };
    render(
      <AuthPage>
        <Counted />
      </AuthPage>,
    );
    expect(layer().style.height).toBe("");
    const before = renders;
    viewport.vv.height = 420;
    await fire("resize");
    expect(layer().style.position).toBe("fixed");
    expect(layer().style.height).toBe("420px");
    expect(layer().style.top).toBe("0px");
    expect(layer().hasAttribute("data-frame")).toBe(true);
    viewport.vv.offsetTop = 120;
    await fire("scroll");
    expect(layer().style.top).toBe("120px");
    viewport.vv.height = 874;
    viewport.vv.offsetTop = 0;
    await fire("resize");
    expect(layer().style.height).toBe("");
    expect(layer().style.top).toBe("");
    expect(layer().hasAttribute("data-frame")).toBe(false);
    // The events wrote the style directly: the page below was not rendered again for any of them.
    expect(renders).toBe(before);
  });

  it("a rotation (window resize, orientationchange) recomputes it: a stale frame cannot survive it", async () => {
    render(<AuthPage>x</AuthPage>);
    viewport.vv.height = 300;
    await fire("resize");
    expect(layer().style.height).toBe("300px");
    // Rotated: the window's own size changes and the visual viewport is the whole window again — its events may not come before the window's.
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 402 });
    Object.assign(viewport.vv, { width: 874, height: 402 });
    window.dispatchEvent(new Event("orientationchange"));
    await frame();
    expect(layer().style.height).toBe("");
    expect(layer().hasAttribute("data-frame")).toBe(false);
    viewport.vv.height = 200;
    window.dispatchEvent(new Event("resize"));
    await frame();
    expect(layer().style.height).toBe("200px");
  });

  it("a pinch-zoomed page gets the zoom-aware box; the listeners go with the page", async () => {
    render(<AuthPage>x</AuthPage>);
    Object.assign(viewport.vv, { scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 });
    await fire("resize");
    expect(layer().style.transform).toBe("scale(0.5)");
    expect(layer().style.left).toBe("100px");
    cleanup();
    expect(listeners.resize?.size ?? 0).toBe(0);
    expect(listeners.scroll?.size ?? 0).toBe(0);
    const removed = vi.spyOn(window, "removeEventListener");
    render(<AuthPage>y</AuthPage>);
    cleanup();
    expect(removed.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["resize", "orientationchange"]));
  });
});

describe("every screen on the layer", () => {
  it("the loading line and the crash fallback are on the same layer, each a single centred child (the stylesheet centres whatever single child it has)", () => {
    render(<Loading />);
    expect(layer().tagName).toBe("MAIN");
    expect(layer().children).toHaveLength(1);
    cleanup();
    const Boom = () => {
      throw new Error("boom");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <ChunkBoundary reload={() => {}}>
        <Boom />
      </ChunkBoundary>,
    );
    expect(layer().children).toHaveLength(1);
    expect(layer().firstElementChild.classList.contains("auth-stack")).toBe(true);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeTruthy();
    expect(layer().firstElementChild.contains(screen.getByRole("button", { name: "刷新页面" }))).toBe(true);
  });
});
