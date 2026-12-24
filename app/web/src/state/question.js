// An errand to a person (design 2026-12-04 Revision 2): what the page reads of S, P's conversation with A's Agent X, where X's opening is a
// question card. Everything here reads the page's own shape of S (`conv.errand`, its person fields read by data/personErrand.js), of its
// messages (`question`, `errandReplyOf`) and what the page remembers of its cards (`state.questions`, `state.replyTo`): a conversation
// without a person errand reads nothing here. Whether a card is open is one rule (state/questionOpen.js).
import { serverNow } from "../api/serverClock.js";
import { isPersonThread } from "../data/personErrand.js";
import { THREAD_TAG_MINE, threadTag } from "../data/errandCopy.js";
import { nameOf, ownerOf, publishBlock } from "./selectors.js";
import { isObserved, socialEnds } from "./social.js";
import { questionStatus } from "./questionOpen.js";

/** S's errand when it is an errand to a person (whoever reads it: P, or A as an observer), else null. */
export const personErrandOf = (conv) => (conv?.type === "social" && conv.errand?.targetKind === "person" ? conv.errand : null);

/** Whether `conv` is a conversation of a person and an Agent (data/personErrand.js `isPersonThread`). */
export const personThread = (conv) => conv?.type === "social" && isPersonThread(conv);

/** Whether message `msg` of `conv` is drawn as a question card: X's opening of a person errand, in a person's conversation with X. */
export const isQuestionCard = (conv, msg) => typeof msg?.question === "string" && (personErrandOf(conv) !== null || personThread(conv));

/** What this page remembers of `conv`'s question cards (data/model.js `questionMemory`'s shape). */
const memoryOf = (state, conv) => state.questions?.[conv?.id] ?? null;

/** Where question card `errandId` of `conv` is now: "open" | "declining" | "pending" | "closed" (state/questionOpen.js). */
export const questionStatusIn = (state, conv, errandId, now = serverNow()) => questionStatus(personErrandOf(conv), errandId, memoryOf(state, conv), now);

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
  const agentId = current?.initiatorId ?? msg?.from ?? socialEnds(state, conv).agentId ?? null;
  const x = current?.agentName ?? (agentId ? nameOf(state, agentId) : "");
  const owner = errand?.ownerId ?? (agentId ? ownerOf(state, agentId) : null);
  const a = current?.ownerName ?? errand?.ownerName ?? (owner ? nameOf(state, owner) : "");
  return { x, a, y: nameOf(state, socialEnds(state, conv).otherId) };
}

/** Whether I am the person asked in `conv` (P: a speaker of S, S's errand's target) — never A, who watches. */
const askedHere = (state, conv) => {
  const errand = personErrandOf(conv);
  return errand !== null && !isObserved(conv) && errand.targetId === state.account?.id;
};

/**
 * What P's composer in `conv` knows of the question cards (R2-1), or null where there are none to answer (not S, or not P):
 * - `openId`: the card open now (at most one per A × P: S's errand), or null;
 * - `replyTo`: the card the next message answers (chosen once: data/model.js `setReplyTo`), or null; `status` its `questionStatusIn`;
 * - `names`: whose question `replyTo` is (else the open one's), for the chip;
 * - `offered`: the last card whose chip went on by itself (it never does twice).
 */
export function composerQuestion(state, conv, now = serverNow()) {
  if (!askedHere(state, conv)) return null;
  const errand = personErrandOf(conv);
  const openId = questionStatusIn(state, conv, errand.id, now) === "open" ? errand.id : null;
  const replyTo = state.replyTo?.[conv.id] ?? null;
  return {
    openId,
    replyTo,
    status: replyTo === null ? null : questionStatusIn(state, conv, replyTo, now),
    names: questionNames(state, conv, { question: replyTo ?? openId ?? errand.id }),
    offered: memoryOf(state, conv)?.offered ?? null,
    pressed: memoryOf(state, conv)?.pressed ?? 0,
  };
}

/**
 * Why there is no box to write in, in `conv` (`publishBlock`), or null when there is one. Closed to ordinary messages while a question card
 * is open to me there, the box stays, for the answer alone.
 */
export function writingHeld(state, conv, question = composerQuestion(state, conv)) {
  const block = publishBlock(state, conv);
  return block?.kind === "social" && question?.openId != null ? null : block;
}

/** The quiet tag on a message of a question's thread (`errandReplyOf`), or null: 「{A} 的问题」; A, who asked, reads 你的问题. */
export function threadTagOf(state, conv, msg) {
  if (typeof msg?.errandReplyOf !== "string" || msg.question || !(personErrandOf(conv) !== null || personThread(conv))) return null;
  if (isObserved(conv)) return THREAD_TAG_MINE;
  return threadTag(questionNames(state, conv, { question: msg.errandReplyOf, from: socialEnds(state, conv).agentId }));
}
