// Drag to dismiss, as in native chat apps (every keyboard mode, touch only): while the chat's composer has the focus, a vertical drag that actually scrolls
// the message list blurs the composer — once per gesture — so the on-screen keyboard goes down. Not a tap (no move), not a horizontal swipe, not a drag
// that starts outside the list (the composer, its emoji panel and @ list, a sheet: none of them is inside the list), and not a scroll of the list that the
// finger did not make (a new message, the pin to the newest, the keyboard's own relayout: those come with no touch, or against the finger's direction).
// Only touch events are read: a screen reader's or a keyboard's scrolling never blurs anything.
import { useEffect } from "react";

/** A finger that moves farther than this (px) from where it started is dragging; the first such move decides vertical or horizontal. */
export const DRAG_SLOP_PX = 10;

/**
 * Blurs `fieldOf(list)` (the composer's textarea, when it has the focus) at a drag of the person's finger that scrolls the list `listRef` points at.
 * `key`: a change (the conversation) listens to the list anew.
 */
export function useDragToDismiss(listRef, fieldOf, key = null) {
  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    /** The gesture under way: its finger, where it started, the list's scroll then, its direction once decided, whether it blurred. */
    let g = null;
    const fingerOf = (touches) => [...(touches ?? [])].find((t) => t.identifier === g?.id) ?? null;
    const maybeBlur = () => {
      if (!g || g.done || g.vertical !== true || !g.scrolled) return;
      g.done = true;
      if (document.activeElement === g.field) g.field.blur();
    };
    const start = (e) => {
      g = null;
      if ((e.touches?.length ?? 0) !== 1) return;
      const field = fieldOf(list);
      if (!field || document.activeElement !== field) return;
      if (e.target instanceof Element && e.target.closest("textarea, input, [contenteditable], [role=dialog]")) return;
      const t = e.touches[0];
      g = { id: t.identifier, x: t.clientX, y: t.clientY, dy: 0, top: list.scrollTop, vertical: null, scrolled: false, done: false, field };
    };
    const move = (e) => {
      if (!g || g.done) return;
      if ((e.touches?.length ?? 0) !== 1) {
        g = null;
        return;
      }
      const t = fingerOf(e.touches);
      if (!t) return;
      const dx = t.clientX - g.x;
      g.dy = t.clientY - g.y;
      if (g.vertical === null && Math.hypot(dx, g.dy) > DRAG_SLOP_PX) g.vertical = Math.abs(g.dy) > Math.abs(dx);
      maybeBlur();
    };
    // A scroll of the list while the finger drags it: the content moves against the finger (finger down, scrollTop smaller).
    const scrolled = () => {
      if (!g || g.done) return;
      const moved = list.scrollTop - g.top;
      if (moved !== 0 && g.dy !== 0 && Math.sign(moved) === -Math.sign(g.dy)) g.scrolled = true;
      maybeBlur();
    };
    const end = () => {
      g = null;
    };
    list.addEventListener("touchstart", start, { passive: true });
    list.addEventListener("touchmove", move, { passive: true });
    list.addEventListener("touchend", end, { passive: true });
    list.addEventListener("touchcancel", end, { passive: true });
    list.addEventListener("scroll", scrolled, { passive: true });
    return () => {
      list.removeEventListener("touchstart", start);
      list.removeEventListener("touchmove", move);
      list.removeEventListener("touchend", end);
      list.removeEventListener("touchcancel", end);
      list.removeEventListener("scroll", scrolled);
    };
  }, [listRef, fieldOf, key]);
}

/** The composer's textarea of the chat the list `list` is in. */
export const composerFieldOf = (list) => list.closest("section.chat")?.querySelector(".composer textarea") ?? null;
