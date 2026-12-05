import { describe, expect, it } from "vitest";
import { KEYBOARD_MIN_PX, LIFT_BOTTOM, LIFT_TOP, boxFor, composerFrameFor, frameFor, keyboardCycleOf, liftOffset, nextClosedLayout, paddingDropped, screenFrameFor, sheetFrameFor } from "../src/ui/visualViewport.js";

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

describe("screenFrameFor: for any field but the chat's composer the app's shell is the visible part, so the keyboard never pushes the shell's first row off screen", () => {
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

// Design 3 (fix-kbd3-design.md): the composer's path. The numbers: an iPhone 17 Pro's 874pt window, its letters keyboard 336pt (538 left), with the
// candidate bar 380pt (494 left); the composer's box at its foot (top 770, 64 high).
describe("liftOffset: the opening tap paints the composer where the keyboard will not be", () => {
  it("its top a third of the visible height down", () => {
    expect(liftOffset({ top: 770, height: 64 }, 874)).toBe(770 - Math.round(874 / 3));
    // (Then: top 291, bottom 355 — far above the keyboard's top edge at 538.)
    const n = liftOffset({ top: 770, height: 64 }, 874);
    expect(770 - n + 64).toBeLessThan(874 - 336);
  });

  it("a box drawn tall (its 360px at most) is lifted until its bottom is at the middle: the caret at its end is above the keyboard too", () => {
    const n = liftOffset({ top: 470, height: 360 }, 874);
    expect(470 - n + 360).toBeLessThanOrEqual(874 / 2 + 0.5);
    expect(470 - n).toBeGreaterThanOrEqual(0);
  });

  it("never above the screen's top; nothing when the box is in the upper part already; the visible height now (a keyboard already up)", () => {
    expect(liftOffset({ top: 600, height: 700 }, 874)).toBe(600);
    expect(liftOffset({ top: 100, height: 64 }, 874)).toBe(0);
    expect(liftOffset({ top: 430, height: 64 }, 538)).toBe(430 - Math.round(538 / 3));
  });

  it("fix round 1 #7: a panned visible part (a keyboard already up) — the target is inside it, never above its top", () => {
    // Visible 336–874 (538 high): the box goes a third down from 336, not from the page's top (which is off screen).
    expect(liftOffset({ top: 1100, height: 64 }, 538, 336)).toBe(1100 - (336 + Math.round(538 / 3)));
    expect(liftOffset({ top: 400, height: 64 }, 538, 336)).toBe(0);
  });

  it("the fractions are the design's: a third down, the bottom no lower than the middle", () => {
    expect(LIFT_TOP).toBeCloseTo(1 / 3);
    expect(LIFT_BOTTOM).toBe(0.5);
  });
});

describe("composerFrameFor: while the composer has the focus the shell keeps top 0 and only its height follows the visible part", () => {
  const whole = { scale: 1, offsetLeft: 0, offsetTop: 0, width: 402, height: 874 };

  it("the keyboard up: top 0, the visible height, the padding dropped", () => {
    expect(composerFrameFor({ ...whole, height: 538 }, 874, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 538, keyboard: true });
    expect(composerFrameFor({ ...whole, height: 494 }, 874, 874)).toMatchObject({ top: 0, height: 494 });
  });

  it("offsetTop positions nothing: a page panned by a reveal (or by Chrome scrolling to the field) leaves the top at 0", () => {
    for (const offsetTop of [0, 120, 336, 380]) expect(composerFrameFor({ ...whole, height: 538, offsetTop }, 874, 874)).toMatchObject({ top: 0, left: 0, height: 538 });
    expect(composerFrameFor({ ...whole, offsetLeft: 30, height: 538 }, 874, 874).left).toBe(0);
  });

  it("dark re-land, item 3(c): the visible height at every reading, by any amount — no threshold for the frame", () => {
    expect(composerFrameFor({ ...whole, height: 873.5 }, 874, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 873.5, keyboard: false });
    expect(composerFrameFor({ ...whole, height: 860 }, 874, 874)).toMatchObject({ top: 0, height: 860 });
    // Nothing shrank (a desktop, a hardware keyboard, the instant of the focus): the frame is the whole height — the stylesheet's box, written.
    expect(composerFrameFor(whole, 874, 874)).toMatchObject({ top: 0, height: 874, keyboard: false });
    expect(composerFrameFor({ ...whole, width: 1280, height: 860 }, 860, 860)).toMatchObject({ width: 1280, height: 860, keyboard: false });
  });

  it("where the layout itself resizes (a web view sized to the keyboard, Android resizes-content): the visible height, never taller than the layout; the padding by the rule", () => {
    expect(composerFrameFor({ ...whole, height: 538 }, 538, 874)).toEqual({ position: "fixed", inset: "auto", left: 0, top: 0, width: 402, height: 538, keyboard: true });
    // The web view's root is short before its visual viewport says so (follow-up 2): the layout's height, not the stale visible one.
    expect(composerFrameFor(whole, 538, 874)).toMatchObject({ top: 0, height: 538, keyboard: true });
  });

  it("a pinch-zoomed page, or none: nothing (the stylesheet's box)", () => {
    expect(composerFrameFor({ ...whole, scale: 2, width: 201, height: 269 }, 874, 874)).toBeNull();
    expect(composerFrameFor(null, 874, 874)).toBeNull();
  });
});

describe("paddingDropped: the home indicator's 34pt go while the keyboard is the shell's bottom", () => {
  it("visible part shorter than the layout viewport, or the layout viewport shrank since the focus", () => {
    expect(paddingDropped(538, 874, 874)).toBe(true);
    expect(paddingDropped(538, 538, 874)).toBe(true);
    expect(paddingDropped(874, 874, 874)).toBe(false);
    // A sub-pixel difference is not a keyboard.
    expect(paddingDropped(873.5, 874, 874)).toBe(false);
    // The layout grew back past where it was (a rotation to portrait): not dropped.
    expect(paddingDropped(874, 874, 402)).toBe(false);
  });
});

describe("fix round 1 #5 nextClosedLayout: the layout's keyboard-closed height, kept per width across focus transfers", () => {
  it("the first reading is taken; a larger one or a toolbar's small change replaces it; one a keyboard shorter (a web view still short after a dismissal) does not", () => {
    expect(nextClosedLayout(undefined, 874)).toBe(874);
    expect(nextClosedLayout(874, 900)).toBe(900);
    expect(nextClosedLayout(874, 820)).toBe(820);
    expect(nextClosedLayout(874, 538)).toBe(874);
    expect(nextClosedLayout(874, 874 - KEYBOARD_MIN_PX)).toBe(874);
  });
});

describe("keyboardCycleOf:did this keyboard cycle resize the layout viewport (then the lift is skipped next time)?", () => {
  const cycle = { layoutAtFocus: 874, minLayout: 874, visualAtFocus: 874, minVisual: 874, zoomed: false, rotated: false };

  it("iOS, Android resizes-visual: only the visual viewport shrank — 'visual'", () => {
    expect(keyboardCycleOf({ ...cycle, minVisual: 538 })).toBe("visual");
  });

  it("a web view sized to the keyboard, Android resizes-content: both shrank — 'layout'", () => {
    expect(keyboardCycleOf({ ...cycle, minLayout: 538, minVisual: 538 })).toBe("layout");
  });

  it("unchanged geometry (a hardware or floating keyboard, a desktop), a toolbar's small change, a zoom or a rotation: unclassified", () => {
    expect(keyboardCycleOf(cycle)).toBeNull();
    expect(keyboardCycleOf({ ...cycle, minVisual: 874 - KEYBOARD_MIN_PX + 1 })).toBeNull();
    expect(keyboardCycleOf({ ...cycle, minVisual: 874 - KEYBOARD_MIN_PX })).toBe("visual");
    expect(keyboardCycleOf({ ...cycle, minLayout: 538, minVisual: 538, zoomed: true })).toBeNull();
    expect(keyboardCycleOf({ ...cycle, minLayout: 402, minVisual: 402, rotated: true })).toBeNull();
    expect(keyboardCycleOf(null)).toBeNull();
  });
});
