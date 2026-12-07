// The app's shell in the "plain" keyboard mode (ui/kbdFlags.js): our iOS shell from build 4 on, which sizes its web view to the keyboard. The stylesheet
// makes the shell the root's height (`html[data-kbd="plain"][data-shell] .app { height: 100% }`), so the keyboard shortens it with the web view; the page
// writes no frame, lifts nothing and scrolls nothing back. Its one job: the home indicator's bottom padding goes while the root is shorter than its
// keyboard-closed height at this width (`data-keyboard`, styles.css `.app[data-keyboard] .chat`) — read from the root's own height (`clientHeight`;
// `innerHeight` follows ~580ms later) in a ResizeObserver on <html>, whose callback runs after the layout and before the paint: decided in the frame the
// short root is first drawn.
// The closed height is kept from the page's start inside our shell, in every mode (`track`): our shell's `hello` may say build 4 only once a field already
// has the focus and the keyboard is up, and plain then needs the height from before the keyboard to know the root is short (no padding shown at the handoff).
import { useEffect, useRef } from "react";
import { KEYBOARD_MIN_PX, nextClosedLayout, paddingDropped, writeFrame } from "./visualViewport.js";

/**
 * How long (ms) the root may stay a little short of its closed height, with no text field focused, after a keyboard was up, before that height counts as
 * the new closed one (the shell's own layout changed while the keyboard was up). A dismissal grows the root back well within it.
 */
export const PLAIN_SETTLE_MS = 1000;

const editable = (el) => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable === true);
const rootHeight = () => document.documentElement.clientHeight || window.innerHeight;

/**
 * Whether the plain shell drops the padding for a root `height` high, and what to keep for this width. Pure. `was`: `{closed, open}` kept for this width —
 * `closed` the keyboard-closed height (undefined: none yet), `open` whether a keyboard's worth of shrink (KEYBOARD_MIN_PX) has been seen and the root has
 * not come back to `closed` since. `focused`: a text field has the focus; `settled`: the root has stayed at this height PLAIN_SETTLE_MS with no field focused.
 * A reading is a closed height only while no field has the focus and no keyboard is open or closing: a root growing back through a height near the closed
 * one during a dismissal keeps the pre-keyboard baseline, so the padding returns only when the root is back to it (or has settled short of it).
 */
export function plainPadding(height, was = {}, focused = false, settled = false) {
  let { closed, open = false } = was;
  if (closed !== undefined) {
    if (closed - height >= KEYBOARD_MIN_PX) open = true;
    else if (height >= closed - 1 || (settled && !focused)) open = false;
  }
  if (!focused && !open) closed = nextClosedLayout(closed, height);
  return { dropped: closed !== undefined && paddingDropped(height, height, closed), closed, open };
}

/**
 * Writes `data-keyboard` on the shell `ref` by `plainPadding`, at every size change of the root and the window, and at every focus change. `enabled`: plain
 * mode. `track`: keep the closed height (nothing written) while another mode is on — inside our shell, where plain may come with `hello`.
 */
export function usePlainShell(ref, enabled = true, track = enabled) {
  // Per window width: `plainPadding`'s `{closed, open}`. Kept across a change of mode (the handoff from old to plain).
  const kept = useRef(new Map());
  useEffect(() => {
    if (!enabled && !track) return undefined;
    let written = null;
    let settle = 0;
    const apply = (settled = false) => {
      const key = Math.round(window.innerWidth);
      const focused = editable(document.activeElement);
      const next = plainPadding(rootHeight(), kept.current.get(key), focused, settled === true);
      kept.current.set(key, { closed: next.closed, open: next.open });
      clearTimeout(settle);
      settle = next.open && !focused ? setTimeout(() => apply(true), PLAIN_SETTLE_MS) : 0;
      if (enabled && ref.current) written = writeFrame(ref.current, next.dropped ? { keyboard: true } : null, written);
    };
    // (A focus change is read once the focus has moved: at a focusout nothing is focused yet.)
    let pending = 0;
    const later = () => {
      if (!pending) pending = requestAnimationFrame(() => {
        pending = 0;
        apply();
      });
    };
    const now = () => apply();
    apply();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(now) : null;
    observer?.observe(document.documentElement);
    window.addEventListener("resize", now);
    document.addEventListener("focusin", later, true);
    document.addEventListener("focusout", later, true);
    return () => {
      observer?.disconnect();
      if (pending) cancelAnimationFrame(pending);
      clearTimeout(settle);
      window.removeEventListener("resize", now);
      document.removeEventListener("focusin", later, true);
      document.removeEventListener("focusout", later, true);
      if (enabled && ref.current) writeFrame(ref.current, null, written);
    };
  }, [ref, enabled, track]);
}
