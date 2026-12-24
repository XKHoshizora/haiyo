import React from "react";
import { WideTable } from "./WideTable.jsx";

/** A row of tabs (`options`: `[id, text]`), one chosen; the arrow keys, Home and End go through them. More than fit: the side they go on at fades. */
export function Pills({ options, value, onChange, label }) {
  return (
    <WideTable className="pills" role="tablist" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" role="tab" tabIndex={value === id ? 0 : -1} aria-selected={value === id} className={value === id ? "active" : ""} onClick={() => onChange(id)} onKeyDown={e=>{
          if (!["ArrowLeft","ArrowRight","Home","End"].includes(e.key)) return;
          e.preventDefault();
          const i=options.findIndex(([key])=>key===id);
          const next=e.key==="Home"?0:e.key==="End"?options.length-1:(i+(e.key==="ArrowRight"?1:-1)+options.length)%options.length;
          onChange(options[next][0]);
          const button=e.currentTarget.parentElement.querySelectorAll('[role="tab"]')[next];
          button.focus();button.scrollIntoView({block:"nearest",inline:"nearest"});
        }}>
          {text}
        </button>
      ))}
    </WideTable>
  );
}
