import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built } from "../src/errands/basis.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { addDelivery, addExtension, addReport, passExtension, takeOwed } from "../src/errands/store.ts";
import { deliver, deliverPending, ownerCardOf, summaryState } from "../src/errands/deliver.ts";
import { stopByLimit } from "../src/errands/limits.ts";
import { endThread } from "../src/errands/opening.ts";
import { sweep, type SweepDeps } from "../src/errands/sweep.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, refuseFinal, refuseRun, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S6 (docs/design/2026-12-01-errands-m2-plan.md, the row S6; D3, D9, D10, D12): the sweep — 72 h → `fuse_hours` with
 * both finals owed; `staged` extensions passed again; due turns by `effectiveTurns` and the counters; a thread settled when the side that
 * must act cannot. And, first, what this task carries (K1: a passed extension whose run died; K2: a dead End final). Lifted through
 * `built` (the pattern of errands-m2-s0b); as shipped the sweep is milestone 1's (errands-b-quiet counts its statements).
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
/** The model gateway of the app's worker, run by hand (K2: a final's ticket ends through the production run end). */
const gateway = scriptedGateway();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  models: gateway,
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

const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...errands },
});
/** The sweep's deps on `config()` (`turnsPerSide` 20), lifted unless `shipped` — milestone 1's constants, pinned to `CLAMPED` since I3's flip. */
const deps = (o: { shipped?: boolean; config?: Config } = {}): SweepDeps => ({
  db,
  config: o.config ?? config(),
  log,
  post: async () => {},
  notesPass: () => {},
  built: o.shipped ? CLAMPED : LIFTED,
});

/** An open two-owner thread with A's card and B's card delivered. */
async function delivered(o: { nextSide?: "initiator" | "target" | null } = {}): Promise<SeededErrand & { s: string }> {
  const s = await seedErrand(app, { a, b, state: "open", nextSide: o.nextSide === undefined ? "target" : o.nextSide });
  await db.tx(async (t) => {
    await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
    await addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" });
  });
  await deliver({ db, log }, s.errand.id);
  return { ...s, s: s.s! };
}

const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by owner_id, code", [errandId])).rows;
const owedOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string; refused: boolean }>("select side, kind, refused_at is not null as refused from errand_owed where errand_id = $1 order by side, kind", [errandId])).rows;
const runsOf = async (errandId: string) =>
  (await db.query<{ agent_id: string; errand_step: string; errand_revision: number | null; errand_turn: number | null; status: string }>(
    "select agent_id, errand_step, errand_revision, errand_turn, status from agent_runs where errand_id = $1 order by created_at, id",
    [errandId],
  )).rows;
const stateOf = async (errandId: string) =>
  (await db.query<{ state: string; end_reason: string | null; end_cause: string | null; end_side: string | null; fuse: string | null; provisional: boolean; end_seq: string | null }>(
    "select state, end_reason, end_cause, end_side, fuse, provisional, end_seq::text from errands where id = $1",
    [errandId],
  )).rows[0]!;
/** The closing lines and reports delivered to `ownerId` (their messages stored), in order. */
const shownTo = async (errandId: string, ownerId: string) =>
  (
    await db.query<{ what: string }>(
      `select case when d.kind = 'report' then 'report' else d.code end as what
         from errand_deliveries d join messages m on m.id = d.message_id
        where d.errand_id = $1 and d.owner_id = $2 and d.kind in ('line', 'report') order by m.seq`,
      [errandId, ownerId],
    )
  ).rows.map((r) => r.what);
const pair = (p: { owner_id: string; code: string }, q: { owner_id: string; code: string }) => [p, q].sort((x, y) => (x.owner_id < y.owner_id ? -1 : x.owner_id > y.owner_id ? 1 : x.code < y.code ? -1 : 1));

// ---------- K1 (S3 re-review #3): an extension `passed` whose run died — its obligation restored exactly once, or an ending A and B see.

/** An open thread with its extension at R + 1 passed, its run queued (the obligation taken by the queueing) and then failed. */
async function deadExtension(): Promise<SeededErrand & { s: string }> {
  const s = await delivered();
  await db.query("update errands set notes_revision = 1 where id = $1", [s.errand.id]);
  await db.tx(async (t) => {
    await addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null });
    expect(await passExtension(t, s.errand.id, 1)).toBe(true);
    await lockConversation(t, s.s);
    expect(await takeOwed(t, { agentId: s.x, conversationId: s.s }, queueClamp(20, LIFTED))).not.toBeNull();
  });
  await failRuns(s.errand.id, "extension");
  return s;
}
const failRuns = (errandId: string, step: string) =>
  db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = now() where errand_id = $1 and errand_step = $2 and status in ('queued', 'running')", [
    errandId,
    step,
  ]);
const extensionRuns = async (errandId: string) => (await runsOf(errandId)).filter((r) => r.errand_step === "extension").map((r) => [r.errand_revision, r.status]);

describe("K1: a passed extension whose run died", () => {
  test("the lifted sweep restores its obligation once: X's extension run queued again at R + 1; a second sweep adds nothing", async () => {
    const s = await deadExtension();
    expect(await owedOf(s.errand.id)).toEqual([]);
    await sweep(deps());
    expect(await extensionRuns(s.errand.id)).toEqual([
      [1, "failed"],
      [1, "queued"],
    ]);
    expect((await stateOf(s.errand.id)).state).toBe("open");
    await sweep(deps());
    expect(await extensionRuns(s.errand.id)).toEqual([
      [1, "failed"],
      [1, "queued"],
    ]);
    expect(await owedOf(s.errand.id)).toEqual([]);
  });

  test("its restored run dies too: the next sweep ends the thread as the owners see it — A unavailable_self, B peer_stopped, both finals owed — and owes no extension (never both)", async () => {
    const s = await deadExtension();
    await sweep(deps());
    await failRuns(s.errand.id, "extension");
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "initiator" });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "unavailable_self" }, { owner_id: b.id, code: "peer_stopped" }));
    expect((await owedOf(s.errand.id)).filter((o) => o.kind === "extension")).toEqual([]);
    expect(await extensionRuns(s.errand.id)).toEqual([
      [1, "failed"],
      [1, "failed"],
    ]);
    // Both finals owed: the sweep queued them (the obligations taken by their queueing).
    expect((await runsOf(s.errand.id)).filter((r) => r.errand_step === "report").map((r) => r.agent_id).sort()).toEqual([s.x, s.y].sort());
  });

  test("as shipped (the constants): the sweep is milestone 1's — the passed row left as it is, nothing owed, nothing queued", async () => {
    const s = await deadExtension();
    await sweep(deps({ shipped: true }));
    expect(await extensionRuns(s.errand.id)).toEqual([[1, "failed"]]);
    expect(await owedOf(s.errand.id)).toEqual([]);
    expect((await stateOf(s.errand.id)).state).toBe("open");
  });
});

// ---------- K2 (S4 re-review #2; fix round 1 #8; I3-7): End's final whose run failed — owed again once, then a technical refusal told by its closing line without blaming allowance.

const finalRunsOf = async (errandId: string, agentId: string) =>
  (await db.query<{ id: string; status: string; covers_seq: string }>(
    "select id, status, covers_seq::text from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and errand_report = 'final' order by created_at, id",
    [errandId, agentId],
  )).rows;

describe("K2: a failed End final", () => {
  // I3 (design I3-7, and v3 "Retries"): a final whose tickets died is owed again ONCE and then refused and TOLD — by its held closing line
  // itself (engine.ts `reportEnded` → `refuseReport`, the line adopted) — and its owner keeps the 「让 {Agent} 总结一下」 button. Each ticket
  // ends through the production run end (the app's worker, its model failing), never a status written by hand: no production road leaves a
  // failed final ticket whose end was not run (start-up recovery, the stale-run sweep and a release all end through `errandAfterEnd`).
  // Both sides fail alike, so the worker's order of claims (X's and Y's finals are queued in one commit) does not matter.
  test("an End final's ticket failed: owed again once at once (the line still held); failed again (technical failure, not allowance) → refused and told by the held closing line itself, the button kept; the sweep tries nothing more", async () => {
    const s = await delivered();
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[s.x, s.y]]);
    expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, a.id)).toBe("ended");
    const finals = async (agentId: string) => (await finalRunsOf(s.errand.id, agentId)).map((r) => r.status);
    // End queues both finals in its own transaction (both Agents idle here): no wait for the sweep, which then adds nothing.
    expect([await finals(s.x), await finals(s.y)]).toEqual([["queued"], ["queued"]]);
    await sweep(deps());
    expect([await finals(s.x), await finals(s.y)]).toEqual([["queued"], ["queued"]]);
    const fail = async () => {
      gateway.fail("provider_unavailable", { status: 503 });
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.deps.errands.idle();
    };
    // The first failure of each: owed again by the run's end, queued at once; nothing told yet (both lines held).
    await fail();
    await fail();
    expect([await finals(s.x), await finals(s.y)]).toEqual([
      ["failed", "queued"],
      ["failed", "queued"],
    ]);
    await sweep(deps());
    expect([await finals(s.x), await finals(s.y)]).toEqual([
      ["failed", "queued"],
      ["failed", "queued"],
    ]);
    expect(await shownTo(s.errand.id, a.id)).toEqual([]);
    expect(await shownTo(s.errand.id, b.id)).toEqual([]);
    // The second: refused on its obligation (never deleted) and told by the closing line itself — no allowance line (`no_summary`).
    await fail();
    await fail();
    await deliverPending({ db, log, built: LIFTED });
    expect([await finals(s.x), await finals(s.y)]).toEqual([
      ["failed", "failed"],
      ["failed", "failed"],
    ]);
    // (Owed no more — told — and the row kept: `errand_obligations`, refused with its told line.)
    expect(await owedOf(s.errand.id)).toEqual([]);
    expect(
      (await db.query("select side, kind, refused_at is not null as refused, refusal_line_id is not null as told from errand_obligations where errand_id = $1 order by side", [s.errand.id])).rows,
    ).toEqual([
      { side: "initiator", kind: "final", refused: true, told: true },
      { side: "target", kind: "final", refused: true, told: true },
    ]);
    expect(await shownTo(s.errand.id, a.id)).toEqual(["ended_self"]);
    expect(await shownTo(s.errand.id, b.id)).toEqual(["ended_b"]);
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "ended_self" }, { owner_id: b.id, code: "ended_b" }));
    // The button stays (I3-7: the owner's own press pays), each side's own.
    expect(await summaryState(db, s.errand.id, "initiator")).toBe("refused");
    expect(await summaryState(db, s.errand.id, "target")).toBe("refused");
    expect((await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: LIFTED }))!).toMatchObject({ summary: "refused" });
    // Nothing more: no third attempt, by the sweep or anyone.
    const again = await sweep(deps());
    expect([again.recovered, again.owed]).toEqual([0, 0]);
    expect([await finals(s.x), await finals(s.y)]).toEqual([
      ["failed", "failed"],
      ["failed", "failed"],
    ]);
  });
});

// =====================================================================================================================================
// S6: the sweep.

describe("S6: 72 hours → fuse_hours (D3), lifted", () => {
  test("an open thread 72 h after it opened settles by the fuse — never expired: fuse hours, A and B read fuse_hours, both finals owed, the endpoint frozen", async () => {
    const s = await delivered();
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", fuse: "hours", end_reason: null });
    expect((await stateOf(s.errand.id)).end_seq).not.toBeNull();
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "fuse_hours" }, { owner_id: b.id, code: "fuse_hours" }));
    expect((await runsOf(s.errand.id)).filter((r) => r.errand_step === "report").map((r) => r.agent_id).sort()).toEqual([s.x, s.y].sort());
  });

  test("as shipped: expired, as milestone 1 ends it", async () => {
    const s = await delivered();
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [s.errand.id]);
    await sweep(deps({ shipped: true }));
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "ended", end_reason: "expired", fuse: null });
    expect(await linesOf(s.errand.id)).toEqual([{ owner_id: a.id, code: "expired" }]);
  });
});

describe("S6: staged extensions passed again (D9), lifted", () => {
  /** An open thread with an extension staged at R + 1 whose pass never finished (`notes_started_at` as given). */
  async function stagedExtension(lease: string | null) {
    const s = await delivered();
    await db.query("update errands set notes_revision = 0, notes_started_at = $2::timestamptz where id = $1", [s.errand.id, lease]);
    await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null }));
    return s;
  }
  const extensionState = async (errandId: string) => (await db.query<{ state: string }>("select state from errand_extensions where errand_id = $1", [errandId])).rows[0]!.state;

  test("a staged row whose pass's lease is free: the app's sweep runs its pass again — passed, X's extension run queued at R + 1", async () => {
    const s = await stagedExtension(null);
    judge.answer(() => ({}));
    await app.errandsSweep.run();
    await app.deps.errands.idle();
    expect(await extensionState(s.errand.id)).toBe("passed");
    expect(await extensionRuns(s.errand.id)).toEqual([[1, "queued"]]);
  });

  test("its lease still held (a pass under way): left to that pass", async () => {
    const s = await stagedExtension(new Date().toISOString());
    judge.answer(() => ({}));
    await app.errandsSweep.run();
    await app.deps.errands.idle();
    expect(await extensionState(s.errand.id)).toBe("staged");
    expect(await extensionRuns(s.errand.id)).toEqual([]);
  });
});

describe("S6: due turns by effectiveTurns and the counters, lifted", () => {
  /** An open thread, Y's turn due with no run (its answer lost), the counters as given. */
  async function due(set: string) {
    const s = await delivered({ nextSide: "target" });
    await db.query(`update errands set initiator_turns = 3, target_turns = 2, initiator_fuse = 3, target_fuse = 2, ${set} where id = $1`, [s.errand.id]);
    return s;
  }

  test("below every counter: Y's lost answer queued again at turn 3 (the cap is turnsPerSide, not milestone 1's 1)", async () => {
    const s = await due("unsure_run = 0");
    await sweep(deps());
    expect((await runsOf(s.errand.id)).map((r) => [r.agent_id, r.errand_step, r.errand_turn, r.status])).toEqual([[s.y, "answer", 3, "queued"]]);
    expect((await stateOf(s.errand.id)).state).toBe("open");
  });

  test("a side's fuse at turnsPerSide: settled by the fuse — fuse turns, A and B read fuse_turns, both finals owed, no answer queued", async () => {
    const s = await due("unsure_run = 0");
    // X's fuse at 20 (its interims, extensions and A's words in S count too), Y's turn due.
    await db.query("update errands set initiator_fuse = 20 where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", fuse: "turns", provisional: false });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "fuse_turns" }, { owner_id: b.id, code: "fuse_turns" }));
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("fix round 1 #2: X's fuse at turnsPerSide while Y's answer is owed: settled by the fuse before anything is queued — no answer run", async () => {
    const s = await due("unsure_run = 0");
    await db.query("update errands set initiator_fuse = 20 where id = $1", [s.errand.id]);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'target', 'answer', revision from errands where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", fuse: "turns" });
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("fix round 1 #2: thread reaches 72 hours after the sweep's initial scan while Y's answer is owed: rechecked under lock — settled fuse_hours, no answer run", async () => {
    const s = await due("unsure_run = 0");
    await db.query("update errands set opened_at = now() - interval '71 hours 59 minutes' where id = $1", [s.errand.id]);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'target', 'answer', revision from errands where id = $1", [s.errand.id]);
    let reads = 0;
    const start = Date.now();
    await sweep({ ...deps(), now: () => (reads++ === 0 ? start : start + 120_000) });
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", fuse: "hours" });
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("fix round 1 #2: routing counter at provisional limit while Y's answer is owed: settled provisionally before queueing — no answer run", async () => {
    const s = await due(`unsure_run = ${app.deps.config.errands.routeGrace + 2}`);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'target', 'answer', revision from errands where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", provisional: true, fuse: null });
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("fix round 1 #2: dead passed extension or staged extension at the fuse: settled fuse_turns — neither extension run nor notes pass starts", async () => {
    const dead = await deadExtension();
    await db.query("update errands set initiator_fuse = 20 where id = $1", [dead.errand.id]);
    await sweep(deps());
    expect(await stateOf(dead.errand.id)).toMatchObject({ state: "done", fuse: "turns" });
    expect(await extensionRuns(dead.errand.id)).toEqual([[1, "failed"]]);
    expect((await runsOf(dead.errand.id)).filter((r) => r.errand_step === "report")).toHaveLength(2);

    const staged = await delivered();
    await db.query("update errands set notes_revision = 0, notes_started_at = null, initiator_fuse = 20 where id = $1", [staged.errand.id]);
    await db.tx((t) => addExtension(t, { errandId: staged.errand.id, revision: 1, callSeqs: [], reportId: null }));
    let passes = 0;
    await sweep({ ...deps(), notesPass: () => void passes++ });
    expect(passes).toBe(0);
    expect(await stateOf(staged.errand.id)).toMatchObject({ state: "done", fuse: "turns" });
    expect((await runsOf(staged.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("the unsure run at routeGrace + 2: settled provisionally — A provisional, B provisional_b, both finals owed", async () => {
    const s = await due(`unsure_run = ${app.deps.config.errands.routeGrace + 2}`);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", provisional: true, fuse: null });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "provisional" }, { owner_id: b.id, code: "provisional_b" }));
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("two unanswered consultations on one side: settled provisionally", async () => {
    const s = await due("initiator_consults = 2");
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", provisional: true });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "provisional" }, { owner_id: b.id, code: "provisional_b" }));
  });
});

describe("S6: settled when the side that must act cannot (D10), lifted", () => {
  test("an open thread nobody's turn is (next_side null: an interjection stranded both), nothing owed, no run: settled — A reads done (fix round 1 #7), B done_b, both finals owed", async () => {
    const s = await delivered({ nextSide: null });
    await db.query("update errands set initiator_turns = 2, target_turns = 2, initiator_fuse = 2, target_fuse = 2 where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", provisional: false, fuse: null });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "done" }, { owner_id: b.id, code: "done_b" }));
    expect((await runsOf(s.errand.id)).map((r) => r.agent_id).sort()).toEqual([s.x, s.y].sort());
  });

  test("while a run of either Agent is active in S, nobody's turn is not yet stranded: left open", async () => {
    const s = await delivered({ nextSide: null });
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_turn)
       values ('reply', 'queued', $1, $2, $3, $4, 'others', 'agent', 0, '{}', $5, 'answer', 1)`,
      [s.s, s.y, b.id, a.id, s.errand.id],
    );
    await sweep(deps());
    expect((await stateOf(s.errand.id)).state).toBe("open");
  });

  test("Y's lost turn already requeued once (spent): ended for Y's side with both finals owed — A unavailable_other, B stopped_b", async () => {
    const s = await delivered({ nextSide: "target" });
    await db.query("update errands set requeued = true where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "target" });
    expect(await linesOf(s.errand.id)).toEqual(pair({ owner_id: a.id, code: "unavailable_other" }, { owner_id: b.id, code: "stopped_b" }));
    expect((await runsOf(s.errand.id)).map((r) => r.errand_step)).toEqual(["report", "report"]);
  });

  test("fix round 1 #3: nobody's turn (next_side null) while A's extension is staged at R + 1 (its notes pass under way): pending work — left open", async () => {
    const s = await delivered({ nextSide: null });
    await db.query("update errands set notes_revision = 0, notes_started_at = now() where id = $1", [s.errand.id]);
    await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [], reportId: null }));
    await sweep(deps());
    expect((await stateOf(s.errand.id)).state).toBe("open");
    expect(await runsOf(s.errand.id)).toEqual([]);
  });

  test("fix round 1 #7: nobody's turn settles with A's idempotent done — X's final refused, A still reads done; X's final written, report then one done, counted once", async () => {
    const refused = await delivered({ nextSide: null });
    await sweep(deps());
    expect(await linesOf(refused.errand.id)).toEqual(pair({ owner_id: a.id, code: "done" }, { owner_id: b.id, code: "done_b" }));
    const runOfX = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final'", [refused.errand.id, refused.x])).rows[0]!.id;
    await db.tx(async (t) => {
      await t.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [runOfX]);
      expect(await refuseRun(t, runOfX)).toBe(true);
    });
    const mRefused: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(mRefused), built: LIFTED }, refused.errand.id);
    expect(await shownTo(refused.errand.id, a.id)).toEqual(["done"]);
    expect(mRefused.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);

    const written = await delivered({ nextSide: null });
    await sweep(deps());
    await db.tx((t) => addReport(t, { errandId: written.errand.id, side: "initiator", kind: "final", text: "（总结）" }));
    const mWritten: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(mWritten), built: LIFTED }, written.errand.id);
    expect(await shownTo(written.errand.id, a.id)).toEqual(["report", "done"]);
    expect((await linesOf(written.errand.id)).filter((l) => l.owner_id === a.id)).toEqual([{ owner_id: a.id, code: "done" }]);
    expect(mWritten.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);
  });

  test("as shipped: next_side null is left open, and a spent turn ends as milestone 1 (A's line only, nothing owed)", async () => {
    const stranded = await delivered({ nextSide: null });
    const spent = await delivered({ nextSide: "target" });
    await db.query("update errands set requeued = true where id = $1", [spent.errand.id]);
    await sweep(deps({ shipped: true }));
    expect((await stateOf(stranded.errand.id)).state).toBe("open");
    expect(await stateOf(spent.errand.id)).toMatchObject({ state: "ended", end_cause: "lost" });
    expect(await linesOf(spent.errand.id)).toEqual([{ owner_id: a.id, code: "unavailable_other" }]);
    expect(await owedOf(spent.errand.id)).toEqual([]);
  });
});

describe("fix round 1 #4: frozen finals preserved across a switch-off", () => {
  // I3 (controller's ruling, 2026-12-04): at a switch-off X's owed final is refused and told at once (R1's rule: A reads the closing line
  // and keeps the button) while Y's stays owed and runs by itself once the switch is back (S6 #4, C5) — the two lanes' rules as they
  // were built, both kept; the pass therefore counts one settled errand. Whether X and Y should go alike is parked (hardening.md).
  test("settled provisionally while Y is busy in S (Y's final owed, not queued); social switched off and back on: Y's final stays owed and runs at the frozen end_seq", async () => {
    const s = await delivered({ nextSide: "initiator" });
    await db.query(`update errands set unsure_run = ${app.deps.config.errands.routeGrace + 2} where id = $1`, [s.errand.id]);
    const busy = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}') returning id`,
        [s.s, s.y, b.id],
      )
    ).rows[0]!.id;
    await sweep(deps());
    expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", provisional: true });
    expect((await owedOf(s.errand.id)).filter((o) => o.side === "target")).toEqual([{ side: "target", kind: "final", refused: false }]);
    const off = config();
    const whileOff = await sweep(deps({ config: { ...off, social: { ...off.social, enabled: false } } }));
    expect(whileOff.settled).toBe(1);
    expect((await owedOf(s.errand.id)).filter((o) => o.side === "target")).toEqual([{ side: "target", kind: "final", refused: false }]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
    await sweep(deps());
    const y = await finalRunsOf(s.errand.id, s.y);
    expect(y.map((r) => r.status)).toEqual(["queued"]);
    expect(y[0]!.covers_seq).toBe((await stateOf(s.errand.id)).end_seq);
  });
});

// ---------- Fix round 1 #9: A's closing counted consistently during delivery and crash replay.

const counting = (metrics: Array<Record<string, unknown>>) => ({ ...log, info: (o: Record<string, unknown>) => void metrics.push(o) }) as unknown as FastifyBaseLogger;

async function due20(): Promise<SeededErrand & { s: string }> {
  const s = await delivered({ nextSide: "target" });
  await db.query("update errands set initiator_turns = 3, target_turns = 2, initiator_fuse = 20, target_fuse = 2 where id = $1", [s.errand.id]);
  await sweep(deps());
  expect(await stateOf(s.errand.id)).toMatchObject({ state: "done", fuse: "turns" });
  return s;
}

describe("fix round 1 #9: A's closing counted consistently on delivery and crash replay", () => {
  test("fuse_turns, fuse_hours and provisional settlements count errand_ended once for A (never for B's copy) even after K4 drops done", async () => {
    const fuse = await due20();
    await db.tx(async (t) => {
      await addReport(t, { errandId: fuse.errand.id, side: "initiator", kind: "final", text: "（总结）" });
      await addReport(t, { errandId: fuse.errand.id, side: "target", kind: "final", text: "（总结）" });
    });
    const mFuse: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(mFuse), built: LIFTED }, fuse.errand.id);
    expect(await shownTo(fuse.errand.id, a.id)).toEqual(["report", "fuse_turns"]);
    expect(await shownTo(fuse.errand.id, b.id)).toEqual(["report", "fuse_turns"]);
    expect(mFuse.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);

    const prov = await delivered({ nextSide: "target" });
    await db.query(`update errands set unsure_run = ${app.deps.config.errands.routeGrace + 2} where id = $1`, [prov.errand.id]);
    await sweep(deps());
    await db.tx(async (t) => {
      await addReport(t, { errandId: prov.errand.id, side: "initiator", kind: "final", text: "（总结）" });
      await addReport(t, { errandId: prov.errand.id, side: "target", kind: "final", text: "（总结）" });
    });
    const mProv: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(mProv), built: LIFTED }, prov.errand.id);
    expect(await shownTo(prov.errand.id, a.id)).toEqual(["report", "provisional"]);
    expect(mProv.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);

    const hours = await delivered();
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [hours.errand.id]);
    await sweep(deps());
    const hRuns = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and errand_report = 'final'", [hours.errand.id])).rows;
    await db.tx(async (t) => {
      for (const r of hRuns) expect(await refuseRun(t, r.id)).toBe(true);
    });
    const mHours: Array<Record<string, unknown>> = [];
    await deliver({ db, log: counting(mHours), built: LIFTED }, hours.errand.id);
    expect(await shownTo(hours.errand.id, a.id)).toEqual(["fuse_hours"]);
    expect(await shownTo(hours.errand.id, b.id)).toEqual(["fuse_hours"]);
    expect(mHours.filter((m) => m.metric === "errand_ended")).toEqual([{ metric: "errand_ended", reason: "done" }]);
  });

  test("crash replay (sweep unpublished): counts A's ending once for fuse_turns, provisional, points_self and B-ended, never B's copy; as shipped points_self counts nothing", async () => {
    for (const [how, expected] of [
      ["fuse", "done"],
      ["provisional", "done"],
      ["points", "unavailable"],
      ["end_by_b", "cancelled"],
    ] as const) {
      const s = how === "fuse" ? await due20() : await delivered();
      if (how === "provisional") {
        await db.query(`update errands set unsure_run = ${app.deps.config.errands.routeGrace + 2} where id = $1`, [s.errand.id]);
        await sweep(deps());
        await db.tx(async (t) => {
          await addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "（总结）" });
          await addReport(t, { errandId: s.errand.id, side: "target", kind: "final", text: "（总结）" });
        });
      } else if (how === "points") {
        await db.tx((t) => stopByLimit(t, s.errand.id, "points", LIFTED));
        await refuseFinal(db, s.errand.id);
      } else if (how === "end_by_b") {
        expect(await endThread({ db, config: app.deps.config, log, built: LIFTED }, s.errand.id, b.id)).toBe("ended");
        await refuseFinal(db, s.errand.id);
      } else {
        await db.tx(async (t) => {
          await addReport(t, { errandId: s.errand.id, side: "initiator", kind: "final", text: "（总结）" });
          await addReport(t, { errandId: s.errand.id, side: "target", kind: "final", text: "（总结）" });
        });
      }
      await deliver({ db, log, built: LIFTED }, s.errand.id);
      await db.query(
        `insert into errand_marks (key, at) select 'errand-unpublished:' || d.id::text, now() - interval '1 hour' from errand_deliveries d
          where d.errand_id = $1 and d.kind = 'line' and d.message_id is not null on conflict (key) do update set at = excluded.at`,
        [s.errand.id],
      );
      const metrics: Array<Record<string, unknown>> = [];
      await sweep({ ...deps(), log: counting(metrics) });
      expect([how, metrics.filter((m) => m.metric === "errand_ended")]).toEqual([how, [{ metric: "errand_ended", reason: expected }]]);
    }

    // As shipped: a pending points_self unpublished mark is not an M1 ending — counts no errand_ended.
    const shipped = await delivered();
    await db.tx((t) => stopByLimit(t, shipped.errand.id, "points", LIFTED));
    // (Both finals refused as production records a refusal — told, on the obligation; migration 084 admits no bare `refused_at`.)
    await refuseFinal(db, shipped.errand.id);
    await deliver({ db, log, built: LIFTED }, shipped.errand.id);
    // (A's points_self delivered — the line whose replay as shipped must count nothing.)
    expect(await shownTo(shipped.errand.id, a.id)).toContain("points_self");
    await db.query(
      `insert into errand_marks (key, at) select 'errand-unpublished:' || d.id::text, now() - interval '1 hour' from errand_deliveries d
        where d.errand_id = $1 and d.kind = 'line' and d.message_id is not null on conflict (key) do update set at = excluded.at`,
      [shipped.errand.id],
    );
    const mShipped: Array<Record<string, unknown>> = [];
    await sweep({ ...deps({ shipped: true }), log: counting(mShipped) });
    expect(mShipped.filter((m) => m.metric === "errand_ended")).toEqual([]);
  });
});
