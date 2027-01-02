// A choice this browser keeps for itself (localStorage, never the account's: a phone and a laptop may differ), as 外观 (ui/theme.js) and
// 字号 (ui/textSize.js) are: what is kept is one of the choices, the usual one is kept as nothing, a storage that cannot be read or
// written only means that nothing is kept, and a choice made in another tab of this browser is taken.

/** The choice kept under `key`; `usual` when there is none, it is not one of `choices`, or the storage cannot be read. */
export function readKept(storage, { key, choices, usual }) {
  try {
    const saved = storage?.getItem(key);
    return choices.includes(saved) ? saved : usual;
  } catch {
    return usual;
  }
}

/** Keeps `choice` (`usual` is kept as nothing); a storage that refuses it changes nothing for the page, which still shows the choice. */
export function writeKept(storage, { key, usual }, choice) {
  try {
    if (choice === usual) storage?.removeItem(key);
    else storage?.setItem(key, choice);
  } catch {
    // (Blocked or full: this page's, then, until it is closed.)
  }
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
 * The choice `what` ({key, choices, usual}) in one window. `draw(choice)` tells the page and returns what `get()` then gives (the same
 * object until one of its values changes). `set(choice)`, `subscribe(fn)` (returns its undo), `redraw()` (something else it depends on has
 * changed), `stop()` (lets the window go).
 */
export function keptChoice(win, what, draw) {
  const storage = storageOf(win);
  const listeners = new Set();
  let choice = readKept(storage, what);
  let snapshot = draw(choice);

  const redraw = () => {
    const next = draw(choice);
    if (Object.keys(next).every((name) => next[name] === snapshot[name])) return;
    snapshot = next;
    for (const listener of [...listeners]) listener();
  };
  const onStorage = (event) => {
    if (event.key !== null && event.key !== what.key) return;
    choice = readKept(storage, what);
    redraw();
  };
  win.addEventListener("storage", onStorage);

  return {
    get: () => snapshot,
    set(next) {
      choice = what.choices.includes(next) ? next : what.usual;
      writeKept(storage, what, choice);
      redraw();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    redraw,
    stop() {
      win.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}
