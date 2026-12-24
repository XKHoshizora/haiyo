// Fixes from the owner's iPhone round (shots 79 to 87): the pages that scroll inside the shell stay painted, the model
// sheet scrolls to its last row, the thinking-level choice of a provider's model. At 402×874, touch.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test, expect } from "./support/fixtures.mjs";
import { befriend, uniq } from "./support/accounts.mjs";
import { chatPane, goTo, listRow, openChat, openSettingsCard, sendFile } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { modelStub } from "./support/model-stub.mjs";
import { addApi, agentApi, groupApi } from "./support/tools.mjs";
import { WEB_DIR } from "./support/env.mjs";
import { png } from "./support/files.mjs";
import { engineOf, finger } from "./support/touch.mjs";

const BIG_PHONE = { viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 };
/** Phones: the owner's class (shot 86 measures as 430x932) and 402x874. These guard layout arithmetic, not what iOS paints. */
const PHONES = [["402x874", { width: 402, height: 874 }], ["430x932", { width: 430, height: 932 }]];

const SHOTS = process.env.WEBFIX_SHOTS ?? path.resolve(WEB_DIR, "..", "..", "..", "..", ".superpowers", "sdd", "2026-11-22-polish", "webfix-shots");
/** A screenshot for the report (only with E2E_SHOTS=1). */
async function shot(page, name) {
  if (process.env.E2E_SHOTS !== "1") return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled", caret: "hide" });
}

/**
 * Scrolls what lies under (x, y) by `dy` (positive: down), as a finger does: down, a run of small moves (the page takes them for a pan), up, nothing flung.
 * A test's finger scrolls nothing in WebKit (support/touch.mjs): there the box itself is scrolled, which draws the same rows anew.
 */
async function touchScroll(page, x, y, dy) {
  if (engineOf(page) === "webkit") {
    await page.evaluate(({ x, y, dy }) => {
      let box = document.elementFromPoint(x, y);
      while (box && !(box.scrollHeight > box.clientHeight && ["auto", "scroll"].includes(getComputedStyle(box).overflowY))) box = box.parentElement;
      box?.scrollBy(0, dy);
    }, { x, y, dy });
  } else {
    const steps = Math.max(4, Math.ceil(Math.abs(dy) / 25));
    await finger(page, { x, y }, { path: Array.from({ length: steps }, (_, i) => ({ x, y: y - (dy * (i + 1)) / steps })), stepMs: 8, holdMs: 120 });
  }
  await page.waitForTimeout(250);
}

/**
 * For each box (CSS px, in the viewport) how many dark pixels (text) its screenshot has: a label, a heading or a hint has some, a box the
 * browser left blank has none.
 */
async function inkIn(page, boxes) {
  const png = (await page.screenshot({ animations: "disabled", caret: "hide" })).toString("base64");
  const width = await page.evaluate(() => window.innerWidth);
  // Decoded on a blank page of its own (the site's pages forbid reading a data: address).
  const context = await page.context().browser().newContext();
  const reader = await context.newPage();
  try {
    return await reader.evaluate(
    async ({ png, boxes, width }) => {
      const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${png}`)).blob());
      const scale = bitmap.width / width;
      const canvas = document.createElement("canvas");
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      return boxes.map((b) => {
        const data = ctx.getImageData(Math.round(b.x * scale), Math.round(b.y * scale), Math.max(1, Math.round(b.width * scale)), Math.max(1, Math.round(b.height * scale))).data;
        // Text is far darker than what it stands on (a gradient or a field's white differs from its neighbour by a few levels only).
        let dark = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 3 * 150) dark += 1;
        return dark;
      });
    },
    { png, boxes, width },
    );
  } finally {
    await context.close();
  }
}

/**
 * The labels, headings and hints of the scroller that stand wholly inside its visible part now — above its sticky bottom bar, when it has
 * one (the Agent form's): a hint under the bar is not visible, and the bar's own text and buttons must not stand in for it. Nor is what a
 * closed fold holds (更多, 怎么算的), though Chromium gives it a box: `checkVisibility` says that it is not drawn.
 */
async function visibleBlocks(page, scroller) {
  return page.evaluate((selector) => {
    const root = document.querySelector(selector).getBoundingClientRect();
    const bar = document.querySelector(`${selector} .form-bar`)?.getBoundingClientRect();
    const bottom = Math.min(root.bottom, bar ? bar.top : root.bottom);
    return [...document.querySelectorAll(`${selector} .field-label, ${selector} h3, ${selector} .field-hint`)]
      .filter((el) => !el.closest(".form-bar") && el.checkVisibility())
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 40 && r.height > 8 && r.top >= root.top + 2 && r.bottom <= bottom - 2)
      .map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }));
  }, scroller);
}

/** Scrolls the form to each offset by touch and asserts that everything in its visible part, the upper half too, is drawn. */
async function scrollAndCheck(page, body, label) {
  const frame = await body.boundingBox();
  const max = await body.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(max).toBeGreaterThan(500); // long enough to scroll through
  for (const target of [180, 420, 700, 360, 120, Math.min(max, 1200)]) {
    const now = await body.evaluate((el) => el.scrollTop);
    await touchScroll(page, frame.x + frame.width / 2, frame.y + frame.height / 2, target - now);
    expect(Math.abs((await body.evaluate((el) => el.scrollTop)) - target), "the touch really scrolled the form").toBeLessThan(40);
    const blocks = await visibleBlocks(page, "form.page-body");
    expect(blocks.length).toBeGreaterThan(0);
    const ink = await inkIn(page, blocks);
    ink.forEach((amount, i) => expect(amount, `${label}: block at y=${Math.round(blocks[i].y)} after scrolling to ${target}`).toBeGreaterThan(8));
    await shot(page, `f2-${label}-scrolled-${target}`);
  }
}

for (const [size, viewport] of PHONES) {
  test(`F2 (layout guard, not iOS painting) ${size}: a long form scrolled by touch is drawn from its top edge to its bottom, create and edit page`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport } });
    const page = ann.page;
    await goTo(page, "Agent");
    await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
    await expect(page.getByRole("region", { name: "创建 Agent" })).toBeVisible();
    const body = page.locator("form.page-body");
    await expect(body).toBeVisible();
    // The phone form's setting cards start closed: all opened, so the form is as long as it can be.
    const createForm = page.getByRole("region", { name: "创建 Agent" });
    for (const title of ["回复方式", "群聊", "能力", "记忆"]) await openSettingsCard(createForm, title);
    // The block the owner's band covered: 主动参与群聊 on, with 话多话少 and the daily number under it.
    const proactive = page.getByRole("switch", { name: /主动参与群聊/ }).or(page.getByRole("checkbox", { name: /主动参与群聊/ }));
    // (Loud: a pass always means the block was there.)
    await expect(proactive.first(), "the e2e site offers 主动参与群聊").toBeVisible();
    await proactive.first().click();
    await expect(page.getByText("话多话少", { exact: true }).first()).toBeVisible();
    await shot(page, `f2-create-top-${size}`);
    await scrollAndCheck(page, body, `create-${size}`);

    // The check sees a blank: with the texts hidden most of the same boxes carry no ink.
    await body.evaluate((el) => (el.scrollTop = 0));
    const labels = await visibleBlocks(page, "form.page-body");
    await page.addStyleTag({ content: "form.page-body .field-label, form.page-body h3, form.page-body .field-hint { visibility: hidden !important; }" });
    const blank = await inkIn(page, labels);
    expect(blank.filter((amount) => amount < 3).length).toBeGreaterThan(blank.length / 2);
    await page.goto("/");

    const agent = await agentApi(ann, { name: "表单检" });
    await page.goto("/");
    await goTo(page, "Agent");
    await listRow(page, agent.name).click();
    await page.getByRole("button", { name: "编辑" }).click();
    await expect(page.getByRole("region", { name: "编辑 Agent" })).toBeVisible();
    for (const title of ["回复方式", "群聊", "能力", "记忆"]) await openSettingsCard(page.getByRole("region", { name: "编辑 Agent" }), title);
    await scrollAndCheck(page, page.locator("form.page-body"), `edit-${size}`);
  });
}

/** A provider of `count` models (named `<prefix>-01` ...) added through the API; resolves with its name. */
async function providerWithModels(person, count, prefix) {
  const name = `prov-${uniq(6)}`;
  const models = Array.from({ length: count }, (_, i) => ({ name: `${prefix}-${String(i + 1).padStart(2, "0")}` }));
  const res = await person.request.post("/api/providers", { data: { name, protocol: "openai_chat", baseUrl: modelStub.baseUrl, apiKey: `sk-e2e-${uniq(8)}-not-real`, models } });
  expect(res.status(), await res.text()).toBe(201);
  return name;
}

/** Settings > 记忆宫殿 and the memory model's sheet (the owner's selector's own sheet, at most 600 px wide), open on the tab `tab` (a provider's name) when given. */
async function openMemoryModelSheet(page, tab = null) {
  await goTo(page, "设置");
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  await page.getByLabel(/用哪个模型整理记忆/).first().click();
  const list = page.locator('.ams-popup[id$="-main"]').getByRole("listbox", { name: "模型" });
  await expect(list).toBeVisible();
  if (tab) await page.locator('.ams-popup[id$="-main"]').getByRole("tab", { name: tab }).click();
  return list;
}

/** The last row and the sheet in numbers: where the row ends against the list's visible part, the sheet and the screen. */
async function listState(page, lastName) {
  await page.waitForTimeout(350); // (the sheet's own fade-in is over)
  return page.evaluate((name) => {
    const pop = document.querySelector('.ams-popup[id$="-main"]');
    const list = pop.querySelector(".ams-list");
    const row = [...list.querySelectorAll("[role=option]")].find((el) => el.querySelector(".ams-name")?.textContent === name);
    const p = pop.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return { rowTop: r.top, rowBottom: r.bottom, listTop: l.top, listBottom: l.bottom, popTop: p.top, popBottom: p.bottom, screen: window.innerHeight, scrollable: list.scrollHeight > list.clientHeight + 1 };
  }, lastName);
}

const SHEET_SIZES = [["360x740", { width: 360, height: 740 }], ["402x874", { width: 402, height: 874 }], ["430x932", { width: 430, height: 932 }]];

for (const [size, viewport] of SHEET_SIZES) {
  test(`F3 ${size}: 6 own models, no keyboard: the last row is whole in the list, or the list scrolls to it; the sheet stays on screen`, async ({ people }) => {
    test.skip(!canControlService, "needs the local model stub");
    const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport } });
    const prefix = `modelx${uniq(3)}`;
    const provider = await providerWithModels(ann, 6, prefix);
    await ann.page.goto("/");
    await openMemoryModelSheet(ann.page, provider);
    await shot(ann.page, `f3-six-open-${size}`);
    const at = await listState(ann.page, `${prefix}-06`);
    const whole = at.rowTop >= at.listTop - 0.5 && at.rowBottom <= at.listBottom + 0.5;
    if (!whole) expect(at.scrollable, "cut at the edge: the list scrolls").toBe(true);
    expect(at.listBottom).toBeLessThanOrEqual(at.popBottom + 0.5);
    expect(at.popBottom).toBeLessThanOrEqual(at.screen + 0.5);
  });

  test(`F3 ${size}: 12 own models: the list scrolls, and the last row comes whole into view at its end, inside the sheet`, async ({ people }) => {
    test.skip(!canControlService, "needs the local model stub");
    const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport } });
    const prefix = `modelx${uniq(3)}`;
    const provider = await providerWithModels(ann, 12, prefix);
    await ann.page.goto("/");
    const list = await openMemoryModelSheet(ann.page, provider);
    const first = await listState(ann.page, `${prefix}-12`);
    expect(first.scrollable).toBe(true);
    await shot(ann.page, `f3-twelve-open-${size}`);
    const frame = await list.boundingBox();
    for (let i = 0; i < 8; i += 1) await touchScroll(ann.page, frame.x + frame.width / 2, frame.y + frame.height / 2, 400);
    const end = await listState(ann.page, `${prefix}-12`);
    expect(end.rowBottom, "the last row ends inside the list").toBeLessThanOrEqual(end.listBottom + 0.5);
    expect(end.rowTop).toBeGreaterThanOrEqual(end.listTop - 0.5);
    expect(end.popBottom).toBeLessThanOrEqual(end.screen + 0.5);
    await shot(ann.page, `f3-twelve-end-${size}`);
  });
}

test("F3 (layout arithmetic: the window is cut to 520 high, which is not an on-screen keyboard): the sheet stays on screen", async ({ people }) => {
  test.skip(!canControlService, "needs the local model stub");
  const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport: { width: 402, height: 520 } } });
  const prefix = `modelx${uniq(3)}`;
  const provider = await providerWithModels(ann, 12, prefix);
  await ann.page.goto("/");
  await openMemoryModelSheet(ann.page, provider);
  const at = await listState(ann.page, `${prefix}-12`);
  expect(at.popBottom).toBeLessThanOrEqual(at.screen + 0.5);
  expect(at.popTop).toBeGreaterThanOrEqual(-0.5);
});

/** Every box in the app that is scrolled, by where it is (class and path): the page's position as a person sees it. */
const scrollPositions = (page) =>
  page.evaluate(() =>
    [document.scrollingElement, ...document.querySelectorAll(".app *")]
      .filter((el) => el && el.scrollTop > 0)
      .map((el) => `${el.tagName}.${el.className}:${Math.round(el.scrollTop)}`),
  );

/** How many animation frames running a reading must stay the same to count as settled (a fling, a smooth scroll or a slide is over). */
const STILL_FRAMES = 6;

/**
 * `scrollPositions` once nothing scrolls any more: read at every animation frame until it has stayed the same for STILL_FRAMES frames
 * running (at most ~10 s; still moving then, it fails), so a gesture's after-effects are over whatever the machine's speed — never a fixed wait.
 */
const settledScrollPositions = (page) =>
  page.evaluate(async (still) => {
    const read = () =>
      [document.scrollingElement, ...document.querySelectorAll(".app *")]
        .filter((el) => el && el.scrollTop > 0)
        .map((el) => `${el.tagName}.${el.className}:${Math.round(el.scrollTop)}`);
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    let last = read();
    let same = 0;
    for (let i = 0; same < still && i < 600; i += 1) {
      await frame();
      const now = read();
      same = now.join("|") === last.join("|") ? same + 1 : 0;
      last = now;
    }
    // (A reading still moving at the cap is no settled one: said, never returned as if it were.)
    if (same < still) throw new Error(`the scroll positions never settled in 600 frames; last: ${last.join(" | ")}`);
    return last;
  }, STILL_FRAMES);

/** A locator's box once it has stopped moving (a sheet sliding in): the same for STILL_FRAMES animation frames running. */
const settledBox = (locator) =>
  locator.evaluate(async (el, still) => {
    const read = () => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    let last = read();
    let same = 0;
    for (let i = 0; same < still && i < 600; i += 1) {
      await frame();
      const now = read();
      same = Object.keys(now).every((k) => Math.abs(now[k] - last[k]) < 0.01) ? same + 1 : 0;
      last = now;
    }
    // (A box still moving at the cap is no settled one: said, never returned as if it were.)
    if (same < still) throw new Error(`the box never settled in 600 frames; last: ${JSON.stringify(last)}`);
    return last;
  }, STILL_FRAMES);

test("F3 (Chromium only, it cannot show how iOS hands a gesture on): with the model sheet open a drag on its search row and its rail does not move the page, a drag on its list scrolls the list only, and a tap on its mask closes it with the page as it was", async ({ people, browserName }) => {
  test.skip(browserName === "webkit", "a test's finger is only events in WebKit: the browser itself never takes the drag, so it cannot hand it on to the page");
  test.skip(!canControlService, "needs the local model stub");
  const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport: { width: 430, height: 560 } } });
  const prefix = `modelx${uniq(3)}`;
  await providerWithModels(ann, 4, prefix);
  await ann.page.goto("/");
  const page = ann.page;
  await goTo(page, "设置");
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  // The page under the sheet is scrolled a little first.
  const scrolled = await page.evaluate(() => {
    const box = [...document.querySelectorAll(".app *")].find((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 80);
    if (box) box.scrollTop = 60;
    return Boolean(box);
  });
  expect(scrolled, "something on the page behind scrolls").toBe(true);
  const before = await settledScrollPositions(page);
  expect(before.length).toBeGreaterThan(0);
  await page.getByLabel(/用哪个模型整理记忆/).first().click();
  const pop = page.locator('.ams-popup[id$="-main"]');
  const list = pop.getByRole("listbox", { name: "模型" });
  await expect(list).toBeVisible();
  // Where the parts are once the sheet has slid in (measured while it moves, a drag could start on the mask instead).
  await settledBox(pop);
  const search = await settledBox(pop.getByRole("combobox", { name: "搜索模型" }));
  const rail = await settledBox(pop.getByRole("tablist"));
  const lst = await settledBox(list);
  const spots = [
    [lst.x + lst.width / 2, lst.y + lst.height / 2, 300],
    [lst.x + lst.width / 2, lst.y + lst.height / 2, -300],
    [search.x + 40, search.y + search.height / 2, 300],
    [rail.x + rail.width - 20, rail.y + rail.height / 2, 300],
  ];
  // (The list's own scroll is not the page's.)
  const withoutList = (positions) => positions.filter((p) => !p.includes("ams-list"));
  // Each drag's after-effects are waited out by the positions themselves (`settledScrollPositions`), not by a time.
  for (const [x, y, dy] of spots) {
    await touchScroll(page, x, y, dy);
    expect(withoutList(await settledScrollPositions(page))).toEqual(withoutList(before));
  }
  // A drag on its mask moves nothing behind either; a tap there closes the sheet (last).
  await touchScroll(page, 200, 60, 300);
  expect(withoutList(await settledScrollPositions(page))).toEqual(withoutList(before));
  await page.touchscreen.tap(200, 60);
  await expect(list).toBeHidden();
  // (Once the sheet has gone: its slide-out keeps its list a moment.)
  await expect(page.locator(".ams-popup")).toHaveCount(0);
  expect(await settledScrollPositions(page)).toEqual(before);
});

test("F3 (desktop, mouse and wheel): with a dialog open a wheel over the backdrop and over the page beside it moves nothing behind, and opening it shifts nothing", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 1280, height: 420 } } });
  test.skip(!canControlService, "needs the local model stub");
  const prefix = `modelx${uniq(3)}`;
  const provider = await providerWithModels(ann, 12, prefix);
  const page = ann.page;
  await page.goto("/");
  await goTo(page, "设置");
  await page.getByText("模型供应商", { exact: true }).first().click();
  const row = page.getByRole("list", { name: "我的模型供应商" }).getByRole("listitem").filter({ hasText: provider });
  await row.getByRole("button", { name: "编辑" }).click();
  const edit = page.getByRole("region", { name: "编辑模型供应商" });
  await expect(edit).toBeVisible();
  const scrolled = await page.evaluate(() => {
    const box = [...document.querySelectorAll(".app *")].find((el) => ["auto", "scroll"].includes(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight + 40);
    if (box) box.scrollTop = 30;
    return Boolean(box);
  });
  expect(scrolled, "something on the page behind scrolls").toBe(true);
  const boxes = () => page.evaluate(() => [...document.querySelectorAll("#root .page-body, #root .side-body, #root .rows, #root .list-col, #root .main-col")].map((el) => Math.round(el.getBoundingClientRect().width * 10) / 10));
  const widths = await boxes();
  await edit.getByRole("button", { name: "同步模型" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  // (The click itself scrolled the form to its button: the positions to keep are those with the dialog open.)
  const before = await scrollPositions(page);
  expect(before.length).toBeGreaterThan(0);
  // Nothing shifted under the backdrop (no scrollbar gutter, no reflow).
  expect(await boxes()).toEqual(widths);
  const frame = await dialog.boundingBox();
  // A wheel over the backdrop, and over the page beside the narrow dialog.
  for (const [x, y] of [[20, 200], [Math.max(5, frame.x - 40), frame.y + 20], [frame.x + frame.width + 30, frame.y + 30]]) {
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(150);
  }
  expect(await scrollPositions(page)).toEqual(before);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  expect(await scrollPositions(page)).toEqual(before);
  expect(await boxes()).toEqual(widths);
});

for (const [size, viewport, options] of [["402x874", { width: 402, height: 874 }, BIG_PHONE], ["360x740", { width: 360, height: 740 }, BIG_PHONE], ["1280x800", { width: 1280, height: 800 }, {}]]) {
  test(`F6 ${size}: a direct chat header has no subtitle; a group's header counts people and Agents with icons on one line; nobody is labelled a person`, async ({ people }) => {
    const ann = await people.member("Ann", { contextOptions: { ...options, viewport } });
    const bo = await people.member("Bo");
    const cy = await people.member("Cy");
    await befriend(ann, bo);
    await befriend(ann, cy);
    const title = `群${uniq(4)}`;
    const group = await groupApi(ann, [bo, cy], title);
    const agent = await agentApi(ann, { name: "小机" });
    await addApi(ann, group.id, agent.id);
    const page = ann.page;
    await page.goto("/");
    // A direct chat: the title alone.
    await openChat(page, bo.displayName);
    const head = chatPane(page, bo.displayName).locator(".chat-head");
    await expect(head.locator(".chat-title p")).toHaveCount(0);
    await expect(page.locator("body")).not.toContainText("真人");
    await shot(page, `f6-direct-header-${size}`);
    // A group: 3 people and 1 Agent.
    await page.goto("/");
    await openChat(page, title);
    const counts = chatPane(page, title).locator(".chat-head .head-counts");
    await expect(counts.locator('[aria-label="3 人"]')).toBeVisible();
    await expect(counts.locator('[aria-label="1 个 Agent"]')).toBeVisible();
    await expect(counts.locator('[title="3 人"]')).toHaveCount(1);
    expect(await counts.locator("svg").count()).toBe(2);
    const oneLine = async () => counts.evaluate((el) => ({ h: el.getBoundingClientRect().height, fits: el.scrollWidth <= el.clientWidth + 1 && [...el.querySelectorAll(".head-count")].at(-1).getBoundingClientRect().right <= el.closest(".chat-title").getBoundingClientRect().right + 1, head: document.querySelector(".chat-head").scrollWidth <= document.querySelector(".chat-head").clientWidth + 1 }));
    expect((await oneLine()).h).toBeLessThanOrEqual(24);
    await shot(page, `f6-group-header-${size}`);
    // Three-digit numbers: still one line, the header not pushed.
    await counts.evaluate((el) => el.querySelectorAll("[aria-hidden=true]:not(svg):not(.head-counts-sep)").forEach((n) => (n.textContent = "888")));
    const wide = await oneLine();
    expect(wide.fits, "the last digit of the last count is drawn inside its room").toBe(true);
    expect(wide.h).toBeLessThanOrEqual(24);
    expect(wide.head).toBe(true);
    await shot(page, `f6-group-header-888-${size}`);
    // Both member views: the side panel (会话资料 > 群成员, where there is one) and the full page (群资料 > 群成员): nobody is labelled a person;
    // the Agent keeps its tag and its owner, the creator her tag.
    const pane = chatPane(page, title);
    const panelButton = pane.getByRole("button", { name: "会话资料" });
    if (await panelButton.count()) {
      await panelButton.first().click();
      await expect(page.locator(".side").getByRole("heading", { name: "群成员" })).toBeVisible();
      await expect(page.locator("body")).not.toContainText("真人");
      await expect(page.getByText("主人：").first()).toBeVisible();
      await shot(page, `f6-details-panel-${size}`);
      await page.getByRole("button", { name: "打开群资料" }).click();
    } else {
      await pane.getByRole("button", { name: "群资料" }).first().click();
    }
    const profile = page.getByRole("region", { name: "群资料" });
    await expect(profile.getByRole("heading", { name: "群成员" })).toBeVisible();
    await expect(profile.getByText("共 4 位成员")).toBeVisible();
    await expect(profile.getByText("创建者", { exact: true })).toBeVisible();
    await expect(profile.getByText("主人：")).toBeVisible();
    await expect(page.locator("body")).not.toContainText("真人");
    await shot(page, `f6-group-profile-${size}`);
  });
}

test("F3: a long plain choice (the memory language) is cut at its foot with the cue, at 360x740", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { ...BIG_PHONE, viewport: { width: 360, height: 740 } } });
  const page = ann.page;
  await page.goto("/");
  await goTo(page, "设置");
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  await page.locator(".field", { hasText: "记忆用的语言" }).locator(".select-trigger").first().click();
  const list = page.getByRole("listbox", { name: /语言/ });
  await expect(list).toBeVisible();
  await page.waitForTimeout(350);
  const scrollable = await list.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
  if (scrollable) await expect(list).toHaveAttribute("data-more", "true");
  await shot(page, "f3-select-long-360x740");
});

const touchActionOf = (page, selector) => page.locator(selector).first().evaluate((el) => getComputedStyle(el).touchAction);

test("F3 (402x874 touch): the only gesture a layer allows is scrolling its scroller (touch-action per part of the modal and the viewer), and the model sheet (the selector's own modal) opens without the keyboard", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: BIG_PHONE });
  const bo = await people.member("Bo");
  await befriend(ann, bo);
  const page = ann.page;
  await page.goto("/");
  // The viewer: the picture sent in a direct chat, opened.
  await openChat(page, bo.displayName);
  await sendFile(page, bo.displayName, { name: "图.png", mimeType: "image/png", buffer: png(40, 30) }, "选择图片或视频");
  await chatPane(page, bo.displayName).getByRole("button", { name: "图.png", exact: true }).click();
  await expect(page.locator(".viewer")).toBeVisible();
  expect(await touchActionOf(page, ".viewer")).toBe("none");
  expect(await touchActionOf(page, ".viewer-stage")).toBe("none");
  await page.keyboard.press("Escape");
  // A dialog: its backdrop, itself, head and foot take no gesture; its body takes the vertical pan.
  await page.goto("/");
  await page.getByRole("button", { name: /发起群聊|新建群聊|群聊/ }).first().click().catch(() => {});
  if (await page.locator(".modal").count()) {
    for (const selector of [".modal-backdrop", ".modal", ".modal-head", ".modal-foot"]) expect(await touchActionOf(page, selector), selector).toBe("none");
    expect(await touchActionOf(page, ".modal-body")).toBe("pan-y");
    await page.keyboard.press("Escape");
  }
  // The sheet: Settings > 记忆宫殿 > the memory model — the owner's selector's own (a modal dialog: the page behind inert, its scroll held by the
  // selector). Opened it does not raise the keyboard (its list takes the focus); a tap on the search field focuses it.
  await goTo(page, "设置");
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  await page.getByLabel(/用哪个模型整理记忆/).first().click();
  const pop = page.locator('.ams-popup[id$="-main"]');
  const list = pop.getByRole("listbox", { name: "模型" });
  await expect(list).toBeVisible();
  const search = pop.getByRole("combobox", { name: "搜索模型" });
  await expect(search).not.toBeFocused();
  expect(await page.evaluate(() => document.querySelector('.ams-popup[id$="-main"]').contains(document.activeElement)), "the focus is in the sheet").toBe(true);
  await expect(list).toBeFocused();
  expect(await page.evaluate(() => document.querySelector('.ams-popup[id$="-main"]').matches("dialog:modal"))).toBe(true);
  await search.click();
  await expect(search).toBeFocused();
});

test("F3 (desktop): the model picker focuses its list when it opens (the owner's selector: its search a Shift+Tab or a click away)", async ({ people }) => {
  const ann = await people.member("Ann", { contextOptions: { viewport: { width: 1280, height: 800 } } });
  const page = ann.page;
  await page.goto("/");
  await goTo(page, "设置");
  await page.getByRole("button", { name: /记忆宫殿/ }).click();
  await page.getByLabel(/用哪个模型整理记忆/).first().click();
  await expect(page.locator('.ams-popup[id$="-main"]').getByRole("listbox", { name: "模型" })).toBeFocused();
});
