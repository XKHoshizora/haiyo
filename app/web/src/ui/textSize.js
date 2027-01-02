// The size of the words, 字号 in the settings list: five steps, 标准 the default — this browser's own choice (ui/keptChoice.js).
// public/theme.js applies it before the first paint; this module takes over once the app runs.
//
// What the page is told is one thing, the root's font size, as a share of the browser's own: every size of words in the stylesheets is in
// `rem`, and so are the few heights that go with a word. 标准 says nothing, so somebody who set their browser to larger words has them
// larger here too, and a step is on top of that. Faces, icons and the space between things are in px and stay.
import { useSyncExternalStore } from "react";
import { keptChoice, readKept } from "./keptChoice.js";

/** Where the choice is kept (public/theme.js reads the same key). */
export const TEXT_SIZE_KEY = "haiyo.text-size";
/** Each step's font size on the root, in the order the setting shows them (public/theme.js has the same; tests/text-size.test.jsx holds them equal). */
export const TEXT_SIZES = { small: "90%", standard: "", large: "115%", larger: "130%", largest: "150%" };

const TEXT_SIZE = { key: TEXT_SIZE_KEY, choices: Object.keys(TEXT_SIZES), usual: "standard" };

/** The stored choice (`standard` when there is none that can be used). */
export const readTextSize = (storage) => readKept(storage, TEXT_SIZE);

/** Tells the page (`doc`, a Document) the size of its words. */
export function applyTextSize(doc, choice) {
  doc.documentElement.style.fontSize = TEXT_SIZES[choice];
}

/** The size of the words in one window: `get()` gives `{choice}` (ui/keptChoice.js). */
export const createTextSize = (win = window) =>
  keptChoice(win, TEXT_SIZE, (choice) => {
    applyTextSize(win.document, choice);
    return { choice };
  });

let current = null;

/** Starts (or starts again) the page's size of words; main.jsx, before the first render. */
export function startTextSize(win = window) {
  current?.stop();
  current = createTextSize(win);
  return current;
}

/** `{choice, set}` of the page's size of words, for a component; started on first use. */
export function useTextSize() {
  const state = current ?? startTextSize();
  const { choice } = useSyncExternalStore(state.subscribe, state.get, state.get);
  return { choice, set: state.set };
}
