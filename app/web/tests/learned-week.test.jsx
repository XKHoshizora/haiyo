// @vitest-environment jsdom
// 每周小结 (docs/design/2026-12-08-knows-you-better.md, T0.4, the owner's answer 乙): after my Agent's reply, in my own conversation with
// it, its few words about what it learned this week and the notes they are about — with 以后不用说 (and its way back). Only there, only
// when the service sent its `card`; the Agent's words are shown as it wrote them, never worded here.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, group, notice, syncOf, wire } from "./fixtures.js";
import { click, installBrowser, openApp } from "./harness.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const D1 = "00000000-0000-4000-8000-00000000d001";
const N1 = "00000000-0000-4000-8000-00000000e001";
const N2 = "00000000-0000-4000-8000-00000000e002";
const WORDS = "这周我记住了你不吃香菜，还有周五要交稿。";
const CARD = { text: WORDS, items: [{ kind: "owner", id: N1, text: "不吃香菜" }, { kind: "owner", id: N2, text: "周五要交稿" }], vault: 1, muted: false };
const week = (conv, seq, card) => notice(conv, seq, "这周记下的", { event: "learned_week", actorId: AG1, digestId: D1, ...(card ? { card } : {}) });

async function openChat(messages, api = {}, convs = []) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.filter((m) => m.conversationId === A1).reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false } }), ...convs], messages, [...PRINCIPALS, agentPrincipal()]),
    api: { listProviders: vi.fn(async () => ({ providers: [] })), patchAgent: vi.fn(async () => record), ...api },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const card = () => document.querySelector("ol.messages .learned-week");
const CHAT = (c = CARD) => [wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, "在。"), week(A1, 3, c)];

describe("my Agent's week, after its reply", () => {
  it("its own words, the notes they are about, how many more are in the vault, and 以后不用说 — in the Agent's name", async () => {
    await openChat(CHAT());
    expect(within(card()).getByText("小助手这周记下的")).toBeTruthy();
    expect(card().querySelector(".learned-week-words").textContent).toBe(WORDS);
    expect([...card().querySelectorAll(".learned-week-items li")].map((li) => li.textContent)).toEqual(["不吃香菜", "周五要交稿", "另有 1 条在保险箱里"]);
    expect(within(card()).getByRole("button", { name: "以后不用说" })).toBeTruthy();
    expect(card().textContent).not.toMatch(/它/);
  });

  it("words no longer sent (a note was taken back or changed): only the notes still there", async () => {
    await openChat(CHAT({ ...CARD, text: null, items: [CARD.items[1]], vault: 0 }));
    expect(card().querySelector(".learned-week-words")).toBeNull();
    expect([...card().querySelectorAll(".learned-week-items li")].map((li) => li.textContent)).toEqual(["周五要交稿"]);
  });

  it("以后不用说 tells the service once and says so; 撤销 takes it back", async () => {
    const { api } = await openChat(CHAT());
    await click(within(card()).getByRole("button", { name: "以后不用说" }));
    expect(api.patchAgent).toHaveBeenCalledWith(AG1, { learnedDigest: false });
    expect(card().textContent).toContain("小助手以后不再说这个了。");
    expect(within(card()).queryByRole("button", { name: "以后不用说" })).toBeNull();
    await click(within(card()).getByRole("button", { name: "撤销" }));
    expect(api.patchAgent).toHaveBeenLastCalledWith(AG1, { learnedDigest: true });
    expect(within(card()).getByRole("button", { name: "以后不用说" })).toBeTruthy();
  });

  it("a card of an Agent already told so says it, with the way back; a refusal is said on the card and changes nothing", async () => {
    const { api } = await openChat(CHAT({ ...CARD, muted: true }), { patchAgent: vi.fn(async () => { throw apiError(404, "not_found"); }) });
    expect(card().textContent).toContain("小助手以后不再说这个了。");
    await click(within(card()).getByRole("button", { name: "撤销" }));
    expect(api.patchAgent).toHaveBeenCalledWith(AG1, { learnedDigest: true });
    expect(within(card()).getByRole("alert").textContent).not.toBe("");
    expect(within(card()).getByRole("button", { name: "撤销" })).toBeTruthy();
  });

  it("draws nothing without the card the service sends its owner, and never in a group", async () => {
    const G = "00000000-0000-4000-8000-0000000000c9";
    await openChat([wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, "在。"), week(A1, 3, null), wire(G, 1, AG1, "群里的回复。"), week(G, 2, CARD)], {}, [
      group(G, { title: "读书会", lastSeq: 2, readSeq: 2, members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: ANN, role: "speaker", isCreator: false }, { id: AG1, role: "speaker", isCreator: false }] }),
    ]);
    expect(card()).toBeNull();
    expect(document.querySelector("ol.messages").textContent).not.toContain("这周记下的");
    await click(screen.getByText("读书会", { selector: ".list-col .row-name" }));
    expect(document.querySelector("ol.messages").textContent).toContain("群里的回复。");
    expect(card()).toBeNull();
    expect(document.querySelector("ol.messages").textContent).not.toContain("这周记下的");
  });
});
