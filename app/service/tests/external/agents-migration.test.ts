import { afterAll, describe, expect, it } from "vitest";
import { standingSql } from "../../src/agents/external/kind.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, undoAfter } from "../helpers/migrations.ts";

/**
 * External Agents, task S1: migration 103 (design 2026-12-01 revision 4, §2.1 Records) — `agents.producer`, the run's frozen producer,
 * the delivery and claim columns, the four tables — and THE standing expression (agents/external/kind.ts `standingSql`) on its rows.
 * The Down and the Up again run on a populated database, through the real runner; whatever happens, the last step puts every migration
 * back.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});
const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
let n = 0;
const person = (): Promise<Actor> => signUp(app, `exmg${++n}x${Math.floor(Math.random() * 1e6)}`);
/** An in-site Agent of `owner`'s, on a site model. */
async function agent(owner: Actor): Promise<{ id: string; conversationId: string }> {
  const a = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [a.id]);
  return a;
}
const external = (id: string) =>
  db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [id]);
async function connect(owner: Actor, agentId: string): Promise<string> {
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'codex', 'local', 'cli', 'subscription', 'unknown', 'owner_only')",
    [agentId, c.rows[0]!.id],
  );
  return c.rows[0]!.id;
}
/** A run of `a`'s (`done` unless `queued`: one active run per Agent and conversation), naming `producer` when given. */
const run = async (a: { id: string; conversationId: string }, owner: Actor, producer?: string, queued = false) =>
  (
    await db.query<{ id: string; producer: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, triggered_by, started_at, finished_at${producer ? ", producer" : ""})
       values ('reply', $1, $2, $3, '${queued ? "queued" : "done"}', 'own', $3, 'human', ${queued ? "null, null" : "now(), now()"}${producer ? ", $4" : ""}) returning id, producer`,
      producer ? [a.conversationId, a.id, owner.id, producer] : [a.conversationId, a.id, owner.id],
    )
  ).rows[0]!;
/** 103's mark on `agent_runs.offered_at` when its Up added the column (fix round 1, I7). */
const OFFERED_OWNER = "103_external_agents";
/** One statement on database `at`, on a connection of its own. */
async function on<T extends Record<string, unknown>>(at: string, sql: string): Promise<T[]> {
  const { default: pg } = await import("pg");
  const c = new pg.Client({ connectionString: at });
  await c.connect();
  try {
    return (await c.query<T>(sql)).rows;
  } finally {
    await c.end();
  }
}
const offeredOwner = (at: string) =>
  on<{ owner: string | null }>(
    at,
    "select col_description(a.attrelid, a.attnum) as owner from pg_attribute a where a.attrelid = 'agent_runs'::regclass and a.attname = 'offered_at' and not a.attisdropped",
  );
const standing = async (agentId: string) => (await db.query<{ s: unknown }>(`select ${standingSql("$1::uuid")} as s`, [agentId])).rows[0]!.s;

describe("103: the external Agents' records", () => {
  it("every Agent is `site` unless made external; a run's producer is its Agent's, frozen as it is made — whatever the writer names — and never changed", async () => {
    const owner = await person();
    const site = await agent(owner);
    const x = await agent(owner);
    expect((await db.query("select producer from agents where principal_id = $1", [site.id])).rows).toEqual([{ producer: "site" }]);
    await external(x.id);
    expect((await run(site, owner)).producer).toBe("site");
    // A writer cannot name it: the trigger reads the Agent's.
    expect((await run(x, owner, "site")).producer).toBe("external");
    expect((await run(site, owner, "external")).producer).toBe("site");
    const r = await run(x, owner);
    await expect(db.query("update agent_runs set producer = 'site' where id = $1", [r.id])).rejects.toThrow(/producer never changes/);
    // The other columns start null or 0.
    expect(
      (await db.query("select offered_at, offer_id, attempt, offers, generation, socket_seq, accepted_at, lease_until, deadline_at, outcome_at_deadline, claimed_by, claimed_at, fetched from agent_runs where id = $1", [r.id])).rows,
    ).toEqual([
      { offered_at: null, offer_id: null, attempt: 0, offers: 0, generation: null, socket_seq: null, accepted_at: null, lease_until: null, deadline_at: null, outcome_at_deadline: null, claimed_by: null, claimed_at: null, fetched: null },
    ]);
  });

  it("an external Agent has no model; the checks hold (producer, a deadline with its outcome, a claim with its time, hosted ⇔ vendor ⇔ mcp/pap, the unconfined choice)", async () => {
    const owner = await person();
    const x = await agent(owner);
    await expect(db.query("update agents set producer = 'external' where principal_id = $1", [x.id])).rejects.toThrow(/agents_external_no_model/);
    await external(x.id);
    await expect(db.query("update agents set producer = 'robot' where principal_id = $1", [x.id])).rejects.toThrow(/agents_producer_check/);
    await expect(db.query("update agents set model_source = 'site', site_model_id = 'fast' where principal_id = $1", [x.id])).rejects.toThrow(/agents_external_no_model/);
    const r = await run(x, owner);
    await expect(db.query("update agent_runs set deadline_at = now() where id = $1", [r.id])).rejects.toThrow(/agent_runs_deadline_outcome/);
    await expect(db.query("update agent_runs set claimed_by = 'w' where id = $1", [r.id])).rejects.toThrow(/agent_runs_claimed/);
    await expect(db.query("update agent_runs set attempt = -1 where id = $1", [r.id])).rejects.toThrow(/agent_runs_attempts_counted/);
    const c = (await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'm', 'k') returning id", [owner.id])).rows[0]!.id;
    const row = (family: string, route: string, billing: string, form = "full", choice: string | null = null) =>
      db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, form, context_choice) values ($1, $2, 'grok', $3, $4, $5, $6, $7)", [x.id, c, family, route, billing, form, choice]);
    await expect(row("hosted", "mcp", "key")).rejects.toThrow(/external_agents_hosted_vendor/);
    await expect(row("local", "mcp", "key")).rejects.toThrow(/external_agents_hosted_route/);
    await expect(row("local", "cli", "key", "unconfined")).rejects.toThrow(/external_agents_choice/);
    await expect(db.query("insert into external_connections (owner_id, kind, machine) values ($1, 'connector', 'm')", [owner.id])).rejects.toThrow(/external_connections_local/);
    await expect(db.query("insert into external_pairings (code, owner_id, expires_at) values ('ABCD2345', $1, now() + interval '11 minutes')", [owner.id])).rejects.toThrow(/external_pairings_ten_minutes/);
  });

  it("THE standing expression: the Agent's family, billing declared and seen, form, and bound while its connection is not revoked; null for an in-site Agent and for an external one with no record", async () => {
    const owner = await person();
    const site = await agent(owner);
    const x = await agent(owner);
    await external(x.id);
    expect(await standing(site.id)).toBeNull();
    expect(await standing(x.id)).toBeNull();
    const c = await connect(owner, x.id);
    expect(await standing(x.id)).toEqual({ hosted: false, billing: "subscription", billingSeen: "unknown", form: "owner_only", bound: true });
    await db.query("update external_connections set revoked_at = now() where id = $1", [c]);
    expect(await standing(x.id)).toMatchObject({ bound: false });
  });

  it("§2.1's run and hosted tokens and the wakes (fix round 1, I7): a run token is of one run, a hosted one of a family; hashes are unique; a wake is one row a run", async () => {
    const owner = await person();
    const x = await agent(owner);
    await external(x.id);
    const c = await connect(owner, x.id);
    const r = await run(x, owner, undefined, true);
    const token = (kind: string, runId: string | null, family: string | null, hash: string) =>
      db.query(
        "insert into external_tokens (kind, owner_id, agent_id, connection_id, run_id, family, token_hash, generation, expires_at) values ($1, $2, $3, $4, $5, $6, $7, 1, now() + interval '1 hour') returning id",
        [kind, owner.id, x.id, c, runId, family, hash],
      );
    await token("run", r.id, null, `h-run-${r.id}`);
    await expect(token("run", null, null, `h-norun-${r.id}`)).rejects.toThrow(/external_tokens_run/);
    await expect(token("access", r.id, "00000000-0000-0000-0000-000000000001", `h-acc-run-${r.id}`)).rejects.toThrow(/external_tokens_run/);
    await expect(token("refresh", null, null, `h-nofamily-${r.id}`)).rejects.toThrow(/external_tokens_family/);
    const fam = "00000000-0000-0000-0000-0000000000f1";
    const first = (await token("refresh", null, fam, `h-ref-${r.id}`)).rows[0]!.id as string;
    await db.query("insert into external_tokens (kind, owner_id, agent_id, connection_id, family, token_hash, generation, expires_at, rotated_from) values ('refresh', $1, $2, $3, $4, $5, 1, now() + interval '1 day', $6)", [
      owner.id,
      x.id,
      c,
      fam,
      `h-ref2-${r.id}`,
      first,
    ]);
    await expect(token("run", r.id, null, `h-run-${r.id}`)).rejects.toThrow(/external_tokens_token_hash_key/);
    // A wake is deduplicated before any spend (§5.1): the second insert for the run inserts nothing.
    expect((await db.query("insert into external_wakes (run_id) values ($1) on conflict do nothing", [r.id])).rowCount).toBe(1);
    expect((await db.query("insert into external_wakes (run_id) values ($1) on conflict do nothing", [r.id])).rowCount).toBe(0);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [r.id]);
  });

  it("Down on a populated database drops what 103 made and nothing else (an external Agent becomes an ordinary Agent with no model; its runs remain); Up puts the schema back", async () => {
    expect(DOWN_REMOVES["103_external_agents"]).toMatch(/external_agents/);
    expect(await last()).toBe(lastMigration());
    const owner = await person();
    const x = await agent(owner);
    await external(x.id);
    await connect(owner, x.id);
    const r = await run(x, owner, undefined, true);
    const exists = async (t: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${t}`])).rows[0]!.t !== null;
    const column = async (t: string, c: string) => ((await db.query("select 1 from information_schema.columns where table_name = $1 and column_name = $2", [t, c])).rowCount ?? 0) > 0;
    // `offered_at` is 103's only where 103's Up added it (the fact on the column, as 102's `billing`): then its Down drops it.
    const offeredOwned = (await offeredOwner(url)).length === 1 && (await offeredOwner(url))[0]!.owner === OFFERED_OWNER;
    try {
      // The hub's (104), disclosures' (105) runs' processor (106), pairing claims (107) and failed checks (108) come after 103: taken back first.
      await undoAfter(url, "112_picture_redraw");
      await undoMigration(url, "112_picture_redraw", sure);
      await undoMigration(url, "111_external_key_billing", sure);
      await undoMigration(url, "110_external_claude_full", sure);
      await undoMigration(url, "109_look_descriptions_rewritten", sure);
      await undoMigration(url, "108_external_check_failed", sure);
      await undoMigration(url, "107_external_pairing_claims", sure);
      await undoMigration(url, "106_external_run_processor", sure);
      await undoMigration(url, "105_external_disclosures", sure);
      await undoMigration(url, "104_external_hub", sure);
      await undoMigration(url, "103_external_agents", sure);
      expect(await last()).toBe("102_external_billing");
      expect([
        await exists("external_connections"),
        await exists("external_pairings"),
        await exists("external_agents"),
        await exists("external_sessions"),
        await exists("external_tokens"),
        await exists("external_wakes"),
      ]).toEqual([false, false, false, false, false, false]);
      expect([await column("agents", "producer"), await column("agent_runs", "producer"), await column("agent_runs", "offered_at"), await column("agent_runs", "fetched")]).toEqual([false, false, !offeredOwned, false]);
      // 102's column stays.
      expect(await column("agent_runs", "billing")).toBe(true);
      expect((await db.query("select model_source from agents where principal_id = $1", [x.id])).rows).toEqual([{ model_source: null }]);
      expect((await db.query("select status from agent_runs where id = $1", [r.id])).rows).toEqual([{ status: "queued" }]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      // Every Agent and run there was is `site` again: no route makes one external.
      expect((await db.query("select producer from agents where principal_id = $1", [x.id])).rows).toEqual([{ producer: "site" }]);
      expect((await db.query("select producer from agent_runs where id = $1", [r.id])).rows).toEqual([{ producer: "site" }]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});

describe("103 from zero: offered_at is 103's only when 103 added it (fix round 1, I7)", () => {
  it("a fresh database runs every migration; 103's Down drops offered_at when its Up added it, and keeps one that was there before (a test of S3's or S4's added it)", async () => {
    const { default: pg } = await import("pg");
    const name = `${new URL(url).pathname.slice(1)}_s1fresh`;
    const admin = new URL(url);
    admin.pathname = "/postgres";
    const fresh = new URL(url);
    fresh.pathname = `/${name}`;
    const onAdmin = async (sql: string) => {
      const c = new pg.Client({ connectionString: admin.toString() });
      await c.connect();
      try {
        await c.query(sql);
      } finally {
        await c.end();
      }
    };
    await onAdmin(`drop database if exists "${name}"`);
    await onAdmin(`create database "${name}"`);
    const at = fresh.toString();
    try {
      await runMigrations(at, { quiet: true });
      expect(await offeredOwner(at)).toEqual([{ owner: OFFERED_OWNER }]);
      await undoAfter(at, "112_picture_redraw");
      await undoMigration(at, "112_picture_redraw", sure);
      await undoMigration(at, "111_external_key_billing", sure);
      await undoMigration(at, "110_external_claude_full", sure);
      await undoMigration(at, "109_look_descriptions_rewritten", sure);
      await undoMigration(at, "108_external_check_failed", sure);
      await undoMigration(at, "107_external_pairing_claims", sure);
      await undoMigration(at, "106_external_run_processor", sure);
      await undoMigration(at, "105_external_disclosures", sure);
      await undoMigration(at, "104_external_hub", sure);
      await undoMigration(at, "103_external_agents", sure);
      expect(await offeredOwner(at)).toEqual([]);
      // An `offered_at` made before 103 (S3's and S4's tests add it `if not exists`): 103 keeps it, records nothing, and its Down leaves it.
      await on(at, "alter table agent_runs add column offered_at timestamptz");
      await runMigrations(at, { quiet: true });
      expect(await offeredOwner(at)).toEqual([{ owner: null }]);
      await undoAfter(at, "112_picture_redraw");
      await undoMigration(at, "112_picture_redraw", sure);
      await undoMigration(at, "111_external_key_billing", sure);
      await undoMigration(at, "110_external_claude_full", sure);
      await undoMigration(at, "109_look_descriptions_rewritten", sure);
      await undoMigration(at, "108_external_check_failed", sure);
      await undoMigration(at, "107_external_pairing_claims", sure);
      await undoMigration(at, "106_external_run_processor", sure);
      await undoMigration(at, "105_external_disclosures", sure);
      await undoMigration(at, "104_external_hub", sure);
      await undoMigration(at, "103_external_agents", sure);
      expect(await offeredOwner(at)).toEqual([{ owner: null }]);
      await on(at, "alter table agent_runs drop column offered_at");
      await runMigrations(at, { quiet: true });
      expect(await offeredOwner(at)).toEqual([{ owner: OFFERED_OWNER }]);
    } finally {
      await onAdmin(`drop database if exists "${name}"`);
    }
  }, 300_000);
});
