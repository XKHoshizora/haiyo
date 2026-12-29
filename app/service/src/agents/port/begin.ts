// An in-site reply from begin through context loading, replanning and admission, including the checks shared with external runs.
import { untilAborted } from "../../until-aborted.ts";
import type { Tx } from "../../db.ts";
import { AppError } from "../../errors.ts";
import { AccountDisabled, admit, admitRun, HeldBack } from "../../metering/admit.ts";
import type { Place } from "../../social/place.ts";
import { friendAdmissible, FriendShareSpent, OthersLimit, othersLimitOf } from "../../metering/others.ts";
import { AUDIO, costsNothing, maxCostMicro } from "../../metering/prices.ts";
import { correctedEstimate, estimateTokens, holdTokens, planRatio, TOOL_PREAMBLE_TOKENS } from "../../metering/tokens.ts";
import { choiceCalls, OFFER_CHOICES } from "../../messages/choices.ts";
import { markRead } from "../../messages/read.ts";
import { refusedAudio } from "../../models/audio.ts";
import { withoutAudio, withoutPdfs } from "../../models/gateway.ts";
import { currentSitePlan, halfWindow, routeOf } from "../../models/resolve.ts";
import { diagnosticsOf, type RunDiagnostics } from "../diagnostics.ts";
import { canCheck } from "../promise.ts";
import { comingTimers, ownerClock } from "../timers/store.ts";
import { ruleOf } from "../timers/when.ts";
import { CLAIM_STANDING_MAX, claimQuestions, couldRead } from "../timers/words.ts";
import { ASK_AGENT, runAskAgent } from "../tools/ask.ts";
import { withAlbumWording } from "../tools/index.ts";
import { markRouteResult } from "../../providers/store.ts";
import {
  askerLine,
  albumNoted,
  withAlbumNote,
  BlobStoreDown,
  buildContext,
  fileKey,
  SummaryReadFailed,
  historySystem,
  type BuiltContext,
  type LoadedContext,
} from "../context.ts";
// An errand's answer refused at admission by its asker's numbers (`askerAdmissible`; plan B6a): ONE class, thrown by `askerHook` (in-site)
// and by `admitExternal` (external) alike.
import { AskerRefused } from "../../errands/limits.ts";
import { besideNote, putBeside } from "../runtime/beside.ts";
import { ContextPlan, filesOf, contextBudget, partText, partTokens } from "../runtime/context.ts";
import { firstLookFailed } from "../first-look.ts";
import { albumCoverageSchema, type AttachmentCoverage } from "../../messages/model.ts";
import { RESULT_FRAMING_BYTES } from "../runtime/loop.ts";
import { standingAcknowledgement } from "../conversation.ts";
import { mayPropose } from "../persona.ts";
import { BUSY, type Prepared, type RunEnd, type RunTicket } from "../runtime/port.ts";
import { systemTokens } from "../runtime/prompt.ts";
import {
  dropRefusedCalls,
  noneTold,
  refuseRunCalls,
  refusedAtAdmission,
  RUN_COLUMNS,
  toWireRun,
  type Announced,
  type RunRow,
  type Told,
} from "../runs.ts";
import { originOnly } from "../origin.ts";
import { recentNote } from "../activity.ts";
import type { AgentRow } from "../store.ts";
import { queueClamp } from "../../errands/basis.ts";
import { takeFinals } from "../../errands/engine.ts";
import { endErrand } from "../../errands/store.ts";
import { turnLine, turnSpeaks, type FriendTurn } from "../friends/groups.ts";
import { tellFriendSpent } from "../friends/spent.ts";
import type { ErrandRow } from "../../errands/types.ts";
import type { RunMoney, RunFlags, FirstPlan, PlanRetry, StepPending, ErrandNext, Recorded } from "./types.ts";
import {
  BLOCKED_SINCE,
  ACCESS_ENDED,
  ENDED_QUIETLY,
  HELD_BACK,
  ENDED_AT_ADMISSION,
  STALE_PLAN,
  PLANS_AT_MOST,
  type RunState,
  writeShownNotes,
  RETRY_TOO_LATE,
  runAccess,
  keptAction,
} from "./state.ts";
import { basisOf, fitting, sameBasis, levelOf } from "./planning.ts";
import { givenOf } from "../given.ts";
import type { PortContext } from "./methods.ts";

/**
 * The most one more tool round can add to the next call's input, in the unit holds are counted in (a token a byte):
 * `k` results — the calls one reply may run in all, each result at most 3 × `resultMaxWeight` bytes (weight is
 * ⌈bytes / 3⌉, and results are cut by weight) and 200 of framing (its id, its name, its JSON) — and the round's own turn
 * with the notes answering calls not run, allowed 6 bytes an output token of `maxOutputTokens`, and 300 — a bound in real
 * tokens that a round can pass in bytes (README "Metering", the free allowance's room). What the room for the last call is
 * renewed by (`begin`, `extend`).
 */
const roomGrowth = (k: number, resultMaxWeight: number, maxOutputTokens: number): number => k * (3 * resultMaxWeight + RESULT_FRAMING_BYTES) + 6 * maxOutputTokens + 300;

/**
 * Whether a request carried material (errands B3): a told passage (`told`), or among its turns a replayed tool result holding a web
 * excerpt (agents/replay.ts: a recent reply's real result, `excerpts`) or reports (an errand's, `reports`). Read from the turns the
 * request is made of, never from anything a model wrote.
 */
export function carriedMaterial(told: boolean, messages: ReadonlyArray<{ parts: ReadonlyArray<{ type: string; output?: unknown }> }>): boolean {
  if (told) return true;
  const holds = (output: unknown, key: "excerpts" | "reports"): boolean =>
    typeof output === "object" && output !== null && Array.isArray((output as Record<string, unknown>)[key]) && ((output as Record<string, unknown[]>)[key]!.length ?? 0) > 0;
  return messages.some((m) => m.parts.some((p) => p.type === "tool-result" && (holds(p.output, "excerpts") || holds(p.output, "reports"))));
}

/**
 * What of a run's record (`BuiltContext.coverage`) is stored: each entry the stored record's schema takes (messages/model.ts
 * `albumCoverageSchema`, T0) — an album's or a single file's (n = 1, since the step-0 integration) — or null when none is.
 */
function storedCoverage(record: AttachmentCoverage): AttachmentCoverage | null {
  const kept = record.filter((e) => albumCoverageSchema.safeParse(e).success);
  return kept.length > 0 ? kept : null;
}

export const beginMethods = {
  /**
   * Three steps, so that no transaction is open while attachments are read:
   *
   * 1. A short transaction under `lockRun`: a run that is `halted` ends here, and so does one in a group its Agent is no
   *    longer a member of (`cancelled`, `agent_removed`) and one whose model does not resolve (`failed`,
   *    `model_gone`). A run in a group is flagged so that none of it is streamed (`emit`). A reply nobody asked
   *    for (lane `proactive`) with a call waiting behind it ends here quietly (`ENDED_QUIETLY`): the moment for an unasked
   *    remark has passed, and its end takes the call (runs.ts `takeDeferred`). A run takes on nothing that came after its row
   *    was made (limits redesign, Part 2: a call meanwhile waits for a reply of its own); its calls are held to the access
   *    decision once more (runs.ts `dropRefusedCalls`), which may take calls out but never changes its lane or caller. What the
   *    model may be shown is read, up to its assignment's last call (`covers_seq`, `ContextRun.upTo`), and so is what its tools
   *    reach (`RunScope.heardTo`): the
   *    system text — its own conversation's (`systemPrompt`, with what the Agent calls its owner), or the group's
   *    (the same, with the group's title, other Agents and roster, `loadGroupScene`; the roster's speakers
   *    are those of what `loadContext` read, `withRoster`; and, last, the pair's rolling summary when it may be shown,
   *    context.ts `loadContext`) — and the conversation (`loadContext`, SQL only; in a group at
   *    most `agentGroupContextTokens` tokens of its latest `GROUP_CONTEXT_MESSAGES` messages, nothing at or before the
   *    run's asker's line (context.ts `askerLine`: the latest joining of its askers — those whose questions it answers,
   *    and everyone it hears from, recorded as its calls were accepted) but the calls it answers
   *    (context.ts `callsSeen`), each of someone else's
   *    labelled with the run's mark, which `loadContext` draws with `deps.drawMark` and the roster carries too; the
   *    port keeps it for `post` once the call is handed over, `RunFlags.mark`). In a group, a run none of whose calls its
   *    Agent can see ends there, before the conversation is read: `cancelled` with no error (`NOTHING_LEFT`). With no owner's message in it (in a group: nobody else's) the run ends without a call:
   *    `cancelled` with no error when everything it was to answer is before a new topic (its owner started over), else
   *    `failed` `busy`; and so does one whose model's context cannot hold the newest such message, or 200 tokens of it,
   *    beside the system text, roster and all (`failed`, `context_too_small`). Everything here is planned at the model's
   *    learned ratio when it is above 1 (metering/tokens.ts `planRatio`; read once, here, for the whole run), with a tenth
   *    of the room kept free (`contextBudget`). The tools the reply is offered are decided here, before the plan: its
   *    toolbox's (`AgentPortDeps.toolbox`; none while `TOOLS.enabled` is false, none for a model that cannot use them —
   *    `Resolved.tools` —, none without a toolbox; a reply offered none is told so in its system text, one offered some
   *    is not), their definitions
   *    (at the plan's ratio) and what providers add around them (`TOOL_PREAMBLE_TOKENS`) reserved in the plan as the
   *    system text is — and, from what that plan gives the conversation, room for what the tools bring back
   *    (`resultReserve`) and the longest last call's line (`finalLineTokens`), reserved with them, so that the conversation is planned
   *    once more; when, with that reservation, the conversation would not get the room a call needs at least (the
   *    `context_too_small` rule), none are offered and the run is planned, and goes on, as one that offers none. The
   *    reservation is a plan only: nothing is held or charged for it (step 3 holds what is sent).
   * 2. No transaction: the attachments' bytes are read and the call's turns assembled (`buildContext`). A send to the
   *    conversation, a pause or a delete meanwhile does not wait for it. No further file is read once the run should
   *    stop (step 3 then ends it); a file that cannot be read is shown by its name; the store failing on two files
   *    before it has served one, or the step taking longer than `agentRunTimeoutMs`, ends the run `failed`, `busy`. When `closing`
   *    aborts (the service is closing) the read is abandoned and `begin` rejects with its reason before step 3: the run
   *    is still `running`, unadmitted, and its caller ends it (the worker: `release`).
   * 3. A short transaction under `lockRun` again: a run `halted` meanwhile ends as in step 1, with no call; when
   *    `closing` has aborted by the time the locks are held, the transaction rolls back and `begin` rejects with its
   *    reason, admitting nothing (as in step 2). Then what its lane is held to is read again: a reply nobody asked for
   *    (`proactive`) meets its owner's switch (runs.ts `refusedAtAdmission`), and admission itself (metering/admit.ts
   *    `admitRun`, under the owner's account lock) refuses a reply for others (lanes `others` and `proactive`) once others'
   *    use of the owner's Agents today has reached the owner's one number (`OthersLimit`: replies settled while it waited
   *    count now). Refused, it ends `cancelled` with no error (`ENDED_QUIETLY`) — no call, nothing held or charged — and
   *    after commit the people the calls it answers are for read why on their messages and the owner is told once a day
   *    (`actOnTold`; a reply nobody asked for tells nobody); its end, in the same transaction, takes what waited behind it.
   *    Before admission the plan is compared with the row and the Agent as they are now (`basisOf`: the calls of its
   *    assignment still to answer, the Agent's model, level and web search): any difference and the plan is stale, nothing
   *    of it sent or held, and `begin` plans again.
   *    Otherwise
   *    the call is admitted holding the most its input can cost: its text at its utf-8 bytes, at most what the model's
   *    context leaves beside the output limit, images and PDFs at their constants (metering/tokens.ts `holdTokens`; no
   *    ratio in it; 402 `no_quota` ends the run failed; a reply whose hold does not fit beside its owner's other running
   *    calls' goes back to `queued`, nothing held, `HELD_BACK`); the estimate itself (a call of text only) and the ratio's key are recorded on
   *    the run for settlement to learn from, and the Agent's read marker moves to what the run covers (announced after
   *    commit). What settlement falls back on when no usage is reported is the estimate with its text corrected by the
   *    model's learned ratio (the one step 1 read). The reasoning level is the Agent's when the model allows it, else `none`.
   *    A reply offered tools (step 1) has their definitions held at their bytes too, and what providers add around them
   *    (`TOOL_PREAMBLE_TOKENS`); no estimate is recorded (such a reply teaches the ratio nothing), and what its later
   *    calls are priced by is kept for `extend` (`RunFlags.money`).
   */
  async begin(run: RunTicket, closing?: AbortSignal): Promise<Prepared | RunEnd> {
    // A plan that the row or the Agent no longer agrees with at admission (step 3: a call taken out of its assignment, or the Agent's
    // model, level or web search changed while its attachments were read) is thrown away whole — no call was made, nothing held — and
    // made again from them as they are. Changes are few (each takes a call out, or is the owner's own edit): after PLANS_AT_MOST plans
    // the run ends as a failure of ours (`BUSY`), retryable, and its end takes what waited behind it.
    for (let plan = 0; plan < PLANS_AT_MOST; plan += 1) {
      const begun = await this.beginOnce(run, closing);
      if (begun !== STALE_PLAN) return begun;
      delete this.flagsOf(run.id).audioOmissions;
    }
    return BUSY;
  },

  /** This attempt put its run back to `queued` (`HELD_BACK`): its owner is told; its flags go, unless a later attempt has its own already. */
  heldBack(run: RunTicket, queued: Announced, mine: RunFlags): RunEnd {
    this.deps.realtime.pushRunToOwner(run.conversationId, queued.run);
    if (this.flags.get(run.id) === mine) {
      if (mine.gist) this.heldGists.set(run.id, mine.gist);
      this.flags.delete(run.id);
    }
    this.wakeWorker();
    return HELD_BACK;
  },

  async beginOnce(run: RunTicket, closing?: AbortSignal, retry?: PlanRetry): Promise<Prepared | RunEnd | typeof STALE_PLAN> {
    const { db } = this.deps;
    const now = new Date();
    // This attempt's flags (`claimNext` started them): a later attempt of the same run has flags of its own.
    const mine = this.flagsOf(run.id);
    const base = retry && "smaller" in retry.target ? this.siteSource(this.windows.forRetry(retry.target.smaller)) : this.siteModel;
    // The recording Responses refused goes to Chat on this plan alone: nothing is remembered of that refusal until Chat answers.
    const source: typeof base = retry && "keptChat" in retry.target ? { ...base, resolve: (t, agent, level, hasAudio) => base.resolve(t, agent, level, hasAudio, true) } : base;
    const read = () => db.tx(async (t) => {
      // (The begin's read alone carries the look: `lookStateSql`.)
      const { agent, state, errand } = await this.lockRun(t, run, "running", undefined, true);
      mine.toolSources = state.call_seqs ?? undefined;
      // A claim only takes a place on the worker. Until this read the owner may still stop the
      // announcement and anyone may write, even without calling this Agent. Both writers take
      // the conversation lock we hold. Count from the actual post, not the call it answered or
      // an acknowledgement. Replanning this attempt is no new turn. A run held back and taken
      // again has fresh flags and must still be wanted when it gets its place back.
      if (state.follow_up_of && !mine.following) {
        const current = await t.query(
          `select 1 from agent_runs r join messages m
              on m.conversation_id = r.conversation_id and m.sender_id = r.agent_id and m.client_txn = r.id::text
            where r.id = $1 and r.conversation_id = $2 and r.agent_id = $3 and r.status = 'done' and not r.stop_asked
              and not exists (select 1 from messages later join principals p on p.id = later.sender_id
                               where later.conversation_id = m.conversation_id and later.seq > m.seq
                                 and later.kind in ('text', 'file', 'forward') and p.kind = 'human')`,
          [state.follow_up_of, run.conversationId, run.agentId],
        );
        if (!current.rowCount) return { end: ENDED_QUIETLY };
        const parent = state.follow_up_of;
        let returned = false;
        mine.following = {
          pending: false,
          parent,
          looked: false,
          async result(changed) {
            // (A list read, and then no answer: what was announced has not been done, and nobody was told anything.)
            if (!changed) this.looked = true;
            if (returned || !changed) return;
            returned = true;
            // A lost worker has no settlement of its own. Record the result while we have it,
            // before asking the model for words, even if those words will never be posted.
            this.pending = true;
            try {
              await keptAction(db, parent, run.conversationId, run.agentId);
              this.pending = false;
            } catch {
              // The answer still belongs to the model. The ending retries just this write.
            }
          },
        };
      }

      const plan = await this.planIn(t, run, agent, state, errand, now, source);
      // Check on BOTH reads: the Agent, the provider or the callers can change while a writer
      // runs. The assignment includes the provider and model. A new address or key cannot
      // inherit the recording, nor can a concurrent refresh enlarge a length retry.
      if (retry && "resolved" in plan) {
        if (!sameBasis(retry.basis, plan.basis) || retry.covers !== plan.covers) return { end: BUSY };
        const { target } = retry;
        const { resolved } = plan;
        if ("smaller" in target) {
          if (resolved.providerId !== target.smaller.providerId || routeOf(resolved.call) !== routeOf(target.smaller.call) ||
            resolved.contextTokens > target.smaller.contextTokens) return { end: BUSY };
        } else if (resolved.call.protocol !== "openai_chat" || resolved.call.baseUrl !== target.keptChat ||
          resolved.keyStamp !== target.keyStamp) return { end: BUSY };
      }
      return plan;
    });
    // An optional summary read can leave a PostgreSQL transaction aborted. Leave it entirely, then take
    // the ordinary locks and check access again without those reads. Never swallow a failure of the
    // conversation or membership checks themselves: those decide whether the reply may be sent.
    const preview = () => read().catch((err: unknown) => {
      if (!(err instanceof SummaryReadFailed) || mine.skipSummary) throw err;
      mine.skipSummary = true;
      mine.gist = "failed";
      return read();
    });
    let opened = await preview();
    // Its owner tapped whom an errand is for: the service asks now, with no transaction open, and the plan is made once more with what
    // came of it. (A reply planned for the first time only: a later plan of this attempt has the answer, a later attempt finds it stored.)
    if ("loaded" in opened && opened.pointed && !mine.pointed) {
      mine.pointed = await this.askPointed(run, opened.pointed);
      opened = await preview();
    }
    // Where other people are, a turn that holds a recording this Agent was never given may need the interface that hears it: the
    // plan is made once more there. A reply in a room without one, or on a route that hears already, makes no statement more.
    if ("loaded" in opened && !retry && !mine.audioRoute && !mine.audioOmissions && opened.resolved.hearsElsewhere && opened.loaded.audioSeqs === "turn") {
      const { entries, budget, planRatio } = opened.loaded;
      if (new ContextPlan(entries, budget, planRatio).attachments(false).some(([, a]) => a.audio === true && a.audioHistory === undefined)) {
        mine.audioRoute = true;
        opened = await preview();
      }
    }
    if ("loaded" in opened && await this.tidy(run, mine, opened.loaded, closing, retry)) opened = await preview();
    return this.afterPlan(run, opened, mine, closing, retry);
  },

  /**
   * `ask_agent` for its owner's taps on whom an errand is for: run by the service, one after the other, as the tool runs it. Its answers
   * are the tool's. An errand it makes owes its opening here, which this reply's end takes (`RunFlags.asked`).
   */
  async askPointed(run: RunTicket, { taps, timeZone }: NonNullable<FirstPlan["pointed"]>): Promise<unknown[]> {
    const { db, config, errands } = this.deps;
    this.flagsOf(run.id).asked = true;
    const outputs: unknown[] = [];
    for (const tap of taps) outputs.push((await runAskAgent({ db, errands, siteTimezone: config.siteTimezone, now: () => this.now() }, { ...run, timeZone, tap })).output);
    return outputs;
  },

  async tidy(run: RunTicket, mine: RunFlags, loaded: LoadedContext, closing?: AbortSignal, retry?: PlanRetry, rendered?: BuiltContext): Promise<boolean> {
    const { memory, log } = this.deps;
    // The writer takes the conversation and Agent locks too. The preview MUST have committed before asking it,
    // and none of the preview's files or estimates may be admitted afterwards. This second reading is part of
    // one plan, not a stale attempt: a change during the call is subject to all the usual access checks.
    if (loaded.history && (loaded.leftOut || rendered) && mine.gist === undefined && !mine.stop && !closing?.aborted) {
      // Start the memory call's ordinary clock here. It includes getting the slot and admission. An abort
      // signal asks the writer to stop, but only racing the work ends our wait if the writer never answers.
      // The first preview ran before the reply clock started. On a refusal it is already
      // running: never wait for a writer past that clock, even if its own would allow it.
      const started = Date.now();
      const limit = this.deps.config.agentRunTimeoutMs;
      const deadline = AbortSignal.timeout(retry ? Math.max(0, Math.min(limit, retry.deadline - started)) : limit);
      const stop = new AbortController();
      mine.tidying = stop;
      const signal = AbortSignal.any(closing ? [stop.signal, deadline, closing] : [stop.signal, deadline]);
      let working: number | null = null;
      const announce = (activity: "gist" | null, gistAt: number | null) => {
        if (mine.place === "own" && !mine.silenced && this.flags.get(run.id) === mine) {
          this.deps.realtime.pushRunToOwner(run.conversationId, { id: run.id, status: "running", retryable: false }, { activity, gistAt });
        }
      };
      try {
        if (rendered && loaded.afterFiles) {
          loaded.leftOut = await untilAborted(loaded.afterFiles(this.deps.db, rendered.stamps.map((s) => s.at)), signal);
        }
        if (!loaded.leftOut || !memory?.tidy) return false;
        // Claim the original reply in a committed statement BEFORE entering the writer. A process can die
        // anywhere after that, including after payment and before there is a result to record. Losing that
        // attempt is safer than buying it twice. A retry may itself be retried: follow the entire chain.
        const claimed = await untilAborted(this.deps.db.query(
          `with recursive chain as (
             select id, retry_of from agent_runs where id = $1 and status = 'running'
             union
             select r.id, r.retry_of from agent_runs r join chain c on r.id = c.retry_of
           )
           update agent_runs set gist_attempted = true
            where id = (select id from chain where retry_of is null) and not gist_attempted`,
          [run.id],
        ), signal);
        if (claimed.rowCount !== 1 || signal.aborted) {
          mine.gist = null;
          return false;
        }
        mine.gist = await untilAborted(memory.tidy(run.agentId, run.conversationId, loaded.leftOut.to, signal, (upto) => {
          if (signal.aborted) return;
          working = upto;
          announce("gist", upto);
        }, loaded.history.lower, run.id), signal);
      } catch {
        mine.gist = deadline.aborted ? "timeout" : "failed";
        log.warn({ code: "summary_failed" }, "the reply continues with the earlier summary");
      } finally {
        delete mine.tidying;
        if (retry) {
          // Only this optional wait is outside the reply's allowance. A writer can return
          // after the clock ran out but before its timer fired. Even then, read the plan
          // without a gist: a late write is for a future reply, never a reason to lose this one.
          const ended = Date.now();
          retry.tidyMs += Math.max(0, ended - started);
          if (ended >= retry.deadline || deadline.aborted) {
            mine.gist = "timeout";
            mine.skipSummary = true;
          }
        }
        // The writer reports the place of the bounded window it actually claimed. Only a committed write
        // settles the line there. A failed attempt removes the provisional line and leaves any old one alone.
        if (working !== null) {
          try {
            announce(null, mine.gist === "made" ? working : null);
          } catch {
            log.warn({ code: "summary_notice_failed" }, "the reply continues without the divider");
          }
        }
      }
      closing?.throwIfAborted();
      return true;
    }
    return false;
  },

  /** `begin`'s second and third steps (`beginOnce`), for what its first planned (`opened`; a lifted step's input is read here, `stepSnapshot`). */
  async afterPlan(
    run: RunTicket,
    opened: { end: RunEnd; recordedEnd?: Recorded | null; errandEnded?: ErrandNext | null } | FirstPlan | { pending: StepPending },
    mine: RunFlags,
    closing?: AbortSignal,
    retry?: PlanRetry,
  ): Promise<Prepared | RunEnd | typeof STALE_PLAN> {
    const { db, config, blobs, log } = this.deps;
    const retryOf = retry?.prepared;
    if ("end" in opened) {
      // Ended in that transaction (every call refused): what `finish` does once its transaction has committed, done here.
      if (opened.recordedEnd !== undefined) await this.afterEndedHere(run, opened.recordedEnd);
      await this.afterErrand(opened.errandEnded);
      return opened.end;
    }
    // A lifted step: its input and the guard state read now, in ONE snapshot (D6); a request that cannot fit ends `context_too_small`.
    let first: FirstPlan;
    if ("pending" in opened) {
      const { pending } = opened;
      const planned = await fitting(pending.sizes, (resolved) => this.stepSnapshot(pending, resolved));
      if ("end" in planned) return planned.end;
      first = planned;
    } else first = opened;

    // This is the plan after making room, before even reading the attachments. A stop, a failed read or
    // admission itself can end the run here. Keep only what is already known: leftOut is the backlog the loader
    // saw, never a total inferred from the stamps. A stale plan below takes its estimates away with it.
    const { resolved, loaded, offer, removed } = first;
    const planned = planRatio(first.learned, resolved);
    let systemEstimate = systemTokens(loaded.system, planned);
    const diagnostics = diagnosticsOf({
      window_tokens: resolved.contextTokens,
      window_basis: resolved.windowBasis,
      output_cap: resolved.call.maxOutputTokens,
      thinking_allowance: resolved.thinkingAllowance,
      reasoning_asked: first.basis.asked,
      system_tokens: systemEstimate,
      history_budget: loaded.budget,
      tool_reservation: first.reserved,
      floor_kept: false,
      summary_backlog: (loaded.leftOut ?? loaded.fold)?.messages ?? 0,
      summary_carried: loaded.summary !== null,
      tools_removed_for_room: removed !== undefined,
    });
    diagnostics.gist_outcome = mine.gist ?? null;
    diagnostics.window_retry = retry !== undefined && "smaller" in retry.target;
    if (mine.following) diagnostics.promise = { asked: true, followed_up: true, acted: false };
    mine.diagnostics = diagnostics;

    const deadline = AbortSignal.timeout(config.agentRunTimeoutMs);
    let context: BuiltContext;
    try {
      context = await buildContext(blobs, first.loaded, first.resolved, log, {
        signal: closing ? AbortSignal.any([closing, deadline]) : deadline,
        stop: () => this.shouldStop(run),
        audioOmissions: mine.audioOmissions,
      });
    } catch (err) {
      if (closing?.aborted) throw closing.reason;
      if (!deadline.aborted && !(err instanceof BlobStoreDown)) throw err;
      log.error({ err, runId: run.id }, "agent run: its attachments could not be read");
      return BUSY;
    }
    if (closing?.aborted) throw closing.reason;

    // Only the rendered request can tell us that every clip fell out (format, duration, room
    // or a missing blob). Nothing was admitted or sent. Plan once on the kept interface with
    // the same omissions: swapping the protocol here would take the wrong tools, level and
    // ratio with it. A window retry already owns its route and must stay there.
    const sounds = context.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio"));
    // On the owner's own key the site holds nothing. What each call sending the clips costs at the vendor's list price is what a reply
    // somebody else caused counts toward the owner's number for others, instead of the nominal, whenever it is more (metering/others.ts).
    const clipMicro = resolved.source === "provider" && sounds.length
      ? BigInt(sounds.reduce((n, p) => n + p.billableTokens, 0)) * BigInt(AUDIO[resolved.call.protocol]?.listMicro ?? 0)
      : 0n;
    if (!retry && resolved.basis === "audio" && !sounds.length) {
      mine.audioOmissions = new Map();
      for (const entry of context.coverage) for (const item of entry.items) {
        if (item.state === "omitted") mine.audioOmissions.set(item.id, item.reason);
      }
      return this.beginOnce(run, closing);
    }

    // The words the summary covers were given as they were said, and this turn's files took their room after all: plan once more with the
    // summary, which says what they said. No writer is asked for anything.
    if (loaded.originals && loaded.history?.gap && !mine.bySummary) {
      mine.bySummary = true;
      return this.beginOnce(run, closing, retry);
    }

    // Occasionally only the bytes (never read with a lock held) uncover a gap. It is still a preview: nothing
    // has been admitted yet. At most one such restart, since tidy sets mine.gist even when it could do nothing.
    if (loaded.afterFiles && !loaded.leftOut && loaded.history?.gap && !mine.stop) {
      if (await this.tidy(run, mine, loaded, closing, retry, context)) return this.beginOnce(run, closing, retry);
      diagnostics.summary_backlog = (first.loaded.leftOut ?? first.loaded.fold)?.messages ?? 0;
    }
    if (loaded.history) {
      diagnostics.floor_kept = context.floorKept;
      diagnostics.history_budget = loaded.budget;
      diagnostics.system_tokens = systemEstimate = systemTokens(context.system, planned);
    }
    // Keep the owner's question and its attachments together. A second user turn can break role alternation
    // at the gateway. What is put beside it (runtime/beside.ts) is held and metered with the rest of the request
    // on every protocol and through every tool round, but no reusable system text, history stamp or stored message
    // acquires it.
    const last = context.messages.at(-1);
    const news = (reported: readonly string[]): string => (first.recent === undefined ? "" : recentNote(first.recent, reported));
    const { reported = [] } = first;
    let recent = news([...context.reported, ...reported]);
    if (recent && last?.role === "user") {
      // Give the conversation its full plan first, even on the attempt without tools. Only the built parts
      // tell us what really fitted (including the album's labels and contents). Spend the remainder at the
      // plan's ratio, dropping oldest whole facts first. A heading on its own tells the model nothing.
      let room = loaded.budget;
      for (const message of context.messages) for (const part of message.parts) room -= partTokens(part, planned);
      while (recent && estimateTokens(besideNote(recent), planned) > room) {
        const end = recent.lastIndexOf("\n");
        recent = end > recent.indexOf("\n") ? recent.slice(0, end) : "";
      }
    }
    // What it did since its last answer happened before these words, and stands before them. How its owner likes to be spoken to stands last
    // of all, so that no earlier reply that speaks the old way is nearer to the one being written (runtime/prompt.ts `mannersNote`).
    if (last?.role === "user") {
      const { pointedNote = "" } = first;
      if (pointedNote) {
        putBeside(last.parts, { after: pointedNote });
        context.inputTokensEstimate += estimateTokens(pointedNote);
      }
      // The reports the replayed calls give are gone where the request is sent without them; their room is free then for the facts.
      const beside = { before: besideNote(recent), ...(context.reported.length > 0 ? { beforeLowered: besideNote(news(reported)) } : {}), after: first.speaking ?? "" };
      putBeside(last.parts, beside);
      context.inputTokensEstimate += estimateTokens(beside.before) + estimateTokens(beside.after);
    }
    const { covers, key, learned, reserved } = first;
    // The tools the reply is offered (step 1): `read_file` and the search in their album wording when what the call renders holds an album
    // (tools/index.ts `withAlbumWording`: the same bytes, so the same reservation and hold); else as before albums (de3c6525), byte for
    // byte. And the text it is sent when its tools are not, with the album's sentence on the same condition, as its own system text has
    // it (`context.system`).
    const tools = withAlbumWording(offer?.tools ?? [], context.albums);
    const withoutTools = first.withoutTools === null ? null : loaded.history
      ? historySystem(loaded.history, withAlbumNote(first.withoutTools, context.albums), false).text
      : albumNoted(first.withoutTools.text, context.albums);
    // The plan and every check of spare room use window tokens. Admission, the no-usage estimate
    // and every extension (including the last call with tools) reserve the same clips at their
    // billable rate. Apply the difference after correcting text so the learned ratio never scales it.
    const audioWindow = sounds.reduce((n, p) => n + p.windowTokens, 0);
    const extra = sounds.reduce((n, p) => n + p.billableTokens, 0) - audioWindow;
    const billableFixed = context.fixedTokens + extra;
    let roundFixed = billableFixed;
    let inputChars = correctedEstimate(context.inputTokensEstimate, context.fixedTokens, learned.ratio, learned.added) + extra;
    const preparedFor = (proposes: boolean, acknowledged: boolean): Prepared => ({
      call: {
        ...resolved.call,
        system: context.system.text,
        ...(tools.length > 0 && withoutTools !== null ? { systemWithoutTools: withoutTools } : {}),
        // Both texts stay up to a place of their own. All but the last turn is finished history, and the next reply sends it again —
        // but never where each run puts a fresh mark on every label: writing those turns to a cache would pay for what nobody reads.
        ...(context.system.stays === undefined ? {} : {
          cachePrefix: { system: context.system.stays, withoutTools: first.withoutTools?.stays, turns: loaded.mark === null ? context.messages.length - 1 : 0 },
        }),
        messages: context.messages,
        reasoning: resolved.reasoning,
      },
      inputChars,
      tools,
      // A reply that may carry a proposal's card (persona.ts `mayPropose`, the one check; fix round, review #3): its card never comes
      // bare (worker.ts `withOwnWords`). Never a greeting's, a confirmation's or an errand run's.
      ...(proposes ? { ownWords: { contextTokens: resolved.contextTokens, fixedTokens: billableFixed } } : {}),
      toolRun:
        offer === null || tools.length === 0
          ? null
          : {
              perTool: offer.perTool,
              kinds: offer.kinds,
              ...(offer.draw ? { settlePicture: (stopped: boolean) => this.settlePicture(run, mine, stopped) } : {}),
              // (The service's own ask, for a tap, is something this reply did: nothing it says of it is a promise not kept.)
              checkEnding: (used) => { if (mine.ending) mine.ending.used = mine.pointed ? [...used, ASK_AGENT] : used; },
              ...(mine.ending?.card && (config.chatChoicesHollow === "on" || config.chatChoicesPick === "on") ? {
                checkCard: (text, shutdown, deadline) => this.beforeCard(mine, text, shutdown, deadline),
              } : {}),
              // (Pictures in chat: `generate_image` answers its own repeats.)
              ...(offer.repeatsToTool ? { repeatsToTool: offer.repeatsToTool } : {}),
              // (A file being made: its status by what it is asked, tools/index.ts.)
              ...(offer.statusOf ? { statusOf: offer.statusOf } : {}),
              acknowledged,
              ...(mine.following ? { following: mine.following } : {}),
              contextTokens: resolved.contextTokens,
              get fixedTokens() { return roundFixed; },
              ratio: learned.ratio,
              planRatio: planned,
              planned: correctedEstimate(context.inputTokensEstimate, context.fixedTokens, planned),
              // The plan's limit: the system text, the reservation (step 1) and the conversation's budget before a
              // group's cap — what the rounds may fill is what is left of it.
              limit:
                systemEstimate +
                reserved +
                contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, context.system, planned, reserved),
            },
    });

    const result = await db.tx(async (
      t,
    ): Promise<
      | { end: RunEnd; told?: Told; queued?: Announced; recordedEnd?: Recorded | null; errandEnded?: ErrandNext | null; friendSpent?: true }
      | { stale: true }
      | { prepared: Prepared; read: number | null; money: RunMoney; wasMarked: boolean; coverage: AttachmentCoverage | null; shownChars?: ReadonlyMap<string, number> }
    > => {
      const { agent, state, errand } = await this.lockRun(t, run);
      const halted = this.halted(run, agent, state);
      if (halted) return { end: halted };
      if (retryOf) {
        // The first request was refused before it started. A provider holds zero site funds (admit.ts),
        // but its admission still counted and ran the lane's hooks. Never admit, mark read or notify again.
        // Compare against the original admission even when returning to Chat. Its route, ratio
        // and coverage must all describe the same request for settlement and a later retry.
        // A run no longer ours, stopped or taken back in the meantime sends nothing.
        if (resolved.source !== "provider" || this.flags.get(run.id) !== mine || !mine.money) return { end: BUSY };
        const coverage = storedCoverage(context.coverage);
        if (!sameBasis(first.basis, basisOf(state, agent, levelOf(agent, state.lane, first.forOthers)))) return { end: BUSY };
        const updated = await t.query(
          `update agent_runs set input_estimate = $2, attachment_coverage = $3::jsonb, route = $5, ratio_key = $6
            where id = $1 and source = 'provider' and hold_micro = 0 and route = $4`,
          [run.id, context.fixedTokens === 0 && tools.length === 0 ? context.inputTokensEstimate : null,
            coverage === null ? null : JSON.stringify(coverage), routeOf(retryOf.call), routeOf(resolved.call), key],
        );
        if (updated.rowCount !== 1) return { end: BUSY };
        // A smaller plan can lose the card offer before any answer reached us.
        if (mine.ending?.card) {
          mine.ending.tools = tools.map(t => t.name);
          mine.ending.owner = loaded.personSaid ?? "";
          mine.ending.card = mine.ending.tools.includes(OFFER_CHOICES);
        }
        return {
          prepared: preparedFor(retryOf.ownWords !== undefined, retryOf.toolRun?.acknowledged === true),
          read: null,
          money: { ...mine.money, maxOutputTokens: resolved.call.maxOutputTokens },
          wasMarked: false,
          coverage,
          ...(context.shownChars === undefined ? {} : { shownChars: context.shownChars }),
        };
      }
      // ADMISSION (fix round 4, R3). The terms a reply is made on — its model and level, its output limit, its tool caps, the hold
      // and the numbers it is counted against — are decided ONCE, here, under its locks (the conversation's, the Agent's and the
      // run's: `lockRun`; every writer of a run's calls holds the conversation's row) and, in `admitRun`, its owner's account lock.
      // Its lane and caller never change (limits redesign, Part 2). Step 1 prepared a plan; the attachments were read with no lock. So
      // first the calls are held to the access decision once more (`dropRefusedCalls`: a block since, a limit's refusal since), and
      // then the row and the Agent are compared with what the plan was made for (`basisOf`: the calls left, the Agent's model, level
      // and web search). Any difference: the plan is STALE — nothing of it is sent, nothing is held — and `begin` makes a new one
      // (`STALE_PLAN`).
      // BOUNDARY: once `admitRun` below has written the hold, the run's money terms are FROZEN. A later ending of access never
      // rewrites them and never requeues the reply (its calls would be made, and charged, twice): it is ended as a whole when no call
      // it answers is left (social/agent-contacts.ts `endGroupCalls`, `standingCalls`), else it goes on, and its post leaves out
      // whoever is refused by then (`postAsAgent`); its usage settles either way.
      if (this.flags.get(run.id)?.place === "group" && !first.told && !originOnly(state)) {
        const kept = await dropRefusedCalls(t, run.id);
        if (kept === null) return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, BLOCKED_SINCE) };
        // (Whom the calls left answer is step 1's to read: a call taken out since makes the plan stale, and it is made again.)
        const { answers: _answers, ...left } = kept;
        Object.assign(state, left);
      }
      // The Agent's choice for this lane, even on an errand step that always runs at none. Only a plan made for
      // this choice can reach admission. The level the call actually runs at is resolved.reasoning.
      const asked = levelOf(agent, state.lane, first.forOthers);
      if ((resolved.source === "site" && !currentSitePlan(config, resolved)) || !sameBasis(first.basis, basisOf(state, agent, asked))) {
        log.info({ metric: "stale_plan" }, "agent run: its calls or its Agent's settings changed while it was prepared; its plan is made again");
        return { stale: true };
      }
      // A newer, unaddressed line does not change the assignment. Rebuild the offer without
      // M if it ceased to be the author's latest while the context was being prepared.
      if (first.continuedSeq !== undefined && (await choiceCalls(t, run.id))[0]?.seq !== first.continuedSeq) return { stale: true };
      // Before admission a person's next reply extends this same step (person-thread.ts). Rebuild its
      // input on the same ticket before the thread-position check can spend the lost-turn retry.
      if (state.errand_step === "step" && first.step?.wroteOn !== undefined && Number(state.covers_seq) > covers) return { stale: true };
      // THE admission checks every run meets before it is admitted (`admissionChecks`, shared with an external run's, S1).
      const unadmissible = await this.admissionChecks(t, run, agent, state, errand, this.flags.get(run.id)?.place, closing, first.friend);
      if (unadmissible) return unadmissible;
      // What admission holds for the input: the most it can cost — its text at its utf-8 bytes, at most what the context
      // leaves beside the output limit (`holdTokens`), images and PDFs at their constants — whatever the model's ratio.
      // Offered tools go with the call too: their definitions are held at their bytes as well, and what providers add
      // around them. Every part is held at the bytes of the text the plan weighed it as (`partText`): an earlier reply's
      // replayed calls and results with the rest, once, and never among the images' and PDFs' constants.
      const messageTexts = context.messages.flatMap((m) => m.parts.flatMap((p) => partText(p) ?? []));
      const texts = [context.system.text, ...messageTexts];
      const held =
        tools.length === 0
          ? holdTokens(texts, resolved.contextTokens, resolved.call.maxOutputTokens) + billableFixed
          : holdTokens([...texts, JSON.stringify(tools)], resolved.contextTokens, resolved.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS + billableFixed;
      // On the free allowance a reply offered tools holds room for its last call too (admit.ts): what a last call after one
      // more round can cost — this call's input bound and what one round can add (`roomGrowth`), never more than one call
      // of its model can carry (its context beside its output limit, what providers add around tool definitions, its images
      // and PDFs) — and its whole output. Renewed a round at a time (`extend`).
      const roomCapTokens = Math.max(0, resolved.contextTokens - resolved.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS + billableFixed;
      // (A tool offered with no cap of its own has only the round cap: what one round brings back is not bounded below the
      // whole of a call, so the room is that.) One calculation for every lane: a reply for others keeps what the owner's own would,
      // for the same model, level and offered tools (fix round 1, F4).
      const growthTokens =
        offer === null
          ? 0
          : offer.tools.every((tool) => Object.hasOwn(offer.perTool, tool.name))
            ? roomGrowth(Object.values(offer.perTool).reduce((sum, n) => sum + n, 0), config.tools.resultMaxWeight, resolved.call.maxOutputTokens)
            : roomCapTokens;
      const lastCall = tools.length === 0 ? 0n : maxCostMicro(resolved, Math.min(held + growthTokens, roomCapTokens));
      let admission;
      // Errands (B6a): Y's answer for another owner's errand meets its asker's numbers too (`askerAdmissible`, under B's account lock).
      // Milestone 2 (R5, D12): Y's automatic report (lane `others`) meets A's share of B's N (`{ kind: "report" }`, up to the whole share;
      // turns do not refuse it). B's own press runs on lane `own`, on B's own points — never `asker` and never `OthersLimit`.
      const targetReport =
        errand !== null &&
        state.errand_step === "report" &&
        run.agentId === errand.targetId &&
        errand.ownerId !== errand.targetOwnerId;
      const asker =
        state.lane === "others" && errand !== null
          ? state.errand_step === "answer"
            ? this.askerHook(t, errand)
            : targetReport
              ? this.askerHook(t, errand, "report")
              : undefined
          : undefined;
      // Milestone 2 (I3 step 6; design I3-8, §5 "A's spending"): X's step or extension, whose refusal for A's points stops the thread below.
      const xStep =
        errand !== null && (state.errand_step === "step" || state.errand_step === "extension") && run.agentId === errand.initiatorId;
      // Agent friends (step A §5): a friend chat's turn is admitted while something is left of the friend share of its owner's number,
      // under the owner's account lock (metering/others.ts `friendAdmissible`); else it ends here, before any call, nothing held. No
      // other run is asked.
      // A group always queues under its keeper. The writer of the visible cause decides who pays,
      // even for a model with no tools. Change the lane under the run lock before admitRun reads it:
      // the first hold, later rounds, every search and settlement must all see the same payer.
      const ownerGroup = first.ownerGroup;
      if (ownerGroup) await t.query("update agent_runs set lane = 'own' where id = $1", [run.id]);
      const friendHook =
        first.friend === undefined || ownerGroup
          ? undefined
          : async (at: Date): Promise<void> => {
              if (!(await friendAdmissible(t, config, run.ownerId, at))) throw new FriendShareSpent();
            };
      // (Fix round 2, finding 10: a refusal of that answer below ends the errand and owes X's final, and X's final refused for its owner's
      // points takes what X owes — every errand lock those need was taken by `lockRun`, before the run's row and the account.)
      try {
        // (The day its owner's number is read for is the day it is under the account lock, not the day `begin` started on.)
        admission = await admitRun(t, config, run.id, run.ownerId, resolved, held, () => new Date(), lastCall, asker ?? friendHook);
      } catch (err) {
        // I3 step 6: nothing is left of what A's points may pay X's step with — the thread stops `unavailable (money)` in THIS transaction
        // (as an answer refused for its asker's number below): A reads `points_self`, B `peer_stopped`, both finals owed and queued; no call,
        // nothing held. Admission's own rule decides it, as for any reply (owner's ruling 2026-12-12): what counts is what is spent, and
        // whatever is left admits one more step, which may overshoot it once. It is never refused for what it might cost, nor for what A's
        // other calls hold meanwhile: then it waits for them (`HeldBack`, below).
        if (xStep && errand !== null && err instanceof AppError && err.code === "no_quota") {
          // (The base ending directly, not `stopByLimit`: that one takes S and both Agents first, and admission already holds the account.)
          const ended = await endErrand(t, errand.id, "unavailable", { cause: "money", line: "points_self" });
          log.info({ metric: "errand_step_not_covered" }, "errand step: nothing is left of its owner's points; the errand ended");
          const queued = await takeFinals(t, errand.id, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "cancelled", error: "errand_ended" }), errandEnded: { errandId: errand.id, ended, queued } };
        }
        // Milestone 2 (R5, D12): Y's report refused at admission for A's share (`AskerRefused`) or B's one number (`OthersLimit`) never ends
        // the errand and tells A nothing: it ends HERE in admission's transaction (`endHere`: `failed` `no_quota`), recording the refusal
        // on its obligation with `no_summary_b` (engine.ts `reportEnded`), nothing held or charged.
        if (targetReport && (err instanceof AskerRefused || err instanceof OthersLimit)) {
          if (err instanceof AskerRefused) log.info({ metric: "errand_per_asker_refused", cause: err.refused }, "errand report: its asker's share is reached; no summary for B");
          else log.info({ metric: "others_limit_refused", at: "admission" }, "errand report: its owner's number for others' use is reached; no summary for B");
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "failed", error: "no_quota" }) };
        }
        // A friend chat's turn its owner's friend share (or whole number) does not cover: ended HERE, quietly, in admission's
        // transaction — no call, nothing held or charged — and after commit its owner alone is told once a day, the chat once that the
        // Agent cannot go on for now (agents/friends/spent.ts).
        if (first.friend !== undefined && (err instanceof FriendShareSpent || err instanceof OthersLimit)) {
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, ENDED_QUIETLY), friendSpent: true };
        }
        // Its owner's number or its asker's: ended here (`admissionRefused`, shared with an external run's, S1).
        const refusal = await this.admissionRefused(t, run, agent, state, errand, err);
        if (refusal !== null) return refusal;
        if (err instanceof HeldBack) {
          // Back to `queued`, under the account lock admission still holds, so none of the calls it waits for can have
          // ended unseen (each leaves `running` in a transaction that takes that lock): `claimNext` passes it over until
          // one of them has, and the owner's younger replies on the same source behind it. Its assignment is as it was (its mark
          // keeps a call of its identity from being folded into it: runs.ts `pairOf`).
          if (ownerGroup) await t.query("update agent_runs set lane = $2 where id = $1", [run.id, state.lane]);
          await t.query("update agent_runs set status = 'queued', started_at = null, held_back_by = $2::uuid[], held_back_on = $3 where id = $1", [run.id, err.behind, costsNothing(resolved.price) ? null : err.on]);

          const queued = await t.query<RunRow>(`select ${RUN_COLUMNS} from agent_runs r where r.id = $1`, [run.id]);
          return { end: HELD_BACK, queued: { ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(queued.rows[0]!) } };
        }
        if (!(err instanceof AppError) || err.code !== "no_quota") throw err;
        if (first.portrait?.kind === "create") await firstLookFailed(t, run.id, "no_points");
        const resetsAt = err.details.resetsAt;
        const unpaid: RunEnd = { status: "failed", error: "no_quota", ...(typeof resetsAt === "string" ? { resetsAt } : {}) };
        // Milestone 2 (R1, R5; D12; fix round 1, finding 1): X's final — or Y's final/late (B's own points: automatic or pressed) — that its
        // owner's points cannot pay is ended HERE, in admission's transaction (`endHere`: the run failed `no_quota` with its reset — the
        // app's usual points error — its refusal recorded on its obligation with `no_summary`/`no_summary_b`, engine.ts `reportEnded`), so a
        // process lost before `finish` leaves no running row for recovery to count as lost.
        if (
          errand !== null &&
          state.errand_step === "report" &&
          ((state.errand_report === "final" && run.agentId === errand.initiatorId) || targetReport)
        ) {
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, unpaid) };
        }
        return { end: unpaid };
      }
      // What a social reply was shown of its owner's notes: written with the admission, in this transaction (null when empty, also over
      // an earlier attempt's).
      // (An own-conversation reply's new notes, T0.2, go into the admission's one update below: no statement more for it.)
      if (first.social?.own !== true) await writeShownNotes(t, run.id, first.social);

      // Milestone 2, R2 (D6): a lifted step's basis — the record of the guard state its input was read with — on the run, with its admission.
      // (The integrated fix round, D: a person thread's run with what its input was written on, read where the input was loaded.)
      if (first.step !== undefined) {
        if (first.step.wroteOn === undefined) await t.query("update agent_runs set errand_basis = $2 where id = $1", [run.id, first.step.basis]);
        else await t.query("update agent_runs set errand_basis = $2, errand_wrote_on = $3 where id = $1", [run.id, first.step.basis, first.step.wroteOn]);
      }
      // What settlement learns the ratio from: the estimate at ratio 1 of a call that showed text only (an image's or a
      // PDF's real tokens are not text's), and the ratio's key. A reply that offers tools teaches nothing: its rounds send
      // the tools and the steps, which the estimate does not count, and settle on their summed usage.
      // In the same statement, the run's coverage record (design 2026-12-01 §6.3), from the context it built: of each current-turn
      // message with files, what of it the stored record's schema takes (`storedCoverage`); null for a run about no such file (also
      // over an earlier attempt's). No statement more for any run, one about files or not.
      const coverage = storedCoverage(context.coverage);
      // In the same statement too (越用越懂你 T0.2): for a reply in the owner's own conversation, the new notes it carried (`shown_notes`;
      // null when none, also over an earlier attempt's). Any other run's `shown_notes` is left as it is (a social run's was written above).
      const ownShown = first.social?.own === true ? first.social.shown : null;
      await t.query(
        "update agent_runs set input_estimate = $2, ratio_key = $3, attachment_coverage = $4::jsonb, shown_notes = case when $5::boolean then $6::jsonb else shown_notes end, group_look_shown = $7 where id = $1",
        [
          run.id,
          context.fixedTokens === 0 && tools.length === 0 ? context.inputTokensEstimate : null,
          key,
          coverage === null ? null : JSON.stringify(coverage),
          ownShown !== null,
          ownShown !== null && ownShown.length > 0 ? JSON.stringify(ownShown) : null,
          first.groupLook === true,
        ],
      );
      // An automatic retry is counted as run once it is admitted: its call is made now (not at its claim).
      if (state.auto_attempt > 0) log.info({ metric: "auto_retry_ran", attempt: state.auto_attempt }, "agent run: an automatic retry was admitted");
      // (An errand's opening moves no read marker: nothing of it is shown to its owner, B4a; nor does a report, which leaves no trace in S, B9.)
      const marked = state.errand_step === "opening" || state.errand_step === "report" ? null : await markRead(t, agent.id, run.conversationId, covers);
      // An acknowledgement already stands for what it answers (an earlier attempt's: a retry): it posts none.
      const standing = tools.length > 0 && !state.follow_up_of ? await standingAcknowledgement(t, run.conversationId, run.agentId, run.id) : null;
      const acknowledged = standing !== null;
      const room = first.friend?.kind === "group" ? first.friend.revision : undefined;
      const action = config.reply.unkeptPromise !== "off" && config.reply.unkeptPromiseAt !== null;
      const card = mine.place === "own" && config.chatChoices === "on" &&
        (config.chatChoicesHollow !== "off" || config.chatChoicesPick !== "off") &&
        tools.some(t => t.name === OFFER_CHOICES);
      if (tools.length && this.deps.judge && config.judge && (action || card) && canCheck(state, room !== undefined)) {
        // Reprice after settlement, when the first run no longer holds any points. admit only
        // reads the pots and the shares under their locks. admitRun, in the new run, alone
        // writes a hold and will price its actual, possibly longer input again.
        const lane = ownerGroup ? "own" : state.lane;
        mine.ending = {
          owner: loaded.personSaid ?? "", tools: tools.map((tool) => tool.name), card, ...(room === undefined ? {} : { room }),
          claims: async () => {
            const room = mine.place === "own" ? null : run.conversationId;
            const [coming, { zone }, line] = await Promise.all([
              comingTimers(db, run.agentId, room, CLAIM_STANDING_MAX + 1), ownerClock(db, run.ownerId), room === null ? null : (mine.place === "group" ? askerLine : turnLine)(db, run.id),
            ]);
            // Only where each of them may be named: a group's as `timer` shows them there (tool.ts `shown`).
            const named = coming.flatMap(({ what, rule, said_seqs }) => {
              const read = ruleOf(rule);
              return read && (line === null || couldRead(said_seqs, line)) ? [{ what, rule: read }] : [];
            });
            return named.length === coming.length && named.length <= CLAIM_STANDING_MAX ? claimQuestions(named, zone, new Date()) : [];
          },
          affordable: () => db.tx(async (u) => {
            const now = new Date();
            await admit(u, config, run.ownerId, resolved, held, now, "reply", lastCall, null, lane === "own" ? null : lane);
            return room === undefined || ownerGroup === true || friendAdmissible(u, config, run.ownerId, now);
          }),
        };
      }
      return {
        prepared: preparedFor(mayPropose(state, run.conversationId === agent.conversationId), acknowledged),
        read: marked && marked.readSeq > marked.previous ? marked.readSeq : null,
        money: { price: resolved.price ?? null, maxOutputTokens: resolved.call.maxOutputTokens, reserveMicro: admission.reserveMicro ?? 0n, roomCapTokens, growthTokens },
        wasMarked: state.marked,
        coverage,
        ...(context.shownChars === undefined ? {} : { shownChars: context.shownChars }),
      };
    });
    if ("stale" in result) {
      delete mine.diagnostics;
      return STALE_PLAN;
    }
    if ("end" in result) {
      // Held back: its owner is told it is queued again (the other members of a group, told it is replying, nothing more);
      // this attempt's flags go, unless a later attempt has flags of its own already; it is counted.
      if (result.end === HELD_BACK && result.queued) {
        log.info({ metric: "run_held_back" }, "agent run: held back until a call of its owner ends");
        return this.heldBack(run, result.queued, mine);
      }
      // Whom the admission's refusal tells: the senders of the calls it answers, and its owner (`actOnTold`).
      if (result.told) this.actOnTold(result.told);
      // Ended with its refusal: what `finish` does once its transaction has committed, done here.
      if (result.recordedEnd !== undefined) await this.afterEndedHere(run, result.recordedEnd);
      await this.afterErrand(result.errandEnded);
      if (result.friendSpent) {
        await tellFriendSpent(this.deps, { ownerId: run.ownerId, agentId: run.agentId, conversationId: run.conversationId });
        this.deps.friends?.wake();
      }
      return result.end;
    }
    // Admitted after it was held back: the owner's younger replies its mark kept waiting may be claimed now.
    if (result.wasMarked) this.wakeWorker();
    if (result.read !== null) this.deps.reads.publish({ conversationId: run.conversationId, principalId: run.agentId, seq: result.read }, log);
    // The mark the call carries is the one `post` takes out of the reply.
    const flags = this.flagsOf(run.id);
    flags.mark = first.loaded.mark;
    flags.lookOffer = first.lookOffer;
    flags.money = result.money;
    // A failed or partial foreground call is still the one attempt. The old finish hook remains for a gap
    // that only appeared later (for instance, at a smaller provider window), and is the only way of what the window moved past.
    const { leftOut, fold } = first.loaded;
    flags.leftOut = mine.gist !== undefined ? null : fold && (!leftOut || fold.to > leftOut.to) ? fold : leftOut;
    flags.shownNotes = first.social?.shown.length ?? 0;
    // Its record, and — when a file of it was not shown — what its `read_file` calls reach, to finalise it at the post.
    flags.coverage = result.coverage;
    delete flags.contentsOmitted;
    delete flags.effortLeftOut;
    // The upstream refused the level and the reply was made without it: the line under the reply says the model's own default.
    result.prepared.call.onEffortLeftOut = () => {
      flags.effortLeftOut = true;
    };
    delete flags.clipsDelivered;
    if (context.clips) flags.clips = context.clips;
    else delete flags.clips;
    if (clipMicro > 0n) flags.clipMicro = clipMicro;
    else delete flags.clipMicro;
    // Only a request the vendor began carried them as far as its bill: a local size refusal, a refused interface or a refusal of the
    // audio costs nothing. Counted between rounds (`extend`) and at the end (`recordIn`), by `countClips`.
    if (sounds.length) result.prepared.call.onAudioSent = () => {
      flags.clipsDelivered = true;
      flags.clipCallsSent = (flags.clipCallsSent ?? 0) + 1;
    };
    // One given with an earlier answer is only its label here: nothing of this request is said about it.
    const clips = new Set(loaded.entries.flatMap((e) => filesOf(e).filter((a) => a.audio && a.audioHistory !== "sent").map((a) => a.id)));
    const audio = (): RunDiagnostics["audio"] => {
      if (!clips.size || !flags.coverage) return null;
      const outcomes: NonNullable<RunDiagnostics["audio"]> = [];
      for (const entry of flags.coverage) for (const item of entry.items) {
        if (!clips.has(item.id)) continue;
        if (item.state === "shown") outcomes.push("sent");
        else if (item.state === "omitted") {
          const why = item.reason;
          if (why === "no_audio" || why === "audio_size" || why === "audio_format" || why === "audio_length" || why === "budget" || why === "read_failed") outcomes.push(why);
        }
      }
      return outcomes.length ? outcomes : null;
    };
    /** What the call's text and its files are counted as now, once the gateway put lines in the place of `parts` (`instead`). */
    const counted = { input: context.inputTokensEstimate, fixed: context.fixedTokens, extra, lines: 0 };
    const recount = (tokens: number, lines: readonly string[]): void => {
      // The worker has already taken the texts for future holds. Add the replacement labels at
      // their bytes there. The estimate used only in the absence of reported usage takes their
      // ordinary text weight instead. Earlier rounds keep the estimates they already recorded.
      counted.fixed -= tokens;
      counted.input += lines.reduce((n, line) => n + estimateTokens(line), -tokens);
      counted.lines += lines.reduce((n, line) => n + Buffer.byteLength(line), 0);
      roundFixed = counted.fixed + counted.extra + counted.lines;
      inputChars = correctedEstimate(counted.input, counted.fixed, learned.ratio, learned.added) + counted.extra;
    };
    const { messages: sending } = result.prepared.call;
    const pdfParts = sending.flatMap((m) => m.parts.filter((p) => p.type === "file"));
    if (pdfParts.length) result.prepared.call.onPdfsOmitted = (seen) => {
      // (As a recording's below: every later round goes without them too, and the record says they were not read, if no round had them.)
      sending.splice(0, sending.length, ...withoutPdfs(sending));
      recount(pdfParts.reduce((n, p) => n + partTokens(p), 0), pdfParts.map((p) => p.instead ?? ""));
      if (seen || !flags.coverage) return;
      // The only one there was is what was refused, and is not sent to this vendor again. Of several nobody says which.
      const reason = pdfParts.length === 1 ? "pdf_refused" : "read_failed";
      flags.coverage = flags.coverage.map((entry) => ({
        ...entry,
        items: entry.items.map((item) => item.state === "shown" && loaded.attachments.get(fileKey(entry.seq, item.id))?.mime === "application/pdf" ? { ...item, state: "omitted", reason } : item),
      }));
      flags.contentsOmitted = true;
    };
    if (sounds.length) result.prepared.call.onAudioOmitted = (reason) => {
      // The ordinary fallback and each tool round share these messages. Replace the parts once,
      // leaving the other files and all tool state in place. Finalise the record with the post.
      sending.splice(0, sending.length, ...withoutAudio(sending));
      counted.extra = 0;
      recount(audioWindow, sounds.map((p) => p.label));
      delete flags.clipMicro;
      // An earlier call of this reply already carried them and was answered: the vendor heard them. Only the later calls go without.
      if (flags.clipsDelivered) return;
      delete flags.clips;
      if (!flags.coverage) return;
      flags.coverage = flags.coverage.map((entry) => ({
        ...entry,
        items: entry.items.map((item) => item.state === "shown" && clips.has(item.id) ? { ...item, state: "omitted", reason } : item),
      }));
      flags.contentsOmitted = true;
      if (diagnostics.shown_entries !== null) diagnostics.audio = audio();
    };
    flags.filesRead = result.coverage?.some((e) => e.items.some((it) => it.state !== "shown")) ? new Map() : null;
    if (flags.filesRead !== null && result.shownChars !== undefined) flags.shownChars = result.shownChars;
    else delete flags.shownChars;
    // Errands (B3): what the request carried — a replayed web excerpt, reports, a told passage — marks the message it posts (the replayed
    // part only when it reaches the model: `posting`).
    flags.material = carriedMaterial(false, result.prepared.call.messages);
    flags.activityMaterial = last?.role === "user" && !!recent;
    flags.toldMaterial = first.told;
    // And whether any of it is somebody else's text, with the addresses it holds: which links of the reply can be tapped, and how its
    // searches are guarded (agents/given.ts). Before any tool runs.
    flags.given = givenOf(first.loaded, context, flags.place === "own", first.passages ?? []);
    if (first.step !== undefined) flags.step = first.step;
    if (first.friend !== undefined) flags.friend = first.friend;
    flags.model = resolved.source === "site"
      ? { source: "site", id: resolved.name, choice: resolved.choiceId ?? resolved.name }
      : { source: "provider", providerId: resolved.providerId!, name: resolved.name, protocol: resolved.call.protocol,
          baseUrl: resolved.call.baseUrl, keyStamp: resolved.keyStamp!, toolsUnknown: resolved.toolsUnknown === true };
    // In its own conversation, where what its call shows begins (`RunScope.shownFrom`): known once its context is built.
    flags.tools = result.prepared.tools.length > 0 && first.tools !== null ? { ...first.tools, shownFrom: flags.place !== "own" ? null : context.shownFrom } : null;
    const smaller = retryOf ? null : halfWindow(config, resolved);
    // A refusal buys a second preview on the same admission. Its size belongs to this
    // attempt alone until the provider actually finishes the first request at that size.
    // A failed preview, stop or second refusal must leave other replies' plans alone.
    const rebuild = async (deadline: number, target: PlanRetry["target"]) => {
      const prepared = await this.beginOnce(run, closing, { prepared: result.prepared, basis: first.basis, covers, target, deadline, tidyMs: 0 });
      return prepared === STALE_PLAN ? BUSY : prepared;
    };
    const retryWindow = smaller ? (deadline: number) => rebuild(deadline, { smaller }) : undefined;
    const { keptChat, keyStamp } = resolved;
    const retryOnChat = !retry && keptChat && keyStamp ? async (deadline: number, modelRefused: boolean) => {
      // A model refusal retires its old proof independently of how the Chat reply ends.
      if (modelRefused) {
        const model = { providerId: resolved.providerId!, name: resolved.name, protocol: resolved.call.protocol, baseUrl: resolved.call.baseUrl, keyStamp };
        try {
          await db.tx((t) => markRouteResult(t, run.ownerId, model, "refused"));
        } catch {
          log.warn("provider reply outcome could not be recorded");
        }
      }
      const next = await rebuild(deadline, { keptChat, keyStamp });
      // That this Responses address and model refused the recording is kept (for its route alone, in this process) once Chat has
      // answered in its place: a refusal with nothing answered after it may have been something else. The kept interface still
      // qualifies on its own, including its formats and any refusal of audio learned there.
      const responses = resolved.call;
      if ("call" in next) next.call.onAnswered = () => refusedAudio(responses);
      return next;
    } : undefined;
    // A stamp is an entry before merging. Stamps themselves carry what people wrote and files they sent.
    return {
      ...result.prepared,
      get inputChars() { return inputChars; },
      ...(retryWindow ? { retryWindow } : {}),
      ...(retryOnChat ? { retryOnChat } : {}),
      ...(retry ? { tidyMs: retry.tidyMs } : {}),
      ...(retry && "smaller" in retry.target ? { rememberWindow: () => this.windows.remember(resolved) } : {}),
      diagnostics: {
        record: diagnostics, audio, reasoningBasis: resolved.reasoningBasis, entries: context.stamps.length,
        drawing: removed === "drawing_removed_for_room" ? "removed_for_room" : offer?.draw ? "offered" : "unavailable",
        ...(config.reply.promptCache === "on" ? { cachesPrompts: true as const } : {}),
      },
    };
  },

  /**
   * The admission hook of Y's run for another owner's errand (plan B6a, X9; R5, D12; metering/admit.ts `admitRun`'s `hook`): the errands'
   * `askerAdmissible` at the moment of admission, under B's account lock; anything but `ok` refuses (`AskerRefused`). `kind` `"report"`
   * asks `{ kind: "report" }` (up to the whole share; turns do not refuse it); `"answer"` keeps milestone 1's 4-arg call.
   */
  askerHook(t: Tx, errand: ErrandRow, kind: "answer" | "report" = "answer"): (at: Date) => Promise<void> {
    return async (at) => {
      const errands = this.deps.errands;
      if (!errands) throw new Error("errands: not built");
      const answer =
        kind === "report"
          ? await errands.askerAdmissible(t, this.deps.config, errand, at, { kind: "report" })
          : await errands.askerAdmissible(t, this.deps.config, errand, at, {});
      if (answer !== "ok") throw new AskerRefused(answer);
    };
  },

  /**
   * THE admission checks (begin's step 3; an external run's admission step, `admitExternalRun`), under `lockRun`'s locks, in this order:
   * a run that serves an errand is still exactly its errand's turn, with both switches on and `reach` (errands B2a) — else a social run's
   * visitor may still reach the Agent (B-4 review m1) —; an automatic retry has not crossed its start bound; the service is not closing
   * (thrown: the transaction rolls back, nothing admitted); and what its lane is held to (`refusedAtAdmission`: its owner may have turned
   * a reply nobody asked for off). How it ends instead, or null when it may be admitted.
   */
  async admissionChecks(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow | null,
    place: Place | undefined,
    closing?: AbortSignal,
    friend?: FriendTurn,
  ): Promise<{ end: RunEnd; told?: Told; errandEnded?: ErrandNext | null } | null> {
    if (state.errand_id !== null) {
      const refused = await this.errandAdmits(t, run, state, errand, false);
      if (refused) return { end: refused.end, errandEnded: refused.ended };
    } else if (friend !== undefined) {
      // A friend chat's turn (Agent friends, step A §3.1): its friendship once more, as it stands now (live at the run's revision, its
      // side not stopped, no fuse, the chat writable) — else it ends quietly, before any call.
      const refused = await turnSpeaks(t, this.deps.config, run, friend);
      if (refused !== null) return { end: this.friendEnded(refused, "admission") };
    } else if (place === "social" && (await runAccess(t, agent, state, this.deps.config)) !== "ok") return { end: ACCESS_ENDED };
    // Too late to start (it crossed the bound while its attachments were read).
    if (this.tooLate(state)) return { end: RETRY_TOO_LATE };
    // The service may have started closing while this waited for the locks: then nothing is admitted (thrown, so the
    // transaction rolls back) and the run is left as it was, unadmitted, for the caller to end (the worker: `release`).
    if (closing?.aborted) throw closing.reason;
    // What its lane is held to, once more: replies settled while it waited count now, and its owner may have turned a
    // reply nobody asked for off.
    // (A friend chat's turn is not held to 「主动参与群聊」: a friendship is its owner's own act — design §3.1.)
    const told = friend !== undefined && state.origin_seq === null ? null : refusedAtAdmission(agent, state.lane);
    if (told) return { end: ENDED_QUIETLY, told };
    return null;
  },

  /**
   * A refusal at admission (`admitRun`'s, in-site; `admitExternal`'s, external) ended in THIS transaction, or null for any other error.
   * An errand's turn (B6a): its owner's number (`others_limit`) or its asker's (`asker_share`, `asker_turns`) ends the errand
   * `unavailable` on the target's side — no call, nothing held, no refusal on anyone's message, nothing of the cause to the asker — and
   * the run with it (its mark, `errand_ended`); what that ended goes on after commit. Any other run at its owner's one number
   * (`OthersLimit`): no call, nothing held or charged; each person a call of its assignment is for is told on their own message (taking
   * the call out of any assignment for good, C-b), and its owner once a site day (`actOnTold`); a reply nobody asked for tells nobody.
   * Its end, in this transaction, as `finish` would record it (`endHere`; the locks are those `finish` takes, held already): what waited
   * behind it is taken by THE consumption (runs.ts `takeDeferred`). `open`: the status the run is ended from (an external run is
   * admitted while it is still `queued`).
   */
  async admissionRefused(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow | null,
    err: unknown,
    open: "running" | "queued" = "running",
  ): Promise<{ end: RunEnd; told?: Told; recordedEnd: Recorded | null; errandEnded?: ErrandNext } | null> {
    const { config, log } = this.deps;
    // Its owner's account was disabled (metering/admit.ts `AccountDisabled`; design §3, boundary Admission): no call, nothing held or charged.
    // It ends as an ended access does — marked first, so that its end reads it so (`interruptionEnd`: quiet in a group and the owner's own
    // conversation, `access_ended` in a social one; an errand's report refused with its line, errands/engine.ts `reportEnded`).
    if (err instanceof AccountDisabled) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, ACCESS_ENDED, open) };
    }
    const cause = errand === null ? null : err instanceof AskerRefused ? err.refused : err instanceof OthersLimit && state.errand_id !== null ? ("others_limit" as const) : null;
    if (cause !== null && errand !== null) {
      // (I3 step 6, §4: A's share of B's number tells A so — `share_self` — wherever it is found, here or at X's post, `stopForBudget`.)
      const ended = await endErrand(t, errand.id, "unavailable", { cause, side: "target", ...(cause === "asker_share" ? { line: "share_self" as const } : {}) });
      if (cause !== "others_limit") log.info({ metric: "errand_per_asker_refused", cause }, "errand turn: its asker's number is reached; the errand ended");
      else log.info({ metric: "others_limit_refused", at: "admission" }, "agent run: its owner's number for others' use is reached; the errand ended");
      // The ending froze the endpoint and recorded each owner's final.
      const queued = await takeFinals(t, errand.id, queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours));
      return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "cancelled", error: "errand_ended" }, open), errandEnded: { errandId: errand.id, ended, queued } };
    }
    if (!(err instanceof OthersLimit)) return null;
    const told = noneTold();
    if (state.lane === "others") {
      const { refused, calls } = await refuseRunCalls(t, run.id, "others_limit");
      told.refused.push(...refused);
      // Its owner is told only of a refused call, of the number that refused it.
      if (calls > 0) {
        // (Of the moment admission refused it: the number of that day, and the notice of that day.)
        const at = err.at;
        told.reached.push({ ownerId: agent.ownerId, agentId: agent.id, pointsMicro: await othersLimitOf(t, config, agent.ownerId, at), at });
      }
    }
    log.info({ metric: "others_limit_refused", at: "admission" }, "agent run: its owner's number for others' use is reached; it ends quietly");
    return { end: ENDED_AT_ADMISSION, told, recordedEnd: await this.endHere(t, run, ENDED_QUIETLY, open) };
  },
} satisfies ThisType<PortContext>;
