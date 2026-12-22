// @vitest-environment jsdom
// 外观 (src/ui/theme.js): the choice per browser — 跟随系统 by default, 浅色, 深色 — what the page is told (data-theme, the class the
// owner's components read, the browser's own colours), the system followed while 跟随系统 is chosen, a storage that cannot be used,
// another tab's choice; the script that applies it before the first paint (public/theme.js) doing the same; the stylesheet's two dark
// blocks; and the setting in the settings list.
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { THEME_COLOR, THEME_KEY, applyTheme, createTheme, readChoice, resolveTheme, startTheme } from "../src/ui/theme.js";
import { AppearanceSetting } from "../src/pages/AppearanceSetting.jsx";
import { plain, rules } from "./theme-colours.js";

const source = (file) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");

/** A storage like localStorage; `broken`: every call throws (a blocked storage), `full`: writing throws (quota). */
function memoryStorage({ broken = false, full = false, value = null } = {}) {
  const items = new Map(value === null ? [] : [[THEME_KEY, value]]);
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
function systemSetting(dark = false) {
  const target = new EventTarget();
  const list = Object.assign(target, { media: "(prefers-color-scheme: dark)", matches: dark });
  list.flip = (next) => {
    list.matches = next;
    target.dispatchEvent(Object.assign(new Event("change"), { matches: next }));
  };
  return list;
}

/** A window for createTheme: this document, `storage` (a getter that throws when `storage` is "throws"), the system's setting. */
function fakeWindow({ storage = memoryStorage(), system = systemSetting(false), noMatchMedia = false } = {}) {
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

const html = () => document.documentElement;
const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.getAttribute("content");
/** What the page was told: [data-theme, the theme class, theme-color, color-scheme]. */
const told = () => [html().getAttribute("data-theme"), [...html().classList].filter((c) => c === "light" || c === "dark").join(" "), meta("theme-color"), meta("color-scheme")];

beforeEach(() => {
  document.head.innerHTML = '<meta name="color-scheme" content="light"><meta name="theme-color" content="#f1effd">';
  html().className = "light";
  html().removeAttribute("data-theme");
});
let made = [];
const make = (options) => {
  const state = createTheme(fakeWindow(options));
  made.push(state);
  return state;
};
afterEach(() => {
  for (const state of made) state.stop();
  made = [];
  cleanup();
});

describe("the choice", () => {
  it("is 跟随系统 by default, and a light system draws the light theme", () => {
    const state = make();
    expect(state.get()).toEqual({ choice: "system", resolved: "light" });
    expect(told()).toEqual([null, "light", THEME_COLOR.light, "light"]);
  });

  it("follows a dark system by default, without telling the stylesheet a choice (its media query does)", () => {
    const state = make({ system: systemSetting(true) });
    expect(state.get()).toEqual({ choice: "system", resolved: "dark" });
    expect(told()).toEqual([null, "dark", THEME_COLOR.dark, "dark"]);
  });

  it("深色 on a light system: the dark theme, kept", () => {
    const storage = memoryStorage();
    const state = make({ storage });
    state.set("dark");
    expect(state.get()).toEqual({ choice: "dark", resolved: "dark" });
    expect(told()).toEqual(["dark", "dark", THEME_COLOR.dark, "dark"]);
    expect(storage.items.get(THEME_KEY)).toBe("dark");
  });

  it("浅色 on a dark system: the light theme, kept, and the stylesheet told so (its media query must not apply)", () => {
    const storage = memoryStorage();
    const state = make({ storage, system: systemSetting(true) });
    state.set("light");
    expect(state.get()).toEqual({ choice: "light", resolved: "light" });
    expect(told()).toEqual(["light", "light", THEME_COLOR.light, "light"]);
    expect(storage.items.get(THEME_KEY)).toBe("light");
  });

  it("跟随系统 again: nothing kept, nothing told, the system's theme", () => {
    const storage = memoryStorage({ value: "light" });
    const state = make({ storage, system: systemSetting(true) });
    expect(state.get().resolved).toBe("light");
    state.set("system");
    expect(storage.items.has(THEME_KEY)).toBe(false);
    expect(told()).toEqual([null, "dark", THEME_COLOR.dark, "dark"]);
  });

  it("starts from what this browser kept", () => {
    make({ storage: memoryStorage({ value: "dark" }) });
    expect(told()).toEqual(["dark", "dark", THEME_COLOR.dark, "dark"]);
  });

  it("anything else kept, or asked for, is 跟随系统", () => {
    expect(readChoice(memoryStorage({ value: "sepia" }))).toBe("system");
    const state = make({ storage: memoryStorage({ value: "sepia" }) });
    expect(state.get().choice).toBe("system");
    state.set("blue");
    expect(state.get().choice).toBe("system");
  });

  it("resolves 跟随系统 by the system, and an explicit choice by itself", () => {
    expect([resolveTheme("system", false), resolveTheme("system", true), resolveTheme("light", true), resolveTheme("dark", false)]).toEqual(["light", "dark", "light", "dark"]);
  });
});

describe("a storage that cannot be used", () => {
  it.each([
    ["one whose every call throws", () => memoryStorage({ broken: true })],
    ["a window whose localStorage itself throws", () => "throws"],
  ])("%s: 跟随系统, and a choice still applies to the page", (_, storage) => {
    const state = make({ storage: storage(), system: systemSetting(true) });
    expect(state.get()).toEqual({ choice: "system", resolved: "dark" });
    expect(() => state.set("light")).not.toThrow();
    expect(state.get()).toEqual({ choice: "light", resolved: "light" });
    expect(told()).toEqual(["light", "light", THEME_COLOR.light, "light"]);
  });

  it("one that is full: the choice applies, nothing is thrown", () => {
    const state = make({ storage: memoryStorage({ full: true }) });
    expect(() => state.set("dark")).not.toThrow();
    expect(told()[0]).toBe("dark");
  });

  it("a browser without media queries: the light theme while following", () => {
    const state = make({ noMatchMedia: true });
    expect(state.get()).toEqual({ choice: "system", resolved: "light" });
  });
});

describe("the system changing", () => {
  it("is followed while 跟随系统 is chosen, and those who listen are told", () => {
    const system = systemSetting(false);
    const state = make({ system });
    const heard = vi.fn();
    state.subscribe(heard);
    act(() => system.flip(true));
    expect(state.get()).toEqual({ choice: "system", resolved: "dark" });
    expect(told()).toEqual([null, "dark", THEME_COLOR.dark, "dark"]);
    expect(heard).toHaveBeenCalledTimes(1);
    act(() => system.flip(false));
    expect(told()).toEqual([null, "light", THEME_COLOR.light, "light"]);
  });

  it("changes nothing under an explicit choice", () => {
    const system = systemSetting(false);
    const state = make({ system });
    state.set("light");
    const heard = vi.fn();
    state.subscribe(heard);
    system.flip(true);
    expect(state.get()).toEqual({ choice: "light", resolved: "light" });
    expect(told()[1]).toBe("light");
    expect(heard).not.toHaveBeenCalled();
  });

  it("is no longer listened to once stopped", () => {
    const system = systemSetting(false);
    const state = createTheme(fakeWindow({ system }));
    state.stop();
    system.flip(true);
    expect(told()[1]).toBe("light");
  });
});

describe("another tab's choice", () => {
  it("is taken when it is written (its storage event)", () => {
    const storage = memoryStorage();
    const win = fakeWindow({ storage });
    const state = createTheme(win);
    made.push(state);
    storage.items.set(THEME_KEY, "dark");
    win.dispatchEvent(Object.assign(new Event("storage"), { key: THEME_KEY }));
    expect(state.get()).toEqual({ choice: "dark", resolved: "dark" });
    // (Another key's change is not ours.)
    storage.items.set(THEME_KEY, "light");
    win.dispatchEvent(Object.assign(new Event("storage"), { key: "haiyo.other" }));
    expect(state.get().choice).toBe("dark");
  });
});

describe("before the first paint (public/theme.js)", () => {
  const boot = source("public/theme.js");
  const run = (win) => new Function("window", "document", boot)(win, document);
  const cases = [];
  for (const kept of [null, "light", "dark", "sepia", "blocked"]) for (const dark of [false, true]) cases.push([kept, dark]);

  it.each(cases)("kept %s, a dark system %s: tells the page what the app does", (kept, dark) => {
    const storage = kept === "blocked" ? memoryStorage({ broken: true }) : memoryStorage({ value: kept });
    run({ localStorage: storage, matchMedia: () => ({ matches: dark }) });
    const fromBoot = told();
    beforeEachReset();
    const choice = readChoice(storage);
    applyTheme(document, choice, resolveTheme(choice, dark));
    expect(fromBoot).toEqual(told());
  });

  it("a page without media queries or storage: light, nothing thrown", () => {
    expect(() =>
      run({
        get localStorage() {
          throw new DOMException("blocked", "SecurityError");
        },
      }),
    ).not.toThrow();
    expect(told()).toEqual([null, "light", THEME_COLOR.light, "light"]);
  });

  it("is loaded by index.html before the styles, as a file (the page runs under script-src 'self')", () => {
    const page = source("index.html");
    expect(page).toContain('<script src="/theme.js"></script>');
    expect(page.indexOf('<script src="/theme.js">')).toBeLessThan(page.indexOf('<script type="module"'));
    expect(page).toContain('<meta name="theme-color" content="#f1effd" />');
    expect(page).toContain('<meta name="color-scheme" content="light" />');
    expect(page.indexOf('name="theme-color"')).toBeLessThan(page.indexOf('<script src="/theme.js">'));
  });
});

function beforeEachReset() {
  html().className = "light";
  html().removeAttribute("data-theme");
  document.querySelector('meta[name="theme-color"]').setAttribute("content", "#f1effd");
  document.querySelector('meta[name="color-scheme"]').setAttribute("content", "light");
}

describe("the stylesheet", () => {
  // (A value written over several lines is indented by its block: compared without the spaces.)
  const flat = (decl) => Object.fromEntries(Object.entries(decl).map(([k, v]) => [k, v.replace(/\s+/g, " ")]));
  const dark = flat(plain(':root[data-theme="dark"]'));
  const followed = flat(plain(':root:not([data-theme="light"])', "(prefers-color-scheme: dark)"));

  it("holds the same dark tokens for a chosen 深色 and a followed dark system", () => {
    expect(Object.keys(dark).length).toBeGreaterThan(40);
    expect(followed).toEqual(dark);
  });

  it("redefines in the dark only tokens the light theme has", () => {
    const light = plain(":root");
    // (Bar the selection's colour: the light theme keeps the browser's own.)
    for (const name of Object.keys(dark)) if (name !== "--selection") expect(name in light, name).toBe(true);
  });

  it("gives the browser's bar the page's own ground in each theme", () => {
    expect(plain(":root")["--page-bg"]).toBe(THEME_COLOR.light);
    expect(dark["--page-bg"]).toBe(THEME_COLOR.dark);
    expect([plain(":root")["color-scheme"], dark["color-scheme"]]).toEqual(["light", "dark"]);
  });

  it("keeps each colour's channels equal to the colour (`--x-rgb`), and the glass at full strength equal to the solid surface", () => {
    const channels = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(", ");
    for (const tokens of [plain(":root"), { ...plain(":root"), ...dark }]) {
      for (const name of ["--ink", "--purple", "--ok", "--warn", "--danger"]) expect(tokens[`${name}-rgb`], name).toBe(channels(tokens[name]));
      expect(tokens["--purple-soft-rgb"]).toBe(channels(tokens["--purple-soft"]));
      expect(tokens["--glass-rgb"]).toBe(channels(tokens["--surface-solid"]));
    }
  });

  it("has no colour outside the tokens (the viewer's own, always dark, apart)", () => {
    const files = ["src/styles.css", "src/styles/album.css", "src/styles/display-cards.css", "src/styles/file-viewer.css", "src/styles/look.css", "src/styles/others.css", "src/styles/social.css", "src/styles/staging.css"];
    for (const file of files) {
      const text = source(file).replace(/\/\*[\s\S]*?\*\//g, "");
      const outside = text
        .split("\n")
        .filter((line) => !/^\s*--[\w-]+:/.test(line) && !/^\s*(radial|linear)-gradient\(/.test(line) && !line.includes("--viewer-"))
        .filter((line) => /#[0-9a-f]{3,8}\b|rgba?\(\s*\d/i.test(line));
      expect(outside, file).toEqual([]);
    }
  });

  it("parses: every rule of the dark blocks is a token (or the colour scheme)", () => {
    const darkRules = rules.filter((r) => r.selectors.some((s) => s === ':root[data-theme="dark"]' || s === ':root:not([data-theme="light"])'));
    expect(darkRules).toHaveLength(2);
    for (const r of darkRules) for (const name of Object.keys(r.decl)) expect(name === "color-scheme" || name.startsWith("--"), name).toBe(true);
  });
});

describe("外观 in the settings list", () => {
  let storage;
  let win;
  beforeEach(() => {
    storage = memoryStorage();
    win = fakeWindow({ storage });
    made.push(startTheme(win));
  });
  const list = () => render(<ul><AppearanceSetting /></ul>);

  it("asks one question with three answers, 跟随系统 chosen by default", () => {
    list();
    const group = screen.getByRole("radiogroup", { name: "外观" });
    expect([...group.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["跟随系统", "浅色", "深色"]);
    expect(screen.getByRole("radio", { name: "跟随系统" }).checked).toBe(true);
  });

  it("applies an answer at once and keeps it in this browser", () => {
    list();
    fireEvent.click(screen.getByRole("radio", { name: "深色" }));
    expect(screen.getByRole("radio", { name: "深色" }).checked).toBe(true);
    expect(told()[0]).toBe("dark");
    expect(storage.items.get(THEME_KEY)).toBe("dark");
    fireEvent.click(screen.getByRole("radio", { name: "跟随系统" }));
    expect(told()[0]).toBe(null);
    expect(storage.items.has(THEME_KEY)).toBe(false);
  });

  it("shows the answer another tab keeps", () => {
    list();
    storage.items.set(THEME_KEY, "light");
    act(() => {
      win.dispatchEvent(Object.assign(new Event("storage"), { key: THEME_KEY }));
    });
    expect(screen.getByRole("radio", { name: "浅色" }).checked).toBe(true);
  });
});
