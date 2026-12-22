import { recentlyReloaded } from "./reloadGuard.js";
import { sessionStorageForTab } from "./sessionStorage.js";
export { RELOAD_GUARD_MS } from "./reloadGuard.js";

const KEY = "stale-chunk-reload";

/**
 * After a deploy an open tab asks for chunk files that no longer exist (`vite:preloadError`). The first time, the page
 * reloads itself to get the new ones; if that happened just now already, the error is left to the error boundary.
 * @returns {() => void} removes the listener
 */
let optional = 0;
/**
 * Loads a chunk the app can do without (the PDF drawing): while it loads, a failed load is its caller's to say (「现在打不开…」) and never
 * reloads the page — a phone that lost its signal is not a stale page.
 */
export async function optionalChunk(load) {
  optional++;
  try {
    return await load();
  } finally {
    optional--;
  }
}

export function installStaleChunkReload({ target = window, storage = sessionStorageForTab(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  const onError = (event) => {
    if (optional > 0) {
      // (Vite throws the error again unless the event is taken: the caller's own `catch` has it either way.)
      event?.preventDefault?.();
      return;
    }
    if (recentlyReloaded(storage, KEY, now)) return;
    try {
      storage?.setItem(KEY, String(now()));
    } catch {
      return; // cannot remember it: do not risk a loop
    }
    reload();
  };
  target.addEventListener("vite:preloadError", onError);
  return () => target.removeEventListener("vite:preloadError", onError);
}
