// @vitest-environment jsdom
// What my Agent learned, mentioned in passing (docs/design/2026-12-23-weekly-note-at-delivery.md): after its reply, in my own conversation
// with it, its few words drawn as something it says; the notes they rest on and 以后不用说 (with its way back) folded under them. Only
// there, only when the service sent its `card`; the Agent's words are shown as it wrote them, never worded here.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { HOLD_MS } from "../src/ui/BubbleMenu.jsx";
import { A1, AG1, ANN, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, group, notice, syncOf, wire } from "./fixtures.js";
import { click, elapse, installBrowser, openApp, openAtFoot, push, toastText } from "./harness.jsx";

beforeEach(() => {
  installBrowser();
  OTHER_DEVICE.set = {};
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const D1 = "00000000-0000-4000-8000-00000000d001";
const N1 = "00000000-0000-4000-8000-00000000e001";
const N2 = "00000000-0000-4000-8000-00000000e002";
const WORDS = "对了，我还记得你不吃香菜，周五要交稿。";
const CARD = { text: WORDS, items: [{ kind: "owner", id: N1, text: "不吃香菜" }, { kind: "owner", id: N2, text: "周五要交稿" }], vault: 1, muted: false };
const week = (conv, seq, card) => notice(conv, seq, "最近记下的", { event: "learned_week", actorId: AG1, digestId: D1, ...(card ? { card } : {}) });

/** What my other device has set of the Agent since this one read it. */
const OTHER_DEVICE = { set: {} };
async function openChat(messages, api = {}, convs = []) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.filter((m) => m.conversationId === A1).reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false } }), ...convs], messages, [...PRINCIPALS, agentPrincipal()]),
    api: { listProviders: vi.fn(async () => ({ providers: [] })), patchAgent: vi.fn(async (_, patch) => ({ ...record, ...patch })), ...api },
    handlers: { agents: () => ({ agents: [record] }), agent: () => ({ ...record, ...OTHER_DEVICE.set }), run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const card = () => document.querySelector("ol.messages .learned-week");
const row = () => card().closest("li[data-msg]");
/** The quiet line under the words, opened. */
const unfold = () => click(within(card()).getByRole("button", { name: /记着的/ }));
const CHAT = (c = CARD) => [wire(A1, 1, ME_ID, "在吗"), wire(A1, 2, AG1, "在。"), week(A1, 3, c)];

describe("what my Agent learned, mentioned after its reply", () => {
  it("is drawn as something it says: its own words in a bubble beside its face, no title and no list; the notes and 以后不用说 open from one quiet line", async () => {
    await openChat(CHAT());
    expect(row().matches(".msg.theirs.from-agent")).toBe(true);
    expect(row().querySelector(".bubble").textContent).toBe(WORDS);
    expect(row().querySelector(".avatar")).toBeTruthy();
    expect(within(card()).getByRole("button", { name: "小助手记着的 3 条" }).getAttribute("aria-expanded")).toBe("false");
    expect(card().querySelector("li")).toBeNull();
    expect(within(card()).queryByRole("button", { name: "以后不用说" })).toBeNull();
    await unfold();
    expect([...card().querySelectorAll(".learned-week-items li")].map((li) => li.textContent)).toEqual(["不吃香菜", "周五要交稿", "另有 1 条在保险箱里"]);
    expect(within(card()).getByRole("button", { name: "以后不用说" })).toBeTruthy();
    expect(row().textContent).not.toMatch(/它/);
  });

  it("its notes, opened at the chat's foot, come into sight from under the writing box", async () => {
    await openChat(CHAT());
    expect(await openAtFoot(within(card()).getByRole("button", { name: /记着的/ }))).toBe(300);
  });

  it("words no longer sent (a note was taken back or changed): no bubble, only the quiet line with the notes still there and the way to stop it", async () => {
    await openChat(CHAT({ ...CARD, text: null, items: [CARD.items[1]], vault: 0 }));
    expect(row().querySelector(".bubble")).toBeNull();
    await unfold();
    expect(within(card()).getByRole("button", { name: "以后不用说" })).toBeTruthy();
    expect([...card().querySelectorAll(".learned-week-items li")].map((li) => li.textContent)).toEqual(["周五要交稿"]);
  });

  it("is the chat list's line while it is the last thing said there; its words no longer sent, the line is what was said before it", async () => {
    const line = () => document.querySelector(".list-col .row-preview").textContent;
    await openChat(CHAT());
    expect(line()).toBe(WORDS);
    cleanup();
    await openChat(CHAT({ ...CARD, text: null }));
    expect(line()).toBe("在。");
    cleanup();
    // (A notice after it is housekeeping, as after any message.)
    await openChat([...CHAT(), notice(A1, 4, "记忆已更新", { event: "memory_changed", actorId: AG1, lines: [] })]);
    expect(line()).toBe(WORDS);
    cleanup();
    await openChat([...CHAT(), wire(A1, 4, ME_ID, "记得真清楚")]);
    expect(line()).toContain("记得真清楚");
  });

  // (On a touch screen a bubble's text cannot be selected: its menu is the way to copy it.)
  it("a hold on its words opens a message's menu, which says when and copies them", async () => {
    await openChat(CHAT());
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      fireEvent.pointerDown(row().querySelector(".bubble p"), { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
      await elapse(HOLD_MS);
      const menu = screen.getByRole("menu");
      expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["复制", "选择文字"]);
      expect(menu.querySelector(".bubble-menu-note").textContent).toBe(row().querySelector(".msg-main").title);
      await click(within(menu).getByRole("menuitem", { name: "复制" }));
      expect(writeText.mock.calls).toEqual([[WORDS]]);
      expect([toastText(), screen.queryByRole("menu")]).toEqual(["已复制", null]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("以后不用说 tells the service once and says so; 撤销 takes it back", async () => {
    const { api } = await openChat(CHAT());
    await unfold();
    await click(within(card()).getByRole("button", { name: "以后不用说" }));
    expect(api.patchAgent).toHaveBeenCalledWith(AG1, { learnedDigest: false });
    expect(card().textContent).toContain("小助手以后不再说这个了。");
    expect(within(card()).queryByRole("button", { name: "以后不用说" })).toBeNull();
    await click(within(card()).getByRole("button", { name: "撤销" }));
    expect(api.patchAgent).toHaveBeenLastCalledWith(AG1, { learnedDigest: true });
    expect(within(card()).getByRole("button", { name: "以后不用说" })).toBeTruthy();
  });

  it("以后不用说 pressed on another device of mine, and taken back there, is said here at once", async () => {
    const { transport } = await openChat(CHAT());
    await unfold();
    for (const learnedDigest of [false, true]) {
      OTHER_DEVICE.set = { learnedDigest };
      await push(transport, { type: "agent", id: AG1 });
      expect(within(card()).queryByRole("button", { name: learnedDigest ? "以后不用说" : "撤销" })).toBeTruthy();
      expect(within(card()).queryByRole("button", { name: learnedDigest ? "撤销" : "以后不用说" })).toBeNull();
    }
  });

  it("a card of an Agent already told so says it, with the way back; a refusal is said on the card and changes nothing", async () => {
    const { api } = await openChat(CHAT({ ...CARD, muted: true }), { patchAgent: vi.fn(async () => { throw apiError(404, "not_found"); }) });
    await unfold();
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
    expect(document.querySelector("ol.messages").textContent).not.toContain(WORDS);
    await click(screen.getByText("读书会", { selector: ".list-col .row-name" }));
    expect(document.querySelector("ol.messages").textContent).toContain("群里的回复。");
    expect(card()).toBeNull();
    expect(document.querySelector("ol.messages").textContent).not.toContain(WORDS);
  });
});
