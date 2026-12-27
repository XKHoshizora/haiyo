// @vitest-environment jsdom
// An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2; pages/Timers.jsx): the line under the
// reply that set a timer and under the replies it made, the mark 「定时」, 停掉 / 改 / 继续 in place, the `timers` push, the Agent's page
// 「定时任务」 and the activity row — over the real data layer with the fake transport and fake routes.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, syncOf, wire, at } from "./fixtures.js";
import { dateTimeText } from "../src/data/errorTexts.js";
import { click, flush, inMain, installBrowser, openApp, push } from "./harness.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const T1 = "00000000-0000-4000-8000-0000000000d1";
const SITE_FREE = { source: "site", id: "free-1" };
const timer = (over = {}) => ({
  id: T1,
  agentId: AG1,
  conversationId: A1,
  where: { own: true, title: null },
  rule: { repeat: "weekly", weekdays: [1], time: "08:00" },
  what: "这周的天气",
  state: "on",
  why: null,
  next: "2026-12-21T00:00:00.000Z",
  last: null,
  missed: null,
  outcome: null,
  mine: true,
  ...over,
});

/** My Agent's chat: my ask (1), the reply that set the timer (2), and a reply the timer made (3). */
const MESSAGES = [
  wire(A1, 1, ME_ID, "每周一早上八点告诉我这周的天气"),
  wire(A1, 2, AG1, "好，下周一开始。", { timers: [T1] }),
  wire(A1, 3, AG1, "早。周三有雨。", { timed: { id: T1, at: "2026-12-21T00:00:00.000Z" } }),
];

async function openChat({ timers = [timer()], api = {}, room = {} } = {}) {
  const record = agentOf(AG1, { model: SITE_FREE });
  const conversation = { ...agentConv(A1, AG1, { lastSeq: 3, readSeq: 3, agent: { paused: false, deleted: false }, canSend: { ok: true } }), ...room };
  const routes = {
    getConversationTimers: vi.fn(async () => ({ timers: typeof timers === "function" ? timers() : timers })),
    getAgentTimers: vi.fn(async () => ({ timers: typeof timers === "function" ? timers() : timers })),
    stopTimer: vi.fn(async () => timer({ state: "stopped", why: "owner", next: null })),
    resumeTimer: vi.fn(async () => timer()),
    changeTimer: vi.fn(async (_id, body) => timer({ rule: { repeat: "weekly", weekdays: [1], time: body.time } })),
    ...api,
  };
  const app = await openApp({
    sync: () => ({ ...syncOf([conversation], MESSAGES, [...PRINCIPALS, agentPrincipal()]), ...(room.social ? { social: { enabled: true, groups: true } } : {}) }),
    api: routes,
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }) },
  });
  await click(screen.getByText(room.title ?? "小助手", { selector: ".list-col .row-name" }));
  await flush();
  return { ...app, routes };
}

const li = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const lineIn = (seq) => li(seq)?.querySelector(".timer-line") ?? null;
const toast = () => document.querySelector(".toast");

describe("the line under an answer", () => {
  it("under the reply that set it and under the reply it made: when and what, with 改 and 停掉; the timer's reply carries 「定时」 by its time", async () => {
    const { routes } = await openChat();
    expect(routes.getConversationTimers).toHaveBeenCalledTimes(1);
    for (const seq of [2, 3]) {
      const line = lineIn(seq);
      expect(line.textContent).toContain("每周一 8:00 · 这周的天气");
      expect(within(line).getAllByRole("button").map((b) => b.textContent)).toEqual(["改", "停掉"]);
    }
    expect(lineIn(1)).toBeNull();
    const mark = [...li(3).querySelectorAll(".msg-meta .tag")].find((t) => t.textContent === "定时");
    expect(mark.classList.contains("tag-muted")).toBe(true);
    expect([...li(2).querySelectorAll(".msg-meta .tag")].some((t) => t.textContent === "定时")).toBe(false);
  });

  it("comes after the reply it stands under: a list at its newest message stays there, one scrolled up does not move", async () => {
    const answer = deferred();
    const { transport } = await openChat({ api: { getConversationTimers: vi.fn(() => answer.promise) } });
    expect(lineIn(3)).toBeNull();
    const list = document.querySelector("ol.messages");
    let top = 0;
    for (const [name, get] of [["scrollHeight", () => 3000], ["clientHeight", () => 600]]) Object.defineProperty(list, name, { configurable: true, get });
    Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });
    answer.resolve({ timers: [timer()] });
    await flush();
    expect(lineIn(3)).toBeTruthy();
    expect(top).toBe(3000);
    top = 100;
    fireEvent.scroll(list);
    await push(transport, { type: "timers", conversationId: A1 });
    expect(top).toBe(100);
  });

  it("停掉 stops it at once, with no question: the reply that set it says 已停掉, the reply it made shows no line any more", async () => {
    const { routes } = await openChat();
    await click(within(lineIn(3)).getByRole("button", { name: "停掉" }));
    expect(routes.stopTimer).toHaveBeenCalledWith(T1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(lineIn(3)).toBeNull();
    expect(lineIn(2).textContent).toContain("已停掉");
    expect(within(lineIn(2)).queryAllByRole("button")).toEqual([]);
  });

  it("停掉 can be taken back: 撤销 on the toast sets it going again, and both replies show their line", async () => {
    const { routes } = await openChat();
    await click(within(lineIn(3)).getByRole("button", { name: "停掉" }));
    expect(toast().textContent).toBe("已停掉撤销");
    await click(within(toast()).getByRole("button", { name: "撤销" }));
    expect(routes.resumeTimer).toHaveBeenCalledWith(T1);
    expect(toast()).toBeNull();
    for (const seq of [2, 3]) expect(within(lineIn(seq)).getByRole("button", { name: "停掉" })).toBeTruthy();
  });

  it("one that had paused and is stopped offers no 撤销: taken back it would run, which it did not", async () => {
    await openChat({ timers: [timer({ state: "paused", why: "unread", next: null })] });
    await click(within(lineIn(2)).getByRole("button", { name: "停掉" }));
    expect(toast().textContent).toBe("已停掉");
  });

  it("撤销 that comes too late says why; a 停掉 that did not go through offers none", async () => {
    await openChat({ api: { resumeTimer: vi.fn(async () => Promise.reject(apiError(409, "timer_past"))) } });
    await click(within(lineIn(3)).getByRole("button", { name: "停掉" }));
    await click(within(toast()).getByRole("button", { name: "撤销" }));
    expect(toast().textContent).toBe("这个时间已经过了。");
    cleanup();
    await openChat({ api: { stopTimer: vi.fn(async () => Promise.reject(apiError(500, "internal"))) } });
    await click(within(lineIn(3)).getByRole("button", { name: "停掉" }));
    expect(toast()).toBeNull();
  });

  it("改 says that it was stored, and to what; given up it says nothing", async () => {
    await openChat();
    const field = () => within(lineIn(2)).getByLabelText("几点");
    await click(within(lineIn(2)).getByRole("button", { name: "改" }));
    fireEvent.keyDown(field(), { key: "Escape" });
    await flush();
    expect(toast()).toBeNull();
    await click(within(lineIn(2)).getByRole("button", { name: "改" }));
    fireEvent.change(field(), { target: { value: "07:30" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    await flush();
    expect(toast().textContent).toBe("已改为每周一 7:30");
  });

  it("改 is one time field in place: Enter applies it, Esc gives it up", async () => {
    const { routes } = await openChat();
    await click(within(lineIn(2)).getByRole("button", { name: "改" }));
    const field = within(lineIn(2)).getByLabelText("几点");
    fireEvent.keyDown(field, { key: "Escape" });
    await flush();
    expect(routes.changeTimer).not.toHaveBeenCalled();
    // The field went from under the focus: it is back on what opened it, never lost to an empty line of the chat.
    expect(document.activeElement).toBe(within(lineIn(2)).getByRole("button", { name: "改" }));
    await click(within(lineIn(2)).getByRole("button", { name: "改" }));
    fireEvent.change(within(lineIn(2)).getByLabelText("几点"), { target: { value: "07:30" } });
    fireEvent.keyDown(within(lineIn(2)).getByLabelText("几点"), { key: "Enter" });
    await flush();
    expect(routes.changeTimer).toHaveBeenCalledWith(T1, { time: "07:30" });
    expect(lineIn(2).textContent).toContain("每周一 7:30");
    expect(document.activeElement).toBe(within(lineIn(2)).getByRole("button", { name: "改" }));
  });

  it("a slow answer to an earlier 改 closes only the one it was made in: the next one keeps its field, what is typed in it and the focus", async () => {
    const slow = deferred();
    const { routes } = await openChat({ api: { changeTimer: vi.fn(() => slow.promise) } });
    const change = () => click(within(lineIn(2)).getByRole("button", { name: "改" }));
    const field = () => within(lineIn(2)).queryByLabelText("几点");
    await change();
    fireEvent.change(field(), { target: { value: "07:30" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.keyDown(field(), { key: "Escape" });
    await change();
    fireEvent.change(field(), { target: { value: "09:15" } });
    slow.resolve(timer({ rule: { repeat: "weekly", weekdays: [1], time: "07:30" } }));
    await flush();
    expect(field().value).toBe("09:15");
    expect(document.activeElement).toBe(field());
    // (What the earlier one changed is shown all the same.)
    expect(lineIn(2).textContent).toContain("每周一 7:30");
    expect(routes.changeTimer).toHaveBeenCalledTimes(1);
  });

  it("改 opened again before the answer and left as it was asks for nothing: the time it still shows is not a wish to go back", async () => {
    const slow = deferred();
    const { routes } = await openChat({ api: { changeTimer: vi.fn(() => slow.promise) } });
    const change = () => click(within(lineIn(2)).getByRole("button", { name: "改" }));
    const field = () => within(lineIn(2)).queryByLabelText("几点");
    await change();
    fireEvent.change(field(), { target: { value: "07:30" } });
    fireEvent.keyDown(field(), { key: "Enter" });
    fireEvent.keyDown(field(), { key: "Escape" });
    await change();
    slow.resolve(timer({ rule: { repeat: "weekly", weekdays: [1], time: "07:30" } }));
    await flush();
    fireEvent.keyDown(field(), { key: "Enter" });
    await flush();
    expect(field()).toBeNull();
    expect(routes.changeTimer).toHaveBeenCalledTimes(1);
    expect(lineIn(2).textContent).toContain("每周一 7:30");
  });

  it("改 onto the time of another of the same words: said in place, nothing changes", async () => {
    const { routes } = await openChat({ api: { changeTimer: vi.fn(async () => Promise.reject(apiError(409, "timer_same"))) } });
    await click(within(lineIn(2)).getByRole("button", { name: "改" }));
    fireEvent.change(within(lineIn(2)).getByLabelText("几点"), { target: { value: "09:00" } });
    fireEvent.keyDown(within(lineIn(2)).getByLabelText("几点"), { key: "Enter" });
    await flush();
    expect(routes.changeTimer).toHaveBeenCalledWith(T1, { time: "09:00" });
    expect(within(lineIn(2)).getByRole("alert").textContent).toBe("这个时间已经有同样的一件了。");
    expect(lineIn(2).textContent).toContain("每周一 8:00");
  });

  it("someone else's timer (a member of the group sees it): 停掉 only", async () => {
    await openChat({ timers: [timer({ mine: false })] });
    expect(within(lineIn(2)).getAllByRole("button").map((b) => b.textContent)).toEqual(["停掉"]);
  });

  it("a member who could not see it asked for is sent no label: the line says when alone", async () => {
    await openChat({ timers: [timer({ mine: false, what: null })] });
    expect(lineIn(2).querySelector(".timer-what").textContent).toBe("每周一 8:00");
  });

  it("stopped because nobody read it: says so, and offers its owner 继续", async () => {
    const { routes } = await openChat({ timers: [timer({ state: "paused", why: "unread", next: null })] });
    expect(lineIn(3).textContent).toContain("前几次都没看，先停了");
    await click(within(lineIn(3)).getByRole("button", { name: "继续" }));
    expect(routes.resumeTimer).toHaveBeenCalledWith(T1);
  });

  it("the `timers` push reads them again", async () => {
    let now = [timer()];
    const { routes, transport } = await openChat({ timers: () => now });
    now = [timer({ state: "stopped", why: "member", next: null })];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    expect(routes.getConversationTimers).toHaveBeenCalledTimes(2);
    expect(lineIn(3)).toBeNull();
    expect(lineIn(2).textContent).toContain("已停掉");
  });
});

describe("when the room's members change", () => {
  it("(an Agent taken out ends its timers there) the lines read them again", async () => {
    let now = [timer()];
    const { routes, transport } = await openChat({ timers: () => now });
    now = [timer({ state: "stopped", why: "left", next: null })];
    await push(transport, { type: "conversation", id: A1 });
    await flush();
    expect(routes.getConversationTimers).toHaveBeenCalledTimes(2);
    expect(lineIn(3)).toBeNull();
  });
});

describe("the Agent's page", () => {
  it("定时任务 lists what is set: where, the next time, why the last one did not run, and what ended", async () => {
    const list = [
      timer({ missed: "points" }),
      timer({ id: "00000000-0000-4000-8000-0000000000d2", where: { own: false, title: "打卡群" }, rule: { repeat: "daily", time: "21:00" }, what: "提醒大家打卡", state: "stopped", why: "member", next: null }),
      timer({ id: "00000000-0000-4000-8000-0000000000d3", rule: { repeat: "once", time: "15:00", date: "2026-12-17" }, what: "给妈妈打电话", state: "done", next: null, missed: "paused" }),
      timer({ id: "00000000-0000-4000-8000-0000000000d4", rule: { repeat: "once", time: "09:00", date: "2026-12-18" }, what: "交房租", state: "done", next: null, outcome: "posted" }),
    ];
    const { routes } = await openChat({ timers: list });
    await click(screen.getByRole("button", { name: /^Agent/ }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await click(inMain().getByRole("tab", { name: "定时任务" }));
    expect(routes.getAgentTimers).toHaveBeenCalledWith(AG1);
    const rows = inMain().getAllByRole("listitem");
    expect(rows[0].textContent).toContain("这周的天气每周一 8:00 · 下次 ");
    expect(rows[0].textContent).toContain("上次没做 · 到点时点数不够私聊");
    expect(rows[1].textContent).toBe("最近结束的");
    expect(rows[2].textContent).toBe("提醒大家打卡每天 21:00 · 已停掉「打卡群」");
    // A one-off that was skipped is not done, and says why; 已做完 only when its reply was posted.
    expect(rows[3].textContent).toBe("给妈妈打电话12月17日 周四 15:00 · 没做 · 到点时暂停中私聊");
    expect(rows[4].textContent).toBe("交房租12月18日 周五 9:00 · 已做完私聊");
  });

  it("最近做了什么 counts what a timer made", async () => {
    const getAgentActivity = vi.fn(async () => ({ items: [{ at: at(1), kind: "timed", what: "吃药", room: "own", where: null, count: 3 }], next: null }));
    await openChat({ api: { getAgentActivity } });
    await click(screen.getByRole("button", { name: /^Agent/ }));
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await click(inMain().getByRole("tab", { name: "最近做了什么" }));
    expect(inMain().getAllByRole("listitem")[0].textContent).toContain("在你们的私聊按时做了「吃药」3 次");
  });
});

it("a group schedule distinguishes the owner's clock from the next occurrence here", async () => {
  const shared = timer({ mine: false, where: { own: false, title: "群聊" } });
  await openChat({ timers: [shared] });
  expect(lineIn(2).textContent).toContain("按主人时间");
  expect(lineIn(2).textContent).toContain(`下次 ${dateTimeText(shared.next)}（本地时间）`);
});

it.each(["observer", "speaker"])("in a group of Agents the lines stand as in any group, for whoever is there as %s", async (myRole) => {
  const there = timer({ where: { own: false, title: "大家聊聊" } });
  const { routes } = await openChat({
    timers: [there],
    room: {
      type: "agent_social", title: "大家聊聊", agentId: null, agent: null, myRole, creatorId: ME_ID,
      members: [{ id: AG1, role: "speaker", isCreator: false }, { id: ME_ID, role: myRole, isCreator: true }],
      social: { kind: "group", agents: [{ id: AG1, ownerId: ME_ID }], participants: [AG1], paused: [] },
    },
  });
  for (const seq of [2, 3]) {
    expect(lineIn(seq).textContent).toContain("每周一 8:00（按主人时间） · 这周的天气");
    expect(within(lineIn(seq)).getAllByRole("button").map((b) => b.textContent)).toEqual(["改", "停掉"]);
  }
  expect([...li(3).querySelectorAll(".msg-meta .tag")].some((t) => t.textContent === "定时")).toBe(true);
  await click(within(lineIn(3)).getByRole("button", { name: "停掉" }));
  expect(routes.stopTimer).toHaveBeenCalledWith(T1);
});

it.each(["几点", "哪天"])("clearing %s leaves the editor open on blur and Enter", async (label) => {
  const { routes } = await openChat({ timers: [timer({ rule: { repeat: "once", time: "08:00", date: "2026-12-21" } })] });
  const line = within(lineIn(2));
  await click(line.getByRole("button", { name: "改" }));
  const field = line.getByLabelText(label);
  fireEvent.change(field, { target: { value: "" } });
  fireEvent.blur(field);
  await flush();
  expect(line.getByRole("alert").textContent).toContain(label);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(line.getByLabelText(label)).toBe(field);
  expect(routes.changeTimer).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "Escape" });
  expect(line.queryByRole("alert")).toBeNull();
});

it("a corrected edit clears the previous refusal", async () => {
  const { routes } = await openChat();
  routes.changeTimer.mockRejectedValueOnce(apiError(409, "timer_same"));
  const line = within(lineIn(2));
  for (const time of ["09:00", "10:00"]) {
    await click(line.getByRole("button", { name: "改" }));
    const field = line.getByLabelText("几点");
    fireEvent.change(field, { target: { value: time } });
    fireEvent.keyDown(field, { key: "Enter" });
    await flush();
    if (time === "09:00") expect(line.getByRole("alert")).toBeTruthy();
  }
  expect(lineIn(2).textContent).toContain("10:00");
  expect(line.queryByRole("alert")).toBeNull();
});

it("a failed timer read can be retried once for all lines in the chat", async () => {
  const getConversationTimers = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue({ timers: [timer()] });
  await openChat({ api: { getConversationTimers } });
  expect(li(2).textContent).toContain("定时任务暂时无法读取");
  await click(within(li(2)).getByRole("button", { name: "重试" }));
  expect(getConversationTimers).toHaveBeenCalledTimes(2);
  for (const seq of [2, 3]) expect(within(lineIn(seq)).getByRole("button", { name: "停掉" })).toBeTruthy();
});
