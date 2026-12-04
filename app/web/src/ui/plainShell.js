// The app's shell in the "plain" keyboard mode (ui/kbdFlags.js): our iOS shell from build 4 on, which sizes its web view to the keyboard. The stylesheet
// makes the shell the root's height (`html[data-kbd="plain"][data-shell] .app { height: 100% }`), so the keyboard shortens it with the web view; the page
// writes no frame, lifts nothing and scrolls nothing back. Its one job: the home indicator's bottom padding goes while the root is shorter than its
// keyboard-closed height at this width (`data-keyboard`, styles.css `.app[data-keyboard] .chat`) — read from the root's own height (`clientHeight`;
// `innerHeight` follows ~580ms later) in a ResizeObserver on <html>, whose callback runs after the layout and before the paint: decided in the frame the
// short root is first drawn.
import { useEffect } from "react";
import { nextClosedLayout, paddingDropped, writeFrame } from "./visualViewport.js";

const editable = (el) => el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);
const rootHeight = () => document.documentElement.clientHeight || window.innerHeight;

/**
 * Whether the plain shell drops the padding for a root `height` high, given the keyboard-closed height kept for this width (`closed`, undefined: none yet)
 * and whether a text field has the focus; and the closed height to keep. Pure. A reading is a closed height only while no field has the focus, and one a
 * keyboard shorter than the kept one is refused (a web view still short in the moment after a dismissal: `nextClosedLayout`).
 */
export function plainPadding(height, closed, focused) {
  const kept = focused ? closed : nextClosedLayout(closed, height);
  return { dropped: kept !== undefined && paddingDropped(height, height, kept), closed: kept };
}

/** Writes `data-keyboard` on the shell `ref` by `plainPadding`, at every size change of the root and the window, and at every focus change. `enabled`: plain mode. */
export function usePlainShell(ref, enabled = true) {
  useEffect(() => {
    if (!enabled) return undefined;
    const closed = new Map();
    let written = null;
    const apply = () => {
      const el = ref.current;
      if (!el) return;
      const key = Math.round(window.innerWidth);
      const height = rootHeight();
      const next = plainPadding(height, closed.get(key), editable(document.activeElement));
      if (next.closed !== undefined) closed.set(key, next.closed);
      written = writeFrame(el, next.dropped ? { keyboard: true } : null, written);
    };
    // (A focus change is read once the focus has moved: at a focusout nothing is focused yet.)
    let pending = 0;
    const later = () => {
      if (!pending) pending = requestAnimationFrame(() => {
        pending = 0;
        apply();
      });
    };
    apply();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => apply()) : null;
    observer?.observe(document.documentElement);
    window.addEventListener("resize", apply);
    document.addEventListener("focusin", later, true);
    document.addEventListener("focusout", later, true);
    return () => {
      observer?.disconnect();
      if (pending) cancelAnimationFrame(pending);
      window.removeEventListener("resize", apply);
      document.removeEventListener("focusin", later, true);
      document.removeEventListener("focusout", later, true);
      if (ref.current) writeFrame(ref.current, null, written);
    };
  }, [ref, enabled]);
}
