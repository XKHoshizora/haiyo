import type { FastifyInstance } from "fastify";
import type { Tx } from "../../db.ts";
import type { RunTicket } from "../runtime/port.ts";
import { lockAgents } from "../store.ts";
import type { HubControl } from "./contracts.ts";

/**
 * What ENDS an external Agent's connection, and what is done once that committed: its owner's 断开, a re-pair and a delete (pairing.ts), an
 * assistant's sign-in exchanged again or shown twice (cloud/), and a password reset (auth/auth.ts). One way for all of them.
 * Imports nothing that leads back to the routes that call it: auth/auth.ts is beneath the session, and the session beneath pairing.ts.
 */

/** The states of a line sent to the desk (`external_desk_jobs`) while a computer has it in hand. */
export const DESK_JOB_AT_WORK = "('handed','claimed','stopping')";

/** A run of the Agent's as the detaching transaction read it: what is cancelled after commit, and only while it is still so. */
interface TakenRun {
  id: string;
  ownerId: string;
  conversationId: string;
  status: "queued" | "running";
  offerId: string | null;
}

/**
 * What a 断开 or a re-pair took away from an Agent, for after commit: the connection it left, whether that connection still serves
 * another Agent (then the hub detaches this one only), and the Agent's runs (`from` those statuses) as they stood under the binding's
 * lock — the old connection's, never one a replacement accepts after the commit (review #6).
 */
export interface Detached {
  agentId: string;
  connectionId: string;
  shared: boolean;
  runs: TakenRun[];
}

/**
 * Detaches Agent `agentId` (its `external_agents` row AND its connection's row locked `for update` by the caller, `connectionId` its
 * connection) from that connection, in the caller's transaction: the connection revoked and its generation raised when no other Agent is
 * on it; else the Agent alone moved onto a revoked copy (`to`: or onto connection `to`, a re-pair). The Agent's tokens are void either way
 * (§2.2). Its runs `from` those statuses are read here, under those locks (an acceptance takes the connection `for share` first: none is
 * accepted on the old connection meanwhile) — what is cancelled after commit. `ownerChat`: the binding's grant of the plugin page's own chat
 * from now on (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1) — what a re-pair's 确认 carried, else (断开, a delete) none: never the
 * old binding's.
 */
export async function detach(t: Tx, agentId: string, connectionId: string, to: string | null, from: ReadonlyArray<"queued" | "running">, ownerChat = false): Promise<Detached> {
  await detachDesk(t, agentId);
  const taken = await t.query<{ id: string; owner_id: string; conversation_id: string; status: "queued" | "running"; offer_id: string | null }>(
    `select id, owner_id, conversation_id, status, offer_id::text as offer_id from agent_runs
      where agent_id = $1 and producer = 'external' and status = any($2::text[]) order by created_at, id`,
    [agentId, [...from]],
  );
  const runs = taken.rows.map((r) => ({ id: r.id, ownerId: r.owner_id, conversationId: r.conversation_id, status: r.status, offerId: r.offer_id }));
  // Their end is due from here on. `endDetached` ends them right after the commit; one it could not (the process stopped, the database busy)
  // is overdue for the hub's sweep (sweep.ts, every 30 s and first at boot), not left to the deadline it had, half a day or a week off.
  if (runs.length > 0) await t.query("update agent_runs set deadline_at = now(), outcome_at_deadline = 'agent_offline' where id = any($1::uuid[])", [runs.map((r) => r.id)]);
  const shared =
    ((await t.query("select 1 from external_agents where connection_id = $1 and agent_id <> $2 limit 1", [connectionId, agentId])).rowCount ?? 0) > 0;
  let target = to;
  if (target === null && shared) {
    // The Agent's own revoked copy of the connection (same machine and key, never live): unbound, its product, form and mark kept.
    const copy = await t.query<{ id: string }>(
      `insert into external_connections (owner_id, kind, label, machine, public_key, oauth_client, generation, socket_seq, client_version, capabilities, product, revoked_at)
       select owner_id, kind, label, machine, public_key, oauth_client, generation + 1, socket_seq, client_version, capabilities, product, now()
         from external_connections where id = $1 returning id`,
      [connectionId],
    );
    target = copy.rows[0]!.id;
  }
  // Another connection: what its window pays with is not known until its `ready` says (key billing D4) — `unknown` until then.
  if (target !== null) await t.query("update external_agents set connection_id = $2, billing_seen = 'unknown', updated_at = now() where agent_id = $1", [agentId, target]);
  await t.query("update external_agents set owner_chat = $2, updated_at = now() where agent_id = $1 and owner_chat is distinct from $2", [agentId, ownerChat]);
  if (!shared) {
    await t.query("update external_connections set revoked_at = now(), generation = generation + 1, updated_at = now() where id = $1 and revoked_at is null", [connectionId]);
  }
  await t.query("update external_tokens set revoked_at = now() where agent_id = $1 and revoked_at is null", [agentId]);
  return { agentId, connectionId, shared, runs };
}

/** Agent `agentId`'s connection, locked `for update` with its `external_agents` row (after the Agent's own lock: the service's order). */
export async function lockBinding(t: Tx, agentId: string): Promise<Binding | undefined> {
  const { rows } = await t.query<Binding>(
    `select xa.connection_id, xc.revoked_at is not null as revoked
       from external_agents xa join external_connections xc on xc.id = xa.connection_id
      where xa.agent_id = $1 for update of xa, xc`,
    [agentId],
  );
  return rows[0];
}

/** The old computer cannot confirm anything after detach. An old handout is uncertain, never a command for its successor. The next
 * pairing's computer counts its switch changes from the start again. */
async function detachDesk(t: Tx, id: string): Promise<void> {
  await t.query("update external_agents set desk_enabled = false, desk_mode = null, desk_epoch = desk_epoch + 1, desk_counter = 0 where agent_id = $1", [id]);
  await t.query(`update external_desk_jobs set state = case when state = 'waiting' then 'off' else 'uncertain' end, command = null
    where agent_id = $1 and (state = 'waiting' or state in ${DESK_JOB_AT_WORK})`, [id]);
}

/**
 * 断开 of Agent `agentId`, under its locks: a sign-in its owner said yes to whose code was not yet exchanged ends with it, so
 * that code shown afterwards opens nothing. Also for an Agent that was never connected, which 断开 otherwise leaves as it is.
 */
async function endApprovals(t: Tx, agentId: string): Promise<void> {
  await t.query("update external_oauth_requests set ended_at = now() where agent_id = $1 and ended_at is null", [agentId]);
}

/** An Agent's connection as `lockBinding` read and locked it. */
export type Binding = { connection_id: string; revoked: boolean };

/**
 * 断开 of Agent `agentId`, locked by the caller and its binding with it (`x`: `lockBinding`). (An assistant connected by URL: a yes given on
 * its sign-in page and not yet used ends too, whether it is connected or not.) What it took away, for `endDetached`; null when it was
 * unbound already: nothing else to take away (断开 again changes nothing).
 */
export async function disconnect(t: Tx, agentId: string, x: Binding): Promise<Detached | null> {
  await endApprovals(t, agentId);
  if (x.revoked) return null;
  return detach(t, agentId, x.connection_id, null, ["queued", "running"]);
}

/**
 * After a 断开, a re-pair or a delete committed: the hub told FIRST — exactly the offers that ran on the old connection, as the detaching
 * transaction read them (review #6) — then those runs ended `cancelled` through the port's one external end, each only while it is
 * still as it was read (its status and offer, under its lock): never a run accepted, re-offered or ended since. Never throws: the
 * connection is ended whatever becomes of this, so each step is done by itself (`byItself`), and the sweep ends a run left over (`detach`).
 */
export async function endDetached(app: FastifyInstance, hub: HubControl | null, d: Detached): Promise<void> {
  const offers = d.runs.filter((r) => r.status === "running" && r.offerId !== null).map((r) => r.offerId!);
  if (hub !== null) await byItself(app, () => hub.revoke(d.connectionId, d.shared ? { agentId: d.agentId, offers } : { offers }));
  for (const r of d.runs) {
    const run: RunTicket = { id: r.id, agentId: d.agentId, ownerId: r.ownerId, conversationId: r.conversationId };
    const still = async (t: Tx): Promise<boolean> =>
      ((await t.query("select 1 from agent_runs where id = $1 and status = $2 and offer_id is not distinct from $3::uuid", [r.id, r.status, r.offerId])).rowCount ?? 0) > 0;
    await byItself(app, () => app.agentPort.endExternalRun(run, { status: "cancelled" }, r.status, still));
  }
}

/** One thing to do after a commit that stands: its failure is logged, and the next thing is done all the same. */
async function byItself(app: FastifyInstance, step: () => Promise<unknown>): Promise<void> {
  try {
    await step();
  } catch (err) {
    app.log.error({ err }, "external: one step after a connection's end failed; the others are done, and the sweep ends a reply left over");
  }
}

/**
 * A PASSWORD RESET ends the account's sign-ins, and with them everything connected to it — a paired computer and an assistant connected by
 * URL alike: each acts with a key or a token of its own, so what was connected from a stolen account would outlive its recovery. The owner
 * then finds each Agent as after 断开, and connects it again.
 *
 * In the reset's transaction (auth/auth.ts), in two steps, because the reset deletes the sessions in between and whoever holds an Agent may
 * wait for its owner's session (desk.ts `signedIn`): the Agents are locked BEFORE, in id order, as a person's disable takes them.
 */
export async function lockConnectedAgents(t: Tx, authUserId: string): Promise<string[]> {
  const { rows } = await t.query<{ id: string }>(
    `select xa.agent_id as id from external_agents xa
       join principals p on p.id = xa.agent_id join principals o on o.id = p.owner_id
       join agents a on a.principal_id = xa.agent_id
      where o.auth_user_id = $1 and a.deleted_at is null order by xa.agent_id`,
    [authUserId],
  );
  const ids = rows.map((r) => r.id);
  await lockAgents(t, ids);
  return ids;
}

/** What a reset ended: its Agents' (`Detached`), and the connections no Agent was on (a computer paired, nothing made on it). */
export interface EndedConnections {
  agents: Detached[];
  bare: string[];
}

/**
 * The second step: each of `agentIds` (locked by the first) disconnected, then every connection of the account still live. All their bindings
 * are locked first and then all the connections, each in id order: a computer signing in again holds bindings of its own while it waits for
 * its connection (socket.ts `raiseSocket`), so an Agent at a time — binding, connection, the next binding — the two could wait for each other.
 */
export async function endConnections(t: Tx, authUserId: string, agentIds: readonly string[]): Promise<EndedConnections> {
  await t.query("select 1 from external_agents where agent_id = any($1::uuid[]) order by agent_id for update", [agentIds]);
  await t.query("select 1 from external_connections xc join principals p on p.id = xc.owner_id where p.auth_user_id = $1 order by xc.id for update of xc", [authUserId]);
  const agents: Detached[] = [];
  for (const id of agentIds) {
    const x = await lockBinding(t, id);
    const d = x === undefined ? null : await disconnect(t, id, x);
    if (d !== null) agents.push(d);
  }
  const { rows } = await t.query<{ id: string }>(
    `update external_connections xc set revoked_at = now(), generation = xc.generation + 1, updated_at = now()
       from principals p where p.auth_user_id = $1 and xc.owner_id = p.id and xc.revoked_at is null returning xc.id`,
    [authUserId],
  );
  return { agents, bare: rows.map((r) => r.id) };
}

/** After that commit: `endDetached` for each Agent, and the hub told of the connections no Agent was on. Never throws, as it. */
export async function afterConnectionsEnded(app: FastifyInstance, hub: HubControl | null, e: EndedConnections): Promise<void> {
  for (const d of e.agents) await endDetached(app, hub, d);
  if (hub !== null) for (const id of e.bare) await byItself(app, () => hub.revoke(id, { offers: [] }));
}
