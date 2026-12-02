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
} from "../data/errandCopy.js";
import { nameOf } from "../state/selectors.js";
import { cardExternalFor, companyLine, externalOf } from "../data/viewmodel.js";
import { ErrandHead, ThreadLink } from "./ErrandCard.jsx";

/** A name of `askedBy` as the service sends it: the display name itself, or a principal-like object with one. */
const nameIn = (value) =>
  typeof value === "string" ? value : value && typeof value === "object" ? (typeof value.displayName === "string" ? value.displayName : typeof value.name === "string" ? value.name : "") : "";

/**
 * The names B's card takes: A and X from `askedBy`, Y the Agent of this conversation. A name the service did not send reads as the word for
 * one it cannot name (「某人」, 「Agent」, as the contacts page's rows do), never an empty gap in the sentence.
 */
export const receivedNames = (state, conv, card) => ({
  a: nameIn(card?.askedBy?.owner) || "某人",
  x: nameIn(card?.askedBy?.agent) || "Agent",
  y: nameOf(state, conv.agentId) || "Agent",
});

/** The states B's card is drawn in: the service writes it only once the opening is posted (design §3.6); anything else draws nothing. */
const DRAWN = new Set(["open", "done", "ended"]);

/**
 * What the card says of where the thread is: `{text, link}` (`link`: 查看对话 follows it). Open — who came; done — 已谈完; ended with a cause
 * the card names — that Y could not answer and why (B's own state, to B alone); any other end — 已结束。, or 对方结束了这次对话。 only when the
 * card says the other side ended it (`endedBy: "other"`, relative to B; `"you"` or null: the sentence that is true whoever ended it).
 */
export function receivedState(card, names) {
  if (card.state === "done") return { text: RECEIVED_DONE, link: true };
  if (card.state === "ended") {
    const cause = typeof card.cause === "string" ? receivedCause(card.cause, names) : null;
    if (cause) return { text: `${receivedStopped(names)}${cause}`, link: false };
    return { text: card.endedBy === "other" ? RECEIVED_ENDED_OTHER : RECEIVED_ENDED_SELF, link: false };
  }
  return null;
}

/** B's card at `msg` (an `errand_received` event with its `card`) in B's own conversation `conv` with Y. */
export function ErrandReceivedCard({ msg, conv }) {
  const { state } = useStore();
  const card = msg.system.card;
  // (Fails closed: a card in a state before the opening was posted, or one this page does not know, would tell B that X came.)
  if (!DRAWN.has(card.state)) return null;
  const names = receivedNames(state, conv, card);
  const s = typeof card.conversationId === "string" && card.conversationId !== "" ? card.conversationId : null;
  const ending = receivedState(card, names);
  const open = card.state !== "ended";
  const link = s && (ending ? ending.link : true);
  // X external (§3.5, "beside the initiator in errand_received"; W1 carried K1): its mark, and the company line of the card's `external`.
  // (The card's `external` only when it is X's, never Y's — this conversation's Agent — said of X: fix round 1, finding 2.)
  const visitor = card.askedBy?.agent && typeof card.askedBy.agent === "object" ? card.askedBy.agent : null;
  const visitorId = typeof visitor?.id === "string" ? visitor.id : null;
  const xExternal = cardExternalFor(card.external, visitorId, conv.agentId ?? null);
  const x = externalOf(state, visitorId ?? xExternal?.agentId ?? null, visitor?.external ?? xExternal);
  const company = companyLine(xExternal, names.x);
  return (
    <li className="msg-memory errand-row" data-msg={msg.id}>
      <div className="errand-face errand-received-card">
        {/* The whole sentence, as one, for a screen reader (the face splits it into the head's two lines and the body line). */}
        {open && <p className="sr-only errand-received-text">{receivedText(names)}</p>}
        <ErrandHead name={names.x} line1={receivedWho(names)} line2={receivedWhy(names)} wrap hidden={open} external={x ? { product: x.product } : null} />
        {company && <p className="muted errand-company">{company}</p>}
        {/* (Once it ended, the card no longer invites me to write there: it says how it ended.) */}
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
