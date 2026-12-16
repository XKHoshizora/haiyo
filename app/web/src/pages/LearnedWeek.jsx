// 每周小结 (docs/design/2026-12-08-knows-you-better.md, T0.4; the owner's answer 乙: mentioned in passing after the Agent's reply the next
// time we chat). The `learned_week` notice, only ever in my own conversation with my Agent and only with the `card` the service sends its
// owner: the Agent's own few words (shown as written: nothing of them is worded here), the notes they are about as they read now, how many
// more are in the vault, and 以后不用说 with its way back. Words the service no longer sends (a note was taken back or changed) are simply
// not there; the notes left are. Following MemoryNotice (MemoryChip.jsx): a refusal is said on the card.
import React, { useState } from "react";
import { useStore } from "../data/store.jsx";
import { entity, publishBlock } from "../state/selectors.js";
import { Btn } from "../ui/primitives.jsx";
import { useDecision } from "./AgentChatBits.jsx";

/** The card as this page reads it, or null when what was sent is not one (nothing is drawn then). */
function cardOf(system) {
  const c = system?.card;
  if (!c || typeof c !== "object" || !Array.isArray(c.items)) return null;
  const items = c.items.filter((i) => i && typeof i.id === "string" && typeof i.text === "string" && i.text !== "");
  const vault = Number.isSafeInteger(c.vault) && c.vault > 0 ? c.vault : 0;
  const text = typeof c.text === "string" && c.text.trim() !== "" ? c.text : null;
  if (text === null && items.length === 0 && vault === 0) return null;
  return { text, items, vault, muted: c.muted === true };
}

/** Whether the week's card shows: only when what was sent is one this page reads. */
export const learnedWeekDraws = (system) => cardOf(system) !== null;

export function LearnedWeek({ msg, conv }) {
  const { state, actions } = useStore();
  const { mounted, busy, refusal, decide } = useDecision();
  // What this screen last set (null: as the service sent it).
  const [set, setSet] = useState(null);
  const card = cardOf(msg.system);
  if (card === null) return null;
  // The Agent by its name (never 「它」); one that cannot be named is 「Agent」.
  const name = entity(state, msg.system.actorId)?.name || "Agent";
  const muted = set ?? card.muted;
  const decidable = !publishBlock(state, conv);
  const say = async (on) => {
    const res = await decide(on ? "back" : "mute", actions.patchAgent(conv.agentId, { learnedDigest: on }));
    if (mounted.current && res.ok) setSet(!on);
  };
  return (
    <li className="msg-memory" data-msg={msg.id}>
      <div className="card memory-card learned-week">
        <div className="card-head">
          <strong>{`${name}这周记下的`}</strong>
        </div>
        {card.text !== null && <p className="learned-week-words">{card.text}</p>}
        <ul className="learned-week-items">
          {card.items.map((i) => (
            <li key={`${i.kind}:${i.id}`}>{i.text}</li>
          ))}
          {card.vault > 0 && <li className="muted">{`另有 ${card.vault} 条在保险箱里`}</li>}
        </ul>
        <div className="card-actions">
          {muted ? (
            <>
              <span className="muted">{`${name}以后不再说这个了。`}</span>
              <Btn variant="text" disabled={!decidable || busy !== null} onClick={() => say(true)}>
                {busy === "back" ? "处理中…" : "撤销"}
              </Btn>
            </>
          ) : (
            <Btn variant="text" disabled={!decidable || busy !== null} onClick={() => say(false)}>
              {busy === "mute" ? "处理中…" : "以后不用说"}
            </Btn>
          )}
        </div>
        {refusal && (
          <p className="field-msg" role="alert">
            {refusal}
          </p>
        )}
      </div>
    </li>
  );
}
