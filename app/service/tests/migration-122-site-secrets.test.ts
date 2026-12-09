import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 122 (the site's keys for outside services, docs/design/2026-12-09-admin-external-services.md): ONE table,
 * `site_secrets (name, sealed, last4, updated_at, audit_id)` — a key the owner put in the back office. Its Down drops it. Through the
 * real runner on this database; whatever happens the last step puts every migration back. The running app meanwhile reads no key from
 * a table that is gone and answers as before (src/site-keys.ts).
 *
 * What `name` holds is the application's (the design's revision 3: the SLOT of the use the key is for — `chat_models:<variable>`, `judge:<host>`,
 * `image` — where revision 1 kept a variable's name). No migration followed: the column and its check of 1 to 64 characters fit a
 * slot as they are, and nothing was stored anywhere yet. The names put here (`M122_KEY_A`, 64 `K`s) are any text of the column's
 * shape — the table knows nothing of slots —, and the app, whose configuration has no such slot, reads `none` for them.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "122_site_secrets";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const there = async () => (await db.query("select 1 from information_schema.tables where table_schema = 'public' and table_name = 'site_secrets'")).rowCount === 1;
const put = (name: string, last4: string | null = null, audit: number | null = 1) =>
  db.query("insert into site_secrets (name, sealed, last4, audit_id) values ($1, $2, $3, $4)", [name, Buffer.from([1, 2, 3]), last4, audit]);
const rows = async () => (await db.query<{ name: string; last4: string | null; fresh: boolean }>("select name, last4, updated_at > now() - interval '1 minute' as fresh from site_secrets order by name")).rows;

describe("122: the site's keys for outside services", () => {
  it("is applied (the last migration or under later ones): one row per name of 1 to 64 characters, sealed bytes, four characters or none, the time, the audit row; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    await put("M122_KEY_A", "wxyz");
    await put("M122_KEY_B");
    await put("K".repeat(64));
    expect(await rows()).toEqual([
      { name: "K".repeat(64), last4: null, fresh: true },
      { name: "M122_KEY_A", last4: "wxyz", fresh: true },
      { name: "M122_KEY_B", last4: null, fresh: true },
    ]);
    // One row per name; a name of 1 to 64 characters; four characters or none; never without its sealed value or its audit row.
    await expect(put("M122_KEY_A")).rejects.toThrow(/site_secrets_pkey/);
    await expect(put("")).rejects.toThrow(/name/);
    await expect(put("K".repeat(65))).rejects.toThrow(/name/);
    await expect(put("M122_KEY_C", "xyz")).rejects.toThrow(/last4/);
    await expect(put("M122_KEY_C", "vwxyz")).rejects.toThrow(/last4/);
    await expect(put("M122_KEY_C", null, null)).rejects.toThrow(/audit_id/);
    await expect(db.query("insert into site_secrets (name, audit_id) values ('M122_KEY_C', 1)")).rejects.toThrow(/sealed/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/site_secrets/);
  });

  it("Down drops the table and nothing else, and the running app goes on (no key is read from a table that is gone); Up brings it back empty", async () => {
    await put("M122_KEY_A", "wxyz");
    const tables = async () => (await db.query<{ n: number }>("select count(*)::int as n from information_schema.tables where table_schema = 'public'")).rows[0]!.n;
    try {
      await undoAfter(url, NAME);
      // (Counted once what was applied after 122 is taken back: its own tables are not 122's Down's.)
      const before = await tables();
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await there()).toBe(false);
      expect(await tables()).toBe(before - 1);
      // The app on the older schema: the table read again is "no stored key", never an error; a core path answers.
      await app.deps.siteKeys.reload();
      expect(app.deps.siteKeys.siteKeyState("M122_KEY_A").source).toBe("none");
      expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await rows()).toEqual([]);
    } finally {
      await runMigrations(url, { quiet: true });
      await app.deps.siteKeys.reload();
    }
  });
});
