// @vitest-environment jsdom
// The model picker of the Agent form — the owner's model selector (src/vendor/hoshizora-design/ai-model-selector.mjs, the real one,
// through src/pages/ModelSelect.jsx): the site's models (免费 / 需余额) and each of my providers' models, one tab of its rail a group, a
// search over all of them, the marks in words under a model's name, what it says when there is nothing to choose, the privacy notice
// beside it, how it loads, how it is used with the keyboard, where it opens, and its sheet on a phone.
import React from "react";
import { seesImages } from "../src/pages/AgentChatBits.jsx";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, P1, PRINCIPALS, SITE_MODELS, agentConv, agentOf, agentPrincipal, apiError, deferred, providerOf, syncOf, usageOf } from "./fixtures.js";
import { agentLevel, effectiveLevel, modelChoices, modelLab } from "../src/pages/ModelPicker.jsx";
import { BRAND_PATHS, GENERIC_MARK } from "../src/ui/brandPaths.js";
import claudeLogo from "../src/assets/model-brands/claude-color.svg";
import metaLogo from "../src/assets/model-brands/meta-color.svg";
import nvidiaLogo from "../src/assets/model-brands/nvidia-color.svg";
import openrouterLogo from "../src/assets/model-brands/openrouter-color.svg";
import { publicProvider } from "../src/data/model.js";
import { click, flush, inMain, installBrowser, mainText, openApp } from "./harness.jsx";
import { optionsOf } from "./select-helpers.js";
import { activeRow, checkedRow, pickerList, pickerPanel, pickerRow, pickerRows, pickerSearch, pickerTabs, pickerTabsShown, rowMarks, rowName, rowNote, rowText, shownTab, showTab, typeInPicker } from "./model-select-helpers.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const inList = () => within(document.querySelector(".list-col"));
const NO_SITE = { siteModels: [], providerDefaults: MODELS.providerDefaults };

/** The create form, with what `GET /api/models`, `GET /api/providers` and `GET /api/usage` answer. */
async function openForm({ models = MODELS, providers = [providerOf()], usage = usageOf(), agents = [], api = {}, edit = false } = {}) {
  const calls = {
    getModels: vi.fn(async () => models),
    listProviders: vi.fn(async () => ({ providers })),
    getUsage: vi.fn(async () => usage),
    listAgents: vi.fn(() => new Promise(() => {})),
    ...api,
  };
  const principals = [...PRINCIPALS, ...agents.map((a) => agentPrincipal(a.id, a.handle, a.name))];
  const app = await openApp({
    sync: () => syncOf(agents.map((a) => agentConv(a.conversationId, a.id)), [], principals),
    api: calls,
    handlers: { agents: () => ({ agents }), models: () => models },
  });
  fireEvent.click(rail(/^Agent/));
  await flush();
  if (edit) {
    await click(inList().getByText(agents[0].name, { selector: ".row-name" }));
    await click(inMain().getByRole("button", { name: /编辑/ }));
  } else {
    await click(inList().getByRole("button", { name: "创建 Agent" }));
  }
  return { ...app, api: calls };
}

/** The picker's button: what the field's label 模型 is for. */
const modelBox = () => document.getElementById(inMain().getByText("模型", { selector: "label" }).htmlFor);
const listbox = () => pickerList();
const search = () => pickerSearch();
const openPicker = async () => {
  if (!pickerPanel()) await click(modelBox());
};
const nameOf = rowName;
/** What each tab lists, [tab, [row name, (a row that cannot be chosen)]] — or, while searching, [[null, the matches]]. */
const groups = () => pickerTabsShown(rowText);
/** A row by its name, on whichever tab holds it. */
const rowOf = (name) => pickerRow(name);
/** The marks of a row, in order (each one's word: 免费, 看图, …). */
const marksOf = (name) => rowMarks(rowOf(name));
const chooseModel = async (name) => {
  await openPicker();
  await click(rowOf(name));
};
const typeSearch = async (text) => {
  typeInPicker(text);
  await flush();
};
const key = async (target, k) => {
  fireEvent.keyDown(target, { key: k });
  await flush();
};
/** In every tab: no row is checked (what is checked is the current choice). */
const noneChecked = () => pickerTabs().every((tab) => {
  showTab(tab.getAttribute("aria-label"));
  return checkedRow() === null;
});
const createButton = () => inMain().getByRole("button", { name: /^创建 Agent$|^创建中…$/ });
const reasonText = () => document.querySelector(".main-col .form-actions .reason")?.textContent ?? null;
const PRIVACY = "你和这个 Agent 的对话内容，包括发给 Agent 的图片、录音和文件，会发送给所选模型的服务商。";
const SITE = "Haiyo 提供";
const OWN = "我的 OpenAI";

describe("the model picker", () => {
  it("names both processors including the backup before a failure", async () => {
    await openForm({ models: { ...MODELS, siteModels: [{ ...SITE_MODELS[0], vendor: "甲公司", standInVendor: "乙公司", trains: true }] } });
    await openPicker();
    expect(rowNote(rowOf("小模型"))).toBe("由 甲公司 处理，出故障时由 乙公司 处理，内容可能用于训练");
  });

  it("shows the replacement in the editor even with no new model on the shelf", async () => {
    const old = { ...SITE_MODELS[0], label: "原模型", vendor: "乙公司", replacedBy: "新模型" };
    const agent = agentOf(AG1, { model: { source: "site", id: old.id } });
    await openForm({ models: { ...MODELS, siteModels: [], offShelfModels: [old] }, agents: [agent], edit: true });
    expect(inMain().getByText("原来的 原模型 已换成 新模型")).toBeTruthy();
  });

  it("names the relay and lab under the site model and finds the model by the relay", async () => {
    await openForm({ models: { ...MODELS, siteModels: [{ ...SITE_MODELS[0], vendor: "relay.co.uk、OpenAI" }] } });
    await openPicker();
    expect(rowNote(rowOf("小模型"))).toBe("由 relay.co.uk、OpenAI 处理");
    await typeSearch("relay.co.uk");
    expect(pickerRows().map(nameOf)).toEqual(["小模型"]);
  });

  it("says beside the company that a model's maker may train on what is said", async () => {
    await openForm({ models: { ...MODELS, siteModels: [{ ...SITE_MODELS[0], vendor: "DeepSeek（深度求索）", trains: true }] } });
    await openPicker();
    expect(rowNote(rowOf("小模型"))).toBe("由 DeepSeek（深度求索） 处理，内容可能用于训练");
  });

  it("says it under the chosen model too: a new person has one chosen for them and never opens the menu", async () => {
    const trains = { ...SITE_MODELS[0], vendor: "DeepSeek（深度求索）", trains: true };
    await openForm({ models: { ...MODELS, siteModels: [trains, SITE_MODELS[1]] } });
    expect(modelBox().textContent).toBe("小模型");
    expect(pickerPanel()).toBeNull();
    const line = () => modelBox().closest(".field").querySelector(".field-hint")?.textContent ?? null;
    expect(line()).toBe("由 DeepSeek（深度求索） 处理，内容可能用于训练");
    // It is the chosen one's: another model, another line.
    await chooseModel("大模型");
    expect(modelBox().closest(".field").textContent).not.toContain("内容可能用于训练");
  });

  it("says nothing of who processes it where the service gives no name, but still that the words may train a model", async () => {
    const { vendor: _vendor, ...nameless } = SITE_MODELS[0];
    await openForm({ models: { ...MODELS, siteModels: [nameless] } });
    await openPicker();
    expect(rowNote(rowOf("小模型")) ?? "").toBe("");
    cleanup();
    await openForm({ models: { ...MODELS, siteModels: [{ ...nameless, standInVendor: "乙公司", trains: true }] } });
    await openPicker();
    expect(rowNote(rowOf("小模型"))).toBe("内容可能用于训练");
  });

  it("shows 不花点数 first in the picker and on the Agent form after selection", async () => {
    const local = { ...MODELS.siteModels[0], id: "local", tier: "none", label: "本地模型" };
    await openForm({ models: { ...MODELS, siteModels: [...MODELS.siteModels, local] } });
    await openPicker();
    expect(groups()[0][1]).toEqual(["本地模型", "小模型", "大模型"]);
    expect(marksOf("本地模型")[0]).toBe("不花点数");
    await chooseModel("本地模型");
    expect(modelBox().textContent).toContain("不花点数");
  });

  it("lists Haiyo 提供 (each 免费 or 需余额) and each of my providers (a tab each); a model too small to use cannot be chosen", async () => {
    await openForm();
    expect(modelBox().textContent).toBe("小模型");
    await openPicker();
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual([SITE, OWN]);
    expect(groups()).toEqual([
      [SITE, ["小模型", "大模型"]],
      [OWN, ["gpt-x", "plain", "(tiny)"]],
    ]);
    expect(marksOf("小模型")).toEqual(["免费", "工具"]);
    expect(marksOf("大模型")).toEqual(["需余额", "看图", "思考", "工具"]);
    expect(rowNote(rowOf("小模型"))).toBe("");
    expect(rowNote(rowOf("tiny"))).toBe("上下文太小");
    expect(rowOf("tiny").getAttribute("aria-disabled")).toBe("true");
  });

  it("the tab shown on opening is the current choice's; a tab shows its own group's rows only (the others are not in the page)", async () => {
    await openForm();
    await openPicker();
    // Nothing chosen: the first tab.
    expect(shownTab()).toBe(SITE);
    expect(pickerRows().map(nameOf)).toEqual(["小模型", "大模型"]);
    showTab(OWN);
    expect(shownTab()).toBe(OWN);
    expect(pickerRows().map(nameOf)).toEqual(["gpt-x", "plain", "tiny"]);
    expect(listbox().textContent).not.toContain("小模型");
    await click(rowOf("plain"));
    await click(modelBox());
    expect(shownTab()).toBe(OWN);
    expect(checkedRow()).toBe(rowOf("plain"));
  });

  it("re-reads the models, my providers and my usage when the form opens", async () => {
    const { api } = await openForm();
    expect(api.getModels).toHaveBeenCalledTimes(1);
    expect(api.listProviders).toHaveBeenCalledTimes(1);
    expect(api.getUsage).toHaveBeenCalledTimes(1);
  });

  it("a paid model can be chosen with no balance, and says that it needs balance", async () => {
    await openForm({ usage: usageOf({ balance: "0" }) });
    await chooseModel("大模型");
    expect(modelBox().textContent).toBe("大模型");
    expect(listbox()).toBeNull();
    expect(mainText()).toContain("需要余额：这个模型按用量从余额扣点，你现在的余额是 0 点，余额用完后不会再回复；最后一次回复可能把余额扣成负数。");
    fireEvent.change(inMain().getByLabelText("名称"), { target: { value: "MyBot" } });
    expect(createButton().disabled).toBe(false);
  });

  it("with a balance, a paid model says what it is charged from; a free model says nothing of it", async () => {
    await openForm({ usage: usageOf({ balance: "1234.500" }) });
    await chooseModel("大模型");
    expect(mainText()).toContain("这个模型按用量从余额扣点，你现在的余额是 1,234.5 点。");
    expect(mainText()).not.toContain("需要余额：");
    await chooseModel("小模型");
    expect(mainText()).not.toContain("从余额扣点");
  });

  it("no site model configured: its tab reads 尚未开放", async () => {
    await openForm({ models: NO_SITE });
    await openPicker();
    expect(groups()[0]).toEqual([SITE, "尚未开放"]);
    await click(rowOf("gpt-x"));
    expect(modelBox().textContent).toBe("gpt-x");
  });

  it("every row carries its own brand's logo — a colour one its picture, a single-colour one its silhouette (filled in the text's colour), none a chip; Haiyo 提供's source the app's own picture; the brand of a choice is read from a site model's id or label, a provider model's name", async () => {
    await openForm({ models: { ...MODELS, siteModels: [...SITE_MODELS, { id: "claude-site", label: "Claude Mini", tier: "free", vision: false, pdf: false, reasoning: [], contextTokens: 32000, tools: false }] } });
    await openPicker();
    const markOf = (row) => row.querySelector(".ams-mark svg.ams-icon path")?.getAttribute("d");
    expect(markOf(rowOf("gpt-x"))).toBe(BRAND_PATHS.openai);
    expect(rowOf("Claude Mini").querySelector(".ams-mark img.ams-icon").getAttribute("src")).toBe(claudeLogo);
    // 小模型 has no brand: a chip, in the place of a logo, so the names line up.
    expect(markOf(rowOf("小模型"))).toBe(GENERIC_MARK);
    // My OpenAI's source: the brand its name says (我的 aside); Haiyo 提供's: the app's own picture.
    const tab = (name) => pickerTabs().find((t) => t.getAttribute("aria-label") === name);
    expect(tab(OWN).querySelector("path").getAttribute("d")).toBe(BRAND_PATHS.openai);
    expect(tab(SITE).querySelector("img.ams-icon").getAttribute("src")).toMatch(/assets\/agent-family-mark-v2\.png$/);
    const state = { siteModels: [{ id: "site-1", label: "Claude Mini" }, { id: "free-1", label: "小模型" }] };
    expect(modelLab(state, { source: "site", id: "gpt-4o" })).toBe("openai");
    expect(modelLab(state, { source: "site", id: "site-1" })).toBe("claude");
    expect(modelLab(state, { source: "site", id: "free-1" })).toBeNull();
    expect(modelLab(state, { source: "provider", providerId: "p", model: "gemini-2" })).toBe("gemini");
    expect(modelLab(state, { source: "provider", providerId: "p", model: "house-blend" })).toBeNull();
  });

  it("a provider's tab: the brand its name says, a leading 我的 aside (also with no model of that brand); else the first character after it — named by the whole provider name either way", async () => {
    const providers = [
      providerOf(P1, { name: "我的 OpenAI", models: [{ name: "house-blend", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }] }),
      providerOf("00000000-0000-4000-8000-0000000000e2", { name: "我的中转站", models: [{ name: "house-blend-2", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }] }),
      providerOf("00000000-0000-4000-8000-0000000000e3", { name: "我的：小站", models: [{ name: "house-blend-3", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }] }),
    ];
    await openForm({ providers });
    await openPicker();
    const tab = (name) => pickerTabs().find((t) => t.getAttribute("aria-label") === name);
    expect(tab("我的 OpenAI").querySelector("path").getAttribute("d")).toBe(BRAND_PATHS.openai);
    expect(tab("我的中转站").querySelector(".ams-icon")).toBeNull();
    expect(tab("我的中转站").textContent).toBe("中");
    expect(tab("我的中转站").getAttribute("title")).toBe("我的中转站");
    expect(tab("我的：小站").textContent).toBe("小");
    // Still so after a tab is shown (the selector draws its rows again, never its rail).
    showTab("我的中转站");
    expect(tab("我的中转站").textContent).toBe("中");
  });

  it("no provider: that tab says so; a provider without models says it has none", async () => {
    await openForm({ providers: [] });
    await openPicker();
    expect(groups()[1]).toEqual(["我的供应商", "还没有添加供应商"]);
    cleanup();
    await openForm({ providers: [providerOf(P1, { name: "空的", models: [] })] });
    await openPicker();
    expect(groups()[1]).toEqual(["空的", "没有可选的模型"]);
  });

  it("nothing to choose at all (providers without models included): a notice leading to Settings › 模型供应商", async () => {
    await openForm({ models: NO_SITE, providers: [providerOf(P1, { models: [] })] });
    expect(inMain().queryByText("模型", { selector: "label" })).toBeNull();
    expect(mainText()).toContain("还没有可用的模型");
    expect(inMain().getByRole("button", { name: "添加模型供应商" })).toBeTruthy();
    expect(mainText()).toContain(PRIVACY);
  });

  it("the privacy notice stands beside the picker", async () => {
    await openForm();
    const field = modelBox().closest(".field");
    expect(field.parentElement.textContent).toContain(PRIVACY);
  });

  it("every notice in the form sits inside form.page-body, whose notices stop at the fields' width (same token)", async () => {
    await openForm();
    const form = modelBox().closest("form");
    expect(form.classList.contains("page-body")).toBe(true);
    const privacy = [...form.querySelectorAll(".notice")].find((n) => n.textContent.includes(PRIVACY));
    expect(privacy).toBeTruthy();
    for (const n of form.querySelectorAll(".notice")) expect(n.closest("form.page-body")).toBe(form);
    const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(css).toMatch(/form.page-body .notice\s*\{[^}]*max-width:\s*var\(--field-w\)/);
    expect(css).toMatch(/\.field\s*\{[^}]*max-width:\s*var\(--field-w\)/);
  });

  it("the model rows and the opened 高级 panel stop at the fields' width (the same token); on a phone the open panel takes the row's full width", () => {
    const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(css).toMatch(/form\.page-body \.member-rows\s*\{[^}]*max-width:\s*var\(--field-w\)/);
    expect(css).toMatch(/\.model-panel\s*\{[^}]*max-width:\s*var\(--field-w\)/);
    const phone = css.slice(css.indexOf("@media (max-width: 480px)"));
    expect(phone).toMatch(/li:has\(\.model-panel\)\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(phone).toMatch(/li:has\(\.model-panel\) > \.member-body\s*\{[^}]*flex:\s*1 1 100%/);
    expect(css).toMatch(/\.model-panel \.checks label span\s*\{[^}]*min-width:\s*0/);
  });

  it("while it loads it says so (not that nothing is available), and creating waits", async () => {
    const pending = deferred();
    await openForm({ api: { listProviders: vi.fn(() => pending.promise) } });
    expect(mainText()).toContain("正在读取可用的模型…");
    expect(mainText()).not.toContain("还没有可用的模型");
    expect(reasonText()).toBe("正在读取可用的模型…");
    pending.resolve({ providers: [providerOf()] });
    await flush();
    expect(modelBox()).toBeTruthy();
  });

  it("my providers failing to load says so, keeps the site models, and can be tried again", async () => {
    const listProviders = vi.fn(async () => {
      throw apiError(503, "busy");
    });
    await openForm({ api: { listProviders } });
    expect(mainText()).toContain("没能读取你的模型供应商，请重试。");
    await openPicker();
    expect(groups()[0][1]).toEqual(["小模型", "大模型"]);
    expect(groups()[1]).toEqual(["我的供应商", "暂时读取不到"]);
    await key(search(), "Escape");
    expect(listbox()).toBeNull();
    listProviders.mockImplementation(async () => ({ providers: [providerOf()] }));
    await click(inMain().getByRole("button", { name: "重试" }));
    expect(listProviders).toHaveBeenCalledTimes(2);
    expect(mainText()).not.toContain("没能读取你的模型供应商");
    await openPicker();
    expect(groups()[1][0]).toBe(OWN);
  });

  it("editing an Agent whose model is no longer offered: it is not listed, the button names it; saving other fields leaves it alone", async () => {
    const agent = agentOf(AG1, { model: { source: "site", id: "gone" }, reasoning: "none" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    await openForm({ agents: [agent], api: { patchAgent }, edit: true });
    expect(modelBox().textContent).toBe("gone（当前，已不可用）");
    await openPicker();
    expect(groups()).toEqual([
      [SITE, ["小模型", "大模型"]],
      [OWN, ["gpt-x", "plain", "(tiny)"]],
    ]);
    expect(noneChecked()).toBe(true);
    await key(search(), "Escape");
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新的" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { intro: "新的" });
  });

  it("editing an Agent whose site model was taken off the shelf: not listed, the button says it is kept (never 已不可用), its own levels and 帮我起草 — the draft names the Agent; it is never sent back as a new choice", async () => {
    const shelved = { id: "deep-1", label: "深度", tier: "paid", vision: true, pdf: false, reasoning: ["low", "high"], contextTokens: 128000, tools: true };
    const agent = agentOf(AG1, { model: { source: "site", id: "deep-1" }, reasoning: "high", name: "小深" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    const draftPersona = vi.fn(async () => ({ persona: "你是小深。" }));
    await openForm({ models: { ...MODELS, offShelfModels: [shelved] }, agents: [agent], api: { patchAgent, draftPersona }, edit: true });
    expect(modelBox().textContent).toBe("深度（当前，已下架，可继续用）");
    await openPicker();
    // Not among the choices.
    expect(groups()[0]).toEqual([SITE, ["小模型", "大模型"]]);
    expect(noneChecked()).toBe(true);
    await key(search(), "Escape");
    // Its own levels: 思考程度 offers what it lists, the saved one shown.
    expect(optionsOf(inMain().getByLabelText("思考程度")).map(([, text]) => text)).toEqual(["低", "高"]);
    // 帮我起草 on it, naming the Agent whose form asks.
    const draft = inMain().getByRole("button", { name: "帮我起草" });
    expect(draft.disabled).toBe(false);
    fireEvent.change(inMain().getByLabelText("人设"), { target: { value: "" } });
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    expect(draftPersona).toHaveBeenCalledWith({ name: "小深", model: { source: "site", id: "deep-1" }, agentId: AG1 });
    // Saving: the model is not sent as a new choice.
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { persona: "你是小深。" });
  });
});

describe("opening, closing and the keyboard", () => {
  it("the button says it opens a dialog; opening focuses its list (the search is a Shift+Tab or a tap away), Esc closes it and gives the focus back", async () => {
    await openForm();
    expect(modelBox().tagName).toBe("BUTTON");
    expect(modelBox().getAttribute("aria-haspopup")).toBe("dialog");
    expect(modelBox().getAttribute("aria-expanded")).toBe("false");
    await click(modelBox());
    expect(modelBox().getAttribute("aria-expanded")).toBe("true");
    expect(modelBox().getAttribute("aria-controls")).toBe(pickerPanel().id);
    expect(pickerPanel().getAttribute("role")).toBe("dialog");
    expect(document.activeElement).toBe(listbox());
    expect(search().getAttribute("aria-label")).toBe("搜索模型");
    expect(search().getAttribute("placeholder")).toBe("搜索模型");
    expect(search().getAttribute("aria-controls")).toBe(listbox().id);
    expect(listbox().getAttribute("aria-label")).toBe("模型");
    await key(listbox(), "Escape");
    expect(listbox()).toBeNull();
    expect(modelBox().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(modelBox());
  });

  it("the field's label names the button, which says the model chosen; the form's need is said to assistive technology", async () => {
    await openForm();
    const label = inMain().getByText("模型", { selector: "label" });
    expect(modelBox().getAttribute("aria-labelledby")).toBe(`${label.id} ${modelBox().id}`);
    expect(modelBox().getAttribute("aria-required")).toBe("true");
    await chooseModel("gpt-x");
    expect(modelBox().textContent).toBe("gpt-x");
    expect(modelBox().getAttribute("title")).toBe("gpt-x");
  });

  it("a click outside closes it without choosing; clicking the button again closes it too", async () => {
    await openForm();
    await click(modelBox());
    fireEvent.pointerDown(inMain().getByLabelText("名称"));
    await flush();
    expect(listbox()).toBeNull();
    expect(modelBox().textContent).toBe("小模型");
    await click(modelBox());
    fireEvent.pointerDown(search());
    await flush();
    expect(listbox()).not.toBeNull();
    await click(modelBox());
    expect(listbox()).toBeNull();
  });

  it("the focus leaving it (Tab out of it) closes it, the focus going on where it went", async () => {
    await openForm();
    await click(modelBox());
    const next = inMain().getByLabelText("名称");
    act(() => next.focus());
    await flush();
    expect(listbox()).toBeNull();
    expect(document.activeElement).toBe(next);
  });

  it("↓ on the closed button opens it; ↑/↓ go round the rows that can be chosen of the tab shown (skipping one that cannot); ← to the rail, ↓ to the next tab, → back to its rows; Enter chooses", async () => {
    await openForm();
    modelBox().focus();
    await key(modelBox(), "ArrowDown");
    expect(listbox()).not.toBeNull();
    expect(document.activeElement).toBe(listbox());
    expect(nameOf(activeRow())).toBe("小模型");
    expect(listbox().getAttribute("aria-activedescendant")).toBe(activeRow().id);
    await key(listbox(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("大模型");
    // Round from the last to the first.
    await key(listbox(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("小模型");
    // ←: the rail, on the tab shown; ↓ shows the next tab; → back to the list, on its first row.
    await key(listbox(), "ArrowLeft");
    expect(document.activeElement.getAttribute("aria-label")).toBe(SITE);
    expect(pickerTabs()[0].closest('[role="tablist"]').getAttribute("aria-orientation")).toBe("vertical");
    await key(document.activeElement, "ArrowDown");
    expect(document.activeElement.getAttribute("aria-label")).toBe(OWN);
    expect(shownTab()).toBe(OWN);
    await key(document.activeElement, "ArrowRight");
    expect(document.activeElement).toBe(listbox());
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(listbox(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("plain");
    // tiny cannot be chosen: ↓ goes round to gpt-x.
    await key(listbox(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(listbox(), "ArrowUp");
    expect(nameOf(activeRow())).toBe("plain");
    await key(listbox(), "Enter");
    expect(listbox()).toBeNull();
    expect(modelBox().textContent).toBe("plain");
    expect(document.activeElement).toBe(modelBox());
    // Opened again: on the current choice's tab, checked, where the keyboard starts.
    await click(modelBox());
    expect(shownTab()).toBe(OWN);
    expect(checkedRow()).toBe(rowOf("plain"));
    expect(nameOf(activeRow())).toBe("plain");
    expect(rowOf("小模型").getAttribute("aria-checked")).toBe("false");
  });

  it("a letter typed on the closed button opens nothing (the selector opens on ↓ / ↑, Enter, Space or a click)", async () => {
    await openForm();
    await key(modelBox(), "x");
    expect(listbox()).toBeNull();
  });

  it("a key of an input method's composition never reaches it: the Esc that cancels a candidate (Safari's keyCode 229 too) leaves it open; the person's Esc closes it", async () => {
    await openForm();
    await click(modelBox());
    fireEvent.keyDown(search(), { key: "Escape", isComposing: true, keyCode: 229 });
    fireEvent.keyDown(search(), { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(search(), { key: "Enter", keyCode: 229 });
    await flush();
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("小模型");
    await key(search(), "Escape");
    expect(listbox()).toBeNull();
  });

  it("a row that cannot be chosen says why under its name and cannot be chosen", async () => {
    await openForm();
    await openPicker();
    const tiny = rowOf("tiny");
    expect(tiny.getAttribute("aria-disabled")).toBe("true");
    expect(rowNote(tiny)).toBe("上下文太小");
    await click(tiny);
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("小模型");
  });
});

describe("where the list opens (the selector's own placement)", () => {
  /** The button `fromTop` px down the (768 px) window; 42 px high. */
  const placeButton = (fromTop) =>
    vi.spyOn(modelBox(), "getBoundingClientRect").mockImplementation(() => ({ top: fromTop, bottom: fromTop + 42, left: 20, right: 520, width: 500, height: 42, x: 20, y: fromTop }));

  it("under its button where there is room, and the page is never scrolled for it", async () => {
    await openForm();
    const scroller = modelBox().closest(".page-body");
    placeButton(120);
    await click(modelBox());
    expect(pickerPanel().style.top).toBe(`${120 + 42 + 6}px`);
    expect(scroller.scrollTop).toBe(0);
  });

  it("over its button when there is not enough room under it and more above", async () => {
    await openForm();
    placeButton(600);
    await click(modelBox());
    expect(parseFloat(pickerPanel().style.top)).toBeLessThan(600);
  });
});

describe("searching", () => {
  it("keeps the second model's marks when a search by id hides the first model with the same label", async () => {
    const siteModels = [
      { ...SITE_MODELS[0], label: "同名模型", audioIn: true },
      { ...SITE_MODELS[1], label: "同名模型", audioIn: false },
    ];
    await openForm({ models: { ...MODELS, siteModels } });
    await openPicker();
    const first = ["免费", "工具", "听语音"];
    const second = ["需余额", "看图", "思考", "工具"];
    expect(pickerRows().map(rowMarks)).toEqual([first, second]);
    await typeSearch("paid-1");
    expect(pickerRows().map(rowMarks)).toEqual([second]);
    expect(activeRow().title.includes("听语音")).toBe(false);
    expect(pickerPanel().querySelector('.model-legend [data-kind="audioIn"]')).toBeNull();
    await typeSearch("");
    expect(pickerRows().map(rowMarks)).toEqual([first, second]);
  });

  it("keeps each provider's marks when both tabs and both rows have the same names", async () => {
    const model = { name: "shared", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: false };
    const providers = [
      providerOf(P1, { name: OWN, models: [{ ...model, audioIn: true }] }),
      providerOf("00000000-0000-4000-8000-0000000000e2", { name: OWN, models: [{ ...model, vision: true }] }),
    ];
    await openForm({ providers });
    await openPicker();
    const tabs = pickerTabs().filter((t) => t.getAttribute("aria-label") === OWN);
    await click(tabs[1]);
    expect(pickerRows().map(rowMarks)).toEqual([["看图"]]);
    await click(tabs[0]);
    expect(pickerRows().map(rowMarks)).toEqual([["听语音"]]);
  });

  it("finds the letters typed in order in a model's name, its id or its provider's name, in any case; the menu looks as when browsing, filtered: the rail keeps the sources with a match, the list the matches of the one shown", async () => {
    await openForm();
    await openPicker();
    await typeSearch("GPT");
    expect(groups()).toEqual([[OWN, ["gpt-x"]]]);
    // The site's tab, which has none, is hidden; the source with one is shown in its place.
    expect(shownTab()).toBe(OWN);
    await typeSearch("paid-1");
    expect(groups()).toEqual([[SITE, ["大模型"]]]);
    await typeSearch("openai");
    expect(groups()).toEqual([[OWN, ["gpt-x", "plain", "(tiny)"]]]);
    await typeSearch("pl 我的");
    expect(groups()).toEqual([[OWN, ["plain"]]]);
    // Abbreviations too (the letters in order).
    await typeSearch("gx");
    expect(groups()).toEqual([[OWN, ["gpt-x"]]]);
    await typeSearch("");
    expect(groups().map(([tab]) => tab)).toEqual([SITE, OWN]);
  });

  it("a search matching in two sources: both tabs kept, each showing its own matches (another tab pressed shows its own), no source words on the rows; cleared, every tab is back and the one shown before", async () => {
    const providers = [providerOf(P1, { models: [{ name: "big-x", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }, { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 }] })];
    await openForm({ models: { ...MODELS, siteModels: [...SITE_MODELS, { id: "big-site", label: "big-one", tier: "free", vision: false, pdf: false, reasoning: [], contextTokens: 32000, tools: false }] }, providers });
    await openPicker();
    showTab(OWN);
    await typeSearch("big");
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual([SITE, OWN]);
    // The one shown has a match: it stays shown, its matches only.
    expect(shownTab()).toBe(OWN);
    expect(pickerRows().map(nameOf)).toEqual(["big-x"]);
    showTab(SITE);
    expect(pickerRows().map(nameOf)).toEqual(["big-one"]);
    expect(pickerList().textContent).not.toMatch(/Haiyo|我的/);
    // The gear stays.
    expect(within(pickerPanel()).getByRole("button", { name: "管理供应商" })).toBeTruthy();
    await typeSearch("");
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual([SITE, OWN]);
    expect(shownTab()).toBe(OWN);
    expect(pickerRows().map(nameOf)).toEqual(["big-x", "plain"]);
  });

  it("while searching the keyboard goes over the rows shown only (the other sources' matches, hidden, are passed over), and Enter takes the one it is on", async () => {
    const providers = [providerOf(P1, { models: [{ name: "big-x", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }, { name: "big-y", vision: false, pdf: false, reasoning: false, contextTokens: 64000 }] })];
    await openForm({ models: { ...MODELS, siteModels: [...SITE_MODELS, { id: "big-site", label: "big-one", tier: "free", vision: false, pdf: false, reasoning: [], contextTokens: 32000, tools: false }] }, providers });
    await openPicker();
    showTab(OWN);
    await typeSearch("big");
    expect(nameOf(activeRow())).toBe("big-x");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("big-y");
    expect(search().getAttribute("aria-activedescendant")).toBe(activeRow().id);
    // Round, never onto big-one (Haiyo 提供's, hidden here).
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("big-x");
    await key(search(), "ArrowUp");
    expect(nameOf(activeRow())).toBe("big-y");
    await key(search(), "Enter");
    expect(modelBox().textContent).toBe("big-y");
  });

  it("while searching, ↑ / ↓ on a tab go over the tabs with a match only", async () => {
    const plainModel = (name) => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 64000 });
    const providers = [
      providerOf(P1, { name: "甲站", models: [plainModel("big-x")] }),
      providerOf("00000000-0000-4000-8000-0000000000e2", { name: "乙站", models: [plainModel("small")] }),
      providerOf("00000000-0000-4000-8000-0000000000e3", { name: "丙站", models: [plainModel("big-z")] }),
    ];
    await openForm({ models: NO_SITE, providers });
    await openPicker();
    await typeSearch("big");
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual(["甲站", "丙站"]);
    const tab = (name) => pickerTabs().find((t) => t.getAttribute("aria-label") === name);
    tab("甲站").focus();
    await key(tab("甲站"), "ArrowDown");
    expect(shownTab()).toBe("丙站");
    expect(document.activeElement).toBe(tab("丙站"));
    expect(pickerRows().map(nameOf)).toEqual(["big-z"]);
    await key(tab("丙站"), "ArrowDown");
    expect(shownTab()).toBe("甲站");
  });

  it("nothing matches: 没有匹配的模型, and Enter chooses nothing", async () => {
    await openForm();
    await openPicker();
    await typeSearch("zzz");
    expect(pickerRows()).toEqual([]);
    expect(within(listbox()).getByRole("status").textContent).toBe("没有匹配的模型");
    // No source has one: the rail holds none of them (its gear stays).
    expect(pickerTabs()).toEqual([]);
    expect(within(pickerPanel()).getByRole("button", { name: "管理供应商" })).toBeTruthy();
    await key(search(), "Enter");
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("小模型");
  });

  it("the keyboard starts on the first row found, and Enter takes it", async () => {
    await openForm();
    await openPicker();
    await typeSearch("plain");
    expect(nameOf(activeRow())).toBe("plain");
    await key(search(), "Enter");
    expect(modelBox().textContent).toBe("plain");
  });
});

describe("the marks under a model's name", () => {
  it("免费 / 需余额 for a site model, then 看图, 思考 and 工具 only as the model's own fields say true; nothing else", async () => {
    const models = {
      ...MODELS,
      siteModels: [...SITE_MODELS, { id: "quiet-1", label: "安静模型", tier: "free", vision: true, pdf: true, reasoning: [], contextTokens: 32000, tools: false }],
    };
    const providers = [
      providerOf(P1, {
        models: [
          { name: "gpt-x", vision: true, pdf: true, reasoning: true, contextTokens: 64000, tools: true },
          { name: "no-tools", vision: false, pdf: false, reasoning: true, contextTokens: 64000, tools: false },
          { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 },
        ],
      }),
    ];
    await openForm({ models, providers });
    await openPicker();
    expect(marksOf("小模型")).toEqual(["免费", "工具"]);
    expect(marksOf("大模型")).toEqual(["需余额", "看图", "思考", "工具"]);
    expect(marksOf("安静模型")).toEqual(["免费", "看图"]);
    expect(marksOf("gpt-x")).toEqual(["看图", "思考", "工具"]);
    expect(marksOf("no-tools")).toEqual(["思考"]);
    // A provider model that says nothing of tools (not known yet) shows none: a mark states a known fact.
    expect(marksOf("plain")).toEqual([]);
    for (const tab of pickerTabs().map((t) => t.getAttribute("aria-label"))) {
      showTab(tab);
      expect(listbox().textContent).not.toMatch(/联网/);
    }
    // Each kind of mark has its own column, so the marks line up from row to row (a provider's rows give no room to a price).
    const grid = (name) => rowOf(name).querySelector(".model-marks");
    expect(grid("小模型").dataset.columns).toBe("4");
    expect(grid("小模型").querySelector('[data-col="tools"]').style.gridColumn).toBe("4");
    expect(grid("plain").dataset.columns).toBe("3");
    expect(grid("plain").childElementCount).toBe(0);
  });

  it("the marks are the icons of ModelMarks, after the name (and the level pill), before the radio mark; their legend under the list says the abilities of the rows shown", async () => {
    await openForm();
    await openPicker();
    const row = rowOf("大模型");
    const order = [".ams-text", ".model-marks", ".ams-dot"].map((sel) => [...row.children].indexOf(row.querySelector(`:scope > ${sel}`)));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order.every((at) => at >= 0)).toBe(true);
    // An ability is its icon, named by its word (read with the row); the money its word.
    const vision = row.querySelector('.model-mark[aria-label="看图"]');
    expect(vision.getAttribute("role")).toBe("img");
    expect(vision.querySelector("svg")).not.toBeNull();
    expect(row.querySelector(".model-mark-paid").textContent).toBe("需余额");
    const legend = () => pickerPanel().querySelector(":scope > .model-legend");
    expect(legend().textContent).toBe("看图思考工具");
    showTab(OWN);
    // gpt-x thinks; plain and tiny say nothing of anything.
    expect(legend().textContent).toBe("思考");
  });

  it("a provider's model never says a price", async () => {
    await openForm({ models: NO_SITE });
    await openPicker();
    expect(marksOf("gpt-x")).toEqual(["思考"]);
    expect(marksOf("plain")).toEqual([]);
  });
});

// ───────── one provider, several interfaces (docs/design/2026-12-04-provider-endpoints.md §3, §9)
describe("one provider, several interfaces", () => {
  const ENDPOINTS = [
    { protocol: "openai_chat", baseUrl: "https://relay.example.com/v1", override: false },
    { protocol: "anthropic", baseUrl: "https://relay.example.com/v1", override: false },
  ];
  /** A provider as the service lists it once it has several interfaces: no `protocol` of its own, each model with the interface it is called through (`via`) or why it cannot be. */
  const relay = (models, endpoints = ENDPOINTS) => {
    const { protocol: _one, ...rest } = providerOf(P1, { name: "我的中转站", baseUrl: "https://relay.example.com", endpoints, models });
    return rest;
  };
  const reasoning = (name, fields = {}) => ({ name, vision: false, pdf: false, reasoning: true, contextTokens: 64000, reasoningLevels: ["low", "high", "max"], ...fields });
  const levelsOf = (provider, name) => {
    const { providers } = modelChoices({ siteModels: [], providerDefaults: MODELS.providerDefaults, providers: { [P1]: publicProvider(provider) } });
    return providers[0].models.find((m) => m.name === name).levels;
  };
  const levelOptions = () => optionsOf(inMain().getByLabelText("思考程度")).map(([, text]) => text);

  it("the same catalogue list always offers off: nothing an upstream's error said takes it away", () => {
    const model = (name, fields) => reasoning(name, { via: "openai_responses", reasoningLevels: undefined, reportedLevels: ["low", "high"], ...fields });
    const provider = relay([model("a", { offRefused: true }), model("b")]);
    expect(levelsOf(provider, "a")).toEqual(["none", "low", "high"]);
    expect(levelsOf(provider, "b")).toEqual(["none", "low", "high"]);
  });

  it("a model nothing stops thinking, by the catalogue's word, offers no 不思考: a level of 不思考 shows as its lowest", () => {
    const provider = relay([reasoning("grok-4.7", { via: "openai_chat", reasoningLevels: undefined, reportedLevels: ["low", "medium", "high", "xhigh"], alwaysThinks: true }), reasoning("own", { via: "openai_chat", reasoningLevels: ["none", "medium"], alwaysThinks: true })]);
    expect(levelsOf(provider, "grok-4.7")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(levelsOf(provider, "own")).toEqual(["medium"]);
    expect([effectiveLevel(levelsOf(provider, "grok-4.7"), "none"), effectiveLevel(levelsOf(provider, "grok-4.7"), "high")]).toEqual(["low", "high"]);
  });
  const OFF = "供应商说明这个模型要通过 OpenAI Responses 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。";
  const CHANGED = "接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。";
  const RELAY = "我的中转站";

  it("the composer reads the same automatic vision mark and respects an explicit no", () => {
    const automaticAbilities = { vision: true, pdf: false, reasoning: false };
    const provider = relay([{ name: "auto", automaticAbilities }, { name: "off", automaticAbilities, vision: false }]);
    const state = { providers: { [P1]: publicProvider(provider) } };
    const sees = (model) => seesImages(state, { source: "provider", providerId: P1, model });
    expect([sees("auto"), sees("off"), sees("gone")]).toEqual([true, false, null]);
  });

  it("the marks and sendable levels follow automatic answers until an owner chooses otherwise", () => {
    const automatic = {
      via: "openai_chat", automaticAbilities: { vision: true, pdf: true, reasoning: true },
      reportedLevels: ["low", "high"], reportedTools: true,
    };
    const provider = relay([
      { name: "follows", ...automatic },
      { name: "off", ...automatic, vision: false, reasoning: false, learnedTools: false },
      { name: "custom", ...automatic, vision: false, reasoningLevels: ["max"], via: "gemini" },
    ]);
    const { providers } = modelChoices({ siteModels: [], providerDefaults: MODELS.providerDefaults, providers: { [P1]: publicProvider(provider) } });
    expect(providers[0].models.map(({ marks, levels }) => [marks, levels])).toEqual([
      [["vision", "reasoning", "tools"], ["none", "low", "high"]],
      [[], ["none"]],
      [["reasoning", "tools"], ["none", "xhigh"]],
    ]);
  });

  it("levels: what the interface the model is called through (via) can send — a listed 最高 on Chat Completions and Anthropic Messages, 很高 for it on Gemini; a model listing none, every level (on Chat Completions but 最高)", async () => {
    const provider = relay([
      reasoning("gpt-x", { via: "openai_chat", basis: "declared" }),
      reasoning("claude-sonnet-5-5", { via: "anthropic", basis: "family" }),
      reasoning("gemini-x", { via: "gemini", basis: "declared" }),
      reasoning("gpt-unlisted", { via: "openai_chat", basis: "declared", reasoningLevels: undefined }),
      reasoning("claude-unlisted", { via: "anthropic", basis: "family", reasoningLevels: undefined }),
      { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, via: "openai_chat", basis: "default" },
    ]);
    expect(levelsOf(provider, "gpt-x")).toEqual(["none", "low", "high", "max"]);
    expect(levelsOf(provider, "claude-sonnet-5-5")).toEqual(["none", "low", "high", "max"]);
    expect(levelsOf(provider, "gemini-x")).toEqual(["none", "low", "high", "xhigh"]);
    expect(levelsOf(provider, "gpt-unlisted")).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(levelsOf(provider, "claude-unlisted")).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(levelsOf(provider, "plain")).toEqual(["none"]);
    await openForm({ providers: [provider] });
    await chooseModel("claude-sonnet-5-5");
    expect(levelOptions()).toEqual(["不思考", "低", "高", "最高"]);
    await chooseModel("gemini-x");
    expect(levelOptions()).toEqual(["不思考", "低", "高", "很高"]);
    await chooseModel("gpt-x");
    expect(levelOptions()).toEqual(["不思考", "低", "高", "最高"]);
  });

  it("a provider with one interface and no via on its models offers what that interface sends of its listed levels (最高 as 很高 on Gemini only)", () => {
    for (const [protocol, top] of [["openai_chat", "max"], ["gemini", "xhigh"], ["anthropic", "max"], ["openai_responses", "max"]]) {
      expect(levelsOf(providerOf(P1, { protocol, models: [reasoning("gpt-x")] }), "gpt-x"), protocol).toEqual(["none", "low", "high", top]);
    }
  });

  it("a model no enabled interface serves is shown disabled with the sentence that says why, and cannot be chosen", async () => {
    const provider = relay([
      reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] }),
      reasoning("gpt-x", { via: "openai_chat", basis: "declared" }),
      reasoning("old-pro", { unavailable: "address_changed", declared: ["anthropic"] }),
    ]);
    await openForm({ providers: [provider] });
    await openPicker();
    expect(groups()).toEqual([
      [SITE, ["小模型", "大模型"]],
      [RELAY, ["(o9-pro)", "gpt-x", "(old-pro)"]],
    ]);
    for (const [name, sentence] of [["o9-pro", OFF], ["old-pro", CHANGED]]) {
      const row = rowOf(name);
      expect(row.getAttribute("aria-disabled"), name).toBe("true");
      // The sentence is the words under its name (no marks then).
      expect(rowNote(row), name).toBe(sentence);
    }
    // Not by a click, and not by the keyboard either: in its tab ↓ / ↑ stay on the one model that can be chosen.
    await click(rowOf("o9-pro"));
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("小模型");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "ArrowUp");
    expect(nameOf(activeRow())).toBe("gpt-x");
    // Searching finds it by its name and by its provider's, and it still says why.
    await typeSearch("o9");
    expect(groups()).toEqual([[RELAY, ["(o9-pro)"]]]);
    expect(rowNote(rowOf("o9-pro"))).toBe(OFF);
  });

  it("a provider whose only model no enabled interface serves: the picker stays, with that row disabled and its sentence — never a notice that only offers to add a provider", async () => {
    const provider = relay([reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] })]);
    await openForm({ models: NO_SITE, providers: [provider] });
    expect(mainText()).not.toContain("还没有可用的模型");
    expect(inMain().queryByRole("button", { name: "添加模型供应商" })).toBeNull();
    await openPicker();
    expect(groups()).toEqual([
      [SITE, "尚未开放"],
      [RELAY, ["(o9-pro)"]],
    ]);
    const row = rowOf("o9-pro");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(rowNote(row)).toBe(OFF);
    await click(row);
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
    // What is asked of the owner is a model that can be chosen (the form names what is still missing, the model among it); the rows say
    // why this one cannot.
    expect(reasonText()).toBe("还差：名称、模型");
  });

  it("an Agent whose model became unavailable: one row for it — the current one, checked and disabled, with its sentence, on the tab shown; the keyboard passes over it, and saving another field leaves the model alone", async () => {
    const agent = agentOf(AG1, { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "max" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    const provider = relay([reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] }), reasoning("gpt-x", { via: "openai_chat" })]);
    await openForm({ agents: [agent], api: { patchAgent }, providers: [provider], edit: true });
    await openPicker();
    // Its provider's tab is shown: the current choice's.
    expect(shownTab()).toBe(RELAY);
    const rows = groups().flatMap(([, names]) => names).filter((n) => n.includes("o9-pro"));
    expect(rows).toEqual(["(o9-pro)"]);
    const current = rowOf("o9-pro");
    expect(current.getAttribute("aria-checked")).toBe("true");
    expect(current.getAttribute("aria-disabled")).toBe("true");
    expect(rowNote(current)).toBe(OFF);
    // The keyboard starts on the first row that can be chosen, never on the one that cannot, and Enter takes it.
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "Enter");
    expect(modelBox().textContent).toBe("gpt-x");
    // Keeping it: the closed picker says whose model it is and that it cannot be used now (as for a model that is gone), the form
    // shows the level saved with it, and saving another field sends that field alone.
    cleanup();
    await openForm({ agents: [agent], api: { patchAgent }, providers: [provider], edit: true });
    expect(modelBox().textContent).toBe("我的中转站 · o9-pro（当前，已不可用）");
    expect(levelOptions()).toEqual(["不思考", "最高"]);
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新的" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { intro: "新的" });
  });

  it("disables an automatic model whose effective size leaves nothing beside the output limit", async () => {
    const provider = relay([{ name: "tiny", vision: false, pdf: false, reasoning: false, effectiveContextTokens: 2048, via: "openai_chat" }]);
    await openForm({ providers: [provider] });
    await openPicker();
    expect(rowNote(rowOf("tiny"))).toBe("上下文太小");
  });

  it("an Agent whose model is too small to use: its provider's row, checked and disabled (上下文太小); the button names it", async () => {
    const agent = agentOf(AG1, { model: { source: "provider", providerId: P1, model: "tiny" }, reasoning: "none" });
    const provider = relay([{ name: "tiny", vision: false, pdf: false, reasoning: false, contextTokens: 1000, via: "openai_chat" }]);
    await openForm({ agents: [agent], providers: [provider], edit: true });
    expect(modelBox().textContent).toBe("我的中转站 · tiny（当前，已不可用）");
    await openPicker();
    expect(groups()[1]).toEqual([RELAY, ["(tiny)"]]);
    expect(rowOf("tiny").getAttribute("aria-checked")).toBe("true");
    expect(rowNote(rowOf("tiny"))).toBe("上下文太小");
  });

  it("工具: the owner's own setting, else what was learned on the interface the model is called through (what a migrated model's tools became), else what the catalogue reports", async () => {
    const provider = relay([
      reasoning("migrated", { via: "openai_chat", learnedTools: true }),
      reasoning("owner-off", { via: "openai_chat", tools: false, learnedTools: true }),
      reasoning("owner-on", { via: "openai_chat", tools: true, learnedTools: false }),
      reasoning("catalogue", { via: "openai_chat", reportedTools: true }),
      reasoning("unknown", { via: "openai_chat" }),
    ]);
    await openForm({ providers: [provider] });
    await openPicker();
    expect(marksOf("migrated")).toEqual(["思考", "工具"]);
    expect(marksOf("owner-off")).toEqual(["思考"]);
    expect(marksOf("owner-on")).toEqual(["思考", "工具"]);
    expect(marksOf("catalogue")).toEqual(["思考", "工具"]);
    expect(marksOf("unknown")).toEqual(["思考"]);
  });

  it("an unavailable model is called through no interface, so its levels are not known: its Agent shows the level it was saved with, whatever interface the provider lists first", () => {
    const agent = { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "max" };
    const off = reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] });
    const stateOf = (provider) => ({ siteModels: [], providerDefaults: MODELS.providerDefaults, providers: { [P1]: publicProvider(provider) } });
    expect(levelsOf(relay([off]), "o9-pro")).toBeNull();
    expect(agentLevel(stateOf(relay([off])), agent)).toBe("max");
    // The provider lists Anthropic Messages first now: no interface of it decides a level for a model that has no route.
    expect(agentLevel(stateOf(relay([off], [ENDPOINTS[1], ENDPOINTS[0]])), agent)).toBe("max");
    // A model that is called through Gemini runs 最高 as 很高; through Chat Completions, listing it, at 最高.
    expect(agentLevel(stateOf(relay([reasoning("o9-pro", { via: "gemini", basis: "declared" })])), agent)).toBe("xhigh");
    expect(agentLevel(stateOf(relay([reasoning("o9-pro", { via: "openai_chat", basis: "declared" })])), agent)).toBe("max");
  });

  it("an unavailable model: each level field shows the level saved for THAT field, whichever interface the provider lists first", () => {
    // Saved levels that an interface would change (很高 and 中 are not listed; Gemini would send 最高 as 很高), each distinct.
    const agent = { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "xhigh", othersReasoning: "max", proactiveReasoning: "medium" };
    const off = reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] });
    for (const endpoints of [ENDPOINTS, [ENDPOINTS[1], ENDPOINTS[0]]]) {
      const state = { siteModels: [], providerDefaults: MODELS.providerDefaults, providers: { [P1]: publicProvider(relay([off], endpoints)) } };
      const order = endpoints.map((e) => e.protocol).join(",");
      expect([order, agentLevel(state, agent), agentLevel(state, agent, agent.othersReasoning), agentLevel(state, agent, agent.proactiveReasoning)]).toEqual([order, "xhigh", "max", "medium"]);
    }
  });

  it("a refresh of a cached provider that fails (503): the closed picker still says the saved model, which is not listed (its provider's tab cannot be read), and the form says so", async () => {
    const agent = agentOf(AG1, { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "none" });
    const provider = relay([reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] }), reasoning("gpt-x", { via: "openai_chat" })]);
    // The Agent's page reads my providers once (held from then on); the form's own read of them fails.
    const listProviders = vi.fn(async () => ({ providers: [provider] }));
    listProviders.mockResolvedValueOnce({ providers: [provider] }).mockRejectedValue(apiError(503, "busy"));
    await openForm({ agents: [agent], api: { listProviders }, edit: true });
    expect(listProviders).toHaveBeenCalledTimes(2);
    expect(mainText()).toContain("没能读取你的模型供应商，请重试。");
    expect(modelBox().textContent).toBe("我的中转站 · o9-pro（当前，已不可用）");
    await openPicker();
    expect(groups()[1]).toEqual(["我的供应商", "暂时读取不到"]);
    expect(noneChecked()).toBe(true);
  });

  it("a long sentence on a disabled row is the whole of the words under its name (the selector shows them on one line, cut with an ellipsis)", async () => {
    await openForm({ providers: [relay([reasoning("o9-pro-with-a-rather-long-model-name", { unavailable: "interface_off", declared: ["openai_responses", "anthropic"] })])] });
    await openPicker();
    const row = rowOf("o9-pro-with-a-rather-long-model-name");
    const note = row.querySelector(".ams-text > .ams-small");
    expect(note.textContent).toMatch(/^供应商说明这个模型要通过 /);
    expect(note.classList.contains("ams-cut")).toBe(true);
    // The name comes first and the sentence after it, under it.
    expect(row.querySelector(".ams-name").compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("the page's decoration of the selector's menu (logos, a thin scrollbar, the gear)", () => {
  it("the rail shows logos: the app's own for Haiyo 提供, an official provider's by its address, else by its name, else the first character of its name (我的 aside); the rows their brand's logo", async () => {
    const plainModel = (name) => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 64000 });
    const providers = [
      providerOf(P1, { name: "主力", baseUrl: "https://api.anthropic.com/v1", models: [plainModel("house-a")] }),
      providerOf("00000000-0000-4000-8000-0000000000e2", { name: "我的 OpenAI", models: [plainModel("gpt-x")] }),
      providerOf("00000000-0000-4000-8000-0000000000e3", { name: "我的中转站", baseUrl: "https://relay.example.com/v1", models: [plainModel("house-b")] }),
    ];
    await openForm({ providers });
    await openPicker();
    const tab = (name) => pickerTabs().find((t) => t.getAttribute("aria-label") === name);
    expect(tab(SITE).querySelector("img.ams-icon").getAttribute("src")).toMatch(/agent-family-mark-v2\.png$/);
    expect(tab("主力").querySelector("img.ams-icon").getAttribute("src")).toBe(claudeLogo);
    expect(tab("我的 OpenAI").querySelector("svg.ams-icon path").getAttribute("d")).toBe(BRAND_PATHS.openai);
    expect(tab("我的中转站").querySelector(".ams-icon")).toBeNull();
    expect(tab("我的中转站").textContent).toBe("中");
    // (Named by the provider's whole name, its logo or initial aside.)
    expect(tab("主力").getAttribute("title")).toBe("主力");
    const markOf = (row) => row.querySelector(".ams-mark svg.ams-icon path")?.getAttribute("d");
    expect(markOf(rowOf("gpt-x"))).toBe(BRAND_PATHS.openai);
    expect(markOf(rowOf("house-a"))).toBe(GENERIC_MARK);
    expect(markOf(rowOf("小模型"))).toBe(GENERIC_MARK);
  });

  it("the rail takes an address before a name while a row keeps its maker even through another provider", async () => {
    const model = (name) => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 64000 });
    const providers = [
      providerOf(P1, { name: "我的 Groq", baseUrl: "https://openrouter.ai/api/v1", models: [model("gpt-4o")] }),
      providerOf("00000000-0000-4000-8000-0000000000e2", {
        name: "我的 OpenAI", endpoints: [{ protocol: "openai_chat", baseUrl: "https://integrate.api.nvidia.com/v1" }], models: [model("llama-3")],
      }),
      providerOf("00000000-0000-4000-8000-0000000000e3", { name: "我的：LM Studio", models: [] }),
      providerOf("00000000-0000-4000-8000-0000000000e4", { name: "我的硅基流动", models: [] }),
      providerOf("00000000-0000-4000-8000-0000000000e5", { name: "Fireworks", models: [] }),
    ];
    await openForm({ providers });
    await openPicker();
    const icon = (name) => pickerTabs().find((t) => t.title === name).querySelector(".ams-icon");
    expect(icon("我的 Groq").getAttribute("src")).toBe(openrouterLogo);
    expect(icon("我的 OpenAI").getAttribute("src")).toBe(nvidiaLogo);
    expect(icon("我的：LM Studio").querySelector("path").getAttribute("d")).toBe(BRAND_PATHS.lmstudio);
    expect(icon("我的硅基流动").dataset.brand).toBe("siliconcloud");
    expect(icon("Fireworks").dataset.brand).toBe("fireworks");
    expect(rowOf("gpt-4o").querySelector(".ams-mark path").getAttribute("d")).toBe(BRAND_PATHS.openai);
    expect(rowOf("llama-3").querySelector(".ams-mark img").getAttribute("src")).toBe(metaLogo);
  });

  it("the gear (管理供应商) stands at the foot of the rail, outside its tabs; pressed, the menu closes and Settings › 模型供应商 opens", async () => {
    await openForm();
    await openPicker();
    const gear = within(pickerPanel()).getByRole("button", { name: "管理供应商" });
    expect(gear.closest(".ams-grid")).not.toBeNull();
    expect(gear.closest('[role="tablist"]')).toBeNull();
    expect(pickerTabs()).not.toContain(gear);
    // Enter on it presses it, never the row the keyboard is on.
    gear.focus();
    fireEvent.keyDown(gear, { key: "Enter" });
    await flush();
    expect(modelBox().textContent).toBe("小模型");
    await click(gear);
    expect(pickerPanel()).toBeNull();
    expect(screen.getByRole("heading", { name: "模型供应商" })).toBeTruthy();
  });

  it("in the Agent form with something filled in, the gear asks first (离开会丢掉已填的内容): 留在这里 keeps the form as it is, 离开 goes", async () => {
    await openForm();
    fireEvent.change(inMain().getByLabelText("名称"), { target: { value: "MyBot" } });
    await openPicker();
    await click(within(pickerPanel()).getByRole("button", { name: "管理供应商" }));
    expect(pickerPanel()).toBeNull();
    const dialog = screen.getByRole("dialog", { name: "离开会丢掉已填的内容" });
    await click(within(dialog).getByRole("button", { name: "留在这里" }));
    expect(screen.queryByRole("dialog", { name: "离开会丢掉已填的内容" })).toBeNull();
    expect(inMain().getByLabelText("名称").value).toBe("MyBot");
    await openPicker();
    await click(within(pickerPanel()).getByRole("button", { name: "管理供应商" }));
    await click(within(screen.getByRole("dialog", { name: "离开会丢掉已填的内容" })).getByRole("button", { name: "离开" }));
    expect(screen.queryByRole("dialog", { name: "离开会丢掉已填的内容" })).toBeNull();
    expect(screen.getByRole("heading", { name: "模型供应商" })).toBeTruthy();
  });

  it("a thin thumb at the list's right while it can scroll (sized and placed by what is shown of it), none while all of it is shown", async () => {
    await openForm();
    await openPicker();
    const list = pickerList();
    const thumb = () => list.parentElement.querySelector(":scope > .model-select-thumb");
    expect(thumb().hidden).toBe(true);
    Object.defineProperty(list, "clientHeight", { configurable: true, value: 100 });
    Object.defineProperty(list, "scrollHeight", { configurable: true, value: 400 });
    Object.defineProperty(list, "scrollTop", { configurable: true, writable: true, value: 150 });
    fireEvent.scroll(list);
    expect(thumb().hidden).toBe(false);
    expect(thumb().getAttribute("aria-hidden")).toBe("true");
    expect(thumb().style.getPropertyValue("--thumb-h")).toBe("25px");
    expect(thumb().style.getPropertyValue("--thumb-top")).toBe(`${(150 / 300) * 75}px`);
  });

  it("a disabled row's reason is under its name in full (it wraps; its title too)", async () => {
    await openForm();
    await openPicker();
    expect(rowOf("tiny").querySelector(".ams-text > .ams-small").getAttribute("title")).toBe("上下文太小");
    const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(css).toMatch(/\.model-select \.ams-row\[aria-disabled="true"\] \.ams-text > \.ams-small \{[^}]*white-space: normal; overflow: visible; text-overflow: clip;/);
  });
});

describe("on a phone (at most 600 px wide): the selector's own sheet rising from the bottom", () => {
  // (And the selector's own reduced-motion question: a closed menu goes at once, tests/setup.js.)
  const PHONE = ["(max-width: 480px)", "(max-width: 600px)", "(max-width: 640px)", "(max-width: 860px)", "(max-width: 1099px)", "(prefers-reduced-motion:reduce)"];
  beforeEach(() => {
    window.matchMedia = (query) => ({ matches: PHONE.includes(query), media: query, addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => {
    delete window.matchMedia;
  });

  it("a modal dialog (the page behind inert, in a browser), the sources a row with the gear at its end; its mask or its close button closes it, choosing nothing; at most 45 % of what is visible tall", async () => {
    await openForm();
    await click(modelBox());
    const sheet = pickerPanel();
    expect(sheet.tagName).toBe("DIALOG");
    expect(sheet.hasAttribute("data-modal")).toBe(true);
    expect(sheet.classList.contains("ams-sheet")).toBe(true);
    // The menu is the selector's own, in our host (so our rules reach it).
    expect(sheet.closest(".model-select")).not.toBeNull();
    expect(pickerTabs()[0].closest('[role="tablist"]').getAttribute("aria-orientation")).toBe("horizontal");
    expect(within(sheet).getByRole("button", { name: "管理供应商" }).closest(".ams-grid")).not.toBeNull();
    // A press on its mask (on the dialog, outside its box).
    fireEvent.click(sheet, { clientX: 10, clientY: -10 });
    await flush();
    expect(listbox()).toBeNull();
    expect(modelBox().textContent).toBe("小模型");
    await click(modelBox());
    await click(within(pickerPanel()).getByRole("button", { name: "关闭" }));
    expect(listbox()).toBeNull();
    // The owner's ruling: a little less than half of what is visible (the height the selector measures, --screen), all of it.
    const css = readFileSync(resolve(__dirname, "../src/styles.css"), "utf8");
    expect(css).toMatch(/\.model-select \.ams \.ams-popup\.ams-sheet\.ams-multi \{ max-height: calc\(var\(--screen, 100dvh\) \* 0\.45\); \}/);
  });

  it("a search filters the row of tabs as on a desktop: the sources without a match are hidden", async () => {
    await openForm();
    await click(modelBox());
    await typeSearch("gpt");
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual([OWN]);
    expect(pickerRows().map(nameOf)).toEqual(["gpt-x"]);
    expect(within(pickerPanel()).getByRole("button", { name: "管理供应商" })).toBeTruthy();
  });

  it("a model with no level to choose: chosen, saved, both closed", async () => {
    await openForm();
    await click(modelBox());
    await click(rowOf("plain"));
    expect(listbox()).toBeNull();
    expect(document.querySelector('.ams-popup[id$="-sub"]')).toBeNull();
    expect(modelBox().textContent).toBe("plain");
  });
});
