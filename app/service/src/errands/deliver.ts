import type { FastifyBaseLogger } from "fastify";
import { lockAgents } from "../agents/store.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { lockConversation } from "../conversations/store.ts";
import { renderNotice } from "../conversations/system.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { insertMessage, type MessageBody, type StoredMessage, type SystemEvent } from "../messages/model.ts";
import { AGENT_CARD_COLUMNS, agentCardOf, type AgentCard, type AgentCardRow } from "../principals/store.ts";
import { guardHit } from "./guard.ts";
import { withoutLinksAndCalls } from "./text.ts";
import type { DeliveryKind, EndCause, EndReason, ErrandState, LineCode } from "./types.ts";

/**
 * Errands (托办), lane A, A8a: the outbox and the cards' wire (docs/design/2026-11-28-errands-plan.md, A8a; v2 §3.4–§3.6; T9–T11; X17,
 * X20). Every card, line and report reaches an owner's own conversation through a row of `errand_deliveries`, delivered here after the
 * commit that wrote it (and by the sweep, A12, for what a crash left behind), each in its own transaction. What a card says live (its
 * state, the opening, the notes) is built when it is read (`errandWireOf`), for its owner alone. Nothing here logs a text: counters only.
 */

export interface DeliverDeps {
  db: Db;
  /** After commit: the delivered messages to their conversation's sockets (and phones, as any message). */
  conversations?: Pick<ConversationEvents, "publish">;
  /**
   * A card that is already delivered, pushed to its owner again so that its live part (state, opening, notes) is drawn anew (X17):
   * `Hub.pushNoticeAgain`.
   */
  realtime?: { pushNoticeAgain(conversationId: string, ownerId: string, seq: number): void };
  /** After commit: B's card was delivered, its push of its own kind (push/notify.ts `errandReceived`). */
  push?: { errandReceived(r: { conversationId: string; ownerId: string; seq: number }): void };
  log: Pick<FastifyBaseLogger, "info" | "error">;
}

/** The line codes that say an errand ended (each counted `errand_ended {reason}` once delivered). */
const ENDING: ReadonlySet<string> = new Set<LineCode>([
  "done",
  "withdrawn",
  "ended_self",
  "ended_other",
  "private",
  "expired",
  "declined",
  "needs_approval",
  "unavailable_other",
  "unavailable_self",
]);

/** A delivery's `client_txn`: `errand:<id>:<kind>:<code>:<n>` (v2 §3.5), unique per sender and conversation. */
export const deliveryTxn = (d: { errandId: string; kind: DeliveryKind; code: string; n: number }): string => `errand:${d.errandId}:${d.kind}:${d.code}:${d.n}`;

interface DeliveryRow {
  id: string;
  errand_id: string;
  owner_id: string;
  agent_id: string;
  kind: DeliveryKind;
  code: string;
  n: number;
  report_id: string | null;
}
const DELIVERY_COLUMNS = "d.id, d.errand_id, d.owner_id, d.agent_id, d.kind, d.code, d.n, d.report_id";

/** What one delivery transaction stored: the messages (in order) and, for counters and pushes after commit, what each was. */
interface Delivered {
  conversationId: string;
  ownerId: string;
  messages: Array<{ message: StoredMessage; kind: DeliveryKind; code: string }>;
}

/**
 * The message of one delivery row, in transaction `t` (the conversation's row and its Agent's are held): a `report` as the Agent's
 * message, body `{text, errand: {id, conversationId}, report: true}` — the text with links and calls stripped (`withoutLinksAndCalls`), no
 * mentions stored; the rest as system notices, whose stored body is only `event`, `actorId`, `errandId`, `text` and, for the vault card
 * `revision`, for a line `code` and `n`.
 */
async function messageOf(t: Tx, conversationId: string, d: DeliveryRow): Promise<StoredMessage> {
  const txn = deliveryTxn({ errandId: d.errand_id, kind: d.kind, code: d.code, n: d.n });
  if (d.kind === "report") {
    const { rows } = await t.query<{ text: string; conversation_id: string | null }>(
      "select r.text, e.conversation_id from errand_reports r join errands e on e.id = r.errand_id where r.id = $1",
      [d.report_id],
    );
    const r = rows[0];
    if (!r) throw new Error("errands: a report delivery without its report");
    const body: MessageBody = {
      text: withoutLinksAndCalls(r.text),
      ...(r.conversation_id === null ? {} : { errand: { id: d.errand_id, conversationId: r.conversation_id } }),
      report: true,
    };
    return insertMessage(t, conversationId, d.agent_id, "text", body, txn, null);
  }
  const event: SystemEvent =
    d.kind === "card"
      ? { event: "errand", actorId: d.agent_id, errandId: d.errand_id }
      : d.kind === "received"
        ? { event: "errand_received", actorId: d.agent_id, errandId: d.errand_id }
        : d.kind === "vault"
          ? { event: "errand_vault", actorId: d.agent_id, errandId: d.errand_id, revision: d.n }
          : { event: "errand_line", actorId: d.agent_id, errandId: d.errand_id, code: d.code as LineCode, n: d.n };
  const text = await renderNotice(t, conversationId, event);
  return insertMessage(t, conversationId, d.agent_id, "system", { ...event, text }, txn, null);
}

/**
 * One delivery, in its own transaction: that owner's own conversation of the row's Agent → that Agent → the row `for update` (and, for a
 * `line`, first that errand's and owner's pending `report` rows, delivered before it in the same transaction: a line never overtakes a
 * report) → the messages → `message_id`. Null when there is nothing to do (delivered meanwhile by another connection) or nowhere to put
 * it (the Agent or its own conversation is gone: left to the sweep, which finds it in the same state).
 */
async function deliverOne(db: Db, row: DeliveryRow): Promise<Delivered | null> {
  return db.tx(async (t) => {
    const own = await t.query<{ conversation_id: string }>(
      `select ac.conversation_id from agent_conversations ac join principals p on p.id = ac.agent_id
        where ac.agent_id = $1 and p.owner_id = $2`,
      [row.agent_id, row.owner_id],
    );
    const conversationId = own.rows[0]?.conversation_id;
    if (conversationId === undefined) return null;
    if (!(await lockConversation(t, conversationId))) return null;
    await lockAgents(t, [row.agent_id]);
    const ids =
      row.kind === "line"
        ? (
            await t.query<{ id: string }>(
              `select d.id from errand_deliveries d
                where d.errand_id = $1 and d.owner_id = $2 and d.kind = 'report' and d.message_id is null
                order by d.created_at, d.n, d.id`,
              [row.errand_id, row.owner_id],
            )
          ).rows.map((r) => r.id)
        : [];
    ids.push(row.id);
    const locked = await t.query<DeliveryRow>(
      `select ${DELIVERY_COLUMNS} from errand_deliveries d where d.id = any($1::uuid[]) and d.message_id is null order by d.id for update`,
      [ids],
    );
    const byId = new Map(locked.rows.map((r) => [r.id, r]));
    const out: Delivered = { conversationId, ownerId: row.owner_id, messages: [] };
    for (const id of ids) {
      const d = byId.get(id);
      if (!d) continue;
      const message = await messageOf(t, conversationId, d);
      await t.query("update errand_deliveries set message_id = $2 where id = $1", [d.id, message.id]);
      out.messages.push({ message, kind: d.kind, code: d.code });
    }
    return out.messages.length === 0 ? null : out;
  });
}

/** After a delivery committed: the messages to their sockets, B's card to its phones, an ending counted, and the cards drawn again. */
async function afterDelivered(deps: DeliverDeps, errandId: string, done: Delivered): Promise<void> {
  deps.conversations?.publish({ messages: done.messages.map((m) => m.message), conversations: [] }, deps.log);
  for (const { message, kind, code } of done.messages) {
    if (kind === "received") deps.push?.errandReceived({ conversationId: done.conversationId, ownerId: done.ownerId, seq: message.seq });
    if (kind === "line" && ENDING.has(code)) {
      const reason = code === "done" ? "done" : ((await deps.db.query<{ end_reason: EndReason | null }>("select end_reason from errands where id = $1", [errandId])).rows[0]?.end_reason ?? "unknown");
      deps.log.info({ metric: "errand_ended", reason }, "an errand ended");
      // Its state changed: both cards are drawn again (X17).
      await republishCards(deps, errandId);
    }
  }
}

/**
 * `deliver(errandId)`: every `errand_deliveries` row of the errand with no `message_id`, oldest first (`created_at`, a `line` after the
 * rest of its moment, `n`), each in its own transaction (`deliverOne`), each told after its commit (`afterDelivered`). Two connections
 * delivering at once deliver each row once (the conversation's row, then the row `for update`, then `message_id` read again). How many
 * messages were stored.
 */
export async function deliver(deps: DeliverDeps, errandId: string): Promise<number> {
  let stored = 0;
  const stuck: string[] = [];
  for (;;) {
    const { rows } = await deps.db.query<DeliveryRow>(
      `select ${DELIVERY_COLUMNS} from errand_deliveries d
        where d.errand_id = $1 and d.message_id is null and not (d.id = any($2::uuid[]))
        order by d.created_at, d.kind = 'line', d.n, d.id
        limit 1`,
      [errandId, stuck],
    );
    const row = rows[0];
    if (!row) return stored;
    const done = await deliverOne(deps.db, row);
    if (done === null) {
      // Delivered meanwhile (the next look skips it), or nowhere to go: not looked at again in this call.
      const still = await deps.db.query("select 1 from errand_deliveries where id = $1 and message_id is null", [row.id]);
      if ((still.rowCount ?? 0) > 0) stuck.push(row.id);
      continue;
    }
    stored += done.messages.length;
    await afterDelivered(deps, errandId, done);
  }
}

/** What the sweep delivers (A12): every errand with a row still pending, the oldest row first. How many messages were stored. */
export async function deliverPending(deps: DeliverDeps): Promise<number> {
  const { rows } = await deps.db.query<{ errand_id: string }>(
    `select errand_id from errand_deliveries where message_id is null group by errand_id order by min(created_at), errand_id`,
  );
  let stored = 0;
  for (const r of rows) stored += await deliver(deps, r.errand_id);
  return stored;
}

/**
 * The errand's cards that are delivered already (A's `card`, B's `received`), pushed to their owners again (`realtime.pushNoticeAgain`):
 * the card is one message through its states, whose live part is read anew at every read (X17).
 */
export async function republishCards(deps: Pick<DeliverDeps, "db" | "realtime">, errandId: string): Promise<void> {
  if (!deps.realtime) return;
  const { rows } = await deps.db.query<{ conversation_id: string; seq: string; owner_id: string }>(
    `select m.conversation_id, m.seq::text as seq, d.owner_id
       from errand_deliveries d join messages m on m.id = d.message_id
      where d.errand_id = $1 and d.kind in ('card', 'received', 'vault')`,
    [errandId],
  );
  for (const r of rows) deps.realtime.pushNoticeAgain(r.conversation_id, r.owner_id, Number(r.seq));
}

// ---------- the wire: what a card says, built when it is read, for its owner alone.

/** The four notices of errands (messages/model.ts `SystemEvent`). */
export const ERRAND_EVENTS: ReadonlySet<string> = new Set(["errand", "errand_received", "errand_vault", "errand_line"]);

/** A's card (`errand`): README "Errands", Wire shapes of the four notices. */
export interface ErrandCardWire {
  state: ErrandState;
  reason: EndReason | null;
  target: AgentCard | null;
  opening: string | null;
  holdUntil: string | null;
  notes: Array<{ kind: "owner" | "self"; id: string; version: string; vault: boolean; how: "use" | "typed" | "named" | "said"; text: string | null }>;
  conversationId: string | null;
  first: boolean;
}

/** B's card (`errand_received`). */
export interface ReceivedCardWire {
  askedBy: { owner: string; agent: string };
  conversationId: string | null;
  state: ErrandState;
  cause: EndCause | null;
  endedBy: "you" | "other" | null;
}

/** The vault card (`errand_vault`). `answer`: README "Errands" — `null` (not answered), `"unsaid"`, `"said"`, `"told"`. */
export interface VaultCardWire {
  notes: Array<{ kind: "owner" | "self"; id: string; text: string | null; answer: null | "unsaid" | "said" | "told" }>;
  open: boolean;
}

export type CardWire = ErrandCardWire | ReceivedCardWire | VaultCardWire | { code: string };

/** What `errandWireOf` gives a reader of a message: whose it is, and its card (a notice) or its report fields (a report). */
export interface ErrandWire {
  ownerId: string;
  card?: CardWire;
  report?: { errand: { id: string; conversationId: string } | null };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface ErrandFacts {
  id: string;
  owner_id: string;
  initiator_id: string;
  target_id: string;
  target_owner_id: string;
  conversation_id: string | null;
  state: ErrandState;
  end_reason: EndReason | null;
  end_cause: EndCause | null;
  ended_by: string | null;
  opening_text: string | null;
  hold_until: Date | null;
  revision: number;
  first: boolean;
  a_name: string;
  x_name: string;
}

/** A report message (`body.report`): an Agent's text message the outbox wrote. */
export const isReport = (m: StoredMessage): boolean => m.kind === "text" && m.body.report === true;
/** One of the four errand notices. */
export const isErrandNotice = (m: StoredMessage): boolean => m.kind === "system" && typeof m.body.event === "string" && ERRAND_EVENTS.has(m.body.event);

/**
 * For the errand notices and reports among `msgs`, by message id: whose each is (the owner it went to — the only reader ever sent it) and
 * what it says now. A's card (`errand`) and the vault card go to the errand's owner A, B's card to its target owner B, a line to the owner
 * of the Agent it was delivered for (A or B), a report to its Agent's owner. A notice whose errand is gone, or whose actor is not that
 * errand's, is nobody's (no one is sent it). A fixed number of queries however many messages.
 */
export async function errandWireOf(q: Queryable, msgs: readonly StoredMessage[]): Promise<Map<string, ErrandWire>> {
  const out = new Map<string, ErrandWire>();
  const notices = msgs.filter(isErrandNotice);
  const reports = msgs.filter(isReport);
  if (reports.length > 0) {
    const senders = [...new Set(reports.map((m) => m.senderId))];
    const owned = await q.query<{ id: string; owner_id: string }>("select id, owner_id from principals where id = any($1::uuid[]) and owner_id is not null", [senders]);
    const ownerOf = new Map(owned.rows.map((r) => [r.id, r.owner_id]));
    for (const m of reports) {
      const owner = ownerOf.get(m.senderId);
      if (owner === undefined) continue;
      const e = m.body.errand as { id?: unknown; conversationId?: unknown } | undefined;
      const ref = e && typeof e.id === "string" && UUID.test(e.id) && typeof e.conversationId === "string" && UUID.test(e.conversationId) ? { id: e.id, conversationId: e.conversationId } : null;
      out.set(m.id, { ownerId: owner, report: { errand: ref } });
    }
  }
  if (notices.length === 0) return out;
  const ids = [...new Set(notices.map((m) => String(m.body.errandId)).filter((id) => UUID.test(id)))];
  if (ids.length === 0) return out;
  const facts = await q.query<ErrandFacts & { card: AgentCardRow | null }>(
    `select e.id, e.owner_id, e.initiator_id, e.target_id, e.target_owner_id, e.conversation_id, e.state, e.end_reason, e.end_cause, e.ended_by,
            e.opening_text, e.hold_until, e.revision,
            not exists (select 1 from errands o where o.owner_id = e.owner_id and (o.created_at, o.id) < (e.created_at, e.id)) as first,
            pa.display_name as a_name, px.display_name as x_name,
            (select row_to_json(c) from (select ${AGENT_CARD_COLUMNS} from principals ag join principals o on o.id = ag.owner_id
                                          join agents a on a.principal_id = ag.id where ag.id = e.target_id) c) as card
       from errands e
       join principals pa on pa.id = e.owner_id
       join principals px on px.id = e.initiator_id
      where e.id = any($1::uuid[])`,
    [ids],
  );
  const errands = new Map(facts.rows.map((r) => [r.id, r]));
  const notes = await cardNotesOf(q, ids);
  const vault = await vaultNotesOf(q, notices.filter((m) => m.body.event === "errand_vault"));
  for (const m of notices) {
    const e = errands.get(String(m.body.errandId));
    if (!e) continue;
    const actor = String(m.body.actorId);
    switch (m.body.event) {
      case "errand":
        if (actor !== e.initiator_id) continue;
        out.set(m.id, {
          ownerId: e.owner_id,
          card: {
            state: e.state,
            reason: e.end_reason,
            target: e.card ? agentCardOf(e.card) : null,
            opening: e.opening_text,
            holdUntil: e.state === "holding" && e.hold_until !== null ? e.hold_until.toISOString() : null,
            notes: notes.get(e.id) ?? [],
            conversationId: e.conversation_id,
            first: e.first,
          },
        });
        break;
      case "errand_received":
        if (actor !== e.target_id) continue;
        out.set(m.id, {
          ownerId: e.target_owner_id,
          card: {
            askedBy: { owner: e.a_name, agent: e.x_name },
            conversationId: e.conversation_id,
            state: e.state,
            cause: e.end_reason === "unavailable" ? e.end_cause : null,
            endedBy: e.end_reason === "cancelled" ? (e.ended_by === e.target_owner_id ? "you" : "other") : null,
          },
        });
        break;
      case "errand_vault":
        if (actor !== e.initiator_id) continue;
        out.set(m.id, { ownerId: e.owner_id, card: { notes: vault.get(m.id) ?? [], open: e.state === "drafting" || e.state === "holding" || e.state === "open" } });
        break;
      case "errand_line": {
        const owner = actor === e.initiator_id ? e.owner_id : actor === e.target_id ? e.target_owner_id : null;
        if (owner === null) continue;
        out.set(m.id, { ownerId: owner, card: { code: String(m.body.code) } });
        break;
      }
    }
  }
  return out;
}

/**
 * The notes A's card lists, by errand: the `errand_notes` rows at the errand's revision or below (a row staged above it is not listed)
 * that travel — `use`, `typed`, `named`, `said` — each with its version as listed, whether it is in the vault now, and its text now when it
 * still is that version and travels (a `use` note moved into the vault since does not), else null.
 */
async function cardNotesOf(q: Queryable, ids: readonly string[]): Promise<Map<string, ErrandCardWire["notes"]>> {
  const { rows } = await q.query<{ errand_id: string; kind: "owner" | "self"; id: string; version: string; vault: boolean | null; listed_vault: boolean; how: "use" | "typed" | "named" | "said"; text: string | null }>(
    `select en.errand_id, en.note_kind as kind, en.note_id as id, en.note_version as version, n.vault, en.vault as listed_vault, en.how,
            case when n.version = en.note_version and (not n.vault or en.how in ('typed', 'named', 'said')) then n.text end as text
       from errand_notes en
       join errands e on e.id = en.errand_id
       left join lateral (
         select o.vault, o.text, ${exactTs("o.updated_at")} as version from owner_notes o where en.note_kind = 'owner' and o.id = en.note_id and o.owner_id = e.owner_id
         union all
         select g.vault, g.text, ${exactTs("g.updated_at")} as version from agent_notes g where en.note_kind = 'self' and g.id = en.note_id and g.agent_id = e.initiator_id
       ) n on true
      where en.errand_id = any($1::uuid[]) and en.revision <= e.revision and en.how in ('use', 'typed', 'named', 'said')
      order by en.errand_id, en.revision, en.note_kind, en.note_id`,
    [ids],
  );
  const out = new Map<string, ErrandCardWire["notes"]>();
  for (const r of rows) {
    const list = out.get(r.errand_id) ?? [];
    list.push({ kind: r.kind, id: r.id, version: r.version, vault: r.vault ?? r.listed_vault, how: r.how, text: r.text });
    out.set(r.errand_id, list);
  }
  return out;
}

/**
 * The notes of each vault card (`errand_vault` of revision R), by message id: the errand's vault notes listed `related` at R, and those
 * answered from it since — `said` (written at R or R + 1: at milestone 1 a 说 is staged above the revision, A11) and `unsaid` at R —, each
 * with its text now when it is still the version listed (else null) and its answer:
 *  - `null`: not answered (`related`);
 *  - `"unsaid"`: 不说 (or 这次别说);
 *  - `"told"`: a 说 whose note is in the disclosed set (its row at the errand's revision or below) AND whose content was part of a message
 *    X posted in the errand's thread S in this exchange: a text message of X's in S posted by a run of this errand that read that revision
 *    or a later one (`errand_revision`), holding the note's text as the verbatim guard reads it (`guardHit`);
 *  - `"said"`: any other 说 — recorded, not (yet) told; at milestone 1 always (a 说 recorded with `applied: false` is never told).
 */
async function vaultNotesOf(q: Queryable, cards: readonly StoredMessage[]): Promise<Map<string, VaultCardWire["notes"]>> {
  const out = new Map<string, VaultCardWire["notes"]>();
  if (cards.length === 0) return out;
  const { rows } = await q.query<{ i: string; kind: "owner" | "self"; id: string; how: "related" | "said" | "unsaid"; text: string | null; released: boolean; listed: number; errand_id: string }>(
    `select x.i::text, en.note_kind as kind, en.note_id as id, en.how, case when n.version = en.note_version then n.text end as text,
            (en.revision <= e.revision) as released, en.revision as listed, e.id as errand_id
       from unnest($1::uuid[], $2::int[]) with ordinality as x (errand_id, revision, i)
       join errands e on e.id = x.errand_id
       join errand_notes en on en.errand_id = e.id and en.vault
                           and ((en.how in ('related', 'unsaid') and en.revision = x.revision) or (en.how = 'said' and en.revision in (x.revision, x.revision + 1)))
       left join lateral (
         select o.text, ${exactTs("o.updated_at")} as version from owner_notes o where en.note_kind = 'owner' and o.id = en.note_id and o.owner_id = e.owner_id
         union all
         select g.text, ${exactTs("g.updated_at")} as version from agent_notes g where en.note_kind = 'self' and g.id = en.note_id and g.agent_id = e.initiator_id
       ) n on true
      order by x.i, en.note_kind, en.note_id`,
    [cards.map((m) => String(m.body.errandId)), cards.map((m) => Number(m.body.revision ?? 0))],
  );
  // What X posted in S of each errand with a released 说 (none at milestone 1): the texts the told test reads.
  const told = [...new Set(rows.filter((r) => r.how === "said" && r.released && r.text !== null).map((r) => r.errand_id))];
  const posted = new Map<string, Array<{ text: string; revision: number }>>();
  if (told.length > 0) {
    const sent = await q.query<{ errand_id: string; text: string; revision: number }>(
      `select e.id as errand_id, m.body ->> 'text' as text, r.errand_revision as revision
         from errands e
         join messages m on m.conversation_id = e.conversation_id and m.sender_id = e.initiator_id and m.kind = 'text'
         join agent_runs r on r.id::text = m.client_txn and r.agent_id = m.sender_id and r.conversation_id = m.conversation_id
                          and r.errand_id = e.id and r.errand_revision is not null
        where e.id = any($1::uuid[])`,
      [told],
    );
    for (const s of sent.rows) posted.set(s.errand_id, [...(posted.get(s.errand_id) ?? []), { text: s.text ?? "", revision: s.revision }]);
  }
  const byIndex = new Map(cards.map((m, i) => [String(i + 1), m.id]));
  for (const r of rows) {
    const id = byIndex.get(r.i);
    if (id === undefined) continue;
    let answer: VaultCardWire["notes"][number]["answer"] = r.how === "related" ? null : r.how === "unsaid" ? "unsaid" : "said";
    if (r.how === "said" && r.released && r.text !== null) {
      const text = r.text;
      if ((posted.get(r.errand_id) ?? []).some((p) => p.revision >= r.listed && guardHit(p.text, [{ text, vault: true }]))) answer = "told";
    }
    out.set(id, [...(out.get(id) ?? []), { kind: r.kind, id: r.id, text: r.text, answer }]);
  }
  for (const m of cards) if (!out.has(m.id)) out.set(m.id, []);
  return out;
}
