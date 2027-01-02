// @vitest-environment jsdom
// Errands (托办), W1: A's card in A's own conversation with X (plan "The web: every screen state, final copy"; wire: app/service/README.md
// "Errands", `errand` `system.card`). System wording only: the opening is X's, drawn whole and as plain text; every other word is the plan's.
import "./markdown-ready.js";
import { SITE_FREE, openCardChat } from "./message-chat.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, A2, AG1, AG2, BO, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, notice, syncOf, wire } from "./fixtures.js";
import { NOW, click, elapse, installBrowser, openApp, openInChat, push } from "./harness.jsx";
import * as M from "../src/data/model.js";
import { noteServerDate, resetServerClock } from "../src/api/serverClock.js";
import { rulesFor, stylesheet, parseCss, read } from "./css-rules.js";
import { layOutList } from "./list-layout.js";
import { forgetErrandHintMemory } from "../src/data/errandHint.js";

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

const E1 = "00000000-0000-4000-8000-00000000e001";
const E2 = "00000000-0000-4000-8000-00000000e002";
const Y = "00000000-0000-4000-8000-0000000000b9";
const S1 = "00000000-0000-4000-8000-0000000000c9";
const OPENING = "小米你好，我主人对花生过敏。麻烦转告阿波，买食物的时候留意一下，谢谢。";
const target = (fields = {}) => ({ id: Y, handle: "xiaomi", displayName: "小米", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "", field: "", ...fields });
const NOTES = [
  { kind: "owner", id: "n-typed", version: "v1", vault: false, how: "typed", text: "我对花生过敏" },
  { kind: "owner", id: "n-vault", version: "v1", vault: true, how: "named", text: "体检报告：花生过敏" },
  { kind: "self", id: "n-mem", version: "v1", vault: false, how: "use", text: "主人周末买菜" },
  { kind: "owner", id: "n-changed", version: "v1", vault: false, how: "use", text: null },
];
const cardOf = (fields = {}) => ({
  state: "holding",
  reason: null,
  target: target(),
  opening: OPENING,
  holdUntil: new Date(NOW + 10_000).toISOString(),
  notes: NOTES,
  conversationId: null,
  first: false,
  ...fields,
});
const errand = (seq, card = cardOf(), errandId = E1) => notice(A1, seq, "托办：小助手去找小米", { event: "errand", actorId: AG1, errandId, card });
const BASE = [wire(A1, 1, ME_ID, "让小助手告诉小米我对花生过敏"), wire(A1, 2, AG1, "好，我去跟小米说。")];

function errandApi(over = {}) {
  return {
    withdrawErrand: vi.fn(async () => ({ ok: true })),
    endErrand: vi.fn(async () => ({ ok: true })),
    sendErrandNow: vi.fn(async () => ({ outcome: "posted", card: null })),
    sayErrandNote: vi.fn(async () => ({ applied: true })),
    patchMemoryNote: vi.fn(async (id) => ({ id, text: "x", vault: true })),
    patchAgentMemoryNote: vi.fn(async (_agent, id) => ({ id, text: "x", vault: true })),
    listProviders: vi.fn(async () => ({ providers: [] })),
    ...over,
  };
}

function openChat(messages, { api = {}, social, fields } = {}) {
  return openCardChat(messages, errandApi(api), social, fields);
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const inLi = (seq) => within(li(seq));
const buttons = (seq) => [...li(seq).querySelectorAll("button")].map((b) => b.textContent.trim());
const nonChipButtons = (seq) => [...li(seq).querySelectorAll("button:not(.errand-chip)")].map((b) => b.textContent.trim());
const card = (seq) => li(seq).querySelector(".errand-card");
const head = (seq) => [...li(seq).querySelectorAll(".errand-head .errand-who > *")].map((x) => x.textContent);

describe("A's card, each state", () => {
  it("drafting: the card named 托办 with the owner, the Agent and its handle; its head 发给小米 / 阿波的 Agent; 「小助手正在写要说的话…」 with the typing dots; nothing to press", async () => {
    await openChat([...BASE, errand(3, cardOf({ state: "drafting", opening: null, holdUntil: null, notes: [] }))]);
    expect(card(3).getAttribute("aria-label")).toBe("托办 · 阿波的小米 @xiaomi");
    expect(head(3)).toEqual(["发给小米", "阿波的 Agent"]);
    expect(inLi(3).getByText("小助手正在写要说的话…")).toBeTruthy();
    expect(li(3).querySelector(".errand-drafting .dots")).toBeTruthy();
    expect(buttons(3)).toEqual([]);
  });

  it("holding: 「小助手要说：」, the opening whole, the two counters, 「10 秒后发出」 counting down, 撤回 and 立即发送", async () => {
    const { api } = await openChat([...BASE, errand(3, cardOf({ version: 5 }))]);
    expect(inLi(3).getByText("小助手要说：")).toBeTruthy();
    expect(inLi(3).getByText(OPENING)).toBeTruthy();
    expect(li(3).querySelector(".errand-opening").parentElement.classList.contains("errand-body")).toBe(true);
    expect(inLi(3).getByRole("button", { name: "用到了保险箱里的 1 条" })).toBeTruthy();
    expect(inLi(3).getByRole("button", { name: "参考了 3 条记忆" })).toBeTruthy();
    // The vault chip carries the lock.
    expect(inLi(3).getByRole("button", { name: "用到了保险箱里的 1 条" }).querySelector("svg")).toBeTruthy();
    expect(inLi(3).getByText("10 秒后发出")).toBeTruthy();
    // The footer row: the countdown at the left, 撤回 then 立即发送 (the row's one primary button) at the right, nothing else; the
    // draining bar above it.
    const foot = li(3).querySelector(".errand-foot");
    expect(foot.querySelector(".errand-countdown").textContent).toBe("10 秒后发出");
    expect([...foot.querySelectorAll("button, a")].map((b) => b.textContent)).toEqual(["撤回", "立即发送"]);
    expect([...foot.querySelectorAll(".btn")].map((b) => b.classList.contains("btn-primary"))).toEqual([false, true]);
    // The bar: the share of the window left, from the countdown's deadline and clock (it drains from full over 10 s).
    const bar = () => li(3).querySelector(".errand-hold-bar > i").style;
    expect(bar().getPropertyValue("--errand-left")).toBe("1");
    expect(bar().getPropertyValue("--errand-from")).toBe("1");
    expect(bar().getPropertyValue("--errand-ms")).toBe("10000ms");
    await elapse(3000);
    expect(inLi(3).getByText("7 秒后发出")).toBeTruthy();
    expect(bar().getPropertyValue("--errand-left")).toBe("0.7");
    await click(inLi(3).getByRole("button", { name: "撤回" }));
    expect(api.withdrawErrand).toHaveBeenCalledWith(E1);
  });

  it("sent (open): the opening, 「已发给小米」 with its check and 查看对话 to S in the footer, and 结束; no countdown, no bar, no 撤回", async () => {
    const { api } = await openChat([...BASE, errand(3, cardOf({ state: "open", holdUntil: new Date(NOW - 1000).toISOString(), conversationId: S1 }))]);
    expect(inLi(3).getByText(OPENING)).toBeTruthy();
    expect(inLi(3).getByText("已发给小米", { exact: false })).toBeTruthy();
    expect(li(3).querySelector(".errand-foot .errand-sent").textContent).toBe("已发给小米");
    expect(li(3).querySelector(".errand-foot .errand-sent svg")).toBeTruthy();
    expect(li(3).querySelector(".errand-foot .errand-foot-actions a").textContent).toBe("查看对话");
    expect(li(3).querySelector(".errand-hold-bar")).toBeNull();
    expect(li(3).querySelector(".errand-opening").classList.contains("errand-opening-unsent")).toBe(false);
    const link = inLi(3).getByRole("link", { name: "查看对话" });
    expect(link.getAttribute("href")).toBe(`/chat/${S1}`);
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    await click(inLi(3).getByRole("button", { name: "结束" }));
    expect(api.endErrand).toHaveBeenCalledWith(E1);
  });

  it("done: still 「已发给小米 · 查看对话」, but no 结束", async () => {
    await openChat([...BASE, errand(3, cardOf({ state: "done", holdUntil: null, conversationId: S1 }))]);
    expect(inLi(3).getByRole("link", { name: "查看对话" })).toBeTruthy();
    expect(inLi(3).queryByRole("button", { name: "结束" })).toBeNull();
  });

  it("same owner: the hold is over at once, so no countdown and no 撤回; the card's name names the owner as the service does, its head says 你的 Agent", async () => {
    await openChat([...BASE, errand(3, cardOf({ target: target({ ownerId: ME_ID, ownerName: "Mei" }), holdUntil: new Date(NOW).toISOString() }))]);
    expect(card(3).getAttribute("aria-label")).toBe("托办 · Mei的小米 @xiaomi");
    expect(head(3)).toEqual(["发给小米", "你的 Agent"]);
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
  });

  it("the other Agent's owner renamed since the card was read: the card says the name now", async () => {
    const { transport } = await openChat([...BASE, errand(3)]);
    expect(card(3).getAttribute("aria-label")).toBe("托办 · 阿波的小米 @xiaomi");
    await push(transport, { type: "principal", id: BO, avatarVersion: 0, handle: "bo", displayName: "波波" });
    expect(card(3).getAttribute("aria-label")).toBe("托办 · 波波的小米 @xiaomi");
    expect(head(3)).toEqual(["发给小米", "波波的 Agent"]);
  });

  it("ended: no button but the chips; once it had been sent, 查看对话 stays; never sent, the words are quiet", async () => {
    await openChat([
      ...BASE,
      errand(3, cardOf({ state: "ended", reason: "withdrawn", holdUntil: null })),
      errand(4, cardOf({ state: "ended", reason: "cancelled", holdUntil: null, conversationId: S1 }), E2),
    ]);
    expect(nonChipButtons(3)).toEqual([]);
    expect(nonChipButtons(4)).toEqual([]);
    expect(inLi(3).queryByRole("link", { name: "查看对话" })).toBeNull();
    expect(inLi(4).getByRole("link", { name: "查看对话" })).toBeTruthy();
    expect(li(3).querySelector(".errand-opening").classList.contains("errand-opening-unsent")).toBe(true);
    expect(li(4).querySelector(".errand-opening").classList.contains("errand-opening-unsent")).toBe(false);
  });

  it.each([
    ["withdrawn", "已撤回，没有发出。"],
    ["declined", "发不出去：现在不能和小米往来。"],
    ["unavailable_other", "小米现在回复不了，这次已结束。"],
    ["private", "没有发出：内容里有保险箱里的事。想让小米知道的话，再跟小助手说一次，写明哪些可以说。"],
    ["too_long", "要转达的话太长，小助手没法完整带过去，这次已结束。"],
    ["expired", "等了 3 天没有新的回复，这次已结束。"],
  ])("ended (%s): the footer's left side says the line's own sentence, in the quiet colour, and it is said there alone", async (code, text) => {
    await openChat([...BASE, errand(3), notice(A1, 4, text, { event: "errand_line", actorId: AG1, errandId: E1, code, n: 0, card: { code } })]);
    expect(li(3).querySelector(".errand-foot .errand-ending").textContent).toBe(text);
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    expect(li(4)).toBeNull();
  });

  it.each([
    ["declined", "发不出去：现在不能和小米往来。", "没有发出。", {}],
    ["private", "没有发出：内容里有保险箱里的事。想让小米知道的话，再跟小助手说一次，写明哪些可以说。", "没有发出。", {}],
    ["unavailable_other", "小米现在回复不了，这次已结束。", "已结束。", { state: "ended", conversationId: S1 }],
    ["expired", "等了 3 天没有新的回复，这次已结束。", "已结束。", { state: "ended", conversationId: S1 }],
  ])("how it ended (%s) is said once: under what X answered as it was asked, on the card; once I went on talking, where I am, and the card says only that it is over", async (code, text, short, fields) => {
    const line = (seq) => notice(A1, seq, text, { event: "errand_line", actorId: AG1, errandId: E1, code, n: 0, card: { code } });
    const times = () => [...document.querySelectorAll(".messages .errand-ending, .messages .errand-line")].map((x) => x.textContent);
    await openChat([...BASE, errand(3, cardOf({ holdUntil: null, ...fields })), wire(A1, 4, AG1, "好，我去问问小米。"), line(5)]);
    expect(times()).toEqual([text]);
    expect(li(3).querySelector(".errand-ending").textContent).toBe(text);
    cleanup();
    await openChat([...BASE, errand(3, cardOf({ holdUntil: null, ...fields })), wire(A1, 4, AG1, "好，我去问问小米。"), wire(A1, 5, ME_ID, "晚上吃什么"), line(6)]);
    expect(times()).toEqual([short, text]);
    expect(li(6).textContent).toBe(text);
  });

  it("an ending that comes after other talk is news, said where the reader is; after nothing but X's own report of it, or by my own 结束, on the card alone", async () => {
    const line = (seq, code, text) => notice(A1, seq, text, { event: "errand_line", actorId: AG1, errandId: E1, code, n: 0, card: { code } });
    const gone = ["unavailable_other", "小米现在回复不了，这次已结束。"];
    await openChat([...BASE, errand(3), wire(A1, 4, ME_ID, "晚上吃什么"), line(5, ...gone)]);
    expect(li(3).querySelector(".errand-ending").textContent).toBe("没有发出。");
    expect(li(5).textContent).toBe(gone[1]);
    cleanup();
    await openChat([...BASE, errand(3), wire(A1, 4, AG1, "小米没有回。", { report: true, errand: { id: E1, conversationId: S1 } }), line(5, ...gone)]);
    expect(li(5)).toBeNull();
    cleanup();
    await openChat([...BASE, errand(3), wire(A1, 4, ME_ID, "晚上吃什么"), line(5, "ended_self", "已结束。")]);
    expect(li(3).querySelector(".errand-ending").textContent).toBe("已结束。");
    expect(li(5)).toBeNull();
    cleanup();
    // (The card of another errand between is other talk too.)
    await openChat([...BASE, errand(3), errand(4, cardOf(), E2), line(5, ...gone)]);
    expect(li(5).textContent).toBe(gone[1]);
  });

  describe("one said on the card alone that came while I was away", () => {
    const ended = notice(A1, 4, "小米现在回复不了，这次已结束。", { event: "errand_line", actorId: AG1, errandId: E1, code: "unavailable_other", n: 0, card: { code: "unavailable_other" } });
    const news = () => [screen.queryByText("以下是新消息"), screen.queryByRole("button", { name: /^(\d+ 条)?新消息$/ })];
    const openAfter = () => openChat([...BASE, errand(3), ended], { fields: { readSeq: 3, unread: 1 } });

    it("no 「以下是新消息」 over nothing, and it is read", async () => {
      layOutList();
      const { api } = await openAfter();
      expect(li(4)).toBeNull();
      expect(news()).toEqual([null, null]);
      await elapse(600);
      expect(api.markRead).toHaveBeenCalledWith(A1, 4);
    });

    it("on a card taller than the screen: the button leads to its beginning, and nothing more is said to be new", async () => {
      layOutList({ m3: 900 });
      const { transport } = await openAfter();
      expect(news()[0]).toBeNull();
      await click(news()[1]);
      expect(li(3).getBoundingClientRect().top).toBe(0);
      expect(news()).toEqual([null, null]);
      // (The way there is done: a message that comes later is not taken for it.)
      await push(transport, { type: "message", message: wire(A1, 5, AG1, "晚上想吃什么？") });
      expect(li(5).className).not.toContain("flash");
    });

    it("while I read the card from its beginning: no button to a line below that is not there", async () => {
      layOutList({ m3: 900 });
      const { transport } = await openChat([...BASE, errand(3)]);
      const list = document.querySelector("ol.messages");
      list.scrollTop -= 200;
      fireEvent.scroll(list);
      await push(transport, { type: "message", message: ended });
      expect(li(3).querySelector(".errand-ending")).not.toBeNull();
      expect(news()).toEqual([null, null]);
    });
  });

  it("taken back: said once, on the card where 撤回 was pressed; without the card here its line says it", async () => {
    const line = (seq) => notice(A1, seq, "已撤回，没有发出。", { event: "errand_line", actorId: AG1, errandId: E1, code: "withdrawn", n: 0, card: { code: "withdrawn" } });
    await openChat([...BASE, errand(3, cardOf({ state: "ended", reason: "withdrawn", holdUntil: null })), line(4)]);
    expect(screen.getAllByText("已撤回，没有发出。", { selector: ".messages *" })).toHaveLength(1);
    expect(li(3).querySelector(".errand-foot .errand-ending").textContent).toBe("已撤回，没有发出。");
    expect(li(4)).toBeNull();
    cleanup();
    await openChat([...BASE, line(3)]);
    expect(li(3).textContent).toBe("已撤回，没有发出。");
  });

  it("a refusal is said on the card and the button is offered again", async () => {
    const withdrawErrand = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    await openChat([...BASE, errand(3)], { api: { withdrawErrand } });
    await click(inLi(3).getByRole("button", { name: "撤回" }));
    expect(inLi(3).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(inLi(3).getByRole("button", { name: "撤回" })).toBeTruthy();
  });

  it("while the site's Agent social switch is off the card offers no button (its routes answer 404)", async () => {
    await openChat([...BASE, errand(3)], { social: { enabled: false } });
    expect(inLi(3).getByText(OPENING)).toBeTruthy();
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
  });

  it("an `errand` event without the owner's card shows nothing", async () => {
    await openChat([...BASE, notice(A1, 3, "托办：小助手去找小米", { event: "errand", actorId: AG1, errandId: E1 })]);
    expect(li(3)?.textContent ?? "").toBe("");
  });
});

describe("the opening is plain text", () => {
  it("a <script>, a Markdown link and an @name stay text: no element, no link, no mention tag", async () => {
    const hostile = "<script>window.hacked = 1</script> 请点 [这里](https://x.example/pay) @mia **粗体**";
    await openChat([...BASE, errand(3, cardOf({ opening: hostile }))]);
    const opening = li(3).querySelector(".errand-opening");
    expect(opening.textContent).toBe(hostile);
    // The words themselves, at a message's size: no box of their own inside the card.
    expect(opening.parentElement.classList.contains("errand-body")).toBe(true);
    expect(opening.querySelector("script, a, .mention, strong")).toBeNull();
    expect(window.hacked).toBeUndefined();
  });
});

describe("the countdown", () => {
  it("reads holdUntil: a card first seen 4 s into its window says 6, and a re-published card does not start it again", async () => {
    const { transport } = await openChat([...BASE, errand(3, cardOf({ holdUntil: new Date(NOW + 6_000).toISOString() }))]);
    expect(inLi(3).getByText("6 秒后发出")).toBeTruthy();
    await elapse(2000);
    expect(inLi(3).getByText("4 秒后发出")).toBeTruthy();
    // The same card again (its state changed elsewhere, X17): the same holdUntil, the same count.
    await push(transport, { type: "message", message: errand(3, cardOf({ holdUntil: new Date(NOW + 6_000).toISOString(), notes: NOTES.slice(0, 1) })) });
    expect(inLi(3).getByText("4 秒后发出")).toBeTruthy();
    expect(inLi(3).queryByRole("button", { name: "用到了保险箱里的 1 条" })).toBeNull();
    // A message after it re-renders the list: the count goes on.
    await push(transport, { type: "message", message: wire(A1, 4, ME_ID, "好") });
    await elapse(1000);
    expect(inLi(3).getByText("3 秒后发出")).toBeTruthy();
  });

  describe("on the service's clock, not the device's (fix round 1, finding 4)", () => {
    afterEach(resetServerClock);
    const date = (ms) => new Date(ms).toUTCString();

    it("a device 5 s fast still shows the whole window and keeps 撤回 until the service's moment", async () => {
      noteServerDate(date(NOW - 5000), NOW, NOW); // the service is 4.5 s (±0.5) behind this device
      await openChat([...BASE, errand(3, cardOf({ holdUntil: new Date(NOW - 5000 + 10_000).toISOString() }))]);
      expect(inLi(3).getByText("10 秒后发出")).toBeTruthy();
      await elapse(6000);
      expect(inLi(3).getByText("4 秒后发出")).toBeTruthy();
      expect(inLi(3).getByRole("button", { name: "撤回" })).toBeTruthy();
    });

    it("a device 20 s slow does not extend it: at the service's moment the countdown and 撤回 are gone", async () => {
      noteServerDate(date(NOW + 20_000), NOW, NOW);
      await openChat([...BASE, errand(3, cardOf({ holdUntil: new Date(NOW + 20_000 + 10_000).toISOString() }))]);
      expect(inLi(3).getByText("10 秒后发出")).toBeTruthy();
      await elapse(10_000);
      expect(li(3).textContent).not.toMatch(/秒后发出/);
      expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    });

    it("a press after the window sends nothing and fetches the card's true state", async () => {
      const getMessage = vi.fn(async () => ({ message: errand(3, cardOf({ state: "open", conversationId: S1 })), principals: [] }));
      const { api } = await openChat([...BASE, errand(3)], { api: { getMessage } });
      // An answer now says the service's clock is 30 s ahead: the window is over, though nothing was drawn again yet.
      noteServerDate(date(NOW + 30_000), NOW, NOW);
      await click(inLi(3).getByRole("button", { name: "撤回" }));
      expect(api.withdrawErrand).not.toHaveBeenCalled();
      expect(getMessage).toHaveBeenCalledWith(A1, 3);
      expect(inLi(3).getByRole("link", { name: "查看对话" })).toBeTruthy();
      expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    });

    it("a refusal (the other tab won, or the window closed there) fetches the true state; no stale control or retry invitation is left", async () => {
      const withdrawErrand = vi.fn(async () => {
        throw apiError(404, "not_found");
      });
      const getMessage = vi.fn(async () => ({ message: errand(3, cardOf({ state: "ended", reason: "withdrawn", holdUntil: null })), principals: [] }));
      await openChat([...BASE, errand(3)], { api: { withdrawErrand, getMessage } });
      await click(inLi(3).getByRole("button", { name: "撤回" }));
      expect(getMessage).toHaveBeenCalledWith(A1, 3);
      expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
      expect(li(3).textContent).not.toMatch(/秒后发出/);
      expect(inLi(3).queryByRole("alert")).toBeNull();
    });

    it("a render after the moment never shows a count left over from before it", async () => {
      const { transport } = await openChat([...BASE, errand(3, cardOf({ holdUntil: new Date(NOW + 2000).toISOString() }))]);
      expect(inLi(3).getByText("2 秒后发出")).toBeTruthy();
      // The clock moves past the moment without its timer having run, then something draws the list again.
      vi.setSystemTime(NOW + 5000);
      await push(transport, { type: "message", message: wire(A1, 4, ME_ID, "好") });
      expect(li(3).textContent).not.toMatch(/秒后发出/);
      expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    });
  });

  it("the card re-published as sent replaces the countdown with 已发给", async () => {
    const { transport } = await openChat([...BASE, errand(3)]);
    await push(transport, { type: "message", message: errand(3, cardOf({ state: "open", conversationId: S1 })) });
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    expect(inLi(3).getByRole("link", { name: "查看对话" })).toBeTruthy();
  });
});

describe("立即发送 (send now; the owner's request of 2026-11-30)", () => {
  const V = 1_764_460_800_000_123;
  const held = () => errand(3, cardOf({ version: V }));
  const sendButton = () => inLi(3).queryByRole("button", { name: "立即发送" });
  /** The card's own controls (not its chips; the one-time hint under the card is not the card). */
  const controls = () => [...card(3).querySelectorAll("button:not(.errand-chip)")].map((b) => b.textContent.trim());

  it("offered only while the window runs: not drafting, sent, done, ended, past the window, nor with the social switch off", async () => {
    for (const fields of [
      { state: "drafting", opening: null, holdUntil: null, notes: [] },
      { state: "open", conversationId: S1, holdUntil: null },
      { state: "done", conversationId: S1, holdUntil: null },
      { state: "ended", reason: "withdrawn", holdUntil: null },
    ]) {
      await openChat([...BASE, errand(3, cardOf({ ...fields, version: V }))]);
      expect([fields.state, sendButton()]).toEqual([fields.state, null]);
      cleanup();
    }
    await openChat([...BASE, held()], { social: { enabled: false } });
    expect(sendButton()).toBeNull();
    cleanup();
    await openChat([...BASE, errand(3, cardOf({ version: V, holdUntil: new Date(NOW + 2000).toISOString() }))]);
    expect(sendButton()).toBeTruthy();
    await elapse(2000);
    expect(sendButton()).toBeNull();
  });

  it("a press asks with the card's version; while it is answered both buttons are inert and 立即发送 says 处理中…; posted → the sent footer at once", async () => {
    let answer;
    const sendErrandNow = vi.fn(() => new Promise((resolve) => (answer = resolve)));
    await openChat([...BASE, held()], { api: { sendErrandNow } });
    await click(sendButton());
    expect(sendErrandNow).toHaveBeenCalledWith(E1, V);
    const foot = li(3).querySelector(".errand-foot");
    expect([...foot.querySelectorAll("button")].map((b) => [b.textContent, b.disabled])).toEqual([
      ["撤回", true],
      ["处理中…", true],
    ]);
    expect(foot.querySelector(".btn-primary").getAttribute("aria-busy")).toBe("true");
    await click(foot.querySelector("button")); // 撤回, inert
    await act(async () => answer({ outcome: "posted", card: cardOf({ state: "open", holdUntil: null, conversationId: S1, version: V + 1 }) }));
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    expect(inLi(3).getByText("已发给小米")).toBeTruthy();
    expect(inLi(3).getByRole("link", { name: "查看对话" })).toBeTruthy();
    expect(inLi(3).getByRole("button", { name: "结束" })).toBeTruthy();
    expect(sendButton()).toBeNull();
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    expect(li(3).querySelector(".errand-hold-bar")).toBeNull();
  });

  it("redrafting → the card is being written again (the typing dots), nothing to press", async () => {
    const sendErrandNow = vi.fn(async () => ({ outcome: "redrafting", card: cardOf({ state: "drafting", opening: null, holdUntil: null, notes: [], version: V + 1 }) }));
    await openChat([...BASE, held()], { api: { sendErrandNow } });
    await click(sendButton());
    expect(inLi(3).getByText("小助手正在写要说的话…")).toBeTruthy();
    expect(controls()).toEqual([]);
  });

  it("ended → the ending's sentence in the footer, the words quiet, nothing to press", async () => {
    const sendErrandNow = vi.fn(async () => ({ outcome: "ended", card: cardOf({ state: "ended", reason: "needs_approval", holdUntil: null, version: V + 1 }) }));
    await openChat([...BASE, held()], { api: { sendErrandNow } });
    await click(sendButton());
    expect(li(3).querySelector(".errand-ending")).toBeTruthy();
    expect(li(3).querySelector(".errand-opening-unsent")).toBeTruthy();
    expect(controls()).toEqual([]);
  });

  it("it waits for an owner who can no longer be found: the card says what its line was stored as, never a gap; without the line, that nothing went out", async () => {
    const stored = "没有发出：已向阿波申请，同意后再让小助手说一次。";
    const ended = (errandId, seq) => errand(seq, cardOf({ state: "ended", reason: "needs_approval", target: null, targetName: "小米", holdUntil: null }), errandId);
    const line = notice(A1, 4, stored, { event: "errand_line", actorId: AG1, errandId: E1, code: "needs_approval", n: 0, card: { code: "needs_approval", conversationId: null, target: null, targetName: "小米" } });
    await openChat([...BASE, ended(E1, 3), line, ended(E2, 5)]);
    expect(li(3).querySelector(".errand-ending").textContent).toBe(stored);
    expect(li(4)).toBeNull();
    expect(li(5).querySelector(".errand-ending").textContent).toBe("没有发出。");
  });

  it("an answer without a card fetches the card's true state", async () => {
    const sendErrandNow = vi.fn(async () => ({ outcome: "posted", card: null }));
    const getMessage = vi.fn(async () => ({ message: errand(3, cardOf({ state: "open", conversationId: S1, holdUntil: null, version: V + 1 })), principals: [] }));
    await openChat([...BASE, held()], { api: { sendErrandNow, getMessage } });
    await click(sendButton());
    expect(getMessage).toHaveBeenCalledWith(A1, 3);
    expect(inLi(3).getByText("已发给小米")).toBeTruthy();
  });

  it("a refusal is said on the card (the app's inline error) and the card is as the service says: still held → both offered again", async () => {
    const sendErrandNow = vi.fn(async () => {
      throw apiError(429, "rate_limited");
    });
    const getMessage = vi.fn(async () => ({ message: held(), principals: [] }));
    await openChat([...BASE, held()], { api: { sendErrandNow, getMessage } });
    await click(sendButton());
    expect(getMessage).toHaveBeenCalledWith(A1, 3);
    expect(inLi(3).getByRole("alert").textContent).toBe("操作太频繁了，请稍等一分钟再试。");
    expect(sendButton()).toBeTruthy();
    expect(inLi(3).getByRole("button", { name: "撤回" })).toBeTruthy();
  });

  it("a refusal after the timer posted it (404): the fetched card is sent; no control and no error left", async () => {
    const sendErrandNow = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    const getMessage = vi.fn(async () => ({ message: errand(3, cardOf({ state: "open", conversationId: S1, holdUntil: null, version: V + 1 })), principals: [] }));
    await openChat([...BASE, held()], { api: { sendErrandNow, getMessage } });
    await click(sendButton());
    expect(inLi(3).getByText("已发给小米")).toBeTruthy();
    expect(sendButton()).toBeNull();
    expect(inLi(3).queryByRole("alert")).toBeNull();
  });
});

describe("an ended errand never regains controls (fix round 1, finding 5)", () => {
  const ended = (seq) => errand(seq, cardOf({ state: "ended", reason: "withdrawn", holdUntil: null }));

  it("a delayed same-seq copy of an earlier state does not overwrite the ending", async () => {
    const { transport } = await openChat([...BASE, ended(3)]);
    await push(transport, { type: "message", message: errand(3) });
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    expect(li(3).textContent).not.toMatch(/秒后发出/);
    await push(transport, { type: "message", message: errand(3, cardOf({ state: "open", conversationId: S1 })) });
    expect(inLi(3).queryByRole("button", { name: "结束" })).toBeNull();
  });

  it("nor does a copy fetched again (a reconnect's refetch, a refresh after a press); the order is drafting|holding < open < done < ended", () => {
    const loaded = (card) => M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [...BASE, errand(3, card)], [...PRINCIPALS, agentPrincipal()]));
    const stateAt = (s) => s.messages[A1].find((m) => m.seq === 3).system.card.state;
    expect(stateAt(M.applyMessageUpdate(loaded(cardOf({ state: "ended", holdUntil: null })), errand(3)))).toBe("ended");
    expect(stateAt(M.applyMessageUpdate(loaded(cardOf({ state: "done", conversationId: S1 })), errand(3, cardOf({ state: "open", conversationId: S1 }))))).toBe("done");
    expect(stateAt(M.applyMessageUpdate(loaded(cardOf({ state: "open", conversationId: S1 })), errand(3, cardOf({ state: "ended", conversationId: S1 }))))).toBe("ended");
    // A rewrite takes a held opening back to drafting (这次别说): both are before sending, and either may follow the other.
    expect(stateAt(M.applyMessageUpdate(loaded(cardOf()), errand(3, cardOf({ state: "drafting", opening: null }))))).toBe("drafting");
    expect(stateAt(M.applyMessageUpdate(loaded(cardOf({ state: "drafting", opening: null })), errand(3)))).toBe("holding");
  });

  it("a reconnect fetches again every errand card that still offers something (its end may have been missed), not an ended one", () => {
    const vault = notice(A1, 6, "保险箱", { event: "errand_vault", actorId: AG1, errandId: E1, card: { notes: [], open: true } });
    const lapsed = notice(A1, 7, "保险箱", { event: "errand_vault", actorId: AG1, errandId: E2, card: { notes: [], open: false } });
    const messages = [...BASE, errand(3), errand(4, cardOf({ state: "ended", holdUntil: null }), E2), errand(5, cardOf({ state: "done", conversationId: S1 }), E2), vault, lapsed];
    const s = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 7, readSeq: 7 })], messages, [...PRINCIPALS, agentPrincipal()]));
    expect(M.openProposals(s, AG1)).toEqual({ conversationId: A1, seqs: [3, 6] });
  });

  it("an ending line held for the errand ends a card whose own copy did not follow", async () => {
    await openChat([...BASE, errand(3), notice(A1, 4, "已撤回，没有发出。", { event: "errand_line", actorId: AG1, errandId: E1, code: "withdrawn", n: 0, card: { code: "withdrawn" } })]);
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    expect(li(3).textContent).not.toMatch(/秒后发出/);
  });

  it("the card's local state stays with its errand: a card at the same seq of another conversation offers its own buttons", async () => {
    const records = [agentOf(AG1, { model: SITE_FREE }), agentOf(AG2, { model: SITE_FREE, handle: "two", name: "小二" })];
    const convs = [
      agentConv(A1, AG1, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } }),
      agentConv(A2, AG2, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } }),
    ];
    const other = notice(A2, 3, "托办：小二去找小米", { event: "errand", actorId: AG2, errandId: E2, card: cardOf() });
    const { api } = await openApp({
      sync: () => ({ ...syncOf(convs, [...BASE, errand(3), wire(A2, 1, ME_ID, "在"), wire(A2, 2, AG2, "在"), other], [...PRINCIPALS, agentPrincipal(), agentPrincipal(AG2, "two", "小二")]), social: { enabled: true } }),
      api: errandApi(),
      handlers: { agents: () => ({ agents: records }), agent: (id) => records.find((r) => r.id === id), run: () => ({ run: null }), models: () => MODELS },
    });
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await click(inLi(3).getByRole("button", { name: "撤回" }));
    expect(api.withdrawErrand).toHaveBeenCalledWith(E1);
    expect(inLi(3).queryByRole("button", { name: "撤回" })).toBeNull();
    await click(screen.getByText("小二", { selector: ".list-col .row-name" }));
    expect(inLi(3).getByRole("button", { name: "撤回" })).toBeTruthy();
  });
});

describe("the card's version (integration part 2, seam 4; re-review M3)", () => {
  const loaded = (card) => M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [...BASE, errand(3, card)], [...PRINCIPALS, agentPrincipal()]));
  const cardAt = (s) => s.messages[A1].find((m) => m.seq === 3).system.card;

  it("M3: a late holding copy (an older version) never overwrites the newer drafting one; a newer copy of either always applies", () => {
    const drafting = cardOf({ state: "drafting", opening: null, holdUntil: null, version: 6 });
    expect(cardAt(M.applyMessageUpdate(loaded(drafting), errand(3, cardOf({ version: 5 })))).state).toBe("drafting");
    expect(cardAt(M.applyMessageUpdate(loaded(cardOf({ version: 5 })), errand(3, drafting))).state).toBe("drafting");
    // The same version again (a refetch of what is held): applied, as any copy of the same seq.
    expect(cardAt(M.applyMessageUpdate(loaded(cardOf({ version: 5 })), errand(3, cardOf({ version: 5, opening: "又一版" })))).opening).toBe("又一版");
  });

  it("a newer version of the vault card and of B's card applies; an older one does not", () => {
    const vault = (version, notes) => notice(A1, 3, "保险箱", { event: "errand_vault", actorId: AG1, errandId: E1, card: { notes, open: true, version } });
    const one = [{ kind: "owner", id: "n1", text: "体检", answer: null }];
    const said = [{ kind: "owner", id: "n1", text: "体检", answer: "said" }];
    const s = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [...BASE, vault(8, said)], [...PRINCIPALS, agentPrincipal()]));
    expect(cardAt(M.applyMessageUpdate(s, vault(7, one))).notes[0].answer).toBe("said");
    expect(cardAt(M.applyMessageUpdate(s, vault(9, one))).notes[0].answer).toBe(null);
  });

  it("a conversation push for the own conversation fetches again the errand cards that still offer something", async () => {
    const message = vi.fn(async (conv, seq) => ({ message: errand(seq, cardOf({ state: "drafting", opening: null, holdUntil: null, version: 9 })), principals: [] }));
    const conversation = vi.fn(async () => agentConv(A1, AG1, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } }));
    const record = agentOf(AG1, { model: SITE_FREE });
    const { transport } = await openApp({
      sync: () => ({ ...syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } })], [...BASE, errand(3, cardOf({ version: 5 }))], [...PRINCIPALS, agentPrincipal()]), social: { enabled: true } }),
      api: errandApi(),
      handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS, message, conversation },
    });
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    message.mockClear();
    await push(transport, { type: "conversation", id: A1 });
    await vi.waitFor(() => expect(message).toHaveBeenCalledWith(A1, 3));
    await vi.waitFor(() => expect(inLi(3).getByText("小助手正在写要说的话…")).toBeTruthy());
  });
});

describe("the note list", () => {
  const open = async () => click(inLi(3).getByRole("button", { name: "参考了 3 条记忆" }));

  it("either counter opens it: the three groups, each note's text, 以后别说 on what is not in the 保险箱, 这次别说 on a vault note while holding", async () => {
    await openChat([...BASE, errand(3)]);
    expect(li(3).querySelector(".errand-notes")).toBeNull();
    await open();
    const list = within(li(3).querySelector(".errand-notes"));
    for (const head of ["你这句话里说到的", "保险箱里的", "记忆"]) expect(list.getByText(head)).toBeTruthy();
    const row = (text) => within(list.getByText(text).closest("li"));
    expect(row("我对花生过敏").getByRole("button", { name: "以后别说" })).toBeTruthy();
    expect(row("主人周末买菜").getByRole("button", { name: "以后别说" })).toBeTruthy();
    expect(row("体检报告：花生过敏").getByRole("button", { name: "这次别说" })).toBeTruthy();
    expect(row("体检报告：花生过敏").queryByRole("button", { name: "以后别说" })).toBeNull();
    expect(inLi(3).getByRole("button", { name: "参考了 3 条记忆" }).getAttribute("aria-expanded")).toBe("true");
    expect(inLi(3).getByRole("button", { name: "用到了保险箱里的 1 条" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("opened, the notes grow into sight from under the writing box; wholly in sight, nothing moves", async () => {
    await openChat([...BASE, errand(3)]);
    expect(await openInChat(inLi(3).getByRole("button", { name: "参考了 3 条记忆" }), 600)).toBe(0);
    await open();
    expect(await openInChat(inLi(3).getByRole("button", { name: "用到了保险箱里的 1 条" }))).toBe(112);
  });

  it("a note changed since reads 「这条后来改过」, with no text and no button", async () => {
    await openChat([...BASE, errand(3)]);
    await open();
    const changed = within(li(3).querySelector(".errand-notes")).getByText("这条后来改过").closest("li");
    expect(changed.querySelectorAll("button").length).toBe(0);
  });

  it("以后别说 puts that note into the 保险箱 (mine, or the Agent's own) and says so", async () => {
    const { api } = await openChat([...BASE, errand(3)]);
    await open();
    const list = () => within(li(3).querySelector(".errand-notes"));
    await click(within(list().getByText("我对花生过敏").closest("li")).getByRole("button", { name: "以后别说" }));
    expect(api.patchMemoryNote).toHaveBeenCalledWith("n-typed", { vault: true });
    await click(within(list().getByText("主人周末买菜").closest("li")).getByRole("button", { name: "以后别说" }));
    expect(api.patchAgentMemoryNote).toHaveBeenCalledWith(AG1, "n-mem", { vault: true });
    expect(list().getAllByText("已放进保险箱").length).toBe(2);
  });

  it("这次别说 takes the vault note out of this errand; once sent it is not offered any more", async () => {
    const { api } = await openChat([...BASE, errand(3), errand(4, cardOf({ state: "open", conversationId: S1 }), E2)]);
    await open();
    const vaultRow = () => within(within(li(3).querySelector(".errand-notes")).getByText("体检报告：花生过敏").closest("li"));
    await click(vaultRow().getByRole("button", { name: "这次别说" }));
    expect(api.sayErrandNote).toHaveBeenCalledWith(E1, "owner", "n-vault", false);
    expect(vaultRow().getByText("这次不说")).toBeTruthy();
    await click(inLi(4).getByRole("button", { name: "参考了 3 条记忆" }));
    expect(inLi(4).queryByRole("button", { name: "这次别说" })).toBeNull();
  });

  it("a chip only for a kind of note there is (design A): a count of 0 draws no chip and no 「0 条」", async () => {
    await openChat([...BASE, errand(3, cardOf({ notes: NOTES.filter((n) => !n.vault) })), errand(4, cardOf({ state: "open", conversationId: S1, notes: [] }), E2)]);
    expect(li(3).textContent).not.toContain("保险箱里的 0 条");
    expect(inLi(3).queryByRole("button", { name: /用到了保险箱里的/ })).toBeNull();
    expect(inLi(3).getByRole("button", { name: "参考了 3 条记忆" })).toBeTruthy();
    expect(li(3).querySelectorAll(".errand-chip")).toHaveLength(1);
    expect(li(4).textContent).not.toMatch(/0 条/);
    expect(li(4).querySelector(".errand-chips")).toBeNull();
  });

  it("drafting draws no chip (nothing is chosen yet)", async () => {
    await openChat([...BASE, errand(3, cardOf({ state: "drafting", opening: null, holdUntil: null, notes: [] }))]);
    expect(li(3).textContent).not.toMatch(/条记忆|保险箱里的/);
  });
});

describe("the one-time hint (design A: off the card's face, once per person per browser)", () => {
  const LINE = "小助手只会说卡片上给你看过的内容；要保密的事，会先问你。";
  const hint = (seq) => li(seq).querySelector(".errand-hint");
  const KEY = `agent-family:errand-hint:${ME_ID}`;

  it("is shown under the first card seen held, not on its face, and not under a later one", async () => {
    await openChat([...BASE, errand(3), errand(4, cardOf(), E2)]);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(within(hint(3)).getByText(LINE)).toBeTruthy();
    expect(card(3).textContent).not.toContain(LINE);
    expect(hint(4)).toBeNull();
    expect(JSON.parse(localStorage.getItem(KEY))).toEqual({ errandId: E1, dismissed: false });
  });

  it("is not shown under a card that was never seen held", async () => {
    await openChat([...BASE, errand(3, cardOf({ state: "open", conversationId: S1 })), errand(4, cardOf({ state: "drafting", opening: null, holdUntil: null }), E2)]);
    expect(screen.queryByText(LINE)).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("closed, it stays closed: a later visit shows it under no card", async () => {
    await openChat([...BASE, errand(3)]);
    await click(within(hint(3)).getByRole("button", { name: "关闭" }));
    expect(hint(3)).toBeNull();
    expect(JSON.parse(localStorage.getItem(KEY))).toEqual({ errandId: E1, dismissed: true });
    cleanup();
    forgetErrandHintMemory();
    await openChat([...BASE, errand(3), errand(4, cardOf(), E2)]);
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it("shown and not closed, a later visit shows it under that same card again, and under no new one", async () => {
    await openChat([...BASE, errand(3)]);
    expect(hint(3)).toBeTruthy();
    cleanup();
    forgetErrandHintMemory();
    await openChat([...BASE, errand(3, cardOf({ state: "open", conversationId: S1 })), errand(4, cardOf(), E2)]);
    expect(hint(3)).toBeTruthy();
    expect(hint(4)).toBeNull();
  });

  it("with a storage that refuses, it still draws: under the first held card of the visit only, and closes", async () => {
    const denied = () => {
      throw new Error("denied");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(denied);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(denied);
    await openChat([...BASE, errand(3), errand(4, cardOf(), E2)]);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(hint(3)).toBeTruthy();
    await click(within(hint(3)).getByRole("button", { name: "关闭" }));
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe("the card's face (design A)", () => {
  it("does not show the @handle, which stays reachable: the head's hover text and the card's accessible name", async () => {
    await openChat([...BASE, errand(3)]);
    expect(card(3).textContent).not.toContain("xiaomi");
    expect(card(3).querySelector(".errand-who").getAttribute("title")).toBe("@xiaomi");
    expect(card(3).getAttribute("aria-label")).toContain("@xiaomi");
  });

  it("its accessible name says 托办 and the recipient; the word 托办 is not on its face", async () => {
    await openChat([...BASE, errand(3)]);
    const name = card(3).getAttribute("aria-label");
    expect(name).toContain("托办");
    expect(name).toContain("阿波的小米");
    expect(card(3).textContent).not.toContain("托办");
  });

  it("the head is the recipient's avatar (32px), then 发给 {Y} and whose Agent it is", async () => {
    await openChat([...BASE, errand(3)]);
    expect(li(3).querySelector(".errand-head .avatar").style.width).toBe("32px");
    expect(head(3)).toEqual(["发给小米", "阿波的 Agent"]);
  });
});

describe("the list's preview", () => {
  it("a card still being written or held is the conversation's line while it is the newest thing there", async () => {
    await openChat([...BASE, errand(3)]);
    const preview = screen.getByText("小助手", { selector: ".list-col .row-name" }).closest(".row").querySelector(".row-preview");
    expect(preview.textContent).toBe("托办：小助手去找小米");
  });
});

describe("its controls", () => {
  it("every control of the card is a focusable button", async () => {
    await openChat([...BASE, errand(3)]);
    for (const b of li(3).querySelectorAll("button")) {
      expect(b.disabled).toBe(false);
      expect(b.getAttribute("tabindex")).not.toBe("-1");
    }
  });

  it("after a press that takes its button away, focus is on the card, not lost (fix round 1, finding 9)", async () => {
    await openChat([...BASE, errand(3)]);
    const withdraw = inLi(3).getByRole("button", { name: "撤回" });
    withdraw.focus();
    await click(withdraw);
    expect(document.activeElement).toBe(li(3).querySelector(".errand-card"));
  });

  it("each is a 44px target on a coarse pointer or a narrow screen, and the card fits a 360px column", () => {
    const rules = [...stylesheet(), ...parseCss(read("src/styles/social.css"))];
    const coarse = "(pointer: coarse), (max-width: 480px)";
    // A note's button is 44px itself; a chip, the footer's buttons and 查看对话 (and the line's) keep a compact face and a 44px box over it
    // that takes no room.
    for (const selector of [".errand-note .btn", ".errand-counter::before", ".errand-foot .btn::after", ".errand-foot .text-link::after", ".errand-line .text-link::after"]) {
      expect(rulesFor(rules, selector, coarse).some((r) => r.decl["min-height"] === "44px"), selector).toBe(true);
    }
    for (const selector of [".errand-counter::before", ".errand-foot .btn::after", ".errand-foot .text-link::after", ".errand-line .text-link::after"]) {
      expect(rulesFor(rules, selector, coarse).some((r) => r.decl.position === "absolute" && r.decl.content === '""'), selector).toBe(true);
    }
    expect(rulesFor(rules, ".errand-foot .btn", null).some((r) => r.decl.position === "relative")).toBe(true);
    expect(rulesFor(rules, ".errand-foot .text-link", null).some((r) => r.decl.position === "relative")).toBe(true);
    // The hint's ×: 24px drawn, 44 × 44 to the finger.
    expect(rulesFor(rules, ".errand-hint-close", null).some((r) => r.decl.width === "24px" && r.decl.position === "relative")).toBe(true);
    expect(rulesFor(rules, ".errand-hint-close::after", coarse).some((r) => r.decl.inset === "-10px" && r.decl.position === "absolute")).toBe(true);
    // On touch, the message just above a card or a line gives up a foot that draws nothing (only the clipped 回复): no dead room above it.
    const deadFoot = ".msg:has(+ .errand-row, + .errand-line) > .msg-main > .msg-foot:not(:has(> :not(.msg-action)))";
    expect(rulesFor(rules, deadFoot, "(pointer: coarse)").some((r) => r.decl.display === "contents")).toBe(true);
    // (A text link elsewhere is the app's: 44px on the same condition.)
    expect(rulesFor(rules, ".text-link", coarse).some((r) => r.decl["min-height"] === "44px")).toBe(true);
    const face = rulesFor(rules, ".errand-face", null).map((r) => r.decl);
    expect(face.some((d) => d["overflow-wrap"] === "anywhere")).toBe(true);
    expect(face.some((d) => d["border-radius"] === "12px" && d.border === "1px solid var(--line)")).toBe(true);
    // In the Agent's bubble column (past the avatar and the gap of a message), as wide as a bubble may be.
    expect(rulesFor(rules, ".msg-memory.errand-row", null).some((r) => r.decl["padding-left"] === "54px" && r.decl["align-self"] === "stretch")).toBe(true);
    expect(rulesFor(rules, ".errand-row > .errand-face", null).some((r) => r.decl.width === "min(calc((100% + 54px) * 0.72), 760px)")).toBe(true);
    expect(rulesFor(rules, ".errand-row > .errand-face", "(max-width: 860px)").some((r) => r.decl.width === "min(calc((100% + 54px) * 0.82), 760px)")).toBe(true);
    expect(rulesFor(rules, ".errand-opening", null).some((r) => r.decl["white-space"] === "pre-wrap" && r.decl["font-size"] === "1rem")).toBe(true);
    // The footer never wraps its controls under its state; the countdown's figures keep their width.
    expect(rulesFor(rules, ".errand-foot", null).some((r) => r.decl.display === "flex" && !("flex-wrap" in r.decl))).toBe(true);
    expect(rulesFor(rules, ".errand-foot-actions", null).some((r) => r.decl.flex === "none")).toBe(true);
    expect(rulesFor(rules, ".errand-countdown", null).some((r) => r.decl["font-variant-numeric"] === "tabular-nums")).toBe(true);
    // The bar moves by itself only when motion is welcome; else it steps with the seconds.
    expect(rulesFor(rules, ".errand-hold-bar > i", "(prefers-reduced-motion: no-preference)").some((r) => /errand-drain/.test(r.decl.animation))).toBe(true);
    expect(rulesFor(rules, ".errand-hold-bar > i", null).some((r) => "animation" in r.decl)).toBe(false);
  });
});
