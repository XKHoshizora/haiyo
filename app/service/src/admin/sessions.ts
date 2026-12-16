import type { FastifyRequest } from "fastify";
import { fromNodeHeaders } from "better-auth/node";
import type { Queryable } from "../db.ts";
import { AppError } from "../errors.ts";
import { OPERATOR_SESSION_SECONDS, type OperatorAuth } from "./auth.ts";
import type { Role } from "./permissions.ts";

/**
 * The three server-side clocks of an operator session (docs/design/2026-12-07-admin-foundation.md §2d), kept in `operator_sessions`
 * (migration 091), one row per Better Auth session of the operators' instance, and decided on the database's clock:
 * - the original login: 12 hours (`OPERATOR_SESSION_SECONDS`), kept across every replacement of the session;
 * - the last deliberate activity: 30 minutes (`IDLE_SECONDS`); a request marked `BACKGROUND_HEADER` does not count;
 * - the last factor proof: a `money` or `stops-someone` command needs one made for its operation id and exactly that command as asked
 *   (migration 115's `proof_hash`) within 5 minutes (`PROOF_SECONDS`), used once (`consumeProof`); a command never renews it.
 * A session whose row says `enrolment_only` (a password alone, or a backup code) may only finish enrolment.
 */

/** Idle limit: OWASP gives 15–30 minutes as the common range for low-risk applications, and the back office's reads are metadata (§2d). */
// (Revision 5, 2026-12-10: 7 days, was 30 minutes — see `OPERATOR_SESSION_SECONDS`.)
export const IDLE_SECONDS = 7 * 24 * 60 * 60;
/** A factor proof's life: OWASP gives 2–5 minutes for high-value applications (§2d). */
export const PROOF_SECONDS = 5 * 60;
/**
 * The pages of the site's models and vendors (docs/design/2026-12-16-admin-models-and-services.md §2): password and code once per 15
 * minutes there, not at every save (GitHub's sudo mode keeps two hours) — a command that says so (`Command.proofWindow`) takes the
 * session's last factor proof within this long. Points, people's accounts and whatever makes somebody a new recipient of people's words
 * still take a proof made for exactly that operation.
 */
export const PAGE_PROOF_SECONDS = 15 * 60;
/** A request the admin app makes by itself (a refresh, a poll), not the operator: it never moves the activity clock (§2d). */
export const BACKGROUND_HEADER = "x-admin-background";

export interface OperatorSession {
  sessionId: string;
  operatorId: string;
  name: string;
  role: Role;
  enrolmentOnly: boolean;
  loginAt: Date;
  activityAt: Date;
  factorAt: Date | null;
}

/**
 * Writes the row of a new operator session. `loginAt` null: the original login is now (a sign-in); else the replaced session's (an
 * enrolment, a proof). `factor`: a code was proven by this sign-in (now is the last factor proof), for the one command `proof` names when
 * the admin app named one (its operation id and `proofHash`); without a factor the session is enrolment-only.
 */
export async function recordSession(
  q: Queryable,
  s: { sessionId: string; operatorId: string; loginAt: Date | null; factor: boolean; proof: { operationId: string; hash: string } | null },
): Promise<void> {
  const proof = s.factor ? s.proof : null;
  await q.query(
    `insert into public.operator_sessions (session_id, operator_id, login_at, activity_at, factor_at, proof_operation_id, proof_hash, enrolment_only)
     values ($1, $2, coalesce($3::timestamptz, now()), now(), case when $4::boolean then now() end, $5::uuid, $6, not $4::boolean)`,
    [s.sessionId, s.operatorId, s.loginAt, s.factor, proof?.operationId ?? null, proof?.hash ?? null],
  );
}

/** Ends one operator session (its row goes with it, by cascade). */
export async function endSession(q: Queryable, sessionId: string): Promise<void> {
  await q.query("delete from operator_auth.session where id = $1", [sessionId]);
}

/** The operator session of a request as Better Auth knows it (signature, expiry), or null; nothing is checked of our clocks here. */
export async function betterAuthSession(op: OperatorAuth, req: FastifyRequest): Promise<{ sessionId: string; loginId: string } | null> {
  if (req.headers.cookie === undefined) return null;
  const found = await op.auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
  return found ? { sessionId: found.session.id, loginId: found.user.id } : null;
}

interface Row {
  session_id: string;
  operator_id: string;
  name: string;
  role: Role;
  disabled: boolean;
  enrolment_only: boolean;
  login_at: Date;
  activity_at: Date;
  factor_at: Date | null;
  over: boolean;
}

/**
 * The operator session a request carries, after all three clocks (§2d): 401 `unauthenticated` without one (or one we never recorded, or
 * of a disabled operator: ended), 401 `session_expired` when the original login or the idle clock has run out (ended), 403
 * `enrolment_required` for an enrolment-only session unless `allowEnrolment`. A request not marked `BACKGROUND_HEADER` moves the
 * activity clock.
 */
export async function requireOperator(op: OperatorAuth, db: Queryable, req: FastifyRequest, opts: { allowEnrolment?: boolean } = {}): Promise<OperatorSession> {
  const found = await betterAuthSession(op, req);
  if (!found) throw new AppError(401, "unauthenticated");
  const { rows } = await db.query<Row>(
    `select s.session_id, s.operator_id, o.name, o.role, o.disabled_at is not null as disabled, s.enrolment_only, s.login_at, s.activity_at, s.factor_at,
            (now() - s.login_at >= make_interval(secs => $2) or now() - s.activity_at >= make_interval(secs => $3)) as over
       from public.operator_sessions s join public.operators o on o.id = s.operator_id
      where s.session_id = $1`,
    [found.sessionId, OPERATOR_SESSION_SECONDS, IDLE_SECONDS],
  );
  const row = rows[0];
  if (!row || row.disabled) {
    await endSession(db, found.sessionId);
    throw new AppError(401, "unauthenticated");
  }
  if (row.over) {
    await endSession(db, found.sessionId);
    throw new AppError(401, "session_expired");
  }
  if (row.enrolment_only && opts.allowEnrolment !== true) throw new AppError(403, "enrolment_required");
  let activityAt = row.activity_at;
  if (req.headers[BACKGROUND_HEADER] === undefined) {
    const moved = await db.query<{ activity_at: Date }>("update public.operator_sessions set activity_at = now() where session_id = $1 returning activity_at", [row.session_id]);
    activityAt = moved.rows[0]?.activity_at ?? activityAt;
  }
  return {
    sessionId: row.session_id,
    operatorId: row.operator_id,
    name: row.name,
    role: row.role,
    enrolmentOnly: row.enrolment_only,
    loginAt: row.login_at,
    activityAt,
    factorAt: row.factor_at,
  };
}

/** Whether the session's last factor proof is within `seconds` (`PAGE_PROOF_SECONDS`): not spent, only read. */
export async function factorWithin(q: Queryable, sessionId: string, seconds: number): Promise<boolean> {
  const { rowCount } = await q.query("select 1 from public.operator_sessions where session_id = $1 and factor_at > now() - make_interval(secs => $2)", [sessionId, seconds]);
  return (rowCount ?? 0) === 1;
}

/** When the session's last factor proof stops opening the pages of `PAGE_PROOF_SECONDS` (ISO), or null when it does not now. */
export async function pageProofUntil(q: Queryable, sessionId: string): Promise<string | null> {
  const { rows } = await q.query<{ until: Date | null }>(
    "select factor_at + make_interval(secs => $2) as until from public.operator_sessions where session_id = $1 and factor_at > now() - make_interval(secs => $2)",
    [sessionId, PAGE_PROOF_SECONDS],
  );
  return rows[0]?.until ? rows[0].until.toISOString() : null;
}

/**
 * Uses the session's factor proof for `operationId` asked as `hash` (src/admin/operations.ts `proofHash`: the command, its input, reason
 * and case): true once, when the proof was made for exactly that within `PROOF_SECONDS`; it is spent then (a command never renews it,
 * §2d). For the dispatcher, inside the command's transaction (a refusal rolls the spend back with everything else: the proof stays good
 * for what it was made for, and only for that).
 */
export async function consumeProof(q: Queryable, sessionId: string, operationId: string, hash: string): Promise<boolean> {
  const { rowCount } = await q.query(
    `update public.operator_sessions set proof_operation_id = null, proof_hash = null
      where session_id = $1 and proof_operation_id = $2::uuid and proof_hash = $3 and factor_at > now() - make_interval(secs => $4)`,
    [sessionId, operationId, hash, PROOF_SECONDS],
  );
  return (rowCount ?? 0) === 1;
}
