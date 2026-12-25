import type { Queryable, Tx } from "../db.ts";
import { sendMail } from "../auth/mailer.ts";
import { RESET_LINKS } from "../auth/reset-links.ts";
import { writeAudit, type AuditRow, type OtherAction } from "./audit.ts";
import type { OperatorAuth } from "./auth.ts";
import { operatorNoticeMail } from "./mail.ts";
import type { Role } from "./permissions.ts";

/**
 * The operators themselves (docs/design/2026-12-07-admin-foundation.md §2d): the one-time bootstrap of the owner, the sole owner's
 * recovery, the voiding of an operator's factors, and the one rule that keeps the back office reachable — the last active owner can never
 * be disabled or demoted. Nothing here logs or returns an address.
 */

export type RefusedCode = "operator_exists" | "no_such_operator" | "not_an_owner" | "operator_disabled" | "last_owner" | "own_account" | "setup_mail_not_queued" | "operator_changed";

export class OperatorRefused extends Error {
  constructor(readonly code: RefusedCode) {
    super(
      {
        operator_exists: "an operator exists already: bootstrap is for an empty back office only",
        no_such_operator: "no operator has that address",
        not_an_owner: "that operator is not an owner: an owner resets other operators",
        operator_disabled: "that operator is disabled",
        last_owner: "that would leave no active owner: the last owner can never be disabled or demoted",
        own_account: "nobody changes their own role or disables themselves",
        operator_changed: "that operator has set a password since the page was read",
        setup_mail_not_queued: "the setup link could not be queued for delivery: nothing was changed — try again later",
      }[code],
    );
  }
}

/**
 * Voids an operator login's second factor (inside the caller's transaction): the authenticator and every backup code (`twoFactor`), the
 * flag that makes sign-in ask for a code, and any sign-in challenge in flight. The operator then enrols again from scratch — from a
 * password-only session, which is right after a setup link (it proved the mailbox) and ONLY then.
 * `stillRequired` (a recovery by backup code, src/admin/routes.ts): the flag stays, so the password alone still gets nowhere; the one
 * recovery session enrols the new authenticator.
 */
export async function voidFactors(t: Queryable, loginId: string, opts: { stillRequired?: boolean } = {}): Promise<void> {
  await t.query(`delete from operator_auth."twoFactor" where "userId" = $1`, [loginId]);
  if (opts.stillRequired !== true) await t.query(`update operator_auth."user" set "twoFactorEnabled" = false, "updatedAt" = now() where id = $1`, [loginId]);
  await t.query(`delete from operator_auth.verification where value = $1 and (identifier like '2fa-%' or identifier like 'trust-device-%')`, [loginId]);
}

/**
 * Refuses (`setup_mail_not_queued`: the caller's transaction rolls back, so nothing was changed) unless a setup mail for `email` was
 * written on `t`, in this transaction (its `created_at` is the transaction's `now()`), and is queued — in `resend` mode a mail over the
 * hourly cap is not written at all (auth/mailer.ts `sendMail`), and the link in it is the ONLY way in after a bootstrap or a recovery:
 * voiding the old credentials for a link nobody receives would lock the owner out. (An earlier setup mail still queued is not this one.)
 */
async function requireSetupMailQueued(t: Queryable, email: string): Promise<void> {
  const { rows } = await t.query<{ status: string }>(
    "select status from public.mail_outbox where lower(recipient) = $1 and kind = 'operator_setup' and created_at = now() order by id desc limit 1",
    [email],
  );
  if (rows[0]?.status !== "queued") throw new OperatorRefused("setup_mail_not_queued");
}

/**
 * A maintenance command's audit row (§2d "Maintenance commands are recorded as actor `maintenance`"), on the command's own transaction:
 * the command, the operator it was about (an id), nothing else. The caller emits it as the outside witness once this has committed.
 */
function recordMaintenance(t: Queryable, command: Extract<OtherAction, `operator.${string}`>, operatorId: string): Promise<AuditRow> {
  return writeAudit(t, { operationId: null, actor: "maintenance", role: null, command, outcome: "ok", targetIds: [`operator:${operatorId}`], reasonCategory: null, caseRef: null, fields: {} });
}

/** The login, operator and only way in must commit together, including Better Auth's verification. */
export async function createOperator(t: Tx, op: OperatorAuth, input: { email: string; name: string }): Promise<string> {
  const email = input.email.trim().toLowerCase();
  const existing = await t.query('select 1 from operator_auth."user" where lower(email) = $1', [email]);
  if (existing.rowCount) throw new OperatorRefused("operator_exists");
  const ctx = await op.auth.$context;
  const login = await ctx.internalAdapter.createUser({ email, name: input.name, emailVerified: true }, { method: "admin" });
  const { rows } = await t.query<{ id: string }>("insert into public.operators (login_id, name, role) values ($1, $2, 'owner') returning id", [login.id, input.name]);
  await queueSetup(t, op, email);
  return rows[0]!.id;
}

async function queueSetup(t: Tx, op: OperatorAuth, email: string) {
  await op.auth.api.requestPasswordReset({ body: { email } });
  await requireSetupMailQueued(t, email);
}

/**
 * `operator:bootstrap` (maintenance, §2d): makes the owner — a login without a password, the `operators` row with its own stable id, and a
 * single-use setup link (a reset link of the operators' instance: `RESET_PASSWORD_TTL_SECONDS`) mailed to `email` — only when no operator
 * exists, all in ONE transaction with its audit row: `operators` is locked against every insert first, so two runs at once make exactly
 * one owner. Refused, with nothing made, when the setup mail cannot be queued for delivery.
 */
export async function bootstrapOwner(op: OperatorAuth, input: { email: string; name: string }): Promise<{ operatorId: string; audit: AuditRow }> {
  return op.inTransaction(async (t) => {
    await t.query("lock table public.operators in share row exclusive mode");
    const { rows: any } = await t.query("select 1 from public.operators limit 1");
    if (any.length > 0) throw new OperatorRefused("operator_exists");
    const operatorId = await createOperator(t, op, input);
    return { operatorId, audit: await recordMaintenance(t, "operator.bootstrap", operatorId) };
  });
}

/**
 * `operator:recover` (maintenance, with the database owner credential — the independently held one, §2d): for the sole owner who has lost
 * password, phone and backup codes. In one transaction: every session of theirs ends, the authenticator and backup codes are void, the
 * password is void (only the new link can set one), a new setup link is mailed, a notice says so, and the audit row is written. Only
 * for an active owner: other operators are reset by an owner. Refused, with NOTHING changed (the old password, authenticator and
 * sessions stay), when the new setup mail cannot be queued for delivery.
 */
export async function recoverOwner(op: OperatorAuth, rawEmail: string): Promise<{ operatorId: string; noticeQueued: boolean; audit: AuditRow }> {
  const email = rawEmail.trim().toLowerCase();
  return op.inTransaction(async (t) => {
    const { rows } = await t.query<{ id: string; role: Role; disabled: boolean }>(
      `select o.id, o.role, o.disabled_at is not null as disabled
         from public.operators o join operator_auth."user" u on u.id = o.login_id
        where lower(u.email) = $1
          for update of o`,
      [email],
    );
    const found = rows[0];
    if (!found) throw new OperatorRefused("no_such_operator");
    if (found.role !== "owner") throw new OperatorRefused("not_an_owner");
    if (found.disabled) throw new OperatorRefused("operator_disabled");
    const noticeQueued = await voidCredentials(t, op, found.id);
    return { operatorId: found.id, noticeQueued, audit: await recordMaintenance(t, "operator.recover", found.id) };
  });
}

export async function voidSetupLinks(t: Tx, loginId: string) {
  await t.query(`delete from operator_auth.verification where value = $1 and ${RESET_LINKS}`, [loginId]);
}

/** A failed informational mail must not undo a password change or a recovery. */
export async function tellOperator(t: Tx, op: OperatorAuth, email: string, what: "recovered" | "password_set") {
  let queued = false;
  await t.query("savepoint operator_notice");
  try {
    const notice = operatorNoticeMail(what);
    queued = await sendMail(t, "operator_notice", email, notice.subject, notice.body, op.mailPolicy);
  } catch {
    await t.query("rollback to savepoint operator_notice");
    op.mailPolicy.log?.warn({ metric: "operator_notice_failed" }, "an operator notice could not be queued");
  }
  await t.query("release savepoint operator_notice");
  return queued;
}

/** Both kinds of recovery replace every way in with the newly mailed link. */
export async function voidCredentials(t: Tx, op: OperatorAuth, operatorId: string, actor = "maintenance", expectPending = false): Promise<boolean> {
  if (operatorId.toLowerCase() === actor.toLowerCase()) throw new OperatorRefused("own_account");
  const { rows } = await t.query<{ login_id: string; email: string; disabled: boolean }>(
    `select o.login_id, u.email, o.disabled_at is not null as disabled
       from public.operators o join operator_auth."user" u on u.id = o.login_id where o.id = $1 for update of o`,
    [operatorId],
  );
  const found = rows[0];
  if (!found) throw new OperatorRefused("no_such_operator");
  if (found.disabled) throw new OperatorRefused("operator_disabled");
  // 「重新发送设置邮件」 promises only a new link. If the invited operator finished setting up while the dialog was open, their new
  // password and authenticator are not thrown away: decided here, with the operator's row held.
  if (expectPending) {
    const set = await t.query(`select 1 from operator_auth.account where "userId" = $1 and "providerId" = 'credential' and password <> ''`, [found.login_id]);
    if (set.rowCount) throw new OperatorRefused("operator_changed");
  }
  await t.query(`delete from operator_auth.session where "userId" = $1`, [found.login_id]);
  await voidFactors(t, found.login_id);
  const cleared = await t.query(
    `update operator_auth.account set password = null, "updatedAt" = now()
      where "userId" = $1 and "providerId" = 'credential' and password <> ''`, [found.login_id],
  );
  await voidSetupLinks(t, found.login_id);
  await queueSetup(t, op, found.email);
  // Resending an unfinished invitation must send only the setup link. Maintenance always announces recovery.
  if (actor === "maintenance" || cleared.rowCount) return tellOperator(t, op, found.email, "recovered");
  return false;
}

/**
 * Changes an operator's role or disables / restores them, inside the caller's transaction (`t`: the dispatcher's, A3; or maintenance's).
 * The active owners' rows are all locked first, in id order, so two changes at once are decided one after the other: a change that would
 * leave no active owner is refused (`last_owner`). Nobody changes themselves (`own_account`; `actor` is an operator id or `maintenance`).
 * Disabling ends every session and cancels unused setup links. Returns whether anything changed.
 */
export async function changeOperator(t: Tx, operatorId: string, change: { role?: Role; disabled?: boolean }, actor: string): Promise<boolean> {
  const owners = (await t.query<{ id: string }>("select id from public.operators where role = 'owner' and disabled_at is null order by id for update")).rows.map((r) => r.id);
  const { rows } = await t.query<{ id: string; role: Role; disabled: boolean; login_id: string }>(
    "select id, role, disabled_at is not null as disabled, login_id from public.operators where id = $1 for update",
    [operatorId],
  );
  const target = rows[0];
  if (!target) throw new OperatorRefused("no_such_operator");
  // Every comparison is on the id as the DATABASE spells it (`target.id`), never on the caller's text: an upper-case UUID names the same row.
  if (actor.toLowerCase() === target.id) throw new OperatorRefused("own_account");
  const role = change.role ?? target.role;
  const disabled = change.disabled ?? target.disabled;
  if (role === target.role && disabled === target.disabled) return false;
  const stillOwner = role === "owner" && !disabled;
  if (owners.includes(target.id) && !stillOwner && owners.length <= 1) throw new OperatorRefused("last_owner");
  await t.query(
    `update public.operators set role = $2, disabled_at = case when $3::boolean then coalesce(disabled_at, now()) end where id = $1`,
    [target.id, role, disabled],
  );
  if (disabled) {
    await t.query(`delete from operator_auth.session where "userId" = $1`, [target.login_id]);
    await voidSetupLinks(t, target.login_id);
  }
  return true;
}
