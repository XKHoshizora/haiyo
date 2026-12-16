// @vitest-environment jsdom
// An errand to a person (task P6; design 2026-12-04 Revision 2: R2-1, R2-3, R2-6, R2-9, R2-10). P's view of the P–X conversation S: X's
// opening drawn as a question card (header, the question, when it expires, 不回答), and while it is open the composer's chip
// 「回复 {A} 的问题」, on by default and removable, which sends `errandReplyOf`; a refusal `errand_closed` gives P's words back and says the
// question has ended. A's side: the preview card for a friend in A–X (name, @handle, 好友, the same countdown / 撤回 / 立即发送), its link to
// S, the three new lines; in S, A is an observer with no chip and the banner says where the thread is. Fixtures stand in for the wire.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, notice, syncOf, usageOf, wire } from "./fixtures.js";
import { NOW, click, elapse, flush, inMain, installBrowser, openApp } from "./harness.jsx";
import { forgetErrandHintMemory } from "../src/data/errandHint.js";
import { parseCss, read, rulesFor, stylesheet } from "./css-rules.js";

beforeEach(() => {
  installBrowser();
  localStorage.clear();
  forgetErrandHintMemory();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const H = 3600_000;
const AGB = "00000000-0000-4000-8000-0000000000b6"; // BO's Agent 小帮手 (X, when I am P)
const S = "00000000-0000-4000-8000-000000006001"; // P (me) with BO's AGB
const SA = "00000000-0000-4000-8000-000000006002"; // ANN (P) with my AG1, as I (A) watch it
const E1 = "00000000-0000-4000-8000-00000000e601";
const E0 = "00000000-0000-4000-8000-00000000e600"; // an earlier card in the same S
const QUESTION = "小周你好，阿波想问你这周末要不要一起去旅行？";

/** S's `errand` for a person errand (the wire of etp-P2-report "Exact wire shapes"), me the person asked. */
const personErrand = (fields = {}) => ({
  id: E1,
  state: "open",
  initiatorId: AGB,
  targetId: ME_ID,
  nextSide: null,
  idle: false,
  listening: false,
  // (One life §6: `close` — null while open; to P only "closed" once it closed. No `consulting` on a person errand.)
  close: null,
  targetKind: "person",
  ownerId: BO,
  ownerName: "阿波",
  agentName: "小帮手",
  expiresAt: new Date(NOW + 72 * H).toISOString(),
  ...fields,
});
const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(AGB, "bo.helper", "小帮手"), ownerId: BO }, { ...agentPrincipal(AG1), ownerId: ME_ID }];
/** S as P (me) reads it: P and X speak, A (BO) watches. */
const sOf = (fields = {}) => ({
  id: S,
  type: "agent_social",
  title: null,
  myRole: "speaker",
  closed: false,
  canSend: { ok: true },
  social: { participants: [ME_ID, AGB], agents: [{ id: AGB, ownerId: BO }] },
  members: [
    { id: ME_ID, role: "speaker", isCreator: false },
    { id: AGB, role: "speaker", isCreator: false },
    { id: BO, role: "observer", isCreator: false },
  ],
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  errand: personErrand(),
  ...fields,
});
const opening = (seq = 1, id = E1, text = QUESTION) => wire(S, seq, AGB, text, { errand: { id }, errandReplyOf: id });

function baseApi(over = {}) {
  return {
    getModels: vi.fn(async () => MODELS),
    listProviders: vi.fn(async () => ({ providers: [] })),
    getUsage: vi.fn(async () => usageOf()),
    listAgents: vi.fn(() => new Promise(() => {})),
    getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
    declineErrand: vi.fn(async () => ({ ok: true })),
    endErrand: vi.fn(async () => ({ ok: true })),
    withdrawErrand: vi.fn(async () => ({ ok: true })),
    sendErrandNow: vi.fn(async () => ({ outcome: "posted", card: null })),
    ...over,
  };
}

/** The app with S in my list, as P; S opened. `env.convs` is what a later fetch of S answers. */
async function openAsP(conv = sOf(), messages = [opening()], { api = {} } = {}) {
  const env = { convs: [conv] };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), ...env.convs], messages, PEOPLE), social: { enabled: true } }),
    api: baseApi(api),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  await click(screen.getByText("小帮手", { selector: ".list-col .row-name" }));
  return { ...app, env };
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const questionCard = (seq = 1) => li(seq)?.querySelector(".errand-question") ?? null;
const box = () => screen.getByRole("textbox", { name: "消息内容" });
const chip = () => document.querySelector(".composer .errand-reply-chip");
const type = (text) => fireEvent.change(box(), { target: { value: text } });
const sendButton = () => within(document.querySelector(".composer")).getByRole("button", { name: "发送" });

describe("P's question card (R2-10)", () => {
  it("says who asked and when, as every message does: for a screen reader, on hover, and at the top of its menu (long-press, right-click)", async () => {
    await openAsP();
    const card = questionCard();
    const full = /^\d{4}年\d{1,2}月\d{1,2}日 星期[一二三四五六日] \d\d:\d\d$/;
    expect(li(1).querySelector(".sr-only").textContent).toMatch(new RegExp(`^小帮手，${full.source.slice(1)}`));
    expect(card.getAttribute("title")).toMatch(full);
    fireEvent.contextMenu(within(card).getByText(QUESTION));
    await flush();
    const menu = screen.getByRole("menu", { name: "消息操作" });
    expect(menu.querySelector(".bubble-menu-note").textContent).toBe(card.getAttribute("title"));
    // (Its words can be copied; 回复 is the card's own button.)
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["复制", "举报"]);
  });

  it("open: the header 「{X} 替 {A} 来问 · {A} 看得到这里的对话」, the question whole, when it expires in plain words, and 不回答", async () => {
    await openAsP();
    const card = questionCard();
    expect(card).toBeTruthy();
    expect(card.getAttribute("aria-label")).toBe("小帮手 替 阿波 来问 · 阿波 看得到这里的对话");
    expect(card.textContent).toContain("小帮手 替 阿波 来问");
    expect(card.textContent).toContain("阿波 看得到这里的对话");
    expect(within(card).getByText(QUESTION)).toBeTruthy();
    expect(within(card).getByText("3 天内可以回答")).toBeTruthy();
    expect(within(card).getByRole("button", { name: "不回答" })).toBeTruthy();
    // The opening is drawn once, as the card (no second bubble of the same words).
    expect(li(1).querySelectorAll(".bubble").length).toBe(0);
  });

  it("the expiry counts down in hours, then minutes", async () => {
    await openAsP(sOf({ errand: personErrand({ expiresAt: new Date(NOW + 5 * H).toISOString() }) }));
    expect(within(questionCard()).getByText("5 小时内可以回答")).toBeTruthy();
    cleanup();
    await openAsP(sOf({ errand: personErrand({ expiresAt: new Date(NOW + 20 * 60_000).toISOString() }) }));
    expect(within(questionCard()).getByText("20 分钟内可以回答")).toBeTruthy();
  });

  it("X writing, or P replied already: still open — P may reply, and 不回答 is always there (one life §6)", async () => {
    for (const fields of [{ nextSide: "initiator" }, { nextSide: "target" }]) {
      cleanup();
      await openAsP(sOf({ errand: personErrand(fields) }));
      expect(within(questionCard()).getByRole("button", { name: "不回答" })).toBeTruthy();
      expect(chip()).toBeTruthy();
    }
  });

  for (const [label, errand] of [
    // (One life §6: the one rule — open, no `close`, `expiresAt` ahead; anything else is closed. To P, `close` is only "closed".)
    ["closed by the service (ended, close: closed)", personErrand({ state: "ended", close: "closed" })],
    ["a legacy settled card (done, close: closed)", personErrand({ state: "done", close: "closed" })],
    ["a copy that says open but carries close", personErrand({ close: "closed" })],
    ["its deadline passed before the service closed it", personErrand({ expiresAt: new Date(NOW - 1000).toISOString() })],
    ["no time at all", personErrand({ expiresAt: null })],
  ]) {
    it(`closed — ${label}: quiet, 「这个问题已经结束」 and nothing to press; no chip`, async () => {
      await openAsP(sOf({ errand }));
      const card = questionCard();
      expect(within(card).getByText(QUESTION)).toBeTruthy();
      expect(within(card).getByText("这个问题已经结束")).toBeTruthy();
      expect(within(card).queryByRole("button")).toBeNull();
      expect(card.textContent).not.toMatch(/可以回答/);
      expect(chip()).toBeNull();
    });
  }

  it("several cards over time: the earlier one is closed, the chip belongs to the open one", async () => {
    const msgs = [opening(1, E0, "上次的问题"), wire(S, 2, ME_ID, "好的", { errandReplyOf: E0 }), opening(3)];
    const { api } = await openAsP(sOf({ lastSeq: 3, readSeq: 3 }), msgs);
    expect(within(questionCard(1)).getByText("这个问题已经结束")).toBeTruthy();
    expect(within(questionCard(1)).queryByRole("button")).toBeNull();
    expect(within(questionCard(3)).getByRole("button", { name: "不回答" })).toBeTruthy();
    expect(chip().textContent).toContain("回复 阿波 的问题");
    // (Fix round 1, item 15: the request itself carries the second card's id, never the first's.)
    type("这次可以");
    await click(sendButton());
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage.mock.calls[0][1]).toMatchObject({ text: "这次可以", errandReplyOf: E1 });
  });
});

describe("the chip 「回复 {A} 的问题」 (R2-1)", () => {
  it("is on by default while the card is open, labelled, and removable by keyboard and screen reader", async () => {
    await openAsP();
    expect(chip().textContent).toContain("回复 阿波 的问题");
    const remove = within(chip()).getByRole("button", { name: "取消回复 阿波 的问题" });
    expect(remove.tagName).toBe("BUTTON");
    await click(remove);
    expect(chip()).toBeNull();
  });

  it("a message sent with the chip goes with `errandReplyOf`", async () => {
    const { api } = await openAsP();
    type("周六可以，周日不行");
    await click(sendButton());
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [convId, body] = api.sendMessage.mock.calls[0];
    expect(convId).toBe(S);
    expect(body).toMatchObject({ text: "周六可以，周日不行", errandReplyOf: E1 });
  });

  it("without the chip, an ordinary message: no `errandReplyOf` key at all", async () => {
    const { api } = await openAsP();
    await click(within(chip()).getByRole("button", { name: "取消回复 阿波 的问题" }));
    type("顺便问下你最近好吗");
    await click(sendButton());
    const [, body] = api.sendMessage.mock.calls[0];
    expect(body.text).toBe("顺便问下你最近好吗");
    expect("errandReplyOf" in body).toBe(false);
  });

  it("a refusal `errand_closed`: P's words back in the box, the chip gone, 「这个问题已经结束」 and nothing else to do; no failed bubble", async () => {
    const sendMessage = vi.fn(async () => {
      throw apiError(409, "errand_closed");
    });
    const { env } = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    env.convs = [sOf({ errand: personErrand({ state: "ended" }) })];
    type("周六可以");
    await click(sendButton());
    await flush();
    expect(sendMessage.mock.calls[0][1].errandReplyOf).toBe(E1);
    expect(box().value).toBe("周六可以");
    expect(chip()).toBeNull();
    const hint = [...document.querySelectorAll(".composer .composer-hint")].map((p) => p.textContent);
    expect(hint).toContain("这个问题已经结束");
    expect(document.querySelector(".composer [role='status']")?.textContent).toBe("这个问题已经结束");
    expect(screen.queryByText(/发送失败/)).toBeNull();
    expect(questionCard().querySelector(".errand-foot-state").textContent).toBe("这个问题已经结束");
    expect(within(questionCard()).queryByRole("button")).toBeNull();
  });

  it("sent again after the refusal, the words go as an ordinary message", async () => {
    let n = 0;
    const sendMessage = vi.fn(async (_id, body) => {
      n += 1;
      if (n === 1) throw apiError(409, "errand_closed");
      return { message: wire(S, 2, ME_ID, body.text, { clientTxn: body.clientTxn }) };
    });
    const { env } = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    env.convs = [sOf({ errand: personErrand({ state: "ended" }) })];
    type("周六可以");
    await click(sendButton());
    await flush();
    await click(sendButton());
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect("errandReplyOf" in sendMessage.mock.calls[1][1]).toBe(false);
  });

  // (12, etp-P6 review: the notice goes with the refused reply's words — not with whatever the composer's chip holds.)
  const notices = () => [...document.querySelectorAll(".composer .composer-hint")].map((p) => p.textContent).filter((t) => t === "这个问题已经结束");

  it("12 a reply that failed and is sent again with 重试 after its question closed: its words come back WITH 「这个问题已经结束」", async () => {
    let n = 0;
    const sendMessage = vi.fn(async () => {
      n += 1;
      throw n === 1 ? apiError(0, "network_error") : apiError(409, "errand_closed");
    });
    const { env, transport } = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    type("周六可以");
    await click(sendButton());
    await flush();
    // Meanwhile the question closed and a new one came: its chip on over the empty box; P began words for it.
    const E2 = "00000000-0000-4000-8000-00000000e602";
    env.convs = [sOf({ lastSeq: 3, errand: personErrand({ id: E2 }) })];
    await act(async () => transport.socket.emit({ type: "message", message: wire(S, 3, AGB, "还有一个问题", { errand: { id: E2 }, errandReplyOf: E2 }) }));
    await act(async () => transport.socket.emit({ type: "conversation", id: S }));
    await flush();
    type("另外");
    expect(chip()?.textContent).toContain("回复 阿波 的问题");
    await click(within(document.querySelector("ol.messages")).getByRole("button", { name: /重试/ }));
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1][1].errandReplyOf).toBe(E1);
    expect(box().value).toBe("另外\n周六可以");
    expect(notices()).toEqual(["这个问题已经结束"]);
    // (The new question's chip stays the new question's.)
    expect(chip()?.textContent).toContain("回复 阿波 的问题");
  });

  it("12 after the refusal, a successful ordinary send takes 「这个问题已经结束」 away; the next question's chip comes without it", async () => {
    let n = 0;
    const sendMessage = vi.fn(async (_id, body) => {
      n += 1;
      if (n === 1) throw apiError(409, "errand_closed");
      return { message: wire(S, 2, ME_ID, body.text, { clientTxn: body.clientTxn }) };
    });
    const { env, transport } = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    env.convs = [sOf({ errand: personErrand({ state: "ended", close: "closed" }) })];
    type("周六可以");
    await click(sendButton());
    await flush();
    expect(notices()).toEqual(["这个问题已经结束"]);
    await click(sendButton());
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(box().value).toBe("");
    expect(notices()).toEqual([]);
    // A new question opens: its chip, and no word of the old one's ending.
    const E2 = "00000000-0000-4000-8000-00000000e602";
    env.convs = [sOf({ lastSeq: 3, errand: personErrand({ id: E2 }) })];
    await act(async () => transport.socket.emit({ type: "message", message: wire(S, 3, AGB, "还有一个问题", { errand: { id: E2 }, errandReplyOf: E2 }) }));
    await flush();
    type("好");
    expect(chip()?.textContent).toContain("回复 阿波 的问题");
    expect(notices()).toEqual([]);
  });

  it("files staged with the chip on: 发送 waits and says why (a reply is text); the chip taken off, the files go as before", async () => {
    // (Fix round 1, item 15: the upload completes and 发送 is pressed — the file's own request, with no `errandReplyOf`.)
    const uploaded = { id: "00000000-0000-4000-8000-00000000f001", name: "a.pdf", size: 1, inline: false };
    const uploadAttachment = vi.fn(async () => uploaded);
    const sendMessage = vi.fn(async (_id, body) => ({ message: { ...wire(S, 2, ME_ID, ""), kind: "file", attachment: uploaded, clientTxn: body.clientTxn } }));
    const { layer, api } = await openAsP(sOf(), [opening()], { api: { uploadAttachment, sendMessage } });
    await act(async () => {
      layer.actions.stage(S, [new File(["x"], "a.pdf", { type: "application/pdf" })]);
    });
    await flush();
    const hints = () => [...document.querySelectorAll(".composer .composer-hint")].map((p) => p.textContent);
    expect(hints()).toContain("回复问题时只能发文字，附件请去掉上面的回复再发");
    await click(sendButton());
    expect(api.sendMessage).not.toHaveBeenCalled();
    await click(within(chip()).getByRole("button", { name: "取消回复 阿波 的问题" }));
    expect(hints()).not.toContain("回复问题时只能发文字，附件请去掉上面的回复再发");
    await click(sendButton());
    expect(uploadAttachment).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [convId, body] = api.sendMessage.mock.calls[0];
    expect(convId).toBe(S);
    expect(body.attachmentId).toBe(uploaded.id);
    expect("errandReplyOf" in body).toBe(false);
  });

  it("A (an observer in S) has no chip", async () => {
    await openAsA(watchedS());
    expect(chip()).toBeNull();
  });
});

describe("不回答 (R2-9)", () => {
  it("one tap declines: the route is called with the card's id, the card closes, the chip goes", async () => {
    const { api, env } = await openAsP();
    env.convs = [sOf({ errand: personErrand({ state: "ended", close: "closed" }) })];
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    // (Sent once its 撤销 window is over: fix round 1, item 10.)
    await elapse(5000);
    expect(api.declineErrand).toHaveBeenCalledWith(E1);
    expect(questionCard().querySelector(".errand-foot-state").textContent).toBe("这个问题已经结束");
    expect(within(questionCard()).queryByRole("button")).toBeNull();
    expect(chip()).toBeNull();
  });

  it("refused `errand_closed` (it closed meanwhile): the card closes quietly, no alert", async () => {
    const declineErrand = vi.fn(async () => {
      throw apiError(409, "errand_closed");
    });
    const { env } = await openAsP(sOf(), [opening()], { api: { declineErrand } });
    // (The service's S says what closed it: the fetch that follows reads it so.)
    env.convs = [sOf({ errand: personErrand({ state: "ended", close: "closed" }) })];
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    await elapse(5000);
    expect(declineErrand).toHaveBeenCalledWith(E1);
    expect(questionCard().querySelector(".errand-foot-state").textContent).toBe("这个问题已经结束");
    expect(within(questionCard()).queryByRole("alert")).toBeNull();
    expect(chip()).toBeNull();
  });

  it("another refusal is said on the card, and 不回答 is there again", async () => {
    const declineErrand = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    await openAsP(sOf(), [opening()], { api: { declineErrand } });
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    await elapse(5000);
    expect(within(questionCard()).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(within(questionCard()).getByRole("button", { name: "不回答" })).toBeTruthy();
  });
});

describe("the thread's messages belong to the card (both viewers)", () => {
  it("a message carrying `errandReplyOf` has the quiet tag 「{A} 的问题」; one without it has none", async () => {
    const msgs = [opening(), wire(S, 2, ME_ID, "周六可以", { errandReplyOf: E1 }), wire(S, 3, AGB, "好的，我转告阿波", { errandReplyOf: E1 }), wire(S, 4, ME_ID, "你好呀")];
    await openAsP(sOf({ lastSeq: 4, readSeq: 4 }), msgs);
    const tags = (seq) => [...li(seq).querySelectorAll(".msg-meta .tag")].map((t) => t.textContent);
    expect(tags(2)).toEqual(["阿波 的问题"]);
    expect(tags(3)).toEqual(["Agent", "阿波 的问题"]);
    expect(tags(4)).toEqual([]);
  });
});

// ── A's side

const PEOPLE_A = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }];
/** S as A (me) watches it: ANN (P) and my AG1 (X) speak. */
const watchedS = (errand = {}) => ({
  id: SA,
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: { ok: true },
  social: { participants: [ANN, AG1], agents: [{ id: AG1, ownerId: ME_ID }] },
  members: [
    { id: ANN, role: "speaker", isCreator: false },
    { id: AG1, role: "speaker", isCreator: false },
    { id: ME_ID, role: "observer", isCreator: false },
  ],
  lastSeq: 2,
  readSeq: 2,
  unread: 0,
  errand: personErrand({ initiatorId: AG1, targetId: ANN, ownerId: ME_ID, ownerName: "Mei", agentName: "小助手", ...errand }),
});
const openingA = () => wire(SA, 1, AG1, "小安你好，Mei 想问你周末去不去爬山？", { errand: { id: E1 }, errandReplyOf: E1 });

async function openAsA(conv, messages = [openingA(), wire(SA, 2, ANN, "去的", { errandReplyOf: E1 })], { api = {} } = {}) {
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), conv], messages, PEOPLE_A), social: { enabled: true } }),
    api: baseApi(api),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "别人" }));
  await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getAllByRole("button")[0]);
  return app;
}
const banner = () => document.querySelector("[data-testid='errand-banner']");

describe("A in S (an observer)", () => {
  it("reads the supervision line (P sees everything), the card headed 「{X} 替你问 {P}」 with no 不回答, and its own tag 你的问题", async () => {
    await openAsA(watchedS());
    expect(screen.getByTestId("social-note").textContent).toBe("你在旁观小助手和小安的对话。你发言时，对方会看到你是主人。");
    const card = questionCard();
    expect(card.getAttribute("aria-label")).toBe("小助手 替你问 小安");
    expect(within(card).getByText("3 天内可以回答")).toBeTruthy();
    expect(within(card).queryByRole("button", { name: "不回答" })).toBeNull();
    expect([...li(2).querySelectorAll(".msg-meta .tag")].map((t) => t.textContent)).toEqual(["你的问题"]);
  });

  // Task R2 B: while P can still answer, ONE state — the conversation with P is open and until when — whatever the route judged; 结束 always.
  for (const [label, fields] of [
    ["open", {}],
    ["X writing", { nextSide: "initiator" }],
    ["P replied and X answered (P's turn)", { nextSide: "target" }],
  ]) {
    it(`the banner, ${label}: 「小安 还可以回复，3 天内有效。」 with 结束 — no 正在回复, no 在等主人回话, no 已办完`, async () => {
      const { api } = await openAsA(watchedS(fields));
      expect(banner().textContent).toContain("小安 还可以回复，3 天内有效。");
      expect(banner().textContent).not.toMatch(/正在回复|在等主人回话|已办完|对话进行中/);
      await click(within(banner()).getByRole("button", { name: "结束" }));
      expect(api.endErrand).toHaveBeenCalledWith(E1);
    });
  }

  it("the banner's time left counts down in the web's own wording (5 小时内有效)", async () => {
    await openAsA(watchedS({ expiresAt: new Date(NOW + 5 * H + 60_000).toISOString() }));
    expect(banner().textContent).toContain("小安 还可以回复，5 小时内有效。");
  });

  // One life §6: a closed card's banner is the sentence of the wire's `close` — never a guess from the state or the lines — and offers nothing.
  for (const [label, fields, text] of [
    ["the deadline after P replied (answered)", { state: "ended", close: "answered" }, "已办完。"],
    ["a legacy settled card (done, answered)", { state: "done", close: "answered" }, "已办完。"],
    ["A's 结束 (ended_self)", { state: "ended", close: "ended_self" }, "已结束。"],
    ["P's 不回答 after replying (ended_other)", { state: "ended", close: "ended_other" }, "小安 结束了这次提问。"],
    ["P's 不回答 before any reply (declined_by_person)", { state: "ended", close: "declined_by_person" }, "小安 没有回答。"],
    ["no reply in time (no_reply)", { state: "ended", close: "no_reply" }, "小安 还没回复，这次已结束。"],
    ["P out of reach (unreachable)", { state: "ended", close: "unreachable" }, "联系不上 小安，这次已结束。"],
    ["X's side (unavailable_self)", { state: "ended", close: "unavailable_self" }, "小助手 现在没法继续，这次已结束。"],
    ["the deadline passed before the service closed it (close still null)", { expiresAt: new Date(NOW - 60_000).toISOString() }, "这次已结束。"],
  ]) {
    it(`closed — ${label}: 「${text}」, no 结束`, async () => {
      await openAsA(watchedS(fields));
      expect(banner().textContent).toBe(text);
      expect(within(banner()).queryByRole("button")).toBeNull();
    });
  }

  it("A may write in S while the card is open: the composer is there", async () => {
    await openAsA(watchedS({ nextSide: "target" }));
    expect(inMain().getByRole("textbox", { name: "消息内容" })).toBeTruthy();
  });

  it("A's own message in S is an ordinary send (no `errandReplyOf` from the web)", async () => {
    const { api } = await openAsA(watchedS());
    type("我也想去");
    await click(sendButton());
    const [, body] = api.sendMessage.mock.calls[0];
    expect("errandReplyOf" in body).toBe(false);
  });
});

// ── A's card in A–X for a friend (R2-4, R2-10)

const SITE_FREE = { source: "site", id: "free-1" };
const personCard = (fields = {}) => ({
  state: "holding",
  reason: null,
  target: { kind: "person", id: ANN, name: "小安", handle: "ann" },
  opening: "小安你好，Mei 想问你周末去不去爬山？",
  holdUntil: new Date(NOW + 10_000).toISOString(),
  notes: [],
  conversationId: null,
  first: false,
  version: 2,
  // (One life §6: a person card carries `targetKind`, `expiresAt` — null before the post — and `close`.)
  targetKind: "person",
  expiresAt: null,
  close: null,
  ...fields,
});
const cardMsg = (seq, card) => notice(A1, seq, "托办：小助手 去问 小安", { event: "errand", actorId: AG1, errandId: E1, card });
const lineMsg = (seq, code) => notice(A1, seq, "line", { event: "errand_line", actorId: AG1, errandId: E1, card: { code } });

async function openAX(messages, { api = {} } = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq }), watchedS()], messages, PEOPLE_A), social: { enabled: true } }),
    api: baseApi(api),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const head = (seq) => [...li(seq).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent);
const ASK = wire(A1, 1, ME_ID, "帮我问问小安周末去不去爬山");

describe("A's preview card for a friend", () => {
  it("holding: named 托办 · {P} @handle; its head 发给 {P} / 好友; the opening; the same countdown, 撤回 and 立即发送", async () => {
    const { api } = await openAX([ASK, cardMsg(2, personCard())]);
    const card = li(2).querySelector(".errand-card");
    expect(card.getAttribute("aria-label")).toBe("托办 · 小安 @ann");
    // (The handle in visible text: fix round 1, item 9.)
    expect(head(2)).toEqual(["发给 小安", "@ann · 好友"]);
    expect(within(li(2)).getByText("小安你好，Mei 想问你周末去不去爬山？")).toBeTruthy();
    const foot = li(2).querySelector(".errand-foot");
    expect(foot.querySelector(".errand-countdown").textContent).toBe("10 秒后发出");
    expect([...foot.querySelectorAll("button, a")].map((b) => b.textContent)).toEqual(["撤回", "立即发送"]);
    await click(within(foot).getByRole("button", { name: "立即发送" }));
    expect(api.sendErrandNow).toHaveBeenCalledWith(E1, 2);
  });

  it("posted: (task R2 B) 「{P} 还可以回复…」 and 查看对话, which opens S (A is an observer there)", async () => {
    await openAX([ASK, cardMsg(2, personCard({ state: "open", holdUntil: null, conversationId: SA, expiresAt: new Date(NOW + 72 * H).toISOString() }))]);
    const foot = li(2).querySelector(".errand-foot");
    expect(foot.textContent).toContain("小安 还可以回复，3 天内有效。");
    const link = within(foot).getByRole("link", { name: /查看对话/ });
    expect(link.getAttribute("href")).toBe(`/chat/${SA}`);
    await click(link);
    expect(screen.getByTestId("social-note").textContent).toBe("你在旁观小助手和小安的对话。你发言时，对方会看到你是主人。");
  });

  // Task R2 B: from the post until the card really closes, ONE state on A's card — P can still answer, until when — and 结束 always.
  const LATER = new Date(NOW + 72 * H).toISOString();
  for (const [label, fields] of [
    ["open", { state: "open" }],
    ["X writing", { state: "open", nextSide: "initiator" }],
    ["P's turn after X answered", { state: "open", nextSide: "target" }],
  ]) {
    it(`sent, ${label}: 「小安 还可以回复，3 天内有效。」, 查看对话 and 结束`, async () => {
      const { api } = await openAX([ASK, cardMsg(2, personCard({ holdUntil: null, conversationId: SA, expiresAt: LATER, ...fields }))]);
      const foot = li(2).querySelector(".errand-foot");
      expect(foot.textContent).toContain("小安 还可以回复，3 天内有效。");
      expect(foot.textContent).not.toMatch(/已办完|已发给/);
      await click(within(foot).getByRole("button", { name: "结束" }));
      expect(api.endErrand).toHaveBeenCalledWith(E1);
    });
  }

  // One life §6: a closed card says the sentence of its `close` — drawn from the card alone, no line loaded — with nothing to press.
  const PAST = new Date(NOW - 60_000).toISOString();
  for (const [label, fields, text] of [
    ["the deadline after P replied (answered)", { state: "ended", reason: "expired", close: "answered", expiresAt: PAST }, "已办完"],
    ["a legacy settled card (done)", { state: "done", close: "answered", expiresAt: PAST }, "已办完"],
    ["A's 结束 (ended_self)", { state: "ended", reason: "cancelled", close: "ended_self", expiresAt: LATER }, "已结束。"],
    ["P's 不回答 after replying (ended_other)", { state: "ended", reason: "declined", close: "ended_other", expiresAt: LATER }, "小安 结束了这次提问。"],
    ["P's 不回答 before any reply", { state: "ended", reason: "declined", close: "declined_by_person", expiresAt: LATER }, "小安 没有回答。"],
    ["no reply in time", { state: "ended", reason: "expired", close: "no_reply", expiresAt: PAST }, "小安 还没回复，这次已结束。"],
    ["P out of reach", { state: "ended", reason: "unavailable", close: "unreachable", expiresAt: LATER }, "联系不上 小安，这次已结束。"],
    ["the turns' fuse", { state: "ended", reason: "expired", close: "fuse_turns", expiresAt: LATER }, "已经来回谈了 20 轮，先停在这里（这是防止谈个没完的上限，平时碰不到）。"],
    ["the deadline passed before the service closed it (close still null)", { state: "open", expiresAt: PAST }, "这次已结束。"],
  ]) {
    it(`closed — ${label}: 「${text}」 from \`close\`, no 结束, not 已发给`, async () => {
      await openAX([ASK, cardMsg(2, personCard({ holdUntil: null, conversationId: SA, ...fields }))]);
      const foot = li(2).querySelector(".errand-foot");
      expect(foot.textContent).toContain(text);
      expect(foot.textContent).not.toMatch(/已发给|还可以回复/);
      expect(within(li(2)).queryByRole("button")).toBeNull();
    });
  }

  it("the ending is read from `close`, never searched in the lines: a line held beside it changes nothing", async () => {
    await openAX([ASK, cardMsg(2, personCard({ state: "ended", reason: "cancelled", close: "ended_self", holdUntil: null, conversationId: SA, expiresAt: LATER })), lineMsg(3, "no_reply")]);
    expect(li(2).querySelector(".errand-foot").textContent).toContain("已结束。");
    expect(li(2).querySelector(".errand-foot").textContent).not.toContain("还没回复");
    expect(li(3).textContent).toBe("小安 还没回复，这次已结束。");
  });

  for (const [code, text] of [
    ["unreachable", "联系不上 小安，这次已结束。"],
    ["declined_by_person", "小安 没有回答。"],
    ["no_reply", "小安 还没回复，这次已结束。"],
    // (One life §1, §4: a supplement not yet posted when the card closed — a plain sentence, never the code.)
    ["supplement_unsent", "小助手 还没发出的补充没有发给 小安。"],
  ]) {
    it(`the line ${code}: 「${text}」`, async () => {
      await openAX([ASK, cardMsg(2, personCard({ state: "ended", holdUntil: null, conversationId: SA, reason: "unavailable", close: code === "supplement_unsent" ? "unreachable" : code })), lineMsg(3, code)]);
      expect(li(3).textContent).toBe(text);
      expect(li(3).textContent).not.toContain(code);
    });
  }
});

describe("a conversation with no person errand is drawn as before", () => {
  it("a visitor's chat with an Agent (no `errand`): no card, no chip, no tag; a stray `errand` on a message changes nothing", async () => {
    const { errand: _none, ...plain } = sOf();
    // (Fix round 1, item 14: the stray marker is really there — on my own message.)
    const { api } = await openAsP({ ...plain, lastSeq: 2, readSeq: 2 }, [wire(S, 1, AGB, "你好"), wire(S, 2, ME_ID, "在吗", { errand: { id: E1 } })]);
    expect(document.querySelector(".errand-question")).toBeNull();
    expect(li(2).querySelector(".bubble").textContent).toContain("在吗");
    expect(chip()).toBeNull();
    expect(document.querySelectorAll(".msg-meta .tag-muted").length).toBe(0);
    type("hi");
    await click(sendButton());
    expect("errandReplyOf" in api.sendMessage.mock.calls[0][1]).toBe(false);
  });

  it("an Agent errand's S: an opening carrying `errand` is still an ordinary message there (no question card)", async () => {
    const AGY = "00000000-0000-4000-8000-0000000000b8";
    const people = [...PEOPLE_A, { ...agentPrincipal(AGY, "bo.mi", "小米"), ownerId: BO }];
    const S2 = "00000000-0000-4000-8000-000000006003";
    const conv = {
      ...watchedS(),
      id: S2,
      social: { participants: [AG1, AGY], agents: [{ id: AG1, ownerId: ME_ID }, { id: AGY, ownerId: BO }] },
      members: [
        { id: AG1, role: "speaker", isCreator: false },
        { id: AGY, role: "speaker", isCreator: false },
        { id: ME_ID, role: "observer", isCreator: false },
        { id: BO, role: "observer", isCreator: false },
      ],
      errand: { id: E1, state: "open", initiatorId: AG1, targetId: AGY, nextSide: "target", idle: false, listening: false },
    };
    await openApp({
      sync: () => ({ ...syncOf([agentConv(A1, AG1), conv], [wire(S2, 1, AG1, "你好", { errand: { id: E1 } })], people), social: { enabled: true } }),
      api: baseApi(),
      handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
    });
    fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
    await flush();
    await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("tab", { name: "别人" }));
    await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getAllByRole("button")[0]);
    expect(document.querySelector(".errand-question")).toBeNull();
    expect(li(1).querySelector(".bubble").textContent).toContain("你好");
    expect(banner().textContent).toContain("小米 正在回复…");
  });
});

describe("styles", () => {
  it("不回答 and the chip's × are 44px targets on a coarse pointer or a narrow screen; the card wraps in a 360px column", () => {
    const rules = [...stylesheet(), ...parseCss(read("src/styles/social.css"))];
    const coarse = "(pointer: coarse), (max-width: 480px)";
    expect(rulesFor(rules, ".errand-foot .btn::after", coarse).some((r) => r.decl["min-height"] === "44px")).toBe(true);
    expect(rulesFor(rules, ".errand-reply-chip .icon-btn::after", coarse).some((r) => r.decl.inset === "-9px")).toBe(true);
    expect(rulesFor(rules, ".errand-face", null).some((r) => r.decl["overflow-wrap"] === "anywhere")).toBe(true);
    expect(rulesFor(rules, ".errand-reply-chip", null).some((r) => r.decl["min-width"] === "0")).toBe(true);
  });
});
