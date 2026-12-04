// Two per-device developer flags for the chat composer and the on-screen keyboard (fix-kbd3, the dark re-land after design 3 failed on the owner's
// iPhone, 2026-12-05). No UI: a query parameter in the page's URL stores one in this browser (localStorage), its `0` clears it.
// - `?kbd=3`: design 3 (ui/composerKeyboard.js: the lift, the shell's height following the visual viewport at top 0, the safety net). Default OFF: the
//   composer is "another field" on the follow-the-viewport path (ui/visualViewport.js `screenFrameFor`), as before design 3. `?kbd=0` clears it.
// - `?kbdebug=1`: the on-screen readout of what the viewports report (ui/kbdDebug.js), in either mode. `?kbdebug=0` clears it.
// Read once, at startup (main.jsx), before the first render; ON marks <html data-kbd="3"> (the stylesheet's design-3 rules hang on it).

const MODE_KEY = "agent-family:kbd";
const DEBUG_KEY = "agent-family:kbdebug";

let flags = null;

function storageOf(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** `value` stored under `key` for "on", removed for "off"; what the storage then says (a storage that refuses: the URL's word for this page only). */
function remember(storage, key, asked, on) {
  try {
    if (asked === on) storage?.setItem(key, "1");
    else if (asked !== null) storage?.removeItem(key);
    return storage?.getItem(key) === "1" || asked === on;
  } catch {
    return asked === on;
  }
}

/**
 * Reads the flags from the URL's query (`search`) and the storage, stores or clears what the URL asks, marks <html>, and keeps the result for this page's
 * life. `{mode: 0 | 3, debug: boolean}`. Called again (tests), it reads afresh.
 */
export function startKbdFlags(search = globalThis.location?.search ?? "", storage) {
  const store = storageOf(storage);
  const params = new URLSearchParams(search);
  const kbd = params.get("kbd");
  const dbg = params.get("kbdebug");
  const mode = remember(store, MODE_KEY, kbd === "3" ? "3" : kbd === "0" ? "0" : null, "3") ? 3 : 0;
  const debug = remember(store, DEBUG_KEY, dbg === "1" ? "1" : dbg === "0" ? "0" : null, "1");
  flags = { mode, debug };
  if (typeof document !== "undefined") {
    if (mode === 3) document.documentElement.setAttribute("data-kbd", "3");
    else document.documentElement.removeAttribute("data-kbd");
  }
  return flags;
}

/** The composer's keyboard mode for this page: 0 (as before design 3) or 3 (design 3). Read at startup; read now if startup did not (tests). */
export const kbdMode = () => (flags ?? startKbdFlags()).mode;
/** Whether the keyboard readout is on for this page. */
export const kbdDebug = () => (flags ?? startKbdFlags()).debug;

/** Tests only: forget what was read (the next read reads again), and the mark on <html>. */
export function resetKbdFlags() {
  flags = null;
  if (typeof document !== "undefined") document.documentElement.removeAttribute("data-kbd");
}
