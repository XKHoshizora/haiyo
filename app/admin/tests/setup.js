import { afterEach } from "vitest";
import { cleanup, configure } from "@testing-library/react";

// What a test waits for is there once the page shows it, on a busy machine too: how long that may take is said once, by the test's own limit
// (vite.config.mjs testTimeout), and this gives up just before it, so that the message still says what was looked for.
configure({ asyncUtilTimeout: 15_000 });

// What jsdom lacks and antd asks for: media queries (Grid, Sider breakpoints) and the resize observer (Table, Tabs, Input). The width
// queries answer for `window.innerWidth` — a desktop's unless a test sets a phone's — as a browser would.
const DESKTOP_WIDTH = 1024;
const widthMatches = (query) => {
  const parts = [...query.matchAll(/\((min|max)-width:\s*([0-9.]+)px\)/g)];
  return parts.length > 0 && parts.every(([, side, px]) => (side === "min" ? window.innerWidth >= Number(px) : window.innerWidth <= Number(px)));
};
window.innerWidth = DESKTOP_WIDTH;
window.matchMedia = (query) => ({
  matches: widthMatches(query),
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});
if (!window.ResizeObserver) {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

// A screen that makes React or antd say something on the console (a deprecated prop, a missing key, an update outside act) fails its
// test: the app is written against the installed antd 6's current API, and an upgrade that deprecates a prop shows up here first.
const said = [];
for (const level of ["error", "warn"]) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    said.push(args.map(String).join(" "));
    original(...args);
  };
}

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  window.innerWidth = DESKTOP_WIDTH;
  const lines = [...new Set(said.splice(0))];
  if (lines.length > 0) throw new Error(`the page printed to the console:\n${lines.join("\n")}`);
});
