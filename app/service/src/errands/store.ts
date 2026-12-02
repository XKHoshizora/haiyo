import type { EndedRuns } from "../agents/group-leave.ts";
import { lockActiveRuns, RUN_COLUMNS, toWireRun, type RunRow } from "../agents/runs.ts";
import type { Queryable, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { handleOf } from "../principals/store.ts";
import { closedBySubject } from "../social/reach.ts";
import type {
  DeliveryKind,
  Disclosed,
  DisclosedNote,
  EndCause,
  EndReason,
  ErrandRow,
  ErrandStep,
  LineCode,
  Owed,
  QueuedTurn,
  ReportKind,
  RunErrand,
  Side,
} from "./types.ts";

/**
 * Errands (托办), ring 1: all SQL of the `errands` row and its children (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.2).
 * Every function takes the caller's transaction or connection; none takes a conversation row or an Agent row; none logs. In the lock
 * order the `errands` row comes after `agent_contacts` and before run rows (L2: a transaction that holds a run row and will touch an
 * errand took the errand first). FROZEN from Step 0's merge.
 */

/** Columns of `errands e` as `ErrandRow` reads them. */
const ERRAND_COLUMNS = `e.id, e.owner_id, e.initiator_id, e.target_id, e.target_owner_id, e.own_conversation_id, e.conversation_id, e.strong,
  e.state, e.end_reason, e.end_cause, e.end_side, e.ended_by, e.opening_text, e.opening_attempt, e.hold_until, e.revision,
  e.notes_revision, e.notes_started_at, e.thread_seq::text as thread_seq, e.next_side, e.initiator_turns, e.target_turns,
  e.initiator_searches, e.target_searches, e.initiator_reports, e.target_reports, e.initiator_late, e.target_late, e.extensions,
  e.waits, e.initiator_owed, e.target_owed, e.requeued, e.idle_since, e.created_at, e.opened_at, e.ended_at, e.listening_until`;

type Raw = Record<string, any>;

function toErrand(r: Raw): ErrandRow {
  return {
    id: r.id,
    ownerId: r.owner_id,
    initiatorId: r.initiator_id,
    targetId: r.target_id,
    targetOwnerId: r.target_owner_id,
    ownConversationId: r.own_conversation_id,
    conversationId: r.conversation_id,
    strong: r.strong,
    state: r.state,
    endReason: r.end_reason,
    endCause: r.end_cause,
    endSide: r.end_side,
    endedBy: r.ended_by,
    openingText: r.opening_text,
    openingAttempt: r.opening_attempt,
    holdUntil: r.hold_until,
    revision: r.revision,
    notesRevision: r.notes_revision,
    notesStartedAt: r.notes_started_at,
    threadSeq: Number(r.thread_seq),
    nextSide: r.next_side,
    initiatorTurns: r.initiator_turns,
    targetTurns: r.target_turns,
    initiatorSearches: r.initiator_searches,
    targetSearches: r.target_searches,
    initiatorReports: r.initiator_reports,
    targetReports: r.target_reports,
    initiatorLate: r.initiator_late,
    targetLate: r.target_late,
    extensions: r.extensions,
    waits: r.waits,
    initiatorOwed: r.initiator_owed,
    targetOwed: r.target_owed,
    requeued: r.requeued,
    idleSince: r.idle_since,
    createdAt: r.created_at,
    openedAt: r.opened_at,
    endedAt: r.ended_at,
    listeningUntil: r.listening_until,
  };
}

/** A side as a column prefix: only these two literals are ever spliced into SQL. */
function prefix(side: Side): "initiator" | "target" {
  if (side !== "initiator" && side !== "target") throw new Error("errands: not a side");
  return side;
}

/** The markers by rank, highest first: `owe` keeps the higher of two. */
const OWED_RANK: readonly Owed[] = ["extension", "opening", "rewrite", "step", "answer", "final", "interim", "late"];
/** The only markers the target's side takes. */
const TARGET_OWED: ReadonlySet<Owed> = new Set(["answer", "final", "late"]);
/** Markers of a run in the owner's own conversation (the rest are in S). */
const OWN_OWED: ReadonlySet<Owed> = new Set(["opening", "rewrite"]);
/** The states that admit each marker. */
const ADMITS: Readonly<Record<Owed, readonly string[]>> = {
  opening: ["drafting"],
  rewrite: ["drafting"],
  extension: ["open"],
  step: ["open"],
  answer: ["open"],
  interim: ["open"],
  final: ["open", "done"],
  late: ["open", "done"],
};
/** The run's `errand_step` of each marker. */
const STEP_OF: Readonly<Record<Owed, ErrandStep>> = {
  opening: "opening",
  rewrite: "opening",
  extension: "extension",
  step: "step",
  answer: "answer",
  interim: "report",
  final: "report",
  late: "report",
};

/** The errand's row, locked `for update`; null when there is none. */
export async function lockErrand(t: Tx, id: string): Promise<ErrandRow | null> {
  const { rows } = await t.query(`select ${ERRAND_COLUMNS} from errands e where e.id = $1 for update`, [id]);
  return rows[0] ? toErrand(rows[0]) : null;
}

/** The errand's row as it is now; null when there is none. */
export async function readErrand(q: Queryable, id: string): Promise<ErrandRow | null> {
  const { rows } = await q.query(`select ${ERRAND_COLUMNS} from errands e where e.id = $1`, [id]);
  return rows[0] ? toErrand(rows[0]) : null;
}

/**
 * What run `runId` is of its errand, from its own row (`agent_runs`); null for a run with no errand (or none at all), and for a run that
 * names an errand its Agent is no party to (neither its initiator nor its target): such a run is no errand's and can change none.
 */
export async function errandOfRun(q: Queryable, runId: string): Promise<RunErrand | null> {
  const { rows } = await q.query<{
    errand_id: string;
    errand_step: ErrandStep;
    errand_report: ReportKind | null;
    side: Side;
    errand_turn: number | null;
    errand_revision: number | null;
    errand_thread_seq: string | null;
  }>(
    `select r.errand_id, r.errand_step, r.errand_report, case when r.agent_id = e.initiator_id then 'initiator' else 'target' end as side,
            r.errand_turn, r.errand_revision, r.errand_thread_seq::text as errand_thread_seq
       from agent_runs r join errands e on e.id = r.errand_id
      where r.id = $1 and r.agent_id in (e.initiator_id, e.target_id)`,
    [runId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    errandId: r.errand_id,
    step: r.errand_step,
    report: r.errand_report,
    side: r.side,
    turn: r.errand_turn,
    revision: r.errand_revision,
    threadSeq: r.errand_thread_seq === null ? null : Number(r.errand_thread_seq),
  };
}

/**
 * Whether report run `runId` has nothing left to write: its report's `errand_reports` row stands (fix round 3). For an `interim` or a
 * `late`, a row of its errand, its side and its kind made since the run began (`started_at`; a run that never started wrote none) — an
 * Agent's report runs of one errand follow one another in one conversation (one active run there), so such a row is this run's. For a
 * `final`, any final of its side: there is only ever one (`addReport`), so once it stands the run owes nothing, whoever wrote it. False
 * for a run that is no report, names no errand, is of an Agent no party to its errand (`errandOfRun`'s rule), or does not exist. The one
 * place the sweep and recovery ask it, so that a report whose row stands is ended `done`, never requeued or written twice.
 */
export async function reportWritten(q: Queryable, runId: string): Promise<boolean> {
  const { rows } = await q.query<{ written: boolean }>(
    `select exists (
       select 1 from agent_runs r
         join errands e on e.id = r.errand_id
         join errand_reports p on p.errand_id = e.id and p.kind = r.errand_report
              and p.side = case when r.agent_id = e.initiator_id then 'initiator' when r.agent_id = e.target_id then 'target' end
        where r.id = $1 and r.errand_step = 'report' and (p.kind = 'final' or p.created_at >= r.started_at)
     ) as written`,
    [runId],
  );
  return rows[0]!.written;
}

/**
 * The atomic claim of a turn: (side, turn, revision, thread position) on the errand's row, one statement. True iff it updated the row:
 * the side's count and `thread_seq` raised by one, `next_side` set, `requeued` cleared, `idle_since` now when `idle` (else null).
 */
export async function claimTurn(
  t: Tx,
  c: { errandId: string; side: Side; turn: number; revision: number; threadSeq: number; next: Side | null; idle: boolean },
): Promise<boolean> {
  const s = prefix(c.side);
  const { rowCount } = await t.query(
    `update errands set ${s}_turns = ${s}_turns + 1, thread_seq = thread_seq + 1, next_side = $2, requeued = false,
            idle_since = case when $3::boolean then now() end
      where id = $1 and state = 'open' and next_side = $4 and ${s}_turns = $5::int - 1 and revision = $6 and thread_seq = $7`,
    [c.errandId, c.next, c.idle, c.side, c.turn, c.revision, c.threadSeq],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * A message of `side` counted on an open errand outside a claim: its count and `thread_seq` raised, `next_side` set, not idle, and the
 * retry free again (`requeued` cleared: the run whose work this records succeeded, so a later run's first loss is requeued once).
 */
export async function countMessage(t: Tx, errandId: string, side: Side, next: Side | null): Promise<void> {
  const s = prefix(side);
  await t.query(
    `update errands set ${s}_turns = ${s}_turns + 1, thread_seq = thread_seq + 1, next_side = $2, idle_since = null, requeued = false
      where id = $1 and state = 'open'`,
    [errandId, next],
  );
}

/** SQL: the states of `errands e` that admit marker column `col`'s value (the one rule of `owe` and `takeOwed`, `ADMITS`). */
const admittedSql = (col: string): string =>
  `(case when ${col} in ('opening', 'rewrite') then e.state = 'drafting'
         when ${col} in ('extension', 'step', 'answer', 'interim') then e.state = 'open'
         when ${col} in ('final', 'late') then e.state in ('open', 'done')
         else false end)`;

/**
 * Sets `side`'s marker to `what`, keeping the one there when it ranks higher (`OWED_RANK`) — only while the errand's state admits `what`
 * (`opening`, `rewrite`: drafting; `extension`, `step`, `answer`, `interim`: open; `final`, `late`: open or done); otherwise nothing is
 * written, so no marker an errand can never run is left on its row. The target's side takes `answer`, `final` and `late` only, the
 * initiator's never `answer`: anything else throws.
 */
export async function owe(t: Tx, errandId: string, side: Side, what: Owed): Promise<void> {
  const s = prefix(side);
  if (!OWED_RANK.includes(what)) throw new Error("errands: not a marker");
  if (s === "target" ? !TARGET_OWED.has(what) : what === "answer") throw new Error(`errands: the ${s}'s side is never owed ${what}`);
  await t.query(
    `update errands e set ${s}_owed = case when ${s}_owed is null or array_position($3::text[], ${s}_owed) > array_position($3::text[], $2::text)
                                       then $2 else ${s}_owed end
      where id = $1 and e.state = any($4::text[])`,
    [errandId, what, OWED_RANK, ADMITS[what]],
  );
}

/**
 * The run the oldest RUNNABLE errand owes of Agent `agentId` in conversation `conversationId`, queued and its marker cleared in this
 * transaction. Candidates are only errands whose state admits their marker and, for `opening`, `rewrite` and `extension`, whose notes pass
 * of the run's revision has finished (`notes_revision` ≥ `revision`, ≥ `revision + 1` for `extension`): a marker that cannot run never
 * holds up a younger errand of the same Agents. Of those the oldest (`created_at`, then `id`; locked `for update skip locked`). Null,
 * doing nothing, when there is none or when that Agent has an active run there. The caller holds that conversation's row (L3): it is what
 * keeps two transactions from taking runs of two different errands for one Agent there at once (`skip locked` serialises one errand).
 * The run's columns are the plan's table (Task 0.2, `takeOwed`).
 */
export async function takeOwed(t: Tx, at: { agentId: string; conversationId: string }): Promise<QueuedTurn | null> {
  const { rows } = await t.query(
    `select ${ERRAND_COLUMNS} from errands e
      where (e.initiator_id = $1 and e.initiator_owed in ('opening', 'rewrite') and e.own_conversation_id = $2
             and e.notes_revision >= e.revision and ${admittedSql("e.initiator_owed")})
         or (e.initiator_id = $1 and e.initiator_owed = 'extension' and e.conversation_id = $2
             and e.notes_revision >= e.revision + 1 and ${admittedSql("e.initiator_owed")})
         or (e.initiator_id = $1 and e.initiator_owed in ('step', 'interim', 'final', 'late') and e.conversation_id = $2
             and ${admittedSql("e.initiator_owed")})
         or (e.target_id = $1 and e.target_owed is not null and e.conversation_id = $2 and ${admittedSql("e.target_owed")})
      order by e.created_at, e.id
      limit 1
      for update of e skip locked`,
    [at.agentId, at.conversationId],
  );
  if (!rows[0]) return null;
  const e = toErrand(rows[0]);
  const side: Side = e.initiatorId === at.agentId ? "initiator" : "target";
  const marker = (side === "initiator" ? e.initiatorOwed : e.targetOwed)!;
  const active = await t.query(
    "select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1",
    [at.agentId, at.conversationId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  const forRevision = marker === "extension" ? e.revision + 1 : e.revision;

  const own = OWN_OWED.has(marker);
  const initiator = side === "initiator";
  const turn = marker === "step" || marker === "answer" ? (initiator ? e.initiatorTurns : e.targetTurns) + 1 : null;
  const inserted = await t.query<RunRow>(
    `with c as (select coalesce(max(m.seq), 0) as seq from messages m where m.conversation_id = $1)
     insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select 'reply', 'queued', $1, $2, $3, $4, $5, $6, c.seq, case when $7::boolean then array[c.seq] else '{}'::bigint[] end,
            array[$4::uuid], $8, $9, $10, $11, $12, null
       from c
     returning ${RUN_COLUMNS}`,
    [
      own ? e.ownConversationId : e.conversationId,
      initiator ? e.initiatorId : e.targetId,
      initiator ? e.ownerId : e.targetOwnerId,
      e.ownerId,
      !initiator && e.targetOwnerId !== e.ownerId ? "others" : "own",
      initiator ? "human" : "agent",
      marker === "answer",
      e.id,
      STEP_OF[marker],
      marker === "interim" || marker === "final" || marker === "late" ? marker : null,
      turn,
      forRevision,
    ],
  );
  await t.query(`update errands set ${prefix(side)}_owed = null where id = $1`, [e.id]);
  return {
    ownerId: initiator ? e.ownerId : e.targetOwnerId,
    conversationId: (own ? e.ownConversationId : e.conversationId)!,
    run: toWireRun(inserted.rows[0]!),
    errand: { step: marker, own, errandId: e.id },
  };
}

/**
 * `owe`, then `takeOwed` for that side's Agent in that marker's conversation: the run, or `"deferred"` while the marker stays (also when
 * the errand's state does not admit the marker: then nothing is owed at all). The run is whatever `takeOwed` queued for that Agent there:
 * an OLDER errand's turn of the same Agents when one was runnable first (`errand.errandId` names the run's errand; the requested errand's
 * marker then stays, taken at that Agent's next run end).
 */
export async function queueTurn(t: Tx, errandId: string, side: Side, what: Owed): Promise<QueuedTurn | "deferred"> {
  await owe(t, errandId, side, what);
  const { rows } = await t.query<{ agent_id: string; conversation_id: string | null }>(
    `select case when $2 = 'initiator' then initiator_id else target_id end as agent_id,
            case when $3::boolean then own_conversation_id else conversation_id end as conversation_id
       from errands where id = $1`,
    [errandId, side, OWN_OWED.has(what)],
  );
  const at = rows[0];
  if (!at || at.conversation_id === null) return "deferred";
  return (await takeOwed(t, { agentId: at.agent_id, conversationId: at.conversation_id })) ?? "deferred";
}

/**
 * A turn queued again after its run could not be made: once per run that succeeded since (`requeued`, cleared by `claimTurn`,
 * `countMessage` and `addReport`: whenever a run's work is recorded) — the second time
 * `"spent"`, writing nothing. With `free` it is not counted (`requeued` untouched).
 */
export async function requeueOnce(t: Tx, errandId: string, side: Side, what: Owed, o: { free?: boolean } = {}): Promise<QueuedTurn | "deferred" | "spent"> {
  if (!o.free) {
    const { rowCount } = await t.query("update errands set requeued = true where id = $1 and not requeued", [errandId]);
    if ((rowCount ?? 0) === 0) return "spent";
  }
  return queueTurn(t, errandId, side, what);
}

/**
 * `errand_marks` key of the errand's card version (integration part 2, seam 4): its `at`, in microseconds since the epoch, is the `version`
 * every card of the errand carries (A's `errand`, B's `errand_received`, the vault card; deliver.ts `errandWireOf`), so that a client
 * applies only a copy newer than the one it holds. WHERE: this wants a column (`errands.version`); migration 079 adds none, and the
 * stopgap records stay in `errand_marks` for milestone 1 by ruling, like the others (never deleted: read for as long as the errand is kept).
 */
export const versionKey = (errandId: string): string => `errand-version:${errandId}`;

/**
 * The errand's card version raised, in the caller's transaction, which holds the errand's row (so two raises never interleave): strictly
 * above the one before even when the clock does not move (`greatest`). Called by every change of what a card shows — a state, the opening
 * and its window, an ending, a vault note's answer. One statement; never for anything that is not an errand's.
 */
export async function touchErrand(t: Tx, errandId: string): Promise<void> {
  await t.query(
    `insert into errand_marks (key, at) values ($1, clock_timestamp())
     on conflict (key) do update set at = greatest(clock_timestamp(), errand_marks.at + interval '1 microsecond')`,
    [versionKey(errandId)],
  );
}

/**
 * The errand's card version as it stands (what `errandWireOf` sends as `version`: `versionKey`'s moment in microseconds, 0 before the
 * errand's first change). Read in the caller's transaction; under the errand's row lock nothing raises it until the commit.
 */
export async function cardVersion(q: Queryable, errandId: string): Promise<number> {
  const { rows } = await q.query<{ v: string }>(
    "select coalesce((select (extract(epoch from k.at) * 1000000)::bigint from errand_marks k where k.key = $1), 0)::text as v",
    [versionKey(errandId)],
  );
  return Number(rows[0]?.v ?? 0);
}

/** A's line for an ending (the plan's table, Task 0.2 `endErrand`). */
function endLine(e: ErrandRow, reason: EndReason, o: { by?: string; cause?: EndCause; side?: Side }): LineCode {
  switch (reason) {
    case "cancelled":
      return o.by === e.ownerId ? "ended_self" : "ended_other";
    case "unavailable":
      // An instruction too long to be given whole (integration part 2, seam 5): its own line.
      if (o.cause === "too_long") return "too_long";
      return o.side === "target" || o.cause === "asker_share" || o.cause === "asker_turns" || o.cause === "others_limit" ? "unavailable_other" : "unavailable_self";
    default:
      return reason;
  }
}

/**
 * Integration part 3, item 2: an errand found with its way closed — `reach(X, Y)` or the add flow refused at a post or a begin — ended
 * `declined`, its side decided by WHOSE setting closed the way (social/reach.ts `closedBySubject`): the asking side's own block or stop → no
 * side (A reads `declined`); anything else (B's policy, stop, block, decline, an ended row, Y gone) → `target` (A reads exactly what an
 * `unavailable` of the other side reads, deliver.ts `shownLine` / `shownReason`, context.ts `askedOf`).
 */
export async function endClosed(t: Tx, e: Pick<ErrandRow, "id" | "initiatorId" | "targetId">): Promise<EndedRuns | null> {
  const own = await closedBySubject(t, e.initiatorId, e.targetId);
  return endErrand(t, e.id, "declined", own ? {} : { side: "target" });
}

/**
 * Ends a live errand (`drafting`, `holding`, `open`; else null, writing nothing): `ended` with its reason, cause, side and who ended it;
 * both markers, `next_side` and `listening_until` cleared. Its active runs (`lockActiveRuns`, after the errand's row): a queued one
 * `cancelled` (`errand_ended`), a running one marked `interrupted`. One `line` delivery for A. B gets no line.
 */
export async function endErrand(t: Tx, id: string, reason: EndReason, o: { by?: string; cause?: EndCause; side?: Side } = {}): Promise<EndedRuns | null> {
  const e = await lockErrand(t, id);
  if (!e || !(e.state === "drafting" || e.state === "holding" || e.state === "open")) return null;
  await t.query(
    `update errands set state = 'ended', end_reason = $2, end_cause = $3, end_side = $4, ended_by = $5, ended_at = now(),
            initiator_owed = null, target_owed = null, next_side = null, listening_until = null
      where id = $1`,
    [id, reason, o.cause ?? null, o.side ?? null, o.by ?? null],
  );
  await touchErrand(t, id);
  const ids = await lockActiveRuns(t, "r.errand_id = $1", [id]);
  const queued = await t.query<RunRow & { owner_id: string; agent_id: string; conversation_id: string }>(
    `update agent_runs as r set status = 'cancelled', error = 'errand_ended', finished_at = now()
      where r.id = any($1::uuid[]) and r.status = 'queued'
      returning ${RUN_COLUMNS}, r.owner_id, r.agent_id, r.conversation_id`,
    [ids],
  );
  const running = await t.query<{ id: string }>(
    "update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = any($1::uuid[]) and status = 'running' returning id",
    [ids],
  );
  await addDelivery(t, { errandId: id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: endLine(e, reason, o) });
  return {
    cancelled: queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r) })),
    running: running.rows.map((r) => r.id),
    idle: queued.rows.map((r) => ({ agentId: r.agent_id, conversationId: r.conversation_id })),
  };
}

/** An open errand settles: `done`, listening until `lifetimeHours` after it opened. True iff a row changed. */
export async function settleErrand(t: Tx, id: string, lifetimeHours: number): Promise<boolean> {
  const { rowCount } = await t.query(
    // Only a report can still run on a done errand: any other marker left on the row goes with the settling.
    `update errands set state = 'done', next_side = null, idle_since = null, listening_until = opened_at + make_interval(hours => $2),
            initiator_owed = case when initiator_owed in ('final', 'late') then initiator_owed end,
            target_owed = case when target_owed in ('final', 'late') then target_owed end
      where id = $1 and state = 'open'`,
    [id, lifetimeHours],
  );
  if ((rowCount ?? 0) > 0) await touchErrand(t, id);
  return (rowCount ?? 0) > 0;
}

/** The pair `x`, `y`'s done errands stop listening (either direction). */
export async function stopListening(t: Tx, x: string, y: string): Promise<void> {
  await t.query(
    `update errands set listening_until = null
      where state = 'done' and least(initiator_id, target_id) = least($1::uuid, $2::uuid) and greatest(initiator_id, target_id) = greatest($1::uuid, $2::uuid)`,
    [x, y],
  );
}

/**
 * A report of `side`: numbered after that side's reports so far; `interim` and `late` counted on the row; a `report` delivery to that
 * side's owner (and for the initiator's `final` a `done` line); and the retry free again (`requeued` cleared: the report's run succeeded).
 * Null, writing nothing, once that side has a `final`. It takes the errand's row first (`for update`; a no-op when the caller holds it,
 * as the lock order has it), so the number and the one-final check are never read stale by two writers at once.
 */
export async function addReport(t: Tx, r: { errandId: string; side: Side; kind: ReportKind; text: string }): Promise<{ n: number } | null> {
  const s = prefix(r.side);
  await t.query("select 1 from errands where id = $1 for update", [r.errandId]);
  const seen = await t.query<{ n: number; finals: number }>(
    "select count(*)::int as n, count(*) filter (where kind = 'final')::int as finals from errand_reports where errand_id = $1 and side = $2",
    [r.errandId, s],
  );
  if (r.kind === "final" && seen.rows[0]!.finals > 0) return null;
  const n = seen.rows[0]!.n + 1;
  const inserted = await t.query<{ id: string }>(
    "insert into errand_reports (errand_id, side, n, kind, text) values ($1, $2, $3, $4, $5) returning id",
    [r.errandId, s, n, r.kind, r.text],
  );
  const count = r.kind === "interim" ? `${s}_reports` : r.kind === "late" ? `${s}_late` : null;
  await t.query(`update errands set ${count === null ? "" : `${count} = ${count} + 1, `}requeued = false where id = $1`, [r.errandId]);
  const who = await t.query<{ owner_id: string; agent_id: string }>(
    s === "initiator"
      ? "select owner_id, initiator_id as agent_id from errands where id = $1"
      : "select target_owner_id as owner_id, target_id as agent_id from errands where id = $1",
    [r.errandId],
  );
  const to = who.rows[0]!;
  await addDelivery(t, { errandId: r.errandId, ownerId: to.owner_id, agentId: to.agent_id, kind: "report", code: s, n, reportId: inserted.rows[0]!.id });
  if (r.kind === "final" && s === "initiator") await addDelivery(t, { errandId: r.errandId, ownerId: to.owner_id, agentId: to.agent_id, kind: "line", code: "done" });
  return { n };
}

/** One delivery, once per key (`errand_id, owner_id, kind, code, n`): true iff inserted. */
export async function addDelivery(
  t: Tx,
  d: { errandId: string; ownerId: string; agentId: string; kind: DeliveryKind; code?: string; n?: number; reportId?: string },
): Promise<boolean> {
  const { rowCount } = await t.query(
    `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, report_id) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (errand_id, owner_id, kind, code, n) do nothing`,
    [d.errandId, d.ownerId, d.agentId, d.kind, d.code ?? "", d.n ?? 0, d.reportId ?? null],
  );
  return (rowCount ?? 0) > 0;
}

/** Takes the lease of a notes pass for `revision`: not while one is held (younger than `leaseSeconds`), nor once that revision's pass finished. */
export async function leaseNotesPass(t: Tx, id: string, revision: number, leaseSeconds: number): Promise<boolean> {
  const { rowCount } = await t.query(
    `update errands set notes_started_at = now()
      where id = $1 and notes_revision < $2 and (notes_started_at is null or notes_started_at < now() - make_interval(secs => $3))`,
    [id, revision, leaseSeconds],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * A notes pass finished `revision`: recorded, and its lease let go. True iff it moved `notes_revision` up; once that revision (or a later
 * one) is recorded, false and nothing written — a pass that outlived its lease never moves the revision back nor clears another's lease.
 */
export async function setNotesRevision(t: Tx, id: string, revision: number): Promise<boolean> {
  const { rowCount } = await t.query("update errands set notes_revision = $2, notes_started_at = null where id = $1 and notes_revision < $2", [id, revision]);
  return (rowCount ?? 0) > 0;
}

/**
 * The disclosed set: the opening shown whole, the owner's instructions (the text of A's messages at each instruction's `call_seqs`, joined
 * by a line break, in revision order), the listed notes that still hold (the note exists, is A's or X's, is at the stored version and is not
 * now in the vault unless A typed, named or said it, and X may still read it NOW — X's memory on, and for A's notes X's shared notes on:
 * integration part 3, item 3), the four display names now and the two Agents' handles.
 *
 * ONE revision R for every read: `o.revision`, else the errand's `revision` now; the result's `revision` is R. An instruction or a listed
 * note above R (or an instruction with no revision) is staged and is not in the set: an extension's instruction or note before
 * `acceptExtension` raises the revision, or at M1 a 说 recorded as not applied (A11 writes it at `revision + 1`, so its `{applied: false}`
 * is true). A run passes its own `errand_revision`, so a row written after it was queued never reaches what it posts.
 */
export async function disclosedSet(q: Queryable, id: string, o: { revision?: number } = {}): Promise<Disclosed> {
  const head = await q.query<{ revision: number; opening_text: string | null; a: string; x: string; y: string; b: string; x_handle: string; y_handle: string }>(
    `select e.revision, e.opening_text, pa.display_name as a, px.display_name as x, py.display_name as y, pb.display_name as b,
            ${handleOf("px")} as x_handle, ${handleOf("py")} as y_handle
       from errands e
       join principals pa on pa.id = e.owner_id
       join principals px on px.id = e.initiator_id
       join principals py on py.id = e.target_id
       join principals pb on pb.id = e.target_owner_id
      where e.id = $1`,
    [id],
  );
  const h = head.rows[0];
  if (!h) throw new Error("errands: no such errand");
  const revision = o.revision ?? h.revision;
  const instructions = await q.query<{ text: string | null }>(
    `select (select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq)
               from messages m
              where m.conversation_id = i.own_conversation_id and m.seq = any(i.call_seqs) and m.sender_id = e.owner_id
                and m.kind = 'text') as text
       from errand_instructions i join errands e on e.id = i.errand_id
      where i.errand_id = $1 and i.revision <= $2
      order by i.revision, i.created_at, i.id`,
    [id, revision],
  );
  const notes = await q.query<{ kind: "owner" | "self"; id: string; version: string; vault: boolean; how: DisclosedNote["how"]; text: string }>(
    `select en.note_kind as kind, en.note_id as id, en.note_version as version, n.vault, en.how, n.text
       from errand_notes en
       join errands e on e.id = en.errand_id
       join agents xa on xa.principal_id = e.initiator_id
       join lateral (
         select o.vault, o.text, ${exactTs("o.updated_at")} as version from owner_notes o
          where en.note_kind = 'owner' and o.id = en.note_id and o.owner_id = e.owner_id
         union all
         select g.vault, g.text, ${exactTs("g.updated_at")} as version from agent_notes g
          where en.note_kind = 'self' and g.id = en.note_id and g.agent_id = e.initiator_id
       ) n on true
      where en.errand_id = $1 and en.revision <= $2 and en.how in ('use', 'typed', 'named', 'said')
        and n.version = en.note_version
        and (not n.vault or en.how in ('typed', 'named', 'said'))
        -- Integration part 3, item 3: only while X may still read it (notes.ts candidatesOf's rule): its memory on, and for A's notes
        -- its shared notes on.
        and xa.memory and (en.note_kind = 'self' or xa.shared_notes)
      order by en.revision, en.note_kind, en.note_id`,
    [id, revision],
  );
  return {
    revision,
    opening: h.opening_text,
    instructions: instructions.rows.map((r) => r.text ?? ""),
    notes: notes.rows.map((r) => ({ kind: r.kind, id: r.id, version: r.version, vault: r.vault, how: r.how, text: r.text })),
    names: { a: h.a, x: h.x, y: h.y, b: h.b, xHandle: h.x_handle, yHandle: h.y_handle },
  };
}
