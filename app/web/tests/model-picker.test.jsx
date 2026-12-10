// @vitest-environment jsdom
// The model picker of the Agent form: site models (免费 / 需余额) and my providers' models in a searchable list with
// brand marks and capability marks, what it says when there is nothing to choose, the privacy notice beside it, how it
// loads, and how it is used with the keyboard.
import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, P1, PRINCIPALS, SITE_MODELS, agentConv, agentOf, agentPrincipal, apiError, deferred, providerOf, syncOf, usageOf } from "./fixtures.js";
import { agentLevel, modelChoices, modelLab } from "../src/pages/ModelPicker.jsx";
import { publicProvider } from "../src/data/model.js";
import { click, flush, inMain, installBrowser, mainText, openApp } from "./harness.jsx";
import { optionsOf } from "./select-helpers.js";
import { effective, stylesheet } from "./css-rules.js";

const RULES = stylesheet();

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

/** The picker's button (labelled 模型 by the field's label). */
const modelBox = () => inMain().getByLabelText("模型");
const listbox = () => screen.queryByRole("listbox");
const search = () => screen.getByRole("combobox", { name: "搜索模型" });
const openPicker = async () => {
  if (!listbox()) await click(modelBox());
};
/** A row's visible name. */
const nameOf = (row) => row.querySelector(".model-name").textContent;
/** The groups as [label, [row name, (a row that cannot be chosen)]]. */
const groups = () =>
  [...listbox().querySelectorAll('[role="group"]')].map((g) => [
    g.getAttribute("aria-label"),
    [...g.querySelectorAll('[role="option"]')].map((o) => (o.getAttribute("aria-disabled") === "true" ? `(${o.querySelector(".model-name")?.textContent ?? o.textContent})` : nameOf(o))),
  ]);
const rowOf = (name) => [...listbox().querySelectorAll('[role="option"]')].find((o) => o.querySelector(".model-name")?.textContent === name);
/** The marks at a row's right, in order. */
const marksOf = (name) => [...rowOf(name).querySelectorAll(".model-mark:not(.model-gap)")].map((m) => m.textContent).filter(Boolean);
const chooseModel = async (name) => {
  await openPicker();
  await click(rowOf(name));
};
const typeSearch = async (text) => {
  fireEvent.change(search(), { target: { value: text } });
  await flush();
};
const key = async (target, k) => {
  fireEvent.keyDown(target, { key: k });
  await flush();
};
const activeRow = () => document.getElementById(search().getAttribute("aria-activedescendant"));
const createButton = () => inMain().getByRole("button", { name: /^创建 Agent$|^创建中…$/ });
const reasonText = () => document.querySelector(".main-col .form-actions .reason")?.textContent ?? null;
const PRIVACY = "你和这个 Agent 的对话内容，包括发给 Agent 的图片和文件，会发送给所选模型的服务商。";

describe("the model picker", () => {
  it("lists 站点提供 (each 免费 or 需余额) and 我的供应商 (provider → its models); a model too small to use cannot be chosen", async () => {
    await openForm();
    expect(modelBox().textContent).toBe("请选择模型");
    await openPicker();
    expect(groups()).toEqual([
      ["站点提供", ["小模型", "大模型"]],
      ["我的供应商 · 我的 OpenAI", ["gpt-x", "plain", "(tiny)"]],
    ]);
    expect(rowOf("小模型").getAttribute("aria-label")).toBe("小模型 · 免费 · 工具");
    expect(rowOf("大模型").getAttribute("aria-label")).toBe("大模型 · 需余额 · 看图 · 思考 · 工具");
    expect(rowOf("tiny").getAttribute("aria-label")).toBe("tiny（上下文太小）");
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

  it("no site model configured: that group reads 尚未开放", async () => {
    await openForm({ models: NO_SITE });
    await openPicker();
    expect(groups()[0]).toEqual(["站点提供", ["(尚未开放)"]]);
    await click(rowOf("gpt-x"));
    expect(modelBox().textContent).toBe("gpt-x");
  });

  it("every row and the button carry the model's brand mark (the generic one when it has none); the brand of a choice is read from a site model's id or label, a provider model's name", async () => {
    await openForm();
    await openPicker();
    expect(rowOf("gpt-x").querySelector(".model-brand").dataset.brand).toBe("openai");
    expect(rowOf("小模型").querySelector(".model-brand").dataset.brand).toBe("generic");
    await click(rowOf("gpt-x"));
    expect(modelBox().querySelector(".model-brand").dataset.brand).toBe("openai");
    const state = { siteModels: [{ id: "site-1", label: "Claude Mini" }, { id: "free-1", label: "小模型" }] };
    expect(modelLab(state, { source: "site", id: "gpt-4o" })).toBe("openai");
    expect(modelLab(state, { source: "site", id: "site-1" })).toBe("claude");
    expect(modelLab(state, { source: "site", id: "free-1" })).toBeNull();
    expect(modelLab(state, { source: "provider", providerId: "p", model: "gemini-2" })).toBe("gemini");
    expect(modelLab(state, { source: "provider", providerId: "p", model: "house-blend" })).toBeNull();
  });

  it("no provider: that group says so; a provider without models says it has none", async () => {
    await openForm({ providers: [] });
    await openPicker();
    expect(groups()[1]).toEqual(["我的供应商", ["(还没有添加供应商)"]]);
    cleanup();
    await openForm({ providers: [providerOf(P1, { name: "空的", models: [] })] });
    await openPicker();
    expect(groups()[1]).toEqual(["我的供应商 · 空的", ["(没有可选的模型)"]]);
  });

  it("nothing to choose at all (providers without models included): a notice leading to Settings › 模型供应商", async () => {
    await openForm({ models: NO_SITE, providers: [providerOf(P1, { models: [] })] });
    expect(inMain().queryByLabelText("模型")).toBeNull();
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
    expect(groups()[1]).toEqual(["我的供应商", ["(暂时读取不到)"]]);
    await key(search(), "Escape");
    listProviders.mockImplementation(async () => ({ providers: [providerOf()] }));
    await click(inMain().getByRole("button", { name: "重试" }));
    expect(listProviders).toHaveBeenCalledTimes(2);
    expect(mainText()).not.toContain("没能读取你的模型供应商");
    await openPicker();
    expect(groups()[1][0]).toBe("我的供应商 · 我的 OpenAI");
  });

  it("editing an Agent whose model is no longer offered keeps it as the current choice; saving other fields leaves it alone", async () => {
    const agent = agentOf(AG1, { model: { source: "site", id: "gone" }, reasoning: "none" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    await openForm({ agents: [agent], api: { patchAgent }, edit: true });
    expect(modelBox().textContent).toBe("gone（当前，已不可用）");
    await openPicker();
    const current = rowOf("gone（当前，已不可用）");
    expect(current.getAttribute("aria-selected")).toBe("true");
    // It leads the list, before the groups.
    expect(current.closest('[role="group"]')).toBeNull();
    await key(search(), "Escape");
    fireEvent.change(inMain().getByLabelText("简介"), { target: { value: "新的" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { intro: "新的" });
  });

  it("editing an Agent whose site model was taken off the shelf: said as kept (never 已不可用), with its marks, its own levels and 帮我起草 — the draft names the Agent; it is never offered, never sent back as a new choice", async () => {
    const shelved = { id: "deep-1", label: "深度", tier: "paid", vision: true, pdf: false, reasoning: ["low", "high"], contextTokens: 128000, tools: true };
    const agent = agentOf(AG1, { model: { source: "site", id: "deep-1" }, reasoning: "high", name: "小深" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    const draftPersona = vi.fn(async () => ({ persona: "你是小深。" }));
    await openForm({ models: { ...MODELS, offShelfModels: [shelved] }, agents: [agent], api: { patchAgent, draftPersona }, edit: true });
    expect(modelBox().textContent).toBe("深度（当前，已下架，可继续用）");
    await openPicker();
    const current = rowOf("深度（当前，已下架，可继续用）");
    expect(current.getAttribute("aria-selected")).toBe("true");
    expect(current.getAttribute("aria-disabled")).not.toBe("true");
    expect(marksOf("深度（当前，已下架，可继续用）")).toEqual(["需余额", "看图", "思考", "工具"]);
    // Not among the new choices.
    expect(groups()[0]).toEqual(["站点提供", ["小模型", "大模型"]]);
    await key(search(), "Escape");
    // Its own levels: 思考程度 offers what it lists, the saved one shown.
    expect(optionsOf(inMain().getByLabelText("思考程度")).map(([, text]) => text)).toEqual(["不思考", "低", "高"]);
    // 帮我起草 on it, naming the Agent whose form asks.
    const draft = inMain().getByRole("button", { name: "帮我起草" });
    expect(draft.disabled).toBe(false);
    fireEvent.change(inMain().getByLabelText("人格文档"), { target: { value: "" } });
    await click(inMain().getByRole("button", { name: "帮我起草" }));
    expect(draftPersona).toHaveBeenCalledWith({ name: "小深", model: { source: "site", id: "deep-1" }, agentId: AG1 });
    // Saving: the model is not sent as a new choice.
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { persona: "你是小深。" });
  });
});

describe("opening, closing and the keyboard", () => {
  it("on a touch screen the sheet opens without the keyboard: the search field is not focused (the focus is in the sheet), a tap on it focuses it; a desktop pointer keeps the autofocus", async () => {
    window.matchMedia = (query) => ({ matches: query === "(pointer: coarse)" || query === "(max-width: 480px)", media: query, addEventListener() {}, removeEventListener() {} });
    try {
      await openForm();
      await click(modelBox());
      const pop = document.querySelector(".model-pop");
      expect(document.activeElement).not.toBe(search());
      expect(pop.contains(document.activeElement), "the focus is in the sheet").toBe(true);
      // The dimmed page comes AFTER the sheet in the body and is live: before it, the modal layer made it inert and a tap where the
      // button is fell through to the inert page (the sheet stayed open).
      const scrim = document.querySelector(".model-scrim");
      expect(pop.compareDocumentPosition(scrim) & Node.DOCUMENT_POSITION_FOLLOWING, "the scrim follows the sheet").toBeTruthy();
      expect(scrim.hasAttribute("inert")).toBe(false);
      act(() => search().focus());
      expect(document.activeElement).toBe(search());
    } finally {
      delete window.matchMedia;
    }
  });

  it("the button says it opens a list; opening focuses the search field, Esc closes it and gives the focus back", async () => {
    await openForm();
    expect(modelBox().tagName).toBe("BUTTON");
    expect(modelBox().getAttribute("aria-haspopup")).toBe("listbox");
    expect(modelBox().getAttribute("aria-expanded")).toBe("false");
    await click(modelBox());
    expect(modelBox().getAttribute("aria-expanded")).toBe("true");
    expect(modelBox().getAttribute("aria-controls")).toBe(listbox().id);
    expect(document.activeElement).toBe(search());
    expect(search().getAttribute("placeholder")).toBe("搜索模型…");
    expect(search().getAttribute("aria-controls")).toBe(listbox().id);
    await key(search(), "Escape");
    expect(listbox()).toBeNull();
    expect(modelBox().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(modelBox());
  });

  it("a click outside closes it without choosing; clicking the button again closes it too", async () => {
    await openForm();
    await click(modelBox());
    fireEvent.pointerDown(inMain().getByLabelText("名称"));
    await flush();
    expect(listbox()).toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
    await click(modelBox());
    fireEvent.pointerDown(search());
    await flush();
    expect(listbox()).not.toBeNull();
    await click(modelBox());
    expect(listbox()).toBeNull();
  });

  it("Tab leaves: the list closes and the focus is back on the button, from where the browser moves on", async () => {
    await openForm();
    await click(modelBox());
    await key(search(), "Tab");
    expect(listbox()).toBeNull();
    expect(document.activeElement).toBe(modelBox());
  });

  it("↓ on the closed button opens it; ↑/↓ move over the rows that can be chosen (skipping one that cannot); Enter chooses", async () => {
    await openForm();
    modelBox().focus();
    await key(modelBox(), "ArrowDown");
    expect(listbox()).not.toBeNull();
    expect(nameOf(activeRow())).toBe("小模型");
    expect(activeRow().classList.contains("active")).toBe(true);
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("大模型");
    await key(search(), "ArrowDown");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("plain");
    // tiny cannot be chosen: ↓ stays on the last row that can.
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("plain");
    await key(search(), "ArrowUp");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "Enter");
    expect(listbox()).toBeNull();
    expect(modelBox().textContent).toBe("gpt-x");
    expect(document.activeElement).toBe(modelBox());
    // Opened again, the current choice is marked and is where the keyboard starts.
    await click(modelBox());
    expect(rowOf("gpt-x").getAttribute("aria-selected")).toBe("true");
    expect(rowOf("小模型").getAttribute("aria-selected")).toBe("false");
    expect(nameOf(activeRow())).toBe("gpt-x");
  });

  it("typing on the closed button opens it with what was typed in the search field", async () => {
    await openForm();
    await key(modelBox(), "x");
    expect(search().value).toBe("x");
    expect(groups()).toEqual([["我的供应商 · 我的 OpenAI", ["gpt-x"]]]);
  });

  it("a row that cannot be chosen says why and cannot be chosen", async () => {
    await openForm();
    await openPicker();
    const tiny = rowOf("tiny");
    expect(tiny.getAttribute("aria-disabled")).toBe("true");
    expect(tiny.getAttribute("title")).toBe("上下文太小");
    expect(tiny.textContent).toContain("上下文太小");
    await click(tiny);
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
  });
});

describe("where the list opens", () => {
  /** The form's scrolling page: 700 px seen, `room` px more below. */
  const scrollerOf = (room) => {
    const scroller = modelBox().closest(".page-body");
    scroller.style.overflowY = "auto";
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 700 });
    Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 700 + room });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 0 });
    return scroller;
  };
  /** The button `fromTop` px down the (768 px) window before its page scrolls; 42 px high. */
  const placeButton = (scroller, fromTop) =>
    vi.spyOn(modelBox(), "getBoundingClientRect").mockImplementation(() => {
      const top = fromTop - scroller.scrollTop;
      return { top, bottom: top + 42, left: 20, right: 520, width: 500, height: 42, x: 20, y: top };
    });
  const pop = () => document.querySelector(".model-pop");

  it("near the window's bottom it first scrolls its page to make room below, then opens downward", async () => {
    await openForm();
    const scroller = scrollerOf(1000);
    placeButton(scroller, 600);
    await click(modelBox());
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(pop().classList.contains("up")).toBe(false);
    expect(pop().getAttribute("style")).toContain(`--pop-top: ${600 - scroller.scrollTop + 42 + 6}px`);
  });

  it("with room below it neither scrolls nor opens upward", async () => {
    await openForm();
    const scroller = scrollerOf(1000);
    placeButton(scroller, 120);
    await click(modelBox());
    expect(scroller.scrollTop).toBe(0);
    expect(pop().classList.contains("up")).toBe(false);
  });

  it("opens upward only when its page cannot make enough room below", async () => {
    await openForm();
    const scroller = scrollerOf(0);
    placeButton(scroller, 600);
    await click(modelBox());
    expect(scroller.scrollTop).toBe(0);
    expect(pop().classList.contains("up")).toBe(true);
  });
});

describe("searching", () => {
  it("filters by the model's name, its id and its provider's name, in any case; groups left empty are hidden", async () => {
    await openForm();
    await openPicker();
    await typeSearch("GPT");
    expect(groups()).toEqual([["我的供应商 · 我的 OpenAI", ["gpt-x"]]]);
    await typeSearch("paid-1");
    expect(groups()).toEqual([["站点提供", ["大模型"]]]);
    await typeSearch("openai");
    expect(groups()).toEqual([["我的供应商 · 我的 OpenAI", ["gpt-x", "plain", "(tiny)"]]]);
    await typeSearch("我的 pl");
    expect(groups()).toEqual([["我的供应商 · 我的 OpenAI", ["plain"]]]);
    await typeSearch("");
    expect(groups().map(([label]) => label)).toEqual(["站点提供", "我的供应商 · 我的 OpenAI"]);
  });

  it("nothing matches: 没有匹配的模型, and Enter chooses nothing", async () => {
    await openForm();
    await openPicker();
    await typeSearch("zzz");
    expect(groups()).toEqual([]);
    expect(screen.getByText("没有匹配的模型")).toBeTruthy();
    await key(search(), "Enter");
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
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

describe("the marks at a row's right", () => {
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
    // Each kind of mark has its own column, so the marks line up from row to row.
    const columns = (name) => [...rowOf(name).querySelectorAll("[data-col]")].map((m) => m.dataset.col);
    expect(columns("小模型")).toEqual(["price", "vision", "reasoning", "tools"]);
    // (A provider group has no price, so no room for one.)
    expect(columns("plain")).toEqual(["vision", "reasoning", "tools"]);
    expect(listbox().textContent).not.toMatch(/联网/);
  });

  it("a list without site models has no price column", async () => {
    await openForm({ models: NO_SITE });
    await openPicker();
    expect([...rowOf("plain").querySelectorAll("[data-col]")].map((m) => m.dataset.col)).toEqual(["reasoning"]);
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
  const OFF = "供应商说明这个模型要通过 OpenAI Responses 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。";
  const CHANGED = "接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。";

  it("levels: what the interface the model is called through (via) can send — 很高 on Chat Completions, 最高 on Anthropic Messages", async () => {
    const provider = relay([
      reasoning("gpt-x", { via: "openai_chat", basis: "declared" }),
      reasoning("claude-sonnet-5-5", { via: "anthropic", basis: "family" }),
      { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, via: "openai_chat", basis: "default" },
    ]);
    expect(levelsOf(provider, "gpt-x")).toEqual(["none", "low", "high", "xhigh"]);
    expect(levelsOf(provider, "claude-sonnet-5-5")).toEqual(["none", "low", "high", "max"]);
    expect(levelsOf(provider, "plain")).toEqual(["none"]);
    await openForm({ providers: [provider] });
    await chooseModel("claude-sonnet-5-5");
    expect(levelOptions()).toEqual(["不思考", "低", "高", "最高"]);
    await chooseModel("gpt-x");
    expect(levelOptions()).toEqual(["不思考", "低", "高", "很高"]);
  });

  it("a provider with one interface and no via on its models offers exactly what it offered before", () => {
    for (const [protocol, top] of [["openai_chat", "xhigh"], ["gemini", "xhigh"], ["anthropic", "max"], ["openai_responses", "max"]]) {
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
      ["站点提供", ["小模型", "大模型"]],
      ["我的供应商 · 我的中转站", ["(o9-pro)", "gpt-x", "(old-pro)"]],
    ]);
    for (const [name, sentence] of [["o9-pro", OFF], ["old-pro", CHANGED]]) {
      const row = rowOf(name);
      expect(row.getAttribute("aria-disabled"), name).toBe("true");
      expect(row.querySelector(".model-reason").textContent, name).toBe(sentence);
      expect(row.getAttribute("title"), name).toBe(sentence);
      expect(row.getAttribute("aria-label"), name).toBe(`${name}（${sentence}）`);
      expect(marksOf(name), name).toEqual([]);
    }
    // Not by a click, and not by the keyboard either: ↓ goes from the last site model to the one model that can be chosen.
    await click(rowOf("o9-pro"));
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
    expect(nameOf(activeRow())).toBe("小模型");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("大模型");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "ArrowDown");
    expect(nameOf(activeRow())).toBe("gpt-x");
    await key(search(), "ArrowUp");
    expect(nameOf(activeRow())).toBe("大模型");
    // Searching finds it by its name and by its provider's, and it still says why.
    await typeSearch("o9");
    expect(groups()).toEqual([["我的供应商 · 我的中转站", ["(o9-pro)"]]]);
    expect(rowOf("o9-pro").querySelector(".model-reason").textContent).toBe(OFF);
  });

  it("a provider whose only model no enabled interface serves: the picker stays, with that row disabled and its sentence — never a notice that only offers to add a provider", async () => {
    const provider = relay([reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] })]);
    await openForm({ models: NO_SITE, providers: [provider] });
    expect(mainText()).not.toContain("还没有可用的模型");
    expect(inMain().queryByRole("button", { name: "添加模型供应商" })).toBeNull();
    await openPicker();
    expect(groups()).toEqual([
      ["站点提供", ["(尚未开放)"]],
      ["我的供应商 · 我的中转站", ["(o9-pro)"]],
    ]);
    const row = rowOf("o9-pro");
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.querySelector(".model-reason").textContent).toBe(OFF);
    expect(row.getAttribute("title")).toBe(OFF);
    await click(row);
    expect(listbox()).not.toBeNull();
    expect(modelBox().textContent).toBe("请选择模型");
    // What is asked of the owner is a model that can be chosen (the form names what is still missing, the model among it); the rows say
    // why this one cannot.
    expect(reasonText()).toBe("还差：名称、模型");
  });

  it("an Agent whose model became unavailable: one row for it — the current one, disabled, with its sentence; the keyboard passes over it, and saving another field leaves the model alone", async () => {
    const agent = agentOf(AG1, { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "max" });
    const patchAgent = vi.fn(async (_id, patch) => ({ ...agent, ...patch }));
    const provider = relay([reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] }), reasoning("gpt-x", { via: "openai_chat" })]);
    // The keyboard: it starts on the first row that can be chosen, never on the row of the model that cannot be, and Enter takes a row that can.
    await openForm({ agents: [agent], api: { patchAgent }, providers: [provider], edit: true });
    await openPicker();
    const rows = [...listbox().querySelectorAll('[role="option"]')].filter((o) => o.querySelector(".model-name")?.textContent === "o9-pro");
    expect(rows).toHaveLength(1);
    const [current] = rows;
    expect(current.getAttribute("aria-selected")).toBe("true");
    expect(current.getAttribute("aria-disabled")).toBe("true");
    expect(current.querySelector(".model-reason").textContent).toBe(OFF);
    expect(current.getAttribute("aria-label")).toBe(`o9-pro（${OFF}）`);
    // It is a row of its provider's group; none leads the list.
    expect(current.closest('[role="group"]').getAttribute("aria-label")).toBe("我的供应商 · 我的中转站");
    expect(nameOf(activeRow())).toBe("小模型");
    await key(search(), "ArrowDown");
    await key(search(), "ArrowDown");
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

  it("an Agent whose model is too small to use keeps what it always had: the row that leads the list, and the disabled one of its provider", async () => {
    const agent = agentOf(AG1, { model: { source: "provider", providerId: P1, model: "tiny" }, reasoning: "none" });
    const provider = relay([{ name: "tiny", vision: false, pdf: false, reasoning: false, contextTokens: 1000, via: "openai_chat" }]);
    await openForm({ agents: [agent], providers: [provider], edit: true });
    expect(modelBox().textContent).toBe("我的中转站 · tiny（当前，已不可用）");
    await openPicker();
    expect(rowOf("我的中转站 · tiny（当前，已不可用）").getAttribute("aria-selected")).toBe("true");
    expect(rowOf("tiny").getAttribute("aria-disabled")).toBe("true");
    expect(rowOf("tiny").getAttribute("title")).toBe("上下文太小");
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
    // A model that is called through Chat Completions still runs 最高 as 很高.
    expect(agentLevel(stateOf(relay([reasoning("o9-pro", { via: "openai_chat", basis: "declared" })])), agent)).toBe("xhigh");
  });

  it("an unavailable model: each level field shows the level saved for THAT field, whichever interface the provider lists first", () => {
    // Saved levels that an interface would change (很高 and 中 are not listed; Chat Completions would send 最高 as 很高), each distinct.
    const agent = { model: { source: "provider", providerId: P1, model: "o9-pro" }, reasoning: "xhigh", othersReasoning: "max", proactiveReasoning: "medium" };
    const off = reasoning("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] });
    for (const endpoints of [ENDPOINTS, [ENDPOINTS[1], ENDPOINTS[0]]]) {
      const state = { siteModels: [], providerDefaults: MODELS.providerDefaults, providers: { [P1]: publicProvider(relay([off], endpoints)) } };
      const order = endpoints.map((e) => e.protocol).join(",");
      expect([order, agentLevel(state, agent), agentLevel(state, agent, agent.othersReasoning), agentLevel(state, agent, agent.proactiveReasoning)]).toEqual([order, "xhigh", "max", "medium"]);
    }
  });

  it("a refresh of a cached provider that fails (503) never empties what was shown: the closed picker and the one selected row still say the saved model", async () => {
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
    const selected = [...listbox().querySelectorAll('[role="option"][aria-selected="true"]')];
    expect(selected).toHaveLength(1);
    expect(selected[0].getAttribute("aria-disabled")).toBe("true");
    expect(selected[0].querySelector(".model-name").textContent).toBe("我的中转站 · o9-pro（当前，已不可用）");
    expect(selected[0].querySelector(".model-reason").textContent).toBe(OFF);
  });

  it("at 375 px a long sentence on a disabled row wraps under the model name: the row wraps, the sentence takes a line of its own and breaks, nothing in the row is kept on one line", async () => {
    window.matchMedia = (query) => ({ matches: ["(max-width: 480px)", "(max-width: 640px)", "(max-width: 860px)", "(max-width: 1280px)"].includes(query), media: query, addEventListener() {}, removeEventListener() {} });
    try {
      await openForm({ providers: [relay([reasoning("o9-pro-with-a-rather-long-model-name", { unavailable: "interface_off", declared: ["openai_responses", "anthropic"] })])] });
      await openPicker();
      const row = rowOf("o9-pro-with-a-rather-long-model-name");
      const reason = row.querySelector(".model-reason");
      const rowClasses = [...row.classList];
      const reasonClasses = [...reason.classList];
      // The name comes first and the sentence after it (under it, once the row wraps).
      expect([...row.children].indexOf(reason)).toBeGreaterThan([...row.children].indexOf(row.querySelector(".model-name")));
      // What the stylesheet makes of these very elements (their classes as rendered), at every width.
      expect(effective(RULES, rowClasses, "flex-wrap")).toBe("wrap");
      expect(effective(RULES, reasonClasses, "flex")).toBe("1 1 100%");
      expect(effective(RULES, reasonClasses, "min-width")).toBe("0");
      expect(effective(RULES, reasonClasses, "overflow-wrap")).toBe("anywhere");
      // No rule for a narrow screen (the 480 px sheet included) puts the row or its sentence back on one line.
      for (const rule of RULES.filter((r) => r.selectors.some((s) => [...rowClasses, ...reasonClasses].some((c) => s.endsWith(`.${c}`))))) {
        expect(rule.decl["flex-wrap"] ?? "wrap", rule.selectors.join()).not.toBe("nowrap");
        expect(rule.decl["white-space"] ?? "normal", rule.selectors.join()).not.toBe("nowrap");
      }
      // A row that can be chosen keeps its one line (its marks at the right).
      expect(effective(RULES, [...rowOf("小模型").classList], "flex-wrap")).not.toBe("wrap");
    } finally {
      delete window.matchMedia;
    }
  });
});
