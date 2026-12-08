import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// What jsdom lacks and antd asks for: media queries (Grid, Sider breakpoints) and the resize observer (Table, Tabs, Input).
if (typeof window !== "undefined") {
  if (!window.matchMedia) {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
  }
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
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
  window.history.replaceState(null, "", "/");
  const lines = [...new Set(said.splice(0))];
  if (lines.length > 0) throw new Error(`the page printed to the console:\n${lines.join("\n")}`);
});
