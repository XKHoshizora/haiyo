import { afterAll, describe, expect, test } from "vitest";
import { runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Migrations 079 (the errands' tables and the six `agent_runs` columns) and 080 (`principals.name_changed_at`), errands Step 0. Nothing
 * reads or writes these tables yet: the checks here are the schema's own. The Up/Down cases run through the real runner on this
 * database; whatever happens, the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

let serial = 0;
const tag = (p: string) => `${p}${++serial}_${Math.random().toString(36).slice(2, 6)}`;
async function human(createdAt?: Date): Promise<string> {
  const h = tag("h");
  await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1::text, $1::text, $1::text || '@example.test', true)`, [`auth-${h}`]);
  const { rows } = await db.query<{ id: string }>(
    `insert into principals (kind, handle, display_name, auth_user_id, created_at) values ('human', $1::citext, $1::text, 'auth-' || $1::text, coalesce($2::timestamptz, now())) returning id`,
    [h, createdAt ?? null],
  );
  return rows[0]!.id;
}
async function agent(owner: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(`insert into principals (kind, handle, display_name, owner_id) values ('agent', $1::citext, $1::text, $2) returning id`, [tag("a"), owner]);
  await db.query(`insert into agents (principal_id) values ($1)`, [rows[0]!.id]);
  return rows[0]!.id;
}
async function conversation(creator: string, type = "agent"): Promise<string> {
  return (await db.query<{ id: string }>(`insert into conversations (type, creator_id) values ($1, $2) returning id`, [type, creator])).rows[0]!.id;
}
/** A world: owner A with Agent X and its own conversation, owner B with Agent Y, a social conversation S. */
async function world() {
  const a = await human();
  const b = await human();
  const x = await agent(a);
  const y = await agent(b);
  const own = await conversation(a);
  const s = await conversation(a, "agent_social");
  return { a, b, x, y, own, s };
}
type World = Awaited<ReturnType<typeof world>>;
async function errand(w: World, o: Record<string, unknown> = {}, pair?: { x: string; y: string }): Promise<string> {
  const row: Record<string, unknown> = {
    owner_id: w.a,
    initiator_id: pair?.x ?? w.x,
    target_id: pair?.y ?? w.y,
    target_owner_id: w.b,
    own_conversation_id: w.own,
    strong: true,
    state: "drafting",
    ...o,
  };
  const cols = Object.keys(row);
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    Object.values(row),
  );
  return rows[0]!.id;
}
async function run(w: World, o: Record<string, unknown> = {}): Promise<string> {
  const row: Record<string, unknown> = { purpose: "reply", conversation_id: w.own, agent_id: w.x, owner_id: w.a, status: "done", covers_seq: 0, ...o };
  const cols = Object.keys(row);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning id`,
    Object.values(row),
  );
  return rows[0]!.id;
}

describe("079: errands", () => {
  test("one open thread per unordered pair: (X, Y) drafting and (Y, X) open collide; once the first is done, or ended, the second inserts", async () => {
    for (const first of ["done", "ended"]) {
      const w = await world();
      const one = await errand(w, { state: "drafting" });
      await expect(errand(w, { state: "open", conversation_id: w.s }, { x: w.y, y: w.x })).rejects.toThrow(/errands_one_open_per_pair/);
      await db.query(
        `update errands set state = $2, conversation_id = $3, end_reason = case when $2 = 'ended' then 'cancelled' end where id = $1`,
        [one, first, w.s],
      );
      expect(await errand(w, { state: "open", conversation_id: w.s }, { x: w.y, y: w.x })).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  test("the state's checks: open needs S; ended needs a reason; open with a reason fails", async () => {
    const w = await world();
    await expect(errand(w, { state: "open" })).rejects.toThrow(/errands_check/);
    await expect(errand(w, { state: "ended" })).rejects.toThrow(/errands_check/);
    await expect(errand(w, { state: "open", conversation_id: w.s, end_reason: "expired" })).rejects.toThrow(/errands_check/);
    // Drafting and holding have no S yet; ended may have none.
    expect(await errand(w, { state: "ended", end_reason: "withdrawn" })).toBeTruthy();
  });

  test("a side's obligation takes only its side's values (082: errand_owed, where 079 had a marker column a side), once per kind", async () => {
    const w = await world();
    const e = await errand(w);
    const owe = (side: string, kind: string) => db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, $2, $3, 0)", [e, side, kind]);
    await expect(owe("initiator", "answer")).rejects.toThrow(/errand_owed_side_kind/);
    await expect(owe("target", "opening")).rejects.toThrow(/errand_owed_side_kind/);
    await expect(owe("initiator", "surprise")).rejects.toThrow(/errand_owed_kind_check/);
    await owe("initiator", "opening");
    // (R2S: once per errand, side and kind while owed — `errand_owed_open`; the rows' own key is their id.)
    await expect(owe("initiator", "opening")).rejects.toThrow(/errand_owed_open/);
    await owe("target", "answer");
  });

  test("errand_instructions: one row per (own conversation, max_seq); an outcome the tool alone says is never stored", async () => {
    const w = await world();
    const ask = await run(w);
    const insert = (seq: number, outcome: string) =>
      db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome) values ($1, $2, array[$2::bigint], $3, $4)", [w.own, seq, ask, outcome]);
    await insert(12, "started");
    await expect(insert(12, "not_named")).rejects.toThrow(/errand_instructions_own_conversation_id_max_seq_key/);
    await expect(insert(13, "unavailable")).rejects.toThrow(/errand_instructions_outcome_check/);
    await insert(105, "limit");
  });

  test("errand_reports: one row per (errand, side, n); errand_deliveries: one per (errand, owner, kind, code, n), the code telling the sides apart", async () => {
    const w = await world();
    const e = await errand(w);
    const report = (side: string, n: number) => db.query("insert into errand_reports (errand_id, side, n, kind, text) values ($1, $2, $3, 'interim', 'x')", [e, side, n]);
    await report("initiator", 1);
    await expect(report("initiator", 1)).rejects.toThrow(/errand_reports_errand_id_side_n_key/);
    await report("target", 1);
    const delivery = (code: string, n: number) =>
      db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'report', $4, $5)", [e, w.a, w.x, code, n]);
    await delivery("initiator", 1);
    await expect(delivery("initiator", 1)).rejects.toThrow(/errand_deliveries_errand_id_owner_id_kind_code_n_key/);
    await delivery("target", 1);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1", [e])).rowCount).toBe(2);
  });

  test("agent_runs: an errand needs its step, a report its kind and only a report has one; an ordinary reply inserts as before", async () => {
    const w = await world();
    const e = await errand(w);
    await expect(run(w, { errand_id: e })).rejects.toThrow(/agent_runs_errand_step/);
    await expect(run(w, { errand_id: e, errand_step: "report" })).rejects.toThrow(/agent_runs_errand_report/);
    await expect(run(w, { errand_id: e, errand_step: "step", errand_report: "final" })).rejects.toThrow(/agent_runs_errand_report/);
    expect(await run(w, { errand_id: e, errand_step: "report", errand_report: "final" })).toBeTruthy();
    expect(await run(w, { errand_id: e, errand_step: "opening", errand_revision: 0 })).toBeTruthy();
    const plain = await run(w);
    const row = (await db.query("select errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq from agent_runs where id = $1", [plain])).rows[0];
    expect(row).toEqual({ errand_id: null, errand_step: null, errand_report: null, errand_turn: null, errand_revision: null, errand_thread_seq: null });
  });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
/** The last migration (errands milestone 2, 082), then several attachments (081): applied after 080, so taken back before it each time. */
const TIP = "082_errands_m2";
const FILES = "081_message_files";
/**
 * What `information_schema` (and the catalogue's constraints and indexes) says of the public schema. The columns in their order, but
 * not the raw `ordinal_position`: Postgres never reuses the number of a dropped column, so a Down and an Up move the numbers of the
 * columns they re-add while their order stays the same.
 */
async function schemaNow(): Promise<unknown> {
  const columns = await db.query(
    `select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
      where table_schema = 'public' order by table_name, ordinal_position`,
  );
  const constraints = await db.query(
    `select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as d from pg_constraint
      where connamespace = 'public'::regnamespace order by 1, 2`,
  );
  const indexes = await db.query("select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2");
  return { columns: columns.rows, constraints: constraints.rows, indexes: indexes.rows };
}

describe("080: principals.name_changed_at", () => {
  test("after 080 every existing principal's name_changed_at is its created_at (12 and 105 principals); one made after has now()", async () => {
    expect(await last()).toBe(TIP);
    try {
      for (const count of [12, 105]) {
        expect(await last()).toBe(TIP);
        await undoMigration(url, TIP, sure);
        await undoMigration(url, FILES, sure);
        await undoMigration(url, "080_name_changed_at", sure);
        const base = Date.UTC(2026, 0, 1);
        for (let i = 0; i < count; i++) await human(new Date(base + i * 3_600_000 + i));
        await runMigrations(url, { quiet: true });
        const { rows } = await db.query<{ n: number; same: number }>(
          "select count(*)::int as n, count(*) filter (where name_changed_at = created_at)::int as same from principals",
        );
        expect(rows[0]!.n).toBeGreaterThanOrEqual(count);
        expect(rows[0]!.same).toBe(rows[0]!.n);
      }
      const fresh = await human(new Date(Date.UTC(2025, 5, 1)));
      const { rows } = await db.query<{ off: number }>("select abs(extract(epoch from (name_changed_at - now())))::float8 as off from principals where id = $1", [fresh]);
      expect(rows[0]!.off).toBeLessThan(1);
      await expect(db.query("update principals set name_changed_at = null where id = $1", [fresh])).rejects.toThrow(/not-null|null value/);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  test("Up, Down, Up of 080 then 079 on a populated database leaves the schema as the first Up left it", async () => {
    expect(await last()).toBe(TIP);
    try {
      const before = await schemaNow();
      // Populated: an errand with every child row, a run that served it, a delivery.
      const w = await world();
      const e = await errand(w, { state: "open", conversation_id: w.s });
      const r = await run(w, { errand_id: e, errand_step: "step", errand_turn: 1 });
      await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, 3, '{3}', $2, 'started', $3, 0)", [w.own, r, e]);
      await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', gen_random_uuid(), 'v', false, 'use')", [e]);
      const rep = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'final', 'x') returning id", [e])).rows[0]!.id;
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, report_id) values ($1, $2, $3, 'report', 'initiator', 1, $4)", [e, w.a, w.x, rep]);
      await db.query("insert into errand_judge_usage (owner_id, day) values ($1, current_date)", [w.a]);
      await db.query("insert into errand_marks (key) values ('sweep')");
      await undoMigration(url, TIP, sure);
      await undoMigration(url, FILES, sure);
      await undoMigration(url, "080_name_changed_at", sure);
      await undoMigration(url, "079_errands", sure);
      expect(await last()).toBe("078_deferred_calls");
      expect((await db.query<{ t: string | null }>("select to_regclass('public.errands')::text as t")).rows[0]!.t).toBeNull();
      // The run that served the errand is still there, as an ordinary run.
      expect((await db.query("select 1 from agent_runs where id = $1", [r])).rowCount).toBe(1);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(TIP);
      expect(await schemaNow()).toEqual(before);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
