// An errand to a person (design 2026-12-04 Revision 2): what the page reads of S, P's conversation with A's Agent X, where X's opening is a
// question card. Everything here reads the page's own shape of S (`conv.errand`, its person fields read by data/personErrand.js) and of
// its messages (`question`, `errandReplyOf`): a conversation without a person errand reads nothing here.
import { isPast } from "../data/deadline.js";
import { serverNow } from "../api/serverClock.js";
import { THREAD_TAG_MINE, threadTag } from "../data/errandCopy.js";
import { nameOf, ownerOf } from "./selectors.js";
import { isObserved, socialEnds } from "./social.js";

/** S's errand when it is an errand to a person (whoever reads it: P, or A as an observer), else null. */
export const personErrandOf = (conv) => (conv?.type === "social" && conv.errand?.targetKind === "person" ? conv.errand : null);

/**
 * Whether `conv` is a conversation of a person and an Agent (one participant is no Agent of it): where a person errand's S is, so an older
 * question card is drawn as one even while S's `errand` names a later errand or none. An Agent errand's S (two Agents) never is.
 */
export function personThread(conv) {
  if (conv?.type !== "social") return false;
  const agents = new Set((conv.social?.agents ?? []).map((a) => a.id));
  return (conv.social?.participants ?? []).some((id) => !agents.has(id));
}

/** Whether message `msg` of `conv` is drawn as a question card: X's opening of a person errand, in a person's conversation with X. */
export const isQuestionCard = (conv, msg) => typeof msg?.question === "string" && (personErrandOf(conv) !== null || personThread(conv));

/**
 * Whether the question of errand `errandId` is open in `conv` at `now` (the service's clock): it is S's errand now, `open` (consulting or
 * not: P may still reply), and its lifetime has not run out. Any other card of S is closed.
 */
export function questionOpen(conv, errandId, now = serverNow()) {
  const errand = personErrandOf(conv);
  return errand !== null && errand.id === errandId && errand.state === "open" && !isPast(errand.expiresAt, now);
}

/** The ms left of the open question's lifetime at `now`, or null when it has no time. */
export function questionLeft(conv, now = serverNow()) {
  const at = Date.parse(personErrandOf(conv)?.expiresAt ?? "");
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/**
 * The names a question card of `msg` says: X (the Agent that asks; as asked when it is S's errand, else its name now), A (X's owner; the
 * same), and P (the person asked: the other end of S, for A's header).
 */
export function questionNames(state, conv, msg) {
  const errand = personErrandOf(conv);
  const current = errand !== null && errand.id === msg?.question ? errand : null;
  const agentId = current?.initiatorId ?? msg?.from ?? null;
  const x = current?.agentName ?? (agentId ? nameOf(state, agentId) : "");
  const owner = errand?.ownerId ?? (agentId ? ownerOf(state, agentId) : null);
  const a = current?.ownerName ?? errand?.ownerName ?? (owner ? nameOf(state, owner) : "");
  return { x, a, y: nameOf(state, socialEnds(state, conv).otherId) };
}

/**
 * The open question P can reply to in `conv` with the composer's chip (R2-1): `{errandId, names}`, or null — not a person errand, not open,
 * not mine to answer (A, as an observer, has no chip; at most one card is open per A × P, and it is S's errand).
 */
export function openQuestionFor(state, conv) {
  const errand = personErrandOf(conv);
  if (errand === null || isObserved(conv) || errand.targetId !== state.account?.id || !questionOpen(conv, errand.id)) return null;
  return { errandId: errand.id, names: questionNames(state, conv, { question: errand.id }) };
}

/** The quiet tag on a message of a question's thread (`errandReplyOf`), or null: 「{A} 的问题」; A, who asked, reads 你的问题. */
export function threadTagOf(state, conv, msg) {
  if (typeof msg?.errandReplyOf !== "string" || msg.question || !(personErrandOf(conv) !== null || personThread(conv))) return null;
  if (isObserved(conv)) return THREAD_TAG_MINE;
  return threadTag(questionNames(state, conv, { question: msg.errandReplyOf, from: socialEnds(state, conv).agentId }));
}
