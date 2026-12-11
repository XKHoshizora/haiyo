// The page's chat as data (src/client/conversation.ts): rows merged by seq, the poll's cursor, the owner's messages from typed to read
// back (and failed, and retried with the same transaction), what the page says about reading, the send key, the time, the transaction id.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ChatRow } from "../src/chat-shape.ts";
import { EMPTY_TALK, FAILS_SAID, isSendKey, mergeRows, newTxn, nextCursor, readNote, readOp, sending, talk, when, type Talk, type TalkEvent } from "../src/client/conversation.ts";

const row = (seq: number, from: "owner" | "agent" = "agent", text = `row ${seq}`): ChatRow => ({ seq, from, text, at: "2026-12-11T08:00:00.000Z", attachments: [], desk: false });
const run = (events: TalkEvent[], from: Talk = EMPTY_TALK): Talk => events.reduce(talk, from);
const seqs = (t: Talk): number[] => t.rows.map((r) => r.seq);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("the page's chat as data", () => {
  test("rows merged by seq: never twice, ascending, the newer reading of a row kept", () => {
    const merged = mergeRows([row(3), row(5)], [row(4), row(5, "agent", "again"), row(1)]);
    assert.deepEqual(merged.map((r) => r.seq), [1, 3, 4, 5]);
    assert.equal(merged.at(-1)!.text, "again");
    assert.deepEqual(mergeRows([row(2)], []).map((r) => r.seq), [2]);
  });

  test("the cursor: the newest row a read brought; with none, the site's latest; never back", () => {
    assert.equal(nextCursor(null, [], null), null);
    assert.equal(nextCursor(null, [row(7), row(9)], 9), 9);
    // Thirty rows of more: the next poll goes on after the last one brought, whatever the site says is newest.
    assert.equal(nextCursor(9, [row(10), row(39)], 80), 39);
    // Nothing that is a row of the page (a notice, say): past it.
    assert.equal(nextCursor(39, [], 42), 42);
    assert.equal(nextCursor(42, [], 30), 42);
  });

  test("the poll: the newest until a read came back (or while there is nothing), then after the cursor; older said only by a read of the newest", () => {
    assert.deepEqual(readOp("a-1", EMPTY_TALK), { agentId: "a-1" });
    let t = talk(EMPTY_TALK, { type: "read", mode: "newest", rows: [], older: false, latest: null });
    assert.deepEqual(readOp("a-1", t), { agentId: "a-1" });
    t = run([{ type: "read", mode: "newest", rows: [row(11), row(12)], older: true, latest: 12 }]);
    assert.deepEqual(readOp("a-1", t), { agentId: "a-1", after: 12 });
    assert.equal(t.older, true);
    t = talk(t, { type: "read", mode: "after", rows: [row(12), row(13)], older: true, latest: 13 });
    assert.deepEqual(seqs(t), [11, 12, 13]);
    t = talk(t, { type: "older", rows: [row(9), row(10)], older: false });
    assert.deepEqual(seqs(t), [9, 10, 11, 12, 13]);
    assert.equal(t.older, false);
    // A poll's own `older` (of its few rows) does not bring 「更早的消息」 back.
    t = talk(t, { type: "read", mode: "after", rows: [row(14)], older: true, latest: 14 });
    assert.equal(t.older, false);
    assert.deepEqual(readOp("a-1", t), { agentId: "a-1", after: 14 });
  });

  test("reading that fails: nothing said for one or two; the line after three in a row; a read that comes back clears it; the account said at once; not_allowed ends the polls", () => {
    let t = run([{ type: "read-failed", why: "unavailable" }, { type: "read-failed", why: "limited" }]);
    assert.equal(readNote(t), null);
    t = talk(t, { type: "read-failed", why: "unavailable" });
    assert.equal(t.fails, FAILS_SAID);
    assert.equal(readNote(t), "away");
    t = talk(t, { type: "read", mode: "newest", rows: [], older: false, latest: null });
    assert.equal(readNote(t), null);
    assert.equal(readNote(talk(t, { type: "read-failed", why: "account" })), "account");
    t = talk(t, { type: "read-failed", why: "not_allowed" });
    assert.equal(t.closed, true);
    assert.equal(readNote(t), "closed");
  });

  test("a message: shown at once (sending), its seq known (still shown), read back as a row (shown once, as the row)", () => {
    let t = run([{ type: "read", mode: "newest", rows: [row(10)], older: false, latest: 10 }, { type: "send", clientTxn: "t-1", text: "你好" }]);
    assert.deepEqual(t.pending, [{ clientTxn: "t-1", text: "你好", seq: null, sending: true, failed: null }]);
    assert.equal(sending(t), true);
    t = talk(t, { type: "sent", clientTxn: "t-1", seq: 11 });
    assert.deepEqual(t.pending, [{ clientTxn: "t-1", text: "你好", seq: 11, sending: false, failed: null }]);
    assert.equal(sending(t), false);
    t = talk(t, { type: "read", mode: "after", rows: [row(11, "owner", "你好"), row(12)], older: false, latest: 12 });
    assert.deepEqual(t.pending, []);
    assert.deepEqual(seqs(t), [10, 11, 12]);
    // Read back before its seq was known here (a poll ran first): it stays until the send's answer names it, then goes.
    t = run([{ type: "send", clientTxn: "t-2", text: "再见" }, { type: "read", mode: "after", rows: [row(13, "owner", "再见")], older: false, latest: 13 }, { type: "sent", clientTxn: "t-2", seq: 13 }], t);
    assert.deepEqual(t.pending, []);
  });

  test("a failed message stays with why; a retry is the same transaction; one the site will never take can be removed", () => {
    let t = run([{ type: "send", clientTxn: "t-1", text: "第一句" }, { type: "send-failed", clientTxn: "t-1", why: "unavailable" }]);
    assert.deepEqual(t.pending, [{ clientTxn: "t-1", text: "第一句", seq: null, sending: false, failed: "unavailable" }]);
    t = talk(t, { type: "retry", clientTxn: "t-1" });
    assert.deepEqual(t.pending, [{ clientTxn: "t-1", text: "第一句", seq: null, sending: true, failed: null }]);
    t = talk(t, { type: "send-failed", clientTxn: "t-1", why: "limited" });
    assert.equal(t.pending[0]!.failed, "limited");
    t = talk(t, { type: "sent", clientTxn: "t-1", seq: 4 });
    assert.deepEqual(t.pending, [{ clientTxn: "t-1", text: "第一句", seq: 4, sending: false, failed: null }]);
    t = run([{ type: "send", clientTxn: "t-2", text: "x" }, { type: "send-failed", clientTxn: "t-2", why: "invalid" }, { type: "remove", clientTxn: "t-2" }], t);
    assert.deepEqual(t.pending.map((p) => p.clientTxn), ["t-1"]);
    // Refused as not this computer's any more: the conversation closes (no more polls), the message stays failed.
    t = run([{ type: "send", clientTxn: "t-3", text: "y" }, { type: "send-failed", clientTxn: "t-3", why: "not_allowed" }], t);
    assert.equal(t.closed, true);
    assert.equal(t.pending.at(-1)!.failed, "not_allowed");
  });

  test("the send key: Enter without Shift, never while an input method composes (its own flag, the event's, or key 229)", () => {
    assert.equal(isSendKey({ key: "Enter" }, false), true);
    assert.equal(isSendKey({ key: "Enter", shiftKey: true }, false), false);
    assert.equal(isSendKey({ key: "Enter" }, true), false);
    assert.equal(isSendKey({ key: "Enter", nativeEvent: { isComposing: true } }, false), false);
    assert.equal(isSendKey({ key: "Enter", keyCode: 229 }, false), false);
    assert.equal(isSendKey({ key: "a" }, false), false);
  });

  test("a row's time: HH:mm today; the day before it on another day; the year too in another year (this computer's clock)", () => {
    const now = new Date(2026, 11, 11, 15, 30);
    assert.equal(when(new Date(2026, 11, 11, 9, 5).toISOString(), now), "09:05");
    assert.equal(when(new Date(2026, 11, 10, 23, 59).toISOString(), now), "12月10日 23:59");
    assert.equal(when(new Date(2025, 0, 2, 7, 0).toISOString(), now), "2025年1月2日 07:00");
    assert.equal(when("not a time", now), "");
  });

  test("a transaction id: a fresh v4 UUID each time — the browser's own, else made from its random bytes, else from Math.random", () => {
    assert.equal(newTxn({ randomUUID: () => "from-the-browser" }), "from-the-browser");
    const made = newTxn({ getRandomValues: (a: Uint8Array) => a.fill(0xff) });
    assert.match(made, UUID);
    assert.match(newTxn({}), UUID);
    assert.notEqual(newTxn({}), newTxn({}));
    assert.match(newTxn(), UUID);
  });
});
