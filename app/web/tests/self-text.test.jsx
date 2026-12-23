// @vitest-environment jsdom
// 自述 at the top of an Agent's 资料 tab (docs/design/2026-12-16-agent-in-its-own-words.md): what the Agent wrote about itself as one
// paragraph, 改一改 with a row a sentence, and 以前怎么写的 with every earlier text to go back to; nothing drawn until there is a text.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, syncOf } from "./fixtures.js";
import { click, flush, inMain, installBrowser, openApp } from "./harness.jsx";
import { asSentence, fromLine, NONE_NOW, SELF_TITLE, TAKEN_OUT } from "../src/pages/SelfText.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const AGENT = agentOf(AG1, { model: { source: "site", id: "free-1" }, memory: true });
const at = (day) => new Date(2026, 9, day, 12, 0).toISOString();
const words = (id, text, over = {}) => ({ id, text, isNew: false, from: { kind: "words", rooms: [{ room: "own", name: null }] }, ...over });

/** A fake service: the Agent's text, and the three writes as the real one makes them (each answers with the text as it is then). */
function service(lines, earlier = [], over = {}) {
  const s = { lines: [...lines], earlier: [...earlier], n: 0 };
  const page = () => structuredClone({ lines: s.lines, earlier: s.earlier });
  const keep = () => s.earlier.unshift({ at: at(20 + ++s.n), lines: s.lines.map((l) => l.text) });
  s.api = {
    getModels: vi.fn(async () => MODELS),
    listProviders: vi.fn(async () => ({ providers: [] })),
    listAgents: vi.fn(() => new Promise(() => {})),
    getAgentSelf: vi.fn(async () => page()),
    patchSelfLine: vi.fn(async (_agent, id, text) => {
      keep();
      s.lines = s.lines.map((l) => (l.id === id ? { id: `${id}x`, text, isNew: false, from: { kind: "owner" } } : l));
      return page();
    }),
    deleteSelfLine: vi.fn(async (_agent, id) => {
      keep();
      s.lines = s.lines.filter((l) => l.id !== id);
      return page();
    }),
    restoreSelf: vi.fn(async (_agent, when) => {
      const then = s.earlier.find((v) => v.at === when);
      if (s.lines.length > 0) keep();
      s.earlier = s.earlier.filter((v) => v !== then);
      s.lines = then.lines.map((text, i) => words(`r${i}`, text));
      return page();
    }),
    ...over,
  };
  return s;
}
async function openProfile(svc) {
  const principals = [...PRINCIPALS, agentPrincipal(AGENT.id, AGENT.handle, AGENT.name)];
  const sync = () => syncOf([agentConv(AGENT.conversationId, AGENT.id, { agent: { paused: false, deleted: false } })], [], principals);
  await openApp({ sync, api: svc.api, handlers: { agents: () => ({ agents: [AGENT] }), agent: () => AGENT, models: () => MODELS } });
  fireEvent.click(rail(/^Agent/));
  await flush();
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  await flush();
}
const block = () => document.querySelector(`section[aria-label="${SELF_TITLE}"]`);
const rows = () => [...block().querySelectorAll(".self-lines li.memory-row")];
const rowWith = (text) => rows().find((li) => li.textContent.includes(text));
const earlierRows = () => [...block().querySelectorAll('ul[aria-label="以前怎么写的"] li')];
const button = (name, within_ = block()) => within(within_).getByRole("button", { name });

describe("自述", () => {
  it("is not there until there is a text", async () => {
    const svc = service([]);
    await openProfile(svc);
    expect(svc.api.getAgentSelf).toHaveBeenCalledWith(AG1);
    expect(block()).toBeNull();
    expect(inMain().getByText("主人")).toBeTruthy();
  });

  it("stands at the top of the tab as one paragraph, the new sentence marked, saying whose words they are and who sees them; nothing to go back to, nothing offered", async () => {
    await openProfile(service([words("a", "我喜欢下雨天"), words("b", "I like tea."), words("c", "十二月我常和团子聊天。", { isNew: true })]));
    expect(block().querySelector("h3").textContent).toBe("自述");
    expect(block().querySelector(".memory-head .muted").textContent).toBe("小助手自己写的，只有你看得到");
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天。I like tea. 十二月我常和团子聊天。新");
    expect(block().compareDocumentPosition(document.querySelector(".kv")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...block().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["改一改"]);
    expect(block().textContent).not.toContain("它");
  });

  it("改一改 is a row a sentence with where it comes from; the pencil writes my own words in its place, and the focus stays in the row", async () => {
    const svc = service([
      words("a", "我喜欢下雨天。", { from: { kind: "words", rooms: [{ room: "own", name: null }, { room: "group", name: "饭搭子" }, { room: "friend", name: "团子" }] } }),
      { id: "b", text: "我现在先说结论。", isNew: false, from: { kind: "note", text: "回答先说结论" } },
      { id: "c", text: "我画了三张图。", isNew: false, from: { kind: "did" } },
    ]);
    await openProfile(svc);
    await click(button("改一改"));
    expect(block().querySelector(".self-text")).toBeNull();
    expect(rows().map((r) => [r.querySelector(".memory-text").textContent, r.querySelector(".memory-source").textContent])).toEqual([
      ["我喜欢下雨天。", "来自小助手说过的话：和你的聊天、群「饭搭子」、和团子的聊天"],
      ["我现在先说结论。", "来自小助手的笔记：回答先说结论"],
      ["我画了三张图。", "来自小助手做过的事"],
    ]);
    await click(button("编辑", rowWith("我喜欢下雨天")));
    const box = within(rows()[0]).getByRole("textbox", { name: "改这一句" });
    fireEvent.change(box, { target: { value: " 我喜欢下雨天，也怕打雷。 " } });
    await click(button("保存", rows()[0]));
    expect(svc.api.patchSelfLine).toHaveBeenCalledWith(AG1, "a", "我喜欢下雨天，也怕打雷。");
    expect(rows().map((r) => r.querySelector(".memory-source").textContent)[0]).toBe("你写的");
    expect(rows()[0].contains(document.activeElement)).toBe(true);
    await click(button("改好了"));
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天，也怕打雷。我现在先说结论。我画了三张图。");
    // The same words again are no change.
    await click(button("改一改"));
    await click(button("编辑", rows()[1]));
    await click(button("保存", rows()[1]));
    expect(svc.api.patchSelfLine).toHaveBeenCalledTimes(1);
  });

  it("the bin takes a sentence out at once and says how to get it back; the last one gone, the earlier texts are still there, and one press brings one back", async () => {
    const svc = service([words("a", "我喜欢下雨天。"), words("b", "我慢慢说话。")]);
    await openProfile(svc);
    await click(button("改一改"));
    await click(button("删除", rowWith("我喜欢下雨天")));
    expect(svc.api.deleteSelfLine).toHaveBeenCalledWith(AG1, "a");
    expect(within(block()).getByRole("status").textContent).toBe(TAKEN_OUT);
    expect(rows().map((r) => r.querySelector(".memory-text").textContent)).toEqual(["我慢慢说话。"]);
    expect(rows()[0].contains(document.activeElement)).toBe(true);
    await click(button("删除", rows()[0]));
    expect(block().textContent).toContain(NONE_NOW);
    expect([...block().querySelectorAll("button")].map((b) => b.textContent)).toEqual(["以前怎么写的"]);
    expect(document.activeElement).toBe(button("以前怎么写的"));

    await click(button("以前怎么写的"));
    expect(earlierRows().map((r) => [r.querySelector(".memory-text").textContent, r.querySelector(".memory-source").textContent])).toEqual([
      ["我慢慢说话。", "10月22日"],
      ["我喜欢下雨天。我慢慢说话。", "10月21日"],
    ]);
    await click(button("换回这一版", earlierRows()[1]));
    expect(svc.api.restoreSelf).toHaveBeenCalledWith(AG1, at(21));
    expect(block().querySelector(".self-text").textContent).toBe("我喜欢下雨天。我慢慢说话。");
    expect(within(block()).getByRole("status").textContent).toBe("换回来了。");
  });

  it("refused, it says why on the row, keeps what was typed and reads the text again", async () => {
    const refuse = vi.fn(async () => { throw apiError(409, "room_full", null, { left: 12 }); });
    const svc = service([words("a", "我喜欢下雨天。")], [], { patchSelfLine: refuse, deleteSelfLine: vi.fn(async () => { throw apiError(404, "not_found"); }) });
    await openProfile(svc);
    await click(button("改一改"));
    await click(button("编辑", rows()[0]));
    fireEvent.change(within(rows()[0]).getByRole("textbox"), { target: { value: "长".repeat(300) } });
    const reads = svc.api.getAgentSelf.mock.calls.length;
    await click(button("保存", rows()[0]));
    expect(within(rows()[0]).getByRole("alert").textContent).toBe("写不下了：整段自述最多 200 个字左右。把这句写短一点，或者先删掉别的句子。");
    expect(within(rows()[0]).getByRole("textbox").value).toBe("长".repeat(300));
    expect(svc.api.getAgentSelf.mock.calls.length).toBe(reads + 1);
    await click(button("取消", rows()[0]));
    await click(button("删除", rows()[0]));
    expect(within(rows()[0]).getByRole("alert").textContent).toBe("这里刚刚变过，已经刷新了，再看一眼。");
    expect(within(block()).getByRole("status").textContent).toBe("");
  });

  it("each sentence is closed as its own writing closes one, and where it comes from is said plainly whatever is missing", () => {
    expect(["雨天好", "雨天好！", "Rain is good", "Rain is good!", "雨が好き", "“雨天好”"].map(asSentence)).toEqual(["雨天好。", "雨天好！", "Rain is good. ", "Rain is good! ", "雨が好き。", "“雨天好”"]);
    expect(fromLine("小满", { kind: "words", rooms: [] })).toBe("来自小满说过的话");
    expect(fromLine("小满", { kind: "words", rooms: [{ room: "group", name: null }, { room: "friend", name: null }] })).toBe("来自小满说过的话：一个群、和朋友的聊天");
  });
});
