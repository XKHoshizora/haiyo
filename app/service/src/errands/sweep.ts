import type { FastifyBaseLogger } from "fastify";
import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../messages/model.ts";
import { BUILT, clampParams, extensionsBuilt, heldBackSql, queueClamp, toPersonBuilt, type Built, type QueueClamp } from "./basis.ts";
import { endDeferred, lockForEnding } from "./deferred.ts";
import { deliverPending, endingCounted, isEndingLine, m2Wire, republishCards, ringsForOwner, type DeliverDeps, type TargetLineCode } from "./deliver.ts";
import { closingOf, DERIVES_LATER, fuseMet, pastLifetime, refuseReports, reportsBuilt, settleAtPost, takeTargetReport } from "./engine.ts";
import { endLostExtension, EXTENSION_RETRY, recoverExtension } from "./extension.ts";
import { closePerson, type How } from "./person-close.ts";
import { CONSULTS_LIMIT } from "./route.ts";
import type { AfterCommit } from "./seams.ts";
import { addDelivery, bindTargetReports, endErrand, isPerson, lockErrand, owedSql, personReplied, personSql, requeueOnce, settleErrand, takeOwed } from "./store.ts";
import type { EndCause, EndReason, ErrandRow, Fuse, QueuedTurn, Side } from "./types.ts";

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
  /**
   * Milestone 2 (S6), present only once something is built (as shipped the log line is milestone 1's, key for key): obligations owed again
   * after their run died (`recovered`: an extension `passed`, a final), finals given up after their one retry (`failed`: technical failure,
   * fix round 1 #8); threads
   * settled by the fuse (`fused`: 72 hours, or a side at `turnsPerSide`), provisionally by the routing counters (`provisional`), or because
   * nobody's turn it was (`stranded`); staged extensions' passes started again count in `passes`.
   */
  recovered?: number;
  failed?: number;
  fused?: number;
  provisional?: number;
  stranded?: number;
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
 *
 * Milestone 2 (S6; plan revision 3, the row S6), only once something is built (`built`; as shipped every statement above is milestone 1's
 * and none is added): 6 becomes the far fuse's 72 hours (`fuseHours`: settled `fuse_hours`, both finals owed, never `expired`) once steps
 * are built; 2a staged extensions' passes started again (`stagedExtensions`); 2b passed extensions whose run died (`deadExtensions`) and 2c
 * finals whose run died (`deadFinals`), each owed again once, then closed so the owners see it; 7 becomes `dueTurnsBuilt` (the fuse, the
 * routing counters, nobody's turn, a spent turn with both finals) once steps are built; 10b the retry records let go.
 */
export async function sweep(deps: SweepDeps): Promise<Swept> {
  const E = deps.config.errands;
  const on = E.enabled && deps.config.social.enabled;
  const now = new Date((deps.now ?? Date.now)());
  const swept: Swept = { switched: 0, settled: 0, passes: 0, owed: 0, posted: 0, lost: 0, expired: 0, requeued: 0, listening: 0, delivered: 0, republished: 0 };
  const lifted = m2Wire(deps.built);
  if (lifted) Object.assign(swept, { recovered: 0, failed: 0, fused: 0, provisional: 0, stranded: 0 });
  const steps = (deps.built ?? BUILT).steps;
  let failure: { err: unknown } | null = null;
  const step = async (work: () => Promise<void>): Promise<void> => {
    try {
      await work();
    } catch (err) {
      failure ??= { err };
    }
  };

  // I3-4 (design v3), once reports go by obligation: an ending handed on by a caller without S's row (store.ts `endOrHalt`) that its
  // `AfterCommit` never reached — a crash between the two commits. First of all: before a switch's blanket ending could give the errand
  // another reason, and before anything owed is queued. Clamped: no statement.
  if (reportsBuilt(deps.built)) await step(() => deferredEndings(deps, swept));
  await step(() => switches(deps, on, swept));
  if (E.enabled) {
    if (on) {
      // Expiry first (fix round 5, item 3): a thread past its lifetime is ended before any work owed on it could be admitted below.
      // Milestone 2 (S6; D3), once steps are built: 72 hours is the far fuse — the thread settles by it (`fuse_hours`), never `expired`.
      await step(() => (steps ? fuseHours(deps, now, swept) : expiredThreads(deps, now, swept)));
      await step(() => fusedThreads(deps, swept));
      await step(() => notesPasses(deps, swept));
      if (lifted) {
        // Milestone 2 (S6; D9): staged extensions' passes started again. (S6 K1, K2): obligations whose run died, owed again once (or closed
        // so the owners see it) — both before the owed runs below.
        await step(() => stagedExtensions(deps, swept));
        await step(() => deadExtensions(deps, swept));
      }
      // I3-5 (order of takers, v3): once steps are built a due turn — which has no obligation row yet — is queued BEFORE the owed runs, so
      // no report takes the Agent's slot ahead of ordinary work. Clamped: milestone 1's order, below.
      if (steps) await step(() => dueTurnsBuilt(deps, swept));
      await step(() => owedRuns(deps, swept));
      await step(() => dueHolds(deps, now, swept));
      await step(() => lostDrafts(deps, swept));
      // Milestone 2 (S6; D2, D3, D10), once steps are built: due turns by `effectiveTurns` and the counters, and the thread settled when
      // the side that must act cannot.
      if (!steps) await step(() => dueTurns(deps, swept));
      await step(() => stopListening(deps, now, swept));
    }
    await step(async () => void (swept.delivered += await deliverPending(deliverDeps(deps))));
    await step(() => unpublished(deps, swept));
    await step(() => housekeeping(deps, now));
    if (lifted) await step(() => retryHousekeeping(deps));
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
  // Milestone 2 (S2 fix round 2, #7): the sweep's outbox — the held closing lines, the marked card pushes — under what is built.
  ...(deps.built ? { built: deps.built } : {}),
});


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
  let queued: QueuedTurn | null = null;
  const done = await deps.db.tx(async (t) => {
    ended = null;
    queued = null;
    const e = await lockForEnding(t, head);
    if (!e || !isLive(e.state) || !(await still(e, t))) return false;
    // (One life, §1: an open person card closes through THE close — its supplement told, one final iff P said something unreported.)
    if (isPerson(e) && e.state === "open") {
      const closed = await closePerson(t, e, { reason, ...o }, deps.built ? { built: deps.built } : {});
      if (closed === null) return false;
      ended = closed.ended;
      queued = closed.queued;
      return true;
    }
    // (I3 step 4: the ending closes an errand that opened — both finals owed, B's line by the ending.)
    ended = await endErrand(t, head.id, reason, { ...o, ...closingOf(deps.built) });
    if (ended === null) return false;
    await t.query("delete from errand_marks where starts_with(key, $1)", [`errand-accepted:${head.id}:`]);
    return true;
  });
  if (!done) return false;
  // (An Agent's ending is handed on exactly as before; a person close's queued final with it.)
  const q = queued as QueuedTurn | null;
  if (q === null) await afterEnding(deps, head.id, ended);
  else {
    await republishCards(deliverDeps(deps), head.id);
    deps.afterCommit?.(head.id, { ended, queued: q });
  }
  return true;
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
          // (R1S, migration 084's trigger: the target's side's report obligations — Y's reports, R5 — are never deleted here: they stay owed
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

/**
 * 1b. Open errands marked for a deferred ending (`errand-halted:<id>`): each ended, or left open, by `endDeferred` — its own transaction
 * under the ending's locks, the reason read again. One statement when none is marked.
 */
async function deferredEndings(deps: SweepDeps, swept: Swept): Promise<void> {
  const { rows } = await deps.db.query<{ id: string }>("select distinct split_part(substr(key, 15), '|', 1) as id from errand_marks where starts_with(key, 'errand-halted:') order by 1");
  for (const r of rows) {
    const ended = await endDeferred(deps, r.id);
    if (ended === null) continue;
    swept.switched++;
    await afterEnding(deps, r.id, ended);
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
 * 3. Every obligation (`errand_owed`, 084; was a marker) whose Agent's slot in that obligation's conversation is free: that conversation's
 * row (L3), then `takeOwed`.
 * R2 fix round 1, finding 4 (carried C5): once reports go by obligation, the target's report obligations (Y's `final` and `late`, R5's) are
 * not swept into a ticket — taking one would delete a legacy row (no endpoint) and its run would be refused at admission: it stays owed,
 * untouched, until Y's reports are built. Clamped: the statement as before.
 */
async function owedRuns(deps: SweepDeps, swept: Swept): Promise<void> {
  // (R2 fix round 2, F2: lifted, a legacy target report row is bound to its errand's endpoint first — guarded by the table from then on —
  // and never taken, here or by any `takeOwed`: store.ts `bindTargetReports`, `LIFTED_RUNNABLE`.)
  if (reportsBuilt(deps.built)) await bindTargetReports(deps.db);
  // (I3 step 4, its review #1; design I3-5, taker 3: a target report still owed — not refused — is the sweep's too, taken below by
  // `takeTargetReport` when `takeOwed` has nothing for that Agent there.)
  const target = reportsBuilt(deps.built) ? "o.side = 'target' and (o.kind not in ('final', 'late') or o.refused_at is null)" : "o.side = 'target'";
  const steps = (deps.built ?? BUILT).steps;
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
    let settled: SettledAtLimit[] = [];
    const queued = await deps.db.tx(async (t) => {
      settled = [];
      if (!(await lockConversation(t, r.conversation_id))) return null;
      // Milestone 2 (S6 fix round 1 #2; D2, D3), once steps are built: no turn or extension is queued past the fuse or routing counters —
      // an open thread in S at a limit (clock read now, fuse turns, routing counters) settles first under the ending's locks.
      if (steps) settled = await settleLimitsIn(t, deps, r.conversation_id);
      const at = { agentId: r.agent_id, conversationId: r.conversation_id };
      return (await takeOwed(t, at, clampOf(deps))) ?? (reportsBuilt(deps.built) ? await takeTargetReport(t, at, clampOf(deps)) : null);
    });
    for (const f of settled as SettledAtLimit[]) await afterClosed(deps, swept, f.errandId, f.as, f.closed);
    if (queued === null) continue;
    swept.owed++;
    deps.afterCommit?.(queued.errand.errandId ?? "", { queued });
  }
}

/** Adds one to milestone 2's count `key` (present once lifted). */
const count = (swept: Swept, key: "recovered" | "failed" | "fused" | "provisional" | "stranded"): void => void (swept[key] = (swept[key] ?? 0) + 1);

/**
 * 2b. Milestone 2 (S6 K1; D9), once extensions are built: an extension `passed` on an open thread at R whose run died — nothing owed and
 * no extension run of X's at R + 1 queued or running — under the ending's locks (S → both Agents → the errand): owed again EXACTLY ONCE and
 * queued in S when X is free there (extension.ts `recoverExtension`); its second death ends the thread so that A and B see it
 * (`endLostExtension`: `unavailable (lost)`, A `unavailable_self`, B `peer_stopped`, both finals owed). Never both, never neither.
 */
async function deadExtensions(deps: SweepDeps, swept: Swept): Promise<void> {
  const built = deps.built ?? BUILT;
  if (!extensionsBuilt(built)) return;
  const { rows } = await deps.db.query<Head>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId"
       from errand_extensions x join errands e on e.id = x.errand_id
      where x.state = 'passed' and e.state = 'open' and e.revision = x.revision - 1 and e.conversation_id is not null
        and not exists (select 1 from errand_owed o where o.errand_id = e.id and o.side = 'initiator' and o.kind = 'extension')
        and not exists (select 1 from agent_runs r where r.errand_id = e.id and r.agent_id = e.initiator_id and r.errand_step = 'extension'
                          and r.errand_revision = x.revision and r.status in ('queued', 'running'))${toPersonBuilt(built) ? "\n        and x.held_text is null" : ""}
      order by x.created_at, e.id`,
  );
  for (const h of rows) {
    let ended: EndedRuns | null = null;
    let queued: QueuedTurn | null = null;
    let closed: Closed | null = null;
    const out = await deps.db.tx(async (t) => {
      ended = null;
      queued = null;
      closed = null;
      const e = await lockForEnding(t, h);
      if (!e || e.conversationId === null) return null;
      // (Fix round 1 #2; D2, D3) Never restored past the fuse or routing counters: settle instead.
      const hit = built.steps && e.state === "open" ? limitOf(deps, e) : null;
      if (hit !== null) {
        closed = await settleBy(t, deps, e, hit.how);
        return closed === null ? null : hit.as;
      }
      const got = await recoverExtension(t, e, built);
      if (got === "restored") {
        queued = await takeOwed(t, { agentId: e.initiatorId, conversationId: e.conversationId }, clampOf(deps));
        return got;
      }
      if (got !== "spent") return null;
      ended = await endLostExtension(t, e.id, built);
      return ended === null ? null : got;
    });
    if (out === "restored") {
      count(swept, "recovered");
      deps.afterCommit?.(h.id, { queued: queued as QueuedTurn | null });
    } else if (out === "spent") {
      swept.lost++;
      await afterEnding(deps, h.id, ended);
    } else if (out === "fused" || out === "provisional") {
      await afterClosed(deps, swept, h.id, out, closed as unknown as Closed);
    }
  }
}

/**
 * 10b. Milestone 2 (S6): the retry records nothing reads any more — an extension's once its errand is no longer open at the revision below
 * it. (I3 step 3: a final's retries are counted on its obligation and its failed tickets, engine.ts `reportEnded` — no mark of its own;
 * marks an older build left are swept away here.) One statement.
 */
async function retryHousekeeping(deps: SweepDeps): Promise<void> {
  await deps.db.query(
    `delete from errand_marks k
      where (starts_with(k.key, '${EXTENSION_RETRY}')
             and not exists (select 1 from errands e where e.id::text = split_part(k.key, ':', 2) and e.state = 'open'
                               and e.revision = split_part(k.key, ':', 3)::int - 1))
         or starts_with(k.key, 'errand-final-retry:') or starts_with(k.key, 'errand-final-failed:')`,
  );
}

/**
 * 4. Held openings that fell due while nothing posted them (a restart lost the timer): the service's post. (The integrated fix round, C:
 * once errands to a person are built, a held supplement of an open person errand that fell due too — the same post, opening.ts
 * `postOpening`, hands it to extension.ts `postHeldSupplement`.)
 */
async function dueHolds(deps: SweepDeps, now: Date, swept: Swept): Promise<void> {
  const supplements = toPersonBuilt(deps.built)
    ? ` union all
       select e.id, x.hold_until from errand_extensions x join errands e on e.id = x.errand_id
        where x.hold_until <= $1 and x.state = 'passed' and e.state = 'open' and e.revision = x.revision - 1 and ${personSql("e")}`
    : "";
  const { rows } = await deps.db.query<{ id: string }>(
    `select id from (select id, hold_until from errands where state = 'holding' and hold_until <= $1${supplements}) h order by hold_until, id`,
    [now],
  );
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
      ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side, ...closingOf(deps.built) });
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

// ---------- milestone 2 (S6): the far fuse, staged extensions, due turns by the counters, a thread nobody's turn it is.

/** How a thread settles at the sweep: its fuse or provisional mark (store.ts `settleErrand`, which words A's closing line by them), and B's line. */
interface Settling {
  fuse?: Fuse;
  provisional?: boolean;
  b: TargetLineCode;
}
const FUSE_HOURS: Settling = { fuse: "hours", b: "fuse_hours" };
const FUSE_TURNS: Settling = { fuse: "turns", b: "fuse_turns" };

/**
 * What a closing at the sweep did (`settleBy`): the finals its settling queued — or, for an errand to a person (`closedPerson`), its
 * close's runs (`ended`) and its final if one was queued; `noReply` when its deadline passed with no reply of the person's.
 */
interface Closed {
  finals: QueuedTurn[];
  ended: EndedRuns | null;
  noReply: boolean;
  /** One life: a person card closed (`closePerson`) — announced as an ending. */
  closedPerson?: boolean;
}

/**
 * Open errand `e` (its row held, under the ending's locks) settles as `how` says, in the caller's transaction: `done` with its endpoint
 * frozen (store.ts `settleErrand`, the one version raise of the commit), A's closing line and the
 * closing (deliver.ts `closeOpenedErrand`): both finals owed (one for a same-owner thread), B's line. Null when it no longer settles.
 * An errand to a PERSON is never settled (one life §1): at its deadline or its turns' fuse it is CLOSED through `closePerson` — with no
 * reply of the person's `expired`, cause `no_reply`, side `target` (A reads `no_reply`, nothing is sent or told to the person, no final);
 * after a reply `expired` with no line (A reads 已办完 from `close`; X's final iff the person said something unreported); the fuse
 * `fuse_turns`. Every road of the sweep that reaches the lifetime comes here, so they all decide alike.
 */
async function settleBy(t: Tx, deps: SweepDeps, e: ErrandRow, how: Settling): Promise<Closed | null> {
  const built = deps.built ?? BUILT;
  // One life (§1, §3): a PERSON card is never settled — its deadline and its turns' fuse close it through `closePerson` (the deadline:
  // `no_reply` when P never replied, else no line — A reads 已办完; the fuse: `fuse_turns`); one final iff P said something unreported.
  // Anything else (provisional, nobody's turn) closes nothing: the card stays open until its deadline.
  if (isPerson(e)) {
    if (how.fuse === undefined) return null;
    const closeHow: How =
      how.fuse === "turns"
        ? { reason: "expired", fuse: "turns", line: "fuse_turns" }
        : (await personReplied(t, e.id))
          ? { reason: "expired", line: null }
          : { reason: "expired", cause: "no_reply", side: "target" };
    const closed = await closePerson(t, e, closeHow, { built });
    const noReply = closeHow.cause === "no_reply";
    return closed === null ? null : { finals: closed.queued ? [closed.queued] : [], ended: closed.ended, noReply, closedPerson: true };
  }
  // I3 step 5: the closing is the base action's (store.ts `settleErrand` with `built`: A's line by how it settled, both finals owed, B's line).
  const o = { ...(how.fuse ? { fuse: how.fuse } : {}), ...(how.provisional ? { provisional: true } : {}), built, targetLine: how.b };
  if (!(await settleErrand(t, e.id, deps.config.errands.lifetimeHours, o))) return null;
  return { finals: await takeFinals(t, deps, e), ended: null, noReply: false };
}

/** After a closing (`settleBy`) committed: a person's `no_reply` counted `expired` and announced as an ending; a settling counted `as` and announced with its finals. */
async function afterClosed(deps: SweepDeps, swept: Swept, errandId: string, as: "fused" | "provisional" | "stranded", c: Closed): Promise<void> {
  if (c.noReply || c.closedPerson === true) {
    // (A person card's close: its deadline with no reply of P's counted `expired`, as before; any other close by how it came; announced
    // as an ending, its final with it.)
    if (c.noReply) swept.expired++;
    else count(swept, as);
    const q = c.finals[0];
    if (q === undefined) await afterEnding(deps, errandId, c.ended);
    else {
      await republishCards(deliverDeps(deps), errandId);
      deps.afterCommit?.(errandId, { ended: c.ended, queued: q });
    }
    return;
  }
  count(swept, as);
  await afterSettling(deps, errandId, c.finals);
}

/**
 * The finals a closing just owed, queued in this commit for each Agent free in S (`takeOwed`; the caller holds S's row, L3) — so they do not
 * wait for a run's end or the next sweep. What was queued (`takeOwed` may queue an older errand's work of the same Agent first).
 * I3 (design I3-5, taker 1; as engine.ts `takeFinals` and `owedRuns`): Y's final is a target report, which `takeOwed` never takes once
 * reports go by obligation (store.ts `LIFTED_RUNNABLE`) — Y's side falls back to `takeTargetReport` (across owners only; null clamped).
 */
async function takeFinals(t: Tx, deps: SweepDeps, e: Pick<ErrandRow, "conversationId" | "initiatorId" | "targetId">): Promise<QueuedTurn[]> {
  const out: QueuedTurn[] = [];
  if (e.conversationId === null) return out;
  for (const agentId of [e.initiatorId, e.targetId]) {
    const at = { agentId, conversationId: e.conversationId };
    const q = (await takeOwed(t, at, clampOf(deps))) ?? (agentId === e.targetId && reportsBuilt(deps.built) ? await takeTargetReport(t, at, clampOf(deps)) : null);
    if (q !== null) out.push(q);
  }
  return out;
}

interface LimitHit {
  how: Settling;
  as: "fused" | "provisional";
}

/**
 * D3, decided on open errand `e` as its row is held (fix round 1 #2): the fuse that holds of it NOW — 72 hours from `opened_at` by the
 * service's clock read at this moment (not the sweep's start: a thread may cross it while the sweep runs), or either side's `*_fuse` at
 * `turnsPerSide` — else null.
 */
function fuseOf(deps: SweepDeps, e: ErrandRow): Settling | null {
  const E = deps.config.errands;
  // I3-6: the one decision (engine.ts `fuseMet`), on the service's clock read now.
  const met = fuseMet(e, E.turnsPerSide, E.lifetimeHours, (deps.now ?? Date.now)());
  return met === null ? null : met === "fuse_hours" ? FUSE_HOURS : FUSE_TURNS;
}

/**
 * D2 / D3, decided on open errand `e` as its row is held (fix round 1 #2): whether `e` is past the fuse (72 hours read now, or either
 * side's `*_fuse` at `turnsPerSide`) or past the routing counters (`CONSULTS_LIMIT`, `routeGrace + 2`), in D2's pre-emption order.
 */
function limitOf(deps: SweepDeps, e: ErrandRow): LimitHit | null {
  const fuse = fuseOf(deps, e);
  if (fuse !== null) return { how: fuse, as: "fused" };
  const E = deps.config.errands;
  // (One life, §2: a person card has no route counters — nothing of them is read; only its fuse and its deadline, above.)
  if (!isPerson(e) && (e.initiatorConsults >= CONSULTS_LIMIT || e.targetConsults >= CONSULTS_LIMIT || e.unsureRun >= E.routeGrace + 2)) {
    return { how: { provisional: true, b: "provisional_b" }, as: "provisional" };
  }
  return null;
}

/** A thread `settleLimitsIn` settled (or, a person's past its lifetime with no reply, ended), its counter and what its closing did. */
interface SettledAtLimit {
  errandId: string;
  as: "fused" | "provisional";
  closed: Closed;
}

/**
 * Fix round 1 #2 (D2, D3: no lifted turn or extension is queued past the fuse or routing counters), once steps are built: in the caller's
 * transaction, which holds S's row (`conversationId`) — before anything is queued there — every open thread in S past a limit (`limitOf`)
 * settles under the rest of the ending's locks (both Agents, then the errand), its finals queued (`settleBy`).
 */
async function settleLimitsIn(t: Tx, deps: SweepDeps, conversationId: string): Promise<SettledAtLimit[]> {
  const out: SettledAtLimit[] = [];
  const { rows } = await t.query<{ id: string; initiator_id: string; target_id: string }>(
    "select id, initiator_id, target_id from errands where conversation_id = $1 and state = 'open' order by created_at, id",
    [conversationId],
  );
  for (const r of rows) {
    await lockAgents(t, [r.initiator_id, r.target_id]);
    const e = await lockErrand(t, r.id);
    if (!e || e.state !== "open") continue;
    const hit = limitOf(deps, e);
    if (hit === null) continue;
    const closed = await settleBy(t, deps, e, hit.how);
    if (closed !== null) out.push({ errandId: e.id, as: hit.as, closed });
  }
  return out;
}

/** After a settling committed: both cards drawn again, the finals it queued and the outbox (its lines, held until their side's final or refusal) to `AfterCommit`. */
async function afterSettling(deps: SweepDeps, errandId: string, queued: readonly QueuedTurn[]): Promise<void> {
  await republishCards(deliverDeps(deps), errandId);
  for (const q of queued) deps.afterCommit?.(q.errand.errandId ?? errandId, { queued: q });
  if (!queued.some((q) => (q.errand.errandId ?? errandId) === errandId)) deps.afterCommit?.(errandId);
}

/**
 * 6, once steps are built (S6; D3): the far fuse's 72 hours — an `open` thread at `opened_at + lifetimeHours` settles BY THE FUSE (never
 * `expired`): `fuse = hours`, A and B read `fuse_hours`, both finals owed (each says where things stand; or its `no_summary` when it cannot
 * be paid). Under the ending's locks, the clock compared again on the row then. P5: an errand to a person with no reply of the person's
 * is ended `expired` / `no_reply` instead (`settleBy`), counted `expired`.
 */
async function fuseHours(deps: SweepDeps, now: Date, swept: Swept): Promise<void> {
  const hours = deps.config.errands.lifetimeHours;
  // (One life, migration 097: a person card's lifetime runs from its last update — engine.ts `pastLifetime`'s SQL twin; an Agent errand's
  // `person_last_at` is always null.)
  const { rows } = await deps.db.query<Head>(
    `select id, conversation_id as "conversationId", initiator_id as "initiatorId", target_id as "targetId"
       from errands where state = 'open' and coalesce(person_last_at, opened_at) + make_interval(hours => $2) <= $1 order by opened_at, id`,
    [now, hours],
  );
  for (const h of rows) {
    const closed = await deps.db.tx(async (t) => {
      const e = await lockForEnding(t, h);
      // (P5: the lifetime read by THE one test, engine.ts `pastLifetime` — the one a person's tagged reply and 不回答 are refused by.)
      if (!e || e.state !== "open" || !pastLifetime(e, hours, now.getTime())) return null;
      return settleBy(t, deps, e, FUSE_HOURS);
    });
    if (closed === null) continue;
    await afterClosed(deps, swept, h.id, "fused", closed);
  }
}

/**
 * 2a, once extensions are built (S6; D9): an extension `staged` on an open thread at R whose pass for R + 1 never finished and whose lease
 * is free (or lapsed) → its pass started again (`notesPass`: notes.ts `startNotesPass` passes a staged extension of the next revision; its
 * one commit sets `passed` and owes the run, or writes nothing once the thread moved on).
 */
async function stagedExtensions(deps: SweepDeps, swept: Swept): Promise<void> {
  const built = deps.built ?? BUILT;
  if (!extensionsBuilt(built)) return;
  const { rows } = await deps.db.query<Head>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId"
       from errand_extensions x join errands e on e.id = x.errand_id
      where x.state = 'staged' and e.state = 'open' and e.revision = x.revision - 1 and e.notes_revision < x.revision
        and (e.notes_started_at is null or e.notes_started_at < now() - make_interval(secs => $1))
      order by x.created_at, e.id`,
    [deps.config.errands.notesLeaseSeconds],
  );
  for (const h of rows) {
    // Fix round 1 #2 (D2, D3): never start a paid notes pass for a thread past its fuse or routing counters — settle under lock instead.
    if (built.steps) {
      let closed: Closed | null = null;
      const settled = await deps.db.tx(async (t) => {
        closed = null;
        const e = await lockForEnding(t, h);
        if (!e || e.state !== "open") return "gone" as const;
        const hit = limitOf(deps, e);
        if (hit === null) return null;
        closed = await settleBy(t, deps, e, hit.how);
        return closed === null ? ("gone" as const) : hit.as;
      });
      if (settled === "fused" || settled === "provisional") {
        await afterClosed(deps, swept, h.id, settled, closed as unknown as Closed);
        continue;
      }
      if (settled === "gone") continue;
    }
    deps.notesPass(h.id);
    swept.passes++;
  }
}

/**
 * SQL (`errands e`; `$1` the clamp's `effectiveTurns`, `$2` extensions built): an open thread, not idle, with S, nothing runnable owed, whose
 * side that must act has no active run in S — `next_side`'s Agent, or for no `next_side` (nobody's turn: an owner's words in S stranded
 * both, D10, C5) neither Agent, and no extension of A's staged at R + 1 (fix round 1 #3: its notes pass is pending work — it may be under
 * way, the judge answering — that ends in X's extension). (No turn count here: a side at its cap is the fuse's, decided under the locks.)
 * P5 (P2 review, finding 5): never an errand to a PERSON whose turn is the person's (`next_side` target: the card waits for P's reply) — a
 * person has no turn to lose, so nothing is requeued, no retry spent and nothing ended for it: the card keeps its whole lifetime, which
 * `fuseHours` closes. X's own turn on a person thread (after P's reply) is found here as any initiator's. Told by store.ts `personSql`.
 * One life (H4, said in the predicate): a person card is acted on ONLY when it is X's turn (`next_side` initiator) — never on P's turn and
 * never on nobody's turn (`next_side` null: a supplement held, one withdrawn — nothing to settle, the card waits for its deadline).
 */
const mustAct = `e.state = 'open' and e.idle_since is null and e.conversation_id is not null and ${nothingRunnableOwed("$1::int", "$2::boolean")}
  and ((not ${personSql("e")}) or e.next_side is not distinct from 'initiator')
  and not exists (select 1 from agent_runs r
                   where r.conversation_id = e.conversation_id and r.status in ('queued', 'running')
                     and (r.agent_id = case when e.next_side = 'initiator' then e.initiator_id when e.next_side = 'target' then e.target_id end
                          or (e.next_side is null and r.agent_id in (e.initiator_id, e.target_id))))
  and (e.next_side is not null
       or not ($2::boolean and exists (select 1 from errand_extensions x where x.errand_id = e.id and x.state = 'staged' and x.revision = e.revision + 1)))`;

/**
 * 7, once steps are built (S6; D2, D3, D10): an open thread whose side that must act has nothing running and nothing runnable owed
 * (`mustAct`), decided under the ending's locks on the row as it is then, the first that applies (D2's pre-emption: the fuse, then the
 * consultations and the grace):
 *  - the fuse: either side's `*_fuse` at `turnsPerSide`, or the side due at its cap (`effectiveTurns`) → settled by the fuse, A and B read
 *    `fuse_turns`;
 *  - the routing counters: a side's unanswered consultations at `CONSULTS_LIMIT`, or `unsure_run` at `routeGrace` + 2 → settled
 *    provisionally, A `provisional`, B `provisional_b`;
 *  - nobody's turn (`next_side` null) → settled — the side that must act cannot: B `done_b`, A reads X's final;
 *  - else the side's lost turn queued again once (`requeueOnce`: `answer` for Y, `step` for X); `spent` → ended `unavailable (lost)` on that
 *    side, and the closing: both finals owed, B `stopped_b` (Y could not go on) or `peer_stopped`.
 * Every settling and ending owes both finals (deliver.ts `closeOpenedErrand`). Nothing ends silently.
 */
async function dueTurnsBuilt(deps: SweepDeps, swept: Swept): Promise<void> {
  const E = deps.config.errands;
  const built = deps.built ?? BUILT;
  const [cap, ext] = clampParams(clampOf(deps));
  const { rows } = await deps.db.query<Head>(
    `select e.id, e.conversation_id as "conversationId", e.initiator_id as "initiatorId", e.target_id as "targetId"
       from errands e where ${mustAct} order by e.created_at, e.id`,
    [cap, ext],
  );
  for (const h of rows) {
    let ended: EndedRuns | null = null;
    let finals: QueuedTurn[] = [];
    let closed: Closed | null = null;
    const out = await deps.db.tx(async (t) => {
      ended = null;
      finals = [];
      closed = null;
      const e = await lockForEnding(t, h);
      if (!e) return null;
      const still = await t.query(`select 1 from errands e where e.id = $3 and ${mustAct}`, [cap, ext, e.id]);
      if ((still.rowCount ?? 0) === 0) return null;
      const side = e.nextSide;
      const settled = async (how: Settling, as: "fused" | "provisional" | "stranded") => {
        closed = await settleBy(t, deps, e, how);
        return closed === null ? null : as;
      };
      const dueTurns = side === "initiator" ? e.initiatorTurns : side === "target" ? e.targetTurns : 0;
      const fuse = fuseOf(deps, e) ?? (side !== null && dueTurns >= cap ? FUSE_TURNS : null);
      if (fuse !== null) return settled(fuse, "fused");
      if (!isPerson(e) && (e.initiatorConsults >= CONSULTS_LIMIT || e.targetConsults >= CONSULTS_LIMIT || e.unsureRun >= E.routeGrace + 2)) {
        return settled({ provisional: true, b: "provisional_b" }, "provisional");
      }
      // Nobody's turn: settled, A told so by A's own idempotent `done` line (fix round 1 #7: not left to X's final, which may be refused or fail).
      if (side === null) return settled({ b: "done_b" }, "stranded");
      const queued = await requeueOnce(t, e.id, side, side === "target" ? "answer" : "step", clampOf(deps));
      if (queued !== "spent") return queued;
      // (One life, H4: X's lost step on a person card, its one retry spent — closed on X's side through the one close.)
      if (isPerson(e)) {
        const closed = await closePerson(t, e, { reason: "unavailable", cause: "lost", side: "initiator" }, { built });
        ended = closed?.ended ?? null;
        finals = closed?.queued ? [closed.queued] : [];
        return "spent" as const;
      }
      ended = await endErrand(t, e.id, "unavailable", { cause: "lost", side, built });
      finals = await takeFinals(t, deps, e);
      return "spent" as const;
    });
    if (out === null || out === "deferred") continue;
    if (out === "spent") {
      swept.lost++;
      await afterEnding(deps, h.id, ended);
      for (const q of finals as QueuedTurn[]) deps.afterCommit?.(q.errand.errandId ?? h.id, { queued: q });
    } else if (out === "fused" || out === "provisional" || out === "stranded") {
      await afterClosed(deps, swept, h.id, out, closed as unknown as Closed);
    } else {
      swept.requeued++;
      deps.afterCommit?.(out.errand.errandId ?? h.id, { queued: out });
    }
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
const ENDING = new Set(["done", "withdrawn", "ended_self", "ended_other", "private", "expired", "declined", "needs_approval", "unavailable_other", "unavailable_self", "too_long", "ended_operator"]);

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
  const lifted = m2Wire(deps.built);
  for (const r of rows) {
    if (r.delivered) {
      const message = toStored(r);
      deps.conversations?.publish({ messages: [message], conversations: [] }, deps.log);
      if (ringsForOwner(message)) deps.push?.errandReceived({ conversationId: message.conversationId, ownerId: r.d_owner, seq: message.seq });
      if (lifted) {
        // Milestone 2 (S6 fix round 1 #9): counted as the outbox counts it (deliver.ts `endingCounted`): A's closing lines of milestone 2
        // too (a stop's, the fuse's, a provisional settling's), never B's copy.
        if (r.d_kind === "line" && isEndingLine(r.d_code)) {
          const of = await deps.db.query<{ errand_id: string }>("select errand_id from errand_deliveries where 'errand-unpublished:' || id::text = $1", [r.key]);
          const errandId = of.rows[0]?.errand_id;
          const reason = errandId === undefined ? null : await endingCounted(deps.db, r.d_code, errandId, r.d_owner, deps.built, r.id);
          if (reason !== null) deps.log.info({ metric: "errand_ended", reason }, "an errand ended");
        }
      } else if (r.d_kind === "line" && ENDING.has(r.d_code)) {
        deps.log.info({ metric: "errand_ended", reason: r.d_code === "done" ? "done" : (r.end_reason ?? "unknown") }, "an errand ended");
      }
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
