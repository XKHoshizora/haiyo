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
import { keptChoice, readKept } from "./keptChoice.js";

/** Where the choice is kept (public/theme.js reads the same key). */
export const THEME_KEY = "haiyo.theme";
/** The choices, in the order the setting shows them. */
export const THEME_CHOICES = ["system", "light", "dark"];
/** The system's setting. */
export const SYSTEM_DARK = "(prefers-color-scheme: dark)";
/** The page's ground in each theme (styles.css `--page-bg`; tests/theme.test.jsx keeps them equal): the browser's bar takes it. */
export const THEME_COLOR = { light: "#f1effd", dark: "#121020" };

const THEME = { key: THEME_KEY, choices: THEME_CHOICES, usual: "system" };

/** The stored choice (`system` when there is none that can be used). */
export const readChoice = (storage) => readKept(storage, THEME);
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

/**
 * The theme of one window: `get()` the current `{choice, resolved}` (the same object until it changes), `set(choice)`, `subscribe(fn)`
 * (returns its undo), `stop()` (lets the window go). The system's changes are followed while the choice is `system`; a choice made in
 * another tab of this browser is taken (ui/keptChoice.js).
 */
export function createTheme(win = window) {
  const media = typeof win.matchMedia === "function" ? win.matchMedia(SYSTEM_DARK) : null;
  const kept = keptChoice(win, THEME, (choice) => {
    const resolved = resolveTheme(choice, media?.matches === true);
    applyTheme(win.document, choice, resolved);
    return { choice, resolved };
  });
  const onSystem = () => kept.redraw();
  media?.addEventListener?.("change", onSystem);
  return {
    ...kept,
    stop() {
      media?.removeEventListener?.("change", onSystem);
      kept.stop();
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
