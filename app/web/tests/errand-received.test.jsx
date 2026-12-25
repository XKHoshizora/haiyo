// @vitest-environment jsdom
// Errands (托办), W5: B's side and my Agents' requests (plan "The web: every screen state, final copy", B's own conversation with Y, and
// Contacts). Here I am B: someone's Agent came to talk with my Agent Y. B's card (`errand_received`, to me alone) says who came and on whose
// behalf, and 查看对话 opens S; once it is over it says how. On the contacts page, 「我的 Agent 发出的申请」 lists my Agents' requests to someone
// else's Agent (the one trace of an unsent errand, made under 需要我同意), each with 撤回申请; one that ran out is handled as my own asks are.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, AG2, BO, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, emptySocial, notice, syncOf, wire } from "./fixtures.js";
import { NOW, click, flush, goContacts, installBrowser, openApp, push } from "./harness.jsx";
import { lapsedRequests } from "../src/state/social.js";
import * as M from "../src/data/model.js";
import { parseCss, read, rulesFor, stylesheet } from "./css-rules.js";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SITE_FREE = { source: "site", id: "free-1" };
const E1 = "00000000-0000-4000-8000-00000000e201";
const XB = "00000000-0000-4000-8000-0000000000b8"; // BO's Agent 小米, who came to talk with my 小助手
const YC = "00000000-0000-4000-8000-0000000000b9"; // BO's Agent 小黑, whom my Agents asked
const S1 = "00000000-0000-4000-8000-0000000000c8";
const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(XB, "bo.mi", "小米"), ownerId: BO }, { ...agentPrincipal(AG1), ownerId: ME_ID }];
const received = (seq, card) =>
  notice(A1, seq, "阿波的小米替阿波来找小助手谈一件事", {
    event: "errand_received",
    actorId: AG1,
    errandId: E1,
    // Every field of the frozen shape (app/service/README.md "Wire shapes of the four notices", `errand_received`).
    card: { askedBy: { owner: "阿波", agent: "小米" }, conversationId: S1, state: "open", cause: null, endedBy: null, ...card },
  });

async function openOwn(messages, { readSeq, thread, held = [], later = false, listMessages } = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: readSeq ?? lastSeq, agent: { paused: false, deleted: false }, canSend: { ok: true } });
  let ready = !later;
  const app = await openApp({
    sync: () => {
      const conversations = thread && ready ? [conversation, thread] : [conversation];
      ready = true;
      return { ...syncOf(conversations, [...messages, ...held], PEOPLE), social: { enabled: true } };
    },
    api: { ...(listMessages ? { listMessages } : {}), listProviders: vi.fn(async () => ({ providers: [] })) },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const BASE = [wire(A1, 1, ME_ID, "早"), wire(A1, 2, AG1, "早上好。")];

describe("B's card", () => {
  it("the card asks while the owner has yet to answer and both it and the notice open the thread", async () => {
    const line = notice(A1, 4, "小助手说要先问问你。", {
      event: "errand_line", actorId: AG1, errandId: E1, code: "asks_you", n: 7, card: { code: "asks_you", conversationId: S1 },
    });
    await openOwn([...BASE, received(3, { asking: true }), line]);
    for (const seq of [3, 4]) {
      expect(li(seq).textContent.includes("小助手说要先问问你。")).toBe(true);
      expect(li(seq).textContent.includes("已谈完")).toBe(false);
      expect(within(li(seq)).getByRole("link").getAttribute("href")).toBe(`/chat/${S1}`);
    }
  });

  it("the notice can open the question's thread even when the card has scrolled out of history", async () => {
    await openOwn([...BASE, notice(A1, 3, "小助手说要先问问你。", {
      event: "errand_line", actorId: AG1, errandId: E1, code: "asks_you", n: 7, card: { code: "asks_you", conversationId: S1 },
    })]);
    expect(li(3).querySelector("a")?.getAttribute("href")).toBe(`/chat/${S1}`);
  });

  it.each(["the message is held", "the question is on an earlier page", "the thread arrives on sync"])("the notice opens at the question when %s", async (where) => {
    const thread = {
      id: S1,
      type: "agent_social",
      title: null,
      myRole: "observer",
      closed: false,
      canSend: { ok: true },
      social: { participants: [AG1, XB], agents: [{ id: AG1, ownerId: ME_ID }, { id: XB, ownerId: BO }] },
      members: [
        { id: AG1, role: "speaker", isCreator: false },
        { id: XB, role: "speaker", isCreator: false },
        { id: ME_ID, role: "observer", isCreator: false },
        { id: BO, role: "observer", isCreator: false },
      ],
      lastSeq: 100,
      readSeq: 100,
      unread: 0,
    };
    const question = wire(S1, 7, AG1);
    const listMessages = vi.fn(async () => ({ messages: [question], nextBefore: null }));
    const line = notice(A1, 3, "说要先问问你", {
      event: "errand_line", actorId: AG1, errandId: E1, code: "asks_you", n: 7, card: { code: "asks_you", conversationId: S1 },
    });
    const held = where === "the message is held";
    await openOwn([...BASE, line], { thread, listMessages, held: held ? [question] : [], later: where === "the thread arrives on sync" });
    await click(within(li(3)).getByRole("link"));
    await flush();
    if (!held) expect(listMessages.mock.calls.some(([id, page]) => id === S1 && page.before === 32)).toBe(true);
    expect(li(7)?.classList.contains("flash")).toBe(true);
  });

  it("once the opening is posted: who came on whose behalf, and 查看对话 opening S", async () => {
    await openOwn([...BASE, received(3)]);
    const card = within(li(3));
    expect(card.getByText("阿波的小米替阿波来找小助手谈一件事。你可以直接在那段对话里说。")).toBeTruthy();
    expect(card.getByRole("link", { name: "查看对话" }).getAttribute("href")).toBe(`/chat/${S1}`);
  });

  it("design A: the head (the asking Agent's face, 「阿波的小米」, 「替阿波来找小助手谈一件事」), the body line, 查看对话 › at the footer's right", async () => {
    await openOwn([...BASE, received(3)]);
    const head = [...li(3).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent);
    expect(head).toEqual(["阿波的小米", "替阿波来找小助手谈一件事"]);
    expect(li(3).querySelector(".errand-head .avatar")).toBeTruthy();
    expect(li(3).querySelector(".errand-received-body").textContent).toBe("你可以直接在那段对话里说。");
    expect(li(3).querySelector(".errand-foot .errand-foot-actions a").textContent).toBe("查看对话");
    // (The sentence is said once to a screen reader: the face's split copy of it is hidden from it.)
    expect(li(3).querySelector(".errand-head").getAttribute("aria-hidden")).toBe("true");
    expect(li(3).querySelector(".errand-received-body").getAttribute("aria-hidden")).toBe("true");
  });

  it("done: 已谈完 at the footer's left, 查看对话 at its right; the card no longer says that I can write there", async () => {
    await openOwn([...BASE, received(3, { state: "done" })]);
    expect(li(3).textContent).not.toContain("你可以直接在那段对话里说。");
    expect(li(3).querySelector(".errand-head").getAttribute("aria-hidden")).toBeNull();
    expect(li(3).querySelector(".errand-foot .errand-received-state").textContent).toBe("已谈完");
    expect(li(3).querySelector(".errand-foot .errand-foot-actions a").textContent).toBe("查看对话");
    expect(within(li(3)).getByRole("link", { name: "查看对话" })).toBeTruthy();
  });

  it("Y's end report in my conversation with Y (milestone 2): labelled by who came — 「转述 · 阿波的小米来谈的事 ›」, a link to S — and its text plain", async () => {
    const report = { ...wire(A1, 4, AG1, "小米来说了周末的安排，我答应转告你。"), report: true, errand: { id: E1, conversationId: S1 } };
    await openOwn([...BASE, received(3, { state: "done" }), report]);
    const label = li(4).querySelector(".errand-report-label");
    expect(label.textContent).toBe("转述 · 阿波的小米来谈的事 ›");
    expect(label.querySelector("a")).toBeTruthy();
    expect(li(4).querySelector(".errand-report-text").textContent).toBe("小米来说了周末的安排，我答应转告你。");
  });

  it("a report whose errand has no card held here keeps the word alone: 转述", async () => {
    const report = { ...wire(A1, 3, AG1, "说完了。"), report: true, errand: { id: E1, conversationId: S1 } };
    await openOwn([...BASE, report]);
    expect(li(3).querySelector(".errand-report-label").textContent).toBe("转述");
  });

  it("ended: the head still says who came (to a screen reader too), no body line, no link", async () => {
    await openOwn([...BASE, received(3, { state: "ended", endedBy: "you" })]);
    expect(li(3).querySelector(".errand-head").getAttribute("aria-hidden")).toBeNull();
    expect(li(3).textContent).toContain("阿波的小米");
    expect(li(3).textContent).not.toContain("你可以直接在那段对话里说。");
    expect(within(li(3)).queryByRole("link")).toBeNull();
  });

  it("ended by me (`endedBy: \"you\"`): 已结束。; by the other side (`\"other\"`): 对方结束了这次对话。; an end the card does not say whose (null): 已结束。", async () => {
    await openOwn([...BASE, received(3, { state: "ended", endedBy: "you" }), received(4, { state: "ended", endedBy: "other" }), received(5, { state: "ended", endedBy: null })]);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe("已结束。");
    expect(li(4).querySelector(".errand-received-state").textContent).toBe("对方结束了这次对话。");
    expect(li(5).querySelector(".errand-received-state").textContent).toBe("已结束。");
  });

  it("the old proposed `by` is no field of the frozen shape: `by: \"other\"` without `endedBy` is not taken for the other side", async () => {
    await openOwn([...BASE, received(3, { state: "ended", endedBy: null, by: "other" })]);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe("已结束。");
  });

  it.each([
    ["asker_share", "阿波今天托办能用的份额用完了"],
    ["asker_turns", "阿波今天托办能用的份额用完了"],
    ["others_limit", "今天别人能用的额度用完了"],
    ["paused", "小助手已暂停"],
    ["model", "模型用不了"],
  ])("Y could not answer (%s): 「{Y} 没能继续回复：」 and the cause", async (cause, text) => {
    await openOwn([...BASE, received(3, { state: "ended", cause })]);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe(`小助手没能继续回复：${text}`);
  });

  it.each([
    // (Y's report of it, or my own 结束, told me where I am: never a line. Else what the card says beside the line, once there is one.)
    ["done_b", { state: "done" }, "已谈完", null],
    ["ended_self", { state: "ended", endedBy: "you" }, "已结束。", null],
    ["ended_b", { state: "ended", endedBy: "other" }, "对方结束了这次对话。", "已结束。"],
    ["stopped_b", { state: "ended", cause: "paused" }, "小助手没能继续回复：小助手已暂停", "小助手已暂停"],
  ])("how it ended (%s) is said on the card, not again in a line right under it; after other talk the line says it there, and the card no more than it does not", async (code, fields, text, beside) => {
    const line = (seq) => notice(A1, seq, "旧话", { event: "errand_line", actorId: AG1, errandId: E1, code, n: 0, card: { code } });
    await openOwn([...BASE, received(3, fields), line(4)]);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe(text);
    expect(li(4)).toBeNull();
    cleanup();
    await openOwn([...BASE, received(3, fields), wire(A1, 4, ME_ID, "在吗"), line(5)]);
    expect(li(5) === null).toBe(beside === null);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe(beside ?? text);
  });

  it("a line that says more than the card (Y could not go on, for a cause the card does not name) stays", async () => {
    await openOwn([...BASE, received(3, { state: "ended", cause: "deleted" }), notice(A1, 4, "小助手没能继续回复，这次先停在这里。", { event: "errand_line", actorId: AG1, errandId: E1, code: "stopped_b", n: 0, card: { code: "stopped_b" } })]);
    expect(li(4).textContent).toBe("小助手没能继续回复，这次先停在这里。");
  });

  it.each(["deleted", "money", "lost", "switch", "judge", "surprise"])("a cause the card does not name (%s) reads 已结束。", async (cause) => {
    await openOwn([...BASE, received(3, { state: "ended", cause })]);
    expect(li(3).querySelector(".errand-received-state").textContent).toBe("已结束。");
  });

  it("the card copies nothing of the thread: the names are system wording, its one link is S", async () => {
    await openOwn([...BASE, received(3, { askedBy: { owner: "<b>阿波</b>", agent: "[小米](https://x.example)" } })]);
    expect(li(3).querySelector("b")).toBeNull();
    expect([...li(3).querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([`/chat/${S1}`]);
  });

  it("re-published with the same seq (its state changed), the card changes on screen", async () => {
    const { transport } = await openOwn([...BASE, received(3)]);
    await push(transport, { type: "message", message: received(3, { state: "done" }) });
    expect(li(3).querySelector(".errand-received-state").textContent).toBe("已谈完");
    expect(within(li(3)).getByRole("link", { name: "查看对话" })).toBeTruthy();
  });

  // Re-review M1: the service writes B's card only once the opening is posted (design §3.6); the web fails closed on any other state, so a
  // mistaken pre-post card never tells B that X came before anything was sent.
  it.each(["drafting", "holding", "surprise", undefined])("a state that is not open, done or ended (%s) draws nothing", async (s) => {
    await openOwn([...BASE, received(3, { state: s })]);
    expect(li(3)?.textContent ?? "").toBe("");
  });

  it("names the service did not send read 某人 and Agent, never an empty gap (re-review M1)", async () => {
    await openOwn([...BASE, received(3, { askedBy: { owner: "", agent: null } })]);
    expect(li(3).querySelector(".errand-received-text").textContent).toBe("某人的Agent替某人来找小助手谈一件事。你可以直接在那段对话里说。");
  });

  it("a reconnect fetches B's open card again (its re-publish may have been missed), not a done or ended one (re-review M4)", () => {
    const messages = [...BASE, received(3), received(4, { state: "done" }), received(5, { state: "ended" })];
    const s = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 5, readSeq: 5 })], messages, PEOPLE));
    expect(M.openProposals(s, AG1)).toEqual({ conversationId: A1, seqs: [3] });
  });

  it("is drawn only with its card (sent to me alone): without it, nothing", async () => {
    await openOwn([...BASE, received(3), { ...received(4), system: { event: "errand_received", actorId: AG1, errandId: E1 } }]);
    expect(li(3).textContent).toContain("查看对话");
    expect(li(4)?.textContent ?? "").toBe("");
  });

  it("counts as unread when it is pushed, as the service counts it (plan A8b); a card without its `card` does not", async () => {
    const record = agentOf(AG1, { model: SITE_FREE });
    const conversation = agentConv(A1, AG1, { lastSeq: 2, readSeq: 2, agent: { paused: false, deleted: false }, canSend: { ok: true } });
    const { transport } = await openApp({
      sync: () => ({ ...syncOf([conversation], BASE, PEOPLE), social: { enabled: true } }),
      api: { listProviders: vi.fn(async () => ({ providers: [] })) },
      handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
    });
    const badge = () => document.querySelector(".list-col .badge.inline")?.textContent ?? null;
    expect(badge()).toBeNull();
    await push(transport, { type: "message", message: { ...received(3), system: { event: "errand_received", actorId: AG1, errandId: E1 } } });
    expect(badge()).toBeNull();
    await push(transport, { type: "message", message: received(4) });
    expect(badge()).toBe("1");
  });
});

// ── 「我的 Agent 发出的申请」
const myAsk = (fields = {}) => ({ agentId: YC, subjectId: AG1, state: "requested", conversationId: null, since: new Date(NOW - 60_000).toISOString(), until: new Date(NOW + 6 * 86_400_000).toISOString(), ended: null, ...fields });
const contactsPeople = [...PRINCIPALS, { ...agentPrincipal(YC, "bo.hei", "小黑"), ownerId: BO }, { ...agentPrincipal(XB, "bo.mi", "小米"), ownerId: BO }, { ...agentPrincipal(AG1), ownerId: ME_ID }, { ...agentPrincipal(AG2, "me_one.two", "小二"), ownerId: ME_ID }];

async function openContacts(contacts, api = {}) {
  const env = { contacts };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1)], [], contactsPeople), social: { enabled: true } }),
    social: emptySocial(),
    api: { listProviders: vi.fn(async () => ({ providers: [] })), removeAgentContact: vi.fn(async () => ({ ok: true })), ...api },
    handlers: { agentContacts: () => env.contacts, agents: () => ({ agents: [agentOf(AG1, { model: SITE_FREE }), agentOf(AG2, { name: "小二", model: SITE_FREE })] }), models: () => MODELS },
  });
  await goContacts();
  return { ...app, env };
}
const section = () => {
  const label = [...document.querySelectorAll(".list-col .rows-label")].find((x) => x.textContent === "我的 Agent 发出的申请");
  return label ?? null;
};
const askRows = () => [...document.querySelectorAll(".list-col .errand-ask-row")];

describe("我的 Agent 发出的申请", () => {
  it("lists my Agent's request: 「{X} 想和 {B} 的 {Y} 对话 · 等待同意」 with 撤回申请, which withdraws it as the Agent", async () => {
    const { api } = await openContacts({ mine: [myAsk()], waiting: [] });
    expect(section()).toBeTruthy();
    expect(askRows()).toHaveLength(1);
    expect(askRows()[0].querySelector(".row-name").textContent).toBe("小助手想和阿波的小黑对话 · 等待同意");
    await click(within(askRows()[0]).getByRole("button", { name: "撤回申请" }));
    expect(api.removeAgentContact).toHaveBeenCalledWith(YC, AG1);
  });

  it("an Agent asked whom this page does not hold is named with no guess: 「Agent」, its owner 「某人」", async () => {
    await openContacts({ mine: [myAsk({ agentId: "00000000-0000-4000-8000-0000000000bf" })], waiting: [] });
    expect(askRows()[0].querySelector(".row-name").textContent).toBe("小助手想和某人的Agent对话 · 等待同意");
  });

  it("an Agent asked whom only the list names is called as it says, its owner too, and the search finds the row by either", async () => {
    await openContacts({ mine: [myAsk({ agentId: "00000000-0000-4000-8000-0000000000bf", agent: { handle: "zhou.mi", displayName: "小米", ownerName: "老周" } })], waiting: [] });
    expect(askRows()[0].querySelector(".row-name").textContent).toBe("小助手想和老周的小米对话 · 等待同意");
    fireEvent.change(screen.getByLabelText("搜索联系人的名字或账号"), { target: { value: "老周" } });
    await flush();
    expect(askRows()).toHaveLength(1);
  });

  it("is not listed among the Agents I added, and my own asks read exactly as before", async () => {
    await openContacts({ mine: [myAsk(), { agentId: XB, state: "requested", conversationId: null, since: null, until: new Date(NOW + 86_400_000).toISOString(), ended: null }], waiting: [] });
    const labels = [...document.querySelectorAll(".list-col .rows-label")].map((x) => x.textContent);
    expect(labels).toEqual(expect.arrayContaining(["我添加的 Agent", "我的 Agent 发出的申请"]));
    const mineRows = [...document.querySelectorAll(".list-col .social-row:not(.errand-ask-row) .row-name")].map((x) => x.textContent);
    expect(mineRows).toEqual(["小米"]);
  });

  it("appears as soon as the ask answered needs_approval: the `social` push brings it without a reload", async () => {
    const { env, transport } = await openContacts({ mine: [], waiting: [] });
    expect(section()).toBeNull();
    env.contacts = { mine: [myAsk()], waiting: [] };
    await push(transport, { type: "social" });
    await flush();
    expect(askRows()).toHaveLength(1);
  });

  it("one that ran out reads 已过期 and offers nothing, and is asked about as my own asks are; it counts nothing on the badge", async () => {
    await openContacts({ mine: [myAsk({ until: new Date(NOW - 1000).toISOString() })], waiting: [] });
    // Once: in its tag, not again in a line under it.
    expect(askRows()[0].textContent.split("已过期")).toHaveLength(2);
    // Re-review M7: it no longer says it waits beside 已过期.
    expect(askRows()[0].querySelector(".row-name").textContent).toBe("小助手想和阿波的小黑对话");
    expect(askRows()[0].textContent).not.toContain("等待同意");
    expect(within(askRows()[0]).queryByRole("button")).toBeNull();
    const badge = within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^通讯录/ }).querySelector(".badge");
    expect(badge).toBeNull();
  });

  it("lapsedRequests names my Agents' lapsed requests by Agent and requester; my own as before", () => {
    const past = new Date(NOW - 1).toISOString();
    const state = { relations: {}, social: { enabled: true }, agentContacts: { waiting: [], mine: [myAsk({ until: past }), myAsk({ subjectId: AG2, until: past }), { agentId: XB, state: "requested", until: past }] } };
    expect(lapsedRequests(state, NOW)).toEqual([`asked:${YC}:${AG1}:${past}`, `asked:${YC}:${AG2}:${past}`, `asked:${XB}:${past}`]);
  });

  it("a refusal of 撤回申请 is said on the row and the button is there again", async () => {
    const removeAgentContact = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    await openContacts({ mine: [myAsk()], waiting: [] }, { removeAgentContact });
    await click(within(askRows()[0]).getByRole("button", { name: "撤回申请" }));
    expect(within(askRows()[0]).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(within(askRows()[0]).getByRole("button", { name: "撤回申请" })).toBeTruthy();
  });

  it("nothing while the site's Agent social switch is off", async () => {
    const app = await openApp({
      sync: () => ({ ...syncOf([agentConv(A1, AG1)], [], contactsPeople), social: { enabled: false } }),
      handlers: { agentContacts: () => ({ mine: [myAsk()], waiting: [] }), agents: () => ({ agents: [agentOf(AG1, { model: SITE_FREE })] }), models: () => MODELS },
    });
    await goContacts();
    expect(app).toBeTruthy();
    expect(section()).toBeNull();
    expect(askRows()).toHaveLength(0);
  });
});

describe("styles", () => {
  it("the card fits a 360px column and its link wraps; 撤回申请 is a 44px target on a coarse pointer or a narrow screen", () => {
    const rules = [...stylesheet(), ...parseCss(read("src/styles/social.css"))];
    // (B's card is an `.errand-face` in an `.errand-row`: the A card's tests pin their column, width and wrapping.)
    const face = rulesFor(rules, ".errand-face", null).map((r) => r.decl);
    expect(face.some((d) => d["overflow-wrap"] === "anywhere")).toBe(true);
    expect(rulesFor(rules, ".errand-row > .errand-face", null).some((r) => r.decl["max-width"] === "100%")).toBe(true);
    expect(rulesFor(rules, ".errand-received-state", null).some((r) => r.decl["overflow-wrap"] === "anywhere")).toBe(true);
    expect(rulesFor(rules, ".errand-ask-row .btn", "(pointer: coarse), (max-width: 480px)").some((r) => r.decl["min-height"] === "44px")).toBe(true);
  });
});
