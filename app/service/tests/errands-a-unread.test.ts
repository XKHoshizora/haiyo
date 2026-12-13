import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { deliver, type DeliverDeps } from "../src/errands/deliver.ts";
import { addDelivery, addReport, endErrand, settleErrand } from "../src/errands/store.ts";
import { createApnsClient, type ApnsClient } from "../src/push/apns.ts";
import { createConversationEvents } from "../src/conversations/events.ts";
import { createNotifier, PUSH_BODY } from "../src/push/notify.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { fakeApns, unbadged, type FakeApns } from "./helpers/apns.ts";
import { seedErrand, pinMilestone1 } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands, lane A, A8b (docs/design/2026-11-28-errands-plan.md; T11; X11, X13): in an own conversation B's card, a line and the vault card
 * count as unread (A's own card does not). Receipts, questions and failures share the same window per phone
 * (`pushQuietMinutes`) at the owner's chosen detail. Check also the sync fields — S's `errand` for an owner observing it, an own
 * conversation's live `errands` for its owner — through `GET /api/sync` and `GET /api/conversations/:id`, never for anyone else.
 */
const fake: { apns?: FakeApns } = {};
let real: ApnsClient | null = null;
const apns: ApnsClient = { send: (n) => real!.send(n), close: async (grace) => real?.close(grace) };
const lines: string[] = [];
const { app, db, clock } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  config: SOCIAL_ON,
  agentWorker: false,
  apns,
  logStream: { write: (l) => void lines.push(l) },
});
const PEM = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
beforeAll(async () => {
  fake.apns = await fakeApns();
  real = createApnsClient({ teamId: "ABCDE12345", keyId: "KEY1234567", keyPem: PEM, topic: "org.haiyo.app", origins: { production: fake.apns.url, sandbox: fake.apns.url }, retryDelaysMs: [5, 10] });
});
afterAll(async () => {
  await real?.close();
  await fake.apns?.close();
});

const logged: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void logged.push(o), error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
const deps = (): DeliverDeps => ({ db, log, conversations: app.deps.conversations, push: app.push });

let a: Actor;
let b: Actor;
let c: Actor;
beforeEach(async () => {
  fake.apns!.reset();
  app.push.flush();
  lines.length = 0;
  logged.length = 0;
  clock.reset();
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  c = await signUp(app, "carol");
});

const phone = async (who: Actor): Promise<string> => {
  const token = randomBytes(32).toString("hex");
  expect((await api(app, who, "POST", "/api/push/devices", { token, env: "production" })).status).toBe(200);
  return token;
};
const ownOf = async (agentId: string) => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;
const entry = async (who: Actor, id: string) => (await api(app, who, "GET", "/api/sync")).json.conversations.find((x: { id: string }) => x.id === id);
const unreadOf = async (who: Actor, id: string): Promise<number> => (await entry(who, id)).unread;
const pushes = async (): Promise<number> => {
  await app.push.idle();
  return fake.apns!.requests.length;
};
const errandPushCounts = () => lines.map((l) => JSON.parse(l)).filter((o) => o.metric === "errand_push").map((o) => o.outcome);

async function receivedFor(): Promise<{ errandId: string; y: string; x: string; s: string }> {
  const s = await seedErrand(app, { a, b, state: "open" });
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
  await deliver(deps(), s.errand.id);
  return { errandId: s.errand.id, y: s.y, x: s.x, s: s.s! };
}

describe("unread and push", () => {
  test("B's card: B's unread rises by one and one push naming the caller; a second thread's card 9 min later is unread and coalesced; at 10 min it is pushed", async () => {
    await phone(b);
    const one = await receivedFor();
    const bOwn = await ownOf(one.y);
    expect(await unreadOf(b, bOwn)).toBe(1);
    expect(await pushes()).toBe(1);
    const p = JSON.parse(unbadged(fake.apns!.requests[0]!.body));
    expect(p.c === bOwn && p.aps.alert.body.includes("托办") && p.aps.alert.title !== "Haiyo").toBe(true);
    expect(errandPushCounts()).toEqual(["sent"]);

    clock.advance(9 * 60_000);
    const two = await receivedFor();
    expect(await unreadOf(b, await ownOf(two.y))).toBe(1);
    expect(await pushes()).toBe(1);
    expect(errandPushCounts()).toEqual(["sent", "coalesced"]);

    clock.advance(60_000);
    const three = await receivedFor();
    expect(await unreadOf(b, await ownOf(three.y))).toBe(1);
    expect(await pushes()).toBe(2);
    expect(errandPushCounts()).toEqual(["sent", "coalesced", "sent"]);
    // Never a conversation's id, a person's or a word in the counters.
    expect(lines.filter((l) => l.includes("errand_push")).join("")).not.toContain(bOwn);
  });

  test("only the vault question rings for its owner, never their own card or withdrawal", async () => {
    await phone(a);
    const s = await seedErrand(app, { a, b, state: "holding" });
    const own = s.own;
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    await deliver(deps(), s.errand.id);
    expect(await unreadOf(a, own)).toBe(0);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 }));
    await deliver(deps(), s.errand.id);
    expect(await unreadOf(a, own)).toBe(1);
    await db.tx((t) => endErrand(t, s.errand.id, "withdrawn"));
    await deliver(deps(), s.errand.id);
    expect(await unreadOf(a, own)).toBe(2);
    expect(await pushes()).toBe(1);
    expect(errandPushCounts()).toEqual(["sent"]);
    expect(JSON.parse(fake.apns!.requests[0]!.body).aps.alert.body.includes("保险箱")).toBe(true);
  });

  test("only the addressed owner hears an errand question or failure and they share the card window", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const ta = await phone(a);
    const tb = await phone(b);
    const line = async (code: string, target = false) => {
      await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: target ? b.id : a.id, agentId: target ? s.y : s.x, kind: "line", code }));
      await deliver(deps(), s.errand.id);
      await app.push.idle();
    };
    await line("said");
    expect(await pushes()).toBe(0);
    await line("asks_you", true);
    expect(await pushes()).toBe(1);
    expect(fake.apns!.requests[0]!.path.endsWith(tb)).toBe(true);
    expect(JSON.parse(fake.apns!.requests[0]!.body).aps.alert.body === "这次托办有件事要问你").toBe(true);
    await line("unavailable_self");
    expect(await pushes()).toBe(2);
    expect(fake.apns!.requests[1]!.path.endsWith(ta)).toBe(true);
    expect(JSON.parse(fake.apns!.requests[1]!.body).aps.alert.body !== PUSH_BODY).toBe(true);
    await line("too_long");
    expect(await pushes()).toBe(2);
  });

  test.each(["sender", "none"])("a received card at %s says no more than the chosen preview", async (detail) => {
    await phone(b);
    expect((await api(app, b, "PATCH", "/api/me", { notificationDetail: detail })).status).toBe(200);
    await receivedFor();
    expect(await pushes()).toBe(1);
    const alert = JSON.parse(fake.apns!.requests[0]!.body).aps.alert;
    expect(detail === "none" ? alert.title === "Haiyo" && alert.body === PUSH_BODY : alert.title !== "Haiyo" && alert.body === "发来一条消息").toBe(true);
  });

  test("a question from a muted thread stays quiet in the Agent's chat and the other owner's failure still rings", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await phone(b);
    const first = await phone(a);
    expect((await api(app, b, "PUT", `/api/conversations/${s.s}/mute`, { muted: true })).status).toBe(200);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "line", code: "asks_you" }));
    await deliver(deps(), s.errand.id);
    expect(await pushes()).toBe(0);
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "line", code: "unavailable_self" }));
    await deliver(deps(), s.errand.id);
    expect(await pushes()).toBe(1);
    expect(fake.apns!.requests[0]!.path.endsWith(first)).toBe(true);
  });

  test("muting the thread before a receipt is retried stops the second attempt", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await phone(b);
    let answer!: (a: { status: number }) => void;
    fake.apns!.answer({ hold: new Promise((resolve) => (answer = resolve)) });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver(deps(), s.errand.id);
    await fake.apns!.waitFor(1);
    try {
      expect((await api(app, b, "PUT", `/api/conversations/${s.s}/mute`, { muted: true })).status).toBe(200);
    } finally {
      answer({ status: 500 });
    }
    expect(await pushes()).toBe(1);
  });

  test("a report from a muted thread arrives as an unread message without ringing", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await phone(a);
    expect((await api(app, a, "PUT", `/api/conversations/${s.s}/mute`, { muted: true })).status).toBe(200);
    await db.tx(async (t) => {
      await settleErrand(t, s.errand.id, 72);
      await addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "已完成" });
    });
    await deliver(deps(), s.errand.id);
    expect(await unreadOf(a, s.own)).toBe(2);
    expect(await pushes()).toBe(0);
  });

  test("muting the owner's chat keeps a failure quiet without spending the phone's next errand window", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await phone(a);
    for (const muted of [true, false]) {
      expect((await api(app, a, "PUT", `/api/conversations/${s.own}/mute`, { muted })).status).toBe(200);
      await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "line", code: muted ? "too_long" : "unavailable_self" }));
      await deliver(deps(), s.errand.id);
      expect(await pushes()).toBe(muted ? 0 : 1);
    }
  });

  test("a report counts and is pushed as an Agent's message (as before errands)", async () => {
    await phone(a);
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx(async (t) => {
      await settleErrand(t, s.errand.id, 72);
      await addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "小林知道了" });
    });
    await deliver(deps(), s.errand.id);
    // The report and the done line.
    expect(await unreadOf(a, s.own)).toBe(2);
    expect(await pushes()).toBe(1);
    expect(errandPushCounts()).toEqual([]);
  });
});

describe("the sync fields", () => {
  test("S's errand for each owner observing it (sync and GET /api/conversations/:id); listening while a done errand listens; a third account: nothing", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const want = { id: s.errand.id, state: "open", initiatorId: s.x, targetId: s.y, nextSide: "target", idle: false, listening: false };
    for (const who of [a, b]) {
      expect((await entry(who, s.s!)).errand).toEqual(want);
      expect((await api(app, who, "GET", `/api/conversations/${s.s}`)).json.errand).toEqual(want);
    }
    await db.tx((t) => settleErrand(t, s.errand.id, 72));
    expect((await entry(a, s.s!)).errand).toEqual({ ...want, state: "done", nextSide: null, listening: true });
    await db.query("update errands set listening_until = now() - interval '1 second' where id = $1", [s.errand.id]);
    expect((await entry(b, s.s!)).errand.listening).toBe(false);
    const third = (await api(app, c, "GET", "/api/sync")).json;
    expect(JSON.stringify(third)).not.toMatch(/"errands?"/);
    expect((await api(app, c, "GET", `/api/conversations/${s.s}`)).status).toBe(404);
  });

  test("an own conversation's errands for its owner: the live ones asked from it, nothing once none is live", async () => {
    const one = await seedErrand(app, { a, b, state: "drafting" });
    const two = await seedErrand(app, { a, x: one.x, state: "holding" });
    const ended = await seedErrand(app, { a, x: one.x, b, state: "ended" });
    void ended;
    const got = (await entry(a, one.own)).errands;
    expect(got).toEqual([
      { id: one.errand.id, targetId: one.y, state: "drafting" },
      { id: two.errand.id, targetId: two.y, state: "holding" },
    ]);
    expect((await api(app, a, "GET", `/api/conversations/${one.own}`)).json.errands).toEqual(got);
    // B's own conversation with Y names none of A's errands.
    expect((await entry(b, await ownOf(one.y))).errands).toBeUndefined();
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where owner_id = $1", [a.id]);
    expect((await entry(a, one.own)).errands).toBeUndefined();
    expect(JSON.stringify((await api(app, c, "GET", "/api/sync")).json)).not.toMatch(/"errands?"/);
  });
});

describe("fix round 3: B's card push", () => {
  /** Another service process's notifier on the same database and phones (its own events, no timer). */
  const another = (o: { errandsEnabled?: boolean } = {}) =>
    createNotifier({ db, apns: { send: (n) => real!.send(n), close: async () => {} }, presence: app.realtime, conversations: createConversationEvents(), log: app.log, missing: [], malformed: [], links: true, everyMs: 0, now: clock.now, ...o });
  /** B's card delivered with no push asked (the push is the test's). */
  async function cardWithoutPush(): Promise<{ conversationId: string; ownerId: string; seq: number }> {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver({ db, log, conversations: app.deps.conversations }, s.errand.id);
    const conversationId = await ownOf(s.y);
    const seq = (await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1", [conversationId])).rows[0]!.seq;
    return { conversationId, ownerId: b.id, seq: Number(seq) };
  }

  test("ruling 9: with ERRANDS.enabled false the notifier pushes no errand card", async () => {
    await phone(b);
    const off = another({ errandsEnabled: false });
    off.errandReceived(await cardWithoutPush());
    await off.idle();
    expect(fake.apns!.requests).toHaveLength(0);
    await off.close();
  });

  test("a card read before the phone is asked does not ring or take the next card's quiet window", async () => {
    await phone(b);
    const other = another();
    const card = await cardWithoutPush();
    expect((await api(app, b, "POST", `/api/conversations/${card.conversationId}/read`, { seq: card.seq })).status).toBe(200);
    other.errandReceived(card);
    await other.idle();
    expect(fake.apns!.requests.length).toBe(0);
    expect(other.flush()).toMatchObject({ sent: 0, stale: 1 });
    // The window belongs to a card the phone was told about. Withdrawing the first must let the next through.
    other.errandReceived(await cardWithoutPush());
    await other.idle();
    expect(fake.apns!.requests.length).toBe(1);
    await other.close();
  });

  test("finding 5: the quiet window is the database's — a second process does not ring the same phone inside it", async () => {
    await phone(b);
    await receivedFor();
    expect(await pushes()).toBe(1);
    clock.advance(5 * 60_000);
    const other = another();
    other.errandReceived(await cardWithoutPush());
    await other.idle();
    expect(fake.apns!.requests).toHaveLength(1);
    await other.close();
  });
});
