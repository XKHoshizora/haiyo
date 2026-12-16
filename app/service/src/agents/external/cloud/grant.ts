import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Queryable, Tx } from "../../../db.ts";
import { accountEligible } from "../../../session.ts";
import { lockAgent } from "../../store.ts";
import type { HubControl } from "../contracts.ts";
import { byUrlSql } from "../kind.ts";
import { detach, endDetached, lockBinding, type Detached } from "../pairing.ts";
import { CLOUD_SCOPE, type CloudProduct } from "./products.ts";

/**
 * What an assistant connected by URL holds (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"): one ACCESS token,
 * a quarter of an hour, and one REFRESH token, spent at its first use. Both are 256 random bits, kept as hashes only (103's
 * `external_tokens`), and both are of one connection at one generation, so of one owner, one Agent and one registered client. Nothing in a
 * token says who it is for: everything is read from its row, fresh, at every call.
 *
 * A refresh token shown twice means two hold it, and nobody can tell which is the thief: the connection ends for both, and the owner
 * connects again (OAuth 2.1 §4.3.1). Also when the answer to the first was merely lost on the way.
 *
 * LOCK ORDER, as pairing.ts: the Agent's conversation and row, then the binding, then the token's or the request's row. Nothing here logs
 * a token, an id of a client or a name.
 */
export const ACCESS_SECONDS = 15 * 60;
export const REFRESH_DAYS = 30;

export const hashOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");
/** A fresh secret and what it is (its prefix: `hya` access, `hyf` refresh, `hyc` a code, `hyq` a sign-in under way). */
export const secretOf = (prefix: "hya" | "hyf" | "hyc" | "hyq"): string => `${prefix}_${randomBytes(32).toString("base64url")}`;
const SECRET = /^hy[a-z]_[A-Za-z0-9_-]{43}$/;
export const isSecret = (v: unknown): v is string => typeof v === "string" && SECRET.test(v);

/** The connection a token is of, as it stands now. */
export interface Grant {
  ownerId: string;
  agentId: string;
  connectionId: string;
  generation: number;
  product: CloudProduct;
  /** The Agent's own conversation with its owner: the one place an assistant connected by URL reaches. */
  conversationId: string;
  /** Where this connection began (`external_connections.since_seq`): it reads only what its owner wrote after that. */
  sinceSeq: number;
  paused: boolean;
}

/**
 * THE fence of every call: access token `raw`'s grant, or null for anything but a live one — its row (not a refresh token's, not a run's),
 * unexpired, not revoked, of the generation its connection has now, that connection live and the Agent's own one, the Agent neither deleted
 * nor anybody else's, its product open on this site, and its owner's account in order. Asked again inside the transaction that reads or
 * writes: `hold` takes the token's and the connection's rows `for share`, so that a 断开, an expiry or a refresh waits for that
 * transaction, and nothing it reads was written after the connection ended (a 断开 locks the connection `for update`).
 */
export async function grantOf(q: Queryable, raw: string | null, open: readonly CloudProduct[], hold = false): Promise<Grant | null> {
  if (!isSecret(raw)) return null;
  const { rows } = await q.query<{ owner_id: string; agent_id: string; connection_id: string; generation: string; product: CloudProduct; conversation_id: string; since_seq: string; paused: boolean }>(
    `select tk.owner_id, tk.agent_id, tk.connection_id, xc.generation::text as generation, xa.product, ac.conversation_id, xc.since_seq::text as since_seq, a.paused
       from external_tokens tk
       join external_connections xc on xc.id = tk.connection_id and xc.owner_id = tk.owner_id
       join external_agents xa on xa.agent_id = tk.agent_id and xa.connection_id = xc.id and xa.product = xc.product
       join agents a on a.principal_id = tk.agent_id
       join principals p on p.id = tk.agent_id and p.owner_id = tk.owner_id
       join agent_conversations ac on ac.agent_id = tk.agent_id and ac.owner_id = tk.owner_id
      where tk.token_hash = $1 and tk.kind = 'access' and tk.revoked_at is null and tk.expires_at > clock_timestamp()
        and xc.kind = 'oauth' and xc.revoked_at is null and tk.generation = xc.generation and xc.since_seq is not null
        and ${byUrlSql("xa")} and xa.product = any($2::text[]) and a.producer = 'external' and a.deleted_at is null${hold ? " for share of tk, xc" : ""}`,
    [hashOf(raw), [...open]],
  );
  const r = rows[0];
  // (The terms are not asked here: an answer of theirs is a sentence the assistant can pass on, not a connection to make again.)
  if (!r || !(await accountEligible(q, r.owner_id, false))) return null;
  return {
    ownerId: r.owner_id,
    agentId: r.agent_id,
    connectionId: r.connection_id,
    generation: Number(r.generation),
    product: r.product,
    conversationId: r.conversation_id,
    sinceSeq: Number(r.since_seq),
    paused: r.paused,
  };
}

/** The token endpoint's answer (RFC 6749 §5.1). */
export interface Tokens {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** A fresh pair for the connection, which the caller holds locked; `from`: the refresh token they follow. */
export async function issueTokens(t: Tx, g: { ownerId: string; agentId: string; connectionId: string; generation: number }, from: string | null): Promise<Tokens> {
  const access = secretOf("hya");
  const refresh = secretOf("hyf");
  await t.query(
    `insert into external_tokens (kind, owner_id, agent_id, connection_id, family, token_hash, generation, expires_at, rotated_from)
     select x.kind, $1, $2, $3, $3, x.hash, $4, clock_timestamp() + x.life, $5
       from (values ('access', $6, make_interval(secs => $8)), ('refresh', $7, make_interval(days => $9))) as x (kind, hash, life)`,
    [g.ownerId, g.agentId, g.connectionId, g.generation, from, hashOf(access), hashOf(refresh), ACCESS_SECONDS, REFRESH_DAYS],
  );
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: CLOUD_SCOPE };
}

/**
 * Ends connection `connectionId` if it is still Agent `agentId`'s live one: its tokens void, its Agent 未连接. What the owner wrote keeps
 * waiting for the next connection; only an answer being posted at this moment is cut. Null: it was no longer that. The caller holds the
 * Agent, and hands what comes back to `endDetached` after its commit.
 */
export async function endConnection(t: Tx, agentId: string, connectionId: string): Promise<Detached | null> {
  const x = await lockBinding(t, agentId);
  if (!x || x.revoked || x.connection_id !== connectionId) return null;
  return detach(t, agentId, connectionId, null, ["running"]);
}

/**
 * A refresh: token `raw`, shown by client `clientId`, exchanged for a fresh pair, the old pair void with it. Null for every refusal alike
 * (`invalid_grant`). One shown after its use ends the connection. `admit`: whether the connection may refresh now (each refresh keeps
 * its spent token until it would have run out, so a client refreshing in a loop is held to a budget); `slow` when not, nothing spent.
 */
export async function refreshTokens(
  app: FastifyInstance,
  hub: HubControl | null,
  o: { raw: string; clientId: string; open: readonly CloudProduct[]; admit: (connectionId: string) => Promise<boolean> },
): Promise<Tokens | "slow" | null> {
  const { db } = app.deps;
  const hash = hashOf(o.raw);
  const seen = (await db.query<{ agent_id: string; connection_id: string }>("select agent_id, connection_id from external_tokens where token_hash = $1 and kind = 'refresh'", [hash])).rows[0];
  if (!seen) return null;
  if (!(await o.admit(seen.connection_id))) return "slow";
  const done = await db.tx(async (t): Promise<{ tokens: Tokens } | { ended: Detached | null } | null> => {
    const agent = await lockAgent(t, seen.agent_id);
    const x = await lockBinding(t, agent.id);
    const { rows } = await t.query<{ id: string; connection_id: string; generation: string; live: boolean; used: boolean; client: string | null; current: string; product: string }>(
      `select tk.id, tk.connection_id, tk.generation::text as generation, tk.revoked_at is null and tk.expires_at > clock_timestamp() as live,
              tk.used_at is not null as used, xc.oauth_client as client, xc.generation::text as current, xc.product
         from external_tokens tk join external_connections xc on xc.id = tk.connection_id and xc.owner_id = tk.owner_id
        where tk.token_hash = $1 and tk.kind = 'refresh' for update of tk`,
      [hash],
    );
    const r = rows[0];
    if (!r || !x || x.revoked || x.connection_id !== r.connection_id || r.generation !== r.current) return null;
    // Before anything else it says: a spent one, whoever shows it.
    if (r.used) return { ended: await endConnection(t, agent.id, r.connection_id) };
    if (!r.live || r.client !== o.clientId || agent.deleted || !(o.open as readonly string[]).includes(r.product)) return null;
    if (!(await accountEligible(t, agent.ownerId, false))) return null;
    await t.query("update external_tokens set used_at = clock_timestamp() where id = $1", [r.id]);
    // (The access tokens it replaces open nothing from now on, and nothing needs them kept.)
    await t.query("delete from external_tokens where connection_id = $1 and kind = 'access'", [r.connection_id]);
    return { tokens: await issueTokens(t, { ownerId: agent.ownerId, agentId: agent.id, connectionId: r.connection_id, generation: Number(r.generation) }, r.id) };
  });
  if (done === null) return null;
  if ("tokens" in done) return done.tokens;
  app.log.warn({ metric: "cloud_refresh_reused" }, "external assistant: a spent refresh token was shown again; its connection is ended");
  if (done.ended !== null) await endDetached(app, hub, done.ended);
  return null;
}
