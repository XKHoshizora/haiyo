import type { FastifyBaseLogger } from "fastify";
import { dateWords, personZone, UNKNOWN_ZONE } from "../../accounts/zone.ts";
import { SWEEP_EVERY_MS } from "./sweep.ts";
import { lockConversation } from "../../conversations/store.ts";
import { blockedEitherWay } from "../../social/relations.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import { AppError, notFound } from "../../errors.ts";
import { lockAgent } from "../store.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import type { ReceiptTarget } from "../../messages/read.ts";
import { queueRun, RUN_COLUMNS, toWireRun, type Announced, type Askers, type Caller, type RunRow, type TriggeredBy } from "../runs.ts";
import {
  parseStanding,
  partition,
  standingOf,
  writeAsks,
  type Ask,
  type AskKind,
  type ErrandTuple,
  type ExternalSeam,
  type ExternalStanding,
  type RetryClaim,
  type WaitingCall,
  type WaitingNotice,
  type WaitingResult,
  type WithStanding,
} from "./authority.ts";

/**
 * 留言 — a call to an external Agent that will not run automatically (external Agents design 2026-12-01, revision 4, §2.6, §2.3, §8.3,
 * §8.4; tasks S4 and S4R). runs.ts hands it over through the seam (`ExternalSeam.leaveWaiting`) once THE evaluator (authority.ts
 * `partition`) has let it not run; it is KEPT here, never refused for that and never lost:
 * - its owner is told at once, by the site itself (no model call): a notice of the Agent's inbox stored in the same transaction, in the
 *   exact copy, and a push at the owner’s chosen detail after commit (`ExternalSeam.pushAfterCommit` → push/notify.ts `waitingLeft`) — one per sender and
 *   Agent per 10 minutes; past six pushed an hour, the fold line, not pushed;
 * - its sender reads ONE neutral receipt (`receiptsFor`), the same whatever the owner's device state or billing;
 * - the owner releases it (让它处理 / 全部让它处理 / a schedule tick: `releaseWaiting`, `releaseAllNow`) — exactly the calls named, by id,
 *   that still wait —, or ignores it (`dismissWaiting`); a release is refused in a reduced form (仅主人, unconfined: 409 `owner_only`);
 * - unreleased, it expires seven days after it arrived, or when its errand stops listening (`expireWaiting`), and its sender reads so.
 *
 * THE UNIT IS THE CALL (S4R): migration 101's `external_waiting` keeps one row per call — its identity, its errand tuple and its expiry
 * fixed when it is kept (the table refuses any change of them, and any renewal), its state moving forward only: waiting → released |
 * dismissed | expired; released → converted (its run did not post: a SUCCESSOR row waits in its place under a new id, so no press ever
 * names it twice) or expired (its run not made yet and its errand ended). What the owner sees as a group — a sender in a place — is
 * computed when the list is read (`listWaiting`); it has no identity. A press names call ids; nothing is merged, split or reopened.
 *
 * Authority is never re-derived here: a release writes its rows through THE writer (authority.ts `writeAsks`, kind `owner_release` /
 * `owner_schedule`), and 101's trigger binds each such row to one released call of its run.
 */

/**
 * A call expires this many days after it arrived (§2.4's table; the sender's line says "7 天"). 101's insert trigger derives the expiry
 * from the arrival with this number, and neither ever changes (R8).
 */
export const WAITING_DAYS = 7;
/** A run made by a release asks at most this many of its calls, the newest (§2.6 Overflow; the others are in the history it is shown). */
export const ITEM_CALLS = 20;
/**
 * The far fuse (§2.6 Overflow: "at 200 open items per Agent a new item is not made"), EXT-22: a fresh call that would open a NEW item — a
 * sender in a place, as the owner's list groups them — is not kept while the Agent has this many open items; one that joins an open item
 * is kept until the Agent holds this many waiting calls (the far bound on rows the fuse always was). So one sender's many calls never shut
 * out another sender. Not a product rule: it says so when it trips.
 */
export const WAITING_FUSE = 200;
/** The owner's own envelope carries the newest this many groups (§2.6 「今天谁找过我？」: newest 20). The owner's list carries every open one. */
export const ENVELOPE_ITEMS = 20;
/** The owner's notices: at most one per sender and Agent in this many minutes… */
export const NOTICE_SENDER_QUIET_MINUTES = 10;
/** …and this many pushed per Agent in an hour; past them the notice is the fold line, not pushed (design revision 3 §2.6, carried). */
export const NOTICE_AGENT_PER_HOUR = 6;

/** The lines that carry a rule (§8.3), verbatim. System wording, in no Agent's voice. */
export const WAITING_COPY = {
  /** The sender, any 留言. */
  receipt: (agent: string, owner: string): string => `${agent} 暂时不能自动回复，已告诉 ${owner}。`,
  /** The sender, a call that expired unreleased. */
  expired: (owner: string, agent: string): string => `${owner} 7 天内没有处理这条留言，${agent} 不会回复它了。`,
  /**
   * The sender, an errand's call that expired because its errand stopped listening or ended (before 7 days). NOT in the design's copy
   * table (the expired line says "7 天", which would be false here): a proposed line, flagged in the S4 report for the owner's wording.
   */
  expiredErrand: (agent: string): string => `这次托办已经结束，${agent} 不会回复这条留言了。`,
  /** The owner (notice + push), a 留言 outside a group. */
  notice: (sender: string, agent: string): string => `${sender} 给 你的 ${agent} 留了言`,
  /** The owner, a 留言 in a group. */
  noticeGroup: (sender: string, group: string, agent: string): string => `${sender} 在「${group}」里找 你的 ${agent}`,
  /** The owner, past `NOTICE_AGENT_PER_HOUR` pushed notices of one Agent in an hour: the fold line. */
  noticeFold: (n: number, agent: string): string => `${n} 人给 你的 ${agent} 留了言`,
  /**
   * The owner, a reduced form (§4.5's 仅主人 line, "page and each 留言"); shown for `unconfined` too, which answers as 仅主人. The Agent
   * by its name where §4.5 wrote 「它」 (review #32), as the web's `EXTERNAL_COPY.ownerOnly`.
   */
  ownerOnly: (agent: string): string => `暂时只回复主人：还没能确认 ${agent} 不会读到你电脑上的私人设置。`,
} as const;

/** What a deleted or unknown principal is called in a line (as conversations/system.ts `renderNotice` does). */
const SOMEONE = "某人";

type CallState = "waiting" | "released" | "dismissed" | "expired" | "converted" | "answered";
interface CallRow {
  id: string;
  agent_id: string;
  owner_id: string;
  conversation_id: string;
  seq: string;
  caller_id: string | null;
  lane: "own" | "others";
  via: TriggeredBy;
  askers: string[] | null;
  errand_id: string | null;
  errand_step: ErrandStep | null;
  errand_report: ReportKind | null;
  errand_turn: number | null;
  errand_revision: number | null;
  state: CallState;
  run_id: string | null;
  root_call_id: string;
}
const CALL_COLUMNS = `c.id, c.agent_id, c.owner_id, c.conversation_id, c.seq::text as seq, c.caller_id, c.lane, c.via, c.askers, c.errand_id, c.errand_step,
  c.errand_report, c.errand_turn, c.errand_revision, c.state, c.run_id, c.root_call_id`;
/** The columns a successor copies from the released call it stands in for: every one but its id, state and what happened to it. */
const SAME_CALL = `agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, errand_id, errand_step, errand_report,
  errand_turn, errand_revision, arrived_at, expires_at`;

const errandOf = (r: Pick<CallRow, "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision">): ErrandTuple | null =>
  r.errand_id === null ? null : { id: r.errand_id, step: r.errand_step!, report: r.errand_report, turn: r.errand_turn, revision: r.errand_revision };
/** A run's identity (one caller, one lane, one errand turn, one place): calls of one identity can be one run. */
const identityOf = (c: CallRow): string =>
  JSON.stringify([c.conversation_id, c.caller_id, c.lane, c.errand_id, c.errand_step, c.errand_report, c.errand_turn, c.errand_revision]);

/**
 * Who reads each call's receipt: its caller — or, when the caller is the Agent's owner (an errand's late report owed to the owner's
 * external Agent, the owner's own Agent's relay) or nobody, the person who wrote the message (an Agent's message: its owner).
 */
async function receiptTargets(t: Tx, call: WaitingCall, seqs: readonly number[]): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  if (call.caller.id !== null && call.caller.id !== call.agent.ownerId) {
    for (const s of seqs) out.set(s, call.caller.id);
    return out;
  }
  const { rows } = await t.query<{ seq: string; person: string }>(
    `select m.seq::text as seq, coalesce(p.owner_id, p.id) as person
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.seq = any($2::bigint[])`,
    [call.conversationId, [...seqs]],
  );
  for (const r of rows) out.set(Number(r.seq), r.person);
  for (const s of seqs) if (!out.has(s)) out.set(s, null);
  return out;
}

/**
 * Released calls `ids` whose run did not post (failed, stopped, cancelled, or their rows left it at its offer): each gets a SUCCESSOR —
 * the same call (identity, errand tuple, arrival, expiry: 101 checks it) under a new id, waiting — and becomes `converted`. A press that
 * named the old id finds it spent: one press makes one run; another needs the owner to press what they are shown now (重试). Never twice
 * for one call.
 * ONE LINEAGE, ONE LIVE ROW (fix round 1, R1): the predecessor is retired in the ONE statement that inserts its successor (the retired
 * rows ARE the insert's source: a row not retired gets no successor, a row retired always gets one — 101 checks both); nothing is
 * deduplicated by message, so another call of the same message never suppresses it. The successors' ids, in their predecessors' order.
 */
async function succeed(t: Tx, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await t.query<ErrandCallRow>(
    `with retired as (
       update external_waiting c set state = 'converted' where c.id = any($1::uuid[]) and c.state = 'released' returning c.*)
     insert into external_waiting (${SAME_CALL}, retry_of)
     select ${SAME_CALL}, id from retired order by id
     returning ${ERRAND_CALL_COLUMNS}`,
    [[...ids]],
  );
  await errandCallsSettled(t, rows, "waiting");
  return rows.map((r) => r.id);
}

/**
 * THE SEAM'S `leaveWaiting` (§2.6), in the send's transaction (or the offer's, for a run's rows that may not run): `call` kept, one row
 * per seq, each expiring seven days from now.
 * - A converted call whose seq is a RELEASED call of the run it left at the offer (the form dropped meanwhile): that call gets its
 *   successor (`succeed`) — the same call, never a second one.
 * - A fresh call that would open a new item past `WAITING_FUSE` open items is not kept (EXT-22; an append to an open item always is,
 *   review B5): `too_often` (runs.ts tells the sender as for an in-site call
 *   over `DEFERRED_PER_PAIR`), and the fuse says so (a WARN line, no person in it). A person's mention holds the Agent's row (`lockAgent`);
 *   an Agent's relay does not (the fuse is a far bound, not a count kept exact). A converted call was accepted already: it is always kept.
 * - The owner's notices are NOT decided here (T4): one due per distinct sender of the calls kept, returned for `storeNotices` after commit.
 * - This takes no Agent row: it runs under whatever its caller holds (accounts too) and asks for nothing that a holder of the Agent's row
 *   may wait on (re-review 2 #5).
 */
export async function leaveWaiting(t: Tx, call: WaitingCall, log: Pick<FastifyBaseLogger, "warn">): Promise<WaitingResult> {
  if (call.seqs.length === 0) throw new Error("external: a 留言 of no call");
  if (call.caller.lane === "proactive") throw new Error("external: a reply nobody asked for is never a 留言");
  let seqs = [...new Set(call.seqs)].sort((a, b) => a - b);
  // (Review BLOCK 5) The receipts a converted call changes under a message its sender already has, by sender: pushed after commit.
  const changed = new Map<string, number[]>();
  const receiptOf = (to: string | null, seq: number): void => {
    if (call.converted && to !== null) changed.set(to, [...(changed.get(to) ?? []), seq]);
  };
  const withReceipts = (notices: WaitingNotice[]): WaitingNotice[] => [
    ...notices.map((n) => (n.senderId !== null && changed.has(n.senderId) ? { ...n, receipts: changed.get(n.senderId)! } : n)),
    ...[...changed]
      .filter(([to]) => !notices.some((n) => n.senderId === to))
      .map(([to, seqs]): WaitingNotice => ({ ownerId: call.agent.ownerId, agentId: call.agent.id, conversationId: call.conversationId, senderId: to, receipts: seqs, receiptOnly: true })),
  ];
  if (call.converted) {
    const left = await t.query<{ id: string; seq: string; receipt_to: string | null }>(
      `select c.id, c.seq::text as seq, c.receipt_to from external_waiting c
        where c.agent_id = $1 and c.conversation_id = $2 and c.seq = any($3::bigint[]) and c.state = 'released' and c.run_id is not null
          and exists (select 1 from external_run_asks_left l where l.run_id = c.run_id and l.seq = c.seq)
        order by c.id for update`,
      [call.agent.id, call.conversationId, seqs],
    );
    await succeed(
      t,
      left.rows.map((r) => r.id),
    );
    for (const r of left.rows) receiptOf(r.receipt_to, Number(r.seq));
    const done = new Set(left.rows.map((r) => Number(r.seq)));
    seqs = seqs.filter((s) => !done.has(s));
    if (seqs.length === 0) return { outcome: "kept", notices: withReceipts([]) };
  }
  const to = await receiptTargets(t, call, seqs);
  if (!call.converted) {
    // EXT-22, review B5: the fuse bounds open ITEMS (`WAITING_FUSE`), and applies only to a call that OPENS one — an append to an open item
    // is always kept (the design: 200 open items; within an item, a release asks its newest `ITEM_CALLS`). The waiting calls are counted
    // for the WARN line only.
    const { rows } = await t.query<{ items: number; calls: number; opens: boolean }>(
      `with w as (select conversation_id, receipt_to from external_waiting where agent_id = $1 and state = 'waiting')
       select (select count(*) from (select distinct conversation_id, receipt_to from w) i)::int as items, (select count(*) from w)::int as calls,
              exists (select 1 from unnest($3::uuid[]) as x (reader)
                       where not exists (select 1 from w where w.conversation_id = $2 and w.receipt_to is not distinct from x.reader)) as opens`,
      [call.agent.id, call.conversationId, [...new Set(seqs.map((s) => to.get(s) ?? null))]],
    );
    const { items, calls, opens } = rows[0]!;
    if (opens && items >= WAITING_FUSE) {
      log.warn({ metric: "external_waiting_fuse", items, waiting: calls }, "external Agents: an Agent's 留言 reached the far fuse (not a product rule): a new one was refused too_often");
      return { outcome: "too_often" };
    }
  }
  const e = call.errand;
  const made = await t.query<ErrandCallRow & { receipt_to: string | null }>(
    `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted,
                                   errand_id, errand_step, errand_report, errand_turn, errand_revision)
     select $1, $2, $3, x.seq, $4, $5, $6, $7::uuid[], x.receipt_to, $8, $9, $10, $11, $12, $13
       from unnest($14::bigint[], $15::uuid[]) with ordinality as x (seq, receipt_to, n)
      where not exists (select 1 from external_waiting o
                         where o.agent_id = $1 and o.conversation_id = $3 and o.seq = x.seq and o.state = 'waiting'
                           and o.caller_id is not distinct from $4::uuid and o.lane = $5::text and o.errand_id is not distinct from $9::uuid
                           and o.errand_step is not distinct from $10::text and o.errand_report is not distinct from $11::text
                           and o.errand_turn is not distinct from $12::smallint and o.errand_revision is not distinct from $13::int)
      order by x.n
     returning receipt_to, ${ERRAND_CALL_COLUMNS}`,
    [
      call.agent.id,
      call.agent.ownerId,
      call.conversationId,
      call.caller.id,
      call.caller.lane,
      call.triggeredBy,
      call.askers === null ? null : [...call.askers],
      call.converted,
      e?.id ?? null,
      e?.step ?? null,
      e?.report ?? null,
      e?.turn ?? null,
      e?.revision ?? null,
      seqs,
      seqs.map((s) => to.get(s) ?? null),
    ],
  );
  await errandCallsSettled(t, made.rows, "waiting");
  for (const r of made.rows) receiptOf(r.receipt_to, Number(r.seq));
  // T4 (S4R fix round 2): the owner's notices are NOT decided here — this transaction (a send's, a relay's, an offer's) may hold accounts,
  // and deciding them takes the Agent's row. One due per distinct sender of the calls kept, decided after commit (`storeNotices`).
  return {
    outcome: "kept",
    notices: withReceipts(
      [...new Set(made.rows.map((r) => r.receipt_to))].map((senderId) => ({ ownerId: call.agent.ownerId, agentId: call.agent.id, conversationId: call.conversationId, senderId })),
    ),
  };
}

/** A stored notice, as the notifier pushes it (push/notify.ts `Notifier.waitingLeft`): its `external_waiting_notices` row. */
export interface StoredNotice {
  ownerId: string;
  agentId: string;
  noticeId: string;
}

/**
 * The owner's notices `due` (`leaveWaiting`'s), decided and stored in a transaction OF THEIR OWN, after the send's commit (S4R fix round 2,
 * T4). THE LOCK ORDER of a notice — the service's (agents/store.ts `lockAgent`: conversation keys → agents → …), nothing held before it:
 * (1) the notices' conversations `for key share`, ascending id (what their rows point at); (2) the Agents' rows `for update`, ascending
 * id — R7: the one lock two notices of one Agent meet on, so they are serialised per Agent; (3) the principals they point at (owner,
 * Agent, sender) `for key share`, ascending id; then each due decided (`noticeOf`) by the clock read after those locks. Nothing here waits
 * on an account, and no transaction holding accounts ever waits on this one's Agent row: the send that kept the calls has committed.
 * What was stored and is to be pushed (not the fold line).
 */
export async function storeNotices(t: Tx, due: readonly WaitingNotice[]): Promise<StoredNotice[]> {
  if (due.length === 0) return [];
  const sorted = <T>(xs: Iterable<T>): T[] => [...new Set(xs)].sort();
  await t.query("select id from conversations where id = any($1::uuid[]) order by id for key share", [sorted(due.map((d) => d.conversationId))]);
  await t.query("select principal_id from agents where principal_id = any($1::uuid[]) order by principal_id for update", [sorted(due.map((d) => d.agentId))]);
  const principals = sorted(due.flatMap((d) => [d.ownerId, d.agentId, d.senderId]).filter((x): x is string => x !== null));
  await t.query("select id from principals where id = any($1::uuid[]) order by id for key share", [principals]);
  const out: StoredNotice[] = [];
  for (const d of due) {
    const one = await noticeOf(t, { id: d.agentId, ownerId: d.ownerId }, d.conversationId, d.senderId);
    if (one !== null) out.push(one);
  }
  return out;
}

/**
 * The owner's notice of a 留言 of `sender` (§8.3 "Owner (notice + push)"), of the Agent's INBOX: stored now in the exact copy — who,
 * where (a group's name), the Agent — unless this sender has a notice of this Agent in the last `NOTICE_SENDER_QUIET_MINUTES` (one per
 * sender per window: a burst is one notice, a call after the window is news). Pushed (returned) unless `NOTICE_AGENT_PER_HOUR` notices of
 * this Agent were pushed in the last hour: then it is the fold line, not pushed. Names as they are now. The caller holds the Agent's row
 * (`storeNotices`); every window is measured by the clock now (`clock_timestamp()`, after that lock — never the transaction's start).
 */
async function noticeOf(t: Tx, agent: { id: string; ownerId: string }, conversationId: string, sender: string | null): Promise<StoredNotice | null> {
  const { rows } = await t.query<{ recent: boolean; sender_name: string | null; agent_name: string | null; type: string; title: string | null; hour: number; senders: number }>(
    `select exists (select 1 from external_waiting_notices n where n.agent_id = $1 and n.sender_id is not distinct from $3::uuid
                      and n.created_at > clock_timestamp() - interval '${NOTICE_SENDER_QUIET_MINUTES} minutes') as recent,
            (select display_name from principals where id = $3::uuid) as sender_name, (select display_name from principals where id = $1) as agent_name,
            cv.type, cv.title,
            (select count(*)::int from external_waiting_notices n where n.agent_id = $1 and n.pushed and n.created_at > clock_timestamp() - interval '1 hour') as hour,
            (select count(distinct coalesce(n.sender_id::text, ''))::int from external_waiting_notices n
              where n.agent_id = $1 and n.created_at > clock_timestamp() - interval '1 hour' and n.sender_id is distinct from $3::uuid) + 1 as senders
       from conversations cv where cv.id = $2
        -- (Only while the Agent is still there and a call of this sender still waits for it there: a notice decided after a departure or
        -- an ending reads no title, a renamed group's included, and tells the owner of nothing.)
        and exists (select 1 from memberships sm where sm.conversation_id = cv.id and sm.principal_id = $1 and sm.left_seq is null)
        and exists (select 1 from external_waiting ew where ew.agent_id = $1 and ew.conversation_id = cv.id and ew.state = 'waiting'
                      and ew.receipt_to is not distinct from $3::uuid)`,
    [agent.id, conversationId, sender],
  );
  const r = rows[0];
  if (r === undefined) return null;
  if (r.recent) return null;
  const name = r.agent_name ?? SOMEONE;
  const who = r.sender_name ?? SOMEONE;
  const folded = r.hour >= NOTICE_AGENT_PER_HOUR;
  const text = folded ? WAITING_COPY.noticeFold(r.senders, name) : r.type === "group" ? WAITING_COPY.noticeGroup(who, r.title ?? "", name) : WAITING_COPY.notice(who, name);
  const stored = await t.query<{ id: string }>(
    "insert into external_waiting_notices (owner_id, agent_id, sender_id, conversation_id, text, pushed) values ($1, $2, $3, $4, $5, $6) returning id",
    [agent.ownerId, agent.id, sender, conversationId, text, !folded],
  );
  return folded ? null : { ownerId: agent.ownerId, agentId: agent.id, noticeId: stored.rows[0]!.id };
}

/**
 * THE SEAM'S `appendsLastMinute` (§2.6 "calledLastMinute counts appends"): the calls `callerId` made in the last minute that were kept as
 * a 留言 on someone else's Agent — as runs.ts `calledLastMinute` counts runs (lane not `own`) — leaving out the `converted` ones (counted
 * when they were made) and successors (the same call again).
 */
export async function appendsLastMinute(t: Tx, callerId: string): Promise<number> {
  const { rows } = await t.query<{ n: number }>(
    `select count(*)::int as n from external_waiting
      where caller_id = $1 and lane <> 'own' and not converted and retry_of is null and arrived_at > now() - interval '1 minute'`,
    [callerId],
  );
  return rows[0]!.n;
}

/** The notifier's part the seam pushes through (push/notify.ts `Notifier.waitingLeft`), and the realtime part a changed receipt goes by. */
export interface WaitingPush {
  waitingLeft(notice: StoredNotice): void;
  /**
   * (Wiring EI-9) A call's receipt changed after commit (it expired): the caller's own message at `seq` pushed to them again, rendered for
   * them (messages/read.ts gives `receipts` to its receipt's reader alone) — the wiring passes sync/hub.ts `pushRefused(conversationId,
   * readerId, seq)`. Ids and a seq only. Absent: nothing is pushed (the caller reads it at their next load, as before).
   */
  receipt?(target: ReceiptTarget): void;
}

/** The seam `createWaitingSeam` makes: the external seam and what the 留言 sweep pushes through after its commit (EI-9). */
export interface WaitingSeam extends ExternalSeam {
  /** Each changed receipt pushed once to its reader; a push that fails is logged as a code, never thrown. */
  pushReceipts(targets: readonly ReceiptTarget[]): void;
}
const isWaitingSeam = (seam: ExternalSeam | undefined): seam is WaitingSeam => seam !== undefined && typeof (seam as Partial<WaitingSeam>).pushReceipts === "function";

/**
 * The external seam with S4's members (§2.6), around S1's standing expression (`standingSql`): what whoever wires the seam (S1/S8)
 * passes as `config.external`, and whose `pushAfterCommit` they pass to runs.ts `actOnTriggered`. `pushAfterCommit` decides and stores
 * the notices due in their own transaction (`storeNotices`, on `db`), then pushes what was stored; a failure is logged, never thrown (the
 * calls are kept and listed whatever becomes of their notice).
 */
export function createWaitingSeam(standingSql: ExternalSeam["standingSql"], deps: { push: WaitingPush; log: Pick<FastifyBaseLogger, "warn">; db: Db }): WaitingSeam {
  const pushReceipts = (targets: readonly ReceiptTarget[]): void => {
    for (const target of targets) {
      try {
        deps.push.receipt?.(target);
      } catch {
        deps.log.warn({ metric: "external_receipt_push_failed" }, "external Agents: a 留言's changed receipt was not pushed; its sender reads it at their next load");
      }
    }
  };
  return {
    pushReceipts,
    standingSql,
    leaveWaiting: (t, call) => leaveWaiting(t, call, deps.log),
    appendsLastMinute,
    claimForRetry,
    retryLineage,
    pushAfterCommit: async (notices) => {
      if (notices.length === 0) return;
      // (Review BLOCK 5) A call that became a 留言 under a message its sender already has: that message, carrying the receipt now, pushed
      // to them at once — whatever becomes of the owner's notice.
      pushReceipts(notices.flatMap((n) => (n.senderId === null ? [] : (n.receipts ?? []).map((seq) => ({ conversationId: n.conversationId, readerId: n.senderId!, seq })))));
      const due = notices.filter((n) => n.receiptOnly !== true);
      if (due.length === 0) return;
      try {
        for (const n of await deps.db.tx((t) => storeNotices(t, due))) deps.push.waitingLeft(n);
      } catch {
        // A driver's error can repeat part of the row, including the notice. Count only the failure.
        deps.log.warn({ metric: "external_waiting_notice_failed" }, "external Agents: the owner's notice of a 留言 was not stored after commit");
      }
    },
  };
}

/** The standing of Agent `agentId` now, by the seam's expression (one statement); null without a seam or for an in-site Agent. */
export async function standingNow(q: Queryable, seam: ExternalSeam | undefined, agentId: string): Promise<ExternalStanding | null> {
  if (seam === undefined) return null;
  const { rows } = await q.query<{ s: unknown }>(`select ${seam.standingSql("$1::uuid")} as s`, [agentId]);
  return parseStanding(rows[0]?.s ?? null);
}

/** The owner's act that releases: 让它处理 / 全部让它处理 (`release`), or a schedule tick (`schedule`). */
export type ReleaseAct = "release" | "schedule";
/**
 * What became of each call named: `queued` (its run made), `pending` (released; its run is made once the Agent's run there now ends:
 * `startPendingIn`), `dismissed`, `expired` (its seven days or its errand ended, by the clock read after the locks), `gone` (not waiting
 * — released already, ignored, expired, converted — or not this Agent's).
 */
export type CallOutcome = "queued" | "pending" | "gone" | "expired" | "dismissed";
export interface CallResult {
  id: string;
  outcome: CallOutcome;
  runId: string | null;
}

/** Whether errand `errandId` still listens (drafting, open, or done while `listening_until` is ahead), by the clock now. */
const ERRAND_LIVE = (e: string): string =>
  `exists (select 1 from errands e where e.id = ${e} and (e.state in ('drafting', 'open') or (e.state = 'done' and e.listening_until > clock_timestamp())))`;

/**
 * THE LOCK ORDER of an owner's act on calls `ids` of Agent `agentId`: (1) the calls' conversations, ascending id; (2) the Agent's row
 * (`lockAgent`); the caller decides owner, deletion, pause and form here. Returns the Agent's row.
 */
async function lockForAct(t: Tx, agentId: string, ids: readonly string[]) {
  const convs = await t.query<{ conversation_id: string }>(
    "select distinct conversation_id from external_waiting where id = any($1::uuid[]) and agent_id = $2 order by conversation_id",
    [[...ids], agentId],
  );
  for (const c of convs.rows) await lockConversation(t, c.conversation_id);
  return lockAgent(t, agentId, convs.rows[0]?.conversation_id);
}

type LockedCall = CallRow & { typed: boolean; lapsed: boolean; ended: boolean; blocked: boolean; release_act: ReleaseAct | "retry" | null };

/**
 * THE ROWS A RELEASE REACHES THROUGH FOREIGN KEYS, locked before the clock is read (S4R fix round 1, R5), in one stated order: (a) the
 * errands rows of the errand calls, `for no key update`, by id (an errand's ending holds its row: the liveness read after it is the
 * truth); (b) the principals rows the release's writes point at — the owner and the Agent (`external_releases`, `agent_runs`) and each
 * caller (`agent_runs.caller_id`) — `for key share`, by id (an avatar update holds the owner's row: an insert's foreign key would wait
 * on it AFTER the decision). Every later insert's key check then finds its row held already: nothing waits after the clock.
 */
async function lockReached(t: Tx, errandIds: readonly (string | null)[], principalIds: readonly (string | null)[]): Promise<void> {
  const errands = [...new Set(errandIds.filter((x): x is string => x !== null))];
  if (errands.length > 0) await t.query("select id from errands where id = any($1::uuid[]) order by id for no key update", [errands]);
  const principals = [...new Set(principalIds.filter((x): x is string => x !== null))];
  if (principals.length > 0) await t.query("select id from principals where id = any($1::uuid[]) order by id for key share", [principals]);
}

/**
 * (3) the named calls of the owner's Agent, `for update`, one statement in id order; (4) the rows reached through foreign keys
 * (`lockReached`: errands, then principals); (5) only then the clock, in a statement of its own: whether each call's seven days are
 * over (`lapsed`) and its errand no longer listens (`ended`). Nothing after waits on a row the decision depends on.
 */
async function lockCalls(t: Tx, agentId: string, ownerId: string, ids: readonly string[]): Promise<Map<string, LockedCall>> {
  const { rows } = await t.query<CallRow & { typed: boolean; release_act: LockedCall["release_act"] }>(
    `select ${CALL_COLUMNS}, exists(select 1 from messages m where m.conversation_id=c.conversation_id and m.seq=c.seq
                       and m.sender_id=c.caller_id and m.kind in ('text','file')) as typed, (select rl.act from external_releases rl where rl.id = c.release_id) as release_act
       from external_waiting c where c.id = any($1::uuid[]) and c.agent_id = $2 and c.owner_id = $3 order by c.id for update of c`,
    [[...ids], agentId, ownerId],
  );
  await lockReached(
    t,
    rows.map((r) => r.errand_id),
    [ownerId, agentId, ...rows.map((r) => r.caller_id)],
  );
  const clock = await t.query<{ id: string; lapsed: boolean; ended: boolean; blocked: boolean }>(
    `select c.id, c.expires_at <= clock_timestamp() as lapsed, (c.errand_id is not null and not ${ERRAND_LIVE("c.errand_id")}) as ended,
            (${blockedEitherWay("c.receipt_to", "c.agent_id, c.owner_id")}
              or (c.caller_id is not null and ${blockedEitherWay("c.caller_id", "c.agent_id, c.owner_id")})) as blocked
       from external_waiting c where c.id = any($1::uuid[])`,
    [rows.map((r) => r.id)],
  );
  const read = new Map(clock.rows.map((r) => [r.id, r]));
  return new Map(rows.map((r) => [r.id, { ...r, lapsed: read.get(r.id)!.lapsed, ended: read.get(r.id)!.ended, blocked: read.get(r.id)!.blocked }]));
}

/**
 * What a path asks THE CLAIM for (`claimCalls`): a call by its LINEAGE (`root`: the first row of the call, `root_call_id` — its CURRENT
 * live row is found, however many successors deep), or, for a press, by the id the owner was shown (`id`: that row must be the
 * lineage's live row itself; a spent id is `gone`).
 */
export type ClaimKey = { root: string } | { id: string };
/**
 * Who claims: a press or a tick (`release` / `schedule`: a WAITING row, released by that act), the owner's 重试 (`retry`: a waiting row,
 * released by the act `retry`, or one released with no run yet), the pending start (`pending`: a row released with no run yet, of the
 * act that released it).
 */
export type ClaimAct = ReleaseAct | "retry" | "pending";
/**
 * What became of each key: `claimed` (its live row is now released with no run — for the run its caller makes next in the same
 * transaction, or pending), `gone` (no live row of it in the state this act takes, or not this owner's Agent's, or a block now stands
 * either way between its person and the Agent or its owner — then it is set aside, `endWaitingWhere`), `expired` (its seven
 * days or its errand ended, by the clock read after the locks: expired now), `held` (the standing now lets that act's row not run: the
 * form; left as it was).
 */
export type ClaimOutcome = "claimed" | "gone" | "expired" | "held";
/** A claimed call: its row (released, no run yet) and the act that released it. */
export type ClaimedCall = CallRow & { act: ReleaseAct | "retry"; signer: string };

/** The kind of row an act writes (what THE evaluator decides a call under). */
const KIND_OF: Record<ReleaseAct | "retry", AskKind> = { release: "owner_release", schedule: "owner_schedule", retry: "owner_retry" };

/**
 * THE CLAIM (S4R fix round 2, T1) — THE LINEAGE'S CURRENT LIVE ROW IS THE ONLY TOKEN FOR ANSWERING A CALL THAT HAS EVER WAITED. Every
 * path that puts such a call into a run — the owner's release and the schedule's tick (`releaseWaiting`), the pending start
 * (`startPendingIn`), the owner's 重试 of a failed run (`claimForRetry`, through the seam: runs.ts `retryExternal`) — goes through this one
 * function, per call (never per run). The caller holds the calls' conversations and the Agent's row (the lock order's steps 1–2) and
 * passes `standing`, read under that row. Then, for each key:
 * (3) its lineage's CURRENT live row (waiting, or released), `for update`, one statement in id order — a key's lineage lies in one
 *     conversation, whose row the caller holds, so no successor is made meanwhile;
 * (4) the rows its writes reach (`lockReached`: errands, then principals); (5) only then the clock (`lockCalls`);
 * — and decides: the state `act` takes (`release`/`schedule`: waiting; `retry`: waiting or released with no run; `pending`: released
 * with no run), else `gone`; lapsed or its errand ended → `expired` (written now); the standing now lets the act's row not run
 * (`partition`: the form) → `held`; else `claimed` — a waiting row released by ONE act of this owner's (`act`, recorded in
 * `external_releases`), a pending one kept as it is. A claimed row is released with no run: its caller makes it part of exactly one run
 * (`takeInto`, or `startGroup`) in the same transaction, or leaves it pending. Nothing else ever releases a call or gives it a run.
 */
export async function claimCalls(
  t: Tx,
  agent: { id: string; ownerId: string },
  standing: ExternalStanding,
  keys: readonly ClaimKey[],
  act: ClaimAct,
): Promise<{ outcomes: ClaimOutcome[]; claimed: ClaimedCall[] }> {
  const named = keys.flatMap((k) => ("id" in k ? [k.id] : []));
  const roots = keys.flatMap((k) => ("root" in k ? [k.root] : []));
  // A lineage's live row, found by its root (one row at most: 101's `external_waiting_one_live`).
  const live =
    roots.length === 0
      ? []
      : (
          await t.query<{ id: string }>("select id from external_waiting where root_call_id = any($1::uuid[]) and agent_id = $2 and state in ('waiting', 'released') order by id", [
            roots,
            agent.id,
          ])
        ).rows.map((r) => r.id);
  const locked = await lockCalls(t, agent.id, agent.ownerId, [...new Set([...named, ...live])]);
  const byRoot = new Map([...locked.values()].map((c) => [c.root_call_id, c]));
  const takes = (c: LockedCall): boolean =>
    act === "release" || act === "schedule" ? c.state === "waiting" : act === "retry" ? c.state === "waiting" || (c.state === "released" && c.run_id === null) : c.state === "released" && c.run_id === null;
  const outcomes: ClaimOutcome[] = [];
  const rows: LockedCall[] = [];
  const expired: Record<"days" | "errand", string[]> = { days: [], errand: [] };
  const blocked: string[] = [];
  const seen = new Set<string>();
  for (const k of keys) {
    const c = "id" in k ? locked.get(k.id) : byRoot.get(k.root);
    if (c === undefined || (c.state !== "waiting" && c.state !== "released") || !takes(c) || seen.has(c.id)) {
      outcomes.push("gone");
      continue;
    }
    seen.add(c.id);
    // A block between the call's person and the Agent or its owner, either way, as it stands at this moment — also one made before
    // blocks ended 留言 (2026-12-16), which nothing cleaned up: the call cannot be answered, so it is set aside, as the block would have.
    if (c.blocked) {
      blocked.push(c.id);
      outcomes.push("gone");
      continue;
    }
    if (c.ended || c.lapsed) {
      expired[c.ended ? "errand" : "days"].push(c.id);
      outcomes.push("expired");
      continue;
    }
    const kind = KIND_OF[c.state === "waiting" ? (act as ReleaseAct | "retry") : c.release_act!];
    const ask: Ask = { seq: Number(c.seq), rev: null, kind, authorisedBy: agent.ownerId, caller: { id: c.caller_id, lane: c.lane }, via: c.via, typed: c.typed, errand: errandOf(c) };
    if (partition({ ownerId: agent.ownerId, asks: [ask] }, standing).run.length === 0) {
      outcomes.push("held");
      continue;
    }
    outcomes.push("claimed");
    rows.push(c);
  }
  if (blocked.length > 0) await endWaitingWhere(t, "r.id = any($1::uuid[])", [blocked]);
  await expireCalls(t, expired.days, "days");
  await expireCalls(t, expired.errand, "errand");
  const waiting = rows.filter((c) => c.state === "waiting").map((c) => c.id);
  if (waiting.length > 0) {
    const releasing = act as ReleaseAct | "retry";
    const release = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, $3) returning id", [agent.ownerId, agent.id, releasing])).rows[0]!.id;
    const released = await t.query<ErrandCallRow>(`update external_waiting set state = 'released', release_id = $2 where id = any($1::uuid[]) returning ${ERRAND_CALL_COLUMNS}`, [waiting, release]);
    await errandCallsSettled(t, released.rows, "released");
  }
  const claimed = rows.map((c): ClaimedCall => ({ ...c, state: "released", act: c.state === "waiting" ? (act as ReleaseAct | "retry") : c.release_act!, signer: agent.ownerId }));
  return { outcomes, claimed };
}

/** Claimed calls `ids` (released, no run yet) made part of run `runId` — the one run their claim was for. */
export async function takeInto(t: Tx, ids: readonly string[], runId: string): Promise<void> {
  if (ids.length === 0) return;
  const { rowCount } = await t.query("update external_waiting set run_id = $2 where id = any($1::uuid[]) and state = 'released' and run_id is null", [[...ids], runId]);
  if (rowCount !== ids.length) throw new Error("external: a call taken into a run that its claim did not hold");
}

/**
 * 让它处理 / 全部让它处理 / a schedule tick (§2.3 `owner_release` / `owner_schedule`, §8.4): owner `ownerId` releases the calls `ids` of their
 * Agent — exactly those that still wait and have not expired when they are locked; a call that arrived since is not named and stays
 * waiting, a call named twice or already released is `gone`. Everything that decides whether it may is read UNDER the Agent's row
 * (`lockForAct`): not this owner's Agent → 404; deleted → 409 `agent_deleted`; paused → 409 `agent_paused`; a reduced form → 409
 * `owner_only` (§2.3 "仅主人 binds every release": this function refuses, so does a schedule tick); not bound → 409 `agent_offline`. The
 * standing is read under that lock (`standingNow`). The released calls are grouped by run identity (conversation, caller, lane, errand
 * tuple): each group is one run, made at once unless the Agent has an active run in that conversation (then `pending`, made by
 * `startPendingIn`). IN-SITE AGENTS ARE UNTOUCHED: whether the Agent is external is decided from the row the caller holds (`held`: the
 * route's owner query carries the standing, S2's tick its row), before any statement — without a seam or for an in-site Agent every call
 * is `gone` and nothing is read, locked or written.
 */
export async function releaseWaiting(
  t: Tx,
  ownerId: string,
  held: { id: string } & WithStanding,
  seam: ExternalSeam | undefined,
  callIds: readonly string[],
  act: ReleaseAct,
): Promise<{ calls: CallResult[]; queued: Announced[] }> {
  const ids = [...new Set(callIds)];
  const result = (outcome: Map<string, CallResult>, queued: Announced[] = []) => ({ calls: ids.map((id) => outcome.get(id) ?? { id, outcome: "gone" as const, runId: null }), queued });
  if (standingOf(held, seam) === null) return result(new Map());
  const agent = await lockForAct(t, held.id, ids);
  if (agent.ownerId !== ownerId) throw notFound();
  if (agent.deleted) throw new AppError(409, "agent_deleted");
  if (agent.paused) throw new AppError(409, "agent_paused");
  const standing = await standingNow(t, seam, held.id);
  if (standing === null) return result(new Map());
  if (standing.form !== "full") throw new AppError(409, "owner_only");
  if (!standing.bound) throw new AppError(409, "agent_offline");
  if (ids.length === 0) return result(new Map());
  // THE CLAIM (T1): each id the owner was shown, its lineage's live row itself, still waiting and unexpired by the clock after the locks.
  const claim = await claimCalls(
    t,
    { id: held.id, ownerId },
    standing,
    ids.map((id) => ({ id })),
    act,
  );
  const out = new Map<string, CallResult>();
  claim.outcomes.forEach((o, i) => o === "expired" && out.set(ids[i]!, { id: ids[i]!, outcome: "expired", runId: null }));
  const groups = new Map<string, ClaimedCall[]>();
  for (const c of claim.claimed) groups.set(identityOf(c), [...(groups.get(identityOf(c)) ?? []), c]);
  const queued: Announced[] = [];
  for (const members of groups.values()) {
    const run = await startGroup(t, members);
    if (run !== null) queued.push(run);
    for (const c of members) out.set(c.id, { id: c.id, outcome: run === null ? "pending" : "queued", runId: run?.run.id ?? null });
  }
  return result(out, queued);
}

/**
 * 全部让它处理 by a schedule tick (`owner_schedule`, §8.3: "处理当时所有的留言，就像你按了全部让它处理"): every call of the Agent waiting
 * now. The same refusals as `releaseWaiting`, read under the Agent's row; for an in-site Agent (decided from `held`) nothing at all.
 * For S2's tick.
 */
export async function releaseAllNow(
  t: Tx,
  ownerId: string,
  held: { id: string } & WithStanding,
  seam: ExternalSeam | undefined,
  act: ReleaseAct = "schedule",
): Promise<{ calls: CallResult[]; queued: Announced[] }> {
  if (standingOf(held, seam) === null) return { calls: [], queued: [] };
  const { rows } = await t.query<{ id: string }>("select id from external_waiting where agent_id = $1 and owner_id = $2 and state = 'waiting' order by arrived_at, id", [held.id, ownerId]);
  return releaseWaiting(
    t,
    ownerId,
    held,
    seam,
    rows.map((r) => r.id),
    act,
  );
}

/**
 * 忽略 (§8.4): the calls named that still wait, set aside — allowed in every form; a call past its seven days (or its errand's end) by the
 * clock read after the locks expires instead. The same lock order as a release; not this owner's Agent → 404. For an in-site Agent
 * (decided from `held`) every call is `gone` and nothing is read, locked or written.
 */
export async function dismissWaiting(t: Tx, ownerId: string, held: { id: string } & WithStanding, seam: ExternalSeam | undefined, callIds: readonly string[]): Promise<{ calls: CallResult[] }> {
  const ids = [...new Set(callIds)];
  const gone = (id: string): CallResult => ({ id, outcome: "gone", runId: null });
  if (standingOf(held, seam) === null || ids.length === 0) return { calls: ids.map(gone) };
  const agent = await lockForAct(t, held.id, ids);
  if (agent.ownerId !== ownerId) throw notFound();
  const locked = await lockCalls(t, held.id, ownerId, ids);
  const out: CallResult[] = [];
  const by: Record<"dismissed" | "days" | "errand", string[]> = { dismissed: [], days: [], errand: [] };
  for (const id of ids) {
    const c = locked.get(id);
    if (c === undefined || c.state !== "waiting") out.push(gone(id));
    else {
      const k = c.ended ? "errand" : c.lapsed ? "days" : "dismissed";
      by[k].push(id);
      out.push({ id, outcome: k === "dismissed" ? "dismissed" : "expired", runId: null });
    }
  }
  await expireCalls(t, by.days, "days");
  await expireCalls(t, by.errand, "errand");
  if (by.dismissed.length > 0) {
    const { rows } = await t.query<ErrandCallRow>(`update external_waiting set state = 'dismissed' where id = any($1::uuid[]) returning ${ERRAND_CALL_COLUMNS}`, [by.dismissed]);
    await errandCallsSettled(t, rows, "dismissed");
  }
  return { calls: out };
}

/**
 * The run of CLAIMED calls `claimed` (`claimCalls`: one identity, released, no run yet), made now unless the Agent has an active run in
 * that conversation (one active run per Agent and conversation: then null — they stay pending, claimed again by `startPendingIn` when it
 * ends). The run keeps the calls' identity (§2.3 Identity kept): their caller and lane, their errand turn (made as the errands' `takeOwed`
 * makes a turn), whose questions they carry; it asks the newest `ITEM_CALLS` of them, by number, each by a row of the act that released it
 * (`writeAsks`, `owner_release` / `owner_schedule`, signed by its owner), and is shown the history through the newest call of the Agent
 * still waiting or pending there (the ask is narrowed, never the context). The caller holds the conversation's row and the Agent's.
 */
async function startGroup(t: Tx, claimed: readonly ClaimedCall[]): Promise<Announced | null> {
  const rows = [...claimed].sort((a, b) => (BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0));
  const it = rows[0];
  if (it === undefined) return null;
  const busy = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [it.agent_id, it.conversation_id]);
  if ((busy.rowCount ?? 0) > 0) return null;
  const asked = rows.slice(-ITEM_CALLS);
  const seqs = asked.map((c) => Number(c.seq));
  const triggeredBy: TriggeredBy = asked.some((c) => c.via === "human") ? "human" : "agent";
  const askers: Askers = asked.every((c) => c.askers === null) ? null : [...new Set(asked.flatMap((c) => c.askers ?? []))];
  const caller: Caller = { id: it.caller_id, lane: it.lane };
  const agent = { id: it.agent_id, ownerId: it.owner_id };
  const errand = errandOf(it);
  // What it is shown: an errand's turn reads the thread as it is now (as `takeOwed`); a call's run, through the newest call of the Agent
  // still waiting or pending there (a later call still waiting stays in its history, unasked).
  const shown =
    errand === null
      ? await t.query<{ seq: string }>(
          "select coalesce(max(c.seq), 0)::text as seq from external_waiting c where c.agent_id = $1 and c.conversation_id = $2 and (c.state = 'waiting' or (c.state = 'released' and c.run_id is null))",
          [it.agent_id, it.conversation_id],
        )
      : await t.query<{ seq: string }>("select coalesce(max(m.seq), 0)::text as seq from messages m where m.conversation_id = $1", [it.conversation_id]);
  const covers = Math.max(Number(shown.rows[0]!.seq), ...rows.map((c) => Number(c.seq)));
  let run: Announced;
  if (errand === null) run = await queueRun(t, agent, it.conversation_id, covers, triggeredBy, caller, askers, seqs);
  else {
    // The errand's turn, queued unchanged (§2.3) as `takeOwed` queues one: it reads the thread as it is now. Its owed marker is the
    // errands' (R3): untouched here.
    const made = await t.query<RunRow>(
      `insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                    asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
       values ('reply', 'queued', $1, $2, $3, $4, $5, $6, $7, $8::bigint[], $9::uuid[], $10, $11, $12, $13, $14, null)
       returning ${RUN_COLUMNS}`,
      [it.conversation_id, it.agent_id, it.owner_id, it.caller_id, it.lane, triggeredBy, covers, seqs, askers === null ? null : [...askers], errand.id, errand.step, errand.report, errand.turn, errand.revision],
    );
    run = { ownerId: it.owner_id, conversationId: it.conversation_id, run: toWireRun(made.rows[0]!) };
  }
  await takeInto(
    t,
    rows.map((r) => r.id),
    run.run.id,
  );
  await writeAsks(
    t,
    run.run.id,
    asked.map((c): Ask => ({ seq: Number(c.seq), rev: null, kind: KIND_OF[c.act], authorisedBy: c.signer, caller, via: c.via, errand })),
    "new",
  );
  return run;
}

/**
 * The released calls of Agent `agentId` in `conversationId` still waiting for its run there to end, oldest release first, one group
 * (a release and an identity) at a time, each CLAIMED again now (`claimCalls`, act `pending`: under the Agent's row, read here with its
 * standing by the seam's expression, and the clock after the locks) — a call whose days or errand ended meanwhile expires, one the form
 * now holds waits again as a successor (`succeed`, with 重试: as at the offer) — and the first group with a claimed call made a run when
 * nothing is active (`startGroup`). Paused, deleted, or no longer external: nothing. For S2: at a run's end, in that end's transaction
 * (as runs.ts `takeDeferred`), and from its sweep. The caller holds the conversation's row.
 */
export async function startPendingIn(t: Tx, agentId: string, conversationId: string, seam: ExternalSeam | undefined): Promise<Announced | null> {
  if (seam === undefined) return null;
  const pending = await t.query<{ id: string }>("select id from external_waiting where agent_id = $1 and conversation_id = $2 and state = 'released' and run_id is null limit 1", [
    agentId,
    conversationId,
  ]);
  if (pending.rowCount === 0) return null;
  const agent = await lockAgent(t, agentId, conversationId, seam.standingSql);
  const standing = standingOf(agent, seam);
  if (standing === null || agent.deleted || agent.paused) return null;
  const { rows } = await t.query<CallRow & { release_id: string }>(
    `select ${CALL_COLUMNS}, c.release_id from external_waiting c join external_releases rl on rl.id = c.release_id
      where c.agent_id = $1 and c.conversation_id = $2 and c.state = 'released' and c.run_id is null
      order by rl.created_at, rl.id, c.id`,
    [agentId, conversationId],
  );
  const groups = new Map<string, string[]>();
  for (const c of rows) {
    const key = `${c.release_id}|${identityOf(c)}`;
    groups.set(key, [...(groups.get(key) ?? []), c.id]);
  }
  for (const ids of groups.values()) {
    const claim = await claimCalls(
      t,
      { id: agentId, ownerId: agent.ownerId },
      standing,
      ids.map((id) => ({ id })),
      "pending",
    );
    await succeed(
      t,
      ids.filter((_, i) => claim.outcomes[i] === "held"),
    );
    if (claim.claimed.length === 0) continue;
    return startGroup(t, claim.claimed);
  }
  return null;
}

/**
 * Whether run `r` (an `agent_runs` alias) ANSWERED call `c` (an `external_waiting` alias released into it) — SETTLEMENT BY EVIDENCE PER
 * CALL (S4R fix round 2, T3): what durably exists for THAT call's kind, whatever status the run's end recorded.
 * - An ordinary call, or an errand turn that is no report: its reply message — the message its Agent wrote in the run's conversation
 *   under the run's id (messages/read.ts `postingRun`; an acknowledgement, `ack:<id>`, is none). A run that ended `done` without one did
 *   not answer it (T3, re-review 2 #3): the call follows the unanswered path.
 * - An errand's report turn (a report writes no message: errands `addReport`): its report's row — the errands' own rule (errands/store.ts
 *   `reportWritten`: the run's kind and side, final, or written since the run began), so a late report delivered and then stopped is
 *   answered, never offered again — or a `done` end (a report run that had nothing new to report is done for the errands too,
 *   agents/port-impl.ts `errandAfterEnd`).
 */
const ANSWERED = (c: string, r: string): string =>
  `(case when ${c}.errand_step = 'report'
     then ${r}.status = 'done' or exists (
            select 1 from errands ae join errand_reports ap on ap.errand_id = ae.id and ap.kind = ${r}.errand_report
                   and ap.side = case when ${r}.agent_id = ae.initiator_id then 'initiator' when ${r}.agent_id = ae.target_id then 'target' end
             where ae.id = ${r}.errand_id and ${r}.errand_step = 'report' and (ap.kind = 'final' or ap.created_at >= ${r}.started_at))
     else exists (select 1 from messages pm where pm.conversation_id = ${r}.conversation_id and pm.sender_id = ${r}.agent_id and pm.client_txn = ${r}.id::text) end)`;

/**
 * The end of a run (S2 calls it in the run's end transaction, at EVERY end, `done` included; a run that released calls are not part of
 * touches nothing), each of its released calls settled by ITS evidence (`ANSWERED`, T3), whatever status the end recorded: answered →
 * `answered` (its receipt goes: the answer is there; never reoffered, never an expiry line); not answered → its successor (`succeed`) —
 * waiting again, with 重试, under a new id, its sender reading the neutral receipt. A run still queued or running: nothing. How many calls
 * were offered again.
 */
export async function settleWaitingRun(t: Tx, runId: string): Promise<number> {
  const { rows } = await t.query<{ id: string; ended: boolean; answered: boolean }>(
    `select c.id, r.status not in ('queued', 'running') as ended, ${ANSWERED("c", "r")} as answered
       from external_waiting c join agent_runs r on r.id = c.run_id where c.run_id = $1 and c.state = 'released' order by c.id for update of c`,
    [runId],
  );
  const answered = rows.filter((r) => r.answered).map((r) => r.id);
  if (answered.length > 0) await t.query("update external_waiting set state = 'answered' where id = any($1::uuid[]) and state = 'released'", [answered]);
  if (rows.length === 0 || !rows[0]!.ended) return 0;
  return (
    await succeed(
      t,
      rows.filter((r) => !r.answered).map((r) => r.id),
    )
  ).length;
}

/** The lineage of each call of run `runId` that once waited (S4's rows released into it), by seq, among `seqs`. */
async function lineagesOf(q: Queryable, runId: string, seqs: readonly number[]): Promise<Map<number, string>> {
  const { rows } = await q.query<{ seq: string; root: string }>("select seq::text as seq, root_call_id as root from external_waiting where run_id = $1 and seq = any($2::bigint[])", [
    runId,
    [...seqs],
  ]);
  return new Map(rows.map((r) => [Number(r.seq), r.root]));
}

/**
 * THE SEAM'S `claimForRetry` (T1): the owner's 重试 of failed run `failedId` (runs.ts `retryExternal`, S3), in the 重试's transaction —
 * the conversation's row and the Agent's held, `standing` read with that row. A call of that run at one of `seqs` that once WAITED (it
 * has a lineage: S4's row released into the run) is decided by THE CLAIM alone (`claimCalls`, act `retry`), per seq, never by what
 * happened to the run's other calls or to runs in between: the failed run settled first if its end has not been (`settleWaitingRun`:
 * successors, or answered by evidence), then its lineage's CURRENT live row claimed — however many successors deep. `eligible`: each such
 * seq → whether the 重试 may ask it (claimed; or held by the form — then THE evaluator's `retryAsks` refuses the 重试 `owner_only`, as for
 * any row the form holds); `bind(runId)` makes the claimed calls part of the run the 重试 queues (`takeInto`). A seq with no lineage is
 * not S4's: S3 decides it by its own rule.
 */
export async function claimForRetry(
  t: Tx,
  failedId: string,
  agent: { id: string; ownerId: string },
  standing: ExternalStanding,
  seqs: readonly number[],
): Promise<RetryClaim> {
  await settleWaitingRun(t, failedId);
  const lineage = [...(await lineagesOf(t, failedId, seqs))];
  if (lineage.length === 0) return { eligible: new Map(), bind: async () => {} };
  const claim = await claimCalls(
    t,
    agent,
    standing,
    lineage.map(([, root]) => ({ root })),
    "retry",
  );
  return {
    eligible: new Map(lineage.map(([seq], i) => [seq, claim.outcomes[i] === "claimed" || claim.outcomes[i] === "held"])),
    bind: (runId) =>
      takeInto(
        t,
        claim.claimed.map((c) => c.id),
        runId,
      ),
  };
}

/**
 * THE SEAM'S `retryLineage`: what `claimForRetry` would decide now, read only (no lock, nothing written) — for runs.ts `groupRuns`, which
 * offers 重试 by the same verdict `retryRun` reaches: each seq of failed run `failedId` among `seqs` that once waited → whether its
 * lineage's live row could be claimed (waiting, or released with no run — or still released into the failed run itself, not yet settled
 * — its seven days not over, its errand still listening). The claim under the 重试's locks is what decides.
 */
export async function retryLineage(q: Queryable, failedId: string, seqs: readonly number[]): Promise<Map<number, boolean>> {
  const { rows } = await q.query<{ seq: string; open: boolean }>(
    `select c.seq::text as seq,
            exists (select 1 from external_waiting l
                     where l.root_call_id = c.root_call_id and l.expires_at > clock_timestamp()
                       and (l.state = 'waiting' or (l.state = 'released' and (l.run_id is null or l.run_id = $1)))
                       and (l.errand_id is null or ${ERRAND_LIVE("l.errand_id")})) as open
       from external_waiting c where c.run_id = $1 and c.seq = any($2::bigint[])`,
    [failedId, [...seqs]],
  );
  return new Map(rows.map((r) => [Number(r.seq), r.open]));
}

/**
 * Calls `ids` expired (`why`: seven days after they arrived, or their errand stopped listening or ended) — waiting ones, or released ones
 * whose run is not made. Nothing of the errand is touched (R3): its calls are told to the one seam (`onErrandCallSettled`). Whose receipt
 * changed: each expired call's caller message (a call with no receipt reader — `receipt_to` null — none).
 */
async function expireCalls(t: Tx, ids: readonly string[], why: "days" | "errand"): Promise<ReceiptTarget[]> {
  if (ids.length === 0) return [];
  const { rows } = await t.query<ErrandCallRow & { receipt_to: string | null }>(
    `update external_waiting set state = 'expired', expired_why = $2
      where id = any($1::uuid[]) and (state = 'waiting' or (state = 'released' and run_id is null))
      returning ${ERRAND_CALL_COLUMNS}, receipt_to`,
    [[...ids], why],
  );
  await errandCallsSettled(t, rows, "expired");
  return rows.flatMap((r) => (r.receipt_to === null ? [] : [{ conversationId: r.conversation_id, readerId: r.receipt_to, seq: Number(r.seq) }]));
}

/** SQL: the call `c` (an `external_waiting` alias) is of an Agent still in its conversation (a current stay). */
const STILL_THERE = (c: string): string =>
  `exists (select 1 from memberships sm where sm.conversation_id = ${c}.conversation_id and sm.principal_id = ${c}.agent_id and sm.left_seq is null)`;

/**
 * 留言 NOBODY CAN ANSWER ANY MORE (the audit of 2026-12-16): the calls `where` names — SQL over `r`, an `external_waiting` alias, the alias
 * the in-site waiting calls are dropped by (runs.ts `dropWaiting`), so one predicate serves both — ended in the caller's transaction, the
 * one in which their Agent left the conversation, its access there ended, or its owner's account was disabled, and in which the runs they
 * were released into were ended too (cancelled, or marked so that they cannot post). Nothing is left behind for the owner's list, the
 * Agent's envelope (which carries the text and the group's name) or a later release: a waiting call is set aside as one its owner ignored
 * (`dismissed`), and its sender reads what an ignored 留言 reads (`receiptsFor`: the neutral line until its seven days are over, then the
 * expiry line — never who left or why); a released one is `answered` when its run's reply is there (`ANSWERED`), else retired with its
 * successor set aside the same way (`succeed`: 101 lets a released call end no other way). Locks the calls after whatever the caller
 * holds (conversation, Agents, runs: the lock order). How many calls were ended.
 */
export async function endWaitingWhere(t: Tx, where: string, params: readonly unknown[]): Promise<number> {
  const { rows } = await t.query<{ id: string; state: "waiting" | "released"; answered: boolean }>(
    `select r.id, r.state, (r.state = 'released' and x.id is not null and ${ANSWERED("r", "x")}) as answered
       from external_waiting r left join agent_runs x on x.id = r.run_id
      where r.state in ('waiting', 'released') and (${where})
      order by r.id for update of r`,
    [...params],
  );
  if (rows.length === 0) return 0;
  const answered = rows.filter((r) => r.answered).map((r) => r.id);
  if (answered.length > 0) await t.query("update external_waiting set state = 'answered' where id = any($1::uuid[]) and state = 'released'", [answered]);
  const successors = await succeed(
    t,
    rows.filter((r) => r.state === "released" && !r.answered).map((r) => r.id),
  );
  const aside = [...rows.filter((r) => r.state === "waiting").map((r) => r.id), ...successors];
  if (aside.length > 0) {
    const set = await t.query<ErrandCallRow>(`update external_waiting set state = 'dismissed' where id = any($1::uuid[]) and state = 'waiting' returning ${ERRAND_CALL_COLUMNS}`, [aside]);
    await errandCallsSettled(t, set.rows, "dismissed");
  }
  return rows.length;
}

/** `endWaitingWhere` for Agents `agentIds` leaving conversation `conversationId` (taken out, with their owner, or deleted). */
export function endWaitingIn(t: Tx, conversationId: string, agentIds: readonly string[]): Promise<number> {
  if (agentIds.length === 0) return Promise.resolve(0);
  return endWaitingWhere(t, "r.conversation_id = $1 and r.agent_id = any($2::uuid[])", [conversationId, [...agentIds]]);
}

/** What became of an errand's call to an external Agent (R3): kept waiting (a fresh call or a successor), released, ignored, expired. */
export type ErrandCallOutcome = "waiting" | "released" | "dismissed" | "expired";
/** An errand's call as the seam is told of it: the call, its Agent and its OWN errand tuple (fixed when it was kept). */
export interface ErrandCall {
  id: string;
  agentId: string;
  conversationId: string;
  seq: number;
  errand: ErrandTuple;
}
type ErrandCallRow = Pick<CallRow, "id" | "agent_id" | "conversation_id" | "seq" | "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision">;
const ERRAND_CALL_COLUMNS = "id, agent_id, conversation_id, seq::text as seq, errand_id, errand_step, errand_report, errand_turn, errand_revision";

/**
 * ERRAND MARKERS ARE NOT S4's (S4R fix round 1, R3). The errands' owed model is being rebuilt elsewhere (owed rows with their own ids);
 * matching a marker by kind, turn and revision from here cannot be made right (review Critical 2: an older report's call cleared a newer
 * report's marker). So S4 keeps the call's own errand tuple on its row and NEVER clears, moves or expires an errand marker: what an errand
 * needs when its call to an external Agent waits, is released, is ignored or expires is this ONE seam — a no-op here, its need written for
 * task S7 (the S4R report, "Fix round 1").
 */
export async function onErrandCallSettled(_t: Tx, _call: ErrandCall, _outcome: ErrandCallOutcome): Promise<void> {}

/** Each errand call of `rows` told to the seam with `outcome`, in the transaction that changed it (ordinary calls: nothing). */
async function errandCallsSettled(t: Tx, rows: readonly ErrandCallRow[], outcome: ErrandCallOutcome): Promise<void> {
  for (const r of rows) {
    const errand = errandOf(r);
    if (errand !== null) await onErrandCallSettled(t, { id: r.id, agentId: r.agent_id, conversationId: r.conversation_id, seq: Number(r.seq), errand }, outcome);
  }
}

/**
 * The expiry (§2.4's table, §2.6): every waiting call seven days after it arrived → `expired` (`days`); every waiting — or released and
 * still pending — call whose errand no longer listens (or is gone) → `expired` (`errand`), its errand's marker cleared. Their senders
 * read so (`receiptsFor`). For S2's sweep (every 30 s and first at boot). How many expired.
 */
export async function expireWaiting(t: Tx): Promise<number> {
  return (await expireDue(t)).expired;
}

/** `expireWaiting`, and whose receipt it changed (each caller message once: two Agents' calls on one message are one push). */
async function expireDue(t: Tx): Promise<{ expired: number; receipts: ReceiptTarget[] }> {
  // A call whose Agent is no longer in its conversation — one a departure left behind before 2026-12-16, or that any path missed — is
  // ended as a departure ends it (`endWaitingWhere`); its sender's receipt does not change (the neutral line), so nothing is pushed.
  await endWaitingWhere(t, `not ${STILL_THERE("r")}`, []);
  const errand = await t.query<{ id: string }>(
    `select c.id from external_waiting c
      where c.errand_id is not null and (c.state = 'waiting' or (c.state = 'released' and c.run_id is null)) and not ${ERRAND_LIVE("c.errand_id")}
      order by c.id for update of c skip locked`,
  );
  const changed = await expireCalls(
    t,
    errand.rows.map((r) => r.id),
    "errand",
  );
  // A call released and still pending ages too (T1): its seven days are its own, whatever act holds it.
  const days = await t.query<{ id: string }>(
    "select id from external_waiting where (state = 'waiting' or (state = 'released' and run_id is null)) and expires_at <= clock_timestamp() order by id for update skip locked",
  );
  changed.push(
    ...(await expireCalls(
      t,
      days.rows.map((r) => r.id),
      "days",
    )),
  );
  const once = new Map(changed.map((r) => [`${r.conversationId}|${r.readerId}|${r.seq}`, r]));
  return { expired: errand.rows.length + days.rows.length, receipts: [...once.values()] };
}

/**
 * The recovery of released calls whose run ENDED without its end reaching `settleWaitingRun` (a pause's or a deletion's bulk cancel, an
 * operator's stop, a process that died between the end and its hook): each such run settled now as its end would have. Never a call left
 * released for good by a run that did not post, nor one that did (`answered`, by its reply message). How many calls were offered again.
 */
export async function settleEndedRuns(t: Tx): Promise<number> {
  const { rows } = await t.query<{ run_id: string }>(
    `select distinct c.run_id from external_waiting c join agent_runs r on r.id = c.run_id
      where c.state = 'released' and r.status in ('done', 'failed', 'stopped', 'cancelled') order by c.run_id`,
  );
  let settled = 0;
  for (const r of rows) settled += await settleWaitingRun(t, r.run_id);
  return settled;
}

/**
 * EXT-20 — THE NOTICES A RESTART LEFT UNMADE. A 留言 is kept in its send's transaction and its owner's notice is decided after that commit,
 * in a transaction of its own (`storeNotices`, T4: deciding it takes the Agent's row, which the send's transaction must not wait on). A
 * process gone between the two leaves the call without its notice — while its sender reads 「已告诉 …」. The call itself is the durable
 * record of the notice due: each first call (no successor) still waiting whose sender has had no notice of this Agent since the notice
 * window before it arrived (`NOTICE_SENDER_QUIET_MINUTES`: the window `noticeOf` keeps one notice per sender in) is due one. Calls made in
 * the last sweep's period (`SWEEP_EVERY_MS`) are left to their own send's after-commit step; any race between the two is decided under the
 * Agent's row by `noticeOf`'s own window — one notice.
 */
async function noticesLeftUnmade(q: Queryable): Promise<WaitingNotice[]> {
  const { rows } = await q.query<{ owner_id: string; agent_id: string; conversation_id: string; receipt_to: string | null }>(
    `select distinct c.owner_id, c.agent_id, c.conversation_id, c.receipt_to from external_waiting c
      where c.state = 'waiting' and c.retry_of is null and c.arrived_at <= clock_timestamp() - make_interval(secs => $1)
        and not exists (select 1 from external_waiting_notices n
                         where n.agent_id = c.agent_id and n.sender_id is not distinct from c.receipt_to
                           and n.created_at > c.arrived_at - interval '${NOTICE_SENDER_QUIET_MINUTES} minutes')
      order by c.agent_id, c.conversation_id`,
    [SWEEP_EVERY_MS / 1000],
  );
  return rows.map((r) => ({ ownerId: r.owner_id, agentId: r.agent_id, conversationId: r.conversation_id, senderId: r.receipt_to }));
}

/**
 * S2's sweep of the 留言: the runs that ended settled (`settleEndedRuns`) and the expiry (`expireWaiting`) in one transaction, then each
 * pair with a released call still pending and no active run: its run made (`startPendingIn`) under its conversation's row. What was made,
 * to announce after commit. After the expiry's commit, each expired call's caller is pushed their message again (EI-9: the receipt reads
 * 已过期 without a reload), through the seam's push when it is one `createWaitingSeam` made.
 */
export async function sweepWaiting(db: Db, seam: ExternalSeam | undefined): Promise<{ expired: number; started: Announced[] }> {
  const { expired, receipts } = await db.tx(async (t) => {
    await settleEndedRuns(t);
    return expireDue(t);
  });
  if (isWaitingSeam(seam)) {
    seam.pushReceipts(receipts);
    // (EXT-20) The owners' notices a restart left unmade, made now as after the send's commit (decided, stored, pushed).
    const unmade = await noticesLeftUnmade(db);
    if (unmade.length > 0) await seam.pushAfterCommit(unmade);
  }
  const { rows } = await db.query<{ agent_id: string; conversation_id: string }>(
    `select distinct c.agent_id, c.conversation_id from external_waiting c
      where c.state = 'released' and c.run_id is null
        and not exists (select 1 from agent_runs r where r.agent_id = c.agent_id and r.conversation_id = c.conversation_id and r.status in ('queued', 'running'))`,
  );
  const started: Announced[] = [];
  for (const p of rows) {
    const run = await db.tx(async (t) => {
      await lockConversation(t, p.conversation_id);
      return startPendingIn(t, p.agent_id, p.conversation_id, seam);
    });
    if (run !== null) started.push(run);
  }
  return { expired, started };
}

/** One receipt on a message the reader's call made (§8.3 "Sender"): which Agent, and the line. */
export interface Receipt {
  seq: number;
  agentId: string;
  /** `waiting` (the neutral receipt) or `expired` (the Agent will not answer it). */
  state: "waiting" | "expired";
  text: string;
}

/**
 * The receipts reader `readerId` reads in `conversationId` (§2.5 "A 留言 shows one neutral receipt", §8.3): one per call of theirs kept
 * as a 留言 and not answered — the SAME line whatever the owner's device, billing or form (`receipt`), until it expired: then the expiry
 * line (`expired`; an errand's that ended: `expiredErrand`). A call the owner ignored keeps the neutral line until its seven days are
 * over, then reads as expired (never silently unanswered; the owner's choice is not shown). A call whose run posted has none: its reply
 * is there; a converted one has none: its successor carries it. For S8 (messages/read.ts). Names as they are now.
 * The line follows the call's own state and clock ONLY (R3): a waiting or ignored call past its seven days reads expired at once (not
 * only once the sweep ran), and an errand's call whose errand no longer listens reads the errand's line — every unanswered call of that
 * errand the same one, whether it was ignored, still waits or already expired (no receipt reveals that the owner ignored one).
 */
export async function receiptsFor(q: Queryable, readerId: string, conversationId: string): Promise<Receipt[]> {
  const { rows } = await q.query<{ seq: string; agent_id: string; state: CallState; why: string | null; lapsed: boolean; ended: boolean; agent: string | null; owner: string | null }>(
    `select c.seq::text as seq, c.agent_id, c.state, c.expired_why as why, c.expires_at <= clock_timestamp() as lapsed,
            (c.errand_id is not null and not ${ERRAND_LIVE("c.errand_id")}) as ended, pa.display_name as agent, po.display_name as owner
       from external_waiting c
       join principals pa on pa.id = c.agent_id
       join principals po on po.id = c.owner_id
       left join agent_runs r on r.id = c.run_id
      where c.conversation_id = $2 and c.receipt_to = $1
        and (c.state in ('waiting', 'dismissed', 'expired') or (c.state = 'released' and (r.id is null or not ${ANSWERED("c", "r")})))
      order by c.seq, c.agent_id`,
    [readerId, conversationId],
  );
  return rows.map((r) => {
    const agent = r.agent ?? SOMEONE;
    const owner = r.owner ?? SOMEONE;
    const expired = r.state === "expired" || r.ended || ((r.state === "dismissed" || r.state === "waiting") && r.lapsed);
    const text = !expired ? WAITING_COPY.receipt(agent, owner) : r.ended || r.why === "errand" ? WAITING_COPY.expiredErrand(agent) : WAITING_COPY.expired(owner, agent);
    return { seq: Number(r.seq), agentId: r.agent_id, state: expired ? "expired" : "waiting", text };
  });
}

/** A waiting call as the owner's list and envelope carry it. */
export interface WaitingCallView {
  id: string;
  seq: number;
  /** The message's whole text. */
  text: string;
  at: string;
  expiresAt: string;
  /** A successor: its last release's run did not post — the list shows 重试 on it. */
  retry: boolean;
  /** Its own lane, and whether it is an errand's turn (a group may hold several: R6). */
  lane: "own" | "others";
  errand: boolean;
}
/**
 * A group of waiting calls as the owner sees it (§8.4): a sender in a place — the calls whose receipt that person reads, in that
 * conversation, whatever their lane or errand turn (R6: turns do not make groups), computed when the list is read. It has no id: a
 * press names its calls, and a release makes one run per run identity among them.
 */
export interface WaitingGroupView {
  conversation: { id: string; type: string; title: string | null };
  /** Who left them (the person their receipt goes to). */
  sender: { id: string; displayName: string } | null;
  /** Its newest call's lane. */
  lane: "own" | "others";
  /** Any of its calls is an errand's turn. */
  errand: boolean;
  /** Its waiting calls, by number (bigint), oldest first. */
  calls: WaitingCallView[];
  /** The first line of its newest call's text (at most 200 characters). */
  firstLine: string;
  /** Its newest call's arrival. */
  at: string;
  /** Any of its calls is a 重试. */
  retry: boolean;
}

/**
 * The waiting calls of Agent `agentId` grouped as the owner sees them, newest first (by their newest call) — every group, or the newest
 * `limit` — each group's calls in numeric order. One statement; the groups have no identity in the database.
 */
async function groupsOf(q: Queryable, agentId: string, ownerId: string | null, limit: number | null): Promise<WaitingGroupView[]> {
  const { rows } = await q.query<{
    conversation_id: string;
    type: string;
    title: string | null;
    sender_id: string | null;
    sender_name: string | null;
    calls: Array<{ id: string; seq: string; text: string | null; at: string; expires_at: string; retry: boolean; lane: "own" | "others"; errand: boolean }>;
  }>(
    // R6: a group is the DISPLAYED sender (who reads the receipt) in a place — never cut by lane or errand turn; a release partitions the
    // ids it is given by run identity itself (`releaseWaiting`).
    `with g as (
       select c.conversation_id, c.receipt_to as sender_id, max(c.arrived_at) as at
         from external_waiting c
        where c.agent_id = $1 and c.state = 'waiting' and ($2::uuid is null or c.owner_id = $2::uuid) and ${STILL_THERE("c")}
        group by c.conversation_id, c.receipt_to
        order by max(c.arrived_at) desc, c.conversation_id, c.receipt_to
        ${limit === null ? "" : `limit ${limit}`})
     select g.conversation_id, cv.type, cv.title, g.sender_id, ps.display_name as sender_name,
            (select json_agg(json_build_object('id', c.id, 'seq', c.seq::text, 'text', m.body->>'text', 'at', c.arrived_at, 'expires_at', c.expires_at,
                                               'retry', c.retry_of is not null, 'lane', c.lane, 'errand', c.errand_id is not null) order by c.seq, c.id)
               from external_waiting c left join messages m on m.conversation_id = c.conversation_id and m.seq = c.seq
              where c.agent_id = $1 and c.state = 'waiting' and c.conversation_id = g.conversation_id and c.receipt_to is not distinct from g.sender_id
                and ${STILL_THERE("c")}) as calls
       from g join conversations cv on cv.id = g.conversation_id left join principals ps on ps.id = g.sender_id
      order by g.at desc, g.conversation_id, g.sender_id`,
    [agentId, ownerId],
  );
  return rows.map((r) => {
    const calls = r.calls.map((c) => ({
      id: c.id,
      seq: Number(c.seq),
      text: c.text ?? "",
      at: new Date(c.at).toISOString(),
      expiresAt: new Date(c.expires_at).toISOString(),
      retry: c.retry,
      lane: c.lane,
      errand: c.errand,
    }));
    const newest = calls.reduce((a, b) => (b.at > a.at || (b.at === a.at && b.seq > a.seq) ? b : a));
    return {
      conversation: { id: r.conversation_id, type: r.type, title: r.title },
      sender: r.sender_id === null ? null : { id: r.sender_id, displayName: r.sender_name ?? SOMEONE },
      lane: newest.lane,
      errand: calls.some((c) => c.errand),
      calls,
      firstLine: newest.text.split("\n")[0]!.slice(0, 200),
      at: newest.at,
      retry: calls.some((c) => c.retry),
    };
  });
}

/**
 * The owner's 留言 list of Agent `agentId` (§8.4): EVERY open group of its waiting calls, newest first (EXT-22: never only the newest 20 —
 * the older ones were out of sight and out of 全部让它处理, with no way to them). How many there can be is the far fuse's (`WAITING_FUSE`).
 */
export async function listWaiting(q: Queryable, ownerId: string, agentId: string): Promise<WaitingGroupView[]> {
  return groupsOf(q, agentId, ownerId, null);
}

/** The Agent's newest stored notice while any call of it waits (the owner's list shows it). */
export async function latestNotice(q: Queryable, ownerId: string, agentId: string): Promise<string | null> {
  const { rows } = await q.query<{ text: string }>(
    `select n.text from external_waiting_notices n
      where n.agent_id = $1 and n.owner_id = $2 and exists (select 1 from external_waiting c where c.agent_id = $1 and c.state = 'waiting')
      order by n.created_at desc, n.id desc limit 1`,
    [agentId, ownerId],
  );
  return rows[0]?.text ?? null;
}

/** A group as its owner's own envelope carries it: also when its newest call came, as the owner reads a time (`lastHeard`, EXT-19b). */
export type EnvelopeWaitingGroup = WaitingGroupView & { lastHeard: string };

/**
 * The waiting calls of Agent `agentId` its owner's own envelope carries inside the system part (§2.6 「今天谁找过我？」 — it replaces the
 * answers an in-site Agent would have given itself): the newest `ENVELOPE_ITEMS` groups, newest first, each with the WHOLE text of its
 * newest `ITEM_CALLS` calls, oldest first, and when its newest call came ON ITS OWNER'S CLOCK (EXT-19b: accounts/zone.ts, as the web writes a
 * date — never UTC, which the Agent would then tell its owner). For the envelope's task (fitting it with the notes is the envelope's).
 */
export async function waitingForEnvelope(q: Queryable, agentId: string): Promise<EnvelopeWaitingGroup[]> {
  const groups = await groupsOf(q, agentId, null, ENVELOPE_ITEMS);
  if (groups.length === 0) return [];
  const owner = (await q.query<{ owner_id: string | null }>("select owner_id from principals where id = $1", [agentId])).rows[0]?.owner_id ?? null;
  const zone = owner === null ? UNKNOWN_ZONE : await personZone(q, owner);
  return groups.map((g) => ({ ...g, calls: g.calls.slice(-ITEM_CALLS), lastHeard: dateWords(new Date(g.at), zone) }));
}
