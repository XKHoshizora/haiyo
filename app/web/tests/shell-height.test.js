// @vitest-environment jsdom
// The shell's height (fix round 1 of fix-kbd3, review #4): `100dvh` in every ordinary browser — a root-relative `100%` can keep a toolbar-expanded height
// there and leave a strip under the composer after the keyboard closes — and the root's `100%` only inside the iOS app's own shell, where its web view's
// resize reaches `100%` at once while dvh follows 35–100 ms late (measured 2026-12-04, iOS 27.2). The shell is told by `inShell()` at startup
// (shell/bridge.js `startShell`, run before the first render), which marks <html data-shell>. Since the dark re-land (2026-12-05) that 100% is design 3's
// (`html[data-kbd="3"][data-shell]`); by default the shell is 100dvh as before design 3.
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installShell } from "./shell-fake.js";

const css = readFileSync("src/styles.css", "utf8");
/** The declarations of the rule whose selector is exactly `selector`. */
function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = css.match(new RegExp(`(?:^|\\n|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : null;
}

let bridge;
beforeEach(async () => {
  vi.resetModules();
  document.documentElement.removeAttribute("data-shell");
  bridge = await import("../src/shell/bridge.js");
});
afterEach(() => {
  bridge.stopShell();
  delete window.webkit;
});

describe("the shell's height: 100dvh in a browser, the root's 100% only in the native shell", () => {
  it("the stylesheet: `.app` is 100dvh high; 100% only in the shell with design 3 (`?kbd=3`, the dark re-land: as before design 3 it stays 100dvh there too)", () => {
    expect(rule(".app")).toMatch(/height:\s*100dvh/);
    expect(rule('html[data-kbd="3"][data-shell] .app')).toMatch(/height:\s*100%/);
    expect(rule("html[data-shell] .app")).toBeNull();
  });

  it("an ordinary browser: <html> is not marked", async () => {
    await bridge.startShell();
    expect(document.documentElement.hasAttribute("data-shell")).toBe(false);
  });

  it("the native shell: startShell marks <html data-shell> at once (before its hello answers), and stopShell takes it off", async () => {
    installShell();
    const started = bridge.startShell();
    expect(document.documentElement.hasAttribute("data-shell")).toBe(true);
    await started;
    bridge.stopShell();
    expect(document.documentElement.hasAttribute("data-shell")).toBe(false);
  });
});
