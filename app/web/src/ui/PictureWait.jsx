// While an Agent draws a picture (pictures in chat), the place the picture will land: a box of the site picture's shape with dots
// moving in it (ui/dotField.js), and under it the drawing's stage in the page's status style, a soft sheen crossing its words
// (pages/AgentChatBits.jsx says which and when; the box stays once the picture is made, and fades away when the drawing ends without
// one). When the reply lands with its picture, the picture takes the box's place and shape until it is decoded and then shows through
// the dots (`usePictureArrival`, pages/Messages.jsx) — only the picture whose waiting the reader watched.
// What it costs: one canvas, one value per dot per frame, at most 2 device pixels a CSS px; frames only while the box is on screen and the
// tab is shown, none once the picture has settled, and none at all under reduced motion (a still grid; the picture then fades in).
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { DEFAULT_PATTERN, PATTERNS, REVEAL_MS, dotGrid, drawDots } from "./dotField.js";
import { ARRIVE_FADE_MS, waitBoxSize } from "./pictureTiming.js";
import { useGrowOnSize } from "./useGrowOnSize.js";

/** The most device pixels a CSS px is drawn at (owner's cost rule): finer is invisible on dots this size and costs 2.25× the pixels at 3. */
const DPR_MAX = 2;
/**
 * A picture settles at the end of its animation; if that end is never heard (an engine that runs no CSS animation), this long after it
 * would have ended — so a picture never keeps its dots.
 */
const SETTLE_LATE_MS = 200;

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const DARK = "(prefers-color-scheme: dark)";
const media = (query) => {
  try {
    return typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
  } catch {
    return null;
  }
};

/** Whether the reader asked for reduced motion; kept current while `watching` (false: nothing is listened to, and it says false). */
export function useReducedMotion(watching = true) {
  const [reduced, setReduced] = useState(() => watching && Boolean(media(REDUCED_MOTION)?.matches));
  useEffect(() => {
    if (!watching) return undefined;
    const query = media(REDUCED_MOTION);
    setReduced(Boolean(query?.matches));
    if (!query?.addEventListener) return undefined;
    const changed = () => setReduced(query.matches);
    query.addEventListener("change", changed);
    return () => query.removeEventListener("change", changed);
  }, [watching]);
  return watching && reduced;
}

/**
 * The dots on a canvas filling the box it is put in (a positioned parent): `pattern` (ui/dotField.js PATTERNS; when none is named,
 * DEFAULT_PATTERN — `band`), in the theme's colour (`.picture-dots`, read from the page — again when the colour scheme changes). Frames
 * run only while the box is on screen (IntersectionObserver, against the message list) and the tab is shown; under reduced motion one
 * still frame is drawn and none runs. `leaving` (a `performance.now()` time, or null while waiting): the reveal started then — the dots
 * leave over REVEAL_MS, and after that nothing is drawn again. The time is the page's clock, so a new canvas in the same place goes on
 * where the last one was.
 */
export function DotField({ pattern = DEFAULT_PATTERN, leaving = null }) {
  const canvas = useRef(null);
  const reduced = useReducedMotion();
  // (Before paint: a box that changed size at this commit is never shown stretched for a frame.)
  useLayoutEffect(() => {
    const node = canvas.current;
    const ctx = node && typeof node.getContext === "function" ? node.getContext("2d") : null;
    if (!ctx) return undefined;
    const shape = PATTERNS[pattern] ?? PATTERNS[DEFAULT_PATTERN];
    let grid = dotGrid(0, 0);
    let dpr = 1;
    let color = "";
    let frame = null;
    let onScreen = true;
    let done = false;
    const measure = () => {
      dpr = Math.min(DPR_MAX, window.devicePixelRatio || 1);
      node.width = Math.round(node.clientWidth * dpr);
      node.height = Math.round(node.clientHeight * dpr);
      grid = dotGrid(node.clientWidth, node.clientHeight);
      color = getComputedStyle(node).color;
    };
    const draw = (at) => {
      const away = leaving === null ? null : Math.min(1, Math.max(0, (at - leaving) / REVEAL_MS));
      drawDots(ctx, grid, { pattern: shape, t: reduced ? 0 : at / 1000, color, dpr, away });
      if (away === 1) done = true;
    };
    const tick = (at) => {
      frame = null;
      draw(at);
      if (!done) frame = requestAnimationFrame(tick);
    };
    const update = () => {
      const running = !reduced && !done && onScreen && document.visibilityState !== "hidden";
      if (running && frame === null) frame = requestAnimationFrame(tick);
      else if (!running && frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    };
    const redraw = () => {
      measure();
      if (!done) draw(performance.now());
    };
    redraw();
    update();
    const watcher =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver(
            (entries) => {
              onScreen = entries[entries.length - 1].isIntersecting;
              update();
            },
            // Measured against the message scroller: a margin on the viewport would be cut by its clipping (as ui/MediaBody.jsx).
            { root: node.closest("ol.messages") ?? null },
          )
        : null;
    watcher?.observe(node);
    const resized = typeof ResizeObserver === "function" ? new ResizeObserver(redraw) : null;
    resized?.observe(node);
    const scheme = media(DARK);
    scheme?.addEventListener?.("change", redraw);
    document.addEventListener("visibilitychange", update);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      watcher?.disconnect();
      resized?.disconnect();
      scheme?.removeEventListener?.("change", redraw);
      document.removeEventListener("visibilitychange", update);
    };
  }, [pattern, leaving, reduced]);
  return <canvas ref={canvas} className="picture-dots" aria-hidden="true" />;
}

/** The drawing's stage (`text`), the page's own status line, a soft sheen crossing its words (a copy of them in a moving window; none under reduced motion). */
export function StageLine({ text }) {
  return (
    <p className="picture-stage">
      <span className="picture-stage-text">{text}</span>
      <span className="picture-sheen" aria-hidden="true">
        <span>{text}</span>
      </span>
    </p>
  );
}

/**
 * The box a picture being drawn waits in, where it will land (StreamBubble: above the reply's words, as the stored reply has its
 * picture): the site picture's shape at a picture's size (ui/pictureTiming.js `waitBoxSize`), the dots in it, and under it `line` — the
 * drawing's stage. `leaving`: the drawing is over — the box fades out (PICTURE_BOX_LEAVE_MS, styles.css `picture-wait-leave`).
 */
export function PictureWaitBox({ line = null, pattern = DEFAULT_PATTERN, leaving = false }) {
  const [size] = useState(() => waitBoxSize(window.innerWidth));
  // (It came after the list was laid out: a list at its newest message stays there.)
  useGrowOnSize(size.width, size.height);
  return (
    <>
      <figure className="attachment-image picture-wait" aria-hidden="true" data-leaving={leaving ? "" : undefined} style={{ width: size.width }}>
        <div className="picture-frame" style={{ aspectRatio: `${size.width} / ${size.height}` }}>
          <DotField pattern={pattern} />
        </div>
      </figure>
      {line && <StageLine text={line} />}
    </>
  );
}

/**
 * A picture's arrival (`arrives`, read when it is first shown: ChatView decided the reader watched its waiting box): `waiting` — it holds
 * the box's place and shape (`size`), the dots breathing, until `img` is decoded; then `onDecoded(img)` (its own box is measured) and
 * `revealing` — the dots leave from `leaving` while the picture's CSS animation runs; then it has settled (phase null: the dots and the
 * animation gone, the picture as any other). A picture that cannot be decoded, or that is decoded in a hidden tab, settles at once.
 * `settle`: the picture's `animationend`.
 */
export function usePictureArrival(arrives, img, onDecoded) {
  const [arrival, setArrival] = useState(() => (arrives ? { phase: "waiting", size: waitBoxSize(window.innerWidth) } : null));
  const phase = arrival?.phase ?? null;
  // (Any other picture listens to nothing.)
  const reduced = useReducedMotion(phase !== null);
  useEffect(() => {
    if (phase !== "waiting") return undefined;
    const node = img.current;
    let live = true;
    const decoded = node && typeof node.decode === "function" ? node.decode() : Promise.resolve();
    decoded.then(
      () => {
        if (!live) return;
        if (node) onDecoded(node);
        // (Nobody watches a hidden tab: the picture is simply there.)
        setArrival(document.visibilityState === "hidden" ? null : { phase: "revealing", from: performance.now() });
      },
      () => live && setArrival(null),
    );
    return () => {
      live = false;
    };
  }, [phase]);
  useEffect(() => {
    if (phase !== "revealing") return undefined;
    const timer = setTimeout(() => setArrival(null), (reduced ? ARRIVE_FADE_MS : REVEAL_MS) + SETTLE_LATE_MS);
    return () => clearTimeout(timer);
  }, [phase, reduced]);
  return {
    phase,
    size: phase === "waiting" ? arrival.size : null,
    // Under reduced motion the dots go at once and the picture fades in over the bare box.
    dots: phase === "waiting" || (phase === "revealing" && !reduced),
    leaving: phase === "revealing" ? arrival.from : null,
    settle: (event) => {
      if (phase === "revealing" && event.target === event.currentTarget) setArrival(null);
    },
  };
}
