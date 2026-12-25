import { sessionStorageForTab } from "./sessionStorage.js";
import { FIELDS } from "./ui/focusRules.js";

// A page that reloads itself (a file of its build that is gone: staleChunk.js; a build the site takes no more: staleBuild.js): not again and
// again, and not while somebody would lose something by it.

/** Limit each reload reason independently so a page that stays stale cannot loop. */
export const RELOAD_GUARD_MS = 30 * 1000;

function recentlyReloaded(storage, key, now) {
  let last;
  try {
    last = Number(storage?.getItem(key));
  } catch {
    return false;
  }
  return Boolean(last) && now() - last < RELOAD_GUARD_MS;
}

/**
 * Reloads the page to get the newest build's files — unless that was done for this reason (`key`) just now already, or could not be
 * remembered: no loop. False when it is only too soon.
 */
function reloadOnce(key, { storage = sessionStorageForTab(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  if (recentlyReloaded(storage, key, now)) return false;
  try {
    storage.setItem(key, String(now()));
  } catch {
    return true; // cannot remember it: do not risk a loop
  }
  reload();
  return true;
}

/** Resolves after `ms`, or as soon as the browser says it is online or the page is put away or looked at again. */
export const nextChance = (ms) =>
  new Promise((resolve) => {
    const now = () => {
      clearTimeout(timer);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
      resolve();
    };
    const timer = setTimeout(now, ms);
    window.addEventListener("online", now);
    document.addEventListener("visibilitychange", now);
  });

/** Whether the page may be reloaded is looked at again after this long at the most. */
export const ASK_AT_MOST_MS = 60 * 1000;
/** The app's own answers whether something is going on that a reload would lose, wherever in it that is (data/store.jsx: files not sent). */
const goingOn = new Set();
/** A page that reloads itself waits while `going()` says so. Returns what takes that back. */
export function reloadWaitsFor(going) {
  goingOn.add(going);
  return () => void goingOn.delete(going);
}
/** Somebody is writing in `el` now: it has the cursor, and the page is in sight. */
const writingIn = (el) => el === document.activeElement && document.visibilityState === "visible";
/**
 * What a reload would lose (`goingOn`, and the words in any field but a chat's box, whose words are kept: data/unsent.js), or whom it would
 * take the cursor from: somebody writing in a chat's box.
 */
const atWork = () =>
  [...goingOn].some((going) => going()) || [...document.querySelectorAll(FIELDS)].some((el) => el.value !== "" && (!el.closest(".composer") || writingIn(el)));
/** `reloadOnce`, once nothing would be lost by it and nobody be interrupted. */
export async function reloadWhenFree(key, deps) {
  while (atWork()) await nextChance(ASK_AT_MOST_MS);
  return reloadOnce(key, deps);
}
