// The detached window around a search hit: the model's rules, and the actions that load it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDataLayer } from "../src/data/store.jsx";
import {
  applyGone,
  applyMessage,
  applyNewerInWindow,
  applyOlder,
  applySync,
  closeWindow,
  initial,
  openWindow,
} from "../src/data/model.js";
import { toView } from "../src/data/viewmodel.js";
import { ANN, BO, G1, apiError, deferred, fakeTimers, fakeTransport, group, notice, range, syncOf, wire } from "./fixtures.js";

const SENDERS = [ANN, BO];
const held = () => applySync(initial(), syncOf([group(G1, { lastSeq: 200, readSeq: 200 })], range(G1, 171, 200, SENDERS)));
const page = (from, to, nextBefore = null) => ({ messages: range(G1, from, to, SENDERS), nextBefore, principals: {} });
const seqs = (list) => list.map((m) => m.seq);

describe("the window in the model", () => {
  it("is kept apart: the held messages, the position and the read marker do not change", () => {
    const before = held();
    const next = openWindow(before, G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    expect(next.messages[G1]).toBe(before.messages[G1]);
    expect(next.conversations[G1]).toBe(before.conversations[G1]);
    expect(seqs(next.windows[G1].messages)[0]).toBe(25);
    expect(next.windows[G1]).toMatchObject({ n: 1, focusSeq: 50, hasOlder: true });
  });

  it("a push while it is open lands in the held messages only", () => {
    const next = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    const { state } = applyMessage(next, wire(G1, 201, ANN, "新"));
    expect(state.messages[G1].at(-1).seq).toBe(201);
    expect(state.conversations[G1].position).toBe(201);
    expect(seqs(state.windows[G1].messages)).toEqual(seqs(next.windows[G1].messages));
  });

  it("the view shows the window beside the newest messages, which stay what the list previews", () => {
    const next = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    const conv = toView(next).convs[G1];
    expect(conv.detached).toBe(true);
    expect(conv.window.messages[0].seq).toBe(25);
    expect(conv.messages.at(-1).seq).toBe(200);
  });

  it("a page that reaches the held messages joins them instead of opening a window", () => {
    const next = openWindow(held(), G1, page(130, 180, 130), { focusSeq: 150, n: 1 });
    expect(next.windows[G1]).toBeUndefined();
    expect(seqs(next.messages[G1])[0]).toBe(130);
    expect(seqs(next.messages[G1]).at(-1)).toBe(200);
    expect(next.conversations[G1].hasOlder).toBe(true);
  });

  it("newer pages extend it until it reaches the held messages, then it is absorbed", () => {
    let state = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    state = applyNewerInWindow(state, G1, page(75, 124), 1);
    expect(seqs(state.windows[G1].messages).at(-1)).toBe(124);
    state = applyNewerInWindow(state, G1, page(125, 174), 1);
    expect(state.windows[G1]).toBeUndefined();
    expect(state.messages[G1].map((m) => m.seq)).toEqual([...Array(176).keys()].map((i) => i + 25));
  });

  it("a newer page with nothing new (what lies between is not visible) joins the window to the held messages too", () => {
    let state = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    state = applyNewerInWindow(state, G1, { messages: [], nextBefore: null, principals: {} }, 1);
    expect(state.windows[G1]).toBeUndefined();
    expect(seqs(state.messages[G1]).slice(0, 2)).toEqual([25, 26]);
  });

  it("a newer page whose lines an older one has brought meanwhile does not join it over what still lies between", () => {
    let state = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    state = applyOlder(state, G1, page(75, 124, 75), 125);
    state = applyNewerInWindow(state, G1, page(75, 124, 75), 1, 74);
    expect(seqs(state.windows[G1].messages)).toEqual(seqs(range(G1, 25, 124, SENDERS)));
    expect(state.messages[G1][0].seq).toBe(171);
  });

  it("newer messages for another window are ignored", () => {
    const state = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 2 });
    expect(applyNewerInWindow(state, G1, page(75, 124), 1)).toBe(state);
  });

  describe("an older page goes where it lies", () => {
    const shown = () => openWindow(held(), G1, page(75, 124, 75), { focusSeq: 100, n: 1 });
    const from = (state) => [state.windows[G1]?.messages[0].seq ?? null, state.messages[G1][0].seq];

    it("above the window, above the messages held, or, between two places, to nobody", () => {
      const state = shown();
      expect(from(applyOlder(state, G1, page(25, 74, 25), 75))).toEqual([25, 171]);
      expect(from(applyOlder(state, G1, page(151, 170, 151), 171))).toEqual([75, 151]);
      expect(applyOlder(state, G1, page(1, 49), 50)).toBe(state);
    });

    it("from the messages held down to the window: they are one from then on, and what is above it is as it was", () => {
      const next = applyOlder(shown(), G1, page(121, 170, 121), 171);
      expect(from(next)).toEqual([null, 75]);
      expect(seqs(next.messages[G1])).toEqual(seqs(range(G1, 75, 200, SENDERS)));
      expect(next.conversations[G1].hasOlder).toBe(true);
    });

    it("a list that begins further back by now is told nothing of what is above it", () => {
      const whole = applyOlder(held(), G1, page(1, 170));
      const next = applyOlder(whole, G1, page(121, 170, 121), 171);
      expect(next.conversations[G1].hasOlder).toBe(false);
      expect(seqs(next.messages[G1])).toEqual(seqs(range(G1, 1, 200, SENDERS)));
    });
  });

  it("is dropped when the conversation goes, on a sync that omits it, and on request", () => {
    const state = openWindow(held(), G1, page(25, 74, 25), { focusSeq: 50, n: 1 });
    expect(applyGone(state, G1).windows).toEqual({});
    expect(applySync(state, syncOf([])).windows).toEqual({});
    expect(closeWindow(state, G1).windows).toEqual({});
    expect(closeWindow(initial(), G1)).toEqual(initial());
  });

  it("names the people the page mentions", () => {
    const state = openWindow(held(), G1, { ...page(25, 74, 25), principals: { x: { id: "x", handle: "x", displayName: "离开的人", kind: "human" } } }, { focusSeq: 50, n: 1 });
    expect(state.principals.x.displayName).toBe("离开的人");
  });
});

let layers = [];
afterEach(() => {
  for (const l of layers) l.stop();
  layers = [];
});

async function start(api) {
  const transport = fakeTransport({ sync: () => syncOf([group(G1, { lastSeq: 200, readSeq: 190, unread: 10 })], range(G1, 171, 200, SENDERS)) });
  const layer = createDataLayer({ transport, api, timers: fakeTimers(), now: () => 0, random: () => 0.5, uuid: () => "tx-1" });
  layers.push(layer);
  layer.start();
  await vi.waitFor(() => expect(layer.getSnapshot().model.synced).toBe(true));
  return { layer, transport };
}
const fakeApi = (over = {}) => ({
  listMessages: vi.fn(async (_id, { before, limit = 50 }) => {
    const below = range(G1, 1, 200, SENDERS).filter((m) => m.seq < before).slice(-limit);
    return { messages: below, nextBefore: below[0].seq > 1 ? below[0].seq : null, principals: {} };
  }),
  markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
  sendMessage: vi.fn(() => new Promise(() => {})),
  ...over,
});

describe("the actions that load a window", () => {
  it("jumpToMessage asks for before = seq + 25, 50 messages, and opens the window", async () => {
    const api = fakeApi();
    const { layer } = await start(api);
    expect(await layer.actions.jumpToMessage(G1, 50)).toEqual({ ok: true });
    expect(api.listMessages).toHaveBeenCalledWith(G1, { before: 75, limit: 50 });
    expect(layer.getSnapshot().model.windows[G1].focusSeq).toBe(50);
  });

  it("a far jump that resolves after a later pick (even of a held message) does not replace it", async () => {
    const slow = deferred();
    const api = fakeApi({ listMessages: vi.fn(() => slow.promise) });
    const { layer } = await start(api);
    const far = layer.actions.jumpToMessage(G1, 50);
    expect(await layer.actions.jumpToMessage(G1, 190)).toEqual({ ok: true });
    slow.resolve(page(25, 74, 25));
    expect((await far).error.code).toBe("superseded");
    expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
  });

  describe("the first new line lies behind more notices than a page holds", () => {
    /** Read up to `read`, notices up to `noticed`. Every page but the one around the mark is held back until `come(its before)`. */
    async function begin(read, noticed) {
      const all = range(G1, 1, 200, SENDERS).map((m) => (m.seq > read && m.seq <= noticed ? notice(G1, m.seq, "阿波加入了群聊", { event: "member_joined", actorId: ANN, principalId: BO }) : m));
      const waiting = new Map();
      const api = fakeApi({
        listMessages: vi.fn(async (_id, { before, limit = 50 }) => {
          if (before !== read + 26) await new Promise((resolve) => waiting.set(before, resolve));
          const messages = all.filter((m) => m.seq < before).slice(-limit);
          return { messages, nextBefore: messages[0].seq > 1 ? messages[0].seq : null, principals: {} };
        }),
      });
      const { layer } = await start(api);
      return { layer, asked: (before) => vi.waitFor(() => expect([...waiting.keys()]).toContain(before)), come: (before) => waiting.get(before)() };
    }

    it("a line picked meanwhile, in the very same window, is not left again", async () => {
      const { layer, asked, come } = await begin(20, 110);
      const jump = layer.actions.jumpToUnread(G1, 20);
      await asked(96);
      expect(await layer.actions.jumpToMessage(G1, 12)).toEqual({ ok: true });
      come(96);
      expect((await jump).error.code).toBe("superseded");
    });

    it("an older page joined the window to the newest messages meanwhile: it is found among them", async () => {
      const { layer, asked, come } = await begin(120, 170);
      const older = layer.actions.loadOlder(G1);
      const jump = layer.actions.jumpToUnread(G1, 120);
      await asked(196);
      come(171);
      expect(await older).toMatchObject({ ok: true });
      expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
      come(196);
      expect(await jump).toEqual({ ok: true, seq: 171 });
    });
  });

  it("a far jump that resolves after I went back to the newest messages does not take me away from them", async () => {
    const slow = deferred();
    const { layer } = await start(fakeApi({ listMessages: vi.fn(() => slow.promise) }));
    const far = layer.actions.jumpToMessage(G1, 50);
    layer.actions.closeWindow(G1);
    slow.resolve(page(25, 74, 25));
    expect((await far).error.code).toBe("superseded");
    expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
  });

  it("a held message needs no request, and closes a window that is open", async () => {
    const api = fakeApi();
    const { layer } = await start(api);
    await layer.actions.jumpToMessage(G1, 50);
    api.listMessages.mockClear();
    expect(await layer.actions.jumpToMessage(G1, 180)).toEqual({ ok: true });
    expect(api.listMessages).not.toHaveBeenCalled();
    expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
  });

  it("a page without the message, or a 404, is not_found and opens nothing", async () => {
    const api = fakeApi({ listMessages: vi.fn(async () => ({ messages: [wire(G1, 70, ANN)], nextBefore: null, principals: {} })) });
    const { layer } = await start(api);
    expect((await layer.actions.jumpToMessage(G1, 50)).error.code).toBe("not_found");
    api.listMessages.mockImplementation(async () => {
      throw apiError(404, "not_found");
    });
    expect((await layer.actions.jumpToMessage(G1, 50)).error.status).toBe(404);
    expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
  });

  it("only the latest of two jumps counts, whichever answers first", async () => {
    const first = deferred();
    const second = deferred();
    const api = fakeApi({ listMessages: vi.fn((_id, { before }) => (before === 75 ? first.promise : second.promise)) });
    const { layer } = await start(api);
    const a = layer.actions.jumpToMessage(G1, 50);
    const b = layer.actions.jumpToMessage(G1, 100);
    second.resolve(page(76, 124, 76));
    first.resolve(page(25, 74, 25));
    expect((await a).error.code).toBe("superseded");
    expect(await b).toEqual({ ok: true });
    expect(layer.getSnapshot().model.windows[G1].focusSeq).toBe(100);
  });

  it("loadOlder and loadNewer work from the window; a window replaced meanwhile drops the answer", async () => {
    const api = fakeApi();
    const { layer } = await start(api);
    await layer.actions.jumpToMessage(G1, 50);
    expect(await layer.actions.loadOlder(G1)).toMatchObject({ ok: true, loaded: 24, hasOlder: false });
    expect(api.listMessages).toHaveBeenLastCalledWith(G1, { before: 25, limit: 50 });
    expect(layer.getSnapshot().model.messages[G1].length).toBe(30);
    const slow = deferred();
    api.listMessages.mockImplementationOnce(() => slow.promise);
    const newer = layer.actions.loadNewer(G1);
    await layer.actions.jumpToMessage(G1, 120);
    slow.resolve(page(75, 124));
    expect((await newer).error.code).toBe("stale");
    expect(layer.getSnapshot().model.windows[G1].focusSeq).toBe(120);
  });

  describe("an older page still on its way when what is shown changes", () => {
    const first = (layer) => layer.getSnapshot().model.messages[G1][0].seq;
    /** The next page asked for is held back until `come(from, to)`. */
    const hold = (api) => {
      const slow = deferred();
      api.listMessages.mockImplementationOnce(() => slow.promise);
      return (from, to) => slow.resolve(page(from, to, from));
    };

    it("a jump that wants the same page does not ask for it again, and reading on goes from its first line", async () => {
      const api = fakeApi();
      const { layer } = await start(api);
      const come = hold(api);
      const older = layer.actions.loadOlder(G1);
      const jump = layer.actions.jumpToMessage(G1, 146);
      expect(api.listMessages).toHaveBeenCalledTimes(1);
      come(121, 170);
      expect(await older).toMatchObject({ ok: true });
      expect(await jump).toEqual({ ok: true });
      expect([layer.getSnapshot().model.windows[G1], first(layer)]).toEqual([undefined, 121]);
      expect(await layer.actions.loadOlder(G1)).toMatchObject({ ok: true, loaded: 50 });
      expect(api.listMessages).toHaveBeenLastCalledWith(G1, { before: 121, limit: 50 });
    });

    it("the newer messages joined the window to the newest ones before it came: it is there all the same", async () => {
      const api = fakeApi();
      const { layer } = await start(api);
      await layer.actions.jumpToMessage(G1, 130);
      const come = hold(api);
      const older = layer.actions.loadOlder(G1);
      expect(api.listMessages).toHaveBeenLastCalledWith(G1, { before: 105, limit: 50 });
      expect(await layer.actions.loadNewer(G1)).toMatchObject({ ok: true, attached: true });
      come(55, 104);
      expect(await older).toMatchObject({ ok: true, loaded: 50, hasOlder: true });
      expect(first(layer)).toBe(55);
    });

    it("a line looked for in another place meanwhile: it is nobody's, and that it does not come nobody's failure", async () => {
      const api = fakeApi();
      const { layer } = await start(api);
      for (const end of [(late) => late.resolve(page(55, 104, 55)), (late) => late.reject(apiError(0, "network_error"))]) {
        await layer.actions.jumpToMessage(G1, 130);
        const late = deferred();
        api.listMessages.mockImplementationOnce(() => late.promise);
        const older = layer.actions.loadOlder(G1);
        await layer.actions.jumpToMessage(G1, 10);
        end(late);
        expect((await older).error.code).toBe("stale");
        expect(seqs(layer.getSnapshot().model.windows[G1].messages)).toEqual(seqs(range(G1, 1, 34, SENDERS)));
      }
    });
  });

  it("markRead sends nothing while a window is open", async () => {
    const api = fakeApi();
    const { layer } = await start(api);
    await layer.actions.jumpToMessage(G1, 50);
    expect(await layer.actions.markRead(G1)).toEqual({ ok: true, readSeq: 190 });
    expect(api.markRead).not.toHaveBeenCalled();
    layer.actions.closeWindow(G1);
    await layer.actions.markRead(G1);
    expect(api.markRead).toHaveBeenCalledWith(G1, 200);
  });

  it("sending closes the window first", async () => {
    const api = fakeApi();
    const { layer } = await start(api);
    await layer.actions.jumpToMessage(G1, 50);
    layer.actions.sendText(G1, "hi");
    expect(layer.getSnapshot().model.windows[G1]).toBeUndefined();
    expect(api.sendMessage).toHaveBeenCalled();
  });
});

describe("the searches", () => {
  it("pass the query, the cursor and the page size, name the people in the model and return the hits", async () => {
    const hits = [wire(G1, 50, "p1", "聚餐")];
    const api = fakeApi({
      searchConversation: vi.fn(async () => ({ messages: hits, nextBefore: 50, lookedTo: "2026-11-03T08:00:00.000Z", principals: { p1: { id: "p1", handle: "p1", displayName: "已离开", kind: "human" } } })),
      searchAll: vi.fn(async () => ({ messages: [], nextBefore: null, lookedTo: null, principals: {} })),
    });
    const { layer } = await start(api);
    expect(await layer.actions.searchConversation(G1, { q: "聚", before: 80 })).toEqual({ ok: true, hits, links: {}, nextBefore: 50, lookedTo: "2026-11-03T08:00:00.000Z" });
    expect(api.searchConversation).toHaveBeenCalledWith(G1, { q: "聚", before: 80, limit: 20 });
    expect(layer.getSnapshot().model.principals.p1.displayName).toBe("已离开");
    expect(await layer.actions.searchAll({ q: "聚" })).toEqual({ ok: true, hits: [], links: {}, nextBefore: null, lookedTo: null });
    expect(api.searchAll).toHaveBeenCalledWith({ q: "聚", before: undefined, limit: 20 });
  });

  it("report the route's error (a 401 signs out)", async () => {
    const api = fakeApi({
      searchAll: vi.fn(async () => {
        throw apiError(429, "rate_limited");
      }),
    });
    const { layer } = await start(api);
    expect(await layer.actions.searchAll({ q: "x" })).toEqual({ ok: false, error: { code: "rate_limited", reason: null, status: 429 } });
    expect(layer.getSnapshot().connection).not.toBe("signedOut");
    api.searchAll.mockImplementation(async () => {
      throw apiError(401, "unauthenticated");
    });
    await layer.actions.searchAll({ q: "x" });
    expect(layer.getSnapshot().connection).toBe("signedOut");
  });
});
