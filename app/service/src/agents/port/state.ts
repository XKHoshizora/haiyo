// The locked run row, its identity and the outcomes shared by admission, posting and recovery.
import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import type { Queryable, Tx } from "../../db.ts";
import { lookReadersSql, reach } from "../../social/reach.ts";
import type { ShownNote } from "../../memory/passage.ts";
import type { FirstLook } from "../first-look.ts";
import { UNAVAILABLE, type RunEnd, type RunTicket } from "../runtime/port.ts";
import type { AutoRetry, Interruption, Lane } from "../runs.ts";
import type { AgentRow } from "../store.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import type { RunFlags } from "./types.ts";

/** Everything the reply was to answer is before a new topic its owner started: nothing failed, nothing to retry. */
export const STARTED_OVER: RunEnd = { status: "cancelled" };
/**
 * In a group, none of the messages that called for the reply is one its Agent can see and show (context.ts `callsSeen`):
 * nothing is left to answer — nothing failed, nothing to retry.
 */
export const NOTHING_LEFT: RunEnd = { status: "cancelled" };
/**
 * Every call the reply answers (a told reply answers none: never so) was made by someone who has had a block with the Agent's owner, either way, since: each
 * would be refused now (runs.ts `dropRefusedCalls`), so with none left the reply ends before any call — nothing held or
 * charged, no message, nothing to retry — recorded in `begin`'s own transaction with what waited behind it taken (`endHere`,
 * `ENDED_AT_ADMISSION`: a process that dies right after leaves nothing for recovery to answer; T2 fix 1, F7a).
 */
export const BLOCKED_SINCE: RunEnd = { status: "cancelled" };
/**
 * A social run whose access is not there at its start (`runAccess`: the caller is refused now, or is not the one person a social run
 * answers): ended before any call, nothing held or charged, `access_ended` as an ended access is for a social run (a group run left
 * with no call ends quietly with no error: `BLOCKED_SINCE`). The visitor is never told why: the run's state is all they see.
 */
export const ACCESS_ENDED: RunEnd = { status: "cancelled", error: "access_ended" };
/**
 * Errands (fix round 3, ruling 3): a late report whose range holds nothing new — everything since the previous report's endpoint was
 * already reported — ends before any call, nothing held or charged, `done`: it had nothing to write, and nothing is tried again.
 */
export const NOTHING_NEW: RunEnd = { status: "done" };
/** The model's context cannot hold the owner's newest message (`holdsNewest`): no call is made. */
export const TOO_SMALL: RunEnd = { status: "failed", error: "context_too_small" };
/** The provider's saved key cannot be opened (`KeyUnreadableError`): as a refused key, its owner must save it again. */
export const KEY_UNREADABLE: RunEnd = { status: "failed", error: "provider_rejected" };
/** The saved key was not entered for the origin its model is called at (`KeyOriginError`, design §2): nothing is sent. Not retryable. */
export const KEY_NOT_FOR_ORIGIN: RunEnd = { status: "failed", error: "address_not_allowed" };
/** The Agent's model does not resolve (`resolveModel` null: off its provider's list, no longer configured): not retryable. */
export const MODEL_GONE: RunEnd = { status: "failed", error: "model_gone" };
/**
 * (S1 fix round 2, C3) An external run none of whose calls S3's evaluator lets run now (every row became a 留言, or it has none): ended as
 * the offer ends one (runs.ts `offerRun`), `cancelled` with no error — nothing admitted or counted.
 */
export const UNAUTHORISED: RunEnd = Object.freeze({ status: "cancelled" });
/** (S2) Thrown inside `endExternalRun`'s transaction when its `still` says no: nothing of the end is written. */
export class NotStill extends Error {
  constructor() {
    super("external run: no longer due to end so");
  }
}
/** (S1 fix round 2, I3) Thrown inside `planRun`'s transaction to roll back an end at the plan of this preparer's ADMITTED run. */
export class Withheld extends Error {
  constructor(readonly end: RunEnd) {
    super("external run: admitted; not ended at its plan");
  }
}
/** The Agent is no longer a member of the run's group: nothing is called or posted there. */
export const REMOVED: RunEnd = { status: "cancelled", error: "agent_removed" };
/**
 * Ended quietly before any call: refused as it was admitted (a reply for others found others' use of its owner's Agents at the
 * owner's one number, metering/others.ts `OthersLimit`; a reply nobody asked for found its owner's switch off, runs.ts
 * `refusedAtAdmission`), or a reply nobody asked for with a call waiting behind it as it begins (`begin`'s first step: the moment
 * for an unasked remark has passed; its end takes the call). No call, nothing held or charged — nothing failed and there is nothing
 * to retry, as for such a call refused when it was made (of which nothing is recorded); the group is told nothing (the number's
 * refusal tells its senders and the owner: `actOnTold`).
 */
export const ENDED_QUIETLY: RunEnd = { status: "cancelled" };
/**
 * Held back at admission (metering/admit.ts `HeldBack`): the run went back to `queued` in that transaction, to wait for one
 * of its owner's calls running then to end (`claimNext`); `begin` told its owner so. This attempt is over: `finish`, given
 * this very value, does nothing at all — the run may already be claimed again, its next attempt under way, which nothing
 * of this one may touch (its row, its settlement, its flags). Compared by identity, never by its shape.
 */
export const HELD_BACK: RunEnd = Object.freeze({ status: "cancelled" });
/**
 * Ended in `begin`'s own transaction (`endHere`): refused at admission by its owner's one number (`OthersLimit`; fix round 1, F5), or
 * every call of it refused as it begins (`BLOCKED_SINCE`; T2 fix 1, F7a). The refusal and the run's end commit together, so no
 * recovery can answer a call its sender was told was refused, nor retry one. `begin` announced its end and the reply queued for what
 * waited behind it; `finish`, given this very value, does nothing. Compared by identity, never by its shape.
 */
export const ENDED_AT_ADMISSION: RunEnd = Object.freeze({ status: "cancelled" });

/**
 * `beginOnce`: the plan it made is not for the reply the row and the Agent are at admission (a call taken out of its assignment, or
 * the Agent's model, level or web search changed meanwhile); nothing of it was sent or held (`begin` plans again).
 */
export const STALE_PLAN = Symbol("stale plan");
/** How many plans `begin` makes of one attempt at most (each thrown away only for a change between its steps 1 and 3). */
export const PLANS_AT_MOST = 5;

/**
 * The calls of a reply on its owner's own key that the vendor began with a recording in them (`RunFlags.clipCallsSent`), not counted
 * yet, at what one such call costs at the vendor's list price (`clipMicro`): added to what the run is counted at toward its owner's
 * number for others (`agent_runs.external_cost_micro`, metering/others.ts `chainCountSql`), for a reply somebody else caused only (a run
 * whose lane is `own` is not counted there at all). No statement for a run that carried none.
 */
export async function countClips(t: Tx, runId: string, flags: Pick<RunFlags, "clipMicro" | "clipCallsSent" | "clipCallsCounted"> | undefined): Promise<void> {
  const owed = (flags?.clipCallsSent ?? 0) - (flags?.clipCallsCounted ?? 0);
  if (!flags?.clipMicro || owed <= 0) return;
  flags.clipCallsCounted = flags.clipCallsSent;
  await t.query("update agent_runs set external_cost_micro = coalesce(external_cost_micro, 0) + $2 where id = $1 and lane <> 'own'", [runId, (flags.clipMicro * BigInt(owed)).toString()]);
}

// An admitted owner answer still belongs to the room's keeper. A provider can replan it and a restart
// can find it in the owner lane. Neither may send it through visitor access or an ordinary automatic retry.
export const keeperTurn = (s: RunState) => s.social && s.caller_id === null && s.errand_id === null && (s.lane === "proactive" || s.group_turn);

/** Why `postAsAgent` refuses a run's reply (409): the Agent's state, or what interrupted the run. */
export const REFUSED: ReadonlySet<string> = new Set(["agent_paused", "agent_deleted", "agent_removed", "halted", "owner_spoke", "access_ended", "notes_changed", "errand_ended"]);

/** What `begin`, `finish` and recovery read of the run, under its row lock. */
export interface RunState {
  status: string;
  /** Its assignment's last call (`covers_seq`): what it is shown, and its tools reach, end there. */
  covers_seq: string | null;
  interrupted: Interruption | null;
  /** Its lane, fixed as its row was made (runs.ts `Caller`). */
  lane: Lane;
  /** The calls of its assignment (`call_seqs`), as each was accepted; none for a tell, a greeting or an origin run (zero-call runs). */
  call_seqs: string[] | null;
  /** Its origin, when it answers no call but was made from a message (agents/origin.ts): a reply nobody asked for, or a 重试 of one. */
  origin_seq: string | null;
  /** It was held back at an earlier attempt and is not admitted yet (`held_back_by`). */
  marked: boolean;
  /** Its owner asked it to stop while it ran (runs.ts `stopRun`). */
  stop_asked: boolean;
  /** Whose message called for it. A group opening answers a notice, never a person's words; a timer's reply, the clock (agents/timers). */
  triggered_by: "human" | "agent" | "notice" | "timed";
  /**
   * A reply `告诉他们` queued (`whisper_id`): it answers nobody's call — what it covers is merely the group's latest message
   * when it was queued, anyone's — so `begin` holds none of it to the block rule; a call meanwhile waits behind it.
   */
  told: boolean;
  /** A new Agent's first reply (`agent_runs.greets`, conversation.ts `createAgent`): told to greet its owner. */
  greets: boolean;
  /** The reply queued as its owner confirmed a proposal (`agent_runs.confirms`, conversation.ts `queueConfirmation`): told to say the settings are in effect. */
  confirms: boolean;
  /** Only read when planning an answer in the owner's conversation (persona.ts `missedConfirmationSql`). */
  missed_confirmation?: boolean;
  /** Whose call it answers (`agent_runs.caller_id`): a social run's one visitor; null when not known. */
  caller_id: string | null;
  /** An automatic retry (runs.ts `scheduleAutoRetry`): the run of its original call; null for an original. */
  retry_of: string | null;
  follow_up_of: string | null;
  /** How many automatic attempts came before it (0: none, an original or the owner's own 重试). */
  auto_attempt: number;
  /** An automatic retry: when its original call was made (the start bound, `AUTO_RETRY_WINDOW_MS`); else null. */
  original_at: Date | null;
  /** The reply had produced something before it was lost: its acknowledgement posted, or a tool round completed. */
  progressed: boolean;
  /** The run is in a social conversation (`agent_social`): how an ended access is recorded (`interruptionEnd`). */
  social: boolean;
  group_turn: boolean;
  /** The errand the run serves (errands, migration 079); null for every other run. */
  errand_id: string | null;
  /** What the run is of its errand (`agent_runs.errand_step`, `errand_report`, `errand_turn`, `errand_revision`); null without one. */
  errand_step: ErrandStep | null;
  errand_report: ReportKind | null;
  errand_turn: number | null;
  errand_revision: number | null;
  errand_thread_seq: string | null;
  /**
   * Task TZ: the stored zone of its caller, or of its owner when it has none (`accounts.time_zone`, migration 090; null when not known) —
   * the zone of whom it answers for every run but an errand's turn to the other side (`hearerOf`). Read in this same statement (no
   * statement more, no lock more), through `to_jsonb`, so that it is null on a schema without the column rather than an error.
   */
  hearer_zone: string | null;
  /**
   * The Agent's look (task L3; agents/look-store.ts): its state and description, null with no picture (no row, or state `none`). Read by
   * the begin's state read alone (`lookStateSql`: no statement more, no lock more), absent from every other; whether its reply is told of it
   * is `lookHere`'s. `readers`: every person reading the run's conversation now (its current human members) may see the look.
   */
  look?: { state: "private" | "shown"; description: string; readers: boolean } | null;
  first_look?: FirstLook | null;
  tap_only?: boolean | null;
  /** Its owner's taps on whom an errand is for (choices.ts `Choice.who`), by their seqs (`POINTED`). */
  pointed?: string[] | null;
}
// A queued call survives a switch change. Read its kind under the existing run lock,
// including on a retry. A relay does not turn a tap into a typed human instruction.
export const TAP_ONLY = `, (select bool_and(m.kind = 'tap') from messages m join principals p on p.id = m.sender_id
  where m.conversation_id = agent_runs.conversation_id and m.seq = any(coalesce(agent_runs.call_seqs, array[agent_runs.covers_seq]))
    and p.kind = 'human') as tap_only`;
/** Its owner's taps on whom an errand is for (`RunState.pointed`): read where buttons are on, in the Agent's own conversation alone. */
export const POINTED = `, (select array_agg(m.seq::text order by m.seq) from messages m join message_cards c on c.answer_id = m.id join messages q on q.id = c.message_id
    where m.conversation_id = agent_runs.conversation_id and m.seq = any(agent_runs.call_seqs) and m.kind = 'tap'
      and m.sender_id = agent_runs.owner_id and c.agent_id = agent_runs.agent_id and q.body -> 'card' ? 'who') as pointed`;
export const RUN_STATE =
  "status, covers_seq::text, interrupted, lane, call_seqs::text[] as call_seqs, origin_seq::text as origin_seq, held_back_by is not null as marked, stop_asked, whisper_id is not null as told, triggered_by, caller_id, greets, confirms, retry_of, follow_up_of, auto_attempt, progressed, " +
  "errand_id, errand_step, errand_report, errand_turn, errand_revision, errand_thread_seq::text as errand_thread_seq, " +
  "case when auto_attempt > 0 then (select o.created_at from agent_runs o where o.id = agent_runs.retry_of) end as original_at, " +
  "coalesce((select sc.type = 'agent_social' from conversations sc where sc.id = agent_runs.conversation_id), false) as social, " +
  // Recovery also runs on schemas older than 128. Read the optional revision only for a possible owner-paid group turn.
  "case when lane = 'own' and caller_id is null then to_jsonb(agent_runs) ->> 'agent_group_revision' is not null else false end as group_turn, " +
  "(select to_jsonb(za) ->> 'time_zone' from accounts za where za.principal_id = coalesce(agent_runs.caller_id, agent_runs.owner_id)) as hearer_zone";
/**
 * The look's column (task L3), read by the begin's state read alone (`lockRun`'s `withLook`): every other read of a run's state — its
 * end, recovery, the sweep — reads exactly what it read before, also on a schema older than 089's `agent_looks` (errands-m2-084.test.ts
 * runs recovery on 084's). With it, whether every person reading the run's conversation now — its current human members — may see the
 * look (`lookSeenSql`, the rule the picture is served by): a reply is read by all of them, so a member the owner blocked, or who blocks
 * the Agent, is never told in words what the picture would not show them (review LOOK-3). `socialOn`: the switch, as `lookSeenSql` takes it.
 */
export const lookStateSql = (socialOn: string): string =>
  `, (select jsonb_build_object('state', lk.state, 'description', lk.description, 'readers', ${lookReadersSql(socialOn)})
      from agent_looks lk where lk.agent_id = agent_runs.agent_id and lk.state <> 'none') as look`;

/**
 * What a social reply was shown of its owner's notes — or, for a reply in the owner's own conversation, the NEW notes it carried
 * (越用越懂你 T0.2) —, written with its admission (null when empty, also over an earlier attempt's): the one write, in-site step 3's and an
 * external run's admission step's (S1 fix round 1). Nothing for a group's run.
 */
export async function writeShownNotes(t: Tx, runId: string, social: { shown: readonly ShownNote[] } | null): Promise<void> {
  if (social === null) return;
  await t.query("update agent_runs set shown_notes = $2::jsonb where id = $1", [runId, social.shown.length > 0 ? JSON.stringify(social.shown) : null]);
}

/** What an external run's row says it is (S1 fix round 1, C1): read with `RUN_STATE` under its lock by the external paths only. */
export interface RunIdentity {
  run_agent_id: string | null;
  run_owner_id: string;
  run_conversation_id: string;
  run_producer: string;
  /** (S1 fix round 2) Admitted already: its billing written (`admitExternal`). */
  run_admitted: boolean;
  /**
   * Which preparer holds it (`agent_runs.prepared_by`, migration 103): written at its PLAN's first step, before anything is loaded (S2,
   * carried K3), and with its admission; null while no preparer has planned it.
   */
  run_prepared_by: string | null;
  /** Offered to its product (S2). */
  run_offered: boolean;
}
export const RUN_IDENTITY =
  ", agent_id as run_agent_id, owner_id as run_owner_id, conversation_id as run_conversation_id, producer as run_producer, " +
  "billing is not null as run_admitted, prepared_by as run_prepared_by, offered_at is not null as run_offered";

/**
 * (S1 fix round 2, I3; S2, carried K3) Whether the external run's row, locked, is another preparer's — held by a preparer that is not
 * `preparer` (from its plan's first step: still loading, admitted, or offered by it), or offered with no preparer named — so that nothing
 * of it may be planned, admitted, served or ended here. A row no preparer holds is the one's that holds its lock; a row `preparer` holds
 * stays its own (its retry, its give-up, its re-offer once an offer expired).
 */
export const takenFrom = (row: RunIdentity, preparer: string): boolean => (row.run_prepared_by !== null ? row.run_prepared_by !== preparer : row.run_offered);
/**
 * An external run's ticket is handed in by its caller (S2), never read by a claim: before anything of it is planned, admitted or ended, the
 * row locked must be exactly the ticket's — its Agent, its owner (the Agent's), its conversation — and of an external Agent (its frozen
 * `producer`). Else nothing is done (thrown: the transaction rolls back): a ticket naming the Agent's own conversation for a visitor's run
 * would plan the owner's private history and pass admission's checks of the Agent.
 */
export function ticketIsRow(run: RunTicket, agent: Pick<AgentRow, "id" | "ownerId">, row: RunIdentity): void {
  if (
    row.run_agent_id !== run.agentId ||
    row.run_agent_id !== agent.id ||
    row.run_owner_id !== run.ownerId ||
    row.run_owner_id !== agent.ownerId ||
    row.run_conversation_id !== run.conversationId ||
    row.run_producer !== "external"
  ) {
    throw new Error(`external run ${run.id}: its ticket is not its row`);
  }
}

/**
 * How a run its mark `interrupted` ended is recorded: `cancelled` with the mark as its reason. One exception (Controller ruling
 * 2026-11-24 (B-3 dispatch); integration): a GROUP run whose access ended (`access_ended`: the ending found no call it answers left,
 * social/agent-contacts.ts `endGroupCalls`, or the operator disabled its Agent) ends quietly, with no error, as a group run left with
 * no call does at `begin` (`BLOCKED_SINCE`) and at its post. `access_ended` as a recorded reason is a social run's.
 */
export const interruptionEnd = (state: Pick<RunState, "interrupted" | "social">): RunEnd =>
  state.interrupted === "access_ended" && !state.social ? { status: "cancelled" } : { status: "cancelled", error: state.interrupted! };

/**
 * An automatic retry that would START more than `AUTO_RETRY_WINDOW_MS` after its original call was made (held back by
 * admission, or queued while the service was down): it is not started — it ends as the ordinary failure, which the owner
 * may retry and the members see as 暂时无法回复; never passing, so nothing tries it again.
 */
export const RETRY_TOO_LATE: RunEnd = UNAVAILABLE;

/** One line per automatic retry made, run, or given up (README "Metrics in the log"): counts only, never what was said. */
export function countRetry(log: Partial<Pick<FastifyBaseLogger, "info">>, retried: AutoRetry): void {
  if (retried === null) return;
  if ("retry" in retried) log.info?.({ metric: "auto_retry_scheduled", attempt: retried.attempt }, "agent run: failed for a passing reason; the system tries it again");
  else log.info?.({ metric: "auto_retry_gave_up", why: retried.gaveUp }, "agent run: failed for a passing reason; not tried again");
}

/**
 * How a run that ended `end` is recorded: as it ended — but a new Agent's hello (`greets`, a persona given: `setUp` false) or a
 * confirmation's reply (`confirms`) that failed is `cancelled` with no error, so no failure and no 重试 is shown: there is simply no
 * Agent message, and the client's hint invites its owner to write (principle P2: never a fixed line in its place). A set-up greeting's
 * failure is recorded as it was (`setUp`). Settlement reads the end as it was.
 */
export const quietGreeting = (end: RunEnd, state: Pick<RunState, "greets" | "confirms" | "triggered_by">, agent: { persona: string } | null): RunEnd =>
  (((state.greets && !setUp(agent)) || state.confirms) && end.status === "failed") || quietTimed(end, state) ? { status: "cancelled" } : end;

/**
 * A timer's reply its owner's points could not pay (agents/timers): nothing is shown in the room — no failure, no 重试 — and the timer
 * remembers that its moment did not run for want of points (`agent_timers.missed`, which its list shows). Its next moment comes as usual.
 */
export const quietTimed = (end: RunEnd, state: Pick<RunState, "triggered_by">): boolean => state.triggered_by === "timed" && end.status === "failed" && end.error === "no_quota";

/**
 * Whether a greeting starts the set-up (no persona yet): its failure IS shown (owner, 2026-12-04) — the person who just pressed 创建 is
 * never left with nothing: the chat's ordinary failed-reply state, which says that any message starts the set-up. A hello (a persona
 * given) that fails stays quiet (`quietGreeting`): nothing was promised beyond the page's line, which simply goes away. Its Agent not
 * known: quiet.
 */
const setUp = (agent: { persona: string } | null): boolean => agent !== null && agent.persona === "";

/**
 * How a run is recorded, from what is true under `lockAgent` rather than what the worker could tell (an owner's stop
 * and a pause look alike to it): a reply that was posted stands — `done`, or `stopped` by its owner — whatever happened
 * to the Agent after; a run its Agent's pause, delete or leaving the run's group (`agent_removed`) interrupted, and that
 * posted nothing, is `cancelled` with that
 * reason (also when the Agent was resumed meanwhile); a refused post is `cancelled` for the Agent's state — deleted,
 * paused, or no longer a member of the run's group (`removed`).
 */
/**
 * Key billing, a run's end (the controller's ruling of 2026-12-08, after the review of the errands page): an external run launched on the
 * KEY with a budget (`external_launch` `key`, `external_budget_micro`: a stranger's words, hub.ts `offer`) whose product SHOWED it had
 * the run (`progressed`, fix wave W3: `accepted_at` is written before the connector even receives `run.accepted`, so a socket drop there
 * starts nothing — the evidence is the connector's first heartbeat naming the run after acceptance, which it sends only for a run it
 * started, or any frame of the run but a failure saying the product never got the message; hub.ts `heartbeat`, `arrived`, `reportCost`)
 * and that ends with NO cost reported counts its budget — the most that launch was allowed to spend of its owner's one number for
 * others — never the 6-point nominal: a launch killed at its reply time, by an
 * interjection, a 停止, a 断开, a lost lease, or one whose answer came after its lease was lost (answered `run.stale`, which writes
 * nothing), would otherwise spend the owner's key uncounted. A reported cost is written before its frame's end, under the fence
 * (hub.ts `reportCost`), so this keeps it. Spliced into the ONE end statement of an external run (`recordIn` with `external`), never an
 * in-site one; a run that was never accepted, or shown started, and a run with no budget are unchanged (the nominal). A late frame of the
 * same offer that reports a cost replaces a charge still exactly the budget (hub.ts `lateCost`).
 */
export const KEY_COST_AT_END =
  ", external_cost_micro = coalesce(r.external_cost_micro, case when r.external_launch = 'key' and r.progressed and r.source = 'external' then r.external_budget_micro end)";

export function recorded(end: RunEnd, s: { posted: boolean; interrupted: Interruption | null; social: boolean; agent: AgentRow; removed: boolean }): RunEnd {
  if (s.posted) return end.status === "stopped" ? end : { status: "done" };
  if (s.interrupted) return interruptionEnd(s);
  if (end.status === "cancelled" && end.error === undefined) {
    if (s.agent.deleted) return { status: "cancelled", error: "agent_deleted" };
    if (s.agent.paused) return { status: "cancelled", error: "agent_paused" };
    if (s.removed) return REMOVED;
  }
  return end;
}

/**
 * Whether a social run's one caller may still reach its Agent (plan B7a; the errands plan extends it with the errand a run serves):
 * `reach(caller, Agent, 'social')`, and no other caller than a visitor: a social run is always lane `others`, its caller a person
 * who is not the Agent's owner (the owner's message interjects, it never calls: `triggerInSocial`). A run with no caller, the
 * owner as caller or another lane is refused outright (`no_access`), so no social run can carry the owner's authority or run
 * unbounded. Anything but `ok` ends the run `access_ended` before any call.
 */
export async function runAccess(t: Tx, agent: AgentRow, state: Pick<RunState, "caller_id" | "lane">, config: Pick<Config, "social">): Promise<"ok" | "no_access" | "gone" | "blocked" | "barred"> {
  if (state.caller_id === null || state.caller_id === agent.ownerId || state.lane !== "others") return "no_access";
  return reach(t, state.caller_id, agent.id, "social", config);
}

/** A tool did something on the extra turn, or what it found was told there. Match just the announcement. In particular an
 * unsupported delivery claimed by the follow-up itself is a separate fact in history. */
export async function keptAction(q: Queryable, parent: string, conversationId: string, agentId: string): Promise<void> {
  await q.query(`update messages set body = body - 'unkept'
    where conversation_id = $1 and sender_id = $2 and client_txn = $3 and body ->> 'unkept' = 'action'`,
    [conversationId, agentId, parent]);
}

/** Mirror the dispatch on the original record if it is still kept. Only a record of a follow-up has this key, in every version
 * since it exists: naming a version here would miss the next one, and a parent written before a deploy. */
export async function acted(t: Tx, parent: string): Promise<void> {
  await t.query(`update agent_runs set diagnostics = jsonb_set(diagnostics, '{promise,acted}', 'true')
    where id = $1 and diagnostics -> 'promise' ->> 'followed_up' = 'true'`, [parent]);
}

/** A run's flags as an attempt starts. */
export const freshFlags = (): RunFlags => ({ stop: false, silenced: false, place: "own", mark: null, money: null, model: null, leftOut: null, tools: null, shownNotes: 0, roundsWithResults: 0, material: false, toldMaterial: false, errand: null, asked: false, coverage: null, filesRead: null });
