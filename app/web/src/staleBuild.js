import { recentlyReloaded } from "./reloadGuard.js";
import { sessionStorageForTab } from "./sessionStorage.js";
import { WEB_BUILD } from "./build.js";

export { RELOAD_GUARD_MS } from "./reloadGuard.js";

const KEY = "stale-build-reload";

/** Whether the site's answer (`GET /api/site`) names a build floor above this bundle's: only a whole number does. */
export const buildTooOld = (site) => Number.isInteger(site?.minWebBuild) && site.minWebBuild > WEB_BUILD;

/**
 * Reloads the page to get the newer bundle — once; if that happened just now already (the deploy still serves the old files), nothing.
 * Asked by the sync engine with each connection's site answer: at load and at every reconnect (a switch-on restarts the service, which
 * closes every socket). Whether it reloaded.
 */
export function reloadForBuild({ storage = sessionStorageForTab(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  if (recentlyReloaded(storage, KEY, now)) return false;
  try {
    if (!storage) return false;
    storage.setItem(KEY, String(now()));
  } catch {
    return false; // cannot remember it: do not risk a loop
  }
  reload();
  return true;
}
