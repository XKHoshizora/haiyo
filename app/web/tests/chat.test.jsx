// @vitest-environment jsdom
// The chat pages over the real data layer (fake transport and API): list, timeline, composer, details.
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import {
  ANN,
  BO,
  D1,
  G1,
  ME,
  ME_ID,
  PRINCIPALS,
  apiError,
  at,
  deferred,
  direct,
  emptySocial,
  fakeTimers,
  fakeTransport,
  group,
  notice,
  range,
  syncOf,
  wire,
} from "./fixtures.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
const GONE = "00000000-0000-4000-8000-0000000000a9";
const pub = (id, handle, displayName) => ({ id, handle, displayName });

/** D1: 小安 wrote m1..m3, two unread. G1: 30 messages 11..40 (older ones exist), newest activity. */
const baseSync = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 3, readSeq: 1, unread: 2 }), group(G1, { lastSeq: 40, readSeq: 40 })],
    [...range(D1, 1, 3), ...range(G1, 11, 40, [ANN, BO])],
  );

function chatApi(over = {}) {
  return {
    sendMessage: vi.fn(() => new Promise(() => {})),
    // (The sender's lookup finds nothing stored unless a test says so.)
    sentByTxn: vi.fn(async () => Promise.reject(apiError(404, "not_found"))),
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
    ...over,
  };
}

let visibility = "visible";
/** Whether the chat's message list is laid out on screen (false: hidden by the mobile list pane's display:none). */
let chatOnScreen = true;
beforeAll(() => {
  Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
beforeEach(() => {
  // The page's timers (mark-read delay, draft save, toast) run on a fake clock; the data layer has its own fake timers.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  visibility = "visible";
  chatOnScreen = true;
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function rects() {
    return chatOnScreen || !this.matches("ol.messages") ? [{ top: 0 }] : [];
  });
  history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Lets pending promises and zero-delay timers run. */
const flush = () =>
  act(async () => {
    for (let i = 0; i < 6; i += 1) await vi.advanceTimersByTimeAsync(0);
  });
/** Moves the fake clock forward, running what falls due. */
const elapse = (ms) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const toastText = () => document.querySelector(".toast")?.textContent ?? null;

async function openApp({ sync = baseSync, social = emptySocial, api = {} } = {}) {
  const transport = fakeTransport({ sync, social });
  const calls = chatApi(api);
  let n = 0;
  const layer = createDataLayer({ transport, api: calls, timers: fakeTimers(), now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  return { layer, transport, api: calls };
}

const rowNames = () => [...document.querySelectorAll(".list-col .row-name")].map((x) => x.textContent);
const openChat = async (name) => {
  fireEvent.click(screen.getByText(name, { selector: ".list-col .row-name" }));
  await flush();
};
const input = () => screen.getByLabelText("消息内容");
const type = (value) => fireEvent.change(input(), { target: { value } });
const press = (key, init = {}) => fireEvent.keyDown(input(), { key, ...init });
const timeline = () => document.querySelector("ol.messages");
/** Gives the message list a layout jsdom lacks: 3000 px of content in a 600 px box, scrolled to `scrollTop`. */
function tallList(scrollTop, { scrollHeight = 3000, clientHeight = 600 } = {}) {
  const list = timeline();
  let top = scrollTop;
  Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });
  Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
  return list;
}
const mainText = () => document.querySelector(".main-col").textContent;
const push = (transport, event) => act(() => transport.socket.emit(event));

describe("conversation list", () => {
  it("shows unread and the last message, and moves a conversation up when a message is pushed", async () => {
    const { transport } = await openApp();
    expect(rowNames()).toEqual(["周末小组", "小安"]);
    const row = screen.getByText("小安", { selector: ".row-name" }).closest("button");
    expect(within(row).getByText("m3")).toBeTruthy();
    expect(within(row).getByText("2", { selector: ".badge" })).toBeTruthy();
    expect(within(screen.getByText("周末小组", { selector: ".row-name" }).closest("button")).getByText("小安：m40")).toBeTruthy();

    await push(transport, { type: "message", message: wire(D1, 4, ANN, "到了吗", { createdAt: at(50) }) });
    expect(rowNames()).toEqual(["小安", "周末小组"]);
    const moved = screen.getByText("小安", { selector: ".row-name" }).closest("button");
    expect(within(moved).getByText("到了吗")).toBeTruthy();
    expect(within(moved).getByText("3", { selector: ".badge" })).toBeTruthy();
  });

  it("the search box filters conversations locally by name and handle; what was said is 聊天记录's to find", async () => {
    await openApp();
    const box = screen.getByLabelText("搜索联系人、群聊、聊天记录");
    fireEvent.change(box, { target: { value: "@ann" } });
    expect(rowNames()).toEqual(["小安"]);
    fireEvent.change(box, { target: { value: "周末" } });
    expect(rowNames()).toEqual(["周末小组"]);
    fireEvent.change(box, { target: { value: "m40" } });
    expect(rowNames()).toEqual([]);
    expect(screen.queryByText("没有符合条件的会话")).toBeNull();
  });

  it("nothing about Agents or owners in the list, its menu, the chat or the page about the group", async () => {
    await openApp();
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    expect(screen.getByRole("button", { name: /添加好友/ })).toBeTruthy();
    await openChat("周末小组");
    fireEvent.click(screen.getByRole("button", { name: "群资料" }));
    // (the list header's brand name stays; and 添加成员 says whom its creator can add: friends, and Agents of their own)
    for (const part of [".list-col .menu", ".list-col .search", ".list-col .rows", ".main-col", ".side-col"]) {
      const node = document.querySelector(part);
      expect((node.textContent + (node.querySelector("input,textarea")?.placeholder ?? "")).replace("只能添加你的好友和你自己的 Agent", "")).not.toMatch(/Agent|主人|插话/);
    }
    type("@");
    expect(document.querySelector(".composer").textContent).not.toMatch(/Agent|主人/);
    expect(screen.getByRole("button", { name: "@ 会话成员" })).toBeTruthy();
    const side = document.querySelector(".side-col");
    expect(within(side).getByRole("heading", { name: "群成员" })).toBeTruthy();
    expect(within(side).getByText("谁能看到这里的消息")).toBeTruthy();
  });
});

describe("nobody is labelled a person", () => {
  it("a direct chat's header is its title alone: no subtitle line, no empty gap; a group's header counts its people with an icon", async () => {
    await openApp();
    await openChat("小安");
    const title = document.querySelector(".chat-head .chat-title");
    expect(title.querySelector("p")).toBeNull();
    expect(document.body.textContent).not.toContain("真人");
    await openChat("周末小组");
    const counts = document.querySelector(".chat-head .chat-title .head-counts");
    expect(counts.querySelectorAll("svg").length).toBe(1);
    expect(counts.querySelector('[aria-label="3 人"]')).toBeTruthy();
    expect(counts.querySelector(".head-counts-sep")).toBeNull();
    expect(counts.querySelector('[aria-label$="Agent"]')).toBeNull();
  });
});

describe("reading", () => {
  it("a muted row has a mark and a dot and its own switch turns the sound back on", async () => {
    const chat = group(G1, { lastSeq: 3, readSeq: 0, muted: true, unread: 2, unreadMentions: 1 });
    const { api, transport } = await openApp({ sync: () => syncOf([chat], range(G1, 1, 3)), api: { setMute: vi.fn(async () => ({ ok: true })) } });
    transport.handlers.conversation = () => ({ ...chat, muted: false });
    const row = () => screen.getByText(chat.title, { selector: ".row-name" }).closest("button");
    expect(Boolean(row().querySelector('[aria-label="消息免打扰"]'))).toBe(true);
    expect(Boolean(row().querySelector(".watch-dot"))).toBe(true);
    expect(row().querySelector(".badge") === null).toBe(true);
    await openChat(chat.title);
    fireEvent.click(screen.getByRole("button", { name: "群资料" }));
    const toggle = screen.getByRole("switch", { name: "消息免打扰" });
    expect(toggle.checked).toBe(true);
    await act(async () => fireEvent.click(toggle));
    await flush();
    expect(api.setMute).toHaveBeenCalledWith(G1, false);
    expect(toggle.checked).toBe(false);
  });

  it.each(["observer", "speaker"])("opening a group clears its mark or its number by reading the same messages (%s)", async (myRole) => {
    const watching = myRole === "observer";
    const chat = group(G1, { myRole, lastSeq: 3, readSeq: 0, unread: watching ? 0 : 2, watchSeq: watching ? 3 : undefined, attentionAfterSeq: 1 });
    const { api } = await openApp({ sync: () => syncOf([chat], range(G1, 1, 3)) });
    const row = () => screen.getByText(chat.title, { selector: ".row-name" }).closest("button");
    expect(Boolean(row().querySelector(".watch-dot"))).toBe(watching);
    expect(row().querySelector(".badge")?.textContent).toBe(watching ? undefined : "2");
    await openChat(chat.title);
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(G1, 3);
    expect(row().querySelector(".watch-dot, .badge")).toBeNull();
  });

  it("opening a chat marks it read up to the newest seq once the tab is visible and focused", async () => {
    const { api } = await openApp();
    await openChat("小安");
    await elapse(400);
    expect(api.markRead).not.toHaveBeenCalled();
    await elapse(200);
    expect(api.markRead).toHaveBeenCalledWith(D1, 3);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(screen.getByText("小安", { selector: ".row-name" }).closest("button").querySelector(".badge")).toBeNull();
  });

  it("does not mark read while the tab is hidden or the window is not focused; does when it comes back", async () => {
    visibility = "hidden";
    const { api } = await openApp();
    await openChat("小安");
    await elapse(2000);
    expect(api.markRead).not.toHaveBeenCalled();

    visibility = "visible";
    document.hasFocus.mockReturnValue(false);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await elapse(2000);
    expect(api.markRead).not.toHaveBeenCalled();

    document.hasFocus.mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(D1, 3);
  });

  it("a chat hidden behind the list pane (phone layout) is not marked read; shown again, it is", async () => {
    const { api, transport } = await openApp();
    await openChat("小安");
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(D1, 3);
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    chatOnScreen = false; // the main column is display:none while the list pane shows
    await push(transport, { type: "message", message: wire(D1, 4, ANN, "你看列表的时候发的") });
    await elapse(2000);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(screen.getByText("小安", { selector: ".row-name" }).closest("button").querySelector(".badge").textContent).toBe("1");

    chatOnScreen = true;
    await openChat("小安");
    await elapse(600);
    expect(api.markRead).toHaveBeenLastCalledWith(D1, 4);
  });

  it("a failed read is not retried in a loop: once more only when the person looks again", async () => {
    const { api } = await openApp({ api: { markRead: vi.fn(async () => Promise.reject(apiError(0, "network_error"))) } });
    await openChat("小安");
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    await elapse(10_000);
    expect(api.markRead).toHaveBeenCalledTimes(1);
    expect(screen.getByText("小安", { selector: ".row-name" }).closest("button").querySelector(".badge").textContent).toBe("2");
    act(() => window.dispatchEvent(new Event("focus")));
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledTimes(2);
  });

  it("a message arriving in the open chat is marked read too", async () => {
    const { api, transport } = await openApp();
    await openChat("小安");
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(D1, 3);
    await push(transport, { type: "message", message: wire(D1, 4, ANN, "还在吗") });
    await elapse(600);
    expect(api.markRead).toHaveBeenLastCalledWith(D1, 4);
  });

  // (Its sender would be told it was read, and nobody saw it.)
  it.each([
    ["a file opened over the chat", { name: "报价.txt", inline: false, preview: { title: "报价", lines: [] } }, /^打开 报价\.txt/, "返回"],
    ["a picture opened over the chat", { name: "合影.png", inline: true, mime: "image/png" }, /合影\.png/, "关闭"],
  ])("%s: a message that comes in behind it is marked read once it is closed", async (_what, attachment, opener, closer) => {
    const { api, transport } = await openApp();
    await openChat("小安");
    const sent = { kind: "file", attachment: { id: "00000000-0000-4000-8000-0000000f0001", size: 1200, ...attachment } };
    await push(transport, { type: "message", message: wire(D1, 4, ANN, "", sent) });
    await elapse(600);
    expect(api.markRead).toHaveBeenLastCalledWith(D1, 4);
    const asked = api.markRead.mock.calls.length;

    await act(async () => fireEvent.click(within(timeline()).getByRole("button", { name: opener })));
    await flush();
    const layer = screen.getByRole("dialog");
    await push(transport, { type: "message", message: wire(D1, 5, ANN, "还在吗") });
    await elapse(2000);
    expect(api.markRead).toHaveBeenCalledTimes(asked);
    expect(screen.getByText("小安", { selector: ".row-name" }).closest("button").querySelector(".badge").textContent).toBe("1");

    await act(async () => fireEvent.click(within(layer).getByRole("button", { name: closer })));
    await elapse(600);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.markRead).toHaveBeenLastCalledWith(D1, 5);
  });

  // (The panel is no layer: on a phone it is a page over the chat, on a wide screen it stands beside it.)
  it("会话资料: on a phone it covers the chat, and a message that comes in under it is marked read once it is closed; beside the chat it hides nothing", async () => {
    let narrow = true;
    vi.stubGlobal("matchMedia", (query) => ({ matches: narrow && query.startsWith("(max-width: "), media: query, addEventListener() {}, removeEventListener() {} }));
    try {
      const { api, transport } = await openApp();
      await openChat("小安");
      await elapse(600);
      expect(api.markRead.mock.calls).toEqual([[D1, 3]]);
      const details = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "会话资料" })));

      await details();
      await push(transport, { type: "message", message: wire(D1, 4, ANN, "你看资料的时候发的") });
      await elapse(2000);
      expect(api.markRead).toHaveBeenCalledTimes(1);
      await act(async () => fireEvent.click(screen.getByRole("button", { name: "关闭" })));
      await elapse(600);
      expect(api.markRead).toHaveBeenLastCalledWith(D1, 4);

      narrow = false;
      await details();
      await push(transport, { type: "message", message: wire(D1, 5, ANN, "还在吗") });
      await elapse(600);
      expect(api.markRead).toHaveBeenLastCalledWith(D1, 5);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("scrolled up: a new message is not marked read until the list is back at the newest message", async () => {
    const { api, transport } = await openApp();
    await openChat("小安");
    await elapse(600);
    // (At the end, then scrolled up by the person.)
    const list = tallList(2400);
    fireEvent.scroll(list);
    list.scrollTop = 1000;
    fireEvent.scroll(list);
    await push(transport, { type: "message", message: wire(D1, 4, ANN, "还在吗") });
    await elapse(2000);
    expect(api.markRead).toHaveBeenCalledTimes(1);

    list.scrollTop = 2400; // back at the bottom
    fireEvent.scroll(list);
    await elapse(600);
    expect(api.markRead).toHaveBeenLastCalledWith(D1, 4);
  });

  it("已读 in a direct chat from the peer's marker; groups show no read state", async () => {
    const sync = () =>
      syncOf(
        [direct(D1, ANN, { lastSeq: 3, readSeq: 3, peerReadSeq: 2 }), group(G1, { lastSeq: 2, readSeq: 2 })],
        [wire(D1, 1, ANN, "早"), wire(D1, 2, ME_ID, "看到了"), wire(D1, 3, ME_ID, "还没看"), wire(G1, 1, ANN, "大家好"), wire(G1, 2, ME_ID, "群里的我")],
      );
    const { transport } = await openApp({ sync });
    await openChat("小安");
    const receipt = (text) => screen.getByText(text, { selector: ".bubble" }).closest("li").querySelector(".receipt")?.textContent.trim();
    expect(receipt("看到了")).toBe("已读");
    expect(receipt("还没看")).toBe("已发送");
    await push(transport, { type: "read", conversationId: D1, principalId: ANN, seq: 3 });
    expect(receipt("还没看")).toBe("已读");

    await openChat("周末小组");
    expect(receipt("群里的我")).toBeUndefined();
    expect(mainText()).not.toMatch(/已读|已发送/);
  });

  it("the foot under my bubble holds the receipt and the 回复 control, and the CSS keeps the control out of the receipt's way", async () => {
    const sync = () =>
      syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 2, peerReadSeq: 2 })], [wire(D1, 1, ANN, "早"), wire(D1, 2, ME_ID, "看到了")]);
    await openApp({ sync });
    await openChat("小安");
    const foot = (text) => screen.getByText(text, { selector: ".bubble" }).closest("li").querySelector(".msg-main > .msg-foot");
    const mine = foot("看到了");
    expect(mine.closest("li").className).toContain("mine");
    expect(mine.querySelector(":scope > .receipt")).not.toBeNull();
    expect(mine.querySelector(":scope > .msg-action")).not.toBeNull();
    expect(foot("早").closest("li").className).toContain("theirs");
    expect(foot("早").querySelector(":scope > .msg-action")).not.toBeNull();

    // jsdom has no layout (the e2e spec measures): here, the rules that this structure relies on.
    const css = readFileSync("src/styles.css", "utf8");
    const rule = (selector) => css.split("\n").find((line) => line.startsWith(`${selector} {`)) ?? "";
    expect(rule(".msg-main")).toMatch(/align-items:\s*flex-start/); // theirs: as wide as its content, not the name line
    expect(rule(".msg.mine .msg-main")).toMatch(/align-items:\s*flex-end/);
    expect(rule(".msg.mine .msg-foot")).toMatch(/position:\s*relative/);
    expect(rule(".msg.mine .msg-action")).toMatch(/position:\s*absolute/); // takes no room: 已读 stays under the bubble's edge
    expect(rule(".msg.mine .msg-action")).toMatch(/right:\s*100%/);
  });
});

describe("timeline", () => {
  it("system notices for each event in the system-line style, with names from people", async () => {
    const sync = () =>
      syncOf(
        [group(G1, { lastSeq: 9, readSeq: 9 })],
        [
          notice(G1, 1, "x", { event: "group_created", actorId: ME_ID, title: "周末小组", memberIds: [ANN, BO] }),
          notice(G1, 2, "x", { event: "member_joined", actorId: ANN, principalId: BO }),
          notice(G1, 3, "x", { event: "member_left", actorId: BO, principalId: BO, newCreatorId: null }),
          notice(G1, 4, "x", { event: "member_removed", actorId: ME_ID, principalId: ANN }),
          notice(G1, 5, "x", { event: "group_renamed", actorId: ME_ID, title: "新名字" }),
          notice(G1, 6, "x", { event: "friendship_ended", actorId: ANN, principalId: ME_ID }),
          notice(G1, 7, "x", { event: "friendship_restored", actorId: ME_ID, principalId: ANN }),
          notice(G1, 8, "x", { event: "blocked", actorId: ANN, principalId: ME_ID }),
          notice(G1, 9, "x", { event: "unblocked", actorId: ANN, principalId: ME_ID }),
        ],
      );
    await openApp({ sync });
    await openChat("周末小组");
    const lines = [...document.querySelectorAll("li.msg-system > span")].map((x) => x.textContent);
    expect(lines).toEqual([
      "你创建了群聊「周末小组」，并邀请小安、阿波加入",
      "小安邀请阿波加入了群聊",
      "阿波退出了群聊",
      "你将小安移出了群聊",
      "你将群名改为「新名字」",
      "小安解除了与你的好友关系",
      "你和小安重新成为好友，可以继续发送消息",
      // (That 小安 blocked me, and lifted it, is hers to read.)
    ]);
  });

  it("the notices of Agents talking to each other in a group (batch 2C); a notice of an unknown event shows nothing", async () => {
    const BOT = "00000000-0000-4000-8000-0000000000b9";
    const sync = () =>
      syncOf(
        [group(G1, { lastSeq: 6, readSeq: 6 })],
        [
          wire(G1, 1, ANN, "@annbot 你好"),
          notice(G1, 2, "x", { event: "agent_chain_paused", actorId: ANN, limit: 30 }),
          notice(G1, 3, "x", { event: "agents_halted", actorId: ANN }),
          notice(G1, 4, "x", { event: "agent_budget_reached", actorId: ANN, agentId: BOT }),
          notice(G1, 5, "以后才有的通知", { event: "from_the_future", actorId: ANN, agentId: BOT }),
          notice(G1, 6, "x", { event: "agents_halted", actorId: ME_ID }),
        ],
        [...PRINCIPALS, { id: BOT, handle: "annbot", displayName: "安的助手", kind: "agent", ownerId: ANN }],
      );
    const { transport } = await openApp({ sync });
    await openChat("周末小组");
    const lines = () => [...document.querySelectorAll("li.msg-system > span")].map((x) => x.textContent);
    expect(lines()).toEqual([
      "Agent 已连续对话 30 条，已暂停互相接话，有人发言后继续。",
      "小安让 Agent 停止了接话",
      "安的助手和别的 Agent 聊天花到了上限，有人说话后继续。",
      "你让 Agent 停止了接话",
    ]);
    expect(timeline().querySelector('[data-msg="m5"]')).toBeNull();
    expect(timeline().textContent).not.toContain("以后才有的通知");
    // Pushed, it shows nothing either and breaks nothing after it; it is never the list's preview line.
    await push(transport, { type: "message", message: notice(G1, 7, "又一个以后才有的通知", { event: "from_the_future_2", actorId: ANN }) });
    expect(lines()).toHaveLength(4);
    expect(document.querySelector(".list-col").textContent).not.toContain("以后才有的通知");
    await push(transport, { type: "message", message: wire(G1, 8, ANN, "还在吗") });
    expect(timeline().querySelector('[data-msg="m8"]').textContent).toContain("还在吗");
  });

  it("a visible quote puts the speaker and words in one button that goes to the original, a hidden one has no button", async () => {
    const sync = () =>
      syncOf(
        [group(G1, { lastSeq: 12, readSeq: 12 })],
        [
          wire(G1, 10, ANN, "看不到原文", { replyTo: { seq: 2, visible: false } }),
          wire(G1, 11, BO, "这个文件", { replyTo: { seq: 5, visible: true, senderId: ANN, text: "", kind: "file", attachmentName: "行程.pdf" } }),
          wire(G1, 12, ME_ID, "好", { replyTo: { seq: 11, visible: true, senderId: BO, text: "这个文件", kind: "text" } }),
        ],
      );
    await openApp({ sync });
    await openChat("周末小组");
    const blocks = [...timeline().querySelectorAll(".bubble > blockquote")];
    const quotes = blocks.map((x) => x.textContent);
    expect(blocks[0].querySelector("button")).toBeNull();
    for (const block of blocks.slice(1)) {
      const button = block.querySelector("button");
      expect(button).toBeTruthy();
      expect([...button.children].map((child) => child.tagName)).toEqual(["STRONG", "SPAN"]);
      expect(button.firstElementChild.textContent.length).toBeGreaterThan(0);
      expect(button.lastElementChild.textContent.length).toBeGreaterThan(0);
    }
    fireEvent.click(blocks[2].querySelector("button"));
    await flush();
    expect(timeline().querySelector(".msg.flash")?.dataset.msg).toBe("m11");
    expect(quotes).toEqual(["引用的消息不在你的可见范围内", "小安行程.pdf", "阿波这个文件"]);
  });

  it("a jump to an earlier message stays there though the last one changes before the list's next scroll event", async () => {
    const sync = () => syncOf([group(G1, { lastSeq: 12, readSeq: 12 })], [wire(G1, 11, BO, "这个文件"), wire(G1, 12, ANN, "好", { replyTo: { seq: 11, visible: true, senderId: BO, text: "这个文件", kind: "text" } })]);
    const { transport } = await openApp({ sync });
    await openChat("周末小组");
    const list = tallList(2400);
    fireEvent.scroll(list);
    const into = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {
      list.scrollTop = 700;
    });
    fireEvent.click(timeline().querySelector(".bubble > blockquote button"));
    await flush();
    into.mockRestore();
    await push(transport, { type: "message", cardUpdate: true, message: wire(G1, 12, ANN, "好的") });
    expect(mainText()).toContain("好的");
    expect(list.scrollTop).toBe(700);
  });

  it("a group, as WeChat (version B): each speaker but me is named over their messages, never with a time; mine carry nothing over them", async () => {
    const sync = () => syncOf([group(G1, { lastSeq: 41, readSeq: 41 })], [...range(G1, 12, 40, [ANN, BO]), wire(G1, 41, ME_ID, "我也去")]);
    await openApp({ sync });
    await openChat("周末小组");
    const named = (text) => screen.getByText(text, { selector: ".bubble" }).closest("li").querySelector(".msg-meta strong")?.textContent ?? null;
    expect([named("m39"), named("m40")].sort()).toEqual(["小安", "阿波"]);
    expect(named("我也去")).toBeNull();
    expect(timeline().querySelectorAll("li.msg time")).toHaveLength(0);
  });

  it("a sender nobody named is 已退出的成员 until an older page names them", async () => {
    const sync = () => syncOf([group(G1, { lastSeq: 40, readSeq: 40 })], [...range(G1, 11, 39, [ANN]), wire(G1, 40, GONE, "我先走了")]);
    const departed = { id: GONE, handle: "gone", displayName: "老周", kind: "human" };
    const { api } = await openApp({ sync, api: { listMessages: vi.fn(async () => ({ messages: [wire(G1, 10, GONE, "最早的一句")], nextBefore: null, principals: { [GONE]: departed } })) } });
    await openChat("周末小组");
    const name = (text) => screen.getByText(text, { selector: ".bubble" }).closest("li").querySelector(".msg-meta strong").textContent;
    expect(name("我先走了")).toBe("已退出的成员");
    expect(screen.getByText("已退出的成员：我先走了")).toBeTruthy();
    fireEvent.scroll(timeline());
    await flush();
    expect(api.listMessages).toHaveBeenCalledTimes(1);
    expect(name("我先走了")).toBe("老周");
    expect(name("最早的一句")).toBe("老周");
  });

  it("user text is never markup", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "<b>粗</b><img src=x onerror=alert(1)>")], [PRINCIPALS[0], { ...PRINCIPALS[1], displayName: "<i>小安</i>" }]);
    await openApp({ sync });
    await openChat("<i>小安</i>");
    expect(screen.getByText("<b>粗</b><img src=x onerror=alert(1)>", { selector: ".bubble" })).toBeTruthy();
    expect(document.querySelector(".main-col b, .main-col i, .main-col img[src=x]")).toBeNull();
  });
});

describe("older history", () => {
  it("scrolling to the top loads the page before the oldest held message, keeps the place, and stops at the start", async () => {
    const page = deferred();
    const { api } = await openApp({ api: { listMessages: vi.fn(() => page.promise) } });
    await openChat("周末小组");
    // a tall list scrolled to the top: m11 is 20 px below the list's top edge
    const list = tallList(2400);
    fireEvent.scroll(list);
    list.scrollTop = 0;
    // — and 520 px once ten older messages of 50 px each sit above it
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function rect() {
      const top = this.dataset?.msg !== "m11" ? 0 : list.querySelector('[data-msg="m1"]') ? 520 : 20;
      return { top, bottom: top, left: 0, right: 0, width: 0, height: 0, x: 0, y: top, toJSON: () => ({}) };
    });

    fireEvent.scroll(list);
    fireEvent.scroll(list);
    expect(api.listMessages).toHaveBeenCalledTimes(1);
    expect(api.listMessages).toHaveBeenCalledWith(G1, { before: 11, limit: 50 });

    page.resolve({ messages: range(G1, 1, 10, [ANN, BO]), nextBefore: null });
    await flush();
    expect(document.querySelectorAll("ol.messages > li[data-msg]")).toHaveLength(40);
    expect(list.querySelector("li[data-msg]").dataset.msg).toBe("m1");
    expect(list.scrollTop).toBe(500);

    fireEvent.scroll(list);
    await flush();
    expect(api.listMessages).toHaveBeenCalledTimes(1);
  });

  it("a short history that is all there asks for nothing", async () => {
    const { api } = await openApp();
    await openChat("小安");
    fireEvent.scroll(timeline());
    await flush();
    expect(api.listMessages).not.toHaveBeenCalled();
  });

  it("history shorter than the list loads older messages by itself; after a failure only the person asks again", async () => {
    // The list box is taller than its content, so it cannot be scrolled (scrollTop stays 0).
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
      return this.matches("ol.messages") ? 600 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function height() {
      return this.matches("ol.messages") ? 300 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockReturnValue(0);
    const { api, transport } = await openApp({ api: { listMessages: vi.fn(async () => Promise.reject(apiError(503, "busy"))) } });
    await openChat("周末小组");
    expect(api.listMessages).toHaveBeenCalledTimes(1);
    expect(toastText()).toBe("更早的消息加载失败，请稍后再试");
    await elapse(10_000); // the toast clears (a re-render) and much more time passes
    expect(api.listMessages).toHaveBeenCalledTimes(1);
    expect(toastText()).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 41, BO, "新的一条") }); // the list changes
    await elapse(10_000);
    expect(api.listMessages).toHaveBeenCalledTimes(1);

    // opening the chat again asks once more
    await openChat("小安");
    await openChat("周末小组");
    expect(api.listMessages).toHaveBeenCalledTimes(2);
    await elapse(10_000);
    expect(api.listMessages).toHaveBeenCalledTimes(2);

    // so does a scroll at the top (wheel or touch on a list that became scrollable), at most every 3 s
    fireEvent.scroll(timeline());
    await flush();
    expect(api.listMessages).toHaveBeenCalledTimes(3);
    expect(toastText()).toBe("更早的消息加载失败，请稍后再试");
    fireEvent.scroll(timeline());
    await flush();
    expect(api.listMessages).toHaveBeenCalledTimes(3);
  });

  describe("a chat of which only the newest line came with the list (a sync's `short`)", () => {
    const tailSync = () => ({ ...syncOf([direct(D1, ANN, { lastSeq: 40, readSeq: 3, unread: 37 }), group(G1, { lastSeq: 40, readSeq: 40 })], [...range(D1, 40, 40), ...range(G1, 11, 40, [ANN, BO])]), short: [D1] });
    // (That one line can be taller than the screen: it is not for want of height that the others are asked for.)
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
        return this.matches("ol.messages") ? 600 : 0;
      });
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function height() {
        return this.matches("ol.messages") ? 3000 : 0;
      });
    });

    it("shows its row as ever, and reads the lines before it in one go when it is opened", async () => {
      const page = deferred();
      const { api } = await openApp({ sync: tailSync, api: { listMessages: vi.fn(() => page.promise) } });
      const row = screen.getByText("小安", { selector: ".row-name" }).closest("button");
      expect(within(row).getByText("m40")).toBeTruthy();
      expect(within(row).getByText("37", { selector: ".badge" })).toBeTruthy();
      expect(api.listMessages).not.toHaveBeenCalled();

      await openChat("小安");
      expect(api.listMessages.mock.calls).toEqual([[D1, { before: 40, limit: 50 }]]);
      expect([timeline().className, timeline().querySelectorAll("li[data-msg]").length]).toEqual(["messages first-read", 1]);
      // Nobody has read thirty-seven lines of which one is here.
      await elapse(2_000);
      expect(api.markRead).not.toHaveBeenCalled();
      page.resolve({ messages: range(D1, 1, 39), nextBefore: null });
      await flush();
      expect([timeline().className, timeline().querySelectorAll("li[data-msg]").length]).toEqual(["messages", 40]);
      await elapse(10_000);
      expect(api.markRead.mock.calls).toEqual([[D1, 40]]);
      expect(api.listMessages).toHaveBeenCalledTimes(1);
    });

    it("asks again by itself when that failed, after a longer wait each time, and says so once", async () => {
      const listMessages = vi.fn(async () => Promise.reject(apiError(503, "busy")));
      await openApp({ sync: tailSync, api: { listMessages } });
      await openChat("小安");
      expect([listMessages.mock.calls.length, toastText()]).toEqual([1, "更早的消息加载失败，请稍后再试"]);
      let asked = 1;
      for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
        await elapse(seconds * 1000 - 1);
        expect(listMessages).toHaveBeenCalledTimes(asked);
        await elapse(1);
        expect(listMessages).toHaveBeenCalledTimes((asked += 1));
      }
      expect(toastText()).toBeNull();
      listMessages.mockResolvedValue({ messages: range(D1, 1, 39), nextBefore: null });
      await elapse(30_000);
      expect(timeline().querySelectorAll("li[data-msg]")).toHaveLength(40);
      await elapse(60_000);
      expect([listMessages.mock.calls.length, toastText()]).toEqual([asked + 1, null]);
    });

    it("does not ask again where the service says there is no such chat for me", async () => {
      const listMessages = vi.fn(async () => Promise.reject(apiError(404, "not_found")));
      await openApp({ sync: tailSync, api: { listMessages } });
      await openChat("小安");
      for (let i = 0; i < 5; i++) await elapse(30_000);
      expect([listMessages.mock.calls.length, toastText()]).toEqual([1, null]);
    });
  });

  it("scrolled up: a message arriving does not move the list; at the bottom it follows", async () => {
    const { transport } = await openApp();
    await openChat("周末小组");
    // (At the end, then scrolled up by the person.)
    const list = tallList(2400);
    fireEvent.scroll(list);
    list.scrollTop = 1000;
    fireEvent.scroll(list);
    await push(transport, { type: "message", message: wire(G1, 41, BO, "新的一条") });
    expect(list.scrollTop).toBe(1000);

    list.scrollTop = 2400;
    fireEvent.scroll(list);
    await push(transport, { type: "message", message: wire(G1, 42, BO, "又一条") });
    expect(list.scrollTop).toBe(3000);
  });
});

describe("composer", () => {
  it("on a desktop Enter sends at once while Shift+Enter and the input method keep the key", async () => {
    const answer = deferred();
    const { api } = await openApp({ api: { sendMessage: vi.fn(() => answer.promise) } });
    await openChat("小安");
    type("第一行");
    expect(document.querySelector(".composer-hint").textContent).toBe("Enter 发送 · Shift+Enter 换行");
    expect(press("Enter", { shiftKey: true })).toBe(true);
    expect(press("Enter", { isComposing: true })).toBe(true);
    expect(press("Enter", { keyCode: 229 })).toBe(true);
    expect(api.sendMessage).not.toHaveBeenCalled();
    type("  你好  ");
    press("Enter");
    expect(api.sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", text: "你好" });
    expect(input().value).toBe("");
    await flush();
    const mine = () => screen.getByText("你好", { selector: ".bubble" }).closest("li");
    expect(mine().querySelector(".receipt").textContent.trim()).toBe("发送中…");
    answer.resolve({ message: wire(D1, 4, ME_ID, "你好"), duplicate: false });
    await flush();
    expect(mine().querySelector(".receipt").textContent.trim()).toBe("已发送");
  });

  it("Enter twice in a row sends once", async () => {
    const { api } = await openApp();
    await openChat("小安");
    type("只发一次");
    press("Enter");
    press("Enter");
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("只发一次", { selector: ".bubble" })).toHaveLength(1);
  });

  it("a failed send shows 没发出去 · 重试, and retry reuses the clientTxn", async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(apiError(502, "unknown")).mockResolvedValueOnce({ message: wire(D1, 4, ME_ID, "在吗"), duplicate: false });
    const { api } = await openApp({ api: { sendMessage } });
    await openChat("小安");
    type("在吗");
    press("Enter");
    await flush();
    const item = () => screen.getByText("在吗", { selector: ".bubble" }).closest("li");
    expect(within(item()).getByText(/没发出去/)).toBeTruthy();
    fireEvent.click(within(item()).getByRole("button", { name: /重试/ }));
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(api.sendMessage.mock.calls[1]).toEqual([D1, { clientTxn: "tx-1", text: "在吗" }]);
    expect(within(item()).queryByText(/没发出去/)).toBeNull();
    expect(item().querySelector(".receipt").textContent.trim()).toBe("已发送");
  });

  it("a send whose answer was lost and that cannot be asked about yet is never called unsent: it says so, and offers 重试", async () => {
    const lost = async () => Promise.reject(apiError(502, "unknown"));
    const { api } = await openApp({ api: { sendMessage: vi.fn(lost), sentByTxn: vi.fn(lost) } });
    await openChat("小安");
    type("在吗");
    press("Enter");
    await flush();
    const item = () => screen.getByText("在吗", { selector: ".bubble" }).closest("li");
    expect(item().querySelector(".msg-foot").textContent).toContain("还不确定有没有发出");
    expect(item().querySelector(".msg-foot").textContent).toContain("会自动确认，稍等就好");
    expect(item().textContent).not.toContain("没发出去");
    api.sendMessage.mockResolvedValueOnce({ message: wire(D1, 4, ME_ID, "在吗"), duplicate: true });
    fireEvent.click(within(item()).getByRole("button", { name: /重试/ }));
    await flush();
    expect(item().querySelector(".receipt").textContent.trim()).toBe("已发送");
  });

  it("a line of mine that grows when it fails keeps a list at its newest message there; scrolled up, nothing moves", async () => {
    const answer = deferred();
    await openApp({ api: { sendMessage: vi.fn(() => answer.promise) } });
    await openChat("小安");
    type("在吗");
    press("Enter");
    await flush();
    const list = tallList(2400);
    list.scrollTop = 0; // (where it would stay if nothing followed the line's new height; no scroll of the reader's own)
    answer.reject(apiError(502, "unknown"));
    await flush();
    expect(screen.getByText(/没发出去/)).toBeTruthy();
    expect(list.scrollTop).toBe(3000);
    list.scrollTop = 100;
    fireEvent.scroll(list);
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    await flush();
    expect(list.scrollTop).toBe(100);
  });

  it("a message that changes where it stands keeps a list at its newest message there too; scrolled up, nothing moves", async () => {
    const { transport } = await openApp();
    await openChat("小安");
    const list = tallList(2400);
    const last = (text) => wire(D1, 3, ANN, text);
    list.scrollTop = 0; // (where it would stay if nothing followed the change; no scroll of the reader's own)
    await push(transport, { type: "message", cardUpdate: true, message: last("m3\n第二行\n第三行") });
    expect(mainText()).toContain("第三行");
    expect(list.scrollTop).toBe(3000);
    list.scrollTop = 100;
    fireEvent.scroll(list);
    await push(transport, { type: "message", cardUpdate: true, message: last("m3 又改了") });
    expect(mainText()).toContain("又改了");
    expect(list.scrollTop).toBe(100);
  });

  it.each([
    ["too many at once", apiError(429, "rate_limited"), "发得太快了，过一会儿再试", "重试"],
    ["the site in trouble", apiError(500, "internal"), "暂时发不出去，请稍后重试", "重试"],
    ["refused as it is", apiError(400, "invalid_request"), "这条消息发不出去，改一下再发", "改一下"],
  ])("a failed text says why — %s — and offers what can be done, 删除 among it", async (_what, error, why, first) => {
    const { layer } = await openApp({ api: { sendMessage: vi.fn(async () => Promise.reject(error)) } });
    await openChat("小安");
    type("在吗");
    press("Enter");
    await flush();
    const item = () => screen.queryByText("在吗", { selector: ".bubble" })?.closest("li") ?? null;
    expect(within(item()).getByText("没发出去")).toBeTruthy();
    expect(within(item()).getByText(why)).toBeTruthy();
    expect(item().textContent).not.toContain("文件");
    expect(within(item()).getAllByRole("button").map((b) => b.textContent.trim())).toEqual([first, "删除"]);
    // The two stand in one box: where the line is full they go to the next one together.
    expect(item().querySelectorAll(".msg-offers > button")).toHaveLength(2);
    fireEvent.click(within(item()).getByRole("button", { name: "删除" }));
    await flush();
    expect(item()).toBeNull();
    expect(layer.getSnapshot().model.pending).toEqual({});
  });

  it("written without a network, a line says that it waits and goes by itself; until then it can be changed or taken back", async () => {
    const offline = async () => Promise.reject(apiError(0, "network_error"));
    let back = false;
    const sent = [];
    const sendMessage = vi.fn((_id, body) => (back ? (sent.push(body), Promise.resolve({ message: wire(D1, 3 + sent.length, ME_ID, body.text), duplicate: false })) : offline()));
    const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await openApp({ api: { sendMessage, sentByTxn: vi.fn(() => (back ? Promise.reject(apiError(404, "not_found")) : offline())) } });
    await openChat("小安");
    for (const text of ["第一句", "第二句", "第三句"]) {
      type(text);
      press("Enter");
      await flush();
    }
    const item = (text) => screen.queryByText(text, { selector: ".bubble" })?.closest("li") ?? null;
    for (const text of ["第一句", "第二句", "第三句"]) expect(item(text).querySelector(".msg-foot").textContent).toBe("等网络恢复后自动发送改一下删除");
    fireEvent.click(within(item("第二句")).getByRole("button", { name: "删除" }));
    fireEvent.click(within(item("第三句")).getByRole("button", { name: "改一下" }));
    await flush();
    expect(item("第三句")).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息内容" }).value).toBe("第三句");
    type("第三句，改过");
    press("Enter");
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
    back = true;
    onLine.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("online")));
    await flush();
    await flush();
    expect(sent.map((body) => body.text)).toEqual(["第一句", "第三句，改过"]);
    expect(item("第二句")).toBeNull();
    expect(document.querySelector("ol.messages").textContent).not.toContain("等网络恢复后自动发送");
    onLine.mockRestore();
  });

  it("改一下 on a waiting line that may have arrived says why it cannot be changed yet, and what can be done", async () => {
    const lost = async () => Promise.reject(apiError(0, "network_error"));
    const { layer } = await openApp({ api: { sendMessage: vi.fn(lost), sentByTxn: vi.fn(lost) } });
    await openChat("小安");
    type("在吗");
    press("Enter");
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "改一下" }));
    await flush();
    expect(screen.getByText("网络不通，现在还改不了。不想发了可以先删除")).toBeTruthy();
    expect(screen.getByText("等网络恢复后自动发送")).toBeTruthy();
    expect(Object.keys(layer.getSnapshot().model.pending)).toEqual(["tx-1"]);
  });

  it("a message to someone who blocked me says so itself, once: no notice, the composer stays, and 重试 goes once the block is lifted", async () => {
    const sendMessage = vi.fn(async () => Promise.reject(apiError(403, "cannot_send", "refused")));
    const { api, layer } = await openApp({ api: { sendMessage } });
    await openChat("小安");
    type("还能发吗");
    press("Enter");
    await flush();
    expect(document.querySelector(".chat > .notice")).toBeNull();
    const item = screen.getByText("还能发吗", { selector: ".bubble" }).closest("li");
    expect(within(document.querySelector("section.chat")).getAllByText("消息已发出，但被对方拒收了")).toHaveLength(1);
    expect(item.textContent).not.toMatch(/没发出去|拉黑/);
    expect(within(item).getAllByRole("button").map((b) => b.textContent.trim())).toEqual(["重试", "删除"]);
    // It is nobody's verdict on the conversation: the next one can be written.
    expect(layer.getSnapshot().model.conversations[D1].canSend).toEqual({ ok: true });
    type("再问一句");
    press("Enter");
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    sendMessage.mockImplementation(async () => ({ message: wire(D1, 4, ME_ID, "还能发吗"), duplicate: false }));
    fireEvent.click(within(item).getByRole("button", { name: "重试" }));
    await flush();
    expect(screen.getByText("还能发吗", { selector: ".bubble" }).closest("li").textContent).not.toContain("拒收");
  });

  it("cannot_send shows the hold notice with the real reason and disables the composer", async () => {
    const { api, transport } = await openApp({ api: { sendMessage: vi.fn(async () => Promise.reject(apiError(403, "cannot_send", "blocked"))) } });
    transport.handlers.conversation = () => direct(D1, ANN, { lastSeq: 3, readSeq: 3, canSend: { ok: false, reason: "blocked" } });
    transport.handlers.social = () => ({ ...emptySocial(), friends: [pub(ANN, "ann", "小安")], blocked: [pub(ANN, "ann", "小安")] });
    await openChat("小安");
    type("还能发吗");
    press("Enter");
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const notice = document.querySelector(".chat > .notice");
    expect(notice.textContent).toContain("你已拉黑小安");
    // Said once (the notice); the composer offers nothing.
    expect(screen.queryByLabelText("消息内容")).toBeNull();
    expect(document.querySelector(".composer")).toBeNull();
    expect(within(document.querySelector("section.chat")).getAllByText(/你已拉黑小安/)).toHaveLength(1);
    expect(within(screen.getByText("还能发吗", { selector: ".bubble" }).closest("li")).getByText(/没发出去/)).toBeTruthy();
  });

  it("not friends any more: the hold says so", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1, canSend: { ok: false, reason: "not_friends" } })], [wire(D1, 1, ANN, "再见")]);
    await openApp({ sync });
    await openChat("小安");
    expect(document.querySelector(".chat > .notice").textContent).toContain("对方已不是你的好友");
    expect(screen.queryByLabelText("消息内容")).toBeNull();
  });

  it("the other person deleted their account: the hold says so, and the history stays", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1, canSend: { ok: false, reason: "account_closed" } })], [wire(D1, 1, ANN, "再见")]);
    await openApp({ sync });
    await openChat("小安");
    expect(document.querySelector(".chat > .notice").textContent).toContain("对方已注销账号，不能再发送新消息。已有历史仍可查看。");
    expect(screen.queryByLabelText("消息内容")).toBeNull();
    expect(screen.getByText("再见", { selector: ".bubble" })).toBeTruthy();
  });

  it("the other person's account cannot be used now: a message turned away is never 已发送, the line says why, and once it can be used again the box is back by itself", async () => {
    let canSend = { ok: true };
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1, canSend })], [wire(D1, 1, ANN, "早")]);
    const { transport } = await openApp({ sync, api: { sendMessage: vi.fn(async () => Promise.reject(apiError(403, "cannot_send", "account_unavailable"))) } });
    transport.handlers.conversation = (id) => direct(id, ANN, { lastSeq: 1, readSeq: 1, canSend });
    await openChat("小安");
    canSend = { ok: false, reason: "account_unavailable" };
    type("还在吗");
    press("Enter");
    await flush();
    const line = "对方的账号目前无法使用，不能发送新消息。已有历史仍可查看。";
    expect(document.querySelector(".chat > .notice").textContent).toContain(line);
    expect(screen.queryByLabelText("消息内容")).toBeNull();
    const mine = () => within(screen.getByText("还在吗", { selector: ".bubble" }).closest("li"));
    expect(mine().getByText(/没发出去/)).toBeTruthy();
    expect(mine().queryByText("已发送")).toBeNull();
    expect(mine().getByText("当前无法在这个会话发送新消息")).toBeTruthy();
    canSend = { ok: true };
    await push(transport, { type: "conversation", id: D1 });
    await flush();
    expect(document.querySelector("section.chat").textContent).not.toContain(line);
    expect(screen.getByLabelText("消息内容")).toBeTruthy();
    // The one turned away meanwhile says so too.
    expect(mine().queryByText("当前无法在这个会话发送新消息")).toBeNull();
    expect(mine().getByText("现在可以发了，点重试")).toBeTruthy();
    expect(mine().getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("a reply is sent with replyToSeq and shows the quote meanwhile", async () => {
    const { api } = await openApp();
    await openChat("小安");
    const m2 = screen.getByText("m2", { selector: ".bubble" }).closest("li");
    fireEvent.click(within(m2).getByRole("button", { name: /回复/ }));
    expect(screen.getByText("回复 小安：m2")).toBeTruthy();
    type("收到");
    press("Enter");
    expect(api.sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", text: "收到", replyToSeq: 2 });
    await flush();
    expect(screen.queryByText("回复 小安：m2")).toBeNull();
    expect(screen.getByText("收到", { selector: ".bubble" }).querySelector("blockquote").textContent).toBe("小安m2");
  });

  it("@ suggestions list the current members only and insert plain text", async () => {
    await openApp();
    await openChat("周末小组");
    type("@");
    const options = screen.getAllByRole("option").map((o) => o.querySelector("strong").textContent);
    expect(options).toEqual(["所有人", "阿波", "小安"]);
    fireEvent.click(screen.getAllByRole("option")[1]);
    expect(input().value).toBe("@阿波 ");
  });

  it("text over 8000 characters cannot be sent and says why", async () => {
    const { api } = await openApp();
    await openChat("小安");
    type("字".repeat(8001));
    expect(screen.getByRole("button", { name: "发送" }).getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector(".composer-hint").textContent).toContain("消息最多 8000 字");
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    type("😀".repeat(8000));
    expect(screen.getByRole("button", { name: "发送" }).hasAttribute("aria-disabled")).toBe(false);
  });

  it("a message of only invisible characters cannot be sent and says why; bidi overrides are not sent", async () => {
    const { api } = await openApp();
    await openChat("小安");
    type("\u200B\u2060\uFEFF");
    expect(screen.getByRole("button", { name: "发送" }).getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector(".composer-hint").textContent).toContain("消息里没有看得见的文字");
    press("Enter");
    expect(api.sendMessage).not.toHaveBeenCalled();
    type("safe\u202Eelif.exe");
    expect(screen.getByRole("button", { name: "发送" }).hasAttribute("aria-disabled")).toBe(false);
    press("Enter");
    expect(api.sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", text: "safeelif.exe" });
  });

  it("characters that show nothing (Hangul filler, Braille blank) cannot be sent; stray controls are dropped before sending", async () => {
    const { api } = await openApp();
    await openChat("小安");
    type("\u{3164}\u{2800}");
    expect(screen.getByRole("button", { name: "发送" }).getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector(".composer-hint").textContent).toContain("消息里没有看得见的文字");
    type("bell\u{7}ed");
    press("Enter");
    expect(api.sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", text: "belled" });
  });

  it("drafts are kept per conversation in the data layer", async () => {
    const { layer } = await openApp();
    await openChat("小安");
    type("写了一半");
    await openChat("周末小组");
    expect(input().value).toBe("");
    expect(layer.getSnapshot().model.drafts[D1]).toBe("写了一半");
    type("群里的草稿");
    await openChat("小安");
    expect(input().value).toBe("写了一半");
    expect(layer.getSnapshot().model.drafts[G1]).toBe("群里的草稿");
  });
});

describe("being removed while viewing (Review Focus 3)", () => {
  it("the conversation leaves the list, the main pane shows the empty state and a toast says why", async () => {
    const { transport, api } = await openApp();
    await openChat("周末小组");
    fireEvent.click(screen.getByRole("button", { name: "群资料" }));
    expect(document.querySelector(".side-col")).toBeTruthy();
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(rowNames()).toEqual(["小安"]);
    expect(mainText()).toBe("选择一个会话开始聊天");
    expect(document.querySelector(".side-col")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("你已不在该会话中");
    // a repeated gone changes nothing and asks for nothing
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(api.markRead).not.toHaveBeenCalledWith(G1, expect.anything());
    expect(api.listMessages).not.toHaveBeenCalled();
  });

  it("the toast is shown exactly once", async () => {
    const { transport } = await openApp();
    await openChat("周末小组");
    const shown = [];
    const watch = new MutationObserver(() => {
      const now = toastText();
      if (now !== shown[shown.length - 1]) shown.push(now);
    });
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    await push(transport, { type: "gone", id: G1 });
    await flush();
    await elapse(5000); // the toast has cleared
    await push(transport, { type: "gone", id: G1 });
    await push(transport, { type: "message", message: wire(D1, 4, ANN, "别的会话还在动") });
    await elapse(10_000);
    watch.disconnect();
    expect(shown.filter((text) => text === "你已不在该会话中")).toHaveLength(1);
    expect(toastText()).toBeNull();
  });
});

describe("a chat between two, as WeChat (version B, the owner's choice 2026-12-16)", () => {
  const minute = (h, m) => new Date(2026, 10, 16, h, m).toISOString();
  const said = () =>
    syncOf(
      [direct(D1, ANN, { lastSeq: 6, readSeq: 6 }), group(G1, { lastSeq: 40, readSeq: 40 })],
      [
        // (From seq 2: one older message is still to be loaded.)
        wire(D1, 2, ANN, "早", { createdAt: minute(9, 0) }),
        wire(D1, 3, ME_ID, "早呀", { createdAt: minute(9, 2) }),
        wire(D1, 4, ANN, "中午吃什么", { createdAt: minute(11, 40) }),
        wire(D1, 5, ME_ID, "面", { createdAt: minute(11, 41) }),
        wire(D1, 6, ANN, "好", { createdAt: minute(11, 44) }),
        ...range(G1, 11, 40, [ANN, BO]),
      ],
    );
  const li = (text) => screen.getByText(text, { selector: ".bubble" }).closest("li");

  it("has no name and no time over a message; a centred time line before the first one shown and after a pause of five minutes", async () => {
    await openApp({ sync: said });
    await openChat("小安");
    for (const text of ["早", "早呀", "中午吃什么", "面", "好"]) {
      expect(li(text).querySelector(".msg-meta")).toBeNull();
      expect(li(text).querySelector("time")).toBeNull();
    }
    const lines = [...timeline().querySelectorAll("li.msg-time")];
    expect(lines.map((line) => line.textContent)).toEqual(["09:00", "11:40"]);
    expect(lines[0].nextElementSibling).toBe(li("早"));
    expect(lines[1].nextElementSibling).toBe(li("中午吃什么"));
    // (The avatar stays on every row.)
    for (const text of ["早", "早呀", "好"]) expect(li(text).querySelector(".avatar")).not.toBeNull();
  });

  it("keeps the exact time of every message: on hover, in its menu, and for a screen reader with who said it", async () => {
    await openApp({ sync: said });
    await openChat("小安");
    expect(li("面").querySelector(".msg-main").title).toBe("2026年11月16日 星期一 11:41");
    expect(li("早").querySelector(".sr-only").textContent).toBe("小安，2026年11月16日 星期一 09:00");
    expect(li("早呀").querySelector(".sr-only").textContent).toBe("你，2026年11月16日 星期一 09:02");
    fireEvent.contextMenu(li("中午吃什么").querySelector(".bubble"));
    await flush();
    const menu = screen.getByRole("menu", { name: "消息操作" });
    expect(menu.querySelector(".bubble-menu-note").textContent).toBe("2026年11月16日 星期一 11:40");
    // (Not one of its items: the arrow keys never stop on it.)
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]); // (someone else's message ends its menu with 举报: account deletion and reports)
  });

  it("a line belongs to its message: an older page that comes close before the first takes that line to the new first", async () => {
    // (G1: thirty messages a minute apart, 09:11 to 09:40; older ones exist.)
    const older = [wire(G1, 10, ANN, "前一句")];
    await openApp({ api: { listMessages: vi.fn(async () => ({ messages: older, nextBefore: null })) } });
    await openChat("周末小组");
    const lines = () => [...timeline().querySelectorAll("li.msg-time")];
    expect(lines().map((line) => line.textContent)).toEqual(["09:11"]);
    expect(lines()[0].nextElementSibling).toBe(li("m11"));
    fireEvent.scroll(timeline());
    await flush();
    expect(lines().map((line) => line.textContent)).toEqual(["09:10"]);
    expect(lines()[0].nextElementSibling).toBe(li("前一句"));
    expect(li("m11").previousElementSibling).toBe(li("前一句"));
  });
});

describe("the day a chat's times are said in", () => {
  it("moves on at midnight, and when the page is shown again after one went by: yesterday's 23:45 is 昨天 23:45, never a stale today", async () => {
    let clock = new Date(2026, 10, 16, 23, 50).getTime();
    const sync = () =>
      syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 40, readSeq: 40 })], [
        wire(D1, 1, ANN, "晚安", { createdAt: new Date(2026, 10, 16, 23, 45).toISOString() }),
        ...range(G1, 11, 40, [ANN, BO]),
      ]);
    const transport = fakeTransport({ sync, social: emptySocial });
    const layer = createDataLayer({ transport, api: chatApi(), timers: fakeTimers(), now: () => clock, random: () => 0.5, uuid: () => "tx-1" });
    render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
    await flush();
    await openChat("小安");
    const line = () => timeline().querySelector("li.msg-time").textContent;
    expect(line()).toBe("23:45");
    // Midnight comes while the page is open: its one timer reads the day again.
    clock = new Date(2026, 10, 17, 0, 1).getTime();
    await act(async () => vi.advanceTimersByTime(11 * 60_000));
    expect(line()).toBe("昨天 23:45");
    // A day later, the page shown again (its timer slept with the machine): read again at once.
    clock = new Date(2026, 10, 18, 9, 0).getTime();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(line()).toBe("星期一 23:45");
  });
});
