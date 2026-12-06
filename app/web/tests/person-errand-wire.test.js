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

  test("a person errand: targetKind, ownerId, ownerName, agentName, expiresAt, consulting", () => {
    const at = "2026-12-08T10:00:00.000Z";
    expect(W.personErrandFields({ ...agentErrand, targetKind: "person", ownerId: A, ownerName: "阿波", agentName: "小帮手", expiresAt: at, consulting: "initiator", answered: true })).toEqual({
      targetKind: "person",
      ownerId: A,
      ownerName: "阿波",
      agentName: "小帮手",
      expiresAt: at,
      consulting: true,
      // (Task R2 B.)
      answered: true,
    });
  });

  test("a field out of its shape reads as its safe value: no name, no time, not consulting", () => {
    expect(W.personErrandFields({ ...agentErrand, targetKind: "person", ownerId: 3, ownerName: null, agentName: 7, expiresAt: 5, consulting: 7, answered: "yes" })).toEqual({
      targetKind: "person",
      ownerId: null,
      ownerName: null,
      agentName: null,
      expiresAt: null,
      consulting: false,
      answered: false,
    });
    // (The service sends the consulting side, "initiator", or null: a non-empty value means consulting — nothing else does.)
    for (const c of [null, "", true, 1]) expect(W.personErrandFields({ ...agentErrand, targetKind: "person", consulting: c }).consulting).toBe(false);
    expect(W.personErrandFields({ ...agentErrand, targetKind: "person", consulting: "initiator" }).consulting).toBe(true);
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
