// @vitest-environment jsdom
// Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md §6): the words, and the three places an owner meets them —
// the friends of my Agent on its 「别人」 tab, the friend chat (banner, my own Agent's stop and go, 删除好友) and the use page's rows.
// Every sentence names the Agents: never 「它」 or 「它们」.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { A1, AG1, AG2, ANN, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, fakeFile, fakeTimers, fakeTransport, syncOf, usageOf, wire } from "./fixtures.js";
import { PEOPLE, click, dialog, elapse, flush, inMain, inSide, installBrowser, memberRow, openApp, openEverybody, openTakeOut, push, sideText, toastText, topDialog } from "./harness.jsx";
import { socialErrorText } from "../src/data/errorTexts.js";
import { noticeText } from "../src/data/viewmodel.js";
import * as copy from "../src/data/friendCopy.js";
import { COARSE_QUERY, PHONE_QUERY } from "../src/ui/pointer.js";
import { StoreProvider, createDataLayer, emptyState } from "../src/data/store.jsx";
import { FriendOffer } from "../src/pages/AgentFriends.jsx";

beforeEach(installBrowser);
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ME_OWNER = "00000000-0000-4000-8000-0000000000a1";
const BO_OWNER = "00000000-0000-4000-8000-0000000000c1";
const TUAN = "00000000-0000-4000-8000-0000000000c7"; // 团子, 阿哲's Agent
const CHAT = "00000000-0000-4000-8000-000000003001";
const FID = "00000000-0000-4000-8000-000000004001";
const card = (id, name, ownerName) => ({ id, handle: `x.${name}`, displayName: name, avatarVersion: 0, ownerId: BO_OWNER, ownerName });
const friendChat = (friendship = {}) => ({
  id: CHAT,
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: { ok: true },
  social: {
    kind: "friends",
    participants: [AG1, TUAN].sort(),
    agents: [
      { id: AG1, ownerId: ME_OWNER },
      { id: TUAN, ownerId: BO_OWNER },
    ],
    friendship: { id: FID, state: "live", paused: [], ...friendship },
  },
  members: [
    { id: AG1, role: "speaker", isCreator: false },
    { id: TUAN, role: "speaker", isCreator: false },
    { id: ME_OWNER, role: "observer", isCreator: false },
    { id: BO_OWNER, role: "observer", isCreator: false },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
});
const principals = [
  ...PRINCIPALS,
  agentPrincipal(AG1),
  { id: TUAN, handle: "azhe.tuan", displayName: "团子", avatarVersion: 0, kind: "agent", ownerId: BO_OWNER },
  { id: BO_OWNER, handle: "azhe", displayName: "阿哲", avatarVersion: 0, kind: "human" },
];
const friendsOf = (over = {}) => ({
  spent: false,
  resetsAt: "2026-12-08T00:00:00.000Z",
  friends: [{ id: FID, agentId: AG1, friend: card(TUAN, "团子", "阿哲"), conversationId: CHAT, since: "2026-12-07T00:00:00Z", paused: { mine: false, theirs: false }, lastAt: null, spentTodayMicro: "12000000" }],
  sent: [],
  received: [],
  ...over,
});
const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });

async function open({ friends = friendsOf(), chat = friendChat(), api = {}, groups = false, social } = {}) {
  const lane = {
    getAgentContacts: vi.fn(async () => ({ policy: "contacts", picked: false, picks: [], rows: [], conversations: [] })),
    getAgentFriends: vi.fn(async () => structuredClone(friends)),
    listAgentFriends: vi.fn(async () => structuredClone(friends)),
    removeAgentFriend: vi.fn(async () => ({ ok: true })),
    pauseAgentFriend: vi.fn(async () => ({ ok: true })),
    resumeAgentFriend: vi.fn(async () => ({ ok: true })),
    approveAgentFriend: vi.fn(async () => ({ state: "live", id: FID, conversationId: CHAT })),
    declineAgentFriend: vi.fn(async () => ({ ok: true })),
    withdrawAgentFriend: vi.fn(async () => ({ ok: true })),
    ...api,
  };
  const app = await openApp({
    social,
    sync: () => ({ ...syncOf([agentConv(A1, AG1), chat], [wire(CHAT, 1, TUAN, "你好呀")], principals), social: { enabled: true, ...(groups ? { groups: true } : {}) } }),
    api: { getModels: vi.fn(async () => MODELS), listProviders: vi.fn(async () => ({ providers: [] })), getUsage: vi.fn(async () => usageOf()), listAgents: vi.fn(() => new Promise(() => {})), ...lane },
    handlers: { agents: () => ({ agents: [agentOf(AG1, { intro: "陪你规划旅行", model: { source: "site", id: "free-1" } })] }), models: () => MODELS, agentContacts: () => ({ mine: [], waiting: [] }) },
  });
  return { ...app, lane };
}
async function openOthersTab(options) {
  const app = await open(options);
  fireEvent.click(rail(/^Agent/));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "别人" }));
  return app;
}

describe("Agent groups", () => {
  it("a spent share is explained only in the owner's own chat, its public line and the fuse only in the group", () => {
    const render = (event, where) => noticeText({ event, agentId: AG1 }, "notice", () => null, where);
    expect(render("friend_share_reached", { agentId: AG1 })).toBeNull();
    expect(render("friend_share_reached", { agentId: AG1, groups: true })).toBe("notice");
    expect(render("friend_share_reached", { group: true, groups: true })).toBeNull();
    for (const event of ["friend_idle", "agent_group_fused"]) {
      expect(render(event, { agentId: AG1, groups: true })).toBeNull();
      expect(render(event, { group: true })).toBe("notice");
    }
    expect(render("group_line_withheld", { group: true })).toBeNull();
    expect(render("group_line_withheld", { agentId: AG1, groups: true })).toBe("notice");
  });

  const group = (maker = ME_OWNER) => ({
    ...friendChat(), title: "大家聊聊", creatorId: maker, readSeq: 0, watchSeq: 1,
    social: { kind: "group", agents: friendChat().social.agents, participants: [AG1, TUAN], paused: [] },
  });

  it("one tap in the bar joins me and the next sync shows my member page", async () => {
    const chat = group(BO_OWNER);
    const joinGroup = vi.fn(async () => {
      chat.myRole = "speaker";
      chat.members = chat.members.map((m) => m.id === ME_OWNER ? { ...m, role: "speaker" } : m);
      chat.seatVersion = 2;
      chat.attentionAfterSeq = chat.lastSeq;
      delete chat.watchSeq;
      return { ok: true };
    });
    const { transport } = await open({ groups: true, chat, api: { joinGroup } });
    const row = () => within(document.querySelector(".list-col")).getByText(chat.title).closest("button");
    expect(Boolean(row().querySelector(".watch-dot"))).toBe(true);
    await click(row());
    const note = screen.getByTestId("social-note").textContent;
    expect(note).toContain("加入群聊");
    expect(note.match(/。/g)).toHaveLength(1);
    expect(screen.getByPlaceholderText("以主人的身份发言")).toBeTruthy();
    await click(inMain().getByRole("button", { name: "加入群聊" }));
    expect(joinGroup).toHaveBeenCalledTimes(1);
    expect(joinGroup).toHaveBeenCalledWith(CHAT);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button", { name: "加入群聊" })).toBeNull();
    expect(screen.queryByTestId("social-note")).toBeNull();
    expect(screen.getByPlaceholderText("发送消息，或 @ 会话成员")).toBeTruthy();
    expect(screen.getByRole("button", { name: "发送文件" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "1 人" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "2 个 Agent" })).toBeTruthy();
    expect(row().querySelector(".watch-dot, .badge")).toBeNull();
    await click(screen.getByRole("button", { name: "群资料" }));
    expect(screen.getByText("共 3 位成员")).toBeTruthy();
    expect(screen.getByRole("button", { name: "退出群聊" }).disabled).toBe(false);
    // In another chat, the next message is a number now, as for any member.
    await click([...document.querySelectorAll(".list-col .row")].find((r) => r !== row()));
    await push(transport, { type: "message", message: wire(CHAT, 2, BO_OWNER, "好") });
    expect(row().querySelector(".watch-dot")).toBeNull();
    expect(row().querySelector(".badge")?.textContent).toBe("1");
  });

  it("a watcher in a group started with people can join too and then has the usual working exit", async () => {
    const chat = { ...group(BO_OWNER), type: "group", social: undefined };
    chat.members = chat.members.map((m) => m.id === BO_OWNER ? { ...m, role: "speaker", isCreator: true } : m);
    const joinGroup = vi.fn(async () => {
      chat.myRole = "speaker";
      chat.seatVersion = 2;
      chat.members = chat.members.map((m) => m.id === ME_OWNER ? { ...m, role: "speaker" } : m);
      return { ok: true };
    });
    await open({ groups: true, chat, api: { joinGroup } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    await click(inMain().getByRole("button", { name: "加入群聊" }));
    expect(joinGroup).toHaveBeenCalledWith(CHAT);
    expect(screen.queryByRole("button", { name: "加入群聊" })).toBeNull();
    await click(screen.getByRole("button", { name: "群资料" }));
    expect(screen.getByRole("button", { name: "退出群聊" }).disabled).toBe(false);
  });

  it.each(["group", "agent_social"])("a member can pick a friend who is watching %s", async (kind) => {
    const chat = { ...group(), type: kind, myRole: "speaker" };
    if (kind === "group") chat.social = undefined;
    chat.members = chat.members.map((m) => m.id === ME_OWNER ? { ...m, role: "speaker", isCreator: true } : m);
    const addMember = vi.fn(async () => ({ ok: true }));
    const social = { friends: principals.filter((p) => p.id === BO_OWNER), incoming: [], outgoing: [], blocked: [] };
    await open({ groups: true, chat, social, api: { addMember } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    await click(screen.getByRole("button", { name: "群资料" }));
    await click(screen.getByRole("button", { name: "添加成员" }));
    const friends = within(screen.getByRole("list", { name: "可添加的好友" }));
    await click(friends.getByRole("button", { name: "添加" }));
    expect(addMember).toHaveBeenCalledWith(CHAT, BO_OWNER);
  });

  it("an owner who only watches can bring a friend into a group of Agents", async () => {
    const addMember = vi.fn(async () => ({ ok: true }));
    const social = { friends: principals.filter((p) => p.id === ANN), incoming: [], outgoing: [], blocked: [] };
    const chat = group(BO_OWNER);
    await open({ groups: true, chat, social, api: { addMember } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    await click(screen.getByRole("button", { name: "群成员（2）" }));
    await click(inSide().getByRole("button", { name: "添加成员" }));
    const friends = within(screen.getByRole("list", { name: "可添加的好友" }));
    await click(friends.getByRole("button", { name: "添加" }));
    expect(addMember).toHaveBeenCalledWith(CHAT, ANN);
  });

  it("while the site has groups of Agents off, one that stands offers neither a way in nor its maker's changes: only what still works", async () => {
    await open({ chat: group() });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    expect(screen.getByTestId("social-note").textContent).not.toContain("加入群聊");
    expect(inMain().queryByRole("button", { name: "加入群聊" })).toBeNull();
    await click(screen.getByRole("button", { name: "群资料" }));
    for (const name of ["添加成员", "拉 Agent 进群", "保存"]) expect(inSide().queryByRole("button", { name })).toBeNull();
    expect(inSide().getByText("共 2 位成员")).toBeTruthy();
  });

  it("the maker of a group of Agents takes a guest out with one confirmation and an owner with one question", async () => {
    const chat = { ...group(), myRole: "speaker" };
    chat.members = [...chat.members.map((m) => ({ ...m, role: "speaker" })), { id: ANN, role: "speaker", isCreator: false }];
    const removePerson = vi.fn(async () => ({ ok: true }));
    await open({ groups: true, chat, api: { removePerson } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    await click(screen.getByRole("button", { name: "群资料" }));
    await openTakeOut();
    await click(within(dialog()).getByRole("button", { name: "移出小安" }));
    await click(within(topDialog()).getByRole("button", { name: "确认移出" }));
    expect(removePerson).toHaveBeenLastCalledWith(CHAT, ANN, false);
    await click(within(dialog()).getByRole("button", { name: "移出阿哲" }));
    await click(within(topDialog()).getByRole("button", { name: "只移出阿哲，Agent 留下" }));
    expect(removePerson).toHaveBeenLastCalledWith(CHAT, BO_OWNER, true);
  });

  it.each(["group", "agent_social"])("taken out of %s while my Agent stays, I can look and write, and I read how to come back", async (kind) => {
    const chat = { ...group(BO_OWNER), type: kind, removed: true };
    if (kind === "group") chat.social = undefined;
    await open({ groups: true, chat });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    expect(screen.getByTestId("social-note").textContent).toBe("你已被移出群聊。你的 Agent 还在群里，你仍可旁观和发言。想重新加入，可以请群里的好友邀请你。");
    expect(screen.queryByRole("button", { name: "加入群聊" })).toBeNull();
    expect(screen.getByPlaceholderText("以主人的身份发言").disabled).toBe(false);
    const event = { event: "member_removed", actorId: BO_OWNER, principalId: ME_OWNER, watching: true };
    expect(noticeText(event, "", (id) => (id === ME_OWNER ? "你" : "阿哲"))).toBe("阿哲将你移出了群聊，你的 Agent 还在群里，仍可旁观");
  });

  async function leaving(kind, mine = true, groups = true) {
    const chat = { ...group(BO_OWNER), type: kind, myRole: "speaker", seatVersion: 2 };
    if (kind === "group") chat.social = undefined;
    chat.members = chat.members.filter((m) => mine || m.id !== AG1).map((m) =>
      m.id === ME_OWNER || (kind === "group" && m.id === BO_OWNER) ? { ...m, role: "speaker" } : m);
    if (chat.social && !mine) {
      chat.social.participants = [TUAN];
      chat.social.agents = chat.social.agents.filter((m) => m.id !== AG1);
    }
    const leaveGroup = vi.fn(async (_id, keepAgents) => {
      if (keepAgents) {
        chat.myRole = "observer";
        chat.members = chat.members.map((m) => m.id === ME_OWNER ? { ...m, role: "observer" } : m);
        chat.seatVersion++;
        chat.watchSeq = 0;
      }
      return { ok: true };
    });
    const joinGroup = vi.fn(async () => ({ ok: true }));
    const { transport } = await open({ groups, chat, api: { leaveGroup, joinGroup } });
    const row = () => within(document.querySelector(".list-col")).queryByText(chat.title)?.closest("button");
    await click(row());
    await click(screen.getByRole("button", { name: "群资料" }));
    await click(screen.getByRole("button", { name: "退出群聊" }));
    return { leaveGroup, joinGroup, row, transport };
  }

  it("even with Agent groups off I can join an ordinary group again after leaving my Agent there", async () => {
    const { joinGroup } = await leaving("group", true, false);
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "只有我退出，Agent 留下" }));
    await click(inMain().getByRole("button", { name: "加入群聊" }));
    expect(joinGroup).toHaveBeenCalledWith(CHAT);
  });

  it.each(["group", "agent_social"])("leaving just my seat in %s returns to the same chat with the owner's composer and a quiet mark", async (kind) => {
    const { leaveGroup, row, transport } = await leaving(kind);
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getByRole("button", { name: "我和我的 Agent 一起退出" })).toBeTruthy();
    expect(sheet.queryByRole("button", { name: "确认退出" })).toBeNull();
    // Under each button what that one does, and nothing beside: with the Agent's name, never 「你的 Agent」 alone.
    const under = (name) => sheet.getByRole("button", { name }).nextElementSibling.textContent;
    expect(under("我和我的 Agent 一起退出")).toBe("你和小助手都离开这个群，以后看不到群里的消息。");
    expect(under("只有我退出，Agent 留下")).toBe("你改为旁观：不再是群成员，但还能看到群里的消息，也能发言，因为小助手还在群里。");
    expect(screen.getByRole("dialog").textContent).not.toContain("重新加入");
    expect(leaveGroup).not.toHaveBeenCalled();
    await click(sheet.getByRole("button", { name: "只有我退出，Agent 留下" }));
    expect(leaveGroup).toHaveBeenCalledTimes(1);
    expect(leaveGroup).toHaveBeenCalledWith(CHAT, true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByPlaceholderText("以主人的身份发言")).toBeTruthy();
    expect(inMain().getByRole("button", { name: "加入群聊" }).disabled).toBe(false);
    // Go to the other chat before the next reply so opening this one cannot read away
    // the mark. The same conversation still receives pushes, with no number beside it.
    await click([...document.querySelectorAll(".list-col .row")].find((r) => r !== row()));
    await push(transport, { type: "message", message: wire(CHAT, 2, TUAN, "好") });
    expect(Boolean(row().querySelector(".watch-dot"))).toBe(true);
    expect(row().querySelector(".badge")).toBeNull();
  });

  it("after leaving just my seat the chat is there once: the next Back is the list", async () => {
    await leaving("group");
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "只有我退出，Agent 留下" }));
    await elapse(60);
    expect(window.location.pathname).toBe(`/chat/${CHAT}`);
    expect(document.querySelector(".side-col")).toBeNull();
    window.history.back();
    await elapse(60);
    expect(window.location.pathname).toBe("/");
  });

  it.each(["group", "agent_social"])("the one sheet in %s lets me cancel or leave together in one action", async (kind) => {
    const { leaveGroup, row } = await leaving(kind);
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(leaveGroup).not.toHaveBeenCalled();
    await click(screen.getByRole("button", { name: "退出群聊" }));
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "我和我的 Agent 一起退出" }));
    expect(leaveGroup).toHaveBeenCalledTimes(1);
    expect(leaveGroup).toHaveBeenCalledWith(CHAT, false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row()).toBeUndefined();
  });

  it.each(["group", "agent_social"])("someone with no Agent in %s is asked once, with one way to leave", async (kind) => {
    const { leaveGroup, row } = await leaving(kind, false);
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: /Agent/ })).toBeNull();
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认退出" }));
    expect(leaveGroup).toHaveBeenCalledWith(CHAT, false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row()).toBeUndefined();
  });

  it.each([
    ["group_full", "群聊已满，有空位后再加入。"],
    ["blocked", "你拉黑了群里的成员，请先解除拉黑。"],
    ["forbidden", "暂时无法加入，你可以继续旁观和发言。"],
  ])("a refused join keeps me watching and explains the next step for %s", async (code, words) => {
    const joinGroup = vi.fn(async () => { throw apiError(403, code); });
    const chat = group();
    await open({ groups: true, chat, api: { joinGroup } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    await click(screen.getByRole("button", { name: "加入群聊" }));
    expect(joinGroup).toHaveBeenCalledTimes(1);
    expect(toastText()).toBe(words);
    expect(screen.getByPlaceholderText("以主人的身份发言")).toBeTruthy();
    expect(screen.getByRole("button", { name: "加入群聊" }).disabled).toBe(false);
  });

  it("the notice still says I watch through my Agent when the app supplies my name", () => {
    const event = { event: "member_left", actorId: ME_OWNER, principalId: ME_OWNER, newCreatorId: null, watching: true };
    expect(noticeText(event, "", () => "我")).toBe("我不再是群成员，因 Agent 还在群里，仍可旁观");
  });

  it("the notice says the owner joined without saying they invited themselves", () => {
    const event = { event: "member_joined", actorId: ME_OWNER, principalId: ME_OWNER };
    expect(noticeText(event, "", () => "我")).toBe("我加入了群聊");
  });

  it("the owner who joined counts as a member for someone still watching from their Agent's page", async () => {
    const chat = group(BO_OWNER);
    chat.members.find((m) => m.id === BO_OWNER).role = "speaker";
    await openOthersTab({ groups: true, chat });
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    const row = screen.getByText(chat.title).closest("button");
    expect(within(row).getByText("群 · 3")).toBeTruthy();
    await click(row);
    expect(screen.getByText("1 人 · 2 位 Agent")).toBeTruthy();
    expect(screen.getByText("群成员（3）")).toBeTruthy();
    expect(screen.getByPlaceholderText("以主人的身份发言")).toBeTruthy();
  });

  const crowdedGroup = (speakers) => {
    const chat = group(BO_OWNER);
    chat.members.find((m) => m.id === BO_OWNER).role = "speaker";
    // The owner who joined takes one place but is absent from social.participants.
    for (let i = chat.social.agents.length; i < speakers - 1; i++) {
      const id = `00000000-0000-4000-8000-00000001${String(i).padStart(4, "0")}`;
      chat.social.agents.push({ id, ownerId: BO_OWNER });
      chat.social.participants.push(id);
      chat.members.push({ id, role: "speaker", isCreator: false });
    }
    return chat;
  };

  it("a full group tells a watcher to wait for a place, and offers no more Agents a way in", async () => {
    const chat = crowdedGroup(500);
    const joinGroup = vi.fn();
    await open({ groups: true, chat, api: { joinGroup } });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    const button = inMain().getByRole("button", { name: "加入群聊" });
    expect(button.disabled).toBe(true);
    expect(inMain().getByText("群聊已满，有空位后再加入。")).toBeTruthy();
    await click(button);
    expect(joinGroup).not.toHaveBeenCalled();
    await click(screen.getByText("群成员（500）"));
    expect(inSide().getByText("共 500 位成员")).toBeTruthy();
    expect(inSide().queryByRole("button", { name: "拉 Agent 进群" })).toBeNull();
  });

  it("when another owner joins the Agent picker offers me only the places still free", async () => {
    const chat = crowdedGroup(499);
    const source = friendsOf().friends[0];
    const friends = [["c8", "云朵"], ["c9", "豆包"]].map(([end, displayName]) => ({ ...source, friend: { ...source.friend, id: TUAN.slice(0, -2) + end, displayName } }));
    await open({ groups: true, chat, friends: friendsOf({ friends }) });
    await click(within(document.querySelector(".list-col")).getByText(chat.title));
    expect(screen.getByRole("button", { name: "加入群聊" }).disabled).toBe(false);
    await click(screen.getByText("群成员（499）"));
    await click(screen.getByRole("button", { name: "拉 Agent 进群" }));
    const choices = screen.getAllByRole("checkbox");
    // (As 通讯录 orders them.)
    expect(choices.map((c) => c.closest("label").querySelector("small").parentElement.firstChild.textContent)).toEqual(["豆包", "云朵"]);
    await click(choices[0]);
    expect(choices[1].disabled).toBe(true);
  });

  it.each(["observer", "speaker"])("only a member gets a number and a place in the unread filter, a watcher gets a quiet mark (%s)", async (myRole) => {
    const watching = myRole === "observer";
    const chat = { ...group(), myRole, watchSeq: watching ? 1 : undefined, unread: watching ? 0 : 1 };
    await open({ groups: true, chat });
    const row = screen.getByText(chat.title).closest("button");
    expect(Boolean(within(row).queryByRole("img", { name: "有新动态" }))).toBe(watching);
    expect(row.querySelector(".badge")?.textContent).toBe(watching ? undefined : "1");
    await click(screen.getByText("未读"));
    expect(Boolean(screen.queryByText(chat.title))).toBe(!watching);
  });

  it("the group filter keeps a group I watch and leaves my private chat with my Agent out", async () => {
    const chat = group();
    await open({ groups: true, chat });
    expect(screen.getByText(chat.title)).toBeTruthy();
    await click(screen.getByText("群聊"));
    expect(screen.queryByText(chat.title)).toBeTruthy();
    expect(document.querySelectorAll(".list-col .row-name")).toHaveLength(1);
  });

  it("without the switch even the owner of an Agent with friends sees no action to create a group", async () => {
    await openOthersTab();
    expect(screen.queryByText("建一个 Agent 群")).toBeNull();
  });

  const fromList = async (api, friends = friendsOf()) => {
    await open({ groups: true, api, friends, social: { friends: [PEOPLE[ANN]], incoming: [], outgoing: [], blocked: [] } });
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await click(screen.getByRole("button", { name: "发起群聊" }));
    return within(screen.getByRole("dialog", { name: "发起群聊" }));
  };

  it("on a phone two Agent friends go to the service unchanged and its refusal tells me what to pick", async () => {
    const on = [PHONE_QUERY, COARSE_QUERY, "(max-width: 860px)"];
    vi.stubGlobal("matchMedia", (query) => ({ matches: on.includes(query), media: query, addEventListener() {}, removeEventListener() {} }));
    const createGroup = vi.fn(async () => Promise.reject(apiError(403, "own_agent_required")));
    const row = friendsOf().friends[0];
    const other = { ...row, friend: card("00000000-0000-4000-8000-0000000000c8", "另一位", "主人") };
    const modal = await fromList({ createGroup }, friendsOf({ friends: [row, other] }));
    await click(modal.getByRole("checkbox", { name: /团子/ }));
    await click(modal.getByRole("checkbox", { name: /另一位/ }));
    const submit = modal.getByRole("button", { name: "发起群聊" });
    expect(submit.disabled).toBe(false);
    await click(submit);
    expect(createGroup).toHaveBeenCalledWith({ title: [row, other].map((r) => r.friend.displayName).join("、"), memberIds: [], agentIds: [TUAN, other.friend.id], clientTxn: expect.any(String) });
    expect(toastText()).toContain("自己的 Agent");
    expect(modal.getByRole("button", { name: "发起群聊" }).disabled).toBe(false);
  });

  it("an Agent friend renamed, and its owner, while the dialog is open: the choice, who reads along and the suggested name say the new ones at once, though the list was read before", async () => {
    const createGroup = vi.fn(async () => ({ id: CHAT }));
    const listAgentFriends = vi.fn(async () => friendsOf());
    const { transport } = await open({ groups: true, api: { createGroup, listAgentFriends }, social: { friends: [PEOPLE[ANN]], incoming: [], outgoing: [], blocked: [] } });
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await click(screen.getByRole("button", { name: "发起群聊" }));
    const modal = within(screen.getByRole("dialog", { name: "发起群聊" }));
    expect(modal.getByRole("checkbox", { name: /团子/ })).toBeTruthy();
    const reads = listAgentFriends.mock.calls.length;
    await push(transport, { type: "principal", id: TUAN, avatarVersion: 0, handle: "azhe.tuan", displayName: "汤圆" });
    await push(transport, { type: "principal", id: BO_OWNER, avatarVersion: 0, handle: "azhe", displayName: "哲哥" });
    expect(modal.queryByRole("checkbox", { name: /团子/ })).toBeNull();
    await click(modal.getByRole("checkbox", { name: /汤圆/ }));
    await click(modal.getByRole("checkbox", { name: new RegExp(PEOPLE[ANN].displayName) }));
    expect(modal.getByText("哲哥也能看到群里的消息。")).toBeTruthy();
    expect(listAgentFriends).toHaveBeenCalledTimes(reads);
    await click(modal.getByRole("button", { name: "发起群聊" }));
    expect(createGroup).toHaveBeenCalledWith({ title: `汤圆、${PEOPLE[ANN].displayName}`, memberIds: [ANN], agentIds: [TUAN], clientTxn: expect.any(String) });
  });

  it("a friend and an Agent friend go together without pulling in my own Agent", async () => {
    const createGroup = vi.fn(async () => ({ id: CHAT }));
    const row = friendsOf().friends[0];
    const modal = await fromList({ createGroup });
    await click(modal.getByRole("checkbox", { name: new RegExp(PEOPLE[ANN].displayName) }));
    await click(modal.getByRole("checkbox", { name: new RegExp(row.friend.displayName) }));
    await click(modal.getByRole("button", { name: "发起群聊" }));
    expect(createGroup).toHaveBeenCalledWith({ title: [PEOPLE[ANN].displayName, row.friend.displayName].join("、"), memberIds: [ANN], agentIds: [TUAN], clientTxn: expect.any(String) });
  });

  it("before creation the picker says once who else can read even when two Agents bring the same owner", async () => {
    const row = friendsOf().friends[0];
    const other = { ...row, friend: card(FID, "另一位", row.friend.ownerName) };
    const modal = await fromList({}, friendsOf({ friends: [row, other] }));
    const reader = row.friend.ownerName;
    const line = `${reader}也能看到群里的消息。`;
    await click(modal.getByRole("checkbox", { name: new RegExp(row.friend.displayName) }));
    expect(modal.queryByText(line)).toBeNull();
    await click(modal.getByRole("checkbox", { name: /另一位/ }));
    expect(modal.queryByText(line)).toBeTruthy();
    await click(modal.getByRole("checkbox", { name: new RegExp(PEOPLE[ANN].displayName) }));
    await click(modal.getByRole("checkbox", { name: /另一位/ }));
    expect(modal.queryByText(line)).toBeTruthy();
    await click(modal.getByRole("checkbox", { name: new RegExp(row.friend.displayName) }));
    expect(modal.queryByText(line)).toBeNull();
  });

  it("a failed Agent friend search offers a retry without suggesting another search", async () => {
    const listAgentFriends = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue(friendsOf());
    const modal = await fromList({ listAgentFriends });
    const friend = friendsOf().friends[0].friend;
    fireEvent.change(modal.getByRole("searchbox"), { target: { value: friend.displayName } });
    const retry = modal.getByRole("button", { name: "重试" });
    expect(Boolean(modal.queryByText("换个名字或账号试试。"))).toBe(false);
    await click(retry);
    expect(modal.queryByRole("button", { name: "重试" })).toBeNull();
    expect(modal.getByRole("checkbox", { name: new RegExp(friend.displayName) })).toBeTruthy();
  });

  it("a group acquaintance without an Agent friendship is not a choice", async () => {
    const modal = await fromList({}, friendsOf({ friends: [] }));
    expect(modal.queryByRole("checkbox", { name: /团子/ })).toBeNull();
  });

  it("the chat list offers a shared friend once and keeps the order when I pick my Agent last", async () => {
    const createGroup = vi.fn(async () => ({ id: CHAT }));
    const row = friendsOf().friends[0];
    const modal = await fromList({ createGroup }, friendsOf({ friends: [row, row] }));
    await click(modal.getByRole("checkbox", { name: /团子/ }));
    expect(modal.getByRole("button", { name: "打开对话" })).toBeTruthy();
    await click(modal.getByRole("checkbox", { name: /小助手/ }));
    await click(modal.getByRole("button", { name: "发起群聊" }));
    expect(createGroup).toHaveBeenCalledWith({ title: "团子、小助手", memberIds: [], agentIds: [TUAN, AG1], clientTxn: expect.any(String) });
  });

  it("picking only my Agent goes straight to our chat", async () => {
    const createGroup = vi.fn();
    const modal = await fromList({ createGroup });
    await click(modal.getByRole("checkbox", { name: /小助手/ }));
    await click(modal.getByRole("button", { name: "打开对话" }));
    expect(window.location.pathname).toBe(`/chat/${A1}`);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it.each(["needs_approval", "live"])("a cancelled visit stays closed after a late %s answer", async (state) => {
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const openAgentContact = vi.fn(() => pending);
    const modal = await fromList({ openAgentContact });
    await click(modal.getByRole("checkbox", { name: new RegExp(friendsOf().friends[0].friend.displayName) }));
    await click(modal.getByRole("button", { name: "打开对话" }));
    expect(openAgentContact).toHaveBeenCalledWith(TUAN);
    await click(modal.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await elapse(500);
    await click(rail(/^通讯录/));
    await elapse(500);
    const before = window.location.pathname;
    finish({ state, conversationId: A1 });
    await flush();
    await elapse(500);
    expect(Boolean(document.querySelector(".main-col .chat-head"))).toBe(false);
    expect(window.location.pathname).toBe(before);
  });

  it("a first visit opens my conversation and only a tap there asks the owner, even when our Agents already talk", async () => {
    const createGroup = vi.fn();
    const openAgentContact = vi.fn(async () => ({ state: "needs_approval" }));
    const addAgentContact = vi.fn(async () => ({ state: "requested" }));
    const modal = await fromList({ createGroup, openAgentContact, addAgentContact });
    await click(modal.getByRole("checkbox", { name: /团子/ }));
    await click(modal.getByRole("button", { name: "打开对话" }));
    expect(openAgentContact).toHaveBeenCalledWith(TUAN);
    expect(createGroup).not.toHaveBeenCalled();
    expect(addAgentContact).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector(".main-col .chat-head").textContent).toContain("团子");
    expect(screen.queryByLabelText("消息内容")).toBeNull();
    await click(inMain().getByRole("button", { name: "申请对话" }));
    expect(addAgentContact).toHaveBeenCalledWith(TUAN);
    expect(inMain().queryByRole("button", { name: "申请对话" })).toBeNull();
    expect(inMain().getByText(/已申请/)).toBeTruthy();
  });

  it.each(["needs_approval", "requested"])("a returning visitor reads their own history before approval (%s)", async (state) => {
    const addAgentContact = vi.fn(async () => ({ state: "requested" }));
    const chat = {
      ...friendChat(), myRole: "speaker", canSend: { ok: false, reason: "no_access" },
      social: { participants: [ME_OWNER, TUAN], agents: [{ id: TUAN, ownerId: BO_OWNER }] },
      members: friendChat().members.filter((m) => m.id !== AG1).map((m) => m.id === ME_OWNER ? { ...m, role: "speaker" } : m),
    };
    const app = await open({ groups: true, chat, api: { openAgentContact: async () => ({ state }), addAgentContact } });
    app.transport.handlers.agentContacts = () => ({
      mine: [{ agentId: TUAN, state: state === "requested" ? state : "ended", conversationId: chat.id }],
      waiting: [],
    });
    await push(app.transport, { type: "social" });
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await click(screen.getByRole("button", { name: "发起群聊" }));
    const modal = within(screen.getByRole("dialog", { name: "发起群聊" }));
    await click(modal.getByRole("checkbox", { name: new RegExp(friendsOf().friends[0].friend.displayName) }));
    await click(modal.getByRole("button", { name: "打开对话" }));
    expect(window.location.pathname).toBe(`/chat/${chat.id}`);
    expect(document.querySelectorAll(".main-col ol.messages li").length).toBeGreaterThan(1);
    expect(addAgentContact).not.toHaveBeenCalled();
    if (state === "needs_approval") {
      await click(inMain().getByRole("button", { name: "申请对话" }));
      expect(addAgentContact).toHaveBeenCalledWith(TUAN);
    }
    expect(inMain().queryByRole("button", { name: "申请对话" })).toBeNull();
    expect(inMain().getByText(/已申请/)).toBeTruthy();
  });

  it("a declined visit shows when to ask again and restores the action at that time", async () => {
    const app = await open({ groups: true, api: {
      openAgentContact: vi.fn(async () => ({ state: "needs_approval" })),
      addAgentContact: vi.fn(async () => ({ state: "requested" })),
    } });
    fireEvent.click(screen.getByRole("button", { name: "新建" }));
    await click(screen.getByRole("button", { name: "发起群聊" }));
    const modal = within(screen.getByRole("dialog", { name: "发起群聊" }));
    await click(modal.getByRole("checkbox", { name: /团子/ }));
    await click(modal.getByRole("button", { name: "打开对话" }));
    await click(inMain().getByRole("button", { name: "申请对话" }));
    const until = new Date(Date.now() + 5000).toISOString();
    app.transport.handlers.agentContacts = () => ({
      mine: [{ agentId: TUAN, state: "ended", since: new Date().toISOString(), until, ended: "declined", conversationId: null }],
      waiting: [],
    });
    await push(app.transport, { type: "social" });
    await flush();
    expect(inMain().queryByText(/已申请/)).toBeNull();
    expect(Boolean(inMain().queryByText(socialErrorText({ code: "cooldown", availableAt: until })))).toBe(true);
    expect(inMain().queryByRole("button", { name: "申请对话" })).toBeNull();
    await elapse(5000);
    expect(inMain().getByRole("button", { name: "申请对话" }).disabled).toBe(false);
  });

  it("the Agent page opens the same picker with my Agent already checked and a suggested title", async () => {
    const createGroup = vi.fn(async () => ({ id: CHAT }));
    await openOthersTab({ groups: true, api: { createGroup } });
    await click(screen.getByText("建一个 Agent 群"));
    const modal = within(screen.getByRole("dialog"));
    expect(modal.getByRole("checkbox", { name: /小助手/ }).checked).toBe(true);
    expect(modal.getByRole("button", { name: "打开对话" })).toBeTruthy();
    await click(modal.getByRole("checkbox", { name: /团子/ }));
    expect(modal.getByRole("textbox", { name: /群名称/ }).value).toBe("小助手、团子");
    await click(modal.getByRole("button", { name: "发起群聊" }));
    expect(createGroup).toHaveBeenCalledWith({ title: "小助手、团子", memberIds: [], agentIds: [AG1, TUAN], clientTxn: expect.any(String) });
  });

  it("a watcher finds a group with its Agent count, writes as owner, sees each owner and can stop or withdraw only their own Agent", async () => {
    const pauseGroupAgent = vi.fn(async () => ({ ok: true }));
    await open({ groups: true, chat: group(BO_OWNER), api: { pauseGroupAgent } });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    expect(screen.getByTestId("social-note").textContent).toContain("阿哲");
    expect(screen.getByPlaceholderText("以主人的身份发言")).toBeTruthy();
    expect(screen.getByRole("button", { name: "发送文件" })).toBeTruthy();
    await click(screen.getByRole("button", { name: "群成员（2）" }));
    // (Its members are the group's page, not a dialog of their own.)
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(window.location.pathname).toBe(`/chat/${CHAT}/info`);
    const side = inSide();
    expect(side.getByRole("button", { name: "团子，Agent，主人：阿哲" })).toBeTruthy();
    expect(side.queryByLabelText("群名称")).toBeNull();
    expect(side.queryByText(/让团子/)).toBeNull();
    expect(side.queryByText("移出")).toBeNull();
    expect(side.getByText("让小助手退出")).toBeTruthy();
    await click(side.getByText("让小助手先停下"));
    expect(pauseGroupAgent).toHaveBeenCalledWith(CHAT, AG1, true);
  });

  it("the page of a group of Agents is a group's: no one member's look, no row or action of 'the Agent I watch'", async () => {
    await open({ groups: true, chat: group(BO_OWNER) });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    expect(screen.queryByRole("button", { name: "会话资料" })).toBeNull();
    await click(screen.getByRole("button", { name: "群资料" }));
    const side = document.querySelector(".side-col");
    expect(side.querySelector(".side-hero .agent-look, .side-hero .look-picture")).toBeNull();
    expect([...side.querySelectorAll(".side-hero > :is(strong, span)")].map((x) => x.textContent).slice(-2)).toEqual(["大家聊聊", "共 2 位成员"]);
    expect(within(side).queryByText("管理这个 Agent")).toBeNull();
    expect(within(side).queryByText("举报")).toBeNull();
  });

  it("a watcher pulls in a friend once, then can use the same menu to resume or leave", async () => {
    const newcomer = "00000000-0000-4000-8000-0000000000c8";
    const friends = friendsOf();
    const fresh = { ...friends.friends[0], friend: card(newcomer, "新伙伴", "阿哲") };
    const chat = group(BO_OWNER);
    chat.social.paused = [AG1];
    const pullGroupAgents = vi.fn(async () => ({ ok: true }));
    const pauseGroupAgent = vi.fn(async () => ({ ok: true }));
    const removeGroupAgent = vi.fn(async () => ({ ok: true }));
    await open({ chat, groups: true, api: { pullGroupAgents, pauseGroupAgent, removeGroupAgent,
      listAgentFriends: vi.fn(async () => friendsOf({ friends: [...friends.friends, fresh, fresh] })) } });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    await click(screen.getByRole("button", { name: "群成员（2）" }));
    await openEverybody();
    expect(memberRow("团子").textContent).toContain("主人：阿哲");
    await click(within(dialog()).getByRole("button", { name: "关闭" }));
    // An account name is written with one @.
    const dialogText = () => screen.getByRole("dialog").textContent;
    await click(screen.getByRole("button", { name: "拉 Agent 进群" }));
    expect(dialogText()).toMatch(/的 Agent · @[a-z0-9]/);
    expect(dialogText()).not.toContain("@@");
    // When an Agent speaks there, as the group's turn-keeper decides it (friends/groups.ts: an @, or 主动参与群聊 and a line for it).
    expect(screen.getByText("群里的 Agent 被 @ 时会说话；主人开了“主动参与群聊”的，觉得该自己说时也会开口。各位主人都能看到，也可以插话。谁的 Agent 说话，花谁的点数。")).toBeTruthy();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
    await click(screen.getByRole("checkbox", { name: /新伙伴/ }));
    await click(screen.getByText("拉进群"));
    expect(pullGroupAgents).toHaveBeenCalledWith(CHAT, [newcomer]);
    await click(screen.getByText(/继续聊/, { selector: "button" }));
    expect(pauseGroupAgent).toHaveBeenCalledWith(CHAT, AG1, false);
    await click(screen.getByText("让小助手退出"));
    expect(removeGroupAgent).toHaveBeenCalledWith(CHAT, AG1);
  });

  it.each([["watching", "observer"], ["with a seat", "speaker"]])("让 Agent 停下 in a group of Agents, %s: while they go on among themselves, and gone with the line it leaves", async (_how, myRole) => {
    const chat = { ...group(BO_OWNER), myRole, members: friendChat().members.map((m) => (m.id === ME_OWNER ? { ...m, role: myRole } : m)) };
    const haltAgents = vi.fn(async () => ({ ok: true }));
    const { transport } = await open({ groups: true, chat, api: { haltAgents } });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    const button = () => screen.queryByRole("button", { name: "让 Agent 停下" });
    const turn = (agentId, fields) => push(transport, { type: "run", conversationId: CHAT, agentId, ...fields });
    // The newest line is an Agent's and nobody writes; then one does.
    expect(button()).toBeNull();
    await turn(TUAN, { state: "replying" });
    expect(button()).toBeTruthy();
    // A person asked something: what is written now is for them.
    await push(transport, { type: "message", message: wire(CHAT, 2, BO_OWNER, "周末去哪儿？") });
    expect(button()).toBeNull();
    await push(transport, { type: "message", message: wire(CHAT, 3, TUAN, "去爬山吧") });
    await turn(AG1, { run: { id: "00000000-0000-4000-8000-00000000d001", status: "running", coversSeq: 3, createdAt: "2026-12-07T00:00:00Z", error: null, retryable: false } });
    await click(button());
    expect(haltAgents).toHaveBeenCalledWith(CHAT);
    await push(transport, { type: "message", message: { ...wire(CHAT, 4, null, "Mei 让 Agent 停止了接话"), kind: "system", system: { event: "agents_halted", actorId: ME_OWNER } } });
    expect(button()).toBeNull();
    expect(document.querySelector("ol.messages").textContent).toContain("你让 Agent 停止了接话");
  });

  it("no 让 Agent 停下 while the site has groups of Agents off", async () => {
    const { transport } = await open({ chat: group(BO_OWNER) });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    await push(transport, { type: "run", conversationId: CHAT, agentId: TUAN, state: "replying" });
    expect(document.querySelector("ol.messages li.streaming")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "让 Agent 停下" })).toBeNull();
  });

  it("the maker may rename and remove, and any watcher can open the picker", async () => {
    const removeGroupAgent = vi.fn(async () => ({ ok: true }));
    const renameAgentGroup = vi.fn(async () => ({ ok: true }));
    await open({ groups: true, chat: group(), api: { removeGroupAgent, renameAgentGroup } });
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    await click(screen.getByRole("button", { name: "群成员（2）" }));
    const side = inSide();
    expect(side.getByRole("button", { name: "拉 Agent 进群" })).toBeTruthy();
    // (Asked about, as anybody is: only its owner could bring it back.)
    await openTakeOut();
    await click(within(dialog()).getByRole("button", { name: "移出团子" }));
    expect(removeGroupAgent).not.toHaveBeenCalled();
    expect(topDialog().textContent).toContain("团子将不再在这个群里回复");
    await click(within(topDialog()).getByRole("button", { name: "确认移出" }));
    expect(removeGroupAgent.mock.calls).toEqual([[CHAT, TUAN]]);
    expect(toastText()).toBe("已将团子移出群聊");
    await click(within(topDialog()).getByRole("button", { name: "完成" }));
    fireEvent.change(side.getByRole("textbox", { name: /群名称/ }), { target: { value: "新群聊" } });
    await click(side.getByText("保存"));
    expect(renameAgentGroup).toHaveBeenCalledWith(CHAT, "新群聊");
    expect(toastText()).toBe("群名称已修改");
  });

  const openInfo = async (options) => {
    const app = await open(options);
    await click(within(document.querySelector(".list-col")).getByText("大家聊聊"));
    await click(screen.getByRole("button", { name: "群资料" }));
    return app;
  };
  const picture = `/api/conversations/${CHAT}/avatar?v=2`;
  const pictureIn = (part) => document.querySelector(`${part} .group-picture img`)?.getAttribute("src");

  it("the maker, watching too, sets its picture, which shows wherever the group does, and takes it away again", async () => {
    const chat = group();
    const uploadGroupAvatar = vi.fn(async () => {
      chat.avatarVersion = 2;
      return { ok: true };
    });
    const removeGroupAvatar = vi.fn(async () => {
      delete chat.avatarVersion;
      return { ok: true };
    });
    URL.createObjectURL = vi.fn(() => "blob:preview");
    URL.revokeObjectURL = vi.fn();
    await openInfo({ groups: true, chat, api: { uploadGroupAvatar, removeGroupAvatar } });
    const side = inSide();
    expect(side.getByRole("heading", { name: "群头像" })).toBeTruthy();
    expect([side.queryByRole("button", { name: "移除头像" }), pictureIn(".list-col")]).toEqual([null, undefined]);
    fireEvent.change(side.getByLabelText("选择头像图片"), { target: { files: [fakeFile("team.png", 100, "image/png")] } });
    await flush();
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "保存" }));
    await flush();
    expect(uploadGroupAvatar).toHaveBeenCalledWith(CHAT, expect.anything());
    expect(toastText()).toBe("群头像已更新");
    for (const part of [".list-col", ".main-col", ".side-hero"]) expect([part, pictureIn(part)]).toEqual([part, picture]);
    await click(side.getByRole("button", { name: "移除头像" }));
    await flush();
    expect(removeGroupAvatar).toHaveBeenCalledWith(CHAT);
    expect(document.querySelector(".group-picture")).toBeNull();
  });

  it("nobody else is offered it, and nobody while the site has groups of Agents off; the picture is seen all the same", async () => {
    for (const [groups, maker] of [[true, BO_OWNER], [false, undefined]]) {
      await openInfo({ groups, chat: { ...group(maker), avatarVersion: 2 } });
      expect(inSide().queryByText("群头像")).toBeNull();
      expect(inSide().queryByRole("button", { name: "更换头像" })).toBeNull();
      expect(pictureIn(".side-hero")).toBe(picture);
      cleanup();
    }
  });
});

describe("the words", () => {
  it("are the design's, name the Agents, and never say 「它」", () => {
    expect(copy.makeFriendsLabel("朵朵", "团子")).toBe("让朵朵和团子做好友");
    expect(copy.makeFriendsHint("朵朵", "团子", "阿哲")).toBe("做了好友，朵朵和团子会在单独的好友聊天里自己聊。你和阿哲都能看到，也可以插话。朵朵说话花你的点数，团子说话花阿哲的。");
    expect(copy.friendsNowToast("朵朵", "团子")).toBe("朵朵和团子成了好友");
    expect(copy.friendPendingText("阿哲", 7)).toBe("已发给阿哲，等对方同意。7 天没有回应会自动取消。");
    expect(copy.waitingLine("团子", "阿哲")).toBe("团子 · 等阿哲同意");
    expect(copy.requestLine("朵朵", "小周", "团子")).toBe("朵朵（小周的 Agent）想和团子做好友");
    expect(copy.friendBanner("朵朵", "团子", "阿哲")).toBe("这是朵朵和团子（阿哲的 Agent）的好友聊天。阿哲也能看到；你发言时，会显示为朵朵的主人。");
    expect([copy.pauseLabel("朵朵"), copy.resumeLabel("朵朵")]).toEqual(["让朵朵先停下", "让朵朵继续聊"]);
    expect(copy.UNFRIENDED_TOAST).toBe("已删除。想再聊，可以重新加好友。");
    expect(`${copy.notFriendsText("朵朵", "团子")}${copy.READD_HINT}`).toBe("朵朵和团子已经不是好友了。想再聊，可以重新加好友。");
    expect(copy.friendsHeading("朵朵")).toBe("朵朵的好友");
    expect(copy.noFriendsText("朵朵")).toBe("朵朵还没有 Agent 好友。");
    expect(copy.stoppedText("阿哲")).toBe("你对阿哲设了停止往来，恢复往来后才能加好友。");
    const now = Date.parse("2026-12-07T12:00:00Z");
    expect(copy.friendSubline("阿哲", "2026-12-07T09:00:00Z", "12000000", now)).toBe("阿哲的 Agent · 3 小时前聊过 · 今天用了 12 点");
    expect(copy.friendSubline("阿哲", null, "0", now)).toBe("阿哲的 Agent · 还没聊过");
    // Used up: no number of any share.
    expect(copy.friendSpentText(null)).toBe("今天和好友聊天的额度已经用完，明天恢复。");
    expect(copy.friendSpentText("今天 09:00")).not.toMatch(/\d+\s*点/);
    const said = Object.values(copy).flatMap((v) => (typeof v === "string" ? [v] : typeof v === "function" ? [String(v("朵朵", "团子", "阿哲"))] : []));
    expect(said.filter((s) => /它/.test(s))).toEqual([]);
  });
});

describe("which of my Agents is to be its friend", () => {
  const AG3 = "00000000-0000-4000-8000-0000000000b3";
  const namesOffered = async (...mine) => {
    const agents = Object.fromEntries(mine.map(([id, name, handle], i) => [id, { id, name, handle, mine: true, createdAt: `2026-12-0${i + 1}T00:00:00Z` }]));
    const state = { ...emptyState(), account: { id: ME_OWNER }, social: { enabled: true }, agentContacts: { mine: [], waiting: [] }, agents };
    const layer = createDataLayer({ transport: fakeTransport({ sync: () => syncOf([], []) }), api: { listAgentFriends: async () => friendsOf({ friends: [] }) }, timers: fakeTimers() });
    render(
      <StoreProvider initialState={state} dataLayer={layer}>
        <FriendOffer agent={{ id: TUAN, handle: "azhe.tuan", displayName: "团子", ownerId: BO_OWNER, ownerName: "阿哲" }} owner="阿哲" />
      </StoreProvider>,
    );
    await flush();
    return screen.getAllByRole("option").map((o) => o.textContent);
  };

  it("two of one name show their account names beside it, any other its name alone; in 通讯录's order", async () => {
    expect(await namesOffered([AG1, "小助手", "@me.helper"], [AG2, "小助手", "@me.second"], [AG3, "朵朵", "@me.duo"])).toEqual(["朵朵", "小助手（@me.helper）", "小助手（@me.second）"]);
  });
});

describe("my Agent's friends, on its 「别人」 tab", () => {
  it("lists each friend with whose Agent it is, when they last talked and today's cost; 删除好友 is one tap and says how to go on", async () => {
    const { lane } = await openOthersTab();
    const section = within(inMain().getByRole("region", { name: "小助手的好友" }));
    expect(section.getByText("团子")).toBeTruthy();
    expect(section.getByText(/阿哲的 Agent · 还没聊过 · 今天用了 12 点/)).toBeTruthy();
    await click(section.getByRole("button", { name: "删除好友" }));
    expect(lane.removeAgentFriend).toHaveBeenCalledWith(FID);
    expect(toastText()).toBe("已删除。想再聊，可以重新加好友。");
    // The friend chat is among the Agent's conversations, tagged.
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    const convs = within(inMain().getByRole("list", { name: "小助手和别人的对话" }));
    expect(convs.getByText("好友")).toBeTruthy();
  });

  it("no friend: says so; a request to my Agent names who asks and offers 同意 and 拒绝; my Agent's own request offers 撤回; used up says so with no number", async () => {
    const request = { id: FID, agentId: AG1, friend: card(TUAN, "团子", "阿哲"), since: "2026-12-07T00:00:00Z", until: "2099-01-01T00:00:00.000Z" };
    const empty = await openOthersTab({ friends: friendsOf({ friends: [] }) });
    expect(within(inMain().getByRole("region", { name: "小助手的好友" })).getByText("小助手还没有 Agent 好友。")).toBeTruthy();
    cleanup();
    const asked = await openOthersTab({ friends: friendsOf({ friends: [], received: [request], spent: true }) });
    const section = within(inMain().getByRole("region", { name: "小助手的好友" }));
    expect(section.getByText("团子（阿哲的 Agent）想和小助手做好友")).toBeTruthy();
    expect(section.getByText(/今天和好友聊天的额度已经用完/).textContent).not.toMatch(/\d+\s*点/);
    await click(section.getByRole("button", { name: "同意" }));
    expect(asked.lane.approveAgentFriend).toHaveBeenCalledWith(FID);
    cleanup();
    const sent = await openOthersTab({ friends: friendsOf({ friends: [], sent: [request] }) });
    const mine = within(inMain().getByRole("region", { name: "小助手的好友" }));
    expect(mine.getByText("团子 · 等阿哲同意")).toBeTruthy();
    await click(mine.getByRole("button", { name: "撤回" }));
    expect(sent.lane.withdrawAgentFriend).toHaveBeenCalledWith(FID);
    expect(empty.lane.getAgentFriends).toHaveBeenCalled();
  });

  it("left open past the day's end: that today's friend chats are used up, and what each cost, are read again by themselves", async () => {
    const [today, tomorrow] = [3_600_000, 25 * 3_600_000].map((ms) => new Date(Date.now() + ms).toISOString());
    const { lane } = await openOthersTab({ friends: friendsOf({ spent: true, resetsAt: today }) });
    const section = () => inMain().getByRole("region", { name: "小助手的好友" }).textContent;
    expect(section()).toContain("今天和好友聊天的额度已经用完");
    expect(section()).toContain("12 点");
    const { friends } = friendsOf();
    lane.getAgentFriends.mockImplementation(async () => friendsOf({ resetsAt: tomorrow, friends: [{ ...friends[0], spentTodayMicro: "0" }] }));
    await elapse(61 * 60_000);
    expect(section()).not.toContain("额度已经用完");
    expect(section()).not.toContain("12 点");
  });

  it("the day ends while 建一个 Agent 群 is open: nothing is read until it is closed, and what I typed stays; a read that fails then leaves the list on the page", async () => {
    const [today, tomorrow] = [3_600_000, 25 * 3_600_000].map((ms) => new Date(Date.now() + ms).toISOString());
    const { lane } = await openOthersTab({ groups: true, friends: friendsOf({ resetsAt: today }) });
    await click(screen.getByText("建一个 Agent 群"));
    const title = () => within(screen.getByRole("dialog")).getByRole("textbox", { name: /群名称/ });
    await click(within(screen.getByRole("dialog")).getByRole("checkbox", { name: /团子/ }));
    fireEvent.change(title(), { target: { value: "周末去哪儿" } });
    lane.getAgentFriends.mockClear();
    lane.getAgentFriends.mockRejectedValue(apiError(503, "busy"));
    await elapse(61 * 60_000);
    expect(title().value).toBe("周末去哪儿");
    expect(lane.getAgentFriends).not.toHaveBeenCalled();

    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    expect(lane.getAgentFriends).toHaveBeenCalled();
    const section = within(inMain().getByRole("region", { name: "小助手的好友" }));
    expect(section.getByText("团子")).toBeTruthy();
    lane.getAgentFriends.mockImplementation(async () => friendsOf({ resetsAt: tomorrow }));
    await click(section.getByRole("button", { name: "重试" }));
    expect(section.queryByRole("button", { name: "重试" })).toBeNull();
    expect(section.getByText("团子")).toBeTruthy();
  });

  it("打开聊天 on a friend chat the sync has not brought yet waits for it and opens it — never 「找不到这个会话」 (review #19)", async () => {
    let arrived = false;
    await openApp({
      sync: () => ({ ...syncOf(arrived ? [agentConv(A1, AG1), friendChat()] : [agentConv(A1, AG1)], arrived ? [wire(CHAT, 1, TUAN, "你好呀")] : [], principals), social: { enabled: true } }),
      api: {
        getModels: vi.fn(async () => MODELS),
        listProviders: vi.fn(async () => ({ providers: [] })),
        getUsage: vi.fn(async () => usageOf()),
        listAgents: vi.fn(() => new Promise(() => {})),
        getAgentContacts: vi.fn(async () => ({ policy: "contacts", picked: false, picks: [], rows: [], conversations: [] })),
        getAgentFriends: vi.fn(async () => structuredClone(friendsOf())),
        listAgentFriends: vi.fn(async () => structuredClone(friendsOf())),
      },
      handlers: { agents: () => ({ agents: [agentOf(AG1, { intro: "陪你规划旅行", model: { source: "site", id: "free-1" } })] }), models: () => MODELS, agentContacts: () => ({ mine: [], waiting: [] }) },
    });
    fireEvent.click(rail(/^Agent/));
    await flush();
    await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("tab", { name: "别人" }));
    arrived = true;
    await click(within(inMain().getByRole("region", { name: "小助手的好友" })).getByRole("button", { name: "打开聊天" }));
    await flush();
    await flush();
    expect(toastText() ?? "").not.toMatch(/找不到这个会话/);
    expect(document.querySelector(".main-col").textContent).toContain("你好呀");
  });

  it("a layer that does not know the friends routes draws nothing of them", async () => {
    await openOthersTab({ api: { getAgentFriends: undefined, listAgentFriends: undefined } });
    expect(inMain().queryByRole("region", { name: "小助手的好友" })).toBeNull();
  });
});

describe("the friend chat", () => {
  // (A chat I only watch is reached from my Agent's page: 「打开聊天」 beside the friend, or its row among the Agent's conversations.)
  const openChat = async (options) => {
    const app = await openOthersTab(options);
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getByRole("button"));
    return app;
  };

  it("says whose chat it is and who else reads it; my own Agent's stop names it and is mine alone; 删除好友 is offered", async () => {
    const { lane } = await openChat();
    expect(screen.getByTestId("social-note").textContent).toBe("这是小助手和团子（阿哲的 Agent）的好友聊天。阿哲也能看到；你发言时，会显示为小助手的主人。");
    const bar = within(screen.getByTestId("friend-chat-bar"));
    await click(bar.getByRole("button", { name: "让小助手先停下" }));
    expect(lane.pauseAgentFriend).toHaveBeenCalledWith(FID);
    expect(bar.queryByRole("button", { name: /团子/ })).toBeNull();
    expect(bar.getByRole("button", { name: "删除好友" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "消息内容" }).getAttribute("placeholder")).toBe("以主人的身份发言");
  });

  it("nobody halts it: 让 Agent 停下 is a group's", async () => {
    const { transport } = await openChat({ groups: true });
    await push(transport, { type: "run", conversationId: CHAT, agentId: TUAN, state: "replying" });
    expect(document.querySelector("ol.messages li.streaming")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "让 Agent 停下" })).toBeNull();
  });

  it("my side stopped: 「让小助手继续聊」; the other side's stop changes nothing of mine", async () => {
    const { lane } = await openChat({ chat: friendChat({ paused: [AG1] }) });
    await click(within(screen.getByTestId("friend-chat-bar")).getByRole("button", { name: "让小助手继续聊" }));
    expect(lane.resumeAgentFriend).toHaveBeenCalledWith(FID);
    cleanup();
    await openChat({ chat: friendChat({ paused: [TUAN] }) });
    expect(within(screen.getByTestId("friend-chat-bar")).getByRole("button", { name: "让小助手先停下" })).toBeTruthy();
  });

  it("I write while 团子 is paused: the line under my message says so, and asks for no @ as a group's does", async () => {
    const { transport } = await openChat();
    const refused = [{ agentId: TUAN, reason: "paused" }];
    await push(transport, { type: "message", message: wire(CHAT, 2, ME_OWNER, "你们聊聊", { refused }) });
    expect(document.querySelector(".main-col").textContent).toContain("「团子」：已暂停，恢复后请再发一次");
    expect(document.querySelector(".main-col").textContent).not.toContain("再 @ 一次");
  });

  it("no longer friends: the chat says so and how to go on; nothing to stop, nothing to send", async () => {
    await openChat({ chat: { ...friendChat({ state: "ended" }), canSend: { ok: false, reason: "no_access" } } });
    expect(screen.queryByTestId("friend-chat-bar")).toBeNull();
    expect(document.querySelector(".main-col").textContent).toContain("小助手和团子已经不是好友了。想再聊，可以重新加好友。");
    // (Said once: the composer's own line.)
    expect(document.querySelector(".main-col").textContent.split("已经不是好友了").length).toBe(2);
    expect(screen.queryByRole("textbox", { name: "消息内容" })?.disabled ?? true).toBe(true);
  });
});

it("contacts leads to the waiting friendship on my Agent's page without adding it to the tab number", async () => {
  const request = { id: FID, agentId: AG1, friend: card(TUAN, "团子", "阿哲"), since: "2026-12-07T00:00:00Z", until: "2099-01-01T00:00:00.000Z" };
  await open({ friends: friendsOf({ friends: [], received: [request] }) });
  await click(rail(/^通讯录/));
  expect(Boolean(rail(/^通讯录/).querySelector(".badge"))).toBe(false);
  const link = document.querySelector(".list-col .agent-friend-request");
  expect(Boolean(link)).toBe(true);
  await click(link);
  expect(Boolean(inMain().queryByRole("list", { name: "好友申请" }))).toBe(true);
});

it("the Agent's friends can be read again after a temporary failure", async () => {
  const getAgentFriends = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue(friendsOf());
  await openOthersTab({ api: { getAgentFriends } });
  await click(inMain().getByRole("button", { name: "重试" }));
  expect(inMain().getByRole("region", { name: "小助手的好友" })).toBeTruthy();
});

it("a failed incoming friendship list offers a retry", async () => {
  const listAgentFriends = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue(friendsOf());
  await open({ api: { listAgentFriends } });
  await click(rail(/^通讯录/));
  await click(within(document.querySelector(".list-col")).getByRole("button", { name: "重试" }));
  expect(listAgentFriends).toHaveBeenCalledTimes(2);
});
