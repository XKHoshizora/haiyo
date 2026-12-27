// Claiming and releasing runs, locking the run behind a ticket and checking for a stop.
import { siteDay } from "../../accounts/store.ts";
import type { Tx } from "../../db.ts";
import { classSql, olderMarkSql } from "../../metering/admit.ts";
import { costsNothing } from "../../metering/prices.ts";
import { siteNumber } from "../../site-numbers.ts";
import { retirePictures } from "../../images/records.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import { dropWaiting, lockActiveRuns, AUTO_RETRY_WINDOW_MS, RUN_COLUMNS, toWireRun, type RunRow } from "../runs.ts";
import type { AgentRow } from "../store.ts";
import { clampForbidsSql, clampParams, queueClamp } from "../../errands/basis.ts";
import { endCancelled, type CancelledRun } from "../../errands/engine.ts";
import { endOrHalt } from "../../errands/store.ts";
import type { ErrandRow } from "../../errands/types.ts";
import type { ErrandNext, Recovered } from "./types.ts";
import { type RunState, interruptionEnd, countRetry, freshFlags } from "./state.ts";
import { lockErrandOf, lockThreadOf } from "./errands.ts";
import { endClampedQueued, recoverRun } from "./recovery.ts";
import type { PortContext } from "./methods.ts";

export const queueMethods = {
  /**
   * Ends every queued reply in a social conversation `cancelled`, `access_ended` (the switch is off), and tells each one's owner; and
   * drops every call waiting there (nothing answers an old message when the switch comes back on). One transaction, its run rows locked
   * first in ascending run id (runs.ts `lockActiveRuns`: the one order of every write of several active runs; T2 fix 2, R3), so a
   * disable or an ending of access locking some of the same rows never waits on it in a circle. It needs no Agent's row.
   */
  async endQueuedSocial(): Promise<void> {
    const queuedSocial = "r.purpose = 'reply' and r.status = 'queued' and exists (select 1 from conversations c where c.id = r.conversation_id and c.type = 'agent_social')";
    const waitingSocial = "exists (select 1 from conversations c where c.id = r.conversation_id and c.type = 'agent_social')";
    // Nothing to end (what nearly every claim finds while the switch is off): one statement, no transaction, no lock (T2 fix 3, S2).
    // (Fix round 4, item 7: the same statement says whether a queued run there serves an errand — `errand`: only then are errands read.)
    const { rows: found } = await this.deps.db.query<{ found: boolean; errand: boolean }>(
      `select exists (select 1 from agent_runs r where ${queuedSocial}) or exists (select 1 from deferred_calls r where ${waitingSocial}) as found,
              exists (select 1 from agent_runs r where ${queuedSocial} and r.errand_id is not null) as errand`,
    );
    if (found[0]?.found !== true) return;
    const withErrands = found[0].errand === true;
    const participant = "x.id = r.errand_id and r.agent_id in (x.initiator_id, x.target_id)";
    const { rows, errands } = await this.deps.db.tx(async (t) => {
      // Errands (fix round 1, ruling f): an errand whose run is queued here cannot go on with the switch off — it ends `unavailable`
      // (`switch`) in this transaction, its rows locked before any run row (L2), so the run's cancelling is that ending's one outcome.
      // Fix round 2, ruling 5: with errands off too, and only an errand that a queued run of one of ITS Agents names — a run's `errand_id`
      // alone is trusted by nothing (a run of an errand its Agent is no party to changes nothing). Fix round 4, item 7: only when a queued
      // run here serves an errand (`withErrands`): cancelling ordinary social replies makes no errand statement and takes no errand's lock,
      // with either switch, and an errand run queued after that look is left queued below (never cancelled without its errand's outcome)
      // for the next claim's cleanup.
      const errandIds = !withErrands
        ? []
        : (
            await t.query<{ id: string }>(
              `select e.id from errands e
                where e.id in (select r.errand_id from agent_runs r join errands x on ${participant} where ${queuedSocial})
                order by e.id for no key update of e`,
            )
          ).rows.map((e) => e.id);
      // The run rows first, then the calls waiting behind them (the lock order, as a disable takes them: T2 fix 3, S2).
      const ids = await lockActiveRuns(t, queuedSocial, []);
      const errands: ErrandNext[] = [];
      const settled: string[] = [];
      for (const id of errandIds) {
        // (I3-4, design v3: the cleanup holds errand and run rows, not S's — lifted, an open errand is halted and ended after commit.)
        const ended = await endOrHalt(t, id, "unavailable", { cause: "switch" });
        if (ended !== null) errands.push({ errandId: id, ended });
        else settled.push(id);
      }
      // Fix round 4, item 6: an errand no longer live (`done`, its thread settled) is not ended — but a queued report of it cancelled here
      // still gets its one outcome: X's `final` the `done` line, its marker cleared (the engine's rule for a report that will not be
      // written, `endCancelled`, as a pause gives it). Read only when such an errand is here: ordinary work pays nothing.
      if (settled.length > 0) {
        // (R1 fix round 2: once reports go by obligation, X's report ticket cancelled here is recorded refused from the run — its id read.)
        const cancelling = await t.query<CancelledRun>(
          `select r.id, r.agent_id, r.errand_id, r.errand_step, r.errand_report from agent_runs r where r.id = any($1::uuid[]) and r.errand_id = any($2::uuid[]) and r.status = 'queued'`,
          [ids, settled],
        );
        await endCancelled(t, cancelling.rows, "switch", { withSide: false });
        for (const id of new Set(cancelling.rows.map((c) => c.errand_id!))) errands.push({ errandId: id });
      }
      // The run's own social conversation qualifies it for cancellation. Only a participant's run needs
      // its errand locked first. A participant that arrived after the lookup waits for the next pass.
      const foreign = withErrands ? ` or not exists (select 1 from errands x where ${participant})` : "";
      const ended = await t.query<RunRow & { owner_id: string; conversation_id: string }>(
        `update agent_runs r set status = 'cancelled', error = 'access_ended', finished_at = now() where r.id = any($1::uuid[]) and r.status = 'queued'
            and (r.errand_id is null or r.errand_id = any($2::uuid[])${foreign})
          returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id`,
        [ids, errandIds],
      );
      await dropWaiting(t, waitingSocial, []);
      return { rows: ended.rows, errands };
    });
    for (const row of rows) this.announce({ ownerId: row.owner_id, conversationId: row.conversation_id, run: toWireRun(row) });
    for (const next of errands) await this.afterErrand(next);
  },

  /**
   * S0b fix round 2, item A: every queued errand ticket the clamp forbids (`endClampedQueued`) ended before the claim — its end (never a
   * start) told to its owner, what its errand's end did handed to the errands' door, and whom deciding what waited behind it tells, told.
   */
  async endClampedQueued(): Promise<void> {
    for (const done of await endClampedQueued(this.deps.db, this.deps.config, this.deps.log)) {
      for (const a of done.runs) this.announce(a);
      await this.afterErrand(done.errand);
      this.actOnTold(done.told);
    }
  },

  /**
   * `AgentPort.claimNext`. A reply held back at admission (`HELD_BACK`; its mark `held_back_by`, `held_back_on`, kept until
   * it is admitted) waits while every call it was held back behind is still running. Until it is admitted — queued, or
   * claimed again and not admitted yet — the owner's younger replies whose class shares a pot with its class wait behind
   * it (first come, first served per payer and pot, so a reply with a large hold is not passed for ever by smaller ones):
   * every site reply behind a free-tier one; a paid one behind a paid one, while a free-tier one goes on to admission,
   * which starts it only on the allowance alone (review I1); a free-tier one behind an old code's mark on the allowance;
   * a reply on the owner's own provider key does not, nor does the owner's own reply (lane `own`)
   * behind one someone else called for, which the others' lanes may keep queued. A queued reply's class is admission's own
   * rule (metering/admit.ts `classSql`) on what its owner has now, read here. Each claim starts the
   * run's flags afresh. A first claim is announced (`announce`) and its wait logged (`run_wait_ms`, once per reply); a
   * reply claimed again after it was held back is told to its owner alone — the other members of a group, who were told it
   * is replying, are told nothing more. An external Agent's run (`producer` `external`, migration 103: its owner's product produces the
   * reply) is never claimed: its admission step is `admitExternalRun`, its delivery the External hub's (S2) — and, running, it takes none
   * of the site's slots (its product's are its own, §4.4: S1 fix round 1, I8), so the owner's running counts here are of site runs.
   */
  async claimNext(): Promise<RunTicket | null> {
    const { config } = this.deps;
    // The site's Agent social switch is off: a queued run in a social conversation is not claimed (the claim's own filter, `$8`, holds
    // even for one queued after this statement); it ends `access_ended`, announced to its owner, and nothing answers an old message
    // when the switch comes back on (M5, M18).
    if (!config.social.enabled) await this.endQueuedSocial();
    // A queued ticket can exceed the current turn cap if the operator lowered it after queueing.
    const clamp = config.errands.enabled ? clampParams(queueClamp(config.errands.turnsPerSide)) : null;
    if (clamp !== null) await this.endClampedQueued();
    // A wallet mark may predate a change to zero. An others-limit wait alone has no wallet class and still applies.
    const waiting = (r: string) =>
      `(${r}.held_back_by is not null
        and (${r}.held_back_on is null or not exists (
          select 1 from agents a where a.principal_id = ${r}.agent_id and a.model_source = 'site' and a.site_model_id = any($9::text[])))
        and (select count(*) from agent_runs b where b.id = any(${r}.held_back_by) and b.status = 'running') = cardinality(${r}.held_back_by))`;
    // The class the queued reply q would be admitted on now: admission's own rule (metering/admit.ts `classSql`, the one
    // definition) — `free` (the allowance, then the balance) or `balance` — null on a provider's model, on a model the
    // site no longer offers, or with nothing left (it will be refused).
    const cols = { freeTier: "qa.site_model_id = any($4::text[])", freeLeft: "$5::bigint - m.used", balance: "m.balance" };
    const classOfQ = `(
      select case
               when qa.model_source is distinct from 'site' or not (qa.site_model_id = any($3::text[])) then null
               else ${classSql(cols)}
             end
        from agents qa,
             (select coalesce((select u.used_micro from free_usage u where u.owner_id = q.owner_id and u.day = $6::date), 0) as used,
                     coalesce((select a.balance_micro from accounts a where a.principal_id = q.owner_id), 0) as balance) m
       where qa.principal_id = q.agent_id)`;
    // Whose turn q waits for (review I1): a free-tier reply's mark (`any`, both pots) holds back every site reply; a paid
    // one's (`balance`) holds back paid replies only — a free-tier reply goes on to admission, which starts it only on the
    // allowance alone, so the balance stays the waiting paid reply's (metering/admit.ts); an old code's `free` mark holds
    // back free-tier replies only.
    const sharesWithQ = `(o.held_back_on = ${classOfQ} or (o.held_back_on = 'any' and ${classOfQ} is not null))`;
    const today = siteDay(new Date(), config.siteTimezone);
    const { rows } = await this.deps.db.query<RunRow & { agent_id: string; owner_id: string; conversation_id: string; lane: string; wait_ms: number; again: boolean; auto_attempt: number; errand_id: string | null }>(
      `with next as (
         select q.id from agent_runs q
          where q.status = 'queued' and q.purpose = 'reply' and q.producer = 'site'
            and (q.not_before is null or q.not_before <= $7::timestamptz)
            and ($8::boolean or not exists (select 1 from conversations sc where sc.id = q.conversation_id and sc.type = 'agent_social'))
            and (select count(*) from agent_runs x where x.owner_id = q.owner_id and x.status = 'running' and x.producer = 'site') < $1
            and (q.lane = 'own'
              or (select count(*) from agent_runs x where x.owner_id = q.owner_id and x.status = 'running' and x.lane <> 'own' and x.producer = 'site') < $2)
            and not ${waiting("q")}
            and not exists (select 1 from agent_runs o where ${olderMarkSql("o", "q")} and ${sharesWithQ})${clamp !== null ? `
            and not ${clampForbidsSql("q", "$10::int")}` : ""}
          order by q.created_at, q.id
          limit 1
          for update of q skip locked
       )
       update agent_runs as r set status = 'running', started_at = now() from next where r.id = next.id
       returning ${RUN_COLUMNS}, r.agent_id, r.owner_id, r.conversation_id, r.lane, r.held_back_by is not null as again, r.errand_id,
                 (extract(epoch from (r.started_at - r.created_at)) * 1000)::int as wait_ms`,
      [
        config.agentMaxConcurrentRuns,
        config.agentMaxConcurrentOthersRuns,
        config.siteModels.filter((m) => !costsNothing(m)).map((m) => m.id),
        config.siteModels.filter((m) => m.tier === "free").map((m) => m.id),
        // Today's free allowance (每日额度: the back office's, else the deployment's) for the day the same statement counts in.
        siteNumber(config, "freeDaily", today).toString(),
        today,
        this.now(),
        config.social.enabled,
        config.siteModels.filter(costsNothing).map((m) => m.id),
        ...(clamp ?? []),
      ],
    );
    const row = rows[0];
    if (!row) return null;
    const run: RunTicket = { id: row.id, agentId: row.agent_id, ownerId: row.owner_id, conversationId: row.conversation_id };
    // Whether it serves an errand, as its row said in this same statement (no statement of its own: fix round 1, ruling a).
    // A reply put back by admission has already passed its chance to call the writer. Reclaiming it, even
    // after a restart, must not pay a second time for a tail the first summary could not cover.
    // A new claim can see the committed row even before heldBack has put aside the old flags.
    const gist = this.heldGists.get(run.id) ?? this.flags.get(run.id)?.gist ?? null;
    this.heldGists.delete(run.id);
    this.flags.set(run.id, { ...freshFlags(), errandId: row.errand_id, ...(row.again ? { gist } : {}) });
    if (row.again) {
      this.deps.realtime.pushRunToOwner(run.conversationId, toWireRun(row));
    } else if (row.auto_attempt > 0) {
      // An automatic retry (runs.ts `scheduleAutoRetry`) is told to its owner, and to whoever asked for it in their chat with
      // somebody else's Agent: the other members of a group, told the Agent is replying, are told nothing more until its answer
      // (the same frames as an answer at the first try).
      this.deps.realtime.pushRetry(run.conversationId, toWireRun(row));
    } else {
      this.deps.log.info({ metric: "run_wait_ms", lane: row.lane, ms: row.wait_ms }, "agent run: claimed");
      this.announce({ ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(row) });
    }
    return run;
  },

  /**
   * The errand run `run` serves, locked (the errand before the run, L2); null for an ordinary run — told apart by what its claim read of
   * its row (`RunFlags.errandId`), so an ordinary run's locks make no statement more than before errands (fix round 1, ruling a). A run
   * this process did not claim has its row read for it.
   */
  errandOf(t: Tx, run: RunTicket): Promise<ErrandRow | null> {
    return lockErrandOf(t, run.id, this.flags.get(run.id)?.errandId);
  },

  /**
   * Milestone 2 (R1; fix round 2, finding 10): once reports go by obligation, the errand locks an errand run's admission, end or refusal may
   * need (`lockThreadOf`), taken before its errand's own lock and its row. Ordinary runs need no thread lock.
   */
  async lockThread(t: Tx, run: RunTicket): Promise<void> {
    const known = this.flags.get(run.id)?.errandId;
    const id = known !== undefined ? known : ((await t.query<{ errand_id: string | null }>("select errand_id from agent_runs where id = $1", [run.id])).rows[0]?.errand_id ?? null);
    await lockThreadOf(t, run.conversationId, id);
  },

  /** The row read under its lock names the errand the claim read (it is written once): anything else is a fault, never acted on. */
  sameErrand(run: RunTicket, state: Pick<RunState, "errand_id">): void {
    const known = this.flags.get(run.id)?.errandId;
    if (known !== undefined && known !== state.errand_id) throw new Error("agent run: its errand is not the one its claim read");
  },

  /**
   * Under `lockRun`: how the run ends instead of calling its model — interrupted by its Agent's pause or delete (even if
   * resumed since) or by its leaving the run's group (even if back since), the Agent paused or deleted, or a stop asked
   * for — or null when it may go on.
   */
  halted(run: RunTicket, agent: AgentRow, state: RunState): RunEnd | null {
    if (state.interrupted) return interruptionEnd(state);
    if (agent.deleted) return { status: "cancelled", error: "agent_deleted" };
    if (agent.paused) return { status: "cancelled", error: "agent_paused" };
    if (state.stop_asked || this.shouldStop(run)) return { status: "stopped" };
    return null;
  },

  /** Whether `state` is an automatic retry past its start bound (`RETRY_TOO_LATE`); counted once it is found so. */
  tooLate(state: RunState): boolean {
    if (state.auto_attempt === 0 || state.original_at === null) return false;
    if (this.now().getTime() - state.original_at.getTime() <= AUTO_RETRY_WINDOW_MS) return false;
    this.deps.log.info({ metric: "auto_retry_gave_up", why: "window" }, "agent run: an automatic retry came too late to start; it ends as the failure");
    return true;
  },

  /** `AgentPort.release`: the worker's run, ended as recovery ends one (`releaseRun`), with what the worker knew. */
  async release(run: RunTicket, progress = false): Promise<void> {
    await this.releaseRun(run.id, progress);
  },

  /** `AgentPort.progressed`: one write of the run's row alone (no lock beyond it), only while it is running. */
  async progressed(run: RunTicket): Promise<void> {
    await this.deps.db.query("update agent_runs set progressed = true where id = $1 and status = 'running' and not progressed", [run.id]);
  },

  /**
   * Ends run `runId` (a reply, or a persona draft) that will not be finished where it was begun — this process is
   * closing, or nobody is working on it — exactly as recovery at start-up ends one (`recoverRun`, in a transaction of
   * its own under the locks `finish` takes, on the run's own conversation), then tells its owner (and a reply queued for
   * what waited behind it wakes the worker), publishes the notices deciding that reply appended and tells whom its refusal
   * tells (`actOnTold`), and forgets its flags; a run whose
   * reply had been posted pushes that reply once more to its owner, first (`Hub.pushChargedReply`, as `finish` does).
   * False when it was no longer running. Rejects, changing nothing, when it cannot be written. `progress`: the worker
   * knew its reply had produced something (`AgentPort.release`); then it is no passing failure, whatever its row says.
   */
  async releaseRun(runId: string, progress = false): Promise<boolean> {
    const { db, config, log } = this.deps;
    const known = this.flags.get(runId);
    let recovered: Recovered | null;
    try {
      recovered = await db.tx((t) => recoverRun(t, config, runId, log, () => this.now(), progress, this.ledger));
    } finally {
      this.flags.delete(runId);
      // (As `finish`: the files it wrote that no post took are retired now.)
      await this.retireFiles(known);
    }
    if (recovered === null) return false;
    // Pictures in chat: a stored picture was posted alone as the run's reply — published as any message of the Agent's; a discarded
    // one's file is retired.
    if (recovered.resumed) this.deps.conversations.publish({ messages: [recovered.resumed], conversations: [] }, log);
    if (recovered.retire && recovered.retire.length > 0) await retirePictures(this.deps, recovered.retire, log);
    // A reply held back behind this run may be claimed now (`claimNext`).
    this.wakeWorker();
    const { charged, retried } = recovered;
    if (charged !== null) this.deps.realtime.pushChargedReply(charged.conversationId, charged.ownerId, charged.seq);
    countRetry(log, retried);
    // Tried again by the system: the queued retry is told as `finish` tells it; nothing else.
    if (retried !== null && "retry" in retried) this.deps.realtime.pushRetry(retried.retry.conversationId, retried.retry.run);
    else for (const a of recovered.runs) this.announce(a);
    if (recovered.timed) {
      for (const a of recovered.runs) this.deps.timers?.changed(a.conversationId);
      this.deps.timers?.ended?.();
    }
    await this.afterErrand(recovered.errand);
    this.actOnTold(recovered.told);
    return true;
  },
} satisfies ThisType<PortContext>;
