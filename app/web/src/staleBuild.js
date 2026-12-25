import { reloadWhenFree } from "./reloadGuard.js";
import { WEB_BUILD } from "./build.js";

export { RELOAD_GUARD_MS } from "./reloadGuard.js";

const KEY = "stale-build-reload";

/** Whether the site's answer (`GET /api/site`) names a build floor above this bundle's: only a whole number does. */
export const buildTooOld = (site) => Number.isInteger(site?.minWebBuild) && site.minWebBuild > WEB_BUILD;

let waiting = false;
/**
 * Reloads the page to get the newer bundle, once nothing would be lost by it and nobody be interrupted (`reloadWhenFree`: a file going up,
 * somebody writing) — once; if that happened just now already (the deploy still serves the old files), nothing. Asked by the sync engine
 * with each connection's site answer: at load and at every reconnect (a switch-on restarts the service, which closes every socket); while
 * one still waits, the next adds nothing. Resolves once it is decided.
 */
export async function reloadForBuild(deps) {
  if (waiting) return;
  waiting = true;
  await reloadWhenFree(KEY, deps);
  waiting = false;
}
