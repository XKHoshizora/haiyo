import type { Queryable } from "../../../db.ts";

/** How long a registered client nobody connected with is kept. A workspace may register once and have its people connect weeks later. */
const CLIENT_DAYS = 90;

/**
 * What time alone ends (the hub's sweep): a connection whose refresh token ran out is no connection, and its Agent must not go on saying
 * 已连接; the rows of old tokens, sign-ins and registrations go.
 */
export async function expireCloud(q: Queryable): Promise<void> {
  await q.query(
    `update external_connections xc set revoked_at = now(), generation = xc.generation + 1, updated_at = now()
      where xc.kind = 'oauth' and xc.revoked_at is null
        and not exists (select 1 from external_tokens tk where tk.connection_id = xc.id and tk.kind = 'refresh' and tk.revoked_at is null
                           and tk.used_at is null and tk.expires_at > clock_timestamp())`,
  );
  // (A spent refresh token is kept until it would have run out by itself: until then showing it again must be seen for what it is.)
  await q.query("delete from external_tokens where kind in ('access', 'refresh') and expires_at < now() - interval '1 day'");
  await q.query("delete from external_oauth_requests where expires_at < now() - interval '1 day'");
  await q.query(
    `delete from external_oauth_clients c where c.created_at < now() - make_interval(days => $1)
        and not exists (select 1 from external_connections xc where xc.oauth_client = c.id::text and (xc.revoked_at is null or xc.updated_at > now() - make_interval(days => $1)))`,
    [CLIENT_DAYS],
  );
}
