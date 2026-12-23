// Finishing a run, recording its outcome and charges, and delivering the effects of that transaction.
import { untilAborted } from "../../until-aborted.ts";
import { currentMembership, lockConversation } from "../../conversations/store.ts";
import type { Tx } from "../../db.ts";
import { deliverReminder, remindInSettlement } from "../../metering/reminders.ts";
import { settle } from "../../metering/settle.ts";
import { MESSAGE_TEXT_MAX } from "../../messages/send.ts";
import { siteCallable } from "../../models/resolve.ts";
import { writeDiagnostics, type RunDiagnostics } from "../diagnostics.ts";
import { unkeptPromise } from "../promise.ts";
import { markRouteResult } from "../../providers/store.ts";
import type { WithExternal } from "../external/authority.ts";
import { hubControl } from "../external/contracts.ts";
import { lockStanding } from "../external/kind.ts";
import { settleWaitingRun } from "../external/waiting.ts";
import { closeOfRun, retirePictures } from "../../images/records.ts";
import { timedRunEnded } from "../timers/store.ts";
import { queueConfirmation, turnText } from "../conversation.ts";
import { NOTHING, type Estimated, type RunEnd, type RunTicket, type Usage } from "../runtime/port.ts";
import {
  consumeIdle,
  nextOf,
  othersReachedNotice,
  RUN_COLUMNS,
  followUp,
  scheduleAutoRetry,
  takeDeferred,
  transientFailure,
  withTellable,
  toWireRun,
  type Announced,
  type RunRow,
  type Told,
} from "../runs.ts";
import { lockAgent } from "../store.ts";
import { reportWritten } from "../../errands/store.ts";
import { finishGroupTurn, finishSpeaking } from "../friends/groups.ts";
import type { RunFlags, Recorded } from "./types.ts";
import {
  NotStill,
  HELD_BACK,
  ENDED_AT_ADMISSION,
  countClips,
  keeperTurn,
  type RunState,
  RUN_STATE,
  type RunIdentity,
  RUN_IDENTITY,
  ticketIsRow,
  countRetry,
  quietGreeting,
  quietTimed,
  KEY_COST_AT_END,
  recorded,
  keptAction,
  acted,
} from "./state.ts";
import { errandAfterEnd, lockErrandOf, owedHereSql, lockOwedHere } from "./errands.ts";
import type { PortContext } from "./methods.ts";

export const settlementMethods = {
  /**
   * After commit, what a refusal told (runs.ts `Told`): the notices it appended go to their group; each sender a limit refused a call
   * of is pushed their message again, which now carries the refusal (`Hub.pushRefused`); and each owner whose one number for others'
   * use refused one is told once a site day, in the refused Agent's own conversation (runs.ts `othersReachedNotice`, its own
   * transaction, published once it commits; a failure is logged and tells nobody: the refusals stand).
   */
  actOnTold(told: Told): void {
    if (told.notices.length > 0) this.deps.conversations.publish({ messages: told.notices, conversations: [] }, this.deps.log);
    for (const r of told.refused) this.deps.realtime.pushRefused(r.conversationId, r.senderId, r.seq);
    const owners = new Map(told.reached.map((o) => [o.ownerId, o]));
    for (const owner of owners.values()) {
      void this.deps.db
        .tx((t) => othersReachedNotice(t, this.deps.config, owner))
        .then((notice) => {
          if (notice) this.deps.conversations.publish({ messages: [notice], conversations: [] }, this.deps.log);
        })
        .catch((err: unknown) => this.deps.log.error({ err, ownerId: owner.ownerId }, "the owner's notice that others' use reached their number could not be written"));
    }
  },

  /**
   * One transaction under `lockAgent` on the run's conversation: settles the call (it leaves `running` in the same
   * transaction, so its hold never stops counting before its cost lands) — at no charge when it failed on our side
   * (`busy`: the reply could not be stored) — records how the run ended (`recorded`), tries it again by itself when it failed for
   * a passing reason (runs.ts `scheduleAutoRetry`, which takes the slot first), else takes what waited behind it, in the run's
   * conversation (runs.ts `takeDeferred`: in a group, the halt, the chain budget and the owner's number for others' use met again).
   * Announced after commit — the run's end before the reply queued after it — and the notices deciding it appended are published
   * after the run's end, with whom its refusal tells (`actOnTold`). A run
   * ended elsewhere meanwhile (another instance's recovery, the stale-run sweep, a stop of a run this
   * process was not seen working on) is left as that recorded it, and its owner is told how it stands now, so no
   * "replying" stays shown. A run whose reply was posted is pushed that reply once more, to its owner only, before its
   * end (`Hub.pushChargedReply`): now that the run is charged, the reply carries its `via`. A reply that was posted is
   * told to the reviewer (`noted`), and when its context left out anything (context.ts `leftOut`, kept from `begin` in
   * `RunFlags.leftOut`) the pair's rolling summary is asked to take it in (`summarise`; the job weighs it first).
   * The run's flags are forgotten in any case, also when this throws (a delta still waiting keeps its own).
   */
  async finish(run: RunTicket, end: RunEnd, usage: Usage | null, fallback: Estimated): Promise<void> {
    // An attempt held back at admission ended in `begin`, which told its owner: the run may already be under way again. One
    // refused by its owner's number ended in `begin` too, which announced it.
    if (end === HELD_BACK || end === ENDED_AT_ADMISSION) return;
    const leftOut = this.flags.get(run.id)?.leftOut ?? null;
    // A social conversation is never reviewed or summarised (memory is the owner's own, and what a stranger said never becomes a note).
    // Without flags in this process (a run posted after a restart), its row says so (`Recorded.social`, S1 fix round 2, I1).
    const known = this.flags.get(run.id);
    if (known?.stoppedAtPost && end.status === "done") end = { status: "stopped" };
    const friend = known?.friend !== undefined;
    let result: Recorded | null | undefined;
    try {
      result = await this.record(run, end, usage, fallback, this.now());
    } finally {
      // An interrupted run is silenced here too, whether or not the pause's (or removal's) own call (`interruptRuns`)
      // came first.
      const flags = this.flags.get(run.id);
      if (flags && result?.interrupted) flags.silenced = true;
      this.flags.delete(run.id);
      // (The run is over, however this went: whatever file it wrote that no post took is retired — `retireFiles` never throws.)
      await this.retireFiles(known);
    }
    // A friend chat's turn ended: its owner is free for another of theirs that waited (agents/friends/turns.ts: one of an owner's at a
    // time), so the friends' worker looks now. Nothing for any other run.
    if (friend) this.deps.friends?.wake();
    if (!result) return;
    await this.afterRecorded(run, result, { leftOut, social: known !== undefined ? known.place === "social" : result.social === true });
    // Only this settlement's own commit, never a run we merely announced after somebody else ended it.
    // Settlement has released the Agent and conversation locks. Learning takes the provider lock on its own, and
    // must never turn a posted reply into a failure. Only a completed reply or the gateway's permanent refusal
    // teaches us anything: cancellation, a tool round by itself and a passing failure all leave the route alone.
    const model = known?.model;
    const outcome = end.status === "done" ? "reply" : end.status === "failed" && end.error === "model_refused" ? "refused" : null;
    if (model?.source === "provider" && outcome && result.revision && !result.interrupted) {
      try {
        await this.deps.db.tx((t) => markRouteResult(t, run.ownerId, model, outcome));
      } catch {
        this.deps.log.warn("provider reply outcome could not be recorded");
      }
    }
    if (!known?.diagnostics || !result.revision) return;
    const ending = known.ending;
    // Asked only of a reply that called no tool at all: that is the case the question was measured on (every sample's
    // `tools_used_in_this_reply` was empty), and a reply that did act is a different question nobody has measured.
    if (ending?.posted && (!ending.held || ending.held.followUp === ending.posted.text) &&
      ending.used?.length === 0 && end.status === "done" && result.ended.run.status === "done" &&
      !known.stop && !result.interrupted && result.reply === ending.posted.seq) {
      // Neither the post nor a worker place waits on the optional question. Track it only
      // for an orderly shutdown and for readers waiting for all background work to finish.
      const check = this.afterAnswer(run, ending, ending.posted, ending.used, known.diagnostics, result.revision)
        .catch(() => this.deps.log.warn({ code: "reply_check_failed" }));
      this.checks.add(check);
      if (ending.room !== undefined) this.deps.friends?.checking?.(check);
      void check.then(() => this.checks.delete(check));
    } else void writeDiagnostics(this.deps.db, this.deps.log, run.id, result.revision, known.diagnostics);
  },

  /** Only the visible words go to the judge. Neither reasoning nor a proposal goes out. */
  async beforeCard(flags: RunFlags, text: string, shutdown: AbortSignal, deadline: number) {
    const { db, config, judge, log } = this.deps;
    const { ending, diagnostics } = flags;
    if (!ending?.card || ending.used?.length !== 0 || flags.choice || !diagnostics || !judge || !config.judge) return null;
    const reply = turnText({ text, refs: flags.tools?.refs, stopped: false, truncated: false }, flags.mark);
    if (!reply || Array.from(text).length > MESSAGE_TEXT_MAX) return null;
    // Even a timeout or refusal has used this opportunity. Never ask again after settlement.
    ending.held = {};
    const ms = Math.min(config.judge.timeoutMs, 1000, deadline - Date.now());
    if (ms <= 0 || flags.stop || shutdown.aborted) return null;
    ending.held.checking = new AbortController();
    const signal = AbortSignal.any([shutdown, ending.held.checking.signal, AbortSignal.timeout(ms)]);
    try {
      const check = unkeptPromise({ db, config, judge, log }, { tools: ending.tools, owner: ending.owner, card: ending.card, reply, used: [] },
        signal, () => flags.stop, () => { diagnostics.promise.asked = true; });
      const result = await untilAborted(check, signal);
      if (!result || signal.aborted || flags.stop) return null;
      if (result.repair) {
        if (result.action) ending.held.unkeptAction = reply;
        return reply;
      }
      if (result.action) ending.held.followUp = reply;
      return null;
    } finally {
      delete ending.held.checking;
    }
  },

  /** Only a published answer can earn another turn. Bound the whole optional path,
   * including waiting for a connection and for the day lock. A late reservation can never
   * start a late call, nor can an upstream ignoring its abort start a late turn. */
  async afterAnswer(
    run: RunTicket, ending: NonNullable<RunFlags["ending"]>, posted: { text: string; seq: number }, used: readonly string[],
    record: RunDiagnostics, revision: string,
  ): Promise<void> {
    const { db, config, judge, log } = this.deps;
    const { room } = ending;
    const signal = AbortSignal.timeout(Math.min(config.judge?.timeoutMs ?? 1000, 1000));
    const open = async () => {
      await ending.keeper;
      if (!judge || signal.aborted || !await ending.affordable() || signal.aborted) return false;
      const current = await db.query("select 1 from agent_runs where id = $1 and status = 'done' and not stop_asked and xmin::text = $2", [run.id, revision]);
      if (!current.rowCount || signal.aborted) return false;
      if (ending.held) return ending.held.followUp === posted.text;
      const result = await unkeptPromise({ db, config, judge, log }, {
        tools: ending.tools, owner: ending.owner, card: ending.card, reply: posted.text, used,
      }, signal, () => signal.aborted, () => { record.promise.asked = true; });
      return result?.action;
    };
    const yes = await untilAborted(open(), signal).catch(() => false);
    let next: Announced | null = null;
    if (yes && !signal.aborted) {
      next = await db.tx(async (t) => {
        await lockConversation(t, run.conversationId);
        const agent = await lockAgent(t, run.agentId, run.conversationId);
        // A new line, a Stop or a run already being taken supersedes this offer. Keep the
        // fact nevertheless. No later speaker should copy an action that never took place.
        const current = (await t.query<{ stopped: boolean; newer: boolean }>(
          `select stop_asked as stopped, exists (select 1 from messages where conversation_id = $2
             and seq > $3 and kind in ('text', 'file')) as newer from agent_runs
            where id = $1 and status = 'done' and follow_up_of is null for update`,
          [run.id, run.conversationId, posted.seq],
        )).rows[0];
        if (!current) return null;
        const marked = await t.query(
          `update messages set body = body || '{"unkept":"action"}'::jsonb
            where conversation_id = $1 and seq = $2 and sender_id = $3 and client_txn = $4 and not (body ? 'unkept')`,
          [run.conversationId, posted.seq, run.agentId, run.id],
        );
        if (!marked.rowCount || current.stopped || current.newer) return null;
        const made = room === undefined
          ? await followUp(t, run.id, agent, run.conversationId, config)
          : await finishSpeaking(t, config, run, room, posted.seq);
        if (!made) return null;
        await t.query("update agent_runs set follow_up_of = $2 where id = $1", [made.run.id, run.id]);
        record.promise.followed_up = true;
        await writeDiagnostics(t, log, run.id, revision, record);
        return made;
      });
    }
    if (next) {
      this.announce(next);
      return;
    }
    await writeDiagnostics(db, log, run.id, revision, record);
  },

  /**
   * An Agent can hand over a file (design 2026-12-10): the files a run's `send_file` calls stored (`RunFlags.files`, `spareFiles`), at
   * its end — each still unlinked (its reply was never posted: stopped before a post, failed, refused, or posted without it) is retired
   * now through the blob journal, as a discarded picture is (images/records.ts `retirePictures` → attachments/store.ts `retireOrphan`,
   * which passes over a row a message carries: a posted file is untouched). Until then, and if this process dies first, such a row is
   * an ordinary unsent upload: nobody can fetch a file no message carries (`findDownloadable` joins its message; no listing shows an
   * unlinked row), and the attachment sweep retires it (attachments/sweeper.ts). Never throws; logs an attachment's id at most.
   */
  async retireFiles(flags: Pick<RunFlags, "files" | "spareFiles"> | undefined): Promise<void> {
    const ids = [...(flags?.files ?? []), ...(flags?.spareFiles ?? [])].map((f) => f.id);
    if (ids.length > 0) await retirePictures(this.deps, ids, this.deps.log);
  },

  /** What `finish` does once the run's end (`recordIn`) has committed: its pushes, the next reply's announcement, memory, a reminder. */
  async afterRecorded(run: RunTicket, result: Recorded, { leftOut, social }: { leftOut: { to: number } | null; social: boolean }): Promise<void> {
    if (result.retire.length > 0) await retirePictures(this.deps, result.retire, this.deps.log);
    if (result.reply !== null) this.deps.realtime.pushChargedReply(run.conversationId, run.ownerId, result.reply);
    countRetry(this.deps.log, result.retried);
    // Tried again by the system: the failure is announced to nobody — its owner is told of the queued retry alone (its slot
    // reads queued, never an error that then goes), and the other members of a group, told it is replying, nothing.
    if (result.retried !== null && "retry" in result.retried) this.deps.realtime.pushRunToOwner(run.conversationId, result.retried.retry.run);
    else this.announce(result.ended);
    // A reply stands: the conversation may have something to remember (the reviewer never throws and reads for itself), and
    // what its context left out may be folded into the pair's rolling summary. An acknowledgement alone is nothing to
    // remember (memory/review.ts `UNSPOKEN`).
    if (result.reply !== null && !social) {
      this.deps.memory?.noted(run.agentId, run.conversationId);
      if (leftOut !== null) this.deps.memory?.summarise(run.agentId, run.conversationId, leftOut.to, run.id);
    }
    // Errands: what its end queued or ended goes through the errands' one door (B2b), before the next reply.
    await this.afterErrand(result.errand);
    if (result.next.run) this.announce(result.next.run);
    if (result.timed) this.deps.timers?.changed(run.conversationId);
    // A notice deciding the next reply appended (a chain budget spent), and whom a refusal of it tells (the owner's number for others'
    // use reached): after the run's end.
    this.actOnTold(result.next);
    // A reminder about money its settlement found due (metering/reminders.ts): its whisper made now, after commit, with
    // the whisper's own locks; should this fail, the periodic sweep makes it.
    if (result.reminder !== null) {
      try {
        const reminded = await deliverReminder(this.deps.db, this.deps.config, result.reminder);
        if (reminded) {
          this.deps.log.info({ metric: reminded.metric }, "a reminder about money was made for its owner");
          if (reminded.whisper) this.deps.realtime.pushWhisper(reminded.whisper);
        }
      } catch (err) {
        this.deps.log.error({ err, runId: run.id }, "agent run: its owner's reminder about money could not be made now; the periodic sweep makes it");
      }
    }
  },

  /** `finish`'s transaction: what to announce once it has committed, or null for a run that no longer exists. */
  record(run: RunTicket, end: RunEnd, usage: Usage | null, fallback: Estimated, now: Date) {
    return this.deps.db.tx((t) => this.recordIn(t, run, end, usage, fallback, now));
  },

  /**
   * The run's end, in transaction `t` (`finish`'s own, or the admission's that refused it, `ENDED_AT_ADMISSION`): settled, recorded,
   * tried again or the calls that waited taken (THE consumption, runs.ts `takeDeferred`), under the locks `finish` takes.
   */
  /**
   * `begin` ends the run in its own transaction (`ENDED_AT_ADMISSION`, which `finish` then leaves alone): recorded as `finish` would
   * record `end` (the locks are those `finish` takes, held already), and what waited behind it taken by THE consumption (runs.ts
   * `takeDeferred`) — so a process that dies right after leaves no running row for recovery to answer or retry (T2 fix 1, F7a: every
   * call refused as it begins; its owner's number reached at admission).
   */
  endHere(t: Tx, run: RunTicket, end: RunEnd, open: "running" | "queued" = "running"): Promise<Recorded | null> {
    return this.recordIn(t, run, end, null, NOTHING, this.now(), open);
  },

  /** What `finish` does after its transaction for a run `begin` ended in its own (`endHere`): announced, its flags gone. */
  async afterEndedHere(run: RunTicket, recorded: Recorded | null): Promise<void> {
    const flags = this.flags.get(run.id);
    this.flags.delete(run.id);
    if (!recorded) return;
    await this.afterRecorded(run, recorded, { leftOut: flags?.leftOut ?? null, social: flags !== undefined ? flags.place === "social" : recorded.social === true });
    if (flags?.diagnostics && recorded.revision) void writeDiagnostics(this.deps.db, this.deps.log, run.id, recorded.revision, flags.diagnostics);
  },

  /**
   * (Review 2026-12-07 #24) 停止 of a RUNNING external run, after runs.ts `stopRun` kept the stop in its row: the in-site worker never
   * holds such a run, so there is nobody to read the flag — the run is ended `stopped` here, under the end's own locks (never "lost":
   * no failure line, nothing tried again), and its product is told to stop on its socket (`run.cancel {stopped}`, when a hub is wired
   * and the socket is this process's; elsewhere its next renewal or result is answered stale). Null when `runId` is no external run
   * (the caller goes on as for any run); false when it was no longer running.
   */
  async stopExternalRun(runId: string): Promise<boolean | null> {
    const { rows } = await this.deps.db.query<{ agent_id: string; owner_id: string; conversation_id: string }>(
      "select agent_id, owner_id, conversation_id from agent_runs where id = $1 and producer = 'external' and purpose = 'reply'",
      [runId],
    );
    const r = rows[0];
    if (!r) return null;
    // Told first: the row still names its offer whatever the end writes.
    hubControl()?.cancel(runId, "stopped");
    return this.endExternalRun({ id: runId, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id }, { status: "stopped" }, "running");
  },

  /**
   * (S2) THE END of an external run outside its admission — S2's hub (a result posted, a failure reported) and sweep (a stored outcome at
   * its deadline, a lease lost) — as `finish` ends any run: `recordIn` in ONE transaction under `finish`'s locks (the run's conversation and
   * the Agent's row, the errand's, the run's `for update`, the account's at settlement), ended from `from`. `still`, when given, is asked
   * right after the run's row is locked (a deadline re-read, the clock read after the lock; the hub's fence): false leaves the run as it is,
   * nothing written. `then` runs next in that transaction (the sweep: a key run's calls become one 留言), then its 留言 are settled
   * (`settleWaitingRun`, as every external end). After commit, as `finish`: announced, what waited taken, memory for a posted reply.
   * True when ended here; false when it was not `from` any more or `still` said no.
   */
  async endExternalRun(run: RunTicket, end: RunEnd, from: "queued" | "running", still?: (t: Tx) => Promise<boolean>, then?: (t: Tx) => Promise<void>): Promise<boolean> {
    let reached = false;
    const recorded = await this.deps.db
      .tx(async (t) => {
        const ended = await this.recordIn(
          t,
          run,
          end,
          null,
          NOTHING,
          this.now(),
          from,
          async (u) => {
            reached = true;
            if (still && !(await still(u))) throw new NotStill();
            return true;
          },
          { external: true },
        );
        if (!reached) return null;
        if (then) await then(t);
        await settleWaitingRun(t, run.id);
        return ended;
      })
      .catch((err: unknown) => {
        if (err instanceof NotStill) {
          reached = false;
          return null;
        }
        throw err;
      });
    if (!reached) return false;
    if (recorded) await this.afterRecorded(run, recorded, { leftOut: null, social: recorded.social === true });
    return true;
  },

  /**
   * `open`: the status the run is ended from — `running` (every in-site end), or `queued` (an external run refused at its admission step).
   * `still` / `ext` (S2, external paths only): locks standing (`xa`, `xc` `for share`) before the errand and run, validates the row's
   * producer and ticket (`ticketIsRow`, K4) before any settlement, and asks `still` once the row is found `open`; in-site, neither is
   * passed — no statement or column changed.
   */
  async recordIn(
    t: Tx,
    run: RunTicket,
    end: RunEnd,
    usage: Usage | null,
    fallback: Estimated,
    now: Date,
    open: "running" | "queued" = "running",
    still?: (t: Tx) => Promise<boolean>,
    ext?: { external: true; standingHeld?: boolean; owesHeld?: boolean; skipDeferred?: boolean },
  ): Promise<Recorded | null> {

    const { config } = this.deps;
    const external = ext?.external === true;
    {
      const agent = await lockAgent(t, run.agentId, run.conversationId, (config as WithExternal).external?.standingSql);
      if (external && !ext?.standingHeld) await lockStanding(t, agent.id);
      // A run that serves an errand: the errand's row before the run's (L2). The reply that asked (`ask_agent`): what an errand owes of
      // its Agent here, before the run's (and the account's, which settlement takes), taken at its end below. Any other run: nothing.
      // (R1 fix round 2, finding 10: once reports go by obligation, an errand run's whole thread first, `lockThread`.)
      if (config.errands.enabled) await this.lockThread(t, run);
      const errand = external ? await lockErrandOf(t, run.id) : await this.errandOf(t, run);
      // (Fix round 2, ruling 5: an errand run's end locks them too, before its run and the account, for the engine's `takeOwed`.)
      const owes =
        ext?.owesHeld !== undefined
          ? ext.owesHeld
          : (errand !== null || (!external && this.flags.get(run.id)?.asked === true)) && config.errands.enabled
            ? await lockOwedHere(t, run.agentId, run.conversationId)
            : false;
      const state = await t.query<RunState & Partial<RunIdentity>>(`select ${RUN_STATE}${external ? RUN_IDENTITY : ""} from agent_runs where id = $1 for update`, [run.id]);
      if (state.rows[0]) {
        if (external) ticketIsRow(run, agent, state.rows[0] as RunIdentity);
        else this.sameErrand(run, state.rows[0]);
      }
      if (state.rows[0]?.status !== open) {
        const current = await t.query<RunRow>(`select ${RUN_COLUMNS} from agent_runs r where r.id = $1`, [run.id]);
        if (!current.rows[0]) return null;
        await withTellable(t, current.rows, config.whispers.elsewhereTtlHours);
        const ended: Announced = { ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(current.rows[0], undefined, { social: state.rows[0]?.social === true, external }) };
        return { ended, next: nextOf(null), interrupted: false, reply: null, reminder: null, retried: null, errand: null, retire: [] };

      }
      if (still) await still(t);
      // Its reply (its acknowledgement, if it posted one, is not: `ack:<run id>`).
      const said = await t.query<{ seq: string; confirmed: number | null }>(
        `select m.seq::text, p.base_persona_version + 1 as confirmed from messages m
           left join persona_proposals p on p.message_id = m.id and p.agent_id = m.sender_id and p.status = 'confirmed'
          where m.conversation_id = $1 and m.sender_id = $2 and m.client_txn = $3`,
        [run.conversationId, run.agentId, run.id],
      );
      const reply = said.rows[0];
      // An external report run whose report row already committed stands as `done`, never `agent_lost` (as `recoverRun` treats reports).
      const reported = external && reply === undefined && errand !== null && state.rows[0].errand_step === "report" && state.rows[0].errand_report !== null && (await reportWritten(t, run.id));
      const posted = reply !== undefined || reported;
      // A refused post of a run in a group whose Agent is no longer a member there ends `agent_removed` (looked up only
      // for a refusal nothing else explains).
      const refused = !posted && state.rows[0].interrupted === null && end.status === "cancelled" && end.error === undefined;
      // (Never in a social conversation: its refusals are the run's own marks, `access_ended` and the rest.)
      const removed = refused && run.conversationId !== agent.conversationId && (external ? !state.rows[0].social : this.flags.get(run.id)?.place !== "social") && !(await currentMembership(t, run.conversationId, agent.id));
      const final = recorded(refused && state.rows[0].stop_asked ? { status: "stopped" } : end,
        { posted, interrupted: state.rows[0].interrupted, social: state.rows[0].social, agent, removed });
      const ours = final.status === "failed" && final.error === "busy";
      // An automatic run — a greeting (either kind) or a confirmation's reply: nobody asked for it — of which NOTHING reached its owner
      // charges its owner nothing (fix round, review #1): no message, nothing streamed (`progressed`: its first text or thinking), and an
      // end its owner did not cause — a failure after the upstream reported usage, a model that returned nothing. Its usage is recorded,
      // the whole cost forgiven, its hold released. What streamed was seen live in the Agent's own conversation, and a pause, a delete or a
      // stop is its owner's choice: settled as any reply (security review S2, finding 1: else stream, pause before the post, repeat).
      const s = state.rows[0];
      // Version 8 counts a dispatch even when the tool refused. It cannot decide the history
      // mark. Only a result whose first write failed still needs that write here.
      if (s.follow_up_of) {
        const flags = this.flags.get(run.id);
        if (flags?.following?.pending) await keptAction(t, s.follow_up_of, run.conversationId, run.agentId);
        if (flags?.diagnostics?.promise.acted) await acted(t, s.follow_up_of);
      }
      // A refusal at admission comes here too, sometimes before friendPlan even ran. Read the turn from the run itself.
      // The conversation, Agent and run are ours, then the group row before settlement takes the account.
      // Only the keeper can queue another turn. The guard's redraft, if any, already has its own due time.
      if (!posted && keeperTurn(s)) await finishGroupTurn(t, run);
      const undelivered = (s.greets || s.confirms) && reply === undefined && !s.progressed && s.interrupted === null && (final.status === "failed" || final.status === "cancelled");
      // Pictures in chat (design 2026-12-07 §5): a run that is over holds no reservation — whatever record of it is still open is closed
      // here, under its locks and BEFORE it is settled (a picture its post captured is not open; one stored that no post took is
      // discarded, its file retired once this has committed). One statement, only while the ledger is read.
      const retire = this.ledger ? await closeOfRun(t, run.id) : [];
      // On its owner's own key, what its calls carried of a clip somebody else sent and has not been counted yet (`countClips`).
      const runFlags = this.flags.get(run.id);
      if (!external) await countClips(t, run.id, runFlags);
      // A reply that was writing a file for its owner and ended — stopped, out of time, its last round lost — with nothing of it reaching
      // them (no message, nothing streamed to them live: `streamed`, not `progressed`, which a tool round sets too): charges nothing. What it
      // wrote went into a file nobody got. (Anything streamed was seen live, and is settled as any reply: S2.)
      const fileUndelivered = runFlags?.sendingFile === true && runFlags.streamed !== true && reply === undefined && (final.status === "failed" || final.status === "cancelled" || final.status === "stopped");
      // A stop before any drawing, words or file reached the owner also releases the
      // cost of the model round that requested the picture. Capture pays only for a posted picture.
      const stoppedDrawing = final.status === "stopped" && runFlags?.drawing !== undefined && !runFlags.streamed && reply === undefined;
      const settled = await settle(t, config, run.id, usage, fallback, final.status, now, { forgiveAll: ours || undelivered || fileUndelivered || stoppedDrawing, log: this.deps.log });
      // In the same transaction, under the account lock settlement took: the reminder about money it calls for, if any,
      // recorded (its whisper is made after commit, `finish`) — for the Agent's own conversation, or, its Agent deleted,
      // the conversation of the Agent its owner used last.
      const reminder = await remindInSettlement(t, config, run.ownerId, settled, now, agent.deleted ? null : agent.id);
      // A new Agent's hello that could not be made is no failure its owner is shown; a set-up greeting's is (`quietGreeting`).
      const kept = quietGreeting(final, state.rows[0], agent);
      // (A timer's reply that came to nothing: its timer remembers why — its owner's page says so; the members of a group are told nothing.
      // One that came, a retry's: that is forgotten.)
      if (s.triggered_by === "timed" && (reply !== undefined || final.status === "failed" || quietTimed(final, s))) {
        await timedRunEnded(t, run.id, reply !== undefined ? "posted" : quietTimed(final, s) ? "points" : "failed");
      }
      const error = kept.status === "failed" || kept.status === "cancelled" ? (kept.error ?? null) : null;
      const resetsAt = kept.status === "failed" && kept.resetsAt !== undefined ? kept.resetsAt : null;
      // Fix round 2, ruling 5: any other reply's end, while errands are on, learns in this statement it makes anyway whether its
      // Agent's opening (or rewrite) is owed in this conversation — the notes pass finished while this reply held the slot — and then
      // takes it (`errandAfterEnd`), before what waited. Nothing owed: no statement more; errands off: the statement is as it was.
      const askOwed = config.errands.enabled && errand === null && !owes;
      // (External only, `KEY_COST_AT_END`: a key launch that ends with no cost reported counts its budget. In-site: the statement as it was.)
      const updated = await t.query<RunRow & { revision: string; owes_here?: boolean }>(
        `update agent_runs as r set status = $2, error = $3, resets_at = $4, finished_at = now()${external ? KEY_COST_AT_END : ""} where r.id = $1 returning ${RUN_COLUMNS}, r.xmin::text as revision${askOwed ? `, ${owedHereSql}` : ""}`,
        [run.id, kept.status, error, resetsAt],
      );
      const owedHere = owes || updated.rows[0]?.owes_here === true;
      await withTellable(t, updated.rows, config.whispers.elsewhereTtlHours);
      const ended: Announced = { ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(updated.rows[0]!, undefined, { social: s.social, external }) };
      // Failed for a passing reason: the system tries it again by itself (runs.ts `scheduleAutoRetry`), the retry keeping its
      // assignment and taking the slot BEFORE anything that waits behind it (never one its owner asked to stop). Otherwise, THE
      // consumption takes what waited (runs.ts `takeDeferred`), in this same transaction.
      const model = runFlags?.model;
      const refusal = final.status === "failed" && final.upstreamProgress === false &&
        (final.error === "provider_rejected" || final.error === "provider_unpaid" || final.error === "model_refused");
      const nextModel = (transientFailure(final) || refusal) &&
        !s.progressed && !s.stop_asked && model?.source === "site" && agent.model?.source === "site" && agent.model.id === model.choice
        ? siteCallable(config, model.choice)?.site : undefined;
      const changed = nextModel !== undefined && model?.source === "site" && nextModel.id !== model.id;
      const retryEnd = changed && final.status === "failed" ? { ...final, transient: true as const } : final;
      const retried = transientFailure(retryEnd) && !s.follow_up_of && !keeperTurn(s) && !s.stop_asked
        ? await scheduleAutoRetry(t, run.id, agent, run.conversationId, now, config, changed) : null;
      // Errands (B2b): the engine for a run that serves one; for any run, what an errand owes of the Agent here, before what waited.
      const errandNext = retried !== null && "retry" in retried ? null : await errandAfterEnd(t, config, run, state.rows[0], errand, retryEnd, owedHere);
      const next = (retried !== null && "retry" in retried) || ext?.skipDeferred ? nextOf(null) : await takeDeferred(t, agent, run.conversationId, Number(state.rows[0].covers_seq ?? 0), config);
      // The card was already visible while this run still held the slot. A waiting owner message goes first.
      if (!next.run && !ext?.skipDeferred && reply?.confirmed === agent.personaVersion) {
        next.run = await queueConfirmation(t, agent, config);
      }
      return {
        ended,
        next,
        revision: updated.rows[0]!.revision,
        interrupted: state.rows[0].interrupted !== null,
        reply: reply ? Number(reply.seq) : null,
        retried,
        reminder,
        errand: errandNext,
        social: state.rows[0].social,
        retire,
        ...(s.triggered_by === "timed" ? { timed: true as const } : {}),
      };
    }
  },

  /**
   * The calls left waiting on `pairs` with nothing active there (runs.ts `consumeIdle`: after an ending made outside the
   * conversation's lock order — an ending of access in a group, the operator's disable, group-leave.ts `announceEnded` — and by the
   * stale-run sweep, for one whose process died between that ending and this): each pair in a transaction of its own, the reply
   * queued announced and whom deciding it tells told. A pair that fails is logged and left for the next sweep.
   */
  async consumeIdle(pairs: ReadonlyArray<{ agentId: string; conversationId: string }>): Promise<number> {
    let queued = 0;
    for (const pair of pairs) {
      try {
        const next = await this.deps.db.tx((t) => consumeIdle(t, pair.agentId, pair.conversationId, this.deps.config));
        if (next === null) continue;
        if (next.run) {
          queued++;
          this.announce(next.run);
        }
        this.actOnTold(next);
      } catch (err) {
        this.deps.log.error({ err, agentId: pair.agentId, conversationId: pair.conversationId }, "agent run: the calls waiting for an Agent could not be taken now; the next sweep tries again");
      }
    }
    return queued;
  },
} satisfies ThisType<PortContext>;
