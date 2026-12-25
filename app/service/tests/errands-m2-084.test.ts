import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { deliver } from "../src/errands/deliver.ts";
import { readErrand } from "../src/errands/store.ts";
import { sweep, type SweepDeps } from "../src/errands/sweep.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { seedErrand, setOwed, writeFinal } from "./helpers/errands.ts";
import { truncateAll, useApp } from "./helpers/harness.ts";
import { migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Migration 084 (errands milestone 2, plan revision 3, §3 "Migration 084"), through the real runner on this database: Up from milestone 1's
 * shape on a populated database (errands in all five states, a queued step, an admitted running answer, a report owed, a report row
 * written before its run finished, a held opening, the version and names marks) — its backfills, then start-up recovery (`recoverRuns`)
 * and the sweep, after which every owed thing has proceeded exactly once; Down back to milestone 1's shape (the markers, the marks and the
 * narrow `n` restored), Up again, recovery and the sweep again, and the schema as the first Up left it. Each of Down's seven refusals,
 * alone. Whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "084_errands_m2";
/** The migration Down leaves as the last one — read from the folder, so a migration merged in under 084 moves nothing here. */
const BEFORE = migrationBefore(NAME);
/**
 * 084 as the last migration applied: whatever the folder holds after it is taken back first (its own tests are its own), here and after
 * each Up below. The last step puts every migration back.
 */
const up = async (): Promise<void> => {
  await runMigrations(url, { quiet: true });
  await undoAfter(url, NAME);
};
beforeAll(async () => {
  // Rows another file's last test left (the database is emptied BEFORE each test): an errand to a person, a tagged message or a held
  // supplement would make 086's / 087's Down refuse this file's rollback. harness.ts clears them at a file's end; this file does not
  // depend on every other file having done so (seen failing only inside the whole folder's run, 2026-12-07).
  await truncateAll(db, true);
  await up();
});
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});
const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query<{ data_type: string }>("select data_type from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rows[0]?.data_type ?? null;
/**
 * R2S: errand `id` deleted with what it has — its outbox rows, reports, notes, extensions, instructions and runs, then the errand itself,
 * whose cascade takes its obligations (the one delete migration 084 lets reach a report obligation). One transaction.
 */
const dropErrand = (id: string) =>
  db.tx(async (t) => {
    for (const table of ["errand_deliveries", "errand_reports", "errand_notes", "errand_extensions", "errand_instructions"]) await t.query(`delete from ${table} where errand_id = $1`, [id]);
    await t.query("delete from agent_runs where errand_id = $1", [id]);
    await t.query("delete from errands where id = $1", [id]);
  });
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
/**
 * Recover before the worker and run one sweep. A report queued on the upgraded schema must be delivered
 * before the rollback fixture can replace it with a late marker.
 */
async function startUp(): Promise<void> {
  // The schema here is 084's, the code is today's: the one list every run statement returns (agents/runs.ts `RUN_COLUMNS`) reads
  // `agent_runs.redraw_seq` since migration 112 (a picture's 重新生成). A real start-up never meets this — migrations run before any
  // code — so this walk lends the column for its start-up and takes it back (the schema comparisons around it see 084's own).
  // (And the same list reads `follow_up_of` since migration 146: a turn that finishes what a reply announced.)
  // (And settlement reads the prices a run was admitted at, `input_micro_per_token` / `output_micro_per_token`, since migration 124, and the
  // free allowance of its day, `free_daily_micro`, since migration 147; and its price for cached input, `cached_input_micro_per_token`, with
  // what a reply read from or wrote to a prompt cache, `usage_records.cache_read_tokens` / `cache_write_tokens`, since migration 148; and what another model answering cost the site, since migration 163.)
  // (And the run list reads which model a run's call was made to: `route` since migration 085, and that `site_price`.)
  await db.query("alter table agent_runs add column redraw_seq bigint, add column input_micro_per_token bigint, add column output_micro_per_token bigint, add column follow_up_of uuid, add column free_daily_micro bigint, add column cached_input_micro_per_token bigint, add column site_price jsonb, add column route text");
  await db.query("alter table usage_records add column cache_read_tokens integer, add column cache_write_tokens integer, add column site_cost_micro_points bigint");
  await db.query("alter table errands add column person_last_at timestamptz");
  await db.query("alter table errand_extensions add column held_text text, add column hold_until timestamptz");
  // (And an Agent's row is read with its `learned_digest`, 以后不用说, since migration 119.)
  await db.query("alter table agents add column learned_digest boolean not null default true");
  try {
    await recoverRuns(db, app.deps.config, silent, undefined);
    await sweep({ ...sweepDeps() });
  } finally {
    await db.query("alter table agents drop column learned_digest");
    await db.query("alter table errands drop column person_last_at");
  await db.query("alter table errand_extensions drop column held_text, drop column hold_until");
    await db.query("alter table agent_runs drop column redraw_seq, drop column input_micro_per_token, drop column output_micro_per_token, drop column follow_up_of, drop column free_daily_micro, drop column cached_input_micro_per_token, drop column site_price, drop column route");
    await db.query("alter table usage_records drop column cache_read_tokens, drop column cache_write_tokens, drop column site_cost_micro_points");
  }
}

/**
 * Fix round 1, finding 8: milestone 1's OWN start-up code, for the database after Down. The last commit before 084 on this branch
 * (`M1_COMMIT`: lane/multiattach merged, 081 its tip) has its `app/service/src` written out by git into `dist/` (git-ignored) under this
 * package, so that its imports of `pg`, `fastify` … resolve to this package's `node_modules`, and its `recoverRuns` and `sweep` are run as
 * they were shipped — on the markers, never on 084's tables.
 */
const M1_COMMIT = "6b4ed28395356663bbfdd8f3e43f0bde4add6472";
async function m1StartUp(): Promise<() => Promise<void>> {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = join(here, "..", "dist", `m1-${M1_COMMIT.slice(0, 8)}`);
  if (!existsSync(join(root, "app", "service", "src", "agents", "port-impl.ts"))) {
    mkdirSync(root, { recursive: true });
    const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: here, encoding: "utf8" }).trim();
    // A shallow checkout (the cloud's) does not hold milestone 1's commit: it is fetched by its id, alone.
    try {
      execFileSync("git", ["cat-file", "-e", `${M1_COMMIT}^{commit}`], { cwd: repo, stdio: "ignore" });
    } catch {
      execFileSync("git", ["fetch", "--quiet", "--depth=1", "origin", M1_COMMIT], { cwd: repo });
    }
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

describe("084 on milestone 1's data", () => {
  test("Up backfills; recovery and the sweep move every owed thing once; Down restores milestone 1's shape; Up again; the schema as the first Up left it", async () => {
    expect(await last()).toBe(NAME);
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    const P = { draft: await pair(), hold: await pair(), step: await pair(), answer: await pair(), final: await pair(), early: await pair(), ended: await pair() };
    const schema082 = await schemaNow();
    try {
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("errands", "initiator_owed")).toBe("text");
      expect(await column("errand_deliveries", "n")).toBe("smallint");

      // ---- milestone 1's rows, as its code wrote them (raw SQL: the code of this tree reads 084's shape).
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
      await up();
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
      // as they are now, as milestone 1 read them for it (deliver.ts `noticeDetailWithAskNames` null → system.ts renders with the names now).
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
    // A queued final remains owed until delivery.
    expect((await db.query("select errand_id, side, kind from errand_owed")).rows).toEqual([
      { errand_id: E.final, side: "initiator", kind: "final" },
    ]);
      expect((await readErrand(db, E.hold))!.state).toBe("holding");
      // Again: nothing more.
      await startUp();
      expect(await active()).toEqual(after);

      // ---- Down is refused while errand work is in flight (fix round 2): the four errands with a run queued.
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/084 Down refused \(3:[^)]*\): 4 errand\(s\)/);
      expect(await last()).toBe(NAME);
      // The deploy note's order: finish or end the in-flight errands, stop the instance, then roll back. Here every run is ended.
    await db.query(
      `update agent_runs set status = 'done', started_at = now(), finished_at = now(), errand_thread_seq = covers_seq
         where errand_id = $1 and status = 'queued' and errand_report = 'final'`,
      [E.final],
    );
    const final = await db.query<{ upto: number }>("select upto_seq::int as upto from errand_owed where errand_id = $1", [E.final]);
    await db.tx((t) => writeFinal(t, E.final, final.rows[0]!.upto));
    await deliver({ db, log: app.log }, E.final);
    expect((await db.query("select 1 from errand_owed")).rowCount).toBe(0);
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id is not null and status in ('queued', 'running')");
      expect(await active()).toEqual({});

      // ---- Down: milestone 1's shape, with what is owed now as its markers — a late report of E.early and one of E.final (their
      // Agents free) — and the marks back.
      await setOwed(db, E.early, "initiator", "late");
      await setOwed(db, E.final, "initiator", "late");
      // A rename after Up: E.hold and E.step still read the names now (finding 7), E.draft its mark's.
      await db.query("update principals set display_name = 'Alice2' where id = $1", [a.id]);
      const versions = (await db.query<{ id: string; v: string }>("select id, version::text as v from errands where version > 0 order by id")).rows;
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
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

      // ---- Milestone 1's own start-up on the database Down left (finding 8), twice: each late marker is queued once; nothing more the
      // second time — the same runs, the same deliveries.
      const m1 = await m1StartUp();
      const runIds = async () => (await db.query<{ id: string }>("select id from agent_runs where errand_id is not null and status in ('queued', 'running') order by id")).rows.map((r) => r.id);
      const deliveries = async () => (await db.query("select errand_id, owner_id, kind, code, n from errand_deliveries order by 1, 2, 3, 4, 5")).rows;
      await m1();
      const m1After = await active();
      expect(m1After).toMatchObject({ [E.early]: ["report:late:queued"], [E.final]: ["report:late:queued"] });
      expect(await markers()).toEqual([]);
      const ids1 = await runIds();
      const deliveries1 = await deliveries();
      await m1();
      expect(await active()).toEqual(m1After);
      expect(await runIds()).toEqual(ids1);
      expect(await deliveries()).toEqual(deliveries1);
      expect(await markers()).toEqual([]);

      // ---- Up again (the runs milestone 1 queued are left as they are: Up has no rule on runs); nothing is owed, nothing queued twice;
      // the schema is the first Up's.
      await up();
      expect(await schemaNow()).toEqual(schema082);
      expect((await db.query("select errand_id, side, kind from errand_owed")).rows).toEqual([]);
      expect((await readErrand(db, E.draft))!.names).toEqual({ a: "老A", b: "老B", x: "小X", y: "小Y" });
      expect((await readErrand(db, E.hold))!.names).toBeNull();
      await startUp();
      const again = await active();
      expect(again).toEqual(m1After);
      expect(await runIds()).toEqual(ids1);
      await startUp();
      expect(await active()).toEqual(again);
    } finally {
      await up();
    }
  }, 240_000);
});

describe("084's Down refuses, saying how many errands, while errand work is in flight or a row holds a state milestone 1 cannot represent (each alone; nothing undone)", () => {
  /** Refused by refusal `n`, counting `count` errands — a count, never a row's contents (fix round 2). */
  const refused = async (n: number, count = 1) => {
    await expect(undoMigration(url, NAME, sure)).rejects.toThrow(new RegExp(`084 Down refused \\(${n}:[^)]*\\): ${count} errand\\(s\\)`));
    expect(await last()).toBe(NAME);
    expect((await db.query<{ t: string | null }>("select to_regclass('public.errand_owed')::text as t")).rows[0]!.t).not.toBeNull();
  };
  const runOf = async (
    s: { x: string; y: string; s: string | null; errand: { id: string } },
    c: { step: string; turn?: number; report?: string; target?: boolean; status?: string; covers?: number },
    q: { query: (sql: string, params: unknown[]) => Promise<unknown> } = db,
  ) =>
    q.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_report, errand_turn, errand_revision, started_at)
       values ('reply', $9, $1, $2, $3, $4, 'own', 'human', $10, '{}', $5, $6, $7, $8, 0, case when $9 = 'running' then now() end)`,
      [s.s, c.target ? s.y : s.x, c.target ? b.id : a.id, a.id, s.errand.id, c.step, c.report ?? null, c.turn ?? null, c.status ?? "queued", c.covers ?? 0],
    );
  const endAllRuns = () => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id is not null and status in ('queued', 'running')");

  test("1: an obligation on an ended errand; a final or late owed by the target's side", async () => {
    const ended = await seedErrand(app, { a, b, state: "ended" });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0)", [ended.errand.id]);
    await refused(1);
    await db.query("delete from errand_owed");
    const done = await seedErrand(app, { a, b, state: "done" });
    await setOwed(db, done.errand.id, "target", "final");
    await refused(1);
  }, 120_000);

  test("2: two obligations on one side", async () => {
    const done = await seedErrand(app, { a, b, state: "done" });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0), ($1, 'initiator', 'late', 0)", [done.errand.id]);
    await refused(2);
  }, 120_000);

  test("3: ANY errand run queued or under way — even one milestone 1 would admit, even an interrupted one", async () => {
    // Fix round 2: no case-by-case exemption. A turn-1 step milestone 1 would run, and every kind milestone 1 would refuse.
    for (const c of [{ step: "step", turn: 1 }, { step: "step", turn: 2 }, { step: "answer", turn: 2, target: true }, { step: "report", report: "final", target: true }, { step: "extension" }]) {
      const s = await seedErrand(app, { a, b, state: "open" });
      await runOf(s, c);
      await refused(3);
      await endAllRuns();
    }
    // The reviewer's case (a): X's final on a `done` errand, frozen at the settling's endpoint (seq 10) and running, its obligation
    // already taken by `takeOwed` (no errand_owed row), while S may have gone on past 10: milestone 1's recovery would requeue it through S's last seq.
    const done = await seedErrand(app, { a, b, state: "done", opened: true });
    await db.query("update errands set end_seq = 10 where id = $1", [done.errand.id]);
    await runOf(done, { step: "report", report: "final", status: "running", covers: 10 });
    expect((await db.query("select 1 from errand_owed where errand_id = $1", [done.errand.id])).rowCount).toBe(0);
    await refused(3);
    await endAllRuns();
    // The reviewer's case (b): an `ended` errand whose final was queued in the End's own transaction (`created_at` = `ended_at`, one
    // `now()`), interrupted later. Round 1's exemption (`created_at <= ended_at`) let it through; milestone 1 cannot complete it.
    const ended = await seedErrand(app, { a, b, state: "done", opened: true });
    await db.tx(async (t) => {
      await t.query("update errands set state = 'ended', end_reason = 'withdrawn', ended_at = now(), end_seq = 0 where id = $1", [ended.errand.id]);
      await runOf(ended, { step: "report", report: "final", status: "running" }, t);
    });
    expect((await db.query<{ same: boolean }>("select r.created_at = e.ended_at as same from agent_runs r join errands e on e.id = r.errand_id where e.id = $1", [ended.errand.id])).rows).toEqual([{ same: true }]);
    await refused(3);
    await db.query("update agent_runs set interrupted = 'agent_paused' where errand_id = $1", [ended.errand.id]);
    await refused(3);
    // Milestone 1's own state just after an End — a run the ending interrupted, still `running` — is refused too (round 1 exempted it):
    // it is work in flight. Two errands at once are counted as two.
    const before = await seedErrand(app, { a, b, state: "open" });
    await runOf(before, { step: "step", turn: 1, status: "running" });
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn', ended_at = now() where id = $1", [before.errand.id]);
    await db.query("update agent_runs set interrupted = 'agent_paused' where errand_id = $1", [before.errand.id]);
    await refused(3, 2);
    // The clean case: once every run has ended (finished or ended, the instance stopped), Down goes through, and Up again.
    await endAllRuns();
    await undoMigration(url, NAME, sure);
    expect(await last()).toBe(BEFORE);
    expect(await column("errands", "initiator_owed")).toBe("text");
    await up();
    expect(await last()).toBe(NAME);
  }, 120_000);

  test("9: milestone 2's own state on any errand — consulting, a fuse's or a provisional settling, routing counted", async () => {
    for (const set of ["consulting = 'initiator'", "fuse = 'turns'", "provisional = true", "unsure_run = 1", "initiator_consults = 1", "target_consults = 1"]) {
      const s = await seedErrand(app, { a, b, state: "done", opened: true });
      await db.query(`update errands set ${set} where id = $1`, [s.errand.id]);
      await refused(9);
      await db.query("update errands set consulting = null, fuse = null, provisional = false, unsure_run = 0, initiator_consults = 0, target_consults = 0 where id = $1", [s.errand.id]);
    }
  }, 120_000);

  test("8: an obligation carrying what one marker cannot — a fixed endpoint, a refusal or a try, or a revision milestone 1 would not queue it at", async () => {
    for (const set of ["upto_seq = 3", "refused_at = now()", "tries = 1", "revision = 1"]) {
      const done = await seedErrand(app, { a, b, state: "done", opened: true });
      await setOwed(db, done.errand.id, "initiator", "final");
      await db.query(`update errand_owed set ${set} where errand_id = $1`, [done.errand.id]);
      await refused(8);
      // (A row with a fixed endpoint is a report obligation the table guards — R1S — and R2S: no statement deletes one but its errand's own
      // cascade; nor is it TRUNCATEd. So the errand goes, with what it has: its obligations by the cascade.)
      await expect(db.query("truncate errand_obligations")).rejects.toThrow("a report obligation ends only by its report or a told refusal");
      await dropErrand(done.errand.id);
      expect((await db.query("select 1 from errand_obligations where errand_id = $1", [done.errand.id])).rowCount).toBe(0);
    }
    // An extension's row at the errand's revision + 1 is what milestone 1 queued: not refused for that.
    const open = await seedErrand(app, { a, b, state: "open" });
    await setOwed(db, open.errand.id, "initiator", "extension");
    await db.query("update errand_owed set revision = revision + 1 where errand_id = $1", [open.errand.id]);
    await refused(8);
    await setOwed(db, open.errand.id, "initiator", null);
    await setOwed(db, open.errand.id, "initiator", "extension");
    await undoMigration(url, NAME, sure);
    await up();
  }, 120_000);

  test("4: an extension not posted", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs) values ($1, 1, '{3}')", [s.errand.id]);
    await refused(4);
    await db.query("update errand_extensions set state = 'passed'");
    await refused(4);
  }, 120_000);

  test("5: an open thread past one turn a side, or with routing counted", async () => {
    for (const set of ["initiator_turns = 2", "target_turns = 2", "unsure_run = 1", "initiator_consults = 1", "target_consults = 1"]) {
      const s = await seedErrand(app, { a, b, state: "open" });
      await db.query(`update errands set ${set} where id = $1`, [s.errand.id]);
      await refused(5);
      await db.query("update errands set state = 'done' where id = $1", [s.errand.id]);
    }
  }, 120_000);

  test("6: a report whose recorded endpoint is not what its run gives", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'interim', 'x', 99)", [s.errand.id]);
    await refused(6);
  }, 120_000);

  test("7: a delivery number above 32767", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'line', 'asks_you', 32768)", [s.errand.id, b.id, s.y]);
    await refused(7);
  }, 120_000);
});
