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
import { whenStyled } from "../src/ui/whenStyled.js";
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
  // (Its other half, what happens when the app's files do not come: tests/opening.test.js.)
  const run = (win) => new Function("window", "document", boot)(Object.assign(win, { addEventListener() {} }), document);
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

describe("what the page shows while it opens (index.html)", () => {
  const page = source("index.html");
  const style = (selector) => new RegExp(`\\n\\s*${selector.replaceAll(".", "\\.")} \\{([^}]*)\\}`).exec(page)?.[1] ?? "";

  it("is the name and one quiet line in the place the app draws in, with nothing of the app's needed: in the stylesheet's own colours, light and dark by the class theme.js set", () => {
    expect(page).toMatch(/<div id="root">\s*<div class="opening">\s*<svg width="40" height="40" aria-hidden="true"><\/svg>\s*<p role="status"><b>Haiyo<\/b> 正在加载…<\/p>\s*<p role="alert">.*<\/p>\s*<\/div>\s*<\/div>/);
    const [light, dark] = [plain(":root"), plain(':root[data-theme="dark"]')];
    for (const [tokens, ground, name] of [[light, ".opening", ".opening b"], [dark, ".dark .opening", ".dark .opening b"]]) {
      expect(style(ground)).toContain(`background: ${tokens["--page-bg"]};`);
      expect(style(ground)).toContain(`color: ${tokens["--ink-3"]};`);
      expect(style(name)).toContain(`color: ${tokens["--ink"]};`);
    }
    expect(style(".opening")).toContain(light["--font-sans"]);
    // A fast line never shows it: it begins to fade in after half a second.
    expect(style(".opening p")).toContain("animation: opening 0.3s 0.5s backwards");
  });

  it("is drawn before the styles come: the build takes them out of the head and puts them after it, before the end of the body", async () => {
    const { default: config } = await import("../vite.config.mjs");
    const { transformIndexHtml: move } = config.plugins.flat().find((p) => p?.name === "styles-after-opening");
    expect(move.order).toBe("post");
    const link = (n) => `<link rel="stylesheet" crossorigin href="/assets/${n}.css">`;
    const built = move.handler(page.replace("</head>", `  <script type="module" crossorigin src="/assets/a.js"></script>\n    ${link("a")}\n    ${link("b")}\n  </head>`));
    expect(built.split("</head>")[0]).not.toContain("stylesheet");
    expect(built).toMatch(/正在加载…<\/p>[^]*<\/div>\s*<\/div>[^]*a\.css">\s*<link rel="stylesheet" crossorigin href="\/assets\/b\.css">\s*<\/body>/);
    expect(built.match(/stylesheet/g)).toHaveLength(2);
  });

  it("stays until the styles are here (Safari runs the app's script before them), and where one did not come; at once where they are, or there are none", () => {
    const draw = vi.fn();
    whenStyled(draw);
    expect(draw).toHaveBeenCalledTimes(1);
    const style = (href) => document.body.appendChild(Object.assign(document.createElement("link"), { rel: "stylesheet", href }));
    const links = ["/assets/a.css", "/assets/b.css"].map(style);
    // (One that something else put into the page, and that never comes, is not waited for.)
    const foreign = style("https://translate.test/assets/a.css");
    const come = (link) => {
      Object.defineProperty(link, "sheet", { value: {} });
      link.dispatchEvent(new Event("load"));
    };
    vi.spyOn(document, "readyState", "get").mockReturnValue("interactive");
    draw.mockClear();
    whenStyled(draw);
    come(links[0]);
    expect(draw).not.toHaveBeenCalled();
    come(links[1]);
    expect(draw).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("load"));
    expect(draw).toHaveBeenCalledTimes(1);

    // One that failed (theme.js saw it, perhaps before the script ran) has a sheet all the same, in Chrome: without its styles the app is not drawn.
    html().setAttribute("data-opening", "failed");
    draw.mockClear();
    whenStyled(draw);
    vi.spyOn(document, "readyState", "get").mockReturnValue("complete");
    window.dispatchEvent(new Event("load"));
    whenStyled(draw);
    expect(draw).not.toHaveBeenCalled();
    html().setAttribute("data-opening", "");
    whenStyled(draw);
    expect(draw).toHaveBeenCalledTimes(1);
    for (const link of [...links, foreign]) link.remove();
    vi.restoreAllMocks();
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
