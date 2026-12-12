// The model picker for the owner to look at: his own selector (src/vendor/hoshizora-design/ai-model-selector.mjs, through
// src/pages/ModelSelect.jsx) where my Agent's model is switched (its conversation's header), on a desktop — opened on the site's tab, on a
// provider's tab, a thinking model chosen with its levels open, a search — and on a phone (390 × 844, touch) — the sheet, and the levels'
// sheet risen over it after a thinking model is chosen — each in the light and the dark theme (the system's, followed by default). Taken
// only when MODEL_SELECTOR_SHOTS names a folder (nothing is written otherwise, and never outside it): `<screen>-<light|dark>.png`.
// Seeded people, Agents and providers only (generated names, fake keys; the provider is the local model stub).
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

/** My provider's models (the owner's kind of list): two that think, one that sees, one with nothing said. */
const MODELS = [
  { name: "gpt-5.5", vision: true, reasoning: true, contextTokens: 128000, tools: true },
  { name: "claude-sonnet-5-5", vision: true, reasoning: true, contextTokens: 200000, tools: true },
  { name: "deepseek-chat", vision: false, reasoning: false, contextTokens: 64000 },
  { name: "qwen-plus", vision: false, reasoning: true, contextTokens: 64000, tools: false },
];

/** A person with a provider of `MODELS` and an Agent on the site's free model; their page on its conversation. */
async function seat(people, who, contextOptions) {
  test.skip(!canControlService, "needs the local model stub");
  const person = await people.member(who, { contextOptions });
  const res = await person.request.post("/api/providers", {
    data: { name: `我的中转${uniq(3)}`, protocol: "openai_chat", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${uniq(8)}-not-real`, models: MODELS },
  });
  expect(res.status(), await res.text()).toBe(201);
  const agent = await agentApi(person, { name: `小选${uniq(3)}` });
  await person.page.goto("/");
  const chat = await openChat(person.page, agent.name);
  return { page: person.page, chat };
}

const shot = async (page, name) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled", caret: "hide" });
};
const menu = (page) => page.locator('.ams-popup[id$="-main"]');
const row = (page, name) => menu(page).getByRole("option").filter({ has: page.locator(".ams-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
/** Opened from the header, once what can be chosen is read (its first tab's first model is there). */
async function openMenu(page, chat) {
  await chat.locator(".chat-title .ams-trigger").click();
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole("tab").first()).toBeVisible();
}

for (const scheme of ["light", "dark"]) {
  test(`the model picker on a desktop (1280 × 800), ${scheme}`, async ({ people }) => {
    const { page, chat } = await seat(people, `msD${scheme}`, { viewport: { width: 1280, height: 800 } });
    await page.emulateMedia({ colorScheme: scheme });
    await openMenu(page, chat);
    await shot(page, `desktop-site-tab-${scheme}`);
    await menu(page).getByRole("tab").nth(1).click();
    await expect(row(page, "gpt-5.5")).toBeVisible();
    await shot(page, `desktop-provider-tab-${scheme}`);
    // A thinking model chosen: saved at once, the menu open, its pill; the pill opens its levels.
    await row(page, "gpt-5.5").click();
    const pill = menu(page).locator(".ams-pill");
    await expect(pill).toBeVisible();
    await shot(page, `desktop-chosen-pill-${scheme}`);
    await pill.click();
    await expect(page.locator('.ams-popup[id$="-sub"] input[type="range"]')).toBeVisible();
    await shot(page, `desktop-levels-${scheme}`);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await openMenu(page, chat);
    await menu(page).getByRole("combobox", { name: "搜索模型" }).fill("c");
    await shot(page, `desktop-search-${scheme}`);
    await page.keyboard.press("Escape");
  });

  test(`the model picker on a phone (390 × 844, touch), ${scheme}`, async ({ people }) => {
    const { page, chat } = await seat(people, `msP${scheme}`, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await page.emulateMedia({ colorScheme: scheme });
    await openMenu(page, chat);
    await expect(page.locator(".model-select-scrim")).toBeVisible();
    // On a touch screen no keyboard rises as it opens: the focus is on the tab shown, not in the search.
    await expect(menu(page).getByRole("combobox", { name: "搜索模型" })).not.toBeFocused();
    await shot(page, `phone-sheet-${scheme}`);
    await menu(page).getByRole("tab").nth(1).click();
    await shot(page, `phone-sheet-provider-${scheme}`);
    await row(page, "gpt-5.5").click();
    const levels = page.locator(".model-level-sheet");
    await expect(levels).toBeVisible();
    await shot(page, `phone-levels-${scheme}`);
    // Nothing wider than the screen.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const box of [await menu(page).boundingBox(), await levels.boundingBox()]) {
      expect(box.x).toBeGreaterThanOrEqual(-0.5);
      expect(box.x + box.width).toBeLessThanOrEqual(390.5);
    }
    await levels.getByRole("option", { name: "中" }).click();
    await expect(levels).toHaveCount(0);
    await expect(menu(page)).toHaveCount(0);
  });
}
