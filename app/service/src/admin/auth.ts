import { AsyncLocalStorage } from "node:async_hooks";
import { betterAuth } from "better-auth";
import { twoFactor } from "better-auth/plugins/two-factor";
import type pg from "pg";
import { PRODUCT_NAME } from "../brand.ts";
import type { Queryable } from "../db.ts";
import { RESET_PASSWORD_TTL_SECONDS } from "../auth/mail-copy.ts";
import { sendMail, type MailPolicy } from "../auth/mailer.ts";
import { RESET_LINK_STORAGE } from "../auth/reset-links.ts";
import { wordsPool } from "../words/door.ts";
import { SETUP_PATH, operatorSetupMail } from "./mail.ts";

/**
 * The operators' login (docs/design/2026-12-07-admin-foundation.md §2d): a SECOND Better Auth instance, beside the people's
 * (src/auth/auth.ts) in the same process and database, and sharing nothing with it:
 * - its own pool, whose connections have `search_path=operator_auth` (Better Auth's documented way to put its tables in a schema), so
 *   every unqualified table it names is an operator one; it never joins the people's switchable pool;
 * - its own secret (`ADMIN_AUTH_SECRET`), base URL (`ADMIN_ORIGIN`), base path (`ADMIN_AUTH_BASE_PATH`), trusted origin (that one alone)
 *   and cookie names (`OPERATOR_COOKIE_PREFIX`), host-only, HttpOnly, SameSite=Strict, Secure on https;
 * - the two-factor plugin (TOTP with offline backup codes); no sign-up (operators come from `operator:bootstrap` or `operator.add`), and no own rate limiter (src/admin/routes.ts throttles, as app.ts does for the people).
 * Proven in tests/admin-auth-proof.test.ts (step 0).
 */

/** Where the operators' Better Auth endpoints are mounted (on the admin host only; src/admin/routes.ts lets through an allow-list). */
export const ADMIN_AUTH_BASE_PATH = "/api/admin/auth";
/** The operators' cookie names start with this (`haiyo-admin.session_token`; `__Secure-` before it on https): never a people's name. */
export const OPERATOR_COOKIE_PREFIX = "haiyo-admin";
/** The schema of the operators' Better Auth tables (migration 091). */
export const OPERATOR_SCHEMA = "operator_auth";

/**
 * Connections of the operators' pool. Its work is one operator's sign-in, code checks and session reads (§2h: at most 2 admin reads at
 * once, one operator); two connections, so that the people's 10 (`db.ts`) are never what an operator waits on, and an operator never
 * holds more than two of the database's.
 */
const OPERATOR_POOL_MAX = 2;

/** The original login limit survives session rotations. Better Auth also disables automatic session refresh. */
export const OPERATOR_SESSION_SECONDS = 30 * 24 * 60 * 60;

/** The people's password rule (src/auth/auth.ts): the same bounds for operators, who also need a code. */
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 128;

// --- the operators' own transaction joining (never the people's) --------------------------------------
//
// Bootstrap, recovery and a password set must change the operators' Better Auth tables, our `operators` / `operator_sessions` rows and
// `mail_outbox` together or not at all. Inside `inTransaction` the pool given to Better Auth hands out that transaction's client, and
// turns Better Auth's own begin/commit/rollback into a savepoint (as the people's wrapper does, separately: §2d "it never joins the
// people's switchable pool"). The transaction's `search_path` is `operator_auth, public`: Better Auth's names find the operator tables
// first; `mail_outbox` and our tables are found in public. Anything handed out stops working once the transaction is over.

interface Outer {
  client: pg.PoolClient;
  open: boolean;
}

const SAVEPOINT = "operator_auth_nested";

function nestedSql(text: string): string {
  const t = text.trim().toLowerCase();
  if (t === "begin" || t.startsWith("start transaction")) return `savepoint ${SAVEPOINT}`;
  if (t === "commit") return `release savepoint ${SAVEPOINT}`;
  if (t === "rollback") return `rollback to savepoint ${SAVEPOINT}`;
  return text;
}

export interface OperatorAuthOptions {
  adminOrigin: string;
  secret: string;
  databaseUrl: string;
  statementTimeoutMs?: number;
  acquireTimeoutMs?: number;
  /** Where mail is written outside a transaction of ours: the app's pool (`mail_outbox` is in public). */
  mailDb: Queryable;
  mailPolicy: MailPolicy;
  log: { error(details: Record<string, unknown>, msg: string): void };
}

function buildAuth(o: OperatorAuthOptions, pool: pg.Pool, outer: AsyncLocalStorage<Outer>) {
  const isHttps = new URL(o.adminOrigin).protocol === "https:";
  const origin = new URL(o.adminOrigin).origin;
  const onOuter = (store: Outer, usable: () => boolean) => async (text: string, values?: unknown[]) => {
    if (!store.open) throw new Error("the operators' Better Auth used a transaction of ours after it ended");
    if (!usable()) throw new Error("the operators' Better Auth used a connection after releasing it");
    return store.client.query(nestedSql(text), values);
  };
  const database = {
    async connect() {
      const store = outer.getStore();
      if (store) {
        let released = false;
        return { query: onOuter(store, () => !released), release: () => void (released = true) };
      }
      const client = await pool.connect();
      return { query: (text: string, values?: unknown[]) => client.query(text, values), release: (destroy?: boolean | Error) => client.release(destroy) };
    },
    end: async () => {},
  };
  /** Where a mail is written: the transaction of ours it happens in (it commits with it), else the app's pool. */
  const mailDb = (): Queryable => {
    const store = outer.getStore();
    return store ? ({ query: onOuter(store, () => true) } as unknown as Queryable) : o.mailDb;
  };

  return betterAuth({
    appName: `${PRODUCT_NAME} 运营后台`,
    baseURL: origin,
    basePath: ADMIN_AUTH_BASE_PATH,
    secret: o.secret,
    trustedOrigins: [origin],
    database,
    telemetry: { enabled: false },
    // A setup link is kept as a hash, as the people's reset links are (auth/reset-links.ts).
    verification: RESET_LINK_STORAGE,
    logger: {
      level: "error",
      // A code only, never a message that could carry an address (§2e: never an e-mail, a code or a key in a log).
      log: (_level, _message, ...args) => o.log.error({ code: (args.find((a) => a instanceof Error) as { code?: string } | undefined)?.code }, "operator auth: better-auth reported an error"),
    },
    rateLimit: { enabled: false },
    advanced: {
      cookiePrefix: OPERATOR_COOKIE_PREFIX,
      ipAddress: { disableIpTracking: true },
      useSecureCookies: isHttps,
      // Host-only (Better Auth sets no Domain unless asked), never sent cross-site, never readable by a script.
      defaultCookieAttributes: { sameSite: "strict", httpOnly: true, secure: isHttps },
    },
    session: { expiresIn: OPERATOR_SESSION_SECONDS, disableSessionRefresh: true },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      // An operator's address is proven by the setup link: no password exists until it is used.
      requireEmailVerification: false,
      autoSignIn: false,
      minPasswordLength: MIN_PASSWORD,
      maxPasswordLength: MAX_PASSWORD,
      revokeSessionsOnPasswordReset: true,
      resetPasswordTokenExpiresIn: RESET_PASSWORD_TTL_SECONDS,
      sendResetPassword: async ({ user, token }) => {
        const mail = operatorSetupMail(`${origin}${SETUP_PATH}?token=${encodeURIComponent(token)}`);
        const db = mailDb();
        // Better Auth catches delivery errors. Keep the transaction usable so requireSetupMailQueued can refuse the whole command.
        const joined = outer.getStore();
        if (joined) await db.query("savepoint operator_setup");
        try {
          await sendMail(db, "operator_setup", user.email, mail.subject, mail.body, o.mailPolicy);
        } catch (err) {
          if (!joined) throw err;
          await db.query("rollback to savepoint operator_setup");
        }
        if (joined) await db.query("release savepoint operator_setup");
      },
    },
    plugins: [twoFactor({ issuer: `${PRODUCT_NAME} 运营后台` })],
  });
}

export type OperatorBetterAuth = ReturnType<typeof buildAuth>;

export interface OperatorAuth {
  auth: OperatorBetterAuth;
  pool: pg.Pool;
  /** How the operators' mails are queued (the site's `MAIL_MODE` and hourly cap, as for the people's). */
  mailPolicy: MailPolicy;
  /**
   * Runs `fn` in one transaction on the operators' pool (search_path `operator_auth, public`) that every Better Auth call inside joins;
   * commits on return, rolls back on throw.
   */
  inTransaction<T>(fn: (t: pg.PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function createOperatorAuth(o: OperatorAuthOptions): OperatorAuth {
  const pool = wordsPool({
    connectionString: o.databaseUrl,
    max: OPERATOR_POOL_MAX,
    options: `-c search_path=${OPERATOR_SCHEMA}`,
    ...(o.statementTimeoutMs === undefined ? {} : { statement_timeout: o.statementTimeoutMs }),
    ...(o.acquireTimeoutMs === undefined ? {} : { connectionTimeoutMillis: o.acquireTimeoutMs }),
  });
  pool.on("error", () => {});
  const outer = new AsyncLocalStorage<Outer>();
  const auth = buildAuth(o, pool, outer);
  return {
    auth,
    pool,
    mailPolicy: o.mailPolicy,
    async inTransaction(fn) {
      const client = await pool.connect();
      const store: Outer = { client, open: true };
      try {
        await client.query("begin");
        await client.query(`set local search_path = ${OPERATOR_SCHEMA}, public`);
        const result = await outer.run(store, () => fn(client));
        await client.query("commit");
        return result;
      } catch (err) {
        await client.query("rollback").catch(() => {});
        throw err;
      } finally {
        store.open = false;
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
