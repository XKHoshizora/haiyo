// Recovery at startup, release of clamped runs and the periodic sweep for stale runs.
import type { FastifyBaseLogger } from "fastify";
import type { BlobStore } from "../../attachments/blob.ts";
import type { Config } from "../../config.ts";
import type { ConversationEvents } from "../../conversations/events.ts";
import type { Db, Tx } from "../../db.ts";
import { isBusy } from "../../errors.ts";
import { settle } from "../../metering/settle.ts";
import type { WithExternal } from "../external/authority.ts";
import { closeOfRun, retirePictures, storedOfRun } from "../../images/records.ts";
import { ledgerOn } from "../../images/settings.ts";
import type { StoredMessage } from "../../messages/model.ts";
import { postPictureAlone } from "../conversation.ts";
import { BUSY, failedEnd, NOTHING, type RunEnd } from "../runtime/port.ts";
import {
  consumeIdle,
  idlePairs,
  nextOf,
  noneTold,
  RUN_COLUMNS,
  scheduleAutoRetry,
  takeDeferred,
  transientFailure,
  withStartedOver,
  withTellable,
  toWireRun,
  type Announced,
  type RunRow,
} from "../runs.ts";
import { lockAgent } from "../store.ts";
import { timedRunEnded } from "../timers/store.ts";
import { clampForbids, clampForbidsSql, clampParams, queueClamp } from "../../errands/basis.ts";
import { reportWritten } from "../../errands/store.ts";
import { finishGroupTurn } from "../friends/groups.ts";
import type { DbAgentPort } from "../port-impl.ts";
import type { Recovered } from "./types.ts";
import { ACCESS_ENDED, keeperTurn, type RunState, RUN_STATE, interruptionEnd, countRetry, quietGreeting, keptAction, acted } from "./state.ts";
import { errandAfterEnd, lockErrandOf, lockOwedHere, lockThreadOf } from "./errands.ts";

/**
 * Recovery at start-up, before the worker starts (README "Agents and runs"; spec 6.4, 6.5): every run the previous
 * process left `running` — its call, if it had one, died with it — is ended without a model call, each in a
 * transaction of its own under the locks `finish` takes (the run's own conversation row and the Agent's `agents` row,
 * then the run's, then the account's; a persona draft has no Agent: its run row, then the account). A draft has no
 * message either, so it always ends as the last case:
 * - its reply had been posted in its conversation (the stop fell between post and finish): `done`, or `stopped` when
 *   the message says so;
 * - else, its Agent's pause, delete or leaving the run's group had interrupted it: `cancelled` with that reason;
 * - else `failed`, `provider_unavailable`, retryable.
 * In the same transaction its hold is released by a settlement that costs nothing (whatever the upstream reported died
 * with the process: no tokens, all forgiven) — unless it already has its usage record: it is never settled twice. A failed
 * one lost mid-call is tried again by itself when it may be (`scheduleAutoRetry`, which takes the slot first); otherwise, in
 * the same transaction, what waited behind it is taken (runs.ts `takeDeferred`: queued, for the worker about to start) —
 * each waiting call answered exactly once, whatever crashed when (a call leaves the table in the transaction that queues its
 * reply). Queued runs are left as they are. Then the calls left waiting with nothing active (an ending of access that crashed
 * before its next step: `consumeIdle`) are taken, each pair in a transaction of its own. Nothing is pushed (no socket can be open
 * yet): a client learns the state from `GET …/run`. A run that cannot be recovered is logged and left for the stale-run sweep or
 * the next start. Returns how many runs were recovered. The same ending, while the service runs, is `DbAgentPort.releaseRun` (one
 * transaction of `recoverRun`). An external Agent's running run (`producer` `external`, migration 103) is not this process's: its
 * outcome is the External hub's (lease, deadline: S2), never "lost mid-call" — it is passed by.
 */
export async function recoverRuns(
  db: Db,
  config: Config,
  log: Pick<FastifyBaseLogger, "error" | "warn"> & Partial<Pick<FastifyBaseLogger, "info">>,
  now: () => Date = () => new Date(),
  /**
   * Pictures in chat (design 2026-12-07 §5): whether the picture ledger is read (`IMAGES.enabled`, or a start that found records an
   * earlier run with the switch on left open): a run lost with its picture stored posts it alone and is charged for it; its other open
   * records are closed. Absent: as the configuration says. `blobs`: where a discarded picture's file is retired at once (without
   * it the attachment sweep takes it).
   */
  pictures: boolean = ledgerOn(config),
  blobs?: BlobStore,
  /**
   * Where a picture posted alone as a lost run's reply is published once its transaction has committed (IMG-15), as any message of the
   * Agent's — no socket is open yet, but the phones' push hears of it (push/notify.ts listens to every published message). Absent:
   * nothing is published.
   */
  conversations?: Pick<ConversationEvents, "publish">,
): Promise<number> {
  // Errands (B3; plan X22, T26): the moment replies began to be marked `material` — written once, at the first start that knows the
  // mark, and never again: the opening reads only the Agent's replies after it.
  await db.query("insert into errand_marks (key) values ('material_since') on conflict (key) do nothing");
  // An external Agent's running run is the hub's, passed by — while the external seam is on. Without it (`config.external` absent) no
  // hub exists to end one, so every running run is this process's and the statement is as it always was: it names no column of the
  // external Agents' migrations (the rollback walk of tests/errands-m2-084.test.ts starts up on a schema from before them).
  const hub = (config as WithExternal).external !== undefined;
  const { rows } = await db.query<{ id: string }>(`select id from agent_runs where status = 'running'${hub ? " and producer = 'site'" : ""} order by started_at, id`);
  let recovered = 0;
  for (const run of rows) {
    try {
      // Nothing is announced: no socket can be open yet, and the worker starts after this. (A picture posted alone is published.)
      const done = await db.tx((t) => recoverRun(t, config, run.id, log, now, false, pictures));
      if (done === null) continue;
      recovered++;
      countRetry(log, done.retried);
      if (conversations && done.resumed) conversations.publish({ messages: [done.resumed], conversations: [] }, log);
      if (blobs && done.retire && done.retire.length > 0) await retirePictures({ db, blobs }, done.retire, log);
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not be recovered at start-up; it stays running until the stale-run sweep or the next start releases it");
    }
  }
  // S0b fix round 2, item A: an errand ticket the clamp forbids, queued before it existed, is ended here whatever the errands switch —
  // so none is ever claimed (with errands on the claim ends one itself, `claimNext`). Nothing is announced: no socket is open yet.
  await endClampedQueued(db, config, log);
  for (const pair of await idlePairs(db)) {
    try {
      await db.tx((t) => consumeIdle(t, pair.agentId, pair.conversationId, config));
    } catch (err) {
      log.error({ err, agentId: pair.agentId, conversationId: pair.conversationId }, "agent run: the calls waiting for an Agent could not be taken at start-up; the stale-run sweep tries again");
    }
  }
  return recovered;
}

/**
 * S0b fix round 2, item A: every queued errand ticket the clamp forbids (basis.ts `clampForbidsSql` under this configuration's
 * `queueClamp`), each ended in a transaction of its own (`endClampedRun`). One that cannot be ended is logged and left queued: the claim
 * passes over it, and the next claim (or start) tries again. One statement when there is none.
 */
export async function endClampedQueued(db: Db, config: Config, log: Pick<FastifyBaseLogger, "error">): Promise<Array<Pick<Recovered, "runs" | "told" | "errand">>> {
  const { rows } = await db.query<{ id: string }>(
    `select r.id from agent_runs r where r.status = 'queued' and r.purpose = 'reply' and ${clampForbidsSql("r", "$1::int")} order by r.created_at, r.id`,
    clampParams(queueClamp(config.errands.turnsPerSide)),
  );
  const out: Array<Pick<Recovered, "runs" | "told" | "errand">> = [];
  for (const { id } of rows) {
    try {
      const done = await db.tx((t) => endClampedRun(t, config, id));
      if (done !== null) out.push(done);
    } catch (err) {
      log.error({ err, runId: id }, "errand run: a ticket the clamp forbids could not be ended; the claim passes over it and tries again");
    }
  }
  return out;
}

/**
 * One queued ticket the clamp forbids, ended without ever starting (S0b fix round 2, item A), under the locks a run's end takes (its
 * conversation's and Agent's rows, its errand's, then its own): `cancelled`, `access_ended` — the outcome the plan gives a clamped step
 * refused at its begin — with no `started_at`, nothing held or settled (a queued run holds nothing); then its errand's end as any run's
 * (`errandAfterEnd` → the engine's `runEnded`: a step or answer owed again, and under the clamp left owed), then what waited behind it
 * (`takeDeferred`). Null when it is no longer queued or no longer forbidden.
 */
async function endClampedRun(t: Tx, config: Config, runId: string): Promise<Pick<Recovered, "runs" | "told" | "errand"> | null> {
  const of = (
    await t.query<{ agent_id: string | null; conversation_id: string | null; errand_id: string | null }>("select agent_id, conversation_id, errand_id from agent_runs where id = $1", [runId])
  ).rows[0];
  if (!of || of.agent_id === null || of.conversation_id === null) return null;
  const conversationId = of.conversation_id;
  const agent = await lockAgent(t, of.agent_id, conversationId);
  const errand = await lockErrandOf(t, runId, of.errand_id);
  const owes = errand !== null && config.errands.enabled ? await lockOwedHere(t, agent.id, conversationId) : false;
  const state = (await t.query<RunState>(`select ${RUN_STATE} from agent_runs where id = $1 for update`, [runId])).rows[0];
  if (state?.status !== "queued" || !clampForbids(state, queueClamp(config.errands.turnsPerSide))) return null;
  const updated = await t.query<RunRow>(`update agent_runs as r set status = 'cancelled', error = 'access_ended', finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [runId]);
  await withTellable(t, updated.rows, config.whispers.elsewhereTtlHours);
  const ended: Announced = { ownerId: agent.ownerId, conversationId, run: toWireRun(updated.rows[0]!) };
  const errandNext = await errandAfterEnd(t, config, { id: runId, agentId: agent.id, conversationId }, state, errand, ACCESS_ENDED, owes);
  const { run: next, ...told } = await takeDeferred(t, agent, conversationId, Number(state.covers_seq ?? 0), config);
  return { runs: next ? [ended, next] : [ended], told, errand: errandNext };
}

/**
 * A lost run's stored picture posted alone (`post`: `postPictureAlone`), in a savepoint of recovery's transaction (H4): a failure of its
 * own — a statement the database refuses, a check of the capture — is rolled back to before it (no message, nothing charged) and answered
 * `"failed"`, so that the run still ends (`BUSY`, the picture discarded by `closeOfRun`): a failure that repeats would otherwise fail every
 * recovery of the run for good, leaving it running with its holds. A database that is busy (`isBusy`) or gone fails the whole recovery,
 * as before, for the next one (the stale-run sweep's, the next start's) to try again: the picture is posted then, once. A deadlock or a
 * serialization failure (H-C) passes in a moment and is never rethrown — that would leave the run `running`, its holds standing, until
 * the stale-run sweep —: the post is tried once more in place, after the rollback to the savepoint, and only then given up.
 */
async function pictureAloneOrNot(t: Tx, runId: string, log: Pick<FastifyBaseLogger, "warn">, post: () => Promise<StoredMessage | null>): Promise<StoredMessage | null | "failed"> {
  for (let attempt = 1; ; attempt++) {
    await t.query("savepoint picture_alone");
    let posted: StoredMessage | null;
    try {
      posted = await post();
    } catch (err) {
      if (isBusy(err)) throw err;
      // (A connection that is gone fails here too: the whole recovery fails, and the run is the next one's.)
      await t.query("rollback to savepoint picture_alone");
      await t.query("release savepoint picture_alone");
      if (attempt === 1 && PASSING.has((err as { code?: unknown }).code as string)) continue;
      log.warn({ runId, metric: "picture_alone_failed", failure: err instanceof Error ? err.name : typeof err }, "agent run: its stored picture could not be posted by recovery; the run ends without it (nothing charged)");
      return "failed";
    }
    await t.query("release savepoint picture_alone");
    return posted;
  }
}
/** A deadlock (`40P01`) or a serialization failure (`40001`): a statement's failure that passes once it is tried again. */
const PASSING = new Set(["40P01", "40001"]);

/**
 * One run of `recoverRuns` (and of `sweepStaleRuns`, `releaseRun`): null when it was no longer running (or does not
 * exist), else what to tell its owner — the run as it ended and the reply queued for what waited behind it (or its automatic
 * retry), if any, both in the run's own conversation (a draft has no conversation: nothing) — and the notices deciding that reply
 * appended there. The run's Agent and conversation are read from its row first (they never change), so that the locks are taken
 * in their order: that conversation's row and the `agents` row, then the run's, then (`settle`, `takeDeferred`) the owner's
 * `accounts` row. `progress`: a release's
 * knowledge that the reply had produced something, beside its row's `progressed` (a lost run is passing only without both).
 * `clock`: read once here, for what the run's end records — and again by a picture's capture once it holds the owner's account row
 * (`postPictureAlone`: the site day AT CAPTURE, IMG-6r).
 */
export async function recoverRun(t: Tx, config: Config, runId: string, log: Pick<FastifyBaseLogger, "warn">, clock: () => Date, progress = false, pictures = false): Promise<Recovered | null> {
  const now = clock();
  const of = (
    await t.query<{ agent_id: string | null; conversation_id: string | null; errand_id: string | null }>("select agent_id, conversation_id, errand_id from agent_runs where id = $1", [runId])
  ).rows[0];
  if (!of) return null;
  // A reply has its Agent and conversation; a persona draft has neither.
  const reply =
    of.agent_id !== null && of.conversation_id !== null
      ? { agent: await lockAgent(t, of.agent_id, of.conversation_id, (config as WithExternal).external?.standingSql), conversationId: of.conversation_id }
      : null;
  // A run that serves an errand: the errand's row before the run's (L2). Any other reply, while errands are on: what an errand owes of
  // its Agent here (it may be the asking reply, lost before its end took it), locked before the run's row too.
  // (R1 fix round 2, finding 10: once reports go by obligation, an errand run's whole thread first, in id order — `lockThreadOf`.)
  if (reply !== null && config.errands.enabled) await lockThreadOf(t, reply.conversationId, of.errand_id);
  const errand = reply === null ? null : await lockErrandOf(t, runId, of.errand_id);
  const owes = reply !== null && of.errand_id === null && config.errands.enabled ? await lockOwedHere(t, reply.agent.id, reply.conversationId) : false;
  const state = (await t.query<RunState>(`select ${RUN_STATE} from agent_runs where id = $1 for update`, [runId])).rows[0];
  if (state?.status !== "running") return null;
  let posted =
    reply === null
      ? null
      : (
          await t.query<{ stopped: boolean | null; seq: string }>(
            "select (body ->> 'stopped') = 'true' as stopped, seq::text from messages where conversation_id = $1 and sender_id = $2 and client_txn = $3",
            [reply.conversationId, reply.agent.id, runId],
          )
        ).rows[0];
  // Pictures in chat (design 2026-12-07 §5, "Recovery resumes the record"): a run lost with its picture `stored` and no reply posted
  // posts the picture alone as its reply, captured in this transaction (`postPictureAlone`) — where the run's own post would still be
  // allowed; where it would not (the Agent paused, deleted or removed, the run interrupted, its call no longer standing), where its post
  // fails for a reason of its own (`pictureAloneOrNot`: the run then ends `busy`), and for every other record of the run still open, the
  // record is closed and released (`closeOfRun`). Before the run is settled.
  let resumed: StoredMessage | null = null;
  let retire: string[] = [];
  /** The picture's post alone failed for a reason of its own: the run ends `busy`, without it (H4). */
  let lostPicture = false;
  if (pictures && reply !== null) {
    const stored = posted ? null : await storedOfRun(t, runId);
    if (stored !== null) {
      const alone = await pictureAloneOrNot(t, runId, log, () => postPictureAlone(t, reply.agent, reply.conversationId, { id: runId, interrupted: state.interrupted }, stored, config, clock));
      if (alone === "failed") lostPicture = true;
      else resumed = alone;
    }
    if (resumed !== null) {
      posted = { stopped: false, seq: String(resumed.seq) };
      // The store can commit before the tool returns to the worker. A picture that recovery
      // actually posts is the same result. A stored picture it must discard proves no delivery.
      if (state.follow_up_of) {
        await keptAction(t, state.follow_up_of, reply.conversationId, reply.agent.id);
        await acted(t, state.follow_up_of);
      }
    }
    retire = await closeOfRun(t, runId);
  }
  // An errand's report run whose report's row stands (its post wrote it, then the process died before its end) wrote what it was for:
  // recorded `done`, as the engine takes it (fix round 2, ruling 9b; the store's `reportWritten`). Only a report run reads it.
  const reported = !posted && errand !== null && state.errand_step === "report" && state.errand_report !== null && (await reportWritten(t, runId));
  const end: RunEnd = posted
    ? { status: posted.stopped === true ? "stopped" : "done" }
    : reported
      ? { status: "done" }
      : state.interrupted
        ? interruptionEnd(state)
        : lostPicture
          ? BUSY
          : failedEnd("provider_unavailable", { kind: "lost", progress: state.progressed || progress });
  // Conversation, Agent, run, then the group before the account, as in recordIn. A post found by its transaction id
  // already changed the list in that post's transaction. Recovery has nothing to pay a second time.
  if (!posted && reply && keeperTurn(state)) {
    await finishGroupTurn(t, { id: runId, agentId: reply.agent.id, conversationId: reply.conversationId });
  }
  // A run settled already had its hold released with its record.
  const settled = (await t.query("select 1 from usage_records where run_id = $1", [runId])).rowCount !== 0;
  if (!settled) await settle(t, config, runId, null, NOTHING, end.status, new Date(), { forgiveAll: true, log });
  const kept = quietGreeting(end, state, reply?.agent ?? null);
  const error = kept.status === "failed" || kept.status === "cancelled" ? (kept.error ?? null) : null;
  const updated = await t.query<RunRow>(`update agent_runs as r set status = $2, error = $3, finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [
    runId,
    kept.status,
    error,
  ]);
  if (reply === null) return { runs: [], told: noneTold(), charged: null, retried: null, errand: null };
  const { agent, conversationId } = reply;
  // (A timer's reply: its timer learns what became of that moment, as at any other end — settlement.ts `recordIn`.)
  const timed = state.triggered_by === "timed";
  if (timed && (posted || kept.status === "failed")) await timedRunEnded(t, runId, posted ? "posted" : "failed");
  await withTellable(t, updated.rows, config.whispers.elsewhereTtlHours);
  if (conversationId === agent.conversationId) await withStartedOver(t, updated.rows);
  const ended: Announced = { ownerId: agent.ownerId, conversationId, run: toWireRun(updated.rows[0]!, undefined, { social: state.social }) };
  // A run the service lost mid-call failed for a passing reason: the system tries it again by itself (runs.ts
  // `scheduleAutoRetry`), the retry keeping its assignment and taking the slot first (never one its owner asked to stop: a stop of
  // a run nobody here works on releases it so). Otherwise THE consumption takes what waited behind it, in this transaction.
  const retried = transientFailure(end) && !state.follow_up_of && !keeperTurn(state) && !state.stop_asked ? await scheduleAutoRetry(t, runId, agent, conversationId, now, config) : null;
  // Errands (B2b): the engine for a run that serves one (a run lost to a restart is run again once); for any run, what an errand owes
  // of the Agent here, before what waited.
  const errandNext = retried !== null && "retry" in retried ? null : await errandAfterEnd(t, config, { id: runId, agentId: agent.id, conversationId }, state, errand, end, owes);
  const { run: next, ...told } = retried !== null && "retry" in retried ? nextOf(null) : await takeDeferred(t, agent, conversationId, Number(state.covers_seq ?? 0), config);
  return {
    runs: next ? [ended, next] : [ended],

    told,
    charged: posted ? { conversationId, ownerId: agent.ownerId, seq: Number(posted.seq) } : null,
    retried,
    errand: errandNext,
    ...(resumed !== null ? { resumed } : {}),
    ...(retire.length > 0 ? { retire } : {}),
    ...(timed ? { timed } : {}),
  };
}

/**
 * How long a run must have been `running` before the stale-run sweep may release it: longer than any live run can be —
 * twice the longer of a call's time limit (`AGENT_RUN_TIMEOUT_MS`) and a reply's tools' (`TOOLS.runTimeoutMs`: the
 * reading of its attachments, then its call or its tools), the far ceiling of a reply whose model may think
 * (`MODEL_CALL_CEILING_MS`: no clock but that one cuts its calls), and a minute for posting and recording. With the
 * defaults 2 × max(120 s, 300 s) + 30 min + 60 s: 41 minutes. (Only a run of ANOTHER process waits for it: this
 * process's own are never swept, and a process that starts recovers what the one before it left at once.)
 */
export const staleAfterMs = (config: { agentRunTimeoutMs: number; tools: Pick<Config["tools"], "runTimeoutMs">; modelCallCeilingMs: number }): number =>
  2 * Math.max(config.agentRunTimeoutMs, config.tools.runTimeoutMs) + config.modelCallCeilingMs + 60_000;

/**
 * The stale-run sweep (README "Agents and runs", Recovery): every run — reply or draft — that is `running`, has been
 * since longer than `staleAfterMs`, and is not one this process is working on (`held`: its worker's runs and its drafts
 * in flight) is released exactly as start-up recovery releases one (`port.releaseRun`: `recoverRun`, each in a
 * transaction of its own under the same locks, on the run's own conversation; its owner is told, the next reply wakes the
 * worker, and its flags are forgotten). Such a run's process died mid-call while another instance kept running (a
 * deploy where two overlap), its stop could not write its end, or its `finish` failed. Every run is bounded well within
 * `staleAfterMs`, so one that is still being worked on elsewhere is past its time: `post` then refuses it
 * (`RunNotRunning`) and nothing is recorded twice. A run that cannot be released is logged and tried again by the next
 * sweep. Returns how many were released. An external Agent's run is passed by, as start-up recovery passes it (`recoverRuns`).
 */
export async function sweepStaleRuns(
  port: Pick<DbAgentPort, "releaseRun"> & Partial<Pick<DbAgentPort, "consumeIdle">>,
  db: Db,
  config: Config,
  log: Pick<FastifyBaseLogger, "error" | "warn">,
  held: (runId: string) => boolean,
): Promise<number> {
  const { rows } = await db.query<{ id: string }>(
    `select id from agent_runs
      where status = 'running' and producer = 'site' and started_at < now() - ($1::bigint * interval '1 millisecond')
      order by started_at, id`,
    [staleAfterMs(config)],
  );
  let released = 0;
  for (const run of rows) {
    if (held(run.id)) continue;
    try {
      if (!(await port.releaseRun(run.id))) continue;
      released++;
      log.warn({ runId: run.id }, "agent run: released by the stale-run sweep (left running by a process that is gone)");
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: the stale-run sweep could not release it; the next sweep tries again");
    }
  }
  // And the calls left waiting with nothing active (an ending made outside the conversation's lock order whose next step was lost).
  if (port.consumeIdle) await port.consumeIdle(await idlePairs(db));
  return released;
}


/**
 * Runs `sweep` once after `initialDelayMs` (default a minute), then every `intervalMs` (default a minute); never two at
 * once. `stop` cancels the timers and waits for a sweep under way.
 */
export function startStaleRunSweep(
  sweep: () => Promise<unknown>,
  log: Pick<FastifyBaseLogger, "error">,
  { initialDelayMs = 60_000, intervalMs = 60_000 }: { initialDelayMs?: number; intervalMs?: number } = {},
): { stop(): Promise<void> } {
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let every: NodeJS.Timeout | undefined;
  const tick = (): void => {
    if (stopped || inFlight) return;
    inFlight = sweep()
      .then(
        () => undefined,
        (err: unknown) => log.error({ err }, "the stale-run sweep failed; it runs again shortly"),
      )
      .finally(() => {
        inFlight = undefined;
      });
  };
  const first = setTimeout(() => {
    tick();
    if (stopped) return;
    every = setInterval(tick, intervalMs);
    every.unref();
  }, initialDelayMs);
  first.unref();
  return {
    async stop() {
      stopped = true;
      clearTimeout(first);
      if (every) clearInterval(every);
      await inFlight;
    },
  };
}
