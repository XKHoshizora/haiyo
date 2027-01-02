// 清空聊天记录: what was said up to where I cleared a chat is gone from every page of mine, and no answer that was on its way brings it back.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createActions } from "../src/data/actions.js";
import * as M from "../src/data/model.js";
import { start } from "../src/data/sync.js";
import { toView } from "../src/data/viewmodel.js";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, PRINCIPALS, agentConv, agentPrincipal, apiError, at, deferred, direct, fakeTimers, fakeTransport, group, notice, range, runOf, settle, syncOf, wire } from "./fixtures.js";

const NOW = Date.parse(at(50));
const seqs = (state, id) => (state.messages[id] ?? []).map((m) => m.seq);
const everyone = [...PRINCIPALS, agentPrincipal()];
const load = (conversations, messages, more = {}) => M.applySync(M.initial(), { ...syncOf(conversations, messages, everyone), ...more });
/** The chat with 小安: 40 lines, its newest 30 held, 5 of them unread. */
const chat = (fields = {}) => load([direct(D1, ANN, { lastSeq: 40, readSeq: 35, unread: 5, peerReadSeq: 38, ...fields })], range(D1, 11, 40));
const whisper = (id, conversationId, afterSeq, fields = {}) => ({
  id, conversationId, agentId: AG1, afterSeq, kind: "quota", text: id, actions: ["dismiss"], status: "open", createdAt: at(afterSeq), revision: 1, ...fields,
});

describe("what is held", () => {
  it("goes up to the seq: nothing older is left to load, nothing is unread, and what comes next follows", () => {
    let s = M.applyCleared(chat({ markedUnread: true }), D1, 40);
    expect(seqs(s, D1)).toEqual([]);
    expect(s.conversations[D1]).toMatchObject({ clearedSeq: 40, position: 40, hasOlder: false, unread: 0, markedUnread: false, readSeq: 35, peerReadSeq: 38 });
    expect(s.conversations[D1].recount).toBeUndefined();
    s = M.applyMessage(s, wire(D1, 41, ANN)).state;
    expect([seqs(s, D1), s.conversations[D1].unread]).toEqual([[41], 1]);
  });

  it("what was said after the seq stays, with its number, whatever came in between", () => {
    const s = M.applyCleared(chat(), D1, 37);
    expect([seqs(s, D1), s.conversations[D1].unread, s.conversations[D1].hasOlder]).toEqual([[38, 39, 40], 3, false]);
    // Further back than what is held here: the lines between are still there to load.
    const far = M.applyCleared(chat(), D1, 5);
    expect([seqs(far, D1)[0], far.conversations[D1].hasOlder]).toEqual([11, true]);
    expect(M.applyCleared(chat(), D1, 10).conversations[D1].hasOlder).toBe(false);
  });

  it("goes further with a later clearing, and never back", () => {
    const s = M.applyCleared(chat(), D1, 37);
    expect(M.applyCleared(s, D1, 20)).toBe(s);
    expect(M.applyCleared(s, D1, 37)).toBe(s);
    expect(seqs(M.applyCleared(s, D1, 39), D1)).toEqual([40]);
    expect(M.applyCleared(s, "nowhere", 9)).toBe(s);
  });

  it("the chat's own settings, its 群公告, the words being written and the messages not sent stay", () => {
    const words = { muted: true, pinned: true, notice: { seq: 12, text: "周六见", at: at(12), seen: false } };
    let s = load([group(G1, { lastSeq: 20, readSeq: 20, ...words })], range(G1, 1, 20, [ANN, BO]));
    s = M.setDraft(s, G1, "写到一半");
    s = M.markSending(s, { clientTxn: "going", conversationId: G1, text: "在路上", at: 1 });
    s = M.markFailed(M.markSending(s, { clientTxn: "kept", conversationId: G1, text: "没发出去", replyToSeq: 12, at: 2 }), "kept", { code: "network_error" });
    const after = M.applyCleared(M.setStagedQuote(s, G1, 15), G1, 20);
    expect(after.conversations[G1]).toMatchObject(words);
    expect(after.drafts[G1]).toEqual(s.drafts[G1]);
    expect(after.stays).toBe(s.stays);
    // What they answered is out of my sight: they go without it, where the service would refuse the whole message.
    expect(after.pending).toEqual({ ...s.pending, kept: { ...s.pending.kept, replyToSeq: null } });
    expect(M.stagedOf(after, G1).quote).toBeNull();
  });

  it("a quote of it reads as one of a message from before I joined, and a picture no longer leads to it", () => {
    const quoting = (seq, of) => wire(D1, seq, ANN, "看这个", { replyTo: { seq: of, visible: true, senderId: ANN, text: `m${of}`, kind: "text" } });
    const drawn = wire(D1, 40, ANN, "", { attachment: { id: "p", name: "p.png", size: 1, inline: true, mime: "image/png", from: [{ id: "a", seq: 12 }, { id: "b", seq: 38 }] } });
    const s = M.applyCleared(load([direct(D1, ANN, { lastSeq: 40, readSeq: 40 })], [...range(D1, 11, 37), quoting(38, 20), quoting(39, 38), drawn]), D1, 37);
    const [first, second, third] = s.messages[D1];
    expect(first.replyTo).toEqual({ seq: 20, visible: false });
    expect(second.replyTo).toMatchObject({ seq: 38, visible: true });
    expect(third.attachment.from).toEqual([{ id: "b", seq: 38 }]);
  });

  it("the lines around a search hit go with it, those after the seq stay", () => {
    const page = (from, to) => ({ messages: range(D1, from, to), nextBefore: from });
    const long = load([direct(D1, ANN, { lastSeq: 200, readSeq: 200 })], range(D1, 171, 200));
    const s = M.openWindow(long, D1, page(50, 90), { focusSeq: 60, n: 1 });
    expect(M.applyCleared(s, D1, 120).windows[D1]).toBeUndefined();
    const left = M.applyCleared(s, D1, 80);
    expect(left.windows[D1].messages.map((m) => m.seq)).toEqual(range(D1, 81, 90).map((m) => m.seq));
    expect([left.windows[D1].hasOlder, left.conversations[D1].hasOlder]).toEqual([false, true]);
  });

  it("the private lines from before go; those after a later message stay, and those that came since under the last line cleared", () => {
    const all = M.applyWhispers(load([agentConv(A1, AG1, { lastSeq: 6, readSeq: 6 })], range(A1, 1, 6, [AG1])), [
      whisper("old", A1, 2), whisper("last", A1, 4), whisper("since", A1, 4, { createdAt: at(20) }), whisper("new", A1, 5),
    ]);
    const held = (state) => Object.keys(state.whispers[A1] ?? {});
    const s = M.applyCleared(all, A1, 4, at(10));
    expect(held(s)).toEqual(["since", "new"]);
    // (One of them told again, or on its way: it stays gone. One that is only now made is there.)
    expect(held(M.applyWhisper(s, whisper("old", A1, 2, { revision: 9 })))).toEqual(["since", "new"]);
    expect(held(M.applyWhisper(s, whisper("later", A1, 4, { createdAt: at(30) })))).toEqual(["since", "new", "later"]);
    // Cleared again with nothing said in between, those go too. What had heard less, or is from before, changes nothing.
    expect(held(M.applyCleared(s, A1, 4, at(25)))).toEqual(["new"]);
    for (const [seq, time] of [[3, at(40)], [4, at(9)], [4, undefined]]) expect(M.applyCleared(s, A1, seq, time)).toBe(s);
    // Without a word of when, none is taken for one from before.
    expect(held(M.applyCleared(all, A1, 4))).toEqual(["old", "last", "since", "new"]);
    expect(M.applyCleared(s, A1, 6, at(30)).whispers[A1]).toBeUndefined();
  });

  it("where nothing was ever said, a private line goes all the same, and one made since is there", () => {
    const entry = (fields) => agentConv(A1, AG1, { lastSeq: 0, readSeq: 0, ...fields });
    const held = (state) => Object.keys(state.whispers?.[A1] ?? {});
    const before = M.applyWhispers(load([entry()], []), [whisper("old", A1, 0, { createdAt: at(1) })]);
    for (const s of [M.applyCleared(before, A1, 0, at(10)), M.applyConversation(before, entry({ clearedSeq: 0, clearedAt: at(10) }))]) {
      expect(held(s)).toEqual([]);
      expect(held(M.applyWhisper(s, whisper("since", A1, 0, { createdAt: at(20) })))).toEqual(["since"]);
      expect(M.applyCleared(s, A1, 0, at(9))).toBe(s);
      expect(M.applyConversation(s, entry()).conversations[A1]).toMatchObject({ clearedSeq: 0, clearedAt: at(10) });
      expect(seqs(M.applyMessage(s, wire(A1, 1, AG1)).state, A1)).toEqual([1]);
    }
  });

  it("the time comes with the chat's entry, with a sync and with a catch-up, whichever goes further", () => {
    const entry = (fields) => agentConv(A1, AG1, { lastSeq: 4, readSeq: 4, ...fields });
    const held = (state) => Object.keys(state.whispers?.[A1] ?? {});
    const before = M.applyWhispers(load([entry()], range(A1, 1, 4, [AG1])), [whisper("old", A1, 4), whisper("since", A1, 4, { createdAt: at(20) })]);
    const told = { clearedSeq: 4, clearedAt: at(10), clearedNewestAt: at(4) };
    const ways = [
      M.applyConversation(before, entry(told)),
      M.applySync(before, { ...syncOf([entry(told)], [], everyone), whispers: [whisper("since", A1, 4, { createdAt: at(20) })] }),
      M.applyCatchup(before, { messages: [], gone: [], more: false, cleared: { [A1]: { seq: 4, at: at(10) } } }).state,
    ];
    for (const s of ways) expect([held(s), s.conversations[A1].clearedSeq, s.conversations[A1].clearedAt]).toEqual([["since"], 4, at(10)]);
    const again = M.applyConversation(ways[0], entry({ ...told, clearedAt: at(25) }));
    expect([held(again), again.conversations[A1].clearedAt]).toEqual([[], at(25)]);
    expect(M.applyConversation(again, entry(told)).conversations[A1].clearedAt).toBe(at(25));
  });

  it("a chat kept off the list stays off it, one that came back stays on it", () => {
    const off = (s) => M.isOffList(s.conversations[D1], s.messages[D1], s);
    const back = chat({ hiddenSeq: 38 });
    expect([off(back), off(M.applyCleared(back, D1, 40))]).toEqual([false, false]);
    const hidden = chat({ hiddenSeq: 40 });
    expect([off(hidden), off(M.applyCleared(hidden, D1, 40))]).toEqual([true, true]);
  });

  it("the mark of a group I only watch goes with what set it", () => {
    const watched = () => load([group(G1, { myRole: "observer", lastSeq: 8, readSeq: 2, unread: 0, watchSeq: 7 })], range(G1, 1, 8, [ANN, BO]));
    expect(M.applyCleared(watched(), G1, 7).conversations[G1].watchSeq).toBe(0);
    expect(M.applyCleared(watched(), G1, 6).conversations[G1].watchSeq).toBe(7);
  });
});

describe("a reply of an Agent", () => {
  const talk = () => load([agentConv(A1, AG1, { lastSeq: 4, readSeq: 4 })], range(A1, 1, 4, [ME_ID]));

  it("being written keeps its line and its words", () => {
    let s = M.applyRun(talk(), A1, runOf("r1", "running"), { after: 4 });
    s = M.applyDelta(s, { conversationId: A1, runId: "r1", text: "正在写" });
    const after = M.applyCleared(s, A1, 4);
    expect([after.runs, after.streams]).toEqual([s.runs, s.streams]);
    const v = toView(after, { now: NOW }).convs[A1];
    expect([v.run.status, v.stream.text]).toEqual(["running", "正在写"]);
  });

  it("that failed or was stopped goes with what it was to answer, and not with what was said before that", () => {
    const run = runOf("r1", "failed", { retryable: true, error: "model_error" });
    const failed = M.applyRun(talk(), A1, run, { since: 4, after: 4 });
    expect(M.applyCleared(failed, A1, 3).runs[A1]).toMatchObject({ id: "r1", status: "failed" });
    const gone = M.applyCleared(failed, A1, 4);
    expect(gone.runs[A1]).toBeNull();
    // (It is not put away for good, as with its ×: it may have failed since, which the service, asked again, says.)
    expect(M.applyRun(gone, A1, run, { ordered: false }).runs[A1]).toMatchObject({ id: "r1", status: "failed" });
    const stopped = M.applyRun(M.applyRun(talk(), A1, runOf("r1", "running"), { after: 4 }), A1, runOf("r1", "stopped"), { after: 4 });
    expect(toView(stopped, { now: NOW }).convs[A1].stopped).toEqual([AG1]);
    expect(toView(M.applyCleared(stopped, A1, 4), { now: NOW }).convs[A1].stopped).toEqual([]);
  });

  it("in a group: one being written stays, one that failed or could not reply goes", () => {
    const AG3 = "00000000-0000-4000-8000-0000000000b3";
    const members = [ME_ID, ANN, AG1, BO, AG3].map((id) => ({ id, role: "speaker", isCreator: id === ME_ID }));
    const mine = [agentPrincipal(AG1), agentPrincipal(AG3, "third", "三号")].map((p) => ({ ...p, ownerId: ME_ID }));
    let s = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 4, readSeq: 4, members })], range(G1, 1, 4), [...PRINCIPALS, ...mine]));
    s = M.applyGroupRun(s, G1, AG1, { run: runOf("g1", "failed") });
    s = M.applyGroupRun(s, G1, BO, { state: "unavailable" });
    s = M.applyGroupRun(s, G1, AG3, { run: runOf("g3", "running") });
    expect(toView(s, { now: NOW }).convs[G1].agentRuns).toHaveLength(3);
    const after = M.applyCleared(s, G1, 4);
    expect(toView(after, { now: NOW }).convs[G1].agentRuns.map((r) => r.agentId)).toEqual([AG3]);
    // (Put away here alone: what the service says of a later reply is shown as ever.)
    expect(toView(M.applyGroupRun(after, G1, AG1, { run: runOf("g1", "failed") }), { now: NOW }).convs[G1].agentRuns).toHaveLength(2);
  });

  it("the line of what was tidied shows once it lies after what I cleared", () => {
    const s = M.applyCleared(load([agentConv(A1, AG1, { lastSeq: 4, readSeq: 4, gistAt: 2 })], range(A1, 1, 4, [ME_ID])), A1, 4);
    expect(toView(s, { now: NOW }).convs[A1].gistAt).toBeUndefined();
    const later = M.applyConversation(M.applyMessage(s, wire(A1, 5, ME_ID)).state, agentConv(A1, AG1, { lastSeq: 5, readSeq: 5, gistAt: 5, clearedSeq: 4, clearedNewestAt: at(4) }));
    expect(toView(later, { now: NOW }).convs[A1].gistAt).toBe(5);
  });
});

describe("the news from another device of mine", () => {
  const entry = (fields = {}) => direct(D1, ANN, { lastSeq: 40, readSeq: 35, unread: 0, clearedSeq: 40, clearedAt: at(41), clearedNewestAt: at(40), ...fields });

  it("comes with the chat's entry: at once, also where this page had not got as far", () => {
    expect(seqs(M.applyConversation(chat(), entry()), D1)).toEqual([]);
    let s = M.applyConversation(chat(), entry({ lastSeq: 44, clearedSeq: 43, unread: 1 }));
    expect([seqs(s, D1), s.conversations[D1].position]).toEqual([[], 43]);
    // (The pushes of what was cleared come after it, and then the next line: no gap between them.)
    for (const seq of [41, 42, 43, 44]) ({ state: s } = M.applyMessage(s, wire(D1, seq, ANN)));
    expect([seqs(s, D1), s.conversations[D1].unread]).toEqual([[44], 1]);
  });

  it("comes with the sync after the page was away, and the lines since then join on", () => {
    const sync = syncOf([entry({ lastSeq: 52, clearedSeq: 50, readSeq: 50, unread: 2 })], range(D1, 51, 52), everyone);
    const held = chat();
    expect(M.behindSync(held, sync)).toEqual([]);
    const s = M.applySync(held, sync);
    expect([seqs(s, D1), s.conversations[D1].hasOlder, s.conversations[D1].unread, s.stays]).toEqual([[51, 52], false, 2, held.stays]);
    // A whole page of new lines after it: there is nothing above the first of them, or there is.
    const many = (from) => M.applySync(held, syncOf([entry({ lastSeq: 80, clearedSeq: 50, unread: 30 })], range(D1, from, 80), everyone)).conversations[D1].hasOlder;
    expect([many(51), M.applySync(held, syncOf([entry({ lastSeq: 81, clearedSeq: 50 })], range(D1, 52, 81), everyone)).conversations[D1].hasOlder]).toEqual([false, true]);
  });

  it("comes with the sync to everything held: lines that join up with what is new, the lines around a search hit, a quote waiting", () => {
    let held = M.openWindow(M.setStagedQuote(chat(), D1, 15), D1, { messages: range(D1, 2, 8), nextBefore: 2 }, { focusSeq: 5, n: 1 });
    expect(held.windows[D1].messages).toHaveLength(7);
    held = M.applySync(held, syncOf([entry({ lastSeq: 52, clearedSeq: 20, readSeq: 40, unread: 12 })], range(D1, 23, 52), everyone));
    expect([seqs(held, D1)[0], seqs(held, D1).length, held.conversations[D1].hasOlder]).toEqual([21, 32, false]);
    expect([held.windows[D1], M.stagedOf(held, D1).quote]).toEqual([undefined, null]);
  });

  it("comes with the catch-up, which is no new stay: what was being written and sent here stays", () => {
    let s = M.setDraft(M.markSending(chat(), { clientTxn: "going", conversationId: D1, text: "在路上", at: 1 }), D1, "写到一半");
    const before = s;
    ({ state: s } = M.applyCatchup(s, { messages: range(D1, 51, 53), cleared: { [D1]: { seq: 50, at: at(50) } }, gone: [], more: false }));
    expect([seqs(s, D1), s.conversations[D1].position]).toEqual([[51, 52, 53], 53]);
    expect([s.stays, s.drafts, s.pending.going.status]).toEqual([before.stays, before.drafts, "sending"]);
  });

  it("leaves nothing of it in what comes back after a reload", () => {
    const fresh = load([entry()], []);
    const kept = { clientTxn: "kept", conversationId: D1, joinedSeq: 0, text: "没发出去", replyToSeq: 12, mentions: [], at: 1, afterSeq: 20, error: null };
    const s = M.restoreUnsent(fresh, { pending: [kept], drafts: { [D1]: { joinedSeq: 0, text: "写到一半", mentions: [], quote: 20 } } });
    expect([s.pending.kept.replyToSeq, M.stagedOf(s, D1).quote, s.drafts[D1]]).toEqual([null, null, "写到一半"]);
  });
});

describe("an answer that was under way", () => {
  const cleared = () => M.applyCleared(chat(), D1, 40);
  const older = { messages: range(D1, 1, 10), nextBefore: null };

  it("an older page, a jump's page and one message read again bring nothing back", () => {
    const s = cleared();
    expect(M.applyOlder(s, D1, older, 11)).toBe(s);
    expect(seqs(M.applyOlder(s, D1, { messages: range(D1, 21, 40), nextBefore: 21 }, 41), D1)).toEqual([]);
    expect(M.openWindow(s, D1, { messages: range(D1, 1, 30), nextBefore: null }, { focusSeq: 12, n: 2 }).windows[D1]).toBeUndefined();
    expect(M.applyMessageUpdate(s, wire(D1, 20, ANN, "改过的"))).toBe(s);
    expect(seqs(M.markSent(s, "late", wire(D1, 39, ME_ID)), D1)).toEqual([]);
    expect(M.applyMessage(s, wire(D1, 39, ANN)).state).toBe(s);
  });

  it("a page that reaches over the seq brings what is after it, and says nothing is above", () => {
    const s = M.applyCleared(chat(), D1, 5);
    const paged = M.applyOlder(s, D1, { messages: range(D1, 3, 10), nextBefore: 3 }, 11);
    expect([seqs(paged, D1)[0], paged.conversations[D1].hasOlder]).toEqual([6, false]);
  });

  it("the sync and the chat's entry of before keep it cleared, and their number with it", () => {
    const before = direct(D1, ANN, { lastSeq: 40, readSeq: 35, unread: 5 });
    for (const s of [M.applySync(cleared(), syncOf([before], range(D1, 11, 40), everyone)), M.applyConversation(cleared(), before), M.applySync(cleared(), { ...syncOf([{ ...before, lastSeq: 39 }], range(D1, 39, 39), everyone), short: [D1] })]) {
      expect(seqs(s, D1)).toEqual([]);
      expect(s.conversations[D1]).toMatchObject({ clearedSeq: 40, position: 40, hasOlder: false, unread: 0 });
    }
    const caught = M.applyCatchup(M.applyCleared(chat(), D1, 45), { messages: range(D1, 41, 46), gone: [], more: false }).state;
    expect(seqs(caught, D1)).toEqual([46]);
  });

  it("a search's hits are drawn without it", () => {
    const { found } = toView(M.applyCleared(chat(), D1, 20), { now: NOW }).convs[D1];
    expect(found([wire(D1, 20, ANN), wire(D1, 21, ANN)]).map((x) => x.wire.seq)).toEqual([21]);
  });
});

describe("the list", () => {
  const conversations = (fields = {}) => [direct(D1, ANN, { lastSeq: 30, readSeq: 30, createdAt: at(0), ...fields }), group(G1, { lastSeq: 20, readSeq: 20, createdAt: at(1) }), agentConv(A1, AG1, { lastSeq: 40, readSeq: 40, createdAt: at(2) })];
  const lines = [...range(D1, 1, 30), ...range(G1, 1, 20), ...range(A1, 11, 40, [AG1])];
  const order = (s) => toView(s, { now: NOW }).order;

  it("keeps the chat where it was, without a line of it, here and as the service says it", () => {
    const s = load(conversations(), lines);
    expect(order(s)).toEqual([A1, D1, G1]);
    const mine = M.applyCleared(s, D1, 30);
    expect(order(mine)).toEqual([A1, D1, G1]);
    expect(toView(mine, { now: NOW }).convs[D1]).toMatchObject({ rowMessage: null, unread: 0, hasOlder: false, tail: false, at: toView(s, { now: NOW }).convs[D1].at });
    const loaded = load(conversations({ clearedSeq: 30, clearedNewestAt: at(30) }), lines.filter((m) => m.conversationId !== D1));
    expect(order(loaded)).toEqual([A1, D1, G1]);
    // A notice is not what a chat is dated by, here as at the service.
    const noticed = load([direct(D1, ANN, { lastSeq: 45, readSeq: 45 }), ...conversations().slice(1)], [...lines, notice(D1, 45, "有事", { event: "other" })]);
    expect(order(M.applyCleared(noticed, D1, 45))).toEqual([A1, D1, G1]);
  });

  it("a new line takes the chat up as ever", () => {
    const s = M.applyMessage(M.applyCleared(load(conversations(), lines), D1, 30), { ...wire(D1, 31, ANN), createdAt: at(45) }).state;
    expect(order(s)).toEqual([D1, A1, G1]);
  });
});

describe("清空 on this page", () => {
  let engines = [];
  afterEach(() => {
    for (const e of engines) e.stop();
    engines = [];
  });

  /** The chat with my Agent and the one with 小安, live, with the real sync and the real actions over a service that answers `api`. */
  async function page({ api = {}, handlers = {}, sync } = {}) {
    const t = fakeTransport({
      sync: sync ?? (() => syncOf([direct(D1, ANN, { lastSeq: 40, readSeq: 40 }), agentConv(A1, AG1, { lastSeq: 4, readSeq: 4 })], [...range(D1, 11, 40), ...range(A1, 1, 4, [ME_ID])], everyone)),
      ...handlers,
    });
    const box = { model: M.initial() };
    const timers = fakeTimers();
    const store = { getModel: () => box.model, setModel: (m) => { box.model = m; } };
    const engine = start(t, { ...store, timers, now: timers.now, random: () => 0.5, onSignedOut: vi.fn(), onStatus: vi.fn() });
    engines.push(engine);
    const routes = { clearChat: vi.fn(async (_id, seq) => ({ ok: true, clearedSeq: seq, clearedAt: at(45) })), ...api };
    const { actions } = createActions({ api: routes, ...store, request: engine.request, epoch: () => 1, now: timers.now, signedOut: vi.fn(), timers, uuid: () => "txn" });
    await settle();
    return { t, box, actions, api: routes, request: engine.request };
  }

  it("knows at once when it was, from the answer itself: what came a moment before it goes, what comes a moment after is there", async () => {
    const entry = deferred();
    const { t, box, actions } = await page({ handlers: { conversation: () => entry.promise } });
    const tell = (id, createdAt) => t.socket.emit({ type: "whisper", whisper: whisper(id, A1, 4, { createdAt }) });
    tell("before", at(44));
    expect(Object.keys(box.model.whispers[A1])).toEqual(["before"]);
    await actions.clearChat(A1);
    expect([box.model.conversations[A1].clearedAt, box.model.whispers[A1]]).toEqual([at(45), undefined]);
    tell("after", at(46));
    tell("before", at(44));
    entry.resolve(agentConv(A1, AG1, { lastSeq: 4, readSeq: 4, clearedSeq: 4, clearedAt: at(45), clearedNewestAt: at(4) }));
    await settle();
    expect(Object.keys(box.model.whispers[A1])).toEqual(["after"]);
  });

  it("learned with a sync or a catch-up, it asks for the replies again as well", async () => {
    let cleared = {};
    const entry = () => agentConv(A1, AG1, { lastSeq: 4, readSeq: 4, ...cleared });
    const { t, box, request } = await page({ sync: () => syncOf([entry()], cleared.clearedSeq ? [] : range(A1, 1, 4, [ME_ID]), everyone), handlers: { catchUp: () => ({ messages: [], gone: [], more: false, cleared: { [A1]: { seq: 4, at: at(47) } } }) } });
    const asked = async (how) => {
      t.agentLog.length = 0;
      how();
      await settle();
      return t.agentLog.filter(([kind]) => kind === "run");
    };
    const sync = () => request({ sync: true });
    expect(await asked(sync)).toEqual([]);
    cleared = { clearedSeq: 4, clearedAt: at(45), clearedNewestAt: at(4) };
    expect(await asked(sync)).toEqual([["run", A1]]);
    expect(await asked(sync)).toEqual([]);
    // (A line further on than the next one: what lies between is caught up.)
    expect(await asked(() => t.socket.emit({ type: "message", message: wire(A1, 9, ME_ID) }))).toEqual([["run", A1]]);
    expect(box.model.conversations[A1].clearedAt).toBe(at(47));
  });

  it("asks for the newest line here, empties the chat at once, and reads its entry and its replies again", async () => {
    const entry = (id) => (id === A1 ? agentConv(A1, AG1, { lastSeq: 4, readSeq: 4, clearedSeq: 4, clearedNewestAt: at(4) }) : direct(D1, ANN, { lastSeq: 40, readSeq: 40, clearedSeq: 40, clearedNewestAt: at(40) }));
    const { t, box, actions, api } = await page({ handlers: { conversation: entry } });
    await actions.clearChat(D1);
    expect(api.clearChat).toHaveBeenCalledWith(D1, 40);
    expect(seqs(box.model, D1)).toEqual([]);
    await settle();
    expect(t.log.at(-1)).toEqual(["conversation", D1]);
    t.agentLog.length = 0;
    await actions.clearChat(A1);
    await settle();
    expect(t.agentLog).toContainEqual(["run", A1]);
    expect(seqs(box.model, D1)).toEqual([]);
  });

  it("refused or without an answer, everything stays and the page is told", async () => {
    const { box, actions } = await page({ api: { clearChat: vi.fn(async () => { throw apiError(0, "network_error"); }) } });
    await expect(actions.clearChat(D1)).rejects.toMatchObject({ code: "network_error" });
    expect(seqs(box.model, D1)).toHaveLength(30);
  });

  it("a line that comes before the answer is not taken with it, and an older page still loading stays away", async () => {
    const answer = deferred();
    const history = deferred();
    const { t, box, actions, api } = await page({ api: { clearChat: vi.fn(() => answer.promise), listMessages: vi.fn(() => history.promise) }, handlers: { conversation: () => direct(D1, ANN, { lastSeq: 41, readSeq: 40, unread: 1, clearedSeq: 40, clearedNewestAt: at(40) }) } });
    const scrolled = actions.loadOlder(D1);
    const done = actions.clearChat(D1);
    await settle();
    t.socket.emit({ type: "message", message: wire(D1, 41, ANN, "刚说的") });
    answer.resolve({ ok: true, clearedSeq: 40, clearedAt: at(41) });
    await done;
    expect([api.clearChat.mock.calls[0], seqs(box.model, D1)]).toEqual([[D1, 40], [41]]);
    history.resolve({ messages: range(D1, 1, 10), nextBefore: null, principals: {} });
    await expect(scrolled).resolves.toMatchObject({ ok: true, hasOlder: false });
    await settle();
    expect([seqs(box.model, D1), box.model.conversations[D1].unread]).toEqual([[41], 1]);
  });

  it("a jump still loading to a line that was cleared says it is not there", async () => {
    const around = deferred();
    const { box, actions } = await page({
      sync: () => syncOf([direct(D1, ANN, { lastSeq: 200, readSeq: 200 })], range(D1, 171, 200), everyone),
      api: { listMessages: vi.fn(() => around.promise) },
      handlers: { conversation: () => direct(D1, ANN, { lastSeq: 200, readSeq: 200, clearedSeq: 200, clearedNewestAt: at(40) }) },
    });
    const jump = actions.jumpToMessage(D1, 60);
    await actions.clearChat(D1);
    around.resolve({ messages: range(D1, 50, 90), nextBefore: 50, principals: {} });
    await expect(jump).resolves.toMatchObject({ ok: false, error: { code: "not_found" } });
    expect(box.model.windows[D1]).toBeUndefined();
  });

  it("the news from another device empties the open chat and reads the replies of a group again", async () => {
    const members = [ME_ID, ANN, AG1].map((id) => ({ id, role: "speaker", isCreator: id === ME_ID }));
    const entry = (fields = {}) => group(G1, { lastSeq: 20, readSeq: 20, members, ...fields });
    const { t, box } = await page({ sync: () => syncOf([entry()], range(G1, 1, 20), everyone), handlers: { conversation: () => entry({ clearedSeq: 20, clearedNewestAt: at(20) }) } });
    t.agentLog.length = 0;
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(seqs(box.model, G1)).toEqual([]);
    expect(t.agentLog).toContainEqual(["groupRuns", G1]);
    // The same entry once more asks for nothing.
    t.agentLog.length = 0;
    t.socket.emit({ type: "conversation", id: G1 });
    await settle();
    expect(t.agentLog).toEqual([]);
  });
});
