// @vitest-environment jsdom
// Where the unread begins (docs/design/2026-12-24-chat-list.md, A): 「以下是新消息」 over the first new line and the button that goes up to it, in a
// chat opened with more new lines than it shows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ANN, BO, D1, G1, ME_ID, deferred, direct, group, range, syncOf, wire } from "./fixtures.js";
import { button, click, elapse, flush, installBrowser, openApp, push } from "./harness.jsx";

const ROW = 50;
const BOX = 600;
const list = () => document.querySelector("ol.messages");
const isList = (node) => node.matches?.("ol.messages");

/**
 * What jsdom lacks: a message list 600 px high whose rows are 50 px each, which can be scrolled as far as its rows reach. (While the first page
 * is on its way its few rows stand at the bottom: styles.css `.first-read`.)
 */
function layOut() {
  const top = new WeakMap();
  const end = (node) => Math.max(0, node.children.length * ROW - BOX);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function height() {
    return isList(this) ? BOX : 0;
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function height() {
    return isList(this) ? Math.max(BOX, this.children.length * ROW) : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function read() {
    return Math.min(top.get(this) ?? 0, isList(this) ? end(this) : 0);
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function write(to) {
    top.set(this, isList(this) ? Math.max(0, Math.min(to, end(this))) : 0);
  });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
    const row = isList(this.parentNode ?? {}) ? [...this.parentNode.children].indexOf(this) : -1;
    const above = row >= 0 && this.parentNode.classList.contains("first-read") ? Math.max(0, BOX - this.parentNode.children.length * ROW) : 0;
    const y = row < 0 ? 0 : above + row * ROW - this.parentNode.scrollTop;
    return { top: y, bottom: y + (row < 0 ? 0 : ROW), left: 0, right: 0, width: 0, height: row < 0 ? 0 : ROW, x: 0, y, toJSON: () => ({}) };
  });
  // (A browser tells of the scroll after the frame, not within the call.)
  Element.prototype.scrollIntoView = function toMiddle() {
    const box = this.parentNode;
    if (!isList(box ?? {})) return;
    box.scrollTop = [...box.children].indexOf(this) * ROW - (BOX - ROW) / 2;
    setTimeout(() => act(() => void fireEvent.scroll(box)), 0);
  };
}
/** The person scrolls so that message `seq` is `px` under the top of the list. */
const scrollTo = async (seq, px) => {
  list().scrollTop = [...list().children].indexOf(line(seq)) * ROW - px;
  fireEvent.scroll(list());
  await flush();
};

beforeEach(() => {
  installBrowser();
  layOut();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const line = (seq) => list().querySelector(`[data-msg="m${seq}"]`);
const dividers = () => screen.queryAllByText("以下是新消息");
const upButton = () => screen.queryByRole("button", { name: /^(\d+ 条)?新消息$/ });
/** The first message after the divider. */
const under = () => {
  let node = dividers()[0]?.closest("li") ?? null;
  while (node && !node.dataset.msg) node = node.nextElementSibling;
  return node?.dataset.msg ?? null;
};
const openChat = (name) => click(screen.getByText(name, { selector: ".list-col .row-name" }));

/** A group of 100 messages, read up to `read`: the newest 30 come with the sync, the rest by the page. */
function longGroup(read, { senders = [ANN, BO], fields = {} } = {}) {
  const all = range(G1, 1, 100, senders);
  const unread = all.filter((m) => m.seq > read && m.senderId !== ME_ID).length;
  return {
    sync: () => syncOf([group(G1, { lastSeq: 100, readSeq: read, unread, ...fields })], all.slice(-30)),
    api: {
      listMessages: vi.fn(async (_id, { before, limit }) => {
        const page = all.filter((m) => m.seq < before).slice(-limit);
        return { messages: page, nextBefore: page[0]?.seq > 1 ? page[0].seq : null };
      }),
    },
  };
}

/** A group of `last` messages, read up to `read`, of which the sync brought no more than its row shows (`short`): the others come with the page. */
function rowOnly(read, last) {
  const all = range(G1, 1, last, [ANN, BO]);
  const page = deferred();
  return {
    page,
    sync: () => ({ ...syncOf([group(G1, { lastSeq: last, readSeq: read, unread: last - read })], all.slice(-1)), short: [G1] }),
    api: {
      listMessages: vi.fn(async (_id, { before, limit }) => {
        await page.promise;
        const rows = all.filter((m) => m.seq < before).slice(-limit);
        return { messages: rows, nextBefore: rows[0]?.seq > 1 ? rows[0].seq : null };
      }),
    },
  };
}
/** Opens it and lets the page come; nothing is said of the unread before that. */
async function openRowOnly(read, last) {
  const { page, ...over } = rowOnly(read, last);
  const app = await openApp(over);
  await openChat("周末小组");
  expect([list().querySelectorAll("[data-msg]").length, dividers().length, upButton()]).toEqual([1, 0, null]);
  page.resolve();
  await flush();
  expect(line(last).getBoundingClientRect().bottom).toBeLessThanOrEqual(BOX);
  return app;
}

describe("where the unread begins", () => {
  it("far above what is held: the button says how many as the chat was opened, goes to the first one, and goes away", async () => {
    const { api, transport } = await openApp(longGroup(20));
    await openChat("周末小组");
    expect(upButton().textContent.trim()).toBe("80 条新消息");
    expect(dividers()).toHaveLength(0);
    // Read, and one more said: neither changes what was new when the chat was opened.
    await elapse(600);
    expect(api.markRead).toHaveBeenCalledWith(G1, 100);
    await push(transport, { type: "message", message: wire(G1, 101, ANN, "还有一条") });
    await elapse(600);
    expect(upButton().textContent.trim()).toBe("80 条新消息");

    await click(upButton());
    expect(api.listMessages).toHaveBeenCalledWith(G1, { before: 46, limit: 50 });
    expect(under()).toBe("m21");
    expect(line(21).className).toContain("flash");
    expect(line(21).getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(upButton()).toBeNull();

    // Back at the newest message the button does not come again.
    await click(button(/回到最新/));
    expect(upButton()).toBeNull();
  });

  it("among the messages held, above what is shown: the first one from somebody else is marked, and scrolled to by hand it needs no button", async () => {
    const { transport } = await openApp(longGroup(75, { senders: [ANN, ME_ID, BO, ANN] }));
    await openChat("周末小组");
    // (m76 is somebody's, m77 too, m78 mine: the first after the mark that counts.)
    const first = range(G1, 1, 100, [ANN, ME_ID, BO, ANN]).find((m) => m.seq > 75 && m.senderId !== ME_ID).seq;
    expect(under()).toBe(`m${first}`);
    expect(upButton()).not.toBeNull();
    await scrollTo(first, -ROW);
    expect(upButton()).not.toBeNull();
    await scrollTo(first, ROW);
    expect(upButton()).toBeNull();
    expect(under()).toBe(`m${first}`);

    // Taken back by its sender, it still says where the unread began.
    await push(transport, { type: "removed", conversationId: G1, seq: first, recalled: true });
    await push(transport, { type: "message", message: wire(G1, 101, ANN, "又一条") });
    await elapse(600);
    expect(dividers()).toHaveLength(1);
    expect(dividers()[0].closest("li").nextElementSibling).toBe(line(first) ?? line(first + 1));
  });

  it("everything new in sight, or nothing new: no line and no button", async () => {
    await openApp({
      sync: () => syncOf([direct(D1, ANN, { lastSeq: 9, readSeq: 6, unread: 3 }), group(G1, { lastSeq: 30, readSeq: 30 })], [...range(D1, 1, 9), ...range(G1, 1, 30, [ANN, BO])]),
    });
    for (const name of ["小安", "周末小组"]) {
      await openChat(name);
      expect(dividers()).toHaveLength(0);
      expect(upButton()).toBeNull();
    }
  });

  it.each([1, 3])("a chat of which only the newest line was here, %i new and all in sight once the others are: no line and no button", async (n) => {
    await openRowOnly(40 - n, 40);
    expect(line(38)).not.toBeNull();
    expect(dividers()).toHaveLength(0);
    expect(upButton()).toBeNull();
  });

  it("a chat of which only the newest line was here, more new than fits: the line and the button, once the others are here", async () => {
    await openRowOnly(70, 100);
    expect(under()).toBe("m71");
    expect(upButton().textContent.trim()).toBe("30 条新消息");
    await click(upButton());
    expect(line(71).getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(upButton()).toBeNull();
  });

  it("a chat of which only the newest line was here, more new than come with the others: the button has the whole number and goes to the first", async () => {
    await openRowOnly(70, 200);
    expect(dividers()).toHaveLength(0);
    expect(upButton().textContent.trim()).toBe("130 条新消息");
    await click(upButton());
    expect(under()).toBe("m71");
    expect(upButton()).toBeNull();
  });

  it("said while the first page is on its way: the chat is at its end when that is here", async () => {
    const { page, ...over } = rowOnly(100, 100);
    const { transport } = await openApp(over);
    await openChat("周末小组");
    await push(transport, { type: "message", message: wire(G1, 101, ANN, "又一条") });
    await flush();
    page.resolve();
    await flush();
    expect(line(60)).not.toBeNull();
    expect(list().scrollTop).toBe(list().scrollHeight - BOX);
  });

  it("a group I only watch has no number: the button says there is something new", async () => {
    await openApp(longGroup(20, { fields: { myRole: "observer", unread: 0, watchSeq: 100 } }));
    await openChat("周末小组");
    expect(upButton().textContent.trim()).toBe("新消息");
    await click(upButton());
    expect(under()).toBe("m21");
  });

  it("on a phone, left and opened again: what was new then is no longer, and what came meanwhile is", async () => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: query.startsWith("(max-width: "), media: query, addEventListener() {}, removeEventListener() {} }));
    const { transport } = await openApp(longGroup(75));
    await openChat("周末小组");
    expect(under()).toBe("m76");
    await elapse(600);
    await click(button("返回列表"));
    await openChat("周末小组");
    expect(dividers()).toHaveLength(0);
    expect(upButton()).toBeNull();

    await click(button("返回列表"));
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function rects() {
      return isList(this) ? [] : [{ top: 0 }];
    });
    for (let seq = 101; seq <= 120; seq += 1) await push(transport, { type: "message", message: wire(G1, seq, ANN, `m${seq}`) });
    await elapse(600);
    vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
    await openChat("周末小组");
    expect(upButton().textContent.trim()).toBe("20 条新消息");
    expect(under()).toBe("m101");
  });

  it("the jump fails: it says so, and the button stays to be pressed again", async () => {
    const { api } = await openApp({ ...longGroup(20), api: { listMessages: vi.fn(async () => Promise.reject(new Error("offline"))) } });
    await openChat("周末小组");
    await click(upButton());
    expect(api.listMessages).toHaveBeenCalled();
    expect(document.querySelector(".toast")).not.toBeNull();
    expect(upButton()).not.toBeNull();
  });
});