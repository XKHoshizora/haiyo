// A message list whose box changed size (ui/listFollow.js): at its end it goes to its end, nudged when it grew (Safari, 2026-12-05: the keyboard closed, the
// list grew and its messages did not move); scrolled up, its first rows stay.
import { describe, expect, it } from "vitest";
import { afterListResize, listGeometry } from "../src/ui/listFollow.js";

// A list of 3000px of messages: 600px high with the keyboard closed, 340px with it up.
const OPEN = { top: 2660, height: 3000, client: 340 };

describe("afterListResize", () => {
  it("the keyboard closes on a list at its newest message: the end of the taller box, nudged (a real change of position) — even if the engine already clamped", () => {
    expect(afterListResize(OPEN, { top: 2660, height: 3000, client: 600 }, true)).toEqual({ top: 2400, end: true, nudge: true });
    expect(afterListResize(OPEN, { top: 2400, height: 3000, client: 600 }, true)).toEqual({ top: 2400, end: true, nudge: true });
  });

  it("at its end by the last reading though not marked following (a stray scroll): still its end", () => {
    expect(afterListResize(OPEN, { top: 2400, height: 3000, client: 600 }, false)).toEqual({ top: 2400, end: true, nudge: true });
  });

  it("the keyboard opens on a list at its newest message: the end of the shorter box, no nudge (the position changes by itself)", () => {
    expect(afterListResize({ top: 2400, height: 3000, client: 600 }, { top: 2400, height: 3000, client: 340 }, true)).toEqual({ top: 2660, end: true, nudge: false });
  });

  it("scrolled up: nothing written, its first rows stay where they were — open or close", () => {
    const up = { top: 1200, height: 3000, client: 340 };
    expect(afterListResize(up, { top: 1200, height: 3000, client: 600 }, false)).toBeNull();
    expect(afterListResize({ top: 1200, height: 3000, client: 600 }, { top: 1200, height: 3000, client: 340 }, false)).toBeNull();
  });

  it("scrolled up by less than the growth: the taller box cannot hold that position — its end, nudged", () => {
    expect(afterListResize({ top: 2500, height: 3000, client: 340 }, { top: 2500, height: 3000, client: 600 }, false)).toEqual({ top: 2400, end: true, nudge: true });
  });

  it("no earlier reading, or a hidden list's (client 0): no growth known, so no nudge; a list not following is left alone", () => {
    expect(afterListResize(null, { top: 0, height: 3000, client: 600 }, true)).toEqual({ top: 2400, end: true, nudge: false });
    expect(afterListResize({ top: 0, height: 0, client: 0 }, { top: 300, height: 3000, client: 600 }, false)).toBeNull();
    expect(afterListResize(null, { top: 300, height: 3000, client: 600 }, false)).toBeNull();
  });

  it("a list shorter than its box: the end is 0, never nudged below it", () => {
    expect(afterListResize({ top: 0, height: 340, client: 340 }, { top: 0, height: 600, client: 600 }, true)).toEqual({ top: 0, end: true, nudge: false });
  });

  it("listGeometry reads scrollTop, scrollHeight and clientHeight", () => {
    expect(listGeometry({ scrollTop: 5, scrollHeight: 50, clientHeight: 20 })).toEqual({ top: 5, height: 50, client: 20 });
  });
});
