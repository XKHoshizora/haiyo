// The one-time hint under A's first errand card (design A, 2026-11-30): 「{X} 只会说卡片上给你看过的内容；保险箱里没被你点到的，会先问你。」
// is shown once per person per browser, under the first errand card that person sees while it is held, until it is closed. What this
// browser remembers of it (localStorage, per account): which errand's card it went under, and whether it was closed. Nothing is sent to
// the service. A storage that cannot be read or written keeps it in this page's memory only: then it shows under the first such card of
// the visit, and again on the next visit.

const PREFIX = "agent-family:errand-hint:";
/** Kept for a storage that refuses (private mode, disabled, full): this page's own copy. */
const memory = new Map();

const keyOf = (who) => `${PREFIX}${who ?? ""}`;
const valid = (r) => r !== null && typeof r === "object" && typeof r.errandId === "string" && typeof r.dismissed === "boolean";

/** `{errandId, dismissed}` for `who` (an account id), or null when the hint has not been shown yet. */
export function readErrandHint(who) {
  const key = keyOf(who);
  let raw;
  try {
    raw = globalThis.localStorage.getItem(key);
  } catch {
    return memory.get(key) ?? null;
  }
  if (raw === null || raw === undefined) return memory.get(key) ?? null;
  try {
    const record = JSON.parse(raw);
    return valid(record) ? record : null;
  } catch {
    return null;
  }
}

/** Remembers `record` (`{errandId, dismissed}`) for `who`: in the storage when it takes it, and in this page's memory always. */
export function writeErrandHint(who, record) {
  const key = keyOf(who);
  memory.set(key, record);
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(record));
  } catch {
    // this page's memory only
  }
}

/** Forgets this page's memory (tests: a new visit). */
export function forgetErrandHintMemory() {
  memory.clear();
}
