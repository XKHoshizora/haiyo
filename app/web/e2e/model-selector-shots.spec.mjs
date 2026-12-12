// The model picker for the owner to look at: his own selector (src/vendor/hoshizora-design/ai-model-selector.mjs, through
// src/pages/ModelSelect.jsx and the page's decoration of it) where my Agent's model is switched (its conversation's header). On a desktop
// (light): opened on the site's tab (the app's logo, the gear, the scrollbar thumb), a thinking model chosen (its levels open at once beside
// its pill; then put away: the chosen row, its marks and its pill), a search matching in two sources. On a phone (390 × 844, touch; light
// and dark): the sheet (under half the screen; the sources and the gear in a row), the levels' layer risen over it after a thinking model
// is chosen. Taken only when MODEL_SELECTOR_SHOTS names a folder (nothing is written otherwise, and never outside it):
// `<screen>-<light|dark>.png`. Seeded people, Agents and providers only (generated names, fake keys; the providers are the local model stub).
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { openChat } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { agentApi } from "./support/tools.mjs";

const SHOTS = (process.env.MODEL_SELECTOR_SHOTS ?? "").trim();
test.skip(SHOTS === "", "takes the model picker's screens only when MODEL_SELECTOR_SHOTS names a folder");

/** More of the site's models (as `GET /api/models` sends them), so that its tab scrolls. */
const SITE = [
  { id: "shot-luna", label: "GPT-6 Luna", tier: "free", vision: true, pdf: true, reasoning: ["low", "high"], contextTokens: 128000, tools: true },
  { id: "shot-haiku", label: "Claude Haiku 5.5", tier: "free", vision: true, pdf: false, reasoning: ["low"], contextTokens: 128000, tools: true },
  { id: "shot-sol", label: "GPT-6 Sol", tier: "paid", vision: false, pdf: false, reasoning: ["low", "high"], contextTokens: 128000, tools: false },
  { id: "shot-flash", label: "Gemini 3 Flash", tier: "paid", vision: true, pdf: true, reasoning: ["high"], contextTokens: 128000, tools: true },
];
/** My providers: one named as an official one (its logo), one a relay of my own (its first character). */
const PROVIDERS = [
  {
    name: "我的 OpenAI",
    models: [
      { name: "gpt-5.5", vision: true, reasoning: true, contextTokens: 128000, tools: true },
      { name: "gpt-5.5-mini", vision: true, reasoning: true, contextTokens: 128000, tools: true },
      { name: "o9-pro", vision: false, reasoning: true, contextTokens: 128000 },
    ],
  },
  {
    name: `我的中转站${uniq(2)}`,
    models: [
      { name: "claude-sonnet-5-5", vision: true, reasoning: true, contextTokens: 200000, tools: true },
      { name: "deepseek-chat", vision: false, reasoning: false, contextTokens: 64000 },
      { name: "qwen-plus", vision: false, reasoning: true, contextTokens: 64000, tools: false },
      { name: "gpt-4o-mini", vision: true, reasoning: false, contextTokens: 64000, tools: true },
    ],
  },
];

/** A person with the site's models and `PROVIDERS`, and an Agent on the site's free model; their page on its conversation (`slow`: ms the models' read waits). */
async function seat(people, who, contextOptions, { slow = 0 } = {}) {
  test.skip(!canControlService, "needs the local model stub");
  const person = await people.member(who, { contextOptions });
  await person.page.route("**/api/models", async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    // (`slow`: what can be chosen arrives that much later — the picker is open meanwhile.)
    if (slow) await new Promise((resolve) => setTimeout(resolve, slow));
    await route.fulfill({ response: res, json: { ...json, siteModels: [...json.siteModels, ...SITE] } });
  });
  for (const { name, models } of PROVIDERS) {
    const res = await person.request.post("/api/providers", { data: { name, protocol: "openai_chat", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${uniq(8)}-not-real`, models } });
    expect(res.status(), await res.text()).toBe(201);
  }
  const agent = await agentApi(person, { name: `小选${uniq(3)}` });
  await person.page.goto("/");
  const chat = await openChat(person.page, agent.name);
  return { page: person.page, chat };
}

const shot = async (page, name) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled", caret: "hide" });
};
const menu = (page) => page.locator('.ams-popup[id$="-main"]');
const row = (page, name) => menu(page).getByRole("option").filter({ has: page.locator(".ams-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const slider = (page) => page.locator('.ams-popup[id$="-sub"] input[type="range"]');
/** The middle of what `locator` finds, for a tap there. */
const centre = async (locator) => {
  const box = await locator.boundingBox();
  return [box.x + box.width / 2, box.y + box.height / 2];
};
/** Opened from the header, once what can be chosen is read (its first source's logo, the app's own picture, is there). */
async function openMenu(page, chat) {
  await chat.locator(".chat-title .ams-trigger").click();
  await expect(menu(page).locator('[role="tab"] img.ams-icon').first()).toBeVisible();
}

test("the model picker on a desktop (1280 × 800), light", async ({ people }) => {
  const { page, chat } = await seat(people, "msDlight", { viewport: { width: 1280, height: 800 } });
  await page.emulateMedia({ colorScheme: "light" });
  await openMenu(page, chat);
  await expect(menu(page).locator(".model-select-thumb")).toBeVisible();
  // The search field keeps its place and its words theirs, focused or not (the owner's report: they jumped to the middle when focused).
  const search = menu(page).getByRole("combobox", { name: "搜索模型" });
  const placeOf = () => search.evaluate((el) => ({ left: Math.round(el.getBoundingClientRect().left), width: Math.round(el.getBoundingClientRect().width), align: getComputedStyle(el).textAlign }));
  await page.waitForTimeout(350); // (its entrance, a slight scale, is over)
  const unfocused = await placeOf();
  expect(unfocused.align).toBe("left");
  await search.focus();
  expect(await placeOf()).toEqual(unfocused);
  await menu(page).getByRole("listbox", { name: "模型" }).focus();
  await shot(page, "desktop-site-tab-light");
  await menu(page).getByRole("tab", { name: "我的 OpenAI" }).click();
  // A thinking model chosen: its levels open at once beside its pill (nothing saved yet); put away, the chosen row with its marks and its pill.
  await row(page, "gpt-5.5").click();
  await expect(slider(page)).toBeVisible();
  await shot(page, "desktop-levels-light");
  await page.keyboard.press("Escape");
  await expect(slider(page)).toHaveCount(0);
  await expect(menu(page).locator(".ams-pill")).toBeVisible();
  await shot(page, "desktop-chosen-row-light");
  // Its pill opens its levels again; the menu stays.
  await menu(page).locator(".ams-pill").click();
  await expect(slider(page)).toBeVisible();
  await expect(menu(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  // A search matching in two sources (Haiyo 提供's Claude Haiku 5.5, my OpenAI's gpt-5.5s; my relay has none): only the sources with a match.
  await openMenu(page, chat);
  await menu(page).getByRole("combobox", { name: "搜索模型" }).fill("5.5");
  await expect(menu(page).getByRole("tab")).toHaveCount(2);
  await shot(page, "desktop-search-light");
  await page.keyboard.press("Escape");
});

for (const scheme of ["light", "dark"]) {
  test(`the model picker on a phone (390 × 844, touch), ${scheme}`, async ({ people }) => {
    const { page, chat } = await seat(people, `msP${scheme}`, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }, { slow: 700 });
    await page.emulateMedia({ colorScheme: scheme });
    // While what can be chosen is read, one surface: the sheet at once, saying so inside it; the rows then take its place there — no popup
    // of its own under the button, no sheet sliding out and in again (the owner's report).
    await page.evaluate(() => {
      const seen = (window.__pickerSurfaces = { popups: [], flash: false });
      new MutationObserver(() => {
        for (const el of document.querySelectorAll(".model-select .ams-popup:not([data-seen])")) {
          el.setAttribute("data-seen", "");
          seen.popups.push({ sheet: el.classList.contains("ams-sheet"), text: el.textContent.slice(0, 40) });
        }
        const live = document.querySelector('.model-select .ams-popup[id$="-main"]');
        const leaving = [...document.querySelectorAll(".model-select .ams-popup[data-exiting]")].some((el) => getComputedStyle(el).display !== "none");
        if (live && leaving) seen.flash = true;
      }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-exiting"] });
    });
    await page.touchscreen.tap(...(await centre(chat.locator(".chat-title .ams-trigger"))));
    await expect(menu(page).locator('[role="tab"] img.ams-icon').first()).toBeVisible();
    const surfaces = await page.evaluate(() => window.__pickerSurfaces);
    expect(surfaces.popups.length).toBeGreaterThanOrEqual(1);
    expect(surfaces.popups[0].text).toContain("正在读取可用的模型");
    expect(surfaces.popups.every((p) => p.sheet), JSON.stringify(surfaces.popups)).toBe(true);
    expect(surfaces.flash, "no sheet slid out while another came in").toBe(false);
    // The selector's own sheet (a modal dialog), its list focused (no keyboard rises), at most 45 % of the screen tall (the owner's ruling).
    expect(await menu(page).evaluate((el) => el.matches("dialog.ams-sheet:modal"))).toBe(true);
    await expect(menu(page).getByRole("combobox", { name: "搜索模型" })).not.toBeFocused();
    await page.waitForTimeout(350);
    const sheet = await menu(page).boundingBox();
    expect(sheet.height).toBeLessThanOrEqual(844 * 0.45 + 1);
    expect(sheet.y + sheet.height).toBeGreaterThanOrEqual(843);
    await shot(page, `phone-sheet-${scheme}`);
    await page.touchscreen.tap(...(await centre(menu(page).getByRole("tab", { name: "我的 OpenAI" }))));
    await page.touchscreen.tap(...(await centre(row(page, "gpt-5.5"))));
    await expect(slider(page)).toBeVisible();
    // Its levels put away (their close button), a tap on the chosen row's level chip opens them again: never the whole picker closing
    // (the owner's report).
    await page.waitForTimeout(350); // (their rise is over: the button is where it stays)
    await page.touchscreen.tap(...(await centre(page.locator('.ams-popup[id$="-sub"]').getByRole("button", { name: "关闭" }))));
    await expect(slider(page)).toHaveCount(0);
    await page.waitForTimeout(250);
    await page.touchscreen.tap(...(await centre(menu(page).locator(".ams-pill"))));
    await expect(slider(page)).toBeVisible();
    await expect(menu(page)).toBeVisible();
    await page.waitForTimeout(350);
    const levels = await page.locator('.ams-popup[id$="-sub"]').boundingBox();
    expect(levels.height).toBeLessThanOrEqual(844 * 0.45 + 1);
    await shot(page, `phone-levels-${scheme}`);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const box of [await menu(page).boundingBox(), levels]) {
      expect(box.x).toBeGreaterThanOrEqual(-0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    }
    // Back puts the levels away, then the sheet (gpt-5.5 saved then).
    await page.goBack();
    await expect(slider(page)).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
    await page.goBack();
    await expect(menu(page)).toHaveCount(0);
    // gpt-5.5 is the model now: opened again, a tap on its level chip opens its levels, the picker staying.
    await expect(chat.locator(".chat-title .ams-trigger")).toHaveText("gpt-5.5");
    await expect(chat.locator(".chat-title .ams-trigger")).not.toHaveAttribute("aria-disabled", "true");
    await page.touchscreen.tap(...(await centre(chat.locator(".chat-title .ams-trigger"))));
    await expect(menu(page).locator(".ams-pill")).toBeVisible();
    await page.waitForTimeout(350);
    await page.touchscreen.tap(...(await centre(menu(page).locator(".ams-pill"))));
    await expect(slider(page)).toBeVisible();
    await expect(menu(page)).toBeVisible();
  });
}
