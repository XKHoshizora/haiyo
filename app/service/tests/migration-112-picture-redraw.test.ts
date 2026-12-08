import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 112 (the owner's 重新生成 on a failed picture card, docs/design/2026-12-08-picture-retry.md): `image_generations.n` may be
 * a later attempt (1 and up, never 0), and `agent_runs.redraw_seq` names the owner message a redraw run draws for again. Its Down
 * REFUSES while any record is a later attempt (what was reserved and charged for it); otherwise it drops the column and holds the
 * attempt at 1 again. Through the real runner on this database; whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "112_picture_redraw";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;

/** A closed record of attempt `n` for a fresh owner's Agent's message 1; its id. */
async function attempt(name: string, n: number, state = "unknown"): Promise<string> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner);
  const { rows } = await db.query<{ id: string }>(
    `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, state, model, price_version, reserved_micro, closed_at)
     values ($1, $2, $3, 1, $4, $1, $5, 'm', '1', 6000000, now()) returning id`,
    [owner.id, agent.id, agent.conversationId, n, state],
  );
  return rows[0]!.id;
}

describe("112: a picture asked for again", () => {
  it("is applied (the last migration or under later ones): an attempt is 1 or more, a run may name the message it redraws; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const id = await attempt("m112_shape", 2);
    await expect(db.query("update image_generations set n = 0 where id = $1", [id])).rejects.toThrow(/check|violates/);
    // The same attempt of the same message twice: the key.
    await expect(
      db.query("insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, state, model, price_version, reserved_micro, closed_at) select owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, 'unknown', model, price_version, 1, now() from image_generations where id = $1", [id]),
    ).rejects.toThrow(/image_generations_key/);
    expect(await column("agent_runs", "redraw_seq")).toBe(true);
    await expect(db.query("update agent_runs set redraw_seq = 0 where false")).resolves.toBeDefined();
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/redraw_seq/);
  });

  it("Down refuses while a later attempt is recorded, saying how many and changing nothing; with none, it drops redraw_seq and holds the attempt at 1; Up puts it back", async () => {
    await db.query("delete from image_generations");
    await attempt("m112_first", 1);
    await attempt("m112_later", 2);
    try {
      await undoAfter(url, NAME);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/112 down refused: 1 picture record/);
      expect(await last()).toBe(NAME);
      expect(await column("agent_runs", "redraw_seq")).toBe(true);
      await db.query("delete from image_generations where n > 1");
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("agent_runs", "redraw_seq")).toBe(false);
      await expect(attempt("m112_held", 2)).rejects.toThrow(/check|violates/);
      expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(1);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await column("agent_runs", "redraw_seq")).toBe(true);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
