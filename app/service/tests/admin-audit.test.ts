import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { auditHash, browserFamily, checkpointClosedDays, reconcile, sweepSecurityLog, writeAudit, type AuditInput } from "../src/admin/audit.ts";
import { applyLedger, ensureAccount, lockAccount } from "../src/accounts/store.ts";
import { useApp } from "./helpers/harness.ts";
import { bootstrapOwner } from "../src/admin/operators.ts";
import { ADMIN_ENV, OWNER_EMAIL, clearOperators, enrolledOwner, setOperatorPassword } from "./helpers/operators.ts";

/**
 * The audit's own guarantees (docs/design/2026-12-07-admin-foundation.md §2e): insert-only for the service by a trigger (the page's named
 * interim), the per-row hash, the daily checkpoint mailed to the owners through the transactional mail outbox, reconciliation, the
 * security log's 30 days, and the guard that src/admin/** never writes a balance outside applyLedger (§2c).
 */
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV });

beforeEach(async () => {
  await clearOperators(db);
});

const entry = (over: Partial<AuditInput> = {}): AuditInput => ({
  operationId: randomUUID(),
  actor: "maintenance",
  role: null,
  command: "invite.create",
  outcome: "ok",
  targetIds: ["invite:3fa9c2e1"],
  reasonCategory: "test",
  caseRef: null,
  fields: { uses: 1, ttlHours: 1 },
  ...over,
});
const silent = { info: () => {}, warn: () => {}, error: () => {} };

describe("insert-only (the interim trigger)", () => {
  it("refuses update, delete and truncate of admin_audit, whatever the row; an insert is fine", async () => {
    const row = await db.tx((t) => writeAudit(t, entry()));
    await expect(db.query("update admin_audit set outcome = 'forbidden' where id = $1", [row.id])).rejects.toThrow(/insert-only/);
    await expect(db.query("delete from admin_audit where id = $1", [row.id])).rejects.toThrow(/insert-only/);
    // (A plain truncate is refused already by the receipts' foreign key; with cascade, the trigger refuses it.)
    await expect(db.query("truncate admin_audit")).rejects.toThrow(/referenced in a foreign key|insert-only/);
    await expect(db.query("truncate admin_audit cascade")).rejects.toThrow(/insert-only/);
    await expect(db.query("truncate admin_audit, admin_operations")).rejects.toThrow(/insert-only/);
    expect((await db.query("select outcome from admin_audit")).rows).toEqual([{ outcome: "ok" }]);
    // The checkpoints are history too.
    await db.query("insert into admin_checkpoints (day, row_count, hash) values ('2026-01-01', 0, $1)", ["0".repeat(64)]);
    await expect(db.query("update admin_checkpoints set row_count = 1")).rejects.toThrow(/insert-only/);
    await expect(db.query("delete from admin_checkpoints")).rejects.toThrow(/insert-only/);
    await expect(db.query("truncate admin_checkpoints")).rejects.toThrow(/insert-only/);
  });

  it("the database itself refuses free text, an e-mail or an unknown field shape in a row (the declared field list)", async () => {
    const bad: Array<Partial<AuditInput>> = [
      { caseRef: "see mail from mika@example.com" },
      { targetIds: ["mika@example.com"] },
      { targetIds: ["two words"] },
      { fields: { note: "free text here" } },
      { fields: { note: "mika@example.com" } },
      { fields: { nested: { a: 1 } as never } },
      { fields: { "Bad-Key": 1 } },
      { outcome: "Not A Code" },
      { reasonCategory: "because" as never },
      { actor: "someone" },
    ];
    for (const over of bad) await expect(db.tx((t) => writeAudit(t, entry(over), { unchecked: true }))).rejects.toThrow(/check constraint|violates/);
    expect((await db.query("select count(*)::int as n from admin_audit")).rows[0].n).toBe(0);
  });

  it("every row's hash is the SHA-256 of its fields, recomputable from the row", async () => {
    const row = await db.tx((t) => writeAudit(t, entry({ caseRef: "R-1" })));
    const stored = (await db.query("select * from admin_audit where id = $1", [row.id])).rows[0];
    expect(stored.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(
      auditHash({ id: String(stored.id), at: stored.at, operationId: stored.operation_id, actor: stored.actor, role: stored.role, command: stored.command, outcome: stored.outcome, targetIds: stored.target_ids, reasonCategory: stored.reason_category, caseRef: stored.case_ref, fields: stored.fields }),
    ).toBe(stored.hash);
    // Any field changed changes the hash.
    expect(auditHash({ ...row, outcome: "forbidden" })).not.toBe(row.hash);
    expect(auditHash({ ...row, fields: { uses: 2, ttlHours: 1 } })).not.toBe(row.hash);
  });
});

describe("the daily checkpoint (after each UTC day closes, mailed to the owners through mail_outbox)", () => {
  const dayOf = (d: Date) => d.toISOString().slice(0, 10);

  it("a day with rows: their count and one hash over their hashes, in id order; mailed once to every active owner; a later run adds only new days", async () => {
    // Three rows today: the owner's bootstrap (maintenance's own audit row) and two more.
    const { audit: bootstrap } = await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "所有者" });
    await setOperatorPassword(app, db, OWNER_EMAIL);
    const rows = [bootstrap, await db.tx((t) => writeAudit(t, entry())), await db.tx((t) => writeAudit(t, entry({ outcome: "forbidden", targetIds: [], fields: {}, reasonCategory: null })))];
    const today = dayOf(new Date());
    const tomorrow = new Date(Date.now() + 24 * 3600_000);
    const made = await checkpointClosedDays(db, app.operatorAuth!.mailPolicy, silent, tomorrow);
    const expected = createHash("sha256").update(rows.map((r) => r.hash).join("\n")).digest("hex");
    expect(made).toContainEqual({ day: today, count: 3, hash: expected });
    expect((await db.query("select day::text, row_count, hash from admin_checkpoints where day = $1", [today])).rows).toEqual([{ day: today, row_count: 3, hash: expected }]);
    const mails = (await db.query("select recipient, kind, subject, body from mail_outbox where kind = 'admin_checkpoint'")).rows;
    expect(mails).toHaveLength(1);
    expect(mails[0].recipient).toBe(OWNER_EMAIL);
    expect(mails[0].body).toContain(today);
    expect(mails[0].body).toContain(expected);
    expect(mails[0].body).toMatch(/3 条/);
    // Run again: nothing new, nothing mailed.
    expect(await checkpointClosedDays(db, app.operatorAuth!.mailPolicy, silent, tomorrow)).toEqual([]);
    expect((await db.query("select count(*)::int as n from mail_outbox where kind = 'admin_checkpoint'")).rows[0].n).toBe(1);
    // Today itself is never checkpointed before it closes.
    await db.query("delete from mail_outbox");
    expect(await checkpointClosedDays(db, app.operatorAuth!.mailPolicy, silent, new Date(Date.now() + 2 * 24 * 3600_000))).toEqual([{ day: dayOf(tomorrow), count: 0, hash: createHash("sha256").update("").digest("hex") }]);
  });

  it("waits for a command still in flight: a row stamped before the day closed and committed after the sweep began is in that day's checkpoint", async () => {
    await enrolledOwner(app, db);
    const tomorrow = new Date(Date.now() + 24 * 3600_000);
    let release!: () => void;
    const held = new Promise<void>((r) => void (release = r));
    let written!: () => void;
    const wrote = new Promise<void>((r) => void (written = r));
    // A command's transaction: its audit row is written (stamped today), and it has not committed yet.
    const command = db.tx(async (t) => {
      const row = await writeAudit(t, entry());
      written();
      await held;
      return row;
    });
    await wrote;
    const sweep = checkpointClosedDays(db, app.operatorAuth!.mailPolicy, silent, tomorrow);
    await new Promise((r) => setTimeout(r, 300));
    release();
    const row = await command;
    const made = await sweep;
    const hashes = (await db.query<{ hash: string }>("select hash from admin_audit order by admin_audit.id")).rows.map((r) => r.hash);
    expect(hashes).toContain(row.hash);
    expect(made).toContainEqual({ day: dayOf(new Date()), count: hashes.length, hash: createHash("sha256").update(hashes.join("\n")).digest("hex") });
  });

  it("a day without rows: count 0 and the hash of nothing, still mailed (silence would be a signal lost); no owner, no mail and no checkpoint yet", async () => {
    // No operator: nothing recorded, so the day is mailed once there is someone to tell.
    expect(await checkpointClosedDays(db, { deliver: false, perAddressHour: 10 }, silent, new Date())).toEqual([]);
    expect((await db.query("select count(*)::int as n from admin_checkpoints")).rows[0].n).toBe(0);
    // The owner's bootstrap is today's one row (maintenance's); tomorrow has none.
    await enrolledOwner(app, db);
    const tomorrow = dayOf(new Date(Date.now() + 24 * 3600_000));
    const made = await checkpointClosedDays(db, app.operatorAuth!.mailPolicy, silent, new Date(Date.now() + 2 * 24 * 3600_000));
    expect(made.map((d) => [d.day, d.count])).toEqual([[dayOf(new Date()), 1], [tomorrow, 0]]);
    expect(made[1]).toEqual({ day: tomorrow, count: 0, hash: createHash("sha256").update("").digest("hex") });
    const mail = (await db.query("select body from mail_outbox where kind = 'admin_checkpoint'")).rows[0];
    expect(mail.body).toContain(tomorrow);
    expect(mail.body).toMatch(/0 条/);
  });
});

describe("reconciliation (daily on the sweep timer, and on demand)", () => {
  it("is clean on a consistent database, and finds each planted orphan: an audit money event without its ledger entry, a balance unlike its ledger, a row whose hash does not recompute", async () => {
    // (A person row of its own: this app answers the people's routes on the user host only, and the ledger needs no login.)
    await db.query(`insert into public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('rec-login', 'Rec', 'rec@example.test', true, now(), now())`);
    const person = (await db.query<{ id: string }>("insert into principals (kind, handle, display_name, auth_user_id) values ('human', 'rec_person', 'Rec', 'rec-login') returning id")).rows[0]!;
    // An automatic entry (usage) needs no audit row.
    await db.tx(async (t) => {
      await ensureAccount(t, person.id);
      await lockAccount(t, person.id);
      await applyLedger(t, person.id, 5_000_000n, "usage", null);
    });
    await db.tx((t) => writeAudit(t, entry()));
    expect(await reconcile(db)).toEqual({ ledgerWithoutAudit: [], auditWithoutLedger: [], balanceMismatch: [], hashMismatch: [], operationWithoutAudit: [] });

    // A manual entry made outside the dispatcher (the old CLI's way): no audit row names it.
    const unaudited = await db.tx(async (t) => {
      await lockAccount(t, person.id);
      await applyLedger(t, person.id, 1_000_000n, "grant", null);
      return (await t.query<{ id: string }>("select max(id)::text as id from balance_ledger")).rows[0]!.id;
    });

    // An audit money event naming a ledger entry that does not exist.
    const orphan = await db.tx((t) => writeAudit(t, entry({ command: "points.grant", targetIds: [`principal:${person.id}`], fields: { ledgerId: "999999", amountMicro: "1000000" } })));
    // A balance moved outside the ledger.
    await db.query("update accounts set balance_micro = balance_micro + 1 where principal_id = $1", [person.id]);
    // A row altered by someone who could set the guard aside (the owner credential), without recomputing its hash.
    const tampered = await db.tx((t) => writeAudit(t, entry()));
    await db.query("alter table admin_audit disable trigger admin_audit_insert_only");
    await db.query("update admin_audit set fields = '{\"uses\": 1000, \"ttlHours\": 1}' where id = $1", [tampered.id]);
    await db.query("alter table admin_audit enable trigger admin_audit_insert_only");

    const found = await reconcile(db);
    expect(found.auditWithoutLedger).toEqual([orphan.id]);
    expect(found.balanceMismatch).toEqual([{ principalId: person.id, balanceMicro: "6000001", ledgerMicro: "6000000" }]);
    expect(found.hashMismatch).toEqual([tampered.id]);
    // Manual ledger entries after the cut-over without their ok audit row (migration 116).
    expect(found.ledgerWithoutAudit).toEqual([unaudited]);
  });

  it("checks EVERY row past the first thousand: the pages go on in the id's numeric order (2 comes before 1000)", async () => {
    // 2,000 rows written whole in one statement, each with its true hash — but row 2, whose hash is another's.
    const at = new Date("2026-12-01T00:00:00.000Z");
    const rows = Array.from({ length: 2000 }, (_, i) => {
      const r = { ...entry({ operationId: null }), id: String(i + 1), at };
      return { ...r, hash: auditHash(i + 1 === 2 ? { ...r, outcome: "forbidden" } : r) };
    });
    await db.query(
      `insert into admin_audit (id, at, operation_id, actor, role, command, outcome, target_ids, reason_category, case_ref, fields, hash)
       select x.id, $2, null, 'maintenance', null, 'invite.create', 'ok', '{invite:3fa9c2e1}', 'test', null, '{"uses": 1, "ttlHours": 1}', x.hash
         from unnest($1::bigint[], $3::text[]) as x(id, hash)`,
      [rows.map((r) => r.id), at, rows.map((r) => r.hash)],
    );
    expect((await reconcile(db)).hashMismatch).toEqual(["2"]);
  });

  it("finds a receipt whose audit row is not an ok row of the same operation", async () => {
    const owner = await enrolledOwner(app, db);
    const refusal = await db.tx((t) => writeAudit(t, entry({ actor: owner.operatorId, role: "owner", outcome: "forbidden", targetIds: [], fields: {}, reasonCategory: null })));
    const id = randomUUID();
    await db.query("insert into admin_operations (id, operator_id, command, target, input_hash, audit_id, receipt) values ($1, $2, 'invite.create', null, $3, $4, '{}')", [id, owner.operatorId, "0".repeat(64), refusal.id]);
    expect((await reconcile(db)).operationWithoutAudit).toEqual([id]);
  });

  it("is answered on demand to audit.read: GET /api/admin/reconciliation", async () => {
    const owner = await enrolledOwner(app, db);
    const r = await owner.b.call("GET", "/api/admin/reconciliation");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ledgerWithoutAudit: [], auditWithoutLedger: [], balanceMismatch: [], hashMismatch: [], operationWithoutAudit: [] });
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect((await owner.b.call("GET", "/api/admin/reconciliation")).status).toBe(403);
  });
});

describe("the security log (address and browser family), kept 30 days", () => {
  it("sorts browsers into coarse families, and the sweep deletes rows older than 30 days", async () => {
    expect(browserFamily(undefined)).toBe("none");
    expect(browserFamily("haiyo-cli/1")).toBe("cli");
    expect(browserFamily("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0")).toBe("edge");
    expect(browserFamily("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36")).toBe("chrome");
    expect(browserFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")).toBe("safari");
    expect(browserFamily("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("firefox");
    expect(browserFamily("curl/8.0")).toBe("other");
    await db.query("insert into security_log (at, event, code, ip, browser) values (now() - interval '31 days', 'auth', 'unauthenticated', '203.0.113.1', 'other'), (now() - interval '29 days', 'auth', 'unauthenticated', '203.0.113.2', 'other')");
    expect(await sweepSecurityLog(db)).toBe(1);
    expect((await db.query("select ip from security_log")).rows).toEqual([{ ip: "203.0.113.2" }]);
  });
});

describe("guard (§2c): src/admin/** never changes accounts.balance_micro outside applyLedger", () => {
  it("no file under src/admin mentions balance_micro in a write", () => {
    const root = fileURLToPath(new URL("../src/admin", import.meta.url));
    const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && d.name.endsWith(".ts")).map((d) => join(d.parentPath, d.name));
    expect(files.length).toBeGreaterThan(5);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      expect([f, /update\s+(public\.)?accounts[\s\S]{0,200}balance_micro/i.test(text)]).toEqual([f, false]);
      expect([f, /insert\s+into\s+(public\.)?balance_ledger/i.test(text)]).toEqual([f, false]);
    }
  });
});
