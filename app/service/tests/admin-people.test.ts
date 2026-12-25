import { randomUUID } from "node:crypto";
import pg from "pg";
import { beforeEach, describe, expect, it } from "vitest";
import { applyLedger, lockAccount } from "../src/accounts/store.ts";
import { setCeiling } from "../src/admin/ceilings.ts";
import { ADMIN_READS_AT_ONCE } from "../src/admin/reads/routes.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, OWNER_EMAIL, clearOperators, enrolledOwner, makePerson, parsedLines, type Owner } from "./helpers/operators.ts";

/**
 * B2 of the back office (docs/design/2026-12-07-admin-foundation.md §1.2 "People and accounts", §2c "Reads", §2e, §2h, §3 B): the exact
 * person lookup, the person page's summary, 点数流水, 用量 (30 days) and 操作记录 — each a read of declared columns in a read-only
 * transaction under the search budget, at most two at once; the lookup audited with its count alone, the page's opening with the
 * person's id.
 */
const lines: string[] = [];
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV, logStream: { write: (l: string) => void lines.push(l) } });

beforeEach(async () => {
  lines.length = 0;
  await clearOperators(db);
});

const P = 1_000_000n;
const micro = (points: number) => (BigInt(points) * P).toString();
const get = (o: Owner, url: string) => o.b.call("GET", url);
const auditRows = async () =>
  (await db.query("select command, outcome, target_ids, fields, operation_id from admin_audit where actor <> 'maintenance' order by id")).rows;

async function send(o: Owner, command: string, input: Record<string, unknown>) {
  const b = { operationId: randomUUID(), input, reasonCategory: "trial", caseRef: "R-1205-3" };
  const r = await o.b.call("POST", `/api/admin/commands/${command}`, b);
  expect(r.status).toBe(200);
  return r.json.receipt;
}

/** The owner, signed in, linked to a personal account, the owner role's ceiling set. */
async function ready(): Promise<Owner> {
  const o = await enrolledOwner(app, db);
  const me = await makePerson(db, `me_${randomUUID().slice(0, 6)}`);
  await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [o.operatorId, me.id]);
  await setCeiling(db, "owner", 10_000n * P);
  return o;
}

describe("找人: an exact lookup", () => {
  it("finds a person by e-mail (any case, spaces around), by handle (with or without @) or by id — never an Agent, never a partial match — and records only the count", async () => {
    const o = await enrolledOwner(app, db);
    const mika = await makePerson(db, "mika_look");
    await db.query("insert into principals (kind, handle, display_name, owner_id) values ('agent', 'mika_lookbot', 'Bot', $1)", [mika.id]);
    // (`deleting`: whether they asked to delete their account — accounts/deletion.ts; tests/account-deletion.test.ts sets it.)
    const found = [{ id: mika.id, handle: mika.handle, disabled: false, deleting: false }];
    for (const q of [`email=${encodeURIComponent(`  ${mika.email.toUpperCase()} `)}`, `handle=${mika.handle}`, `handle=${encodeURIComponent(`@${mika.handle}`)}`, `id=${mika.id}`]) {
      expect([q, (await get(o, `/api/admin/people?${q}`)).json]).toEqual([q, { people: found }]);
    }
    for (const q of ["handle=mika_lookbot", "handle=mika", `email=${encodeURIComponent("mika@example.test")}`, `id=${randomUUID()}`]) {
      expect([q, (await get(o, `/api/admin/people?${q}`)).json]).toEqual([q, { people: [] }]);
    }
    for (const q of ["", `handle=${mika.handle}&id=${mika.id}`, "name=mika", "id=not-a-uuid"]) {
      expect([q, (await get(o, `/api/admin/people?${q}`)).status]).toEqual([q, 400]);
    }
    const rows = (await auditRows()).filter((r) => r.command === "person.lookup");
    expect(rows.map((r) => [r.outcome, r.target_ids, r.fields])).toEqual([
      ...Array.from({ length: 4 }, () => ["ok", [], { count: 1 }]),
      ...Array.from({ length: 4 }, () => ["ok", [], { count: 0 }]),
    ]);
    // What was looked up is never written: not in the audit, not in any log line.
    for (const secret of [mika.email, mika.email.toUpperCase(), OWNER_EMAIL]) {
      expect(JSON.stringify(await auditRows())).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
    }
    expect(parsedLines(lines).filter((l) => l.metric === "admin_audit" && l.audit.command === "person.lookup")).toHaveLength(8);
  });

  it("a role without people.read is refused, with a row of its code", async () => {
    const o = await enrolledOwner(app, db);
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect(await get(o, "/api/admin/people?handle=someone")).toMatchObject({ status: 403, json: { error: "forbidden" } });
    expect((await auditRows()).map((r) => [r.command, r.outcome, r.fields])).toEqual([["person.lookup", "forbidden", {}]]);
  });
});

describe("the person page", () => {
  it("找人 says whether the person is disabled; only the page says how this disable's notice fared, never a previous one's", async () => {
    const o = await enrolledOwner(app, db);
    const p = await makePerson(db, "notice_page");
    const page = async () => (await get(o, `/api/admin/people/${p.id}`)).json;
    const input = { personId: p.id };
    const change = async (command: string) => {
      const b = { operationId: randomUUID(), input, reasonCategory: "other" };
      expect((await o.b.call("POST", `/api/admin/commands/${command}`, b)).status).toBe(200);
    };
    await change("person.disable");
    expect((await get(o, `/api/admin/people?id=${p.id}`)).json.people).toEqual([{ id: p.id, handle: p.handle, disabled: true, deleting: false }]);
    expect(await page()).toMatchObject({ disabled: true, disableMail: "outbox" });
    for (const status of ["queued", "failed", "expired", "capped", "sent"]) {
      await db.query("update mail_outbox set deliver = true, status = $2 where recipient = $1 and kind = 'account_disabled'", [p.email, status]);
      expect((await page()).disableMail).toBe(status);
    }
    await change("person.restore");
    expect(await page()).toMatchObject({ disabled: false, disableMail: null });
    // A later disable with no surviving notice (the hourly cap, or retention) must not borrow the earlier 'sent'.
    await db.query("update principals set disabled_at = now() + interval '1 second' where id = $1", [p.id]);
    expect(await page()).toMatchObject({ disabled: true, disableMail: null });
    const rows = (await get(o, `/api/admin/people/${p.id}/audit`)).json.rows;
    expect(rows).toContainEqual(expect.objectContaining({ command: "person.disable", fields: { alreadyDisabled: false, running: 0, queued: 0, errands: 0, sessions: 0 } }));
    expect(rows).toContainEqual(expect.objectContaining({ command: "person.restore", fields: { wasDisabled: true } }));
  }, 120_000);

  it("the summary: who, since when, the invite, tier, Agents, the balance with what running replies hold, today's allowance, whether it is the operator's own, what may still be granted; opening it is audited", async () => {
    const o = await ready();
    const mika = await makePerson(db, "mika_page");
    await db.query("insert into invites (code_hash, expires_at) values ($1, now() + interval '1 day')", ["3fa9c2e1" + "0".repeat(56)]);
    await db.query("insert into invite_uses (code_hash, principal_id) values ($1, $2)", ["3fa9c2e1" + "0".repeat(56), mika.id]);
    for (const [handle, deleted] of [["mika_a1", false], ["mika_a2", false], ["mika_a3", true]] as const) {
      const a = (await db.query<{ id: string }>("insert into principals (kind, handle, display_name, owner_id) values ('agent', $1, $2, $3) returning id", [handle, handle, mika.id])).rows[0]!.id;
      await db.query("insert into agents (principal_id, deleted_at) values ($1, $2)", [a, deleted ? new Date() : null]);
    }
    await send(o, "account.grant", { principalId: mika.id, points: "512" });
    await db.query(
      `insert into agent_runs (purpose, owner_id, status, started_at, caller_id, lane, source, model, charge_to, hold_micro, money_rule)
       values ('draft', $1, 'running', now(), $1, 'own', 'site', 'test-model', 'balance', $2, 1)`,
      [mika.id, micro(14)],
    );
    const r = await get(o, `/api/admin/people/${mika.id}`);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      id: mika.id,
      handle: mika.handle,
      displayName: "mika_page",
      email: mika.email,
      emailVerified: true,
      disabled: false,
      disableMail: null,
      deleting: false,
      deletion: null,
      joinedAt: expect.any(String),
      invite: "3fa9c2e1",
      tier: "free",
      agents: 2,
      balance: "512",
      unreserved: "498",
      held: "14",
      free: { used: "0", allowance: expect.any(String) },
      ownAccount: false,
      grantLeft: "9488",
      grantBlocked: null,
    });
    // No number for the role is said as that, not as nothing left today.
    await setCeiling(db, "owner", null);
    expect((await get(o, `/api/admin/people/${mika.id}`)).json).toMatchObject({ grantLeft: "0", grantBlocked: expect.stringContaining("node dist/cli.js ceiling:set --role owner --points <点数>") });
    await setCeiling(db, "owner", 0n);
    expect((await get(o, `/api/admin/people/${mika.id}`)).json).toMatchObject({ grantLeft: "0", grantBlocked: null });
    const views = (await auditRows()).filter((a) => a.command === "person.view");
    expect(views.map((v) => [v.outcome, v.target_ids, v.fields])).toEqual(Array(3).fill(["ok", [`principal:${mika.id}`], {}]));
    // The operator's own linked account says so; an Agent or nobody: 404 and no row.
    const own = (await db.query<{ id: string }>("select linked_principal_id as id from operators where id = $1", [o.operatorId])).rows[0]!.id;
    expect((await get(o, `/api/admin/people/${own}`)).json.ownAccount).toBe(true);
    const agent = (await db.query<{ id: string }>("select id from principals where handle = 'mika_a1'")).rows[0]!.id;
    expect((await get(o, `/api/admin/people/${agent}`)).status).toBe(404);
    expect((await get(o, `/api/admin/people/${randomUUID()}`)).status).toBe(404);
    expect((await auditRows()).filter((a) => a.command === "person.view")).toHaveLength(4);
  });

  it("the page's own re-read (marked as the app's) is no new opening — of a page this login opened; any other is recorded all the same", async () => {
    const o = await enrolledOwner(app, db);
    const [mika, other] = [await makePerson(db, "mika_again"), await makePerson(db, "other_again")];
    const again = { "x-admin-background": "1" };
    const views = async () => (await auditRows()).filter((a) => a.command === "person.view").map((a) => a.target_ids[0]);
    const url = (p: { id: string }) => `/api/admin/people/${p.id}`;
    const first = await get(o, url(mika));
    expect((await o.b.call("GET", url(mika), undefined, again)).json).toEqual(first.json);
    expect(await views()).toEqual([`principal:${mika.id}`]);
    // Opened a second time: a second row. The mark alone opens nobody unseen: a person this login has not opened is recorded.
    await get(o, url(mika));
    await o.b.call("GET", url(other), undefined, again);
    expect(await views()).toEqual([mika, mika, other].map((p) => `principal:${p.id}`));
    // An opening of an earlier login does not count for this one.
    await db.query("update operator_sessions set login_at = now() where operator_id = $1", [o.operatorId]);
    await o.b.call("GET", url(mika), undefined, again);
    expect(await views()).toHaveLength(4);
  });

  it("点数流水: newest first, the back office's entries with their reason, case and operator, what 撤销这笔 may be offered on, by pages", async () => {
    const o = await ready();
    const mika = await makePerson(db, "mika_ledger");
    const g = await send(o, "account.grant", { principalId: mika.id, points: "500" });
    await db.tx(async (t) => {
      await lockAccount(t, mika.id);
      await applyLedger(t, mika.id, -10n * P, "usage", null);
    });
    const tb = await send(o, "account.takeBack", { principalId: mika.id, points: "30" });
    const rev = await send(o, "account.reverse", { principalId: mika.id, entryId: g.result.ledgerId });
    const r = await get(o, `/api/admin/people/${mika.id}/ledger`);
    expect(r.status).toBe(200);
    const usageId = String(Number(g.result.ledgerId) + 1);
    expect(r.json).toEqual({
      rows: [
        { id: rev.result.ledgerId, at: expect.any(String), points: "-460", reason: "reverse", reasonCategory: "trial", caseRef: "R-1205-3", operator: "所有者", reverses: g.result.ledgerId, reversedBy: null, reversible: false },
        { id: tb.result.ledgerId, at: expect.any(String), points: "-30", reason: "adjust", reasonCategory: "trial", caseRef: "R-1205-3", operator: "所有者", reverses: null, reversedBy: null, reversible: true },
        { id: usageId, at: expect.any(String), points: "-10", reason: "usage", reasonCategory: null, caseRef: null, operator: null, reverses: null, reversedBy: null, reversible: false },
        { id: g.result.ledgerId, at: expect.any(String), points: "500", reason: "grant", reasonCategory: "trial", caseRef: "R-1205-3", operator: "所有者", reverses: null, reversedBy: rev.result.ledgerId, reversible: false },
      ],
      next: null,
    });
    const first = await get(o, `/api/admin/people/${mika.id}/ledger?limit=3`);
    expect(first.json.rows.map((x: { id: string }) => x.id)).toEqual([rev.result.ledgerId, tb.result.ledgerId, usageId]);
    expect(first.json.next).toBe(usageId);
    const second = await get(o, `/api/admin/people/${mika.id}/ledger?limit=3&before=${first.json.next}`);
    expect(second.json).toMatchObject({ rows: [{ id: g.result.ledgerId }], next: null });
    expect((await get(o, `/api/admin/people/${mika.id}/ledger?limit=101`)).status).toBe(400);
  });

  it("用量: the last 30 accounting days, newest first, what was charged and forgiven and how many failed; older days are left out", async () => {
    const o = await ready();
    const mika = await makePerson(db, "mika_usage");
    const day = (n: number) => new Date(Date.now() - n * 24 * 3600_000);
    const usage = (at: Date, o2: { free?: number; balance?: number; forgiven?: number; outcome?: string }) =>
      db.query(
        `insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, balance_micro, forgiven_micro, outcome, created_at)
         values ($1, 'reply', 'site', 'fast', 0, $2, $3, $4, $5, $6)`,
        [mika.id, micro(o2.free ?? 0), micro(o2.balance ?? 0), micro(o2.forgiven ?? 0), o2.outcome ?? "done", at],
      );
    await usage(day(0), { free: 2, balance: 3 });
    await usage(day(0), { forgiven: 1, outcome: "failed" });
    await usage(day(3), { balance: 7 });
    await usage(day(40), { balance: 100 });
    const r = await get(o, `/api/admin/people/${mika.id}/usage`);
    expect(r.status).toBe(200);
    expect(r.json.days).toEqual([
      { day: expect.any(String), runs: 2, failed: 1, free: "2", balance: "3", forgiven: "1", memory: "0" },
      { day: expect.any(String), runs: 1, failed: 0, free: "0", balance: "7", forgiven: "0", memory: "0" },
    ]);
    expect(Date.now() - Date.parse(r.json.since)).toBeLessThan(31 * 24 * 3600_000);
  });

  it("操作记录: audit.read alone opens it; the rows naming this person, newest first, by pages", async () => {
    const o = await ready();
    const mika = await makePerson(db, "mika_audit");
    const other = await makePerson(db, "other_audit");
    const g = await send(o, "account.grant", { principalId: mika.id, points: "5" });
    await send(o, "account.grant", { principalId: other.id, points: "5" });
    expect((await get(o, `/api/admin/people/${mika.id}`)).status).toBe(200);
    const r = await get(o, `/api/admin/people/${mika.id}/audit`);
    expect(r.status).toBe(200);
    expect(r.json.rows.map((x: { command: string }) => x.command)).toEqual(["person.view", "account.grant"]);
    expect(r.json.rows[1]).toEqual({
      id: g.auditId,
      at: expect.any(String),
      command: "account.grant",
      outcome: "ok",
      operator: "所有者",
      reasonCategory: "trial",
      caseRef: "R-1205-3",
      fields: { ledgerId: g.result.ledgerId, amountMicro: micro(5), balanceBeforeMicro: "0", balanceAfterMicro: micro(5), day: g.result.day },
    });
    expect((await get(o, `/api/admin/people/${mika.id}/audit?limit=1`)).json).toMatchObject({ rows: [{ command: "person.view" }], next: expect.any(String) });
    // people.read without audit.read: the other tabs, not this one (a preset role holding only people.read is simulated through the owner's preset being taken away).
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    for (const tab of ["", "/ledger", "/usage", "/audit"]) expect([tab, (await get(o, `/api/admin/people/${mika.id}${tab}`)).status]).toEqual([tab, 403]);
  });
});

describe("the reads' bound (§2h): at most two at once, each within the search budget", () => {
  it("a third read while two are held is refused at once; the two held past 3 seconds end as the budget's refusal, not as a held connection", async () => {
    expect(ADMIN_READS_AT_ONCE).toBe(2);
    const o = await ready();
    const mika = await makePerson(db, "mika_bound");
    // Another connection holds the ledger table: a read of it waits on the lock (a statement waiting counts toward its timeout).
    const blocker = new pg.Client({ connectionString: testDatabaseUrl() });
    await blocker.connect();
    try {
      await blocker.query("begin");
      await blocker.query("lock table balance_ledger in access exclusive mode");
      const held = [get(o, `/api/admin/people/${mika.id}/ledger`), get(o, `/api/admin/people/${mika.id}/ledger`)];
      await new Promise((r) => setTimeout(r, 300));
      const third = await get(o, `/api/admin/people/${mika.id}/usage`);
      expect(third.status).toBe(429);
      expect((await Promise.all(held)).map((r) => r.status)).toEqual([503, 503]);
    } finally {
      await blocker.query("rollback").catch(() => {});
      await blocker.end();
    }
    // The slots came back: reads go through again.
    expect((await get(o, `/api/admin/people/${mika.id}/ledger`)).status).toBe(200);
    expect((await get(o, `/api/admin/people/${mika.id}/usage`)).status).toBe(200);
  }, 30_000);
});
