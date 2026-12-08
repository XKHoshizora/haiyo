import { afterAll, describe, expect, it } from "vitest";
import { reconcile, takeAuditId, writeAudit } from "../src/admin/audit.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { makePerson } from "./helpers/operators.ts";

/**
 * Migration 116 (the back office's money commands, docs/design/2026-12-07-admin-foundation.md §2e, §2g, §4.1 — the ledger's part of
 * "N+1"): the ledger's manual entries name their audit row (`audit_id`; the reconciliation checks the pair) and 撤销这笔 is one `reverse` entry per
 * reversed entry (`reverses_id`, unique); the reconciliation's cut-over; the personal-account link's requests; the audit's index by
 * target (the person page's 操作记录). Its Down turns a reversal into an `adjust` of the same amount (every balance stays). Through the
 * real runner on this database; whatever happens, the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "116_admin_ledger";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;

/** A person with an account (no login is needed by the ledger). */
async function person(handle: string): Promise<string> {
  return (await makePerson(db, handle)).id;
}

/** A grant entry with its audit row, in one transaction (the entry names the row before it is written). */
async function auditedGrant(owner: string, micro: number): Promise<{ entry: string; audit: string }> {
  return db.tx(async (t) => {
    const audit = await takeAuditId(t);
    const entry = (await t.query<{ id: string }>("insert into balance_ledger (owner_id, delta_micro, reason, audit_id) values ($1, $2, 'grant', $3) returning id::text as id", [owner, micro, audit])).rows[0]!.id;
    await writeAudit(t, { operationId: null, actor: "maintenance", role: null, command: "account.grant", outcome: "ok", targetIds: [], reasonCategory: null, caseRef: null, fields: { ledgerId: entry } }, { id: audit });
    return { entry, audit };
  });
}

describe("116: the ledger's manual entries", () => {
  it("is applied (the last migration or under later ones): a reversal names its entry and an audit row, once; an audit id naming no row is the reconciliation's finding; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    for (const c of ["audit_id", "reverses_id"]) expect(await column("balance_ledger", c)).toBe(true);
    expect(await column("operator_link_requests", "token_hash")).toBe(true);
    expect((await db.query("select 1 from pg_indexes where indexname = 'admin_audit_targets'")).rowCount).toBe(1);
    const owner = await person("m116_shape");
    await expect(db.query("insert into balance_ledger (owner_id, delta_micro, reason, audit_id) values ($1, -1, 'reverse', 1)", [owner])).rejects.toThrow(/balance_ledger_reverse_whole/);
    const stray = (await db.query<{ id: string }>("insert into balance_ledger (owner_id, delta_micro, reason, audit_id) values ($1, 1, 'grant', 999999999) returning id::text as id", [owner])).rows[0]!.id;
    expect((await reconcile(db)).ledgerWithoutAudit).toEqual([stray]);
    const g = await auditedGrant(owner, 5);
    const reverse = (audit: string | null) =>
      db.query("insert into balance_ledger (owner_id, delta_micro, reason, audit_id, reverses_id) values ($1, -5, 'reverse', $2, $3)", [owner, audit, g.entry]);
    await expect(reverse(null)).rejects.toThrow(/balance_ledger_reverse_audited/);
    await reverse(g.audit);
    await expect(reverse(g.audit)).rejects.toThrow(/balance_ledger_reverses_once/);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/adjust entry of the same amount/);
    expect(removes).toMatch(/operator_link_requests/);
    expect(removes).toMatch(/must be undone before 115/);
  });

  it("Down turns a reversal into an adjust of the same amount and drops the rest; Up again puts it back with the cut-over at the last entry", async () => {
    try {
      await undoAfter(url, NAME);
      const owner = await person("m116_down");
      const g = await auditedGrant(owner, 5);
      await db.query("insert into balance_ledger (owner_id, delta_micro, reason, audit_id, reverses_id) values ($1, -3, 'reverse', $2, $3)", [owner, g.audit, g.entry]);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      for (const c of ["audit_id", "reverses_id"]) expect(await column("balance_ledger", c)).toBe(false);
      expect((await db.query("select to_regclass('public.operator_link_requests') as t, to_regclass('public.admin_ledger_cutover') as c, to_regclass('public.admin_audit_targets') as i")).rows[0]).toEqual({ t: null, c: null, i: null });
      expect((await db.query("select reason, delta_micro::text as d from balance_ledger where owner_id = $1 order by id", [owner])).rows).toEqual([
        { reason: "grant", d: "5" },
        { reason: "adjust", d: "-3" },
      ]);
      await runMigrations(url, { quiet: true });
      for (const c of ["audit_id", "reverses_id"]) expect(await column("balance_ledger", c)).toBe(true);
      expect((await db.query("select ledger_id::text as l from admin_ledger_cutover")).rows[0].l).toBe((await db.query("select max(id)::text as m from balance_ledger")).rows[0].m);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
