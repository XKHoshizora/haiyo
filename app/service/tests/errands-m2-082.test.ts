import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeEach, describe, expect, test } from "vitest";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { readErrand } from "../src/errands/store.ts";
import { sweep, type SweepDeps } from "../src/errands/sweep.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { seedErrand, setOwed } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Migration 082 (errands milestone 2, plan revision 3, §3 "Migration 082"), through the real runner on this database: Up from milestone 1's
 * shape on a populated database (errands in all five states, a queued step, an admitted running answer, a report owed, a report row
 * written before its run finished, a held opening, the version and names marks) — its backfills, then start-up recovery (`recoverRuns`)
 * and the sweep, after which every owed thing has proceeded exactly once; Down back to milestone 1's shape (the markers, the marks and the
 * narrow `n` restored), Up again, recovery and the sweep again, and the schema as the first Up left it. Each of Down's seven refusals,
 * alone. Whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "082_errands_m2";
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query<{ data_type: string }>("select data_type from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rows[0]?.data_type ?? null;
const sweepDeps = (): SweepDeps => ({
  db,
  config: app.deps.config,
  log: silent as never,
  now: () => Date.now(),
  afterCommit: () => {},
  notesPass: () => {},
  post: () => Promise.resolve(),
  conversations: { publish: () => {} },
  realtime: { pushNoticeAgain: () => {} },
  push: { errandReceived: () => {} },
});
/** Start-up as `app.ts` does it (recovery before the worker), then one sweep. */
async function startUp(): Promise<void> {
  await recoverRuns(db, app.deps.config, silent);
  await sweep(sweepDeps());
}

/**
 * Fix round 1, finding 8: milestone 1's OWN start-up code, for the database after Down. The last commit before 082 on this branch
 * (`M1_COMMIT`: lane/multiattach merged, 081 its tip) has its `app/service/src` written out by git into `dist/` (git-ignored) under this
 * package, so that its imports of `pg`, `fastify` … resolve to this package's `node_modules`, and its `recoverRuns` and `sweep` are run as
 * they were shipped — on the markers, never on 082's tables.
 */
const M1_COMMIT = "6b4ed28395356663bbfdd8f3e43f0bde4add6472";
async function m1StartUp(): Promise<() => Promise<void>> {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..", "dist", `m1-${M1_COMMIT.slice(0, 8)}`);
  if (!existsSync(join(root, "app", "service", "src", "agents", "port-impl.ts"))) {
    mkdirSync(root, { recursive: true });
    const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: here, encoding: "utf8" }).trim();
    execFileSync("git", ["archive", "--format=tar", "-o", join(root, "m1.tar"), M1_COMMIT, "app/service/src"], { cwd: repo });
    // Relative names only: Git's tar and Windows' tar both read them (a drive letter is a remote host to one of them).
    execFileSync("tar", ["-xf", "m1.tar"], { cwd: root });
  }
  const src = join(root, "app", "service", "src");
  const m1Port = await import(pathToFileURL(join(src, "agents", "port-impl.ts")).href);
  const m1Sweep = await import(pathToFileURL(join(src, "errands", "sweep.ts")).href);
  return async () => {
    await m1Port.recoverRuns(db, app.deps.config, silent);
    await m1Sweep.sweep(sweepDeps());
  };
}
/** Every active run of each errand, as `step/report:turn`, by errand id. */
async function active(): Promise<Record<string, string[]>> {
  const { rows } = await db.query<{ errand_id: string; what: string }>(
    `select errand_id, errand_step || coalesce(':' || errand_report, '') || coalesce(':' || errand_turn, '') || ':' || status as what
       from agent_runs where errand_id is not null and status in ('queued', 'running') order by errand_id, what`,
  );
  const out: Record<string, string[]> = {};
  for (const r of rows) (out[r.errand_id] ??= []).push(r.what);
  return out;
}
/** What the public schema says (as tests/schema-errands.test.ts reads it: columns in their order, not their numbers). */
async function schemaNow(): Promise<unknown> {
  const columns = await db.query(
    `select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
      where table_schema = 'public' order by table_name, ordinal_position`,
  );
  const constraints = await db.query("select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as d from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2");
  const indexes = await db.query("select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2");
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}
/** A names mark as milestone 1's `storeAskNames` wrote it: PostgreSQL's text of `json_build_array(A, B, X, Y)` (", " between), base64. */
const namesKey = (id: string, names: string[]) => `errand-names:${id}:${Buffer.from(`[${names.map((n) => JSON.stringify(n)).join(", ")}]`, "utf8").toString("base64")}`;

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "Alice");
  b = await signUp(app, "Bob");
});

/** A pair of Agents (X of A's, Y of B's), X's own conversation, and their S. */
async function pair() {
  const x = (await mustCreateAgent(app, a)).id as string;
  const y = (await mustCreateAgent(app, b)).id as string;
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
  const s = await db.tx(async (t) => (await ensureSocial(t, x, y)).conversationId);
  return { x, y, own, s };
}
type Pair = Awaited<ReturnType<typeof pair>>;

describe("082 on milestone 1's data", () => {
  test("Up backfills; recovery and the sweep move every owed thing once; Down restores milestone 1's shape; Up again; the schema as the first Up left it", async () => {
    expect(await last()).toBe(NAME);
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    const P = { draft: await pair(), hold: await pair(), step: await pair(), answer: await pair(), final: await pair(), early: await pair(), ended: await pair() };
    const schema082 = await schemaNow();
    try {
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe("081_message_files");
      expect(await column("errands", "initiator_owed")).toBe("text");
      expect(await column("errand_deliveries", "n")).toBe("smallint");

      // ---- milestone 1's rows, as its code wrote them (raw SQL: the code of this tree reads 082's shape).
      const errand = async (p: Pair, cols: Record<string, unknown>): Promise<string> => {
        const row: Record<string, unknown> = { owner_id: a.id, initiator_id: p.x, target_id: p.y, target_owner_id: b.id, own_conversation_id: p.own, strong: true, ...cols };
        const keys = Object.keys(row);
        return (await db.query<{ id: string }>(`insert into errands (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning id`, Object.values(row))).rows[0]!.id;
      };
      const opened = { conversation_id: null as string | null, opened_at: new Date() };
      const E = {
        draft: await errand(P.draft, { state: "drafting", initiator_owed: "opening", notes_revision: 0 }),
        hold: await errand(P.hold, { state: "holding", opening_text: "你好", hold_until: new Date(Date.now() + 3_600_000), notes_revision: 0 }),
        step: await errand(P.step, { ...opened, conversation_id: P.step.s, state: "open", next_side: "initiator", initiator_turns: 0, target_turns: 0 }),
        answer: await errand(P.answer, { ...opened, conversation_id: P.answer.s, state: "open", next_side: "target", initiator_turns: 1, thread_seq: 1 }),
        final: await errand(P.final, { ...opened, conversation_id: P.final.s, state: "done", initiator_turns: 1, target_turns: 1, initiator_owed: "final", listening_until: new Date(Date.now() + 3_600_000) }),
        early: await errand(P.early, { ...opened, conversation_id: P.early.s, state: "done", initiator_turns: 1, target_turns: 1, listening_until: new Date(Date.now() + 3_600_000) }),
        ended: await errand(P.ended, { state: "ended", end_reason: "withdrawn" }),
      };
      const run = async (p: Pair, errandId: string, c: Record<string, unknown>): Promise<string> => {
        const row: Record<string, unknown> = { purpose: "reply", conversation_id: p.s, agent_id: p.x, owner_id: a.id, caller_id: a.id, lane: "own", triggered_by: "human", covers_seq: 0, call_seqs: "{}", errand_id: errandId, errand_revision: 0, ...c };
        const keys = Object.keys(row);
        return (await db.query<{ id: string }>(`insert into agent_runs (${keys.join(", ")}) values (${keys.map((_, i) => `$${i + 1}`).join(", ")}) returning id`, Object.values(row))).rows[0]!.id;
      };
      const queuedStep = await run(P.step, E.step, { status: "queued", errand_step: "step", errand_turn: 1 });
      const runningAnswer = await run(P.answer, E.answer, {
        status: "running", agent_id: P.answer.y, owner_id: b.id, lane: "others", triggered_by: "agent", errand_step: "answer", errand_turn: 1, errand_thread_seq: 1,
        started_at: new Date(), admitted_at: new Date(), source: "site", model: "fast", charge_to: "balance", hold_micro: 5000, money_rule: 1,
      });
      const earlyRun = await run(P.early, E.early, { status: "running", errand_step: "report", errand_report: "final", errand_thread_seq: 2, started_at: new Date(Date.now() - 60_000) });
      await db.query("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'final', '谈好了')", [E.early]);
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, message_id) values ($1, $2, $3, 'vault', '', 5, 0)", [E.final, a.id, P.final.x]);
      // The stopgap marks: E.hold's version; E.draft's names (not the names now); a names mark E.hold's that does not read (names now).
      await db.query("insert into errand_marks (key, at) values ($1, '2026-11-30T01:02:03.456789Z')", [`errand-version:${E.hold}`]);
      await db.query("insert into errand_marks (key) values ($1)", [namesKey(E.draft, ["老A", "老B", "小X", "小Y"])]);
      await db.query("insert into errand_marks (key) values ($1)", [`errand-names:${E.hold}:not base64 json`]);

      // ---- Up: the backfills.
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(NAME);
      const owed = (await db.query("select errand_id, side, kind, revision, upto_seq, tries, refused_at from errand_owed order by kind")).rows;
      expect(owed).toEqual([
        { errand_id: E.final, side: "initiator", kind: "final", revision: 0, upto_seq: null, tries: 0, refused_at: null },
        { errand_id: E.draft, side: "initiator", kind: "opening", revision: 0, upto_seq: null, tries: 0, refused_at: null },
      ]);
      const hold = (await readErrand(db, E.hold))!;
      expect(hold.version).toBe(Date.parse("2026-11-30T01:02:03.456Z") * 1000 + 789);
      expect((await readErrand(db, E.draft))!.names).toEqual({ a: "老A", b: "老B", x: "小X", y: "小Y" });
      // Fix round 1, finding 7: an errand with no names mark (or one that does not read) keeps none — its notices go on reading the names
      // as they are now, as milestone 1 read them for it (deliver.ts `noticeWithAskNames` null → system.ts renders with the names now).
      expect(hold.names).toBeNull();
      expect((await readErrand(db, E.step))!.names).toBeNull();
      expect((await readErrand(db, E.answer))!).toMatchObject({ initiatorFuse: 1, targetFuse: 0, version: 0, unsureRun: 0, consulting: null, endSeq: null });
      expect((await db.query("select upto_seq::int as upto from errand_reports where errand_id = $1", [E.early])).rows).toEqual([{ upto: 2 }]);
      expect(await column("errand_deliveries", "n")).toBe("bigint");
      expect(await column("errands", "initiator_owed")).toBeNull();
      expect(await schemaNow()).toEqual(schema082);

      // ---- start-up: every owed thing proceeds exactly once.
      await startUp();
      const after = await active();
      expect(after).toEqual({
        [E.draft]: ["opening:queued"],
        [E.step]: ["step:1:queued"],
        [E.answer]: ["answer:1:queued"],
        [E.final]: ["report:final:queued"],
      });
      expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [queuedStep])).rows[0]!.status).toBe("queued");
      expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [runningAnswer])).rows[0]!.status).not.toBe("running");
      // The report whose row stood is ended done, never written twice.
      expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [earlyRun])).rows[0]!.status).toBe("done");
      expect((await db.query("select 1 from errand_reports where errand_id = $1", [E.early])).rowCount).toBe(1);
      expect((await db.query("select 1 from errand_owed")).rowCount).toBe(0);
      expect((await readErrand(db, E.hold))!.state).toBe("holding");
      // Again: nothing more.
      await startUp();
      expect(await active()).toEqual(after);

      // ---- Down: milestone 1's shape, with what is owed now as its markers — a late report of E.early (its Agent free), and one of
      // E.final behind its active final run — and the marks back.
      await setOwed(db, E.early, "initiator", "late");
      await setOwed(db, E.final, "initiator", "late");
      // A rename after Up: E.hold and E.step still read the names now (finding 7), E.draft its mark's.
      await db.query("update principals set display_name = 'Alice2' where id = $1", [a.id]);
      const versions = (await db.query<{ id: string; v: string }>("select id, version::text as v from errands where version > 0 order by id")).rows;
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe("081_message_files");
      const markers = async () =>
        (await db.query("select id, initiator_owed, target_owed from errands where initiator_owed is not null or target_owed is not null order by id")).rows;
      expect(await markers()).toEqual(
        [{ id: E.early, initiator_owed: "late", target_owed: null }, { id: E.final, initiator_owed: "late", target_owed: null }].sort((x, y) => (x.id < y.id ? -1 : 1)),
      );
      const marks = (await db.query<{ id: string; v: string }>(
        "select substr(key, 16) as id, (extract(epoch from at) * 1000000)::bigint::text as v from errand_marks where starts_with(key, 'errand-version:') order by 1",
      )).rows;
      expect(marks).toEqual(versions);
      // Names marks only where there were names (finding 7): none made up for an errand that had no (readable) mark.
      const nameMarks = (await db.query<{ key: string }>("select key from errand_marks where starts_with(key, 'errand-names:')")).rows;
      expect(nameMarks).toEqual([{ key: namesKey(E.draft, ["老A", "老B", "小X", "小Y"]) }]);
      expect(await column("errand_deliveries", "n")).toBe("smallint");
      expect(await column("errand_reports", "upto_seq")).toBeNull();
      expect((await db.query<{ t: string | null }>("select to_regclass('public.errand_owed')::text as t")).rows[0]!.t).toBeNull();

      // ---- Milestone 1's own start-up on the database Down left (finding 8), twice: E.final's active final run is kept (same id), its late
      // waits behind it; E.early's late is queued once; nothing more the second time — the same runs, the same deliveries.
      const m1 = await m1StartUp();
      const runIds = async () => (await db.query<{ id: string }>("select id from agent_runs where errand_id is not null and status in ('queued', 'running') order by id")).rows.map((r) => r.id);
      const deliveries = async () => (await db.query("select errand_id, owner_id, kind, code, n from errand_deliveries order by 1, 2, 3, 4, 5")).rows;
      const finalRun = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and status in ('queued', 'running')", [E.final])).rows.map((r) => r.id);
      expect(finalRun).toHaveLength(1);
      await m1();
      const m1After = await active();
      expect(m1After).toEqual({ ...after, [E.early]: ["report:late:queued"] });
      expect((await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and status in ('queued', 'running')", [E.final])).rows.map((r) => r.id)).toEqual(finalRun);
      expect(await markers()).toEqual([{ id: E.final, initiator_owed: "late", target_owed: null }]);
      const ids1 = await runIds();
      const deliveries1 = await deliveries();
      await m1();
      expect(await active()).toEqual(m1After);
      expect(await runIds()).toEqual(ids1);
      expect(await deliveries()).toEqual(deliveries1);
      expect(await markers()).toEqual([{ id: E.final, initiator_owed: "late", target_owed: null }]);

      // ---- Up again: the marker left is an obligation again; nothing is queued twice; the schema is the first Up's.
      await runMigrations(url, { quiet: true });
      expect(await schemaNow()).toEqual(schema082);
      expect((await db.query("select errand_id, side, kind from errand_owed")).rows).toEqual([{ errand_id: E.final, side: "initiator", kind: "late" }]);
      expect((await readErrand(db, E.draft))!.names).toEqual({ a: "老A", b: "老B", x: "小X", y: "小Y" });
      expect((await readErrand(db, E.hold))!.names).toBeNull();
      await startUp();
      const again = await active();
      expect(again).toEqual(m1After);
      expect(await runIds()).toEqual(ids1);
      await startUp();
      expect(await active()).toEqual(again);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 240_000);
});

describe("082's Down refuses, naming the errand, while a row holds work milestone 1 cannot represent (each alone; nothing undone)", () => {
  const refused = async (n: number, errandId: string) => {
    await expect(undoMigration(url, NAME, sure)).rejects.toThrow(new RegExp(`082 Down refused \\(${n}:[^)]*\\): errands .*${errandId}`));
    expect(await last()).toBe(NAME);
    expect((await db.query<{ t: string | null }>("select to_regclass('public.errand_owed')::text as t")).rows[0]!.t).not.toBeNull();
  };
  const runOf = async (s: { x: string; y: string; s: string | null; errand: { id: string } }, c: { step: string; turn?: number; report?: string; target?: boolean; status?: string }) =>
    db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_report, errand_turn, errand_revision, started_at)
       values ('reply', $9, $1, $2, $3, $4, 'own', 'human', 0, '{}', $5, $6, $7, $8, 0, case when $9 = 'running' then now() end)`,
      [s.s, c.target ? s.y : s.x, c.target ? b.id : a.id, a.id, s.errand.id, c.step, c.report ?? null, c.turn ?? null, c.status ?? "queued"],
    );

  test("1: an obligation on an ended errand; a final or late owed by the target's side", async () => {
    const ended = await seedErrand(app, { a, b, state: "ended" });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0)", [ended.errand.id]);
    await refused(1, ended.errand.id);
    await db.query("delete from errand_owed");
    const done = await seedErrand(app, { a, b, state: "done" });
    await setOwed(db, done.errand.id, "target", "final");
    await refused(1, done.errand.id);
  }, 120_000);

  test("2: two obligations on one side", async () => {
    const done = await seedErrand(app, { a, b, state: "done" });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0), ($1, 'initiator', 'late', 0)", [done.errand.id]);
    await refused(2, done.errand.id);
  }, 120_000);

  test("3: a queued step past turn 1, a target's report, a report of an ended errand, an extension; an interrupted one does not count", async () => {
    for (const c of [{ step: "step", turn: 2 }, { step: "answer", turn: 2, target: true }, { step: "report", report: "final", target: true }, { step: "extension" }]) {
      const s = await seedErrand(app, { a, b, state: "open" });
      await runOf(s, c);
      await refused(3, s.errand.id);
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1", [s.errand.id]);
    }
    const ended = await seedErrand(app, { a, b, state: "ended", opened: true });
    await runOf(ended, { step: "report", report: "final", status: "running" });
    // A report run made after the ending (milestone 2's final, D12), even marked interrupted since: refused.
    await refused(3, ended.errand.id);
    await db.query("update agent_runs set interrupted = 'agent_paused' where errand_id = $1", [ended.errand.id]);
    await refused(3, ended.errand.id);
    // Fix round 1, finding 1: an interrupted run of a live state is checked as any other — Y's final on a done errand, interrupted.
    const done = await seedErrand(app, { a, b, state: "done", opened: true });
    await runOf(done, { step: "report", report: "final", target: true, status: "running" });
    await db.query("update agent_runs set interrupted = 'agent_paused' where errand_id = $1", [done.errand.id]);
    await refused(3, done.errand.id);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1", [done.errand.id]);
    // The one exemption: a run the ending itself interrupted (it was there when the errand ended; store.ts endErrand) — milestone 1's
    // normal state just after an End, ended at its own end with nothing to carry over.
    await db.query("update errands set ended_at = now() where id = $1", [ended.errand.id]);
    await undoMigration(url, NAME, sure);
    await runMigrations(url, { quiet: true });
  }, 120_000);

  test("8: an obligation carrying what one marker cannot — a fixed endpoint, a refusal or a try, or a revision milestone 1 would not queue it at", async () => {
    for (const set of ["upto_seq = 3", "refused_at = now()", "tries = 1", "revision = 1"]) {
      const done = await seedErrand(app, { a, b, state: "done", opened: true });
      await setOwed(db, done.errand.id, "initiator", "final");
      await db.query(`update errand_owed set ${set} where errand_id = $1`, [done.errand.id]);
      await refused(8, done.errand.id);
      await db.query("delete from errand_owed");
    }
    // An extension's row at the errand's revision + 1 is what milestone 1 queued: not refused for that.
    const open = await seedErrand(app, { a, b, state: "open" });
    await setOwed(db, open.errand.id, "initiator", "extension");
    await db.query("update errand_owed set revision = revision + 1 where errand_id = $1", [open.errand.id]);
    await refused(8, open.errand.id);
    await setOwed(db, open.errand.id, "initiator", null);
    await setOwed(db, open.errand.id, "initiator", "extension");
    await undoMigration(url, NAME, sure);
    await runMigrations(url, { quiet: true });
  }, 120_000);

  test("4: an extension not posted", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs) values ($1, 1, '{3}')", [s.errand.id]);
    await refused(4, s.errand.id);
    await db.query("update errand_extensions set state = 'passed'");
    await refused(4, s.errand.id);
  }, 120_000);

  test("5: an open thread past one turn a side, or with routing counted", async () => {
    for (const set of ["initiator_turns = 2", "target_turns = 2", "unsure_run = 1", "initiator_consults = 1", "target_consults = 1"]) {
      const s = await seedErrand(app, { a, b, state: "open" });
      await db.query(`update errands set ${set} where id = $1`, [s.errand.id]);
      await refused(5, s.errand.id);
      await db.query("update errands set state = 'done' where id = $1", [s.errand.id]);
    }
  }, 120_000);

  test("6: a report whose recorded endpoint is not what its run gives", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'interim', 'x', 99)", [s.errand.id]);
    await refused(6, s.errand.id);
  }, 120_000);

  test("7: a delivery number above 32767", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'line', 'asks_you', 32768)", [s.errand.id, b.id, s.y]);
    await refused(7, s.errand.id);
  }, 120_000);
});
