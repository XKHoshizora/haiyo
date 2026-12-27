// What my Agent learned, mentioned in passing (docs/design/2026-12-23-weekly-note-at-delivery.md): the `learned_week` notice, only ever in my
// own conversation with my Agent and only with the `card` the service sends its owner. It is something the Agent says, so it is drawn as
// that: its own words (shown as written: nothing of them is worded here) in a bubble beside its face, like the reply it follows. Under it
// one quiet line, as 用上了 has (UsedNotes.jsx), opens the notes it rests on as they read now, and 以后不用说 with its way back. Words the
// service no longer sends (a note was taken back or changed) are simply not there: the quiet line alone is left, so the way back stays.
import React, { useId, useState } from "react";
import { useStore } from "../data/store.jsx";
import { weekWords } from "../data/viewmodel.js";
import { entity, publishBlock } from "../state/selectors.js";
import { Avatar, Btn } from "../ui/primitives.jsx";
import { ChevronDown } from "../icons.js";
import { useBubbleMenu } from "../ui/BubbleMenu.jsx";
import { useGrowOnOpen } from "../ui/useGrowOnSize.js";
import { useDecision } from "./AgentChatBits.jsx";
import { wordActions } from "./messageActions.js";

/** The card as this page reads it, or null when what was sent is not one (nothing is drawn then). */
function cardOf(system) {
  const c = system?.card;
  if (!c || typeof c !== "object" || !Array.isArray(c.items)) return null;
  const items = c.items.filter((i) => i && typeof i.id === "string" && typeof i.text === "string" && i.text !== "");
  const vault = Number.isSafeInteger(c.vault) && c.vault > 0 ? c.vault : 0;
  const text = weekWords(system);
  if (text === null && items.length === 0 && vault === 0) return null;
  return { text, items, vault, muted: c.muted === true };
}

/** Whether the mention shows: only when what was sent is one this page reads. */
export const learnedWeekDraws = (system) => cardOf(system) !== null;

/** The quiet line: how many notes it rests on, in the Agent's name (never 「它」). */
export const restsOn = (name, count) => `${name}记着的 ${count} 条`;

export function LearnedWeek({ msg, conv }) {
  const { state, dispatch, actions } = useStore();
  const { busy, refusal, decide } = useDecision();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const toggle = useGrowOnOpen(open);
  const card = cardOf(msg.system);
  // (A message's own menu: on a touch screen a bubble's text cannot be selected.)
  const menu = useBubbleMenu((link, touch) => wordActions(dispatch, touch, { conversationId: conv.id, seq: msg.seq, copied: card.text }), () => msg.atTitle || null);
  if (card === null) return null;
  // One that cannot be named is 「Agent」.
  const name = entity(state, msg.system.actorId)?.name || "Agent";
  // The Agent's record says it, wherever it was set (my other devices are told that the Agent changed); the card, until that is read.
  const told = entity(state, conv.agentId)?.learnedDigest;
  const muted = typeof told === "boolean" ? !told : card.muted;
  const decidable = !publishBlock(state, conv);
  const say = (on) => decide(on ? "back" : "mute", actions.patchAgent(conv.agentId, { learnedDigest: on }));
  const notes = (
    <div className="shown-notes learned-week">
      <button type="button" ref={toggle} className="shown-notes-toggle" aria-expanded={open} aria-controls={open ? listId : undefined} onClick={() => setOpen((was) => !was)}>
        <span>{restsOn(name, card.items.length + card.vault)}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <div className="shown-notes-block" id={listId}>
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
      )}
    </div>
  );
  if (card.text === null) {
    return (
      <li className="msg-memory" data-msg={msg.id}>
        {notes}
      </li>
    );
  }
  return (
    <li className="msg theirs from-agent" data-msg={msg.id}>
      <span className="sr-only">{msg.atTitle ? `${name}，${msg.atTitle}` : name}</span>
      <Avatar id={msg.system.actorId} size={40} />
      <div className="msg-main" title={msg.atTitle || undefined} {...menu.bind}>
        <div className="bubble">
          <p className="learned-week-words">{card.text}</p>
        </div>
        {notes}
      </div>
      {menu.element}
    </li>
  );
}
