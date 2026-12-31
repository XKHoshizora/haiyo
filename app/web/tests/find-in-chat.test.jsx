// @vitest-environment jsdom
// Finding pictures, files, links and a person's words in the open chat: the presses under the search's box and what each of them brings.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, direct, group, principal, range, syncOf, wire } from "./fixtures.js";
import { button, click, dialog, elapse, flush, installBrowser, openApp, push } from "./harness.jsx";
import { album, storedPdf, storedPng } from "./albums.js";
import { openPath } from "../src/shell/bridge.js";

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
const baseSync = (extra = {}) => () =>
  syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 200, readSeq: 200, ...extra })], [...range(D1, 1, 3), ...range(G1, 171, 200, SENDERS)]);
const history = () =>
  vi.fn(async (_id, { before, limit = 50 } = {}) => {
    const messages = range(G1, 1, 200, SENDERS).filter((m) => (before ? m.seq < before : true)).slice(-limit);
    return { messages, nextBefore: messages[0]?.seq > 1 ? messages[0].seq : null, principals: {} };
  });
const page = (messages, more = {}) => ({ messages, nextBefore: null, lookedTo: null, principals: {}, ...more });
/** What a search is asked with (and the signal that ends it). */
const asked = (o) => ({ limit: 20, before: null, signal: expect.any(AbortSignal), ...o });
const day = (month, date, hour = 9) => new Date(2026, month - 1, date, hour).toISOString();
const picture = (seq, n, createdAt, from = ANN) => wire(G1, seq, from, "", { kind: "file", attachment: storedPng(n), createdAt });
const file = (seq, n, createdAt, from = ANN) => wire(G1, seq, from, "", { kind: "file", attachment: storedPdf(n), createdAt });

const openRow = (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));
const openSearch = () => click(button("搜索本会话"));
const presses = () => screen.getByRole("group", { name: "筛选" });
const press = (name) => click(within(presses()).getByRole("button", { name }));
const box = () => screen.getByLabelText("在本会话中搜索");
const type = (value) => fireEvent.change(box(), { target: { value } });
const results = () => document.querySelector(".search-hits");
const tiles = () => [...document.querySelectorAll(".find-tile")];
const rows = () => [...results().querySelectorAll(".row-preview")].map((x) => x.textContent);
const chatShown = () => document.querySelector("ol.messages").style.display !== "none";
const viewer = () => document.querySelector(".viewer");

/** The group's search, with `answer` for every request. */
async function openFind(answer, { sync = baseSync(), api = {} } = {}) {
  const searchConversation = vi.fn(typeof answer === "function" ? answer : async () => answer);
  const app = await openApp({ sync, api: { listMessages: history(), searchConversation, ...api } });
  await openRow("周末小组");
  await openSearch();
  return { ...app, searchConversation };
}
const lastAsked = (search) => search.mock.calls.at(-1)[1];

/** An IntersectionObserver a test moves: `inSight()` says of whatever is watched now that it is on screen. */
function watchSight() {
  const watching = new Set();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback) {
      this.callback = callback;
    }
    observe(target) {
      this.target = target;
      if (target.closest?.(".search-hits")) watching.add(this);
    }
    unobserve() {}
    disconnect() {
      watching.delete(this);
    }
    takeRecords() {
      return [];
    }
  });
  return {
    count: () => watching.size,
    inSight: async () => {
      act(() => [...watching].forEach((w) => w.callback([{ isIntersecting: true, target: w.target }], w)));
      await flush();
    },
  };
}

describe("the presses under the box", () => {
  const labels = () => [...presses().querySelectorAll("button")].map((b) => b.textContent);

  it("a group has five; nothing pressed and nothing typed, the chat stays and nothing is asked", async () => {
    const { searchConversation } = await openFind(page([]));
    expect(labels()).toEqual(["成员", "日期", "图片", "文件", "链接"]);
    expect([chatShown(), results(), searchConversation.mock.calls.length]).toEqual([true, null, 0]);
  });

  it("a chat between two, an Agent's own and a group I only watch have no 成员", async () => {
    await openApp({
      sync: () =>
        syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), agentConv(A1, AG1, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 1, readSeq: 1, myRole: "observer" })], [...range(D1, 1, 3), wire(A1, 1, AG1), wire(G1, 1, ANN)], [...PRINCIPALS, agentPrincipal()]),
      handlers: { agents: () => ({ agents: [agentOf(AG1)] }), agent: () => agentOf(AG1), run: () => ({ run: null }) },
    });
    for (const name of ["小安", "小助手", "周末小组"]) {
      await openRow(name);
      await openSearch();
      expect(labels(), name).toEqual(["日期", "图片", "文件", "链接"]);
    }
  });

  it("one of the three at a time, asked at once; pressed again it is off, and the chat is back", async () => {
    const { searchConversation } = await openFind(page([]));
    await press("图片");
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ kind: "picture" }));
    await press("文件");
    expect(lastAsked(searchConversation).kind).toBe("file");
    expect(["图片", "文件", "链接"].map((name) => within(presses()).getByRole("button", { name }).getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
    await press("文件");
    expect([searchConversation.mock.calls.length, results(), chatShown()]).toEqual([2, null, true]);
  });

  it("words, a member and one of the three go together: typing waits, a press does not", async () => {
    const { searchConversation } = await openFind(page([]));
    await press("文件");
    await press("成员");
    await click(within(dialog()).getByText("阿波"));
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ kind: "file", from: BO }));
    type("报价");
    await elapse(299);
    expect(searchConversation).toHaveBeenCalledTimes(2);
    await elapse(1);
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ q: "报价", kind: "file", from: BO }));
    await press("文件");
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ q: "报价", from: BO }));
  });

  it("each of the three says when there is none of it, and no number", async () => {
    await openFind(page([]));
    for (const what of ["图片", "文件", "链接"]) {
      await press(what);
      expect(results().textContent).toBe(`没有找到${what}`);
      expect(screen.queryByText(/条结果/)).toBeNull();
    }
  });

  it("a press takes the focus out of the box: a phone's keyboard goes with it", async () => {
    await openFind(page([]));
    box().focus();
    await press("图片");
    expect(document.activeElement).toBe(within(presses()).getByRole("button", { name: "图片" }));
  });

  it("the search key of a phone's keyboard, or a finger on the results, puts that keyboard away; Enter on a computer leaves the box", async () => {
    await openFind(page([wire(G1, 190, ANN, "周六见")]));
    type("周六");
    await elapse(300);
    box().focus();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(document.activeElement).toBe(box());
    fireEvent.touchMove(results());
    expect(document.activeElement).toBe(document.body);
    cleanup();
    vi.stubGlobal("matchMedia", (query) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }));
    await openFind(page([]));
    box().focus();
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    expect(document.activeElement).toBe(box());
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(document.activeElement).toBe(document.body);
  });

  it("over the results nothing says that older messages are shown: that is said of the chat, once it is back", async () => {
    await openFind(page([wire(G1, 40, ANN, "去 https://example.org")], { links: { 40: "https://example.org" } }));
    const older = () => screen.queryByText("正在查看较早的消息") !== null;
    await press("链接");
    await click(results().querySelector("button"));
    await flush();
    expect([chatShown(), older()]).toEqual([true, true]);
    await openSearch();
    expect([chatShown(), older()]).toEqual([false, false]);
    await click(button("关闭会话搜索"));
    expect([chatShown(), older()]).toEqual([true, true]);
  });

  it("closed, the search forgets what was pressed", async () => {
    const { searchConversation } = await openFind(page([]));
    await press("图片");
    await click(button("关闭会话搜索"));
    expect(screen.queryByRole("group", { name: "筛选" })).toBeNull();
    await openSearch();
    expect([within(presses()).getByRole("button", { name: "图片" }).getAttribute("aria-pressed"), results(), searchConversation.mock.calls.length]).toEqual(["false", null, 1]);
  });

  it("Escape on a press or in the results closes the search", async () => {
    await openFind(page([picture(190, 1, day(11, 3))]));
    await press("图片");
    fireEvent.keyDown(tiles()[0], { key: "Escape" });
    await flush();
    expect([results(), screen.queryByLabelText("在本会话中搜索")]).toEqual([null, null]);
    expect(document.activeElement).toBe(button("搜索本会话"));
  });
});

describe("图片", () => {
  const found = () => page([picture(190, 1, day(11, 15)), album(G1, 120, BO, [storedPng(2), storedPdf(3), storedPng(4)], "", { createdAt: day(11, 2) }), picture(40, 5, day(10, 8))]);
  const small = (n) => `/api/pictures/${storedPng(n).id}/small`;

  it("a grid by month, newest first, of small pictures that load as they come into sight, each named by who and when", async () => {
    await openFind(found());
    await press("图片");
    expect([...results().querySelectorAll("section")].map((s) => [s.querySelector("h3").textContent, [...s.querySelectorAll("img")].map((i) => i.getAttribute("src"))])).toEqual([
      ["本月", [small(1), small(4), small(2)]],
      ["2026年10月", [small(5)]],
    ]);
    expect(tiles().every((t) => t.querySelector("img").getAttribute("loading") === "lazy")).toBe(true);
    expect(tiles().map((t) => t.getAttribute("aria-label"))).toEqual(["小安，昨天 09:00", "阿波，11月2日 09:00", "阿波，11月2日 09:00", "小安，10月8日 09:00"]);
  });

  it("a press opens it in the viewer, the others a step away in the order of the chat; 在聊天中查看 goes to its message and puts the search aside", async () => {
    const { searchConversation, api } = await openFind(found());
    await press("图片");
    results().scrollTop = 40;
    fireEvent.scroll(results());
    await click(tiles()[2]);
    const shown = () => viewer().querySelector(".viewer-img").getAttribute("src");
    expect(shown()).toContain(storedPng(2).id);
    expect(viewer().querySelector(".viewer-count").textContent).toMatch(/2.*4/);
    fireEvent.keyDown(viewer(), { key: "ArrowLeft" });
    await flush();
    expect(shown()).toContain(storedPng(5).id);
    await click(within(viewer()).getByRole("button", { name: "在聊天中查看" }));
    expect([viewer(), results(), screen.queryByLabelText("在本会话中搜索")]).toEqual([null, null, null]);
    expect(api.listMessages).toHaveBeenCalled();
    expect(screen.getByText("正在查看较早的消息")).toBeTruthy();

    await openSearch();
    expect([tiles().length, results().scrollTop, searchConversation.mock.calls.length]).toEqual([4, 40, 1]);
    expect(document.activeElement).not.toBe(box());
  });

  it("one that cannot be made small is a tile with an icon, and opens the same", async () => {
    await openFind(found());
    await press("图片");
    fireEvent.error(tiles()[0].querySelector("img"));
    expect([tiles()[0].querySelector("img"), tiles()[0].querySelector("svg") !== null]).toEqual([null, true]);
    await click(tiles()[0]);
    expect(viewer().querySelector(".viewer-img").getAttribute("src")).toContain(storedPng(1).id);
  });

  it("one that did not come is asked for again when the connection is back, once each time; one that is gone is not", async () => {
    const asks = vi.fn(async (_path, { method } = {}) => ({ ok: true, status: 200, method }));
    vi.stubGlobal("fetch", asks);
    const { transport, timers } = await openFind(found());
    await press("图片");
    const icon = (n) => tiles()[n].querySelector("img") === null;
    const fails = async (n) => {
      fireEvent.error(tiles()[n].querySelector("img"));
      await flush();
    };
    const reconnect = async () => {
      await act(async () => transport.socket.drop(1006));
      await act(async () => timers.advance(60_000));
      await flush();
    };
    await fails(0);
    // (Whether it is there at all is asked of the picture itself: the small one answers no HEAD.)
    expect(asks.mock.calls.map(([path, { method }]) => [path, method])).toEqual([[`/api/attachments/${storedPng(1).id}`, "HEAD"]]);
    asks.mockResolvedValue({ ok: false, status: 404 });
    await fails(1);
    expect([icon(0), icon(1), icon(2)]).toEqual([true, true, false]);
    await reconnect();
    expect([icon(0), icon(1), tiles()[0].querySelector("img")?.getAttribute("src")]).toEqual([false, true, small(1)]);
    asks.mockResolvedValue({ ok: true, status: 200 });
    await fails(0);
    await elapse(60_000);
    expect([icon(0), asks.mock.calls.length]).toEqual([true, 3]);
  });

  it("recalled while it is open, the viewer closes and the tile goes; one before it going leaves the viewer on its picture", async () => {
    const { transport } = await openFind(found());
    await press("图片");
    await click(tiles()[0]);
    await push(transport, { type: "removed", conversationId: G1, seq: 40, recalled: true });
    expect(viewer().querySelector(".viewer-img").getAttribute("src")).toContain(storedPng(1).id);
    await push(transport, { type: "removed", conversationId: G1, seq: 190, recalled: true });
    await flush();
    expect([viewer(), tiles().length]).toEqual([null, 2]);
  });

  it("a picture an operator took out of its message, and a message taken out, are gone from the grid at once", async () => {
    const { transport } = await openFind(found());
    await press("图片");
    await push(transport, { type: "removed", conversationId: G1, seq: 120, files: [storedPng(4).id] });
    expect(tiles().map((t) => t.querySelector("img").getAttribute("src"))).toEqual([small(1), small(2), small(5)]);
    for (const seq of [190, 120, 40]) await push(transport, { type: "removed", conversationId: G1, seq });
    await flush();
    expect(results().textContent).toBe("没有找到图片");
  });

  it("an Agent's drawn picture counts, beside the words it came with", async () => {
    await openFind(page([wire(G1, 190, ANN, "画好了", { attachment: storedPng(7), createdAt: day(11, 3) })]));
    await press("图片");
    expect(tiles()[0].querySelector("img").getAttribute("src")).toBe(small(7));
  });
});

describe("文件", () => {
  it("the cards the chat draws, each under who and when, with the way to its message", async () => {
    const { api } = await openFind(page([file(190, 1, day(11, 15)), album(G1, 120, BO, [storedPng(2), storedPdf(3), storedPdf(4)], "", { createdAt: day(11, 2) })]));
    await press("文件");
    const lines = [...results().querySelectorAll(".record-line")];
    expect(lines.map((l) => [l.querySelector("strong").textContent, [...l.querySelectorAll(".file-card")].length])).toEqual([["小安", 1], ["阿波", 2]]);
    expect(lines[0].textContent).toContain("文1.pdf");
    expect(lines[1].textContent).not.toContain("图2.png");
    await click(within(lines[1]).getByRole("button", { name: "在聊天中查看" }));
    expect([results(), api.listMessages.mock.calls.length > 0]).toEqual([null, true]);
  });

  it("one taken out leaves the list", async () => {
    const { transport } = await openFind(page([file(190, 1, day(11, 15)), file(189, 3, day(11, 2))]));
    await press("文件");
    await push(transport, { type: "removed", conversationId: G1, seq: 190, files: [storedPdf(1).id] });
    expect(results().querySelectorAll(".record-line")).toHaveLength(1);
    expect(results().textContent).not.toContain("文1.pdf");
  });
});

describe("链接", () => {
  it("a row a message with the address written in it; a press goes there", async () => {
    await openFind(page([wire(G1, 190, ANN, "看看这个 https://example.com/a 不错"), wire(G1, 60, BO, "www.example.org/b")], { links: { 190: "https://example.com/a", 60: "www.example.org/b" } }));
    await press("链接");
    expect(rows()).toEqual(["https://example.com/a", "www.example.org/b"]);
    expect([...results().querySelectorAll(".row-name")].map((x) => x.textContent)).toEqual(["小安", "阿波"]);
    await click(results().querySelectorAll(".row")[1]);
    expect([results(), screen.getByText("正在查看较早的消息") !== null]).toEqual([null, true]);
  });

  it("the addresses of the next ones are kept with the first ones'", async () => {
    const watch = watchSight();
    await openFind(async (_id, { before }) => (before ? page([wire(G1, 60, BO, "二")], { links: { 60: "https://b.example" } }) : page([wire(G1, 190, ANN, "一")], { links: { 190: "https://a.example" }, nextBefore: 100, lookedTo: day(11, 2) })));
    await press("链接");
    await watch.inSight();
    expect(rows()).toEqual(["https://a.example", "https://b.example"]);
  });
});

describe("成员", () => {
  it("the people of the group, me too; the one picked stands on the press by name and brings everything they said in today's rows", async () => {
    const { searchConversation } = await openFind(page([wire(G1, 190, ANN, "早上好"), wire(G1, 60, ANN, "到了")]));
    await press("成员");
    expect(dialog().getAttribute("aria-label") ?? within(dialog()).getByRole("heading").textContent).toContain("成员");
    expect([...dialog().querySelectorAll(".member-open strong")].map((x) => x.textContent)).toEqual(["你", "阿波", "小安"]);
    expect(within(dialog()).queryByLabelText("搜索成员")).toBeNull();
    await click(within(dialog()).getByText("小安"));
    expect(dialog()).toBeNull();
    expect(searchConversation).toHaveBeenLastCalledWith(G1, asked({ from: ANN }));
    expect(rows()).toEqual(["早上好", "到了"]);
    expect(screen.getByText("2 条结果")).toBeTruthy();
    const picked = within(presses()).getByRole("button", { name: "成员：小安" });
    expect([picked.textContent, picked.getAttribute("aria-pressed")]).toEqual(["小安", "true"]);
    await click(picked);
    expect([results(), within(presses()).getByRole("button", { name: "成员" }).textContent]).toEqual([null, "成员"]);
  });

  it("my own words are asked for by my id", async () => {
    const { searchConversation } = await openFind(page([]));
    await press("成员");
    await click(within(dialog()).getByText("你"));
    expect(lastAsked(searchConversation).from).toBe(ME_ID);
    expect(results().textContent).toBe("没有找到消息");
    type("周六");
    await elapse(300);
    expect(results().textContent).toBe("没有找到相关消息，请换个关键词");
  });

  it("many members can be looked for by name or account", async () => {
    const more = Array.from({ length: 12 }, (_, i) => principal(`00000000-0000-4000-8000-00000000f${100 + i}`, `user${i}`, `朋友${i}`));
    const members = [ME_ID, ANN, ...more.map((p) => p.id)].map((id) => ({ id, role: "speaker", isCreator: id === ME_ID }));
    const conv = group(G1, { lastSeq: 1, readSeq: 1, members });
    await openFind(page([]), { sync: () => syncOf([conv], [wire(G1, 1, ANN)], [...PRINCIPALS, ...more]) });
    await press("成员");
    const names = () => [...dialog().querySelectorAll(".member-open strong")].map((x) => x.textContent);
    expect(names()).toHaveLength(14);
    const find = (value) => fireEvent.change(within(dialog()).getByLabelText("搜索成员"), { target: { value } });
    find("user11");
    expect(names()).toEqual(["朋友11"]);
    find("没有这个人");
    expect([names(), within(dialog()).getByRole("status").textContent]).toEqual([[], "没有匹配的成员"]);
  });
});

describe("the end of the list in sight", () => {
  const first = () => page([picture(190, 1, day(11, 15))], { nextBefore: 100, lookedTo: day(11, 2) });

  it("brings the next ones by itself, once an answer", async () => {
    const watch = watchSight();
    const next = deferred();
    const { searchConversation } = await openFind(async (_id, { before }) => (before ? next.promise : first()));
    await press("图片");
    // (Fewer than a screenful: the search goes on by itself until it has some, as it does for words.)
    expect(lastAsked(searchConversation).before).toBe(100);
    next.resolve(page([picture(60, 2, day(10, 8))]));
    await flush();
    expect([tiles().length, searchConversation.mock.calls.length, watch.count()]).toEqual([2, 2, 0]);
  });

  it("a page is full: nothing more is asked until its end comes into sight", async () => {
    const watch = watchSight();
    const many = (from) => Array.from({ length: 20 }, (_, i) => picture(from - i, 200 + from - i, day(11, 10)));
    const { searchConversation } = await openFind(async (_id, { before }) => (before ? page(many(150)) : page(many(200), { nextBefore: 181, lookedTo: day(11, 2) })));
    await press("图片");
    expect([searchConversation.mock.calls.length, tiles().length, screen.queryByText("继续向更早的记录搜索")]).toEqual([1, 20, null]);
    await watch.inSight();
    expect([searchConversation.mock.calls.length, tiles().length, watch.count()]).toEqual([2, 40, 0]);
    expect(lastAsked(searchConversation).before).toBe(181);
  });

  it("after an error only 重试 asks", async () => {
    const watch = watchSight();
    let broken = true;
    const many = Array.from({ length: 20 }, (_, i) => picture(200 - i, 200 - i, day(11, 10)));
    const { searchConversation } = await openFind(async (_id, { before }) => {
      if (!before) return page(many, { nextBefore: 181, lookedTo: day(11, 2) });
      if (broken) throw apiError(500, "internal");
      return page([picture(60, 2, day(10, 8))]);
    });
    await press("图片");
    await watch.inSight();
    expect([searchConversation.mock.calls.length, tiles().length, watch.count()]).toEqual([2, 20, 0]);
    await watch.inSight();
    await elapse(60_000);
    expect(searchConversation).toHaveBeenCalledTimes(2);
    broken = false;
    await click(within(results()).getByRole("button", { name: "重试" }));
    expect(tiles()).toHaveLength(21);
  });
});

describe("the viewer near the oldest picture found so far", () => {
  const many = (from, n = 20) => Array.from({ length: n }, (_, i) => picture(from - i, from - i, day(11, 10)));
  const shown = () => viewer().querySelector(".viewer-img").getAttribute("src");
  const count = () => viewer().querySelector(".viewer-count")?.textContent ?? null;
  const older = () => within(viewer()).queryByRole("button", { name: "上一张" });

  it("brings older ones, once an answer, and stays on its picture; a total is said once there are no more", async () => {
    watchSight();
    const next = deferred();
    const { searchConversation } = await openFind(async (_id, { before }) => (before ? next.promise : page(many(200), { nextBefore: 181, lookedTo: day(11, 2) })));
    await press("图片");
    await click(tiles()[0]);
    expect([searchConversation.mock.calls.length, count()]).toEqual([1, null]);
    for (let i = 0; i < 19; i += 1) fireEvent.keyDown(viewer(), { key: "ArrowLeft" });
    await flush();
    expect([shown().includes(storedPng(181).id), older(), searchConversation.mock.calls.length, lastAsked(searchConversation).before]).toEqual([true, null, 2, 181]);
    next.resolve(page(many(150, 3)));
    await flush();
    expect([shown().includes(storedPng(181).id), count(), searchConversation.mock.calls.length]).toEqual([true, "4 / 23", 2]);
    await click(older());
    expect(shown()).toContain(storedPng(148 + 2).id);
  });

  it("asks nothing after an error", async () => {
    watchSight();
    const { searchConversation } = await openFind(async (_id, { before }) => {
      if (before) throw apiError(500, "internal");
      return page(many(200), { nextBefore: 181, lookedTo: day(11, 2) });
    });
    await press("图片");
    await click(tiles()[19]);
    expect(searchConversation).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(viewer(), { key: "ArrowRight" });
    fireEvent.keyDown(viewer(), { key: "ArrowLeft" });
    await elapse(60_000);
    expect([searchConversation.mock.calls.length, count()]).toEqual([2, null]);
  });
});

describe("Back", () => {
  const back = () =>
    act(async () => {
      window.history.back();
      await new Promise((done) => setTimeout(done, 80));
    });

  it("closes the viewer, then the search, and leaves the chat open", async () => {
    await openFind(page([picture(190, 1, day(11, 15))]));
    await press("图片");
    await click(tiles()[0]);
    vi.useRealTimers();
    const chat = window.location.pathname;
    await back();
    expect([viewer(), tiles().length]).toEqual([null, 1]);
    await back();
    expect([results(), screen.queryByLabelText("在本会话中搜索"), window.location.pathname]).toEqual([null, null, chat]);
    expect(chatShown()).toBe(true);
  });

  const forward = () =>
    act(async () => {
      window.history.forward();
      await new Promise((done) => setTimeout(done, 80));
    });
  const searchOpen = () => screen.queryByLabelText("在本会话中搜索") !== null;
  const panel = () => document.querySelector(".side-col") !== null;

  it.each([["a phone", 390], ["a wide window", 1280]])("on %s 群资料 opened over the search goes with Back, and comes with Forward: the search is there after it, on the entry it had", async (_name, width) => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: width <= Number(/max-width: (\d+)px/.exec(query)?.[1] ?? 0), media: query, addEventListener() {}, removeEventListener() {} }));
    await openFind(page([picture(190, 1, day(11, 15))]));
    await press("图片");
    vi.useRealTimers();
    const had = window.history.state;
    expect(had.layers).toHaveLength(1);
    fireEvent.click(button("群资料"));
    await forward();
    expect([window.location.pathname, window.history.state.index, panel()]).toEqual([`/chat/${G1}/info`, had.index + 1, true]);
    const wrote = vi.spyOn(window.history, "pushState");
    await back();
    expect([panel(), searchOpen(), tiles().length, window.history.state.index, window.history.state.layers]).toEqual([false, true, 1, had.index, had.layers]);
    await forward();
    expect([panel(), searchOpen()]).toEqual([true, true]);
    await back();
    await back();
    expect([panel(), searchOpen(), window.location.pathname]).toEqual([false, false, `/chat/${G1}`]);
    expect(wrote).not.toHaveBeenCalled();
  });

  it("the panel's own way out leads back onto the search too, and a search closed beside the panel leaves nothing to press Back for", async () => {
    await openFind(page([picture(190, 1, day(11, 15))]));
    vi.useRealTimers();
    const had = window.history.state;
    const press1 = async (name) => {
      fireEvent.click(button(name));
      await forward();
    };
    await press1("群资料");
    await press1("群资料");
    expect([window.location.pathname, searchOpen(), window.history.state.index]).toEqual([`/chat/${G1}`, true, had.index]);
    await press1("群资料");
    await press1("关闭会话搜索");
    expect([window.location.pathname, searchOpen()]).toEqual([`/chat/${G1}/info`, false]);
    await back();
    expect([window.location.pathname, window.history.state.index, window.history.state.layers]).toEqual([`/chat/${G1}`, had.index - 1, []]);
  });

  it("a picture of the chat pressed with nothing typed: Back and Forward close and open it, and the search stays", async () => {
    const sync = () => syncOf([group(G1, { lastSeq: 200, readSeq: 200 })], [...range(G1, 171, 199, SENDERS), picture(200, 1, day(11, 15))]);
    await openFind(page([]), { sync });
    vi.useRealTimers();
    fireEvent.click(document.querySelector(".image-open"));
    await act(async () => new Promise((done) => setTimeout(done, 20)));
    expect([viewer() !== null, searchOpen()]).toEqual([true, true]);
    await back();
    expect([viewer(), searchOpen()]).toEqual([null, true]);
    await forward();
    expect([viewer() !== null, searchOpen()]).toEqual([true, true]);
    await back();
    await back();
    expect([viewer(), searchOpen(), window.location.pathname]).toEqual([null, false, `/chat/${G1}`]);
  });

  /** Begins 多选 on a message of the chat, by its menu; then waits for the history to be in step. */
  const pickFrom = async (seq) => {
    fireEvent.contextMenu(document.querySelector(`li[data-msg="m${seq}"] .bubble`));
    fireEvent.click(await screen.findByRole("menuitem", { name: "多选" }));
    await act(async () => new Promise((done) => setTimeout(done, 40)));
  };
  const picking = () => screen.queryByRole("toolbar", { name: "多选" }) !== null;

  it.each([["a phone", 390], ["a wide window", 1280]])("on %s 多选 puts the search aside and is the one thing open: Back ends it, then leaves; the search is brought back as it was", async (_name, width) => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: width <= Number(/max-width: (\d+)px/.exec(query)?.[1] ?? 0), media: query, addEventListener() {}, removeEventListener() {} }));
    await openFind(page([]));
    vi.useRealTimers();
    const base = window.history.state.index - 1;
    await pickFrom(200);
    expect([picking(), searchOpen(), window.history.state.index, window.history.state.layers.length]).toEqual([true, false, base + 1, 1]);
    expect(screen.queryByRole("button", { name: "搜索本会话" }), "no second thing is opened over it").toBeNull();
    await back();
    expect([picking(), searchOpen(), window.location.pathname, window.history.state.index, window.history.state.layers]).toEqual([false, false, `/chat/${G1}`, base, []]);
    fireEvent.click(button("搜索本会话"));
    expect(searchOpen()).toBe(true);
  });

  it("a hit of the list's search in this chat ends 多选, for it opens the chat's own; a tapped notification of this chat opens none and leaves what was ticked", async () => {
    const searchAll = async () => ({ messages: [wire(G1, 180, ANN, "周六去爬山"), wire(G1, 175, BO, "爬山吗")], nextBefore: null, lookedTo: null, principals: {} });
    await openFind(page([]), { api: { searchAll } });
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "爬山" } });
    await elapse(300);
    await flush();
    vi.useRealTimers();
    await pickFrom(200);
    const wait = () => act(async () => new Promise((done) => setTimeout(done, 80)));
    openPath(`/chat/${G1}`);
    await wait();
    expect([picking(), searchOpen(), document.querySelectorAll(".msg-pick input:checked").length]).toEqual([true, false, 1]);
    fireEvent.click(document.querySelector(".list-col mark").closest("button"));
    await wait();
    expect([picking(), searchOpen(), window.history.state.layers.length]).toEqual([false, true, 1]);
  });

  it("the panel's own way out while 多选 is on beside it, begun with the search open: the panel is gone, and stays gone", async () => {
    await openFind(page([]));
    vi.useRealTimers();
    fireEvent.click(button("群资料"));
    await forward();
    await pickFrom(200);
    fireEvent.click(button("群资料"));
    await forward();
    expect([panel(), window.location.pathname]).toEqual([false, `/chat/${G1}`]);
    await back();
    expect([panel(), picking(), searchOpen(), window.location.pathname]).toEqual([false, false, false, `/chat/${G1}`]);
  });
});
