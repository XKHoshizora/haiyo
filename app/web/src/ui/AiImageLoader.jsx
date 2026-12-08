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
// It is the waiting, the arrival and the failure: its card has no header; its progress pill shows only when the vendor reports how far it
// is (`progress`: never otherwise — a percentage is never made up); its 重新生成 only for the owner of the Agent (`canRetry`, as the
// card is made: the component shows the action only when given it), pressable only while the page says it may be (`onRetry`) — else
// the button is not shown and the card cannot be reached (`inert`); no regenerate after a picture. A press is the page's (`onRetry`):
// the page turns the card back to waiting (`failed` false: the component's own retry, from its failure into a new wait). It
// announces nothing (`announce: false`: the page announces the reply once, pages/ChatView.jsx); while it waits it is hidden
// from assistive technology (the line under it says what happens), and once failed it is read in place by its own name (图片。没画成).
// Its words are the component's own Chinese — the page's language (`locale`: the document's `lang`, index.html; named, since a card is
// made before it is placed, where no ancestor's `lang` can be read) — but for `failed`, the page's
// 没画成 (the 画图 the page says everywhere, where the component says 生成失败), and its `alt`, 图片. Its theme is the page's (the class
// `light` / `dark` on <html>, ui/theme.js). Its shape is its box's (`aspect`, as CSS writes a ratio; the component's `--ail-aspect`), its width the box's
// (`--ail-max-width` none).
// The component itself keeps its frames to the screen: none while its card is off screen or the tab hidden, none once it has settled, a
// still cloud under reduced motion (it reads the same media query as the page).
import React, { useLayoutEffect, useRef } from "react";
import { AiImageLoader } from "../vendor/hoshizora-design/ai-image-loader.mjs";

/** What the page says where the component would say otherwise (above): only these; the rest is the component's own Chinese. */
const LABELS = { failed: "没画成" };
const ALT = "图片";

/**
 * The loaders by drawing: `{ node, loader, task, owner, done, retry, failed, settled, progress, canRetry }` (`node`: the element the card
 * lives in, moved from box to box; `progress`: the last it was told, -1 for none; `canRetry`: made with the owner's 重新生成).
 */
const held = new Map();

function make(canRetry) {
  const entry = { node: document.createElement("div"), loader: null, task: null, owner: null, done: null, retry: null, failed: false, settled: false, progress: -1, canRetry };
  const settle = () => {
    entry.settled = true;
    entry.done?.();
  };
  entry.loader = new AiImageLoader(entry.node, {
    showHeader: false,
    showPill: true,
    announce: false,
    // (The failure page the owner chose: the dots gather into a circular arrow.)
    failStyle: "glyph",
    locale: document.documentElement.lang || undefined,
    alt: ALT,
    labels: LABELS,
    onComplete: settle,
    // (Its own failure is ours to tell — `failed`; any other is a picture it could not use: the picture is then simply shown.)
    onError: () => {
      if (!entry.failed) settle();
    },
    // (Given only for the owner: the component then shows its 重新生成 and makes the card a button. Whether a press does anything now is
    // the page's: `retry`.)
    ...(canRetry ? { onRetry: () => entry.retry?.() } : {}),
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
 * made with the same 重新生成 (`failed`, `canRetry`): a picture that lands after all develops in a loader of its own, and a card whose
 * retry is not (or is) the owner's to press is made anew.
 */
function take(drawKey, owner, failed, canRetry) {
  let entry = held.get(drawKey);
  if (entry?.settled || (entry?.failed && (!failed || entry.canRetry !== canRetry))) {
    drop(drawKey, entry);
    entry = undefined;
  }
  if (!entry) {
    entry = make(canRetry);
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
  entry.retry = null;
  if (entry.settled) drop(drawKey, entry);
  else
    queueMicrotask(() => {
      if (entry.owner === null) drop(drawKey, entry);
    });
}

/**
 * The card of drawing `drawKey`, filling its positioned parent: waiting while the picture is made; `failed` (the drawing ended without
 * one) — the dots fall back and it stays so, 没画成; `result` (the picture's decoded `<img>`) — it develops, then `onDone()` (also when it
 * could not use the picture): the picture itself takes over. `progress`: how far the vendor says it is (0..1), when it says — told only
 * when it is a number in range above what it was last told (a late or lower one is not), so the pill never goes back or shows a guess.
 * `canRetry` (read as the card is made): the owner's card, with 重新生成; `onRetry`: what a press does, or null — not now. `failed` back
 * to false: waiting again (a new task: the component's own retry, from its failure into a new wait; a new pill).
 */
export function PictureLoader({ drawKey, aspect, result = null, failed = false, progress = null, canRetry = false, onRetry = null, onDone = null }) {
  const slot = useRef(null);
  const holding = useRef(null);
  useLayoutEffect(() => {
    const owner = {};
    const entry = take(drawKey, owner, failed, canRetry);
    slot.current.appendChild(entry.node);
    holding.current = entry;
    return () => {
      holding.current = null;
      letGo(drawKey, entry, owner);
    };
  }, [drawKey]);
  useLayoutEffect(() => {
    if (!holding.current) return;
    holding.current.done = onDone;
    holding.current.retry = onRetry;
  });
  // (Told again of a loader taken anew: a failed one is not failed twice, a picture's loader ignores a second picture.)
  useLayoutEffect(() => {
    const entry = holding.current;
    if (!entry || failed === entry.failed) return;
    entry.failed = failed;
    if (failed) {
      entry.task.fail();
      return;
    }
    // (Waiting again: a new task of the same card — from its failure into a new wait, the component's retry.)
    entry.progress = -1;
    entry.task = entry.loader.start();
  }, [failed, drawKey]);
  useLayoutEffect(() => {
    if (result) holding.current?.task.resolve(result);
  }, [result, drawKey]);
  useLayoutEffect(() => {
    const entry = holding.current;
    if (!entry || entry.failed || typeof progress !== "number" || !Number.isFinite(progress)) return;
    const p = Math.min(1, Math.max(0, progress));
    if (p <= entry.progress) return;
    entry.progress = p;
    entry.task.setProgress(p);
  }, [progress, drawKey]);
  // (A card whose 重新生成 may not be pressed now shows none, and cannot be reached: the component made it a button.)
  const shut = canRetry && failed && !onRetry;
  return (
    <div
      ref={slot}
      className="picture-loader"
      aria-hidden={failed ? undefined : "true"}
      inert={shut ? true : undefined}
      data-retry={shut ? "off" : undefined}
      style={{ "--ail-aspect": aspect, "--ail-max-width": "none" }}
    />
  );
}
