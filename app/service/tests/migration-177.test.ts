import { afterAll, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

/** Migration 177: the replies a vendor refused for their content are found without reading any other. */
const { db } = useApp({ env: SITE_ENV, agentWorker: false });
const NAME = "177_refused_reply_runs";

afterAll(async () => {
  await runMigrations(testDatabaseUrl(), { quiet: true });
});

it("177 adds the index and nothing else, both ways; its Down is declared", async () => {
  const index = async () => (await db.query<{ indexdef: string }>("select indexdef from pg_indexes where schemaname = 'public' and indexname = 'agent_runs_content_refused_idx'")).rows;
  expect((await index())[0]!.indexdef).toMatch(/\(agent_id, conversation_id, route, created_at\) WHERE .*content_refused/);
  await undoAfter(testDatabaseUrl(), NAME);
  await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
  expect(await index()).toEqual([]);
  await runMigrations(testDatabaseUrl(), { quiet: true });
  expect(await index()).toHaveLength(1);
  expect(DOWN_REMOVES[NAME] ?? "").toMatch(/agent_runs_content_refused_idx/);
}, 120_000);
