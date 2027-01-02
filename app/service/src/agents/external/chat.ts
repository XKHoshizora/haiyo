import { createHash } from "node:crypto";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { hasZodFastifySchemaValidationErrors, type ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { personZone } from "../../accounts/zone.ts";
import type { Config } from "../../config.ts";
import { VISIBLE_IN_CHAT_JOIN } from "../../conversations/store.ts";
import { onSnapshot, type Queryable, type Tx } from "../../db.ts";
import { AppError, isBusy } from "../../errors.ts";
import { loadOwnRooms } from "../../memory/passage.ts";
import { DESK_ROWS_ARE_MEMORY_EVIDENCE } from "../../memory/review.ts";
import { attachmentsOf, insertMessage, MESSAGE_COLUMNS, notReport, toStored, type MessageRow, type StoredMessage } from "../../messages/model.ts";
import { accountIneligible, sendBody, type MessageOperations } from "../../messages/routes.ts";
import { MESSAGE_TEXT_MAX } from "../../messages/send.ts";
import { hasVisibleText, stripUnsafeText, uuidParam } from "../../schemas.ts";
import { accountEligible } from "../../session.ts";
import { isKeyed, keyed } from "../../words/lock.ts";
import { resetTopic } from "../conversation.ts";
import { CARE, fitNotes, labelSafe, notesPassage, passageBudget, shownAppellation } from "../runtime/prompt.ts";
import { lockAgent, readOwnedAgent, type AgentRow } from "../store.ts";
import { exchangeDesk, exchangeFields, requestId, topicOf } from "./desk.ts";
import { CHAT_SKEW_MS, CONNECTOR_CHAT_DESK_PATH, hubControl, CONNECTOR_CHAT_READ_PATH, CONNECTOR_CHAT_SELF_PATH, CONNECTOR_CHAT_SEND_PATH, CONNECTOR_CHAT_TURN_PATH, connectorChatMessage } from "./contracts.ts";
import { PRODUCTS, type Product } from "./kind.ts";
import { profileOf, routeOf } from "./profile.ts";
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
 * THE DESK (docs/design/2026-12-12-dsh-native-session.md revision 3, its third review's rulings winning): the owner's chat with the Agent
 * is ONE conversation — at the desk a native DeepSeek Harness session, with that computer's tools; on Haiyo this record. Two more signed
 * requests of the same kind, under the same check: `CONNECTOR_CHAT_SELF_PATH`, who the Agent is for the session's one prompt section
 * (`deskSelf`: the saved fields and the notes of the owner's own chat, never 听说的), and `CONNECTOR_CHAT_TURN_PATH`, a finished turn of
 * that session recorded whole as the owner's and the Agent's messages marked `desk` (`recordDeskTurn`: no run, once per turn, a new desk
 * session a new topic). Both are refused for an Agent its owner paused (`{refused: "paused"}`) and for any binding not of a product
 * connected through a plugin. Words written by anyone but the owner never travel the other way: only the separately signed desk exchange can hand out a new owner send.
 *
 * Nothing is logged here but codes: no text, payload, signature or name.
 */

/** The most rows a read returns. */
export const OWNER_CHAT_PAGE = 30;
/** The longest payload taken (a message's 8 000 characters, escaped, and the request's fields). */
const PAYLOAD_MAX = 64_000;

/**
 * A binding the page may chat through: the Agent, its name, and its own conversation with the connection's owner; the product it is bound
 * as and whether its owner paused it (what the desk's two requests refuse on, after the check).
 */
export interface OwnerChatBinding {
  agentId: string;
  name: string;
  conversationId: string;
  product: Product;
  paused: boolean;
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

/** The products connected through a plugin (profile.ts `routeOf`): the only ones the desk's two requests admit. */
const PLUGIN_PRODUCTS: readonly Product[] = PRODUCTS.filter((p) => routeOf(p) === "plugin");

/**
 * The connection's bindings whose grant is true now, paused Agents included (deleted ones not): of `agentId` alone when given. `lock`: their
 * `external_agents` and connection rows taken `for share` (as kind.ts `lockStanding` takes them — after the Agent's own row): a 断开, a
 * re-pair or a delete waits for the transaction that holds them, or committed first and is what is read. `desk` (the desk's two requests,
 * code review 2026-12-12 finding 8): only a binding whose connection is bound to the Agent's own product, and that product one connected
 * through a plugin (`PLUGIN_PRODUCTS`) — decided in the statement that selects the binding, never after it.
 */
async function grantedBindings(q: Queryable, connectionId: string, generation: number, agentId: string | null, lock: boolean, desk = false): Promise<OwnerChatBinding[]> {
  const { rows } = await q.query<{ agent_id: string; name: string; conversation_id: string; product: Product; paused: boolean }>(
    `select xa.agent_id, p.display_name as name, ac.conversation_id, xa.product, a.paused
       from external_connections xc
       join external_agents xa on xa.connection_id = xc.id and xa.owner_chat
       join principals p on p.id = xa.agent_id and p.owner_id = xc.owner_id
       join agents a on a.principal_id = xa.agent_id and a.producer = 'external' and a.deleted_at is null
       join agent_conversations ac on ac.agent_id = xa.agent_id and ac.owner_id = xc.owner_id
       join conversations c on c.id = ac.conversation_id and c.type = 'agent'
      where xc.id = $1 and xc.generation = $2 and xc.revoked_at is null and ($3::uuid is null or xa.agent_id = $3::uuid)${
        desk ? "\n        and xa.product = xc.product and xa.product = any($4::text[])" : ""
      }
      order by a.created_at, xa.agent_id${lock ? "\n      for share of xa, xc" : ""}`,
    desk ? [connectionId, generation, agentId, PLUGIN_PRODUCTS] : [connectionId, generation, agentId],
  );
  return rows.map((r) => ({ agentId: r.agent_id, name: r.name, conversationId: r.conversation_id, product: r.product, paused: r.paused }));
}

/**
 * THE ONE CHECK (see the head), for both requests: null for ANY failure — a time outside the window, no such live connection, another
 * generation, a signature that is not its key's over `signed.path` and `signed.payload`, an Agent not bound to it now, not granted, deleted,
 * or without its conversation. `now`: the site's clock (a test's own). `desk`: the desk's two requests — also a binding not of the Agent's own
 * product, or of a product not connected through a plugin (`grantedBindings`).
 */
export async function authorizeOwnerChat(
  q: Queryable,
  signed: { path: string; payload: string; sig: string },
  claim: OwnerChatClaim,
  now: number = Date.now(),
  desk = false,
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
  const agents = await grantedBindings(q, claim.connectionId, claim.generation, null, false, desk);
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
    await lockOwnerChat(t, access, agent);
  };
}

/** `holdOwnerChat`'s locks and check (`desk`: the desk's, `grantedBindings`): the Agent's row as locked, and its binding as it is now under that lock. */
async function lockOwnerChat(t: Tx, access: OwnerChatAccess, agent: OwnerChatBinding, desk = false): Promise<{ row: AgentRow; binding: OwnerChatBinding }> {
  const row = await lockAgent(t, agent.agentId, agent.conversationId);
  const still = await grantedBindings(t, access.connectionId, access.generation, agent.agentId, true, desk);
  if (still[0]?.conversationId !== agent.conversationId) throw notAllowed();
  return { row, binding: still[0] };
}

/** A row of the page (`ownerChatPage`). */
export interface OwnerChatRow {
  seq: number;
  from: "owner" | "agent";
  text: string;
  at: string;
  /** Its files, by name only. */
  attachments: string[];
  /** Said at the desk (`body.desk`, recorded by `/chat/turn`): the page's small mark. */
  desk: boolean;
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
 * SQL after `from messages m`: message `m` is a row of THE PROJECTION — visible to the owner now (`VISIBLE_IN_CHAT_JOIN`, reader `$1`), of
 * conversation `$2`, an ordinary message (`text` or `file`: never a `system` notice, whatever its `sender_id`), spoken by the owner (`$1`)
 * or the Agent (`$3`), and not an errand's report (`notReport`); with something to show — words, a file, or, said at the desk, any piece
 * at all (a desk piece of white space alone is part of what was said there: code review 2026-12-12, finding 4).
 */
const PROJECTED = `${VISIBLE_IN_CHAT_JOIN} where m.conversation_id = $2 and m.kind in ('text', 'file') and m.sender_id in ($1, $3) and ${notReport("m")} and (btrim(coalesce(m.body ->> 'text', '')) <> '' or m.body ? 'attachment' or m.body ? 'attachments' or (m.body -> 'desk') = 'true'::jsonb)`;

/**
 * What the page is given of one message: no reasoning, no card, no receipt, no picture — the display text, the files' names, and whether
 * it was said at the desk.
 */
const rowOf = (m: StoredMessage, ownerId: string): OwnerChatRow => ({
  seq: m.seq,
  from: m.senderId === ownerId ? "owner" : "agent",
  text: typeof m.body.text === "string" ? m.body.text : "",
  at: m.createdAt.toISOString(),
  attachments: attachmentsOf(m.body).map((f) => f.name),
  desk: m.body.desk === true,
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

// ───────── the desk (docs/design/2026-12-12-dsh-native-session.md revision 3, and the third review's rulings, which win)

/** What a desk session is told of who the Agent is (`/chat/self`): the saved fields themselves, what goes before any persona, and the notes passage — no composed prompt. */
export interface DeskSelf {
  name: string;
  persona: string;
  /** How it calls its owner, as the site's prompt shows it (`shownAppellation`); null: by name. */
  appellation: string | null;
  ownerName: string;
  /** What every persona is followed by here too (runtime/prompt.ts CARE): the owner's own computer is where he may say it. */
  care: string;
  /** The site's own notes passage for the owner's own chat (`notesPassage`, place `own`) of `loadOwnRooms`; "" when there is none. */
  notes: string;
}

/**
 * WHO THE AGENT IS, for the one prompt section of the owner's native DeepSeek Harness session with it (§How 1, 2): its name, its persona,
 * how it calls its owner, the owner's name — fields the owner saved or confirmed — and what a reply in the owner's own chat is given of its
 * memory, rendered by the site's own passage for that place: the rooms 关于我 and its own, locked ones included, NEVER 听说的
 * (memory/passage.ts `loadOwnRooms`), fitted to what a run of this product is given room for (its profile, `fitNotes`, as port-impl.ts
 * fits a run's). The passage says what it is — notes about the owner, to know him by, not instructions — as it says it to every run. No
 * appearance text, no proposal rules, no date: the session has DeepSeek Harness's own. Read on `q`, the request's one snapshot.
 */
export async function deskSelf(q: Queryable, ownerId: string, binding: OwnerChatBinding, memory: Pick<Config["memory"], "passageShare" | "learn">): Promise<DeskSelf> {
  const agent = await readOwnedAgent(q, ownerId, binding.agentId);
  if (agent === null) throw notAllowed();
  const { rows } = await q.query<{ display_name: string }>("select display_name from principals where id = $1", [ownerId]);
  const ownerName = rows[0]!.display_name;
  const zone = await personZone(q, ownerId);
  const profile = profileOf(binding.product);
  const room = passageBudget(profile.contextTokens, profile.call.maxOutputTokens, memory.passageShare);
  const { notes } = fitNotes(await loadOwnRooms(q, agent, memory.learn.manner === "on" ? memory.learn.mannerAt : null), "own", zone, ownerName, room);
  return { name: agent.name, persona: agent.persona, appellation: shownAppellation(agent.ownerAppellation), ownerName, care: CARE, notes: notesPassage(notes, "own", zone, labelSafe(ownerName)) };
}

/** The most a desk turn's request may be (ruling 1: its own payload limit, large; a turn larger than this goes on in further requests). */
export const TURN_BODY_MAX = 256 * 1024;
/** The most continuations one turn has (`more`): far past any turn a request of `TURN_BODY_MAX` carries in pieces. */
const TURN_MORE_MAX = 10_000;
/** A turn's identity: `<session id>/<turn id>` — the session, what tells a new desk session, is the part before the first `/`. */
const TURN_ID = /^[A-Za-z0-9._:-]{1,128}\/[A-Za-z0-9._:/-]{1,128}$/;

/**
 * A desk turn as it is recorded (`/chat/turn`): which, when it ended, its two texts as stored (`deskText`; "" for none), and the hash of
 * the two as they were SENT (`turnHash`).
 */
export interface DeskTurn {
  turn: string;
  more: number;
  endedAt: string;
  said: string;
  answer: string;
  hash: string;
  requestId?: string;
  last?: boolean;
  end?: "completed" | "stopped" | "failed";
}
/**
 * What recording a turn came to: the seqs it is (or was) stored as; the messages stored now and the topic's notice (none on a repeat);
 * and the topic the turn belongs to (its handed line's, or the conversation's as the turn was recorded), for the computer to know
 * which topic a native session it keeps is in.
 */
interface Recorded {
  seqs: number[];
  stored: StoredMessage[];
  notice: StoredMessage | null;
  topic: number;
}
/**
 * What `recordDeskTurn` is given besides the turn: whether the terms must be accepted (`accountEligible`), and `charge` — the web's send
 * budget spent for this owner (messages/routes.ts `sendLimit`), called at most once, under the turn's locks, for the first admission of a
 * turn's first part.
 */
export interface DeskTurnRules {
  legalRequired: boolean;
  charge: () => Promise<void>;
}

/**
 * A text as a desk message holds it: what message text may not hold removed (`stripUnsafeText`, as for any model output: the computer
 * cannot be asked to send it again) and nothing else — not trimmed, and white space alone is kept (code review 2026-12-12, finding 4): a
 * turn too large for one request goes on in the next, and the white space where it was split is part of the text. Then `pieces`: never
 * cut — split into consecutive pieces of `MESSAGE_TEXT_MAX` characters (code points: a character is never broken), which together are the
 * text; none for "".
 */
const deskText = (s: string | null): string => (s === null ? "" : stripUnsafeText(s));
const pieces = (text: string): string[] => {
  const characters = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < characters.length; i += MESSAGE_TEXT_MAX) out.push(characters.slice(i, i + MESSAGE_TEXT_MAX).join(""));
  return out;
};
/**
 * `said` without one occurrence of `line` bounded by the recorder's "\n\n" (it joins a turn's typed messages with it), the rest joined
 * the same way; null when `line` is not one of those messages (a turn split across continuations included: then it is stored whole).
 */
export function withoutLine(said: string, line: string): string | null {
  for (let i = said.indexOf(line); i >= 0 && line !== ""; i = said.indexOf(line, i + 1)) {
    const end = i + line.length;
    if ((i === 0 || said.slice(i - 2, i) === "\n\n") && (end === said.length || said.startsWith("\n\n", end))) {
      const before = i === 0 ? "" : said.slice(0, i - 2);
      const after = end === said.length ? "" : said.slice(end + 2);
      return before !== "" && after !== "" ? `${before}\n\n${after}` : before + after;
    }
  }
  return null;
}
/**
 * The turn's content as its receipt holds it (code review 2026-12-12, finding 5): sha-256 (hex) of `[said, answer]` exactly as they were
 * SENT — before anything is removed for storing, `answer` null kept null — so that two requests differing in anything are other content.
 * The signature's time is no part of it. The receipt keeps it with the service's key (words/lock.ts `keyed`): plain, the words could be
 * guessed from it.
 */
export const turnHash = (said: string, answer: string | null): string => createHash("sha256").update(JSON.stringify([said, answer])).digest("hex");

/**
 * A FINISHED DESK TURN, RECORDED WHOLE (§How 3 as ruling 1 replaced it): its own operation, not the web's send — the Agent speaks here
 * without a run, so it is refused wherever a run would be. In ONE transaction, in the service's lock order: the conversation and the Agent
 * (`lockAgent`), then the binding `for share` — the same binding, granted, bound to the Agent's own product, one connected through a plugin
 * (`grantedBindings` `desk`), the Agent neither deleted nor paused, the account able to act (`accountEligible`) — all read again under those
 * locks, before anything is answered (code review 2026-12-12, findings 3, 8). Then its receipt (`external_desk_turns`, migration 127: one
 * per binding, Agent, turn and continuation): there already with the same content (`hash`: as sent), the same seqs again — nothing stored,
 * nothing spent; with other content, refused (`invalid_request`). A continuation (`more` > 0) whose predecessor has no receipt yet is
 * refused `turn_order` (409: to be sent again after it; finding 7). Only then the web's send budget, and only for the first part of a turn
 * (`rules.charge`; finding 2) — a continuation spends nothing. A desk session the receipts never saw record a turn without a handed
 * line (by this Agent, whatever the connection) starts a new topic first with such a turn — the existing 「开始新话题」 (`resetTopic`:
 * its notice, the rolling summary of the old topic gone; ruling 5). Then the owner's words, then the Agent's answer, each piece a message of its sender marked `desk` (`insertMessage`: no
 * trigger, no run, no reply), consecutive — nothing can land between them — and the receipt. `said` "" stores nothing of the owner's (an
 * answer alone), `answer` "" nothing of the Agent's (a turn stopped, failed or cut off). (A first part with nothing visible in either text
 * is no turn: the route refuses it before this.)
 */
export async function recordDeskTurn(t: Tx, access: OwnerChatAccess, binding: OwnerChatBinding, turn: DeskTurn, rules: DeskTurnRules): Promise<Recorded> {
  const { row } = await lockOwnerChat(t, access, binding, true);
  if (row.deleted) throw notAllowed();
  if (row.paused) throw agentPaused();
  // A receipt names its request id when the turn held the line handed out. It links only a job handed to THIS binding, and once
  // linked to one turn, to that turn alone. Lock the job after the binding and before the account. An uncertain handout may still
  // have a perfectly good receipt. Nothing here can hand it out again, or link an unhanded request or another generation's.
  const session = turn.turn.slice(0, turn.turn.indexOf("/"));
  const job = turn.requestId === undefined ? null : (await t.query<{ seq: string; turn: string | null; topic: string; text: string }>(
    `select j.seq,j.turn,j.topic,m.body ->> 'text' as text from external_desk_jobs j join messages m on m.conversation_id = j.conversation_id and m.seq = j.seq
      where j.connection_id = $1 and j.generation = $2 and j.agent_id = $3 and j.owner_id = $4 and j.conversation_id = $5
        and j.request_id = $6 and j.handed_at is not null and m.sender_id = j.owner_id and m.client_txn = j.request_id for update of j`,
    [access.connectionId, access.generation, binding.agentId, access.ownerId, binding.conversationId, turn.requestId])).rows[0];
  if (turn.requestId !== undefined && (!job || (job.turn !== null && job.turn !== turn.turn))) throw new AppError(400, "invalid_request");
  if (!(await accountEligible(t, access.ownerId, rules.legalRequired))) throw accountIneligible();
  const receipt = (more: number) =>
    t.query<{ hash: string; seqs: string[]; request_id: string | null; last_part: boolean | null }>("select hash, request_id, last_part, seqs::text[] as seqs from external_desk_turns where connection_id = $1 and agent_id = $2 and turn = $3 and more = $4", [
      access.connectionId,
      binding.agentId,
      turn.turn,
      more,
    ]);
  const prior = (await receipt(turn.more)).rows[0];
  if (prior) {
    if (!isKeyed(prior.hash, binding.agentId, turn.hash) || prior.request_id !== (turn.requestId ?? null)) throw new AppError(400, "invalid_request");
    const seqs = prior.seqs.map(Number);
    return { seqs, stored: [], notice: null, topic: job ? Number(job.topic) : await topicOf(t, binding.conversationId, seqs[0] ?? null) };
  }
  if (turn.more > 0) {
    const before = (await receipt(turn.more - 1)).rows[0];
    if (!before) throw new AppError(409, "turn_order");
    if (before.last_part || before.request_id !== (turn.requestId ?? null)) throw new AppError(400, "invalid_request");
  }
  if (turn.more === 0 && !job) await rules.charge();
  // Step 1's rule: a session starts a new topic with its first recorded turn (never at opening). A turn holding a handed line belongs
  // to the topic that line was sent in, whatever session the computer ran it in: it never resets one — nor does it use up the
  // session's first divider. The session's first turn without one starts its topic, as step 1 would have started it (a window
  // opened by the button whose first turn came from the phone still gets its divider, at the first turn typed in it).
  const seen = await t.query("select 1 from external_desk_turns where agent_id = $1 and session = $2 and request_id is null limit 1", [binding.agentId, session]);
  const reset = job || (seen.rowCount ?? 0) > 0 ? null : await resetTopic(t, access.ownerId, binding.conversationId);
  const notice = reset?.made ? reset.notice : null;
  const stored: StoredMessage[] = [];
  // The turn is recorded as step 1 records it: everything the owner typed in it, then the answer. The line sent from the phone is
  // stored already, as the send itself: it IS the turn's owner line (its seq), and only what the owner typed besides it natively is
  // stored now, after it (the phone line's seq is older, so it shows first whatever the order in the turn).
  const rest = job && turn.more === 0 ? withoutLine(turn.said, job.text) : null;
  const reuse = rest !== null;
  for (const text of pieces(reuse ? rest : turn.said)) stored.push(await insertMessage(t, binding.conversationId, access.ownerId, "text", { text, desk: true }, null));
  for (const text of pieces(turn.answer)) stored.push(await insertMessage(t, binding.conversationId, binding.agentId, "text", { text, desk: true }, null));
  const seqs = stored.map((m) => m.seq);
  if (job) {
    if (reuse) seqs.unshift(Number(job.seq));
    const end = turn.end === "stopped" || turn.end === "failed" ? turn.end : "done";
    await t.query("update external_desk_jobs set turn = $3, state = case when $4 then $5 else state end where agent_id = $1 and request_id = $2",
      [binding.agentId, turn.requestId, turn.turn, turn.last, end]);
  }
  await t.query(
    "insert into external_desk_turns (connection_id, agent_id, turn, more, session, hash, seqs, ended_at, request_id, last_part) values ($1, $2, $3, $4, $5, $6, $7::bigint[], $8, $9, $10)",
    [access.connectionId, binding.agentId, turn.turn, turn.more, session, keyed(binding.agentId, turn.hash), seqs, turn.endedAt, turn.requestId ?? null, turn.last ?? null],
  );
  return { seqs, stored, notice, topic: job ? Number(job.topic) : notice ? notice.seq : await topicOf(t, binding.conversationId) };
}

// ───────── the signed routes

const notAllowed = (): AppError => new AppError(403, "not_allowed");
/** 403 `agent_paused`: the check passed, and the Agent's owner paused it — no desk session is started for it, no turn recorded. */
const agentPaused = (): AppError => new AppError(403, "agent_paused");

const signedBody = z.strictObject({ payload: z.string().min(2).max(PAYLOAD_MAX), sig: z.string().min(1).max(256) });
const claimFields = { connectionId: uuidParam, generation: z.number().int().min(1), at: z.string().min(1).max(64) };
const readOp = z
  .object({ ...claimFields, agentId: uuidParam.optional(), after: z.number().int().min(0).optional(), before: z.number().int().min(1).optional() })
  .refine((p) => p.after === undefined || p.before === undefined, "after or before, not both");
const sendOp = z.object({ ...claimFields, agentId: uuidParam, clientTxn: z.string().max(64), text: z.string().max(PAYLOAD_MAX) });
const selfOp = z.object({ ...claimFields, agentId: uuidParam });
/** A desk turn's request: its own, larger limit (`TURN_BODY_MAX`); `endedAt` when the turn ended at the desk (the claim's `at` is the signature's time). */
const turnBody = z.strictObject({ payload: z.string().min(2).max(TURN_BODY_MAX), sig: z.string().min(1).max(256) });
const turnOp = z.object({
  ...claimFields,
  agentId: uuidParam,
  turn: z.string().regex(TURN_ID),
  more: z.number().int().min(0).max(TURN_MORE_MAX),
  endedAt: z.iso.datetime({ offset: true }),
  said: z.string(),
  answer: z.string().nullable(),
  requestId: requestId.optional(),
  last: z.boolean().optional(),
  end: z.enum(["completed","stopped","failed"]).optional(),
}).refine((op) => op.requestId === undefined ? op.last === undefined && op.end === undefined : op.last !== undefined);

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
    // The desk's two requests, once the check passed, for an Agent its owner paused: the page can say so.
    if (err.code === "agent_paused") return { status: 403, refused: "paused" };
    // A desk turn's continuation before its predecessor was recorded: a passing refusal — the same request, sent again after it, is taken.
    if (err.code === "turn_order") return { status: 409, refused: "order" };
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
 * Registers `CONNECTOR_CHAT_READ_PATH`, `CONNECTOR_CHAT_SEND_PATH`, `CONNECTOR_CHAT_SELF_PATH` and `CONNECTOR_CHAT_TURN_PATH` (app.ts, with
 * the hub: where the connector's other routes are). `messages`: the message routes' send and its budget, and their list budget
 * (messages/routes.ts `registerMessageRoutes`).
 */
export function registerOwnerChatRoutes(app: FastifyInstance, messages: MessageOperations): void {
  const { db } = app.deps;
  const legalRequired = (): boolean => app.deps.config.legal.required;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const empty = z.object({});
  const route = { schema: { querystring: empty, body: signedBody }, errorHandler: answerRefusal };

  /** The one check of `body`, sent to `path` (`desk`: the desk's binding, `grantedBindings`): what it found, or the one refusal. */
  async function admitted(path: string, body: { payload: string; sig: string }, claim: OwnerChatClaim, desk = false): Promise<OwnerChatAccess> {
    const access = await authorizeOwnerChat(db, { path, payload: body.payload, sig: body.sig }, claim, Date.now(), desk);
    if (access === null) throw notAllowed();
    return access;
  }

  api.post(CONNECTOR_CHAT_DESK_PATH, route, async (req) => {
    const op = payloadOf(req.body.payload, z.strictObject({ ...claimFields, ...exchangeFields }));
    const access = await admitted(CONNECTOR_CHAT_DESK_PATH, req.body, op, true);
    return db.tx((t) => exchangeDesk(t, access, op, legalRequired()));
  });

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

  // Who the Agent is, for the desk session (`deskSelf`): its own authority, said plainly — an on-demand read of what the owner saved or
  // confirmed, and the notes a reply in the owner's own chat is given. ONE SNAPSHOT for the check, the product, the account, the pause
  // and every field read (the read's own rule, review 2026-12-11): what is answered is what one moment held.
  api.post(CONNECTOR_CHAT_SELF_PATH, route, async (req) => {
    const op = payloadOf(req.body.payload, selfOp);
    const answer = await onSnapshot(db, async (t) => {
      // The exact live binding, of the Agent's own product, one connected through a plugin: in the statement that selects it (`desk`).
      const access = await authorizeOwnerChat(t, { path: CONNECTOR_CHAT_SELF_PATH, payload: req.body.payload, sig: req.body.sig }, op, Date.now(), true);
      if (access === null) throw notAllowed();
      const agent = access.agent!;
      if (!(await accountEligible(t, access.ownerId, legalRequired()))) throw accountIneligible();
      if (agent.paused) throw agentPaused();
      return { ownerId: access.ownerId, body: await deskSelf(t, access.ownerId, agent, app.deps.config.memory) };
    });
    // A read: the owner's list budget, spent before anything is said.
    await messages.listLimit(req, answer.ownerId);
    return answer.body;
  });

  // A finished desk turn (`recordDeskTurn`). Checked first as every request is (the desk's binding: `desk`); then the one transaction, which
  // reads the binding, the pause and the account again under its locks, answers a repeat, keeps the parts in order and spends the web's
  // send budget once for a turn, at its first part's first admission. After commit: published as any new message is — the owner's clients
  // see it at once —, and the memory review woken as after a reply (`DESK_ROWS_ARE_MEMORY_EVIDENCE`, ruling 3), and as after 「开始新话题」
  // when this turn began a desk session.
  api.post(CONNECTOR_CHAT_TURN_PATH, { schema: { querystring: empty, body: turnBody }, errorHandler: answerRefusal, bodyLimit: TURN_BODY_MAX }, async (req) => {
    const op = payloadOf(req.body.payload, turnOp);
    const said = deskText(op.said);
    const answer = deskText(op.answer);
    // A turn's first part says something; a continuation may be white space alone — it is part of the text (finding 4).
    if (op.more === 0 && !hasVisibleText(said) && !hasVisibleText(answer)) throw new AppError(400, "invalid_request");
    const access = await admitted(CONNECTOR_CHAT_TURN_PATH, req.body, op, true);
    const agent = access.agent!;
    const rules = { legalRequired: legalRequired(), charge: () => messages.sendLimit(req, access.ownerId) };
    const hash = op.requestId === undefined ? turnHash(op.said, op.answer)
      : createHash("sha256").update(JSON.stringify([op.said, op.answer, op.requestId, op.last, op.end])).digest("hex");
    const turn = { turn: op.turn, more: op.more, endedAt: op.endedAt, said, answer, hash, requestId: op.requestId, last: op.last, end: op.end };
    const done = await db.tx((t) => recordDeskTurn(t, access, agent, turn, rules));
    if (done.stored.length > 0) {
      app.deps.conversations.publish({ messages: done.notice === null ? done.stored : [done.notice, ...done.stored], conversations: [] }, req.log);
      if (done.notice !== null) app.deps.memory?.topicReset(agent.agentId, agent.conversationId);
      if (DESK_ROWS_ARE_MEMORY_EVIDENCE) app.deps.memory?.noted(agent.agentId, agent.conversationId);
    }
    // The next line can be handed out only after the final receipt commits. A wake before that commit could find this job still
    // active and leave the owner waiting for the next beat, even with both screens open.
    if (turn.requestId && turn.last) hubControl()?.deskWake?.(agent.agentId);
    return { seqs: done.seqs, topic: done.topic };
  });
}
