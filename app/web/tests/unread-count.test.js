// The number on a chat is the number of lines in it I have not read: whatever is taken back, and wherever and however far it was read.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createActions } from "../src/data/actions.js";
import { applyConversation, applyMessageUpdate, applySync, initial, markReadDone, markReading, SYNC_WINDOW } from "../src/data/model.js";
import { start } from "../src/data/sync.js";
import { A1, AG1, agentConv, agentPrincipal, ANN, apiError, BO, D1, deferred, direct, fakeTimers, fakeTransport, G1, group, ME_ID, PRINCIPALS, settle, syncOf, wire } from "./fixtures.js";

const KINDS = [
  ["a chat of two", D1, [ANN], (fields) => direct(D1, ANN, fields)],
  ["a group", G1, [ANN, BO], (fields) => group(G1, fields)],
  ["an Agent's own chat", A1, [AG1], (fields) => agentConv(A1, AG1, fields)],
];

let engines = [];
afterEach(() => {
  for (const e of engines) e.stop();
  engines = [];
});

/** A chat as the service has it: what was said in it, what of that was taken back, how far I read. Every answer is made from that. */
function chatOf(id, senders, entryOf, { said, read, fields = {} }) {
  const chat = {
    removed: new Map(),
    read,
    lines: [],
    say(extra = {}) {
      const seq = chat.lines.length + 1;
      chat.lines.push(wire(id, seq, senders[seq % senders.length], `m${seq}`, extra));
      return chat.lines.at(-1);
    },
    now: () => chat.lines.map((m) => (chat.removed.has(m.seq) ? { ...m, text: "", removed: true, ...chat.removed.get(m.seq) } : m)),
    unread: () => chat.now().filter((m) => m.seq > chat.read && !m.removed && m.senderId !== ME_ID),
    entry: () => entryOf({
      lastSeq: chat.lines.length, readSeq: chat.read, unread: chat.unread().length, ...fields,
      ...(fields.muted ? { unreadMentions: chat.unread().filter((m) => m.mentions?.some((call) => call.id === ME_ID)).length } : {}),
    }),
    sync: () => ({
      ...syncOf([chat.entry()], chat.now().slice(-SYNC_WINDOW), [...PRINCIPALS, agentPrincipal()]),
      removed: [...chat.removed].map(([seq, how]) => ({ conversationId: id, seq, ...how })),
    }),
    /** Taken back by its sender (or by an operator): the service's word, and the event that tells it. */
    takeBack(seq, how = { recalled: true }) {
      chat.removed.set(seq, how);
      return { type: "removed", conversationId: id, seq, ...how };
    },
    readTo(seq) {
      chat.read = Math.max(chat.read, seq);
      return { type: "read", conversationId: id, principalId: ME_ID, seq };
    },
  };
  for (let i = 0; i < said; i += 1) chat.say(fields.calls?.includes(i + 1) ? { mentions: [{ id: ME_ID, start: 0, length: 1 }] } : {});
  return chat;
}

async function opened(chat) {
  const t = fakeTransport({
    sync: () => chat.sync(),
    conversation: () => chat.entry(),
    catchUp: (positions) => ({ messages: chat.now().filter((m) => m.seq > Object.values(positions)[0]), gone: [], more: false }),
  });
  const box = { model: initial() };
  const timers = fakeTimers();
  const store = { getModel: () => box.model, setModel: (m) => { box.model = m; } };
  const engine = start(t, { ...store, timers, now: timers.now, random: () => 0.5, onSignedOut: vi.fn(), onStatus: vi.fn() });
  engines.push(engine);
  await settle();
  const asked = () => t.log.filter((x) => Array.isArray(x) && x[0] === "conversation").length;
  return { t, box, timers, store, engine, asked, shown: (id) => box.model.conversations[id].unread };
}

describe.each(KINDS)("%s", (_name, id, senders, entryOf) => {
  const made = (options) => chatOf(id, senders, entryOf, options);

  it("a line taken back is not counted, whoever took it, held or far above what is held", async () => {
    for (const how of [{ recalled: true }, {}]) {
      const chat = made({ said: 60, read: 10 });
      const { t, shown } = await opened(chat);
      expect(shown(id)).toBe(50);
      for (const seq of [55, 12, 60]) {
        t.socket.emit(chat.takeBack(seq, how));
        // Told twice, it is still one line.
        t.socket.emit(chat.takeBack(seq, how));
        await settle();
        expect(shown(id)).toBe(chat.unread().length);
      }
      expect(shown(id)).toBe(47);
    }
  });

  it("read half way on another device, the number falls to the lines after it", async () => {
    const chat = made({ said: 100, read: 0 });
    const { t, shown, asked } = await opened(chat);
    expect(shown(id)).toBe(100);
    t.socket.emit(chat.readTo(40)); // before what is held here
    await settle();
    expect(shown(id)).toBe(60);
    expect(asked()).toBe(1);
    t.socket.emit(chat.readTo(80)); // within it: nothing to ask
    expect(shown(id)).toBe(20);
    t.socket.emit(chat.readTo(100));
    expect(shown(id)).toBe(0);
    await settle();
    expect(shown(id)).toBe(0);
    expect(asked()).toBe(1);
  });

  it("a page the service sent short of a notice nobody is shown any more is not taken for all there is", async () => {
    const chat = made({ said: 60, read: 10 });
    const { t, timers, shown } = await opened(chat);
    t.socket.drop(1006);
    const whole = chat.sync;
    chat.sync = () => ({ ...whole(), messages: whole().messages.filter((m) => m.seq !== 45) });
    timers.advance(timers.delays()[0]);
    await settle();
    t.socket.emit(chat.takeBack(50));
    await settle();
    expect(shown(id)).toBe(49);
  });
  it("several come while the page is hidden and one is taken back before anybody looks: the others are counted", async () => {
    const chat = made({ said: 40, read: 40 });
    const { t, shown, asked } = await opened(chat);
    for (let i = 0; i < 4; i += 1) t.socket.emit({ type: "message", message: chat.say() });
    t.socket.emit(chat.takeBack(42));
    expect(shown(id)).toBe(3);
    await settle();
    expect(shown(id)).toBe(3);
    expect(asked()).toBe(0);
  });

  it("the same with the connection lost and made again meanwhile, however much was said after", async () => {
    for (const more of [2, 40]) {
      const chat = made({ said: 40, read: 40 });
      const { t, timers, shown } = await opened(chat);
      for (let i = 0; i < 3; i += 1) t.socket.emit({ type: "message", message: chat.say() });
      expect(shown(id)).toBe(3);
      t.socket.drop(1006);
      chat.takeBack(42);
      for (let i = 0; i < more; i += 1) chat.say();
      timers.advance(timers.delays()[0]);
      await settle();
      expect(shown(id)).toBe(2 + more);
    }
  });

  it("taken back while the page is reading where it stands: the answer may have it or not, the number does not", async () => {
    for (const before of [true, false]) {
      const chat = made({ said: 60, read: 10 });
      const { t, timers, shown } = await opened(chat);
      t.socket.drop(1006);
      const held = deferred();
      const old = chat.sync();
      t.handlers.sync = () => held.promise;
      timers.advance(timers.delays()[0]);
      await settle();
      t.socket.emit(chat.takeBack(50));
      held.resolve(before ? old : chat.sync());
      await settle();
      expect(shown(id)).toBe(49);
    }
  });

  it("a read that fails brings back every line, those above what is held too; one taken back meanwhile stays away", async () => {
    const chat = made({ said: 60, read: 10 });
    const { t, box, timers, store, engine, shown } = await opened(chat);
    const answer = deferred();
    const { actions } = createActions({ api: { markRead: () => answer.promise }, ...store, request: engine.request, epoch: () => 1, now: timers.now, signedOut: vi.fn(), timers });
    const reading = actions.markRead(id);
    expect(shown(id)).toBe(0);
    t.socket.emit(chat.takeBack(58));
    expect(shown(id)).toBe(0);
    answer.reject(apiError(503, "busy"));
    await reading;
    await settle();
    expect(box.model.conversations[id].readSeq).toBe(10);
    expect(shown(id)).toBe(49);
  });

  it("a line taken back while this page was away is not counted either when a read of mine was still on its way", async () => {
    const chat = made({ said: 31, read: 30 });
    const { t, box, shown } = await opened(chat);
    box.model = markReading(box.model, id, 31);
    t.socket.emit({ type: "message", message: chat.say() });
    await settle();
    chat.takeBack(32);
    for (let i = 0; i < SYNC_WINDOW; i += 1) chat.say();
    box.model = applySync(box.model, chat.sync());
    chat.readTo(31);
    expect(shown(id)).toBe(chat.unread().length);
    box.model = markReadDone(box.model, id, 31);
    expect(shown(id)).toBe(chat.unread().length);
  });

  it("an answer about the chat from before a line was taken back does not bring that line's number back", async () => {
    const chat = made({ said: 3, read: 2 });
    const { t, box, shown } = await opened(chat);
    const before = chat.entry();
    t.socket.emit(chat.takeBack(3));
    await settle();
    box.model = applyConversation(box.model, before);
    expect(shown(id)).toBe(0);
  });

  it("muted, it is only the lines that call me that are wanted: they follow the same two rules", async () => {
    const chat = made({ said: 60, read: 5, fields: { muted: true, calls: [8, 20, 40, 50] } });
    const { t, box } = await opened(chat);
    const calls = () => box.model.conversations[id].unreadMentions;
    expect(calls()).toBe(4);
    t.socket.emit(chat.readTo(10));
    await settle();
    expect(calls()).toBe(3);
    t.socket.emit(chat.takeBack(20));
    await settle();
    expect(calls()).toBe(2);
    t.socket.emit(chat.takeBack(50));
    await settle();
    expect(calls()).toBe(1);
  });
});

it("what an Agent said ahead of its tools and turned out to be its answer stays the answer, and unread, when an older copy of it comes", async () => {
  const chat = chatOf(A1, [AG1], (fields) => agentConv(A1, AG1, fields), { said: 3, read: 2 });
  const { box, shown } = await opened(chat);
  const answer = chat.now().at(-1);
  box.model = applyMessageUpdate(box.model, { ...answer, ack: true });
  expect(box.model.messages[A1].at(-1).ack).toBeUndefined();
  box.model = markReadDone(markReading(box.model, A1, 2), A1, 2);
  expect(shown(A1)).toBe(1);
});

it.each([[12, 10, 0], [60, 58, 0], [60, 5, 1]])("a group I only watch (%i lines, %i read) keeps its mark while anything unread stands in it, and loses it when what set it was all taken back", async (said, read, asks) => {
  const mark = (chat) => ({ myRole: "observer", unread: 0, watchSeq: chat.unread().at(-1)?.seq ?? 0 });
  const chat = chatOf(G1, [ANN, BO], (fields) => group(G1, { ...fields, ...mark(chat) }), { said, read });
  const { t, box, asked } = await opened(chat);
  const seen = () => box.model.conversations[G1].watchSeq > box.model.conversations[G1].readSeq;
  expect(seen()).toBe(true);
  // From the newest down: where only the last lines are unread the mark goes with them, and where older ones are it stays.
  for (let seq = said; seq > said - 30 && seq > read; seq -= 1) {
    t.socket.emit(chat.takeBack(seq));
    await settle();
    expect(seen()).toBe(chat.unread().length > 0);
  }
  expect(asked()).toBe(asks);
});