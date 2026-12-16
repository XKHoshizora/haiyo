import { detachDesk } from "./desk.ts";
import { randomInt, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { MICRO_PER_POINT } from "../../accounts/store.ts";
import type { Queryable, Tx } from "../../db.ts";
import { AppError, notFound } from "../../errors.ts";
import { perPrincipalLimit } from "../../limits.ts";
import { NAME_PART_PATTERN } from "../../principals/store.ts";
import { agentName, uuidParam } from "../../schemas.ts";
import { PRODUCT_NAMES } from "../../messages/principals.ts";
import { requirePrincipal } from "../../session.ts";
import { createAgent } from "../conversation.ts";
import { agentField, agentIntro, agentPersona } from "../persona.ts";
import type { RunTicket } from "../runtime/port.ts";
import { overLaneLimit, queueRun } from "../runs.ts";
import { lockAgent, readOwnedAgent } from "../store.ts";
import { parseStanding, writeAsks } from "./authority.ts";
import {
  CONNECTOR_OS,
  CONNECTOR_PAIR_PATH,
  CONNECTOR_STATUS_PATH,
  DISCONNECT_PATH,
  externalAgentCreate,
  OWNER_PAIRINGS_PATH,
  ownerConfirm,
  PAIRING_CODE,
  pairClaim,
  pairingCheck,
  pairingStatusMessage,
  pairStatus,
  type HubControl,
  type OwnerPairingMade,
  type OwnerPairingView,
  type PairState,
  type TestTurn,
} from "./contracts.ts";
import { endApprovals } from "./cloud/revoke.ts";
import { connectedByUrl, PRODUCT_BEFORE_PRODUCTS, standingSql, type Product } from "./kind.ts";
import { externalOffersOf, formOf, routeOf } from "./profile.ts";
import { PER_ADDRESS_PER_MINUTE, signedBy } from "./socket.ts";

/**
 * External Agents, the wiring pass (docs/design/2026-12-08-external-agents-wiring.md §1 "Test turn", "断开 / re-pair / delete / second
 * machine", "Switch"; §2 "Pairing"; design 2026-12-01 §4.1, §2.2, §2.3, §8.1; task P1): PAIRING, the external Agent's creation, its
 * TEST TURN and 断开. Shapes and paths are contracts.ts's.
 *
 * PAIRING (ruling D). The signed-in owner asks for a code (8 characters of `PAIRING_CODE`'s alphabet, 10 minutes, single use), stored
 * with the owner AND the session (migration 107); with `agentId` it pairs that external Agent again. The connector claims it with its
 * public key, the machine's name, its system and the products it found: THE FIRST CLAIM IS FINAL — the same claim again (a retry of the
 * very same body) is answered the same, anything else voids the code for both sides. Both screens show `pairingCheck(code, key)`; the
 * owner's 确认 carries it and binds — in ONE statement that also makes the connection — only on the code's owner and session, the claim
 * whose check it is, neither void nor confirmed nor expired. A wrong check voids the code. The connector learns the outcome by a question
 * signed with the claimed key (`pairingStatusMessage`, socket.ts `signedBy`), answered to that key alone. Every refusal on the connector's
 * side is the same 404 `not_found`; on the owner's every refusal of a code is the same 404 with one plain sentence (`COPY.codeGone`).
 *
 * THE PRODUCT IS BOUND TO THE CONNECTION at that 确认 (docs/design/2026-12-10-connector-several-products.md §2; migration 125): the
 * owner's choice on the card (`ownerConfirm.product`; an Agent paired again: its own product), which must be one the connector claimed it
 * found and — for a new connection — one `FORMS` opens; refused otherwise, with what to do. It never changes (125's trigger), the
 * connector is told it with `confirmed` and keeps it, and every socket's `ready` names it (hub.ts).
 *
 * THE EXTERNAL AGENT is made by `createAgent` (the tier limit, the handle check) on a connection of the caller's that is not revoked:
 * no model, `web_search`, `proactive` and `whisper_elsewhere` off (§2.1), then `producer` external and its `external_agents` row with the
 * form `FORMS` gives (product, billing, through `formOf`) — a pair it does not list is refused; so is a product other than the one the
 * connection is bound to, read under the connection's lock (concurrent creates included); what the connector reported decides nothing.
 *
 * THE TEST TURN (§2.3, §8.1 step 8): a run in the Agent's own conversation, the owner's lane, answering no call (`call_seqs` empty), asked
 * by one row of the owner's act `owner_test` at seq 0 (it answers the connection, not a message; migration 107's check and trigger). The
 * hub offers it like any owner's run. Its answer is never posted and never returned: the card reads its state only (`TestTurn`).
 *
 * 断开 (§2.2): the Agent detached under its locks — its connection revoked (generation raised) when it serves no other Agent, else the
 * Agent alone moved onto a revoked copy of it (unbound, its product and mark kept) — and its tokens void; after commit the hub is told
 * (`HubControl.revoke`: the socket closed or the Agent detached, `run.cancel {revoked}` to its running runs), and only then are the
 * Agent's runs read under the binding's lock ended, `cancelled`, through the port's one external end (review #6). Pairing an Agent again
 * replaces its connection the same way (its queued runs stay, to be offered on the new one). Deleting an Agent is 断开 first, in the
 * delete's own transaction (`detachForDelete`, called by `DELETE /api/agents/:id`; review #7).
 *
 * THE PLUGIN PAGE'S OWN CHAT (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1; migration 126): `external_agents.owner_chat` is set
 * only here, only for a product connected through a plugin (profile.ts `routeOf`), only as the owner's request said: at creation
 * (`ownerChat`), or at the 确认 of pairing the Agent again — the new binding takes what that 确认 carried, never the old one's. 断开 and a
 * delete clear it (`detach`). chat.ts reads it, fresh, at every request.
 *
 * THE SWITCH (`config.externalSwitch`): off, no new code, claim, 确认 or external Agent — each a plain sentence; what exists runs on.
 *
 * Nothing is logged here: no code, key, machine's name or answer (wiring §5; the request log's path is app.ts `redactUrl`'s).
 */

/** The code's alphabet: `PAIRING_CODE`'s (no 0 O 1 I L). */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 8;
/** The code's life (§4.1; migration 103's check holds it to this). */
const CODE_MINUTES = 10;
// The connector's two routes are held per client address (no session to count by) to socket.ts `PER_ADDRESS_PER_MINUTE` — the sign-in's
// number, which the socket's upgrade takes too (security S4-4). A connector asks for its status every 3 s (the stub every 2 s), inside it;
// 31^8 codes stay out of reach at that pace.
/** The owner's writes here: the Agent routes' write budget (agents/routes.ts, 30 a minute); the reads, the 留言 list's (routes.ts, 60). */
const OWNER_WRITES_PER_MINUTE = 30;
const OWNER_READS_PER_MINUTE = 60;
/** What `POST /api/agents` gives an Agent made without one (agents/routes.ts `DEFAULT_CHAIN_BUDGET`): the same 50 points. */
const DEFAULT_CHAIN_BUDGET = 50n * MICRO_PER_POINT;

/** The sentences a refusal carries (rules stay invisible: the person reads what to do next, never a bare code). */
export const PAIRING_COPY = {
  codeGone: "这个配对码已经不能用了（过期、已用过，或者被别的电脑占用了）。请在这里重新获取一个配对码，再在电脑上输入。",
  switchedOff: "连接自己的 Agent 还没有开放，开放后「添加 Agent」里会出现入口。",
  notOffered: (product: string) => `${product} 用这种付费方式暂时还不能连接，请选另一种付费方式。`,
  /** (§2) The product chosen on the card is not one the computer said it has. */
  productNotFound: (product: string) => `电脑上没有找到 ${product}。请先在这台电脑上装好 ${product}，再重新获取配对码。`,
  /** (§9) A product `FORMS` does not open is never paired. */
  productClosed: (product: string) => `${product} 暂时还不能连接。`,
  /** (§2) An Agent paired again keeps its own product. */
  productOwn: (product: string) => `这个 Agent 用的是 ${product}，重新连接时也要连接 ${product}。`,
  /** (§2) The connection is bound to another product than the Agent asked for. */
  productOther: (bound: string, product: string) => `这台电脑连接的是 ${bound}，不能用它连接 ${product}。请重新获取配对码，选 ${product} 再连接。`,
  notConnected: (agent: string) => `${agent} 还没有连接电脑。请先重新连接，再试一次。`,
  busy: (agent: string) => `${agent} 正在回复，等这次回复结束后再试一次。`,
  /** (cloud/) An assistant connected by URL has no computer to pair and no test turn: it looks when its owner asks it to. */
  byUrl: (agent: string) => `${agent} 是用网址连接的，不用配对电脑。要重新连接，请在那个助手里重新连接 Haiyo。`,
  /** The owner's own replies this minute used up (the web's own words for a reply's `rate_limited`). */
  tooMany: "回复太频繁了，请稍等一分钟再试。",
} as const;

const codeGone = (): AppError => new AppError(404, "not_found", { message: PAIRING_COPY.codeGone });
const switchedOff = (): AppError => new AppError(409, "external_off", { message: PAIRING_COPY.switchedOff });

/** A fresh code: each character drawn uniformly (`randomInt`) from the alphabet. */
function newCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

interface PairingRow {
  owner_id: string;
  session_id: string | null;
  agent_id: string | null;
  claimed_key: string | null;
  claimed_machine: string | null;
  claimed_os: (typeof CONNECTOR_OS)[number] | null;
  claimed_products: Product[] | null;
  connection_id: string | null;
  confirmed: boolean;
  voided: boolean;
  /** Not yet expired, by the database's clock. */
  live: boolean;
}
const PAIRING_COLUMNS = `owner_id, session_id, agent_id, claimed_key, claimed_machine, claimed_os, claimed_products, connection_id,
  confirmed_at is not null as confirmed, voided_at is not null as voided, expires_at > now() as live`;
async function pairingOf(q: Queryable, code: string, lock = false): Promise<PairingRow | null> {
  if (!PAIRING_CODE.test(code)) return null;
  const { rows } = await q.query<PairingRow>(`select ${PAIRING_COLUMNS} from external_pairings where code = $1${lock ? " for update" : ""}`, [code]);
  return rows[0] ?? null;
}

/** How a code stands for its owner (`OwnerPairingView`). */
function viewOf(code: string, p: PairingRow): OwnerPairingView {
  const claim =
    p.claimed_key === null ? null : { machine: p.claimed_machine!, os: p.claimed_os!, products: p.claimed_products ?? [], check: pairingCheck(code, p.claimed_key) };
  if (p.confirmed) return { state: "confirmed", claim, connectionId: p.connection_id };
  if (p.voided) return { state: "void", claim: null, connectionId: null };
  if (!p.live) return { state: "expired", claim: null, connectionId: null };
  return claim === null ? { state: "open", claim: null, connectionId: null } : { state: "claimed", claim, connectionId: null };
}

const sameProducts = (a: readonly string[] | null, b: readonly string[]): boolean => a !== null && a.length === b.length && a.every((x, i) => x === b[i]);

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
export async function lockBinding(t: Tx, agentId: string): Promise<{ connection_id: string; revoked: boolean } | undefined> {
  const { rows } = await t.query<{ connection_id: string; revoked: boolean }>(
    `select xa.connection_id, xc.revoked_at is not null as revoked
       from external_agents xa join external_connections xc on xc.id = xa.connection_id
      where xa.agent_id = $1 for update of xa, xc`,
    [agentId],
  );
  return rows[0];
}

/** The deletes that detached an Agent in their transaction (`detachForDelete`), for the hub and the runs once the delete answered. */
const deleting = new WeakMap<FastifyRequest, Detached>();

/**
 * DELETING AN AGENT IS 断开 FIRST (wiring §1), in THE DELETE'S OWN TRANSACTION (review #7): called by `DELETE /api/agents/:id`
 * (agents/routes.ts) after its own checks and with the Agent locked (`lockOwned`), before its runs are touched — so a delete the route
 * refuses (429, 404…) or rolls back disconnects nothing, and one that commits is detached with it. A bound external Agent is detached
 * as by 断开; anything else (an in-site Agent, one unbound already) is left as it is. After the delete answered 2xx, the hub is told and
 * the runs read here are cancelled (this file's `onSend` hook — registered with the pairing routes).
 */
export async function detachForDelete(t: Tx, req: FastifyRequest, agentId: string): Promise<void> {
  const x = await lockBinding(t, agentId);
  if (!x || x.revoked) return;
  deleting.set(req, await detach(t, agentId, x.connection_id, null, ["queued", "running"]));
}

/**
 * After a 断开, a re-pair or a delete committed: the hub told FIRST — exactly the offers that ran on the old connection, as the detaching
 * transaction read them (review #6) — then those runs ended `cancelled` through the port's one external end, each only while it is
 * still as it was read (its status and offer, under its lock): never a run accepted, re-offered or ended since.
 */
export async function endDetached(app: FastifyInstance, hub: HubControl | null, d: Detached): Promise<void> {
  const offers = d.runs.filter((r) => r.status === "running" && r.offerId !== null).map((r) => r.offerId!);
  if (hub !== null) await hub.revoke(d.connectionId, d.shared ? { agentId: d.agentId, offers } : { offers });
  for (const r of d.runs) {
    const run: RunTicket = { id: r.id, agentId: d.agentId, ownerId: r.ownerId, conversationId: r.conversationId };
    const still = async (t: Tx): Promise<boolean> =>
      ((await t.query("select 1 from agent_runs where id = $1 and status = $2 and offer_id is not distinct from $3::uuid", [r.id, r.status, r.offerId])).rowCount ?? 0) > 0;
    await app.agentPort.endExternalRun(run, { status: "cancelled" }, r.status, still);
  }
}

export interface PairingDeps {
  /** The hub (wire.ts hands it out); null: nothing external runs in this process — the database is changed all the same. */
  hub: HubControl | null;
}

/**
 * Registers the owner's pairing routes, the connector's two, the external Agent's creation and test turn, 断开, and 断开 before a delete.
 * Not registered by app.ts yet (task X2 does, with the hub).
 */
export function registerPairingRoutes(app: FastifyInstance, o: PairingDeps): void {
  const { db } = app.deps;
  const config = () => app.deps.config;
  const switchOn = (): boolean => config().externalSwitch.enabled;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const writeLimit = perPrincipalLimit(app, OWNER_WRITES_PER_MINUTE);
  const readLimit = perPrincipalLimit(app, OWNER_READS_PER_MINUTE);
  const perAddress = { rateLimit: { max: Math.max(1, Math.round(PER_ADDRESS_PER_MINUTE * config().rateLimitScale)), timeWindow: "1 minute" } };
  const codeParams = z.object({ code: z.string() });
  const idParams = z.object({ id: uuidParam });
  const empty = z.object({});

  const afterDetach = (d: Detached): Promise<void> => endDetached(app, o.hub, d);

  /** 断开 of `ownerId`'s external Agent `agentId` (404 for anyone else's, or an Agent that is not external). */
  async function disconnect(ownerId: string, agentId: string): Promise<void> {
    const d = await db.tx(async (t) => {
      if (!(await readOwnedAgent(t, ownerId, agentId))) throw notFound();
      await lockAgent(t, agentId);
      const x = await lockBinding(t, agentId);
      if (!x) throw notFound();
      // (An assistant connected by URL: a yes given on its sign-in page and not yet used ends too, whether it is connected or not.)
      await endApprovals(t, agentId);
      // Already unbound: nothing else to take away (断开 again changes nothing).
      if (x.revoked) return null;
      return detach(t, agentId, x.connection_id, null, ["queued", "running"]);
    });
    if (d !== null) await afterDetach(d);
  }

  // ───────── the owner's side

  api.post(OWNER_PAIRINGS_PATH, { schema: { querystring: empty, body: z.strictObject({ agentId: uuidParam.optional() }).nullish() } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    if (!switchOn()) throw switchedOff();
    const agentId = req.body?.agentId ?? null;
    if (agentId !== null) {
      const agent = await readOwnedAgent(db, me.id, agentId, standingSql);
      if (!agent || agent.deleted || parseStanding(agent.external) === null) throw notFound();
      if (await connectedByUrl(db, [agentId])) throw new AppError(409, "by_url", { message: PAIRING_COPY.byUrl(agent.name) });
    }
    // A code already taken (31^8 of them, 10 minutes each) is drawn again: `on conflict` makes nothing, the loop draws anew.
    for (;;) {
      const code = newCode();
      const { rows } = await db.query<{ expires_at: Date }>(
        `insert into external_pairings (code, owner_id, session_id, agent_id, expires_at)
         values ($1, $2, $3, $4, now() + make_interval(mins => $5)) on conflict (code) do nothing returning expires_at`,
        [code, me.id, me.sessionId, agentId, CODE_MINUTES],
      );
      if (rows[0]) {
        const made: OwnerPairingMade = { code, expiresAt: rows[0].expires_at.toISOString() };
        return reply.code(201).send(made);
      }
    }
  });

  api.get(`${OWNER_PAIRINGS_PATH}/:code`, { schema: { params: codeParams, querystring: empty } }, async (req): Promise<OwnerPairingView> => {
    const me = await requirePrincipal(req);
    await readLimit(req, me.id);
    const p = await pairingOf(db, req.params.code);
    if (!p || p.owner_id !== me.id || p.session_id !== me.sessionId) throw codeGone();
    return viewOf(req.params.code, p);
  });

  api.post(`${OWNER_PAIRINGS_PATH}/:code/confirm`, { schema: { params: codeParams, querystring: empty, body: ownerConfirm } }, async (req): Promise<OwnerPairingView> => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    if (!switchOn()) throw switchedOff();
    const { code } = req.params;
    // (`contextChoice` is the unconfined form's alone, §4.5; no product is offered unconfined in this pass (`FORMS`), so none is kept.)
    const seen = await pairingOf(db, code);
    if (!seen || seen.owner_id !== me.id || seen.session_id !== me.sessionId) throw codeGone();
    const done = await db.tx(async (t) => {
      // An Agent paired again: its conversation and row first (the service's lock order), then the code.
      const agent = seen.agent_id === null ? null : await lockAgent(t, seen.agent_id, undefined, standingSql);
      const p = await pairingOf(t, code, true);
      if (!p || p.owner_id !== me.id || p.session_id !== me.sessionId || p.claimed_key === null || p.confirmed || p.voided || !p.live || p.agent_id !== seen.agent_id) return null;
      if (req.body.check !== pairingCheck(code, p.claimed_key)) {
        await t.query("update external_pairings set voided_at = now() where code = $1 and confirmed_at is null and voided_at is null", [code]);
        return null;
      }
      if (agent !== null && (agent.ownerId !== me.id || agent.deleted || agent.external === null || agent.external === undefined)) return null;
      // (§2) THE PRODUCT this connection is bound to: the owner's choice on the card — an Agent paired again keeps its own; a page that names
      // none: that Agent's, else the one product there was — one the connector said it found, and for a new connection one FORMS opens.
      const own =
        agent === null ? null : ((await t.query<{ product: Product }>("select product from external_agents where agent_id = $1", [agent.id])).rows[0]?.product ?? null);
      const product: Product = req.body.product ?? own ?? PRODUCT_BEFORE_PRODUCTS;
      const name = PRODUCT_NAMES[product];
      if (own !== null && product !== own) throw new AppError(409, "product_own", { message: PAIRING_COPY.productOwn(PRODUCT_NAMES[own]) });
      if (!(p.claimed_products ?? []).includes(product)) throw new AppError(409, "product_not_found", { message: PAIRING_COPY.productNotFound(name) });
      if (own === null && externalOffersOf([product]).length === 0) throw new AppError(409, "not_offered", { message: PAIRING_COPY.productClosed(name) });
      // THE BINDING, one statement: the code confirmed only on its owner, its session, THE claim whose check was given, and while it is
      // neither void nor confirmed nor expired — and the connection made from that claim, bound to its product, in the same statement.
      const connectionId = randomUUID();
      const bound = await t.query<{ id: string }>(
        `with bound as (
           update external_pairings set confirmed_at = now(), connection_id = $5
            where code = $1 and owner_id = $2 and session_id = $3 and claimed_key = $4
              and voided_at is null and confirmed_at is null and expires_at > now()
           returning owner_id, claimed_machine, claimed_key)
         insert into external_connections (id, owner_id, kind, machine, public_key, product)
         select $5, owner_id, 'connector', claimed_machine, claimed_key, $6 from bound returning id`,
        [code, me.id, me.sessionId, p.claimed_key, connectionId, product],
      );
      if (!bound.rows[0]) return null;
      let detached: Detached | null = null;
      if (agent !== null) {
        // Pairing again replaces the Agent's connection (wiring §1): the Agent onto the new one, the old one revoked unless it serves another.
        // Its queued runs stay, to be offered on the new connection; what runs on the old one now is read here, under the binding's lock.
        const old = await lockBinding(t, agent.id);
        if (!old) throw new Error("external pairing: an Agent paired again has no connection row");
        // (Own chat §How 1) The new binding's grant: what THIS 确认 carried, for a product connected through a plugin — never the old one's.
        const d = await detach(t, agent.id, old.connection_id, connectionId, ["running"], req.body.ownerChat === true && routeOf(product) === "plugin");
        detached = old.revoked ? null : d;
      }
      const view = await pairingOf(t, code);
      return { view: viewOf(code, view!), detached };
    });
    if (done === null) throw codeGone();
    // What ran on the old connection is cancelled once the hub is told — that alone: the new connection may already have accepted the
    // queued runs (review #6).
    if (done.detached !== null) await afterDetach(done.detached);
    return done.view;
  });

  // ───────── the connector's side (no session)

  api.post(CONNECTOR_PAIR_PATH, { config: perAddress, schema: { querystring: empty, body: pairClaim } }, async (req) => {
    const b = req.body;
    if (!switchOn()) throw notFound();
    const check = await db.tx(async (t) => {
      const p = await pairingOf(t, b.code, true);
      if (!p || p.confirmed || p.voided || !p.live) return null;
      if (p.claimed_key === null) {
        await t.query(
          `update external_pairings set claimed_key = $2, claimed_machine = $3, claimed_os = $4, claimed_products = $5::text[], claimed_at = now()
            where code = $1`,
          [b.code, b.publicKey, b.machine, b.os, b.products],
        );
        return pairingCheck(b.code, b.publicKey);
      }
      // The first claim is final: the very same claim again (a retry) is answered the same; any other voids the code for both sides.
      if (p.claimed_key === b.publicKey && p.claimed_machine === b.machine && p.claimed_os === b.os && sameProducts(p.claimed_products, b.products)) {
        return pairingCheck(b.code, b.publicKey);
      }
      await t.query("update external_pairings set voided_at = now() where code = $1", [b.code]);
      return null;
    });
    if (check === null) throw notFound();
    return { check };
  });

  // (EXT-3) The code in the body of a constant path, as the claim's: never in a URL a proxy or an access log keeps.
  api.post(CONNECTOR_STATUS_PATH, { config: perAddress, schema: { querystring: empty, body: pairStatus } }, async (req): Promise<PairState> => {
    const { code } = req.body;
    if (!PAIRING_CODE.test(code)) throw notFound();
    const { rows } = await db.query<PairingRow & { generation: string | null; revoked: boolean | null; product: Product | null }>(
      `select ${PAIRING_COLUMNS},
              (select xc.generation::text from external_connections xc where xc.id = connection_id) as generation,
              (select xc.revoked_at is not null from external_connections xc where xc.id = connection_id) as revoked,
              (select xc.product from external_connections xc where xc.id = connection_id) as product
         from external_pairings where code = $1`,
      [code],
    );
    const p = rows[0];
    // Answered to the claimed key alone: anything else is the 404 of a code that does not exist.
    if (!p || p.claimed_key === null || !signedBy(p.claimed_key, pairingStatusMessage(code, req.body.nonce), req.body.sig)) throw notFound();
    // (§2) Confirmed: the connection and the product it is bound to, which the connector keeps with the pairing.
    if (p.confirmed) {
      return p.connection_id !== null && p.revoked === false && p.product !== null
        ? { state: "confirmed", connectionId: p.connection_id, generation: Number(p.generation), product: p.product }
        : { state: "void" };
    }
    if (p.voided) return { state: "void" };
    if (!p.live) return { state: "expired" };
    return { state: "waiting" };
  });

  // ───────── the external Agent

  const createBody = externalAgentCreate.extend({
    namePart: z.string().regex(NAME_PART_PATTERN),
    name: agentName,
    intro: agentIntro.optional(),
    field: agentField.optional(),
    persona: agentPersona.optional(),
  });
  api.post("/api/external/agents", { schema: { querystring: empty, body: createBody } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    if (!switchOn()) throw switchedOff();
    const b = req.body;
    const form = formOf(b.product, b.billing);
    if (form === null) throw new AppError(409, "not_offered", { message: PAIRING_COPY.notOffered(PRODUCT_NAMES[b.product]) });
    const { agent, change } = await db.tx(async (t) => {
      // The connection the caller's own and live (`for share`: a 断开 of it waits), before createAgent takes the account — and (§2) bound
      // to THIS product: read under that lock, and a connection's product never changes (migration 125), so concurrent creates on one
      // connection all meet the same one.
      const c = await t.query<{ product: Product }>(
        "select product from external_connections where id = $1 and owner_id = $2 and kind = 'connector' and revoked_at is null for share",
        [b.connectionId, me.id],
      );
      const bound = c.rows[0]?.product;
      if (bound === undefined) throw notFound();
      if (bound !== b.product) throw new AppError(409, "product_mismatch", { message: PAIRING_COPY.productOther(PRODUCT_NAMES[bound], PRODUCT_NAMES[b.product]) });
      const made = await createAgent(
        t,
        me.id,
        {
          namePart: b.namePart,
          name: b.name,
          intro: b.intro ?? "",
          field: b.field ?? "",
          persona: b.persona ?? "",
          replyMode: "always",
          groupMentions: "members",
          chainBudgetMicro: DEFAULT_CHAIN_BUDGET,
          // §2.1: not offered to an external Agent (they make replies or use the site's tools).
          proactive: false,
          proactiveLevel: "normal",
          memory: true,
          memoryAsk: false,
          sharedNotes: true,
          whisperElsewhere: false,
          webSearch: false,
          ownerAppellation: null,
          reasoning: "none",
          model: null,
        },
        config(),
        false,
      );
      await t.query("update agents set producer = 'external' where principal_id = $1", [made.agent.id]);
      // (Key billing D4) On a key, what its window said at its last authentication — the rule `ready` applies (hub.ts): the window is
      // usually connected already when the Agent is made, and its next `ready` may be far off. Else unknown until a launch is read.
      // (Own chat §How 1) The plugin page's own chat granted only as the card's box showed it, and only for a product connected through a
      // plugin: anything else is made without it.
      const route = routeOf(b.product);
      await t.query(
        `insert into external_agents (agent_id, connection_id, product, family, route, billing, form, billing_seen, owner_chat)
         select $1, $2, $3, 'local', $6, $4, $5,
                case when $4 <> 'key' then 'unknown' when xc.capabilities -> 'key' = 'true'::jsonb then 'key' else 'subscription' end, $7
           from external_connections xc where xc.id = $2`,
        [made.agent.id, b.connectionId, b.product, b.billing, form, route, b.ownerChat === true && route === "plugin"],
      );
      return made;
    });
    // Committed: the connection's socket here serves it from now on (online at once — an Agent made after the connector's `ready` was
    // otherwise offline until it connected again, and every errand to it was `unavailable`; the live run of 2026-12-09).
    o.hub?.adopt?.(b.connectionId, agent.id);
    app.deps.conversations.publish(change, req.log);
    return reply.code(201).send({
      id: agent.id,
      handle: agent.handle,
      name: agent.name,
      intro: agent.intro,
      field: agent.field,
      conversationId: agent.conversationId,
      createdAt: agent.createdAt.toISOString(),
      external: { product: b.product, billing: b.billing, form, connectionId: b.connectionId },
    });
  });

  api.post("/api/external/agents/:id/test", { schema: { params: idParams, querystring: empty, body: empty.nullish() } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    const runId = await db.tx(async (t) => {
      if (!(await readOwnedAgent(t, me.id, req.params.id))) throw notFound();
      const agent = await lockAgent(t, req.params.id, undefined, standingSql);
      const standing = agent.external ?? null;
      if (standing === null) throw notFound();
      if (agent.deleted) throw new AppError(409, "agent_deleted");
      if (await connectedByUrl(t, [agent.id])) throw new AppError(409, "by_url", { message: PAIRING_COPY.byUrl(agent.name) });
      if (agent.paused) throw new AppError(409, "agent_paused");
      if (!standing.bound) throw new AppError(409, "not_connected", { message: PAIRING_COPY.notConnected(agent.name) });
      const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agent.id, agent.conversationId]);
      if ((active.rowCount ?? 0) > 0) throw new AppError(409, "busy_run", { message: PAIRING_COPY.busy(agent.name) });
      // A reply of the owner's own lane, held to its minute as every one is (runs.ts `overLaneLimit`, under the owner's account lock —
      // the lock order's last step, after the Agent's — held until the run is queued): a test card is no way around it (review #12).
      if (await overLaneLimit(t, me.id, "own", config())) throw new AppError(429, "rate_limited", { message: PAIRING_COPY.tooMany });
      // Shown the conversation as it is (its latest message), asked nothing of it: no call, one row of the owner's act at seq 0.
      const latest = await t.query<{ seq: string }>("select seq::text as seq from conversations where id = $1", [agent.conversationId]);
      const queued = await queueRun(t, { id: agent.id, ownerId: me.id }, agent.conversationId, Number(latest.rows[0]!.seq), "human", { id: me.id, lane: "own" }, [me.id], []);
      await writeAsks(t, queued.run.id, [{ seq: 0, rev: null, kind: "owner_test", authorisedBy: me.id, caller: { id: me.id, lane: "own" }, via: "human", errand: null }], "new");
      return queued.run.id;
    });
    // Offered now on the connection's socket (hub.ts `wake`), not at the next sweep: the card is waiting.
    o.hub?.wake();
    return reply.code(201).send({ runId });
  });

  api.get("/api/external/agents/:id/test/:runId", { schema: { params: z.object({ id: uuidParam, runId: uuidParam }), querystring: empty } }, async (req): Promise<TestTurn> => {
    const me = await requirePrincipal(req);
    await readLimit(req, me.id);
    const { rows } = await db.query<{ status: string; error: string | null }>(
      `select r.status, r.error from agent_runs r join principals p on p.id = r.agent_id
        where r.id = $1 and r.agent_id = $2 and p.owner_id = $3
          and exists (select 1 from external_run_asks k where k.run_id = r.id and k.kind = 'owner_test')`,
      [req.params.runId, req.params.id, me.id],
    );
    const r = rows[0];
    if (!r) throw notFound();
    if (r.status === "queued" || r.status === "running") return { state: "waiting", code: null };
    if (r.status === "done") return { state: "answered", code: null };
    return { state: "failed", code: r.error ?? r.status };
  });

  // ───────── 断开, and before a delete

  api.post(DISCONNECT_PATH(":id"), { schema: { params: idParams, querystring: empty, body: empty.nullish() } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    await disconnect(me.id, req.params.id);
    return reply.code(204).send();
  });

  // Deleting an Agent is 断开 first (wiring §1), in the delete's own transaction (`detachForDelete`, review #7): once that delete has
  // answered 2xx — it committed — the hub is told and the runs it read are cancelled. Never for a delete refused or rolled back.
  app.addHook("onSend", async (req, reply, payload) => {
    const d = deleting.get(req);
    if (d === undefined) return payload;
    deleting.delete(req);
    if (reply.statusCode >= 200 && reply.statusCode < 300) {
      await afterDetach(d).catch(() =>
        req.log.error({ agentId: d.agentId, code: "external_detach_after_delete" }, "a deleted external Agent's runs could not be stopped now; their leases end them"),
      );
    }
    return payload;
  });
}
