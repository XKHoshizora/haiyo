// @vitest-environment jsdom
// The conversation with one of my Agents, over the real data layer with the fake transport and fake routes: the
// streaming bubble and its thinking, 停止生成, the run's status line, pause and delete, a new topic, proposal cards,
// the image hint, scrolling, mentions, read receipts and the details panel.
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import {
  A1,
  AG1,
  ANN,
  D1,
  ME_ID,
  MODELS,
  P1,
  PRINCIPALS,
  SITE_MODELS,
  agentConv,
  agentOf,
  agentPrincipal,
  apiError,
  deferred,
  direct,
  fakeFile,
  notice,
  providerOf,
  runOf,
  syncOf,
  usageOf,
  wire,
} from "./fixtures.js";
import { click, dialog, elapse, flush, installBrowser, mainText, openApp, openInChat, push, toastText } from "./harness.jsx";
import { ONE_COLUMN_MAX } from "../src/ui/breakpoints.js";
import { checkedRow, confirmLevel, levelPill, levelSlider, pickerEmpty, pickerList, pickerPanel, pickerRow, pickerRows, pickerTabs, rowName, showTab, slideTo, sliderLevel } from "./model-select-helpers.js";
import { InProcessWorker, useWorkers } from "./markdown-worker.js";
import { forgetRevealed, thinkingLine, thoughtFor, useThinkingSeconds } from "../src/pages/AgentChatBits.jsx";
import { REPLY_POINTS_KEY, setShowReplyPoints } from "../src/data/prefs.js";
import { dateTimeText } from "../src/data/errorTexts.js";
import { REVEAL_FINISH_MS, REVEAL_MAX_LAG_MS, setRevealFrames } from "../src/ui/reveal.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  // (How much of a reply its bubble had shown is kept by run id for the page's life; a run id is never used twice
  // there, but these tests use R1 and R2 again and again.)
  forgetRevealed(R1);
  forgetRevealed(R2);
});

const R1 = "00000000-0000-4000-8000-0000000000e5";
const R2 = "00000000-0000-4000-8000-0000000000e6";
const STRAY = "00000000-0000-4000-8000-0000000000e9";
const PID = "00000000-0000-4000-8000-0000000000f7";
const SITE_FREE = { source: "site", id: "free-1" }; // no vision
const SITE_PAID = { source: "site", id: "paid-1" }; // vision
const PROVIDER_MODEL = { source: "provider", providerId: P1, model: "gpt-x" }; // no vision

const PAUSE_TEXT = "已暂停全部会话，这期间的消息不会补回复。";
const DELETED_TEXT = "这个 Agent 已删除，聊天记录仍可查看。";
const IMAGE_HINT = "当前模型看不到图片，只会知道文件名";

/** The greeting (seq 1) and my message (seq 2). */
const BASE = [wire(A1, 1, AG1, "你好，我是小助手"), wire(A1, 2, ME_ID, "在吗")];

/**
 * The app with my Agent 小助手 and its conversation open. `agent`: fields of its record; `conv`: of its conversation;
 * `run`: what `GET .../run` answers; `api`: route fakes; `handlers`: the sync engine's other answers.
 */
async function openAgentChat({ agent = {}, conv = {}, messages = BASE, run = null, api = {}, handlers = {}, providers = [], extra = [] } = {}) {
  const record = agentOf(AG1, { model: SITE_FREE, ...agent });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, {
    lastSeq,
    readSeq: lastSeq,
    agent: { paused: record.paused, deleted: record.deleted },
    canSend: record.deleted ? { ok: false, reason: "agent_deleted" } : { ok: true },
    ...conv,
  });
  const sync = () => syncOf([conversation, ...extra], messages, [...PRINCIPALS, agentPrincipal()]);
  // (The model picker reads the site's models through the api each time it opens: what the connection's own read answers.)
  const models = handlers.models ?? (() => MODELS);
  const app = await openApp({
    sync,
    api: {
      getModels: vi.fn(async () => models()),
      stopRun: vi.fn(async () => ({ ok: true })),
      retryRun: vi.fn(async () => ({ run: runOf(R2, "queued") })),
      dismissRun: vi.fn(async () => ({ ok: true })),
      resetTopic: vi.fn(async () => ({ message: notice(A1, lastSeq + 1, "Mei开始了新话题，之前的对话不再发给小助手", { event: "topic_reset", actorId: ME_ID }) })),
      confirmProposal: vi.fn(async () => agentOf(AG1, { model: SITE_FREE, persona: "新人格", personaVersion: 2 })),
      discardProposal: vi.fn(async () => ({ ok: true })),
      listProviders: vi.fn(async () => ({ providers })),
      uploadAttachment: vi.fn(() => new Promise(() => {})),
      ...api,
    },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run }), ...handlers, models },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

const timeline = () => document.querySelector("ol.messages");
const bubbleLi = () => timeline().querySelector("li.streaming");
const bubbleText = () => bubbleLi()?.querySelector(".bubble").textContent ?? null;
const statusLines = () => [...timeline().querySelectorAll("li.run-status")];
const statusLine = () => statusLines()[0] ?? null;
const storedLi = (seq) => timeline().querySelector(`li[data-msg="m${seq}"]`);
const runPush = (transport, run) => push(transport, { type: "run", conversationId: A1, run });
const deltaPush = (transport, fields) => push(transport, { type: "delta", conversationId: A1, runId: R1, ...fields });
const messagePush = (transport, message) => push(transport, { type: "message", message });
const input = () => screen.getByLabelText("消息内容");
/**
 * Lets the bubble reveal everything received: its frames run on the fake clock here (tests/setup.js), and no character
 * is shown later than REVEAL_MAX_LAG_MS after it came.
 */
const revealed = () => elapse(REVEAL_MAX_LAG_MS + 100);
const thinkingSummary = () => bubbleLi().querySelector("details > summary")?.textContent ?? null;

describe("the owner's notice when others' use of my Agents reached my number today", () => {
  it("is a line in my Agent's own conversation with the number, and the entry to see and change it", async () => {
    const resetsAt = "2026-11-17T00:00:00.000Z";
    const reached = notice(A1, 3, "服务端句子", { event: "others_limit_reached", actorId: AG1, agentId: AG1, points: "300", resetsAt });
    await openAgentChat({ messages: [...BASE, reached] });
    const line = storedLi(3);
    // (When it works again: the instant the notice carries, in this browser's clock — task TZ.)
    expect(line.textContent).toContain(`别人已用完你定的每天 300 点，先不回复别人，${dateTimeText(resetsAt)} 恢复；已经在回复的会照常回完。`);
    await click(within(line).getByRole("link", { name: "查看和修改" }));
    expect(window.location.pathname).toBe("/settings/others");
  });
});

describe("the owner's place in the earlier conversation", () => {
  it("shows the working line right above the reply being written, takes it away when tidying ends, and keeps the settled line at its place", async () => {
    const { transport } = await openAgentChat();
    const activity = (activity, gistAt) => push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity, gistAt });
    const working = () => timeline().querySelector(".gist-divider[role=status]");
    const settled = () => [...timeline().querySelectorAll(".gist-divider:not(.gist-leaving):not([role=status])")];
    await activity("gist", 1);
    // (Owner, 2026-12-14: where the person is looking — above the reply being written — never up in the history.)
    expect(working().nextElementSibling.matches(".msg.streaming")).toBe(true);
    expect(working().textContent).toContain("正在整理前面的对话");
    expect(timeline().textContent).toContain("正在整理前面的对话…");
    expect(settled()).toHaveLength(0);
    await activity(null, 1);
    expect(working()).toBeNull();
    expect(settled()).toHaveLength(1);
    expect(settled()[0].textContent).toContain("已经整理好啦");
    expect(settled()[0].previousElementSibling.textContent.includes(BASE[0].text)).toBe(true);
    // The next reply tidies again: the settled line stays where it was while the working one is above the reply.
    await activity("gist", 2);
    expect(working().nextElementSibling.matches(".msg.streaming")).toBe(true);
    expect(settled()).toHaveLength(1);
    await activity(null, 2);
    expect(working()).toBeNull();
    expect(settled()).toHaveLength(1);
    // (The working line's ink is still fading in its own gap for a moment: step over it.)
    let before = settled()[0].previousElementSibling;
    while (before?.matches(".gist-leaving")) before = before.previousElementSibling;
    expect(before.textContent.includes(BASE[1].text)).toBe(true);
    await messagePush(transport, wire(A1, 3, AG1, "三", { remembered: true }));
    expect(timeline().textContent).toContain("整理了前面的对话");
  });

  it("never falls between a question and its answer: the place names the owner's message, the line comes after the reply to it", async () => {
    const messages = [...BASE, wire(A1, 3, AG1, "在的"), wire(A1, 4, ME_ID, "第二问"), wire(A1, 5, AG1, "第二答")];
    await openAgentChat({ messages, conv: { gistAt: 2 } });
    const line = timeline().querySelector(".gist-divider:not(.gist-leaving)");
    expect(line.previousElementSibling.textContent).toContain("在的");
    expect(line.nextElementSibling.textContent).toContain("第二问");
  });

  it("removes a provisional place on failure and restores the saved one on a later visit", async () => {
    const { transport } = await openAgentChat({ conv: { gistAt: 1 } });
    const line = () => timeline().querySelector(".gist-divider:not(.gist-leaving)");
    expect(line().textContent).toContain("已经整理好啦");
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity: "gist", gistAt: 2 });
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity: null, gistAt: null });
    expect(line().previousElementSibling.textContent.includes(BASE[0].text)).toBe(true);
    expect(line().textContent).toContain("已经整理好啦");
    await messagePush(transport, wire(A1, 3, ME_ID, "", { kind: "system", system: { event: "topic_reset", actorId: ME_ID } }));
    expect(line()).toBeNull();
  });
});

describe("the header and the list row", () => {
  it("carry the prototype's Agent tag; the header says it is my Agent's dedicated chat, nothing about friends", async () => {
    await openAgentChat();
    const row = screen.getByText("小助手", { selector: ".list-col .row-name" }).closest("button");
    expect(within(row).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    const head = document.querySelector(".chat-head");
    expect(within(head).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    expect(head.querySelector(".chat-title p").textContent).toBe("你的 Agent · 专属会话 · 小模型");
    expect(mainText()).not.toMatch(/好友|真人私聊/);
    expect(input().disabled).toBe(false);
  });

  it("in my own conversation with my own Agent, a chat between two, its replies carry no name, tag, owner or time over them (version B, as WeChat)", async () => {
    await openAgentChat();
    const reply = document.querySelector("li.msg.theirs");
    expect(reply.querySelector(".msg-meta")).toBeNull();
    expect(reply.querySelector("time")).toBeNull();
    expect(reply.textContent).not.toContain("主人");
    // A screen reader still hears whose it is and when.
    expect(reply.querySelector(".sr-only").textContent).toMatch(/^小助手，\d{4}年\d{1,2}月\d{1,2}日 星期. \d\d:\d\d$/);
  });

  it("on a phone the header's second line is the model alone: 你的 Agent · 专属会话 and its dot give way, rather than both being cut short", async () => {
    // (At 360px the line read 「你的 Age… · 演…」: the subtitle and the model each cut to a fragment.)
    await openAgentChat();
    const line = document.querySelector(".chat-head .chat-title p");
    const [sub, dot] = line.children;
    expect(sub.className).toBe("chat-sub");
    expect(dot.className).toBe("head-dot");
    expect(dot.getAttribute("aria-hidden")).toBe("true");
    expect(dot.textContent).toBe(" · ");
    const css = readFileSync(resolve(import.meta.dirname, "../src/styles.css"), "utf8");
    const phone = css.slice(css.indexOf("@media (max-width: 640px) {"));
    const gives = /\.chat-title p:has\(> \.model-select, > \.head-model\) > :is\(\.chat-sub, \.head-dot\) \{ display: none; \}/;
    expect(phone).toMatch(gives);
    // As beside the list where the window is hardly wider than the two: 开始新话题 stands in the header there as well.
    const narrow = css.slice(css.indexOf(`@media (min-width: ${ONE_COLUMN_MAX + 1}px) and (max-width: 980px) {`));
    expect(narrow.slice(0, narrow.indexOf("\n}\n"))).toMatch(gives);
  });

  it("the header names the Agent's model now, with its brand mark; the model opens the model picker right there; no model reads 未选模型", async () => {
    const subtitle = () => document.querySelector(".chat-head .chat-title p");
    await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()] });
    expect(subtitle().textContent).toBe("你的 Agent · 专属会话 · gpt-x");
    const model = within(subtitle()).getByRole("button", { name: "模型：gpt-x，点击更改" });
    expect(model.getAttribute("aria-haspopup")).toBe("dialog");
    // (The owner's selector's button says the name alone: no brand mark.)
    expect(model.textContent).toBe("gpt-x");
    await click(model);
    expect(pickerList()).toBeTruthy();
    expect(document.activeElement).toBe(pickerList());
    // Still the conversation: no form opened.
    expect(screen.queryByLabelText("人设")).toBeNull();
    expect(model.getAttribute("aria-label")).toBe("模型：gpt-x，点击更改");
    cleanup();

    await openAgentChat({ agent: { model: SITE_PAID } });
    expect(subtitle().textContent).toBe("你的 Agent · 专属会话 · 大模型");
    expect(within(subtitle()).getByRole("button", { name: "模型：大模型，点击更改" }).textContent).toBe("大模型");
    cleanup();

    await openAgentChat({ agent: { model: null } });
    expect(subtitle().textContent).toBe("你的 Agent · 专属会话 · 未选模型");
    expect(within(subtitle()).getByRole("button", { name: "模型：未选模型，点击更改" }).textContent).toBe("未选模型");
  });

  it("an Agent whose model is gone (modelUsable false): the header's model button says 模型不可用, and still opens the picker", async () => {
    const subtitle = () => document.querySelector(".chat-head .chat-title p");
    await openAgentChat({ agent: { model: PROVIDER_MODEL, modelUsable: false }, providers: [providerOf()] });
    const model = within(subtitle()).getByRole("button", { name: "模型：gpt-x（模型不可用），点击更改" });
    expect(model.textContent).toBe("模型不可用");
    await click(model);
    expect(pickerList()).toBeTruthy();
    cleanup();

    // Usable (or not said): the model's name, as always.
    await openAgentChat({ agent: { model: PROVIDER_MODEL, modelUsable: true }, providers: [providerOf()] });
    expect(within(subtitle()).getByRole("button", { name: "模型：gpt-x，点击更改" }).textContent).toBe("gpt-x");
  });

  it("a deleted Agent's row is quiet: one chip 已删除 (not Agent too), muted, no unread badge competing with live chats; the history stays reachable", async () => {
    await openAgentChat({ agent: { deleted: true }, conv: { unread: 4 } });
    const row = screen.getByText("小助手", { selector: ".list-col .row-name" }).closest("button");
    expect([...row.querySelectorAll(".tag")].map((t) => t.textContent)).toEqual(["已删除"]);
    expect(row.classList.contains("quiet")).toBe(true);
    expect(row.querySelector(".badge")).toBeNull();
    // ...nor is it counted in the tab bar's number (消息's: 通讯录 has a number of its own).
    expect(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^消息/ }).querySelector(".badge")).toBeNull();
  });

  it("the chip 已删除 and the quiet row come from one source, the conversation's sync entry: a record that says deleted while the entry does not changes neither", async () => {
    await openAgentChat({ agent: { deleted: true }, conv: { unread: 2, agent: { deleted: false }, canSend: { ok: true } } });
    const row = screen.getByText("小助手", { selector: ".list-col .row-name" }).closest("button");
    expect([...row.querySelectorAll(".tag")].map((t) => t.textContent)).toEqual(["Agent"]);
    expect(row.classList.contains("quiet")).toBe(false);
    expect(row.querySelector(".badge")).not.toBeNull();
  });

  it("my messages read 已读 up to the Agent's marker (its own replies carry no Agent tag here: the header says whose conversation it is)", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, ME_ID, "还在吗")], conv: { peerReadSeq: 2 } });
    expect(storedLi(1).querySelector(".tag")).toBeNull();
    // (The row itself says it is an Agent's: `from-agent`, for what reads the page, the acceptance runner too.)
    expect(storedLi(1).classList.contains("from-agent")).toBe(true);
    expect(storedLi(2).classList.contains("from-agent")).toBe(false);
    expect(storedLi(2).querySelector(".receipt").textContent.trim()).toBe("已读");
    expect(storedLi(3).querySelector(".receipt").textContent.trim()).toBe("已发送");
  });

  it("what was said at the desk carries one small quiet mark 「在 DeepSeek Harness」 over it, mine and the Agent's alike; under mine no 已发送 and no reason it would go unanswered (it was answered there)", async () => {
    await openAgentChat({
      agent: { replyMode: "mention" },
      messages: [...BASE, wire(A1, 3, ME_ID, "桌面上问的", { desk: true }), wire(A1, 4, AG1, "桌面上答的", { desk: true })],
    });
    const marks = (seq) => [...storedLi(seq).querySelectorAll(".msg-meta .tag")].filter((t) => t.textContent === "在 DeepSeek Harness");
    expect([1, 2, 3, 4].map((seq) => marks(seq).length)).toEqual([0, 0, 1, 1]);
    // Alone in the line over the bubble (a chat between two: no name, no time there).
    for (const seq of [3, 4]) {
      const [mark] = marks(seq);
      expect(mark.parentElement.children).toHaveLength(1);
      expect(mark.classList.contains("tag-muted")).toBe(true);
    }
    expect(storedLi(3).querySelector(".receipt")).toBeNull();
    expect(storedLi(2).querySelector(".receipt").textContent.trim()).toBe("已发送 · 没点名，小助手不会回复");
  });

  it("a message of mine that the Agent will not answer says why under 已发送: paused, or not named in 只在点名时回复", async () => {
    const receipt = (seq) => storedLi(seq).querySelector(".receipt").textContent.trim();
    await openAgentChat({ agent: { paused: true } });
    expect(receipt(2)).toBe("已发送 · 小助手暂停中");
    cleanup();

    await openAgentChat({ agent: { replyMode: "mention" } });
    expect(receipt(2)).toBe("已发送 · 没点名，小助手不会回复");
    cleanup();

    // Named — as the service stored it when it was sent (Task M: picked, or typed by handle or by name) — it will answer:
    // plain 已发送. Its text alone is not read: a message the service stored no mention of it for is not named.
    await openAgentChat({
      agent: { replyMode: "mention" },
      messages: [
        ...BASE,
        wire(A1, 3, ME_ID, "@Helper 在吗", { mentions: [{ id: AG1, start: 0, length: 7 }] }),
        wire(A1, 4, ME_ID, "@小助手 在吗", { mentions: [{ id: AG1, start: 0, length: 4 }] }),
        wire(A1, 5, ME_ID, "@小助手 在吗"),
      ],
    });
    expect(receipt(3)).toBe("已发送");
    expect(receipt(4)).toBe("已发送");
    expect(receipt(5)).toBe("已发送 · 没点名，小助手不会回复");
    cleanup();

    // Paused wins over the mode; read stays 已读.
    await openAgentChat({ agent: { paused: true, replyMode: "mention" }, conv: { peerReadSeq: 2 }, messages: [...BASE, wire(A1, 3, ME_ID, "还在吗")] });
    expect(receipt(2)).toBe("已读");
    expect(receipt(3)).toBe("已发送 · 小助手暂停中");
  });

  it("the list's preview is the stored message, never the streamed text", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: "正在写的秘密" });
    await revealed();
    const row = screen.getByText("小助手", { selector: ".list-col .row-name" }).closest("button");
    expect(row.querySelector(".row-preview").textContent).toBe("在吗");
    expect(bubbleText()).toBe("正在写的秘密");
  });
});

describe("which model and level a reply of mine used (via)", () => {
  const SOL = { model: { source: "site", id: "gpt-6-sol", label: "GPT-6 Sol" }, reasoning: "medium", points: "6.9" };
  const CLAUDE = { model: { source: "provider", model: "claude-x" }, reasoning: "none", points: "0" };
  const viaLine = (seq) => storedLi(seq).querySelector(".msg-via");
  beforeEach(() => {
    localStorage.clear();
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
  });

  it("a muted line under the reply: the model with its brand mark and the level; a site model by its label, a provider's by its name; no line without via", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "好的", { via: SOL }), wire(A1, 4, AG1, "嗯", { via: CLAUDE })] });
    expect(viaLine(1)).toBeNull(); // the greeting: no run posted it
    expect(viaLine(2)).toBeNull(); // mine
    expect(viaLine(3).textContent).toBe("GPT-6 Sol · 思考：中");
    expect(viaLine(3).querySelector(".lab-logo").dataset.brand).toBe("openai");
    expect(viaLine(4).textContent).toBe("claude-x · 不思考");
    expect(viaLine(4).querySelector(".lab-logo").dataset.brand).toBe("claude");
    // In its own conversation the header switches the model: the line under a reply is only a line.
    expect(viaLine(3).querySelector("button")).toBeNull();
    // Below the answer, not in it.
    const parts = [...storedLi(3).querySelector(".msg-main").children];
    expect(parts.findIndex((part) => part.contains(viaLine(3)))).toBeGreaterThan(parts.indexOf(storedLi(3).querySelector(".bubble")));
    expect(storedLi(3).querySelector(".bubble").textContent).toBe("好的");
  });

  it("a reply whose run searched the web says how many searches its points include (webSearches); anything but a count above 0 says nothing", async () => {
    await openAgentChat({
      messages: [...BASE, wire(A1, 3, AG1, "晴", { via: { ...SOL, webSearches: 1 } }), wire(A1, 4, AG1, "嗯", { via: { ...SOL, webSearches: 0 } }), wire(A1, 5, AG1, "好", { via: { ...SOL, webSearches: "2" } })],
    });
    expect(viaLine(3).textContent).toBe("GPT-6 Sol · 思考：中 · 联网搜索 1 次");
    expect(viaLine(4).textContent).toBe("GPT-6 Sol · 思考：中");
    expect(viaLine(5).textContent).toBe("GPT-6 Sol · 思考：中");
  });

  it("says each thinking level in words: 不思考, 思考：低, 中, 高, 很高, 最高, and a level the model refused as 思考：模型默认", async () => {
    const levels = ["none", "low", "medium", "high", "xhigh", "max", "high"];
    const via = (reasoning, i) => ({ ...SOL, reasoning, ...(i === 6 ? { levelLeftOut: true } : {}) });
    await openAgentChat({ messages: [...BASE, ...levels.map((reasoning, i) => wire(A1, 3 + i, AG1, `第${i}`, { via: via(reasoning, i) }))] });
    expect(levels.map((_l, i) => viaLine(3 + i).textContent)).toEqual([
      "GPT-6 Sol · 不思考",
      "GPT-6 Sol · 思考：低",
      "GPT-6 Sol · 思考：中",
      "GPT-6 Sol · 思考：高",
      "GPT-6 Sol · 思考：很高",
      "GPT-6 Sol · 思考：最高",
      "GPT-6 Sol · 思考：模型默认",
    ]);
  });

  it("a reply asked not to think whose thinking stands above it is not called 不思考", async () => {
    const via = { ...SOL, reasoning: "none" };
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "想过", { via, reasoning: "先看看天气。" }), wire(A1, 4, AG1, "没想", { via })] });
    expect([viaLine(3).textContent, viaLine(4).textContent]).toEqual(["GPT-6 Sol · 思考：模型默认", "GPT-6 Sol · 不思考"]);
  });

  it("a site reply that took nothing says 0: what its model was offered at is not known here", async () => {
    const zero = { ...SOL, points: "0" };
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "好的", { via: SOL }), wire(A1, 4, AG1, "嗯", { via: zero })] });
    act(() => setShowReplyPoints(true));
    expect(viaLine(3).textContent).toContain(" · 6.9 点");
    expect(viaLine(4).textContent).toContain(" · 0 点");
  });

  it("points only when the switch is on: · 6.9 点, at most 4 decimals; a provider's reply · 不扣点; turning it off or on changes an open conversation at once", async () => {
    const tiny = { ...SOL, points: "0.123456" };
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "好的", { via: SOL }), wire(A1, 4, AG1, "嗯", { via: CLAUDE }), wire(A1, 5, AG1, "零头", { via: tiny })] });
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中", "claude-x · 不思考", "GPT-6 Sol · 思考：中"]);
    act(() => setShowReplyPoints(true));
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中 · 6.9 点", "claude-x · 不思考 · 不扣点", "GPT-6 Sol · 思考：中 · 0.1235 点"]);
    expect(localStorage.getItem(REPLY_POINTS_KEY)).toBe("1");
    act(() => setShowReplyPoints(false));
    expect(viaLine(3).textContent).toBe("GPT-6 Sol · 思考：中");
  });

  it("another tab turning the switch on or off shows on every open line at once, and the storage is not read again per line or per render", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "好的", { via: SOL }), wire(A1, 4, AG1, "嗯", { via: SOL }), wire(A1, 5, AG1, "再", { via: CLAUDE })] });
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中", "GPT-6 Sol · 思考：中", "claude-x · 不思考"]);
    const read = vi.spyOn(Storage.prototype, "getItem");
    // The other tab writes; the browser tells this page with a storage event.
    localStorage.setItem(REPLY_POINTS_KEY, "1");
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: REPLY_POINTS_KEY, newValue: "1" }));
    });
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中 · 6.9 点", "GPT-6 Sol · 思考：中 · 6.9 点", "claude-x · 不思考 · 不扣点"]);
    // One read for the event, not one per line; re-rendering the lines reads nothing.
    expect(read.mock.calls.filter(([key]) => key === REPLY_POINTS_KEY).length).toBeLessThanOrEqual(1);
    read.mockClear();
    act(() => setShowReplyPoints(true));
    act(() => setShowReplyPoints(true));
    expect(read).not.toHaveBeenCalled();
    // An event about another key changes nothing and reads nothing.
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "something-else" }));
    });
    expect(read).not.toHaveBeenCalled();
    localStorage.removeItem(REPLY_POINTS_KEY);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: REPLY_POINTS_KEY, newValue: null }));
    });
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中", "GPT-6 Sol · 思考：中", "claude-x · 不思考"]);
    read.mockRestore();
  });

  it("a proactive reply's line ends · 主动回复, after the points when shown; none without the key", async () => {
    await openAgentChat({
      messages: [
        ...BASE,
        wire(A1, 3, AG1, "好的", { via: { ...SOL, proactive: true } }),
        wire(A1, 4, AG1, "嗯", { via: { ...CLAUDE, proactive: true } }),
        wire(A1, 5, AG1, "再", { via: SOL }),
      ],
    });
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual(["GPT-6 Sol · 思考：中 · 主动回复", "claude-x · 不思考 · 主动回复", "GPT-6 Sol · 思考：中"]);
    act(() => setShowReplyPoints(true));
    expect([3, 4, 5].map((seq) => viaLine(seq).textContent)).toEqual([
      "GPT-6 Sol · 思考：中 · 6.9 点 · 主动回复",
      "claude-x · 不思考 · 不扣点 · 主动回复",
      "GPT-6 Sol · 思考：中 · 6.9 点",
    ]);
    act(() => setShowReplyPoints(false));
  });

  it("the reply pushed again once its run is charged brings the line; a push without via shows none", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await messagePush(transport, wire(A1, 3, AG1, "你好呀"));
    expect(viaLine(3)).toBeNull();
    await messagePush(transport, wire(A1, 3, AG1, "你好呀", { via: SOL }));
    await runPush(transport, runOf(R1, "done"));
    expect(viaLine(3).textContent).toBe("GPT-6 Sol · 思考：中");
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
  });
});

describe("an Agent conversation with nothing in it yet", () => {
  const HINT = "和 小助手 说点什么吧。";

  it("shows the system's hint (never a line as the Agent) while nothing is said and nothing is being replied", async () => {
    await openAgentChat({ messages: [] });
    const hint = within(timeline()).getByText(HINT);
    expect(hint.closest("li").className).toBe("msg-system");
    expect(timeline().querySelectorAll("li.msg")).toHaveLength(0);
  });

  it("also after its greeting could not be made (the service records that run cancelled: no failure, no 重试)", async () => {
    await openAgentChat({ messages: [], run: runOf(R1, "cancelled") });
    expect(within(timeline()).getByText(HINT)).toBeTruthy();
    expect(statusLine()).toBeNull();
  });

  it("not while its first reply is being written, nor once anything is said", async () => {
    await openAgentChat({ messages: [], run: runOf(R1, "queued") });
    expect(within(timeline()).queryByText(HINT)).toBeNull();
    cleanup();
    await openAgentChat();
    expect(within(timeline()).queryByText(HINT)).toBeNull();
  });

  it("not once the Agent is deleted: nothing can be said to it any more, and its page says so", async () => {
    await openAgentChat({ agent: { deleted: true }, messages: [] });
    expect(screen.getByText("这个 Agent 已删除，聊天记录仍可查看。")).toBeTruthy();
    expect(within(timeline()).queryByText(HINT)).toBeNull();
  });
});

describe("the streaming bubble", () => {
  it("has no name over it, as the Agent's messages in its own chat; a pause after the last message gives it the time line its message will take, still above the message when it comes", async () => {
    // (The fixtures' messages are a month old by the page's clock: a pause.)
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleLi().querySelector(".msg-meta")).toBeNull();
    expect(bubbleLi().querySelector(".sr-only").textContent).toBe("小助手");
    expect(bubbleLi().previousElementSibling.matches("li.msg-time")).toBe(true);
    await messagePush(transport, wire(A1, 3, AG1, "你好呀", { createdAt: new Date().toISOString() }));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).previousElementSibling.matches("li.msg-time")).toBe(true);
    expect(timeline().querySelectorAll("li.msg-time")).toHaveLength(2);
  });

  it("shows 正在回复… until the first piece, then the text so far, and the stored message replaces it", async () => {
    const { transport } = await openAgentChat();
    expect(bubbleLi()).toBeNull();
    await runPush(transport, runOf(R1, "queued"));
    expect(bubbleText()).toContain("正在回复…");
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" })).toBeTruthy();
    await runPush(transport, runOf(R1, "running"));
    // (An Agent that does not think: never 正在思考….)
    await elapse(3000);
    expect(bubbleText()).toContain("正在回复…");
    expect(bubbleText()).not.toContain("正在思考");
    await deltaPush(transport, { text: "你" });
    // Shown at the next frames, not the moment it came: 正在回复… until then.
    expect(bubbleText()).toContain("正在回复…");
    await revealed();
    expect(bubbleText()).toBe("你");
    await deltaPush(transport, { text: "好" });
    await revealed();
    expect(bubbleText()).toBe("你好");
    await messagePush(transport, wire(A1, 3, AG1, "你好呀"));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe("你好呀");
    await runPush(transport, runOf(R1, "done"));
    expect(bubbleLi()).toBeNull();
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
  });

  it.each([
    ["the moment it comes", REVEAL_MAX_LAG_MS + 100],
    ["once the bubble has shown the rest", 200],
  ])("the stored message goes on from what the bubble showed, %s: drawn as it was, before its own tree is made", async (_when, waits) => {
    const text = `先去**湖边**。\n\n${"再上山看看，".repeat(60)}`;
    // (The whole text's tree never comes.)
    useWorkers(() => {
      const worker = new InProcessWorker();
      const post = worker.postMessage.bind(worker);
      worker.postMessage = (data) => (data.text === text ? worker.sent.push(data) : post(data));
      return worker;
    });
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: text.slice(0, 40) });
    await revealed();
    await elapse(400);
    expect(bubbleLi().querySelector(".md strong").textContent).toBe("湖边");
    await deltaPush(transport, { text: text.slice(40) });
    await elapse(waits);
    await messagePush(transport, wire(A1, 3, AG1, text));
    expect(bubbleLi() === null).toBe(waits !== 200);
    for (let i = 0; i < 100 && bubbleLi(); i += 1) await elapse(16);
    expect(storedLi(3).querySelector(".bubble .md strong").textContent).toBe("湖边");
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(text.replaceAll("**", "").replace("\n\n", "\n"));
    useWorkers();
  });

  it("a very long reply: the bubble keeps its first 20 000 characters and says so; later pieces touch nothing in it", async () => {
    const NOTE = "（内容较长，仅显示开头部分）";
    // (No Markdown worker here: the text stays the plain text it is, so what is in the bubble is exactly what was kept.)
    useWorkers(() => {
      throw new Error("no worker");
    });
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    const piece = "一二三四五六七八九十".repeat(200); // 2 000 characters
    for (let i = 0; i < 9; i += 1) await deltaPush(transport, { text: piece });
    expect(bubbleLi().querySelector(".md-note")).toBeNull();
    for (let i = 0; i < 3; i += 1) await deltaPush(transport, { text: piece });
    await flush();
    // (Nothing more will be kept: what is left is revealed within a moment.)
    await elapse(400);
    const text = bubbleLi().querySelector(".md-text");
    expect(text.textContent).toBe(piece.repeat(10));
    expect(bubbleText()).toBe(piece.repeat(10) + NOTE);
    const note = bubbleLi().querySelector(".bubble > .md-note");
    expect(note.textContent).toBe(NOTE);
    expect(note.previousElementSibling).toBe(text);
    // 200 000 characters in all: nothing in the bubble is touched by the pieces that follow.
    const leaves = [];
    const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) leaves.push([walker.currentNode, walker.currentNode.data]);
    const changes = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(bubbleLi(), { subtree: true, childList: true, characterData: true, attributes: true });
    for (let i = 0; i < 88; i += 1) await deltaPush(transport, { text: piece });
    await flush();
    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes).toHaveLength(0);
    for (const [node, data] of leaves) {
      expect(node.isConnected).toBe(true);
      expect(node.data).toBe(data);
    }
    expect(text.textContent).toHaveLength(20000);
    // The stored message replaces the bubble as ever (the service keeps what it keeps).
    await messagePush(transport, wire(A1, 3, AG1, "完整的回复"));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe("完整的回复");
    expect(document.body.textContent).not.toContain(NOTE);
    useWorkers();
  });

  it("very long thinking is kept to its first 20 000 characters too, with the same line", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "想".repeat(20000) });
    const thinking = () => bubbleLi().querySelector("details .thinking-text");
    expect(thinking().textContent).toBe("想".repeat(20000));
    await deltaPush(transport, { reasoning: "再想" });
    expect(thinking().textContent).toBe(`${"想".repeat(20000)}（内容较长，仅显示开头部分）`);
    expect(thinking().querySelector(".md-note")).not.toBeNull();
  });

  it("no answer came and it is tried again by itself: the line says so, 停止生成 stays, and the first of the answer ends it", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleText()).toBe("正在回复…");
    await runPush(transport, runOf(R2, "queued", { again: true }));
    expect(bubbleText()).toBe("没等到模型的回应，正在重试…");
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" }).disabled).toBe(false);
    await runPush(transport, runOf(R2, "running", { again: true }));
    expect(bubbleText()).toBe("没等到模型的回应，正在重试…");
    // (Thinking that came is an answer too, of an Agent that shows none.)
    await deltaPush(transport, { runId: R2, reasoning: "想" });
    expect(bubbleText()).toBe("正在回复…");
    await deltaPush(transport, { runId: R2, text: "好了" });
    await revealed();
    expect(bubbleText()).toBe("好了");
  });

  it("tried again, it looks something up: that is what the line says, and after it 正在回复… — it has answered", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running", { again: true }));
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity: "search" });
    expect(bubbleText()).toContain("正在查聊天记录…");
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity: null });
    expect(bubbleText()).toBe("正在回复…");
  });

  it("the page loads while it is tried again: the line says so", async () => {
    await openAgentChat({ run: runOf(R1, "queued", { again: true }) });
    expect(bubbleText()).toBe("没等到模型的回应，正在重试…");
  });

  it("thinking sits above the answer in a collapsed 思考过程; with only thinking so far it says 正在回复…", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "先想一想" });
    const thinking = bubbleLi().querySelector("details");
    expect(thinking.querySelector("summary").textContent).toBe("思考过程");
    expect(thinking.open).toBe(false);
    expect(thinking.textContent).toContain("先想一想");
    expect(bubbleText()).toContain("正在回复…");
    await deltaPush(transport, { text: "答案" });
    await revealed();
    expect(bubbleText()).toBe("答案");
    // The disclosure comes before the answer.
    const parts = [...bubbleLi().querySelector(".msg-main").children];
    expect(parts.indexOf(thinking)).toBeLessThan(parts.indexOf(bubbleLi().querySelector(".bubble")));
  });

  it("a stored reply's thinking is folded the same way", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "答案", { reasoning: "想过了" })] });
    const thinking = storedLi(3).querySelector("details");
    expect(thinking.querySelector("summary").textContent).toBe("思考过程");
    expect(thinking.open).toBe(false);
    expect(thinking.textContent).toContain("想过了");
    expect(storedLi(3).querySelector(".bubble").textContent).toBe("答案");
    expect(storedLi(2).querySelector("details")).toBeNull();
  });

  it("a thinking opened stays where it is: wholly in sight nothing moves, else it comes into sight; written or being written", async () => {
    const { transport } = await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "答案", { reasoning: "想过了" })] });
    const summary = (li) => li.querySelector("details > summary");
    expect(await openInChat(summary(storedLi(3)), 600)).toBe(0);
    await click(summary(storedLi(3)));
    expect(await openInChat(summary(storedLi(3)))).toBe(112);
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "先想一想" });
    expect(await openInChat(summary(bubbleLi()), 600)).toBe(0);
    await click(summary(bubbleLi()));
    expect(await openInChat(summary(bubbleLi()))).toBe(112);
  });

  it("while a thinking opened higher up pushes the chat's end out of sight, what comes there leaves the list alone; folded again, it follows its newest message", async () => {
    const { transport } = await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "答案", { reasoning: "想过了" })] });
    const list = timeline();
    const tall = (height) => Object.defineProperties(list, { clientHeight: { configurable: true, value: 700 }, scrollHeight: { configurable: true, value: height } });
    tall(1000);
    list.scrollTop = 300;
    fireEvent.scroll(list);
    const summary = () => storedLi(3).querySelector("details > summary");
    tall(1200);
    await click(summary());
    await messagePush(transport, wire(A1, 4, AG1, "第二条"));
    expect(list.scrollTop).toBe(300);
    tall(1000);
    await click(summary());
    tall(1060);
    await messagePush(transport, wire(A1, 5, AG1, "第三条"));
    expect(list.scrollTop).toBe(1060);
  });

  it("whoever scrolled a little up from the end keeps their place: a thinking opened, or folded again, does not send them after the newest message", async () => {
    const { transport } = await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "答案", { reasoning: "想过了" })] });
    const list = timeline();
    const tall = (height) => Object.defineProperties(list, { clientHeight: { configurable: true, value: 700 }, scrollHeight: { configurable: true, value: height } });
    const scrollTo = (top) => {
      list.scrollTop = top;
      fireEvent.scroll(list);
    };
    const summary = () => storedLi(3).querySelector("details > summary");
    tall(1000);
    scrollTo(300);
    scrollTo(290);
    tall(1031);
    await click(summary());
    // (A scroll told of though nothing moved is nobody's scrolling back.)
    fireEvent.scroll(list);
    tall(1131);
    await messagePush(transport, wire(A1, 4, AG1, "第二条"));
    expect(list.scrollTop).toBe(290);
    tall(1000);
    await click(summary());
    tall(1100);
    await messagePush(transport, wire(A1, 5, AG1, "第三条"));
    expect(list.scrollTop).toBe(290);
    // Scrolled back to the end, they follow again.
    scrollTo(380);
    tall(1200);
    await messagePush(transport, wire(A1, 6, AG1, "第四条"));
    expect(list.scrollTop).toBe(1200);
  });

  it("a reply still running when the page loads shows 正在回复… only, never a bubble starting mid-sentence", async () => {
    const { transport } = await openAgentChat({ run: runOf(R1, "running") });
    expect(bubbleText()).toContain("正在回复…");
    await deltaPush(transport, { text: "半句话" });
    expect(bubbleText()).not.toContain("半句话");
    await messagePush(transport, wire(A1, 3, AG1, "完整的回复"));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3)).not.toBeNull();
  });

  it("is never announced piece by piece: busy while it streams, the stored reply is announced once", async () => {
    const { transport } = await openAgentChat();
    // (The chat's own region, not the composer's, which tells of its mentions.)
    const live = document.querySelector('.chat > [aria-live="polite"]');
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: "第一段" });
    expect(bubbleLi().getAttribute("aria-busy")).toBe("true");
    expect(bubbleLi().hasAttribute("aria-live")).toBe(false);
    expect(live.textContent).toBe("");
    await messagePush(transport, wire(A1, 3, AG1, "完整的回复"));
    expect(live.textContent).toBe("小助手：完整的回复");
    await runPush(transport, runOf(R1, "done"));
    expect(live.textContent).toBe("小助手：完整的回复");
  });

  it("a reply that comes with the older lines of a chat just opened is not announced as a new one", async () => {
    const listMessages = vi.fn(async () => ({ messages: [BASE[0]], nextBefore: null }));
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
      return this.matches("ol.messages") ? 600 : 0;
    });
    const sync = () => ({ ...syncOf([agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })], [BASE[1]], [...PRINCIPALS, agentPrincipal()]), short: [A1] });
    await openApp({ sync, api: { listMessages, getModels: vi.fn(async () => MODELS) }, handlers: { agents: () => ({ agents: [agentOf(AG1, { model: SITE_FREE })] }), models: () => MODELS } });
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(storedLi(1)).not.toBeNull();
    expect(document.querySelector('.chat > [aria-live="polite"]').textContent).toBe("");
  });

  // The service's pushes of one reply, and every order Task 1's model is tested with (deltas keep their order), each
  // with a stray delta of an unknown run at every position and a late delta after the end.
  const STEPS = {
    running: (t) => runPush(t, runOf(R1, "running")),
    d1: (t) => deltaPush(t, { text: "你" }),
    d2: (t) => deltaPush(t, { text: "好", reasoning: "想一想" }),
    d3: (t) => deltaPush(t, { text: "呀" }),
    message: (t) => messagePush(t, wire(A1, 3, AG1, "你好呀")),
    done: (t) => runPush(t, runOf(R1, "done")),
    late: (t) => deltaPush(t, { text: "！" }),
    stray: (t) => push(t, { type: "delta", conversationId: A1, runId: STRAY, text: "鬼" }),
  };
  function orders(items) {
    if (items.length === 0) return [[]];
    const isDelta = (step) => /^d\d$/.test(step);
    const out = [];
    items.forEach((item, i) => {
      const rest = [...items.slice(0, i), ...items.slice(i + 1)];
      if (isDelta(item) && rest.some((r) => isDelta(r) && r < item)) return;
      for (const tail of orders(rest)) out.push([item, ...tail]);
    });
    return out;
  }
  const tails = orders(["d1", "d2", "d3", "message", "done"]);

  it(`never shows the bubble and the stored reply at once, after any push of every order (${tails.length} orders × 7)`, async () => {
    expect(tails).toHaveLength(20);
    let cases = 0;
    let shownBeforeMessage = 0;
    for (const tail of tails) {
      for (let pos = 0; pos <= tail.length + 1; pos += 1) {
        const steps = ["running", ...tail, "late"];
        steps.splice(pos, 0, "stray");
        const label = steps.join(" → ");
        const { transport } = await openAgentChat();
        // The service sends the message before `done`: in that order there is never a frame with neither.
        const serviceOrder = tail.indexOf("message") < tail.indexOf("done");
        let streamed = "";
        let started = false;
        for (const step of steps) {
          await STEPS[step](transport);
          if (step === "running") started = true;
          // Right after the push, and again once the frames since have revealed what they would.
          for (const when of ["at", "after"]) {
            if (when === "after") await elapse(100);
            const bubble = bubbleText();
            const stored = storedLi(3) !== null;
            expect(bubble !== null && stored, `${label}: both ${when} ${step}`).toBe(false);
            if (serviceOrder && started) expect(bubble !== null || stored, `${label}: neither ${when} ${step}`).toBe(true);
            const placeholder = bubble !== null && bubble.includes("正在回复…");
            if (bubble !== null && !placeholder) expect("你好呀".startsWith(bubble), `${label}: ${bubble}`).toBe(true);
            expect(bubble ?? "", label).not.toContain("鬼");
            if (bubble !== null && !placeholder) streamed = bubble;
          }
        }
        // (A bubble still finishing what it had received when its stored message came is done within a moment.)
        await elapse(REVEAL_FINISH_MS + 100);
        expect(timeline().querySelectorAll('li[data-msg="m3"]'), label).toHaveLength(1);
        expect(bubbleLi(), label).toBeNull();
        expect(streamed === "" || "你好呀".startsWith(streamed), label).toBe(true);
        if (streamed !== "") shownBeforeMessage += 1;
        cleanup();
        cases += 1;
      }
    }
    expect(cases).toBe(140);
    // (The revealing was seen: in orders where pieces come before the stored message, the bubble showed them.)
    expect(shownBeforeMessage).toBeGreaterThan(0);
  }, 120000);

  const BURST = "一二三四五六七八九十".repeat(50); // 500 characters, in one piece

  it(`a burst is revealed over frames; its stored message coming meanwhile waits until the bubble has finished, within ${REVEAL_FINISH_MS} ms`, async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    expect(bubbleText()).toContain("正在回复…");
    await elapse(50);
    const part = bubbleText();
    expect(part.length).toBeGreaterThan(0);
    expect(part.length).toBeLessThan(BURST.length);
    expect(BURST.startsWith(part)).toBe(true);
    // The stored reply comes while most of the burst is still unrevealed: the bubble stays and finishes, faster; the
    // stored reply is not shown beside it (never both), also once the run is done.
    await messagePush(transport, wire(A1, 3, AG1, `${BURST}。`));
    await runPush(transport, runOf(R1, "done"));
    let shown = bubbleText().length;
    let waited = 0;
    while (bubbleLi() !== null && waited <= REVEAL_FINISH_MS + 32) {
      expect(storedLi(3)).toBeNull();
      expect(BURST.startsWith(bubbleText().replace(/^\s*正在回复…$/, ""))).toBe(true);
      expect(bubbleText().length).toBeGreaterThanOrEqual(shown);
      shown = bubbleText().length;
      await elapse(16);
      waited += 16;
    }
    expect(waited).toBeGreaterThan(48);
    expect(waited).toBeLessThanOrEqual(REVEAL_FINISH_MS + 32);
    // Then the stored reply in its place, once.
    expect(bubbleLi()).toBeNull();
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(`${BURST}。`);
  });

  it.each([
    ["is the stream's text", BURST, BURST],
    ["begins with the stream's text (a piece was still on its way)", BURST, `${BURST}。`],
    ["is the stream's text but for the white space it ended with (the service trims what it stores)", `${BURST}
`, BURST],
    ["is the stream's text but for the white space it began with (the service trims what it stores)", `\n\n${BURST}`, BURST],
  ])("a stored reply that %s: the bubble finishes first, then the stored reply takes its place", async (_how, streamed, stored) => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: streamed });
    await elapse(50);
    await messagePush(transport, wire(A1, 3, AG1, stored));
    expect(bubbleLi()).not.toBeNull();
    expect(storedLi(3)).toBeNull();
    await elapse(REVEAL_FINISH_MS + 32);
    expect(bubbleLi()).toBeNull();
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(stored);
  });

  it("a stream ending in a line break whose stored reply is the trimmed text finishes, and shows nothing beyond the stored text", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: `${BURST}
` });
    await elapse(50);
    await messagePush(transport, wire(A1, 3, AG1, BURST));
    expect(bubbleLi()).not.toBeNull();
    expect(BURST.startsWith(bubbleText().replace(/^\s*正在回复…$/, ""))).toBe(true);
    await elapse(REVEAL_FINISH_MS / 2);
    expect(BURST.startsWith(bubbleText().replace(/^\s*正在回复…$/, ""))).toBe(true);
    await elapse(REVEAL_FINISH_MS + 32);
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(BURST);
  });

  it.each([
    ["differs from the stream in the middle", wire(A1, 3, AG1, `${BURST.slice(0, 250)}另${BURST.slice(251)}`)],
    ["is shorter than the stream", wire(A1, 3, AG1, BURST.slice(0, 400))],
    ["was cut by the service (已截断)", wire(A1, 3, AG1, `${BURST}。`, { truncated: true })],
    ["had a persona proposal taken out of it", wire(A1, 3, AG1, `${BURST}。`, { proposal: { id: PID, status: "open", persona: "新的人格" } })],
  ])("a stored reply that %s replaces the bubble at once, with what was left unrevealed", async (_how, message) => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    await elapse(50);
    expect(bubbleText().length).toBeLessThan(BURST.length);
    await messagePush(transport, message);
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(message.text);
    await elapse(REVEAL_FINISH_MS + 100);
    expect(bubbleLi()).toBeNull();
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
  });

  it("a new reply starting while the bubble finishes: the finished one's stored reply at once, and the new reply's bubble after it", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    await elapse(50);
    await messagePush(transport, wire(A1, 3, AG1, `${BURST}。`));
    expect(bubbleLi()).not.toBeNull();
    expect(storedLi(3)).toBeNull();
    await runPush(transport, runOf(R2, "queued"));
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(`${BURST}。`);
    expect(timeline().querySelectorAll("li.streaming")).toHaveLength(1);
    expect(bubbleText()).toContain("正在回复…");
    expect(bubbleText()).not.toContain("一二三");
    expect(timeline().lastElementChild.previousElementSibling).toBe(bubbleLi());
    await elapse(REVEAL_FINISH_MS + 100);
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
    expect(bubbleText()).toContain("正在回复…");
  });

  it("leaving the conversation and coming back while the reply is written: what was revealed is not revealed again; the rest goes on from there", async () => {
    const { transport } = await openAgentChat({ extra: [direct(D1, ANN)] });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    await elapse(50);
    const part = bubbleText();
    expect(part.length).toBeGreaterThan(0);
    expect(part.length).toBeLessThan(BURST.length);
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    // At once what was shown when it was left (not the placeholder, not from its start)...
    expect(bubbleText().length).toBeGreaterThanOrEqual(part.length);
    expect(BURST.startsWith(bubbleText().replace(/^\s*正在回复…$/, ""))).toBe(true);
    // ... and the rest revealed from there.
    await revealed();
    expect(bubbleText()).toBe(BURST);
    // All of it shown: coming back shows all of it at once.
    await deltaPush(transport, { text: "完" });
    await revealed();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubbleText()).toBe(`${BURST}完`);
  });

  it("the stored message replaces the bubble at once when nothing is left to reveal, under reduced motion, or in a hidden tab", async () => {
    // Nothing left: at once.
    const first = await openAgentChat();
    await runPush(first.transport, runOf(R1, "running"));
    await deltaPush(first.transport, { text: "短短一句" });
    await revealed();
    await messagePush(first.transport, wire(A1, 3, AG1, "短短一句。"));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3)).not.toBeNull();
    cleanup();
    // Reduced motion: everything is shown at once, so nothing is left.
    window.matchMedia = (query) => ({ matches: query === "(prefers-reduced-motion: reduce)", addEventListener() {}, removeEventListener() {} });
    try {
      const second = await openAgentChat();
      await runPush(second.transport, runOf(R1, "running"));
      await deltaPush(second.transport, { text: BURST });
      expect(bubbleText()).toBe(BURST);
      await messagePush(second.transport, wire(A1, 3, AG1, `${BURST}。`));
      expect(bubbleLi()).toBeNull();
      expect(storedLi(3)).not.toBeNull();
    } finally {
      delete window.matchMedia;
    }
    cleanup();
    // The tab hidden while the bubble finishes: the stored reply at once.
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    const third = await openAgentChat();
    await runPush(third.transport, runOf(R1, "running"));
    await deltaPush(third.transport, { text: BURST });
    await elapse(50);
    await messagePush(third.transport, wire(A1, 3, AG1, `${BURST}。`));
    expect(bubbleLi()).not.toBeNull();
    hidden = true;
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(`${BURST}。`);
  });

  it("a finishing bubble whose frames never come still gives way to its stored reply, a moment later", async () => {
    // (Frames that never run: the bubble cannot finish by itself.)
    setRevealFrames({ request: () => 0, cancel: () => {} });
    try {
      const { transport } = await openAgentChat();
      await runPush(transport, runOf(R1, "running"));
      await deltaPush(transport, { text: BURST });
      await messagePush(transport, wire(A1, 3, AG1, `${BURST}。`));
      expect(bubbleLi()).not.toBeNull();
      expect(storedLi(3)).toBeNull();
      await elapse(REVEAL_FINISH_MS + 1000);
      expect(bubbleLi()).toBeNull();
      expect(storedLi(3).querySelector(".bubble").textContent).toBe(`${BURST}。`);
    } finally {
      setRevealFrames({ request: (run) => setTimeout(() => run(Date.now()), 16), cancel: (id) => clearTimeout(id) });
    }
  });

  it("a stopped reply, a newer message, or leaving the conversation: the stored reply at once", async () => {
    // Stopped: everything received was shown at the press; the stopped reply replaces it at once.
    const first = await openAgentChat();
    await runPush(first.transport, runOf(R1, "running"));
    await deltaPush(first.transport, { text: BURST });
    await elapse(50);
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    await messagePush(first.transport, wire(A1, 3, AG1, BURST, { stopped: true }));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3)).not.toBeNull();
    cleanup();
    // A message after the reply while the bubble finishes: the reply in its place at once, in order.
    const second = await openAgentChat();
    await runPush(second.transport, runOf(R1, "running"));
    await deltaPush(second.transport, { text: BURST });
    await elapse(50);
    await messagePush(second.transport, wire(A1, 3, AG1, `${BURST}。`));
    expect(bubbleLi()).not.toBeNull();
    await messagePush(second.transport, wire(A1, 4, ME_ID, "好的"));
    expect(bubbleLi()).toBeNull();
    expect([...timeline().querySelectorAll("li[data-msg]")].slice(-2).map((li) => li.dataset.msg)).toEqual(["m3", "m4"]);
    cleanup();
    // Leaving while it finishes: coming back shows the stored reply, no bubble.
    const third = await openAgentChat({ extra: [direct(D1, ANN)] });
    await runPush(third.transport, runOf(R1, "running"));
    await deltaPush(third.transport, { text: BURST });
    await elapse(50);
    await messagePush(third.transport, wire(A1, 3, AG1, `${BURST}。`));
    expect(bubbleLi()).not.toBeNull();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3)).not.toBeNull();
  });

  it("停止生成 shows at once everything received; a failure ends the bubble with nothing half-revealed left", async () => {
    const { transport } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    await elapse(50);
    expect(bubbleText().length).toBeLessThan(BURST.length);
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    expect(bubbleText()).toBe(BURST);
    // A run that fails: the bubble goes (its status line says why), whatever was being revealed.
    await runPush(transport, runOf(R1, "failed", { error: "provider_unavailable", retryable: true }));
    expect(bubbleLi()).toBeNull();
    expect(statusLine()).not.toBeNull();
  });

  it("a stop that could not be sent goes back to revealing at the frames", async () => {
    const { transport } = await openAgentChat({ api: { stopRun: vi.fn(async () => Promise.reject(apiError(0, "network_error"))) } });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: BURST });
    await elapse(50);
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    expect(toastText()).toBe("连不上服务，请检查网络后重试。");
    const shown = bubbleText().length;
    await deltaPush(transport, { text: BURST });
    expect(bubbleText().length).toBe(shown);
    await revealed();
    expect(bubbleText()).toBe(BURST + BURST);
  });
});

describe("thinking (an Agent whose reasoning level is not none)", () => {
  // (A reply's moments are kept by its run id, which is never used twice: every test here has a run of its own.)
  let R1;
  let runs = 0;
  beforeEach(() => {
    runs += 1;
    R1 = `00000000-0000-4000-8000-0000000002${String(runs).padStart(2, "0")}`;
  });
  const deltaPush = (transport, fields) => push(transport, { type: "delta", conversationId: A1, runId: R1, ...fields });
  /** An Agent that thinks: a level its model lists (大模型 lists 低 and 高). */
  const THINKS = { model: SITE_PAID, reasoning: "high" };

  it("the level that counts is the one it runs at: a saved level its model no longer lists, with none below it, is a reply without thinking — 正在回复…, never 正在思考…", async () => {
    // 小模型 lists no level: a saved 高 runs at 不思考 (the service's `callLevel`), and the bubble says so.
    const { transport } = await openAgentChat({ agent: { reasoning: "high" } });
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleText()).toContain("正在回复");
    expect(bubbleText()).not.toContain("正在思考");
    await elapse(2000);
    expect(bubbleText()).not.toContain("正在思考");
    expect(bubbleText()).not.toContain("秒");
  });

  it("a saved level above what its model lists still thinks, at the nearest level below (最高 on 大模型 runs at 高)", async () => {
    const { transport } = await openAgentChat({ agent: { model: SITE_PAID, reasoning: "max" } });
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleText()).toContain("正在思考…");
  });

  it("tried again by itself, it does not claim to think: the line says that, until its thinking comes", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running", { again: true }));
    expect(bubbleText()).toBe("没等到模型的回应，正在重试…");
    await deltaPush(transport, { reasoning: "先想一想" });
    expect(bubbleLi().textContent).not.toContain("重试");
    expect(thinkingSummary()).toContain("正在思考…");
  });

  it("正在思考… counts whole seconds until the first piece of the reply; streamed thinking takes the line as its header", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleText()).toContain("正在思考…");
    expect(bubbleText()).not.toContain("秒");
    expect(bubbleText()).not.toContain("正在回复");
    // The status line says 正在思考… with the thinking icon; the count follows it as plain text, so its words stay as they are.
    const indicator = () => bubbleLi().querySelector(".bubble .ati-root");
    expect([indicator().dataset.label, indicator().dataset.icon]).toEqual(["正在思考…", "think"]);
    await elapse(1000);
    expect(bubbleText()).toContain("正在思考… 1 秒");
    expect(indicator().dataset.label).toBe("正在思考…");
    expect(bubbleLi().querySelector(".bubble .typing-after").textContent).toBe(" 1 秒");
    await elapse(1500);
    expect(bubbleText()).toContain("正在思考… 2 秒");
    // Its thinking streams: the line heads it — the same count, never back to 0; it is folded from the first moment (only the
    // reader opens it); the bubble keeps only the dots.
    await deltaPush(transport, { reasoning: "先想一想" });
    expect(thinkingSummary()).toBe("正在思考… 2 秒");
    expect(bubbleLi().querySelector("details").open).toBe(false);
    expect(bubbleLi().querySelector("details .thinking-text").textContent).toBe("先想一想");
    expect(bubbleText()).toBe("");
    expect(bubbleLi().querySelector(".bubble .dots")).not.toBeNull();
    expect(indicator()).toBeNull();
    await elapse(1000);
    expect(thinkingSummary()).toBe("正在思考… 3 秒");
    await deltaPush(transport, { reasoning: "，再想一想" });
    await elapse(2400);
    expect(thinkingSummary()).toBe("正在思考… 5 秒");
    expect(bubbleLi().querySelector("details").open).toBe(false);
    // The first piece of the reply: the thinking stays folded, under how long it took, from that same start; the text
    // is revealed, the count stops.
    await deltaPush(transport, { text: "答案" });
    expect(thinkingSummary()).toBe("思考了 5 秒");
    expect(bubbleLi().querySelector("details").open).toBe(false);
    await revealed();
    expect(bubbleText()).toBe("答案");
    await elapse(5000);
    expect(thinkingSummary()).toBe("思考了 5 秒");
    // The stored reply keeps its usual header: no duration is stored.
    await messagePush(transport, wire(A1, 3, AG1, "答案", { reasoning: "先想一想，再想一想" }));
    expect(storedLi(3).querySelector("details > summary").textContent).toBe("思考过程");
  });

  it("思考了 N 秒 is at least 1; the reader can open the folded thinking again", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "嗯" });
    await elapse(300);
    await deltaPush(transport, { text: "好" });
    expect(thinkingSummary()).toBe("思考了 1 秒");
    const details = bubbleLi().querySelector("details");
    expect(details.open).toBe(false);
    await click(details.querySelector("summary"));
    await flush();
    expect(bubbleLi().querySelector("details").open).toBe(true);
    await deltaPush(transport, { text: "的" });
    await revealed();
    expect(bubbleLi().querySelector("details").open).toBe(true);
  });

  it("is folded while it streams; the reader's own open or close is kept: not folded at the text, not opened by more of it", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "第一步" });
    const details = () => bubbleLi().querySelector("details");
    expect(details().open).toBe(false);
    await deltaPush(transport, { reasoning: "第二步" });
    await elapse(1000);
    expect(details().open).toBe(false);
    // (Folded, it has grown all the same: opened, it shows everything at once.)
    expect(details().querySelector(".thinking-text").textContent).toBe("第一步第二步");
    // Opened by the reader while it thinks: it shows what came and what comes, under the running count; the reply's text
    // does not fold it.
    await click(details().querySelector("summary"));
    await flush();
    expect(details().open).toBe(true);
    await deltaPush(transport, { reasoning: "第三步" });
    expect(details().open).toBe(true);
    expect(details().querySelector(".thinking-text").textContent).toBe("第一步第二步第三步");
    expect(thinkingSummary()).toBe("正在思考… 1 秒");
    await deltaPush(transport, { text: "结论" });
    await revealed();
    expect(details().open).toBe(true);
    expect(thinkingSummary()).toBe("思考了 1 秒");
    // Closed again by the reader: more of the text does not open it.
    await click(details().querySelector("summary"));
    await flush();
    expect(details().open).toBe(false);
    await deltaPush(transport, { text: "，就这样" });
    await revealed();
    expect(details().open).toBe(false);
  });

  it("what the reader did with the thinking is kept when the bubble is made again (the conversation left and opened again), while it thinks and after its text started", async () => {
    const { transport } = await openAgentChat({ agent: THINKS, extra: [direct(D1, ANN)] });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "第一步" });
    const details = () => bubbleLi().querySelector("details");
    const leaveAndReturn = async () => {
      await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
      expect(bubbleLi()).toBeNull();
      await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
      await flush();
    };
    // Never touched: folded after coming back, too.
    await leaveAndReturn();
    expect(details().open).toBe(false);
    await click(details().querySelector("summary"));
    await flush();
    expect(details().open).toBe(true);
    await leaveAndReturn();
    expect(details().open).toBe(true);
    await deltaPush(transport, { text: "结论" });
    await leaveAndReturn();
    expect(details().open).toBe(true);
    // Closed by the reader: closed after coming back.
    await click(details().querySelector("summary"));
    await flush();
    expect(details().open).toBe(false);
    await leaveAndReturn();
    expect(details().open).toBe(false);
  });

  it("thinking the reader has open stays open when the stored reply takes the bubble's place; folded again once the conversation was left", async () => {
    const { transport } = await openAgentChat({ agent: THINKS, extra: [direct(D1, ANN)] });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "第一步，第二步" });
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    await deltaPush(transport, { text: "结论" });
    await revealed();
    expect(bubbleLi().querySelector("details").open).toBe(true);
    await messagePush(transport, wire(A1, 3, AG1, "结论", { reasoning: "第一步，第二步" }));
    await runPush(transport, runOf(R1, "done"));
    expect(bubbleLi()).toBeNull();
    const stored = () => storedLi(3).querySelector("details");
    expect(stored().querySelector("summary").textContent).toBe("思考过程");
    expect(stored().open).toBe(true);
    expect(stored().querySelector(".thinking-text").textContent).toBe("第一步，第二步");
    // It stays so while the reader is here (a later message changes nothing), and the reader can fold it.
    await messagePush(transport, wire(A1, 4, ME_ID, "谢谢"));
    expect(stored().open).toBe(true);
    // Left and opened again: folded, like every stored reply's thinking.
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await flush();
    expect(stored().open).toBe(false);
  });

  it("…also when the bubble finishes revealing before it gives way; thinking the reader left folded, or folded again, stays folded", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "第一步" });
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    // The stored message comes while some of the text is still unrevealed: the bubble finishes first.
    const BURST = "一二三四五六七八九十".repeat(50);
    await deltaPush(transport, { text: BURST });
    await messagePush(transport, wire(A1, 3, AG1, BURST, { reasoning: "第一步" }));
    await runPush(transport, runOf(R1, "done"));
    expect(bubbleLi()).not.toBeNull();
    expect(storedLi(3)).toBeNull();
    await elapse(5000);
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector("details").open).toBe(true);
    // The next reply: opened, then folded again by the reader — its stored thinking is folded; the first stays as it is.
    const next = `${R1.slice(0, -4)}8${R1.slice(-3)}`;
    await runPush(transport, runOf(next, "running"));
    await push(transport, { type: "delta", conversationId: A1, runId: next, reasoning: "又想" });
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    await push(transport, { type: "delta", conversationId: A1, runId: next, text: "好" });
    await revealed();
    await messagePush(transport, wire(A1, 4, AG1, "好", { reasoning: "又想" }));
    await runPush(transport, runOf(next, "done"));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(4).querySelector("details").open).toBe(false);
    expect(storedLi(3).querySelector("details").open).toBe(true);
  });

  it("a new reply's thinking starts folded, whatever the reader did with the one before", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "第一步" });
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    expect(bubbleLi().querySelector("details").open).toBe(true);
    await messagePush(transport, wire(A1, 3, AG1, "结论", { reasoning: "第一步" }));
    await runPush(transport, runOf(R1, "done"));
    const next = `${R1.slice(0, -4)}9${R1.slice(-3)}`;
    await runPush(transport, runOf(next, "running"));
    await push(transport, { type: "delta", conversationId: A1, runId: next, reasoning: "又想" });
    expect(bubbleLi().querySelector("details").open).toBe(false);
  });

  it("when the first piece of the text came while the conversation was not shown, the header says 思考过程", async () => {
    const { transport } = await openAgentChat({ agent: THINKS, extra: [direct(D1, ANN)] });
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { reasoning: "想" });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await elapse(4000);
    await deltaPush(transport, { text: "答案" });
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(thinkingSummary()).toBe("思考过程");
  });

  it("counts from when the reply was first seen here, also across leaving the conversation and coming back", async () => {
    const { transport } = await openAgentChat({ agent: { model: SITE_PAID, reasoning: "low" }, extra: [direct(D1, ANN)] });
    await runPush(transport, runOf(R1, "queued"));
    await elapse(2000);
    await runPush(transport, runOf(R1, "running"));
    expect(bubbleText()).toContain("正在思考… 2 秒");
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(bubbleLi()).toBeNull();
    await elapse(3000);
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubbleText()).toContain("正在思考… 5 秒");
  });

  it("past a minute the count reads in minutes and seconds, however long the model thinks: 正在思考… 2 分 05 秒, 思考了 12 分 00 秒", async () => {
    expect([0, 1, 59, 60, 61, 125, 600, 3725].map(thinkingLine)).toEqual([
      "正在思考…",
      "正在思考… 1 秒",
      "正在思考… 59 秒",
      "正在思考… 1 分 00 秒",
      "正在思考… 1 分 01 秒",
      "正在思考… 2 分 05 秒",
      "正在思考… 10 分 00 秒",
      "正在思考… 62 分 05 秒",
    ]);
    expect([0, 999, 59_999, 60_000, 125_400, 720_000].map(thoughtFor)).toEqual(["思考了 1 秒", "思考了 1 秒", "思考了 59 秒", "思考了 1 分 00 秒", "思考了 2 分 05 秒", "思考了 12 分 00 秒"]);
    // In the page: the same reply, still thinking after two minutes, with 停止生成 there all the while.
    const { transport } = await openAgentChat({ agent: { model: SITE_PAID, reasoning: "low" } });
    await runPush(transport, runOf(R1, "running"));
    await elapse(125_000);
    expect(bubbleText()).toContain("正在思考… 2 分 05 秒");
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" }).disabled).toBe(false);
  });

  it("the line's timer runs only while counting, and none is left once it stops or goes", async () => {
    function Line({ since, counting }) {
      return <p>{thinkingLine(useThinkingSeconds(since, counting))}</p>;
    }
    const since = Date.now();
    const { container, rerender, unmount } = render(<Line since={since} counting />);
    expect(vi.getTimerCount()).toBe(1);
    await elapse(1000);
    expect(container.textContent).toBe("正在思考… 1 秒");
    await elapse(999);
    expect(container.textContent).toBe("正在思考… 1 秒");
    await elapse(1);
    expect(container.textContent).toBe("正在思考… 2 秒");
    expect(vi.getTimerCount()).toBe(1);
    rerender(<Line since={since} counting={false} />);
    expect(vi.getTimerCount()).toBe(0);
    rerender(<Line since={since} counting />);
    expect(vi.getTimerCount()).toBe(1);
    act(() => unmount());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the thinking a reader opened while it streams grows by appending what came to one text node; its whole text is never set again", async () => {
    const { transport } = await openAgentChat({ agent: THINKS });
    await runPush(transport, runOf(R1, "running"));
    let full = "想".repeat(5000);
    await deltaPush(transport, { reasoning: full });
    await click(bubbleLi().querySelector("details > summary"));
    await flush();
    expect(bubbleLi().querySelector("details").open).toBe(true);
    const host = bubbleLi().querySelector("details .thinking-text");
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode();
    expect(node.data).toBe(full);
    const observer = new MutationObserver(() => {});
    observer.observe(host, { subtree: true, childList: true, characterData: true, attributes: true });
    // Every way a text node's whole text is set, and what is appended (counted inside the thinking only).
    const replaced = [
      vi.spyOn(CharacterData.prototype, "data", "set"),
      vi.spyOn(Node.prototype, "nodeValue", "set"),
      vi.spyOn(Node.prototype, "textContent", "set"),
    ];
    const appended = vi.spyOn(CharacterData.prototype, "appendData");
    const inThinking = (spy) => spy.mock.calls.filter((_call, i) => host.contains(spy.mock.contexts[i]));
    for (let i = 0; i < 10; i += 1) {
      const piece = `第${i}步，`.repeat(40);
      appended.mockClear();
      for (const spy of replaced) spy.mockClear();
      await deltaPush(transport, { reasoning: piece });
      full += piece;
      expect(inThinking(appended).map(([s]) => s).join("")).toBe(piece);
      for (const spy of replaced) expect(inThinking(spy)).toHaveLength(0);
      const changes = observer.takeRecords();
      expect(changes.length).toBeLessThanOrEqual(2);
      for (const change of changes) expect(change.target).toBe(node);
    }
    observer.disconnect();
    expect(host.textContent).toBe(full);
    expect(document.createTreeWalker(host, NodeFilter.SHOW_TEXT).nextNode()).toBe(node);
  });
});

describe("停止生成", () => {
  it("calls stopRun with the run, stays disabled until the run ends, and the stored reply reads 已停止", async () => {
    const { transport, api } = await openAgentChat();
    await runPush(transport, runOf(R1, "running"));
    await deltaPush(transport, { text: "说到一半" });
    const stop = within(bubbleLi()).getByRole("button", { name: "停止生成" });
    await click(stop);
    expect(api.stopRun).toHaveBeenCalledWith(A1, R1);
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" }).disabled).toBe(true);
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    expect(api.stopRun).toHaveBeenCalledTimes(1);
    await messagePush(transport, wire(A1, 3, AG1, "说到一半", { stopped: true }));
    await runPush(transport, runOf(R1, "stopped"));
    expect(bubbleLi()).toBeNull();
    expect(within(storedLi(3)).getByText("已停止")).toBeTruthy();
    // The next reply's button is usable again.
    await runPush(transport, runOf(R2, "queued"));
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" }).disabled).toBe(false);
  });

  const LEFT = "已停止，小助手没有回复";
  const leftLine = () => within(timeline()).queryByText(LEFT);
  /** What `GET …/run` answers of a stopped reply: with the last message it answers. */
  const answered = (after) => ({ run: () => ({ run: runOf(R1, "stopped"), after }) });

  it("before the first word: one quiet line where the reply would stand, until something is said; after a reload too", async () => {
    const asked = [wire(A1, 1, AG1, "你好"), wire(A1, 2, ME_ID, "帮我查一下")];
    const { transport } = await openAgentChat({ messages: asked });
    await runPush(transport, runOf(R1, "running"));
    expect(leftLine()).toBeNull();
    await runPush(transport, runOf(R1, "stopped"));
    expect(bubbleLi()).toBeNull();
    expect(leftLine().closest("li").className).toBe("msg-system");
    expect(timeline().querySelectorAll("li.msg")).toHaveLength(2); // never a line as the Agent
    // My next message is another question: the line does not wait under it for its reply to begin.
    await messagePush(transport, wire(A1, 3, ME_ID, "算了，先这样"));
    expect(leftLine()).toBeNull();
    cleanup();
    await openAgentChat({ messages: asked, handlers: answered(2) });
    expect(leftLine()).toBeTruthy();
  });

  it("after a reload it is by the message the reply answers: one sent since that called for nothing is under no such line", async () => {
    // (An Agent that is paused answers nothing: the stopped reply stays its latest.)
    const more = wire(A1, 3, ME_ID, "那先这样");
    await openAgentChat({ messages: [wire(A1, 1, ME_ID, "帮我查一下"), wire(A1, 2, AG1, "说到一半", { stopped: true }), more], handlers: answered(1) });
    expect(leftLine()).toBeNull();
    cleanup();
    const { transport, timers } = await openAgentChat({ messages: [wire(A1, 1, ME_ID, "帮我查一下")], handlers: answered(1) });
    expect(leftLine()).toBeTruthy();
    // Asked again (a connection lost and back): the same run, and the line stays.
    await act(async () => transport.socket.drop(1006));
    await act(async () => timers.advance(60_000));
    await flush();
    expect(leftLine()).toBeTruthy();
  });

  it("nothing more is said of a stopped reply that did say something, nor when what it answered was taken back", async () => {
    await openAgentChat({ messages: [wire(A1, 1, ME_ID, "帮我查一下"), wire(A1, 2, AG1, "说到一半", { stopped: true })], handlers: answered(1) });
    expect(leftLine()).toBeNull();
    cleanup();
    await openAgentChat({ messages: [{ ...wire(A1, 1, ME_ID, ""), removed: true, recalled: true }], handlers: answered(1) });
    expect(leftLine()).toBeNull();
    cleanup();
    await openAgentChat({ messages: [wire(A1, 1, ME_ID, "帮我查一下")], run: runOf(R1, "done") });
    expect(leftLine()).toBeNull();
  });

  it("stopping a reply that has already ended says nothing", async () => {
    const { transport } = await openAgentChat({ api: { stopRun: vi.fn(async () => Promise.reject(apiError(404, "not_found"))) } });
    await runPush(transport, runOf(R1, "running"));
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    await flush();
    expect(toastText()).toBeNull();
  });

  it("a stop that could not be sent says why and can be pressed again", async () => {
    const { transport, api } = await openAgentChat({ api: { stopRun: vi.fn(async () => Promise.reject(apiError(0, "network_error"))) } });
    await runPush(transport, runOf(R1, "running"));
    await click(within(bubbleLi()).getByRole("button", { name: "停止生成" }));
    expect(toastText()).toBe("连不上服务，请检查网络后重试。");
    expect(within(bubbleLi()).getByRole("button", { name: "停止生成" }).disabled).toBe(false);
    expect(api.stopRun).toHaveBeenCalledTimes(1);
  });

  it("a cut reply reads 已截断", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "很长的回答", { truncated: true })] });
    expect(within(storedLi(3)).getByText("已截断")).toBeTruthy();
    expect(within(storedLi(1)).queryByText("已截断")).toBeNull();
  });
});

it("the box of a chat of two names nobody to @", async () => {
  await openAgentChat();
  expect(screen.getByRole("textbox", { name: "消息内容" }).getAttribute("placeholder")).toBe("发送消息");
});

describe("the status line of a failed reply", () => {
  const tonight = new Date(2026, 10, 17, 0, 0).toISOString();
  const CASES = [
    ["provider_rejected", true, {}, "供应商拒绝了密钥，这次没有回复。改好密钥后可以重试，或换一个模型。"],
    ["provider_unavailable", true, {}, "暂时连不上模型服务，这次没有回复。可以重试。"],
    ["address_not_allowed", true, {}, "模型的接口地址不被允许，这次没有回复。改好地址后可以重试，或换一个模型。"],
    ["context_too_small", true, {}, "人设加上你的消息太长，模型放不下。缩短人设或换一个模型后，可以重试。"],
    ["busy", true, {}, "服务出了点问题，这次没有回复，也没有扣费。可以重试。"],
    ["rate_limited", true, {}, "发得太快了，请稍后重试。"],
    ["no_quota", false, { resetsAt: tonight }, "今天的免费额度和余额都已用完，免费额度将在明天 00:00 重置。"],
    ["no_quota", false, {}, "余额不足：这个模型需要余额才能使用。"],
    ["agent_paused", false, {}, "已暂停，这次没有回复。"],
    ["agent_deleted", false, {}, "已删除，这次没有回复。"],
    ["model_gone", false, {}, "这个模型不可用，换一个模型。"],
    ["content_refused", false, {}, "模型服务不接受这次的内容，所以没有回复。这些内容不会再发给这个模型，可以接着聊别的，或换一个模型。"],
    ["answer_refused", true, {}, "模型服务拦下了这次的回答，所以没有回复。可以重试，或换一个模型。"],
  ];
  for (const [code, retryable, extra, sentence] of CASES) {
    it(`${code}${extra.resetsAt ? " (free model)" : ""}: its sentence, 重试 ${retryable ? "shown" : "hidden"}, a dismiss control`, async () => {
      // (A model of my provider: the sentences that send me to my settings are mine to act on.)
      const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL } });
      await runPush(transport, runOf(R1, "failed", { error: code, retryable, ...extra }));
      expect(statusLines()).toHaveLength(1);
      const line = statusLine();
      expect(line.textContent).toContain(sentence);
      expect(within(line).queryByRole("button", { name: "重试" }) !== null).toBe(retryable);
      expect(within(line).getByRole("button", { name: "关闭提示" })).toBeTruthy();
      // Not a message: no seq, no avatar, no time, no 回复.
      expect(line.dataset.msg).toBeUndefined();
      expect(line.querySelector(".avatar, time")).toBeNull();
      expect(within(line).queryByRole("button", { name: /回复/ })).toBeNull();
      // At the end of the list.
      expect(line.nextElementSibling.getAttribute("aria-hidden")).toBe("true");
    });
  }

  it("a site model's key, address or outage is not mine to check: one sentence, and no way to my providers", async () => {
    const SITE = "站点提供的这个模型暂时用不了，请稍后重试，或换一个模型。";
    const { transport } = await openAgentChat({ agent: { model: SITE_FREE } });
    for (const [id, code] of [[R1, "provider_rejected"], [R2, "provider_unavailable"], [STRAY, "address_not_allowed"]]) {
      await runPush(transport, runOf(id, "failed", { error: code, retryable: true, asked: SITE_FREE }));
      expect(statusLines(), code).toHaveLength(1);
      expect(statusLine().textContent, code).toContain(SITE);
      expect(statusLine().textContent, code).not.toMatch(/检查密钥|检查地址/);
      expect(within(statusLine()).getByRole("button", { name: "重试" }), code).toBeTruthy();
    }
  });

  it.each([
    ["provider_rejected", true, "检查密钥"],
    ["address_not_allowed", true, "检查地址"],
    ["model_refused", false, "换一个接口"],
  ])("%s of my provider: the way to that provider's page stands on the line, and the failure is still there to try again on the way back", async (error, retryable, name) => {
    const { transport, api } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf(), providerOf(STRAY, { name: "另一家" })] });
    await runPush(transport, runOf(R1, "failed", { error, retryable, asked: PROVIDER_MODEL }));
    await click(within(statusLine()).getByRole("button", { name }));
    expect(screen.getByDisplayValue(providerOf().name)).toBeTruthy();
    // (A page of its own in the history, though my providers were not read before it opened: Back is this chat.)
    expect(window.location.pathname).toBe(`/settings/providers/${providerOf().id}`);
    await click(screen.getByRole("button", { name: /^消息/ }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    if (!retryable) return expect(statusLine()).toBeTruthy();
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    expect(api.retryRun).toHaveBeenCalledWith(A1, R1);
  });

  it("that page's own 返回 leads back to the chat, where 重试 waits", async () => {
    const failed = runOf(R1, "failed", { error: "provider_rejected", retryable: true, asked: PROVIDER_MODEL });
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()], handlers: { run: () => ({ run: failed }) } });
    await runPush(transport, failed);
    await click(within(statusLine()).getByRole("button", { name: "检查密钥" }));
    await click(screen.getByRole("button", { name: "返回" }));
    await vi.waitFor(() => expect(window.location.pathname).toBe(`/chat/${A1}`));
    await flush();
    expect(within(statusLine()).getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("refused before the run was told of any provider: my list of them, not the page of the one the Agent has now", async () => {
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()] });
    await runPush(transport, runOf(R1, "failed", { error: "provider_rejected", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "检查密钥" }));
    expect(window.location.pathname).toBe("/settings/providers");
  });

  it.each(["begun here", "begun on another page"])("a new topic %s closes it; what fails after stands", async (where) => {
    const reset = { kind: "system", system: { event: "topic_reset", actorId: ME_ID } };
    const { transport, layer } = await openAgentChat();
    await runPush(transport, runOf(R1, "failed", { error: "provider_unavailable", retryable: true }));
    expect(statusLine()).toBeTruthy();
    if (where === "begun here") await act(async () => layer.actions.resetTopic(A1));
    else await messagePush(transport, wire(A1, 3, ME_ID, "", reset));
    await flush();
    expect(statusLine()).toBeNull();
    await runPush(transport, runOf(R2, "failed", { error: "provider_unavailable", retryable: true }));
    expect(statusLine()).toBeTruthy();
    await messagePush(transport, wire(A1, 3, ME_ID, "", reset)); // (The same notice again.)
    expect(statusLine()).toBeTruthy();
  });

  it("a paused Agent answers no 重试, and a deleted one's failure is nothing to see to", async () => {
    const failed = runOf(R1, "failed", { error: "provider_rejected", retryable: true, asked: PROVIDER_MODEL });
    for (const [agent, names] of [
      [{ paused: true }, ["检查密钥", "换一个模型", "关闭提示"]],
      [{ deleted: true }, null],
    ]) {
      const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL, ...agent }, providers: [providerOf()] });
      await runPush(transport, failed);
      const line = statusLine();
      expect(line && within(line).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent.trim())).toEqual(names);
      cleanup();
    }
  });

  describe("the model that failed is not the Agent's any more", () => {
    const NOW = "当时用的模型没能回复。现在可以重试。";
    const buttons = () => within(statusLine()).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent.trim());

    it.each(["provider_unpaid", "provider_unavailable", "answer_refused"])("%s of my provider, then a site model: nothing is said of the site's, and 重试 has the message answered", async (error) => {
      const failed = runOf(R1, "failed", { error, retryable: true, asked: PROVIDER_MODEL });
      let model = PROVIDER_MODEL;
      const { transport, layer, api } = await openAgentChat({
        agent: { model },
        providers: [providerOf()],
        api: { patchAgent: vi.fn(async () => agentOf(AG1, { model: (model = SITE_FREE) })) },
        handlers: { agent: () => agentOf(AG1, { model }), run: () => ({ run: failed }) },
      });
      await runPush(transport, failed);
      expect(buttons()).toEqual(["重试", "换一个模型", "关闭提示"]);
      await act(async () => layer.actions.patchAgent(AG1, { model: SITE_FREE }));
      await flush();
      expect(statusLine().textContent).toContain(NOW);
      expect(statusLine().textContent).not.toContain("站点");
      expect(buttons()).toEqual(["重试", "关闭提示"]);
      await click(within(statusLine()).getByRole("button", { name: "重试" }));
      expect(api.retryRun).toHaveBeenCalledWith(A1, R1);
    });

    it.each([
      ["provider_rejected", ["重试", "检查密钥", "换一个模型", "关闭提示"], ["重试", "关闭提示"]],
      ["provider_unpaid", ["重试", "换一个模型", "关闭提示"], ["重试", "关闭提示"]],
    ])("%s is of the provider as a whole: another model of the same one leaves the line as it is, one of another provider does not", async (error, stands, gone) => {
      for (const [model, expected] of [
        [{ ...PROVIDER_MODEL, model: "another-model" }, stands],
        [{ ...PROVIDER_MODEL, providerId: STRAY }, gone],
      ]) {
        const { transport } = await openAgentChat({ agent: { model }, providers: [providerOf(), providerOf(STRAY, { name: "另一家" })] });
        await runPush(transport, runOf(R1, "failed", { error, retryable: true, asked: PROVIDER_MODEL }));
        expect(buttons()).toEqual(expected);
        cleanup();
      }
    });

    it("a site model that failed, then another of the site's, or one of mine: the same", async () => {
      const failed = (id) => runOf(R1, "failed", { error: "provider_unavailable", retryable: true, asked: { source: "site", ...(id ? { id } : {}) } });
      for (const [asked, model, over] of [
        [SITE_PAID.id, SITE_FREE, true],
        [SITE_FREE.id, PROVIDER_MODEL, true],
        [null, PROVIDER_MODEL, true],
        [SITE_FREE.id, SITE_FREE, false],
        // (Another of the site's stood in: which one was chosen then is not said, so the site's is spoken of as it is.)
        [null, SITE_FREE, false],
      ]) {
        const { transport } = await openAgentChat({ agent: { model }, providers: [providerOf()] });
        await runPush(transport, failed(asked));
        const text = statusLine().textContent;
        expect(text.includes(NOW), JSON.stringify([asked, model])).toBe(over);
        expect(text.includes("站点提供的这个模型暂时用不了"), JSON.stringify([asked, model])).toBe(!over);
        cleanup();
      }
    });

    it("a key refused before any call was made can only be a provider's: with a site model now, the site's is not blamed", async () => {
      const { transport } = await openAgentChat({ agent: { model: SITE_FREE } });
      await runPush(transport, runOf(R1, "failed", { error: "provider_rejected", retryable: true }));
      expect(statusLine().textContent).toContain(NOW);
      expect(statusLine().textContent).not.toContain("站点");
    });

    it("model_gone, model_refused, content_refused: once 重试 is offered the line no longer tells me to change the model I just chose", async () => {
      const { transport } = await openAgentChat({ agent: { model: SITE_FREE } });
      for (const [id, error] of [[R1, "model_gone"], [R2, "model_refused"], [STRAY, "content_refused"]]) {
        await runPush(transport, runOf(id, "failed", { error, retryable: true }));
        expect(statusLine().textContent, error).toContain(NOW);
        expect(buttons(), error).toEqual(["重试", "关闭提示"]);
      }
    });
  });

  it("a paid greeting refused for lack of balance offers the free model while allowance remains", async () => {
    await openAgentChat({
      agent: { model: SITE_PAID, persona: "" },
      messages: [],
      run: runOf(R1, "failed", { error: "no_quota", greets: true, retryable: false }),
      api: { getUsage: vi.fn(async () => usageOf()) },
    });
    await click(within(statusLine()).getByRole("button", { name: "换一个模型" }));
    expect(pickerRows().some((row) => rowName(row) === SITE_MODELS[0].label)).toBe(true);
  });

  it("no_quota keeps its notice and opens the other models with 不花点数 first", async () => {
    const local = { ...SITE_MODELS[0], id: "local", label: "本地模型", tier: "none" };
    const { transport } = await openAgentChat({ handlers: { models: () => ({ ...MODELS, siteModels: [...SITE_MODELS, local] }) } });
    await runPush(transport, runOf(R1, "failed", { error: "no_quota", retryable: true }));
    expect(statusLine().textContent).toContain("余额不足：这个模型需要余额才能使用。");
    await click(within(statusLine()).getByRole("button", { name: "换一个模型" }));
    expect(rowName(pickerRows()[0])).toBe("本地模型");
  });

  describe("points used up on a site model", () => {
    const RESETS = "2099-11-17T16:00:00.000Z";
    const spent = { free: { allowance: "10", used: "10", resetsAt: RESETS }, canStartFreeReply: false };
    const short = (extra = {}) => runOf(R1, "failed", { error: "no_quota", retryable: true, ...extra });
    const retry = () => within(statusLine()).queryByRole("button", { name: "重试" });
    const whisper = (id, detail, text = "额度用完了。") => ({ id, conversationId: A1, agentId: AG1, afterSeq: 2, kind: "allowance", text, actions: [], detail, status: "open", createdAt: "2026-11-16T04:03:00.000Z", revision: 1 });

    it("offers no 重试 that cannot work, only 查看用量与余额; it is there once there are points again", async () => {
      let usage = usageOf(spent);
      const { transport } = await openAgentChat({ api: { getUsage: vi.fn(async () => usage) } });
      await runPush(transport, short({ resetsAt: RESETS }));
      expect(retry()).toBeNull();
      expect(within(statusLine()).getByRole("button", { name: "查看用量与余额" })).toBeTruthy();
      // I look there, points were granted, and I come back.
      await click(within(statusLine()).getByRole("button", { name: "查看用量与余额" }));
      usage = usageOf({ ...spent, balance: "5", canStartFreeReply: true });
      await click(screen.getByRole("button", { name: /^消息/ }));
      await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
      expect(retry()).toBeTruthy();
      expect(statusLine().textContent).toContain("当时点数不够，这次没有回复。现在可以重试。");
      expect(within(statusLine()).queryByRole("button", { name: "查看用量与余额" })).toBeNull();
    });

    it("my own provider's model since: the line does not say that this one needs points", async () => {
      const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()], api: { getUsage: vi.fn(async () => usageOf(spent)) } });
      await runPush(transport, short());
      expect(retry()).toBeTruthy();
      expect(statusLine().textContent).toContain("当时点数不够，这次没有回复。现在可以重试。");
    });

    it("a model that takes the balance only: what is left of the free allowance does not bring 重试", async () => {
      const { transport } = await openAgentChat({ agent: { model: SITE_PAID }, api: { getUsage: vi.fn(async () => usageOf()) } });
      await runPush(transport, short());
      expect(retry()).toBeNull();
    });

    it("nor does another model that costs nothing bring it for the one that is chosen", async () => {
      const { transport } = await openAgentChat({ api: { getUsage: vi.fn(async () => usageOf({ ...spent, canStartFreeReply: true })) } });
      await runPush(transport, short({ resetsAt: RESETS }));
      expect(retry()).toBeNull();
    });

    it("not while it is not known yet, nor when it could not be read", async () => {
      const { transport } = await openAgentChat({ api: { getUsage: vi.fn(async () => Promise.reject(apiError(500, "internal"))) } });
      await runPush(transport, short({ resetsAt: RESETS }));
      expect(retry()).toBeNull();
    });

    it("is said once: the whisper that says the same is not shown beside the notice, and is back when the notice is put away; another day's stays", async () => {
      const { transport } = await openAgentChat({ api: { getUsage: vi.fn(async () => usageOf(spent)), dismissRun: vi.fn(async () => ({ run: null })) } });
      await push(transport, { type: "whisper", whisper: whisper("w-old", { resetsAt: "2026-11-01T16:00:00.000Z" }) });
      await push(transport, { type: "whisper", whisper: whisper("w-now", { resetsAt: RESETS }) });
      const said = () => mainText().match(/额度用完了/g)?.length ?? 0;
      expect(said()).toBe(2);
      await runPush(transport, short({ resetsAt: RESETS }));
      expect(said()).toBe(1);
      expect(statusLine().textContent).toContain("今天的免费额度和余额都已用完");
      await click(within(statusLine()).getByRole("button", { name: "关闭提示" }));
      expect(statusLines()).toHaveLength(0);
      expect(said()).toBe(2);
    });
  });

  it("no_quota links to Settings → 用量与余额", async () => {
    const { transport } = await openAgentChat({ api: { getUsage: vi.fn(() => new Promise(() => {})) } });
    await runPush(transport, runOf(R1, "failed", { error: "no_quota", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "查看用量与余额" }));
    expect(mainText()).toContain("正在读取用量…");
  });

  it("context_too_small links to the Agent's edit page", async () => {
    const { transport } = await openAgentChat({ api: { getModels: vi.fn(async () => MODELS), getUsage: vi.fn(() => new Promise(() => {})) } });
    await runPush(transport, runOf(R1, "failed", { error: "context_too_small", retryable: true }));
    // (Its sentence names another model too: the way there stands beside.)
    expect(within(statusLine()).getByRole("button", { name: "换一个模型" })).toBeTruthy();
    await click(within(statusLine()).getByRole("button", { name: "修改 Agent" }));
    expect(screen.getByLabelText("人设")).toBeTruthy();
  });

  it("model_gone, then the model is back: the Agent's push brings 重试 to the line already shown, with no reload", async () => {
    const now = { usable: false, run: runOf(R1, "failed", { error: "model_gone", retryable: false }) };
    const getRun = vi.fn(() => ({ run: now.run }));
    const { transport } = await openAgentChat({
      agent: { model: PROVIDER_MODEL, modelUsable: false },
      providers: [providerOf()],
      handlers: { agent: () => agentOf(AG1, { model: PROVIDER_MODEL, modelUsable: now.usable }), run: getRun },
    });
    await runPush(transport, now.run);
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    const asked = getRun.mock.calls.length;

    // The owner put the model back on the provider's list: the service pushes the Agent, not the run.
    now.usable = true;
    now.run = runOf(R1, "failed", { error: "model_gone", retryable: true });
    await push(transport, { type: "agent", id: AG1 });
    await flush();
    expect(getRun.mock.calls.length).toBe(asked + 1);
    expect(within(statusLine()).getByRole("button", { name: "重试" })).toBeTruthy();
    // A push that changes nothing of it asks for nothing more.
    await push(transport, { type: "agent", id: AG1 });
    await flush();
    expect(getRun.mock.calls.length).toBe(asked + 1);
  });

  // (Both models are there to call, so nothing about the Agent says that its failed reply can be tried now: the run itself has to be read.)
  it.each(["model_refused", "model_gone"])("%s, then I give it another model here: 重试 comes to the line already shown", async (error) => {
    const other = { source: "provider", providerId: P1, model: "plain" };
    const now = { model: PROVIDER_MODEL, run: runOf(R1, "failed", { error, retryable: false }) };
    const record = () => agentOf(AG1, { model: now.model, modelUsable: now.model === other || error === "model_refused" });
    const patchAgent = vi.fn(async () => {
      now.model = other;
      now.run = runOf(R1, "failed", { error, retryable: true });
      return record();
    });
    const { transport, layer } = await openAgentChat({
      agent: { model: PROVIDER_MODEL, modelUsable: error === "model_refused" },
      providers: [providerOf()],
      api: { patchAgent },
      handlers: { agent: record, run: () => ({ run: now.run }) },
    });
    await runPush(transport, now.run);
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    // My change is answered first; the push that follows it finds the same Agent held already.
    await act(async () => layer.actions.patchAgent(AG1, { model: other }));
    await push(transport, { type: "agent", id: AG1 });
    await flush();
    expect(within(statusLine()).getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it.each([
    ["provider_rejected", true, "检查密钥"],
    ["provider_unpaid", true],
    ["provider_unavailable", true],
    ["address_not_allowed", true, "检查地址"],
    ["model_refused", false, "换一个接口"],
    ["answer_refused", true],
  ])("%s: its model refuses or is away, so 换一个模型 stands beside 重试 (when there is one) and opens the model menu right here", async (error, retryable, there) => {
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()] });
    await runPush(transport, runOf(R1, "failed", { error, retryable }));
    const names = within(statusLine()).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent.trim());
    expect(names).toEqual([...(retryable ? ["重试"] : []), ...(there ? [there] : []), "换一个模型", "关闭提示"]);
    await click(within(statusLine()).getByRole("button", { name: "换一个模型" }));
    expect(pickerList()).toBeTruthy();
  });

  it.each(["took_too_long", "thinking_exhausted", "picture_not_made", "busy", "rate_limited"])("%s is no refusal of the model's: no 换一个模型", async (error) => {
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()] });
    await runPush(transport, runOf(R1, "failed", { error, retryable: true }));
    expect(within(statusLine()).queryByRole("button", { name: "换一个模型" })).toBeNull();
  });

  it("model_gone offers 换一个模型 and no 重试: it opens the header's model switch, right here", async () => {
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL, modelUsable: false }, providers: [providerOf()] });
    await runPush(transport, runOf(R1, "failed", { error: "model_gone", retryable: false }));
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    expect(within(statusLine()).queryByRole("button", { name: "修改 Agent" })).toBeNull();
    await click(within(statusLine()).getByRole("button", { name: "换一个模型" }));
    expect(pickerList()).toBeTruthy();
    const header = document.querySelector(".chat-head .chat-title p");
    expect(within(header).getByRole("button", { name: /^模型：/ }).getAttribute("aria-expanded")).toBe("true");
    // Still the conversation: no form opened.
    expect(screen.queryByLabelText("人设")).toBeNull();
  });

  it("content_refused offers another model; once the Agent has one, 重试 in its place", async () => {
    const { transport } = await openAgentChat({ agent: { model: PROVIDER_MODEL }, providers: [providerOf()] });
    await runPush(transport, runOf(R1, "failed", { error: "content_refused", retryable: false }));
    await click(within(statusLine()).getByRole("button", { name: "换一个模型" }));
    expect(pickerList()).toBeTruthy();
    await runPush(transport, runOf(R1, "failed", { error: "content_refused", retryable: true }));
    expect(within(statusLine()).getByRole("button", { name: "重试" })).toBeTruthy();
    for (const name of ["开始新话题", "换一个模型"]) expect(within(statusLine()).queryByRole("button", { name }), name).toBeNull();
  });

  it("content_refused offers a new topic, asked about first as everywhere", async () => {
    const { transport, api } = await openAgentChat();
    await runPush(transport, runOf(R1, "failed", { error: "content_refused", retryable: false }));
    await click(within(statusLine()).getByRole("button", { name: "开始新话题" }));
    expect(api.resetTopic).not.toHaveBeenCalled();
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "开始新话题" }));
    expect(api.resetTopic).toHaveBeenCalledWith(A1);
  });

  it("a cancelled reply shows nothing", async () => {
    const { transport } = await openAgentChat();
    for (const [id, error] of [
      [R1, "agent_paused"],
      [R2, "agent_deleted"],
      [STRAY, undefined],
    ]) {
      await runPush(transport, runOf(id, "cancelled", error ? { error } : {}));
      expect(statusLines()).toHaveLength(0);
      expect(bubbleLi()).toBeNull();
    }
  });

  it("the same failure from a push and from GET …/run is one line", async () => {
    const failed = runOf(R1, "failed", { error: "busy", retryable: true });
    const { transport } = await openAgentChat({ run: failed });
    expect(statusLines()).toHaveLength(1);
    await runPush(transport, failed);
    expect(statusLines()).toHaveLength(1);
  });

  it("dismissing calls dismissRun and hides the line", async () => {
    const { transport, api } = await openAgentChat();
    await runPush(transport, runOf(R1, "failed", { error: "busy", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "关闭提示" }));
    expect(api.dismissRun).toHaveBeenCalledWith(A1);
    expect(statusLines()).toHaveLength(0);
  });

  it("重试 starts the new reply in place of the line", async () => {
    const { transport, api } = await openAgentChat();
    await runPush(transport, runOf(R1, "failed", { error: "busy", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    expect(api.retryRun).toHaveBeenCalledWith(A1, R1);
    expect(statusLines()).toHaveLength(0);
    expect(bubbleText()).toContain("正在回复…");
  });

  it("a retry refused because a reply is already going says nothing (that reply shows as it comes)", async () => {
    const busy = deferred();
    const { transport } = await openAgentChat({ api: { retryRun: vi.fn(() => busy.promise) } });
    await runPush(transport, runOf(R1, "failed", { error: "busy", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    expect(within(statusLine()).getByRole("button", { name: "重试" }).disabled).toBe(true);
    await act(async () => busy.reject(apiError(409, "busy_run")));
    await flush();
    expect(toastText()).toBeNull();
    expect(mainText()).not.toContain("正在回复中，请等");
    await runPush(transport, runOf(R2, "running"));
    expect(statusLines()).toHaveLength(0);
    expect(bubbleText()).toContain("正在回复…");
  });

  it("nothing left to retry (409 nothing_to_retry: its calls refused since, or retried already): the failure line goes quietly, with no text (T2 fix 2, R6)", async () => {
    const retryRun = vi.fn(async () => Promise.reject(apiError(409, "nothing_to_retry")));
    const { transport } = await openAgentChat({ api: { retryRun } });
    await runPush(transport, runOf(R1, "failed", { error: "busy", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    await flush();
    // The failure it rendered, by its id.
    expect(retryRun).toHaveBeenCalledWith(A1, R1);
    expect(statusLines()).toHaveLength(0);
    expect(toastText()).toBeNull();
    expect(mainText()).not.toContain("现在没有可以重试的回复");
  });

  it("a retry refused because a new topic began on another device: the line goes, and a toast says why and what to do", async () => {
    const retryRun = vi.fn(async () => Promise.reject(apiError(409, "nothing_to_retry", "new_topic")));
    const { transport } = await openAgentChat({ api: { retryRun } });
    await runPush(transport, runOf(R1, "failed", { error: "busy", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    await flush();
    expect(statusLines()).toHaveLength(0);
    expect(toastText()).toBe("已经开始了新话题，之前的回复不能再重试。想接着问，就再发一次。");
  });

  it("a retry over the reply limit (429) says why in the line, not in a toast", async () => {

    const { transport } = await openAgentChat({ api: { retryRun: vi.fn(async () => Promise.reject(apiError(429, "rate_limited"))) } });
    await runPush(transport, runOf(R1, "failed", { error: "rate_limited", retryable: true }));
    await click(within(statusLine()).getByRole("button", { name: "重试" }));
    expect(statusLine().textContent).toContain("回复太频繁了，请稍等一分钟再试。");
    expect(within(statusLine()).getByRole("button", { name: "重试" }).disabled).toBe(false);
    expect(toastText()).toBeNull();
  });
});

describe("an Agent without a model", () => {
  const NOTICE = "还没有给小助手选模型，现在收到消息不会回复。";

  it("says over the box that no reply will come, with the way to choose one right there", async () => {
    await openAgentChat({ agent: { model: null } });
    const notice = screen.getByText(NOTICE).closest(".notice");
    expect(notice.compareDocumentPosition(document.querySelector(".composer")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(input().disabled).toBe(false);
    await click(within(notice).getByRole("button", { name: "选一个模型" }));
    expect(screen.getAllByText("小模型").length).toBeGreaterThan(0);
  });

  it("says nothing of one that has a model, nor of a paused one: that notice is said instead", async () => {
    await openAgentChat();
    expect(mainText()).not.toContain("选模型，");
    cleanup();
    await openAgentChat({ agent: { model: null, paused: true } });
    expect(screen.getByText(PAUSE_TEXT)).toBeTruthy();
    expect(mainText()).not.toContain(NOTICE);
  });
});

describe("a paused or deleted Agent", () => {
  it("paused: the pause notice sits above a composer that still sends", async () => {
    const { api } = await openAgentChat({ agent: { paused: true } });
    const pause = screen.getByText(PAUSE_TEXT);
    const composer = document.querySelector(".composer");
    expect(pause.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(pause.compareDocumentPosition(timeline()) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(input().disabled).toBe(false);
    fireEvent.change(input(), { target: { value: "你还在吗" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("paused: its row in the list says so, and 恢复 is right there: pressed, the notice is gone and the row says Agent again; refused, it stays and says why", async () => {
    let refuse = true;
    const { api } = await openAgentChat({
      agent: { paused: true },
      api: {
        resumeAgent: vi.fn(async () => {
          if (refuse) throw apiError(429, "rate_limited");
          return agentOf(AG1, { paused: false });
        }),
      },
    });
    const tags = () => [...document.querySelectorAll(".list-col .row.active .tag")].map((t) => t.textContent);
    const button = () => within(screen.getByText(PAUSE_TEXT).closest(".notice")).getByRole("button", { name: "恢复" });
    expect(tags()).toEqual(["已暂停"]);
    await click(button());
    expect(api.resumeAgent).toHaveBeenCalledWith(AG1);
    expect(toastText()).toMatch(/频繁|太快|稍/);
    expect(button().disabled).toBe(false);
    refuse = false;
    await click(button());
    expect(screen.queryByText(PAUSE_TEXT)).toBeNull();
    expect(tags()).toEqual(["Agent"]);
  });

  it("deleted: the frozen style with its sentence; nothing can be sent; the history stays", async () => {
    await openAgentChat({ agent: { deleted: true } });
    expect(document.querySelector(".chat > .notice").textContent).toContain(DELETED_TEXT);
    // The reason is said once, by the notice; the composer offers nothing at all (no tools, no box, no send, no second sentence).
    expect(document.querySelector(".composer")).toBeNull();
    expect(screen.queryByLabelText("消息内容")).toBeNull();
    expect(screen.queryByRole("button", { name: "发送文件" })).toBeNull();
    expect(within(document.querySelector("section.chat")).getAllByText(DELETED_TEXT)).toHaveLength(1);
    expect(document.querySelector(".msg-action")).toBeNull(); // 回复 would quote into nothing
    expect(storedLi(1)).not.toBeNull();
    expect(mainText()).not.toContain(PAUSE_TEXT);
  });
});

describe("a new topic", () => {
  const openDetails = () => click(screen.getByRole("button", { name: "会话资料" }));

  it("the details panel asks first, then the notice shows as a 新话题 divider", async () => {
    const { api } = await openAgentChat();
    await openDetails();
    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "开始新话题" }));
    expect(dialog().textContent).toContain("之前的对话不会再发给小助手，聊天记录仍然保留。");
    await click(within(dialog()).getByRole("button", { name: "取消" }));
    expect(api.resetTopic).not.toHaveBeenCalled();

    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "开始新话题" }));
    await click(within(dialog()).getByRole("button", { name: "开始新话题" }));
    expect(api.resetTopic).toHaveBeenCalledWith(A1);
    expect(dialog()).toBeNull();
    const divider = storedLi(3);
    expect(divider.classList.contains("msg-divider")).toBe(true);
    expect(divider.textContent).toBe("新话题");
  });

  it("beside the list the chat's head has it too, by its icon, and asks the same; with 会话资料 open it is first there, and there alone", async () => {
    const { api } = await openAgentChat();
    const all = () => screen.getAllByRole("button", { name: "开始新话题" });
    expect(all().map((b) => [Boolean(b.closest(".chat-head")), b.textContent])).toEqual([[true, ""]]);
    await click(all()[0]);
    expect(dialog().textContent).toContain("之前的对话不会再发给小助手，聊天记录仍然保留。");
    await click(within(dialog()).getByRole("button", { name: "开始新话题" }));
    expect([api.resetTopic.mock.calls, dialog(), storedLi(3).textContent]).toEqual([[[A1]], null, "新话题"]);

    await openDetails();
    expect(all().map((b) => Boolean(b.closest(".chat-head")))).toEqual([false]);
    // The first thing that can be done there, not the last.
    const inPanel = [...document.querySelectorAll(".side-col .side-hero, .side-col .side-hero ~ *")].flatMap((part) => [...part.querySelectorAll("button, input, select, a")]);
    expect(inPanel[0]).toBe(all()[0]);
  });

  it("in one column the head has no room for it: 会话资料 has it", async () => {
    window.matchMedia = (query) => ({ matches: query === `(max-width: ${ONE_COLUMN_MAX}px)`, addEventListener() {}, removeEventListener() {} });
    try {
      await openAgentChat();
      expect(screen.queryByRole("button", { name: "开始新话题" })).toBeNull();
      await openDetails();
      expect(screen.getByRole("button", { name: "开始新话题" }).closest(".side-hero")).not.toBeNull();
    } finally {
      delete window.matchMedia;
    }
  });

  it.each([
    ["the window made narrower", (narrow) => narrow()],
    ["the panel opened", () => openDetails()],
  ])("asked from the head, %s: the question stays, and so does what follows it", async (_what, happens) => {
    const watching = new Set();
    let one = false;
    window.matchMedia = (query) => ({
      get matches() { return one && query === `(max-width: ${ONE_COLUMN_MAX}px)`; },
      addEventListener: (_event, tell) => watching.add(tell),
      removeEventListener: (_event, tell) => watching.delete(tell),
    });
    const narrow = () => act(async () => {
      one = true;
      for (const tell of [...watching]) tell();
      window.dispatchEvent(new Event("resize"));
    });
    const shown = vi.fn();
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function here() {
      shown(this.dataset?.msg);
    });
    try {
      const answer = deferred();
      const { api } = await openAgentChat({ api: { resetTopic: vi.fn(() => answer.promise) } });
      const inHead = () => within(document.querySelector(".chat-head")).queryByRole("button", { name: "开始新话题" });
      await click(inHead());
      await happens(narrow);
      expect(inHead()).toBeNull();
      await click(within(dialog()).getByRole("button", { name: "开始新话题" }));
      expect(api.resetTopic).toHaveBeenCalledWith(A1);
      answer.resolve({ message: notice(A1, 3, "Mei开始了新话题，之前的对话不再发给小助手", { event: "topic_reset", actorId: ME_ID }) });
      await elapse(60);
      expect([dialog(), document.querySelector(".side-col")]).toEqual([null, null]);
      expect(shown).toHaveBeenCalledWith("m3");
    } finally {
      delete window.matchMedia;
    }
  });

  it("the question goes with the chat: on another page it is not there, nor on coming back", async () => {
    await openAgentChat();
    await click(within(document.querySelector(".chat-head")).getByRole("button", { name: "开始新话题" }));
    expect(dialog()).not.toBeNull();
    await click(screen.getByRole("button", { name: "Agent" }));
    expect(dialog()).toBeNull();
    await click(screen.getByRole("button", { name: /^消息/ }));
    await click(document.querySelector(".list-col .row-name"));
    expect([document.querySelector(".chat-head") === null, dialog()]).toEqual([false, null]);
  });

  it("then the chat is shown at it: the panel that lies over the chat on a phone is gone, and the reader scrolled up is taken there", async () => {
    await openAgentChat();
    await openDetails();
    expect(document.querySelector(".side-col")).not.toBeNull();
    const shown = vi.fn();
    vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function here() {
      shown(this.dataset?.msg);
    });
    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "开始新话题" }));
    await click(within(dialog()).getByRole("button", { name: "开始新话题" }));
    await elapse(60);
    expect(document.querySelector(".side-col")).toBeNull();
    expect(storedLi(3).textContent).toBe("新话题");
    expect(shown).toHaveBeenCalledWith("m3");
  });

  it("a topic notice from the history is a divider too; a deleted Agent offers no new topic", async () => {
    await openAgentChat({
      agent: { deleted: true },
      messages: [...BASE, notice(A1, 3, "Mei开始了新话题，之前的对话不再发给小助手", { event: "topic_reset", actorId: ME_ID })],
    });
    expect(storedLi(3).classList.contains("msg-divider")).toBe(true);
    expect(storedLi(3).textContent).toBe("新话题");
    expect(within(document.querySelector(".chat-head")).queryByRole("button", { name: "开始新话题" })).toBeNull();
    await openDetails();
    expect(within(document.querySelector(".side-col")).queryByRole("button", { name: "开始新话题" })).toBeNull();
  });

  it("the details panel shows the Agent and leads to its detail page", async () => {
    await openAgentChat();
    await openDetails();
    const side = document.querySelector(".side-col");
    expect(side.textContent).not.toMatch(/任务|设备|好友|拉黑/);
    // (In words a person who never read the design understands: what the Agent cannot see, by its name.)
    expect(side.textContent).toContain("小助手看不到小助手不在的会话");
    expect(side.textContent).not.toMatch(/不随关系获得|发言成员/);
    expect(within(side).getByRole("heading", { name: "成员" })).toBeTruthy();
    expect(side.textContent).toContain("谁能看到这里的消息");
    // (Its member row does not say 主人：你 either: in my own chat with my own Agent it is true of everything.)
    expect(side.textContent).not.toContain("主人");
    expect(side.textContent).not.toMatch(/文件夹|电脑/);
    await click(within(side).getByRole("button", { name: "管理这个 Agent" }));
    expect(document.querySelector(".main-col .eyebrow").textContent).toBe("我的 Agent");
    expect(document.querySelector(".main-col h2").textContent).toContain("小助手");
  });
});

describe("the proposal card", () => {
  const LONG = Array.from({ length: 12 }, (_, i) => `第${i + 1}行：你是一位耐心的旅行规划师。`).join("\n");
  const proposed = (status, fields = {}) =>
    wire(A1, 3, AG1, "", {
      proposal: { id: PID, status, persona: "你是一位耐心的旅行规划师。", intro: "帮你规划旅行", field: "旅行", ...fields },
    });
  const card = () => storedLi(3).querySelector(".proposal-card");
  const cardButton = (name) => within(card()).queryByRole("button", { name });

  it("open: the persona, 简介 and 擅长领域, and 确认 / 修改后确认 / 放弃", async () => {
    await openAgentChat({ messages: [...BASE, proposed("open")] });
    expect(card().textContent).toContain("你是一位耐心的旅行规划师。");
    expect(card().textContent).toContain("帮你规划旅行");
    expect(card().textContent).toContain("旅行");
    for (const name of ["确认", "修改后确认", "放弃"]) expect(cardButton(name)).not.toBeNull();
  });

  // The set-up's proposal (user test of 2026-12-04): what the Agent learned about me is a list of its own, 关于你, never the persona.
  const ABOUT = ["在一家书店工作", "喜欢喝乌龙茶"];
  const aboutList = () => within(card()).queryByRole("list", { name: "关于你" });

  it("open with a 称呼 and 关于你: the 称呼, the list item by item, where the items go, and 确认 / 修改后确认 / 放弃", async () => {
    await openAgentChat({ messages: [...BASE, proposed("open", { appellation: "阿青", about: ABOUT })] });
    expect(card().textContent).toContain("小助手怎么称呼你");
    expect(card().textContent).toContain("阿青");
    expect(within(aboutList()).getAllByRole("listitem").map((li) => li.textContent)).toEqual(ABOUT);
    expect(card().textContent).toContain("确认后，这几条会记进你的「关于我」。");
    for (const name of ["确认", "修改后确认", "放弃"]) expect(cardButton(name)).not.toBeNull();
  });

  it("with the shared 关于我 off the card says the items go to the Agent's own notes; without 关于你 (memory off) there is no list", async () => {
    await openAgentChat({ agent: { sharedNotes: false }, messages: [...BASE, proposed("open", { about: ABOUT })] });
    expect(card().textContent).toContain("确认后，这几条会记进小助手自己的记忆。");
    cleanup();
    await openAgentChat({ messages: [...BASE, proposed("open")] });
    expect(aboutList()).toBeNull();
    expect(card().textContent).not.toContain("关于你");
    expect(card().textContent).not.toContain("怎么称呼你");
  });

  it("a decided card keeps its list, says nothing of where it goes, and offers nothing to press", async () => {
    await openAgentChat({ messages: [...BASE, proposed("confirmed", { about: ABOUT })] });
    expect(within(aboutList()).getAllByRole("listitem")).toHaveLength(2);
    expect(card().textContent).not.toContain("确认后，这几条");
    for (const name of ["确认", "修改后确认", "放弃"]) expect(cardButton(name)).toBeNull();
  });

  // Fix round (reviews #7, #8): a confirmed card names what was not written, and the 称呼 kept from the profile.
  it("a confirmed card names each 关于你 item that was not written, and why (the writer refuses it; no room left)", async () => {
    await openAgentChat({
      messages: [...BASE, proposed("confirmed", { about: ["我在 example.org 发文章", ...ABOUT], notKept: [{ text: "我在 example.org 发文章", why: "rule" }, { text: ABOUT[1], why: "full" }] })],
    });
    expect(card().textContent).toContain("没有记下：「我在 example.org 发文章」（这类内容不会自动记进笔记）");
    expect(card().textContent).toContain(`没有记下：「${ABOUT[1]}」（「关于我」已经记满了）`);
    cleanup();
    await openAgentChat({ agent: { sharedNotes: false }, messages: [...BASE, proposed("confirmed", { about: ABOUT, notKept: [{ text: ABOUT[0], why: "full" }] })] });
    expect(card().textContent).toContain(`没有记下：「${ABOUT[0]}」（小助手自己的记忆已经记满了）`);
    cleanup();
    await openAgentChat({ messages: [...BASE, proposed("confirmed", { about: ABOUT })] });
    expect(card().textContent).not.toContain("没有记下");
  });

  it("a confirmed card whose 称呼 the profile kept says so: the kept one, and that the card's was not used", async () => {
    await openAgentChat({ messages: [...BASE, proposed("confirmed", { appellation: "阿青", keptAppellation: "老师" })] });
    expect(card().textContent).toContain("小助手怎么称呼你老师");
    expect(card().textContent).toContain("保留了你在资料里设的称呼，没有改成「阿青」。");
  });

  it("修改后确认: I edit an item, remove one and clear the 称呼 — exactly that is sent; all removed sends an empty list", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open", { appellation: "阿青", about: ABOUT })] });
    await click(cardButton("修改后确认"));
    const editor = within(dialog());
    expect(editor.getByLabelText("小助手怎么称呼你").value).toBe("阿青");
    expect(editor.getByLabelText("关于你第 1 条").value).toBe(ABOUT[0]);
    fireEvent.change(editor.getByLabelText("关于你第 1 条"), { target: { value: "在一家旧书店工作" } });
    await click(editor.getByRole("button", { name: "删除关于你第 2 条" }));
    expect(editor.queryByLabelText("关于你第 2 条")).toBeNull();
    fireEvent.change(editor.getByLabelText("小助手怎么称呼你"), { target: { value: " " } });
    await click(editor.getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).toHaveBeenCalledWith(AG1, PID, { appellation: null, about: ["在一家旧书店工作"] });
    expect(dialog()).toBeNull();

    cleanup();
    const again = await openAgentChat({ messages: [...BASE, proposed("open", { about: ABOUT })] });
    await click(cardButton("修改后确认"));
    await click(within(dialog()).getByRole("button", { name: "删除关于你第 1 条" }));
    await click(within(dialog()).getByRole("button", { name: "删除关于你第 1 条" }));
    expect(dialog().textContent).toContain("都删掉了：确认后不会记下任何一条。");
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(again.api.confirmProposal).toHaveBeenCalledWith(AG1, PID, { about: [] });
  });

  it("修改后确认 unchanged sends no edits; an item over 100 characters or a 称呼 over 20 is said and nothing is sent", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open", { appellation: "阿青", about: ABOUT })] });
    await click(cardButton("修改后确认"));
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).toHaveBeenCalledWith(AG1, PID, {});
    cleanup();
    const again = await openAgentChat({ messages: [...BASE, proposed("open", { appellation: "阿青", about: ABOUT })] });
    await click(cardButton("修改后确认"));
    fireEvent.change(within(dialog()).getByLabelText("关于你第 1 条"), { target: { value: "长".repeat(101) } });
    fireEvent.change(within(dialog()).getByLabelText("小助手怎么称呼你"), { target: { value: "称".repeat(21) } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(again.api.confirmProposal).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain("每一条不超过 100 个字");
    expect(dialog().textContent).toContain("称呼不超过 20 个字");
  });

  it("放弃 on a card with 关于你 discards it and confirms nothing", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open", { about: ABOUT })] });
    await click(cardButton("放弃"));
    expect(api.discardProposal).toHaveBeenCalledWith(AG1, PID);
    expect(api.confirmProposal).not.toHaveBeenCalled();
    expect(card().textContent).toContain("已放弃");
  });

  for (const [status, text] of [
    ["confirmed", "已采用"],
    ["discarded", "已放弃"],
    ["superseded", "已被新的提议取代"],
    ["stale", "配置已变更，请重新生成提议"],
  ]) {
    it(`${status}: reads ${text}, with nothing to press`, async () => {
      await openAgentChat({ messages: [...BASE, proposed(status)] });
      expect(card().textContent).toContain(text);
      for (const name of ["确认", "修改后确认", "放弃"]) expect(cardButton(name)).toBeNull();
    });
  }

  it("a reply that is only a proposal (no text: the service puts no sentence in the Agent's mouth) shows the card alone, no empty bubble", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "", { proposal: { id: PID, status: "open", persona: "你是一位耐心的旅行规划师。" } })] });
    expect(card().textContent).toContain("你是一位耐心的旅行规划师。");
    expect(storedLi(3).querySelector(".bubble")).toBeNull();
    expect(card().querySelector(".card-head strong").textContent).toBe("小助手的新设定（确认后生效）");
    expect(cardButton("确认")).not.toBeNull();
  });

  it("a reply that is only a proposal opens its menu from the card (long-press, right-click), its time in full at the top", async () => {
    await openAgentChat({ messages: [...BASE, wire(A1, 3, AG1, "", { proposal: { id: PID, status: "open", persona: "你是一位耐心的旅行规划师。" } })] });
    fireEvent.contextMenu(card().querySelector(".card-head"));
    await flush();
    const menu = screen.getByRole("menu", { name: "消息操作" });
    expect(menu.querySelector(".bubble-menu-note").textContent).toBe(storedLi(3).querySelector(".msg-main").title);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["回复", "选择文字", "举报"]);
  });

  it("a quote of a proposal-only reply, and the chip while replying to one, say [新设定] instead of nothing", async () => {
    const only = wire(A1, 3, AG1, "", { proposal: { id: PID, status: "open", persona: "你是一位耐心的旅行规划师。" } });
    const quoting = wire(A1, 4, ME_ID, "这个好", { replyTo: { seq: 3, visible: true, senderId: AG1, text: "", kind: "text" } });
    await openAgentChat({ messages: [...BASE, only, quoting] });
    expect(storedLi(4).querySelector("blockquote").textContent).toContain("[新设定]");
  });

  it("a deleted Agent's open proposal can no longer be decided", async () => {
    await openAgentChat({ agent: { deleted: true }, messages: [...BASE, proposed("open")] });
    expect(card().textContent).toContain("未确认");
    expect(card().textContent).not.toContain("待你确认");
    for (const name of ["确认", "修改后确认", "放弃"]) expect(cardButton(name)).toBeNull();
  });

  it("a proposal without 简介 or 擅长领域 shows neither", async () => {
    await openAgentChat({ messages: [...BASE, proposed("open", { intro: undefined, field: undefined })] });
    expect(card().textContent).not.toContain("简介");
    expect(card().textContent).not.toContain("擅长领域");
  });

  it("a long persona is folded beyond a few lines and can be opened", async () => {
    await openAgentChat({ messages: [...BASE, proposed("open", { persona: LONG })] });
    expect(card().textContent).not.toContain("第12行");
    const more = cardButton("展开全部");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await click(more);
    expect(card().textContent).toContain("第12行");
    expect(cardButton("收起").getAttribute("aria-expanded")).toBe("true");
    // Opened, it grows into sight.
    await click(cardButton("收起"));
    expect(await openInChat(cardButton("展开全部"), 800, true)).toBe(112);
  });

  it("确认 confirms the proposal as it is, and the card reads 已采用", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open")] });
    await click(cardButton("确认"));
    expect(api.confirmProposal).toHaveBeenCalledTimes(1);
    expect(api.confirmProposal.mock.calls[0].slice(0, 2)).toEqual([AG1, PID]);
    expect(api.confirmProposal.mock.calls[0][2]).toBeUndefined();
    expect(card().textContent).toContain("已采用");
    // Where to change the settings is the card's to say, in the interface's words.
    expect(card().querySelector(".proposal-in-effect").textContent).toMatch(/已生效。以后可以在.+的「资料」里点「编辑」修改。/);
    expect(cardButton("确认")).toBeNull();
  });

  it("修改后确认's editor keeps the modal contract: the page inert, focus in, Esc closes it and the focus is back on 修改后确认", async () => {
    await openAgentChat({ messages: [...BASE, proposed("open")] });
    const opener = cardButton("修改后确认");
    opener.focus();
    await click(opener);
    const app = document.querySelector(".app").closest("body > *");
    expect(app.hasAttribute("inert")).toBe(true);
    expect(dialog().contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
    expect(dialog()).toBeNull();
    expect(app.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(cardButton("修改后确认"));
  });

  it("修改后确认 opens the text in an editor and confirms with the values I changed, only those", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open")] });
    await click(cardButton("修改后确认"));
    const editor = within(dialog());
    expect(editor.getByLabelText("人设").value).toBe("你是一位耐心的旅行规划师。");
    expect(editor.getByLabelText("擅长领域").value).toBe("旅行");
    fireEvent.change(editor.getByLabelText("人设"), { target: { value: "你是一位细心的旅行规划师。" } });
    fireEvent.change(editor.getByLabelText("简介"), { target: { value: "规划你的下一次旅行" } });
    await click(editor.getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).toHaveBeenCalledWith(AG1, PID, { persona: "你是一位细心的旅行规划师。", intro: "规划你的下一次旅行" });
    expect(dialog()).toBeNull();
    expect(card().textContent).toContain("已采用");
  });

  it("an editor confirmed unchanged sends no edits (white space around the persona is no change)", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open")] });
    await click(cardButton("修改后确认"));
    fireEvent.change(within(dialog()).getByLabelText("人设"), { target: { value: "  你是一位耐心的旅行规划师。\n" } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).toHaveBeenCalledWith(AG1, PID, {});
  });

  it("an over-long 简介 the Agent proposed does not block a confirm that changes only the persona", async () => {
    const long = "很".repeat(41);
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open", { intro: long })] });
    await click(cardButton("修改后确认"));
    fireEvent.change(within(dialog()).getByLabelText("人设"), { target: { value: "新的人格" } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).toHaveBeenCalledWith(AG1, PID, { persona: "新的人格" });
    // Changed, it is checked like any value I write.
    cleanup();
    const again = await openAgentChat({ messages: [...BASE, proposed("open", { intro: long })] });
    await click(cardButton("修改后确认"));
    fireEvent.change(within(dialog()).getByLabelText("简介"), { target: { value: `${long}了` } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(again.api.confirmProposal).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain("简介不超过 40 个字");
  });

  it("while the editor's confirm is on its way, the card's 确认 and 放弃 wait too", async () => {
    const answer = deferred();
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open")], api: { confirmProposal: vi.fn(() => answer.promise) } });
    await click(cardButton("修改后确认"));
    fireEvent.change(within(dialog()).getByLabelText("人设"), { target: { value: "新的人格" } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    const actionsRow = within(card().querySelector(".card-actions"));
    for (const name of ["确认", "修改后确认", "放弃"]) expect(actionsRow.getByRole("button", { name }).disabled, name).toBe(true);
    expect(within(dialog()).getByRole("button", { name: "处理中…" }).disabled).toBe(true);
    await act(async () => answer.resolve(agentOf(AG1, { model: SITE_FREE, persona: "新的人格", personaVersion: 2 })));
    await flush();
    expect(api.confirmProposal).toHaveBeenCalledTimes(1);
    expect(card().textContent).toContain("已采用");
  });

  it("while the card's 确认 is on its way, 修改后确认 and 放弃 wait too", async () => {
    const answer = deferred();
    await openAgentChat({ messages: [...BASE, proposed("open")], api: { confirmProposal: vi.fn(() => answer.promise) } });
    await click(cardButton("确认"));
    for (const name of ["处理中…", "修改后确认", "放弃"]) expect(cardButton(name).disabled, name).toBe(true);
    await act(async () => answer.resolve(agentOf(AG1, { model: SITE_FREE, persona: "x", personaVersion: 2 })));
    await flush();
  });

  it("the editor refuses an empty persona and sends nothing", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open", { intro: undefined, field: undefined })] });
    await click(cardButton("修改后确认"));
    expect(within(dialog()).queryByLabelText("简介")).toBeNull();
    fireEvent.change(within(dialog()).getByLabelText("人设"), { target: { value: "   " } });
    await click(within(dialog()).getByRole("button", { name: "确认" }));
    expect(api.confirmProposal).not.toHaveBeenCalled();
    expect(dialog().textContent).toContain("人设不能为空");
  });

  it("放弃 discards it, and the card reads 已放弃", async () => {
    const { api } = await openAgentChat({ messages: [...BASE, proposed("open")] });
    await click(cardButton("放弃"));
    expect(api.discardProposal).toHaveBeenCalledWith(AG1, PID);
    expect(card().textContent).toContain("已放弃");
  });

  it("a confirm refused as stale fetches the card again and ends in the stale card, with no toast", async () => {
    const { api, transport } = await openAgentChat({
      messages: [...BASE, proposed("open")],
      api: { confirmProposal: vi.fn(async () => Promise.reject(apiError(409, "stale_proposal"))) },
      handlers: { message: () => ({ message: proposed("stale"), principals: [] }) },
    });
    await click(cardButton("确认"));
    await flush();
    expect(api.confirmProposal).toHaveBeenCalledTimes(1);
    expect(transport.agentLog).toContainEqual(["message", A1, 3]);
    expect(card().textContent).toContain("配置已变更，请重新生成提议");
    expect(cardButton("确认")).toBeNull();
    expect(toastText()).toBeNull();
  });

  it("while the card is not fetched again yet, the refusal's sentence is on the card", async () => {
    const hold = deferred();
    await openAgentChat({
      messages: [...BASE, proposed("open")],
      api: { confirmProposal: vi.fn(async () => Promise.reject(apiError(409, "stale_proposal"))) },
      handlers: { message: () => hold.promise },
    });
    await click(cardButton("确认"));
    expect(card().textContent).toContain("这份提议已失效，请让 Agent 重新生成一份。");
    await act(async () => hold.resolve({ message: proposed("superseded"), principals: [] }));
    await flush();
    expect(card().textContent).toContain("已被新的提议取代");
    expect(card().textContent).not.toContain("这份提议已失效");
  });
});

describe("the image hint", () => {
  const pick = async (files) => {
    fireEvent.change(screen.getByLabelText("选择图片或视频"), { target: { files } });
    await flush();
  };
  const hint = () => screen.queryByText(IMAGE_HINT);

  it("shows when an image is picked for a model that cannot see images", async () => {
    await openAgentChat({ agent: { model: SITE_FREE } });
    expect(hint()).toBeNull();
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(hint()).not.toBeNull();
    expect(hint().closest(".composer")).not.toBeNull();
  });

  it("shows for a pasted image too, never for a file that is not an image", async () => {
    await openAgentChat({ agent: { model: SITE_FREE } });
    fireEvent.paste(input(), { clipboardData: { files: [fakeFile("note.txt", 5, "text/plain")], getData: () => "" } });
    await flush();
    expect(hint()).toBeNull();
    fireEvent.paste(input(), { clipboardData: { files: [fakeFile("shot.png", 5, "image/png")], getData: () => "" } });
    await flush();
    expect(hint()).not.toBeNull();
  });

  it("does not show for a model that sees images, or with no model chosen", async () => {
    await openAgentChat({ agent: { model: SITE_PAID } });
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(hint()).toBeNull();
    cleanup();
    await openAgentChat({ agent: { model: null } });
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(hint()).toBeNull();
  });

  // (Design 2026-12-01 §5: a picked image waits as a chip until 发送 — its upload settling sends nothing — and the hint shows for as
  // long as a staged image waits.)
  it("stays while the staged image waits, uploaded or refused; goes once it is sent (发送) or removed (×)", async () => {
    const image = { id: "00000000-0000-4000-8000-00000000f001", name: "a.png", size: 5, inline: true };
    let upload = deferred();
    const sendMessage = vi.fn(async () => ({ message: wire(A1, 3, ME_ID, "", { kind: "file", attachment: image }), duplicate: false }));
    await openAgentChat({ agent: { model: SITE_FREE }, api: { uploadAttachment: vi.fn(() => upload.promise), sendMessage } });
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(hint()).not.toBeNull();
    await act(async () => upload.resolve(image));
    await flush();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(hint()).not.toBeNull();
    await click(screen.getByRole("button", { name: "发送" }));
    await flush();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(hint()).toBeNull();

    upload = deferred();
    await pick([fakeFile("b.png", 5, "image/png")]);
    expect(hint()).not.toBeNull();
    await act(async () => upload.reject(apiError(415, "unsupported_media_type")));
    await flush();
    expect(hint()).not.toBeNull();
    await click(screen.getByRole("button", { name: "移除 b.png" }));
    expect(hint()).toBeNull();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("is not shown in another conversation, and comes back with this one while its image is still staged", async () => {
    await openAgentChat({ agent: { model: SITE_FREE }, extra: [direct(D1, ANN)] });
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(hint()).not.toBeNull();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(hint()).toBeNull();
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(hint()).not.toBeNull();
  });

  it("a provider's model is looked up in my providers", async () => {
    const { api } = await openAgentChat({ agent: { model: { source: "provider", providerId: P1, model: "gpt-x" } }, providers: [providerOf()] });
    await pick([fakeFile("a.png", 5, "image/png")]);
    expect(api.listProviders).toHaveBeenCalled();
    expect(hint()).not.toBeNull();
  });
});

describe("scrolling", () => {
  /**
   * Gives the message list a layout jsdom lacks: `height` px of content (3000; `list.grow(px)` changes it) in a 600 px
   * box, scrolled to `scrollTop` (set beyond the end, it stops at the end, as a browser's does); `list.heightReads`
   * counts the reads of its scrollHeight.
   */
  function tallList(scrollTop, height = 3000) {
    const list = timeline();
    let top = scrollTop;
    let content = height;
    const end = () => content - 600;
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = Math.max(0, Math.min(v, end()))) });
    Object.defineProperty(list, "scrollHeight", {
      configurable: true,
      get: () => {
        list.heightReads += 1;
        return content;
      },
    });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 600 });
    list.heightReads = 0;
    list.grow = (px) => {
      content += px;
      top = Math.min(top, end());
    };
    return list;
  }
  /** The person scrolls the list to `top` (from where it is). */
  const scrollTo = (list, top) => {
    list.scrollTop = top;
    fireEvent.scroll(list);
  };

  /** The list at its end, then a reply running in it. */
  async function streaming() {
    const app = await openAgentChat();
    const list = tallList(2400);
    fireEvent.scroll(list);
    await runPush(app.transport, runOf(R1, "running"));
    return { ...app, list };
  }

  it("follows the streaming bubble only while the list is at the bottom", async () => {
    const { transport, list } = await streaming();
    scrollTo(list, 1000);
    list.grow(100);
    await deltaPush(transport, { text: "第一段" });
    expect(list.scrollTop).toBe(1000);
    scrollTo(list, 2500); // back at the end
    list.grow(100);
    await deltaPush(transport, { text: "第二段" });
    expect(list.scrollTop).toBe(2600);
    list.grow(100);
    await deltaPush(transport, { reasoning: "想" });
    expect(list.scrollTop).toBe(2700);
  });

  it("follows the bubble as it is revealed between pieces too, only while the list is at the bottom", async () => {
    const { transport, list } = await streaming();
    await deltaPush(transport, { text: "第一段".repeat(100) });
    // The bubble grows at the frames, with no piece arriving: the list stays at its end.
    list.grow(200);
    await elapse(50);
    expect(list.scrollTop).toBe(2600);
    // Scrolled up: the frames leave it where it is.
    scrollTo(list, 1000);
    list.grow(200);
    await elapse(50);
    expect(list.scrollTop).toBe(1000);
  });

  it("read from a little way up, a reply that grows takes its end more than a screen away: the way back to it is there, with no piece arriving and no scroll", async () => {
    const { transport, list } = await streaming();
    await deltaPush(transport, { text: "第一段".repeat(100) });
    scrollTo(list, 1900);
    await elapse(50);
    expect(screen.queryByRole("button", { name: "回到最新消息" })).toBeNull();
    list.grow(200);
    await elapse(50);
    expect(screen.getByRole("button", { name: "回到最新消息" })).toBeTruthy();
    expect(list.scrollTop).toBe(1900);
  });

  it("content growing under a list kept at its end never unsticks it, even when a scroll event comes meanwhile", async () => {
    const { transport, list } = await streaming();
    // Something grows 300 px before the list follows, and a scroll event comes (the browser's, for the list's own
    // last move): the person did not scroll.
    list.grow(300);
    fireEvent.scroll(list);
    await deltaPush(transport, { text: "第一段" });
    expect(list.scrollTop).toBe(2700);
  });

  it("scrolling up unsticks it, even a little (no pulling back against the person); coming back within 48 px of the end sticks it again", async () => {
    const { transport, list } = await streaming();
    scrollTo(list, 2390);
    list.grow(100);
    await deltaPush(transport, { text: "第一段" });
    expect(list.scrollTop).toBe(2390);
    // Scrolling down to 40 px from the end (2500 now): stuck again.
    scrollTo(list, 2460);
    list.grow(100);
    await deltaPush(transport, { text: "第二段" });
    expect(list.scrollTop).toBe(2600);
  });

  it("a bubble finishing after its stored message came: the swap keeps a list at its end there, and a scrolled-up list where it was", async () => {
    const { transport, list } = await streaming();
    await deltaPush(transport, { text: "第一段".repeat(200) });
    await elapse(50);
    await messagePush(transport, wire(A1, 3, AG1, "第一段".repeat(200)));
    expect(bubbleLi()).not.toBeNull();
    list.grow(150); // (the stored reply is taller than the bubble was)
    await elapse(REVEAL_FINISH_MS + 100);
    expect(bubbleLi()).toBeNull();
    expect(list.scrollTop).toBe(2550);

    cleanup();
    const again = await streaming();
    await deltaPush(again.transport, { text: "第一段".repeat(200) });
    await elapse(50);
    scrollTo(again.list, 1000);
    await messagePush(again.transport, wire(A1, 3, AG1, "第一段".repeat(200)));
    again.list.grow(150);
    await elapse(REVEAL_FINISH_MS + 100);
    expect(bubbleLi()).toBeNull();
    expect(again.list.scrollTop).toBe(1000);
  });

  it("a burst of 12 000 characters whose stored reply the service cut at 8 000 (已截断): replaced at once — nothing past the stored reply is shown after it came, and a list at its end stays there", async () => {
    // (No Markdown worker: the texts stay plain, so what is in the list is exactly what was revealed or stored.)
    useWorkers(() => {
      throw new Error("no worker");
    });
    const { transport, list } = await streaming();
    const kept = "一二三四五六七八九十".repeat(800); // 8 000 characters
    await deltaPush(transport, { text: `${kept}${"尾".repeat(4000)}` });
    list.grow(200);
    await elapse(50);
    expect(bubbleText().length).toBeGreaterThan(0);
    expect(bubbleText().length).toBeLessThan(8000);
    expect(list.scrollTop).toBe(2600);
    // Everything put in the list from now on.
    const added = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === "characterData") added.push(record.target.data);
        for (const node of record.addedNodes ?? []) added.push(node.textContent);
      }
    });
    observer.observe(timeline(), { subtree: true, childList: true, characterData: true });
    const appended = vi.spyOn(CharacterData.prototype, "appendData");
    await messagePush(transport, wire(A1, 3, AG1, kept, { truncated: true }));
    expect(bubbleLi()).toBeNull();
    expect(storedLi(3).querySelector(".bubble").textContent).toBe(kept);
    expect(within(storedLi(3)).getByText("已截断")).toBeTruthy();
    expect(list.scrollTop).toBe(2600);
    await elapse(REVEAL_FINISH_MS + 200);
    observer.disconnect();
    expect(added.length).toBeGreaterThan(0);
    for (const text of added) expect(text).not.toContain("尾");
    for (const [piece] of appended.mock.calls) expect(piece).not.toContain("尾");
    expect(timeline().textContent).not.toContain("尾");
    expect(timeline().querySelectorAll('li[data-msg="m3"]')).toHaveLength(1);
    expect(list.scrollTop).toBe(2600);
    useWorkers();
  });

  it("the list pulled up because its content shrank stays stuck to its end", async () => {
    const { transport, list } = await streaming();
    list.grow(-300); // (the browser moves it up to its new end: 2100)
    fireEvent.scroll(list);
    list.grow(100);
    await deltaPush(transport, { text: "第一段" });
    expect(list.scrollTop).toBe(2200);
  });

  it("while stuck, a frame of the reveal reads the list's height once and its own scroll event none; scrolled up, nothing", async () => {
    // (No Markdown worker: the text stays plain, so nothing but the reveal changes the bubble.)
    useWorkers(() => {
      throw new Error("no worker");
    });
    const { transport, list } = await streaming();
    await deltaPush(transport, { text: "第一段".repeat(200) });
    list.heightReads = 0;
    for (let frame = 1; frame <= 10; frame += 1) {
      list.grow(20);
      await elapse(16);
      expect(list.scrollTop).toBe(2400 + 20 * frame);
    }
    expect(list.heightReads).toBeGreaterThan(0);
    expect(list.heightReads).toBeLessThanOrEqual(10);
    // The scroll event of its own move: nothing to measure.
    list.heightReads = 0;
    fireEvent.scroll(list);
    expect(list.heightReads).toBe(0);
    // Scrolled up: the frames read nothing.
    scrollTo(list, 1000);
    list.heightReads = 0;
    await elapse(160);
    expect(list.heightReads).toBe(0);
    expect(list.scrollTop).toBe(1000);
    useWorkers();
  });
});

describe("mentions", () => {
  it("@ offers the Agent with its account name; choosing it inserts a tag of its name, sent with its id (Task M)", async () => {
    const { api } = await openAgentChat({ agent: { replyMode: "mention" } });
    fireEvent.change(input(), { target: { value: "@", selectionStart: 1, selectionEnd: 1 } });
    const option = screen.getByRole("option", { name: /小助手/ });
    expect(option.textContent).toContain("@helper");
    expect(option.textContent).toContain("Agent · 主人：你");
    fireEvent.click(option);
    expect(input().value).toBe("@小助手 ");
    expect([...document.querySelectorAll(".composer-mirror .mention-chip")].map((c) => c.textContent)).toEqual(["@小助手"]);
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(api.sendMessage).toHaveBeenLastCalledWith(A1, expect.objectContaining({ text: "@小助手", mentions: [{ id: AG1, start: 0, length: 4 }] }));
  });

  it("an Agent's account name is its owner's and its name part (family names): the picker finds it by either", async () => {
    await openAgentChat({ agent: { replyMode: "mention", handle: "me_one.helper" } });
    fireEvent.change(input(), { target: { value: "@me_one.he", selectionStart: 10, selectionEnd: 10 } });
    const option = screen.getByRole("option", { name: /小助手/ });
    expect(option.textContent).toContain("@me_one.helper");
    fireEvent.change(input(), { target: { value: "@help", selectionStart: 5, selectionEnd: 5 } });
    fireEvent.click(screen.getByRole("option", { name: /小助手/ }));
    expect(input().value).toBe("@小助手 ");
  });
});

describe("Agents in a group (batch 2C)", () => {
  const G1 = "00000000-0000-4000-8000-0000000000c2";
  const BO = "00000000-0000-4000-8000-0000000000a3";
  const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's Agent
  const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, intro: "帮小安记事", field: "记事" };
  const members = [ME_ID, ANN, BO, AG1, OAG].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
  const groupOf = (lastSeq) => ({ id: G1, type: "group", title: "周末小组", creatorId: ME_ID, myRole: "speaker", closed: false, canSend: { ok: true }, members, lastSeq, readSeq: lastSeq, unread: 0 });

  /** The group with my 小助手 and 小安's 安的助手 in it, open; `messages` of the group; `api` and `handlers` as openApp's. */
  async function openGroup(messages = [], { api = {}, handlers = {} } = {}) {
    const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
    const sync = () => syncOf([groupOf(lastSeq), agentConv(A1, AG1)], messages, [...PRINCIPALS, { ...agentPrincipal(), ownerId: ME_ID }, annBot]);
    // (The model picker reads the site's models through the api each time it opens: what the connection's own read answers.)
    const models = handlers.models ?? (() => MODELS);
    const app = await openApp({
      sync,
      api: { listProviders: vi.fn(async () => ({ providers: [] })), getModels: vi.fn(async () => models()), ...api },
      handlers: { agents: () => ({ agents: [agentOf(AG1, { model: SITE_FREE, paused: true })] }), ...handlers, models },
    });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    return app;
  }
  /** A `run` push of the group: the owner's (`{run}`) or anyone else's (`{state}`). */
  const groupRun = (agentId, fields) => ({ type: "run", conversationId: G1, agentId, ...fields });
  const replyingRows = () => [...timeline().querySelectorAll("li.streaming")];
  const unavailableLines = () => [...timeline().querySelectorAll("li.run-unavailable")];
  const haltButton = () => screen.queryByRole("button", { name: /让 Agent 停下|处理中…/ });
  const groupCalls = (transport) => transport.agentLog.filter((x) => Array.isArray(x) && x[0] === "groupRuns").map((x) => x[1]);

  it("the @ picker shows each Agent with its account name and owner; choosing one inserts a tag of its name, as a person's is", async () => {
    await openGroup();
    fireEvent.change(input(), { target: { value: "@", selectionStart: 1, selectionEnd: 1 } });
    const theirs = screen.getByRole("option", { name: /安的助手/ });
    expect(theirs.textContent).toContain("@annbot");
    expect(theirs.textContent).toContain("Agent · 主人：小安");
    expect(theirs.textContent).not.toContain("已暂停");
    expect(screen.getByRole("option", { name: /小助手/ }).textContent).toContain("Agent · 主人：你 · 已暂停");
    fireEvent.click(theirs);
    expect(input().value).toBe("@安的助手 ");
    fireEvent.change(input(), { target: { value: "@安的助手 @", selectionStart: 7, selectionEnd: 7 } });
    fireEvent.click(screen.getByRole("option", { name: /阿波/ }));
    expect(input().value).toBe("@安的助手 @阿波 ");
    expect([...document.querySelectorAll(".composer-mirror .mention-chip")].map((c) => c.textContent)).toEqual(["@安的助手", "@阿波"]);
  });

  it("a message of someone else's Agent shows its tag, its real owner and its Markdown, and none of the owner's controls", async () => {
    const reply = wire(G1, 2, OAG, "**记好了**：周六见", {
      reasoning: "不该给别人看的思考",
      proposal: { id: PID, status: "open", persona: "不该给别人看的人格" },
    });
    await openGroup([wire(G1, 1, ANN, "@annbot 记一下"), reply]);
    const li = storedLi(2);
    expect(within(li).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    expect(li.querySelector(".msg-meta .owner").textContent).toBe("主人：小安");
    expect(li.querySelector(".bubble .md strong").textContent).toBe("记好了");
    expect(li.querySelector(".thinking")).toBeNull();
    expect(li.querySelector(".proposal-card")).toBeNull();
    expect(li.textContent).not.toMatch(/思考过程|不该给别人看|新设定/);
    expect(within(li).queryByRole("button", { name: /重试|停止生成|确认|放弃/ })).toBeNull();
    expect(timeline().querySelector("li.run-status, li.streaming")).toBeNull();
  });

  it("my Agent's reply stopped before its first word leaves one quiet line in the group, to me, until something is said", async () => {
    const { transport } = await openGroup([wire(G1, 1, ANN, "@小助手 几点？")]);
    const line = () => within(timeline()).queryByText("已停止，小助手没有回复");
    await push(transport, groupRun(AG1, { run: runOf(R1, "running") }));
    expect(replyingRows()).toHaveLength(1);
    await push(transport, groupRun(AG1, { run: runOf(R1, "stopped") }));
    expect(replyingRows()).toHaveLength(0);
    expect(line()).toBeTruthy();
    await messagePush(transport, wire(G1, 2, ANN, "我自己看吧"));
    expect(line()).toBeNull();
    // After a reload too, by the message the reply answers.
    const handlers = { groupRuns: () => ({ runs: [{ agentId: AG1, run: runOf(R1, "stopped"), after: 1 }] }) };
    cleanup();
    const again = await openGroup([wire(G1, 1, ANN, "@小助手 几点？")], { handlers });
    expect(line()).toBeTruthy();
    await act(async () => again.transport.socket.drop(1006));
    await act(async () => again.timers.advance(60_000));
    await flush();
    expect(line()).toBeTruthy();
    await messagePush(again.transport, wire(G1, 2, ANN, "我自己看吧"));
    expect(line()).toBeNull();
    cleanup();
    await openGroup([wire(G1, 1, ANN, "@小助手 几点？"), wire(G1, 2, ANN, "我自己看吧")], { handlers });
    expect(line()).toBeNull();
  });

  it("others wrote on before I stopped it, a person or an Agent of theirs: the line stands under what they wrote, now and after a reload", async () => {
    const line = () => within(timeline()).queryByText("已停止，小助手没有回复");
    for (const other of [ANN, OAG]) {
      const said = [wire(G1, 1, ANN, "@小助手 几点？"), wire(G1, 2, other, "大概三点")];
      const { transport } = await openGroup(said.slice(0, 1));
      await push(transport, groupRun(AG1, { run: runOf(R1, "running") }));
      await messagePush(transport, said[1]);
      await push(transport, { ...groupRun(AG1, { run: runOf(R1, "stopped") }), after: 2 });
      expect([other, Boolean(line())]).toEqual([other, true]);
      await messagePush(transport, wire(G1, 3, ANN, "好"));
      expect(line()).toBeNull();
      cleanup();
      const again = await openGroup(said, { handlers: { groupRuns: () => ({ runs: [{ agentId: AG1, run: runOf(R1, "stopped"), after: 2 }] }) } });
      expect([other, Boolean(line())]).toEqual([other, true]);
      await messagePush(again.transport, wire(G1, 3, ANN, "好"));
      expect(line()).toBeNull();
      cleanup();
    }
    // What was called back takes its reply along: the service names no place, and nothing is said.
    const { transport } = await openGroup([wire(G1, 1, ANN, "@小助手 几点？")]);
    await push(transport, groupRun(AG1, { run: runOf(R1, "running") }));
    await messagePush(transport, wire(G1, 2, ANN, "大概三点"));
    await push(transport, groupRun(AG1, { run: runOf(R1, "stopped") }));
    expect(line()).toBeNull();
  });

  it("a stopped or cut reply of an Agent still says so in a group (my own Agent's with its thinking)", async () => {
    await openGroup([wire(G1, 1, OAG, "说到一半", { stopped: true }), wire(G1, 2, AG1, "很长的回答", { truncated: true, reasoning: "我的思考" })]);
    expect(within(storedLi(1)).getByText("已停止")).toBeTruthy();
    expect(within(storedLi(2)).getByText("已截断")).toBeTruthy();
    expect(storedLi(1).querySelector(".thinking")).toBeNull();
    expect(storedLi(2).querySelector("details.thinking").textContent).toContain("我的思考");
  });

  it("my own Agent's reply in a group shows its thinking as in its own conversation: one 思考过程 above the answer, collapsed until I open it, and no proposal card", async () => {
    const reply = wire(G1, 1, AG1, "**周六**十点", { reasoning: "我的 Agent 想了想", proposal: { id: PID, status: "open", persona: "群里不出卡片" } });
    await openGroup([reply]);
    const li = storedLi(1);
    const details = li.querySelectorAll("details.thinking");
    expect(details).toHaveLength(1);
    const [thinking] = details;
    expect(thinking.querySelector("summary").textContent).toBe("思考过程");
    expect(thinking.open).toBe(false);
    expect(thinking.querySelector(".thinking-text").textContent).toBe("我的 Agent 想了想");
    const parts = [...li.querySelector(".msg-main").children];
    expect(parts.indexOf(thinking)).toBeLessThan(parts.indexOf(li.querySelector(".bubble")));
    expect(li.querySelector(".bubble .md strong").textContent).toBe("周六");
    expect(li.querySelector(".proposal-card")).toBeNull();
    expect(li.textContent).not.toMatch(/群里不出卡片|新设定/);
    fireEvent.click(thinking.querySelector("summary"));
    expect(thinking.open).toBe(true);
    // The chat list's line is the reply's text, never its thinking.
    const row = screen.getByText("周末小组", { selector: ".list-col .row-name" }).closest("button");
    expect(row.querySelector(".row-preview").textContent).toBe("小助手：周六十点");
  });

  it("my own Agent's reply in a group shows which model and level it used; someone else's Agent's, carrying a via, shows none, stored or pushed; the group's header names no model", async () => {
    localStorage.clear();
    setShowReplyPoints(true);
    try {
      const mine = { model: { source: "site", id: "gpt-6-sol", label: "GPT-6 Sol" }, reasoning: "high", points: "6.9" };
      const theirs = { model: { source: "provider", model: "secret-claude" }, reasoning: "max", points: "12", proactive: true };
      const { transport } = await openGroup([wire(G1, 1, AG1, "周六十点", { via: mine }), wire(G1, 2, OAG, "周日十点", { via: theirs })]);
      await push(transport, { type: "message", message: wire(G1, 3, OAG, "补充一句", { via: theirs }) });
      expect(storedLi(1).querySelector(".msg-via").textContent).toBe("GPT-6 Sol · 思考：高 · 6.9 点");
      for (const seq of [2, 3]) expect(storedLi(seq).querySelector(".msg-via")).toBeNull();
      expect(mainText()).not.toMatch(/secret-claude|思考：最高|12 点|主动回复/);
      const counts = document.querySelector(".chat-head .chat-title .head-counts");
      expect([...counts.querySelectorAll("[aria-label]")].map((el) => el.getAttribute("aria-label"))).toEqual(["3 人", "2 个 Agent"]);
    } finally {
      act(() => setShowReplyPoints(false));
    }
  });

  it("someone else's Agent's reply carrying a reasoning field shows no thinking at all, wherever it appears", async () => {
    const { transport } = await openGroup([wire(G1, 1, OAG, "周日十点", { reasoning: "别人的 Agent 想的" })]);
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "补充一句", { reasoning: "推来的思考" }) });
    for (const seq of [1, 2]) {
      expect(storedLi(seq).querySelector("details, .thinking")).toBeNull();
      expect(storedLi(seq).textContent).not.toMatch(/思考过程|别人的 Agent 想的|推来的思考/);
    }
    expect(mainText()).not.toMatch(/别人的 Agent 想的|推来的思考/);
  });

  it("an unanswered mention explains the next step under the sender's message", async () => {
    await openGroup(["owner_only", "paused", "unavailable"].map((reason, i) =>
      wire(G1, i + 1, ME_ID, "@annbot", { refused: [{ agentId: OAG, reason }] })));
    expect(storedLi(1).textContent).toContain("只回复主人，请联系主人");
    expect(storedLi(2).textContent).toContain("已暂停，恢复后请再 @ 一次");
    expect(storedLi(3).textContent).toContain("暂时无法回复，请问问其他群成员");
  });

  it("a call of mine a limit refused: a muted line under my message names the Agent and why, from the service's `refused` on my copy; under nobody else's", async () => {
    const refused = (reason, ...agentIds) => agentIds.map((agentId) => ({ agentId, reason }));
    // What my copy of each message says: the first and the fourth were refused (the fourth names an Agent this client knows nothing
    // of), the second for two Agents and two reasons, the third reached its Agent, the fifth was refused for a known and an unknown one.
    const extras = [
      { refused: refused("too_often", OAG) },
      { refused: [...refused("others_limit", OAG, AG1), ...refused("too_often", STRAY)] },
      {},
      { refused: refused("others_limit", STRAY) },
      { refused: refused("too_often", OAG, STRAY) },
    ];
    let seq = 2;
    const sendMessage = vi.fn(async (_conv, body) => ({ message: wire(G1, ++seq, ME_ID, body.text, extras.shift()), duplicate: false }));
    // Someone else's message, whatever it carries, never shows the line.
    const { transport } = await openGroup([wire(G1, 1, ANN, "@annbot 一"), wire(G1, 2, BO, "@annbot 二", { refused: refused("too_often", OAG) })], { api: { sendMessage } });
    const send = async (text) => {
      fireEvent.change(input(), { target: { value: text } });
      fireEvent.keyDown(input(), { key: "Enter" });
      await flush();
    };
    const lines = () => [...timeline().querySelectorAll("li .msg-refused")].map((el) => [el.closest("li").getAttribute("data-msg"), el.textContent]);

    await send("@annbot 三");
    expect(within(storedLi(3)).getByText("「安的助手」：太频繁，稍后再试").className).toContain("muted");
    await send("@annbot @helper 四");
    await send("@annbot 五");
    await send("@someone 六");
    await send("@annbot @someone 七");
    expect(lines()).toEqual([
      ["m3", "「安的助手」：太频繁，稍后再试"],
      // One line a reason; the Agents of each joined; no name known: the reason alone (「」 are for real names); some known: those
      // names, and how many more.
      ["m4", "「安的助手、小助手」：这个 Agent 今天不能再回复别人了"],
      ["m4", "太频繁，稍后再试"],
      ["m6", "这个 Agent 今天不能再回复别人了"],
      ["m7", "「安的助手」和另外 1 个 Agent：太频繁，稍后再试"],
    ]);
    // A refusal decided later (at admission) comes as my message pushed to me again, with the line.
    await push(transport, { type: "message", message: wire(G1, 5, ME_ID, "@annbot 五", { refused: refused("others_limit", OAG) }) });
    expect(lines().filter(([id]) => id === "m5")).toEqual([["m5", "「安的助手」：这个 Agent 今天不能再回复别人了"]]);
  });

  it("my call relayed by an Agent and refused by a limit there (limits redesign C-d): the line is under the Agent's message, which the service sends `refused` on to me alone — pushed again when it is decided later", async () => {
    const refused = (reason, ...agentIds) => agentIds.map((agentId) => ({ agentId, reason }));
    const { transport } = await openGroup([wire(G1, 1, ME_ID, "@helper 帮我问问安的助手"), wire(G1, 2, AG1, "@annbot 我主人问你", { refused: refused("too_often", OAG) })]);
    const lines = () => [...timeline().querySelectorAll("li .msg-refused")].map((el) => [el.closest("li").getAttribute("data-msg"), el.textContent]);
    expect(lines()).toEqual([["m2", "「安的助手」：太频繁，稍后再试"]]);
    // Decided after the Agent's message came: it is pushed to me again, carrying the line.
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "@annbot 再问一次") });
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "@annbot 再问一次", { refused: refused("others_limit", OAG) }) });
    expect(lines()).toEqual([
      ["m2", "「安的助手」：太频繁，稍后再试"],
      ["m3", "「安的助手」：这个 Agent 今天不能再回复别人了"],
    ]);
  });

  it("my call relayed by someone else's Agent, refused there later (T2 fix 1, F1b): the line pushed on that Agent's message is applied, as the service sends it to me alone", async () => {
    const refused = (reason, ...agentIds) => agentIds.map((agentId) => ({ agentId, reason }));
    const { transport } = await openGroup([wire(G1, 1, ME_ID, "@annbot 帮我问问小助手")]);
    const lines = () => [...timeline().querySelectorAll("li .msg-refused")].map((el) => [el.closest("li").getAttribute("data-msg"), el.textContent]);
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "@helper 有人问你") });
    expect(lines()).toEqual([]);
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "@helper 有人问你", { refused: refused("others_limit", AG1) }) });
    expect(lines()).toEqual([["m2", "「小助手」：这个 Agent 今天不能再回复别人了"]]);
  });


  it("a reply being written: 正在回复… only (nothing streams), a row per Agent in member order; its owner can stop it, nobody else", async () => {
    const { transport, api } = await openGroup([], { api: { stopRun: vi.fn(async () => ({ ok: true })) } });
    await push(transport, groupRun(OAG, { state: "replying" }));
    await push(transport, groupRun(AG1, { run: runOf(R1, "running") }));
    await push(transport, { type: "delta", conversationId: G1, runId: R1, text: "不该出现的半句话" });
    const rows = replyingRows();
    expect(rows.map((li) => li.querySelector(".msg-meta strong").textContent)).toEqual(["小助手", "安的助手"]);
    for (const li of rows) {
      expect(li.querySelector(".bubble").textContent).toContain("正在回复…");
      expect(within(li).getByText("Agent", { selector: ".tag" })).toBeTruthy();
    }
    // The identity line is a finished message's: name, Agent tag, 主人：<name> — mine and someone else's.
    expect(rows[0].querySelector(".msg-meta .owner").textContent).toBe("主人：你");
    expect(rows[1].querySelector(".msg-meta .owner").textContent).toBe("主人：小安");
    expect(timeline().textContent).not.toContain("不该出现");
    expect(timeline().querySelector(".thinking")).toBeNull();
    expect(within(rows[1]).queryByRole("button")).toBeNull();
    await click(within(rows[0]).getByRole("button", { name: "停止生成" }));
    expect(api.stopRun).toHaveBeenCalledWith(G1, R1);
    expect(within(replyingRows()[0]).getByRole("button", { name: "停止生成" }).disabled).toBe(true);
    // Each reply, once it is here, takes its row away.
    await push(transport, { type: "message", message: wire(G1, 1, OAG, "在的") });
    expect(replyingRows().map((li) => li.querySelector(".msg-meta strong").textContent)).toEqual(["小助手"]);
    await push(transport, { type: "message", message: wire(G1, 2, AG1, "说到一半", { stopped: true }) });
    await push(transport, groupRun(AG1, { run: runOf(R1, "stopped") }));
    expect(replyingRows()).toHaveLength(0);
    expect(within(storedLi(2)).getByText("已停止")).toBeTruthy();
  });

  it("a reply tried again by itself: its owner's row says so, with 停止生成; of somebody else's Agent it is 正在回复… as ever", async () => {
    const { transport } = await openGroup([]);
    await push(transport, groupRun(OAG, { state: "replying" }));
    await push(transport, groupRun(AG1, { run: runOf(R1, "queued", { again: true }) }));
    const rows = replyingRows();
    expect(rows.map((li) => li.querySelector(".bubble").textContent)).toEqual(["没等到模型的回应，正在重试…", "正在回复…"]);
    expect(within(rows[0]).getByRole("button", { name: "停止生成" }).disabled).toBe(false);
  });

  it("a failed reply: its owner gets the status line with why, 重试 and 关闭; everyone else one muted line, no reason", async () => {
    const api = { retryRun: vi.fn(async () => ({ run: runOf(R2, "queued") })), dismissRun: vi.fn(async () => ({ ok: true })) };
    // (A paused one is not offered 重试.)
    const handlers = { agents: () => ({ agents: [agentOf(AG1, { model: SITE_FREE })] }) };
    const { transport } = await openGroup([], { api, handlers });
    await push(transport, groupRun(AG1, { run: runOf(R1, "failed", { error: "busy", retryable: true }) }));
    await push(transport, groupRun(OAG, { state: "unavailable" }));
    expect(statusLines()).toHaveLength(1);
    const line = statusLine();
    expect(line.textContent).toContain("小助手：服务出了点问题，这次没有回复，也没有扣费。可以重试。");
    expect(within(line).getByRole("button", { name: "关闭提示" })).toBeTruthy();
    const muted = unavailableLines();
    expect(muted.map((li) => li.textContent)).toEqual(["安的助手暂时无法回复"]);
    expect(muted[0].classList.contains("run-status")).toBe(false);
    expect(within(muted[0]).queryByRole("button")).toBeNull();
    await click(within(line).getByRole("button", { name: "重试" }));
    // (The line names its Agent: the retry does too — external Agents wiring EI-8.)
    expect(api.retryRun).toHaveBeenCalledWith(G1, R1, AG1);
    expect(statusLines()).toHaveLength(0);
    expect(replyingRows()).toHaveLength(1);
    await push(transport, groupRun(AG1, { run: runOf(R2, "failed", { error: "rate_limited", retryable: true }) }));
    await click(within(statusLine()).getByRole("button", { name: "关闭提示" }));
    expect(api.dismissRun).toHaveBeenCalledWith(G1, AG1);
    expect(statusLines()).toHaveLength(0);
    expect(unavailableLines()).toHaveLength(1);
    await push(transport, groupRun(OAG, { state: null }));
    expect(unavailableLines()).toHaveLength(0);
  });

  it("a failed run the service cannot retry offers neither the button nor the advice", async () => {
    const { transport } = await openGroup([]);
    await push(transport, groupRun(AG1, { run: runOf(R1, "failed", { error: "busy", retryable: false }) }));
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    expect(statusLine().textContent).not.toContain("重试");
  });

  it("halted, or taken out of the group while replying: the owner is told why, with nothing to retry; closing it asks nothing", async () => {
    const dismissRun = vi.fn(async () => ({ ok: true }));
    const { transport } = await openGroup([], { api: { dismissRun } });
    await push(transport, groupRun(AG1, { run: runOf(R1, "cancelled", { error: "halted", retryable: true }) }));
    expect(statusLine().textContent).toContain("小助手：已被群成员叫停。");
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    await push(transport, groupRun(AG1, { run: runOf(R2, "cancelled", { error: "agent_removed" }) }));
    expect(statusLines()).toHaveLength(1);
    expect(statusLine().textContent).toContain("小助手：已不在这个群里，这条回复没有发出。");
    expect(within(statusLine()).queryByRole("button", { name: "重试" })).toBeNull();
    // (Nothing failed: the service keeps nothing to dismiss, and the Agent may be gone from the group.)
    await click(within(statusLine()).getByRole("button", { name: "关闭提示" }));
    expect(statusLines()).toHaveLength(0);
    expect(dismissRun).not.toHaveBeenCalled();
  });

  it("opening the group loads its Agents' replies; an Agent conversation does not", async () => {
    const answer = { runs: [{ agentId: OAG, state: "replying" }, { agentId: AG1, state: "unavailable", run: runOf(R1, "failed", { error: "busy", retryable: true }) }] };
    const { transport } = await openGroup([], { handlers: { groupRuns: () => answer } });
    expect(groupCalls(transport)).toEqual([G1]);
    expect(replyingRows().map((li) => li.querySelector(".msg-meta strong").textContent)).toEqual(["安的助手"]);
    expect(statusLine().textContent).toContain("小助手：");
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(groupCalls(transport)).toEqual([G1]);
  });

  it("the connection coming back while the group is open loads its replies again", async () => {
    const { transport, timers } = await openGroup();
    expect(groupCalls(transport)).toEqual([G1]);
    transport.handlers.groupRuns = () => ({ runs: [{ agentId: OAG, state: "replying" }] });
    await act(async () => transport.socket.drop(1006));
    await act(async () => timers.advance(60_000));
    await flush();
    expect(groupCalls(transport)).toEqual([G1, G1]);
    expect(replyingRows()).toHaveLength(1);
  });

  it("让 Agent 停下: for every member when Agents answer each other (an Agent's newest message calls another, or an Agent's reply is under way after an Agent's message), not for a reply a person asked for; it asks the group", async () => {
    const halt = deferred();
    const { transport, api } = await openGroup([wire(G1, 1, ANN, "@annbot 你好")], { api: { haltAgents: vi.fn(() => halt.promise) } });
    expect(haltButton()).toBeNull();
    // A person's @-mention and the reply being written to it: nothing to halt.
    await push(transport, groupRun(OAG, { state: "replying" }));
    expect(replyingRows()).toHaveLength(1);
    expect(haltButton()).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "问问 @helper 吧", { mentions: [{ id: AG1, start: 3, length: 7 }] }) });
    await push(transport, groupRun(OAG, { state: null }));
    expect(replyingRows()).toHaveLength(0);
    expect(haltButton()).toBeTruthy();
    // Above the composer, below the messages.
    expect(haltButton().compareDocumentPosition(document.querySelector(".composer")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(haltButton().compareDocumentPosition(timeline()) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    await click(haltButton());
    expect(api.haltAgents).toHaveBeenCalledWith(G1);
    expect(haltButton().disabled).toBe(true);
    await click(haltButton());
    expect(api.haltAgents).toHaveBeenCalledTimes(1);
    await act(async () => halt.resolve({ ok: true }));
    await flush();
    expect(haltButton().disabled).toBe(false);
    await push(transport, { type: "message", message: notice(G1, 3, "Mei 让 Agent 停止了接话", { event: "agents_halted", actorId: ME_ID }) });
    expect(haltButton()).toBeNull();
    expect(timeline().textContent).toContain("你让 Agent 停止了接话");
  });

  it("让 Agent 停下 stays away when no Agent calls another; a refusal says why", async () => {
    const haltAgents = vi.fn(async () => Promise.reject(apiError(429, "rate_limited")));
    const { transport } = await openGroup(
      [wire(G1, 1, OAG, "我是 @annbot，有事找 @ann", { mentions: [{ id: OAG, start: 3, length: 7 }, { id: ANN, start: 15, length: 4 }] })],
      { api: { haltAgents } },
    );
    expect(haltButton()).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 2, ANN, "@helper @annbot 你们聊", { mentions: [{ id: AG1, start: 0, length: 7 }, { id: OAG, start: 8, length: 7 }] }) });
    expect(haltButton()).toBeNull();
    // An Agent's message naming another Agent in its text only (nothing stored for it) calls nobody.
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "@annbot 等等") });
    expect(haltButton()).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 4, AG1, "@annbot 交给你了", { mentions: [{ id: OAG, start: 0, length: 7 }] }) });
    await click(haltButton());
    expect(toastText()).toBe("叫停太频繁了，请稍等一会儿再试。");
    expect(haltButton().disabled).toBe(false);
  });

  it("让 Agent 停下 stays away while an Agent answers a person, its acknowledgement the newest message", async () => {
    const { transport } = await openGroup([wire(G1, 1, ANN, "@annbot 查一下")]);
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "我先查一下。", { ack: true }) });
    await push(transport, groupRun(OAG, { state: "replying" }));
    expect(replyingRows()).toHaveLength(1);
    expect(haltButton()).toBeNull();
  });

  it("让 Agent 停下 stays away for an Agent's acknowledgement naming another Agent: it calls nobody; its answer naming one does", async () => {
    const { transport } = await openGroup([wire(G1, 1, ANN, "@annbot 查一下")]);
    await push(transport, { type: "message", message: wire(G1, 2, OAG, "我问问 @helper 。", { ack: true }) });
    expect(haltButton()).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 3, OAG, "@helper 你看看", { mentions: [{ id: AG1, start: 0, length: 7 }] }) });
    expect(haltButton()).toBeTruthy();
  });

  const EVERYWHERE = "换好后，小助手在所有会话里都用这个模型";
  const optionNamed = (name) => pickerRow(name);
  const keepAgent = async (_id, patch) => agentOf(AG1, { model: SITE_FREE, paused: true, ...patch });
  /** What a button's description says (`aria-describedby`). */
  const describedAs = (button) => (button.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
  /** Esc until the menu is closed (its levels first, when they are open). */
  const closeMenu = async () => {
    for (let i = 0; i < 3 && pickerPanel(); i += 1) {
      fireEvent.keyDown(document.activeElement, { key: "Escape" });
      await flush();
    }
  };

  it("a group's header has no model picker; 群资料 has one at the right of each Agent of mine, and of nobody else, saying the change is everywhere", async () => {
    const patchAgent = vi.fn(keepAgent);
    await openGroup([], { api: { patchAgent } });
    expect(document.querySelector(".chat-head").querySelector('[aria-haspopup="dialog"]')).toBeNull();
    await click(screen.getByRole("button", { name: "群资料" }));
    const side = document.querySelector(".side-col");
    expect([...side.querySelectorAll(".kv-row dt")].map((dt) => dt.textContent)).not.toContain("模型");
    const rows = () => [...side.querySelectorAll(".member-rows li")];
    const rowOf = (name) => rows().find((li) => li.querySelector(".identity-line strong").textContent === name);
    // 安的助手 is 小安's Agent; the people have no model.
    for (const li of rows().filter((li) => li !== rowOf("小助手"))) expect(li.querySelector('[aria-haspopup="dialog"]')).toBeNull();
    const button = within(rowOf("小助手")).getByRole("button", { name: "模型：小模型，点击更改" });
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    // The change is everywhere: the button's description, and its tooltip.
    expect(describedAs(button)).toBe(EVERYWHERE);
    expect(button.getAttribute("title")).toBe(`小模型\n${EVERYWHERE}`);
    await click(button);
    expect(checkedRow()).toBe(optionNamed("小模型"));
    // 大模型 can think: chosen, its levels open at once; nothing is saved until the menu closes — then with the Agent's level as it would run there (不思考).
    await click(optionNamed("大模型"));
    expect(levelSlider()).not.toBeNull();
    expect(patchAgent).not.toHaveBeenCalled();
    await closeMenu();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: SITE_PAID, reasoning: "none" });
    expect(within(rowOf("小助手")).getByRole("button", { name: /^模型：/ }).textContent).toBe("大模型");
  });

  it("under my Agent's reply in a group its model is a quiet button to the same picker; the line keeps saying what that reply used; someone else's Agent's reply has none", async () => {
    const patchAgent = vi.fn(keepAgent);
    const mine = { model: { source: "site", id: "free-1", label: "小模型" }, reasoning: "none", points: "0.1" };
    const theirs = { model: { source: "provider", model: "secret-claude" }, reasoning: "max", points: "12" };
    await openGroup([wire(G1, 1, AG1, "周六十点", { via: mine }), wire(G1, 2, OAG, "周日十点", { via: theirs })], { api: { patchAgent } });
    const via = () => storedLi(1).querySelector(".msg-via");
    expect(via().textContent).toBe("小模型 · 不思考");
    const button = within(via()).getByRole("button", { name: "模型：小模型，点击更改" });
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    expect(storedLi(2).querySelector(".msg-via")).toBeNull();
    expect(storedLi(2).querySelector('[aria-haspopup="dialog"]')).toBeNull();
    expect(describedAs(button)).toBe(EVERYWHERE);
    await click(button);
    await click(optionNamed("大模型"));
    await closeMenu();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: SITE_PAID, reasoning: "none" });
    expect(via().textContent).toBe("小模型 · 不思考");
  });

  it("a refused switch from a reply's line says why in the update's words; the line stays as it was", async () => {
    const patchAgent = vi.fn(async () => {
      throw apiError(400, "invalid_request");
    });
    const mine = { model: { source: "site", id: "free-1", label: "小模型" }, reasoning: "none", points: "0.1" };
    // (The refusal makes the client read the Agent again: the service still holds it as it was.)
    const handlers = { agent: () => agentOf(AG1, { model: SITE_FREE, paused: true }) };
    await openGroup([wire(G1, 1, AG1, "周六十点", { via: mine })], { api: { patchAgent }, handlers });
    await click(within(storedLi(1).querySelector(".msg-via")).getByRole("button"));
    await click(optionNamed("大模型"));
    await closeMenu();
    expect(toastText()).toBe("填写的内容有误，或所选模型、思考程度不可用。");
    // The menu is back on the Agent's model.
    await click(within(storedLi(1).querySelector(".msg-via")).getByRole("button"));
    expect(checkedRow()).toBe(optionNamed("小模型"));
    await closeMenu();
    expect(storedLi(1).querySelector(".msg-via").textContent).toBe("小模型 · 不思考");
    expect(within(storedLi(1).querySelector(".msg-via")).getByRole("button").getAttribute("aria-disabled")).toBeNull();
  });
});

describe("switching the model where I am (my Agent's own conversation)", () => {
  const headModel = () => document.querySelector(".chat-head .chat-title p button");
  const listbox = () => pickerList();
  const rowOf = (name) => pickerRow(name);
  const side = () => document.querySelector(".side-col");
  const sideModel = () => [...side().querySelectorAll(".kv-row")].find((r) => r.querySelector("dt").textContent === "模型") ?? null;
  const openDetails = () => click(screen.getByRole("button", { name: "会话资料" }));
  const keep = (record) => vi.fn(async (_id, patch) => ({ ...record, ...patch }));
  const escape = async () => {
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
  };
  /** Esc until the menu is closed (its levels first, when they are open). */
  const closeAll = async () => {
    for (let i = 0; i < 3 && pickerPanel(); i += 1) await escape();
  };

  it("the chat reads no models until the picker opens; then it lists the site's and my providers' models, a tab each, the current one checked", async () => {
    const getUsage = vi.fn(async () => usageOf());
    const { api } = await openAgentChat({ providers: [providerOf()], api: { getUsage } });
    expect(api.listProviders).not.toHaveBeenCalled();
    expect(getUsage).not.toHaveBeenCalled();
    await click(headModel());
    expect(api.listProviders).toHaveBeenCalledTimes(1);
    expect(pickerTabs().map((t) => t.getAttribute("aria-label"))).toEqual(["Haiyo 提供", "我的 OpenAI"]);
    expect(checkedRow()).toBe(rowOf("小模型"));
    expect(rowOf("gpt-x").getAttribute("aria-checked")).toBe("false");
  });

  it("a model that can think, chosen: its levels open at once beside its pill, at the level it would run at (the Agent's kept when it lists it); nothing is saved yet; the levels put away, it stays chosen; the menu closed, model and level are saved in one update, the button off meanwhile", async () => {
    const record = agentOf(AG1, { model: SITE_PAID, reasoning: "high" });
    const saving = deferred();
    const patchAgent = vi.fn(() => saving.promise);
    await openAgentChat({ agent: { model: SITE_PAID, reasoning: "high" }, providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("gpt-x"));
    expect(patchAgent).not.toHaveBeenCalled();
    expect(checkedRow()).toBe(rowOf("gpt-x"));
    expect(levelPill().textContent).toBe("高");
    expect(levelPill().getAttribute("aria-expanded")).toBe("true");
    expect(sliderLevel()).toBe("高");
    expect(document.activeElement).toBe(levelSlider());
    // Put away (Esc): the menu stays, gpt-x chosen, the focus on its pill.
    await escape();
    expect(levelSlider()).toBeNull();
    expect(checkedRow()).toBe(rowOf("gpt-x"));
    expect(document.activeElement).toBe(levelPill());
    expect(patchAgent).not.toHaveBeenCalled();
    await escape();
    expect(listbox()).toBeNull();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "high" });
    // Off while it saves: it opens nothing, yet keeps the focus.
    expect(headModel().getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(headModel());
    await click(headModel());
    expect(listbox()).toBeNull();
    expect(headModel().textContent).toBe("gpt-x");
    await act(async () => saving.resolve({ ...record, model: PROVIDER_MODEL }));
    await flush();
    expect(headModel().getAttribute("aria-disabled")).toBeNull();
    expect(headModel().textContent).toBe("gpt-x");
    expect(headModel().getAttribute("aria-label")).toBe("模型：gpt-x，点击更改");
    expect(toastText()).toBeNull();

    // A model with only 不思考: chosen, saved with it, closed.
    patchAgent.mockImplementation(keep({ ...record, model: PROVIDER_MODEL }));
    await click(headModel());
    await click(rowOf("小模型"));
    expect(patchAgent).toHaveBeenLastCalledWith(AG1, { model: SITE_FREE, reasoning: "none" });
    expect(listbox()).toBeNull();
    expect(headModel().textContent).toBe("小模型");
  });

  it("a level the new model does not list is the nearest one below it that it does (最高 on gpt-x → 高 on 大模型): its slider opens there, and closing saves it", async () => {
    const record = agentOf(AG1, { model: PROVIDER_MODEL, reasoning: "max" });
    const patchAgent = keep(record);
    await openAgentChat({ agent: { model: PROVIDER_MODEL, reasoning: "max" }, providers: [providerOf()] , api: { patchAgent } });
    await click(headModel());
    await click(rowOf("大模型"));
    expect(sliderLevel()).toBe("高");
    await closeAll();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenLastCalledWith(AG1, { model: SITE_PAID, reasoning: "high" });
  });

  it("the chosen row's pill: its level's words alone, named as the level, between its name and its radio mark; that model's own levels; a level confirmed saves model and level in one update and closes the menu", async () => {
    const record = agentOf(AG1, { model: SITE_FREE, reasoning: "none" });
    const patchAgent = keep(record);
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    // 小模型 has only 不思考: no pill.
    expect(levelPill()).toBeNull();
    await click(rowOf("gpt-x"));
    const pill = levelPill();
    expect(pill.closest('[role="option"]')).toBe(rowOf("gpt-x"));
    expect(pill.textContent).toBe("不思考");
    expect(pill.getAttribute("aria-label")).toBe("思考程度: 不思考");
    expect(pill.getAttribute("aria-haspopup")).toBe("dialog");
    // In the row: its mark, its name (the words under it), then the pill, then the radio mark.
    const row = rowOf("gpt-x");
    const at = (el) => [...row.querySelectorAll("*")].indexOf(el);
    expect(at(row.querySelector(".ams-name"))).toBeLessThan(at(pill));
    expect(at(pill)).toBeLessThan(at(row.querySelector(".ams-dot")));
    // gpt-x's own levels: 不思考 … 很高 (it lists none, and on Chat Completions such a model is not offered 最高).
    expect(levelSlider().getAttribute("max")).toBe("4");
    slideTo(3);
    expect(sliderLevel()).toBe("高");
    expect(patchAgent).not.toHaveBeenCalled();
    confirmLevel();
    await flush();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenLastCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "high" });
    expect(listbox()).toBeNull();
  });

  it("the current model's pill changes its level alone (the same update: model and level); the level it already runs at sends nothing", async () => {
    const record = agentOf(AG1, { model: SITE_PAID, reasoning: "low" });
    const patchAgent = keep(record);
    await openAgentChat({ agent: { model: SITE_PAID, reasoning: "low" }, providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    expect(levelPill().textContent).toBe("低");
    fireEvent.click(levelPill());
    // 大模型 lists 低 and 高: three notches.
    expect(levelSlider().getAttribute("max")).toBe("2");
    confirmLevel();
    await flush();
    expect(patchAgent).not.toHaveBeenCalled();
    await click(headModel());
    fireEvent.click(levelPill());
    slideTo(2);
    confirmLevel();
    await flush();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: SITE_PAID, reasoning: "high" });
  });

  it("the keyboard: Enter on a row chooses it and its levels open; Esc puts them away, the focus on its pill, which opens them again; on the levels, Enter confirms", async () => {
    const record = agentOf(AG1, { model: SITE_FREE, reasoning: "none" });
    const patchAgent = keep(record);
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    showTab("我的 OpenAI");
    fireEvent.keyDown(listbox(), { key: "Enter" });
    await flush();
    expect(document.activeElement).toBe(levelSlider());
    await escape();
    expect(document.activeElement).toBe(levelPill());
    fireEvent.click(levelPill());
    expect(document.activeElement).toBe(levelSlider());
    slideTo(1);
    fireEvent.keyDown(levelSlider(), { key: "Enter" });
    await flush();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenLastCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "low" });
    expect(listbox()).toBeNull();
  });

  it("while my providers are being read it says so, and no key chooses anything", async () => {
    const reading = deferred();
    const patchAgent = vi.fn();
    await openAgentChat({ api: { listProviders: vi.fn(() => reading.promise), patchAgent } });
    await click(headModel());
    expect(pickerRows()).toEqual([]);
    expect(pickerEmpty()).toBe("正在读取可用的模型…");
    fireEvent.keyDown(listbox(), { key: "ArrowDown" });
    fireEvent.keyDown(listbox(), { key: "Enter" });
    await flush();
    expect(patchAgent).not.toHaveBeenCalled();
    await act(async () => reading.resolve({ providers: [providerOf()] }));
    await flush();
    expect(rowOf("gpt-x")).toBeTruthy();
    await escape();
    expect(listbox()).toBeNull();
    expect(document.activeElement).toBe(headModel());
  });

  it("each opening reads what can be chosen afresh, offering nothing until that read answered: a model taken off the shelf since the last opening is no longer offered", async () => {
    let models = () => MODELS;
    const patchAgent = vi.fn();
    const { api } = await openAgentChat({ providers: [providerOf()], api: { patchAgent }, handlers: { models: () => models() } });
    await click(headModel());
    expect(api.getModels).toHaveBeenCalledTimes(1);
    expect(rowOf("大模型")).toBeTruthy();
    await escape();
    expect(listbox()).toBeNull();

    // 大模型 taken off the shelf meanwhile; the next opening's read held until the test lets it answer.
    const reading = deferred();
    models = () => reading.promise;
    await click(headModel());
    expect(api.getModels).toHaveBeenCalledTimes(2);
    expect(pickerEmpty()).toBe("正在读取可用的模型…");
    await act(async () => reading.resolve({ ...MODELS, siteModels: SITE_MODELS.filter((m) => m.id !== "paid-1"), offShelfModels: [SITE_MODELS[1]] }));
    await flush();
    expect(rowOf("小模型")).toBeTruthy();
    expect(rowOf("大模型")).toBeUndefined();
    expect(patchAgent).not.toHaveBeenCalled();
  });

  it("choosing the model it has already sends nothing", async () => {
    const patchAgent = vi.fn();
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("小模型"));
    expect(listbox()).toBeNull();
    expect(patchAgent).not.toHaveBeenCalled();
  });

  it("a refused save says why (the update's own words), the menu goes back to the Agent's model, and the button to the stored model", async () => {
    const patchAgent = vi.fn(async () => {
      throw apiError(400, "invalid_request");
    });
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("大模型"));
    await closeAll();
    expect(toastText()).toBe("填写的内容有误，或所选模型、思考程度不可用。");
    await click(headModel());
    expect(checkedRow()).toBe(rowOf("小模型"));
    await escape();
    expect(headModel().textContent).toBe("小模型");
    expect(headModel().getAttribute("aria-disabled")).toBeNull();
  });

  it("an Agent deleted elsewhere: the save says so, and the model is a plain label from then on", async () => {
    const patchAgent = vi.fn(async () => {
      throw apiError(409, "agent_deleted");
    });
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("大模型"));
    await closeAll();
    expect(toastText()).toBe("这个 Agent 已删除。");
    expect(document.querySelector(".chat-head .chat-title p").textContent).toBe("你的 Agent · 专属会话 · 小模型");
    expect(patchAgent).toHaveBeenCalledTimes(1);
    cleanup();
    await openAgentChat({ agent: { deleted: true }, providers: [providerOf()] });
    // A deleted Agent's header line says what the conversation is now and holds no model (it can no longer reply).
    expect(document.querySelector(".chat-head .chat-title p").textContent).toBe("你的 Agent · 已删除，只能查看");
    expect(headModel()).toBeNull();
  });

  it("the details panel has a 模型 row above 操作 with the same picker, which saves the same way; its gear (管理供应商) leads to Settings › 模型供应商", async () => {
    const record = agentOf(AG1, { model: SITE_FREE });
    const patchAgent = vi.fn(keep(record));
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await openDetails();
    const row = sideModel();
    expect(row).not.toBeNull();
    const heading = [...side().querySelectorAll("h3")].find((h) => h.textContent === "操作");
    expect(row.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const button = within(row).getByRole("button", { name: "模型：小模型，点击更改" });
    expect(button.getAttribute("aria-haspopup")).toBe("dialog");
    await click(button);
    await click(rowOf("plain"));
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: { source: "provider", providerId: P1, model: "plain" }, reasoning: "none" });
    expect(within(sideModel()).getByRole("button", { name: /^模型：/ }).textContent).toBe("plain");
    expect(headModel().textContent).toBe("plain");
    // No 管理供应商 under the row: the gear of the menu (in every picker, the header's too).
    expect(within(sideModel()).queryByRole("button", { name: "管理供应商" })).toBeNull();
    await click(headModel());
    const gear = within(pickerPanel()).getByRole("button", { name: "管理供应商" });
    expect(gear.closest(".ams-grid")).not.toBeNull();
    await click(gear);
    expect(pickerPanel()).toBeNull();
    expect(screen.getByRole("heading", { name: "模型供应商" })).toBeTruthy();
  });

  it("a deleted Agent's details panel shows its model as a plain label", async () => {
    await openAgentChat({ agent: { deleted: true } });
    await openDetails();
    expect(sideModel().querySelector("dd").textContent).toBe("小模型");
    expect(within(sideModel()).queryByRole("button")).toBeNull();
  });
});

describe("switching the model on a phone (at most 600 px wide): the selector's own sheets — the menu, then a model's levels over it", () => {
  const PHONE = ["(max-width: 480px)", "(max-width: 600px)", "(max-width: 640px)", "(max-width: 860px)", "(max-width: 1099px)", "(prefers-reduced-motion:reduce)"];
  beforeEach(() => {
    window.matchMedia = (query) => ({ matches: PHONE.includes(query), media: query, addEventListener() {}, removeEventListener() {} });
  });
  afterEach(() => {
    delete window.matchMedia;
  });
  const headModel = () => document.querySelector(".chat-head .chat-title p button");
  const rowOf = (name) => pickerRow(name);
  const keep = (record) => vi.fn(async (_id, patch) => ({ ...record, ...patch }));
  const levelSheet = () => document.querySelector('.ams-popup[id$="-sub"]');
  const back = async () => {
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(60);
    });
    await flush();
  };

  it("a model that can think, chosen: nothing is saved yet; its levels rise as a second sheet (the menu still there, the model checked), at the level it would run at; a level confirmed saves model and level in one update and closes both", async () => {
    const patchAgent = keep(agentOf(AG1, { model: SITE_FREE, reasoning: "none" }));
    await openAgentChat({ agent: { reasoning: "high" }, providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    expect(pickerPanel().tagName).toBe("DIALOG");
    expect(pickerPanel().hasAttribute("data-modal")).toBe(true);
    await click(rowOf("gpt-x"));
    expect(patchAgent).not.toHaveBeenCalled();
    // The selector's own slider in a sheet of its own, its levels gpt-x's (不思考 … 很高), at 高.
    expect(levelSheet().tagName).toBe("DIALOG");
    expect(levelSheet().classList.contains("ams-sheet")).toBe(true);
    expect(levelSlider().getAttribute("max")).toBe("4");
    expect(sliderLevel()).toBe("高");
    expect(document.activeElement).toBe(levelSlider());
    expect(levelSheet().textContent).toMatch(/思考程度.*更快.*想得更深/);
    expect(pickerPanel()).not.toBeNull();
    expect(checkedRow()).toBe(rowOf("gpt-x"));
    slideTo(2);
    expect(sliderLevel()).toBe("中");
    confirmLevel();
    await flush();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "medium" });
    expect(levelSheet()).toBeNull();
    expect(pickerPanel()).toBeNull();
  });

  it("the levels put away (Esc, their mask or their close button): back to the menu, the model chosen; closing it then saves the model at the level it would run at, once", async () => {
    const patchAgent = keep(agentOf(AG1, { model: SITE_FREE, reasoning: "max" }));
    await openAgentChat({ agent: { reasoning: "max" }, providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("gpt-x"));
    fireEvent.keyDown(levelSlider(), { key: "Escape" });
    await flush();
    expect(levelSheet()).toBeNull();
    expect(checkedRow()).toBe(rowOf("gpt-x"));
    expect(patchAgent).not.toHaveBeenCalled();
    // Again (its pill), put away by a press on its mask (the dialog, outside its box).
    fireEvent.click(levelPill());
    fireEvent.click(levelSheet(), { clientX: 10, clientY: -10 });
    await flush();
    expect(levelSheet()).toBeNull();
    expect(pickerPanel()).not.toBeNull();
    // Again, put away by its close button.
    fireEvent.click(levelPill());
    await click(within(levelSheet()).getByRole("button", { name: "关闭" }));
    expect(levelSheet()).toBeNull();
    expect(document.activeElement).toBe(levelPill());
    // The menu closed (its own close button): gpt-x at 很高 (listing no levels, it is not offered 最高 on Chat Completions), one update.
    await click(within(pickerPanel()).getByRole("button", { name: "关闭" }));
    expect(pickerPanel()).toBeNull();
    expect(patchAgent).toHaveBeenCalledTimes(1);
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "xhigh" });
  });

  it("Back closes the levels first, then the menu, as it closes the app's layers; the model chosen is saved when the menu goes", async () => {
    const patchAgent = keep(agentOf(AG1, { model: SITE_FREE, reasoning: "none" }));
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("gpt-x"));
    expect(levelSheet()).not.toBeNull();
    await back();
    expect(levelSheet()).toBeNull();
    expect(pickerPanel()).not.toBeNull();
    expect(patchAgent).not.toHaveBeenCalled();
    await back();
    expect(pickerPanel()).toBeNull();
    expect(document.activeElement).toBe(headModel());
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: PROVIDER_MODEL, reasoning: "none" });
  });

  it("each opening shows the reading in the very sheet it opens — never the last opening's rows first, nor a menu of its own — then the rows in that same sheet", async () => {
    let models = () => MODELS;
    await openAgentChat({ providers: [providerOf()], handlers: { models: () => models() } });
    await click(headModel());
    expect(rowOf("gpt-x")).toBeTruthy();
    fireEvent.keyDown(document.activeElement, { key: "Escape" });
    await flush();
    expect(pickerPanel()).toBeNull();
    // The next opening's read held until the test lets it answer; every menu drawn meanwhile recorded as it comes.
    const reading = deferred();
    models = () => reading.promise;
    const drawn = [];
    const watch = new MutationObserver(() => {
      for (const el of document.querySelectorAll('.ams-popup[id$="-main"]:not([data-drawn])')) {
        el.setAttribute("data-drawn", "");
        drawn.push({ sheet: el.tagName === "DIALOG", rows: el.querySelectorAll('[role="option"]').length, text: el.textContent });
      }
    });
    watch.observe(document.body, { childList: true, subtree: true });
    fireEvent.click(headModel());
    await flush();
    expect(drawn[0].rows).toBe(0);
    expect(drawn[0].text).toContain("正在读取可用的模型…");
    expect(drawn[0].sheet).toBe(true);
    await act(async () => reading.resolve(MODELS));
    await flush();
    watch.disconnect();
    expect(rowOf("gpt-x")).toBeTruthy();
    expect(drawn.every((d) => d.sheet)).toBe(true);
    expect(drawn.slice(1).every((d) => d.rows > 0)).toBe(true);
  });

  it("drawn anew while open (the reading, then the rows), a tap on the chosen row's level chip opens its levels with the menu live behind them (nothing in it inert); a press on their mask puts them away, never the picker", async () => {
    const patchAgent = keep(agentOf(AG1, { model: PROVIDER_MODEL, reasoning: "high" }));
    await openAgentChat({ agent: { model: PROVIDER_MODEL, reasoning: "high" }, providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    expect(checkedRow()).toBe(rowOf("gpt-x"));
    fireEvent.pointerDown(levelPill());
    fireEvent.click(levelPill());
    await flush();
    expect(levelSheet()).not.toBeNull();
    expect(pickerPanel()).not.toBeNull();
    expect(pickerPanel().closest("[inert]")).toBeNull();
    expect(pickerPanel().querySelector("[inert]")).toBeNull();
    fireEvent.click(levelSheet(), { clientX: 10, clientY: -10 });
    await flush();
    expect(levelSheet()).toBeNull();
    expect(pickerPanel()).not.toBeNull();
    expect(patchAgent).not.toHaveBeenCalled();
  });

  it("a model with only 不思考: chosen, saved, closed (no levels)", async () => {
    const patchAgent = keep(agentOf(AG1, { model: SITE_FREE, reasoning: "none" }));
    await openAgentChat({ providers: [providerOf()], api: { patchAgent } });
    await click(headModel());
    await click(rowOf("plain"));
    expect(levelSheet()).toBeNull();
    expect(patchAgent).toHaveBeenCalledWith(AG1, { model: { source: "provider", providerId: P1, model: "plain" }, reasoning: "none" });
    expect(pickerPanel()).toBeNull();
  });
});

it("an empty conversation checks a silent paid hello before inviting the owner to write", async () => {
  await openAgentChat({
    agent: { model: SITE_PAID, persona: "测试" },
    messages: [],
    run: runOf(R1, "cancelled", { greets: true }),
    api: { getUsage: vi.fn(async () => usageOf()) },
  });
  expect(mainText()).not.toContain("说点什么吧");
  expect(mainText()).toContain("余额不足");
  expect(within(statusLine()).getByRole("button", { name: "换一个模型" })).toBeTruthy();
});
