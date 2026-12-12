// The model picker for the owner to look at: his own selector (src/vendor/hoshizora-design/ai-model-selector.mjs, through
// src/pages/ModelSelect.jsx and the page's decoration of it) where my Agent's model is switched (its conversation's header). On a desktop:
// opened on the site's tab (the app's logo, the gear, the scrollbar thumb), on a provider's tab, a thinking model chosen (its marks and its
// level pill), its levels open, a search matching in two sources. On a phone (390 × 844, touch): the sheet (the tabs and the gear at the
// right), the levels' slider risen over it after a thinking model is chosen. Light, and dark for two of them. Taken only when
// MODEL_SELECTOR_SHOTS names a folder (nothing is written otherwise, and never outside it): `<screen>-<light|dark>.png`. Seeded people,
// Agents and providers only (generated names, fake keys; the providers are the local model stub).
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

/** A person with the site's models and `PROVIDERS`, and an Agent on the site's free model; their page on its conversation. */
async function seat(people, who, contextOptions) {
  test.skip(!canControlService, "needs the local model stub");
  const person = await people.member(who, { contextOptions });
  await person.page.route("**/api/models", async (route) => {
    const res = await route.fetch();
    const json = await res.json();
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
/** Opened from the header, once what can be chosen is read (its first tab's logo is there). */
async function openMenu(page, chat) {
  await chat.locator(".chat-title .ams-trigger").click();
  await expect(menu(page).locator('[role="tab"] img.brand-mark')).toBeVisible();
}

for (const scheme of ["light", "dark"]) {
  test(`the model picker on a desktop (1280 × 800), ${scheme}`, async ({ people }) => {
    const { page, chat } = await seat(people, `msD${scheme}`, { viewport: { width: 1280, height: 800 } });
    await page.emulateMedia({ colorScheme: scheme });
    await openMenu(page, chat);
    await expect(menu(page).locator(".model-select-thumb")).toBeVisible();
    if (scheme === "light") await shot(page, `desktop-site-tab-${scheme}`);
    await menu(page).getByRole("tab", { name: "我的 OpenAI" }).click();
    await expect(row(page, "gpt-5.5")).toBeVisible();
    if (scheme === "light") await shot(page, `desktop-provider-tab-${scheme}`);
    // A thinking model chosen: saved at once, the menu open, its marks and its pill; the pill opens its levels.
    await row(page, "gpt-5.5").click();
    const pill = menu(page).locator(".ams-pill");
    await expect(pill).toBeVisible();
    await shot(page, `desktop-chosen-pill-${scheme}`);
    if (scheme === "light") {
      await pill.click();
      await expect(slider(page)).toBeVisible();
      await shot(page, `desktop-levels-${scheme}`);
      await page.keyboard.press("Escape");
    }
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    if (scheme === "light") {
      // A search matching in two sources (Haiyo 提供's Claude Haiku 5.5, my OpenAI's gpt-5.5s; my relay has none): the tabs with a match.
      await openMenu(page, chat);
      await menu(page).getByRole("combobox", { name: "搜索模型" }).fill("5.5");
      await expect(menu(page).getByRole("tab")).toHaveCount(2);
      await shot(page, `desktop-search-${scheme}`);
      await page.keyboard.press("Escape");
    }
  });

  test(`the model picker on a phone (390 × 844, touch), ${scheme}`, async ({ people }) => {
    const { page, chat } = await seat(people, `msP${scheme}`, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.emulateMedia({ colorScheme: scheme });
    await openMenu(page, chat);
    await expect(page.locator(".model-select-scrim")).toBeVisible();
    // On a touch screen no keyboard rises as it opens: the focus is on the tab shown, not in the search.
    await expect(menu(page).getByRole("combobox", { name: "搜索模型" })).not.toBeFocused();
    if (scheme === "light") await shot(page, `phone-sheet-${scheme}`);
    await menu(page).getByRole("tab", { name: "我的 OpenAI" }).click();
    await row(page, "gpt-5.5").click();
    await expect(slider(page)).toBeVisible();
    await shot(page, `phone-slider-${scheme}`);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const box of [await menu(page).boundingBox(), await page.locator('.ams-popup[id$="-sub"]').boundingBox()]) {
      expect(box.x).toBeGreaterThanOrEqual(-0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    }
    // Back puts the slider away, then the sheet.
    await page.goBack();
    await expect(slider(page)).toHaveCount(0);
    await expect(menu(page)).toBeVisible();
    await page.goBack();
    await expect(menu(page)).toHaveCount(0);
  });
}
