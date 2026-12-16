import React, { useEffect, useState } from "react";

export function ChoiceCard({ card, mine, maker, asked, gone = false, onPick }) {
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [expired, setExpired] = useState(() => Date.parse(card.closesAt) <= Date.now());
  const selected = card.selected ?? null;
  const ended = card.closed || selected !== null || gone;
  useEffect(() => {
    if (ended || expired) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, Date.parse(card.closesAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [card.closesAt, ended, expired]);

  const choose = async (index) => {
    setPending(true);
    const result = await onPick(index);
    if (result?.ok) setNotice("已选" + card.options[index]);
    else if (result?.code === "closed") {
      setExpired(true);
      setNotice("刚刚结束了");
    } else setNotice("没能选上，可以直接打字回复");
    setPending(false);
  };
  let hint = mine ? "也可以直接打字回复" : "问的是" + asked;
  if (selected !== null) hint = "已选" + card.options[selected];
  else if (gone || card.closed === "gone") hint = maker + "已经不在这里了";
  else if (card.closed || expired) hint = "已结束";

  return (
    <div className="choice-card errand-face" role="group" aria-label={card.question}>
      <div className="errand-who-2">{maker}发起 · Agent</div>
      <div className="errand-who-1">{card.question}</div>
      <div className="choice-buttons">
        {card.options.map((label, index) => (
          <button
            key={index}
            type="button"
            className="btn"
            aria-pressed={index === selected}
            disabled={!mine || Boolean(ended) || expired || pending}
            onClick={() => choose(index)}
          >
            {index === selected && <span aria-hidden="true">✓</span>}
            {label}
          </button>
        ))}
      </div>
      <div className="errand-who-2" aria-live="polite">{selected !== null ? hint : notice || hint}</div>
    </div>
  );
}
