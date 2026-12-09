import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { auditHash } from "../src/admin/audit.ts";
import { OPERATOR_COOKIE_PREFIX, createOperatorAuth } from "../src/admin/auth.ts";
import { proofHash } from "../src/admin/operations.ts";
import { OperatorRefused, bootstrapOwner, changeOperator, recoverOwner } from "../src/admin/operators.ts";
import { PERMISSIONS } from "../src/admin/permissions.ts";
import { consumeProof } from "../src/admin/sessions.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { totpCode } from "./helpers/totp.ts";

/**
 * A2 of the back office (docs/design/2026-12-07-admin-foundation.md §2d, §4.3): the operators' login over HTTP on the admin host —
 * one-time atomic bootstrap with a setup link, enrolment-only sessions until a code is proven, offline backup codes, both recoveries,
 * the last owner, the three server-side clocks with the session replaced at enrolment and at each proof, and the throttles.
 */
const ADMIN = "http://admin.localhost:5174";
const ADMIN_HOST = "admin.localhost:5174";
const ADMIN_ENV = { ADMIN_ORIGIN: ADMIN, ADMIN_AUTH_SECRET: "operator-secret-operator-secret-0000000" };
const lines: string[] = [];
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV, logStream: { write: (l: string) => void lines.push(l) } });

beforeEach(async () => {
  lines.length = 0;
  await db.query(`delete from operator_auth."twoFactor"; delete from operator_auth.session; delete from operator_auth.account; delete from operator_auth.verification; delete from public.operators; delete from operator_auth."user"`);
});

/** A browser on the admin host: its cookies, kept as Set-Cookie says (a cookie set with Max-Age=0 is gone). */
class Browser {
  private jar = new Map<string, string>();
  constructor(private readonly target: () => FastifyInstance = () => app) {}
  get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  has(name: string): boolean {
    return this.jar.has(name);
  }
  async call(method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any; setCookies: string[] }> {
    const res = await this.target().inject({
      method,
      url,
      headers: { host: ADMIN_HOST, ...(method === "POST" ? { origin: ADMIN } : {}), ...(this.jar.size > 0 ? { cookie: this.cookie } : {}), ...headers },
      ...(body === undefined ? {} : { payload: body as object }),
    });
    const set = res.headers["set-cookie"];
    const setCookies = Array.isArray(set) ? set : set ? [set] : [];
    for (const c of setCookies) {
      const [pair, ...attrs] = c.split(";");
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at);
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || pair!.slice(at + 1) === "") this.jar.delete(name);
      else this.jar.set(name, pair!.slice(at + 1));
    }
    let json: unknown = null;
    try {
      json = res.body ? JSON.parse(res.body) : null;
    } catch {
      json = res.body;
    }
    return { status: res.statusCode, json, setCookies };
  }
}

const SESSION = `${OPERATOR_COOKIE_PREFIX}.session_token`;
const EMAIL = "owner@example.test";
const PASSWORD = "owner-password-0001";

/** The token of the newest setup link mailed to `email`. */
async function setupToken(email = EMAIL): Promise<string> {
  const { rows } = await db.query<{ body: string }>("select body from mail_outbox where recipient = $1 and kind = 'operator_setup' order by id desc limit 1", [email]);
  const link = /https?:\/\/\S+/.exec(rows[0]?.body ?? "")?.[0];
  if (!link) throw new Error("no setup mail");
  expect(link.startsWith(`${ADMIN}/setup-password?token=`)).toBe(true);
  return new URL(link).searchParams.get("token")!;
}

/** Bootstrap, the setup link used, a password set: an owner who has not enrolled an authenticator yet. */
async function ownerWithPassword(email = EMAIL, password = PASSWORD): Promise<{ operatorId: string }> {
  const made = await bootstrapOwner(app.operatorAuth!, { email, name: "所有者" });
  const set = await new Browser().call("POST", "/api/admin/auth/reset-password", { token: await setupToken(email), newPassword: password });
  expect(set.status).toBe(200);
  return made;
}

/** Signs in with the password; for an enrolled owner, then with a code. */
async function signIn(b: Browser, opts: { uri?: string; proof?: Record<string, unknown>; email?: string; password?: string } = {}) {
  const first = await b.call("POST", "/api/admin/auth/sign-in/email", { email: opts.email ?? EMAIL, password: opts.password ?? PASSWORD });
  if (!opts.uri) return first;
  expect(first.json).toMatchObject({ twoFactorRedirect: true });
  return b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(opts.uri), ...(opts.proof ? { proof: opts.proof } : {}) });
}

/** A fully enrolled owner and their signed-in browser. */
async function enrolledOwner(): Promise<{ operatorId: string; b: Browser; uri: string; backupCodes: string[] }> {
  const { operatorId } = await ownerWithPassword();
  const b = new Browser();
  expect((await signIn(b)).status).toBe(200);
  const enabled = await b.call("POST", "/api/admin/auth/two-factor/enable", { password: PASSWORD });
  expect(enabled.status).toBe(200);
  const proven = await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(enabled.json.totpURI) });
  expect(proven.status).toBe(200);
  return { operatorId, b, uri: enabled.json.totpURI, backupCodes: enabled.json.backupCodes };
}

const row = async (cookie: string) => {
  const token = decodeURIComponent(/haiyo-admin\.session_token=([^;]+)/.exec(cookie)![1]!).split(".")[0];
  return (await db.query("select s.* from operator_sessions s join operator_auth.session a on a.id = s.session_id where a.token = $1", [token])).rows[0];
};

describe("bootstrap: one-time and atomic", () => {
  it("makes the owner (a stable id of its own, not the login's), mails a single-use setup link to the admin host, and refuses a second time", async () => {
    const made = await bootstrapOwner(app.operatorAuth!, { email: EMAIL, name: "所有者" });
    const ops = (await db.query("select id, login_id, role, name, disabled_at from operators")).rows;
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ id: made.operatorId, role: "owner", name: "所有者", disabled_at: null });
    expect(ops[0].login_id).not.toBe(made.operatorId);
    expect((await db.query(`select email, "twoFactorEnabled" from operator_auth."user" where id = $1`, [ops[0].login_id])).rows).toEqual([{ email: EMAIL, twoFactorEnabled: false }]);
    // No password exists until the link is used.
    expect((await signIn(new Browser())).status).toBe(401);

    await expect(bootstrapOwner(app.operatorAuth!, { email: "second@example.test", name: "B" })).rejects.toMatchObject({ code: "operator_exists" });
    expect((await db.query("select count(*)::int as n from operators")).rows[0].n).toBe(1);
    expect((await db.query(`select count(*)::int as n from operator_auth."user"`)).rows[0].n).toBe(1);

    const token = await setupToken();
    const b = new Browser();
    // The answer names the account's address (the page fills the sign-in field with it), and nothing else of the account.
    expect(await b.call("POST", "/api/admin/auth/reset-password", { token, newPassword: PASSWORD })).toMatchObject({ status: 200, json: { status: true, email: EMAIL } });
    expect((await b.call("POST", "/api/admin/auth/reset-password", { token, newPassword: "another-password-1" })).status).toBe(400);
    expect((await db.query("select count(*)::int as n from mail_outbox where recipient = $1 and kind = 'operator_notice'", [EMAIL])).rows[0].n).toBe(1);
  });

  it("two at once: exactly one owner is made", async () => {
    const both = await Promise.allSettled([bootstrapOwner(app.operatorAuth!, { email: "a@example.test", name: "A" }), bootstrapOwner(app.operatorAuth!, { email: "b@example.test", name: "B" })]);
    expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = both.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(OperatorRefused);
    expect((await db.query("select count(*)::int as n from operators")).rows[0].n).toBe(1);
    expect((await db.query(`select count(*)::int as n from operator_auth."user"`)).rows[0].n).toBe(1);
  });

  it("the command: prints the operator's id, never the address; a second run is refused with exit 1", async () => {
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    const env = { ...process.env, DATABASE_URL: testDatabaseUrl(), APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000", ...ADMIN_ENV };
    const run = async (args: string[]) => {
      try {
        const { stdout, stderr } = await promisify(execFile)(process.execPath, [tsx, "src/cli.ts", ...args], { cwd, env });
        return { code: 0, stdout, stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };
    const first = await run(["operator:bootstrap", "--email", "cli-owner@example.test"]);
    expect(first.code).toBe(0);
    const id = (await db.query<{ id: string }>("select id from operators")).rows[0]!.id;
    expect(first.stdout).toContain(id);
    expect(first.stdout + first.stderr).not.toContain("cli-owner@example.test");
    const second = await run(["operator:bootstrap", "--email", "cli-two@example.test"]);
    expect(second.code).not.toBe(0);
    expect(second.stderr).toMatch(/operator exists/);
    const recovered = await run(["operator:recover", "--email", "cli-owner@example.test"]);
    expect(recovered.code).toBe(0);
    expect(recovered.stdout).toContain(id);
    expect(recovered.stdout + recovered.stderr).not.toContain("cli-owner@example.test");
    // Each prints its audit row as the outside witness: one structured line, the same fields and hash as the row.
    const stored = (await db.query<{ command: string; hash: string }>("select command, hash from admin_audit a order by a.id")).rows;
    expect(stored.map((r) => r.command)).toEqual(["operator.bootstrap", "operator.recover"]);
    const printed = (first.stdout + recovered.stdout).split("\n").flatMap((l) => (l.startsWith("{") ? [JSON.parse(l) as { metric: string; audit: { command: string; hash: string; actor: string } }] : []));
    expect(printed.map((w) => [w.metric, w.audit.actor, w.audit.command, w.audit.hash])).toEqual(stored.map((r) => ["admin_audit", "maintenance", r.command, r.hash]));
  }, 120_000);
});

describe("enrolment-only until a code is proven", () => {
  it("a password alone gives a session that can only finish enrolment; enrolment shows 10 backup codes once and replaces the session, keeping the original login", async () => {
    await ownerWithPassword();
    const b = new Browser();
    expect((await signIn(b)).status).toBe(200);
    const first = b.cookie;
    expect((await b.call("GET", "/api/admin/session")).json).toMatchObject({ enrolmentOnly: true, role: "owner" });
    expect(await b.call("GET", "/api/admin/me")).toMatchObject({ status: 403, json: { error: "enrolment_required" } });
    const before = await row(first);
    expect(before).toMatchObject({ enrolment_only: true, factor_at: null });

    const enabled = await b.call("POST", "/api/admin/auth/two-factor/enable", { password: PASSWORD });
    expect(enabled.json.backupCodes).toHaveLength(10);
    expect(enabled.json.totpURI).toMatch(/^otpauth:\/\/totp\//);
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: "12345x" })).status).toBe(401);
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(enabled.json.totpURI) })).status).toBe(200);
    expect(b.cookie).not.toBe(first);
    const after = await row(b.cookie);
    expect(after).toMatchObject({ enrolment_only: false });
    expect(after.factor_at).not.toBeNull();
    expect(after.login_at.getTime()).toBe(before.login_at.getTime());
    // The old session is gone; the new one opens the back office.
    expect((await new Browser().call("GET", "/api/admin/session", undefined, { cookie: first })).status).toBe(401);
    const me = await b.call("GET", "/api/admin/me");
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ role: "owner", name: "所有者" });
    expect(me.json.permissions).toEqual([...PERMISSIONS]);
    // Enrolment cannot be started again by a full session.
    expect((await b.call("POST", "/api/admin/auth/two-factor/enable", { password: PASSWORD })).status).toBe(403);
  });

  it("once enrolled, a sign-in waits for a code; a device is never trusted (trustDevice is stripped)", async () => {
    const { uri } = await enrolledOwner();
    const b = new Browser();
    const pw = await b.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD });
    expect(pw.json).toMatchObject({ twoFactorRedirect: true });
    expect(b.has(SESSION)).toBe(false);
    expect((await b.call("GET", "/api/admin/session")).status).toBe(401);
    const coded = await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(uri), trustDevice: true });
    expect(coded.status).toBe(200);
    expect(coded.setCookies.some((c) => c.includes("trust_device"))).toBe(false);
    expect(JSON.stringify(coded.json)).not.toMatch(/"token"/);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
  });

  it("only the allow-listed endpoints exist on the operators' mount: no sign-up, no disable, no self-service reset request, no session reads, no GET", async () => {
    const b = new Browser();
    for (const path of ["/sign-up/email", "/two-factor/disable", "/request-password-reset", "/get-session", "/two-factor/generate-backup-codes", "/two-factor/get-totp-uri", "/two-factor/send-otp", "/update-user", "/change-password", "/list-sessions", "/revoke-sessions"]) {
      expect([path, (await b.call("POST", `/api/admin/auth${path}`, {})).status]).toEqual([path, 404]);
    }
    expect((await b.call("GET", "/api/admin/auth/get-session")).status).toBe(404);
  });
});

describe("the proof for a dangerous command", () => {
  it("a fresh password + code sign-in inside the dialog replaces the session (the old one is void), keeps the original login, and is bound to its operation id AND that operation's command and input for 5 minutes, used once", async () => {
    const { b, uri } = await enrolledOwner();
    const old = b.cookie;
    const before = await row(old);
    const operationId = "7f3a9c2e-0000-4000-8000-000000000001";
    const grant = { command: "account.grant", input: { principalId: "11111111-1111-4111-8111-111111111111", points: "500" }, reasonCategory: "trial", caseRef: "R-1205-3" };
    const hash = proofHash(grant.command, grant.input, "trial", "R-1205-3");
    await new Promise((r) => setTimeout(r, 30));
    const proof = await signIn(b, { uri, proof: { operationId, ...grant } });
    expect(proof.status).toBe(200);
    const after = await row(b.cookie);
    expect(after.login_at.getTime()).toBe(before.login_at.getTime());
    expect(after.factor_at.getTime()).toBeGreaterThan(before.factor_at.getTime());
    expect(after.proof_operation_id).toBe(operationId);
    expect(after.proof_hash).toBe(hash);
    expect((await new Browser().call("GET", "/api/admin/me", undefined, { cookie: old })).status).toBe(401);

    // Another operation, or this operation with another amount, person, reason, case or command: no proof.
    expect(await consumeProof(db, after.session_id, "7f3a9c2e-0000-4000-8000-000000000002", hash)).toBe(false);
    for (const other of [
      proofHash(grant.command, { ...grant.input, points: "50000" }, "trial", "R-1205-3"),
      proofHash(grant.command, { ...grant.input, principalId: "22222222-2222-4222-8222-222222222222" }, "trial", "R-1205-3"),
      proofHash(grant.command, grant.input, "test", "R-1205-3"),
      proofHash(grant.command, grant.input, "trial", null),
      proofHash("account.takeBack", grant.input, "trial", "R-1205-3"),
    ]) expect(await consumeProof(db, after.session_id, operationId, other)).toBe(false);
    // Key order is not meaning: the same input written in another order is the same proof.
    expect(proofHash(grant.command, { points: "500", principalId: grant.input.principalId }, "trial", "R-1205-3")).toBe(hash);
    expect(await consumeProof(db, after.session_id, operationId, hash)).toBe(true);
    expect(await consumeProof(db, after.session_id, operationId, hash)).toBe(false);

    // A proof made without naming a command proves the factor and authorises nothing.
    const bare = await signIn(b, { uri });
    expect(bare.status).toBe(200);
    expect(await row(b.cookie)).toMatchObject({ proof_operation_id: null, proof_hash: null });

    // Older than 5 minutes: no proof.
    const again = await signIn(b, { uri, proof: { operationId, ...grant } });
    expect(again.status).toBe(200);
    const fresh = await row(b.cookie);
    await db.query("update operator_sessions set factor_at = now() - interval '5 minutes 1 second' where session_id = $1", [fresh.session_id]);
    expect(await consumeProof(db, fresh.session_id, operationId, hash)).toBe(false);
  });

  it("a proof's binding must be a whole command (operation id, command, input, reason; case optional): anything else is refused before Better Auth sees the code", async () => {
    const { b, uri } = await enrolledOwner();
    const good = { operationId: "7f3a9c2e-0000-4000-8000-000000000003", command: "account.grant", input: { points: "1" }, reasonCategory: "trial" };
    for (const bad of [{ ...good, operationId: "not-a-uuid" }, { ...good, command: "" }, { ...good, reasonCategory: "because" }, { ...good, caseRef: "free text here" }, { operationId: good.operationId }]) {
      expect([JSON.stringify(bad), (await signIn(b, { uri, proof: bad })).status]).toEqual([JSON.stringify(bad), 400]);
    }
  });
});

describe("the three clocks", () => {
  it("the original login ends a session after 30 days whatever happens; 7 days without deliberate activity end it; background requests do not count", async () => {
    const { b } = await enrolledOwner();
    const r = await row(b.cookie);
    await db.query("update operator_sessions set activity_at = now() - interval '10 minutes' where session_id = $1", [r.session_id]);
    const idle = (await row(b.cookie)).activity_at.getTime();
    // A background request (marked) answers but moves nothing.
    expect((await b.call("GET", "/api/admin/me", undefined, { "x-admin-background": "1" })).status).toBe(200);
    expect((await row(b.cookie)).activity_at.getTime()).toBe(idle);
    // A deliberate one moves the clock to now.
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
    expect(Date.now() - (await row(b.cookie)).activity_at.getTime()).toBeLessThan(60_000);

    // Just inside the idle clock (revision 5: 7 days), a day-old login is still good.
    await db.query("update operator_sessions set activity_at = now() - interval '6 days 23 hours' where session_id = $1", [r.session_id]);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
    await db.query("update operator_sessions set activity_at = now() - interval '7 days 1 second' where session_id = $1", [r.session_id]);
    expect(await b.call("GET", "/api/admin/me")).toMatchObject({ status: 401, json: { error: "session_expired" } });
    expect((await db.query("select count(*)::int as n from operator_auth.session where id = $1", [r.session_id])).rows[0].n).toBe(0);
  });

  it("30 days after the original login, even with activity just now, the session is over", async () => {
    const { b } = await enrolledOwner();
    const r = await row(b.cookie);
    await db.query("update operator_sessions set login_at = now() - interval '30 days 1 second', activity_at = now() where session_id = $1", [r.session_id]);
    expect(await b.call("GET", "/api/admin/session")).toMatchObject({ status: 401, json: { error: "session_expired" } });
  });
});

describe("recovery", () => {
  it("lost phone: password + one backup code gives an enrolment-only session that ends every other one — and ONLY that session can enrol the new authenticator: the password alone still gets nowhere", async () => {
    const { b: old, uri, backupCodes } = await enrolledOwner();
    const b = new Browser();
    expect((await b.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD })).json).toMatchObject({ twoFactorRedirect: true });
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-backup-code", { code: backupCodes[0] })).status).toBe(200);
    expect((await b.call("GET", "/api/admin/session")).json).toMatchObject({ enrolmentOnly: true });
    expect((await b.call("GET", "/api/admin/me")).status).toBe(403);
    // Every other session of the operator is over (a recovery revokes sessions).
    expect((await old.call("GET", "/api/admin/me")).status).toBe(401);

    // Whoever holds the password alone is asked for a code as before: no session, no enrolment.
    const thief = new Browser();
    expect((await thief.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD })).json).toMatchObject({ twoFactorRedirect: true });
    expect((await thief.call("GET", "/api/admin/session")).status).toBe(401);
    expect((await thief.call("POST", "/api/admin/auth/two-factor/enable", { password: PASSWORD })).status).toBe(401);
    // The code that was used is used up.
    expect((await thief.call("POST", "/api/admin/auth/two-factor/verify-backup-code", { code: backupCodes[0] })).status).not.toBe(200);
    expect((await db.query(`select "twoFactorEnabled" from operator_auth."user"`)).rows).toEqual([{ twoFactorEnabled: true }]);

    // A wrong password at the enrolment's start changes nothing: the old authenticator and the other codes stay as they were.
    expect((await b.call("POST", "/api/admin/auth/two-factor/enable", { password: "wrong-password-000" })).status).toBe(400);
    expect((await db.query(`select verified from operator_auth."twoFactor"`)).rows).toEqual([{ verified: true }]);

    // The recovery session starts the new enrolment: from here the old authenticator and the old backup codes are void.
    const enabled = await b.call("POST", "/api/admin/auth/two-factor/enable", { password: PASSWORD });
    expect(enabled.status).toBe(200);
    expect(enabled.json.backupCodes).toHaveLength(10);
    expect(enabled.json.totpURI).not.toBe(uri);
    const again = new Browser();
    expect((await again.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD })).json).toMatchObject({ twoFactorRedirect: true });
    expect((await again.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(uri) })).status).not.toBe(200);
    expect((await again.call("POST", "/api/admin/auth/two-factor/verify-backup-code", { code: backupCodes[1] })).status).not.toBe(200);
    expect((await again.call("GET", "/api/admin/session")).status).toBe(401);

    // A wrong code finishes nothing, and the login still asks everyone for a code.
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: "000000" })).status).toBe(401);
    expect((await db.query(`select "twoFactorEnabled" from operator_auth."user"`)).rows).toEqual([{ twoFactorEnabled: true }]);
    expect((await b.call("GET", "/api/admin/session")).json).toMatchObject({ enrolmentOnly: true });

    // The right one: the session is replaced by a full one, and the new authenticator is the login's.
    const before = b.cookie;
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(enabled.json.totpURI) })).status).toBe(200);
    expect(b.cookie).not.toBe(before);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
    expect((await row(b.cookie)).enrolment_only).toBe(false);
    expect((await db.query(`select verified from operator_auth."twoFactor"`)).rows).toEqual([{ verified: true }]);
    expect((await db.query(`select "twoFactorEnabled" from operator_auth."user"`)).rows).toEqual([{ twoFactorEnabled: true }]);
    expect((await signIn(new Browser(), { uri: enabled.json.totpURI })).status).toBe(200);
  });

  it("a recovery left unfinished costs nothing: the old authenticator and the other backup codes still work, and a second recovery ends the first one's session", async () => {
    const { uri, backupCodes } = await enrolledOwner();
    const b = new Browser();
    await b.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD });
    expect((await b.call("POST", "/api/admin/auth/two-factor/verify-backup-code", { code: backupCodes[0] })).status).toBe(200);
    // The phone turns up after all.
    expect((await signIn(new Browser(), { uri })).status).toBe(200);
    // Or the tab was lost: another code starts over, and the first recovery session is ended.
    const c = new Browser();
    await c.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD });
    expect((await c.call("POST", "/api/admin/auth/two-factor/verify-backup-code", { code: backupCodes[1] })).status).toBe(200);
    expect((await c.call("GET", "/api/admin/session")).json).toMatchObject({ enrolmentOnly: true });
    expect((await b.call("GET", "/api/admin/session")).status).toBe(401);
    expect((await db.query("select count(*)::int as n from operator_auth.session")).rows[0].n).toBe(1);
  });

  it("operator:recover (the sole owner who lost everything): sessions revoked, authenticator, codes and password void, a new setup link and a notice mailed", async () => {
    const { operatorId, b } = await enrolledOwner();
    const r = await recoverOwner(app.operatorAuth!, EMAIL);
    expect(r.operatorId).toBe(operatorId);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(401);
    expect((await db.query(`select count(*)::int as n from operator_auth."twoFactor"`)).rows[0].n).toBe(0);
    expect((await signIn(new Browser())).status).toBe(401);
    expect((await db.query("select count(*)::int as n from mail_outbox where recipient = $1 and kind = 'operator_setup'", [EMAIL])).rows[0].n).toBe(2);
    expect((await db.query("select count(*)::int as n from mail_outbox where recipient = $1 and kind = 'operator_notice' and body like '%恢复流程%'", [EMAIL])).rows[0].n).toBe(1);
    // The new link works, and the operator enrols again from scratch.
    const c = new Browser();
    expect((await c.call("POST", "/api/admin/auth/reset-password", { token: await setupToken(), newPassword: "new-owner-password-2" })).status).toBe(200);
    expect((await signIn(c, { password: "new-owner-password-2" })).status).toBe(200);
    expect((await c.call("GET", "/api/admin/session")).json).toMatchObject({ enrolmentOnly: true });
    expect((await db.query("select id from operators")).rows).toEqual([{ id: operatorId }]);
  });

  it("maintenance is recorded (§2d): bootstrap and recovery each write one audit row, actor `maintenance`, naming the operator and nothing else, in the same transaction", async () => {
    const { operatorId } = await bootstrapOwner(app.operatorAuth!, { email: EMAIL, name: "所有者" });
    await expect(bootstrapOwner(app.operatorAuth!, { email: "second@example.test", name: "B" })).rejects.toMatchObject({ code: "operator_exists" });
    const recovered = await recoverOwner(app.operatorAuth!, EMAIL);
    const rows = (await db.query("select id::text, at, operation_id, actor, role, command, outcome, target_ids, reason_category, case_ref, fields, hash from admin_audit a order by a.id")).rows;
    expect(rows.map((r) => [r.actor, r.role, r.command, r.outcome, r.target_ids, r.operation_id, r.reason_category, r.case_ref, r.fields])).toEqual([
      ["maintenance", null, "operator.bootstrap", "ok", [`operator:${operatorId}`], null, null, null, {}],
      ["maintenance", null, "operator.recover", "ok", [`operator:${operatorId}`], null, null, null, {}],
    ]);
    for (const r of rows) expect(auditHash({ id: r.id, at: r.at, operationId: r.operation_id, actor: r.actor, role: r.role, command: r.command, outcome: r.outcome, targetIds: r.target_ids, reasonCategory: r.reason_category, caseRef: r.case_ref, fields: r.fields })).toBe(r.hash);
    // What the caller gets to emit as the outside witness is the row itself.
    expect(recovered.audit).toMatchObject({ id: rows[1].id, hash: rows[1].hash, command: "operator.recover" });
    expect(JSON.stringify(rows)).not.toContain(EMAIL);
  });

  it("operator:recover changes NOTHING when its setup link cannot be queued for delivery (the hourly mail cap): the old password, authenticator and sessions stay", async () => {
    const { b, uri } = await enrolledOwner();
    // The same operators' login with mail delivered and a cap of one an hour: bootstrap's setup mail has used it.
    const capped = createOperatorAuth({ adminOrigin: ADMIN, secret: ADMIN_ENV.ADMIN_AUTH_SECRET, databaseUrl: testDatabaseUrl(), mailDb: db, mailPolicy: { deliver: true, perAddressHour: 1 }, log: { error: () => {} } });
    try {
      await expect(recoverOwner(capped, EMAIL)).rejects.toMatchObject({ code: "setup_mail_not_queued" });
    } finally {
      await capped.close();
    }
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
    expect((await db.query(`select count(*)::int as n from operator_auth."twoFactor"`)).rows[0].n).toBe(1);
    expect((await signIn(new Browser(), { uri })).status).toBe(200);
    expect((await db.query("select count(*)::int as n from mail_outbox where kind in ('operator_setup', 'operator_notice') and status = 'capped'")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from admin_audit where command = 'operator.recover'")).rows[0].n).toBe(0);
  });

  it("operator:recover refuses an unknown address and an operator who is not an owner", async () => {
    await expect(recoverOwner(app.operatorAuth!, "nobody@example.test")).rejects.toMatchObject({ code: "no_such_operator" });
    const { operatorId } = await ownerWithPassword();
    void operatorId;
    const ctx = await app.operatorAuth!.auth.$context;
    const login = await ctx.internalAdapter.createUser({ email: "support@example.test", name: "客服", emailVerified: true }, { method: "admin" });
    await db.query("insert into operators (login_id, name, role) values ($1, '客服', 'support')", [login.id]);
    await expect(recoverOwner(app.operatorAuth!, "support@example.test")).rejects.toMatchObject({ code: "not_an_owner" });
  });

  it("a password set by a setup link voids the authenticator and backup codes and ends every session", async () => {
    const { b } = await enrolledOwner();
    await app.operatorAuth!.auth.api.requestPasswordReset({ body: { email: EMAIL } });
    expect((await new Browser().call("POST", "/api/admin/auth/reset-password", { token: await setupToken(), newPassword: "third-password-003" })).status).toBe(200);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(401);
    expect((await db.query(`select count(*)::int as n from operator_auth."twoFactor"`)).rows[0].n).toBe(0);
    expect((await db.query(`select "twoFactorEnabled" from operator_auth."user"`)).rows).toEqual([{ twoFactorEnabled: false }]);
  });
});

describe("the last owner", () => {
  it("can never be disabled or demoted; with two owners one may go; two at once leave exactly one; nobody changes themselves; a disabled operator is signed out and stays out", async () => {
    const { operatorId: first, b } = await enrolledOwner();
    await expect(db.tx((t) => changeOperator(t, first, { role: "support" }, "maintenance"))).rejects.toMatchObject({ code: "last_owner" });
    await expect(db.tx((t) => changeOperator(t, first, { disabled: true }, "maintenance"))).rejects.toMatchObject({ code: "last_owner" });
    await expect(db.tx((t) => changeOperator(t, first, { role: "support" }, first))).rejects.toMatchObject({ code: "own_account" });

    const ctx = await app.operatorAuth!.auth.$context;
    const login = await ctx.internalAdapter.createUser({ email: "second-owner@example.test", name: "二号", emailVerified: true }, { method: "admin" });
    const second = (await db.query<{ id: string }>("insert into operators (login_id, name, role) values ($1, '二号', 'owner') returning id", [login.id])).rows[0]!.id;
    const both = await Promise.allSettled([db.tx((t) => changeOperator(t, first, { role: "support" }, "maintenance")), db.tx((t) => changeOperator(t, second, { disabled: true }, "maintenance"))]);
    expect(both.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await db.query("select count(*)::int as n from operators where role = 'owner' and disabled_at is null")).rows[0].n).toBe(1);

    // Disabling ends the operator's sessions and refuses their sign-ins.
    // Both owners again (whichever change won), then the first is disabled while the second remains.
    await db.query("update operators set role = 'owner', disabled_at = null where id = any($1::uuid[])", [[first, second]]);
    expect((await b.call("GET", "/api/admin/me")).status).toBe(200);
    await db.tx((t) => changeOperator(t, first, { disabled: true }, "maintenance"));
    expect((await b.call("GET", "/api/admin/me")).status).toBe(401);
    const c = new Browser();
    const again = await c.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: PASSWORD });
    expect(again.json).toMatchObject({ twoFactorRedirect: true });
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from operator_auth.session");
    expect(rows[0]!.n).toBe(0);
  });

  it("is guarded whatever spelling of the id a caller gives (PostgreSQL reads an upper-case UUID as the same row)", async () => {
    const { operatorId: first } = await enrolledOwner();
    const loud = first.toUpperCase();
    await expect(db.tx((t) => changeOperator(t, loud, { disabled: true }, "maintenance"))).rejects.toMatchObject({ code: "last_owner" });
    await expect(db.tx((t) => changeOperator(t, loud, { role: "support" }, "maintenance"))).rejects.toMatchObject({ code: "last_owner" });
    await expect(db.tx((t) => changeOperator(t, loud, { role: "support" }, first))).rejects.toMatchObject({ code: "own_account" });
    await expect(db.tx((t) => changeOperator(t, first, { role: "support" }, loud))).rejects.toMatchObject({ code: "own_account" });
    expect((await db.query("select role, disabled_at from operators")).rows).toEqual([{ role: "owner", disabled_at: null }]);
  });

  it("a disabled operator's code sign-in makes no session", async () => {
    const { operatorId, uri } = await enrolledOwner();
    const ctx = await app.operatorAuth!.auth.$context;
    const login = await ctx.internalAdapter.createUser({ email: "keeper@example.test", name: "Keeper", emailVerified: true }, { method: "admin" });
    await db.query("insert into operators (login_id, name, role) values ($1, 'Keeper', 'owner')", [login.id]);
    await db.tx((t) => changeOperator(t, operatorId, { disabled: true }, "maintenance"));
    const b = new Browser();
    expect(await signIn(b, { uri })).toMatchObject({ status: 401, json: { error: "unauthenticated" } });
    expect(b.has(SESSION)).toBe(false);
    expect((await db.query("select count(*)::int as n from operator_auth.session")).rows[0].n).toBe(0);
  });
});

describe("what is never logged, and what operator rows hold", () => {
  it("no e-mail, password, code, setup token or cookie in any log line of a whole enrolment and sign-in", async () => {
    const { uri, backupCodes } = await enrolledOwner();
    const b = new Browser();
    await signIn(b, { uri });
    await b.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: "wrong-password-000" });
    const text = lines.join("\n");
    expect(text.length).toBeGreaterThan(0);
    for (const secret of [EMAIL, PASSWORD, totpCode(uri), backupCodes[0]!, b.cookie.split("=")[1]!.slice(0, 20)]) expect(text).not.toContain(secret);
  });

  it("operators and operator_sessions hold no e-mail and no content of people's conversations: exactly their declared columns", async () => {
    const cols = async (t: string) => (await db.query<{ c: string }>("select column_name as c from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position", [t])).rows.map((r) => r.c);
    expect(await cols("operators")).toEqual(["id", "login_id", "name", "role", "linked_principal_id", "link_confirmed_at", "disabled_at", "created_at"]);
    expect(await cols("operator_sessions")).toEqual(["session_id", "operator_id", "login_at", "activity_at", "factor_at", "proof_operation_id", "enrolment_only", "proof_hash"]);
  });
});

describe("throttles (the people's limiter, plus 10 a minute per operator account alone)", () => {
  it("an operator account gets 10 password tries a minute whatever address they come from; an address 60", async () => {
    const strict = await buildApp({ config: { ...app.deps.config, rateLimitScale: 1, clientIpHeader: "x-real-ip" }, db: app.deps.db }, { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false });
    await strict.ready();
    try {
      await ownerWithPassword();
      const b = new Browser(() => strict);
      const statuses: number[] = [];
      for (let i = 0; i < 11; i++) {
        statuses.push((await b.call("POST", "/api/admin/auth/sign-in/email", { email: EMAIL, password: "wrong-password-000" }, { "x-real-ip": `203.0.113.${i + 1}` })).status);
      }
      expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
      expect(statuses[10]).toBe(429);
      // Another account from a fresh address is not held back by it.
      expect((await b.call("POST", "/api/admin/auth/sign-in/email", { email: "other@example.test", password: "wrong-password-000" }, { "x-real-ip": "203.0.113.99" })).status).toBe(401);
    } finally {
      await strict.close();
    }
  });
});
