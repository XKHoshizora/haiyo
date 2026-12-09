import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 121 (the picture engine sees the pictures, docs/design/2026-12-09-pictures-see-pictures.md, Storage): ONE table,
 * `image_generation_inputs (generation_id, position, attachment_id)` — the pictures a drawing was made from, in order. Its Down drops
 * it. Through the real runner on this database; whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "121_image_generation_inputs";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const there = async () => (await db.query("select 1 from information_schema.tables where table_schema = 'public' and table_name = 'image_generation_inputs'")).rowCount === 1;
const rows = async (generation: string) =>
  (await db.query<{ position: number; attachment_id: string | null }>("select position, attachment_id from image_generation_inputs where generation_id = $1 order by position", [generation])).rows;

let k = 0;
/** A fresh owner with an Agent, a closed record of a drawing, and a maker of picture rows in the Agent's own conversation. */
async function place(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner);
  const generation = (
    await db.query<{ id: string }>(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, state, model, price_version, reserved_micro, closed_at)
       values ($1, $2, $3, $4, 1, $1, 'failed', 'm', '1', 6000000, now()) returning id`,
      [owner.id, agent.id, agent.conversationId, ++k],
    )
  ).rows[0]!.id;
  const picture = async (): Promise<string> =>
    (
      await db.query<{ id: string }>("insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline) values ($1, $2, $3, 'p.png', 10, 'image/png', true) returning id", [
        agent.conversationId,
        owner.id,
        `att-m121-${++k}`,
      ])
    ).rows[0]!.id;
  return { generation, picture };
}
const input = (generation: string, position: number, attachment: string) => db.query("insert into image_generation_inputs (generation_id, position, attachment_id) values ($1, $2, $3)", [generation, position, attachment]);

describe("121: the pictures a drawing was made from", () => {
  it("is applied (the last migration or under later ones): the pictures of a drawing in order, one per position; a deleted picture leaves its place empty; a deleted record takes its rows; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const { generation, picture } = await place("m121_a");
    const [a, b] = [await picture(), await picture()];
    await input(generation, 1, a);
    await input(generation, 2, b);
    // The same picture may be listed twice; a position only once, and from 1.
    await input(generation, 3, a);
    await expect(input(generation, 2, a)).rejects.toThrow(/image_generation_inputs_pkey/);
    await expect(input(generation, 0, a)).rejects.toThrow(/position/);
    expect(await rows(generation)).toEqual([{ position: 1, attachment_id: a }, { position: 2, attachment_id: b }, { position: 3, attachment_id: a }]);
    await db.query("delete from attachments where id = $1", [b]);
    expect(await rows(generation)).toEqual([{ position: 1, attachment_id: a }, { position: 2, attachment_id: null }, { position: 3, attachment_id: a }]);
    await db.query("delete from image_generations where id = $1", [generation]);
    expect(await rows(generation)).toEqual([]);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/image_generation_inputs/);
  });

  it("Down drops the table and nothing else; Up brings it back empty", async () => {
    const { generation, picture } = await place("m121_b");
    await input(generation, 1, await picture());
    const before = (await db.query<{ n: number }>("select count(*)::int as n from image_generations")).rows[0]!.n;
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await there()).toBe(false);
      expect((await db.query<{ n: number }>("select count(*)::int as n from image_generations")).rows[0]!.n).toBe(before);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await rows(generation)).toEqual([]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
