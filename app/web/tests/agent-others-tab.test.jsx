// @vitest-environment jsdom
// Agent social, A11b: the 「别人」 tab of an Agent's page: the one question and its three answers, the dry run before a save that would end
// accesses, the people in, the requests; and 「小助手和别人的对话」 (only the conversations I watch for this Agent), which stands under
// 参与的会话 and not here. Every line names the Agent (design §8).
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, A1, AG1, BO, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, usageOf, wire } from "./fixtures.js";
import { NOW, button, click, dialog, elapse, flush, inMain, installBrowser, openApp, toastText } from "./harness.jsx";
import { POLICY_OPTIONS, policyQuestion } from "../src/pages/AgentOthers.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGX = "00000000-0000-4000-8000-0000000000b7"; // another Agent of mine
const sid = (n) => `00000000-0000-4000-8000-${String(2000 + n).padStart(12, "0")}`;
const watched = (n, agentId, other = ANN, fields = {}) => ({
  id: sid(n),
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: { ok: true },
  social: { participants: [agentId, other], agents: [{ id: agentId, ownerId: "00000000-0000-4000-8000-0000000000a1" }] },
  members: [
    { id: other, role: "speaker", isCreator: false },
    { id: agentId, role: "speaker", isCreator: false },
    { id: "00000000-0000-4000-8000-0000000000a1", role: "observer", isCreator: false },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  ...fields,
});
const subject = (id, name, handle) => ({ id, handle, displayName: name, avatarVersion: 0, kind: "human" });
// (An Agent as the service makes it since 083: 「我的好友可以直接添加」, nobody picked.)
const contactsOf = (over = {}) => ({
  policy: "contacts",
  picked: false,
  picks: [],
  rows: [
    { subject: subject(ANN, "小安", "ann"), state: "live", basis: "approved", since: "2026-11-16T00:00:00Z", until: null, endReason: null, conversationId: sid(1) },
    { subject: subject(BO, "阿波", "bob"), state: "requested", basis: null, since: "2026-11-16T00:00:00Z", until: "2026-11-23T12:00:00.000Z", endReason: null, conversationId: null },
    { subject: subject("00000000-0000-4000-8000-0000000000e9", "旧人", "old"), state: "ended", basis: null, since: "2026-11-01T00:00:00Z", until: null, endReason: "left", conversationId: null },
  ],
  conversations: [],
  ...over,
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
async function openTab({ contacts = contactsOf(), convs = [], api = {}, friends = [], agentContacts = () => ({ mine: [], waiting: [] }), more = [] } = {}) {
  // `more`: other Agents of mine on the list ({agent, principal}); `contacts` may answer per Agent (a function of its id).
  const agents = [agentOf(AG1, { intro: "陪你规划旅行", model: { source: "site", id: "free-1" } }), ...more.map((m) => m.agent)];
  const principals = [...PRINCIPALS, agentPrincipal(AG1), ...more.map((m) => m.principal)];
  const lane = {
    getAgentContacts: vi.fn(async (id) => structuredClone(typeof contacts === "function" ? contacts(id) : contacts)),
    putContactPolicy: vi.fn(async () => ({ ends: 0 })),
    approveAgentContact: vi.fn(async () => ({ state: "live", conversationId: sid(2) })),
    declineAgentContact: vi.fn(async () => ({ ok: true })),
    removeAgentContact: vi.fn(async () => ({ ok: true })),
    ...api,
  };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), ...convs], [wire(sid(1), 1, ANN, "你好")], principals), social: { enabled: true } }),
    social: { friends, incoming: [], outgoing: [], blocked: [] },
    api: { getModels: vi.fn(async () => MODELS), listProviders: vi.fn(async () => ({ providers: [] })), getUsage: vi.fn(async () => usageOf()), listAgents: vi.fn(() => new Promise(() => {})), ...lane },
    handlers: { agents: () => ({ agents }), models: () => MODELS, agentContacts },
  });
  fireEvent.click(rail(/^Agent/));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "别人" }));
  return { ...app, lane };
}
const radio = (name) => within(inMain().getByRole("group", { name: policyQuestion("小助手") })).getByRole("radio", { name });

describe("the question", () => {
  it("is 「谁可以添加小助手」 with the three answers worded as the plan has them, the service's setting chosen", async () => {
    await openTab({ contacts: contactsOf({ policy: "contacts" }) });
    expect(policyQuestion("小助手")).toBe("谁可以添加小助手");
    expect(inMain().getByRole("group", { name: "谁可以添加小助手" })).toBeTruthy();
    expect(POLICY_OPTIONS.map(([, label]) => label)).toEqual(["需要我同意", "我的好友可以直接添加", "不让别人添加"]);
    for (const label of ["需要我同意", "我的好友可以直接添加", "不让别人添加"]) expect(radio(label)).toBeTruthy();
    expect(radio("我的好友可以直接添加").checked).toBe(true);
    expect(radio("需要我同意").checked).toBe(false);
  });

  it("a new Agent (the service's default since 083, `contacts` with no picks): 「我的好友可以直接添加」 is chosen, 「只让其中几位好友」 is not, nothing to save; 「需要我同意」 is still one press away", async () => {
    const { lane } = await openTab({ contacts: contactsOf({ rows: [] }) });
    expect(radio("我的好友可以直接添加").checked).toBe(true);
    expect([radio("需要我同意").checked, radio("不让别人添加").checked]).toEqual([false, false]);
    expect(screen.getByLabelText("只让其中几位好友").checked).toBe(false);
    expect(screen.queryByRole("list", { name: "可以直接添加的好友" })).toBeNull();
    expect(button("保存").disabled).toBe(true);
    fireEvent.click(radio("需要我同意"));
    await flush();
    await click(button("保存"));
    expect(lane.putContactPolicy).toHaveBeenNthCalledWith(1, AG1, { policy: "ask", picked: false, picks: [], dryRun: true });
    expect(lane.putContactPolicy).toHaveBeenNthCalledWith(2, AG1, { policy: "ask", picked: false, picks: [] });
  });

  it("「只让其中几位好友」 stands right under 「我的好友可以直接添加」, the answer it narrows, before 「不让别人添加」", async () => {
    await openTab();
    const question = inMain().getByRole("group", { name: policyQuestion("小助手") });
    expect([...question.querySelectorAll("label")].map((l) => l.textContent)).toEqual(["需要我同意", "我的好友可以直接添加", "只让其中几位好友", "不让别人添加"]);
  });

  it("under 「我的好友可以直接添加」, 「只让其中几位好友」 opens the checklist of my friends, as 通讯录 orders them; the picks are sent", async () => {
    const friends = [
      { id: ANN, handle: "ann", displayName: "小安", avatarVersion: 0 },
      { id: BO, handle: "bob", displayName: "阿波", avatarVersion: 0 },
    ];
    const { lane } = await openTab({ friends, contacts: contactsOf({ policy: "ask" }) });
    expect(screen.queryByLabelText("只让其中几位好友")).toBeNull();
    fireEvent.click(radio("我的好友可以直接添加"));
    await flush();
    fireEvent.click(screen.getByLabelText("只让其中几位好友"));
    await flush();
    const list = screen.getByRole("list", { name: "可以直接添加的好友" });
    // (With the account name, as in every list one of my friends is picked from: two of them may bear one name.)
    expect([...list.querySelectorAll("small")].map((x) => x.textContent)).toEqual(["@bob", "@ann"]);
    fireEvent.click(within(list).getByLabelText(/^小安/));
    await flush();
    await click(button("保存"));
    expect(lane.putContactPolicy).toHaveBeenNthCalledWith(1, AG1, { policy: "contacts", picked: true, picks: [ANN], dryRun: true });
    expect(lane.putContactPolicy).toHaveBeenNthCalledWith(2, AG1, { policy: "contacts", picked: true, picks: [ANN] });
  });
});

describe("review #5 (friends-default): the tab is the Agent's own", () => {
  const AGX_ROW = { agent: agentOf(AGX, { handle: "writer", name: "小书" }), principal: agentPrincipal(AGX, "writer", "小书") };
  const listRow = (name) => within(document.querySelector(".list-col")).getByText(name, { selector: ".row-name" });
  const radioOf = (agentName, label) => within(inMain().getByRole("group", { name: policyQuestion(agentName) })).getByRole("radio", { name: label });

  it("from a default Agent's 「别人」 to another Agent's on 需要我同意, then on 不让别人添加: each shows ITS setting, and 保存 waits for a change", async () => {
    let other = "ask";
    const { lane } = await openTab({ more: [AGX_ROW], contacts: (id) => (id === AGX ? contactsOf({ policy: other, rows: [] }) : contactsOf()) });
    expect(radio("我的好友可以直接添加").checked).toBe(true);
    expect(button("保存").disabled).toBe(true);
    await click(listRow("小书"));
    await flush();
    expect(lane.getAgentContacts).toHaveBeenLastCalledWith(AGX);
    expect(radioOf("小书", "需要我同意").checked).toBe(true);
    expect(radioOf("小书", "我的好友可以直接添加").checked).toBe(false);
    expect(button("保存").disabled).toBe(true);
    // Back to the first, and to the second once its setting is 不让别人添加.
    await click(listRow("小助手"));
    await flush();
    expect(radio("我的好友可以直接添加").checked).toBe(true);
    other = "none";
    await click(listRow("小书"));
    await flush();
    expect(radioOf("小书", "不让别人添加").checked).toBe(true);
    expect(button("保存").disabled).toBe(true);
    expect(lane.putContactPolicy).not.toHaveBeenCalled();
  });

  it("an unedited form follows a new value from the service (the tab's reload after the social fetch)", async () => {
    const until = new Date(NOW + 90_000).toISOString();
    const base = contactsOf();
    const rows = base.rows.map((r) => (r.state === "requested" ? { ...r, until } : r));
    let waiting = [{ agentId: AG1, subject: subject(BO, "阿波", "bob"), since: "2026-11-16T00:00:00Z", until }];
    const { lane } = await openTab({ contacts: { ...base, rows }, agentContacts: () => ({ mine: [], waiting }) });
    expect(radio("我的好友可以直接添加").checked).toBe(true);
    // Set elsewhere (another device) to 需要我同意 meanwhile; the next load brings it.
    lane.getAgentContacts.mockImplementation(async () => structuredClone({ ...base, policy: "ask", rows: rows.filter((r) => r.state !== "requested") }));
    const loads = lane.getAgentContacts.mock.calls.length;
    waiting = [];
    await elapse(2 * 60_000);
    await flush();
    expect(lane.getAgentContacts.mock.calls.length).toBe(loads + 1);
    expect(radio("需要我同意").checked).toBe(true);
    expect(button("保存").disabled).toBe(true);
  });
});

describe("a save", () => {
  it("the dialog counts everyone it touches, also those whose request still waits, and says what happens to them (A-5 re-review)", async () => {
    const ends = (n) => ({ putContactPolicy: vi.fn(async () => ({ ends: n })) });
    await openTab({ api: ends(1) });
    fireEvent.click(radio("不让别人添加"));
    await flush();
    await click(button("保存"));
    expect(within(dialog()).getByRole("heading", { name: "这样会影响 1 个人" })).toBeTruthy();
    expect(within(dialog()).getByText("对方不能再和小助手聊天，也找不到了。还在等你同意的申请会取消。这不改变谁能在群里 @ 小助手，那由“群里谁可以叫小助手”决定。")).toBeTruthy();
    cleanup();
    await openTab({ api: ends(3), contacts: contactsOf({ policy: "ask" }) });
    fireEvent.click(radio("我的好友可以直接添加"));
    await flush();
    await click(button("保存"));
    expect(within(dialog()).getByRole("heading", { name: "这样会影响 3 个人" })).toBeTruthy();
    expect(within(dialog()).getByText("他们不能再和小助手聊天。想再聊要重新申请，由你同意。这不改变谁能在群里 @ 小助手，那由“群里谁可以叫小助手”决定。")).toBeTruthy();
  });

  it("asks dryRun first; with 0 ends it saves at once, with no dialog", async () => {
    const { lane } = await openTab();
    expect(button("保存").disabled).toBe(true);
    fireEvent.click(radio("不让别人添加"));
    await flush();
    await click(button("保存"));
    expect(lane.putContactPolicy).toHaveBeenCalledTimes(2);
    expect(lane.putContactPolicy.mock.calls[0][1]).toEqual({ policy: "none", picked: false, picks: [], dryRun: true });
    expect(lane.putContactPolicy.mock.calls[1][1]).toEqual({ policy: "none", picked: false, picks: [] });
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("已保存");
  });

  it("with 12 ends it asks first, in a dialog titled with the number, and nothing is written until 确定; 取消 writes nothing", async () => {
    const { lane } = await openTab({ api: { putContactPolicy: vi.fn(async (_id, body) => (body.dryRun ? { ends: 12 } : { ends: 12 })) } });
    fireEvent.click(radio("不让别人添加"));
    await flush();
    await click(button("保存"));
    expect(dialog()).not.toBeNull();
    expect(within(dialog()).getByRole("heading", { name: "这样会影响 12 个人" })).toBeTruthy();
    expect(lane.putContactPolicy).toHaveBeenCalledTimes(1);
    // For 不让别人添加 nobody can find it or ask again: the body does not promise a new request (A-5 review m1).
    expect(within(dialog()).getByText("他们不能再和小助手聊天，也找不到了。还在等你同意的申请会取消。这不改变谁能在群里 @ 小助手，那由“群里谁可以叫小助手”决定。")).toBeTruthy();
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(dialog()).toBeNull();
    expect(lane.putContactPolicy).toHaveBeenCalledTimes(1);
    await click(button("保存"));
    await click(within(dialog()).getByRole("button", { name: "确定" }));
    expect(lane.putContactPolicy).toHaveBeenCalledTimes(3);
    expect(lane.putContactPolicy.mock.calls[2][1]).toEqual({ policy: "none", picked: false, picks: [] });
    expect(dialog()).toBeNull();
  });
});

describe("the people, the requests and the conversations", () => {
  it("lists who is in (移除) and the requests that wait (同意, 拒绝); an ended row is in neither", async () => {
    const { lane } = await openTab();
    const people = within(inMain().getByRole("list", { name: "已添加小助手的人" }));
    expect(people.getByText("小安")).toBeTruthy();
    expect(people.queryByText("旧人")).toBeNull();
    await click(people.getByRole("button", { name: "移除" }));
    expect(lane.removeAgentContact).toHaveBeenCalledWith(AG1, ANN);
    const requests = within(inMain().getByRole("list", { name: "申请" }));
    expect(requests.getByText("阿波")).toBeTruthy();
    await click(requests.getByRole("button", { name: "同意" }));
    expect(lane.approveAgentContact).toHaveBeenCalledWith(AG1, BO);
    await click(within(inMain().getByRole("list", { name: "申请" })).getByRole("button", { name: "拒绝" }));
    expect(lane.declineAgentContact).toHaveBeenCalledWith(AG1, BO);
  });

  it("a request that runs out while the tab is shown stops offering 同意 and 拒绝 at that minute and reads 已过期 (held until the next load)", async () => {
    const base = contactsOf();
    const rows = base.rows.map((r) => (r.state === "requested" ? { ...r, until: new Date(NOW + 90_000).toISOString() } : r));
    await openTab({ contacts: { ...base, rows } });
    const requests = () => within(inMain().getByRole("list", { name: "申请" }));
    expect(requests().getByRole("button", { name: "同意" })).toBeTruthy();
    await elapse(2 * 60_000);
    expect(requests().getByText("阿波")).toBeTruthy();
    expect(requests().queryByRole("button", { name: "同意" })).toBeNull();
    expect(requests().queryByRole("button", { name: "拒绝" })).toBeNull();
    expect(requests().getByText("已过期")).toBeTruthy();
  });

  it("once it runs out the social fetch is asked for, and the tab loads again: the service's answer has no such request, and the row goes", async () => {
    const until = new Date(NOW + 90_000).toISOString();
    const base = contactsOf();
    let rows = base.rows.map((r) => (r.state === "requested" ? { ...r, until } : r));
    let waiting = [{ agentId: AG1, subject: subject(BO, "阿波", "bob"), since: "2026-11-16T00:00:00Z", until }];
    const { lane } = await openTab({ contacts: { ...base, rows }, agentContacts: () => ({ mine: [], waiting }) });
    lane.getAgentContacts.mockImplementation(async () => structuredClone({ ...base, rows }));
    expect(within(inMain().getByRole("list", { name: "申请" })).getByText("阿波")).toBeTruthy();
    const loads = lane.getAgentContacts.mock.calls.length;
    rows = rows.filter((r) => r.state !== "requested");
    waiting = [];
    await elapse(2 * 60_000);
    await flush();
    expect(lane.getAgentContacts.mock.calls.length).toBe(loads + 1);
    expect(inMain().queryByRole("list", { name: "申请" })).toBeNull();
    expect(inMain().getByText("没有等你同意的申请。")).toBeTruthy();
  });

  it("「小助手和别人的对话」 lists only the conversations I watch for this Agent: not another Agent's, not one I speak in, not the Agent's own", async () => {
    const mine = watched(1, AG1, ANN);
    const another = watched(2, AGX, BO);
    const visiting = { ...watched(3, AGX, ANN), myRole: "speaker", social: { participants: ["00000000-0000-4000-8000-0000000000a1", AGX], agents: [{ id: AGX, ownerId: BO }] } };
    await openTab({ convs: [mine, another, visiting] });
    // (With who may add it, no chats: they would stand twice, and here at the end of the last tab nobody found them.)
    expect(inMain().queryByRole("list", { name: "小助手和别人的对话" })).toBeNull();
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(inMain().getAllByRole("listitem")[0].textContent).toContain("Agent 私聊");
    const list = inMain().getByRole("list", { name: "小助手和别人的对话" });
    expect(within(list).getAllByRole("button")).toHaveLength(1);
    expect(within(list).getByText("小安")).toBeTruthy();
    expect(within(list).getByText("小安：你好")).toBeTruthy();
    await click(within(list).getByRole("button"));
    expect(document.querySelector(".chat")).toBeTruthy();
  });

  it("a deleted Agent's chats with others are still found on its page, though its 「别人」 is gone", async () => {
    await openTab({
      convs: [watched(2, AGX, BO)],
      more: [{ agent: agentOf(AGX, { handle: "old", name: "老伙计", deleted: true }), principal: { ...agentPrincipal(AGX, "old", "老伙计"), deleted: true } }],
    });
    await click(within(document.querySelector(".list-col")).getByRole("button", { name: /^已删除/ }));
    await click(within(document.querySelector(".list-col")).getByText("老伙计", { selector: ".row-name" }));
    expect(inMain().queryByRole("tab", { name: "别人" })).toBeNull();
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(within(inMain().getByRole("list", { name: "老伙计和别人的对话" })).getByText("阿波")).toBeTruthy();
  });

  it("with nothing yet, it says so; nothing of this is asked while the switch is off (the pill is not even there)", async () => {
    await openTab({ contacts: contactsOf({ rows: [] }) });
    expect(inMain().getByText("还没有人添加小助手。")).toBeTruthy();
    expect(inMain().getByText("没有等你同意的申请。")).toBeTruthy();
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    expect(inMain().queryByText("小助手和别人的对话")).toBeNull();
  });
});

describe("the share link (find-agent D2): 「复制链接」 on the Agent's own 「别人」 tab", () => {
  it("copies the link to the Agent's card, by its id on this site, and says so", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await openTab();
    expect(inMain().getByText("把链接发给别人，对方打开就能找到小助手。")).toBeTruthy();
    await click(inMain().getByRole("button", { name: "复制链接" }));
    expect(writeText).toHaveBeenCalledWith(`${location.origin}/a/${AG1}`);
    expect(toastText()).toBe("已复制");
  });

  it("a refused clipboard says so in the words a message's 复制 uses", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) } });
    document.execCommand = vi.fn(() => false);
    await openTab();
    await click(inMain().getByRole("button", { name: "复制链接" }));
    expect(toastText()).toBe("没能复制，请再试一次");
  });

  it("while nobody may add it (不让别人添加) there is no link to give", async () => {
    await openTab({ contacts: contactsOf({ policy: "none" }) });
    expect(inMain().queryByRole("button", { name: "复制链接" })).toBeNull();
  });
});

it("each application shows the full handle and names the Agent's owner", async () => {
  const human = contactsOf().rows[1];
  const agent = { ...subject(AGX, "阿波", "ann.helper"), kind: "agent", ownerId: ANN, ownerName: "小安" };
  await openTab({ contacts: contactsOf({ rows: [human, { ...human, subject: agent }] }) });
  const rows = within(inMain().getByRole("list", { name: "申请" })).getAllByRole("listitem");
  expect(rows[0].textContent).toContain("@bob");
  expect(rows[1].textContent).toContain("@ann.helper");
  expect(rows[1].textContent).toContain("小安的 Agent");
});

it("the first contacts read can be retried without leaving the tab", async () => {
  const getAgentContacts = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(contactsOf());
  await openTab({ api: { getAgentContacts } });
  await click(inMain().getByRole("button", { name: "重试" }));
  expect(radio("我的好友可以直接添加").checked).toBe(true);
});
