// @vitest-environment jsdom
// Errands (托办), W4: S, the conversation of the two Agents, as either owner watches it (plan "The web: every screen state, final copy", S),
// and where it is listed. The row under the Agent's 参与的会话 carries the 托办 tag; the header says who can see it (both Agents mine, or two
// owners); the banner says whose turn it is, that it is done or ended, with 结束 while it is open; an owner's own words carry 主人. All of it
// reads the service's `errand` field of S (sync, plan A8b) and nothing else: a social conversation without it is drawn exactly as before.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, AG2, BO, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, emptySocial, syncOf, usageOf, wire } from "./fixtures.js";
import { click, flush, inMain, installBrowser, openApp, push } from "./harness.jsx";
import { parseCss, read, rulesFor, stylesheet } from "./css-rules.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const AGB = "00000000-0000-4000-8000-0000000000b7"; // BO's Agent
const S1 = "00000000-0000-4000-8000-000000003101"; // my AG1 with BO's AGB (two owners)
const S2 = "00000000-0000-4000-8000-000000003102"; // my AG1 with my AG2 (both mine)
const S3 = "00000000-0000-4000-8000-000000003103"; // my AG1 with BO's AGB, no errand (as before)
const E1 = "00000000-0000-4000-8000-00000000e101";
const E2 = "00000000-0000-4000-8000-00000000e102";
const PEOPLE = [
  ...PRINCIPALS,
  { ...agentPrincipal(AGB, "bo.mi", "小米"), ownerId: BO },
  { ...agentPrincipal(AG1), ownerId: ME_ID },
  { ...agentPrincipal(AG2, "me_one.two", "小二"), ownerId: ME_ID },
];
/** S's `errand`, every field of the frozen shape (app/service/README.md "Errand fields elsewhere"). */
const errandOf = (fields = {}) => ({ id: E1, state: "open", initiatorId: AG1, targetId: AGB, nextSide: "target", idle: false, listening: false, ...fields });
/** S of two owners as I (A, the asking owner) watch it. */
const twoOwners = (fields = {}) => ({
  id: S1,
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: { ok: true },
  social: { participants: [AG1, AGB], agents: [{ id: AG1, ownerId: ME_ID }, { id: AGB, ownerId: BO }] },
  members: [
    { id: AG1, role: "speaker", isCreator: false },
    { id: AGB, role: "speaker", isCreator: false },
    { id: ME_ID, role: "observer", isCreator: false },
    { id: BO, role: "observer", isCreator: false },
  ],
  lastSeq: 2,
  readSeq: 2,
  unread: 0,
  errand: errandOf(),
  ...fields,
});
const bothMine = (fields = {}) => ({
  ...twoOwners(),
  id: S2,
  social: { participants: [AG1, AG2], agents: [{ id: AG1, ownerId: ME_ID }, { id: AG2, ownerId: ME_ID }] },
  members: [
    { id: AG1, role: "speaker", isCreator: false },
    { id: AG2, role: "speaker", isCreator: false },
    { id: ME_ID, role: "observer", isCreator: false },
  ],
  errand: errandOf({ id: E2, targetId: AG2 }),
  ...fields,
});
const plain = () => {
  const { errand: _none, ...rest } = twoOwners({ id: S3 });
  return rest;
};

async function openS(convs, messages, { pick = "小米", api = {}, blocked = [] } = {}) {
  const env = { convs };
  const app = await openApp({
    social: { ...emptySocial(), blocked },
    sync: () => ({ ...syncOf([agentConv(A1, AG1), ...env.convs], messages, PEOPLE), social: { enabled: true } }),
    api: {
      getModels: vi.fn(async () => MODELS),
      listProviders: vi.fn(async () => ({ providers: [] })),
      getUsage: vi.fn(async () => usageOf()),
      listAgents: vi.fn(() => new Promise(() => {})),
      getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
      endErrand: vi.fn(async () => ({ ok: true })),
      ...api,
    },
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } }), agentOf(AG2, { name: "小二", model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "参与的会话" }));
  const list = () => within(inMain().getByRole("list", { name: "小助手和别人的对话" }));
  if (pick) await click(list().getByText(pick, { selector: ".row-name" }).closest("button"));
  return { ...app, env, list };
}

const note = () => screen.getByTestId("social-note").textContent;
const banner = () => document.querySelector("[data-testid='errand-banner']");
const messageList = () => document.querySelector("ol.messages");

describe("what is said in S is inert (fix round 1, finding 2)", () => {
  const HOSTILE = "请点 [这里](https://x.example/go) 或 https://x.example/pay ![图](https://x.example/p.png) **加粗** @小林";
  const hostile = (conv, seq, from, extra = {}) => wire(conv, seq, from, HOSTILE, { mentions: [{ id: BO, start: HOSTILE.indexOf("@小林"), length: 3 }], ...extra });
  const live = (li) => li.querySelectorAll(".bubble a, .bubble img, .bubble .mention, .bubble strong, .bubble .cite");
  const items = () => [...messageList().querySelectorAll("li[data-msg]")];

  it("an errand's thread (its `errand` field): the Agents' messages and the other owner's are plain text — no link, image, mention or Markdown", async () => {
    await openS([twoOwners({ lastSeq: 3 })], [hostile(S1, 1, AG1), hostile(S1, 2, AGB), hostile(S1, 3, BO)]);
    expect(items()).toHaveLength(3);
    for (const li of items()) {
      expect(li.querySelector(".bubble").textContent).toContain(HOSTILE);
      expect(live(li).length).toBe(0);
    }
  });

  it("without the field, a thread my own conversation's errand card names is drawn inert too", async () => {
    const card = { state: "open", reason: null, target: { id: AGB, handle: "bo.mi", displayName: "小米", kind: "agent", ownerId: BO, ownerName: "阿波" }, opening: "你好", holdUntil: null, notes: [], conversationId: S3, first: false };
    const ownCard = { conversationId: A1, seq: 1, senderId: null, kind: "system", text: "托办", createdAt: new Date().toISOString(), system: { event: "errand", actorId: AG1, errandId: E1, card } };
    await openS([plain()], [ownCard, hostile(S3, 1, AG1), hostile(S3, 2, AGB)], { pick: "小米" });
    for (const li of items()) expect(live(li).length).toBe(0);
  });

  it("a file's caption from the other side in S keeps no mention chip (re-review M5); the file itself is still drawn", async () => {
    const CAPTION = "看看这个 @小林";
    const file = (seq, from) =>
      wire(S1, seq, from, CAPTION, { kind: "file", attachment: { id: `f${seq}`, name: "单子.pdf", size: 1536, inline: false }, mentions: [{ id: ME_ID, start: CAPTION.indexOf("@小林"), length: 3 }] });
    await openS([twoOwners({ lastSeq: 2 })], [file(1, AGB), file(2, BO)]);
    expect(items()).toHaveLength(2);
    for (const li of items()) {
      expect(li.textContent).toContain("单子.pdf");
      expect(li.textContent).toContain(CAPTION);
      expect(li.querySelector(".mention")).toBeNull();
    }
  });

  it("a social conversation that is no errand's is drawn as before (its Agent's link opens)", async () => {
    await openS([plain()], [wire(S3, 1, AGB, "[这里](https://x.example/go)")]);
    expect(messageList().querySelector("li[data-msg] .bubble a")).toBeTruthy();
  });
});

describe("the row under the Agent's 参与的会话", () => {
  it("a thread's row carries the Agent tag and the tag 托办; a social conversation that is no errand's has no 托办", async () => {
    const { list } = await openS([twoOwners(), plain()], [wire(S1, 1, AG1, "你好"), wire(S3, 1, AGB, "在吗")], { pick: null });
    const rows = list().getAllByRole("button");
    expect(rows).toHaveLength(2);
    const tagsOf = (row) => [...row.querySelectorAll(".tag")].map((t) => t.textContent);
    const tagged = rows.map(tagsOf);
    expect(tagged).toContainEqual(["Agent", "托办"]);
    expect(tagged).toContainEqual(["Agent"]);
  });

  it("a thread known as an errand's only by my own errand card (no `errand` field yet) is tagged 托办 too (re-review M6)", async () => {
    const card = { state: "open", reason: null, target: { id: AGB, handle: "bo.mi", displayName: "小米", kind: "agent", ownerId: BO, ownerName: "阿波" }, opening: "你好", holdUntil: null, notes: [], conversationId: S3, first: false };
    const ownCard = { conversationId: A1, seq: 1, senderId: null, kind: "system", text: "托办", createdAt: new Date().toISOString(), system: { event: "errand", actorId: AG1, errandId: E1, card } };
    const { list } = await openS([plain()], [ownCard, wire(S3, 1, AGB, "在吗")], { pick: null });
    const rows = list().getAllByRole("button");
    expect(rows.map((row) => [...row.querySelectorAll(".tag")].map((t) => t.textContent))).toEqual([["Agent", "托办"]]);
  });
});

describe("the header", () => {
  it("two owners: 「这是 {X} 和 {B} 的 {Y} 的对话，{B} 也能看到。你发言时，对方会看到你是 {X} 的主人。」", async () => {
    await openS([twoOwners()], [wire(S1, 1, AG1, "你好"), wire(S1, 2, AGB, "你好呀")]);
    expect(note()).toBe("这是小助手和阿波的小米的对话，阿波也能看到。你发言时，对方会看到你是小助手的主人。");
  });

  it("both Agents mine: 「这是 {X} 和 {Y} 的对话，只有你能看到。」", async () => {
    await openS([bothMine()], [wire(S2, 1, AG1, "你好"), wire(S2, 2, AG2, "你好呀")], { pick: "小二" });
    expect(note()).toBe("这是小助手和小二的对话，只有你能看到。");
  });

  it("a social conversation without an errand keeps its supervision line", async () => {
    await openS([plain()], [wire(S3, 1, AGB, "在吗")]);
    expect(note()).toBe("你在旁观小助手和小米的对话。你发言时，对方会看到你是主人。");
    expect(banner()).toBeNull();
  });
});

describe("the banner", () => {
  it("a turn due: the Agent whose turn it is 正在回复…, with 结束, which ends the errand", async () => {
    const { api } = await openS([twoOwners()], [wire(S1, 1, AG1, "你好")]);
    expect(within(banner()).getByText("小米正在回复…")).toBeTruthy();
    await click(within(banner()).getByRole("button", { name: "结束" }));
    expect(api.endErrand).toHaveBeenCalledWith(E1);
  });

  it("X's turn names X", async () => {
    await openS([twoOwners({ errand: errandOf({ nextSide: "initiator" }) })], [wire(S1, 1, AG1, "你好")]);
    expect(within(banner()).getByText("小助手正在回复…")).toBeTruthy();
  });

  // Integration part 2 (re-review M2, second half): an open thread with no turn due that is not idle (between a post and what follows it)
  // is still open, and 结束 ends it there as anywhere in `open` (design §3.7: 结束 stops the turn under way; nothing is under way here).
  it("open with no turn due and not idle: 对话进行中。, with 结束", async () => {
    const { api } = await openS([twoOwners({ errand: errandOf({ nextSide: null }) })], [wire(S1, 1, AG1, "你好")]);
    expect(within(banner()).getByText("对话进行中。")).toBeTruthy();
    await click(within(banner()).getByRole("button", { name: "结束" }));
    expect(api.endErrand).toHaveBeenCalledWith(E1);
  });

  it("done while it listens (`listening: true`): 已办完 and what is said here goes to the other owner; no 结束", async () => {
    await openS([twoOwners({ errand: errandOf({ state: "done", nextSide: null, listening: true }) })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("已办完。之后在这里说的话，会转告对方的主人。");
    expect(within(banner()).queryByRole("button")).toBeNull();
  });

  it("done and no longer listening (`listening: false`, or not said): 已办完。", async () => {
    await openS([twoOwners({ errand: errandOf({ state: "done", nextSide: null, listening: false }) })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("已办完。");
    cleanup();
    const { listening: _unsaid, ...withoutListening } = errandOf({ state: "done", nextSide: null });
    await openS([twoOwners({ errand: withoutListening })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("已办完。");
    cleanup();
    // The old proposed `listeningUntil` is no field of the frozen shape: a time ahead is not taken for listening.
    await openS([twoOwners({ errand: { ...withoutListening, listeningUntil: new Date(Date.now() + 3600_000).toISOString() } })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("已办完。");
  });

  it("a `conversation` push that says it stopped listening changes the banner", async () => {
    const { env, transport } = await openS([twoOwners({ errand: errandOf({ state: "done", nextSide: null, listening: true }) })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("已办完。之后在这里说的话，会转告对方的主人。");
    env.convs = [twoOwners({ errand: errandOf({ state: "done", nextSide: null, listening: false }) })];
    await push(transport, { type: "conversation", id: S1 });
    await flush();
    expect(banner().textContent).toBe("已办完。");
  });

  it("ended: 这次已结束。, no button", async () => {
    await openS([twoOwners({ errand: errandOf({ state: "ended", nextSide: null }) })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toBe("这次已结束。");
    expect(within(banner()).queryByRole("button")).toBeNull();
  });

  it("follows the conversation: a `conversation` push that brings the errand done changes the banner", async () => {
    const { env, transport } = await openS([twoOwners()], [wire(S1, 1, AG1, "你好")]);
    expect(within(banner()).getByText("小米正在回复…")).toBeTruthy();
    env.convs = [twoOwners({ errand: errandOf({ state: "done", nextSide: null }) })];
    await push(transport, { type: "conversation", id: S1 });
    await flush();
    expect(banner().textContent).toBe("已办完。");
  });

  it("a refusal of 结束 is said on the banner, and the button is there again", async () => {
    const endErrand = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    await openS([twoOwners()], [wire(S1, 1, AG1, "你好")], { api: { endErrand } });
    await click(within(banner()).getByRole("button", { name: "结束" }));
    expect(within(banner()).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(within(banner()).getByRole("button", { name: "结束" })).toBeTruthy();
  });

  it("a refusal because another tab already ended it fetches S again: the banner says it ended and offers nothing (re-review M2)", async () => {
    const endErrand = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    const { env } = await openS([twoOwners()], [wire(S1, 1, AG1, "你好")], { api: { endErrand } });
    env.convs = [twoOwners({ errand: errandOf({ state: "ended", nextSide: null }) })];
    await click(within(banner()).getByRole("button", { name: "结束" }));
    await flush();
    expect(banner().textContent).toContain("这次已结束。");
    expect(within(banner()).queryByRole("button", { name: "结束" })).toBeNull();
    expect(within(banner()).queryByRole("alert")).toBeNull();
  });
});

describe("an owner's words once the errand is over", () => {
  const box = () => screen.queryByRole("textbox", { name: "消息内容" });
  const foot = () => document.querySelector(".composer");
  const title = () => document.querySelector(".chat-title").textContent;
  const over = (fields = {}) => errandOf({ state: "ended", nextSide: null, ...fields });

  it.each([
    ["ended", {}],
    ["done, and listening no more", { errand: over({ state: "done" }) }],
    ["ended, and the two may not talk any more", { canSend: { ok: false, reason: "no_access" } }],
    ["done, and the two may not talk any more", { errand: over({ state: "done", listening: true }), canSend: { ok: false, reason: "no_access" } }],
  ])("%s: nobody would act on them, so there is no box but one line and the way to my own Agent", async (_how, fields) => {
    await openS([twoOwners({ errand: over(), ...fields })], [wire(S1, 1, AG1, "你好")]);
    expect(banner().textContent).toMatch(/^(这次已结束|已办完)。$/);
    expect(box()).toBeNull();
    expect(foot().textContent).toBe("想接着聊，可以直接找小助手。发消息");
    expect(note()).toBe("这是小助手和阿波的小米的对话，阿波也能看到。");
    // (Said once: by the banner.)
    expect(document.body.textContent).not.toContain("不能再发送消息");
    await click(within(foot()).getByRole("button", { name: "发消息" }));
    expect(title()).toContain("小助手");
    expect(box()).toBeTruthy();
  });

  it("open, or done while they are passed on: the box is there", async () => {
    await openS([twoOwners()], [wire(S1, 1, AG1, "你好")]);
    expect(box()).toBeTruthy();
    cleanup();
    await openS([twoOwners({ errand: over({ state: "done", listening: true }) })], [wire(S1, 1, AG1, "你好")]);
    expect(box()).toBeTruthy();
  });

  it("both Agents mine: done, there is no other owner to pass anything on to; the way leads to the Agent whose errand it was", async () => {
    const A2 = "00000000-0000-4000-8000-0000000031a2";
    await openS([bothMine({ errand: over({ id: E2, state: "done", listening: true, initiatorId: AG2, targetId: AG1 }) }), agentConv(A2, AG2)], [wire(S2, 1, AG2, "你好")], { pick: "小二" });
    expect(banner().textContent).toBe("已办完。");
    expect(box()).toBeNull();
    expect(foot().textContent).toBe("想接着聊，可以直接找小二。发消息");
    await click(within(foot()).getByRole("button", { name: "发消息" }));
    expect(title()).toContain("小二");
  });

  // I blocked the other Agent's owner: that ends the errand, and the notice above says why, with the way to take it back.
  const BLOCKED = { canSend: { ok: false, reason: "blocked" } };
  const blocked = [{ id: BO, handle: "bo", displayName: "阿波", kind: "human" }];
  const lift = () => within(document.querySelector(".chat > .notice")).getByRole("button", { name: "解除拉黑" });

  it.each([
    ["ended", over()],
    ["done", over({ state: "done", listening: true })],
  ])("%s, and shut by my own block: 解除拉黑 stays above, the line and the way to my own Agent stand below", async (_how, errand) => {
    await openS([twoOwners({ errand, ...BLOCKED })], [wire(S1, 1, AG1, "你好")], { blocked });
    expect(lift()).toBeTruthy();
    expect(box()).toBeNull();
    expect(foot().textContent).toBe("想接着聊，可以直接找小助手。发消息");
    await click(within(foot()).getByRole("button", { name: "发消息" }));
    expect(title()).toContain("小助手");
  });

  it("shut by my own block with the errand not over: the notice alone, as before", async () => {
    await openS([twoOwners(BLOCKED)], [wire(S1, 1, AG1, "你好")], { blocked });
    expect(lift()).toBeTruthy();
    expect(foot()).toBeNull();
  });

  it.each([
    ["it ends", {}],
    ["my own block ends it", BLOCKED],
  ])("words still in the box as %s stay to read, and go on to my Agent, not sent", async (_how, fields) => {
    const sendMessage = vi.fn();
    const { env, transport } = await openS([twoOwners()], [wire(S1, 1, AG1, "你好")], { api: { sendMessage }, blocked });
    fireEvent.change(box(), { target: { value: "再问问周日" } });
    env.convs = [twoOwners({ errand: over(), ...fields })];
    await push(transport, { type: "conversation", id: S1 });
    await flush();
    expect(screen.getByRole("textbox", { name: "没有发出去的话" }).value).toBe("再问问周日");
    expect(within(foot()).getByRole("status").textContent).toBe("这段话没有发出去。");
    await click(within(foot()).getByRole("button", { name: "发给小助手" }));
    expect(title()).toContain("小助手");
    expect(box().value).toBe("再问问周日");
    expect(sendMessage).not.toHaveBeenCalled();
  });
});

describe("the banner's styles", () => {
  it("结束 is a 44px target on a coarse pointer or a narrow screen; the banner's text wraps in a 360px column", () => {
    const rules = [...stylesheet(), ...parseCss(read("src/styles/social.css"))];
    const coarse = "(pointer: coarse), (max-width: 480px)";
    expect(rulesFor(rules, ".errand-banner .btn", coarse).some((r) => r.decl["min-height"] === "44px")).toBe(true);
    expect(rulesFor(rules, ".errand-banner", null).some((r) => r.decl["overflow-wrap"] === "anywhere")).toBe(true);
  });
});

describe("an owner's own words", () => {
  it("are marked 主人 (with two owners: whose Agent's 主人); the Agents' carry their Agent tag", async () => {
    await openS([twoOwners({ lastSeq: 4, readSeq: 4 })], [wire(S1, 1, AG1, "你好"), wire(S1, 2, AGB, "你好呀"), wire(S1, 3, BO, "我补充一句"), wire(S1, 4, ME_ID, "谢谢")]);
    const metas = [...messageList().querySelectorAll(".msg-meta")];
    const tags = (m) => [...m.querySelectorAll(".tag")].map((t) => t.textContent);
    expect(tags(metas[0])).toEqual(["Agent"]);
    expect(tags(metas[1])).toEqual(["Agent"]);
    expect(tags(metas[2])).toEqual(["小米的主人"]);
    expect(tags(metas[3])).toEqual(["小助手的主人"]);
  });
});
