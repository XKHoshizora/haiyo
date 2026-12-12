import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createConversationEvents } from "../src/conversations/events.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { createApnsClient, type ApnsClient, type ApnsNotification } from "../src/push/apns.ts";
import { BADGE_DEBOUNCE_MS, BADGE_QUIET_MS, BADGE_TIMERS_MAX, createNotifier, namedPayload, type Notifier, type NotifierDeps } from "../src/push/notify.ts";
import { PUSH_PAYLOAD_BYTES } from "../src/push/preview.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { api, befriend, cookieHeaderFrom, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { fakeApns, type FakeApns } from "./helpers/apns.ts";
import { testClock, useApp } from "./helpers/harness.ts";

/**
 * The number on the app icon (docs/design/2026-12-12-app-icon-number.md; README "Push notifications", The number). Part 2: every alert
 * carries the person's number as `aps.badge`, read once while the alert is prepared and only if it is there when the payload is made.
 * Part 3: after a read elsewhere, the person's other phones get one badge-only push 5 s later, then none for a minute. Timers on a test
 * clock (the harness's, or one of the test's own): nothing waits on the wall clock.
 */
const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
/** What the app's sender does in place of sending, when a test sets it (the sender is the test's stand-in for Apple). */
let hook: ((n: ApnsNotification) => ReturnType<ApnsClient["send"]>) | null = null;
const apns: ApnsClient = { send: (n) => (hook ? hook(n) : real!.send(n)), close: async (grace) => real?.close(grace) };
const lines: string[] = [];
const { app, db, clock } = useApp({ agentWorker: false, apns, logStream: { write: (l) => void lines.push(l) } });

const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const sender = (o: { maxInFlight?: number; retryDelaysMs?: number[] } = {}): ApnsClient =>
  createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns!.url, sandbox: fake.apns!.url }, retryDelaysMs: [5], ...o });
beforeAll(async () => {
  fake.apns = await fakeApns();
  real = sender();
});
const owned: Notifier[] = [];
afterEach(async () => {
  for (const n of owned.splice(0)) await n.close();
});
afterAll(async () => {
  await real?.close();
  await fake.apns?.close();
});
beforeEach(() => {
  hook = null;
  fake.apns!.reset();
  app.push.flush();
  lines.length = 0;
});

const requests = () => fake.apns!.requests;
const to = (token: string) => requests().filter((r) => r.path === `/3/device/${token}`);
const badgeOf = (body: string): unknown => (JSON.parse(body) as { aps: { badge?: unknown } }).aps.badge;
const anotherSession = async (who: Actor): Promise<Actor> => ({ ...who, cookie: cookieHeaderFrom((await signIn(app, who.email, who.password)).headers["set-cookie"]) });
/** Registers `token` (default a fresh one) for `who`'s session: that session's phone. */
const phone = async (who: Actor, token = randomBytes(32).toString("hex")): Promise<string> => {
  expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `bd${++txn}` });
  expect(r.status).toBe(201);
  await app.push.idle();
  return r.json.message.seq as number;
};
const read = async (who: Actor, conv: string, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${conv}/read`, { seq })).status).toBe(200);
const syncNumber = async (who: Actor): Promise<number> => (await api(app, who, "GET", "/api/sync")).json.unreadTotal as number;

/** A notifier of the test's own (its own events: the app's notifier hears nothing of what is published to it), closed after the test. */
function own(o: Partial<NotifierDeps> = {}) {
  const events = createConversationEvents();
  const n = createNotifier({ db, apns: { send: (x) => real!.send(x), close: async () => {} }, presence: app.realtime, conversations: events, log: app.log, missing: [], malformed: [], links: true, everyMs: 0, read: app.deps.config, ...o });
  owned.push(n);
  /** A message of `senderId` stored and announced to this notifier alone. */
  const post = async (conv: string, senderId: string, text: string): Promise<void> => {
    const { rows } = await db.query<MessageRow>(
      `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages as m (conversation_id, seq, sender_id, kind, body) select $1, next.seq, $2, 'text', jsonb_build_object('text', $3::text) from next
       returning ${MESSAGE_COLUMNS}`,
      [conv, senderId, text],
    );
    events.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
  };
  return { n, post };
}

/** Two people who are friends, the reader with a pending request from a third (so the number is chat and 通讯录 together). */
async function pair(tag: string) {
  const a = await signUp(app, `bd_${tag}_a`);
  const b = await signUp(app, `bd_${tag}_b`);
  const c = await signUp(app, `bd_${tag}_c`);
  const { conversationId } = await befriend(app, a, b);
  expect((await api(app, c, "POST", "/api/friend-requests", { handle: b.handle })).status).toBe(201);
  await app.push.idle();
  return { a, b, c, conversationId };
}

describe("part 2: every alert carries the number", () => {
  test("read once per person while the alert is prepared — shared by their phones, not read again for a retry — and the same number sync gives", async () => {
    const { a, b, conversationId } = await pair("once");
    const one = await phone(b);
    const two = await phone(await anotherSession(b));
    const asked: string[] = [];
    const pending: Array<Promise<unknown>> = [];
    const { n, post } = own({
      unreadTotal: (p) => {
        asked.push(p);
        const r = unreadTotal(db, p, app.deps.config).then((x) => x.total);
        pending.push(r);
        return r;
      },
      // The test's APNs waits for the reading (the notifier never does: below), so that the number is there when the payload is made.
      apns: { send: async (x) => (await Promise.allSettled(pending), real!.send(x)), close: async () => {} },
    });
    fake.apns!.answer({ status: 500, reason: "InternalServerError" });
    await post(conversationId, a.id, "第一条");
    await n.idle();
    expect(asked).toEqual([b.id]);
    expect(requests()).toHaveLength(3); // two phones, one of them twice (a 500, then its retry)
    expect(new Set(requests().map((r) => r.path))).toEqual(new Set([`/3/device/${one}`, `/3/device/${two}`]));
    for (const r of requests()) expect(badgeOf(r.body)).toBe(2);
    expect(await syncNumber(b)).toBe(2);
    // The alert itself is as before (the default: who and what).
    expect(JSON.parse(requests()[0]!.body).aps).toMatchObject({ alert: { title: "bd_once_a", body: "第一条" }, sound: "default", "thread-id": conversationId, badge: 2 });
  });

  test("a reading that fails, or is not there yet, sends the alert without a badge — the alert never waits for it", async () => {
    const { a, b, conversationId } = await pair("none");
    const token = await phone(b);
    const failing = own({ unreadTotal: async () => Promise.reject(new Error("no number")) });
    await failing.post(conversationId, a.id, "一");
    await failing.n.idle();
    expect(to(token)).toHaveLength(1);
    expect(JSON.parse(to(token)[0]!.body).aps).toEqual({ alert: { title: "bd_none_a", body: "一" }, sound: "default", "thread-id": conversationId, "mutable-content": 1 });
    expect(failing.n.flush()).toEqual({ sent: 1, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {} });

    fake.apns!.reset();
    let give!: (n: number) => void;
    const slow = own({ unreadTotal: () => new Promise<number>((resolve) => (give = resolve)) });
    await slow.post(conversationId, a.id, "二");
    await fake.apns!.waitFor(1);
    expect(badgeOf(to(token)[0]!.body)).toBeUndefined();
    give(7);
    await slow.n.idle();
    expect(requests()).toHaveLength(1);
  });

  test("a message folded into a push still out leaves it the newer number, as it leaves it the newer message", async () => {
    const { a, b, conversationId } = await pair("fold");
    const token = await phone(b);
    let numbers = 0;
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { n, post } = own({
      unreadTotal: async () => ++numbers,
      // The first push waits before it is sent — before its payload is made — until the test opens the gate.
      apns: { send: async (x) => (reached(), await gate, real!.send(x)), close: async () => {} },
    });
    await post(conversationId, a.id, "旧");
    await atGate;
    await post(conversationId, a.id, "新");
    await vi.waitFor(() => expect(numbers).toBe(2));
    open();
    await n.idle();
    expect(to(token)).toHaveLength(1);
    expect(JSON.parse(to(token)[0]!.body).aps).toMatchObject({ alert: { body: "新" }, badge: 2 });
    expect(n.flush()).toMatchObject({ sent: 1, coalesced: 1 });
  });

  test("within 4 KB, the badge counted: every rung of a named payload keeps it, the content-free fallback too", () => {
    const c = "00000000-0000-4000-8000-000000000001";
    const identity = (name: string) => ({
      from: { id: "00000000-0000-4000-8000-000000000002", name, avatar: `https://haiyo.test/api/push/avatar/p/${"x".repeat(600)}` },
      group: { name: "群", members: 3, avatar: `https://haiyo.test/api/push/avatar/g/${"y".repeat(600)}` },
      mention: false,
    });
    const badge = 2_147_483_647;
    for (let n = 0; n <= 1400; n += 7) {
      const prefix = "名：";
      const p = namedPayload(c, { title: "群", body: `${prefix}${"字".repeat(n)}`, prefix }, identity("名"), badge);
      expect(Buffer.byteLength(p, "utf8")).toBeLessThanOrEqual(PUSH_PAYLOAD_BYTES);
      expect(badgeOf(p)).toBe(badge);
    }
    // A name that cannot fit at all: the content-free payload, with the number.
    const fallback = namedPayload(c, { title: "群", body: "名：字", prefix: "名：" }, identity("名".repeat(1500)), badge);
    expect(JSON.parse(fallback)).toEqual({ aps: { alert: { title: "Haiyo", body: "你有新消息" }, sound: "default", "thread-id": c, badge }, c });
  });
});

describe("part 3: after a read elsewhere", () => {
  test("a read on the web: one badge-only push to the phone 5 s later — the number alone, priority 5, never stored — then the counter", async () => {
    const { a, b, conversationId } = await pair("web");
    const token = await phone(b);
    const web = await anotherSession(b);
    const first = await say(a, conversationId, "一");
    await say(a, conversationId, "二");
    fake.apns!.reset();
    app.push.flush();
    lines.length = 0;
    await read(web, conversationId, first);
    await app.push.idle();
    clock.advance(BADGE_DEBOUNCE_MS / 2);
    await app.push.idle();
    expect(requests()).toHaveLength(0);
    clock.advance(BADGE_DEBOUNCE_MS / 2);
    await app.push.idle();
    expect(requests()).toHaveLength(1);
    const r = requests()[0]!;
    expect(r.path).toBe(`/3/device/${token}`);
    // One unread message and the pending request: what sync says too. Nothing else: no alert, sound, conversation, thread or name.
    expect(r.body).toBe(JSON.stringify({ aps: { badge: 2 } }));
    expect(await syncNumber(b)).toBe(2);
    expect([r.headers["apns-push-type"], r.headers["apns-priority"], r.headers["apns-expiration"], r.headers["apns-topic"]]).toEqual(["alert", "5", "0", "org.haiyo.app"]);
    expect(r.headers["apns-collapse-id"]).toBeUndefined();
    expect(app.push.flush()).toEqual({ sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {}, badge_sent: 1 });
    const line = lines.find((l) => l.includes('"metric":"push"'));
    expect(line).toContain('"badge_sent":1');
    for (const secret of [b.id, token, conversationId, b.handle]) expect(line).not.toContain(secret);
  });

  test("at most one a minute: a read in the quiet minute is corrected once, at its end; after a quiet minute the next read waits 5 s again", async () => {
    const { a, b, conversationId } = await pair("minute");
    const token = await phone(b);
    const web = await anotherSession(b);
    const s1 = await say(a, conversationId, "一");
    fake.apns!.reset();
    await read(web, conversationId, s1);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token).map((r) => r.body)).toEqual([JSON.stringify({ aps: { badge: 1 } })]);

    // Two reads in the quiet minute (a message between them rings the phone as ever): nothing until the minute is over, then one.
    const s2 = await say(a, conversationId, "二");
    await read(web, conversationId, s2);
    const s3 = await say(a, conversationId, "三");
    await read(web, conversationId, s3);
    fake.apns!.reset();
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(requests()).toHaveLength(0);
    clock.advance(BADGE_QUIET_MS - BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token).map((r) => r.body)).toEqual([JSON.stringify({ aps: { badge: 1 } })]);

    // A minute with no read: nothing, and the person is forgotten — the next read is corrected 5 s after it.
    clock.advance(BADGE_QUIET_MS);
    await app.push.idle();
    expect(requests()).toHaveLength(1);
    await db.query("update friend_requests set status = 'rejected' where to_id = $1", [b.id]);
    const s4 = await say(a, conversationId, "四");
    fake.apns!.reset();
    await read(web, conversationId, s4);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token).map((r) => r.body)).toEqual([JSON.stringify({ aps: { badge: 0 } })]);
  });

  test("the reading session's own phone gets nothing, the person's other phone does; reads of both sessions in one wait tell both", async () => {
    const { a, b, conversationId } = await pair("own");
    const mine = await phone(b);
    const b2 = await anotherSession(b);
    const other = await phone(b2);
    const s1 = await say(a, conversationId, "一");
    fake.apns!.reset();
    await read(b, conversationId, s1);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(requests().map((r) => r.path)).toEqual([`/3/device/${other}`]);

    clock.advance(BADGE_QUIET_MS);
    const s2 = await say(a, conversationId, "二");
    const s3 = await say(a, conversationId, "三");
    fake.apns!.reset();
    await read(b, conversationId, s2);
    await read(b2, conversationId, s3);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(requests().map((r) => r.path).sort()).toEqual([`/3/device/${mine}`, `/3/device/${other}`].sort());
    // A read that moves nothing asks for nothing.
    clock.advance(BADGE_QUIET_MS * 2);
    fake.apns!.reset();
    await read(b2, conversationId, s3);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(requests()).toHaveLength(0);
  });

  test("a phone whose registration moved to another account gets nothing — before the correction, or while it waits to be sent", async () => {
    const { a, b, c, conversationId } = await pair("moved");
    const token = await phone(b);
    const web = await anotherSession(b);
    const s1 = await say(a, conversationId, "一");
    fake.apns!.reset();
    app.push.flush();
    // Moved while the correction waits for its place: the phone is checked when it is sent.
    let reached!: () => void;
    const atGate = new Promise<void>((r) => (reached = r));
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    hook = async (n) => (reached(), await gate, real!.send(n));
    await read(web, conversationId, s1);
    clock.advance(BADGE_DEBOUNCE_MS);
    await atGate;
    await phone(c, token);
    open();
    await app.push.idle();
    hook = null;
    expect(requests()).toHaveLength(0);
    expect(app.push.flush()).toMatchObject({ stale: 1 });

    // Moved before: b has no phone left to correct (nor to ring: the alert of 二 goes nowhere either).
    clock.advance(BADGE_QUIET_MS * 2);
    const s2 = await say(a, conversationId, "二");
    await read(web, conversationId, s2);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(requests()).toHaveLength(0);
  });

  test("a correction never takes an alert's place: with no place free at once it is skipped and counted", async () => {
    const { b } = await pair("busy");
    await phone(b);
    const c = testClock();
    const { n } = own({ setTimer: c.setTimer, unreadTotal: async () => 3, apns: { send: async () => ({ outcome: "failed", why: "overloaded" }), close: async () => {} } });
    n.badgeMayHaveChanged(b.id, "the web's session");
    c.advance(BADGE_DEBOUNCE_MS);
    await n.idle();
    expect(n.flush()).toEqual({ sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {}, badge_skipped_busy: 1 });
  });

  test("the sender: a badge-only push goes only on a place free at once; an alert would wait for one", async () => {
    const busy = sender({ maxInFlight: 1, retryDelaysMs: [] });
    let answer!: (a: { status: number }) => void;
    fake.apns!.answer({ hold: new Promise((r) => (answer = r)) });
    const token = "ab".repeat(32);
    const alert = busy.send({ token, env: "production", collapseId: "c", payload: JSON.stringify({ aps: { alert: { title: "t", body: "b" } } }) });
    await fake.apns!.waitFor(1);
    expect(await busy.send({ token, env: "production", spare: true, payload: JSON.stringify({ aps: { badge: 1 } }) })).toEqual({ outcome: "failed", why: "overloaded" });
    const queued = busy.send({ token, env: "production", collapseId: "c", payload: JSON.stringify({ aps: { alert: { title: "t", body: "b2" } } }) });
    answer({ status: 200 });
    expect(await alert).toEqual({ outcome: "sent" });
    expect(await queued).toEqual({ outcome: "sent" });
    expect(requests()).toHaveLength(2);
    expect(await busy.send({ token, env: "production", spare: true, payload: JSON.stringify({ aps: { badge: 1 } }) })).toEqual({ outcome: "sent" });
    await busy.close();
  });

  test("at most 10 000 people held (past that a read is dropped and counted); the stop leaves no timer", async () => {
    const c = testClock();
    const { n } = own({ setTimer: c.setTimer, unreadTotal: async () => 0 });
    const someone = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    for (let i = 0; i <= BADGE_TIMERS_MAX; i++) n.badgeMayHaveChanged(someone(i), "s");
    // One already held joins its wait, whatever the count.
    n.badgeMayHaveChanged(someone(0), "t");
    expect(c.timers()).toBe(BADGE_TIMERS_MAX);
    expect(n.flush()).toMatchObject({ badge_dropped_cap: 1 });
    await n.close();
    expect(c.timers()).toBe(0);
    n.badgeMayHaveChanged(someone(1), "s");
    expect(c.timers()).toBe(0);
  });
});
