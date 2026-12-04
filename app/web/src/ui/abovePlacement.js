// A picker that opens above its anchor inside the chat's composer (the emoji picker, the @ list). The composer's footer is capped to the space under the
// chat's header and scrolls what does not fit (styles.css `.composer`; fix round 1 of fix-kbd3, review #3), so a picker drawn inside it as an absolute box
// would be cut by that scroller: it is `position: fixed` instead, its bottom just above its anchor, as high as the room between the header and the anchor
// allows (`--above-room`), as wide as the anchor (`--above-width`). Placed before the first paint and again at every resize or scroll that moves the anchor.
import { useLayoutEffect } from "react";

/** The gap between the picker and its anchor (px), as the stylesheet had it (`bottom: calc(100% + 8px)`). */
export const PICKER_GAP = 8;

/** How high (px, ≥ 0) a picker may be that stands `gap` above an anchor whose top is at `anchorTop`, under a header whose bottom is at `limitBottom`. */
export function aboveRoom(anchorTop, limitBottom, gap = PICKER_GAP) {
  return Math.max(0, Math.floor(anchorTop - gap - Math.max(0, limitBottom)));
}

/** Keeps the picker `ref` above `anchorRef` while `open`; `key` (what changes its content) places it again. */
export function useAbove(ref, anchorRef, open, key = null) {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const place = () => {
      const el = ref.current;
      const anchor = anchorRef.current;
      if (!el || !anchor) return;
      const a = anchor.getBoundingClientRect();
      const head = el.closest(".chat")?.querySelector(".chat-head");
      el.style.setProperty("--above-room", `${aboveRoom(a.top, head ? head.getBoundingClientRect().bottom : 0)}px`);
      el.style.setProperty("--above-width", `${Math.round(a.width)}px`);
      // Where (0, 0) of its containing block is (the viewport, unless an ancestor makes another), then its own height at that room.
      el.style.top = "0px";
      el.style.left = "0px";
      const o = el.getBoundingClientRect();
      el.style.top = `${Math.round(a.top - PICKER_GAP - o.height - o.top)}px`;
      el.style.left = `${Math.round(a.left - o.left)}px`;
    };
    place();
    const vv = window.visualViewport;
    const watcher = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    // Its own size (its content), and the chat's (the shell framed to the keyboard moves the anchor after the viewport's own events).
    if (ref.current) watcher?.observe(ref.current);
    const chat = ref.current?.closest(".chat");
    if (chat) watcher?.observe(chat);
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, { capture: true, passive: true });
    vv?.addEventListener("resize", place);
    vv?.addEventListener("scroll", place);
    return () => {
      watcher?.disconnect();
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, { capture: true });
      vv?.removeEventListener("resize", place);
      vv?.removeEventListener("scroll", place);
    };
  }, [ref, anchorRef, open, key]);
}
