import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { bootstrapOwner } from "../../src/admin/operators.ts";
import type { Db } from "../../src/db.ts";
import { totpCode } from "./totp.ts";

/**
 * Operators for the back office's tests (the dispatcher's, A3): a browser on the admin host with its cookies, and an owner made the way
 * the real one is — bootstrap, the setup link, a password, an authenticator enrolled — then signed in. Like tests/admin-auth.test.ts's
 * own (which keeps its copy), for an admin origin of the caller's choice (a listening app on 127.0.0.1 for the CLI).
 */
export const ADMIN_ORIGIN = "http://admin.localhost:5174";
export const ADMIN_SECRET = "operator-secret-operator-secret-0000000";
export const ADMIN_ENV = { ADMIN_ORIGIN, ADMIN_AUTH_SECRET: ADMIN_SECRET };
export const OWNER_EMAIL = "owner@example.test";
export const OWNER_PASSWORD = "owner-password-0001";

export interface Answer {
  status: number;
  json: any;
  setCookies: string[];
}

export class Browser {
  private jar = new Map<string, string>();
  constructor(
    private readonly target: () => FastifyInstance,
    private readonly origin: string = ADMIN_ORIGIN,
  ) {}
  get cookie(): string {
    return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  async call(method: "GET" | "POST", url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    const res = await this.target().inject({
      method,
      url,
      headers: { host: new URL(this.origin).host, ...(method === "POST" ? { origin: this.origin } : {}), ...(this.jar.size > 0 ? { cookie: this.cookie } : {}), ...headers },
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

/** The token of the newest setup link mailed to `email`. */
async function setupToken(db: Pick<Db, "query">, email: string): Promise<string> {
  const { rows } = await db.query<{ body: string }>("select body from mail_outbox where recipient = $1 and kind = 'operator_setup' order by id desc limit 1", [email]);
  const link = /https?:\/\/\S+/.exec(rows[0]?.body ?? "")?.[0];
  if (!link) throw new Error("no setup mail");
  return new URL(link).searchParams.get("token")!;
}

/** What a proof is made for (the dialog's command, as it will send it): the operation id, the command, its input, reason and case. */
export interface ProofFor {
  operationId: string;
  command: string;
  input: Record<string, unknown>;
  reasonCategory: string;
  caseRef?: string;
}

export interface Owner {
  operatorId: string;
  b: Browser;
  uri: string;
  /** A new password + code sign-in in `b`, bound to one command when given (the dialog's proof for a dangerous command). */
  prove(proof?: ProofFor): Promise<Answer>;
}

/** Bootstrap, setup link, password, enrolment: a fully enrolled owner, signed in. */
export async function enrolledOwner(app: FastifyInstance, db: Pick<Db, "query">, origin: string = ADMIN_ORIGIN): Promise<Owner> {
  const { operatorId } = await bootstrapOwner(app.operatorAuth!, { email: OWNER_EMAIL, name: "所有者" });
  const b = new Browser(() => app, origin);
  expect((await b.call("POST", "/api/admin/auth/reset-password", { token: await setupToken(db, OWNER_EMAIL), newPassword: OWNER_PASSWORD })).status).toBe(200);
  expect((await b.call("POST", "/api/admin/auth/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD })).status).toBe(200);
  const enabled = await b.call("POST", "/api/admin/auth/two-factor/enable", { password: OWNER_PASSWORD });
  expect(enabled.status).toBe(200);
  const uri: string = enabled.json.totpURI;
  expect((await b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(uri) })).status).toBe(200);
  const prove = async (proof?: ProofFor) => {
    const first = await b.call("POST", "/api/admin/auth/sign-in/email", { email: OWNER_EMAIL, password: OWNER_PASSWORD });
    expect(first.json).toMatchObject({ twoFactorRedirect: true });
    return b.call("POST", "/api/admin/auth/two-factor/verify-totp", { code: totpCode(uri), ...(proof ? { proof } : {}) });
  };
  return { operatorId, b, uri, prove };
}

/** A person of the people's site, for the back office's tests: a verified login, a principal and an account. */
export interface Person {
  id: string;
  handle: string;
  email: string;
}

/**
 * Makes a person directly in the database (with `ADMIN_ORIGIN` set this app answers the people's routes on the user host only, and the
 * back office needs nothing of a person but these rows): `name` lower-cased is the handle and the address's local part.
 */
export async function makePerson(db: Pick<Db, "query">, name: string): Promise<Person> {
  const handle = name.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 24);
  const email = `${handle}@example.test`;
  const login = `login-${randomUUID()}`;
  await db.query(`insert into public."user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, $2, $3, true, now(), now())`, [login, name, email]);
  const id = (await db.query<{ id: string }>("insert into principals (kind, handle, display_name, auth_user_id) values ('human', $1, $2, $3) returning id", [handle, name, login])).rows[0]!.id;
  await db.query("insert into accounts (principal_id) values ($1)", [id]);
  return { id, handle, email };
}

/** Empties the operators' tables (the harness's clean-up does not reach the schema operator_auth). */
export async function clearOperators(db: Pick<Db, "query">): Promise<void> {
  await db.query(
    `delete from operator_auth."twoFactor"; delete from operator_auth.session; delete from operator_auth.account; delete from operator_auth.verification; delete from public.admin_operations; delete from public.operators; delete from operator_auth."user"`,
  );
}

/** The structured log lines a captured `logStream` received, parsed. */
export function parsedLines(lines: string[]): Array<Record<string, any>> {
  return lines.flatMap((l) => {
    try {
      return [JSON.parse(l) as Record<string, any>];
    } catch {
      return [];
    }
  });
}
