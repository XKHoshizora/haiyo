import type { Config } from "../config.ts";
import type { Db, Queryable } from "../db.ts";
import { sweepEmailChanges } from "./email-change.ts";
import { EMAIL_CODE_TTL_SECONDS, EMAIL_UNDO_TTL_SECONDS, RESET_PASSWORD_TTL_SECONDS, VERIFY_EMAIL_TTL_SECONDS } from "./mail-copy.ts";

/**
 * `email_code` and `email_changed`: to the new address of a change of sign-in e-mail, and to the one before (email-change-routes.ts), each
 * a kind of its own so that nothing else uses up its hourly cap.
 * `operator_setup` and `operator_notice`: the back office's operators (src/admin/mail.ts), never a person. `account_disabled` and
 * `account_restored`: a person whose account an operator disabled, and restored (src/admin/commands/people.ts). `report_received`: the site's owners, told of a new report
 * (src/admin/report-notice.ts).
 */
export type MailKind =
  | "verify_email"
  | "reset_password"
  | "registration_attempt"
  | "email_code"
  | "email_changed"
  | "operator_setup"
  | "operator_notice"
  | "admin_checkpoint"
  | "account_disabled"
  | "account_restored"
  | "report_received"
  | "account_deletion"
  | "account_erased"
  | "content_removed"
  | "site_health"
  | "site_alert"
  | "operator_action";

/** How long a mail is worth sending: until the link in it stops working (the routes' own constants); a mail with no such link, a day. */
const EXPIRES_AFTER_SECONDS: Record<MailKind, number> = {
  verify_email: VERIFY_EMAIL_TTL_SECONDS,
  reset_password: RESET_PASSWORD_TTL_SECONDS,
  registration_attempt: 24 * 60 * 60,
  email_code: EMAIL_CODE_TTL_SECONDS,
  email_changed: EMAIL_UNDO_TTL_SECONDS,
  // An operator's setup link lives as long as a reset link (§2d: "the life of a reset link").
  operator_setup: RESET_PASSWORD_TTL_SECONDS,
  operator_notice: 24 * 60 * 60,
  // The back office's daily audit checkpoint (src/admin/audit.ts): worth delivering for a week (the logs it backs last 7 days on Hobby).
  admin_checkpoint: 7 * 24 * 60 * 60,
  // A disabled account's notice (src/admin/mail.ts `accountDisabledMail`): the person's one word of it, worth delivering for a week too; and
  // the one that it can be used again.
  account_disabled: 7 * 24 * 60 * 60,
  account_restored: 7 * 24 * 60 * 60,
  // A new report (src/admin/report-notice.ts): the terms promise it is read within 24 hours, so a notice later than that tells nobody anything.
  report_received: 24 * 60 * 60,
  // A person's own request to delete their account (accounts/deletion.ts): worth delivering while a sign-in can still bring it back.
  account_deletion: 14 * 24 * 60 * 60,
  // The last letter to an account that was erased (accounts/erase.ts): three days outlast a weekend's trouble with the provider, and are the
  // longest the address of somebody who left stays here (`forgetErasedRecipient`, `sweepMail`).
  account_erased: 3 * 24 * 60 * 60,
  // A message of theirs an operator removed (src/admin/mail.ts `contentRemovedMail`): their one word of it, worth delivering for a week.
  content_removed: 7 * 24 * 60 * 60,
  // The daily health mail (src/admin/health.ts): tomorrow's says the next day's numbers; one older than a day tells nothing new.
  site_health: 24 * 60 * 60,
  site_alert: 24 * 60 * 60,
  operator_action: 24 * 60 * 60,
};

/**
 * What `sendMail` needs of the configuration: whether rows are to be delivered, and the hourly cap per address and kind; `log`, where
 * a mail left unwritten by the cap is counted (`mail_capped`, its kind only), when the caller has a log.
 */
export interface MailPolicy {
  deliver: boolean;
  perAddressHour: number;
  log?: { warn(details: Record<string, unknown>, msg: string): void };
}

export const mailPolicy = (config: Pick<Config, "mailMode" | "mailPerAddressHour">, log?: MailPolicy["log"]): MailPolicy => ({
  deliver: config.mailMode === "resend",
  perAddressHour: config.mailPerAddressHour,
  ...(log === undefined ? {} : { log }),
});

/**
 * Queues mail by writing it to `mail_outbox` (the sender, src/auth/mail-sender.ts, delivers it in `resend` mode). Pass `q` to
 * write through a transaction client so the mail commits or rolls back together with the work that caused it; given the pool
 * (a `Db`), the lock, the count and the insert run in one transaction of their own.
 *
 * The cap (`resend` mode; in `outbox` mode nothing is delivered and every row is written): when this address already has
 * `perAddressHour` mails of this kind from the last hour, nothing is written — no row, so a flood of requests for one address
 * fills no table and keeps no copy of the address and the link — and one `mail_capped` line is logged (the kind, never the
 * address). The rows that reached the cap are still within the hour, so it holds; once the oldest is an hour old, one more mail
 * goes. Whoever asked sees no difference (the routes that answer alike for every address hold their answer to a floor). Counting
 * and writing happen under one advisory lock per (address, kind), so a burst of requests at once cannot all see room.
 * Resolves to whether the mail was written.
 */
export async function sendMail(
  q: Queryable,
  kind: MailKind,
  recipient: string,
  subject: string,
  body: string,
  policy: MailPolicy,
  /** The HTML version, sent next to `body` (Resend's `html` beside `text`). Rows written before it existed have none and go out as text only. */
  html?: string,
  /** Only the first writer for this address and notice succeeds, even across processes. */
  noticeKey?: string,
): Promise<boolean> {
  const write = async (t: Queryable): Promise<boolean> => {
    // The owners' alerts are bounded by their daily keys, and action notices by the commands themselves.
    if (policy.deliver && kind !== "site_alert" && kind !== "operator_action") {
      // After any lock of the registration path (the address's account lock is always taken first), never before.
      await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`mail-cap:${recipient.toLowerCase()}:${kind}`]);
      const recent = await t.query<{ n: number }>(
        "select count(*)::int as n from mail_outbox where lower(recipient) = lower($1) and kind = $2 and created_at > now() - interval '1 hour'",
        [recipient, kind],
      );
      if ((recent.rows[0]?.n ?? 0) >= policy.perAddressHour) {
        policy.log?.warn({ metric: "mail_capped", kind }, "a mail over the hourly cap for its address was not written");
        return false;
      }
    }
    // (A mail without a key is written as it always was, so it also works on a schema from before migration 164.)
    const values = [recipient, kind, subject, body, html ?? null, policy.deliver, EXPIRES_AFTER_SECONDS[kind]];
    const inserted = noticeKey === undefined
      ? await t.query(
          `insert into mail_outbox (recipient, kind, subject, body, html, deliver, status, expires_at)
           values ($1, $2, $3, $4, $5, $6, 'queued', now() + make_interval(secs => $7))`,
          values,
        )
      : await t.query(
          `insert into mail_outbox (recipient, kind, subject, body, html, deliver, status, expires_at, notice_key)
           values ($1, $2, $3, $4, $5, $6, 'queued', now() + make_interval(secs => $7), $8) on conflict do nothing`,
          [...values, noticeKey],
        );
    return inserted.rowCount === 1;
  };
  const pool = q as Partial<Db>;
  return typeof pool.tx === "function" ? pool.tx(write) : write(q);
}

/**
 * SQL, for an update of `mail_outbox` that closes a row (sent, failed, expired): the last letter to an erased account loses its address with
 * it, for nothing is ever sent there again. The row stays, so the mails that went out and those that failed are still counted. Every other
 * kind keeps its address until the row goes (`MAIL_KEEP_DAYS`).
 */
export const forgetErasedRecipient = "recipient = case when kind = 'account_erased' then '' else recipient end";

/** How long mail rows are kept: 30 days from when they were queued. The privacy policy states no period ("现在一直保存"); this is the security review's (S1-2), the same as the security log's and the whispers'. */
export const MAIL_KEEP_DAYS = 30;
/** A run deletes at most `MAIL_SWEEP_BATCHES` batches of `MAIL_SWEEP_BATCH` rows of each table (the whispers' sweep's bounds, whispers/store.ts); the rest waits for the next run. */
export const MAIL_SWEEP_BATCH = 500;
export const MAIL_SWEEP_BATCHES = 20;

/** Runs `sql` — a delete whose last parameter is how many rows it takes — until a batch comes back short, at most `batches` times; how many rows went. */
export async function deleteInBatches(q: Queryable, sql: string, params: unknown[], limits: { batch?: number; batches?: number } = {}): Promise<number> {
  const batch = limits.batch ?? MAIL_SWEEP_BATCH;
  const batches = limits.batches ?? MAIL_SWEEP_BATCHES;
  let gone = 0;
  for (let i = 0; i < batches; i++) {
    const n = (await q.query(sql, [...params, batch])).rowCount ?? 0;
    gone += n;
    if (n < batch) break;
  }
  return gone;
}

/**
 * One run of the mail's retention (on the changes' sweep, app.ts `changeSweep`): rows of `mail_outbox` queued `MAIL_KEEP_DAYS` days
 * ago are deleted — every one but a mail still to be delivered (queued, to deliver, not past its expiry: none is, a mail's link
 * lives a week at most, so this only waits for the sender to close it) —, and so are Better Auth's `verification` rows past their
 * `expiresAt` (a reset link's, which nothing reads once it has expired: Better Auth refuses it), and what is kept of changes of a sign-in
 * e-mail (email-change.ts). Bounded work, oldest first. A last letter
 * no sender closes (`outbox` mode, or a site that stopped sending) loses its address here when its time is over.
 * Returns the counts (the caller logs them; nothing else).
 */
export async function sweepMail(q: Queryable, now: Date = new Date(), limits: { batch?: number; batches?: number } = {}): Promise<{ mails: number; links: number }> {
  await q.query(`update mail_outbox set ${forgetErasedRecipient} where kind = 'account_erased' and recipient <> '' and expires_at <= $1::timestamptz`, [now]);
  const mails = await deleteInBatches(
    q,
    `delete from mail_outbox where id in (
       select id from mail_outbox
        where created_at < $1::timestamptz - $2::int * interval '1 day'
          and not (status = 'queued' and deliver and expires_at > $1::timestamptz)
        order by id limit $3)`,
    [now, MAIL_KEEP_DAYS],
    limits,
  );
  const links = await deleteInBatches(q, `delete from verification where id in (select id from verification where "expiresAt" < $1::timestamptz order by "expiresAt" limit $2)`, [now], limits);
  await sweepEmailChanges(q, now);
  return { mails, links };
}
