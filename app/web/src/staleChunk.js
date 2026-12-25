import { ASK_AT_MOST_MS, nextChance, ownBuild, reloadWhenFree } from "./reloadGuard.js";
import { sessionStorageForTab } from "./sessionStorage.js";
export { RELOAD_GUARD_MS } from "./reloadGuard.js";

const KEY = "stale-chunk-reload";

const CHUNK_FAILURE = /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i;
/** The rejected dynamic import of a chunk, or its styles, that did not come (as against any other error). */
export const isChunkLoadError = (error) => error?.name === "ChunkLoadError" || CHUNK_FAILURE.test(String(error?.message ?? ""));

/** The server is asked again after this long, then after twice as long each time, up to ASK_AT_MOST_MS. */
export const ASK_AGAIN_MS = 5000;

/** The file a page of ours starts from, by its address, which names its content: another build has another. */
const ENTRY = /<script\b[^>]*\btype="module"[^>]*\bsrc="([^"]+)"/;
/**
 * The build the server has, asked of the server itself: "newer" than the one this page runs, the "same", or null: no answer, or no page of ours
 * (a hotel's sign-in). Undefined where this page has no build to compare.
 */
async function buildThere() {
  const own = ownBuild();
  if (!own) return undefined;
  try {
    const res = await fetch("/", { cache: "no-store", signal: AbortSignal.timeout(ANSWER_MS) });
    const theirs = res.ok ? ENTRY.exec(await res.text())?.[1] : undefined;
    return theirs === undefined ? null : theirs === own ? "same" : "newer";
  } catch {
    return null;
  }
}

/** How long the server is given to answer that (ms). */
const ANSWER_MS = 10 * 1000;
/** How long a page whose file failed to load, though the server still has it, is given to be gone (ms). */
export const LEAVING_MS = 2000;
/**
 * What a chunk that failed to load asks for. A newer build there: this one's file is gone, the page reloads. The same: the file was lost on
 * its way, and a reload helps — or the page is being left. Safari drops what a page still loads the moment another address is asked for, and a
 * reload then took the place of where the person was going; so only a page still here a little later reloads. No answer: a reload would bring
 * nothing, and the page that is there stays; the server is asked again until it answers, and then a reload helps (Chrome keeps the failure of
 * an `import()` for as long as the page lives: asking for the chunk again would not). One that came just before is waited out, then: the line
 * that dropped again is news, a file that is missing on a server that answers is not. (A file may be missing AND the line come and go: the
 * reloads are counted, `reloadWhenFree`.)
 */
async function reloadIfItHelps(deps) {
  let away = false;
  for (let wait = ASK_AGAIN_MS; ; wait = Math.min(2 * wait, ASK_AT_MOST_MS)) {
    const there = await buildThere();
    if (there === undefined) return;
    if (there === null) away = true;
    else {
      if (there === "same") await new Promise((resolve) => setTimeout(resolve, LEAVING_MS));
      if ((await reloadWhenFree(KEY, deps)) || !away) return;
    }
    await nextChance(wait);
  }
}

/** For a file that is asked for anew each time and did not come (the Markdown worker's): only a newer build's page would find it. */
export async function reloadForNewer(deps) {
  if ((await buildThere()) === "newer") await reloadWhenFree(KEY, deps);
}

let optional = 0;
/** An optional chunk was lost before on this page: see below. */
let lostBefore = false;
/**
 * Loads a chunk the app can do without (the PDF drawing, Mermaid). A failed load is its caller's to say (「现在打不开…」) and reloads nothing: a
 * phone that lost its signal is not a stale page. Where "later" would never come, the page reloads itself, as for any other chunk: when the server
 * has a newer build (this one's file is gone for good), or when it fails again although the server is there (Chrome keeps the first failure).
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
  const there = await buildThere();
  if (there === "newer" || (there === "same" && lostBefore)) void reloadWhenFree(KEY, deps);
  lostBefore = true;
  throw failure;
}

/**
 * After a deploy an open tab asks for chunk files that no longer exist (`vite:preloadError`). The first time, the page
 * reloads itself to get the new ones (`reloadIfItHelps`); if that happened just now already, the error is left to the error boundary.
 * @returns {() => void} removes the listener
 */
export function installStaleChunkReload({ target = window, storage = sessionStorageForTab(), ...deps } = {}) {
  let seeing = false;
  const onError = async () => {
    // (`optionalChunk` has the failure itself: Vite throws it once this event has passed. Taken here, it would load as nothing.)
    if (optional > 0 || seeing) return;
    seeing = true;
    await reloadIfItHelps({ storage, ...deps });
    seeing = false;
  };
  target.addEventListener("vite:preloadError", onError);
  return () => target.removeEventListener("vite:preloadError", onError);
}
