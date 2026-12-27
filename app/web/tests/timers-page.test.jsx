// @vitest-environment jsdom
// The page 「定时任务」 (pages/TimersPage.jsx, pages/TimerForm.jsx): every timer of all my Agents in one place, its row at the top of the
// Agent list, 新建 and 改 in one form, and the same list and form in one Agent's own tab — over the real data layer with the fake
// transport and fake routes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, A2, AG1, AG2, G1, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, at, deferred, group, syncOf } from "./fixtures.js";
import { NOW, button, click, dialog, flush, inMain, installBrowser, mainText, openApp, push, toastText } from "./harness.jsx";
import { optionsOf, pickOption } from "./select-helpers.js";
import { forgetDrafts } from "../src/data/drafts.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  forgetDrafts();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const SITE_FREE = { source: "site", id: "free-1" };
const idOf = (n) => `00000000-0000-4000-8000-0000000000e${n}`;
/** The instant of a wall clock here (harness.jsx: it is 16 November 2026, a Monday, 12:00). */
const wall = (day, h, mi = 0) => new Date(2026, 10, day, h, mi).toISOString();
const timer = (n, over = {}) => ({
  id: idOf(n),
  agentId: AG1,
  conversationId: A1,
  where: { own: true, title: null },
  rule: { repeat: "daily", time: "08:00" },
  what: "告诉我今天的天气",
  state: "on",
  why: null,
  next: wall(17, 8),
  last: null,
  missed: null,
  outcome: null,
  mine: true,
  ...over,
});
const HELPER = agentOf(AG1, { model: SITE_FREE });
const COOK = agentOf(AG2, { handle: "cook", name: "厨师", conversationId: A2, createdAt: at(1), model: SITE_FREE });

/**
 * The app at `path` with my Agents, the group 「周末小组」 with the first of them in it, and the service's timers in `held` (a list the
 * fake routes change as the service would).
 */
async function openAt(path = "/agents/timers", { agents = [HELPER, COOK], timers = [], api = {} } = {}) {
  history.replaceState(null, "", path);
  const held = { timers: [...timers] };
  const put = (t) => {
    held.timers = held.timers.some((x) => x.id === t.id) ? held.timers.map((x) => (x.id === t.id ? t : x)) : [t, ...held.timers];
    return t;
  };
  const one = (id) => held.timers.find((t) => t.id === id);
  const routes = {
    getTimers: vi.fn(async () => ({ timers: held.timers })),
    getAgentTimers: vi.fn(async (id) => ({ timers: held.timers.filter((t) => t.agentId === id) })),
    // (The same id again: that timer, as it is by now.)
    createTimer: vi.fn(async ({ id, agentId, what, rule }) => one(id) ?? put(timer(0, { id, agentId, conversationId: agentId === AG2 ? A2 : A1, what, rule, next: wall(17, 8) }))),
    stopTimer: vi.fn(async (id) => put({ ...one(id), state: "stopped", why: "owner", next: null })),
    resumeTimer: vi.fn(async (id) => put({ ...one(id), state: "on", why: null, next: wall(17, 8) })),
    changeTimer: vi.fn(async (id, body) => put({ ...one(id), state: "on", why: null, ...body, next: wall(18, 9) })),
    ...api,
  };
  const conversations = [
    group(G1, { title: "周末小组", lastSeq: 1, readSeq: 1 }),
    ...agents.map((a) => agentConv(a.conversationId, a.id, { agent: { paused: a.paused, deleted: a.deleted }, lastSeq: 1, readSeq: 1 })),
  ];
  const app = await openApp({
    sync: () => syncOf(conversations, [], [...PRINCIPALS, ...agents.map((a) => agentPrincipal(a.id, a.handle, a.name))]),
    api: routes,
    handlers: { agents: () => ({ agents }), agent: (id) => agents.find((a) => a.id === id), run: () => ({ run: null }) },
  });
  await flush();
  return { ...app, routes, held };
}

/** The row of the page at the top of the Agent list. */
const row = () => document.querySelector(".list-col .timers-row");
/** The timers the page shows, as it shows them; and the quieter ones under them. */
const cards = () => [...document.querySelectorAll(".main-col .timer-card")];
const running = () => cards().filter((c) => !c.classList.contains("timer-ended"));
const ended = () => cards().filter((c) => c.classList.contains("timer-ended"));
const words = (list) => list.map((c) => c.querySelector(".timer-words").textContent);
const field = (label) => within(dialog()).getByLabelText(label);
const type = (label, value) => fireEvent.change(field(label), { target: { value } });
const press = (name) => click(within(dialog()).getByRole("button", { name }));
const choose = (label) => click(field(label));
const alerts = () => within(dialog()).queryAllByRole("alert").map((a) => a.textContent);

describe("the way there", () => {
  it("a row at the top of the Agent list says how many run, also at none, and opens the page; its address is its own, and Back leads back", async () => {
    await openAt("/agents", { timers: [timer(1), timer(2, { state: "paused", why: "unread", next: null }), timer(3, { state: "done", next: null, outcome: "posted" })] });
    expect(row().textContent).toBe("定时任务1 个进行中");
    // It is no Agent: the list under it is theirs alone.
    expect(row().closest(".agent-rows")).toBeNull();
    await click(row());
    expect(window.location.pathname).toBe("/agents/timers");
    expect(document.title).toContain("定时任务 · Agent");
    expect(row().getAttribute("aria-current")).toBe("page");
    expect(inMain().getByRole("heading", { name: "定时任务" })).toBeTruthy();
    history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe("/agents"));
    cleanup();
    await openAt("/agents");
    expect(row().textContent).toBe("定时任务还没有进行中的");
  });

  it("the page's own 返回 leads to the list; what the row says follows what is done on the page", async () => {
    const { routes } = await openAt("/agents/timers", { timers: [timer(1), timer(2, { next: wall(17, 9) })] });
    // (One read for both.)
    expect(routes.getTimers).toHaveBeenCalledTimes(1);
    expect(row().textContent).toContain("2 个进行中");
    await click(within(running()[0]).getByRole("button", { name: "停掉" }));
    expect(row().textContent).toContain("1 个进行中");
    await click(inMain().getByRole("button", { name: "返回我的 Agent" }));
    expect(window.location.pathname).toBe("/agents");
  });

  it("not read, the row says nothing it does not know, and the page says so with 重试", async () => {
    const getTimers = vi.fn().mockRejectedValueOnce(apiError(503, "busy")).mockResolvedValue({ timers: [timer(1)] });
    await openAt("/agents/timers", { api: { getTimers } });
    expect(row().textContent).toBe("定时任务");
    expect(mainText()).toContain("定时任务暂时无法读取");
    expect(inMain().queryByRole("button", { name: "新建" })).toBeTruthy();
    await click(inMain().getByRole("button", { name: "重试" }));
    expect(words(running())).toEqual(["告诉我今天的天气"]);
    expect(row().textContent).toContain("1 个进行中");
  });
});

describe("the page", () => {
  it("shows every one that runs or paused, the next to come first: what, its rule, the next time, which Agent, where when not in its own chat, and what went wrong; what ended stands under them", async () => {
    await openAt("/agents/timers", {
      timers: [
        timer(1, { what: "提醒我吃药", rule: { repeat: "weekly", weekdays: [1, 3], time: "21:00" }, next: wall(18, 21), missed: "points" }),
        timer(2, { agentId: AG2, conversationId: A2, what: "想一道晚饭", next: wall(16, 17, 30), rule: { repeat: "daily", time: "17:30" } }),
        timer(3, { state: "paused", why: "unread", next: null, what: "讲个笑话" }),
        timer(4, { conversationId: G1, where: { own: false, title: "周末小组" }, what: "提醒大家打卡", next: wall(17, 8) }),
        timer(5, { state: "done", next: null, outcome: "posted", what: "交房租", rule: { repeat: "once", date: "2026-11-10", time: "09:00" } }),
        timer(6, { state: "stopped", why: "owner", next: null, what: "喝水" }),
      ],
    });
    expect(words(running())).toEqual(["想一道晚饭", "提醒大家打卡", "提醒我吃药", "讲个笑话"]);
    const [dinner, clockIn, pills, joke] = running();
    expect(dinner.textContent).toContain("每天 17:30 · 下次 今天 17:30");
    expect(within(dinner).getByRole("img", { name: "厨师" })).toBeTruthy();
    expect(dinner.querySelector(".timer-place").textContent).toBe("厨师");
    expect(clockIn.textContent).toContain("下次 明天 8:00");
    expect(clockIn.querySelector(".timer-place").textContent).toBe("小助手 · 「周末小组」");
    expect(pills.textContent).toContain("每周一、三 21:00 · 下次 11月18日 21:00");
    expect(pills.textContent).toContain("上次没做 · 到点时点数不够");
    expect(joke.textContent).toContain("前几次都没看，先停了");
    expect(within(joke).getAllByRole("button").map((b) => b.textContent)).toEqual(["小助手", "继续", "改", "停掉"]);
    // Under them, under a heading of their own, with nothing left to press but the way to the chat.
    expect(inMain().getByRole("heading", { name: "最近结束的" })).toBeTruthy();
    expect(words(ended())).toEqual(["交房租", "喝水"]);
    expect(ended()[0].textContent).toContain("已做完");
    expect(ended()[1].textContent).toContain("已停掉");
    expect(within(ended()[1]).getAllByRole("button").map((b) => b.textContent)).toEqual(["小助手"]);
  });

  it("two Agents of one name are told apart by their account names; one that would not act at the hour says so", async () => {
    const twin = { ...COOK, name: "小助手", paused: true };
    await openAt("/agents/timers", { agents: [HELPER, twin], timers: [timer(1), timer(2, { agentId: AG2, conversationId: A2, next: wall(17, 9) })] });
    expect(running().map((c) => c.querySelector(".timer-place").textContent)).toEqual(["小助手 @helper", "小助手 @cook"]);
    expect(running()[0].textContent).not.toContain("暂停中");
    expect(running()[1].textContent).toContain("小助手暂停中，恢复之前到点不会做。");
  });

  it("a tap on the place opens that chat: the Agent's own, or the group", async () => {
    await openAt("/agents/timers", { timers: [timer(1), timer(2, { conversationId: G1, where: { own: false, title: "周末小组" }, next: wall(17, 9) })] });
    await click(running()[1].querySelector(".timer-place"));
    expect(window.location.pathname).toBe(`/chat/${G1}`);
    history.back();
    await vi.waitFor(() => expect(window.location.pathname).toBe("/agents/timers"));
    await flush();
    await click(running()[0].querySelector(".timer-place"));
    expect(window.location.pathname).toBe(`/chat/${A1}`);
  });

  it("停掉 at once, 撤销 on the toast; the one stopped goes under the others; 继续 sets a paused one going", async () => {
    const { routes } = await openAt("/agents/timers", { timers: [timer(1), timer(2, { state: "paused", why: "unread", next: null, what: "讲个笑话" })] });
    await click(within(running()[0]).getByRole("button", { name: "停掉" }));
    expect(routes.stopTimer).toHaveBeenCalledWith(idOf(1));
    expect(words(running())).toEqual(["讲个笑话"]);
    expect(words(ended())).toEqual(["告诉我今天的天气"]);
    expect(toastText()).toBe("已停掉撤销");
    await click(button("撤销"));
    expect(words(running())).toEqual(["告诉我今天的天气", "讲个笑话"]);
    await click(within(running()[1]).getByRole("button", { name: "继续" }));
    expect(routes.resumeTimer).toHaveBeenLastCalledWith(idOf(2));
    expect(running()[1].textContent).toContain("下次 明天 8:00");
  });

  it("the `timers` push reads them again", async () => {
    const { routes, transport, held } = await openAt("/agents/timers", { timers: [timer(1)] });
    held.timers = [];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    expect(routes.getTimers).toHaveBeenCalledTimes(2);
    expect(cards()).toEqual([]);
  });

  it("after a reconnect they are read again: what changed meanwhile was told to nobody here", async () => {
    const { routes, held, layer } = await openAt("/agents/timers", { timers: [timer(1)] });
    held.timers = [timer(1, { what: "告诉我后天的天气" }), timer(2, { what: "喝水", next: wall(17, 9) })];
    await act(async () => layer.pause());
    await act(async () => layer.resume());
    await flush();
    expect(routes.getTimers).toHaveBeenCalledTimes(2);
    expect(words(running())).toEqual(["告诉我后天的天气", "喝水"]);
    expect(row().textContent).toContain("2 个进行中");
  });

  it("a list asked for before something was done here, and answered after it, does not undo it on the page", async () => {
    const late = deferred();
    const { transport, held, routes } = await openAt("/agents/timers", { timers: [timer(1), timer(2, { what: "喝水", next: wall(17, 9) })] });
    const before = [timer(1), timer(2, { what: "喝水", rule: { repeat: "daily", time: "09:30" }, next: wall(17, 9, 30) })];
    routes.getTimers.mockImplementationOnce(() => late.promise);
    await push(transport, { type: "timers", conversationId: A1 });
    await click(within(running()[0]).getByRole("button", { name: "停掉" }));
    await click(inMain().getByRole("button", { name: "新建" }));
    type("要做什么", "浇花");
    await press("新建");
    late.resolve({ timers: before });
    await flush();
    // (What it says of the others is news.)
    expect(words(running())).toEqual(["浇花", "喝水"]);
    expect(running()[1].textContent).toContain("每天 9:30");
    expect(words(ended())).toEqual(["告诉我今天的天气"]);
    // One asked for later has the last word.
    held.timers = [timer(1)];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    expect([words(running()), words(ended())]).toEqual([["告诉我今天的天气"], []]);
  });

  it("empty: one sentence of what one can do here, and the button", async () => {
    await openAt("/agents/timers");
    expect(document.querySelector(".main-col .timers-empty").textContent).toBe("让 Agent 到了时间自己来做一件事，比如每天早上告诉你天气。 新建");
    expect(inMain().getAllByRole("button", { name: "新建" })).toHaveLength(1);
    await click(inMain().getByRole("button", { name: "新建" }));
    expect(dialog()).toBeTruthy();
  });

  it("with no Agent to do it (none, or only one of my own computer's): an Agent first, and the way to make one", async () => {
    await openAt("/agents/timers", { agents: [] });
    expect(document.querySelector(".main-col .timers-empty").textContent).toBe("先有一个 Agent，就能让 Agent 到了时间自己来做一件事，比如每天早上告诉你天气。创建 Agent");
    await click(inMain().getByRole("button", { name: "创建 Agent" }));
    expect(window.location.pathname).toBe("/agents/new");
  });
});

describe("新建", () => {
  const open = async (options) => {
    const app = await openAt("/agents/timers", options);
    await click(inMain().getByRole("button", { name: "新建" }));
    return app;
  };

  it("asks three things with sensible values in them, sets it at once, and says when it comes next", async () => {
    const { routes } = await open({});
    expect(within(dialog()).getByRole("heading").textContent).toBe("新建定时任务");
    expect(optionsOf(field("让谁来做"))).toEqual([[AG1, "小助手"], [AG2, "厨师"]]);
    expect(within(dialog()).getAllByRole("radio").map((r) => [r.parentElement.textContent, r.checked])).toEqual([["一次", false], ["每天", true], ["每周", false], ["每月", false]]);
    expect(field("几点").value).toBe("08:00");
    pickOption(field("让谁来做"), AG2);
    type("要做什么", "  想一道晚饭，\n别太辣  ");
    type("几点", "17:30");
    await press("新建");
    expect(routes.createTimer).toHaveBeenCalledTimes(1);
    expect(routes.createTimer.mock.calls[0][0]).toEqual({ id: expect.any(String), agentId: AG2, what: "想一道晚饭，\n别太辣", rule: { repeat: "daily", time: "17:30" } });
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("定好了，下次 明天 8:00");
    expect(words(running())).toEqual(["想一道晚饭，\n别太辣"]);
    expect(row().textContent).toContain("1 个进行中");
  });

  it("一次 asks the day too, tomorrow filled in; 每周 its days, 每月 its day; the time stays as it was chosen", async () => {
    const { routes } = await open({});
    type("要做什么", "交房租");
    type("几点", "09:30");
    await choose("一次");
    expect([field("哪天").value, field("几点").value]).toEqual(["2026-11-17", "09:30"]);
    type("哪天", "2026-12-01");
    await press("新建");
    expect(routes.createTimer.mock.calls[0][0].rule).toEqual({ repeat: "once", date: "2026-12-01", time: "09:30" });

    await click(inMain().getByRole("button", { name: "新建" }));
    // (A new one starts anew.)
    expect([field("要做什么").value, field("几点").value]).toEqual(["", "08:00"]);
    type("要做什么", "写周报");
    await choose("每周");
    expect(field("周一").checked).toBe(true);
    await choose("周五");
    await choose("周三");
    await press("新建");
    expect(routes.createTimer.mock.calls[1][0].rule).toEqual({ repeat: "weekly", weekdays: [1, 3, 5], time: "08:00" });

    await click(inMain().getByRole("button", { name: "新建" }));
    type("要做什么", "对账");
    await choose("每月");
    expect(field("几号").textContent).toBe("1 日");
    expect(dialog().textContent).not.toContain("最后一天");
    pickOption(field("几号"), 31);
    expect(dialog().textContent).toContain("没有 31 日的月份，在当月最后一天做。");
    await press("新建");
    expect(routes.createTimer.mock.calls[2][0].rule).toEqual({ repeat: "monthly", day: 31, time: "08:00" });
  });

  it("what is missing is said at its place, and nothing is sent", async () => {
    const { routes } = await open({});
    await press("新建");
    expect(alerts()).toEqual(["写下要做什么。"]);
    type("要做什么", "字".repeat(501));
    await press("新建");
    expect(alerts()).toEqual(["太长了：最多 500 个字，现在 501 个。"]);
    expect(field("要做什么").value).toHaveLength(501);
    type("要做什么", "喝水");
    await choose("每周");
    await choose("周一");
    await press("新建");
    expect(alerts()).toEqual(["至少选一天。"]);
    await choose("一次");
    type("哪天", "");
    await press("新建");
    expect(alerts()).toEqual(["选一下哪天。"]);
    await choose("每天");
    type("几点", "");
    await press("新建");
    expect(alerts()).toEqual(["选一下几点。"]);
    expect(routes.createTimer).not.toHaveBeenCalled();
  });

  it.each([
    ["timer_past", "这个时间已经过了，换一个吧。"],
    ["timer_full", "这个 Agent 的定时任务已经太多了，先停掉几个不用的，再来新建。"],
    ["agent_deleted", "这个 Agent 已删除。"],
    ["not_offered", "外接的 Agent 还不能定时，换一个吧。"],
  ])("refused (%s): said in plain words in the form, with everything typed still in it", async (code, text) => {
    await open({ api: { createTimer: vi.fn(async () => Promise.reject(apiError(409, code))) } });
    type("要做什么", "交房租");
    await choose("一次");
    await press("新建");
    expect(alerts()).toEqual([text]);
    expect([field("要做什么").value, field("哪天").value]).toEqual(["交房租", "2026-11-17"]);
    // (Something else chosen: what was said of the last try goes.)
    type("几点", "10:00");
    expect(alerts()).toEqual([]);
  });

  it("the answer lost, or pressed twice: it is the same one that is asked for; another Agent chosen meanwhile is another one", async () => {
    const lost = deferred();
    const createTimer = vi.fn(() => lost.promise);
    await open({ api: { createTimer } });
    type("要做什么", "喝水");
    const send = within(dialog()).getByRole("button", { name: "新建" });
    fireEvent.click(send);
    fireEvent.click(send);
    await flush();
    expect(createTimer).toHaveBeenCalledTimes(1);
    lost.reject(apiError(0, "network_error"));
    await flush();
    expect(alerts()).toEqual(["连不上服务，请检查网络后重试。"]);
    createTimer.mockImplementation(() => Promise.reject(apiError(0, "network_error")));
    await press("新建");
    pickOption(field("让谁来做"), AG2);
    await press("新建");
    pickOption(field("让谁来做"), AG1);
    await press("新建");
    const ids = createTimer.mock.calls.map(([body]) => body.id);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[3]).toBe(ids[0]);
  });

  it("closed by a slip (×, Back, a tap beside it), what was typed is there when it is opened again; 取消 lets it go", async () => {
    await open({});
    type("要做什么", "提醒我浇花");
    await choose("每月");
    await press("关闭");
    expect(dialog()).toBeNull();
    await click(inMain().getByRole("button", { name: "新建" }));
    expect([field("要做什么").value, field("每月").checked]).toEqual(["提醒我浇花", true]);
    await press("取消");
    await click(inMain().getByRole("button", { name: "新建" }));
    expect([field("要做什么").value, field("每天").checked]).toEqual(["", true]);
  });

  it("one whose answer was lost and that is there after all: 新建 begins a new one, never writes over it", async () => {
    const { transport, held, routes } = await open({ api: { createTimer: vi.fn(async () => Promise.reject(apiError(0, "network_error"))) } });
    type("要做什么", "喝水");
    await press("新建");
    const { id } = routes.createTimer.mock.calls[0][0];
    held.timers = [timer(0, { id, what: "喝水" })];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    await press("关闭");
    await click(inMain().getByRole("button", { name: "新建" }));
    expect(field("要做什么").value).toBe("");
    type("要做什么", "交房租");
    await press("新建");
    expect(routes.createTimer.mock.calls[1][0].id).not.toBe(id);
  });

  describe("asked for, its answer lost, and there after all", () => {
    /** 新建 of 「喝水」 whose answer is lost; then `since` is done to that timer elsewhere. The page has not heard of either. */
    const lostOne = async (since) => {
      const app = await open({});
      const make = app.routes.createTimer.getMockImplementation();
      app.routes.createTimer.mockImplementationOnce(async (body) => {
        await make(body);
        throw apiError(0, "network_error");
      });
      type("要做什么", "喝水");
      await press("新建");
      expect(alerts()).toEqual(["连不上服务，请检查网络后重试。"]);
      app.held.timers = app.held.timers.map((t) => ({ ...t, ...since }));
      return { ...app, id: app.routes.createTimer.mock.calls[0][0].id };
    };

    it("sent again it is that timer as it is by now: what was changed elsewhere since stays", async () => {
      const { routes, id } = await lostOne({ rule: { repeat: "daily", time: "10:00" } });
      await press("新建");
      expect(routes.createTimer.mock.calls.map(([body]) => body.id)).toEqual([id, id]);
      expect(routes.changeTimer).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      expect(running()[0].textContent).toContain("每天 10:00");
    });

    it("what was typed since the first try is a change of that one, of nothing else in it", async () => {
      const { routes, id } = await lostOne({ rule: { repeat: "daily", time: "10:00" } });
      type("要做什么", "喝一大杯水");
      await press("新建");
      expect(routes.changeTimer.mock.calls).toEqual([[id, { what: "喝一大杯水" }]]);
      expect(words(running())).toEqual(["喝一大杯水"]);
      expect(running()[0].textContent).toContain("每天 10:00");
    });

    it("ended meanwhile, it is said to be; other words typed since are a new one, never lost", async () => {
      await lostOne({ state: "stopped", why: "owner", next: null });
      await press("新建");
      expect(toastText()).toBe("之前已经定过了，已停掉");
      expect(running()).toEqual([]);
      cleanup();
      forgetDrafts();
      const { routes, id } = await lostOne({ state: "stopped", why: "owner", next: null });
      type("要做什么", "喝一大杯水");
      await press("新建");
      expect(routes.changeTimer).not.toHaveBeenCalled();
      expect(routes.createTimer.mock.calls.at(-1)[0]).toMatchObject({ what: "喝一大杯水" });
      expect(routes.createTimer.mock.calls.at(-1)[0].id).not.toBe(id);
      expect(words(running())).toEqual(["喝一大杯水"]);
      expect(toastText()).toBe("定好了，下次 明天 8:00");
    });

    it("seen in the list by now: other words typed since are there when 新建 is opened again, for a new one", async () => {
      const { transport, routes, id } = await lostOne({});
      type("要做什么", "喝一大杯水");
      await push(transport, { type: "timers", conversationId: A1 });
      await flush();
      await press("关闭");
      await click(inMain().getByRole("button", { name: "新建" }));
      expect(field("要做什么").value).toBe("喝一大杯水");
      await press("新建");
      expect(routes.createTimer.mock.calls.at(-1)[0].id).not.toBe(id);
      expect(words(running()).sort()).toEqual(["喝一大杯水", "喝水"]);
    });
  });

  it("what was written for an Agent that is gone by now goes to no other by itself: said, and one is chosen", async () => {
    const { transport, routes } = await open({});
    pickOption(field("让谁来做"), AG2);
    type("要做什么", "想一道晚饭");
    transport.handlers.agent = (id) => (id === AG2 ? { ...COOK, deleted: true } : HELPER);
    transport.handlers.agents = () => ({ agents: [HELPER, { ...COOK, deleted: true }] });
    await push(transport, { type: "agent", id: AG2 });
    await flush();
    const asks = async () => {
      expect(alerts()).toEqual(["厨师已经不在了，选一下让谁来做。"]);
      expect(field("让谁来做").textContent).toBe("选一个");
      await press("新建");
      expect(routes.createTimer).not.toHaveBeenCalled();
      expect(field("要做什么").value).toBe("想一道晚饭");
    };
    await asks();
    // Opened again it is the same.
    await press("关闭");
    await click(inMain().getByRole("button", { name: "新建" }));
    await asks();
    pickOption(field("让谁来做"), AG1);
    expect(alerts()).toEqual([]);
    await press("新建");
    expect(routes.createTimer.mock.calls[0][0]).toMatchObject({ agentId: AG1, what: "想一道晚饭" });
  });

  it("while it is being saved nothing in the form can be changed; refused, all of it can", async () => {
    const answer = deferred();
    await open({ api: { createTimer: vi.fn(() => answer.promise) } });
    type("要做什么", "喝水");
    await press("新建");
    const closed = () => [field("让谁来做"), field("要做什么"), field("每天"), field("几点")].map((el) => el.matches(":disabled"));
    expect(closed()).toEqual([true, true, true, true]);
    answer.reject(apiError(409, "timer_full"));
    await flush();
    expect(closed()).toEqual([false, false, false, false]);
    expect(field("要做什么").value).toBe("喝水");
  });

  it("one Agent alone is not asked about; one that would not act says so before it is set", async () => {
    await open({ agents: [{ ...HELPER, paused: true }] });
    expect(within(dialog()).queryByLabelText("让谁来做")).toBeNull();
    expect(dialog().textContent).toContain("由小助手来做");
    expect(dialog().textContent).toContain("小助手暂停中，恢复之前到点不会做。");
  });
});

describe("改", () => {
  it("opens the same form filled in: the words, the rule and the time are all changeable, the Agent stays", async () => {
    const { routes } = await openAt("/agents/timers", { timers: [timer(1, { rule: { repeat: "weekly", weekdays: [1, 3], time: "21:00" }, what: "提醒我吃药" })] });
    await click(within(running()[0]).getByRole("button", { name: "改" }));
    expect(within(dialog()).getByRole("heading").textContent).toBe("改定时任务");
    expect(within(dialog()).queryByLabelText("让谁来做")).toBeNull();
    expect(dialog().textContent).toContain("由小助手来做");
    expect([field("要做什么").value, field("每周").checked, field("周一").checked, field("周二").checked, field("周三").checked, field("几点").value]).toEqual(["提醒我吃药", true, true, false, true, "21:00"]);
    type("要做什么", "提醒我吃维生素");
    await choose("每天");
    await press("保存");
    expect(routes.changeTimer).toHaveBeenCalledWith(idOf(1), { what: "提醒我吃维生素", rule: { repeat: "daily", time: "21:00" } });
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("改好了，下次 11月18日 9:00");
    expect(words(running())).toEqual(["提醒我吃维生素"]);
    expect(running()[0].textContent).toContain("每天 21:00");
  });

  it("left as it was asks for nothing; a paused one saved goes on", async () => {
    const { routes } = await openAt("/agents/timers", { timers: [timer(1), timer(2, { state: "paused", why: "unread", next: null, what: "讲个笑话" })] });
    await click(within(running()[0]).getByRole("button", { name: "改" }));
    await press("保存");
    expect(dialog()).toBeNull();
    expect(routes.changeTimer).not.toHaveBeenCalled();
    await click(within(running()[1]).getByRole("button", { name: "改" }));
    await press("保存");
    expect(routes.changeTimer).not.toHaveBeenCalled();
    expect(routes.resumeTimer).toHaveBeenCalledWith(idOf(2));
    expect(running().every((c) => c.textContent.includes("下次"))).toBe(true);
  });

  it("only what was changed is sent: what another device changed meanwhile stays", async () => {
    const { routes, held } = await openAt("/agents/timers", { timers: [timer(1, { rule: { repeat: "weekly", weekdays: [1, 3], time: "21:00" } })] });
    await click(within(running()[0]).getByRole("button", { name: "改" }));
    held.timers = [timer(1, { what: "告诉我北京的天气", rule: { repeat: "weekly", weekdays: [1, 3], time: "21:00" } })];
    // (A day taken out and put in again is no change.)
    await choose("周一");
    await choose("周一");
    type("几点", "20:00");
    await press("保存");
    expect(routes.changeTimer.mock.calls).toEqual([[idOf(1), { rule: { repeat: "weekly", weekdays: [1, 3], time: "20:00" } }]]);
    expect(words(running())).toEqual(["告诉我北京的天气"]);
    await click(within(running()[0]).getByRole("button", { name: "改" }));
    type("要做什么", "告诉我上海的天气");
    await press("保存");
    expect(routes.changeTimer.mock.calls[1]).toEqual([idOf(1), { what: "告诉我上海的天气" }]);
  });

  it("closed by a slip, what was typed is there when the same timer's 改 is opened again, over the timer as it is by now; 取消 lets it go, and so does saving", async () => {
    const { transport, held, routes } = await openAt("/agents/timers", { timers: [timer(1), timer(2, { what: "喝水", next: wall(17, 9) })] });
    const change = (n) => click(within(running()[n]).getByRole("button", { name: "改" }));
    await change(0);
    type("要做什么", "告诉我北京的天气");
    await press("关闭");
    held.timers = [timer(1, { rule: { repeat: "daily", time: "07:00" } }), held.timers[1]];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    // (Another one's is its own.)
    await change(1);
    expect(field("要做什么").value).toBe("喝水");
    await press("关闭");
    await change(0);
    expect([field("要做什么").value, field("几点").value]).toEqual(["告诉我北京的天气", "07:00"]);
    await press("取消");
    await change(0);
    expect(field("要做什么").value).toBe("告诉我今天的天气");
    type("要做什么", "告诉我上海的天气");
    await press("关闭");
    await change(0);
    const answer = deferred();
    routes.changeTimer.mockImplementationOnce(() => answer.promise);
    await press("保存");
    expect(field("要做什么").matches(":disabled")).toBe(true);
    answer.resolve(timer(1, { what: "告诉我上海的天气", rule: { repeat: "daily", time: "07:00" } }));
    await flush();
    expect(routes.changeTimer.mock.calls).toEqual([[idOf(1), { what: "告诉我上海的天气" }]]);
    expect(dialog()).toBeNull();
    held.timers = [timer(1, { what: "告诉我广州的天气" })];
    await push(transport, { type: "timers", conversationId: A1 });
    await flush();
    await change(0);
    expect(field("要做什么").value).toBe("告诉我广州的天气");
  });

  it("one that speaks in a group says who will read the words; what the service refuses is said in the form", async () => {
    const refuse = vi.fn(async () => Promise.reject(apiError(409, "timer_same")));
    await openAt("/agents/timers", { timers: [timer(1, { conversationId: G1, where: { own: false, title: "周末小组" } })], api: { changeTimer: refuse } });
    await click(within(running()[0]).getByRole("button", { name: "改" }));
    expect(dialog().textContent).toContain("由小助手在「周末小组」里做，群里的人看得到要做什么");
    type("几点", "09:00");
    await press("保存");
    expect(alerts()).toEqual(["这个时间已经有同样的一件了。"]);
    refuse.mockImplementation(async () => Promise.reject(apiError(409, "timer_ended")));
    await press("保存");
    expect(alerts()).toEqual(["这个已经结束了，改不了。可以新建一个。"]);
    expect(field("几点").value).toBe("09:00");
  });
});

describe("one Agent's own tab", () => {
  const openTab = async (options) => {
    const app = await openAt(`/agents/${AG1}`, options);
    await click(inMain().getByRole("tab", { name: "定时任务" }));
    return app;
  };

  it("lists that Agent's alone, without naming it on each, and 新建 there is for that Agent", async () => {
    const { routes } = await openTab({ timers: [timer(1), timer(2, { agentId: AG2, conversationId: A2, what: "想一道晚饭" })] });
    expect(routes.getAgentTimers).toHaveBeenCalledWith(AG1);
    expect(words(running())).toEqual(["告诉我今天的天气"]);
    expect(running()[0].querySelector(".timer-place").textContent).toBe("私聊");
    await click(inMain().getByRole("button", { name: "新建" }));
    expect(within(dialog()).queryByLabelText("让谁来做")).toBeNull();
    expect(dialog().textContent).toContain("由小助手来做");
    type("要做什么", "提醒我浇花");
    await press("新建");
    expect(routes.createTimer.mock.calls[0][0]).toMatchObject({ agentId: AG1, what: "提醒我浇花" });
    expect(words(running())).toContain("提醒我浇花");
    // (The row beside it counts it at once.)
    expect(row().textContent).toContain("3 个进行中");
  });

  it("empty, it says both ways to set one", async () => {
    await openTab({});
    expect(document.querySelector(".main-col .timers-empty").textContent).toBe("还没有定时任务。在聊天里跟小助手说一句就行，比如「每天早上八点告诉我天气」，也可以在这里新建。 新建");
  });
});
