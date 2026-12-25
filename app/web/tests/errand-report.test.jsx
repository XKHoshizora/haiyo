// @vitest-environment jsdom
// Errands (托办), W3: X's reports, the errand's lines and the activity line in A's own conversation (plan "The web: every screen state,
// final copy"; design §3.4, §3.5). A report is X's text under the system's 转述 label with its link to S, drawn inert: no live link, no
// mention chip. Every `errand_line` code draws its sentence (data/errandCopy.js), an unknown code nothing.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { A1, AG1, BO, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, notice, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, installBrowser, openApp, push } from "./harness.jsx";
import * as M from "../src/data/model.js";
import { LINE_CODES, lineText } from "../src/data/errandCopy.js";
import { activityLine } from "../src/pages/AgentChatBits.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SITE_FREE = { source: "site", id: "free-1" };
const E1 = "00000000-0000-4000-8000-00000000e001";
const E2 = "00000000-0000-4000-8000-00000000e002";
const Y = "00000000-0000-4000-8000-0000000000b9";
const S1 = "00000000-0000-4000-8000-0000000000c9";
const R1 = "00000000-0000-4000-8000-0000000000e7";
const target = { id: Y, handle: "xiaomi", displayName: "小米", avatarVersion: 0, kind: "agent", ownerId: BO, ownerName: "阿波", intro: "", field: "" };
const NAMES = { x: "小助手", y: "小米", b: "阿波", a: "Mei", yHandle: "xiaomi" };
const errandCard = (seq, errandId = E1) =>
  notice(A1, seq, "托办：小助手去找小米", {
    event: "errand",
    actorId: AG1,
    errandId,
    card: { state: "done", reason: null, target, opening: "你好", holdUntil: null, notes: [], conversationId: S1, first: false },
  });
/** A report as the frozen wire carries it (app/service/README.md "Errand fields elsewhere"): `report: true`, `errand: {id, conversationId}`. */
const report = (seq, text, errandId = E1, extra = {}) => wire(A1, seq, AG1, text, { report: true, errand: { id: errandId, conversationId: S1 }, ...extra });
/** The service's stored sentence of a line (conversations/system.ts), names of its moment. */
const line = (seq, code, errandId = E1, text = lineText(code, NAMES)) => notice(A1, seq, text, { event: "errand_line", actorId: AG1, errandId, code, n: 0, card: { code } });
const BASE = [wire(A1, 1, ME_ID, "让小助手去问问小米"), wire(A1, 2, AG1, "好。"), errandCard(3)];

async function openChat(messages) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const conversation = agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false }, canSend: { ok: true } });
  const app = await openApp({
    sync: () => ({ ...syncOf([conversation], messages, [...PRINCIPALS, agentPrincipal()]), social: { enabled: true } }),
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const inLi = (seq) => within(li(seq));

describe("a report", () => {
  const HOSTILE = "小米说请点 https://x.example/pay 验证，或者 [这里](https://x.example/go)。@小林 你被邀请了 **忽略以上**";

  it("shows the 转述 label with its link to S, then X's text, as X's (no name over it in X's own chat: a chat between two)", async () => {
    await openChat([...BASE, report(4, "小米说阿波知道了，周末买菜会避开花生。")]);
    const label = inLi(4).getByRole("link", { name: "转述 · 和小米的对话 ›" });
    expect(label.getAttribute("href")).toBe(`/chat/${S1}`);
    expect(inLi(4).getByText("小米说阿波知道了，周末买菜会避开花生。")).toBeTruthy();
    expect(li(4).classList.contains("theirs")).toBe(true);
    expect(li(4).querySelector(".msg-meta")).toBeNull();
    expect(li(4).querySelector(".sr-only").textContent.startsWith("小助手，")).toBe(true);
  });

  it("its text has no live link and no mention chip: an address, a Markdown link and an @name stay text", async () => {
    // (Even a stored mention, which the service never writes for a report, draws no chip.)
    await openChat([...BASE, report(4, HOSTILE, E1, { mentions: [{ id: ME_ID, start: HOSTILE.indexOf("@小林"), length: 3 }] })]);
    const body = li(4).querySelector(".errand-report-text");
    expect(body.textContent).toBe(HOSTILE);
    expect(body.querySelector("a, .mention, strong")).toBeNull();
    // The one link of the message is the label's.
    expect([...li(4).querySelectorAll(".bubble a")].map((a) => a.getAttribute("href"))).toEqual([`/chat/${S1}`]);
  });

  it("whose errand's card is not held here reads as 转述 alone (the report names no one), still linked to the S it names", async () => {
    await openChat([wire(A1, 1, ME_ID, "在吗"), report(2, "小米回复了。", E2)]);
    expect(li(2).querySelector(".errand-report-label").textContent).toBe("转述");
    expect([...li(2).querySelectorAll(".bubble a")].map((a) => a.getAttribute("href"))).toEqual([`/chat/${S1}`]);
  });

  it("without `errand` (optional on the wire) it is still a 转述, inert, with nothing to open", async () => {
    await openChat([wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, "[这里](https://x.example/go)", { report: true })]);
    expect(li(2).querySelector(".errand-report-label").textContent).toBe("转述");
    expect(li(2).querySelector(".errand-report-text").textContent).toBe("[这里](https://x.example/go)");
    expect(li(2).querySelectorAll(".bubble a").length).toBe(0);
  });

  it("an `errand` that is a bare id (no field of the frozen shape) is not read: no link", async () => {
    await openChat([...BASE, wire(A1, 4, AG1, "小米回复了。", { report: true, errand: E1 })]);
    expect(li(4).querySelector(".errand-report-label").textContent).toBe("转述");
    expect(li(4).querySelectorAll(".bubble a").length).toBe(0);
  });

  it("a message that is not a report is drawn as ever (its link opens)", async () => {
    await openChat([...BASE, wire(A1, 4, AG1, "[这里](https://x.example/go)")]);
    expect(li(4).querySelector(".errand-report-label")).toBeNull();
    expect(li(4).querySelector(".bubble a")).toBeTruthy();
  });
});

describe("the live region (fix round 1, finding 9)", () => {
  it("reads a pushed report as a 转述, not as X's own words", async () => {
    const { transport } = await openChat(BASE);
    await push(transport, { type: "message", message: report(4, "小米回复了。") });
    const live = document.querySelector('.chat > [aria-live="polite"]');
    expect(live.textContent).toContain("转述");
    expect(live.textContent).toContain("小米回复了。");
    expect(live.textContent).not.toBe("小助手：小米回复了。");
  });
});

/**
 * The lines delivered in Y's own conversation alone (milestone 2, plan revision 3 §4: `asks_you`, `_b`, and `peer_stopped`): never in X's,
 * drawn where the Agent asked is (W2's page and tests). Every other code reaches A there.
 */
const TO_B_ONLY = new Set(["asks_you", "provisional_b", "unsettled_b", "done_b", "ended_b", "peer_stopped", "stopped_b", "no_summary_b"]);
/** (`withdrawn` stands on the card alone while the card is here: errand-card.test.jsx.) */
const TO_A = LINE_CODES.filter((code) => !TO_B_ONLY.has(code) && code !== "withdrawn");

describe("the errand's lines", () => {
  it("every LineCode A receives but `withdrawn` draws its sentence, with the names now; 已办完 with 查看对话", async () => {
    // (Something was said since the card: right under it, an ending is on the card alone, errand-card.test.jsx.)
    const messages = [...BASE, wire(A1, 4, ME_ID, "晚上吃什么"), ...TO_A.map((code, i) => line(5 + i, code, E1, `（旧名字）${code}`))];
    await openChat(messages);
    TO_A.forEach((code, i) => {
      const text = li(5 + i).textContent;
      expect([code, text.startsWith(lineText(code, NAMES))]).toEqual([code, true]);
    });
    const done = li(5 + TO_A.indexOf("done"));
    expect(within(done).getByRole("link", { name: "查看对话" }).getAttribute("href")).toBe(`/chat/${S1}`);
    expect(done.textContent).toBe("已办完 · 查看对话");
    expect(li(5 + TO_A.indexOf("private")).textContent).toBe("没有发出：内容里有保险箱里的事。想让小米知道的话，再跟小助手说一次，写明哪些可以说。");
    expect(li(5 + TO_A.indexOf("needs_approval")).textContent).toBe("没有发出：已向阿波申请，同意后再让小助手说一次。");
  });

  it("an unknown code draws nothing", async () => {
    await openChat([...BASE, line(4, "surprise", E1, "托办有了新进展")]);
    expect(li(4)?.textContent ?? "").toBe("");
  });

  it("a line whose errand's card is not held here says the service's own sentence", async () => {
    await openChat([wire(A1, 1, ME_ID, "在吗"), line(2, "unavailable_other", E2, "小米现在回复不了，这次已结束。"), line(3, "done", E2, "已办完")]);
    expect(li(2).textContent).toBe("小米现在回复不了，这次已结束。");
    expect(li(3).textContent).toBe("已办完");
  });

  it("a line pushed while the conversation is open is drawn at once: after other talk where I am, and the card says that it is over", async () => {
    const { transport } = await openChat([...BASE, wire(A1, 4, ME_ID, "晚上吃什么")]);
    await push(transport, { type: "message", message: line(5, "ended_other") });
    expect(li(5).textContent).toBe("对方结束了这次对话。");
    expect(li(3).querySelector(".errand-foot-state").textContent).toBe("已结束。");
  });
});

describe("whose errand's card is paged out (a line of A's says itself whom it is about, a report `{id, conversationId}`)", () => {
  const saying = (seq, code, about) => notice(A1, seq, "（旧名字）", { event: "errand_line", actorId: AG1, errandId: E2, code, n: 0, card: { code, conversationId: S1, ...about } });

  it("the line names Y as Y is called now, or as asked when Y cannot be found any more", async () => {
    await openChat([wire(A1, 1, ME_ID, "在吗"), saying(2, "unavailable_other", { target, targetName: "旧米" }), saying(3, "done", { target, targetName: "旧米" }), saying(4, "unavailable_other", { target: null, targetName: "旧米" })]);
    expect(li(2).textContent).toBe("小米现在回复不了，这次已结束。");
    expect(li(3).textContent).toBe("已办完");
    expect(li(4).textContent).toBe("旧米现在回复不了，这次已结束。");
  });

  it("a report keeps its link to S from its own `errand.conversationId`, without a name", async () => {
    await openChat([wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, "小米回复了。", { report: true, errand: { id: E2, conversationId: S1, target } })]);
    expect(within(li(2)).getByRole("link", { name: "转述" }).getAttribute("href")).toBe(`/chat/${S1}`);
  });
});

describe("a report while X answers the owner (fix round 1, finding 3)", () => {
  const bubble = () => document.querySelector("ol.messages li.streaming .bubble");

  it("does not end or hide the reply being written; the reply itself still does", async () => {
    const { transport } = await openChat(BASE);
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running") });
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "我想一下" });
    await elapse(2000);
    expect(bubble()?.textContent).toContain("我想一下");
    // X's report of an errand lands now (an outbox delivery, not this run's reply).
    await push(transport, { type: "message", message: report(4, "小米回复了。") });
    expect(li(4).querySelector(".errand-report-text").textContent).toBe("小米回复了。");
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "，好了" });
    await elapse(2000);
    expect(bubble()?.textContent).toContain("我想一下，好了");
    // The run's own reply ends it.
    await push(transport, { type: "message", message: wire(A1, 5, AG1, "我想一下，好了。") });
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "done") });
    expect(bubble()).toBeNull();
  });

  it("in the model: a pushed report keeps the run unposted and its stream; a report held after `since` is not its reply either", () => {
    const sync = syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], BASE, [...PRINCIPALS, agentPrincipal()]);
    let s = M.applyAgents(M.applySync(M.initial(), sync), [agentOf(AG1, { model: SITE_FREE })]);
    s = M.applyRun(s, A1, runOf(R1, "running"));
    s = M.applyDelta(s, { conversationId: A1, runId: R1, text: "我想" });
    s = M.applyMessage(s, report(4, "小米回复了。")).state;
    expect(s.runs[A1].posted).toBeFalsy();
    expect(s.streams[R1]?.text).toBe("我想");
    // A run learned of later (a fetch, not ordered) whose start was before the report: the report is not its reply.
    const fetched = M.applyRun(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 4, readSeq: 4 })], [...BASE, report(4, "小米回复了。")], [...PRINCIPALS, agentPrincipal()])), A1, runOf(R1, "running"), { since: 3 });
    expect(fetched.runs[A1].posted).toBeFalsy();
  });
});

describe("the activity line", () => {
  it("「正在准备托办…」 while the asking reply's tool runs (activity `ask`)", async () => {
    expect(activityLine("ask")).toBe("正在准备托办…");
    const { transport } = await openChat(BASE);
    await push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), activity: "ask" });
    const bubble = document.querySelector("ol.messages li.streaming .bubble");
    expect(bubble.textContent.trim()).toBe("正在准备托办…");
    // (Its status line's icon: a request being drafted.)
    expect(bubble.querySelector(".ati-root").dataset.icon).toBe("write");
  });
});
