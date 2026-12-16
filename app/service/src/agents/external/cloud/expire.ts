import type { Queryable } from "../../../db.ts";
import { byUrlSql } from "../kind.ts";

/**
 * What time alone ends (the hub's sweep): a connection by URL whose refresh token ran out is no connection, and its Agent must not go on
 * saying 已连接 (103's hosted kind, which its vendor pays for, is not one); the rows of old tokens and sign-ins go.
 */
export async function expireCloud(q: Queryable): Promise<void> {
  await q.query(
    `update external_connections xc set revoked_at = now(), generation = xc.generation + 1, updated_at = now()
      where xc.kind = 'oauth' and xc.revoked_at is null
        and exists (select 1 from external_agents xa where xa.connection_id = xc.id and ${byUrlSql("xa")})
        and not exists (select 1 from external_tokens tk where tk.connection_id = xc.id and tk.kind = 'refresh' and tk.revoked_at is null
                           and tk.used_at is null and tk.expires_at > clock_timestamp())`,
  );
  // (A spent refresh token is kept until it would have run out by itself: until then showing it again must be seen for what it is.)
  await q.query("delete from external_tokens where kind in ('access', 'refresh') and expires_at < now() - interval '1 day'");
  // A sign-in that gave no code leaves nothing to recognise later: it goes at its end, so that beginning sign-ins nobody finishes (anybody
  // can) fills nothing for long. One that gave a code stays a day longer, for the code shown again to be seen for what it is.
  await q.query("delete from external_oauth_requests where expires_at < now() and (code_hash is null or expires_at < now() - interval '1 day')");
}
