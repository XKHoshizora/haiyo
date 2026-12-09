import { afterAll, describe, expect, it } from "vitest";
import { listenersFor } from "../src/agents/proactive/listeners.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 118 (the back office's migration N+2, docs/design/2026-12-07-admin-foundation.md §4.1): `principals.disabled_at` (a person
 * only), the one-row `site_switches`, the id-only `erasures`, the errands' end cause `operator`, and the index on `usage_records
 * (created_at)`. Its Down REFUSES while any of them holds an operator's decision; otherwise it drops them. Through the real runner on this
 * database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "118_admin_disable";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const table = async (name: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${name}`])).rows[0]!.t !== null;
const index = async (name: string) => (await db.query("select 1 from pg_indexes where schemaname = 'public' and indexname = $1", [name])).rowCount === 1;

/** A fresh owner and two Agents of theirs (made while the schema is today's: the people's routes read 118's column). */
async function parties(tag: string): Promise<{ owner: string; x: string; own: string; y: string }> {
  const owner = await signUp(app, `m118_${tag}`);
  const x = (await mustCreateAgent(app, owner, { handle: `m118x_${tag}` })) as { id: string; conversationId: string };
  const y = (await mustCreateAgent(app, owner, { handle: `m118y_${tag}` })) as { id: string };
  return { owner: owner.id, x: x.id, own: x.conversationId, y: y.id };
}
/** An ended errand between `p`'s two Agents, with end cause `cause`; its id. */
async function endedErrand(p: { owner: string; x: string; own: string; y: string }, cause: string): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, end_reason, end_cause, ended_at)
     values ($1, $2, $3, $1, $4, true, 'ended', 'cancelled', $5, now()) returning id`,
    [p.owner, p.x, p.y, p.own, cause],
  );
  return rows[0]!.id;
}

describe("118: a disabled person, the incident switches, the erasure list, an operator's end of an errand", () => {
  it("is applied (the last migration or under later ones) with its shapes; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await column("principals", "disabled_at")).toBe(true);
    // A person only: an Agent has its own switch (agents.disabled_at).
    const person = await signUp(app, "m118_shape");
    const agent = (await mustCreateAgent(app, person, { handle: "m118_shape_bot" })) as { id: string };
    await db.query("update principals set disabled_at = now() where id = $1", [person.id]);
    await expect(db.query("update principals set disabled_at = now() where id = $1", [agent.id])).rejects.toThrow(/principals_disabled_human/);
    await db.query("update principals set disabled_at = null where id = $1", [person.id]);
    // One row at most, a banner of 1 to 280 characters.
    await db.query("delete from site_switches");
    await db.query("insert into site_switches default values");
    await expect(db.query("insert into site_switches (id) values (false)")).rejects.toThrow(/site_switches_one_row/);
    await expect(db.query("insert into site_switches default values")).rejects.toThrow(/duplicate key|site_switches_pkey/);
    await expect(db.query("update site_switches set banner = $1", ["长".repeat(281)])).rejects.toThrow(/site_switches_banner_check/);
    await expect(db.query("update site_switches set banner = ''")).rejects.toThrow(/site_switches_banner_check/);
    await db.query("update site_switches set banner = $1", ["长".repeat(280)]);
    expect((await db.query("select registration_paused, site_paid_paused from site_switches")).rows).toEqual([{ registration_paused: false, site_paid_paused: false }]);
    // Ids only.
    expect(await column("erasures", "principal_id")).toBe(true);
    expect((await db.query("select count(*)::int as n from information_schema.columns where table_schema = 'public' and table_name = 'erasures'")).rows[0].n).toBe(2);
    // The operator's end of an errand.
    const shape = await parties("cause");
    await endedErrand(shape, "operator");
    await db.query("delete from errands");
    await expect(endedErrand(shape, "admin")).rejects.toThrow(/errands_end_cause_check/);
    expect(await index("usage_records_created_at")).toBe(true);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/principals\.disabled_at/);
    expect(removes).toMatch(/must be undone before 117/);
  });

  it("Down refuses, saying which and how many and changing nothing, while a person is disabled, an errand was ended by an operator, an id is listed or a switch is on; with none it drops everything; Up puts it back", async () => {
    await db.query("delete from errands");
    await db.query("delete from erasures");
    await db.query("delete from site_switches");
    await db.query("insert into site_switches default values");
    const person = await signUp(app, "m118_person");
    const down = await parties("down");
    try {
      await undoAfter(url, NAME);
      await db.query("update principals set disabled_at = now() where id = $1", [person.id]);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/118 Down refused \(1: a disabled person\): 1 person/);
      expect(await last()).toBe(NAME);
      await db.query("update principals set disabled_at = null");

      await endedErrand(down, "operator");
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/118 Down refused \(2: an errand an operator ended\): 1 errand/);
      await db.query("delete from errands");

      await db.query("insert into erasures (principal_id) values (gen_random_uuid())");
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/118 Down refused \(3: the erasure list\): 1 id/);
      await db.query("delete from erasures");

      await db.query("update site_switches set registration_paused = true");
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/118 Down refused \(4: an incident switch is on\)/);
      await db.query("update site_switches set registration_paused = false, banner = '维护中'");
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/118 Down refused \(4/);
      await db.query("update site_switches set banner = null");
      expect(await last()).toBe(NAME);
      expect(await column("principals", "disabled_at")).toBe(true);

      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("principals", "disabled_at")).toBe(false);
      expect([await table("site_switches"), await table("erasures"), await index("usage_records_created_at")]).toEqual([false, false, false]);
      await expect(endedErrand(down, "operator")).rejects.toThrow(/errands_end_cause_check/);
      // Today's code on that schema still answers: the group's listeners read an owner's disable tolerantly (principals/active.ts).
      // (The owner's own conversation with their Agent: that Agent listens for them, the owner not disabled.)
      expect(await listenersFor(db, down.own, 1)).toEqual([expect.objectContaining({ ownerId: down.owner })]);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await column("principals", "disabled_at")).toBe(true);
      expect((await db.query("select registration_paused, site_paid_paused, banner from site_switches")).rows).toEqual([{ registration_paused: false, site_paid_paused: false, banner: null }]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
