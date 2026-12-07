// An errand to a person (an Agent asks one of its owner's friends; design 2026-12-04 Revision 2, task P6): EVERY read of the wire the service gives it, in
// this one module, so a shape that differs at integration is a change here alone. The wire (etp-build-notes N12, etp-P2-report "Exact wire
// shapes", etp-P3-prompt):
// - sync's `errand` on S (the P–X conversation) for a person errand adds `targetKind: "person"`, `ownerId`, `ownerName`, `agentName`,
//   `expiresAt` (ISO or null) and `close` (one life, design 2026-12-08 §6: null while open; to A how it closed — `answered`, `ended_self`,
//   `ended_other`, or a line's code —, to P only `"closed"`); an Agent errand has no `targetKind` (and adds nothing here);
// - a message of S: the opening is X's text whose wire carries `errand: { id }` (a report carries `errand` too, with `report: true`: not an
//   opening); every message of the thread carries `errandReplyOf: <errand id>`;
// - A's card (`system.card` of an `errand` event): for a person `targetKind: "person"`, `expiresAt`, `close` (as S's, A's values), and
//   `target` `{ kind: "person", id, name, handle }` (or null: only the head's names read it); an open person card carries `supplement`:
//   X's held supplement `{ text, holdUntil }` while its preview runs, else null (撤回 / 立即发送 are the opening's routes, both bound to
//   the supplement shown by its `holdUntil` — review #1);
// - the send request takes an optional `errandReplyOf`; a reply or a decline to a card that is not open is refused `errand_closed`;
// - `POST /api/errands/:id/decline` (P only; its path is built in api/routes.js `declineErrand`, where every path is).

/** The one refusal of a reply or a decline to a question that is not open (closed, expired, another's: one answer for every cause). */
export const ERRAND_CLOSED = "errand_closed";
/** Whether a refusal (an ApiError) is `errand_closed`. */
export const isErrandClosed = (error) => error?.code === ERRAND_CLOSED;

const text = (v) => (typeof v === "string" && v !== "" ? v : null);

/**
 * What S's `errand` adds for a person errand, read into the page's shape (data/model.js `errandField` spreads it): `{}` for an Agent
 * errand, so its shape is exactly what it was. A field out of its shape reads as its safe value: no name, no time; `close` a non-empty
 * string or null (one life §6: how it closed; a card with no time is closed by the one rule, state/questionOpen.js).
 */
export function personErrandFields(errand) {
  if (!errand || typeof errand !== "object" || errand.targetKind !== "person") return {};
  return {
    targetKind: "person",
    ownerId: text(errand.ownerId),
    ownerName: text(errand.ownerName),
    agentName: text(errand.agentName),
    expiresAt: text(errand.expiresAt),
    close: text(errand.close),
  };
}

/** Whether A's card (`system.card` of an `errand` event) is a card to a friend: the wire's `targetKind` alone (one life §6). */
export const isPersonCard = (card) => card?.targetKind === "person";

/** The errand a message of S opens (X's opening: a text whose wire carries `errand: { id }`, never a report), or null. */
export function questionOf(m) {
  if (!m || m.kind !== "text" || m.report === true) return null;
  return m.errand && typeof m.errand === "object" ? text(m.errand.id) : null;
}

/**
 * The errand a message of S opens when it is X's opening (`questionOf`) AND X's: sent by an Agent of the conversation (`social.agents`, S's
 * one Agent for a person errand), never a person's — a stray `errand.id` on anyone else's message is ordinary text. Else null.
 */
export function openingOf(m, social) {
  const id = questionOf(m);
  if (id === null || typeof m.senderId !== "string") return null;
  return (social?.agents ?? []).some((a) => a?.id === m.senderId) ? id : null;
}

/**
 * Whether a social conversation is a person's with an Agent (one participant is no Agent of it): where a person errand's S is — so a
 * question card of it is drawn as one even while S's `errand` names a later errand or none. An Agent errand's S (two Agents) never is.
 * `conv`: the page's (or the model's) conversation, `{errand, social}`.
 */
export function isPersonThread(conv) {
  if (conv?.errand?.targetKind === "person") return true;
  const agents = new Set((conv?.social?.agents ?? []).map((a) => a?.id));
  const parts = conv?.social?.participants ?? [];
  return agents.size > 0 && parts.some((id) => !agents.has(id));
}

/** The errand a message belongs to (`errandReplyOf`), or null. */
export const replyOfMessage = (m) => text(m?.errandReplyOf);

/** A's card's recipient when it is a person (`target.kind === "person"`): `{id, name, handle}`, or null (an Agent, or no target). */
export function personTargetOf(card) {
  const t = card?.target;
  if (!t || typeof t !== "object" || t.kind !== "person" || typeof t.id !== "string") return null;
  return { id: t.id, name: typeof t.name === "string" ? t.name : "", handle: typeof t.handle === "string" ? t.handle : "" };
}

/**
 * X's supplement held on A's card to a friend (the integrated fix round, C: `card.supplement`, `{ text, holdUntil }` while its preview
 * runs, else null or absent): `{text, holdUntil}`, or null for anything out of that shape.
 */
export function supplementOf(card) {
  const s = card?.supplement;
  if (!s || typeof s !== "object" || text(s.text) === null || text(s.holdUntil) === null || Number.isNaN(Date.parse(s.holdUntil))) return null;
  return { text: s.text, holdUntil: s.holdUntil };
}

/** A send request's body with the chip's errand (`errandReplyOf`), or the body as it was when there is none. */
export const withReplyOf = (body, errandId) => (typeof errandId === "string" && errandId !== "" ? { ...body, errandReplyOf: errandId } : body);
