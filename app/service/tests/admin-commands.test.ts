import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { auditHash, reconcile } from "../src/admin/audit.ts";
import { COMMANDS, CommandRefused, REASON_CATEGORIES, dispatch, needsProof, type Registry } from "../src/admin/commands.ts";
import { PERMISSIONS, ROLES, can } from "../src/admin/permissions.ts";
import { requireOperator } from "../src/admin/sessions.ts";
import { hashInviteCode } from "../src/auth/invites.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, Browser, OWNER_EMAIL, OWNER_PASSWORD, clearOperators, enrolledOwner, parsedLines, type Owner } from "./helpers/operators.ts";

/**
 * A3 of the back office (docs/design/2026-12-07-admin-foundation.md §2c, §2e, §2g): the dispatcher. `POST /api/admin/commands/<name>`
 * with `{operationId, input, reasonCategory, caseRef?}`; the registry's one permission per command; the operation id bound to operator,
 * command, target and validated input, with its receipt; effect + receipt + audit row in ONE transaction; a refusal as a code in a
 * small transaction of its own; the log line as outside witness; the security log for address and browser. With the two real commands,
 * `invite.create` and `invite.revoke`, end to end.
 */
const lines: string[] = [];
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV, logStream: { write: (l: string) => void lines.push(l) } });

beforeEach(async () => {
  lines.length = 0;
  await clearOperators(db);
});

/** The commands' audit rows, in the order written (not the owner's bootstrap row, which is maintenance's: tests/admin-auth.test.ts). */
const audit = async () =>
  (await db.query("select a.id::text as id, at, operation_id, actor, role, command, outcome, target_ids, reason_category, case_ref, fields, hash from admin_audit a where a.actor <> 'maintenance' order by a.id")).rows;
const invites = async () => (await db.query("select code_hash, max_uses, revoked_at, expires_at from invites order by created_at")).rows;
const witnesses = () => parsedLines(lines).filter((l) => l.metric === "admin_audit");

/** A command as the admin app sends it. */
const send = (b: Browser, name: string, body: Record<string, unknown>, headers: Record<string, string> = {}) => b.call("POST", `/api/admin/commands/${name}`, body, headers);
const createBody = (over: Record<string, unknown> = {}) => ({ operationId: randomUUID(), input: { uses: 3, ttlHours: 48 }, reasonCategory: "trial", caseRef: "R-1205-3", ...over });

/** The audit row's exact field list (§2e): the common fields, the reason category and case reference, the declared fields, the hash. */
const AUDIT_COLUMNS = ["id", "at", "operation_id", "actor", "role", "command", "outcome", "target_ids", "reason_category", "case_ref", "fields", "hash"];

describe("the registry: one entry per named command", () => {
  /** A valid input of each command (the strictness check adds one unknown field to it). */
  const SAMPLE: Record<string, Record<string, unknown>> = {
    "invite.create": { uses: 1, ttlHours: 1 },
    "invite.revoke": { prefix: "abcdef" },
    // (B3: the person's disable and restore, tests/admin-person-disable.test.ts; B4: the report queue, tests/admin-reports.test.ts.)
    "person.disable": { personId: randomUUID() },
    "person.restore": { personId: randomUUID() },
    "agent.disable": { reportId: randomUUID() },
    "agent.enable": { agentId: randomUUID() },
    "report.dismiss": { reportId: randomUUID() },
    "report.material": { reportId: randomUUID() },
    // (A message report's 移除这条消息, migration 150: tests/content-reports.test.ts.)
    "message.hide": { reportId: randomUUID() },
    "account.grant": { principalId: randomUUID(), points: "5" },
    "account.takeBack": { principalId: randomUUID(), points: "5" },
    "account.reverse": { principalId: randomUUID(), entryId: "12" },
    "operator.linkAccount": { principalId: randomUUID() },
    "operator.confirmLink": { token: "x".repeat(43) },
    // (外部服务: the site's keys for outside services, tests/admin-secrets.test.ts.)
    "secret.set": { slot: "chat_models:SITE_MODEL_KEY", value: "not-a-real-key" },
    "secret.clear": { slot: "judge:judge.example.test" },
    "secret.test": { slot: "image" },
    // (供应商 and 模型与功能: tests/admin-site.test.ts.)
    "connection.save": { trialId: randomUUID(), expected: null, models: [{ model: "m-1", tier: "free", audience: "all" }] },
    "connection.key": { connection: randomUUID(), trialId: randomUUID(), expected: 1 },
    "connection.moveIn": { route: "0123456789abcdef", expected: "1" },
    "connection.retire": { connection: randomUUID(), expected: null },
    "site.publish": { expected: null, models: [{ id: "vendor/model", audience: "no_new" }] },
    "site.restore": { expected: "2", version: "0" },
    // (每日额度: the free points a day, others' daily part, memory's daily amount, the search and picture prices, tests/admin-site-numbers.test.ts.)
    "siteNumber.set": { name: "freeDaily", expected: null, day: "2026-12-16", value: 300_000_000 },
    "siteNumber.clear": { name: "searchPrice", expected: { value: 7_000_000 }, day: "2026-12-16", action: "restore" },
  };
  it("declares exactly its named commands, each with one known permission, a danger level, a strict schema and its audit fields", () => {
    expect(Object.keys(COMMANDS).sort()).toEqual(Object.keys(SAMPLE).sort());
    for (const [name, c] of Object.entries(COMMANDS)) {
      expect(c.name).toBe(name);
      expect(PERMISSIONS).toContain(c.permission);
      expect(["normal", "money", "stops-someone", "site-key"]).toContain(c.danger);
      // Strict: an unknown field is refused.
      expect(c.input.safeParse(SAMPLE[name]).success).toBe(true);
      expect(c.input.safeParse({ ...SAMPLE[name], extra: 1 }).success).toBe(false);
      for (const kind of Object.values(c.audit)) expect(["int", "id", "micro", "day", "bool"]).toContain(kind);
      for (const r of c.reasons) expect(REASON_CATEGORIES).toContain(r);
    }
    expect(COMMANDS["invite.create"]).toMatchObject({ permission: "invites.manage", danger: "normal" });
    expect(COMMANDS["invite.revoke"]).toMatchObject({ permission: "invites.manage", danger: "normal" });
    // The site's vendors and models: the owner's, password and code once per 15 minutes on those pages (`proofWindow`).
    for (const name of ["connection.save", "connection.key", "connection.moveIn", "connection.retire"]) expect(COMMANDS[name]).toMatchObject({ permission: "site.secrets", danger: "site-key", proofWindow: true });
    for (const name of ["site.publish", "site.restore"]) expect(COMMANDS[name]).toMatchObject({ permission: "site.models", danger: "money", proofWindow: true });
    // Money (§2d): one permission per consequence, each needing a factor proof.
    expect(COMMANDS["account.grant"]).toMatchObject({ permission: "points.grant", danger: "money" });
    expect(COMMANDS["account.takeBack"]).toMatchObject({ permission: "points.takeBack", danger: "money" });
    expect(COMMANDS["account.reverse"]).toMatchObject({ permission: "points.reverse", danger: "money" });
    // What people get each day and what a search and a picture cost (每日额度): the owner's, with a fresh proof.
    expect(COMMANDS["siteNumber.set"]).toMatchObject({ permission: "site.numbers", danger: "money" });
    expect(COMMANDS["siteNumber.clear"]).toMatchObject({ permission: "site.numbers", danger: "money" });
  });

  it("asks for a fresh proof wherever the page's dialog does: every danger but normal, and the ordinary decisions about a person or a report and the opening of a report's material (`proof`)", () => {
    expect(Object.keys(COMMANDS).filter((name) => !needsProof(COMMANDS[name]!)).sort()).toEqual(["invite.create", "invite.revoke", "operator.confirmLink", "operator.linkAccount", "secret.test"]);
    for (const name of ["person.restore", "agent.enable", "report.dismiss", "report.material"]) expect(COMMANDS[name]).toMatchObject({ danger: "normal", proof: true });
    // (`proof` is for an ordinary command alone: a dangerous one needs its proof already.)
    for (const c of Object.values(COMMANDS)) if (c.proof !== undefined) expect([c.name, c.danger]).toEqual([c.name, "normal"]);
  });

  // Take the actual route for every entry, even one whose effect normally needs a live outside service. Stand in for just that
  // effect, with something to hand back once, so a refusal cannot pass for want of a real target and even an ordinary command
  // can catch an early answer. Read the row from OUTSIDE the transaction at the first opportunity after commit. Checking the
  // database only after the answer came back would also pass if the answer had gone first and the audit caught up afterwards.
  for (const [name, command] of Object.entries(COMMANDS)) {
    it(`${name} checks the permission and the proof it asks for and commits its audit row before handing anything out`, async () => {
      const owner = await enrolledOwner(app, db);
      const body = { operationId: randomUUID(), input: SAMPLE[name]!, reasonCategory: command.reasons[0]! };
      const events: string[] = [];
      const values = { int: 1, id: "test", micro: "1", day: "2026-12-12", bool: true };
      const fields = Object.fromEntries(Object.entries(command.audit).map(([key, kind]) => [key, values[kind]]));
      let committed: string | undefined;
      const effect = vi.spyOn(command, "run").mockImplementation(async (_t, ctx) => {
        events.push("effect");
        ctx.afterCommit(async () => {
          const { rows } = await db.query<{ id: string }>(
            `select a.id::text from admin_operations o join admin_audit a on a.id = o.audit_id
              where o.id = $1 and a.operation_id = o.id and a.command = $2 and a.actor = $3 and a.outcome = 'ok'
                and o.receipt is not null`,
            [body.operationId, name, owner.operatorId],
          );
          committed = rows[0]?.id;
          if (committed) events.push("committed");
        });
        return { targetIds: [], fields, result: {}, once: { code: randomUUID() } };
      });
      try {
        // Use the same operation throughout. Neither a permission refusal nor a missing proof may leave a receipt that the next
        // request could pick up instead of running the command. The role is the operator's CURRENT role, even on the old cookie.
        const refused = async (role: string, code: string) => {
          const r = await send(owner.b, name, body);
          expect([r.status, r.json.error, !!r.json.receipt, !!r.json.once]).toEqual([403, code, false, false]);
          expect((await audit()).at(-1)).toMatchObject({ operation_id: body.operationId, actor: owner.operatorId, role, command: name, outcome: code, fields: {}, target_ids: [] });
          expect((await db.query("select 1 from admin_operations where id = $1", [body.operationId])).rowCount).toBe(0);
          expect(events).toEqual([]);
        };
        for (const role of ROLES.filter((r) => !can(r, command.permission))) {
          await db.query("update operators set role = $2 where id = $1", [owner.operatorId, role]);
          await refused(role, "forbidden");
        }
        await db.query("update operators set role = 'owner' where id = $1", [owner.operatorId]);
        // (The pages of the site's models take the session's last proof within 15 minutes — the enrolment's, here: past it, they ask.)
        if (command.proofWindow) await db.query("update operator_sessions set factor_at = now() - interval '16 minutes' where operator_id = $1", [owner.operatorId]);
        if (needsProof(command)) {
          await refused("owner", "proof_required");
          expect((await owner.prove({ command: name, ...body })).status).toBe(200);
        }
        const r = await send(owner.b, name, body);
        events.push("answer");
        expect(events).toEqual(["effect", "committed", "answer"]);
        expect([r.status, r.json.receipt?.auditId === committed, !!r.json.once?.code]).toEqual([200, true, true]);
      } finally {
        effect.mockRestore();
      }
    });
  }
});

describe("invite.create", () => {
  it("an operation id in upper case is the same operation: stored, hashed, witnessed and replayed in the database's spelling (no false alarm in the reconciliation)", async () => {
    const owner = await enrolledOwner(app, db);
    const body = createBody();
    const loud = { ...body, operationId: body.operationId.toUpperCase() };
    const r = await send(owner.b, "invite.create", loud);
    expect(r.status).toBe(200);
    expect(r.json.receipt.operationId).toBe(body.operationId);
    expect((await reconcile(db)).hashMismatch).toEqual([]);
    expect(witnesses().at(-1)!.audit.operationId).toBe(body.operationId);
    // The same operation in the other spelling: its receipt, not a second invite.
    expect(await send(owner.b, "invite.create", body)).toMatchObject({ status: 200, json: { replayed: true } });
    expect(await invites()).toHaveLength(1);
  });

  it("the owner: one invite, the code returned ONCE beside the receipt, never in the receipt, the audit row or the log; exact audit fields; the witness line equals the row", async () => {
    const owner = await enrolledOwner(app, db);
    const body = createBody();
    const r = await send(owner.b, "invite.create", body, { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" });
    expect(r.status).toBe(200);
    const code: string = r.json.once.code;
    expect(code).toMatch(/^[A-Za-z0-9_-]{20}$/);
    const hash = hashInviteCode(code);
    const prefix = hash.slice(0, 8);
    expect(r.json.replayed).toBe(false);
    expect(r.json.receipt).toMatchObject({ operationId: body.operationId, command: "invite.create", result: { hashPrefix: prefix, uses: 0, maxUses: 3 } });
    expect(Date.parse(r.json.receipt.result.expiresAt) - Date.now()).toBeGreaterThan(47 * 3600_000);
    expect(JSON.stringify(r.json.receipt)).not.toContain(code);
    expect(JSON.stringify(r.json.receipt)).not.toContain(hash);
    expect(await invites()).toHaveLength(1);
    expect((await invites())[0]).toMatchObject({ code_hash: hash, max_uses: 3, revoked_at: null });

    const rows = await audit();
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!)).toEqual(AUDIT_COLUMNS);
    const row = rows[0]!;
    expect(row).toMatchObject({
      operation_id: body.operationId,
      actor: owner.operatorId,
      role: "owner",
      command: "invite.create",
      outcome: "ok",
      target_ids: [`invite:${prefix}`],
      reason_category: "trial",
      case_ref: "R-1205-3",
      fields: { uses: 3, ttlHours: 48 },
    });
    expect(r.json.receipt.auditId).toBe(row.id);
    expect(row.hash).toBe(auditHash({ id: row.id, at: row.at, operationId: row.operation_id, actor: row.actor, role: row.role, command: row.command, outcome: row.outcome, targetIds: row.target_ids, reasonCategory: row.reason_category, caseRef: row.case_ref, fields: row.fields }));
    // Nothing of the code, the full hash or an address anywhere in the audit.
    const everything = JSON.stringify(rows);
    for (const secret of [code, hash, OWNER_EMAIL]) expect(everything).not.toContain(secret);

    // The witness: one structured line with the same fields and hash; never the code or an address.
    const w = witnesses();
    expect(w).toHaveLength(1);
    expect(w[0]!.audit).toEqual({
      id: row.id,
      at: row.at.toISOString(),
      operationId: body.operationId,
      actor: owner.operatorId,
      role: "owner",
      command: "invite.create",
      outcome: "ok",
      targetIds: [`invite:${prefix}`],
      reasonCategory: "trial",
      caseRef: "R-1205-3",
      fields: { uses: 3, ttlHours: 48 },
      hash: row.hash,
    });
    const logged = lines.join("\n");
    for (const secret of [code, hash, OWNER_EMAIL, OWNER_PASSWORD]) expect(logged).not.toContain(secret);

    // The address and the browser family go to the security log, not the audit.
    const sec = (await db.query("select event, code, operator_id, audit_id::text, ip, browser from security_log")).rows;
    expect(sec).toEqual([{ event: "command", code: "ok", operator_id: owner.operatorId, audit_id: row.id, ip: "127.0.0.1", browser: "chrome" }]);
  });

  it("the same operation id twice: one effect, the same receipt, no code the second time; with other input or by another command it is refused", async () => {
    const owner = await enrolledOwner(app, db);
    const body = createBody();
    const first = await send(owner.b, "invite.create", body);
    const second = await send(owner.b, "invite.create", body);
    expect(second.status).toBe(200);
    expect(second.json).toEqual({ receipt: first.json.receipt, replayed: true });
    expect(await invites()).toHaveLength(1);

    const other = await send(owner.b, "invite.create", { ...body, input: { uses: 4, ttlHours: 48 } });
    expect(other).toMatchObject({ status: 409, json: { error: "operation_mismatch" } });
    expect((await send(owner.b, "invite.create", { ...body, reasonCategory: "test" })).json.error).toBe("operation_mismatch");
    expect((await send(owner.b, "invite.create", { ...body, caseRef: undefined })).json.error).toBe("operation_mismatch");
    expect((await send(owner.b, "invite.revoke", { ...body, input: { prefix: "abcdef" } })).json.error).toBe("operation_mismatch");
    expect(await invites()).toHaveLength(1);
    expect((await audit()).map((r) => r.outcome)).toEqual(["ok", "replayed", "operation_mismatch", "operation_mismatch", "operation_mismatch", "operation_mismatch"]);
    // A refusal is a code only: no target, no reason, no field.
    for (const r of (await audit()).slice(2)) expect(r).toMatchObject({ operation_id: body.operationId, target_ids: [], reason_category: null, case_ref: null, fields: {} });
  });

  it("a concurrent pair with one operation id: one effect, both answers carry the same receipt", async () => {
    const owner = await enrolledOwner(app, db);
    const body = createBody();
    const [a, b] = await Promise.all([send(owner.b, "invite.create", body), send(owner.b, "invite.create", body)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json.receipt).toEqual(b.json.receipt);
    expect([a.json.replayed, b.json.replayed].sort()).toEqual([false, true]);
    expect(await invites()).toHaveLength(1);
    expect((await audit()).filter((r) => r.outcome === "ok")).toHaveLength(1);
    // A concurrent pair with two ids: two invites.
    const [c, d] = await Promise.all([send(owner.b, "invite.create", createBody()), send(owner.b, "invite.create", createBody())]);
    expect([c.status, d.status]).toEqual([200, 200]);
    expect(await invites()).toHaveLength(3);
  });

  it("each role without invites.manage is refused (403 forbidden, nothing made), and a refused row records its role and code; the permission is rechecked before a stored receipt is returned", async () => {
    const owner = await enrolledOwner(app, db);
    const kept = createBody();
    expect((await send(owner.b, "invite.create", kept)).status).toBe(200);
    for (const role of ROLES.filter((r) => r !== "owner")) {
      await db.query("update operators set role = $2 where id = $1", [owner.operatorId, role]);
      const r = await send(owner.b, "invite.create", createBody());
      expect([role, r.status, r.json]).toEqual([role, 403, { error: "forbidden" }]);
      // The stored receipt is not handed to a role that may no longer run the command.
      expect([role, (await send(owner.b, "invite.create", kept)).status]).toEqual([role, 403]);
    }
    await db.query("update operators set role = 'owner' where id = $1", [owner.operatorId]);
    expect(await invites()).toHaveLength(1);
    const refused = (await audit()).filter((r) => r.outcome === "forbidden");
    expect(refused.map((r) => r.role)).toEqual(["support", "support", "moderator", "moderator", "finance", "finance", "readonly", "readonly"]);
    for (const r of refused) expect(r).toMatchObject({ command: "invite.create", target_ids: [], fields: {}, reason_category: null, case_ref: null });
    expect(witnesses().filter((w) => w.audit.outcome === "forbidden")).toHaveLength(8);
  });

  it("refuses what the schema does not declare (unknown fields, bad values, free text in the case reference, an unknown reason) with a code row, and makes nothing", async () => {
    const owner = await enrolledOwner(app, db);
    const tries: Array<[Record<string, unknown>, string]> = [
      [createBody({ input: { uses: 1, ttlHours: 1, gift: 100 } }), "invalid_input"],
      [createBody({ input: { uses: 0, ttlHours: 1 } }), "invalid_input"],
      [createBody({ input: { uses: 1001, ttlHours: 1 } }), "invalid_input"],
      [createBody({ input: { uses: 1, ttlHours: 1.5 } }), "invalid_input"],
      [createBody({ caseRef: "please refund mika@example.com" }), "invalid_request"],
      [createBody({ caseRef: "x".repeat(33) }), "invalid_request"],
      [createBody({ reasonCategory: "because" }), "invalid_request"],
      [createBody({ note: "free text" }), "invalid_request"],
      [createBody({ operationId: "not-a-uuid" }), "invalid_request"],
    ];
    for (const [body, error] of tries) expect([JSON.stringify(body), (await send(owner.b, "invite.create", body)).json]).toEqual([JSON.stringify(body), { error }]);
    expect(await invites()).toHaveLength(0);
    const rows = await audit();
    expect(rows.map((r) => r.outcome)).toEqual(tries.map(([, e]) => e));
    expect(JSON.stringify(rows)).not.toContain("mika@example.com");
    expect(JSON.stringify(rows)).not.toContain("free text");
    // An operation id that is not one is recorded as none.
    expect(rows.at(-1)!.operation_id).toBeNull();
    // An unknown command is no audit row (its name is not ours to record): a security-log code.
    expect(await send(owner.b, "invite.createAll", createBody())).toMatchObject({ status: 404, json: { error: "unknown_command" } });
    expect((await audit()).length).toBe(tries.length);
    expect((await db.query("select code from security_log where code = 'unknown_command'")).rowCount).toBe(1);
  });

  it("no session, an enrolment-only session, a wrong Origin: refused before anything; the actor never comes from the request", async () => {
    const anonymous = new Browser(() => app);
    expect(await send(anonymous, "invite.create", createBody())).toMatchObject({ status: 401, json: { error: "unauthenticated" } });
    const owner = await enrolledOwner(app, db);
    const forged = await send(owner.b, "invite.create", { ...createBody(), actor: "maintenance", role: "owner" });
    expect(forged).toMatchObject({ status: 400, json: { error: "invalid_request" } });
    expect((await owner.b.call("POST", "/api/admin/commands/invite.create", createBody(), { origin: "http://localhost:5173" })).status).toBe(403);
    expect(await invites()).toHaveLength(0);
    expect((await db.query("select count(*)::int as n from security_log where event = 'command' and code = 'unauthenticated'")).rows[0].n).toBe(1);
  });

  it("the effect and its audit row roll back together: a failing audit write leaves no invite and no receipt", async () => {
    const owner = await enrolledOwner(app, db);
    const body = createBody();
    // The audit table refuses this one insert (a constraint the dispatcher cannot satisfy): the whole transaction goes.
    await db.query("alter table admin_audit add constraint test_refuse_ok check (outcome <> 'ok') not valid");
    try {
      const r = await send(owner.b, "invite.create", body);
      expect(r.status).toBe(500);
    } finally {
      await db.query("alter table admin_audit drop constraint test_refuse_ok");
    }
    expect(await invites()).toHaveLength(0);
    expect((await db.query("select count(*)::int as n from admin_operations")).rows[0].n).toBe(0);
    // The same id, once the table accepts it again, runs for the first time.
    const again = await send(owner.b, "invite.create", body);
    expect(again.json.replayed).toBe(false);
    expect(await invites()).toHaveLength(1);
  });
});

describe("invite.revoke", () => {
  async function made(owner: Owner): Promise<{ code: string; prefix: string }> {
    const r = await send(owner.b, "invite.create", createBody());
    return { code: r.json.once.code, prefix: hashInviteCode(r.json.once.code).slice(0, 8) };
  }

  it("the owner: revokes the one code a prefix names; the receipt and the audit carry the hash prefix, never the code; a retry returns the same receipt", async () => {
    const owner = await enrolledOwner(app, db);
    const { code, prefix } = await made(owner);
    lines.length = 0;
    const body = { operationId: randomUUID(), input: { prefix }, reasonCategory: "other" };
    const r = await send(owner.b, "invite.revoke", body);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ receipt: { operationId: body.operationId, command: "invite.revoke", at: expect.any(String), auditId: expect.any(String), result: { hashPrefix: prefix, alreadyRevoked: false } }, replayed: false });
    expect((await invites())[0].revoked_at).not.toBeNull();
    const row = (await audit()).at(-1)!;
    expect(row).toMatchObject({ operation_id: body.operationId, actor: owner.operatorId, role: "owner", command: "invite.revoke", outcome: "ok", target_ids: [`invite:${prefix}`], reason_category: "other", case_ref: null, fields: { alreadyRevoked: false } });
    expect(witnesses().map((w) => w.audit.hash)).toEqual([row.hash]);
    const retry = await send(owner.b, "invite.revoke", body);
    expect(retry.json).toEqual({ receipt: r.json.receipt, replayed: true });
    for (const secret of [code, hashInviteCode(code), OWNER_EMAIL]) {
      expect(JSON.stringify(await audit())).not.toContain(secret);
      expect(lines.join("\n")).not.toContain(secret);
    }
    // Revoking it again under another id: no error, and the receipt says it was revoked already.
    const twice = await send(owner.b, "invite.revoke", { ...body, operationId: randomUUID() });
    expect(twice.json.receipt.result).toEqual({ hashPrefix: prefix, alreadyRevoked: true });
    expect((await send(owner.b, "invite.revoke", { ...body, input: { prefix: "fffffff0" } })).json.error).toBe("operation_mismatch");
  });

  it("refuses an unknown and an ambiguous prefix (a code row each), and a bad one at the schema; nothing changes", async () => {
    const owner = await enrolledOwner(app, db);
    const a = await made(owner);
    const b = await made(owner);
    await db.query("update invites set code_hash = 'abcdef0123' || substr(code_hash, 11) where code_hash like $1 || '%'", [a.prefix]);
    await db.query("update invites set code_hash = 'abcdef0124' || substr(code_hash, 11) where code_hash like $1 || '%'", [b.prefix]);
    const go = (prefix: string) => send(owner.b, "invite.revoke", { operationId: randomUUID(), input: { prefix }, reasonCategory: "other" });
    expect(await go("ffffffffff")).toMatchObject({ status: 404, json: { error: "not_found" } });
    expect(await go("abcdef012")).toMatchObject({ status: 409, json: { error: "ambiguous" } });
    expect(await go("abc")).toMatchObject({ status: 400, json: { error: "invalid_input" } });
    expect(await go("ABCDEF-12")).toMatchObject({ status: 400, json: { error: "invalid_input" } });
    expect((await db.query("select 1 from invites where revoked_at is not null")).rowCount).toBe(0);
    expect((await audit()).slice(2).map((r) => r.outcome)).toEqual(["not_found", "ambiguous", "invalid_input", "invalid_input"]);
    expect((await db.query("select count(*)::int as n from admin_operations")).rows[0].n).toBe(2);
  });

  it("each role without invites.manage is refused; a concurrent pair with one id revokes once and answers one receipt twice", async () => {
    const owner = await enrolledOwner(app, db);
    const { prefix } = await made(owner);
    for (const role of ROLES.filter((r) => r !== "owner")) {
      await db.query("update operators set role = $2 where id = $1", [owner.operatorId, role]);
      expect([role, (await send(owner.b, "invite.revoke", { operationId: randomUUID(), input: { prefix }, reasonCategory: "other" })).status]).toEqual([role, 403]);
    }
    await db.query("update operators set role = 'owner' where id = $1", [owner.operatorId]);
    expect((await db.query("select 1 from invites where revoked_at is not null")).rowCount).toBe(0);
    const body = { operationId: randomUUID(), input: { prefix }, reasonCategory: "other" };
    const [x, y] = await Promise.all([send(owner.b, "invite.revoke", body), send(owner.b, "invite.revoke", body)]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(x.json.receipt).toEqual(y.json.receipt);
    expect(x.json.receipt.result.alreadyRevoked).toBe(false);
    expect((await audit()).filter((r) => r.command === "invite.revoke" && r.outcome === "ok")).toHaveLength(1);
  });
});

describe("a dangerous command needs a factor proof made for its operation id within 5 minutes (A2's clock)", () => {
  // A test-only registry: no real dangerous command exists before B1 (money) and B3 (stops-someone).
  const effects: string[] = [];
  const registry: Registry = {
    "test.pay": {
      name: "test.pay",
      permission: "points.grant",
      danger: "money",
      input: z.strictObject({ n: z.number().int() }),
      reasons: ["test"],
      target: (input) => `test:${input.n}`,
      audit: { n: "int" },
      run: async (t, _ctx, input) => {
        await t.query("select 1");
        effects.push(`paid ${input.n}`);
        return { result: { n: input.n }, targetIds: [`test:${input.n}`], fields: { n: input.n } };
      },
    },
    "test.refuse": {
      name: "test.refuse",
      permission: "points.grant",
      danger: "normal",
      input: z.strictObject({}),
      reasons: ["test"],
      target: () => null,
      audit: {},
      run: async () => {
        throw new CommandRefused(409, "test_refused");
      },
    },
    // A money command that refuses above 5 (as a ceiling or the unreserved balance would): its refusal rolls back the binding and the spend.
    "test.payCapped": {
      name: "test.payCapped",
      permission: "points.grant",
      danger: "money",
      input: z.strictObject({ n: z.number().int(), to: z.string().optional() }),
      reasons: ["test"],
      target: (input) => `test:${input.to ?? "a"}`,
      audit: { n: "int" },
      run: async (t, _ctx, input) => {
        await t.query("select 1");
        if (input.n > 5) throw new CommandRefused(409, "test_capped");
        effects.push(`paid ${input.n} to ${input.to ?? "a"}`);
        return { result: { n: input.n }, targetIds: [`test:${input.to ?? "a"}`], fields: { n: input.n } };
      },
    },
  };
  /** The proof the dialog makes for `body` of `command`. */
  const proofFor = (command: string, body: { operationId: string; input: Record<string, unknown>; reasonCategory: string; caseRef?: string }) => ({ command, ...body });
  const env = () => ({ db, log: app.log, mailPolicy: app.operatorAuth!.mailPolicy, config: app.deps.config });
  const sessionOf = (owner: Owner) => requireOperator(app.operatorAuth!, db, { headers: { cookie: owner.b.cookie } } as never);
  const meta = { ip: "203.0.113.9", userAgent: "haiyo-cli" };

  it("authority is read again INSIDE the command's transaction: a session ended, an operator disabled or a role taken away after the request was admitted makes nothing and hands out no receipt", async () => {
    const owner = await enrolledOwner(app, db);
    const kept = createBody();
    expect(await dispatch(env(), COMMANDS, await sessionOf(owner), "invite.create", kept, meta)).toMatchObject({ status: 200 });
    // Admitted as the owner (`stale`), then — before the command's transaction — the role is taken away.
    const stale = await sessionOf(owner);
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect(await dispatch(env(), COMMANDS, stale, "invite.create", createBody(), meta)).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect(await dispatch(env(), COMMANDS, stale, "invite.create", kept, meta)).toMatchObject({ status: 403, body: { error: "forbidden" } });
    expect((await audit()).filter((r) => r.outcome === "forbidden").map((r) => r.role)).toEqual(["support", "support"]);
    // … the operator is disabled (their sessions not yet swept away).
    await db.query("update operators set role = 'owner', disabled_at = now() where id = $1", [owner.operatorId]);
    expect(await dispatch(env(), COMMANDS, stale, "invite.create", createBody(), meta)).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
    // … the session is ended (a recovery, a reset, a sign-out elsewhere).
    await db.query("update operators set disabled_at = null where id = $1", [owner.operatorId]);
    await db.query("delete from operator_auth.session");
    expect(await dispatch(env(), COMMANDS, stale, "invite.create", createBody(), meta)).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
    expect(await dispatch(env(), COMMANDS, stale, "invite.create", kept, meta)).toMatchObject({ status: 401, body: { error: "unauthenticated" } });
    expect(await invites()).toHaveLength(1);
  });

  it("without a proof: 403 proof_required, a code row, no effect; with a proof for another id: refused; with its own: done, once; an old one: refused", async () => {
    effects.length = 0;
    const owner = await enrolledOwner(app, db);
    const operationId = randomUUID();
    const body = { operationId, input: { n: 5 }, reasonCategory: "test" };
    const none = await dispatch(env(), registry, await sessionOf(owner), "test.pay", body, meta);
    expect(none).toMatchObject({ status: 403, body: { error: "proof_required" } });
    expect(effects).toEqual([]);

    expect((await owner.prove(proofFor("test.pay", { ...body, operationId: randomUUID() }))).status).toBe(200);
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.pay", body, meta)).toMatchObject({ status: 403, body: { error: "proof_required" } });

    expect((await owner.prove(proofFor("test.pay", body))).status).toBe(200);
    const done = await dispatch(env(), registry, await sessionOf(owner), "test.pay", body, meta);
    expect(done).toMatchObject({ status: 200, body: { replayed: false, receipt: { result: { n: 5 } } } });
    expect(effects).toEqual(["paid 5"]);
    // The proof is spent, but a retry of the same operation returns its receipt (no second effect, no new proof needed).
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.pay", body, meta)).toMatchObject({ status: 200, body: { replayed: true } });
    expect(effects).toEqual(["paid 5"]);
    // A proof older than 5 minutes is no proof.
    const later = { ...body, operationId: randomUUID() };
    expect((await owner.prove(proofFor("test.pay", later))).status).toBe(200);
    const s = await sessionOf(owner);
    await db.query("update operator_sessions set factor_at = now() - interval '5 minutes 1 second' where session_id = $1", [s.sessionId]);
    expect(await dispatch(env(), registry, s, "test.pay", later, meta)).toMatchObject({ status: 403, body: { error: "proof_required" } });
    expect(effects).toEqual(["paid 5"]);
    expect((await audit()).map((r) => r.outcome)).toEqual(["proof_required", "proof_required", "ok", "replayed", "proof_required"]);
    expect((await db.query("select ip, browser from security_log order by id limit 1")).rows).toEqual([{ ip: "203.0.113.9", browser: "cli" }]);
  });

  it("a proof is for ONE command as asked: the same operation id with another amount, another target or under another command is refused and pays nothing; its own input still runs with it", async () => {
    effects.length = 0;
    const owner = await enrolledOwner(app, db);
    const body = { operationId: randomUUID(), input: { n: 3, to: "a" }, reasonCategory: "test" };
    expect((await owner.prove(proofFor("test.payCapped", body))).status).toBe(200);
    // Sent first, before the dialog's own request: another amount, another person, another command — each under the proof's operation id.
    for (const [name, input] of [
      ["test.payCapped", { n: 4, to: "a" }],
      ["test.payCapped", { n: 3, to: "b" }],
      ["test.pay", { n: 3 }],
    ] as const) {
      expect([name, input, await dispatch(env(), registry, await sessionOf(owner), name, { ...body, input }, meta)]).toMatchObject([name, input, { status: 403, body: { error: "proof_required" } }]);
    }
    expect(effects).toEqual([]);
    // The reason or the case reference changed: refused too.
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", { ...body, caseRef: "R-1" }, meta)).toMatchObject({ status: 403, body: { error: "proof_required" } });
    // What the proof was made for: paid once.
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", body, meta)).toMatchObject({ status: 200, body: { replayed: false } });
    expect(effects).toEqual(["paid 3 to a"]);
  });

  it("a refusal rolls back the binding and leaves the proof unspent — still only for what it was made for: re-bound after the refusal to another amount or person, the operation id is refused", async () => {
    effects.length = 0;
    const owner = await enrolledOwner(app, db);
    const asked = { operationId: randomUUID(), input: { n: 9, to: "a" }, reasonCategory: "test" };
    expect((await owner.prove(proofFor("test.payCapped", asked))).status).toBe(200);
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", asked, meta)).toMatchObject({ status: 409, body: { error: "test_capped" } });
    expect((await db.query("select count(*)::int as n from admin_operations")).rows[0].n).toBe(0);
    // The id is free again, the proof unspent: neither lets another amount or person through.
    for (const input of [{ n: 5, to: "a" }, { n: 1, to: "b" }]) {
      expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", { ...asked, input }, meta)).toMatchObject({ status: 403, body: { error: "proof_required" } });
    }
    expect(effects).toEqual([]);
    // The same request again is refused by the command again (nothing paid), and a new proof for the corrected amount pays it once.
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", asked, meta)).toMatchObject({ status: 409, body: { error: "test_capped" } });
    const corrected = { ...asked, input: { n: 5, to: "a" } };
    expect((await owner.prove(proofFor("test.payCapped", corrected))).status).toBe(200);
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.payCapped", corrected, meta)).toMatchObject({ status: 200, body: { replayed: false } });
    expect(effects).toEqual(["paid 5 to a"]);
  });

  it("a refusal from the command itself rolls back its operation binding: the same id may run again", async () => {
    const owner = await enrolledOwner(app, db);
    const body = { operationId: randomUUID(), input: {}, reasonCategory: "test" };
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.refuse", body, meta)).toMatchObject({ status: 409, body: { error: "test_refused" } });
    expect((await db.query("select count(*)::int as n from admin_operations")).rows[0].n).toBe(0);
    expect((await audit()).map((r) => r.outcome)).toEqual(["test_refused"]);
  });

  it("a reason the command does not accept is refused", async () => {
    const owner = await enrolledOwner(app, db);
    expect(await dispatch(env(), registry, await sessionOf(owner), "test.refuse", { operationId: randomUUID(), input: {}, reasonCategory: "trial" }, meta)).toMatchObject({
      status: 400,
      body: { error: "invalid_request" },
    });
  });
});

describe("the command throttle: 10 a minute per operator account", () => {
  it("is wired (the route answers 429 past the account's limit at scale 1)", async () => {
    const { buildApp } = await import("../src/app.ts");
    const { NO_ANSWER_FLOOR } = await import("./helpers/harness.ts");
    const strict = await buildApp({ config: { ...app.deps.config, rateLimitScale: 1 }, db: app.deps.db }, { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false });
    await strict.ready();
    try {
      const owner = await enrolledOwner(strict, db);
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) statuses.push((await send(owner.b, "invite.revoke", { operationId: randomUUID(), input: { prefix: "ffffff" }, reasonCategory: "other" }, { "x-real-ip": `203.0.113.${i}` })).status);
      expect(statuses.slice(0, 10).every((s) => s === 404)).toBe(true);
      expect(statuses[10]).toBe(429);
      expect((await db.query("select count(*)::int as n from security_log where code = 'rate_limited'")).rows[0].n).toBe(1);
    } finally {
      await strict.close();
    }
  });
});

describe("the operators' sign-in refusals become security-log rows (A2's log line, now a row too)", () => {
  it("a wrong password: a row with its code, the address and the browser family; never the e-mail", async () => {
    await enrolledOwner(app, db);
    const b = new Browser(() => app);
    expect((await b.call("POST", "/api/admin/auth/sign-in/email", { email: OWNER_EMAIL, password: "wrong-password-000" }, { "user-agent": "Mozilla/5.0 (Macintosh) Gecko/20100101 Firefox/133.0" })).status).toBe(401);
    const rows = (await db.query("select event, code, operator_id, audit_id, ip, browser from security_log")).rows;
    expect(rows).toEqual([{ event: "auth", code: "invalid_email_or_password", operator_id: null, audit_id: null, ip: "127.0.0.1", browser: "firefox" }]);
    expect(JSON.stringify(rows)).not.toContain(OWNER_EMAIL);
  });
});
