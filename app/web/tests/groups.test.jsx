// @vitest-environment jsdom
// Creating and managing groups over the real data layer (fake transport and fake route API).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import {
  A1,
  A2,
  AG1,
  AG2,
  ANN,
  BO,
  D1,
  G1,
  ME_ID,
  PRINCIPALS,
  agentConv,
  agentOf,
  agentPrincipal,
  apiError,
  at,
  deferred,
  emptySocial,
  direct,
  group,
  notice,
  syncOf,
  wire,
} from "./fixtures.js";
import {
  DORA,
  EVE,
  PEOPLE,
  button,
  click,
  dialog,
  elapse,
  faceNames,
  faceOf,
  flush,
  inSide,
  installBrowser,
  mainText,
  memberRow,
  openApp,
  openEverybody,
  openTakeOut,
  push,
  rowNames,
  sideText,
  toastText,
  topDialog,
} from "./harness.jsx";

const G2 = "00000000-0000-4000-8000-0000000000c4";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Friends: 小安, 阿波, 朵拉, plus 伊芙 (I blocked her): she is never offered. */
const social = () => ({
  friends: [PEOPLE[ANN], PEOPLE[BO], PEOPLE[DORA], PEOPLE[EVE]],
  incoming: [],
  outgoing: [],
  blocked: [PEOPLE[EVE]],
});
const baseSync = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 1, readSeq: 1 })],
    [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好")],
  );
const MEMBER = (id, isCreator = false) => ({ id, role: "speaker", isCreator });
/** A group created by someone else: 小安 is the creator, I joined second, 阿波 third. */
const othersGroup = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { creatorId: ANN, members: [MEMBER(ANN, true), MEMBER(ME_ID), MEMBER(BO)], lastSeq: 1, readSeq: 1 })],
    [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好")],
  );

const openChat = async (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const openMenuItem = async (name) => {
  fireEvent.click(button("新建"));
  await click(screen.getByRole("button", { name: new RegExp(name) }));
};
const dialogButton = (name) => within(dialog()).getByRole("button", { name });
const pickRow = (name) => within(dialog()).getByText(name, { selector: "label span" }).closest("label");
const setName = (value) => fireEvent.change(within(dialog()).getByLabelText("群名称"), { target: { value } });
const openProfile = async (name = "周末小组") => {
  await openChat(name);
  await click(button("群资料"));
};
/** 移出成员, its question for the member named, and an answer to it. */
const askOut = (name) => click(within(memberRow(name)).getByRole("button", { name: `移出${name}` }));
const topButton = (name) => within(topDialog()).getByRole("button", { name });
/** Every distinct toast text, in order. */
function watchToasts() {
  const seen = [];
  const watch = new MutationObserver(() => {
    const text = toastText();
    if (text && text !== seen[seen.length - 1]) seen.push(text);
  });
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { seen, stop: () => watch.disconnect() };
}

describe("starting a group", () => {
  it("opened before the first sync has answered, it says it is reading, never 请先添加好友或创建 Agent: the friends come in when it answers", async () => {
    // (Opened at once on a slow start, it told a person with friends and Agents to add some first.)
    const first = deferred();
    await openApp({ sync: () => first.promise, social: social() });
    await openMenuItem("发起群聊");
    expect(dialog().textContent).toContain("正在读取…");
    expect(dialog().textContent).not.toContain("请先添加好友或创建 Agent。");
    first.resolve(baseSync());
    await flush();
    expect(dialog().textContent).not.toContain("正在读取…");
    expect(within(dialog()).getByText("小安", { selector: "label span" })).toBeTruthy();
  });

  it("opened before my friends have come, it says it is reading, with a search typed as without; then they are there", async () => {
    const friends = deferred();
    await openApp({ sync: baseSync, handlers: { social: () => friends.promise } });
    await openMenuItem("发起群聊");
    expect(dialog().querySelector("fieldset").textContent).toBe("已选 0 位正在读取…");
    fireEvent.change(within(dialog()).getByLabelText("搜索好友或 Agent"), { target: { value: "小安" } });
    expect(dialog().querySelector("fieldset").textContent).toBe("已选 0 位正在读取…");
    await act(async () => friends.resolve(social()));
    await flush();
    expect(dialog().textContent).not.toContain("正在读取…");
    expect(within(dialog()).getByText("小安", { selector: "label span" })).toBeTruthy();
  });

  it("with my Agents there and my friends not yet, a friend looked for is still being read, not missing", async () => {
    const friends = deferred();
    await openApp({ sync: () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1)]), handlers: { social: () => friends.promise } });
    await openMenuItem("发起群聊");
    expect(dialog().textContent).not.toContain("正在读取…");
    fireEvent.change(within(dialog()).getByLabelText("搜索好友或 Agent"), { target: { value: "小安" } });
    expect(dialog().textContent).toContain("正在读取…");
    expect(dialog().textContent).not.toContain("换个名字或账号试试。");
    await act(async () => friends.resolve(social()));
    await flush();
    expect(within(dialog()).getByText("小安", { selector: "label span" })).toBeTruthy();
  });

  it("for somebody whose only friends are Agent friends, it reads until those have answered too, never 请先添加好友 in between", async () => {
    const answer = deferred();
    const friend = { id: "f1", agentId: AG1, friend: { id: AG2, handle: "azhe.tuan", displayName: "团子", ownerId: DORA, ownerName: "朵拉" }, conversationId: null };
    await openApp({
      sync: () => ({ ...syncOf([]), social: { enabled: true, groups: true } }),
      social: emptySocial(),
      api: { listAgentFriends: vi.fn(() => answer.promise) },
    });
    await openMenuItem("发起群聊");
    expect(dialog().textContent).toContain("正在读取…");
    expect(dialog().textContent).not.toContain("请先添加好友或创建 Agent。");
    answer.resolve({ friends: [friend], sent: [], received: [] });
    await flush();
    expect(dialog().textContent).not.toContain("正在读取…");
    expect(within(dialog()).getByText("团子", { selector: "label span" })).toBeTruthy();
  });

  it("with nobody to pick once it has answered, it says to add a friend or make an Agent first", async () => {
    await openApp({ sync: baseSync });
    await openMenuItem("发起群聊");
    expect(dialog().textContent).toContain("请先添加好友或创建 Agent。");
    expect(dialog().textContent).not.toContain("正在读取…");
  });

  it("offers my friends as 通讯录 orders them (never someone with a block in either direction), filtered by the search box", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openMenuItem("发起群聊");
    const names = () => [...dialog().querySelectorAll("fieldset label small")].map((x) => x.parentElement.firstChild.textContent);
    expect(names()).toEqual(["阿波", "朵拉", "小安"]);
    expect(dialog().textContent).not.toMatch(/伊芙|小陈/);
    fireEvent.change(within(dialog()).getByLabelText("搜索好友或 Agent"), { target: { value: "@do" } });
    expect(names()).toEqual(["朵拉"]);
    fireEvent.change(within(dialog()).getByLabelText("搜索好友或 Agent"), { target: { value: "没有这个" } });
    expect(dialog().textContent).toContain("换个名字或账号试试。");
  });

  it("nothing is selected until I pick and a single friend opens our direct chat without making a group", async () => {
    const createGroup = vi.fn();
    await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    expect(dialogButton("发起群聊").disabled).toBe(true);
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    expect(within(dialog()).getByLabelText("群名称").value).toBe("");
    await click(dialogButton("打开对话"));
    expect(dialog()).toBeNull();
    expect(window.location.pathname).toBe(`/chat/${D1}`);
    expect(createGroup).not.toHaveBeenCalled();
  });

  it("nothing over the list comes or goes while I tick; what there is to say about the choice stands over the buttons", async () => {
    const other = agentOf(AG2, { handle: "second", name: "助手二", conversationId: A2 });
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1), agentConv(A2, AG2)], [], [...PRINCIPALS, agentPrincipal(AG1), agentPrincipal(AG2, other.handle, other.name)]),
      handlers: { agents: () => ({ agents: [agentOf(AG1), other] }) },
      social: social(),
    });
    await openMenuItem("发起群聊");
    const over = () => {
      const rows = [...dialog().querySelectorAll(".modal-body form > *")];
      return rows.slice(0, rows.findIndex((el) => el.matches("fieldset")));
    };
    const before = over();
    const lines = before.map((el) => el.textContent);
    // (Two Agents alone are refused in words; a friend with them is a group with its suggested name.)
    for (const name of [other.name, agentOf(AG1).name, "小安"]) {
      fireEvent.click(within(pickRow(name)).getByRole("checkbox"));
      expect(over()).toEqual(before);
      expect(over().map((el) => el.textContent)).toEqual(lines);
      const said = within(dialog()).queryByRole("alert");
      expect(Boolean(said)).toBe(name === agentOf(AG1).name);
      if (said) expect(said.closest(".modal-foot")).toBeTruthy();
    }
    expect(within(dialog()).getByLabelText("群名称").value).toBe(["助手二", agentOf(AG1).name, "小安"].join("、"));
  });

  it("my private remark is searchable but never suggested to the whole group as its name", async () => {
    const contacts = social();
    contacts.friends[0] = { ...contacts.friends[0], remark: "备注" };
    const principals = PRINCIPALS.map((p) => p.id === ANN ? { ...p, remark: "备注" } : p);
    await openApp({ sync: () => ({ ...baseSync(), principals }), social: contacts });
    await openMenuItem("发起群聊");
    const search = within(dialog()).getByRole("searchbox");
    fireEvent.change(search, { target: { value: "备注" } });
    fireEvent.click(within(pickRow("备注")).getByRole("checkbox"));
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    expect(within(dialog()).getByLabelText("群名称").value).toBe("小安、阿波");
  });

  it("one friend and one Agent share the search box and start together even when Agent groups are off", async () => {
    const createGroup = vi.fn(async () => ({ id: G2 }));
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, agentPrincipal(AG1)]),
      handlers: { agents: () => ({ agents: [agentOf(AG1)] }) },
      social: social(), api: { createGroup },
    });
    await openMenuItem("发起群聊");
    expect(within(pickRow("小安")).queryByText("Agent")).toBeNull();
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    expect(dialogButton("打开对话")).toBeTruthy();
    fireEvent.change(within(dialog()).getByRole("searchbox"), { target: { value: "助手" } });
    expect(within(dialog()).getAllByRole("checkbox")).toHaveLength(1);
    const row = pickRow("小助手");
    expect(within(row).getByText("Agent")).toBeTruthy();
    fireEvent.click(within(row).getByRole("checkbox"));
    await click(dialogButton("发起群聊"));
    expect(createGroup).toHaveBeenCalledWith({ title: "小安、小助手", memberIds: [ANN], agentIds: [AG1], clientTxn: expect.any(String) });
  });

  it("two Agents need a friend when Agent groups are off", async () => {
    const other = agentOf(AG2, { handle: "second", name: "助手二", conversationId: A2 });
    const createGroup = vi.fn();
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1), agentConv(A2, AG2)], [], [...PRINCIPALS, agentPrincipal(AG1), agentPrincipal(AG2, other.handle, other.name)]),
      handlers: { agents: () => ({ agents: [agentOf(AG1), other] }) },
      social: social(), api: { createGroup },
    });
    await openMenuItem("发起群聊");
    const pick = (name) => fireEvent.click(within(pickRow(name)).getByRole("checkbox"));
    pick(other.name);
    expect(dialogButton("打开对话").disabled).toBe(false);
    pick(agentOf(AG1).name);
    expect(dialogButton("发起群聊").disabled).toBe(true);
    expect(within(dialog()).getByRole("alert").textContent).toBe("请再选一位好友。");
    fireEvent.submit(dialog().querySelector("form"));
    expect(createGroup).not.toHaveBeenCalled();
    pick("小安");
    expect(dialogButton("发起群聊").disabled).toBe(false);
  });

  it("my external Agent and another of mine go to the same creation route", async () => {
    const createGroup = vi.fn(async () => ({ id: G2 }));
    const other = agentOf(AG2, { handle: "second", name: "外接助手", conversationId: A2, external: { product: "test" } });
    await openApp({
      sync: () => ({
        ...syncOf([agentConv(A1, AG1), agentConv(A2, AG2)], [], [...PRINCIPALS, agentPrincipal(AG1), agentPrincipal(AG2, other.handle, other.name)]),
        social: { enabled: true, groups: true },
      }),
      handlers: { agents: () => ({ agents: [agentOf(AG1), other] }) },
      api: { createGroup, listAgentFriends: vi.fn(async () => ({ friends: [] })) },
    });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow(other.name)).getByRole("checkbox"));
    fireEvent.click(within(pickRow(agentOf(AG1).name)).getByRole("checkbox"));
    await click(dialogButton("发起群聊"));
    expect(createGroup).toHaveBeenCalledWith({ title: [other.name, agentOf(AG1).name].join("、"), memberIds: [], agentIds: [AG2, AG1], clientTxn: expect.any(String) });
  });

  it("the name may be left out: a group with its field emptied gets the suggested one", async () => {
    const createGroup = vi.fn(async () => ({ id: G2 }));
    await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    setName("   ");
    await click(dialogButton("发起群聊"));
    expect(createGroup).toHaveBeenCalledWith({ title: "小安、阿波", memberIds: [ANN, BO], clientTxn: expect.any(String) });
  });

  it("a name that is given is a visible one of at most sixty characters", async () => {
    const createGroup = vi.fn(async () => ({ id: G2 }));
    await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    setName("字".repeat(61));
    await click(dialogButton("发起群聊"));
    expect(dialog().textContent).toContain("群名称最多 60 个字");
    expect(dialog().textContent).not.toContain("至少选择");
    expect(createGroup).not.toHaveBeenCalled();

    setName("\u200B\u2060"); // invisible: the service would refuse it
    await click(dialogButton("发起群聊"));
    expect(dialog().textContent).toContain("群名称需要包含看得见的文字");
    expect(createGroup).not.toHaveBeenCalled();

    setName("😀".repeat(60)); // 60 code points (120 UTF-16 units) is fine
    await click(dialogButton("发起群聊"));
    expect(createGroup).toHaveBeenCalledTimes(1);
  });

  it("creates the group with the trimmed name and the picked friends, then opens it once it is in state", async () => {
    const created = deferred();
    const createGroup = vi.fn(() => created.promise);
    const { env } = await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("朵拉")).getByRole("checkbox"));
    setName("  周日爬山  ");
    expect(dialog().textContent).toContain("已选 2 位");
    await click(dialogButton("发起群聊"));
    expect(createGroup).toHaveBeenCalledWith({ title: "周日爬山", memberIds: [ANN, DORA], clientTxn: expect.any(String) });
    expect(dialogButton("创建中…").disabled).toBe(true);

    env.sync = () =>
      syncOf(
        [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 1, readSeq: 1 }), group(G2, { title: "周日爬山", members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(DORA)], lastSeq: 1, readSeq: 1 })],
        [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好"), notice(G2, 1, "x", { event: "group_created", actorId: ME_ID, title: "周日爬山", memberIds: [ANN, DORA] })],
      );
    await act(async () => created.resolve({ id: G2 }));
    await flush();
    expect(dialog()).toBeNull();
    expect(rowNames()).toContain("周日爬山");
    expect(document.querySelector(".main-col .chat-head, .main-col header")?.textContent).toContain("周日爬山");
    expect(screen.getByLabelText("消息内容")).toBeTruthy();
    expect(mainText()).toContain("你创建了群聊「周日爬山」");
  });

  it("another try at the same group is the same press; another title is another one", async () => {
    const createGroup = vi.fn(async () => Promise.reject(apiError(0, "network")));
    await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    setName("断网时建的群");
    await click(dialogButton("发起群聊"));
    await click(dialogButton("发起群聊"));
    setName("换个名字");
    await click(dialogButton("发起群聊"));
    const [first, again, other] = createGroup.mock.calls.map(([body]) => body.clientTxn);
    expect(again).toBe(first);
    expect(other).not.toBe(first);
  });

  it("if the service pushes the group before the answer, it still opens", async () => {
    const created = deferred();
    const { env, transport } = await openApp({ sync: baseSync, social: social(), api: { createGroup: vi.fn(() => created.promise) } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    setName("先到的推送");
    await click(dialogButton("发起群聊"));
    env.sync = () => syncOf([direct(D1, ANN), group(G2, { title: "先到的推送", members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO)] })]);
    transport.handlers.conversation = () => group(G2, { title: "先到的推送", members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO)] });
    await push(transport, { type: "conversation", id: G2 });
    await flush();
    await act(async () => created.resolve({ id: G2 }));
    await flush();
    expect(screen.getByLabelText("消息内容")).toBeTruthy();
  });

  it.each([
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
    ["forbidden", 403, "这些成员暂时不能一起建群，请换人或换一位 Agent 再试。"],
    ["group_full", 403, "群里最多 500 位成员，请少选几位。"],
    ["invalid_request", 400, "请检查群名称，重新选择两位或更多成员。"],
    ["busy", 503, "服务现在有点忙，请稍后再试。"],
    ["surprise", 500, "操作没有成功，请稍后再试。"],
  ])("a refusal (%s) is a Chinese toast and the dialog stays for another try", async (code, status, text) => {
    const createGroup = vi.fn(async () => Promise.reject(apiError(status, code)));
    await openApp({ sync: baseSync, social: social(), api: { createGroup } });
    await openMenuItem("发起群聊");
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    fireEvent.click(within(pickRow("阿波")).getByRole("checkbox"));
    setName("会失败的群");
    await click(dialogButton("发起群聊"));
    expect(toastText()).toBe(text);
    expect(dialog()).not.toBeNull();
    expect(dialogButton("发起群聊").disabled).toBe(false);
  });
});

describe("the group page", () => {
  it("lists the members with a creator badge, and no Agent, owner, visibility or freeze content", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    expect(inSide().getByText("共 3 位成员")).toBeTruthy();
    expect(faceOf("你").textContent).toContain("群主");
    expect(inSide().getAllByText("群主")).toHaveLength(1);
    expect(sideText()).not.toMatch(/主人|拉黑冲突|发布状态|冻结/);
    await openEverybody();
    expect(memberRow("你").textContent).toContain("群主");
    expect(memberRow("小安").textContent).not.toContain("群主");
  });

  const inOrder = (words) => {
    const text = sideText();
    const at = words.map((w) => text.indexOf(w));
    expect(at.every((i) => i >= 0), `${words[at.indexOf(-1)]} is on the page`).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  };

  it("is one page behind the one button of the head: who is in it first, then my own choices, what its creator changes, who can read it, and 举报 and 退出群聊 last", async () => {
    // (It was three places: 会话资料, 群资料 › 群成员 and 群资料 › 群设置.)
    await openApp({ sync: baseSync, social: social() });
    await openChat("周末小组");
    expect([...document.querySelectorAll(".chat-head-actions button")].map((b) => b.getAttribute("aria-label"))).toEqual(["搜索本会话", "群资料"]);
    await click(button("群资料"));
    expect(button("群资料").getAttribute("aria-pressed")).toBe("true");
    expect(window.location.pathname).toBe(`/chat/${G1}/info`);
    expect(inSide().queryByRole("tab")).toBeNull();
    // The chat stays beside it.
    expect(screen.getByLabelText("消息内容")).toBeTruthy();
    inOrder(["周末小组", "群成员", "添加", "消息免打扰", "置顶聊天", "群名称", "群头像", "谁能看到这里的消息", "举报", "退出群聊"]);
    expect(inSide().getAllByRole("button").at(-1).textContent).toBe("退出群聊");
    // The same button closes it (one step back: the browser answers a moment later).
    await click(button("群资料"));
    await elapse(60);
    expect(document.querySelector(".side-col")).toBeNull();
    expect(window.location.pathname).toBe(`/chat/${G1}`);
  });

  it("消息免打扰 is changed there; a change that does not reach the service is said and not kept", async () => {
    const setMute = vi.fn(async () => Promise.reject(apiError(503, "busy")));
    await openApp({ sync: baseSync, social: social(), api: { setMute } });
    await openProfile();
    await click(inSide().getByRole("switch", { name: "消息免打扰" }));
    expect(setMute).toHaveBeenCalledWith(G1, true);
    expect(toastText()).toBe("没能修改消息免打扰，请重试。");
    expect(inSide().getByRole("switch", { name: "消息免打扰" }).checked).toBe(false);
  });

  it("who can read it: the members, and by name whoever only watches; nobody is named twice", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    const readers = () => inSide().getByText("谁能看到这里的消息").nextElementSibling.textContent;
    expect(readers()).toBe("群成员");
    cleanup();
    const watched = [MEMBER(ANN, true), MEMBER(ME_ID), { id: BO, role: "observer", isCreator: false }];
    await openApp({ sync: () => syncOf([group(G1, { creatorId: ANN, members: watched, lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")]), social: social() });
    await openProfile();
    expect(readers()).toBe("群成员，还有旁观的阿波");
    expect(inSide().getByText("共 2 位成员")).toBeTruthy();
    expect(inSide().getAllByText(/阿波/)).toHaveLength(1);
    // (The creator is named by the tag in the list, not a second time.)
    expect(inSide().queryByText("群主", { selector: "dt" })).toBeNull();
  });

  it("a creator who only watches by now is not in the list: named under it, and still changes the group's name", async () => {
    const members = [{ id: ME_ID, role: "observer", isCreator: true }, MEMBER(ANN), MEMBER(BO)];
    await openApp({ sync: () => syncOf([group(G1, { myRole: "observer", members, lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")]), social: social() });
    await openProfile();
    expect(inSide().getByText("群主").nextElementSibling.textContent).toBe("你");
    expect(inSide().getByLabelText("群名称")).toBeTruthy();
    // Who only watches has nothing to leave.
    for (const name of ["举报", "退出群聊"]) expect(inSide().queryByRole("button", { name })).toBeNull();
  });

  /** 小安's group of `n` classmates with me, my 小助手 and 阿波's 厨师 in it. */
  const crowd = (n, mine = { role: "speaker" }) => {
    const ids = Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-2${String(i).padStart(11, "0")}`);
    const people = ids.map((id, i) => ({ ...PRINCIPALS.find((p) => p.id === ANN), id, handle: `p${i}`, displayName: i < 2 ? "同名" : `同学${i + 1}` }));
    const agents = [{ ...agentPrincipal(AG1), ownerId: ME_ID }, { ...agentPrincipal(AG2, "cook", "厨师"), ownerId: BO }];
    const members = [{ id: ME_ID, isCreator: false, ...mine }, MEMBER(ANN, true), MEMBER(BO), ...ids.map((id) => MEMBER(id)), MEMBER(AG1), MEMBER(AG2)];
    return () => syncOf([group(G1, { creatorId: ANN, myRole: mine.role, members, lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")], [...PRINCIPALS, ...people, ...agents]);
  };
  const listed = () => [...document.querySelectorAll(".member-list li strong")].map((x) => x.textContent);

  it("however many they are, the page shows three lines of faces and my own Agents; 查看全部 lists everybody, with a search and the people or the Agents alone", async () => {
    await openApp({ sync: crowd(30), social: social() });
    await openProfile();
    // (Fifteen places, 添加's among them.)
    expect(document.querySelectorAll(".side-col .member-grid li")).toHaveLength(15);
    expect(faceNames().slice(0, 4)).toEqual(["你", "小助手", "小安", "阿波"]);
    expect(faceNames().at(-1)).toBe("添加");
    expect([...document.querySelectorAll(".my-agents-here strong")].map((x) => x.textContent)).toEqual(["小助手"]);

    await openEverybody();
    expect(within(dialog()).getByRole("heading").textContent).toBe("群成员（35）");
    expect(dialog().className).toContain("modal-steady");
    expect(listed()).toHaveLength(35);
    expect(within(dialog()).getAllByRole("tab").map((x) => x.textContent)).toEqual(["全部", "33 人", "2 个 Agent"]);
    await click(within(dialog()).getByRole("tab", { name: "2 个 Agent" }));
    expect(listed()).toEqual(["小助手", "厨师"]);
    expect(memberRow("厨师").textContent).toContain("主人：阿波");
    await click(within(dialog()).getByRole("tab", { name: "33 人" }));
    expect(listed()).not.toContain("厨师");
    const search = within(dialog()).getByLabelText("搜索成员");
    fireEvent.change(search, { target: { value: "同学30" } });
    expect(listed()).toEqual(["同学30"]);
    // Two of one name are told apart by their account names; anybody else's says nothing.
    expect(memberRow("同学30").textContent).not.toContain("@");
    fireEvent.change(search, { target: { value: "同名" } });
    expect([...document.querySelectorAll(".member-list li .muted")].map((x) => x.textContent)).toEqual(["@p0", "@p1"]);
    fireEvent.change(search, { target: { value: "没有这个人" } });
    expect(listed()).toEqual([]);
    expect(dialog().textContent).toContain("没有匹配的成员");
    // (Not its creator: nobody is mine to take out.)
    expect(within(dialog()).queryByRole("button", { name: "移出成员" })).toBeNull();
  });

  it("a few need no search and no kinds", async () => {
    await openApp({ sync: crowd(1), social: social() });
    await openProfile();
    await openEverybody();
    expect(listed()).toHaveLength(6);
    expect(dialog().className).not.toContain("modal-steady");
    expect(within(dialog()).queryByLabelText("搜索成员")).toBeNull();
    expect(within(dialog()).queryByRole("tab")).toBeNull();
  });

  it("a member opens from a face and from the list: their profile over it, and back to where I was", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    await click(within(faceOf("小安")).getByRole("button", { name: "小安" }));
    expect(within(topDialog()).getByRole("heading", { name: "小安" })).toBeTruthy();
    await click(topButton("关闭"));
    expect(dialog()).toBeNull();
    await openEverybody();
    await click(within(memberRow("阿波")).getByRole("button"));
    expect(within(topDialog()).getByRole("heading", { name: "阿波" })).toBeTruthy();
    await click(topButton("关闭"));
    expect(listed()).toEqual(["你", "阿波", "小安"]);
    // Mine opens nothing.
    expect(within(memberRow("你")).queryByRole("button")).toBeNull();
    expect(within(faceOf("你")).queryByRole("button")).toBeNull();
  });

  it("lists me first, then the creator, then the people by the name shown (pinyin), each Agent right after its owner", async () => {
    // (It listed them in the service's order: the creator 7th of 13 in the walk of 2026-12-16.)
    const members = [MEMBER(DORA), MEMBER(AG1), MEMBER(BO), MEMBER(ANN, true), MEMBER(ME_ID)];
    const sync = () => syncOf([group(G1, { creatorId: ANN, members, lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")], [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }]);
    await openApp({ sync, social: social() });
    await openProfile();
    expect(faceNames()).toEqual(["你", "小助手", "小安", "阿波", "朵拉", "添加"]);
    await openEverybody();
    expect(listed()).toEqual(["你", "小助手", "小安", "阿波", "朵拉"]);
  });

  it("a block never freezes a human group: the page shows nothing about it", async () => {
    await openApp({ sync: baseSync, social: { ...social(), blocked: [PEOPLE[ANN]] } });
    await openProfile();
    expect(sideText()).not.toMatch(/冻结|拉黑冲突/);
  });
});

describe("adding members", () => {
  it("offers only my friends who are not in the group and whom I have not blocked, and adds one", async () => {
    const addMember = vi.fn(async () => {
      env.sync = () =>
        syncOf(
          [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { members: [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO), MEMBER(DORA)], lastSeq: 2, readSeq: 1 })],
          [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好")],
        );
      return { ok: true };
    });
    const { env } = await openApp({ sync: baseSync, social: social(), api: { addMember } });
    await openProfile();
    await click(button("添加成员"));
    const names = () => [...dialog().querySelectorAll(".member-rows strong")].map((x) => x.textContent);
    expect(names()).toEqual(["朵拉"]);
    await click(within(dialog()).getByRole("button", { name: "添加" }));
    expect(addMember).toHaveBeenCalledWith(G1, DORA);
    expect(toastText()).toBe("已添加朵拉");
    // the refetched group has her now, so nobody is left to add
    expect(dialog().textContent).toContain("没有可以添加的好友或 Agent");
    fireEvent.click(dialogButton("完成"));
    await flush();
    expect(inSide().getByText("共 4 位成员")).toBeTruthy();
    expect(faceNames()).toContain("朵拉");
  });

  it("any member may add, not only the creator", async () => {
    await openApp({ sync: othersGroup, social: social() });
    await openProfile();
    expect(button("添加成员")).toBeTruthy();
  });

  it("the pending state shows while the request is in flight", async () => {
    const pending = deferred();
    await openApp({ sync: baseSync, social: social(), api: { addMember: vi.fn(() => pending.promise) } });
    await openProfile();
    await click(button("添加成员"));
    await click(within(dialog()).getByRole("button", { name: "添加" }));
    expect(within(dialog()).getByRole("button", { name: "添加中…" }).disabled).toBe(true);
    await act(async () => pending.resolve({ ok: true }));
    await flush();
  });

  it.each([
    ["already_member", 409, "对方已经在群里了。"],
    // (No reason is named: whoever sees that the others are not so would know that the person has blocked them.)
    ["forbidden", 403, "现在不能把对方加进这个群。"],
    ["not_found", 404, "你已不在这个群聊中。"],
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
  ])("a refusal (%s) is a Chinese toast", async (code, status, text) => {
    await openApp({ sync: baseSync, social: social(), api: { addMember: vi.fn(async () => Promise.reject(apiError(status, code))) } });
    await openProfile();
    await click(button("添加成员"));
    await click(within(dialog()).getByRole("button", { name: "添加" }));
    expect(toastText()).toBe(text);
    expect(within(dialog()).getByRole("button", { name: "添加" }).disabled).toBe(false);
  });

  const FULL = "群里已满 500 人，不能再添加。";
  /** The group with `count` members, me its creator, nobody else known by name. */
  const crowded = (count) => () => {
    const others = Array.from({ length: count - 1 }, (_, i) => MEMBER(`00000000-0000-4000-8000-1${String(i).padStart(11, "0")}`));
    return syncOf([direct(D1, ANN), group(G1, { members: [MEMBER(ME_ID, true), ...others], lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")]);
  };

  it("a full group offers no 添加成员 and says why in its place; with a place free it is there again", async () => {
    const { env, transport } = await openApp({ sync: crowded(500), social: social() });
    await openProfile();
    expect(inSide().queryByRole("button", { name: "添加成员" })).toBeNull();
    expect(sideText()).toContain(FULL);
    env.sync = crowded(499);
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect(button("添加成员")).toBeTruthy();
    expect(sideText()).not.toContain(FULL);
  });

  it("the last place taken while the list is open: the list says so and nobody in it can be pressed", async () => {
    const addMember = vi.fn();
    const { env, transport } = await openApp({ sync: crowded(499), social: social(), api: { addMember } });
    await openProfile();
    await click(button("添加成员"));
    expect(dialog().textContent).not.toContain(FULL);
    env.sync = crowded(500);
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect(dialog().textContent).toContain(FULL);
    for (const add of within(dialog()).getAllByRole("button", { name: "添加" })) expect(add.disabled).toBe(true);
  });
});

describe("removing members", () => {
  const listedNames = () => [...document.querySelectorAll(".member-list li strong")].map((x) => x.textContent);

  it("only the creator has 移出: everybody, each with it beside them; it asks first, then takes them out, and 完成 closes the list", async () => {
    const removeMember = vi.fn(async () => {
      env.sync = () => syncOf([direct(D1, ANN), group(G1, { members: [MEMBER(ME_ID, true), MEMBER(BO)], lastSeq: 2, readSeq: 1 })]);
      return { ok: true };
    });
    const { env } = await openApp({ sync: baseSync, social: social(), api: { removeMember } });
    await openProfile();
    await openTakeOut();
    expect(within(dialog()).getByRole("heading").textContent).toBe("移出成员");
    expect(within(memberRow("你")).queryByRole("button")).toBeNull();
    await askOut("小安");
    expect(topDialog().textContent).toContain("对方会立刻失去这个群聊的全部内容");
    await click(topButton("取消"));
    expect(removeMember).not.toHaveBeenCalled();
    await askOut("小安");
    await click(topButton("确认移出"));
    expect(removeMember).toHaveBeenCalledWith(G1, ANN);
    expect(toastText()).toBe("已将小安移出群聊");
    // The list stays, for the next one.
    expect(listedNames()).toEqual(["你", "阿波"]);
    await click(topButton("完成"));
    expect(dialog()).toBeNull();
    expect(inSide().getByText("共 2 位成员")).toBeTruthy();
  });

  it("one found by the search and taken out of thirteen: the search stays, with its words to clear, for the twelve left", async () => {
    const mates = Array.from({ length: 11 }, (_, i) => ({ ...PRINCIPALS.find((p) => p.id === ANN), id: `00000000-0000-4000-8000-2${String(i).padStart(11, "0")}`, handle: `p${i}`, displayName: `同学${i + 1}` }));
    const of = (left) => () => syncOf([group(G1, { members: [MEMBER(ME_ID, true), MEMBER(ANN), ...left.map((p) => MEMBER(p.id))], lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")], [...PRINCIPALS, ...mates]);
    const removeMember = vi.fn(async () => {
      env.sync = of(mates.slice(0, 10));
      return { ok: true };
    });
    const { env } = await openApp({ sync: of(mates), social: social(), api: { removeMember } });
    await openProfile();
    await openTakeOut();
    const search = () => within(document.querySelector(".modal-steady")).getByLabelText("搜索成员");
    fireEvent.change(search(), { target: { value: "同学11" } });
    await askOut("同学11");
    await click(topButton("确认移出"));
    expect(removeMember).toHaveBeenCalledWith(G1, mates[10].id);
    expect([listedNames(), search().value]).toEqual([[], "同学11"]);
    fireEvent.change(search(), { target: { value: "" } });
    expect(listedNames()).toHaveLength(12);
  });

  it("查看全部 shows them without it until 移出成员 is pressed; 完成 goes back to the list", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    await openEverybody();
    expect(within(dialog()).queryByRole("button", { name: /^移出小安/ })).toBeNull();
    await click(topButton("移出成员"));
    expect(within(dialog()).getAllByRole("button", { name: /^移出(小安|阿波)$/ })).toHaveLength(2);
    await click(topButton("完成"));
    expect(within(dialog()).getByRole("heading").textContent).toBe("群成员（3）");
    expect(within(dialog()).queryByRole("button", { name: /^移出小安/ })).toBeNull();
  });

  /** 小安 is out of the group, as the push says it. */
  const annGone = async (transport) => {
    transport.handlers.conversation = () => group(G1, { members: [MEMBER(ME_ID, true), MEMBER(BO)], lastSeq: 2, readSeq: 1 });
    await push(transport, { type: "conversation", id: G1 });
    await flush();
  };

  it("whoever leaves while it is asked closes the question, with one line", async () => {
    const removeMember = vi.fn();
    const { transport } = await openApp({ sync: baseSync, social: social(), api: { removeMember } });
    await openProfile();
    await openTakeOut();
    await askOut("小安");
    await annGone(transport);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(listedNames()).toEqual(["你", "阿波"]);
    expect(toastText()).toBe("这位成员已经不在群里了。");
    expect(removeMember).not.toHaveBeenCalled();
  });

  it("my own removal, told by the push before its answer, is said by its answer alone", async () => {
    const answer = deferred();
    const { transport } = await openApp({ sync: baseSync, social: social(), api: { removeMember: vi.fn(() => answer.promise) } });
    await openProfile();
    const toasts = watchToasts();
    await openTakeOut();
    await askOut("小安");
    await click(topButton("确认移出"));
    await annGone(transport);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await act(async () => answer.resolve({ ok: true }));
    await flush();
    toasts.stop();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(toasts.seen).toEqual(["已将小安移出群聊"]);
  });

  it("a member who is not the creator has no remove or rename controls", async () => {
    await openApp({ sync: othersGroup, social: social() });
    await openProfile();
    expect(inSide().queryByRole("button", { name: "移出成员" })).toBeNull();
    expect(screen.queryByLabelText("群名称")).toBeNull();
    expect(document.querySelector(".side-hero strong").textContent).toBe("周末小组");
    expect(faceOf("小安").textContent).toContain("群主");
    expect(screen.getByRole("button", { name: "退出群聊" })).toBeTruthy();
  });

  it.each([
    ["forbidden", 403, "只有群主可以把成员移出群聊。"],
    ["not_found", 404, "这位成员已经不在群里了。"],
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
  ])("a refusal (%s) is a Chinese toast", async (code, status, text) => {
    await openApp({ sync: baseSync, social: social(), api: { removeMember: vi.fn(async () => Promise.reject(apiError(status, code))) } });
    await openProfile();
    await openTakeOut();
    await askOut("小安");
    await click(topButton("确认移出"));
    expect(toastText()).toBe(text);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(2);
  });
});

describe("Agents in a group (batch 2C)", () => {
  const AG3 = "00000000-0000-4000-8000-0000000000b3"; // an Agent of mine, already in the group
  const A3 = "00000000-0000-4000-8000-0000000000d3";
  const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's Agent
  /** My Agents as `GET /api/agents` lists them: 小助手, 厨师 (deleted), 书记员. */
  const myBots = () => [
    agentOf(AG1, { createdAt: at(1) }),
    agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, deleted: true, createdAt: at(2) }),
    agentOf(AG3, { handle: "scribe", name: "书记员", conversationId: A3, intro: "记下要点", createdAt: at(3) }),
  ];
  const bots = [
    { ...agentPrincipal(AG1), ownerId: ME_ID },
    { ...agentPrincipal(AG2, "cook", "厨师"), ownerId: ME_ID },
    { ...agentPrincipal(AG3, "scribe", "书记员"), ownerId: ME_ID, intro: "记下要点", field: "" },
    { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, intro: "帮小安记事", field: "记事" },
  ];
  /** G1 with `members`, created by `creatorId`; my Agents' conversations; everyone named. */
  const withAgents = (members, creatorId = ME_ID) => () =>
    syncOf(
      [
        direct(D1, ANN, { lastSeq: 1, readSeq: 1 }),
        group(G1, { creatorId, members, lastSeq: 1, readSeq: 1 }),
        agentConv(A1, AG1),
        agentConv(A2, AG2, { agent: { paused: false, deleted: true }, canSend: { ok: false, reason: "agent_deleted" } }),
        agentConv(A3, AG3),
      ],
      [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好")],
      [...PRINCIPALS, ...bots],
    );
  /** I created it; 书记员 (mine) and 安的助手 (小安's) are in it. */
  const CREATED = [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO), MEMBER(AG3), MEMBER(OAG)];
  const handlers = { agents: () => ({ agents: myBots() }) };
  const listIn = (label) => within(dialog()).getByRole("list", { name: label });
  const namesIn = (label) => [...listIn(label).querySelectorAll("strong")].map((x) => x.textContent);

  it("添加成员 also offers my own Agents that are not deleted and not in the group, under 我的 Agent, added the same way", async () => {
    const addMember = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: withAgents(CREATED), social: social(), api: { addMember }, handlers });
    await openProfile();
    await click(button("添加成员"));
    expect(namesIn("可添加的好友")).toEqual(["朵拉"]);
    expect(within(dialog()).getByRole("heading", { name: "我的 Agent" })).toBeTruthy();
    expect(namesIn("可添加的 Agent")).toEqual(["小助手"]);
    const row = listIn("可添加的 Agent").querySelector("li");
    expect(row.textContent).toContain("@helper");
    expect(within(row).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    await click(within(row).getByRole("button", { name: "添加" }));
    expect(addMember).toHaveBeenCalledWith(G1, AG1);
    expect(toastText()).toBe("已添加小助手");
  });

  it("both dialogs have 通讯录's 全部, 好友 and Agent: an Agent is one press away, whoever is ticked stays ticked, and the dialog keeps its height", async () => {
    await openApp({ sync: withAgents(CREATED), social: social(), handlers });
    await openProfile();
    await click(button("添加成员"));
    const press = (name) => click(within(dialog()).getByRole("tab", { name }));
    expect(dialog().className).toContain("modal-steady");
    await press("Agent");
    expect(namesIn("可添加的好友")).toEqual([]);
    expect(namesIn("可添加的 Agent")).toEqual(["小助手"]);
    await press("好友");
    expect(namesIn("可添加的好友")).toEqual(["朵拉"]);
    expect(within(dialog()).queryByRole("list", { name: "可添加的 Agent" })).toBeNull();
    fireEvent.change(within(dialog()).getByLabelText("搜索好友或我的 Agent"), { target: { value: "小助手" } });
    expect(dialog().textContent).toContain("没有找到匹配的好友。");
    await click(dialogButton("完成"));

    await openMenuItem("发起群聊");
    const names = () => [...dialog().querySelectorAll("fieldset label small")].map((x) => x.textContent);
    fireEvent.click(within(pickRow("小安")).getByRole("checkbox"));
    await press("Agent");
    expect(names()).toEqual(["@scribe", "@helper"]);
    expect(dialog().textContent).toContain("已选 1 位");
    fireEvent.click(within(pickRow("小助手")).getByRole("checkbox"));
    expect(dialog().textContent).toContain("已选 2 位");
    await press("好友");
    expect(names()).toEqual(["@bo", "@dora", "@ann"]);
    expect(within(pickRow("小安")).getByRole("checkbox").checked).toBe(true);
  });

  it("where nobody of the kind pressed can be chosen, the reason said is the true one: none at all is not all of them in the group, nor somebody blocked nobody", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    await click(button("添加成员"));
    const press = (name) => click(within(dialog()).getByRole("tab", { name }));
    await press("Agent");
    expect(dialog().textContent).toContain("没有可以添加的 Agent：你还没有 Agent。");
    cleanup();
    const only = social();
    const [friend] = only.friends;
    await openApp({ sync: withAgents(CREATED), social: { ...only, friends: [friend], blocked: [friend] }, handlers });
    await openMenuItem("发起群聊");
    await press("好友");
    expect(dialog().textContent).toContain("没有可以选择的好友。");
    expect(dialog().textContent).not.toContain("还没有好友");
  });

  it("friends and my Agents stand in 通讯录's order to be picked from, by name: not by account name, nor as they were made", async () => {
    const mine = [agentOf(AG1, { createdAt: at(1) }), agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, createdAt: at(2) })];
    const known = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }, { ...agentPrincipal(AG2, "cook", "厨师"), ownerId: ME_ID }];
    const convs = [group(G1, { members: [MEMBER(ME_ID, true)] }), agentConv(A1, AG1), agentConv(A2, AG2)];
    await openApp({ sync: () => syncOf(convs, [], known), social: social(), handlers: { agents: () => ({ agents: mine }) } });
    await openProfile();
    await click(button("添加成员"));
    expect(namesIn("可添加的好友")).toEqual(["阿波", "朵拉", "小安"]);
    expect(namesIn("可添加的 Agent")).toEqual(["厨师", "小助手"]);
    await click(within(dialog()).getByRole("button", { name: "完成" }));
    await openMenuItem("发起群聊");
    expect([...dialog().querySelectorAll("fieldset label small")].map((x) => x.textContent)).toEqual(["@bo", "@dora", "@ann", "@cook", "@helper"]);
  });

  it("添加成员 before my friends have come: reading, not that all of them are in it already", async () => {
    const friends = deferred();
    await openApp({ sync: withAgents([...CREATED, MEMBER(AG1)]), handlers: { ...handlers, social: () => friends.promise } });
    await openProfile();
    await click(button("添加成员"));
    expect(dialog().textContent).toContain("正在读取…");
    expect(dialog().textContent).not.toContain("没有可以添加的");
    await act(async () => friends.resolve(social()));
    await flush();
    expect(dialog().textContent).not.toContain("正在读取…");
    expect(namesIn("可添加的好友")).toEqual(["朵拉"]);
  });

  it("the Agent section is hidden when none is left; 'nobody to add' only when neither friends nor Agents are left", async () => {
    const members = [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO), MEMBER(DORA), MEMBER(AG3)];
    const addMember = vi.fn(async () => {
      env.sync = withAgents([...members, MEMBER(AG1)]);
      return { ok: true };
    });
    const { env } = await openApp({ sync: withAgents(members), social: social(), api: { addMember }, handlers });
    await openProfile();
    await click(button("添加成员"));
    expect(dialog().textContent).not.toContain("没有可以添加的好友或 Agent");
    expect(namesIn("可添加的 Agent")).toEqual(["小助手"]);
    await click(within(dialog()).getByRole("button", { name: "添加" }));
    expect(addMember).toHaveBeenCalledWith(G1, AG1);
    expect(within(dialog()).queryByRole("heading", { name: "我的 Agent" })).toBeNull();
    expect(within(dialog()).queryByRole("list", { name: "可添加的 Agent" })).toBeNull();
    expect(dialog().textContent).toContain("没有可以添加的好友或 Agent：你的好友都已在群里，或被你拉黑了；你的 Agent 都已在群里。");
  });

  it("an Agent carries the Agent tag and its owner, on its face and in the list; 共 N 位成员 counts everyone, the chat header people and Agents", async () => {
    await openApp({ sync: withAgents(CREATED), social: social(), handlers });
    await openChat("周末小组");
    const counts = document.querySelector(".main-col .chat-title .head-counts");
    expect([...counts.querySelectorAll("[aria-label]")].map((el) => [el.getAttribute("aria-label"), el.getAttribute("title"), el.textContent.trim()])).toEqual([["3 人", "3 人", "3"], ["2 个 Agent", "2 个 Agent", "2"]]);
    expect(counts.textContent).not.toMatch(/真人/);
    await openProfile();
    expect(inSide().getByText("共 5 位成员")).toBeTruthy();
    expect(within(faceOf("安的助手")).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    expect(faceOf("小安").querySelector(".tag")).toBeNull();
    await openEverybody();
    const theirs = memberRow("安的助手");
    expect(within(theirs).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    expect(theirs.textContent).toContain("主人：小安");
    expect(memberRow("书记员").textContent).toContain("主人：你");
    expect(memberRow("小安").textContent).not.toMatch(/主人|Agent/);
    // Nobody is labelled a person (the creator's tag and the Agent's stay).
    expect(document.body.textContent).not.toContain("真人");
    expect(inSide().getAllByText("群主").length).toBeGreaterThan(0);
  });

  it("移出: the creator has it on everyone else, Agents included", async () => {
    await openApp({ sync: withAgents(CREATED), social: social(), handlers });
    await openProfile();
    await openTakeOut();
    for (const name of ["小安", "阿波", "书记员", "安的助手"]) expect(within(memberRow(name)).getByRole("button", { name: `移出${name}` })).toBeTruthy();
    expect(within(memberRow("你")).queryByRole("button", { name: /^移出/ })).toBeNull();
  });

  it.each([
    ["连同 Agent 一起移出", false],
    ["只移出小安，Agent 留下", true],
  ])("taking out a person whose Agent is here asks one thing: %s", async (answer, keeps) => {
    const removePerson = vi.fn(async () => ({ ok: true }));
    const removeMember = vi.fn();
    await openApp({ sync: withAgents(CREATED), social: social(), api: { removePerson, removeMember }, handlers });
    await openProfile();
    await openTakeOut();
    await askOut("小安");
    expect(topDialog().textContent).toContain("小安（@ann）的 Agent（安的助手）也在群里，要一起移出吗？");
    // Taking them all is the first answer, and nothing is sent before one of the two is picked.
    expect([...topDialog().querySelectorAll(".stack-actions button")].map((b) => b.textContent)).toEqual(["连同 Agent 一起移出", "只移出小安，Agent 留下"]);
    expect(within(topDialog()).queryByRole("button", { name: "确认移出" })).toBeNull();
    expect(removePerson).not.toHaveBeenCalled();
    await click(topButton(answer));
    expect(removePerson).toHaveBeenCalledTimes(1);
    expect(removePerson).toHaveBeenCalledWith(G1, ANN, keeps);
    expect(removeMember).not.toHaveBeenCalled();
    expect(toastText()).toBe("已将小安移出群聊");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  });

  it("an owner who is not the creator may remove their own Agent and nobody else (asked first), in the page itself; the list has no 移出成员", async () => {
    const members = [MEMBER(ANN, true), MEMBER(ME_ID), MEMBER(BO), MEMBER(AG3), MEMBER(OAG)];
    const removeMember = vi.fn(async () => {
      env.sync = withAgents(members.filter((m) => m.id !== AG3), ANN);
      return { ok: true };
    });
    const { env } = await openApp({ sync: withAgents(members, ANN), social: social(), api: { removeMember }, handlers });
    await openProfile();
    expect(inSide().queryByRole("button", { name: "移出成员" })).toBeNull();
    await openEverybody();
    expect(within(dialog()).queryByRole("button", { name: /移出/ })).toBeNull();
    await click(topButton("关闭"));
    const mine = [...document.querySelectorAll(".my-agents-here li")];
    expect(mine.map((li) => li.querySelector("strong").textContent)).toEqual(["书记员"]);
    await click(within(mine[0]).getByRole("button", { name: "移出" }));
    expect(removeMember).not.toHaveBeenCalled();
    await click(dialogButton("确认移出"));
    expect(removeMember).toHaveBeenCalledWith(G1, AG3);
    expect(toastText()).toBe("已将书记员移出群聊");
    expect(inSide().getByText("共 4 位成员")).toBeTruthy();
    expect(inSide().queryByRole("heading", { name: "我的 Agent" })).toBeNull();
  });

  it("the creator leaving is told the earliest remaining person takes over, never an Agent", async () => {
    await openApp({ sync: withAgents([MEMBER(ME_ID, true), MEMBER(AG3), MEMBER(ANN), MEMBER(OAG)]), social: social(), handlers });
    await openProfile();
    await click(button("退出群聊"));
    expect(dialog().textContent).toContain("最早加入的成员小安会成为新的群主");
  });

  it("the creator with only their Agents left sees which choice closes the group", async () => {
    await openApp({ sync: withAgents([MEMBER(ME_ID, true), MEMBER(AG3)]), social: social(), handlers });
    await openProfile();
    await click(button("退出群聊"));
    expect(dialog().textContent).toContain("一起退出后，这个群会关闭。");
    expect(dialogButton("只有我退出，Agent 留下")).toBeTruthy();
  });

  it("only someone else's Agent is here: asked once, with one way to leave", async () => {
    const leaveGroup = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: withAgents([MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(OAG)]), social: social(), handlers, api: { leaveGroup } });
    await openProfile();
    await click(button("退出群聊"));
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(within(dialog()).getAllByRole("button").map((b) => b.textContent).filter(Boolean)).toEqual(["取消", "确认退出"]);
    await click(dialogButton("确认退出"));
    expect(leaveGroup).toHaveBeenCalledWith(G1, false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("添加成员's search finds friends and my Agents; nothing matching either says so once", async () => {
    await openApp({ sync: withAgents(CREATED), social: social(), handlers });
    await openProfile();
    await click(button("添加成员"));
    const box = within(dialog()).getByLabelText("搜索好友或我的 Agent");
    fireEvent.change(box, { target: { value: "@help" } });
    expect(namesIn("可添加的好友")).toEqual([]);
    expect(namesIn("可添加的 Agent")).toEqual(["小助手"]);
    expect(dialog().textContent).not.toContain("没有找到");
    fireEvent.change(box, { target: { value: "朵" } });
    expect(namesIn("可添加的好友")).toEqual(["朵拉"]);
    expect(within(dialog()).queryByRole("list", { name: "可添加的 Agent" })).toBeNull();
    expect(dialog().textContent).not.toContain("没有找到");
    fireEvent.change(box, { target: { value: "zzz" } });
    expect(dialog().textContent).toContain("没有找到匹配的好友或 Agent。");
    expect(dialog().textContent.match(/没有找到/g)).toHaveLength(1);
  });

  it.each([
    ["forbidden", 403, "没能添加：这个 Agent 可能已删除，或本群已满 500 人。"],
    ["already_member", 409, "这个 Agent 已经在群里了。"],
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
  ])("adding my Agent refused (%s) reads as being about an Agent", async (code, status, text) => {
    const addMember = vi.fn(async () => Promise.reject(apiError(status, code)));
    await openApp({ sync: withAgents(CREATED), social: social(), api: { addMember }, handlers });
    await openProfile();
    await click(button("添加成员"));
    await click(within(listIn("可添加的 Agent")).getByRole("button", { name: "添加" }));
    expect(toastText()).toBe(text);
  });

  it("removing an Agent asks in its own words; a refusal reads as being about it; a person's removal reads as before", async () => {
    const removeMember = vi.fn(async () => Promise.reject(apiError(403, "forbidden")));
    await openApp({ sync: withAgents(CREATED), social: social(), api: { removeMember }, handlers });
    await openProfile();
    await openTakeOut();
    await askOut("安的助手");
    expect(topDialog().textContent).toContain("把 安的助手 移出群聊？安的助手将不再在这个群里回复。");
    expect(topDialog().textContent).not.toContain("对方会立刻失去");
    await click(topButton("确认移出"));
    expect(toastText()).toBe("只有群主和 Agent 的主人可以把 Agent 移出群聊。");
    await click(topButton("取消"));
    await askOut("阿波");
    expect(topDialog().textContent).toContain("对方会立刻失去这个群聊的全部内容");
    await click(topButton("确认移出"));
    expect(toastText()).toBe("只有群主可以把成员移出群聊。");
  });
});

describe("renaming", () => {
  it("the creator renames with the same 1–60 rule; saving is disabled until the name changes", async () => {
    const renameGroup = vi.fn(async (id, title) => {
      env.sync = () => syncOf([direct(D1, ANN), group(G1, { title, lastSeq: 2, readSeq: 1 })]);
      return { id, title };
    });
    const { env } = await openApp({ sync: baseSync, social: social(), api: { renameGroup } });
    await openProfile();
    const input = () => screen.getByLabelText("群名称");
    expect(button("保存").disabled).toBe(true);
    fireEvent.change(input(), { target: { value: "   " } });
    await click(button("保存"));
    expect(sideText()).toContain("请输入群名称");
    fireEvent.change(input(), { target: { value: "字".repeat(61) } });
    await click(button("保存"));
    expect(sideText()).toContain("群名称最多 60 个字");
    fireEvent.change(input(), { target: { value: "\u200B" } });
    await click(button("保存"));
    expect(sideText()).toContain("群名称需要包含看得见的文字");
    expect(renameGroup).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: "  下周也去  " } });
    await click(button("保存"));
    expect(renameGroup).toHaveBeenCalledWith(G1, "下周也去");
    expect(toastText()).toBe("群名称已修改");
    expect(document.querySelector(".side-hero strong").textContent).toBe("下周也去");
    expect(rowNames()).toContain("下周也去");
  });

  it("renamed elsewhere while the page is open: a box nobody typed in has the new name and nothing to save; what somebody typed stays, until it is the name", async () => {
    let title = "周末小组";
    const renameGroup = vi.fn(async (id, name) => ({ id, title: (title = name) }));
    const { transport } = await openApp({ sync: baseSync, social: social(), api: { renameGroup } });
    transport.handlers.conversation = () => group(G1, { title, lastSeq: 2, readSeq: 1 });
    const renamedElsewhere = async (name) => {
      title = name;
      await push(transport, { type: "conversation", id: G1 });
      await flush();
    };
    await openProfile();
    const input = () => screen.getByLabelText("群名称");
    await renamedElsewhere("下周也去");
    expect(document.querySelector(".side-hero strong").textContent).toBe("下周也去");
    expect(input().value).toBe("下周也去");
    expect(button("保存").disabled).toBe(true);
    fireEvent.change(input(), { target: { value: "周日小组 " } });
    await renamedElsewhere("下个月再去");
    expect(input().value).toBe("周日小组 ");
    await click(button("保存"));
    expect(renameGroup).toHaveBeenCalledWith(G1, "周日小组");
    await renamedElsewhere("明年再去");
    expect(input().value).toBe("明年再去");
    expect(button("保存").disabled).toBe(true);
  });

  it.each([
    ["forbidden", 403, "只有群主可以修改群名称。"],
    ["not_found", 404, "你已不在这个群聊中。"],
    ["invalid_request", 400, "群名称需要 1–60 个字，且只能一行。"],
    ["rate_limited", 429, "操作太频繁了，请稍等一分钟再试。"],
  ])("a refusal (%s) is a Chinese toast", async (code, status, text) => {
    await openApp({ sync: baseSync, social: social(), api: { renameGroup: vi.fn(async () => Promise.reject(apiError(status, code))) } });
    await openProfile();
    fireEvent.change(screen.getByLabelText("群名称"), { target: { value: "新名字" } });
    await click(button("保存"));
    expect(toastText()).toBe(text);
  });
});

describe("转让群主", () => {
  const AGENT = [agentPrincipal(AG2, "clerk", "书记员")];
  const openWith = async ({ members, api = {}, ...rest } = {}) => {
    await openApp({ sync: () => syncOf([group(G1, { ...(members ? { members } : {}), ...rest, lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")], AGENT), social: social(), api });
    await openProfile();
  };
  const rows = () => [...dialog().querySelectorAll("label")];
  const named = (row) => row.querySelector("input + * + span").textContent;
  const pick = (name) => click(rows().find((row) => named(row).startsWith(name)).querySelector("input"));

  it("one of the other people is picked, and the button says who; what it means stands there before it is pressed", async () => {
    const handOverGroup = vi.fn(async () => ({ ok: true }));
    await openWith({ api: { handOverGroup } });
    await click(inSide().getByRole("button", { name: "转让群主" }));
    expect(rows().map(named)).toEqual(["阿波 @bo", "小安 @ann"]);
    expect(dialogButton("转让").disabled).toBe(true);
    await pick("小安");
    expect(dialog().textContent).toContain("以后由小安管这个群：改群名、发群公告、移出成员都归小安。你想要回来，得由小安转给你。");
    await click(dialogButton("转让给小安"));
    expect(handOverGroup).toHaveBeenCalledWith(G1, ANN);
    expect(toastText()).toBe("已把群主转让给小安");
    expect(dialog()).toBeNull();
  });

  it("neither an Agent nor whoever only watches is offered; with nobody left to offer there is no button, and another's group has none", async () => {
    await openWith({ members: [MEMBER(ME_ID, true), MEMBER(ANN), { id: BO, role: "observer", isCreator: false }, MEMBER(AG2)] });
    await click(inSide().getByRole("button", { name: "转让群主" }));
    expect(rows().map(named)).toEqual(["小安 @ann"]);
    cleanup();
    await openWith({ members: [MEMBER(ME_ID, true), { id: BO, role: "observer", isCreator: false }, MEMBER(AG2)] });
    expect(inSide().queryByRole("button", { name: "转让群主" })).toBeNull();
    cleanup();
    await openWith({ creatorId: ANN, members: [MEMBER(ANN, true), MEMBER(ME_ID), MEMBER(BO)] });
    expect(inSide().queryByRole("button", { name: "转让群主" })).toBeNull();
  });

  it("whoever was picked leaves meanwhile: nobody is picked; a refusal is said and the dialog stays", async () => {
    const handOverGroup = vi.fn(async () => Promise.reject(apiError(403, "forbidden")));
    const entry = (members) => group(G1, { members, lastSeq: 1, readSeq: 1 });
    let now = [MEMBER(ME_ID, true), MEMBER(ANN), MEMBER(BO)];
    const { transport } = await openApp({ sync: () => syncOf([entry(now)], [wire(G1, 1, ANN, "大家好")]), social: social(), api: { handOverGroup, getConversation: async () => entry(now) } });
    await openProfile();
    await click(inSide().getByRole("button", { name: "转让群主" }));
    await pick("小安");
    now = [MEMBER(ME_ID, true), MEMBER(BO)];
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect(rows().map(named)).toEqual(["阿波 @bo"]);
    expect(dialogButton("转让").disabled).toBe(true);
    await pick("阿波");
    await click(dialogButton("转让给阿波"));
    expect(toastText()).toBe("没能转让：你可能已经不是群主了，或者对方的账号现在用不了。");
    expect(dialog()).toBeTruthy();
  });

  it("leaving says that it can be handed on first, where there is a choice", async () => {
    const said = "想交给别人，先在群资料里转让群主。";
    await openWith();
    await click(inSide().getByRole("button", { name: "退出群聊" }));
    expect(dialog().textContent).toContain(said);
    cleanup();
    await openWith({ members: [MEMBER(ME_ID, true), MEMBER(ANN)] });
    await click(inSide().getByRole("button", { name: "退出群聊" }));
    expect(dialog().textContent).toContain("你是群主。");
    expect(dialog().textContent).not.toContain(said);
  });
});

describe("leaving", () => {
  const leaveNow = async () => {
    await click(button("退出群聊"));
    await click(dialogButton("确认退出"));
  };

  it("退出群聊 asks first, since the history is gone for good; 取消 leaves everything as it was", async () => {
    const leaveGroup = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: othersGroup, social: social(), api: { leaveGroup } });
    await openProfile();
    await click(button("退出群聊"));
    expect(screen.getByRole("dialog", { name: "退出群聊「周末小组」" })).toBeTruthy();
    expect(dialog().textContent).toContain("退出后你不会再收到这个群的消息，也看不到群里的历史消息。");
    await click(dialogButton("取消"));
    expect(dialog()).toBeNull();
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(button("退出群聊")).toBeTruthy();
  });

  it("a member leaves, lands on the empty chat pane, and is told 已退出群聊 (never 你已不在该会话中)", async () => {
    const answer = deferred();
    const leaveGroup = vi.fn(() => answer.promise);
    const { transport } = await openApp({ sync: othersGroup, social: social(), api: { leaveGroup } });
    await openProfile();
    const toasts = watchToasts();
    await leaveNow();
    expect(leaveGroup).toHaveBeenCalledWith(G1, false);
    // already away from it while the answer is on its way; the service's own push for me arrives first: no removal notice
    expect(mainText()).toBe("选择一个会话开始聊天");
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(toastText()).toBeNull();
    await act(async () => answer.resolve({ ok: true }));
    await flush();
    expect(rowNames()).toEqual(["小安"]);
    expect(toastText()).toBe("已退出群聊");
    await elapse(10_000);
    toasts.stop();
    expect(toasts.seen).toEqual(["已退出群聊"]);
  });

  it("after 退出群聊, Back three times: never a trap, the stack never grows, and no 「你已不在该会话中」 for a leave I chose", async () => {
    const answer = deferred();
    const leaveGroup = vi.fn(() => answer.promise);
    const { transport } = await openApp({ sync: othersGroup, social: social(), api: { leaveGroup } });
    await openProfile();
    await leaveNow();
    await push(transport, { type: "gone", id: G1 });
    await act(async () => answer.resolve({ ok: true }));
    await flush();
    const length = window.history.length;
    let index = window.history.state.index;
    const toasts = watchToasts();
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        window.history.back();
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(window.history.length).toBeLessThanOrEqual(length);
      expect(window.history.state.index).toBeLessThanOrEqual(index);
      index = window.history.state.index;
    }
    toasts.stop();
    expect(index).toBe(0);
    // (A leave I chose says nothing at all afterwards.)
    expect(toasts.seen).toEqual([]);
  });

  it("the creator is told who takes over: the earliest remaining member", async () => {
    await openApp({ sync: baseSync, social: social() });
    await openProfile();
    await click(button("退出群聊"));
    expect(dialog().textContent).toContain("你是群主。");
    expect(dialog().textContent).toContain("最早加入的成员小安会成为新的群主");
  });

  it("the creator of a group where I am the only one left is told it closes", async () => {
    const sync = () => syncOf([direct(D1, ANN), group(G1, { members: [MEMBER(ME_ID, true)] })]);
    await openApp({ sync, social: social() });
    await openProfile();
    await click(button("退出群聊"));
    expect(dialog().textContent).toContain("你是群里的最后一位成员，退出后这个群会关闭。");
  });

  it("when the earliest member is not known by name here, it says so generally instead of naming someone", async () => {
    const stranger = "00000000-0000-4000-8000-0000000000ee";
    const sync = () => syncOf([direct(D1, ANN), group(G1, { members: [MEMBER(ME_ID, true), MEMBER(stranger), MEMBER(ANN)] })]);
    await openApp({ sync, social: social() });
    await openProfile();
    await click(button("退出群聊"));
    expect(dialog().textContent).toContain("退出后，最早加入的成员会成为新的群主。");
    expect(dialog().textContent).not.toContain("小安会成为");
  });

  it("the creator leaves: same navigation and toast", async () => {
    const answer = deferred();
    const { transport } = await openApp({ sync: baseSync, social: social(), api: { leaveGroup: vi.fn(() => answer.promise) } });
    await openProfile();
    await leaveNow();
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(toastText()).toBeNull();
    await act(async () => answer.resolve({ ok: true }));
    await flush();
    expect(toastText()).toBe("已退出群聊");
    expect(mainText()).toBe("选择一个会话开始聊天");
  });

  it("a refusal brings the group back with its reason", async () => {
    await openApp({ sync: baseSync, social: social(), api: { leaveGroup: vi.fn(async () => Promise.reject(apiError(429, "rate_limited"))) } });
    await openProfile();
    await leaveNow();
    expect(toastText()).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(rowNames()).toContain("周末小组");
    expect(document.querySelector(".side-hero strong").textContent).toBe("周末小组");
    expect(button("退出群聊")).toBeTruthy();
  });

  it("a group I left on my other device still says 你已不在该会话中 (one somebody took me out of says so over the list: taken-out.test.jsx)", async () => {
    const { transport } = await openApp({ sync: othersGroup, social: social() });
    await openChat("周末小组");
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(toastText()).toBe("你已不在该会话中");
  });
});
