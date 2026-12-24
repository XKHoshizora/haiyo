import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createConversationEvents } from "../src/conversations/events.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { createApnsClient, type ApnsClient, type ApnsNotification } from "../src/push/apns.ts";
import { BADGE_COUNTS_MAX, BADGE_DEBOUNCE_MS, BADGE_QUIET_MS, BADGE_TIMERS_MAX, BANNER_KEPT_MS, createNotifier, namedPayload, type Notifier, type NotifierDeps, type PushStats } from "../src/push/notify.ts";
import { PUSH_PAYLOAD_BYTES } from "../src/push/preview.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { api, befriend, cookieHeaderFrom, group as newGroup, signIn, signUp, type Actor } from "./helpers/actors.ts";
import { fakeApns, type FakeApns } from "./helpers/apns.ts";
import { testClock, useApp } from "./helpers/harness.ts";
import { connect } from "./helpers/ws.ts";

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
/** A group whose invitations were announced: none of them reaches a phone registered after it. */
const group = async (...o: Parameters<typeof newGroup>): Promise<string> => {
  const id = await newGroup(...o);
  await app.push.idle();
  return id;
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
  return { n, post, events };
}

/** A promise and what settles it. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

/** A notifier's counters, added up across `flush`es (each zeroes them): for waiting on one while other work is still out. */
function tally(n: Notifier): () => Required<Pick<PushStats, "coalesced" | "badge_skipped_busy">> {
  const sum = { coalesced: 0, badge_skipped_busy: 0 };
  return () => {
    const s = n.flush();
    sum.coalesced += s.coalesced;
    sum.badge_skipped_busy += s.badge_skipped_busy ?? 0;
    return sum;
  };
}

/** The database, with the phone's ownership check (`stillTheirs`) answered by `answer(i)` at its i-th call (from 1): as stored, none, or a failure. */
function ownership(answer: (i: number) => "stored" | "none" | "fail", onDetail?: () => Promise<void>) {
  let i = 0;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop !== "query") return Reflect.get(target, prop);
      return async (text: unknown, params?: unknown[]) => {
        if (typeof text === "string" && text.includes("notification_detail")) await onDetail?.();
        if (typeof text === "string" && text.includes("d.token = $2 and d.principal_id = $3")) {
          const a = answer(++i);
          if (a === "fail") return Promise.reject(Object.assign(new Error("the phone could not be read"), { code: "57014" }));
          if (a === "none") return Promise.resolve({ rows: [], rowCount: 0 });
        }
        return (target.query as (t: unknown, p?: unknown[]) => Promise<unknown>)(text, params);
      };
    },
  });
  return { db: wrapped as typeof db, checks: () => i };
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
  test("an alert still owed to someone who left during the probe carries their current total", async () => {
    const { a, b, c } = await pair("seat");
    const g = await group(app, a, "群聊", [b, c]);
    const token = await phone(b);
    const asked = deferred<void>();
    const answer = deferred<boolean>();
    const numbers: Promise<number>[] = [];
    const { n, post } = own({
      presence: { hasSocketFor: () => true, probe: () => (asked.resolve(), answer.promise) },
      unreadTotal: (p) => {
        const number = unreadTotal(db, p, app.deps.config).then((x) => x.total);
        numbers.push(number);
        return number;
      },
      apns: { send: async (x) => (await Promise.all(numbers), real!.send(x)), close: async () => {} },
    });
    await post(g, a.id, "1");
    await asked.promise;
    expect(await syncNumber(b)).toBe(2);
    expect((await api(app, b, "DELETE", `/api/conversations/${g}/members/${b.id}`)).status).toBe(200);
    answer.resolve(false);
    await n.idle();
    expect(await syncNumber(b)).toBe(1);
    expect(to(token).map((r) => badgeOf(r.body))).toEqual([1]);
    expect(n.flush()).toMatchObject({ sent: 1, stale: 0 });
  });

  test("a departure while the alert waits for the sender corrects its number and leaves the alert alone", async () => {
    const { a, b, c } = await pair("queued");
    const g = await group(app, a, "群聊", [b, c]);
    const token = await phone(b);
    const waiting = deferred<void>();
    const gate = deferred<void>();
    const numbers: Promise<number>[] = [];
    const { n, post, events } = own({
      unreadTotal: (p) => {
        const number = unreadTotal(db, p, app.deps.config).then((x) => x.total);
        numbers.push(number);
        return number;
      },
      apns: { send: async (x) => (waiting.resolve(), await gate.promise, real!.send(x)), close: async () => {} },
    });
    await post(g, a.id, "1");
    await waiting.promise;
    expect(await Promise.all(numbers)).toEqual([2]);
    // This notifier listens on its own bus. Give it the same after-commit membership change as the app's.
    expect((await api(app, a, "DELETE", `/api/conversations/${g}/members/${b.id}`)).status).toBe(200);
    // The app announces the removal too, with its own reading of the number, which a slow database may leave out. Count it separately so it
    // cannot stand in for the alert held here.
    await app.push.idle();
    expect(to(token)).toHaveLength(1);
    fake.apns!.reset();
    events.publish({ messages: [], conversations: [{ conversationId: g, principalIds: [a.id, b.id, c.id], seatChanged: [b.id] }] }, app.log);
    await Promise.all(numbers);
    gate.resolve();
    await n.idle();
    expect(to(token).map((r) => badgeOf(r.body))).toEqual([1]);
    expect(n.flush()).toMatchObject({ sent: 1, stale: 0 });
  });

  test("with three phones waiting in one conversation, a rename or one departure refreshes only the leaver and keeps every phone's badge", async () => {
    const a = await signUp(app, "bd_three_a");
    const b = await signUp(app, "bd_three_b");
    const c = await signUp(app, "bd_three_c");
    const d = await signUp(app, "bd_three_d");
    const g = await group(app, a, "群聊", [b, c, d]);
    const tb = await phone(b);
    const tc = await phone(c);
    const td = await phone(d);
    const dSession = (await db.query<{ session_id: string }>("select session_id from push_devices where token = $1", [td])).rows[0]!.session_id;
    const dAsked = deferred<void>();
    const dProbe = deferred<boolean>();
    const gate = deferred<void>();
    let waiting = 0;
    const allWaiting = deferred<void>();
    const sent = new Map<string, string | null>();
    const asked: string[] = [];
    const numbers: Promise<number>[] = [];
    let holdRefresh = false;
    const heldRefreshes: Array<() => void> = [];
    hook = async () => ({ outcome: "sent" });
    const n = createNotifier({
      db,
      apns: {
        send: async (x) => {
          if (++waiting === 3) allWaiting.resolve();
          await gate.promise;
          sent.set(x.token, typeof x.payload === "function" ? await x.payload() : x.payload);
          return { outcome: "sent" };
        },
        close: async () => {},
      },
      presence: {
        hasSocketFor: (s) => s === dSession,
        probe: () => (dAsked.resolve(), dProbe.promise),
      },
      conversations: app.deps.conversations,
      log: app.log,
      missing: [],
      malformed: [],
      links: true,
      everyMs: 0,
      read: app.deps.config,
      unreadTotal: (p) => {
        asked.push(p);
        const read = () => unreadTotal(db, p, app.deps.config).then((x) => x.total);
        const r = holdRefresh
          ? new Promise<void>((resolve) => heldRefreshes.push(resolve)).then(read)
          : read();
        numbers.push(r);
        return r;
      },
    });
    owned.push(n);
    expect((await api(app, a, "POST", `/api/conversations/${g}/messages`, { text: "1", clientTxn: `bd${++txn}` })).status).toBe(201);
    await dAsked.promise;
    await vi.waitFor(() => expect(waiting).toBe(2));
    await Promise.all(numbers);
    await new Promise((r) => setImmediate(r));
    dProbe.resolve(false);
    await allWaiting.promise;
    await Promise.all(numbers);
    await new Promise((r) => setImmediate(r));
    asked.length = 0;

    holdRefresh = true;
    // A rename changes nobody's seat: no phone is refreshed.
    expect((await api(app, a, "PATCH", `/api/conversations/${g}`, { title: "改名" })).status).toBe(200);
    expect(asked).toEqual([]);
    // Removing d refreshes only d, never b or c (which would otherwise exhaust BADGE_COUNTS_MAX and strip d's badge).
    expect((await api(app, a, "DELETE", `/api/conversations/${g}/members/${d.id}`)).status).toBe(200);
    expect(asked).toEqual([d.id]);
    // The removal also announces itself to d (a group alert of its own, read later): let that reading through too.
    holdRefresh = false;
    for (const release of heldRefreshes.splice(0)) release();
    await Promise.all(numbers);
    await new Promise((r) => setImmediate(r));
    gate.resolve();
    await n.idle();
    await app.push.idle();
    expect(badgeOf(sent.get(tb)!)).toBe(1);
    expect(badgeOf(sent.get(tc)!)).toBe(1);
    expect(badgeOf(sent.get(td)!)).toBe(0);
  });

  test("a read while a group alert waits for the sender cancels it even without a presence probe", async () => {
    const { a, b, c } = await pair("late");
    const g = await group(app, a, "群聊", [b, c]);
    const token = await phone(b);
    const waiting = deferred<void>();
    const gate = deferred<void>();
    const { n, post } = own({
      apns: { send: async (x) => (waiting.resolve(), await gate.promise, real!.send(x)), close: async () => {} },
    });
    await post(g, a.id, "1");
    await waiting.promise;
    const seq = (await api(app, b, "GET", `/api/conversations/${g}`)).json.lastSeq;
    await read(b, g, seq);
    expect((await api(app, b, "DELETE", `/api/conversations/${g}/members/${b.id}`)).status).toBe(200);
    gate.resolve();
    await n.idle();
    expect(to(token)).toHaveLength(0);
    expect(n.flush()).toMatchObject({ sent: 0, stale: 1 });
  });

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

  test("two messages waiting for a place keep both banners and each reads the number once", async () => {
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
    expect(to(token).map((r) => JSON.parse(r.body).aps.badge).sort()).toEqual([2, 2]);
    expect(n.flush()).toMatchObject({ sent: 2, coalesced: 0 });
  });

  test("a read on another device during the setting lookup cancels even a generic alert whose number is not ready", async () => {
    const { a, b, conversationId } = await pair("during");
    const other = await anotherSession(b);
    await phone(b);
    expect((await api(app, b, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(200);
    // Hold the setting between the two checks. The number finishes only once the sender has either sent or
    // withdrawn the alert: a test in which it happens to be ready would miss the shortcut at 只提示有新消息.
    const asked = deferred<void>();
    const resume = deferred<void>();
    const number = deferred<number>();
    const o = ownership(() => "stored", async () => {
      asked.resolve();
      await resume.promise;
    });
    const { n, post } = own({
      db: o.db,
      unreadTotal: () => number.promise,
      apns: { send: (x) => real!.send(x).finally(() => number.resolve(1)), close: async () => {} },
    });
    await post(conversationId, a.id, "1");
    await asked.promise;
    try {
      const seq = (await api(app, other, "GET", `/api/conversations/${conversationId}`)).json.lastSeq;
      await read(other, conversationId, seq);
    } finally {
      resume.resolve();
    }
    await n.idle();
    expect([o.checks(), requests().length]).toEqual([2, 0]);
    expect(n.flush()).toMatchObject({ sent: 0, stale: 1 });
  });

  test("a phone that cannot be checked gets nothing, even with no preview and no number", async () => {
    const { a, b, conversationId } = await pair("owned");
    const token = await phone(b);
    const today = { aps: { alert: { title: "Haiyo", body: "你有新消息" }, sound: "default", "thread-id": conversationId }, c: conversationId };
    const send = async (answer: (i: number) => "stored" | "none" | "fail", number: () => Promise<number> = async () => 5, onDetail?: () => Promise<void>) => {
      fake.apns!.reset();
      const o = ownership(answer, onDetail);
      const { n, post } = own({ db: o.db, unreadTotal: number });
      await post(conversationId, a.id, "x");
      await n.idle();
      return { bodies: to(token).map((r) => JSON.parse(r.body) as object), checks: o.checks(), stats: n.flush() };
    };
    // The default (named): no alert if either check throws. Even the generic one gives away the conversation.
    let got = await send((i) => (i === 2 ? "fail" : "stored"));
    expect([got.checks, got.bodies.length, got.stats.stale, got.stats.sent]).toEqual([2, 0, 1, 0]);
    got = await send(() => "fail");
    expect([got.checks, got.bodies.length, got.stats.stale, got.stats.sent]).toEqual([1, 0, 1, 0]);
    // Failure of the setting itself can still give the generic alert, but only after a successful final check.
    const noSetting = async () => Promise.reject(new Error("no setting"));
    got = await send((i) => (i === 2 ? "fail" : "stored"), undefined, noSetting);
    expect([got.checks, got.bodies.length, got.stats.stale, got.stats.sent]).toEqual([2, 0, 1, 0]);
    got = await send(() => "stored", undefined, noSetting);
    expect(got.bodies).toEqual([today]);
    expect([got.checks, got.stats.unreadDetail]).toEqual([2, 1]);
    // 只提示有新消息 (the branch a null alert takes too): with a number, a final check after the setting's read, then the number.
    expect((await api(app, b, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(200);
    got = await send(() => "stored");
    expect(got.bodies).toEqual([{ ...today, aps: { ...today.aps, badge: 5 } }]);
    expect(got.checks).toBe(2);
    // …and a phone found another's at that final check gets nothing.
    got = await send((i) => (i === 2 ? "none" : "stored"));
    expect(got.bodies).toEqual([]);
    expect(got.stats.stale).toBe(1);
    const noNumber = async () => Promise.reject(new Error("no number"));
    got = await send((i) => (i === 2 ? "fail" : "stored"), noNumber);
    expect([got.checks, got.bodies.length, got.stats.stale, got.stats.sent]).toEqual([2, 0, 1, 0]);
    got = await send(() => "stored", noNumber);
    expect(got.bodies).toEqual([today]);
    expect(got.checks).toBe(2);
  });

  test(`at most ${BADGE_COUNTS_MAX} readings of the number at once: past that an alert goes without one and a correction is skipped (busy)`, async () => {
    const a = await signUp(app, "bd_cap_a");
    const readers = [await signUp(app, "bd_cap_b"), await signUp(app, "bd_cap_c"), await signUp(app, "bd_cap_d")];
    const g = await group(app, a, "三人", readers);
    const tokens = new Map<string, string>();
    for (const r of readers) tokens.set(await phone(r), r.id);
    await app.push.idle();
    fake.apns!.reset();
    const asked: Array<{ who: string; reading: ReturnType<typeof deferred<number>> }> = [];
    const gate = deferred<void>();
    const c = testClock();
    const { n, post } = own({
      setTimer: c.setTimer,
      unreadTotal: (who) => {
        const reading = deferred<number>();
        asked.push({ who, reading });
        return reading.promise;
      },
      apns: { send: async (x) => (await gate.promise, real!.send(x)), close: async () => {} },
    });
    const seen = tally(n);
    await post(g, a.id, "大家好");
    await vi.waitFor(() => expect(asked).toHaveLength(BADGE_COUNTS_MAX));
    // Both readings still out: a correction now is skipped, counted busy (its phone, not the reading session's).
    n.badgeMayHaveChanged(readers[0]!.id, "the web's session");
    c.advance(BADGE_DEBOUNCE_MS);
    await vi.waitFor(() => expect(seen().badge_skipped_busy).toBe(1));
    expect(asked).toHaveLength(BADGE_COUNTS_MAX);
    for (const x of asked) x.reading.resolve(4);
    gate.resolve();
    await n.idle();
    expect(requests()).toHaveLength(3);
    const counted = new Set(asked.map((x) => x.who));
    for (const r of requests()) {
      const who = tokens.get(r.path.replace("/3/device/", ""))!;
      expect([who, badgeOf(r.body)]).toEqual([who, counted.has(who) ? 4 : undefined]);
    }
  });

  test("two messages posted together keep their own banners and share a single reading", async () => {
    const { a, b, conversationId } = await pair("batch");
    const token = await phone(b);
    let readings = 0;
    const { n, events } = own({ unreadTotal: async () => (++readings, 3) });
    const { rows } = await db.query<MessageRow>(
      `with next as (update conversations set seq = seq + 2 where id = $1 returning seq)
       insert into messages as m (conversation_id, seq, sender_id, kind, body)
       select $1, next.seq - 2 + i, $2, 'text', jsonb_build_object('text', i::text) from next, generate_series(1, 2) as i
       returning ${MESSAGE_COLUMNS}`,
      [conversationId, a.id],
    );
    events.publish({ messages: rows.map(toStored), conversations: [] }, app.log);
    await n.idle();
    expect(readings).toBe(1);
    const banners = to(token).map((r) => JSON.parse(r.body).aps);
    expect(banners.map((p) => p.alert.body).sort().join() === "1,2").toBe(true);
    expect(banners.every((p) => p.badge === 3 && p["thread-id"] === conversationId)).toBe(true);
    expect(new Set(to(token).map((r) => r.headers["apns-collapse-id"])).size).toBe(2);
  });

  test("a waiting alert keeps only the latest preparation's badge: 5 000 repeated announcements folded into it, then it is made", async () => {
    const { a, b, conversationId } = await pair("deep");
    const token = await phone(b);
    const readings: Array<ReturnType<typeof deferred<number>>> = [];
    const reached = deferred<void>();
    const gate = deferred<void>();
    const events = createConversationEvents();
    const n = createNotifier({
      db, presence: app.realtime, conversations: events, log: app.log, missing: [], malformed: [], links: true, everyMs: 0, read: app.deps.config,
      unreadTotal: () => {
        const r = deferred<number>();
        readings.push(r);
        return r.promise;
      },
      apns: { send: async (x) => (reached.resolve(), await gate.promise, real!.send(x)), close: async () => {} },
    });
    owned.push(n);
    const FOLDS = 5_000;
    const { rows } = await db.query<MessageRow>(
      `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages as m (conversation_id, seq, sender_id, kind, body)
       select $1, next.seq, $2, 'text', jsonb_build_object('text', 'm1') from next
       returning ${MESSAGE_COLUMNS}`,
      [conversationId, a.id],
    );
    const messages = rows.map(toStored);
    events.publish({ messages, conversations: [] }, app.log);
    await reached.promise;
    const seen = tally(n);
    // Each its own preparation, a hundred at a time (the pool is not flooded).
    for (let at = 1; at <= FOLDS; at += 100) {
      for (let i = 0; i < 100; i++) events.publish({ messages, conversations: [] }, app.log);
      await vi.waitFor(() => expect(seen().coalesced).toBe(Math.min(at + 99, FOLDS)), { timeout: 30_000 });
    }
    gate.resolve();
    await vi.waitFor(() => expect(to(token)).toHaveLength(1), { timeout: 30_000 });
    const p = JSON.parse(to(token)[0]!.body) as { aps: { alert: { body: string }; badge?: number } };
    expect(p.aps.alert.body === "m1").toBe(true);
    expect(p.aps.badge).toBeUndefined();
    for (const r of readings) r.resolve(1);
    await n.idle();
  }, 180_000);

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

describe("a recalled message's banner (design 2026-12-16-changed-messages.md, Lock-screen previews)", () => {
  const recall = async (who: Actor, conv: string, seq: number) => {
    expect((await api(app, who, "POST", `/api/conversations/${conv}/messages/${seq}/recall`, {})).status).toBe(200);
    await app.push.idle();
  };

  test("its words go from the phone: one quiet line in the same banner's place, with the number as it is now, and nothing of the message or its sender", async () => {
    const { a, b, conversationId } = await pair("recall");
    const token = await phone(b);
    await say(a, conversationId, "一");
    const seq = await say(a, conversationId, "CANARY-WORDS 发错人了");
    const banner = to(token)[1]!;
    expect(JSON.parse(banner.body).aps.alert.body).toBe("CANARY-WORDS 发错人了");
    fake.apns!.reset();
    app.push.flush();
    await recall(a, conversationId, seq);
    expect(requests()).toHaveLength(1);
    const line = to(token)[0]!;
    // The whole payload: no sound, no name, no word of it; the first message and the request still count.
    expect(line.body).toBe(
      JSON.stringify({ aps: { alert: { title: "Haiyo", body: "一条消息已撤回" }, "interruption-level": "passive", "thread-id": conversationId, badge: 2 }, c: conversationId }),
    );
    expect(await syncNumber(b)).toBe(2);
    expect(line.headers["apns-collapse-id"]).toBe(banner.headers["apns-collapse-id"]);
    // Kept for a phone that is off, as the banner it replaces is.
    expect(Number(line.headers["apns-expiration"])).toBeGreaterThan(0);
    expect(app.push.flush()).toMatchObject({ sent: 1, failed: {} });
    // A repeat of the recall changes nothing, on the phone neither.
    await recall(a, conversationId, seq);
    expect(requests()).toHaveLength(1);
  });

  test("only where the banner went: a phone in front or muted when the message came hears nothing of its recall; one whose person read it on the web since still has the words, and loses them", async () => {
    const { a, b, c } = await pair("where");
    const d = await signUp(app, "bd_where_d");
    const g = await group(app, a, "群聊", [b, c, d]);
    const [tb, tc, td] = [await phone(b), await phone(c), await phone(d)];
    const front = await connect(app, c);
    expect((await api(app, d, "PUT", `/api/conversations/${g}/mute`, { muted: true })).status).toBe(200);
    const seq = await say(a, g, "发错群了");
    expect(requests().map((r) => r.path)).toEqual([`/3/device/${tb}`]);
    front.close();
    await read(await anotherSession(b), g, seq);
    fake.apns!.reset();
    await recall(a, g, seq);
    expect(to(tb)).toHaveLength(1);
    expect([to(tc), to(td)]).toEqual([[], []]);
    expect(JSON.parse(to(tb)[0]!.body).aps.alert.body).toBe("一条消息已撤回");
  });

  test("a phone whose banner APNs refused is told nothing; one whose answer never came may have it, and is", async () => {
    const { a, b, conversationId } = await pair("refused");
    const token = await phone(b);
    fake.apns!.answer({ status: 400, reason: "BadPriority" });
    const refused = await say(a, conversationId, "一");
    expect(app.push.flush()).toMatchObject({ sent: 0, failed: { rejected: 1 } });
    fake.apns!.reset();
    await recall(a, conversationId, refused);
    expect(requests()).toEqual([]);

    // Every attempt's connection breaks once the push is out: APNs may have taken any of them.
    fake.apns!.answer("reset", "reset");
    const unanswered = await say(a, conversationId, "二");
    expect(app.push.flush()).toMatchObject({ sent: 0, failed: { network: 1 } });
    fake.apns!.reset();
    await recall(a, conversationId, unanswered);
    expect(to(token).map((r) => JSON.parse(r.body).aps.alert.body)).toEqual(["一条消息已撤回"]);
  });

  test("a recall that comes while the banner is still out waits for APNs' answer: the line follows a banner that was taken, and nothing follows one refused", async () => {
    const { a, b, conversationId } = await pair("out");
    const token = await phone(b);
    for (const [status, lines] of [[200, 1], [400, 0]] as const) {
      fake.apns!.reset();
      const answer = deferred<{ status: number; reason?: string }>();
      fake.apns!.answer({ hold: answer.promise });
      const sent = await api(app, a, "POST", `/api/conversations/${conversationId}/messages`, { text: "发错人了", clientTxn: `bd${++txn}` });
      expect(sent.status).toBe(201);
      await fake.apns!.waitFor(1);
      expect((await api(app, a, "POST", `/api/conversations/${conversationId}/messages/${sent.json.message.seq}/recall`, {})).status).toBe(200);
      expect(to(token)).toHaveLength(1);
      answer.resolve({ status, ...(status === 400 ? { reason: "BadPriority" } : {}) });
      await app.push.idle();
      expect(to(token).slice(1).map((r) => JSON.parse(r.body).aps.alert.body)).toEqual(Array(lines).fill("一条消息已撤回"));
    }
  });

  test("a phone that changed hands since is told nothing; and a banner is remembered only as long as its message can be recalled", async () => {
    const { a, b, c, conversationId } = await pair("hands");
    const token = await phone(b);
    const seq = await say(a, conversationId, "一");
    await phone(c, token);
    fake.apns!.reset();
    await recall(a, conversationId, seq);
    expect(requests()).toEqual([]);

    await phone(b, token);
    const later = await say(a, conversationId, "二");
    fake.apns!.reset();
    clock.advance(BANNER_KEPT_MS);
    app.push.messageRecalled(conversationId, later);
    await app.push.idle();
    expect(requests()).toEqual([]);
  });
});

describe("part 3: after a read elsewhere", () => {
  test("a read on the web: one badge-only push to the phone after the short wait — the number alone, priority 10, never stored — then the counter", async () => {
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
    expect([r.headers["apns-push-type"], r.headers["apns-priority"], r.headers["apns-expiration"], r.headers["apns-topic"]]).toEqual(["alert", "10", "0", "org.haiyo.app"]);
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

  test("the reading session's own phone gets nothing, the person's other phone does; of two sessions reading in one wait, the latest reader's is spared", async () => {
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
    expect(requests().map((r) => r.path)).toEqual([`/3/device/${mine}`]);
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

  test("a correction the sender has no room for is skipped and counted", async () => {
    const { b } = await pair("busy");
    await phone(b);
    const c = testClock();
    const { n } = own({ setTimer: c.setTimer, unreadTotal: async () => 3, apns: { send: async () => ({ outcome: "failed", why: "overloaded" }), close: async () => {} } });
    n.badgeMayHaveChanged(b.id, "the web's session");
    c.advance(BADGE_DEBOUNCE_MS);
    await n.idle();
    expect(n.flush()).toEqual({ sent: 0, removed: 0, present: 0, coalesced: 0, stale: 0, failed: {}, badge_skipped_busy: 1 });
  });

  test("the sender: a badge-only push takes a place only while half of them are free — an alert arriving after it still gets one", async () => {
    const busy = sender({ maxInFlight: 4, retryDelaysMs: [] });
    const token = "ab".repeat(32);
    const alert = (body: string) => busy.send({ token, env: "production", collapseId: "c", payload: JSON.stringify({ aps: { alert: { title: "t", body } } }) });
    const correction = () => busy.send({ token, env: "production", spare: true, payload: JSON.stringify({ aps: { badge: 1 } }) });
    const held: Array<(a: { status: number }) => void> = [];
    const hold = () => ({ hold: new Promise<{ status: number }>((r) => held.push(r)) });
    // Three of four places in use: the correction is skipped; the alert after it gets the last place at once.
    fake.apns!.answer(hold(), hold(), hold(), hold());
    const out = [alert("1"), alert("2"), alert("3")];
    await fake.apns!.waitFor(3);
    expect(await correction()).toEqual({ outcome: "failed", why: "overloaded" });
    out.push(alert("4"));
    await fake.apns!.waitFor(4);
    expect(requests()).toHaveLength(4);
    for (const r of held.splice(0)) r({ status: 200 });
    for (const o of await Promise.all(out)) expect(o).toEqual({ outcome: "sent" });
    // Two of four in use: half are free, the correction goes.
    fake.apns!.answer(hold(), hold());
    const two = [alert("5"), alert("6")];
    await fake.apns!.waitFor(6);
    expect(await correction()).toEqual({ outcome: "sent" });
    for (const r of held.splice(0)) r({ status: 200 });
    await Promise.all(two);
    // (The correction is the one APNs is told never to store: the last sent, after the six alerts.)
    expect(requests().map((r) => r.headers["apns-expiration"] === "0")).toEqual([false, false, false, false, false, false, true]);
    expect(requests().every((r) => r.headers["apns-priority"] === "10")).toBe(true);
    await busy.close();
  });

  test("a read whose correction cannot be asked for still answers what it committed", async () => {
    const { a, b, conversationId } = await pair("throw");
    const web = await anotherSession(b);
    const seq = await say(a, conversationId, "一");
    const asked = app.push.badgeMayHaveChanged;
    app.push.badgeMayHaveChanged = () => {
      throw new Error("BADGE-CANARY");
    };
    try {
      const r = await api(app, web, "POST", `/api/conversations/${conversationId}/read`, { seq });
      expect([r.status, r.json]).toEqual([200, { readSeq: seq }]);
    } finally {
      app.push.badgeMayHaveChanged = asked;
    }
    expect(await syncNumber(b)).toBe(1); // the pending request alone: the read is stored
    const line = lines.find((l) => l.includes("BADGE-CANARY"));
    expect(line).toContain("a badge correction could not be asked for");
    for (const secret of [b.id, conversationId]) expect(line).not.toContain(secret);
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

  test("an observer reading a watched group or a promoted speaker reading below the attention floor schedules no badge-only push", async () => {
    const a = await signUp(app, "bd_seat_a");
    const b = await signUp(app, "bd_seat_b");
    const c = await signUp(app, "bd_seat_c");
    const g = await group(app, a, "群聊", [b, c]);
    const token = await phone(b);
    const web = await anotherSession(b);
    await db.query("update memberships set role = 'observer', seat_version = 2 where conversation_id = $1 and principal_id = $2", [g, b.id]);
    const s1 = await say(a, g, "一");
    const s2 = await say(a, g, "二");
    fake.apns!.reset();
    app.push.flush();
    // Reading as an observer never changes the app icon's number.
    await read(web, g, s1);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token)).toHaveLength(0);
    expect(app.push.flush().badge_sent).toBeUndefined();

    // Promoted to speaker with attention_after_seq at s2: reading s2 is at the floor, so no badge push;
    // reading a later message s3 above the floor schedules one.
    await db.query("update memberships set role = 'speaker', seat_version = 3, attention_after_seq = $3 where conversation_id = $1 and principal_id = $2", [g, b.id, s2]);
    await read(web, g, s2);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token)).toHaveLength(0);

    const s3 = await say(a, g, "三");
    fake.apns!.reset();
    await read(web, g, s3);
    clock.advance(BADGE_DEBOUNCE_MS);
    await app.push.idle();
    expect(to(token).map((r) => r.body)).toEqual([JSON.stringify({ aps: { badge: 0 } })]);
  });
});
