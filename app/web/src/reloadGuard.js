import { sessionStorageForTab } from "./sessionStorage.js";
import { FIELDS } from "./ui/focusRules.js";

// A page that reloads itself (a file of its build that is gone: staleChunk.js; a build the site takes no more: staleBuild.js): not again and
// again, and not while somebody would lose something by it.

/** Limit each reload reason independently so a page that stays stale cannot loop. */
export const RELOAD_GUARD_MS = 30 * 1000;
/**
 * So often at the most for one reason, in one tab, while the page stays the same build: with a file that is missing for good a line that comes
 * and goes would have it reload for ever. After that the reload is the person's (the button of ui/ChunkBoundary.jsx).
 */
const RELOADS = 3;

/** The file this page starts from, by its address, which names its content: another build has another. */
export const ownBuild = () => document.querySelector('script[type="module"][src]')?.getAttribute("src");

/** What this tab remembers of the reloads for one reason: when the last was, and how many this build has had. */
function reloadsSoFar(storage, key) {
  try {
    const [at, times, build] = (storage?.getItem(key) ?? "").split(" ");
    return { at: Number(at), times: build === `${ownBuild()}` ? Number(times) : 0 };
  } catch {
    return { at: 0, times: 0 };
  }
}

/**
 * Reloads the page to get the newest build's files — unless that was done for this reason (`key`) just now already or as often as it may be,
 * or could not be remembered: no loop. False when it is only too soon.
 */
function reloadOnce(key, { storage = sessionStorageForTab(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  const { at, times } = reloadsSoFar(storage, key);
  if (times >= RELOADS) return true;
  if (at && now() - at < RELOAD_GUARD_MS) return false;
  try {
    storage.setItem(key, `${now()} ${times + 1} ${ownBuild()}`);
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
/**
 * What each field held when the person first went into it, which is what its form was opened with: nobody writes in a field without going into
 * it. (The page itself does not say it: React keeps a field's `defaultValue` the same as its value.) A field that stays on the page once it is
 * saved says what is saved, in `data-saved`.
 */
const openedWith = new WeakMap();
globalThis.document?.addEventListener("focus", ({ target: el }) => el instanceof Element && el.matches(FIELDS) && !openedWith.has(el) && openedWith.set(el, el.value), true);
/** Somebody is writing in `el` now: it has the cursor, and the page is in sight. */
const writingIn = (el) => el === document.activeElement && document.visibilityState === "visible";
/** Somebody has written in the field `el` of a form: it holds something else than it was opened with, or than is saved. */
const writtenIn = (el) => openedWith.has(el) && el.value !== (el.dataset.saved ?? openedWith.get(el));
/** What lies over the page until somebody closes it: a dialog (people picked for a group, a picture being cropped), a picture or a file looked at. */
const OPENED = '[aria-modal="true"]';
/**
 * What a reload would lose (`goingOn`, `OPENED`, and what is written in any field but a chat's box, whose words are kept: data/unsent.js), or
 * whom it would take the cursor from: somebody writing in a chat's box.
 */
const atWork = () =>
  document.querySelector(OPENED) !== null || [...goingOn].some((going) => going()) || [...document.querySelectorAll(FIELDS)].some((el) => (el.closest(".composer") ? el.value !== "" && writingIn(el) : writtenIn(el)));
/** `reloadOnce`, once nothing would be lost by it and nobody be interrupted. */
export async function reloadWhenFree(key, deps) {
  while (atWork()) await nextChance(ASK_AT_MOST_MS);
  return reloadOnce(key, deps);
}
