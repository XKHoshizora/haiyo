// @vitest-environment jsdom
// 自述 at the top of an Agent's 资料 tab (docs/design/2026-12-16-agent-in-its-own-words.md): what the Agent wrote about itself as one
// paragraph, and 改一改 with a row a sentence; nothing drawn until there is a text, and nothing I typed lost to a save that failed.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, syncOf } from "./fixtures.js";
import { click, flush, inMain, installBrowser, openApp } from "./harness.jsx";
import { asSentence, NONE_NOW, SELF_TITLE, selfAsleep, selfUnread } from "../src/pages/SelfText.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const AGENT = agentOf(AG1, { model: { source: "site", id: "free-1" }, memory: true });
const its = (id, text, over = {}) => ({ id, text, isNew: false, byOwner: false, ...over });

/** A fake service: the Agent's text, and the three writes as the real one makes them (each answers with the text as it is then). */
function service(lines, over = {}) {
  const s = { lines: [...lines] };
  const page = () => structuredClone({ lines: s.lines });
  s.api = {
    getModels: vi.fn(async () => MODELS),
    listProviders: vi.fn(async () => ({ providers: [] })),
    listAgents: vi.fn(() => new Promise(() => {})),
    getAgentSelf: vi.fn(async () => page()),
    patchSelfLine: vi.fn(async (_agent, id, text) => {
      s.lines = s.lines.map((l) => (l.id === id ? its(`${id}x`, text, { byOwner: true }) : l));
      return page();
    }),
    addSelfLine: vi.fn(async (_agent, text) => {
      s.lines.push(its("added", text, { byOwner: true }));
      return page();
    }),
    deleteSelfLine: vi.fn(async (_agent, id) => {
      s.lines = s.lines.filter((l) => l.id !== id);
      return page();
    }),
    ...over,
  };
  return s;
}
async function openProfile(svc, agent = AGENT) {
  const principals = [...PRINCIPALS, agentPrincipal(agent.id, agent.handle, agent.name)];
  const sync = () => syncOf([agentConv(agent.conversationId, agent.id, { agent: { paused: false, deleted: false } })], [], principals);
  await openApp({ sync, api: svc.api, handlers: { agents: () => ({ agents: [agent] }), agent: () => agent, models: () => MODELS } });
  fireEvent.click(rail(/^Agent/));
  await flush();
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  await flush();
}
const block = () => document.querySelector(`section[aria-label="${SELF_TITLE}"]`);
const rows = () => [...block().querySelectorAll(".self-lines li.memory-row")];
const texts = () => rows().map((r) => r.querySelector(".memory-text")?.textContent ?? null);
const button = (name, within_ = block()) => within(within_).getByRole("button", { name });
const box = () => within(block()).getByRole("textbox", { name: "改这一句" });
/** 改一改, the pencil of row `i`, and `text` typed over it. */
async function editing(i, text) {
  if (rows().length === 0) await click(button("改一改"));
  await click(button("编辑", rows()[i]));
  fireEvent.change(box(), { target: { value: text } });
}

describe("自述", () => {
  it("is not there until there is a text", async () => {
    const svc = service([]);
    await openProfile(svc);
    expect(svc.api.getAgentSelf).toHaveBeenCalledWith(AG1);
    expect(block()).toBeNull();
    expect(inMain().getByText("主人")).toBeTruthy();
  });

  it("one that could not be read says so, and is read again on asking", async () => {
    const svc = service([its("a", "我喜欢下雨天。")]);
    const read = svc.api.getAgentSelf.getMockImplementation();
    svc.api.getAgentSelf.mockImplementation(async () => { throw apiError(500, "internal"); });
    await openProfile(svc);
    expect(block().textContent).toContain(selfUnread("小助手"));
    svc.api.getAgentSelf.mockImplementation(read);
    await click(button("重试"));
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天。");
  });

  it("stands at the top of the tab as one paragraph, the new sentence marked, saying whose words they are and who sees them", async () => {
    await openProfile(service([its("a", "我喜欢下雨天"), its("b", "I like tea."), its("c", "我爱看星星。", { isNew: true })]));
    expect(block().querySelector("h3").textContent).toBe("自述");
    expect(block().querySelector(".memory-head .muted").textContent).toBe("小助手自己写的，只有你看得到");
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天。I like tea. 我爱看星星。新");
    expect(block().compareDocumentPosition(document.querySelector(".kv")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...block().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["改一改"]);
    expect(block().textContent).not.toContain("它");
  });

  it("with the Agent's memory off it is still there, and says that it is not used", async () => {
    await openProfile(service([its("a", "我喜欢下雨天。")]), { ...AGENT, memory: false });
    expect(block().textContent).toContain(selfAsleep("小助手"));
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天。");
  });

  it("the pencil writes my own words in a sentence's place; meanwhile nothing else can be pressed; and the focus stays in the row", async () => {
    const svc = service([its("a", "我喜欢下雨天。"), its("b", "我说话慢。", { byOwner: true })]);
    await openProfile(svc);
    await click(button("改一改"));
    expect(block().querySelector(".self-text")).toBeNull();
    expect(rows().map((r) => r.querySelector(".memory-source")?.textContent)).toEqual([undefined, "你写的"]);
    await editing(0, " 我喜欢下雨天，也怕打雷。 ");
    expect(within(block()).queryByRole("button", { name: "改好了" })).toBeNull();
    expect([...rows()[1].querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
    await click(button("保存"));
    expect(svc.api.patchSelfLine).toHaveBeenCalledWith(AG1, "a", "我喜欢下雨天，也怕打雷。");
    expect(rows().map((r) => r.querySelector(".memory-source")?.textContent)).toEqual(["你写的", "你写的"]);
    expect(rows()[0].contains(document.activeElement)).toBe(true);
    await click(button("改好了"));
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天，也怕打雷。我说话慢。");
    // The same words again are no change.
    await editing(1, "我说话慢。");
    await click(button("保存"));
    expect(svc.api.patchSelfLine).toHaveBeenCalledTimes(1);
    expect(button("改好了")).toBeTruthy();
  });

  it("the bin asks once more, in place, for a sentence taken out is gone; and the last one gone, the block says so until I am done", async () => {
    const svc = service([its("a", "我喜欢下雨天。"), its("b", "我慢慢说话。")]);
    await openProfile(svc);
    await click(button("改一改"));
    await click(button("删除", rows()[0]));
    expect(svc.api.deleteSelfLine).not.toHaveBeenCalled();
    await click(button("确定删除", rows()[0]));
    expect(svc.api.deleteSelfLine).toHaveBeenCalledWith(AG1, "a");
    expect(texts()).toEqual(["我慢慢说话。"]);
    expect(rows()[0].contains(document.activeElement)).toBe(true);
    await click(button("删除", rows()[0]));
    await click(button("确定删除", rows()[0]));
    expect(block().textContent).toContain(NONE_NOW);
    expect(document.activeElement).toBe(button("改好了"));
    await click(button("改好了"));
    expect(block()).toBeNull();
  });

  it("a save that fails, for whatever reason, keeps the row, what I typed and why", async () => {
    let wrong = apiError(409, "room_full", null, { left: 12 });
    const svc = service([its("a", "我喜欢下雨天。")], { patchSelfLine: vi.fn(async () => { throw wrong; }) });
    await openProfile(svc);
    await editing(0, "长".repeat(300));
    await click(button("保存"));
    expect(within(rows()[0]).getByRole("alert").textContent).toBe("写不下了：整段自述最多 200 个字左右。把这句写短一点，或者先删掉别的句子。");
    wrong = apiError(500, "internal");
    await click(button("保存"));
    expect(within(rows()[0]).getByRole("alert").textContent).not.toBe("");
    expect(box().value).toBe("长".repeat(300));
    await click(button("取消"));
    expect([texts(), within(block()).queryByRole("alert")]).toEqual([["我喜欢下雨天。"], null]);
  });

  it("the sentence gone meanwhile, it says so and keeps my words: saved once more they are one of their own, and let go the row goes", async () => {
    const gone = { patchSelfLine: vi.fn(async () => { throw apiError(404, "not_found"); }) };
    const svc = service([its("a", "我喜欢下雨天。"), its("b", "我慢慢说话。")], gone);
    await openProfile(svc);
    svc.lines.shift();
    await editing(0, "我怕打雷。");
    await click(button("保存"));
    expect(within(rows()[0]).getByRole("alert").textContent).toBe("原来那句刚才已经不在了。你写的还在这里：再按一次「保存」，就把它加成新的一句。");
    expect(box().value).toBe("我怕打雷。");
    await click(button("保存"));
    expect(svc.api.addSelfLine).toHaveBeenCalledWith(AG1, "我怕打雷。");
    expect(texts()).toEqual(["我慢慢说话。", "我怕打雷。"]);

    svc.lines.shift();
    await editing(0, "我说话快。");
    await click(button("保存"));
    await click(button("取消"));
    expect(texts()).toEqual(["我怕打雷。"]);
  });

  it("each sentence is closed as its own writing closes one", () => {
    expect(["雨天好", "雨天好！", "Rain is good", "Rain is good!", "雨が好き", "“雨天好”"].map(asSentence)).toEqual(["雨天好。", "雨天好！", "Rain is good. ", "Rain is good! ", "雨が好き。", "“雨天好”"]);
  });
});
