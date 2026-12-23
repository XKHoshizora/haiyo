import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { adminOriginFromEnv, runRemoteCommand } from "../src/admin/cli-client.ts";
import { buildApp } from "../src/app.ts";
import { hashInviteCode } from "../src/auth/invites.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, ADMIN_SECRET, OWNER_EMAIL, OWNER_PASSWORD, clearOperators, enrolledOwner, type Owner } from "./helpers/operators.ts";
import { totpCode } from "./helpers/totp.ts";

/**
 * The authenticated CLI's two invite commands (docs/design/2026-12-07-admin-foundation.md §2d "The CLI is a named operator"): `invite:create`
 * and `invite:revoke` sign in over HTTP(S) to the same dispatcher as the admin app — e-mail, password and code read from the terminal
 * (here: piped, never in argv or the environment), the session only for that run — and need no database credential. Against a listening
 * app on 127.0.0.1 whose ADMIN_ORIGIN is that address.
 */
const { app, db } = useApp({ agentWorker: false, env: ADMIN_ENV });
let served: FastifyInstance;
let origin = "";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

beforeAll(async () => {
  const port = await freePort();
  origin = `http://127.0.0.1:${port}`;
  served = await buildApp(
    { config: { ...app.deps.config, admin: { origin, authSecret: ADMIN_SECRET } }, db: app.deps.db },
    { answerFloor: NO_ANSWER_FLOOR, agentWorker: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false },
  );
  await served.listen({ port, host: "127.0.0.1" });
});
afterAll(async () => {
  await served?.close();
});
beforeEach(async () => {
  await clearOperators(db);
});

const cwd = fileURLToPath(new URL("..", import.meta.url));
const tsx = createRequire(import.meta.url).resolve("tsx/cli");

/** Runs the CLI with `stdin` piped in; no database it could reach (the routine commands need none). */
async function cli(args: string[], stdin: string, env: Record<string, string> = { ADMIN_ORIGIN: origin }): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [tsx, "src/cli.ts", ...args],
      { cwd, env: { ...process.env, DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:1/none", ADMIN_ORIGIN: "", ...env } },
      (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
    child.stdin!.end(stdin);
  });
}
const credentials = (owner: Owner) => `${OWNER_EMAIL}\n${OWNER_PASSWORD}\n${totpCode(owner.uri)}\n`;

describe("invite:create and invite:revoke through the dispatcher", () => {
  it("create: signs in as the operator, prints the code once (stdout) and the receipt's hash prefix and operation id (stderr); one audit row by that operator; signed out after", async () => {
    const owner = await enrolledOwner(served, db, origin);
    const before = (await db.query("select count(*)::int as n from operator_auth.session")).rows[0].n;
    const r = await cli(["invite:create", "--uses", "5", "--ttl-hours", "24", "--reason", "trial", "--case", "R-77"], credentials(owner));
    expect(r.stderr).not.toMatch(/error/i);
    expect(r.code).toBe(0);
    const code = r.stdout.trim();
    expect(code).toMatch(/^[A-Za-z0-9_-]{20}$/);
    const prefix = hashInviteCode(code).slice(0, 8);
    expect(r.stderr).toContain(prefix);
    // The link that fills the code in, beside it: on stderr, so that whatever reads stdout gets the code alone, as before.
    expect(r.stderr).toContain(`${app.deps.config.appOrigin}/register#${code}`);
    expect((await db.query("select max_uses from invites where code_hash = $1", [hashInviteCode(code)])).rows).toEqual([{ max_uses: 5 }]);
    const rows = (await db.query("select actor, role, command, outcome, target_ids, reason_category, case_ref, fields from admin_audit where actor <> 'maintenance'")).rows;
    expect(rows).toEqual([{ actor: owner.operatorId, role: "owner", command: "invite.create", outcome: "ok", target_ids: [`invite:${prefix}`], reason_category: "trial", case_ref: "R-77", fields: { uses: 5, ttlHours: 24 } }]);
    expect((await db.query("select browser from security_log where event = 'command'")).rows).toEqual([{ browser: "cli" }]);
    // The run's session is gone; the owner's own browser session is untouched.
    expect((await db.query("select count(*)::int as n from operator_auth.session")).rows[0].n).toBe(before);
    // Nothing secret was printed.
    for (const secret of [OWNER_EMAIL, OWNER_PASSWORD]) expect(r.stdout + r.stderr).not.toContain(secret);

    const revoked = await cli(["invite:revoke", "--prefix", prefix, "--reason", "other"], credentials(owner));
    expect(revoked.code).toBe(0);
    expect(revoked.stdout).toContain(prefix);
    expect(revoked.stdout + revoked.stderr).not.toContain(code);
    expect((await db.query("select revoked_at is not null as r from invites")).rows).toEqual([{ r: true }]);
    const missing = await cli(["invite:revoke", "--prefix", "ffffffffff", "--reason", "other"], credentials(owner));
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toMatch(/no code starts with that prefix/);
    expect((await db.query("select outcome from admin_audit where actor <> 'maintenance' order by id")).rows.map((x) => x.outcome)).toEqual(["ok", "ok", "not_found"]);
  }, 120_000);

  it("refuses before any sign-in: a bad argument, no reason, no ADMIN_ORIGIN; a wrong code signs nobody in and makes nothing", async () => {
    const owner = await enrolledOwner(served, db, origin);
    for (const args of [["invite:create", "--uses", "0", "--reason", "trial"], ["invite:create", "--reason", "because"], ["invite:create"], ["invite:revoke", "--reason", "other"], ["invite:create", "--ttl-hours", "1.5", "--reason", "trial"]]) {
      const r = await cli(args, credentials(owner));
      expect([args.join(" "), r.code === 0]).toEqual([args.join(" "), false]);
    }
    expect((await cli(["invite:create", "--reason", "trial"], credentials(owner), { ADMIN_ORIGIN: "" })).stderr).toMatch(/ADMIN_ORIGIN/);
    const wrong = await cli(["invite:create", "--reason", "trial"], `${OWNER_EMAIL}\n${OWNER_PASSWORD}\n000000\n`);
    expect(wrong.code).not.toBe(0);
    expect(wrong.stderr).toMatch(/sign-in refused/);
    expect((await db.query("select count(*)::int as n from invites")).rows[0].n).toBe(0);
    expect((await db.query("select count(*)::int as n from admin_audit where actor <> 'maintenance'")).rows[0].n).toBe(0);
  }, 120_000);
});

describe("an operator's password and code never leave the back office's own https origin", () => {
  it("ADMIN_ORIGIN must be https for the CLI too, except on this machine", () => {
    for (const bad of ["http://admin.example.org", "http://203.0.113.7:5174"]) expect(() => adminOriginFromEnv({ ADMIN_ORIGIN: bad }), bad).toThrow(/https/);
    for (const ok of ["https://admin.example.org", "http://127.0.0.1:5174", "http://admin.localhost:5174"]) expect(adminOriginFromEnv({ ADMIN_ORIGIN: ok })).toBe(ok);
  });

  it("a redirect is never followed: a 307 would hand the password's POST body to wherever it points", async () => {
    const received: string[] = [];
    const elsewhere = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (c) => void (body += c));
      req.on("end", () => {
        received.push(`${req.method} ${req.url} ${body.length}`);
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      });
    });
    const redirecting = createHttpServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(307, { location: `http://127.0.0.1:${(elsewhere.address() as { port: number }).port}${req.url}` }).end());
    });
    await new Promise<void>((r) => elsewhere.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => redirecting.listen(0, "127.0.0.1", r));
    try {
      const answers = ["operator@example.test", "a-password-000001", "123456"];
      const ask = async () => answers.shift() ?? "";
      await expect(runRemoteCommand(`http://127.0.0.1:${(redirecting.address() as { port: number }).port}`, ask, { name: "invite.create", input: { uses: 1, ttlHours: 1 }, reasonCategory: "test" })).rejects.toThrow();
      expect(received).toEqual([]);
    } finally {
      await new Promise((r) => redirecting.close(r));
      await new Promise((r) => elsewhere.close(r));
    }
  });
});
