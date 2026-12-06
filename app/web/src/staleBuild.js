import { WEB_BUILD } from "./build.js";

/** A reload for an old build is tried at most once in this long (as a stale chunk's: a page that stays old cannot reload in a loop). */
export const RELOAD_GUARD_MS = 30 * 1000;
const KEY = "stale-build-reload";

/** Whether the site's answer (`GET /api/site`) names a build floor above this bundle's: only a whole number does. */
export const buildTooOld = (site) => Number.isInteger(site?.minWebBuild) && site.minWebBuild > WEB_BUILD;

/**
 * Reloads the page to get the newer bundle — once; if that happened just now already (the deploy still serves the old files), nothing.
 * Asked by the sync engine with each connection's site answer: at load and at every reconnect (a switch-on restarts the service, which
 * closes every socket). Whether it reloaded.
 */
export function reloadForBuild({ storage = safeStorage(), now = () => Date.now(), reload = () => window.location.reload() } = {}) {
  let last = 0;
  try {
    last = Number(storage?.getItem(KEY)) || 0;
  } catch {
    /* no storage: nothing is remembered, so nothing is risked below */
  }
  if (last && now() - last < RELOAD_GUARD_MS) return false;
  try {
    if (!storage) return false;
    storage.setItem(KEY, String(now()));
  } catch {
    return false; // cannot remember it: do not risk a loop
  }
  reload();
  return true;
}

function safeStorage() {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}
