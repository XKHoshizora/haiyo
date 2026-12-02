import type { FastifyBaseLogger } from "fastify";
import { lockConversation } from "../../conversations/store.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import { AppError, notFound } from "../../errors.ts";
import { lockAgent } from "../store.ts";
import { owedOf } from "../../errands/engine.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import { queueRun, RUN_COLUMNS, toWireRun, type Announced, type Askers, type Caller, type RunRow, type TriggeredBy } from "../runs.ts";
import {
  parseStanding,
  standingOf,
  writeAsks,
  type Ask,
  type ErrandTuple,
  type ExternalSeam,
  type ExternalStanding,
  type WaitingCall,
  type WaitingNotice,
  type WaitingResult,
  type WithStanding,
} from "./authority.ts";

/**
 * 留言 — a call to an external Agent that will not run automatically (external Agents design 2026-12-01, revision 4, §2.6, §2.3, §8.3,
 * §8.4; task S4). runs.ts hands it over through the seam (`ExternalSeam.leaveWaiting`) once THE evaluator (authority.ts `partition`) has
 * let it not run; it is KEPT here, never refused for that and never lost:
 * - its owner is told at once, by the site itself (no model call): a notice stored in the same transaction, in the exact copy, and a
 *   content-free push after commit (`ExternalSeam.pushAfterCommit` → push/notify.ts `waitingLeft`), folded (one push per sender and Agent
 *   per 10 minutes, six per Agent an hour, then the fold line);
 * - its sender reads ONE neutral receipt (`receiptsFor`), the same whatever the owner's device state or billing;
 * - the owner releases it (让它处理 / 全部让它处理 / a schedule tick: `releaseWaiting`) — exactly the items shown at the revisions shown,
 *   a call that arrived meanwhile stays waiting —, or ignores it (`dismissWaiting`); a release is refused in a reduced form (仅主人,
 *   unconfined: 409 `owner_only`) — the routes refuse, not only the buttons;
 * - unreleased, it expires seven days after its newest call, or when its errand stops listening (`expireWaiting`), and its sender reads
 *   so plainly; an errand's item clears the errand's owed marker as it expires, so the errand never waits on it.
 * A 留言 costs nothing and is never refused for an exhausted allowance; its caller's minute counts it (`appendsLastMinute`). The only
 * bounds are far fuses that say so when they trip: 200 open items per Agent (then the call is refused `too_often`, as an in-site call over
 * `DEFERRED_PER_PAIR`, and a WARN line says the fuse tripped); an item asks its newest 20 calls (older ones stay in the history).
 *
 * Storage: migration 084. Authority is never re-derived here: a release writes its rows through THE writer (authority.ts `writeAsks`,
 * kind `owner_release` / `owner_schedule`, `rev` the revision shown), and 084's trigger binds each such row to the release that
 * authorised it (`external_release_items`).
 */

/** An item expires this many days after its newest call (§2.4's table; the sender's line says "7 天"). */
export const WAITING_DAYS = 7;
/** An item asks its newest calls, at most this many (§2.6 Overflow; older ones stay in the history the Agent is shown). */
export const ITEM_CALLS = 20;
/** The far fuse: open items per Agent past which a new item is not made (§2.6 Overflow). Not a product rule: it says so when it trips. */
export const OPEN_ITEMS_FUSE = 200;
/** The owner's pushes: at most one per sender and Agent in this many minutes… */
export const NOTICE_SENDER_QUIET_MINUTES = 10;
/** …and this many per Agent in an hour; past them the notice is the fold line (design revision 3 §2.6, carried by revision 4). */
export const NOTICE_AGENT_PER_HOUR = 6;

/** The lines that carry a rule (§8.3), verbatim. System wording, in no Agent's voice. */
export const WAITING_COPY = {
  /** The sender, any 留言. */
  receipt: (agent: string, owner: string): string => `${agent} 暂时不能自动回复，已告诉 ${owner}。`,
  /** The sender, an item that expired unreleased. */
  expired: (owner: string, agent: string): string => `${owner} 7 天内没有处理这条留言，${agent} 不会回复它了。`,
  /**
   * The sender, an errand's item that expired because its errand stopped listening or ended (before 7 days). NOT in the design's copy
   * table (the expired line says "7 天", which would be false here): a proposed line, flagged in the S4 report for the owner's wording.
   */
  expiredErrand: (agent: string): string => `这次托办已经结束，${agent} 不会回复这条留言了。`,
  /** The owner (notice + push), a 留言 outside a group. */
  notice: (sender: string, agent: string): string => `${sender} 给 你的 ${agent} 留了言`,
  /** The owner, a 留言 in a group. */
  noticeGroup: (sender: string, group: string, agent: string): string => `${sender} 在「${group}」里找 你的 ${agent}`,
  /** The owner, past `NOTICE_AGENT_PER_HOUR` notices of one Agent in an hour: the fold line. */
  noticeFold: (n: number, agent: string): string => `${n} 人给 你的 ${agent} 留了言`,
  /** The owner, a reduced form (§4.5's 仅主人 line, "page and each 留言"); shown for `unconfined` too, which answers as 仅主人. */
  ownerOnly: "暂时只回复主人：还没能确认它不会读到你电脑上的私人设置。",
} as const;

/** What a deleted or unknown principal is called in a line (as conversations/system.ts `renderNotice` does). */
const SOMEONE = "某人";
const NO_ID = "00000000-0000-0000-0000-000000000000";

/** An item's key: one OPEN item per (Agent, conversation, sender, lane, errand). */
const SAME_KEY = (a: string, b: string): string =>
  `${a}.agent_id = ${b}.agent_id and ${a}.conversation_id = ${b}.conversation_id and ${a}.sender_id is not distinct from ${b}.sender_id
   and ${a}.lane = ${b}.lane and ${a}.errand_id is not distinct from ${b}.errand_id`;

interface ItemRow {
  id: string;
  agent_id: string;
  owner_id: string;
  conversation_id: string;
  sender_id: string | null;
  lane: "own" | "others";
  errand_id: string | null;
  errand_step: ErrandStep | null;
  errand_report: ReportKind | null;
  errand_turn: number | null;
  errand_revision: number | null;
  seqs: string[];
  revision: number;
  state: string;
  run_id: string | null;
}
/**
 * An item locked by this transaction, with whether its seven days are over (`expires_at` passed) — read by `lapsedNow` AFTER the lock is
 * held: whatever reaches it first expires it, not only the sweep.
 */
type LockedItem = ItemRow & { lapsed: boolean };
const ITEM_COLUMNS = `w.id, w.agent_id, w.owner_id, w.conversation_id, w.sender_id, w.lane, w.errand_id, w.errand_step, w.errand_report, w.errand_turn,
  w.errand_revision, w.seqs::text[] as seqs, w.revision, w.state, w.run_id`;

const errandOf = (r: Pick<ItemRow, "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision">): ErrandTuple | null =>
  r.errand_id === null ? null : { id: r.errand_id, step: r.errand_step!, report: r.errand_report, turn: r.errand_turn, revision: r.errand_revision };

/**
 * Which of items `ids` (locked by the caller) are past their seven days, by the clock read NOW — in a statement of its own, after the locks
 * are held. Never the transaction's start (`now()`), and never in the locking statement itself (its row is read before it waits): a
 * lock wait that crosses the expiry must not renew the item or release it.
 */
async function lapsedNow(t: Tx, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await t.query<{ id: string }>("select id from external_waiting where id = any($1::uuid[]) and expires_at <= clock_timestamp()", [[...ids]]);
  return new Set(rows.map((r) => r.id));
}

/** The open item of `call`'s key, locked (`for update`), or none. */
async function openItemOf(t: Tx, call: WaitingCall): Promise<LockedItem | null> {
  const { rows } = await t.query<ItemRow>(
    `select ${ITEM_COLUMNS} from external_waiting w
      where w.agent_id = $1 and w.conversation_id = $2 and w.sender_id is not distinct from $3::uuid and w.lane = $4
        and w.errand_id is not distinct from $5::uuid and w.state = 'open'
        for update`,
    [call.agent.id, call.conversationId, call.caller.id, call.caller.lane, call.errand?.id ?? null],
  );
  const it = rows[0];
  return it === undefined ? null : { ...it, lapsed: (await lapsedNow(t, [it.id])).has(it.id) };
}

/** The item's `seqs`: its newest `ITEM_CALLS` calls, ascending (one statement, written back). */
async function trimSeqs(t: Tx, itemId: string): Promise<void> {
  await t.query(
    `update external_waiting w
        set seqs = array(select s from (select c.seq as s from external_waiting_calls c where c.item_id = w.id order by c.seq desc limit ${ITEM_CALLS}) x order by s),
            updated_at = clock_timestamp()
      where w.id = $1`,
    [itemId],
  );
}

/** Item `itemId` at `revision`, its expiry seven days from now (an append, a merge); with `failedRunId`, 重试 on it. */
async function raise(t: Tx, itemId: string, revision: number, failedRunId: string | null = null): Promise<void> {
  await t.query(
    `update external_waiting set revision = $2, failed_run_id = coalesce($3::uuid, failed_run_id), expires_at = clock_timestamp() + interval '${WAITING_DAYS} days', updated_at = clock_timestamp()
      where id = $1`,
    [itemId, revision, failedRunId],
  );
  await trimSeqs(t, itemId);
}

/**
 * Who reads each call's receipt: its caller — or, when the caller is the Agent's owner (an errand's late report owed to the owner's
 * external Agent, the owner's own Agent's relay) or nobody, the person who wrote the message (an Agent's message: its owner).
 */
async function receiptTargets(t: Tx, call: WaitingCall): Promise<Map<number, string | null>> {
  const out = new Map<number, string | null>();
  if (call.caller.id !== null && call.caller.id !== call.agent.ownerId) {
    for (const s of call.seqs) out.set(s, call.caller.id);
    return out;
  }
  const { rows } = await t.query<{ seq: string; person: string }>(
    `select m.seq::text as seq, coalesce(p.owner_id, p.id) as person
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.seq = any($2::bigint[])`,
    [call.conversationId, [...call.seqs]],
  );
  for (const r of rows) out.set(Number(r.seq), r.person);
  for (const s of call.seqs) if (!out.has(s)) out.set(s, null);
  return out;
}

/** `call`'s calls onto item `itemId` at `revision` (a seq it holds already is not taken twice); how many were new. */
async function addCalls(t: Tx, itemId: string, revision: number, call: WaitingCall, seqs: readonly number[]): Promise<number> {
  const to = await receiptTargets(t, call);
  const { rowCount } = await t.query(
    `insert into external_waiting_calls (item_id, seq, revision, via, askers, caller_id, lane, receipt_to, converted)
     select $1, x.seq, $2, $3, $4::uuid[], $5, $6, x.receipt_to, $7 from unnest($8::bigint[], $9::uuid[]) as x (seq, receipt_to)
     on conflict (item_id, seq) do nothing`,
    [itemId, revision, call.triggeredBy, call.askers === null ? null : [...call.askers], call.caller.id, call.caller.lane, call.converted, [...seqs], seqs.map((s) => to.get(s) ?? null)],
  );
  return rowCount ?? 0;
}

/**
 * THE SEAM'S `leaveWaiting` (§2.6), in the send's transaction (or the offer's, for a run's rows that may not run): `call` kept.
 * - A converted call whose seqs a RELEASED item of its key holds (its run's rows left it at the offer: the form dropped meanwhile) reopens
 *   that item (`reopen`): the same calls, never a second item of them.
 * - Else appended to the open item of its key (revision + 1; the newest 20 asked) — or, with none open, a new item (revision 1) whose
 *   owner's notice is stored now (`storeNotice`) and returned to push after commit when one is due. An append is noticed the same way
 *   once the item's last notice is older than `NOTICE_SENDER_QUIET_MINUTES`.
 * - Over `OPEN_ITEMS_FUSE` open items of the Agent a new item is not made for a fresh call: `too_often` (runs.ts tells the sender as for
 *   an in-site call over `DEFERRED_PER_PAIR`), and the fuse says so (a WARN line, no person in it). A converted call is always kept.
 * Its expiry moves to seven days after this call.
 */
export async function leaveWaiting(t: Tx, call: WaitingCall, log: Pick<FastifyBaseLogger, "warn">): Promise<WaitingResult> {
  if (call.seqs.length === 0) throw new Error("external: a 留言 of no call");
  if (call.caller.lane === "proactive") throw new Error("external: a reply nobody asked for is never a 留言");
  let seqs = [...new Set(call.seqs)].sort((a, b) => a - b);
  if (call.converted) {
    const claimed = await t.query<{ id: string }>(
      `select w.id from external_waiting w
        where w.agent_id = $1 and w.conversation_id = $2 and w.sender_id is not distinct from $3::uuid and w.lane = $4
          and w.errand_id is not distinct from $5::uuid and w.state = 'claimed'
          and exists (select 1 from external_waiting_calls c where c.item_id = w.id and c.seq = any($6::bigint[]))
        order by w.created_at, w.id for update`,
      [call.agent.id, call.conversationId, call.caller.id, call.caller.lane, call.errand?.id ?? null, seqs],
    );
    for (const c of claimed.rows) await reopen(t, c.id, null);
    if (claimed.rows.length > 0) {
      const held = await t.query<{ seq: string }>(
        `select c.seq::text as seq from external_waiting_calls c join external_waiting w on w.id = c.item_id
          where w.agent_id = $1 and w.conversation_id = $2 and w.state = 'open' and c.seq = any($3::bigint[])`,
        [call.agent.id, call.conversationId, seqs],
      );
      const kept = new Set(held.rows.map((r) => Number(r.seq)));
      seqs = seqs.filter((s) => !kept.has(s));
      if (seqs.length === 0) return { outcome: "kept", notice: null };
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let open = await openItemOf(t, call);
    // Past its seven days (the sweep not there yet): it expires now — its senders were promised the expiry line — and this call is a
    // new item, never a renewal of the old one.
    if (open !== null && open.lapsed) {
      await expireItems(t, [open.id], "days");
      open = null;
    }
    if (open !== null) {
      const revision = open.revision + 1;
      if ((await addCalls(t, open.id, revision, call, seqs)) === 0) return { outcome: "kept", notice: null };
      await raise(t, open.id, revision);
      // The owner is told of an append too, once the item's last notice is older than the sender's quiet window (a call a day later is
      // news; a burst is one notice), folded as any (`storeNotice`).
      const told = await t.query<{ recent: boolean }>(
        `select exists (select 1 from external_waiting_notices n where n.item_id = $1 and n.created_at > now() - interval '${NOTICE_SENDER_QUIET_MINUTES} minutes') as recent`,
        [open.id],
      );
      return { outcome: "kept", notice: told.rows[0]!.recent ? null : await storeNotice(t, open.id) };
    }
    // The fuse holds FRESH calls back: each reaches here under the Agent's row (runs.ts takes `lockAgent` first on every such path), so
    // two sends never both read 199. A converted call (a run's rows at its offer, calls that waited) was accepted already: it is kept
    // whatever the count — a 留言 is never lost — and no refusal is misaddressed to a caller who is not the one told (an errand's).
    const { rows: count } = await t.query<{ n: number }>("select count(*)::int as n from external_waiting where agent_id = $1 and state = 'open'", [call.agent.id]);
    if (!call.converted && count[0]!.n >= OPEN_ITEMS_FUSE) {
      log.warn({ metric: "external_waiting_fuse", open: count[0]!.n }, "external Agents: an Agent has 200 open 留言 (a far fuse, not a product rule): a new one was refused too_often");
      return { outcome: "too_often" };
    }
    const e = call.errand;
    const made = await t.query<{ id: string }>(
      `insert into external_waiting (agent_id, owner_id, conversation_id, sender_id, lane, errand_id, errand_step, errand_report, errand_turn, errand_revision, seqs, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::bigint[], clock_timestamp() + interval '${WAITING_DAYS} days')
       on conflict (agent_id, conversation_id, coalesce(sender_id, '${NO_ID}'::uuid), lane, coalesce(errand_id, '${NO_ID}'::uuid)) where state = 'open' do nothing
       returning id`,
      [call.agent.id, call.agent.ownerId, call.conversationId, call.caller.id, call.caller.lane, e?.id ?? null, e?.step ?? null, e?.report ?? null, e?.turn ?? null, e?.revision ?? null, seqs.slice(-ITEM_CALLS)],
    );
    const id = made.rows[0]?.id;
    // Made by a send at the same moment (the unique open item): append to it instead.
    if (id === undefined) continue;
    await addCalls(t, id, 1, call, seqs);
    return { outcome: "kept", notice: await storeNotice(t, id) };
  }
  throw new Error("external: an open 留言 that is neither there nor makeable");
}

/**
 * The owner's notice of new item `itemId` (§8.3 "Owner (notice + push)"), stored now in the exact copy: who (the person its first call's
 * receipt goes to), where (a group's name), and the Agent. Pushed (returned) unless this sender's notice of this Agent was pushed in the
 * last `NOTICE_SENDER_QUIET_MINUTES`; past `NOTICE_AGENT_PER_HOUR` pushed notices of this Agent in the last hour it is the fold line,
 * not pushed. Names as they are now (as every notice of the site).
 */
async function storeNotice(t: Tx, itemId: string): Promise<WaitingNotice | null> {
  const { rows } = await t.query<{
    owner_id: string;
    agent_id: string;
    sender: string | null;
    sender_name: string | null;
    agent_name: string | null;
    type: string;
    title: string | null;
    recent: boolean;
    hour: number;
    senders: number;
  }>(
    `with i as (select w.*, (select c.receipt_to from external_waiting_calls c where c.item_id = w.id order by c.seq limit 1) as sender
                  from external_waiting w where w.id = $1)
     select i.owner_id, i.agent_id, i.sender, ps.display_name as sender_name, pa.display_name as agent_name, cv.type, cv.title,
            exists (select 1 from external_waiting_notices n where n.agent_id = i.agent_id and n.sender_id is not distinct from i.sender and n.pushed
                       and n.created_at > now() - interval '${NOTICE_SENDER_QUIET_MINUTES} minutes') as recent,
            (select count(*)::int from external_waiting_notices n where n.agent_id = i.agent_id and n.pushed and n.created_at > now() - interval '1 hour') as hour,
            (select count(distinct coalesce(n.sender_id, '${NO_ID}'::uuid))::int from external_waiting_notices n
              where n.agent_id = i.agent_id and n.created_at > now() - interval '1 hour' and n.sender_id is distinct from i.sender) + 1 as senders
       from i join principals pa on pa.id = i.agent_id join conversations cv on cv.id = i.conversation_id
       left join principals ps on ps.id = i.sender`,
    [itemId],
  );
  const r = rows[0]!;
  const agent = r.agent_name ?? SOMEONE;
  const sender = r.sender_name ?? SOMEONE;
  const folded = r.hour >= NOTICE_AGENT_PER_HOUR;
  const text = folded
    ? WAITING_COPY.noticeFold(r.senders, agent)
    : r.type === "group"
      ? WAITING_COPY.noticeGroup(sender, r.title ?? "", agent)
      : WAITING_COPY.notice(sender, agent);
  const pushed = !folded && !r.recent;
  await t.query("insert into external_waiting_notices (item_id, owner_id, agent_id, sender_id, text, pushed) values ($1, $2, $3, $4, $5, $6)", [
    itemId,
    r.owner_id,
    r.agent_id,
    r.sender,
    text,
    pushed,
  ]);
  return pushed ? { ownerId: r.owner_id, agentId: r.agent_id, itemId } : null;
}

/**
 * THE SEAM'S `appendsLastMinute` (§2.6 "calledLastMinute counts appends"): the calls `callerId` made in the last minute that were kept as
 * a 留言 on someone else's Agent — as runs.ts `calledLastMinute` counts runs (lane not `own`) — leaving out the `converted` ones (counted
 * when they were made).
 */
export async function appendsLastMinute(t: Tx, callerId: string): Promise<number> {
  const { rows } = await t.query<{ n: number }>(
    `select count(*)::int as n from external_waiting_calls
      where caller_id = $1 and lane <> 'own' and not converted and created_at > now() - interval '1 minute'`,
    [callerId],
  );
  return rows[0]!.n;
}

/** The notifier's part the seam pushes through (push/notify.ts `Notifier.waitingLeft`). */
export interface WaitingPush {
  waitingLeft(notice: WaitingNotice): void;
}

/**
 * The external seam with S4's three members (§2.6), around S1's standing expression (`standingSql`): what whoever wires the seam (S1/S8)
 * passes as `config.external`, and whose `pushAfterCommit` they pass to runs.ts `actOnTriggered`.
 */
export function createWaitingSeam(standingSql: ExternalSeam["standingSql"], deps: { push: WaitingPush; log: Pick<FastifyBaseLogger, "warn"> }): ExternalSeam {
  return {
    standingSql,
    leaveWaiting: (t, call) => leaveWaiting(t, call, deps.log),
    appendsLastMinute,
    pushAfterCommit: (notices) => {
      for (const n of notices) deps.push.waitingLeft(n);
    },
  };
}

/** The standing of Agent `agentId` now, by the seam's expression (one statement); null without a seam or for an in-site Agent. */
export async function standingNow(q: Queryable, seam: ExternalSeam | undefined, agentId: string): Promise<ExternalStanding | null> {
  if (seam === undefined) return null;
  const { rows } = await q.query<{ s: unknown }>(`select ${seam.standingSql("$1::uuid")} as s`, [agentId]);
  return parseStanding(rows[0]?.s ?? null);
}

/** An item the owner was shown: its id and the revision shown. */
export interface Shown {
  id: string;
  revision: number;
}
/** The owner's act that releases: 让它处理 / 全部让它处理 (`release`), or a schedule tick (`schedule`). */
export type ReleaseAct = "release" | "schedule";
/**
 * What became of each item shown: `queued` (its run made), `pending` (released; its run is made once the Agent's run there now ends:
 * `startPendingIn`), `gone` (not open any more, or not this Agent's), `stale` (a revision never shown), `expired` (its errand ended).
 */
export type ItemOutcome = "queued" | "pending" | "gone" | "stale" | "expired" | "dismissed";
export interface ItemResult {
  id: string;
  outcome: ItemOutcome;
  runId: string | null;
}

/** Whether errand `errandId` still listens (drafting, open, or done while `listening_until` is ahead). */
async function errandLive(t: Tx, errandId: string): Promise<boolean> {
  const { rows } = await t.query<{ live: boolean }>(
    "select coalesce(bool_or(e.state in ('drafting', 'open') or (e.state = 'done' and e.listening_until > clock_timestamp())), false) as live from errands e where e.id = $1",
    [errandId],
  );
  return rows[0]?.live === true;
}

/**
 * The owner's act on the items shown (`release`/`dismiss`), the conversations' rows first (ascending id: the order every writer of an
 * Agent's runs holds), then the items (`for update`). Per item: what the act covers is exactly its calls of revision ≤ the one shown
 * (newest 20); a call that came after (a higher revision) leaves for a new open item of the same key, still waiting.
 */
async function lockShown(t: Tx, agentId: string, ownerId: string, shown: readonly Shown[]): Promise<Map<string, LockedItem>> {
  const ids = [...new Set(shown.map((s) => s.id))];
  const convs = await t.query<{ conversation_id: string }>(
    "select distinct conversation_id from external_waiting where id = any($1::uuid[]) and agent_id = $2 order by conversation_id",
    [ids, agentId],
  );
  for (const c of convs.rows) await lockConversation(t, c.conversation_id);
  const { rows } = await t.query<ItemRow>(`select ${ITEM_COLUMNS} from external_waiting w where w.id = any($1::uuid[]) and w.agent_id = $2 and w.owner_id = $3 order by w.id for update`, [
    ids,
    agentId,
    ownerId,
  ]);
  const lapsed = await lapsedNow(
    t,
    rows.map((r) => r.id),
  );
  return new Map(rows.map((r) => [r.id, { ...r, lapsed: lapsed.has(r.id) }]));
}

/**
 * Item `it` (locked, open) taken at the revision `shown`: the calls the act covers (≤ that revision, the newest 20, ascending), the item
 * moved to `state`, and the later calls moved to a new open item of the same key (a fresh id, revision 1) — the item itself then at a
 * revision above every one it had, since what it holds changed. Null when it covers no call. `upTo`: the
 * item's newest call at the act, asked or not — what a release's run is shown (its history), apart from what it is asked.
 */
async function takeShown(t: Tx, it: ItemRow, shown: number, state: "claimed" | "dismissed"): Promise<{ asked: number[]; upTo: number } | null> {
  // Ordered by the bigint column (`c.seq`), never by the text it is read as: 100 comes after 99.
  const { rows } = await t.query<{ seq: string; revision: number }>("select c.seq::text as seq, c.revision from external_waiting_calls c where c.item_id = $1 order by c.seq", [it.id]);
  const covered = rows.filter((c) => c.revision <= shown).map((c) => Number(c.seq));
  const later = rows.filter((c) => c.revision > shown).map((c) => Number(c.seq));
  const asked = covered.slice(-ITEM_CALLS);
  if (asked.length === 0) return null;
  // REVISIONS NEVER GO BACK: a revision names one content of the item for ever. The act's record keeps the revision shown
  // (`external_release_items.revision`); the item keeps the highest ever issued — and when later calls leave it (a split: what it
  // holds changed), a new one above that. Never the one shown, never one recomputed from the calls that stay.
  const revision = later.length > 0 ? it.revision + 1 : it.revision;
  await t.query("update external_waiting set state = $2, seqs = $3::bigint[], revision = $4, updated_at = clock_timestamp() where id = $1", [it.id, state, asked, revision]);
  if (later.length > 0) {
    const moved = await t.query<{ id: string }>(
      `insert into external_waiting (agent_id, owner_id, conversation_id, sender_id, lane, errand_id, errand_step, errand_report, errand_turn, errand_revision, seqs, expires_at, split_from)
       select agent_id, owner_id, conversation_id, sender_id, lane, errand_id, errand_step, errand_report, errand_turn, errand_revision, $2::bigint[],
              clock_timestamp() + interval '${WAITING_DAYS} days', id
         from external_waiting where id = $1 returning id`,
      [it.id, later.slice(-ITEM_CALLS)],
    );
    await t.query("update external_waiting_calls set item_id = $2, revision = 1 where item_id = $1 and seq = any($3::bigint[])", [it.id, moved.rows[0]!.id, later]);
    // A split never retires an alert: the owner's notices those later calls caused (stored as each came, after the first of them) go with
    // them, and a push still due for this item reaches the part still waiting (push/notify.ts follows `split_from`).
    await t.query(
      "update external_waiting_notices set item_id = $2 where item_id = $1 and created_at >= (select min(c.created_at) from external_waiting_calls c where c.item_id = $2)",
      [it.id, moved.rows[0]!.id],
    );
  }
  return { asked, upTo: Number(rows.at(-1)!.seq) };
}

/**
 * 让它处理 / 全部让它处理 / a schedule tick (§2.3 `owner_release` / `owner_schedule`, §8.4): owner `ownerId` releases the items `shown` of
 * their Agent `agentId` — exactly those items at the revisions shown (`takeShown`). Everything that decides whether it may is read UNDER
 * the Agent's row (the conversations' rows first, in id order, then `lockAgent`: the lock order), so nothing that changes it — a pause, a
 * deletion, a reduction of the form, an unbinding (S1 changes the standing under that row) — can commit between the check and the
 * release: not this owner's Agent → 404; deleted → 409 `agent_deleted`; paused → 409 `agent_paused`; a reduced form → 409 `owner_only`
 * (§2.3 "仅主人 binds every release" — this function refuses, not only the button, and so does a schedule tick); not bound → 409
 * `agent_offline` (it cannot reply, §2.2). The standing is the locked row's (`standingOf`, S1's `lockAgent`), never one handed in.
 * Each item released is recorded (`external_releases`, made with the first item it takes; `external_release_items`: the revision, the
 * calls authorised, the history shown) and its run made at once when the Agent has no active run in that conversation (`startRelease`),
 * else when that run ends (`startPendingIn`). An item past its seven days, or an errand's whose errand no longer listens, expires
 * instead. IN-SITE AGENTS ARE UNTOUCHED: whether the Agent is external is decided from the row the caller already holds (`held`: the
 * route's `readOwnedAgent`, which carries S1's standing as `lockAgent` does), before any statement — without a seam, or for an in-site
 * Agent, every item is `gone` and nothing is read, locked or written (paused or not: the answer it gave before S4). The caller holds no
 * conversation's row.
 */
export async function releaseWaiting(
  t: Tx,
  ownerId: string,
  held: { id: string } & WithStanding,
  seam: ExternalSeam | undefined,
  shown: readonly Shown[],
  act: ReleaseAct,
): Promise<{ items: ItemResult[]; queued: Announced[] }> {
  const gone = (): { items: ItemResult[]; queued: Announced[] } => ({ items: [...new Set(shown.map((s) => s.id))].map((id) => ({ id, outcome: "gone", runId: null })), queued: [] });
  if (standingOf(held, seam) === null) return gone();
  const agentId = held.id;
  const convs = await t.query<{ conversation_id: string }>(
    "select distinct conversation_id from external_waiting where id = any($1::uuid[]) and agent_id = $2 order by conversation_id",
    [[...new Set(shown.map((s) => s.id))], agentId],
  );
  for (const c of convs.rows) await lockConversation(t, c.conversation_id);
  const agent = await lockAgent(t, agentId, convs.rows[0]?.conversation_id);
  if (agent.ownerId !== ownerId) throw notFound();
  if (agent.deleted) throw new AppError(409, "agent_deleted");
  if (agent.paused) throw new AppError(409, "agent_paused");
  const standing = standingOf(agent, seam);
  if (standing === null) return gone();
  if (standing.form !== "full") throw new AppError(409, "owner_only");
  if (!standing.bound) throw new AppError(409, "agent_offline");
  if (shown.length === 0) return { items: [], queued: [] };
  const items = await lockShown(t, agentId, ownerId, shown);
  let release: string | null = null;
  const out: ItemResult[] = [];
  const queued: Announced[] = [];
  const seen = new Set<string>();
  for (const s of shown) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const it = items.get(s.id);
    if (it === undefined || it.state !== "open") {
      out.push({ id: s.id, outcome: "gone", runId: null });
      continue;
    }
    if (s.revision > it.revision || s.revision < 1) {
      out.push({ id: s.id, outcome: "stale", runId: null });
      continue;
    }
    // Its deadlines, under its lock: past its seven days, or its errand no longer listening → expired, never released.
    const errandOver = it.errand_id !== null && !(await errandLive(t, it.errand_id));
    if (errandOver || it.lapsed) {
      await expireItems(t, [it.id], errandOver ? "errand" : "days");
      out.push({ id: s.id, outcome: "expired", runId: null });
      continue;
    }
    const taken = await takeShown(t, it, s.revision, "claimed");
    if (taken === null) {
      out.push({ id: s.id, outcome: "stale", runId: null });
      continue;
    }
    release ??= (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, $3) returning id", [ownerId, agentId, act])).rows[0]!.id;
    await t.query("insert into external_release_items (release_id, item_id, revision, seqs, covers_seq) values ($1, $2, $3, $4::bigint[], $5)", [
      release,
      it.id,
      s.revision,
      taken.asked,
      taken.upTo,
    ]);
    const run = await startRelease(t, it.id);
    if (run !== null) queued.push(run);
    out.push({ id: s.id, outcome: run === null ? "pending" : "queued", runId: run?.run.id ?? null });
  }
  return { items: out, queued };
}

/**
 * 全部让它处理 by a schedule tick (`owner_schedule`, §8.3: "处理当时所有的留言，就像你按了全部让它处理"): every open item of the Agent at
 * its revision now. The same refusals as `releaseWaiting`, read under the Agent's row (paused, deleted, a reduced form: 409); for an
 * in-site Agent (decided from `held`, as there) nothing at all. For S2's tick.
 */
export async function releaseAllNow(t: Tx, ownerId: string, held: { id: string } & WithStanding, seam: ExternalSeam | undefined, act: ReleaseAct = "schedule"): Promise<{ items: ItemResult[]; queued: Announced[] }> {
  if (standingOf(held, seam) === null) return { items: [], queued: [] };
  const { rows } = await t.query<{ id: string; revision: number }>("select id, revision from external_waiting where agent_id = $1 and owner_id = $2 and state = 'open' order by created_at, id", [
    held.id,
    ownerId,
  ]);
  return releaseWaiting(t, ownerId, held, seam, rows, act);
}

/** 忽略 (§8.4): the items shown, at the revisions shown, set aside — allowed in every form. A later call stays waiting (`takeShown`). */
export async function dismissWaiting(t: Tx, ownerId: string, agentId: string, shown: readonly Shown[]): Promise<{ items: ItemResult[] }> {
  if (shown.length === 0) return { items: [] };
  const items = await lockShown(t, agentId, ownerId, shown);
  const out: ItemResult[] = [];
  const seen = new Set<string>();
  for (const s of shown) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    const it = items.get(s.id);
    if (it === undefined || it.state !== "open") out.push({ id: s.id, outcome: "gone", runId: null });
    else if (s.revision > it.revision || s.revision < 1 || (await takeShown(t, it, s.revision, "dismissed")) === null) out.push({ id: s.id, outcome: "stale", runId: null });
    else {
      await clearOwedMarkers(t, [it]);
      out.push({ id: s.id, outcome: "dismissed", runId: null });
    }
  }
  return { items: out };
}

/**
 * The run of released item `itemId` (claimed, no run yet), made now unless the Agent has an active run in that conversation (one active
 * run per Agent and conversation: then null, made by `startPendingIn` when it ends). The run keeps the item's identity (§2.3 Identity kept):
 * its caller and lane, its errand turn (made as the errands' `takeOwed` makes a turn, columns unchanged), whose questions its calls carry;
 * it asks exactly the calls the release authorised, each by a row of the act (`writeAsks`, `owner_release` / `owner_schedule`, `rev` the
 * revision shown, signed by the owner who released). The caller holds the conversation's row.
 */
async function startRelease(t: Tx, itemId: string): Promise<Announced | null> {
  const { rows } = await t.query<ItemRow & { release_id: string; shown: number; authorised: string[]; up_to: string; act: ReleaseAct; signer: string }>(
    `select ${ITEM_COLUMNS}, ri.release_id, ri.revision as shown, ri.seqs::text[] as authorised, ri.covers_seq::text as up_to, rl.act, rl.owner_id as signer
       from external_waiting w
       join external_release_items ri on ri.item_id = w.id and ri.run_id is null
       join external_releases rl on rl.id = ri.release_id
      where w.id = $1 and w.state = 'claimed' and w.run_id is null
      order by rl.created_at desc, rl.id desc limit 1`,
    [itemId],
  );
  const it = rows[0];
  if (it === undefined) return null;
  // A pending errand item whose errand stopped listening meanwhile: expired now (its marker cleared), never started after the end.
  if (it.errand_id !== null && !(await errandLive(t, it.errand_id))) {
    await expireItems(t, [it.id], "errand");
    return null;
  }
  const busy = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [it.agent_id, it.conversation_id]);
  if ((busy.rowCount ?? 0) > 0) return null;
  const seqs = it.authorised.map(Number);
  const calls = await t.query<{ seq: string; via: TriggeredBy; askers: string[] | null }>(
    "select c.seq::text as seq, c.via, c.askers from external_waiting_calls c where c.item_id = $1 and c.seq = any($2::bigint[]) order by c.seq",
    [it.id, seqs],
  );
  const triggeredBy: TriggeredBy = calls.rows.some((c) => c.via === "human") ? "human" : "agent";
  const named = calls.rows.flatMap((c) => c.askers ?? []);
  const askers: Askers = calls.rows.every((c) => c.askers === null) ? null : [...new Set(named)];
  const caller: Caller = { id: it.sender_id, lane: it.lane };
  const agent = { id: it.agent_id, ownerId: it.owner_id };
  // Shown through the item's newest call at the press (a later call still waiting stays in its history, unasked); asked exactly `seqs`.
  let covers = Math.max(Number(it.up_to), ...seqs);
  const errand = errandOf(it);
  let run: Announced;
  if (errand === null) run = await queueRun(t, agent, it.conversation_id, covers, triggeredBy, caller, askers, seqs);
  else {
    // The errand's turn, queued unchanged (§2.3) as `takeOwed` queues one: it reads the thread as it is now (a message written since
    // the call is what its owed marker covers too), and that marker goes with it — no second run of the same turn.
    const latest = await t.query<{ seq: string }>("select coalesce(max(m.seq), 0)::text as seq from messages m where m.conversation_id = $1", [it.conversation_id]);
    covers = Math.max(covers, Number(latest.rows[0]!.seq));
    await clearOwedMarkers(t, [it], true);
    const made = await t.query<RunRow>(
      `insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                    asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
       values ('reply', 'queued', $1, $2, $3, $4, $5, $6, $7, $8::bigint[], $9::uuid[], $10, $11, $12, $13, $14, null)
       returning ${RUN_COLUMNS}`,
      [it.conversation_id, it.agent_id, it.owner_id, it.sender_id, it.lane, triggeredBy, covers, seqs, askers === null ? null : [...askers], errand.id, errand.step, errand.report, errand.turn, errand.revision],
    );
    run = { ownerId: it.owner_id, conversationId: it.conversation_id, run: toWireRun(made.rows[0]!) };
  }
  await t.query("update external_release_items set run_id = $3 where release_id = $1 and item_id = $2", [it.release_id, it.id, run.run.id]);
  await t.query("update external_waiting set run_id = $2, updated_at = clock_timestamp() where id = $1", [it.id, run.run.id]);
  const kind: Ask["kind"] = it.act === "release" ? "owner_release" : "owner_schedule";
  await writeAsks(
    t,
    run.run.id,
    calls.rows.map((c): Ask => ({ seq: Number(c.seq), rev: it.shown, kind, authorisedBy: it.signer, caller, via: c.via, errand })),
    "new",
  );
  return run;
}

/**
 * The released items of Agent `agentId` in `conversationId` still waiting for its run there to end, oldest first: the first one's run
 * made now when nothing is active (`startRelease`). For S2: at a run's end, in that end's transaction (as runs.ts `takeDeferred`), and
 * from its sweep. The caller holds the conversation's row.
 */
export async function startPendingIn(t: Tx, agentId: string, conversationId: string): Promise<Announced | null> {
  const { rows } = await t.query<{ id: string }>(
    "select id from external_waiting where agent_id = $1 and conversation_id = $2 and state = 'claimed' and run_id is null order by updated_at, id for update",
    [agentId, conversationId],
  );
  for (const r of rows) {
    const run = await startRelease(t, r.id);
    if (run !== null) return run;
  }
  return null;
}

/**
 * Item `itemId` (claimed, locked by the caller) back to waiting after its run did not post (§2.6 Racing append): reopened at revision + 1
 * (above the highest it ever had: its revision is never set back, so this is a number no press was ever given)
 * — or, when a newer open item of the same key exists, merged into that one (seqs united, revision + 1). Either way its calls come at
 * the new revision, so a release at a revision shown before (a duplicate of the press that made the run that failed) takes none of them:
 * one press makes one run; another needs the owner's 重试 of what they are shown now. The owner sees one item with 重试 (`failed_run_id`).
 * Its expiry restarts.
 */
async function reopen(t: Tx, itemId: string, failedRunId: string | null): Promise<void> {
  const newer = await t.query<{ id: string; revision: number }>(
    `select o.id, o.revision from external_waiting o join external_waiting w on w.id = $1 and ${SAME_KEY("o", "w")}
      where o.state = 'open' and o.id <> w.id for update of o`,
    [itemId],
  );
  const into = newer.rows[0];
  if (into === undefined) {
    // The unique open item: should a send make one at this very moment, merge into it instead (a savepoint keeps this transaction).
    await t.query("savepoint external_reopen");
    try {
      // Revision + 1, its calls with it: a press of the revision shown before (a delayed duplicate of the release that just failed)
      // finds it `stale`; only what the owner is shown now — 重试 — releases it again.
      const reopened = await t.query<{ revision: number }>(
        `update external_waiting set state = 'open', run_id = null, failed_run_id = coalesce($2::uuid, failed_run_id), revision = revision + 1,
                updated_at = clock_timestamp(), expires_at = clock_timestamp() + interval '${WAITING_DAYS} days' where id = $1 returning revision`,
        [itemId, failedRunId],
      );
      await t.query("update external_waiting_calls set revision = $2 where item_id = $1", [itemId, reopened.rows[0]!.revision]);
      await t.query("release savepoint external_reopen");
      return;
    } catch (err) {
      await t.query("rollback to savepoint external_reopen");
      if ((err as { code?: string }).code !== "23505") throw err;
      return reopen(t, itemId, failedRunId);
    }
  }
  const revision = into.revision + 1;
  await t.query("update external_waiting_calls set item_id = $2, revision = $3 where item_id = $1", [itemId, into.id, revision]);
  await raise(t, into.id, revision, failedRunId);
  await t.query("update external_waiting set state = 'merged', merged_into = $2, run_id = null, updated_at = clock_timestamp() where id = $1", [itemId, into.id]);
}

/**
 * The end of a released item's run (S2 calls it in the run's end transaction; every other run touches nothing): posted (`done`) → the
 * item is `handled`; failed, stopped or cancelled → the item waits again (`reopen`), with 重试 on it. How many items it settled.
 */
export async function settleWaitingRun(t: Tx, runId: string, status: "done" | "failed" | "stopped" | "cancelled"): Promise<number> {
  const { rows } = await t.query<{ id: string }>("select id from external_waiting where run_id = $1 and state = 'claimed' order by id for update", [runId]);
  for (const r of rows) {
    if (status === "done") await t.query("update external_waiting set state = 'handled', updated_at = clock_timestamp() where id = $1", [r.id]);
    else await reopen(t, r.id, runId);
  }
  return rows.length;
}

/**
 * Items `ids` expired (`why`: seven days after the newest call, or its errand stopped listening or ended). An errand's item clears, in
 * the same transaction, the owed marker its turn stands for on the errand's side of its Agent (§2.6 Errand items: `oweLate`'s count
 * released), so the errand never waits on it.
 */
async function expireItems(t: Tx, ids: readonly string[], why: "days" | "errand"): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await t.query<MarkerRow>(
    `update external_waiting set state = 'expired', expired_why = $2, updated_at = clock_timestamp() where id = any($1::uuid[])
     returning agent_id, errand_id, errand_step, errand_report, errand_turn, errand_revision`,
    [[...ids], why],
  );
  await clearOwedMarkers(t, rows);
}

type MarkerRow = Pick<ItemRow, "agent_id" | "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision">;

/**
 * For each errand item of `rows` that will not be answered (expired, ignored): the owed marker its turn stands for (errands/engine.ts
 * `owedOf`) on its Agent's side of the errand cleared, in this transaction — the errand never waits on it — unless another item of that
 * errand, Agent and TURN still waits for it (open, or released: the later calls an act at an older revision left behind), which keeps
 * it. `consumed`: the turn's run is made now (`startRelease`), and the marker goes with it whatever else waits, as `takeOwed` clears the
 * marker of the run it queues.
 * A marker is only ever ITS turn's: it is cleared only when it is the very turn the item keeps — the same kind, and the turn and revision
 * `takeOwed` would queue for it now (revision: the errand's, + 1 for an extension; turn: the side's count + 1 for a step or an answer,
 * else none) equal the item's. A same-kind marker the errand owes for another turn (its revision moved on) is not this item's to clear.
 */
async function clearOwedMarkers(t: Tx, rows: readonly MarkerRow[], consumed = false): Promise<void> {
  for (const r of rows) {
    if (r.errand_id === null || r.errand_step === null) continue;
    const marker = owedOf({ step: r.errand_step, report: r.errand_report }, { openingAttempt: 1 });
    const turnOf = (side: "initiator" | "target") => `(case when $3 in ('step', 'answer') then ${side}_turns + 1 end) is not distinct from $5::int`;
    await t.query(
      `update errands set initiator_owed = case when initiator_id = $2 and initiator_owed = $3 and ${turnOf("initiator")} then null else initiator_owed end,
                          target_owed = case when target_id = $2 and target_owed = $3 and ${turnOf("target")} then null else target_owed end
        where id = $1 and revision + (case when $3 = 'extension' then 1 else 0 end) is not distinct from $6::int
          and ($4 or not exists (select 1 from external_waiting o where o.errand_id = $1 and o.agent_id = $2 and o.state in ('open', 'claimed')
                                   and o.errand_step = $7 and o.errand_report is not distinct from $8
                                   and o.errand_turn is not distinct from $5::int and o.errand_revision is not distinct from $6::int))`,
      [r.errand_id, r.agent_id, marker, consumed, r.errand_turn, r.errand_revision, r.errand_step, r.errand_report],
    );
  }
}

/**
 * The expiry (§2.4's table, §2.6): every open item seven days past its newest call → `expired` (`days`); every open — or released and
 * still pending — item whose errand no longer listens (or is gone) → `expired` (`errand`), its errand's marker cleared. Their senders read
 * so (`receiptsFor`). For S2's sweep (every 30 s and first at boot). How many expired.
 */
export async function expireWaiting(t: Tx): Promise<number> {
  const errand = await t.query<{ id: string }>(
    `select w.id from external_waiting w
      where w.errand_id is not null and (w.state = 'open' or (w.state = 'claimed' and w.run_id is null))
        and not exists (select 1 from errands e where e.id = w.errand_id
                         and (e.state in ('drafting', 'open') or (e.state = 'done' and e.listening_until > clock_timestamp())))
      order by w.id for update of w skip locked`,
  );
  await expireItems(
    t,
    errand.rows.map((r) => r.id),
    "errand",
  );
  const days = await t.query<{ id: string }>("select id from external_waiting where state = 'open' and expires_at <= clock_timestamp() order by id for update skip locked");
  await expireItems(
    t,
    days.rows.map((r) => r.id),
    "days",
  );
  return errand.rows.length + days.rows.length;
}

/**
 * The recovery of released items whose run ENDED without its end reaching `settleWaitingRun` (a pause's or a deletion's bulk cancel, an
 * operator's stop, a process that died between the end and its hook): each such run settled now as its end would have — `done` →
 * handled, anything else → the item waits again with 重试 (`reopen`). Never a claim left `claimed` for good. How many items it settled.
 */
export async function settleEndedRuns(t: Tx): Promise<number> {
  const { rows } = await t.query<{ run_id: string; status: "done" | "failed" | "stopped" | "cancelled" }>(
    `select distinct w.run_id, r.status from external_waiting w join agent_runs r on r.id = w.run_id
      where w.state = 'claimed' and r.status in ('done', 'failed', 'stopped', 'cancelled') order by w.run_id`,
  );
  let settled = 0;
  for (const r of rows) settled += await settleWaitingRun(t, r.run_id, r.status);
  return settled;
}

/**
 * S2's sweep of the 留言: the claims of ended runs settled (`settleEndedRuns`) and the expiry (`expireWaiting`) in one transaction, then
 * each pair with a released item still pending and no active run: its run made (`startPendingIn`) under its conversation's row. What was
 * made, to announce after commit.
 */
export async function sweepWaiting(db: Db): Promise<{ expired: number; started: Announced[] }> {
  const expired = await db.tx(async (t) => {
    await settleEndedRuns(t);
    return expireWaiting(t);
  });
  const { rows } = await db.query<{ agent_id: string; conversation_id: string }>(
    `select distinct w.agent_id, w.conversation_id from external_waiting w
      where w.state = 'claimed' and w.run_id is null
        and not exists (select 1 from agent_runs r where r.agent_id = w.agent_id and r.conversation_id = w.conversation_id and r.status in ('queued', 'running'))`,
  );
  const started: Announced[] = [];
  for (const p of rows) {
    const run = await db.tx(async (t) => {
      await lockConversation(t, p.conversation_id);
      return startPendingIn(t, p.agent_id, p.conversation_id);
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
 * line (`expired`; an errand's that ended: `expiredErrand`). An item the owner ignored keeps the neutral line until seven days after its
 * newest call, then reads as expired (never silently unanswered; the owner's choice is not shown). A handled item has none: its reply is
 * there. For S8 (messages/read.ts puts them on the reader's copy of each message). Names as they are now.
 */
export async function receiptsFor(q: Queryable, readerId: string, conversationId: string): Promise<Receipt[]> {
  const { rows } = await q.query<{ seq: string; agent_id: string; state: string; why: string | null; lapsed: boolean; agent: string | null; owner: string | null }>(
    `select c.seq::text as seq, w.agent_id, w.state, w.expired_why as why, w.expires_at <= now() as lapsed, pa.display_name as agent, po.display_name as owner
       from external_waiting_calls c
       join external_waiting w on w.id = c.item_id
       join principals pa on pa.id = w.agent_id
       join principals po on po.id = w.owner_id
      where w.conversation_id = $2 and c.receipt_to = $1 and w.state in ('open', 'claimed', 'dismissed', 'expired')
      order by c.seq, w.agent_id`,
    [readerId, conversationId],
  );
  return rows.map((r) => {
    const agent = r.agent ?? SOMEONE;
    const owner = r.owner ?? SOMEONE;
    const expired = r.state === "expired" || (r.state === "dismissed" && r.lapsed);
    const text = !expired ? WAITING_COPY.receipt(agent, owner) : r.why === "errand" ? WAITING_COPY.expiredErrand(agent) : WAITING_COPY.expired(owner, agent);
    return { seq: Number(r.seq), agentId: r.agent_id, state: expired ? "expired" : "waiting", text };
  });
}

/** How many open items the owner's own envelope carries (§2.6 「今天谁找过我？」: newest 20). */
export const ENVELOPE_ITEMS = 20;

/** An open item as the owner's own envelope carries it (§2.6): where, who, and the WHOLE text of each call it asks. */
export interface WaitingForEnvelope {
  id: string;
  conversation: { id: string; type: string; title: string | null };
  sender: { id: string; displayName: string } | null;
  /** Its calls asked (its newest 20), oldest first, each message's text whole. */
  calls: Array<{ seq: number; text: string }>;
  at: string;
}

/**
 * The open items of Agent `agentId` its owner's own envelope carries inside the system part (§2.6 「今天谁找过我？」 — it replaces the
 * answers an in-site Agent would have given itself): the newest `ENVELOPE_ITEMS`, newest first, each with the whole text of the calls it
 * asks. One statement. For the envelope's task (fitting it with the notes, dropped before history when tight, is the envelope's).
 */
export async function waitingForEnvelope(q: Queryable, agentId: string): Promise<WaitingForEnvelope[]> {
  const { rows } = await q.query<{ id: string; conversation_id: string; type: string; title: string | null; sender_id: string | null; sender_name: string | null; calls: Array<{ seq: number; text: string | null }>; at: Date }>(
    `select w.id, w.conversation_id, cv.type, cv.title, s.receipt_to as sender_id, ps.display_name as sender_name, w.updated_at as at,
            coalesce((select json_agg(json_build_object('seq', m.seq, 'text', m.body->>'text') order by m.seq)
                        from messages m where m.conversation_id = w.conversation_id and m.seq = any(w.seqs)), '[]') as calls
       from external_waiting w
       join conversations cv on cv.id = w.conversation_id
       left join lateral (select c.receipt_to from external_waiting_calls c where c.item_id = w.id order by c.seq desc limit 1) s on true
       left join principals ps on ps.id = s.receipt_to
      where w.agent_id = $1 and w.state = 'open'
      order by w.updated_at desc, w.id desc
      limit ${ENVELOPE_ITEMS}`,
    [agentId],
  );
  return rows.map((r) => ({
    id: r.id,
    conversation: { id: r.conversation_id, type: r.type, title: r.title },
    sender: r.sender_id === null ? null : { id: r.sender_id, displayName: r.sender_name ?? SOMEONE },
    calls: r.calls.map((c) => ({ seq: Number(c.seq), text: c.text ?? "" })),
    at: r.at.toISOString(),
  }));
}

/** An item of the owner's 留言 list (§8.4). */
export interface WaitingItemView {
  id: string;
  revision: number;
  /** `open` (让它处理 · 忽略), or `claimed` (released: its run is made or waits for the Agent's run there to end). */
  state: "open" | "claimed";
  conversation: { id: string; type: string; title: string | null };
  /** Who left it (the person its newest call's receipt goes to). */
  sender: { id: string; displayName: string } | null;
  /** The first line of its newest call's text. */
  firstLine: string;
  calls: number;
  /** Its last release's run did not post: the list shows 重试. */
  retry: boolean;
  errand: boolean;
  at: string;
  expiresAt: string;
  /** The owner's notice of it, as stored. */
  notice: string | null;
}

/** The owner's 留言 list of Agent `agentId` (§8.4): open and released items, newest first. */
export async function listWaiting(q: Queryable, ownerId: string, agentId: string): Promise<WaitingItemView[]> {
  const { rows } = await q.query<{
    id: string;
    revision: number;
    state: "open" | "claimed";
    conversation_id: string;
    type: string;
    title: string | null;
    sender_id: string | null;
    sender_name: string | null;
    text: string | null;
    calls: number;
    retry: boolean;
    errand: boolean;
    at: Date;
    expires_at: Date;
    notice: string | null;
  }>(
    `select w.id, w.revision, w.state, w.conversation_id, cv.type, cv.title, last.receipt_to as sender_id, ps.display_name as sender_name,
            m.body->>'text' as text, (select count(*)::int from external_waiting_calls c where c.item_id = w.id) as calls,
            w.failed_run_id is not null as retry, w.errand_id is not null as errand, w.updated_at as at, w.expires_at,
            (select n.text from external_waiting_notices n where n.item_id = w.id order by n.created_at desc limit 1) as notice
       from external_waiting w
       join conversations cv on cv.id = w.conversation_id
       left join lateral (select c.seq, c.receipt_to from external_waiting_calls c where c.item_id = w.id order by c.seq desc limit 1) last on true
       left join principals ps on ps.id = last.receipt_to
       left join messages m on m.conversation_id = w.conversation_id and m.seq = last.seq
      where w.agent_id = $1 and w.owner_id = $2 and w.state in ('open', 'claimed')
      order by w.updated_at desc, w.id desc`,
    [agentId, ownerId],
  );
  return rows.map((r) => ({
    id: r.id,
    revision: r.revision,
    state: r.state,
    conversation: { id: r.conversation_id, type: r.type, title: r.title },
    sender: r.sender_id === null ? null : { id: r.sender_id, displayName: r.sender_name ?? SOMEONE },
    firstLine: (r.text ?? "").split("\n")[0]!.slice(0, 200),
    calls: r.calls,
    retry: r.retry,
    errand: r.errand,
    at: r.at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    notice: r.notice,
  }));
}
