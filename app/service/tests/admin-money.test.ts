import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { applyLedger, lockAccount } from "../src/accounts/store.ts";
import { reconcile } from "../src/admin/audit.ts";
import { ceilingToday, setCeiling } from "../src/admin/ceilings.ts";
import { ROLES } from "../src/admin/permissions.ts";
import { settle } from "../src/metering/settle.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { backendPid, waitersBehind } from "./helpers/locks.ts";
import { ADMIN_ENV, ADMIN_ORIGIN, Browser, OWNER_EMAIL, OWNER_PASSWORD, clearOperators, enrolledOwner, makePerson, type Owner, type Person } from "./helpers/operators.ts";
import { totpCode } from "./helpers/totp.ts";

/**
 * B1 of the back office (docs/design/2026-12-07-admin-foundation.md §2d, §2g, §3 B): 发放点数 (`account.grant`), the bounded 收回点数
 * (`account.takeBack`), 撤销这笔 (`account.reverse`), the role-and-UTC-day ceiling and the personal-account link — through the dispatcher
 * (permission → ONE transaction → receipt → audit row), with §3's exact sentences. Release gates (3) a lost response retried pays once and
 * (4) a concurrent grant and spend stays consistent (ledger = balance; a take-back within the unreserved balance), and a concurrent double
 * reversal.
 */
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV });

beforeEach(async () => {
  await clearOperators(db);
});


const P = 1_000_000n;
const micro = (points: number) => (BigInt(points) * P).toString();

/** A command as the dialog sends it: an operation id, the input, a reason and case. */
const body = (input: Record<string, unknown>, over: Partial<{ operationId: string; reasonCategory: string; caseRef: string }> = {}) => ({
  operationId: randomUUID(),
  input,
  reasonCategory: "trial",
  caseRef: "R-1205-3",
  ...over,
});
type Body = ReturnType<typeof body>;

/** Sign in on a second browser for the concurrent reversal. */
async function proveIn(browser: Browser, uri: string): Promise<void> {
  const first = await browser.call("POST", "/api/admin/auth/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
  expect(first.json).toMatchObject({ twoFactorRedirect: true });
  expect((await browser.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(uri) })).status).toBe(200);
}
const post = (browser: Browser, command: string, b: Body) => browser.call("POST", `/api/admin/commands/${command}`, b);
async function send(o: Owner, command: string, b: Body) {
  return post(o.b, command, b);
}

/** The owner, signed in, their personal account linked and confirmed, the owner role's ceiling set (points; null: none). */
async function ready(ceiling: number | null = 10_000): Promise<{ o: Owner; me: Person }> {
  const o = await enrolledOwner(app, db);
  const me = await makePerson(db, `me_${randomUUID().slice(0, 6)}`);
  await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [o.operatorId, me.id]);
  if (ceiling !== null) await setCeiling(db, "owner", BigInt(ceiling) * P);
  return { o, me };
}

const ledger = async (owner: string) =>
  (await db.query<{ id: string; delta: string; reason: string; audit_id: string | null; reverses_id: string | null }>(
    "select id::text, delta_micro::text as delta, reason, audit_id::text, reverses_id::text from balance_ledger where owner_id = $1 order by id",
    [owner],
  )).rows;
const balance = async (owner: string) => (await db.query<{ b: string }>("select balance_micro::text as b from accounts where principal_id = $1", [owner])).rows[0]?.b ?? "0";
const ledgerSum = async (owner: string) => (await db.query<{ s: string }>("select coalesce(sum(delta_micro), 0)::text as s from balance_ledger where owner_id = $1", [owner])).rows[0]!.s;
const issued = async () => (await ceilingToday(db, "owner")).issuedMicro.toString();
const audit = async () =>
  (await db.query("select a.id::text as id, operation_id, command, outcome, target_ids, reason_category, case_ref, fields from admin_audit a where a.actor <> 'maintenance' order by a.id")).rows;

/** A spend the way settlement makes one: the account's lock, a usage entry; and the run's hold released, when it names one. */
async function spend(owner: string, points: number, runId?: string): Promise<void> {
  await db.tx(async (t) => {
    await lockAccount(t, owner);
    await applyLedger(t, owner, -BigInt(points) * P, "usage", null);
    if (runId) await t.query("update agent_runs set status = 'done', hold_micro = 0, finished_at = now() where id = $1", [runId]);
  });
}

/** A running reply of `owner` holding `hold` (points, or micro-points as a bigint) on `chargeTo` ('balance': a paid-tier reply; 'free': a free-tier one, allowance first). */
async function runningReply(owner: string, hold: number | bigint, chargeTo: "balance" | "free" = "balance"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, owner_id, status, started_at, caller_id, lane, source, model, charge_to, hold_micro, money_rule)
     values ('draft', $1, 'running', now(), $1, 'own', 'site', 'test-model', $2, $3, 1) returning id`,
    [owner, chargeTo, typeof hold === "bigint" ? hold.toString() : micro(hold)],
  );
  return rows[0]!.id;
}

describe("account.grant (发放点数)", () => {
  it("grants inside six hours without extending the window, refuses a second later and accepts the same operation after confirmation", async () => {
    const { o } = await ready();
    const person = await makePerson(db, "window_test");
    const grant = (points: string) => body({ principalId: person.id, points });
    const first = grant("1");
    const next = grant("2");
    const until = async () => (await o.b.call("GET", "/api/admin/session")).json.proofUntil;
    await db.query("update operator_sessions set factor_at = now() - interval '5 hours 59 minutes' where operator_id = $1", [o.operatorId]);
    const end = await until();
    expect(typeof end).toBe("string");
    expect((await post(o.b, "account.grant", first)).status).toBe(200);
    expect(await until()).toBe(end);
    await db.query("update operator_sessions set factor_at = now() - interval '6 hours 1 second' where operator_id = $1", [o.operatorId]);
    expect(await post(o.b, "account.grant", next)).toMatchObject({ status: 403, json: { error: "proof_required" } });
    expect(await post(o.b, "account.grant", first)).toMatchObject({ status: 200, json: { replayed: true } });
    expect(await balance(person.id)).toBe(micro(1));
    expect((await o.prove()).status).toBe(200);
    expect((await post(o.b, "account.grant", next)).status).toBe(200);
    expect(await balance(person.id)).toBe(micro(3));
    expect(await ledger(person.id)).toHaveLength(2);
  });

  it("refuses with §3's sentences — no link, the operator's own account, an Agent, a bad amount, no ceiling, past the ceiling — and changes nothing", async () => {
    const o = await enrolledOwner(app, db);
    const mika = await makePerson(db, "mika_grant");
    const me = await makePerson(db, "me_grant");
    const grant = (input: Record<string, unknown>) => send(o, "account.grant", body(input));

    expect(await grant({ principalId: mika.id, points: "500" })).toMatchObject({ status: 403, json: { error: "link_required", message: expect.stringContaining("关联") } });
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [o.operatorId, me.id]);
    expect(await grant({ principalId: me.id, points: "500" })).toMatchObject({ status: 403, json: { error: "own_account", message: "不能给你自己的账号发放点数" } });
    // The same person, the id in another spelling: still the operator's own.
    expect(await grant({ principalId: me.id.toUpperCase(), points: "500" })).toMatchObject({ status: 403, json: { error: "own_account" } });
    const agent = (await db.query<{ id: string }>("insert into principals (kind, handle, display_name, owner_id) values ('agent', 'mika_bot', 'Bot', $1) returning id", [mika.id])).rows[0]!;
    expect(await grant({ principalId: agent.id, points: "500" })).toMatchObject({ status: 409, json: { error: "not_a_person", message: "这是一个 Agent，点数只能发给人" } });
    expect(await grant({ principalId: randomUUID(), points: "500" })).toMatchObject({ status: 404, json: { error: "not_found" } });
    for (const points of ["0", "0.000000", "-5", "+5", "1.0000001", "abc", "1e3", "", " 5", "1234567890123"]) {
      expect([points, await grant({ principalId: mika.id, points })]).toMatchObject([points, { status: 400, json: { error: "invalid_points", message: "点数要大于 0，最多 6 位小数" } }]);
    }
    // The owner role has no number yet: it cannot grant.
    expect(await grant({ principalId: mika.id, points: "1" })).toMatchObject({ status: 409, json: { error: "over_ceiling", left: "0", message: "这个数超过了今天还能发放的 0 点" } });
    await db.query("update operator_sessions set factor_at = now() - interval '6 hours' where operator_id = $1", [o.operatorId]);
    expect(await post(o.b, "account.grant", body({ principalId: mika.id, points: "1" }))).toMatchObject({ status: 403, json: { error: "proof_required", message: "距离上次确认身份已超过 6 小时，请重新输入密码和验证码" } });

    expect(await ledger(mika.id)).toEqual([]);
    expect(await ledger(me.id)).toEqual([]);
    // Each refusal is a row with its code only.
    for (const r of await audit()) expect(r).toMatchObject({ target_ids: [], reason_category: null, case_ref: null, fields: {} });
  });

  it("refuses a person an operator disabled (停用账号) with §3's sentence, the ceiling untouched; after a restore the same grant goes through", async () => {
    const { o } = await ready(1000);
    const mika = await makePerson(db, "mika_off");
    await db.query("update principals set disabled_at = now() where id = $1", [mika.id]);
    expect(await send(o, "account.grant", body({ principalId: mika.id, points: "5" }))).toMatchObject({ status: 409, json: { error: "account_disabled", message: "这个账号已停用，不能发放" } });
    expect(await ledger(mika.id)).toEqual([]);
    expect(await issued()).toBe("0");
    expect((await audit()).at(-1)).toMatchObject({ outcome: "account_disabled", target_ids: [], fields: {} });
    await db.query("update principals set disabled_at = null where id = $1", [mika.id]);
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "5" }))).status).toBe(200);
  });

  it("grants: one ledger entry naming its audit row; §3's receipt; the audit's declared fields; the ceiling charged, and past it refused with what is left", async () => {
    const { o } = await ready(1000);
    const mika = await makePerson(db, "mika_paid");
    const b = body({ principalId: mika.id, points: "500" });
    const r = await send(o, "account.grant", b);
    expect(r.status).toBe(200);
    const day = (await ceilingToday(db, "owner")).day;
    const [entry] = await ledger(mika.id);
    expect(entry).toEqual({ id: expect.any(String), delta: micro(500), reason: "grant", audit_id: r.json.receipt.auditId, reverses_id: null });
    expect(r.json.receipt.result).toEqual({
      principalId: mika.id,
      handle: mika.handle,
      points: "500",
      balance: "500",
      ledgerId: entry!.id,
      day,
      message: `已发放 500 点 · @${mika.handle} 现在有 500 点 · 操作号 ${b.operationId.slice(0, 4)}…`,
    });
    const row = (await audit()).find((a) => a.outcome === "ok")!;
    expect(row).toMatchObject({
      operation_id: b.operationId,
      command: "account.grant",
      target_ids: [`principal:${mika.id}`, `ledger:${entry!.id}`],
      reason_category: "trial",
      case_ref: "R-1205-3",
      fields: { ledgerId: entry!.id, amountMicro: micro(500), balanceBeforeMicro: "0", balanceAfterMicro: micro(500), day },
    });
    expect(await balance(mika.id)).toBe(micro(500));
    expect(await issued()).toBe(micro(500));

    // 500.5 more would pass the day's 1000: refused, saying what is left; nothing moves.
    expect(await send(o, "account.grant", body({ principalId: mika.id, points: "500.5" }))).toMatchObject({
      status: 409,
      json: { error: "over_ceiling", left: "500", message: "这个数超过了今天还能发放的 500 点" },
    });
    expect(await issued()).toBe(micro(500));
    // Exactly what is left: granted; the day is full.
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "500" }))).status).toBe(200);
    expect(await ceilingToday(db, "owner")).toMatchObject({ issuedMicro: 1000n * P, leftMicro: 0n });
    expect(await balance(mika.id)).toBe(await ledgerSum(mika.id));
    expect(await reconcile(db)).toEqual({ ledgerWithoutAudit: [], auditWithoutLedger: [], balanceMismatch: [], hashMismatch: [], operationWithoutAudit: [] });
  });

  it("the effect, the ceiling's charge and the audit row commit together or not at all", async () => {
    const { o } = await ready(1000);
    const mika = await makePerson(db, "mika_rollback");
    const b = body({ principalId: mika.id, points: "300" });
    await db.query("alter table admin_audit add constraint test_refuse_ok check (outcome <> 'ok') not valid");
    try {
      expect((await send(o, "account.grant", b)).status).toBe(500);
    } finally {
      await db.query("alter table admin_audit drop constraint test_refuse_ok");
    }
    expect(await ledger(mika.id)).toEqual([]);
    expect(await balance(mika.id)).toBe("0");
    expect(await issued()).toBe("0");
    expect((await db.query("select count(*)::int as n from admin_operations")).rows[0].n).toBe(0);
  });

  it("every role without the permission is refused, for each money command", async () => {
    const { o } = await ready();
    const mika = await makePerson(db, "mika_roles");
    for (const role of ROLES.filter((r) => r !== "owner")) {
      await db.query("update operators set role = $2 where id = $1", [o.operatorId, role]);
      for (const [command, input] of [
        ["account.grant", { principalId: mika.id, points: "1" }],
        ["account.takeBack", { principalId: mika.id, points: "1" }],
        ["account.reverse", { principalId: mika.id, entryId: "1" }],
      ] as const) {
        expect([role, command, (await post(o.b, command, body(input))).json]).toEqual([role, command, { error: "forbidden" }]);
      }
    }
    expect(await ledger(mika.id)).toEqual([]);
  });
});

describe("release gate 3: a lost response retried pays once", () => {
  it("the same operation sent again answers the same receipt; a concurrent pair with one id pays once; the ceiling is charged once", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_gate3");
    const b = body({ principalId: mika.id, points: "500" });
    const first = await post(o.b, "account.grant", b);
    expect(first.status).toBe(200);
    // The answer was lost; the dialog sends the very same request again (「发出去了没有还不确定，正在核对……」).
    const again = await post(o.b, "account.grant", b);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ receipt: first.json.receipt, replayed: true });
    const third = await post(o.b, "account.grant", b);
    expect(third.json.receipt).toEqual(first.json.receipt);
    expect((await ledger(mika.id)).length).toBe(1);
    expect(await balance(mika.id)).toBe(micro(500));
    expect(await issued()).toBe(micro(500));

    // Two copies of one request at once: one effect, one receipt twice.
    const pair = body({ principalId: mika.id, points: "200" });
    const [x, y] = await Promise.all([post(o.b, "account.grant", pair), post(o.b, "account.grant", pair)]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(x.json.receipt).toEqual(y.json.receipt);
    expect([x.json.replayed, y.json.replayed].sort()).toEqual([false, true]);
    expect((await ledger(mika.id)).length).toBe(2);
    expect(await balance(mika.id)).toBe(micro(700));
    expect(await issued()).toBe(micro(700));
    expect((await audit()).filter((r) => r.outcome === "ok")).toHaveLength(2);
    // The same id with another amount (a retry that is not one): refused, nothing more paid.
    expect(await post(o.b, "account.grant", { ...b, input: { principalId: mika.id, points: "5000" } })).toMatchObject({ status: 409, json: { error: "operation_mismatch" } });
    expect(await balance(mika.id)).toBe(micro(700));
  });
});

describe("account.takeBack (收回点数): bounded by the unreserved balance", () => {
  it("a take-back waiting behind settlement reads the balance settlement left: what it charged and released counts, the other running call keeps its whole promise", async () => {
    const { o } = await ready(10_000);
    const { id } = await makePerson(db, "settling");
    expect((await send(o, "account.grant", body({ principalId: id, points: "100" }))).status).toBe(200);
    const run = await runningReply(id, 20);
    const other = await runningReply(id, 30);
    await db.query("update agent_runs set input_micro_per_token = 1000, output_micro_per_token = 1000 where id = $1", [run]);
    // Settlement charges 10 of the 20 held and lets the rest go. Read after it: 90 in the balance, 30 still promised, so 60 can be
    // taken back. Read before it (100 less 20 and 30 held): 50. Asking for 55 tells the two apart: held settlement's transaction
    // open until the real dispatch waits behind its account lock, the take-back must be the fresh read's 200, never a stale 409.
    const b = body({ principalId: id, points: "55" });
    const { request, waited, paid } = await db.tx(async (t) => {
      const pid = await backendPid(t);
      const paid = await settle(t, app.deps.config, run, null, { inputChars: 10_000, outputChars: 0 }, "done", new Date(), { log: app.log });
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
      const request = post(o.b, "account.takeBack", b);
      return { request, waited: await waitersBehind(db, pid), paid };
    });
    const taken = await request;
    expect(waited).toBe(true);
    expect(paid.balanceMicro).toBe(10n * P);
    expect(taken.status).toBe(200);
    expect(await balance(id)).toBe(micro(35));
    expect(await ledgerSum(id)).toBe(micro(35));
    expect((await db.query("select hold_micro::text as held from agent_runs where id = $1", [other])).rows).toEqual([{ held: micro(30) }]);
  });

  it("refuses beyond what running replies leave, with §3's sentence; takes back within it; a free-tier reply within today's allowance holds nothing of the balance", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_take");
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "100" }))).status).toBe(200);
    const issuedBefore = await issued();
    const run = await runningReply(mika.id, 30);
    expect(await send(o, "account.takeBack", body({ principalId: mika.id, points: "70.000001" }))).toMatchObject({
      status: 409,
      json: { error: "over_unreserved", n: "70", message: "现在最多能收回 70 点，其余已被正在进行的回复占用" },
    });
    expect(await balance(mika.id)).toBe(micro(100));
    // A free-tier reply is promised the allowance first: within it, it holds nothing of the balance; past it, the rest.
    const allowance = app.deps.config.freeDailyMicro;
    const free = await runningReply(mika.id, allowance + 20n * P, "free");
    expect((await send(o, "account.takeBack", body({ principalId: mika.id, points: "51" }))).json).toMatchObject({ error: "over_unreserved", n: "50" });
    await db.query("update agent_runs set hold_micro = $2 where id = $1", [free, allowance.toString()]);
    const b = body({ principalId: mika.id, points: "30" });
    const r = await send(o, "account.takeBack", b);
    expect(r.status).toBe(200);
    expect(r.json.receipt.result.message).toBe(`已收回 30 点 · @${mika.handle} 现在有 70 点 · 操作号 ${b.operationId.slice(0, 4)}…`);
    const entry = (await ledger(mika.id)).at(-1)!;
    expect(entry).toMatchObject({ delta: `-${micro(30)}`, reason: "adjust", audit_id: r.json.receipt.auditId });
    expect((await audit()).at(-1)!.fields).toMatchObject({ ledgerId: entry.id, amountMicro: `-${micro(30)}`, balanceBeforeMicro: micro(100), balanceAfterMicro: micro(70) });
    // A take-back issues nothing: the ceiling is as it was.
    expect(await issued()).toBe(issuedBefore);
    // The running reply settles what it held: the balance never goes below what was promised.
    await spend(mika.id, 30, run);
    expect(await balance(mika.id)).toBe(micro(40));
    expect(await balance(mika.id)).toBe(await ledgerSum(mika.id));
  });
});

describe("release gate 4: a concurrent grant and spend stays consistent", () => {
  it("a grant among spends at once: the ledger sums to the balance, every audited grant has its entry and every manual entry its audit row", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_gate4");
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "100" }))).status).toBe(200);
    const b = body({ principalId: mika.id, points: "250" });
    const results = await Promise.all([post(o.b, "account.grant", b), spend(mika.id, 10), spend(mika.id, 20), spend(mika.id, 5), spend(mika.id, 15)]);
    expect((results[0] as { status: number }).status).toBe(200);
    expect(await balance(mika.id)).toBe(micro(300));
    expect(await ledgerSum(mika.id)).toBe(micro(300));
    expect(await reconcile(db)).toEqual({ ledgerWithoutAudit: [], auditWithoutLedger: [], balanceMismatch: [], hashMismatch: [], operationWithoutAudit: [] });
  });

  it("a take-back racing the reply that holds part of the balance: whichever commits first, the take-back stays within the unreserved balance and the balance never goes below 0", async () => {
    const { o } = await ready(10_000);
    for (let round = 0; round < 3; round++) {
      const mika = await makePerson(db, `mika_race_${round}`);
      expect((await send(o, "account.grant", body({ principalId: mika.id, points: "100" }))).status).toBe(200);
      const run = await runningReply(mika.id, 30);
      const b = body({ principalId: mika.id, points: "70" });
      const [taken] = await Promise.all([post(o.b, "account.takeBack", b), spend(mika.id, 30, run)]);
      expect(taken.status).toBe(200);
      expect(await balance(mika.id)).toBe("0");
      expect(await ledgerSum(mika.id)).toBe("0");
      // Nothing more can go: the take-back of 1 more is refused at 0.
      expect((await send(o, "account.takeBack", body({ principalId: mika.id, points: "1" }))).json).toMatchObject({ error: "over_unreserved", n: "0" });
    }
    expect((await reconcile(db)).balanceMismatch).toEqual([]);
    expect((await reconcile(db)).ledgerWithoutAudit).toEqual([]);
  });
});

describe("account.reverse (撤销这笔)", () => {
  it("reverses a grant once, exactly; never usage, an unaudited entry, a reversal or another person's entry; never refills the ceiling", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_rev");
    const other = await makePerson(db, "other_rev");
    const g = await send(o, "account.grant", body({ principalId: mika.id, points: "500" }));
    const grantId = g.json.receipt.result.ledgerId as string;
    const b = body({ principalId: mika.id, entryId: grantId });
    const r = await send(o, "account.reverse", b);
    expect(r.status).toBe(200);
    expect(r.json.receipt.result.message).toBe(`已撤销这笔：收回 500 点 · @${mika.handle} 现在有 0 点 · 操作号 ${b.operationId.slice(0, 4)}…`);
    const rev = (await ledger(mika.id)).at(-1)!;
    expect(rev).toEqual({ id: r.json.receipt.result.ledgerId, delta: `-${micro(500)}`, reason: "reverse", audit_id: r.json.receipt.auditId, reverses_id: grantId });
    expect((await audit()).at(-1)!.fields).toEqual({ ledgerId: rev.id, reversesId: grantId, amountMicro: `-${micro(500)}`, balanceBeforeMicro: micro(500), balanceAfterMicro: "0", day: (await ceilingToday(db, "owner")).day });
    // The day's issuance is not refilled by a reversal.
    expect(await issued()).toBe(micro(500));

    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: grantId }))).toMatchObject({ status: 409, json: { error: "already_reversed", message: "这一笔已经撤销过了" } });
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: rev.id }))).toMatchObject({ status: 409, json: { error: "not_reversible" } });
    // Usage, and a grant made outside the back office (no audit row): not reversible.
    await db.tx(async (t) => {
      await lockAccount(t, mika.id);
      await applyLedger(t, mika.id, -1n * P, "usage", null);
      await applyLedger(t, mika.id, 2n * P, "grant", null);
    });
    const [usage, cliGrant] = (await ledger(mika.id)).slice(-2);
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: usage!.id }))).toMatchObject({ status: 409, json: { error: "not_reversible" } });
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: cliGrant!.id }))).toMatchObject({ status: 409, json: { error: "not_reversible" } });
    // Another person's entry, named under this person: not found.
    const og = await send(o, "account.grant", body({ principalId: other.id, points: "5" }));
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: og.json.receipt.result.ledgerId }))).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: "999999999" }))).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(await balance(mika.id)).toBe(await ledgerSum(mika.id));
  });

  it("a grant partly used: the rest is taken back and the receipt says what stayed; all of it used: refused at 0; a take-back's reversal gives it back whole, charged to the ceiling", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_part");
    const g = await send(o, "account.grant", body({ principalId: mika.id, points: "500" }));
    await spend(mika.id, 100);
    const b = body({ principalId: mika.id, entryId: g.json.receipt.result.ledgerId });
    const r = await send(o, "account.reverse", b);
    expect(r.status).toBe(200);
    expect(r.json.receipt.result.message).toBe(`已撤销这笔：收回 400 点（另有 100 点已被用掉或正被占用，没有收回） · @${mika.handle} 现在有 0 点 · 操作号 ${b.operationId.slice(0, 4)}…`);
    expect(await balance(mika.id)).toBe("0");

    const g2 = await send(o, "account.grant", body({ principalId: mika.id, points: "50" }));
    await spend(mika.id, 50);
    expect(await send(o, "account.reverse", body({ principalId: mika.id, entryId: g2.json.receipt.result.ledgerId }))).toMatchObject({
      status: 409,
      json: { error: "grant_spent", message: "这笔点数已经用掉或正在被使用，没有剩下可以收回的；要收回其他点数，请用“收回点数”" },
    });

    await send(o, "account.grant", body({ principalId: mika.id, points: "100" }));
    const tb = await send(o, "account.takeBack", body({ principalId: mika.id, points: "30" }));
    const before = await issued();
    const back = await send(o, "account.reverse", body({ principalId: mika.id, entryId: tb.json.receipt.result.ledgerId }));
    expect(back.status).toBe(200);
    expect(back.json.receipt.result.message).toMatch(/^已撤销这笔：退回 30 点 · @/);
    expect(await balance(mika.id)).toBe(micro(100));
    expect(BigInt(await issued()) - BigInt(before)).toBe(30n * P);
    expect(await balance(mika.id)).toBe(await ledgerSum(mika.id));
  });

  it("a concurrent double reversal from two sessions: one reverses, the other is refused; one reversal entry", async () => {
    const { o } = await ready(10_000);
    const mika = await makePerson(db, "mika_double");
    const g = await send(o, "account.grant", body({ principalId: mika.id, points: "500" }));
    const entryId = g.json.receipt.result.ledgerId as string;
    // A second signed-in session of the same owner (another tab, another device).
    const second = new Browser(() => app, ADMIN_ORIGIN);
    const a = body({ principalId: mika.id, entryId });
    const c = body({ principalId: mika.id, entryId });
    await proveIn(second, o.uri);
    const [x, y] = await Promise.all([post(o.b, "account.reverse", a), post(second, "account.reverse", c)]);
    expect([x.status, y.status].sort()).toEqual([200, 409]);
    expect([x.json.error, y.json.error].filter(Boolean)).toEqual(["already_reversed"]);
    expect((await ledger(mika.id)).filter((e) => e.reason === "reverse")).toHaveLength(1);
    expect(await balance(mika.id)).toBe("0");
    expect(await balance(mika.id)).toBe(await ledgerSum(mika.id));
  });
});

describe("the ceiling per role and UTC day", () => {
  it("a new UTC day starts from nothing with the role's number carried over; none means the role cannot grant; setting it is maintenance, audited", async () => {
    const { o } = await ready(100);
    const mika = await makePerson(db, "mika_day");
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "100" }))).status).toBe(200);
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "1" }))).json).toMatchObject({ error: "over_ceiling", left: "0" });
    // Today becomes yesterday: the new day's row takes the number (100) and has issued nothing.
    await db.query("update role_day_ceilings set day = day - 1");
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "1" }))).status).toBe(200);
    expect(await ceilingToday(db, "owner")).toMatchObject({ issuedMicro: 1n * P, ceilingMicro: 100n * P, leftMicro: 99n * P });
    // None: the role cannot grant, whatever it issued.
    const set = await setCeiling(db, "owner", null);
    expect((await send(o, "account.grant", body({ principalId: mika.id, points: "1" }))).json).toMatchObject({ error: "over_ceiling", left: "0" });
    const rows = (await db.query("select actor, command, target_ids, fields from admin_audit where command = 'ceiling.set' order by id")).rows;
    expect(rows.at(-1)).toEqual({ actor: "maintenance", command: "ceiling.set", target_ids: ["role:owner"], fields: { ceilingMicro: null, day: set.day } });
    expect(rows[0]).toMatchObject({ fields: { ceilingMicro: micro(100) } });
  });

  it("the maintenance command ceiling:set sets a role's number (or none) through setCeiling, prints its audit row as the witness, and refuses a bad argument before the database", async () => {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    const env = { ...process.env, DATABASE_URL: testDatabaseUrl(), APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000", ...ADMIN_ENV };
    const run = async (args: string[], over: Record<string, string> = {}) => {
      try {
        const { stdout, stderr } = await promisify(execFile)(process.execPath, [tsx, "src/cli.ts", "ceiling:set", ...args], { cwd, env: { ...env, ...over } });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };
    const set = await run(["--role", "owner", "--points", "250.5"]);
    expect(set.code).toBe(0);
    expect(await ceilingToday(db, "owner")).toMatchObject({ ceilingMicro: 250_500_000n });
    const stored = (await db.query<{ hash: string; fields: unknown }>("select hash, fields from admin_audit where command = 'ceiling.set' order by id")).rows;
    expect(stored).toHaveLength(1);
    expect(stored[0]!.fields).toMatchObject({ ceilingMicro: "250500000" });
    const witnessed = set.stdout.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { metric: string; audit: { actor: string; command: string; hash: string } });
    expect(witnessed.map((w) => [w.metric, w.audit.actor, w.audit.command, w.audit.hash])).toEqual([["admin_audit", "maintenance", "ceiling.set", stored[0]!.hash]]);
    expect(set.stdout).toMatch(/owner.*250\.5/);

    const none = await run(["--role", "finance", "--none"]);
    expect(none.code).toBe(0);
    expect(await ceilingToday(db, "finance")).toMatchObject({ ceilingMicro: null });

    // Refused before the database is touched (an unreachable one would fail otherwise with a connection error).
    const nowhere = { DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:1/none" };
    for (const args of [["--points", "1"], ["--role", "nobody", "--points", "1"], ["--role", "owner"], ["--role", "owner", "--points", "1", "--none"], ["--role", "owner", "--points", "-1"], ["--role", "owner", "--points", "1.0000001"]]) {
      const r = await run(args, nowhere);
      expect([args.join(" "), r.code === 0, /ECONNREFUSED|connect/i.test(r.stderr)]).toEqual([args.join(" "), false, false]);
    }
    expect((await db.query("select count(*)::int as n from admin_audit where command = 'ceiling.set'")).rows[0].n).toBe(2);
  }, 120_000);
});

describe("the personal-account link", () => {
  /** The token of the newest link mailed to `email`. */
  const linkToken = async (email: string) => {
    const { rows } = await db.query<{ body: string }>("select body from mail_outbox where recipient = $1 and kind = 'operator_setup' order by id desc limit 1", [email]);
    const link = /https?:\/\/\S+/.exec(rows[0]?.body ?? "")?.[0];
    expect(link?.startsWith(`${ADMIN_ORIGIN}/link-account?token=`)).toBe(true);
    return new URL(link!).searchParams.get("token")!;
  };

  it("mails a one-time link to the person's verified address; only the asking operator's session with that token confirms it; once linked it stays", async () => {
    const o = await enrolledOwner(app, db);
    const me = await makePerson(db, "me_link");
    const asked = await post(o.b, "operator.linkAccount", body({ principalId: me.id }, { reasonCategory: "other" }));
    expect(asked.status).toBe(200);
    expect(asked.json.receipt.result).toMatchObject({ principalId: me.id, handle: me.handle, message: expect.stringContaining(`@${me.handle}`) });
    const token = await linkToken(me.email);
    // The token is never in the receipt, the audit or the operation's row.
    expect(JSON.stringify(asked.json)).not.toContain(token);
    expect(JSON.stringify(await audit())).not.toContain(token);
    expect(JSON.stringify((await db.query("select * from admin_operations")).rows)).not.toContain(token);

    expect(await post(o.b, "operator.confirmLink", body({ token: "x".repeat(43) }, { reasonCategory: "other" }))).toMatchObject({ status: 409, json: { error: "link_invalid", message: "这个确认链接无效或已过期，请重新发起关联" } });
    const done = await post(o.b, "operator.confirmLink", body({ token }, { reasonCategory: "other" }));
    expect(done.status).toBe(200);
    expect(done.json.receipt.result).toEqual({ principalId: me.id, handle: me.handle, message: `已关联你的个人账号 @${me.handle}` });
    expect((await db.query("select linked_principal_id, link_confirmed_at is not null as confirmed from operators where id = $1", [o.operatorId])).rows[0]).toEqual({ linked_principal_id: me.id, confirmed: true });
    expect(await post(o.b, "operator.confirmLink", body({ token }, { reasonCategory: "other" }))).toMatchObject({ status: 409, json: { error: "link_invalid" } });
    expect(await post(o.b, "operator.linkAccount", body({ principalId: me.id }, { reasonCategory: "other" }))).toMatchObject({ status: 409, json: { error: "already_linked" } });
    // Linked: the operator's own account is now refused a grant.
    await setCeiling(db, "owner", 100n * P);
    expect((await send(o, "account.grant", body({ principalId: me.id, points: "1" }))).json).toMatchObject({ error: "own_account" });
  });

  it("refuses an Agent, an address not verified, and an expired link", async () => {
    const o = await enrolledOwner(app, db);
    const me = await makePerson(db, "me_link2");
    const agent = (await db.query<{ id: string }>("insert into principals (kind, handle, display_name, owner_id) values ('agent', 'me_bot', 'Bot', $1) returning id", [me.id])).rows[0]!;
    expect(await post(o.b, "operator.linkAccount", body({ principalId: agent.id }))).toMatchObject({ status: 409, json: { error: "not_a_person" } });
    await db.query(`update public."user" set "emailVerified" = false where id = (select auth_user_id from principals where id = $1)`, [me.id]);
    expect(await post(o.b, "operator.linkAccount", body({ principalId: me.id }))).toMatchObject({ status: 409, json: { error: "no_verified_address" } });
    await db.query(`update public."user" set "emailVerified" = true where id = (select auth_user_id from principals where id = $1)`, [me.id]);
    expect((await post(o.b, "operator.linkAccount", body({ principalId: me.id }))).status).toBe(200);
    const token = await linkToken(me.email);
    await db.query("update operator_link_requests set expires_at = now() - interval '1 second'");
    expect(await post(o.b, "operator.confirmLink", body({ token }))).toMatchObject({ status: 409, json: { error: "link_invalid" } });
    expect((await db.query("select linked_principal_id from operators where id = $1", [o.operatorId])).rows[0].linked_principal_id).toBeNull();
  });
});
