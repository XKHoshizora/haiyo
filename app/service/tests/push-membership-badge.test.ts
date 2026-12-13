import { describe, expect, test } from "vitest";
import { createConversationEvents } from "../src/conversations/events.ts";
import type { Db } from "../src/db.ts";
import type { StoredMessage } from "../src/messages/model.ts";
import type { ApnsClient, ApnsNotification } from "../src/push/apns.ts";
import { createNotifier } from "../src/push/notify.ts";

/**
 * Pure unit tests for `push/notify.ts` `offMembership` (no database): when three or more phones wait
 * in one conversation, a membership change must refresh only the people who actually left or changed
 * seats and skip entries still probing (not prepared yet), so later waiting phones keep their badge.
 */

const CONV = "00000000-0000-4000-8000-0000000000c1";
const SENDER = "00000000-0000-4000-8000-00000000000a";
const P1 = "00000000-0000-4000-8000-000000000001";
const P2 = "00000000-0000-4000-8000-000000000002";
const P3 = "00000000-0000-4000-8000-000000000003";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function fakeDb(targets: Array<{ id: string; principalId: string; sessionId: string; token: string; membershipId: string }>): Db {
  return {
    async query(sql: string) {
      if (sql.includes("jsonb_to_recordset")) {
        return {
          rowCount: targets.length,
          rows: targets.map((t) => ({
            id: t.id,
            principal_id: t.principalId,
            session_id: t.sessionId,
            token: t.token,
            env: "production",
            seen_at: "2026-12-13T00:00:00Z",
            conversation_id: CONV,
            push_seq: "2",
            membership_id: t.membershipId,
          })),
        };
      }
      if (sql.includes("notification_detail")) return { rowCount: 1, rows: [{ notification_detail: "none" }] };
      if (sql.includes("from push_devices")) return { rowCount: 1, rows: [{ "?column?": 1 }] };
      return { rowCount: 0, rows: [] };
    },
  } as unknown as Db;
}

const msg = (): StoredMessage => ({
  id: "00000000-0000-4000-8000-0000000000f1",
  conversationId: CONV,
  seq: 2,
  senderId: SENDER,
  kind: "text",
  body: { text: "hello" },
  clientTxn: null,
  createdAt: new Date("2026-12-13T00:00:00Z"),
  mentions: null,
  asksAgent: false,
  alertSeats: ["00000000-0000-4000-8000-000000000101", "00000000-0000-4000-8000-000000000102", "00000000-0000-4000-8000-000000000103"],
});

const silentLog = { info() {}, warn() {}, error() {} };
const badgeOf = (payload: string | null): unknown => (payload ? (JSON.parse(payload) as { aps: { badge?: unknown } }).aps.badge : undefined);

describe("offMembership badge refresh", () => {
  test("with three phones waiting in one conversation, one person leaving refreshes only that person and keeps every phone's badge", async () => {
    const targets = [
      { id: "d1", principalId: P1, sessionId: "s1", token: "tok1", membershipId: "m1" },
      { id: "d2", principalId: P2, sessionId: "s2", token: "tok2", membershipId: "m2" },
      { id: "d3", principalId: P3, sessionId: "s3", token: "tok3", membershipId: "m3" },
    ];
    const events = createConversationEvents();
    const sent = new Map<string, string | null>();
    const gate = deferred();
    let waiting = 0;
    const allWaiting = deferred();
    const apns: ApnsClient = {
      async send(n: ApnsNotification) {
        if (++waiting === 3) allWaiting.resolve();
        await gate.promise;
        const body = typeof n.payload === "function" ? await n.payload() : n.payload;
        sent.set(n.token, body);
        return { outcome: "sent" };
      },
      async close() {},
    };
    const asked: string[] = [];
    let holdRefresh = false;
    const refreshGates: Array<{ resolve: (n: number) => void }> = [];
    const totals = new Map([
      [P1, 4],
      [P2, 5],
      [P3, 6],
    ]);
    // Let P3 probe briefly so all three waiting phones start with prepared badges before the event,
    // even though BADGE_COUNTS_MAX is 2.
    const p3Probe = deferred<boolean>();
    const p3Asked = deferred();
    const n2 = createNotifier({
      db: fakeDb(targets),
      apns,
      presence: {
        hasSocketFor: (s) => s === "s3",
        probe: () => {
          p3Asked.resolve();
          return p3Probe.promise;
        },
      },
      conversations: events,
      log: silentLog,
      missing: [],
      malformed: [],
      links: true,
      everyMs: 0,
      unreadTotal: (p) => {
        asked.push(p);
        if (!holdRefresh) return Promise.resolve(totals.get(p)!);
        const d = deferred<number>();
        refreshGates.push(d);
        return d.promise;
      },
    });

    events.publish({ messages: [msg()], conversations: [] }, silentLog);
    await p3Asked.promise;
    // Wait until P1 and P2 have entered send and their initial badge readings have settled.
    while (waiting < 2) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    p3Probe.resolve(false);
    await allWaiting.promise;
    await new Promise((r) => setImmediate(r));
    asked.length = 0;

    // Now P3 leaves while all three phones wait in the sender. Hold the badge reading so that
    // refreshing P1 and P2 first would saturate BADGE_COUNTS_MAX (2) and leave P3 with NO_BADGE.
    holdRefresh = true;
    totals.set(P3, 2);
    events.publish({ messages: [], conversations: [{ conversationId: CONV, principalIds: [SENDER, P1, P2, P3], seatChanged: [P3] }] }, silentLog);
    // Only P3 should be refreshed; P1 and P2 did not leave or change seats.
    expect(asked).toEqual([P3]);
    for (const d of refreshGates) d.resolve(2);
    await new Promise((r) => setImmediate(r));
    gate.resolve();
    await n2.idle();
    expect(badgeOf(sent.get("tok1") ?? null)).toBe(4);
    expect(badgeOf(sent.get("tok2") ?? null)).toBe(5);
    expect(badgeOf(sent.get("tok3") ?? null)).toBe(2);
    await n2.close();
  });

  test("a membership event skips an entry still probing so prepare reads its fresh number after the probe", async () => {
    const targets = [
      { id: "d1", principalId: P1, sessionId: "s1", token: "tok1", membershipId: "m1" },
      { id: "d2", principalId: P2, sessionId: "s2", token: "tok2", membershipId: "m2" },
      { id: "d3", principalId: P3, sessionId: "s3", token: "tok3", membershipId: "m3" },
    ];
    const events = createConversationEvents();
    const sent = new Map<string, string | null>();
    const p3Probe = deferred<boolean>();
    const p3Asked = deferred();
    const busy1 = deferred<number>();
    const busy2 = deferred<number>();
    const sendGate = deferred();
    let inSend = 0;
    const apns: ApnsClient = {
      async send(n: ApnsNotification) {
        inSend++;
        await sendGate.promise;
        const body = typeof n.payload === "function" ? await n.payload() : n.payload;
        sent.set(n.token, body);
        return { outcome: "sent" };
      },
      async close() {},
    };
    const asked: string[] = [];
    const n = createNotifier({
      db: fakeDb(targets),
      apns,
      presence: {
        hasSocketFor: (s) => s === "s3",
        probe: () => {
          p3Asked.resolve();
          return p3Probe.promise;
        },
      },
      conversations: events,
      log: silentLog,
      missing: [],
      malformed: [],
      links: true,
      everyMs: 0,
      unreadTotal: (p) => {
        asked.push(p);
        if (p === P1) return busy1.promise;
        if (p === P2) return busy2.promise;
        return Promise.resolve(1);
      },
    });

    events.publish({ messages: [msg()], conversations: [] }, silentLog);
    await p3Asked.promise;
    while (inSend < 2) await new Promise((r) => setImmediate(r));

    // P1 and P2 occupy both BADGE_COUNTS_MAX slots; P3 is still probing (not prepared yet).
    // P3 leaves now: offMembership must skip P3 instead of binding NO_BADGE to its entry.
    events.publish({ messages: [], conversations: [{ conversationId: CONV, principalIds: [SENDER, P1, P2, P3], seatChanged: [P3] }] }, silentLog);
    expect(asked).toEqual([P1, P2]);

    // The two busy readings finish, then P3's probe ends without answer: prepare() reads P3's fresh badge.
    busy1.resolve(4);
    busy2.resolve(5);
    await new Promise((r) => setImmediate(r));
    p3Probe.resolve(false);
    while (inSend < 3) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    sendGate.resolve();
    await n.idle();

    expect(asked).toEqual([P1, P2, P3]);
    expect(badgeOf(sent.get("tok1") ?? null)).toBe(4);
    expect(badgeOf(sent.get("tok2") ?? null)).toBe(5);
    expect(badgeOf(sent.get("tok3") ?? null)).toBe(1);
    await n.close();
  });
});
