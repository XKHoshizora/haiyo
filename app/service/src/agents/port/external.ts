// Admission of external runs, their earlier history and delivery of notices after admission.
import type { Tx } from "../../db.ts";
import { AccountDisabled } from "../../metering/admit.ts";
import { runPartyDisabledSql } from "../../principals/active.ts";
import { placeOf, type Place } from "../../social/place.ts";
import { personZone } from "../../accounts/zone.ts";
import { OthersLimit } from "../../metering/others.ts";
import { markRead } from "../../messages/read.ts";
import type { Ask, ExternalStanding, WithExternal, WithStanding } from "../external/authority.ts";
import { EXTERNAL_MAY_ASK, profileOf } from "../external/profile.ts";
import { earlierPage } from "../external/earlier.ts";
import { canReply, lockStanding, standingSql } from "../external/kind.ts";
import type { ReadMore } from "../../mcp/server.ts";
import { admitExternal, type Billing } from "../external/admit.ts";
import { settleWaitingRun } from "../external/waiting.ts";
import { AskerRefused } from "../../errands/limits.ts";
import { RunNotRunning, type RunEnd, type RunTicket } from "../runtime/port.ts";
import { authoriseRows, dropRefusedCalls, noneTold, othersReachedNotice, type Told } from "../runs.ts";
import { originOnly } from "../origin.ts";
import { lockAgent, type AgentRow } from "../store.ts";
import type { ExternalAdmitPlan, ExternalAdmitted, ErrandNext, Recorded } from "./types.ts";
import {
  BLOCKED_SINCE,
  MODEL_GONE,
  UNAUTHORISED,
  Withheld,
  ENDED_QUIETLY,
  type RunState,
  TAP_ONLY,
  RUN_STATE,
  writeShownNotes,
  type RunIdentity,
  RUN_IDENTITY,
  takenFrom,
  ticketIsRow,
} from "./state.ts";
import { basisOf, sameBasis, levelOf } from "./planning.ts";
import { lockErrandOf, effectivePlannedSeqs, leaveDroppedAsks, mayAsk } from "./errands.ts";
import type { PortContext } from "./methods.ts";

export const externalMethods = {
  /**
   * (Wiring 2026-12-08, X1b) `read_more`'s renderer for the run MCP endpoint (mcp/server.ts `RunMcpDeps.readMore`): the earlier part of a
   * fenced run's conversation, read by the planner's own loader and written as its envelope's history is (agents/external/earlier.ts).
   * From here only what the plan itself takes from this port: the profile of the run's product, the group's room, where a person
   * thread's messages are left out (`planIn`'s `notThreads`), and the zone of the person the run answers.
   */
  readMore(): ReadMore {
    const { config } = this.deps;
    return async (q, run, window) => {
      const { rows } = await q.query<{ caller_id: string | null }>("select caller_id from agent_runs where id = $1", [run.runId]);
      return earlierPage(q, run, window, {
        profile: profileOf(run.product),
        groupTokens: config.agentGroupContextTokens,
        notThreads: run.place === "social" && config.errands.enabled,
        timeZone: await personZone(q, rows[0]?.caller_id ?? run.ownerId),
      });
    };
  },

  /**
   * THE ADMISSION STEP of an external run (S1 fix round 2: C2, C3, I3, I5) — ONE atomic step, run again IN FULL on every attempt (a retry
   * of an admitted run included), in one transaction, in this order:
   *  1. LOCKS, in the service's order: the run's conversation and the Agent's row (`lockAgent`); the Agent's `external_agents` row and its
   *     connection `for share` (kind.ts `lockStanding`: the standing read again under lock — a 断开 in flight is waited for); the errand's
   *     row (L2); the run's row `for update`; later, in `admitExternal`, the owner's account.
   *  2. THE ROW: `queued`, the ticket's (`ticketIsRow`), and this preparer's — not offered, not admitted by another (`takenFrom`: else
   *     `taken`, nothing done).
   *  3. `giveUp` (a preparer that gave up, or whose attachments could not be read): the row ended so, if it is not admitted; nothing else.
   *  4. THE CHECKS, every one on every attempt: `halted`; `canReply` on the locked standing (`model_gone`); a group's calls held to the access
   *     decision (`dropRefusedCalls`); EVERY call re-authorised by S3's evaluator on the standing locked (runs.ts `authoriseRows`: rows that
   *     may not run now leave the run and become a 留言 — then the plan is stale; none left, or none at all: the run ends `cancelled`);
   *     the plan's basis (`sameBasis`: else `stale`, nothing admitted); `admissionChecks`.
   *  5. ONLY THEN the points: `admitExternal` (the owner's one number, an errand's asker's numbers; the clock read after the locks), once a
   *     run — an admitted row is counted again never; its `prepared_by` written with it.
   * A REFUSAL ends only a row NOT admitted (and so this preparer's, step 2): `endHere` from `queued`, its 留言 settled, the refusals on the
   * senders' messages and — `OthersLimit` — the owner's notice DUE (`external_notices_due`) written in this same transaction, so a crash
   * after commit loses neither; after commit it is announced, told, and the notice appended (`deliverNotices`). An admitted row refused is
   * `withheld`: the attempt rolled back whole (S2, K3), nothing served, nothing ended (its deadline's). Admitted: the run stays `queued`, `source` external with its billing, the
   * notes a social run was shown written, the read marker moved (published after commit). Nothing logged but metrics and ids.
   */
  async admissionStep(
    run: RunTicket,
    plan: ExternalAdmitPlan | { giveUp: RunEnd },
    preparer: string,
    then?: (t: Tx, admitted: { billing: Billing; standing: ExternalStanding; agent: AgentRow; asks: readonly Ask[] }) => Promise<unknown>,
    privatePlan?: { mark: string | null; mayAsk: boolean; groupLook: boolean },
  ): Promise<ExternalAdmitted> {
    const { db, config } = this.deps;
    type Ended = { end: RunEnd; told?: Told; recordedEnd: Recorded | null; errandEnded?: ErrandNext | null; due?: boolean };
    const waiting: Pick<Told, "refused" | "waiting"> = { refused: [], waiting: [] };
    const result = await db.tx(async (t): Promise<Ended | { stale: true } | { taken: true } | { withheld: RunEnd } | { billing: Billing; read: number | null; offered: unknown }> => {
      // 1. The locks.
      const locked = await lockAgent(t, run.agentId, run.conversationId, standingSql);
      const standing = await lockStanding(t, locked.id);
      const agent: AgentRow & WithStanding = { ...locked, external: standing };
      const errand = await lockErrandOf(t, run.id);
      const found = await t.query<RunState & RunIdentity & { billing: Billing | null; asker_ids: string[] | null }>(
        `select ${RUN_STATE}${TAP_ONLY}${RUN_IDENTITY}, billing, asker_ids::text[] as asker_ids from agent_runs where id = $1 for update`,
        [run.id],
      );
      // 2. The row.
      const state = found.rows[0];
      if (state?.status !== "queued") throw new RunNotRunning(run.id, state?.status ?? null);
      ticketIsRow(run, agent, state);
      if (takenFrom(state, preparer)) return { taken: true };
      const admitted = state.run_admitted;
      // Each way it ends: recorded here (`endHere` from `queued`), as `finish` records an in-site run's — only while it is not admitted.
      // (S2, carried K3) An ADMITTED row refused is `withheld`, and everything this attempt wrote is rolled back (`Withheld`): an errand a
      // check ended (`errandAdmits`), a call left as a 留言, a group's call taken out — nothing of a refusal outlives a withheld retry.
      const ended = async (o: { end: RunEnd; told?: Told; errandEnded?: ErrandNext | null }): Promise<Ended> => {
        if (admitted) throw new Withheld(o.end);
        const recordedEnd = await this.endHere(t, run, o.end, "queued");
        await settleWaitingRun(t, run.id);
        return { ...o, recordedEnd };
      };
      // 3. Given up.
      if (state.tap_only && config.chatChoices !== "on") return ended({ end: ENDED_QUIETLY });
      if ("giveUp" in plan) return ended({ end: plan.giveUp });
      // 4. The checks.
      const halted = this.halted(run, agent, state);
      if (halted) return ended({ end: halted });
      // An Agent that cannot reply now (`canReply`, §2.2, on the standing read under lock: its connection revoked) is admitted on nothing:
      // as an in-site Agent whose model went, `model_gone`.
      if (!canReply(agent) || standing === null) return ended({ end: MODEL_GONE });
      const place: Place = run.conversationId === agent.conversationId ? "own" : await placeOf(t, run.conversationId, agent);
      if (place === "group" && !state.told && !originOnly(state)) {
        const before = effectivePlannedSeqs(state);
        const kept = await dropRefusedCalls(t, run.id);
        if (kept === null) return ended({ end: BLOCKED_SINCE });
        if (kept.call_seqs !== undefined) await leaveDroppedAsks(t, run.id, before, kept.call_seqs);
        Object.assign(state, kept);
      }
      // Every call re-authorised (S3's evaluator, the standing locked) BEFORE anything is counted.
      const rows = { agent_id: agent.id, owner_id: agent.ownerId, conversation_id: run.conversationId, caller_id: state.caller_id, lane: state.lane, asker_ids: state.asker_ids };
      const split = await authoriseRows(t, run.id, rows, standing, config as WithExternal, waiting);
      if (split === null || split.run.length === 0) return ended({ end: UNAUTHORISED });
      // (S2, carried K2; fix round 1) EVERY effective planned sequence (`call_seqs`, or `covers_seq` when `call_seqs` is null, or
      // `origin_seq` when origin-only — matching `callsSeen`) must be authorised by the asks evaluated: any planned sequence without a row
      // refuses the run, also when no ask waits.
      const plannedSeqs = effectivePlannedSeqs(state);
      const plannedSet = new Set(plannedSeqs.map(String));
      const asked = new Set([...split.run, ...split.wait].map((a) => String(a.seq)));
      if (plannedSeqs.some((s) => !asked.has(String(s)))) return ended({ end: UNAUTHORISED });
      if (split.wait.length > 0) {
        // Asked exactly the surviving runnable rows; the plan was made for more: plan again.
        const nextRun = plannedSeqs.length > 0 ? split.run.filter((a) => plannedSet.has(String(a.seq))) : split.run;
        if (nextRun.length === 0) return ended({ end: UNAUTHORISED });
        const left = await t.query<{ call_seqs: string[] | null }>(
          "update agent_runs set call_seqs = $2::bigint[], triggered_by = $3 where id = $1 returning call_seqs::text[] as call_seqs",
          [run.id, nextRun.map((a) => a.seq), nextRun.some((a) => a.via === "human") ? "human" : "agent"],
        );
        Object.assign(state, left.rows[0]);
      }
      const finalPlanned = effectivePlannedSeqs(state);
      const runnable = new Set(split.run.map((a) => String(a.seq)));
      if (finalPlanned.some((s) => !runnable.has(String(s)))) return ended({ end: UNAUTHORISED });
      const finalSet = new Set(finalPlanned.map(String));
      const survivingAsks = finalPlanned.length > 0 ? split.run.filter((a) => finalSet.has(String(a.seq))) : split.run;
      if (survivingAsks.length === 0) return ended({ end: UNAUTHORISED });
      // The plan is admitted only for what it was made for (in-site step 3's `basisOf`): a call taken out or left since (its attachments may
      // be in the plan) or the Agent's settings changed — the plan is stale, nothing of it admitted or served; plan again.
      if (!sameBasis(plan.basis, basisOf(state, agent, levelOf(agent, state.lane, plan.forOthers)))) return { stale: true };
      const unadmissible = await this.admissionChecks(t, run, agent, state, errand, place);
      if (unadmissible) return ended(unadmissible);
      // 5. The points — once a run.
      let billing: Billing;
      {
        try {
          if (admitted) {
            // Offered again (its offer ran out): its points were admitted once, but its owner or its caller may have been disabled since
            // (停用账号, B34 review B1) — then it ends here as at its first admission.
            const party = await t.query<{ disabled: boolean }>(`select ${runPartyDisabledSql("r")} as disabled from agent_runs r where r.id = $1`, [run.id]);
            if (party.rows[0]?.disabled) throw new AccountDisabled();
            billing = state.billing!;
          } else billing = (await admitExternal(t, config, run.id, agent, errand, () => new Date())).billing;
        } catch (err) {
          // (Slice A, A4: as `begin`'s, R5 D12) Y's report refused for A's share or B's one number never ends the errand again: it ends HERE,
          // `failed no_quota`, its refusal recorded on its obligation (`no_summary_b`, engine.ts `reportEnded`), nothing offered.
          const targetReport =
            errand !== null &&
            state.errand_step === "report" &&
            (state.errand_report === "final" || state.errand_report === "late") &&
            run.agentId === errand.targetId &&
            errand.ownerId !== errand.targetOwnerId;
          if (targetReport && (err instanceof AskerRefused || err instanceof OthersLimit)) {
            this.deps.log.info({ metric: err instanceof AskerRefused ? "errand_per_asker_refused" : "others_limit_refused", at: "admission" }, "errand report: refused at admission; no summary for B");
            return ended({ end: { status: "failed", error: "no_quota" } as RunEnd });
          }
          const refusal = await this.admissionRefused(t, run, agent, state, errand, err, "queued");
          if (refusal === null) throw err;
          await settleWaitingRun(t, run.id);
          // The owner's notice, due — in this transaction (its own locks are taken after commit, `deliverNotices`).
          const reached = refusal.told?.reached ?? [];
          for (const r of reached) {
            // (`due_at`: the refusal's moment, the day the notice belongs to.)
            await t.query("insert into external_notices_due (run_id, owner_id, agent_id, points_micro, due_at) values ($1, $2, $3, $4, $5) on conflict (run_id) do nothing", [
              run.id,
              r.ownerId,
              r.agentId,
              r.pointsMicro.toString(),
              r.at,
            ]);
          }
          return { ...refusal, ...(refusal.told ? { told: { ...refusal.told, reached: [] } } : {}), due: reached.length > 0 };
        }
      }
      // Its preparer (held since its plan, K3), and (S2, carried K4; fix round 1, K2) what this admitted plan is posted by: `may_ask` is
      // ALWAYS derived from the private plan / locked row (never trusted from caller-supplied `ExternalAdmitPlan`), and `external_mark` is
      // written ONLY from the private plan (`prepareExternalRun`), never overwritten by public re-admission (`admitExternalRun`).
      // (Behind profile.ts `EXTERNAL_MAY_ASK`, closed as shipped — `externalMayAsk` lifts it for tests: an errand an external Agent starts
      // takes one round, the errands page D6, and never needs a step.)
      const canAsk = (this.deps.externalMayAsk ?? EXTERNAL_MAY_ASK) && (privatePlan !== undefined ? privatePlan.mayAsk && mayAsk(config, agent, place, state) : mayAsk(config, agent, place, state))
        && !state.tap_only;
      if (privatePlan !== undefined) {
        // Like the mark, what this prompt carried is a fact of the private preparation. A public re-admission cannot
        // remove the check that the worker posting this answer owes to the group's current readers.
        await t.query("update agent_runs set prepared_by = $2, external_mark = $3, may_ask = $4, group_look_shown = $5 where id = $1", [run.id, preparer, privatePlan.mark, canAsk, privatePlan.groupLook]);
      } else {
        // (S2 re-review 2) Decided at preparation (§4.4): a public re-admission can only narrow what the preparation stored, never widen it
        // (errands switched on since); a run never prepared privately has nothing stored and takes the current answer.
        await t.query("update agent_runs set prepared_by = $2, may_ask = case when may_ask is null then $3 else may_ask and $3 end where id = $1", [run.id, preparer, canAsk]);
      }
      await writeShownNotes(t, run.id, plan.social);
      const marked = state.errand_step === "opening" || state.errand_step === "report" ? null : await markRead(t, agent.id, run.conversationId, plan.covers);
      // (S2, carried K1) The caller's offer of THIS admitted plan and its surviving asks, under these locks, in this transaction: last.
      const offered = then ? await then(t, { billing, standing, agent, asks: survivingAsks }) : null;
      return { billing, read: marked && marked.readSeq > marked.previous ? marked.readSeq : null, offered };
    }).catch((err: unknown) => {
      if (!(err instanceof Withheld)) throw err;
      // Rolled back: no 留言 was made, nobody is told.
      waiting.refused = [];
      waiting.waiting = [];
      return { withheld: err.end };
    });
    // After commit: the 留言 a split made, their owner's notices (S4's, pushed after commit as at the offer), and the senders refused.
    if (waiting.refused.length > 0) this.actOnTold({ ...noneTold(), refused: waiting.refused });
    if (waiting.waiting !== undefined && waiting.waiting.length > 0) void (config as WithExternal).external?.pushAfterCommit(waiting.waiting);
    if ("taken" in result) return { admitted: false, taken: true };
    if ("withheld" in result) return { admitted: false, withheld: result.withheld };
    if ("stale" in result) return { admitted: false, stale: true };
    if ("end" in result) {
      if (result.told) this.actOnTold(result.told);
      if (result.recordedEnd !== undefined) await this.afterEndedHere(run, result.recordedEnd);
      await this.afterErrand(result.errandEnded);
      if (result.due) await this.deliverNotices([run.id]);
      return { admitted: false, end: result.end };
    }
    if (result.read !== null) this.deps.reads.publish({ conversationId: run.conversationId, principalId: run.agentId, seq: result.read }, this.deps.log);
    return then ? { admitted: true, billing: result.billing, offered: result.offered } : { admitted: true, billing: result.billing };
  },

  /**
   * (S1 fix round 2, I5) The owner's notices DUE for runs `runIds` (`external_notices_due`, written with the refusal): each appended
   * (`othersReachedNotice`: once an owner and site day) and its row deleted, in one transaction of its own per run — the row first (two
   * deliverers of one notice: the second finds none), then the notice's own locks (its advisory lock, the Agent's conversation and row).
   * Published after commit. A failure is logged and leaves the row due.
   */
  async deliverNotices(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) {
      try {
        const notice = await this.deps.db.tx(async (t) => {
          const due = await t.query<{ owner_id: string; agent_id: string; points_micro: string; due_at: Date }>(
            "delete from external_notices_due where run_id = $1 returning owner_id, agent_id, points_micro::text as points_micro, due_at",
            [runId],
          );
          const d = due.rows[0];
          if (!d) return null;
          // (Of the day it was refused on: due since before a midnight, it says nothing — runs.ts `othersReachedNotice`.)
          return othersReachedNotice(t, this.deps.config, { ownerId: d.owner_id, agentId: d.agent_id, pointsMicro: BigInt(d.points_micro), at: d.due_at });
        });
        if (notice) this.deps.conversations.publish({ messages: [notice], conversations: [] }, this.deps.log);
      } catch {
        this.deps.log.error({ runId, code: "notice_due" }, "external run: the owner's notice that others' use reached their number is still due");
      }
    }
  },

  /**
   * (S1 fix round 2, I5) Every owner's notice still due (a process that died between a refusal's commit and its notice): appended now. The
   * External hub calls it at boot, before any offer (as §2.4's sweep).
   */
  async deliverDueNotices(): Promise<void> {
    const { rows } = await this.deps.db.query<{ run_id: string }>("select run_id from external_notices_due order by due_at, run_id");
    await this.deliverNotices(rows.map((r) => r.run_id));
  },
} satisfies ThisType<PortContext>;
