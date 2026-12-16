import type { Queryable, Tx } from "../../db.ts";
import { canReply, parseStanding, type ExternalStanding } from "./authority.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §0 sentence 1, §2.1, §2.2; task S1): what KIND of Agent a row is, and what the rest of
 * the site reads of it. An external Agent is an ordinary Agent whose `agents.producer` is `external` (migration 103): its owner's own
 * product produces its replies, so the site's worker never claims its runs (agents/port-impl.ts `claimNext`), recovery and the stale-run
 * sweep pass them by (their outcomes are the External hub's, S2), and it has no model of its own (`agents_external_no_model`).
 *
 * Its STANDING (agents/external/authority.ts `ExternalStanding`) is read with the row that is locked or read anyway — never by a
 * statement of its own: `standingSql` is the one expression, spliced by `lockAgent` / `readOwnedAgent` (agents/store.ts) and by the
 * statements runs.ts makes (`ExternalSeam.standingSql`). Null for an in-site Agent, and for an external one whose `external_agents` row
 * is missing (then it is no different from an in-site Agent without a model: called by nothing, §2.2 未连接).
 */

/** `agents.producer` (and `agent_runs.producer`, the run's Agent's frozen as the run is made). */
export const PRODUCERS = ["site", "external"] as const;
export type Producer = (typeof PRODUCERS)[number];

/** The products of §9, as `external_agents.product` names them (migration 103's check; the last two: 150, cloud/products.ts). */
export const PRODUCTS = ["claude_code", "codex", "opencode", "antigravity", "deepseek_harness", "hermes", "dots", "grok", "muse", "claude_app", "chatgpt"] as const;
export type Product = (typeof PRODUCTS)[number];

/**
 * What a connector, a page or a connection from BEFORE products means (docs/design/2026-12-10-connector-several-products.md §3): Claude
 * Code, the one product there was — the product of every connection migration 125 found, of a 确认 sent by a page that names none, and the
 * one a connector that does not say it understands products may run (socket.ts: any other is refused it, 4426).
 */
export const PRODUCT_BEFORE_PRODUCTS = "claude_code" as const satisfies Product;

/** SQL: whether `external_agents` row `xa` is one its VENDOR pays for (`ExternalStanding.hosted`), not merely one that runs in its cloud. */
export const vendorPays = (xa: string): string => `(${xa}.family = 'hosted' and ${xa}.billing = 'vendor')`;

/**
 * THE standing expression of the Agent whose principal id is the SQL expression `agentId` (`ExternalSeam.standingSql`): a `jsonb` object
 * of `ExternalStanding`'s fields — `hosted` (its vendor pays and it answers others by itself: never an assistant its owner connected by URL
 * on the owner's own allowance, 150), `billing` (declared), `billingSeen` (the latest self-check's), `form`, and
 * `bound` (§2.2: its connection's generation is live — paired and not revoked) — or null for an Agent that is not external. One
 * correlated subquery over `agents`, `external_agents` and `external_connections`, each by its key. Only a connection of the Agent's OWN
 * owner is its connection (S1 fix round 1, C3): a row naming another owner's yields no standing (then it cannot reply: `canReply`).
 */
export const standingSql = (agentId: string): string =>
  `(select jsonb_build_object('hosted', ${vendorPays("xa")}, 'billing', xa.billing, 'billingSeen', xa.billing_seen, 'form', xa.form, 'bound', xc.revoked_at is null)
      from agents xg join principals xp on xp.id = xg.principal_id join external_agents xa on xa.agent_id = xg.principal_id
      join external_connections xc on xc.id = xa.connection_id and xc.owner_id = xp.owner_id
     where xg.principal_id = ${agentId} and xg.producer = 'external')`;

/**
 * The standing of external Agent `agentId` read UNDER LOCK (S1 fix round 2, C3): its `external_agents` row and its connection's row
 * `for share` — a 断开, a re-pair or a self-check that changes either waits for the transaction that holds them, and one that committed
 * first is the one read. The same fields and the same join as `standingSql` (only the owner's own connection is its connection); null
 * for an Agent that has none (then it cannot reply). The lock order's step after the Agent's row (agents/store.ts `lockAgent`): nothing
 * that holds either row ever waits on an Agent's row.
 */
export async function lockStanding(t: Tx, agentId: string): Promise<ExternalStanding | null> {
  const { rows } = await t.query<{ s: unknown }>(
    `select jsonb_build_object('hosted', ${vendorPays("xa")}, 'billing', xa.billing, 'billingSeen', xa.billing_seen, 'form', xa.form, 'bound', xc.revoked_at is null) as s
       from agents xg join principals xp on xp.id = xg.principal_id join external_agents xa on xa.agent_id = xg.principal_id
       join external_connections xc on xc.id = xa.connection_id and xc.owner_id = xp.owner_id
      where xg.principal_id = $1 and xg.producer = 'external'
      for share of xa, xc`,
    [agentId],
  );
  return parseStanding(rows[0]?.s ?? null);
}

/**
 * SQL: whether `external_agents` row `xa` is an assistant its owner connected by URL (cloud/), on the owner's own allowance — THE reading,
 * as the web's `connectedByUrl`. Not merely `route = 'mcp'`: 103's hosted kind, which its vendor pays for, takes that route too.
 */
export const byUrlSql = (xa: string): string => `(${xa}.route = 'mcp' and ${xa}.billing = 'subscription')`;

/**
 * Whether any of `agentIds` is an assistant its owner connected by URL (cloud/products.ts): it answers in its owner's private chat and
 * nowhere else, has no computer to pair and no connection test. Read by the few paths made for the others.
 */
export async function connectedByUrl(q: Queryable, agentIds: readonly string[]): Promise<boolean> {
  if (agentIds.length === 0) return false;
  return ((await q.query(`select 1 from external_agents xa where xa.agent_id = any($1::uuid[]) and ${byUrlSql("xa")} limit 1`, [[...agentIds]])).rowCount ?? 0) > 0;
}

/**
 * §2.2 `canReply(agent)` — THE one rule (agents/external/authority.ts, S3's), re-exported here where the design names it: an in-site
 * Agent while it has a model, an external one (its standing on `agent.external`) while it is bound. `errands/ask.ts:257` (S7) and the
 * `model === null` sites call it.
 */
export { canReply };
