import { describe, expect, it } from "vitest";
import { boxFor, frameFor, screenFrameFor, sheetFrameFor } from "../src/ui/visualViewport.js";

describe("boxFor: the box a fixed layer takes to cover exactly what the person sees", () => {
  it("is nothing while the page is not zoomed and not moved (inset: 0 already does)", () => {
    expect(boxFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 874 })).toBeNull();
    expect(boxFor(null)).toBeNull();
  });

  it("a page pinched to 2x: the layer sits where the visible part is, as large as the layout viewport, shrunk back to its size", () => {
    // The visible part is 201 × 437 CSS px of a 402 × 874 layout viewport, starting at (100, 200).
    const box = boxFor({ scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 });
    expect(box).toEqual({ position: "fixed", inset: "auto", left: 100, top: 200, width: 402, height: 874, transform: "scale(0.5)", transformOrigin: "0 0" });
    // What it covers on screen: its size after the scale is the visible part's.
    expect(box.width * 0.5).toBe(201);
    expect(box.height * 0.5).toBe(437);
  });

  it("not zoomed but moved (Safari's toolbar, the keyboard): the layer follows the visible part", () => {
    const box = boxFor({ scale: 1, offsetLeft: 0, offsetTop: 54, width: 402, height: 780 });
    expect(box).toMatchObject({ left: 0, top: 54, width: 402, height: 780, transform: "scale(1)" });
  });

  it("a scale a hair off 1 (rounding) counts as 1", () => {
    expect(boxFor({ scale: 1.004, offsetLeft: 0, offsetTop: 0, width: 400.4, height: 870 })).toBeNull();
  });
});

describe("frameFor: the layer that is exactly the visible part, the keyboard's shrinking of it included", () => {
  it("is nothing while the visible part is the whole window (the stylesheet's inset: 0 does it)", () => {
    expect(frameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 874 }, 874)).toBeNull();
    expect(frameFor(null, 874)).toBeNull();
  });

  it("with the keyboard up the layer is as high as what is left of the screen, where the visible part starts", () => {
    expect(frameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 520 }, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 520 });
    // Panned down by the browser to show the focused field.
    expect(frameFor({ scale: 1, offsetLeft: 0, offsetTop: 120, width: 402, height: 520 }, 874)).toMatchObject({ top: 120, height: 520 });
  });
});

describe("sheetFrameFor: a bottom sheet that stands on the visible part, above the keyboard", () => {
  it("with no keyboard: 72% of the screen up to 560px, on the bottom edge, the home indicator's room kept", () => {
    expect(sheetFrameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 874 }, 874)).toEqual({ height: 560, bottom: 0, keyboard: false });
    expect(sheetFrameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 360, height: 640 }, 640)).toEqual({ height: 461, bottom: 0, keyboard: false });
  });

  it("with the keyboard up: it stands on the keyboard's top edge and is at most 72% of what is left; the keyboard needs no home-indicator room", () => {
    expect(sheetFrameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 520 }, 874)).toEqual({ height: 374, bottom: 354, keyboard: true });
    // The browser panned the page down to show the field: the sheet follows the visible part.
    expect(sheetFrameFor({ scale: 1, offsetLeft: 0, offsetTop: 100, width: 402, height: 520 }, 874)).toEqual({ height: 374, bottom: 254, keyboard: true });
  });

  it("given what the content needs, it is that tall (every row shown) up to 85% of the visible part; more content than that: the cap, so the list is cut and scrolls", () => {
    const vv = { scale: 1, offsetLeft: 0, offsetTop: 0, width: 430, height: 932 };
    expect(sheetFrameFor(vv, 932, 600)).toEqual({ height: 600, bottom: 0, keyboard: false });
    expect(sheetFrameFor(vv, 932, 1400)).toEqual({ height: 792, bottom: 0, keyboard: false });
    expect(sheetFrameFor(vv, 932, 120).height).toBe(200);
    // With the keyboard up the cap is of what is left.
    expect(sheetFrameFor({ ...vv, height: 520 }, 932, 1400)).toEqual({ height: 442, bottom: 412, keyboard: true });
  });

  it("never less than a few rows, and nothing without a visual viewport (the stylesheet's own height then)", () => {
    expect(sheetFrameFor({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 200 }, 874).height).toBe(200);
    expect(sheetFrameFor(null, 874)).toBeNull();
  });
});

describe("screenFrameFor: the app's shell is the visible part, so the iOS keyboard shortens the list and never pushes the chat's header off screen", () => {
  const whole = { scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 874 };

  it("is nothing while the visible part is the whole window: a desktop, Android Chrome (its layout viewport shrinks with the keyboard), no keyboard", () => {
    expect(screenFrameFor(whole, 874)).toBeNull();
    // Android resizes the window itself: the visible part is still all of it.
    expect(screenFrameFor({ ...whole, height: 520 }, 520)).toBeNull();
    expect(screenFrameFor(null, 874)).toBeNull();
  });

  it("the keyboard up (iOS: the window keeps its height, the visual viewport shrinks): as high as what is left, at its top, keyboard marked", () => {
    expect(screenFrameFor({ ...whole, height: 520 }, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 520, keyboard: true });
  });

  it("Safari panned the visible part down to the focused field (or the page was scrolled before the focus): the frame starts where the visible part does", () => {
    expect(screenFrameFor({ ...whole, offsetTop: 120, height: 520 }, 874)).toMatchObject({ top: 120, height: 520, keyboard: true });
  });

  it("the keyboard is told by the visible height it took, however far the page is panned (fix round 1, #2): panned by the whole keyboard is still keyboard", () => {
    // 874 window, 520 visible, panned 354: the visible part's bottom is the window's bottom, yet 354px are the keyboard's.
    expect(screenFrameFor({ ...whole, offsetTop: 354, height: 520 }, 874)).toMatchObject({ top: 354, height: 520, keyboard: true });
    for (const pan of [0, 1, 200, 353.5, 354]) expect(screenFrameFor({ ...whole, offsetTop: pan, height: 520 }, 874).keyboard, `pan ${pan}`).toBe(true);
    // Panned with nothing taken (the browser moved the visible part, no keyboard): framed, but no keyboard.
    expect(screenFrameFor({ ...whole, offsetTop: 40 }, 874)).toMatchObject({ top: 40, height: 874, keyboard: false });
  });

  it("both Android modes (fix round 1, #1): the window resized by the keyboard is the whole visible part — nothing; only the visual viewport shrunk (Chrome's default overlay) — framed like iOS", () => {
    // `interactive-widget=resizes-content` (or an older Chrome): innerHeight is cut with the visual viewport.
    expect(screenFrameFor({ ...whole, height: 538 }, 538)).toBeNull();
    // Chrome ≥108's default `resizes-visual`: the layout viewport keeps its height, the visual one shrinks (Chrome may scroll it to the field too).
    expect(screenFrameFor({ ...whole, height: 538 }, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 538, keyboard: true });
    expect(screenFrameFor({ ...whole, offsetTop: 336, height: 538 }, 874)).toMatchObject({ top: 336, height: 538, keyboard: true });
  });

  it("the keyboard changes height (the emoji keyboard, an IME's candidate bar): the frame follows it", () => {
    expect(screenFrameFor({ ...whole, height: 476 }, 874)).toMatchObject({ top: 0, height: 476 });
    expect(screenFrameFor({ ...whole, height: 431.5 }, 874)).toMatchObject({ top: 0, height: 431.5 });
  });

  it("a pinch-zoomed page is the person's own zoom: nothing (the whole app is never counter-scaled)", () => {
    expect(screenFrameFor({ ...whole, scale: 2, offsetLeft: 100, offsetTop: 200, width: 201, height: 437 }, 874)).toBeNull();
  });
});
