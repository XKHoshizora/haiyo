import React, { Children, useLayoutEffect, useRef, useState } from "react";

/** At which sides more waits, of `whole` px shown `shown` at a time from `from` on (a zoomed page leaves a part of a pixel over: that is none). */
const sides = (from, shown, whole) => {
  const before = from > 1;
  const after = from + shown < whole - 1;
  return before && after ? "both" : before ? "before" : after ? "after" : null;
};

/**
 * The box of a table that may be wider than its place: it scrolls sideways inside the box, the page never does. `data-cut` says at which
 * side more of it waits (`before`, `after`, `both`), and styles.css fades that side: a table cut exactly between two columns looks whole.
 * A row of tabs (ui/Pills.jsx) and a diagram (ui/DiagramBlock.jsx) go on past their boxes the same way, a diagram also downwards
 * (`data-cut-y`: `before` is above, `after` below).
 */
export function WideTable({ className = "", children, ...rest }) {
  const box = useRef(null);
  const [cut, setCut] = useState(null);
  const [cutY, setCutY] = useState(null);
  useLayoutEffect(() => {
    const el = box.current;
    const measure = () => {
      setCut(sides(el.scrollLeft, el.clientWidth, el.scrollWidth));
      setCutY(sides(el.scrollTop, el.clientHeight, el.scrollHeight));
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
  }, [Children.count(children)]);
  return (
    <div {...rest} ref={box} className={`wide-table ${className}`} data-cut={cut ?? undefined} data-cut-y={cutY ?? undefined}>
      {children}
    </div>
  );
}
