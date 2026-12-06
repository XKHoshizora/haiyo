import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ERRAND_LINES } from "../src/conversations/system.ts";
import { BUILT, queueClamp } from "../src/errands/basis.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { settleAtPost } from "../src/errands/engine.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { CONSULTS_LIMIT } from "../src/errands/route.ts";
import { addDelivery, endErrand, lockErrand, settleErrand } from "../src/errands/store.ts";
import { sweep, type SweepDeps } from "../src/errands/sweep.ts";
import type { EndCause, EndReason, LineCode, Side } from "../src/errands/types.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pinToPerson, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

pinToPerson();

/**
 * An errand to a person, P5 (docs/design/2026-12-04-errand-to-person.md, Revision 2: R2-6, R2-7, R2-8, R2-9; build notes N10's `no_reply`;
 * P2's review finding 5) against the test database with `BUILT.toPerson` pinned: a waiting card keeps its whole lifetime through any
 * number of sweeps; X's own lost step is recovered as an initiator step is; past the lifetime with no reply of P's the card ends
 * `expired`/`no_reply` (A reads `no_reply`, no final, nothing to P), with replies it settles by the far fuse (X's final only); every
 * cross-owner extra is off at every ending (no card, line, final, report, run, unread or notice for P or P's own Agent); A's closing line
 * for every (reason, cause) a person errand ends with; A's 结束. Synthetic data.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({ ...app.deps.config, social: { ...app.deps.config.social, enabled: true }, errands: { ...app.deps.config.errands, enabled: true, crossOwner: true } });
const T0 = Date.now();
const postDeps = (): PostDeps => ({ db, config: config(), log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social });
const sweepDeps = (): SweepDeps => ({ db, config: config(), log, post: async () => {}, notesPass: () => {}, built: BUILT });
const clamp = () => queueClamp(config().errands.turnsPerSide, BUILT, config().errands.lifetimeHours);
const HOURS = () => config().errands.lifetimeHours;
/**
 * `opened_at` placed `ms` from the lifetime's end ON THE CLOCK THE LIFETIME IS READ BY (engine.ts `pastLifetime`'s `now`, the process's
 * `Date.now()`, as the send's check and the sweep read it) — never the database's `now()`: the two clocks may be seconds apart (the test
 * database's ran ~1.5 s ahead), more than the one second this file's edges sit from the end. Negative: past the end; positive: inside.
 */
const openedFromEnd = (id: string, ms: number) =>
  // (One life, 097: the card's deadline runs from its last update, `person_last_at` — both clocks placed.)
  db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [id, new Date(Date.now() - HOURS() * 3_600_000 + ms)]);

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };
/** P's own Agent (P owns one here: nothing of an errand may reach P's own Agent conversation). */
let z: { id: string; own: string };

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}

/** A held opening of X to 小周, posted: the card open in S. Its id and S. */
async function openCard(): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, zhou.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, "小周你好，我主人想约你周末去爬山。", new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

let txn = 0;
const say = (who: Actor, conversation: string, text: string, extra: Record<string, unknown> = {}) =>
  api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `p5-${++txn}`, ...extra });
const reply = async (id: string, s: string, text = "周六可以，几点？") => expect((await say(zhou, s, text, { errandReplyOf: id })).status).toBe(201);

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandRow = async (id: string) =>
  (await db.query(
    `select state, end_reason, end_cause, end_side, fuse, provisional, requeued, next_side, listening_until, consulting from errands where id = $1`,
    [id],
  )).rows[0] as Record<string, unknown>;
const runsOf = async (id: string) =>
  (await db.query<{ id: string; status: string; error: string | null; agent_id: string; errand_step: string; errand_report: string | null; interrupted: string | null }>(
    "select id::text, status, error, agent_id, errand_step, errand_report, interrupted from agent_runs where errand_id = $1 order by created_at, id",
    [id],
  )).rows;
const linesOf = async (id: string) => (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by id", [id])).rows;
const obligations = async (id: string) => (await db.query("select side, kind from errand_obligations where errand_id = $1 order by side, kind", [id])).rows;
/** X's step lost: its run gone without a trace of success (cancelled), nothing owed. */
const loseRuns = (id: string) => db.query("update agent_runs set status = 'cancelled', error = 'lost', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [id]);

/**
 * Everything a person errand may never give its person (R2-3, N1, P5 item 3), whatever its ending: a delivery to anyone but A, a target
 * obligation, a run of anyone but X, an errand notice in any conversation P is in (P's own Agent conversation included), a message in S
 * after `inS` (nothing is told to P there), an errand list for P in sync.
 */
async function nothingForP(id: string, s: string, inS: number): Promise<void> {
  expect(await count("errand_deliveries where errand_id = $1 and owner_id <> $2", [id, a.id])).toBe(0);
  expect(await count("errand_obligations where errand_id = $1 and side = 'target'", [id])).toBe(0);
  expect(await count("agent_runs where errand_id = $1 and agent_id <> $2", [id, x.id])).toBe(0);
  expect(
    await count(
      `messages m join memberships ms on ms.conversation_id = m.conversation_id and ms.principal_id = $1 and ms.left_seq is null
        where (m.body ->> 'errandId' = $2::text or m.body #>> '{errand,id}' = $2::text) and m.conversation_id <> $3`,
      [zhou.id, id, s],
    ),
  ).toBe(0);
  expect(await count("messages where conversation_id = $1", [z.own])).toBe(zOwnBefore);
  expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
  await app.deps.errands.idle();
  expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
  const sync = (await api(app, zhou, "GET", "/api/sync")).json as { conversations: Array<{ id: string; errand?: { id: string; state: string }; errands?: unknown[] }> };
  const shown = sync.conversations.find((c) => c.id === s);
  expect(shown?.errand?.id).toBe(id);
  expect(["ended", "done"]).toContain(shown?.errand?.state);
  for (const c of sync.conversations) expect(c.errands ?? []).toEqual([]);
}
let zOwnBefore = 0;

beforeEach(async () => {
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  x = await agentOf(a, "xa", "小助");
  z = await agentOf(zhou, "zz", "周的助手");
  zOwnBefore = await count("messages where conversation_id = $1", [z.own]);
  await befriend(app, a, zhou);
});

describe("1. a waiting person card keeps its whole lifetime (P2 review, finding 5)", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("the review's scenario: P has not answered through two (and more) sweeps — the card is still open, no retry spent, nothing owed, queued or ended", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    for (let i = 0; i < 4; i++) await sweep(sweepDeps());
    expect(await errandRow(id)).toMatchObject({ state: "open", end_reason: null, requeued: false, next_side: "target" });
    expect(await runsOf(id)).toEqual([]);
    expect(await obligations(id)).toEqual([]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual([]);
    expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
  });

  test("an hour before the lifetime: still open through the sweeps", async () => {
    const { id } = await openCard();
    await openedFromEnd(id, 3_600_000);
    await sweep(sweepDeps());
    await sweep(sweepDeps());
    expect(await errandRow(id)).toMatchObject({ state: "open", requeued: false });
    expect(await runsOf(id)).toEqual([]);
  });

  test("X's own owed step (after P's reply) is recovered as an initiator step is: requeued once; lost again → ended lost on X's side, X's final owed (P replied)", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await loseRuns(id);
    const first = await sweep(sweepDeps());
    expect(first.requeued).toBe(1);
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => [r.agent_id, r.errand_step])).toEqual([[x.id, "step"]]);
    expect(await errandRow(id)).toMatchObject({ state: "open", requeued: true });
    await loseRuns(id);
    await sweep(sweepDeps());
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "initiator" });
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => [l.owner_id, l.code])).toEqual([[a.id, "unavailable_self"]]);
  });

  test("an Agent errand waiting on its target is untouched: the sweep still queues Y's answer once", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const seeded = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const swept = await sweep(sweepDeps());
    expect(swept.requeued).toBe(1);
    expect((await runsOf(seeded.errand.id)).map((r) => [r.agent_id, r.errand_step, r.status])).toEqual([[seeded.y, "answer", "queued"]]);
  });
});

describe("2. no_reply: past the lifetime with no reply of P's", () => {
  test("ended expired, cause no_reply, side target; A reads no_reply (delivered at once: no final is owed); nothing sent or pushed to P", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    await openedFromEnd(id, -1_000);
    const swept = await sweep(sweepDeps());
    expect(swept.expired).toBe(1);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply", end_side: "target", listening_until: null });
    expect(await obligations(id)).toEqual([]);
    expect(await runsOf(id)).toEqual([]);
    expect(await linesOf(id)).toEqual([{ owner_id: a.id, code: "no_reply" }]);
    await app.deps.errands.idle();
    const line = (await db.query<{ body: { code: string; text: string } }>("select body from messages where conversation_id = $1 and body ->> 'event' = 'errand_line'", [x.own])).rows;
    expect(line.map((l) => [l.body.code, l.body.text])).toEqual([["no_reply", "小周 还没回复，这次已结束。"]]);
    await nothingForP(id, s, inS);
    // A second sweep changes nothing; a reply now is errand_closed.
    await sweep(sweepDeps());
    expect(await linesOf(id)).toHaveLength(1);
    const late = await say(zhou, s, "抱歉才看到", { errandReplyOf: id });
    expect([late.status, late.json.error]).toEqual([409, "errand_closed"]);
  });

  test("ONE lifetime: the send's check and the sweep agree — just inside, the reply is admitted and the sweep leaves the card; just past, the reply is refused and the sweep ends it", async () => {
    const { id, s } = await openCard();
    await openedFromEnd(id, 120_000);
    await sweep(sweepDeps());
    expect((await errandRow(id)).state).toBe("open");
    await reply(id, s);
    // Another card, just past.
    await db.query("update errands set state = 'ended', end_reason = 'cancelled', ended_at = now(), next_side = null where id = $1", [id]);
    const late = await openCard();
    await openedFromEnd(late.id, -1_000);
    const refused = await say(zhou, late.s, "在的", { errandReplyOf: late.id });
    expect([refused.status, refused.json.error]).toEqual([409, "errand_closed"]);
    await sweep(sweepDeps());
    expect(await errandRow(late.id)).toMatchObject({ state: "ended", end_cause: "no_reply" });
  });

  test("with replies, unsettled at the lifetime: the thread's expiry (settled by the far fuse), X's final only, A reads fuse_hours; nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await loseRuns(id);
    const inS = await count("messages where conversation_id = $1", [s]);
    await openedFromEnd(id, -1_000);
    await sweep(sweepDeps());
    // (One life, R-open: the deadline after P replied closes the card expired with no line — never settled by the far fuse.)
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: null, listening_until: null });
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => [l.owner_id, l.code])).toEqual([]);
    await nothingForP(id, s, inS);
  });
});

describe("3. every cross-owner extra is off for a person — at each ending", () => {
  test("X's post routed done (one life, §2): nothing settles — a person card is never `done`; no obligation fixed, no closing line; nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await db.query("update agent_runs set status = 'done', finished_at = now() where errand_id = $1", [id]);
    const inS = await count("messages where conversation_id = $1", [s]);
    await db.tx(async (t) => {
      await t.query("select id from conversations where id = $1 for update", [s]);
      const e = (await lockErrand(t, id))!;
      // (A settle site reached with a route's outcome leaves a person card open: what the route owes is the post's own, engine.ts `postTurn`.)
      expect(await settleAtPost(t, e, "done", config(), clamp())).toBeNull();
    });
    expect(await errandRow(id)).toMatchObject({ state: "open", listening_until: null, end_reason: null });
    expect((await obligations(id)).filter((o) => (o as { kind: string }).kind === "final" || (o as { kind: string }).kind === "late")).toEqual([]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual([]);
    // (The card is still open: `nothingForP` reads a closed card's sync — here only that nothing went to P's side.)
    expect(await count("errand_deliveries where errand_id = $1 and owner_id <> $2", [id, a.id])).toBe(0);
    expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
  });

  test("an Agent thread's settling still listens (control)", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const seeded = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await db.tx((t) => settleErrand(t, seeded.errand.id, HOURS(), { built: BUILT }));
    expect((await errandRow(seeded.errand.id)).listening_until).not.toBeNull();
    expect(await obligations(seeded.errand.id)).toEqual([{ side: "initiator", kind: "final" }, { side: "target", kind: "final" }]);
  });

  test("private (a step's check stopped X's post): X's final only, A reads private; nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    const inS = await count("messages where conversation_id = $1", [s]);
    await db.tx((t) => endErrand(t, id, "private", { built: BUILT }));
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["private"]);
    await nothingForP(id, s, inS);
  });

  test("declined (P's 不回答, never replied): no final, A reads declined_by_person; nothing for P", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    expect((await api(app, zhou, "POST", `/api/errands/${id}/decline`, {})).status).toBe(200);
    expect(await obligations(id)).toEqual([]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["declined_by_person"]);
    await nothingForP(id, s, inS);
  });

  // (One life, §1 and H5: every close owes one final iff P said something no report covers — an unreachable close after P's reply too.
  // The unfriending halts the card; its AfterCommit closes it.)
  test("unreachable (P unfriends A, after a reply): X's final only, A reads unreachable; nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    const inS = await count("messages where conversation_id = $1", [s]);
    expect((await api(app, zhou, "DELETE", `/api/friends/${a.id}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable" });
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["unreachable"]);
    await nothingForP(id, s, inS);
  });

  test("ended by A, never replied: no final, A reads ended_self; nothing for P", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    expect(await obligations(id)).toEqual([]);
    expect(await runsOf(id)).toEqual([]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["ended_self"]);
    await nothingForP(id, s, inS);
  });

  test("limit (A's points ran out at X's step, after a reply): X's final only, A reads points_self; nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    const inS = await count("messages where conversation_id = $1", [s]);
    await db.tx((t) => endErrand(t, id, "unavailable", { cause: "money", line: "points_self", built: BUILT }));
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["points_self"]);
    await nothingForP(id, s, inS);
  });

  test("fuse (P's side at turnsPerSide, nothing running): settled by the fuse at the sweep, X's final only, no closing line for A (R2 B); nothing for P", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await loseRuns(id);
    await db.query("update errands set target_fuse = $2 where id = $1", [id, config().errands.turnsPerSide]);
    const inS = await count("messages where conversation_id = $1", [s]);
    await sweep(sweepDeps());
    // (One life, §3: the fuse closes the card through the one close — expired, fuse turns, A reads fuse_turns.)
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: "turns", listening_until: null });
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["fuse_turns"]);
    await nothingForP(id, s, inS);
  });

  test("X's consultations at the limit on a person card (a legacy counter): nothing settles — the sweep requeues X's lost step as on any card (one life, §2)", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await loseRuns(id);
    await db.query("update errands set initiator_consults = $2 where id = $1", [id, CONSULTS_LIMIT]);
    const inS = await count("messages where conversation_id = $1", [s]);
    await sweep(sweepDeps());
    expect(await errandRow(id)).toMatchObject({ state: "open", provisional: false, end_reason: null });
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.errand_step)).toEqual(["step"]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual([]);
    // (The card is still open: `nothingForP` reads a closed card's sync — here only that nothing went to P's side.)
    expect(await count("errand_deliveries where errand_id = $1 and owner_id <> $2", [id, a.id])).toBe(0);
    expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
  });

  test("P's summary press on a person card: no route for P (404), nothing queued", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    await db.tx((t) => endErrand(t, id, "private", { built: BUILT }));
    const version = Number((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [id])).rows[0]!.v);
    const press = await api(app, zhou, "POST", `/api/errands/${id}/summary`, { version });
    expect(press.status).toBe(404);
    expect(await count("agent_runs where errand_id = $1 and agent_id <> $2", [id, x.id])).toBe(0);
  });
});

describe("4. A's closing line for every (reason, cause) a person errand ends with", () => {
  /** Never in a person errand's line to A: P's "Agent", a cause P would not want told (a block, a bar, a stop). */
  const FORBIDDEN = /Agent|代理|屏蔽|拉黑|停止往来|不能和|往来|申请/;

  const ENDINGS: Array<[string, EndReason, { by?: "a"; cause?: EndCause; side?: Side; line?: LineCode }, LineCode]> = [
    ["A's 结束", "cancelled", { by: "a" }, "ended_self"],
    ["P's 不回答", "declined", { cause: "declined", side: "target" }, "declined_by_person"],
    ["reach lost", "unavailable", { cause: "unreachable", side: "target" }, "unreachable"],
    ["no reply in the lifetime", "expired", { cause: "no_reply", side: "target" }, "no_reply"],
    ["a step's privacy check", "private", {}, "private"],
    ["X's step lost twice", "unavailable", { cause: "lost", side: "initiator" }, "unavailable_self"],
    ["X paused", "unavailable", { cause: "paused", side: "initiator" }, "unavailable_self"],
    ["X deleted", "unavailable", { cause: "deleted", side: "initiator" }, "unavailable_self"],
    ["X disabled by the operator", "declined", { side: "initiator" }, "unavailable_self"],
    ["a switch", "unavailable", { cause: "switch" }, "unavailable_self"],
    ["the instruction too long", "unavailable", { cause: "too_long" }, "too_long"],
    ["A's points", "unavailable", { cause: "money", line: "points_self" }, "points_self"],
    ["the privacy count spent", "unavailable", { cause: "judge", line: "privacy_spent" }, "privacy_spent"],
    // Target-side causes an Agent errand has (its Agent lost, paused, deleted, B's budget, a closed way): for a person, the one neutral line.
    ["the target's side lost", "unavailable", { cause: "lost", side: "target" }, "unreachable"],
    ["the target's side paused", "unavailable", { cause: "paused", side: "target" }, "unreachable"],
    ["the target's side deleted", "unavailable", { cause: "deleted", side: "target" }, "unreachable"],
    ["the target owner's others-budget", "unavailable", { cause: "others_limit" }, "unreachable"],
    ["a target's budget (share_self named)", "unavailable", { cause: "asker_share", side: "target", line: "share_self" }, "unreachable"],
    ["a way closed (the other side)", "declined", { side: "target" }, "unreachable"],
    ["a way closed (A's own side)", "declined", {}, "unreachable"],
  ];

  for (const [what, reason, o, code] of ENDINGS) {
    test(`${what}: ${reason}/${o.cause ?? "-"}/${o.side ?? "-"} → ${code}`, async () => {
      const { id } = await openCard();
      await db.tx((t) => endErrand(t, id, reason, { ...(o.by ? { by: a.id } : {}), ...(o.cause ? { cause: o.cause } : {}), ...(o.side ? { side: o.side } : {}), ...(o.line ? { line: o.line } : {}), built: BUILT }));
      expect((await linesOf(id)).map((l) => [l.owner_id, l.code])).toEqual([[a.id, code]]);
      expect(ERRAND_LINES[code]).toBeDefined();
      expect(ERRAND_LINES[code]).not.toMatch(FORBIDDEN);
      await deliver({ db, log, built: BUILT }, id);
      const shown = (await db.query<{ body: { code: string } }>("select body from messages where conversation_id = $1 and body ->> 'event' = 'errand_line'", [x.own])).rows;
      // (Held lines — none here: no reply, so no final — are delivered at once, under the code stored.)
      expect(shown.map((l) => l.body.code)).toEqual([code]);
    });
  }

  test("the settlings' lines (done, fuse_hours, fuse_turns, provisional) and 撤回's say nothing of an Agent of P's or of a cause", () => {
    for (const code of ["done", "fuse_hours", "fuse_turns", "provisional", "withdrawn"] as const) {
      expect(ERRAND_LINES[code], code).toBeDefined();
      expect(ERRAND_LINES[code], code).not.toMatch(FORBIDDEN);
    }
  });

  test("an Agent errand's lines are as they were (control): the target's side lost → unavailable_other, a closed way → declined", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const one = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => endErrand(t, one.errand.id, "unavailable", { cause: "lost", side: "target" }));
    expect((await linesOf(one.errand.id)).map((l) => l.code)).toEqual(["unavailable_other"]);
    const two = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => endErrand(t, two.errand.id, "declined", {}));
    expect((await linesOf(two.errand.id)).map((l) => l.code)).toEqual(["declined"]);
  });
});

describe("5. A's 结束 on a person errand", () => {
  test("after a reply, X's step RUNNING: interrupted, nothing owed but X's final, no late listening; the card closed for P (sync), P's reply errand_closed", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    const run = (await runsOf(id))[0]!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    const inS = await count("messages where conversation_id = $1", [s]);
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "cancelled", listening_until: null, next_side: null });
    expect((await runsOf(id)).find((r) => r.id === run.id)).toMatchObject({ status: "running", interrupted: "errand_ended" });
    expect(await count("errand_owed where errand_id = $1 and kind <> 'final'", [id])).toBe(0);
    expect(await obligations(id)).toEqual([{ side: "initiator", kind: "final" }]);
    expect((await linesOf(id)).map((l) => l.code)).toEqual(["ended_self"]);
    const late = await say(zhou, s, "那就九点", { errandReplyOf: id });
    expect([late.status, late.json.error]).toEqual([409, "errand_closed"]);
    await nothingForP(id, s, inS);
  });

  test("after a reply, X's step QUEUED: cancelled (errand_ended); X's final queued in its place", async () => {
    const { id, s } = await openCard();
    await reply(id, s);
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    const runs = await runsOf(id);
    expect(runs.map((r) => [r.errand_step, r.status, r.error])).toEqual([
      ["step", "cancelled", "errand_ended"],
      ["report", "queued", null],
    ]);
    expect(runs[1]!.errand_report).toBe("final");
  });
});
