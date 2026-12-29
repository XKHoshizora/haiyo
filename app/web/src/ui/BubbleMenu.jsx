// The menu of a message bubble, and of a chat's row in the list: a long-press on touch, a right-click or the context-menu key on desktop, as
// the mainstream chat apps have it. `BubbleMenu` is the menu itself (an actions list: more can be added later), `useBubbleMenu` the
// gestures that open it and what they must not do (select text, open the viewer or a mention card, follow a link).
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { serverNow } from "../api/serverClock.js";
import { isEscape } from "./keys.js";
import { usePhotoSaves } from "./photoSave.js";

/** How long a finger rests on a bubble before the menu opens (ms), and how far it may wander (px) before it is a scroll. */
export const HOLD_MS = 450;
export const SLOP = 10;
/**
 * What a press may start on: the bubble of a text, a picture, a video or a recording, a file card and the preview under it, a file shown as the
 * drawing it is, a picture of an album — and what stands in for a bubble or under it: a reply's persona proposal card, its poll or choice, an errand's question card, the line left of a picture drawn again
 * (each message's menu says its time in full). On a player a tap is its controls' and a finger that moves is scrubbing: only one that rests is ours.
 */
const TARGETS = ".bubble, .attachment-image, .attachment-media, .file-card, .table-preview, .chart-preview, .doc-preview, .diagram-file, .album-cell, .proposal-card, .choice-card, .errand-question, .msg-picture-note, .record-card";
/** What the menu of a message is opened on, the list it stays inside, and its name. */
const MESSAGE = { targets: TARGETS, within: "[data-testid=message-list]", label: "消息操作" };
const GAP = 6;
const MARGIN = 8;

/**
 * Whether the person had words selected, in `target`, when they pressed (any press, any button: a Ctrl+click is button 0): what a browser's own
 * menu (copy) is for. Judged at the press, never at `contextmenu`: WebKit selects the word under the pointer BEFORE it fires `contextmenu`, so a selection found then is the browser's, not theirs.
 */
function selectedIn(target) {
  const sel = window.getSelection?.();
  if (!sel || (sel.toString() ?? "") === "") return false;
  if (!sel.rangeCount || !sel.getRangeAt) return true;
  try {
    return sel.getRangeAt(0).intersectsNode(target);
  } catch {
    return true;
  }
}

/** The address of the web link at `el`, if it stands in one: what the menu offers to copy. */
const linkAt = (el) => {
  const link = el?.closest?.("a[href]:not([download])");
  return link && /^https?:/i.test(link.getAttribute("href")) ? link.href : null;
};

const clamp = (n, low, high) => Math.min(Math.max(n, low), Math.max(low, high));

/**
 * Where the menu goes: under `anchor` ({left, top, right, bottom}; a point has no size), above it when under it does not fit,
 * always inside `bounds` (the message list: clear of the header over it and the composer under it) and the sides.
 */
export function placeMenu({ anchor, size, bounds, gap = GAP, margin = MARGIN }) {
  const top = bounds.top + margin;
  const bottom = bounds.bottom - margin;
  const below = bottom - (anchor.bottom + gap);
  const above = anchor.top - gap - top;
  let flipped = false;
  let y;
  if (size.h <= below) y = anchor.bottom + gap;
  else if (size.h <= above) {
    y = anchor.top - gap - size.h;
    flipped = true;
  } else {
    flipped = above > below;
    y = clamp(flipped ? anchor.top - gap - size.h : anchor.bottom + gap, top, bottom - size.h);
  }
  return { left: clamp(anchor.left, bounds.left + margin, bounds.right - margin - size.w), top: y, flipped };
}

/**
 * The most room the menu may take: `bounds` (the message list) less the margins on each side. Wider or taller (an album's 回复 and ten
 * 下载 {name} on a phone), it wraps its names and scrolls inside (styles.css `.bubble-menu`). Nothing for bounds without room.
 */
export function menuLimits(bounds, margin = MARGIN) {
  const w = bounds.right - bounds.left - 2 * margin;
  const h = bounds.bottom - bounds.top - 2 * margin;
  return { ...(w > 0 ? { maxWidth: w } : {}), ...(h > 0 ? { maxHeight: h } : {}) };
}

/** The menu that is open (one at a time): how to close it. */
let closeOpen = null;

/**
 * `actions`: `[{id, label, icon?, run(), disabled?, photo?}]` (`photo`: the URL to save). Arrow keys, Home and End move, Enter or Space takes the item,
 * Esc closes and gives the focus back (`onClose({restore: true})`), Tab, a press elsewhere, a scroll and a resize close it. `note`: one quiet line
 * above the items, not one of them (a message's time in full: no longer drawn over each message).
 */
export function BubbleMenu({ anchor, bounds, actions, onClose, label = "消息操作", note = null }) {
  const box = useRef(null);
  const saving = usePhotoSaves();
  const [place, setPlace] = useState(null);
  /** Whether a press has begun in here. The long press that opened it began before: where the menu lies under the finger, letting go is a click on an item, and takes none. */
  const pressedHere = useRef(false);
  useLayoutEffect(() => {
    const rect = box.current.getBoundingClientRect();
    setPlace(placeMenu({ anchor, size: { w: rect.width, h: rect.height }, bounds }));
  }, [anchor, bounds]);
  const items = () => [...box.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
  useEffect(() => {
    if (place) items()[0]?.focus({ preventScroll: true });
  }, [place === null]);
  useEffect(() => {
    const away = (e) => !box.current?.contains(e.target) && onClose({ restore: false });
    const leave = () => onClose({ restore: false });
    document.addEventListener("pointerdown", away, true);
    // The person's own scroll (a finger moving the page, the wheel) closes it; the list's own scrolling (a reply streaming in, a picture
    // growing) does not, nor does their scrolling inside the menu itself (a long one scrolls: `menuLimits`).
    document.addEventListener("touchmove", away, { passive: true, capture: true });
    document.addEventListener("wheel", away, { passive: true, capture: true });
    window.addEventListener("resize", leave);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("touchmove", away, { capture: true });
      document.removeEventListener("wheel", away, { capture: true });
      window.removeEventListener("resize", leave);
    };
  }, [onClose]);
  const onKeyDown = (e) => {
    const list = items();
    const at = list.indexOf(document.activeElement);
    const go = (i) => {
      e.preventDefault();
      const item = list[(i + list.length) % list.length];
      item?.focus({ preventScroll: true });
      // (Inside a menu that scrolls, the item is brought into its view; the page is not moved by the focus.)
      item?.scrollIntoView?.({ block: "nearest" });
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? -1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (isEscape(e)) {
      e.preventDefault();
      e.stopPropagation();
      onClose({ restore: true });
    } else if (e.key === "Tab") onClose({ restore: true });
  };
  return createPortal(
    <div
      ref={box}
      className="bubble-menu"
      role="menu"
      aria-label={label}
      style={{ ...menuLimits(bounds), ...(place ? { left: place.left, top: place.top } : { left: 0, top: 0, visibility: "hidden" }) }}
      data-flipped={place?.flipped ? "" : undefined}
      onPointerDownCapture={() => {
        pressedHere.current = true;
      }}
      onClickCapture={(e) => {
        // (A click no pointer made — Enter, a screen reader — has no `pointerType`.)
        if (pressedHere.current || !e.nativeEvent.pointerType) return;
        e.preventDefault();
        e.stopPropagation();
      }}
      onKeyDown={onKeyDown}
    >
      {/* (Read by a screen reader with the message itself — its hidden line says who and when — so not a second time here.) */}
      {note && (
        <p className="bubble-menu-note" aria-hidden="true">
          {note}
        </p>
      )}
      {actions.map(({ id, label: text, icon: Icon, run, disabled, photo }) => (
        <button
          key={id}
          type="button"
          role="menuitem"
          tabIndex={-1}
          disabled={disabled || saving?.has(photo)}
          aria-busy={photo && saving?.has(photo) ? true : undefined}
          onClick={async () => {
            // Only a save to Photos waits in the menu, showing the work. The person can still dismiss it: when the answer comes
            // back, a menu already gone has no focus to give back (and another menu might have opened in its place).
            if (photo && saving) {
              await run();
              if (box.current) onClose({ restore: true });
              return;
            }
            onClose({ restore: true });
            run();
          }}
        >
          {Icon && <Icon size={17} aria-hidden="true" />}
          <span>{saving?.has(photo) ? "保存中…" : text}</span>
        </button>
      ))}
    </div>,
    document.body,
  );
}

const rectOf = (el) => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
};

/**
 * The gestures of one message, or of one of whatever else has such a menu (`of`: as `MESSAGE`). `getActions(link)` is asked when the menu is about to open (none: nothing opens and the browser's
 * own menu stays); `link`: the address of the link it was opened on, else null. Spread `bind` on the message's container and draw `element` anywhere.
 */
export function useBubbleMenu(getActions, getNote = () => null, of = MESSAGE) {
  const [shown, setShown] = useState(null);
  const get = useRef(getActions);
  get.current = getActions;
  const noteOf = useRef(getNote);
  noteOf.current = getNote;
  const timer = useRef(0);
  const press = useRef(null);
  const heldAt = useRef(0);
  /**
   * The selection the person had at their latest press, for `onContextMenu` to judge by. Spent where the gesture ends: by the contextmenu it brought, by the click
   * (or auxclick) that completes a press, and replaced by the next press; null when there is none (the live selection then).
   */
  const pressed = useRef(null);
  /**
   * A long-press opened the menu: the one click of its release (however long the hold) is not a tap. "held" until the finger is lifted, then
   * "released"; null once that click came, the menu was closed or there is another press.
   */
  const swallow = useRef(null);
  const openRef = useRef(null);
  const container = useRef(null);

  const close = useCallback(({ restore = false } = {}) => {
    const was = openRef.current;
    openRef.current = null;
    if (closeOpen === close) closeOpen = null;
    if (swallow.current === "released") swallow.current = null;
    setShown(null);
    if (restore && was?.returnTo?.isConnected) {
      if (!was.returnTo.matches("a, button, input, textarea, select, [tabindex]")) was.returnTo.setAttribute("tabindex", "-1");
      was.returnTo.focus({ preventScroll: true });
    }
  }, []);
  // Only the open menu needs a timer. Re-read its actions when a service deadline passes.
  useEffect(() => {
    const until = shown?.actions.find((a) => a.expiresAt)?.expiresAt;
    if (!until) return;
    const expiry = setTimeout(() => {
      const actions = get.current(shown.link);
      if (actions.length) setShown({ ...shown, actions });
      else close();
    }, Math.max(0, until - serverNow()));
    return () => clearTimeout(expiry);
  }, [shown, close]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      if (closeOpen === close) closeOpen = null;
    },
    [close],
  );

  const open = (target, anchor, returnTo, at = returnTo) => {
    const link = linkAt(at);
    const actions = get.current(link);
    if (!actions || actions.length === 0) return false;
    if (closeOpen && closeOpen !== close) closeOpen({ restore: false });
    closeOpen = close;
    const list = target.closest(of.within);
    const bounds = list ? rectOf(list) : { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
    const state = { link, actions, note: noteOf.current(), anchor: anchor ?? rectOf(target), bounds, returnTo };
    openRef.current = state;
    setShown(state);
    return true;
  };
  const hit = (e) => {
    const target = e.target?.closest?.(of.targets);
    return target && e.currentTarget.contains(target) ? target : null;
  };
  const cancel = () => {
    clearTimeout(timer.current);
    press.current = null;
  };
  const lift = () => {
    cancel();
    if (swallow.current) swallow.current = "released";
  };

  const bind = {
    ref: container,
    onPointerDown(e) {
      swallow.current = null;
      const at = hit(e);
      pressed.current = at ? { selected: selectedIn(at) } : null;
      if (e.pointerType === "mouse" || !at) return;
      const target = hit(e);
      const pressedOn = e.target;
      press.current = { x: e.clientX, y: e.clientY };
      clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        press.current = null;
        if (open(target, null, target, pressedOn)) {
          heldAt.current = Date.now();
          swallow.current = "held";
        }
      }, HOLD_MS);
    },
    onPointerMove(e) {
      const p = press.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel();
    },
    onPointerUp: lift,
    onPointerCancel: lift,
    onPointerLeave: cancel,
    // The release of a long-press is followed by a click: not for the picture's viewer, not for a mention's card. (A click no pointer
    // made — Enter, a screen reader — says so in its `pointerType`, and is never that one.)
    onClickCapture(e) {
      pressed.current = null;
      if (!swallow.current || e.nativeEvent.pointerType === "" || !hit(e)) return;
      swallow.current = null;
      e.preventDefault();
      e.stopPropagation();
    },
    onAuxClick() {
      pressed.current = null;
    },
    onContextMenu(e) {
      const target = hit(e);
      if (!target) return;
      // Text the person had selected before this press keeps the browser's menu (copy) — judged at the
      // press (`pressed`), as WebKit selects the word under the pointer before it fires this event. With no press lately (a key), the live selection.
      // A link does not: 复制链接 is in our menu, and 撤回 is nowhere else (a message may be nothing but a link).
      const before = pressed.current;
      pressed.current = null;
      if (before ? before.selected : selectedIn(target)) return;
      if (openRef.current || Date.now() - heldAt.current < 1000) {
        e.preventDefault();
        return;
      }
      if (open(target, { left: e.clientX, top: e.clientY, right: e.clientX, bottom: e.clientY }, target, e.target)) e.preventDefault();
    },
    onKeyDown(e) {
      if (e.key !== "ContextMenu" && !(e.key === "F10" && e.shiftKey)) return;
      // (A key pressed in a layer this message opened — the file view — reaches here through React, not through the page: not ours.)
      if (!e.currentTarget.contains(e.target)) return;
      const target = container.current?.querySelector(of.targets);
      if (!target) return;
      if (open(target, null, e.target)) e.preventDefault();
    },
  };
  // ('ref' is for the keyboard's way to a bubble; the rest spreads on the container.)
  const element = shown ? <BubbleMenu key="menu" anchor={shown.anchor} bounds={shown.bounds} actions={shown.actions} note={shown.note} label={of.label} onClose={close} /> : null;
  return { bind, element };
}
