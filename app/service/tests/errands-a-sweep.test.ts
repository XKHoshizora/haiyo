import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import type { Db } from "../src/db.ts";
import { deliver } from "../src/errands/deliver.ts";
import { postOpening, recordAccepted } from "../src/errands/opening.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { addDelivery, claimTurn } from "../src/errands/store.ts";
import { sweep, type SweepDeps, type Swept } from "../src/errands/sweep.ts";
import type { StoredMessage } from "../src/messages/model.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { owedColumn, type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";


/**
 * Errands, lane A, A12 (docs/design/2026-11-28-errands-plan.md, A12 and its added sentences; T14; fix round 3's list "For A12"; the run
 * lane's needs 2–3): the sweep's row conditions, each from a seeded row, at the row level (no run of lane B's: a run "lost" is a run row
 * ended without its errand being told). A second sweep changes nothing; with a switch off only the switch condition runs.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });
const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: (o: Record<string, unknown>) => void lines.push(o) } as unknown as FastifyBaseLogger;
const config = (o: { errands?: Partial<Config["errands"]>; social?: boolean } = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: o.social ?? true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, ...o.errands },
});
const T0 = Date.parse("2026-11-29T03:00:00.000Z");
let clockMs = T0;
let after: Array<Parameters<AfterCommit>> = [];
let passes: string[] = [];
let published: StoredMessage[] = [];
let again: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
let received: Array<{ conversationId: string; ownerId: string; seq: number }> = [];
let changed: Array<{ conversationId: string; principalIds: string[] }> = [];
const conversations = {
  publish: (e: { messages: StoredMessage[]; conversations: Array<{ conversationId: string; principalIds: string[] }> }) => {
    published.push(...e.messages);
    changed.push(...e.conversations);
  },
};
const deps = (c: Config = config(), q: Db = db): SweepDeps => ({
  db: q,
  config: c,
  log,
  now: () => clockMs,
  afterCommit: (...args) => void after.push(args),
  notesPass: (id) => void passes.push(id),
  post: (id) => postOpening({ db: q, config: c, log, now: () => clockMs, afterCommit: (...args) => void after.push(args), conversations, social: app.deps.social }, id),
  conversations,
  realtime: { pushNoticeAgain: (conversationId, ownerId, seq) => void again.push({ conversationId, ownerId, seq }) },
  push: { errandReceived: (r) => void received.push(r) },
});
const NOTHING: Swept = { switched: 0, settled: 0, passes: 0, owed: 0, posted: 0, lost: 0, expired: 0, requeued: 0, listening: 0, delivered: 0, republished: 0, recovered: 0, failed: 0, fused: 0, provisional: 0, stranded: 0 };

let a: Actor;
let b: Actor;
beforeEach(async () => {
  lines.length = 0;
  after = [];
  passes = [];
  published = [];
  changed = [];
  again = [];
  received = [];
  clockMs = T0;
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

const row = async (id: string) =>
  (await db.query(`select state, end_reason, end_cause, end_side, ${owedColumn("initiator")}, ${owedColumn("target")}, requeued, listening_until from errands where id = $1`, [id])).rows[0];
const linesOf = async (id: string) => (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [id])).rows;
const runsOf = async (id: string) =>
  (await db.query<{ id: string; status: string; agent_id: string; conversation_id: string; errand_step: string; errand_report: string | null }>(
    "select id, status, agent_id, conversation_id, errand_step, errand_report from agent_runs where errand_id = $1 order by created_at, id",
    [id],
  )).rows;
/** A run of errand `s` lost: ended `failed` without its errand being told (what a crash and recovery leave for the sweep). */
const lose = (runId: string) => db.query("update agent_runs set status = 'failed', finished_at = now(), error = 'lost' where id = $1", [runId]);
/** B's card delivered (an errand that reached `open`). */
async function bCard(s: SeededErrand): Promise<void> {
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
  await deliver({ db, log }, s.errand.id);
}
/** `opened_at` (and the clock-side lifetime) put `ms` before the sweep's clock. */
const openedAgo = (id: string, ms: number) => db.query("update errands set opened_at = $2 where id = $1", [id, new Date(clockMs - ms)]);

describe("unfinished notes passes", () => {
  test("drafting with its pass not finished and the lease free → started again; with the lease held → left; lapsed → started", async () => {
    const s = await seedErrand(app, { a, b, state: "drafting" });
    // As the ask leaves it: the opening owed behind the pass.
    await db.query("update errands set notes_started_at = now() where id = $1", [s.errand.id]);
    await setOwed(db, s.errand.id, "initiator", "opening");
    expect((await sweep(deps())).passes).toBe(0);
    await db.query("update errands set notes_started_at = now() - interval '121 seconds' where id = $1", [s.errand.id]);
    expect((await sweep(deps())).passes).toBe(1);
    await db.query("update errands set notes_started_at = null where id = $1", [s.errand.id]);
    await sweep(deps());
    expect(passes).toEqual([s.errand.id, s.errand.id]);
    // Finished (notes_revision at the revision): never again.
    await db.query("update errands set notes_revision = revision where id = $1", [s.errand.id]);
    expect((await sweep(deps())).passes).toBe(0);
  });
});

describe("owed runs", () => {
  test("an opening owed after the pass with X's slot free → queued in A's own conversation once, on two sweeps once", async () => {
    const s = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
    await setOwed(db, s.errand.id, "initiator", "opening");
    expect((await sweep(deps())).owed).toBe(1);
    expect((await runsOf(s.errand.id)).map((r) => [r.status, r.conversation_id, r.errand_step])).toEqual([["queued", s.own, "opening"]]);
    expect(after.map(([id, o]) => [id, o?.queued?.errand.step])).toEqual([[s.errand.id, "opening"]]);
    expect((await row(s.errand.id)).initiator_owed).toBeNull();
    expect((await sweep(deps())).owed).toBe(0);
    expect(await runsOf(s.errand.id)).toHaveLength(1);
  });

  test("an owed final report with X idle in S (the errand done) → queued once, on two sweeps once; with X's run active there → left", async () => {
    const s = await seedErrand(app, { a, b, state: "done" });
    await db.query("update errands set listening_until = now() + interval '1 day' where id = $1", [s.errand.id]);
    await setOwed(db, s.errand.id, "initiator", "final");
    // X busy in S with a reply of its own: the marker waits.
    const busy = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}') returning id`,
      [s.s, s.x, a.id],
    );
    expect((await sweep(deps())).owed).toBe(0);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy.rows[0]!.id]);
    expect((await sweep(deps())).owed).toBe(1);
    expect((await runsOf(s.errand.id)).map((r) => [r.status, r.conversation_id, r.errand_step, r.errand_report])).toEqual([["queued", s.s, "report", "final"]]);
    expect((await sweep(deps())).owed).toBe(0);
    expect(await runsOf(s.errand.id)).toHaveLength(1);
  });
});

describe("due holds", () => {
  test("a held opening due while nothing posted it (a restart) → posted; one not due yet → left", async () => {
    await befriend(app, a, b);
    const s = await seedErrand(app, { a, b, state: "holding" });
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
    await db.query("update errands set opening_text = '阿默你好。', hold_until = $2, notes_revision = 0 where id = $1", [s.errand.id, new Date(T0 + 10_000)]);
    await db.tx((t) => recordAccepted(t, s.errand.id, new Date(T0)));
    expect((await sweep(deps())).posted).toBe(0);
    expect((await row(s.errand.id)).state).toBe("holding");
    clockMs = T0 + 30_000;
    expect((await sweep(deps())).posted).toBe(1);
    expect((await row(s.errand.id)).state).toBe("open");
    expect((await runsOf(s.errand.id)).map((r) => [r.status, r.errand_step])).toEqual([["queued", "answer"]]);
    expect((await sweep(deps())).posted).toBe(0);
  });
});

describe("lost drafts", () => {
  test("drafting with nothing owed and no active run → unavailable (lost), A's line once; owed, or a run active → left", async () => {
    const owed = await seedErrand(app, { a, b, state: "drafting" });
    await setOwed(db, owed.errand.id, "initiator", "opening");
    const running = await seedErrand(app, { a, state: "drafting" });
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0)`,
      [running.own, running.x, a.id, running.errand.id],
    );
    const lost = await seedErrand(app, { a, b, state: "drafting", x: owed.x });
    // (The owed one is not runnable yet — its notes pass has not finished — so the sweep leaves its marker.)
    const swept = await sweep(deps());
    expect((await row(owed.errand.id)).state).toBe("drafting");
    expect(swept.lost).toBe(1);
    expect(await row(lost.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "initiator" });
    expect(await linesOf(lost.errand.id)).toEqual([{ owner_id: a.id, code: "unavailable_self" }]);
    expect((await row(running.errand.id)).state).toBe("drafting");
    expect((await sweep(deps())).lost).toBe(0);
    expect(await linesOf(lost.errand.id)).toHaveLength(1);
  });
});

describe("expired threads", () => {
  test("an idle thread 71 h 59 min old is left; at 72 h the hours fuse settles the thread and both owners are told", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("update errands set idle_since = now(), next_side = null where id = $1", [s.errand.id]);
    await bCard(s);
    await openedAgo(s.errand.id, 72 * 3_600_000 - 60_000);
    expect((await sweep(deps())).fused).toBe(0);
    expect((await row(s.errand.id)).state).toBe("open");
    clockMs += 60_000;
    expect((await sweep(deps())).fused).toBe(1);
    expect(await row(s.errand.id)).toMatchObject({ state: "done", end_reason: null });
    expect(await linesOf(s.errand.id)).toHaveLength(2);
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "fuse_hours" }, { owner_id: b.id, code: "fuse_hours" }]));
    expect(again.some((p) => p.ownerId === b.id)).toBe(true);
    expect(after.filter(([id]) => id === s.errand.id)).toHaveLength(2);
  });

  for (const n of [12, 105]) {
    test(`${n} overdue threads → all settled at the hours fuse, one line each; a second sweep nothing`, async () => {
      // Pairs of A's own Agents: 15 Agents make 105 pairs, each with its S and one open errand.
      const agents: string[] = [];
      for (let i = 0; i < 15; i++) agents.push((await mustCreateAgent(app, a, { handle: `ag${n}x${i}`, name: `Agent${i}` })).id as string);
      const own = (await db.query<{ agent_id: string; c: string }>("select agent_id, conversation_id as c from agent_conversations where agent_id = any($1::uuid[])", [agents])).rows;
      const ownOf = new Map(own.map((r) => [r.agent_id, r.c]));
      const ids: string[] = [];
      outer: for (let i = 0; i < 15; i++) {
        for (let j = i + 1; j < 15; j++) {
          if (ids.length === n) break outer;
          const { conversationId } = await db.tx((t) => ensureSocial(t, agents[i]!, agents[j]!));
          const { rows } = await db.query<{ id: string }>(
            `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
             values ($1, $2, $3, $1, $4, $5, true, 'open', $6) returning id`,
            [a.id, agents[i], agents[j], ownOf.get(agents[i]!), conversationId, new Date(clockMs - 73 * 3_600_000)],
          );
          ids.push(rows[0]!.id);
        }
      }
      expect((await sweep(deps())).fused).toBe(n);
      expect((await db.query<{ n: number }>("select count(*)::int as n from errands where id = any($1::uuid[]) and state = 'done' and fuse = 'hours'", [ids])).rows[0]!.n).toBe(n);
      expect((await db.query<{ n: number }>("select count(*)::int as n from errand_deliveries where errand_id = any($1::uuid[]) and kind = 'line' and code = 'fuse_hours'", [ids])).rows[0]!.n).toBe(n);
      expect(await sweep(deps())).toMatchObject({ ...NOTHING, delivered: 0 });
    }, 120_000);
  }
});

describe("due turns", () => {
  test("Y's answer due and lost once → queued again (requeued); lost again → unavailable (lost) on Y's side, A's line unavailable_other, B's card drawn again", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set initiator_turns = 1 where id = $1", [s.errand.id]);
    await bCard(s);
    expect((await sweep(deps())).requeued).toBe(1);
    const [first] = await runsOf(s.errand.id);
    expect(first).toMatchObject({ status: "queued", agent_id: s.y, conversation_id: s.s, errand_step: "answer" });
    expect((await row(s.errand.id)).requeued).toBe(true);
    // Queued: the sweep leaves it.
    expect((await sweep(deps())).requeued).toBe(0);
    await lose(first!.id);
    const swept = await sweep(deps());
    expect([swept.requeued, swept.lost]).toEqual([0, 1]);
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost", end_side: "target" });
    expect(await linesOf(s.errand.id)).toHaveLength(2);
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "unavailable_other" }, { owner_id: b.id, code: "stopped_b" }]));
    expect(again.some((p) => p.ownerId === b.id)).toBe(true);
  });

  test("a turn lost after a later claim is queued again (the claim reset the retry)", async () => {
    const c = config({ errands: { turnsPerSide: 4 } });
    const lifted = (cc: Config): SweepDeps => ({ ...deps(cc) });
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [s.errand.id]);
    expect((await sweep(lifted(c))).requeued).toBe(1);
    const [answer] = await runsOf(s.errand.id);
    // The requeued answer succeeded: its claim (Y's turn 1; next X) clears the retry.
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer!.id]);
    expect(await db.tx((t) => claimTurn(t, { errandId: s.errand.id, side: "target", turn: 1, revision: 0, threadSeq: 1, next: "initiator", idle: false }))).toBe(true);
    // X's step then lost (no run, nothing owed): queued again, not spent.
    const swept = await sweep(lifted(c));
    expect([swept.requeued, swept.lost]).toEqual([1, 0]);
    expect((await runsOf(s.errand.id)).at(-1)).toMatchObject({ status: "queued", agent_id: s.x, errand_step: "step" });
  });

  test("never an idle thread, and never a side at its cap", async () => {
    const idle = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update errands set idle_since = now() where id = $1", [idle.errand.id]);
    const capped = await seedErrand(app, { a, state: "open", nextSide: "initiator" });
    await db.query("update errands set initiator_turns = 20, target_turns = 20 where id = $1", [capped.errand.id]);
    expect(await sweep(deps())).toEqual({ ...NOTHING, fused: 1 });
    expect(await runsOf(idle.errand.id)).toEqual([]);
    expect((await runsOf(capped.errand.id)).map((r) => r.errand_step)).toEqual(["report"]);
  });
});

describe("the switches", () => {
  test("ERRANDS off: every live errand → unavailable (switch), a line each; a done errand's owed final → cleared with A's done line; nothing else runs", async () => {
    const off = config({ errands: { enabled: false } });
    const drafting = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update errands set notes_revision = 0 where id = $1", [drafting.errand.id]);
    await setOwed(db, drafting.errand.id, "initiator", "opening");
    const holding = await seedErrand(app, { a, state: "holding" });
    await db.query("update errands set opening_text = '你好', hold_until = $2 where id = $1", [holding.errand.id, new Date(T0 - 1000)]);
    const open = await seedErrand(app, { a, b, state: "open", nextSide: "target", x: drafting.x });
    const done = await seedErrand(app, { a, state: "done" });
    await db.query("update errands set end_seq = 0, listening_until = now() + interval '1 day' where id = $1", [done.errand.id]);
    await setOwed(db, done.errand.id, "initiator", "final");
    const swept = await sweep(deps(off));
    expect(swept).toEqual({ ...NOTHING, switched: 3, settled: 1 });
    for (const s of [drafting, holding, open]) {
      expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "switch" });
      expect(await linesOf(s.errand.id)).toEqual([{ owner_id: a.id, code: "unavailable_self" }]);
    }
    expect(await row(done.errand.id)).toMatchObject({ state: "done", initiator_owed: null });
    expect(await linesOf(done.errand.id)).toEqual([{ owner_id: a.id, code: "done" }]);
    // Nothing queued, nothing posted, nothing delivered (the outbox waits while errands are off).
    expect(await runsOf(drafting.errand.id)).toEqual([]);
    expect(published).toEqual([]);
    expect(await sweep(deps(off))).toEqual(NOTHING);
  });

  test("ERRANDS off and nothing live: the sweep is two statements", async () => {
    let statements = 0;
    const counting = Object.create(db) as Db;
    counting.query = ((...args: Parameters<Db["query"]>) => (statements++, db.query(...args))) as Db["query"];
    counting.tx = ((work: Parameters<Db["tx"]>[0]) => (statements++, db.tx(work))) as Db["tx"];
    expect(await sweep(deps(config({ errands: { enabled: false } }), counting))).toEqual(NOTHING);
    expect(statements).toBe(2);
  });

  test("SOCIAL off (errands on): live errands end and their lines are delivered", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const swept = await sweep(deps(config({ social: false })));
    expect([swept.switched, swept.delivered]).toEqual([1, 0]);
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_cause: "switch" });
  });

  test("crossOwner off: a cross-owner errand ends (switch); a same-owner one goes on", async () => {
    const cross = await seedErrand(app, { a, b, state: "open" });
    const same = await seedErrand(app, { a, state: "open", nextSide: "target" });
    expect((await sweep(deps(config({ errands: { crossOwner: false } })))).switched).toBe(1);
    expect((await row(cross.errand.id)).state).toBe("ended");
    expect((await row(same.errand.id)).state).toBe("open");
  });
});

describe("listening, the outbox, housekeeping", () => {
  test("listening_until past → cleared, and the thread announced changed to its two owners, once; ahead → kept", async () => {
    const past = await seedErrand(app, { a, b, state: "done", opened: true });
    const ahead = await seedErrand(app, { a, state: "done", opened: true });
    await db.query("update errands set listening_until = $2 where id = $1", [past.errand.id, new Date(clockMs - 1000)]);
    await db.query("update errands set listening_until = $2 where id = $1", [ahead.errand.id, new Date(clockMs + 3_600_000)]);
    changed = [];
    expect((await sweep(deps())).listening).toBe(1);
    expect((await row(past.errand.id)).listening_until).toBeNull();
    expect((await row(ahead.errand.id)).listening_until).not.toBeNull();
    // (A page that has it open offers no box there any more: what is written there now is passed on to nobody.)
    expect(changed).toEqual([{ conversationId: past.s, principalIds: [a.id, b.id] }]);
    expect(again).toEqual([]);
    expect((await sweep(deps())).listening).toBe(0);
    expect(changed).toHaveLength(1);
  });

  test("pending deliveries are delivered; a delivery stored and never published (older than one sweep) is published, B's card to B's phones, the mark let go; a younger one waits", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    expect((await sweep(deps())).delivered).toBe(1);
    // B's card stored by a process that died before publishing it (the mark stays).
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver({ db, log, conversations: { publish: () => { throw new Error("died"); } } }, s.errand.id).catch(() => {});
    const marks = async () => (await db.query<{ key: string }>("select key from errand_marks where starts_with(key, 'errand-unpublished:')")).rows;
    expect(await marks()).toHaveLength(1);
    published = [];
    expect((await sweep(deps())).republished).toBe(0);
    // Older than one sweep (the mark is on the database's clock).
    await db.query("update errand_marks set at = now() - make_interval(secs => $1) where starts_with(key, 'errand-unpublished:')", [app.deps.config.errands.sweepMs / 1000 + 5]);
    expect((await sweep(deps())).republished).toBe(1);
    expect(published.map((m) => m.body.event)).toEqual(["errand_received"]);
    expect(received).toHaveLength(1);
    expect(received[0]!.ownerId).toBe(b.id);
    expect(await marks()).toEqual([]);
  });

  test("housekeeping: an ended errand's acceptance record and rewrite mark go; a holding one's stays; a phone's quiet window past goes", async () => {
    const held = await seedErrand(app, { a, b, state: "holding" });
    await db.query("update errands set opening_text = '你好', hold_until = $2 where id = $1", [held.errand.id, new Date(clockMs + 60_000)]);
    await db.tx((t) => recordAccepted(t, held.errand.id, new Date()));
    const ended = await seedErrand(app, { a, state: "ended" });
    await db.query("insert into errand_marks (key) values ($1)", [`errand-accepted:${ended.errand.id}:abc`]);
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0) returning id`,
      [ended.own, ended.x, a.id, ended.errand.id],
    );
    await db.query("insert into errand_marks (key) values ($1)", [`errand-rewritten:${run.rows[0]!.id}`]);
    await db.query("insert into errand_marks (key, at) values ('errand-push:dev:person:errands', $1)", [new Date(clockMs - 11 * 60_000)]);
    await sweep(deps());
    const keys = (await db.query<{ key: string }>("select key from errand_marks order by key")).rows.map((r) => r.key);
    expect(keys.filter((k) => k.startsWith(`errand-accepted:${held.errand.id}:`))).toHaveLength(1);
    expect(keys.filter((k) => k.includes(ended.errand.id) || k.includes(run.rows[0]!.id) || k.startsWith("errand-push:"))).toEqual([]);
  });
});

describe("a second sweep", () => {
  test("after a sweep that acted on every condition, a second changes nothing", async () => {
    const owed = await seedErrand(app, { a, b, state: "drafting" });
    await db.query("update errands set notes_revision = 0 where id = $1", [owed.errand.id]);
    await setOwed(db, owed.errand.id, "initiator", "opening");
    const lost = await seedErrand(app, { a, state: "drafting" });
    await db.query("update errands set notes_revision = 0 where id = $1", [lost.errand.id]);
    const expired = await seedErrand(app, { a, b, state: "open", x: lost.x });
    await openedAgo(expired.errand.id, 73 * 3_600_000);
    const first = await sweep(deps());
    expect(first.owed + first.lost + (first.fused ?? 0)).toBeGreaterThanOrEqual(3);
    const before = (await db.query(`select id, state, ${owedColumn("initiator")}, ${owedColumn("target")}, requeued from errands order by id`)).rows;
    expect(await sweep(deps())).toEqual(NOTHING);
    expect((await db.query(`select id, state, ${owedColumn("initiator")}, ${owedColumn("target")}, requeued from errands order by id`)).rows).toEqual(before);
    expect(JSON.stringify(lines)).not.toContain(owed.errand.id);
  });
});
