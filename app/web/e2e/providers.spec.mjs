// A person's own model providers in a real browser. The provider that answers is the local model stub
// (support/model-stub.mjs) at http://127.0.0.1, an address the form itself refuses when it is typed (it asks for https, its own
// check before any request): the provider is added in the form at an https address, and the requests that
// detect its interfaces and add it go on with the stub's address in its place. The stub serves two interfaces, OpenAI Chat
// Completions and Anthropic Messages (design 2026-12-04 §4, §11): one address, 检测接口 finds both and ticks them.
// Everything else is done in the page — 同步模型 (which opens by itself for a provider added without models), 测试连接, an
// Agent choosing its model and answering with it. The form's own handling of a typed key is then shown on providers at an
// https address that is never called (their interface ticked by hand; the first save's detection is answered in the spec with
// nothing present): a key typed in reaches the service once per request and stays nowhere in the page or the browser's storage.
// Last, a provider of one interface as the migration left it (§1: its model pinned there), at the stub's own http address (the form
// checks an address only when it is typed). Ticking Chat leaves the Agent on Messages. Choosing Chat in 高级
// asks before moving the conversation (§6), and the next reply goes through Chat.
import { randomBytes } from "node:crypto";
import { test, expect } from "./support/fixtures.mjs";
import { uniq } from "./support/accounts.mjs";
import { chatPane, chooseModelUi, chooseOptionUi, createAgentUi, expectStored, goTo, openAgentDetail, openChat, openSettingsCard, sendText } from "./support/app.mjs";
import { canControlService } from "./support/control.mjs";
import { pinAsMigrated } from "./support/db.mjs";
import { STUB_MODELS, modelStub } from "./support/model-stub.mjs";
import { capture } from "./support/shots.mjs";
import { agentApi } from "./support/tools.mjs";

test.beforeEach(async () => {
  test.skip(!canControlService, "needs the local service and its model stub");
  await modelStub.reset();
});

/** A fake key, different every time (the stub takes any). */
const fakeKey = () => `sk-e2e-${randomBytes(12).toString("hex")}`;
/** An https address that is only stored, never called (the service checks an address when it calls it). */
const NEVER_CALLED = "https://api.example.test/v1";

/** Settings › 模型供应商. */
async function openProviders(page) {
  await goTo(page, "设置");
  await page.getByRole("button", { name: /模型供应商/ }).click();
  const section = page.getByRole("region", { name: "模型供应商" });
  await expect(section.getByRole("heading", { name: "模型供应商", exact: true })).toBeVisible();
  return section;
}

const providerRow = (section, name) => section.getByRole("list", { name: "我的模型供应商" }).getByRole("listitem").filter({ hasText: name });
const toast = (page, text) => page.getByRole("status").filter({ hasText: text });
const editForm = (page) => page.getByRole("region", { name: "编辑模型供应商" });

/** 各接口地址, opened. */
async function openInterfaces(form) {
  const toggle = form.getByRole("button", { name: /^各接口地址/ });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  return form.getByRole("list", { name: "各接口地址" });
}

/** An interface ticked by hand (at an address that is never called, nothing is detected). */
async function tickByHand(form, name = "OpenAI Chat Completions") {
  await (await openInterfaces(form)).getByRole("checkbox", { name, exact: true }).check();
}

/**
 * The first save detects once even with a tick made by hand (design §11). At the address that is never called, its answer is given
 * here, as the service gives it when that address answers every probe with a 404 (nothing present): the spec does not wait on a
 * name lookup of a host that does not exist.
 */
async function nothingDetectedAt(page) {
  const detected = ["openai_chat", "openai_responses", "anthropic", "gemini"].map((protocol) => ({ protocol, result: "not_detected", upstreamStatus: "404" }));
  await page.route("**/api/providers/detect", (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ detected }) }));
}

/**
 * At 375, 860 and 1280 px nothing of the page goes sideways, the document nor any scrolling part of it (the form scrolls in its own
 * box: what overflows there does not widen the document). The viewport is put back after.
 */
async function holdsWidths(page) {
  const before = page.viewportSize();
  for (const width of [375, 860, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const wide = await page.evaluate(() =>
      [document.documentElement, ...document.querySelectorAll(".page-body, .modal-body")].filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.className || el.tagName),
    );
    expect(wide, `nothing sideways at ${width} px`).toEqual([]);
  }
  await page.setViewportSize(before);
}

/** Everything of the page a key could be left in: the markup, every field's value, and both storages. */
const leftovers = (page) =>
  page.evaluate(() => {
    const values = [...document.querySelectorAll("input, textarea, select")].map((e) => e.value);
    const stored = (s) => Object.keys(s).map((k) => `${k}=${s.getItem(k)}`);
    return [document.documentElement.outerHTML, ...values, ...stored(localStorage), ...stored(sessionStorage)].join("\n");
  });

test("my own provider from one address: 检测接口 finds the stub's two interfaces and ticks them; added, 同步模型 opens with its model list; two found by search are saved with 完成; 测试连接 reaches it; an Agent on one answers through it; the key is nowhere in the page", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  const name = `我的演示供应商${uniq(4)}`;
  const key = fakeKey();
  // The requests that detect and add a provider go on with the stub's address for the https one typed (see the header).
  const atStub = async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const body = JSON.parse(route.request().postData() ?? "{}");
    await route.continue({ postData: JSON.stringify({ ...body, baseUrl: modelStub.baseUrl }) });
  };
  await page.route("**/api/providers", atStub);
  await page.route("**/api/providers/detect", atStub);

  const section = await openProviders(page);
  await section.getByRole("button", { name: "添加供应商" }).click();
  const add = page.getByRole("region", { name: "添加模型供应商" });
  await expect(add).toContainText("保存后从供应商的模型列表里挑选模型。");
  await expect(add.getByRole("button", { name: "添加模型" })).toHaveCount(0);
  await add.getByLabel("名称", { exact: true }).fill(name);
  await add.getByLabel("地址", { exact: true }).fill(NEVER_CALLED);
  await add.getByLabel("密钥", { exact: true }).fill(key);

  // One address, 检测接口: a word for every interface; the two the stub serves are ticked, each asked once with a model of its own
  // (by its maker: the stub's Claude on Messages). Even without a Google model, Gemini gets the listed chat model
  // in its URL, so its 404 is a failed check just like the one on Responses. Neither interface should be ticked.
  await add.getByRole("button", { name: "检测接口", exact: true }).click();
  await expect(add.locator(".detect-line")).toHaveText("OpenAI Chat Completions 检测通过 · OpenAI Responses 检测失败 · Anthropic Messages 检测通过 · Gemini API 检测失败");
  await expect(add.getByRole("button", { name: /^各接口地址/ })).toContainText("OpenAI Chat Completions、Anthropic Messages");
  expect((await modelStub.probes()).sort()).toEqual([
    ["/v1/chat/completions", "stub-chat"],
    ["/v1/messages", "claude-sonnet-5-5"],
    ["/v1/responses", "stub-chat"],
    ["/v1beta/models/stub-chat:generateContent", undefined],
  ]);
  const rows = await openInterfaces(add);
  await expect(rows.getByRole("checkbox", { name: "OpenAI Chat Completions", exact: true })).toBeChecked();
  await expect(rows.getByRole("checkbox", { name: "Anthropic Messages", exact: true })).toBeChecked();
  await expect(rows.getByRole("checkbox", { name: "OpenAI Responses", exact: true })).not.toBeChecked();
  await expect(rows.getByRole("checkbox", { name: "Gemini API", exact: true })).not.toBeChecked();
  await expect(rows.getByRole("listitem").filter({ hasText: "OpenAI Responses" })).toContainText("检测失败，可手动勾选");
  await holdsWidths(page);
  await capture(page, "settings-providers-detected");
  // Nothing was a model call of an Agent's: the probes take no scripted step and are not among the stub's calls.
  expect(await modelStub.calls()).toEqual([]);

  await add.getByRole("button", { name: "保存并选择模型", exact: true }).click();
  await expect(editForm(page).getByRole("status").filter({ hasText: "已添加。请选择要使用的模型。" })).toBeVisible();
  // Detected already for exactly what was typed: the save did not ask again.
  expect(await modelStub.probes()).toHaveLength(4);

  // Added without models: 同步模型 opens by itself with the provider's own list, asked for with the key.
  const sync = page.getByRole("dialog", { name: `${name} 的模型（${STUB_MODELS.length}）` });
  await expect(sync).toBeVisible();
  const chatRows = sync.getByRole("list", { name: "供应商的模型" }).getByRole("listitem");
  await expect(chatRows).toHaveCount(STUB_MODELS.length - 1);
  // What the catalogue knows shows its name; the stub's own models are marked 未收录; the embedding model is folded away.
  await expect(chatRows.filter({ hasText: "claude-sonnet-5-5" })).toContainText("Claude Sonnet 5.5");
  await expect(chatRows.filter({ hasText: "stub-chat" })).toContainText("未收录");
  await expect(sync.getByRole("button", { name: /可能不是对话模型/ })).toHaveAttribute("aria-expanded", "false");
  // Every model list (detection's, 同步模型's) was read at the stub's own address with the key typed, and no other.
  const listing = () => modelStub.state().then((s) => s.requests.filter((r) => r.method === "GET").map((r) => [r.path, r.authorization]));
  const listed = await listing();
  expect(listed.length).toBeGreaterThanOrEqual(2);
  for (const [path, authorization] of listed) {
    expect(path).toMatch(/\/models$/);
    expect(authorization).toContain(key);
  }

  await sync.getByRole("searchbox", { name: "搜索模型" }).fill("STUB");
  await expect(chatRows).toHaveCount(2);
  await sync.getByRole("button", { name: "添加：stub-chat" }).click();
  await sync.getByRole("button", { name: "添加：stub-vision" }).click();
  await expect(sync.getByRole("button", { name: "移除：stub-vision" })).toBeVisible();
  await expect(chatRows.filter({ hasText: "stub-chat" })).toContainText("已添加");
  await capture(page, "settings-providers-sync");
  await sync.getByRole("button", { name: "完成" }).click();
  await expect(sync).toBeHidden();
  await expect(toast(page, "已保存 2 个模型")).toBeVisible();
  const form = editForm(page);
  await expect(form.getByRole("list", { name: "模型列表" }).getByRole("listitem")).toHaveCount(2);
  await form.getByRole("button", { name: "返回" }).click();
  const row = providerRow(section, name);
  await expect(row).toContainText("2 个模型");
  await expect(row).toContainText(`密钥 …${key.slice(-4)}`);
  await expect(row).toContainText("OpenAI Chat Completions、Anthropic Messages · ");

  // 测试连接: one tiny real call to its first saved model, with the key (its model list is not asked for again).
  await row.getByRole("button", { name: "测试连接" }).click();
  await expect(row.getByRole("status")).toHaveText(/^用 stub-chat 发了一句话，用时 \d+\.\d 秒$/);
  const [probe] = await modelStub.waitForCalls(1);
  expect([probe.path, probe.authorization, probe.body.model]).toEqual(["/v1/chat/completions", `Bearer ${key}`, "stub-chat"]);
  expect(await listing()).toEqual(listed);

  // An Agent on one of the two answers through the provider, with that key.
  const agent = `自带模型${uniq(4)}`;
  await modelStub.reply("这是供应商模型的回答。");
  const chat = await createAgentUi(page, { name: agent, model: STUB_MODELS[0], persona: "你是一个用自己供应商的助手。" });
  await sendText(ann.page, agent, `你好 ${uniq(4)}`);
  await expectStored(chat, "这是供应商模型的回答。");
  const [, call] = await modelStub.waitForCalls(2);
  expect([call.path, call.authorization, call.body.model]).toEqual(["/v1/chat/completions", `Bearer ${key}`, STUB_MODELS[0]]);

  // The key never came back to the page: not in it, not in its storage, also after a reload.
  expect(await leftovers(ann.page)).not.toContain(key);
  await ann.page.reload();
  await openProviders(ann.page);
  expect(await leftovers(ann.page)).not.toContain(key);
});

test("keys typed into the form are sent once and kept nowhere; a save refused with a new key asks for it again; 保留原密钥 with nothing else changed says so", async ({ people }) => {
  const ann = await people.member("Ann");
  const tag = uniq(4);
  const main = `主力供应商${tag}`;
  const spare = `备用供应商${tag}`;
  const keys = [fakeKey(), fakeKey(), fakeKey()];
  await nothingDetectedAt(ann.page);
  const section = await openProviders(ann.page);

  // Two providers added in the form.
  for (const [i, name] of [main, spare].entries()) {
    await section.getByRole("button", { name: "添加供应商" }).click();
    const add = ann.page.getByRole("region", { name: "添加模型供应商" });
    await add.getByLabel("名称", { exact: true }).fill(name);
    await add.getByLabel("地址", { exact: true }).fill(NEVER_CALLED);
    await add.getByLabel("密钥", { exact: true }).fill(keys[i]);
    await tickByHand(add);
    await add.getByRole("button", { name: "保存并选择模型", exact: true }).click();
    const added = editForm(ann.page);
    await expect(added.getByRole("status").filter({ hasText: "已添加。请选择要使用的模型。" })).toBeVisible();
    // The address is never called, so the model list opened by itself fails: close it and add the model by hand.
    const listing = ann.page.getByRole("dialog");
    await expect(listing).toBeVisible();
    await listing.getByRole("button", { name: "关闭" }).click();
    await expect(listing).toBeHidden();
    await expect(added.getByLabel("密钥", { exact: true })).toHaveValue("");
    await expect(added).toContainText("还没有模型。Agent 需要至少一个模型才能使用这个供应商。");
    await added.getByLabel("模型名称", { exact: true }).fill("demo-model");
    await added.getByRole("button", { name: "添加模型" }).click();
    if (i === 0) await capture(ann.page, "settings-providers-form");
    await added.getByRole("button", { name: "保存", exact: true }).click();
    await expect(toast(ann.page, "供应商已保存")).toBeVisible();
    await expect(providerRow(section, name)).toContainText(`密钥 …${keys[i].slice(-4)}`);
  }
  await capture(ann.page, "settings-providers-list");

  // The other provider's name and a new key: refused (name_taken), the key field emptied.
  await providerRow(section, main).getByRole("button", { name: "编辑" }).click();
  const form = editForm(ann.page);
  const nameBox = form.getByLabel("名称", { exact: true });
  const keyBox = form.getByLabel("密钥", { exact: true });
  await nameBox.fill(spare);
  await keyBox.fill(keys[2]);
  await form.getByRole("button", { name: "保存", exact: true }).click();
  await expect(form.getByText("你已经有一个同名的供应商了，请换个名称。")).toBeVisible();
  await expect(keyBox).toHaveValue("");
  // Under the key field: one sentence, the error (no hint beside it).
  const keyField = form.locator(".field").filter({ has: ann.page.getByLabel("密钥", { exact: true }) });
  await expect(keyField.locator(".field-msg, .field-hint")).toHaveCount(1);
  await expect(keyField.locator(".field-msg")).toHaveText("上次填写的密钥没有保存，请重新填写；如果不想更换，点“保留原密钥”。");
  await capture(ann.page, "settings-providers-refused-key");

  // The name back as it was, the saved key kept: nothing to send, and it says so.
  await nameBox.fill(main);
  await form.getByRole("button", { name: "保留原密钥" }).click();
  await form.getByRole("button", { name: "保存", exact: true }).click();
  await expect(toast(ann.page, "没有改动，原来的密钥保持不变")).toBeVisible();
  await expect(providerRow(section, main)).toContainText(`密钥 …${keys[0].slice(-4)}`);

  for (const key of keys) expect(await leftovers(ann.page)).not.toContain(key);
  await ann.page.reload();
  await openProviders(ann.page);
  for (const key of keys) expect(await leftovers(ann.page)).not.toContain(key);
});

/** Where this run's pictures of the 高级 section go (`WEBNAV_SHOTS`: a folder outside the repository); none without it. */
const LEVEL_SHOTS = process.env.WEBNAV_SHOTS?.trim() || null;

test("the Agent form offers the levels left ticked by hand or the current catalogue levels on automatic", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  const name = `档位供应商${uniq(4)}`;
  await nothingDetectedAt(page);
  const section = await openProviders(page);
  await section.getByRole("button", { name: "添加供应商" }).click();
  const add = page.getByRole("region", { name: "添加模型供应商" });
  await add.getByLabel("名称", { exact: true }).fill(name);
  await add.getByLabel("地址", { exact: true }).fill(NEVER_CALLED);
  await add.getByLabel("密钥", { exact: true }).fill(fakeKey());
  await tickByHand(add);
  await add.getByRole("button", { name: "保存并选择模型", exact: true }).click();
  const form = editForm(page);
  // (The address is never called: the model list that opens by itself fails; the models are added by hand.)
  const listing = page.getByRole("dialog");
  await expect(listing).toBeVisible();
  await listing.getByRole("button", { name: "关闭" }).click();
  await expect(listing).toBeHidden();
  for (const model of ["house-think", "gpt-5.1"]) {
    await form.getByLabel("模型名称", { exact: true }).fill(model);
    await form.getByRole("button", { name: "添加模型" }).click();
  }
  const rowOf = (model) => form.getByRole("list", { name: "模型列表" }).getByRole("listitem").filter({ hasText: model });
  const thinks = (model) => rowOf(model).getByRole("combobox", { name: "支持思考" });
  /** The row at 360 and at 1280: nothing sideways, and a picture of each when asked for. */
  const shoot = async (model, label) => {
    const before = page.viewportSize();
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await rowOf(model).scrollIntoViewIfNeeded();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      const box = await rowOf(model).locator(".model-panel").boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      if (LEVEL_SHOTS) await rowOf(model).screenshot({ path: `${LEVEL_SHOTS}/levels-${label}-${width}.png` });
    }
    await page.setViewportSize(before);
  };

  // The name is still in the form: what "automatic" resolves to is not known before the first save, so the levels stay
  // automatic and cannot be edited from a guess.
  await rowOf("house-think").getByRole("button", { name: "高级设置：house-think" }).click();
  const levels = rowOf("house-think").getByRole("group", { name: "思考档位：house-think" });
  await expect(thinks("house-think")).toHaveValue("");
  await thinks("house-think").selectOption("true");
  await expect(levels).toContainText("自动（保存后显示）");
  await expect(levels.getByRole("checkbox")).toHaveCount(0);
  await rowOf("gpt-5.1").getByRole("button", { name: "高级设置：gpt-5.1" }).click();
  await expect(thinks("gpt-5.1")).toHaveValue("");
  await form.getByRole("button", { name: "保存", exact: true }).click();
  await expect(toast(page, "供应商已保存")).toBeVisible();

  // Saved: an explicit yes on a model the catalogue does not know offers the fallback list of this interface.
  await providerRow(section, name).getByRole("button", { name: "编辑" }).click();
  await rowOf("house-think").getByRole("button", { name: "高级设置：house-think" }).click();
  // Off is offered until this model refuses it (learned from a real reply, never guessed from a list).
  await expect(levels).toContainText("自动选择，当前为不思考、低、中、高、很高。");
  await expect(levels.getByRole("checkbox")).toHaveCount(6);
  for (const label of ["不思考", "低", "中", "高", "很高"]) await expect(levels.getByRole("checkbox", { name: label, exact: true })).toBeChecked();
  await expect(levels.getByRole("checkbox", { name: "最高", exact: true })).not.toBeChecked();
  // Each box's label is a 44 px target, at 360 too.
  await page.setViewportSize({ width: 360, height: 800 });
  for (const label of await levels.locator(".level-boxes label").all()) {
    const box = await label.boundingBox();
    expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await shoot("house-think", "unknown-all");
  await levels.getByRole("checkbox", { name: "很高", exact: true }).uncheck();
  await expect(rowOf("house-think")).toContainText("思考档位：不思考、低、中、高");
  await shoot("house-think", "unknown-three");
  await form.getByRole("button", { name: "保存", exact: true }).click();
  await expect(toast(page, "供应商已保存")).toBeVisible();

  // Saving the two rows together must not give the second one any of the first one's choices.
  await providerRow(section, name).getByRole("button", { name: "编辑" }).click();
  await rowOf("house-think").getByRole("button", { name: "高级设置：house-think" }).click();
  for (const [label, on] of [["低", true], ["中", true], ["高", true], ["很高", false], ["最高", false]]) {
    expect(await levels.getByRole("checkbox", { name: label, exact: true }).isChecked()).toBe(on);
  }
  await rowOf("gpt-5.1").getByRole("button", { name: "高级设置：gpt-5.1" }).click();
  const known = rowOf("gpt-5.1").getByRole("group", { name: "思考档位：gpt-5.1" });
  await expect(thinks("gpt-5.1").locator("option:checked")).toHaveText("自动（支持）");
  await expect(known).toContainText("自动选择，当前为不思考、低、中、高。");
  const higher = known.getByRole("checkbox", { name: "很高", exact: true });
  await higher.check();
  await known.getByRole("button", { name: "恢复自动" }).click();
  await expect(higher).not.toBeChecked();
  await shoot("gpt-5.1", "known");
  await form.getByRole("button", { name: "返回" }).click();

  // A saved subset and the automatic list happen to agree today. The picker must honour both.
  await goTo(page, "Agent");
  await page.getByRole("button", { name: "创建 Agent", exact: true }).click();
  const agentForm = page.getByRole("region", { name: "创建 Agent" });
  const offered = async () => {
    // (思考程度 is in 回复方式, closed on a phone; nothing to open at this size.)
    await openSettingsCard(agentForm, "回复方式");
    await agentForm.getByLabel("思考程度", { exact: true }).click();
    const list = page.getByRole("listbox", { name: "思考程度", exact: true });
    const texts = await list.getByRole("option").allTextContents();
    await page.keyboard.press("Escape");
    await expect(list).toBeHidden();
    return texts.map((t) => t.trim());
  };
  await chooseModelUi(page, agentForm, "house-think");
  expect(await offered()).toEqual(["不思考", "低", "中", "高"]);
  await chooseModelUi(page, agentForm, "gpt-5.1");
  expect(await offered()).toEqual(["不思考", "低", "中", "高"]);
  // And the top it offers is one the save takes (fix round 4, F4: the write accepts exactly what the picker offers): picked,
  // saved, and still 高 when its form is opened again.
  const agentName = `档位${uniq(4)}`;
  await agentForm.getByLabel("名称", { exact: true }).fill(agentName);
  await chooseOptionUi(page, agentForm, "思考程度", "高");
  await agentForm.getByRole("button", { name: "创建 Agent", exact: true }).click();
  await expect(chatPane(page, agentName)).toBeVisible();
  const detail = await openAgentDetail(page, agentName);
  await detail.getByRole("button", { name: "编辑" }).click();
  const agentEdit = page.getByRole("region", { name: "编辑 Agent" });
  await openSettingsCard(agentEdit, "回复方式");
  await expect(agentEdit.getByLabel("思考程度", { exact: true })).toContainText("高");
});

test("a provider of one interface with a GPT model sent there, as the migration left it: ticking Chat keeps Messages and choosing Chat in 高级 asks before moving the next reply", async ({ people }) => {
  const ann = await people.member("Ann");
  const page = ann.page;
  const tag = uniq(4);
  const name = `迁移供应商${tag}`;
  const model = "gpt-4o-e2e";
  // As the migration leaves a provider of before (design §1, §3): its one interface, Anthropic Messages, and a GPT model pinned
  // there by the migration (`interfaceBy: "migration"`), a pin whose route is kept when a second interface is ticked.
  const res = await ann.request.post("/api/providers", { data: { name, protocol: "anthropic", baseUrl: modelStub.baseUrl, apiKey: fakeKey(), models: [{ name: model }] } });
  expect(res.status(), await res.text()).toBe(201);
  const provider = await res.json();
  expect(await pinAsMigrated(provider.id, "anthropic")).toBe(1);
  const agentName = `迁移${tag}`;
  await agentApi(ann, { name: agentName, model: { source: "provider", providerId: provider.id, model } });
  // The form checks an address when it is typed: the stub's stored http address, left as it is, is shown as stored and not checked,
  // and ticking an interface sends only `interfaces` (nothing in the browser is rewritten).
  const stubOrigin = new URL(modelStub.baseUrl).origin;
  await page.reload();

  // Before: the reply goes through Messages.
  await modelStub.reply("从原来的接口回答。");
  const chat = await openChat(page, agentName);
  await sendText(page, agentName, `你好 ${uniq(4)}`);
  await expectStored(chat, "从原来的接口回答。");
  const [before] = await modelStub.waitForCalls(1);
  expect([before.path, before.body.model]).toEqual(["/v1/messages", model]);

  // Every save of the form, as sent.
  const patches = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH" && request.url().endsWith(`/api/providers/${provider.id}`)) patches.push(request.postDataJSON());
  });
  const section = await openProviders(page);
  await providerRow(section, name).getByRole("button", { name: "编辑" }).click();
  const form = editForm(page);
  const modelRow = form.getByRole("list", { name: "模型列表" }).getByRole("listitem").filter({ hasText: model });
  await expect(modelRow.locator(".model-route")).toHaveText("Anthropic Messages（原来的接口）");
  await expect(form.getByLabel("地址", { exact: true })).toHaveValue(stubOrigin);
  await tickByHand(form);
  await holdsWidths(page);
  await form.getByRole("button", { name: "保存", exact: true }).click();

  await expect(toast(page, "供应商已保存")).toBeVisible();
  await expect(providerRow(section, name)).toContainText("OpenAI Chat Completions、Anthropic Messages · ");
  expect(patches).toEqual([{ interfaces: ["openai_chat", "anthropic"] }]);
  await providerRow(section, name).getByRole("button", { name: "编辑" }).click();
  await expect(modelRow.locator(".model-route")).toHaveText("Anthropic Messages（原来的接口）");
  await modelRow.getByRole("button", { name: `高级设置：${model}` }).click();
  await modelRow.getByLabel("接口", { exact: true }).selectOption("openai_chat");
  await form.getByRole("button", { name: "保存", exact: true }).click();

  // Only the explicit change moves a conversation. Show both full URLs before the second save.
  const question = page.getByRole("dialog", { name: "确认保存" });
  await expect(question).toContainText(`${agentName}（${model}）：Anthropic Messages · `);
  await expect(question).toContainText(`${stubOrigin}/v1/messages → OpenAI Chat Completions · ${stubOrigin}/v1/chat/completions（未验证）`);
  await expect(question).toContainText("确定保存吗？");
  await holdsWidths(page);
  await capture(page, "settings-providers-route-change");
  expect(patches).toHaveLength(2);
  expect(patches[1].models[0].interface).toBe("openai_chat");
  await question.getByRole("button", { name: "保存", exact: true }).click();
  await expect(question).toBeHidden();
  await expect(toast(page, "供应商已保存")).toBeVisible();
  expect(patches[2]).toEqual({ ...patches[1], confirm: [expect.objectContaining({
    model,
    from: expect.objectContaining({ protocol: "anthropic", url: `${stubOrigin}/v1/messages` }),
    to: { protocol: "openai_chat", url: `${stubOrigin}/v1/chat/completions`, state: "unverified" },
  })] });
  await expect(providerRow(section, name)).toContainText("OpenAI Chat Completions、Anthropic Messages · ");

  // After: the GPT model goes through Chat by explicit choice, the Agent unchanged.
  await modelStub.reply("从新的接口回答。");
  await openChat(page, agentName);
  await sendText(page, agentName, `再说一句 ${uniq(4)}`);
  await expectStored(chatPane(page, agentName), "从新的接口回答。");
  const [, after] = await modelStub.waitForCalls(2);
  expect([after.path, after.body.model]).toEqual(["/v1/chat/completions", model]);
});
