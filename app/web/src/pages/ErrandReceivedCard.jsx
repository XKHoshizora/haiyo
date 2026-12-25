// Errands (托办), W5: B's card in B's own conversation with Y — someone's Agent X came, on its owner A's behalf, to talk with Y (wire:
// app/service/README.md "Errands", the `errand_received` event's `system.card`, sent to B alone; re-published at every change of its state).
// It refers to S and copies nothing of it (design §3.6): system wording only (data/errandCopy.js), A's and X's names as the service sends
// them, drawn as text; its one link is 查看对话.
import React from "react";
import { useStore } from "../data/store.jsx";
import {
  RECEIVED_DONE,
  RECEIVED_ENDED_OTHER,
  RECEIVED_ENDED_SELF,
  RECEIVED_SAY_THERE,
  receivedCause,
  receivedStopped,
  receivedText,
  receivedWho,
  receivedWhy,
  waitsText,
} from "../data/errandCopy.js";
import { receivedCompany, receivedNames } from "../state/notices.js";
import { externalOf } from "../data/viewmodel.js";
import { ErrandHead, ThreadLink, toldByLine } from "./ErrandCard.jsx";

/** The states B's card is drawn in: the service writes it only once the opening is posted (design §3.6); anything else draws nothing. */
const DRAWN = new Set(["open", "done", "ended"]);
/** Whether B's card shows: only in a state after the opening was posted (fails closed). */
export const receivedCardDraws = (card) => DRAWN.has(card?.state);

/**
 * What the card says of where the thread is: `{text, link}` (`link`: 查看对话 follows it). Open — who came; done — 已谈完; ended with a cause
 * the card names — that Y could not answer and why (B's own state, to B alone); any other end — 已结束。, or 对方结束了这次对话。 only when the
 * card says the other side ended it (`endedBy: "other"`, relative to B; `"you"` or null: the sentence that is true whoever ended it).
 * `told`: its line further down says how it ended (ErrandCard.jsx `toldByLine`) — here only what that one leaves out, the cause.
 */
export function receivedState(card, names, told = false) {
  if (card.asking && card.state !== "ended") return { text: waitsText(names), link: true };
  if (card.state === "done") return { text: RECEIVED_DONE, link: true };
  if (card.state === "ended") {
    const cause = typeof card.cause === "string" ? receivedCause(card.cause, names) : null;
    if (cause) return { text: told ? cause : `${receivedStopped(names)}${cause}`, link: false };
    return { text: card.endedBy === "other" && !told ? RECEIVED_ENDED_OTHER : RECEIVED_ENDED_SELF, link: false };
  }
  return null;
}

/** The ending B's `card` says at its foot, as the code of its line (`receivedState`'s sentences); or null. */
export const receivedEnding = (card) =>
  card?.state === "done" ? (card.asking ? null : "done_b")
  : card?.state !== "ended" ? null
  : typeof card.cause === "string" && receivedCause(card.cause, {}) ? "stopped_b"
  : card.endedBy === "other" ? "ended_b"
  : card.endedBy === "you" ? "ended_self"
  : null;

/** B's card at `msg` (an `errand_received` event with its `card`) in B's own conversation `conv` with Y. */
export function ErrandReceivedCard({ msg, conv }) {
  const { state } = useStore();
  const card = msg.system.card;
  // (Fails closed: a card in a state before the opening was posted, or one this page does not know, would tell B that X came.)
  if (!receivedCardDraws(card)) return null;
  const names = receivedNames(state, conv, card);
  const s = typeof card.conversationId === "string" && card.conversationId !== "" ? card.conversationId : null;
  const ending = receivedState(card, names, toldByLine(conv, msg.system.errandId, receivedEnding(card)));
  const open = card.state === "open";
  const link = s && (ending ? ending.link : true);
  // External disclosure (§3.5): X's mark stands beside X only when the visitor X is external; whose company the line names is `receivedCompany`'s.
  const visitor = card.askedBy?.agent && typeof card.askedBy.agent === "object" ? card.askedBy.agent : null;
  const visitorId = typeof visitor?.id === "string" ? visitor.id : null;
  const { other: xExternal, company } = receivedCompany(conv, msg.system, names);
  const x = externalOf(state, visitorId ?? xExternal?.agentId ?? null, visitor?.external ?? xExternal);
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      <div className="errand-face errand-received-card">
        {/* The whole sentence, as one, for a screen reader (the face splits it into the head's two lines and the body line). */}
        {open && <p className="sr-only errand-received-text">{receivedText(names)}</p>}
        <ErrandHead name={names.x} line1={receivedWho(names)} line2={receivedWhy(names)} wrap hidden={open} external={x ? { product: x.product } : null} />
        {company && <p className="muted errand-company">{company}</p>}
        {/* (Once it is done or ended, the card no longer invites me to write there: it says how it closed.) */}
        {open && (
          <p className="errand-body errand-received-body" aria-hidden="true">
            {RECEIVED_SAY_THERE}
          </p>
        )}
        {(ending || link) && (
          <div className="errand-foot">
            {ending ? <p className="errand-foot-state errand-received-state">{ending.text}</p> : <span className="errand-foot-state" />}
            {link && (
              <div className="errand-foot-actions">
                <ThreadLink conversationId={s} more className="errand-thread-link" />
              </div>
            )}
          </div>
        )}
      </div>
    </li>
  );
}
