import React from "react";
import { WideTable } from "./WideTable.jsx";

/**
 * A row of tabs (`options`: `[id, text]`), one chosen; the arrow keys, Home and End go through them. More than fit: the side they go on at
 * fades, and one chosen there comes clear of it.
 */
export function Pills({ options, value, onChange, label }) {
  const choose = (id, button) => {
    onChange(id);
    button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  };
  return (
    <WideTable className="pills" role="tablist" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" role="tab" tabIndex={value === id ? 0 : -1} aria-selected={value === id} className={value === id ? "active" : ""} onClick={(e) => choose(id, e.currentTarget)} onKeyDown={e=>{
          if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
          e.preventDefault();
          const i=options.findIndex(([key])=>key===id);
          const next=e.key==="Home"?0:e.key==="End"?options.length-1:(i+(e.key==="ArrowRight"?1:-1)+options.length)%options.length;
          const button=e.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next];
          button.focus();
          choose(options[next][0], button);
        }}>
          {text}
        </button>
      ))}
    </WideTable>
  );
}
