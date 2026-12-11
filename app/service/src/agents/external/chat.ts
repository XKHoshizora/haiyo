import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors, type ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { VISIBLE_JOIN } from "../../conversations/store.ts";
import { onSnapshot, type Queryable, type Tx } from "../../db.ts";
import { AppError, isBusy } from "../../errors.ts";
import { attachmentsOf, MESSAGE_COLUMNS, notReport, toStored, type MessageRow, type StoredMessage } from "../../messages/model.ts";
import { accountIneligible, sendBody, type MessageOperations } from "../../messages/routes.ts";
import { uuidParam } from "../../schemas.ts";
import { accountEligible } from "../../session.ts";
import { lockAgent } from "../store.ts";
import { CHAT_SKEW_MS, CONNECTOR_CHAT_READ_PATH, CONNECTOR_CHAT_SEND_PATH, connectorChatMessage } from "./contracts.ts";
import { signedBy } from "./socket.ts";

/**
 * THE PLUGIN PAGE'S OWN CHAT (docs/design/2026-12-11-dsh-plugin-own-chat.md revision 2): the Haiyo page in DeepSeek Harness shows and
 * writes the owner's own one-to-one conversation with an external Agent bound to that computer — Haiyo's own record, the same one the web
 * shows. Two signed requests, no socket, no push, no session (contracts.ts `CONNECTOR_CHAT_READ_PATH`, `CONNECTOR_CHAT_SEND_PATH`).
 *
 * THE ONE CHECK (`authorizeOwnerChat`), at every request, every row read fresh: `at` within `CHAT_SKEW_MS` of the site's clock; the
 * connection live at that generation; the signature its key's, over the path and the payload exactly (`connectorChatMessage`); and, for an
 * Agent, that Agent bound to this connection NOW, not deleted, its grant (`external_agents.owner_chat`, migration 126) true, and its own
 * conversation (`agent_conversations`, one per Agent, made with it) the connection's owner's. 断开, a delete or pairing again changes a row
 * this reads: the next request is refused — there is nothing to close. Any failure is the same 403 `{refused: "not_allowed"}`.
 *
 * ONE PROJECTION (`ownerChatPage`) of every row the page ever gets: of that conversation, under the owner's visibility as it is now
 * (`VISIBLE_JOIN`), only ordinary messages (`text`, `file`) spoken by the owner or the Agent — never a system notice (whoever its
 * `sender_id`), an errand's report (`notReport`), reasoning, a memory card or a receipt: `seq`, who, the display text, the time, the
 * attachments' names.
 *
 * A SEND IS THE WEB'S SEND (messages/routes.ts `SendOperation`): the account's gates, the owner's send budget on the web's own limiter, the
 * message stored and its run started in one transaction — the binding held there (`for share`, after the Agent's row: the service's order),
 * the check made again under that lock, a repeat of a `clientTxn` included — published after. A read spends the owner's budget of the web's
 * message list. The sender is always the binding's owner.
 *
 * Nothing is logged here but codes: no text, payload, signature or name.
 */

/** The most rows a read returns. */
export const OWNER_CHAT_PAGE = 30;
/** The longest payload taken (a message's 8 000 characters, escaped, and the request's fields). */
const PAYLOAD_MAX = 64_000;

/** A binding the page may chat through: the Agent, its name, and its own conversation with the connection's owner. */
export interface OwnerChatBinding {
  agentId: string;
  name: string;
  conversationId: string;
}
/** What the one check found: whose connection, at which generation; its granted bindings now; the one the request named (else null). */
export interface OwnerChatAccess {
  ownerId: string;
  connectionId: string;
  generation: number;
  agents: OwnerChatBinding[];
  agent: OwnerChatBinding | null;
}
/** What a request says of itself, in its signed payload. */
export interface OwnerChatClaim {
  connectionId: string;
  generation: number;
  at: string;
  agentId?: string | undefined;
}

/**
 * The connection's bindings whose grant is true now, paused Agents included (deleted ones not): of `agentId` alone when given. `lock`: their
 * `external_agents` and connection rows taken `for share` (as kind.ts `lockStanding` takes them — after the Agent's own row): a 断开, a
 * re-pair or a delete waits for the transaction that holds them, or committed first and is what is read.
 */
async function grantedBindings(q: Queryable, connectionId: string, generation: number, agentId: string | null, lock: boolean): Promise<OwnerChatBinding[]> {
  const { rows } = await q.query<{ agent_id: string; name: string; conversation_id: string }>(
    `select xa.agent_id, p.display_name as name, ac.conversation_id
       from external_connections xc
       join external_agents xa on xa.connection_id = xc.id and xa.owner_chat
       join principals p on p.id = xa.agent_id and p.owner_id = xc.owner_id
       join agents a on a.principal_id = xa.agent_id and a.producer = 'external' and a.deleted_at is null
       join agent_conversations ac on ac.agent_id = xa.agent_id and ac.owner_id = xc.owner_id
       join conversations c on c.id = ac.conversation_id and c.type = 'agent'
      where xc.id = $1 and xc.generation = $2 and xc.revoked_at is null and ($3::uuid is null or xa.agent_id = $3::uuid)
      order by a.created_at, xa.agent_id${lock ? "\n      for share of xa, xc" : ""}`,
    [connectionId, generation, agentId],
  );
  return rows.map((r) => ({ agentId: r.agent_id, name: r.name, conversationId: r.conversation_id }));
}

/**
 * THE ONE CHECK (see the head), for both requests: null for ANY failure — a time outside the window, no such live connection, another
 * generation, a signature that is not its key's over `signed.path` and `signed.payload`, an Agent not bound to it now, not granted, deleted,
 * or without its conversation. `now`: the site's clock (a test's own).
 */
export async function authorizeOwnerChat(
  q: Queryable,
  signed: { path: string; payload: string; sig: string },
  claim: OwnerChatClaim,
  now: number = Date.now(),
): Promise<OwnerChatAccess | null> {
  const at = Date.parse(claim.at);
  if (!Number.isFinite(at) || Math.abs(now - at) > CHAT_SKEW_MS) return null;
  const { rows } = await q.query<{ owner_id: string; public_key: string | null; generation: string }>(
    `select owner_id, public_key, generation::text as generation
       from external_connections where id = $1 and revoked_at is null and kind in ('connector', 'plugin')`,
    [claim.connectionId],
  );
  const c = rows[0];
  if (!c || c.public_key === null || Number(c.generation) !== claim.generation) return null;
  if (!signedBy(c.public_key, connectorChatMessage(signed.path, signed.payload), signed.sig)) return null;
  const agents = await grantedBindings(q, claim.connectionId, claim.generation, null, false);
  let agent: OwnerChatBinding | null = null;
  if (claim.agentId !== undefined) {
    agent = agents.find((a) => a.agentId === claim.agentId) ?? null;
    if (agent === null) return null;
  }
  return { ownerId: c.owner_id, connectionId: claim.connectionId, generation: claim.generation, agents, agent };
}

/**
 * The check again INSIDE a send's transaction, under lock, in the service's order: the Agent's conversation and row (`lockAgent`), then
 * its binding `for share` — the same binding, granted, of the same conversation, or the send is refused with nothing stored (a repeat of a
 * `clientTxn` too: this runs before the send looks for one).
 */
export function holdOwnerChat(access: OwnerChatAccess, agent: OwnerChatBinding): (t: Tx) => Promise<void> {
  return async (t) => {
    await lockAgent(t, agent.agentId, agent.conversationId);
    const still = await grantedBindings(t, access.connectionId, access.generation, agent.agentId, true);
    if (still[0]?.conversationId !== agent.conversationId) throw notAllowed();
  };
}

/** A row of the page (`ownerChatPage`). */
export interface OwnerChatRow {
  seq: number;
  from: "owner" | "agent";
  text: string;
  at: string;
  /** Its files, by name only. */
  attachments: string[];
}
export interface OwnerChatPage {
  /** At most `OWNER_CHAT_PAGE`, ascending by seq. */
  messages: OwnerChatRow[];
  /** Rows of the projection older than the first returned exist. */
  older: boolean;
  /** The cursor for what is new: the newest row of the projection (the `after` given when nothing is newer); null when there is none. */
  latest: number | null;
}

/**
 * SQL after `from messages m`: message `m` is a row of THE PROJECTION — visible to the owner now (`VISIBLE_JOIN`, reader `$1`), of
 * conversation `$2`, an ordinary message (`text` or `file`: never a `system` notice, whatever its `sender_id`), spoken by the owner (`$1`)
 * or the Agent (`$3`), and not an errand's report (`notReport`).
 */
const PROJECTED = `${VISIBLE_JOIN} where m.conversation_id = $2 and m.kind in ('text', 'file') and m.sender_id in ($1, $3) and ${notReport("m")} and (btrim(coalesce(m.body ->> 'text', '')) <> '' or m.body ? 'attachment' or m.body ? 'attachments')`;

/** What the page is given of one message: no reasoning, no card, no receipt, no picture — the display text and the files' names. */
const rowOf = (m: StoredMessage, ownerId: string): OwnerChatRow => ({
  seq: m.seq,
  from: m.senderId === ownerId ? "owner" : "agent",
  text: typeof m.body.text === "string" ? m.body.text : "",
  at: m.createdAt.toISOString(),
  attachments: attachmentsOf(m.body).map((f) => f.name),
});

/**
 * THE PROJECTION (see the head): the page of `chat`'s conversation — no cursor: the newest `OWNER_CHAT_PAGE` rows; `before`: the ones
 * before that seq; `after`: up to `OWNER_CHAT_PAGE` after it, oldest first. `latest`: the newest row of the projection — unless more than a
 * page is newer than `after`, then the last row returned, so that the next `after` leaves no hole.
 */
export async function ownerChatPage(
  q: Queryable,
  chat: { ownerId: string; agentId: string; conversationId: string },
  cursor: { after?: number | undefined; before?: number | undefined } = {},
): Promise<OwnerChatPage> {
  const params = [chat.ownerId, chat.conversationId, chat.agentId];
  const newest = async (): Promise<number | null> => {
    const { rows } = await q.query<{ seq: string | null }>(`select max(m.seq)::text as seq from messages m ${PROJECTED}`, params);
    return rows[0]?.seq == null ? null : Number(rows[0].seq);
  };
  if (cursor.after !== undefined) {
    const { rows } = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m ${PROJECTED} and m.seq > $4 order by m.seq limit $5`, [
      ...params,
      cursor.after,
      OWNER_CHAT_PAGE + 1,
    ]);
    const page = rows.slice(0, OWNER_CHAT_PAGE).map(toStored);
    const below = page[0]?.seq ?? cursor.after + 1;
    const older = await q.query<{ older: boolean }>(`select exists (select 1 from messages m ${PROJECTED} and m.seq < $4) as older`, [...params, below]);
    // (review 2026-12-11) The cursor is the last row RETURNED, else the one asked from — never a newest read by another statement, which a
    // message landing between the two would let the page skip.
    return { messages: page.map((m) => rowOf(m, chat.ownerId)), older: older.rows[0]?.older === true, latest: page.at(-1)?.seq ?? cursor.after };
  }
  const { rows } = await q.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m ${PROJECTED} and ($4::bigint is null or m.seq < $4::bigint) order by m.seq desc limit $5`,
    [...params, cursor.before ?? null, OWNER_CHAT_PAGE + 1],
  );
  const page = rows.slice(0, OWNER_CHAT_PAGE).map(toStored).reverse();
  return { messages: page.map((m) => rowOf(m, chat.ownerId)), older: rows.length > OWNER_CHAT_PAGE, latest: await newest() };
}

// ───────── the two routes

const notAllowed = (): AppError => new AppError(403, "not_allowed");

const signedBody = z.strictObject({ payload: z.string().min(2).max(PAYLOAD_MAX), sig: z.string().min(1).max(256) });
const claimFields = { connectionId: uuidParam, generation: z.number().int().min(1), at: z.string().min(1).max(64) };
const readOp = z
  .object({ ...claimFields, agentId: uuidParam.optional(), after: z.number().int().min(0).optional(), before: z.number().int().min(1).optional() })
  .refine((p) => p.after === undefined || p.before === undefined, "after or before, not both");
const sendOp = z.object({ ...claimFields, agentId: uuidParam, clientTxn: z.string().max(64), text: z.string().max(PAYLOAD_MAX) });

/** The payload's fields by `schema`, or 400 `invalid_request` (a payload that is not JSON, or not this request's shape). */
function payloadOf<T extends z.ZodType>(payload: string, schema: T): z.output<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    throw new AppError(400, "invalid_request");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new AppError(400, "invalid_request");
  return parsed.data;
}

/** Every failure of these routes as the page reads it: `{refused}` alone — one word, never a detail. */
function refusalOf(err: unknown): { status: number; refused: string } {
  const status = err instanceof AppError ? err.status : (err as FastifyError | undefined)?.statusCode;
  if (status === 429) return { status: 429, refused: "limited" };
  if (err instanceof AppError) {
    if (err.code === "account_ineligible") return { status: 403, refused: "account" };
    // What the web's send refuses of a request itself (its text, a key used for another text): the page's to correct.
    if (err.status === 400 || err.code === "client_txn_reused") return { status: 400, refused: "invalid" };
    if (err.status === 503) return { status: 503, refused: "busy" };
    // Anything else of a 4xx (not found, cannot send, not allowed — a binding changed under the send's lock): the one refusal.
    if (err.status < 500) return { status: 403, refused: "not_allowed" };
  }
  if (hasZodFastifySchemaValidationErrors(err)) return { status: 400, refused: "invalid" };
  if (isBusy(err)) return { status: 503, refused: "busy" };
  // Framework-level client errors: malformed JSON, a body too large, a wrong content type.
  if (typeof status === "number" && status >= 400 && status < 500) return { status: 400, refused: "invalid" };
  return { status: 500, refused: "internal" };
}

function answerRefusal(err: unknown, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const r = refusalOf(err);
  if (r.status >= 500) req.log.error({ code: (err as { code?: unknown } | undefined)?.code ?? null, refused: r.refused }, "plugin page chat: a request failed");
  return reply.code(r.status).send({ refused: r.refused });
}

/**
 * Registers `CONNECTOR_CHAT_READ_PATH` and `CONNECTOR_CHAT_SEND_PATH` (app.ts, with the hub: where the connector's other routes are).
 * `messages`: the message routes' send and their list budget (messages/routes.ts `registerMessageRoutes`).
 */
export function registerOwnerChatRoutes(app: FastifyInstance, messages: MessageOperations): void {
  const { db } = app.deps;
  const legalRequired = (): boolean => app.deps.config.legal.required;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const empty = z.object({});
  const route = { schema: { querystring: empty, body: signedBody }, errorHandler: answerRefusal };

  /** The one check of `body`, sent to `path`: what it found, or the one refusal. */
  async function admitted(path: string, body: z.output<typeof signedBody>, claim: OwnerChatClaim): Promise<OwnerChatAccess> {
    const access = await authorizeOwnerChat(db, { path, payload: body.payload, sig: body.sig }, claim);
    if (access === null) throw notAllowed();
    return access;
  }

  api.post(CONNECTOR_CHAT_READ_PATH, route, async (req) => {
    const op = payloadOf(req.body.payload, readOp);
    // (review 2026-12-11) ONE SNAPSHOT for the check, the account and the rows: a 断开 or a new pairing that commits between them can
    // never leave an old connection a message written after it.
    const answer = await onSnapshot(db, async (t) => {
      const access = await authorizeOwnerChat(t, { path: CONNECTOR_CHAT_READ_PATH, payload: req.body.payload, sig: req.body.sig }, op);
      if (access === null) throw notAllowed();
      if (!(await accountEligible(t, access.ownerId, legalRequired()))) throw accountIneligible();
      const agents = access.agents.map(({ agentId, name }) => ({ agentId, name }));
      if (access.agent === null) return { ownerId: access.ownerId, body: { agents, messages: [], older: false, latest: null } };
      const page = await ownerChatPage(t, { ownerId: access.ownerId, agentId: access.agent.agentId, conversationId: access.agent.conversationId }, { after: op.after, before: op.before });
      return { ownerId: access.ownerId, body: { agents, ...page } };
    });
    // The owner's list budget, spent before anything is said (a refusal here answers nothing of the snapshot).
    await messages.listLimit(req, answer.ownerId);
    return answer.body;
  });

  api.post(CONNECTOR_CHAT_SEND_PATH, route, async (req) => {
    const op = payloadOf(req.body.payload, sendOp);
    // The text by the web's own rules (what its send refuses, this refuses), normalised as it normalises it.
    const input = sendBody.safeParse({ text: op.text, clientTxn: op.clientTxn });
    if (!input.success) throw new AppError(400, "invalid_request");
    const access = await admitted(CONNECTOR_CHAT_SEND_PATH, req.body, op);
    const agent = access.agent!;
    const done = await messages.send(req, { ownerId: access.ownerId, hold: holdOwnerChat(access, agent) }, agent.conversationId, { text: input.data.text, clientTxn: input.data.clientTxn });
    return { seq: done.message.seq };
  });
}
