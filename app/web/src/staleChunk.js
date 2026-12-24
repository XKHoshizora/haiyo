import { recentlyReloaded } from "./reloadGuard.js";
import { sessionStorageForTab } from "./sessionStorage.js";
export { RELOAD_GUARD_MS } from "./reloadGuard.js";

const KEY = "stale-chunk-reload";

/** Reloads the page to get the newest build's files — unless that was done just now already, or could not be remembered: no loop. */
function reloadOnce({ storage = sessionStorageForTab(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  if (!storage || recentlyReloaded(storage, KEY, now)) return;
  try {
    storage.setItem(KEY, String(now()));
  } catch {
    return; // cannot remember it: do not risk a loop
  }
  reload();
}

/** The file a page of ours starts from, by its address, which names its content: another build has another. */
const ENTRY = /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/;
/** The build the server has, asked of the server itself: "newer" than the one this page runs, the "same", or null: no answer, or no page of ours (a hotel's sign-in). */
async function buildThere() {
  const own = document.querySelector('script[type="module"][src]')?.getAttribute("src");
  if (!own) return null;
  try {
    const res = await fetch("/", { cache: "no-store" });
    const theirs = res.ok ? ENTRY.exec(await res.text())?.[1] : undefined;
    return theirs === undefined ? null : theirs === own ? "same" : "newer";
  } catch {
    return null;
  }
}

/** How long a page whose file failed to load, though the server still has it, is given to be gone (ms). */
export const LEAVING_MS = 2000;
/**
 * What a chunk that failed to load asks for. A newer build there: this one's file is gone, the page reloads. The same: the file was lost on
 * its way, and a reload helps — or the page is being left. Safari drops what a page still loads the moment another address is asked for, and a
 * reload then took the place of where the person was going; so only a page still here a little later reloads. No answer: nothing would come.
 */
async function reloadIfItHelps(deps) {
  const there = await buildThere();
  if (there === "same") await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
  if (there !== null) reloadOnce(deps);
}

let optional = 0;
/**
 * Loads a chunk the app can do without (the PDF drawing). A failed load is its caller's to say (「现在打不开…」) and reloads nothing: a phone
 * that lost its signal is not a stale page. Only when the server has a newer build — this one's file is gone for good, and "later" would
 * never come — the page reloads itself, as for any other chunk.
 */
export async function optionalChunk(load, deps) {
  let failure;
  optional++;
  try {
    return await load();
  } catch (err) {
    failure = err;
  } finally {
    optional--;
  }
  if ((await buildThere()) === "newer") reloadOnce(deps);
  throw failure;
}

/**
 * After a deploy an open tab asks for chunk files that no longer exist (`vite:preloadError`). The first time, the page
 * reloads itself to get the new ones (`reloadIfItHelps`); if that happened just now already, the error is left to the error boundary.
 * @returns {() => void} removes the listener
 */
export function installStaleChunkReload({ target = window, storage = sessionStorageForTab(), ...deps } = {}) {
  const onError = () => {
    // (`optionalChunk` has the failure itself: Vite throws it once this event has passed. Taken here, it would load as nothing.)
    if (optional === 0) reloadIfItHelps({ storage, ...deps });
  };
  target.addEventListener("vite:preloadError", onError);
  return () => target.removeEventListener("vite:preloadError", onError);
}
