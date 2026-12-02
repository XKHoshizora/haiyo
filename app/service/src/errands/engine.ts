import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgentsOf } from "../agents/store.ts";
import type { RunEnd } from "../agents/runtime/port.ts";
import type { Tx } from "../db.ts";
import type { QueueClamp } from "./basis.ts";
import { unreadInThread } from "./loaders.ts";
import type { RunEnded } from "./seams.ts";
import { addDelivery, endErrand, lockErrand, queueTurn, requeueOnce, settleErrand, takeOwed } from "./store.ts";
import type { EndCause, ErrandRow, ErrandStep, Owed, QueuedTurn, ReportKind, RunErrand, Side } from "./types.ts";

/**
 * Errands (托办), lane B: the thread engine (docs/design/2026-11-28-errands-plan.md, B2b; v2 §3.3). Every function takes the caller's
 * transaction, which holds the run's conversation row, its Agent's and the errand's (the lock order: the errand before the run, L2);
 * none logs anything but counters.
 */

/**
 * What a run's end did to its errand, for after commit (the seam's own shape, `RunEnded`): the run it queued (owed or requeued; its
 * errand is `queued.errand.errandId`, which may be an OLDER errand of the same Agent there: `takeOwed`), and, when it ended the run's own
 * errand (`run.errandId`), what `endErrand` ended.
 */
export type RunEndedResult = Awaited<ReturnType<RunEnded>>;

/**
 * Why a run that ended `end` ends its errand at once (never tried again: plan T34, T37): its owner's money (`no_quota`), its Agent
 * paused or deleted, its model gone — or its model's context unable to hold what the run must be given whole (`context_too_small`: no
 * call was made, and a second try would find the same; fix round 2, ruling 3: an opening whose instruction does not fit whole). For an
 * opening (or an extension: the instruction is what must be given whole) that is `too_long`, its own cause and A's own line (integration
 * part 2, seam 5); for any other run it is the model's (`model`). Null for anything else.
 */
export function causeOf(end: RunEnd, step?: ErrandStep): EndCause | null {
  if (end.status === "failed" && end.error === "no_quota") return "money";
  if (end.status === "failed" && end.error === "context_too_small" && (step === "opening" || step === "extension")) return "too_long";
  if (end.status === "failed" && (end.error === "model_gone" || end.error === "context_too_small")) return "model";
  if (end.status === "cancelled" && end.error === "agent_paused") return "paused";
  if (end.status === "cancelled" && end.error === "agent_deleted") return "deleted";
  return null;
}

/** The marker that owes run `run` again: its own step (an opening's by the errand's attempt; a report's by its kind). */
export function owedOf(run: Pick<RunErrand, "step" | "report">, e: Pick<ErrandRow, "openingAttempt">): Owed {
  switch (run.step) {
    case "opening":
      return e.openingAttempt === 2 ? "rewrite" : "opening";
    case "report":
      return run.report ?? "final";
    default:
      return run.step;
  }
}

/** What a turn's post did to its errand (`postTurn`), for after commit: the turn's number, whether the thread settled, the run it queued. */
export interface TurnPosted {
  errandId: string;
  /** The turn's number on its side (its claim's `turn`): the counter's bucket (`errand_turns {n}`). */
  n: number;
  settled: boolean;
  queued: QueuedTurn | null;
}

/**
 * A turn's post (plan B7a; v2 §3.3), in the post's transaction, right after its message was stored under its claim (`claimTurn`, which
 * found its row): the caller holds S's row, both Agents' rows (`lockAgentsOf`) and the errand's. When both sides have reached
 * `turnsPerSide` the thread settles (`settleErrand`: `done`, listening until `lifetimeHours` after it opened) and X's final report is owed
 * and taken at once (`queueTurn(initiator, 'final')`: queued in this transaction when X has no run in S, else left as the marker for that
 * run's end). No routing check is ever asked at the cap. Under the cap nothing is queued here: what follows a turn under the cap is
 * routing (B7b, M2) — at M1 `turnsPerSide` is 1 and both sides are at their cap after Y's answer. Y's own report (B9y, M2) is not owed.
 */
export async function postTurn(t: Tx, claim: { errandId: string; turn: number }, config: { errands: { turnsPerSide: number; lifetimeHours: number } }): Promise<TurnPosted> {
  const e = await lockErrand(t, claim.errandId);
  const posted: TurnPosted = { errandId: claim.errandId, n: claim.turn, settled: false, queued: null };
  if (!e || e.state !== "open") return posted;
  const cap = config.errands.turnsPerSide;
  if (e.initiatorTurns < cap || e.targetTurns < cap) return posted;
  posted.settled = await settleErrand(t, e.id, config.errands.lifetimeHours);
  if (!posted.settled) return posted;
  const queued = await queueTurn(t, e.id, "initiator", "final");
  posted.queued = queued === "deferred" ? null : queued;
  return posted;
}

/**
 * A message written in S while a `done` errand there listens (plan B8a; v2 §3.5), in the message's own transaction, under S's row: null
 * when S holds no such errand (`listening_until` ahead) — the caller goes on as before (the owner's interjection). Otherwise both Agents'
 * rows are locked (`lockAgentsOf`), then the listening errand's (the newest, should there be more), and the message is a late one: its
 * writer's side is the side whose owner wrote it (an owner of both sides — the same owner's errand — is no one's other side: nothing),
 * and the OTHER side is owed a `late` report (`queueTurn`: queued at once when that Agent has no run in S, else the marker for its run's
 * end) only while that side's late reports — written (`<side>_late`), queued or running, and the marker if it is `late` — are under
 * `lateReports`. At M1 only X reports: a message of A's side owes nothing (Y's reports are B9y, M2). It queues no turn, stops nothing
 * and is counted nowhere. `{ queued }`: the run it queued (null when owed, capped, or nothing).
 */
export async function lateMessage(
  t: Tx,
  conversationId: string,
  senderId: string,
  config: { errands: { lateReports: number } },
): Promise<{ queued: QueuedTurn | null } | null> {
  const listening = await t.query<{ id: string }>(
    "select id from errands where conversation_id = $1 and state = 'done' and listening_until > now() order by created_at desc, id desc limit 1",
    [conversationId],
  );
  const found = listening.rows[0];
  if (found === undefined) return null;
  const id = found.id;
  await lockAgentsOf(t, conversationId);
  const e = await lockErrand(t, id);
  // Still listening, compared in PostgreSQL at full precision (fix round 2, ruling 4: never through a millisecond `Date`).
  const still = e ? (await t.query<{ on: boolean }>("select coalesce(listening_until > now(), false) as on from errands where id = $1", [id])).rows[0]?.on === true : false;
  if (!e || e.state !== "done" || e.conversationId !== conversationId || !still) return { queued: null };
  const writer: Side | null = e.ownerId === e.targetOwnerId ? null : senderId === e.ownerId ? "initiator" : senderId === e.targetOwnerId ? "target" : null;
  // At M1 only the initiator writes reports: only a message of the target's side owes one.
  if (writer !== "target") return { queued: null };
  // Fix round 3, ruling 2: the count and the marker in ONE statement, each late report counted once. Written (`initiator_late`, raised with
  // the report's row) + X's late runs queued or running that have NOT written their row yet (a row of this errand's late kind made since
  // the run began — the store's `reportWritten` rule: a run whose row stands is no longer counted beside it) + the marker when it already
  // owes a late one (which then covers this message too: its run reads S as it is when queued). Under the cap the marker is set (kept when
  // it owes more: a final, queued after this message, reads it). The report run's post takes this errand's row before its row is written,
  // as this transaction holds it: the two never see each other half done.
  if (!(await oweLate(t, e.id, config))) return { queued: null };
  // Queued at once when X has no run in S, else left for that run's end.
  return { queued: await takeOwed(t, { agentId: e.initiatorId, conversationId }) };
}

/** Fix round 3, ruling 2 (`lateMessage`'s statement): X's late report owed under the cap, each late report counted once. Whether it is. */
async function oweLate(t: Tx, errandId: string, config: { errands: { lateReports: number } }): Promise<boolean> {
  const owed = await t.query(
    // (`late` ranks below every other obligation in the store's `owe`: one owed there stays, and no `late` is added beside it. 082: the
    // obligation is an `errand_owed` row; the errand's row is taken as the marker's `update` took it.)
    `with e as (
       select e.id, e.revision from errands e
        where e.id = $1 and e.state in ('open', 'done')
          and e.initiator_late
              + (select count(*) from agent_runs r
                  where r.errand_id = e.id and r.agent_id = e.initiator_id and r.errand_step = 'report' and r.errand_report = 'late'
                    and r.status in ('queued', 'running')
                    and not exists (select 1 from errand_reports p
                                     where p.errand_id = e.id and p.side = 'initiator' and p.kind = 'late' and p.created_at >= r.started_at))
              + (case when exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'late') then 1 else 0 end) < $2
        for update),
     owed as (insert into errand_owed (errand_id, side, kind, revision)
              select e.id, 'initiator', 'late', e.revision from e
               where not exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator')
              on conflict do nothing)
     select 1 from e`,
    [errandId, config.errands.lateReports],
  );
  return (owed.rowCount ?? 0) > 0;
}

/**
 * Fix round 4, items 4 and 5: at the end of X's `final` or `late` report run that did all it was for (its row written, or nothing new to
 * read), in that end's transaction, under the errand's row: what of the `done` thread is still unread past the latest report's endpoint
 * (loaders.ts `unreadInThread`: a part of its range the bounded transcript could not give it, or — while the thread listens — a message
 * that came while it was queued or running and was not owed then, because this run was counted against the cap) is owed as a late
 * report, under the cap (`oweLate`), and queued when X has no run in S. With the cap spent nothing more is written: the plan has no
 * third late report and no line for one (B8a: "the third → none"). The run of `runId` is no longer active, so it is not counted.
 */
export async function oweUnread(t: Tx, errandId: string, runId: string, config: { errands: { lateReports: number } }): Promise<QueuedTurn | null> {
  const e = await lockErrand(t, errandId);
  if (!e || e.state !== "done" || e.conversationId === null) return null;
  // A report already owed (the marker) or queued or running (it reads S up to its own `covers_seq`, taken as it was queued, and a message
  // after that is `lateMessage`'s, counted against it) reads what is unread now: nothing more to owe.
  if (e.initiatorOwed === "late" || e.initiatorOwed === "final") return null;
  const busy = await t.query(
    "select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'report' and status in ('queued', 'running') limit 1",
    [errandId, e.initiatorId],
  );
  if ((busy.rowCount ?? 0) > 0) return null;
  const run = await t.query<{ covers: string | null }>("select covers_seq::text as covers from agent_runs where id = $1", [runId]);
  if (!(await unreadInThread(t, { errandId, upTo: Number(run.rows[0]?.covers ?? 0) }))) return null;
  if (!(await oweLate(t, errandId, config))) return null;
  return takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId });
}

/** A queued run a bulk path cancelled, as its cancelling statement returned it (`returning r.agent_id, r.errand_id, …`). */
export interface CancelledRun {
  agent_id: string;
  errand_id: string | null;
  errand_step: ErrandStep | null;
  errand_report: ReportKind | null;
}

/**
 * Fix round 2, ruling 5: the errands of queued runs that a bulk path cancelled in this transaction WITHOUT having read the errands first
 * (errands off: a pause's `interruptRuns`, an owner's interjection; fix round 1 ruling a — an ordinary pause or interjection reads no
 * errand) — each gets its one outcome here: a live one (`drafting`, `holding`, `open`) ends `unavailable` with `cause` (and, for a
 * pause's, the cancelled run's side); a `done` one whose initiator's `final` report was cancelled gets the `done` line (the engine's rule
 * for a report that will not be written), its marker cleared. A run whose Agent is no party to the errand it names changes nothing.
 * Nothing is read when no cancelled run names an errand, so an ordinary pause or interjection makes no statement more.
 *
 * The caller holds the run rows already (taken before any errand: it did not know of one). The errands are taken `for update skip
 * locked`, in id order, so this never waits on a transaction that holds an errand and waits for one of those runs (every path that
 * takes an errand and then runs of an Agent takes that Agent's row, or the conversation's, first — rows the caller holds — but a path
 * that does not, a sweep, is never waited on): an errand held elsewhere is that holder's to end, or the sweep's.
 */
export async function endCancelled(t: Tx, runs: readonly CancelledRun[], cause: EndCause, o: { withSide: boolean }): Promise<Array<{ errandId: string; ended: EndedRuns | null }>> {
  const named = runs.filter((r): r is CancelledRun & { errand_id: string } => r.errand_id !== null);
  if (named.length === 0) return [];
  const { rows } = await t.query<{ id: string }>("select id from errands where id = any($1::uuid[]) order by id for update skip locked", [[...new Set(named.map((r) => r.errand_id))]]);
  const out: Array<{ errandId: string; ended: EndedRuns | null }> = [];
  for (const { id } of rows) {
    const e = await lockErrand(t, id);
    if (!e) continue;
    const mine = named.filter((r) => r.errand_id === id && (r.agent_id === e.initiatorId || r.agent_id === e.targetId));
    if (mine.length === 0) continue;
    if (e.state === "done") {
      if (mine.some((r) => r.agent_id === e.initiatorId && r.errand_step === "report" && r.errand_report === "final")) {
        await t.query("delete from errand_owed where errand_id = $1 and side = 'initiator' and kind in ('final', 'late')", [id]);
        await addDelivery(t, { errandId: id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "done" });
      }
      continue;
    }
    const side: Side = mine[0]!.agent_id === e.initiatorId ? "initiator" : "target";
    const ended = await endErrand(t, id, "unavailable", o.withSide ? { cause, side } : { cause });
    if (ended !== null) out.push({ errandId: id, ended });
  }
  return out;
}

/**
 * The `RunEnded` seam (plan B2b; PA2-N3, N4; `ErrandsDeps.runEnded`, the port's own way to it too): every errand run that ended, in the transaction that
 * recorded its end (its row no longer active), after its row's end was written. A run that ended having written what it was for
 * (`done`; a report run whose report's row stands is handed in as `done` by its caller) changes nothing here. Otherwise:
 * - any kind ended for its owner's money, its Agent paused or deleted, or its model gone → the errand ends `unavailable` with that
 *   cause and the run's side, at once (an initiator's final report also delivers the `done` line, so the thread closes on A's screen);
 * - a `step` / `answer` whose turn is still due (`open`, `next_side` its side): stopped by its owner's message (`owner_spoke`) → owed
 *   again, free (an owner's words never cost the thread its one second try); otherwise (lost, another interruption, a refused claim or
 *   guard) → `requeueOnce`, and `"spent"` → `unavailable` (`lost`, its side);
 * - an `opening` of a `drafting` errand with no opening yet → `requeueOnce` (`opening`, or `rewrite` on the second attempt), and
 *   `"spent"` → `unavailable` (`lost`);
 * - a `report` its state still admits → `requeueOnce` of its kind; `"spent"` → nothing more is tried, and for the initiator's `final`
 *   the `done` line is delivered;
 * - an `extension` (M2, B10) → nothing here.
 * Then what is owed of that Agent in that conversation (`takeOwed`), when nothing was queued above.
 *
 * `clamp` (milestone 2, S0b fix round 2, item C): what every queue here is held to — the caller's override (basis.ts `queueClamp`: the
 * port's `built` and `ERRANDS.turnsPerSide`), as the direct queue is. Left out (the seam's three arguments) it is the constants with a
 * cap of 1. It is an extra, optional argument: the frozen `RunEnded` seam is unchanged (`satisfies`).
 */
export const runEnded = (async (t: Tx, run: RunErrand, end: RunEnd, clamp: QueueClamp = {}): Promise<RunEndedResult> => {
  const e = await lockErrand(t, run.errandId);
  if (!e) return { queued: null, ended: null };
  let queued: QueuedTurn | null = null;
  let ended: EndedRuns | null = null;
  // Only a run recorded `done` wrote what it was for (its post, or — the caller's durable evidence — its report's row: port-impl.ts
  // `errandAfterEnd`). A `stopped` one may have stopped before any output (fix round 1, ruling f): it goes by the rules below, whose
  // checks of the errand (a turn still due, an opening not yet stored) leave alone whatever a stopped run did write.
  const wrote = end.status === "done";
  const cause = wrote ? null : causeOf(end, run.step);
  const finalOfInitiator = run.step === "report" && run.report === "final" && run.side === "initiator";
  const doneLine = () => addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "done" });
  const lost = async () => {
    ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side: run.side });
  };
  const again = (o: { free?: boolean } = {}) => requeueOnce(t, e.id, run.side, owedOf(run, e), { ...clamp, ...o });
  if (cause !== null) {
    if (finalOfInitiator) await doneLine();
    ended = await endErrand(t, e.id, "unavailable", { cause, side: run.side });
  } else if (!wrote) {
    switch (run.step) {
      case "step":
      case "answer": {
        if (e.state !== "open" || e.nextSide !== run.side) break;
        const ownerSpoke = end.status === "cancelled" && end.error === "owner_spoke";
        const r = await again(ownerSpoke ? { free: true } : {});
        if (r === "spent") await lost();
        else if (r !== "deferred") queued = r;
        break;
      }
      case "opening": {
        if (e.state !== "drafting" || e.openingText !== null) break;
        // The rewrite owed (`acceptOpening`'s first hit, plan A7a, committed in its own transaction): this run did what it was for, though
        // it never reached its end (a restart) — the rewrite is taken from the marker below, its own one second try untouched (fix round 2,
        // review finding 5). No run can be lost while a `rewrite` marker it did not cause is set: a requeued rewrite leaves its marker only
        // when no run of X's is queued for it (`requeueOnce` deferred), and the marker is cleared as that run is queued.
        if (e.initiatorOwed === "rewrite") break;
        const r = await again();
        if (r === "spent") await lost();
        else if (r !== "deferred") queued = r;
        break;
      }
      case "report": {
        // Fix round 4, item 2: at M1 a report of the target's side is never admitted (Y's end report is B9y, M2): its end changes nothing of
        // the errand — not X's markers, not the listening.
        if (run.side !== "initiator") break;
        // Fix round 3, ruling 1: a report whose access ended (refused at its begin or at its post: a switch off, `reach` refused; or marked so
        // by an ending elsewhere) is not tried again. A live errand was ended where that was found; a `done` one gets its one outcome here:
        // it stops listening (no later message owes a report), no report of it stays owed, and X's final closes on A's screen (`done` line).
        if (end.status === "cancelled" && end.error === "access_ended") {
          if (e.state === "done") {
            await t.query(
              `with owed as (delete from errand_owed where errand_id = $1 and kind in ('final', 'late'))
               update errands set listening_until = null where id = $1`,
              [e.id],
            );
            if (finalOfInitiator) await doneLine();
          }
          break;
        }
        const admits = run.report === "interim" ? e.state === "open" : e.state === "open" || e.state === "done";
        if (!admits) break;
        // A late report owed behind this final (B's message while it ran: `lateMessage`). One marker a side, and the final outranks the
        // late (Step 0's `owe`): queuing the final again would drop it. Both are owed — the final is outside the report cap, B's message is
        // reported (fix round 2, ruling 9a) — so once the final is queued again (its marker cleared as its run is queued), the late is
        // owed again behind it, taken at its end. Should the final stay owed instead (`deferred`: no run could be queued), its marker
        // holds it alone: that final, queued after B's message, reads B's words, so nothing of them is lost; the late report itself then
        // needs a second marker (a need for the frozen store, fix round 2 report).
        const lateBehind = finalOfInitiator && e.initiatorOwed === "late";
        const r = await again();
        if (r === "spent") {
          if (finalOfInitiator) await doneLine();
        } else if (r !== "deferred") {
          queued = r;
          if (lateBehind) await queueTurn(t, e.id, "initiator", "late", clamp);
        }
        break;
      }
      default:
        break;
    }
  }
  const conversationId = run.step === "opening" ? e.ownConversationId : e.conversationId;
  if (conversationId !== null) queued ??= await takeOwed(t, { agentId: run.side === "initiator" ? e.initiatorId : e.targetId, conversationId }, clamp);
  return { queued, ended };
}) satisfies RunEnded;
