// An errand to a person: whether a question card of S is OPEN — the one rule the card, the composer's chip and send, and A's banner read
// alike, so that at its expiry (or any other end) all three change together. No imports of the page's other modules: everything that
// decides it can read it.
import { isPast } from "../data/deadline.js";
import { serverNow } from "../api/serverClock.js";

const NONE = { closed: [], awaiting: null, declining: null };

/**
 * Where question card `errandId` of S is at `now` (the service's clock), given S's errand (`errand`, the page's shape) and what this page
 * remembers of S's cards (`memory`, data/model.js `questionMemory`):
 * - "open": S's errand is this card's, `open` (consulting or not) or settled (`done`: still answerable, task R1b) and its `expiresAt` is
 *   in the future, and nothing here closed it;
 * - "declining": P pressed 不回答 and its 撤销 window runs (the request not sent yet);
 * - "pending": its opening came before S's word on it (no state to say yet);
 * - "closed": anything else — answered and settled, declined, expired, ended, refused `errand_closed`, or an older card.
 */
export function questionStatus(errand, errandId, memory = NONE, now = serverNow()) {
  const held = memory ?? NONE;
  if (typeof errandId !== "string") return "closed";
  if ((held.closed ?? []).includes(errandId)) return "closed";
  if (held.declining === errandId) return "declining";
  if (errand?.targetKind === "person" && errand.id === errandId) {
    // (Task R1b: a card X settled — `done` — stays answerable by P until its lifetime ends; the service admits P's reply to it. A's banner
    // reads `done` as 已办完 before it asks this: state/social.js `personBanner`.)
    return (errand.state === "open" || errand.state === "done") && typeof errand.expiresAt === "string" && Number.isFinite(Date.parse(errand.expiresAt)) && !isPast(errand.expiresAt, now)
      ? "open"
      : "closed";
  }
  return held.awaiting === errandId ? "pending" : "closed";
}

/** Whether card `errandId` is open (`questionStatus`). */
export const questionIsOpen = (errand, errandId, memory, now) => questionStatus(errand, errandId, memory, now) === "open";
