import React, { useLayoutEffect, useRef } from "react";
import { WideTable } from "./WideTable.jsx";

/**
 * A row of tabs (`options`: `[id, text]`), one chosen; the arrow keys, Home and End go through them. More than fit: the side they go on at
 * fades, and the chosen one stands clear of it, in the middle where the row allows, also when the page opens at it. (The row alone moves,
 * never the page: `scrollIntoView` would bring the tabs of a page just opened into sight.)
 */
export function Pills({ options, value, onChange, label }) {
  const chosen = useRef(null);
  useLayoutEffect(() => {
    const row = chosen.current?.parentElement;
    if (!row) return;
    const [tab, box] = [chosen.current.getBoundingClientRect(), row.getBoundingClientRect()];
    row.scrollLeft += tab.left + tab.width / 2 - (box.left + box.width / 2);
  }, [value]);
  return (
    <WideTable className="pills" role="tablist" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} ref={value === id ? chosen : undefined} type="button" role="tab" tabIndex={value === id ? 0 : -1} aria-selected={value === id} className={value === id ? "active" : ""} onClick={() => onChange(id)} onKeyDown={e=>{
          if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
          e.preventDefault();
          const i=options.findIndex(([key])=>key===id);
          const next=e.key==="Home"?0:e.key==="End"?options.length-1:(i+(e.key==="ArrowRight"?1:-1)+options.length)%options.length;
          const button=e.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next];
          button.focus();
          onChange(options[next][0]);
        }}>
          {text}
        </button>
      ))}
    </WideTable>
  );
}
