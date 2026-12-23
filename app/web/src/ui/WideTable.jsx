import React, { useLayoutEffect, useRef, useState } from "react";

/**
 * The box of a table that may be wider than its place: it scrolls sideways inside the box, the page never does. `data-cut` says at which
 * side more of it waits (`before`, `after`, `both`), and styles.css fades that side: a table cut exactly between two columns looks whole.
 */
export function WideTable({ className = "", children, ...rest }) {
  const box = useRef(null);
  const [cut, setCut] = useState(null);
  useLayoutEffect(() => {
    const el = box.current;
    const measure = () => {
      const before = el.scrollLeft > 1;
      const after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setCut(before && after ? "both" : before ? "before" : after ? "after" : null);
    };
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    // (The box changes with the window; the table with a reply that is still being written.)
    const resized = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    resized?.observe(el);
    if (el.firstElementChild) resized?.observe(el.firstElementChild);
    return () => {
      el.removeEventListener("scroll", measure);
      resized?.disconnect();
    };
  }, []);
  return (
    <div {...rest} ref={box} className={`wide-table ${className}`} data-cut={cut ?? undefined}>
      {children}
    </div>
  );
}
