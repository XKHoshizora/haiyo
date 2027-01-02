// A window as the choices a browser keeps see it (src/ui/keptChoice.js; 外观 and 字号): its storage, which may refuse, its `storage`
// events, and the system's light or dark. Its document is the test's own.
import { vi } from "vitest";

/** A storage like localStorage, holding `value` under `key`; `broken`: every call throws (a blocked storage), `full`: writing throws (quota). */
export function memoryStorage({ broken = false, full = false, key, value = null } = {}) {
  const items = new Map(value === null ? [] : [[key, value]]);
  const guard = () => {
    if (broken) throw new DOMException("blocked", "SecurityError");
  };
  return {
    items,
    getItem: (k) => (guard(), items.has(k) ? items.get(k) : null),
    setItem: (k, v) => {
      guard();
      if (full) throw new DOMException("full", "QuotaExceededError");
      items.set(k, String(v));
    },
    removeItem: (k) => (guard(), items.delete(k)),
  };
}

/** The system's setting, changeable: `matches` and `change` events, as a MediaQueryList. */
export function systemSetting(dark = false) {
  const target = new EventTarget();
  const list = Object.assign(target, { media: "(prefers-color-scheme: dark)", matches: dark });
  list.flip = (next) => {
    list.matches = next;
    target.dispatchEvent(Object.assign(new Event("change"), { matches: next }));
  };
  return list;
}

/** A window: this document, `storage` (a getter that throws when `storage` is "throws"), the system's setting. */
export function fakeWindow({ storage = memoryStorage(), system = systemSetting(false), noMatchMedia = false } = {}) {
  const win = new EventTarget();
  win.document = document;
  Object.defineProperty(win, "localStorage", {
    get() {
      if (storage === "throws") throw new DOMException("blocked", "SecurityError");
      return storage;
    },
  });
  if (!noMatchMedia) win.matchMedia = vi.fn(() => system);
  return win;
}

/** Another tab of this browser kept `value` under `key`: what this window hears. */
export function keptElsewhere(win, storage, key, value) {
  storage.items.set(key, value);
  win.dispatchEvent(Object.assign(new Event("storage"), { key }));
}
