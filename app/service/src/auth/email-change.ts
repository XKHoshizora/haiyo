import { randomBytes } from "node:crypto";
import type { Config } from "../config.ts";
import { tableThere, type Queryable, type Tx } from "../db.ts";
import { mailDelivered, type WithSiteKeys } from "../site-keys.ts";
import { EMAIL_UNDO_TTL_SECONDS } from "./mail-copy.ts";
import { keptResetLink, RESET_LINKS } from "./reset-links.ts";

/**
 * What is kept of a change of the sign-in e-mail (更换登录邮箱; docs/design/2027-01-02-email-change-and-signed-in-devices.md): table
 * `email_changes`, migration 194. Asking for one and making it is email-change-routes.ts.
 *
 * The address that was left is mailed a link back. It is a reset link that lives 7 days instead of an hour, on the same page and the same
 * route (`POST /reset-password` in auth.ts): it sets a new password, and changes the e-mail back besides. The row of its change is all that
 * tells it from an ordinary one. Whoever took an account over and changed its e-mail holds the new mailbox, so an ordinary reset and a
 * further change leave the link alone: only the way back itself ends it, or its 7 days.
 *
 * LOCKS, wherever an account's e-mail changes: the address that is gained (`lockAccountEmail`), then the account's own user row.
 */

/**
 * Whether this person may change their sign-in e-mail: not on a site that sends no mail (the code would never arrive), and not with the
 * account App Review signs in with (demo.ts), which the next reviewer needs under the address they were given.
 */
export async function mayChangeEmail({ db, config }: { db: Queryable; config: WithSiteKeys & Partial<Config> }, principalId: string): Promise<boolean> {
  if (!mailDelivered(config) || !(await tableThere(db, "email_changes"))) return false;
  const { rowCount } = await db.query("select 1 from demo_principals where principal_id = $1 and role = 'reviewer'", [principalId]);
  return rowCount === 0;
}

/** Ends the reset links of `userId` that were asked for with 忘记密码. A link back to an e-mail stays. */
export async function endResetLinks(t: Queryable, userId: string): Promise<void> {
  const spared = (await tableThere(t, "email_changes")) ? "and identifier not in (select undo_link from email_changes where undo_link is not null)" : "";
  await t.query(`delete from verification where value = $1 and ${RESET_LINKS} ${spared}`, [userId]);
}

/** A new link back for `userId`: the token that is mailed, and the identifier its row is kept under. */
export async function newUndoLink(t: Tx, userId: string): Promise<{ token: string; kept: string }> {
  const token = randomBytes(18).toString("base64url");
  const kept = keptResetLink(token);
  await t.query(`insert into verification (id, identifier, value, "expiresAt") values (gen_random_uuid()::text, $1, $2, now() + make_interval(secs => $3))`, [
    kept,
    userId,
    EMAIL_UNDO_TTL_SECONDS,
  ]);
  return { token, kept };
}

/** A change that can be taken back. */
export interface EmailUndo {
  id: string;
  principalId: string;
  oldEmail: string;
}
const UNDO = `
  select c.id, c.principal_id as "principalId", c.old_email as "oldEmail"
    from email_changes c join verification v on v.identifier = c.undo_link`;

/** The change that the reset link with this token takes back; null for an ordinary link, and for one that is spent or void. */
export async function undoOfLink(q: Queryable, token: string): Promise<EmailUndo | null> {
  if (!(await tableThere(q, "email_changes"))) return null;
  const { rows } = await q.query<EmailUndo>(`${UNDO} where c.undo_link = $1`, [keptResetLink(token)]);
  return rows[0] ?? null;
}

/** The change by which this person left `email`, while its link still works. */
export async function undoTo(t: Tx, principalId: string, email: string): Promise<EmailUndo | null> {
  const { rows } = await t.query<EmailUndo>(`${UNDO} where c.principal_id = $1 and c.old_email = $2 and v."expiresAt" > now() order by c.id limit 1`, [principalId, email]);
  return rows[0] ?? null;
}

/**
 * The account is back at the e-mail it had before `undo`: that change's link and those of every later one are void (they lead to addresses
 * it had since). An earlier one stays: after A, B and C, the mail to A still leads back to A. (The ids of one person's changes are in the
 * order they were made: one waits at a time.)
 */
export async function endUndoLinks(t: Tx, undo: EmailUndo): Promise<void> {
  await t.query("delete from verification where identifier in (select undo_link from email_changes where principal_id = $1 and id >= $2 and undo_link is not null)", [undo.principalId, undo.id]);
  await t.query("update email_changes set undo_link = null where principal_id = $1 and id >= $2 and undo_link is not null", [undo.principalId, undo.id]);
}

/** Its e-mail as it was before `undo`, in the transaction that has the address and the user row, and found nobody there (`clearAddress`). */
export async function takeBack(t: Tx, undo: EmailUndo, userId: string): Promise<void> {
  await t.query(`update "user" set email = $2, "updatedAt" = now() where id = $1`, [userId, undo.oldEmail]);
  await endUndoLinks(t, undo);
  // (One that still waited for its code was asked for by somebody this reset signs out.)
  await t.query("delete from email_changes where principal_id = $1 and changed_at is null", [undo.principalId]);
}

/** On the mail's sweep (mailer.ts `sweepMail`): a change goes when its code has run out, and once made, when its link has. */
export async function sweepEmailChanges(q: Queryable, now: Date): Promise<void> {
  if (!(await tableThere(q, "email_changes"))) return;
  await q.query(
    `delete from email_changes where code_until <= $1::timestamptz or changed_at <= $1::timestamptz - make_interval(secs => $2)`,
    [now, EMAIL_UNDO_TTL_SECONDS],
  );
}
