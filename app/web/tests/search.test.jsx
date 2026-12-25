// @vitest-environment jsdom
// Message search: the list's global search, the search inside a chat, and jumping to a hit (a detached window of messages).
import React from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { AG1, ANN, BO, D1, G1, ME_ID, agentPrincipal, apiError, at, deferred, direct, group, range, syncOf, wire } from "./fixtures.js";
import { NOW, button, click, elapse, flush, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { BOX, layOutList } from "./list-layout.js";
import { Highlight, excerpt, fromMatch } from "../src/pages/SearchHits.jsx";
import { previewOfMarkdown } from "../src/ui/markdownPreview.js";
import { searchHitView } from "../src/data/viewmodel.js";
import { READ_DELAY_MS } from "../src/pages/ChatView.jsx";
import { useMessageSearch } from "../src/pages/useMessageSearch.js";
import { startShell, stopShell } from "../src/shell/bridge.js";
import { HELLO, installShell } from "./shell-fake.js";

beforeAll(() => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
});
beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SENDERS = [ANN, BO];
/** G1: me, 小安, 阿波; 200 messages, the newest 30 (171..200) held, all read. D1: m1..m3. */
const baseSync = (extra = {}) => () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 200, readSeq: 200, ...extra })],
    [...range(D1, 1, 3), ...range(G1, 171, 200, SENDERS)],
  );

/** The service's paging: the newest `limit` messages below `before`, `nextBefore` when older ones exist. */
function history(total = 200) {
  return vi.fn(async (conversationId, { before, limit = 50 } = {}) => {
    if (conversationId !== G1) return { messages: [], nextBefore: null, principals: {} };
    const below = range(G1, 1, total, SENDERS).filter((m) => (before ? m.seq < before : true));
    const page = below.slice(-limit);
    return { messages: page, nextBefore: page.length > 0 && page[0].seq > 1 ? page[0].seq : null, principals: {} };
  });
}

const hit = (seq, text, extra = {}) => wire(G1, seq, ANN, text, { createdAt: at(seq % 50), ...extra });
const page = (messages, nextBefore = null, lookedTo = null) => ({ messages, nextBefore, lookedTo, principals: {} });
/** What a search is asked with (and the signal that ends it). */
const asked = (o) => ({ limit: 20, before: null, signal: expect.any(AbortSignal), ...o });
/** As many hits as stop the search until the person asks for more: `first`, then nineteen of other words. */
const full = (first, seq) => [hit(seq, first), ...Array.from({ length: 19 }, (_, i) => hit(seq - 1 - i, `其他${i}`))];
const looking = () => screen.queryByText(/^正在往前找/)?.textContent ?? null;

const listBox = () => screen.getByLabelText("搜索联系人、群聊、聊天记录");
const typeInList = (value) => fireEvent.change(listBox(), { target: { value } });
/** The chats the list's search found something in: [name, how many lines as said, the line shown]. */
const found = () =>
  [...document.querySelectorAll(".list-col mark")].map((m) => m.closest(".row")).map((row) => [row.querySelector(".row-name").textContent, row.querySelector(".tag")?.textContent ?? null, row.querySelector(".row-preview").textContent]);
const openGroup = () => click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
const openChatSearch = () => click(button("搜索本会话"));
const chatBox = () => screen.getByLabelText("在本会话中搜索");
const typeInChat = (value) => fireEvent.change(chatBox(), { target: { value } });
const messageTexts = () => [...document.querySelectorAll("ol.messages .bubble")].map((x) => x.textContent);
const hasMessage = (text) => messageTexts().some((t) => t.includes(text));
const bar = () => screen.queryByText("正在查看较早的消息");
const listEl = () => document.querySelector("ol.messages");
/** Gives the message list a layout jsdom lacks, scrolled to `scrollTop`. */
function tallList(scrollTop, { scrollHeight = 3000, clientHeight = 600 } = {}) {
  const list = listEl();
  let top = scrollTop;
  // (A browser reports 0 for a list that is display: none, and forgets the position while it is.)
  Object.defineProperty(list, "scrollTop", {
    configurable: true,
    get: () => (list.style.display === "none" ? 0 : top),
    set: (v) => {
      if (list.style.display !== "none") top = v;
    },
  });
  list.forget = () => (top = 0);
  Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
  return list;
}

describe("the view of a hit keeps its mentions for the list to draw", () => {
  it("ids are mapped (mine is me) and a file hit has none", () => {
    const view = searchHitView(wire(G1, 5, ANN, "@bo 好", { mentions: [{ id: ME_ID, start: 0, length: 3 }] }), { meId: ME_ID, now: Date.now() });
    expect(view.mentions).toEqual([{ id: "me", start: 0, length: 3 }]);
  });
});

describe("an answer belongs to the query it was asked for", () => {
  it("one that comes when the next query is already shown, and its own request not yet ended, is nobody's", async () => {
    const waiting = [];
    const search = vi.fn((q) => ({ then: (answer) => waiting.push(() => answer({ ok: true, hits: [{ conversationId: G1, seq: 1, text: q }], nextBefore: null })) }));
    const { result, rerender } = renderHook(
      ({ q }) => {
        const found = useMessageSearch(q, search);
        // (Before the effects of the same render, which end the older request.)
        React.useLayoutEffect(() => {
          if (found.q === "新词" && waiting.length === 1) waiting[0]();
        });
        return found;
      },
      { initialProps: { q: "旧词" } },
    );
    await elapse(300);
    expect(search).toHaveBeenCalledTimes(1);
    rerender({ q: "新词" });
    expect(result.current).toMatchObject({ status: "loading", q: "新词", hits: [] });
    await elapse(300);
    act(() => waiting[1]());
    expect(result.current).toMatchObject({ status: "ready", q: "新词", hits: [{ text: "新词" }] });
  });
});

describe("text of a hit", () => {
  it("marks every match, ignoring case, from text nodes only", () => {
    render(<Highlight text="Hello hello <b>HeLLo</b>" q="hello" />);
    const marks = [...document.querySelectorAll("mark")].map((m) => m.textContent);
    expect(marks).toEqual(["Hello", "hello", "HeLLo"]);
    expect(document.querySelector("b")).toBeNull();
  });

  it("treats the query's regular-expression characters as plain text", () => {
    render(<Highlight text="a.b (c) a.b" q="a.b" />);
    expect([...document.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["a.b", "a.b"]);
    cleanup();
    render(<Highlight text="x" q="(" />);
    expect(document.querySelector("mark")).toBeNull();
  });

  it("shortens a long text around its first match", () => {
    const text = `${"前".repeat(200)}目标${"后".repeat(200)}`;
    const cut = excerpt(text, "目标");
    expect(cut).toContain("目标");
    expect([...cut].length).toBeLessThan(130);
    expect(cut.startsWith("…") && cut.endsWith("…")).toBe(true);
    expect(excerpt("短", "短")).toBe("短");
  });

  it("never cuts the words found, however long they are", () => {
    for (const length of [90, 97, 100]) {
      const words = "找".repeat(length - 1) + "到";
      const cut = excerpt(`${"前".repeat(200)}${words}${"后".repeat(200)}`, words);
      expect(cut).toContain(words);
      expect([...cut].length).toBeLessThanOrEqual(122);
      expect(fromMatch(cut, words)).toContain(words);
    }
  });

  it("never parts an emoji from its skin tone, nor a family, at either end", () => {
    const whole = (text, emoji) => expect(text.replaceAll(emoji, "").replace(/[…甲目标]/gu, "")).toBe("");
    for (const emoji of ["👍🏽", "👨‍👩‍👧"]) {
      for (const pad of [0, 1, 2, 3, 4]) {
        const text = `${emoji.repeat(60)}${"甲".repeat(pad)}目标${"甲".repeat(pad)}${emoji.repeat(100)}`;
        whole(excerpt(text, "目标"), emoji);
        whole(fromMatch(text, "目标"), emoji);
        whole(previewOfMarkdown("甲".repeat(pad) + emoji.repeat(100)), emoji);
      }
    }
  });

  it("begins a line a little before its first match (nine Chinese characters, or twice as many letters, the sender's name among them), and keeps all that follows", () => {
    const said = "记下啦，小星：你想要小店招牌橘底蓝字，编号是 qge，编号不改";
    expect(fromMatch(said, "编号")).toBe("…小店招牌橘底蓝字，编号是 qge，编号不改");
    expect(fromMatch(said, "编号", "小安")).toBe("…招牌橘底蓝字，编号是 qge，编号不改");
    // (A long name is cut short after five characters, and takes no more.)
    expect(fromMatch(said, "编号", "欧阳上官慕容司马诸葛东方")).toBe("…底蓝字，编号是 qge，编号不改");
    expect(fromMatch("please remember to buy the milk", "MILK")).toBe("…member to buy the milk");
    // Long words found have less before them, or nothing: the list column's line is no longer than eighteen characters.
    expect(fromMatch("你想要小店招牌橘底蓝字，周末一起去看海边的灯塔吧", "周末一起去看海边的灯塔吧")).toBe("…底蓝字，周末一起去看海边的灯塔吧");
    expect(fromMatch("你想要小店招牌橘底蓝字，周末一起去看海边的灯塔吧", "周末一起去看海边的灯塔吧", "欧阳上官慕容")).toBe("…周末一起去看海边的灯塔吧");
    // A start one character short would save nothing; nor has a line without the match, or one that opens with it, anything to leave out.
    expect(fromMatch("我们明天晚上一起去看编号", "编号")).toBe("我们明天晚上一起去看编号");
    expect([fromMatch("编号是 qge", "编号"), fromMatch("没有这个词的一行文字放在这里", "编号"), fromMatch("随便", " ")]).toEqual(["编号是 qge", "没有这个词的一行文字放在这里", "随便"]);
  });
});

describe("global search in the conversation list", () => {
  it("waits 300 ms after the last keystroke, then asks once with the trimmed text", async () => {
    const searchAll = vi.fn(async () => page([]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("聚");
    await elapse(200);
    typeInList(" 聚餐 ");
    await elapse(299);
    expect(searchAll).not.toHaveBeenCalled();
    await elapse(1);
    expect(searchAll).toHaveBeenCalledTimes(1);
    expect(searchAll).toHaveBeenCalledWith(asked({ q: "聚餐" }));
  });

  it("never asks for more than 100 characters: the box is capped and a longer text is not sent", async () => {
    const searchAll = vi.fn(async () => page([]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    expect(listBox().maxLength).toBe(100);
    typeInList("长".repeat(101));
    await elapse(500);
    expect(searchAll).not.toHaveBeenCalled();
    typeInList("长".repeat(100));
    await elapse(300);
    expect(searchAll).toHaveBeenCalledTimes(1);
  });

  it("shows the hits below the local matches with the conversation, the sender and the match emphasised", async () => {
    const searchAll = vi.fn(async () => page([hit(50, "周末聚餐在哪里")]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("聚餐");
    await elapse(300);
    const label = screen.getByText("聊天记录", { selector: ".rows-label" });
    expect(label).toBeTruthy();
    const row = document.querySelector(".list-col .row-preview mark").closest("button");
    expect(within(row).getByText("周末小组")).toBeTruthy();
    expect(row.querySelector(".row-preview").textContent).toBe("小安：周末聚餐在哪里");
    expect(row.querySelector("mark").textContent).toBe("聚餐");
    expect(row.querySelector("time").textContent).toBe("09:00");
  });

  it("ignores the answer of an older query that arrives after a newer one", async () => {
    const first = deferred();
    const second = deferred();
    const searchAll = vi.fn(({ q }) => (q === "旧" ? first.promise : second.promise));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("旧");
    await elapse(300);
    typeInList("新");
    await elapse(300);
    expect(searchAll).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(page([hit(60, "新的结果")])));
    await act(async () => first.resolve(page([hit(61, "旧的结果")])));
    await flush();
    expect(document.querySelector(".list-col").textContent).toContain("新的结果");
    expect(document.querySelector(".list-col").textContent).not.toContain("旧的结果");
  });

  it("a keystroke while a search is in flight drops its answer", async () => {
    const pending = deferred();
    const searchAll = vi.fn(() => pending.promise);
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("慢");
    await elapse(300);
    typeInList("");
    await act(async () => pending.resolve(page([hit(60, "迟到的结果")])));
    await flush();
    expect(document.querySelector(".list-col").textContent).not.toContain("迟到的结果");
    expect(screen.queryByText("聊天记录")).toBeNull();
  });

  it("pages with the cursor: 继续向更早的记录搜索 asks for the next page and appends it", async () => {
    const searchAll = vi.fn(async ({ before }) => (before ? page([hit(20, "第二页")], null) : page(full("第一页", 50), "cursor-1")));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("页");
    await elapse(300);
    await click(button("继续向更早的记录搜索"));
    expect(searchAll).toHaveBeenLastCalledWith(asked({ q: "页", before: "cursor-1" }));
    expect(screen.queryByRole("button", { name: "继续向更早的记录搜索" })).toBeNull();
    expect(found()).toEqual([["周末小组", "21 条", "小安：第一页"]]);
  });

  it("stands by chat: its name, how many lines once all has been looked at, and the newest of them; a tap opens that chat's own results", async () => {
    const rest = deferred();
    const hers = wire(D1, 3, ANN, "聚餐去吗", { createdAt: at(40) });
    const searchAll = vi.fn(({ before }) => (before ? rest.promise : Promise.resolve(page([hit(50, "聚餐改到周日"), hers, hit(20, "聚餐在哪")], "c1", new Date(NOW).toISOString()))));
    const searchConversation = vi.fn(async () => page([hit(50, "聚餐改到周日"), hit(20, "聚餐在哪"), hit(10, "说说聚餐")]));
    await openApp({ sync: baseSync(), api: { searchAll, searchConversation } });
    typeInList("聚餐");
    await elapse(300);
    // Nobody knows yet how many there are, so no number is said.
    expect(found()).toEqual([["周末小组", null, "小安：聚餐改到周日"], ["小安", null, "聚餐去吗"]]);
    await act(async () => rest.resolve(page([hit(10, "说说聚餐")])));
    expect(found()).toEqual([["周末小组", "3 条", "小安：聚餐改到周日"], ["小安", null, "聚餐去吗"]]);

    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    expect(screen.getByLabelText("周末小组", { selector: "section" })).toBeTruthy();
    expect(chatBox().value).toBe("聚餐");
    // (There is something to read: the focus, and with it a phone's keyboard, stays out of the box.)
    expect(document.activeElement).not.toBe(chatBox());
    await elapse(300);
    expect(searchConversation).toHaveBeenCalledWith(G1, asked({ q: "聚餐" }));
    expect([...document.querySelectorAll(".search-hits .row-preview")].map((x) => x.textContent)).toEqual(["聚餐改到周日", "聚餐在哪", "说说聚餐"]);
    // Closed, it stays closed; another chat, and this one again from the list, begin without it.
    await click(button("关闭会话搜索"));
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
    typeInList("");
    await flush();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await openGroup();
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
  });

  it("shows loading, empty, rate-limited and busy as quiet notes with a retry", async () => {
    const answers = [new Promise(() => {})];
    const searchAll = vi.fn(() => answers.shift());
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("等");
    expect(screen.getByText("正在搜索…")).toBeTruthy();
    await elapse(300);
    expect(screen.getByText("正在搜索…")).toBeTruthy();

    searchAll.mockImplementation(async () => page([]));
    typeInList("没有");
    await elapse(300);
    expect(screen.getByText("没有找到相关聊天记录")).toBeTruthy();

    searchAll.mockImplementation(async () => {
      throw apiError(429, "rate_limited");
    });
    typeInList("忙");
    await elapse(300);
    expect(screen.getByText(/搜索太频繁了，请稍等一会儿再试。/)).toBeTruthy();

    searchAll.mockImplementation(async () => {
      throw apiError(503, "busy");
    });
    await click(button("重试"));
    expect(screen.getByText(/服务现在有点忙，请稍后再试。/)).toBeTruthy();

    searchAll.mockImplementation(async () => page([hit(70, "忙完了")]));
    await click(button("重试"));
    expect(document.querySelector(".list-col mark").textContent).toBe("忙");
    expect(toastText()).toBeNull();
  });

  it("a failure while paging keeps the hits and offers a retry", async () => {
    let calls = 0;
    const searchAll = vi.fn(async () => {
      calls += 1;
      if (calls === 2) throw apiError(429, "rate_limited");
      return page(full("第一页", 50), "cursor-1");
    });
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("页");
    await elapse(300);
    await click(button("继续向更早的记录搜索"));
    expect(document.querySelector(".list-col").textContent).toContain("第一页");
    expect(screen.getByText(/搜索太频繁了/)).toBeTruthy();
    await click(button("重试"));
    expect(searchAll).toHaveBeenCalledTimes(3);
    expect(searchAll).toHaveBeenLastCalledWith(asked({ q: "页", before: "cursor-1" }));
  });

  describe("goes on by itself", () => {
    const day = (n) => new Date(NOW - n * 24 * 3600 * 1000);
    const text = (d) => `${d.getFullYear() === 2026 ? "" : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`;
    const words = () => [...document.querySelectorAll(".list-col mark")].map((m) => m.closest(".row-preview").textContent);

    it("from where the service stopped, says how far back it has looked, shows what it finds in another chat below what there is, and is quiet at the beginning", async () => {
      const answers = [deferred(), deferred(), deferred(), deferred()];
      const searchAll = vi.fn(() => answers[searchAll.mock.calls.length - 1].promise);
      await openApp({ sync: baseSync(), api: { searchAll } });
      typeInList("页");
      await elapse(300);
      expect([looking(), screen.queryByText("正在搜索…") !== null]).toEqual([null, true]);
      await act(async () => answers[0].resolve(page([], "c1", day(0).toISOString())));
      expect([looking(), screen.queryByText("正在搜索…")]).toEqual(["正在往前找，已找到 今天", null]);
      await act(async () => answers[1].resolve(page([hit(50, "第一页")], "c2", day(40).toISOString())));
      expect([looking(), words()]).toEqual([`正在往前找，已找到 ${text(day(40))}`, ["小安：第一页"]]);
      const row = document.querySelector(".list-col mark").closest("li");
      await act(async () => answers[2].resolve(page([hit(40, "第二页"), wire(D1, 2, ANN, "另一页")], "c3", day(400).toISOString())));
      expect([looking(), words()]).toEqual([`正在往前找，已找到 ${text(day(400))}`, ["小安：第一页", "另一页"]]);
      expect(row.isConnected && document.querySelector(".list-col mark").closest("li") === row).toBe(true);
      // Nothing to press while it goes on: what comes in would move it.
      expect(screen.queryByRole("button", { name: "继续向更早的记录搜索" })).toBeNull();
      await act(async () => answers[3].resolve(page([])));
      expect([looking(), words()]).toEqual([null, ["小安：第一页", "另一页"]]);
      expect(searchAll.mock.calls.map(([o]) => o.before)).toEqual([null, "c1", "c2", "c3"]);
      expect(screen.queryByText("没有找到相关聊天记录")).toBeNull();
    });

    it("says there is nothing only when it has come to the beginning", async () => {
      const last = deferred();
      await openApp({ sync: baseSync(), api: { searchAll: vi.fn(async ({ before }) => (before ? last.promise : page([], "c1", day(3).toISOString()))) } });
      typeInList("页");
      await elapse(300);
      expect([looking(), screen.queryByText("没有找到相关聊天记录")]).toEqual([`正在往前找，已找到 ${text(day(3))}`, null]);
      await act(async () => last.resolve(page([])));
      expect([looking(), screen.queryByText("没有找到相关聊天记录") !== null]).toEqual([null, true]);
    });

    it("until it has found twenty; then the button goes on, saying so, until there is another chat to show, or to the beginning", async () => {
      const later = deferred();
      const answers = [...[190, 178, 160, 140].map((seq, i) => page(full(`第${i}页`, seq).slice(0, i < 2 ? 12 : 20), `c${i + 1}`, day(i + 1).toISOString())), later.promise];
      const searchAll = vi.fn(async () => (searchAll.mock.calls.length <= answers.length ? answers[searchAll.mock.calls.length - 1] : page([hit(3, "最早的一页")])));
      await openApp({ sync: baseSync(), api: { searchAll } });
      typeInList("页");
      await elapse(300);
      expect([searchAll.mock.calls.length, looking()]).toEqual([2, null]);
      // Forty more in the chat that stands there already are nothing new on the screen: it goes on.
      await click(button("继续向更早的记录搜索"));
      expect([searchAll.mock.calls.length, looking()]).toEqual([5, `正在往前找，已找到 ${text(day(4))}`]);
      expect(screen.queryByRole("button", { name: "继续向更早的记录搜索" })).toBeNull();
      await act(async () => later.resolve(page([hit(90, "第四页"), wire(D1, 2, ANN, "另一页")], "c5", day(5).toISOString())));
      expect([searchAll.mock.calls.length, looking(), words()]).toEqual([5, null, ["小安：第0页", "另一页"]]);
      // No further chat: the next press comes to the beginning, and the numbers stand there.
      await click(button("继续向更早的记录搜索"));
      expect([searchAll.mock.calls.length, looking(), found()[0][1]]).toEqual([6, null, "66 条"]);
    });

    it("no longer than it is on screen: another query, a closed box or a hidden tab ends the request under way, and the tab back in front goes on from there", async () => {
      const signals = [];
      const searchAll = vi.fn(({ before, signal }) => {
        signals.push(signal);
        return before ? new Promise(() => {}) : Promise.resolve(page([hit(50, "第一页")], "c1", day(2).toISOString()));
      });
      await openApp({ sync: baseSync(), api: { searchAll } });
      typeInList("页");
      await elapse(300);
      expect([signals.length, signals[1].aborted]).toEqual([2, false]);
      const see = async (state) => {
        vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
        await act(async () => document.dispatchEvent(new Event("visibilitychange")));
        await elapse(1000);
      };
      await see("hidden");
      expect([signals.length, signals[1].aborted, words()]).toEqual([2, true, ["小安：第一页"]]);
      await see("visible");
      expect([signals.length, signals[2].aborted, searchAll.mock.calls[2][0].before]).toEqual([3, false, "c1"]);
      typeInList("第");
      expect(signals[2].aborted).toBe(true);
      await elapse(300);
      expect([signals.length, signals[4].aborted]).toEqual([5, false]);
      typeInList("");
      await elapse(1000);
      expect([signals.length, signals[4].aborted]).toEqual([5, true]);
    });
  });

  it("a hostile text stays text", async () => {
    const evil = "<img src=x onerror=1> img";
    const searchAll = vi.fn(async () => page([hit(50, evil)]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("img");
    await elapse(300);
    expect(document.querySelector(".list-col img[src=\"x\"]")).toBeNull();
    const preview = document.querySelector(".list-col .row-preview");
    expect(preview.textContent).toBe(`小安：${evil}`);
    expect([...preview.querySelectorAll("mark")].map((m) => m.textContent)).toEqual(["img", "img"]);
  });

  it("in a chat between two only I am named before the line, the other's name being the row's own; in a group whoever said it, in a box that cuts a long name short", async () => {
    const theirs = wire(D1, 2, ANN, "周末聚餐在哪里");
    const mine = wire(G1, 50, ME_ID, "聚餐改到周日");
    const searchAll = vi.fn(async () => page([theirs, mine]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("聚餐");
    await elapse(300);
    expect(found()).toEqual([["小安", null, "周末聚餐在哪里"], ["周末小组", null, "你：聚餐改到周日"]]);
    expect([...document.querySelectorAll(".list-col .hit-sender")].map((x) => x.textContent)).toEqual(["你"]);
    searchAll.mockResolvedValueOnce(page([wire(D1, 3, ME_ID, "聚餐见")]));
    typeInList("聚餐见");
    await elapse(300);
    expect(found()).toEqual([["小安", null, "你：聚餐见"]]);
  });

  it("a file message is found by its name; my own hit shows 你", async () => {
    const file = wire(G1, 55, ME_ID, "说明", { kind: "file", attachment: { id: "00000000-0000-4000-8000-00000000f001", name: "报告.pdf", size: 10, inline: false } });
    const searchAll = vi.fn(async () => page([file]));
    await openApp({ sync: baseSync(), api: { searchAll } });
    typeInList("报告");
    await elapse(300);
    expect(document.querySelector(".list-col .row-preview").textContent).toBe("你：报告.pdf · 说明");
  });

  it("a hit opens its conversation and jumps to the message", async () => {
    const searchAll = vi.fn(async () => page([hit(50, "老消息里的聚餐")]));
    const listMessages = history();
    await openApp({ sync: baseSync(), api: { searchAll, listMessages } });
    typeInList("聚餐");
    await elapse(300);
    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    expect(listMessages).toHaveBeenCalledWith(G1, { before: 75, limit: 50 });
    expect(screen.getByLabelText("周末小组", { selector: "section" })).toBeTruthy();
    expect(hasMessage("m50")).toBe(true);
    expect(bar()).toBeTruthy();
    expect(document.querySelector(".msg.flash").textContent).toContain("m50");
  });

  it("a hit in the chat that is open with its own results takes their place", async () => {
    const searchAll = vi.fn(async () => page([hit(190, "最近的聚餐")]));
    const searchConversation = vi.fn(async () => page([hit(180, "说说电影"), hit(175, "电影票")]));
    await openApp({ sync: baseSync(), api: { searchAll, searchConversation } });
    await openGroup();
    await openChatSearch();
    typeInChat("电影");
    await elapse(300);
    expect(document.querySelectorAll(".search-hits .row")).toHaveLength(2);
    typeInList("聚餐");
    await elapse(300);
    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    expect([screen.queryByLabelText("在本会话中搜索") === null, document.querySelector(".search-hits") === null, listEl().style.display]).toEqual([true, true, ""]);
    expect(document.querySelector(".msg.flash").textContent).toContain("m190");
  });

  it("a jump that finishes after I moved on to another chat scrolls nothing, there or when I come back", async () => {
    const gate = deferred();
    const load = history();
    const listMessages = vi.fn(async (...args) => (await gate.promise, load(...args)));
    // (165: its window reaches the messages held here, so it is there when I come back.)
    await openApp({ sync: baseSync(), api: { searchAll: vi.fn(async () => page([hit(165, "聚餐")])), listMessages } });
    typeInList("聚餐");
    await elapse(300);
    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    typeInList("");
    await flush();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    gate.resolve();
    await flush();
    expect(document.querySelector(".msg.flash")).toBeNull();
    await openGroup();
    expect(hasMessage("m165")).toBe(true);
    expect([document.querySelector(".msg.flash"), bar()]).toEqual([null, null]);
  });
});

describe("search inside a conversation", () => {
  async function inChat(api = {}) {
    const app = await openApp({ sync: baseSync(), api });
    await openGroup();
    await openChatSearch();
    return app;
  }

  it("a reply is found by the name of a file its Agent made: the names stand before its words, the matched one first and marked; a reply that is only its file is not an empty line", async () => {
    const file = (n, name) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name, size: 2048, inline: false, mime: "application/octet-stream" });
    const reply = (seq, text, files, extra = {}) => wire(G1, seq, BO, text, { files, ...extra });
    await inChat({
      searchConversation: vi.fn(async () =>
        page([
          reply(53, "@bo 两个都好了", [file(1, "周报.docx"), file(2, "预算.xlsx")], { mentions: [{ id: BO, start: 0, length: 3 }] }),
          reply(52, "表格在这里，你看看", [file(3, "预算.xlsx")]),
          reply(51, "", [file(4, "预算 2.xlsx")]),
        ]),
      ),
    });
    typeInChat("预算");
    await elapse(300);
    const rows = [...document.querySelectorAll(".search-hits .row-preview")];
    // (A mention among the words is still drawn as @name: the names are put in front of the words as drawn.)
    expect(rows.map((el) => el.textContent)).toEqual(["预算.xlsx 等 2 个附件 · @阿波 两个都好了", "预算.xlsx · 表格在这里，你看看", "预算 2.xlsx"]);
    expect(rows.map((el) => el.querySelector("mark").textContent)).toEqual(["预算", "预算", "预算"]);
  });

  it("asks the service after 300 ms with the conversation, the text and no cursor", async () => {
    const searchConversation = vi.fn(async () => page([]));
    await inChat({ searchConversation });
    typeInChat("聚");
    await elapse(299);
    expect(searchConversation).not.toHaveBeenCalled();
    await elapse(1);
    expect(searchConversation).toHaveBeenCalledWith(G1, asked({ q: "聚" }));
  });

  it("lists the hits newest first in place of the messages, with the sender, time and emphasised match", async () => {
    const searchConversation = vi.fn(async (_id, { before }) => (before ? new Promise(() => {}) : page([hit(150, "再聚餐吧"), hit(50, "周末聚餐")], 50, at(0))));
    await inChat({ searchConversation });
    typeInChat("聚餐");
    await elapse(300);
    const rows = [...document.querySelectorAll(".search-hits .row")];
    expect(rows.map((r) => r.querySelector(".row-preview").textContent)).toEqual(["再聚餐吧", "周末聚餐"]);
    expect(rows[0].querySelector(".row-name").textContent).toBe("小安");
    expect(rows[0].querySelector("mark").textContent).toBe("聚餐");
    expect(screen.getByText("2+ 条结果")).toBeTruthy();
    expect(listEl().style.display).toBe("none");
    expect(getComputedStyle(listEl()).display).toBe("none");
  });

  it("a hit is drawn as the bubble draws it: a mention is @name (not the handle typed), and an Agent's hit has no bidi control or mark", async () => {
    const typed = "聚餐 @bo 来";
    const searchConversation = vi.fn(async () => page([hit(150, typed, { mentions: [{ id: BO, start: 3, length: 3 }] })]));
    await inChat({ searchConversation });
    typeInChat("聚餐");
    await elapse(300);
    const preview = document.querySelector(".search-hits .row-preview").textContent;
    expect(preview).toBe("聚餐 @阿波 来");
    expect(preview).not.toContain("@bo");
  });

  it("an Agent's hit is shown without its Markdown markers, as the chat list shows it; a person's as typed; one found among the markers as written", async () => {
    const said = (seq, text) => wire(G1, seq, AG1, text);
    const searchConversation = vi.fn(async (_id, { q }) => ({
      ...page(q === "编号" ? [said(150, "记下啦，**编号**是 **qge**。"), said(149, "## 编号\n- `A1`"), hit(148, "编号 *别动*")] : [said(150, "看[官网](https://haiyo.example/menu)")]),
      principals: { [AG1]: agentPrincipal(AG1) },
    }));
    await inChat({ searchConversation });
    const shown = async (q) => {
      typeInChat(q);
      await elapse(300);
      return [...document.querySelectorAll(".search-hits .row-preview")].map((x) => [x.textContent, x.querySelector("mark")?.textContent]);
    };
    expect(await shown("编号")).toEqual([["记下啦，编号是 qge。", "编号"], ["编号 A1", "编号"], ["编号 *别动*", "编号"]]);
    expect(await shown("haiyo.example")).toEqual([["看[官网](https://haiyo.example/menu)", "haiyo.example"]]);
  });

  it("an Agent's hit keeps its files' names as they are, every match in view, and the end of a long line whole", async () => {
    const file = { id: "00000000-0000-4000-8000-000000000001", name: "预算_2026.csv", size: 2048, inline: false, mime: "text/csv" };
    const long = `目标${"字".repeat(117)}目标`;
    const texts = { 预算: wire(G1, 150, AG1, "**做好了**", { files: [file] }), foo: wire(G1, 150, AG1, "[主页](https://foo.example) 说明，再看 foo"), 目标: wire(G1, 150, AG1, long) };
    await inChat({ searchConversation: vi.fn(async (_id, { q }) => ({ ...page([texts[q]]), principals: { [AG1]: agentPrincipal(AG1) } })) });
    const shown = async (q) => {
      typeInChat(q);
      await elapse(300);
      const row = document.querySelector(".search-hits .row-preview");
      return [row.textContent, row.querySelectorAll("mark").length];
    };
    expect(await shown("预算")).toEqual(["预算_2026.csv · 做好了", 1]);
    expect(await shown("foo")).toEqual(["[主页](https://foo.example) 说明，再看 foo", 2]);
    const [text, marks] = await shown("目标");
    expect([marks, /目…?$/.test(text)]).toEqual([1, false]);
  });

  it("r7: a hit is highlighted on the text as drawn: a query that matches only a handle (the service matched the stored text) highlights nothing and the hit is shown from its start", async () => {
    const typed = "聚餐 @bo 来";
    const searchConversation = vi.fn(async () => page([hit(150, typed, { mentions: [{ id: BO, start: 3, length: 3 }] })]));
    await inChat({ searchConversation });
    typeInChat("bo");
    await elapse(300);
    const row = document.querySelector(".search-hits .row-preview");
    expect(row.textContent).toBe("聚餐 @阿波 来");
    expect(row.querySelector("mark")).toBeNull();
  });

  it("closing the search brings the list back where it was, or at the newest messages when it was there", async () => {
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])) });
    const list = tallList(2400);
    typeInChat("聚餐");
    await elapse(300);
    await click(button("关闭会话搜索"));
    expect(list.scrollTop).toBe(3000); // it was at the end: stays at the end
    await openChatSearch();
    fireEvent.scroll(list);
    list.scrollTop = 500;
    fireEvent.scroll(list);
    typeInChat("聚餐");
    await elapse(300);
    list.forget();
    await click(button("关闭会话搜索"));
    expect(list.scrollTop).toBe(500);
  });

  it("after a hit was opened, 搜索本会话 brings back the words, what they found and the place in it; closed, it begins anew", async () => {
    const searchConversation = vi.fn(async () => page([hit(190, "最近的聚餐"), hit(50, "周末聚餐")]));
    await inChat({ searchConversation, listMessages: history() });
    const texts = () => [...document.querySelectorAll(".search-hits .row-preview")].map((x) => x.textContent);
    typeInChat("聚餐");
    await elapse(300);
    document.querySelector(".search-hits").scrollTop = 40;
    fireEvent.scroll(document.querySelector(".search-hits"));
    await click(document.querySelectorAll(".search-hits .row")[1]);
    expect([hasMessage("m50"), document.querySelector(".search-hits")]).toEqual([true, null]);
    await openChatSearch();
    expect([chatBox().value, texts(), document.querySelector(".search-hits").scrollTop]).toEqual(["聚餐", ["最近的聚餐", "周末聚餐"], 40]);
    // (The other hit from there, and the same once more; asked for once in all.)
    await click(document.querySelectorAll(".search-hits .row")[0]);
    expect(document.querySelector(".msg.flash").textContent).toContain("m190");
    await openChatSearch();
    expect(texts()).toHaveLength(2);
    await elapse(1000);
    expect(searchConversation).toHaveBeenCalledTimes(1);
    await click(button("关闭会话搜索"));
    await openChatSearch();
    expect([chatBox().value, texts()]).toEqual(["", []]);
  });

  it("a search put aside covers nothing: older messages are asked for as without one", async () => {
    const listMessages = history();
    await inChat({ searchConversation: vi.fn(async () => page([hit(190, "最近的聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    const list = tallList(500);
    fireEvent.scroll(list);
    list.scrollTop = 0;
    fireEvent.scroll(list);
    await flush();
    expect(listMessages).toHaveBeenCalledWith(G1, { before: 171, limit: 50 });
  });

  it("the chat left on a phone, a search put aside is over", async () => {
    window.matchMedia = (query) => ({ matches: /max-width: (6|8|10)/.test(query), media: query, addEventListener() {}, removeEventListener() {} });
    try {
      await inChat({ searchConversation: vi.fn(async () => page([hit(190, "最近的聚餐")])) });
      typeInChat("聚餐");
      await elapse(300);
      await click(document.querySelector(".search-hits .row"));
      await click(button("返回列表"));
      await openGroup();
      await openChatSearch();
      expect(chatBox().value).toBe("");
    } finally {
      delete window.matchMedia;
    }
  });

  it.each([["the chat", false], ["its 群资料", true]])("a tapped notification of the chat searched in, %s on screen, shows its messages, not the old results", async (_what, profile) => {
    const shell = installShell({ hello: { ...HELLO, push: "denied" } });
    await startShell();
    try {
      await inChat({ searchConversation: vi.fn(async () => page([hit(5, "旧的计划")])) });
      typeInChat("计划");
      await elapse(300);
      expect(document.querySelector(".chat mark").textContent).toBe("计划");
      if (profile) await click(button("群资料"));
      act(() => shell.emit("open", { path: `/chat/${G1}` }));
      await flush();
      expect(document.querySelector(".chat mark")).toBeNull();
      expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
      expect(hasMessage("m200")).toBe(true);
    } finally {
      stopShell();
      delete window.webkit;
    }
  });

  describe("older messages that come while the results cover the list", () => {
    const row = (seq) => listEl().querySelector(`[data-msg="m${seq}"]`);
    const under = (seq) => row(seq).getBoundingClientRect().top;

    /** Scrolled to the top, whose older page is on its way; then a little down again, and a search. */
    async function covered() {
      const older = deferred();
      const listMessages = history();
      listMessages.mockImplementationOnce(() => older.promise);
      layOutList();
      await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])), listMessages });
      const scrollTo = (to) => {
        listEl().scrollTop = to;
        fireEvent.scroll(listEl());
      };
      scrollTo(0);
      scrollTo(220);
      const was = under(176);
      typeInChat("聚餐");
      await elapse(300);
      expect(listEl().style.display).toBe("none");
      const come = async () => {
        await act(async () => older.resolve(await history()(G1, { before: 171 })));
        expect(row(121)).not.toBeNull();
      };
      return { was, come };
    }

    it("the reader is where they left it once the search is closed", async () => {
      const { was, come } = await covered();
      await come();
      await click(button("关闭会话搜索"));
      expect(under(176)).toBe(was);
    });

    it("the same when only the words are taken out, and searched for once more", async () => {
      const { was, come } = await covered();
      typeInChat("");
      expect(under(176)).toBe(was);
      typeInChat("聚餐");
      await elapse(300);
      await come();
      typeInChat("");
      expect(under(176)).toBe(was);
    });
  });

  it("pages with nextBefore", async () => {
    const searchConversation = vi.fn(async (_id, { before }) => (before ? page([hit(20, "更早的聚餐")], null) : page(full("周末聚餐", 70), 51)));
    await inChat({ searchConversation });
    typeInChat("聚餐");
    await elapse(300);
    await click(button("继续向更早的记录搜索"));
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ q: "聚餐", before: 51 }));
    expect(document.querySelectorAll(".search-hits .row")).toHaveLength(21);
    expect(screen.getByText("21 条结果")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "继续向更早的记录搜索" })).toBeNull();
  });

  it("goes on by itself and says no number while it has none; opening a hit ends it", async () => {
    const answers = [deferred(), deferred(), deferred()];
    const signals = [];
    const searchConversation = vi.fn((_id, { signal }) => (signals.push(signal), answers[signals.length - 1].promise));
    await inChat({ searchConversation, listMessages: history() });
    typeInChat("聚餐");
    await elapse(300);
    await act(async () => answers[0].resolve(page([], 100, at(0))));
    expect([looking() !== null, screen.queryByText(/条结果/)]).toEqual([true, null]);
    await act(async () => answers[1].resolve(page([hit(50, "周末聚餐")], 50, at(0))));
    expect(screen.getByText("1+ 条结果")).toBeTruthy();
    expect(signals[2].aborted).toBe(false);
    await click(document.querySelector(".search-hits .row"));
    expect([signals.length, signals[2].aborted]).toEqual([3, true]);
  });

  it("ignores an older answer that arrives late", async () => {
    const first = deferred();
    const second = deferred();
    const searchConversation = vi.fn((_id, { q }) => (q === "旧" ? first.promise : second.promise));
    await inChat({ searchConversation });
    typeInChat("旧");
    await elapse(300);
    typeInChat("新");
    await elapse(300);
    await act(async () => second.resolve(page([hit(60, "新的结果")])));
    await act(async () => first.resolve(page([hit(61, "旧的结果")])));
    await flush();
    const text = document.querySelector(".search-hits").textContent;
    expect(text).toContain("新的结果");
    expect(text).not.toContain("旧的结果");
  });

  it("shows empty, loading, rate-limited and busy quietly", async () => {
    const searchConversation = vi.fn(() => new Promise(() => {}));
    await inChat({ searchConversation });
    typeInChat("等");
    expect(screen.getByText("正在搜索…")).toBeTruthy();
    searchConversation.mockImplementation(async () => page([]));
    typeInChat("没有");
    await elapse(300);
    expect(screen.getByText("没有找到相关消息，请换个关键词")).toBeTruthy();
    searchConversation.mockImplementation(async () => {
      throw apiError(429, "rate_limited");
    });
    typeInChat("忙");
    await elapse(300);
    expect(screen.getByText(/搜索太频繁了/)).toBeTruthy();
    searchConversation.mockImplementation(async () => {
      throw apiError(503, "busy");
    });
    await click(button("重试"));
    expect(screen.getByText(/服务现在有点忙/)).toBeTruthy();
    expect(toastText()).toBeNull();
  });

  it("a hostile text stays text", async () => {
    const evil = "<img src=x onerror=1> img";
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, evil)])) });
    typeInChat("img");
    await elapse(300);
    expect(document.querySelector(".search-hits img[src=\"x\"]")).toBeNull();
    expect(document.querySelector(".search-hits .row-preview").textContent).toBe(evil);
  });

  it("Escape and the close button end the search and bring the messages back, the focus on what opens the search again", async () => {
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])) });
    typeInChat("聚餐");
    await elapse(300);
    chatBox().focus();
    fireEvent.keyDown(chatBox(), { key: "Escape" });
    await flush();
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
    expect(document.activeElement).toBe(button("搜索本会话"));
    expect(listEl().style.display).toBe("");
    expect(hasMessage("m200")).toBe(true);
    await openChatSearch();
    typeInChat("聚餐");
    await elapse(300);
    button("关闭会话搜索").focus();
    await click(button("关闭会话搜索"));
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
    expect(document.activeElement).toBe(button("搜索本会话"));
  });

  it("a hit far from the loaded messages opens a window around it and ends the search", async () => {
    const listMessages = history();
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(listMessages).toHaveBeenCalledWith(G1, { before: 75, limit: 50 });
    expect(screen.queryByLabelText("在本会话中搜索")).toBeNull();
    expect(hasMessage("m50")).toBe(true);
    expect(hasMessage("m26") && hasMessage("m74")).toBe(true);
    expect(hasMessage("m200")).toBe(false);
    expect(bar()).toBeTruthy();
    expect(document.querySelector(".msg.flash").textContent).toContain("m50");
    await elapse(2100);
    expect(document.querySelector(".msg.flash")).toBeNull();
  });

  it("a hit among the held messages needs no request and no window", async () => {
    const listMessages = history();
    await inChat({ searchConversation: vi.fn(async () => page([hit(190, "最近的聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(listMessages).not.toHaveBeenCalled();
    expect(bar()).toBeNull();
    expect(document.querySelector(".msg.flash").textContent).toContain("m190");
  });

  it("a hit that is no longer visible falls back to the conversation as it was, with a toast", async () => {
    const listMessages = vi.fn(async () => {
      throw apiError(404, "not_found");
    });
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(toastText()).toBe("这条消息已经看不到了");
    expect(bar()).toBeNull();
    expect(hasMessage("m200")).toBe(true);
    expect(document.querySelector(".msg.flash")).toBeNull();
  });

  it("a page that lacks the hit is the same fallback", async () => {
    const listMessages = vi.fn(async () => page([wire(G1, 70, ANN), wire(G1, 71, ANN)]));
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(toastText()).toBe("这条消息已经看不到了");
    expect(bar()).toBeNull();
  });

  it("another failure of the jump says so without blaming the message", async () => {
    const listMessages = vi.fn(async () => {
      throw apiError(0, "network_error");
    });
    await inChat({ searchConversation: vi.fn(async () => page([hit(50, "周末聚餐")])), listMessages });
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(toastText()).toBe("没能打开这条消息，请稍后再试");
  });
});

describe("a detached window", () => {
  /**
   * Opens the group and jumps to message 50 (the window holds 25..74). `late`: scrolled to the top first, whose older page is this promise.
   * `first`: done before the jump. `sync`, `listMessages`: other than the usual ones. `hit`: the message jumped to, for another than 50.
   */
  async function detached(options = {}) {
    const listMessages = options.listMessages ?? history();
    const app = await openApp({ sync: options.sync ?? baseSync(options.conv), api: { listMessages, searchConversation: vi.fn(async () => page([hit(options.hit ?? 50, "周末聚餐")])), searchAll: vi.fn(async () => page([hit(120, "另一处聚餐")])) } });
    await openGroup();
    if (options.late) {
      listMessages.mockImplementationOnce(() => options.late.promise);
      fireEvent.scroll(tallList(0));
    }
    await options.first?.(app);
    await openChatSearch();
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    return { ...app, listMessages };
  }

  it("loads newer messages from the window, then reaches the newest ones and joins them", async () => {
    const { listMessages } = await detached();
    expect(hasMessage("m74")).toBe(true);
    expect(hasMessage("m75")).toBe(false);
    await click(button("查看更新的消息"));
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 125, limit: 50 });
    expect(hasMessage("m75") && hasMessage("m124")).toBe(true);
    expect(hasMessage("m200")).toBe(false);
    expect(bar()).toBeTruthy();
    await click(button("查看更新的消息"));
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 175, limit: 50 });
    // The window reached the held messages: one list again, nothing missing, no bar.
    expect(bar()).toBeNull();
    expect(hasMessage("m50") && hasMessage("m124") && hasMessage("m171") && hasMessage("m200")).toBe(true);
  });

  it("scrolling to the end loads newer messages", async () => {
    const { listMessages } = await detached();
    const list = tallList(2400);
    fireEvent.scroll(list);
    await flush();
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 125, limit: 50 });
    expect(hasMessage("m124")).toBe(true);
  });

  it("does not follow the list to its end when messages are added at the bottom", async () => {
    await detached();
    const list = tallList(1000);
    await click(button("查看更新的消息"));
    expect(list.scrollTop).toBe(1000);
  });

  it("keeps the place when the window joins the newest messages while reading forward, though its notice goes and the list grows", async () => {
    const watching = new Map();
    vi.stubGlobal("ResizeObserver", class {
      constructor(tell) {
        this.tell = tell;
      }
      observe(node) {
        watching.set(node, this.tell);
      }
      disconnect() {}
    });
    const { listMessages } = await detached();
    const list = tallList(2400);
    fireEvent.scroll(list);
    await flush();
    fireEvent.scroll(list);
    await flush();
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 175, limit: 50 });
    expect(bar()).toBeNull();
    tallList(2400, { scrollHeight: 6000, clientHeight: 640 });
    act(() => watching.get(list)());
    expect(list.scrollTop).toBe(2400);
  });

  it("scrolling to the top loads older messages into the window, not into the newest ones", async () => {
    const { listMessages } = await detached();
    const list = tallList(0);
    fireEvent.scroll(list);
    await flush();
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 25, limit: 50 });
    expect(hasMessage("m1") && hasMessage("m24") && hasMessage("m50")).toBe(true);
    expect(hasMessage("m200")).toBe(false);
    expect(bar()).toBeTruthy();
  });

  it("回到最新消息 shows the newest messages again", async () => {
    await detached();
    await click(button("回到最新消息"));
    expect(bar()).toBeNull();
    expect(hasMessage("m200")).toBe(true);
    expect(hasMessage("m50")).toBe(false);
  });

  it("a message pushed meanwhile is not shown in the window, is not lost and is not misplaced", async () => {
    const { transport } = await detached();
    await push(transport, { type: "message", message: wire(G1, 201, ANN, "新来的") });
    expect(hasMessage("新来的")).toBe(false);
    expect(screen.getByText(/有 1 条新消息/)).toBeTruthy();
    expect(hasMessage("m50")).toBe(true);
    await click(button("回到最新消息"));
    const texts = messageTexts();
    expect(texts[texts.length - 1]).toContain("新来的");
    expect(texts[texts.length - 2]).toContain("m200");
  });

  it("a message pushed meanwhile stays after the window joins the newest ones", async () => {
    const { transport } = await detached();
    await push(transport, { type: "message", message: wire(G1, 201, ANN, "新来的") });
    await click(button("查看更新的消息"));
    await click(button("查看更新的消息"));
    expect(bar()).toBeNull();
    const texts = messageTexts();
    expect(texts[texts.length - 1]).toContain("新来的");
    expect(texts.findIndex((t) => t.includes("m199"))).toBeLessThan(texts.findIndex((t) => t.includes("m200")));
  });

  it("does not mark anything read while it is shown, and does once the newest messages are back", async () => {
    const { api } = await detached({ conv: { readSeq: 197, unread: 3 } });
    await elapse(READ_DELAY_MS * 3);
    expect(api.markRead).not.toHaveBeenCalled();
    await click(button("回到最新消息"));
    await elapse(READ_DELAY_MS + 50);
    expect(api.markRead).toHaveBeenCalledWith(G1, 200);
  });

  it("sending leaves the window: the message goes to the end of the conversation", async () => {
    const { api } = await detached();
    const box = screen.getByLabelText("消息内容");
    fireEvent.change(box, { target: { value: "我来说一句" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(bar()).toBeNull();
    expect(hasMessage("m200")).toBe(true);
    expect(hasMessage("我来说一句")).toBe(true);
  });

  describe("a message of mine, in a list with a layout", () => {
    beforeEach(() => layOutList());
    const say = async (text) => {
      const box = screen.getByLabelText("消息内容");
      fireEvent.change(box, { target: { value: text } });
      fireEvent.keyDown(box, { key: "Enter" });
      await flush();
    };
    const place = (text) => screen.getByText(text, { selector: "ol.messages .bubble" }).closest("li").getBoundingClientRect();
    const inSight = (text) => place(text).top >= 0 && place(text).bottom <= BOX;
    const scrollTo = (to) => {
      listEl().scrollTop = to;
      fireEvent.scroll(listEl());
    };

    it("sent from an old place it is in sight, and the list follows what comes after it", async () => {
      const { transport } = await detached();
      expect(inSight("m50")).toBe(true);
      scrollTo(400);
      await say("我来说一句");
      expect(inSight("我来说一句")).toBe(true);
      await push(transport, { type: "message", message: wire(G1, 201, ANN, "后来的一句") });
      expect(inSight("后来的一句")).toBe(true);
    });

    it("one that failed long ago is no new one when the window joins the newest messages: the reader stays where they are", async () => {
      const { listMessages } = await detached({
        first: async ({ api }) => {
          api.sendMessage.mockRejectedValueOnce(apiError(502, "unknown"));
          await say("没发出去的一句");
          expect(screen.getByText(/没发出去/, { selector: ".msg-foot *" })).toBeTruthy();
        },
      });
      for (const before of [125, 175]) {
        scrollTo(listEl().scrollHeight);
        await flush();
        expect(listMessages).toHaveBeenLastCalledWith(G1, { before, limit: 50 });
      }
      expect([bar(), hasMessage("没发出去的一句")]).toEqual([null, true]);
      expect([inSight("m124"), inSight("没发出去的一句")]).toEqual([true, false]);
    });
  });

  it.each([
    ["comes once the reader is back", false],
    ["came while they were there", true],
  ])("a chat's first page that did not come is asked for again by itself, though a page of another place %s", async (_, there) => {
    layOutList();
    const listMessages = history();
    listMessages.mockImplementationOnce(async () => {
      throw apiError(503, "busy");
    });
    // (Only the newest line came with the list.)
    await detached({ listMessages, sync: () => ({ ...syncOf([group(G1, { lastSeq: 200, readSeq: 200 })], range(G1, 200, 200, SENDERS)), short: [G1] }) });
    expect(listMessages.mock.calls.map(([, o]) => o.before)).toEqual([200, 75]);
    const left = deferred();
    const come = () => act(async () => left.resolve(await history()(G1, { before: 25 })));
    listMessages.mockImplementationOnce(() => left.promise);
    listEl().scrollTop = 0;
    fireEvent.scroll(listEl());
    await flush();
    if (there) await come();
    expect(hasMessage("m1")).toBe(there);
    await click(button("回到最新消息"));
    if (!there) await come();
    expect(listMessages.mock.calls.map(([, o]) => o.before)).toEqual([200, 75, 25]);
    await elapse(1000);
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 200, limit: 50 });
    expect(hasMessage("m199")).toBe(true);
  });

  it("is dropped when another conversation is opened; the first one then opens at its newest messages", async () => {
    await detached();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    expect(bar()).toBeNull();
    expect(hasMessage("m200")).toBe(true);
  });

  it("jumping to a hit the window already shows moves no messages", async () => {
    const { listMessages } = await detached();
    const calls = listMessages.mock.calls.length;
    await openChatSearch();
    typeInChat("聚餐");
    await elapse(300);
    await click(document.querySelector(".search-hits .row"));
    expect(listMessages.mock.calls.length).toBe(calls);
    expect(bar()).toBeTruthy();
  });

  it("a second jump (from the list's search) replaces the window", async () => {
    const { listMessages } = await detached();
    typeInList("另一处");
    await elapse(300);
    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 145, limit: 50 });
    expect(hasMessage("m120")).toBe(true);
    expect(hasMessage("m50")).toBe(false);
    expect(bar()).toBeTruthy();
  });

  it("newer messages that came for a window replaced meanwhile are no failure: the next window's are asked for at once", async () => {
    const { listMessages } = await detached();
    const late = deferred();
    listMessages.mockImplementationOnce(() => late.promise);
    fireEvent.scroll(tallList(2400));
    await flush();
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 125, limit: 50 });
    // Before that page is here the reader goes to another line, m120.
    typeInList("另一处");
    await elapse(300);
    await click(document.querySelector(".list-col .row-preview mark").closest("button"));
    late.resolve({ messages: range(G1, 75, 124, SENDERS), nextBefore: 75, principals: {} });
    await flush();
    expect(hasMessage("m120") && !hasMessage("m75")).toBe(true);
    expect(toastText()).toBeNull();
    fireEvent.scroll(tallList(2400));
    await flush();
    expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 195, limit: 50 });
    expect(hasMessage("m194")).toBe(true);
  });

  describe("a page still on its way for the place a jump left", () => {
    /** The reader stands around m50, the page after it (or above the newest ones, `above`) held back, and goes on to m120. */
    async function goneOn({ above = false } = {}) {
      const late = deferred();
      const app = await detached({ late: above ? late : null });
      if (!above) {
        app.listMessages.mockImplementationOnce(() => late.promise);
        fireEvent.scroll(tallList(2400));
        await flush();
        typeInList("另一处");
        await elapse(300);
        await click(document.querySelector(".list-col .row-preview mark").closest("button"));
      }
      return { ...app, late };
    }
    const lose = (late) => act(async () => late.reject(apiError(0, "network_error")));

    it("查看更新的消息 goes on in the new place at once", async () => {
      const { listMessages, late } = await goneOn();
      await click(button("查看更新的消息"));
      expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 195, limit: 50 });
      expect(hasMessage("m194")).toBe(true);
      await lose(late);
      expect(toastText()).toBeNull();
    });

    it("that it does not come is nobody's failure: nothing is said, and a scroll in the new place asks at once", async () => {
      const { listMessages, late } = await goneOn();
      await lose(late);
      expect(toastText()).toBeNull();
      fireEvent.scroll(tallList(2400));
      await flush();
      expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 195, limit: 50 });
    });

    it("a line found right above the newest ones, whose older messages are still on their way: reading on up from it waits for nothing", async () => {
      const late = deferred();
      const { listMessages } = await detached({ late, hit: 150 });
      expect(listMessages.mock.calls.map(([, o]) => o.before)).toEqual([171, 175]);
      expect([bar(), hasMessage("m125"), hasMessage("m200")]).toEqual([null, true, true]);
      fireEvent.scroll(tallList(0));
      await flush();
      expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 125, limit: 50 });
      expect(hasMessage("m75")).toBe(true);
    });

    it("the window joined the newest messages while its older ones were on their way: they are there when they come", async () => {
      const late = deferred();
      const { listMessages } = await detached({ hit: 130 });
      listMessages.mockImplementationOnce(() => late.promise);
      fireEvent.scroll(tallList(0));
      await flush();
      await click(button("查看更新的消息"));
      expect([bar(), hasMessage("m104")]).toEqual([null, false]);
      await act(async () => late.resolve(await history()(G1, { before: 105 })));
      expect(hasMessage("m55")).toBe(true);
      expect(toastText()).toBeNull();
    });

    it("the same above: the new place's older messages do not wait for those of the newest ones", async () => {
      const { listMessages, late } = await goneOn({ above: true });
      expect(listMessages.mock.calls.map(([, o]) => o.before)).toEqual([171, 75]);
      fireEvent.scroll(tallList(0));
      await flush();
      expect(listMessages).toHaveBeenLastCalledWith(G1, { before: 25, limit: 50 });
      expect(hasMessage("m1")).toBe(true);
      await lose(late);
      expect(toastText()).toBeNull();
    });
  });

  it("newer messages that did not come: said once, and asked for again by a scroll after a pause, by the button at once", async () => {
    const { listMessages } = await detached();
    const calls = listMessages.mock.calls.length;
    listMessages.mockImplementationOnce(async () => {
      throw apiError(0, "network_error");
    });
    const list = tallList(2400);
    fireEvent.scroll(list);
    await flush();
    expect(toastText()).toBe("更新的消息加载失败，请稍后再试");
    fireEvent.scroll(list);
    await flush();
    expect(listMessages).toHaveBeenCalledTimes(calls + 1);
    await click(button("查看更新的消息"));
    expect(listMessages).toHaveBeenCalledTimes(calls + 2);
    expect(hasMessage("m124")).toBe(true);
  });

  it("mentions nothing about the window in the conversation list: its preview is still the newest message", async () => {
    await detached();
    const row = screen.getByText("周末小组", { selector: ".list-col .row-name" }).closest("button");
    expect(within(row).getByText(/m200/)).toBeTruthy();
  });
});
