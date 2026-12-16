import { sendMail, type MailPolicy } from "../auth/mailer.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { reportReceivedMail, type ReportedKind } from "./mail.ts";

/**
 * Tells the site's owners that a person made a new report (an Agent's: `POST /api/reports`; a look's: `POST /api/agents/:id/look/report`).
 * The terms promise that reports are read and handled by a person within 24 hours, and App Review 1.2 asks for a timely response; without
 * this, the only way to learn of one was to open the back office's queue. One `report_received` mail to every active owner (the
 * recipients of the daily checkpoint, src/admin/audit.ts), written in the caller's transaction, so it exists exactly when the report does.
 * Only a new report: one met again while it is open adds nothing to tell. The mail says the kind and where the queue is — nothing of the
 * report. A flood of reports is held by the outbox's own cap per address and kind an hour (`MAIL_PER_ADDRESS_HOUR`); the queue lists
 * every report whatever was mailed. With no active owner, nothing is written. Returns how many mails were written; nothing is logged here.
 */
export async function mailNewReport(q: Queryable, what: ReportedKind, config: Pick<Config, "admin">, policy: MailPolicy): Promise<number> {
  const { rows: owners } = await q.query<{ email: string }>(
    `select u.email from operators o join operator_auth."user" u on u.id = o.login_id where o.role = 'owner' and o.disabled_at is null order by o.id`,
  );
  let written = 0;
  for (const o of owners) {
    // The hour's last mail the cap lets through to this address says that more may come without a mail (a delivering outbox only: one
    // that keeps mail is not capped). Counted as the outbox counts it (auth/mailer.ts `sendMail`).
    const recent = policy.deliver
      ? (await q.query<{ n: number }>("select count(*)::int as n from mail_outbox where lower(recipient) = lower($1) and kind = 'report_received' and created_at > now() - interval '1 hour'", [o.email])).rows[0]!.n
      : 0;
    const mail = reportReceivedMail(what, config.admin?.origin ?? null, policy.deliver && recent === policy.perAddressHour - 1);
    if (await sendMail(q, "report_received", o.email, mail.subject, mail.body, policy)) written++;
  }
  return written;
}
