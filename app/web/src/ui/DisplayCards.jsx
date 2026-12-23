import React, { createContext, useContext, useLayoutEffect, useState } from "react";
import { WideTable } from "./WideTable.jsx";

// One set for a newly arriving message. A tree may be replaced as the stream grows or evicted by the list's
// rendering budget. Only its first paint starts the bars. History has no set.
export const CardMotion = createContext(null);

/** Use the same word as a list preview, without its plain-text brackets. */
export function CardPlaceholder({ label }) {
  return (
    <div className="display-card row-skeleton" aria-busy="true">
      <small>{label.slice(1, -1)}</small>
      <span className="sk-lines" aria-hidden="true"><span /><span /></span>
    </div>
  );
}

function RatingBar({ percent }) {
  return (
    <div className="rating-track" aria-hidden="true">
      <i style={{ width: `${percent}%`, background: `var(--rating-${percent / 20})` }} />
    </div>
  );
}

function RatingGrid({ grid: { options, rows }, motion }) {
  return (
    <WideTable className="md-table">
      <table aria-label="评分" style={{ minWidth: `${5.5 + options.length * 3.25}em` }} {...motion}>
        <thead>
          <tr>
            <td />
            {options.map((option) => <th key={option} scope="col">{option}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ dimension, ratings }) => (
            <tr key={dimension}>
              <th scope="row">{dimension}</th>
              {ratings.map(({ level, percent, reason }, i) => (
                <td key={options[i]}>
                  {level}
                  <RatingBar percent={percent} />
                  {reason && <small>{reason}</small>}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </WideTable>
  );
}

export function Ratings({ card, source }) {
  const motion = useContext(CardMotion);
  const [grow, setGrow] = useState(() => motion !== null && !motion.has(source) && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  useLayoutEffect(() => {
    motion?.add(source);
  }, [motion, source]);
  const animation = { "data-grow": grow ? "" : undefined, onAnimationEnd: () => setGrow(false) };
  return (
    <div className="display-card">
      {card.grid ? <RatingGrid grid={card.grid} motion={animation} /> : (
        <ul className="rating-list" role="list" aria-label="评分" {...animation}>
          {card.items.map(({ name, level, reason, percent }, i) => (
            <li key={i}>
              <div className="rating-row"><b>{name}</b><span>{level}</span></div>
              <RatingBar percent={percent} />
              {reason && <small>{reason}</small>}
            </li>
          ))}
        </ul>
      )}
      <div className="display-note">{card.note}</div>
    </div>
  );
}

export function Layers({ card }) {
  return (
    <div className="display-card">
      <ol className="layer-list" role="list" aria-label="分层图">
        {card.layers.map(({ main, boxes }, i) => (
          <li key={i}>
            <div className="layer-row" role="group" aria-label={`第 ${i + 1} 层${main ? "，主要层" : ""}`} data-main={main ? "" : undefined}>
              {boxes.map(({ name, line, chips }, j) => (
                <div className="layer-box" key={j}>
                  <strong>{name}</strong>
                  {line && <small>{line}</small>}
                  {chips.length > 0 && <div className="layer-chips">{chips.map((chip, k) => <span key={k}>{chip}</span>)}</div>}
                </div>
              ))}
            </div>
          </li>
        ))}
      </ol>
      {card.note && <div className="display-note">{card.note}</div>}
    </div>
  );
}
