// @vitest-environment jsdom
// An errand to a person, task R (etp-R-prompt.md: what twelve real-model conversations on the acceptance site showed), the web's part:
// one life (replacing R1b) — a card is open until its one close, whatever X's post routed; closed after it;
// R2 — A's side of S while A's card is open there: A can write whenever the banner says so, and nothing invites A where A cannot;
// R3 — P is never told a relationship changed when one question ended; R6 — a fresh card reads 「3 天内可以回答」.
// Fixtures stand in for the wire, as in errand-person.test.jsx; the canSend a person-card-only S really has is `no_access`.
import "./markdown-ready.js";
import { H, AGB, S, SA, E0, E1, PEOPLE, personFixtures, opening, baseApi } from "./person-errand.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, MODELS, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, emptySocial, syncOf, wire } from "./fixtures.js";
import { NOW, click, flush, inMain, installBrowser, openApp } from "./harness.jsx";
import { forgetErrandHintMemory } from "../src/data/errandHint.js";
import { answerWithin } from "../src/data/errandCopy.js";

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

/** What a person-card-only S's write rule answers (no contact row between P and X: sync/read.ts `socialCanSendMany`). */
const NO_ACCESS = { ok: false, reason: "no_access" };

const { personErrand, sOf } = personFixtures({ canSend: NO_ACCESS });

async function openAsP(conv = sOf(), messages = [opening()]) {
  const app = await openApp({
    sync: () => ({ ...syncOf([agentConv(A1, AG1), conv], messages, PEOPLE), social: { enabled: true } }),
    api: baseApi(),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  await click(screen.getByText("小帮手", { selector: ".list-col .row-name" }));
  return app;
}

const PEOPLE_A = [...PRINCIPALS, { ...agentPrincipal(AG1), ownerId: ME_ID }];
const watchedS = (errand = {}, fields = {}) => ({
  id: SA,
  type: "agent_social",
  title: null,
  myRole: "observer",
  closed: false,
  canSend: NO_ACCESS,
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
  ...fields,
});
const openingA = () => wire(SA, 1, AG1, "小安你好，Mei 想问你周末去不去爬山？", { errand: { id: E1 }, errandReplyOf: E1 });

async function openAsA(conv, messages = [openingA(), wire(SA, 2, ANN, "去的", { errandReplyOf: E1 })], { blocked = [] } = {}) {
  const app = await openApp({
    social: { ...emptySocial(), blocked },
    sync: () => ({ ...syncOf([agentConv(A1, AG1), conv], messages, PEOPLE_A), social: { enabled: true } }),
    api: baseApi(),
    handlers: { agents: () => ({ agents: [agentOf(AG1, { model: { source: "site", id: "free-1" } })] }), models: () => MODELS },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
  await flush();
  await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
  await click(inMain().getByRole("tab", { name: "参与的会话" }));
  await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getAllByRole("button")[0]);
  return app;
}

const box = () => screen.queryByRole("textbox", { name: "消息内容" });
const banner = () => document.querySelector("[data-testid='errand-banner']");
const questionCard = () => document.querySelector(`ol.messages li[data-msg="m1"] .errand-question`);
const chip = () => document.querySelector(".composer .errand-reply-chip");
const sendButton = () => within(document.querySelector(".composer")).getByRole("button", { name: "发送" });

describe("R6: the time left on a card", () => {
  it("is shown with a slack of one hour before flooring: a fresh card (71 h 59 m left) reads 3 天; 49 h reads 2 天", () => {
    expect(answerWithin(72 * H - 60_000)).toBe("3 天内可以回答");
    expect(answerWithin(71 * H)).toBe("3 天内可以回答");
    expect(answerWithin(49 * H)).toBe("2 天内可以回答");
    expect(answerWithin(47 * H)).toBe("2 天内可以回答");
    expect(answerWithin(47 * H - 1)).toBe("46 小时内可以回答");
    expect(answerWithin(30 * 60_000)).toBe("30 分钟内可以回答");
  });

  it("P's fresh card reads 3 天 though a minute has gone", async () => {
    await openAsP(sOf({ errand: personErrand({ expiresAt: new Date(NOW + 72 * H - 60_000).toISOString() }) }));
    expect(within(questionCard()).getByText("3 天内可以回答")).toBeTruthy();
  });
});

// One life (design 2026-12-08 §6, §7: replaces R1b's "a card X settled stays answerable"): a card is open until its one real close —
// whatever X's post routed — and closed after it; P may answer and decline while it is open.
describe("one life: an open card stays answerable whatever X did; a closed one is closed (P's side)", () => {
  it("open after X answered (P's turn): the same card, still answerable — the chip on, the answer goes with the card's id; 不回答 offered", async () => {
    const { api } = await openAsP(sOf({ errand: personErrand({ nextSide: "target" }) }));
    expect(within(questionCard()).getByText("3 天内可以回答")).toBeTruthy();
    expect(within(questionCard()).getByRole("button", { name: "不回答" })).toBeTruthy();
    expect(chip()).toBeTruthy();
    fireEvent.change(box(), { target: { value: "对了，我带帐篷" } });
    await click(sendButton());
    expect(api.sendMessage.mock.calls[0][1]).toMatchObject({ text: "对了，我带帐篷", errandReplyOf: E1 });
  });

  it("closed (`close` set; a legacy settled card too) — inside its old lifetime as well: 「这个问题已经结束」, no chip", async () => {
    for (const errand of [{ state: "ended", close: "closed" }, { state: "done", close: "closed" }]) {
      await openAsP(sOf({ errand: personErrand(errand) }));
      expect(questionCard().querySelector(".errand-foot-state").textContent).toBe("这个问题已经结束");
      expect(chip()).toBeNull();
      cleanup();
    }
  });
});

describe("R3: P is never told a relationship changed when one question ended", () => {
  it("the card ended in a conversation whose only ground was the card: the card's own 「这个问题已经结束」, nothing of chatting or of the Agent", async () => {
    await openAsP(sOf({ errand: personErrand({ state: "ended" }) }));
    expect(box()).toBeNull();
    expect(screen.queryByText(/不能和|聊天|Agent/, { selector: ".chat-col *:not(.errand-question *)" })).toBeNull();
    expect(document.body.textContent).not.toContain("你现在不能和小帮手聊天了");
    expect(questionCard().querySelector(".errand-foot-state").textContent).toBe("这个问题已经结束");
  });

  it("a reason that is not the card's (the Agent deleted) keeps its own words", async () => {
    await openAsP(sOf({ canSend: { ok: false, reason: "agent_unavailable" }, errand: personErrand({ state: "ended" }) }));
    expect(screen.getByText("这个 Agent 现在不可用。")).toBeTruthy();
  });

  it("an S with no person card keeps today's words (the visitor relation is unchanged)", async () => {
    await openAsP(sOf({ errand: undefined }), [wire(S, 1, AGB, "你好")]);
    expect(screen.getByText("你现在不能和小帮手聊天了。")).toBeTruthy();
  });
});

describe("R2: A's side of S while A's card is open there", () => {
  it("open, P's turn: the banner says the card is open (no 「在等主人回话」), and A has the composer (no 「这段对话已结束」); A's words go as an ordinary send", async () => {
    const { api } = await openAsA(watchedS({ nextSide: "target" }));
    expect(banner().textContent).toContain("还可以回复，3 天内有效。");
    expect(banner().textContent).not.toContain("在等主人回话");
    expect(document.body.textContent).not.toContain("这段对话已结束，不能再发送消息。");
    expect(box()).toBeTruthy();
    fireEvent.change(box(), { target: { value: "油钱我出一半" } });
    await click(sendButton());
    const [, body] = api.sendMessage.mock.calls[0];
    expect(body).toMatchObject({ text: "油钱我出一半" });
    expect("errandReplyOf" in body).toBe(false);
  });

  it("open, X writing: A can write too", async () => {
    await openAsA(watchedS({ nextSide: "initiator" }));
    expect(box()).toBeTruthy();
  });

  it.each([
    [{ state: "ended", close: "ended_self" }, "已结束。"],
    [{ state: "ended", close: "ended_other" }, "小安结束了这次提问。"],
    [{ state: "ended", close: "answered" }, "已办完。"],
  ])("the card closed: said once, in the banner, neither again over the chat nor on the question (%o)", async (errand, text) => {
    await openAsA(watchedS(errand));
    expect(banner().textContent.replace(/\s/g, "")).toContain(text);
    expect(document.querySelector(".notice-pause")).toBeNull();
    expect(document.body.textContent).not.toContain("这段对话已结束，不能再发送消息。");
    expect(questionCard().querySelector(".errand-foot")).toBeNull();
  });

  it("several questions, all over: the last card says that it is over as the ones before it do; how, the banner alone", async () => {
    const asked = (seq, id) => wire(SA, seq, AG1, "小安你好，Mei 想问你周日去不去？", { errand: { id }, errandReplyOf: id });
    const feet = () => [...document.querySelectorAll(".errand-question")].map((card) => card.querySelector(".errand-foot")?.textContent ?? null);
    await openAsA(watchedS({ state: "ended", close: "declined_by_person" }, { lastSeq: 3, readSeq: 3 }), [asked(1, E0), wire(SA, 2, ANN, "去的", { errandReplyOf: E0 }), asked(3, E1)]);
    expect(feet()).toEqual(["这个问题已经结束", "这个问题已经结束"]);
    expect(banner().textContent).toBe("小安没有回答。");
    cleanup();
    // (The last one still open: how long it can be answered, as before.)
    await openAsA(watchedS({}, { lastSeq: 3, readSeq: 3 }), [asked(1, E0), wire(SA, 2, ANN, "去的", { errandReplyOf: E0 }), asked(3, E1)]);
    expect(feet()).toEqual(["这个问题已经结束", "3 天内可以回答"]);
  });

  it("the card closed (a legacy settled card, ended, expired before the sweep): no composer, and nothing invites A to write", async () => {
    // (One life §6: after a close A's composer follows the ordinary write rule — this fixture's says no.)
    const past = new Date(NOW - H).toISOString();
    for (const errand of [{ state: "done", close: "answered" }, { state: "ended", close: "ended_self" }, { state: "open", expiresAt: past }]) {
      await openAsA(watchedS(errand));
      expect(box()).toBeNull();
      expect(banner().textContent).not.toContain("你可以直接在这里说");
      expect(screen.getByTestId("social-note").textContent).not.toContain("你发言时");
      // (Where to go on stands where the box was: the chat with my own Agent.)
      expect(document.querySelector(".composer").textContent).toBe("想接着聊，可以直接找小助手。发消息");
      cleanup();
    }
  });

  it("the card closed as I blocked the friend: 解除拉黑 stays above, and where to go on stands below as well", async () => {
    const blocked = [{ id: ANN, handle: "ann", displayName: "小安", kind: "human" }];
    await openAsA(watchedS({ state: "ended", close: "ended_self" }, { canSend: { ok: false, reason: "blocked" } }), undefined, { blocked });
    expect(within(document.querySelector(".chat > .notice")).getByRole("button", { name: "解除拉黑" })).toBeTruthy();
    expect(document.querySelector(".composer").textContent).toBe("想接着聊，可以直接找小助手。发消息");
  });
});
