import { subscribe } from "../listeners.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { verifyJWT } from "better-auth/crypto";
import { fromNodeHeaders } from "better-auth/node";
import type pg from "pg";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { AppError, isBusy } from "../errors.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { addressKey, failureLock } from "../limits.ts";
import { announcePresence } from "../accounts/announce.ts";
import { withdrawDeletion } from "../accounts/withdraw.ts";
import { hubControl } from "../agents/external/contracts.ts";
import { afterConnectionsEnded, endConnections, lockConnectedAgents } from "../agents/external/detach.ts";
import { leavingSql, operatorDisabledSql } from "../principals/active.ts";
import { clearAddress, findAccountByEmail, lockAccountEmail, removeUnverifiedAccount } from "./accounts.ts";
import { holdUntilFloor, startAnswerClock, type AnswerFloor } from "./answer-floor.ts";
import { endResetLinks, takeBack, undoOfLink } from "./email-change.ts";
import { isVerified, pendingInviteOf, takeInviteUse } from "./invites.ts";
import { RESET_PASSWORD_TTL_SECONDS, VERIFY_EMAIL_TTL_SECONDS, emailChangedMail, resetPasswordMail, verifyEmailMail } from "./mail-copy.ts";
import { mailPolicy, sendMail } from "./mailer.ts";
import { keptResetLink, RESET_LINK_STORAGE, resetLinkIdentifiers } from "./reset-links.ts";
import { takeSignupBrowser, usedSignupBrowser } from "./signup-browser.ts";

export const AUTH_BASE_PATH = "/api/auth";
/**
 * How long a session lives after its LAST use (Better Auth moves its expiry forward at most once a day, `updateAge`'s default of
 * one day, and `requirePrincipal` hands the browser the cookie re-set with it): someone who opens the app at least once in 90 days
 * is never asked for the password again. 90 days is the bound for a lost or forgotten device; sign-out and a password reset end
 * sessions at once whatever this says. A sign-in with `rememberMe: false` keeps Better Auth's one-day, never-extended session.
 */
const SESSION_LIFETIME_SECONDS = 90 * 24 * 60 * 60;

// --- joining Better Auth's writes to an outer transaction -------------------------------
//
// Better Auth talks to Postgres through its own (Kysely) connection handling and cannot be
// handed a transaction. Registration must create the auth user and the `principals` row
// atomically, so the pool given to Better Auth is a thin wrapper: inside `runInTransaction`
// it hands out the caller's transaction client instead of a pooled one, and turns Better
// Auth's own begin/commit/rollback into a savepoint so they nest inside the outer
// transaction instead of ending it. Outside `runInTransaction` it is a plain pool.
//
// The caller's client goes back to the pool when its transaction ends, and may then be serving
// someone else. So everything handed out inside `runInTransaction` stops working the moment its
// callback settles (and a handed-out connection once it is released): a late query throws instead
// of running on a client that is no longer ours.

interface OuterTransaction {
  client: pg.PoolClient;
  /** False once the `runInTransaction` callback has settled. */
  open: boolean;
  /**
   * Announcements to make once the transaction has committed (dropped if it rolls back), when whoever opened it
   * runs them (`answerInTransaction`); without it they are made at once.
   */
  afterCommit?: Array<() => void | Promise<void>>;
}

/** Runs `announce` once the transaction of ours it happens in has committed, or at once outside one. */
function whenCommitted(announce: () => void | Promise<void>): void {
  const queue = outerTx.getStore()?.afterCommit;
  if (queue) queue.push(announce);
  else void announce();
}

const outerTx = new AsyncLocalStorage<OuterTransaction>();

const SAVEPOINT = "better_auth_nested";

function nestedSql(text: string): string {
  const t = text.trim().toLowerCase();
  if (t === "begin" || t.startsWith("start transaction")) return `savepoint ${SAVEPOINT}`;
  if (t === "commit") return `release savepoint ${SAVEPOINT}`;
  if (t === "rollback") return `rollback to savepoint ${SAVEPOINT}`;
  return text;
}

// --- one request through Better Auth: what its hooks and ours tell each other -----------------
//
// Better Auth turns some database failures into its own answers: a statement timeout while creating the
// user becomes 422 FAILED_TO_CREATE_USER, one while reading a session a 500 without the cause. Whether
// the database was merely busy (errors.ts `isBusy`: 503, try again) is only visible where its queries
// run, in the pool below; each call into Better Auth that should know is run under a watch.

interface Watch {
  /** The first failure of Better Auth's database work during the call that means "busy". */
  busy?: unknown;
  /** The first error Better Auth's router answered with (`onAPIError`), for the log. */
  failure?: unknown;
  /** The user a verification link signs in: it was opened in the browser that registered them (signup-browser.ts). */
  signsIn?: string;
  /** The person whose request to delete their account this sign-in took back (`session.create.before`): its answer says so. */
  deletionWithdrawn?: string;
}

const watches = new AsyncLocalStorage<Watch>();

function noteDatabaseError(err: unknown): void {
  const watch = watches.getStore();
  if (watch && watch.busy === undefined && isBusy(err)) watch.busy = err;
}

/** `query`, noting a busy failure for the watch it runs under. */
async function watched<R>(query: () => Promise<R>): Promise<R> {
  try {
    return await query();
  } catch (err) {
    noteDatabaseError(err);
    throw err;
  }
}

/**
 * Runs a direct call into Better Auth (`auth.api.*`). If it fails after any of its database work was busy,
 * that database error is thrown instead of whatever Better Auth made of it, so the caller answers 503.
 */
export async function authCall<T>(fn: () => Promise<T>): Promise<T> {
  const watch: Watch = {};
  try {
    return await watches.run(watch, fn);
  } catch (err) {
    throw watch.busy ?? err;
  }
}

/** Queries on the outer transaction's client while it is ours (and `usable()` holds); a rejection after. */
function onOuter(outer: OuterTransaction, usable: () => boolean = () => true) {
  return async (text: string, values?: unknown[]) => {
    if (!outer.open) throw new Error("Better Auth used a transaction of ours after it ended");
    if (!usable()) throw new Error("Better Auth used a connection after releasing it");
    return watched(() => outer.client.query(nestedSql(text), values));
  };
}

/** The pool Better Auth is given (exported for tests). */
export function switchablePool(pool: pg.Pool) {
  return {
    async connect() {
      const outer = outerTx.getStore();
      if (outer) {
        let released = false;
        return {
          query: onOuter(outer, () => !released),
          release: () => {
            released = true;
          },
        };
      }
      const client = await watched(() => pool.connect());
      return {
        // What Kysely (Better Auth's query layer) uses of a pg client: query(text, values) and release().
        query: (text: string, values?: unknown[]) => watched(() => client.query(text, values)),
        release: (destroy?: boolean | Error) => client.release(destroy),
      };
    },
    end: async () => {},
  };
}

/**
 * Runs `fn` so that every Better Auth call inside it executes on `client`'s transaction. What Better
 * Auth got hold of inside refuses to run once `fn` has settled.
 */
async function joinTransaction<T>(client: pg.PoolClient, fn: () => Promise<T>, afterCommit?: Array<() => void>): Promise<T> {
  const outer: OuterTransaction = { client, open: true, ...(afterCommit ? { afterCommit } : {}) };
  try {
    return await outerTx.run(outer, fn);
  } finally {
    outer.open = false;
  }
}

/** `joinTransaction`, watched like `authCall`: for direct calls into Better Auth (`auth.api.*`). */
export async function runInTransaction<T>(client: pg.PoolClient, fn: () => Promise<T>): Promise<T> {
  return authCall(() => joinTransaction(client, fn));
}

/** Where Better Auth's hooks read and write: the transaction of ours they run in, if any, else the pool. */
function currentDb(db: Queryable): Queryable {
  const outer = outerTx.getStore();
  return outer ? ({ query: onOuter(outer) } as unknown as Queryable) : db;
}

// --- session-ended notifications ------------------------------------------------------

export type SessionEndedListener = (principalId: string, sessionId: string) => void | Promise<void>;

/** Per-app registry (on `Deps.sessions`) of "a session ended" listeners, in the style of `SocialEvents`. */
export interface SessionEvents {
  on(fn: SessionEndedListener): () => void;
  /** Never throws; a listener that throws or rejects is logged. */
  emit(principalId: string, sessionId: string, log: Pick<FastifyBaseLogger, "error">): void;
}

export function createSessionEvents(): SessionEvents {
  const listeners = new Set<SessionEndedListener>();
  return {
    on(fn) {
      return subscribe(listeners, fn);
    },
    emit(principalId, sessionId, log) {
      for (const fn of [...listeners]) {
        try {
          Promise.resolve(fn(principalId, sessionId)).catch((err) => log.error({ err }, "session-ended listener failed"));
        } catch (err) {
          log.error({ err }, "session-ended listener failed");
        }
      }
    },
  };
}

/**
 * Subscribe to "a session was deleted" (sign-out, password reset — once per session —, expiry cleanup) of
 * this app. Returns unsubscribe.
 */
export function onSessionEnded(app: FastifyInstance, fn: SessionEndedListener): () => void {
  return app.deps.sessions.on(fn);
}

/** Never throws: a failure here must not turn a completed sign-out or password reset into an error. */
async function announceSessionEnded(
  db: Queryable,
  sessions: SessionEvents,
  log: Pick<FastifyBaseLogger, "error">,
  session: { id: string; userId: string },
): Promise<void> {
  try {
    const { rows } = await db.query<{ id: string }>("select id from principals where auth_user_id = $1", [session.userId]);
    const principalId = rows[0]?.id;
    // Inside a reset's transaction: only once it has committed, so nobody is told before the session is really gone.
    if (principalId) whenCommitted(() => sessions.emit(principalId, session.id, log));
  } catch (err) {
    // Its sockets are still closed by the heartbeat's session check (sync/hub.ts) within 30 s.
    log.error({ err }, "could not announce an ended session");
  }
}

// --- the Better Auth instance -------------------------------------------------------------

export function createAuth(config: Config, db: Db, sessions: SessionEvents, log: Pick<FastifyBaseLogger, "error"> & Partial<Pick<FastifyBaseLogger, "warn">>) {
  // Mail caused by a registration commits with it and cannot be written once that transaction is over.
  const mailDb = (): Queryable => currentDb(db);
  const warn = log.warn?.bind(log);
  const policy = mailPolicy(config, warn ? { warn: (details, msg) => warn(details, msg) } : undefined);
  const isHttps = new URL(config.appOrigin).protocol === "https:";

  return betterAuth({
    appName: PRODUCT_NAME,
    baseURL: config.appOrigin,
    basePath: AUTH_BASE_PATH,
    secret: config.authSecret,
    trustedOrigins: [config.appOrigin],
    database: switchablePool(db.pool),
    telemetry: { enabled: false },
    // A reset link is kept as a hash (auth/reset-links.ts).
    verification: RESET_LINK_STORAGE,
    // Into the app's log (JSON lines on stdout; nothing under test) instead of the console.
    logger: {
      level: "error",
      log: (_level, message, ...args) => log.error({ err: args.find((a) => a instanceof Error) }, `better-auth: ${message}`),
    },
    // What the mount answered with goes to the watch: a busy database becomes 503, anything else that made
    // it answer 5xx is logged with the request (registerAuthRoutes). Better Auth then logs nothing itself.
    onAPIError: {
      onError: (err) => {
        const watch = watches.getStore();
        if (!watch) return;
        watch.failure ??= err;
        noteDatabaseError(err);
        noteDatabaseError((err as { cause?: unknown } | null)?.cause);
      },
    },
    // One source of truth for throttling: @fastify/rate-limit in app.ts.
    rateLimit: { enabled: false },
    advanced: {
      // Better Auth reads no client address (it would trust X-Forwarded-For) and stores none on sessions;
      // the limiters in front of it key on `addressKey` (src/limits.ts).
      ipAddress: { disableIpTracking: true },
      // Stated, not inherited from a library default: no cross-site POST carries the session (CSRF is
      // also refused by the Origin check in app.ts), scripts cannot read it, and https deployments
      // send it over TLS only (with the __Secure- name prefix).
      useSecureCookies: isHttps,
      defaultCookieAttributes: { sameSite: "lax", httpOnly: true, secure: isHttps },
      // A session and its login are read in one statement, not two: every signed-in request of everybody begins with this read.
      database: { joins: true },
    },
    session: { expiresIn: SESSION_LIFETIME_SECONDS },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      autoSignIn: false,
      minPasswordLength: 10,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: RESET_PASSWORD_TTL_SECONDS,
      sendResetPassword: async ({ user, token }) => {
        const link = `${config.appOrigin}/reset-password?token=${encodeURIComponent(token)}`;
        const mail = resetPasswordMail(link);
        // The account's e-mail may have changed since it was found under this one (email-change.ts). Its row is read again and held until the
        // mail is written: a change that commits first leaves nothing to send here, one that comes after ends the link it finds.
        const queue = async (t: Queryable) => {
          const { rowCount } = await t.query(`select 1 from "user" where id = $1 and email = $2 for share`, [user.id, user.email]);
          if (rowCount === 0) await t.query("delete from verification where identifier = $1", [keptResetLink(token)]);
          else await sendMail(t, "reset_password", user.email, mail.subject, mail.body, policy, mail.html);
        };
        const q = mailDb();
        await (q === db ? db.tx(queue) : queue(q));
      },
    },
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      expiresIn: VERIFY_EMAIL_TTL_SECONDS,
      // After a correct password only, so it reveals nothing about which accounts exist; this is the resend path.
      sendOnSignIn: true,
      sendVerificationEmail: async ({ user, url }) => {
        const mail = verifyEmailMail(url);
        const queue = (q: Queryable) => sendMail(q, "verify_email", user.email, mail.subject, mail.body, policy, mail.html);
        const q = mailDb();
        if (q !== db) {
          // Registration creates the pending note in this same transaction, after the mail.
          await queue(q);
          return;
        }
        // A resend and the sweep decide under the same lock. Never queue a link for a replaced account.
        await db.tx(async (t) => {
          await lockAccountEmail(t, user.email);
          const account = await findAccountByEmail(t, user.email);
          if (account?.userId !== user.id || account.verified) return;
          if (await queue(t)) await t.query("update pending_invites set created_at = now() where principal_id = $1", [account.principalId]);
        });
      },
    },
    hooks: {
      // A verification link opened in the browser that registered lets the person in: verifying has just succeeded (the user is read again),
      // and the session is made as a sign-in makes one, the hook below included. An account that may have none (disabled meanwhile) is
      // verified as ever, and hears why at the sign-in.
      after: createAuthMiddleware(async (ctx) => {
        const signsIn = ctx.path === "/verify-email" ? watches.getStore()?.signsIn : undefined;
        if (signsIn === undefined) return;
        const user = await ctx.context.internalAdapter.findUserById(signsIn);
        if (!user?.emailVerified) return;
        try {
          await setSessionCookie(ctx, { session: await ctx.context.internalAdapter.createSession(user.id), user });
        } catch (err) {
          if (!(err instanceof APIError)) throw err;
        }
      }),
    },
    databaseHooks: {
      session: {
        // A disabled person (the back office's 停用账号, src/admin/commands/people.ts) gets no session: a sign-in with the right password —
        // Better Auth checks it before it makes one — answers 401 `account_disabled`, the line the sign-in shows (B34 review B9). A session
        // a sign-in makes as the disable commits is ended by the restore (`person.restore`).
        // A person who asked to delete their account and signs in again within their 14 days (accounts/deletion.ts): the right password
        // brings everything back — the request is withdrawn here, before the session exists, so the session is an ordinary one. What the
        // request ended (replies at work, errands) stays ended, as after an operator's restore. An erased account has no login to sign in
        // with.
        create: {
          before: async (session) => {
            const { rows } = await currentDb(db).query<{ id: string; disabled: boolean; leaving: boolean }>(
              `select p.id, ${operatorDisabledSql("p")} as disabled, ${leavingSql("p")} as leaving from principals p where p.auth_user_id = $1`,
              [session.userId],
            );
            if (rows[0]?.disabled) throw new APIError("UNAUTHORIZED", { code: "ACCOUNT_DISABLED", message: "account disabled" });
            // Past the 14 days (or on the erasure list) the request is final: the account no longer exists for its sign-in.
            if (rows[0]?.leaving) {
              if (!(await withdrawDeletion(currentDb(db), session.userId))) throw new APIError("UNAUTHORIZED", { code: "ACCOUNT_DELETED", message: "account deleted" });
              const watch = watches.getStore();
              if (watch) watch.deletionWithdrawn = rows[0].id;
            }
          },
        },
        // On the transaction a reset runs in (registerAuthRoutes), so it needs no second pool connection.
        delete: { after: async (session) => announceSessionEnded(currentDb(db), sessions, log, session) },
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

// --- HTTP mount (Better Auth's Fastify integration: forward the request to `auth.handler`) -----

type Limiter = (req: FastifyRequest) => Promise<void>;

/** Lower-cased, trimmed e-mail, or undefined when not a string or not of a plausible length. */
function normalisedEmail(email: unknown): string | undefined {
  if (typeof email !== "string") return undefined;
  const normalised = email.trim().toLowerCase();
  return normalised.length > 0 && normalised.length <= 254 ? normalised : undefined;
}

/** The e-mail of a request body (sign-in, reset request). */
const bodyEmail = (req: FastifyRequest): string | undefined =>
  normalisedEmail((req.body as { email?: unknown } | null | undefined)?.email);

/** The e-mail a verification link names (its token's payload, unchecked: only a limiter key). */
const linkEmail = (req: FastifyRequest): string | undefined => {
  const token = (req.query as { token?: unknown } | undefined)?.token;
  return typeof token === "string" ? normalisedEmail(verificationTokenEmail(token)) : undefined;
};

/**
 * Two counters per request: 10/min per client address + e-mail (so hammering one account never locks out
 * another), and a looser 60/min per address (so one address cannot spray many accounts). Both times `scale`.
 * A missing or malformed e-mail falls back to the address-only key. The address is `addressKey`'s (an IPv6
 * client's /64): Better Auth itself never sees one (`disableIpTracking`, its own limiter off). `emailOf` finds
 * the request's e-mail. Resolves to whether either counter is over (both always count the request).
 */
function accountAndIpCounters(app: FastifyInstance, scale: number, emailOf: (req: FastifyRequest) => string | undefined = bodyEmail) {
  const per = (n: number) => ({ max: Math.max(1, Math.round(n * scale)), timeWindow: "1 minute" });
  const perAccount = app.createRateLimit({ ...per(10), keyGenerator: (req: FastifyRequest) => `${addressKey(req)}|${emailOf(req) ?? ""}` });
  const perIp = app.createRateLimit({ ...per(60), keyGenerator: addressKey });
  return async (req: FastifyRequest): Promise<boolean> => {
    const results = [await perAccount(req), await perIp(req)];
    return results.some((r) => "isExceeded" in r && r.isExceeded);
  };
}

/** `accountAndIpCounters` as a limiter: 429 `rate_limited` when either is over. */
function accountAndIpLimiter(app: FastifyInstance, scale: number, emailOf?: (req: FastifyRequest) => string | undefined): Limiter {
  const over = accountAndIpCounters(app, scale, emailOf);
  return async (req) => {
    if (await over(req)) throw new AppError(429, "rate_limited");
  };
}

/**
 * Failed sign-ins one account may have, whatever addresses they come from: 10 in a window of 10 minutes that starts with the first
 * failure (the count times `RATE_LIMIT_SCALE`). 10 is the back office's per-account number (admin/routes.ts) and Windows 11's default
 * account lockout threshold; 10 minutes is Windows 11's default lockout duration and counter reset (Microsoft KB5020282). So one
 * account can be guessed at most about 1 440 times a day however many addresses an attacker rotates through, and its owner, held up
 * by someone else's guesses, waits at most 10 minutes — or resets the password, which works throughout and gives the account a rest
 * (nothing counted until its next successful sign-in or 10 minutes), so the owner is in with the new password at once.
 */
export const SIGN_IN_FAILURES = 10;
export const SIGN_IN_LOCK_MS = 10 * 60_000;

/**
 * A Better Auth JSON body without any `token` field, at any depth, with what we add to it (`more`), if anything. Sign-in returns the session token
 * in its body; the HttpOnly cookie already carries the session, and a script must never see it.
 */
function withoutTokens(json: string, more?: Record<string, unknown>): string {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "token").map(([k, x]) => [k, strip(x)]));
    }
    return v;
  };
  try {
    const body = strip(JSON.parse(json));
    return JSON.stringify(more ? { ...(body as object), ...more } : body);
  } catch {
    return json;
  }
}

const STATUS_CODES: Record<number, string> = { 401: "unauthenticated", 403: "forbidden", 404: "not_found", 429: "rate_limited" };

/** Better Auth's error code ("INVALID_EMAIL_OR_PASSWORD") as our snake_case; its message text is never forwarded. */
function errorCodeOf(status: number, body: string): string {
  try {
    const code = (JSON.parse(body) as { code?: unknown }).code;
    if (typeof code === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(code)) return code.toLowerCase();
  } catch {
    // not JSON: fall through to the status
  }
  return STATUS_CODES[status] ?? "invalid_request";
}

/** Text Postgres can store and a URL can carry: no NUL, no lone surrogate. */
const storableText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !s.includes("\u0000") && !/\p{Cs}/u.test(s), "not storable");

/**
 * Where Better Auth may send the browser afterwards: a path on this site (not `//host` or `/\host`, which
 * browsers read as another host) or a URL on the app's own origin. Better Auth would refuse other origins
 * too, but answers some malformed values with a 500.
 */
function appRedirect(appOrigin: string) {
  const own = new URL(appOrigin).origin;
  return storableText(2048).refine((s) => {
    if (/[\\\p{Cc}]/u.test(s)) return false;
    if (s.startsWith("/")) return !s.startsWith("//");
    try {
      return new URL(s).origin === own;
    } catch {
      return false;
    }
  }, "not a redirect on this site");
}

/**
 * The Better Auth endpoints reachable under `/api/auth` (method and path below it); every other path there is
 * 404 `not_found`. Notably absent: `/sign-up/email`, which would bypass invites and principal creation.
 */
export const AUTH_ENDPOINTS = [
  "POST /sign-in/email",
  "POST /sign-out",
  "GET /verify-email",
  "POST /request-password-reset",
  "POST /reset-password",
] as const;
type AuthEndpoint = (typeof AUTH_ENDPOINTS)[number];

interface Endpoint {
  limit: Limiter | null;
  /** The query string, exactly (it is forwarded as sent, so nothing undeclared may be in it). */
  query: z.ZodType;
  /** The JSON body; what it parses to is what Better Auth receives (undeclared fields are dropped). */
  body: z.ZodType;
  /** Its success is the same for every e-mail and must take as long for each: held back to the answer floor. */
  floor?: true;
  /**
   * Decides, before any transaction is opened, whether Better Auth's handling of this request runs inside one of
   * ours: the work to wrap it in (what to lock before `handle`, what to write after it), or null to just hand the
   * request on. An error rolls back unless the work explicitly commits a recovery.
   */
  transaction?: (req: FastifyRequest) => Promise<TransactionWork | null>;
  /** Has Better Auth handle the request (`handle`) and answers it, with nothing of ours held meanwhile. */
  around?: (req: FastifyRequest, handle: () => Promise<Response>) => Promise<Response>;
  /** Once the reply is sent, whatever answered it (Better Auth, a limiter, a schema, an error): its status. */
  settle?: (req: FastifyRequest, status: number) => void;
}

/** A recovery can succeed even when the client receives an error, such as a refused invitation. */
type TransactionAnswer = Response | { commit: Response };
/** Better Auth's handling (`handle`) inside a transaction of ours, which its queries join. */
type TransactionWork = (t: Tx, handle: () => Promise<Response>) => Promise<TransactionAnswer>;

/** Thrown to roll back an `answerInTransaction` whose answer is a failure, carrying that answer out. */
class Unsuccessful extends Error {
  constructor(readonly response: Response) {
    super("unsuccessful answer");
  }
}

/**
 * The answer to a verification link whose invite ran out (or was revoked) after the sign-up: Better Auth's own shape for
 * a failed link (a redirect to the callback with `error`), or its JSON code when the link names no callback.
 */
function inviteRunOutAnswer(callbackURL: string | undefined, appOrigin: string): Response {
  if (callbackURL === undefined) {
    return new Response(JSON.stringify({ code: "INVITE_USED_UP" }), { status: 400, headers: { "content-type": "application/json" } });
  }
  const url = new URL(callbackURL, appOrigin);
  url.searchParams.set("error", "INVITE_USED_UP");
  return new Response(null, { status: 302, headers: { location: url.toString() } });
}

/** The answer to a reset link that is not good (now), in Better Auth's own shape. */
const refusedLink = (code: "INVALID_TOKEN" | "EMAIL_TAKEN"): Response => Response.json({ code }, { status: 400 });

/** Runs `fn` in a transaction of ours that Better Auth's queries join. */
async function answerInTransaction(db: Db, fn: (t: Tx) => Promise<TransactionAnswer>): Promise<Response> {
  // Announcements made inside (ended sessions) wait for the commit; a rollback drops them.
  const afterCommit: Array<() => void | Promise<void>> = [];
  let response: Response;
  try {
    response = await db.tx((t) =>
      joinTransaction(
        t,
        async () => {
          const answer = await fn(t);
          if ("commit" in answer) return answer.commit;
          if (answer.status >= 400) throw new Unsuccessful(answer);
          return answer;
        },
        afterCommit,
      ),
    );
  } catch (err) {
    if (err instanceof Unsuccessful) return err.response;
    throw err;
  }
  for (const announce of afterCommit) await announce();
  return response;
}

/**
 * The user a reset link (its verification row: auth/reset-links.ts) belongs to, with that user's row
 * locked for the rest of the transaction; null for a link that does not exist. (`for update`: the reset may go on to change its
 * e-mail, which takes that lock.)
 */
async function lockResetLinkOwner(t: Tx, token: string): Promise<{ userId: string; email: string } | null> {
  const { rows } = await t.query<{ userId: string; email: string }>(
    `select u.id as "userId", u.email from verification v join "user" u on u.id = v.value
      where v.identifier = any($1::text[])
        for update of u`,
    [resetLinkIdentifiers(token)],
  );
  return rows[0] ?? null;
}

/** The password stored for `email` (its hash), or null: no such account. */
async function storedPassword(q: Queryable, email: string): Promise<string | null> {
  const { rows } = await q.query<{ password: string | null }>(
    `select a.password from "user" u join account a on a."userId" = u.id and a."providerId" = 'credential' where u.email = $1`,
    [email],
  );
  return rows[0]?.password ?? null;
}

/**
 * A sign-in of `email` (`handle`) whose session does not outlive the password it was given for. Better Auth checks the password and then
 * makes the session, each by itself: a reset that commits in between has ended the account's sessions before this one is there. So once
 * the session is made, the password stored must still be the one from before the check, read behind the lock a reset holds
 * (`lockResetLinkOwner`); a reset that begins after that finds the session and ends it. If it is another one, the session goes and the
 * answer is a wrong password's.
 */
async function signInUnlessReset(db: Db, email: string, handle: () => Promise<Response>): Promise<Response> {
  const checked = await storedPassword(db, email);
  const response = await handle();
  if (!response.ok) return response;
  const { token } = (await response.clone().json()) as { token: string };
  const stands = await db.tx(async (t) => {
    await t.query(`select 1 from "user" where email = $1 for share`, [email]);
    if ((await storedPassword(t, email)) === checked) return true;
    await t.query("delete from session where token = $1", [token]);
    return false;
  });
  return stands ? response : new Response(JSON.stringify({ code: "INVALID_EMAIL_OR_PASSWORD" }), { status: 401, headers: { "content-type": "application/json" } });
}

/**
 * The e-mail a verification link's token names: its JWT payload, read without checking the signature (Better Auth
 * checks it and refuses the link if it is wrong). Null when it names none.
 */
function verificationTokenEmail(token: string): string | null {
  try {
    const payload: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    const email = (payload as { email?: unknown } | null)?.email;
    return typeof email === "string" ? email : null;
  } catch {
    return null;
  }
}

/** Mounts Better Auth at `/api/auth/*` for `AUTH_ENDPOINTS` only (registration is POST /api/register). */
export function registerAuthRoutes(app: FastifyInstance, rateLimitScale: number, answerFloor: AnswerFloor): void {
  // Sign-in: the address counters, and the account's failures (`SIGN_IN_FAILURES`). Every request counts toward the address
  // counters; an attempt with an e-mail is counted as failed before Better Auth sees it and given back once its answer is anything
  // but a wrong password (`settle`), so attempts sent at once cannot all pass before any has failed. The lock is the same for an
  // e-mail nobody has (its attempts are counted alike), so it says nothing about which accounts exist; it is checked first, so a
  // locked account hears when it may try again rather than "too often".
  const signInCounters = accountAndIpCounters(app, rateLimitScale);
  const failures = failureLock(Math.max(1, Math.round(SIGN_IN_FAILURES * rateLimitScale)), SIGN_IN_LOCK_MS);
  const counted = new WeakMap<FastifyRequest, { email: string; forgive: () => void }>();
  const signIn: Limiter = async (req) => {
    const over = await signInCounters(req);
    const email = bodyEmail(req);
    const until = email === undefined ? null : failures.lockedUntil(email);
    if (until !== null) throw new AppError(429, "sign_in_locked", { availableAt: new Date(until).toISOString() });
    if (over) throw new AppError(429, "rate_limited");
    if (email !== undefined) counted.set(req, { email, forgive: failures.count(email) });
  };
  const settleSignIn = (req: FastifyRequest, status: number) => {
    const attempt = counted.get(req);
    if (attempt === undefined || status === 401) return; // 401: a wrong e-mail or password, which stays counted
    if (status < 400) failures.clear(attempt.email);
    else attempt.forgive();
  };
  /** The account a successful reset link was for (its e-mail): the reset proves its owner is back, so its sign-in lock ends. */
  const resetOwners = new WeakMap<FastifyRequest, string>();
  const resetRequest = accountAndIpLimiter(app, rateLimitScale);
  const verifyLink = accountAndIpLimiter(app, rateLimitScale, linkEmail);
  const redirect = appRedirect(app.deps.config.appOrigin);
  // Better Auth validates the values itself (e-mail format, password length, token); these schemas bound
  // the shape and keep out what it would choke on. Passwords are only hashed, never stored, so any text goes.
  const password = z.string().max(1024);
  const noQuery = z.strictObject({});
  const noBody = z.object({}).nullish();
  const endpoints: Record<AuthEndpoint, Endpoint> = {
    "POST /sign-in/email": {
      limit: signIn,
      query: noQuery,
      body: z.object({ email: storableText(254), password, callbackURL: redirect.optional(), rememberMe: z.boolean().optional() }),
      around: (req, handle) => {
        const email = bodyEmail(req);
        return email === undefined ? handle() : signInUnlessReset(app.deps.db, email, handle);
      },
      settle: settleSignIn,
    },
    "POST /sign-out": { limit: null, query: noQuery, body: noBody },
    "GET /verify-email": {
      // Like sign-in, per client address + the e-mail the link names, and per address.
      limit: verifyLink,
      query: z.strictObject({ token: storableText(4096), callbackURL: redirect.optional() }),
      body: noBody,
      // Better Auth checks the link's account by e-mail and then marks whatever account has that e-mail verified.
      // A registration replacing an unverified account holds the address's lock (accounts.ts), so a link to the
      // replaced account can never verify its replacement in between. Only a link Better Auth will accept is worth
      // a transaction and that lock: its signature and expiry are checked first (the same check Better Auth makes),
      // so a forged or stale link costs no connection and never queues in front of a registration.
      transaction: async (req) => {
        const payload = await verifyJWT((req.query as { token: string }).token, app.deps.config.authSecret);
        const email = typeof payload?.email === "string" ? payload.email : null;
        if (email === null) return null;
        const callbackURL = (req.query as { callbackURL?: string }).callbackURL;
        return async (t, handle) => {
          await lockAccountEmail(t, email);
          // The code this account signed up with takes its use now, as the account becomes real, in this
          // transaction. A code that ran out or was revoked since the sign-up refuses the verification (rolled back).
          const pending = await pendingInviteOf(t, email);
          // The browser that registered is let in by its link (the hook of `createAuth`). Also when the account is verified already: what
          // opened the link first may have been the mailbox's scanner. A link mailed for an account since replaced signs in nobody.
          const linked = await findAccountByEmail(t, email);
          const here = linked !== null && (payload?.userId === undefined || payload.userId === linked.userId) && (await takeSignupBrowser(t, req.headers.cookie, linked.userId));
          if (here) watches.getStore()!.signsIn = linked.userId;
          /** The answer, the browser's secret taken from it where it was used: as its record, which goes with this transaction. */
          const answered = (response: Response) => {
            if (here) response.headers.append("set-cookie", usedSignupBrowser(app.deps.config.appOrigin));
            return response;
          };
          if (pending) await t.query("savepoint before_verification");
          const response = await handle();
          if (pending && response.status < 400 && (await isVerified(t, pending.userId))) {
            if (!(await takeInviteUse(t, pending))) {
              // The mail link proved this exact account. Undo verification but keep the address locked while
              // freeing the failed sign-up's handle. Registration itself must never reveal whose handle it was.
              await t.query("rollback to savepoint before_verification");
              const account = await findAccountByEmail(t, email);
              if (account?.userId === pending.userId) {
                const affected = await removeUnverifiedAccount(t, account);
                if (affected.length) whenCommitted(() => app.deps.social.emit(affected, req.log));
              }
              // Commit the cleanup for the JSON error (400) as well as the redirect (302).
              return { commit: answered(inviteRunOutAnswer(callbackURL, app.deps.config.appOrigin)) };
            }
          }
          // Only a successful redirect to our verification page carries an explicit success marker. A browser nobody was signed in to goes
          // on to the sign-in there: the address it was for comes along, after the `#`, where no log and no referrer holds it.
          const location = response.headers.get("location");
          if (location === "/verify" || location === `${app.deps.config.appOrigin}/verify`) {
            response.headers.set("location", `${location}?verified=1${response.headers.has("set-cookie") ? "" : `#${encodeURIComponent(email)}`}`);
          }
          // (A failed one is rolled back, the record's removal with it.)
          return response.status < 400 ? answered(response) : response;
        };
      },
    },
    "POST /request-password-reset": {
      limit: resetRequest,
      query: noQuery,
      body: z.object({ email: storableText(254), redirectTo: redirect.optional() }),
      floor: true,
    },
    "POST /reset-password": {
      limit: null,
      query: noQuery,
      body: z.object({ newPassword: password, token: storableText(512) }),
      // Better Auth keeps one row per reset request and spends only the link used: a reset ends all the others of
      // that account too. One reset per account at a time (its user row is locked first), so of two links used at
      // once the second finds itself already gone.
      // A link back to an e-mail (email-change.ts) changes the sign-in e-mail besides. The address is locked before the user row, so the
      // link is looked at once without a lock, for the address, and again behind both.
      transaction: async (req) => async (t, handle) => {
        const { token } = req.body as { token: string };
        const seen = await undoOfLink(t, token);
        if (seen !== null) await lockAccountEmail(t, seen.oldEmail);
        const owner = await lockResetLinkOwner(t, token);
        const undo = seen === null ? null : await undoOfLink(t, token);
        // (Void since it was looked at: never an ordinary reset of the account at the e-mail it has now.)
        if (seen !== null && (undo === null || owner === null)) return refusedLink("INVALID_TOKEN");
        const affected = undo !== null && owner !== null ? await clearAddress(t, undo.oldEmail, owner.userId) : [];
        // Somebody else signs in with that address by now. Nothing is changed and the link not spent: it works once they have left it.
        if (affected === null) return refusedLink("EMAIL_TAKEN");
        // (Before the sessions go: `lockConnectedAgents` says why.)
        const agents = owner === null ? [] : await lockConnectedAgents(t, owner.userId);
        const response = await handle();
        if (response.ok && owner !== null) {
          if (undo !== null) await takeBack(t, undo, owner.userId);
          await endResetLinks(t, owner.userId);
          // As it ends every sign-in: every computer paired and every assistant connected by URL (a stolen account's connections do not
          // outlive its recovery). From the commit on they are refused; what is left then — closing the sockets, ending their replies — is
          // never the reset's failure.
          const ended = await endConnections(t, owner.userId, agents);
          whenCommitted(() => afterConnectionsEnded(app, hubControl(), ended));
          if (undo !== null) {
            const mail = emailChangedMail(undo.oldEmail, null);
            await sendMail(t, "email_changed", owner.email, mail.subject, mail.body, mailPolicy(app.deps.config, app.log), mail.html);
            if (affected.length > 0) whenCommitted(() => app.deps.social.emit(affected, req.log));
          }
          resetOwners.set(req, undo?.oldEmail ?? owner.email);
          // (The page tells the owner to connect them again, and only one who had any; and which e-mail it is now, when it is another.)
          const disconnected = ended.agents.length + ended.bare.length > 0;
          if (disconnected || undo !== null) return Response.json({ status: true, ...(disconnected ? { disconnected } : {}), ...(undo !== null ? { email: undo.oldEmail } : {}) });
        }
        return response;
      },
      // Once it has committed (the answer is a success): the account rests — its failed sign-ins are forgotten and none is counted
      // until its next successful sign-in or `SIGN_IN_LOCK_MS`, whichever is first — so its owner signs in with the new password
      // whatever someone else keeps sending meanwhile (review B1: a plain clear was refilled within a second by a polling guesser).
      settle: (req, status) => {
        const email = resetOwners.get(req);
        if (status < 400 && email !== undefined) failures.rest(normalisedEmail(email) ?? email);
      },
    },
  };
  const exposed = new Map<string, Endpoint>(Object.entries(endpoints));
  const endpointOf = (req: FastifyRequest): string => {
    const path = (req.url.split("?")[0] ?? "").replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
    return `${req.method} ${path.startsWith(AUTH_BASE_PATH) ? path.slice(AUTH_BASE_PATH.length) : path}`;
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const url = new URL(req.url, `http://${req.headers.host ?? "localhost"}`);
    const request = new Request(url, {
      method: req.method,
      headers: fromNodeHeaders(req.headers),
      ...(req.body === undefined || req.body === null ? {} : { body: JSON.stringify(req.body) }),
    });
    const endpoint = exposed.get(endpointOf(req))!; // preHandler: it exists
    const handle = () => app.auth.handler(request);
    const watch: Watch = {};
    const response = await watches.run(watch, async () => {
      const work = endpoint.transaction ? await endpoint.transaction(req) : null;
      if (work) return answerInTransaction(app.deps.db, (t) => work(t, handle));
      return endpoint.around ? endpoint.around(req, handle) : handle();
    });
    // They are there again: whoever has a chat with them is told, as when they left (accounts/deletion.ts).
    if (watch.deletionWithdrawn !== undefined) await announcePresence(app.deps, req.log, watch.deletionWithdrawn);
    if (response.status >= 400) {
      const body = await response.text();
      // To the error handler (errors.ts): a busy database is 503 `busy`, anything else a logged 500 `internal`.
      if (watch.busy !== undefined) throw watch.busy;
      if (response.status >= 500) {
        throw new Error(`Better Auth answered ${response.status} ${body.slice(0, 200)}`, { cause: watch.failure });
      }
      return reply.code(response.status).send({ error: errorCodeOf(response.status, body) });
    }
    if (endpoint.floor) await holdUntilFloor(req, answerFloor);
    reply.status(response.status);
    response.headers.forEach((value, key) => {
      // The body may be rewritten below, so its length is Fastify's to state.
      if (!["set-cookie", "content-length"].includes(key.toLowerCase())) reply.header(key, value);
    });
    for (const cookie of response.headers.getSetCookie()) reply.header("set-cookie", cookie);
    if (!response.body) return reply.send(null);
    const text = await response.text();
    return reply.send(/json/i.test(response.headers.get("content-type") ?? "") ? withoutTokens(text, watch.deletionWithdrawn ? { deletionWithdrawn: true } : undefined) : text);
  };
  const onRequest = async (req: FastifyRequest) => {
    if (!exposed.has(endpointOf(req))) throw new AppError(404, "not_found");
  };
  // After body parsing, because the limiter keys on the e-mail in the body. The limiter counts malformed
  // requests too; then the endpoint's own schemas decide (400 before Better Auth sees anything).
  const preHandler = async (req: FastifyRequest) => {
    // The body is in: an answer floor counts from here, however late the client sent it.
    await startAnswerClock(req);
    const endpoint = exposed.get(endpointOf(req));
    if (!endpoint) throw new AppError(404, "not_found");
    await endpoint.limit?.(req);
    const query = endpoint.query.safeParse(req.query);
    const body = endpoint.body.safeParse(req.body ?? undefined);
    if (!query.success || !body.success) throw new AppError(400, "invalid_request");
    req.body = body.data;
  };
  // After the reply, however it was answered (a 503 or 500 thrown to the error handler included).
  const onResponse = async (req: FastifyRequest, reply: FastifyReply) => {
    exposed.get(endpointOf(req))?.settle?.(req, reply.statusCode);
  };
  // The mount's own schemas only bound the shape; each endpoint's schemas above are checked in preHandler.
  const schema = {
    params: z.object({ "*": z.string() }),
    querystring: z.object({}).catchall(z.union([z.string(), z.array(z.string())])),
  };
  const typed = app.withTypeProvider<ZodTypeProvider>();
  typed.get(`${AUTH_BASE_PATH}/*`, { schema, onRequest, preHandler, onResponse }, handler);
  typed.post(
    `${AUTH_BASE_PATH}/*`,
    { schema: { ...schema, body: z.record(z.string(), z.unknown()).nullish() }, onRequest, preHandler, onResponse },
    handler,
  );
}
