// The page's appearance, 外观 in the settings list: 跟随系统 (the default), 浅色 or 深色 — this browser's own choice (localStorage,
// never the account's: a phone and a laptop may differ). public/theme.js applies it before the first paint (index.html loads it first,
// a same-origin file: the page runs under `script-src 'self'`, so no inline script); this module takes over once the app runs, and
// keeps following the system while 跟随系统 is chosen, and another tab's choice.
//
// What the page is told: `data-theme` on <html> only for an explicit choice (`light` / `dark`; styles.css takes the system's own
// setting through its media query when it is absent), the class `light` / `dark` (what the owner's components read,
// src/vendor/hoshizora-design: their theme is the nearest `.light` / `.dark`), and the browser's own colours: <meta name="theme-color">
// (the page's ground, styles.css `--page-bg`) and <meta name="color-scheme">.
import { useSyncExternalStore } from "react";

/** Where the choice is kept (public/theme.js reads the same key). */
export const THEME_KEY = "haiyo.theme";
/** The choices, in the order the setting shows them. */
export const THEME_CHOICES = ["system", "light", "dark"];
/** The system's setting. */
export const SYSTEM_DARK = "(prefers-color-scheme: dark)";
/** The page's ground in each theme (styles.css `--page-bg`; tests/theme.test.jsx keeps them equal): the browser's bar takes it. */
export const THEME_COLOR = { light: "#f1effd", dark: "#121020" };

const valid = (choice) => (THEME_CHOICES.includes(choice) ? choice : "system");

/** The stored choice; `system` when there is none, it is not one of the three, or the storage cannot be read. */
export function readChoice(storage) {
  try {
    const saved = storage?.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

/** Keeps `choice` (`system` is kept as nothing); false when the storage refuses it (the page still shows the choice). */
export function writeChoice(storage, choice) {
  try {
    if (choice === "system") storage.removeItem(THEME_KEY);
    else storage.setItem(THEME_KEY, choice);
    return true;
  } catch {
    return false;
  }
}

/** The theme drawn: the choice, or the system's while it is followed. */
export const resolveTheme = (choice, systemDark) => (choice === "system" ? (systemDark ? "dark" : "light") : choice);

/** Tells the page (`doc`, a Document) its theme: see the top of this file. */
export function applyTheme(doc, choice, resolved) {
  const root = doc.documentElement;
  if (choice === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", choice);
  root.classList.remove(resolved === "dark" ? "light" : "dark");
  root.classList.add(resolved);
  doc.querySelector('meta[name="theme-color"]')?.setAttribute("content", THEME_COLOR[resolved]);
  doc.querySelector('meta[name="color-scheme"]')?.setAttribute("content", resolved);
}

/** The window's localStorage, or null where reading it throws (a blocked storage). */
function storageOf(win) {
  try {
    return win.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * The theme of one window: `get()` the current `{choice, resolved}` (the same object until it changes), `set(choice)`, `subscribe(fn)`
 * (returns its undo), `stop()` (lets the window go). The system's changes are followed while the choice is `system`; a choice made in
 * another tab of this browser is taken (its `storage` event).
 */
export function createTheme(win = window) {
  const doc = win.document;
  const storage = storageOf(win);
  const media = typeof win.matchMedia === "function" ? win.matchMedia(SYSTEM_DARK) : null;
  let choice = readChoice(storage);
  let snapshot = null;
  const listeners = new Set();

  const update = () => {
    const resolved = resolveTheme(choice, media?.matches === true);
    applyTheme(doc, choice, resolved);
    if (!snapshot || snapshot.choice !== choice || snapshot.resolved !== resolved) {
      snapshot = { choice, resolved };
      for (const listener of [...listeners]) listener();
    }
  };
  const onSystem = () => update();
  const onStorage = (event) => {
    if (event.key !== null && event.key !== THEME_KEY) return;
    choice = readChoice(storage);
    update();
  };
  media?.addEventListener?.("change", onSystem);
  win.addEventListener("storage", onStorage);
  update();

  return {
    get: () => snapshot,
    set(next) {
      choice = valid(next);
      if (storage) writeChoice(storage, choice);
      update();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    stop() {
      media?.removeEventListener?.("change", onSystem);
      win.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}

let current = null;

/** Starts (or starts again) the page's theme; main.jsx, before the first render. */
export function startTheme(win = window) {
  current?.stop();
  current = createTheme(win);
  return current;
}

/** The page's theme, started on first use. */
export const themeState = () => current ?? startTheme();

/** `{choice, resolved, set}` of the page's theme, for a component. */
export function useTheme() {
  const state = themeState();
  const { choice, resolved } = useSyncExternalStore(state.subscribe, state.get, state.get);
  return { choice, resolved, set: state.set };
}
