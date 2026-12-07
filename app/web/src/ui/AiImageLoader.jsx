// A picture being drawn and its arrival (pictures in chat), as the owner's AiImageLoader draws them (vendor/hoshizora-design): a black
// frame where dots rise into a floating cloud while the picture is made; when it comes (`result`), they land on it and it develops; when
// the drawing ends without one (`failed`), they fall back. Ours: ONE loader a drawing, by its key (`drawKey`, the reply's — ui/PictureWait.jsx),
// started when its box first shows, and carried from the reply being written to the stored reply that lands in its place (the same
// canvas, its cloud going on: the box in the bubble and the picture in the stored message are the same loader). A loader nothing holds
// any more is destroyed once the work at hand is done (a microtask) — unless a component took its place meanwhile: the stored reply
// that replaces the bubble in the same commit (its picture to develop, or its failed card), or React's second mount in StrictMode. A
// developed loader is destroyed at once. (A bubble made again later, its conversation left and opened again, starts a loader of its own.)
// A failed card nothing hands on (a stored reply after a reload) is a loader started and failed at once: the component has no way to
// begin in its failed state, so its last moment plays — the dots, still on the ground, settle in 0.8 s and 没画成 fades in — once, as
// the card is made; it never plays again (scrolled away and back it stays as it was).
// It is only the waiting, the arrival and the failure: its card has no header, no progress, no buttons (no retry or regenerate is given
// to it), and is hidden from assistive technology — the page's own lines and the box's name say what happens. Its shape is its box's
// (`aspect`, as CSS writes a ratio; the component's `--ail-aspect`), its width the box's (`--ail-max-width` none).
// The component itself keeps its frames to the screen: none while its card is off screen or the tab hidden, none once it has settled, a
// still cloud under reduced motion (it reads the same media query as the page).
import React, { useLayoutEffect, useRef } from "react";
import { AiImageLoader } from "../vendor/hoshizora-design/index.js";
import { DRAWING_LINE } from "./pictureTiming.js";

/**
 * What the loader would say, in the page's language. Only `failed` is ever seen — in its frame, as the drawing ends without a picture; the
 * rest is the hidden card's accessible name and status (`regenerate` and `again` belong to the retry it is never given).
 */
const LABELS = { creating: DRAWING_LINE, waiting: DRAWING_LINE, ready: "画好了", failed: "没画成", regenerate: "重画", again: "" };
const ALT = "图片";

/** The loaders by drawing: `{ node, loader, task, owner, done, failed, settled }` (`node`: the element the card lives in, moved from box to box). */
const held = new Map();

function make() {
  const entry = { node: document.createElement("div"), loader: null, task: null, owner: null, done: null, failed: false, settled: false };
  const settle = () => {
    entry.settled = true;
    entry.done?.();
  };
  entry.loader = new AiImageLoader(entry.node, {
    showHeader: false,
    showPill: false,
    alt: ALT,
    labels: LABELS,
    onComplete: settle,
    // (Its own failure is ours to tell — `failed`; any other is a picture it could not use: the picture is then simply shown.)
    onError: () => {
      if (!entry.failed) settle();
    },
  });
  entry.task = entry.loader.start();
  return entry;
}

function drop(drawKey, entry) {
  entry.loader.destroy();
  entry.node.remove();
  if (held.get(drawKey) === entry) held.delete(drawKey);
}

/**
 * The loader of `drawKey` for `owner`: the one held for it, or a new one, started. A failed loader is handed on only to a failed card
 * (`failed`): a picture that lands after all develops in a loader of its own.
 */
function take(drawKey, owner, failed) {
  let entry = held.get(drawKey);
  if (entry?.settled || (entry?.failed && !failed)) {
    drop(drawKey, entry);
    entry = undefined;
  }
  if (!entry) {
    entry = make();
    held.set(drawKey, entry);
  }
  entry.owner = owner;
  return entry;
}

/** `owner` lets go of its loader (unless another has taken it meanwhile): destroyed now when it has developed, else once the commit is done — unless taken again by then. */
function letGo(drawKey, entry, owner) {
  if (entry.owner !== owner) return;
  entry.owner = null;
  entry.done = null;
  if (entry.settled) drop(drawKey, entry);
  else
    queueMicrotask(() => {
      if (entry.owner === null) drop(drawKey, entry);
    });
}

/**
 * The card of drawing `drawKey`, filling its positioned parent: waiting while the picture is made; `failed` (the drawing ended without
 * one) — the dots fall back and it stays so, 没画成; `result` (the picture's decoded `<img>`) — it develops, then `onDone()` (also when it
 * could not use the picture): the picture itself takes over.
 */
export function PictureLoader({ drawKey, aspect, result = null, failed = false, onDone = null }) {
  const slot = useRef(null);
  const holding = useRef(null);
  useLayoutEffect(() => {
    const owner = {};
    const entry = take(drawKey, owner, failed);
    slot.current.appendChild(entry.node);
    holding.current = entry;
    return () => {
      holding.current = null;
      letGo(drawKey, entry, owner);
    };
  }, [drawKey]);
  useLayoutEffect(() => {
    if (holding.current) holding.current.done = onDone;
  });
  // (Told again of a loader taken anew: a failed one is not failed twice, a picture's loader ignores a second picture.)
  useLayoutEffect(() => {
    const entry = holding.current;
    if (!failed || !entry || entry.failed) return;
    entry.failed = true;
    entry.task.fail();
  }, [failed, drawKey]);
  useLayoutEffect(() => {
    if (result) holding.current?.task.resolve(result);
  }, [result, drawKey]);
  return <div ref={slot} className="picture-loader" aria-hidden="true" style={{ "--ail-aspect": aspect, "--ail-max-width": "none" }} />;
}
