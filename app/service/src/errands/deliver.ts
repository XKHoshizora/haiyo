import type { FastifyBaseLogger } from "fastify";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { lockConversation } from "../conversations/store.ts";
import { discloseErrandReceived, ERRAND_LINE_OTHER, ERRAND_LINES, renderNotice, type ExternalNoticeMeta } from "../conversations/system.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageBody, type MessageRow, type StoredMessage, type SystemEvent } from "../messages/model.ts";
import { externalCardColumn } from "../messages/principals.ts";
import { AGENT_CARD_COLUMNS, agentCardOf, type AgentCard, type AgentCardRow } from "../principals/store.ts";
import { personReachSql } from "./person-reach.ts";
import { discoverableSql } from "../social/reach.ts";
import { BUILT, toPersonBuilt, type Built } from "./basis.ts";
import { guardHit } from "./guard.ts";
import { lockErrand, oweFinal, personCloseSql, personSql, takeOwed } from "./store.ts";
import { reportAsShown } from "./text.ts";
import type { DeliveryKind, EndCause, EndReason, ErrandCardM2, ErrandState, Fuse, LineCode, ReceivedCardM2, ReportKind, Side, VaultCardWire as FrozenVaultCardWire } from "./types.ts";

/**
 * Errands (托办), lane A, A8a: the outbox and the cards' wire (docs/design/2026-11-28-errands-plan.md, A8a; v2 §3.4–§3.6; T9–T11; X17,
 * X20). Every card, line and report reaches an owner's own conversation through a row of `errand_deliveries`, delivered here after the
 * commit that wrote it (and by the sweep, A12, for what a crash left behind), each in its own transaction. What a card says live (its
 * state, the opening, the notes) is built when it is read (`errandWireOf`), for its owner alone. Nothing here logs a text: counters only.
 */

export interface DeliverDeps {
  db: Db;
  /** With `ERRANDS.enabled` false nothing is delivered and no card is pushed again (fix round 3, ruling 9). Absent: on (tests of the outbox alone). */
  config?: Pick<Config, "errands">;
  /** After commit: the delivered messages to their conversation's sockets (and phones, as any message). */
  conversations?: Pick<ConversationEvents, "publish">;
  /**
   * A card that is already delivered, pushed to its owner again so that its live part (state, opening, notes) is drawn anew (X17):
   * `Hub.pushNoticeAgain`, whose promise says when that push has COMPLETED (true) or not (false: its render failed, the hub stopped; S4
   * K1) — what the milestone-2 card-push mark waits for before it goes (`pushMarked`). One that returns nothing only enqueued: never a
   * completion (S4 fix round 1, #1) — the mark stays for the next `deliver` or the sweep (milestone 1's doubles may still return nothing).
   */
  realtime?: { pushNoticeAgain(conversationId: string, ownerId: string, seq: number): void | Promise<boolean> };
  /** After commit: a notice for this owner, under the shared errand quiet window (push/notify.ts `errandReceived`). */
  push?: { errandReceived(r: { conversationId: string; ownerId: string; seq: number }): void };
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /**
   * Milestone 2 (S2): what is built (basis.ts; absent: the constants). With either lifted the cards are pushed again at the end of every
   * `deliver` — which `AfterCommit` runs after every errand run's end, so after every claim — and read with milestone 2's wire (`m2Wire`).
   */
  built?: Built;
}

/**
 * Milestone 2 (S2): whether the cards carry milestone 2's wire — A's card `ErrandCardM2`, B's card `ReceivedCardM2`, the vault card's note
 * `version`, a line's `conversationId`, S's `consulting` in sync — and are pushed again after every claim. Only once something of milestone
 * 2 is built (basis.ts; lane tests lift it through `built`): as shipped every wire is milestone 1's, key for key, and every statement
 * that reads it the text it was, until I3's flip.
 */
export const m2Wire = (built: Built = BUILT): boolean => built.steps || built.extensions;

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
  // An errand to a person (P2): the person could not be reached.
  "unreachable",
  // An errand to a person (P3, N10): the person pressed 不回答.
  "declined_by_person",
  // An errand to a person (P5, N10): no reply within the card's lifetime.
  "no_reply",
  // An operator ended it (停用账号, migration 118): a closing line like the others, after its side's final or its refusal (B34 review B10).
  "ended_operator",
]);

/**
 * Milestone 2 (S5; S6 fix round 1 #9): what A reads when a limit, the fuse, or a provisional settling closed the thread (never written as
 * shipped) — an ending counted like `ENDING`'s only with `m2Wire` (S5 fix round 1 #2: as shipped a pending one is delivered exactly as
 * milestone 1 delivered any line it did not know).
 */
const M2_ENDING: ReadonlySet<string> = new Set<LineCode>(["points_self", "share_self", "privacy_spent", "fuse_hours", "fuse_turns", "provisional", "unsettled"]);
const SETTLED: ReadonlySet<string> = new Set<LineCode>(["done", "fuse_hours", "fuse_turns", "provisional", "unsettled"]);

/** Whether line code `code` is an ending line counted for A under milestone 2 (`ENDING` or `M2_ENDING`). */
export const isEndingLine = (code: string): boolean => ENDING.has(code) || M2_ENDING.has(code);

/**
 * Milestone 2 (S6 fix round 1 #9; `m2Wire` only): the `errand_ended` reason that delivered line `code` to `ownerId` of errand `errandId`
 * counts, or null — no ending, or B's copy of one (B's own closing line, S4 K3: the ending A's line counts). A's closing lines of milestone 2
 * count (a stop's, the fuse's — `fuse_hours` / `fuse_turns` —, a provisional settling's): since the outbox drops the generic `done` X's final
 * writes beside them (S6 K4), they are the ending. Settled codes count `"done"`. One statement for an ending line.
 * An errand ends once (flip review; R4's "count `errand_ended` once"): `messageId`, the line's stored message, counts only when no ending
 * line of that errand reached that owner's chat before it (a lower seq there) — so a refused final's `points_self` (or its repeated
 * `unavailable_self`) after the closing's own line counts nothing. Exactly one of them counts: the first in that chat. Without
 * `messageId` (the sweep's replay) every ending line counts, as before.
 */
export async function endingCounted(q: Queryable, code: string, errandId: string, ownerId: string, built: Built = BUILT, messageId?: string): Promise<string | null> {
  if (!m2Wire(built) || !isEndingLine(code)) return null;
  const { rows } = await q.query<{ b: boolean; end_reason: EndReason | null; earlier: boolean }>(
    `select e.owner_id <> $2 and e.target_owner_id = $2 as b, e.end_reason,
            exists (select 1 from messages me, errand_deliveries d join messages m on m.id = d.message_id
                     where me.id = $3 and d.errand_id = e.id and d.owner_id = $2 and d.kind = 'line' and d.code = any($4::text[])
                       and m.conversation_id = me.conversation_id and m.seq < me.seq) as earlier
       from errands e where e.id = $1`,
    [errandId, ownerId, messageId ?? null, [...ENDING, ...M2_ENDING]],
  );
  const e = rows[0];
  if (!e || e.b || e.earlier) return null;
  return SETTLED.has(code) ? "done" : (e.end_reason ?? "unknown");
}

/**
 * Milestone 2 (D12, S2 fix round 1, finding 1): the closing lines — an ending's, a settling's, a stop's, to A or to B — delivered only after
 * that side's final report row or its recorded refusal.
 */
export const CLOSING: ReadonlySet<string> = new Set<LineCode>([
  ...(ENDING as ReadonlySet<LineCode>),
  "too_long",
  "provisional",
  "provisional_b",
  "unsettled",
  "unsettled_b",
  "fuse_turns",
  "fuse_hours",
  "done_b",
  "ended_b",
  "points_self",
  "share_self",
  "privacy_spent",
  "peer_stopped",
  "stopped_b",
]);

/**
 * SQL, a condition of `deliver`'s statement on delivery `d` (with `m2Wire` only; `$3` the `CLOSING` codes): not a closing line whose side's
 * final is still to come. A line's side is its Agent's (X: the initiator's, Y: the target's). I3 step 3 (design I3-3): what holds it is that
 * side's FINAL OBLIGATION ROW (`errand_obligations`, which a run's queueing does not take and a told refusal does not remove) — held while
 * the row stands neither written (no final report of that side) nor refused (`refused_at`). A final never owed (a thread that never opened,
 * a same-owner thread's one final) holds nothing. A final whose runs died is R's to refuse and tell (engine.ts `reportEnded`: owed again
 * once, then refused with its line) — the one retry count; the refusal releases the line. Released by the `deliver` after the report's
 * commit (or the refusal's), and by the sweep.
 */
const CLOSING_HELD = `
          and not (d.kind = 'line' and d.code = any($3::text[]) and exists (
                select 1 from errands e, lateral (select case when d.agent_id = e.initiator_id then 'initiator' else 'target' end as side) w
                 where e.id = d.errand_id
                   and not exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = w.side and p.kind = 'final')
                   and exists (select 1 from errand_obligations o where o.errand_id = e.id and o.side = w.side and o.kind = 'final' and o.refused_at is null)))`;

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
  /** The delivery key of the obligation this row was written for (084, R2S: a refusal's line, or a report by obligation). */
  owed_key: string | null;
}
// (`n` is a `bigint` since 084 — an `asks_you` line's is the S message seq — which the driver gives as text: read as a JavaScript number,
// exact below 2^53, as the `smallint` was, so that a notice's body still carries it as a number.)
const DELIVERY_COLUMNS = "d.id, d.errand_id, d.owner_id, d.agent_id, d.kind, d.code, d.n::float8 as n, d.report_id, d.owed_key";

/** What one delivery transaction stored: the messages (in order) and, for counters and pushes after commit, what each was. */
interface Delivered {
  conversationId: string;
  ownerId: string;
  messages: Array<{ message: StoredMessage; kind: DeliveryKind; code: string; deliveryId: string; reportKind?: ReportKind; derived?: true }>;
}

/** Whether errands are switched on for the outbox (absent config: on). */
const switchedOn = (deps: Pick<DeliverDeps, "config">): boolean => deps.config?.errands.enabled !== false;

/**
 * The message of one delivery row, in transaction `t` (the conversation's row and its Agent's are held): a `report` as the Agent's
 * message, body `{text, errand: {id, conversationId}, report: true}` — the text as its guard was shown it (`reportAsShown`: links and calls
 * stripped), no
 * mentions stored; the rest as system notices, whose stored body is only `event`, `actorId`, `errandId`, `text` and, for the vault card
 * `revision`, for a line `code` and `n`.
 */
async function messageOf(t: Tx, conversationId: string, d: DeliveryRow): Promise<{ message: StoredMessage; reportKind?: ReportKind }> {
  // (R2S: a report written for an obligation is stored under that obligation's delivery key — what migration 084 discharges it by.)
  const txn = d.kind === "report" && d.owed_key !== null ? d.owed_key : deliveryTxn({ errandId: d.errand_id, kind: d.kind, code: d.code, n: d.n });
  if (d.kind === "report") {
    const { rows } = await t.query<{ text: string; kind: ReportKind; conversation_id: string | null }>(
      "select r.text, r.kind, e.conversation_id from errand_reports r join errands e on e.id = r.errand_id where r.id = $1",
      [d.report_id],
    );
    const r = rows[0];
    if (!r) throw new Error("errands: a report delivery without its report");
    const body: MessageBody = {
      text: reportAsShown(r.text),
      ...(r.conversation_id === null ? {} : { errand: { id: d.errand_id, conversationId: r.conversation_id } }),
      report: true,
    };
    return { message: await insertMessage(t, conversationId, d.agent_id, "text", body, txn, null), reportKind: r.kind };
  }
  const event: SystemEvent =
    d.kind === "card"
      ? { event: "errand", actorId: d.agent_id, errandId: d.errand_id }
      : d.kind === "received"
        ? { event: "errand_received", actorId: d.agent_id, errandId: d.errand_id }
        : d.kind === "vault"
          ? { event: "errand_vault", actorId: d.agent_id, errandId: d.errand_id, revision: d.n }
          : { event: "errand_line", actorId: d.agent_id, errandId: d.errand_id, code: await shownLine(t, d), n: d.n };
  // With the names it was asked with: the sentence and, for B's card, the company lines and `system.external` (EI-6) — as appendSystem
  // stores them; with none stored, system.ts renders it (its card lined by the same formatter's twin, with the names now).
  const saved = await noticeDetailWithAskNames(t, event);
  const { text, external } = saved ?? { text: await renderNotice(t, conversationId, event) };
  return { message: await insertMessage(t, conversationId, d.agent_id, "system", { ...event, ...(external === undefined ? {} : { external }), text }, txn, null) };
}

// ---------- what the asking owner reads of an ending of access (fix round 5, item 1)

/**
 * The code a line is delivered with — what its owner reads (the stored body's `code` and `text`, so every wire that carries the message:
 * the conversation's page, sync, the hub's publication, the line's `card`). An errand ended `declined` because the OTHER side ended access
 * (`end_side` `target`: a stop, block, unfriend, removal or narrowing by the other owner, an operator's disable of the other side's Agent;
 * social/agent-contacts.ts `endErrandsOf`, errands/opening.ts) is delivered as `unavailable_other`, exactly the line of an `unavailable`
 * of the other side (design R2: the asking owner learns only `unavailable`). The stored reason, its delivery row and its counter stay
 * `declined`. Integration part 2, seam 5: one ended `declined` because the operator disabled the asking Agent X itself (`end_side`
 * `initiator`, errands/opening.ts) is delivered as `unavailable_self` (「〈X〉现在没法继续」): nothing of the other side refused. Every other
 * line as stored. One statement, for a `declined` line only.
 */
async function shownLine(t: Tx, d: Pick<DeliveryRow, "errand_id" | "code">): Promise<LineCode> {
  if (d.code !== "declined") return d.code as LineCode;
  const { rows } = await t.query<{ side: string | null }>("select case when end_reason = 'declined' then end_side end as side from errands where id = $1", [d.errand_id]);
  const side = rows[0]?.side ?? null;
  return side === "target" ? "unavailable_other" : side === "initiator" ? "unavailable_self" : "declined";
}

/**
 * A's card's `reason` (fix round 5, item 1; seam 5): a `declined` with an end side — the other side's ending of access, or X disabled — reads
 * `unavailable`, as `shownLine` does. A person's 不回答 (cause `declined`, P3 fix round 1, F) reads `declined`, as its line
 * `declined_by_person` says.
 */
const shownReason = (e: Pick<ErrandFacts, "end_reason" | "end_side" | "end_cause">): EndReason | null =>
  e.end_reason === "declined" && e.end_side !== null && e.end_cause !== "declined" ? "unavailable" : e.end_reason;

// ---------- the names an errand was asked with (fix round 4, A7)

/**
 * The four display names an errand was asked with — A (its owner), B (Y's owner), X, Y — as they were in the ask's transaction: the
 * columns `errands.owner_name`, `target_owner_name`, `initiator_name`, `target_name` (084; until then an `errand-names:` record in
 * `errand_marks`). Every notice delivered later (a line after a rename, B's card at the post) and B's card's `askedBy` use them, never the
 * names at delivery or read time: nobody follows the other side's renames through an errand. An errand with none (all four null: written
 * straight into the database) reads the names now, as an errand with no record did before.
 */
/** Stores errand `errandId`'s four names as they are now, in the caller's transaction (the ask's, with the errand's insert), once. One statement. */
export async function storeAskNames(t: Queryable, errandId: string): Promise<void> {
  await t.query(
    `update errands e set owner_name = pa.display_name, target_owner_name = pb.display_name, initiator_name = px.display_name, target_name = py.display_name
       from principals pa, principals pb, principals px, principals py
      where e.id = $1 and e.owner_name is null
        and pa.id = e.owner_id and pb.id = e.target_owner_id and px.id = e.initiator_id and py.id = e.target_id`,
    [errandId],
  );
}

/**
 * The text of an errand notice with the names its errand was asked with (`storeAskNames`) — conversations/system.ts's sentences
 * (`ERRAND_LINES`, the one table), an Agent deleted since named `某人` as system.ts does; null when the errand has no names stored (system.ts
 * renders it then, with the names now). B's card (`errand_received`) is lined as `noticeDetailWithAskNames` lines it, so this sentence is
 * the card's whole text, switch on or off.
 */
export async function noticeWithAskNames(t: Queryable, e: ErrandNoticeEvent): Promise<string | null> {
  return (await noticeDetailWithAskNames(t, e))?.text ?? null;
}

type ErrandNoticeEvent = Extract<SystemEvent, { event: "errand" | "errand_received" | "errand_vault" | "errand_line" }>;

/**
 * `noticeWithAskNames` and what B's card says of an external initiator or recipient (EI-6, design §3.5 ruling I): its sentence through
 * conversations/system.ts's ONE formatter `discloseErrandReceived`, with the names saved at the ask (a deleted Agent: no line), which also
 * gives the card's `system.external`. With S8's switch off the formatter adds no statement and the text is the sentence alone.
 */
async function noticeDetailWithAskNames(t: Queryable, e: ErrandNoticeEvent): Promise<{ text: string; external?: ExternalNoticeMeta | ExternalNoticeMeta[] } | null> {
  const asked = await askedSentence(t, e);
  if (asked === null) return null;
  if (e.event !== "errand_received") return { text: asked.sentence };
  return discloseErrandReceived(t, e.errandId, asked.sentence, { x: asked.x, y: asked.y });
}

/** The sentence with the saved names, and X's and Y's as the card names them (null once deleted). Null when the errand has none stored. */
async function askedSentence(t: Queryable, e: ErrandNoticeEvent): Promise<{ sentence: string; x: string | null; y: string | null } | null> {
  const { rows } = await t.query<{ a: string | null; b: string | null; x: string | null; y: string | null; x_gone: boolean; y_gone: boolean }>(
    `select e.owner_name as a, e.target_owner_name as b, e.initiator_name as x, e.target_name as y,
            exists (select 1 from agents d where d.principal_id = e.initiator_id and d.deleted_at is not null) as x_gone,
            exists (select 1 from agents d where d.principal_id = e.target_id and d.deleted_at is not null) as y_gone
       from errands e
      where e.id = $1`,
    [e.errandId],
  );
  const names = rows[0];
  if (!names || names.a === null) return null;
  const template =
    e.event === "errand"
      ? "托办：{X} 去找 {Y}"
      : e.event === "errand_received"
        ? "{A} 的 {X} 替 {A} 来找 {Y} 谈一件事"
        : e.event === "errand_vault"
          ? "保险箱里有几条这次可能用得上"
          : Object.hasOwn(ERRAND_LINES, e.code)
            ? ERRAND_LINES[e.code]!
            : ERRAND_LINE_OTHER;
  const shown: Record<string, string> = { A: names.a, B: names.b!, X: names.x_gone ? "某人" : names.x!, Y: names.y_gone ? "某人" : names.y! };
  return {
    sentence: template.replace(/\{([ABXY])\}/g, (_, k: string) => shown[k]!),
    x: names.x_gone ? null : names.x,
    y: names.y_gone ? null : names.y,
  };
}

/**
 * One delivery, in its own transaction: that owner's own conversation of the row's Agent → that Agent → (R2S D4: the errand's row, when a
 * row discharges a report obligation) → the row `for update` (and, for a
 * `line`, first that errand's and owner's pending `report` rows, delivered before it in the same transaction: a line never overtakes a
 * report) → the messages → `message_id`. Null when there is nothing to do (delivered meanwhile by another connection) or nowhere to put
 * it (the Agent or its own conversation is gone: left to the sweep, which finds it in the same state).
 */
async function deliverOne(db: Db, row: DeliveryRow, late: LateCap = {}): Promise<Delivered | null> {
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
    // A line first takes the pending reports of the SAME Agent to the same owner (fix round 3, ruling 7): of a same-owner errand the other
    // Agent's report goes to that Agent's own conversation, by that Agent, never drained into this one.
    const before =
      row.kind === "line"
        ? (
            await t.query<{ id: string; owed_key: string | null }>(
              `select d.id, d.owed_key from errand_deliveries d
                where d.errand_id = $1 and d.owner_id = $2 and d.agent_id = $3 and d.kind = 'report' and d.message_id is null
                order by d.created_at, d.n, d.id`,
              [row.errand_id, row.owner_id, row.agent_id],
            )
          ).rows
        : [];
    const ids = before.map((r) => r.id);
    ids.push(row.id);
    // R2S (D4): a delivery that discharges a report obligation (a row written for one: `owed_key`, fixed as the row is written) takes the
    // errand's row BEFORE the outbox rows, as every post does (port-impl.ts `postReport`: the errand, then its outbox rows) — never an
    // outbox row and then the errand. Milestone 1 writes no such row: no statement more.
    if (row.owed_key !== null || before.some((r) => r.owed_key !== null)) await lockErrand(t, row.errand_id);
    const locked = await t.query<DeliveryRow>(
      `select ${DELIVERY_COLUMNS} from errand_deliveries d where d.id = any($1::uuid[]) and d.message_id is null order by d.id for update`,
      [ids],
    );
    const byId = new Map(locked.rows.map((r) => [r.id, r]));
    const out: Delivered = { conversationId, ownerId: row.owner_id, messages: [] };
    for (const id of ids) {
      const d = byId.get(id);
      if (!d) continue;
      out.messages.push(await storeDelivery(t, conversationId, d, late));
    }
    return out.messages.length === 0 ? null : out;
  });
}

/** `errand_marks` key of a delivery whose message is stored and not yet published (sockets, phone): A12's sweep publishes what a crash left. */
export const unpublishedKey = (deliveryId: string): string => `errand-unpublished:${deliveryId}`;

/**
 * One delivery row's message stored, its `message_id` set, and its "not yet published" mark written — all in the caller's transaction (the
 * own conversation's row and its Agent's are held). The mark is deleted once the message was published after commit (`afterDelivered`);
 * one that stands is a delivery a crash left unpublished (fix round 3, finding 5: durable for A12).
 */
async function storeDelivery(t: Tx, conversationId: string, d: DeliveryRow, late: LateCap = {}): Promise<Delivered["messages"][number] & { deliveryId: string }> {
  const { message, reportKind } = await messageOf(t, conversationId, d);
  await t.query("update errand_deliveries set message_id = $2 where id = $1", [d.id, message.id]);
  await t.query("insert into errand_marks (key) values ($1) on conflict (key) do nothing", [unpublishedKey(d.id)]);
  // (R2S: a delivery written for a report obligation — its report, or its refusal's line — discharges it here, in the transaction that
  // stored its message: `dischargeReported`, `dischargeTold`. Milestone 1 writes none: no statement more.)
  const derived =
    d.owed_key === null
      ? false
      : d.kind === "report" && d.report_id !== null
        ? await dischargeReported(t, d as DeliveryRow & { report_id: string; owed_key: string }, message.id, late)
        : d.kind === "line"
          ? await dischargeTold(t, d as DeliveryRow & { owed_key: string }, late)
          : false;
  return { message, kind: d.kind, code: d.code, deliveryId: d.id, ...(reportKind ? { reportKind } : {}), ...(derived ? { derived } : {}) };
}

/**
 * What re-deriving a late report at its discharge needs (engine.ts `LateCtx`): the cap, from the configuration the outbox runs with — and
 * the lifetime its queue holds counted work to (store.ts `fuseBlockedSql`; flip review: absent, 72 is read whatever is configured).
 */
interface LateCap {
  lateReports?: number;
  turnsPerSide?: number;
  lifetimeHours?: number;
}

/**
 * R2 fix round 2, F1 (D12: "a report obligation is discharged only by its report or a recorded refusal that tells its owner" — and a report
 * tells its owner only once its message is in the owner's chat): in the transaction that has just STORED report delivery `d`'s message, the
 * report obligation it was written for (`d.owed_key`, its delivery key; the obligation names the report, `report_id` — both written by its
 * post, port-impl.ts `postReport`) is discharged — never deleted (R2S): its `report_message_id` set to that message, which migration 084
 * accepts only when the message carries the obligation's key as its `client_txn` and lies in the owner's own chat — and, for a late
 * one, what B said past its endpoint is owed again here (engine.ts `deriveLate`; S2). Nothing earlier discharges it: a worker that dies
 * between the outbox row and its message leaves it owed, and the sweep delivers that same outbox row (`deliverPending`), so no second
 * message is ever written. Only a delivery written for an obligation gets here (milestone 1's reports, an interim: none, no statement).
 * Locks: the errand's row (already held: `deliverOne` took it after the own conversation and its Agent, before the outbox rows — D4), then
 * the obligation.
 */
async function dischargeReported(t: Tx, d: DeliveryRow & { report_id: string; owed_key: string }, messageId: string, late: LateCap): Promise<boolean> {
  const e = await lockErrand(t, d.errand_id);
  if (!e) return false;
  const gone = await t.query<{ kind: string; upto: string }>(
    `update errand_owed o set report_message_id = $3 from errand_reports p
      where o.delivery_key = $1 and o.report_id = $2 and p.id = o.report_id
      returning o.kind, p.upto_seq::text as upto`,
    [d.owed_key, d.report_id, messageId],
  );
  // S2: a report obligation discharged — what B said past its endpoint is owed again now (queued once this delivery has committed:
  // `queueDerived`). (A final's too: its run's end no longer reads past it — `oweUnread` finds the obligation still standing then, named — so
  // what B said past the final's endpoint while the thread listened is derived here, as it is for a late one.) An obligation named by a
  // report exists only once reports go by obligation: the derivation is that build's.
  const row = gone.rows[0];
  if (row === undefined) return false;
  const { deriveLate } = await import("./engine.ts");
  return deriveLate(t, e, Number(row.upto), { config: { errands: { lateReports: late.lateReports ?? 0 } }, clamp: liftedClamp(late) });
}

/**
 * R2S (D2: a refusal tells its owner only once its line is in the owner's chat): in the transaction that has just STORED `line` delivery
 * `d`'s message, the report obligation it was written for (`d.owed_key`, its delivery key) — refused naming this line (`line_id`) — is
 * discharged: its `refusal_line_id` set to the line, which migration 084 accepts only when that line carries the obligation's key and its
 * message is stored in the owner's own chat under the line's own `client_txn`. For a late one, what B said past its endpoint is owed again
 * here (engine.ts `deriveLate`; S2, C2) — against the listening cutoff those words were written under, which is kept while the late one
 * stands (engine.ts `DERIVES_LATER`). Nothing earlier discharges a refusal: a line still in the outbox leaves its obligation owed, refused
 * (no run takes it), and the sweep's outbox stores that same line once. A line written for none (every milestone-1 line): not reached.
 * Locks: the errand's row (already held, taken before the outbox rows — D4), then the obligation.
 */
async function dischargeTold(t: Tx, d: DeliveryRow & { owed_key: string }, late: LateCap): Promise<boolean> {
  const e = await lockErrand(t, d.errand_id);
  if (!e) return false;
  const told = await t.query<{ kind: string; upto: string }>(
    "update errand_owed o set refusal_line_id = $2 where o.delivery_key = $1 and o.line_id = $2 returning o.kind, o.upto_seq::text as upto",
    [d.owed_key, d.id],
  );
  const row = told.rows[0];
  if (row === undefined || row.kind !== "late") return false;
  const { deriveLate } = await import("./engine.ts");
  return deriveLate(t, e, Number(row.upto), { config: { errands: { lateReports: late.lateReports ?? 0 } }, clamp: liftedClamp(late) });
}

/** The clamp of a report obligation's discharge: reports go by obligation (an obligation named by its report exists only then). */
const liftedClamp = (late: LateCap) => ({ built: { ...BUILT, steps: true }, turnsPerSide: late.turnsPerSide ?? 1, ...(late.lifetimeHours === undefined ? {} : { lifetimeHours: late.lifetimeHours }) });

/**
 * R2 fix round 2, F1: after a delivery whose discharge owed a late report (`dischargeReported`) has committed — its own transaction, in
 * the order every queue of an errand's run takes: S's row (L3), then `takeOwed` (the errand, `skip locked`) — what X owes in S queued when
 * X has no run there (the worker's poll claims it; otherwise the next run's end or the sweep does, as for anything owed).
 */
async function queueDerived(db: Db, errandId: string, late: LateCap): Promise<void> {
  await db.tx(async (t) => {
    const { rows } = await t.query<{ conversation_id: string | null; initiator_id: string }>("select conversation_id, initiator_id from errands where id = $1", [errandId]);
    const e = rows[0];
    if (!e || e.conversation_id === null || !(await lockConversation(t, e.conversation_id))) return;
    await takeOwed(t, { agentId: e.initiator_id, conversationId: e.conversation_id }, liftedClamp(late));
  });
}

/**
 * A's card delivered in the caller's transaction when its row is still pending (fix round 3, ruling 2: the hold and A's card commit
 * together, so no hold is ever committed with A's card nowhere to be seen). The caller holds A's own conversation's row and X's (the
 * outbox's own lock order: the conversation, its Agent, the row). The message stored, or null when the card was delivered already (or
 * there is none). Published by the caller after commit (`publishDelivered`).
 */
export async function deliverCardIn(t: Tx, errandId: string): Promise<{ message: StoredMessage; deliveryId: string; conversationId: string; ownerId: string } | null> {
  const { rows } = await t.query<DeliveryRow & { own: string }>(
    `select ${DELIVERY_COLUMNS}, e.own_conversation_id as own
       from errand_deliveries d join errands e on e.id = d.errand_id
      where d.errand_id = $1 and d.kind = 'card' and d.owner_id = e.owner_id and d.agent_id = e.initiator_id and d.message_id is null
      for update of d`,
    [errandId],
  );
  const d = rows[0];
  if (!d) return null;
  const stored = await storeDelivery(t, d.own, d);
  return { message: stored.message, deliveryId: stored.deliveryId, conversationId: d.own, ownerId: d.owner_id };
}

/** A delivered message published after its commit (to its conversation's sockets), and its "not yet published" mark let go. */
export async function publishDelivered(deps: Pick<DeliverDeps, "db" | "conversations" | "log">, messages: readonly StoredMessage[], deliveryIds: readonly string[]): Promise<void> {
  deps.conversations?.publish({ messages: [...messages], conversations: [] }, deps.log);
  if (deliveryIds.length > 0) await deps.db.query("delete from errand_marks where key = any($1::text[])", [deliveryIds.map(unpublishedKey)]);
}

/**
 * Only the outbox knows which side this line is addressed to. Use the delivered code (a decline
 * may have been worded as an unavailable Agent), in the ordinary delivery and in crash recovery.
 * No general "system" rule: completion, progress, a person's own cancellation and the other side's
 * normal ending are quiet. A new line code must be considered here before it can ring a phone.
 */
const NEEDS_OWNER: ReadonlySet<string> = new Set<LineCode>([
  "asks_you", "private", "expired", "declined", "needs_approval", "unavailable_other", "unavailable_self", "too_long",
  "fuse_turns", "fuse_hours", "points_self", "share_self", "privacy_spent", "peer_stopped", "stopped_b",
  "no_summary", "no_summary_b", "late_spent", "unreachable", "declined_by_person", "no_reply", "supplement_unsent", "ended_operator",
]);

export function ringsForOwner(message: StoredMessage): boolean {
  const { event, code } = message.body;
  return message.kind === "system" && (event === "errand_received" || event === "errand_vault" ||
    (event === "errand_line" && typeof code === "string" && NEEDS_OWNER.has(code)));
}

/**
 * After a delivery committed: the messages to their sockets, the notices that call for their owner to that owner's phones, an ending counted, and the cards drawn again. Whether
 * it pushed the cards again.
 */
async function afterDelivered(deps: DeliverDeps, errandId: string, done: Delivered): Promise<boolean> {
  let republished = false;
  deps.conversations?.publish({ messages: done.messages.map((m) => m.message), conversations: [] }, deps.log);
  for (const { message, kind, code, reportKind } of done.messages) {
    // A report delivered (A10): its kind and side (`code`), never an id or a word of it.
    if (kind === "report") deps.log.info({ metric: "errand_report", kind: reportKind ?? "unknown", side: code }, "an errand's report was delivered");
    if (ringsForOwner(message)) deps.push?.errandReceived({ conversationId: done.conversationId, ownerId: done.ownerId, seq: message.seq });
    if (kind === "line" && (ENDING.has(code) || (M2_ENDING.has(code) && m2Wire(deps.built)))) {
      // Milestone 2 (S4 K3; S6 fix round 1 #9): counted by `endingCounted` — B's own closing line never; A's closing lines of milestone 2.
      const reason = m2Wire(deps.built)
        ? await endingCounted(deps.db, code, errandId, done.ownerId, deps.built, message.id)
        : code === "done"
          ? "done"
          : ((await deps.db.query<{ end_reason: EndReason | null }>("select end_reason from errands where id = $1", [errandId])).rows[0]?.end_reason ?? "unknown");
      if (reason !== null) deps.log.info({ metric: "errand_ended", reason }, "an errand ended");
      // Its state changed: both cards are drawn again (X17).
      await republishCards(deps, errandId);
      republished = true;
    }
  }
  // Published (and B's phones asked): the marks go. A crash before this line leaves them for A12's sweep.
  await deps.db.query("delete from errand_marks where key = any($1::text[])", [done.messages.map((m) => unpublishedKey(m.deliveryId))]);
  return republished;
}

/**
 * `deliver(errandId)`: every `errand_deliveries` row of the errand with no `message_id`, oldest first (`created_at`, a `line` after the
 * rest of its moment, `n`), each in its own transaction (`deliverOne`), each told after its commit (`afterDelivered`). Two connections
 * delivering at once deliver each row once (the conversation's row, then the row `for update`, then `message_id` read again). How many
 * messages were stored.
 *
 * Milestone 2 (S2, `m2Wire`): then the errand's delivered cards are pushed again, unless an ending's line did so already — `AfterCommit`
 * runs this after every commit of an errand run's end, so after every claim, and the cards' turns, `nextSide`, `consulting` and `summary`
 * are read anew. As shipped nothing more is pushed. And a closing line waits for its side's final or its refusal (`CLOSING_HELD`, D12): as
 * shipped the statement is milestone 1's text and every line goes at once.
 */
export async function deliver(deps: DeliverDeps, errandId: string): Promise<number> {
  // Errands off: nothing leaves the outbox (fix round 3, ruling 9); the rows wait, as they are.
  if (!switchedOn(deps)) return 0;
  const m2 = m2Wire(deps.built);
  // S6 K4 (S5 re-review #7): X's final writes A's generic `done` line (store.ts `addReport`, frozen) whatever closed the thread; when A
  // already has the closing's own line (an ending's, a stop's, the fuse's, a provisional settling's) that `done` is a second ending — never
  // delivered nor counted: the row goes, one statement, before anything is read. As shipped nothing is added.
  // I3's flip: never a `done` line an obligation's told refusal names (`line_id`: a done final refused is told `done`, engine.ts
  // `refusedLine`) — that line is the refusal's evidence, its delivery the obligation's discharge; deleting it is refused by the table
  // (`errand_owed_line`) and would stop this errand's outbox for good. Nor is a settled (`done`) thread's `points_self` its closing: there
  // it is X's final refused for A's points (engine.ts `reportEnded`, beside `no_summary`) — a points stop ends the errand `ended` — so the
  // settling's own `done` line (store.ts `settleErrand`, held until that refusal) stays A's one closing line.
  if (m2) {
    await deps.db.query(
      `delete from errand_deliveries d using errands e
        where d.errand_id = $1 and e.id = d.errand_id and d.kind = 'line' and d.code = 'done' and d.message_id is null and d.owner_id = e.owner_id
          and not exists (select 1 from errand_obligations o where o.line_id = d.id)
          and exists (select 1 from errand_deliveries c where c.errand_id = d.errand_id and c.owner_id = d.owner_id and c.kind = 'line'
                        and c.code = any($2::text[]) and c.code <> 'done' and not (c.code = 'points_self' and e.state = 'done'))`,
      [errandId, [...CLOSING]],
    );
  }
  let stored = 0;
  let republished = false;
  const stuck: string[] = [];
  for (;;) {
    // (I3 step 4 review: lines written in one moment go by meaning, never by their random ids — what ended it before what follows from it:
    // a refused final's `no_summary` / `no_summary_b` after the line that says why, design v3 "Closing lines". Milestone 1 writes neither:
    // its statement is as it was.)
    const { rows } = await deps.db.query<DeliveryRow>(
      `select ${DELIVERY_COLUMNS} from errand_deliveries d
        where d.errand_id = $1 and d.message_id is null and not (d.id = any($2::uuid[]))${m2 ? CLOSING_HELD : ""}
        order by d.created_at, d.kind = 'line', ${m2 ? "d.code in ('no_summary', 'no_summary_b'), " : ""}d.n, d.id
        limit 1`,
      m2 ? [errandId, stuck, [...CLOSING]] : [errandId, stuck],
    );
    const row = rows[0];
    if (!row) {
      if (m2) await pushMarked(deps, errandId, republished);
      return stored;
    }
    const late: LateCap = {
      lateReports: deps.config?.errands.lateReports ?? 0,
      turnsPerSide: deps.config?.errands.turnsPerSide ?? 1,
      ...(deps.config === undefined ? {} : { lifetimeHours: deps.config.errands.lifetimeHours }),
    };
    const done = await deliverOne(deps.db, row, late);
    if (done === null) {
      // Delivered meanwhile (the next look skips it), or nowhere to go: not looked at again in this call.
      const still = await deps.db.query("select 1 from errand_deliveries where id = $1 and message_id is null", [row.id]);
      if ((still.rowCount ?? 0) > 0) stuck.push(row.id);
      continue;
    }
    stored += done.messages.length;
    if (await afterDelivered(deps, errandId, done)) republished = true;
    if (done.messages.some((m) => m.derived)) await queueDerived(deps.db, errandId, late);
  }
}

/**
 * What the sweep delivers (A12): every errand with a row still pending, the oldest row first. How many messages were stored. Milestone 2
 * (`m2Wire`; fix round 1, finding 2): then every errand a committed claim marked (`markCardPush`) whose push a crash lost, its cards
 * pushed (`deliver` lets the mark go).
 */
export async function deliverPending(deps: DeliverDeps): Promise<number> {
  if (!switchedOn(deps)) return 0;
  const { rows } = await deps.db.query<{ errand_id: string }>(
    `select errand_id from errand_deliveries where message_id is null group by errand_id order by min(created_at), errand_id`,
  );
  let stored = 0;
  for (const r of rows) stored += await deliver(deps, r.errand_id);
  if (m2Wire(deps.built)) {
    const marked = await deps.db.query<{ errand_id: string }>(
      `select substr(key, ${CARD_PUSH.length + 1}) as errand_id from errand_marks where key like '${CARD_PUSH}%' order by key`,
    );
    for (const r of marked.rows) if (UUID.test(r.errand_id)) stored += await deliver(deps, r.errand_id);
  }
  return stored;
}

const CARD_PUSH = "errand-cards-stale:";
/** The transaction-local setting naming the errands whose card version this transaction raised already (`markCardPush`, `versionRaised`). */
const RAISED = "haiyo.errand_versions_raised";

/**
 * S4 fix round 1, #7: errand `errandId`'s card version was raised in the caller's transaction by a writer outside this file (store.ts
 * `postExtension`), so a `markCardPush` later in the same transaction marks the push without raising it again. One statement.
 */
export async function versionRaised(t: Tx, errandId: string): Promise<void> {
  await t.query(`select set_config('${RAISED}', coalesce(current_setting('${RAISED}', true), '') || ' ' || $1::text, true)`, [errandId]);
}
/** The `errand_marks` key prefix of every `vaultOfferKey`. */
export const VAULT_OFFER = "errand-vault-offer:";
/**
 * Milestone 2 (S5 K1, S4 re-review #5): `errand_marks` key recording that vault note (`kind`, `id`) of errand `errandId` was answered 说 from
 * the vault card of `revision` — the revision it was OFFERED at, kept apart from the revision its `said` row is released at (the errand's
 * R + 1, which may be above that card's + 1 once the thread moved on). At most one a note (opening.ts `answerVault` replaces it); the vault
 * card lists a `said` on the card the mark names (`vaultNotesOf`). The revision is the key's fifth `:`-part.
 */
export const vaultOfferKey = (errandId: string, kind: "owner" | "self", id: string, revision: number): string => `${vaultOfferPrefix(errandId, kind, id)}${revision}`;
/** The prefix of every `vaultOfferKey` of one note. */
export const vaultOfferPrefix = (errandId: string, kind: "owner" | "self", id: string): string => `${VAULT_OFFER}${errandId}:${kind}:${id.toLowerCase()}:`;
/** `errand_marks` key of an errand whose cards a committed change asks to be pushed again (`markCardPush`). */
export const cardPushKey = (errandId: string): string => `${CARD_PUSH}${errandId}`;

/**
 * Milestone 2 (S2; fix round 2, #2): errand `errandId`'s cards are to be pushed again — written in the transaction of a change they show
 * that writes no delivery (a claim: its turns, `nextSide`, `consulting`; a summary's state), so the push survives a crash between that
 * commit and the `deliver` after it: the sweep's `deliverPending` finds the mark. The mark carries a GENERATION (`errand_marks.at`), raised
 * by every call — strictly, even when the clock does not move — so that a push lets go only the generation it read before it pushed
 * (`pushMarked`): a change committed after that read leaves a newer generation, which survives and is pushed by the next `deliver` or the
 * sweep. And (S4 K2, S2 #3) it raises the card version, exactly once (store.ts `bumpVersion`, strictly): a refresh is never scheduled at
 * the version a copy read before the change already carries, so a delayed copy of equal version can never put older turns back (web
 * `staleErrandCopy`: stale iff `incoming < held`). The caller holds the errand's row. Two statements — none, writing nothing, until
 * `m2Wire(built)`.
 */
export async function markCardPush(t: Tx, errandId: string, built: Built = BUILT): Promise<void> {
  if (!m2Wire(built)) return;
  // The raise (store.ts `bumpVersion`'s) at most once a transaction (S4 fix round 1, #7): the errands raised are kept in a transaction-local
  // setting, so a second mark in the same commit — a line, the closing — raises nothing more; the readers see one commit either way.
  await t.query(
    `with raised as (select coalesce(current_setting('${RAISED}', true), '') as ids),
          up as (update errands set version = greatest((extract(epoch from clock_timestamp()) * 1000000)::bigint, version + 1)
                  where id = $1 and position($1::text in (select ids from raised)) = 0)
     select set_config('${RAISED}', (select ids from raised) || ' ' || $1::text, true)`,
    [errandId],
  );
  await t.query(
    `insert into errand_marks as k (key, at) values ($1, clock_timestamp())
     on conflict (key) do update set at = greatest(clock_timestamp(), k.at + interval '1 microsecond')`,
    [cardPushKey(errandId)],
  );
}

/**
 * Milestone 2 (S2; fix round 2, #3): THE way a change of what errand `errandId`'s cards show becomes visible, in the transaction that makes
 * the change: the card version raised (store.ts `bumpVersion`, strictly), so that a copy read before the change — a delayed response, a
 * page — carries an older version and a client never lets it replace the newer one (web `staleErrandCopy`: `incoming < held`); and the push
 * marked (`markCardPush`, a new generation), so that the newer copy reaches both owners even across a crash. Every S2 writer calls it when
 * it writes (`addTargetLine`, `addAsksYou`, `closeOpenedErrand`); the R lane's claim and summary transactions must (the report's "NEED FOR
 * I3"). The caller holds the errand's row (every writer of the errand takes it first). `markCardPush` itself (S4 K2): the version raised
 * once and the push marked — two statements, none until `m2Wire(built)`.
 */
export async function bumpCard(t: Tx, errandId: string, built: Built = BUILT): Promise<void> {
  await markCardPush(t, errandId, built);
}

/**
 * Milestone 2 (`m2Wire`), the end of `deliver`: the card-push mark's generation read FIRST, then the cards pushed (unless an ending's line
 * pushed them in this call and there is no mark), then the mark let go only when every push has COMPLETED (S4 K1: the hub rendered and sent
 * it — never on enqueue; a render failure, a hub stopped or a crash before that leaves the mark for the next `deliver` or the sweep) and
 * only at the generation read — one conditional statement. The push renders each card when it is sent (`pushNoticeAgain`, after the
 * read), so everything committed before the read is in it; anything committed after it raised the generation and is left marked.
 */
async function pushMarked(deps: DeliverDeps, errandId: string, republished: boolean): Promise<void> {
  const { rows } = await deps.db.query<{ g: string }>(`select ${exactTs("at")} as g from errand_marks where key = $1`, [cardPushKey(errandId)]);
  const generation = rows[0]?.g ?? null;
  if (republished && generation === null) return;
  const pushes = await pushCards(deps, errandId);
  if (pushes === null || generation === null) return;
  // Only an affirmative completion counts (fix round 1, #1): a push that returns nothing was handed over, not done.
  const completed = await Promise.all(pushes.map((p) => (p === undefined ? false : p.then((ok) => ok === true, () => false))));
  if (completed.every(Boolean)) await deps.db.query("delete from errand_marks where key = $1 and at = $2::timestamptz", [cardPushKey(errandId), generation]);
}

/**
 * The pushes of `republishCards`, each as `pushNoticeAgain` returned it (its completion); null when nothing was pushed (no realtime, errands off).
 * An errand to a PERSON (P7b): S's own card is no delivery — the opening in S and S's `errand` in sync are read anew from the errand — so
 * besides A's cards, S's conversation update goes to the members who have it open, A (the observer) and P (`conversations.publish`, no
 * message; the way opening.ts announces S at the post): every change of a person errand that draws the cards again — an ending, a
 * settling, `consulting` set or cleared — reaches them after its commit, with or without a post in S. Read in the same statement (no
 * statement more); an Agent errand's publish is as it was (none here).
 */
async function pushCards(deps: Pick<DeliverDeps, "db" | "realtime" | "config" | "conversations" | "log">, errandId: string): Promise<Array<void | Promise<boolean>> | null> {
  if (!deps.realtime || !switchedOn(deps)) return null;
  const { rows } = await deps.db.query<{ conversation_id: string | null; seq: string | null; owner_id: string | null; s: string | null; a: string; p: string; person: boolean }>(
    `select m.conversation_id, m.seq::text as seq, d.owner_id, e.conversation_id as s, e.owner_id as a, e.target_id as p, ${personSql("e")} as person
       from errands e
       left join (errand_deliveries d join messages m on m.id = d.message_id) on d.errand_id = e.id and d.kind in ('card', 'received', 'vault')
      where e.id = $1`,
    [errandId],
  );
  const head = rows[0];
  if (head?.person === true && head.s !== null && deps.conversations) {
    deps.conversations.publish({ messages: [], conversations: [{ conversationId: head.s, principalIds: [head.a, head.p] }] }, deps.log);
  }
  return rows.flatMap((r) => (r.conversation_id === null || r.owner_id === null || r.seq === null ? [] : [deps.realtime!.pushNoticeAgain(r.conversation_id, r.owner_id, Number(r.seq))]));
}

/**
 * The errand's cards that are delivered already (A's `card`, B's `received`), pushed to their owners again (`realtime.pushNoticeAgain`):
 * the card is one message through its states, whose live part is read anew at every read (X17). Whether they were pushed (false: no
 * realtime, or errands switched off) — handed to the hub, not waited for (`pushMarked` waits). A person errand's S announced with them.
 */
export async function republishCards(deps: Pick<DeliverDeps, "db" | "realtime" | "config" | "conversations" | "log">, errandId: string): Promise<boolean> {
  return (await pushCards(deps, errandId)) !== null;
}

// ---------- milestone 2: B's lines (S2; D4, D8, §4). Written by the endings and the consultation (R lane); none at milestone 1.

/**
 * The lines B reads in B's own conversation with Y (§4): the line table's codes to B (`asks_you` has its own writer, `addAsksYou`). And
 * (S4 K3) `ended_self` — 「已结束。」, which names nobody — when B pressed End: `ended_b` names A as the one who ended it. `ended_operator`
 * (migration 118): an operator ended it — the same sentence as A's.
 */
export type TargetLineCode = "provisional_b" | "fuse_turns" | "fuse_hours" | "done_b" | "ended_b" | "ended_self" | "peer_stopped" | "stopped_b" | "no_summary_b" | "ended_operator";

/**
 * B's line `code` of errand `errandId` (D8: B's lines exist only for an errand that opened — `opened_at` set — B having been told of it by
 * B's card): a `line` delivery to the target's owner B, by Y, in the caller's transaction, once per code. Never for a same-owner thread (B is
 * A, who reads A's own line; B's card is never delivered there, opening.ts). True iff written; written, `bumpCard` in the same transaction
 * (fix round 2, #3). One statement (and `bumpCard`'s when written) — none, writing nothing, until
 * milestone 2's wire is built (`m2Wire(built)`; fix round 1, finding 5: a caller on a path milestone 1 also runs, End's, changes nothing).
 * Never for an errand to a person (P5: its target owner is the person, who is told nothing; store.ts `personSql`).
 */
export async function addTargetLine(t: Tx, errandId: string, code: TargetLineCode, built: Built = BUILT): Promise<boolean> {
  if (!m2Wire(built)) return false;
  const { rowCount } = await t.query(
    `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
     select e.id, e.target_owner_id, e.target_id, 'line', $2, 0 from errands e
      where e.id = $1 and e.opened_at is not null and e.target_owner_id <> e.owner_id and not ${personSql("e")}
     on conflict (errand_id, owner_id, kind, code, n) do nothing`,
    [errandId, code],
  );
  if ((rowCount ?? 0) === 0) return false;
  await bumpCard(t, errandId, built);
  return true;
}

/**
 * D4: Y asked B (`consult_owner`, or J2's `consults` on Y's message) — B's line `asks_you` linked to that exact message of S: `n` = its seq
 * in S (`errand_deliveries.n`, `bigint` since 084), so that B's 去回复 opens S at it (the line's `conversationId` and its `n`). Only for a
 * message of Y's in the errand's S posted by a run of THIS errand (its `client_txn` the run's id; fix round 1, finding 6: a pair's errands
 * share S, so Y's message of an earlier errand is never linked), once the errand opened; once per message. Unlike B's other lines it is
 * written for a same-owner thread too: Y's owner is the one asked. In the caller's transaction; true iff written, and then `bumpCard` (fix
 * round 2, #3). One statement (and `bumpCard`'s when written) — none,
 * writing nothing, until milestone 2's wire is built (`m2Wire(built)`, finding 5).
 */
export async function addAsksYou(t: Tx, errandId: string, seq: number, built: Built = BUILT): Promise<boolean> {
  if (!m2Wire(built)) return false;
  const { rowCount } = await t.query(
    `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
     select e.id, e.target_owner_id, e.target_id, 'line', 'asks_you', m.seq from errands e
       join messages m on m.conversation_id = e.conversation_id and m.seq = $2::bigint and m.sender_id = e.target_id
       join agent_runs r on r.id::text = m.client_txn and r.agent_id = m.sender_id and r.conversation_id = m.conversation_id and r.errand_id = e.id
      where e.id = $1 and e.opened_at is not null
     on conflict (errand_id, owner_id, kind, code, n) do nothing`,
    [errandId, seq],
  );
  if ((rowCount ?? 0) === 0) return false;
  await bumpCard(t, errandId, built);
  return true;
}

/**
 * Milestone 2 (D12, §4; S2 fix round 2, #1): what an errand's closing owes, in the transaction that closed it, AFTER the statement that
 * ended or settled it (store.ts `endErrand` / `settleErrand`: the state, `end_seq` frozen, A's line) — the ONE writer of the closing's
 * obligations and B's line. For an errand that opened (`opened_at`; else nothing: no S was ever made, nobody is owed a final):
 *  - X's final owed (`oweFinal`, fixed to `end_seq`), and for a two-owner thread Y's final too (one final per owner; a same-owner thread
 *    has one in all, X's);
 *  - for a two-owner thread, B's closing line `line` (`addTargetLine`; null: none; End passes the actor's — `ended_b` when A pressed it,
 *    `ended_self` when B did, S4 K3);
 *  - the cards made visible (`bumpCard`: the push marked; the version raise is the ending's, already made — S5 K2, one raise a commit).
 * A's line (written by `endErrand`) and B's are then held by `deliver` until that side's final report or its recorded refusal
 * (`CLOSING_HELD`): the obligation is in the same commit as the line, so no delivery can see one without the other. True iff the errand
 * opened and the obligations were written. The caller holds the errand's row (End: S → both Agents → the errand). None of its statements
 * — nothing written, false — until `m2Wire(built)`: as shipped End is milestone 1's.
 * An errand to a person (one life §1, §7): never closed here — its one close (person-close.ts `closePerson`) owes X's final itself, and
 * hands `endErrand` no `built`; a person card that never opened owes nothing. Asked of one anyway: nothing written, false.
 */
export async function closeOpenedErrand(t: Tx, errandId: string, o: { line: TargetLineCode | null; built?: Built }): Promise<boolean> {
  const built = o.built ?? BUILT;
  if (!m2Wire(built)) return false;
  // (Read as store.ts `personSql`, target_id = target_owner_id, so that this runs on a schema before 086 too.)
  const { rows } = await t.query<{ two: boolean; person: boolean }>(
    `select target_owner_id <> owner_id and target_id <> target_owner_id as two, ${personSql()} as person from errands where id = $1 and opened_at is not null`,
    [errandId],
  );
  const e = rows[0];
  if (!e || e.person) return false;
  // S5 K2 (S4 re-review #7): the statement that ended or settled the errand (store.ts `endErrand` / `settleErrand`) raised the card version
  // in this transaction: B's line and the closing mark the push without raising it again — one raise a commit.
  await versionRaised(t, errandId);
  await oweFinal(t, errandId, "initiator");
  if (e.two) {
    await oweFinal(t, errandId, "target");
    if (o.line !== null) await addTargetLine(t, errandId, o.line, built);
  }
  await bumpCard(t, errandId, built);
  return true;
}

// ---------- the wire: what a card says, built when it is read, for its owner alone.

/** The four notices of errands (messages/model.ts `SystemEvent`). */
export const ERRAND_EVENTS: ReadonlySet<string> = new Set(["errand", "errand_received", "errand_vault", "errand_line"]);

/** A's card (`errand`): README "Errands", Wire shapes of the four notices. */
/**
 * An errand to a person's target on A's card (P2): the friend P — id, display name, handle (no `@`) — while X may still reach P (person-reach.ts
 * `personReach`, the one rule), else null and `targetName` names P as asked.
 */
export interface PersonCard {
  kind: "person";
  id: string;
  name: string;
  handle: string;
}

export interface ErrandCardWire {
  state: ErrandState;
  reason: EndReason | null;
  target: AgentCard | PersonCard | null;
  /** Y's display name as stored with the errand (`storeAskNames`; the name now for an errand with no record; 某人 once Y is deleted). */
  targetName: string;
  opening: string | null;
  holdUntil: string | null;
  notes: Array<{ kind: "owner" | "self"; id: string; version: string; vault: boolean; how: "use" | "typed" | "named" | "said"; text: string | null }>;
  conversationId: string | null;
  first: boolean;
  /** The errand's card version (`errands.version`, store.ts `bumpVersion`): monotonic; a client applies only a copy not older than the one it holds. */
  version: number;
  /**
   * The integrated fix round, C — a PERSON card only, once errands to a person are built (absent otherwise, so an Agent's card is as it
   * was): X's supplement held for its preview — `text` X's exact text, `holdUntil` (ISO) when it posts — or null when none is held.
   * 立即发送 is `POST /api/errands/:id/send` with this card's `version`; 撤回 is `POST /api/errands/:id/withdraw` (both the opening's).
   */
  supplement?: { text: string; holdUntil: string } | null;
  /**
   * One life (design 2026-12-08 §6), a PERSON card only (absent for an Agent's): `targetKind` marks it; `expiresAt` until when P can
   * answer — the card's last update + `ERRANDS.lifetimeHours`, null before the post —; `close` null while it is not closed, else how it
   * closed (store.ts `personCloseSql`). A person card carries no `consulting` (one life: X never consults through the card).
   */
  targetKind?: "person";
  expiresAt?: string | null;
  close?: string | null;
}

/** B's card (`errand_received`). */
export interface ReceivedCardWire {
  askedBy: { owner: string; agent: string };
  conversationId: string | null;
  state: ErrandState;
  cause: EndCause | null;
  endedBy: "you" | "other" | null;
  version: number;
}

/**
 * The vault card (`errand_vault`). `answer`: README "Errands" — `null` (not answered), `"unsaid"`, `"said"`, `"told"`. `version` (milestone
 * 2, D8; with `m2Wire` only): the note's version as listed (`errand_notes.note_version`), what 说 / 都说 send back (types.ts `VaultCardWire`).
 */
export interface VaultCardWire {
  notes: Array<{ kind: "owner" | "self"; id: string; version?: string; text: string | null; answer: null | "unsaid" | "said" | "told" }>;
  open: boolean;
  version: number;
}

/** A line (`errand_line`). `conversationId` (milestone 2, with `m2Wire` only): the errand's thread S (`asks_you`: S at the message `n`). */
export interface LineCardWire {
  code: string;
  conversationId?: string | null;
}

/** A's card as milestone 2 sends it (`m2Wire`): milestone 1's card and `ErrandCardM2` (types.ts; W1 reads it). */
export type ErrandCardWireM2 = ErrandCardWire & ErrandCardM2;
/** B's card as milestone 2 sends it (`m2Wire`): milestone 1's card and `ReceivedCardM2` (types.ts; W2 reads it). */
export type ReceivedCardWireM2 = ReceivedCardWire & ReceivedCardM2;
/** The vault card as milestone 2 sends it (`m2Wire`): types.ts's frozen `VaultCardWire`, every note's `version` required (D8; W3 sends it back). */
export type VaultCardWireM2 = FrozenVaultCardWire;

/** A line as milestone 2 sends it (`m2Wire`): its thread S always named (null for an errand that never had one). */
export interface LineCardWireM2 {
  code: string;
  conversationId: string | null;
}

export type CardWire = ErrandCardWire | ErrandCardWireM2 | ReceivedCardWire | ReceivedCardWireM2 | VaultCardWire | VaultCardWireM2 | LineCardWire;
/** The cards as milestone 2 sends them — what `errandWireOf` gives with lifted flags (fix round 2, #8): no milestone-1 shape among them. */
export type CardWireM2 = ErrandCardWireM2 | ReceivedCardWireM2 | VaultCardWireM2 | LineCardWireM2;

/** What is built once milestone 2's wire is on (`m2Wire`), as the type knows it: steps or extensions a literal `true`. */
export type LiftedBuilt = { readonly steps: true; readonly extensions: boolean } | { readonly steps: boolean; readonly extensions: true };

/** The options of the wire's readers: errands and Agent social switched on, and what is built (`m2Wire`; absent: the constants). */
export interface WireOptions {
  errandsOn?: boolean;
  socialOn?: boolean;
  built?: Built;
  /** `ERRANDS.lifetimeHours` — a person card's `expiresAt` (absent: null). */
  lifetimeHours?: number;
}

/** What `errandWireOf` gives a reader of a message: whose it is, and its card (a notice) or its report fields (a report). */
export interface ErrandWire {
  ownerId: string;
  card?: CardWire;
  report?: { errand: { id: string; conversationId: string } | null };
}
/** `ErrandWire` as `errandWireOf` gives it with lifted flags: its card milestone 2's (every vault note's `version` required, D8; W3). */
export interface ErrandWireM2 extends Omit<ErrandWire, "card"> {
  card?: CardWireM2;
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
  end_side: "initiator" | "target" | null;
  ended_by: string | null;
  opening_text: string | null;
  hold_until: Date | null;
  revision: number;
  first: boolean;
  version: string;
  a_name: string;
  x_name: string;
  y_name: string;
  y_gone: boolean;
  /** The names the errand was asked with (all null for none stored). */
  asked_a: string | null;
  asked_x: string | null;
  asked_y: string | null;
  /** Milestone 2 (`m2Wire` only; absent from the statement otherwise). */
  m2?: M2Facts;
  /** The integrated fix round, C (only once errands to a person are built; absent otherwise): the held supplement, or null. */
  supplement?: { text: string; holdUntil: string } | null;
  /** With `supplement`: the card's last update (else the opening's post), and how it closed (one life §6: store.ts `personCloseSql`). */
  opened_at?: Date | null;
  close?: string | null;
}

/**
 * SQL: the select-list item `supplement` of the cards' statement, only once errands to a person are built (the integrated fix round, C):
 * an open errand's supplement held at R + 1 (extension.ts `acceptExtension`) — X's exact text and when its post is due — or null. With
 * the card's last update (`opened_at`) and how it closed (`close`, one life §6: store.ts `personCloseSql`). A function: store.ts's
 * exports are read when it is called, never while the import cycle loads.
 */
const heldSupplement = (): string => `,
            (select json_build_object('text', x.held_text, 'holdUntil', x.hold_until) from errand_extensions x
              where x.errand_id = e.id and x.revision = e.revision + 1 and x.held_text is not null and e.state = 'open') as supplement,
            coalesce(e.person_last_at, e.opened_at) as opened_at, ${personCloseSql("e")} as close`;

/** What milestone 2's cards read of the errand (`M2_FACTS`, one `json` column): the counts, the routing state and the summaries. */
interface M2Facts {
  initiator_turns: number;
  target_turns: number;
  next_side: Side | null;
  consulting: Side | null;
  target_asking: boolean;
  provisional: boolean;
  fuse: Fuse | null;
  /** Each side's final summary (D12; `summarySql`): `running` while a final of that side's Agent is queued or runs, `refused` while its final stands refused. */
  initiator_summary: "refused" | "running" | null;
  target_summary: "refused" | "running" | null;
  /** Y's final report is written (B's card, §4). */
  end_report: boolean;
}

/**
 * SQL: one side's summary state on errand `e` as its card shows it (D12; I3 step 3, design I3-3 v3 — THE decision, read by the card, by
 * the press's check, limits.ts `summaryPress` through `summaryState`, and by the queue of the press itself, store.ts `queueSummary`): null
 * once that side's final report is written (the button goes with the report — also one written by the owner's paid retry, whose
 * obligation row stays refused); `running` while a final report run of that side's Agent is active — the automatic final or the owner's
 * retry alike (I3 step 3 review); `refused` (the button) while its final obligation stands refused (`errand_obligations`: told or still to
 * be told — the view of what is owed drops a refusal once it is told) on a thread whose endpoint is frozen (`done` or `ended` with
 * `end_seq`: what a press covers, S5 fix round 1 #8 — a refusal on a thread settled before migration 082 shows no button the press would
 * answer 404); else null (merely owed).
 */
export const summarySql = (side: Side): string => {
  const agent = side === "initiator" ? "e.initiator_id" : "e.target_id";
  return `case when exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = '${side}' and p.kind = 'final') then null
            when exists (select 1 from agent_runs r where r.errand_id = e.id and r.agent_id = ${agent} and r.errand_step = 'report'
                           and r.errand_report = 'final' and r.status in ('queued', 'running')) then 'running'
            when e.state in ('done', 'ended') and e.end_seq is not null
             and exists (select 1 from errand_obligations o where o.errand_id = e.id and o.side = '${side}' and o.kind = 'final' and o.refused_at is not null)
            then 'refused' end`;
};

/** `side`'s summary state on errand `errandId` now (`summarySql`: the card's own decision), for the press. */
export async function summaryState(q: Queryable, errandId: string, side: Side): Promise<"refused" | "running" | null> {
  const { rows } = await q.query<{ s: "refused" | "running" | null }>(`select ${summarySql(side)} as s from errands e where e.id = $1`, [errandId]);
  return rows[0]?.s ?? null;
}

/**
 * SQL: the select-list item `m2` of the cards' statement, with `m2Wire` only (the statement as shipped is milestone 1's text). `consulting`
 * only while the thread is open (fix round 1, finding 4: an End leaves the column as it was; nobody is asked once it ended).
 */
const M2_FACTS = `, json_build_object('initiator_turns', e.initiator_turns, 'target_turns', e.target_turns, 'next_side', e.next_side,
            'consulting', case when e.state = 'open' then e.consulting end, 'provisional', e.provisional, 'fuse', e.fuse,
            'target_asking', e.state = 'open' and e.target_consults > 0,
            'initiator_summary', ${summarySql("initiator")}, 'target_summary', ${summarySql("target")},
            'end_report', exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = 'target' and p.kind = 'final')) as m2`;

/** A report message (`body.report`): an Agent's text message the outbox wrote. */
export const isReport = (m: StoredMessage): boolean => m.kind === "text" && m.body.report === true;
/** One of the four errand notices. */
export const isErrandNotice = (m: StoredMessage): boolean => m.kind === "system" && typeof m.body.event === "string" && ERRAND_EVENTS.has(m.body.event);

/**
 * For the errand notices and reports among `msgs`, by message id: whose each is (the owner it went to — the only reader ever sent it) and
 * what it says now. A's card (`errand`) and the vault card go to the errand's owner A, B's card to its target owner B, a line to the owner
 * of the Agent it was delivered for (A or B), a report to its Agent's owner. A notice whose errand is gone, or whose actor is not that
 * errand's, is nobody's (no one is sent it). A fixed number of queries however many messages.
 *
 * Typed by what is built (fix round 2, #8): called with lifted flags (`LiftedBuilt`) it gives `ErrandWireM2` — milestone 2's cards only,
 * every vault note's `version` required — so a lifted consumer (W3's 说 / 都说) cannot compile against an optional version; called
 * otherwise, the union of both milestones (as shipped: milestone 1's, the version absent).
 */
export function errandWireOf(q: Queryable, msgs: readonly StoredMessage[], o: WireOptions & { built: LiftedBuilt }): Promise<Map<string, ErrandWireM2>>;
export function errandWireOf(q: Queryable, msgs: readonly StoredMessage[], o?: WireOptions): Promise<Map<string, ErrandWire>>;
export async function errandWireOf(q: Queryable, msgs: readonly StoredMessage[], o: WireOptions = {}): Promise<Map<string, ErrandWire>> {
  // Errands off (fix round 3, ruling 9): every card stays readable to its owner as history, and none offers anything to do — no countdown
  // (`holdUntil` null), the vault card closed (`open` false); the sync fields the web offers 撤回 / 结束 by are absent then (sync/read.ts).
  const live = o.errandsOn !== false;
  // Milestone 2's wire (S2) only once something of it is built: as shipped, the same statements and the same keys as milestone 1.
  const m2 = m2Wire(o.built);
  const socialOn = o.socialOn === true ? "true" : "false";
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
  const facts = await q.query<ErrandFacts & { card: AgentCardRow | null; person: PersonCard | null }>(
    `select e.id, e.owner_id, e.initiator_id, e.target_id, e.target_owner_id, e.conversation_id, e.state, e.end_reason, e.end_cause, e.end_side,
            e.ended_by, e.opening_text, e.hold_until, e.revision,
            not exists (select 1 from errands o where o.owner_id = e.owner_id and (o.created_at, o.id) < (e.created_at, e.id)) as first,
            -- The card version (seam 4; 084's column): 0 before the errand's first change.
            e.version::text as version,
            pa.display_name as a_name, px.display_name as x_name, py.display_name as y_name,
            exists (select 1 from agents yd where yd.principal_id = e.target_id and yd.deleted_at is not null) as y_gone,
            -- The names the errand was asked with (fix round 4, A7): B's card names the asking side by them, not as it is called now.
            e.owner_name as asked_a, e.initiator_name as asked_x, e.target_name as asked_y,
            -- Y's card (handle, intro, field, read live) only while A may still find Y — or Y is A's own (fix round 3, ruling 6); else null and
            -- the card's stored text names Y as it was when the card was delivered.
            case when e.target_owner_id = e.owner_id or ${discoverableSql({ agent: "e.target_id", viewer: "e.owner_id", socialOn })} then
            (select row_to_json(c) from (select ${AGENT_CARD_COLUMNS}${externalCardColumn("a")} from principals ag join principals o on o.id = ag.owner_id
                                          join agents a on a.principal_id = ag.id where ag.id = e.target_id) c) end as card,
            -- An errand to a person (P2): P's card while X may still reach P (person-reach.ts, the one rule); an Agent's errand: null. (P2 fix
            -- round 1, D: told by store.ts personSql, not the column target_kind — every Agent errand's card reads this statement.)
            case when ${personSql("e")} and ${personReachSql({ owner: "e.owner_id", agent: "e.initiator_id", person: "e.target_id" })} = 'ok'
                 then json_build_object('kind', 'person', 'id', py.id, 'name', py.display_name, 'handle', py.handle::text) end as person${m2 ? M2_FACTS : ""}${toPersonBuilt(o.built) ? heldSupplement() : ""}
       from errands e
       join principals pa on pa.id = e.owner_id
       join principals px on px.id = e.initiator_id
       join principals py on py.id = e.target_id
      where e.id = any($1::uuid[])`,
    [ids],
  );
  const errands = new Map(facts.rows.map((r) => [r.id, r]));
  const notes = await cardNotesOf(q, ids);
  const vault = await vaultNotesOf(q, notices.filter((m) => m.body.event === "errand_vault"), m2);
  for (const m of notices) {
    const e = errands.get(String(m.body.errandId));
    if (!e) continue;
    const actor = String(m.body.actorId);
    switch (m.body.event) {
      case "errand": {
        if (actor !== e.initiator_id) continue;
        // (One life §6: a person card reads as it is — `targetKind`, `expiresAt`, `close`; the web's one rule reads open from them.)
        const isPersonCard = e.supplement !== undefined && e.target_id === e.target_owner_id;
        const card: ErrandCardWire = {
          state: e.state,
          reason: shownReason(e),
          target: e.person ?? (e.card ? agentCardOf(e.card) : null),
          // Y's name as stored with the errand (seam 5; 某人 once Y is deleted): what names Y where `target` is null.
          targetName: e.y_gone ? "某人" : (e.asked_y ?? e.y_name),
          opening: e.opening_text,
          holdUntil: live && e.state === "holding" && e.hold_until !== null ? e.hold_until.toISOString() : null,
          notes: notes.get(e.id) ?? [],
          conversationId: e.conversation_id,
          first: e.first,
          version: Number(e.version),
          // (The integrated fix round, C: a PERSON card only, once built — X's held supplement while its hold runs, else null.)
          ...(isPersonCard
            ? {
                targetKind: "person" as const,
                supplement: live && e.supplement !== null && e.supplement !== undefined ? { text: e.supplement.text, holdUntil: new Date(e.supplement.holdUntil).toISOString() } : null,
                // Until when P can answer. One life (097, R-deadline): the card's last update (`person_last_at`, else the opening's post;
                // selected as `opened_at`) + the lifetime; null before the post.
                expiresAt: e.opened_at == null || o.lifetimeHours === undefined ? null : new Date(e.opened_at.getTime() + o.lifetimeHours * 3_600_000).toISOString(),
                close: e.close ?? null,
              }
            : {}),
        };
        // (One life §6: a person card has no `consulting` — X never consults its owner through the card.)
        const more = e.m2 ? ownerCardM2(e.m2) : null;
        if (more && isPersonCard) delete (more as Partial<ErrandCardM2>).consulting;
        out.set(m.id, { ownerId: e.owner_id, card: more ? { ...card, ...more } : card });
        break;
      }
      case "errand_received": {
        if (actor !== e.target_id) continue;
        const card: ReceivedCardWire = {
          askedBy: e.asked_a === null ? { owner: e.a_name, agent: e.x_name } : { owner: e.asked_a, agent: e.asked_x! },
          conversationId: e.conversation_id,
          state: e.state,
          // B is told a cause only of a failure of B's own side (Y's turn could not be made: `end_side` target, the asker's share at
          // Y's admission included, v2 §3.6); of the asking side's (X's money, pause, model, a refusal) only that it ended (ruling 6).
          cause: e.end_reason === "unavailable" && e.end_side === "target" ? e.end_cause : null,
          endedBy: e.end_reason === "cancelled" ? (e.ended_by === e.target_owner_id ? "you" : "other") : null,
          version: Number(e.version),
        };
        out.set(m.id, { ownerId: e.target_owner_id, card: e.m2 ? { ...card, ...receivedCardM2(e.m2) } : card });
        break;
      }
      case "errand_vault":
        if (actor !== e.initiator_id) continue;
        out.set(m.id, { ownerId: e.owner_id, card: { notes: vault.get(m.id) ?? [], open: live && (e.state === "drafting" || e.state === "holding" || e.state === "open"), version: Number(e.version) } });
        break;
      case "errand_line": {
        const owner = actor === e.initiator_id ? e.owner_id : actor === e.target_id ? e.target_owner_id : null;
        if (owner === null) continue;
        out.set(m.id, { ownerId: owner, card: m2 ? { code: String(m.body.code), conversationId: e.conversation_id } : { code: String(m.body.code) } });
        break;
      }
    }
  }
  return out;
}

/**
 * What A's card adds at milestone 2 (S2; §4, W1's footer): each side's turns as claimed (`*_turns`, D3: the claim's numbering), whose turn
 * is next, whose owner is being consulted (D4), whether it settled provisionally (D2) or at the fuse (D3), and X's final summary (D12).
 */
function ownerCardM2(f: M2Facts): ErrandCardM2 {
  return {
    turns: { initiator: f.initiator_turns, target: f.target_turns },
    nextSide: f.next_side,
    consulting: f.consulting,
    provisional: f.provisional,
    fuse: f.fuse,
    summary: f.initiator_summary,
  };
}

/** What B's card adds at milestone 2 (S2; §4, W2): Y is asking B (D4), Y's final is written, and Y's final summary (D12). */
function receivedCardM2(f: M2Facts): ReceivedCardM2 {
  // The latest speaker can have asked A too. Only B's own answer (or a closing) takes B's question off this card.
  return { asking: f.consulting === "target" || f.target_asking, endReport: f.end_report, summary: f.target_summary };
}

/**
 * A's card of errand `errandId` as A reads it now (`errandWireOf` on the card's delivered message), or null while it is not delivered:
 * what 立即发送 answers with, so the card is drawn again from the answer before the re-publish arrives. With lifted flags typed as
 * milestone 2's card (fix round 2, #8).
 */
export function ownerCardOf(q: Queryable, errandId: string, o: WireOptions & { built: LiftedBuilt }): Promise<ErrandCardWireM2 | null>;
export function ownerCardOf(q: Queryable, errandId: string, o?: WireOptions): Promise<ErrandCardWire | ErrandCardWireM2 | null>;
export async function ownerCardOf(q: Queryable, errandId: string, o: WireOptions = {}): Promise<ErrandCardWire | ErrandCardWireM2 | null> {
  const { rows } = await q.query<MessageRow>(
    `select ${MESSAGE_COLUMNS} from messages m
      where m.id = (select d.message_id from errand_deliveries d where d.errand_id = $1 and d.kind = 'card' and d.message_id is not null order by d.id limit 1)`,
    [errandId],
  );
  if (!rows[0]) return null;
  const m = toStored(rows[0]);
  const card = (await errandWireOf(q, [m], o)).get(m.id)?.card;
  return card && "opening" in card ? card : null;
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
 * `withVersion` (milestone 2, D8; `m2Wire`): each note also carries its version as listed (`en.note_version`) — the version 说 / 都说
 * send back (S4 applies exactly those); and a `said` is listed on the card its 说 was pressed on when that is recorded (`vaultOfferKey`,
 * S5 K1), whatever revision releases it. Without it the statement and the notes are milestone 1's.
 */
async function vaultNotesOf(q: Queryable, cards: readonly StoredMessage[], withVersion = false): Promise<Map<string, VaultCardWire["notes"]>> {
  const out = new Map<string, VaultCardWire["notes"]>();
  if (cards.length === 0) return out;
  // Milestone 2 (S5 K1, S4 #5): a `said` is on the card that offered it (`vaultOfferKey`'s revision) whatever revision releases it; a `said`
  // with no offer recorded, on the card of its revision or the one below (milestone 1's rule, the only one as shipped).
  const said = withVersion
    ? `(en.how = 'said' and coalesce((select split_part(k.key, ':', 5)::int = x.revision from errand_marks k
                                       where starts_with(k.key, '${VAULT_OFFER}' || e.id::text || ':' || en.note_kind || ':' || en.note_id::text || ':') limit 1),
                                     en.revision in (x.revision, x.revision + 1)))`
    : "(en.how = 'said' and en.revision in (x.revision, x.revision + 1))";
  const { rows } = await q.query<{ i: string; kind: "owner" | "self"; id: string; how: "related" | "said" | "unsaid"; text: string | null; released: boolean; listed: number; errand_id: string; version?: string }>(
    `select x.i::text, en.note_kind as kind, en.note_id as id, en.how, case when n.version = en.note_version then n.text end as text,
            (en.revision <= e.revision) as released, en.revision as listed, e.id as errand_id${withVersion ? ", en.note_version as version" : ""}
       from unnest($1::uuid[], $2::int[]) with ordinality as x (errand_id, revision, i)
       join errands e on e.id = x.errand_id
       join errand_notes en on en.errand_id = e.id and en.vault
                           and ((en.how in ('related', 'unsaid') and en.revision = x.revision) or ${said})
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
    out.set(id, [...(out.get(id) ?? []), withVersion ? { kind: r.kind, id: r.id, version: r.version!, text: r.text, answer } : { kind: r.kind, id: r.id, text: r.text, answer }]);
  }
  for (const m of cards) if (!out.has(m.id)) out.set(m.id, []);
  return out;
}
