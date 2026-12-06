import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { writeAudit } from "../src/admin/audit.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 092 (the back office's audit and operations, docs/design/2026-12-07-admin-foundation.md §4.1 "Migration N+1" without the
 * ledger's part, which is B1's): `admin_audit` with its insert-only trigger (the named interim), `admin_operations`, `security_log` and
 * `admin_checkpoints`. Its Down refuses while an audit row exists (history is not dropped by a take-back), unless forced. Through the real
 * runner on this database; whatever happens, the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "092_admin_audit";
const BEFORE = migrationBefore(NAME);
const TABLES = ["admin_audit", "admin_checkpoints", "admin_operations", "security_log"];

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const tables = async () =>
  (await db.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public' and tablename = any($1::text[]) order by 1", [TABLES])).rows.map((r) => r.t);

describe("092: the audit and the operations", () => {
  it("is applied (the last migration or under later ones), makes its four tables, and its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await tables()).toEqual(TABLES);
    const cols = async (t: string) => (await db.query<{ c: string }>("select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position", [t])).rows.map((r) => r.c);
    expect(await cols("admin_audit")).toEqual(["id", "at", "operation_id", "actor", "role", "command", "outcome", "target_ids", "reason_category", "case_ref", "fields", "hash"]);
    expect(await cols("admin_operations")).toEqual(["id", "operator_id", "command", "target", "input_hash", "created_at", "audit_id", "receipt"]);
    expect(await cols("security_log")).toEqual(["id", "at", "event", "code", "operator_id", "audit_id", "ip", "browser"]);
    expect(await cols("admin_checkpoints")).toEqual(["day", "row_count", "hash", "made_at"]);
    // The ledger is not this migration's (B1): no audit id, no reversal.
    expect((await db.query("select column_name from information_schema.columns where table_name = 'balance_ledger' and column_name in ('audit_id', 'reverses_id')")).rowCount).toBe(0);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/admin_audit/);
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/app\.admin_audit_force/);
    expect(removes).toMatch(/must be undone before 091/);
  });

  it("Down refuses while an audit row exists, changing nothing; forced, or with none, it drops the four tables; Up again makes them", async () => {
    try {
      await undoAfter(url, NAME);
      await db.tx((t) => writeAudit(t, { operationId: randomUUID(), actor: "maintenance", role: null, command: "invite.create", outcome: "ok", targetIds: [], reasonCategory: null, caseRef: null, fields: {} }));
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/092 Down refused.*1 audit row/);
      expect(await last()).toBe(NAME);
      expect(await tables()).toEqual(TABLES);
      expect((await db.query("select count(*)::int as n from admin_audit")).rows[0].n).toBe(1);

      // Forced (the owner has the log lines and the checkpoint mails): everything goes.
      const previous = process.env.PGOPTIONS;
      process.env.PGOPTIONS = "-c app.admin_audit_force=on";
      try {
        await undoMigration(url, NAME, sure);
      } finally {
        if (previous === undefined) delete process.env.PGOPTIONS;
        else process.env.PGOPTIONS = previous;
      }
      expect(await last()).toBe(BEFORE);
      expect(await tables()).toEqual([]);
      expect((await db.query("select count(*)::int as n from pg_proc where proname like 'admin_audit%'")).rows[0].n).toBe(0);

      await runMigrations(url, { quiet: true });
      expect(await tables()).toEqual(TABLES);
      // Empty: Down needs no force.
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await tables()).toEqual([]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
