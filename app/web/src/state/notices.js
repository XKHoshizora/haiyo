// What a notice says, in one place (`noticeWords`): the chat draws it (pages/Messages.jsx, ErrandBits.jsx, MemoryChip.jsx) and the chat list's
// row repeats it (state/selectors.js `lastPreview`), so the two never name somebody differently. A notice whose names are ids is worded with
// the names now in data/viewmodel.js `noticeText`; those here need more than their event: the errand's card beside them. With what is needed
// not held, a notice says the service's own sentence (names of its moment).
import { errandLead, lineText, personClosedText, receivedWho, receivedWhy } from "../data/errandCopy.js";
import { memorySentence } from "../data/memoryPhrases.js";
import { isPersonCard, personTargetOf } from "../data/personErrand.js";
import { cardExternalFor, companyLine, externalsOf } from "../data/viewmodel.js";
import { entity, nameOf, ownerNameOf, shownNameOf } from "./selectors.js";

/**
 * The names a sentence of an errand takes, from its card (`card.target` is Y's AgentCard while A may still find Y; else `targetName`, Y's
 * name as stored with the errand) and the conversation's Agent X.
 */
export const cardNames = (state, conv, card) => {
  // An errand to a person: Y is the friend asked (`target` `{kind: "person", id, name, handle}`, data/personErrand.js), whose owner B is none.
  const person = personTargetOf(card);
  if (person) return { x: nameOf(state, conv.agentId) ?? "", y: shownNameOf(state, { id: person.id, displayName: person.name }), b: "", yHandle: person.handle };
  return {
    x: nameOf(state, conv.agentId) ?? "",
    y: card?.target ? shownNameOf(state, card.target) : typeof card?.targetName === "string" ? card.targetName : "",
    b: card?.target ? ownerNameOf(state, card.target) : "",
    yHandle: card?.target?.handle ?? "",
  };
};

/** Whether a card can name Y: Y's card now, or Y's name as stored with the errand (`targetName`). */
export const namesY = (card) => Boolean(card?.target) || typeof card?.targetName === "string";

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

/**
 * What an errand's notice says of who reads along (§3.5; W1/W2 finishing, D / #2), `{other, company}`: `said` what carries its `external` (A's
 * card, B's `system`); `other` what it says of the other side's Agent (`otherId`), `company` the line of that one and of this conversation's
 * own, each when it is external, in that order. Never attributed to an in-site other, never dropped when my own is external.
 */
function companyOn(conv, said, otherId, names) {
  const ownId = typeof conv.agentId === "string" ? conv.agentId : null;
  const about = (id, not = null) => externalsOf(said).find((raw) => cardExternalFor(raw, id, not)) ?? null;
  const other = about(typeof otherId === "string" ? otherId : null, ownId);
  const own = ownId === null ? null : about(ownId);
  return { other, company: [companyLine(other, names.other), companyLine(own, names.own)].filter(Boolean).join("") || null };
}
/** …on A's card (`names`: `cardNames`), the other being Y… */
export const askedCompany = (conv, card, names) => companyOn(conv, card, card.target?.id, { other: names.y, own: names.x || "Agent" });
/** …and in B's notice (its `system`; `names`: `receivedNames`), the other being the visitor X. */
export const receivedCompany = (conv, system, names) => companyOn(conv, system, system.card.askedBy?.agent?.id, { other: names.x, own: names.y });

/** The notice of errand `errandId` in `conv` as held now (the newest whose card `matches`), or null when it is not held here. */
export function heldNotice(conv, errandId, event, matches = Boolean) {
  if (typeof errandId !== "string") return null;
  for (const list of [conv.window?.messages, conv.messages].filter(Array.isArray)) {
    const m = list.findLast((x) => x.kind === "system" && x.system?.event === event && x.system.errandId === errandId && matches(x.system.card));
    if (m) return m;
  }
  return null;
}
/**
 * The errand's own card (`errand_received`: B's). It is where the vault card and a report take Y's name from: their shapes carry none (`{notes,
 * open}`, `{id, conversationId}`), so with the card paged out they say no name at all. (A line of A's says itself whom it is about.)
 */
export const errandCardOf = (conv, errandId, event = "errand") => heldNotice(conv, errandId, event)?.system.card ?? null;

/**
 * An errand's line `code` in words, the names as they are shown now: where the line is drawn, and at the foot of the card that says it instead.
 * `stored`: the service's own sentence (names of its moment), said where a name is needed that is not here — Y's owner is on Y's card alone.
 */
export const lineWords = (code, names, stored) => (code === "needs_approval" && !names.b ? stored : lineText(code, names));

/** A line that names nobody (its sentence needs no card). */
const NAMELESS = new Set(["done", "withdrawn", "ended_self", "ended_other", "expired", "ended_operator"]);
/** B's lines, in B's own conversation with Y, that name Y alone — the Agent of the conversation, known whatever is held. */
const NAMES_OWN = new Set(["asks_you", "done_b", "provisional_b", "stopped_b", "no_summary_b", "unsettled_b"]);

/** An errand's line in the conversation of the owner it went to: whom it is about, from the errand's card held here, or as the line itself says. */
function errandLineWords(state, conv, msg) {
  const { card, errandId } = msg.system;
  if (NAMES_OWN.has(card.code)) return lineText(card.code, receivedNames(state, conv, null));
  const held = errandCardOf(conv, errandId);
  const about = namesY(held) ? held : card;
  if (!namesY(about) && !NAMELESS.has(card.code)) return msg.text;
  const names = cardNames(state, conv, about);
  // (A friend asked is named wherever the card would name them: 「{P} 结束了这次提问。」 stands here once the card says only that it is over.)
  return isPersonCard(about) ? personClosedText(card.code, names) : lineWords(card.code, names, msg.text);
}

/** What the notice `msg` of `conv` says, names as they are shown now. */
export function noticeWords(state, conv, msg) {
  const { system } = msg;
  const event = conv.type === "agent" ? system?.event : null;
  // The chip of a change made; a card that asks first, one put away and one run out are the service's title.
  if (event === "memory_changed" && system.lines && system.status !== "pending" && system.status !== "discarded") return memorySentence({ ...system, name: entity(state, system.actorId)?.name || "Agent" });
  if (!system?.card) return msg.text;
  if (event === "errand_line") return errandLineWords(state, conv, msg);
  if (event === "errand") return namesY(system.card) ? errandLead(cardNames(state, conv, system.card)) : msg.text;
  if (event === "errand_received") {
    const names = receivedNames(state, conv, system.card);
    const { company } = receivedCompany(conv, system, names);
    return `${receivedWho(names)}${receivedWhy(names)}${company ? `。${company}` : ""}`;
  }
  return msg.text;
}
