// @vitest-environment jsdom
// 最近学到的 at the top of an Agent's 记忆宫殿 tab (docs/design/2026-12-08-knows-you-better.md, T0.1): what the Agent really learned
// lately, each with 撤销 (the whole change that wrote it) or only 删除, in the Agent's name; nothing drawn while there is nothing.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { AG1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, syncOf } from "./fixtures.js";
import { click, flush, inMain, installBrowser, openApp } from "./harness.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const AGENT = agentOf(AG1, { model: { source: "site", id: "free-1" } });
const at = (day) => new Date(2026, 10, day, 12, 0).toISOString();
const item = (noteId, text, fields = {}) => ({ kind: "owner", noteId, text, vault: false, how: "add", at: at(12), updatedAt: at(12), changeId: "c1", ...fields });

/** A fake service: the Agent's room (empty) and its learned list, which 撤销 and 删除 change as the real one would. */
function service(items, over = {}) {
  const s = { items: [...items] };
  s.api = {
    getModels: vi.fn(async () => MODELS),
    listProviders: vi.fn(async () => ({ providers: [] })),
    listAgents: vi.fn(() => new Promise(() => {})),
    getAgentMemory: vi.fn(async () => ({ notes: [], used: 0, limit: 100, hearsay: [], hearsayUsed: 0, hearsayLimit: 60, fits: true })),
    getAgentLearned: vi.fn(async () => ({ items: structuredClone(s.items), week: s.items.filter((i) => i.how !== "replace").length, keepDays: 30 })),
    undoMemoryChange: vi.fn(async (_agent, changeId) => {
      s.items = s.items.filter((i) => i.changeId !== changeId);
      return { status: "undone" };
    }),
    deleteMemoryNote: vi.fn(async (id) => {
      s.items = s.items.filter((i) => i.noteId !== id);
      return null;
    }),
    deleteAgentMemoryNote: vi.fn(async (_agent, id) => {
      s.items = s.items.filter((i) => i.noteId !== id);
      return null;
    }),
    ...over,
  };
  return s;
}

async function openPalace(svc, fields = {}) {
  const agent = { ...AGENT, ...fields };
  const principals = [...PRINCIPALS, agentPrincipal(AGENT.id, AGENT.handle, AGENT.name)];
  const sync = () => syncOf([agentConv(AGENT.conversationId, AGENT.id, { agent: { paused: false, deleted: false } })], [], principals);
  await openApp({ sync, api: svc.api, handlers: { agents: () => ({ agents: [agent] }), agent: () => agent, models: () => MODELS } });
  fireEvent.click(rail(/^Agent/));
  await flush();
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  await click(inMain().getByRole("tab", { name: "记忆宫殿" }));
}
const strip = () => document.querySelector('section[aria-label="小助手最近学到的"]');
const rows = () => [...strip().querySelectorAll("li.memory-row")];
const rowWith = (text) => rows().find((li) => li.textContent.includes(text));

describe("最近学到的", () => {
  it("is not drawn while the Agent learned nothing lately", async () => {
    const svc = service([]);
    await openPalace(svc);
    expect(svc.api.getAgentLearned).toHaveBeenCalledWith(AG1);
    expect(strip()).toBeNull();
    expect(document.querySelector('section[aria-label="小助手自己的笔记"]')).toBeTruthy();
  });

  it("lists what was learned in the Agent's name, above its notes: the note as it reads now, how it came, the week's count, and what can be taken back", async () => {
    await openPalace(service([item("n1", "不吃香菜"), item("n2", "住在杭州", { how: "replace", changeId: "c2" }), item("n3", "回答要短", { kind: "self", how: "manual", changeId: null, vault: true })]));
    expect(strip().querySelector("h3").textContent).toBe("小助手最近学到的");
    expect(strip().querySelector(".memory-head .muted").textContent).toBe("这周新记下 2 条");
    expect(rows().map((r) => r.querySelector(".memory-text").textContent)).toEqual(["不吃香菜", "住在杭州", "回答要短"]);
    expect(rowWith("不吃香菜").querySelector(".memory-source").textContent).toBe("11月12日新记下 在「关于我」里");
    expect(rowWith("住在杭州").querySelector(".memory-source").textContent).toBe("11月12日改过 在「关于我」里");
    expect(rowWith("回答要短").querySelector(".memory-source").textContent).toBe("11月12日你写的在保险箱里");
    // What I typed has no change to undo: it can only be deleted.
    expect(within(rowWith("回答要短")).queryByRole("button", { name: /撤销/ })).toBeNull();
    expect(within(rowWith("回答要短")).getByRole("button", { name: "删除" })).toBeTruthy();
    expect(strip().textContent).toContain("这里只列最近 30 天的。更早记下的在下面和「关于我」里，可以改或删除，不能撤销了。");
    expect(strip().textContent).not.toContain("它");
    // Above the Agent's own notes.
    const sections = [...document.querySelectorAll(".main-col section.memory-room")].map((s) => s.getAttribute("aria-label"));
    expect(sections.indexOf("小助手最近学到的")).toBeLessThan(sections.indexOf("小助手自己的笔记"));
  });

  it("a note about me says it stands in 关于我, also in the vault there, and leads there: the room below, with none, is the Agent's own alone", async () => {
    await openPalace(service([item("n1", "我对花生过敏", { vault: true, how: "manual", changeId: null }), item("n2", "回答要短", { kind: "self", changeId: "c2" })]));
    const [mine, own] = [rowWith("我对花生过敏"), rowWith("回答要短")];
    expect(mine.textContent).toContain("在「关于我」的保险箱里");
    expect(within(own).queryByRole("link")).toBeNull();
    expect(document.querySelector(".main-col .memory-vault").textContent).toContain("保险箱 · 0 条");
    await click(within(mine).getByRole("link", { name: "在「关于我」的保险箱里" }));
    expect(window.location.pathname).toBe("/settings/memory");
  });

  it("an Agent that keeps no notes in 关于我 is not said to have older ones there", async () => {
    await openPalace(service([item("n1", "回答要短", { kind: "self" })]), { sharedNotes: false });
    expect(strip().textContent).toContain("更早记下的在下面，可以改或删除");
  });

  it("撤销 takes back the change (saying so when it wrote more than one note), and the list is read again", async () => {
    const svc = service([item("n1", "不吃香菜"), item("n2", "养了一只猫"), item("n3", "住在杭州", { changeId: "c2" })]);
    await openPalace(svc);
    expect(within(rowWith("住在杭州")).getByRole("button", { name: "撤销" })).toBeTruthy();
    await click(within(rowWith("不吃香菜")).getByRole("button", { name: "撤销这次记下的 2 条" }));
    expect(svc.api.undoMemoryChange).toHaveBeenCalledWith(AG1, "c1");
    expect(rows().map((r) => r.querySelector(".memory-text").textContent)).toEqual(["住在杭州"]);
  });

  it("删除 forgets the note in its own room (关于我 for a note about me, the Agent's for its own), in two steps", async () => {
    const svc = service([item("n1", "不吃香菜"), item("n2", "回答要短", { kind: "self", changeId: "c2" })]);
    await openPalace(svc);
    await click(within(rowWith("不吃香菜")).getByRole("button", { name: "删除" }));
    expect(svc.api.deleteMemoryNote).not.toHaveBeenCalled();
    await click(within(rowWith("不吃香菜")).getByRole("button", { name: "确定删除" }));
    expect(svc.api.deleteMemoryNote).toHaveBeenCalledWith("n1", at(12));
    await click(within(rowWith("回答要短")).getByRole("button", { name: "删除" }));
    await click(within(rowWith("回答要短")).getByRole("button", { name: "确定删除" }));
    expect(svc.api.deleteAgentMemoryNote).toHaveBeenCalledWith(AG1, "n2", at(12));
    expect(strip()).toBeNull();
  });

  it("删除 of a note that is another by now deletes nothing: the row says so and shows it as it is now", async () => {
    const svc = service([item("n1", "住在北京")], {
      deleteMemoryNote: vi.fn(async (id, updatedAt) => {
        if (updatedAt !== svc.items[0].updatedAt) throw apiError(409, "note_changed");
        svc.items = svc.items.filter((i) => i.noteId !== id);
      }),
    });
    await openPalace(svc);
    svc.items = [item("n1", "住在上海", { updatedAt: at(13) })];
    const del = async (text) => {
      await click(within(rowWith(text)).getByRole("button", { name: "删除" }));
      await click(within(rowWith(text)).getByRole("button", { name: "确定删除" }));
    };
    await del("住在北京");
    expect(within(rowWith("住在上海")).getByRole("alert").textContent).toMatch(/^这条刚刚在别处变过/);
    await del("住在上海");
    expect(svc.items).toEqual([]);
  });

  it("怎么跟你说话: what the Agent speaks by with 撤销, what it only noticed with its two answers, each with my own words; also when nothing else was learned", async () => {
    const manner = (id, text, said) => ({ id, text, said });
    let manners = { active: [manner("m1", "回答短一点，先说结论", ["太长了", "又这么长"])], watching: [manner("m2", "不要客套", ["别那么客气"]), manner("m3", "少用感叹号", [])] };
    const svc = service([], {
      getAgentLearned: vi.fn(async () => ({ items: [], week: 0, keepDays: 30, manners: structuredClone(manners) })),
      confirmManner: vi.fn(async (_agent, id) => {
        manners = { active: [...manners.active, ...manners.watching.filter((m) => m.id === id)], watching: manners.watching.filter((m) => m.id !== id) };
        return { ok: true };
      }),
      forgetManner: vi.fn(async (_agent, id) => {
        manners = { active: manners.active.filter((m) => m.id !== id), watching: manners.watching.filter((m) => m.id !== id) };
        return { ok: true };
      }),
    });
    await openPalace(svc);
    const list = (title) => [...(strip().querySelector(`ul[aria-label="${title}"]`)?.querySelectorAll(".memory-text") ?? [])].map((p) => p.textContent);
    const [speaks, noticed] = ["怎么跟你说话", "小助手留意到了，还没照着做"];
    expect([list(speaks), list(noticed)]).toEqual([["回答短一点，先说结论"], ["不要客套", "少用感叹号"]]);
    expect(rowWith("回答短一点").querySelector(".memory-source").textContent).toBe("你说过「太长了」「又这么长」");
    expect(rowWith("少用感叹号").querySelector(".memory-source")).toBeNull();
    expect(within(rowWith("不要客套")).getAllByRole("button").map((b) => b.textContent)).toEqual(["对，就这样", "不是"]);
    // With no note learned lately there is nothing to say of days.
    expect(strip().textContent).not.toMatch(/最近 30 天|它/);

    await click(within(rowWith("不要客套")).getByRole("button", { name: "对，就这样" }));
    expect(svc.api.confirmManner).toHaveBeenCalledWith(AG1, "m2");
    expect([list(speaks), list(noticed)]).toEqual([["回答短一点，先说结论", "不要客套"], ["少用感叹号"]]);
    await click(within(rowWith("少用感叹号")).getByRole("button", { name: "不是" }));
    await click(within(rowWith("回答短一点")).getByRole("button", { name: "撤销" }));
    expect(svc.api.forgetManner.mock.calls).toEqual([[AG1, "m3"], [AG1, "m1"]]);
    expect([list(speaks), list(noticed)]).toEqual([["不要客套"], []]);
  });

  it("a 撤销 the service refuses says why on the row, and the list is read again", async () => {
    const svc = service([item("n1", "不吃香菜")], { undoMemoryChange: vi.fn(async () => { throw apiError(409, "stale_change"); }) });
    await openPalace(svc);
    const reads = svc.api.getAgentLearned.mock.calls.length;
    await click(within(rowWith("不吃香菜")).getByRole("button", { name: "撤销" }));
    expect(within(rowWith("不吃香菜")).getByRole("alert").textContent).not.toBe("");
    expect(svc.api.getAgentLearned.mock.calls.length).toBeGreaterThan(reads);
  });
});
