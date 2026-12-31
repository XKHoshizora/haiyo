// @vitest-environment jsdom
// 日期 of the search inside a chat: one month of days, on which only those with messages can be pressed (pages/ChatCalendar.jsx).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, BO, G1, apiError, deferred, group, range, syncOf } from "./fixtures.js";
import { button, click, dialog, elapse, flush, installBrowser, openApp } from "./harness.jsx";

beforeAll(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Today is Monday, 2026-11-16 (harness.jsx); the chat began on 2026-09-28. */
const MONTHS = { "2026-09": { "2026-09-28": 1 }, "2026-10": { "2026-10-05": 12, "2026-10-31": 40 }, "2026-11": { "2026-11-02": 60, "2026-11-16": 190 } };
const daysOf = (month) => ({ days: Object.entries(MONTHS[month] ?? {}).map(([day, seq]) => ({ day, seq })), first: "2026-09" });

async function openCalendar(conversationDays = async (_id, month) => daysOf(month)) {
  const calls = {
    conversationDays: vi.fn(conversationDays),
    searchConversation: vi.fn(async () => ({ messages: [], nextBefore: null, lookedTo: null, principals: {} })),
    listMessages: vi.fn(async (_id, { before, limit = 50 } = {}) => {
      const messages = range(G1, 1, 200, [ANN, BO]).filter((m) => (before ? m.seq < before : true)).slice(-limit);
      return { messages, nextBefore: messages[0]?.seq > 1 ? messages[0].seq : null, principals: {} };
    }),
  };
  const app = await openApp({ sync: () => syncOf([group(G1, { lastSeq: 200, readSeq: 200 })], range(G1, 171, 200, [ANN, BO])), api: calls });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await click(button("搜索本会话"));
  await click(button("日期"));
  return { ...app, ...calls };
}
const table = () => within(dialog()).getByRole("grid");
const title = () => table().getAttribute("aria-label");
const days = () => [...table().querySelectorAll("td button")];
const pressable = () => days().filter((d) => d.getAttribute("aria-disabled") !== "true").map((d) => d.textContent);
const on = () => document.activeElement.getAttribute("aria-label");
const key = async (name) => {
  fireEvent.keyDown(document.activeElement, { key: name });
  await flush();
};
const arrow = (name) => within(dialog()).getByRole("button", { name });
const can = (name) => arrow(name).getAttribute("aria-disabled") !== "true";

describe("the month", () => {
  it("stands there before the days arrive, as high then as after; weeks begin on Monday", async () => {
    const answer = deferred();
    const { conversationDays } = await openCalendar(() => answer.promise);
    expect(conversationDays.mock.calls).toEqual([[G1, "2026-11"]]);
    expect([title(), days().length, table().querySelectorAll("tbody tr").length, pressable()]).toEqual(["2026年11月", 30, 6, []]);
    expect(table().getAttribute("aria-busy")).toBe("true");
    expect([...table().querySelectorAll("th")].map((x) => x.textContent).join("")).toBe("一二三四五六日");
    expect([can("上个月"), can("下个月")]).toEqual([false, false]);
    const before = days().map((d) => d.closest("td").cellIndex);
    answer.resolve(daysOf("2026-11"));
    await flush();
    expect([pressable(), days().map((d) => d.closest("td").cellIndex), table().querySelectorAll("tbody tr").length]).toEqual([["2", "16"], before, 6]);
    // (The first of November 2026 is a Sunday.)
    expect(before[0]).toBe(6);
    expect(table().hasAttribute("aria-busy")).toBe(false);
  });

  it("today is marked, and a day says its whole date", async () => {
    await openCalendar();
    const today = table().querySelector('[aria-current="date"]');
    expect(today.getAttribute("aria-label")).toBe("2026年11月16日 星期一");
    expect(document.activeElement).toBe(today);
  });

  it("‹ and › stop at the chat's first month and at this one; a month read is not asked again", async () => {
    const { conversationDays } = await openCalendar();
    expect([can("上个月"), can("下个月")]).toEqual([true, false]);
    await click(arrow("上个月"));
    await elapse(200);
    await click(arrow("上个月"));
    await elapse(200);
    expect([title(), pressable(), can("上个月"), can("下个月")]).toEqual(["2026年9月", ["28"], false, true]);
    await click(arrow("上个月"));
    expect(title()).toBe("2026年9月");
    await click(arrow("下个月"));
    await elapse(200);
    expect([title(), pressable()]).toEqual(["2026年10月", ["5", "31"]]);
    expect([title(), conversationDays.mock.calls.map((c) => c[1])]).toEqual(["2026年10月", ["2026-11", "2026-10", "2026-09"]]);
  });

  it("only the month turning stops at is asked for", async () => {
    const { conversationDays } = await openCalendar(async (_id, month) => ({ ...daysOf(month), first: "2024-01" }));
    for (let i = 0; i < 6; i += 1) await key("PageUp");
    await click(arrow("上个月"));
    await elapse(199);
    expect([title(), conversationDays.mock.calls.length]).toEqual(["2026年4月", 1]);
    await elapse(1);
    expect(conversationDays.mock.calls.map((c) => c[1])).toEqual(["2026-11", "2026-04"]);
  });

  it("a month left while it is read, and come back to, is not asked for twice", async () => {
    const answers = { "2026-10": deferred() };
    const { conversationDays } = await openCalendar((_id, month) => answers[month]?.promise ?? Promise.resolve(daysOf(month)));
    await click(arrow("上个月"));
    await elapse(200);
    await click(arrow("下个月"));
    await click(arrow("上个月"));
    await elapse(200);
    answers["2026-10"].resolve(daysOf("2026-10"));
    await flush();
    expect([pressable(), conversationDays.mock.calls.length]).toEqual([["5", "31"], 2]);
  });

  it("a chat with nothing in it has no month before this one", async () => {
    await openCalendar(async () => ({ days: [], first: null }));
    expect([pressable(), can("上个月"), can("下个月")]).toEqual([[], false, false]);
  });

  it("a failure lies over the days with 重试, which reads the month again", async () => {
    let broken = true;
    await openCalendar(async (_id, month) => {
      if (broken) throw apiError(500, "internal");
      return daysOf(month);
    });
    expect([title(), days().length]).toEqual(["2026年11月", 30]);
    broken = false;
    await click(within(dialog()).getByRole("button", { name: "重试" }));
    expect([pressable(), within(dialog()).queryByRole("button", { name: "重试" })]).toEqual([["2", "16"], null]);
  });

  it("read again, it is a month being read: the failure is gone at once, and the focus is on its day", async () => {
    const answers = [Promise.reject(apiError(500, "internal")), deferred()];
    answers[0].catch(() => {});
    let asked = 0;
    await openCalendar(() => answers[asked++].promise ?? answers[0]);
    expect(table().hasAttribute("aria-busy")).toBe(false);
    await click(within(dialog()).getByRole("button", { name: "重试" }));
    expect([dialog().querySelector(".notice"), table().getAttribute("aria-busy"), on()]).toEqual([null, "true", "2026年11月16日 星期一"]);
    answers[1].resolve(daysOf("2026-11"));
    await flush();
    expect([pressable(), table().hasAttribute("aria-busy")]).toEqual([["2", "16"], false]);
  });

  it("a month that could not be read is read anew when it is come back to", async () => {
    let broken = true;
    await openCalendar(async (_id, month) => {
      if (broken && month === "2026-10") throw apiError(500, "internal");
      return daysOf(month);
    });
    await click(arrow("上个月"));
    await elapse(200);
    expect(dialog().querySelector(".notice")).toBeTruthy();
    await click(arrow("下个月"));
    expect([title(), dialog().querySelector(".notice")]).toEqual(["2026年11月", null]);
    broken = false;
    await click(arrow("上个月"));
    expect(dialog().querySelector(".notice")).toBeNull();
    await elapse(200);
    expect(pressable()).toEqual(["5", "31"]);
  });
});

describe("with the keyboard", () => {
  it("the arrows go by day and week, over days with nothing and into the next month, and stop at the ends", async () => {
    await openCalendar();
    await key("ArrowRight");
    expect(on()).toBe("2026年11月17日 星期二");
    await key("ArrowUp");
    await key("Home");
    expect(on()).toBe("2026年11月9日 星期一");
    await key("End");
    expect(on()).toBe("2026年11月15日 星期日");
    await key("ArrowUp");
    await key("ArrowUp");
    await key("ArrowLeft");
    await elapse(200);
    expect([title(), on(), pressable()]).toEqual(["2026年10月", "2026年10月31日 星期六", ["5", "31"]]);
    await key("PageUp");
    expect(on()).toBe("2026年9月30日 星期三");
    await key("PageUp");
    expect(on()).toBe("2026年9月30日 星期三");
    // One stop for Tab, wherever the arrows are.
    expect(days().filter((d) => d.tabIndex === 0)).toEqual([document.activeElement]);
  });

  it("Escape closes it and not the search", async () => {
    await openCalendar();
    await key("Escape");
    expect([dialog(), screen.getByLabelText("在本会话中搜索") !== null]).toEqual([null, true]);
    expect(document.activeElement).toBe(button("日期"));
  });
});

describe("a day pressed", () => {
  it("closes it and goes to that day's first message; the search is put aside with what was typed", async () => {
    const { listMessages } = await openCalendar();
    await click(days()[0]);
    expect([dialog() !== null, listMessages.mock.calls.length]).toEqual([true, 0]);
    await click(days()[1]);
    expect([dialog(), screen.queryByLabelText("在本会话中搜索")]).toEqual([null, null]);
    expect(listMessages).toHaveBeenCalled();
    expect(screen.getByText("正在查看较早的消息")).toBeTruthy();
    expect([...document.querySelectorAll("ol.messages .bubble")].some((b) => b.textContent === "m60")).toBe(true);
  });

  it("Back closes the calendar, then the search", async () => {
    await openCalendar();
    vi.useRealTimers();
    const back = () =>
      act(async () => {
        window.history.back();
        await new Promise((done) => setTimeout(done, 80));
      });
    await back();
    expect([dialog(), screen.queryByLabelText("在本会话中搜索") !== null]).toEqual([null, true]);
    await back();
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
    expect(screen.getByTestId("message-list")).toBeTruthy();
  });
});
