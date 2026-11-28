// The service's clock as this page knows it. Every answer of the service carries an HTTP `Date` header (whole seconds, set when the
// answer was made): an answer sent at `sentAt` and received at `receivedAt` (device clock) says the service's clock minus the device's lies
// in [date − receivedAt, date + 1000 − sentAt]. The estimate kept is the middle of the last such interval that disagreed with it, so answers
// that agree (most) change nothing and a countdown never jitters; a device clock that jumps is caught at the next answer. Read where a
// moment the service keeps must not depend on the device's clock being right (an errand's 撤回 window, fix round 1 finding 4). Before any
// answer is read it is the device's clock.

/** The longest round trip read: a slower answer says too little. */
const MAX_ROUND_TRIP_MS = 3000;

/** The service's clock minus the device's (ms). */
let offset = 0;

/** Reads one answer's `Date` header (a string or null), sent and received at those device times. Anything unreadable is ignored. */
export function noteServerDate(date, sentAt, receivedAt) {
  if (typeof date !== "string" || !Number.isFinite(sentAt) || !Number.isFinite(receivedAt)) return;
  const at = Date.parse(date);
  const trip = receivedAt - sentAt;
  if (!Number.isFinite(at) || trip < 0 || trip > MAX_ROUND_TRIP_MS) return;
  const low = at - receivedAt;
  const high = at + 1000 - sentAt;
  if (offset >= low && offset <= high) return;
  offset = Math.round((low + high) / 2);
}

/** The service's time now, as well as this page knows it (ms since the epoch). */
export const serverNow = () => Date.now() + offset;

/** Forgets what was learnt (tests; a new page starts so). */
export function resetServerClock() {
  offset = 0;
}
