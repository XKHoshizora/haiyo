import type { EndedRuns } from "../agents/group-leave.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { checkErrandsBuilt } from "../config.ts";
import type { Notifier } from "../push/notify.ts";
import { createAskTool, type AskToolDeps, type ContinuationJudge } from "./ask.ts";
import { BUILT, type Built } from "./basis.ts";
import { createConsultOwner } from "./consult.ts";
import { endDeferred } from "./deferred.ts";
import { deliver, republishCards, type DeliverDeps } from "./deliver.ts";
import { reportsBuilt, runEnded } from "./engine.ts";
import { acceptExtension } from "./extension.ts";
import { createGuardText } from "./guard.ts";
import { continues } from "./judge.ts";
import { askerAdmissible } from "./limits.ts";
import { startNotesPass } from "./notes.ts";
import { acceptOpening, postOpening, withdraw, type PostDeps, type PostOutcome } from "./opening.ts";
import { createAskRoute, createRouteChecks } from "./route.ts";
import { errandsNotBuilt, type AskRoute, type ErrandsDeps } from "./seams.ts";
import { sweep } from "./sweep.ts";
import { askPerson } from "./to-person.ts";
import type { QueuedTurn } from "./types.ts";

/**
 * Errands (托办), lane A: the cross-lane functions as lane A builds them (`ErrandsDeps`, src/errands/seams.ts). Each task fills its seam
 * here; what is not built yet keeps Step 0's value (`errandsNotBuilt`: it rejects "errands: not built"), and `runEnded` is lane B's.
 * Wired into `app.deps.errands` by app.ts (A12). With `ERRANDS.enabled` false nothing of it is reachable (the ask answers `unavailable`,
 * the routes 404, nothing leaves the outbox) except the sweep's switch condition, which ends what is still live (D26 of block 1).
 */

export type ErrandsServiceDeps = Omit<AskToolDeps, "started" | "push"> & {
  /** After commit: delivered messages and S to their sockets. */
  conversations?: Pick<ConversationEvents, "publish">;
  /** A delivered card pushed to its owner again (X17): `Hub.pushNoticeAgain`. */
  realtime?: DeliverDeps["realtime"];
  push?: Pick<Notifier, "requestWaiting" | "errandReceived">;
  /** `AfterCommit`'s queued run: the worker woken, and the run pushed to its owner when it is not in an own conversation (A12 wires it). */
  announce?: (queued: QueuedTurn) => void;
  /** `AfterCommit`'s ended runs: announced and stopped as `endGrants`' callers do (A12 wires it). */
  ended?: (ended: EndedRuns) => void;
  /** The service's clock (ms): the hold window's. Default `Date.now`. */
  now?: () => number;
  /** Milestone 2, S0b (basis.ts): what is built — default the constants, which app.ts passes; the sweep queues under its clamp. */
  built?: Built;
  /** Milestone 2, S1: the routing judgement (`AskRoute`); default J1's `createAskRoute` over the service's judge (tests give a double). */
  askRoute?: AskRoute;
};

/** How long a post found early (its `hold_until` not reached on this clock) waits before it is tried again. */
const EARLY_RETRY_MS = 250;

/** What `createErrands` gives beyond the seams: 撤回, for the route (A11). */
export type Errands = ErrandsDeps & { withdraw(errandId: string, byId: string): Promise<"withdrawn" | "not_found"> };

/**
 * Lane A's `ErrandsDeps` so far: `ask` (A3, A4, A5; an ask that started an errand starts its notes pass after commit, A6a),
 * `askerAdmissible` (A5), `guardText` (A7a), `acceptOpening` (A7b; a held opening is posted by the hold timer at its `hold_until`, A9),
 * `afterCommit` (the outbox delivered; queued and ended runs to `announce` / `ended`); `idle` waits for the notes passes, posts and
 * deliveries under way (not for a hold still waiting: the sweep posts what a restart lost).
 */
export function createErrands(deps: ErrandsServiceDeps): Errands {
  // The configuration against what is built (config.ts `checkErrandsBuilt`): at start-up, before anything of errands runs.
  checkErrandsBuilt(deps.config.errands, deps.built ?? BUILT);
  const pending = new Set<Promise<unknown>>();
  const now = deps.now ?? Date.now;
  const track = (work: Promise<unknown>): void => {
    const p = work.finally(() => pending.delete(p));
    pending.add(p);
  };
  const deliverDeps: DeliverDeps = {
    db: deps.db,
    config: deps.config,
    log: deps.log,
    ...(deps.conversations ? { conversations: deps.conversations } : {}),
    ...(deps.realtime ? { realtime: deps.realtime } : {}),
    ...(deps.push ? { push: deps.push } : {}),
    // Milestone 2 (S2 fix round 2, #7): the outbox reads and pushes the cards of what is built.
    ...(deps.built ? { built: deps.built } : {}),
  };
  // I3-4 (design v3), once reports go by obligation: an ending a caller without S's row handed on (store.ts `endOrHalt`) is made here,
  // before the outbox — `endDeferred`, its own transaction; one read and nothing more when the errand carries no mark. A failure leaves
  // the mark for the sweep. Clamped: the two lines below as they were.
  const deferring = reportsBuilt(deps.built);
  const afterCommit: ErrandsDeps["afterCommit"] = (errandId, o) => {
    if (o?.queued) deps.announce?.(o.queued);
    if (o?.ended) deps.ended?.(o.ended);
    const failed = () => deps.log.error({ metric: "errand_deliver_failed" }, "an errand's delivery failed; the sweep delivers it");
    if (!deferring) {
      track(deliver(deliverDeps, errandId).catch(failed));
      return;
    }
    track(
      endDeferred(deps, errandId)
        .then(async (ended) => {
          if (ended === null) return;
          deps.ended?.(ended);
          await republishCards(deliverDeps, errandId);
        })
        .catch(() => deps.log.error({ metric: "errand_deferred_end_failed" }, "an errand's deferred ending failed; the sweep ends it"))
        .then(() => deliver(deliverDeps, errandId))
        .catch(failed),
    );
  };
  const postDeps: PostDeps = {
    db: deps.db,
    log: deps.log,
    config: deps.config,
    afterCommit,
    now,
    ...(deps.conversations ? { conversations: deps.conversations } : {}),
    ...(deps.realtime ? { realtime: deps.realtime } : {}),
    ...(deps.push ? { push: deps.push } : {}),
    ...(deps.social ? { social: deps.social } : {}),
    ...(deps.built ? { built: deps.built } : {}),
  };
  /** The hold timer: the post of a held opening at its `hold_until` on the service's clock; one found early is tried again shortly. */
  const held = (errandId: string, holdUntil: Date): void => {
    const timer = setTimeout(() => {
      track(
        postOpening(postDeps, errandId).then(
          (out: PostOutcome) => {
            if (out === "early") held(errandId, new Date(now() + EARLY_RETRY_MS));
          },
          () => deps.log.error({ metric: "errand_post_failed" }, "an errand's opening could not be posted; the sweep posts it"),
        ),
      );
    }, Math.max(0, holdUntil.getTime() - now()));
    timer.unref?.();
  };
  const errands: Errands = {
    ...errandsNotBuilt,
    // Lane B's (the port reaches it directly too): the app's one `ErrandsDeps` carries every seam that is built.
    runEnded,
    // (Assigned whole: the seam's `o` — an answer, or B9y's report — reaches it.)
    askerAdmissible,
    guardText: createGuardText(deps),
    // Milestone 2, S3 (I3's flip): X's extension, posted under the same guard as the opening.
    acceptExtension: (runId, cleanedText, cited) =>
      acceptExtension(
        // (The integrated fix round, C: a supplement to a person is held — the opening's hold timer and clock post it.)
        { ...deps, afterCommit, held, now, ...(deps.conversations ? { conversations: deps.conversations } : {}), ...(deps.realtime ? { realtime: deps.realtime } : {}), ...(deps.built ? { built: deps.built } : {}) },
        runId,
        cleanedText,
        cited,
      ),
    acceptOpening: (runId, cleanedText) => acceptOpening({ ...deps, afterCommit, held, now, ...(deps.realtime ? { realtime: deps.realtime } : {}) }, runId, cleanedText),
    afterCommit,
    // Milestone 2, D4 (F1): `consult_owner`'s answer — noted for a step or answer of an open thread whose message will post.
    consultOwner: createConsultOwner(deps),
    // Milestone 2, S1 (D2): a post's routing, for R3's post; over J1's judgement when given.
    routeChecks: createRouteChecks({ db: deps.db, config: deps.config, log: deps.log, askRoute: deps.askRoute ?? createAskRoute(deps) }),
    withdraw: (errandId, byId) => withdraw(postDeps, errandId, byId),
    idle: async () => {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
  };
  /** The notes pass of an errand the ask just started (never waited for: the ask's reply goes on; a pass that fails is the sweep's, A12). */
  const started = (errandId: string): void => {
    track(
      startNotesPass({ ...deps, afterCommit: (id, o) => errands.afterCommit(id, o) }, errandId).catch(() =>
        deps.log.error({ metric: "errand_notes_failed" }, "an errand's notes pass failed; the sweep runs it again"),
      ),
    );
  };
  // J2: the continuation judgement over the service's judge (judge.ts `continues`; closed while `continuesAt` is null); a test's own kept.
  const continuation: ContinuationJudge = deps.continues ?? ((ownerId, state, o) => continues(deps, ownerId, state, o));
  // P2: the real errand to a person (to-person.ts `askPerson`; only called once `BUILT.toPerson`), a test's own kept.
  // (One life, review #3: a card due to close that the ask closed is told through the service's `afterCommit`.)
  errands.ask = createAskTool({ ...deps, started, afterCommit, continues: continuation, askPerson: deps.askPerson ?? askPerson });
  // The sweep (A12): what a crash, a restart or a lost timer left — passes started again (tracked, not waited for), owed runs queued,
  // due holds posted, lost drafts and turns ended or queued again once, expired threads ended, the outbox healed; with either switch off,
  // only the switch condition (errands off: nothing else).
  errands.sweep = async () => {
    await sweep({
      db: deps.db,
      config: deps.config,
      log: deps.log,
      afterCommit,
      post: (errandId) => postOpening(postDeps, errandId),
      notesPass: started,
      now,
      ...(deps.built ? { built: deps.built } : {}),
      ...(deps.conversations ? { conversations: deps.conversations } : {}),
      ...(deps.realtime ? { realtime: deps.realtime } : {}),
      ...(deps.push ? { push: deps.push } : {}),
    });
  };
  return errands;
}
