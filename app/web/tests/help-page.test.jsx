// @vitest-environment jsdom
// The page 「需要帮助时」 (docs/design/2026-12-23-someone-in-distress.md; src/legal/HelpLines.jsx, app/shared/help-lines.json): the numbers of the
// device's region, in the three languages; and that one word (app/shared/help-page.mjs) decides whether there is a page, a row and a link.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, configure, fireEvent, render, screen, within } from "@testing-library/react";
import HELP from "../../shared/help-lines.json";
import { HELP_REGION_KEY, regionOf } from "../src/legal/HelpLines.jsx";
import { syncOf } from "./fixtures.js";

// (Each state of the page is a fresh import of the whole app.)
vi.setConfig({ testTimeout: 30_000 });
configure({ asyncUtilTimeout: 10_000 });

const LANGS = ["zh", "en", "ja"];

/** The app's modules as they are with the page on or off. */
async function site(open) {
  vi.resetModules();
  vi.doMock("../../shared/help-page.mjs", () => ({ HELP_PAGE_OPEN: open, HELP_PAGE_NAME: "需要帮助时" }));
  const { AuthRoot } = await import("../src/auth/AuthRoot.jsx");
  const { parseRoute } = await import("../src/auth/router.js");
  const at = async (path, api = { getMe: () => new Promise(() => {}) }) => {
    history.replaceState(null, "", path);
    render(<AuthRoot api={api} createLayer={() => ({ start() {}, stop() {}, onSignedOut: () => () => {} })}>{() => <div data-testid="app" />}</AuthRoot>);
  };
  return { at, parseRoute };
}
const device = (timeZone) => vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({ timeZone, locale: "zh-CN" });
const calls = () => [...document.querySelectorAll(".help-lines a[href^='tel:'], .help-lines a[href^='sms:']")].map((a) => a.getAttribute("href"));

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.doUnmock("../../shared/help-page.mjs");
});

describe("the numbers", () => {
  it("each has its source, the day it was read and its words in all three languages; each region says whom to call in danger", () => {
    expect(new Set(HELP.regions.map((r) => r.id)).size).toBe(HELP.regions.length);
    for (const region of HELP.regions) {
      for (const lang of LANGS) expect([region.id, lang, region.name[lang]?.length > 0]).toEqual([region.id, lang, true]);
      expect([region.id, region.lines.length > 0 && region.danger.numbers.length > 0 && region.zones.length > 0]).toEqual([region.id, true]);
      for (const entry of [...region.lines, region.danger]) {
        expect([region.id, entry.sources.length > 0 && entry.sources.every((url) => /^https:\/\/[^/]+\/.*/.test(url))]).toEqual([region.id, true]);
        expect([region.id, entry.checked]).toEqual([region.id, expect.stringMatching(/^20\d\d-\d\d-\d\d$/)]);
        for (const n of entry.numbers) {
          expect([region.id, Object.keys(n).filter((k) => k !== "for").length, /^[\d -]+$/.test(n.call ?? n.text)]).toEqual([region.id, 1, true]);
          for (const lang of n.for ? LANGS : []) expect([region.id, lang, n.for[lang]?.length > 0]).toEqual([region.id, lang, true]);
        }
        for (const lang of entry.facts ? LANGS : []) expect([region.id, lang, entry.facts[lang]?.length > 0]).toEqual([region.id, lang, true]);
      }
    }
  });

  it("a time zone names one region or none: a place whose numbers are not confirmed (Korea) and a zone that says nothing (UTC) are none", () => {
    const zones = HELP.regions.flatMap((r) => r.zones);
    expect(new Set(zones).size).toBe(zones.length);
    expect(["Asia/Tokyo", "Asia/Shanghai", "Asia/Urumqi", "Asia/Taipei", "Asia/Hong_Kong", "America/Los_Angeles", "America/Indiana/Knox", "Europe/London", "Asia/Singapore", "America/Toronto", "Australia/Perth"].map(regionOf))
      .toEqual(["JP", "CN", "CN", "TW", "HK", "US", "US", "GB", "SG", "CA", "AU"]);
    expect(["Asia/Seoul", "UTC", "Etc/UTC", "Europe/Paris", "", undefined].map(regionOf)).toEqual([null, null, null, null, null, null]);
  });
});

describe("the page, while it is open", () => {
  it("shows the numbers of the device's region to press, with nobody signed in", async () => {
    device("Asia/Tokyo");
    const { at } = await site(true);
    await at("/helplines?lang=zh");
    expect(await screen.findByRole("heading", { level: 1, name: "需要帮助时" })).toBeTruthy();
    await screen.findByText("よりそいホットライン");
    expect(calls()).toEqual(["tel:0120279338", "tel:0120279226", "tel:05036550279", "tel:119"]);
    expect(screen.getAllByText(/2026-12-23 核对/).length).toBe(2);
    // A page of its own among the public ones: no version, and a way to the others.
    expect(document.body.textContent).not.toContain("生效版本");
    expect(within(screen.getByRole("navigation", { name: "其他页面" })).getAllByRole("link").map((a) => a.textContent)).toEqual(["服务条款", "隐私政策", "联系我们"]);
  });

  it("another region is chosen by hand, and this device remembers it", async () => {
    device("Asia/Tokyo");
    const { at } = await site(true);
    await at("/helplines?lang=en");
    fireEvent.click(await screen.findByRole("combobox", { name: /Change region/ }));
    fireEvent.click(screen.getByRole("option", { name: "United States" }));
    expect(calls()).toEqual(["tel:988", "sms:988", "tel:911"]);
    expect(localStorage.getItem(HELP_REGION_KEY)).toBe("US");
    cleanup();
    await at("/helplines?lang=ja");
    await screen.findByText("988 Suicide & Crisis Lifeline");
    expect(calls()).toEqual(["tel:988", "sms:988", "tel:911"]);
  });

  it("without a region it knows, it guesses none: a choice, and where to find a local number", async () => {
    device("Asia/Seoul");
    const { at } = await site(true);
    await at("/helplines?lang=zh");
    expect((await screen.findByRole("link", { name: "findahelpline.com" })).getAttribute("href")).toBe("https://findahelpline.com/");
    expect(calls()).toEqual([]);
    expect(screen.getByRole("combobox", { name: /选个地区/ })).toBeTruthy();
  });

  it("a device that keeps nothing still shows it", async () => {
    device("Europe/London");
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    const { at } = await site(true);
    await at("/helplines?lang=en");
    await screen.findByText("Samaritans");
    expect(calls()).toEqual(["tel:116123", "tel:999"]);
  });
});

describe("one word decides", () => {
  const settingsRows = async () => {
    const { installBrowser, openApp, flush } = await import("./harness.jsx");
    // (The signed-in app is a chunk of its own: read before the clock stands still.)
    await (await import("../src/App.jsx")).loadShell();
    installBrowser();
    await openApp({ sync: () => syncOf([], []) });
    fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^设置/ }));
    await flush();
    return [...document.querySelectorAll(".list-col a.row")].map((a) => [a.querySelector(".row-name").textContent, a.getAttribute("href")]);
  };
  const signedOut = { getMe: () => Promise.reject(Object.assign(new Error("401"), { name: "ApiError", status: 401, code: "unauthenticated" })) };
  const ROWS = [["服务条款", "/terms"], ["隐私政策", "/privacy"], ["联系我们", "/contact"]];

  it("on: the page has its address, a link under the sign-in and a row in 设置", async () => {
    const { at, parseRoute } = await site(true);
    expect(parseRoute({ pathname: "/helplines" })).toEqual({ name: "legal", doc: "help" });
    await at("/signin", signedOut);
    expect((await screen.findByRole("link", { name: "需要帮助时" })).getAttribute("href")).toBe("/helplines");
    cleanup();
    expect(await settingsRows()).toEqual([["需要帮助时", "/helplines"], ...ROWS]);
  });

  it("off: no address, no link and no row", async () => {
    const { at, parseRoute } = await site(false);
    expect(parseRoute({ pathname: "/helplines" })).toEqual({ name: "app" });
    await at("/signin", signedOut);
    await screen.findByRole("link", { name: "服务条款" });
    expect(screen.queryByRole("link", { name: "需要帮助时" })).toBeNull();
    cleanup();
    expect(await settingsRows()).toEqual(ROWS);
  });
});
