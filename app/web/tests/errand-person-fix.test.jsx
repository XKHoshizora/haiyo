// @vitest-environment jsdom
// An errand to a person (task P6), fix round 1 (etp-P6-review-codex.md). The root: where P's reply goes is a card's id, chosen once and
// kept with the draft (`replyTo`), and whether a card is open is one rule read by the card, the composer and A's banner alike. Then: the
// composer of a conversation closed to ordinary messages while a card is open (2), two refused replies both kept (4), errand formatting on
// the question and its thread only (8), A's card for a friend (9), 不回答 with 撤销 (10), A's 结束 per errand (11), the marker only on X's
// message (14). Fixtures stand in for the wire, as in errand-person.test.jsx.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, notice, syncOf, usageOf, wire } from "./fixtures.js";
import { NOW, click, elapse, flush, goChats, goContacts, inMain, installBrowser, openApp, push } from "./harness.jsx";
import { forgetErrandHintMemory } from "../src/data/errandHint.js";
import { initial, resetKeepingDrafts } from "../src/data/model.js";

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
const S = "00000000-0000-4000-8000-000000006001";
const SA = "00000000-0000-4000-8000-000000006002";
const E0 = "00000000-0000-4000-8000-00000000e600";
const E1 = "00000000-0000-4000-8000-00000000e601";
const E2 = "00000000-0000-4000-8000-00000000e602";
const QUESTION = "小周你好，阿波想问你这周末要不要一起去旅行？";

const personErrand = (fields = {}) => ({
  id: E1,
  state: "open",
  initiatorId: AGB,
  targetId: ME_ID,
  nextSide: null,
  idle: false,
  listening: false,
  consulting: null,
  targetKind: "person",
  ownerId: BO,
  ownerName: "阿波",
  agentName: "小帮手",
  expiresAt: new Date(NOW + 72 * H).toISOString(),
  ...fields,
});
const PEOPLE = [...PRINCIPALS, { ...agentPrincipal(AGB, "bo.helper", "小帮手"), ownerId: BO }, { ...agentPrincipal(AG1), ownerId: ME_ID }];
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
  await openS();
  return { ...app, env };
}
const openS = () => click(screen.getByText("小帮手", { selector: ".list-col .row-name" }));

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const questionCard = (seq = 1) => li(seq)?.querySelector(".errand-question") ?? null;
const footState = (seq = 1) => questionCard(seq).querySelector(".errand-foot-state").textContent;
const box = () => screen.getByRole("textbox", { name: "消息内容" });
const chip = () => document.querySelector(".composer .errand-reply-chip");
const type = (text) => fireEvent.change(box(), { target: { value: text } });
const sendButton = () => within(document.querySelector(".composer")).getByRole("button", { name: "发送" });
const hints = () => [...document.querySelectorAll(".composer .composer-hint")].map((p) => p.textContent);
const removeChip = () => click(within(chip()).getByRole("button", { name: "取消回复 阿波 的问题" }));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
/** A second question card E2 opens in S (A closed E1 and asked again): its opening pushed, then S's word on it. */
async function secondCardOpens(app, { closeFirst = true } = {}) {
  app.env.convs = [sOf({ lastSeq: 2, errand: personErrand({ id: E2 }) })];
  if (closeFirst) await push(app.transport, { type: "message", message: opening(2, E2, "阿波还想问：下周呢？") });
  await flush();
  await push(app.transport, { type: "conversation", id: S });
  await flush();
}

describe("ROOT — where a reply goes is a card's id, chosen once and kept", () => {
  it("(review 1) words begun for the first card keep that card: closed meanwhile and a second one opened, the chip is not the second's, the send carries no id, and 「这个问题已经结束」 is said", async () => {
    const app = await openAsP();
    type("可以");
    await secondCardOpens(app);
    expect(within(questionCard(2)).getByRole("button", { name: "不回答" })).toBeTruthy();
    expect(chip()).toBeNull();
    expect(hints()).toContain("这个问题已经结束");
    expect(box().value).toBe("可以");
    await click(sendButton());
    expect(app.api.sendMessage).toHaveBeenCalledTimes(1);
    expect("errandReplyOf" in app.api.sendMessage.mock.calls[0][1]).toBe(false);
    // (The box is empty now: the open card's chip goes on by itself.)
    expect(chip()).toBeTruthy();
    expect(hints()).not.toContain("这个问题已经结束");
  });

  it("(review 1) a card that opens while P writes ordinary words does not take them over; once they are sent, its chip goes on", async () => {
    const { errand: _none, ...plain } = sOf();
    const app = await openAsP({ ...plain, lastSeq: 1, readSeq: 1 }, [wire(S, 1, AGB, "你好")]);
    type("最近好吗");
    await secondCardOpens(app);
    expect(questionCard(2)).toBeTruthy();
    expect(chip()).toBeNull();
    await click(sendButton());
    expect("errandReplyOf" in app.api.sendMessage.mock.calls[0][1]).toBe(false);
    expect(chip().textContent).toContain("回复 阿波 的问题");
  });

  it("(review 5) the choice is kept with the draft: the chip taken off stays off over a switch to Contacts and back", async () => {
    const app = await openAsP();
    await removeChip();
    type("顺便说一句");
    await goContacts();
    await goChats();
    await openS();
    expect(box().value).toBe("顺便说一句");
    expect(chip()).toBeNull();
    await click(sendButton());
    expect("errandReplyOf" in app.api.sendMessage.mock.calls[0][1]).toBe(false);
  });

  it("(review 5) …and a sign-out's reset of the page keeps it with the draft, and what was learned of the cards", () => {
    const model = { ...initial(), owner: ME_ID, drafts: { [S]: "好" }, replyTo: { [S]: E1 }, questions: { [S]: { offered: E1, closed: [E0], awaiting: E1, declining: null } } };
    const next = resetKeepingDrafts(model);
    expect(next.drafts[S]).toBe("好");
    expect(next.replyTo[S]).toBe(E1);
    expect(next.questions[S]).toMatchObject({ offered: E1, closed: [E0], awaiting: null });
  });

  it("(review 5) the open card offers 「回复这个问题」 whenever its chip is not on; pressed, the chip is on, the box has the focus, the send carries the card", async () => {
    const { api } = await openAsP();
    expect(within(questionCard()).queryByRole("button", { name: "回复这个问题" })).toBeNull();
    await removeChip();
    await click(within(questionCard()).getByRole("button", { name: "回复这个问题" }));
    expect(chip().textContent).toContain("回复 阿波 的问题");
    expect(document.activeElement).toBe(box());
    expect(within(questionCard()).queryByRole("button", { name: "回复这个问题" })).toBeNull();
    type("好呀");
    await click(sendButton());
    expect(api.sendMessage.mock.calls[0][1]).toMatchObject({ text: "好呀", errandReplyOf: E1 });
  });

  it("(review 7) at expiry the card, the chip and the send change together; the time left is rounded down", async () => {
    const { api } = await openAsP(sOf({ errand: personErrand({ expiresAt: new Date(NOW + 2 * 60_000).toISOString() }) }));
    expect(footState()).toBe("2 分钟内可以回答");
    type("来得及吗");
    expect(chip()).toBeTruthy();
    await elapse(2 * 60_000);
    expect(footState()).toBe("这个问题已经结束");
    expect(chip()).toBeNull();
    expect(hints()).toContain("这个问题已经结束");
    await click(sendButton());
    expect("errandReplyOf" in api.sendMessage.mock.calls[0][1]).toBe(false);
    cleanup();
    await openAsP(sOf({ errand: personErrand({ expiresAt: new Date(NOW + 49 * H).toISOString() }) }));
    expect(footState()).toBe("2 天内可以回答");
  });

  it("(review 3) an opening pushed before S's word on it: a card with no state line and nothing to press, S fetched; then it opens", async () => {
    // (The first card ended: since task R1b a settled one inside its lifetime would still be answerable.)
    const app = await openAsP(sOf({ errand: personErrand({ state: "ended" }) }), [opening(1)]);
    const fetched = deferred();
    app.transport.handlers.conversation = () => fetched.promise;
    await push(app.transport, { type: "message", message: opening(2, E2, "阿波还想问：下周呢？") });
    await flush();
    expect(questionCard(2)).toBeTruthy();
    expect(footState(2)).toBe("");
    expect(within(questionCard(2)).queryByRole("button")).toBeNull();
    expect(chip()).toBeNull();
    expect(app.transport.log).toContainEqual(["conversation", S]);
    await act(async () => fetched.resolve(sOf({ lastSeq: 2, errand: personErrand({ id: E2 }) })));
    await flush();
    expect(footState(2)).toBe("3 天内可以回答");
    expect(within(questionCard(2)).getByRole("button", { name: "不回答" })).toBeTruthy();
    expect(chip()).toBeTruthy();
  });

  it("(review 3) a card refused `errand_closed` stays closed for the session: a late `open` snapshot does not bring its chip back", async () => {
    const sendMessage = vi.fn(async () => {
      throw apiError(409, "errand_closed");
    });
    const app = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    type("周六可以");
    await click(sendButton());
    await flush();
    expect(chip()).toBeNull();
    expect(footState()).toBe("这个问题已经结束");
    // (S still says open — a snapshot from before the close.)
    await push(app.transport, { type: "conversation", id: S });
    await flush();
    expect(chip()).toBeNull();
    expect(footState()).toBe("这个问题已经结束");
    expect(within(questionCard()).queryByRole("button")).toBeNull();
    expect(box().value).toBe("周六可以");
  });

  it("(review 6) 改一下 on a failed reply restores its card and its quote with the words", async () => {
    let n = 0;
    const sendMessage = vi.fn(async (_id, body) => {
      n += 1;
      if (n === 1) throw apiError(400, "bad_mentions");
      return { message: wire(S, 3, ME_ID, body.text, { clientTxn: body.clientTxn }) };
    });
    const { layer, api } = await openAsP(sOf({ lastSeq: 2, readSeq: 2 }), [opening(), wire(S, 2, AGB, "补充一句：可以带家人", { errandReplyOf: E1 })], { api: { sendMessage } });
    await act(async () => layer.actions.setQuote(S, 2));
    await flush();
    type("好的");
    await click(sendButton());
    await flush();
    expect(api.sendMessage.mock.calls[0][1]).toMatchObject({ errandReplyOf: E1, replyToSeq: 2 });
    // (P took the chip off meanwhile; 改一下 brings back what that reply was for.)
    await removeChip();
    await click(screen.getByRole("button", { name: "改一下" }));
    expect(box().value).toBe("好的");
    expect(chip().textContent).toContain("回复 阿波 的问题");
    expect(document.querySelector(".composer .reply-chip:not(.errand-reply-chip)")).toBeTruthy();
    await click(sendButton());
    expect(api.sendMessage.mock.calls[1][1]).toMatchObject({ text: "好的", errandReplyOf: E1, replyToSeq: 2 });
  });
});

describe("(review 2) a conversation closed to ordinary messages, with P's card open", () => {
  const closedS = () => sOf({ canSend: { ok: false, reason: "not_friends" } });

  it("P has the composer, text only; with the chip the answer goes; without it 发送 is off and no rule is said", async () => {
    const { api } = await openAsP(closedS());
    expect(box()).toBeTruthy();
    expect(screen.queryByText("你现在不能和小帮手聊天了。")).toBeNull();
    expect(within(document.querySelector(".composer")).queryByRole("button", { name: "发送图片或视频" })).toBeNull();
    expect(within(document.querySelector(".composer")).queryByRole("button", { name: "发送文件" })).toBeNull();
    await removeChip();
    type("先不说");
    expect(sendButton().disabled).toBe(true);
    expect(hints().filter((h) => h !== "Enter 发送 · Shift+Enter 换行")).toEqual([]);
    await click(within(questionCard()).getByRole("button", { name: "回复这个问题" }));
    await click(sendButton());
    expect(api.sendMessage.mock.calls[0][1]).toMatchObject({ text: "先不说", errandReplyOf: E1 });
  });

  it("once the card is closed there, the conversation reads closed — in the card's own words (task R3: never 「你现在不能和…聊天了」)", async () => {
    await openAsP(sOf({ canSend: { ok: false, reason: "not_friends" }, errand: personErrand({ state: "ended" }) }));
    expect(screen.queryByRole("textbox", { name: "消息内容" })).toBeNull();
    expect(screen.queryByText("你现在不能和小帮手聊天了。")).toBeNull();
    expect(screen.getByText("这个问题已经结束。")).toBeTruthy();
  });
});

describe("(review 4) two replies refused `errand_closed`", () => {
  it("both texts come back, one per line; none lost", async () => {
    const sends = [];
    const sendMessage = vi.fn(() => {
      const d = deferred();
      sends.push(d);
      return d.promise;
    });
    const app = await openAsP(sOf(), [opening()], { api: { sendMessage } });
    type("第一句");
    await click(sendButton());
    type("第二句");
    await click(sendButton());
    expect(sendMessage.mock.calls.map((c) => c[1].errandReplyOf)).toEqual([E1, E1]);
    await goContacts();
    app.env.convs = [sOf({ errand: personErrand({ state: "ended" }) })];
    await act(async () => {
      sends[0].reject(apiError(409, "errand_closed"));
      sends[1].reject(apiError(409, "errand_closed"));
    });
    await flush();
    await goChats();
    await openS();
    expect(box().value).toBe("第一句\n第二句");
    expect(hints()).toContain("这个问题已经结束");
    expect(screen.queryByText(/发送失败/)).toBeNull();
  });
});

describe("(review 8) errand formatting on the question and its thread only", () => {
  it("X's ordinary message above a card keeps its working link", async () => {
    await openAsP(sOf({ lastSeq: 3, readSeq: 3 }), [wire(S, 1, AGB, "看看这个 https://example.com/a"), opening(2), wire(S, 3, AGB, "原话 https://example.com/b", { errandReplyOf: E1 })]);
    expect(li(1).querySelector('a[href="https://example.com/a"]')).toBeTruthy();
    expect(questionCard(2)).toBeTruthy();
    // (A message of the thread is still drawn inert.)
    expect(li(3).querySelector('a[href="https://example.com/b"]')).toBeNull();
    expect(li(3).textContent).toContain("https://example.com/b");
  });
});

describe("(review 14) the question card is X's message with the marker, nobody else's", () => {
  it("a stray `errand.id` on P's own message in S is ordinary text", async () => {
    await openAsP(sOf({ lastSeq: 2, readSeq: 2 }), [opening(), wire(S, 2, ME_ID, "我也想问问", { errand: { id: E1 } })]);
    expect(questionCard(1)).toBeTruthy();
    expect(questionCard(2)).toBeNull();
    expect(li(2).querySelector(".bubble").textContent).toContain("我也想问问");
  });
});

describe("(review 10) 不回答: seamless and undoable", () => {
  it("closes the card at once with 「已选择不回答」 and 撤销; the request goes when the 5 seconds pass", async () => {
    const { api } = await openAsP();
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    expect(footState()).toBe("已选择不回答");
    expect(within(questionCard()).getByRole("button", { name: "撤销" })).toBeTruthy();
    expect(within(questionCard()).queryByRole("button", { name: "不回答" })).toBeNull();
    expect(document.activeElement).toBe(within(questionCard()).getByRole("button", { name: "撤销" }));
    expect(chip()).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.declineErrand).not.toHaveBeenCalled();
    await elapse(4999);
    expect(api.declineErrand).not.toHaveBeenCalled();
    await elapse(1);
    expect(api.declineErrand).toHaveBeenCalledTimes(1);
    expect(api.declineErrand).toHaveBeenCalledWith(E1);
    expect(footState()).toBe("这个问题已经结束");
    expect(within(questionCard()).queryByRole("button")).toBeNull();
  });

  it("(13) by keyboard: 撤销 takes the focus; when the window is over and 撤销 goes, the card itself has it; a live region already there says each step", async () => {
    await openAsP();
    const card = questionCard();
    const live = card.querySelector('[aria-live="polite"]');
    expect(live).not.toBeNull();
    expect(live.textContent).toBe("");
    const decline = within(card).getByRole("button", { name: "不回答" });
    decline.focus();
    await click(decline);
    expect(document.activeElement).toBe(within(card).getByRole("button", { name: "撤销" }));
    expect(live.textContent).toBe("已选择不回答");
    await elapse(5000);
    expect(within(questionCard()).queryByRole("button")).toBeNull();
    expect(questionCard()).toBe(card);
    expect(document.activeElement).toBe(card);
    expect(card.querySelector('[aria-live="polite"]')).toBe(live);
    expect(live.textContent).toBe("这个问题已经结束");
  });

  it("(13) a card that ends while the focus is elsewhere does not take it", async () => {
    await openAsP();
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    box().focus();
    await elapse(5000);
    expect(document.activeElement).toBe(box());
  });

  it("撤销 restores the open card (and its chip) and sends nothing", async () => {
    const { api } = await openAsP();
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    await click(within(questionCard()).getByRole("button", { name: "撤销" }));
    expect(footState()).toBe("3 天内可以回答");
    expect(within(questionCard()).getByRole("button", { name: "不回答" })).toBeTruthy();
    expect(chip()).toBeTruthy();
    await elapse(10_000);
    expect(api.declineErrand).not.toHaveBeenCalled();
  });

  it("leaving the conversation sends it at once (never lost)", async () => {
    const { api } = await openAsP();
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    await goContacts();
    expect(api.declineErrand).toHaveBeenCalledWith(E1);
    await elapse(10_000);
    expect(api.declineErrand).toHaveBeenCalledTimes(1);
  });

  it("the tab hidden sends it at once", async () => {
    const { api } = await openAsP();
    await click(within(questionCard()).getByRole("button", { name: "不回答" }));
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    visibility.mockRestore();
    expect(api.declineErrand).toHaveBeenCalledWith(E1);
    expect(footState()).toBe("这个问题已经结束");
  });
});

// ── A's side

const PEOPLE_A = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }];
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
  lastSeq: 1,
  readSeq: 1,
  unread: 0,
  errand: personErrand({ initiatorId: AG1, targetId: ANN, ownerId: ME_ID, ownerName: "Mei", agentName: "小助手", ...errand }),
});
const openingA = (seq = 1, id = E1) => wire(SA, seq, AG1, "小安你好，Mei 想问你周末去不去爬山？", { errand: { id }, errandReplyOf: id });

async function openAsA(conv, messages = [openingA()]) {
  const env = { convs: [conv] };
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), ...env.convs], messages, PEOPLE_A), social: { enabled: true } }),
    api: baseApi(),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "别人" }));
  await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getAllByRole("button")[0]);
  return { ...app, env };
}
const banner = () => document.querySelector("[data-testid='errand-banner']");

describe("A's banner", () => {
  it("(review 7) at the open card's expiry it no longer offers 结束 (the same rule as the card and the chip)", async () => {
    await openAsA(watchedS({ expiresAt: new Date(NOW + 60_000).toISOString() }));
    expect(within(banner()).getByRole("button", { name: "结束" })).toBeTruthy();
    await elapse(60_000);
    expect(banner().textContent).toBe("这次已结束。");
    expect(within(banner()).queryByRole("button")).toBeNull();
  });

  it("(review 11) 结束 pressed for one question; a second question opens in the same S: its own 结束 is offered", async () => {
    const app = await openAsA(watchedS());
    await click(within(banner()).getByRole("button", { name: "结束" }));
    expect(app.api.endErrand).toHaveBeenCalledWith(E1);
    expect(within(banner()).queryByRole("button", { name: "结束" })).toBeNull();
    app.env.convs = [{ ...watchedS({ id: E2 }), lastSeq: 2 }];
    await push(app.transport, { type: "message", message: openingA(2, E2) });
    await push(app.transport, { type: "conversation", id: SA });
    await flush();
    await click(within(banner()).getByRole("button", { name: "结束" }));
    expect(app.api.endErrand).toHaveBeenLastCalledWith(E2);
  });
});

// A's card in A–X for a friend (review 9).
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
  // (One life §6: what tells a person card, its deadline and how it closed.)
  targetKind: "person",
  expiresAt: new Date(NOW + 72 * 3600_000).toISOString(),
  close: null,
  ...fields,
});
const cardMsg = (seq, card) => notice(A1, seq, "托办：小助手 去问 小安", { event: "errand", actorId: AG1, errandId: E1, card });
async function openAX(messages) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq }), watchedS()], messages, PEOPLE_A), social: { enabled: true } }),
    api: baseApi(),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const head = (seq) => [...li(seq).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent);
const ASK = wire(A1, 1, ME_ID, "帮我问问小安周末去不去爬山");

describe("(review 9) A's preview card for a friend", () => {
  it("shows the friend's @handle in visible text (not only a hover title or the accessible name)", async () => {
    await openAX([ASK, cardMsg(2, personCard())]);
    const visible = li(2).querySelector(".errand-who-2");
    expect(visible.textContent).toContain("@ann");
    expect(visible.getAttribute("aria-hidden")).toBeNull();
  });

  it("with `target` null the head is neutral: the name as asked, neither 「Agent」 nor 「好友」", async () => {
    await openAX([ASK, cardMsg(2, personCard({ target: null, targetName: "小安" }))]);
    expect(head(2)).toEqual(["发给 小安"]);
    expect(li(2).querySelector(".errand-head").textContent).not.toMatch(/Agent|好友/);
  });
});

// The integrated fix round, C: X's supplement to a friend held on A's open card (`card.supplement`, `{text, holdUntil}`), its own preview.
const SUPPLEMENT = "Mei 说油钱她出一半，周六见？";
const openCard = (supplement) =>
  personCard({ state: "open", holdUntil: null, conversationId: SA, version: 5, supplement });
const held = () => ({ text: SUPPLEMENT, holdUntil: new Date(NOW + 10_000).toISOString() });
const supplementBox = (seq) => li(seq).querySelector(".errand-supplement");

describe("(INT C) a held supplement on A's card to a friend", () => {
  it("draws X's exact words, the countdown and the bar, with 撤回 and 立即发送 — the card's opening and 结束 as they were", async () => {
    await openAX([ASK, cardMsg(2, openCard(held()))]);
    const box = supplementBox(2);
    expect(box).not.toBeNull();
    expect(box.querySelector(".errand-opening").textContent).toBe(SUPPLEMENT);
    expect(box.querySelector(".errand-countdown").textContent).toBe("10 秒后发出");
    expect(box.querySelector(".errand-hold-bar")).not.toBeNull();
    expect(within(box).getByRole("button", { name: "撤回" })).toBeTruthy();
    expect(within(box).getByRole("button", { name: "立即发送" })).toBeTruthy();
    expect(within(li(2)).getByRole("button", { name: "结束" })).toBeTruthy();
  });

  it("立即发送 names the supplement shown (its holdUntil) beside the card's version; its button goes with its answer", async () => {
    const app = await openAX([ASK, cardMsg(2, openCard(held()))]);
    await click(within(supplementBox(2)).getByRole("button", { name: "立即发送" }));
    expect(app.api.sendErrandNow).toHaveBeenCalledWith(E1, 5, held().holdUntil);
    expect(within(supplementBox(2)).queryByRole("button", { name: "立即发送" })).toBeNull();
  });

  it("撤回 calls the withdraw route bound to the preview shown — the supplement's holdUntil, not the card's version (one life §4, review #1)", async () => {
    const app = await openAX([ASK, cardMsg(2, openCard(held()))]);
    await click(within(supplementBox(2)).getByRole("button", { name: "撤回" }));
    expect(app.api.withdrawErrand).toHaveBeenCalledWith(E1, held().holdUntil);
    expect(within(supplementBox(2)).queryByRole("button", { name: "撤回" })).toBeNull();
  });

  it("none held (null, absent, out of shape) or the window over → no supplement drawn", async () => {
    for (const s of [null, undefined, { text: "", holdUntil: held().holdUntil }, { text: SUPPLEMENT, holdUntil: "soon" }, { text: SUPPLEMENT, holdUntil: new Date(NOW - 1000).toISOString() }]) {
      cleanup();
      await openAX([ASK, cardMsg(2, openCard(s))]);
      expect(supplementBox(2)).toBeNull();
    }
  });
});
