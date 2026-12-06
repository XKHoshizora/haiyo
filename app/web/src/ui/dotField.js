// The dots a picture being drawn waits behind (pictures in chat; ui/PictureWait.jsx): a square grid of dots in the picture's box, each
// dot's size and strength following ONE value a frame — a pattern's value at the dot's place and the time, computed once per dot,
// never per pixel — dimmer toward the box's edge. Then the reveal: the dots grow and fade away, from the middle out, while the picture
// sharpens under them (its CSS: styles.css `picture-arrive`). Pure but for `drawDots`, which draws one frame on a 2D context it is
// handed. The standalone demo (docs/acceptance/preview/image-wait-demo.html) carries this file verbatim (tests/picture-wait.test.js).

/** Between two dots' centres, in CSS px: a 280 px box holds 20 × 20 = 400 dots — fine enough to read as a texture, few enough that a frame is 400 small arcs. */
export const DOT_GAP = 14;
/**
 * A dot from value 0 to value 1, unless its pattern carries its own (`pattern.dots`): its radius as a share of the gap — the largest leaves
 * a third of the gap clear (neighbours never touch), the smallest still shows — and its opacity — the faintest stays visible on the box,
 * the strongest stays short of solid (the dots are a texture, not a picture).
 */
const DOTS = { radius: [0.1, 0.34], alpha: [0.12, 0.85] };
/** The soft vignette: within this share of the box from an edge a dot dims, down to this share of its strength at the very edge. */
const EDGE_FADE = 0.25;
const EDGE_FLOOR = 0.15;

/** The reveal's length, in ms (the owner's 1.2–1.4 s): the picture's CSS animation lasts as long (styles.css `picture-arrive`). */
export const REVEAL_MS = 1300;
/** The reveal's curve, as CSS writes it (styles.css): fast out of the box, a long soft landing. */
export const REVEAL_CURVE = [0.16, 1, 0.3, 1];
/** How much of the reveal the dots' leaving is spread over by their distance from the middle: the middle leaves first, the corners up to this share later. */
const LEAVE_SPREAD = 0.3;
/** How much a dot grows as it leaves (its radius times 1 + this): enough to read as "grows away", not so much that dots merge into blobs. */
const LEAVE_GROW = 0.8;

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const smoothstep = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** A lattice point's value in [0, 1): an integer hash of its coordinates and `seed` (no state, no random source: the same point, the same value). */
function latticeValue(ix, iy, seed) {
  let h = Math.imul(ix, 374761393) ^ Math.imul(iy, 668265263) ^ Math.imul(seed, 1440662683);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Smooth value noise at (x, y), in [0, 1): the lattice's values blended with a smoothstep between its four corners. */
export function valueNoise(x, y, seed = 0) {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const sx = fx * fx * (3 - 2 * fx);
  const sy = fy * fy * (3 - 2 * fy);
  const a = latticeValue(ix, iy, seed);
  const b = latticeValue(ix + 1, iy, seed);
  const c = latticeValue(ix, iy + 1, seed);
  const d = latticeValue(ix + 1, iy + 1, seed);
  return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
}

/** The whole field's slow breath, in s a breath: about a resting breath, so it reads as calm, not as a pulse. */
const BREATH_S = 5;

/**
 * `breath`: two layers of smooth value noise drifting slowly in different directions — 2 and 4 cells across the box (the broad shapes
 * weigh 0.65, the finer 0.35; large patches, so the eye sees shapes rather than speckle), a cell crossed in 15–35 s, slow enough to read
 * as breathing rather than flowing — their sum's contrast stretched hard, from 0.3–0.7 to the whole range (most dots end near faint or
 * near strong, few in between), under one slow breath of ±10 %. `u`, `v`: the dot's place in the box (0..1); `t`: the time in s. In
 * [0, 1], the same for the same arguments. (Owner, after the demo: the breathing was hardly noticeable — so its contrast is in the dots
 * themselves, `breath.dots`: with no moving edge or ring to follow, the difference between a low and a high value has to be large.)
 */
export function breath(u, v, t) {
  const n = 0.65 * valueNoise(u * 2 + t * 0.04, v * 2 - t * 0.03, 1) + 0.35 * valueNoise(u * 4 - t * 0.07, v * 4 + t * 0.05, 2);
  const swell = 0.9 + 0.1 * Math.sin((t / BREATH_S) * 2 * Math.PI);
  return clamp01(smoothstep(0.3, 0.7, n) * swell);
}
/**
 * `breath`'s own dots: from nearly nothing (radius 0.05 of the gap, opacity 0.04) to large and solid (radius 0.42 — two of the largest
 * side by side still leave 2 px between them — opacity 1): the widest range the lattice allows, where the other patterns keep `DOTS`.
 */
breath.dots = { radius: [0.05, 0.42], alpha: [0.04, 1] };

/**
 * `ripple`: rings from the middle, this many across from the middle to an edge (a ring every 4 dots of a 20-dot box: read as rings, too
 * few to flicker), one new ring every RIPPLE_S s, a third weaker at the edge — plus faint noise (a fifth of the value: enough that the
 * rings are not machine-perfect).
 */
const RIPPLE_RINGS = 2.5;
const RIPPLE_S = 3;
export function ripple(u, v, t) {
  const d = Math.hypot(u - 0.5, v - 0.5) * 2;
  const wave = 0.5 + 0.5 * Math.cos(2 * Math.PI * (d * RIPPLE_RINGS - t / RIPPLE_S));
  const n = valueNoise(u * 4 + t * 0.05, v * 4 - t * 0.03, 3);
  return clamp01(0.8 * wave * (1 - 0.3 * Math.min(1, d)) + 0.2 * n);
}

/**
 * `band` (the default, the owner's choice after the demo): a soft diagonal light band crossing the box every BAND_S s ("every few
 * seconds"), BAND_WIDTH of the diagonal wide (about a fifth: soft, not a stripe) — over a floor of 0.2 (the box is never empty between two
 * crossings), plus faint noise (under a fifth of the value).
 */
const BAND_S = 4;
const BAND_WIDTH = 0.18;
export function band(u, v, t) {
  const s = (u + v) / 2;
  const phase = (((t % BAND_S) + BAND_S) % BAND_S) / BAND_S;
  const at = -BAND_WIDTH + phase * (1 + 2 * BAND_WIDTH);
  const light = Math.exp(-(((s - at) / BAND_WIDTH) ** 2));
  const n = valueNoise(u * 4 - t * 0.05, v * 4 + t * 0.03, 4);
  return clamp01(0.2 + 0.62 * light + 0.18 * n);
}

/** The patterns by name (the `pattern` prop): each `(u, v, t) → [0, 1]`, and the one a box takes when none is named. */
export const PATTERNS = { band, breath, ripple };
export const DEFAULT_PATTERN = "band";

/**
 * The grid for a box `width` × `height` CSS px: the dots on a square lattice DOT_GAP apart, centred in the box, each with what never
 * changes while the box keeps its size — its centre (`x`, `y`), its place (`u`, `v`, 0..1), its distance from the middle (`d`, 0..1)
 * and its vignette (`edge`, EDGE_FLOOR..1).
 */
export function dotGrid(width, height) {
  const cols = Math.max(1, Math.floor(width / DOT_GAP));
  const rows = Math.max(1, Math.floor(height / DOT_GAP));
  const x0 = (width - (cols - 1) * DOT_GAP) / 2;
  const y0 = (height - (rows - 1) * DOT_GAP) / 2;
  const dots = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x = x0 + c * DOT_GAP;
      const y = y0 + r * DOT_GAP;
      const u = width > 0 ? x / width : 0.5;
      const v = height > 0 ? y / height : 0.5;
      const edge = EDGE_FLOOR + (1 - EDGE_FLOOR) * smoothstep(0, EDGE_FADE, Math.min(u, 1 - u, v, 1 - v));
      dots.push({ x, y, u, v, d: Math.min(1, Math.hypot(u - 0.5, v - 0.5) * Math.SQRT2), edge });
    }
  }
  return { width, height, dots };
}

/**
 * An easing `x → y` for the CSS `cubic-bezier(x1, y1, x2, y2)`, solved as browsers solve it (WebKit's UnitBezier: 8 Newton steps from x,
 * then bisection when the slope is too flat — 40 halvings at most, EPSILON is reached in about 20), so a dot and the picture's CSS follow
 * the same curve.
 */
export function cubicBezier(x1, y1, x2, y2) {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const xAt = (s) => ((ax * s + bx) * s + cx) * s;
  const yAt = (s) => ((ay * s + by) * s + cy) * s;
  const slopeAt = (s) => (3 * ax * s + 2 * bx) * s + cx;
  const EPSILON = 1e-6;
  return (x) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let s = x;
    for (let i = 0; i < 8; i += 1) {
      const err = xAt(s) - x;
      if (Math.abs(err) < EPSILON) return yAt(s);
      const slope = slopeAt(s);
      if (Math.abs(slope) < EPSILON) break;
      s -= err / slope;
    }
    let lo = 0;
    let hi = 1;
    s = x;
    for (let i = 0; i < 40 && hi - lo > EPSILON; i += 1) {
      if (xAt(s) < x) lo = s;
      else hi = s;
      s = (lo + hi) / 2;
    }
    return yAt(s);
  };
}

export const revealEase = cubicBezier(...REVEAL_CURVE);

/** How far one dot has left (0: in place, 1: gone) at `progress` of the reveal (0..1), by its distance `d` from the middle. */
export const dotAway = (progress, d) => revealEase(clamp01((progress - LEAVE_SPREAD * d) / (1 - LEAVE_SPREAD)));

/**
 * One frame of `grid` on `ctx` (a 2D context whose canvas is the box at `dpr` device pixels a CSS px): each dot's value from `pattern` at
 * time `t` (s), its radius and opacity from that value (the pattern's own `dots`, or `DOTS`), its opacity times its vignette; `away`
 * (0..1, or null while waiting): the reveal's progress — each dot grows and fades by `dotAway`. `color`: any CSS colour (the theme's,
 * read from the page).
 */
export function drawDots(ctx, grid, { pattern, t, color, dpr = 1, away = null }) {
  const { radius: [r0, r1], alpha: [a0, a1] } = pattern.dots ?? DOTS;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, grid.width, grid.height);
  ctx.fillStyle = color;
  for (const dot of grid.dots) {
    const value = pattern(dot.u, dot.v, t);
    let radius = DOT_GAP * (r0 + (r1 - r0) * value);
    let alpha = (a0 + (a1 - a0) * value) * dot.edge;
    if (away !== null) {
      const gone = dotAway(away, dot.d);
      radius *= 1 + LEAVE_GROW * gone;
      alpha *= 1 - gone;
    }
    if (alpha <= 0) continue;
    ctx.globalAlpha = alpha;
    ctx.beginPath();
    ctx.arc(dot.x, dot.y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}
