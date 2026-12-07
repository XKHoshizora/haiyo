import { afterAll, describe, expect, it } from "vitest";
import { runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 107 (external pairing claims; wiring 2026-12-08 §2 "Pairing", task P1) taken back and applied again on a database where a
 * connector had CLAIMED a code (review #30): its Down keeps 103's `claimed_key` and drops `claimed_os` and `claimed_products`, so the next
 * Up met a claimed row with neither and its `external_pairings_claim_whole` check failed — the deploy stopped. The Up now retires such
 * rows (a pairing code lives 10 minutes and its claim cannot be made whole again) before the check, and nothing else: the connections
 * made and the Agents on them stay. Through the real runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "107_external_pairing_claims";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const KEY = Buffer.alloc(32, 7).toString("base64");

describe("107: applied again after a Down that kept claimed codes (review #30)", () => {
  it("Up retires the claimed codes its Down left without their system and products, keeps the open ones, every connection and the Agents on them", async () => {
    const owner = await signUp(app, `m107${Math.floor(Math.random() * 1e6)}`);
    const agent = (await mustCreateAgent(app, owner)) as { id: string };
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
    const conn = (await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', $2) returning id", [owner.id, KEY])).rows[0]!.id;
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'owner_only')", [agent.id, conn]);
    const code = (c: string) => `M7${c}`.padEnd(8, "Q");
    // A claimed code (not confirmed), a confirmed one that made the connection, and an open one.
    await db.query(
      `insert into external_pairings (code, owner_id, expires_at, claimed_key, claimed_machine, claimed_at, claimed_os, claimed_products)
       values ($1, $2, now() + interval '5 minutes', $3, 'laptop', now(), 'windows', array['claude_code'])`,
      [code("CLAIM"), owner.id, KEY],
    );
    await db.query(
      `insert into external_pairings (code, owner_id, expires_at, claimed_key, claimed_machine, claimed_at, claimed_os, claimed_products, confirmed_at, connection_id)
       values ($1, $2, now() + interval '5 minutes', $3, 'laptop', now(), 'windows', array['claude_code'], now(), $4)`,
      [code("DONE"), owner.id, KEY, conn],
    );
    await db.query("insert into external_pairings (code, owner_id, expires_at) values ($1, $2, now() + interval '5 minutes')", [code("OPEN"), owner.id]);
    const codes = async () => (await db.query<{ code: string }>("select code from external_pairings where owner_id = $1 order by code", [owner.id])).rows.map((r) => r.code);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      // The Down kept every row, the claims with their key and machine only.
      expect(await codes()).toEqual([code("CLAIM"), code("DONE"), code("OPEN")].sort());
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      // The claimed codes are retired; the open one stays (still to be claimed), and the connection and its Agent are untouched.
      expect(await codes()).toEqual([code("OPEN")]);
      expect((await db.query("select revoked_at from external_connections where id = $1", [conn])).rows).toEqual([{ revoked_at: null }]);
      expect((await db.query("select connection_id from external_agents where agent_id = $1", [agent.id])).rows).toEqual([{ connection_id: conn }]);
      // And the check holds again for a claim made from now on.
      await expect(
        db.query("update external_pairings set claimed_key = $2, claimed_machine = 'x', claimed_at = now() where code = $1", [code("OPEN"), KEY]),
      ).rejects.toThrow(/external_pairings_claim_whole/);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
