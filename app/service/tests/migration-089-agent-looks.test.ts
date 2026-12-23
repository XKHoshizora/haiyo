import { afterAll, describe, expect, it } from "vitest";
import { PERSONA_MAX } from "../src/agents/persona.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 089 (the Agent's look, design 2026-12-07 §6): `agent_looks` (one optional row per Agent), `look_reports` and `look_days`.
 * Its Down holds every look key in `pending_blobs` before dropping the tables (the sweep then deletes the files), and moves the open
 * look reports into `agent_reports` as reason `other` (an open report of the same reporter on the same Agent wins). Through the real
 * runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "089_agent_looks";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const exists = async (table: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${table}`])).rows[0]!.t !== null;

/** A look row written straight, as the store writes one. */
async function look(agentId: string, over: Record<string, unknown> = {}) {
  const row = { revision: 1, state: "shown", full_key: `look-${agentId}-f`, card_key: `look-${agentId}-c`, description: "", description_source: null, ...over };
  await db.query(
    "insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1, $2, $3, $4, $5, $6, $7)",
    [agentId, row.revision, row.state, row.full_key, row.card_key, row.description, row.description_source],
  );
}

describe("089: the Agent's look", () => {
  it("is applied; its rows hold only consistent states; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect([await exists("agent_looks"), await exists("look_reports"), await exists("look_days")]).toEqual([true, true, true]);
    const owner = await signUp(app, "m89_shape");
    const a = await mustCreateAgent(app, owner);
    const b = await mustCreateAgent(app, owner);
    await look(a.id);
    // Defaults: an idle job, not held, no text.
    expect((await db.query("select state, description, description_source, job, job_lease_until, held from agent_looks where agent_id = $1", [a.id])).rows).toEqual([
      { state: "shown", description: "", description_source: null, job: "idle", job_lease_until: null, held: false },
    ]);
    const bad = (sql: string, params: unknown[]) => expect(db.query(sql, params)).rejects.toThrow(/check|violates/);
    // Keys exactly when there is a look.
    await bad("update agent_looks set state = 'none' where agent_id = $1", [a.id]);
    await bad("update agent_looks set card_key = null where agent_id = $1", [a.id]);
    await db.query("update agent_looks set state = 'none', full_key = null, card_key = null where agent_id = $1", [a.id]);
    await bad("update agent_looks set full_key = 'x' where agent_id = $1", [a.id]);
    await db.query("update agent_looks set state = 'private', full_key = 'f2', card_key = 'c2' where agent_id = $1", [a.id]);
    await bad("update agent_looks set state = 'public' where agent_id = $1", [a.id]);
    // A source exactly when there is text. The far limit, the persona's, is the service's to hold and no longer the column's (176: a
    // locked text is longer than its words): the owner's words at the route (`agentPersona`) and the writer's in `draftText`, both in
    // tests/look-writer.test.ts.
    await bad("update agent_looks set description = 'x' where agent_id = $1", [a.id]);
    await bad("update agent_looks set description_source = 'owner' where agent_id = $1", [a.id]);
    await bad("update agent_looks set description = 'x', description_source = 'someone' where agent_id = $1", [a.id]);
    await db.query("update agent_looks set description = $2, description_source = 'owner' where agent_id = $1", [a.id, "长".repeat(PERSONA_MAX + 1)]);
    await db.query("update agent_looks set description = $2, description_source = 'writer' where agent_id = $1", [a.id, "长".repeat(PERSONA_MAX)]);
    await bad("update agent_looks set job = 'busy' where agent_id = $1", [a.id]);
    for (const job of ["queued", "running", "failed", "no_model", "no_budget", "idle"]) await db.query("update agent_looks set job = $2 where agent_id = $1", [a.id, job]);
    await bad("update agent_looks set revision = 0 where agent_id = $1", [a.id]);
    // One row per Agent; an Agent that is no principal has none.
    await expect(look(a.id)).rejects.toThrow(/duplicate key/);
    await expect(look("00000000-0000-4000-8000-000000000000")).rejects.toThrow(/foreign key/);
    // Reports: since 169 multiple notes can total more than 500 characters; one open report per reporter, Agent and revision; an outcome exactly when handled.
    const r = await signUp(app, "m89_rep");
    const report = (rev: number, note = "") => db.query("insert into look_reports (reporter_id, agent_id, revision, note) values ($1, $2, $3, $4) returning id", [r.id, b.id, rev, note]);
    await report(1);
    await expect(report(1)).rejects.toThrow(/duplicate key/);
    await report(2, "x".repeat(500));
    await db.query("update look_reports set note = note || $2 where reporter_id = $1 and revision = 2", [r.id, "y".repeat(500)]);
    await bad("update look_reports set outcome = 'hidden' where revision = 1 and agent_id = $1", [b.id]);
    await bad("update look_reports set handled_at = now() where revision = 1 and agent_id = $1", [b.id]);
    await db.query("update look_reports set handled_at = now(), outcome = 'superseded' where revision = 1 and agent_id = $1", [b.id]);
    await report(1);
    // The budget: one count per scope and day.
    await db.query("insert into look_days (scope, day, calls) values ('site', current_date, 1)");
    await expect(db.query("insert into look_days (scope, day, calls) values ('site', current_date, 1)")).rejects.toThrow(/duplicate key/);
    await bad("insert into look_days (scope, day, calls) values ('site', current_date - 1, -1)", []);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/agent_looks/);
    expect(removes).toMatch(/look_reports/);
    expect(removes).toMatch(/pending_blobs/);
    expect(removes).toMatch(/must be undone before 088/);
  });

  it("Down holds every look key, moves the open look reports into agent_reports (an open one of the same reporter on the Agent wins), drops the three tables; Up again gives them back empty", async () => {
    const owner = await signUp(app, "m89_down");
    const [rep1, rep2, rep3] = [await signUp(app, "m89_r1"), await signUp(app, "m89_r2"), await signUp(app, "m89_r3")];
    const a = await mustCreateAgent(app, owner);
    const b = await mustCreateAgent(app, owner);
    const c = await mustCreateAgent(app, owner);
    await look(a.id);
    await look(b.id, { state: "private", full_key: "look-b-full", card_key: "look-b-card" });
    await look(c.id, { revision: 4, state: "none", full_key: null, card_key: null });
    const lr = (who: string, agent: string, rev: number, note: string, handled = false) =>
      db.query(
        `insert into look_reports (reporter_id, agent_id, revision, note, handled_at, outcome) values ($1, $2, $3, $4, ${handled ? "now(), 'dismissed'" : "null, null"})`,
        [who, agent, rev, note],
      );
    await lr(rep1.id, a.id, 1, "rep1 on a"); // moved
    await lr(rep1.id, b.id, 1, "rep1 on b, older");
    await lr(rep1.id, b.id, 2, "rep1 on b, newer"); // one of the two moved: one open agent report per reporter and Agent
    await lr(rep2.id, a.id, 1, "rep2 on a, loses"); // rep2 already has an open agent report on a: that one wins
    await lr(rep3.id, a.id, 1, "rep3 handled", true); // handled: not moved
    await db.query("insert into agent_reports (reporter_id, target_kind, agent_id, reason, note) values ($1, 'agent', $2, 'spam', 'the agent report')", [rep2.id, a.id]);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect([await exists("agent_looks"), await exists("look_reports"), await exists("look_days")]).toEqual([false, false, false]);
      const held = (await db.query<{ key: string }>("select key from pending_blobs where key = any($1::text[])", [[`look-${a.id}-f`, `look-${a.id}-c`, "look-b-full", "look-b-card"]])).rows.map((r) => r.key).sort(); // (sorted here: the database's collation orders these keys differently from machine to machine)
      expect(held).toEqual([`look-${a.id}-c`, `look-${a.id}-f`, "look-b-card", "look-b-full"].sort());
      const reports = (await db.query("select reporter_id, agent_id, reason, note from agent_reports where agent_id = any($1::uuid[]) and handled_at is null order by note", [[a.id, b.id]])).rows;
      expect(reports).toHaveLength(3);
      expect(reports).toEqual(
        expect.arrayContaining([
          { reporter_id: rep1.id, agent_id: a.id, reason: "other", note: "rep1 on a" },
          { reporter_id: rep2.id, agent_id: a.id, reason: "spam", note: "the agent report" },
          expect.objectContaining({ reporter_id: rep1.id, agent_id: b.id, reason: "other" }),
        ]),
      );
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query("select count(*)::int as n from agent_looks")).rows[0]).toEqual({ n: 0 });
      expect((await db.query("select count(*)::int as n from look_reports")).rows[0]).toEqual({ n: 0 });
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
