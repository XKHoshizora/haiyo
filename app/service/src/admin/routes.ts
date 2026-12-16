import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import type pg from "pg";
import { z } from "zod";
import { sendMail } from "../auth/mailer.ts";
import { AppError } from "../errors.ts";
import { addressKey, clientIp } from "../limits.ts";
import { logSecurity } from "./audit.ts";
import { ADMIN_AUTH_BASE_PATH, OPERATOR_COOKIE_PREFIX, OPERATOR_SESSION_SECONDS, type OperatorAuth } from "./auth.ts";
import { COMMANDS, digested, registerCommandRoutes } from "./commands.ts";
import { operatorNoticeMail } from "./mail.ts";
import { PROOF_FOR, proofHash, type ProofFor } from "./operations.ts";
import { registerReadRoutes } from "./reads/routes.ts";
import { registerSiteRoutes } from "./site-routes.ts";
import { voidFactors } from "./operators.ts";
import { ROLE_PERMISSIONS } from "./permissions.ts";
import { IDLE_SECONDS, betterAuthSession, endSession, recordSession, requireOperator } from "./sessions.ts";

/**
 * The back office's routes on the admin host (docs/design/2026-12-07-admin-foundation.md §2a, §2d): the operators' Better Auth mount
 * under `ADMIN_AUTH_BASE_PATH` for `ADMIN_AUTH_ENDPOINTS` only, and the two session reads. Registered only when `ADMIN_ORIGIN` is set, and
 * tagged `admin` (src/admin/host.ts answers them on the admin host alone). The dispatcher's `/api/admin/commands/*` and the reads are A3/B2.
 */

declare module "fastify" {
  interface FastifyContextConfig {
    /** `admin`: a back-office route, answered on the admin host only; absent: a people's route, answered on the user host only. */
    surface?: "admin";
  }
}

/** Marks a route as the back office's: it answers on the admin host only (src/admin/host.ts). Every other route is the people's. */
export const ADMIN_ROUTE = { surface: "admin" } as const;

/**
 * The operators' endpoints (method and path below `ADMIN_AUTH_BASE_PATH`); every other path there is 404. §2d: sign-in, sign-out, set /
 * reset password (by a setup link only: no self-service reset request, which would let a mailbox alone void an operator's factors) and the
 * two-factor endpoints that enrolment and sign-in need — never `disable`, `get-totp-uri`, `generate-backup-codes`, OTP by mail, or any
 * session read (ours are `/api/admin/session` and `/api/admin/me`). No sign-up.
 */
export const ADMIN_AUTH_ENDPOINTS = [
  "POST /sign-in/email",
  "POST /sign-out",
  "POST /reset-password",
  "POST /two-factor/enable",
  "POST /two-factor/verify-totp",
  "POST /two-factor/verify-backup-code",
] as const;
type Endpoint = (typeof ADMIN_AUTH_ENDPOINTS)[number];

const password = z.string().max(1024);
const storable = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !s.includes("\u0000") && !/\p{Cs}/u.test(s), "not storable");
/** What each endpoint takes; what it parses to is what Better Auth gets (`forward`), so undeclared fields — `trustDevice`, `rememberMe`, `callbackURL` — never reach it. */
const BODIES: Record<Endpoint, z.ZodType> = {
  "POST /sign-in/email": z.object({ email: storable(254), password }),
  "POST /sign-out": z.object({}).nullish(),
  "POST /reset-password": z.object({ token: storable(512), newPassword: password }),
  "POST /two-factor/enable": z.object({ password }),
  // `proof`: the one command this proof is for, as the dialog will send it (its operation id, name, input, reason, case); kept on the new
  // session as the operation id and `proofHash`, never sent to Better Auth. Without it the sign-in proves the factor and authorises nothing.
  "POST /two-factor/verify-totp": z.object({ code: storable(16), proof: PROOF_FOR.optional() }),
  "POST /two-factor/verify-backup-code": z.object({ code: storable(32) }),
};

function forward(endpoint: Endpoint, body: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  switch (endpoint) {
    case "POST /sign-in/email":
      return { email: body!.email, password: body!.password };
    case "POST /two-factor/enable":
      return { password: body!.password, method: "totp" };
    case "POST /two-factor/verify-totp":
    case "POST /two-factor/verify-backup-code":
      return { code: body!.code };
    case "POST /reset-password":
      return { token: body!.token, newPassword: body!.newPassword };
    default:
      return undefined;
  }
}

/** A Better Auth JSON body without any `token` field, at any depth (the session token lives in the HttpOnly cookie alone). */
function withoutTokens(json: string): string {
  const strip = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== "token").map(([k, x]) => [k, strip(x)])) : v;
  try {
    return JSON.stringify(strip(JSON.parse(json)));
  } catch {
    return json;
  }
}

const STATUS_CODES: Record<number, string> = { 401: "unauthenticated", 403: "forbidden", 404: "not_found", 429: "rate_limited" };
function errorCodeOf(status: number, body: string): string {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(code)) return code.toLowerCase();
  } catch {
    // not JSON
  }
  return STATUS_CODES[status] ?? "invalid_request";
}

/** The cookies of a request that are the operators' (`haiyo-admin.*`, `__Secure-haiyo-admin.*`), without the session's when `dropSession`. */
function operatorCookies(header: string | undefined, dropSession: boolean): string | null {
  const kept = (header ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => {
      const name = c.slice(0, c.indexOf("=") < 0 ? c.length : c.indexOf("=")).replace(/^__Secure-/, "");
      if (!name.startsWith(`${OPERATOR_COOKIE_PREFIX}.`)) return false;
      return !(dropSession && /\.session_(token|data)$/.test(name));
    });
  return kept.length > 0 ? kept.join("; ") : null;
}

/** The value of cookie `name` (either prefix form) in a request, URL-decoded. */
function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const c of (header ?? "").split(";")) {
    const at = c.indexOf("=");
    if (at < 0) continue;
    if (c.slice(0, at).trim().replace(/^__Secure-/, "") === name) {
      try {
        return decodeURIComponent(c.slice(at + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** The new session token a Better Auth answer sets (its session cookie with a value), if any. */
function newSessionToken(response: Response): string | null {
  for (const c of response.headers.getSetCookie()) {
    const [pair, ...attrs] = c.split(";");
    const at = pair!.indexOf("=");
    if (pair!.slice(0, at).replace(/^__Secure-/, "") !== `${OPERATOR_COOKIE_PREFIX}.session_token`) continue;
    if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) continue;
    const value = decodeURIComponent(pair!.slice(at + 1));
    if (value !== "") return value.split(".")[0] ?? null;
  }
  return null;
}

/** `response` without its Set-Cookie lines that expire the operators' session cookies (`session_token`, `session_data`). */
function withoutSessionDeletion(response: Response): Response {
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== "set-cookie") headers.append(key, value);
  });
  for (const c of response.headers.getSetCookie()) {
    const [pair, ...attrs] = c.split(";");
    const name = pair!.slice(0, pair!.indexOf("=")).replace(/^__Secure-/, "");
    const deletion = attrs.some((a) => /^\s*max-age=0\s*$/i.test(a));
    if (deletion && (name === `${OPERATOR_COOKIE_PREFIX}.session_token` || name === `${OPERATOR_COOKIE_PREFIX}.session_data`)) continue;
    headers.append("set-cookie", c);
  }
  return new Response(response.body, { status: response.status, headers });
}

/** The session a request carries, with our row of it: whether it is enrolment-only, its original login, and whether its clocks have run out. */
interface Current {
  sessionId: string;
  loginId: string;
  operatorId: string | null;
  enrolmentOnly: boolean;
  loginAt: Date | null;
  over: boolean;
}

/** A refusal decided after Better Auth answered: the transaction commits what Better Auth counted (attempts), our rows stay unwritten. */
class Refusal {
  constructor(readonly status: number, readonly code: string) {}
}

export function registerAdminRoutes(app: FastifyInstance, op: OperatorAuth, opts: { allowInsecureLocal?: boolean } = {}): void {
  const config = app.deps.config;
  const admin = config.admin!;
  const db = app.deps.db;

  // --- throttles (§2d): the people's limiter — 10 a minute per address + account, 60 per address — and 10 a minute per operator account
  // alone, for passwords and codes, so that changing address does not help. Scaled by RATE_LIMIT_SCALE like every limit.
  const per = (n: number) => Math.max(1, Math.round(n * config.rateLimitScale));
  const accounts = new WeakMap<FastifyRequest, string>();
  // (By `addressKey`: an IPv6 client's /64, as every address-keyed limit; the security log keeps the full address.)
  const perAddressAccount = app.createRateLimit({ max: per(10), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `op|${addressKey(req)}|${accounts.get(req) ?? ""}` });
  const perAddress = app.createRateLimit({ max: per(60), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `op|${addressKey(req)}` });
  const perAccount = app.createRateLimit({ max: per(10), timeWindow: "1 minute", keyGenerator: (req: FastifyRequest) => `op-account|${accounts.get(req) ?? ""}` });
  const throttle = async (req: FastifyRequest, account: string | null) => {
    if (account !== null) accounts.set(req, account);
    const results = [await perAddressAccount(req), await perAddress(req), ...(account !== null ? [await perAccount(req)] : [])];
    if (results.some((r) => "isExceeded" in r && r.isExceeded)) throw new AppError(429, "rate_limited");
  };

  /** The login a request is about, for the limiter only (unchecked: Better Auth decides): by address, by its challenge, by its session, by its link. */
  const accountOf = async (endpoint: Endpoint, req: FastifyRequest, current: Current | null): Promise<string | null> => {
    const body = req.body as Record<string, unknown> | null | undefined;
    switch (endpoint) {
      case "POST /sign-in/email":
        return typeof body?.email === "string" ? `email:${body.email.trim().toLowerCase()}` : null;
      case "POST /two-factor/enable":
        return current ? `login:${current.loginId}` : null;
      case "POST /two-factor/verify-totp":
      case "POST /two-factor/verify-backup-code": {
        if (current?.enrolmentOnly && endpoint === "POST /two-factor/verify-totp") return `login:${current.loginId}`;
        const signed = cookieValue(req.headers.cookie, `${OPERATOR_COOKIE_PREFIX}.two_factor`);
        const identifier = signed === undefined ? "" : signed.slice(0, Math.max(0, signed.lastIndexOf(".")));
        if (identifier === "") return null;
        const { rows } = await db.query<{ value: string }>("select value from operator_auth.verification where identifier = $1", [identifier]);
        return rows[0] ? `login:${rows[0].value}` : null;
      }
      case "POST /reset-password": {
        const token = typeof body?.token === "string" ? body.token : "";
        const { rows } = await db.query<{ value: string }>("select value from operator_auth.verification where identifier = $1", [`reset-password:${token}`]);
        return rows[0] ? `login:${rows[0].value}` : null;
      }
      default:
        return null;
    }
  };

  const currentOf = async (req: FastifyRequest): Promise<Current | null> => {
    const found = await betterAuthSession(op, req);
    if (!found) return null;
    const { rows } = await db.query<{ operator_id: string; enrolment_only: boolean; login_at: Date; over: boolean }>(
      `select s.operator_id, s.enrolment_only, s.login_at,
              (now() - s.login_at >= make_interval(secs => $2) or now() - s.activity_at >= make_interval(secs => $3) or o.disabled_at is not null) as over
         from public.operator_sessions s join public.operators o on o.id = s.operator_id where s.session_id = $1`,
      [found.sessionId, OPERATOR_SESSION_SECONDS, IDLE_SECONDS],
    );
    const r = rows[0];
    return { sessionId: found.sessionId, loginId: found.loginId, operatorId: r?.operator_id ?? null, enrolmentOnly: r?.enrolment_only ?? false, loginAt: r?.login_at ?? null, over: r ? r.over : true };
  };

  /** The operator a new Better Auth session belongs to (an active one), on the transaction `t`. */
  const operatorOfSession = async (t: pg.PoolClient, token: string): Promise<{ sessionId: string; loginId: string; operatorId: string } | null> => {
    const { rows } = await t.query<{ id: string; login_id: string; operator_id: string | null; disabled: boolean | null }>(
      `select s.id, s."userId" as login_id, o.id as operator_id, o.disabled_at is not null as disabled
         from operator_auth.session s left join public.operators o on o.login_id = s."userId" where s.token = $1`,
      [token],
    );
    const r = rows[0];
    if (!r) return null;
    if (r.operator_id === null || r.disabled) {
      await endSession(t, r.id);
      return null;
    }
    return { sessionId: r.id, loginId: r.login_id, operatorId: r.operator_id };
  };

  const currents = new WeakMap<FastifyRequest, Current | null>();
  const endpointOf = (req: FastifyRequest): string => {
    const path = (req.url.split("?")[0] ?? "").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
    return `${req.method} ${path.startsWith(ADMIN_AUTH_BASE_PATH) ? path.slice(ADMIN_AUTH_BASE_PATH.length) : path}`;
  };
  const exposed = new Set<string>(ADMIN_AUTH_ENDPOINTS);

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const endpoint = endpointOf(req) as Endpoint;
    const current = currents.get(req) ?? null;
    const valid = current !== null && !current.over && current.operatorId !== null ? current : null;
    // Which session Better Auth may see: an enrolment-only one finishing enrolment (verify-totp rotates it) and the session's own
    // sign-out and enrolment start; never on a sign-in or a challenge's code, which must make a NEW session (a proof replaces the old one).
    const enrolling = valid?.enrolmentOnly === true && (endpoint === "POST /two-factor/verify-totp" || endpoint === "POST /two-factor/enable");
    const keepSession = enrolling || endpoint === "POST /sign-out";
    const cookies = endpoint === "POST /reset-password" ? null : operatorCookies(req.headers.cookie, !keepSession);
    const headers = new Headers({ "content-type": "application/json", origin: req.headers.origin ?? "" });
    if (cookies !== null) headers.set("cookie", cookies);
    const userAgent = req.headers["user-agent"];
    if (typeof userAgent === "string") headers.set("user-agent", userAgent);
    const body = forward(endpoint, req.body as Record<string, unknown> | null | undefined);
    const request = new Request(`${admin.origin}${req.url}`, { method: "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    // Better Auth's writes and ours in one transaction of the operators' pool. It commits whatever Better Auth answered (so a failed code
    // stays counted toward its own lockout); what we add is written only on success.
    const outcome = await op.inTransaction(async (t): Promise<Response | Refusal> => {
      let resetOwner: string | null = null;
      if (endpoint === "POST /reset-password") {
        const { rows } = await t.query<{ id: string }>(
          `select u.id from operator_auth.verification v join operator_auth."user" u on u.id = v.value where v.identifier = $1 for no key update of u`,
          [`reset-password:${(req.body as { token: string }).token}`],
        );
        resetOwner = rows[0]?.id ?? null;
      }
      // A RECOVERY's enrolment (§2d "Lost phone"): an enrolment-only session of a login that still has its factor — made by a backup
      // code. The login keeps asking everyone for a code throughout (`twoFactorEnabled` stays true: the password alone never gets a
      // session, so only this session can enrol), and two steps need a hand, each undone whole unless the step succeeds:
      // - its start: the old authenticator and backup codes go now (Better Auth refuses to enrol beside a verified one);
      // - its end: Better Auth replaces the session only for a login it sees without a factor, so it is shown one — inside this
      //   transaction alone; nobody else ever reads that — and sets the flag again itself with the new session.
      const RECOVERY = "operator_recovery";
      let recovering = false;
      if (enrolling && valid !== null) {
        const loginId = valid.loginId;
        recovering = ((await t.query(`select 1 from operator_auth."user" where id = $1 and "twoFactorEnabled" for no key update`, [loginId])).rowCount ?? 0) === 1;
        if (recovering) {
          await t.query(`savepoint ${RECOVERY}`);
          if (endpoint === "POST /two-factor/enable") await voidFactors(t, loginId, { stillRequired: true });
          else await t.query(`update operator_auth."user" set "twoFactorEnabled" = false where id = $1`, [loginId]);
        }
      }
      const answered = await answer(t, resetOwner);
      if (recovering && (answered instanceof Refusal || answered.status >= 400)) await t.query(`rollback to savepoint ${RECOVERY}`);
      return answered;
    });

    /** Better Auth's answer to this step with what we add to it, on `t` (see `handler`). */
    async function answer(t: pg.PoolClient, resetOwner: string | null): Promise<Response | Refusal> {
      const response = await op.auth.handler(request);
      if (response.status >= 400) return response;
      const token = newSessionToken(response);
      switch (endpoint) {
        case "POST /sign-in/email": {
          // A code is asked for (the login has an authenticator). Better Auth also expires the session cookie it never saw (we did not
          // forward it): that deletion is not passed on, so the session the browser holds stays until the code's sign-in replaces it — a
          // proof abandoned half-way leaves the operator as they were.
          if (token === null) return withoutSessionDeletion(response);
          // A session straight from the password: the login has no authenticator yet — enrolment-only. It replaces the operator's own.
          const s = await operatorOfSession(t, token);
          if (!s) return new Refusal(401, "unauthenticated");
          if (valid !== null && valid.operatorId === s.operatorId) await endSession(t, valid.sessionId);
          await recordSession(t, { sessionId: s.sessionId, operatorId: s.operatorId, loginAt: null, factor: false, proof: null });
          return response;
        }
        case "POST /two-factor/verify-totp": {
          if (token === null) return new Refusal(409, "enrolment_not_rotated");
          const s = await operatorOfSession(t, token);
          if (!s) return new Refusal(401, "unauthenticated");
          // Enrolment (Better Auth replaced the enrolment session) or a proof: the original login is the replaced session's, when that one
          // is still good and the same operator's; the replaced one is void (a proof's, here; an enrolment's, Better Auth did).
          const same = valid !== null && valid.operatorId === s.operatorId && valid.sessionId !== s.sessionId ? valid : null;
          if (same) await endSession(t, same.sessionId);
          const asked = enrolling ? undefined : (req.body as { proof?: ProofFor }).proof;
          // (What the proof's hash covers of the input is the command's to say — `digested`: a key typed into `secret.set` is in no stored
          // hash, whether or not the dialog sent it here.)
          const named = asked !== undefined && Object.hasOwn(COMMANDS, asked.command) ? COMMANDS[asked.command] : undefined;
          const proof = asked === undefined ? null : { operationId: asked.operationId.toLowerCase(), hash: proofHash(asked.command, digested(named, asked.input), asked.reasonCategory, asked.caseRef ?? null) };
          await recordSession(t, { sessionId: s.sessionId, operatorId: s.operatorId, loginAt: same?.loginAt ?? null, factor: true, proof });
          return response;
        }
        case "POST /two-factor/verify-backup-code": {
          // Lost phone (§2d): password + one backup code give an enrolment-only session, and every other session of the operator ends
          // (a recovery revokes sessions). Nothing else changes yet: the login still asks everyone for a code, so the password alone
          // gets nowhere — this session, and only it, enrols the new authenticator (above), which is when the old one and the other
          // codes go. A recovery left unfinished costs nothing.
          if (token === null) return new Refusal(401, "unauthenticated");
          const s = await operatorOfSession(t, token);
          if (!s) return new Refusal(401, "unauthenticated");
          await t.query(`delete from operator_auth.session where "userId" = $1 and id <> $2`, [s.loginId, s.sessionId]);
          await recordSession(t, { sessionId: s.sessionId, operatorId: s.operatorId, loginAt: null, factor: false, proof: null });
          return response;
        }
        case "POST /reset-password": {
          // Every reset (a setup link): Better Auth ended the sessions; the factors and the other links are void too, and the operator is told.
          if (resetOwner !== null) {
            await voidFactors(t, resetOwner);
            await t.query(`delete from operator_auth.verification where value = $1 and identifier like 'reset-password:%'`, [resetOwner]);
            const email = (await t.query<{ email: string }>(`select email from operator_auth."user" where id = $1`, [resetOwner])).rows[0]?.email;
            const notice = operatorNoticeMail("password_set");
            if (email !== undefined) {
              await sendMail(t, "operator_notice", email, notice.subject, notice.body, op.mailPolicy);
              // The answer names the account's address, so the page can fill the sign-in field with it (the owner set a password from
              // the link and then typed another address at the sign-in). It tells the link's holder nothing new: the link was mailed there.
              return new Response(JSON.stringify({ status: true, email }), { status: 200, headers: { "content-type": "application/json" } });
            }
          }
          return response;
        }
        default:
          return response;
      }
    }

    // Every failure: one line, its code only (never an address, a code or a cookie), and one security-log row with the address and the
    // browser family (§2d "Every failure becomes a security-log row").
    const refused = async (status: number, code: string) => {
      req.log.warn({ metric: "operator_auth_refused", endpoint, status, code }, "an operator sign-in step was refused");
      const userAgent = req.headers["user-agent"];
      await logSecurity(db, { event: "auth", code, operatorId: valid?.operatorId ?? null, auditId: null, ip: clientIp(req), userAgent: typeof userAgent === "string" ? userAgent : undefined });
    };
    if (outcome instanceof Refusal) {
      await refused(outcome.status, outcome.code);
      throw new AppError(outcome.status, outcome.code);
    }
    const response = outcome;
    if (response.status >= 400) {
      const text = await response.text();
      await refused(response.status, errorCodeOf(response.status, text));
      if (response.status >= 500) throw new Error(`the operators' Better Auth answered ${response.status}`);
      return reply.code(response.status).send({ error: errorCodeOf(response.status, text) });
    }
    reply.status(response.status);
    response.headers.forEach((value, key) => {
      if (!["set-cookie", "content-length"].includes(key.toLowerCase())) reply.header(key, value);
    });
    for (const cookie of response.headers.getSetCookie()) reply.header("set-cookie", cookie);
    if (!response.body) return reply.send(null);
    const text = await response.text();
    return reply.send(/json/i.test(response.headers.get("content-type") ?? "") ? withoutTokens(text) : text);
  };

  const onRequest = async (req: FastifyRequest) => {
    if (!exposed.has(endpointOf(req))) throw new AppError(404, "not_found");
  };
  const preHandler = async (req: FastifyRequest) => {
    const endpoint = endpointOf(req) as Endpoint;
    if (!exposed.has(endpoint)) throw new AppError(404, "not_found");
    const current = await currentOf(req);
    currents.set(req, current);
    try {
      await throttle(req, await accountOf(endpoint, req, current));
      const parsed = BODIES[endpoint].safeParse(req.body ?? undefined);
      if (!parsed.success) throw new AppError(400, "invalid_request");
      req.body = parsed.data;
      // Enrolment starts from an enrolment-only session alone; a full session has nothing to enrol.
      if (endpoint === "POST /two-factor/enable") {
        if (current === null || current.over || current.operatorId === null) throw new AppError(401, "unauthenticated");
        if (!current.enrolmentOnly) throw new AppError(403, "already_enrolled");
      }
    } catch (err) {
      // A throttled or malformed step is a failure too: its security-log row (a code, the address, the browser family).
      if (err instanceof AppError) {
        const userAgent = req.headers["user-agent"];
        await logSecurity(db, { event: "auth", code: err.code, operatorId: current?.operatorId ?? null, auditId: null, ip: clientIp(req), userAgent: typeof userAgent === "string" ? userAgent : undefined });
      }
      throw err;
    }
  };

  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.post(
    `${ADMIN_AUTH_BASE_PATH}/*`,
    {
      config: ADMIN_ROUTE,
      schema: { params: z.object({ "*": z.string() }), querystring: z.strictObject({}), body: z.record(z.string(), z.unknown()).nullish() },
      onRequest,
      preHandler,
    },
    handler,
  );

  // What the admin app asks first: whose session this is and whether it may only finish enrolment; and the clocks' ends.
  typed.get(
    "/api/admin/session",
    {
      config: ADMIN_ROUTE,
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        response: {
          200: z.object({
            operatorId: z.string(),
            name: z.string(),
            role: z.string(),
            enrolmentOnly: z.boolean(),
            loginEndsAt: z.string(),
            idleEndsAt: z.string(),
          }),
        },
      },
    },
    async (req) => {
      const s = await requireOperator(op, db, req, { allowEnrolment: true });
      return {
        operatorId: s.operatorId,
        name: s.name,
        role: s.role,
        enrolmentOnly: s.enrolmentOnly,
        loginEndsAt: new Date(s.loginAt.getTime() + OPERATOR_SESSION_SECONDS * 1000).toISOString(),
        idleEndsAt: new Date(s.activityAt.getTime() + IDLE_SECONDS * 1000).toISOString(),
      };
    },
  );

  // The signed-in operator and what their role may do (the admin app's `canAccess`, §2b): a full session only.
  typed.get(
    "/api/admin/me",
    {
      config: ADMIN_ROUTE,
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        response: { 200: z.object({ operatorId: z.string(), name: z.string(), role: z.string(), permissions: z.array(z.string()) }) },
      },
    },
    async (req) => {
      const s = await requireOperator(op, db, req);
      return { operatorId: s.operatorId, name: s.name, role: s.role, permissions: [...ROLE_PERMISSIONS[s.role]] };
    },
  );

  // The dispatcher (A3, src/admin/commands.ts) and the reads (B2, src/admin/reads/routes.ts: the person page, the reconciliation).
  registerCommandRoutes(app, op, ADMIN_ROUTE);
  registerReadRoutes(app, op, ADMIN_ROUTE);
  // 供应商 and 模型与功能: the pages' read and their trials (src/admin/site-routes.ts).
  registerSiteRoutes(app, op, ADMIN_ROUTE, { allowInsecureLocal: opts.allowInsecureLocal === true });
}
