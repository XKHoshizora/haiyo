import type { FastifyBaseLogger } from "fastify";
import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../messages/model.ts";
import { clampParams, heldBackSql, queueClamp, type Built, type QueueClamp } from "./basis.ts";
import { deliverPending, republishCards, type DeliverDeps } from "./deliver.ts";
import { DERIVES_LATER, refuseReports, reportsBuilt, settleAtPost } from "./engine.ts";
import type { AfterCommit } from "./seams.ts";
import { addDelivery, bindTargetReports, endErrand, lockErrand, owedSql, requeueOnce, takeOwed } from "./store.ts";
import type { EndCause, EndReason, ErrandRow, Side } from "./types.ts";

/**
 * Errands (托办), lane A, A12: the sweep's row conditions (docs/design/2026-11-28-errands-plan.md, A12 and its added sentences; fix round
 * 3's list "For A12"; the run lane's needs). Every input is a durable row or an `errand_marks` key; each condition acts on one errand (or
 * one Agent's slot) in its own transaction with the full lock set of what it does, and reads its condition again under those locks, so
 * a second sweep — or a second process — changes nothing. Never an idle thread. Nothing here logs a text, an id or an error object:
 * counters only.
 *
 * While `ERRANDS.enabled` is false the sweep still runs, doing only the switch condition: one statement on the partial index
 * `errands_live` when no errand is live, and nothing else (the outbox does not deliver while errands are off).
 */

export interface SweepDeps {
  db: Db;
  config: Pick<Config, "errands" | "social">;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** After commit: the runs a condition queued or ended, and the outbox (the `AfterCommit` seam). */
  afterCommit?: AfterCommit;
  /** A held opening that fell due: the service's post (opening.ts `postOpening`: it reads the clock after its locks, ends `lost` past `sweepMs` + 60 s). */
  post(errandId: string): Promise<unknown>;
  /** A notes pass that a crash or a failure left unfinished, started again (notes.ts `startNotesPass`; it takes the lease itself). Not waited for. */
  notesPass(errandId: string): void;
  /** What the outbox needs: the deliveries still pending, and what was stored and never published. */
  conversations?: DeliverDeps["conversations"];
  realtime?: DeliverDeps["realtime"];
  push?: DeliverDeps["push"];
  /** The service's clock (ms): the hold window's, the thread's lifetime's. Default `Date.now`. */
  now?: () => number;
  /** Milestone 2, S0b (basis.ts): what is built — default the constants. Owed runs and due turns are queued under its clamp. */
  built?: Built;
}

/** What one sweep did, by condition (the counts its log line carries). */
export interface Swept {
  switched: number;
  settled: number;
  passes: number;
  owed: number;
  posted: number;
  lost: number;
  expired: number;
  requeued: number;
  listening: number;
  delivered: number;
  republished: number;
}

const LIVE = ["drafting", "holding", "open"] as const;
const isLive = (state: string): boolean => (LIVE as readonly string[]).includes(state);

/**
 * One sweep. The conditions, in this order (numbered as below; expiry runs right after the switches):
 *  1. **the switches** (always): a live errand while `ERRANDS.enabled` or `SOCIAL.enabled` is off — or a cross-owner one while
 *     `ERRANDS.crossOwner` is off — → `unavailable (switch)`; a `done` errand that still listens with a report owed while a switch is off →
 *     the marker cleared (no run can be admitted), and for X's final never written the `done` line. Off (`ERRANDS.enabled` false): nothing
 *     else runs.
 *  6. **expired threads**: `open` past `opened_at + lifetimeHours` → `expired` — before any owed work is admitted (fix round 5, item 3);
 *  2. **unfinished notes passes**: `drafting` with `notes_revision` behind and the lease free → the pass started again (`notesPass`; its
 *     last transaction writes nothing once the errand is no longer live at that revision);
 *  3. **owed runs**: every marker whose Agent has no active run in that marker's conversation → that conversation's row → `takeOwed`;
 *  4. **due holds**: `holding` with `hold_until` reached → `post`;
 *  5. **lost drafts**: `drafting` with nothing owed and no active run → `unavailable (lost)`;
 *  7. **due turns**: `open`, not idle, a side's turn due (under `turnsPerSide`, clamped: basis.ts `effectiveTurns`), nothing owed that the clamp lets run, no active run of that side's Agent in S →
 *     `requeueOnce` (`answer` for Y, `step` for X); `spent` → `unavailable (lost)` on that side; *  8. **listening** past `listening_until` → cleared;
 *  9. **the outbox**: pending deliveries delivered (`deliverPending`); a delivery stored and never published (its `errand-unpublished`
 *     mark older than one sweep) published now, B's card to its phones, an ending counted;
 * 10. **housekeeping**: the acceptance records and rewrite marks of ended errands, and phones' quiet windows that have passed.
 * Each condition runs whatever an earlier one met; the first failure is thrown once all have run (the caller logs it once).
 */
export async function sweep(deps: SweepDeps): Promise<Swept> {
  const E = deps.config.errands;
  const on = E.enabled && deps.config.social.enabled;
  const now = new Date((deps.now ?? Date.now)());
  const swept: Swept = { switched: 0, settled: 0, passes: 0, owed: 0, posted: 0, lost: 0, expired: 0, requeued: 0, listening: 0, delivered: 0, republished: 0 };  let failure: { err: unknown } | null = null;
  const step = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      failure ??= { err };
    }
  };

  await step(() => switches(deps, on, swept));
  if (E.enabled) {
    if (on) {
      // Expiry first (fix round 5, item 3): a thread past its lifetime is ended before any work owed on it could be admitted below.
      await step(() => expiredThreads(deps, now, swept));
      await step(() => fusedThreads(deps, swept));
      await step(() => notesPasses(deps, swept));
      await step(() => owedRuns(deps, swept));
      await step(() => dueHolds(deps, now, swept));
      await step(() => lostDrafts(deps, swept));
      await step(() => dueTurns(deps, swept));
      await step(() => stopListening(deps, now, swept));
    }
    await step(async () => void (swept.delivered += await deliverPending(deliverDeps(deps))));
    await step(() => unpublished(deps, swept));
    await step(() => housekeeping(deps, now));
  }
  if (Object.values(swept).some((n) => n > 0)) deps.log.info({ metric: "errands_swept", ...swept }, "the errands' sweep acted");
  if (failure !== null) throw (failure as { err: unknown }).err;
  return swept;
}

/** The clamp the sweep queues under (S0b): its `built`, and the configured `turnsPerSide` (basis.ts `queueClamp`, the one override). */
const clampOf = (deps: SweepDeps): QueueClamp => queueClamp(deps.config.errands.turnsPerSide, deps.built, deps.config.errands.lifetimeHours);

const deliverDeps = (deps: SweepDeps): DeliverDeps => ({
  db: deps.db,
  config: deps.config,
  log: deps.log,
  ...(deps.conversations ? { conversations: deps.conversations } : {}),
  ...(deps.realtime ? { realtime: deps.realtime } : {}),
  ...(deps.push ? { push: deps.push } : {}),
});

/**
 * The locks an ending of errand `e` takes before the errand's row (the plan's lock order): S's row when it has one, then both Agents'
 * rows in one statement. The errand's row, locked, after them.
 */
async function lockForEnding(t: Tx, e: Pick<ErrandRow, "id" | "conversationId" | "initiatorId" | "targetId">): Promise<ErrandRow | null> {
  if (e.conversationId !== null) await lockConversation(t, e.conversationId);
  await lockAgents(t, [e.initiatorId, e.targetId]);
  return lockErrand(t, e.id);
}

/** After an ending committed: both cards drawn again (A's line is in the outbox; for an errand that reached `open`, B's card), the ending's runs and the outbox to `AfterCommit`. */
async function afterEnding(deps: SweepDeps, errandId: string, ended: EndedRuns | null): Promise<void> {
  await republishCards(deliverDeps(deps), errandId);
  deps.afterCommit?.(errandId, { ended });
}

/** Ends errand `head` in its own transaction under `lockForEnding`, while `still` holds of its row then. Whether it ended. */
async function endUnder(
  deps: SweepDeps,
  head: Pick<ErrandRow, "id" | "conversationId" | "initiatorId" | "targetId">,
  still: (e: ErrandRow, t: Tx) => Promise<boolean> | boolean,
  reason: EndReason,
  o: { cause?: EndCause; side?: Side } = {},
): Promise<boolean> {
  let ended: EndedRuns | null = null;
  const done = await deps.db.tx(async (t) => {
    ended = null;
    const e = await lockForEnding(t, head);
    if (!e || !isLive(e.state) || !(await still(e, t))) return false;
    ended = await endErrand(t, head.id, reason, o);
    if (ended === null) return false;
    await t.query("delete from errand_marks where starts_with(key, $1)", [`errand-accepted:${head.id}:`]);
    return true;
  });
  if (done) await afterEnding(deps, head.id, ended);
  return done;
}

interface Head {
  id: string;
  state: string;
  ownerId: string;
  targetOwnerId: string;
  initiatorId: string;
  targetId: string;
  conversationId: string | null;
  initiatorOwed: string | null;
  targetOwed: string | null;
}

/** 1. The switches (the one condition that runs while errands are off): one statement on `errands_live`. */
async function switches(deps: SweepDeps, on: boolean, swept: Swept): Promise<void> {
  const E = deps.config.errands;
  if (on && E.crossOwner) return;
  const { rows } = await deps.db.query<Head>(
    `select id, state, owner_id as "ownerId", target_owner_id as "targetOwnerId", initiator_id as "initiatorId", target_id as "targetId",
            conversation_id as "conversationId", ${owedSql("initiator", "errands")} as "initiatorOwed", ${owedSql("target", "errands")} as "targetOwed"
       from errands where state in ('drafting', 'holding', 'open') or listening_until is not null
      order by created_at, id`,
  );
  for (const h of rows) {
    const cross = h.targetOwnerId !== h.ownerId;
    if (isLive(h.state)) {
      // Errands or social off: every live errand; both on with crossOwner off: a cross-owner one only.
      if (!on || cross) {
        const still = () => !(deps.config.errands.enabled && deps.config.social.enabled && (!cross || deps.config.errands.crossOwner));
        if (await endUnder(deps, h, still, "unavailable", { cause: "switch" })) swept.switched++;
      }
    } else if (!on && h.state === "done" && (h.initiatorOwed !== null || h.targetOwed !== null)) {
      // A done errand's report owed while a switch is off: no run can be admitted, so nothing is owed any more; X's final never written
      // still gets A's `done` line (the outcome a cancelled final gets).
      const settled = await deps.db.tx(async (t) => {
        const e = await lockForEnding(t, h);
        if (!e || e.state !== "done" || (e.initiatorOwed === null && e.targetOwed === null)) return false;
        // Milestone 2 (R1 fix round 2: a report obligation goes only with its post or a recorded refusal that tells its owner): once reports
        // go by obligation, X's final and late reports owed here are recorded REFUSED with their lines (engine.ts `refuseReports`: the
        // final's `done` line, a late one's `late_spent`) — the owner's button asks for the final again once the switch is back. Clamped:
        // milestone 1's outcome, the same statements.
        if (reportsBuilt(deps.built)) {
          // (S2: a late one refused re-derives under the cap; the switch is off, so the sweep queues nothing of it until it is back.)
          await refuseReports(t, e, { config: deps.config, clamp: clampOf(deps) });
          // (R1S, migration 082's trigger: the target's side's report obligations — Y's reports, R5 — are never deleted here: they stay owed
          // for R5's refusal with its line to B. R2 carried C5: one with NO endpoint (a legacy row) too — null reads "through the errand's
          // end", never "nothing owed". Anything else of that side goes, as before.)
          await t.query("delete from errand_owed where errand_id = $1 and side = 'target' and kind not in ('final', 'late')", [e.id]);
          return true;
        }
        await t.query("delete from errand_owed where errand_id = $1", [e.id]);
        if (e.initiatorOwed === "final") {
          const final = await t.query("select 1 from errand_reports where errand_id = $1 and side = 'initiator' and kind = 'final'", [e.id]);
          if ((final.rowCount ?? 0) === 0) await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "done" });
        }
        return true;
      });
      if (settled) {
        swept.settled++;
        deps.afterCommit?.(h.id);
      }
    }
  }
}

/** 2. Notes passes a crash or a failure left behind: `drafting`, its revision's pass not finished, the lease free (or lapsed). */
async function notesPasses(deps: SweepDeps, swept: Swept): Promise<void> {
  const { rows } = await deps.db.query<{ id: string }>(
    `select id from errands
      where state = 'drafting' and notes_revision < revision
        and (notes_started_at is null or notes_started_at < now() - make_interval(secs => $1))
      order by created_at, id`,
    [deps.config.errands.notesLeaseSeconds],
  );
  for (const r of rows) {
    deps.notesPass(r.id);
    swept.passes++;
  }
}

/**
 * 3. Every obligation (`errand_owed`, 082; was a marker) whose Agent's slot in that obligation's conversation is free: that conversation's
 * row (L3), then `takeOwed`.
 * R2 fix round 1, finding 4 (carried C5): once reports go by obligation, the target's report obligations (Y's `final` and `late`, R5's) are
 * not swept into a ticket — taking one would delete a legacy row (no endpoint) and its run would be refused at admission: it stays owed,
 * untouched, until Y's reports are built. Clamped: the statement as before.
 */
async function owedRuns(deps: SweepDeps, swept: Swept): Promise<void> {
  // (R2 fix round 2, F2: lifted, a legacy target report row is bound to its errand's endpoint first — guarded by the table from then on —
  // and never taken, here or by any `takeOwed`: store.ts `bindTargetReports`, `LIFTED_RUNNABLE`.)
  if (reportsBuilt(deps.built)) await bindTargetReports(deps.db);
  const target = reportsBuilt(deps.built) ? "o.side = 'target' and o.kind not in ('final', 'late')" : "o.side = 'target'";
  const { rows } = await deps.db.query<{ agent_id: string; conversation_id: string }>(
    `select distinct x.agent_id, x.conversation_id from (
       select e.initiator_id as agent_id,
              case when o.kind in ('opening', 'rewrite') then e.own_conversation_id else e.conversation_id end as conversation_id
         from errand_owed o join errands e on e.id = o.errand_id where o.side = 'initiator'
       union all
       select e.target_id, e.conversation_id from errand_owed o join errands e on e.id = o.errand_id where ${target}
     ) x
     where x.conversation_id is not null
       and not exists (select 1 from agent_runs r where r.agent_id = x.agent_id and r.conversation_id = x.conversation_id and r.status in ('queued', 'running'))
     order by x.conversation_id, x.agent_id`,
  );
  for (const r of rows) {
    const queued = await deps.db.tx(async (t) => {
      if (!(await lockConversation(t, r.conversation_id))) return null;
      return takeOwed(t, { agentId: r.agent_id, conversationId: r.conversation_id }, clampOf(deps));
    });
    if (queued === null) continue;
    swept.owed++;
    deps.afterCommit?.(queued.errand.errandId ?? "", { queued });
  }
}

/** 4. Held openings that fell due while nothing posted them (a restart lost the timer): the service's post. */
async function dueHolds(deps: SweepDeps, now: Date, swept: Swept): Promise<void> {
  const { rows } = await deps.db.query<{ id: string }>("select id from errands where state = 'holding' and hold_until <= $1 order by hold_until, id", [now]);
  for (const r of rows) {
    await deps.post(r.id);
    swept.posted++;
  }
}

/** SQL (`errands e`): nothing owed on either side and no active run of the errand. */
const IDLE_ERRAND = `not exists (select 1 from errand_owed o where o.errand_id = e.id)
  and not exists (select 1 from agent_runs r where r.errand_id = e.id and r.status in ('queued', 'running'))`;

/** 5. A draft nothing will ever finish: `drafting`, nothing owed, no active run → `unavailable (lost)`. */
async function lostDrafts(deps: SweepDeps, swept: Swept): Promise<void> {
  const { rows } = await deps.db.query<Head>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId"
       from errands e where e.state = 'drafting' and ${IDLE_ERRAND} order by e.created_at, e.id`,
  );
  for (const h of rows) {
    const still = async (e: ErrandRow, t: Tx) =>
      e.state === "drafting" && (await t.query(`select 1 from errands e where e.id = $1 and ${IDLE_ERRAND}`, [e.id])).rowCount === 1;
    if (await endUnder(deps, h, still, "unavailable", { cause: "lost", side: "initiator" })) swept.lost++;
  }
}

/** 6. Threads past their lifetime: `open` and `opened_at + lifetimeHours` reached → `expired`. */
async function expiredThreads(deps: SweepDeps, now: Date, swept: Swept): Promise<void> {
  const hours = deps.config.errands.lifetimeHours;
  const { rows } = await deps.db.query<Head>(
    `select id, conversation_id as "conversationId", initiator_id as "initiatorId", target_id as "targetId"
       from errands where state = 'open' and opened_at + make_interval(hours => $2) <= $1 order by opened_at, id`,
    [now, hours],
  );
  const due = (e: ErrandRow) => e.state === "open" && e.openedAt !== null && e.openedAt.getTime() + hours * 3_600_000 <= now.getTime();
  for (const h of rows) if (await endUnder(deps, h, due, "expired")) swept.expired++;
}

/**
 * 6b (R4 re-review 2; lifted only): THE catch-all for a far fuse — an `open` thread on which either side's fuse has reached the cap and
 * no run of the errand is active can never go on (the queue refuses every counted piece of work there, store.ts `fuseBlockedSql`), so
 * whatever road led to that state (an interim that counted last, a lost run) it settles here as a post at the fuse does (`settleAtPost`,
 * `fuse_turns`: both finals owed, what is not a report dropped). No road that reaches a fuse needs its own ending for the owners to be told.
 */
async function fusedThreads(deps: SweepDeps, swept: Swept): Promise<void> {
  if (!reportsBuilt(deps.built)) return;
  const clamp = clampOf(deps);
  const [cap] = clampParams(clamp);
  const FUSED = `e.state = 'open' and e.conversation_id is not null and (e.initiator_fuse >= $1::int or e.target_fuse >= $1::int)
    and not exists (select 1 from agent_runs r where r.errand_id = e.id and r.status in ('queued', 'running'))`;
  const { rows } = await deps.db.query<Head>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId" from errands e where ${FUSED} order by e.created_at, e.id`,
    [cap],
  );
  for (const h of rows) {
    const out = await deps.db.tx(async (t) => {
      const e = await lockForEnding(t, h);
      if (!e || (await t.query(`select 1 from errands e where e.id = $2 and ${FUSED}`, [cap, e.id])).rowCount !== 1) return null;
      return settleAtPost(t, e, "fuse_turns", deps.config, clamp);
    });
    if (out === null) continue;
    swept.settled++;
    await republishCards(deliverDeps(deps), h.id);
    deps.afterCommit?.(h.id, { queued: out.queued });
    // D3: a thread finished — its counts, numbers only (as port-impl.ts logs a thread finished at a post).
    deps.log.info({ metric: "errand_thread_turns", outcome: out.thread.outcome, x: out.thread.x, y: out.thread.y }, "errand thread: finished");
  }
}

/**
 * SQL (`errands e`): nothing owed that the clamp lets run (basis.ts `heldBackSql`, on the parameters `turns`, the clamp's `effectiveTurns`,
 * and `ext`, extensions built): a held-back step, answer or extension is kept owed but holds up nothing (S0b fix round 1, finding 2).
 */
const nothingRunnableOwed = (turns: string, ext: string): string =>
  `not exists (select 1 from errand_owed o where o.errand_id = e.id and not ${heldBackSql("o.kind", turns, ext)})`;

/**
 * SQL (`errands e`; `turns`, the parameter holding the clamp's `effectiveTurns` — `turnsPerSide` once steps are built, 1 until then, S0b —
 * and `ext`, extensions built): an open thread, not idle, whose side `next_side` has a turn left, nothing runnable owed, and no active run
 * of that side's Agent in S.
 */
const turnDue = (turns: string, ext: string): string => `e.state = 'open' and e.idle_since is null and e.next_side is not null and e.conversation_id is not null
  and (case when e.next_side = 'initiator' then e.initiator_turns else e.target_turns end) < ${turns}
  and ${nothingRunnableOwed(turns, ext)}
  and not exists (select 1 from agent_runs r
                   where r.agent_id = case when e.next_side = 'initiator' then e.initiator_id else e.target_id end
                     and r.conversation_id = e.conversation_id and r.status in ('queued', 'running'))`;

/** 7. A due turn whose run was lost (no run, nothing owed): queued again once (`requeueOnce`); spent → `unavailable (lost)` on that side. */
async function dueTurns(deps: SweepDeps, swept: Swept): Promise<void> {
  const [turns, ext] = clampParams(clampOf(deps));
  const { rows } = await deps.db.query<Head & { nextSide: Side }>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId", e.next_side as "nextSide"
       from errands e where ${turnDue("$1::int", "$2::boolean")} order by e.created_at, e.id`,
    [turns, ext],
  );
  for (const h of rows) {
    let ended: EndedRuns | null = null;
    const out = await deps.db.tx(async (t) => {
      ended = null;
      const e = await lockForEnding(t, h);
      if (!e) return null;
      const due = await t.query<{ next_side: Side }>(`select e.next_side from errands e where e.id = $1 and ${turnDue("$2::int", "$3::boolean")}`, [e.id, turns, ext]);
      const side = due.rows[0]?.next_side;
      if (side === undefined) return null;
      const queued = await requeueOnce(t, e.id, side, side === "target" ? "answer" : "step", clampOf(deps));
      if (queued !== "spent") return queued;
      ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side });
      return "spent" as const;
    });
    if (out === null || out === "deferred") continue;
    if (out === "spent") {
      swept.lost++;
      await afterEnding(deps, h.id, ended);
      continue;
    }
    swept.requeued++;
    deps.afterCommit?.(out.errand.errandId ?? h.id, { queued: out });
  }
}

/**
 * 8. A done thread's listening that ran out: cleared (one statement; nothing else is read or locked).
 * R2 fix round 1, finding 3 (carried C2): once reports go by obligation, NOT while a late report of X's stands undischarged — its discharge
 * re-derives B's words past its endpoint against the cutoff they were written under (`listening_until`, engine.ts `deriveLate`), so that
 * cutoff stays until then (a past one admits no new words: every arrival reads `listening_until > now()`). R2S (D3): not while anything
 * whose discharge derives stands (engine.ts `DERIVES_LATER`: a late one refused but not yet told, a final written but not yet in A's chat
 * too). Clamped: the statement as before.
 */
async function stopListening(deps: SweepDeps, now: Date, swept: Swept): Promise<void> {
  const { rowCount } = reportsBuilt(deps.built)
    ? await deps.db.query(
        `update errands e set listening_until = null where e.listening_until is not null and e.listening_until <= $1 and not ${DERIVES_LATER}`,
        [now],
      )
    : await deps.db.query("update errands set listening_until = null where listening_until is not null and listening_until <= $1", [now]);
  swept.listening += rowCount ?? 0;
}

/** The line codes that say an errand ended (each counted `errand_ended {reason}` once published), as the outbox counts them. */
const ENDING = new Set(["done", "withdrawn", "ended_self", "ended_other", "private", "expired", "declined", "needs_approval", "unavailable_other", "unavailable_self", "too_long"]);

/**
 * 9b. Deliveries a crash left stored and unpublished (their `errand-unpublished:<delivery id>` mark older than one sweep, so a publish
 * under way is not doubled): the message published to its conversation's sockets (its first publication), B's card to B's phones (the
 * database's quiet window coalesces a push already made), an ending line counted; then the mark let go. A mark whose delivery or message
 * is gone is let go.
 */
async function unpublished(deps: SweepDeps, swept: Swept): Promise<void> {
  // (On the database's clock: the mark's `at` is the database's `now()` of the delivery's transaction.)
  const { rows } = await deps.db.query<MessageRow & { key: string; d_kind: string; d_code: string; d_owner: string; end_reason: EndReason | null; delivered: boolean }>(
    `select k.key, d.kind as d_kind, d.code as d_code, d.owner_id as d_owner, e.end_reason, m.id is not null as delivered, ${MESSAGE_COLUMNS}
       from errand_marks k
       left join errand_deliveries d on k.key = 'errand-unpublished:' || d.id::text
       left join errands e on e.id = d.errand_id
       left join messages m on m.id = d.message_id
      where starts_with(k.key, 'errand-unpublished:') and k.at < now() - make_interval(secs => $1::double precision / 1000)
      order by k.at, k.key`,
    [deps.config.errands.sweepMs],
  );
  for (const r of rows) {
    if (r.delivered) {
      const message = toStored(r);
      deps.conversations?.publish({ messages: [message], conversations: [] }, deps.log);
      if (r.d_kind === "received") deps.push?.errandReceived({ conversationId: message.conversationId, ownerId: r.d_owner, seq: message.seq });
      if (r.d_kind === "line" && ENDING.has(r.d_code)) deps.log.info({ metric: "errand_ended", reason: r.d_code === "done" ? "done" : (r.end_reason ?? "unknown") }, "an errand ended");
      swept.republished++;
    }
    await deps.db.query("delete from errand_marks where key = $1", [r.key]);
  }
}

/** 10. Records nothing reads any more: the acceptance records and rewrite marks of ended errands; phones' errand quiet windows past. */
async function housekeeping(deps: SweepDeps, now: Date): Promise<void> {
  await deps.db.query(
    `delete from errand_marks k
      where (starts_with(k.key, 'errand-accepted:')
             and not exists (select 1 from errands e where e.id::text = split_part(k.key, ':', 2) and e.state <> 'ended'))
         or (starts_with(k.key, 'errand-rewritten:')
             and not exists (select 1 from agent_runs r join errands e on e.id = r.errand_id
                              where r.id::text = split_part(k.key, ':', 2) and e.state <> 'ended'))`,
  );
  await deps.db.query("delete from errand_marks where starts_with(key, 'errand-push:') and at < $1", [new Date(now.getTime() - deps.config.errands.pushQuietMinutes * 60_000)]);
}
