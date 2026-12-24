// The marks of a model in a real browser, everywhere a model is listed. In the model picker (the owner's selector, src/pages/ModelSelect.jsx:
// the Agent form's, the memory model's, the chat header's model switch) they are the icons of src/ui/ModelMarks.jsx in each row (免费 / 需余额
// its word), with their legend, a long name cut with an ellipsis, nothing leaving its row, nothing scrolling sideways, a sheet on a phone. On the provider page's rows and
// the sync dialog's they are chips (src/ui/ModelMarks.jsx, src/styles.css), each its WORD (the icon kept for a narrow list none draws now).
// One test turns EVERY reserved row on and checks that each word stays inside its own chip on a page's row. Screenshots go to MODELTAGS_SHOTS
// (when set).
import { mkdirSync } from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { FREE_MODEL, createAgentUi, goTo } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { createServer } from "vite";
import { WEB_DIR } from "./support/env.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

const SHOTS = process.env.MODELTAGS_SHOTS ?? "";
const shot = async (page, name, options = {}) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled", caret: "hide", ...options });
};

const LONG = "claude-3-5-sonnet-extra-long-model-name-with-everything-v2026-11-25-preview";
// The site's models as `GET /api/models` sends them (the service always sends `tools` as a boolean).
const SITE = [
  { id: "e2e-luna", label: "GPT-6 Luna", tier: "free", vision: true, pdf: true, reasoning: ["low", "high"], contextTokens: 128000, tools: true },
  { id: "e2e-haiku", label: "Claude Haiku 5.5", tier: "free", vision: true, pdf: false, reasoning: ["low"], contextTokens: 128000, tools: true },
  { id: "e2e-sol", label: "GPT-6 Sol", tier: "paid", vision: false, pdf: false, reasoning: ["low", "high"], contextTokens: 128000, tools: false },
  { id: "e2e-local", label: "本地模型", tier: "none", vision: true, pdf: false, reasoning: ["low"], contextTokens: 128000, tools: true },
  { id: "e2e-sonnet", label: "Claude Sonnet 5.5 with a rather long label to be cut", tier: "paid", vision: true, pdf: true, reasoning: ["high"], contextTokens: 128000, tools: true },
];
// My provider's (the owner's kind of list): one that sees, one that thinks and says nothing of tools — under a name the service's model
// catalogue does not know, so nothing is reported of it either —, one with a very long name.
const PROVIDER_MODELS = [
  { name: "deepseek-flash", vision: false, reasoning: false, contextTokens: 64000 },
  { name: "derpseek-v4-flash", vision: false, reasoning: true, contextTokens: 64000 },
  { name: "deepseek-v4-flash-vision-exp", vision: true, reasoning: true, contextTokens: 64000, tools: true },
  { name: LONG, vision: true, reasoning: true, contextTokens: 64000, tools: true },
];
const PHONES = [
  { name: "360", width: 360, height: 740 },
  { name: "402", width: 402, height: 874 },
  { name: "430", width: 430, height: 932 },
];

/** A person with the owner's kind of list; `keepReal`: the site's own models stay in it too (for an Agent that must be created). */
async function setup(people, { keepReal = false, models = PROVIDER_MODELS } = {}) {
  const ann = await people.member("Ann");
  const { page } = ann;
  await page.route("**/api/models", async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    await route.fulfill({ response: res, json: { ...json, siteModels: keepReal ? [...json.siteModels, ...SITE] : SITE } });
  });
  const res = await ann.request.post("/api/providers", {
    data: { name: `DerpSeek${uniq(3)}`, protocol: "openai_chat", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${uniq(8)}-not-real`, models },
  });
  expect(res.status(), await res.text()).toBe(201);
  // The provider was added behind the page's back: read again.
  await page.reload();
  return ann;
}

/** The picker's open menu (a menu closing stays a moment, nameless: never that one), and its list. */
const menuOf = (page) => page.locator('.ams-popup[id$="-main"]');
const listOf = (page) => menuOf(page).getByRole("listbox", { name: "模型" });
/** A row of the open menu by its model's name; the words under it. */
const rowNamed = (page, name) => menuOf(page).getByRole("option").filter({ has: page.locator(".ams-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
/** The marks of a row (the icons of ui/ModelMarks.jsx, the money its word), by their words, in order — once the row is there. */
async function expectMarks(page, name, words) {
  const row = rowNamed(page, name);
  await expect(row).toBeVisible();
  await expect.poll(() => row.locator(".model-marks .model-mark:not(.model-gap)").evaluateAll((marks) => marks.map((m) => m.getAttribute("aria-label") ?? m.textContent))).toEqual(words);
}

/** The Agent form's picker, open on the tab `tab` (by its name: the site's 「Haiyo 提供」, a provider's name). */
async function openFormPicker(page, tab = null) {
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const form = page.getByRole("region", { name: "创建 Agent" });
  await form.getByLabel("模型", { exact: true }).first().click();
  await expect(listOf(page)).toBeVisible();
  if (tab) await menuOf(page).getByRole("tab", { name: tab }).click();
  return listOf(page);
}

/** Geometry of the menu's rows: each inside the list, its name cut with an ellipsis rather than pushing anything out, nothing scrolling sideways. */
async function expectMenuRowsFit(page) {
  const rows = await listOf(page).getByRole("option").evaluateAll((options) =>
    options.map((o) => {
      const box = o.getBoundingClientRect();
      const list = o.closest('[role="listbox"]').getBoundingClientRect();
      const name = o.querySelector(".ams-name");
      const under = o.querySelector(".ams-text > .ams-small");
      return {
        name: name.textContent,
        inside: box.left >= list.left - 0.5 && box.right <= list.right + 0.5,
        nameInside: name.getBoundingClientRect().right <= box.right + 0.5 && (!o.querySelector(".model-marks") || o.querySelector(".model-marks").getBoundingClientRect().right <= box.right + 0.5),
        underInside: !under || under.getBoundingClientRect().right <= box.right + 0.5,
        // (The radio stands last in the row; of the level's button the words come before its arrow, and are what is cut first.)
        endInside: [...o.children].every((c) => c.getBoundingClientRect().right <= box.right + 0.5),
        level: o.querySelector(".ams-pill") && { words: o.querySelector(".ams-pill").firstChild.textContent, cut: o.querySelector(".ams-pill").firstChild.scrollWidth > o.querySelector(".ams-pill").firstChild.clientWidth },
        cut: name.scrollWidth > name.clientWidth,
        // (On a phone's sheet a name may take two lines, clamped: the selector's own rule.)
        lines: Math.round(name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight)),
        clamped: getComputedStyle(name).webkitLineClamp === "2",
        ellipsis: getComputedStyle(name).textOverflow,
      };
    }),
  );
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) {
    expect(r.inside, `${r.name}: inside the list`).toBe(true);
    expect(r.nameInside && r.underInside, `${r.name}: its name, its marks and the words under it inside the row`).toBe(true);
    expect(r.endInside, `${r.name}: everything in the row is inside it, the radio too`).toBe(true);
    if (r.level) expect(r.level, `${r.name}: the level's button shows its words`).toEqual({ words: expect.stringMatching(/\S/), cut: false });
    expect(r.ellipsis, `${r.name}: a long name is cut with an ellipsis`).toBe("ellipsis");
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await listOf(page).evaluate((l) => l.scrollWidth <= l.clientWidth + 1)).toBe(true);
  return rows;
}

/** For every ability mark of `scope`: exactly one of its word and its icon is on screen; which one the picker's box is wide or narrow. */
async function expectOneOfEach(scope, narrow) {
  const seen = await scope.locator(".model-mark-ability:not(.model-gap)").evaluateAll((marks) =>
    marks.map((m) => {
      const shown = (el) => getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0;
      return { word: shown(m.querySelector(".model-mark-text")), icon: shown(m.querySelector("svg")) };
    }),
  );
  expect(seen.length).toBeGreaterThan(0);
  for (const s of seen) expect(s, "a mark shows its word or its icon, never both").toEqual(narrow ? { word: false, icon: true } : { word: true, icon: false });
}

/**
 * Defines `window.markDrawn(chip)` in the page: the box of what a mark really DRAWS — its text as the browser lays it out (a range over its rendered text
 * nodes, wherever they are: a bare text node counts) joined with its visible icon — or null when it draws nothing. The earlier checks measured the chip's own
 * box and the `.model-mark-text` / `svg` elements inside it; a money chip had neither (its word was a bare text node), so for it they compared nothing and
 * passed while the word was drawn under the chip.
 */
const defineMarkDrawn = () => {
  window.markDrawn = (chip) => {
    const rects = [];
    const walker = document.createTreeWalker(chip, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      rects.push(...[...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0));
    }
    for (const svg of chip.querySelectorAll("svg")) {
      const r = svg.getBoundingClientRect();
      if (getComputedStyle(svg).display !== "none" && r.width > 0) rects.push(r);
    }
    if (rects.length === 0) return null;
    return { left: Math.min(...rects.map((r) => r.left)), right: Math.max(...rects.map((r) => r.right)), top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)) };
  };
  window.boxInside = (t, c, slack = 0.5) => Boolean(t) && t.left >= c.left - slack && t.right <= c.right + slack && t.top >= c.top - slack && t.bottom <= c.bottom + slack;
};

/** On a page (provider rows, sync rows: no option rows there): every mark of `scope` draws something, inside its own chip. */
async function expectMarksDrawn(page, scope) {
  await page.evaluate(defineMarkDrawn);
  const out = await scope.locator(".model-mark:not(.model-gap)").evaluateAll((chips) => chips.filter((c) => !window.boxInside(window.markDrawn(c), c.getBoundingClientRect())).map((c) => c.textContent));
  expect(await scope.locator(".model-mark:not(.model-gap)").count()).toBeGreaterThan(0);
  expect(out, "what each mark draws lies inside its chip").toEqual([]);
}

for (const size of [...PHONES, { name: "1280", width: 1280, height: 860 }]) {
  const phone = size.width < 1280;
  test(`the Agent form's picker at ${size.name} px: the marks of each row, a long name cut first (two lines at most on a phone), nothing leaves its row${phone ? ", a sheet as wide as the screen" : ""}`, async ({ people }) => {
    const ann = await setup(people);
    const page = ann.page;
    await page.setViewportSize({ width: size.width, height: size.height });
    await openFormPicker(page);
    // The site's tab: the money first, then the abilities.
    await expectMarks(page, "本地模型", ["不花点数", "看图", "思考", "工具"]);
    await expectMarks(page, "GPT-6 Sol", ["需余额", "思考"]);
    await expectMarks(page, "GPT-6 Luna", ["免费", "看图", "思考", "工具"]);
    await expectMenuRowsFit(page);
    if (phone) {
      await page.waitForTimeout(350); // (the sheet's own slide-in is over)
      const box = await menuOf(page).boundingBox();
      expect(box.x).toBeLessThanOrEqual(0.5);
      expect(box.x + box.width).toBeGreaterThanOrEqual(size.width - 0.5);
      expect(box.y + box.height).toBeLessThanOrEqual(size.height + 0.5);
    }
    // My provider's tab: one that sees, its words in order; one that says nothing of tools has no 工具; a model with no ability has no words.
    await menuOf(page).getByRole("tab").nth(1).click();
    await expectMarks(page, "deepseek-v4-flash-vision-exp", ["看图", "思考", "工具"]);
    await expectMarks(page, "derpseek-v4-flash", ["思考"]);
    await expectMarks(page, "deepseek-flash", []);
    const rows = await expectMenuRowsFit(page);
    const long = rows.find((r) => r.name === LONG);
    // A long name: cut with an ellipsis on its one line — on a phone's sheet, two lines at most (the selector's clamp).
    if (phone) {
      expect(long.clamped, "the long name is clamped to two lines").toBe(true);
      expect(long.lines, "the long name takes at most two lines").toBeLessThanOrEqual(2);
    } else expect(long.cut, "the long name is cut with an ellipsis").toBe(true);
    await shot(page, `picker-${size.name}`);
  });
}

test("the provider page's rows carry the same marks, as words, at 360 and 1280 (the rows in the picture)", async ({ people }) => {
  const ann = await setup(people);
  const page = ann.page;
  for (const [width, height] of [[360, 740], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    await goTo(page, "设置");
    await page.getByRole("button", { name: /模型供应商/ }).click();
    const section = page.getByRole("region", { name: "模型供应商" });
    const rows = page.getByRole("list", { name: "模型列表" });
    // (Settings opens on the form again when it was left open.)
    if (!(await rows.isVisible())) await section.getByRole("list", { name: "我的模型供应商" }).getByRole("listitem").first().getByRole("button", { name: "编辑" }).click();
    const seeing = rows.getByRole("listitem").filter({ hasText: "deepseek-v4-flash-vision-exp" });
    await expect(seeing.locator(".model-mark")).toHaveText(["看图", "思考", "工具"]);
    // Words on a page, at any width, and no icon.
    await expectOneOfEach(rows, false);
    await expectMarksDrawn(page, rows);
    // A model that says nothing of tools has no 工具 (here, in the picker and in the sync list alike).
    await expect(rows.getByRole("listitem").filter({ hasText: "derpseek-v4-flash" }).first().locator(".model-mark")).toHaveText(["思考"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    // The form tells the mark's story: a model whose entry says nothing of tools has the mixed box (a screen reader says so), with its helper.
    if (width === 1280) {
      const unknown = rows.getByRole("listitem").filter({ hasText: "derpseek-v4-flash" }).first();
      await unknown.getByRole("button", { name: /高级/ }).click();
      const box = unknown.getByLabel("会用工具（查聊天记录、看文件）");
      await expect(box).toMatchAriaSnapshot('- checkbox "会用工具（查聊天记录、看文件）" [checked=mixed]');
      await expect(unknown.getByText("还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。")).toBeVisible();
      await box.click();
      await expect(unknown.locator(".model-mark")).toHaveText(["思考", "工具"]);
      await expect(unknown.getByText("还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。")).toHaveCount(0);
    }
    await seeing.scrollIntoViewIfNeeded();
    await rows.scrollIntoViewIfNeeded();
    await shot(page, `providers-${width}`);
  }
});

// What the service's model catalogue reports of a model it knows (`reportedTools`, beside the stored `tools`): REAL catalogue ids on the
// real service, nothing mocked but the site's list. The one rule (ModelMarks.jsx): stored true, yes; stored false, never; nothing stored,
// what the catalogue reports. Screenshots go to CATALOG_SHOTS (when set).
const CATALOG_SHOTS = process.env.CATALOG_SHOTS ?? "";
const catalogShot = async (page, name) => {
  if (!CATALOG_SHOTS) return;
  mkdirSync(CATALOG_SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(CATALOG_SHOTS, `${name}.png`), animations: "disabled", caret: "hide" });
};
const CATALOGUE_MODELS = [
  // Nothing stored of tools: the catalogue's word draws the mark.
  { name: "deepseek-chat", contextTokens: 64000 },
  { name: "qwen-vl-max", vision: true, contextTokens: 64000 },
  // Stored false (its owner's word, or a reply that failed): never marked, whatever the catalogue reports.
  { name: "qwen-plus", reasoning: true, contextTokens: 64000, tools: false },
  { name: "gpt-4o-mini", vision: true, contextTokens: 64000, tools: false },
  // Not in the catalogue: nothing is reported, nothing is marked.
  { name: "house-blend-1", contextTokens: 64000 },
];
const REPORTED_HELPER = "资料显示它会用工具，会先让它试着用。确定不会就点一下取消。";
const UNKNOWN_HELPER = "还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。";

test("what the catalogue reports: a provider model with nothing stored is marked 工具 in the picker (430 and 1280), on its provider row and in the sync list; a stored false hides it everywhere; the box tells the same story", async ({ people }) => {
  const ann = await setup(people, { models: CATALOGUE_MODELS });
  const page = ann.page;

  // The picker at 430 and at 1280: the words under each model's name.
  for (const [width, height] of [[430, 932], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    // (The form stays open from one width to the next: the second time only its picker is opened again.)
    const form = page.getByRole("region", { name: "创建 Agent" });
    if (await form.isVisible()) {
      await form.getByLabel("模型", { exact: true }).first().click();
      await expect(listOf(page)).toBeVisible();
    } else await openFormPicker(page);
    await menuOf(page).getByRole("tab").nth(1).click();
    await expectMarks(page, "deepseek-chat", ["工具"]);
    await expectMarks(page, "qwen-vl-max", ["看图", "工具"]);
    await expectMarks(page, "qwen-plus", ["思考"]);
    await expectMarks(page, "gpt-4o-mini", ["看图"]);
    await expectMarks(page, "house-blend-1", []);
    await expectMenuRowsFit(page);
    await catalogShot(page, `picker-${width}`);
    await page.keyboard.press("Escape");
    await expect(menuOf(page)).toHaveCount(0);
  }

  // The provider's rows, at 360 (from the start page: the form left open would cover a phone's navigation).
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto("/");
  await goTo(page, "设置");
  await page.getByRole("button", { name: /模型供应商/ }).click();
  const section = page.getByRole("region", { name: "模型供应商" });
  const rows = page.getByRole("list", { name: "模型列表" });
  if (!(await rows.isVisible())) await section.getByRole("list", { name: "我的模型供应商" }).getByRole("listitem").first().getByRole("button", { name: "编辑" }).click();
  const row = (name) => rows.getByRole("listitem").filter({ has: page.locator("strong", { hasText: new RegExp(`^${name}$`) }) });
  await expect(row("deepseek-chat").locator(".model-mark")).toHaveText(["工具"]);
  await expect(row("qwen-vl-max").locator(".model-mark")).toHaveText(["看图", "工具"]);
  await expect(row("qwen-plus").locator(".model-mark")).toHaveText(["思考"]);
  await expect(row("gpt-4o-mini").locator(".model-mark")).toHaveText(["看图"]);
  await expect(row("house-blend-1").locator(".model-mark")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await rows.scrollIntoViewIfNeeded();
  await catalogShot(page, "providers-360");

  // The sync list (the provider's own, read by the real service): a row the catalogue reports is marked; one already saved with tools off is not.
  await page.getByRole("button", { name: "同步模型", exact: true }).click();
  const sync = page.getByRole("dialog", { name: /的模型（/ });
  await expect(sync).toBeVisible();
  const listed = (name) => sync.getByRole("list", { name: "供应商的模型" }).getByRole("listitem").filter({ has: page.locator("strong", { hasText: new RegExp(`^${name}$`) }) });
  await expect(listed("claude-sonnet-5-5").locator(".model-mark").filter({ hasText: "工具" })).toHaveCount(1);
  await expect(listed("gpt-4o-mini")).toContainText("已添加");
  await expect(listed("gpt-4o-mini").locator(".model-mark").filter({ hasText: "工具" })).toHaveCount(0);
  await expect(listed("stub-chat").locator(".model-mark")).toHaveCount(0);
  await expect(listed("stub-chat")).toContainText("未收录");
  expect(await sync.locator(".modal-body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await catalogShot(page, "sync-360");
  await sync.getByRole("button", { name: "完成" }).click();
  await expect(sync).toBeHidden();

  // The box: reported and nothing stored — still mixed, with the helper that says where the mark comes from; stored false — unticked;
  // unknown and unreported — mixed with the plain helper. Nothing was changed, so nothing is offered to save.
  await page.setViewportSize({ width: 1280, height: 860 });
  const box = (name) => row(name).getByLabel("会用工具（查聊天记录、看文件）");
  for (const name of ["deepseek-chat", "qwen-plus", "house-blend-1"]) await row(name).getByRole("button", { name: /高级/ }).click();
  await expect(box("deepseek-chat")).toMatchAriaSnapshot('- checkbox "会用工具（查聊天记录、看文件）" [checked=mixed]');
  await expect(row("deepseek-chat").getByText(REPORTED_HELPER)).toBeVisible();
  await expect(box("qwen-plus")).not.toBeChecked();
  await expect(box("qwen-plus")).toMatchAriaSnapshot('- checkbox "会用工具（查聊天记录、看文件）"');
  await expect(row("qwen-plus").getByText(REPORTED_HELPER)).toHaveCount(0);
  await expect(box("house-blend-1")).toMatchAriaSnapshot('- checkbox "会用工具（查聊天记录、看文件）" [checked=mixed]');
  await expect(row("house-blend-1").getByText(UNKNOWN_HELPER)).toBeVisible();

  // By keyboard, the order a screen reader meets too. A reported model: mixed → not checked (what its helper names: the mark goes with it) →
  // checked (the mark is back). A model nothing is reported of: mixed → checked.
  const boxState = (name) => box(name).evaluate((el) => [el.checked, el.indeterminate]);
  expect(await boxState("deepseek-chat")).toEqual([false, true]);
  await box("deepseek-chat").focus();
  await page.keyboard.press("Space");
  expect(await boxState("deepseek-chat")).toEqual([false, false]);
  await expect(box("deepseek-chat")).toBeFocused();
  await expect(row("deepseek-chat").locator(".model-mark")).toHaveCount(0);
  await expect(row("deepseek-chat").getByText(REPORTED_HELPER)).toHaveCount(0);
  await page.keyboard.press("Space");
  expect(await boxState("deepseek-chat")).toEqual([true, false]);
  await expect(row("deepseek-chat").locator(".model-mark")).toHaveText(["工具"]);
  await box("house-blend-1").focus();
  await page.keyboard.press("Space");
  expect(await boxState("house-blend-1")).toEqual([true, false]);
  await expect(row("house-blend-1").locator(".model-mark")).toHaveText(["工具"]);

  // What the real service says of them, and what it stores when the list is sent back as the form sends it with its boxes left alone (the
  // flags and the context; never `tools`, not even a stored one: the service keeps what it has — the form itself cannot be saved here: the
  // stub's address is not https, which the form refuses; the form's own save is pinned in tests/providers.test.jsx): the stored false stays,
  // nothing of tools is stored for a reported model, and nothing the catalogue reports is accepted.
  const read = async () => (await (await ann.request.get("/api/providers")).json()).providers[0];
  const provider = await read();
  const state = (models) => models.map((m) => [m.name, m.tools, m.reportedTools]);
  const expected = [
    ["deepseek-chat", undefined, true],
    ["qwen-vl-max", undefined, true],
    ["qwen-plus", false, true],
    ["gpt-4o-mini", false, true],
    ["house-blend-1", undefined, undefined],
  ];
  expect(state(provider.models)).toEqual(expected);
  const echo = provider.models.map((m) => ({ name: m.name, vision: m.vision, pdf: m.pdf, reasoning: m.reasoning, contextTokens: m.contextTokens }));
  expect(echo.some((m) => "tools" in m)).toBe(false);
  expect((await ann.request.patch(`/api/providers/${provider.id}`, { data: { models: echo } })).status()).toBe(200);
  expect(state((await read()).models)).toEqual(expected);
  expect((await ann.request.patch(`/api/providers/${provider.id}`, { data: { models: echo.map((m) => ({ ...m, reportedTools: true })) } })).status()).toBe(400);
});

test("the sync dialog (a list read from a sibling address) shows the marks (the provider's hints: no 工具) AND the sibling line, at 360 and 1280", async ({ people }) => {
  const ann = await setup(people);
  const page = ann.page;
  const entry = (name, fields = {}) => ({ name, vision: false, pdf: false, reasoning: false, chat: true, known: false, added: false, ...fields });
  await page.route("**/models/list", (route) =>
    route.fulfill({
      json: {
        ok: true,
        source: "sibling",
        listed: [
          entry("claude-sonnet-5-5", { known: true, label: "Claude Sonnet 5.5", vision: true, pdf: true, reasoning: true, contextTokens: 200000 }),
          entry("gpt-4o-mini", { known: true, label: "GPT-4o mini", vision: true, contextTokens: 128000 }),
          entry("stub-chat"),
          entry("a-rather-long-model-name-from-the-sibling-list-that-has-to-be-cut-somewhere", { known: true, label: "Long", vision: true, reasoning: true }),
        ],
      },
    }),
  );
  for (const [width, height] of [[360, 740], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    await goTo(page, "设置");
    await page.getByRole("button", { name: /模型供应商/ }).click();
    const section = page.getByRole("region", { name: "模型供应商" });
    if (!(await page.getByRole("list", { name: "模型列表" }).isVisible())) await section.getByRole("list", { name: "我的模型供应商" }).getByRole("listitem").first().getByRole("button", { name: "编辑" }).click();
    await page.getByRole("button", { name: "同步模型", exact: true }).click();
    const sync = page.getByRole("dialog", { name: /的模型（/ });
    await expect(sync).toBeVisible();
    const rows = sync.getByRole("list", { name: "供应商的模型" }).getByRole("listitem");
    // The catalogue knows claude-sonnet-5-5: its hints are the marks (words, on a page's dialog), and the list says nothing of tools.
    // The sibling line is there beside the rows (outside the marks).
    await expect(sync.getByText("这些模型是从供应商的另一个地址读到的")).toBeVisible();
    const known = rows.filter({ hasText: "claude-sonnet-5-5" });
    await expect(known.locator(".model-mark").first()).toBeVisible();
    await expect(known.locator(".model-mark").filter({ hasText: "工具" })).toHaveCount(0);
    await expectOneOfEach(sync, false);
    await expectMarksDrawn(page, sync);
    expect(await sync.evaluate((d) => d.scrollWidth <= d.clientWidth + 1)).toBe(true);
    // The dialog lies inside the screen with its 20 px gutter on both sides (at 360 it used to run to the right edge), and its body does not scroll sideways.
    const box = await sync.boundingBox();
    expect(box.x, "left gutter").toBeGreaterThanOrEqual(19.5);
    expect(box.x + box.width, "right gutter").toBeLessThanOrEqual(width - 19.5);
    expect(await sync.locator(".modal-body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the body does not scroll sideways").toBe(true);
    await shot(page, `sync-${width}`);
    await sync.getByRole("button", { name: "完成" }).click();
    await expect(sync).toBeHidden();
  }
});

test("the memory model's picker: at 360 a sheet, at 1280 its menu; the marks of each row and their legend, the gear (管理供应商), nothing leaving its row", async ({ people }) => {
  const ann = await setup(people);
  const page = ann.page;
  for (const [width, height] of [[360, 740], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    await goTo(page, "设置");
    await page.getByRole("button", { name: /记忆宫殿/ }).click();
    await page.getByLabel(/用哪个模型整理记忆/).first().click();
    await expect(listOf(page)).toBeVisible();
    await expect(menuOf(page).getByRole("button", { name: "管理供应商" })).toBeVisible();
    await expect(menuOf(page).locator(".model-legend")).toBeVisible();
    await expectMarks(page, "GPT-6 Luna", ["免费", "看图", "思考", "工具"]);
    await expectMenuRowsFit(page);
    if (width === 360) expect(await menuOf(page).evaluate((el) => el.matches("dialog.ams-sheet:modal"))).toBe(true);
    await shot(page, `memory-picker-${width}`);
    await page.keyboard.press("Escape");
    await expect(menuOf(page)).toHaveCount(0);
  }
});

test("the chat header's model switch (its menu on a desktop, a sheet on a phone): the button closes it again, the marks of each row, nothing leaving its row", async ({ people }) => {
  const ann = await setup(people, { keepReal: true });
  const page = ann.page;
  const name = `标记${uniq(4)}`;
  const chat = await createAgentUi(page, { name, model: FREE_MODEL, persona: "你是一个测试助手。" });
  for (const [width, height] of [[360, 740], [1280, 860]]) {
    await page.setViewportSize({ width, height });
    const trigger = chat.locator(".chat-title .ams-trigger");
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(listOf(page)).toBeVisible();
    // The button again closes the menu — on a phone too, where the sheet's mask stands over the button: a press on it closes the sheet.
    const at = await trigger.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; });
    if (width === 360) expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches("dialog.ams-sheet"), at)).toBe(true);
    await page.mouse.click(at.x, at.y);
    await expect(menuOf(page)).toHaveCount(0);
    await trigger.click();
    await expect(listOf(page)).toBeVisible();
    await expectMarks(page, "GPT-6 Sol", ["需余额", "思考"]);
    await expectMenuRowsFit(page);
    await shot(page, `header-switch-${width}`);
    await page.keyboard.press("Escape");
    await expect(menuOf(page)).toHaveCount(0);
  }
});

// Turning on EVERY reserved row of the table (test only: the table's own `shown` flipped here, in this process) must break nothing on a page's row
// (the provider page draws a model's marks under its name, `.model-marks-row`, wrapping as they need): the real ModelMarks markup, on the real
// stylesheet, in a row of 620 px and of 360 px.
test("every reserved mark turned on, on a page's row: each word stays inside its own one-line chip, no chip overlaps another, all of them stay inside the row", async ({ page }) => {
  // The component is loaded through vite (its own JSX transform, the project's config), in this process, and closed again.
  const vite = await createServer({ configFile: path.join(WEB_DIR, "vite.config.mjs"), root: WEB_DIR, appType: "custom", logLevel: "silent", server: { middlewareMode: true, hmr: false } });
  let markup;
  try {
    const { ABILITIES, ModelMarks } = await vite.ssrLoadModule("/src/ui/ModelMarks.jsx");
    for (const a of ABILITIES) a.shown = true;
    markup = renderToStaticMarkup(React.createElement(ModelMarks, { marks: ["paid", ...ABILITIES.map((a) => a.kind)], className: "model-marks-row" }));
  } finally {
    await vite.close();
  }
  await page.goto("/");
  // "620-wide-price": the price word set wider than the font would (what a font with wider CJK glyphs does, as on the CI machines).
  const WIDE_PRICE = '.model-mark[data-col="price"] { letter-spacing: 0.15em; }';
  for (const key of ["620", "360", "620-wide-price"]) {
    const width = Number(key.slice(0, 3));
    const stress = key === "620-wide-price" ? await page.addStyleTag({ content: WIDE_PRICE }) : null;
    await page.setViewportSize({ width: 1280, height: 800 });
    // (In place of the app, not of the whole body: the page's stylesheet stands there too.)
    await page.evaluate(({ w, marks }) => {
      document.getElementById("root").style.display = "none";
      document.getElementById("row")?.remove();
      document.body.insertAdjacentHTML("beforeend", `<div id="row" style="position:fixed;left:0;top:0;width:${w}px;padding:8px;box-sizing:border-box">${marks}</div>`);
    }, { w: width, marks: markup });
    await page.evaluate(defineMarkDrawn);
    const chips = await page.locator("#row .model-mark").evaluateAll((els) =>
      els.map((c) => {
        const r = c.getBoundingClientRect();
        const row = document.getElementById("row").getBoundingClientRect();
        return { text: c.textContent, drawnOk: window.boxInside(window.markDrawn(c), r) && Math.abs(r.height - 18) <= 0.5, inRow: r.left >= row.left - 0.5 && r.right <= row.right + 0.5, left: r.left, right: r.right, top: r.top };
      }),
    );
    expect(chips.length).toBe(10);
    for (const c of chips) {
      expect(c.drawnOk, `${key} ${c.text}: what the mark draws lies inside its one-line chip`).toBe(true);
      expect(c.inRow, `${key} ${c.text}: inside the row`).toBe(true);
    }
    // No chip overlaps its neighbour on the same line.
    for (const [a, b] of chips.slice(1).map((c, i) => [chips[i], c])) if (Math.abs(a.top - b.top) < 1) expect(a.right, `${a.text} before ${b.text}`).toBeLessThanOrEqual(b.left + 0.5);
    await shot(page, `all-marks-${key}`, { clip: await page.locator("#row").boundingBox() });
    await stress?.evaluate((el) => el.remove());
  }
});
