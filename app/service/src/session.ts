import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { fromNodeHeaders } from "better-auth/node";
import { z } from "zod";
import { noteTimeZone } from "./accounts/zone.ts";
import { authCall } from "./auth/auth.ts";
import { mayChangeEmail } from "./auth/email-change.ts";
import type { Queryable } from "./db.ts";
import { AppError } from "./errors.ts";
import { acceptanceFields, assertCurrentVersions, LEGAL_VERSIONS, recordAcceptance, termsAccepted } from "./legal.ts";
import { memoryChoice, memoryModelUsable } from "./memory/call.ts";
import { MEMORY_LANGUAGE_CODES } from "./memory/language.ts";
import { memorySettings } from "./memory/store.ts";
import { leavingSql, operatorDisabledSql, principalDisabledSql } from "./principals/active.ts";
import { handleChangeAvailableAt } from "./principals/store.ts";
import { NOTIFICATION_DETAILS, shownNotificationDetail } from "./push/detail.ts";
import { perPrincipalLimit } from "./limits.ts";

export interface Principal {
  id: string;
  handle: string;
  displayName: string;
  avatarVersion: number;
  email: string;
  sessionId: string;
}

/**
 * SQL boolean: the person whose `principals` row is aliased `p` accepted the terms and the privacy policy in force — their versions the
 * statement's `$2` and `$3` (`LEGAL_VERSIONS.terms`, `.privacy`). One reading, for `requirePrincipal` and `accountEligible` alike.
 */
const TERMS_ACCEPTED_SQL = "exists (select 1 from terms_acceptances t where t.principal_id = p.id and t.terms_version = $2 and t.privacy_version = $3)";

/**
 * THE ACCOUNT'S OWN GATES, for work done for a person WITHOUT a session of theirs — a paired computer acting for its owner
 * (agents/external/chat.ts, the plugin page's own chat): what `requirePrincipal` asks of the account behind a session, read the same way —
 * a person (not an Agent), with a verified e-mail, not disabled by an operator, and — while the site requires them (`legalRequired`,
 * `config.legal.required`) — the terms and the privacy policy in force accepted. False for no such person.
 */
export async function accountEligible(q: Queryable, principalId: string, legalRequired: boolean): Promise<boolean> {
  const { rows } = await q.query<{ verified: boolean; disabled: boolean; accepted: boolean }>(
    `select u."emailVerified" as verified, ${principalDisabledSql("p")} as disabled, ${TERMS_ACCEPTED_SQL} as accepted
       from principals p join "user" u on u.id = p.auth_user_id
      where p.id = $1 and p.kind = 'human'`,
    [principalId, LEGAL_VERSIONS.terms, LEGAL_VERSIONS.privacy],
  );
  const r = rows[0];
  return r !== undefined && r.verified === true && !r.disabled && (r.accepted || !legalRequired);
}

/** The `Set-Cookie` values Better Auth answered a request's session lookup with, until its reply is sent. */
const sessionCookies = new WeakMap<FastifyRequest, string[]>();

/**
 * Every reply carries the session cookie its request's `requirePrincipal` had re-set: a session is extended by whichever signed-in
 * request comes first on a new day (not only `GET /api/me`), and its cookie must follow, or the browser drops it at the expiry of the
 * sign-in. Also on an error reply (the extension has happened). Only a map lookup per reply: no statement, nothing logged.
 * Registered before any route (app.ts).
 */
export function relaySessionCookies(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    for (const cookie of sessionCookies.get(req) ?? []) void reply.header("set-cookie", cookie);
    return payload;
  });
}

/**
 * The only way a handler learns who is acting: the session cookie, resolved by Better Auth.
 * Throws 401 `unauthenticated` for no/expired/revoked sessions, unverified e-mail, or a user without a principal;
 * a busy database is 503 `busy` (authCall), as everywhere.
 *
 * And 403 `terms_required` while the account has not accepted the terms and the privacy policy in force (src/legal.ts),
 * read in the same query: every signed-in route, the socket's ticket included, waits for the acceptance. Only what the
 * question itself needs passes `beforeTerms` (`GET /api/me`, `POST /api/me/terms`; signing out is Better Auth's own route).
 * Only while the site requires them (`LEGAL.required`, config.ts `LegalConfig`); off, nobody is refused for them.
 */
export async function requirePrincipal(req: FastifyRequest, { beforeTerms = false }: { beforeTerms?: boolean } = {}): Promise<Principal> {
  const { headers, response: session } = await authCall(() =>
    req.server.auth.api.getSession({ headers: fromNodeHeaders(req.headers), returnHeaders: true }),
  );
  // The cookie Better Auth re-set (the session extended, once a day at most; or a dead session's cookie cleared) goes out with
  // whatever this request answers, by `relaySessionCookies`: without it the browser would drop the cookie at its old expiry.
  const cookies = headers.getSetCookie();
  if (cookies.length > 0) sessionCookies.set(req, cookies);
  if (!session || !session.user.emailVerified) throw new AppError(401, "unauthenticated");
  const { db } = req.server.deps;
  const { rows } = await db.query<{ id: string; handle: string; display_name: string; avatar_version: number; disabled: boolean; leaving: boolean; accepted: boolean }>(
    `select p.id, p.handle, p.display_name, p.avatar_version, ${operatorDisabledSql("p")} as disabled, ${leavingSql("p")} as leaving, ${TERMS_ACCEPTED_SQL} as accepted
       from principals p where p.auth_user_id = $1`,
    [session.user.id, LEGAL_VERSIONS.terms, LEGAL_VERSIONS.privacy],
  );
  const row = rows[0];
  if (!row) throw new AppError(401, "unauthenticated");
  // An account an operator disabled (停用账号, `principals.disabled_at`; design §3, boundary Session): no request of it does anything. The
  // disable deleted its sessions; one made since (a sign-in with the right password) is deleted here, at its first use — the sign-in page
  // asks `GET /api/me` at once and says so (401 `account_disabled`: the web's sign-in line); every other tab falls back to signed out.
  if (row.disabled) {
    await db.query(`delete from "session" where id = $1`, [session.session.id]);
    throw new AppError(401, "account_disabled");
  }
  // An account its person asked to delete (accounts/deletion.ts): the request ended every session, and a sign-in since brought it back
  // before its session was made (auth/auth.ts, the session hook). A session that is still here anyway is one that was being made as the
  // request committed: it ends, as the request meant.
  if (row.leaving) {
    await db.query(`delete from "session" where id = $1`, [session.session.id]);
    throw new AppError(401, "unauthenticated");
  }
  // The account the page names (`X-Account`: the web names the account its data layer runs for): a request for another account than
  // this session's — someone else signed in in this browser since — is answered with nothing of this one's and does nothing as it
  // (T2 fix 3, S1). Checked here, where every signed-in route reads its session, before any of the route's work.
  const named = req.headers["x-account"];
  if (typeof named === "string" && named !== row.id) throw new AppError(409, "account_changed");
  if (!row.accepted && !beforeTerms && req.server.deps.config.legal.required) throw new AppError(403, "terms_required");
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.display_name,
    avatarVersion: row.avatar_version,
    email: session.user.email,
    sessionId: session.session.id,
  };
}

/**
 * Which of `sessionIds` still exist and have not expired. Sign-out and password reset delete the row
 * (and announce it through `onSessionEnded`); expiry only shows here, so long-lived connections ask.
 */
export async function liveSessions(q: Queryable, sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const { rows } = await q.query<{ id: string }>(
    `select id from "session" where id = any($1::text[]) and "expiresAt" > now()`,
    [sessionIds],
  );
  return new Set(rows.map((r) => r.id));
}

/** What `p` sees of their own account and its settings: `GET /api/me`, and the file of their own data (src/mydata/). */
export async function accountView({ db, config }: Pick<FastifyInstance["deps"], "db" | "config">, p: Principal) {
  const { newNotes, dream, memoryLanguage, memoryModel: chosen } = await memorySettings(db, p.id);
  // A paid site model stored before such a choice was refused is no choice, here as in the calls (`memoryChoice`); the row is left as it is.
  const memoryModel = memoryChoice(config, chosen);
  const usable = await memoryModelUsable(db, config, p.id, memoryModel);
  // What a notification shows on their phones (push/detail.ts): `full` until they choose; `none` on a schema without the setting
  // (what the pushes then say).
  const notificationDetail = await shownNotificationDetail(db, p.id);
  // When the handle may be changed again (once a year); null: now.
  const handleChangeAt = await handleChangeAvailableAt(db, p.id);
  return {
    id: p.id,
    handle: p.handle,
    displayName: p.displayName,
    avatarVersion: p.avatarVersion,
    email: p.email,
    newNotes,
    memoryModel,
    memoryModelUsable: usable,
    dream,
    memoryLanguage,
    notificationDetail,
    handleChangeAvailableAt: handleChangeAt === null ? null : handleChangeAt.toISOString(),
  };
}

export function registerSessionRoutes(app: FastifyInstance): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  // Accepting the terms: a budget of its own, like every write (10 a minute).
  const termsLimit = perPrincipalLimit(app, 10);
  api.get(
    "/api/me",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        response: {
          200: z.object({
            id: z.string(),
            handle: z.string(),
            displayName: z.string(),
            avatarVersion: z.number(),
            email: z.string(),
            newNotes: z.enum(["auto", "vault", "open"]),
            memoryModel: z
              .union([
                z.object({ source: z.literal("site"), id: z.string() }),
                z.object({ source: z.literal("provider"), providerId: z.string(), model: z.string() }),
              ])
              .nullable(),
            memoryModelUsable: z.boolean(),
            dream: z.boolean(),
            memoryLanguage: z.enum(MEMORY_LANGUAGE_CODES).nullable(),
            notificationDetail: z.enum(NOTIFICATION_DETAILS),
            handleChangeAvailableAt: z.string().nullable(),
            emailChangeable: z.boolean(),
            termsRequired: z.boolean(),
            termsAccepted: z.boolean(),
          }),
        },
      },
    },
    async (req) => {
      // Also before the acceptance: it is what tells the web to ask.
      const p = await requirePrincipal(req, { beforeTerms: true });
      const { db, config } = app.deps;
      // The zone the client says it is in (`X-Time-Zone`): kept when it is a real one and changed (accounts/zone.ts; never fails this).
      await noteTimeZone(db, req, p.id);
      // False: the terms or the privacy policy has a version this account has not accepted (or it was made before them).
      const accepted = await termsAccepted(db, p.id);
      return {
        ...(await accountView(app.deps, p)),
        // Whether the page offers 「更换」 beside their sign-in e-mail (auth/email-change.ts).
        emailChangeable: await mayChangeEmail(app.deps, p.id),
        // Whether the site asks for them at all (`LEGAL.required`): false, and nobody is asked, whatever `termsAccepted` says.
        termsRequired: config.legal.required,
        termsAccepted: accepted,
      };
    },
  );

  // The signed-in person accepts the documents in force (asked at sign-in when `termsAccepted` is false): src/legal.ts.
  api.post(
    "/api/me/terms",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: z.object(acceptanceFields),
        response: { 200: z.object({ termsAccepted: z.literal(true) }) },
      },
    },
    async (req) => {
      const p = await requirePrincipal(req, { beforeTerms: true });
      await termsLimit(req, p.id);
      assertCurrentVersions(req.body);
      await recordAcceptance(app.deps.db, p.id);
      return { termsAccepted: true as const };
    },
  );
}
