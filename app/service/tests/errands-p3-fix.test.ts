import type { FastifyBaseLogger } from "fastify";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { BUILT, queueClamp, type Built } from "../src/errands/basis.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { deliver, ownerCardOf, storeAskNames } from "../src/errands/deliver.ts";
import { runEnded } from "../src/errands/engine.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, countMessage, errandOfRun } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { blockPrincipal } from "../src/social/blocks.ts";
import { unfriend } from "../src/social/friends.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { markOf, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pinToPerson } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

pinToPerson();

/**
 * An errand to a person, P3 fix round 1 (etp-P3-review-codex.md; letters A–I of the fix prompt), against the test database with
 * `BUILT.toPerson` pinned: a tagged message is never ordinary history (A); A's interjection ends this card's step and nothing else (B); two
 * replies before X starts are one step (C); a reply while A is consulted changes nothing but the stored message (D); the switches read at
 * admission (E); A's card says declined after P's 不回答 (F); the hot route and the wire (G, the part with the feature built); every change of
 * the card's turns raises its version and pushes A's card (H); the outside endings' one lock order (I). Synthetic data.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, models: gateway, agentWorker: false, config: SOCIAL_ON });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({ ...app.deps.config, social: { ...app.deps.config.social, enabled: true }, errands: { ...app.deps.config.errands, enabled: true, crossOwner: true } });
const T0 = Date.now();
const postDeps = (): PostDeps => ({ db, config: config(), log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}

const OPENING = "小周你好，我主人想约你周末一起去爬山。";

/** A held opening of X to `person` (default 小周), posted: the card open in S. Its id and S. */
async function openCard(person: Actor = zhou): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, person.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

let txn = 0;
const say = (who: Actor, conversation: string, text: string, extra: Record<string, unknown> = {}) =>
  api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `p3f-${++txn}`, ...extra });
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandRow = async (id: string) =>
  (await db.query(
    "select state, end_reason, end_cause, target_turns, initiator_turns, next_side, idle_since, thread_seq::int as thread_seq, consulting, requeued, version::text as version from errands where id = $1",
    [id],
  )).rows[0] as Record<string, unknown>;
const runsOf = async (errandId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; errand_step: string; errand_report: string | null; covers_seq: string; interrupted: string | null }>(
    "select id::text, status, error, errand_step, errand_report, covers_seq::text, interrupted from agent_runs where errand_id = $1 order by created_at, id",
    [errandId],
  )).rows;
const owed = async (errandId: string) => (await db.query("select side, kind from errand_owed where errand_id = $1 order by side, kind", [errandId])).rows;
/** P's live row on X (today's rule lets P's untagged messages through, the visitor's path). */
const liveRow = (agentId = x.id, person = zhou) =>
  db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')`, [agentId, person.id]);
/** A's card in A–X as the page draws it (its seq and the card). */
async function cardOf(errandId: string): Promise<{ seq: number; card: Record<string, unknown> }> {
  const page = await api(app, a, "GET", `/api/conversations/${x.own}/messages?limit=100`);
  const m = (page.json.messages as Array<{ seq: number; system?: { event: string; errandId?: string; card?: Record<string, unknown> } }>).find(
    (m) => m.system?.event === "errand" && m.system.errandId === errandId,
  );
  return { seq: m!.seq, card: m!.system!.card ?? {} };
}

beforeEach(async () => {
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  x = await agentOf(a, "xa", "小助");
  await befriend(app, a, zhou);
});
afterEach(async () => {
  await closeAllSockets();
});

test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

describe("A — a tagged message is not ordinary history", () => {
  test("P answers the card, then (no chip) sends an ordinary message quoting that answer: X's visitor run is given no tagged message — not the opening, not P's answer, not A's words, not the quote", async () => {
    const { id, s } = await openCard();
    const answered = await say(zhou, s, "TAGGED-REPLY 周六可以", { errandReplyOf: id });
    expect(answered.status).toBe(201);
    // X's step (P4's) is not what this looks at: it is set aside.
    await db.query("update agent_runs set status = 'cancelled', error = 'test', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    expect((await say(a, s, "TAGGED-OWNER 带上水")).status).toBe(201);
    await liveRow();
    const plain = await say(zhou, s, "ORDINARY 另外问一下", { replyToSeq: answered.json.message.seq });
    expect(plain.status).toBe(201);
    expect(plain.json.message.errandReplyOf).toBeUndefined();
    expect(await count("agent_runs where conversation_id = $1 and errand_id is null and status = 'queued'", [s])).toBe(1);
    const first = gateway.calls.length;
    gateway.reply("好的。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls[first]!;
    expect(markOf(call)).toBeTruthy();
    const texts = call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n");
    expect(texts).toContain("ORDINARY");
    for (const tagged of [OPENING, "TAGGED-REPLY", "TAGGED-OWNER"]) expect([tagged, texts.includes(tagged)]).toEqual([tagged, false]);
  });
});

describe("B — A's interjection cancels this card's step and nothing else", () => {
  test("X's ordinary visitor reply in S, queued: untouched", async () => {
    const { s } = await openCard();
    await liveRow();
    expect((await say(zhou, s, "在吗？")).status).toBe(201);
    const visitor = (await db.query<{ id: string }>("select id::text from agent_runs where conversation_id = $1 and errand_id is null and status = 'queued'", [s])).rows;
    expect(visitor).toHaveLength(1);
    const res = await say(a, s, "我补充一句");
    expect(res.status).toBe(201);
    expect(res.json.message.errandReplyOf).toBeTruthy();
    expect((await db.query("select status, error from agent_runs where id = $1", [visitor[0]!.id])).rows[0]).toEqual({ status: "queued", error: null });
  });

  test("X's running visitor reply and the visitor's calls waiting in S: untouched (not interrupted, not dropped)", async () => {
    const { s } = await openCard();
    await liveRow();
    expect((await say(zhou, s, "在吗？")).status).toBe(201);
    const run = (await db.query<{ id: string }>("select id::text from agent_runs where conversation_id = $1 and errand_id is null", [s])).rows[0]!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    expect((await say(zhou, s, "还有一件事")).status).toBe(201);
    const waiting = await count("deferred_calls where conversation_id = $1", [s]);
    expect(waiting).toBe(1);
    expect((await say(a, s, "我补充一句")).status).toBe(201);
    expect((await db.query("select status, interrupted from agent_runs where id = $1", [run.id])).rows[0]).toEqual({ status: "running", interrupted: null });
    expect(await count("deferred_calls where conversation_id = $1", [s])).toBe(waiting);
  });

  test("another errand's final in S (an earlier card P declined after replying): untouched; this card's queued step: cancelled owner_spoke", async () => {
    const first = await openCard();
    expect((await say(zhou, first.s, "周六可以", { errandReplyOf: first.id })).status).toBe(201);
    expect((await api(app, zhou, "POST", `/api/errands/${first.id}/decline`, {})).status).toBe(200);
    await app.deps.errands.idle();
    const final = (await runsOf(first.id)).find((r) => r.errand_step === "report" && r.errand_report === "final" && r.status === "queued");
    expect(final).toBeTruthy();
    const second = await openCard();
    expect(second.s).toBe(first.s);
    // This card's own step: owed behind the final (X has a run in S); A's words remove it.
    expect((await say(zhou, second.s, "九点", { errandReplyOf: second.id })).status).toBe(201);
    expect(await owed(second.id)).toEqual([{ side: "initiator", kind: "step" }]);
    expect((await say(a, second.s, "我来回答")).status).toBe(201);
    expect((await db.query("select status, error from agent_runs where id = $1", [final!.id])).rows[0]).toEqual({ status: "queued", error: null });
    expect(await owed(second.id)).toEqual([]);
  });

  test("this card's queued step: cancelled (owner_spoke), nothing owed; this card's running step: interrupted", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    expect((await say(a, s, "我来回答：九点。")).status).toBe(201);
    expect((await runsOf(id))[0]).toMatchObject({ status: "cancelled", error: "owner_spoke" });
    expect(await owed(id)).toEqual([]);
    expect((await say(zhou, s, "那十点？", { errandReplyOf: id })).status).toBe(201);
    const step = (await runsOf(id)).find((r) => r.status === "queued")!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [step.id]);
    expect((await say(a, s, "十点也行")).status).toBe(201);
    expect((await db.query("select status, interrupted from agent_runs where id = $1", [step.id])).rows[0]).toEqual({ status: "running", interrupted: "owner_spoke" });
  });
});

describe("C — two replies of P's before X starts are one step", () => {
  test("the second reply widens the queued step's cover and leaves nothing owed; after X's step completes nothing is queued until P replies again", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    const second = await say(zhou, s, "早上九点？", { errandReplyOf: id });
    expect(second.status).toBe(201);
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "queued", covers_seq: String(second.json.message.seq) });
    expect(await owed(id)).toEqual([]);
    // X's step runs and posts (what P4's post records: X's turn counted, the turn passed to P), then ends done.
    const run = runs[0]!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    const ended = await db.tx(async (t) => {
      await countMessage(t, id, "initiator", "target");
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run.id]);
      const of = (await errandOfRun(t, run.id))!;
      const c = config();
      return runEnded(t, { ...of, id: run.id }, { status: "done" }, queueClamp(c.errands.turnsPerSide, BUILT, c.errands.lifetimeHours), c);
    });
    expect(ended.queued).toBeNull();
    expect(await count("agent_runs where errand_id = $1 and status in ('queued', 'running')", [id])).toBe(0);
    expect(await owed(id)).toEqual([]);
    // P replies again: one step again.
    expect((await say(zhou, s, "好", { errandReplyOf: id })).status).toBe(201);
    expect(await count("agent_runs where errand_id = $1 and status = 'queued'", [id])).toBe(1);
  });
});

describe("D (replaced by task R1a: a card consulting A holds nothing) — a reply while A is consulted gets X's step", () => {
  test("counted as any reply, X's step queued once, the consulting mark kept; the sweep twice → still that one step, the card open", async () => {
    const { id, s } = await openCard();
    // The card as X's consulting post leaves it (P4: X passed it on to A, the turn P's, the thread idle while A decides).
    await db.query("update errands set consulting = 'initiator', idle_since = now() where id = $1", [id]);
    const before = await errandRow(id);
    const res = await say(zhou, s, "我得想想", { errandReplyOf: id });
    expect(res.status).toBe(201);
    expect(await count("messages where conversation_id = $1 and errand_reply_of = $2 and sender_id = $3", [s, id, zhou.id])).toBe(1);
    const after = await errandRow(id);
    expect(after).toMatchObject({ next_side: "initiator", idle_since: null, target_turns: Number(before.target_turns) + 1, consulting: "initiator" });
    const deps = { db, config: config(), log, post: async () => {}, notesPass: () => {}, built: BUILT as Built };
    await sweep(deps);
    await sweep(deps);
    expect((await runsOf(id)).map((r) => [r.status, r.errand_step])).toEqual([["queued", "step"]]);
    expect((await errandRow(id)).state).toBe("open");
  });
});

describe("E — the switches at admission", () => {
  /** `ERRANDS.crossOwner` off while `fn` runs (the app's own configuration object, as the routes read it). */
  async function crossOwnerOff(fn: () => Promise<void>): Promise<void> {
    const E = app.deps.config.errands as { crossOwner: boolean };
    E.crossOwner = false;
    try {
      await fn();
    } finally {
      E.crossOwner = true;
    }
  }

  test("crossOwner off: P's tagged send is errand_closed with nothing stored; /decline is errand_closed and the card is closed (switch)", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    await crossOwnerOff(async () => {
      const res = await say(zhou, s, "好的", { errandReplyOf: id });
      expect([res.status, res.json]).toEqual([409, { error: "errand_closed" }]);
      const declined = await api(app, zhou, "POST", `/api/errands/${id}/decline`, {});
      expect([declined.status, declined.json]).toEqual([409, { error: "errand_closed" }]);
    });
    expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
    expect(await runsOf(id)).toEqual([]);
    // (One life, §1: a switch off is a reason R-open closes the card for — the refused act closes it, as a sweep would.)
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "switch" });
  });
});

describe("F — after P's 不回答, A's card and A's line agree", () => {
  test("A's card reads reason declined (the line is declined_by_person)", async () => {
    const { id } = await openCard();
    expect((await api(app, zhou, "POST", `/api/errands/${id}/decline`, {})).status).toBe(200);
    await app.deps.errands.idle();
    expect((await cardOf(id)).card).toMatchObject({ state: "ended", reason: "declined" });
    expect((await ownerCardOf(db, id, { errandsOn: true, socialOn: true, built: BUILT }))?.reason).toBe("declined");
    const line = (await db.query<{ body: { code: string } }>("select body from messages where conversation_id = $1 and body ->> 'event' = 'errand_line'", [x.own])).rows;
    expect(line.map((l) => l.body.code)).toEqual(["declined_by_person"]);
  });
});

describe("H — every change of the card's turns raises its version and pushes A's card", () => {
  test("P's reply, P's second reply and A's interjection: each a newer version, each pushed to A", async () => {
    const { id, s } = await openCard();
    await app.deps.errands.idle();
    const sock = await connect(app, a);
    const { seq } = await cardOf(id);
    let version = Number((await errandRow(id)).version);
    const pushedAt = async (expected: Record<string, unknown>) => {
      await app.deps.errands.idle();
      const now = Number((await errandRow(id)).version);
      expect(now).toBeGreaterThan(version);
      version = now;
      const pushed = await sock.next((e) => e.type === "message" && e.message?.seq === seq && e.message?.conversationId === x.own && e.message?.system?.card?.version === now);
      expect(pushed.message.system.card).toMatchObject(expected);
    };
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    // (One life, §3: the opening and A's word count nothing; P's burst before X starts is one step, counted once.)
    await pushedAt({ nextSide: "initiator", turns: { initiator: 0, target: 1 } });
    expect((await say(zhou, s, "九点？", { errandReplyOf: id })).status).toBe(201);
    await pushedAt({ nextSide: "initiator", turns: { initiator: 0, target: 1 } });
    expect((await say(a, s, "我来回答")).status).toBe(201);
    await pushedAt({ nextSide: "target", turns: { initiator: 0, target: 1 } });
  });
});

describe("I — one lock order for the outside endings", () => {
  const waiting = async () =>
    (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
  async function untilWaiting(n: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      if ((await waiting()) >= n) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`untilWaiting(${n}): ${await waiting()}`);
  }

  test("an unfriend (A–P) and a block (P → X) at once, with X's step queued: neither rolls back; the card ends once, unreachable", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    const step = (await runsOf(id))[0]!;
    // A third transaction holds X's step row, so the block reaches it (its runs) and the unfriend reaches the card, each waiting.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.tx(async (t) => {
      await t.query("select id from agent_runs where id = $1 for update", [step.id]);
      locked();
      await held;
    });
    await isLocked;
    const base = await waiting();
    const block = db.tx((t) => blockPrincipal(t, zhou.id, x.id, BUILT, true));
    await untilWaiting(base + 1);
    const unfriending = db.tx((t) => unfriend(t, a.id, zhou.id, BUILT, true));
    await untilWaiting(base + 2);
    release();
    await holder;
    const [b, u] = await Promise.allSettled([block, unfriending]);
    expect([b.status, b.status === "rejected" ? String((b as PromiseRejectedResult).reason) : ""]).toEqual(["fulfilled", ""]);
    expect([u.status, u.status === "rejected" ? String((u as PromiseRejectedResult).reason) : ""]).toEqual(["fulfilled", ""]);
    // (One life, §1: each change halts the card; the AfterCommit's `endDeferred` closes it once — made here as the app makes it.)
    await endDeferred({ db, built: BUILT }, id);
    await endDeferred({ db, built: BUILT }, id);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable" });
    // (One life, H5: P had replied — the close queues X's final; no step of X's stands.)
    expect(await count("agent_runs where errand_id = $1 and status in ('queued', 'running') and errand_step = 'step'", [id])).toBe(0);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'line'", [id])).toBe(1);
  });
});

describe("G — the hot route, the feature built", () => {
  /** Every statement sent while `fn` runs and until the app is quiet again (b-quiet's way: `pg.Client.prototype.query`). */
  async function statements(fn: () => Promise<unknown>): Promise<string[]> {
    const texts: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      if (typeof text === "string") texts.push(text);
      return (original as (...x: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      await fn();
      await app.realtime.idle();
      await app.deps.errands.idle();
      await new Promise((r) => setTimeout(r, 50));
      await app.realtime.idle();
    } finally {
      pg.Client.prototype.query = original;
    }
    return texts;
  }
  /** No run left queued or running: each counted send starts from the same state (an owner's message queues X's reply). */
  const quiet = () => db.query("update agent_runs set status = 'cancelled', error = 'test', finished_at = now() where status in ('queued', 'running')");
  /** `fn`'s statements with `BUILT.toPerson` false, then true: [off, on]; each from the same state. */
  async function offThenOn(fn: () => Promise<unknown>): Promise<[string[], string[]]> {
    await quiet();
    Object.assign(BUILT as Built, { toPerson: false });
    let off: string[];
    try {
      off = await statements(fn);
    } finally {
      Object.assign(BUILT as Built, { toPerson: true });
    }
    await quiet();
    return [off, await statements(fn)];
  }

  test("a send without errandReplyOf in a group, a direct chat and the owner's own conversation: the same number of statements built or not", async () => {
    const lin = await signUp(app, "lin");
    await befriend(app, a, lin);
    const conv = await group(app, a, "爬山群", [zhou, lin]);
    const direct = (await db.query<{ c: string }>("select conversation_id as c from direct_pairs where $1::uuid in (a_id, b_id) and $2::uuid in (a_id, b_id)", [a.id, zhou.id])).rows[0]!.c;
    for (const [name, who, where] of [["group", a, conv], ["direct", a, direct], ["own", a, x.own]] as const) {
      // (A first message in each: what a conversation's first send does once is not what is counted.)
      expect((await say(who, where, `${name} 第一句`)).status).toBe(201);
      const [off, on] = await offThenOn(async () => expect((await say(who, where, `${name} 你好`)).status).toBe(201));
      expect([name, on.length]).toEqual([name, off.length]);
      // (Built, the readers' visibility statement also returns the tag — a column of that statement, read in an Agent-social S only: no
      // statement more. Nothing reads `errands` that did not unbuilt.)
      const readsErrands = (ts: string[]) => ts.filter((t) => /\berrands\b/.test(t.replace(/--[^\n]*/g, ""))).length;
      expect([name, readsErrands(on)]).toEqual([name, readsErrands(off)]);
      expect([name, on.filter((t) => !off.includes(t)).length]).toEqual([name, on.filter((t) => /thread_of/.test(t)).length]);
    }
  });

  test("the ordinary wire in an S without a card, by VALUE: the send's answer, history and catch-up say exactly what they say unbuilt", async () => {
    const x2 = await agentOf(a, "xb", "小二");
    const plain = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x2.id)).conversationId);
    await liveRow(x2.id);
    const sent = await say(zhou, plain, "在吗？");
    expect(sent.status).toBe(201);
    const message = sent.json.message as Record<string, unknown>;
    expect(message).toEqual({ conversationId: plain, createdAt: message.createdAt, kind: "text", senderId: zhou.id, seq: message.seq, text: "在吗？" });
    const read = async () => ({
      history: ((await api(app, zhou, "GET", `/api/conversations/${plain}/messages`)).json.messages as Array<Record<string, unknown>>).find((m) => m.seq === message.seq),
      caught: ((await api(app, zhou, "POST", "/api/sync/catchup", { positions: { [plain]: 0 } })).json.messages as Array<Record<string, unknown>>).find((m) => m.conversationId === plain && m.seq === message.seq),
      byA: ((await api(app, a, "GET", `/api/conversations/${plain}/messages`)).json.messages as Array<Record<string, unknown>>).find((m) => m.seq === message.seq),
    });
    const built = await read();
    expect(built.history).toEqual(message);
    expect(built.caught).toEqual(message);
    Object.assign(BUILT as Built, { toPerson: false });
    try {
      expect(await read()).toEqual(built);
    } finally {
      Object.assign(BUILT as Built, { toPerson: true });
    }
  });
});
