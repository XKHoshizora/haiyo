// Pictures in chat, the wait: the dot patterns behind a picture being drawn (ui/dotField.js), the timing of its box and its stage line
// (ui/pictureTiming.js, pages/AgentChatBits.jsx), whether the picture that lands shows through the dots — and that the stylesheet and the
// owner's standalone demo say what the code says.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_PATTERN, DOT_GAP, PATTERNS, REVEAL_CURVE, REVEAL_MS, cubicBezier, dotAway, dotGrid, drawDots, revealEase, valueNoise } from "../src/ui/dotField.js";
import {
  ARRIVE_FADE_MS,
  PICTURE_BOX_AFTER_MS,
  PICTURE_BOX_LEAVE_MS,
  PICTURE_USUAL_MS,
  PICTURE_WATCHED_MS,
  SITE_PICTURE,
  pictureArrives,
  pictureStage,
  waitBoxSize,
} from "../src/ui/pictureTiming.js";
import { parseCss, read, rulesFor } from "./css-rules.js";

/** Places across the box, the edges and corners included, and a little outside it. */
const PLACES = [];
for (let i = -1; i <= 11; i += 1) for (let j = -1; j <= 11; j += 1) PLACES.push([i / 10, j / 10]);
/** Times from the page's first frame to days into a long session, and a fraction of a second apart. */
const TIMES = [0, 0.016, 0.5, 1, 2.75, 3, 4, 7.3, 60, 3600, 86_400.123];

describe("the patterns", () => {
  for (const [name, pattern] of Object.entries(PATTERNS)) {
    it(`${name}: a value in [0, 1] at every place and time, the same for the same arguments`, () => {
      for (const t of TIMES) {
        for (const [u, v] of PLACES) {
          const value = pattern(u, v, t);
          expect(Number.isFinite(value)).toBe(true);
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
          expect(pattern(u, v, t)).toBe(value);
        }
      }
    });

    it(`${name}: it moves with time, and is not flat across the box`, () => {
      const at = (t) => PLACES.map(([u, v]) => pattern(u, v, t));
      const now = at(10);
      expect(at(11)).not.toEqual(now);
      expect(Math.max(...now) - Math.min(...now)).toBeGreaterThan(0.2);
    });
  }

  it("there are three, by the names the component takes: band (the default, the owner's choice after the demo), breath, ripple", () => {
    expect(Object.keys(PATTERNS)).toEqual(["band", "breath", "ripple"]);
    expect(DEFAULT_PATTERN).toBe("band");
  });

  it("breath reads at a glance (owner, after the demo): across a frame its dots go from nearly nothing to large and solid — the others keep their dots", () => {
    const grid = dotGrid(280, 280);
    const frames = [];
    for (let t = 0; t < 120; t += 0.37) {
      const ctx = countingContext();
      drawDots(ctx, grid, { pattern: PATTERNS.breath, t, color: "black" });
      const values = grid.dots.map((d) => PATTERNS.breath(d.u, d.v, t));
      frames.push({
        radius: Math.max(...ctx.arcs) - Math.min(...ctx.arcs),
        largest: Math.max(...ctx.arcs),
        alpha: Math.max(...ctx.alphas) - Math.min(...ctx.alphas),
        strong: values.filter((x) => x > 0.85).length / values.length,
      });
    }
    const mean = (key) => frames.reduce((sum, f) => sum + f[key], 0) / frames.length;
    // (Before the owner's note: 2.75 px, 0.64 and 4 % of the dots.)
    expect(mean("radius")).toBeGreaterThan(4);
    expect(mean("alpha")).toBeGreaterThan(0.8);
    expect(mean("strong")).toBeGreaterThan(0.15);
    // Its largest dots never touch: two side by side leave room between them.
    for (const f of frames) expect(f.largest).toBeLessThan(DOT_GAP / 2);
    expect(PATTERNS.band.dots).toBeUndefined();
    expect(PATTERNS.ripple.dots).toBeUndefined();
  });

  it("the noise is in [0, 1), smooth, and the same for the same point and seed", () => {
    for (let x = -3; x <= 3; x += 0.37) {
      for (let y = -3; y <= 3; y += 0.41) {
        const n = valueNoise(x, y, 7);
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThan(1);
        expect(valueNoise(x, y, 7)).toBe(n);
        // (Smooth: a step of a hundredth of a cell moves it little.)
        expect(Math.abs(valueNoise(x + 0.01, y, 7) - n)).toBeLessThan(0.05);
      }
    }
    expect(valueNoise(0.5, 0.5, 1)).not.toBe(valueNoise(0.5, 0.5, 2));
  });
});

describe("the grid", () => {
  it("a square lattice DOT_GAP apart, centred, every dot once — 20 × 20 in the 280 px box", () => {
    const grid = dotGrid(280, 280);
    expect(grid.dots).toHaveLength(400);
    const xs = [...new Set(grid.dots.map((d) => d.x))];
    expect(xs[1] - xs[0]).toBe(DOT_GAP);
    expect(xs[0]).toBeCloseTo(280 - xs[xs.length - 1], 6);
  });

  it("each dot's place, distance from the middle and vignette are in range; the edge dimmer than the middle", () => {
    const grid = dotGrid(280, 187);
    for (const dot of grid.dots) {
      for (const k of ["u", "v", "d", "edge"]) {
        expect(dot[k]).toBeGreaterThanOrEqual(0);
        expect(dot[k]).toBeLessThanOrEqual(1);
      }
    }
    const corner = grid.dots[0];
    const middle = grid.dots.reduce((best, d) => (d.d < best.d ? d : best));
    expect(corner.edge).toBeLessThan(middle.edge);
    expect(middle.edge).toBeCloseTo(1, 9);
  });

  it("an empty box has one dot and draws without failing", () => {
    expect(dotGrid(0, 0).dots).toHaveLength(1);
  });
});

/** A 2D context that only counts what is drawn. */
function countingContext() {
  const ctx = { arcs: [], alphas: [], globalAlpha: 1, fillStyle: "" };
  ctx.setTransform = () => {};
  ctx.clearRect = () => {};
  ctx.beginPath = () => {};
  ctx.arc = (x, y, r) => ctx.arcs.push(r);
  ctx.fill = () => ctx.alphas.push(ctx.globalAlpha);
  return ctx;
}

describe("a frame and the reveal", () => {
  it("one value per dot per frame: every dot drawn once, its radius and opacity in range", () => {
    const grid = dotGrid(280, 280);
    let calls = 0;
    const pattern = (u, v, t) => {
      calls += 1;
      return PATTERNS.breath(u, v, t);
    };
    const ctx = countingContext();
    drawDots(ctx, grid, { pattern, t: 12.5, color: "rgb(91, 79, 214)", dpr: 2 });
    expect(calls).toBe(grid.dots.length);
    expect(ctx.arcs).toHaveLength(grid.dots.length);
    for (const r of ctx.arcs) expect(r).toBeGreaterThan(0);
    for (const r of ctx.arcs) expect(r).toBeLessThan(DOT_GAP / 2);
    for (const a of ctx.alphas) expect(a).toBeGreaterThan(0);
    for (const a of ctx.alphas) expect(a).toBeLessThanOrEqual(1);
    expect(ctx.globalAlpha).toBe(1);
  });

  it("the dots leave from the middle out, and are all gone at the reveal's end", () => {
    expect(dotAway(0, 0)).toBe(0);
    expect(dotAway(0.2, 0)).toBeGreaterThan(dotAway(0.2, 1));
    expect(dotAway(1, 0)).toBe(1);
    expect(dotAway(1, 1)).toBe(1);
    const ctx = countingContext();
    drawDots(ctx, dotGrid(280, 280), { pattern: PATTERNS.ripple, t: 3, color: "black", away: 1 });
    expect(ctx.arcs).toHaveLength(0);
  });

  it("the curve is the CSS one: cubic-bezier(0.16, 1, 0.3, 1), from 0 to 1 without going back", () => {
    expect(REVEAL_CURVE).toEqual([0.16, 1, 0.3, 1]);
    let last = 0;
    for (let x = 0; x <= 1.0001; x += 0.01) {
      const y = revealEase(x);
      expect(y).toBeGreaterThanOrEqual(last - 1e-9);
      expect(y).toBeLessThanOrEqual(1);
      last = y;
    }
    expect(revealEase(0)).toBe(0);
    expect(revealEase(1)).toBe(1);
    // Fast out of the box: more than four fifths of the way at a third of the time.
    expect(revealEase(1 / 3)).toBeGreaterThan(0.8);
    // A curve with a known answer: the straight one.
    const linear = cubicBezier(1 / 3, 1 / 3, 2 / 3, 2 / 3);
    for (const x of [0.1, 0.25, 0.5, 0.9]) expect(linear(x)).toBeCloseTo(x, 5);
    // `ease` at its middle, as browsers compute it.
    expect(cubicBezier(0.25, 0.1, 0.25, 1)(0.5)).toBeCloseTo(0.8024, 3);
  });

  it("the reveal lasts 1.2–1.4 s", () => {
    expect(REVEAL_MS).toBeGreaterThanOrEqual(1200);
    expect(REVEAL_MS).toBeLessThanOrEqual(1400);
  });
});

describe("the box and its line", () => {
  it("the box takes the site picture's shape (a square by default) at a picture's size: 280 × 280 with columns, smaller on a phone", () => {
    expect(SITE_PICTURE).toEqual({ width: 1024, height: 1024 });
    expect(waitBoxSize(1440)).toEqual({ width: 280, height: 280, cropped: false });
    const phone = waitBoxSize(375);
    expect(phone.width).toBe(phone.height);
    expect(phone.width).toBeLessThan(280);
  });

  it("the line's stage: drawing as usual until the usual 30 s, then taking longer (its words: tests/picture-wait-chat.test.jsx)", () => {
    expect(PICTURE_USUAL_MS).toBe(30_000);
    expect(pictureStage(0)).toBe("usual");
    expect(pictureStage(12_000)).toBe("usual");
    expect(pictureStage(29_999)).toBe("usual");
    expect(pictureStage(30_000)).toBe("long");
    expect(pictureStage(600_000)).toBe("long");
  });

  it("the box shows after a second of drawing; the watched rule is 300 ms", () => {
    expect(PICTURE_BOX_AFTER_MS).toBe(1000);
    expect(PICTURE_WATCHED_MS).toBe(300);
  });
});

describe("animate or not", () => {
  const NOW = 1_000_000;
  const base = { picture: true, seq: 5, since: 4, boxAt: NOW - 20_000, now: NOW };

  it("the reply of the run whose box was watched, carrying a picture: it shows through the dots", () => {
    expect(pictureArrives(base)).toBe(true);
    expect(pictureArrives({ ...base, boxAt: NOW - PICTURE_WATCHED_MS })).toBe(true);
  });

  it("a box shown under 300 ms, or never shown: the picture is simply there", () => {
    expect(pictureArrives({ ...base, boxAt: NOW - PICTURE_WATCHED_MS + 1 })).toBe(false);
    expect(pictureArrives({ ...base, boxAt: null })).toBe(false);
  });

  it("a reply without a picture, or a message of history (not after the run's start), never animates", () => {
    expect(pictureArrives({ ...base, picture: false })).toBe(false);
    expect(pictureArrives({ ...base, seq: 4 })).toBe(false);
    expect(pictureArrives({ ...base, seq: 2 })).toBe(false);
    expect(pictureArrives({ ...base, since: null })).toBe(false);
    expect(pictureArrives({ ...base, seq: undefined })).toBe(false);
  });
});

describe("what the stylesheet and the demo say", () => {
  const css = read("src/styles.css");
  const rules = parseCss(css);

  it("the picture's arrival lasts REVEAL_MS on REVEAL_CURVE, and a plain ARRIVE_FADE_MS fade under reduced motion", () => {
    const [arrive] = rulesFor(rules, '.attachment-image[data-arrival="revealing"] img', null);
    expect(arrive.decl.animation).toBe(`picture-arrive ${REVEAL_MS}ms cubic-bezier(${REVEAL_CURVE.join(", ")}) both`);
    const [fade] = rulesFor(rules, '.attachment-image[data-arrival="revealing"] img', "(prefers-reduced-motion: reduce)");
    expect(fade.decl.animation).toBe(`picture-fade ${ARRIVE_FADE_MS}ms linear both`);
    // The box's fade when the drawing ends.
    const [leave] = rulesFor(rules, ".picture-wait[data-leaving]", null);
    expect(leave.decl.animation).toBe(`picture-wait-leave ${PICTURE_BOX_LEAVE_MS}ms linear forwards`);
    // From a little larger (4–10 %) and blurred.
    const scale = Number(/scale\(([\d.]+)\)/.exec(/@keyframes picture-arrive \{[^}]*\}/.exec(css)[0])[1]);
    expect(scale).toBeGreaterThanOrEqual(1.04);
    expect(scale).toBeLessThanOrEqual(1.1);
  });

  it("the standalone demo carries the dot field's code verbatim", () => {
    const source = read("src/ui/dotField.js");
    const demo = readFileSync(path.join(import.meta.dirname, "../../../docs/acceptance/preview/image-wait-demo.html"), "utf8");
    const start = "// ───── ui/dotField.js, verbatim ─────\n";
    const end = "// ───── end of ui/dotField.js ─────";
    const from = demo.indexOf(start);
    expect(from).toBeGreaterThan(-1);
    expect(demo.slice(from + start.length, demo.indexOf(end)).replace(/\r\n/g, "\n")).toBe(source.replace(/\r\n/g, "\n"));
  });
});
