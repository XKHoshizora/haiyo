import { afterAll, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

/** Migration 172: a note that is in the vault only because nobody could judge it says so. */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const NAME = "172_note_sort_waiting";

afterAll(async () => {
  await runMigrations(testDatabaseUrl(), { quiet: true });
});

it("172 leaves every note there is as it is, marked by nothing, both ways; its Down is declared", async () => {
  const owner = await signUp(app, "mig172");
  const agent = await mustCreateAgent(app, owner);
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '喜欢喝茶', true)", [owner.id]);
  await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '回答要简短', false)", [agent.id]);
  const notes = async () =>
    (
      await db.query(
        `select text, vault, vault_by, unsure, updated_at from owner_notes where owner_id = $1
         union all select text, vault, vault_by, unsure, updated_at from agent_notes where agent_id = $2`,
        [owner.id, agent.id],
      )
    ).rows;
  const marks = async () =>
    (await db.query("select sort_waiting_at from owner_notes where owner_id = $1 union all select sort_waiting_at from agent_notes where agent_id = $2", [owner.id, agent.id])).rows;
  const before = await notes();
  expect(await marks()).toEqual([{ sort_waiting_at: null }, { sort_waiting_at: null }]);

  await undoAfter(testDatabaseUrl(), NAME);
  await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
  expect(await notes()).toEqual(before);
  const columns = "select 1 from information_schema.columns where table_schema = 'public' and column_name = 'sort_waiting_at'";
  expect((await db.query(columns)).rowCount).toBe(0);

  await runMigrations(testDatabaseUrl(), { quiet: true });
  expect(await notes()).toEqual(before);
  expect(await marks()).toEqual([{ sort_waiting_at: null }, { sort_waiting_at: null }]);
  expect(DOWN_REMOVES[NAME] ?? "").toMatch(/sort_waiting_at on owner_notes and agent_notes/);
}, 120_000);
