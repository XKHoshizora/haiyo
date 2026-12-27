// @vitest-environment jsdom
// Where the unread begins (docs/design/2026-12-24-chat-list.md, A): 「以下是新消息」 over the first new line and the button that goes up to it, in a
// chat opened with more new lines than it shows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { AG1, ANN, BO, D1, G1, ME_ID, at, deferred, direct, group, notice, range, syncOf, wire } from "./fixtures.js";
import { button, click, elapse, flush, installBrowser, openApp, push } from "./harness.jsx";
import { BOX, ROW, isList, layOutList, messageList as list } from "./list-layout.js";

/** The person scrolls to the end of the list. */
const scrollToEnd = async () => {
  list().scrollTop = list().scrollHeight;
  fireEvent.scroll(list());
  await flush();
};
/** The person scrolls so that message `seq` is `px` under the top of the list. */
const scrollTo = async (seq, px) => {
  list().scrollTop = [...list().children].indexOf(line(seq)) * ROW - px;
  fireEvent.scroll(list());
  await flush();
};

beforeEach(() => {
  installBrowser();
  layOutList();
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

  /** Such a chat, twenty more said before it is opened: twenty-one lines are here, and the first page is still on its way. */
  async function opened(over = {}) {
    const { page, api, sync } = rowOnly(100, 100);
    const { transport } = await openApp({ sync, api: { ...api, ...over } });
    for (let seq = 101; seq <= 120; seq += 1) await push(transport, { type: "message", message: wire(G1, seq, ANN, seq === 103 ? "找这句" : `m${seq}`) });
    return { page };
  }
  const topOf = (seq) => line(seq).getBoundingClientRect().top;

  it("scrolled up while the first page is on its way: what is being read stays where it is", async () => {
    const { page } = await opened();
    await openChat("周末小组");
    await scrollTo(105, 80);
    page.resolve();
    await flush();
    expect(line(60)).not.toBeNull();
    expect(topOf(105)).toBe(80);
  });

  it("a line looked for and found while the first page is on its way stays where it is", async () => {
    const { page } = await opened({ searchAll: vi.fn(async () => ({ messages: [wire(G1, 103, ANN, "找这句")], nextBefore: null, principals: {} })) });
    fireEvent.change(document.querySelector(".list-col input"), { target: { value: "找这句" } });
    await elapse(1000);
    await click([...document.querySelectorAll(".list-col button")].filter((b) => b.textContent.includes("找这句")).at(-1));
    await elapse(10);
    const there = topOf(103);
    expect([there >= 0, there < BOX]).toEqual([true, true]);
    page.resolve();
    await flush();
    expect(line(60)).not.toBeNull();
    expect(topOf(103)).toBe(there);
  });

  it("back from a line found far above, before the first page had come: the newest lines are asked for at once", async () => {
    const { page, api, sync } = rowOnly(300, 300);
    const far = { messages: [wire(G1, 50, ANN, "找这句")], nextBefore: null, principals: {} };
    const listMessages = vi.fn(async (id, ask) => {
      if (ask.before !== 300) page.resolve();
      return api.listMessages(id, ask);
    });
    await openApp({ sync, api: { listMessages, searchAll: vi.fn(async () => far) } });
    fireEvent.change(document.querySelector(".list-col input"), { target: { value: "找这句" } });
    await elapse(1000);
    await click([...document.querySelectorAll(".list-col button")].filter((b) => b.textContent.includes("找这句")).at(-1));
    await flush();
    expect(line(50)).not.toBeNull();
    await click(button(/回到最新/));
    await flush();
    expect([line(260) !== null, line(300) !== null, document.querySelector(".toast")]).toEqual([true, true, null]);
  });

  it("opened without a connection: the number is of what is new once its lines are here, not of what was when only one was", async () => {
    let last = 100;
    const all = range(G1, 1, 145, [ANN, BO]);
    const { transport, timers } = await openApp({
      sync: () => ({ ...syncOf([group(G1, { lastSeq: last, readSeq: 97, unread: last - 97 })], all.slice(last === 100 ? 99 : last - 30, last)), ...(last === 100 ? { short: [G1] } : {}) }),
      api: { listMessages: vi.fn(async () => Promise.reject(new Error("offline"))) },
    });
    transport.autoOpen = false;
    await act(async () => transport.socket.drop(1006));
    await openChat("周末小组");
    expect([list().querySelectorAll("[data-msg]").length, upButton()]).toEqual([1, null]);
    last = 145;
    transport.autoOpen = true;
    for (let i = 0; i < 4; i += 1) {
      await act(async () => timers.advance(30_000));
      await flush();
    }
    expect(line(145)).not.toBeNull();
    expect(upButton().textContent.trim()).toBe("48 条新消息");
  });

  it.each([
    ["further on", 90],
    ["among the lines held", 60],
  ])("more notices than a page after what I read: the button goes past them to the first line that is new, %s", async (_where, notices) => {
    const all = range(G1, 1, 200, [ANN, BO]).map((m) =>
      m.seq > 20 && m.seq <= 20 + notices ? notice(G1, m.seq, "小安邀请Bo加入了群聊", { event: "member_joined", actorId: ANN, principalId: BO }) : m,
    );
    const listMessages = vi.fn(async (_id, { before, limit }) => {
      const page = all.filter((m) => m.seq < before).slice(-limit);
      return { messages: page, nextBefore: page[0]?.seq > 1 ? page[0].seq : null };
    });
    const held = notices === 60 ? 125 : 30;
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 200, readSeq: 20, unread: 180 - notices })], all.slice(-held)), api: { listMessages } });
    await openChat("周末小组");
    expect(upButton().textContent.trim()).toBe(`${180 - notices} 条新消息`);
    await click(upButton());
    await flush();
    const first = 21 + notices;
    expect(under()).toBe(`m${first}`);
    expect(line(first).className).toContain("flash");
    expect(line(first).getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(line(first).getBoundingClientRect().bottom).toBeLessThanOrEqual(BOX);
    expect(upButton()).toBeNull();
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

  it("a first new line taller than the list is shown from its beginning, under the divider", async () => {
    layOutList({ m21: 1500 });
    await openApp(longGroup(20));
    await openChat("周末小组");
    await click(upButton());
    await flush();
    expect(under()).toBe("m21");
    expect(dividers()[0].closest("li").getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(line(21).getBoundingClientRect().top).toBeLessThan(BOX / 2);
  });

  it("a note for me alone that stands right above it is no part of it: the line itself is in sight, however long the note", async () => {
    layOutList({ w1: 900 });
    const { sync, api } = longGroup(20);
    const note = { id: "w1", conversationId: G1, agentId: AG1, afterSeq: 20, kind: "found_elsewhere", text: "很长的悄悄话", actions: ["dismiss"], status: "open", createdAt: at(20) };
    await openApp({ sync: () => ({ ...sync(), whispers: [note] }), api });
    await openChat("周末小组");
    await click(upButton());
    await flush();
    const divider = dividers()[0].closest("li");
    expect(divider.previousElementSibling.dataset.whisper).toBe("w1");
    expect(divider.getBoundingClientRect().top).toBeGreaterThanOrEqual(0);
    expect(line(21).getBoundingClientRect().bottom).toBeLessThanOrEqual(BOX);
  });

  describe("what came below while I read further up", () => {
    const downButton = () => document.querySelector(".first-new-down button");
    const downText = () => downButton()?.textContent.trim() ?? null;
    const atEnd = () => list().scrollTop === list().scrollHeight - BOX;
    const say = (transport, seq, who = ANN, extra = {}) => push(transport, { type: "message", message: wire(G1, seq, who, `m${seq}`, extra) });

    it("scrolled up, what others write is counted over the box, as in the list; pressed, or scrolled to by hand, it is in sight and the button goes", async () => {
      const { transport, api } = await openApp(longGroup(100));
      await openChat("周末小组");
      await say(transport, 101);
      expect([downButton(), atEnd()]).toEqual([null, true]);
      await elapse(600);
      await scrollTo(85, 0);
      expect(downButton()).toBeNull();
      const there = list().scrollTop;
      await say(transport, 102);
      await say(transport, 103, ME_ID);
      await say(transport, 104, BO);
      expect([downText(), list().scrollTop]).toEqual(["2 条新消息", there]);
      expect(upButton()).toBe(downButton());
      await elapse(600);
      expect(api.markRead).not.toHaveBeenCalledWith(G1, 104);
      await click(downButton());
      expect([downButton(), atEnd()]).toEqual([null, true]);
      await elapse(600);
      expect(api.markRead).toHaveBeenLastCalledWith(G1, 104);

      await scrollTo(85, 0);
      for (let seq = 105; seq <= 116; seq += 1) await say(transport, seq);
      expect(downText()).toBe("12 条新消息");
      // Down to the third of them: nine are still below.
      await scrollTo(107, BOX - ROW);
      expect(downText()).toBe("9 条新消息");
      await scrollToEnd();
      expect(downButton()).toBeNull();
    });

    it("nothing new: more than a screen above the end a round button goes back to it, and stands until the end is reached", async () => {
      const { transport } = await openApp(longGroup(100));
      await openChat("周末小组");
      await elapse(600);
      const round = () => (downText() === "" ? downButton().getAttribute("aria-label") : null);
      await scrollTo(85, 0);
      expect(downButton()).toBeNull();
      await scrollTo(75, 0);
      expect(round()).toBe("回到最新消息");
      await scrollTo(85, 0);
      expect(round()).toBe("回到最新消息");
      // Something new below: the same button says so instead.
      const it = downButton();
      await say(transport, 101);
      expect([downText(), downButton() === it]).toEqual(["1 条新消息", true]);
      await click(downButton());
      expect([downButton(), atEnd()]).toEqual([null, true]);
      await elapse(600);
      // The end reached by hand, a little way up shows none again.
      await scrollTo(75, 0);
      expect(round()).toBe("回到最新消息");
      await scrollToEnd();
      expect(downButton()).toBeNull();
      await scrollTo(85, 0);
      expect(downButton()).toBeNull();
      await scrollTo(75, 0);
      await click(downButton());
      expect([downButton(), atEnd()]).toEqual([null, true]);
    });

    it("lines come in while I read a little way up, until the end is more than a screen away: the button comes without a scroll", async () => {
      const { transport } = await openApp(longGroup(100));
      await openChat("周末小组");
      await elapse(600);
      await scrollTo(85, 0);
      for (let seq = 101; seq <= 110; seq += 1) await say(transport, seq, ME_ID);
      expect([downText(), atEnd()]).toEqual(["", false]);
    });

    it("the keyboard takes half of the list while I read a little way up: the end is more than a screen away then, and the button comes without a scroll", async () => {
      const resized = [];
      vi.stubGlobal("ResizeObserver", class {
        constructor(tell) { this.tell = tell; }
        observe(box) { if (isList(box)) resized.push(this.tell); }
        unobserve() {}
        disconnect() {}
      });
      await openApp(longGroup(100));
      await openChat("周末小组");
      await elapse(600);
      await scrollTo(85, 0);
      expect(downButton()).toBeNull();
      const there = list().scrollTop;
      Object.defineProperty(list(), "clientHeight", { configurable: true, value: BOX / 2 });
      await act(async () => resized.forEach((tell) => tell()));
      expect([downButton()?.getAttribute("aria-label"), list().scrollTop]).toEqual(["回到最新消息", there]);
    });

    it("in a window opened far back the line over the chat has the way back, and no second one stands in the corner", async () => {
      await openApp(longGroup(20));
      await openChat("周末小组");
      await scrollTo(75, 0);
      expect(downButton()).not.toBeNull();
      await click(upButton());
      expect(downButton()).toBeNull();
      await scrollTo(30, 0);
      expect([downButton(), screen.getAllByRole("button", { name: "回到最新消息" }).length]).toEqual([null, 1]);
      await click(button("回到最新消息"));
      expect([downButton(), atEnd()]).toEqual([null, true]);
    });

    it("one of them calls me: it says so, goes to that line, and then has the number of what is below that", async () => {
      const { transport } = await openApp(longGroup(100));
      await openChat("周末小组");
      await elapse(600);
      await scrollTo(75, 0);
      for (let seq = 101; seq <= 110; seq += 1) await say(transport, seq);
      await say(transport, 111, BO, { text: "@Mei 到了吗", mentions: [{ id: ME_ID, start: 0, length: 4 }] });
      for (let seq = 112; seq <= 130; seq += 1) await say(transport, seq);
      expect(downText()).toBe("有人 @ 你");
      await click(downButton());
      const top = line(111).getBoundingClientRect().top;
      expect([top >= 0, top < BOX, line(111).className.includes("flash")]).toEqual([true, true, true]);
      expect(downText()).toMatch(/^1\d 条新消息$/);
      await click(downButton());
      expect([downButton(), atEnd()]).toEqual([null, true]);
    });

    it("scrolled up at once, before the chat was marked read: what was new as it was opened is above, never also below", async () => {
      const { transport } = await openApp(longGroup(20));
      await openChat("周末小组");
      await scrollTo(85, 0);
      expect([upButton().textContent.trim(), downButton()]).toEqual(["80 条新消息", null]);
      await say(transport, 101);
      expect(downText()).toBe("1 条新消息");
    });

    it("what I send takes me down, and the button with it", async () => {
      const { transport } = await openApp(longGroup(100));
      await openChat("周末小组");
      await elapse(600);
      await scrollTo(75, 0);
      await say(transport, 101);
      expect(downText()).toBe("1 条新消息");
      fireEvent.change(screen.getByRole("textbox", { name: "消息内容" }), { target: { value: "好" } });
      await click(button("发送"));
      expect([downButton(), atEnd()]).toEqual([null, true]);
    });

    it.each([
      ["far above what is new", 97, "3 条新消息"],
      ["among what is new", 74, "19 条新消息"],
    ])("opened at a line found %s: what is new after it is below", async (_where, read, said) => {
      await openApp({ ...longGroup(read), api: { ...longGroup(read).api, searchAll: vi.fn(async () => ({ messages: [wire(G1, 75, ANN, "找这句")], nextBefore: null, principals: {} })) } });
      fireEvent.change(document.querySelector(".list-col input"), { target: { value: "找这句" } });
      await elapse(1000);
      await click([...document.querySelectorAll(".list-col button")].filter((b) => b.textContent.includes("找这句")).at(-1));
      await flush();
      expect(line(75).className).toContain("flash");
      expect(downText()).toMatch(said);
    });

    it("a group I only watch: something new, without a number", async () => {
      const { transport } = await openApp(longGroup(100, { fields: { myRole: "observer" } }));
      await openChat("周末小组");
      await elapse(600);
      await scrollTo(75, 0);
      await say(transport, 101);
      expect(downText()).toBe("新消息");
    });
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