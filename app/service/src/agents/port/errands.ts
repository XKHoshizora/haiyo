// Errand access, lock order and the work a run’s admission or ending owes the thread.
import type { Config } from "../../config.ts";
import type { Tx } from "../../db.ts";
import type { Place } from "../../social/place.ts";
import { endWayClosed, errandReach } from "../../errands/ground.ts";
import { asksOf, leaveAsks } from "../external/authority.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import { originOnly } from "../origin.ts";
import type { AgentRow } from "../store.ts";
import { queueClamp } from "../../errands/basis.ts";
import { addAsksYou } from "../../errands/deliver.ts";
import { recoverExtension } from "../../errands/extension.ts";
import { fuseMet, settleAtPost, oweUnread, reportEnded, runEnded } from "../../errands/engine.ts";
import { crossSwitchOff } from "../../errands/limits.ts";
import { closePerson, personOpen } from "../../errands/person-close.ts";
import { endErrand, isPerson, lockErrand, owe, owedSql, personSql, reportWritten, requeueOnce, takeOwed } from "../../errands/store.ts";
import { ownerMayErrand } from "../../errands/owners.ts";
import type { ErrandRow, ErrandStep, ReportKind, RunErrand } from "../../errands/types.ts";
import type { ErrandNext } from "./types.ts";
import { ACCESS_ENDED, type RunState } from "./state.ts";
import type { PortContext } from "./methods.ts";

/** Whether `err` is a seam's "not built" (seams.ts `errandsNotBuilt`). */
export const isNotBuilt = (err: unknown): boolean => err instanceof Error && err.message === "errands: not built";

/**
 * Milestone 2 (R4, carried K1; D4): B's `asks_you` line for Y's post that consults B, in the post's transaction — linked to that message's
 * S seq (`n`). The store checks the run that wrote it (another errand can share S) and raises B's card in the same transaction.
 */
export async function asksYouLine(t: Tx, errandId: string, seq: number): Promise<void> {
  await addAsksYou(t, errandId, seq);
}

/**
 * Errands (plan B2b), in the transaction that wrote run `run`'s end (its row no longer active; `recordIn`, `recoverRun`), under its
 * conversation's row, its Agent's and its errand's: a run that serves an errand goes to the engine (`runEnded`: requeued once, the
 * errand ended at once for money, a pause, a delete or a missing model, then what is owed); any other run, while errands are on, gives
 * way to what an errand owes of its Agent there (`takeOwed`) — BEFORE what waited behind it (`takeDeferred`, T32): the owner asked for
 * it — but only when its caller found something owed there (`owes`: the asking reply, `lockOwedHere`; recovery; any other reply whose
 * end's own statement said an opening is owed here, `OWED_HERE`, fix round 2 ruling 5 — `takeOwed` takes it `skip locked`, never
 * waiting): no other ordinary run's end makes a statement for errands (fix round 1, ruling a). A run whose row names an errand it is no party to (neither
 * its initiator nor its target) is no errand's run here: it can change no errand (ruling e). Null when nothing was done.
 */
export async function errandAfterEnd(
  t: Tx,
  config: Pick<Config, "errands" | "social">,
  run: Pick<RunTicket, "id" | "agentId" | "conversationId">,
  state: Pick<RunState, "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision" | "errand_thread_seq">,
  errand: ErrandRow | null,
  end: RunEnd,
  owes: boolean,
): Promise<ErrandNext | null> {
  const side = errand === null ? null : run.agentId === errand.initiatorId ? "initiator" : run.agentId === errand.targetId ? "target" : null;
  // The clamp every queue below is held to (S0b fix round 2, item C): this port's `built` and `ERRANDS.turnsPerSide` (basis.ts
  // `queueClamp`) — the engine's requeue and owed run as the direct queue.
  const clamp = queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours);
  if (state.errand_id !== null && errand !== null && state.errand_step !== null && side !== null) {
    // A report run is recognised by what it durably wrote (fix round 1, ruling f; the store's `reportWritten`, Step 0 fix round 3): its
    // report's row stands — a restart between that row's commit and the run's end (no message is a report's post) leaves it `done` to the
    // engine, never run or numbered twice.
    const wrote = end.status !== "done" && state.errand_step === "report" && state.errand_report !== null && (await reportWritten(t, run.id));
    const ran: RunErrand = {
      errandId: errand.id,
      step: state.errand_step,
      report: state.errand_report,
      side,
      turn: state.errand_turn,
      revision: state.errand_revision,
      threadSeq: state.errand_thread_seq === null ? null : Number(state.errand_thread_seq),
    };
    // A moved basis allows one immediate regeneration per attempt without spending the lost-turn retry.
    // This decides when X tries again. A new reply from P already counted at the insertion of its step.
    // Fix round 1, finding 7: counted PER ATTEMPT (§5: a lost step retried "with its regeneration") — the turn's step runs in order, the
    // unbroken run of `notes_changed` ends that closes with this one: odd starts an attempt, even ends its regeneration.
    if (
      state.errand_step === "step" &&
      side === "initiator" &&
      end.status === "cancelled" &&
      end.error === "notes_changed" &&
      errand.state === "open" &&
      errand.nextSide === "initiator"
    ) {
      const ends = await t.query<{ error: string | null }>(
        "select error from agent_runs where errand_id = $1 and errand_step = 'step' and errand_turn = $2 and status not in ('queued', 'running') order by created_at desc, id desc",
        [errand.id, state.errand_turn],
      );
      const chain = ends.rows.findIndex((r) => r.error !== "notes_changed");
      const moved = chain === -1 ? ends.rows.length : chain;
      if (moved % 2 === 1) {
        const again = await requeueOnce(t, errand.id, "initiator", "step", { ...clamp, free: true });
        return again === "deferred" || again === "spent" ? null : { errandId: errand.id, queued: again };
      }
      // A second stale draft waits for the next sweep or send. A newer reply already counted its step when
      // it was first owed. A change to the owner's notes alone must leave the step owed too.
      if (isPerson(errand)) {
        await owe(t, errand.id, "initiator", "step", { keep: true, ...clamp });
        return null;
      }
    }
    // R7x, finding 2 (D6): X's extension whose post found its basis moved (errands/extension.ts `acceptExtension`: the record of the snapshot
    // its input was read in is not revision R's state under the post's locks) — regenerated EXACTLY as a step's above: counted per attempt
    // over the extension's runs at its revision, odd → owed again free (`recoverExtension` free: its one retry untouched) and queued; even →
    // the engine's rules (`runEnded`: the one retry, then lost).
    if (
      state.errand_step === "extension" &&
      side === "initiator" &&
      end.status === "cancelled" &&
      end.error === "notes_changed" &&
      errand.state === "open" &&
      errand.conversationId !== null
    ) {
      const ends = await t.query<{ error: string | null }>(
        "select error from agent_runs where errand_id = $1 and errand_step = 'extension' and errand_revision = $2 and status not in ('queued', 'running') order by created_at desc, id desc",
        [errand.id, state.errand_revision],
      );
      const chain = ends.rows.findIndex((r) => r.error !== "notes_changed");
      const moved = chain === -1 ? ends.rows.length : chain;
      if (moved % 2 === 1) {
        if ((await recoverExtension(t, errand, { free: true })) !== "restored") return null;
        const again = await takeOwed(t, { agentId: errand.initiatorId, conversationId: errand.conversationId }, clamp);
        return again === null ? null : { errandId: errand.id, queued: again };
      }
      // The integrated fix round, D: on a PERSON thread the second miss leaves the supplement OWED (free: its retry untouched) and queues
      // nothing — as a person step's (above): P's next reply or the sweep takes it; never the engine's lost ending for a thread P moves.
      if (isPerson(errand)) {
        await recoverExtension(t, errand, { free: true });
        return null;
      }
    }
    // A final or late report for a distinct owner retries by obligation. Interim reports follow the turn.
    const byObligation =
      state.errand_step === "report" &&
      (state.errand_report === "final" || state.errand_report === "late") &&
      (side === "initiator" || (side === "target" && errand.ownerId !== errand.targetOwnerId));
    const r = byObligation
      ? await reportEnded(t, { ...ran, id: run.id, report: state.errand_report as "final" | "late", side }, wrote ? { status: "done" } : end, clamp, config)
      : await runEnded(t, { ...ran, id: run.id }, wrote ? { status: "done" } : end, clamp, config);
    // Fix round 4, items 4 and 5; R5 (D12): X's (or lifted cross-owner Y's) final or late report that did all it was for (its row, or
    // nothing new) — what of the thread it left unread is owed as a late report, under the cap (`oweUnread`).
    if ((wrote || end.status === "done") && state.errand_step === "report" && state.errand_report !== "interim" && (side === "initiator" || byObligation)) {
      const more = await oweUnread(t, errand.id, run.id, config, clamp, side);
      if (r.queued === null && more !== null) r.queued = more;
    }
    return r.queued === null && r.ended === null && !(byObligation && !wrote && end.status !== "done") ? null : { errandId: errand.id, ...r };
  }
  if (!owes || !config.errands.enabled) return null;
  const owed = await takeOwed(t, { agentId: run.agentId, conversationId: run.conversationId }, clamp);
  return owed === null ? null : { errandId: null, queued: owed };
}

/**
 * The errand `errandId` names (a run's `errand_id`), its row locked (`lockErrand`); null for none. A caller that does not know it
 * (`undefined`) reads it from run `runId`'s row first, unlocked: it is written once, as the run's row is made, and never changes.
 */
export async function lockErrandOf(t: Tx, runId: string, errandId?: string | null): Promise<ErrandRow | null> {
  const id = errandId !== undefined ? errandId : ((await t.query<{ errand_id: string | null }>("select errand_id from agent_runs where id = $1", [runId])).rows[0]?.errand_id ?? null);
  return id === null ? null : lockErrand(t, id);
}

/**
 * Errands (B2b, fix round 1 ruling g): the errands that owe Agent `agentId` a run in conversation `conversationId` — its opening (or its
 * rewrite) in its owner's own conversation, or anything owed in a thread there — locked in id order BEFORE the run's row (the lock order:
 * the errand before the run, L2, and before the account settlement takes), so that `takeOwed` at the end finds them held by this
 * transaction, never skipped as locked by another nor taken after the account. Whether there is any.
 */
/**
 * Errands (fix round 2, ruling 5): a column of the end's own `update agent_runs as r … returning` — whether an opening (or its rewrite) is
 * owed of the run's Agent in the run's conversation, A's own (084: an `errand_owed` row; at milestone 1 an initiator owes one thing at a
 * time, so it is what it owes). Read only while errands are on.
 */
const OWED_HERE =
  "exists (select 1 from errands e join errand_owed o on o.errand_id = e.id and o.side = 'initiator' and o.kind in ('opening', 'rewrite') where e.own_conversation_id = r.conversation_id and e.initiator_id = r.agent_id) as owes_here";
/**
 * The integrated fix round, E (review 13 = P3's finding 9): the queue also learns whether an errand
 * to a PERSON owes its Agent's step in THIS conversation (S: P's tagged reply came while the Agent was busy there) — so the end of ANY run
 * of the Agent in S, an ordinary visitor reply too, takes that step next (`errandAfterEnd` → `takeOwed`), before the calls waiting behind
 * it (`takeDeferred`), as an owed opening is taken in A's own conversation.
 */
export const owedHereSql = OWED_HERE.replace(
        " as owes_here",
        ` or exists (select 1 from errands e join errand_owed o on o.errand_id = e.id and o.side = 'initiator' and o.kind = 'step'
                      where e.conversation_id = r.conversation_id and e.initiator_id = r.agent_id and e.state = 'open' and ${personSql("e")}) as owes_here`,
  );

export async function lockOwedHere(t: Tx, agentId: string, conversationId: string): Promise<boolean> {
  const { rowCount } = await t.query(
    `select e.id from errands e
      where (e.initiator_id = $1 and ${owedSql("initiator")} is not null and (e.own_conversation_id = $2 or e.conversation_id = $2))
         or (e.target_id = $1 and ${owedSql("target")} is not null and e.conversation_id = $2)
      order by e.id for no key update`,
    [agentId, conversationId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Milestone 2 (R1, D12; fix round 2, finding 10): once reports go by obligation, a run of errand `errandId` in conversation `conversationId`
 * may — at its admission (an answer refused for its asker's or its owner's number, a final refused for its owner's points), at its end or at
 * its recovery — end its errand or record a refusal, and then owe X's final and take what X owes there (engine.ts `oweFinals`,
 * `reportEnded` → `takeOwed`), whose candidates are any errand of S that owes either Agent anything, X's as initiator AND as target (S is
 * the pair's one conversation: every errand there is between these two Agents). So every errand lock that needs is taken HERE, in ONE
 * statement in id order — the run's own errand and every errand of S that owes something — after the conversation's and the Agent's rows
 * and BEFORE the run's row and the account (basis.ts's order: … → the errand → runs → accounts); `takeOwed` then finds them held, never
 * one taken after the account. A run outside its errand's S (an opening, in A's own conversation) locks its errand alone here.
 */
export async function lockThreadOf(t: Tx, conversationId: string, errandId: string | null | undefined): Promise<void> {
  if (errandId === null || errandId === undefined) return;
  // (R1S S5: and, for a run in its owner's own conversation — an opening, whose end and recovery take what X owes THERE: another errand's
  // opening or rewrite — every errand owing X something there, `own_conversation_id`. Without it, recovery took that errand's row after the
  // account.)
  await t.query(
    `select e.id from errands e
      where e.id = $2 or (e.conversation_id = $1 and (${owedSql("initiator")} is not null or ${owedSql("target")} is not null))
         or (e.own_conversation_id = $1 and ${owedSql("initiator")} is not null)
      order by e.id for no key update`,
    [conversationId, errandId],
  );
}

/**
 * Errands (fix round 1, ruling d): the claim at begin as one statement on run `$1`'s row and errand `$2`'s (both locked by the caller):
 * the run's own tuple against the errand as it is — an `opening` in the errand's own conversation of a `drafting` errand, of the errand's
 * revision, its notes pass done for it; a `step` / `answer` in S of an `open` errand whose `next_side` is the run's, its turn that side's
 * count + 1, its revision the errand's; an `extension` in S of an `open` errand, its revision the errand's + 1; a `report` in S, the
 * errand in a state its kind runs in (`interim`: open; `final`, `late`: open or done). At begin's first step (`$3` true) it records the
 * thread position it read; afterwards (`$3` false) a turn must still be at that position. One row: admitted.
 * A step or answer must fit the turn cap ($4). An ended errand admits a final at its frozen endpoint.
 */
const admittedSql = (report: string): string => `
  update agent_runs r set errand_thread_seq = case when $3::boolean and r.errand_step <> 'report' then e.thread_seq else r.errand_thread_seq end
    from errands e
   where r.id = $1 and e.id = $2 and r.errand_id = e.id
     and case r.errand_step
           when 'opening' then e.state = 'drafting' and r.conversation_id = e.own_conversation_id
                               and r.errand_revision = e.revision and e.notes_revision >= r.errand_revision
           when 'step' then e.state = 'open' and r.conversation_id = e.conversation_id and e.next_side = 'initiator'
                            and r.errand_turn = e.initiator_turns + 1 and r.errand_turn <= $4::int and r.errand_revision = e.revision
           when 'answer' then e.state = 'open' and r.conversation_id = e.conversation_id and e.next_side = 'target'
                              and r.errand_turn = e.target_turns + 1 and r.errand_turn <= $4::int and r.errand_revision = e.revision
           when 'extension' then e.state = 'open' and r.conversation_id = e.conversation_id and r.errand_revision = e.revision + 1
           when 'report' then r.conversation_id = e.conversation_id and ${report}
           else false
         end
     and ($3::boolean or r.errand_step not in ('step', 'answer') or r.errand_thread_seq = e.thread_seq)`;
// (Fix round 2, finding 2; R5, D12: X's final on `done`/`ended` at `end_seq` and X's interim/late; across owners, Y's final on `done`/`ended`
// at `end_seq` and Y's late on `done` only — never on `open`, never late on `ended`, never on a same-owner thread.)
const ADMITTED_BY_OBLIGATION = admittedSql(`((r.agent_id = e.initiator_id
                              and (e.state = 'open'
                                   or (e.state = 'done' and (r.errand_report = 'late' or (r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                                   or (e.state = 'ended' and r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                             or (r.agent_id = e.target_id and e.state = 'open' and e.target_consults > 0 and r.errand_report = 'interim')
                             or (r.agent_id = e.target_id and e.owner_id <> e.target_owner_id
                              and ((e.state = 'done' and (r.errand_report = 'late' or (r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                                   or (e.state = 'ended' and r.errand_report = 'final' and r.covers_seq = e.end_seq))))`);

/**
 * Errands (plan B2a; the claim at begin, T14): whether a run that serves an errand (`errand_id`) may begin — exactly the turn its
 * errand (`e`, locked) is at, and nothing else:
 * - `opening`: in the errand's own conversation, the errand `drafting`, the Agent its initiator, its notes pass done for the run's
 *   revision (`notes_revision ≥ errand_revision`);
 * - `step` (the initiator's) / `answer` (the target's): `open`, in S, the run's side the errand's `next_side`, its turn that side's
 *   count + 1;
 * - `extension`: `open`, in S, its initiator, its revision the errand's + 1;
 * - `report`: in S, X's report or, across owners, Y's final on `done`/`ended` and late on `done` too.
 * - always: its caller the errand's owner, its lane the one the errand gives (`own`; `others` for the target's side across owners) — except
 *   B's press of 「让 {Y} 总结一下」 (R5, D12: target `final` across owners, caller B, lane `own`).
 * The run's own tuple is never changed to fit: a run keeps the revision it was queued for (`takeOwed`), and what the errand must be for
 * it is ONE statement on the two locked rows (`admittedSql`, fix round 1 ruling d), which at begin's first step (`read`) also records the
 * thread position it read, and at its admission (`read` false) holds a turn to that position too.
 * "no_access" for any of that; then "switch" when either switch is off (`ERRANDS.enabled`, `SOCIAL.enabled`) — or `ERRANDS.crossOwner`
 * for a cross-owner errand's run other than X's own reports (`crossSwitchOff`) —, and, once S exists,
 * "reach" when `reach(initiator, target, 'social')` is not `ok`. "ok" otherwise.
 */
export async function errandAccess(
  t: Tx,
  config: Pick<Config, "errands" | "social">,
  run: RunTicket,
  state: Pick<RunState, "caller_id" | "lane" | "errand_step" | "errand_report">,
  e: ErrandRow | null,
  read: boolean,
): Promise<"ok" | "no_access" | "switch" | "reach"> {
  if (e === null) return "no_access";
  const side = run.agentId === e.initiatorId ? "initiator" : run.agentId === e.targetId ? "target" : null;
  const step = state.errand_step;
  // Milestone 2 (R5, D12): B's press of 「让 {Y} 总结一下」 runs Y's final as B's own run (lane `own`, caller B), across owners only.
  const targetPress =
    side === "target" &&
    step === "report" &&
    state.errand_report === "final" &&
    e.targetOwnerId !== e.ownerId &&
    state.caller_id === e.targetOwnerId &&
    state.lane === "own";
  if (side === null || (!targetPress && state.caller_id !== e.ownerId)) return "no_access";
  if (!targetPress && state.lane !== (side === "target" && e.targetOwnerId !== e.ownerId ? "others" : "own")) return "no_access";
  // A target final or late report requires a distinct owner.
  const targetReport = side === "target" && step === "report" &&
    (state.errand_report === "interim" ? e.targetConsults > 0 : e.targetOwnerId !== e.ownerId);
  const sideOf: Readonly<Record<ErrandStep, "initiator" | "target" | null>> = { opening: "initiator", extension: "initiator", step: "initiator", answer: "target", report: "initiator" };
  if (step === null || !(step in sideOf) || (!targetReport && sideOf[step] !== null && sideOf[step] !== side)) return "no_access";
  const admitted = await t.query(ADMITTED_BY_OBLIGATION, [run.id, e.id, read, config.errands.turnsPerSide]);
  if ((admitted.rowCount ?? 0) === 0) return "no_access";
  if (!config.errands.enabled || !config.social.enabled || crossSwitchOff(config, e, side, step)) return "switch";
  // (F1 fix round 1, item 7: an answer errand's way, errands/ground.ts `errandReach`.)
  // (The integrated fix round, F: X's final of an errand to a PERSON goes to A alone — it needs no way to P, whatever `personReach` says now.)
  if (e.conversationId !== null && !personFinal(e, side, step, state.errand_report) && (await errandReach(t, e, config)) !== "ok") return "reach";
  return "ok";
}

/**
 * The sequences a plan effectively pins/answers (matching context.ts `callsSeen`: `origin_seq` for an origin-only run, `call_seqs` when
 * present, else `[covers_seq]` when `call_seqs` is null). Used by external admission (K2) so a null `call_seqs` still authorises its
 * `covers_seq` against runnable asks.
 */
export function effectivePlannedSeqs(state: Pick<RunState, "call_seqs" | "covers_seq" | "origin_seq">): string[] {
  if (originOnly(state)) return state.origin_seq !== null ? [state.origin_seq] : [];
  if (state.call_seqs !== null) return state.call_seqs;
  return state.covers_seq !== null ? [state.covers_seq] : [];
}

/**
 * (S2 fix round 1, K1) When `dropRefusedCalls` removes a blocked/refused caller's sequences from an external run's `call_seqs`, those
 * sequences leave `external_run_asks` (`leaveAsks`: never a 留言, never offered again, never restored). Only active ask rows are left.
 */
export async function leaveDroppedAsks(t: Tx, runId: string, before: readonly string[], kept: readonly string[] | null): Promise<void> {
  const keptSet = new Set((kept ?? []).map(String));
  const dropped = new Set(before.map(String).filter((s) => !keptSet.has(s)));
  if (dropped.size === 0) return;
  const active = (await asksOf(t, [runId])).get(runId) ?? [];
  const toLeave = active.filter((a) => dropped.has(String(a.seq))).map((a) => a.seq);
  if (toLeave.length > 0) await leaveAsks(t, runId, toLeave);
}

/**
 * The integrated fix round, F (review 15): X's (the initiator's) final report of an errand to a PERSON — written to A only, after a decline,
 * an expiry, an unreachable ending or a settling; nothing of it reaches P, so P's way (`personReach`) is not asked of it.
 */
export const personFinal = (e: ErrandRow, side: "initiator" | "target" | null, step: ErrandStep | null, report: ReportKind | null): boolean =>
  isPerson(e) && side === "initiator" && step === "report" && report === "final";

/**
 * Errands (plan B1): whether a run may be offered `ask_agent` — its Agent's own conversation, lane `own`, called by its owner's own
 * message (`triggered_by` `human`, at least one call: never a greeting, a reply nobody asked for or an origin run), serving no errand,
 * with both switches on (`ERRANDS.enabled`, `SOCIAL.enabled`) and `ERRANDS.onlyOwners` empty or listing its owner. Anything else is
 * offered exactly what it was before errands.
 */
export function mayAsk(
  config: Pick<Config, "errands" | "social">,
  agent: Pick<AgentRow, "ownerId">,
  place: Place,
  state: Pick<RunState, "lane" | "triggered_by" | "call_seqs" | "greets" | "confirms" | "errand_id">,
): boolean {
  if (!config.errands.enabled || !config.social.enabled) return false;
  if (!ownerMayErrand(config.errands.onlyOwners, agent.ownerId)) return false;
  return place === "own" && state.lane === "own" && state.triggered_by === "human" && (state.call_seqs?.length ?? 0) > 0 && !state.greets && !state.confirms && state.errand_id === null;
}

export const errandsMethods = {
  /**
   * Under `lockRun`, for a run that serves an errand: null when it may go on (`errandAccess` "ok"; at its begin's first step, `read`,
   * it records the thread position it read — never its revision, which stays the one it was queued for), else how it ends:
   * `access_ended`, nothing read or called. A switch found off ends the errand `unavailable` (`switch`), a `reach` refused ends it
   * `declined`, in this transaction (the run marked `access_ended` first, so that the ending's own mark does not replace it);
   * `ended`: what that ending did, for after commit (`afterErrand`).
   */
  async errandAdmits(t: Tx, run: RunTicket, state: RunState, errand: ErrandRow | null, read: boolean): Promise<{ end: RunEnd; ended: ErrandNext | null } | null> {
    // One life (§1): work on an OPEN person card in its S (a step, a supplement, an interim) is admitted only while R-open says so — a
    // halted card admits nothing; one due to close (its deadline, P's way, X's side, a switch) is closed here, under the run's locks (S,
    // X, the errand), through `closePerson`. (A final runs on a closed card: never asked.)
    if (errand !== null && isPerson(errand) && errand.state === "open" && errand.conversationId === run.conversationId) {
      // (Its deadline on the database's clock, as the queue's `fuseBlockedSql` and `fuseAtAdmission` below read it: `person_last_at` and
      // `opened_at` are written by it. Hardening, clocks.)
      const open = await personOpen(t, errand, await this.dbClock(t), this.deps);
      if (open !== "ok") {
        await t.query("update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = $1", [run.id]);
        const closed = "close" in open ? await closePerson(t, errand, open.close) : null;
        this.deps.log.info({ metric: "errand_access_ended", at: "begin", why: "closed" }, "errand run: refused at its begin; the person card is closed");
        return { end: { status: "cancelled", error: "errand_ended" }, ended: closed === null ? null : { errandId: errand.id, ended: closed.ended, queued: closed.queued } };
      }
    }
    const access = await errandAccess(t, this.deps.config, run, state, errand, read);
    if (access === "ok") return this.fuseAtAdmission(t, run, state, errand);
    if (access === "no_access" || errand === null) return { end: ACCESS_ENDED, ended: null };
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
    // (A refusal by `reach`: the side by whose setting closed the way, integration part 3 item 2, `endClosed`.)
    // (P4, N9: a person errand's way lost ends `unavailable (unreachable)` — `endWayClosed`; an Agent's as before.)
    const ended = access === "switch" ? await endErrand(t, errand.id, "unavailable", { cause: "switch" }) : await endWayClosed(t, errand);
    this.deps.log.info({ metric: "errand_access_ended", at: "begin", why: access }, "errand run: refused at its begin; the errand ended");
    return { end: ACCESS_ENDED, ended: { errandId: errand.id, ended } };
  },

  /**
   * The database's clock now (`clock_timestamp()`, milliseconds), read where it is called — after every lock its caller takes: what an
   * instant the database wrote (`opened_at`, `person_last_at`) is held against at a run's admission, as the queue holds it (hardening:
   * clocks; on Railway the app and Postgres are separate hosts).
   */
  async dbClock(t: Tx): Promise<number> {
    return (await t.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]!.at.getTime();
  },

  /**
   * Milestone 2 (R4, carried K4; R4 review 4; D3: "no turn is admitted, queued or posted" past the far fuse): under `lockRun`, any lifted
   * COUNTED work (`step`, `answer`, `extension`, or `interim` report — never `final` or `late`) its errand admitted, on a thread past 72
   * hours from `opened_at` (the database's clock, read here after every lock, as the queue reads it) or with either side's counted acts at `turnsPerSide`, starts no paid
   * work: the run is marked `errand_ended` and ends before any call, and the thread settles with that fuse (engine.ts `settleAtPost`: both
   * finals owed, X's queued when X has no run in S). An answer already admitted runs to its end.
   */
  async fuseAtAdmission(t: Tx, run: RunTicket, state: RunState, errand: ErrandRow | null): Promise<{ end: RunEnd; ended: ErrandNext | null } | null> {
    if (errand === null || errand.state !== "open") return null;
    const counted =
      state.errand_step === "step" ||
      state.errand_step === "answer" ||
      state.errand_step === "extension" ||
      (state.errand_step === "report" && state.errand_report === "interim");
    if (!counted) return null;
    const { config } = this.deps;
    // (The 72 hours on the DATABASE's clock, read here after every lock: `opened_at` is written by it, and the queue decides the same fuse
    // on it — errands/store.ts `fuseBlockedSql`, `clock_timestamp()` — so the two never disagree by the hosts' skew. Hardening, errm2 R4.)
    const fuse = fuseMet(errand, config.errands.turnsPerSide, config.errands.lifetimeHours, await this.dbClock(t));
    if (fuse === null) return null;
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = $1", [run.id]);
    const settled = await settleAtPost(t, errand, fuse, config, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
    this.deps.log.info({ metric: "errand_fuse_admission", fuse }, "errand run: refused at its admission; the thread met its far fuse");
    return { end: { status: "cancelled", error: "errand_ended" }, ended: { errandId: errand.id, queued: settled?.queued ?? null, ...(settled ? { thread: settled.thread } : {}) } };
  },

  /**
   * After a transaction that did something of errands committed (a run's end, `errandAfterEnd`; a refusal at begin or at post that
   * ended its errand): what an ending ended is treated exactly as what any other ending ended (group-leave.ts `announceEnded`) — the
   * running runs' calls abandoned and silenced, each cancelled run announced, then what waits behind the queued ones it cancelled taken
   * (`consumeIdle`) — and the run queued is announced (a run in an own conversation only wakes the worker: nothing of it is pushed to
   * its owner, T39); then both go through the errands' one door (`AfterCommit`, lane A's: deliveries and lines).
   */
  async afterErrand(next: ErrandNext | null | undefined): Promise<void> {
    if (!next) return;
    if (next.thread) this.threadTurns(next.thread);
    const ended = next.ended ?? null;
    const queued = next.queued ?? null;
    if (ended !== null) {
      this.interruptRuns(ended.running);
      for (const cancelled of ended.cancelled) this.announce(cancelled);
    }
    if (queued !== null) {
      if (queued.errand.own) this.wakeWorker();
      else this.announce(queued);
    }
    if (next.errandId !== null && next.errandId !== queued?.errand.errandId) this.deps.errands?.afterCommit(next.errandId, { ended });
    if (queued !== null) {
      const of = queued.errand.errandId ?? next.errandId;
      if (of !== null) this.deps.errands?.afterCommit(of, { ...(of === next.errandId ? { ended } : {}), queued });
    }
    if (ended?.idle && ended.idle.length > 0) await this.consumeIdle(ended.idle);
  },
} satisfies ThisType<PortContext>;
