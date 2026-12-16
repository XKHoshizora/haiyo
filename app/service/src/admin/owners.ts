import type { Queryable } from "../db.ts";

/**
 * The addresses of the site's active owners (operators with the `owner` role, not disabled), in a stable order: who is told what only an
 * owner may hear — each closed day's audit checkpoint (audit.ts), a new report (report-notice.ts), the daily health mail (health.ts).
 */
export async function activeOwnerEmails(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ email: string }>(
    `select u.email from operators o join operator_auth."user" u on u.id = o.login_id where o.role = 'owner' and o.disabled_at is null order by o.id`,
  );
  return rows.map((r) => r.email);
}
