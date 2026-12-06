import { randomBytes } from "node:crypto";
import { getMigrations } from "better-auth/db/migration";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ADMIN_AUTH_BASE_PATH, OPERATOR_COOKIE_PREFIX, createOperatorAuth, type OperatorAuth } from "../src/admin/auth.ts";
import { mailPolicy } from "../src/auth/mailer.ts";
import { api, cookieHeaderFrom, signIn, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { totpCode } from "./helpers/totp.ts";

/**
 * STEP 0 of the back office (docs/design/2026-12-07-admin-foundation.md, §5 "Top risks", first): a SECOND Better Auth instance, for
 * operators, in its own Postgres schema `operator_auth` (its own pool, `search_path=operator_auth`), with its own secret, cookie name,
 * base path and trusted origin, and the two-factor (TOTP) plugin — in the SAME process and database as the people's instance. Proven
 * here against the pinned Better Auth (1.7.25):
 *  (i)   both sign people in independently, each in its own tables;
 *  (ii)  a people session is nothing to the operator instance, and the reverse (also with a cookie value carried across names);
 *  (iii) the cookies never collide: other names, host-only (no Domain), HttpOnly, Secure on https;
 *  (iv)  the people's suites are untouched (they run unchanged: auth, registration, session — see the report);
 *  (v)   TOTP enrolment and a code check work on the operator instance (enrolment rotates the session; a sign-in then needs the code;
 *        a backup code works once).
 * And the hand-written schema (migration 091) is exactly what Better Auth expects: its own migration planner finds nothing to do.
 */
const { app, db } = useApp({ agentWorker: false });
const ADMIN = "http://admin.localhost:5174";
const SECRET = "operator-secret-operator-secret-0000000";

let op: OperatorAuth;
let secure: OperatorAuth;

beforeAll(() => {
  const common = { secret: SECRET, databaseUrl: testDatabaseUrl(), mailDb: db, mailPolicy: mailPolicy({ mailMode: "outbox", mailPerAddressHour: 5 }), log: { error: () => {} } };
  op = createOperatorAuth({ ...common, adminOrigin: ADMIN });
  secure = createOperatorAuth({ ...common, adminOrigin: "https://admin.example.test" });
});
afterAll(async () => {
  await op?.close();
  await secure?.close();
});
beforeEach(async () => {
  // The harness empties the public schema only; this file empties the operators' own.
  await db.query(`delete from operator_auth."twoFactor"; delete from operator_auth.session; delete from operator_auth.account; delete from operator_auth.verification; delete from operator_auth."user"`);
});

interface Answer {
  status: number;
  json: any;
  cookies: string[];
}

/** A request to the operator instance's handler, on its own origin. */
async function call(auth: OperatorAuth, method: string, path: string, opts: { cookie?: string; body?: unknown } = {}): Promise<Answer> {
  const origin = new URL(auth.auth.options.baseURL as string).origin;
  const headers = new Headers({ origin, "content-type": "application/json" });
  if (opts.cookie) headers.set("cookie", opts.cookie);
  const res = await auth.auth.handler(new Request(`${origin}${ADMIN_AUTH_BASE_PATH}${path}`, { method, headers, ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }) }));
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null, cookies: res.headers.getSetCookie() };
}

/** An operator login made straight through the instance (the HTTP mount has no sign-up; bootstrap makes them in A2). */
async function makeOperator(auth: OperatorAuth = op): Promise<{ email: string; password: string; userId: string }> {
  const ctx = await auth.auth.$context;
  const email = `op-${randomBytes(4).toString("hex")}@example.test`;
  const password = `pw-${randomBytes(9).toString("hex")}`;
  const user = await ctx.internalAdapter.createUser({ email, name: "Operator", emailVerified: true }, { method: "admin" });
  await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: await ctx.password.hash(password) });
  return { email, password, userId: user.id };
}

const operatorSession = (cookie: string) => op.auth.api.getSession({ headers: new Headers({ cookie }) });
const peopleSession = (cookie: string) => app.auth.api.getSession({ headers: new Headers({ cookie }) });
/** The value of cookie `name` in a cookie header. */
const valueOf = (cookie: string, name: string) => cookie.split("; ").find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1);

describe("step 0: two Better Auth instances in one process and one database", () => {
  it("the operator schema is exactly what Better Auth 1.7.25 expects for its options: its own planner finds nothing to create or add", async () => {
    const planned = await getMigrations(op.auth.options);
    expect(planned.toBeCreated.map((t) => t.table)).toEqual([]);
    expect(planned.toBeAdded.map((t) => t.table)).toEqual([]);
  });

  it("(i) each signs in on its own, in its own tables; a person's credentials are nothing to the operators and the reverse", async () => {
    const person = await signUp(app, "proof_person");
    const operator = await makeOperator();
    const signedIn = await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } });
    expect(signedIn.status).toBe(200);
    expect(signedIn.json.user.email).toBe(operator.email);

    expect((await db.query(`select email from operator_auth."user"`)).rows).toEqual([{ email: operator.email }]);
    expect((await db.query(`select count(*)::int as n from public."user" where email = $1`, [operator.email])).rows[0].n).toBe(0);
    expect((await db.query(`select count(*)::int as n from operator_auth."user" where email = $1`, [person.email])).rows[0].n).toBe(0);

    expect((await call(op, "POST", "/sign-in/email", { body: { email: person.email, password: person.password } })).status).toBe(401);
    expect((await signIn(app, operator.email, operator.password)).statusCode).toBe(401);
  });

  it("(ii) a people session is nothing to the operator instance and the reverse — also a cookie value carried across to the other's name", async () => {
    const person = await signUp(app, "proof_cross");
    const operator = await makeOperator();
    const opCookie = cookieHeaderFrom((await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } })).cookies);
    expect(await operatorSession(opCookie)).not.toBeNull();
    expect(await peopleSession(person.cookie)).not.toBeNull();

    expect(await operatorSession(person.cookie)).toBeNull();
    expect(await peopleSession(opCookie)).toBeNull();
    expect((await api(app, { cookie: opCookie }, "GET", "/api/me")).status).toBe(401);
    expect((await call(op, "POST", "/two-factor/enable", { cookie: person.cookie, body: { password: person.password } })).status).toBe(401);

    // The other instance's signed value under this instance's name: a different secret, a token in different tables.
    const peopleValue = valueOf(person.cookie, "better-auth.session_token")!;
    const opValue = valueOf(opCookie, `${OPERATOR_COOKIE_PREFIX}.session_token`)!;
    expect(peopleValue).toBeDefined();
    expect(opValue).toBeDefined();
    expect(await operatorSession(`${OPERATOR_COOKIE_PREFIX}.session_token=${peopleValue}`)).toBeNull();
    expect(await peopleSession(`better-auth.session_token=${opValue}`)).toBeNull();
    // Both cookies sent together (one browser that has both — it never does across two hosts, but even so): each sees only its own.
    const both = `${person.cookie}; ${opCookie}`;
    expect((await operatorSession(both))?.user.email).toBe(operator.email);
    expect((await peopleSession(both))?.user.email).toBe(person.email);
  });

  it("(iii) the cookies never collide: other names, host-only, HttpOnly, SameSite=Strict; on https Secure with the __Secure- prefix", async () => {
    const person = await signUp(app, "proof_cookie");
    const peopleSet = (await signIn(app, person.email, person.password)).headers["set-cookie"];
    const peopleList = Array.isArray(peopleSet) ? peopleSet : [peopleSet!];
    const operator = await makeOperator();
    const opList = (await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } })).cookies;
    expect(opList.length).toBeGreaterThan(0);
    for (const c of opList) {
      expect(c.startsWith(`${OPERATOR_COOKIE_PREFIX}.`)).toBe(true);
      expect(c).toMatch(/;\s*HttpOnly/i);
      expect(c).toMatch(/;\s*SameSite=Strict/i);
      expect(c).not.toMatch(/;\s*Domain=/i);
    }
    for (const c of peopleList) {
      expect(c.startsWith("better-auth.")).toBe(true);
      expect(c).not.toMatch(/;\s*Domain=/i);
    }
    const names = (list: string[]) => list.map((c) => c.split("=")[0]);
    expect(names(opList).filter((n) => names(peopleList).includes(n))).toEqual([]);

    const httpsOperator = await makeOperator(secure);
    const httpsList = (await call(secure, "POST", "/sign-in/email", { body: { email: httpsOperator.email, password: httpsOperator.password } })).cookies;
    expect(httpsList.length).toBeGreaterThan(0);
    for (const c of httpsList) {
      expect(c.startsWith(`__Secure-${OPERATOR_COOKIE_PREFIX}.`)).toBe(true);
      expect(c).toMatch(/;\s*Secure/i);
      expect(c).not.toMatch(/;\s*Domain=/i);
    }
  });

  it("(v) TOTP: enrolment gives a URI and 10 backup codes; a code proves it and rotates the session; a sign-in then waits for a code; a backup code works once", async () => {
    const operator = await makeOperator();
    const first = cookieHeaderFrom((await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } })).cookies);
    const enabled = await call(op, "POST", "/two-factor/enable", { cookie: first, body: { password: operator.password } });
    expect(enabled.status).toBe(200);
    expect(enabled.json.totpURI).toMatch(/^otpauth:\/\/totp\//);
    expect(enabled.json.backupCodes).toHaveLength(10);
    const uri: string = enabled.json.totpURI;

    // A wrong code is refused; the right one proves the authenticator and replaces the session.
    expect((await call(op, "POST", "/two-factor/verify-totp", { cookie: first, body: { code: "000000" === totpCode(uri) ? "111111" : "000000" } })).status).toBe(401);
    const proven = await call(op, "POST", "/two-factor/verify-totp", { cookie: first, body: { code: totpCode(uri) } });
    expect(proven.status).toBe(200);
    const second = cookieHeaderFrom(proven.cookies);
    expect(valueOf(second, `${OPERATOR_COOKIE_PREFIX}.session_token`)).toBeDefined();
    expect(await operatorSession(first)).toBeNull();
    expect((await operatorSession(second))?.user.twoFactorEnabled).toBe(true);

    // A sign-in now gives no session: only the two-factor challenge's cookie.
    expect((await call(op, "POST", "/sign-out", { cookie: second })).status).toBe(200);
    const challenged = await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } });
    expect(challenged.status).toBe(200);
    expect(challenged.json).toMatchObject({ twoFactorRedirect: true, twoFactorMethods: ["totp"] });
    const challenge = cookieHeaderFrom(challenged.cookies.filter((c) => !/Max-Age=0/i.test(c)));
    expect(valueOf(challenge, `${OPERATOR_COOKIE_PREFIX}.session_token`) ?? "").toBe("");
    expect(valueOf(challenge, `${OPERATOR_COOKIE_PREFIX}.two_factor`)).toBeDefined();
    const coded = await call(op, "POST", "/two-factor/verify-totp", { cookie: challenge, body: { code: totpCode(uri) } });
    expect(coded.status).toBe(200);
    expect(await operatorSession(cookieHeaderFrom(coded.cookies))).not.toBeNull();

    // A backup code, once.
    const backup: string = enabled.json.backupCodes[0];
    const again = cookieHeaderFrom((await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } })).cookies.filter((c) => !/Max-Age=0/i.test(c)));
    const byBackup = await call(op, "POST", "/two-factor/verify-backup-code", { cookie: again, body: { code: backup } });
    expect(byBackup.status).toBe(200);
    expect(await operatorSession(cookieHeaderFrom(byBackup.cookies))).not.toBeNull();
    const third = cookieHeaderFrom((await call(op, "POST", "/sign-in/email", { body: { email: operator.email, password: operator.password } })).cookies.filter((c) => !/Max-Age=0/i.test(c)));
    expect((await call(op, "POST", "/two-factor/verify-backup-code", { cookie: third, body: { code: backup } })).status).toBe(401);
  });
});
