// @vitest-environment jsdom
// Settings › 模型供应商: the list, adding and editing a provider (the key sent once and never kept or shown), its
// models with the 高级 disclosure, 同步模型 (choosing from the provider's own list), 测试连接 and deleting one that
// Agents use. Over the real data layer.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, AG2, MODELS, P1, apiError, deferred, providerOf, syncOf } from "./fixtures.js";
import { click, dialog, flush, inMain, installBrowser, mainText, openApp, toastText } from "./harness.jsx";
import { derivedAddress, rootAddress, storedBaseUrl } from "../src/pages/Providers.jsx";
import { draftKeys } from "../src/data/drafts.js";
import { effective, rulesFor, stylesheet } from "./css-rules.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const P2 = "00000000-0000-4000-8000-0000000000e2";
const KEY = "sk-test-SECRET-key-0123456789";
const NEW_KEY = "sk-another-SECRET-9876";

/**
 * What the service answers for a provider it stored: every model with its flags and a context; created with `interfaces`
 * (design 2026-12-04 §10), its interfaces at the addresses the main one derives.
 */
const stored = (id, body, keyLast4) => ({
  id,
  name: body.name,
  ...(body.interfaces
    ? { endpoints: body.interfaces.map((protocol) => ({ protocol, baseUrl: derivedAddress(rootAddress(body.baseUrl).url, rootAddress(body.baseUrl).asTyped, protocol), override: false })) }
    : { protocol: body.protocol }),
  baseUrl: body.baseUrl,
  keyLast4,
  models: (body.models ?? []).map((m) => ({ vision: false, pdf: false, reasoning: false, contextTokens: 16000, ...m })),
});
/** Detection's answer: each interface in the service's order with its result. */
const detected = (chat, responses, anthropic, gemini) => ({
  detected: [
    { protocol: "openai_chat", result: chat },
    { protocol: "openai_responses", result: responses },
    { protocol: "anthropic", result: anthropic },
    { protocol: "gemini", result: gemini },
  ],
});
const NOTHING_DETECTED = detected("not_detected", "not_detected", "not_detected", "not_detected");

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const settingsRow = (name) => screen.getByText(name, { selector: ".list-col .row-name" });
const goSettings = async () => {
  fireEvent.click(rail(/^设置/));
  await flush();
};

/** The app on Settings › 模型供应商 with `providers` held by the fake service; `api` replaces any route. */
async function openProviders({ providers = [providerOf()], api = {}, models = MODELS } = {}) {
  const env = { providers: structuredClone(providers) };
  const routes = {
    listProviders: vi.fn(async () => ({ providers: structuredClone(env.providers) })),
    createProvider: vi.fn(async (body) => {
      const p = stored(P2, body, body.apiKey.slice(-4));
      env.providers.push(p);
      return structuredClone(p);
    }),
    patchProvider: vi.fn(async (id, patch) => {
      const at = env.providers.findIndex((p) => p.id === id);
      const { apiKey, ...rest } = patch;
      const next = { ...env.providers[at], ...rest, ...(apiKey ? { keyLast4: apiKey.slice(-4) } : {}) };
      // As the service does: a model that does not name `tools` keeps what is stored for its name.
      const keptTools = (m) => {
        const kept = env.providers[at].models.find((before) => before.name === m.name)?.tools;
        return m.tools === undefined && typeof kept === "boolean" ? { ...m, tools: kept } : m;
      };
      if (rest.models) next.models = stored(id, { models: rest.models.map(keptTools) }).models;
      env.providers[at] = next;
      return structuredClone(next);
    }),
    deleteProvider: vi.fn(async (id) => {
      env.providers = env.providers.filter((p) => p.id !== id);
      return { ok: true };
    }),
    testProvider: vi.fn(async (_id, model) => (model === undefined ? { ok: true, mode: "list", latencyMs: 400 } : { ok: true, mode: "chat", latencyMs: 812 })),
    listProviderModels: vi.fn(async () => ({ ok: true, listed: [] })),
    detectInterfaces: vi.fn(async () => structuredClone(NOTHING_DETECTED)),
    detectProviderInterfaces: vi.fn(async () => structuredClone(NOTHING_DETECTED)),
    ...api,
  };
  const app = await openApp({ sync: () => syncOf([]), api: routes, handlers: { models: () => models } });
  await goSettings();
  await click(settingsRow("模型供应商"));
  return { ...app, env };
}

describe("what the page says of points (fix round 1, I2)", () => {
  const head = () => document.querySelector(".main-col .profile-head .muted").textContent;
  it("while the site offers web search: the model costs no points, but web searches do; otherwise as before", async () => {
    await openProviders({ models: { ...MODELS, webSearchAvailable: true, webSearchPoints: "13" } });
    expect(head()).toBe("在模型服务商那里有账号的话，把它的接口地址和密钥填在这里，你的 Agent 就可以用它的模型回复。用自己的供应商时，模型本身不扣本站的点数，但联网搜索照样扣点。");
    cleanup();
    await openProviders();
    expect(head()).toBe("在模型服务商那里有账号的话，把它的接口地址和密钥填在这里，你的 Agent 就可以用它的模型回复。用自己的供应商不扣本站的点数。");
  });
});

const type = (label, value) => fireEvent.change(inMain().getByLabelText(label), { target: { value } });
const keyBox = () => inMain().getByLabelText("密钥");
/** The line over a form that opened with what was typed in it before (its button's word at the end), or null. */
const keptLine = () => document.querySelector(".main-col .kept-draft")?.textContent ?? null;
const providerRow = (name) => inMain().getByText(name, { selector: ".member-body strong" }).closest("li");
const inRow = (name) => within(providerRow(name));
const modelRow = (name) => within(inMain().getByRole("list", { name: "模型列表" })).getByText(name, { selector: "strong" }).closest("li");
const modelNames = () => [...within(inMain().getByRole("list", { name: "模型列表" })).queryAllByRole("listitem")].map((li) => li.querySelector("strong").textContent);
/** Every argument any route was called with, as one string (to find where a key went). */
const sentAnywhere = (api) =>
  JSON.stringify(
    Object.values(api)
      .filter((fn) => fn?.mock)
      .flatMap((fn) => fn.mock.calls),
  );
const occurrences = (text, part) => text.split(part).length - 1;
/** 各接口地址: the button that opens and closes it, its rows, a row by its interface's name, and a row's box. */
const interfacesButton = () => inMain().getByRole("button", { name: /^各接口地址/ });
const interfaceList = () => inMain().queryByRole("list", { name: "各接口地址" });
const interfaceRow = (label) => within(interfaceList()).getByText(label, { selector: "strong" }).closest("li");
const interfaceBox = (label) => within(interfaceRow(label)).getByRole("checkbox", { name: label });
/** Opens 各接口地址 (when closed). */
const openInterfaces = async () => {
  if (interfacesButton().getAttribute("aria-expanded") !== "true") await click(interfacesButton());
};
/** Ticks (or unticks) an interface by its name, 各接口地址 opened first. */
const tickInterface = async (label) => {
  await openInterfaces();
  await click(interfaceBox(label));
};
const NAMES = { openai_chat: "OpenAI Chat Completions", openai_responses: "OpenAI Responses", anthropic: "Anthropic Messages", gemini: "Gemini API" };

// [protocol, typed, stored (null: refused)] — copied as it is from app/service/tests/provider-base-url.test.ts, which
// checks the service's rule (providerBaseUrl) against it: change both together.
const BASE_URL_CASES = [
  ["openai_chat", "https://api.deepseek.com", "https://api.deepseek.com/v1"],
  ["openai_chat", "https://api.deepseek.com/", "https://api.deepseek.com/v1"],
  ["openai_chat", "  https://api.deepseek.com/v1/  ", "https://api.deepseek.com/v1"],
  ["openai_responses", "https://api.openai.com", "https://api.openai.com/v1"],
  ["openai_chat", "https://open.bigmodel.cn/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4"],
  ["openai_chat", "https://ark.cn-beijing.volces.com/api/v3/", "https://ark.cn-beijing.volces.com/api/v3"],
  ["openai_chat", "https://dashscope.aliyuncs.com/compatible-mode/v1", "https://dashscope.aliyuncs.com/compatible-mode/v1"],
  ["openai_chat", "https://example.com/v1/openai", "https://example.com/v1/openai"],
  ["openai_chat", "https://example.com/openai", "https://example.com/openai/v1"],
  ["openai_chat", "https://example.com/v1beta", "https://example.com/v1beta"],
  ["openai_chat", "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/l/endpoints/openapi", "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/l/endpoints/openapi"],
  ["openai_chat", "https://example.com/v1alpha2", "https://example.com/v1alpha2"],
  ["openai_chat", "https://example.com/v1beta1x/", "https://example.com/v1beta1x/v1"],
  ["openai_chat", "https://example.com/v1_2", "https://example.com/v1_2/v1"],
  ["openai_chat", "https://example.com/version1", "https://example.com/version1/v1"],
  ["openai_chat", "https://example.com/v1x2", "https://example.com/v1x2"],
  ["openai_chat", "https://example.com/V1", "https://example.com/V1/v1"],
  ["anthropic", "https://api.anthropic.com", "https://api.anthropic.com/v1"],
  ["anthropic", "https://api.minimax.io/anthropic", "https://api.minimax.io/anthropic/v1"],
  ["anthropic", "https://api.minimax.io/anthropic/v1", "https://api.minimax.io/anthropic/v1"],
  ["gemini", "https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1beta"],
  ["gemini", "https://generativelanguage.googleapis.com/v1", "https://generativelanguage.googleapis.com/v1"],
  ["gemini", "https://generativelanguage.googleapis.com/v1beta/", "https://generativelanguage.googleapis.com/v1beta"],
  ["openai_chat", "https://api.longcat.chat/openai#", "https://api.longcat.chat/openai"],
  ["openai_chat", "https://api.longcat.chat/openai/#", "https://api.longcat.chat/openai"],
  ["gemini", "https://proxy.example.com/google#", "https://proxy.example.com/google"],
  ["anthropic", " https://proxy.example.com/claude# ", "https://proxy.example.com/claude"],
  ["openai_chat", "https://example.com#", "https://example.com"],
  ["openai_chat", "https://example.com/#", "https://example.com"],
  ["openai_chat", "https://API.Example.com:443/v1/?x=1#frag", "https://api.example.com/v1"],
  ["openai_chat", "https://example.com/openai?x=1", "https://example.com/openai/v1"],
  ["openai_chat", "https://example.com:8443/x", "https://example.com:8443/x/v1"],
  ["openai_chat", "https://203.0.113.9", "https://203.0.113.9/v1"],
  ["openai_chat", "http://api.example.com", null],
  ["openai_chat", "https://user:pw@api.example.com", null],
  ["openai_chat", "https://@api.example.com/v1", null],
  ["openai_chat", "https://exa_mple.com/v1", null],
  ["openai_chat", "not a url", null],
  ["openai_chat", "#", null],
  ["openai_chat", "", null],
];

describe("storedBaseUrl (the service's rule, for the preview)", () => {
  it("gives what the service stores, for every case of the shared table", () => {
    for (const [protocol, typed, stored] of BASE_URL_CASES) expect([protocol, typed, storedBaseUrl(protocol, typed)]).toEqual([protocol, typed, stored]);
  });
});

// [typed, the main address stored and whether it is used as typed (null: refused)] — copied as it is from
// app/service/tests/provider-interfaces.test.ts `ROOT_CASES`, which checks the service's `rootUrl` against it: change both together.
const ROOT_CASES = [
  ["https://api.deepseek.com", { url: "https://api.deepseek.com", asTyped: false }],
  ["https://api.deepseek.com/", { url: "https://api.deepseek.com", asTyped: false }],
  ["  https://api.deepseek.com/v1/  ", { url: "https://api.deepseek.com", asTyped: false }],
  ["https://generativelanguage.googleapis.com/v1beta", { url: "https://generativelanguage.googleapis.com", asTyped: false }],
  ["https://open.bigmodel.cn/api/paas/v4", { url: "https://open.bigmodel.cn/api/paas/v4", asTyped: false }],
  ["https://open.bigmodel.cn/api/paas/v4/", { url: "https://open.bigmodel.cn/api/paas/v4", asTyped: false }],
  ["https://example.com/v2", { url: "https://example.com/v2", asTyped: false }],
  ["https://example.com/v1/openai", { url: "https://example.com/v1/openai", asTyped: false }],
  ["https://example.com/v1beta/openai", { url: "https://example.com/v1beta/openai", asTyped: false }],
  ["https://example.com/v1alpha2", { url: "https://example.com/v1alpha2", asTyped: false }],
  ["https://example.com/v1beta1", { url: "https://example.com/v1beta1", asTyped: false }],
  ["https://example.com/v1x2", { url: "https://example.com/v1x2", asTyped: false }],
  ["https://example.com/v1_2", { url: "https://example.com/v1_2", asTyped: false }],
  ["https://example.com/version1", { url: "https://example.com/version1", asTyped: false }],
  ["https://example.com/V1", { url: "https://example.com/V1", asTyped: false }],
  ["https://example.com/v1beta", { url: "https://example.com", asTyped: false }],
  ["https://example.com/openai/v1beta", { url: "https://example.com/openai", asTyped: false }],
  ["https://example.com/v1/v1", { url: "https://example.com/v1", asTyped: false }],
  ["https://example.com/v1beta/openai/v1beta", { url: "https://example.com/v1beta/openai", asTyped: false }],
  ["https://v1", { url: "https://v1", asTyped: false }],
  ["https://v1/v1", { url: "https://v1", asTyped: false }],
  ["https://example.com/team//v1", { url: "https://example.com/team/", asTyped: false }],
  ["https://example.com//v1beta/", { url: "https://example.com/", asTyped: false }],
  ["https://api.longcat.chat/openai#", { url: "https://api.longcat.chat/openai", asTyped: true }],
  ["https://api.longcat.chat/openai/#", { url: "https://api.longcat.chat/openai", asTyped: true }],
  [" https://proxy.example.com/claude# ", { url: "https://proxy.example.com/claude", asTyped: true }],
  ["https://example.com#", { url: "https://example.com", asTyped: true }],
  ["https://example.com/#", { url: "https://example.com", asTyped: true }],
  ["https://example.com/v1#", { url: "https://example.com/v1", asTyped: true }],
  ["https://example.com/v1beta#", { url: "https://example.com/v1beta", asTyped: true }],
  ["https://API.Example.com:443/v1/?x=1#frag", { url: "https://api.example.com", asTyped: false }],
  ["https://example.com/openai?x=1", { url: "https://example.com/openai", asTyped: false }],
  ["https://example.com:8443/x", { url: "https://example.com:8443/x", asTyped: false }],
  ["https://203.0.113.9", { url: "https://203.0.113.9", asTyped: false }],
  ["http://api.example.com", null],
  ["https://user:pw@api.example.com", null],
  ["https://@api.example.com/v1", null],
  ["https://exa_mple.com/v1", null],
  ["not a url", null],
  ["#", null],
  ["", null],
];

describe("rootAddress and derivedAddress (the service's rootUrl and derivedBaseUrl, for each interface's preview)", () => {
  it("rootAddress gives the main address the service stores, for every case of the shared table", () => {
    for (const [typed, main] of ROOT_CASES) expect([typed, rootAddress(typed)]).toEqual([typed, main]);
  });

  it("derivedAddress: as typed or naming a version, the main address itself; else the interface's version after it", () => {
    expect(derivedAddress("https://relay.example", false, "openai_chat")).toBe("https://relay.example/v1");
    expect(derivedAddress("https://relay.example", false, "anthropic")).toBe("https://relay.example/v1");
    expect(derivedAddress("https://relay.example", false, "gemini")).toBe("https://relay.example/v1beta");
    expect(derivedAddress("https://example.com/team/", false, "openai_responses")).toBe("https://example.com/team//v1");
    expect(derivedAddress("https://open.bigmodel.cn/api/paas/v4", false, "gemini")).toBe("https://open.bigmodel.cn/api/paas/v4");
    expect(derivedAddress("https://api.longcat.chat/openai", true, "gemini")).toBe("https://api.longcat.chat/openai");
    expect(derivedAddress("https://example.com/V1", false, "openai_chat")).toBe("https://example.com/V1/v1");
  });
});

describe("the settings entries", () => {
  it("Settings lists 模型供应商 and 用量与余额; each opens its own section", async () => {
    await openApp({ sync: () => syncOf([]), api: { listProviders: vi.fn(async () => ({ providers: [] })), getUsage: vi.fn(() => new Promise(() => {})) } });
    await goSettings();
    expect([...document.querySelectorAll(".list-col .row-name")].map((x) => x.textContent)).toEqual(["我的资料", "模型供应商", "用量与余额", "别人怎么用我的 Agent", "记忆宫殿", "拉黑", "服务条款", "隐私政策", "联系我们"]);
    await click(settingsRow("模型供应商"));
    expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("模型供应商");
    await click(settingsRow("用量与余额"));
    expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("用量与余额");
    await click(settingsRow("我的资料"));
    expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("我的资料");
  });

  it("the Agent form's 添加模型供应商 lands on this section", async () => {
    const empty = { siteModels: [], providerDefaults: MODELS.providerDefaults };
    await openApp({
      sync: () => syncOf([]),
      api: { getModels: vi.fn(async () => empty), listProviders: vi.fn(async () => ({ providers: [] })), getUsage: vi.fn(async () => ({})) },
      handlers: { models: () => empty },
    });
    fireEvent.click(rail(/^Agent/));
    await flush();
    await click(within(document.querySelector(".list-col")).getByRole("button", { name: "创建 Agent" }));
    await click(inMain().getByRole("button", { name: "添加模型供应商" }));
    expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("模型供应商");
    expect(mainText()).toContain("还没有添加模型供应商");
  });
});

describe("the provider list", () => {
  it("shows the same mark as the rail from the main address, then an interface's, then the name", async () => {
    const providers = [
      providerOf(P1, { name: "我的 OpenAI", baseUrl: "https://api.groq.com/openai/v1", endpoints: [{ protocol: "openai_chat", baseUrl: "https://openrouter.ai/api/v1" }] }),
      providerOf(P2, { name: "Groq", endpoints: [{ protocol: "openai_chat", baseUrl: "https://openrouter.ai/api/v1" }] }),
      providerOf("00000000-0000-4000-8000-0000000000e3", { name: "我的：零一万物" }),
      providerOf("00000000-0000-4000-8000-0000000000e4", { name: "我的中转站" }),
    ];
    await openProviders({ providers });
    const mark = (name) => providerRow(name).querySelector("strong .model-brand");
    expect(mark("我的 OpenAI").dataset.brand).toBe("groq");
    expect(mark("Groq").dataset.brand).toBe("openrouter");
    expect(mark("我的：零一万物").dataset.brand).toBe("yi");
    expect(mark("我的中转站")).toBeNull();
  });

  it("shows each provider's name, interface type, address, the key's last four characters and its models", async () => {
    const second = providerOf(P2, { name: "Gemini", protocol: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", keyLast4: "wxyz", models: [] });
    await openProviders({ providers: [providerOf(), second] });
    const first = providerRow("我的 OpenAI").textContent;
    expect(first).toContain("OpenAI Chat Completions");
    expect(first).toContain("https://api.example.com/v1");
    expect(first).toContain("…abcd");
    expect(first).toContain("3 个模型");
    const gemini = providerRow("Gemini").textContent;
    expect(gemini).toContain("Gemini API");
    expect(gemini).toContain("…wxyz");
    expect(gemini).toContain("还没有模型");
  });

  it("offers no more than 10 providers", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => providerOf(`00000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`, { name: `P${i}` }));
    await openProviders({ providers: ten });
    expect(inMain().getByRole("button", { name: /添加供应商/ }).disabled).toBe(true);
    expect(mainText()).toContain("最多只能添加 10 个模型供应商");
  });

  it("says when the list cannot be read, and reads it again on 重试", async () => {
    const listProviders = vi.fn(async () => {
      throw apiError(503, "busy");
    });
    await openProviders({ api: { listProviders } });
    expect(mainText()).toContain("没能读取你的模型供应商");
    listProviders.mockResolvedValueOnce({ providers: [providerOf()] });
    await click(inMain().getByRole("button", { name: "重试" }));
    expect(providerRow("我的 OpenAI")).toBeTruthy();
  });
});

describe("adding a provider", () => {
  /** The form filled in, the interface `protocol` ticked by hand (none: nothing ticked). */
  const fillNew = async ({ protocol = "anthropic", baseUrl = "https://api.anthropic.com/v1", key = KEY } = {}) => {
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    type("名称", " 我的 Claude ");
    type("地址", baseUrl);
    fireEvent.change(keyBox(), { target: { value: key } });
    if (protocol) await tickInterface(NAMES[protocol]);
  };

  it("offers the four interfaces by their common names under 各接口地址, and says the conversations go to the provider", async () => {
    await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    expect(inMain().queryByLabelText("接口类型")).toBeNull();
    await openInterfaces();
    expect([...interfaceList().querySelectorAll("li strong")].map((s) => s.textContent)).toEqual(["OpenAI Chat Completions", "OpenAI Responses", "Anthropic Messages", "Gemini API"]);
    expect(mainText()).toContain("你和选用这个供应商模型的 Agent 的对话内容，包括发给 Agent 的图片、录音和文件，会发送给这个供应商");
    expect(mainText()).toContain("https://");
  });

  it("the privacy notice is inside form.page-body, so it stops at the fields' width", async () => {
    await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    const form = inMain().getByLabelText("地址").closest("form");
    expect(form.classList.contains("page-body")).toBe(true);
    const notice = [...form.querySelectorAll(".notice")].find((n) => n.textContent.includes("会发送给这个供应商"));
    expect(notice.closest("form.page-body")).toBe(form);
  });

  it("sends the key once, empties the field as soon as the request is sent, and never shows it again", async () => {
    const pending = deferred();
    const createProvider = vi.fn(() => pending.promise);
    const app = await openProviders({ providers: [], api: { createProvider } });
    await fillNew();
    const box = keyBox();
    expect(box.type).toBe("password");
    expect(box.getAttribute("autocomplete")).toBe("new-password");
    // Typed, it lives only in the input: never in an attribute or anywhere else on the page.
    expect(box.value).toBe(KEY);
    expect(document.documentElement.outerHTML).not.toContain(KEY);
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(createProvider).toHaveBeenCalledTimes(1);
    expect(createProvider).toHaveBeenCalledWith({
      name: "我的 Claude",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: KEY,
      interfaces: ["anthropic"],
    });
    // Sent: the field is empty before the answer comes.
    expect(keyBox().value).toBe("");
    expect(inMain().getByRole("button", { name: "保存中…" }).disabled).toBe(true);
    await act(async () => pending.resolve(stored(P2, createProvider.mock.calls[0][0], "6789")));
    await flush();
    // Saved: the form now edits the new provider, the key shows as its last four characters only.
    expect(mainText()).toContain("已添加");
    expect(keyBox().value).toBe("");
    expect(mainText()).toContain("…6789");
    expect(document.documentElement.outerHTML).not.toContain(KEY);
    // Once per request: the first save's detection (design §11: a tick by hand does not skip it), and the save.
    expect(app.api.detectInterfaces).toHaveBeenCalledTimes(1);
    expect(occurrences(sentAnywhere(app.api), KEY)).toBe(2);
    await click(within(dialog()).getByRole("button", { name: "关闭" }));
    await click(inMain().getByRole("button", { name: /返回/ }));
    expect(providerRow("我的 Claude").textContent).toContain("…6789");
    expect(document.documentElement.outerHTML).not.toContain(KEY);
  });

  it("a refusal keeps the form but not the key: it asks for the key again", async () => {
    const createProvider = vi.fn(async () => {
      throw apiError(409, "name_taken");
    });
    await openProviders({ providers: [], api: { createProvider } });
    await fillNew();
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(createProvider).toHaveBeenCalledTimes(1);
    expect(screen.getByText("你已经有一个同名的供应商了，请换个名称。")).toBeTruthy();
    expect(inMain().getByLabelText("名称").value).toBe(" 我的 Claude ");
    expect(keyBox().value).toBe("");
    expect(mainText()).toContain("刚才填写的密钥已经清空，请重新填写");
    expect(document.documentElement.outerHTML).not.toContain(KEY);
  });

  it("checks the fields before any request: an https address, a key, a name", async () => {
    const app = await openProviders({ providers: [] });
    await fillNew({ baseUrl: "http://api.example.com/v1", key: "" });
    type("名称", "");
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(mainText()).toContain("请填写名称");
    expect(mainText()).toContain("接口地址需要以 https:// 开头");
    expect(mainText()).toContain("请填写密钥");
    type("地址", "https://user:pw@api.example.com/v1");
    fireEvent.change(keyBox(), { target: { value: "short" } });
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(mainText()).toContain("接口地址里不能包含用户名或密码");
    expect(mainText()).toContain("密钥需要是 8 到 1000 个字符");
    expect(app.api.createProvider).not.toHaveBeenCalled();
  });

  it("ticking uses the one address shown for the interface and a missing interface still takes an address by hand", async () => {
    await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    type("地址", "https://api.deepseek.com/anthropic");
    await openInterfaces();
    const chat = interfaceRow(NAMES.openai_chat);
    expect(chat.textContent).not.toContain("跟随主地址");
    expect(chat.textContent).not.toContain("/anthropic/");
    expect(occurrences(chat.textContent, "https://api.deepseek.com/v1")).toBe(1);
    await tickInterface(NAMES.openai_chat);
    expect(inMain().getByLabelText("OpenAI Chat Completions 的地址").value).toBe("https://api.deepseek.com/v1");
    expect(chat.querySelector(".interface-address").textContent).toBe("https://api.deepseek.com/v1/chat/completions");

    const gemini = interfaceRow(NAMES.gemini);
    expect(gemini.textContent).toContain("这家没有这个接口");
    expect(gemini.textContent).not.toContain("https://");
    await tickInterface(NAMES.gemini);
    expect(interfaceBox(NAMES.gemini).checked).toBe(true);
    // A tick alone cannot supply an address the vendor does not list. Keep the explanation until the owner fills one in.
    expect(gemini.textContent).toContain("这家没有这个接口");
    expect(gemini.textContent).not.toContain("https://");
    await click(within(gemini).getByRole("button", { name: "填写：Gemini API" }));
    type("Gemini API 的地址", "https://relay.example/google#");
    await flush();
    expect(gemini.textContent).not.toContain("这家没有这个接口");
    expect(gemini.querySelector(".interface-address").textContent).toBe("https://relay.example/google/models/<模型>:streamGenerateContent");
  });

  it("each unticked interface shows the vendor's own destination, and follows the main address only on an unknown host", async () => {
    const app = await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    const help = () => document.getElementById(inMain().getByLabelText("地址").getAttribute("aria-describedby")).textContent;
    expect(help()).toBe("https:// 开头；末尾加 # 表示原样使用");
    await openInterfaces();
    /** The one destination under the box, including the path the service adds for a reply. */
    const where = (protocol) => interfaceRow(NAMES[protocol]).querySelector(".interface-address").textContent;
    expect(where("openai_chat")).toBe("跟随主地址");
    const as = async (address, expected) => {
      type("地址", address);
      await flush();
      const seen = Object.fromEntries(Object.keys(expected).map((p) => [p, where(p)]));
      expect([address, seen]).toEqual([address, expected]);
    };
    await as("https://api.deepseek.com/", {
      openai_chat: "官方地址 · https://api.deepseek.com/v1/chat/completions",
      openai_responses: "官方地址 · https://api.deepseek.com/v1/responses",
      anthropic: "官方地址 · https://api.deepseek.com/anthropic/v1/messages",
      gemini: "这家没有这个接口",
    });
    await as("https://generativelanguage.googleapis.com/v1beta", {
      openai_chat: "官方地址 · https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
      gemini: "官方地址 · https://generativelanguage.googleapis.com/v1beta/models/<模型>:streamGenerateContent",
    });
    await as("https://open.bigmodel.cn/api/paas/v4", {
      openai_chat: "官方地址 · https://open.bigmodel.cn/api/paas/v4/chat/completions",
      anthropic: "官方地址 · https://open.bigmodel.cn/api/anthropic/v1/messages",
    });
    await as("https://api.longcat.chat/openai#", {
      openai_chat: "跟随主地址 · https://api.longcat.chat/openai/chat/completions",
      gemini: "跟随主地址 · https://api.longcat.chat/openai/models/<模型>:streamGenerateContent",
    });
    // Not an address the service takes: no address under any row, and saving says the address is wrong.
    await as("https://exa_mple.com/v1", { openai_chat: "跟随主地址", gemini: "跟随主地址" });
    await as("http://api.example.com", { openai_chat: "跟随主地址" });
    type("名称", "x");
    fireEvent.change(keyBox(), { target: { value: KEY } });
    await click(interfaceBox("OpenAI Chat Completions"));
    type("地址", "https://exa_mple.com/v1");
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(mainText()).toContain("接口地址的格式不对");
    expect(app.api.createProvider).not.toHaveBeenCalled();
    // What is sent is what was typed (trimmed): the service applies the rule itself.
    type("地址", " https://api.deepseek.com ");
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(app.api.createProvider.mock.calls[0][0].baseUrl).toBe("https://api.deepseek.com");
  });

  it("create mode is step one: only the connection fields, one line about models, and 保存并选择模型 (no model controls)", async () => {
    await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    for (const label of ["名称", "地址", "密钥"]) expect(inMain().getByLabelText(label)).toBeTruthy();
    expect(inMain().queryByLabelText("接口类型")).toBeNull();
    expect(inMain().getByRole("button", { name: "检测接口" })).toBeTruthy();
    expect(mainText()).toContain("保存后从供应商的模型列表里挑选模型。");
    expect(mainText()).toContain("你和选用这个供应商模型的 Agent 的对话内容");
    expect(inMain().getByRole("button", { name: "取消" })).toBeTruthy();
    expect(inMain().getByRole("button", { name: "保存并选择模型" })).toBeTruthy();
    expect(inMain().queryByRole("button", { name: "保存" })).toBeNull();
    expect(inMain().queryByRole("button", { name: "添加模型" })).toBeNull();
    expect(inMain().queryByRole("button", { name: "同步模型" })).toBeNull();
    expect(inMain().queryByLabelText("模型名称")).toBeNull();
    expect(inMain().queryByRole("heading", { name: "模型" })).toBeNull();
    expect(mainText()).not.toContain("还没有模型");
    expect(mainText()).not.toContain("手动添加");
  });

  it("a successful create lands in edit mode with the notice and the 同步模型 dialog open", async () => {
    const listProviderModels = vi.fn(async () => ({ ok: true, listed: [{ name: "m-1", vision: false, pdf: false, reasoning: false, chat: true, known: false, added: false }] }));
    const app = await openProviders({ providers: [], api: { listProviderModels } });
    await fillNew();
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(app.api.createProvider.mock.calls[0][0]).not.toHaveProperty("models");
    expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("编辑 我的 Claude");
    expect(mainText()).toContain("已添加。请选择要使用的模型。");
    expect(dialog().querySelector(".modal-head h2").textContent).toBe("我的 Claude 的模型（1）");
    expect(listProviderModels).toHaveBeenCalledWith(P2);
  });

  it("a create followed by a failing list request: the failure and the by-hand sentence are in the dialog, and adding by hand works", async () => {
    const listProviderModels = vi.fn(async () => ({ ok: false, error: "provider_unavailable" }));
    const app = await openProviders({ providers: [], api: { listProviderModels } });
    await fillNew();
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(mainText()).toContain("已添加。请选择要使用的模型。");
    expect(within(dialog()).getByRole("alert").textContent).toBe("没能从供应商得到回答。请检查接口地址，稍后再试。");
    expect(dialog().textContent).toContain("有的供应商不提供模型列表。关闭这个窗口后，可以在下面手动添加模型。");
    await click(within(dialog()).getByRole("button", { name: "完成" }));
    expect(dialog()).toBeNull();
    // Edit mode: the manual path (moved here from the old create form) saves the model.
    type("模型名称", "claude-x");
    await click(inMain().getByRole("button", { name: "添加模型" }));
    expect(modelNames()).toEqual(["claude-x"]);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P2, { models: [{ name: "claude-x" }] });
    expect(toastText()).toBe("供应商已保存");
  });

  it("closing the dialog with no model chosen leaves the edit page saying there is no model yet, with 同步模型 beside it", async () => {
    const listProviderModels = vi.fn(async () => ({ ok: true, listed: [] }));
    await openProviders({ providers: [], api: { listProviderModels } });
    await fillNew();
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    await click(within(dialog()).getByRole("button", { name: "关闭" }));
    expect(dialog()).toBeNull();
    expect(mainText()).toContain("还没有模型。Agent 需要至少一个模型才能使用这个供应商。");
    expect(inMain().getAllByRole("button", { name: "同步模型" })).toHaveLength(1);
    await click(inMain().getByRole("button", { name: "同步模型" }));
    expect(dialog()).not.toBeNull();
    expect(listProviderModels).toHaveBeenCalledTimes(2);
  });
});

describe("editing a provider", () => {
  const openEdit = async (options) => {
    const app = await openProviders(options);
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    return app;
  };

  it("the preview shows the saved address as it is stored (never rewritten); an edited one as the service will store it", async () => {
    await openEdit({ providers: [providerOf(P1, { baseUrl: "https://api.deepseek.com" })] });
    await openInterfaces();
    const preview = () => interfaceRow("OpenAI Chat Completions").querySelector(".interface-address").textContent;
    expect(preview()).toBe("跟随主地址 · https://api.deepseek.com/chat/completions");
    type("地址", "https://api.deepseek.com/");
    await flush();
    expect(preview()).toBe("跟随主地址 · https://api.deepseek.com/v1/chat/completions");
  });

  it("names its interfaces under 各接口地址 (no type to choose) and the saved key as its last four characters, never filled in", async () => {
    await openEdit();
    expect(inMain().queryByLabelText("接口类型")).toBeNull();
    expect(interfacesButton().textContent).toBe("各接口地址 OpenAI Chat Completions");
    expect(keyBox().value).toBe("");
    expect(document.getElementById(keyBox().getAttribute("aria-describedby")).textContent).toBe("留空保持 …abcd");
  });

  it("without a key the key is left out: only what changed is sent", async () => {
    const app = await openEdit();
    type("名称", "工作用");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { name: "工作用" });
    expect(app.api.patchProvider.mock.calls[0][1]).not.toHaveProperty("apiKey");
    expect(toastText()).toBe("供应商已保存");
    expect(providerRow("工作用")).toBeTruthy();
  });

  it("another path on the same address needs no key", async () => {
    const app = await openEdit();
    type("地址", "https://API.example.com:443/v2");
    expect(mainText()).not.toContain("接口地址换了域名");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { baseUrl: "https://API.example.com:443/v2" });
  });

  it("another address asks for the key again; left empty, the save goes and the service decides: its key_required is the same one sentence at the key, then the key is sent", async () => {
    const KEY_AGAIN = "接口地址换了域名，需要重新填写密钥。";
    const keyMessage = () => document.getElementById(keyBox().getAttribute("aria-describedby")).textContent;
    const patchProvider = vi.fn(async (_id, patch) => {
      const { apiKey, ...rest } = patch;
      return { ...providerOf(), ...rest, ...(apiKey ? { keyLast4: apiKey.slice(-4) } : {}) };
    });
    patchProvider.mockRejectedValueOnce(apiError(400, "key_required"));
    await openEdit({ api: { patchProvider } });
    type("地址", "https://other.example.com/v1");
    expect(keyMessage()).toBe(KEY_AGAIN);
    expect(keyBox().getAttribute("aria-invalid")).toBeNull();
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchProvider).toHaveBeenCalledWith(P1, { baseUrl: "https://other.example.com/v1" });
    expect(keyBox().getAttribute("aria-invalid")).toBe("true");
    expect(keyMessage()).toBe(KEY_AGAIN);
    expect(occurrences(mainText(), KEY_AGAIN)).toBe(1);
    expect(toastText()).toBeNull();
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchProvider).toHaveBeenLastCalledWith(P1, { baseUrl: "https://other.example.com/v1", apiKey: NEW_KEY });
    expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
    expect(providerRow("我的 OpenAI").textContent).toContain("…9876");
  });

  it("an address the saved key was entered for before (not among the addresses shown): the service takes it without a key, and so does the page", async () => {
    const app = await openEdit();
    type("地址", "https://earlier.example.com/v1");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { baseUrl: "https://earlier.example.com/v1" });
    expect(toastText()).toBe("供应商已保存");
  });

});

describe("a refused save that carried a new key", () => {
  const KEY_NOT_SAVED = "上次填写的密钥没有保存，请重新填写；如果不想更换，点“保留原密钥”。";
  const save = () => click(inMain().getByRole("button", { name: "保存" }));
  const keyMessage = () => document.getElementById(keyBox().getAttribute("aria-describedby"))?.textContent;
  /** Edits the provider; the first save is refused (busy), the next ones answer as the service would. */
  const openRefusingOnce = async () => {
    const patchProvider = vi.fn(async (_id, patch) => {
      const { apiKey, ...rest } = patch;
      return { ...providerOf(), ...rest, ...(apiKey ? { keyLast4: apiKey.slice(-4) } : {}) };
    });
    patchProvider.mockRejectedValueOnce(apiError(503, "busy"));
    await openProviders({ api: { patchProvider } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    return patchProvider;
  };

  it("key only: the field is emptied once sent; saving again sends nothing and points at the key until it is typed again", async () => {
    // focusInvalid moves the focus on the next frame: here, at once.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 0;
    });
    const patchProvider = await openRefusingOnce();
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(patchProvider).toHaveBeenCalledWith(P1, { apiKey: NEW_KEY });
    expect(keyBox().value).toBe("");
    expect(mainText()).toContain("服务现在有点忙，请稍后再试。");
    expect(keyBox().getAttribute("aria-invalid")).toBe("true");
    expect(keyMessage()).toBe(KEY_NOT_SAVED);
    expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);

    // Saving again: no request, no "saved", still in the form, the key field focused with its message.
    keyBox().blur();
    expect(document.activeElement).not.toBe(keyBox());
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(toastText()).toBeNull();
    expect(document.activeElement).toBe(keyBox());
    expect(keyMessage()).toBe(KEY_NOT_SAVED);

    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    expect(inMain().queryByRole("button", { name: "保留原密钥" })).toBeNull();
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(2);
    expect(patchProvider).toHaveBeenLastCalledWith(P1, { apiKey: NEW_KEY });
    expect(toastText()).toBe("供应商已保存");
    expect(providerRow("我的 OpenAI").textContent).toContain("…9876");
  });

  it("key plus a name change: the same rule; 保留原密钥 saves the other changes without the key", async () => {
    const patchProvider = await openRefusingOnce();
    type("名称", "工作用");
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await save();
    expect(patchProvider).toHaveBeenCalledWith(P1, { name: "工作用", apiKey: NEW_KEY });
    expect(keyMessage()).toBe(KEY_NOT_SAVED);
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(toastText()).toBeNull();

    await click(inMain().getByRole("button", { name: "保留原密钥" }));
    expect(keyBox().getAttribute("aria-invalid")).toBeNull();
    expect(mainText()).not.toContain(KEY_NOT_SAVED);
    expect(mainText()).toContain("留空保持 …abcd");
    expect(document.activeElement).toBe(keyBox());
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(2);
    expect(patchProvider).toHaveBeenLastCalledWith(P1, { name: "工作用" });
    expect(patchProvider.mock.calls[1][1]).not.toHaveProperty("apiKey");
    expect(toastText()).toBe("供应商已保存");
    expect(providerRow("工作用").textContent).toContain("…abcd");
  });

  it("保留原密钥 with nothing else changed sends nothing, goes back and says the saved key was kept", async () => {
    const patchProvider = await openRefusingOnce();
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    await click(inMain().getByRole("button", { name: "保留原密钥" }));
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(toastText()).toBe("没有改动，原来的密钥保持不变");
    expect(providerRow("我的 OpenAI").textContent).toContain("…abcd");
  });

  it("a form with nothing changed (no key refused) still goes back quietly", async () => {
    const patchProvider = await openRefusingOnce();
    await save();
    expect(patchProvider).not.toHaveBeenCalled();
    expect(toastText()).toBeNull();
    expect(providerRow("我的 OpenAI").textContent).toContain("…abcd");
  });

  it("an address on another origin: the key's sentence first; 保留原密钥 is still offered (the service decides whether the saved key may go there)", async () => {
    const patchProvider = await openRefusingOnce();
    type("地址", "https://other.example.com/v1");
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(keyMessage()).toBe(KEY_NOT_SAVED);
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    await click(inMain().getByRole("button", { name: "保留原密钥" }));
    expect(keyMessage()).toBe("接口地址换了域名，需要重新填写密钥。");
    await save();
    expect(patchProvider).toHaveBeenLastCalledWith(P1, { baseUrl: "https://other.example.com/v1" });
  });
});

describe("a connection test result never outlives what it tested", () => {
  /** What the 测试 of the OpenAI Chat row shows in its row (a refusal notice elsewhere in the form is not it). */
  const result = () => interfaceList()?.querySelector("li")?.querySelector('[role="status"], [role="alert"]') ?? null;
  const testChat = async () => {
    await openInterfaces();
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
  };
  const openTested = async () => {
    await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await testChat();
    expect(result().textContent).toBe("用 gpt-x 发了一句话，用时 0.8 秒");
  };

  it("is cleared when the address is edited", async () => {
    await openTested();
    type("地址", "https://api.example.com/v2");
    await flush();
    expect(result()).toBeNull();
  });

  it("is cleared when the key is edited", async () => {
    await openTested();
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await flush();
    expect(result()).toBeNull();
  });

  it("is cleared when the provider is saved, also when that save is refused", async () => {
    const patchProvider = vi.fn(async () => {
      throw apiError(503, "busy");
    });
    await openProviders({ api: { patchProvider } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await testChat();
    expect(result().textContent).toBe("用 gpt-x 发了一句话，用时 0.8 秒");
    type("名称", "工作用");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(result()).toBeNull();
  });

  it("an answer that arrives after the address was edited is not shown", async () => {
    const pending = deferred();
    await openProviders({ api: { testProvider: vi.fn(() => pending.promise) } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await testChat();
    type("地址", "https://api.example.com/v2");
    await act(async () => pending.resolve({ ok: true }));
    await flush();
    expect(result()).toBeNull();
  });
});

describe("the models of a provider", () => {
  const openEdit = async (options) => {
    const app = await openProviders(options);
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    return app;
  };

  it("adds and removes models; 高级 sets what each can do and its context; only the changed list is sent", async () => {
    const app = await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny"]);
    expect(modelRow("tiny").textContent).toContain("上下文太小");
    // A model whose brand is known (gpt-x) shows its mark before the name; one that is not (plain) the generic mark.
    expect(modelRow("gpt-x").querySelector("strong .lab-logo").dataset.brand).toBe("openai");
    expect(modelRow("plain").querySelector("strong .lab-logo").dataset.brand).toBe("generic");
    await click(within(modelRow("tiny")).getByRole("button", { name: /移除/ }));
    type("模型名称", "  vision-1 ");
    fireEvent.keyDown(inMain().getByLabelText("模型名称"), { key: "Enter" });
    await flush();
    expect(modelNames()).toEqual(["gpt-x", "plain", "vision-1"]);
    expect(inMain().getByLabelText("模型名称").value).toBe("");
    type("模型名称", "plain");
    await click(inMain().getByRole("button", { name: "添加模型" }));
    expect(mainText()).toContain("列表里已经有这个模型了");

    const advanced = within(modelRow("vision-1")).getByRole("button", { name: /高级/ });
    expect(advanced.getAttribute("aria-expanded")).toBe("false");
    await click(advanced);
    expect(advanced.getAttribute("aria-expanded")).toBe("true");
    const panel = within(modelRow("vision-1"));
    // The output limit every call gets, from /api/models: a context not above it cannot be used.
    expect(modelRow("vision-1").textContent).toContain("2,048");
    fireEvent.change(panel.getByLabelText(/能看图片/), { target: { value: "true" } });
    fireEvent.change(panel.getByLabelText(/能直接读 PDF/), { target: { value: "true" } });
    fireEvent.change(panel.getByLabelText("上下文容量"), { target: { value: "500" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    expect(mainText()).toContain("上下文容量需要是 1000 到 2000000 之间的整数");
    fireEvent.change(panel.getByLabelText("上下文容量"), { target: { value: "128,000" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 },
        { name: "vision-1", vision: true, pdf: true, contextTokens: 128000 },
      ],
    });
  });

  it("shows an automatic window in the empty field and saves only a number the owner typed", async () => {
    const model = { name: "plain", vision: false, pdf: false, reasoning: false };
    const app = await openProviders({ providers: [providerOf(P1, { models: [{ ...model, effectiveContextTokens: 131000 }] })] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const row = within(modelRow("plain"));
    expect(modelRow("plain").textContent).toContain("上下文 131,000");
    await click(row.getByRole("button", { name: /高级/ }));
    const field = row.getByLabelText("上下文容量");
    expect(field.value).toBe("");
    expect(field.placeholder).toBe("131000");
    fireEvent.change(field, { target: { value: "16000" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { models: [{ ...model, contextTokens: 16000 }] });
  });

  it("clearing a saved window previews the size saving will take (the model's own), not the general default", async () => {
    const model = { name: "plain", vision: false, pdf: false, reasoning: false };
    const app = await openProviders({ providers: [providerOf(P1, { models: [{ ...model, contextTokens: 16000, effectiveContextTokens: 16000, automaticContextTokens: 200000 }] })] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const row = within(modelRow("plain"));
    await click(row.getByRole("button", { name: /高级/ }));
    const field = row.getByLabelText("上下文容量");
    expect(field.value).toBe("16000");
    fireEvent.change(field, { target: { value: "" } });
    expect(modelRow("plain").textContent).toContain("上下文 200,000（自动）");
    expect(modelRow("plain").textContent).toContain("当前为 200,000");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { models: [model] });
  });

  it("a model's 高级 button says whether its panel is open: 高级 closed, 收起 open, with aria-expanded and its panel", async () => {
    await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const row = () => within(modelRow("plain"));
    const button = row().getByRole("button", { name: /高级/ });
    expect(button.textContent).toBe("高级");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(button.hasAttribute("aria-controls")).toBe(false);
    expect(row().queryByLabelText("上下文容量")).toBeNull();
    await click(button);
    const open = row().getByRole("button", { name: /收起/ });
    expect(open.textContent).toBe("收起");
    expect(open.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(open.getAttribute("aria-controls"))).toBe(row().getByLabelText("上下文容量").closest("div[id]"));
    await click(open);
    const closed = row().getByRole("button", { name: /高级/ });
    expect(closed.textContent).toBe("高级");
    expect(closed.getAttribute("aria-expanded")).toBe("false");
    expect(row().queryByLabelText("上下文容量")).toBeNull();
  });

  it("同步模型 and each interface's 测试 wait until a new address, key or interface is saved", async () => {
    await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    expect(inMain().queryByRole("button", { name: "从供应商读取" })).toBeNull();
    await openInterfaces();
    expect(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }).disabled).toBe(false);
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await flush();
    expect(inMain().getByRole("button", { name: "同步模型" }).disabled).toBe(true);
    expect(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }).disabled).toBe(true);
    expect(mainText()).toContain("请先保存新的接口地址或密钥，再测试连接或同步模型。");
    fireEvent.change(keyBox(), { target: { value: "" } });
    await flush();
    expect(inMain().getByRole("button", { name: "同步模型" }).disabled).toBe(false);
    // A tick not saved yet holds them too.
    await click(interfaceBox("Anthropic Messages"));
    expect(inMain().getByRole("button", { name: "同步模型" }).disabled).toBe(true);
    expect(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }).disabled).toBe(true);
  });

  it("添加模型 with the name box empty says 请填写模型名称, and that does not stop 保存", async () => {
    const app = await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await click(inMain().getByRole("button", { name: "添加模型" }));
    expect(mainText()).toContain("请填写模型名称");
    type("名称", "工作用");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { name: "工作用" });
    expect(toastText()).toBe("供应商已保存");
  });

  it("会用工具（查聊天记录、看文件） tells the mark's story: unknown (no tools in its entry) is the indeterminate box with a helper, one click makes it true, a model marked false is unticked; saving an untouched unknown keeps it unknown", async () => {
    const marked = providerOf(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, tools: false },
      ],
    });
    const app = await openProviders({ providers: [marked] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const box = (name) => within(modelRow(name)).getByLabelText("会用工具（查聊天记录、看文件）");
    for (const name of ["gpt-x", "plain"]) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    // Unknown reads as the native mixed state (a screen reader says "mixed"), not as ticked; a model that says false is unticked.
    expect([box("gpt-x").checked, box("plain").checked]).toEqual([false, false]);
    expect([box("gpt-x").indeterminate, box("plain").indeterminate]).toEqual([true, false]);
    const HELPER = "还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。";
    expect(within(modelRow("gpt-x")).getByText(HELPER)).toBeTruthy();
    expect(box("gpt-x").getAttribute("aria-describedby")).toBe(within(modelRow("gpt-x")).getByText(HELPER).id);
    expect(within(modelRow("plain")).queryByText(HELPER)).toBeNull();
    // One click makes either a fact; the helper goes with the doubt.
    fireEvent.click(box("gpt-x"));
    fireEvent.click(box("plain"));
    await flush();
    expect([box("gpt-x").checked, box("plain").checked]).toEqual([true, true]);
    expect([box("gpt-x").indeterminate, box("plain").indeterminate]).toEqual([false, false]);
    expect(within(modelRow("gpt-x")).queryByText(HELPER)).toBeNull();
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000, tools: true },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, tools: true },
      ],
    });
    // As saved: the form, opened again, holds what the service answered.
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    for (const name of ["gpt-x", "plain"]) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    expect([box("gpt-x").checked, box("plain").checked]).toEqual([true, true]);
  });

  it("会用工具 when the catalogue reports the model: still the mixed box (nothing is stored), another helper, the 工具 mark on its row; saved untouched it sends neither tools nor reportedTools; a stored false is unticked and unmarked whatever is reported", async () => {
    const reported = providerOf(P1, {
      models: [
        { name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000, reportedTools: true },
        { name: "qwen-plus", vision: false, pdf: false, reasoning: true, contextTokens: 64000, tools: false, reportedTools: true },
        { name: "qwen-vl-max", vision: true, pdf: false, reasoning: false, contextTokens: 64000, tools: true, reportedTools: true },
        { name: "house-blend", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "qwen-omni-turbo", vision: true, pdf: false, reasoning: false, contextTokens: 64000, reportedTools: true, audioIn: true, videoIn: true, audioOut: true },
      ],
    });
    const app = await openProviders({ providers: [reported] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const names = ["deepseek-chat", "qwen-plus", "qwen-vl-max", "house-blend", "qwen-omni-turbo"];
    const marks = (name) => [...modelRow(name).querySelectorAll(".model-mark")].map((m) => m.querySelector(".model-mark-text")?.textContent ?? m.textContent);
    expect(names.map(marks)).toEqual([["工具"], ["思考"], ["看图", "工具"], [], ["看图", "工具", "听语音"]]);
    const box = (name) => within(modelRow(name)).getByLabelText("会用工具（查聊天记录、看文件）");
    for (const name of names) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    expect(names.map((name) => [box(name).checked, box(name).indeterminate])).toEqual([[false, true], [false, false], [true, false], [false, true], [false, true]]);
    const REPORTED = "资料显示它会用工具，会先让它试着用。确定不会就点一下取消。";
    const UNKNOWN = "还不确定，会先让它试着用。确定会用就勾上，确定不会就取消。";
    const helper = (name) => [REPORTED, UNKNOWN].filter((text) => within(modelRow(name)).queryByText(text));
    expect(names.map(helper)).toEqual([[REPORTED], [], [], [UNKNOWN], [REPORTED]]);
    expect(box("deepseek-chat").getAttribute("aria-describedby")).toBe(within(modelRow("deepseek-chat")).getByText(REPORTED).id);
    // Another change, the boxes left alone: nothing of tools is sent — not for the unknown ones, not the stored false and true the
    // form loaded (the service keeps what it has, also what it learned since this page was read) — and never what the catalogue reports.
    fireEvent.change(within(modelRow("house-blend")).getByLabelText(/能看图片/), { target: { value: "true" } });
    await flush();
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "qwen-plus", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "qwen-vl-max", vision: true, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "house-blend", vision: true, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "qwen-omni-turbo", vision: true, pdf: false, reasoning: false, contextTokens: 64000 },
      ],
    });
    expect(JSON.stringify(app.api.patchProvider.mock.calls)).not.toMatch(/tools|reportedTools|audioIn|videoIn|audioOut/);
  });

  it("会用工具 on a reported model: the mixed box's first click says no (unticked, stored false, the mark goes: what the helper names), the second says yes; a model nothing is reported of goes to yes first", async () => {
    const reported = providerOf(P1, {
      models: [
        { name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000, reportedTools: true },
        { name: "qwen-max", vision: false, pdf: false, reasoning: false, contextTokens: 64000, reportedTools: true },
        { name: "house-blend", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
      ],
    });
    const app = await openProviders({ providers: [reported] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const marks = (name) => [...modelRow(name).querySelectorAll(".model-mark")].map((m) => m.querySelector(".model-mark-text")?.textContent ?? m.textContent);
    const box = (name) => within(modelRow(name)).getByLabelText("会用工具（查聊天记录、看文件）");
    const seen = (name) => [box(name).checked, box(name).indeterminate, marks(name)];
    for (const name of ["deepseek-chat", "qwen-max", "house-blend"]) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    // mixed → unticked → ticked → unticked: the order a keyboard and a screen reader meet too (it is the native box).
    expect(seen("deepseek-chat")).toEqual([false, true, ["工具"]]);
    await click(box("deepseek-chat"));
    expect(seen("deepseek-chat")).toEqual([false, false, []]);
    expect(modelRow("deepseek-chat").textContent).not.toContain("资料显示");
    expect(box("deepseek-chat").getAttribute("aria-describedby")).toBeNull();
    await click(box("deepseek-chat"));
    expect(seen("deepseek-chat")).toEqual([true, false, ["工具"]]);
    await click(box("deepseek-chat"));
    expect(seen("deepseek-chat")).toEqual([false, false, []]);
    // Two clicks on another reported one: yes. One click on a model nothing is reported of: yes at once, as before.
    await click(box("qwen-max"));
    await click(box("qwen-max"));
    expect(seen("qwen-max")).toEqual([true, false, ["工具"]]);
    await click(box("house-blend"));
    expect(seen("house-blend")).toEqual([true, false, ["工具"]]);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: false },
        { name: "qwen-max", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true },
        { name: "house-blend", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true },
      ],
    });
  });

  it("tools is sent only where the owner's click changed what the form loaded: a stored true or false left alone, or clicked and clicked back, is not sent — and alone is nothing to save", async () => {
    const stored = providerOf(P1, {
      models: [
        { name: "learned", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true, reportedTools: true },
        { name: "off", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: false },
        { name: "on", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true },
        { name: "back", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true },
      ],
    });
    const app = await openProviders({ providers: [stored] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const box = (name) => within(modelRow(name)).getByLabelText("会用工具（查聊天记录、看文件）");
    for (const name of ["learned", "off", "on", "back"]) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    // Clicked and clicked back: as loaded again.
    await click(box("back"));
    expect(box("back").checked).toBe(false);
    await click(box("back"));
    expect(box("back").checked).toBe(true);
    // Only that: the form has nothing to send (a page left open cannot write its old true over what the service learned since).
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    // The owner turns one off: that model's word is sent, and no other's.
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    for (const name of ["off", "on"]) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
    await click(box("on"));
    await click(box("off"));
    await click(box("off"));
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "learned", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "off", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "on", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: false },
        { name: "back", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
      ],
    });
  });

  it("an untouched unknown stays unknown: the box open and left alone, saved for another change, sends no tools and is still the mixed box", async () => {
    const unknown = providerOf(P1, { models: [{ name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 }] });
    const app = await openProviders({ providers: [unknown] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await click(within(modelRow("gpt-x")).getByRole("button", { name: /高级/ }));
    const box = () => within(modelRow("gpt-x")).getByLabelText("会用工具（查聊天记录、看文件）");
    expect(box().indeterminate).toBe(true);
    fireEvent.change(within(modelRow("gpt-x")).getByLabelText(/能看图片/), { target: { value: "true" } });
    await flush();
    // The other change does not touch it (the box is still the mixed one).
    expect(box().indeterminate).toBe(true);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { models: [{ name: "gpt-x", vision: true, pdf: false, reasoning: true, contextTokens: 64000 }] });
  });

  it("a model marked tools: false is left to the service when the list is saved for another change (nothing of tools is sent: an edit that does not name it keeps what is stored); one whose entry says nothing sends nothing of it either", async () => {
    const marked = providerOf(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, tools: false },
      ],
    });
    const app = await openProviders({ providers: [marked] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await click(within(modelRow("plain")).getByRole("button", { name: /高级/ }));
    fireEvent.change(within(modelRow("plain")).getByLabelText(/能看图片/), { target: { value: "true" } });
    await flush();
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: true, pdf: false, reasoning: false, contextTokens: 16000 },
      ],
    });
  });

  it("a typed model waits for its automatic levels before the owner can change them", async () => {
    const provider = providerOf(P1, { protocol: "openai_chat", models: [] });
    const app = await openEdit({ providers: [provider] });
    const name = "gpt-5.1";
    type("模型名称", name);
    await click(inMain().getByRole("button", { name: "添加模型" }));
    const row = () => within(modelRow(name));
    const levels = () => row().getByRole("group", { name: `思考档位：${name}` });
    await click(row().getByRole("button", { name: /高级/ }));
    fireEvent.change(row().getByLabelText("支持思考"), { target: { value: "true" } });
    // Chat Completions would tick 很高. Unticking one of the other boxes then saves a level
    // the owner never chose and the catalogue would never have offered for this model.
    expect(within(levels()).queryAllByRole("checkbox").length).toBe(0);
    expect(levels().textContent).toContain("自动（保存后显示）");
    expect(modelRow(name).textContent).not.toContain("很高");
    const saved = { name, reasoning: true };
    const answered = { ...saved, via: "openai_chat", automaticAbilities: { vision: true, pdf: false, reasoning: true }, reportedLevels: ["low", "medium", "high"] };
    app.api.patchProvider.mockResolvedValueOnce({ ...provider, models: [answered] });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider.mock.calls[0][1].models).toStrictEqual([saved]);

    await click(inRow(provider.name).getByRole("button", { name: "编辑" }));
    await click(row().getByRole("button", { name: /高级/ }));
    expect(within(levels()).getAllByRole("checkbox").map((box) => box.checked)).toEqual([false, true, true, true, false, false]);
    await click(within(levels()).getByRole("checkbox", { name: "中" }));
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider.mock.calls[1][1].models).toStrictEqual([{ ...saved, reasoningLevels: ["low", "high"] }]);
  });

  it("the three automatic answers and the current levels show together and an explicit match is a choice", async () => {
    const model = { name: "auto", automaticAbilities: { vision: true, pdf: false, reasoning: true }, reportedLevels: ["low", "high"], via: "openai_chat" };
    const app = await openEdit({ providers: [providerOf(P1, { models: [model] })] });
    const row = within(modelRow("auto"));
    expect(modelRow("auto").textContent).toContain("思考档位：不思考、低、高（自动）");
    expect([...modelRow("auto").querySelectorAll(".model-mark")].map((mark) => mark.textContent)).toEqual(["看图", "思考"]);
    await click(row.getByRole("button", { name: /高级/ }));
    for (const [label, answer] of [["能看图片", "支持"], ["能直接读 PDF", "不支持"], ["支持思考", "支持"]]) {
      const field = row.getByLabelText(label);
      expect(field.value).toBe("");
      expect(field.selectedOptions[0].textContent).toBe(`自动（${answer}）`);
    }
    const group = row.getByRole("group", { name: "思考档位：auto" });
    expect(group.textContent).toContain("自动选择，当前为不思考、低、高。");
    expect(within(group).getAllByRole("checkbox").map((box) => box.checked)).toEqual([false, true, false, true, false, false]);
    fireEvent.change(row.getByLabelText("能看图片"), { target: { value: "false" } });
    fireEvent.change(row.getByLabelText("能直接读 PDF"), { target: { value: "false" } });
    await click(within(group).getByRole("checkbox", { name: "中" }));
    await click(within(group).getByRole("checkbox", { name: "中" }));
    expect([...modelRow("auto").querySelectorAll(".model-mark")].map((mark) => mark.textContent)).toEqual(["思考"]);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider.mock.calls[0][1].models).toStrictEqual([{ name: "auto", vision: false, pdf: false, reasoningLevels: ["low", "high"] }]);
  });

  it("returning all four choices to automatic removes them and shows the current answers before saving", async () => {
    const model = {
      name: "chosen", vision: false, pdf: true, reasoning: false, reasoningLevels: ["max"],
      automaticAbilities: { vision: true, pdf: false, reasoning: true }, reportedLevels: ["low", "medium", "high"],
    };
    const app = await openEdit({ providers: [providerOf(P1, { models: [model] })] });
    const row = within(modelRow("chosen"));
    await click(row.getByRole("button", { name: /高级/ }));
    for (const label of ["能看图片", "能直接读 PDF", "支持思考"]) fireEvent.change(row.getByLabelText(label), { target: { value: "" } });
    expect(modelRow("chosen").textContent).toContain("思考档位：不思考、最高");
    await click(row.getByRole("button", { name: "恢复自动" }));
    expect(modelRow("chosen").textContent).toContain("思考档位：不思考、低、中、高（自动）");
    expect([...modelRow("chosen").querySelectorAll(".model-mark")].map((mark) => mark.textContent)).toEqual(["看图", "思考"]);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider.mock.calls[0][1].models).toStrictEqual([{ name: "chosen" }]);
  });

  it("each model row marks what it can do with the picker's own marks (看图, 思考, 工具; none for what it lacks), not in a sentence", async () => {
    const abilities = providerOf(P1, {
      models: [
        { name: "all-four", vision: true, pdf: true, reasoning: true, contextTokens: 64000, tools: true },
        { name: "tools-unknown", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "sees-only", vision: true, pdf: false, reasoning: false, contextTokens: 64000, tools: false },
        { name: "nothing", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: false },
      ],
    });
    await openProviders({ providers: [abilities] });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    const marks = (name) => [...modelRow(name).querySelectorAll(".model-mark")].map((m) => m.querySelector(".model-mark-text")?.textContent ?? m.textContent);
    expect(marks("all-four")).toEqual(["看图", "思考", "工具"]);
    expect(marks("sees-only")).toEqual(["看图"]);
    expect(marks("nothing")).toEqual([]);
    // 工具 is a known fact: a model whose entry says nothing of it (not known yet; the service still offers it tools) shows none, here as in the picker and the sync list;
    // one click on the mixed box (the owner says it) makes it a fact.
    expect(marks("tools-unknown")).toEqual(["思考"]);
    const box = () => within(modelRow("tools-unknown")).getByLabelText("会用工具（查聊天记录、看文件）");
    await click(within(modelRow("tools-unknown")).getByRole("button", { name: /高级/ }));
    await click(box());
    expect(marks("tools-unknown")).toEqual(["思考", "工具"]);
    // Read out, each mark is its short word; the sentence keeps what the marks cannot say (the levels, the context).
    expect(within(modelRow("all-four")).getAllByRole("img").map((m) => m.getAttribute("aria-label"))).toEqual(["看图", "思考", "工具"]);
    // No chip for PDF: the sentence says it, as before; seeing is the mark's alone.
    expect(modelRow("all-four").textContent).toContain("能直接读 PDF");
    expect(modelRow("all-four").textContent).not.toContain("能看图片");
    expect(modelRow("all-four").textContent).toContain("上下文 64,000");
  });

  it("a change to another model leaves an automatic model blank and a saved list fixed even when it matches", async () => {
    const models = [
      { name: "auto", automaticAbilities: { vision: true, pdf: true, reasoning: true }, reportedLevels: ["low", "high"] },
      { name: "fixed", reasoning: true, reasoningLevels: ["low", "high"], reportedLevels: ["low", "high"] },
    ];
    const app = await openEdit({ providers: [providerOf(P1, { models })] });
    await click(within(modelRow("fixed")).getByRole("button", { name: /高级/ }));
    fireEvent.change(within(modelRow("fixed")).getByLabelText("能看图片"), { target: { value: "true" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider.mock.calls[0][1].models).toStrictEqual([
      { name: "auto" }, { name: "fixed", vision: true, reasoning: true, reasoningLevels: ["low", "high"] },
    ]);
  });

  describe("思考档位 of a model the catalogue does not know (no reportedLevels)", () => {
    const unknown = (extra = {}) => providerOf(P1, { models: [{ name: "house-think", vision: false, pdf: false, reasoning: true, contextTokens: 64000, ...extra }, { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 }] });
    const openForm = async (provider) => {
      const app = await openProviders({ providers: [provider] });
      await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
      await click(within(modelRow("house-think")).getByRole("button", { name: /高级/ }));
      return app;
    };
    const group = () => within(modelRow("house-think")).getByRole("group", { name: "思考档位：house-think" });
    const boxes = () => within(group()).getAllByRole("checkbox");
    const ticked = () => boxes().filter((b) => b.checked).map((b) => b.closest("label").textContent);
    const box = (name) => within(group()).getByRole("checkbox", { name });
    const sent = (app) => app.api.patchProvider.mock.calls.at(-1)[1].models[0];

    it("the automatic levels on Chat Completions omit max and the owner can choose any subset", async () => {
      const app = await openForm(unknown());
      expect(within(modelRow("house-think")).queryByRole("radiogroup")).toBeNull();
      // (The line claims nothing about the catalogue: the form cannot know what it holds for a model not saved as thinking.)
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高。");
      expect(group().textContent).not.toContain("资料");
      expect(boxes().map((b) => b.closest("label").textContent)).toEqual(["不思考", "低", "中", "高", "很高", "最高"]);
      expect(ticked()).toEqual(["不思考", "低", "中", "高", "很高"]);
      expect(modelRow("house-think").textContent).toContain("思考档位：不思考、低、中、高、很高（自动）");
      await click(box("很高"));
      expect(ticked()).toEqual(["不思考", "低", "中", "高"]);
      expect(modelRow("house-think").textContent).toContain("思考档位：不思考、低、中、高");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(sent(app)).toEqual({ name: "house-think", vision: false, pdf: false, reasoning: true, contextTokens: 64000, reasoningLevels: ["none", "low", "medium", "high"] });
    });

    it("a choice of an interface that is no longer ticked does not decide the levels shown: they are those of the interface it goes through", async () => {
      await openForm(unknown({ interface: "openai_responses", interfaceBy: "owner", via: "openai_chat", basis: "family" }));
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高。");
      expect(modelRow("house-think").textContent).toContain("思考档位：不思考、低、中、高、很高（自动）");
    });

    it("taking back a choice of interface shows the levels of the interface 自动 would use, as the service says", async () => {
      // Pinned to Chat by its owner; without the pin the service would call it through Responses, which it declares.
      const provider = unknown({ interface: "openai_chat", interfaceBy: "owner", via: "openai_chat", basis: "owner", automaticVia: "openai_responses" });
      await openForm({ ...provider, endpoints: [{ protocol: "openai_chat", baseUrl: "https://api.example.com/v1", override: false }, { protocol: "openai_responses", baseUrl: "https://api.example.com/v1", override: false }] });
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高。");
      const choice = within(modelRow("house-think")).getByLabelText("接口");
      fireEvent.change(choice, { target: { value: "" } });
      await flush();
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高、最高。");
    });

    it("taking back a choice that was not in effect (its interface off) keeps showing where the model goes now", async () => {
      // Chosen for Gemini, which this provider does not have: it goes through Responses, as it declares, and the service says so.
      const provider = unknown({ interface: "gemini", interfaceBy: "owner", via: "openai_responses", basis: "declared" });
      await openForm({ ...provider, endpoints: [{ protocol: "openai_chat", baseUrl: "https://api.example.com/v1", override: false }, { protocol: "openai_responses", baseUrl: "https://api.example.com/v1", override: false }] });
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高、最高。");
      fireEvent.change(within(modelRow("house-think")).getByLabelText("接口"), { target: { value: "" } });
      await flush();
      expect(group().textContent).toContain("自动选择，当前为不思考、低、中、高、很高、最高。");
    });

    it("ticking all five thinking levels saves a list of five even on a model with no reported levels", async () => {
      const app = await openForm(unknown({ reasoningLevels: ["low", "max"] }));
      expect(ticked()).toEqual(["低", "最高"]);
      // (A saved subset is not called the catalogue's: no 资料显示支持, no radios.)
      expect(group().textContent).not.toContain("资料");
      expect(within(modelRow("house-think")).queryByRole("radiogroup")).toBeNull();
      await click(box("中"));
      expect(ticked()).toEqual(["低", "中", "最高"]);
      await click(box("高"));
      await click(box("很高"));
      expect(modelRow("house-think").textContent).toContain("思考档位：不思考、低、中、高、很高、最高");
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(sent(app)).toEqual({ name: "house-think", vision: false, pdf: false, reasoning: true, contextTokens: 64000, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] });
    });

    it("the last ticked level stays ticked, and a line says why", async () => {
      const app = await openForm(unknown({ reasoningLevels: ["low", "high"] }));
      expect(group().textContent).not.toContain("至少保留一个档位");
      expect(boxes().map((b) => b.getAttribute("aria-disabled"))).toEqual([null, null, null, null, null, null]);
      await click(box("低"));
      expect(ticked()).toEqual(["高"]);
      expect(group().textContent).toContain("至少保留一个档位。不需要思考时，在「支持思考」中选「不支持」。");
      // The one left says it cannot be unticked, and why, to whoever cannot see the line: it is its description.
      expect(box("高").getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(box("高").getAttribute("aria-describedby")).textContent).toBe("至少保留一个档位。不需要思考时，在「支持思考」中选「不支持」。");
      expect(box("低").getAttribute("aria-disabled")).toBeNull();
      await click(box("高"));
      expect(ticked()).toEqual(["高"]);
      // (It stays focusable and the others can be ticked again, which frees it.)
      expect(box("高").disabled).toBe(false);
      await click(box("中"));
      expect(box("高").getAttribute("aria-disabled")).toBeNull();
      await click(box("中"));
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(sent(app).reasoningLevels).toEqual(["high"]);
    });

    it("turning thinking off keeps the saved levels and turning it on offers the automatic levels", async () => {
      const app = await openForm(unknown({ reasoningLevels: ["low"] }));
      fireEvent.change(within(modelRow("house-think")).getByLabelText("支持思考"), { target: { value: "false" } });
      await flush();
      expect(group().textContent).toContain("当前不思考");
      await click(within(modelRow("plain")).getByRole("button", { name: /高级/ }));
      expect(modelRow("plain").textContent).toContain("自动（当前不思考）");
      fireEvent.change(within(modelRow("plain")).getByLabelText("支持思考"), { target: { value: "true" } });
      await flush();
      const plain = within(modelRow("plain")).getByRole("group", { name: "思考档位：plain" });
      expect(within(plain).getAllByRole("checkbox").map((b) => b.checked)).toEqual([true, true, true, true, true, false]);
      await click(inMain().getByRole("button", { name: "保存" }));
      expect(app.api.patchProvider.mock.calls.at(-1)[1].models).toEqual([
        { name: "house-think", vision: false, pdf: false, reasoning: false, contextTokens: 64000, reasoningLevels: ["low"] },
        { name: "plain", vision: false, pdf: false, reasoning: true, contextTokens: 16000 },
      ]);
    });
  });
});

const NO_LIST = (status) => `供应商有回应，但这个地址没有模型列表（${status}）。可以手动添加模型。`;

describe("同步模型", () => {
  const entry = (name, fields = {}) => ({ name, vision: false, pdf: false, reasoning: false, chat: true, known: false, added: false, ...fields });
  const ALL = ["low", "medium", "high", "xhigh", "max"];
  const LISTING = [
    entry("gpt-x", { known: true, label: "GPT X", reasoning: true, added: true }),
    entry("gpt-6-sol", { known: true, label: "GPT-6 Sol", vision: true, pdf: true, reasoning: true, contextTokens: 1050000, reasoningLevels: ALL, reportedTools: true, audioIn: true }),
    entry("claude-long", { known: true, label: "Claude Long", vision: true, pdf: true, reasoning: true, contextTokens: 10000000, reasoningLevels: ["low", "high"] }),
    entry("house-blend"),
    entry("o3-mini", { known: true, label: "o3-mini", reasoning: true, contextTokens: 200000, reasoningLevels: ["low", "medium", "high"] }),
    entry("text-embedding-3-small", { chat: false }),
    entry("tts-1", { chat: false }),
  ];
  const listOf = (listed) => vi.fn(async () => ({ ok: true, listed: structuredClone(listed) }));
  const sync = () => dialog();
  const inSync = () => within(sync());
  const syncRows = (label = "供应商的模型") => [...within(inSync().getByRole("list", { name: label })).queryAllByRole("listitem")];
  const rowOf = (name) => syncRows().find((li) => li.querySelector("strong").textContent === name) ?? null;
  const openSync = async (options = {}) => {
    const app = await openProviders({ ...options, api: { listProviderModels: listOf(LISTING), ...options.api } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    await click(inMain().getByRole("button", { name: "同步模型" }));
    return app;
  };
  const done = () => click(inSync().getByRole("button", { name: "完成" }));

  it("lists the provider's chat models with the hints as tags, the catalogue's name, 未收录 for a guess; the others folded away", async () => {
    const app = await openSync();
    expect(app.api.listProviderModels).toHaveBeenCalledWith(P1);
    expect(sync().querySelector(".modal-head h2").textContent).toBe("我的 OpenAI 的模型（7）");
    expect(syncRows().map((li) => li.querySelector("strong").textContent)).toEqual(["gpt-x", "gpt-6-sol", "claude-long", "house-blend", "o3-mini"]);
    const sol = rowOf("gpt-6-sol");
    expect(sol.textContent).toContain("GPT-6 Sol");
    // The marks are the picker's own, in their order; 工具 is what the catalogue reports of the model (a listed row stores nothing).
    expect([...sol.querySelectorAll(".model-mark")].map((t) => t.textContent)).toEqual(["看图", "思考", "工具", "听语音"]);
    // A row the catalogue reports nothing of has no 工具: o3-mini here, and a guess never has.
    expect([...rowOf("o3-mini").querySelectorAll(".model-mark")].map((t) => t.textContent)).toEqual(["思考"]);
    expect([...rowOf("house-blend").querySelectorAll(".model-mark")]).toEqual([]);
    expect([...rowOf("house-blend").querySelectorAll(".tag")].map((t) => t.textContent)).toEqual(["未收录"]);
    // The display name is not repeated when it is the id itself.
    expect(rowOf("o3-mini").querySelector(".member-body").textContent).not.toContain("o3-mini · o3-mini");
    // gpt-x is in the provider's list already: 已添加, with 移除.
    expect(rowOf("gpt-x").textContent).toContain("已添加");
    expect(within(rowOf("gpt-x")).getByRole("button", { name: "移除：gpt-x" })).toBeTruthy();
    expect(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" })).toBeTruthy();

    // The mark of the model's brand (read from its name) before it, in the brand's colours where it has them; the generic
    // mark for a model of no known brand.
    expect(rowOf("claude-long").querySelector("strong img.lab-logo").dataset.brand).toBe("claude");
    expect(rowOf("gpt-6-sol").querySelector("strong .lab-logo").dataset.brand).toBe("openai");
    expect(rowOf("house-blend").querySelector("strong .lab-logo").dataset.brand).toBe("generic");

    const others = inSync().getByRole("button", { name: /可能不是对话模型/ });
    expect(others.getAttribute("aria-expanded")).toBe("false");
    expect(inSync().queryByRole("list", { name: "可能不是对话模型" })).toBeNull();
    await click(others);
    expect(syncRows("可能不是对话模型").map((li) => li.querySelector("strong").textContent)).toEqual(["text-embedding-3-small", "tts-1"]);
  });

  it("the search box keeps the names (or display names) holding what is typed, ignoring case", async () => {
    await openSync();
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "SOL" } });
    await flush();
    expect(syncRows().map((li) => li.querySelector("strong").textContent)).toEqual(["gpt-6-sol"]);
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "claude l" } });
    await flush();
    expect(syncRows().map((li) => li.querySelector("strong").textContent)).toEqual(["claude-long"]);
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "embed" } });
    await flush();
    expect(syncRows()).toEqual([]);
    expect(inSync().getByRole("button", { name: /可能不是对话模型/ }).textContent).toContain("1");
  });

  it("a listed window is shown in the field and only editing that field makes the size fixed", async () => {
    const app = await openSync();
    for (const name of ["gpt-6-sol", "o3-mini"]) await click(within(rowOf(name)).getByRole("button", { name: `添加：${name}` }));
    const field = async (name) => {
      const row = within(modelRow(name));
      await click(row.getByRole("button", { name: /高级/ }));
      return row.getByLabelText("上下文容量");
    };
    expect((await field("gpt-6-sol")).value).toBe("1050000");
    const edited = await field("o3-mini");
    expect(edited.value).toBe("200000");
    fireEvent.change(edited, { target: { value: "" } });
    fireEvent.change(edited, { target: { value: "200000" } });
    await done();
    const sent = app.api.patchProvider.mock.calls.at(-1)[1].models;
    expect(sent.find((m) => m.name === "gpt-6-sol").contextTokens).toBeUndefined();
    expect(sent.find((m) => m.name === "o3-mini").contextTokens).toBe(200000);
  });

  it("sync shows the listing hints and saves only the names for both known and unknown models", async () => {
    const app = await openSync();
    await click(within(rowOf("gpt-6-sol")).getByRole("button", { name: "添加：gpt-6-sol" }));
    expect(rowOf("gpt-6-sol").textContent).toContain("已添加");
    await click(within(rowOf("claude-long")).getByRole("button", { name: "添加：claude-long" }));
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    // The form's own list, behind the dialog, already has them; nothing was sent yet.
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny", "gpt-6-sol", "claude-long", "house-blend"]);
    expect(modelRow("claude-long").textContent).toContain("思考档位：不思考、低、高（自动）");
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    await done();
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 },
        { name: "tiny", vision: false, pdf: false, reasoning: false, contextTokens: 1000 },
        { name: "gpt-6-sol" },
        { name: "claude-long" },
        { name: "house-blend" },
      ],
    });
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("已保存 6 个模型");
    // Still in the form, which now matches what is saved: 保存 has nothing to send.
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
  });

  it("a listed model that is already saved with tools: false has no 工具 in its row either, whatever the catalogue reports: stored false hides it everywhere", async () => {
    const off = providerOf(P1, { models: [{ name: "gpt-6-sol", vision: true, pdf: true, reasoning: true, contextTokens: 64000, tools: false, reportedTools: true }] });
    await openSync({ providers: [off] });
    expect(rowOf("gpt-6-sol").textContent).toContain("已添加");
    expect([...rowOf("gpt-6-sol").querySelectorAll(".model-mark")].map((t) => t.textContent)).toEqual(["看图", "思考", "听语音"]);
  });

  it("a model added from the list stores no tools, whatever the catalogue reports: its row is marked 工具 at once and its box is the mixed one", async () => {
    const app = await openSync();
    await click(within(rowOf("gpt-6-sol")).getByRole("button", { name: "添加：gpt-6-sol" }));
    await done();
    const sent = app.api.patchProvider.mock.calls.at(-1)[1].models.find((m) => m.name === "gpt-6-sol");
    expect(Object.keys(sent).filter((key) => ["tools", "reportedTools", "audioIn"].includes(key))).toEqual([]);
    // (The service's answer is the mock's echo of what was sent: the mark here is the form's own row, before any reload.)
  });

  it("a prefix borrows no levels and neither its fallback nor an exact list is sent on sync", async () => {
    // As the service lists them: levels only for the model itself; a name that merely starts with a known id has the base's flags and label, no levels.
    const listing = [entry("o1-mini", { known: true, label: "o1", vision: true, pdf: true, reasoning: true, contextTokens: 200000 }), LISTING.find((m) => m.name === "o3-mini")];
    const app = await openSync({ api: { listProviderModels: listOf(listing) } });
    for (const name of ["o1-mini", "o3-mini"]) await click(within(rowOf(name)).getByRole("button", { name: `添加：${name}` }));
    await click(inSync().getByRole("button", { name: "关闭" }));
    expect(modelRow("o1-mini").textContent).toContain("思考档位：不思考、低、中、高、很高（自动）");
    await click(within(modelRow("o1-mini")).getByRole("button", { name: /高级/ }));
    expect(within(modelRow("o1-mini")).queryByRole("radiogroup")).toBeNull();
    const group = within(modelRow("o1-mini")).getByRole("group", { name: "思考档位：o1-mini" });
    expect(group.textContent).toContain("自动选择，当前为不思考、低、中、高、很高。");
    expect(group.textContent).not.toContain("资料");
    expect(within(group).getAllByRole("checkbox").map((b) => [b.closest("label").textContent, b.checked])).toEqual([["不思考", true], ["低", true], ["中", true], ["高", true], ["很高", true], ["最高", false]]);
    // Nothing is reported of its tools either: the mixed box with the plain helper.
    expect(modelRow("o1-mini").textContent).toContain("还不确定，会先让它试着用。");
    await click(inMain().getByRole("button", { name: "保存" }));
    const sent = app.api.patchProvider.mock.calls.at(-1)[1].models;
    expect(sent.slice(-2)).toStrictEqual([{ name: "o1-mini" }, { name: "o3-mini" }]);
  });

  it("never changes whether a model may use tools: a model marked tools: false keeps it through 完成, a model added says nothing of it", async () => {
    const marked = providerOf(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000, tools: false },
      ],
    });
    const app = await openSync({ providers: [marked] });
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(app.api.patchProvider).toHaveBeenCalledTimes(1);
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      models: [
        { name: "gpt-x", vision: false, pdf: false, reasoning: true, contextTokens: 64000 },
        { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 16000 },
        { name: "house-blend" },
      ],
    });
    // The form now holds what was saved: plain still unticked.
    await click(within(modelRow("plain")).getByRole("button", { name: /高级/ }));
    const plainBox = within(modelRow("plain")).getByLabelText("会用工具（查聊天记录、看文件）");
    expect([plainBox.checked, plainBox.indeterminate]).toEqual([false, false]);
  });

  it("移除 takes a model off the form's list, a saved one too; with nothing changed 完成 only closes", async () => {
    const app = await openSync();
    await click(within(rowOf("gpt-x")).getByRole("button", { name: "移除：gpt-x" }));
    expect(within(rowOf("gpt-x")).getByRole("button", { name: "添加：gpt-x" })).toBeTruthy();
    expect(modelNames()).toEqual(["plain", "tiny"]);
    await click(within(rowOf("gpt-x")).getByRole("button", { name: "添加：gpt-x" }));
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await click(within(rowOf("house-blend")).getByRole("button", { name: "移除：house-blend" }));
    // gpt-x came back with its hints as flags (reasoning, the context left to the default): a change, saved.
    await done();
    expect(app.api.patchProvider.mock.calls[0][1].models.map((m) => m.name)).toEqual(["plain", "tiny", "gpt-x"]);

    app.api.patchProvider.mockClear();
    await click(inMain().getByRole("button", { name: "同步模型" }));
    await done();
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("完成 does not save while the form has another unsaved change: the models wait for the form's 保存", async () => {
    const app = await openProviders({ api: { listProviderModels: listOf(LISTING) } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    type("名称", "工作用");
    await click(inMain().getByRole("button", { name: "同步模型" }));
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny", "house-blend"]);
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { name: "工作用", models: expect.arrayContaining([{ name: "house-blend" }]) });
  });

  it("a model added by hand before opening it counts as another unsaved change too", async () => {
    const app = await openProviders({ api: { listProviderModels: listOf(LISTING) } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    type("模型名称", "typed-by-hand");
    await click(inMain().getByRole("button", { name: "添加模型" }));
    await click(inMain().getByRole("button", { name: "同步模型" }));
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny", "typed-by-hand", "house-blend"]);
  });

  it("添加全部 adds every chat model not yet added; at the limit of 100 it says how many were added", async () => {
    const many = providerOf(P1, { models: Array.from({ length: 97 }, (_, i) => ({ name: `m${i}`, vision: false, pdf: false, reasoning: false, contextTokens: 16000 })) });
    const app = await openSync({ providers: [many] });
    await click(inSync().getByRole("button", { name: "添加全部" }));
    // Three places were left: gpt-x, gpt-6-sol, claude-long; never the models that may not chat.
    expect(modelNames().slice(97)).toEqual(["gpt-x", "gpt-6-sol", "claude-long"]);
    expect(inSync().getByRole("status").textContent).toBe("已添加 3 个模型。每个供应商最多 100 个模型，其余的没有添加。");
    expect(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }).disabled).toBe(true);
    expect(inSync().getByRole("button", { name: "添加全部" }).disabled).toBe(true);
    await done();
    expect(app.api.patchProvider.mock.calls[0][1].models).toHaveLength(100);
    expect(toastText()).toBe("已保存 100 个模型");
  });

  it("添加全部 with room for all: they are added, the non-chat ones left out, and nothing is said", async () => {
    await openSync();
    await click(inSync().getByRole("button", { name: "添加全部" }));
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny", "gpt-6-sol", "claude-long", "house-blend", "o3-mini"]);
    expect(inSync().queryByRole("status")).toBeNull();
    expect(inSync().getByRole("button", { name: "添加全部" }).disabled).toBe(true);
  });

  it("添加全部 with text in the search box adds only the listed chat models that match, and its label says so", async () => {
    await openSync();
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "claude" } });
    await flush();
    expect(inSync().queryByRole("button", { name: "添加全部" })).toBeNull();
    await click(inSync().getByRole("button", { name: "添加全部匹配项" }));
    expect(modelNames()).toEqual(["gpt-x", "plain", "tiny", "claude-long"]);
    expect(inSync().getByRole("button", { name: "添加全部匹配项" }).disabled).toBe(true);
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "" } });
    await flush();
    expect(inSync().getByRole("button", { name: "添加全部" }).disabled).toBe(false);
  });

  it("the 可能不是对话模型 toggle points at the group it opens", async () => {
    await openSync();
    const toggle = inSync().getByRole("button", { name: /可能不是对话模型/ });
    await click(toggle);
    const id = toggle.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    expect(document.getElementById(id).getAttribute("aria-label")).toBe("可能不是对话模型");
  });

  it("shows at most 200 rows at a time; past them it asks to narrow down by searching", async () => {
    const long = Array.from({ length: 260 }, (_, i) => entry(`model-${String(i).padStart(3, "0")}`));
    await openSync({ api: { listProviderModels: listOf(long) } });
    expect(syncRows()).toHaveLength(200);
    expect(sync().textContent).toContain("还有 60 个，请用搜索缩小范围");
    fireEvent.change(inSync().getByRole("searchbox", { name: "搜索模型" }), { target: { value: "model-25" } });
    await flush();
    expect(syncRows()).toHaveLength(10);
    expect(sync().textContent).not.toContain("请用搜索缩小范围");
  });

  it("after a provider is added, it opens by itself, once", async () => {
    const listProviderModels = listOf(LISTING);
    await openProviders({ providers: [], api: { listProviderModels } });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    expect(mainText()).toContain("保存后从供应商的模型列表里挑选模型。");
    type("名称", "新的");
    type("地址", "https://api.example.com/v1");
    fireEvent.change(keyBox(), { target: { value: KEY } });
    await tickInterface("OpenAI Chat Completions");
    await click(inMain().getByRole("button", { name: "保存并选择模型" }));
    expect(mainText()).toContain("已添加。请选择要使用的模型。");
    expect(sync().querySelector(".modal-head h2").textContent).toBe("新的 的模型（7）");
    expect(listProviderModels).toHaveBeenCalledWith(P2);
    await click(inSync().getByRole("button", { name: "关闭" }));
    expect(dialog()).toBeNull();
    await click(inMain().getByRole("button", { name: /返回/ }));
    await click(inRow("新的").getByRole("button", { name: "编辑" }));
    expect(dialog()).toBeNull();
    expect(listProviderModels).toHaveBeenCalledTimes(1);
  });

  it("a provider that already has models, opened for editing, does not open it", async () => {
    const listProviderModels = listOf(LISTING);
    await openProviders({ api: { listProviderModels } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    expect(dialog()).toBeNull();
    expect(listProviderModels).not.toHaveBeenCalled();
  });

  it("says why it has no list: no model list at the provider, a refused key, unreachable, too many tries, an empty list", async () => {
    const listProviderModels = vi.fn();
    const cases = [
      [async () => ({ ok: false, error: "provider_unavailable", upstreamStatus: "404" }), NO_LIST("404"), "status"],
      [async () => ({ ok: false, error: "provider_unavailable", upstreamStatus: "405" }), NO_LIST("405"), "status"],
      [async () => ({ ok: false, error: "provider_unavailable", upstreamStatus: "200" }), "供应商有回应，但回应里没有模型列表。可以手动添加模型。", "status"],
      [async () => ({ ok: false, error: "provider_unavailable", upstreamStatus: "503" }), "供应商那边出了问题（503），请稍后再试。", "alert"],
      [async () => ({ ok: false, error: "provider_rejected", upstreamStatus: "401" }), "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。（供应商返回的状态码：401）", "alert"],
      [async () => ({ ok: false, error: "provider_unavailable" }), "没能从供应商得到回答。请检查接口地址，稍后再试。", "alert"],
      [async () => ({ ok: false, error: "address_not_allowed" }), "这个接口地址不被允许：需要是 https 开头的公网地址。", "alert"],
      [async () => Promise.reject(apiError(429, "rate_limited")), "操作太频繁了，请稍等一分钟再试。", "alert"],
      [async () => ({ ok: true, listed: [] }), "供应商没有列出任何模型，可以手动添加。", "status"],
    ];
    await openProviders({ api: { listProviderModels } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "编辑" }));
    for (const [answer, sentence, role] of cases) {
      listProviderModels.mockImplementationOnce(answer);
      await click(inMain().getByRole("button", { name: "同步模型" }));
      expect([sentence, inSync().getByRole(role).textContent]).toEqual([sentence, sentence]);
      expect(inSync().queryByRole("searchbox")).toBeNull();
      await done();
    }
    // An error that may pass can be tried again from the dialog.
    listProviderModels.mockImplementationOnce(async () => ({ ok: false, error: "provider_unavailable" }));
    await click(inMain().getByRole("button", { name: "同步模型" }));
    listProviderModels.mockImplementationOnce(listOf(LISTING));
    await click(inSync().getByRole("button", { name: "重试" }));
    expect(syncRows()).toHaveLength(5);
  });

  it("models from the public catalogue (the address has no list) say so, and are added like any others", async () => {
    const listProviderModels = vi.fn(async () => ({ ok: true, listed: structuredClone(LISTING.slice(3, 5)), source: "catalogue" }));
    const app = await openSync({ api: { listProviderModels } });
    expect(sync().textContent).toContain("这个接口没有模型列表，以下来自公开的模型目录，请只添加你确实能用的模型。");
    expect(sync().querySelector("p.muted").textContent).toBe("这个接口没有模型列表，以下来自公开的模型目录，请只添加你确实能用的模型。");
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(app.api.patchProvider.mock.calls[0][1].models.map((m) => m.name)).toContain("house-blend");
    // A list the provider gives itself says nothing of the kind.
    listProviderModels.mockImplementationOnce(listOf(LISTING));
    await click(inMain().getByRole("button", { name: "同步模型" }));
    expect(sync().textContent).not.toContain("公开的模型目录");
  });

  it("models from a sibling address of the provider say so (and that they may not all work on the chat address), and are added like any others", async () => {
    const SIBLING_LINE = "这些模型是从供应商的另一个地址读到的，这个地址不一定都能用，请只添加你确实能用的模型。";
    const listProviderModels = vi.fn(async () => ({ ok: true, listed: structuredClone(LISTING.slice(3, 5)), source: "sibling" }));
    const app = await openSync({ api: { listProviderModels } });
    expect(sync().querySelector("p.muted").textContent).toBe(SIBLING_LINE);
    expect(sync().textContent).not.toContain("公开的模型目录");
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(app.api.patchProvider.mock.calls[0][1].models.map((m) => m.name)).toContain("house-blend");
    // The provider's own list says nothing of the kind.
    listProviderModels.mockImplementationOnce(listOf(LISTING));
    await click(inMain().getByRole("button", { name: "同步模型" }));
    expect(sync().textContent).not.toContain("另一个地址");
  });

  it("under a failure, 详情: the provider's status and what it said, as plain text", async () => {
    const said = '<img src=x onerror="alert(1)"> **Model** `nope` not found';
    const listProviderModels = vi.fn(async () => ({ ok: false, error: "provider_unavailable", upstreamStatus: "500", detail: { upstreamStatus: "500", message: said } }));
    await openSync({ api: { listProviderModels } });
    const details = sync().querySelector("details");
    expect(details.open).toBe(false);
    expect(details.querySelector("summary").textContent).toBe("详情");
    expect(details.textContent).toContain("状态码：500");
    expect(details.textContent).toContain(`供应商的回复：${said}`);
    expect(details.querySelector("img, strong, code")).toBeNull();
    expect(inSync().getByRole("alert").textContent).toBe("供应商那边出了问题（500），请稍后再试。");
  });

  it("a refused save on 完成 is said in the dialog, which stays open with the models still in the form", async () => {
    const patchProvider = vi.fn(async () => Promise.reject(apiError(503, "busy")));
    await openSync({ api: { patchProvider } });
    await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
    await done();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(sync()).not.toBeNull();
    expect(inSync().getByRole("alert").textContent).toBe("服务现在有点忙，请稍后再试。");
    expect(modelNames()).toContain("house-blend");
  });
});

describe("测试连接", () => {
  const REJECTED = "供应商拒绝了这个密钥，或已保存的密钥无法再使用。请重新填写密钥并保存，然后再试。";
  const UNAVAILABLE = "没能从供应商得到回答。请检查接口地址，稍后再试。";
  const SERVER = (status) => `供应商那边出了问题（${status}），请稍后再试。`;
  const common = [
    [{ ok: false, error: "provider_rejected", upstreamStatus: "401" }, `${REJECTED}（供应商返回的状态码：401）`],
    [{ ok: false, error: "provider_rejected" }, REJECTED],
    [{ ok: false, error: "provider_unavailable", upstreamStatus: "500" }, SERVER(500)],
    [{ ok: false, error: "provider_unavailable" }, UNAVAILABLE],
    [{ ok: false, error: "address_not_allowed" }, "这个接口地址不被允许：需要是 https 开头的公网地址。"],
  ];
  // With a model it is a real call through the gateway: its failures keep their own (older) sentences.
  const CHAT_UNAVAILABLE = "暂时连不上供应商，或它没有给出可用的回答，请稍后再试。";
  const commonChat = common.map(([answer, sentence]) =>
    answer.error === "provider_unavailable" ? [answer, answer.upstreamStatus ? `${CHAT_UNAVAILABLE}（供应商返回的状态码：${answer.upstreamStatus}）` : CHAT_UNAVAILABLE] : [answer, sentence],
  );
  const run = async (provider, cases, model) => {
    const testProvider = vi.fn();
    await openProviders({ providers: [provider], api: { testProvider } });
    for (const [answer, sentence] of cases) {
      testProvider.mockResolvedValueOnce(answer);
      await click(inRow(provider.name).getByRole("button", { name: "测试连接" }));
      const shown = providerRow(provider.name).querySelector('[role="status"], [role="alert"]');
      expect(shown.textContent, JSON.stringify(answer)).toBe(sentence);
    }
    expect(testProvider).toHaveBeenCalledTimes(cases.length);
    for (const args of testProvider.mock.calls) expect(args).toEqual([provider.id, model]);
  };

  it("with saved models: says hi to the first one, and says which and how long it took; a 404 there is no missing list", async () => {
    await run(providerOf(), [
      [{ ok: true, mode: "chat", latencyMs: 812 }, "用 gpt-x 发了一句话，用时 0.8 秒"],
      [{ ok: true, mode: "chat", latencyMs: 12345 }, "用 gpt-x 发了一句话，用时 12.3 秒"],
      ...commonChat,
      [{ ok: false, error: "provider_unavailable", upstreamStatus: "404" }, `${CHAT_UNAVAILABLE}（供应商返回的状态码：404）`],
      [{ ok: false, error: "provider_unavailable", upstreamStatus: "405" }, `${CHAT_UNAVAILABLE}（供应商返回的状态码：405）`],
      [{ ok: false, error: "invalid_request" }, "这个模型已经不在供应商的模型列表里了，请刷新页面后再试。"],
    ], "gpt-x");
  });

  it("without a saved model: the model list, as before (a 404 or 405: no model list there)", async () => {
    await run(providerOf(P2, { name: "空的", models: [] }), [
      [{ ok: true, mode: "list", latencyMs: 400 }, "连接成功，供应商正常回应。"],
      [{ ok: true }, "连接成功，供应商正常回应。"],
      ...common,
      [{ ok: false, error: "provider_unavailable", upstreamStatus: "404" }, NO_LIST("404")],
      [{ ok: false, error: "provider_unavailable", upstreamStatus: "405" }, NO_LIST("405")],
    ], undefined);
  });

  it("under a failure, a folded 详情 with the provider's status and its own words, as plain text; a reply that held the key says so", async () => {
    const testProvider = vi.fn();
    await openProviders({ api: { testProvider } });
    const said = "Model `gpt-x` does not exist\n<b>or</b> you have no access";
    testProvider.mockResolvedValueOnce({ ok: false, error: "provider_unavailable", upstreamStatus: "404", detail: { upstreamStatus: "404", message: said, extra: "x" } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "测试连接" }));
    const details = () => providerRow("我的 OpenAI").querySelector("details");
    expect(details().open).toBe(false);
    expect(details().querySelector("summary").textContent).toBe("详情");
    expect([...details().querySelectorAll("p")].map((p) => p.textContent)).toEqual(["状态码：404", `供应商的回复：${said}`]);
    expect(details().querySelector("b, code")).toBeNull();
    fireEvent.click(details().querySelector("summary"));
    testProvider.mockResolvedValueOnce({ ok: false, error: "provider_rejected", upstreamStatus: "401", detail: { upstreamStatus: "401", message: null, redacted: true } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "测试连接" }));
    expect([...details().querySelectorAll("p")].map((p) => p.textContent)).toEqual(["状态码：401", "供应商的回复里有密钥的一部分，为了安全没有显示。"]);
    // Nothing to tell (no detail, or one that is no object): no 详情.
    for (const answer of [{ ok: false, error: "provider_unavailable" }, { ok: false, error: "provider_unavailable", detail: "text" }, { ok: true, mode: "chat", latencyMs: 5 }]) {
      testProvider.mockResolvedValueOnce(answer);
      await click(inRow("我的 OpenAI").getByRole("button", { name: "测试连接" }));
      expect([answer, details()]).toEqual([answer, null]);
    }
  });

  it("a refused request (not the provider's answer) says why too, and the button shows it is busy meanwhile", async () => {
    const pending = deferred();
    const testProvider = vi.fn(() => pending.promise);
    await openProviders({ api: { testProvider } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "测试连接" }));
    expect(inRow("我的 OpenAI").getByRole("button", { name: "测试中…" }).disabled).toBe(true);
    await act(async () => pending.reject(apiError(429, "rate_limited")));
    await flush();
    expect(providerRow("我的 OpenAI").querySelector('[role="alert"]').textContent).toBe("操作太频繁了，请稍等一分钟再试。");
  });
});

describe("deleting a provider", () => {
  it("asks first; while Agents use it, the refusal lists them and the provider stays", async () => {
    const deleteProvider = vi.fn(async () => {
      throw apiError(409, "provider_in_use", null, { agents: [{ id: AG1, name: "小助手" }, { id: AG2, name: "写作助手" }] });
    });
    await openProviders({ api: { deleteProvider } });
    await click(inRow("我的 OpenAI").getByRole("button", { name: "删除" }));
    expect(dialog().textContent).toContain("不可恢复");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(deleteProvider).not.toHaveBeenCalled();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "删除" }));
    await click(within(dialog()).getByRole("button", { name: "确认删除" }));
    expect(deleteProvider).toHaveBeenCalledWith(P1);
    const users = within(within(dialog()).getByRole("list", { name: "正在使用它的 Agent" })).getAllByRole("listitem");
    expect(users.map((li) => li.textContent)).toEqual(["小助手", "写作助手"]);
    expect(dialog().textContent).toContain("请先给这些 Agent 换一个模型");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(providerRow("我的 OpenAI")).toBeTruthy();
  });

  it("removes it once confirmed", async () => {
    const app = await openProviders();
    await click(inRow("我的 OpenAI").getByRole("button", { name: "删除" }));
    await click(within(dialog()).getByRole("button", { name: "确认删除" }));
    expect(app.api.deleteProvider).toHaveBeenCalledWith(P1);
    expect(dialog()).toBeNull();
    expect(inMain().queryByText("我的 OpenAI", { selector: ".member-body strong" })).toBeNull();
    expect(mainText()).toContain("还没有添加模型供应商");
  });
});

describe("the add and edit forms are pages with addresses", () => {
  const stepHistory = (move) =>
    act(async () => {
      move();
      await vi.advanceTimersByTimeAsync(50);
    });

  it("添加供应商 is /settings/providers/new: Back is the list; Forward brings the typed form back, but the key, which was kept nowhere and is asked for again", async () => {
    await openProviders({ providers: [] });
    await click(inMain().getByRole("button", { name: /添加供应商/ }));
    expect(window.location.pathname).toBe("/settings/providers/new");
    type("名称", "草稿供应商");
    fireEvent.change(keyBox(), { target: { value: "sk-draft-1234567890" } });
    await stepHistory(() => window.history.back());
    expect(window.location.pathname).toBe("/settings/providers");
    expect(inMain().queryByLabelText("名称")).toBeNull();
    await stepHistory(() => window.history.forward());
    expect(window.location.pathname).toBe("/settings/providers/new");
    expect(inMain().getByLabelText("名称").value).toBe("草稿供应商");
    expect(keyBox().value).toBe("");
    expect(keptLine()).toBe("上次没保存的内容还在这里。密钥要重新填。不要了");
    expect(window.location.href).not.toContain("sk-draft");
    expect(JSON.stringify(window.history.state)).not.toContain("sk-draft");
    expect(JSON.stringify({ ...localStorage })).not.toContain("sk-draft");
    expect(JSON.stringify({ ...sessionStorage })).not.toContain("sk-draft");
    // Looked at and left again without a word typed: the key is still missing, and still asked for.
    await stepHistory(() => window.history.back());
    await stepHistory(() => window.history.forward());
    expect(keptLine()).toBe("上次没保存的内容还在这里。密钥要重新填。不要了");
  });

  it("添加供应商 again after 返回, Back or a reload: what was typed is there, with one line that says so; 不要了 empties the form, 撤销 puts it back", async () => {
    await openProviders({ providers: [] });
    const add = () => click(inMain().getByRole("button", { name: /添加供应商/ }));
    await add();
    expect(keptLine()).toBeNull();
    type("名称", "旧草稿");
    type("地址", "https://me:hunter2@relay.example/v1?key=sk-in-address");
    await click(inMain().getByRole("button", { name: /返回/ }));
    await stepHistory(() => {});
    await add();
    expect(inMain().getByLabelText("名称").value).toBe("旧草稿");
    expect(keptLine()).toBe("上次没保存的内容还在这里。不要了");
    // (A password or a key typed into the address is kept no more than one in its own box.)
    expect(inMain().getByLabelText("地址").value).toBe("https://relay.example/v1");
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/hunter2|sk-in-address/);
    // Left before the @ that makes it one: no address yet, and not kept.
    type("地址", "https://me:hunter2");
    expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/hunter2/);
    await stepHistory(() => window.history.back());
    await add();
    expect(inMain().getByLabelText("名称").value).toBe("旧草稿");
    expect(inMain().getByLabelText("地址").value).toBe("");
    expect(keptLine()).toBe("上次没保存的内容还在这里。地址要重新填。不要了");
    await click(inMain().getByRole("button", { name: "不要了" }));
    expect(inMain().getByLabelText("名称").value).toBe("");
    expect(keptLine()).toBeNull();
    await click(screen.getByRole("button", { name: "撤销" }));
    expect(inMain().getByLabelText("名称").value).toBe("旧草稿");
  });

  it("a model taken off the list and not saved is off it when the form is opened again", async () => {
    await openProviders();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    const before = modelNames();
    await click(inMain().getByRole("button", { name: `移除：${before[0]}` }));
    await click(inMain().getByRole("button", { name: /返回/ }));
    await stepHistory(() => {});
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(modelNames()).toEqual(before.slice(1));
    expect(keptLine()).toBe("上次没保存的内容还在这里。不要了");
  });

  it("changed elsewhere: what I did not touch is not kept as mine, and a list of before does not come back over the one saved since", async () => {
    const app = await openProviders();
    const elsewhere = async (change) => {
      app.env.providers[0] = { ...app.env.providers[0], ...change };
      await act(async () => app.layer.actions.loadProviders());
      await flush();
    };
    const edit = () => click(inMain().getByRole("button", { name: /编辑/ }));
    await edit();
    const before = modelNames();
    await elsewhere({ name: "别处的名字" });
    expect(draftKeys()).toEqual([]);
    await click(inMain().getByRole("button", { name: `移除：${before[0]}` }));
    fireEvent.change(keyBox(), { target: { value: "sk-draft-1234567890" } });
    await click(inMain().getByRole("button", { name: /返回/ }));
    await stepHistory(() => {});
    await elsewhere({ models: [...app.env.providers[0].models, { ...app.env.providers[0].models[0], name: "added-elsewhere" }] });
    await edit();
    expect(inMain().getByLabelText("名称").value).toBe("别处的名字");
    expect(modelNames()).toEqual([...before, "added-elsewhere"]);
    expect(keptLine()).toBe("上次没保存的内容还在这里。密钥要重新填。在别处改过的几项，用的是现在保存的。不要了");
  });

  it("the form's own 返回 and 取消 go back to the list; 编辑 is /settings/providers/<id>", async () => {
    await openProviders();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(window.location.pathname).toBe(`/settings/providers/${P1}`);
    await click(inMain().getByRole("button", { name: "取消" }));
    await stepHistory(() => {});
    expect(window.location.pathname).toBe("/settings/providers");
  });

  it("an address of a provider that is not mine shows the list with a notice, at once", async () => {
    window.history.replaceState(null, "", "/settings/providers/00000000-0000-4000-8000-0000000000ee");
    installBrowser();
    window.history.replaceState(null, "", "/settings/providers/00000000-0000-4000-8000-0000000000ee");
    const env = { providers: [providerOf()] };
    await openApp({ sync: () => syncOf([]), api: { listProviders: vi.fn(async () => ({ providers: structuredClone(env.providers) })) }, handlers: { models: () => MODELS } });
    await flush();
    expect(toastText()).toBe("找不到这个模型供应商");
    expect(window.location.pathname).toBe("/settings/providers");
  });

  it("the page's own 取消 forgets what was typed, the key with it: 编辑 again starts from the stored provider", async () => {
    await openProviders();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type("名称", "取消的名字");
    fireEvent.change(keyBox(), { target: { value: "sk-cancelled-1234567890" } });
    expect(draftKeys()).toEqual([`provider:${P1}`]);
    await click(inMain().getByRole("button", { name: "取消" }));
    await stepHistory(() => {});
    expect(draftKeys()).toEqual([]);
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(inMain().getByLabelText("名称").value).not.toBe("取消的名字");
    expect(keyBox().value).toBe("");
    expect(keptLine()).toBeNull();
  });

  it("the browser's Back and Forward keep an edit's draft (that was the point); a save forgets it", async () => {
    await openProviders();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    type("名称", "改了一半");
    await stepHistory(() => window.history.back());
    expect(draftKeys()).toEqual([`provider:${P1}`]);
    await stepHistory(() => window.history.forward());
    expect(inMain().getByLabelText("名称").value).toBe("改了一半");
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(draftKeys()).toEqual([]);
  });

  it("Forward into the form of a provider that was deleted meanwhile shows the list, once, and the entry is the list", async () => {
    const app = await openProviders();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    await stepHistory(() => window.history.back());
    app.env.providers = [];
    await act(async () => app.layer.actions.loadProviders());
    await flush();
    await stepHistory(() => window.history.forward());
    await flush();
    expect(window.location.pathname).toBe("/settings/providers");
    const length = window.history.length;
    await stepHistory(() => window.history.back());
    expect(window.history.length).toBeLessThanOrEqual(length);
  });
});

describe("one provider, several interfaces (design 2026-12-04 §11, T6b)", () => {
  const RELAY = "https://relay.example";
  const ep = (protocol, baseUrl = `${RELAY}/${protocol === "gemini" ? "v1beta" : "v1"}`, override = false) => ({ protocol, baseUrl, override });
  const m = (name, fields = {}) => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 64000, ...fields });
  /** A provider as the service lists it now (§10): its main address, its interfaces, each model with how it is called. */
  const relayOf = (fields = {}) => ({
    id: P1,
    name: "中转站",
    baseUrl: RELAY,
    keyLast4: "abcd",
    endpoints: [ep("anthropic")],
    models: [m("gpt-6-sol", { interface: "anthropic", interfaceBy: "migration", via: "anthropic", basis: "owner" })],
    ...fields,
  });
  const openEdit = async (provider, api = {}) => {
    const app = await openProviders({ providers: [provider], api });
    await click(inRow(provider.name).getByRole("button", { name: "编辑" }));
    return app;
  };
  const save = () => click(inMain().getByRole("button", { name: "保存" }));
  const detectLine = () => document.querySelector(".detect-line")?.textContent ?? null;
  const keyMessage = () => document.getElementById(keyBox().getAttribute("aria-describedby"))?.textContent;
  const addressOf = (label) => interfaceRow(label).querySelector(".interface-address")?.textContent ?? null;
  const ticks = () => Object.values(NAMES).map((label) => interfaceBox(label).checked);
  const NONE_DETECTED = "没有检测到可用的接口。请在“各接口地址”里勾选供应商提供的接口，再保存。";
  const KEY_AGAIN = "接口地址换了域名，需要重新填写密钥。";

  it("the list names every interface of a provider and its one address", async () => {
    await openProviders({ providers: [relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")] })] });
    expect(providerRow("中转站").textContent).toContain("OpenAI Chat Completions、Anthropic Messages · https://relay.example");
  });

  describe("adding: one address, detection, the ticks", () => {
    const start = async (api) => {
      const app = await openProviders({ providers: [], api });
      await click(inMain().getByRole("button", { name: /添加供应商/ }));
      type("名称", "中转站");
      type("地址", "https://relay.example/v1");
      fireEvent.change(keyBox(), { target: { value: KEY } });
      return app;
    };

    it("检测接口 sends the typed address and key (the pre-save route), says what it found in four words, and pre-ticks what is present; saving sends the ticks", async () => {
      const detectInterfaces = vi.fn(async () => detected("present", "present", "present", "not_detected"));
      const app = await start({ detectInterfaces });
      expect(detectLine()).toBeNull();
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      expect(detectInterfaces).toHaveBeenCalledWith({ baseUrl: "https://relay.example/v1", apiKey: KEY });
      expect(detectLine()).toBe("OpenAI Chat Completions 检测通过 · OpenAI Responses 检测通过 · Anthropic Messages 检测通过 · Gemini API 未验证");
      // Folded, it names what is ticked.
      expect(interfacesButton().getAttribute("aria-expanded")).toBe("false");
      expect(interfacesButton().textContent).toBe("各接口地址 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages");
      await openInterfaces();
      expect(ticks()).toEqual([true, true, true, false]);
      expect(interfaceRow("Gemini API").textContent).toContain("未验证，可手动勾选");
      // The key stays in its field (for the save), and nowhere else.
      expect(keyBox().value).toBe(KEY);
      expect(document.documentElement.outerHTML).not.toContain(KEY);
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider).toHaveBeenCalledWith({ name: "中转站", baseUrl: "https://relay.example/v1", apiKey: KEY, interfaces: ["openai_chat", "openai_responses", "anthropic"] });
      expect(occurrences(sentAnywhere(app.api), KEY)).toBe(2);
      expect(document.documentElement.outerHTML).not.toContain(KEY);
    });

    it("the other words: a refused key, a blocked address", async () => {
      const detectInterfaces = vi.fn(async () => detected("key_refused", "key_refused", "blocked", "not_detected"));
      await start({ detectInterfaces });
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(detectLine()).toBe("OpenAI Chat Completions 检测失败（密钥被拒绝） · OpenAI Responses 检测失败（密钥被拒绝） · Anthropic Messages 检测失败（地址被阻止） · Gemini API 未验证");
      expect(interfacesButton().textContent).toBe("各接口地址");
    });

    it("a new address or key makes the result stale: its words go, and so do the ticks it made; the owner's own ticks stay", async () => {
      const detectInterfaces = vi.fn(async () => detected("present", "present", "not_detected", "not_detected"));
      await start({ detectInterfaces });
      await click(inMain().getByRole("button", { name: "检测接口" }));
      await openInterfaces();
      await click(interfaceBox("Gemini API"));
      type("地址", "https://relay.example/api/v3");
      await flush();
      expect(detectLine()).toBeNull();
      expect(ticks()).toEqual([false, false, false, true]);
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(ticks()).toEqual([true, true, false, true]);
      fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
      await flush();
      expect(detectLine()).toBeNull();
      expect(ticks()).toEqual([false, false, false, true]);
    });

    it("saving without 检测接口 runs it first, and saves what is present", async () => {
      const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
      const app = await start({ detectInterfaces });
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider).toHaveBeenCalledWith({ name: "中转站", baseUrl: "https://relay.example/v1", apiKey: KEY, interfaces: ["openai_chat"] });
    });

    it("nothing present: nothing is saved, the page says the next step and opens 各接口地址; ticked by hand, it saves without asking again", async () => {
      // (Each interface asked and answering 400, the measured refusal: not detected.)
      const answered = { detected: NOTHING_DETECTED.detected.map((d) => ({ ...d, upstreamStatus: "400" })) };
      const app = await start({ detectInterfaces: vi.fn(async () => structuredClone(answered)) });
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(app.api.detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider).not.toHaveBeenCalled();
      expect(inMain().getByText(NONE_DETECTED).getAttribute("role")).toBe("alert");
      expect(interfaceList()).not.toBeNull();
      expect(keyBox().value).toBe(KEY);
      await click(interfaceBox("Anthropic Messages"));
      expect(inMain().queryByText(NONE_DETECTED)).toBeNull();
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(app.api.detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider).toHaveBeenCalledWith({ name: "中转站", baseUrl: "https://relay.example/v1", apiKey: KEY, interfaces: ["anthropic"] });
    });

    const REFUSED = "供应商拒绝了这个密钥。请检查密钥是否填对，再保存。";
    const saidOfKey = () => document.getElementById(keyBox().getAttribute("aria-describedby")).textContent;

    it.each(["检测接口", "保存并选择模型"])("a refused key (%s): said at once at the key's field, once, with nothing to tick by hand; a new key takes it away", async (press) => {
      const frames = []; // (focusInvalid moves the focus on the next frame)
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((run) => frames.push(run));
      const app = await start({ detectInterfaces: vi.fn(async () => detected("key_refused", "key_refused", "not_detected", "not_detected")) });
      await click(inMain().getByRole("button", { name: press }));
      expect(app.api.createProvider).not.toHaveBeenCalled();
      expect(inMain().getAllByRole("alert").map((e) => e.textContent)).toEqual([REFUSED]);
      expect(saidOfKey()).toBe(REFUSED);
      for (const run of frames) run(0);
      expect(document.activeElement).toBe(keyBox());
      expect(interfaceList()).toBeNull();
      fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
      await flush();
      expect(inMain().queryByText(REFUSED)).toBeNull();
    });

    it("one interface refuses the key and another took it: never called a wrong key", async () => {
      for (const answers of [
        detected("key_refused", "key_refused", "present", "not_detected"),
        detected("key_refused", "key_refused", "unpaid", "not_detected"),
        detected("key_refused", "key_refused", "failed", "not_detected"), // (Read there and then too slow: that one may take it.)
        { detected: detected("key_refused", "key_refused", "not_detected", "not_detected").detected.map((d) => (d.protocol === "anthropic" ? { ...d, upstreamStatus: "400" } : d)) },
      ]) {
        await start({ detectInterfaces: vi.fn(async () => structuredClone(answers)) });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(detectLine()).toContain("OpenAI Chat Completions 检测失败（密钥被拒绝）");
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(document.body.textContent).not.toContain(REFUSED);
        cleanup();
      }
    });

    it("an account without money: nothing is wrong with the key or the address, and it can still be saved by ticking", async () => {
      const app = await start({ detectInterfaces: vi.fn(async () => detected("unpaid", "unpaid", "not_detected", "unpaid")) });
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(app.api.createProvider).not.toHaveBeenCalled();
      expect(inMain().getByText(/^供应商说这个账户的余额不足/).getAttribute("role")).toBe("alert");
      expect(interfaceRow("Anthropic Messages").textContent).toMatch(/未验证|检测失败/);
    });

    it("an address of its own typed before saving ticks its row and goes with the ticks; detection is sent it too", async () => {
      const app = await start();
      await openInterfaces();
      await click(within(interfaceRow("Anthropic Messages")).getByRole("button", { name: "填写：Anthropic Messages" }));
      fireEvent.change(inMain().getByLabelText("Anthropic Messages 的地址"), { target: { value: "https://claude.relay.example" } });
      await flush();
      expect(interfaceBox("Anthropic Messages").checked).toBe(true);
      expect(addressOf("Anthropic Messages")).toBe("https://claude.relay.example/v1/messages");
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(app.api.detectInterfaces).toHaveBeenCalledWith({ baseUrl: "https://relay.example/v1", apiKey: KEY, overrides: [{ protocol: "anthropic", baseUrl: "https://claude.relay.example" }] });
      await click(inMain().getByRole("button", { name: "保存并选择模型" }));
      expect(app.api.createProvider).toHaveBeenCalledWith({
        name: "中转站",
        baseUrl: "https://relay.example/v1",
        apiKey: KEY,
        interfaces: ["anthropic"],
        overrides: [{ protocol: "anthropic", baseUrl: "https://claude.relay.example" }],
      });
    });
  });

  it("a recent reply on the current address survives a missing probe candidate, and an edited address has no such history", async () => {
    const provider = relayOf({ models: [m("deepseek-chat", { via: "anthropic", basis: "kept", interface: "anthropic", interfaceBy: "kept", replied: ["anthropic"] })] });
    const detectProviderInterfaces = vi.fn(async () => detected("present", "failed", "not_detected", "not_detected"));
    await openEdit(provider, { detectProviderInterfaces });
    await openInterfaces();
    expect(interfaceRow("Anthropic Messages").textContent).toContain("最近调用成功");
    expect(interfaceRow("OpenAI Chat Completions").textContent).toContain("未验证");
    expect(modelRow("deepseek-chat").querySelector(".model-route").textContent).toContain("原来的接口");
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(detectLine()).toBe("OpenAI Chat Completions 检测通过 · OpenAI Responses 检测失败 · Anthropic Messages 最近调用成功 · Gemini API 未验证");
    type("地址", "https://relay.example/other");
    expect(interfaceRow("Anthropic Messages").textContent).toContain("未验证");
    expect(interfaceRow("Anthropic Messages").textContent).not.toContain("最近调用成功");
  });

  it.each([
    ["key_refused", "检测失败（密钥被拒绝）"],
    ["unpaid", "检测失败（账户余额不足）"],
    ["blocked", "检测失败（地址被阻止）"],
    ["failed", "检测失败"],
    ["not_detected", "检测失败", "404"],
  ])("a fresh %s answer takes precedence over an earlier reply in the interface row and the detection summary", async (result, words, status) => {
    const provider = relayOf({ models: [m("deepseek-chat", { via: "anthropic", replied: ["anthropic"] })] });
    const answer = detected("present", "not_detected", result, "not_detected");
    if (status) answer.detected[2].upstreamStatus = status;
    await openEdit(provider, { detectProviderInterfaces: vi.fn(async () => answer) });
    await openInterfaces();
    expect(interfaceRow("Anthropic Messages").textContent).toContain("最近调用成功");
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(interfaceRow("Anthropic Messages").textContent).toContain(words);
    expect(detectLine()).toContain(`Anthropic Messages ${words}`);
  });

  it.each([
    ["taken by that one alone", "present", false],
    ["refused by all", "key_refused", true],
  ])("the saved key %s, then 测试 of the one passes: the key is not called a wrong one", async (_said, result, before) => {
    const REFUSED = "供应商拒绝了这个密钥。请检查密钥是否填对，再保存。";
    await openEdit(relayOf(), { detectProviderInterfaces: vi.fn(async () => detected("key_refused", "key_refused", result, "key_refused")) });
    await openInterfaces();
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(document.body.textContent.includes(REFUSED)).toBe(before);
    await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
    expect(document.body.textContent).not.toContain(REFUSED);
  });

  it("tests the chosen refused model and shows only its own fresh proof without losing edits", async () => {
    const refused = { via: "anthropic", basis: "kept", interface: "anthropic", interfaceBy: "kept", refused: true };
    const provider = relayOf({
      endpoints: [ep("openai_chat"), ep("anthropic")],
      models: [m("first", { ...refused, replied: ["openai_chat"] }), m("second", refused)],
    });
    const app = await openEdit(provider);
    await openInterfaces();
    const choose = inMain().getByRole("combobox", { name: "测试模型" });
    fireEvent.change(choose, { target: { value: "second" } });
    const row = () => interfaceRow("OpenAI Chat Completions").textContent;
    expect(row().includes("最近调用成功")).toBe(false);
    app.api.listProviders.mockResolvedValueOnce({ providers: [{ ...provider, models: provider.models.map((model) => ({ ...model, replied: ["openai_chat"] })) }] });
    type("名称", "edited");
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
    expect(app.api.testProvider.mock.calls[0][1] === "second").toBe(true);
    expect(row().includes("最近调用成功")).toBe(true);
    expect(inMain().getByLabelText("名称").value === "edited").toBe(true);
    fireEvent.change(choose, { target: { value: "first" } });
    expect(row().includes("用时")).toBe(false);
    fireEvent.change(choose, { target: { value: "second" } });
    await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
    expect(app.api.testProvider.mock.calls[1][1] === "second").toBe(true);
  });

  it("refreshes the open editor when the current model is refused during a test", async () => {
    const provider = relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")], models: [m("target", { via: "anthropic" })] });
    const app = await openEdit(provider);
    await openInterfaces();
    app.api.testProvider.mockResolvedValueOnce({ ok: false, error: "model_refused", protocol: "anthropic" });
    app.api.listProviders.mockResolvedValueOnce({ providers: [{ ...provider, models: [{ ...provider.models[0], refused: true }] }] });
    await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
    expect(app.api.testProvider.mock.calls[1][1] === "target").toBe(true);
  });

  it("does not test saved settings over an unsaved change to the model being tested", async () => {
    const app = await openEdit(relayOf());
    await openInterfaces();
    const row = within(modelRow("gpt-6-sol"));
    await click(row.getByRole("button", { name: /高级/ }));
    fireEvent.change(row.getByLabelText("上下文容量"), { target: { value: "32000" } });
    await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
    expect(app.api.testProvider).toHaveBeenCalledTimes(0);
  });

  it("after a permanent refusal the other interface can answer that model before a save offers repair", async () => {
    const provider = relayOf({
      endpoints: [ep("openai_chat"), ep("anthropic")],
      models: [m("gpt-6-sol", { via: "anthropic", basis: "kept", interface: "anthropic", interfaceBy: "kept", refused: true })],
    });
    const testProvider = vi.fn(async () => ({ ok: true, mode: "chat", protocol: "openai_chat", latencyMs: 4 }));
    const patchProvider = vi.fn(async () => provider);
    await openEdit(provider, { testProvider, patchProvider });
    await openInterfaces();
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
    expect(testProvider.mock.calls[0].slice(0, 3)).toEqual([P1, "gpt-6-sol", "openai_chat"]);
    await save();
    expect(patchProvider).toHaveBeenCalledWith(P1, { repair: { model: "gpt-6-sol", protocol: "openai_chat" } });
  });

  it("a test answered by thinking alone shows the connection works but does not name that interface for the repair", async () => {
    const provider = relayOf({
      endpoints: [ep("openai_chat"), ep("anthropic")],
      models: [m("gpt-6-sol", { via: "anthropic", basis: "kept", interface: "anthropic", interfaceBy: "kept", refused: true })],
    });
    const testProvider = vi.fn(async () => ({ ok: true, mode: "chat", protocol: "openai_chat", latencyMs: 4, proved: false }));
    const patchProvider = vi.fn(async () => provider);
    await openEdit(provider, { testProvider, patchProvider });
    await openInterfaces();
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
    await save();
    expect(patchProvider).toHaveBeenCalledWith(P1, { repair: { model: "gpt-6-sol" } });
  });

  it("editing, 检测接口 asks with the saved key (only an address typed over the saved one is sent), or with a new key typed; it ticks nothing", async () => {
    const detectProviderInterfaces = vi.fn(async () => detected("present", "not_detected", "present", "blocked"));
    const app = await openEdit(relayOf(), { detectProviderInterfaces });
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(detectProviderInterfaces.mock.calls[0][0]).toBe(P1);
    expect(detectProviderInterfaces.mock.calls[0][1]).toBeUndefined();
    expect(detectLine()).toBe("OpenAI Chat Completions 检测通过 · OpenAI Responses 未验证 · Anthropic Messages 检测通过 · Gemini API 检测失败（地址被阻止）");
    await openInterfaces();
    expect(ticks()).toEqual([false, false, true, false]);
    type("地址", "https://relay.example/api/v3");
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(detectProviderInterfaces.mock.calls[1]).toEqual([P1, { baseUrl: "https://relay.example/api/v3" }]);
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await click(inMain().getByRole("button", { name: "检测接口" }));
    expect(app.api.detectInterfaces).toHaveBeenCalledWith({ baseUrl: "https://relay.example/api/v3", apiKey: NEW_KEY });
    expect(keyBox().value).toBe(NEW_KEY);
    expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
  });

  it("各接口地址 is folded to its ticks; open, each row follows the main address or has its own: 填写 ticks it, 清除 takes it off; the save sends the ticks and what changed of the addresses", async () => {
    const provider = relayOf({ endpoints: [ep("openai_chat"), ep("anthropic", "https://other.example/claude/v1", true)] });
    const app = await openEdit(provider);
    expect(interfacesButton().textContent).toBe("各接口地址 OpenAI Chat Completions、Anthropic Messages");
    expect(interfacesButton().getAttribute("aria-expanded")).toBe("false");
    expect(interfaceList()).toBeNull();
    await openInterfaces();
    expect(document.getElementById(interfacesButton().getAttribute("aria-controls"))).toBe(interfaceList());
    expect(addressOf("OpenAI Chat Completions")).toBe("跟随主地址 · https://relay.example/v1/chat/completions");
    expect(inMain().getByLabelText("Anthropic Messages 的地址").value).toBe("https://other.example/claude/v1");
    expect(addressOf("Anthropic Messages")).toBe("https://other.example/claude/v1/messages");
    expect(interfaceBox("Gemini API").checked).toBe(false);
    await click(within(interfaceRow("Anthropic Messages")).getByRole("button", { name: "清除：Anthropic Messages" }));
    expect(inMain().queryByLabelText("Anthropic Messages 的地址")).toBeNull();
    expect(addressOf("Anthropic Messages")).toBe("跟随主地址 · https://relay.example/v1/messages");
    await click(within(interfaceRow("Gemini API")).getByRole("button", { name: "填写：Gemini API" }));
    fireEvent.change(inMain().getByLabelText("Gemini API 的地址"), { target: { value: "not an address" } });
    await flush();
    expect(interfaceBox("Gemini API").checked).toBe(true);
    await save();
    expect(app.api.patchProvider).not.toHaveBeenCalled();
    expect(inMain().getByLabelText("Gemini API 的地址").getAttribute("aria-invalid")).toBe("true");
    fireEvent.change(inMain().getByLabelText("Gemini API 的地址"), { target: { value: "https://relay.example/google#" } });
    await flush();
    expect(addressOf("Gemini API")).toBe("https://relay.example/google/models/<模型>:streamGenerateContent");
    // A new main address moves every row that follows it.
    type("地址", "https://relay.example/api/v3");
    await flush();
    expect(addressOf("OpenAI Chat Completions")).toBe("跟随主地址 · https://relay.example/api/v3/chat/completions");
    await save();
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      baseUrl: "https://relay.example/api/v3",
      interfaces: ["openai_chat", "anthropic", "gemini"],
      overrides: [
        { protocol: "anthropic", baseUrl: null },
        { protocol: "gemini", baseUrl: "https://relay.example/google#" },
      ],
    });
  });

  it("the last tick cannot be taken off, and says why", async () => {
    await openEdit(relayOf());
    await openInterfaces();
    expect(interfaceBox("Anthropic Messages").disabled).toBe(true);
    expect(interfaceRow("Anthropic Messages").textContent).toContain("至少保留一个接口。");
    await click(interfaceBox("OpenAI Chat Completions"));
    expect(interfaceBox("Anthropic Messages").disabled).toBe(false);
    expect(interfaceBox("OpenAI Chat Completions").disabled).toBe(false);
    await click(interfaceBox("Anthropic Messages"));
    expect(interfaceBox("OpenAI Chat Completions").disabled).toBe(true);
    expect(interfacesButton().textContent).toBe("各接口地址 OpenAI Chat Completions");
  });

  it("key_required: an address on an origin the key was not entered for asks for the key, but the service decides; its own 400 says the same at the key", async () => {
    const patchProvider = vi.fn(async (_id, patch) => ({ ...relayOf(), ...(patch.apiKey ? { keyLast4: patch.apiKey.slice(-4) } : {}) }));
    patchProvider.mockRejectedValueOnce(apiError(400, "key_required"));
    await openEdit(relayOf(), { patchProvider });
    await openInterfaces();
    await click(within(interfaceRow("Gemini API")).getByRole("button", { name: "填写：Gemini API" }));
    fireEvent.change(inMain().getByLabelText("Gemini API 的地址"), { target: { value: "https://elsewhere.example/v1beta" } });
    await flush();
    // Asked (the hint), not decided: the page does not know every origin the key was entered for.
    expect(keyMessage()).toBe(KEY_AGAIN);
    expect(keyBox().getAttribute("aria-invalid")).toBeNull();
    // Back on the main address's origin; the service still refuses (a key saved before for fewer origins).
    await click(within(interfaceRow("Gemini API")).getByRole("button", { name: "清除：Gemini API" }));
    expect(keyBox().getAttribute("aria-invalid")).toBeNull();
    await save();
    expect(patchProvider).toHaveBeenCalledTimes(1);
    expect(patchProvider).toHaveBeenCalledWith(P1, { interfaces: ["anthropic", "gemini"] });
    expect(keyBox().getAttribute("aria-invalid")).toBe("true");
    expect(keyMessage()).toBe(KEY_AGAIN);
    expect(occurrences(mainText(), KEY_AGAIN)).toBe(1);
    expect(toastText()).toBeNull();
    fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
    await save();
    expect(patchProvider).toHaveBeenLastCalledWith(P1, { interfaces: ["anthropic", "gemini"], apiKey: NEW_KEY });
    expect(toastText()).toBe("供应商已保存");
  });

  it("each model says which interface it goes through and why; one that cannot be called says why and the next step", async () => {
    await openEdit(
      relayOf({
        endpoints: [ep("openai_chat"), ep("anthropic")],
        models: [
          m("gpt-6-sol", { via: "openai_chat", basis: "declared", declared: ["openai_chat"] }),
          m("claude-sonnet-5-5", { via: "anthropic", basis: "family" }),
          m("mine", { interface: "anthropic", interfaceBy: "owner", via: "anthropic", basis: "owner" }),
          m("house", { via: "openai_chat", basis: "default" }),
          m("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] }),
          m("old-sync", { unavailable: "address_changed" }),
        ],
      }),
    );
    const route = (name) => modelRow(name).querySelector(".model-route").textContent;
    expect(route("gpt-6-sol")).toBe("OpenAI Chat Completions（供应商声明）");
    expect(route("claude-sonnet-5-5")).toBe("Anthropic Messages（模型家族）");
    expect(route("mine")).toBe("Anthropic Messages（你选的）");
    expect(route("house")).toBe("OpenAI Chat Completions（默认）");
    expect(route("o9-pro")).toBe("不可用：供应商说明这个模型要通过 OpenAI Responses 使用，但这个供应商没有启用它。请在“各接口地址”里勾选它，或在这个模型的“高级”里选一个接口。");
    expect(route("old-sync")).toBe("不可用：接口地址改过以后还没有重新同步，不知道这个模型该走哪个接口。请点“同步模型”，或在这个模型的“高级”里选一个接口。");
    expect(mainText()).not.toContain("稍后");
  });

  describe("高级 › 接口", () => {
    const provider = () =>
      relayOf({
        endpoints: [ep("openai_chat"), ep("anthropic")],
        models: [
          m("gpt-6-sol", { interface: "anthropic", interfaceBy: "migration", via: "openai_chat", basis: "family" }),
          m("mine", { interface: "openai_chat", interfaceBy: "owner", via: "openai_chat", basis: "owner" }),
          m("plain", { via: "openai_chat", basis: "default" }),
        ],
      });
    const select = async (name) => {
      if (!within(modelRow(name)).queryByLabelText("接口")) await click(within(modelRow(name)).getByRole("button", { name: `高级设置：${name}` }));
      return within(modelRow(name)).getByLabelText("接口");
    };

    it("自动 or one of the ticked interfaces; a migration pin reads as 自动; untouched, nothing of it is sent", async () => {
      const app = await openEdit(provider());
      const sol = await select("gpt-6-sol");
      expect([...sol.querySelectorAll("option")].map((o) => [o.value, o.textContent])).toEqual([
        ["", "自动"],
        ["openai_chat", "OpenAI Chat Completions"],
        ["anthropic", "Anthropic Messages"],
      ]);
      expect(sol.value).toBe("");
      expect((await select("mine")).value).toBe("openai_chat");
      type("名称", "中转站二");
      await save();
      expect(app.api.patchProvider).toHaveBeenLastCalledWith(P1, { name: "中转站二" });
    });

    it("a choice, and a return to 自动 (null), are sent for those models only", async () => {
      const app = await openEdit(provider());
      fireEvent.change(await select("gpt-6-sol"), { target: { value: "anthropic" } });
      fireEvent.change(await select("mine"), { target: { value: "" } });
      await save();
      expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
        models: [
          { name: "gpt-6-sol", vision: false, pdf: false, reasoning: false, contextTokens: 64000, interface: "anthropic" },
          { name: "mine", vision: false, pdf: false, reasoning: false, contextTokens: 64000, interface: null },
          { name: "plain", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        ],
      });
    });
  });

  describe("route_change: the one question before a save that sends a live Agent's turns elsewhere", () => {
    const CHANGES = [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: { protocol: "anthropic", url: `${RELAY}/v1/messages`, state: "unverified" }, to: { protocol: "openai_chat", url: `${RELAY}/v1/chat/completions`, state: "unverified" } }];
    const QUESTION = "保存后，下面的 Agent 之后的对话会发到新的接口或地址：Sol（gpt-6-sol）：Anthropic Messages · https://relay.example/v1/messages → OpenAI Chat Completions · https://relay.example/v1/chat/completions（未验证）。确定保存吗？";
    const refusingOnce = () => {
      const patchProvider = vi.fn(async (_id, patch) => ({ ...relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")] }), ...(patch.apiKey ? { keyLast4: patch.apiKey.slice(-4) } : {}) }));
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: CHANGES }));
      return patchProvider;
    };
    const tickChatAndSave = async (patchProvider, key) => {
      await openEdit(relayOf(), { patchProvider });
      await tickInterface("OpenAI Chat Completions");
      if (key) fireEvent.change(keyBox(), { target: { value: key } });
      await save();
    };

    it("asks for a new test if the proposed move disappears before confirmation", async () => {
      const patchProvider = refusingOnce();
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: [] }));
      await tickChatAndSave(patchProvider);
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(dialog() === null).toBe(true);
      expect(mainText().includes("重新测试")).toBe(true);
    });

    it("confirms only the destinations shown, including after the server replaces a stale question", async () => {
      const patchProvider = refusingOnce();
      const changed = [{ ...CHANGES[0], to: { ...CHANGES[0].to, url: `${RELAY}/other/v1/chat/completions`, state: "recent" } }];
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: changed }));
      await tickChatAndSave(patchProvider);
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(dialog().textContent.includes("/other/")).toBe(true);
      expect(patchProvider.mock.calls[1][1].confirm === true).toBe(false);
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(patchProvider.mock.calls[2][1].confirm[0].to.url).toBe(changed[0].to.url);
    });

    it("asks it with the Agents and where they go; 保存 sends the same save again with confirm", async () => {
      const patchProvider = refusingOnce();
      await tickChatAndSave(patchProvider);
      expect(patchProvider).toHaveBeenCalledWith(P1, { interfaces: ["openai_chat", "anthropic"] });
      expect(dialog().querySelector(".modal-body").textContent).toBe(QUESTION);
      expect(toastText()).toBeNull();
      expect(within(dialog().querySelector(".modal-foot")).getAllByRole("button").map((b) => b.textContent)).toEqual(["取消", "保存"]);
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(patchProvider).toHaveBeenCalledTimes(2);
      expect(patchProvider).toHaveBeenLastCalledWith(P1, { interfaces: ["openai_chat", "anthropic"], confirm: CHANGES });
      expect(dialog()).toBeNull();
      expect(toastText()).toBe("供应商已保存");
    });

    it("取消 sends nothing more and keeps the form as it was", async () => {
      const patchProvider = refusingOnce();
      await tickChatAndSave(patchProvider);
      const question = dialog();
      expect(document.getElementById(question.getAttribute("aria-describedby"))?.textContent === QUESTION).toBe(true);
      // jsdom gives nothing a layout. Let just the button we expect the layer to return to pass focusRules' visibility check.
      const opener = inMain().getByRole("button", { name: "保存", hidden: true });
      opener.getClientRects = () => [opener.getBoundingClientRect()];
      await click(within(question).getByRole("button", { name: "取消" }));
      expect(dialog()).toBeNull();
      expect(document.activeElement === opener).toBe(true);
      expect(patchProvider).toHaveBeenCalledTimes(1);
      expect(interfaceBox("OpenAI Chat Completions").checked).toBe(true);
      expect(inMain().getByRole("button", { name: "保存" })).toBeTruthy();
    });

    it("with a new key: the key goes again with confirm, and is shown nowhere", async () => {
      const patchProvider = refusingOnce();
      await tickChatAndSave(patchProvider, NEW_KEY);
      expect(keyBox().value).toBe("");
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(patchProvider).toHaveBeenLastCalledWith(P1, { interfaces: ["openai_chat", "anthropic"], apiKey: NEW_KEY, confirm: CHANGES });
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
    });

    it("with a new key, 取消: the key is not kept, and the field asks for it again", async () => {
      const patchProvider = refusingOnce();
      await tickChatAndSave(patchProvider, NEW_KEY);
      await click(within(dialog()).getByRole("button", { name: "取消" }));
      expect(patchProvider).toHaveBeenCalledTimes(1);
      expect(keyMessage()).toBe("上次填写的密钥没有保存，请重新填写；如果不想更换，点“保留原密钥”。");
    });
  });

  describe("同步模型 applies what was listed (listingRev)", () => {
    const entry = (name, fields = {}) => ({ name, vision: false, pdf: false, reasoning: false, chat: true, known: false, added: false, ...fields });
    const answer = (listingRev, fields = {}) => ({
      ok: true,
      listed: [entry("gpt-6-sol", { added: true, via: "anthropic" }), entry("house-blend", { via: "openai_chat" }), entry("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] })],
      source: "upstream",
      unlisted: [],
      listingRev,
      ...fields,
    });
    const provider = () => relayOf({ endpoints: [ep("openai_chat"), ep("anthropic"), ep("gemini")] });
    const openSync = async (api) => {
      const app = await openEdit(provider(), api);
      await click(inMain().getByRole("button", { name: "同步模型" }));
      return app;
    };
    const rowOf = (name) => within(dialog()).getByText(name, { selector: "strong" }).closest("li");
    const done = () => click(within(dialog()).getByRole("button", { name: "完成" }));

    it("says which interface gave no list, and why a listed model could not be called", async () => {
      await openSync({ listProviderModels: vi.fn(async () => answer(3, { unlisted: ["gemini"] })) });
      expect(dialog().textContent).toContain("Gemini API 没有给出模型列表。");
      expect(rowOf("o9-pro").textContent).toContain("供应商说明这个模型要通过 OpenAI Responses 使用，但这个供应商没有启用它。");
    });

    it("完成 sends the models with the listing's revision; with nothing added, the revision alone (what was listed is applied to the saved models)", async () => {
      const app = await openSync({ listProviderModels: vi.fn(async () => answer(3)) });
      await done();
      expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { listingRev: 3 });
      await click(inMain().getByRole("button", { name: "同步模型" }));
      await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
      await done();
      expect(app.api.patchProvider).toHaveBeenLastCalledWith(P1, {
        models: [
          { name: "gpt-6-sol", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
          { name: "house-blend" },
        ],
        listingRev: 3,
      });
    });

    it("listing_stale: the list is read again, the dialog says so and keeps what was added; 完成 then sends the new revision", async () => {
      const listProviderModels = vi.fn(async () => answer(4));
      listProviderModels.mockResolvedValueOnce(answer(3));
      const patchProvider = vi.fn(async () => ({ ...provider(), models: [m("gpt-6-sol"), m("house-blend")] }));
      patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
      await openSync({ listProviderModels, patchProvider });
      await click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
      await done();
      expect(patchProvider.mock.calls[0][1].listingRev).toBe(3);
      expect(listProviderModels).toHaveBeenCalledTimes(2);
      expect(dialog()).not.toBeNull();
      expect(within(dialog()).getByRole("status").textContent).toBe("这个供应商的设置刚刚在别处改过，模型列表已经重新读取。请再点一次“完成”。");
      expect(modelNames()).toEqual(["gpt-6-sol", "house-blend"]);
      expect(rowOf("house-blend").textContent).toContain("已添加");
      await done();
      expect(patchProvider).toHaveBeenCalledTimes(2);
      expect(patchProvider.mock.calls[1][1].listingRev).toBe(4);
      expect(dialog()).toBeNull();
      expect(toastText()).toBe("已保存 2 个模型");
    });

    it("cancelling the route question after 完成 returns to 同步模型 on the form, even though the first dialog is gone", async () => {
      const patchProvider = vi.fn(async () => provider());
      const changes = [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: null, to: { protocol: "openai_chat", origin: RELAY } }];
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes }));
      await openSync({ listProviderModels: vi.fn(async () => answer(3)), patchProvider });
      await done();
      const opener = inMain().getByRole("button", { name: "同步模型", hidden: true });
      opener.getClientRects = () => [opener.getBoundingClientRect()];
      await click(within(dialog()).getByRole("button", { name: "取消" }));
      expect(document.activeElement === opener).toBe(true);
      expect(patchProvider).toHaveBeenCalledTimes(1);
    });

    it("route_change on 完成: the question takes the dialog's place; 保存 applies it with confirm", async () => {
      const changes = [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: { protocol: "anthropic", origin: RELAY }, to: { protocol: "openai_chat", origin: RELAY } }];
      const patchProvider = vi.fn(async () => provider());
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes }));
      await openSync({ listProviderModels: vi.fn(async () => answer(3)), patchProvider });
      await done();
      expect(dialog().querySelector(".modal-body").textContent).toContain("Sol（gpt-6-sol）：Anthropic Messages · relay.example → OpenAI Chat Completions · relay.example");
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(patchProvider).toHaveBeenLastCalledWith(P1, { listingRev: 3, confirm: changes });
      expect(dialog()).toBeNull();
    });

    describe("7. no save carries names from a listing without its revision, nor drops the owner's other edits", () => {
      const SOL = { name: "gpt-6-sol", vision: false, pdf: false, reasoning: false, contextTokens: 64000 };
      const BLEND = { name: "house-blend" };
      const RELISTED = "这个供应商的设置刚刚在别处改过，模型列表已经重新读取。请再点一次“保存”。";
      const DROPPED = "接口地址改过以后，之前读取的模型列表已经过期，没有保存。请再点一次“保存”，然后重新点“同步模型”。";
      const addBlend = () => click(within(rowOf("house-blend")).getByRole("button", { name: "添加：house-blend" }));
      const closeDialog = () => click(within(dialog()).getByRole("button", { name: "关闭" }));
      const twoListings = () => {
        const listProviderModels = vi.fn(async () => answer(4));
        listProviderModels.mockResolvedValueOnce(answer(3));
        return listProviderModels;
      };

      it("a model added from the list, the dialog closed without 完成: 保存 sends it with the listing's revision", async () => {
        const app = await openSync({ listProviderModels: vi.fn(async () => answer(3)) });
        await addBlend();
        await closeDialog();
        await save();
        expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { models: [SOL, BLEND], listingRev: 3 });
      });

      it("a new key leaves the old list behind before saving and keeps the other edits", async () => {
        const listProviderModels = vi.fn(async () => answer(3));
        const app = await openSync({ listProviderModels });
        await addBlend();
        await closeDialog();
        fireEvent.change(keyBox(), { target: { value: KEY } });
        await save();
        expect(app.api.patchProvider.mock.calls.length).toBe(0);
        expect(listProviderModels.mock.calls.length).toBe(1);
        expect(mainText().includes("请先保存新密钥")).toBe(true);
        expect(modelNames().length).toBe(1);
        await save();
        expect(app.api.patchProvider.mock.calls.length).toBe(1);
        expect(Object.keys(app.api.patchProvider.mock.calls[0][1])).toEqual(["apiKey"]);
      });

      it("the same after Back and Forward: the revision waits with the draft", async () => {
        const stepHistory = (move) =>
          act(async () => {
            move();
            await vi.advanceTimersByTimeAsync(50);
          });
        const app = await openSync({ listProviderModels: vi.fn(async () => answer(3)) });
        await addBlend();
        await closeDialog();
        await stepHistory(() => window.history.back());
        await stepHistory(() => window.history.forward());
        expect(modelNames()).toEqual(["gpt-6-sol", "house-blend"]);
        await save();
        expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { models: [SOL, BLEND], listingRev: 3 });
      });

      it("保存 answered listing_stale (no address in the save): the list is read again, the form says so and keeps every edit; 保存 again sends the new revision", async () => {
        const listProviderModels = twoListings();
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await closeDialog();
        type("名称", "中转站二");
        await save();
        expect(patchProvider.mock.calls[0][1]).toEqual({ name: "中转站二", models: [SOL, BLEND], listingRev: 3 });
        expect(listProviderModels).toHaveBeenCalledTimes(2);
        expect(mainText()).toContain(RELISTED);
        expect(mainText()).not.toContain("稍后");
        expect(modelNames()).toEqual(["gpt-6-sol", "house-blend"]);
        expect(inMain().getByLabelText("名称").value).toBe("中转站二");
        await save();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { name: "中转站二", models: [SOL, BLEND], listingRev: 4 });
      });

      it("a save that moves an address answered listing_stale: the listing's names are not kept (they could only go without their revision); the address and the other edits are", async () => {
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels: vi.fn(async () => answer(3)), patchProvider });
        await addBlend();
        await closeDialog();
        type("地址", "https://relay.example/v2");
        type("名称", "中转站二");
        await save();
        expect(patchProvider.mock.calls[0][1]).toEqual({ name: "中转站二", baseUrl: "https://relay.example/v2", models: [SOL, BLEND], listingRev: 3 });
        expect(mainText()).toContain(DROPPED);
        expect(modelNames()).toEqual(["gpt-6-sol"]);
        await save();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { name: "中转站二", baseUrl: "https://relay.example/v2" });
      });

      it("the question's 保存 answered listing_stale: read again, said in the form; 保存 sends the new revision", async () => {
        const listProviderModels = twoListings();
        const changes = [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: { protocol: "anthropic", origin: RELAY }, to: { protocol: "openai_chat", origin: RELAY } }];
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes })).mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await done();
        await click(within(dialog()).getByRole("button", { name: "保存" }));
        expect(patchProvider.mock.calls[1][1]).toEqual({ models: [SOL, BLEND], listingRev: 3, confirm: changes });
        expect(dialog()).toBeNull();
        expect(mainText()).toContain(RELISTED);
        expect(modelNames()).toEqual(["gpt-6-sol", "house-blend"]);
        await save();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { models: [SOL, BLEND], listingRev: 4 });
      });

      it("完成 waits while the list is read again", async () => {
        const again = deferred();
        const listProviderModels = vi.fn(() => again.promise);
        listProviderModels.mockResolvedValueOnce(answer(3));
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await done();
        expect(within(dialog()).getByRole("button", { name: "完成" }).disabled).toBe(true);
        await done();
        expect(patchProvider).toHaveBeenCalledTimes(1);
        await act(async () => again.resolve(answer(4)));
        await flush();
        await done();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { models: [SOL, BLEND], listingRev: 4 });
      });

      it("a list read the service answers listing_stale (an edit committed meanwhile) is read again, not shown as a failure", async () => {
        const listProviderModels = vi.fn(async () => answer(5));
        listProviderModels.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels });
        expect(listProviderModels).toHaveBeenCalledTimes(2);
        expect(within(dialog()).queryByRole("alert")).toBeNull();
        expect(dialog().textContent).toContain("这个供应商的设置刚刚在别处改过，模型列表已经重新读取。");
        expect(rowOf("house-blend")).toBeTruthy();
      });

      // Re-review of fix round 1 (prov-T6b-rereview-codex.md, 7; night of 12-08).
      /** The list as read again after another tab changed the addresses: house-blend is no longer on it. */
      const withoutBlend = (rev) => answer(rev, { listed: [entry("gpt-6-sol", { added: true, via: "anthropic" })] });

      it("保存 met listing_stale and the list read again no longer has a name taken from the old one: it leaves the form and the form names it; the next 保存 carries no revision for it", async () => {
        const listProviderModels = vi.fn(async () => withoutBlend(4));
        listProviderModels.mockResolvedValueOnce(answer(3));
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await closeDialog();
        type("名称", "中转站二");
        await save();
        expect(listProviderModels).toHaveBeenCalledTimes(2);
        expect(mainText()).toContain("这个供应商的设置刚刚在别处改过，模型列表已经重新读取。新的列表里没有 house-blend，已从模型列表移除。请再点一次“保存”。");
        expect(modelNames()).toEqual(["gpt-6-sol"]);
        await save();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { name: "中转站二" });
      });

      it("the same in the dialog: 完成 met listing_stale, the list read again lacks a name added from the old one: it leaves, the dialog names it; 完成 applies the new revision without it", async () => {
        const listProviderModels = vi.fn(async () => withoutBlend(4));
        listProviderModels.mockResolvedValueOnce(answer(3));
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await done();
        expect(within(dialog()).getByRole("status").textContent).toBe("这个供应商的设置刚刚在别处改过，模型列表已经重新读取。新的列表里没有 house-blend，已从模型列表移除。请再点一次“完成”。");
        expect(modelNames()).toEqual(["gpt-6-sol"]);
        await done();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { listingRev: 4 });
      });

      it("保存 met listing_stale and the list could not be read again: the names taken from it stay, with what the owner set in 高级; nothing is saved, and 保存 reads it again", async () => {
        const listProviderModels = vi.fn(async () => answer(5));
        listProviderModels.mockResolvedValueOnce(answer(3)).mockResolvedValueOnce({ ok: false, error: "provider_unavailable" });
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openSync({ listProviderModels, patchProvider });
        await addBlend();
        await closeDialog();
        await click(within(modelRow("house-blend")).getByRole("button", { name: "高级设置：house-blend" }));
        fireEvent.change(within(modelRow("house-blend")).getByLabelText(/能看图片/), { target: { value: "true" } });
        await flush();
        await save();
        expect(listProviderModels).toHaveBeenCalledTimes(2);
        expect(mainText()).toContain("这个供应商的设置刚刚在别处改过，需要重新读取模型列表，但这次没能读取，所以没有保存。请再点一次“保存”；如果一直不行，可以先移除 house-blend，再保存。");
        expect(modelNames()).toEqual(["gpt-6-sol", "house-blend"]);
        expect(within(modelRow("house-blend")).getByLabelText(/能看图片/).value).toBe("true");
        expect(patchProvider).toHaveBeenCalledTimes(1);
        await save();
        expect(listProviderModels).toHaveBeenCalledTimes(3);
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { models: [SOL, { ...BLEND, vision: true }], listingRev: 5 });
      });

      it("a model added from the list and removed again, the dialog closed: an unrelated rename carries no revision (nothing waits for it)", async () => {
        const app = await openSync({ listProviderModels: vi.fn(async () => answer(3)) });
        await addBlend();
        await click(within(rowOf("house-blend")).getByRole("button", { name: "移除：house-blend" }));
        await closeDialog();
        type("名称", "中转站二");
        await save();
        expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { name: "中转站二" });
      });

      it("the form's save that carried a waiting listing met the question and 取消: the listing is not taken as chosen — removing what waited, an unrelated rename carries no revision", async () => {
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: null, to: null }] }));
        await openSync({ listProviderModels: vi.fn(async () => answer(3)), patchProvider });
        await addBlend();
        await closeDialog();
        await save();
        expect(patchProvider.mock.calls[0][1]).toEqual({ models: [SOL, BLEND], listingRev: 3 });
        await click(within(dialog()).getByRole("button", { name: "取消" }));
        await click(within(modelRow("house-blend")).getByRole("button", { name: "移除：house-blend" }));
        type("名称", "中转站二");
        await save();
        expect(patchProvider).toHaveBeenLastCalledWith(P1, { name: "中转站二" });
      });

      it("the list could not be read again and nothing taken from it waits: what was read is said to be out of date, for the cause it really has (another page changed the provider)", async () => {
        const listProviderModels = vi.fn(async () => answer(5));
        listProviderModels.mockResolvedValueOnce(answer(3)).mockResolvedValueOnce({ ok: false, error: "provider_unavailable" });
        const patchProvider = vi.fn(async () => provider());
        patchProvider.mockRejectedValueOnce(apiError(409, "listing_stale"));
        await openEdit(provider(), { listProviderModels, patchProvider });
        type("名称", "中转站二");
        await click(inMain().getByRole("button", { name: "同步模型" }));
        await done();
        await save();
        expect(patchProvider.mock.calls[0][1]).toEqual({ name: "中转站二", listingRev: 3 });
        expect(mainText()).toContain("这个供应商的设置刚刚在别处改过，之前读取的模型列表已经过期，没有保存。请再点一次“保存”，然后重新点“同步模型”。");
      });
    });
  });

  it("测试 is per interface, on what is saved: hi to the first saved model called through it, else its model list; a refusal names the interface and the others", async () => {
    const testProvider = vi.fn(async (_id, model, protocol) => (model === undefined ? { ok: true, mode: "list", protocol, latencyMs: 300 } : { ok: true, mode: "chat", protocol, latencyMs: 812 }));
    await openEdit(
      relayOf({
        endpoints: [ep("openai_chat"), ep("openai_responses"), ep("anthropic")],
        models: [m("gpt-6-sol", { via: "openai_chat", basis: "family" }), m("claude-sonnet-5-5", { via: "anthropic", basis: "family" })],
      }),
      { testProvider },
    );
    await openInterfaces();
    const shown = (label) => interfaceRow(label).querySelector('[role="status"], [role="alert"]')?.textContent ?? null;
    await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
    expect(testProvider.mock.calls[0]).toEqual([P1, "claude-sonnet-5-5", "anthropic"]);
    expect(shown("Anthropic Messages")).toBe("用 claude-sonnet-5-5 发了一句话，用时 0.8 秒");
    await click(inMain().getByRole("button", { name: "测试：OpenAI Responses" }));
    expect(testProvider.mock.calls[1]).toEqual([P1, undefined, "openai_responses"]);
    expect(shown("OpenAI Responses")).toBe("连接成功，供应商正常回应。");
    testProvider.mockResolvedValueOnce({ ok: false, error: "model_refused", protocol: "openai_chat", upstreamStatus: "400" });
    await click(inMain().getByRole("button", { name: "测试：OpenAI Chat Completions" }));
    expect(testProvider.mock.calls[2]).toEqual([P1, "gpt-6-sol", "openai_chat"]);
    expect(shown("OpenAI Chat Completions")).toBe("供应商不支持通过 OpenAI Chat Completions 调用这个模型。可以在这个模型的“高级”里改用 OpenAI Responses、Anthropic Messages。（供应商返回的状态码：400）");
    // An interface not saved yet has nothing to test.
    expect(within(interfaceRow("Gemini API")).queryByRole("button", { name: /^测试/ })).toBeNull();
  });

  it("an existing provider of one interface (migrated) is edited as before: nothing of interfaces is sent unless changed, nor any model's interface", async () => {
    const app = await openEdit(relayOf({ models: [m("gpt-6-sol", { interface: "anthropic", interfaceBy: "migration", via: "anthropic", basis: "owner" }), m("plain", { via: "anthropic", basis: "default" })] }));
    expect(modelRow("gpt-6-sol").querySelector(".model-route").textContent).toBe("Anthropic Messages（原来的接口）");
    type("名称", "中转站二");
    await click(within(modelRow("plain")).getByRole("button", { name: "高级设置：plain" }));
    fireEvent.change(within(modelRow("plain")).getByLabelText(/能看图片/), { target: { value: "true" } });
    await save();
    expect(app.api.patchProvider).toHaveBeenCalledWith(P1, {
      name: "中转站二",
      models: [
        { name: "gpt-6-sol", vision: false, pdf: false, reasoning: false, contextTokens: 64000 },
        { name: "plain", vision: true, pdf: false, reasoning: false, contextTokens: 64000 },
      ],
    });
  });

  describe("fix round 1", () => {
    const startAdding = async (api) => {
      const app = await openProviders({ providers: [], api });
      await click(inMain().getByRole("button", { name: /添加供应商/ }));
      type("名称", "中转站");
      type("地址", "https://relay.example/v1");
      fireEvent.change(keyBox(), { target: { value: KEY } });
      return app;
    };
    const saveNew = () => click(inMain().getByRole("button", { name: /^保存并选择模型$|^保存中…$|^检测中…$/ }));

    describe("1. a detection is about what was typed when it was asked", () => {
      it("the first save's detection still on its way while the owner types another address and key: nothing is saved, nothing of it is shown, and the new key goes nowhere", async () => {
        const pending = deferred();
        const app = await startAdding({ detectInterfaces: vi.fn(() => pending.promise) });
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(app.api.detectInterfaces).toHaveBeenCalledWith({ baseUrl: "https://relay.example/v1", apiKey: KEY });
        type("地址", "https://other.example/v1");
        fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
        await act(async () => pending.resolve(detected("present", "present", "not_detected", "not_detected")));
        await flush();
        expect(app.api.createProvider).not.toHaveBeenCalled();
        expect(detectLine()).toBeNull();
        await openInterfaces();
        expect(ticks()).toEqual([false, false, false, false]);
        expect(occurrences(sentAnywhere(app.api), NEW_KEY)).toBe(0);
        // Saved now, it is detected again with what is typed now.
        await saveNew();
        expect(app.api.detectInterfaces).toHaveBeenLastCalledWith({ baseUrl: "https://other.example/v1", apiKey: NEW_KEY });
      });

      it("a name typed while it is asked: nothing is saved either (the save was of the form as it was)", async () => {
        const pending = deferred();
        const app = await startAdding({ detectInterfaces: vi.fn(() => pending.promise) });
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        type("名称", "另一个名字");
        await act(async () => pending.resolve(detected("present", "not_detected", "not_detected", "not_detected")));
        await flush();
        expect(app.api.createProvider).not.toHaveBeenCalled();
      });

      it("检测接口's answer after the key was changed is dropped: no words, no ticks", async () => {
        const pending = deferred();
        await startAdding({ detectInterfaces: vi.fn(() => pending.promise) });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
        await act(async () => pending.resolve(detected("present", "present", "present", "present")));
        await flush();
        expect(detectLine()).toBeNull();
        await openInterfaces();
        expect(ticks()).toEqual([false, false, false, false]);
      });

      it("the page left while the first save's detection is on its way: nothing is saved", async () => {
        const pending = deferred();
        const app = await startAdding({ detectInterfaces: vi.fn(() => pending.promise) });
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        await click(inMain().getByRole("button", { name: "取消" }));
        await act(async () => pending.resolve(detected("present", "not_detected", "not_detected", "not_detected")));
        await flush();
        expect(app.api.createProvider).not.toHaveBeenCalled();
      });
    });

    describe("2–3. what detection is sent of the own addresses", () => {
      const withOwn = () => relayOf({ endpoints: [ep("openai_chat"), ep("anthropic", "https://other.example/custom", true), ep("gemini", "https://g.example/v1beta", true)] });

      it("with a new key, a saved own address goes as the row shows it (used as typed: no version added)", async () => {
        const app = await openEdit(withOwn());
        await openInterfaces();
        expect(addressOf("Anthropic Messages")).toBe("https://other.example/custom/messages");
        fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(app.api.detectInterfaces).toHaveBeenCalledWith({
          baseUrl: RELAY,
          apiKey: NEW_KEY,
          overrides: [
            { protocol: "anthropic", baseUrl: "https://other.example/custom#" },
            { protocol: "gemini", baseUrl: "https://g.example/v1beta#" },
          ],
        });
      });

      it("with the saved key, an own address cleared, or its row unticked, is sent as none (null): it is not asked there", async () => {
        const app = await openEdit(withOwn());
        await openInterfaces();
        await click(within(interfaceRow("Anthropic Messages")).getByRole("button", { name: "清除：Anthropic Messages" }));
        await click(interfaceBox("Anthropic Messages"));
        await click(interfaceBox("Gemini API"));
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(app.api.detectProviderInterfaces).toHaveBeenLastCalledWith(P1, {
          overrides: [
            { protocol: "anthropic", baseUrl: null },
            { protocol: "gemini", baseUrl: null },
          ],
        });
      });

      it("with a new key, an unticked row's own address is not sent", async () => {
        const app = await openEdit(withOwn());
        await openInterfaces();
        await click(interfaceBox("Gemini API"));
        fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(app.api.detectInterfaces.mock.calls[0][0].overrides).toEqual([{ protocol: "anthropic", baseUrl: "https://other.example/custom#" }]);
      });
    });

    describe("6. the first save detects once for what is typed; a new detection replaces the ticks the last one made", () => {
      it("a tick made by hand does not skip it: it is kept, and what is present is added", async () => {
        const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
        const app = await startAdding({ detectInterfaces });
        await tickInterface("Gemini API");
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(detectInterfaces).toHaveBeenCalledTimes(1);
        expect(app.api.createProvider).toHaveBeenCalledWith({ name: "中转站", baseUrl: "https://relay.example/v1", apiKey: KEY, interfaces: ["openai_chat", "gemini"] });
      });

      it("a row unticked that holds an own address: found present at the MAIN address, it is not ticked again and its address is not saved (the key goes nowhere the owner turned off)", async () => {
        const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "present", "not_detected"));
        const app = await startAdding({ detectInterfaces });
        await openInterfaces();
        await click(within(interfaceRow("Anthropic Messages")).getByRole("button", { name: "填写：Anthropic Messages" }));
        fireEvent.change(inMain().getByLabelText("Anthropic Messages 的地址"), { target: { value: "https://claude.relay.example" } });
        await flush();
        // (Another tick first: the last one cannot be taken off.)
        await tickInterface("Gemini API");
        await click(interfaceBox("Anthropic Messages"));
        expect(interfaceBox("Anthropic Messages").checked).toBe(false);
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(app.api.createProvider).toHaveBeenCalledWith({ name: "中转站", baseUrl: "https://relay.example/v1", apiKey: KEY, interfaces: ["openai_chat", "gemini"] });
      });

      it("detected already for exactly what is typed: not asked again (a tick by hand since changes nothing it was asked)", async () => {
        const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
        const app = await startAdding({ detectInterfaces });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        await tickInterface("Gemini API");
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(detectInterfaces).toHaveBeenCalledTimes(1);
        expect(app.api.createProvider.mock.calls[0][0].interfaces).toEqual(["openai_chat", "gemini"]);
      });

      it("detected for an address since changed: asked again for the new one", async () => {
        const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
        const app = await startAdding({ detectInterfaces });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        await tickInterface("Gemini API");
        type("地址", "https://relay.example/v2");
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(detectInterfaces).toHaveBeenCalledTimes(2);
        expect(app.api.createProvider.mock.calls[0][0].interfaces).toEqual(["openai_chat", "gemini"]);
      });

      it("检测接口 again: the ticks the last detection made are replaced by this one's, also when it fails; the owner's stay", async () => {
        const detectInterfaces = vi.fn(async () => detected("not_detected", "not_detected", "present", "not_detected"));
        detectInterfaces.mockResolvedValueOnce(detected("present", "present", "not_detected", "not_detected"));
        await startAdding({ detectInterfaces });
        await openInterfaces();
        await click(interfaceBox("Gemini API"));
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(ticks()).toEqual([true, true, false, true]);
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(ticks()).toEqual([false, false, true, true]);
        detectInterfaces.mockRejectedValueOnce(apiError(429, "rate_limited"));
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(ticks()).toEqual([false, false, false, true]);
        expect(detectLine()).toBeNull();
      });

      it("the first save's detection refused (not answered): ticks made by hand are saved; with none, it stops with why", async () => {
        const detectInterfaces = vi.fn(async () => {
          throw apiError(429, "rate_limited");
        });
        const app = await startAdding({ detectInterfaces });
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(app.api.createProvider).not.toHaveBeenCalled();
        expect(inMain().getAllByRole("alert").length).toBeGreaterThan(0);
        await tickInterface("Anthropic Messages");
        await click(inMain().getByRole("button", { name: "保存并选择模型" }));
        expect(app.api.createProvider.mock.calls[0][0].interfaces).toEqual(["anthropic"]);
      });
    });

    describe("8. 测试 never calls a model that cannot be called", () => {
      it("the list's 测试连接: the first saved model that has an interface, else the model list", async () => {
        const testProvider = vi.fn(async (_id, model) => (model === undefined ? { ok: true, mode: "list", latencyMs: 300 } : { ok: true, mode: "chat", latencyMs: 812 }));
        const off = m("o9-pro", { unavailable: "interface_off", declared: ["openai_responses"] });
        await openProviders({ providers: [relayOf({ models: [off, m("claude-x", { via: "anthropic", basis: "family" })] })], api: { testProvider } });
        await click(inRow("中转站").getByRole("button", { name: "测试连接" }));
        expect(testProvider.mock.calls[0].slice(0, 2)).toEqual([P1, "claude-x"]);
        cleanup();
        const listOnly = vi.fn(async () => ({ ok: true, mode: "list", latencyMs: 300 }));
        await openProviders({ providers: [relayOf({ models: [off] })], api: { testProvider: listOnly } });
        await click(inRow("中转站").getByRole("button", { name: "测试连接" }));
        expect(listOnly.mock.calls[0].slice(0, 2)).toEqual([P1, undefined]);
      });

      it("a row's 测试 on a provider of one interface: an unavailable model is not called; its model list is asked for", async () => {
        const testProvider = vi.fn(async () => ({ ok: true, mode: "list", protocol: "anthropic", latencyMs: 300 }));
        await openEdit(relayOf({ models: [m("o9-pro", { unavailable: "address_changed" })] }), { testProvider });
        await openInterfaces();
        await click(inMain().getByRole("button", { name: "测试：Anthropic Messages" }));
        expect(testProvider.mock.calls[0]).toEqual([P1, undefined, "anthropic"]);
      });
    });

    it("9. what a reply learned of tools on a model's interface (learnedTools: false) hides the catalogue's 工具; the owner's own word stays apart", async () => {
      const LEARNED_OFF = "用的时候发现它不会用工具，现在不让它用。确定会用就勾上。";
      const app = await openEdit(
        relayOf({
          endpoints: [ep("openai_chat")],
          models: [
            m("deepseek-chat", { via: "openai_chat", basis: "family", reportedTools: true, learnedTools: false }),
            m("deepseek-reasoner", { via: "openai_chat", basis: "family", tools: true, reportedTools: true, learnedTools: false }),
          ],
        }),
        { listProviderModels: vi.fn(async () => ({ ok: true, listed: [{ name: "deepseek-chat", vision: false, pdf: false, reasoning: false, chat: true, known: true, reportedTools: true, added: true, via: "openai_chat" }], listingRev: 1 })) },
      );
      const marks = (name) => [...modelRow(name).querySelectorAll(".model-mark")].map((x) => x.querySelector(".model-mark-text")?.textContent ?? x.textContent);
      expect(marks("deepseek-chat")).toEqual([]);
      expect(marks("deepseek-reasoner")).toEqual(["工具"]);
      await click(within(modelRow("deepseek-chat")).getByRole("button", { name: "高级设置：deepseek-chat" }));
      const box = within(modelRow("deepseek-chat")).getByLabelText("会用工具（查聊天记录、看文件）");
      expect([box.checked, box.indeterminate]).toEqual([false, true]);
      expect(within(modelRow("deepseek-chat")).getByText(LEARNED_OFF)).toBeTruthy();
      await click(inMain().getByRole("button", { name: "同步模型" }));
      const syncMarks = [...within(dialog()).getByText("deepseek-chat", { selector: "strong" }).closest("li").querySelectorAll(".model-mark")];
      expect(syncMarks.map((x) => x.textContent)).not.toContain("工具");
      await click(within(dialog()).getByRole("button", { name: "关闭" }));
      fireEvent.click(within(modelRow("deepseek-chat")).getByLabelText("会用工具（查聊天记录、看文件）"));
      await flush();
      expect(within(modelRow("deepseek-chat")).getByLabelText("会用工具（查聊天记录、看文件）").checked).toBe(true);
      await save();
      expect(app.api.patchProvider.mock.calls[0][1].models[0]).toEqual({ name: "deepseek-chat", vision: false, pdf: false, reasoning: false, contextTokens: 64000, tools: true });
    });

    describe("11. detection says the next step, never 稍后 on a refusal", () => {
      const silent = NOTHING_DETECTED;
      const NO_ANSWER = "供应商没有回答检测，可能是地址或密钥不对。请检查地址和密钥；确认无误后，可以在“各接口地址”里手动勾选供应商提供的接口。";

      it("editing, a saved key that cannot be opened: enter the key again", async () => {
        const detectProviderInterfaces = vi.fn(async () => {
          throw apiError(502, "provider_rejected");
        });
        await openEdit(relayOf(), { detectProviderInterfaces });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        const said = inMain().getByRole("alert").textContent;
        expect(said).toBe("已保存的密钥无法再使用，这次没有检测。请在“密钥”里重新填写密钥，再点“检测接口”。");
        expect(said).not.toContain("稍后");
      });

      it("no interface answered at all (no status anywhere: the list could not be read): said as that, with the next step, not as four plain 未验证", async () => {
        const app = await startAdding({ detectInterfaces: vi.fn(async () => structuredClone(silent)) });
        await click(inMain().getByRole("button", { name: "检测接口" }));
        expect(inMain().getByRole("alert").textContent).toBe(NO_ANSWER);
        await saveNew();
        expect(app.api.createProvider).not.toHaveBeenCalled();
        expect(inMain().getByRole("alert").textContent).toBe(NO_ANSWER);
      });

      it("a blocked address, with nothing present: the save stops on the address", async () => {
        const app = await startAdding({ detectInterfaces: vi.fn(async () => detected("blocked", "blocked", "blocked", "blocked")) });
        await saveNew();
        expect(app.api.createProvider).not.toHaveBeenCalled();
        expect(inMain().getByRole("alert").textContent).toBe("检测时这个地址被阻止了：需要是公网上的 https 地址。请检查地址，再保存。");
      });
    });

    it("15. while the question's 保存 is on its way, nothing closes it (取消, 关闭, Escape, the backdrop) and nothing is sent twice", async () => {
      const answer = deferred();
      const patchProvider = vi.fn(() => answer.promise);
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: null, to: null }] }));
      await openEdit(relayOf(), { patchProvider });
      await tickInterface("OpenAI Chat Completions");
      await save();
      await click(within(dialog()).getByRole("button", { name: "保存" }));
      expect(patchProvider).toHaveBeenCalledTimes(2);
      const cancelButton = within(dialog()).getByRole("button", { name: "取消" });
      expect(cancelButton.disabled).toBe(true);
      fireEvent.click(cancelButton);
      await click(within(dialog()).getByRole("button", { name: "关闭" }));
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
      fireEvent.mouseDown(document.querySelector(".modal-backdrop"));
      await flush();
      expect(dialog()).not.toBeNull();
      fireEvent.click(within(dialog()).getByRole("button", { name: "保存中…" }));
      await flush();
      expect(patchProvider).toHaveBeenCalledTimes(2);
      await act(async () => answer.resolve(relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")] })));
      await flush();
      expect(dialog()).toBeNull();
      expect(toastText()).toBe("供应商已保存");
    });

    it("12. at 375 px: the folded summary with four names wraps inside the form; each row (box, name, address, 填写 / 清除, 测试) wraps rather than going sideways", async () => {
      const RULES = stylesheet();
      const all = [ep("openai_chat"), ep("openai_responses"), ep("anthropic", "https://a-much-longer-host-name.example/some/long/path/v1", true), ep("gemini")];
      await openEdit(relayOf({ endpoints: all }));
      const toggle = interfacesButton();
      const summary = toggle.querySelector(".interfaces-summary");
      expect(summary.textContent).toBe(" OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Gemini API");
      // A button keeps its text on one line at a fixed height (.btn, .btn-sm): this one may wrap and grow, no wider than the form.
      const on = (el, property) => effective(RULES, [...el.classList], property);
      expect([on(toggle, "white-space"), on(toggle, "height"), on(toggle, "max-width"), on(toggle, "flex-wrap")]).toEqual(["normal", "auto", "100%", "wrap"]);
      expect([on(summary, "overflow-wrap"), on(summary, "min-width")]).toEqual(["anywhere", "0"]);
      await openInterfaces();
      expect(rulesFor(RULES, ".member-rows li", null).some((r) => r.decl["flex-wrap"] === "wrap")).toBe(true);
      for (const li of interfaceList().querySelectorAll(":scope > li")) {
        expect(on(li.querySelector(".member-body"), "min-width")).toBe("min(180px, 100%)");
        expect(on(li.querySelector(".member-body"), "overflow-wrap")).toBe("anywhere");
        expect(on(li.querySelector(".member-actions"), "flex-wrap")).toBe("wrap");
      }
      expect(interfaceRow("Anthropic Messages").querySelector(".interface-address").style.overflowWrap).toBe("anywhere");
    });

    it("4 (re-review). a key typed while a save without one waits for its answer: the question's 取消 drops it too — the field, the page, the draft — and the field asks for it again", async () => {
      const answer = deferred();
      const patchProvider = vi.fn(async () => relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")] }));
      patchProvider.mockImplementationOnce(() => answer.promise);
      await openEdit(relayOf(), { patchProvider });
      await tickInterface("OpenAI Chat Completions");
      await save();
      expect(patchProvider).toHaveBeenCalledWith(P1, { interfaces: ["openai_chat", "anthropic"] });
      fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
      await flush();
      await act(async () => answer.reject(apiError(409, "route_change", null, { changes: [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: null, to: null }] })));
      await flush();
      await click(within(dialog()).getByRole("button", { name: "取消" }));
      expect(patchProvider).toHaveBeenCalledTimes(1);
      expect(keyBox().value).toBe("");
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(NEW_KEY);
      expect(document.getElementById(keyBox().getAttribute("aria-describedby"))?.textContent).toBe("上次填写的密钥没有保存，请重新填写；如果不想更换，点“保留原密钥”。");
    });

    it("2 (re-review). a row left unticked holds an address of its own: detection asked the main address for it, so its words are not shown beside its own address; a ticked row's own address asked shows them", async () => {
      const detectProviderInterfaces = vi.fn(async () => detected("present", "not_detected", "present", "present"));
      await openEdit(relayOf({ endpoints: [ep("openai_chat"), ep("anthropic", "https://other.example/custom", true), ep("gemini", "https://g.example/v1beta", true)] }), { detectProviderInterfaces });
      await openInterfaces();
      await click(interfaceBox("Anthropic Messages"));
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(detectProviderInterfaces).toHaveBeenLastCalledWith(P1, { overrides: [{ protocol: "anthropic", baseUrl: null }] });
      expect(addressOf("Anthropic Messages")).toBe("https://other.example/custom/messages");
      expect(interfaceRow("Anthropic Messages").textContent).not.toContain("检测通过");
      expect(interfaceRow("Gemini API").textContent).toContain("检测通过");
      // Ticked again after the detection: still not asked at its own address.
      await click(interfaceBox("Anthropic Messages"));
      expect(interfaceRow("Anthropic Messages").textContent).not.toContain("检测通过");
    });

    // The migration could append a version to an address already at the old field's limit. The service still knows that
    // address: renaming must neither validate it as fresh input nor send it again. An edit meets today's rule in both cases.
    it.each([
      ["a local test address", "http://127.0.0.1:4100"],
      ["a migrated address", "https://relay.example/".padEnd(1000, "a") + "/v1"],
    ])("14. a rename leaves %s alone and an edit checks it", async (_, LOCAL) => {
      const app = await openEdit(relayOf({ baseUrl: LOCAL, endpoints: [ep("openai_chat", `${LOCAL}/v1`), ep("anthropic", `${LOCAL}/claude`, true)] }));
      type("地址", `${LOCAL}/v2`);
      await save();
      expect(app.api.patchProvider).not.toHaveBeenCalled();
      expect(inMain().getByLabelText("地址").getAttribute("aria-invalid")).toBe("true");
      type("地址", LOCAL);
      type("名称", "中转站二");
      await save();
      expect(app.api.patchProvider).toHaveBeenCalledWith(P1, { name: "中转站二" });
    });

    it("6 (re-review). an explicit 检测接口 that failed is not asked again by the save for the same inputs: a tick by hand saves at once", async () => {
      const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
      detectInterfaces.mockRejectedValueOnce(apiError(429, "rate_limited"));
      const app = await startAdding({ detectInterfaces });
      await click(inMain().getByRole("button", { name: "检测接口" }));
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      await tickInterface("Anthropic Messages");
      await saveNew();
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider.mock.calls[0][0].interfaces).toEqual(["anthropic"]);
    });

    it("6 (fix round). a detection the service could not make (rate_limited) is asked again by the next 保存 when nothing is ticked by hand: the add form is never stuck", async () => {
      const detectInterfaces = vi.fn(async () => detected("present", "not_detected", "not_detected", "not_detected"));
      detectInterfaces.mockRejectedValueOnce(apiError(429, "rate_limited"));
      const app = await startAdding({ detectInterfaces });
      await saveNew();
      expect(detectInterfaces).toHaveBeenCalledTimes(1);
      expect(app.api.createProvider).not.toHaveBeenCalled();
      await saveNew();
      expect(detectInterfaces).toHaveBeenCalledTimes(2);
      expect(app.api.createProvider.mock.calls[0][0].interfaces).toEqual(["openai_chat"]);
    });

    it("4. a key is not brought back by Back and Forward; the question's 取消 drops one typed again everywhere: the field, the page, the draft", async () => {
      const stepHistory = (move) =>
        act(async () => {
          move();
          await vi.advanceTimersByTimeAsync(50);
        });
      const patchProvider = vi.fn(async () => relayOf({ endpoints: [ep("openai_chat"), ep("anthropic")] }));
      patchProvider.mockRejectedValueOnce(apiError(409, "route_change", null, { changes: [{ model: "gpt-6-sol", agents: [{ id: AG1, name: "Sol" }], from: null, to: null }] }));
      await openEdit(relayOf(), { patchProvider });
      fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
      await stepHistory(() => window.history.back());
      await stepHistory(() => window.history.forward());
      expect(keyBox().value).toBe("");
      fireEvent.change(keyBox(), { target: { value: NEW_KEY } });
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
      await tickInterface("OpenAI Chat Completions");
      await save();
      expect(patchProvider).toHaveBeenCalledWith(P1, { interfaces: ["openai_chat", "anthropic"], apiKey: NEW_KEY });
      await click(within(dialog()).getByRole("button", { name: "取消" }));
      expect(keyBox().value).toBe("");
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
      expect(JSON.stringify({ ...sessionStorage })).not.toContain(NEW_KEY);
      await stepHistory(() => window.history.back());
      await stepHistory(() => window.history.forward());
      expect(keyBox().value).toBe("");
      expect(document.documentElement.outerHTML).not.toContain(NEW_KEY);
    });
  });
});
