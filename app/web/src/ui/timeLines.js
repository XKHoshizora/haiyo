// A conversation's time lines (the owner's choice, 2026-12-16: version B, as WeChat): no time over each message; a centred line with the
// time before the first message shown, and before a message that comes after a pause. Which messages get one is decided here, from the
// messages' own times; what it says is the message's `atLine` (data/viewmodel.js `formatTimeLine`, by the clock its other times use).
import { formatTimeLine } from "../data/viewmodel.js";

/** A pause long enough for a time line of its own. */
export const PAUSE_MS = 5 * 60_000;

const timeOf = (msg) => {
  const ms = Date.parse(msg?.createdAt ?? "");
  return Number.isFinite(ms) ? ms : null;
};

/**
 * id → label of the messages a time line stands before: the first of `messages` that is drawn (`drawn(msg)`), and each drawn one after a
 * pause of PAUSE_MS or more since the drawn one before it. A message with no time takes none (and keeps the one before as its reference).
 */
export function timeLinesFor(messages, { drawn = () => true } = {}) {
  const out = new Map();
  let last = null;
  let first = true;
  for (const msg of messages) {
    if (!drawn(msg)) continue;
    const at = timeOf(msg);
    if (at === null) continue;
    if (first || at - last >= PAUSE_MS) out.set(msg.id, msg.atLine);
    first = false;
    last = at;
  }
  return out;
}

/**
 * The line before a reply still being written at the end of the list, when its message will take one (the last drawn message is a pause
 * ago, or there is none): drawn now, so that nothing moves when the message comes in its place. Null otherwise.
 */
export function tailTimeLine(messages, { now = Date.now(), drawn = () => true } = {}) {
  let last = null;
  for (const msg of messages) if (drawn(msg) && timeOf(msg) !== null) last = timeOf(msg);
  return last === null || now - last >= PAUSE_MS ? formatTimeLine(now, now) : null;
}
