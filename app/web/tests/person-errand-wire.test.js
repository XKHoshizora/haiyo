import { describe, expect, test } from "vitest";
import * as W from "../src/data/personErrand.js";
import { apiError } from "./fixtures.js";

// An errand to a person (task P6): every read of the wire the service's P2–P5 give it is in ONE module (data/personErrand.js), so a shape
// that differs at integration is a one-file change. Each read, and what it makes of a field out of its shape.

const E1 = "00000000-0000-4000-8000-00000000e601";
const P = "00000000-0000-4000-8000-0000000000a2";
const A = "00000000-0000-4000-8000-0000000000a3";

describe("S's `errand`: the fields a person errand adds", () => {
  const agentErrand = { id: E1, state: "open", initiatorId: "x", targetId: "y", nextSide: "target", idle: false, listening: false };
  test("an Agent errand (no `targetKind`) adds nothing", () => {
    expect(W.personErrandFields(agentErrand)).toEqual({});
    expect(W.personErrandFields({ ...agentErrand, consulting: "initiator" })).toEqual({});
    expect(W.personErrandFields({ ...agentErrand, targetKind: "agent" })).toEqual({});
    expect(W.personErrandFields(null)).toEqual({});
  });

  // (One life §6: `close` replaces `consulting` and `answered` — a stray one of those is not read.)
  test("a person errand: targetKind, ownerId, ownerName, agentName, expiresAt, close", () => {
    const at = "2026-12-08T10:00:00.000Z";
    expect(W.personErrandFields({ ...agentErrand, targetKind: "person", ownerId: A, ownerName: "阿波", agentName: "小帮手", expiresAt: at, close: null, consulting: "initiator", answered: true })).toEqual({
      targetKind: "person",
      ownerId: A,
      ownerName: "阿波",
      agentName: "小帮手",
      expiresAt: at,
      close: null,
    });
    for (const close of ["answered", "ended_self", "ended_other", "no_reply", "closed"]) {
      expect(W.personErrandFields({ ...agentErrand, targetKind: "person", close }).close).toBe(close);
    }
  });

  test("a field out of its shape reads as its safe value: no name, no time, no close", () => {
    expect(W.personErrandFields({ ...agentErrand, targetKind: "person", ownerId: 3, ownerName: null, agentName: 7, expiresAt: 5, close: 7 })).toEqual({
      targetKind: "person",
      ownerId: null,
      ownerName: null,
      agentName: null,
      expiresAt: null,
      close: null,
    });
    for (const c of [undefined, null, "", true, 1]) expect(W.personErrandFields({ ...agentErrand, targetKind: "person", close: c }).close).toBeNull();
  });
});

describe("a message of S", () => {
  test("the opening: X's text whose wire carries `errand: { id }` (not a report)", () => {
    expect(W.questionOf({ kind: "text", text: "周末去旅行吗", errand: { id: E1 } })).toBe(E1);
    expect(W.questionOf({ kind: "text", text: "转述", report: true, errand: { id: E1, conversationId: "s" } })).toBeNull();
    expect(W.questionOf({ kind: "text", text: "hi" })).toBeNull();
    expect(W.questionOf({ kind: "text", errand: { id: 3 } })).toBeNull();
    expect(W.questionOf({ kind: "system", errand: { id: E1 } })).toBeNull();
  });

  test("a message of the thread: `errandReplyOf`", () => {
    expect(W.replyOfMessage({ kind: "text", errandReplyOf: E1 })).toBe(E1);
    expect(W.replyOfMessage({ kind: "text" })).toBeNull();
    expect(W.replyOfMessage({ kind: "text", errandReplyOf: "" })).toBeNull();
    expect(W.replyOfMessage({ kind: "text", errandReplyOf: 1 })).toBeNull();
  });
});

describe("A's card", () => {
  test("`target` of a person: { kind: person, id, name, handle }", () => {
    expect(W.personTargetOf({ target: { kind: "person", id: P, name: "小安", handle: "ann" } })).toEqual({ id: P, name: "小安", handle: "ann" });
    expect(W.personTargetOf({ target: { kind: "person", id: P, name: "小安" } })).toEqual({ id: P, name: "小安", handle: "" });
  });
  test("a card to a friend is read from the wire's `targetKind` alone (one life §6)", () => {
    expect(W.isPersonCard({ targetKind: "person" })).toBe(true);
    expect(W.isPersonCard({ target: { kind: "person", id: P, name: "小安" } })).toBe(false);
    expect(W.isPersonCard({ targetKind: "agent" })).toBe(false);
    expect(W.isPersonCard(null)).toBe(false);
  });
  test("an Agent's card, no target, or a broken one: not a person", () => {
    expect(W.personTargetOf({ target: { kind: "agent", id: P, displayName: "小米", handle: "mi" } })).toBeNull();
    expect(W.personTargetOf({ target: null, targetName: "小安" })).toBeNull();
    expect(W.personTargetOf({ target: { kind: "person", id: 3, name: "小安" } })).toBeNull();
    expect(W.personTargetOf(null)).toBeNull();
  });
});

describe("sending and refusals", () => {
  test("the send body carries `errandReplyOf` only when the chip is on", () => {
    expect(W.withReplyOf({ clientTxn: "t", text: "好" }, E1)).toEqual({ clientTxn: "t", text: "好", errandReplyOf: E1 });
    expect(W.withReplyOf({ clientTxn: "t", text: "好" }, null)).toEqual({ clientTxn: "t", text: "好" });
  });
  test("`errand_closed` is the one refusal of a reply or a decline to a card that is not open", () => {
    expect(W.isErrandClosed(apiError(409, "errand_closed"))).toBe(true);
    expect(W.isErrandClosed(apiError(400, "errand_closed"))).toBe(true);
    expect(W.isErrandClosed(apiError(404, "not_found"))).toBe(false);
    expect(W.isErrandClosed(null)).toBe(false);
  });
});
