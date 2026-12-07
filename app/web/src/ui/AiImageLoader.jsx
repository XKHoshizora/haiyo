// A picture being drawn and its arrival (pictures in chat), as the owner's AiImageLoader draws them (vendor/hoshizora-design): a black
// frame where dots rise into a floating cloud while the picture is made; when it comes (`result`), they land on it and it develops; when
// the drawing ends without one (`failed`), they fall back. Ours: ONE loader a drawing, by its key (`drawKey`, the reply's — ui/PictureWait.jsx),
// started when its box first shows, and carried from the reply being written to the stored reply that lands in its place (the same
// canvas, its cloud going on: the box in the bubble and the picture in the stored message are the same loader). A loader nothing holds
// any more is destroyed: at once when its drawing is over (developed, or ended without a picture), else as soon as the work at hand is
// done (a microtask) — unless a component took its place meanwhile: the stored reply that replaces the bubble in the same commit, or
// React's second mount in StrictMode. (A bubble made again later, its conversation left and opened again, starts a loader of its own.)
// It is only the waiting and the arrival: its card has no header, no progress, no buttons (no retry or regenerate is given to it), and is
// hidden from assistive technology as the box always was — the page's own lines say what happens. Its shape is its box's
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

/** The loader of `drawKey` for `owner`: the one held for it, or a new one, started. A drawing that ended without a picture is never handed on. */
function take(drawKey, owner) {
  let entry = held.get(drawKey);
  if (entry?.failed || entry?.settled) {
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

/** `owner` lets go of its loader (unless another has taken it meanwhile): destroyed now when its drawing is over, else once the commit is done — unless taken again by then. */
function letGo(drawKey, entry, owner) {
  if (entry.owner !== owner) return;
  entry.owner = null;
  entry.done = null;
  if (entry.failed || entry.settled) drop(drawKey, entry);
  else
    queueMicrotask(() => {
      if (entry.owner === null) drop(drawKey, entry);
    });
}

/**
 * The card of drawing `drawKey`, filling its positioned parent: waiting while the picture is made; `failed` (the drawing ended without
 * one) — the dots fall back; `result` (the picture's decoded `<img>`) — it develops, then `onDone()` (also when it could not use the
 * picture): the picture itself takes over.
 */
export function PictureLoader({ drawKey, aspect, result = null, failed = false, onDone = null }) {
  const slot = useRef(null);
  const holding = useRef(null);
  useLayoutEffect(() => {
    const owner = {};
    const entry = take(drawKey, owner);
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
  useLayoutEffect(() => {
    const entry = holding.current;
    if (!failed || !entry || entry.failed) return;
    entry.failed = true;
    entry.task.fail();
  }, [failed]);
  useLayoutEffect(() => {
    if (result) holding.current?.task.resolve(result);
  }, [result]);
  return <div ref={slot} className="picture-loader" aria-hidden="true" style={{ "--ail-aspect": aspect, "--ail-max-width": "none" }} />;
}
