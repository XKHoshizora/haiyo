import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 125 (docs/design/2026-12-10-connector-several-products.md §2, Order step 1): `external_connections.product`, the product a
 * connection is bound to at pairing — every connection there was, and any row a writer makes without naming one, is Claude Code's; one of
 * §9's products only; never changed. Its Down refuses while a live connection is bound to another product (the code before 125 would read
 * it as Claude Code's), and otherwise drops the column. Through the real runner on this database, populated; whatever happens, the last
 * step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "125_external_connection_product";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (t: string, c: string) => ((await db.query("select 1 from information_schema.columns where table_name = $1 and column_name = $2", [t, c])).rowCount ?? 0) > 0;
const productOf = async (id: string) => (await db.query<{ product: string }>("select product from external_connections where id = $1", [id])).rows[0]!.product;

describe("125: the product a connection is bound to", () => {
  it("Up: a connection made naming none is Claude Code's; only §9's products; never changed; the Down refuses while a live connection is of another product, else drops it; Up again", async () => {
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    expect(await last()).toBe(lastMigration());
    const owner = await signUp(app, `m125x${Math.floor(Math.random() * 1e9)}`);
    const made = async (product?: string) =>
      (
        await db.query<{ id: string }>(
          product === undefined
            ? "insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id"
            : "insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'laptop', 'pk', $2) returning id",
          product === undefined ? [owner.id] : [owner.id, product],
        )
      ).rows[0]!.id;
    const before = await made();
    expect(await productOf(before)).toBe("claude_code");
    await expect(made("word")).rejects.toThrow(/external_connections_product_check/);
    const codex = await made("codex");
    expect(await productOf(codex)).toBe("codex");
    await expect(db.query("update external_connections set product = 'codex' where id = $1", [before])).rejects.toThrow(/product never changes/);
    // Writing the same product again is no change.
    await db.query("update external_connections set product = 'claude_code', label = 'x' where id = $1", [before]);
    try {
      await undoAfter(url, NAME);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/125 down/);
      expect(await last()).toBe(NAME);
      expect(await productOf(codex)).toBe("codex");
      // Disconnected (revoked), it no longer holds the Down back.
      await db.query("update external_connections set revoked_at = now() where id = $1", [codex]);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("external_connections", "product")).toBe(false);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      // Up again: every connection there is reads as Claude Code's.
      expect([await productOf(before), await productOf(codex)]).toEqual(["claude_code", "claude_code"]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
