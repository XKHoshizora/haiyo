// @vitest-environment jsdom
// 用上了 (docs/design/2026-12-08-knows-you-better.md, T0.3): under a reply of my own Agent in my own conversation with it, the newly
// learned note that reply was the first to use — a quiet folded line, the note itself with 改一下 and 忘掉 once opened. Only there: a
// group's or anyone else's message never draws it, whatever it carries. Nothing is drawn for a reply that used none.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, group, syncOf, wire } from "./fixtures.js";
import { click, installBrowser, openApp, openAtFoot } from "./harness.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const N1 = "00000000-0000-4000-8000-00000000e001";
const N2 = "00000000-0000-4000-8000-00000000e002";
const V1 = "2026-12-24T01:00:00.000Z";
const V2 = "2026-12-24T02:00:00.000Z";
const USED = [{ kind: "owner", id: N1, text: "不吃香菜", updatedAt: V1 }];
const SHORT = { kind: "self", id: N2, text: "回答要短", updatedAt: V1 };

async function openChat(messages, api = {}, convs = []) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const lastSeq = messages.filter((m) => m.conversationId === A1).reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq, agent: { paused: false, deleted: false } }), ...convs], messages, [...PRINCIPALS, agentPrincipal()]),
    api: {
      listProviders: vi.fn(async () => ({ providers: [] })),
      patchMemoryNote: vi.fn(async (_id, patch) => ({ text: patch.text, updatedAt: V2 })),
      patchAgentMemoryNote: vi.fn(async (_agent, _id, patch) => ({ text: patch.text })),
      deleteMemoryNote: vi.fn(async () => null),
      deleteAgentMemoryNote: vi.fn(async () => null),
      ...api,
    },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const toggle = (seq) => within(li(seq)).getByRole("button", { name: /用上了刚记下的/ });
const rows = (seq) => [...li(seq).querySelectorAll(".shown-notes-block li")];
const CHAT = (used = USED) => [wire(A1, 1, ME_ID, "晚上吃什么"), wire(A1, 2, AG1, "来碗不放香菜的馄饨。", used === null ? {} : { usedNotes: used })];

describe("用上了 under my Agent's reply", () => {
  it("is one quiet folded line naming the note; opened, the note with 改一下 and 忘掉; a reply that used none draws nothing", async () => {
    await openChat([...CHAT(), wire(A1, 3, ME_ID, "好"), wire(A1, 4, AG1, "好的。")]);
    expect(toggle(2).textContent).toBe("用上了刚记下的：不吃香菜");
    expect(toggle(2).getAttribute("aria-expanded")).toBe("false");
    expect(li(4).querySelector(".used-notes")).toBeNull();
    expect(li(1).querySelector(".used-notes")).toBeNull();
    await click(toggle(2));
    expect(rows(2).map((r) => r.textContent)).toEqual(["不吃香菜改一下忘掉"]);
    expect(li(2).textContent).not.toMatch(/实时|它/);
    await click(toggle(2));
    expect(li(2).querySelector(".shown-notes-block")).toBeNull();
  });

  it("opened at the chat's foot, the note comes into sight from under the writing box", async () => {
    await openChat(CHAT());
    expect(await openAtFoot(toggle(2))).toBe(300);
  });

  it("several notes: the line says how many", async () => {
    await openChat(CHAT([...USED, SHORT]));
    expect(toggle(2).textContent).toBe("用上了刚记下的 2 条记忆");
    await click(toggle(2));
    expect(rows(2).map((r) => r.querySelector(".shown-note-text").textContent)).toEqual(["不吃香菜", "回答要短"]);
  });

  it("改一下 saves the note's new text in its own room; 忘掉 deletes it in two steps: each held to the version that is shown", async () => {
    const { api } = await openChat(CHAT([...USED, SHORT]));
    await click(toggle(2));
    const change = async (text) => {
      await click(within(rows(2)[0]).getByRole("button", { name: "改一下" }));
      fireEvent.change(within(rows(2)[0]).getByRole("textbox", { name: "改这条记忆" }), { target: { value: text } });
      await click(within(rows(2)[0]).getByRole("button", { name: "保存" }));
    };
    await change("不吃香菜和葱");
    expect(api.patchMemoryNote).toHaveBeenCalledWith(N1, { text: "不吃香菜和葱", updatedAt: V1 });
    expect(rows(2)[0].querySelector(".shown-note-text").textContent).toBe("不吃香菜和葱");
    // My own change made another version of it.
    await change("不吃葱");
    expect(api.patchMemoryNote).toHaveBeenLastCalledWith(N1, { text: "不吃葱", updatedAt: V2 });

    await click(within(rows(2)[1]).getByRole("button", { name: "忘掉" }));
    expect(api.deleteAgentMemoryNote).not.toHaveBeenCalled();
    await click(within(rows(2)[1]).getByRole("button", { name: "确定忘掉？" }));
    expect(api.deleteAgentMemoryNote).toHaveBeenCalledWith(AG1, N2, V1);
    expect(rows(2)[1].textContent).toBe("已忘掉");
  });

  it("a note changed since (409 note_changed): nothing is written, what I typed stays, and the row says where the note is as it is now", async () => {
    await openChat(CHAT(), { patchMemoryNote: vi.fn(async () => { throw apiError(409, "note_changed"); }) });
    await click(toggle(2));
    await click(within(rows(2)[0]).getByRole("button", { name: "改一下" }));
    fireEvent.change(within(rows(2)[0]).getByRole("textbox", { name: "改这条记忆" }), { target: { value: "不吃葱" } });
    await click(within(rows(2)[0]).getByRole("button", { name: "保存" }));
    expect(within(rows(2)[0]).getByRole("textbox", { name: "改这条记忆" }).value).toBe("不吃葱");
    expect(within(rows(2)[0]).getByRole("alert").textContent).toBe("这条记忆后来改过 · 在记忆里查看");
    await click(within(rows(2)[0]).getByRole("link", { name: "在记忆里查看" }));
    expect(document.querySelector(".main-col h2").textContent).toContain("记忆宫殿");
  });

  it("a write the service refuses says why on the row and changes nothing", async () => {
    await openChat(CHAT(), { deleteMemoryNote: vi.fn(async () => { throw apiError(404, "not_found"); }) });
    await click(toggle(2));
    await click(within(rows(2)[0]).getByRole("button", { name: "忘掉" }));
    await click(within(rows(2)[0]).getByRole("button", { name: "确定忘掉？" }));
    expect(within(rows(2)[0]).getByRole("alert").textContent).not.toBe("");
    expect(rows(2)[0].querySelector(".shown-note-text").textContent).toBe("不吃香菜");
  });

  it("is never drawn in a group, whatever a message there carries", async () => {
    const G = "00000000-0000-4000-8000-0000000000c9";
    await openChat([...CHAT(null), wire(G, 1, AG1, "群里的回复。", { usedNotes: USED })], {}, [
      group(G, { title: "读书会", lastSeq: 1, readSeq: 1, members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: ANN, role: "speaker", isCreator: false }, { id: AG1, role: "speaker", isCreator: false }] }),
    ]);
    await click(screen.getByText("读书会", { selector: ".list-col .row-name" }));
    expect(document.querySelector("ol.messages").textContent).toContain("群里的回复。");
    expect(document.querySelector(".used-notes")).toBeNull();
  });
});
