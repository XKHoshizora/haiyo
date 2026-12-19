import { applyLedger, lockAccount, siteDay } from "../accounts/store.ts";
import type { BlobStore } from "../attachments/blob.ts";
import { linkAttachment, retireOrphan } from "../attachments/store.ts";
import type { Config } from "../config.ts";
import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { MESSAGE_COLUMNS, replyPictureOf, toStored, type AttachmentRef, type MessageRow } from "../messages/model.ts";
import { settle as settlePool, tool, type Part } from "../metering/pool.ts";
import { uuidParam } from "../schemas.ts";
import { useFree } from "../metering/settle.ts";
import { lockPots, readParts } from "../metering/wallet.ts";
import { ledgerOn, type Quote } from "./settings.ts";

export { storeGenerated } from "../attachments/store.ts";

/**
 * The picture ledger (pictures in chat, design 2026-12-07 §5, §6; migration 093 `image_generations`, `image_days`): ONE durable
 * record per picture an Agent may draw for one message its owner wrote, and its money.
 *
 *   reserved ──► dispatched ──► stored ──► captured          (the picture is on the reply and paid for)
 *      │             │            │
 *      ▼             ▼            ▼
 *     void    refused · failed   discarded                   (final: the reservation released, nothing charged)
 *               · unknown
 *
 * - `reserve`: the quote held as its OWN promise on the owner's pots (class `AB`, beside every running reply's hold: wallet.ts
 *   `readParts` adds every open record), admitted by the pool's tool rule (pool.ts `tool`: the quote whole when it fits, else the last
 *   of the room; refused only when none is left — owner's ruling 2026-12-12) — not the reply's hold,
 *   not `web_micro`, outside `TOOLS.maxPoints` — once the site's money fuse (`image_days`) is seen to have room for it (read, not
 *   taken: a reservation that never leaves spends nothing of it).
 * - `dispatch`: just before the one request the record ever makes — `dispatched`, and the site's money fuse taken for it, on the site
 *   day it is sent, in one transaction (`markDispatched` alone is the state's step).
 * - `markStored`: with the unlinked attachment row, in one transaction under the run's locks (`storeGenerated`).
 * - `capture`: in the transaction that inserts the reply's message — links the attachment and charges exactly what was reserved, the
 *   allowance of the site day AT CAPTURE first, then the balance (which may go below zero, as in settlement). Never twice: the record
 *   leaves `stored` under its row's lock, and the database holds `captured ⇔ charged` (`image_generations_charge`).
 * - every other ending (`closeRecord`, `closeOfRun`, `reconcile`) only changes the state: an open state of a running run IS the
 *   reservation.
 *
 * Nothing here logs a prompt, a subject or a name; nothing here calls a vendor.
 */

export const OPEN_STATES = ["reserved", "dispatched", "stored"] as const;
export type PictureState = (typeof OPEN_STATES)[number] | "captured" | "refused" | "failed" | "unknown" | "discarded" | "void";

/**
 * Which of `runIds` are drawing now: a record of theirs `reserved` or `dispatched` — its one request to the vendor about to leave, or
 * not answered yet. What the reply's `activity` push said when its drawing began (`image`), for a page that loaded or connected again
 * since and so never heard it (`GET …/run`, `GET …/runs`: agents/run-routes.ts). One statement, by the run's index; asked only while
 * the ledger is read.
 */
export async function drawingRuns(q: Queryable, runIds: readonly string[]): Promise<Set<string>> {
  if (runIds.length === 0) return new Set();
  const { rows } = await q.query<{ run_id: string }>("select distinct run_id from image_generations where run_id = any($1::uuid[]) and state in ('reserved', 'dispatched')", [[...runIds]]);
  return new Set(rows.map((r) => r.run_id));
}

/** The endings without a picture, and the open state each may be reached from. */
const CLOSES = { void: ["reserved"], refused: ["dispatched"], failed: ["dispatched"], unknown: ["dispatched"], discarded: ["stored"] } as const satisfies Record<string, readonly PictureState[]>;
export type ClosedState = keyof typeof CLOSES;
/**
 * The endings after which the owner may ask for the picture again (重新生成, docs/design/2026-12-08-picture-retry.md): the vendor failed
 * or never answered, or the request never left — never `refused` (the vendor refused those words), never a picture made.
 */
export const REDRAWABLE: ReadonlySet<PictureState> = new Set(["failed", "unknown", "void", "discarded"]);

export interface PictureRecord {
  id: string;
  ownerId: string;
  agentId: string;
  conversationId: string;
  /** The owner's message the picture is for (the key, with the Agent and the conversation). */
  triggerSeq: number;
  /** Which attempt for that message (1, then one more each time its owner asks again: 112). */
  n: number;
  runId: string | null;
  state: PictureState;
  model: string;
  reservedMicro: bigint;
  freeMicro: bigint;
  balanceMicro: bigint;
  subject: string;
  refusalClass: string | null;
  attachmentId: string | null;
}

interface Row {
  id: string;
  owner_id: string;
  agent_id: string;
  conversation_id: string;
  trigger_seq: string;
  n: number;
  run_id: string | null;
  state: PictureState;
  model: string;
  reserved: string;
  free: string;
  balance: string;
  subject: string;
  refusal_class: string | null;
  attachment_id: string | null;
}

const COLUMNS = (g = "") =>
  ["id", "owner_id", "agent_id", "conversation_id", "trigger_seq::text as trigger_seq", "n", "run_id", "state", "model", "reserved_micro::text as reserved", "free_micro::text as free", "balance_micro::text as balance", "subject", "refusal_class", "attachment_id"]
    .map((c) => `${g}${c}`)
    .join(", ");

const toRecord = (r: Row): PictureRecord => ({
  id: r.id,
  ownerId: r.owner_id,
  agentId: r.agent_id,
  conversationId: r.conversation_id,
  triggerSeq: Number(r.trigger_seq),
  n: r.n,
  runId: r.run_id,
  state: r.state,
  model: r.model,
  reservedMicro: BigInt(r.reserved),
  freeMicro: BigInt(r.free),
  balanceMicro: BigInt(r.balance),
  subject: r.subject,
  refusalClass: r.refusal_class,
  attachmentId: r.attachment_id,
});

/** The pool's name of the part a capture charges (pool.ts `Part.run`): never a run's id, so it is never read as a run's own hold. */
export const pictureKey = (id: string): string => `picture:${id}`;

/**
 * The open records of `ownerId` as parts of the pool (record `except` aside): each its quote, promised, class `AB` — what a picture
 * may be paid from (the allowance first, then the balance), whatever the reply's model tier — under the id of the RUN that reserved
 * it: to admission it is that run holding on the pots (a reply that must wait waits behind it, admit.ts `HeldBack`). Only a record
 * whose run is still `running`: a run's end closes every open record of its own under its lock (`closeOfRun`), so an open record of a
 * run that is gone can no longer become a charge and promises nothing (reconciliation closes it). Under the account lock the caller
 * holds, as `readParts` is read (which calls this when the pictures' switch is on).
 */
export async function openPictureParts(q: Queryable, ownerId: string, except: string | null = null): Promise<Part[]> {
  const { rows } = await q.query<{ run_id: string; reserved: string }>(
    `select g.run_id, g.reserved_micro::text as reserved
       from image_generations g
       join agent_runs r on r.id = g.run_id and r.status = 'running'
      where g.owner_id = $1 and g.state in ('reserved', 'dispatched', 'stored') and g.id is distinct from $2::uuid
      order by g.id`,
    [ownerId, except],
  );
  return rows.map((r) => ({ run: r.run_id, cls: "AB" as const, promised: BigInt(r.reserved), over: 0n }));
}

/**
 * What run `runId`'s pictures still hold, in micro-points: its records that are open (reserved, sent, or stored and not yet charged —
 * a stored picture is charged with the post that carries it). What the reply has spoken for besides its own hold (port-impl.ts `extend`).
 */
export async function openPictureMicroOfRun(q: Queryable, runId: string): Promise<bigint> {
  const { rows } = await q.query<{ n: string }>(
    "select coalesce(sum(reserved_micro), 0)::text as n from image_generations where run_id = $1 and state in ('reserved', 'dispatched', 'stored')",
    [runId],
  );
  return BigInt(rows[0]!.n);
}

/** The record of the picture for one owner message (the key) — its latest attempt — whatever its state; null when the message has none. */
export async function recordFor(q: Queryable, key: { agentId: string; conversationId: string; triggerSeq: number }): Promise<PictureRecord | null> {
  const { rows } = await q.query<Row>(`select ${COLUMNS()} from image_generations where agent_id = $1 and conversation_id = $2 and trigger_seq = $3 order by n desc limit 1`, [
    key.agentId,
    key.conversationId,
    key.triggerSeq,
  ]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** The `stored` record of run `runId`, its row locked; null when it has none. (One at most: a reply draws one picture.) */
export async function storedOfRun(t: Tx, runId: string): Promise<PictureRecord | null> {
  const { rows } = await t.query<Row>(`select ${COLUMNS()} from image_generations where run_id = $1 and state = 'stored' order by created_at limit 1 for update`, [runId]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** A committed drawing whose tool answer was lost can still supply the same file to the reply or to recovery. */
export async function storedAttachment(t: Tx, id: string): Promise<AttachmentRef | null> {
  const file = await t.query<{ id: string; name: string; size: string; mime: string }>("select id, name, size, mime from attachments where id = $1 and message_id is null and inline", [id]);
  const f = file.rows[0];
  return f ? { id: f.id, name: f.name, size: Number(f.size), inline: true, mime: f.mime } : null;
}

/**
 * Takes `estimate` micro-USD of the site day `day`'s picture fuse for one request, unless the day's money would pass `fuse`: whether
 * this request marked 80 % of it first today, or null when it would pass. One statement: two requests racing for the fuse's last
 * picture are put in order by the row's lock (as the web search's fuse, tools/web/hold.ts `takeFuse`).
 */
export async function takeImageFuse(t: Tx, day: string, estimate: bigint, fuse: bigint): Promise<{ at80: boolean } | null> {
  if (estimate > fuse) return null;
  const { rows } = await t.query(
    `insert into image_days as d (day, dispatched, spent_micro_usd) values ($1::date, 1, $2)
     on conflict (day) do update set dispatched = d.dispatched + 1, spent_micro_usd = d.spent_micro_usd + $2
       where d.spent_micro_usd + $2 <= $3
     returning 1`,
    [day, estimate.toString(), fuse.toString()],
  );
  if (!rows[0]) return null;
  const marked = await t.query("update image_days set warned_80 = true where day = $1::date and not warned_80 and 5 * spent_micro_usd >= 4 * $2::bigint", [day, fuse.toString()]);
  return { at80: marked.rowCount === 1 };
}

/**
 * Whether one more request at `estimate` micro-USD fits the site day `day`'s picture fuse as it stands now — READ, never taken (a
 * reservation's check: the fuse is taken when the request leaves, `dispatch`). One statement, no lock.
 */
async function fuseHasRoom(q: Queryable, day: string, estimate: bigint, fuse: bigint): Promise<boolean> {
  if (estimate > fuse) return false;
  const { rows } = await q.query<{ spent: string }>("select spent_micro_usd::text as spent from image_days where day = $1::date", [day]);
  return BigInt(rows[0]?.spent ?? "0") + estimate <= fuse;
}

/** What a reservation answered: the record, or why not — with the pots as they were (what the owner is told). */
export type Reserved = { record: PictureRecord } | { refused: "no_points"; freeLeftMicro: bigint; balanceMicro: bigint } | { refused: "site_fuse" };

/**
 * Reserves one picture for the owner message `triggerSeq`, in the caller's transaction, which already holds the run's locks in the
 * project's order (its conversation row, its Agent's row, its own: port-impl.ts `lockRun`) — then here the owner's account
 * (`lockPots`):
 * 1. beside every promise on the owner's pots — every running reply's hold and every other open picture (pool.ts `tool`, class `AB`) —
 *    the quote is reserved whole when it fits, else the last of what they leave (owner's ruling 2026-12-12: while anything is left the
 *    next spend goes through; `reserved_micro` is what was reserved, all `capture` charges); with nothing left, `no_points`, with what is
 *    left of the day's allowance and the balance;
 * 2. the site's money fuse of the site day must have room for its estimated cost (`fuseHasRoom`: read here, taken by `dispatch` when
 *    the request leaves — so a reservation that never leaves spends nothing of it, and a request sent after midnight counts on the day
 *    it was sent: IMG-7) — else `site_fuse`;
 * 3. the record, `reserved` — attempt `n` (1, or the next after one that may be tried again: a redraw).
 * A refusal writes NOTHING (no record: the same message may be tried again). A second reservation of the same attempt violates the
 * key (`image_generations_key`) and throws: the caller reads the record first (`recordFor`), under the same locks.
 */
export async function reserve(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone">,
  o: { ownerId: string; agentId: string; conversationId: string; runId: string; triggerSeq: number; greeting?: boolean; n?: number; subject: string; quote: Quote; fuseMicroUsd: bigint },
  now: Date,
): Promise<Reserved> {
  const { pots } = await lockPots(t, config, o.ownerId, now);
  const parts = await readParts(t, o.ownerId, null, true);
  // Reserved: the quote, or the last of what the pots have left (pool.ts `tool`); refused only when nothing is left.
  const part = tool(pots, parts, { run: pictureKey("new"), cls: "AB", x: o.quote.pointsMicro });
  if (part === null) return { refused: "no_points", freeLeftMicro: pots.A, balanceMicro: pots.B };
  if (!(await fuseHasRoom(t, siteDay(now, config.siteTimezone), o.quote.costMicroUsd, o.fuseMicroUsd))) return { refused: "site_fuse" };
  const { rows } = await t.query<Row>(
    `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, n, requester_id, run_id, state, model, price_version, reserved_micro, subject, greeting)
     values ($1, $2, $3, $4, $10, $1, $5, 'reserved', $6, $7, $8,
             case when exists (select 1 from messages where conversation_id = $3 and seq = $4 and removed_at is not null)
                  then '' else $9 end, $11)
     returning ${COLUMNS()}`,
    [o.ownerId, o.agentId, o.conversationId, o.triggerSeq, o.runId, o.quote.model, o.quote.priceVersion, part.promised.toString(), Array.from(o.subject).slice(0, 30).join(""), o.n ?? 1, o.greeting === true],
  );
  return { record: toRecord(rows[0]!) };
}

/**
 * The pictures record `id` is made from (design 2026-12-09; migration 121 `image_generation_inputs`), in the order the Agent listed
 * them: written in the transaction that reserved the record. Written only while the site has an engine that takes pictures; read by a
 * redraw whatever the engines are now (tools/image.ts: a redraw follows its record).
 */
export async function recordInputs(t: Tx, id: string, attachmentIds: readonly string[]): Promise<void> {
  if (attachmentIds.length === 0) return;
  await t.query("insert into image_generation_inputs (generation_id, position, attachment_id) select $1, o.position, o.id from unnest($2::uuid[]) with ordinality as o (id, position)", [id, [...attachmentIds]]);
}

/** The pictures record `id` was made from, in order; null for one that has since been deleted. None: it was drawn from words. */
export async function inputsOf(q: Queryable, id: string): Promise<Array<string | null>> {
  const { rows } = await q.query<{ attachment_id: string | null }>("select attachment_id from image_generation_inputs where generation_id = $1 order by position", [id]);
  return rows.map((r) => r.attachment_id);
}

/** `reserved` → `dispatched` (the state's step alone; the pipeline's is `dispatch`). False: it is no longer `reserved` (send nothing). */
export async function markDispatched(q: Queryable, id: string): Promise<boolean> {
  const res = await q.query("update image_generations set state = 'dispatched', dispatched_at = now() where id = $1 and state = 'reserved'", [id]);
  return res.rowCount === 1;
}

/**
 * Just before the request leaves, in ONE transaction: the record's row locked, the site's money fuse of the site day the request is
 * sent on (`day`) taken for it at its estimated cost (`takeImageFuse`), and the record `dispatched` — so the fuse counts exactly the
 * requests that left, each on its own day (IMG-7). Whether this one marked 80 % of the day's money first; `fuse`: it would pass the
 * day's money — nothing changed (the caller closes the record `void`: nothing was sent); `gone`: no longer `reserved` (send nothing).
 * Locks the record's row, then the fuse's row; nothing takes them the other way round.
 */
export async function dispatch(db: Pick<Db, "tx">, id: string, o: { day: string; estimate: bigint; fuse: bigint }): Promise<{ at80: boolean } | "fuse" | "gone"> {
  return db.tx(async (t) => {
    const { rows } = await t.query<{ state: PictureState }>("select state from image_generations where id = $1 for update", [id]);
    if (rows[0]?.state !== "reserved") return "gone";
    const taken = await takeImageFuse(t, o.day, o.estimate, o.fuse);
    if (taken === null) return "fuse";
    if (!(await markDispatched(t, id))) throw new Error(`picture ${id}: no longer reserved under its own lock`);
    return taken;
  });
}

/**
 * `dispatched` → `stored`, naming the unlinked attachment row, in the transaction that inserted that row (under the run's locks, the
 * run still running). False: it is no longer `dispatched` (reconciliation closed it): the caller's transaction must roll back.
 */
export async function markStored(t: Tx, id: string, attachmentId: string, outputTokens: number | null = null): Promise<boolean> {
  // (`output_tokens`: the vendor's own count for this picture, when it gave one — what the price is measured from.)
  const res = await t.query("update image_generations set state = 'stored', stored_at = now(), attachment_id = $2, output_tokens = $3 where id = $1 and state = 'dispatched'", [id, attachmentId, outputTokens]);
  return res.rowCount === 1;
}

/**
 * Ends a record without a picture: `void` (reserved, never sent), `refused` / `failed` / `unknown` (dispatched), `discarded` (stored,
 * never posted) — each only from the open state it belongs to. The reservation is released by the state itself; nothing is charged.
 * False: the record was not in that state (already closed, or elsewhere): nothing changes.
 */
export async function closeRecord(q: Queryable, id: string, to: ClosedState, o: { refusalClass?: string } = {}): Promise<boolean> {
  const res = await q.query("update image_generations set state = $2, closed_at = now(), refusal_class = $4 where id = $1 and state = any($3::text[])", [
    id,
    to,
    [...CLOSES[to]],
    to === "refused" ? Array.from(o.refusalClass ?? "").slice(0, 60).join("") || null : null,
  ]);
  return res.rowCount === 1;
}

/** `capture` was asked for a record that is not `stored` (captured already, discarded, or never stored): nothing was charged. */
export class PictureNotStored extends Error {
  constructor(readonly recordId: string) {
    super(`picture ${recordId} is not stored`);
    this.name = "PictureNotStored";
  }
}

/** A locking read waits for any in-flight store to commit or roll back. A plain read can still see `dispatched` in that interval. */
export async function lockRecord(q: Queryable, id: string): Promise<PictureRecord | null> {
  const { rows } = await q.query<Row>(`select ${COLUMNS()} from image_generations where id = $1 for update`, [id]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/**
 * The `stored` record `id`, its row locked for the rest of the transaction, when it names `attachmentId`; null otherwise. What a post
 * asks before it writes a message that carries the picture: from here to the commit nothing else can capture or discard it.
 */
export async function lockStored(t: Tx, id: string, attachmentId: string): Promise<PictureRecord | null> {
  const r = await lockRecord(t, id);
  return r?.state === "stored" && r.attachmentId === attachmentId ? r : null;
}

/**
 * Captures the stored record `id` for message `messageId`, in the transaction that inserted that message (the run's conversation
 * and Agent rows are held by the post): links the attachment to the message, locks the run's row and then the owner's account, and
 * charges exactly `reserved_micro` as the pool charges a covered `AB` part (pool.ts `settle`): the allowance of the site day AT CAPTURE
 * — `now`, or when it is a clock (a post's) the clock read once the owner's account row is locked, so a post that waited for its locks
 * across midnight charges the new day — is in first, what is spare of it beside the old code's open rows; then the balance, which may
 * go below zero. `free_usage` and
 * `balance_ledger` (reason `usage`, no usage record, note `image:<id>`) are written; the record keeps both amounts and is
 * `captured`. Throws `PictureNotStored`, changing nothing, when the record is not `stored`; throws when the attachment was linked
 * already — either way the caller's transaction rolls back, message and all.
 */
export async function capture(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone">,
  id: string,
  messageId: string,
  clock: Date | (() => Date),
): Promise<{ freeMicro: bigint; balanceMicro: bigint }> {
  const record = await lockRecord(t, id);
  if (record === null || record.state !== "stored" || record.attachmentId === null) throw new PictureNotStored(id);
  if (!(await linkAttachment(t, record.attachmentId, messageId))) throw new Error(`picture ${id}: its attachment is already linked`);
  // (Its run's row, locked; with the free allowance the run was admitted under — what the picture was promised stays covered by it
  // when it is captured on a later day with a smaller one, migration 147.)
  const promisedUnder =
    record.runId === null
      ? null
      : ((await t.query<{ under: string | null }>("select free_daily_micro::text as under from agent_runs where id = $1 for update", [record.runId])).rows[0]?.under ?? null);
  // (The account row first, then the clock: `lockPots` locks it again, which a transaction holding it passes at once.)
  if (typeof clock === "function") await lockAccount(t, record.ownerId);
  const now = typeof clock === "function" ? clock() : clock;
  const { pots } = await lockPots(t, config, record.ownerId, now, promisedUnder === null ? null : BigInt(promisedUnder));
  const mine: Part = { run: pictureKey(id), cls: "AB", promised: record.reservedMicro, over: 0n };
  // Everything else promised on the pots: every running reply's hold (this record's own run's too) and every other open picture.
  const others = [...(await readParts(t, record.ownerId, null)), ...(await openPictureParts(t, record.ownerId, id))];
  const s = settlePool(pots, [...others, mine], mine.run, [{ cls: "AB", cost: record.reservedMicro }], () => "forgive");
  if (s.fromA + s.fromB !== record.reservedMicro) throw new Error(`picture ${id}: charged ${s.fromA + s.fromB}, reserved ${record.reservedMicro}`);
  await useFree(t, config, record.ownerId, s.fromA, now);
  if (s.fromB > 0n) await applyLedger(t, record.ownerId, -s.fromB, "usage", `image:${id}`);
  const done = await t.query("update image_generations set state = 'captured', closed_at = now(), free_micro = $2, balance_micro = $3 where id = $1 and state = 'stored'", [
    id,
    s.fromA.toString(),
    s.fromB.toString(),
  ]);
  if (done.rowCount !== 1) throw new PictureNotStored(id);
  return { freeMicro: s.fromA, balanceMicro: s.fromB };
}

/**
 * A run's end, in the transaction that ends it and under its locks (its `finish`, its recovery): every record of run `runId` still
 * open is closed, so that a run that is over holds no reservation — `reserved` → `void` (never sent), `dispatched` → `unknown` (a
 * request still in flight for a reply that has ended: its answer, if one comes, is not stored), `stored` → `discarded` (its reply
 * was not posted with it). Called BEFORE the run is settled. The ids of the unlinked attachment rows of the discarded ones, for the
 * caller to retire once its transaction has committed (`retirePictures`). One statement; a run with no record: nothing.
 */
export async function closeOfRun(t: Tx, runId: string): Promise<string[]> {
  const { rows } = await t.query<{ state: PictureState; attachment_id: string | null }>(
    `update image_generations
        set state = case state when 'reserved' then 'void' when 'dispatched' then 'unknown' else 'discarded' end, closed_at = now()
      where run_id = $1 and state in ('reserved', 'dispatched', 'stored')
      returning state, attachment_id`,
    [runId],
  );
  return rows.flatMap((r) => (r.state === "discarded" && r.attachment_id !== null ? [r.attachment_id] : []));
}

export interface PictureLog {
  error(details: Record<string, unknown>, msg: string): void;
  info?(details: Record<string, unknown>, msg: string): void;
}

/**
 * Retires the unlinked attachment rows `ids` of discarded pictures now, through the blob journal, as the orphan sweep retires one
 * (attachments/store.ts `retireOrphan`): a failure is logged and left to that sweep (a discarded picture's row is an ordinary
 * unsent upload to it). Never throws.
 */
export async function retirePictures(deps: { db: Db; blobs: BlobStore }, ids: readonly string[], log: PictureLog): Promise<void> {
  for (const id of ids) {
    try {
      await retireOrphan(deps, id, { error: (details, msg) => log.error(details, msg) });
    } catch (err) {
      log.error({ err, attachmentId: id }, "picture: a discarded picture's file could not be retired now; the attachment sweep takes it");
    }
  }
}

/**
 * The reconciliation pass (design §10): every open record whose run is no longer running — its process died, its reply ended without
 * it, or older code ran meanwhile and saw none of this — is closed and thereby released: `reserved` → `void` (never sent),
 * `dispatched` → `unknown` (the request left; its outcome is not known, and it is never sent again), `stored` → `discarded` (its file
 * retired). A record of a run still running is left alone: its own reply, end or recovery resolves it. Run at start (after the runs
 * the last process left were recovered, which posts a stored picture where it still may) and with the stale-run sweep while the
 * switch is on. How many of each.
 */
export async function reconcile(deps: { db: Db; blobs: BlobStore }, log: PictureLog): Promise<{ void: number; unknown: number; discarded: number }> {
  const { rows } = await deps.db.query<{ state: PictureState; attachment_id: string | null }>(
    `update image_generations g
        set state = case g.state when 'reserved' then 'void' when 'dispatched' then 'unknown' else 'discarded' end, closed_at = now()
      where g.state in ('reserved', 'dispatched', 'stored')
        and not exists (select 1 from agent_runs r where r.id = g.run_id and r.status = 'running')
      returning g.state, g.attachment_id`,
  );
  const count = (state: PictureState) => rows.filter((r) => r.state === state).length;
  await retirePictures(deps, rows.flatMap((r) => (r.state === "discarded" && r.attachment_id !== null ? [r.attachment_id] : [])), log);
  const out = { void: count("void"), unknown: count("unknown"), discarded: count("discarded") };
  if (out.void + out.unknown + out.discarded > 0) log.info?.({ metric: "image_reconciled", ...out }, "pictures: open records of runs that are gone were closed and released");
  return out;
}

/** How many records are open (start-up: whether a run with the switch off must still resume and reconcile). 0 on a schema without the table. */
export async function openCount(db: Pick<Db, "query">): Promise<number> {
  try {
    const { rows } = await db.query<{ n: number }>("select count(*)::int as n from image_generations where state in ('reserved', 'dispatched', 'stored')");
    return rows[0]?.n ?? 0;
  } catch (err) {
    // 42P01: the table is not there (a schema before 093): nothing can be open.
    if ((err as { code?: string }).code === "42P01") return 0;
    throw err;
  }
}

/**
 * Whether the picture ledger is read — the service's start, every reconciliation after it, and the attachment sweep run by hand
 * (`attachments:sweep`): the switch (`IMAGES.enabled`), or a record an earlier run with the switch on left open (a rollback of the
 * switch keeps capture, recovery, reconciliation and the sweep's care of a stored picture) — and no longer once nothing is open (IMG-16,
 * IMG-8). No statement with the switch on; one count with it off (0 on a schema without the table).
 */
export async function ledgerRead(db: Pick<Db, "query">, config: { images?: Pick<Config["images"], "enabled"> }): Promise<boolean> {
  return ledgerOn(config) || (await openCount(db)) > 0;
}

/**
 * The pictures charged to `ownerId` since `since`, per Agent: how many, and what they cost (the allowance and the balance). Whatever the
 * switch says now (a picture charged before it went off is still the owner's spending: IMG-16); none on a schema without the table
 * (before 093, or after its Down) — asked first, in the caller's snapshot, as one cheap statement (a missing table would abort it).
 */
export async function recentPictures(q: Queryable, ownerId: string, since: Date): Promise<Array<{ agentId: string; pictures: number; pointsMicro: bigint }>> {
  const there = await q.query<{ there: boolean }>("select to_regclass('image_generations') is not null as there");
  if (there.rows[0]?.there !== true) return [];
  const { rows } = await q.query<{ agent_id: string; pictures: number; points: string }>(
    `select agent_id, count(*)::int as pictures, sum(free_micro + balance_micro)::text as points
       from image_generations
      where owner_id = $1 and state = 'captured' and closed_at >= $2
      group by agent_id
      order by sum(free_micro + balance_micro) desc, agent_id`,
    [ownerId, since],
  );
  return rows.map((r) => ({ agentId: r.agent_id, pictures: r.pictures, pointsMicro: BigInt(r.points) }));
}

/**
 * What the captured pictures among attachments `ids` cost, by attachment id (micro-points, the allowance and the balance), and whose
 * Agent drew each: what a reply's `via` says of its picture to that Agent's owner (messages/read.ts). With each, its `subject` and the
 * owner's message it was taken from (`triggerSeq`): a reader that may not see that message is never given its subject (agents/context.ts).
 * `o.originals` (the readers' wire only, never an Agent's context): in the same statement, the picture's original as its attachment row
 * names it (migration 094: `original`, its size and type; null when it has none) — what the wire's `attachment.original` says.
 */
export async function picturesByAttachment(
  q: Queryable,
  ids: readonly string[],
  o: { originals?: boolean } = {},
): Promise<Map<string, { ownerId: string; pointsMicro: bigint; subject: string; triggerSeq: number; original?: { size: number; type: string } | null }>> {
  const out = new Map<string, { ownerId: string; pointsMicro: bigint; subject: string; triggerSeq: number; original?: { size: number; type: string } | null }>();
  if (ids.length === 0) return out;
  const { rows } = await q.query<{ attachment_id: string; owner_id: string; points: string; subject: string; trigger_seq: string; original_size?: string | null; original_mime?: string | null }>(
    o.originals
      ? `select g.attachment_id, g.owner_id, (g.free_micro + g.balance_micro)::text as points, g.subject, g.trigger_seq::text as trigger_seq,
                a.original_size::text as original_size, a.original_mime
           from image_generations g left join attachments a on a.id = g.attachment_id
          where g.attachment_id = any($1::uuid[]) and g.state = 'captured'`
      : "select attachment_id, owner_id, (free_micro + balance_micro)::text as points, subject, trigger_seq::text as trigger_seq from image_generations where attachment_id = any($1::uuid[]) and state = 'captured'",
    [ids],
  );
  for (const r of rows) {
    const picture = { ownerId: r.owner_id, pointsMicro: BigInt(r.points), subject: r.subject, triggerSeq: Number(r.trigger_seq) };
    out.set(r.attachment_id, o.originals ? { ...picture, original: r.original_size != null && r.original_mime ? { size: Number(r.original_size), type: r.original_mime } : null } : picture);
  }
  return out;
}

/**
 * The pictures each reply picture among attachments `ids` was made from (migration 121), for each of `readers`: only those the reader
 * can see now — the picture's message visible to them by the rule every message is read by (`visible`: conversations/store.ts
 * `visibleJoin("r.reader_id")`, the caller's) — in the order the Agent listed them. Keyed `reader|picture attachment` (lower case).
 * One statement; asked only while the site names an engine that takes pictures (messages/read.ts).
 */
export async function inputsSeenBy(q: Queryable, readers: readonly string[], ids: readonly string[], visible: string) {
  // A removal names the message even when the reader only has the drawing, outside the source's history page.
  const out = new Map<string, Array<{ id: string; name: string; seq: number }>>();
  if (ids.length === 0 || readers.length === 0) return out;
  const { rows } = await q.query<{ reader_id: string; picture: string; id: string; name: string; seq: string }>(
    `select r.reader_id, g.attachment_id as picture, a.id, a.name, m.seq::text as seq
       from unnest($1::uuid[]) as r (reader_id)
       cross join image_generations g
       join image_generation_inputs i on i.generation_id = g.id
       join attachments a on a.id = i.attachment_id and a.inline
       join messages m on m.id = a.message_id and m.conversation_id = a.conversation_id and m.removed_at is null
       ${visible}
      where g.attachment_id = any($2::uuid[]) and g.state = 'captured'
      order by i.position`,
    [[...readers], [...ids]],
  );
  for (const r of rows) {
    const key = `${r.reader_id.toLowerCase()}|${r.picture.toLowerCase()}`;
    const list = out.get(key);
    const source = { id: r.id, name: r.name, seq: Number(r.seq) };
    if (list) list.push(source);
    else out.set(key, [source]);
  }
  return out;
}

/** A picture's file as a message body carries it (the wire's five fields). */
export const pictureRef = (a: AttachmentRef): AttachmentRef => ({ id: a.id, name: a.name, size: a.size, inline: true, ...(a.mime ? { mime: a.mime } : {}) });

/**
 * The picture Agent `agentId` drew on its reply `seq` of `conversationId`, as `readerId` reads that conversation now (设为形象, design
 * 2026-12-10 slice 1): the key of the stored file — the attachment's own clean still, never the vendor's original. `no_message`:
 * `readerId` reads no message there at `seq` (the visibility rule of every read, `VISIBLE_JOIN`). `not_drawn`: the message is not a reply
 * of that Agent carrying a picture (`replyPictureOf`, the projection every reader shares: a person's message or picture, a reply with
 * none), or its picture is not recorded as that Agent's captured drawing on that very message (another Agent's, or no record).
 */
export async function drawingOnMessage(q: Queryable, o: { readerId: string; agentId: string; conversationId: string; seq: number }): Promise<{ key: string } | "no_message" | "not_drawn"> {
  const { rows } = await q.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m ${VISIBLE_JOIN} where m.conversation_id = $2 and m.seq = $3`, [o.readerId, o.conversationId, o.seq]);
  if (!rows[0]) return "no_message";
  const message = toStored(rows[0]);
  const picture = message.kind === "text" && message.senderId === o.agentId ? replyPictureOf(message.body) : null;
  // (An id that is no uuid names no attachment: no writer stores one, and a malformed body never fails a read.)
  const id = picture === null ? null : uuidParam.safeParse(picture.id);
  if (!id?.success) return "not_drawn";
  const drawn = await q.query<{ blob_key: string }>(
    `select a.blob_key
       from image_generations g
       join attachments a on a.id = g.attachment_id
      where g.attachment_id = $1 and g.agent_id = $2 and g.conversation_id = $3 and g.state = 'captured'
        and a.message_id = $4 and a.conversation_id = $3 and a.uploader_id = $2 and a.inline`,
    [id.data, o.agentId, o.conversationId, message.id],
  );
  return drawn.rows[0] ? { key: drawn.rows[0].blob_key } : "not_drawn";
}
