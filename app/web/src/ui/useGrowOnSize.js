// A box that changes size after it was laid out — a picture's, a video's, once their own dimensions are known — asks the message list to keep a list
// that was at its newest message there (pages/ChatView.jsx `keepNewestInView`, handed down by `GrowContext`); scrolled up, nothing moves. One hook for
// every media body: pictures and players grow the same way.
import { useContext, useEffect, useLayoutEffect, useRef } from "react";
import { GrowContext } from "./ImageViewer.jsx";

/** Call with the box's width and height (undefined while it is not known): once for every change of box. */
export function useGrowOnSize(width, height) {
  const grew = useContext(GrowContext);
  useLayoutEffect(() => {
    if (width) grew?.();
  }, [width, height]);
}

/**
 * What the reader opens under a line of the chat (`open`; `loaded`: how much of it has come, when it comes after). Opened at the chat's foot
 * it would stand under the writing box: it is brought into sight, and the element the ref given back is put on — what was pressed — never
 * leaves; scrolled up, nothing moves.
 */
export function useGrowOnOpen(open, loaded) {
  const grew = useContext(GrowContext);
  const pressed = useRef(null);
  const drawn = useRef(false);
  useLayoutEffect(() => {
    // (One drawn open from the start, as it was left, is nothing opened.)
    if (open && drawn.current) grew?.(pressed.current);
    drawn.current = true;
    // Only its opening moves the list: `grew` is another function at every drawing of the chat.
  }, [open, loaded]);
  return pressed;
}

/**
 * A box that goes to its new size over a moment (a drawn picture's box easing from the waiting shape to its own, `ms` long — styles.css):
 * while `active`, the list is asked at every frame of that moment, so a list at its newest message stays there all the way.
 */
export function useGrowDuring(active, ms) {
  const grew = useContext(GrowContext);
  useEffect(() => {
    if (!active || !grew) return undefined;
    const until = performance.now() + ms;
    let frame = requestAnimationFrame(function step(now) {
      grew();
      frame = now < until ? requestAnimationFrame(step) : 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);
}
