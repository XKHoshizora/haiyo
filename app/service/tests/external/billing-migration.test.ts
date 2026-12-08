import { afterAll, describe, expect, it } from "vitest";
import { runMigrations, undoMigration } from "../../src/migrate.ts";
import { settle } from "../../src/metering/settle.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, undoAfter } from "../helpers/migrations.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S6 (fix round 1, review finding 7): migration 102's Down on a POPULATED database. An external Agent's admitted
 * and settled answer of another owner's errand is left as never admitted — `source`, `billing` and `admitted_at` cleared — so it counts
 * toward nothing any more (not an asker's turn), and its usage row, which charged nothing, loses its source; the Up puts the schema back.
 * Through the real runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
let n = 0;
const person = () => signUp(app, `exbm${++n}x${Math.floor(Math.random() * 1e6)}`);

describe("102 on a populated database", () => {
  it("Down leaves an external errand answer as never admitted (no asker turn), its usage row without a source; Up puts the schema back", async () => {
    expect(await last()).toBe(lastMigration());
    const a = await person();
    const b = await person();
    const { errand, s } = await seedErrand(app, { a, b, state: "open" });
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, started_at,
                               errand_id, errand_step, source, billing)
       values ('reply', 'running', $1, $2, $3, $4, 'others', 'agent', now(), now(), $5, 'answer', 'external', 'key') returning id`,
      [s, errand.targetId, errand.targetOwnerId, errand.ownerId, errand.id],
    );
    const id = rows[0]!.id;
    await db.tx((t) => settle(t, app.deps.config, id, null, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: app.log }));
    const turns = async () =>
      (await db.query<{ n: number }>("select count(*)::int as n from agent_runs where errand_id = $1 and errand_step = 'answer' and admitted_at is not null", [errand.id])).rows[0]!.n;
    expect(await turns()).toBe(1);
    try {
      // The external Agents' records, hub, disclosures and runs' processor (103, 104, 105, 106) come after 102: taken back first.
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
      await undoMigration(url, "102_external_billing", sure);
      expect(await last()).toBe("101_external_waiting");
      expect((await db.query("select source, model, admitted_at from agent_runs where id = $1", [id])).rows).toEqual([{ source: null, model: null, admitted_at: null }]);
      expect((await db.query("select source, model, cost_micro::text as cost from usage_records where run_id = $1", [id])).rows).toEqual([{ source: null, model: null, cost: "0" }]);
      // Not an asker's turn any more (the per-asker numbers count admitted answers by `admitted_at`).
      expect(await turns()).toBe(0);
      // The old checks hold again: an external row is refused.
      await expect(db.query("update agent_runs set source = 'external' where id = $1", [id])).rejects.toThrow();
      await expect(db.query("update usage_records set source = 'external' where run_id = $1", [id])).rejects.toThrow();
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      // And the new ones again.
      await expect(db.query("update usage_records set source = 'site' where run_id = $1", [id])).rejects.toThrow();
      await db.query("update agent_runs set source = 'external', billing = 'key', admitted_at = now() where id = $1", [id]);
      await db.query("update usage_records set source = 'external' where run_id = $1", [id]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});

/**
 * S1 carried K5 (S6 re-review #7): 102's Down removes only what 102 created. `agent_runs.billing` is 102's only when 102's Up added it —
 * the fact recorded on the column (`comment on column`, `BILLING_OWNER`) — and then its Down drops it; a `billing` some earlier migration
 * made stays. Proved on a database built FROM ZERO (a fresh database of this test's own, every migration from the first), dropped at the
 * end.
 */
const BILLING_OWNER = "102_external_billing";
async function freshDatabase(name: string): Promise<{ url: string; drop: () => Promise<void> }> {
  const { default: pg } = await import("pg");
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const fresh = new URL(url);
  fresh.pathname = `/${name}`;
  const c = new pg.Client({ connectionString: admin.toString() });
  await c.connect();
  try {
    await c.query(`drop database if exists "${name}"`);
    await c.query(`create database "${name}"`);
  } finally {
    await c.end();
  }
  return {
    url: fresh.toString(),
    drop: async () => {
      const d = new pg.Client({ connectionString: admin.toString() });
      await d.connect();
      try {
        await d.query(`drop database if exists "${name}"`);
      } finally {
        await d.end();
      }
    },
  };
}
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
/** Undoes the last migrations of `at` until `name` is the last applied. */
async function undoTo(at: string, name: string): Promise<void> {
  for (;;) {
    const last = (await on<{ name: string }>(at, "select name from pgmigrations order by run_on desc, id desc limit 1"))[0]!.name;
    if (last === name) return;
    await undoMigration(at, last, sure);
  }
}
const billingColumn = (at: string) =>
  on<{ owner: string | null }>(
    at,
    "select col_description(a.attrelid, a.attnum) as owner from pg_attribute a where a.attrelid = 'agent_runs'::regclass and a.attname = 'billing' and not a.attisdropped",
  );

describe("102 from zero (K5)", () => {
  it("a fresh database runs every migration; 102's Down drops billing only when 102's Up added it, and keeps one that was there before", async () => {
    const name = `${new URL(url).pathname.slice(1)}_k5fresh`;
    const fresh = await freshDatabase(name);
    try {
      await runMigrations(fresh.url, { quiet: true });
      // Added by 102, and recorded as 102's.
      expect(await billingColumn(fresh.url)).toEqual([{ owner: BILLING_OWNER }]);
      await undoTo(fresh.url, BILLING_OWNER);
      await undoMigration(fresh.url, BILLING_OWNER, sure);
      expect(await billingColumn(fresh.url)).toEqual([]);
      // A `billing` an earlier migration made (as the design's 081 would): 102 keeps it, records nothing on it, and its Down leaves it.
      await on(fresh.url, "alter table agent_runs add column billing text");
      await runMigrations(fresh.url, { quiet: true });
      expect(await billingColumn(fresh.url)).toEqual([{ owner: null }]);
      await undoTo(fresh.url, BILLING_OWNER);
      await undoMigration(fresh.url, BILLING_OWNER, sure);
      expect(await billingColumn(fresh.url)).toEqual([{ owner: null }]);
      // And the chain runs to its end again.
      await on(fresh.url, "alter table agent_runs drop column billing");
      await runMigrations(fresh.url, { quiet: true });
      expect(await billingColumn(fresh.url)).toEqual([{ owner: BILLING_OWNER }]);
    } finally {
      await fresh.drop();
    }
  }, 300_000);
});
