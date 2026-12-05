import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 082 (the set-up proposal's 称呼 and 关于你, 2026-12-04): persona_proposals.appellation, about, kept_appellation, not_kept and
 * agent_runs.confirms. Its Down drops those five and nothing else (081's columns under it stay). Through the real runner on this
 * database: what was applied after it is taken back first (tests/helpers/migrations.ts), and the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "082_proposal_about";
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
/** 082's five columns as `table.column: type, nullable, default`, and 081's fingerprint (under it), as one comparable picture. */
const picture = async () =>
  Object.fromEntries(
    (
      await db.query<{ k: string; v: string }>(
        `select table_name || '.' || column_name as k, data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-') as v
           from information_schema.columns
          where table_schema = 'public'
            and ((table_name = 'persona_proposals' and column_name in ('appellation', 'about', 'kept_appellation', 'not_kept'))
              or (table_name = 'agent_runs' and column_name = 'confirms')
              or (table_name = 'messages' and column_name = 'client_fingerprint'))
          order by 1`,
      )
    ).rows.map((r) => [r.k, r.v]),
  );
const UP = {
  "agent_runs.confirms": "boolean NO false",
  "messages.client_fingerprint": "text YES -",
  "persona_proposals.about": "jsonb YES -",
  "persona_proposals.appellation": "text YES -",
  "persona_proposals.kept_appellation": "text YES -",
  "persona_proposals.not_kept": "jsonb YES -",
};
const DOWN = { "messages.client_fingerprint": "text YES -" };
const counts = async () => (await db.query<{ p: number; r: number }>("select (select count(*)::int from persona_proposals) as p, (select count(*)::int from agent_runs) as r")).rows[0]!;

describe("082: the proposal's 称呼 and 关于你, and the confirmation reply", () => {
  it("is applied with its five columns; its Down is declared; Down (after what came later) drops the five and nothing else; Up brings them back", async () => {
    expect(await last()).toBe(lastMigration());
    expect((await db.query("select 1 from pgmigrations where name = $1", [NAME])).rowCount).toBe(1);
    expect(await picture()).toEqual(UP);
    expect(DOWN_REMOVES[NAME]).toMatch(/persona_proposals.appellation/);
    expect(DOWN_REMOVES[NAME]).toMatch(/persona_proposals.about/);
    expect(DOWN_REMOVES[NAME]).toMatch(/agent_runs.confirms/);
    const rows = await counts();
    try {
      await undoAfter(url, NAME);
      expect(await last()).toBe(NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect(await last()).toBe("081_message_files");
      expect(await picture()).toEqual(DOWN);
      expect(await counts()).toEqual(rows);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await picture()).toEqual(UP);
      expect(await counts()).toEqual(rows);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
