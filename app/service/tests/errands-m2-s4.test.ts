import type { FastifyBaseLogger } from "fastify";
import type { WebSocket } from "ws";
import { beforeEach, describe, expect, test } from "vitest";
import type { Db } from "../src/db.ts";
import type { Built } from "../src/errands/basis.ts";
import { bumpCard, cardPushKey, deliver, markCardPush, ownerCardOf, type DeliverDeps } from "../src/errands/deliver.ts";
import { addDelivery, claimTurn, readErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { Hub } from "../src/sync/hub.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S4 (docs/design/2026-12-01-errands-m2-plan.md, the row S4; D8, D7, D9): the vault card's exact consent and 说 while
 * open as an extension — and, first, what this task carries from the S2 and S3 reviews (K1–K5). Lifted through `built` (the pattern of
 * errands-m2-s0b); the app itself is lifted too, so its routes read milestone 2.
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
  built: LIFTED,
});

const log = { info: () => {}, error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  judge.calls.splice(0);
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

/** The card-push mark's generation (`errand_marks.at`, exact), or null when there is none. */
const pushMark = async (errandId: string): Promise<string | null> =>
  (await db.query<{ g: string }>(`select ${exactTs("at")} as g from errand_marks where key = $1`, [cardPushKey(errandId)])).rows[0]?.g ?? null;

/** An open two-owner thread with A's card and B's card delivered. */
async function delivered(): Promise<SeededErrand> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  await deliver({ db, log }, s.errand.id);
  return s;
}

// ---------- K1 (S2 re-review #2, Critical): a card-push mark is let go only once the hub has COMPLETED the push.

/** A socket that takes whatever it is sent. */
const socket = (): WebSocket => ({ on: () => {}, readyState: 1, OPEN: 1, bufferedAmount: 0, send: () => {}, close: () => {} }) as unknown as WebSocket;
/** A hub of its own over `query` (the app's otherwise), A and B connected. */
function hubOver(query: Db["query"] = db.query.bind(db)): Hub {
  const hub = new Hub({ db: { ...db, query } as Db, config: app.deps.config, conversations: app.deps.conversations, social: app.deps.social, reads: app.deps.reads, log });
  hub.attach(socket(), { principalId: a.id, sessionId: "sa" });
  hub.attach(socket(), { principalId: b.id, sessionId: "sb" });
  return hub;
}
const failing: Db["query"] = (async () => {
  throw new Error("render failed");
}) as unknown as Db["query"];

describe("K1: the push is complete before its mark goes", () => {
  test("the hub's pushNoticeAgain completes: true once the push ran (rendered and sent), false when its render failed or the hub stopped before it ran", async () => {
    const s = await delivered();
    const seq = Number((await db.query<{ seq: string }>("select m.seq::text as seq from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'card'", [s.errand.id])).rows[0]!.seq);
    const ok = hubOver();
    const done = ok.pushNoticeAgain(s.own, a.id, seq);
    expect(done).toBeInstanceOf(Promise);
    expect(await done).toBe(true);
    expect(await hubOver(failing).pushNoticeAgain(s.own, a.id, seq)).toBe(false);
    // Stopped with a push still queued behind one in flight: the queued one never ran → false.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = hubOver((async (sql: string, p?: unknown[]) => {
      await gate;
      return db.query(sql, p);
    }) as Db["query"]);
    const first = slow.pushNoticeAgain(s.own, a.id, seq);
    const second = slow.pushNoticeAgain(s.own, a.id, seq);
    slow.stop();
    expect(await second).toBe(false);
    release();
    expect(typeof (await first)).toBe("boolean");
  });

  test("deliver lets the mark go only after the hub completed the push: a render failure leaves it (for the sweep), a completed push clears it", async () => {
    const s = await delivered();
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    const marked = await pushMark(s.errand.id);
    expect(marked).not.toBeNull();
    const deps = (realtime: DeliverDeps["realtime"]): DeliverDeps => ({ db, log, realtime, built: LIFTED });
    await deliver(deps(hubOver(failing)), s.errand.id);
    expect(await pushMark(s.errand.id)).toBe(marked);
    await deliver(deps(hubOver()), s.errand.id);
    expect(await pushMark(s.errand.id)).toBeNull();
  });

  test("a fake realtime that completes nothing (no promise) still counts as pushed (the outbox's tests' doubles) [K1]", async () => {
    const s = await delivered();
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    const pushed: number[] = [];
    await deliver({ db, log, realtime: { pushNoticeAgain: (_c, _o, seq) => void pushed.push(seq) }, built: LIFTED }, s.errand.id);
    expect(pushed.length).toBeGreaterThan(0);
    expect(await pushMark(s.errand.id)).toBeNull();
  });
});

// ---------- K2 (S2 re-review #3): every exported path that schedules a changed card's refresh advances the version exactly once.

/** The card version (`errands.version`) as a number (set far above the clock's microseconds, a raise is exactly + 1). */
const versionOf = async (errandId: string): Promise<number> => Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [errandId])).rows[0]!.v);
const FAR = 4_000_000_000_000_000;

describe("K2: a refresh is never scheduled at the old version", () => {
  test("markCardPush and bumpCard each raise the version exactly once (and mark the push)", async () => {
    const s = await delivered();
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, FAR]);
    await db.tx((t) => markCardPush(t, s.errand.id, LIFTED));
    expect(await versionOf(s.errand.id)).toBe(FAR + 1);
    expect(await pushMark(s.errand.id)).not.toBeNull();
    await db.tx((t) => bumpCard(t, s.errand.id, LIFTED));
    expect(await versionOf(s.errand.id)).toBe(FAR + 2);
  });

  test("a claim scheduled through markCardPush: a copy read before it (a delayed response) carries a strictly older version, so it can never restore the older turns", async () => {
    const s = await delivered();
    const e = (await readErrand(db, s.errand.id))!;
    const delayed = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    await db.tx(async (t) => {
      expect(await claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: e.revision, threadSeq: e.threadSeq, next: "initiator", idle: false })).toBe(true);
      await markCardPush(t, e.id, LIFTED);
    });
    const now = (await ownerCardOf(db, e.id, { errandsOn: true, socialOn: true, built: LIFTED }))!;
    expect(now).toMatchObject({ turns: { initiator: 0, target: 1 }, nextSide: "initiator" });
    expect(delayed.version).toBeLessThan(now.version);
  });
});
