// What kind of screen this is, read from the browser's media queries (and kept current): a phone is narrower than
// PHONE_QUERY (styles.css has the same number); a touch screen is one whose main pointer is coarse (a finger).
import { useMemo, useSyncExternalStore } from "react";
import { inShell } from "../shell/bridge.js";
import { ONE_COLUMN_MAX, PHONE_MAX } from "./breakpoints.js";

export const PHONE_QUERY = `(max-width: ${PHONE_MAX}px)`;
export const COARSE_QUERY = "(pointer: coarse)";

const matches = (query) => typeof window !== "undefined" && typeof window.matchMedia === "function" && Boolean(window.matchMedia(query)?.matches);

/** Whether `query` matches now; the component draws again when that changes. Where there are no media queries (a test's window): false. */
export function useMediaQuery(query) {
  const subscribe = useMemo(
    () => (notify) => {
      const list = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null;
      list?.addEventListener?.("change", notify);
      return () => list?.removeEventListener?.("change", notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => matches(query), () => false);
}

/** A phone-width window: the tab bar at the bottom instead of the rail on the left. */
export const usePhone = () => useMediaQuery(PHONE_QUERY);
/** Whether the main pointer is a finger now, for what is asked at the moment of a press (a component that shows the difference uses the hook). */
export const coarsePointer = () => matches(COARSE_QUERY);
/** One column at a time, the list or the page: a phone, and a narrow window that keeps its rail. */
export const useOneColumn = () => useMediaQuery(`(max-width: ${ONE_COLUMN_MAX}px)`);
/** A finger, not a mouse: the hints that name a keyboard or a wheel give way. */
export const useCoarsePointer = () => useMediaQuery(COARSE_QUERY);
/** A touch screen, our phone app's among them (its web view may not report a coarse pointer): a field that takes the focus there brings the keyboard up. */
export function useTouchScreen() {
  const coarse = useCoarsePointer();
  return inShell() || coarse;
}

/**
 * Whether the composer should leave Return to the on-screen keyboard. The phone app identifies itself by its bridge
 * before hello answers, even when the web view does not report a coarse pointer. In a browser there is no query for
 * a hardware keyboard: a fine pointer alongside touch is our clue to a keyboard and trackpad. Keep listening for
 * either pointer to change (a tablet can be docked with the conversation open). Window width says nothing about it.
 */
export function useOnScreenKeyboard() {
  const coarse = useCoarsePointer();
  const fine = useMediaQuery("(any-pointer: fine)");
  return inShell() || (coarse && !fine);
}
