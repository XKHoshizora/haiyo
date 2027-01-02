// @vitest-environment jsdom
// External Agents (design 2026-12-01 revision 4; task W2), the pages: the mark in the chat's header, the members and the card; the owner's
// lines while their external Agent's reply is under way (and `replying` only once its run is running); the Agent's page with its 连接 card
// and its 留言 list (让 小助手 处理 / 全部让 小助手 处理 / 忽略, refused in a reduced form). Over the real data layer with the fake transport; the 留言
// routes are the service's, answered by a fake `fetch`.
import "./markdown-ready.js";
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { A1, AG1, AG2, ANN, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, group, notice, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, faceOf, flush, inSide, installBrowser, memberRow, openApp, openEverybody, push } from "./harness.jsx";
import { StoreProvider, emptyState } from "../src/data/store.jsx";
import { AgentCard } from "../src/pages/AgentCard.jsx";
import { CONNECT_COPY, CONNECT_FORGET_COMMAND, CONNECT_KEY_COMMAND, CONNECT_RESTART_COMMAND, connectCopyOf } from "../src/pages/ConnectAgent.jsx";
import { CONNECTION_COPY } from "../src/pages/Agents.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const R1 = "00000000-0000-4000-8000-0000000000e5";
const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's external Agent
const C1 = "00000000-0000-4000-8000-00000000c0a1";
const C2 = "00000000-0000-4000-8000-00000000c0a2";
const C3 = "00000000-0000-4000-8000-00000000c0a3";
/** The owner's view of an external Agent (agents/routes.ts `toView`'s `external`). */
const LOCAL = {
  product: "claude_code",
  family: "local",
  route: "cli",
  form: "full",
  billing: "key",
  billingSeen: "key",
  bound: true,
  online: true,
  processor: "Anthropic",
  version: "2.1.0",
  machine: "Mei 的笔记本",
};

const timeline = () => document.querySelector("ol.messages");
const bubble = () => timeline().querySelector("li.streaming");
const externalLine = () => timeline().querySelector('[data-testid="external-run-line"]')?.textContent ?? null;
const header = () => document.querySelector(".chat-head");
const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const inMain = () => within(document.querySelector(".main-col"));
const inList = () => within(document.querySelector(".list-col"));

/** My Agent 小助手 (`external`: its owner's view of it, none for an in-site one), its conversation, and `run` as `GET .../run` answers. */
async function openApp1({ desk = false, external = LOCAL, run = null, extra = [], extraMessages = [], principals = [], fields = () => ({}), handlers = {}, api = {} } = {}) {
  // (`fields()`: read at each answer, so a test changes the record and an `agent` push brings it.)
  const record = () => ({ ...agentOf(AG1, external ? { model: null, external } : { model: { source: "site", id: "free-1" } }), ...fields() });
  const conv = agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 });
  const messages = [wire(A1, 1, AG1, "你好"), wire(A1, 2, ME_ID, "在吗", { desk: !!desk, deskJob: desk === true }), ...extraMessages];
  return openApp({
    sync: () => ({ ...syncOf([conv, ...extra], messages, [...PRINCIPALS, { ...agentPrincipal(), ownerId: ME_ID }, ...principals]), social: { enabled: true } }),
    api: {
      listProviders: vi.fn(async () => ({ providers: [] })),
      getAgentContacts: vi.fn(async () => ({ policy: "ask", picked: false, picks: [], rows: [], conversations: [] })),
      getOthersUse: vi.fn(async () => ({ limit: "300", used: "0", proactive: "0", ownKeyPoints: "6", reached: false, byPerson: [], stopped: [], notice: false })),
      ...api,
    },
    handlers: { agents: () => ({ agents: [record()] }), agent: () => record(), run: () => ({ run }), models: () => MODELS, ...handlers },
  });
}
const openOwnChat = async (options) => {
  const app = await openApp1(options);
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
};

describe("the desk in my own chat", () => {
  const external = { ...LOCAL, route: "plugin", product: "deepseek_harness", ownerChat: true };
  const status = (state, resent = false) => ({ enabled: true, mode: "full", jobs: [{ seq: 2, requestId: "one", state, resent }] });

  it("a native transcript alone never polls and a completed job stops polling after its last read", async () => {
    const readDesk = vi.fn(async () => ({ enabled: true, jobs: [] }));
    await openOwnChat({ external, desk: "native", api: { readDesk } });
    await elapse(16_000);
    expect(readDesk).not.toHaveBeenCalled();
    cleanup();
    await openOwnChat({ external, desk: true, api: { readDesk } });
    expect(readDesk).toHaveBeenCalledTimes(1);
    await elapse(16_000);
    expect(readDesk).toHaveBeenCalledTimes(1);
  });

  it("an ordinary screen never asks for status and only an intersecting desk line starts polling", async () => {
    const readDesk = vi.fn(async () => status("claimed"));
    await openOwnChat({ external, api: { readDesk } });
    await elapse(16_000);
    expect(readDesk).not.toHaveBeenCalled();
    cleanup();
    let show;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb) { this.cb = cb; }
      observe(node) {
        if (node.dataset.deskSeq) show = (visible) => this.cb([{ target: node, isIntersecting: visible }]);
      }
      disconnect() {}
      unobserve() {}
    });
    try {
      await openOwnChat({ external, desk: true, api: { readDesk } });
      expect(readDesk).not.toHaveBeenCalled();
      show(true);
      await flush();
      expect(readDesk).toHaveBeenCalledWith(A1, [2]);
      const count = readDesk.mock.calls.length;
      show(false);
      await flush();
      await elapse(16_000);
      expect(readDesk).toHaveBeenCalledTimes(count);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("the line belongs to my message, one send stays, and withdrawing or stopping only names that request", async () => {
    let step = "waiting";
    const readDesk = vi.fn(async () => status(step));
    const controlDesk = vi.fn(async () => { step = "withdrawn"; return { ok: true }; });
    await openOwnChat({ external, desk: true, api: { readDesk, controlDesk } });
    const line = () => timeline().querySelector(".desk-line");
    expect(line()?.closest("li")?.classList.contains("mine")).toBe(true);
    expect(line()?.textContent).toContain("等电脑上线");
    expect(screen.getByText("现在 小助手 不问就能做任何事")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "发送" })).toHaveLength(1);
    await click(within(line()).getByText("撤回"));
    expect(controlDesk).toHaveBeenCalledWith(A1, "withdraw", "one");
    expect(line()?.textContent).toContain("已撤回");
    // Withdrawn is the line's last word: nothing is read for it any more.
    const reads = readDesk.mock.calls.length;
    await elapse(16_000);
    expect(readDesk).toHaveBeenCalledTimes(reads);
  });

  it("a line the computer is working on polls and its stop names only that request", async () => {
    let step = "waiting";
    const readDesk = vi.fn(async () => status(step));
    const controlDesk = vi.fn(async () => { step = "stopping"; return { ok: true }; });
    await openOwnChat({ external, desk: true, api: { readDesk, controlDesk } });
    const line = () => timeline().querySelector(".desk-line");
    step = "claimed";
    await elapse(2_010);
    expect(line()?.textContent).toContain("小助手 正在电脑上处理");
    await click(within(line()).getByText("停止"));
    expect(controlDesk).toHaveBeenCalledWith(A1, "stop", "one");
    expect(line()?.textContent).toContain("正在停止");
  });

  it("a stop says only what is known: 正在停止 until the computer has done it, then that what was done stays done", async () => {
    let step = "stopping";
    await openOwnChat({ external, desk: true, api: { readDesk: async () => status(step) } });
    const line = () => timeline().querySelector(".desk-line")?.textContent ?? "";
    expect(line()).toContain("正在停止");
    expect(line()).not.toContain("已停止");
    expect(within(timeline()).queryByRole("button", { name: "停止" })).toBeNull();
    step = "stopped";
    await elapse(2_010);
    expect(line()).toContain("已停止，已完成的操作不会撤销");
  });

  it("an ended line is polled no more; a lost handout offers a look, never a retry, and the receipt arriving removes the line", async () => {
    const readDesk = vi.fn(async () => status("uncertain"));
    const app = await openOwnChat({ external, desk: true, api: { readDesk } });
    const line = () => timeline().querySelector(".desk-line");
    expect(line()?.textContent).toContain("不确定电脑有没有做");
    expect(line()?.textContent).toContain("查看对话");
    expect(line()?.textContent).not.toContain("重新发送");
    const reads = readDesk.mock.calls.length;
    await elapse(60_000);
    expect(readDesk).toHaveBeenCalledTimes(reads);
    readDesk.mockResolvedValue({ enabled: true, mode: "ask", jobs: [] });
    // The computer's receipt: the answer arrives as a message.
    await push(app.transport, { type: "message", message: wire(A1, 3, AG1, "做好了", { desk: true }) });
    await flush();
    expect(readDesk.mock.calls.length).toBeGreaterThan(reads);
    expect(line()).toBeNull();
    expect(screen.getByText("现在有些操作会先问你")).toBeTruthy();
  });

  for (const state of ["topic", "expired"]) {
    it(`the one resend after ${state} sends the original owner text under a key named after that line`, async () => {
      const sendMessage = vi.fn(() => new Promise(() => {}));
      await openOwnChat({ external, desk: true, api: { readDesk: async () => status(state), sendMessage } });
      await click(within(timeline()).getByText("重新发送"));
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0][0]).toBe(A1);
      expect(sendMessage.mock.calls[0][1]).toMatchObject({ clientTxn: `resend-${A1}-2`, fresh: true });
      expect(sendMessage.mock.calls[0][1].text === wire(A1, 2, ME_ID, "在吗").text).toBe(true);
    });
  }

  it("a line already resent on another screen offers no second resend", async () => {
    await openOwnChat({ external, desk: true, api: { readDesk: async () => status("expired", true) } });
    expect(timeline().querySelector(".desk-line")?.textContent).toContain("没发出：电脑一直没上线 · 已重新发送");
    expect(within(timeline()).queryByText("重新发送")).toBeNull();
  });
});

describe("my external Agent's own conversation (§2.5)", () => {
  it("queued while my computer is offline: no reply being written, the offline line", async () => {
    await openOwnChat({ external: { ...LOCAL, online: false }, run: runOf(R1, "queued") });
    expect(bubble()).toBeNull();
    expect(externalLine()).toBe("你的电脑现在不在线，小助手 上线后会接着回复。");
  });

  it("queued and offered while online: neither (it is accepted within the minute)", async () => {
    await openOwnChat({ run: runOf(R1, "queued") });
    expect(bubble()).toBeNull();
    expect(externalLine()).toBeNull();
  });

  it("running: the reply being written, and 「已交给 Claude Code，可能要几分钟」", async () => {
    await openOwnChat({ run: runOf(R1, "running") });
    expect(bubble()).not.toBeNull();
    expect(externalLine()).toBe("已交给 Claude Code，可能要几分钟");
  });

  it("an in-site Agent's queued reply is being written as before, with no such line", async () => {
    await openOwnChat({ external: null, run: runOf(R1, "queued") });
    expect(bubble()).not.toBeNull();
    expect(externalLine()).toBeNull();
  });

  it("a completed reply shows its owner-only `via`: who replied and what paid, no model switch (W1 carried K5)", async () => {
    await openOwnChat({ extraMessages: [wire(A1, 3, AG1, "回好了", { via: { source: "external", product: "claude_code", billing: "subscription" } })] });
    const via = [...timeline().querySelectorAll(".msg-via")].map((el) => el.textContent);
    expect(via).toEqual(["由你自己的 Claude Code 回复 · 用你的订阅"]);
    expect(within(timeline()).queryByRole("button", { name: /模型/ })).toBeNull();
  });

  it("a failed reply of my external Agent says why in its own words, with 重试 (W1 carried K5)", async () => {
    await openOwnChat({ run: runOf(R1, "failed", { error: "agent_lost", retryable: true }) });
    const line = timeline().querySelector(".run-status");
    expect(line.textContent).toContain("和 Claude Code 的连接断了，不知道 小助手 回完没有，这次没有回复。可以重试。");
    expect(line.textContent).not.toContain("这次没有回复成功");
    expect(within(line).getByRole("button", { name: "重试" })).toBeTruthy();
  });

  it("an in-site Agent's failure keeps its words", async () => {
    await openOwnChat({ external: null, run: runOf(R1, "failed", { error: "busy", retryable: true }) });
    expect(timeline().querySelector(".run-status").textContent).toContain("服务出了点问题，这次没有回复，也没有扣费。可以重试。");
  });

  it("the header carries the mark and no model switch; an in-site Agent's header its model, no mark", async () => {
    await openOwnChat();
    expect(within(header()).getByText("外接 · Claude Code", { selector: ".tag" })).toBeTruthy();
    expect(within(header()).queryByRole("button", { name: /模型/ })).toBeNull();
    expect(header().textContent).not.toContain("未选模型");
    cleanup();
    await openOwnChat({ external: null });
    expect(header().textContent).not.toContain("外接");
    expect(header().textContent).toContain("小模型");
  });
});

describe("a group with someone else's external Agent", () => {
  const annbot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, external: { product: "hermes" } };
  const members = [
    { id: ME_ID, role: "speaker", isCreator: true },
    { id: ANN, role: "speaker", isCreator: false },
    { id: OAG, role: "speaker", isCreator: false },
  ];

  it("my external Agent mentioned in a group (fix round 1, finding 6): offline while queued, then 「已交给 …」 under its row", async () => {
    const mine = [...members, { id: AG1, role: "speaker", isCreator: false }];
    let slot = { agentId: AG1, state: "replying", run: runOf(R1, "queued") };
    const app = await openApp1({
      external: { ...LOCAL, online: false },
      extra: [group(G1, { members: mine, lastSeq: 1, readSeq: 1 })],
      principals: [annbot],
      handlers: { groupRuns: () => ({ runs: [slot] }) },
    });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    expect(externalLine()).toBe("你的电脑现在不在线，小助手 上线后会接着回复。");
    slot = { agentId: AG1, state: "replying", run: runOf(R1, "running") };
    app.transport.handlers.groupRuns = () => ({ runs: [slot] });
    await push(app.transport, { type: "run", conversationId: G1, agentId: AG1, run: runOf(R1, "running") });
    expect(externalLine()).toBe("已交给 Claude Code，可能要几分钟");
  });

  it("my message's 留言 receipts: one line per Agent, keyed by its id; a re-pushed expiry replaces that Agent's waiting line (W1 carried K6)", async () => {
    const RECEIPT = "安的助手 暂时不能自动回复，已告诉 小安。";
    const EXPIRED = "小安 7 天内没有处理这条留言，安的助手 不会回复它了。";
    const twin = "00000000-0000-4000-8000-0000000000ba";
    const receipts = (first) => [first, { agentId: twin, state: "waiting", text: RECEIPT }];
    const app = await openApp1({
      extra: [group(G1, { members: [...members, { id: twin, role: "speaker", isCreator: false }], lastSeq: 1, readSeq: 1 })],
      principals: [annbot, { ...agentPrincipal(twin, "annbot2", "安的助手"), ownerId: ANN, external: { product: "hermes" } }],
      extraMessages: [wire(G1, 1, ME_ID, "在吗", { receipts: receipts({ agentId: OAG, state: "waiting", text: RECEIPT }) })],
    });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    const lines = () => [...timeline().querySelectorAll(".msg-receipt")].map((el) => [el.dataset.agent, el.textContent]);
    expect(lines()).toEqual([
      [OAG, RECEIPT],
      [twin, RECEIPT],
    ]);
    await push(app.transport, { type: "message", message: wire(G1, 1, ME_ID, "在吗", { receipts: receipts({ agentId: OAG, state: "expired", text: EXPIRED }) }) });
    expect(lines()).toEqual([
      [OAG, EXPIRED],
      [twin, RECEIPT],
    ]);
  });

  it("its member row carries its mark, and 谁能看 counts it among the members", async () => {
    await openApp1({ extra: [group(G1, { members, lastSeq: 1, readSeq: 1 })], principals: [annbot] });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(screen.getByRole("button", { name: "群资料" }));
    // (A member is named once, in the list; who can read the chat says 群成员 and does not name them all a second time.)
    const side = document.querySelector(".side");
    expect(within(side).getAllByText("外接", { selector: ".tag" })).toHaveLength(1);
    expect(within(faceOf("安的助手")).getByRole("button").getAttribute("aria-label")).toBe("安的助手，外接 · Hermes Agent，主人：小安");
    expect(within(side).getByText("谁能看到这里的消息").nextElementSibling.textContent).toBe("群成员");
  });
});

describe("the mark everywhere an Agent is named, through one helper (W1 carried K1)", () => {
  const annbot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, external: { product: "hermes" } };
  const members = [
    { id: ME_ID, role: "speaker", isCreator: true },
    { id: ANN, role: "speaker", isCreator: false },
    { id: OAG, role: "speaker", isCreator: false },
  ];
  const openGroup = async (messages = []) => {
    await openApp1({ extra: [group(G1, { members, lastSeq: messages.length, readSeq: messages.length })], extraMessages: messages, principals: [annbot] });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  };
  const MARK = "外接 · Hermes Agent";

  it("a message's byline: the external Agent's carries its mark; a person's none", async () => {
    await openGroup([wire(G1, 1, OAG, "我来了"), wire(G1, 2, ANN, "欢迎")]);
    const meta = (seq) => timeline().querySelector(`li[data-msg="m${seq}"] .msg-meta`);
    expect(within(meta(1)).getByText(MARK, { selector: ".tag" })).toBeTruthy();
    expect(meta(2).textContent).not.toContain("外接");
  });

  it("the mention picker: the external Agent's option says its mark", async () => {
    await openGroup();
    fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: "@" } });
    const option = (name) => screen.getAllByRole("option").find((o) => o.querySelector("strong").textContent === name);
    expect(option("安的助手").textContent).toContain(MARK);
    expect(option("小安").textContent).not.toContain("外接");
  });

  it("the group's roster (群资料 · 群成员): the external Agent's row carries its mark, once", async () => {
    await openGroup();
    await click(screen.getByRole("button", { name: "群资料" }));
    await openEverybody();
    expect(within(memberRow("安的助手")).getAllByText(MARK, { selector: ".tag" })).toHaveLength(1);
    expect(memberRow("小安").textContent).not.toContain("外接");
  });

  describe("…and, where its processor is supplied, the company line beside the mark, by the same helper (fix round 1, finding 6)", () => {
    const LINE = "安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Nous Research 处理和保存。";
    const withProcessor = { ...annbot, external: { product: "hermes", processor: "Nous Research" } };
    const openWith = async (principal, messages = []) => {
      await openApp1({ extra: [group(G1, { members, lastSeq: messages.length, readSeq: messages.length })], extraMessages: messages, principals: [principal] });
      await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    };
    it("the byline, the mention picker and the roster say it; without a processor supplied, none says it", async () => {
      await openWith(withProcessor, [wire(G1, 1, OAG, "我来了"), wire(G1, 2, ANN, "欢迎")]);
      expect(timeline().querySelector('li[data-msg="m1"] .msg-meta').textContent).toContain(LINE);
      expect(timeline().querySelector('li[data-msg="m2"] .msg-meta').textContent).not.toContain("是外接的");
      fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: "@" } });
      const option = screen.getAllByRole("option").find((o) => o.querySelector("strong").textContent === "安的助手");
      expect(option.textContent).toContain(MARK);
      expect(option.textContent).toContain(LINE);
      fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: "" } });
      await click(screen.getByRole("button", { name: "群资料" }));
      await openEverybody();
      expect(memberRow("安的助手").textContent).toContain(LINE);
    });
    it("(none without a processor supplied)", async () => {
      await openWith(annbot, [wire(G1, 1, OAG, "我来了")]);
      expect(timeline().querySelector('li[data-msg="m1"] .msg-meta').textContent).not.toContain("是外接的");
    });
  });

  it("A's errand card: the recipient's mark and the company line beside it (`card.external`)", async () => {
    const card = {
      state: "drafting",
      reason: null,
      target: { id: OAG, handle: "annbot", displayName: "安的助手", avatarVersion: 0, kind: "agent", ownerId: ANN, ownerName: "小安", intro: "", field: "", external: { product: "hermes" } },
      external: { agentId: OAG, product: "hermes", processor: "Nous Research" },
      opening: null,
      holdUntil: null,
      notes: [],
      conversationId: null,
      first: false,
    };
    await openOwnChat({ principals: [annbot], extraMessages: [notice(A1, 3, "托办：小助手 去找 安的助手", { event: "errand", actorId: AG1, errandId: "00000000-0000-4000-8000-00000000e001", card })] });
    const li = timeline().querySelector('li[data-msg="m3"]');
    expect(within(li).getByText(MARK, { selector: ".tag" })).toBeTruthy();
    expect(li.querySelector(".errand-company").textContent).toBe("安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Nous Research 处理和保存。");
  });

  it("A's errand card whose `external` is my own Agent (X), to an in-site recipient: no mark on the recipient, and the processor disclosure is attributed to X (W1/W2 finishing, D / #2)", async () => {
    const insite = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN };
    const card = (processor) => ({
      state: "drafting",
      reason: null,
      target: { id: OAG, handle: "annbot", displayName: "安的助手", avatarVersion: 0, kind: "agent", ownerId: ANN, ownerName: "小安", intro: "", field: "" },
      external: { agentId: AG1, product: "claude_code", processor },
      opening: null,
      holdUntil: null,
      notes: [],
      conversationId: null,
      first: false,
    });
    await openOwnChat({
      principals: [insite],
      extraMessages: [
        notice(A1, 3, "托办：小助手 去找 安的助手", { event: "errand", actorId: AG1, errandId: "00000000-0000-4000-8000-00000000e002", card: card("Anthropic") }),
        notice(A1, 4, "托办：小助手 去找 安的助手", { event: "errand", actorId: AG1, errandId: "00000000-0000-4000-8000-00000000e003", card: card(null) }),
      ],
    });
    const li3 = timeline().querySelector('li[data-msg="m3"]');
    expect(li3.querySelector(".errand-mark")).toBeNull();
    expect(within(li3).queryByText(/外接/, { selector: ".tag" })).toBeNull();
    expect(li3.textContent).not.toContain("安的助手 是外接的");
    expect(li3.querySelector(".errand-company")?.textContent).toBe("小助手 是外接的 Claude Code，小助手 读到的内容会交给 Anthropic 处理和保存。");
    const li4 = timeline().querySelector('li[data-msg="m4"]');
    expect(li4.querySelector(".errand-mark")).toBeNull();
    expect(li4.querySelector(".errand-company")?.textContent).toBe("小助手 是外接的 Claude Code，小助手 读到的内容会交给 Claude Code 背后的公司和模型服务商 处理和保存。");
  });

  it("A's errand card with both Agents external (`card.external` a list): each company's line", async () => {
    const card = {
      state: "drafting",
      reason: null,
      target: { id: OAG, handle: "annbot", displayName: "安的助手", avatarVersion: 0, kind: "agent", ownerId: ANN, ownerName: "小安", intro: "", field: "", external: { product: "hermes" } },
      external: [{ agentId: AG1, product: "claude_code", processor: "Anthropic" }, { agentId: OAG, product: "hermes", processor: "Nous Research" }],
      opening: null,
      holdUntil: null,
      notes: [],
      conversationId: null,
      first: false,
    };
    await openOwnChat({ principals: [annbot], extraMessages: [notice(A1, 3, "托办：小助手 去找 安的助手", { event: "errand", actorId: AG1, errandId: "00000000-0000-4000-8000-00000000e004", card })] });
    const li = timeline().querySelector('li[data-msg="m3"]');
    expect(within(li).getByText(MARK, { selector: ".tag" })).toBeTruthy();
    expect(li.querySelector(".errand-company")?.textContent).toBe(
      "安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Nous Research 处理和保存。小助手 是外接的 Claude Code，小助手 读到的内容会交给 Anthropic 处理和保存。",
    );
  });

  it("B's errand card whose `external` is my own Agent (Y), visited by an in-site Agent: no mark on the visitor, and the processor disclosure is attributed to Y (W1/W2 finishing, D / #2)", async () => {
    const insite = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN };
    const received = (seq, errandId, processor) =>
      notice(A1, seq, "x", {
        event: "errand_received",
        actorId: AG1,
        errandId,
        external: { agentId: AG1, product: "claude_code", processor },
        card: { askedBy: { owner: "小安", agent: "安的助手" }, conversationId: "00000000-0000-4000-8000-0000000000c8", state: "open", cause: null, endedBy: null },
      });
    await openOwnChat({
      principals: [insite],
      extraMessages: [
        received(3, "00000000-0000-4000-8000-00000000e202", "Anthropic"),
        received(4, "00000000-0000-4000-8000-00000000e203", null),
      ],
    });
    const li3 = timeline().querySelector('li[data-msg="m3"]');
    expect(li3.querySelector(".errand-mark")).toBeNull();
    expect(within(li3).queryByText(/外接/, { selector: ".tag" })).toBeNull();
    expect(li3.textContent).not.toContain("安的助手 是外接的");
    expect(li3.querySelector(".errand-company")?.textContent).toBe("小助手 是外接的 Claude Code，小助手 读到的内容会交给 Anthropic 处理和保存。");
    const li4 = timeline().querySelector('li[data-msg="m4"]');
    expect(li4.querySelector(".errand-mark")).toBeNull();
    expect(li4.querySelector(".errand-company")?.textContent).toBe("小助手 是外接的 Claude Code，小助手 读到的内容会交给 Claude Code 背后的公司和模型服务商 处理和保存。");
  });

  const received = (seq, extra) =>
    notice(A1, seq, "x", {
      event: "errand_received",
      actorId: AG1,
      errandId: "00000000-0000-4000-8000-00000000e201",
      card: { askedBy: { owner: "小安", agent: "安的助手" }, conversationId: "00000000-0000-4000-8000-0000000000c8", state: "open", cause: null, endedBy: null },
      ...extra,
    });

  it("B's errand card with both Agents external (`system.external` a list): each company's line, on the card and in the chat list's row", async () => {
    const both = [{ agentId: OAG, product: "hermes", processor: "Nous Research" }, { agentId: AG1, product: "claude_code", processor: "Anthropic" }];
    await openOwnChat({ principals: [annbot], extraMessages: [received(3, { external: both })] });
    const li = timeline().querySelector('li[data-msg="m3"]');
    const lines = "安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Nous Research 处理和保存。小助手 是外接的 Claude Code，小助手 读到的内容会交给 Anthropic 处理和保存。";
    expect(li.querySelector(".errand-company")?.textContent).toBe(lines);
    expect(within(li).getByText(MARK, { selector: ".tag" })).toBeTruthy();
    expect(document.querySelector(".list-col .row-preview").textContent).toBe(`小安的安的助手替小安来找小助手谈一件事。${lines}`);
  });

  it("B's errand card: the visiting Agent's mark and its company line; an in-site visitor's card as before", async () => {
    await openOwnChat({ principals: [annbot], extraMessages: [received(3, { external: { agentId: OAG, product: "hermes", processor: null } }), received(4, {})] });
    const li = (seq) => timeline().querySelector(`li[data-msg="m${seq}"]`);
    expect(within(li(3)).getByText(MARK, { selector: ".tag" })).toBeTruthy();
    expect(li(3).querySelector(".errand-company").textContent).toBe("安的助手 是外接的 Hermes Agent，安的助手 读到的内容会交给 Hermes Agent 背后的公司和模型服务商 处理和保存。");
    expect(li(4).textContent).not.toContain("外接");
    expect(li(4).querySelector(".errand-company")).toBeNull();
  });
});

describe("a social conversation I watch (fix round 1, finding 1)", () => {
  const S1 = "00000000-0000-4000-8000-000000002001";
  const annbot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, external: { product: "hermes" } };
  const watched = {
    id: S1,
    type: "agent_social",
    title: null,
    myRole: "observer",
    closed: false,
    canSend: { ok: true },
    social: { participants: [AG1, OAG], agents: [{ id: AG1, ownerId: ME_ID }, { id: OAG, ownerId: ANN }] },
    members: [
      { id: OAG, role: "speaker", isCreator: false },
      { id: AG1, role: "speaker", isCreator: false },
      { id: ME_ID, role: "observer", isCreator: false },
    ],
    lastSeq: 0,
    readSeq: 0,
    unread: 0,
  };

  /** My Agent's page → 别人 → the conversation with 安的助手 (as an observing owner opens it). */
  async function openWatched(options) {
    await openApp1(options);
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("tab", { name: "参与的会话" }));
    await click(within(inMain().getByRole("list", { name: "小助手和别人的对话" })).getByText("安的助手", { selector: ".row-name" }).closest("button"));
  }

  it("the header carries each external end's mark, by name", async () => {
    await openWatched({ extra: [watched], principals: [annbot] });
    expect(within(header()).getByText("小助手 · 外接 · Claude Code", { selector: ".tag" })).toBeTruthy();
    expect(within(header()).getByText("安的助手 · 外接 · Hermes Agent", { selector: ".tag" })).toBeTruthy();
  });

  it("with in-site ends, no mark (as before)", async () => {
    const { external: _none, ...inSite } = annbot;
    await openWatched({ external: null, extra: [watched], principals: [inSite] });
    expect(header().textContent).not.toContain("外接");
  });
});

describe("the card of someone else's external Agent (§3.5)", () => {
  const stateWith = () => ({ ...emptyState(), account: { id: ME_ID }, social: { enabled: true }, agentContacts: { mine: [], waiting: [] } });
  it("carries the mark and 「由 {主人} 自己的 {产品} 回复」", () => {
    render(
      <StoreProvider initialState={stateWith()}>
        <AgentCard agent={{ id: OAG, handle: "annbot", displayName: "安的助手", ownerId: ANN, ownerName: "小安", intro: "", field: "", external: { product: "hermes" } }} />
      </StoreProvider>,
    );
    const card = document.querySelector(".agent-found");
    expect(within(card).getByText("外接 · Hermes Agent", { selector: ".tag" })).toBeTruthy();
    expect(card.textContent).toContain("由 小安 自己的 Hermes Agent 回复");
  });

  it("an in-site Agent's card is as before: no mark, no such line", () => {
    render(
      <StoreProvider initialState={stateWith()}>
        <AgentCard agent={{ id: OAG, handle: "annbot", displayName: "安的助手", ownerId: ANN, ownerName: "小安", intro: "", field: "" }} />
      </StoreProvider>,
    );
    const card = document.querySelector(".agent-found");
    expect(card.textContent).not.toContain("外接");
    expect(card.textContent).not.toContain("自己的");
  });
});

// ───────── the Agent's page

/** A fake `fetch` answering the 留言 routes from `answers` (method + path → body or ApiError-like {status, error}); `sent` records them. */
function fakeFetch(answers) {
  const sent = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (path, init = {}) => {
    const key = `${init.method ?? "GET"} ${path}`;
    sent.push({ key, body: init.body ? JSON.parse(init.body) : undefined });
    // (An answer may be a promise: held until the test lets it go.)
    const answer = await (typeof answers[key] === "function" ? answers[key](sent[sent.length - 1].body) : answers[key]);
    const status = answer?.status ?? (answer === undefined ? 404 : 200);
    const body = answer?.status ? { error: answer.error } : answer ?? { error: "not_found" };
    return { ok: status < 300, status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  });
  return sent;
}
const WAITING = `/api/agents/${AG1}/waiting`;
const listOf = (fields = {}) => ({
  form: "full",
  releasable: true,
  formLine: null,
  notice: "小安 给 你的 小助手 留了言",
  groups: [
    {
      conversation: { id: G1, type: "group", title: "周末小组" },
      sender: { id: ANN, displayName: "小安" },
      lane: "others",
      errand: false,
      calls: [
        { id: C1, seq: 3, text: "帮我看看\n第二行", at: "2026-11-16T03:00:00.000Z", expiresAt: "2026-11-23T03:00:00.000Z", retry: false, lane: "others", errand: false },
        { id: C2, seq: 5, text: "周末去哪\n更多", at: "2026-11-16T03:05:00.000Z", expiresAt: "2026-11-23T03:05:00.000Z", retry: false, lane: "others", errand: false },
      ],
      firstLine: "周末去哪",
      at: "2026-11-16T03:05:00.000Z",
      retry: false,
    },
    {
      conversation: { id: A1, type: "agent_social", title: null },
      sender: null,
      lane: "others",
      errand: true,
      calls: [{ id: C3, seq: 2, text: "在吗", at: "2026-11-16T02:00:00.000Z", expiresAt: "2026-11-23T02:00:00.000Z", retry: true, lane: "others", errand: true }],
      firstLine: "在吗",
      at: "2026-11-16T02:00:00.000Z",
      retry: true,
    },
  ],
  ...fields,
});

async function openPage(external = LOCAL) {
  await openApp1({ external });
  fireRail();
  await flush();
  await click(inList().getByText("小助手", { selector: ".row-name" }));
}
const fireRail = () => rail(/^Agent/).click();
const openWaiting = async () => click(inMain().getByRole("tab", { name: "留言" }));
const waitingSection = () => document.querySelector('[aria-label="留言"]');

describe("my external Agent's page", () => {
  it("the list row carries the mark in place of a model; 未连接 when it is not bound", async () => {
    await openApp1({ external: { ...LOCAL, bound: false } });
    fireRail();
    await flush();
    const row = inList().getByText("小助手", { selector: ".row-name" }).closest("button");
    expect(row.textContent).toContain("外接 · Claude Code");
    expect(row.textContent).not.toContain("未选择模型");
    expect(within(row).getByText("未连接", { selector: ".tag" })).toBeTruthy();
  });

  it("the 连接 card: product and version, route, device, connected and online, form, what pays", async () => {
    await openPage({ ...LOCAL, online: false });
    const main = document.querySelector(".main-col").textContent;
    for (const text of ["Claude Code 2.1.0", "命令行", "Mei 的笔记本", "已连接 · 不在线", "全部功能", "我自己的 Anthropic API key · 检测到：API key", "电脑睡眠或关机时，小助手 不在线。"]) {
      expect(main).toContain(text);
    }
    // (Offline once paired: the line that brings it back needs no code — the pairing's is spent; on a key it asks for the key again, the
    // window keeping none — key billing D1. No window runs: it says to run the line in a terminal, never to stop a window — F9.)
    expect(main).toContain(CONNECT_COPY.keyStart("Anthropic"));
    expect(main).not.toContain("Ctrl+C");
    expect(document.querySelector('[aria-label="连接"] .connect-command').textContent).toBe(CONNECT_KEY_COMMAND(undefined, false));
    // (Review BLOCK 7: a site that hands out no connector — its distribution switch off, the default — gives a tester's line, from Haiyo's
    // code, and says where it is run; nothing to download.)
    expect(CONNECT_KEY_COMMAND(undefined, false)).toMatch(/^node app\/connector\/bin\/haiyo-connect\.mjs --site /);
    expect(main).toContain(CONNECT_COPY.testerWhere);
    expect(document.querySelector('[aria-label="连接"] a[download]')).toBeNull();
    // (No model of the site: neither its model nor its thinking level is offered.)
    expect(main).not.toContain("未选择");
    expect(main).not.toContain("思考程度");
    // (On a key the self-check saw, the full form answers others by itself: no line about 留言 waiting for the owner.)
    expect(main).not.toContain(CONNECTION_COPY.othersWait("小助手"));
  });

  it("a reduced form says why and the 仅主人 line; a subscription seen where a key was declared says so", async () => {
    await openPage({ ...LOCAL, form: "owner_only", formWhy: "还没做过隔离实验", billingSeen: "subscription" });
    const main = document.querySelector(".main-col").textContent;
    expect(main).toContain("仅主人");
    expect(main).toContain("还没做过隔离实验");
    expect(main).toContain("暂时只回复主人：还没能确认 小助手 不会读到你电脑上的私人设置。");
    expect(main).toContain("检测到 Claude Code 正在用订阅登录，别人找 小助手 会先给你留言，直到改用 key。");
  });

  it("its computer's self-check failed (`checkFailed`): bound and online, yet never 可回复 — 不能回复, and the card says what to do (review #31)", async () => {
    await openApp1({ external: { ...LOCAL, checkFailed: true } });
    fireRail();
    await flush();
    const row = inList().getByText("小助手", { selector: ".row-name" }).closest("button");
    expect(within(row).getByText("不能回复", { selector: ".tag" })).toBeTruthy();
    expect(row.textContent).not.toContain("可回复");
    await click(row);
    const main = document.querySelector(".main-col");
    expect([...main.querySelectorAll(".tag")].map((t) => t.textContent)).not.toContain("可回复");
    const card = main.querySelector('[aria-label="连接"]');
    expect(card.textContent).toContain(CONNECT_COPY.selfCheckFailedNow("小助手", "Claude Code"));
    expect(card.querySelector(".connect-command").textContent).toBe(CONNECT_KEY_COMMAND(undefined, false));
    expect(card.textContent).not.toContain(CONNECT_COPY.keyRefused("小助手", "Anthropic"));
  });

  it("its window's key refused (`keyRefused`, key billing D6): the card says so and what to do — the line asking for a key again; on a subscription, the line as before", async () => {
    await openApp1({ external: { ...LOCAL, keyRefused: true } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }).closest("button"));
    const card = document.querySelector('.main-col [aria-label="连接"]');
    expect(card.textContent).toContain(CONNECT_COPY.keyRefused("小助手", "Anthropic"));
    expect(card.textContent).not.toContain(CONNECT_COPY.selfCheckFailedNow("小助手", "Claude Code"));
    // Its window runs (online): the line says how to stop it, in the same words as the notice (F9).
    expect(card.textContent).toContain(CONNECT_COPY.keyRun("Anthropic"));
    const stop = "在电脑上运行那一行的窗口里按 Ctrl+C 停下";
    expect(CONNECT_COPY.keyRun("Anthropic")).toContain(stop);
    // (Review B6) The page cannot know where the refused key came from or whether a saved one was deleted: it never says 「已删除」, and
    // sends the owner to the window, which says both and how to change the key.
    expect(CONNECT_COPY.keyRefused("小助手", "Anthropic")).not.toContain("已删除");
    expect(CONNECT_COPY.keyRefused("小助手", "Anthropic")).toContain("电脑上那个窗口里");
    expect(card.querySelector(".connect-command").textContent).toBe(CONNECT_KEY_COMMAND(undefined, false));
    expect(CONNECT_KEY_COMMAND(undefined, false)).toBe(`${CONNECT_RESTART_COMMAND(undefined, false)} --key`);
    expect(card.textContent).not.toContain("它");
    // (K7) Where the key it uses is kept, and the line that deletes it — never the key.
    expect(card.textContent).toContain(CONNECT_COPY.keyKept);
    expect(card.querySelector(".connect-forget-command").textContent).toBe(CONNECT_FORGET_COMMAND(undefined, false));
    expect(CONNECT_FORGET_COMMAND(undefined, false)).toBe(`${CONNECT_RESTART_COMMAND(undefined, false)} --forget-key`);
    cleanup();
    await openApp1({ external: { ...LOCAL, billing: "subscription", billingSeen: "subscription", online: false } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }).closest("button"));
    expect(document.querySelector('.main-col [aria-label="连接"] .connect-command').textContent).toBe(CONNECT_RESTART_COMMAND(undefined, false));
    // A subscription Agent's computer keeps no key: no line to delete one.
    expect(document.querySelector('.main-col [aria-label="连接"] .connect-forget-command')).toBeNull();
  });

  it("the key lines claim nothing the site cannot know (EXTK-K6): no key said to be kept or deleted when none may have been saved; every system named", () => {
    // The card does not know whether its computer remembered a key (one is kept only after a reply went through on it; nothing on a computer
    // without a keychain): the line says when one is kept and how to delete one, never that one was used.
    expect(CONNECT_COPY.keyKept).not.toMatch(/^用过的/);
    expect(CONNECT_COPY.keyKept).toContain("回复成功");
    for (const os of ["Windows", "Mac", "Linux"]) expect(CONNECT_COPY.keyKept).toContain(os);
    for (const os of ["Windows", "Mac", "Linux"]) expect(CONNECT_COPY.keyStart("Anthropic")).toContain(os);
    // A refused key may never have been saved (typed in this window), or be the window's ANTHROPIC_API_KEY while a saved one stays (review
    // B6): no deletion is claimed, not even conditionally — the window says what happened.
    const refused = CONNECT_COPY.keyRefused("小助手", "Anthropic");
    expect(refused).not.toContain("删除");
    expect(refused).toContain("电脑上那个窗口里");
    expect(refused).not.toContain("它");
  });

  it("a self-check that passed (or none reported) reads 可回复 as before", async () => {
    await openApp1({ external: { ...LOCAL, checkFailed: false } });
    fireRail();
    await flush();
    const row = inList().getByText("小助手", { selector: ".row-name" }).closest("button");
    expect(within(row).getByText("可回复", { selector: ".tag" })).toBeTruthy();
  });

  it("a DeepSeek Harness Agent (connected through its desktop plugin): 连接方式 插件; offline, its app opened again brings it back — no line, no window, nothing to run", async () => {
    const DSH_LOCAL = { ...LOCAL, product: "deepseek_harness", route: "plugin", billing: "subscription", billingSeen: "unknown", processor: null, version: null, online: false };
    const words = connectCopyOf("deepseek_harness");
    await openPage(DSH_LOCAL);
    const card = document.querySelector('.main-col [aria-label="连接"]');
    for (const text of ["DeepSeek Harness", "插件", "Mei 的笔记本", "已连接 · 不在线", "全部功能", "电脑睡眠或关机时，小助手 不在线。"]) expect(card.textContent).toContain(text);
    expect(card.textContent).toContain(words.restart("小助手"));
    expect(card.textContent).not.toContain(CONNECT_COPY.restart("小助手"));
    expect(card.querySelector(".connect-command")).toBeNull();
    expect(card.textContent).not.toMatch(/命令行|终端|窗口|那一行|Ctrl\+C/);
    cleanup();
    // Its safety check (the command line's — never reported for a plugin), were it reported: the plugin's way, still no line.
    await openPage({ ...DSH_LOCAL, online: true, checkFailed: true });
    const failed = document.querySelector('.main-col [aria-label="连接"]');
    expect(failed.textContent).toContain(words.selfCheckFailedNow("小助手", "DeepSeek Harness"));
    expect(failed.textContent).not.toContain(CONNECT_COPY.selfCheckFailedNow("小助手", "DeepSeek Harness"));
    expect(failed.querySelector(".connect-command")).toBeNull();
    expect(failed.textContent).not.toMatch(/终端|窗口|那一行/);
  });

  it("a DeepSeek Harness Agent's 连接 card says whether chatting with it in DeepSeek Harness is allowed, and how to allow it; a command-line Agent's says nothing of it", async () => {
    const DSH_LOCAL = { ...LOCAL, product: "deepseek_harness", route: "plugin", billing: "subscription", billingSeen: "unknown", processor: null, version: null };
    const card = () => document.querySelector('.main-col [aria-label="连接"]').textContent;
    await openPage({ ...DSH_LOCAL, ownerChat: true });
    expect(card()).toContain("在 DeepSeek Harness 里聊天");
    expect(card()).toContain("已允许");
    expect(card()).not.toContain("未允许");
    cleanup();
    await openPage({ ...DSH_LOCAL, ownerChat: false });
    expect(card()).toContain("在 DeepSeek Harness 里聊天");
    expect(card()).toContain("未允许（重新连接时可以打开）");
    cleanup();
    // A service from before the grant (no field): no row, nothing guessed.
    await openPage(DSH_LOCAL);
    expect(card()).not.toContain("在 DeepSeek Harness 里聊天");
    cleanup();
    await openPage({ ...LOCAL, ownerChat: false });
    expect(card()).not.toContain("在 DeepSeek Harness 里聊天");
  });

  it("a hosted assistant: 托管在 its company, no device, no online state", async () => {
    await openPage({ product: "grok", family: "hosted", route: "mcp", form: "full", billing: "vendor", billingSeen: "unknown", bound: true, processor: "xAI" });
    const main = document.querySelector(".main-col").textContent;
    expect(main).toContain("托管在 xAI");
    expect(main).not.toContain("在线");
  });

  // W1 carried K4 (W2 re-review #5): 编辑 of an external Agent asks for no model, offers none of what generates a reply on the site's side
  // (§2.1: proactive, whisper elsewhere, web search; the model, its levels, 帮我起草), and a rename saves the name alone.
  it("(编辑 opens the editor)", async () => {
    await openPage();
    await click(inMain().getByRole("button", { name: /编辑/ }));
    expect(document.querySelector(".main-col form, .main-col [aria-label]")).not.toBeNull();
  });
  it("editing an external Agent does not ask for a model, nor offer what the site would generate", async () => {
    // (The site offers proactive replies and web search here: an in-site Agent's form would show both.)
    await openApp1({ handlers: { models: () => ({ ...MODELS, proactiveAvailable: true, webSearchAvailable: true }) } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("button", { name: /编辑/ }));
    const main = document.querySelector(".main-col").textContent;
    for (const text of ["请先选择一个模型", "还没有可用的模型", "正在读取可用的模型", "思考程度", "主动参与群聊", "群里没找到时悄悄告诉我", "联网搜索", "帮我起草"]) expect(main).not.toContain(text);
    expect(main).toContain("由你自己的 Claude Code 回复");
    expect(inMain().getByRole("button", { name: "保存" }).disabled).toBe(false);
  });
  it("a renamed external Agent saves its name alone", async () => {
    const sent = [];
    await openApp1({ api: { patchAgent: async (id, body) => (sent.push([id, body]), { ...agentOf(AG1, { model: null, external: LOCAL }), name: body.name }) } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("button", { name: /编辑/ }));
    const name = inMain().getByLabelText("名称");
    fireEvent.change(name, { target: { value: "新名字" } });
    await click(inMain().getByRole("button", { name: "保存" }));
    expect(sent).toEqual([[AG1, { name: "新名字" }]]);
  });

  it("a hosted assistant has no 留言 tab (fix round 1, finding 9)", async () => {
    await openPage({ product: "grok", family: "hosted", route: "mcp", form: "full", billing: "vendor", bound: true, processor: "xAI" });
    expect(inMain().queryByRole("tab", { name: "留言" })).toBeNull();
  });

  it("an in-site Agent's page has no 连接 card and no 留言 tab", async () => {
    await openPage(null);
    expect(inMain().queryByRole("tab", { name: "留言" })).toBeNull();
    expect(document.querySelector(".main-col").textContent).not.toContain("连接方式");
  });
});

describe("the 连接 card's handlers (§8.4; W1 carried K8): against the design's wire, answered by a fake fetch", () => {
  const EXT = `/api/agents/${AG1}/external`;
  const card = () => document.querySelector('[aria-label="连接"]');
  const inCard = () => within(card());

  it("断开 asks nothing twice (it is undone by 重新连接): the route at once (204), what came of it, 重新连接 offered, 断开 no more", async () => {
    const sent = fakeFetch({ [`POST ${EXT}/disconnect`]: { status: 204 } });
    await openPage();
    await click(inCard().getByRole("button", { name: "断开" }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(sent.find((s) => s.key === `POST ${EXT}/disconnect`).body).toEqual({});
    expect(card().textContent).toContain("已断开。小助手 不再回复，正在回复的已取消。想再用，按「重新连接」。");
    expect(card().textContent).toContain("未连接");
    expect(inCard().getByRole("button", { name: "重新连接" })).toBeTruthy();
    expect(inCard().queryByRole("button", { name: "断开" })).toBeNull();
  });

  it("an assistant connected by URL: why it answers me alone in words true of it, its 留言 where I read them, no doorbell; 断开, then 重新连接 is the address again", async () => {
    const sent = fakeFetch({ [`POST ${EXT}/disconnect`]: { status: 204 } });
    const CLOUD = { product: "grok", family: "hosted", route: "mcp", form: "owner_only", billing: "subscription", billingSeen: "unknown", bound: true, online: false, processor: "xAI" };
    await openPage(CLOUD);
    expect(document.querySelector(".main-col header").textContent).toContain("已连接");
    expect(inMain().getByRole("tab", { name: "留言" })).toBeTruthy();
    expect(card().textContent).toContain("小助手 只回复你，只在和你的私聊里。别人写的话只留在 Haiyo，不会交给 Grok Bot。");
    for (const no of ["电脑", "门铃", "不在线"]) expect(card().textContent).not.toContain(no);
    expect(inCard().queryByRole("button", { name: "重新连接" })).toBeNull();
    await click(inCard().getByRole("button", { name: "断开" }));
    expect(sent.some((s) => s.key === `POST ${EXT}/disconnect`)).toBe(true);
    expect(card().textContent).toContain("已断开。Grok Bot 从现在起看不到你写给 小助手 的话，也不能回复。");
    await click(inCard().getByRole("button", { name: "重新连接" }));
    expect(card().querySelector("code").textContent).toBe(`${window.location.origin}/api/mcp`);
    expect(sent.some((s) => s.key.includes("/pairings"))).toBe(false);
  });

  it("a refused 断开 says why in a sentence, never the code, and 断开 stays offered", async () => {
    fakeFetch({ [`POST ${EXT}/disconnect`]: { status: 500, error: "internal" } });
    await openPage();
    await click(inCard().getByRole("button", { name: "断开" }));
    expect(inCard().getByRole("alert")).toBeTruthy();
    expect(card().textContent).not.toContain("internal");
    expect(inCard().getByRole("button", { name: "断开" })).toBeTruthy();
  });

  it("定时处理 stays hidden even for a full form", async () => {
    await openPage(LOCAL);
    expect(card().textContent).not.toContain("定时处理");
    expect(inCard().queryByRole("button", { name: "定时处理…" })).toBeNull();
  });

  it("Grok's doorbell key: set or not (never shown), 更换 sends the new key once and says so; empty, nothing to send", async () => {
    const sent = fakeFetch({ [`PUT ${EXT}/doorbell`]: { rotatedAt: "2026-12-03T10:00:00.000Z" } });
    await openPage({ product: "grok", family: "hosted", route: "mcp", form: "full", billing: "vendor", bound: true, processor: "xAI", doorbell: true });
    expect(card().textContent).toContain("门铃 key已设置");
    await click(inCard().getByRole("button", { name: "更换" }));
    const box = inCard().getByLabelText("新的门铃 key");
    expect(box.getAttribute("type")).toBe("password");
    expect(inCard().getByRole("button", { name: "保存" }).disabled).toBe(true);
    fireEvent.change(box, { target: { value: "sk-new" } });
    await click(inCard().getByRole("button", { name: "保存" }));
    expect(sent.find((s) => s.key === `PUT ${EXT}/doorbell`).body).toEqual({ key: "sk-new" });
    expect(card().textContent).toContain("门铃 key 已更换。");
    expect(card().textContent).not.toContain("sk-new");
  });

  it("re-pair A, select B before 确认 answers, and refresh fails: A's record still takes the confirmed machine (W1/W2 finishing, C / #3)", async () => {
    let polled = 0;
    let releaseConfirm;
    let reads = 0;
    fakeFetch({
      "POST /api/external/pairings": { code: "UNMT9999", expiresAt: "2026-12-03T10:10:00.000Z" },
      "GET /api/external/pairings/UNMT9999": () =>
        polled++ === 0
          ? { state: "open", claim: null, connectionId: null }
          : { state: "claimed", claim: { machine: "Mei 的新电脑", os: "macos", products: ["claude_code"], check: "551203" }, connectionId: null },
      "POST /api/external/pairings/UNMT9999/confirm": () =>
        new Promise((resolve) => {
          releaseConfirm = () => resolve({ connectionId: "00000000-0000-4000-8000-00000000cc09" });
        }),
    });
    const two = { ...agentOf(AG2, { model: null, external: LOCAL }), handle: "two", name: "二号" };
    const listAgents = async () => {
      reads += 1;
      throw Object.assign(new Error("internal"), { status: 500, code: "internal" });
    };
    await openApp1({
      external: LOCAL,
      principals: [{ ...agentPrincipal(AG2, "two", "二号"), ownerId: ME_ID }],
      handlers: { agents: () => ({ agents: [agentOf(AG1, { model: null, external: LOCAL }), two] }) },
      api: { listAgents },
    });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inCard().getByRole("button", { name: "重新连接" }));
    await elapse(2000);
    await elapse(2000);
    await click(inCard().getByRole("button", { name: "确认" }));
    await click(inList().getByText("二号", { selector: ".row-name" }));
    releaseConfirm();
    await flush();
    expect(reads).toBe(1);
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    expect(card().textContent).toContain("Mei 的新电脑");
    expect(card().textContent).toContain("已连接");
  });

  it("断开 confirmed while the record cannot be read again: the card says 未连接 (not 已连接), and offers to read it again (fix round 1, finding 9)", async () => {
    // (The card's record read, `actions.loadAgents`: refused until `failing` is cleared.)
    let failing = true;
    fakeFetch({ [`POST ${EXT}/disconnect`]: {} });
    const listAgents = async () => {
      if (failing) throw Object.assign(new Error("internal"), { status: 500, code: "internal" });
      return { agents: [agentOf(AG1, { model: null, external: { ...LOCAL, bound: false, online: false } })] };
    };
    await openApp1({ api: { listAgents } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inCard().getByRole("button", { name: "断开" }));
    await flush();
    expect(card().textContent).toContain("已断开。");
    expect(card().textContent).toContain("未连接");
    expect(card().textContent).not.toContain("已连接");
    failing = false;
    await click(inCard().getByRole("button", { name: "重新读取" }));
    await flush();
    expect(inCard().queryByRole("button", { name: "重新读取" })).toBeNull();
    // (The record read again is what the card shows now.)
    expect(card().textContent).toContain("未连接 · 不在线");
  });

  it("断开 confirmed, the record read again refused: the header and the card both say it is not connected — never 可回复 — and an unrelated model update brings 已连接 back to neither (W1/W2 finishing, A / #9)", async () => {
    fakeFetch({ [`POST ${EXT}/disconnect`]: {} });
    const listAgents = async () => {
      throw Object.assign(new Error("internal"), { status: 500, code: "internal" });
    };
    const { transport } = await openApp1({ api: { listAgents } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    const head = () => document.querySelector(".main-col h2");
    expect(head().textContent).toContain("可回复");
    await click(inCard().getByRole("button", { name: "断开" }));
    await flush();
    const check = () => {
      expect(head().textContent).toContain("未连接");
      expect(head().textContent).not.toContain("可回复");
      expect(card().textContent).toContain("已断开。");
      expect(card().textContent).toContain("未连接");
      expect(card().textContent).not.toContain("已连接");
      expect(card().textContent).not.toContain("在线");
      // (The list row too: one record, read by all.)
      const rowText = inList().getByText("小助手", { selector: ".row-name" }).closest("button").textContent;
      expect(rowText).toContain("未连接");
      expect(rowText).not.toContain("可回复");
    };
    check();
    // (Something else in the model changes: a 留言 push for this Agent.)
    push(transport, { type: "waiting", agentId: AG1 });
    await flush();
    check();
  });

  it("重新连接: the pairing again for this Agent — its code and the one line, the six digits, 确认 sending them — and what came of it", async () => {
    let polled = 0;
    const sent = fakeFetch({
      "POST /api/external/pairings": { code: "WXYZ6789", expiresAt: "2026-12-03T10:10:00.000Z" },
      "GET /api/external/pairings/WXYZ6789": () =>
        polled++ === 0
          ? { state: "open", claim: null, connectionId: null }
          : { state: "claimed", claim: { machine: "Mei 的新电脑", os: "macos", products: ["claude_code"], check: "105822" }, connectionId: null },
      "POST /api/external/pairings/WXYZ6789/confirm": { connectionId: "00000000-0000-4000-8000-00000000cc02" },
    });
    await openPage({ ...LOCAL, bound: false });
    await click(inCard().getByRole("button", { name: "重新连接" }));
    expect(sent.find((s) => s.key === "POST /api/external/pairings").body).toEqual({ agentId: AG1 });
    // (EXT-3) The code beside the line, never in it.
    expect(card().textContent).toContain("配对码：WXYZ6789");
    expect(card().querySelector(".connect-command").textContent).not.toContain("WXYZ6789");
    await elapse(2000);
    await elapse(2000);
    expect(card().textContent).toContain("电脑上显示的是 105822 吗？把「Mei 的新电脑 · macOS」连接到你的账号？");
    await click(inCard().getByRole("button", { name: "确认" }));
    // (Connector-several-products §2) A Claude Code Agent: no product named — the site binds the new connection to the Agent's own.
    expect(sent.find((s) => s.key === "POST /api/external/pairings/WXYZ6789/confirm").body).toEqual({ check: "105822" });
    expect(card().textContent).toContain("已重新连接到「Mei 的新电脑」。");
    expect(card().textContent).toContain("已连接");
  });

  it("re-pairing keeps what the service decided of the Agent (its form): only the machine and the connection change", async () => {
    let polled = 0;
    fakeFetch({
      "POST /api/external/pairings": { code: "KEEP2345", expiresAt: "2026-12-03T10:10:00.000Z" },
      "GET /api/external/pairings/KEEP2345": () =>
        polled++ === 0
          ? { state: "open", claim: null, connectionId: null }
          : { state: "claimed", claim: { machine: "Mei 的台式机", os: "linux", products: ["claude_code"], check: "318405" }, connectionId: null },
      "POST /api/external/pairings/KEEP2345/confirm": { connectionId: "00000000-0000-4000-8000-00000000cc04" },
    });
    const listAgents = async () => {
      throw Object.assign(new Error("internal"), { status: 500, code: "internal" });
    };
    await openApp1({ external: { ...LOCAL, form: "owner_only", billing: "subscription", billingSeen: "subscription", bound: false }, api: { listAgents } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inCard().getByRole("button", { name: "重新连接" }));
    await elapse(2000);
    await elapse(2000);
    await click(inCard().getByRole("button", { name: "确认" }));
    await flush();
    expect(card().textContent).toContain("Mei 的台式机");
    expect(card().textContent).toContain("仅主人");
    expect(card().textContent).toContain("暂时只回复主人：还没能确认 小助手 不会读到你电脑上的私人设置。");
    expect(card().textContent).toContain("已连接");
  });

  it("re-paired, the record not read again: what was the old connection's (its route, its version, its checks) is not shown as the new one's (W12fin B)", async () => {
    let polled = 0;
    fakeFetch({
      "POST /api/external/pairings": { code: "ROUT2345", expiresAt: "2026-12-03T10:10:00.000Z" },
      "GET /api/external/pairings/ROUT2345": () =>
        polled++ === 0
          ? { state: "open", claim: null, connectionId: null }
          : { state: "claimed", claim: { machine: "Mei 的台式机", os: "linux", products: ["claude_code"], check: "318405" }, connectionId: null },
      "POST /api/external/pairings/ROUT2345/confirm": { connectionId: "00000000-0000-4000-8000-00000000cc05" },
    });
    const listAgents = async () => {
      throw Object.assign(new Error("internal"), { status: 500, code: "internal" });
    };
    await openApp1({ external: { ...LOCAL, keyRefused: true }, api: { listAgents } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    expect(card().textContent).toContain("连接方式");
    expect(card().textContent).toContain("2.1.0");
    await click(inCard().getByRole("button", { name: "重新连接" }));
    await elapse(2000);
    await elapse(2000);
    await click(inCard().getByRole("button", { name: "确认" }));
    await flush();
    expect(card().textContent).toContain("Mei 的台式机");
    expect(card().textContent).not.toContain("连接方式");
    expect(card().textContent).not.toContain("2.1.0");
    expect(card().textContent).not.toContain(CONNECT_COPY.keyRefused("小助手", "Anthropic"));
    // (The record could not be read again: said, with 重新读取.)
    expect(inCard().getByRole("button", { name: "重新读取" })).toBeTruthy();
  });

  it("an older read again that succeeds after a newer one failed does not hide 重新读取: the newest read decides (W12fin, last line)", async () => {
    let polled = 0;
    let firstRead;
    let reads = 0;
    fakeFetch({
      [`POST ${EXT}/disconnect`]: {},
      "POST /api/external/pairings": { code: "LATE2345", expiresAt: "2026-12-03T10:10:00.000Z" },
      "GET /api/external/pairings/LATE2345": () =>
        polled++ === 0
          ? { state: "open", claim: null, connectionId: null }
          : { state: "claimed", claim: { machine: "Mei 的台式机", os: "linux", products: ["claude_code"], check: "318405" }, connectionId: null },
      "POST /api/external/pairings/LATE2345/confirm": { connectionId: "00000000-0000-4000-8000-00000000cc06" },
    });
    const listAgents = () => {
      reads += 1;
      // The first read (after 断开) answers late, and well; the second (after 重新连接) is refused at once.
      if (reads === 1) return new Promise((resolve) => (firstRead = () => resolve({ agents: [agentOf(AG1, { model: null, external: { ...LOCAL, bound: false } })] })));
      return Promise.reject(Object.assign(new Error("internal"), { status: 500, code: "internal" }));
    };
    await openApp1({ api: { listAgents } });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await click(inCard().getByRole("button", { name: "断开" }));
    await flush();
    await click(inCard().getByRole("button", { name: "重新连接" }));
    await elapse(2000);
    await elapse(2000);
    await click(inCard().getByRole("button", { name: "确认" }));
    await flush();
    expect(reads).toBe(2);
    expect(inCard().getByRole("button", { name: "重新读取" })).toBeTruthy();
    firstRead();
    await flush();
    expect(inCard().getByRole("button", { name: "重新读取" })).toBeTruthy();
    // (Nor does the older answer undo the newer confirmed change: it is 已连接, on the new computer.)
    expect(card().textContent).toContain("已连接");
    expect(card().textContent).toContain("Mei 的台式机");
  });
});

describe("the entry 「连接我自己的 Agent」 (wiring §4 W1): drawn only when the site says external Agents are on", () => {
  const openCreate = async (models) => {
    await openApp1({ external: null, api: { getModels: vi.fn(async () => models), getUsage: vi.fn(async () => ({})) } });
    fireRail();
    await flush();
    await click(inList().getByRole("button", { name: "创建 Agent" }));
    await flush();
  };
  it("`external: true`: shown on 创建 Agent, and it opens the connect card", async () => {
    await openCreate({ ...MODELS, external: true });
    await click(inMain().getByRole("button", { name: "连接我自己的 Agent" }));
    expect(document.querySelector(".connect-agent")).not.toBeNull();
  });
  it("`external: false`, or not said at all (absent = off): not shown", async () => {
    await openCreate({ ...MODELS, external: false });
    expect(inMain().queryByRole("button", { name: "连接我自己的 Agent" })).toBeNull();
    cleanup();
    await openCreate(MODELS);
    expect(inMain().queryByRole("button", { name: "连接我自己的 Agent" })).toBeNull();
  });
});

describe("the 留言 list (§8.4)", () => {
  it("newest first: sender, where, first line, how many; 让 小助手 处理 and 忽略 each; 全部让 小助手 处理; the newest notice", async () => {
    fakeFetch({ [`GET ${WAITING}`]: listOf() });
    await openPage();
    await openWaiting();
    const rows = [...waitingSection().querySelectorAll("li")];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("小安");
    expect(rows[0].textContent).toContain("「周末小组」");
    expect(rows[0].textContent).toContain("周末去哪");
    expect(rows[0].textContent).not.toContain("第二行");
    expect(rows[0].textContent).toContain("2 条");
    expect(within(rows[0]).getByRole("button", { name: "让 小助手 处理" })).toBeTruthy();
    expect(within(rows[0]).getByRole("button", { name: "忽略" })).toBeTruthy();
    // (A sender no longer known is 某人; an errand's turn says so; a call whose run did not post is offered 重试.)
    expect(rows[1].textContent).toContain("某人");
    expect(rows[1].textContent).toContain("托办");
    expect(within(rows[1]).getByRole("button", { name: "重试" })).toBeTruthy();
    expect(within(waitingSection()).getByRole("button", { name: "全部让 小助手 处理" })).toBeTruthy();
    expect(waitingSection().textContent).toContain("小安 给 你的 小助手 留了言");
    // (The Agent by its name, buttons included — never 「它」.)
    expect(waitingSection().textContent).not.toContain("它");
  });

  it("one whose words I cleared from that chat still waits: it says that the message is not there any more, and is dealt with as ever", async () => {
    const [first, second] = listOf().groups;
    const gone = { ...first, firstLine: null, calls: first.calls.map((c) => ({ ...c, text: null })) };
    fakeFetch({ [`GET ${WAITING}`]: listOf({ groups: [gone, second] }) });
    await openPage();
    await openWaiting();
    const [row] = waitingSection().querySelectorAll("li");
    expect(row.querySelector("p").textContent).toBe("这条消息已经看不到了");
    expect(row.textContent).toContain("2 条");
    expect(within(row).getByRole("button", { name: "让 小助手 处理" })).toBeTruthy();
  });

  it("a form not yet confirmed to keep off the computer's files (`unconfined`) is said by the Agent's name, never 「它」", async () => {
    await openPage({ ...LOCAL, form: "unconfined" });
    const card = document.querySelector('[aria-label="连接"]').textContent;
    expect(card).toContain("仅主人（还没确认 小助手 碰不到电脑上的文件和命令）");
    expect(card).not.toContain("它");
  });

  it("让 小助手 处理 releases exactly the calls shown, says what came of each, and reads the list again", async () => {
    let listed = listOf();
    const sent = fakeFetch({
      [`GET ${WAITING}`]: () => listed,
      // (Each call the press names, and only those, answered: a press that left one out would not be told of it — W2.)
      [`POST ${WAITING}/release`]: (body) => {
        listed = listOf({ groups: listOf().groups.slice(1), notice: null });
        return { calls: body.calls.map((id) => (id === C2 ? { id, outcome: "expired", runId: null } : { id, outcome: "queued", runId: R1 })) };
      },
    });
    await openPage();
    await openWaiting();
    await click(within(waitingSection().querySelectorAll("li")[0]).getByRole("button", { name: "让 小助手 处理" }));
    expect(sent.find((s) => s.key === `POST ${WAITING}/release`).body).toEqual({ calls: [C1, C2] });
    expect(waitingSection().textContent).toContain("已让 小助手 处理 1 条");
    expect(waitingSection().textContent).toContain("1 条已过期");
    expect(waitingSection().querySelectorAll("li")).toHaveLength(1);
  });

  it("全部让 小助手 处理 names every call shown; 忽略 dismisses one group's", async () => {
    const sent = fakeFetch({
      [`GET ${WAITING}`]: listOf(),
      [`POST ${WAITING}/release`]: (body) => ({ calls: body.calls.map((id) => ({ id, outcome: "pending", runId: null })) }),
      [`POST ${WAITING}/dismiss`]: (body) => ({ calls: body.calls.map((id) => ({ id, outcome: "dismissed", runId: null })) }),
    });
    await openPage();
    await openWaiting();
    await click(within(waitingSection()).getByRole("button", { name: "全部让 小助手 处理" }));
    expect(sent.find((s) => s.key === `POST ${WAITING}/release`).body).toEqual({ calls: [C1, C2, C3] });
    expect(waitingSection().textContent).toContain("3 条要等 小助手 回完正在回的消息再处理");
    await click(within(waitingSection().querySelectorAll("li")[1]).getByRole("button", { name: "忽略" }));
    expect(sent.find((s) => s.key === `POST ${WAITING}/dismiss`).body).toEqual({ calls: [C3] });
    expect(waitingSection().textContent).toContain("已忽略 1 条");
  });

  it("v1's own (Claude Code on a subscription, 全部功能, 2026-12-07): the card says what others' calls wait for, never the 仅主人 line; its 留言 are offered 让 小助手 处理 and 全部让 小助手 处理, and a press releases them", async () => {
    const sent = fakeFetch({
      [`GET ${WAITING}`]: listOf(),
      [`POST ${WAITING}/release`]: (body) => ({ calls: body.calls.map((id) => ({ id, outcome: "queued", runId: R1 })) }),
    });
    await openPage({ ...LOCAL, billing: "subscription", billingSeen: "subscription" });
    const card = document.querySelector('[aria-label="连接"]').textContent;
    expect(card).toContain("全部功能");
    expect(card).toContain(CONNECTION_COPY.othersWait("小助手"));
    expect(CONNECTION_COPY.othersWait("小助手")).toBe("别人找 小助手，会先给你留言，你同意后 小助手 再回复。");
    expect(card).not.toContain("仅主人");
    expect(card).not.toContain("暂时只回复主人");
    await openWaiting();
    expect(waitingSection().textContent).not.toContain("暂时只回复主人");
    expect(within(waitingSection().querySelectorAll("li")[0]).getByRole("button", { name: "让 小助手 处理" })).toBeTruthy();
    await click(within(waitingSection()).getByRole("button", { name: "全部让 小助手 处理" }));
    expect(sent.find((s) => s.key === `POST ${WAITING}/release`).body).toEqual({ calls: [C1, C2, C3] });
    expect(waitingSection().textContent).toContain("已让 小助手 处理 3 条");
  });

  it("in a reduced form: the 仅主人 line, 忽略 only — no 让 小助手 处理, no 全部让 小助手 处理", async () => {
    // (The service's own line, as it serves it: the list says the web's, which names the Agent — review #32.)
    fakeFetch({ [`GET ${WAITING}`]: listOf({ form: "owner_only", releasable: false, formLine: "暂时只回复主人：还没能确认它不会读到你电脑上的私人设置。" }) });
    await openPage({ ...LOCAL, form: "owner_only" });
    await openWaiting();
    expect(waitingSection().textContent).toContain("暂时只回复主人：还没能确认 小助手 不会读到你电脑上的私人设置。");
    expect(waitingSection().textContent).not.toContain("确认它");
    expect(within(waitingSection()).queryByRole("button", { name: /让 小助手 处理|重试/ })).toBeNull();
    expect(within(waitingSection()).getAllByRole("button", { name: "忽略" })).toHaveLength(2);
    // (Each 留言 says why too — fix round 1, finding 9.)
    for (const row of waitingSection().querySelectorAll("li")) expect(row.textContent).toContain("暂时只回复主人：还没能确认 小助手 不会读到你电脑上的私人设置。");
  });

  it("resumed while the list is open: read again, and 让 小助手 处理 is offered (fix round 1, finding 4)", async () => {
    let paused = true;
    // (The service's answer: nothing releasable while the Agent is paused.)
    fakeFetch({ [`GET ${WAITING}`]: () => listOf({ releasable: !paused }) });
    const app = await openApp1({ fields: () => ({ paused }) });
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await openWaiting();
    expect(within(waitingSection()).queryByRole("button", { name: "让 小助手 处理" })).toBeNull();
    paused = false;
    await push(app.transport, { type: "agent", id: AG1 });
    await flush();
    expect(within(waitingSection()).getAllByRole("button", { name: "让 小助手 处理" })).toHaveLength(1);
  });

  it("an open list shows a new 留言 when the 留言 push comes, with no press and no reload (W1 carried K3)", async () => {
    let groups = listOf().groups.slice(0, 1);
    fakeFetch({ [`GET ${WAITING}`]: () => listOf({ groups }) });
    const app = await openApp1();
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    await openWaiting();
    expect(waitingSection().querySelectorAll("li")).toHaveLength(1);
    groups = listOf().groups;
    await push(app.transport, { type: "waiting", agentId: AG1 });
    await flush();
    expect(waitingSection().querySelectorAll("li")).toHaveLength(2);
    // (Another Agent's 留言 is not this list's: it is not read again for it.)
    groups = [];
    await push(app.transport, { type: "waiting", agentId: OAG });
    await flush();
    expect(waitingSection().querySelectorAll("li")).toHaveLength(2);
  });

  it("the 留言 tab carries 新 when that same push comes while another tab is open; opening the list clears it (W1 carried K3)", async () => {
    fakeFetch({ [`GET ${WAITING}`]: listOf() });
    const app = await openApp1();
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    const tab = () => inMain().getByRole("tab", { name: /^留言/ });
    expect(tab().textContent).toBe("留言");
    await push(app.transport, { type: "waiting", agentId: AG1 });
    await flush();
    expect(tab().textContent).toBe("留言新");
    await click(tab());
    expect(tab().textContent).toBe("留言");
  });

  it("a 留言 that came before the Agent's page was opened still carries 新; leaving and coming back after the list was read, none (fix round 1, finding 11)", async () => {
    fakeFetch({ [`GET ${WAITING}`]: listOf() });
    const app = await openApp1();
    await push(app.transport, { type: "waiting", agentId: AG1 });
    await flush();
    fireRail();
    await flush();
    await click(inList().getByText("小助手", { selector: ".row-name" }));
    const tab = () => inMain().getByRole("tab", { name: /^留言/ });
    expect(tab().textContent).toBe("留言新");
    await click(tab());
    expect(tab().textContent).toBe("留言");
    // (Away to the profile tab and back: what was read stays read.)
    await click(inMain().getByRole("tab", { name: "资料" }));
    expect(tab().textContent).toBe("留言");
  });

  it("a list read again that fails after a press offers 重新读取 (fix round 1, finding 4)", async () => {
    let fail = false;
    fakeFetch({
      [`GET ${WAITING}`]: () => (fail ? { status: 500, error: "internal" } : listOf()),
      [`POST ${WAITING}/dismiss`]: (body) => {
        fail = true;
        return { calls: body.calls.map((id) => ({ id, outcome: "dismissed", runId: null })) };
      },
    });
    await openPage();
    await openWaiting();
    await click(within(waitingSection().querySelectorAll("li")[1]).getByRole("button", { name: "忽略" }));
    expect(waitingSection().textContent).toContain("留言没能重新读取");
    fail = false;
    await click(within(waitingSection()).getByRole("button", { name: "重新读取" }));
    expect(waitingSection().textContent).not.toContain("留言没能重新读取");
  });

  it("an older read of the list that answers after a newer one never brings back what the newer one no longer lists (W1; W2: a second press before a reload finishes)", async () => {
    // Each read of the list answers when the test says, with what the list was when it was read.
    const reads = [];
    fakeFetch({
      [`GET ${WAITING}`]: () =>
        reads.length === 0
          ? (reads.push(null), listOf())
          : new Promise((resolve) => {
              reads.push(resolve);
            }),
      [`POST ${WAITING}/dismiss`]: (body) => ({ calls: body.calls.map((id) => ({ id, outcome: "dismissed", runId: null })) }),
    });
    await openPage();
    await openWaiting();
    expect(waitingSection().querySelectorAll("li")).toHaveLength(2);
    // 忽略 the second: the list is read again (the first read after it, still on its way).
    await click(within(waitingSection().querySelectorAll("li")[1]).getByRole("button", { name: "忽略" }));
    // 忽略 the first too: read again once more.
    await click(within(waitingSection().querySelectorAll("li")[0]).getByRole("button", { name: "忽略" }));
    expect(reads).toHaveLength(3);
    // The newer read answers first (nothing waits), then the older (both still there when it was read).
    reads[2](listOf({ groups: [], notice: null }));
    await flush();
    expect(waitingSection().textContent).toContain("没有等着处理的留言");
    reads[1](listOf());
    await flush();
    expect(waitingSection().textContent).toContain("没有等着处理的留言");
    expect(waitingSection().querySelectorAll("li")).toHaveLength(0);
  });

  it("a refused release says why (409 agent_offline), and the list stays", async () => {
    fakeFetch({ [`GET ${WAITING}`]: listOf(), [`POST ${WAITING}/release`]: { status: 409, error: "agent_offline" } });
    await openPage();
    await openWaiting();
    await click(within(waitingSection().querySelectorAll("li")[0]).getByRole("button", { name: "让 小助手 处理" }));
    expect(waitingSection().textContent).toContain("小助手 未连接，连接后才能让 小助手 处理留言。");
    expect(waitingSection().querySelectorAll("li")).toHaveLength(2);
  });

  it("nothing waiting says so; a list that cannot be read says so, with 重新读取", async () => {
    let fail = true;
    fakeFetch({ [`GET ${WAITING}`]: () => (fail ? { status: 500, error: "internal" } : listOf({ groups: [], notice: null })) });
    await openPage();
    await openWaiting();
    expect(within(waitingSection()).getByRole("alert")).toBeTruthy();
    fail = false;
    await click(within(waitingSection()).getByRole("button", { name: "重新读取" }));
    expect(waitingSection().textContent).toContain("没有等着处理的留言");
  });
});
