import { sendMail, type MailPolicy } from "../auth/mailer.ts";
import type { Queryable } from "../db.ts";

/** A login exists before the mailbox holder finishes setup, and a reset leaves a credential with a null password. */
export const HAS_OPERATOR_PASSWORD = `exists (
  select 1 from operator_auth.account a
   where a."userId" = o.login_id and a."providerId" = 'credential' and a.password <> ''
)`;

/**
 * The addresses of the site's active owners (enabled owners who have set a password), in a stable order: who is told what only an
 * owner may hear — each closed day's audit checkpoint (audit.ts), a new report (report-notice.ts), the daily health mail (health.ts).
 */
export async function activeOwnerEmails(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ email: string }>(
    `select u.email from operators o join operator_auth."user" u on u.id = o.login_id
      where o.role = 'owner' and o.disabled_at is null and ${HAS_OPERATOR_PASSWORD} order by o.id`,
  );
  return rows.map((r) => r.email);
}

// Only the warning is local to this process. Whether an owner has had a notice is always the outbox's decision.
let warnedDay: string | undefined;

/** The same plain text for every active owner. A capped or already queued mail does not count as a write. */
export async function mailOwners(
  t: Queryable,
  kind: "site_health" | "site_alert" | "operator_action" | "operator_notice",
  mail: { subject: string; body: string },
  policy: MailPolicy & { day?: string },
  noticeKey?: string,
): Promise<number> {
  let written = 0;
  const owners = await activeOwnerEmails(t);
  if (owners.length === 0 && policy.log && policy.day && warnedDay !== policy.day) {
    warnedDay = policy.day;
    policy.log.warn({ metric: "no_active_owner", day: policy.day }, "no active owner can receive a site notice");
  }
  for (const email of owners) {
    if (await sendMail(t, kind, email, mail.subject, mail.body, policy, undefined, noticeKey)) written++;
  }
  return written;
}
