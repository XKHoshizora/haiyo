// An errand to a person: whether a question card of S is OPEN — the one rule the card, the composer's chip and send, A's banner and A's
// card in A–X read alike, so that at its expiry (or any other end) all of them change together. No imports of the page's other modules:
// everything that decides it can read it.
import { isPast } from "../data/deadline.js";
import { serverNow } from "../api/serverClock.js";

const NONE = { closed: [], awaiting: null, declining: null };

/**
 * One life (design 2026-12-08 §6), THE rule: a person card — S's errand or A's card, `{state, close, expiresAt}` — is open iff its state is
 * `open`, it carries no `close`, and its `expiresAt` is a time still ahead by the service's clock. Anything else is closed: a `close` set,
 * any other state, and an `expiresAt` missing or passed (the deadline reached before the service closed it).
 */
export function personIsOpen(e, now = serverNow()) {
  if (!e || e.state !== "open" || (e.close ?? null) !== null) return false;
  return typeof e.expiresAt === "string" && Number.isFinite(Date.parse(e.expiresAt)) && !isPast(e.expiresAt, now);
}

/**
 * Where question card `errandId` of S is at `now` (the service's clock), given S's errand (`errand`, the page's shape) and what this page
 * remembers of S's cards (`memory`, data/model.js `questionMemory`):
 * - "open": S's errand is this card's and open by the one rule (`personIsOpen`), and nothing here closed it;
 * - "declining": P pressed 不回答 and its 撤销 window runs (the request not sent yet);
 * - "pending": its opening came before S's word on it (no state to say yet);
 * - "closed": anything else — closed by the service (`close`), expired, refused `errand_closed`, or an older card.
 */
export function questionStatus(errand, errandId, memory = NONE, now = serverNow()) {
  const held = memory ?? NONE;
  if (typeof errandId !== "string") return "closed";
  if ((held.closed ?? []).includes(errandId)) return "closed";
  if (held.declining === errandId) return "declining";
  if (errand?.targetKind === "person" && errand.id === errandId) return personIsOpen(errand, now) ? "open" : "closed";
  return held.awaiting === errandId ? "pending" : "closed";
}

/** Whether card `errandId` is open (`questionStatus`). */
export const questionIsOpen = (errand, errandId, memory, now) => questionStatus(errand, errandId, memory, now) === "open";
