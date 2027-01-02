// @vitest-environment jsdom
// 清空聊天记录 as a person meets it: the button in 会话资料 and 群资料, the one question with who still has the messages, and the chat afterwards.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, at as moment, deferred, direct, group, syncOf, wire } from "./fixtures.js";
import { D2, button, click, dialog, elapse, flush, inSide, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const AGB = "00000000-0000-4000-8000-0000000000b2";
const VISIT = "00000000-0000-4000-8000-000000004001";
const WATCHED = "00000000-0000-4000-8000-000000004002";
const ROOM = "00000000-0000-4000-8000-000000004003";
const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }, { ...agentPrincipal(AGB, "bobby.helper", "小帮手"), ownerId: BO }];
const social = (id, myRole, participants, agents, more = {}) => ({
  id, type: "agent_social", title: null, myRole, closed: false, canSend: { ok: true },
  social: { participants, agents, ...more.social },
  members: [...participants.map((p) => ({ id: p, role: "speaker", isCreator: false })), ...(myRole === "observer" ? [{ id: ME_ID, role: "observer", isCreator: false }] : [])],
  lastSeq: 2, readSeq: 2, unread: 0, ...more.fields,
});
const visiting = () => social(VISIT, "speaker", [ME_ID, AGB], [{ id: AGB, ownerId: BO }]);
const watched = () => social(WATCHED, "observer", [AG1, ANN], [{ id: AG1, ownerId: ME_ID }]);
const room = () => social(ROOM, "observer", [AG1, AGB], [{ id: AG1, ownerId: ME_ID }, { id: AGB, ownerId: BO }], { social: { kind: "group" }, fields: { title: "大家聊聊", creatorId: BO } });

/** 阿波's chat spoke last, then the group, 小安's, my Agent's; the service of it keeps what is cleared, as the real one does. */
async function world({ more = [], fields = {}, whispers = [], clearChat = null, api = {}, at = "/" } = {}) {
  history.replaceState(null, "", at);
  const conversations = [
    direct(D1, ANN, { lastSeq: 2, readSeq: 1, unread: 1, ...fields[D1] }), group(G1, { lastSeq: 3, readSeq: 3, ...fields[G1] }),
    direct(D2, BO, { lastSeq: 4, readSeq: 4, ...fields[D2] }), agentConv(A1, AG1, { lastSeq: 1, readSeq: 1, ...fields[A1] }), ...more,
  ];
  const said = [
    wire(A1, 1, AG1, "你好呀"), wire(D1, 1, ANN, "早上说的"), wire(D1, 2, ANN, "中午说的"), wire(G1, 3, BO, "群里说的"), wire(D2, 4, BO, "晚上说的"),
    ...more.map((c) => wire(c.id, 2, AG1, "别处说的")),
  ];
  const of = (id) => conversations.find((c) => c.id === id);
  const seen = (m) => !(m.seq <= of(m.conversationId).clearedSeq);
  const app = await openApp({
    sync: () => ({ ...syncOf(structuredClone(conversations), said.filter(seen), PEOPLE), social: { enabled: true }, whispers }),
    api: {
      clearChat: vi.fn(clearChat ?? (async (id, seq) => {
        const cleared = { clearedSeq: seq, clearedAt: moment(50) };
        Object.assign(of(id), { ...cleared, clearedNewestAt: said.findLast((m) => m.conversationId === id).createdAt, unread: 0 });
        return { ok: true, ...cleared };
      })),
      getModels: vi.fn(async () => MODELS),
      getOthersUse: vi.fn(async () => ({ limit: "300", used: "0", proactive: "0", ownKeyPoints: "0", reached: false, byPerson: [], stopped: [], notice: false })),
      searchAll: vi.fn(async () => ({ messages: [], nextBefore: null, lookedTo: null, principals: {} })),
      ...api,
    },
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  return { ...app, of };
}
const row = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button");
const openPanel = () => click(screen.queryByRole("button", { name: "会话资料" }) ?? button("群资料"));
const openAbout = async (name) => {
  await click(row(name));
  await openPanel();
};
const clearing = () => inSide().getByRole("button", { name: "清空聊天记录" });
const inDialog = () => within(dialog());
const asked = () => dialog().querySelector("p").textContent;
const bubbles = () => [...document.querySelectorAll("ol.messages .bubble")].map((x) => x.textContent);
const GONE = "清空后，你在所有设备上都看不到这个聊天里以前的消息，也找不回来。";

describe("the question", () => {
  it.each([
    ["小安", "小安那边不受影响。"],
    ["周末小组", "群里其他人不受影响。"],
    ["小助手", "小助手仍然记得你们聊过的内容。"],
    ["小帮手", "小帮手仍然记得你们聊过的内容。"],
  ])("about %s it says what goes, and who still has it", async (name, kept) => {
    const { api } = await world({ more: [visiting()] });
    await openAbout(name);
    clearing().focus();
    await click(clearing());
    expect(inDialog().getByRole("heading", { name: "清空聊天记录？" })).toBeTruthy();
    expect(asked()).toBe(GONE + kept);
    expect(document.activeElement.textContent).toBe("取消");
    await click(inDialog().getByRole("button", { name: "取消" }));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(clearing());
    expect(api.clearChat).not.toHaveBeenCalled();
  });

  it.each([
    ["my Agent's chat with a person", watched, "小助手和小安那边不受影响。"],
    ["a group of Agents", room, "群里其他人不受影响。"],
  ])("is there where I only watch: %s", async (_what, conv, kept) => {
    const { id } = conv();
    const { api } = await world({ more: [conv()], at: `/chat/${id}` });
    await openPanel();
    expect(inSide().queryByRole("button", { name: "退出群聊" })).toBeNull();
    await click(clearing());
    expect(asked()).toBe(GONE + kept);
    await click(inDialog().getByRole("button", { name: "清空" }));
    expect(api.clearChat.mock.calls).toEqual([[id, 2]]);
    expect(toastText()).toBe("已清空聊天记录");
  });

  it("stands above 退出群聊, and cannot be pressed where there is nothing to clear", async () => {
    await world({ fields: { [D1]: { clearedSeq: 2, unread: 0 } } });
    await openAbout("周末小组");
    expect([...clearing().parentElement.children].map((b) => b.textContent)).toEqual(["举报", "清空聊天记录", "退出群聊"]);
    await openAbout("小安");
    expect([clearing().disabled, clearing().title]).toEqual([true, "还没有聊天记录"]);
  });

  it("can be pressed again when only a private line of my Agent came since, and takes it", async () => {
    const since = { id: "w1", conversationId: A1, agentId: AG1, afterSeq: 1, kind: "allowance", text: "今天的额度快用完了", actions: [], status: "open", createdAt: moment(45), revision: 1 };
    const { api } = await world({ fields: { [A1]: { clearedSeq: 1, clearedAt: moment(40), unread: 0 } }, whispers: [since] });
    await openAbout("小助手");
    expect(screen.getByText("今天的额度快用完了")).toBeTruthy();
    await click(clearing());
    await click(inDialog().getByRole("button", { name: "清空" }));
    expect(api.clearChat.mock.calls).toEqual([[A1, 1]]);
    expect(screen.queryByText("今天的额度快用完了")).toBeNull();
    expect(clearing().disabled).toBe(true);
  });
});

describe("清空", () => {
  it("leaves the chat like one just begun, in its place in the list, without a line or a number", async () => {
    const { api } = await world();
    const order = rowNames();
    expect(order).toEqual(["阿波", "周末小组", "小安", "小助手"]);
    await openAbout("小安");
    expect(bubbles()).toEqual(["早上说的", "中午说的"]);
    await click(clearing());
    await click(inDialog().getByRole("button", { name: "清空" }));
    expect(api.clearChat.mock.calls).toEqual([[D1, 2]]);
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("已清空聊天记录");
    expect(bubbles()).toEqual([]);
    expect(document.querySelectorAll("ol.messages .msg-system, ol.messages .msg-divider, ol.messages .msg-time")).toHaveLength(0);
    expect(rowNames()).toEqual(order);
    expect(row("小安").querySelector(".row-preview").textContent.trim()).toBe("");
    expect(row("小安").querySelector(".badge")).toBeNull();
    expect(clearing().disabled).toBe(true);
  });

  it("my Agent's chat asks for a first line again, as a new one does", async () => {
    await world();
    await openAbout("小助手");
    await click(clearing());
    await click(inDialog().getByRole("button", { name: "清空" }));
    expect(bubbles()).toEqual([]);
    expect(document.querySelector("ol.messages").textContent).toBe("和 小助手 说点什么吧。");
  });

  it("is not left while it runs; refused, the question stays with 没能清空，请重试。, and the messages too", async () => {
    const answer = deferred();
    const { api, of } = await world({ clearChat: () => answer.promise });
    await openAbout("小安");
    await click(clearing());
    await click(inDialog().getByRole("button", { name: "清空" }));
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    expect([...dialog().querySelectorAll("footer button")].map((b) => [b.textContent, b.disabled])).toEqual([["取消", true], ["清空中…", true]]);
    await act(async () => answer.reject(apiError(0, "network_error")));
    await flush();
    expect(toastText()).toBe("没能清空，请重试。");
    expect(bubbles()).toEqual(["早上说的", "中午说的"]);
    api.clearChat.mockImplementation(async (id, seq) => (Object.assign(of(id), { clearedSeq: seq, clearedAt: moment(50), unread: 0 }), { ok: true, clearedSeq: seq, clearedAt: moment(50) }));
    await click(inDialog().getByRole("button", { name: "清空" }));
    expect(dialog()).toBeNull();
    expect(bubbles()).toEqual([]);
  });

  it("what comes after it is shown, and the chat is again one like any other", async () => {
    const { transport } = await world();
    await openAbout("小安");
    await click(clearing());
    await click(inDialog().getByRole("button", { name: "清空" }));
    await push(transport, { type: "message", message: wire(D1, 3, ANN, "新的一句") });
    await flush();
    expect(bubbles()).toEqual(["新的一句"]);
    expect(row("小安").querySelector(".row-preview").textContent).toContain("新的一句");
    expect(clearing().disabled).toBe(false);
  });
});

it("what the list's search found before goes with the chat it was in", async () => {
  const hits = [wire(G1, 3, BO, "群里说的"), wire(D1, 2, ANN, "中午说的")];
  const { transport, of } = await world({ api: { searchAll: vi.fn(async () => ({ messages: hits, nextBefore: null, lookedTo: null, principals: {} })) } });
  fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "说的" } });
  await elapse(300);
  const found = () => [...document.querySelectorAll(".list-col mark")].map((m) => m.closest(".row").querySelector(".row-name").textContent);
  expect(found()).toEqual(["周末小组", "小安"]);
  // Cleared on another device of mine.
  Object.assign(of(D1), { clearedSeq: 2, clearedAt: moment(50), unread: 0 });
  await push(transport, { type: "conversation", id: D1 });
  await flush();
  expect(found()).toEqual(["周末小组"]);
});
