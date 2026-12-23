import { afterAll, describe, expect, it } from "vitest";
import { openCount } from "../src/images/records.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 093 (pictures in chat, design 2026-12-07 §12): `image_generations` (one record per picture, keyed by the owner's message)
 * and `image_days` (the site's money fuse for pictures). Its Down REFUSES while any record is open and otherwise drops both tables.
 * Through the real runner on this database; the chain around it is read from the folder (whatever lands before or after it), and
 * whatever happens the last step puts every migration back. The app here has the pictures' switch OFF: this code on the schema
 * before 093 must answer as ever.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "093_image_generations";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const exists = async (table: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${table}`])).rows[0]!.t !== null;

/** A record written straight, in `state`, for a fresh owner and Agent; its id. */
async function record(name: string, state: string): Promise<string> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner);
  const closed = !["reserved", "dispatched", "stored"].includes(state);
  const { rows } = await db.query<{ id: string }>(
    `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro, free_micro, closed_at)
     values ($1, $2, $3, 1, $1, $4, 'm', '1', 6000000, $5, ${closed ? "now()" : "null"}) returning id`,
    [owner.id, agent.id, agent.conversationId, state, state === "captured" ? 6_000_000 : 0],
  );
  return rows[0]!.id;
}

describe("093: pictures in chat", () => {
  it("is applied (the last migration or under later ones); its tables hold only consistent rows; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect([await exists("image_generations"), await exists("image_days")]).toEqual([true, true]);
    const id = await record("m93_shape", "reserved");
    expect((await db.query("select n, free_micro::text as free, balance_micro::text as balance, subject, refusal_class, attachment_id, run_id, closed_at from image_generations where id = $1", [id])).rows).toEqual([
      { n: 1, free: "0", balance: "0", subject: "", refusal_class: null, attachment_id: null, run_id: null, closed_at: null },
    ]);
    const bad = (sql: string, params: unknown[] = [id]) => expect(db.query(sql, params)).rejects.toThrow(/check|violates/);
    await bad("update image_generations set state = 'drawn' where id = $1");
    // (An attempt is 1 or more: 112 lets a later attempt be 2, 3… — the owner's 重新生成; never 0.)
    await bad("update image_generations set n = 0 where id = $1");
    await bad("update image_generations set trigger_seq = 0 where id = $1");
    // The subject's 30 characters are the service's to hold and no longer the column's (176: a locked text is longer than its words): the
    // one writer, `reserve` (images/records.ts), cuts it (tests/image-ledger.test.ts). Null is still refused.
    for (const subject of ["长".repeat(31), "长"]) await db.query("update image_generations set subject = $2 where id = $1", [id, subject]);
    await bad("update image_generations set subject = null where id = $1");
    await bad("update image_generations set reserved_micro = -1 where id = $1");
    // The same message twice.
    await expect(db.query("insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, requester_id, state, model, price_version, reserved_micro) select owner_id, agent_id, conversation_id, trigger_seq, requester_id, 'reserved', model, price_version, 1 from image_generations where id = $1", [id])).rejects.toThrow(/image_generations_key/);
    // The fuse: one row a day, never below zero.
    await db.query("insert into image_days (day, dispatched, spent_micro_usd) values (current_date, 1, 6000)");
    await expect(db.query("insert into image_days (day) values (current_date)")).rejects.toThrow(/duplicate key/);
    await bad("update image_days set spent_micro_usd = -1", []);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/image_generations/);
    expect(removes).toMatch(/image_days/);
    expect(removes).toMatch(/reconciliation/);
  });

  it("Down refuses while a record is open — reserved, dispatched or stored — saying how many and changing nothing", async () => {
    await undoAfter(url, NAME);
    try {
      for (const state of ["reserved", "dispatched", "stored"]) {
        await db.query("delete from image_generations");
        await record(`m93_open_${state}`, state);
        await record(`m93_done_${state}`, "captured");
        await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/093 down refused: 1 picture record/);
        expect(await last()).toBe(NAME);
        expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(2);
      }
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });

  it("with every record closed, Down drops both tables and nothing else; this code on that schema reads no open record and answers as ever; Up gives the tables back empty", async () => {
    const owner = await signUp(app, "m93_down");
    const agent = await mustCreateAgent(app, owner);
    for (const state of ["captured", "refused", "failed", "unknown", "discarded", "void"]) await record(`m93_closed_${state}`, state);
    // A picture's charge, as a capture writes it (the allowance and the ledger): Down keeps it.
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, current_date, 6000000)", [owner.id]);
    const tables = async () => (await db.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' order by 1")).rows.map((r) => r.t);
    try {
      await undoAfter(url, NAME);
      const before = await tables();
      expect(before).toEqual(expect.arrayContaining(["image_generations", "image_days"]));
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect([await exists("image_generations"), await exists("image_days")]).toEqual([false, false]);
      // Both tables, and nothing else.
      expect(await tables()).toEqual(before.filter((t) => t !== "image_generations" && t !== "image_days"));
      expect((await db.query("select used_micro::text as used from free_usage where owner_id = $1", [owner.id])).rows).toEqual([{ used: "6000000" }]);
      // This code on the older schema (the window before the older code starts, and the older migrations' tests), the switch off.
      expect(await openCount(db)).toBe(0);
      // (/api/usage reads the price a run was admitted at since migration 124: it is not asked of a schema this old.)
      expect((await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/messages`)).status).toBe(200);
      expect((await app.inject({ method: "GET", url: "/api/site" })).json().minWebBuild).toBeUndefined();
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query("select count(*)::int as n from image_generations")).rows[0].n).toBe(0);
      expect((await db.query("select count(*)::int as n from image_days")).rows[0].n).toBe(0);
      // (/api/usage reads the price a run was admitted at since migration 124: it is not asked of a schema this old.)
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
