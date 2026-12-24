import { afterEach, describe, expect, it, vi } from "vitest";
import { applyRun, applyDelta, applyGroupRun, behindSync, initial, markFailed, markRunUnknown, markSending, setDraft, SYNC_WINDOW } from "../src/data/model.js";
import { backoffDelay, CLOSE_RESTARTING, RETURN_IN_FRONT, RETURN_MIN_MS, RETURN_SPREAD_MAX_MS, returnDelay, start } from "../src/data/sync.js";
import {
  A1,
  AG1,
  agentConv,
  agentPrincipal,
  ANN,
  BO,
  D1,
  G1,
  ME_ID,
  PRINCIPALS,
  apiError,
  deferred,
  direct,
  emptySocial,
  fakeTimers,
  fakeTransport,
  group,
  notice,
  range,
  settle,
  syncOf,
  wire,
} from "./fixtures.js";

const seqs = (model, id) => (model.messages[id] || []).map((m) => m.seq);
const push = (message) => ({ type: "message", message });

let engines = [];
afterEach(() => {
  for (const e of engines) e.stop();
  engines = [];
});

function run(transport, { random = () => 0.5, ...options } = {}) {
  const box = { model: initial() };
  const timers = fakeTimers();
  const onSignedOut = vi.fn();
  const statuses = [];
  const engine = start(transport, {
    getModel: () => box.model,
    setModel: (m) => {
      box.model = m;
    },
    timers,
    now: timers.now,
    random,
    onSignedOut,
    onStatus: (s) => statuses.push(s),
    ...options,
  });
  engines.push(engine);
  return { box, timers, onSignedOut, statuses, engine };
}

const twoChats = () =>
  syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 5, readSeq: 5 })], [...range(D1, 1, 3), ...range(G1, 1, 5, [ANN, BO])]);

describe("first load", () => {
  it("opens the socket before asking for /api/sync, then loads social, then goes live", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, statuses } = run(t);
    await settle();
    expect(t.log).toEqual(["connect", "sync", "social"]);
    expect(seqs(box.model, D1)).toEqual([1, 2, 3]);
    expect(box.model.social).toEqual(emptySocial());
    expect(statuses[0]).toBe("connecting");
    expect(statuses.at(-1)).toBe("live");
  });

  it("buffers pushes that arrive while the initial sync is in flight and applies them exactly once after it (Review Focus 1)", async () => {
    const t = fakeTransport();
    const held = deferred();
    t.handlers.sync = () => held.promise;
    const { box } = run(t);
    await settle();
    expect(t.log).toEqual(["connect", "sync"]);
    // committed before the snapshot (already in it), after it, and delivered twice
    t.socket.emit(push(wire(D1, 3, ANN)));
    t.socket.emit(push(wire(D1, 4, ANN)));
    t.socket.emit(push(wire(D1, 4, ANN)));
    t.socket.emit(push(wire(D1, 5, ANN)));
    expect(box.model.messages[D1]).toBeUndefined();
    held.resolve(twoChats());
    await settle();
    expect(seqs(box.model, D1)).toEqual([1, 2, 3, 4, 5]);
    expect(box.model.conversations[D1]).toMatchObject({ position: 5, unread: 2 });
  });
});

describe("live pushes", () => {
  it("a gap asks catch-up from the held position, buffers meanwhile and never appends out of order", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box } = run(t);
    await settle();
    const held = deferred();
    t.handlers.catchUp = () => held.promise;
    t.socket.emit(push(wire(D1, 6, ANN)));
    await settle();
    expect(t.log.at(-1)).toEqual(["catchup", { [D1]: 3 }]);
    expect(seqs(box.model, D1)).toEqual([1, 2, 3]);
    t.socket.emit(push(wire(D1, 7, ANN)));
    held.resolve({ messages: [wire(D1, 4, ANN), wire(D1, 5, ANN), wire(D1, 6, ANN)], gone: [], more: false });
    await settle();
    expect(seqs(box.model, D1)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(box.model.conversations[D1].position).toBe(7);
  });

  it("gone (even repeated) removes the conversation; a later conversation event for it re-syncs", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box } = run(t);
    await settle();
    t.socket.emit({ type: "gone", id: G1 });
    t.socket.emit({ type: "gone", id: G1 });
    expect(box.model.conversations[G1]).toBeUndefined();
    expect(box.model.messages[G1]).toBeUndefined();
    const syncsBefore = t.log.filter((x) => x === "sync").length;
    t.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 3 }), group(G1, { lastSeq: 9 })], [...range(D1, 1, 3), ...range(G1, 8, 9)]);
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(t.log.filter((x) => x === "sync").length).toBe(syncsBefore + 1);
    expect(seqs(box.model, G1)).toEqual([8, 9]);
  });

  it("a message for an unknown conversation re-syncs", async () => {
    const t = fakeTransport({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 3 })], range(D1, 1, 3)) });
    const { box } = run(t);
    await settle();
    t.handlers.sync = twoChats;
    t.socket.emit(push(wire(G1, 6, ANN)));
    await settle();
    expect(t.log.filter((x) => x === "sync")).toHaveLength(2);
    expect(seqs(box.model, G1)).toEqual([1, 2, 3, 4, 5]);
  });

  it("a conversation event for a held conversation refetches only that conversation", async () => {
    const t = fakeTransport({ sync: twoChats });
    t.handlers.conversation = (id) => group(id, { title: "改名了", lastSeq: 5 });
    const { box } = run(t);
    await settle();
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(t.log.at(-1)).toEqual(["conversation", G1]);
    expect(t.log.filter((x) => x === "sync")).toHaveLength(1);
    expect(box.model.conversations[G1].title).toBe("改名了");
  });

  it("a seat change takes its new count on the same stay, a missed exit gets a fresh window", async () => {
    const entry = group(G1, { myRole: "observer", seatVersion: 1, joinedSeq: 0, lastSeq: 5, unread: 0, watchSeq: 5 });
    const t = fakeTransport({ sync: () => syncOf([entry], range(G1, 1, 5)) });
    const { box } = run(t);
    await settle();
    t.handlers.conversation = () => ({ ...entry, myRole: "speaker", seatVersion: 2, attentionAfterSeq: 4, unread: 1 });
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(box.model.conversations[G1]).toMatchObject({ unread: 1, watchSeq: 0, myRole: "speaker" });
    expect(seqs(box.model, G1)).toEqual([1, 2, 3, 4, 5]);
    const back = { ...entry, joinedSeq: 8, lastSeq: 9, watchSeq: 9 };
    t.handlers.conversation = () => back;
    t.handlers.sync = () => syncOf([back], [wire(G1, 9, ANN)]);
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(t.log.slice(-2)).toEqual([["conversation", G1], "sync"]);
    expect(seqs(box.model, G1)).toEqual([9]);
    expect(box.model.conversations[G1]).toMatchObject({ unread: 0, watchSeq: 9, myRole: "observer" });
  });

  it("leaving and rejoining while offline or across a live gap triggers sync and clears earlier drafts and failed sends", async () => {
    const startEntry = group(G1, { joinedSeq: 0, lastSeq: 5, readSeq: 5, unread: 0 });
    const t = fakeTransport({ sync: () => syncOf([startEntry], range(G1, 1, 5, [ANN, BO])) });
    const { box, timers } = run(t);
    await settle();
    // Offline leave and rejoin: the sync of the reconnect names the later stay.
    box.model = setDraft(box.model, G1, "offline draft");
    box.model = markFailed(markSending(box.model, { clientTxn: "off-fail", conversationId: G1, text: "offline fail", at: 1 }), "off-fail", { code: "network_error", reason: null });
    t.socket.drop(1006);
    const join1 = notice(G1, 9, "", { event: "member_joined", actorId: ANN, principalId: ME_ID });
    const back1 = group(G1, { joinedSeq: 8, attentionAfterSeq: 8, lastSeq: 9, readSeq: 8, unread: 0 });
    t.handlers.sync = () => syncOf([back1], [join1]);
    timers.advance(timers.delays()[0]);
    await settle();
    expect(box.model.conversations[G1]).toMatchObject({ joinedSeq: 8, position: 9 });
    expect(box.model.drafts[G1]).toBeUndefined();
    expect(box.model.pending["off-fail"]).toBeUndefined();

    // Live gap hitting another new stay (without a reconnect): catch-up sees the stay counter move and asks for sync.
    box.model = setDraft(box.model, G1, "gap draft");
    box.model = markFailed(markSending(box.model, { clientTxn: "gap-fail", conversationId: G1, text: "gap fail", at: 2 }), "gap-fail", { code: "network_error", reason: null });
    const join2 = notice(G1, 15, "", { event: "member_joined", actorId: ANN, principalId: ME_ID });
    const msg16 = wire(G1, 16, ANN);
    const back2 = group(G1, { joinedSeq: 14, attentionAfterSeq: 14, lastSeq: 16, readSeq: 14, unread: 1 });
    t.handlers.catchUp = () => ({ messages: [join2, msg16], gone: [], more: false });
    t.handlers.sync = () => syncOf([back2], [join2, msg16]);
    t.log.length = 0;
    t.socket.emit(push(msg16));
    await settle();
    expect(t.log).toEqual([["catchup", { [G1]: 9 }], "sync"]);
    expect(box.model.conversations[G1]).toMatchObject({ joinedSeq: 14, position: 16 });
    expect(box.model.drafts[G1]).toBeUndefined();
    expect(box.model.pending["gap-fail"]).toBeUndefined();
  });

  it("a member nobody has named yet falls back to a full sync", async () => {
    const t = fakeTransport({ sync: twoChats });
    const NEW = "00000000-0000-4000-8000-0000000000a9";
    t.handlers.conversation = (id) =>
      group(id, { members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: NEW, role: "speaker", isCreator: false }] });
    run(t);
    await settle();
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(t.log.slice(-2)).toEqual([["conversation", G1], "sync"]);
  });

  it("404 on the conversation refetch drops it without a full sync; other errors fall back to a full sync", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box } = run(t);
    await settle();
    t.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 3 })], range(D1, 1, 3));
    t.socket.emit({ type: "conversation", id: G1 }); // default handler answers 404
    await settle();
    expect(t.log.at(-1)).toEqual(["conversation", G1]);
    expect(t.log.filter((x) => x === "sync")).toHaveLength(1);
    expect(box.model.conversations[G1]).toBeUndefined();

    t.handlers.conversation = () => {
      throw apiError(503, "busy");
    };
    t.socket.emit({ type: "conversation", id: D1 });
    await settle();
    expect(t.log.slice(-2)).toEqual([["conversation", D1], "sync"]);
    expect(box.model.conversations[D1]).toBeDefined();
  });

  it("social refetches /api/social; read moves markers forward only", async () => {
    const t = fakeTransport({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 1, unread: 2, peerReadSeq: 1 })], range(D1, 1, 3)) });
    const { box } = run(t);
    await settle();
    t.handlers.social = () => ({ ...emptySocial(), friends: [{ id: ANN, handle: "ann", displayName: "小安" }] });
    t.socket.emit({ type: "social" });
    await settle();
    expect(box.model.social.friends).toHaveLength(1);
    t.socket.emit({ type: "read", conversationId: D1, principalId: ANN, seq: 3 });
    t.socket.emit({ type: "read", conversationId: D1, principalId: ANN, seq: 2 });
    expect(box.model.conversations[D1].peerReadSeq).toBe(3);
    t.socket.emit({ type: "read", conversationId: D1, principalId: ME_ID, seq: 3 });
    expect(box.model.conversations[D1]).toMatchObject({ readSeq: 3, unread: 0 });
  });
});

describe("reconnect", () => {
  it("on a non-4001 close: backoff, new socket, one sync, and nothing caught up where its window reaches what is held", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1006);
    t.handlers.sync = () => syncOf([direct(D1, ANN, { lastSeq: 32, readSeq: 4, unread: 28 })], range(D1, 3, 32));
    t.log.length = 0;
    timers.advance(timers.delays()[0]);
    await settle();
    expect(t.log).toEqual(["connect", "sync", "social"]);
    expect(box.model.conversations[G1]).toBeUndefined();
    expect(seqs(box.model, D1)).toEqual(Array.from({ length: 32 }, (_, i) => i + 1));
    expect(box.model.conversations[D1]).toMatchObject({ position: 32, readSeq: 4, unread: 28, hasOlder: false });
  });

  it("where more was said than the sync's window shows, that chat alone is caught up from its position, while more, and the sync read afresh", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1006);
    expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
    // (Two more are said between the first sync and the end of the catch-up: they are counted once, their pushes are duplicates.)
    const catchups = [
      { messages: range(D1, 4, 20), gone: [], more: true },
      { messages: range(D1, 21, 42), gone: [], more: false },
    ];
    t.handlers.catchUp = () => catchups.shift();
    const upTo = (last) => syncOf([direct(D1, ANN, { lastSeq: last, readSeq: 4, unread: last - 4, peerReadSeq: 6 }), group(G1, { lastSeq: 6, readSeq: 5, unread: 1 })], [...range(D1, last - 29, last), ...range(G1, 1, 6)]);
    const syncs = [upTo(40), upTo(42)];
    t.handlers.sync = () => syncs.shift();
    t.log.length = 0;
    timers.advance(timers.delays()[0]);
    await settle();
    t.socket.emit(push(wire(D1, 41, ANN)));
    expect(t.log).toEqual(["connect", "sync", ["catchup", { [D1]: 3 }], ["catchup", { [D1]: 20 }], "sync", "social"]);
    expect(seqs(box.model, D1)).toEqual(Array.from({ length: 42 }, (_, i) => i + 1));
    expect(box.model.conversations[D1]).toMatchObject({ position: 42, lastSeq: 42, readSeq: 4, unread: 38, peerReadSeq: 6 });
    expect(box.model.conversations[G1]).toMatchObject({ position: 6, unread: 1 });
  });

  it("a sync read before the catch-up undoes nothing of it: a chat I was removed from stays gone, a marker and a number stay the newest", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1006);
    // Between the first sync and the catch-up I read everything on another device and was removed from the group.
    const syncs = [
      syncOf([direct(D1, ANN, { lastSeq: 40, readSeq: 3, unread: 37 }), group(G1, { lastSeq: 40, readSeq: 5, unread: 35 })], [...range(D1, 11, 40), ...range(G1, 11, 40)]),
      syncOf([direct(D1, ANN, { lastSeq: 40, readSeq: 40, unread: 0 })], range(D1, 11, 40)),
    ];
    t.handlers.sync = () => syncs.shift();
    t.handlers.catchUp = () => ({ messages: range(D1, 4, 40), gone: [G1], more: false });
    t.log.length = 0;
    timers.advance(timers.delays()[0]);
    await settle();
    expect(t.log).toEqual(["connect", "sync", ["catchup", { [D1]: 3, [G1]: 5 }], "sync", "social"]);
    expect(Object.keys(box.model.conversations)).toEqual([D1]);
    expect(seqs(box.model, D1)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(box.model.conversations[D1]).toMatchObject({ readSeq: 40, unread: 0 });
  });

  it("of the sync read afresh nothing is applied when it is another account's", async () => {
    const t = fakeTransport({ sync: twoChats });
    const onAccountChanged = vi.fn();
    const { box, timers } = run(t, { accountId: ME_ID, onAccountChanged });
    await settle();
    t.socket.drop(1006);
    const behind = syncOf([direct(D1, ANN, { lastSeq: 40, readSeq: 3, unread: 37 })], range(D1, 11, 40));
    const syncs = [behind, { ...behind, me: { ...behind.me, id: BO } }];
    t.handlers.sync = () => syncs.shift();
    t.handlers.catchUp = () => ({ messages: range(D1, 4, 40), gone: [], more: false });
    timers.advance(timers.delays()[0]);
    await settle();
    expect(syncs).toEqual([]);
    expect(onAccountChanged.mock.calls).toEqual([[expect.objectContaining({ id: BO })]]);
    expect([box.model.me.id, Object.keys(box.model.conversations)]).toEqual([ME_ID, [D1, G1]]);
  });

  it("the sync is told whose lines are here, and asked for the others' newest alone", async () => {
    const asked = [];
    const t = fakeTransport({ sync: (held) => (asked.push(held), { ...syncOf([direct(D1, ANN, { lastSeq: 40 }), group(G1, { lastSeq: 5 })], [...range(D1, 40, 40), ...range(G1, 1, 5)]), short: [D1] }) });
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1006);
    timers.advance(timers.delays()[0]);
    await settle();
    expect(asked).toEqual([[], [G1]]);
    expect(box.model.conversations[D1].hasOlder).toBe(true);
  });

  it("a chat is behind only when a full window of the same stay starts after what is held", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box } = run(t);
    await settle();
    // Held: up to 3 of this chat. A whisper after the third message is brought by a window that holds the third.
    const behind = (from, count, over = {}) => behindSync(box.model, syncOf([direct(D1, ANN, { lastSeq: from + count - 1, ...over })], range(D1, from, from + count - 1)));
    expect(behind(3, SYNC_WINDOW)).toEqual([]);
    expect(behind(4, SYNC_WINDOW)).toEqual([D1]);
    expect(behind(4, SYNC_WINDOW - 1)).toEqual([]);
    expect(behind(5, SYNC_WINDOW - 1)).toEqual([D1]);
    box.model.conversations[D1].joinedSeq = 0;
    expect(behind(9, SYNC_WINDOW, { joinedSeq: 0 })).toEqual([D1]);
    expect(behind(9, SYNC_WINDOW, { joinedSeq: 8 })).toEqual([]);
    expect(behindSync(box.model, syncOf([direct("new", ANN, { lastSeq: 60 })], range("new", 31, 60)))).toEqual([]);
  });

  describe("a goodbye of the service", () => {
    const spread = async (reason, options) => {
      const t = fakeTransport({ sync: twoChats });
      const r = run(t, options);
      await settle();
      r.statuses.length = 0;
      t.log.length = 0;
      t.socket.drop(CLOSE_RESTARTING, reason);
      return { t, ...r };
    };

    it("spreads the return over the width it names, and shows no failed connection because of it", async () => {
      const turns = (inFront) => [0, 0.5, 1].map((at) => returnDelay("20000", inFront, () => at) - RETURN_MIN_MS);
      expect([turns(false), turns(true), RETURN_IN_FRONT]).toEqual([[0, 10_000, 20_000], [0, 2_000, 4_000], 1 / 5]);
      expect(returnDelay("99999999", false, () => 1)).toBe(RETURN_MIN_MS + RETURN_SPREAD_MAX_MS);
      expect((await spread("20000")).timers.delays()).toEqual([3_000]);
      const { t, timers, statuses } = await spread("20000", { inFront: () => false });
      expect(timers.delays()).toEqual([11_000]);
      timers.advance(10_999);
      await settle();
      expect(t.log).toEqual([]);
      timers.advance(1);
      await settle();
      expect(t.log).toEqual(["connect", "sync", "social"]);
      expect(statuses).toEqual(["connecting", "live"]);
    });

    it("gives no turn to a page where somebody waits for an answer: a message being sent, a reply queued or being written", async () => {
      const waits = async (change) => {
        const t = fakeTransport({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 3 }), agentConv(A1, AG1, { lastSeq: 1 }), group(G1, { lastSeq: 5 })], [...range(D1, 1, 3), ...range(A1, 1, 1), ...range(G1, 1, 5)], [...PRINCIPALS, agentPrincipal(AG1)]) });
        const { box, timers, statuses } = run(t);
        await settle();
        box.model = change(box.model);
        t.socket.drop(CLOSE_RESTARTING, "60000");
        return [statuses.at(-1), timers.delays()];
      };
      const noTurn = ["reconnecting", [backoffDelay(0, () => 0.5)]];
      const turn = ["connecting", [7_000]];
      const sending = (m) => markSending(m, { clientTxn: "t1", conversationId: D1, text: "hi", at: 0 });
      const replying = (status) => (m) => applyRun(m, A1, { id: "r1", status });
      const inGroup = (state) => (m) => ({ ...m, groupRuns: { [G1]: { [AG1]: { state } } } });
      for (const change of [sending, replying("queued"), replying("running"), inGroup("replying")]) expect(await waits(change)).toEqual(noTurn);
      const over = [(m) => m, (m) => markFailed(sending(m), "t1", apiError(422, "text_too_long")), replying("done"), (m) => markRunUnknown(replying("running")(m), A1), inGroup("unavailable")];
      for (const change of over) expect(await waits(change)).toEqual(turn);
    });

    it("is over at once when the person does something in the page; at any other time that does nothing", async () => {
      const { t, timers, engine } = await spread("60000");
      engine.wake();
      await settle();
      expect(t.log).toEqual(["connect", "sync", "social"]);
      expect(timers.pending()).toBe(0);
      engine.wake();
      t.socket.drop(1006);
      engine.wake();
      await settle();
      expect(t.log).toEqual(["connect", "sync", "social"]);
      expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
    });

    it("whose service is not back yet is an ordinary failure from the first try on", async () => {
      const { t, timers, statuses } = await spread("1000");
      t.handlers.ticket = () => {
        throw apiError(503, "busy");
      };
      timers.advance(timers.delays()[0]);
      await settle();
      expect(statuses).toEqual(["connecting", "reconnecting"]);
      expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
    });

    it("that names no width, or comes before anything was loaded, is a lost connection like any other", async () => {
      for (const reason of ["", "restart", "-5"]) {
        const { timers, statuses } = await spread(reason);
        expect(statuses).toEqual(["reconnecting"]);
        expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
      }
      const t = fakeTransport({ sync: () => deferred().promise });
      const { timers } = run(t);
      await settle();
      t.socket.drop(CLOSE_RESTARTING, "60000");
      expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
    });

    it("is still no failure when the browser says the network is back meanwhile: it connects at once, and a socket given up is one", async () => {
      const { t, statuses, engine } = await spread("60000");
      engine.drop(); // (no socket to give up)
      engine.request({ retryNow: true });
      await settle();
      expect([t.log, statuses]).toEqual([["connect", "sync", "social"], ["connecting", "live"]]);
      engine.drop();
      expect(statuses.at(-1)).toBe("reconnecting");
    });

    it("is forgotten by a pause: the resume connects, and nothing is waited for twice", async () => {
      const { t, timers, engine } = await spread("60000");
      engine.pause();
      engine.wake();
      await settle();
      expect([t.log, timers.pending()]).toEqual([[], 0]);
      engine.resume();
      await settle();
      expect(t.log).toEqual(["connect", "sync", "social"]);
    });
  });

  it("立即重试 (request {retryNow}) ends the back-off now: a new attempt at once, not after the delay; with nothing waiting it does nothing", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, timers, engine } = run(t);
    await settle();
    t.socket.drop(1006);
    expect(timers.pending()).toBe(1);
    t.log.length = 0;
    engine.request({ retryNow: true, sync: true });
    await settle();
    expect(t.log[0]).toBe("connect"); // (no waiting for the delay)
    expect(timers.pending()).toBe(0);
    expect(box.model.synced).toBe(true);
    t.log.length = 0;
    engine.request({ retryNow: true });
    await settle();
    expect(t.log).not.toContain("connect"); // (live: nothing to retry)
  });

  it("buffers pushes during the reconnect procedure and applies them after it", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { box, timers } = run(t);
    await settle();
    t.socket.drop(1011);
    const held = deferred();
    t.handlers.sync = () => held.promise;
    timers.advance(30_000);
    await settle();
    t.socket.emit(push(wire(D1, 4, ANN)));
    t.socket.emit(push(wire(D1, 5, ANN)));
    expect(seqs(box.model, D1)).toEqual([1, 2, 3]);
    held.resolve(syncOf([direct(D1, ANN, { lastSeq: 4 }), group(G1, { lastSeq: 5 })], [...range(D1, 1, 4), ...range(G1, 1, 5)]));
    await settle();
    expect(seqs(box.model, D1)).toEqual([1, 2, 3, 4, 5]);
    expect(box.model.conversations[D1].position).toBe(5);
    expect(t.log.filter((x) => Array.isArray(x) && x[0] === "catchup")).toHaveLength(0);
  });

  it("4001 calls onSignedOut once and never reconnects", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { timers, onSignedOut, statuses } = run(t);
    await settle();
    t.socket.drop(4001);
    expect(onSignedOut).toHaveBeenCalledTimes(1);
    expect(timers.pending()).toBe(0);
    timers.advance(120_000);
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(1);
    expect(statuses.at(-1)).toBe("signedOut");
  });

  it("close 4002 (a newer socket replaced this one) waits 60 s plus jitter before reconnecting", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { timers } = run(t, { random: () => 0.5 });
    await settle();
    t.socket.drop(4002);
    expect(timers.delays()).toEqual([60_000 + 15_000]);
    timers.advance(74_999);
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(1);
    timers.advance(1);
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(2);
    // other close codes keep the normal backoff
    t.socket.drop(1006);
    expect(timers.delays()).toEqual([backoffDelay(0, () => 0.5)]);
  });

  it("a page whose place a newer one took comes back at once when the person does something in it, and shows no failure", async () => {
    const t = fakeTransport({ sync: twoChats });
    const { timers, statuses, engine } = run(t);
    await settle();
    statuses.length = 0;
    t.socket.drop(4002);
    engine.wake();
    await settle();
    expect(t.log.filter((x) => x === "connect")).toHaveLength(2);
    expect([statuses, timers.pending()]).toEqual([["connecting", "live"], 0]);
  });

  it("401 from any request (ticket, sync) is a sign-out, not a reconnect", async () => {
    const t = fakeTransport({ ticket: () => {
      throw apiError(401, "unauthenticated");
    } });
    const a = run(t);
    await settle();
    expect(a.onSignedOut).toHaveBeenCalledTimes(1);
    expect(a.timers.pending()).toBe(0);

    const t2 = fakeTransport({ sync: () => {
      throw apiError(401, "unauthenticated");
    } });
    const b = run(t2);
    await settle();
    expect(b.onSignedOut).toHaveBeenCalledTimes(1);
    expect(b.timers.pending()).toBe(0);
    expect(t2.socket.closed).toBe(true);
  });

  it("other failures reconnect with growing backoff (1 s → 30 s, jitter) and reset after a stable connection", async () => {
    expect(backoffDelay(0, () => 0)).toBe(1000);
    expect(backoffDelay(0, () => 1)).toBe(2000);
    expect(backoffDelay(3, () => 0)).toBe(8000);
    expect(backoffDelay(10, () => 1)).toBe(30_000);
    expect(backoffDelay(10, () => 0)).toBe(15_000);

    const t = fakeTransport({ sync: () => {
      throw apiError(0, "network_error");
    } });
    const { timers } = run(t, { random: () => 0 });
    await settle();
    const seen = [];
    for (let i = 0; i < 6; i += 1) {
      seen.push(timers.delays()[0]);
      timers.advance(timers.delays()[0]);
      await settle();
    }
    expect(seen).toEqual([1000, 2000, 4000, 8000, 15_000, 15_000]);
    expect(t.log.filter((x) => x === "connect")).toHaveLength(7);
    expect(t.sockets.slice(0, -1).every((s) => s.closed)).toBe(true);

    t.handlers.sync = twoChats;
    timers.advance(timers.delays()[0]);
    await settle();
    timers.advance(60_000); // stays up
    t.socket.drop(1006);
    expect(timers.delays()).toEqual([1000]);
  });

  it("stop() closes the socket, cancels timers, ignores late answers, and a new start works", async () => {
    const t = fakeTransport({ sync: twoChats });
    const a = run(t);
    await settle();
    t.socket.drop(1006);
    expect(a.timers.pending()).toBe(1);
    a.engine.stop();
    expect(a.timers.pending()).toBe(0);

    const held = deferred();
    t.handlers.sync = () => held.promise;
    const b = run(t);
    await settle();
    b.engine.stop();
    expect(t.socket.closed).toBe(true);
    held.resolve(twoChats());
    await settle();
    expect(b.box.model.synced).toBe(false);
    expect(b.timers.pending()).toBe(0);

    t.handlers.sync = twoChats;
    const c = run(t);
    await settle();
    expect(c.box.model.synced).toBe(true);
  });

  it("a socket that fails to open is retried with backoff", async () => {
    const t = fakeTransport({ sync: twoChats });
    t.autoOpen = false;
    const { timers } = run(t);
    t.socket.fail(Object.assign(new Error("closed before open"), { code: 1006 }));
    await settle();
    expect(timers.pending()).toBe(1);
    t.autoOpen = true;
    timers.advance(timers.delays()[0]);
    await settle();
    expect(t.log).toEqual(["connect", "connect", "sync", "social"]);
  });
});

it("updating an old choice during a reply leaves its stream and group status alone", async () => {
  const offer = id => wire(id, 1, AG1, "选", { card: { closed: null } });
  const t = fakeTransport({ sync: () => syncOf([agentConv(A1, AG1, { lastSeq: 1 }), group(G1, { lastSeq: 1 })], [offer(A1), offer(G1)], [agentPrincipal()]) });
  const { box } = run(t);
  await settle();
  const delta = text => ({ conversationId: A1, runId: "r", text });
  box.model = applyRun(box.model, A1, { id: "r", status: "running", retryable: false });
  box.model = applyDelta(box.model, delta("a"));
  box.model = applyGroupRun(box.model, G1, AG1, { state: "replying" });
  for (const id of [A1, G1]) {
    t.socket.emit({ ...push({ ...offer(id), card: { closed: "answered", selected: 1 } }), cardUpdate: true });
    expect(box.model.messages[id][0].card.selected).toBe(1);
  }
  expect(box.model.groupRuns[G1][AG1].posted).not.toBe(true);
  expect(box.model.runs[A1].posted).not.toBe(true);
  expect(applyDelta(box.model, delta("b")).streams.r.text).toBe("ab");
  t.socket.emit(push(wire(A1, 2, AG1, "好")));
  expect(box.model.runs[A1].posted).toBe(true);
});

it("a removal missed offline clears the held copy from the sync's list, without reading messages one by one", async () => {
  const room = group(G1, { lastSeq: 31, readSeq: 31 });
  const recent = wire(G1, 1, ANN, "needle", { createdAt: new Date(0).toISOString() });
  const latest = range(G1, 2, 31);
  const t = fakeTransport({ sync: () => syncOf([room], [recent, ...latest]) });
  const { box, timers } = run(t);
  await settle();
  box.model.windows[G1] = { messages: [recent] };
  t.handlers.sync = () => ({ ...syncOf([room], latest), removed: [{ conversationId: G1, seq: 1, recalled: true }, { conversationId: G1, seq: 2 }, { conversationId: "unknown", seq: 9 }] });
  t.socket.drop(1006);
  timers.advance(timers.delays()[0]);
  await settle();
  expect(box.model.messages[G1][0]).toMatchObject({ seq: 1, removed: true, recalled: true, text: "" });
  expect(box.model.messages[G1][1]).toMatchObject({ seq: 2, removed: true, text: "" });
  expect(box.model.messages[G1][1].recalled).toBeUndefined();
  expect(box.model.windows[G1].messages[0]).toMatchObject({ removed: true, recalled: true, text: "" });
  expect(t.agentLog.filter(([kind]) => kind === "message")).toEqual([]);
});

it("reconnecting refreshes old and detached polls once in each group, including closed results", async () => {
  const ids = [G1, "second"];
  const rooms = ids.map(id => group(id, { lastSeq: 40 }));
  const poll = (id, seq, version) => wire(id, seq, AG1, "", { card: { mode: "vote", version, closed: seq === 2 || version > 1 ? "time" : null } });
  const t = fakeTransport({
    sync: () => syncOf(rooms, ids.flatMap(id => [poll(id, 1, 1), ...range(id, 2, 40)])),
    message: (id, seq) => ({ message: poll(id, seq, 2), principals: {} }),
  });
  const { box, timers } = run(t);
  await settle();
  box.model.windows[G1] = { messages: [poll(G1, 1, 1), poll(G1, 2, 1)] };
  t.handlers.sync = () => syncOf(rooms, ids.flatMap(id => range(id, 11, 40)));
  t.socket.drop(1006);
  timers.advance(timers.delays()[0]);
  await settle();
  for (const id of ids) expect(box.model.messages[id][0].card).toMatchObject({ version: 2, closed: "time" });
  expect(box.model.windows[G1].messages.map(m => m.card.version)).toEqual([2,2]);
  expect(t.agentLog.filter(([kind]) => kind === "message")).toHaveLength(3);
});

it("the settings of a chat change while what its Agent said becomes the answer: it is one unread line, whether or not the service had counted it", async () => {
  for (const counted of [0, 1]) {
    const chat = (over) => agentConv(A1, AG1, { lastSeq: 2, readSeq: 2, ...over });
    const t = fakeTransport({ sync: () => syncOf([chat()], range(A1, 1, 2), [...PRINCIPALS, agentPrincipal(AG1)]) });
    const { box } = run(t);
    await settle();
    t.socket.emit(push(wire(A1, 3, AG1, "好的，我来定。", { ack: true })));
    expect(box.model.conversations[A1].unread).toBe(0);
    t.handlers.conversation = () => chat({ lastSeq: 3, muted: true, seatVersion: 2, unread: counted });
    t.socket.emit({ type: "conversation", id: A1 });
    t.socket.emit(push(wire(A1, 3, AG1, "好的，我来定。")));
    await settle();
    expect(box.model.conversations[A1]).toMatchObject({ unread: 1, muted: true });
    expect(box.model.messages[A1].at(-1).ack).toBeUndefined();
    // Asked for the settings alone: every line there is to count is held here.
    expect(t.log.filter((e) => e[0] === "conversation")).toHaveLength(1);
  }
});

it("words said before a tool that became the answer while this client was away are read again, however far back they are", async () => {
  const t = fakeTransport({ sync: () => syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [...range(A1, 1, 2), wire(A1, 3, AG1, "好的，我来定。", { ack: true })]) });
  const { box, timers } = run(t);
  await settle();
  expect(box.model.messages[A1].at(-1).ack).toBe(true);
  // Forty more came meanwhile, a later answer of the Agent's among them: the page read on the way back does not reach the third.
  const later = [...range(A1, 4, 42, [ME_ID]), wire(A1, 43, AG1, "后来的回答")];
  const entry = agentConv(A1, AG1, { lastSeq: 43, readSeq: 43 });
  t.handlers.catchUp = () => ({ messages: later, gone: [], more: false });
  t.handlers.sync = () => syncOf([entry], later.slice(-30));
  t.handlers.conversation = () => entry;
  t.handlers.message = (id, seq) => ({ message: wire(id, seq, AG1, "好的，我来定。"), principals: {} });
  t.socket.drop(1006);
  timers.advance(timers.delays()[0]);
  await settle();
  expect(box.model.messages[A1]).toHaveLength(43);
  expect(box.model.messages[A1][2]).toMatchObject({ seq: 3, text: "好的，我来定。" });
  expect(box.model.messages[A1][2].ack).toBeUndefined();
  expect(t.agentLog.filter(([kind]) => kind === "message")).toHaveLength(1);
  expect(box.model.conversations[A1].unread).toBe(0);
});

it("refreshes another group's poll while the first group keeps failing", async () => {
  const ids = [G1, "second"];
  const poll = (id, version) => wire(id, 1, AG1, "", { card: { mode: "vote", version } });
  let failed = 0;
  const t = fakeTransport({
    sync: () => syncOf(ids.map(id => group(id, { lastSeq: 1 })), ids.map(id => poll(id, 1))),
    message: id => {
      if (id === G1 && ++failed <= 2) throw apiError(429, "rate_limited");
      return { message: poll(id, 2), principals: {} };
    },
  });
  const { box, timers } = run(t);
  await settle();
  t.socket.drop(1006);
  timers.advance(timers.delays()[0]);
  await settle();
  expect(box.model.messages[G1][0].card.version).toBe(1);
  expect(box.model.messages.second[0].card.version).toBe(2);
  for (let i = 0; i < 2; i++) {
    timers.advance(60_000);
    await settle();
  }
  expect(box.model.messages[G1][0].card.version).toBe(2);
  expect(t.agentLog.filter(([kind]) => kind === "message").length).toBe(4);
});

it("a rate limit on reconnect defers the poll refresh without losing it or blocking the chat", async () => {
  const poll = version => wire(G1, 1, AG1, "", { card: { mode: "signup", version } });
  const t = fakeTransport({
    sync: () => syncOf([group(G1, { lastSeq: 1 })], [poll(1)]),
    message: () => { throw apiError(429, "rate_limited"); },
  });
  const { box, timers, statuses } = run(t);
  await settle();
  t.socket.drop(1006);
  timers.advance(timers.delays()[0]);
  await settle();
  expect(statuses.at(-1)).toBe("live");
  t.handlers.message = () => ({ message: poll(2), principals: {} });
  timers.advance(60_000);
  await settle();
  expect(box.model.messages[G1][0].card.version).toBe(2);
});
