import type { EndedRuns } from "../agents/group-leave.ts";
import { lockActiveRuns, RUN_COLUMNS, toWireRun, type RunRow } from "../agents/runs.ts";
import type { Queryable, Tx } from "../db.ts";
import { exactTs } from "../memory/write.ts";
import { handleOf } from "../principals/store.ts";
import { closedBySubject } from "../social/reach.ts";
import { BUILT, clampParams, heldBackSql, type Built, type QueueClamp } from "./basis.ts";
import { CLOSING, closeOpenedErrand, type TargetLineCode } from "./deliver.ts";
import type {
  CounterChange,
  DeliveryKind,
  Disclosed,
  DisclosedNote,
  EndCause,
  EndReason,
  ErrandRow,
  ErrandStep,
  ExtensionRow,
  Fuse,
  LineCode,
  Owed,
  OwedRow,
  QueuedTurn,
  ReportKind,
  RunErrand,
  Side,
} from "./types.ts";

/**
 * Errands (托办), ring 1: all SQL of the `errands` row and its children (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.2).
 * Every function takes the caller's transaction or connection; none takes a conversation row or an Agent row; none logs. In the lock
 * order the `errands` row comes after `agent_contacts` and before run rows (L2: a transaction that holds a run row and will touch an
 * errand took the errand first). FROZEN from Step 0's merge. Milestone 2's S0a (docs/design/2026-12-01-errands-m2-plan.md, §3) moved it
 * onto migration 084 — what is owed in `errand_owed`, the version and the names as columns, a report's endpoint on its row — without
 * changing what milestone 1 does, and added the functions milestone 2's lanes build on; frozen again after it.
 */

/** The obligations by rank, highest first: `owe` keeps the higher of two (milestone 1's one marker a side), and a side's `…Owed` is its highest. */
const OWED_RANK: readonly Owed[] = ["extension", "opening", "rewrite", "step", "answer", "final", "interim", "late"];
/** SQL: `OWED_RANK` as a text array (constant literals only). */
const RANK_SQL = `array[${OWED_RANK.map((k) => `'${k}'`).join(", ")}]::text[]`;
/** SQL: `OWED_RANK` as one string, whose positions rank a kind (`strpos`): short, so a statement holding it stays short. */
const RANK_TEXT = OWED_RANK.join(",");

/**
 * SQL (084): what `side` of errand row `e` owes — its highest-ranked `errand_owed` row's kind (`OWED_RANK`), null when it owes nothing. At
 * milestone 1 a side owes one thing at a time (`owe` replaces a lower obligation), so this is that side's one obligation, read where the
 * marker column `<side>_owed` was read until 084. A REFUSED obligation (`refused_at`, D12: a final its owner's points could not pay) is not
 * counted: it runs only when its owner asks (`queueSummary`), never by `takeOwed` or the sweep (fix round 1, finding 4). At milestone 1
 * nothing is ever refused, so this is the marker exactly.
 */
export const owedSql = (side: Side, e = "e"): string =>
  `(select o.kind from errand_owed o where o.errand_id = ${e}.id and o.side = '${prefix(side)}' and o.refused_at is null order by strpos('${RANK_TEXT}', o.kind) limit 1)`;

/**
 * Columns of `errands e` as `ErrandRow` reads them (`toErrand` turns the bigints, read as text, into numbers). Kept SHORT on purpose: a
 * statement's text in `pg_stat_activity` is cut at 1 kB (`track_activity_query_size`), and the lock-order tests find a waiting
 * `lockErrand` by the end of its text (`… from errands e where e.id = $1 for update`).
 */
const ERRAND_COLUMNS = `e.*, ${owedSql("initiator")} as initiator_owed, ${owedSql("target")} as target_owed`;

/**
 * Milestone 2 (R4 review 4 & 6; D3): once lifted, neither far fuse nor an unavailable Agent (paused, deleted, disabled) lets a COUNTED
 * piece of work (`extension`, `step`, `answer`, `interim`) queue — finals and late reports (and drafting openings/rewrites) are never
 * blocked here. `cap`, `hours` and `agent` are explicit parameter references (I3-6: no positional `$1` that a caller could mean
 * otherwise) — `takeOwed` passes `$3::int`, `$5::int` and `$1` (the Agent id). Clamped (milestone 1): never spliced into the statement.
 * The same two fuse conditions as engine.ts `fuseMet`, in SQL. (A person card's lifetime runs from its last update, 097's
 * `person_last_at` — engine.ts `pastLifetime`'s SQL twin; an Agent errand's is always null: its opening, as before.)
 */
const fuseBlockedSql = (kind: string, cap: string, hours: string, agent: string): string =>
  `(${kind} in ('extension', 'step', 'answer', 'interim')
     and (e.initiator_fuse >= ${cap} or e.target_fuse >= ${cap}
          or (e.opened_at is not null and coalesce(e.person_last_at, e.opened_at) + make_interval(hours => ${hours}) <= clock_timestamp())
          or exists (select 1 from agents a where a.principal_id = ${agent} and (a.paused or a.deleted_at is not null or a.disabled_at is not null))))`;

/**
 * SQL (S0b fix round 1, finding 1): `owedSql` of `errands e` for `takeOwed`, ranking only what the clamp lets run (basis.ts `heldBackSql`,
 * on `takeOwed`'s parameters `$3` the cap and `$4` extensions built; lifted, R4 review 4, also neither far fuse on counted work, `$5`
 * `lifetimeHours`): a held-back or fuse-blocked step, answer, interim or extension hides no report beside it.
 */
const runnableOwedSql = (side: Side, lifted = false): string =>
  `(select o.kind from errand_owed o where o.errand_id = e.id and o.side = '${prefix(side)}' and o.refused_at is null${lifted ? LIFTED_RUNNABLE(side) : ""}
     and not ${heldBackSql("o.kind", "$3::int", "$4::boolean")}${lifted ? ` and not ${fuseBlockedSql("o.kind", "$3::int", "$5::int", "$1")}` : ""} order by strpos('${lifted ? LIFTED_TAKE_TEXT : RANK_TEXT}', o.kind) limit 1)`;

/**
 * Milestone 2 (R4, carried K3; D4): the order a lifted ticket TAKES a side's obligations in — `OWED_RANK` with X's `interim` ahead of its
 * `step`: A's pending interim (X consulted A at a post) is served before X's next step, so a step that settles the thread can never take it
 * away (a settling drops what is not a report). Only the ticket's choice: what `owe` keeps or replaces stays `OWED_RANK`'s (both are owed
 * beside each other, `keep`). Clamped (milestone 1, which never owes an interim) the ticket's statement is exactly as before.
 */
const LIFTED_TAKE_TEXT = ["extension", "opening", "rewrite", "interim", "step", "answer", "final", "late"].join(",");

/**
 * Once reports go by obligation (milestone 2; clamped none of this is said, milestone 1's statement exactly): no run takes
 *  - an obligation whose report is written and on its way to its owner (`report_id` named: R2 fix round 2, F1 — it goes in the
 *    transaction that stores that report's message, deliver.ts `storeDelivery`; another run of it would be a second report);
 *  - the target's report obligations, `final` and `late` (R2 fix round 2, F2; carried C5): Y's reports are not built (R5), so a run of one
 *    would be refused at its admission and queued again at every run end — and taking one deletes it (the ticket takes its marker), a row
 *    with no endpoint unguarded by the table. So it is never the marker: another obligation of Y's in that conversation (another errand's
 *    answer), Y's own run's end, the sweep — none selects it, so none deletes it. It stays owed, bound to its errand's endpoint
 *    (`bindTargetReports`), until its discharge.
 */
const LIFTED_RUNNABLE = (side: Side): string => ` and o.report_id is null${side === "target" ? " and o.kind not in ('final', 'late')" : ""}`;

/**
 * R2 fix round 2, F2 (carried C5): once reports go by obligation, every target report obligation (`final`, `late`) with no endpoint — a
 * legacy row — on a `done` or `ended` errand is BOUND to its errand's frozen endpoint (`end_seq`; an errand settled before 084 froze none:
 * S's last seq, what milestone 1 would have covered), so that migration 084's trigger guards it from then on: it leaves the owed state only
 * by its report or a told refusal (R5's, to B). Never run (`LIFTED_RUNNABLE`). One statement; how many were bound. The sweep's (`owedRuns`).
 */
export async function bindTargetReports(q: Queryable): Promise<number> {
  const { rowCount } = await q.query(
    `update errand_owed o set upto_seq = coalesce(e.end_seq, (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = e.conversation_id))
       from errands e
      where e.id = o.errand_id and o.side = 'target' and o.kind in ('final', 'late') and o.upto_seq is null
        and e.state in ('done', 'ended') and e.conversation_id is not null`,
  );
  return rowCount ?? 0;
}

/**
 * R2S (migration 084, `errand_owed_key`): the DELIVERY KEY of report obligation (`final`, `late`) of `side` on errand `errandId` fixed to
 * `upto` — what its report's message carries as its `client_txn` and its refusal's line as `errand_deliveries.owed_key`; the table checks
 * both by equality with its generated `delivery_key`. The same text as the SQL function.
 */
export const owedKey = (errandId: string, side: Side, kind: "final" | "late", upto: number): string => `errand:${errandId}:report:${side}-${kind}:${upto}`;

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
    version: Number(r.version),
    names: r.owner_name === null ? null : { a: r.owner_name, b: r.target_owner_name, x: r.initiator_name, y: r.target_name },
    unsureRun: r.unsure_run,
    initiatorConsults: r.initiator_consults,
    targetConsults: r.target_consults,
    initiatorFuse: r.initiator_fuse,
    targetFuse: r.target_fuse,
    consulting: r.consulting,
    fuse: r.fuse,
    provisional: r.provisional,
    endSeq: r.end_seq === null ? null : Number(r.end_seq),
    targetKind: r.target_kind,
    lastAt: r.person_last_at ?? null,
  };
}

/**
 * An errand to a person (migration 086; docs/design/2026-12-04-errand-to-person.md, R2-3): its target is one of the owner's friends, a
 * person — `target_id` = `target_owner_id` = P — not an Agent. THE test every place that assumes an Agent target branches on (build notes,
 * "Approach").
 */
export const isPerson = (e: Pick<ErrandRow, "targetKind">): boolean => e.targetKind === "person";

/**
 * SQL on errands row `alias` (default unaliased): whether it is an errand to a person, read WITHOUT 086's column — `target_id =
 * target_owner_id` holds exactly for a person errand (086's check `errands_person_target`; an Agent's target is an Agent, its owner a
 * person). The shared paths every errand passes (obligations, closing, `endGrants`) read this, so they run on a schema before 086 as well
 * (the migration tests run this tree's recovery and sweep on 084's).
 */
export const personSql = (alias?: string): string => (alias ? `(${alias}.target_id = ${alias}.target_owner_id)` : "(target_id = target_owner_id)");
const PERSON_SQL = personSql();

/**
 * P5 (N10): whether the person of person errand `errandId` has replied to its card — a message of P's (`target_id`) in S tagged with
 * the errand (`messages.errand_reply_of`, 086), at any time since the opening. THE test of "something to summarise": a closing owes X's
 * final only then (deliver.ts `closeOpenedErrand`), and the lifetime's end is `no_reply` without one (sweep.ts). Called for a person
 * errand ONLY (`isPerson`, `personSql`): the column exists only from 086 on. One statement.
 */
export async function personReplied(q: Queryable, errandId: string): Promise<boolean> {
  const { rows } = await q.query<{ replied: boolean }>(
    `select exists (select 1 from errands e join messages m on m.conversation_id = e.conversation_id and m.errand_reply_of = e.id and m.sender_id = e.target_id
                     where e.id = $1) as replied`,
    [errandId],
  );
  return rows[0]?.replied === true;
}

/**
 * Task R1c: whether person errand `errandId` has NEWS for A — a tagged message of P's in S newer than what X's reports to A cover (the
 * greatest endpoint of the initiator's reports, `upto_seq`; none written: from the start). THE test of whether a closing owes A a report:
 * an interim or a final that already told A everything is never told again (a card ended or expired right after it writes no second
 * report). Only P's words count: X's own words and A's are A's side. Called for a person errand ONLY (086's column). One statement.
 */
export async function personNews(q: Queryable, errandId: string): Promise<boolean> {
  const { rows } = await q.query<{ news: boolean }>(
    `select exists (select 1 from errands e join messages m on m.conversation_id = e.conversation_id and m.errand_reply_of = e.id and m.sender_id = e.target_id
                     where e.id = $1
                       and m.seq > coalesce((select max(coalesce(p.upto_seq, 0)) from errand_reports p where p.errand_id = e.id and p.side = 'initiator'), -1)) as news`,
    [errandId],
  );
  return rows[0]?.news === true;
}

/**
 * Task R1b, R1c: a further report of person errand `errandId` owed to A — `late`, beside whatever X owes, fixed to S's last seq (the late
 * report reads from where X's reports reached, loaders.ts `coveredSince`) — when it has news (`personNews`) and none is owed already. Not
 * capped by `lateReports`: a person card's later reports are bounded by its lifetime and the turns' fuse (each needs a reply of P's). A
 * late report runs on an open or a done errand (never an ended one: the caller does not owe it there). True iff owed now.
 */
export async function owePersonLate(t: Tx, errandId: string): Promise<boolean> {
  if (!(await personNews(t, errandId))) return false;
  const { rowCount } = await t.query(
    `insert into errand_owed (errand_id, side, kind, revision, upto_seq)
     select e.id, 'initiator', 'late', e.revision, (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = e.conversation_id)
       from errands e
      where e.id = $1 and e.state in ('open', 'done')
        and not exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'late')
     on conflict do nothing`,
    [errandId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Task R2 B: SQL on errand row `e` (an alias), for a person card — whether, once it closes, it closed after an answer: a report of X's
 * reached A and only its lifetime closed it (`end_reason` none — settled, then past its lifetime — or `expired`). A's card and A's sync
 * read it (the web says 已办完 for a card closed so; any other ending says its own line). (R1b's `reopenedSql`, the mark A's side was
 * masked by, is gone with the masking.)
 * Task R3 B (tester's s11): a card its owner ENDED (`cancelled`: A's 结束, or a newer question that took its place) is never `answered`,
 * whatever state preceded it — it reads the ended wording its line uses (「已结束。」), never 已办完.
 */
export function answeredSql(e: string): string {
  return `(exists (select 1 from errand_reports ar where ar.errand_id = ${e}.id and ar.side = 'initiator')
              and (${e}.end_reason is null or ${e}.end_reason = 'expired'))`;
}

/**
 * Task R1b: a settled person card opened again by P's tagged reply (person-thread.ts, in the reply's transaction, under the errand's row):
 * `open`, X's turn next (`countMessage` passes it), not idle, its settling's marks (`provisional`, `fuse`) cleared. `end_seq` is KEPT: an
 * open errand has none otherwise, so it marks the card as one X settled before (a later post owes a `late` report, engine.ts; 不回答
 * settles it again), and it stays where the first final ended — a later report (`late`) covers what came after it. (Task R2 B: A's side
 * reads the card as it is — open.) The card's version is raised by
 * the caller (`bumpCard`). Here, with every other write of an errand's state (I3 step 7).
 */
export async function reopenSettled(t: Tx, errandId: string): Promise<void> {
  await t.query(
    "update errands set state = 'open', next_side = null, idle_since = null, provisional = false, fuse = null where id = $1 and state = 'done' and target_id = target_owner_id",
    [errandId],
  );
}

/**
 * Task R3 A (tester's s07: one reply target per friend at any moment): person card `errandId`, SETTLED (`done`) and still inside its
 * lifetime, is closed because a newer question to the same friend takes its place — a newer card of the owner's posted (opening.ts
 * `postToPerson`), or a newer card found answerable where P's reply is admitted (person-thread.ts `personSend`). `ended`, reason
 * `cancelled`, ended by its owner (A's card reads the ended wording; P's card 「这个问题已经结束」); everything owed dropped and its runs
 * halted (a final or late report not yet written is not written: the new question takes its place). NO line and NO report for it, `end_seq`
 * kept (no new endpoint: nothing more is reported). The caller holds the errand's row and the (A, P) pair lock; the cards are republished
 * after commit by the caller. Null, writing nothing, when it is not a settled person card.
 */
export async function closeSuperseded(t: Tx, errandId: string): Promise<EndedRuns | null> {
  const { rows } = await t.query<{ id: string }>(
    `update errands set state = 'ended', end_reason = 'cancelled', end_cause = null, end_side = null, ended_by = owner_id, ended_at = now(),
            next_side = null, listening_until = null, consulting = null
      where id = $1 and state = 'done' and ${PERSON_SQL}
      returning id`,
    [errandId],
  );
  if (rows.length === 0) return null;
  await t.query("delete from errand_owed where errand_id = $1", [errandId]);
  await bumpVersion(t, errandId);
  return haltRuns(t, errandId);
}

/**
 * One life (docs/design/2026-12-08-person-card-one-life.md §1, §6): SQL on errand row `e` (an alias) of a PERSON card — how it closed, the
 * `close` A's card and A's sync carry (P's side reads only whether it is set): null while it is not closed (`drafting`, `holding`, `open`);
 * a legacy `done` row → `answered`; an ended row → the last column of §1's table, read from the row as `personEndLine` wrote A's line (the
 * deadline after P replied wrote none: `answered`, 已办完; P's 不回答 after P replied: `ended_other`). ONE function: the wire never
 * searches the lines.
 */
export function personCloseSql(e: string): string {
  const replied = `exists (select 1 from messages pcm where pcm.conversation_id = ${e}.conversation_id and pcm.errand_reply_of = ${e}.id and pcm.sender_id = ${e}.target_id)`;
  return `(case
    when ${e}.state = 'done' then 'answered'
    when ${e}.state <> 'ended' then null
    when ${e}.end_reason = 'cancelled' then case when ${e}.ended_by = ${e}.owner_id then 'ended_self' else 'ended_other' end
    when ${e}.end_reason = 'declined' and ${e}.end_cause = 'declined' then case when ${replied} then 'ended_other' else 'declined_by_person' end
    when ${e}.end_reason = 'declined' then case when ${e}.end_side = 'initiator' then 'unavailable_self' else 'unreachable' end
    when ${e}.end_reason = 'expired' then case when ${e}.end_cause = 'no_reply' then 'no_reply' when ${e}.fuse = 'turns' then 'fuse_turns'
                                               when ${e}.fuse = 'hours' then 'fuse_hours' else 'answered' end
    when ${e}.end_reason = 'unavailable' then case when ${e}.end_cause = 'too_long' then 'too_long' when ${e}.end_cause = 'judge' then 'privacy_spent'
                                                   when ${e}.end_cause = 'money' then 'points_self'
                                                   when ${e}.end_cause in ('unreachable', 'asker_share', 'others_limit') or ${e}.end_side = 'target' then 'unreachable'
                                                   else 'unavailable_self' end
    else ${e}.end_reason end)`;
}

/** A side as a column prefix: only these two literals are ever spliced into SQL. */
function prefix(side: Side): "initiator" | "target" {
  if (side !== "initiator" && side !== "target") throw new Error("errands: not a side");
  return side;
}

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
 * SQL: the `set` items of a counter change (D2, D3, D4), each a constant text; `$consulting` is the parameter holding the side consulted.
 * `consulting` absent leaves the column as it is. Empty for no change.
 */
function counterSets(c: CounterChange, consulting: string): string[] {
  const sets: string[] = [];
  if (c.unsure === "reset") sets.push("unsure_run = 0");
  else if (c.unsure === "add") sets.push("unsure_run = unsure_run + 1");
  for (const side of ["initiator", "target"] as const) {
    const how = c.consults?.[side];
    if (how === "reset") sets.push(`${prefix(side)}_consults = 0`);
    else if (how === "add") sets.push(`${prefix(side)}_consults = ${prefix(side)}_consults + 1`);
  }
  if (c.consulting !== undefined) sets.push(`consulting = ${consulting}::text`);
  if (c.fuse !== undefined) sets.push(`${prefix(c.fuse)}_fuse = ${prefix(c.fuse)}_fuse + 1`);
  return sets;
}

/**
 * The atomic claim of a turn: (side, turn, revision, thread position) on the errand's row, one statement. True iff it updated the row:
 * the side's count, its fuse (D3: every post counts) and `thread_seq` raised by one, `next_side` set, `requeued` cleared, `idle_since` now
 * when `idle` (else null) — and, in the same statement, `counters` (milestone 2's routing, D2/D4: R3 passes them; the claim's own side's
 * fuse is already counted).
 */
export async function claimTurn(
  t: Tx,
  c: { errandId: string; side: Side; turn: number; revision: number; threadSeq: number; next: Side | null; idle: boolean; counters?: Omit<CounterChange, "fuse"> },
): Promise<boolean> {
  const s = prefix(c.side);
  const more = counterSets(c.counters ?? {}, "$8").map((x) => `, ${x}`).join("");
  const { rowCount } = await t.query(
    `update errands set ${s}_turns = ${s}_turns + 1, ${s}_fuse = ${s}_fuse + 1, thread_seq = thread_seq + 1, next_side = $2, requeued = false,
            idle_since = case when $3::boolean then now() end${more}
      where id = $1 and state = 'open' and next_side = $4 and ${s}_turns = $5::int - 1 and revision = $6 and thread_seq = $7`,
    [c.errandId, c.next, c.idle, c.side, c.turn, c.revision, c.threadSeq, ...(c.counters?.consulting !== undefined ? [c.counters.consulting] : [])],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * A message of `side` counted on an open errand outside a claim: its count, its fuse (D3) and `thread_seq` raised, `next_side` set, not
 * idle, and the retry free again (`requeued` cleared: the run whose work this records succeeded, so a later run's first loss is requeued
 * once).
 */
export async function countMessage(t: Tx, errandId: string, side: Side, next: Side | null): Promise<void> {
  const s = prefix(side);
  await t.query(
    `update errands set ${s}_turns = ${s}_turns + 1, ${s}_fuse = ${s}_fuse + 1, thread_seq = thread_seq + 1, next_side = $2, idle_since = null,
            requeued = false
      where id = $1 and state = 'open'`,
    [errandId, next],
  );
}

/**
 * Milestone 2 (D2, D3, D4): a change of an errand's routing counters outside a claim — an owner's message in S (R4: its side's fuse, the
 * unsure run reset, that side's consultations answered), an interim's or an extension's count on the fuse, a consultation noted. One
 * statement; nothing for an empty change. The new counters, or null for no such errand (or an empty change).
 */
export async function countRoute(
  t: Tx,
  errandId: string,
  c: CounterChange,
): Promise<Pick<ErrandRow, "unsureRun" | "initiatorConsults" | "targetConsults" | "initiatorFuse" | "targetFuse" | "consulting"> | null> {
  const sets = counterSets(c, "$2");
  if (sets.length === 0) return null;
  const { rows } = await t.query<{ unsure_run: number; initiator_consults: number; target_consults: number; initiator_fuse: number; target_fuse: number; consulting: Side | null }>(
    `update errands set ${sets.join(", ")} where id = $1
     returning unsure_run, initiator_consults, target_consults, initiator_fuse, target_fuse, consulting`,
    c.consulting !== undefined ? [errandId, c.consulting] : [errandId],
  );
  const r = rows[0];
  return r
    ? { unsureRun: r.unsure_run, initiatorConsults: r.initiator_consults, targetConsults: r.target_consults, initiatorFuse: r.initiator_fuse, targetFuse: r.target_fuse, consulting: r.consulting }
    : null;
}

/**
 * SQL: the states of `errands e` that admit `side`'s marker `col` (the one rule of `owe` and `takeOwed`, `ADMITS`) — and, for `takeOwed`,
 * milestone 2's final owed after an ending (D12, `oweFinal`: its `upto_seq` fixed at the frozen endpoint), admitted on an `ended` errand too.
 * At milestone 1 no such row is ever written (`owe` writes no final on an ended errand, and no endpoint), so this is `ADMITS` exactly.
 */
const admittedSql = (col: string, side: Side): string =>
  `(case when ${col} in ('opening', 'rewrite') then e.state = 'drafting'
         when ${col} in ('extension', 'step', 'answer', 'interim') then e.state = 'open'
         when ${col} in ('final', 'late') then e.state in ('open', 'done')
           or (${col} = 'final' and e.state = 'ended' and exists (select 1 from errand_owed f where f.errand_id = e.id and f.side = '${prefix(side)}'
                 and f.kind = 'final' and f.upto_seq is not null and f.refused_at is null))
         else false end)`;

/**
 * `side` owes `what` (an `errand_owed` row, 084), keeping what it owes already when that ranks as high or higher (`OWED_RANK`) and
 * otherwise replacing it — milestone 1's one marker a side — only while the errand's state admits `what` (`opening`, `rewrite`: drafting;
 * `extension`, `step`, `answer`, `interim`: open; `final`, `late`: open or done); otherwise nothing is written, so nothing an errand can
 * never run is left owed. The row's revision is the errand's (+ 1 for an `extension`). With `o.keep` (milestone 2: one row per
 * obligation) it is owed BESIDE what the side owes already, replacing nothing (once per kind). The target's side takes `answer`, `final`
 * and `late` only, the initiator's never `answer`: anything else throws. Two statements: the errand's row is taken first (`for update`,
 * as the marker's `update` took it), and only then are the side's rows ranked and written — a statement that waited for the row would
 * rank on rows read before the wait (fix round 1, finding 2: a `late` owed while a `final` was being owed would have been owed beside it).
 *
 * The clamp (milestone 2, S0b fix round 1, finding 1; basis.ts `heldBackSql`, under `clamp`): an obligation the clamp holds back (a step
 * or an answer past the cap, an extension not built) is no obligation to this rank — one owed already neither outranks `what` nor is
 * replaced by it, and `what` held back is owed BESIDE what the side owes (as with `keep`), replacing nothing: a report owed is never lost
 * to a turn that cannot run. With nothing held back this is milestone 1's `owe` exactly.
 */
export async function owe(t: Tx, errandId: string, side: Side, what: Owed, o: { keep?: boolean } & QueueClamp = {}): Promise<void> {
  const s = prefix(side);
  if (!OWED_RANK.includes(what)) throw new Error("errands: not a marker");
  if (s === "target" ? !TARGET_OWED.has(what) : what === "answer") throw new Error(`errands: the ${s}'s side is never owed ${what}`);
  const kind = await t.query<{ person: boolean; state: string }>(`select ${PERSON_SQL} as person, state from errands where id = $1 for update`, [errandId]);
  // An errand to a person (migration 086, N1): its target side is a person, who owes nothing — no target obligation is ever written.
  if (s === "target" && kind.rows[0]?.person === true) return;
  // One life (§3): an open person card owes only a step, a supplement, an interim — its one final is owed by its close (`closePerson`).
  if ((what === "final" || what === "late") && kind.rows[0]?.person === true && kind.rows[0].state === "open") {
    throw new Error(`errands: an open person errand is never owed a ${what} (person-close.ts closePerson)`);
  }
  await t.query(
    `with e as (select id, revision, initiator_turns, target_turns from errands where id = $1 and state = any($4::text[]) for update),
          k as (select not ${heldBackSql("$2::text", "$7::int", "$8::boolean")} as runs from e),
          higher as (select 1 from errand_owed o join e on o.errand_id = e.id
                      where o.side = $5 and array_position($3::text[], o.kind) <= array_position($3::text[], $2::text)
                        and not ${heldBackSql("o.kind", "$7::int", "$8::boolean")}),
          lower as (delete from errand_owed o using e, k
                     where not $6::boolean and k.runs and o.errand_id = e.id and o.side = $5
                       and array_position($3::text[], o.kind) > array_position($3::text[], $2::text)
                       and not ${heldBackSql("o.kind", "$7::int", "$8::boolean")} and not exists (select 1 from higher))
     insert into errand_owed (errand_id, side, kind, revision)
     select e.id, $5, $2::text, e.revision + case when $2::text = 'extension' then 1 else 0 end from e, k
      where $6::boolean or not k.runs or not exists (select 1 from higher)
     on conflict do nothing`,
    [errandId, what, OWED_RANK, ADMITS[what], s, o.keep === true, ...clampParams(o)],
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
 *
 * The clamp (milestone 2, S0b; basis.ts `heldBackSql`): a `step` or an `answer` past the side's `effectiveTurns`, and an `extension` until
 * extensions are built, are not runnable — never queued, and left owed (never dropped) for the build that admits them; and they are not
 * ranked (fix round 1, finding 1): a side's obligation here is its highest-ranked RUNNABLE one, so a report owed beside a held-back turn
 * or extension is taken. `clamp`: what is built (default the constants, `BUILT`) and `turnsPerSide` (without it the cap is 1).
 */
export async function takeOwed(t: Tx, at: { agentId: string; conversationId: string }, clamp: QueueClamp = {}): Promise<QueuedTurn | null> {
  const lifted = (clamp.built ?? BUILT).steps;
  const I = runnableOwedSql("initiator", lifted);
  const T = runnableOwedSql("target", lifted);
  const { rows } = await t.query(
    `select ${ERRAND_COLUMNS}, ${I} as take_initiator, ${T} as take_target from errands e
      where (e.initiator_id = $1 and ${I} in ('opening', 'rewrite') and e.own_conversation_id = $2
             and e.notes_revision >= e.revision and ${admittedSql(I, "initiator")})
         or (e.initiator_id = $1 and ${I} = 'extension' and e.conversation_id = $2
             and e.notes_revision >= e.revision + 1 and ${admittedSql(I, "initiator")})
         or (e.initiator_id = $1 and ${I} in ('step', 'interim', 'final', 'late') and e.conversation_id = $2 and ${admittedSql(I, "initiator")})
         or (e.target_id = $1 and ${T} is not null and e.conversation_id = $2 and ${admittedSql(T, "target")})
      order by ${lifted ? `(case when (case when e.initiator_id = $1 then ${I} else ${T} end) in ('final', 'late') then 1 else 0 end), ` : ""}e.created_at, e.id
      limit 1
      for update of e skip locked`,
    lifted ? [at.agentId, at.conversationId, ...clampParams(clamp), clamp.lifetimeHours ?? 72] : [at.agentId, at.conversationId, ...clampParams(clamp)],
  );
  if (!rows[0]) return null;
  const e = toErrand(rows[0]);
  const side: Side = e.initiatorId === at.agentId ? "initiator" : "target";
  const marker = (side === "initiator" ? rows[0].take_initiator : rows[0].take_target) as Owed;
  const active = await t.query(
    "select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1",
    [at.agentId, at.conversationId],
  );
  if ((active.rowCount ?? 0) > 0) return null;
  const forRevision = marker === "extension" ? e.revision + 1 : e.revision;
  // R3, carried K1 (R2S review, D1; fix round 1, finding 2): once reports go by obligation, a final or a late with NO endpoint (a legacy
  // row, written from milestone 1's marker by 084's Up or by milestone 1's `owe` before the flip) is BOUND before its run is made: a final
  // to its errand's frozen endpoint (`end_seq`, D12: never S's later seq, so its run covers `end_seq` and is admitted; an errand settled
  // before 084 froze none: S's last seq, what milestone 1 covered), a late one to S's last seq. From then on it has its delivery key, and
  // the table's delete guard and pointer rule cover it; the run below covers what it is bound to.
  if (lifted && (marker === "final" || marker === "late")) {
    await t.query(
      `update errand_owed o set upto_seq = case when o.kind = 'final' then coalesce(e.end_seq, s.seq) else s.seq end
         from errands e, (select coalesce(max(m.seq), 0) as seq from messages m where m.conversation_id = $4) s
        where o.errand_id = $1 and o.side = $2 and o.kind = $3 and o.upto_seq is null and e.id = o.errand_id`,
      [e.id, side, marker, e.conversationId],
    );
  }

  const own = OWN_OWED.has(marker);
  const initiator = side === "initiator";
  const turn = marker === "step" || marker === "answer" ? (initiator ? e.initiatorTurns : e.targetTurns) + 1 : null;
  // What the run covers: how far the obligation is fixed to (`upto_seq`, milestone 2's finals: never set at milestone 1), else the
  // conversation's last seq now. Its revision: the obligation's own (fix round 1, finding 3), else the errand's (+ 1 for an extension) —
  // the same number at milestone 1, where an errand's revision never moves while something is owed.
  const inserted = await t.query<RunRow>(
    `with o as (select o.upto_seq, o.revision from errand_owed o where o.errand_id = $8 and o.side = $13 and o.kind = $14),
          c as (select coalesce((select upto_seq from o), (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = $1)) as seq)
     insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select 'reply', 'queued', $1, $2, $3, $4, $5, $6, c.seq, case when $7::boolean then array[c.seq] else '{}'::bigint[] end,
            array[$4::uuid], $8, $9, $10, $11, coalesce((select revision from o), $12), null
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
      side,
      marker,
    ],
  );
  // R1S (migration 084's trigger: a report obligation ends only by its report or a told refusal): once reports go by obligation (X's step
  // built, `clamp.built`), a ticket never takes a final or a late fixed to its endpoint — it is an attempt at it; the row stands until the
  // report's post or a told refusal discharges it, so a ticket cancelled or lost leaves it owed (the sweep or the next run's end queues it
  // again). Everything else is taken as it was; clamped, milestone 1's statement exactly.
  // R3, carried K1: a legacy final or late was bound above, before its run; once reports go by obligation a ticket never deletes a report
  // obligation, bound or not.
  if (lifted) {
    await t.query("delete from errand_owed where errand_id = $1 and side = $2 and kind = $3 and kind not in ('final', 'late')", [e.id, side, marker]);
  } else await t.query("delete from errand_owed where errand_id = $1 and side = $2 and kind = $3", [e.id, side, marker]);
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
 * marker then stays, taken at that Agent's next run end). `clamp`: `takeOwed`'s (a turn past the clamp stays owed: `"deferred"`).
 */
export async function queueTurn(t: Tx, errandId: string, side: Side, what: Owed, clamp: QueueClamp = {}): Promise<QueuedTurn | "deferred"> {
  await owe(t, errandId, side, what, clamp);
  const { rows } = await t.query<{ agent_id: string; conversation_id: string | null }>(
    `select case when $2 = 'initiator' then initiator_id else target_id end as agent_id,
            case when $3::boolean then own_conversation_id else conversation_id end as conversation_id
       from errands where id = $1`,
    [errandId, side, OWN_OWED.has(what)],
  );
  const at = rows[0];
  if (!at || at.conversation_id === null) return "deferred";
  return (await takeOwed(t, { agentId: at.agent_id, conversationId: at.conversation_id }, clamp)) ?? "deferred";
}

/**
 * A turn queued again after its run could not be made: once per run that succeeded since (`requeued`, cleared by `claimTurn`,
 * `countMessage` and `addReport`: whenever a run's work is recorded) — the second time
 * `"spent"`, writing nothing. With `free` it is not counted (`requeued` untouched). `o`'s `built` and `turnsPerSide`: `takeOwed`'s clamp.
 */
export async function requeueOnce(t: Tx, errandId: string, side: Side, what: Owed, o: { free?: boolean } & QueueClamp = {}): Promise<QueuedTurn | "deferred" | "spent"> {
  if (!o.free) {
    const { rowCount } = await t.query("update errands set requeued = true where id = $1 and not requeued", [errandId]);
    if ((rowCount ?? 0) === 0) return "spent";
  }
  return queueTurn(t, errandId, side, what, o);
}

/**
 * The errand's card version raised (`errands.version`, 084; integration part 2, seam 4: until 084 the moment of an `errand-version:` mark):
 * the clock's moment in microseconds since the epoch, strictly above the one before even when the clock does not move (`greatest`). Every
 * card of the errand carries it (A's `errand`, B's `errand_received`, the vault card; deliver.ts `errandWireOf`), so that a client applies
 * only a copy newer than the one it holds. In the caller's transaction, which holds the errand's row (so two raises never interleave).
 * Called by every change of what a card shows — a state, the opening and its window, an ending, a vault note's answer; at milestone 2 also
 * an extension's post (D7). One statement.
 */
export async function bumpVersion(t: Tx, errandId: string): Promise<void> {
  await t.query(
    "update errands set version = greatest((extract(epoch from clock_timestamp()) * 1000000)::bigint, version + 1) where id = $1",
    [errandId],
  );
}

/** Milestone 1's name of `bumpVersion`. */
export const touchErrand = bumpVersion;

/**
 * The errand's card version as it stands (what `errandWireOf` sends as `version`: 0 before the errand's first change, or for no such
 * errand). Read in the caller's transaction; under the errand's row lock nothing raises it until the commit.
 */
export async function cardVersion(q: Queryable, errandId: string): Promise<number> {
  const { rows } = await q.query<{ v: string }>("select coalesce((select version from errands where id = $1), 0)::text as v", [errandId]);
  return Number(rows[0]?.v ?? 0);
}

/** A's line for an ending (the plan's table, Task 0.2 `endErrand`). */
function endLine(e: ErrandRow, reason: EndReason, o: { by?: string; cause?: EndCause; side?: Side }): LineCode {
  if (isPerson(e)) return personEndLine(e, reason, o);
  switch (reason) {
    case "cancelled":
      return o.by === e.ownerId ? "ended_self" : "ended_other";
    case "unavailable":
      // An instruction too long to be given whole (integration part 2, seam 5): its own line.
      if (o.cause === "too_long") return "too_long";
      // An errand to a person no longer reachable (P2, N9): the neutral 「联系不上 {P}」, whatever failed.
      if (o.cause === "unreachable") return "unreachable";
      return o.side === "target" || o.cause === "asker_share" || o.cause === "others_limit" ? "unavailable_other" : "unavailable_self";
    case "declined":
      // An errand to a person (P3, N10): P's 不回答 — 「{P} 没有回答。」.
      return o.cause === "declined" ? "declined_by_person" : "declined";
    default:
      return reason;
  }
}

/**
 * P5 (N9, N10; R2-8): A's line for an ending of an errand to a PERSON — never a word of an "Agent" of P's, never a cause P would not want
 * told (a block, a bar, a stop, a closed way): whatever on the person's side could not go on reads the one neutral 「联系不上 {P}」
 * (`unreachable`). P's 不回答 → `declined_by_person`; no reply within the lifetime (`expired`, cause `no_reply`) → `no_reply`; A's 结束 →
 * `ended_self`; X's own side (lost, paused, deleted, disabled, a switch) → `unavailable_self`; a privacy stop, a withdrawal, an
 * instruction too long → their own lines, as for an Agent. (A line the caller names — `points_self`, `privacy_spent` — is its own;
 * `share_self`, a target's budget, names P's "额度" and reads `unreachable` for a person: `endErrand`.)
 */
function personEndLine(e: ErrandRow, reason: EndReason, o: { by?: string; cause?: EndCause; side?: Side }): LineCode {
  switch (reason) {
    case "cancelled":
      return o.by === e.ownerId ? "ended_self" : "ended_other";
    case "declined":
      // (X disabled by the operator is X's own side — `end_side` initiator, as opening.ts ends it.)
      return o.cause === "declined" ? "declined_by_person" : o.side === "initiator" ? "unavailable_self" : "unreachable";
    case "expired":
      return o.cause === "no_reply" ? "no_reply" : "expired";
    case "unavailable":
      if (o.cause === "too_long") return "too_long";
      // (One life: a close handed on by `haltPerson` carries reason, cause and side only — the judge's and the points' lines, which their
      // callers name, are read from the cause, as `personCloseSql` reads them.)
      if (o.cause === "judge") return "privacy_spent";
      if (o.cause === "money") return "points_self";
      return o.cause === "unreachable" || o.side === "target" || o.cause === "asker_share" || o.cause === "others_limit" ? "unreachable" : "unavailable_self";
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
export async function endClosed(t: Tx, e: Pick<ErrandRow, "id" | "initiatorId" | "targetId">, built?: Built): Promise<EndedRuns | null> {
  const own = await closedBySubject(t, e.initiatorId, e.targetId);
  return endErrand(t, e.id, "declined", { ...(own ? {} : { side: "target" as const }), ...(built ? { built } : {}) });
}

/** SQL: S's last seq now, of errand row `errands` (D12's endpoint); null while the errand has no S. */
const S_END = "(select coalesce(max(m.seq), 0) from messages m where m.conversation_id = errands.conversation_id)";

/**
 * Ends a live errand (`drafting`, `holding`, `open`; else null, writing nothing): `ended` with its reason, cause, side and who ended it;
 * everything owed (`errand_owed`), `next_side` and `listening_until` cleared; `end_seq` frozen at S's last seq (D12: the caller holds S's
 * row when there is one — End's order, opening.ts — so nothing later in S is covered by a report). Its active runs (`lockActiveRuns`, after
 * the errand's row): a queued one `cancelled` (`errand_ended`), a running one marked `interrupted`. One `line` delivery for A. B gets no
 * line — at milestone 1.
 * I3 step 4 (design I3-1, I3-2: THE closing is part of the ending): given `o.built` (what is built; every caller of an errand that may
 * have opened hands it in) the ending also closes an errand that OPENED, in the same statement sequence (deliver.ts `closeOpenedErrand`):
 * each owner's final owed at the frozen endpoint (one for a same-owner thread) and B's closing line — `o.targetLine` when the caller
 * names it (null: none), else by the ending (`targetLineOf`). Each side's line is then held until that side's final or its refusal.
 * Queueing the finals is the caller's, when it holds S's row (engine.ts `takeFinals`); else the sweep's or the next run end's.
 */
export async function endErrand(
  t: Tx,
  id: string,
  reason: EndReason,
  o: { by?: string; cause?: EndCause; side?: Side; line?: LineCode | null; built?: Built; targetLine?: TargetLineCode | null } = {},
): Promise<EndedRuns | null> {
  const e = await lockErrand(t, id);
  if (!e || !(e.state === "drafting" || e.state === "holding" || e.state === "open")) return null;
  // (One life, B1: the delete names what an ending drops — every obligation with no endpoint. A report obligation fixed to an endpoint
  // (`upto_seq`: a final or a late, which migration 084's trigger lets go only by its report or a told refusal) stays owed; an Agent
  // errand's live row never has one, so for an Agent this is the delete it always was.)
  await t.query(
    `with owed as (delete from errand_owed where errand_id = $1 and upto_seq is null)
     update errands set state = 'ended', end_reason = $2, end_cause = $3, end_side = $4, ended_by = $5, ended_at = now(),
            next_side = null, listening_until = null, end_seq = case when conversation_id is not null then ${S_END} end
      where id = $1`,
    [id, reason, o.cause ?? null, o.side ?? null, o.by ?? null],
  );
  await bumpVersion(t, id);
  const halted = await haltRuns(t, id);
  // (`o.line`, R2 fix round 2, F3: the line an ending tells A when its reason and cause alone do not say it — a lifted step's privacy
  // judgement refused for A's spent count, §4's `privacy_spent`. Milestone 1 passes none: `endLine`'s.)
  // (P5: an errand to a person never reads `share_self` — the budget of a target's Agent it names is none of a person's.)
  // (One life: `o.line` null — a person card closed by its deadline after P replied — writes no line: what reaches A is X's final.)
  const line = o.line !== undefined && !(o.line === "share_self" && isPerson(e)) ? o.line : endLine(e, reason, o);
  if (line !== null) await addDelivery(t, { errandId: id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: line });
  if (o.built) await closeOpenedErrand(t, id, { line: o.targetLine !== undefined ? o.targetLine : targetLineOf(e, reason, o), built: o.built });
  return halted;
}

/**
 * B's closing line for an ending (§4's table "What each owner reads, by cause"; I3-2: one table, read by `endErrand`): End — `ended_b`
 * when A pressed it, B's own 「已结束。」 (`ended_self`) when B did; the target's side could not go on (its Agent, B's number, A's share
 * of it) → `stopped_b`; the initiator's side could not, or a privacy check stopped the thread (never A's reason) → `peer_stopped`; a
 * switch, an access taken away, an expiry → none (B's card says it).
 */
export function targetLineOf(e: Pick<ErrandRow, "ownerId">, reason: EndReason, o: { by?: string; cause?: EndCause; side?: Side }): TargetLineCode | null {
  if (reason === "cancelled") return o.by === e.ownerId ? "ended_b" : "ended_self";
  if (reason === "private") return "peer_stopped";
  if (reason !== "unavailable") return null;
  if (o.cause === "switch") return null;
  if (o.side === "target" || o.cause === "asker_share" || o.cause === "others_limit") return "stopped_b";
  return "peer_stopped";
}

/** Errand `id`'s active runs as an ending leaves them (`lockActiveRuns`, after the errand's row): a queued one `cancelled` (`errand_ended`), a running one marked `interrupted`. */
async function haltRuns(t: Tx, id: string): Promise<EndedRuns> {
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
  return {
    cancelled: queued.rows.map((r) => ({ ownerId: r.owner_id, conversationId: r.conversation_id, run: toWireRun(r) })),
    running: running.rows.map((r) => r.id),
    idle: queued.rows.map((r) => ({ agentId: r.agent_id, conversationId: r.conversation_id })),
  };
}

/**
 * The mark of an open errand whose ending waits for its own transaction (`endOrHalt`; errands/deferred.ts `endDeferred` reads and clears
 * it): `errand-halted:<id>|<reason>|<cause>|<side>` — the ending as its caller decided it, carried whole (an empty field: none).
 */
export const HALTED = "errand-halted:";
export const haltedPrefix = (errandId: string): string => `${HALTED}${errandId}|`;
export type HaltedEnding = { reason: EndReason; cause?: EndCause; side?: Side };
export const haltedKey = (errandId: string, o: HaltedEnding): string => `${haltedPrefix(errandId)}${o.reason}|${o.cause ?? ""}|${o.side ?? ""}`;
/** The ending a mark's key carries. */
export function haltedEnding(key: string): HaltedEnding {
  const [reason, cause, side] = key.slice(key.indexOf("|") + 1).split("|");
  return { reason: reason as EndReason, ...(cause ? { cause: cause as EndCause } : {}), ...(side ? { side: side as Side } : {}) };
}
/** Whether errand `errandId` carries the mark (read under its row's lock: nothing writes or clears one without it). */
export async function isHalted(q: Queryable, errandId: string): Promise<boolean> {
  return ((await q.query("select 1 from errand_marks where starts_with(key, $1) limit 1", [haltedPrefix(errandId)])).rowCount ?? 0) > 0;
}

/**
 * I3-4 (design v3): an ending asked by a caller that does NOT hold S's row — a pause or delete, a switch's cleanup, an access taken away, a
 * disable: transactions about an Agent or a contact, whose locks cannot be put in the ending's order (S → Agents → errand).
 * `lifted` (reports go by obligation) and the errand OPEN (its thread exists): nothing is ended here. Its active runs are halted exactly
 * as an ending halts them (the caller announces them as before) and the errand is marked (`haltedKey`); the caller's `AfterCommit` then
 * ends it in a transaction of its own under the ending's locks, with the reason, cause and side decided HERE (`endDeferred`: the mark
 * carries them; the ending was decided when this transaction committed and is not asked again); the sweep does after a crash. Between
 * the two commits its runs are gone, a run of it that ends changes nothing (engine.ts `runEnded`), and every admission reads
 * availability and access again. An errand marked already keeps its first ending.
 * Otherwise — clamped, or an errand not yet opened (`drafting`, `holding`: no S to take) — `endErrand`, statement for statement.
 */
export async function endOrHalt(
  t: Tx,
  id: string,
  reason: EndReason,
  o: { by?: string; cause?: EndCause; side?: Side; line?: LineCode },
  lifted: boolean,
): Promise<EndedRuns | null> {
  if (!lifted) return endErrand(t, id, reason, o);
  const e = await lockErrand(t, id);
  if (!e || e.state !== "open") return endErrand(t, id, reason, o);
  await t.query(
    "insert into errand_marks (key, at) select $1, clock_timestamp() where not exists (select 1 from errand_marks where starts_with(key, $2)) on conflict (key) do nothing",
    [haltedKey(id, { reason, ...(o.cause ? { cause: o.cause } : {}), ...(o.side ? { side: o.side } : {}) }), haltedPrefix(id)],
  );
  return haltRuns(t, id);
}

/**
 * An open errand settles: `done`, listening until `lifetimeHours` after it opened (an errand to a person: never, P5), `end_seq` frozen at S's last seq (D12; the caller holds
 * S's row). Milestone 2: `o.provisional` (D2: settled by the grace or by unanswered consultations) and `o.fuse` (D3) are recorded with it.
 * True iff a row changed.
 */
export async function settleErrand(
  t: Tx,
  id: string,
  lifetimeHours: number,
  o: { provisional?: boolean; fuse?: Fuse; built?: Built; targetLine?: TargetLineCode | null; raised?: boolean } = {},
): Promise<boolean> {
  const { rows } = await t.query<{ id: string | null; again: boolean; person: boolean }>(
    // Only a report can still run on a done errand: anything else owed goes with the settling. (P5: an errand to a person never listens —
    // a tagged reply after its card closed is refused, anything else P writes in S is ordinary chat no errand ever reads, R2-5.)
    // (Task R1b: `end_seq` is frozen once — an open errand has none, except a person card settled before and answered again, whose first
    // endpoint stands: its later report reads from there; `again` says it was one, read from the row before this statement changed it.)
    // (One life: a person errand is never settled — the statement changes nothing of one and says so, `person`; no statement is added.)
    `with prior as (select end_seq is not null as again, ${PERSON_SQL} as person from errands where id = $1),
     settled as (
       update errands set state = 'done', next_side = null, idle_since = null,
              listening_until = case when ${PERSON_SQL} then null else opened_at + make_interval(hours => $2) end,
              end_seq = coalesce(end_seq, ${S_END}), provisional = $3, fuse = $4, consulting = null
        where id = $1 and state = 'open' and not ${PERSON_SQL}
        returning id),
     owed as (delete from errand_owed o using settled where o.errand_id = settled.id and o.kind not in ('final', 'late'))
     select (select id from settled) as id, coalesce((select again from prior), false) as again, coalesce((select person from prior), false) as person`,
    [id, lifetimeHours, o.provisional === true, o.fuse ?? null],
  );
  // One life (§1): settling a person card is a path that was missed — loud, never a quiet `done`.
  if (rows[0]?.person === true) throw new Error("errands: a person errand is never settled (person-close.ts closePerson)");
  if (rows[0]?.id == null) return false;
  const again = rows[0]!.again;
  // (`o.raised`, I3 step 7: the commit raised the card version already — an extension's post — so it moves once.)
  if (o.raised !== true) await bumpVersion(t, id);
  // I3 step 4 (as `endErrand`): the settling closes the thread — both finals owed, B's line by how it settled (the far fuse, provisionally,
  // or done) unless the caller names it.
  if (o.built) {
    const line: TargetLineCode = o.fuse === "turns" ? "fuse_turns" : o.fuse === "hours" ? "fuse_hours" : o.provisional === true ? "provisional_b" : "done_b";
    // A's closing line by how the thread settled, written here and held until X's final or its refusal (one line a side: the final's
    // post adds no `done` beside it, `addReport`). For an errand that opened only (as the closing).
    const a: LineCode = o.fuse === "turns" ? "fuse_turns" : o.fuse === "hours" ? "fuse_hours" : o.provisional === true ? "provisional" : "done";
    // (Task R2 B: for a person card only the lifetime's own line (`fuse_hours`: it closes there) — settled any other way it stays
    // answerable by P until its lifetime ends, and A's card says so; no line says 已办完 / 先停在这里 while P can still answer. What X
    // settled reaches A as X's report.)
    if (!again) await t.query(
      `insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n)
       select e.id, e.owner_id, e.initiator_id, 'line', $2, 0 from errands e where e.id = $1 and e.opened_at is not null and ($2 = 'fuse_hours' or not ${personSql("e")})
       on conflict (errand_id, owner_id, kind, code, n) do nothing`,
      [id, a],
    );
    await closeOpenedErrand(t, id, { line: o.targetLine !== undefined ? o.targetLine : line, built: o.built });
  }
  return true;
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
 * A report of `side`: numbered after that side's reports so far; its endpoint recorded (`upto_seq`, 084: `r.uptoSeq`, else what loaders.ts
 * `reportEndSql` reads for it — the `errand_thread_seq` of the latest report run of its errand, kind and side's Agent begun by now, else
 * the opening message's seq − 1, else 0 — so that the row says what milestone 1 read from its run); `interim` and `late` counted on the
 * row (an interim on its side's fuse too, D3); a `report` delivery to that side's owner (and for the initiator's `final` a `done` line);
 * and the retry free again (`requeued` cleared: the report's run succeeded). Null, writing nothing, once that side has a `final`. It takes
 * the errand's row first (`for update`; a no-op when the caller holds it, as the lock order has it), so the number and the one-final check
 * are never read stale by two writers at once.
 */
export async function addReport(t: Tx, r: { errandId: string; side: Side; kind: ReportKind; text: string; uptoSeq?: number; byObligation?: boolean }): Promise<{ n: number } | null> {
  const s = prefix(r.side);
  await t.query("select 1 from errands where id = $1 for update", [r.errandId]);
  const seen = await t.query<{ n: number; finals: number }>(
    "select count(*)::int as n, count(*) filter (where kind = 'final')::int as finals from errand_reports where errand_id = $1 and side = $2",
    [r.errandId, s],
  );
  if (r.kind === "final" && seen.rows[0]!.finals > 0) return null;
  const n = seen.rows[0]!.n + 1;
  const inserted = await t.query<{ id: string }>(
    `insert into errand_reports (errand_id, side, n, kind, text, upto_seq)
     select e.id, $2, $3, $4, $5, coalesce($6::bigint,
              (select x.errand_thread_seq from agent_runs x
                where x.errand_id = e.id and x.errand_step = 'report' and x.errand_report = $4
                  and x.agent_id = case when $2 = 'initiator' then e.initiator_id else e.target_id end
                  and x.started_at <= now()
                order by x.started_at desc, x.id desc limit 1),
              (select o.seq from messages o where o.conversation_id = e.conversation_id and o.sender_id = e.initiator_id
                  and o.client_txn = 'errand:' || e.id::text || ':opening') - 1,
              0)
       from errands e where e.id = $1
     returning id`,
    [r.errandId, s, n, r.kind, r.text, r.uptoSeq ?? null],
  );
  const count = r.kind === "interim" ? `${s}_reports = ${s}_reports + 1, ${s}_fuse = ${s}_fuse + 1, ` : r.kind === "late" ? `${s}_late = ${s}_late + 1, ` : "";
  // A final written: that side's refused final, kept for its owner's press (`queueSummary`), is owed no more (fix round 1, finding 4) —
  // in the same statement. At milestone 1 nothing is refused: it deletes nothing. R2S (`r.byObligation`, reports by obligation): no
  // statement deletes a report obligation — the refused final stays as it is, discharged (or to be) by its told line, and its owner's
  // press reads that this final is written (`queueSummary`).
  const gone = r.kind === "final" && r.byObligation !== true ? `with gone as (delete from errand_owed where errand_id = $1 and side = '${s}' and kind = 'final' and refused_at is not null) ` : "";
  await t.query(`${gone}update errands set ${count}requeued = false where id = $1`, [r.errandId]);
  const who = await t.query<{ owner_id: string; agent_id: string; person: boolean }>(
    s === "initiator"
      ? `select owner_id, initiator_id as agent_id, ${PERSON_SQL} as person from errands where id = $1`
      : `select target_owner_id as owner_id, target_id as agent_id, ${PERSON_SQL} as person from errands where id = $1`,
    [r.errandId],
  );
  const to = who.rows[0]!;
  await addDelivery(t, { errandId: r.errandId, ownerId: to.owner_id, agentId: to.agent_id, kind: "report", code: s, n, reportId: inserted.rows[0]!.id });
  // (Task R2 B: never for a person card — no line says 已办完 while P may still answer; the card says when it closed.)
  if (r.kind === "final" && s === "initiator" && !to.person) {
    // Milestone 1: the `done` line with X's final. I3 step 4 (one line a side): once reports go by obligation the thread's closing wrote
    // A's line already (the ending's, or the settling's by how it settled) — `done` is added only for an errand that has none (closed
    // while clamped).
    const closed =
      r.byObligation === true &&
      ((await t.query("select 1 from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' and code = any($3::text[]) limit 1", [r.errandId, to.owner_id, [...CLOSING]])).rowCount ?? 0) > 0;
    if (!closed) await addDelivery(t, { errandId: r.errandId, ownerId: to.owner_id, agentId: to.agent_id, kind: "line", code: "done" });
  }
  return { n };
}

// ---------- milestone 2: obligations, the owner's summary, extensions (084; none is called at milestone 1)

function toOwed(r: Raw): OwedRow {
  return {
    errandId: r.errand_id,
    side: r.side,
    kind: r.kind,
    revision: r.revision,
    uptoSeq: r.upto_seq === null ? null : Number(r.upto_seq),
    tries: r.tries,
    refusedAt: r.refused_at,
    createdAt: r.created_at,
  };
}
const OWED_COLUMNS = "o.errand_id, o.side, o.kind, o.revision, o.upto_seq::text as upto_seq, o.tries, o.refused_at, o.created_at";

/** What errand `errandId` owes, every obligation: the initiator's side first, each side by rank (`OWED_RANK`). */
export async function oweds(q: Queryable, errandId: string): Promise<OwedRow[]> {
  const { rows } = await q.query(
    `select ${OWED_COLUMNS} from errand_owed o where o.errand_id = $1 order by o.side, array_position(${RANK_SQL}, o.kind)`,
    [errandId],
  );
  return rows.map(toOwed);
}

/**
 * D12 (fix round 1, finding 3): `side`'s final owed after its errand's ending or settling — the milestone-2 path beside milestone 1's `owe`:
 * fixed to the frozen endpoint (`upto_seq` = `end_seq`) at the errand's revision, beside whatever else that side owes, admitted by
 * `takeOwed` on a `done` AND an `ended` errand. True iff owed now; false, writing nothing, while the errand has no frozen endpoint (not
 * `done` or `ended`, or never had an S), once that side owes a final already, or once that side's final is written (one final per owner).
 * Takes the errand's row first.
 */
export async function oweFinal(t: Tx, errandId: string, side: Side): Promise<boolean> {
  const s = prefix(side);
  const kind = await t.query<{ person: boolean }>(`select ${PERSON_SQL} as person from errands where id = $1 for update`, [errandId]);
  // An errand to a person (migration 086, N1): the person owes no final — no target obligation is ever written.
  if (s === "target" && kind.rows[0]?.person === true) return false;
  const { rowCount } = await t.query(
    `insert into errand_owed (errand_id, side, kind, revision, upto_seq)
     select e.id, $2, 'final', e.revision, e.end_seq from errands e
      where e.id = $1 and e.state in ('done', 'ended') and e.end_seq is not null
        and not exists (select 1 from errand_reports p where p.errand_id = e.id and p.side = $2 and p.kind = 'final')
     on conflict do nothing`,
    [errandId, s],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * D12: report run `runId`'s paid report could not be admitted (R1/R5 call this where the admission refuses it) — recorded on its
 * obligation: `refused_at` now and one try more. The run took the obligation when it was queued (`takeOwed`), so it is written back from the
 * run itself — its side, its kind, its revision and what it covers (`covers_seq` as `upto_seq`) — or, when it still stands (a run of the
 * owner's press, `queueSummary`, which leaves it), updated in place, its endpoint and revision kept (fix round 1, finding 4). It stays owed
 * and refused: the sweep never runs it (`owedSql`), the owner's card offers 「让 {Agent} 总结一下」. True iff recorded; false for a run that
 * is no report of a party to its errand, or a final once that side's final is written. One statement after the errand's row (`for update`).
 * R1S (migration 084's trigger: a report obligation ends only by its report or a TOLD refusal): the `line` delivery `told` (its code and
 * number) is written here FOR this obligation (`lineFor`: its delivery key on the line, R2S) to that side's owner, and the refusal names
 * it (`line_id`) — the table refuses a refusal naming any other line. Refused before (told or not yet): one try more, its line kept, no new
 * line. R2S (D2): the refusal is NOT its discharge — the obligation is discharged, and a late one's later words re-derived (C2), in the
 * transaction that stores that line in the owner's chat (deliver.ts `storeDelivery`); `_late` is no longer read here.
 */
export async function refuseOwed(
  t: Tx,
  runId: string,
  told: { code: LineCode; n?: number },
  _late: { config?: { errands: { lateReports: number } }; clamp?: QueueClamp } = {},
): Promise<boolean> {
  await t.query("select 1 from errands e join agent_runs r on r.errand_id = e.id where r.id = $1 for update of e", [runId]);
  // (R2S: its obligation is the row of its kind that is owed — or, discharged already, a final's, or the late one fixed to what the run
  // covers: a refusal told before counts a try on it. `errand_obligations`, every row: a discharged one is no longer in `errand_owed`.)
  const { rows } = await t.query<{ errand_id: string; side: Side; kind: ReportKind; owner_id: string; agent_id: string; id: string | null; refused: boolean | null; upto: string | null }>(
    `select e.id as errand_id, s.side, r.errand_report as kind,
            case when s.side = 'initiator' then e.owner_id else e.target_owner_id end as owner_id, r.agent_id, o.id, o.refused_at is not null as refused,
            coalesce(o.upto_seq, r.covers_seq)::text as upto
       from agent_runs r join errands e on e.id = r.errand_id
      cross join lateral (select case when r.agent_id = e.initiator_id then 'initiator' else 'target' end as side) s
       left join errand_obligations o on o.errand_id = e.id and o.side = s.side and o.kind = r.errand_report
                                     and ((o.report_message_id is null and o.refusal_line_id is null) or o.kind = 'final' or o.upto_seq = r.covers_seq)
      where r.id = $1 and r.errand_step = 'report' and r.errand_report is not null and r.agent_id in (e.initiator_id, e.target_id)
        and not (r.errand_report = 'final' and exists (select 1 from errand_reports p where p.errand_id = e.id and p.kind = 'final' and p.side = s.side))
        and not (r.errand_report = 'late' and o.upto_seq is not null and o.upto_seq <> r.covers_seq)
        and o.report_id is null`,
    [runId],
  );
  // (R2 fix round 2, F1: an obligation whose report is written — `report_id` named, its message on its way to the owner — is no refusal's:
  // it goes when that message is stored. Nothing recorded.)
  // R2 fix round 1, finding 3: a late run's obligation is the one fixed to what it covers (`upto_seq` = its `covers_seq`). A late row fixed
  // elsewhere is ANOTHER obligation — derived from this one's discharge (B's later words) — never refused for this run: nothing recorded.
  const at = rows[0];
  if (at === undefined) return false;
  if (at.refused === true) {
    await t.query("update errand_obligations set tries = tries + 1 where id = $1", [at.id]);
    return true;
  }
  if (at.upto === null) return false;
  // (R2S: the line carries the obligation's delivery key; the refusal is told — and the obligation discharged, and a late one's later words
  // derived — in the transaction that STORES that line in the owner's chat, deliver.ts `storeDelivery`. Nothing is derived here.)
  const key = owedKey(at.errand_id, at.side, at.kind as "final" | "late", Number(at.upto));
  const lineId = await lineFor(t, { errandId: at.errand_id, ownerId: at.owner_id, agentId: at.agent_id, code: told.code, n: told.n ?? 0, owedKey: key });
  if (at.id !== null) {
    await t.query("update errand_obligations set refused_at = now(), tries = tries + 1, upto_seq = coalesce(upto_seq, $3::bigint), line_id = $2 where id = $1", [
      at.id,
      lineId,
      at.upto,
    ]);
  } else {
    await t.query(
      `insert into errand_obligations (errand_id, side, kind, revision, upto_seq, tries, refused_at, line_id)
       select r.errand_id, $3, r.errand_report, r.errand_revision, $4::bigint, 1, now(), $2 from agent_runs r where r.id = $1`,
      [runId, lineId, at.side, at.upto],
    );
  }
  return true;
}

/**
 * R1S (C1), R2S: the `line` delivery to `ownerId` telling `code` (number `n`) FOR the obligation whose delivery key is `owedKey` (`owedKey`,
 * recorded on the line: `errand_deliveries.owed_key`) — its id, which that obligation's refusal names (`line_id`; migration 084 accepts no
 * line of another key, and discharges the obligation only once this line is stored). Written, or the one line written for this key before
 * (one line a key). A line of the same outbox key (`addDelivery`'s: errand, owner, code and number) written for something else is never
 * taken for it: this one is then numbered past every line of its code. One statement.
 */
export async function lineFor(t: Tx, l: { errandId: string; ownerId: string; agentId: string; code: LineCode; n: number; owedKey: string }): Promise<string> {
  const { rows } = await t.query<{ id: string }>(
    `with ins as (insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, owed_key) values ($1, $2, $3, 'line', $4, $5, $6)
                  on conflict (errand_id, owner_id, kind, code, n) do nothing returning id),
          mine as (select id from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' and owed_key = $6),
          past as (insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, owed_key)
                   select $1, $2, $3, 'line', $4,
                          (select coalesce(max(d.n), 0) + 1 from errand_deliveries d where d.errand_id = $1 and d.owner_id = $2 and d.kind = 'line' and d.code = $4), $6
                    where not exists (select 1 from ins) and not exists (select 1 from mine)
                   returning id)
     select id from ins union all select id from mine union all select id from past
     limit 1`,
    [l.errandId, l.ownerId, l.agentId, l.code, l.n, l.owedKey],
  );
  return rows[0]!.id;
}

/**
 * D12: the owner of `side` pressed 「让 {Agent} 总结一下」 — that side's refused `final` queued as THE OWNER'S OWN run (lane `own`, caller and
 * owner that side's owner: on the owner's own points, never the others' share), covering what the obligation was fixed to (`upto_seq`,
 * else the frozen `end_seq`, else S's last seq), at the obligation's revision. The obligation is NOT taken (fix round 1, finding 4): it
 * stays, refused, so that a second refusal of this run counts on it (`refuseOwed`) and a run that ends otherwise leaves the button; it is
 * pressed no more once that side's final is written. Null, doing nothing, when the side has no refused final whose final is unwritten, the
 * errand has no S, or that side's Agent has an active run in S (pressed again while it runs). The caller holds S's row (L3), as for
 * `takeOwed`. R2S: a refused final is DISCHARGED once its told line is in its owner's chat (migration 084) — no longer in `errand_owed`,
 * what is owed — so the press reads every obligation row (`errand_obligations`); only reports by obligation reach this (the route).
 */
export async function queueSummary(t: Tx, errandId: string, side: Side): Promise<QueuedTurn | null> {
  const s = prefix(side);
  const e = await lockErrand(t, errandId);
  if (!e || e.conversationId === null) return null;
  const owed = await t.query(
    `select 1 from errand_obligations o where o.errand_id = $1 and o.side = $2 and o.kind = 'final' and o.refused_at is not null
        and not exists (select 1 from errand_reports p where p.errand_id = o.errand_id and p.side = o.side and p.kind = 'final')`,
    [e.id, s],
  );
  if ((owed.rowCount ?? 0) === 0) return null;
  const agentId = s === "initiator" ? e.initiatorId : e.targetId;
  const ownerId = s === "initiator" ? e.ownerId : e.targetOwnerId;
  const active = await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') limit 1", [agentId, e.conversationId]);
  if ((active.rowCount ?? 0) > 0) return null;
  const inserted = await t.query<RunRow>(
    `with o as (select o.upto_seq, o.revision from errand_obligations o where o.errand_id = $4 and o.side = $6 and o.kind = 'final'),
          c as (select coalesce((select upto_seq from o), (select end_seq from errands where id = $4),
                                (select coalesce(max(m.seq), 0) from messages m where m.conversation_id = $1)) as seq)
     insert into agent_runs as r (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                  asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq)
     select 'reply', 'queued', $1, $2, $3, $3, 'own', 'human', c.seq, '{}'::bigint[], array[$3::uuid], $4, 'report', 'final', null,
            coalesce((select revision from o), $5), null
       from c
     returning ${RUN_COLUMNS}`,
    [e.conversationId, agentId, ownerId, e.id, e.revision, s],
  );
  return { ownerId, conversationId: e.conversationId, run: toWireRun(inserted.rows[0]!), errand: { step: "final", own: false, errandId: e.id } };
}

function toExtension(r: Raw): ExtensionRow {
  return { errandId: r.errand_id, revision: r.revision, callSeqs: (r.call_seqs as string[]).map(Number), reportId: r.report_id, state: r.state, createdAt: r.created_at };
}
const EXTENSION_COLUMNS = "x.errand_id, x.revision, x.call_seqs::text[] as call_seqs, x.report_id, x.state, x.created_at";

/** D9: an extension of errand `errandId` at `revision` (R + 1) written with the ask, `staged`. True iff inserted (one per revision). */
export async function addExtension(t: Tx, x: { errandId: string; revision: number; callSeqs: readonly number[]; reportId: string | null }): Promise<boolean> {
  const { rowCount } = await t.query(
    "insert into errand_extensions (errand_id, revision, call_seqs, report_id) values ($1, $2, $3::bigint[], $4) on conflict do nothing",
    [x.errandId, x.revision, x.callSeqs, x.reportId],
  );
  return (rowCount ?? 0) > 0;
}

/** The extension of errand `errandId` at `revision`, or null. */
export async function readExtension(q: Queryable, errandId: string, revision: number): Promise<ExtensionRow | null> {
  const { rows } = await q.query(`select ${EXTENSION_COLUMNS} from errand_extensions x where x.errand_id = $1 and x.revision = $2`, [errandId, revision]);
  return rows[0] ? toExtension(rows[0]) : null;
}

/** The extensions not posted yet (`staged`, `passed`), oldest first: the sweep re-runs a `staged` one's notes pass (S6). */
export async function unpostedExtensions(q: Queryable): Promise<ExtensionRow[]> {
  const { rows } = await q.query(`select ${EXTENSION_COLUMNS} from errand_extensions x where x.state <> 'posted' order by x.created_at, x.errand_id`);
  return rows.map(toExtension);
}

/**
 * The errand's row taken (`for update`) and whether it is `open` at revision `revision` − 1 — what an extension at `revision` needs to pass
 * or post. Its own statement, BEFORE the extension's: a statement that waited for the row would read the rest from before the wait.
 */
async function openBefore(t: Tx, errandId: string, revision: number): Promise<boolean> {
  const { rows } = await t.query<{ ok: boolean }>("select state = 'open' and revision = $2::int - 1 as ok from errands where id = $1 for update", [errandId, revision]);
  return rows[0]?.ok === true;
}

/**
 * D9: the notes pass of a `staged` extension finished — the row `passed` and, in the SAME statement, the initiator's `extension` owed at
 * the row's revision (beside whatever else it owes), so that a crash before the run is queued leaves an obligation the sweep's owed-run
 * pass queues. Only while its errand is `open` at the revision before the extension's, and while no other revision's extension is owed
 * (one `extension` obligation at a time, `errand_owed`'s key): otherwise false, the row left `staged`, nothing owed (fix round 1, finding
 * 6). True iff the row moved to `passed` with its obligation. Takes the errand's row first.
 */
export async function passExtension(t: Tx, errandId: string, revision: number): Promise<boolean> {
  if (!(await openBefore(t, errandId, revision))) return false;
  const { rows } = await t.query(
    `with x as (update errand_extensions set state = 'passed'
                 where errand_id = $1 and revision = $2 and state = 'staged'
                   and not exists (select 1 from errand_owed o where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'extension' and o.revision <> $2)
                 returning errand_id, revision),
          owed as (insert into errand_owed (errand_id, side, kind, revision)
                   select x.errand_id, 'initiator', 'extension', x.revision from x
                   on conflict do nothing)
     select 1 from x`,
    [errandId, revision],
  );
  return rows.length > 0;
}

/**
 * D7: the extension's post — in the post's transaction: the row `posted`, the errand's revision raised to the row's (R + 1, so A's card
 * lists its notes from this commit: deliver.ts lists `revision ≤ e.revision`), its count and the initiator's fuse raised (D3), the unsure
 * run and the initiator's unanswered consultations reset (D2: A answered) with `consulting` cleared only when it was `'initiator'` (never
 * B's `'target'`), and the card version bumped. True iff it posted: the row `passed`, its errand `open` at revision R (fix round 1,
 * finding 6: an errand ended or settled since publishes nothing). Takes the errand's row first (a no-op when the post holds it).
 */
export async function postExtension(t: Tx, errandId: string, revision: number): Promise<boolean> {
  if (!(await openBefore(t, errandId, revision))) return false;
  const { rows } = await t.query(
    `with x as (update errand_extensions set state = 'posted'
                 where errand_id = $1 and revision = $2 and state = 'passed'
                 returning revision)
     update errands set revision = x.revision, extensions = extensions + 1, initiator_fuse = initiator_fuse + 1, unsure_run = 0,
            initiator_consults = 0, consulting = case when consulting = 'initiator' then null else consulting end
       from x
      where errands.id = $1
     returning errands.id`,
    [errandId, revision],
  );
  if (rows.length === 0) return false;
  await bumpVersion(t, errandId);
  return true;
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
