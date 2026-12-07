import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 094 (pictures in chat, the original kept for download: design 2026-12-07 "Original, kept for download"): three nullable
 * columns on `attachments` — `original_key`, `original_size`, `original_mime`, all three or none. Its Down holds every original's key in
 * `pending_blobs` (the sweep then deletes the files) and drops the columns. Through the real runner on this database; the chain around it
 * is read from the folder; whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "094_image_originals";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const columns = async () =>
  (await db.query<{ c: string }>("select column_name as c from information_schema.columns where table_name = 'attachments' and column_name like 'original%' order by 1")).rows.map((r) => r.c);

/** An unsent attachment row of a fresh Agent, with or without an original; its id. */
async function row(name: string, original: string | null): Promise<string> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner);
  const { rows } = await db.query<{ id: string }>(
    `insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime, inline, original_key, original_size, original_mime)
     values ($1, $2, $3, '图片.webp', 10, 'image/webp', true, $4, $5, $6) returning id`,
    [agent.conversationId, agent.id, `att-m94-${name}`, original, original === null ? null : 30, original === null ? null : "image/png"],
  );
  return rows[0]!.id;
}

describe("094: a picture's original", () => {
  it("is applied (the last migration or under later ones); the three columns are all there or none; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await columns()).toEqual(["original_key", "original_mime", "original_size"]);
    const id = await row("m94_shape", "att-m94-orig-shape");
    const bad = (sql: string) => expect(db.query(sql, [id])).rejects.toThrow(/check|violates/);
    await bad("update attachments set original_key = null where id = $1");
    await bad("update attachments set original_size = null where id = $1");
    await bad("update attachments set original_mime = null where id = $1");
    await bad("update attachments set original_size = -1 where id = $1");
    await db.query("update attachments set original_key = null, original_size = null, original_mime = null where id = $1", [id]);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/pending_blobs/);
    expect(removes).toMatch(/original_key/);
    expect(removes).toMatch(/must be undone before 093/);
  });

  it("Down holds every original's key in pending_blobs and drops the three columns, nothing else; this code on that schema answers as ever; Up gives the columns back empty", async () => {
    const owner = await signUp(app, "m94_down");
    const agent = await mustCreateAgent(app, owner);
    await row("m94_with", "att-m94-orig-with");
    await row("m94_without", null);
    try {
      await undoAfter(url, NAME);
      const before = (await db.query<{ n: number }>("select count(*)::int as n from attachments")).rows[0]!.n;
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await columns()).toEqual([]);
      // The original's key is held for the sweep; the picture's own key is not (its row still names it).
      expect((await db.query<{ key: string }>("select key from pending_blobs where key like 'att-m94-%' order by key")).rows.map((r) => r.key)).toEqual(["att-m94-orig-with"]);
      expect((await db.query<{ n: number }>("select count(*)::int as n from attachments")).rows[0]!.n).toBe(before);
      expect((await db.query("select to_regclass('public.attachments_original_key_idx')::text as t")).rows[0].t).toBeNull();
      // This code on the older schema, the switch off: a conversation's messages read as ever.
      expect((await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).status).toBe(200);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await columns()).toEqual(["original_key", "original_mime", "original_size"]);
      expect((await db.query<{ n: number }>("select count(*)::int as n from attachments where original_key is not null")).rows[0]!.n).toBe(0);
    } finally {
      await db.query("delete from pending_blobs where key like 'att-m94-%'").catch(() => {});
      await runMigrations(url, { quiet: true });
    }
  });
});
