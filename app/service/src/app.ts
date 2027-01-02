import { finishFirstLooks } from "./agents/set-look.ts";
import { ledgerRead, reconcile as reconcilePictures } from "./images/records.ts";
import { openaiImages, type ImageEngine } from "./images/engine.ts";
import { geminiImages } from "./images/gemini.ts";
import { picturesOf, type Pictures } from "./images/pipeline.ts";
import { editOf, inputQuoteOf, ledgerOn, MIN_WEB_BUILD_PICTURES, notReady, type WithPictureLedger } from "./images/settings.ts";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest, type FastifySchema } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { z } from "zod";
import { gatewayCeilingMs, loadConfig, type Config } from "./config.ts";
import { createDb, DEFAULT_ACQUIRE_TIMEOUT_MS, type Db } from "./db.ts";
import { ANSWER_FLOOR, type AnswerFloor } from "./auth/answer-floor.ts";
import { createAuth, createSessionEvents, registerAuthRoutes, type Auth, type SessionEvents } from "./auth/auth.ts";
import { registerEmailChangeRoutes } from "./auth/email-change-routes.ts";
import { registerRegistrationRoutes } from "./auth/register.ts";
import { AppError, frameworkErrors, registerErrorHandling } from "./errors.ts";
import { errSerializer } from "./log-errors.ts";
import { registerSessionRoutes, relaySessionCookies } from "./session.ts";
import { registerDeletionRoutes } from "./accounts/deletion.ts";
import { registerDeviceRoutes } from "./accounts/devices.ts";
import { eraseDue, reapplyErasureList } from "./accounts/erase.ts";
import { createBlobStore, type BlobStore } from "./attachments/blob.ts";
import { registerBodyDeadline } from "./body-deadline.ts";
import { runSweep, startSweeper } from "./attachments/sweeper.ts";
import { codeOf, forgetLocked, lockWhatIsOpen } from "./words/job.ts";
import { configureStats } from "./memory/stats.ts";
import { sweepMemoryChanges } from "./memory/sweep.ts";
import { sweepExpiredSignups } from "./auth/invites.ts";
import { registerAttachmentRoutes } from "./attachments/routes.ts";
import { createUploadSlots, type UploadSlots } from "./attachments/slots.ts";
import { registerOthersRoutes } from "./accounts/others-routes.ts";
import { registerAccountRoutes } from "./accounts/routes.ts";
import { announceEnded, leaveGroupsOfDeleted } from "./agents/group-leave.ts";
import { endMemoryCalls } from "./memory/call.ts";
import { startNoteJudge, type NoteJudge } from "./memory/judge.ts";
import { runSummary } from "./agents/summary/job.ts";
import { createLookWriter, lookWriterModel, type LookWriter } from "./agents/look-writer.ts";
import { listenLookChanges } from "./agents/look-signal.ts";
import type pg from "pg";
import { WordsClient } from "./words/door.ts";
import { checkTextKeys, holdTextKeys } from "./words/known.ts";
import { onUnopened } from "./words/lock.ts";
import { runDigestJob } from "./memory/digest.ts";
import { runSelfJob } from "./memory/self-writer.ts";
import { runDreamJob } from "./memory/dream.ts";
import { runCatchUp } from "./memory/catchup.ts";
import { runFlags } from "./memory/hearsay.ts";
import { reviewOrAgain } from "./memory/pipeline.ts";
import { setModelEntryMax } from "./memory/clean.ts";
import { runUntell } from "./agents/tell/untell.ts";
import { runCover } from "./memory/coverage.ts";
import { createReviewer, realTimer, type Reviewer, type SetTimer } from "./memory/reviewer.ts";
import { createAgentPort, recoverRuns, startStaleRunSweep, sweepStaleRuns, type DbAgentPort } from "./agents/port-impl.ts";
import { remarksThere } from "./principals/remarks.ts";
import { createElsewhere } from "./agents/tools/elsewhere.ts";
import { createToolbox } from "./agents/tools/index.ts";
import { deepseekEngine, exaEngine, type WebEngine } from "./agents/tools/web/engine.ts";
import { fuseMicroUsd, sweepSearchDays } from "./agents/tools/web/hold.ts";
import { decideProactive } from "./agents/proactive/decide.ts";
import { followCandidate } from "./agents/proactive/follow.ts";
import { groupsOn } from "./conversations/store.ts";
import { createProactiveScheduler, type ProactiveScheduler } from "./agents/proactive/scheduler.ts";
import { actOnTriggered, afterWaiting } from "./agents/runs.ts";
import { registerRunRoutes } from "./agents/run-routes.ts";
import type { WithExternal } from "./agents/external/authority.ts";
import { registerCloud } from "./agents/external/cloud/index.ts";
import { registerDeskRoutes } from "./agents/external/desk.ts";
import { registerOwnerChatRoutes } from "./agents/external/chat.ts";
import { registerPairingRoutes } from "./agents/external/pairing.ts";
import { profileOf } from "./agents/external/profile.ts";
import { registerExternalRoutes } from "./agents/external/routes.ts";
import { CONNECTOR_MIN_VERSION, CONNECTOR_PROOF_VERSION, CONNECTOR_WS_PATH, MAX_CONNECTOR_FRAME, registerConnectorSocket } from "./agents/external/socket.ts";
import { buildExternal, externalWanted } from "./agents/external/wire.ts";
import { registerRunMcp, RUN_MCP_CALLS_PER_MINUTE } from "./mcp/server.ts";
import { registerAgentRoutes } from "./agents/routes.ts";
import { registerMemoryRoutes } from "./memory/routes.ts";
import { registerMyDataRoutes } from "./mydata/routes.ts";
import { createAgentWorker, SHUTDOWN_GRACE_MS, within, type AgentWorker } from "./agents/runtime/worker.ts";
import { registerPrincipalRoutes } from "./principals/routes.ts";
import { createJudge, type Judge } from "./judge/client.ts";
import { JudgeWatch } from "./judge/watch.ts";
import { createMailSender, RESEND_API_URL, type MailSender } from "./auth/mail-sender.ts";
import { SiteRest } from "./models/site-rest.ts";
import { createModelGateway, type ModelGateway } from "./models/gateway.ts";
import { registerModelRoutes } from "./models/routes.ts";
import { registerCatalogRefresh } from "./providers/catalog-refresh.ts";
import { guardedFetch } from "./providers/guard.ts";
import { createProviderProbe, PROBE_GUARD, type ProviderProbe } from "./providers/probe.ts";
import { registerProviderRoutes } from "./providers/routes.ts";
import { createSocialEvents, type SocialEvents } from "./social/events.ts";
import { registerAgentContactRoutes } from "./social/agent-contact-routes.ts";
import { registerContentReportRoutes } from "./social/content-reports.ts";
import { registerAgentGroups } from "./social/agent-groups.ts";
import { registerFriendshipRoutes } from "./social/friendship-routes.ts";
import { createFriendsWorker, type FriendsWorker } from "./agents/friends/worker.ts";
import { announceTimers } from "./agents/timers/announce.ts";
import { registerTimerRoutes } from "./agents/timers/routes.ts";
import { createTimersWorker, type TimersWorker } from "./agents/timers/worker.ts";
import { askOfExternalRun } from "./errands/ask.ts";
import { registerErrandRoutes } from "./errands/routes.ts";
import { errandsNotBuilt, type ErrandsDeps } from "./errands/seams.ts";
import { createErrands } from "./errands/service.ts";
import { registerSocialRoutes } from "./social/routes.ts";
import { createConversationEvents, type ConversationEvents } from "./conversations/events.ts";
import { registerConversationRoutes } from "./conversations/routes.ts";
import { createReadEvents, type ReadEvents } from "./messages/read.ts";
import { registerMessageRoutes } from "./messages/routes.ts";
import { createSearches, type Searches } from "./messages/walk.ts";
import { addressKey, clientIp, perPrincipalLimit } from "./limits.ts";
import { appOriginCheck } from "./origin.ts";
import { applyConnectTuning } from "./net-tuning.ts";
import { createSiteKeyTester, type SiteKeyTester } from "./site-key-test.ts";
import { createSiteKeys, keyNow, MAIL_KEY_VARIABLE, mailDelivered, siteKey, useVariableKey, type SiteKeys, type WithSiteKeys } from "./site-keys.ts";
import { publishSite } from "./site-config.ts";
import { publishSiteNumbers } from "./site-numbers.ts";
import { createSlots } from "./slots.ts";
import type { Hub } from "./sync/hub.ts";
import { registerSync } from "./sync/routes.ts";
import { WS_PATH } from "./sync/ws.ts";
import { PRODUCT_NAME } from "./brand.ts";
import { registerWebClient } from "./web.ts";
import { registerAppLinks } from "./app-links.ts";
import { createApnsClient, type ApnsClient } from "./push/apns.ts";
import { PUSH_SLOT, pushPairOf } from "./push/credential.ts";
import type { PushEnv } from "./push/devices.ts";
import { createPushAvatars } from "./push/avatar-link.ts";
import { createNotifier, type Notifier } from "./push/notify.ts";
import { registerPushRoutes } from "./push/routes.ts";
import { createWebPush, vapidPublicKey, type WebPush } from "./push/web.ts";
import { pushWhispers, registerWhisperRoutes } from "./whispers/routes.ts";
import { expireWhispers, removeOldWhispers } from "./whispers/store.ts";
import { deliverReminders } from "./metering/reminders.ts";
import { siteSpendWatch } from "./metering/site-spend.ts";
import { createOperatorAuth, type OperatorAuth } from "./admin/auth.ts";
import { registerHostSplit } from "./admin/host.ts";
import { registerAdminRoutes } from "./admin/routes.ts";
import { adminSweep } from "./admin/audit.ts";
import { mailSiteHealth } from "./admin/health.ts";
import { mailJudgeAlert, mailModelAlerts, mailSpendAlert } from "./admin/alerts.ts";
import { registerAdminClient } from "./admin/files.ts";
import { sweepDiagnostics } from "./agents/diagnostics.ts";
import { mailPolicy, sweepMail } from "./auth/mailer.ts";
import { sweepSessions } from "./auth/session-sweep.ts";

/** Everything the app needs from outside; tests override pieces (e.g. raised rate limits). */
export interface Deps {
  config: Config;
  db: Db;
  /** Where avatars and attachments live; tests inject a temp-dir store. */
  blobs: BlobStore;
  /** Per-app registry of "friendships/blocks changed" listeners; fired after commit. */
  social: SocialEvents;
  /** Per-app registry of "messages stored" / "membership changed" listeners; fired after commit. */
  conversations: ConversationEvents;
  /** Per-app registry of "a direct-chat read marker moved" listeners; fired after the update. */
  reads: ReadEvents;
  /** Per-app registry of "a session was deleted" listeners (sign-out, password reset, expiry cleanup). */
  sessions: SessionEvents;
  /** Uploads in progress per principal (at most 3 each). */
  uploads: UploadSlots;
  /** Whose batch of messages is looked at next, of all the searches under way (messages/walk.ts). */
  searches: Searches;
  /** How `POST /api/providers/:id/test` and `…/models/refresh` reach a provider (default: a GET of its model list through `guardedFetch`). */
  providerProbe: ProviderProbe;
  /** How the service talks to a language model (default: the AI SDK through `guardedFetch`); tests inject a scripted one. */
  models: ModelGateway;
  /** The judgement model (src/judge/client.ts); null when `JUDGE` is not configured. Tests inject a scripted one. */
  judge: Judge | null;
  /**
   * When a person's message in a group is judged for an unasked reply (src/agents/proactive/scheduler.ts); built with the
   * reply worker's port. Agent groups can open even without a judge (in tests only by request, `BuildOptions.proactive`).
   */
  proactive: ProactiveScheduler | null;
  /**
   * What an Agent remembers, decided in the background (src/memory/reviewer.ts); built with the reply worker's port, and
   * null in tests unless they ask (`BuildOptions.memory`).
   */
  memory: Reviewer | null;
  /**
   * The web search's engine (src/agents/tools/web/engine.ts): built when `TOOLS.web.enabled` and the variable its
   * `apiKeyEnv` names holds a key; null otherwise (the default) — then no reply is offered web search and nothing shows
   * it (`GET /api/models` has no `webSearchAvailable`). Tests inject a fake one; none ever calls a real engine.
   */
  webEngine: WebEngine | null;
  /**
   * Pictures in chat (src/images/): the image engine — built when `IMAGES.enabled`, one picture is priced and the variable its
   * `apiKeyEnv` names holds a key; null otherwise (the default). Tests inject a fake; none ever calls a vendor. And the pipeline made of
   * it (`pictures`: images/pipeline.ts `picturesOf`), null whenever the site cannot draw — then no reply is offered `generate_image`
   * and nothing shows it.
   */
  imageEngine: ImageEngine | null;
  /**
   * The engine that takes pictures with the prompt (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md): null (the
   * default) while there is none — `generate_image` is then offered without `images`, as before. Tests inject a fake.
   */
  imageEditEngine: ImageEngine | null;
  pictures: Pictures | null;
  /**
   * The site's keys for outside services (src/site-keys.ts): for each use, the back office's key for it, else its deployment variable. The
   * same lookup is on the configuration (`config.siteKeys`), where the readers of a key find it; here for the back office's commands
   * and page, and for a test to have the table read again after its clean-up (`reload()`).
   */
  siteKeys: SiteKeys;
  /** `secret.test` of the back office: one cheap call per use of a key's name (src/site-key-test.ts). Tests may give their own. */
  testSiteKey: SiteKeyTester;
  /**
   * The APNs sender (src/push/apns.ts): built when `APPLE_TEAM_ID` and `APPLE_BUNDLE_ID` are set (docs/design/2026-12-09-admin-
   * external-services.md, revision 5), signing with the pair in effect at each send — the back office's (slot `push`), else the
   * deployment's `APNS_KEY_ID` and `APNS_KEY_P8`, else none: nothing is pushed then. Null without the two ids — then nothing is pushed
   * and one line at start names what is missing. Tests inject one pointed at a local fake (or point the app's own at one:
   * `BuildOptions.apnsOrigins`); none ever reaches Apple.
   */
  apns: ApnsClient | null;
  /**
   * The sender of notifications to browsers (src/push/web.ts): always there, its key follows from `AUTH_SECRET`. Null: none is sent (the
   * tests, unless a file gives one pointed at a local fake: tests/helpers/harness.ts).
   */
  webPush: WebPush | null;
  /**
   * Errands (托办; src/errands/seams.ts): the cross-lane functions. Step 0's value is `errandsNotBuilt` (every function rejects
   * "errands: not built", but `sweep` and `idle`, which resolve, and `afterCommit`, which does nothing); the errands lanes build it.
   */
  errands: ErrandsDeps;
}

/** One registered route (a GET also yields its HEAD), as declared: method, URL pattern and schema. */
export interface RouteEntry {
  method: string;
  url: string;
  schema: FastifySchema | undefined;
  websocket: boolean;
  /** A HEAD Fastify derived from the GET of the same URL (same handler, no body sent). */
  derived: boolean;
}

declare module "fastify" {
  interface FastifyInstance {
    deps: Deps;
    auth: Auth;
    /** The in-process socket registry and push delivery (src/sync/hub.ts). */
    realtime: Hub;
    /** Every route the app serves, in registration order (diagnostics; the fuzz suite walks it). */
    routeList: readonly RouteEntry[];
    /** The reply worker's port (src/agents/port-impl.ts): routes announce runs and reach a run in flight through it. */
    agentPort: DbAgentPort;
    /** The reply worker (src/agents/runtime/worker.ts); with `agentWorker: false` tests run replies with `runOnce()`. */
    agentWorker: AgentWorker;
    /** The stale-run sweep (src/agents/port-impl.ts `sweepStaleRuns`): `run()` sweeps now; the timer does it every minute. */
    staleRunSweep: { run(): Promise<number> };
    /**
     * The errands' sweep (`deps.errands.sweep`): `run()` sweeps now, or joins the sweep under way (it resolves: a failure is logged
     * once); its timer runs every `ERRANDS.sweepMs` whatever the switches say (and once after start; neither with
     * `errandsSweepTimer: false`) — with a switch off the sweep does only its switch condition —, and closing the app waits for a
     * sweep under way.
     */
    errandsSweep: { run(): Promise<void> };
    /** Delivers queued mail in `resend` mode (src/auth/mail-sender.ts); in `outbox` mode `runOnce()` does nothing. */
    mailSender: MailSender;
    /** Who a stored message is pushed to, and the push's counters (src/push/notify.ts). */
    push: Notifier;
    /** The Agent social worker (src/memory/judge.ts): the persona aid, and in ring 1b the notes judge; `runOnce()` does one pass. Does nothing until lane A. */
    noteJudge: NoteJudge;
    /** Agent friends' worker (src/agents/friends/worker.ts): queues the turns that wait in pair chats; `wake()` after a commit that made one wait. */
    friends: FriendsWorker;
    /** Timers' worker (src/agents/timers/worker.ts): at a timer's moment, its reply; `tick(now)` does one pass. */
    timers: TimersWorker;
    /** The look's description writer (src/agents/look-writer.ts): `runOnce()` does one job; woken by an upload. */
    lookWriter: LookWriter;
    /** The operators' login (src/admin/auth.ts), or null when `ADMIN_ORIGIN` is unset: then nothing of the back office exists. */
    operatorAuth: OperatorAuth | null;
  }
}

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** What is not a dependency of the routes: where the log goes. */
export interface BuildOptions {
  /** The first wait before the erasure list outside the database is asked again when it cannot be read (doubling, at most 30 s); tests shorten it. */
  erasureListRetryMs?: number;
  /** JSON log lines at info level go here (tests capture them). Default: stdout, and nothing under test. */
  logStream?: { write(line: string): void };
  /** Delay before the first scheduled attachment sweep (default one minute); tests shorten it. */
  sweepInitialDelayMs?: number;
  /** The least time a registration's or reset request's success takes (default `ANSWER_FLOOR`); tests shorten it. */
  answerFloor?: AnswerFloor;
  /**
   * Tests only, and deliberately not configuration (no variable can set it): providers may then be reached at
   * loopback addresses, and over plain `http:` there, so tests can stand up a local stub (src/providers/guard.ts).
   */
  allowInsecureLocal?: boolean;
  /** Tests only: supplying a fetcher asks for the catalogue timer too. No test downloads a real catalogue. */
  catalogFetch?: typeof fetch;
  /** Let a test start that first fetch on the next turn without waiting up to a minute for it. */
  catalogRandom?: () => number;
  /**
   * Tests only: `false` turns the reply worker's background loop off (no polling, no wake-ups); replies then run only
   * when the test calls `app.agentWorker.runOnce()` or `drain()`.
   */
  agentWorker?: false;
  /**
   * The stale-run sweep's timer (default: first a minute after start, then every minute). Tests: `false` turns it off
   * (`app.staleRunSweep.run()` still sweeps by hand), or shorter delays.
   */
  staleRunSweep?: false | { initialDelayMs?: number; intervalMs?: number };
  /** The job that locks what is open (src/words/job.ts; default: first a minute after start, then every ten). Tests: `false` turns it off. */
  wordsJob?: false | { initialDelayMs?: number; intervalMs?: number };
  /**
   * The proactive scheduler (`Deps.proactive`), built when the judgement model is configured, waiting
   * `PROACTIVE.debounceMs`. Tests: `false` builds none, `{ delayMs }` a shorter wait.
   */
  proactive?: false | { delayMs?: number };
  /**
   * The reviewer (`Deps.memory`), built always: whose model a call uses (the owner's own choice, else the site's) is decided per call (`memoryCall`), and one with none to call does nothing. Tests: `false` builds none, and
   * `{ now, setTimer }` run its quiet timers on their own clock (tests/helpers/harness.ts `testClock`).
   */
  memory?: false | { now?: () => number; setTimer?: SetTimer };
  /**
   * Tests only: `apiUrl` points the mail sender at a local stand-in for the provider (no variable can set it), `sender: false` turns its
   * timer off (`app.mailSender.runOnce()` delivers by hand), `{ intervalMs }` shortens it. Used only in `MAIL_MODE=resend`.
   */
  mail?: { apiUrl?: string; callTimeoutMs?: number; refusedPauseMs?: number; sender?: false | { intervalMs?: number } };
  /**
   * Tests only (no variable can set it): Apple's two push hosts replaced by local stand-ins, for the app's own sender and push's key
   * test (`secret.test`), so that neither ever reaches Apple.
   */
  apnsOrigins?: Readonly<Record<PushEnv, string>>;
  /**
   * The tools replies may be offered (src/agents/tools/index.ts `createToolbox`; whether a reply is offered them is
   * `begin`'s: `TOOLS.enabled`, its model), built always. Tests: `false` builds none, so every reply is the one call it
   * was before tools (tests/helpers/harness.ts builds none unless a test asks).
   */
  tools?: false;
  /**
   * A new Agent's first reply, which greets its owner (src/agents/conversation.ts `createAgent`), queued at creation:
   * default on. Tests: `false` queues none (tests/helpers/harness.ts queues none unless a test asks), so a test's first
   * reply is the one it scripts.
   */
  greeting?: false;
  /**
   * The realtime hub's heartbeat timer (src/sync/hub.ts `tick`: pings, and closes the sockets of expired sessions; default
   * every `HEARTBEAT_MS`). Tests: `false` turns the timer off (`app.realtime.tick()` beats by hand), as the harness does, so
   * that no timer starts a statement while it empties the database between two tests.
   */
  heartbeat?: false;
  /**
   * The push's own timer (src/push/notify.ts: the counters' line and the expired-phone sweep; default every 10 minutes).
   * Tests: `false` turns it off (`app.push.sweepExpired()` and `app.push.flush()` by hand), as the harness does, for the
   * same reason as `heartbeat`.
   */
  pushTimer?: false;
  /** The clock of the push's quiet windows (src/push/notify.ts `REQUEST_QUIET_MS`), default `Date.now`. Tests: the harness's clock. */
  pushNow?: () => number;
  /** The timers of the push's badge corrections (src/push/notify.ts `badgeMayHaveChanged`), default `setTimeout`. Tests: the harness's clock. */
  pushSetTimer?: (fn: () => void, ms: number) => { clear(): void };
  /**
   * The Agent social worker's own timer (src/memory/judge.ts `startNoteJudge`: the persona aid in ring 1a, the notes judge in ring
   * 1b; default every `OTHERS.judgePollMs`). Tests: `false` turns it off (`app.noteJudge.runOnce()` by hand), as the harness does,
   * for the same reason as `heartbeat`.
   */
  noteJudgeTimer?: false;
  /**
   * The look's description writer working by itself (woken by an upload, and a poll every minute). Tests: `false` — as the harness
   * does — and `app.lookWriter.runOnce()` does a job by hand.
   */
  lookWriter?: false;
  /**
   * The errands' sweep by itself (its first run after start and its timer, every `ERRANDS.sweepMs`). Tests: `false` turns both off
   * whatever `ERRANDS.enabled` says (`app.errandsSweep.run()` by hand), as the harness does unless a file asks, for the same reason as
   * `heartbeat`.
   */
  errandsSweepTimer?: false;
  /**
   * Agent friends' worker by itself (its timer every `FRIENDS.pollMs`, and its wake-ups). Tests: `false` turns both off
   * (`app.friends.tick()` does one pass by hand), as the harness does, for the same reason as `heartbeat`.
   */
  friendsTimer?: false;
  /**
   * The timers' worker by itself (its timer every `AGENT_TIMERS_POLL_MS`, src/agents/timers/worker.ts). Tests: `false` turns it off
   * (`app.timers.tick(now)` does one pass by hand, at a given clock), as the harness does, for the same reason as `heartbeat`.
   */
  timersTimer?: false;
  /** The clock the `timer` tool counts by (src/agents/timers/tool.ts); default the wall clock. Tests fake it. */
  timersNow?: () => Date;
}

/**
 * A URL as it may be logged: without its query string, which carries WebSocket tickets, e-mail
 * verification tokens and search terms. Only `?[redacted]` shows that there was one.
 */
/**
 * One run of the sweep on the memory changes' timer (`MEMORY.changesSweepMs`). Each step's failure is logged (a code, never a
 * note or a whisper) and the next goes on:
 * - the record of what memory changed, kept 30 days (memory/sweep.ts);
 * - whispers left open 7 days expire — a `found_elsewhere` one a day (`WHISPERS.elsewhereTtlHours`) — (whispers/store.ts),
 *   each pushed to its owner (never logged; a failed told reply's slot follows its push, sync/hub.ts); answered and
 *   expired ones made 30 days ago are deleted;
 * - reminders about money recorded by a settlement whose whisper was never made (the service stopped between the two) are
 *   made, pushed and counted (metering/reminders.ts `deliverReminders`);
 * - the web search's counts of site days more than a week old are deleted (agents/tools/web/hold.ts `sweepSearchDays`);
 * - unverified accounts whose verification link has expired are removed with their invite note, at most 100 a run
 *   (auth/invites.ts `sweepExpiredSignups`; the count is logged, nothing else);
 * - mail rows queued 30 days ago (but one still to be delivered), Better Auth's expired `verification` rows (reset links) and changes of a
 *   sign-in e-mail whose time is over are deleted (auth/mailer.ts `sweepMail`; the counts are logged, nothing else);
 * - sign-in rows past their expiry are deleted (auth/session-sweep.ts; the count is logged, nothing else).
 * (The phones of expired sessions are swept on the push's own timer, src/push/notify.ts: not here, so that turning this one
 * off never keeps them.)
 * `hub` null: nobody to tell yet.
 */
export async function changeSweep(
  deps: Pick<Deps, "db"> & Partial<Pick<Deps, "conversations" | "blobs">>,
  config: Config,
  log: FastifyBaseLogger,
  hub: Pick<Hub, "pushWhisper" | "pushNoticeAgain"> | null,
): Promise<{ unsent: number; abandoned: number }> {
  await sweepMemoryChanges(deps.db).catch((err: unknown) => log.warn({ code: (err as { code?: string }).code }, "memory change sweep failed; trying again next interval"));
  await sweepDiagnostics(deps.db).catch(() => log.warn({ code: "run_diagnostics_sweep_failed" }));
  const expired = await expireWhispers(deps.db, new Date(), { elsewhereTtlHours: config.whispers.elsewhereTtlHours }).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "whisper sweep failed; trying again next interval");
    return [];
  });
  await removeOldWhispers(deps.db).catch((err: unknown) => log.warn({ code: (err as { code?: string }).code }, "whisper clean-up failed; trying again next interval"));
  const reminded = await deliverReminders(deps.db, config, log).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "reminder sweep failed; trying again next interval");
    return [];
  });
  for (const r of reminded) log.info({ metric: r.metric }, "a reminder about money was made for its owner");
  await sweepSearchDays(deps.db, new Date(), config.siteTimezone).catch((err: unknown) => log.warn({ code: (err as { code?: string }).code }, "web search count sweep failed; trying again next interval"));
  const signups = await sweepExpiredSignups(deps.db, { limit: 100 }).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "expired sign-up sweep failed; trying again next interval");
    return 0;
  });
  if (signups > 0) log.info({ metric: "expired_signups_removed", count: signups }, "unverified sign-ups with an expired link were removed");
  const mail = await sweepMail(deps.db).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "mail retention sweep failed; trying again next interval");
    return { mails: 0, links: 0 };
  });
  if (mail.mails + mail.links > 0) log.info({ metric: "mail_rows_removed", mails: mail.mails, links: mail.links }, "mail rows past their 30 days and expired reset links were removed");
  const signIns = await sweepSessions(deps.db).catch((err: unknown) => {
    log.warn({ code: (err as { code?: string }).code }, "expired sign-in sweep failed; trying again next interval");
    return 0;
  });
  if (signIns > 0) log.info({ metric: "expired_sessions_removed", count: signIns }, "sign-in rows past their expiry were removed");
  // Accounts whose 14 days after their person asked to delete them are over (and ids on the erasure list a restore brought back) are
  // erased for good (accounts/erase.ts; it logs its own failures, one person at a time).
  if (deps.conversations && deps.blobs) {
    const noticeAgain = hub ? (conversationId: string, ownerId: string, seq: number) => void hub.pushNoticeAgain(conversationId, ownerId, seq) : undefined;
    await eraseDue({ db: deps.db, blobs: deps.blobs, conversations: deps.conversations, log, config, ...(noticeAgain ? { noticeAgain } : {}) }).catch((err: unknown) =>
      log.warn({ code: (err as { code?: string }).code }, "account erasure sweep failed; trying again next interval"),
    );
  }
  // The back office's (only with ADMIN_ORIGIN): the security log's 30 days, and each closed UTC day's audit checkpoint mailed to the
  // owners with the day's reconciliation (src/admin/audit.ts `adminSweep`; it logs its own failures).
  if (config.admin) await adminSweep(deps.db, mailPolicy(config), log);
  // ... and once a site day, the health mail to the owners when something is wrong or it is Monday (src/admin/health.ts).
  if (config.admin) {
    await mailSiteHealth(deps.db, config, mailPolicy(config, log), log).catch((err: unknown) =>
      log.warn({ code: (err as { code?: string }).code }, "the daily health mail failed; trying again next interval"),
    );
  }
  if (hub) pushWhispers(hub, [...expired, ...reminded.flatMap((r) => (r.whisper ? [r.whisper] : []))]);
  return { unsent: 0, abandoned: 0 };
}

/**
 * Makes `deps[field]` what `value()` says at EACH reading (docs/design/2026-12-09-admin-external-services.md, revision 2 §3): the web
 * search's engine and the picture pipeline are there only while their key is, and a key set or cleared in the back office changes
 * that for the next reply — nothing that reads `deps` needs to know. An assignment puts a plain value in its place (a test's fake).
 */
function liveDep<K extends keyof Deps>(deps: Deps, field: K, value: () => Deps[K]): void {
  Object.defineProperty(deps, field, {
    enumerable: true,
    configurable: true,
    get: value,
    set(v: Deps[K]) {
      Object.defineProperty(deps, field, { value: v, writable: true, enumerable: true, configurable: true });
    },
  });
}

/**
 * The web search's engine for `config` (src/agents/tools/web/engine.ts; `TOOLS.web.engine`, Exa by default): none while `TOOLS.web.enabled` is false (the
 * default: nothing is logged); with it on but no key in the variable its `apiKeyEnv` names, none either, and one line at
 * start says so (the variable's name, never a value) — the search is simply not offered; nor with a fuse
 * (`siteUsdPerDay`) below one search's estimate (`costMicroUsdPerSearch`; 0 among them), which would refuse every search.
 *
 * The key is NOT kept by the engine (docs/design/2026-12-09-admin-external-services.md, revision 2 §3): it reads it at each search
 * (src/site-keys.ts `siteKey`: the back office's value, else the deployment variable), so a key changed there is used by the next one.
 * `keyless` (the app's own, `buildApp`): the engine is built even while there is no key — the line is said all the same — because
 * the app offers it only while there is one, asked each time (`liveDeps`): a key set later needs no restart.
 */
export function webEngineOf(
  config: Config & WithSiteKeys,
  log: { info(details: Record<string, unknown>, msg: string): void; warn(details: Record<string, unknown>, msg: string): void },
  opts: { keyless?: boolean } = {},
): WebEngine | null {
  const web = config.tools.web;
  if (!web.enabled) return null;
  // A fuse that cannot hold one search at its estimate — 0, or above 0 but below it — would refuse every search: not
  // offered at all, and said once at start (review M1, re-review N3).
  const fuse = fuseMicroUsd(web);
  if (fuse < BigInt(web.costMicroUsdPerSearch)) {
    log.warn(
      { metric: "web_search_off", siteMicroUsdPerDay: fuse.toString(), costMicroUsdPerSearch: web.costMicroUsdPerSearch },
      "web search: TOOLS.web.siteUsdPerDay is less than one search's estimate (costMicroUsdPerSearch), so every search would be refused; it is not offered",
    );
    return null;
  }
  const apiKey = (): string | null => siteKey(config, "web_search");
  if (keyNow(apiKey) === null) {
    log.warn({ metric: "web_search_off", apiKeyEnv: web.apiKeyEnv }, "web search: TOOLS.web.enabled is on but its key variable is not set; it is not offered");
    if (opts.keyless !== true) return null;
  }
  const common = { baseUrl: web.baseUrl, apiKey, timeoutMs: web.timeoutMs, maxResults: web.maxResults, log };
  // `TOOLS.web.engine`: Exa's search (the default) or DeepSeek's.
  return web.engine === "exa_search" ? exaEngine({ ...common, type: web.exaType }) : deepseekEngine({ ...common, model: web.model });
}

/**
 * The engine that takes pictures with the prompt, for `config` (design 2026-12-09; `IMAGES.edit`): none while the site does not draw
 * at all (`notReady`), while `IMAGES.edit` names no engine or no key variable (nothing is logged: it is simply off), or while that
 * variable holds no key (one line says so, by the variable's name) — `generate_image` is then offered without `images`. The key is
 * read at each request and `keyless` builds it without one, as the web search's (`webEngineOf`). Drawing from words never goes through it.
 */
export function imageEditEngineOf(
  config: Config & WithSiteKeys,
  log: { info(details: Record<string, unknown>, msg: string): void; warn(details: Record<string, unknown>, msg: string): void },
  opts: { keyless?: boolean } = {},
): ImageEngine | null {
  if (notReady(config.images) !== null) return null;
  const edit = editOf(config.images);
  if (edit === null) return null;
  const apiKey = (): string | null => siteKey(config, "image_edit");
  if (keyNow(apiKey) === null) {
    log.warn({ metric: "images_edit_off", missing: "key", apiKeyEnv: edit.apiKeyEnv }, "pictures: IMAGES.edit names an engine but its key variable is not set; generate_image is offered without pictures");
    if (opts.keyless !== true) return null;
  }
  if (inputQuoteOf(config.images) === null) {
    log.warn({ metric: "images_edit_off", missing: "input_price" }, "pictures: IMAGES.edit names an engine but what one picture sent costs is not set (inputPointsMicro, inputCostMicroUsd); generate_image is offered without pictures");
    return null;
  }
  if (edit.engine === "gemini") return geminiImages({ baseUrl: edit.baseUrl, apiKey, model: edit.model, log });
  const { model } = config.images;
  return openaiImages({ baseUrl: edit.baseUrl, apiKey, model: edit.model, size: model.size, quality: model.quality, safetyIdentifier: model.safetyIdentifier, log });
}

/**
 * The image engine for `config` (src/images/engine.ts; pictures in chat): none while `IMAGES.enabled` is false (the default: nothing
 * is logged). With it on, none either — and ONE line at start says which setting is missing, by its name, never a value — while the
 * price of one picture (`IMAGES.model.pointsMicro`), its estimated cost (`costMicroUsd`) or the fuse (`siteUsdPerDay`) is not set, the
 * fuse is below one picture's estimate, or the variable `apiKeyEnv` names holds no key: the feature refuses to draw (no reply is
 * offered the tool). The key is read at each request and `keyless` builds it without one, as the web search's (`webEngineOf`).
 */
export function imageEngineOf(
  config: Config & WithSiteKeys,
  log: { info(details: Record<string, unknown>, msg: string): void; warn(details: Record<string, unknown>, msg: string): void },
  opts: { keyless?: boolean } = {},
): ImageEngine | null {
  const why = notReady(config.images);
  if (why === "off") return null;
  if (why !== null) {
    log.warn({ metric: "images_off", missing: why }, "pictures: IMAGES.enabled is on but drawing is not set up (the price of one picture, its estimated cost and the daily fuse must be set, the fuse at least one picture's estimate); no reply is offered the tool");
    return null;
  }
  const { model } = config.images;
  if (model.baseUrl === null || model.apiKeyEnv === null) return null; // (`notReady` said so above.)
  const name = model.apiKeyEnv;
  const apiKey = (): string | null => siteKey(config, "image");
  if (keyNow(apiKey) === null) {
    log.warn({ metric: "images_off", missing: "key", apiKeyEnv: name }, "pictures: IMAGES.enabled is on but its key variable is not set; no reply is offered the tool");
    if (opts.keyless !== true) return null;
  }
  return openaiImages({ baseUrl: model.baseUrl, apiKey, model: model.model, id: model.id, size: model.size, quality: model.quality, safetyIdentifier: model.safetyIdentifier, log });
}

/**
 * The ceiling on requests one client address (an IPv6 client's /64) may make a minute over all routes together, times `RATE_LIMIT_SCALE`
 * (security review S1-3): so that no single client looping on a cheap route — `GET /api/health` runs a statement, anonymously — can hold
 * the pool's connections (db.ts). 1 200 is ten times the largest budget one person has on any route it counts (120 a minute: sends, the
 * message list, one-message reads, the own reads), while one client is held to 20 requests a second.
 * What it counts: the API — data calls, and one request per avatar and per picture shown (they are API routes and read the database).
 * Not a grid's small pictures, one request a tile, which have limits of their own (attachments/small.ts). Not the web client's files
 * (page, bundles, fonts: `config.webClient`, no database), so the app itself always loads and can say its own line. A cold start is
 * then about 10 data calls plus one per avatar and picture on screen — some 20 to 80 — so 15 to 60 people behind one address (a campus,
 * a carrier's shared IPv4 address) can open the app in the same minute. Reasoned, not measured.
 */
export const GLOBAL_PER_ADDRESS_PER_MINUTE = 1200;

/** Routes the ceiling does not count: the two sockets (one upgrade, then frames with their own bounds) and the uploads (their own hourly budget and slots per person). The web client's files are left out by their route's `config.webClient`. */
const UNCOUNTED_ROUTES = new Set([WS_PATH, CONNECTOR_WS_PATH, "/api/conversations/:id/attachments"]);

/**
 * A page navigation (the browser opening a URL: a mail's link, a download opened in a tab, a reload) as opposed to the app's own
 * requests: `Sec-Fetch-Mode: navigate`, or, from a browser that sends no Sec-Fetch headers, a GET whose Accept asks for HTML.
 */
const isNavigation = (req: FastifyRequest): boolean => {
  const mode = req.headers["sec-fetch-mode"];
  if (typeof mode === "string") return mode === "navigate";
  return req.method === "GET" && /^text\/html\b/i.test(req.headers.accept ?? "");
};

/** What a page navigation refused as too often is shown instead of `{"error":"rate_limited"}`: one plain line, no script, nothing loaded. */
const TOO_OFTEN_PAGE =
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${PRODUCT_NAME}</title></head>` +
  '<body style="font-family:system-ui,sans-serif;margin:4em auto;max-width:28em;padding:0 1em;line-height:1.6"><p>访问太频繁了，请等一分钟再刷新。</p></body></html>';

export function redactQuery(url: string): string {
  const q = url.indexOf("?");
  return q < 0 ? url : `${url.slice(0, q)}?[redacted]`;
}

/**
 * A request's address for the log: without its query, and without a file name. `/api/attachments/:id/:name` carries the
 * attachment's name (user content) in its path, so it is logged as its pattern. (Every other route with a path parameter has an
 * id or a number there: tests/logging.test.ts.)
 */
/**
 * The routes whose path carries a pairing code (agents/external/pairing.ts: the owner's), and the code's segment in a path of theirs — or
 * of an old connector's, which asked with the code in its path (a 404 now). The connector's status question is a constant path with the
 * code in its body (EXT-3): logged as it is.
 */
const PAIRING_CODE_ROUTES = /^\/api\/(external\/pairings|connector\/pair)\/:code(\/|$)/;
const PAIRING_CODE_PATH = /^(\/api\/(?:external\/pairings|connector\/pair))\/(?!status(?:[/?]|$))[^/?]+/;

export function redactUrl(url: string, route?: string): string {
  const redacted = redactQuery(url);
  // The route is known: its last segment is the name (the attachments route) or the client's retry key (the sender's lookup,
  // multiattach step 0), however the rest of the path was written.
  const last = route === "/api/attachments/:id/:name" ? "[name]" : route === "/api/conversations/:id/sent/:clientTxn" ? "[key]" : null;
  // A pairing code (external Agents: the owner's and the connector's routes) is a secret for its ten minutes: never in the log.
  if (route !== undefined && PAIRING_CODE_ROUTES.test(route)) return redacted.replace(PAIRING_CODE_PATH, "$1/[code]");
  if (last !== null) {
    const q = redacted.indexOf("?");
    const path = q < 0 ? redacted : redacted.slice(0, q);
    const cut = path.lastIndexOf("/");
    return `${path.slice(0, cut)}/${last}${q < 0 ? "" : redacted.slice(q)}`;
  }
  // (Any other path under the attachments prefix, or under the lookup's — a 404 — by its pattern: never a name, never a retry key.)
  // A signed avatar link (push/avatar-link.ts), whatever follows its prefix, as its prefix alone: never a signature, nor whose picture.
  return redacted
    .replace(PAIRING_CODE_PATH, "$1/[code]")
    .replace(/^(\/api\/attachments\/[^/?]+)\/[^?]*/, "$1/[name]")
    .replace(/^(\/api\/conversations\/[^/?]+\/sent)\/[^?]*/, "$1/[key]")
    .replace(/^\/api\/push\/avatar\/[^?]*/i, "/api/push/avatar/[link]");
}

/**
 * Fastify's default request serializer, minus the query string and a file name; and THE `err` serializer (log-errors.ts): an error by its
 * type, message, stack and code — never a database error's row (`detail`) or anything else it carries.
 */
const logSerializers = {
  err: errSerializer,
  req: (req: FastifyRequest) => ({
    method: req.method,
    url: redactUrl(req.url, req.routeOptions?.url),
    host: req.host,
    remoteAddress: clientIp(req),
    remotePort: req.socket?.remotePort,
  }),
};

export async function buildApp(overrides: Partial<Deps> = {}, options: BuildOptions = {}): Promise<FastifyInstance> {
  applyConnectTuning(); // before any outbound call (net-tuning.ts)
  const loaded = overrides.config ?? loadConfig();
  holdTextKeys(loaded);
  const ownsDb = overrides.db === undefined;
  const db = overrides.db ?? createDb(loaded.databaseUrl, { statementTimeoutMs: loaded.dbStatementTimeoutMs, acquireTimeoutMs: loaded.dbAcquireTimeoutMs });
  // Before anything is read: a key that does not open what this database holds must not get as far as writing.
  await checkTextKeys(db, loaded.sealWords).catch(async (err: unknown) => {
    if (ownsDb) await db.close().catch(() => {});
    throw err;
  });
  // External Agents (agents/external/wire.ts): wanted while `EXTERNAL.enabled`, or while any external row exists (off then refuses only
  // new pairings, Agents and sockets). Wanted: the seam is on the configuration from here on (`config.external`), and the hub, the
  // connector's socket, the pairing routes and the run tools' endpoint are built below. Not wanted: none of it — one statement was read.
  const external = (await externalWanted(db, loaded).catch(async (err: unknown) => {
    if (ownsDb) await db.close().catch(() => {});
    throw err;
  }))
    ? buildExternal({ db })
    : null;
  // The site's keys for outside services (src/site-keys.ts): the table's rows are read once here — a schema without the table yet
  // reads as empty —, and the lookup is on the configuration from here on (`config.siteKeys`), where every reader of such a key finds
  // it. Always this app's own, built from ITS configuration and database: one a caller's configuration carries (a second app made
  // from the first's) is replaced.
  const judgeWatch = new JudgeWatch();
  const siteKeys = createSiteKeys({ db, config: loaded, log: { warn: (details, msg) => app.log.warn(details, msg) } });
  await siteKeys.reload().catch(async (err: unknown) => {
    if (ownsDb) await db.close().catch(() => {});
    throw err;
  });
  // Like the keys, the answer about open pictures belongs to this app. Read it at the point the pots are locked:
  // a copy made here would miss both startup recovery and the sweep that finally releases the last promise.
  const config: Config & WithExternal & WithSiteKeys & WithPictureLedger = {
    ...loaded,
    ...(external ? { external: external.seam } : {}),
    siteKeys,
    pictureLedger: () => agentPort.ledger,
  };
  // 模型与功能 and 供应商 (src/site-config.ts): what the back office says of the deployment's SITE_MODELS, the models it added and the
  // jobs it pinned, read once here — a schema without the tables yet reads as none —; from then on each committed change rebuilds this
  // list. What could not be read is said once the app's log is there (below); it never stops the start.
  const unreadModels: Array<[Record<string, unknown>, string]> = [];
  await publishSite(db, config, { warn: (details, msg) => void unreadModels.push([details, msg]) }).catch(async (err: unknown) => {
    if (ownsDb) await db.close().catch(() => {});
    throw err;
  });
  // 每日额度 (src/site-numbers.ts): the back office's numbers over the deployment's, read once here in the same way; from then on each
  // committed change publishes them again.
  await publishSiteNumbers(db, config, { warn: (details, msg) => void unreadModels.push([details, msg]) }).catch(async (err: unknown) => {
    if (ownsDb) await db.close().catch(() => {});
    throw err;
  });
  // The longest note a model may write is a number of the configuration that a pure function (`modelNote`) reads.
  setModelEntryMax(config.memory.modelEntryMax);
  const insecureLocal = options.allowInsecureLocal === true ? { allowInsecureLocal: true } : {};
  // One count of the calls to providers and site models in flight, for every guard the app builds.
  const providerCalls = createSlots(config.providerMaxConcurrentCalls);
  const providerProbe = overrides.providerProbe ?? createProviderProbe(guardedFetch({ ...PROBE_GUARD, ...insecureLocal, calls: providerCalls }));
  config.siteRest = new SiteRest(config);
  const deps: Deps = {
    config,
    db,
    blobs: overrides.blobs ?? createBlobStore(config),
    social: overrides.social ?? createSocialEvents(),
    conversations: overrides.conversations ?? createConversationEvents(),
    reads: overrides.reads ?? createReadEvents(),
    sessions: overrides.sessions ?? createSessionEvents(),
    uploads: overrides.uploads ?? createUploadSlots(),
    searches: overrides.searches ?? createSearches(),
    providerProbe,
    models: config.siteRest.watch(overrides.models ?? createModelGateway({
      ...insecureLocal,
      calls: providerCalls,
      ceilingMs: gatewayCeilingMs(config),
    })),
    siteKeys,
    testSiteKey:
      overrides.testSiteKey ??
      createSiteKeyTester({
        config,
        keys: siteKeys,
        probe: providerProbe,
        ...insecureLocal,
        mail: { sendUrl: options.mail?.apiUrl ?? RESEND_API_URL },
        ...(config.apple.app ? { push: { teamId: config.apple.app.teamId, topic: config.apple.app.bundleId, ...(options.apnsOrigins ? { origins: options.apnsOrigins } : {}) } } : {}),
      }),
    judge: overrides.judge !== undefined ? overrides.judge : config.judge
      ? createJudge(config.judge, {
          ...insecureLocal,
          keys: siteKeys,
          watch: judgeWatch,
          onOtherModel: (channel, model) =>
            app.log.warn({ metric: "judge_other_model", channel, model }, "the judgement model's answers come from another version than JUDGE.model names; the thresholds were measured with one version"),
        })
      : null,
    // Built with the reply worker's port, below.
    proactive: null,
    memory: null,
    // Built once the app's log is there, below (its log line, and the line saying why there is none).
    webEngine: overrides.webEngine ?? null,
    // Built once the app's log is there, below.
    imageEngine: overrides.imageEngine ?? null,
    imageEditEngine: overrides.imageEditEngine ?? null,
    pictures: null,
    // Built on the Team ID and the bundle id alone (revision 5 §1): the pair it signs with is read at each send — slot `push`, the
    // back office's, else the deployment's — so a first pair entered on the page is used with no restart.
    apns:
      overrides.apns !== undefined
        ? overrides.apns
        : config.apple.app
          ? createApnsClient({
              teamId: config.apple.app.teamId,
              topic: config.apple.app.bundleId,
              credential: () => pushPairOf(siteKeys.siteKey(PUSH_SLOT)),
              ...(options.apnsOrigins ? { origins: options.apnsOrigins } : {}),
            })
          : null,
    webPush: overrides.webPush !== undefined ? overrides.webPush : createWebPush({ secret: config.authSecret, origin: config.appOrigin }),
    errands: overrides.errands ?? errandsNotBuilt,
  };

  const underTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const app = Fastify({
    logger: options.logStream
      ? { level: "info", stream: options.logStream, serializers: logSerializers }
      : underTest
        ? false
        : { level: "info", serializers: logSerializers },
    trustProxy: config.trustProxy,
    // Server-wide limits (WebSockets are exempt: `ws` clears the socket timeout on upgrade, and an upgraded
    // connection is no longer a request). Uploads run under their own, tighter deadlines (attachments/routes.ts);
    // everything else under the much shorter body deadline (body-deadline.ts), so `requestTimeout` is only the
    // uploads' backstop.
    connectionTimeout: config.httpConnectionTimeoutMs,
    requestTimeout: config.httpRequestTimeoutMs,
    keepAliveTimeout: config.httpKeepAliveTimeoutMs,
    frameworkErrors,
  });
  // Fastify refuses `content-type: application/json` with an empty body (400) before any route runs, but a
  // client that has no fields to send may well say "JSON" and send nothing. An empty body is "no body" (what a
  // request without a content type already is); anything else parses exactly as before, and a route that needs
  // fields still fails its own schema. Routes that declare their own parsers (avatar upload) are unaffected.
  // JSON is UTF-8 (RFC 8259): a body that says it is in another charset is refused (415) rather than read as UTF-8.
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const charset = /;\s*charset\s*=\s*"?([^";\s]*)"?/i.exec(req.headers["content-type"] ?? "")?.[1]?.toLowerCase();
    if (charset !== undefined && charset !== "utf-8" && charset !== "utf8") return done(new AppError(415, "invalid_request"), undefined);
    if (body === "") return done(null, undefined);
    parseJson(req, body as string, done);
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  // The erasure list's copy outside the database (accounts/erase.ts), put back FIRST — the first onReady hook, so before any worker, mail
  // or connection starts and before the server listens: a restored backup cannot let an erased account sign in, be found or be served
  // for a moment. When the file store cannot be read the server does not start; it asks again, waiting longer each time (at most 30 s),
  // and logs each try — during a deploy the instance before stays up meanwhile.
  app.addHook("onReady", async () => {
    for (let wait = options.erasureListRetryMs ?? 1000; ; wait = Math.min(wait * 2, 30_000)) {
      try {
        const back = await reapplyErasureList(deps);
        if (back > 0) app.log.warn({ metric: "erasures_reapplied", count: back }, "accounts on the erasure list were back in the database; they are erased again");
        return;
      } catch (err) {
        app.log.error({ code: (err as { code?: string }).code ?? "erasure_list_unread" }, "the erasure list outside the database could not be read; not serving until it can");
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  });
  registerErrorHandling(app);
  for (const [details, msg] of unreadModels) app.log.warn(details, msg);
  // A look writer the deployment names that is no site model with vision (docs/design/2026-12-16-admin-models-and-services.md, After
  // review 6): only its starting value — said once, and no description is written until 模型与功能 names one. It no longer stops the start.
  if (config.siteJobs?.look === undefined && config.look.model !== null && lookWriterModel(config) === null) {
    app.log.warn({ metric: "look_model_missing" }, "LOOK.model names no site model with vision; no description is written until the back office names one");
  }
  // A site model's, the judgement model's, the mail's or push's key that is nowhere — not in the back office, not in its variable — no
  // longer stops the start (config.ts `checkKeyVariable`, `mailSettings`): said once here, by its name; such a model is not there to
  // call, mail waits in the outbox, and nothing is pushed, until a key is set.
  for (const use of siteKeys.uses()) {
    if ((use.purpose === "chat_models" || use.purpose === "judge" || use.purpose === "mail" || use.purpose === "push") && siteKeys.siteKey(use.slot) === null) {
      app.log.warn({ metric: "site_key_missing", purpose: use.purpose, slot: use.slot, apiKeyEnv: use.variable }, "an outside service's key is not set (neither in the back office nor in its variable); what needs it is unavailable until it is");
    }
  }
  // The web search's engine, unless a test gave one: only with the site switch on and its key there (else one line says so). The
  // app's own is built whatever its key (`keyless`) and is THERE only while it has one, asked at each reading of `deps.webEngine`
  // (`liveDep`): a key set in the back office offers the search from the next reply on, one cleared takes it away, with no restart.
  if (overrides.webEngine === undefined) {
    const engine = webEngineOf(config, app.log, { keyless: true });
    liveDep(deps, "webEngine", () => (engine !== null && siteKeys.siteKey("web_search") !== null ? engine : null));
  }
  // Pictures in chat: the image engine, unless a test gave one, and the pipeline — only with the site switch on, one picture priced
  // and its key there (else one line says what is missing). Live in the same way: the pipeline is there while the engine has a key,
  // and it has its engine that takes pictures while that one has a key (two pipelines over one breaker, one of them without it).
  const hasKey = (slot: "image" | "image_edit"): boolean => siteKeys.siteKey(slot) !== null;
  const imageBuilt = overrides.imageEngine !== undefined ? overrides.imageEngine : imageEngineOf(config, app.log, { keyless: true });
  const editBuilt = overrides.imageEditEngine !== undefined ? overrides.imageEditEngine : imageEditEngineOf(config, app.log, { keyless: true });
  if (overrides.imageEngine === undefined) liveDep(deps, "imageEngine", () => (imageBuilt !== null && hasKey("image") ? imageBuilt : null));
  if (overrides.imageEditEngine === undefined) liveDep(deps, "imageEditEngine", () => (editBuilt !== null && hasKey("image_edit") ? editBuilt : null));
  const plain = imageBuilt === null ? null : picturesOf(config, { db: deps.db, blobs: deps.blobs, engine: imageBuilt, edit: null, log: app.log });
  const withEdit = plain === null || imageBuilt === null || editBuilt === null ? plain : picturesOf(config, { db: deps.db, blobs: deps.blobs, engine: imageBuilt, edit: editBuilt, log: app.log, breaker: plain.breaker });
  liveDep(deps, "pictures", () => (deps.imageEngine === null ? null : deps.imageEditEngine === null ? plain : withEdit));

  // Before any route: an onRoute hook only sees routes registered after it.
  const routeList: RouteEntry[] = [];
  const getHandlers = new Map<string, unknown>();
  app.addHook("onRoute", (r) => {
    // The web client's wildcard (src/web.ts) is not an API route: the README and the fuzz suite walk this list.
    if (r.config?.webClient) return;
    for (const method of [r.method].flat()) {
      if (method === "GET") getHandlers.set(r.url, r.handler);
      const derived = method === "HEAD" && getHandlers.get(r.url) === r.handler;
      routeList.push({ method, url: r.url, schema: r.schema, websocket: Boolean((r as { websocket?: boolean }).websocket), derived });
    }
  });
  app.decorate("routeList", routeList);

  // The host split (src/admin/host.ts), only with `ADMIN_ORIGIN`: the first onRequest hook, so the Host decides before anything else.
  registerHostSplit(app, config);

  // Every response: no content sniffing. API JSON is also never cached (a route that sets its own
  // Cache-Control, like attachments and avatars, keeps it). The web client's files set theirs in src/web.ts.
  app.addHook("onSend", async (req, reply, payload) => {
    void reply.header("x-content-type-options", "nosniff");
    const isApi = req.routeOptions.url?.startsWith("/api/") === true;
    const isJson = String(reply.getHeader("content-type") ?? "").startsWith("application/json");
    if ((isApi || isJson) && reply.getHeader("cache-control") === undefined) void reply.header("cache-control", "no-store");
    return payload;
  });
  // A page navigation refused as too often (the ceiling, or a route's own limit: a mail's link, a download opened in a tab) is shown a
  // plain line in a page, never the raw `{"error":"rate_limited"}` a script gets (review H2).
  app.addHook("onSend", async (req, reply, payload) => {
    if (reply.statusCode !== 429 || typeof payload !== "string" || !isNavigation(req)) return payload;
    try {
      if ((JSON.parse(payload) as { error?: unknown }).error !== "rate_limited") return payload;
    } catch {
      return payload;
    }
    void reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store");
    return TOO_OFTEN_PAGE;
  });
  // A session extended by a request (requirePrincipal) re-sets its cookie on that request's reply.
  relaySessionCookies(app);

  // Cross-site request forgery: a browser names the page that sent a request in `Origin`. Every
  // state-changing request from any other origin is refused before body parsing or any handler. It
  // deliberately looks at the method only, never at the path: the router decodes the path (`/%61pi/…`
  // reaches `/api/…`), so any decision by the raw URL could be sidestepped. Requests without `Origin`
  // (non-browser clients, same-origin GETs) pass.
  // On the admin host (only with `ADMIN_ORIGIN`) a write needs `Origin` to be exactly `ADMIN_ORIGIN`: a missing one is refused there too
  // (docs/design/2026-12-07-admin-foundation.md §2a; the CLI sends it explicitly). The user host keeps the rule above.
  const fromApp = appOriginCheck(config.appOrigin);
  const fromAdmin = config.admin ? appOriginCheck(config.admin.origin) : null;
  const adminHost = config.admin ? new URL(config.admin.origin).host : null;
  app.addHook("onRequest", async (req) => {
    if (!STATE_CHANGING.has(req.method)) return;
    const origin = req.headers.origin;
    if (fromAdmin !== null && req.headers.host?.toLowerCase() === adminHost) {
      if (!fromAdmin(origin)) throw new AppError(403, "forbidden");
      return;
    }
    if (origin !== undefined && !fromApp(origin)) throw new AppError(403, "forbidden");
  });

  // Slow bodies: a request must have arrived whole within HTTP_BODY_TIMEOUT_MS, unless it is an upload let in.
  // Armed on the server's `request` event, so it also covers requests refused above or by the router.
  registerBodyDeadline(app, config.httpBodyTimeoutMs);

  // (A number of a key and a count: never what did not open, nor where.)
  onUnopened((key, tokens) => app.log.error({ metric: "words_unopened", key, tokens }, "locked words in the database did not open; they are shown as unreadable and are never written over"));
  app.decorate("deps", deps);
  app.decorate("auth", createAuth(config, deps.db, deps.sessions, app.log));
  if (ownsDb) app.addHook("onClose", async () => deps.db.close());
  // The operators' login (docs/design/2026-12-07-admin-foundation.md §2d): only with `ADMIN_ORIGIN`; its own pool, closed with the app.
  const operatorAuth = config.admin
    ? createOperatorAuth({
        adminOrigin: config.admin.origin,
        secret: config.admin.authSecret,
        databaseUrl: config.databaseUrl,
        statementTimeoutMs: config.dbStatementTimeoutMs,
        acquireTimeoutMs: config.dbAcquireTimeoutMs,
        mailDb: deps.db,
        mailPolicy: mailPolicy(config),
        log: app.log,
      })
    : null;
  app.decorate("operatorAuth", operatorAuth);
  if (operatorAuth) app.addHook("onClose", async () => operatorAuth.close());

  // The service is one process by design, so it sweeps unsent uploads and abandoned blobs itself.
  // Registered after the db's close hook: hooks run last-in first-out, so the timer stops (and a run in
  // flight finishes) before the pool closes.
  const sweeper = startSweeper({
    // (Pictures in chat: while the ledger is read, a picture a `stored` record still holds is not swept.)
    run: () => runSweep(deps, config, app.log, undefined, { keepStoredPictures: agentPort.ledger }),
    intervalMinutes: config.sweepIntervalMinutes,
    ...(options.sweepInitialDelayMs === undefined ? {} : { initialDelayMs: options.sweepInitialDelayMs }),
    log: app.log,
  });
  if (sweeper) app.addHook("onClose", async () => sweeper.stop());
  // The record of what memory changed is kept 30 days (memory/sweep.ts): its own timer, every `MEMORY.changesSweepMs` (0: none), so that it
  // runs whether or not the attachment sweep is switched off and whatever that sweep does (`changeSweep`).
  const changeSweeper = startSweeper({
    // (The hub is decorated once the app is built; a run before that has nobody to tell.)
    run: () => changeSweep(deps, config, app.log, app.hasDecorator("realtime") ? app.realtime : null),
    intervalMinutes: config.memory.changesSweepMs / 60_000,
    ...(options.sweepInitialDelayMs === undefined ? {} : { initialDelayMs: options.sweepInitialDelayMs }),
    log: app.log,
  });
  if (changeSweeper) app.addHook("onClose", async () => changeSweeper.stop());

  // The single source of throttling (Better Auth's own limiter is off). Every route counts toward one ceiling per client address
  // (`addressKey`: an IPv6 client's /64), `GLOBAL_PER_ADDRESS_PER_MINUTE` times `RATE_LIMIT_SCALE`, but the sockets and the uploads
  // (`UNCOUNTED_ROUTES`); a route that declares `config.rateLimit` is counted by that instead, per client address too; the routes'
  // own budgets per principal and per account (limits.ts / createRateLimit) come on top. It runs as the route's first onRequest hook,
  // after the host split and the Origin check, before any body is read or any statement runs. No x-ratelimit headers but the
  // registration's (README, Rate limits).
  const noHeaders = { "x-ratelimit-limit": false, "x-ratelimit-remaining": false, "x-ratelimit-reset": false, "retry-after": false };
  // The routes left out say so in their own config, set here before the plugin's onRoute hook reads it. (Not the plugin's `allowList`:
  // its global options are merged into every `createRateLimit` limiter too, so it would also switch off the uploads' own budget.)
  app.addHook("onRoute", (r) => {
    if (UNCOUNTED_ROUTES.has(r.url) || r.config?.webClient === true) r.config = { ...r.config, rateLimit: false };
  });
  await app.register(rateLimit, {
    global: true,
    max: Math.max(1, Math.round(GLOBAL_PER_ADDRESS_PER_MINUTE * config.rateLimitScale)),
    timeWindow: "1 minute",
    keyGenerator: addressKey,
    addHeaders: noHeaders,
    addHeadersOnExceeding: noHeaders,
    errorResponseBuilder: () => new AppError(429, "rate_limited"),
  });
  const withHeaders = { "x-ratelimit-limit": true, "x-ratelimit-remaining": true, "x-ratelimit-reset": true, "retry-after": true };
  const perMinute = { max: Math.max(1, Math.round(10 * config.rateLimitScale)), timeWindow: "1 minute", addHeaders: withHeaders, addHeadersOnExceeding: withHeaders };

  // First among the routes: it registers the WebSocket plugin, whose route wrapper must see every route
  // (an upgrade request to any other route is then refused instead of answered over the raw socket).
  await registerSync(app, { heartbeat: options.heartbeat !== false, ...(external ? { otherSocket: { path: CONNECTOR_WS_PATH, maxPayload: MAX_CONNECTOR_FRAME } } : {}) });

  // Pushes to phones and browsers (src/push/): every stored message, after commit, as the hub hears of it, and a request newly waiting for
  // someone's answer (the friend-request and Agent-add routes call `app.push.requestWaiting` after their commit); the hub says
  // whose session has a socket, whether it answers and whether its page is in front. Closed before the hub and the database (hooks run last-in first-out):
  // the stop closes the senders first (their retry waits end at once), then waits a bounded time for what is under way.
  // A named push's avatars are signed links on the site's own origin (push/avatar-link.ts) — only an https one: the app's extension
  // fetches nothing else.
  const avatars = config.appOrigin.startsWith("https://") ? createPushAvatars({ blobs: deps.blobs, origin: config.appOrigin, secret: config.authSecret }) : undefined;
  const push = createNotifier({ db: deps.db, apns: deps.apns, web: deps.webPush, presence: app.realtime, conversations: deps.conversations, log: app.log, missing: config.apple.missing, malformed: config.apple.malformed, links: config.apple.app !== null, errandQuietMs: config.errands.pushQuietMinutes * 60_000, errandsEnabled: config.errands.enabled, read: config, ...(avatars ? { avatars } : {}), ...(options.pushTimer === false ? { everyMs: 0 } : {}), ...(options.pushNow ? { now: options.pushNow } : {}), ...(options.pushSetTimer ? { setTimer: options.pushSetTimer } : {}) });
  app.decorate("push", push);
  app.addHook("onClose", () => push.close());

  // Errands (托办, lane A; src/errands/service.ts): built here, once the hub and the pushes exist, unless a test gave its own. What its
  // `AfterCommit` hands on goes to the reply worker below (bound when called: both exist before any errand can queue a run): a queued run
  // wakes whoever makes it (`wakeQueued`: the worker, the external Agents' hub), and is pushed to its owner only when it is not in an own
  // conversation; an ending's runs as `endGrants`' callers announce them. With `ERRANDS.enabled` false nothing of it is reachable but the sweep's switch condition.
  if (overrides.errands === undefined) {
    deps.errands = createErrands({
      db: deps.db,
      config,
      log: app.log,
      judge: deps.judge,
      conversations: deps.conversations,
      realtime: app.realtime,
      push,
      social: deps.social,
      announce: (queued) => (queued.errand.own ? wakeQueued() : agentPort.announce(queued)),
      ended: (ended) => {
        announceEnded(agentPort, ended).catch((err: unknown) => app.log.error({ metric: "errand_ended_announce_failed", code: (err as { code?: string }).code }, "an errand's ended runs could not be announced"));
      },
    });
  }

  // The reply worker runs in this process (one instance, like the hub). Once the app is ready, the runs the previous
  // process left running are recovered and then the worker starts. It stops when the app starts closing, before the hub
  // and the database: calls in flight are abandoned and their runs ended here as recovery would end them, within
  // SHUTDOWN_GRACE_MS (what could not be written by then is left running, for the stale-run sweep or the next start).
  //
  // Proactive replies (batch 2D): once people in a group stop writing, the scheduler has the group's latest message
  // judged (`decideProactive`) and acts on the outcome as the send route does on a mention's — notices published, runs
  // announced (a queued one wakes the worker). It is closed as the stop begins, with the
  // worker (below): nothing more is judged, and what a decision in flight then decides is dropped.
  const proactiveAsked = options.proactive === false ? null : (options.proactive ?? {});
  const proactive =
    overrides.proactive !== undefined
      ? overrides.proactive
      : proactiveAsked === null
        ? null
        : createProactiveScheduler({
            mayFollow: config.proactive.followAt === null || !deps.judge || !config.judge ? undefined
              : async (id, seq) => (await followCandidate(deps.db, id, seq, config)) !== null,
            decide: async (conversationId, seq, asked, mayAsk, notice) => {
              const decided = await decideProactive({ db: deps.db, judge: deps.judge, config, log: app.log, onAsk: asked, mayAsk, notice }, conversationId, seq);
              // The flags the judgement wrote are in the database: the reviewer acts on them once the group has been quiet.
              for (const f of decided.flags ?? []) deps.memory?.flagged(f.agentId, f.conversationId, f.kind);
              return decided;
            },
            // `agentPort` is declared below: the port takes the scheduler (an Agent's post cancels a wait) and this takes
            // the port. Both exist before any message is noted, so before any debounce can end and call this.
            act: (_conversationId, triggered) => {
              if (triggered.notices.length > 0) deps.conversations.publish({ messages: triggered.notices, conversations: [] }, app.log);
              actOnTriggered(triggered, { announce: (run) => agentPort.announce(run), log: app.log, interrupt: (ids) => agentPort.interruptRuns(ids), tell: (told) => agentPort.actOnTold(told), ...afterWaiting(config) });
            },
            delayMs: proactiveAsked.delayMs ?? config.proactive.debounceMs,
            perGroupHour: config.proactive.perGroupHour,
            perSenderHour: config.proactive.perSenderHour,
            log: app.log,
          });
  // The ordinary send route has no work to schedule without a judge. The notice listener
  // still has the same scheduler: even with Agent friendships off, a person can make a
  // group with their own Agents. The scheduler is closed and drained in either case.
  deps.proactive = overrides.proactive === undefined && !groupsOn(config) && (!deps.judge || !config.judge) ? null : proactive;
  // All three entrances publish the committed notices. One judgement per invitation, even if
  // another follows at once. Announce a waiting opening's end separately: counting it among
  // the runs a message called for would keep an unaddressed question out of the scheduler.
  deps.conversations.onMessages((messages) => {
    for (const m of messages) {
      if (m.kind === "system" && typeof m.body.agentsFrom === "number") proactive?.noted(m.conversationId, m.seq, m.senderId, false, true);
      if (m.cancelledOpening) {
        const { id, ownerId } = m.cancelledOpening;
        agentPort.announce({ ownerId, conversationId: m.conversationId, run: { id, status: "cancelled", retryable: false } });
      }
    }
  });
  // The memory counters (memory/stats.ts) count on the site's day and log through the app's logger.
  configureStats({ siteTimezone: config.siteTimezone, log: app.log });
  // The run ids of the memory calls this process is working on (memory/call.ts `memoryCall`'s `inFlight`): the stale-run sweep leaves them alone too.
  const memoryRuns = new Set<string>();
  // Aborted as the stop begins, before the calls are waited for: a call under way is abandoned, not finished.
  const memoryClosing = new AbortController();
  const memoryAsked = options.memory === false ? null : (options.memory ?? {});
  deps.memory =
    overrides.memory !== undefined
      ? overrides.memory
      : memoryAsked === null
        ? null
        : createReviewer({
            db: deps.db,
            config,
            log: app.log,
            closing: memoryClosing.signal,
            setTimer: memoryAsked.setTimer ?? realTimer,
            run: (job, ctx) => {
              const pipeline = { db: deps.db, config, models: deps.models, judge: deps.judge, log: app.log, inFlight: memoryRuns, conversations: deps.conversations, pages: app.realtime, now: memoryAsked.now ?? Date.now };
              switch (job.kind) {
                case "review":
                  return reviewOrAgain(pipeline, job, ctx);
                case "flags":
                  return runFlags(pipeline, job, ctx);
                case "catchup":
                  return runCatchUp(pipeline, job, ctx);
                case "summary":
                  return runSummary(pipeline, job, ctx);
                case "digest":
                  return runDigestJob(pipeline, job, ctx);
                case "cover":
                  return runCover(pipeline, job, ctx);
                case "untell":
                  return runUntell(pipeline, job, ctx);
                case "self":
                  return runSelfJob(pipeline, job, ctx);
                default:
                  return runDreamJob(pipeline, job, ctx);
              }
            },
          });
  const memory = deps.memory;
  // Agent friends' worker (src/agents/friends/worker.ts) is built right after the port it announces through; the port wakes it by name.
  let friendsWorker: FriendsWorker | null = null;
  // (Timers' worker too: it is woken once a timer's reply has ended.)
  let timersWorker: TimersWorker | null = null;
  // Who sees a conversation's timers is told when they change (src/agents/timers/announce.ts): by the tool, the routes and the worker.
  const timersChanged = (conversationId: string): void => announceTimers(deps.db, app.realtime, app.log, conversationId);
  const agentPort = createAgentPort({
    db: deps.db,
    config,
    friends: { wake: () => friendsWorker?.wake(), posted: (at) => friendsWorker?.posted(at), checking: (work) => friendsWorker?.checking?.(work) },
    blobs: deps.blobs,
    realtime: app.realtime,
    conversations: deps.conversations,
    reads: deps.reads,
    log: app.log,
    proactive,
    memory,
    errands: deps.errands,
    // (R2 fix round 2, F3: a lifted step's privacy judgement, guard.ts `reveals` — without it every eligible note reads as a hit.)
    judge: deps.judge,
    toolbox:
      options.tools === false
        ? null
        : createToolbox({
            db: deps.db,
            blobs: deps.blobs,
            searches: deps.searches,
            config,
            log: app.log,
            // In a group, a search that found nothing there: not here, but elsewhere (Task 8).
            elsewhere: createElsewhere({ db: deps.db, searches: deps.searches, config, realtime: app.realtime, log: app.log }),
            // (Read at each use, never kept: there only while their key is — `liveDep`.)
            get webEngine() {
              return deps.webEngine;
            },
            judge: deps.judge,
            errands: deps.errands,
            get pictures() {
              return deps.pictures;
            },
          }),
    // (Pictures in chat: only with a toolbox to offer the tool. Read at each use, as the toolbox's.)
    get pictures() {
      return options.tools === false ? null : deps.pictures;
    },
    firstPicture: (runId) => finishFirstLooks(app, runId),
    timers: { changed: timersChanged, ended: () => timersWorker?.wake(), ...(options.timersNow ? { now: options.timersNow } : {}) },
  });
  const agentWorker = createAgentWorker({
    port: agentPort,
    models: deps.models,
    runTimeoutMs: config.agentRunTimeoutMs,
    callCeilingMs: config.modelCallCeilingMs,
    maxRunsInFlight: config.agentMaxRunsInFlight,
    background: options.agentWorker !== false,
    log: app.log,
    tools: config.tools,
  });
  // External Agents, step two (wire.ts): the hub around this port, the seam's pushes (the owner's notice of a 留言; a receipt that
  // changed, to its reader alone), the wire. A queued run wakes the hub as it wakes the worker: offered now, not at the next sweep.
  const externalHub =
    external?.bind({
      config,
      port: agentPort,
      log: app.log,
      push: { waitingLeft: (notice) => push.waitingLeft(notice), receipt: (r) => app.realtime.pushRefused(r.conversationId, r.readerId, r.seq) },
      changed: (ownerId, agentId) => app.realtime.pushAgentChanged(ownerId, agentId),
    }) ?? null;
  // One way for every queued run: the port's own, and an opening the errands queue in an owner's conversation (`announce`, above) — an
  // external Agent's opening is written on its owner's computer, and waited there for the sweep while only the worker was woken.
  const wakeQueued = (): void => {
    agentWorker.wake();
    externalHub?.wake();
  };
  agentPort.onQueued(wakeQueued);
  if (external) app.addHook("onClose", async () => external.stop());
  app.decorate("agentPort", agentPort);
  app.decorate("agentWorker", agentWorker);
  // Agent social's background worker: a handle that does nothing in Step 0 (lane A fills it in, A8b in ring 1a).
  const noteJudge = startNoteJudge(
    { db: deps.db, config, judge: deps.judge, log: app.log, conversations: deps.conversations, realtime: app.realtime, closing: memoryClosing.signal },
    options.noteJudgeTimer === false ? { timer: false } : {},
  );
  app.decorate("noteJudge", noteJudge);
  // Agent friends' worker (src/agents/friends/worker.ts): the turns that wait in friend chats. Its timer starts once the app is ready;
  // closing the app stops it and waits for the pass under way, before the database closes.
  friendsWorker = createFriendsWorker({ db: deps.db, config, judge: deps.judge, log: app.log, conversations: deps.conversations, announce: (run) => agentPort.announce(run), background: options.friendsTimer !== false });
  const friends = friendsWorker;
  app.decorate("friends", friends);
  app.addHook("onReady", async () => friends.start());
  app.addHook("onClose", async () => friends.stop());
  // Timers' worker (src/agents/timers/worker.ts): at a timer's moment, its reply, announced through the port. Its timer starts once the
  // app is ready (what a restart left due fires then, once, late); closing the app stops it and waits for the pass under way.
  timersWorker = createTimersWorker({
    db: deps.db,
    config,
    log: app.log,
    announce: (run) => agentPort.announce(run),
    changed: timersChanged,
    placed: () => friends.wake(),
    pollMs: config.agentTimersPollMs,
    background: options.timersTimer !== false,
  });
  const timers = timersWorker;
  app.decorate("timers", timers);
  app.addHook("onReady", async () => timers.start());
  app.addHook("onClose", async () => timers.stop());
  // The look's description writer: the site's vision model, woken by an upload; its outcome goes to the owner's tabs.
  const lookWriter = createLookWriter({
    db: deps.db,
    config,
    models: deps.models,
    blobs: deps.blobs,
    log: app.log,
    changed: (ownerId, agentId) => app.realtime.pushAgentChanged(ownerId, agentId),
    background: options.lookWriter !== false,
  });
  app.decorate("lookWriter", lookWriter);
  // An operator's takedown or release of a look (cli.ts `look:hide`, `look:release`) is made by another process: it says so on a
  // Postgres channel, heard here on a connection of its own, and pushed as the owner's own changes are — `agent` to the owner's tabs,
  // and to whoever knows the Agent the revision they may see now (0: an open viewer closes). Ids only in its logs.
  const lookChanges = listenLookChanges({
    connect: () => new WordsClient(deps.db.pool.options as pg.ClientConfig),
    onChange: async (agentId, before) => {
      const { rows } = await deps.db.query<{ owner_id: string }>("select owner_id from principals where id = $1 and kind = 'agent'", [agentId]);
      if (rows[0]) app.realtime.pushAgentChanged(rows[0].owner_id, agentId);
      // What each one could see before: the look as it stood (`before`), everything else as it is now (a takedown and a release change
      // nothing but the look).
      await app.realtime.pushLookChanged(agentId, await app.realtime.lookAudience(deps.db, agentId, before));
    },
    // Who may see it changed with the look as it was (the operator disabled or enabled the Agent: review LOOK-9): whoever was served it.
    onAccess: (agentId) => app.realtime.pushLookToOpeners([agentId]),
    // Listening again after any time it was not: what was signalled meanwhile is lost; whoever was served a look is told what they may
    // see now (review LOOK-10).
    onRelisten: () => app.realtime.pushLookToOpeners(),
    log: app.log,
    // Each wait on the database lasts no longer than any connection to it is given (review LOOK-15).
    deadlineMs: (deps.db.pool.options as pg.PoolConfig).connectionTimeoutMillis ?? DEFAULT_ACQUIRE_TIMEOUT_MS,
  });
  await lookChanges.ready;
  app.addHook("onClose", () => lookChanges.close());
  // The persona drafts this process is working on, by run id: the stale-run sweep leaves them alone, as it does the
  // worker's runs.
  const draftRuns = new Set<string>();
  /**
   * Pictures in chat: a reconciliation (images/records.ts `reconcile`), then the ledger read again (`ledgerRead`): the switch, or a record
   * still open — so a start that found records left open lets the ledger go once they are all closed (IMG-16). A failure of either is
   * logged; the ledger then stays as it was, and the next sweep tries again.
   */
  const reconciled = async (): Promise<void> => {
    try {
      await reconcilePictures(deps, app.log);
      agentPort.ledger = await ledgerRead(deps.db, config);
    } catch (err) {
      app.log.warn({ code: (err as { code?: string }).code }, "pictures: reconciliation failed; the next sweep runs it again");
    }
  };
  // The post already paid for the picture. An unavailable file store or a lost read here may delay a copy but must
  // never keep the rest of the site from starting, or make the owner pay to draw the picture a second time.
  const copyFirstLooks = () => finishFirstLooks(app).catch(() => app.log.warn({ metric: "first_look_pending" }, "the next sweep will check for first pictures"));
  const watchSiteSpend = siteSpendWatch({ db: deps.db, config, log: app.log });
  const staleRunSweep = {
    run: async (): Promise<number> => {
      const released = await sweepStaleRuns(agentPort, deps.db, config, app.log, (id) => agentWorker.isWorking(id) || draftRuns.has(id) || memoryRuns.has(id));
      // Pictures in chat: with the ledger read, whatever is open of runs that are gone is closed and released (images/records.ts `reconcile`),
      // and the ledger is read again — let go once nothing is open and the switch is off (`ledgerRead`, IMG-16).
      if (agentPort.ledger) await reconciled();
      await copyFirstLooks();
      await watchSiteSpend().catch((err: unknown) => app.log.warn({ metric: "site_spend_unread", code: (err as { code?: string }).code }, "site models: today's spending could not be read; the next sweep reads it again"));
      if (config.admin) {
        const policy = mailPolicy(config, app.log);
        await mailModelAlerts(deps.db, config, policy).catch(() => app.log.warn({ metric: "model_alert_failed" }, "the next sweep will retry model alerts"));
        await mailJudgeAlert(deps.db, config, judgeWatch, policy).catch(() => app.log.warn({ metric: "judge_alert_failed" }, "the next sweep will retry the judgement model's alert"));
        await mailSpendAlert(deps.db, config, policy).catch(() => app.log.warn({ metric: "spend_alert_failed" }, "the next sweep will retry the spending alert"));
      }
      return released;
    },
  };
  app.decorate("staleRunSweep", staleRunSweep);
  // The errands' sweep (lane A builds `deps.errands.sweep`, src/errands/sweep.ts): one at a time — a run while one is under way joins it —
  // and closing the app waits for the one under way. Its timer and its first run after start whatever the switches say (not with
  // `errandsSweepTimer: false`): with either switch off it does only the switch condition, so that what is still live, or owed with no run
  // left, gets its outcome (A12; with no errand live that is one indexed statement). A failure is logged once, here where the shared
  // promise is made — its code, never the error — and the next sweep tries again.
  const errandsSweepsItself = options.errandsSweepTimer !== false;
  let errandsSweeping: Promise<void> | null = null;
  const errandsSweep = {
    run: (): Promise<void> => {
      errandsSweeping ??= deps.errands
        .sweep()
        .catch((err: unknown) => {
          app.log.error({ metric: "errands_sweep_failed", code: (err as { code?: string } | null)?.code ?? null }, "the errands' sweep failed; the next one tries again");
        })
        .finally(() => {
          errandsSweeping = null;
        });
      return errandsSweeping;
    },
  };
  app.decorate("errandsSweep", errandsSweep);
  const sweepErrands = () => void errandsSweep.run();
  let errandsTimer: ReturnType<typeof setInterval> | undefined;
  app.addHook("onClose", async () => {
    if (errandsTimer !== undefined) clearInterval(errandsTimer);
    errandsTimer = undefined;
    await errandsSweeping?.catch(() => {});
    // And the errands' work under way (notes passes, posts, deliveries), before the database closes.
    await deps.errands.idle();
  });
  let staleTimer: { stop(): Promise<void> } | undefined;
  // 备注名, slice 2: whether the table is there, asked once (agents/port-impl.ts `remarksOn`).
  app.addHook("onReady", async () => void (agentPort.remarksOn = await remarksThere(db)));
  app.addHook("onReady", async () => {
    // Pictures in chat (design 2026-12-07 §5, §10): the picture ledger is read while `IMAGES.enabled` — and by a start that finds
    // records an earlier run with the switch on left open (a rollback of the switch keeps capture, recovery and reconciliation): one
    // count, which is 0 on a schema without the table (`ledgerRead`). Then recovery posts a stored picture where it still may (and
    // publishes it: the phones' push hears of it, IMG-15), and reconciliation closes and releases whatever is left open of runs that are
    // gone — after which the ledger is read again, and let go when nothing is open and the switch is off.
    const pictures = await ledgerRead(deps.db, config);
    agentPort.ledger = pictures;
    const recovered = await recoverRuns(deps.db, config, app.log, undefined, pictures, deps.blobs, deps.conversations);
    if (recovered > 0) app.log.info({ recovered }, "agent runs left running by the previous start were recovered");
    // External Agents: the sweep first (stored outcomes before any offer: a restart changes none), then every 30 s (hub.ts `start`).
    await externalHub?.start();
    if (pictures) await reconciled();
    await copyFirstLooks();
    if (errandsSweepsItself) sweepErrands();
    // Conversations with replies nobody has reviewed yet, and groups with flags nobody has acted on (a restart delays a review, never loses it), wait for their quiet again.
    const armed = (await memory?.resume()) ?? 0;
    if (armed > 0) app.log.info({ armed }, "conversations with replies or flags still to act on were armed");
    // A deleted Agent still in a group (its delete committed, its leaving did not happen) leaves it now.
    const left = await leaveGroupsOfDeleted({ db: deps.db, conversations: deps.conversations, log: app.log, realtime: app.realtime });
    if (left > 0) app.log.info({ left }, "deleted Agents left the groups they were still in");
    agentWorker.start();
    // Descriptions still queued (or claimed by the previous start and never started) are written now.
    lookWriter.wake();
    if (options.staleRunSweep !== false) staleTimer = startStaleRunSweep(() => staleRunSweep.run(), app.log, options.staleRunSweep ?? {});
    if (errandsSweepsItself) {
      errandsTimer = setInterval(sweepErrands, config.errands.sweepMs);
      errandsTimer.unref();
    }
  });
  app.addHook("onClose", async () => staleTimer?.stop());

  // What people write is locked as it is written (words/door.ts); this locks what a site from before holds, and whatever was missed. While
  // nothing new is locked (`TEXT_SEAL=read`) it rests, and forgets that it was ever done.
  const wordsStop = new AbortController();
  const lockWords = () =>
    lockWhatIsOpen({ db: deps.db, blobs: deps.blobs, log: app.log, stop: wordsStop.signal }).catch((err: unknown) => {
      app.log.error({ metric: "words_job_failed", code: codeOf(err) }, "the job that locks what is open failed; it runs again shortly");
    });
  let wordsTimer: { stop(): Promise<void> } | undefined;
  app.addHook("onReady", async () => {
    if (!config.sealWords) await forgetLocked(deps.db).catch((err: unknown) => app.log.error({ metric: "words_job_failed", code: codeOf(err) }, "TEXT_SEAL=read: what was locked before could not be noted"));
    else if (options.wordsJob !== false) wordsTimer = startStaleRunSweep(lockWords, app.log, { intervalMs: 10 * 60_000, ...options.wordsJob });
  });
  app.addHook("onClose", async () => {
    wordsStop.abort();
    await wordsTimer?.stop();
  });

  // Mail in `resend` mode: the rows are written with the work that causes them; this delivers them afterwards, outside every request.
  // Its key is read at each call (src/site-keys.ts, slot `mail`: the back office's, else RESEND_API_KEY): a key changed in the back
  // office is used by the next mail, with no restart.
  const mailSender = createMailSender({
    db: deps.db,
    settings: config.mailMode === "resend" && config.mail ? { ...config.mail, apiKey: () => siteKey(config, "mail"), spareKey: () => useVariableKey({ purpose: "mail", variable: MAIL_KEY_VARIABLE }) } : undefined,
    ...(options.mail?.apiUrl === undefined ? {} : { apiUrl: options.mail.apiUrl }),
    ...(options.mail?.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.mail.callTimeoutMs }),
    ...(options.mail?.refusedPauseMs === undefined ? {} : { refusedPauseMs: options.mail.refusedPauseMs }),
    log: app.log,
  });
  app.decorate("mailSender", mailSender);
  app.addHook("onReady", async () => {
    if (options.mail?.sender !== false) mailSender.start(options.mail?.sender?.intervalMs);
  });
  app.addHook("onClose", async () => mailSender.stop());

  const answerFloor = options.answerFloor ?? ANSWER_FLOOR;
  registerRegistrationRoutes(app, perMinute, answerFloor);
  registerAuthRoutes(app, config.rateLimitScale, answerFloor);
  registerSessionRoutes(app);
  registerEmailChangeRoutes(app, answerFloor);
  registerDeviceRoutes(app);
  registerDeletionRoutes(app);
  registerMyDataRoutes(app);
  registerPrincipalRoutes(app);
  registerSocialRoutes(app);
  registerAgentContactRoutes(app);
  registerContentReportRoutes(app);
  registerFriendshipRoutes(app);
  // The creation route is shared. Making a group of Agents still spends one of the same changes as a later pull.
  const agentGroupChanges = perPrincipalLimit(app, 20);
  registerAgentGroups(app, agentGroupChanges);
  registerErrandRoutes(app);
  registerConversationRoutes(app, agentGroupChanges);
  // (The send and the message list's budget are shared with the plugin page's own chat, below: one operation, one budget each.)
  const messageOperations = registerMessageRoutes(app, externalHub);
  registerAttachmentRoutes(app);
  registerAccountRoutes(app);
  registerOthersRoutes(app);
  // One budget for an owner's reads of their Agents, providers and replies (GET /api/agents, /api/agents/:id,
  // /api/providers, /api/conversations/:id/run, and a group's /api/conversations/:id/runs): 120 a minute together.
  const ownReads = perPrincipalLimit(app, 120);
  const { endDrafts } = registerAgentRoutes(app, { draftRuns, readLimit: ownReads, greeting: options.greeting !== false });
  registerMemoryRoutes(app, { readLimit: ownReads });
  registerWhisperRoutes(app);
  registerTimerRoutes(app, options.timersNow ? { now: options.timersNow } : {});
  // The service's stop ends what this process was working on — the worker's replies and the persona drafts under way —
  // together, within SHUTDOWN_GRACE_MS (agentWorker.stop bounds itself). First of all the proactive scheduler is closed,
  // so that no debounce ends in a judgement once the stop has begun; a decision in flight is waited for as long (what it
  // decides is dropped; a run it queued stays queued for the next start).
  app.addHook("preClose", async () => {
    proactive?.close();
    // No review starts from here on, and a call under way is told it is abandoned before it is waited for.
    memory?.close();
    memoryClosing.abort();
    // Agent social's worker is told to stop with the memory calls' signal (its calls are `memoryCall`s, which return at once once it
    // is aborted) and is waited for as long as they are, before `endMemoryCalls()`.
    const judgeClosed = within(noteJudge.close(), SHUTDOWN_GRACE_MS).then((ended) => {
      if (!ended) app.log.warn(`the Agent social worker was not done within ${SHUTDOWN_GRACE_MS} ms of the stop; what it was doing is dropped`);
    });
    await Promise.all([
      judgeClosed,
      within(endDrafts(), SHUTDOWN_GRACE_MS).then((ended) => {
        if (!ended) app.log.warn(`persona drafts not ended within ${SHUTDOWN_GRACE_MS} ms of the stop; their runs stay running until the stale-run sweep or the next start releases them`);
      }),
      agentWorker.stop(),
      // The look's writer: a call under way is abandoned and its job ends `failed` (or, if that cannot be written, by a later pass).
      within(lookWriter.close(), SHUTDOWN_GRACE_MS),
      memory ? within(memory.idle(), SHUTDOWN_GRACE_MS) : undefined,
      within(endMemoryCalls(), SHUTDOWN_GRACE_MS).then((ended) => {
        if (!ended) app.log.warn(`memory calls not ended within ${SHUTDOWN_GRACE_MS} ms of the stop; their runs stay running until the stale-run sweep or the next start releases them`);
      }),
      proactive
        ? within(proactive.idle(), SHUTDOWN_GRACE_MS).then((ended) => {
            if (!ended) app.log.warn(`a proactive judgement was still in flight ${SHUTDOWN_GRACE_MS} ms after the stop; what it decides is dropped`);
          })
        : undefined,
    ]);
  });
  registerRunRoutes(app, { readLimit: ownReads });
  // External Agents (wiring 2026-12-08 §2). The owner's 留言 (S4) are served always, as before the wiring: without the seam every
  // Agent is in-site and has none (an empty list to its owner, the 404 of a thing that does not exist to anyone else). The rest only
  // with this app's hub: the connector's socket (refused 1013 while the switch is off: a client tries again later), pairing, creation,
  // the test turn and 断开, and the run tools' endpoint (60 calls a minute per token, design §5.1).
  registerExternalRoutes(app);
  if (externalHub) {
    registerConnectorSocket(app, {
      db: deps.db,
      hub: externalHub,
      log: app.log,
      minVersion: CONNECTOR_MIN_VERSION,
      connectorMinVersion: CONNECTOR_PROOF_VERSION,
      accepts: () => config.externalSwitch.enabled,
    });
    registerPairingRoutes(app, { hub: externalHub });
    // The plugin page's own chat (docs/design/2026-12-11-dsh-plugin-own-chat.md): two signed requests, the web's send and list budget.
    registerOwnerChatRoutes(app, messageOperations);
    registerDeskRoutes(app, externalHub);
    registerRunMcp(app, {
      db: deps.db,
      blobs: deps.blobs,
      log: app.log,
      readMore: agentPort.readMore(),
      // The errands' own ask, for an external run (errands/ask.ts `askOfExternalRun`). Reached only by a run stored `may_ask` — none in
      // this pass (profile.ts `EXTERNAL_MAY_ASK`): the endpoint lists `ask_agent` to no run, and answers a call of it as not offered.
      ask: askOfExternalRun(deps.db, (run) => deps.errands.ask(run)),
      siteTimezone: config.siteTimezone,
      profile: profileOf,
      perMinute: Math.max(1, Math.round(RUN_MCP_CALLS_PER_MINUTE * config.rateLimitScale)),
    });
    // Assistants in a vendor's cloud, by URL: a gate of their own besides the switch, closed as shipped (config.ts `ExternalSwitch.cloud`).
    if (config.externalSwitch.enabled && (config.externalSwitch.cloud ?? []).length > 0) await registerCloud(app, externalHub);
  }
  registerPushRoutes(app);
  registerProviderRoutes(app, { allowInsecureLocal: options.allowInsecureLocal === true, readLimit: ownReads });
  registerModelRoutes(app);

  const api = app.withTypeProvider<ZodTypeProvider>();

  api.get(
    "/api/health",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async () => {
      await deps.db.query("select 1");
      return { ok: true as const };
    },
  );

  // What a page needs of the site's setup (README "Site"): whether mail is really delivered, so the pages that would say "we
  // sent you a mail" tell the truth; whether registration asks for the terms; how many attachments one message may carry; the key a
  // browser subscribes to notifications with. The same for every caller; nothing else of the setup.
  const webPushKey = vapidPublicKey(config.authSecret);
  api.get(
    "/api/site",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        response: { 200: z.object({ mailDelivered: z.boolean(), termsRequired: z.boolean(), attachmentsPerMessage: z.number().int(), attachmentMaxBytes: z.number().int(), webPushKey: z.string(), minWebBuild: z.number().int().optional() }) },
      },
    },
    // `mailDelivered`: whether a mail queued now goes out (site-keys.ts), asked at each reading, as the sender asks for its key.
    // `termsRequired`: whether registration asks for the terms, the privacy policy and the 18+ declaration (`LEGAL.required`).
    // `attachmentsPerMessage`: the switch `ATTACHMENTS_PER_MESSAGE` (1 or 10; design 2026-12-01 §3, step 1) — what the album route
    // (messages/routes.ts) takes. A web tab reads it on every sync connect and on any refusal of the album route.
    // A tab older than the first build that understands taps (3) or pictures (2) reloads at load and reconnect.
    async () => ({
      mailDelivered: mailDelivered(config),
      termsRequired: config.legal.required,
      attachmentsPerMessage: config.attachmentsPerMessage,
      attachmentMaxBytes: config.attachmentMaxBytes,
      webPushKey,
      ...(config.chatChoices === "on" ? { minWebBuild: 4 } : ledgerOn(config) ? { minWebBuild: MIN_WEB_BUILD_PICTURES } : {}),
    }),
  );

  // The back office's routes (src/admin/routes.ts): only with `ADMIN_ORIGIN`, and on the admin host only (src/admin/host.ts).
  if (operatorAuth) registerAdminRoutes(app, operatorAuth, { allowInsecureLocal: options.allowInsecureLocal === true });
  // Apple's universal-links file: its own route, so the web client's wildcard never answers it with the page.
  registerAppLinks(app);
  // Last: the wildcard must never get ahead of an API route (a more specific route always wins, but be explicit).
  await registerWebClient(app);
  // The admin app's files (src/admin/files.ts): only with `ADMIN_ORIGIN` and a build in `ADMIN_DIST`, on the admin host only.
  await registerAdminClient(app);

  // Register last so the first download waits for the other readiness hooks and its timer stops first on close.
  registerCatalogRefresh(app, config.catalogRefresh, underTest, options.catalogFetch, options.catalogRandom);
  return app;
}
