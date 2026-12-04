// The chat composer's keyboard mode, decided per page from what the page runs in (fix-kbd3, "Automatic mode"; measured 2026-12-05), and the readout flag.
// - "plain": our own iOS shell from build 4 on (shell/bridge.js `hello` reply's `build`): the shell sizes its web view to the keyboard, so the page does
//   nothing but be the root's height (styles.css `html[data-kbd="plain"][data-shell] .app`) and drop the home indicator's padding while the root is
//   shorter than its keyboard-closed height (ui/plainShell.js). No lift, no inline frame, no safety net.
// - "design3": the iPhone's own Safari (ui/composerKeyboard.js: the lift, the shell's height following the visual viewport at top 0, the safety net).
// - "old": everything else — our shell before build 4 (and inside a shell until its `hello` has said the build), every app's web view, the other iOS
//   browsers, every iPad browser (Safari too), Android, desktops: the composer is another field on the follow-the-viewport path (ui/visualViewport.js `screenFrameFor`), as before design 3.
// A developer override wins, stored per device: `?kbd=3` design3, `?kbd=0` old, `?kbd=plain` plain; `?kbd=auto` clears it. `?kbdebug=1` / `?kbdebug=0`: the
// on-screen readout (ui/kbdDebug.js), in every mode. Read at startup (main.jsx), before the first render; <html data-kbd> says the mode ("3", "plain", none).
import { useSyncExternalStore } from "react";
import { hello as shellHello, inShell as shellPresent } from "../shell/bridge.js";

const MODE_KEY = "agent-family:kbd";
const DEBUG_KEY = "agent-family:kbdebug";

/** The first build of our iOS shell that sizes its web view to the keyboard (its `hello` reply's `build`). */
export const PLAIN_MIN_BUILD = 4;

/**
 * User-agent markers of what is NOT Safari itself on an iOS device, though its UA may read like Safari's (EdgiOS even carries `Version/… Safari/…`):
 * the other iOS browsers (Chrome, Firefox, Edge, Opera, Google's app) and the apps' in-app web views (WeChat, QQ, Weibo, DingTalk, Alipay, LINE,
 * Facebook, Instagram). All of them are a WKWebView inside an app — design 3 hid the composer in such a web view with a third-party (extension) keyboard on
 * a real phone (2026-12-05), and none of them was tested — so they keep the old path.
 */
export const NOT_SAFARI_MARKERS = Object.freeze(["CriOS", "FxiOS", "EdgiOS", "OPiOS", "MicroMessenger", "QQ/", "MQQBrowser", "Weibo", "DingTalk", "AlipayClient", "Line/", "FBAN", "FBAV", "Instagram", "GSA/"]);

/** What the override words ask for (`?kbd=3|0|plain`, stored as that word; a stored "1" was design 3's flag before the automatic mode, kept as design 3). */
const FORCED = Object.freeze({ 3: "design3", 1: "design3", 0: "old", plain: "plain" });

/** The shell's build from its `hello` reply (a string, "7", or a number), or null: no reply, or not a whole number. */
export function buildOf(reply) {
  const raw = reply?.build;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isInteger(n) ? n : null;
}

/**
 * Whether `ua` is the iPhone's own Safari (`iPhone` and `Version/x … Safari/…`), not in standalone. Only the iPhone: design 3 was measured there. An iPad is
 * not (its own UA, or iPadOS's desktop-class one, a Mac's): that Mac-like UA is also what other iPad browsers send (Firefox's carries no FxiOS), and
 * nothing the page can read tells them apart — the iPad keeps the old path.
 */
export function isIphoneSafari({ ua = "", standalone = false } = {}) {
  if (typeof ua !== "string" || NOT_SAFARI_MARKERS.some((m) => ua.includes(m))) return false;
  return /\biPhone\b/.test(ua) && !/\biPad\b/.test(ua) && /\bVersion\/\d/.test(ua) && /\bSafari\/\d/.test(ua) && standalone !== true;
}

/**
 * The keyboard mode for `env`: `{forced, shell, build, ua, standalone}` — `forced` the override ("plain" | "design3" | "old" | null), `shell` whether the page
 * is in our iOS shell, `build` its `hello` build (null: not known yet), the rest navigator's. Pure.
 */
export function keyboardMode({ forced = null, shell = false, build = null, ua = "", standalone = false } = {}) {
  if (forced === "plain" || forced === "design3" || forced === "old") return forced;
  if (shell) return Number.isInteger(build) && build >= PLAIN_MIN_BUILD ? "plain" : "old";
  return isIphoneSafari({ ua, standalone }) ? "design3" : "old";
}

let state = null;
let generation = 0;
const watchers = new Set();
let pendingMode = null;

function storageOf(storage) {
  if (storage !== undefined) return storage;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
const read = (storage, key) => {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
};
const write = (storage, key, value) => {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, value);
  } catch {
    /* a storage that refuses (private mode): the URL's word for this page only */
  }
};

const editable = (el) => typeof HTMLElement !== "undefined" && el instanceof HTMLElement && (el.matches("input, textarea, select") || el.isContentEditable);

function mark(mode) {
  if (typeof document === "undefined") return;
  if (mode === "design3") document.documentElement.setAttribute("data-kbd", "3");
  else if (mode === "plain") document.documentElement.setAttribute("data-kbd", "plain");
  else document.documentElement.removeAttribute("data-kbd");
}
function setMode(mode) {
  pendingMode = null;
  if (!state || state.mode === mode) return;
  state = { ...state, mode };
  mark(mode);
  for (const fn of [...watchers]) fn(mode);
}
/** A mode learned late (the shell's `hello`): now, or — a text field has the focus — once the focus leaves every text field. */
function arrive(mode) {
  if (typeof document === "undefined" || !editable(document.activeElement)) {
    setMode(mode);
    return;
  }
  pendingMode = mode;
}
const focusLeft = (e) => {
  if (pendingMode !== null && !editable(e.relatedTarget)) setMode(pendingMode);
};
if (typeof document !== "undefined") document.addEventListener("focusout", focusLeft, true);

/**
 * Reads the override and the readout flag from the URL's query (`search`) and the storage, stores or clears what the URL asks, decides the mode, marks
 * <html>, and keeps the result for this page's life — but inside our shell (not forced) the mode is "old" until its `hello` has answered, then set from
 * its build. `{mode, forced, debug}`. `env`: `{nav, inShell, hello}` (tests); called again (tests), it reads afresh.
 */
export function startKbdFlags(search = globalThis.location?.search ?? "", storage, env = {}) {
  const store = storageOf(storage);
  const nav = env.nav ?? globalThis.navigator ?? {};
  const inShell = env.inShell ?? shellPresent;
  const hello = env.hello ?? shellHello;
  const params = new URLSearchParams(search);
  const kbd = params.get("kbd");
  const asked = kbd === "3" || kbd === "0" || kbd === "plain";
  if (kbd === "auto") write(store, MODE_KEY, null);
  else if (asked) write(store, MODE_KEY, kbd);
  const word = asked ? kbd : kbd === "auto" ? null : read(store, MODE_KEY);
  const forced = word !== null && Object.hasOwn(FORCED, word) ? FORCED[word] : null;
  const dbg = params.get("kbdebug");
  if (dbg === "1" || dbg === "0") write(store, DEBUG_KEY, dbg === "1" ? "1" : null);
  const debug = dbg === "1" || (dbg !== "0" && read(store, DEBUG_KEY) === "1");
  const shell = Boolean(inShell());
  const base = { forced, shell, ua: nav.userAgent ?? "", standalone: nav.standalone === true };
  generation += 1;
  pendingMode = null;
  state = { mode: keyboardMode({ ...base, build: null }), forced: forced !== null, debug };
  mark(state.mode);
  if (shell && forced === null) {
    const mine = generation;
    Promise.resolve(hello()).then(
      (reply) => {
        if (mine === generation) arrive(keyboardMode({ ...base, build: buildOf(reply) }));
      },
      () => {},
    );
  }
  for (const fn of [...watchers]) fn(state.mode);
  return state;
}

/** The composer's keyboard mode for this page now: "plain", "design3" or "old". Read at startup; read now if startup did not (tests). */
export const kbdMode = () => (state ?? startKbdFlags()).mode;
/** Whether the mode was forced by the override (`?kbd=`), not decided from the page's surroundings. */
export const kbdForced = () => (state ?? startKbdFlags()).forced;
/** Whether the keyboard readout is on for this page. */
export const kbdDebug = () => (state ?? startKbdFlags()).debug;
/** Calls `fn(mode)` whenever the mode changes (the shell's `hello` came); returns the function that stops it. */
export function watchKbdMode(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}
/** The mode, for a component: it renders again when the mode changes. */
export const useKbdMode = () => useSyncExternalStore(watchKbdMode, kbdMode, kbdMode);

/** Tests only: forget what was read (the next read reads again), a pending late mode, and the mark on <html>. */
export function resetKbdFlags() {
  state = null;
  pendingMode = null;
  generation += 1;
  if (typeof document !== "undefined") document.documentElement.removeAttribute("data-kbd");
}
