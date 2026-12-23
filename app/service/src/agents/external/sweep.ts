import type { FastifyBaseLogger } from "fastify";
import type { JudgeConfig } from "../../config.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import type { RunEnd, RunTicket } from "../runtime/port.ts";
import type { Announced } from "../runs.ts";
import { asksOf, incomingErrands, leaveAsks, type Ask, type ExternalSeam, type WaitingNotice } from "./authority.ts";
import { OFFER_EXPIRES_SECONDS, type CancelReason } from "./contracts.ts";
import { byUrlSql, vendorPays } from "./kind.ts";
import { sweepWaiting } from "./waiting.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §2.4 ruling G; task S2): DEADLINES AS STORED OUTCOMES. A queued external run gets its
 * `deadline_at` and `outcome_at_deadline` — absolute, anchored at the run's queueing (`created_at`), from §2.4's table — the first time the
 * hub or this sweep sees it (`stampDeadlines`); its acceptance replaces them by the reply time (300 s after acceptance, `agent_no_answer`).
 * `sweepExternal` applies every overdue row, every 30 s and FIRST AT BOOT, BEFORE ANY OFFER, so a restart changes no outcome:
 *  - an accepted run whose lease (45 s) is lost → `failed agent_lost` (never repeated automatically: the owner's 重试);
 *  - an accepted run past its reply time → `failed agent_no_answer` (its product told `run.cancel {timeout}`);
 *  - a queued run past its deadline → its stored outcome: `failed agent_offline` (the owner's own run, 12 h), `failed agent_no_answer`
 *    (a hosted run never claimed, 30 min), or — others' run on a key, never accepted in 10 min — `cancelled`, its calls ONE 留言 (§8.3's
 *    neutral receipt to its sender, the owner's notice);
 *  - a run whose connection was ended is overdue from then on (detach.ts `detach`): whoever ended it cancels it right after the commit, and
 *    one that was not is ended here, by what is above;
 *  - the 留言 themselves (S4's `sweepWaiting`: 7 days, an errand's end; released calls started again).
 * Every end goes through the port's ONE external end (`ExternalEnds.end`: `recordIn` under `finish`'s locks, its 留言 settled), its deadline
 * re-read under the run's lock with the clock read after it — a run accepted, posted or heartbeated meanwhile is left as it is.
 */

/** §2.4's numbers. */
export const DEADLINES = {
  /** Local, offered, not accepted: the offer holds this long (S3's `OFFER_EXPIRES_SECONDS`), then it is offered again. */
  offerSeconds: OFFER_EXPIRES_SECONDS,
  /** At most this many offers while online; then only the next `ready` offers it again. */
  offersOnline: 3,
  /** Local, accepted: the lease a heartbeat renews. */
  leaseSeconds: 45,
  /** Local reply time, after acceptance. */
  replySeconds: 300,
  /** The owner's own run, bound, not done: after queueing. */
  ownHours: 12,
  /** Others' run on a key, not accepted: after queueing. */
  othersKeyMinutes: 10,
  /** A hosted run, not claimed: after queueing. */
  hostedMinutes: 30,
  /** A hosted run, claimed, not posted: after the claim (M1 writes it with its claim). */
  hostedClaimedMinutes: 10,
  /**
   * The owner's own run of an assistant connected by URL (cloud/): it looks when its owner asks it to, or once a day on a timer of its
   * vendor's, so half a day would lose what was written in the morning. As long as a 留言 waits.
   */
  pullHours: 7 * 24,
} as const;

/** Beyond the judge's worst case, what a post after its judge call is allowed (its own transaction, the database): seconds. */
export const POST_MARGIN_SECONDS = 30;

/**
 * How long a result that ARRIVED within its reply time may still be posted after its arrival (errands page D3, ruling R4; fix wave W6):
 * its post first asks the site's judge — an errand turn's route, one call that errands/judge.ts bounds by `timeoutMs` × the channels it
 * may fall back across — and the sweep must not end it meanwhile, so the arrival moves the stored deadline (hub.ts `arrived`), never a
 * fence relaxed in memory. Derived from the judge's CONFIGURED worst case plus `POST_MARGIN_SECONDS`, so a judged answer never loses its
 * fence at that maximum; capped from the run's acceptance (fix wave W5: `replySeconds` + this).
 */
export const postSecondsOf = (judge: Pick<JudgeConfig, "timeoutMs" | "channels"> | null): number =>
  // (No judge configured: no judge call is made — the route answers unsure at once — so the margin alone.)
  (judge === null ? 0 : Math.ceil((judge.timeoutMs * Math.max(1, judge.channels.length)) / 1000)) + POST_MARGIN_SECONDS;

/** How often the sweep runs (§2.4: every 30 s, and first at boot). */
export const SWEEP_EVERY_MS = 30_000;

/**
 * An external run's failure (design §1, Errors: `agent_offline`, `agent_no_answer`, `agent_lost`, `agent_error`), typed here ONCE: the
 * codes are not yet in runtime/port.ts `RunErrorCode` (not this row's file: a written need of S2's report). `agent_runs.error` has no check;
 * none is ever transient (`RunEnd.transient` absent), so no automatic retry follows (§4.2: `agent_lost` only by the owner's 重试).
 */
export type AgentErrorCode =
  | "agent_offline"
  | "agent_no_answer"
  | "agent_lost"
  | "agent_error"
  | "agent_config"
  | "agent_signed_out"
  | "agent_used_up"
  | "key_refused"
  | "max_turns"
  | "budget_spent";
const agentFailed = (error: AgentErrorCode): RunEnd => ({ status: "failed", error }) as unknown as RunEnd;

/** The stored outcomes (`outcome_at_deadline`, migration 104's check) and the end each is. */
export type DeadlineOutcome = "agent_offline" | "agent_no_answer" | "waiting";
export const OUTCOME_END: Readonly<Record<DeadlineOutcome, RunEnd>> = {
  agent_offline: agentFailed("agent_offline"),
  agent_no_answer: agentFailed("agent_no_answer"),
  waiting: { status: "cancelled" },
};
/** A lease lost after acceptance: the outcome is unknown. */
export const LOST: RunEnd = agentFailed("agent_lost");
/** The product reported it could not answer, or answered nothing to post. */
export const AGENT_ERROR: RunEnd = agentFailed("agent_error");
/** Anthropic did not accept the window's API key (key billing D6): what the owner's own run ends as (its 重试 runs on the login first). */
export const KEY_REFUSED: RunEnd = agentFailed("key_refused");
/**
 * A key launch that stopped at a cap it was given (key billing D5: `--max-turns`, `--max-budget-usd`): the run fails with the cap's own
 * code — members see the usual 未能回复, the owner which cap — and what the product reported it cost still counts.
 */
const CAPPED = { max_turns: agentFailed("max_turns"), budget_spent: agentFailed("budget_spent") };
/**
 * A failure the connector named, as the run ends: one with a next step of its own keeps it — a cap (`CAPPED`), the product not logged in
 * (`agent_signed_out`), the owner's plan used up (`agent_used_up`), the product not on the computer or no model picked for it
 * (`agent_config`) — so its owner is told what to do, not that the product broke; anything else, a word this site does not know among them, is
 * `agent_error`. Nobody but the owner is told any of it: the asker in a group reads 暂时无法回复, as for every failure.
 */
const NAMED: ReadonlyMap<string, RunEnd> = new Map([
  ...Object.entries(CAPPED),
  ["not_logged_in", agentFailed("agent_signed_out")],
  ["limit_reached", agentFailed("agent_used_up")],
  ["product_missing", agentFailed("agent_config")],
]);
export const endOfFailure = (code: string | undefined): RunEnd => (code === undefined ? AGENT_ERROR : (NAMED.get(code) ?? AGENT_ERROR));

/**
 * Stamps the deadline of every queued external run that has none (or only run `runId`'s): its class read from its Agent's family and its
 * rows (S3's asks) — hosted: 30 min, `agent_no_answer` (one its owner connected by URL: 7 days); others' run asked under the KEY standing alone (lane `others`, a `key` row, no
 * owner's act): 10 min, `waiting`; anything else (the owner's own acts: a message, an errand, a release, a 重试…): 12 h, `agent_offline` —
 * each from `created_at`, so it is the same absolute time whenever it is stamped. One statement; nothing for an in-site run.
 */
export async function stampDeadlines(q: Queryable, runId: string | null = null): Promise<number> {
  // (Slice A, A2 — the errands page D4, ruling R2: an ERRAND run has a class of its own, read first, and none is `waiting`: a turn —
  // a step, an answer, an extension — 10 min, `agent_offline`, then the engine's rule; anything else of an errand — a report, an
  // opening — the owner's 12 h, `agent_offline`. So no row of an errand run ever becomes a 留言 at its deadline.)
  const { rowCount } = await q.query(
    `update agent_runs r
        set deadline_at = r.created_at + case
              when x.hosted then make_interval(mins => $2)
              when x.pull then make_interval(hours => $5)
              when x.turn then make_interval(mins => $3)
              when x.errand then make_interval(hours => $4)
              when x.others_key then make_interval(mins => $3)
              else make_interval(hours => $4) end,
            outcome_at_deadline = case when x.hosted or x.pull then 'agent_no_answer' when x.errand then 'agent_offline' when x.others_key then 'waiting' else 'agent_offline' end
       from (select q.id,
                    coalesce((select ${vendorPays("xa")} from external_agents xa where xa.agent_id = q.agent_id), false) as hosted,
                    exists (select 1 from external_agents xa where xa.agent_id = q.agent_id and ${byUrlSql("xa")}) as pull,
                    q.errand_step is not null as errand,
                    q.errand_step in ('step', 'answer', 'extension') as turn,
                    q.lane = 'others'
                      and exists (select 1 from external_run_asks k where k.run_id = q.id and k.kind = 'key')
                      and not exists (select 1 from external_run_asks k where k.run_id = q.id and k.kind not in ('key', 'hosted')) as others_key
               from agent_runs q
              where q.producer = 'external' and q.status = 'queued' and q.deadline_at is null and ($1::uuid is null or q.id = $1)) x
      where r.id = x.id`,
    [runId, DEADLINES.hostedMinutes, DEADLINES.othersKeyMinutes, DEADLINES.ownHours, DEADLINES.pullHours],
  );
  return rowCount ?? 0;
}

/** The port's ends the sweep and the hub use (agents/port-impl.ts `DbAgentPort.endExternalRun`). */
export interface ExternalEnds {
  /**
   * Ends external run `run` from `from` as `end`, in ONE transaction under `finish`'s locks; `still` is asked after the run's row is locked
   * (the clock read then) and the run is left as it is unless it says true; `then` runs in that transaction after the end. True when ended.
   */
  endExternalRun(run: RunTicket, end: RunEnd, from: "queued" | "running", still?: (t: Tx) => Promise<boolean>, then?: (t: Tx) => Promise<void>): Promise<boolean>;
  /** Announces runs queued or ended outside the port (S4's started runs). */
  announce(a: Announced): void;
}

/**
 * A running run's product to be told `run.cancel`, and why (contracts.ts `CancelReason`): the sweep says `timeout` (its reply time is
 * over) or `lost` (its lease lost); the errands' interjection (`interjection`) and a revoked connection (`revoked`) are the hub's others.
 */
export type CancelRun = (runId: string, why: CancelReason) => void;

interface Overdue {
  id: string;
  agent_id: string;
  owner_id: string;
  conversation_id: string;
  status: "queued" | "running";
  outcome: DeadlineOutcome | null;
  lost: boolean;
}

/**
 * At an overdue key run's deadline (`waiting`), or when the window's key was refused (the hub, key billing D6, `only` its `key` rows): its
 * rows LEAVE it (S3's `leaveAsks`, kept as its history) and become ONE 留言 of its caller with its errand turn (S4 through the seam,
 * `converted`: counted nothing more), as an offer's rows that may not run do (runs.ts `authoriseRows`); the owner's notices it is due are
 * pushed after commit.
 */
export async function leaveAsWaiting(t: Tx, seam: ExternalSeam | undefined, runId: string, notices: WaitingNotice[], only?: (a: Ask) => boolean): Promise<void> {
  const all = ((await asksOf(t, [runId])).get(runId) ?? []).filter((a) => only === undefined || only(a));
  if (all.length === 0 || seam === undefined) return;
  const { rows } = await t.query<{ agent_id: string; owner_id: string; conversation_id: string; caller_id: string | null; lane: "own" | "others"; asker_ids: string[] | null }>(
    "select r.agent_id, p.owner_id, r.conversation_id, r.caller_id, r.lane, r.asker_ids::text[] as asker_ids from agent_runs r join principals p on p.id = r.agent_id where r.id = $1",
    [runId],
  );
  const r = rows[0]!;
  // (Slice A, A2 — the errands page D4, ruling R2: a row of an INCOMING errand's run — its Agent the errand's target — never becomes a 留言:
  // no 留言 for its owner, no receipt to the asker about its turn or report; it stays the ended run's own, and the errand goes by the
  // engine's rule. An external initiator's own late report keeps design §2.3's 留言, released by its owner.)
  const incoming = await incomingErrands(t, r.agent_id, all);
  const asks = all.filter((a) => a.errand === null || !incoming.has(a.errand.id));
  if (asks.length === 0) return;
  await leaveAsks(
    t,
    runId,
    asks.map((a) => a.seq),
  );
  const kept = await seam.leaveWaiting(t, {
    agent: { id: r.agent_id, ownerId: r.owner_id },
    conversationId: r.conversation_id,
    seqs: asks.map((a) => a.seq),
    caller: { id: r.caller_id, lane: r.lane },
    triggeredBy: asks.some((a) => a.via === "human") ? "human" : "agent",
    askers: r.asker_ids,
    errand: asks[0]!.errand,
    converted: true,
  });
  if (kept.outcome === "kept") notices.push(...kept.notices);
}

/**
 * ONE pass of the sweep: the queued runs without a deadline stamped, then each overdue run ended by its stored outcome (each in a
 * transaction of its own, re-checked under its lock), then the 留言 (S4). How many runs it ended.
 */
export async function sweepExternal(
  db: Db,
  ends: ExternalEnds,
  seam: ExternalSeam | undefined,
  o: { log: Pick<FastifyBaseLogger, "info" | "error">; cancel?: CancelRun },
): Promise<number> {
  await stampDeadlines(db);
  const { rows } = await db.query<Overdue>(
    `select r.id, r.agent_id, r.owner_id, r.conversation_id, r.status, r.outcome_at_deadline as outcome,
            (r.status = 'running' and r.lease_until is not null and r.lease_until <= clock_timestamp()) as lost
       from agent_runs r
      where r.producer = 'external' and r.status in ('queued', 'running')
        and ((r.deadline_at is not null and r.deadline_at <= clock_timestamp())
          or (r.status = 'running' and r.lease_until is not null and r.lease_until <= clock_timestamp()))
      order by r.created_at, r.id`,
  );
  let ended = 0;
  for (const r of rows) {
    const run: RunTicket = { id: r.id, agentId: r.agent_id, ownerId: r.owner_id, conversationId: r.conversation_id };
    const notices: WaitingNotice[] = [];
    try {
      let done: boolean;
      if (r.status === "running" && r.lost) {
        done = await ends.endExternalRun(run, LOST, "running", stillOverdue("lease", run.id));
        if (done) o.cancel?.(run.id, "lost");
      } else if (r.outcome !== null) {
        const outcome = r.outcome;
        const end = r.status === "running" ? OUTCOME_END.agent_no_answer : OUTCOME_END[outcome];
        const then = r.status === "queued" && outcome === "waiting" ? (t: Tx) => leaveAsWaiting(t, seam, run.id, notices) : undefined;
        done = await ends.endExternalRun(run, end, r.status, stillOverdue("deadline", run.id), then);
        if (done && r.status === "running") o.cancel?.(run.id, "timeout");
      } else done = false;
      if (done) {
        ended += 1;
        o.log.info({ metric: "external_deadline", outcome: r.lost ? "agent_lost" : r.status === "running" ? "agent_no_answer" : r.outcome }, "external run: its deadline's stored outcome applied");
      }
      if (notices.length > 0) void seam?.pushAfterCommit(notices);
    } catch {
      o.log.error({ runId: run.id, code: "external_deadline" }, "external run: its deadline could not be applied now; the next sweep tries again");
    }
  }
  try {
    const waited = await sweepWaiting(db, seam);
    for (const a of waited.started) ends.announce(a);
  } catch {
    o.log.error({ code: "external_waiting_sweep" }, "external Agents: the 留言 sweep failed now; the next sweep tries again");
  }
  return ended;
}

/** The deadline re-read under the run's lock, the clock read after it: still overdue (`lease`: its lease lost; `deadline`: its deadline). */
function stillOverdue(which: "lease" | "deadline", runId: string): (t: Tx) => Promise<boolean> {
  return async (t) => {
    const { rows } = await t.query<{ due: boolean }>(
      which === "lease"
        ? "select (lease_until is not null and lease_until <= clock_timestamp()) as due from agent_runs where id = $1"
        : "select (deadline_at is not null and deadline_at <= clock_timestamp()) as due from agent_runs where id = $1",
      [runId],
    );
    return rows[0]?.due === true;
  };
}
