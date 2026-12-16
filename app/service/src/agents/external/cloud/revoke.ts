import type { Tx } from "../../../db.ts";
import { byUrlSql } from "../kind.ts";

/**
 * What else ends a connection by URL, from outside cloud/ (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16").
 * Imports nothing that leads back to the routes that call it.
 */

/**
 * 断开 of Agent `agentId` (pairing.ts), under its locks: a sign-in its owner said yes to whose code was not yet exchanged ends with it, so
 * that code shown afterwards opens nothing. Also for an Agent that was never connected, which 断开 otherwise leaves as it is.
 */
export async function endApprovals(t: Tx, agentId: string): Promise<void> {
  await t.query("update external_oauth_requests set ended_at = now() where agent_id = $1 and ended_at is null", [agentId]);
}

/**
 * A password reset (auth/auth.ts), in its transaction: it ends the account's sign-ins, and with them every connection by URL its owner
 * made, so that what was connected from a stolen account does not outlive its recovery. Their tokens open nothing from the next call
 * (a raised generation); the owner connects their assistant again.
 */
export async function endConnectionsOfAccount(t: Tx, userId: string): Promise<void> {
  await t.query(
    `update external_connections xc set revoked_at = now(), generation = xc.generation + 1, updated_at = now()
       from principals p
      where p.auth_user_id = $1 and xc.owner_id = p.id and xc.kind = 'oauth' and xc.revoked_at is null
        and exists (select 1 from external_agents xa where xa.connection_id = xc.id and ${byUrlSql("xa")})`,
    [userId],
  );
}
