import { untilAborted } from "../until-aborted.ts";
import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { lockAccount, MICRO_PER_POINT, siteDay } from "../accounts/store.ts";
import { ianaZone, personZone, UNKNOWN_ZONE } from "../accounts/zone.ts";
import type { BlobStore } from "../attachments/blob.ts";
import type { Config, Protocol } from "../config.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { currentMembership, lockConversation, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { AppError, isBusy } from "../errors.ts";
import { AccountDisabled, admit, admitRun, classSql, HeldBack, olderMarkSql, raiseHold, type ChargeTo } from "../metering/admit.ts";
import { runPartyDisabledSql } from "../principals/active.ts";
import { placeOf, placeOfType, type Place } from "../social/place.ts";
import type { ConversationType } from "../conversations/store.ts";
import { lookReadersSql, reach, socialOnSql } from "../social/reach.ts";
import { endWayClosed, errandReach } from "../errands/ground.ts";
import { friendAdmissible, friendRoomFor, FriendShareSpent, OthersLimit, othersLimitOf, othersRoomFor, othersWanted } from "../metering/others.ts";
import { ADMITTED_PRICE_SQL, admittedPrice, AUDIO, assertCount, chargeableModelMicro, costMicro, costsNothing, costSoFarMicro, maxCostMicro, type Price } from "../metering/prices.ts";
import { deliverReminder, remindInSettlement } from "../metering/reminders.ts";
import { settle } from "../metering/settle.ts";
import { classOf, lockPots } from "../metering/wallet.ts";
import { activityHere, recentActivity, recentSql, type RecentActivity } from "./activity.ts";
import { correctedEstimate, estimateTokens, holdTokens, planRatio, ratioKey, readRatio, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR, weight as textWeight } from "../metering/tokens.ts";
import { freshRefs, loadNotes, type ShownNote } from "../memory/passage.ts";
import { count } from "../memory/stats.ts";
import { isCard } from "../messages/card-label.ts";
import { MESSAGE_TEXT_MAX } from "../messages/send.ts";
import { groupCanPoll, planPoll, START_POLL } from "../messages/polls.ts";
import { choiceCalls, choiceInput, OFFER_CHOICES, type Choice } from "../messages/choices.ts";
import { markRead, type ReadEvents } from "../messages/read.ts";
import { refusedAudio } from "../models/audio.ts";
import { withoutAudio } from "../models/gateway.ts";
import type { ToolCall, ToolSpec } from "../models/gateway.ts";
import { currentSitePlan, siteCallable, halfWindow, KeyOriginError, ReplyWindows, resolveForRun, routeOf, type Resolved, type ResolvedRun } from "../models/resolve.ts";
import { diagnosticsOf, writeDiagnostics, type RunDiagnostics } from "./diagnostics.ts";
import { afterClaim } from "./runtime/deliveries.ts";
import { hasVisibleText } from "../schemas.ts";
import { searchesAgainstBound, siteNumber } from "../site-numbers.ts";
import { canCheck, FOLLOW_UP, unkeptPromise } from "./promise.ts";
import { ASK_AGENT } from "./tools/ask.ts";
import { toldHits, toldPassage } from "./tools/elsewhere.ts";
import { RunRefs } from "./tools/refs.ts";
import { CONSULT_OWNER, CURRENT_TIME, SEARCH_MESSAGES, SEARCH_WEB, withAlbumWording, type RunScope } from "./tools/index.ts";
import { KeyUnreadableError } from "../providers/crypto.ts";
import { markRouteResult, markToolsOff, markToolsOn } from "../providers/store.ts";
import type { Hub } from "../sync/hub.ts";
import { createWhisper, pictureToldAbout, type WhisperBody } from "../whispers/store.ts";
import {
  albumNoted,
  withAlbumNote,
  askedByOf,
  receivedReports,
  askerLine,
  causeLine,
  BlobStoreDown,
  buildContext,
  callsSeen,
  readPairSummary,
  SummaryReadFailed,
  GROUP_CONTEXT_MESSAGES,
  hasOwnerTurn,
  historySystem,
  loadContext,
  labelledEntry,
  loadGroupScene,
  loadGroupTitle,
  reserveCitations,
  loadSocialScene,
  withRoster,
  type BuiltContext,
  type LeftOut,
  type LoadedContext,
  type Speaker,
} from "./context.ts";
import { maxCallsOf } from "./replay.ts";
import { asksOf, isTestTurn, leaveAsks, type Ask, type ExternalStanding, type WithExternal, type WithStanding } from "./external/authority.ts";
import { EXTERNAL_MAY_ASK, profileOf, type ExternalProfile } from "./external/profile.ts";
import { hubControl } from "./external/contracts.ts";
import { earlierPage } from "./external/earlier.ts";
import type { Product } from "./external/kind.ts";
import type { ReadMore } from "../mcp/server.ts";
import { admitExternal, type Billing } from "./external/admit.ts";
import { canReply, lockStanding, standingSql } from "./external/kind.ts";
import { settleWaitingRun } from "./external/waiting.ts";
// An errand's answer refused at admission by its asker's numbers (`askerAdmissible`; plan B6a): ONE class, thrown by `askerHook` (in-site)
// and by `admitExternal` (external) alike.
import { AskerRefused } from "../errands/limits.ts";
import { addRead, ContextPlan, entryText, filesOf, contextBudget, holdsNewest, minimalTokens, partText, partTokens, withReads, type ContextEntry, type FileReads } from "./runtime/context.ts";
import type { Pictures } from "../images/pipeline.ts";
import { closeOfRun, openPictureMicroOfRun, retirePictures, storedOfRun } from "../images/records.ts";
import { GENERATE_IMAGE, answeringLook, imageSpec, pictureWithheldText, type DrawScope, type PictureNote } from "./tools/image.ts";
import { askedForLook, firstLookFailed, firstLookSql, firstLookTurn, lookPrice, type FirstLook, type Portrait } from "./first-look.ts";
import { ledgerOn } from "../images/settings.ts";
import { ALBUM_MIN, albumCoverageSchema, type AttachmentCoverage, type AttachmentRef, type CoverageReason, type StoredMessage } from "../messages/model.ts";
import { IMAGE_AFTER_FILE, imageMessageFull, SEND_FILE, type SendScope } from "./tools/send-file.ts";
import { timedOfRun, timedRunEnded } from "./timers/store.ts";
import { timerTool } from "./timers/tool.ts";
import { saidShown, TIMER, timedTurn, type Timed } from "./timers/words.ts";
import { coveredSince, loadEndReport, loadExtension, loadOpening, loadReport, loadStep, pageBefore, writtenSince, type EndReportLoad, type OpeningLoad, type ReportLoad, type ReportRange } from "../errands/loaders.ts";
import { finalLineTokens, RESULT_FRAMING_BYTES, UNUSABLE } from "./runtime/loop.ts";
import { citedFields, openingText, postAsAgent, postPictureAlone, routeBeforePost, standingAcknowledgement, turnPlaced, turnText, type AgentReply, type RoutedPost, type StepPost } from "./conversation.ts";
import { mayPropose } from "./persona.ts";
import { namePartCalls } from "./mentions.ts";
import type { Reviewer } from "../memory/reviewer.ts";
import type { ProactiveScheduler } from "./proactive/scheduler.ts";
import { invitationAt } from "./proactive/occasion.ts";
import {
  BUSY,
  failedEnd,
  NOTHING,
  CardRefused,
  RunNotRunning,
  UNAVAILABLE,
  type Activity,
  type StatusOf,
  type AgentPort,
  type Delta,
  type Estimated,
  type FileCredit,
  type Prepared,
  type Reply,
  type RunEnd,
  type RunTicket,
  type SpentSoFar,
  type ToolOutcome,
  type Usage,
} from "./runtime/port.ts";
import { detectLanguage, type ReplyLanguage } from "./runtime/language.ts";
import { TEST_TURN, remarksPassage } from "./runtime/prompt.ts";
import { remarksSaidSql, saidOutward } from "../principals/remarks.ts";
import { cleanText, CONFIRMED_LINE, CONFIRMED_TURN, DIAGRAM_LINE, DIAGRAM_LINE_GROUP, drawMark, endReportSystemText, EXTENSION_TURN, extensionSystemText, fitNotes, GREETING_LINE, GREETING_TURN, groupSystemText, helloLine, LOOK_CLOSED_LINE, lookPassage, newMark, NO_NOTES, noTools, offerLookLine, openingSystemText, OWN_WORDS_RULES, passageBudget, portraitLine, REPORT_TURN, reportSystemText, socialSystemText, STEP_TURN, stepSystemText, systemText, systemTokens, type PromptNotes, type DrawPrompt, type RemovedTools, type SystemText, type ToolsPrompt, type WebPrompt, FRIEND_REDRAFT_TURN, friendChatOpens, friendHelloTurn, friendStartTurn, friendSystemText, labelName, speakerRole } from "./runtime/prompt.ts";
import { errandSearch, holdSearch as preHoldSearch, SearchRefused, type HeldSearch, type RefusedBy } from "./tools/web/hold.ts";
import { fuseLine, WEB_NO_MONEY, WEB_QUERY_PRIVATE, WEB_UNAVAILABLE, type ErrandGuard, type WebScope } from "./tools/web/tool.ts";
import {
  actOnTriggered,
  afterWaiting,
  authoriseRows,
  budgetReachedWith,
  consumeIdle,
  dropRefusedCalls,
  dropWaiting,
  idlePairs,
  lockActiveRuns,
  nextOf,
  noneTold,
  othersReachedNotice,
  ownerCallOf,
  ownerWroteACall,
  refuseRunCalls,
  refusedAtAdmission,
  AUTO_RETRY_WINDOW_MS,
  RUN_COLUMNS,
  followUp,
  scheduleAutoRetry,
  takeDeferred,
  transientFailure,
  type AutoRetry,
  withTellable,
  toWireRun,
  type Announced,
  type DrawRefusal,
  type Interruption,
  type Lane,
  type Next,
  type RunRow,
  type Told,
} from "./runs.ts";
import { originOnly } from "./origin.ts";
import { lockAgent, lockAgentsOf, type AgentRow } from "./store.ts";
import type { ErrandsDeps, RouteChecks } from "../errands/seams.ts";
import { basisHash, clampForbids, clampForbidsSql, clampParams, effectiveTurns, extensionsBuilt, lockMemoryOf, queueClamp, toPersonBuilt, type Built } from "../errands/basis.ts";
import { addAsksYou, bumpCard } from "../errands/deliver.ts";
import { recoverExtension } from "../errands/extension.ts";
import { closingLine, closingOf, endCancelled, fuseMet, pastLifetime, takeFinals, settleAtPost, type NextAdmissible, oweUnread, reportEnded, reportsBuilt, runEnded, type CancelledRun, type ThreadTurns } from "../errands/engine.ts";
import { exactTs } from "../memory/write.ts";
import { guardHit, guardState, reveals, type GuardItem } from "../errands/guard.ts";
import { errandGuardCount } from "../errands/judge.ts";
import { crossSwitchOff } from "../errands/limits.ts";
import { closePerson, personOpen } from "../errands/person-close.ts";
import { personReplyNewer } from "../errands/person-thread.ts";
import { addDelivery, addReport, endErrand, endOrHalt, isPerson, lockErrand, owe, owedSql, personSql, readErrand, reportWritten, requeueOnce, takeOwed } from "../errands/store.ts";
import type { Judge } from "../judge/client.ts";
import { countedJudge } from "../judge/day.ts";
import { friendChatOf } from "../social/friend-chat.ts";
import { fuseAfterPost } from "./friends/continue.ts";
import { agentGroupSystemText, groupStartTurn, NOTHING_TO_SAY } from "./runtime/prompt.ts";
import { askedOf, finishGroupTurn, finishSpeaking, groupPosted, groupPeople, groupRoster, groupWithheld, quietHours, turnSpeaks, type FriendTurn, type GroupCause } from "./friends/groups.ts";
import { friendBasisNow, friendGuard, groupQueryHit } from "./friends/guard.ts";
import { siteDateTime } from "./tools/clock.ts";
import { tellFriendSpent } from "./friends/spent.ts";
import { quietLabel } from "./friends/start.ts";
import { chatLines, friendFacts, lineWithheld } from "./friends/turns.ts";
import { appendSystem } from "../conversations/system.ts";
import type { FriendsWorker } from "./friends/worker.ts";
import { onSnapshot } from "../db.ts";
import { ownerMayErrand } from "../errands/owners.ts";
import { reportAsShown, withoutLinksAndCalls } from "../errands/text.ts";
import type { ErrandRow, ErrandStep, QueuedTurn, ReportKind, RunErrand, Side } from "../errands/types.ts";
import type { EndedRuns } from "./group-leave.ts";

export interface AgentPortDeps {
  db: Db;
  config: Config;
  /** Where attachments are read from for what the model is shown (`buildContext`). */
  blobs: BlobStore;
  realtime: Pick<Hub, "pushRun" | "pushRunToOwner" | "pushDelta" | "pushActivity" | "pushAgentChanged" | "pushChargedReply" | "pushWhisper" | "pushRefused">;
  conversations: ConversationEvents;
  reads: ReadEvents;
  log: Pick<FastifyBaseLogger, "error" | "warn" | "info">;
  /** How a candidate for a group run's mark is drawn (`loadContext`, `newMark`); default prompt.ts `drawMark`. Tests fix it. */
  drawMark?: () => string;
  /** The proactive scheduler (proactive/scheduler.ts), when there is one: an Agent's post drops the judgement waiting there. */
  proactive?: Pick<ProactiveScheduler, "cancelled"> | null;
  /**
   * The reviewer (memory/reviewer.ts), when there is one: told after a reply was posted, so it can look at the conversation once
   * it is quiet, and — when the reply's context left out anything — asked for the pair's rolling summary to take it in
   * (`summarise`; the job weighs what waits before it makes a call).
   */
  memory?: (Pick<Reviewer, "noted" | "summarise"> & Partial<Pick<Reviewer, "tidy">>) | null;
  /** The tools a reply may be offered and how they run; none (the default): no reply is offered any. */
  toolbox?: Toolbox | null;
  /** Errands (app `Deps.errands`, src/errands/seams.ts): unread in Step 0; lane B's from then on. */
  errands?: ErrandsDeps;
  /**
   * Pictures in chat (app `Deps.pictures`): whether the site can draw — then `begin` reads, before the offer, whether the reply answers
   * a message its owner wrote (`ownerCallOf`), and a reply for somebody else is told the Agent draws only for its owner. None (the
   * default): nothing of it is read, offered or said.
   */
  pictures?: Pictures | null;
  /** After the picture's post commits, copy that run's drawing as the first look. Recovery makes the same copy (set-look.ts). */
  firstPicture?(runId: string): Promise<void>;
  /**
   * Errands milestone 2 (S0b, errands/basis.ts): what is built — X's step, the extension run. Default the constants (`BUILT`: neither),
   * which app.ts passes; read at each admission (`ADMITTED`), post (`errandRefusal`) and queue this port makes. Lane tests lift it.
   */
  built?: Built;
  /**
   * External Agents, slice B (docs/design/2026-12-08-external-errands-and-agent-talk.md D6): whether an external Agent's own reply may be
   * offered `ask_agent` — tests lift it, as `built` lifts the errands' clamp; absent: the gate profile.ts `EXTERNAL_MAY_ASK`, which only
   * the controller flips (after E-ERR I1–I4).
   */
  externalMayAsk?: boolean;
  /**
   * Errands milestone 2, R2 (D6): the site judge X's step's text is held to (`reveals`, outside any transaction, on A's count). None (the
   * default; WRITTEN NEED: app.ts passes `deps.judge`): `reveals` fails closed — every eligible item is a hit.
   * A reply's optional check for a promise instead keeps what the Agent said when no judgement is available.
   */
  judge?: Judge | null;
  /**
   * The clock automatic retries are scheduled and claimed by (`not_before`: runs.ts `scheduleAutoRetry`, `claimNext`);
   * default the wall clock. Tests fake it.
   */
  now?: () => Date;
  /**
   * Agent friends' worker (agents/friends/worker.ts), when there is one: woken when a friend-chat run ends (its owner's next turn that
   * waited may be queued now). Read only by a friend-chat run.
   */
  friends?: Pick<FriendsWorker, "wake" | "posted" | "checking"> | null;
  /**
   * Timers (agents/timers): whom to tell after a commit that changed a timer of a conversation (announce.ts), and the clock the `timer`
   * tool counts by (default the port's). None: nobody is told.
   */
  timers?: { changed: (conversationId: string) => void; now?: () => Date };
}

/**
 * Where a reply's tools come from (`AgentPortDeps.toolbox`): what a run is offered, with at most how many calls of each
 * tool one reply may run (`ToolRun.perTool`) and what each tool's work is (`ToolRun.kinds`: the status while it runs,
 * what it is counted under), and how a call runs (`AgentPort.tool`: never rejecting for a call it cannot answer, its
 * signal honoured; what it found and searched for in its outcome, `ToolOutcome`) — for the run's scope as `begin` set it
 * (`RunScope`: whether it is in a group, the numbers it gave the model, how far its conversation had come, its mark).
 * Nothing is offered while `TOOLS.enabled` is false. `offer` is asked once per run, in `begin`'s first step (inside its
 * transaction, under the run's locks), before the context is planned; `where.group`: the run is not in its Agent's own
 * conversation. The service's toolbox is agents/tools/index.ts `createToolbox`.
 */
export interface Toolbox {
  /**
   * `where.web`: the run may have the web search (its Agent's `webSearch` is on: in every lane — its owner's own
   * conversation and call, someone else's call, a reply nobody asked for, an Agent's relay — and on every model, the
   * product owner's rules, lane websearch2); the toolbox adds it only when the site offers it. `web` in the answer: what
   * the system text says of it (prompt.ts `WebPrompt`); absent when the site offers none.
   */
  offer(
    run: RunTicket,
    /**
     * `ask`: the run may be offered `ask_agent` (errands, `mayAsk`); `ask` in the answer: it is (its rules: prompt.ts `ASK_RULES`).
     * Milestone 2, R2: `errand` "step" — X's step (its tools: `consult_owner` alone, or none); `consult` — the run may be offered
     * `consult_owner` (a lifted step or answer, D4).
     */
    where: { place: Place; choices?: boolean; poll?: boolean; tapOnly?: boolean; activity?: true; web?: boolean; ask?: boolean; errand?: "opening" | "answer" | "step"; consult?: boolean; /** Pictures in chat: the reply answers a message its owner wrote, so it may be offered `generate_image`. */ draw?: boolean; /** A timer's own reply: no `timer` (agents/timers). */ timed?: true; /** Its model may make Office files. */ office?: boolean },
  ):{ tools: ToolSpec[]; perTool: Record<string, number>; kinds: Record<string, Activity>; web?: WebPrompt; ask?: true; /** `generate_image` is offered. */ draw?: true; repeatsToTool?: readonly string[]; statusOf?: StatusOf };
  run(scope: RunScope, call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}

/** What a toolbox offers a run. */
type Offer = ReturnType<Toolbox["offer"]>;

/** Remember the offer before discarding it. The prompt and the record must agree even after replanning. */
const removedForRoom = (offer: Offer | null): RemovedTools | undefined => offer === null ? undefined : offer.draw ? "drawing_removed_for_room" : "removed_for_room";

/**
 * Tokens a reply offered tools keeps in its context plan for what they bring back (`begin`): two results of
 * `resultMaxWeight` at the plan's `ratio`, as tools' text is planned (`TOOL_TEXT_FACTOR`), but at most a third of
 * `conversation`, what the plan gives the conversation beside the system text and the tools' definitions. Planned only:
 * nothing is held or charged for it.
 */
const resultReserve = (resultMaxWeight: number, ratio: number, conversation: number): number =>
  Math.min(Math.ceil(2 * resultMaxWeight * ratio * TOOL_TEXT_FACTOR), Math.floor(conversation / 3));

const definitionTokens = (offer: Offer | null, ratio: number) =>
  offer === null ? 0 : estimateTokens(JSON.stringify(offer.tools), ratio * TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
const toolReserve = (definitions: number, ratio: number, resultMaxWeight: number, budget: number) =>
  definitions + finalLineTokens(ratio) + resultReserve(resultMaxWeight, ratio, budget);

/**
 * What a provider model's owner is told, once, when a reply finds it cannot use tools (`toolsUnusable`): a whisper in
 * that reply's conversation, offering no button (nothing to answer).
 */
export const TOOLS_OFF: WhisperBody = { text: "这个模型不支持查东西，已改为普通聊天。可以在模型设置里重新打开再试。", actions: [] };

/**
 * The model a run's call went to, kept from `begin` in this process (`RunFlags.model`): what `toolsUnusable` and
 * `toolsWorked` mark. `toolsUnknown`: its entry said nothing of tools when the reply began (`Resolved.toolsUnknown`).
 */
/** A provider model's `protocol`: the interface its reply is called through, as resolved when it began (what `markTools*` learn on). */
type RunModel = { source: "site"; id: string; choice: string } | { source: "provider"; providerId: string; name: string; protocol: Protocol; baseUrl: string; keyStamp: string; toolsUnknown: boolean };

/** What `extend` prices a reply's later calls by, kept from `begin` in this process (`RunFlags.money`). */
interface RunMoney {
  /** The site model's price; null for a provider's model, which costs nothing. */
  price: Price | null;
  /** The call's output limit, which every call of the reply is held for whole. */
  maxOutputTokens: number;
  /**
   * The room the reply holds on the free allowance for a last call after its next round (admission's `reserveMicro`, then
   * renewed by each "ok" of `extend`; 0 on the balance): every round before the last keeps it, so the last call is made
   * within the hold (README "Metering", The free allowance's room).
   */
  reserveMicro: bigint;
  /** The most input one call of the reply can carry, in tokens: its model's context less its output limit, what providers add around tool definitions, its images and PDFs. */
  roomCapTokens: number;
  /** The most one more tool round can add to the next call's input, in tokens (`roomGrowth`). */
  growthTokens: number;
}

/**
 * The most one more tool round can add to the next call's input, in the unit holds are counted in (a token a byte):
 * `k` results — the calls one reply may run in all, each result at most 3 × `resultMaxWeight` bytes (weight is
 * ⌈bytes / 3⌉, and results are cut by weight) and 200 of framing (its id, its name, its JSON) — and the round's own turn
 * with the notes answering calls not run, allowed 6 bytes an output token of `maxOutputTokens`, and 300 — a bound in real
 * tokens that a round can pass in bytes (README "Metering", the free allowance's room). What the room for the last call is
 * renewed by (`begin`, `extend`).
 */
const roomGrowth = (k: number, resultMaxWeight: number, maxOutputTokens: number): number => k * (3 * resultMaxWeight + RESULT_FRAMING_BYTES) + 6 * maxOutputTokens + 300;

/** Everything the reply was to answer is before a new topic its owner started: nothing failed, nothing to retry. */
const STARTED_OVER: RunEnd = { status: "cancelled" };
/**
 * In a group, none of the messages that called for the reply is one its Agent can see and show (context.ts `callsSeen`):
 * nothing is left to answer — nothing failed, nothing to retry.
 */
const NOTHING_LEFT: RunEnd = { status: "cancelled" };
/**
 * Every call the reply answers (a told reply answers none: never so) was made by someone who has had a block with the Agent's owner, either way, since: each
 * would be refused now (runs.ts `dropRefusedCalls`), so with none left the reply ends before any call — nothing held or
 * charged, no message, nothing to retry — recorded in `begin`'s own transaction with what waited behind it taken (`endHere`,
 * `ENDED_AT_ADMISSION`: a process that dies right after leaves nothing for recovery to answer; T2 fix 1, F7a).
 */
const BLOCKED_SINCE: RunEnd = { status: "cancelled" };
/**
 * A social run whose access is not there at its start (`runAccess`: the caller is refused now, or is not the one person a social run
 * answers): ended before any call, nothing held or charged, `access_ended` as an ended access is for a social run (a group run left
 * with no call ends quietly with no error: `BLOCKED_SINCE`). The visitor is never told why: the run's state is all they see.
 */
const ACCESS_ENDED: RunEnd = { status: "cancelled", error: "access_ended" };
/**
 * Errands (fix round 3, ruling 3): a late report whose range holds nothing new — everything since the previous report's endpoint was
 * already reported — ends before any call, nothing held or charged, `done`: it had nothing to write, and nothing is tried again.
 */
const NOTHING_NEW: RunEnd = { status: "done" };
/** The model's context cannot hold the owner's newest message (`holdsNewest`): no call is made. */
const TOO_SMALL: RunEnd = { status: "failed", error: "context_too_small" };
/**
 * R1S (S3), R2 carried C4: the weight a report page that did not fit is read at next — half, down to weight 1, whatever the page held: a
 * page of several messages is split to one, and a single message (whole, or a part of one too heavy alone: loaders.ts `reportPage`'s parts
 * rule, whose smallest part is one character) is split into smaller parts while a smaller part could still fit.
 * R2 fix round 1, finding 8: weight 1 can hold three ASCII characters that weigh more once escaped in the request's JSON (`"""` is six
 * bytes there, `"` two), so after weight 1 comes weight 0 — `reportPage`'s part of ONE code point. Null only after that: the smallest
 * possible part did not fit, and only then is the page given up (`context_too_small`, the obligation refused with its line).
 */
export function nextPageWeight(weight: number): number | null {
  return weight <= 0 ? null : Math.floor(weight / 2);
}
/** The provider's saved key cannot be opened (`KeyUnreadableError`): as a refused key, its owner must save it again. */
const KEY_UNREADABLE: RunEnd = { status: "failed", error: "provider_rejected" };
/** The saved key was not entered for the origin its model is called at (`KeyOriginError`, design §2): nothing is sent. Not retryable. */
const KEY_NOT_FOR_ORIGIN: RunEnd = { status: "failed", error: "address_not_allowed" };
/** The Agent's model does not resolve (`resolveModel` null: off its provider's list, no longer configured): not retryable. */
const MODEL_GONE: RunEnd = { status: "failed", error: "model_gone" };
/**
 * (S1 fix round 2, C3) An external run none of whose calls S3's evaluator lets run now (every row became a 留言, or it has none): ended as
 * the offer ends one (runs.ts `offerRun`), `cancelled` with no error — nothing admitted or counted.
 */
const UNAUTHORISED: RunEnd = Object.freeze({ status: "cancelled" });
/** (S2) Thrown inside `endExternalRun`'s transaction when its `still` says no: nothing of the end is written. */
class NotStill extends Error {
  constructor() {
    super("external run: no longer due to end so");
  }
}
/** (S1 fix round 2, I3) Thrown inside `planRun`'s transaction to roll back an end at the plan of this preparer's ADMITTED run. */
class Withheld extends Error {
  constructor(readonly end: RunEnd) {
    super("external run: admitted; not ended at its plan");
  }
}
/** The Agent is no longer a member of the run's group: nothing is called or posted there. */
const REMOVED: RunEnd = { status: "cancelled", error: "agent_removed" };
/**
 * Ended quietly before any call: refused as it was admitted (a reply for others found others' use of its owner's Agents at the
 * owner's one number, metering/others.ts `OthersLimit`; a reply nobody asked for found its owner's switch off, runs.ts
 * `refusedAtAdmission`), or a reply nobody asked for with a call waiting behind it as it begins (`begin`'s first step: the moment
 * for an unasked remark has passed; its end takes the call). No call, nothing held or charged — nothing failed and there is nothing
 * to retry, as for such a call refused when it was made (of which nothing is recorded); the group is told nothing (the number's
 * refusal tells its senders and the owner: `actOnTold`).
 */
const ENDED_QUIETLY: RunEnd = { status: "cancelled" };
/**
 * Held back at admission (metering/admit.ts `HeldBack`): the run went back to `queued` in that transaction, to wait for one
 * of its owner's calls running then to end (`claimNext`); `begin` told its owner so. This attempt is over: `finish`, given
 * this very value, does nothing at all — the run may already be claimed again, its next attempt under way, which nothing
 * of this one may touch (its row, its settlement, its flags). Compared by identity, never by its shape.
 */
const HELD_BACK: RunEnd = Object.freeze({ status: "cancelled" });
/**
 * Ended in `begin`'s own transaction (`endHere`): refused at admission by its owner's one number (`OthersLimit`; fix round 1, F5), or
 * every call of it refused as it begins (`BLOCKED_SINCE`; T2 fix 1, F7a). The refusal and the run's end commit together, so no
 * recovery can answer a call its sender was told was refused, nor retry one. `begin` announced its end and the reply queued for what
 * waited behind it; `finish`, given this very value, does nothing. Compared by identity, never by its shape.
 */
const ENDED_AT_ADMISSION: RunEnd = Object.freeze({ status: "cancelled" });

/**
 * `beginOnce`: the plan it made is not for the reply the row and the Agent are at admission (a call taken out of its assignment, or
 * the Agent's model, level or web search changed meanwhile); nothing of it was sent or held (`begin` plans again).
 */
const STALE_PLAN = Symbol("stale plan");
/** How many plans `begin` makes of one attempt at most (each thrown away only for a change between its steps 1 and 3). */
const PLANS_AT_MOST = 5;


/**
 * What a plan of `begin` was made for (limits redesign, Part 2: a run's lane and caller never change, so they are no part of it): the
 * calls of its assignment still to be answered (those a refusal took out are not) and the Agent's settings it was made with — its
 * model, the level it runs at, and whether it may search the web.
 */
interface PlanBasis {
  asked: AgentRow["reasoning"];
  calls: string;
  settings: string;
}
const basisOf = (state: Pick<RunState, "call_seqs">, agent: AgentRow, level: AgentRow["reasoning"]): PlanBasis => ({
  asked: level,
  calls: (state.call_seqs ?? []).map(Number).sort((a, b) => a - b).join(","),
  settings: JSON.stringify([agent.model, level, agent.webSearch]),
});
const sameBasis = (a: PlanBasis, b: PlanBasis): boolean => a.calls === b.calls && a.settings === b.settings;
/** The level a run of `agent` in `lane` is made at (`forOthers`: its level for others or for replies nobody asked for). */
const levelOf = (agent: AgentRow, lane: Lane, forOthers: boolean): AgentRow["reasoning"] => (forOthers ? othersWanted(agent, lane) : agent.reasoning);

/**
 * The calls of a reply on its owner's own key that the vendor began with a recording in them (`RunFlags.clipCallsSent`), not counted
 * yet, at what one such call costs at the vendor's list price (`clipMicro`): added to what the run is counted at toward its owner's
 * number for others (`agent_runs.external_cost_micro`, metering/others.ts `chainCountSql`), for a reply somebody else caused only (a run
 * whose lane is `own` is not counted there at all). No statement for a run that carried none.
 */
async function countClips(t: Tx, runId: string, flags: Pick<RunFlags, "clipMicro" | "clipCallsSent" | "clipCallsCounted"> | undefined): Promise<void> {
  const owed = (flags?.clipCallsSent ?? 0) - (flags?.clipCallsCounted ?? 0);
  if (!flags?.clipMicro || owed <= 0) return;
  flags.clipCallsCounted = flags.clipCallsSent;
  await t.query("update agent_runs set external_cost_micro = coalesce(external_cost_micro, 0) + $2 where id = $1 and lane <> 'own'", [runId, (flags.clipMicro * BigInt(owed)).toString()]);
}

/** The lane alone includes the owner's calls in groups. The conversation alone includes errand
 * reports. The private activity tools, and a recording in the owner's own chat, require the actual owner asking here. */
export function ownerTurn(
  inSite: boolean, place: Place, ownerId: string,
  state: Pick<RunState, "lane" | "caller_id" | "triggered_by" | "call_seqs" | "greets" | "confirms" | "told" | "group_turn" | "errand_id">,
): boolean {
  return inSite && place === "own" && state.lane === "own" && state.caller_id === ownerId &&
    state.triggered_by === "human" && (state.call_seqs?.length ?? 0) > 0 && !state.greets && !state.confirms &&
    !state.told && !state.group_turn && state.errand_id === null;
}

// An admitted owner answer still belongs to the room's keeper. A provider can replan it and a restart
// can find it in the owner lane. Neither may send it through visitor access or an ordinary automatic retry.
const keeperTurn = (s: RunState) => s.social && s.caller_id === null && s.errand_id === null && (s.lane === "proactive" || s.group_turn);

/** The provisional mark covers a turn that never gets as far as its model. For the
 * attempt itself, give that fact just once, in the form that asks for the missing action. */
function finishAction(entries: ContextEntry[], places: number[]) {
  const last = entries.at(-1);
  if (last?.role === "assistant" && last.after === afterClaim("action").after) delete last.after;
  entries.push({ role: "user", text: FOLLOW_UP, attachments: [], created: true });
  places.push(0);
}

/** Why `postAsAgent` refuses a run's reply (409): the Agent's state, or what interrupted the run. */
const REFUSED: ReadonlySet<string> = new Set(["agent_paused", "agent_deleted", "agent_removed", "halted", "owner_spoke", "access_ended", "notes_changed", "errand_ended"]);

/** What `begin`, `finish` and recovery read of the run, under its row lock. */
interface RunState {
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
}
// A queued call survives a switch change. Read its kind under the existing run lock,
// including on a retry. A relay does not turn a tap into a typed human instruction.
const TAP_ONLY = `, (select bool_and(m.kind = 'tap') from messages m join principals p on p.id = m.sender_id
  where m.conversation_id = agent_runs.conversation_id and m.seq = any(coalesce(agent_runs.call_seqs, array[agent_runs.covers_seq]))
    and p.kind = 'human') as tap_only`;
const RUN_STATE =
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
const lookStateSql = (socialOn: string): string =>
  `, (select jsonb_build_object('state', lk.state, 'description', lk.description, 'readers', ${lookReadersSql(socialOn)})
      from agent_looks lk where lk.agent_id = agent_runs.agent_id and lk.state <> 'none') as look`;

/**
 * Whether a reply is told of its Agent's look (task L3; design docs/design/2026-12-07-agent-look.md §4, with the controller's ruling of
 * 2026-12-07), decided once at its preparation: ONLY a human-facing reply — its owner's own conversation, a person's one-to-one chat with
 * it, a group reply that answers at least one person's call (`triggered_by` is `human` while any is left: runs.ts; a reply nobody asked
 * for is queued on a person's message alone). Never a greeting, a hello or a confirmation's reply (nobody asked anything), a told reply
 * (its owner's tell, answering no one), any errand run (its row names an errand: opening, step, answer, extension, report, end report —
 * whose own plans never read it either), an Agent↔Agent chat, nor a group reply only Agents called. A `private` look (a held Agent's
 * upload) is its owner's alone: their own conversation only. Nor when a person reading the conversation may not see the look
 * (`readers`: a group member blocked either way; review LOOK-3). Nothing of another Agent's look is ever read.
 */
function lookHere(
  state: Pick<RunState, "look" | "errand_id" | "greets" | "confirms" | "told" | "triggered_by">,
  place: "own" | "group" | "social",
  told: boolean,
  other: "human" | "agent" | null,
): boolean {
  if (state.look == null || !state.look.readers || state.errand_id !== null || state.greets || state.confirms || state.told || told) return false;
  if (place === "own") return true;
  if (state.look.state !== "shown") return false;
  return place === "group" ? state.triggered_by === "human" : other === "human";
}

function replyLook(state: RunState, place: Place, told: boolean, other: "human" | "agent" | null) {
  const look = lookHere(state, place, told, other) ? lookPassage(state.look ?? null) : "";
  return { look, groupLook: place === "group" && look !== "" ? { groupLook: true as const } : {} };
}

/**
 * What a social reply was shown of its owner's notes — or, for a reply in the owner's own conversation, the NEW notes it carried
 * (越用越懂你 T0.2) —, written with its admission (null when empty, also over an earlier attempt's): the one write, in-site step 3's and an
 * external run's admission step's (S1 fix round 1). Nothing for a group's run.
 */
async function writeShownNotes(t: Tx, runId: string, social: { shown: readonly ShownNote[] } | null): Promise<void> {
  if (social === null) return;
  await t.query("update agent_runs set shown_notes = $2::jsonb where id = $1", [runId, social.shown.length > 0 ? JSON.stringify(social.shown) : null]);
}

/** What an external run's row says it is (S1 fix round 1, C1): read with `RUN_STATE` under its lock by the external paths only. */
interface RunIdentity {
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
const RUN_IDENTITY =
  ", agent_id as run_agent_id, owner_id as run_owner_id, conversation_id as run_conversation_id, producer as run_producer, " +
  "billing is not null as run_admitted, prepared_by as run_prepared_by, offered_at is not null as run_offered";

/**
 * (S1 fix round 2, I3; S2, carried K3) Whether the external run's row, locked, is another preparer's — held by a preparer that is not
 * `preparer` (from its plan's first step: still loading, admitted, or offered by it), or offered with no preparer named — so that nothing
 * of it may be planned, admitted, served or ended here. A row no preparer holds is the one's that holds its lock; a row `preparer` holds
 * stays its own (its retry, its give-up, its re-offer once an offer expired).
 */
const takenFrom = (row: RunIdentity, preparer: string): boolean => (row.run_prepared_by !== null ? row.run_prepared_by !== preparer : row.run_offered);
/**
 * An external run's ticket is handed in by its caller (S2), never read by a claim: before anything of it is planned, admitted or ended, the
 * row locked must be exactly the ticket's — its Agent, its owner (the Agent's), its conversation — and of an external Agent (its frozen
 * `producer`). Else nothing is done (thrown: the transaction rolls back): a ticket naming the Agent's own conversation for a visitor's run
 * would plan the owner's private history and pass admission's checks of the Agent.
 */
function ticketIsRow(run: RunTicket, agent: Pick<AgentRow, "id" | "ownerId">, row: RunIdentity): void {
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
const interruptionEnd = (state: Pick<RunState, "interrupted" | "social">): RunEnd =>
  state.interrupted === "access_ended" && !state.social ? { status: "cancelled" } : { status: "cancelled", error: state.interrupted! };

/**
 * An automatic retry that would START more than `AUTO_RETRY_WINDOW_MS` after its original call was made (held back by
 * admission, or queued while the service was down): it is not started — it ends as the ordinary failure, which the owner
 * may retry and the members see as 暂时无法回复; never passing, so nothing tries it again.
 */
const RETRY_TOO_LATE: RunEnd = UNAVAILABLE;

/** One line per automatic retry made, run, or given up (README "Metrics in the log"): counts only, never what was said. */
function countRetry(log: Partial<Pick<FastifyBaseLogger, "info">>, retried: AutoRetry): void {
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
const quietGreeting = (end: RunEnd, state: Pick<RunState, "greets" | "confirms" | "triggered_by">, agent: { persona: string } | null): RunEnd =>
  (((state.greets && !setUp(agent)) || state.confirms) && end.status === "failed") || quietTimed(end, state) ? { status: "cancelled" } : end;

/**
 * A timer's reply its owner's points could not pay (agents/timers): nothing is shown in the room — no failure, no 重试 — and the timer
 * remembers that its moment did not run for want of points (its list says so: `missedForPoints`). Its next moment comes as usual.
 */
const quietTimed = (end: RunEnd, state: Pick<RunState, "triggered_by">): boolean => state.triggered_by === "timed" && end.status === "failed" && end.error === "no_quota";

/**
 * Whether a greeting starts the set-up (no persona yet): its failure IS shown (owner, 2026-12-04) — the person who just pressed 创建 is
 * never left with nothing: the chat's ordinary failed-reply state, which says that any message starts the set-up. A hello (a persona
 * given) that fails stays quiet (`quietGreeting`): nothing was promised beyond the page's line, which simply goes away. Its Agent not
 * known: quiet.
 */
const setUp = (agent: { persona: string } | null): boolean => agent !== null && agent.persona === "";

/** A new Agent's first reply in its own conversation whose owner gave it a persona at creation: a hello (`helloLine`), not the set-up. */
const isHello = (state: Pick<RunState, "greets">, agent: { persona: string }, place: string): boolean => state.greets && place === "own" && agent.persona !== "";


/**
 * A run's in-process flags, from its claim until it has finished. A delta waiting to be delivered keeps the flags it
 * was emitted under, so once `silenced` it stays dropped, however late the hub gets to it — also after `finish` has
 * forgotten the run.
 */
interface RunFlags {
  choice?: Choice;
  pollPoint?: number;
  /** A reply a timer made (agents/timers): the fact it was made from, for its last turn and its post's mark. */
  timed?: Timed;
  /** The timers this reply's `timer` calls set or changed: its post carries them, and the line goes under it. */
  timers?: string[];
  /** Only for an ordinary answer to a person or a turn kept by an Agent room. The last
   * round and the actual post supply the remaining two facts. None goes in diagnostics. */
  ending?: {
    tools: string[];
    owner: string;
    affordable: () => Promise<boolean>;
    used?: readonly string[];
    card: boolean;
    /** A held answer has already had its one check, even when that timed out. */
    held?: { checking?: AbortController; followUp?: string; unkeptAction?: string; stoppedAtPost?: true };
    posted?: { text: string; seq: number };
    room?: number;
    keeper?: Promise<void>;
  };
  /** Only the first usable answer retires the announcement's private mark. A failed write
   * can be repeated at settlement without ever calling the tool twice. */
  following?: { result(): Promise<void>; pending: boolean };
  /** Set even for an empty read. Replanning history or retrying the window must not move the cutoff mid-run. */
  recent?: string;
  /** Private facts given to this reply, independently of replay. An offer alone or an empty tail gives it none. */
  activityMaterial?: boolean;
  /** The last plan we made, even if admission ended the reply. A stale plan is discarded with its record. */
  diagnostics?: RunDiagnostics;
  /** The optional reads failed in an earlier transaction of this plan. */
  skipSummary?: boolean;
  /** Undefined until this reply has had its one chance. Kept across stale plans and a provider's smaller retry. */
  gist?: RunDiagnostics["gist_outcome"];
  tidying?: AbortController;
  /** The price that went with the one invitation in the system text, for the message that carries it. */
  lookOffer?: string;
  /** Its owner asked it to stop, or its Agent's pause, delete or leaving the run's group interrupted it. */
  stop: boolean;
  /** Its Agent's pause, delete or leaving the run's group interrupted it: nothing more of it is pushed. */
  silenced: boolean;
  /**
   * Where it is (`placeOf`, decided at `begin`, once per attempt): anywhere but the Agent's own conversation — a group or a social
   * conversation — none of it is streamed (plan ruling 2): its reply arrives whole, with its message.
   */
  place: Place;
  /**
   * In a group, the run's mark (prompt.ts `newMark`), kept from the moment `begin` hands over the call that carries it:
   * `post` takes this copy, never one the worker could hand it, out of the reply. Null until then, and in the Agent's own
   * conversation. A run this process did not begin has none — after a restart, every run the previous process left
   * running is ended by recovery before the worker starts, its model's output gone with that process, so no such run
   * is ever posted. Never stored, pushed or logged.
   */
  mark: string | null;
  /** What `extend` prices the reply's later calls by, from `begin` once the call is admitted; null until then. */
  money: RunMoney | null;
  /** The model the reply calls, from `begin` once the call is admitted (with `money`); null until then. */
  model: RunModel | null;
  /** What its context left out (context.ts `LoadedContext.leftOut`), from `begin` once the call is admitted; null until then, or none. */
  leftOut: LeftOut | null;
  /**
   * A reply offered tools, from `begin` once the call is admitted: the numbers it gave the model (refs.ts — its context's
   * file labels, then what its tools hand over) and how far its conversation had come when it began (`RunScope.heardTo`).
   * Null for one offered none. Forgotten with the run's flags: no number outlives its reply. A reply offered the web
   * search also keeps the texts of the notes and hearsay it was shown (`shown`: its query guard's, never stored or logged).
   */
  tools: { tapOnly?: boolean; poll?: boolean; ownerSeq?: number; source?: Pick<Choice, "askedId" | "sourceSeq">; refs: RunRefs; heardTo: number; timeZone: string; shown?: readonly string[]; ownerAsked?: boolean; shownFrom: number | null; guard?: ErrandGuard; /** The owner's call (zero for 按档案生成), never stored or logged. */ draw?: { triggerSeq: number; ownerText: string; redraw?: boolean; portrait?: Portrait } } | null;
  /** A social reply: how many notes it was shown (its run's `shown_notes`), from `begin` once the call is admitted; 0 until then, and elsewhere. A count only. */
  shownNotes: number;
  /**
   * Errands (`ask_agent`): how many rounds of the reply have completed, each handing the model its results — of tools run through
   * `tool`, or made by the worker itself (a malformed call's error, a repeat's or a cap's note): a round completes when the worker asks
   * `extend` for the next call (fix round 1, ruling h). An ask is refused `not_now` once it is above 0 (tools/ask.ts); a call in the same
   * round as the ask never counts against it.
   */
  roundsWithResults: number;
  /**
   * Errands (B3; v2 §3.2): the reply's request carried material — a replayed web excerpt, a report as material, or a told passage
   * (`carriedMaterial`) — so its message is stored with `material: true` (messages/model.ts `CONTEXT_ONLY_KEYS`: never on any wire).
   * From `begin` once its context is built; false until then.
   */
  material: boolean;
  /** Errands (B3): the reply is a told one: its told passage (in the system text, never lowered) is material whatever was answered. */
  toldMaterial: boolean;
  /**
   * Errands: the step of the errand the run serves (`agent_runs.errand_step`), from `begin` once its errand admitted it; null until then
   * and for every other run. Such a run posts no acknowledgement (`acknowledge` answers "refused") and streams nothing (`emit`); an
   * `opening` (in its owner's own conversation, B4a) shows no activity either, and its post is `acceptOpening`'s, not a message.
   */
  errand: ErrandStep | null;
  /**
   * Errands (fix round 1, ruling a): the errand the run's row names (`agent_runs.errand_id`, written once with the row), read by the
   * claim that started these flags (`claimNext`'s own statement). Absent when not known (flags of a run this process did not claim):
   * then whoever needs it reads it from the row. An ordinary run is told apart by it without a statement of its own.
   */
  errandId?: string | null;
  /**
   * Errands: the reply called `ask_agent` (`tool`): it may have made an errand that owes its opening here, which its end takes
   * (`takeOwed`, before what waited: T32). No other ordinary run looks at what is owed (ruling a; the sweep heals the rest).
   */
  asked: boolean;
  /**
   * The run's coverage record as `begin` stored it (`agent_runs.attachment_coverage`; design 2026-12-01 §6.3), from its admission;
   * null when none was stored. Finalised with `filesRead` when the reply posts (`posting`).
   */
  coverage: AttachmentCoverage | null;
  /**
   * A run whose record has a file not shown: what its `read_file` calls delivered to the model (`credit`: the characters an answered
   * model call carried, after any cut; tools/file.ts, `RunScope.creditsFiles`), by attachment id; null for every other run (its tools
   * keep nothing).
   */
  filesRead: Map<string, FileReads> | null;
  audioOmitted?: true;
  /** A request of the reply answered without its thinking level (gateway.ts `onEffortLeftOut`): its post says so (`reasoning`). */
  effortLeftOut?: true;
  /** When none of this assignment's recordings fitted, keep why while planning the ordinary request. */
  audioOmissions?: Map<string, CoverageReason>;
  /** Where other people are: the first plan's turn held a recording its kept route would not hear; plan once more on the route that does. */
  audioRoute?: true;
  /** The recordings whose bytes the request carries (`BuiltContext.clips`): written as given (`agent_heard`) when its answer posts. */
  clips?: readonly string[];
  /** A call carrying them has completed: a later round that drops them takes nothing back from what was heard. */
  clipsDelivered?: true;
  /**
   * On its owner's own key: what each call sending them costs at the vendor's list price, by the plan that sends them (a reply
   * that returned to Chat is priced at Chat's). Counted for a reply somebody else caused, by `countClips`.
   */
  clipMicro?: bigint;
  /** Calls carrying the clips that the vendor began (`ModelCall.onAudioSent`), and how many of them are counted already. */
  clipCallsSent?: number;
  clipCallsCounted?: number;
  /** The first characters the context showed of each file whose text it cut (`BuiltContext.shownChars`), counted with `filesRead`. */
  shownChars?: ReadonlyMap<string, number>;
  /**
   * Errands milestone 2, R2 (D6): a lifted step's snapshot — the record of the guard state its input was read with (`basisHash`, also on
   * the run as `errand_basis`), the unreleased items of that state (the guard's and `reveals`' items at the post) and the revision both
   * were read at. From `begin` once admitted; absent for every other run. Never logged.
   */
  step?: StepBasis;
  /**
   * Errands milestone 2 (R4, carried K1; D2, D4): the reply called `consult_owner` and the service answered `noted` (`tool`) — handed to
   * its post's claim (`RoutedPost.consulted`). Absent otherwise. Nothing of what was asked is kept.
   */
  consulted?: true;
  /** B's instruction is private until Y writes its answer through the outward guard. Never keep its text here. */
  answerMarks?: string[];
  /** A delivered report in the system text is material on the plain call too, even if the tool replay was lowered. */
  receivedMaterial?: true;
  /**
   * Pictures in chat (design 2026-12-07 §5): the picture the reply's `generate_image` call stored — its record and its unlinked
   * attachment — which its post carries and captures (`posting` → `postAsAgent`), whatever the reply says. Set by `tool` once the
   * record is `stored`; absent for every other run. Only ids and the file's five wire fields: no prompt, no subject.
   */
  picture?: { recordId: string; attachment: AttachmentRef };
  /** Pictures in chat: what the owner alone is shown, with the reply, of a picture that was not made (tools/image.ts `PictureNote`). */
  pictureNote?: PictureNote;
  /** What this reply's picture tool has already done once (tools/image.ts `DrawScope.once`). */
  pictureOnce?: Set<string>;
  /**
   * Pictures in chat (H-A): how many `generate_image` calls of the reply are running in this process now — one the worker abandoned
   * included, until it settles. Absent: none ever ran.
   */
  drawing?: number;
  /**
   * An Agent can hand over a file (design 2026-12-10; tools/send-file.ts): the files the reply's `send_file` calls stored — unlinked
   * attachments, in the order it wrote them — which its post carries and links (`posting` → `postAsAgent`). `spare`: those stored that
   * the reply had no room for after all. Whatever of either no post linked is retired when the run ends (`retireFiles`). Absent: it
   * wrote none. Only the files' wire fields: never a character of their content.
   */
  files?: AttachmentRef[];
  /** It called `send_file`: a file was being written for it. Ending with nothing of it reaching its owner, it charges nothing (`end`). */
  sendingFile?: true;
  /** Something of it — text, thinking — was streamed to its owner live (`emit`). */
  streamed?: true;
  spareFiles?: AttachmentRef[];
  /**
   * Agent friends (step A §3.1): the run is a turn of a friend chat — the friendship and the revision it was made for (its row's, read
   * once at `begin`), held to at both admissions and at its post (social/friend-chat.ts `friendSpeaks`). Absent for every other run.
   */
  friend?: FriendTurn;
}

/** What a lifted step's input was read with, in ONE snapshot (`stepSnapshot`): its record, the items, the revision. */
interface StepBasis {
  basis: string;
  items: Array<GuardItem & { version: string }>;
  revision: number;
  /**
   * The integrated fix round, D — a PERSON thread's step or supplement: the seq of P's latest tagged reply its input held (0 for none),
   * read in the snapshot that loaded it; written to the run with its admission (`errand_wrote_on`), read by every post of it
   * (person-thread.ts `personReplyNewer`). Absent for an Agent's thread.
   */
  wroteOn?: number;
}

/**
 * Whether a request carried material (errands B3): a told passage (`told`), or among its turns a replayed tool result holding a web
 * excerpt (agents/replay.ts: a recent reply's real result, `excerpts`) or reports (an errand's, `reports`). Read from the turns the
 * request is made of, never from anything a model wrote.
 */
export function carriedMaterial(told: boolean, messages: ReadonlyArray<{ parts: ReadonlyArray<{ type: string; output?: unknown }> }>): boolean {
  if (told) return true;
  const holds = (output: unknown, key: "excerpts" | "reports"): boolean =>
    typeof output === "object" && output !== null && Array.isArray((output as Record<string, unknown>)[key]) && ((output as Record<string, unknown[]>)[key]!.length ?? 0) > 0;
  return messages.some((m) => m.parts.some((p) => p.type === "tool-result" && (holds(p.output, "excerpts") || holds(p.output, "reports"))));
}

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
const KEY_COST_AT_END =
  ", external_cost_micro = coalesce(r.external_cost_micro, case when r.external_launch = 'key' and r.progressed and r.source = 'external' then r.external_budget_micro end)";

function recorded(end: RunEnd, s: { posted: boolean; interrupted: Interruption | null; social: boolean; agent: AgentRow; removed: boolean }): RunEnd {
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
async function runAccess(t: Tx, agent: AgentRow, state: Pick<RunState, "caller_id" | "lane">, config: Pick<Config, "social">): Promise<"ok" | "no_access" | "gone" | "blocked" | "barred"> {
  if (state.caller_id === null || state.caller_id === agent.ownerId || state.lane !== "others") return "no_access";
  return reach(t, state.caller_id, agent.id, "social", config);
}

/**
 * External Agents (S1): what an external run's plan read that its admission step (`DbAgentPort.admitExternalRun`) writes — the last call
 * its assignment covers (`FirstPlan.covers`) and, for a social run, the notes it was shown (`FirstPlan.social`); and what the plan was made
 * for (`basis`, `forOthers`: S1 fix round 1, C2 — admission compares it with the row and the Agent as they are under its locks, as
 * in-site step 3 does, and a plan they no longer agree with is never admitted: `stale`).
 */
export interface ExternalAdmitPlan {
  covers: number;
  social: { shown: readonly ShownNote[]; own?: boolean } | null;
  basis: PlanBasis;
  forOthers: boolean;
}
/**
 * What the admission step did (S1 fix round 2: one atomic step, run in full on every attempt): admitted on `billing` (the run still `queued`,
 * for its offer; a retry by the preparer that admitted it passes every check again and returns the billing its row holds, counted once);
 * ended (`end`, recorded and told — only a row not admitted yet); `stale`: the plan is not the run's any more (a call taken out or made a
 * 留言, the Agent's settings changed) — plan again (`prepareExternalRun` does); `withheld`: this preparer's admitted run refused now — nothing
 * of it may be served, and, admitted, it is not ended here (its deadline's, §2.4, S2's sweep); `taken`: another preparer's (offered, or
 * admitted by another) — nothing done.
 */
export type ExternalAdmitted =
  | { admitted: true; billing: Billing; offered?: unknown }
  | { admitted: false; end: RunEnd }
  | { admitted: false; stale: true }
  | { admitted: false; withheld: RunEnd }
  | { admitted: false; taken: true };
/**
 * External Agents (S1): an external run's plan (`DbAgentPort.planRun`) — what its admission step writes (`admit`), and what its product is
 * served (S2, S5's renderer): the system text, the turns, the run's mark, the whole plan (`loaded`: entries, labels, attachments' identities,
 * summary) and what `buildContext` made of it (`context`: the attachments it inlined and offered), where the run is (`place`) and whether
 * its owner's own reply may be offered `ask_agent` (`mayAsk`, design §4.4: decided at preparation) — or how it ended at its plan (`end`,
 * recorded and announced).
 */
export type ExternalPlanned =
  | {
      planned: true;
      admit: ExternalAdmitPlan;
      system: string;
      messages: BuiltContext["messages"];
      mark: string | null;
      loaded: LoadedContext;
      context: BuiltContext;
      place: Place;
      mayAsk: boolean;
      groupLook?: true;
    }
  | { planned: false; end: RunEnd }
  | { planned: false; withheld: RunEnd }
  | { planned: false; taken: true };
/**
 * An external run planned and admitted (`prepareExternalRun`), or how it ended (recorded and announced), or — nothing served — withheld
 * (this preparer's admitted run, refused now) or taken (another preparer's). `offered`: what the caller's `offer` made of the admitted plan in
 * the admission's own transaction (S2's hub: its offer), null without one.
 */
export type ExternalPrepared<O = null> =
  | { prepared: true; plan: Extract<ExternalPlanned, { planned: true }>; billing: Billing; offered: O | null }
  | { prepared: false; end: RunEnd }
  | { prepared: false; withheld: RunEnd }
  | { prepared: false; taken: true };

/**
 * (S2, carried K1) What the caller of `prepareExternalRun` does with an ADMITTED plan, in the admission step's own transaction, under its
 * locks (the run's conversation, the Agent's row, its standing `for share`, the errand's row, the run's row; the owner's account taken by
 * admission): S2's hub makes its offer here — so nothing of a run leaves the service but through an offer made in the transaction that
 * admitted the very plan offered. Its result is `ExternalPrepared.offered`.
 */
export type ExternalOffer<O> = (
  t: Tx,
  admitted: { plan: Extract<ExternalPlanned, { planned: true }>; billing: Billing; standing: ExternalStanding; agent: AgentRow; asks: readonly Ask[] },
) => Promise<O>;
/**
 * External Agents (S1, design §3.2): what the plan reads of the model it is planned for — its room (`contextTokens`), its output limit
 * (`call.maxOutputTokens`) and whether it is shown images and PDFs (`vision`, `pdf`). A site model (`Resolved`) and an external Agent's
 * product profile (agents/external/profile.ts `ExternalProfile`) both are.
 */
export interface Plannable {
  contextTokens: number;
  vision: boolean;
  pdf: boolean;
  call: { maxOutputTokens: number };
}
/**
 * Where `planIn` (and an errand's `openingPlan` and `reportPlan`) reads its model: `resolve` it (null: none — `model_gone`), its learned
 * ratio and that ratio's key, and whether it may be offered tools.
 */
interface PlanSource<M extends Plannable> {
  /** In-site only. A lifted step or a friend turn resolves its own model through the same windows. */
  windows?: Pick<ReplyWindows, "start">;
  resolve(t: Tx, agent: AgentRow & WithStanding, level: AgentRow["reasoning"], hasAudio?: () => Promise<boolean>, viaChat?: boolean): Promise<M | null>;
  ratio(t: Tx, m: M): Promise<{ key: string; ratio: number }>;
  tools(m: M): boolean;
}
/**
 * An external run's plan source: its product's profile, at ratio 1 (nothing is learned of a model the site cannot see), offered no tools.
 * An Agent that cannot reply (`canReply`, §2.2: not bound — its connection revoked, or no `external_agents` row) has none: as an in-site
 * Agent without a model, its run ends `model_gone` (S1 fix round 1, C3).
 */
const profileSource = (profile: ExternalProfile): PlanSource<ExternalProfile> => ({
  resolve: async (_t, agent) => (canReply(agent) ? profile : null),
  ratio: async () => ({ key: "", ratio: 1 }),
  tools: () => false,
});
/**
 * The plan's model as context.ts `loadContext` types it (`Pick<Resolved, …"call">`): it reads only `call.maxOutputTokens` of the call
 * (written need, S1: narrow that parameter to `Plannable` and drop this).
 */
const asPlanned = (m: Plannable): Pick<Resolved, "contextTokens" | "vision" | "call"> => m as unknown as Pick<Resolved, "contextTokens" | "vision" | "call">;

/** What `begin`'s first step plans (`beginOnce`; an errand's opening: `openingPlan`), for its third to admit. */
interface FirstPlan {
  continuedSeq?: number;
  recent?: string;
  lookOffer?: string;
  portrait?: Portrait;
  /** What the plan was made for (its calls left, the Agent's settings): step 3 admits it only for the same. */
  basis: PlanBasis;
  resolved: ResolvedRun;
  loaded: LoadedContext;
  covers: number;
  key: string;
  ratio: number;
  offer: Offer | null;
  /** The final offer alone cannot say whether the plan had to give up tools to make room for the newest message. */
  removed?: RemovedTools;
  reserved: number;
  withoutTools: SystemText | null;
  /**
   * (`guard`, R6 (D11): X's errand run's own guard items for its web search — `tools/web/tool.ts` `ErrandGuard`; absent elsewhere.)
   * (`timeZone`, task TZ: the zone of the person the run answers, `hearerOf` — its tools' dates are in it, as its "now" is.)
   */
  tools: { tapOnly?: boolean; poll?: boolean; ownerSeq?: number; source?: Pick<Choice, "askedId" | "sourceSeq">; refs: RunRefs; heardTo: number; timeZone: string; shown?: readonly string[]; ownerAsked?: boolean; guard?: ErrandGuard } | null;
  told: boolean;
  /** A reply somebody other than its owner caused: made at the Agent's level for such replies. */
  forOthers: boolean;
  /** A social run: the notes it was shown, to be written to the run with its admission (B7c); a run of the owner's own conversation: the new notes it carried (T0.2). */
  social: { shown: readonly ShownNote[]; own?: boolean } | null;
  /** Whether the reply may be offered `ask_agent` (`mayAsk`), as decided at preparation (an external run's is served to S2, §4.4). */
  mayAsk: boolean;
  /** Milestone 2, R2: a lifted step's snapshot (`StepBasis`), written to the run with its admission (`errand_basis`). */
  step?: StepBasis;
  /** Only a group prompt that carried the look needs to check its readers again when the answer arrives. */
  groupLook?: true;
  /** Agent friends: a friend chat's turn (`friendPlan`): its friendship, read again at admission. */
  friend?: FriendTurn;
  /** Only an Agent group answering this speaker's own owner. The keeper and the model level stay the group's. */
  ownerGroup?: boolean;
}

/** A refused first request leaves the admission in place. Nothing rendered for it is a source
 * of history. A smaller window stays on its route. A recording may return only to the Chat
 * address and key generation it just left, with Chat's own window and offer. */
interface PlanRetry {
  prepared: Prepared;
  basis: PlanBasis;
  covers: number;
  target: { smaller: ResolvedRun } | { keptChat: string; keyStamp: string };
  deadline: number;
  tidyMs: number;
}

/**
 * Milestone 2, R2 (D5, D6): what `begin`'s first transaction decided for a lifted step under the run's locks — the model and its terms,
 * the offer — for its input to be read in ONE snapshot after it (`stepSnapshot`), never under those locks on a second connection.
 */
interface StepPending {
  basis: PlanBasis;
  resolved: ResolvedRun;
  key: string;
  ratio: number;
  covers: number;
  offer: Offer | null;
  errandId: string;
  revision: number;
  conversationId: string;
  /** X (its name and persona are read again in the snapshot, with the input: fix round 1, finding 5). */
  agent: AgentRow;
  /** R6 (D11): the errand's four names as it froze them (084's columns; none before they are written), for the web search's guard. */
  names: readonly string[];
  /**
   * Milestone 2, R7 (D7): the run is X's EXTENSION at revision R + 1 — `revision` is then R, what everything is read at (`loadExtension`),
   * the guard state too. Absent: a step.
   */
  extension?: true;
  /** P4 (N7): an errand to a PERSON — its thread is its tagged messages, its system text the person one. Absent: an Agent's, unchanged. */
  person?: true;
  /** Task TZ: the zone its "now" and its tools' dates are told in (`hearerOf`: a person errand's recipient's, else its owner's). */
  timeZone: string;
}

/**
 * Whose local time a run is told (task TZ; the owner's decision of 2026-12-07): the person it is ANSWERING, by its row alone. A reply: its
 * caller (`caller_id`, decided once as its call was accepted — its owner in the owner's own conversation, the person in a social
 * conversation, in a group the person behind the call it answers); a reply with nobody's call (proactive, or relayed from one): its owner.
 * An errand's turn X writes to the other side (`opening`, `step`, `extension`): to a PERSON, that person's; to an Agent, the asking owner's
 * (the whole Agent↔Agent conversation is in the asker's day, as Y's `answer` — its caller — is). A `report`: its own owner's (each side
 * reports to its own). One zone a run: everything it is told of "now" and every date its tools give are in it.
 */
export function hearerOf(
  ownerId: string,
  state: { caller_id: string | null; errand_step: ErrandStep | null },
  errand: Pick<ErrandRow, "ownerId" | "targetOwnerId" | "targetKind"> | null,
): string {
  const step = state.errand_step;
  if (errand !== null && (step === "opening" || step === "step" || step === "extension")) return isPerson(errand) ? errand.targetOwnerId : errand.ownerId;
  if (step === "report") return ownerId;
  return state.caller_id ?? ownerId;
}
/** The first step's plan for a model of kind `M` (`planIn`): a site model's is `FirstPlan`. */
type FirstPlanOf<M extends Plannable> = Omit<FirstPlan, "resolved"> & { resolved: M };

/**
 * What a transaction did of errands, for after commit (`DbAgentPort.afterErrand`): `errandId` the errand an ending ended (`ended`, what
 * `endErrand` ended: runs cancelled, runs marked, idle pairs), and a run queued (owed or requeued; its own errand is
 * `queued.errand.errandId`).
 */
interface ErrandNext {
  errandId: string | null;
  queued?: QueuedTurn | null;
  ended?: EndedRuns | null;
  /** R4, carried K4: the thread finished at a fuse here (admission, a run's end) — its counts, logged after commit (`errand_thread_turns`). */
  thread?: ThreadTurns;
}

/** Whether `err` is a seam's "not built" (seams.ts `errandsNotBuilt`). */
const isNotBuilt = (err: unknown): boolean => err instanceof Error && err.message === "errands: not built";

/**
 * Milestone 2 (R4, carried K1; D4): B's `asks_you` line for Y's post that consults B, in the post's transaction — linked to that message's
 * S seq (`n`). The store checks the run that wrote it (another errand can share S) and raises B's card in the same transaction.
 */
async function asksYouLine(t: Tx, errandId: string, seq: number): Promise<void> {
  await addAsksYou(t, errandId, seq);
}

/**
 * Errands (plan B2b), in the transaction that wrote run `run`'s end (its row no longer active; `recordIn`, `recoverRun`), under its
 * conversation's row, its Agent's and its errand's: a run that serves an errand goes to the engine (`runEnded`: requeued once, the
 * errand ended at once for money, a pause, a delete or a missing model, then what is owed); any other run, while errands are on, gives
 * way to what an errand owes of its Agent there (`takeOwed`) — BEFORE what waited behind it (`takeDeferred`, T32): the owner asked for
 * it — but only when its caller found something owed there (`owes`: the asking reply, `lockOwedHere`; recovery; any other reply whose
 * end's own statement said an opening is owed here, `OWED_HERE`, fix round 2 ruling 5 — `takeOwed` takes it `skip locked`, never
 * waiting): no other ordinary run's end makes a statement for errands (fix round 1, ruling a). A run whose row names an errand it is no party to (neither
 * its initiator nor its target) is no errand's run here: it can change no errand (ruling e). Null when nothing was done.
 */
async function errandAfterEnd(
  t: Tx,
  config: Pick<Config, "errands" | "social">,
  run: Pick<RunTicket, "id" | "agentId" | "conversationId">,
  state: Pick<RunState, "errand_id" | "errand_step" | "errand_report" | "errand_turn" | "errand_revision" | "errand_thread_seq">,
  errand: ErrandRow | null,
  end: RunEnd,
  owes: boolean,
  built?: Built,
): Promise<ErrandNext | null> {
  const side = errand === null ? null : run.agentId === errand.initiatorId ? "initiator" : run.agentId === errand.targetId ? "target" : null;
  // The clamp every queue below is held to (S0b fix round 2, item C): this port's `built` and `ERRANDS.turnsPerSide` (basis.ts
  // `queueClamp`) — the engine's requeue and owed run as the direct queue.
  const clamp = queueClamp(config.errands.turnsPerSide, built, config.errands.lifetimeHours);
  if (state.errand_id !== null && errand !== null && state.errand_step !== null && side !== null) {
    // A report run is recognised by what it durably wrote (fix round 1, ruling f; the store's `reportWritten`, Step 0 fix round 3): its
    // report's row stands — a restart between that row's commit and the run's end (no message is a report's post) leaves it `done` to the
    // engine, never run or numbered twice.
    const wrote = end.status !== "done" && state.errand_step === "report" && state.errand_report !== null && (await reportWritten(t, run.id));
    const ran: RunErrand = {
      errandId: errand.id,
      step: state.errand_step,
      report: state.errand_report,
      side,
      turn: state.errand_turn,
      revision: state.errand_revision,
      threadSeq: state.errand_thread_seq === null ? null : Number(state.errand_thread_seq),
    };
    // Milestone 2, R2 (D6): X's lifted step whose post found its basis moved (marked `notes_changed`: the record of the snapshot its input
    // was read in is not the state at the post, or the text was not the one checked) regenerates ONCE from the new state, free — its turn
    // owed again (`requeueOnce` free: the thread's one retry untouched), while its turn is still due. The second such end of the same turn
    // is a lost turn: milestone 1's rules below (the sweep's one retry, then `unavailable (lost)`).
    // Fix round 1, finding 7: counted PER ATTEMPT (§5: a lost step retried "with its regeneration") — the turn's step runs in order, the
    // unbroken run of `notes_changed` ends that closes with this one: odd, this run began its attempt (free regeneration); even, it was that
    // attempt's regeneration (a lost turn). So a retry after a lost turn has its own regeneration, and its second difference is lost.
    if (
      reportsBuilt(built) &&
      state.errand_step === "step" &&
      side === "initiator" &&
      end.status === "cancelled" &&
      end.error === "notes_changed" &&
      errand.state === "open" &&
      errand.nextSide === "initiator"
    ) {
      const ends = await t.query<{ error: string | null }>(
        "select error from agent_runs where errand_id = $1 and errand_step = 'step' and errand_turn = $2 and status not in ('queued', 'running') order by created_at desc, id desc",
        [errand.id, state.errand_turn],
      );
      const chain = ends.rows.findIndex((r) => r.error !== "notes_changed");
      const moved = chain === -1 ? ends.rows.length : chain;
      if (moved % 2 === 1) {
        const again = await requeueOnce(t, errand.id, "initiator", "step", { ...clamp, free: true });
        return again === "deferred" || again === "spent" ? null : { errandId: errand.id, queued: again };
      }
      // P4 (N7; the brief's item 4): on a PERSON thread the second miss posts nothing and leaves the step OWED — never a lost turn, never
      // queued here. It cannot loop: a regeneration is made only on an odd chain (above), and nothing here queues a run; the owed step is
      // taken again by what takes any owed row — P's next tagged reply, the sweep's pass, any run of X's in S ending — and that run's own
      // misses are counted from its turn's chain again (one more free regeneration, then owed again). ONELIFE-4: that next attempt is
      // paid for here — what P wrote during this regeneration is P's next step, counted (`personStepLeft`).
      if (isPerson(errand)) {
        await owe(t, errand.id, "initiator", "step", { keep: true, ...clamp });
        return personStepLeft(t, config, run.id, errand, built);
      }
    }
    // R7x, finding 2 (D6): X's extension whose post found its basis moved (errands/extension.ts `acceptExtension`: the record of the snapshot
    // its input was read in is not revision R's state under the post's locks) — regenerated EXACTLY as a step's above: counted per attempt
    // over the extension's runs at its revision, odd → owed again free (`recoverExtension` free: its one retry untouched) and queued; even →
    // the engine's rules (`runEnded`: the one retry, then lost).
    if (
      extensionsBuilt(built) &&
      state.errand_step === "extension" &&
      side === "initiator" &&
      end.status === "cancelled" &&
      end.error === "notes_changed" &&
      errand.state === "open" &&
      errand.conversationId !== null
    ) {
      const ends = await t.query<{ error: string | null }>(
        "select error from agent_runs where errand_id = $1 and errand_step = 'extension' and errand_revision = $2 and status not in ('queued', 'running') order by created_at desc, id desc",
        [errand.id, state.errand_revision],
      );
      const chain = ends.rows.findIndex((r) => r.error !== "notes_changed");
      const moved = chain === -1 ? ends.rows.length : chain;
      if (moved % 2 === 1) {
        if ((await recoverExtension(t, errand, built!, { free: true })) !== "restored") return null;
        const again = await takeOwed(t, { agentId: errand.initiatorId, conversationId: errand.conversationId }, clamp);
        return again === null ? null : { errandId: errand.id, queued: again };
      }
      // The integrated fix round, D: on a PERSON thread the second miss leaves the supplement OWED (free: its retry untouched) and queues
      // nothing — as a person step's (above): P's next reply or the sweep takes it; never the engine's lost ending for a thread P moves.
      if (isPerson(errand)) {
        await recoverExtension(t, errand, built!, { free: true });
        return null;
      }
    }
    // ONELIFE-4: X's step on a PERSON card that posted — P's reply that came after its post (the run still `running`, so its step was owed
    // uncounted) is P's next step: counted here, before the end below takes it (`personStepLeft`; at the cap the card closes instead).
    if (reportsBuilt(built) && state.errand_step === "step" && side === "initiator" && end.status === "done" && isPerson(errand) && errand.state === "open") {
      const closed = await personStepLeft(t, config, run.id, errand, built);
      if (closed !== null) return closed;
    }
    // Milestone 2 (R1, R5; D12): X's final and late reports — and across owners, Y's — go by obligation once built (engine.ts
    // `reportEnded`: the next page, a refusal recorded, a retry per obligation); everything else, and everything clamped, by milestone 1's `runEnded`.
    const byObligation =
      reportsBuilt(built) &&
      state.errand_step === "report" &&
      (state.errand_report === "final" || state.errand_report === "late") &&
      (side === "initiator" || (side === "target" && errand.ownerId !== errand.targetOwnerId));
    const r = byObligation
      ? await reportEnded(t, { ...ran, id: run.id, report: state.errand_report as "final" | "late", side }, wrote ? { status: "done" } : end, clamp, config)
      : reportsBuilt(built)
        ? await runEnded(t, { ...ran, id: run.id }, wrote ? { status: "done" } : end, clamp, config)
        : await runEnded(t, ran, wrote ? { status: "done" } : end, clamp);
    // Fix round 4, items 4 and 5; R5 (D12): X's (or lifted cross-owner Y's) final or late report that did all it was for (its row, or
    // nothing new) — what of the thread it left unread is owed as a late report, under the cap (`oweUnread`).
    if ((wrote || end.status === "done") && state.errand_step === "report" && state.errand_report !== "interim" && (side === "initiator" || byObligation)) {
      const more = await oweUnread(t, errand.id, run.id, config, clamp, side);
      if (r.queued === null && more !== null) r.queued = more;
    }
    return r.queued === null && r.ended === null && !(byObligation && !wrote && end.status !== "done") ? null : { errandId: errand.id, ...r };
  }
  if (!owes || !config.errands.enabled) return null;
  // (The clamp, S0b: a turn or an extension not built yet stays owed — `takeOwed` with this port's `built`.)
  const owed = await takeOwed(t, { agentId: run.agentId, conversationId: run.conversationId }, clamp);
  return owed === null ? null : { errandId: null, queued: owed };
}

/**
 * ONELIFE-4 (hardening before the trial, money; design 2026-12-08-person-card-one-life.md §3: "one step per counted reply, plus one free
 * regeneration when P writes again while X writes"): the step a reply of P's left owed WHILE X's step run `runId` was running — counted
 * nothing then (person-thread.ts `personSend`: that run was to answer it, or be regenerated free) — settled at that run's end, under its
 * locks (S → X → the errand), once no free regeneration will take it: the run's post stood, or the run WAS the regeneration (an even
 * chain). A tagged reply of P's newer than what the run was written on (`personReplyNewer`) is P's next step: `target_turns` and
 * `target_fuse` + 1, as P's reply would have counted with no run of X's active — at the cap the card closes `fuse_turns` here
 * (`closePerson`), X answering nothing (as P's cap-making reply closes it). No newer reply (a regeneration refused for A's supplement
 * alone: A's own act) → nothing counted. Only on a card R-open finds open (`personOpen`): a card halted or due to close is closed by its
 * own ending, which runs nothing more. What the close did (for after commit), or null.
 */
async function personStepLeft(t: Tx, config: Pick<Config, "errands" | "social">, runId: string, errand: ErrandRow, built: Built | undefined): Promise<ErrandNext | null> {
  const owed = await t.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [errand.id]);
  if ((owed.rowCount ?? 0) === 0 || !(await personReplyNewer(t, runId, errand))) return null;
  const e = await lockErrand(t, errand.id);
  if (e === null || (await personOpen(t, e, Date.now(), { config })) !== "ok") return null;
  const counted = await t.query<{ fuse: number }>(
    "update errands set target_turns = target_turns + 1, target_fuse = target_fuse + 1 where id = $1 and state = 'open' returning target_fuse as fuse",
    [e.id],
  );
  const fuse = counted.rows[0]?.fuse;
  if (fuse === undefined || fuse < config.errands.turnsPerSide) return null;
  const closed = await closePerson(t, (await lockErrand(t, e.id))!, { reason: "expired", fuse: "turns", line: "fuse_turns" }, built ? { built } : {});
  return closed === null ? null : { errandId: e.id, ended: closed.ended, queued: closed.queued };
}

/**
 * The errand `errandId` names (a run's `errand_id`), its row locked (`lockErrand`); null for none. A caller that does not know it
 * (`undefined`) reads it from run `runId`'s row first, unlocked: it is written once, as the run's row is made, and never changes.
 */
async function lockErrandOf(t: Tx, runId: string, errandId?: string | null): Promise<ErrandRow | null> {
  const id = errandId !== undefined ? errandId : ((await t.query<{ errand_id: string | null }>("select errand_id from agent_runs where id = $1", [runId])).rows[0]?.errand_id ?? null);
  return id === null ? null : lockErrand(t, id);
}

/**
 * Errands (B2b, fix round 1 ruling g): the errands that owe Agent `agentId` a run in conversation `conversationId` — its opening (or its
 * rewrite) in its owner's own conversation, or anything owed in a thread there — locked in id order BEFORE the run's row (the lock order:
 * the errand before the run, L2, and before the account settlement takes), so that `takeOwed` at the end finds them held by this
 * transaction, never skipped as locked by another nor taken after the account. Whether there is any.
 */
/**
 * Errands (fix round 2, ruling 5): a column of the end's own `update agent_runs as r … returning` — whether an opening (or its rewrite) is
 * owed of the run's Agent in the run's conversation, A's own (084: an `errand_owed` row; at milestone 1 an initiator owes one thing at a
 * time, so it is what it owes). Read only while errands are on.
 */
const OWED_HERE =
  "exists (select 1 from errands e join errand_owed o on o.errand_id = e.id and o.side = 'initiator' and o.kind in ('opening', 'rewrite') where e.own_conversation_id = r.conversation_id and e.initiator_id = r.agent_id) as owes_here";
/**
 * The integrated fix round, E (review 13 = P3's finding 9): once errands to a person are built, `OWED_HERE` also learns whether an errand
 * to a PERSON owes its Agent's step in THIS conversation (S: P's tagged reply came while the Agent was busy there) — so the end of ANY run
 * of the Agent in S, an ordinary visitor reply too, takes that step next (`errandAfterEnd` → `takeOwed`), before the calls waiting behind
 * it (`takeDeferred`), as an owed opening is taken in A's own conversation. Not built: `OWED_HERE` exactly.
 */
const owedHereSql = (built?: Built): string =>
  toPersonBuilt(built)
    ? OWED_HERE.replace(
        " as owes_here",
        ` or exists (select 1 from errands e join errand_owed o on o.errand_id = e.id and o.side = 'initiator' and o.kind = 'step'
                      where e.conversation_id = r.conversation_id and e.initiator_id = r.agent_id and e.state = 'open' and ${personSql("e")}) as owes_here`,
      )
    : OWED_HERE;

async function lockOwedHere(t: Tx, agentId: string, conversationId: string): Promise<boolean> {
  const { rowCount } = await t.query(
    `select e.id from errands e
      where (e.initiator_id = $1 and ${owedSql("initiator")} is not null and (e.own_conversation_id = $2 or e.conversation_id = $2))
         or (e.target_id = $1 and ${owedSql("target")} is not null and e.conversation_id = $2)
      order by e.id for update`,
    [agentId, conversationId],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Milestone 2 (R1, D12; fix round 2, finding 10): once reports go by obligation, a run of errand `errandId` in conversation `conversationId`
 * may — at its admission (an answer refused for its asker's or its owner's number, a final refused for its owner's points), at its end or at
 * its recovery — end its errand or record a refusal, and then owe X's final and take what X owes there (engine.ts `oweFinals`,
 * `reportEnded` → `takeOwed`), whose candidates are any errand of S that owes either Agent anything, X's as initiator AND as target (S is
 * the pair's one conversation: every errand there is between these two Agents). So every errand lock that needs is taken HERE, in ONE
 * statement in id order — the run's own errand and every errand of S that owes something — after the conversation's and the Agent's rows
 * and BEFORE the run's row and the account (basis.ts's order: … → the errand → runs → accounts); `takeOwed` then finds them held, never
 * one taken after the account. A run outside its errand's S (an opening, in A's own conversation) locks its errand alone here. Clamped:
 * nothing (milestone 1's statements and locks).
 */
async function lockThreadOf(t: Tx, conversationId: string, errandId: string | null | undefined, built?: Built): Promise<void> {
  if (!reportsBuilt(built) || errandId === null || errandId === undefined) return;
  // (R1S S5: and, for a run in its owner's own conversation — an opening, whose end and recovery take what X owes THERE: another errand's
  // opening or rewrite — every errand owing X something there, `own_conversation_id`. Without it, recovery took that errand's row after the
  // account.)
  await t.query(
    `select e.id from errands e
      where e.id = $2 or (e.conversation_id = $1 and (${owedSql("initiator")} is not null or ${owedSql("target")} is not null))
         or (e.own_conversation_id = $1 and ${owedSql("initiator")} is not null)
      order by e.id for update`,
    [conversationId, errandId],
  );
}

/**
 * Errands (fix round 1, ruling d): the claim at begin as one statement on run `$1`'s row and errand `$2`'s (both locked by the caller):
 * the run's own tuple against the errand as it is — an `opening` in the errand's own conversation of a `drafting` errand, of the errand's
 * revision, its notes pass done for it; a `step` / `answer` in S of an `open` errand whose `next_side` is the run's, its turn that side's
 * count + 1, its revision the errand's; an `extension` in S of an `open` errand, its revision the errand's + 1; a `report` in S, the
 * errand in a state its kind runs in (`interim`: open; `final`, `late`: open or done). At begin's first step (`$3` true) it records the
 * thread position it read; afterwards (`$3` false) a turn must still be at that position. One row: admitted.
 * The clamp (milestone 2, S0b; errands/basis.ts): a `step` or `answer` only at a turn ≤ `$4` (`effectiveTurns`: 1 until steps are built),
 * an `extension` only while `$5` (`extensionsBuilt`: false until it is built).
 * Milestone 2 (R1, D12; fix round 1, finding 11): once reports go by obligation (engine.ts `reportsBuilt`), `ADMITTED_BY_OBLIGATION`:
 * X's `final` of an `ended` errand too — the one owed at the endpoint the ending froze (`covers_seq` = `end_seq`: engine.ts `oweFinals`).
 * Clamped, this statement exactly as milestone 1 sent it (five bindings): an ended errand admits no report.
 */
const admittedSql = (report: string): string => `
  update agent_runs r set errand_thread_seq = case when $3::boolean and r.errand_step <> 'report' then e.thread_seq else r.errand_thread_seq end
    from errands e
   where r.id = $1 and e.id = $2 and r.errand_id = e.id
     and case r.errand_step
           when 'opening' then e.state = 'drafting' and r.conversation_id = e.own_conversation_id
                               and r.errand_revision = e.revision and e.notes_revision >= r.errand_revision
           when 'step' then e.state = 'open' and r.conversation_id = e.conversation_id and e.next_side = 'initiator'
                            and r.errand_turn = e.initiator_turns + 1 and r.errand_turn <= $4::int and r.errand_revision = e.revision
           when 'answer' then e.state = 'open' and r.conversation_id = e.conversation_id and e.next_side = 'target'
                              and r.errand_turn = e.target_turns + 1 and r.errand_turn <= $4::int and r.errand_revision = e.revision
           when 'extension' then $5::boolean and e.state = 'open' and r.conversation_id = e.conversation_id and r.errand_revision = e.revision + 1
           when 'report' then r.conversation_id = e.conversation_id and ${report}
           else false
         end
     and ($3::boolean or r.errand_step not in ('step', 'answer') or r.errand_thread_seq = e.thread_seq)`;
const ADMITTED = admittedSql(`r.agent_id = e.initiator_id
                              and (e.state = 'open' or (e.state = 'done' and r.errand_report in ('final', 'late')))`);
// (Fix round 2, finding 2; R5, D12: X's final on `done`/`ended` at `end_seq` and X's interim/late; across owners, Y's final on `done`/`ended`
// at `end_seq` and Y's late on `done` only — never on `open`, never late on `ended`, never on a same-owner thread.)
const ADMITTED_BY_OBLIGATION = admittedSql(`((r.agent_id = e.initiator_id
                              and (e.state = 'open'
                                   or (e.state = 'done' and (r.errand_report = 'late' or (r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                                   or (e.state = 'ended' and r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                             or (r.agent_id = e.target_id and e.state = 'open' and e.target_consults > 0 and r.errand_report = 'interim')
                             or (r.agent_id = e.target_id and e.owner_id <> e.target_owner_id
                              and ((e.state = 'done' and (r.errand_report = 'late' or (r.errand_report = 'final' and r.covers_seq = e.end_seq)))
                                   or (e.state = 'ended' and r.errand_report = 'final' and r.covers_seq = e.end_seq))))`);

/**
 * Errands (plan B2a; the claim at begin, T14): whether a run that serves an errand (`errand_id`) may begin — exactly the turn its
 * errand (`e`, locked) is at, and nothing else:
 * - `opening`: in the errand's own conversation, the errand `drafting`, the Agent its initiator, its notes pass done for the run's
 *   revision (`notes_revision ≥ errand_revision`);
 * - `step` (the initiator's) / `answer` (the target's): `open`, in S, the run's side the errand's `next_side`, its turn that side's
 *   count + 1;
 * - `extension`: `open`, in S, its initiator, its revision the errand's + 1;
 * - `report`: `open` or `done`, in S, its initiator (at M1 only X reports: fix round 4, item 2; lifted R5: across owners Y's final on
 *   `done`/`ended` and late on `done` too);
 * - always: its caller the errand's owner, its lane the one the errand gives (`own`; `others` for the target's side across owners) — except
 *   B's press of 「让 {Y} 总结一下」 (R5, D12: target `final` across owners, caller B, lane `own`).
 * The run's own tuple is never changed to fit: a run keeps the revision it was queued for (`takeOwed`), and what the errand must be for
 * it is ONE statement on the two locked rows (`ADMITTED`, fix round 1 ruling d), which at begin's first step (`read`) also records the
 * thread position it read, and at its admission (`read` false) holds a turn to that position too.
 * "no_access" for any of that; then "switch" when either switch is off (`ERRANDS.enabled`, `SOCIAL.enabled`) — or `ERRANDS.crossOwner`
 * for a cross-owner errand's run other than X's own reports (`crossSwitchOff`) —, and, once S exists,
 * "reach" when `reach(initiator, target, 'social')` is not `ok`. "ok" otherwise.
 */
async function errandAccess(
  t: Tx,
  config: Pick<Config, "errands" | "social">,
  run: RunTicket,
  state: Pick<RunState, "caller_id" | "lane" | "errand_step" | "errand_report">,
  e: ErrandRow | null,
  read: boolean,
  built?: Built,
): Promise<"ok" | "no_access" | "switch" | "reach"> {
  if (e === null) return "no_access";
  const side = run.agentId === e.initiatorId ? "initiator" : run.agentId === e.targetId ? "target" : null;
  const lifted = reportsBuilt(built);
  const step = state.errand_step;
  // Milestone 2 (R5, D12): B's press of 「让 {Y} 总结一下」 runs Y's final as B's own run (lane `own`, caller B), across owners only.
  const targetPress =
    lifted &&
    side === "target" &&
    step === "report" &&
    state.errand_report === "final" &&
    e.targetOwnerId !== e.ownerId &&
    state.caller_id === e.targetOwnerId &&
    state.lane === "own";
  if (side === null || (!targetPress && state.caller_id !== e.ownerId)) return "no_access";
  if (!targetPress && state.lane !== (side === "target" && e.targetOwnerId !== e.ownerId ? "others" : "own")) return "no_access";
  // Fix round 4, item 2: at M1 only the initiator reports (Y's end report is B9y, M2) — lifted (R5), cross-owner target `final` and `late`
  // are admitted too.
  const targetReport = lifted && side === "target" && step === "report" &&
    (state.errand_report === "interim" ? e.targetConsults > 0 : e.targetOwnerId !== e.ownerId);
  const sideOf: Readonly<Record<ErrandStep, "initiator" | "target" | null>> = { opening: "initiator", extension: "initiator", step: "initiator", answer: "target", report: "initiator" };
  if (step === null || !(step in sideOf) || (!targetReport && sideOf[step] !== null && sideOf[step] !== side)) return "no_access";
  const admitted = await t.query(lifted ? ADMITTED_BY_OBLIGATION : ADMITTED, [run.id, e.id, read, effectiveTurns(config.errands.turnsPerSide, built), extensionsBuilt(built)]);
  if ((admitted.rowCount ?? 0) === 0) return "no_access";
  if (!config.errands.enabled || !config.social.enabled || crossSwitchOff(config, e, side, step)) return "switch";
  // (F1 fix round 1, item 7: an answer errand's way, errands/ground.ts `errandReach`.)
  // (The integrated fix round, F: X's final of an errand to a PERSON goes to A alone — it needs no way to P, whatever `personReach` says now.)
  if (e.conversationId !== null && !personFinal(e, side, step, state.errand_report) && (await errandReach(t, e, config)) !== "ok") return "reach";
  return "ok";
}

/**
 * The sequences a plan effectively pins/answers (matching context.ts `callsSeen`: `origin_seq` for an origin-only run, `call_seqs` when
 * present, else `[covers_seq]` when `call_seqs` is null). Used by external admission (K2) so a null `call_seqs` still authorises its
 * `covers_seq` against runnable asks.
 */
function effectivePlannedSeqs(state: Pick<RunState, "call_seqs" | "covers_seq" | "origin_seq">): string[] {
  if (originOnly(state)) return state.origin_seq !== null ? [state.origin_seq] : [];
  if (state.call_seqs !== null) return state.call_seqs;
  return state.covers_seq !== null ? [state.covers_seq] : [];
}

/**
 * (S2 fix round 1, K1) When `dropRefusedCalls` removes a blocked/refused caller's sequences from an external run's `call_seqs`, those
 * sequences leave `external_run_asks` (`leaveAsks`: never a 留言, never offered again, never restored). Only active ask rows are left.
 */
async function leaveDroppedAsks(t: Tx, runId: string, before: readonly string[], kept: readonly string[] | null): Promise<void> {
  const keptSet = new Set((kept ?? []).map(String));
  const dropped = new Set(before.map(String).filter((s) => !keptSet.has(s)));
  if (dropped.size === 0) return;
  const active = (await asksOf(t, [runId])).get(runId) ?? [];
  const toLeave = active.filter((a) => dropped.has(String(a.seq))).map((a) => a.seq);
  if (toLeave.length > 0) await leaveAsks(t, runId, toLeave);
}

/**
 * The integrated fix round, F (review 15): X's (the initiator's) final report of an errand to a PERSON — written to A only, after a decline,
 * an expiry, an unreachable ending or a settling; nothing of it reaches P, so P's way (`personReach`) is not asked of it.
 */
const personFinal = (e: ErrandRow, side: "initiator" | "target" | null, step: ErrandStep | null, report: ReportKind | null): boolean =>
  isPerson(e) && side === "initiator" && step === "report" && report === "final";

/**
 * Errands milestone 2, R6 fix round 1 (finding 1; D11): the texts A's card lists for errand `errandId` at `revision` (errands/deliver.ts
 * `cardNotesOf`'s rule: an `errand_notes` row at the revision or below that travels — `use`, `typed`, `named`, `said` — whose note is still
 * that version, and out of the vault unless A typed, named or said it), whatever X may read now: what X's query guard holds besides X's
 * input. Read on the caller's snapshot; nothing logged.
 */
async function cardNoteTexts(q: Pick<Tx, "query">, errandId: string, revision: number): Promise<string[]> {
  const { rows } = await q.query<{ text: string }>(
    `select n.text
       from errand_notes en
       join errands e on e.id = en.errand_id
       join lateral (
         select o.vault, o.text, ${exactTs("o.updated_at")} as version from owner_notes o where en.note_kind = 'owner' and o.id = en.note_id and o.owner_id = e.owner_id
         union all
         select g.vault, g.text, ${exactTs("g.updated_at")} as version from agent_notes g where en.note_kind = 'self' and g.id = en.note_id and g.agent_id = e.initiator_id
       ) n on true
      where en.errand_id = $1 and en.revision <= $2 and en.how in ('use', 'typed', 'named', 'said')
        and n.version = en.note_version and (not n.vault or en.how in ('typed', 'named', 'said'))
      order by en.revision, en.note_kind, en.note_id`,
    [errandId, revision],
  );
  return rows.map((r) => r.text);
}

/**
 * Errands (plan B1): whether a run may be offered `ask_agent` — its Agent's own conversation, lane `own`, called by its owner's own
 * message (`triggered_by` `human`, at least one call: never a greeting, a reply nobody asked for or an origin run), serving no errand,
 * with both switches on (`ERRANDS.enabled`, `SOCIAL.enabled`) and `ERRANDS.onlyOwners` empty or listing its owner. Anything else is
 * offered exactly what it was before errands.
 */
function mayAsk(
  config: Pick<Config, "errands" | "social">,
  agent: Pick<AgentRow, "ownerId">,
  place: Place,
  state: Pick<RunState, "lane" | "triggered_by" | "call_seqs" | "greets" | "confirms" | "errand_id">,
): boolean {
  if (!config.errands.enabled || !config.social.enabled) return false;
  if (!ownerMayErrand(config.errands.onlyOwners, agent.ownerId)) return false;
  return place === "own" && state.lane === "own" && state.triggered_by === "human" && (state.call_seqs?.length ?? 0) > 0 && !state.greets && !state.confirms && state.errand_id === null;
}

/** How many external runs' judgements `questionOnce` keeps at most: a memory bound, never a rule anybody meets (a run's lasts minutes). */
const JUDGED_KEPT = 1_000;

/**
 * `AgentPort` over the database, the hub and the event registries: the one place the reply worker's work turns into
 * SQL. Besides the port it offers the routes what they need to reach a run in flight: `announce`, `requestStop`,
 * `interruptRuns` (called after their transactions commit, before they answer).
 */
export class DbAgentPort implements AgentPort {
  /**
   * The flags of the runs this process is working on, by id: made when a run is claimed (or first flagged), forgotten
   * once it has finished. They live in this process only, like the worker: a new start begins with none, and a run left
   * `running` by the previous one is recovered (`recoverRuns`) before anything could flag it.
   */
  private readonly flags = new Map<string, RunFlags>();
  private readonly checks = new Set<Promise<void>>();
  /** (Review BLOCK 3) Each external run's one judgement of its question, by run id (`questionOnce`). */
  private readonly judgedQuestions = new Map<string, { text: string; held: Promise<{ checked?: string } | "refused"> }>();

  async idleChecks(): Promise<void> {
    while (this.checks.size) await Promise.allSettled([...this.checks]);
  }
  // Admission can put a reply back in the queue after it paid for its summary. Carry only that outcome between
  // attempts, never the old attempt's stop, files or plan. A cancellation instead of a claim ends it too. As with
  // diagnostics, a restart can lose the observation: the durable guard against paying twice is the queue's own mark.
  private readonly heldGists = new Map<string, NonNullable<RunDiagnostics["gist_outcome"]>>();
  private readonly windows = new ReplyWindows();
  /**
   * 备注名, slice 2: whether `contact_remarks` is there (principals/remarks.ts `remarksThere`), asked ONCE when the app is ready
   * (app.ts) — so that no reply asks. False until then, and on a schema before migration 123: a reply is then told no 备注名.
   */
  remarksOn = false;
  /**
   * (S1 fix round 2, I3) This port's identity as a PREPARER of external runs (`agent_runs.prepared_by`), when its caller names none: a run
   * it admitted is its own to serve, retry or end; another port's is `taken`.
   */
  private readonly preparer = randomUUID();
  private wakeWorker: () => void = () => {};
  /** An in-site run's plan source (`planIn`): its resolved model (`resolveModel`), its learned ratio (`ratioKey`, `readRatio`), `Resolved.tools`. */
  private siteSource(windows: Pick<ReplyWindows, "start">): PlanSource<ResolvedRun> {
    return {
      windows,
      resolve: (t, agent, level, hasAudio, viaChat) => resolveForRun(t, this.deps.config, { ...agent, reasoning: level }, windows, hasAudio, viaChat),
      ratio: async (t, m) => {
        const key = ratioKey(m);
        return { key, ratio: await readRatio(t, key) };
      },
      tools: (m) => m.tools,
    };
  }
  private readonly siteModel = this.siteSource(this.windows);
  /**
   * Pictures in chat (design 2026-12-07 §5, §10): whether the picture ledger is read by this port — a run's end closes its open
   * records, a released run resumes a stored picture. `IMAGES.enabled`; the service's start also sets it when it found records an
   * earlier run with the switch on left open (app.ts), for as long as this process lives. False: no statement of the ledger is made.
   */
  ledger: boolean;

  constructor(private readonly deps: AgentPortDeps) {
    this.ledger = ledgerOn(deps.config);
  }

  /** The clock of automatic retries (`AgentPortDeps.now`). */
  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** Whether a reply here may be offered tools at all, its model aside: `TOOLS.enabled` and a toolbox (`begin`, an errand's opening). */
  private toolsOn(): boolean {
    return this.deps.config.tools.enabled && this.deps.toolbox != null;
  }

  /**
   * Whether a reply of `agent` asked to draw a picture again (重新生成: runs.ts `redrawPicture`, before its run is queued) could draw now,
   * by the reads its offer and its drawing make: the site draws (`toolsOn`, `pictures`: `begin` offers the tool only then), the Agent's
   * model may use tools (`siteModel.tools`, as `begin` asks of it), and the site breaker lets a picture through (as images/pipeline.ts
   * asks before it reserves anything). Null when it could; else why not.
   */
  async drawRefusal(t: Tx, agent: AgentRow & WithStanding): Promise<DrawRefusal | null> {
    const pictures = this.deps.pictures;
    if (pictures == null || !this.toolsOn()) return "pictures_off";
    const resolved = await this.siteModel.resolve(t, agent, agent.reasoning);
    if (resolved === null) return "model_gone";
    if (!this.siteModel.tools(resolved)) return "model_cannot_draw";
    if (!pictures.breaker.allows()) return "pictures_unavailable";
    return null;
  }

  private flagsOf(runId: string): RunFlags {
    let flags = this.flags.get(runId);
    if (!flags) {
      flags = freshFlags();
      this.flags.set(runId, flags);
    }
    return flags;
  }

  /** What to call when a run is queued: the worker's wake-up. */
  onQueued(fn: () => void): void {
    this.wakeWorker = fn;
  }

  /**
   * After the transaction that changed it committed: the run goes to its owner's sockets (the hub reads who that is
   * from the run's row, `Hub.pushRun`); a queued one wakes the worker.
   */
  announce(a: Announced): void {
    if (a.run.status !== "queued") this.heldGists.delete(a.run.id);
    this.deps.realtime.pushRun(a.conversationId, a.run);
    if (a.run.status === "queued") this.wakeWorker();
  }

  /** The owner asked a running run to stop: the attempt this process works on, if any (no flags are made for another). */
  requestStop(runId: string): void {
    const flags = this.flags.get(runId);
    if (flags) {
      flags.stop = true;
      flags.tidying?.abort();
      flags.ending?.held?.checking?.abort();
    }
  }

  /**
   * The stop route's step after its transaction found the run `running` and kept the stop in its row (runs.ts `stopRun`,
   * `stop_asked`): the attempt this process works on stops within 50 ms (`requestStop`). Any later attempt — after its
   * admission held it back, say — ends stopped at its `begin` (`halted` reads the row under the run's lock, which `stopRun`
   * wrote it under, so a run the stop saw running can no longer go back to `queued`).
   */
  stopAsked(runId: string): void {
    this.requestStop(runId);
  }

  /**
   * Runs the Agent's pause or delete (runs.ts `interruptRuns`), or its leaving the run's group (group-leave.ts
   * `endRunsInGroup`), has just marked `interrupted`: their calls are abandoned
   * and, from now on, none of their deltas reaches the owner — not even one already waiting in the hub's queue, also
   * when the hub delivers it after the run has finished.
   */
  interruptRuns(runIds: readonly string[]): void {
    for (const id of runIds) {
      const flags = this.flagsOf(id);
      flags.silenced = true;
      flags.stop = true;
      flags.tidying?.abort();
      flags.ending?.held?.checking?.abort();
    }
  }

  shouldStop(run: RunTicket): boolean {
    return this.flags.get(run.id)?.stop === true;
  }

  /**
   * Ends every queued reply in a social conversation `cancelled`, `access_ended` (the switch is off), and tells each one's owner; and
   * drops every call waiting there (nothing answers an old message when the switch comes back on). One transaction, its run rows locked
   * first in ascending run id (runs.ts `lockActiveRuns`: the one order of every write of several active runs; T2 fix 2, R3), so a
   * disable or an ending of access locking some of the same rows never waits on it in a circle. It needs no Agent's row.
   */
  private async endQueuedSocial(): Promise<void> {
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
                where e.id in (select r.errand_id from agent_runs r join errands x on x.id = r.errand_id
                                where ${queuedSocial} and r.agent_id in (x.initiator_id, x.target_id))
                order by e.id for update of e`,
            )
          ).rows.map((e) => e.id);
      // The run rows first, then the calls waiting behind them (the lock order, as a disable takes them: T2 fix 3, S2).
      const ids = await lockActiveRuns(t, queuedSocial, []);
      const errands: ErrandNext[] = [];
      const settled: string[] = [];
      for (const id of errandIds) {
        // (I3-4, design v3: the cleanup holds errand and run rows, not S's — lifted, an open errand is halted and ended after commit.)
        const ended = await endOrHalt(t, id, "unavailable", { cause: "switch" }, reportsBuilt(this.deps.built));
        if (ended !== null) errands.push({ errandId: id, ended });
        else settled.push(id);
      }
      // Fix round 4, item 6: an errand no longer live (`done`, its thread settled) is not ended — but a queued report of it cancelled here
      // still gets its one outcome: X's `final` the `done` line, its marker cleared (the engine's rule for a report that will not be
      // written, `endCancelled`, as a pause gives it). Read only when such an errand is here: ordinary work pays nothing.
      if (settled.length > 0) {
        // (R1 fix round 2: once reports go by obligation, X's report ticket cancelled here is recorded refused from the run — its id read.)
        const lifted = reportsBuilt(this.deps.built);
        const cancelling = await t.query<CancelledRun>(
          `select ${lifted ? "r.id, " : ""}r.agent_id, r.errand_id, r.errand_step, r.errand_report from agent_runs r where r.id = any($1::uuid[]) and r.errand_id = any($2::uuid[]) and r.status = 'queued'`,
          [ids, settled],
        );
        await endCancelled(t, cancelling.rows, "switch", { withSide: false, ...(lifted ? { built: this.deps.built, lateReports: this.deps.config.errands.lateReports } : {}) });
        for (const id of new Set(cancelling.rows.map((c) => c.errand_id!))) errands.push({ errandId: id });
      }
      // R1S S5: once reports go by obligation, an errand run is cancelled here only when its errand was locked above, BEFORE the run rows —
      // one queued after that look (its errand never locked here) is left queued for the next cleanup or the sweep, never cancelled with
      // its errand's lock taken after the run's. Clamped: the statement as it was.
      const ended = reportsBuilt(this.deps.built)
        ? await t.query<RunRow & { owner_id: string; conversation_id: string }>(
            `update agent_runs r set status = 'cancelled', error = 'access_ended', finished_at = now() where r.id = any($1::uuid[]) and r.status = 'queued'
                and (r.errand_id is null or r.errand_id = any($2::uuid[]))
              returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id`,
            [ids, errandIds],
          )
        : await t.query<RunRow & { owner_id: string; conversation_id: string }>(
            `update agent_runs r set status = 'cancelled', error = 'access_ended', finished_at = now() where r.id = any($1::uuid[]) and r.status = 'queued'
                and ($2::boolean or r.errand_id is null)
              returning ${RUN_COLUMNS}, r.owner_id, r.conversation_id`,
            [ids, withErrands],
          );
      await dropWaiting(t, waitingSocial, []);
      return { rows: ended.rows, errands };
    });
    for (const row of rows) this.announce({ ownerId: row.owner_id, conversationId: row.conversation_id, run: toWireRun(row) });
    for (const next of errands) await this.afterErrand(next);
  }

  /**
   * S0b fix round 2, item A: every queued errand ticket the clamp forbids (`endClampedQueued`) ended before the claim — its end (never a
   * start) told to its owner, what its errand's end did handed to the errands' door, and whom deciding what waited behind it tells, told.
   */
  private async endClampedQueued(): Promise<void> {
    for (const done of await endClampedQueued(this.deps.db, this.deps.config, this.deps.built, this.deps.log)) {
      for (const a of done.runs) this.announce(a);
      await this.afterErrand(done.errand);
      this.actOnTold(done.told);
    }
  }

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
    // Errands milestone 2 (S0b fix round 2, item A): a queued errand ticket the clamp forbids (a turn past `effectiveTurns`, an extension
    // not built: one queued before the clamp existed, or by any other path) is never claimed — never marked started, never told running.
    // It is ended first (`endClampedQueued`), and the claim's own filter passes over one queued after that look. Only while errands are
    // on: with errands off the claim is the statement it was (errands-b-quiet), and a ticket left from before the clamp was ended at
    // start-up (`recoverRuns`).
    const clamp = config.errands.enabled ? clampParams(queueClamp(config.errands.turnsPerSide, this.deps.built)) : null;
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
            and not ${clampForbidsSql("q", "$10::int", "$11::boolean")}` : ""}
          order by q.created_at, q.id
          limit 1
          for update of q skip locked
       )
       update agent_runs as r set status = 'running', started_at = now() from next where r.id = next.id
       returning ${RUN_COLUMNS}, r.agent_id, r.owner_id, r.conversation_id, r.lane, r.held_back_by is not null as again, r.auto_attempt, r.errand_id,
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
      // An automatic retry (runs.ts `scheduleAutoRetry`) is told to its owner alone: the other members of a group, told the
      // Agent is replying, are told nothing more until its answer (the same frames as an answer at the first try).
      this.deps.realtime.pushRunToOwner(run.conversationId, toWireRun(row));
    } else {
      this.deps.log.info({ metric: "run_wait_ms", lane: row.lane, ms: row.wait_ms }, "agent run: claimed");
      this.announce({ ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(row) });
    }
    return run;
  }

  /**
   * Locks the run's conversation row, then the Agent's `agents` row (`lockAgent`), then — a run that serves an errand — the errand's
   * row (`lockErrand`: the lock order, L2: a transaction that holds a run row and will touch an errand took the errand first), then
   * the run's row, and reads them. `errand`: null for a run with none.
   */
  private async lockRun(
    t: Tx,
    run: RunTicket,
    open: "running" | "queued" = "running",
    standing: ((agentId: string) => string) | undefined = (this.deps.config as WithExternal).external?.standingSql,
    withLook = false,
  ): Promise<{ agent: AgentRow & WithStanding; state: RunState & Partial<RunIdentity>; errand: ErrandRow | null }> {
    const agent = await lockAgent(t, run.agentId, run.conversationId, standing);
    await this.lockThread(t, run);
    const errand = await this.errandOf(t, run);
    // A plan reads whether the only human calls were taps. External runs also need their identity for `ticketIsRow`.
    const firstLook = withLook && this.deps.pictures && run.conversationId === agent.conversationId ? firstLookSql : "";
    const state = await t.query<RunState & Partial<RunIdentity>>(
      `select ${RUN_STATE}${withLook ? TAP_ONLY : ""}${withLook ? lookStateSql(socialOnSql(this.deps.config)) : ""}${firstLook}${open === "queued" ? RUN_IDENTITY : ""} from agent_runs where id = $1 for update`,
      [run.id],
    );
    // Ended elsewhere meanwhile (another instance's recovery, or the stale-run sweep): nothing more of it is done here. (An external
    // run's plan, `planRun`, locks it `queued`: the worker never claims it.)
    if (state.rows[0]?.status !== open) throw new RunNotRunning(run.id, state.rows[0]?.status ?? null);
    if (open === "queued") ticketIsRow(run, agent, state.rows[0] as RunIdentity);
    this.sameErrand(run, state.rows[0]);
    return { agent, state: state.rows[0], errand };
  }

  /**
   * The errand run `run` serves, locked (the errand before the run, L2); null for an ordinary run — told apart by what its claim read of
   * its row (`RunFlags.errandId`), so an ordinary run's locks make no statement more than before errands (fix round 1, ruling a). A run
   * this process did not claim has its row read for it.
   */
  private errandOf(t: Tx, run: RunTicket): Promise<ErrandRow | null> {
    return lockErrandOf(t, run.id, this.flags.get(run.id)?.errandId);
  }

  /**
   * Milestone 2 (R1; fix round 2, finding 10): once reports go by obligation, the errand locks an errand run's admission, end or refusal may
   * need (`lockThreadOf`), taken before its errand's own lock is read and before its row — nothing clamped, nothing for an ordinary run.
   */
  private async lockThread(t: Tx, run: RunTicket): Promise<void> {
    if (!reportsBuilt(this.deps.built)) return;
    const known = this.flags.get(run.id)?.errandId;
    const id = known !== undefined ? known : ((await t.query<{ errand_id: string | null }>("select errand_id from agent_runs where id = $1", [run.id])).rows[0]?.errand_id ?? null);
    await lockThreadOf(t, run.conversationId, id, this.deps.built);
  }

  /** The row read under its lock names the errand the claim read (it is written once): anything else is a fault, never acted on. */
  private sameErrand(run: RunTicket, state: Pick<RunState, "errand_id">): void {
    const known = this.flags.get(run.id)?.errandId;
    if (known !== undefined && known !== state.errand_id) throw new Error("agent run: its errand is not the one its claim read");
  }

  /**
   * Under `lockRun`, for a run that serves an errand: null when it may go on (`errandAccess` "ok"; at its begin's first step, `read`,
   * it records the thread position it read — never its revision, which stays the one it was queued for), else how it ends:
   * `access_ended`, nothing read or called. A switch found off ends the errand `unavailable` (`switch`), a `reach` refused ends it
   * `declined`, in this transaction (the run marked `access_ended` first, so that the ending's own mark does not replace it);
   * `ended`: what that ending did, for after commit (`afterErrand`).
   */
  private async errandAdmits(t: Tx, run: RunTicket, state: RunState, errand: ErrandRow | null, read: boolean): Promise<{ end: RunEnd; ended: ErrandNext | null } | null> {
    // One life (§1): work on an OPEN person card in its S (a step, a supplement, an interim) is admitted only while R-open says so — a
    // halted card admits nothing; one due to close (its deadline, P's way, X's side, a switch) is closed here, under the run's locks (S,
    // X, the errand), through `closePerson`. (A final runs on a closed card: never asked.)
    if (errand !== null && isPerson(errand) && errand.state === "open" && errand.conversationId === run.conversationId) {
      // (Its deadline on the database's clock, as the queue's `fuseBlockedSql` and `fuseAtAdmission` below read it: `person_last_at` and
      // `opened_at` are written by it. Hardening, clocks.)
      const open = await personOpen(t, errand, await this.dbClock(t), this.deps);
      if (open !== "ok") {
        await t.query("update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = $1", [run.id]);
        const closed = "close" in open ? await closePerson(t, errand, open.close, this.deps.built ? { built: this.deps.built } : {}) : null;
        this.deps.log.info({ metric: "errand_access_ended", at: "begin", why: "closed" }, "errand run: refused at its begin; the person card is closed");
        return { end: { status: "cancelled", error: "errand_ended" }, ended: closed === null ? null : { errandId: errand.id, ended: closed.ended, queued: closed.queued } };
      }
    }
    const access = await errandAccess(t, this.deps.config, run, state, errand, read, this.deps.built);
    if (access === "ok") return this.fuseAtAdmission(t, run, state, errand);
    if (access === "no_access" || errand === null) return { end: ACCESS_ENDED, ended: null };
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
    // (A refusal by `reach`: the side by whose setting closed the way, integration part 3 item 2, `endClosed`.)
    const closing = closingOf(this.deps.built);
    // (P4, N9: a person errand's way lost ends `unavailable (unreachable)` — `endWayClosed`; an Agent's as before.)
    const ended = access === "switch" ? await endErrand(t, errand.id, "unavailable", { cause: "switch", ...closing }) : await endWayClosed(t, errand, closing.built);
    this.deps.log.info({ metric: "errand_access_ended", at: "begin", why: access }, "errand run: refused at its begin; the errand ended");
    return { end: ACCESS_ENDED, ended: { errandId: errand.id, ended } };
  }

  /**
   * The database's clock now (`clock_timestamp()`, milliseconds), read where it is called — after every lock its caller takes: what an
   * instant the database wrote (`opened_at`, `person_last_at`) is held against at a run's admission, as the queue holds it (hardening:
   * clocks; on Railway the app and Postgres are separate hosts).
   */
  private async dbClock(t: Tx): Promise<number> {
    return (await t.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]!.at.getTime();
  }

  /**
   * Milestone 2 (R4, carried K4; R4 review 4; D3: "no turn is admitted, queued or posted" past the far fuse): under `lockRun`, any lifted
   * COUNTED work (`step`, `answer`, `extension`, or `interim` report — never `final` or `late`) its errand admitted, on a thread past 72
   * hours from `opened_at` (the database's clock, read here after every lock, as the queue reads it) or with either side's counted acts at `turnsPerSide`, starts no paid
   * work: the run is marked `errand_ended` and ends before any call, and the thread settles with that fuse (engine.ts `settleAtPost`: both
   * finals owed, X's queued when X has no run in S); its counts logged after commit. Null: it may go on (clamped, always: milestone 1's
   * admission exactly). An answer already admitted (past this point) runs to its end.
   */
  private async fuseAtAdmission(t: Tx, run: RunTicket, state: RunState, errand: ErrandRow | null): Promise<{ end: RunEnd; ended: ErrandNext | null } | null> {
    if (!reportsBuilt(this.deps.built) || errand === null || errand.state !== "open") return null;
    const counted =
      state.errand_step === "step" ||
      state.errand_step === "answer" ||
      state.errand_step === "extension" ||
      (state.errand_step === "report" && state.errand_report === "interim");
    if (!counted) return null;
    const { config } = this.deps;
    // (The 72 hours on the DATABASE's clock, read here after every lock: `opened_at` is written by it, and the queue decides the same fuse
    // on it — errands/store.ts `fuseBlockedSql`, `clock_timestamp()` — so the two never disagree by the hosts' skew. Hardening, errm2 R4.)
    const fuse = fuseMet(errand, effectiveTurns(config.errands.turnsPerSide, this.deps.built), config.errands.lifetimeHours, await this.dbClock(t));
    if (fuse === null) return null;
    await t.query("update agent_runs set interrupted = coalesce(interrupted, 'errand_ended') where id = $1", [run.id]);
    const settled = await settleAtPost(t, errand, fuse, config, queueClamp(config.errands.turnsPerSide, this.deps.built, config.errands.lifetimeHours));
    this.deps.log.info({ metric: "errand_fuse_admission", fuse }, "errand run: refused at its admission; the thread met its far fuse");
    return { end: { status: "cancelled", error: "errand_ended" }, ended: { errandId: errand.id, queued: settled?.queued ?? null, ...(settled ? { thread: settled.thread } : {}) } };
  }

  /**
   * After a transaction that did something of errands committed (a run's end, `errandAfterEnd`; a refusal at begin or at post that
   * ended its errand): what an ending ended is treated exactly as what any other ending ended (group-leave.ts `announceEnded`) — the
   * running runs' calls abandoned and silenced, each cancelled run announced, then what waits behind the queued ones it cancelled taken
   * (`consumeIdle`) — and the run queued is announced (a run in an own conversation only wakes the worker: nothing of it is pushed to
   * its owner, T39); then both go through the errands' one door (`AfterCommit`, lane A's: deliveries and lines).
   */
  private async afterErrand(next: ErrandNext | null | undefined): Promise<void> {
    if (!next) return;
    if (next.thread) this.threadTurns(next.thread);
    const ended = next.ended ?? null;
    const queued = next.queued ?? null;
    if (ended !== null) {
      this.interruptRuns(ended.running);
      for (const cancelled of ended.cancelled) this.announce(cancelled);
    }
    if (queued !== null) {
      if (queued.errand.own) this.wakeWorker();
      else this.announce(queued);
    }
    if (next.errandId !== null && next.errandId !== queued?.errand.errandId) this.deps.errands?.afterCommit(next.errandId, { ended });
    if (queued !== null) {
      const of = queued.errand.errandId ?? next.errandId;
      if (of !== null) this.deps.errands?.afterCommit(of, { ...(of === next.errandId ? { ended } : {}), queued });
    }
    if (ended?.idle && ended.idle.length > 0) await this.consumeIdle(ended.idle);
  }

  /**
   * Under `lockRun`: how the run ends instead of calling its model — interrupted by its Agent's pause or delete (even if
   * resumed since) or by its leaving the run's group (even if back since), the Agent paused or deleted, or a stop asked
   * for — or null when it may go on.
   */
  private halted(run: RunTicket, agent: AgentRow, state: RunState): RunEnd | null {
    if (state.interrupted) return interruptionEnd(state);
    if (agent.deleted) return { status: "cancelled", error: "agent_deleted" };
    if (agent.paused) return { status: "cancelled", error: "agent_paused" };
    if (state.stop_asked || this.shouldStop(run)) return { status: "stopped" };
    return null;
  }

  /** Whether `state` is an automatic retry past its start bound (`RETRY_TOO_LATE`); counted once it is found so. */
  private tooLate(state: RunState): boolean {
    if (state.auto_attempt === 0 || state.original_at === null) return false;
    if (this.now().getTime() - state.original_at.getTime() <= AUTO_RETRY_WINDOW_MS) return false;
    this.deps.log.info({ metric: "auto_retry_gave_up", why: "window" }, "agent run: an automatic retry came too late to start; it ends as the failure");
    return true;
  }

  /**
   * Three steps, so that no transaction is open while attachments are read:
   *
   * 1. A short transaction under `lockRun`: a run that is `halted` ends here, and so does one in a group its Agent is no
   *    longer a member of (`cancelled`, `agent_removed`) and one whose model does not resolve (`failed`,
   *    `model_gone`). A run in a group is flagged so that none of it is streamed (`emit`). A reply nobody asked
   *    for (lane `proactive`) with a call waiting behind it ends here quietly (`ENDED_QUIETLY`): the moment for an unasked
   *    remark has passed, and its end takes the call (runs.ts `takeDeferred`). A run takes on nothing that came after its row
   *    was made (limits redesign, Part 2: a call meanwhile waits for a reply of its own); its calls are held to the access
   *    decision once more (runs.ts `dropRefusedCalls`), which may take calls out but never changes its lane or caller. What the
   *    model may be shown is read, up to its assignment's last call (`covers_seq`, `ContextRun.upTo`), and so is what its tools
   *    reach (`RunScope.heardTo`): the
   *    system text — its own conversation's (`systemPrompt`, with what the Agent calls its owner), or the group's
   *    (`groupSystemPrompt`, with the group's title, other Agents and roster, `loadGroupScene`; the roster's speakers
   *    are those of what `loadContext` read, `withRoster`; and, last, the pair's rolling summary when it may be shown,
   *    context.ts `loadContext`) — and the conversation (`loadContext`, SQL only; in a group at
   *    most `agentGroupContextTokens` tokens of its latest `GROUP_CONTEXT_MESSAGES` messages, nothing at or before the
   *    run's asker's line (context.ts `askerLine`: the latest joining of its askers — those whose questions it answers,
   *    and everyone it hears from, recorded as its calls were accepted) but the calls it answers
   *    (context.ts `callsSeen`), each of someone else's
   *    labelled with the run's mark, which `loadContext` draws with `deps.drawMark` and the roster carries too; the
   *    port keeps it for `post` once the call is handed over, `RunFlags.mark`). In a group, a run none of whose calls its
   *    Agent can see ends there, before the conversation is read: `cancelled` with no error (`NOTHING_LEFT`). With no owner's message in it (in a group: nobody else's) the run ends without a call:
   *    `cancelled` with no error when everything it was to answer is before a new topic (its owner started over), else
   *    `failed` `busy`; and so does one whose model's context cannot hold the newest such message, or 200 tokens of it,
   *    beside the system text, roster and all (`failed`, `context_too_small`). Everything here is planned at the model's
   *    learned ratio when it is above 1 (metering/tokens.ts `planRatio`; read once, here, for the whole run), with a tenth
   *    of the room kept free (`contextBudget`). The tools the reply is offered are decided here, before the plan: its
   *    toolbox's (`AgentPortDeps.toolbox`; none while `TOOLS.enabled` is false, none for a model that cannot use them —
   *    `Resolved.tools` —, none without a toolbox; a reply offered none is told so in its system text, one offered some
   *    is not), their definitions
   *    (at the plan's ratio) and what providers add around them (`TOOL_PREAMBLE_TOKENS`) reserved in the plan as the
   *    system text is — and, from what that plan gives the conversation, room for what the tools bring back
   *    (`resultReserve`) and the longest last call's line (`finalLineTokens`), reserved with them, so that the conversation is planned
   *    once more; when, with that reservation, the conversation would not get the room a call needs at least (the
   *    `context_too_small` rule), none are offered and the run is planned, and goes on, as one that offers none. The
   *    reservation is a plan only: nothing is held or charged for it (step 3 holds what is sent).
   * 2. No transaction: the attachments' bytes are read and the call's turns assembled (`buildContext`). A send to the
   *    conversation, a pause or a delete meanwhile does not wait for it. No further file is read once the run should
   *    stop (step 3 then ends it); a file that cannot be read is shown by its name; the store failing on two files
   *    before it has served one, or the step taking longer than `agentRunTimeoutMs`, ends the run `failed`, `busy`. When `closing`
   *    aborts (the service is closing) the read is abandoned and `begin` rejects with its reason before step 3: the run
   *    is still `running`, unadmitted, and its caller ends it (the worker: `release`).
   * 3. A short transaction under `lockRun` again: a run `halted` meanwhile ends as in step 1, with no call; when
   *    `closing` has aborted by the time the locks are held, the transaction rolls back and `begin` rejects with its
   *    reason, admitting nothing (as in step 2). Then what its lane is held to is read again: a reply nobody asked for
   *    (`proactive`) meets its owner's switch (runs.ts `refusedAtAdmission`), and admission itself (metering/admit.ts
   *    `admitRun`, under the owner's account lock) refuses a reply for others (lanes `others` and `proactive`) once others'
   *    use of the owner's Agents today has reached the owner's one number (`OthersLimit`: replies settled while it waited
   *    count now). Refused, it ends `cancelled` with no error (`ENDED_QUIETLY`) — no call, nothing held or charged — and
   *    after commit the people the calls it answers are for read why on their messages and the owner is told once a day
   *    (`actOnTold`; a reply nobody asked for tells nobody); its end, in the same transaction, takes what waited behind it.
   *    Before admission the plan is compared with the row and the Agent as they are now (`basisOf`: the calls of its
   *    assignment still to answer, the Agent's model, level and web search): any difference and the plan is stale, nothing
   *    of it sent or held, and `begin` plans again.
   *    Otherwise
   *    the call is admitted holding the most its input can cost: its text at its utf-8 bytes, at most what the model's
   *    context leaves beside the output limit, images and PDFs at their constants (metering/tokens.ts `holdTokens`; no
   *    ratio in it; 402 `no_quota` ends the run failed; a reply whose hold does not fit beside its owner's other running
   *    calls' goes back to `queued`, nothing held, `HELD_BACK`); the estimate itself (a call of text only) and the ratio's key are recorded on
   *    the run for settlement to learn from, and the Agent's read marker moves to what the run covers (announced after
   *    commit). What settlement falls back on when no usage is reported is the estimate with its text corrected by the
   *    model's learned ratio (the one step 1 read). The reasoning level is the Agent's when the model allows it, else `none`.
   *    A reply offered tools (step 1) has their definitions held at their bytes too, and what providers add around them
   *    (`TOOL_PREAMBLE_TOKENS`); no estimate is recorded (such a reply teaches the ratio nothing), and what its later
   *    calls are priced by is kept for `extend` (`RunFlags.money`).
   */
  async begin(run: RunTicket, closing?: AbortSignal): Promise<Prepared | RunEnd> {
    // A plan that the row or the Agent no longer agrees with at admission (step 3: a call taken out of its assignment, or the Agent's
    // model, level or web search changed while its attachments were read) is thrown away whole — no call was made, nothing held — and
    // made again from them as they are. Changes are few (each takes a call out, or is the owner's own edit): after PLANS_AT_MOST plans
    // the run ends as a failure of ours (`BUSY`), retryable, and its end takes what waited behind it.
    for (let plan = 0; plan < PLANS_AT_MOST; plan += 1) {
      const begun = await this.beginOnce(run, closing);
      if (begun !== STALE_PLAN) return begun;
      delete this.flagsOf(run.id).audioOmissions;
    }
    return BUSY;
  }

  /** This attempt put its run back to `queued` (`HELD_BACK`): its owner is told; its flags go, unless a later attempt has its own already. */
  private heldBack(run: RunTicket, queued: Announced, mine: RunFlags): RunEnd {
    this.deps.realtime.pushRunToOwner(run.conversationId, queued.run);
    if (this.flags.get(run.id) === mine) {
      if (mine.gist) this.heldGists.set(run.id, mine.gist);
      this.flags.delete(run.id);
    }
    this.wakeWorker();
    return HELD_BACK;
  }

  private async beginOnce(run: RunTicket, closing?: AbortSignal, retry?: PlanRetry): Promise<Prepared | RunEnd | typeof STALE_PLAN> {
    const { db } = this.deps;
    const now = new Date();
    // This attempt's flags (`claimNext` started them): a later attempt of the same run has flags of its own.
    const mine = this.flagsOf(run.id);
    const base = retry && "smaller" in retry.target ? this.siteSource(this.windows.forRetry(retry.target.smaller)) : this.siteModel;
    // The recording Responses refused goes to Chat on this plan alone: nothing is remembered of that refusal until Chat answers.
    const source: typeof base = retry && "keptChat" in retry.target ? { ...base, resolve: (t, agent, level, hasAudio) => base.resolve(t, agent, level, hasAudio, true) } : base;
    const read = () => db.tx(async (t) => {
      // (The begin's read alone carries the look: `lookStateSql`.)
      const { agent, state, errand } = await this.lockRun(t, run, "running", undefined, true);
      // A claim only takes a place on the worker. Until this read the owner may still stop the
      // announcement and anyone may write, even without calling this Agent. Both writers take
      // the conversation lock we hold. Count from the actual post, not the call it answered or
      // an acknowledgement. Replanning this attempt is no new turn. A run held back and taken
      // again has fresh flags and must still be wanted when it gets its place back.
      if (state.follow_up_of && !mine.following) {
        const current = await t.query(
          `select 1 from agent_runs r join messages m
              on m.conversation_id = r.conversation_id and m.sender_id = r.agent_id and m.client_txn = r.id::text
            where r.id = $1 and r.conversation_id = $2 and r.agent_id = $3 and r.status = 'done' and not r.stop_asked
              and not exists (select 1 from messages later join principals p on p.id = later.sender_id
                               where later.conversation_id = m.conversation_id and later.seq > m.seq
                                 and later.kind in ('text', 'file') and p.kind = 'human')`,
          [state.follow_up_of, run.conversationId, run.agentId],
        );
        if (!current.rowCount) return { end: ENDED_QUIETLY };
        const parent = state.follow_up_of;
        let returned = false;
        mine.following = {
          pending: false,
          async result() {
            if (returned) return;
            returned = true;
            // A lost worker has no settlement of its own. Record the result while we have it,
            // before asking the model for words, even if those words will never be posted.
            this.pending = true;
            try {
              await keptAction(db, parent, run.conversationId, run.agentId);
              this.pending = false;
            } catch {
              // The answer still belongs to the model. The ending retries just this write.
            }
          },
        };
      }

      const plan = await this.planIn(t, run, agent, state, errand, now, source);
      // Check on BOTH reads: the Agent, the provider or the callers can change while a writer
      // runs. The assignment includes the provider and model. A new address or key cannot
      // inherit the recording, nor can a concurrent refresh enlarge a length retry.
      if (retry && "resolved" in plan) {
        if (!sameBasis(retry.basis, plan.basis) || retry.covers !== plan.covers) return { end: BUSY };
        const { target } = retry;
        const { resolved } = plan;
        if ("smaller" in target) {
          if (resolved.providerId !== target.smaller.providerId || routeOf(resolved.call) !== routeOf(target.smaller.call) ||
            resolved.contextTokens > target.smaller.contextTokens) return { end: BUSY };
        } else if (resolved.call.protocol !== "openai_chat" || resolved.call.baseUrl !== target.keptChat ||
          resolved.keyStamp !== target.keyStamp) return { end: BUSY };
      }
      return plan;
    });
    // An optional summary read can leave a PostgreSQL transaction aborted. Leave it entirely, then take
    // the ordinary locks and check access again without those reads. Never swallow a failure of the
    // conversation or membership checks themselves: those decide whether the reply may be sent.
    const preview = () => read().catch((err: unknown) => {
      if (!(err instanceof SummaryReadFailed) || mine.skipSummary) throw err;
      mine.skipSummary = true;
      mine.gist = "failed";
      return read();
    });
    let opened = await preview();
    // Where other people are, a turn that holds a recording this Agent was never given may need the interface that hears it: the
    // plan is made once more there. A reply in a room without one, or on a route that hears already, makes no statement more.
    if ("loaded" in opened && !retry && !mine.audioRoute && !mine.audioOmissions && opened.resolved.hearsElsewhere && opened.loaded.audioSeqs === "turn") {
      const { entries, budget, planRatio } = opened.loaded;
      if (new ContextPlan(entries, budget, planRatio).attachments(false).some(([, a]) => a.audio === true && a.audioHistory === undefined)) {
        mine.audioRoute = true;
        opened = await preview();
      }
    }
    if ("loaded" in opened && await this.tidy(run, mine, opened.loaded, closing, retry)) opened = await preview();
    return this.afterPlan(run, opened, mine, closing, retry);
  }

  private async tidy(run: RunTicket, mine: RunFlags, loaded: LoadedContext, closing?: AbortSignal, retry?: PlanRetry, rendered?: BuiltContext): Promise<boolean> {
    const { memory, log } = this.deps;
    // The writer takes the conversation and Agent locks too. The preview MUST have committed before asking it,
    // and none of the preview's files or estimates may be admitted afterwards. This second reading is part of
    // one plan, not a stale attempt: a change during the call is subject to all the usual access checks.
    if (loaded.history && (loaded.leftOut || rendered) && mine.gist === undefined && !mine.stop && !closing?.aborted) {
      // Start the memory call's ordinary clock here. It includes getting the slot and admission. An abort
      // signal asks the writer to stop, but only racing the work ends our wait if the writer never answers.
      // The first preview ran before the reply clock started. On a refusal it is already
      // running: never wait for a writer past that clock, even if its own would allow it.
      const started = Date.now();
      const limit = this.deps.config.agentRunTimeoutMs;
      const deadline = AbortSignal.timeout(retry ? Math.max(0, Math.min(limit, retry.deadline - started)) : limit);
      const stop = new AbortController();
      mine.tidying = stop;
      const signal = AbortSignal.any(closing ? [stop.signal, deadline, closing] : [stop.signal, deadline]);
      let working: number | null = null;
      const announce = (activity: "gist" | null, gistAt: number | null) => {
        if (mine.place === "own" && !mine.silenced && this.flags.get(run.id) === mine) {
          this.deps.realtime.pushRunToOwner(run.conversationId, { id: run.id, status: "running", retryable: false }, { activity, gistAt });
        }
      };
      try {
        if (rendered && loaded.afterFiles) {
          loaded.leftOut = await untilAborted(loaded.afterFiles(this.deps.db, rendered.stamps.map((s) => s.at)), signal);
        }
        if (!loaded.leftOut || !memory?.tidy) return false;
        // Claim the original reply in a committed statement BEFORE entering the writer. A process can die
        // anywhere after that, including after payment and before there is a result to record. Losing that
        // attempt is safer than buying it twice. A retry may itself be retried: follow the entire chain.
        const claimed = await untilAborted(this.deps.db.query(
          `with recursive chain as (
             select id, retry_of from agent_runs where id = $1 and status = 'running'
             union
             select r.id, r.retry_of from agent_runs r join chain c on r.id = c.retry_of
           )
           update agent_runs set gist_attempted = true
            where id = (select id from chain where retry_of is null) and not gist_attempted`,
          [run.id],
        ), signal);
        if (claimed.rowCount !== 1 || signal.aborted) {
          mine.gist = null;
          return false;
        }
        mine.gist = await untilAborted(memory.tidy(run.agentId, run.conversationId, loaded.leftOut.to, signal, (upto) => {
          if (signal.aborted) return;
          working = upto;
          announce("gist", upto);
        }, loaded.history.lower), signal);
      } catch {
        mine.gist = deadline.aborted ? "timeout" : "failed";
        log.warn({ code: "summary_failed" }, "the reply continues with the earlier summary");
      } finally {
        delete mine.tidying;
        if (retry) {
          // Only this optional wait is outside the reply's allowance. A writer can return
          // after the clock ran out but before its timer fired. Even then, read the plan
          // without a gist: a late write is for a future reply, never a reason to lose this one.
          const ended = Date.now();
          retry.tidyMs += Math.max(0, ended - started);
          if (ended >= retry.deadline || deadline.aborted) {
            mine.gist = "timeout";
            mine.skipSummary = true;
          }
        }
        // The writer reports the place of the bounded window it actually claimed. Only a committed write
        // settles the line there. A failed attempt removes the provisional line and leaves any old one alone.
        if (working !== null) {
          try {
            announce(null, mine.gist === "made" ? working : null);
          } catch {
            log.warn({ code: "summary_notice_failed" }, "the reply continues without the divider");
          }
        }
      }
      closing?.throwIfAborted();
      return true;
    }
    return false;
  }

  /**
   * `begin`'s first step under `lockRun` (`beginOnce`), and an external run's plan (`planRun`): THE plan, reading the model it is planned
   * for through `source` alone (`PlanSource`: an in-site run's resolved model, `siteModel`; an external run's product profile,
   * `profileSource`, at ratio 1, offered no tools). In-site it makes the statements it always made, in the same order (`siteModel` is
   * `resolveModel`, `ratioKey` and `readRatio`, `Resolved.tools`). `open`: the status a run it ends here is ended from (`endHere`).
   * `given` (S2, carried K4): the flags object the plan writes where the run is — an external plan's own, never put in this process's map
   * (so no cleanup can forget another's); in-site, none: the run's flags in the map, as always.
   */
  private async planIn<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow & WithStanding,
    state: RunState,
    errand: ErrandRow | null,
    now: Date,
    source: PlanSource<M>,
    open: "running" | "queued" = "running",
    given?: RunFlags,
  ): Promise<{ end: RunEnd; recordedEnd?: Recorded | null; errandEnded?: ErrandNext | null } | FirstPlanOf<M> | { pending: StepPending }> {
    const { config, log } = this.deps;
    const flagsOf = (): RunFlags => given ?? this.flagsOf(run.id);
    // A lifted step (milestone 2: `stepPlan`, `stepSnapshot`) is an in-site run's alone — its input is read on a site model's terms. An
    // external run's step is planned by the social arm, as before steps were built (catch-up merge, 2026-12-07: see the lane's report).
    const windows = source.windows;
    const inSite = windows !== undefined;
    {
      const halted = this.halted(run, agent, state);
      if (halted) return { end: halted };
      if (state.tap_only && config.chatChoices !== "on") return { end: ENDED_QUIETLY };
      // Where the run is, read once for this attempt: the Agent's own conversation (no query), a group, or a social conversation. Not
      // own: nothing of the reply is streamed (`emit`), and it has a mark and labels. Every arm below that is not for the own
      // conversation names its place: nothing a place does not name is done for it (a social run never takes a group arm).
      const place: Place = run.conversationId === agent.conversationId ? "own" : await placeOf(t, run.conversationId, agent);
      const group = place === "group";
      const social = place === "social";
      const away = place !== "own";
      if (away) flagsOf().place = place;
      // Whether this is an external Agent's connection check (pairing.ts: one `owner_test` row at seq 0), read once, when first needed.
      let testTurn: boolean | undefined;
      const isTest = async (): Promise<boolean> => (testTurn ??= !inSite && place === "own" && (await isTestTurn(t, run.id)));
      // Task TZ: the ONE zone this run is told "now" in, and its tools give dates in — the person it answers (`hearerOf`), read once here:
      // from the run's state read when that is its caller (or its owner), else (an errand's turn to a person) with one read of its own.
      const hearer = hearerOf(agent.ownerId, state, errand);
      let zone = hearer === (state.caller_id ?? agent.ownerId) ? (ianaZone(state.hearer_zone) ?? UNKNOWN_ZONE) : await personZone(t, hearer);
      // A run that serves an errand: exactly the turn its errand is at (`errandAccess`, wherever it is), recording what it read; anything
      // else ends it before any call, unread. A social run otherwise: its one visitor may still reach the Agent (`runAccess`).
      if (state.errand_id !== null) {
        const refused = await this.errandAdmits(t, run, state, errand, true);
        if (refused) return { end: refused.end, errandEnded: refused.ended };
        flagsOf().errand = state.errand_step;
        // An errand's opening (B4a): a run of its own kind in the owner's own conversation, its request `loadOpening`'s alone.
        if (state.errand_step === "opening") return this.openingPlan(t, run, agent, state, errand!, now, zone, source);
        // An Agent's report (B9): a run of its own kind in S, for its owner alone, its request `loadReport`'s alone.
        if (state.errand_step === "report") return this.reportPlan(t, run, agent, state, errand!, now, zone, source);
        // Milestone 2, R2 (D5, D6): X's step once steps are built — a run of its own kind in S, its request `loadStep`'s alone, read
        // after this transaction in one snapshot with the guard state (`stepSnapshot`). Clamped: the social arm below, as at milestone 1.
        if (inSite && state.errand_step === "step" && reportsBuilt(this.deps.built)) return this.stepPlan(t, run, agent, state, errand!, false, zone, windows);
        // Milestone 2, R7 (D7): X's extension once extensions are built (admission refuses it before) — a run of its own kind in S, its
        // request `loadExtension`'s alone (revision R and its own instruction), read after this transaction in one snapshot as a step's is.
        if (inSite && state.errand_step === "extension" && extensionsBuilt(this.deps.built)) return this.stepPlan(t, run, agent, state, errand!, true, zone, windows);
      } else if (inSite && keeperTurn(state)) {
        // A turn of a friend chat or an Agent group belongs to its keeper even if its owner is paying for
        // tools. The speaker never gets the visitor plan or access to private notes.
        // (In-site only — `inSite`: M is the site's own resolution here. An external Agent has no friend chat, `EXTERNAL_FRIEND_CHAT`: a
        // run of that shape on one falls to `runAccess` below, which refuses it.)
        return (await this.friendPlan(t, run, agent, state, now, zone, windows)) as { end: RunEnd } | FirstPlanOf<M>;
      } else if (social && (await runAccess(t, agent, state, this.deps.config)) !== "ok") return { end: ACCESS_ENDED };
      // In a group: the Agent must still be a member there (nothing else may have marked the run yet); the same in a social conversation.
      // (With its current stay there, which its notes keep to: `notesFor` `stay`.)
      const groupScene = group ? await loadGroupScene(t, agent, run.conversationId) : null;
      // A reply a timer made (agents/timers): the fact it was made from, read for it alone (one statement, no other run pays it). It answers
      // no call: none is dropped, and an empty assignment is no reason to end it.
      const timed = state.triggered_by === "timed" ? await timedOfRun(t, run.id) : null;
      if (timed !== null) flagsOf().timed = timed;
      if (group && groupScene === null) return { end: REMOVED };
      const scene = groupScene?.scene ?? null;
      const socialScene = social ? await loadSocialScene(t, agent, run.conversationId) : null;
      if (social && socialScene === null) return { end: REMOVED };
      // A block made since a call, either way, between the Agent's owner and whoever made it, or a limit's refusal of a call since
      // (C-b): that call is dropped, as it would be refused now (runs.ts `dropRefusedCalls`, every lane, every group run: one of the
      // owner's own may carry a call relayed by someone else's Agent); with no call left the reply ends quietly. Its lane and caller
      // stay as they were made. Not asked (no query) in the Agent's own conversation, where every call is its owner's and nobody has a
      // block with themselves — nor for a reply `告诉他们` queued (`told`): it is its owner's own tell and answers nobody's call (what it
      // covers is merely the group's latest message then, anyone's).
      let follow = false;
      if (group && !state.told && !originOnly(state) && timed === null) {
        const before = open === "queued" ? effectivePlannedSeqs(state) : null;
        const kept = await dropRefusedCalls(t, run.id, config.proactive.followAt !== null);
        if (kept === null) return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, BLOCKED_SINCE, open) };
        if (before !== null && kept.call_seqs !== undefined) await leaveDroppedAsks(t, run.id, before, kept.call_seqs);
        const { answers, follow: recognised, ...left } = kept;
        follow = recognised === true;
        Object.assign(state, left);
        // Task TZ: a group reply is told the clock of the person behind the latest call it answers (`answers`, read with its calls) — the
        // caller's, as a rule (no read more); not when the owner's 重试 made a member's call the owner's own reply (its lane and caller).
        if (answers !== null && answers !== hearer) zone = await personZone(t, answers);
      }
      // A reply somebody other than its owner caused: every social run (its caller is never the owner: `runAccess`), and any other run
      // not in lane `own` (fixed as its row was made). Decided here by the place, so no social run is the owner's own whatever its row
      // says. It is made as the owner's own reply is — the model's output limit, context, wallet holds and tool rounds alike, nothing
      // cut for cost — at the Agent's level for such replies (`othersReasoning`, or `proactiveReasoning` for one nobody asked for); its
      // rounds are held to its owner's number for others' use besides (`extend`).
      const forOthers = social || state.lane !== "own";
      // A reply `告诉他们` queued (Task 8): what its whisper found elsewhere, read now as its owner may read it now
      // (Redesign D: a hit she can no longer read is left out), shown to it as material in its system text
      // (tools/elsewhere.ts `toldPassage`); it answers no call, and is offered no tools. Its whisper gone (deleted 30 days
      // after it was made), no longer one it may tell (declined, expired: whispers/store.ts `mayTell`) or no hit left to
      // read: there is nothing to tell.
      const told = group ? await toldHits(t, run.id, { timeZone: zone, elsewhereTtlHours: config.whispers.elsewhereTtlHours }) : null;
      if (told !== null && told.length === 0) return { end: NOTHING_LEFT };
      // A reply nobody asked for with a call waiting behind it: no unasked remark now. Its end takes the call, in the call's identity.
      if (state.lane === "proactive" && (await t.query("select 1 from deferred_calls where agent_id = $1 and conversation_id = $2 limit 1", [run.agentId, run.conversationId])).rowCount !== 0) {
        return { end: ENDED_QUIETLY };
      }
      // An automatic retry whose assignment was answered meanwhile — an attempt of its own chain posted its reply — has nothing left
      // to answer: it ends quietly, with no call. (Assignments are disjoint: no other run answers its calls.)
      if (state.retry_of !== null && (await answeredSince(t, run, state.retry_of))) return { end: ENDED_QUIETLY };
      // An automatic retry starts within ten minutes of its original call, or not at all (the bound is on starting).
      if (this.tooLate(state)) return { end: RETRY_TOO_LATE };

      // As for recent activity, "own" alone can mean a group or an errand. Only the actual
      // owner's addressed messages can change this request. Look at the links, never a quoted
      // file, an earlier turn or an upload still waiting to be sent. The resolver asks only
      // where the two routes differ. The bytes and whether they fit wait for buildContext.
      const choices = config.chatChoices === "on" && !social && errand === null;
      const human = choices && state.triggered_by === "human" && !state.greets && !state.confirms && !state.told && !originOnly(state);
      const evidence = human ? await choiceCalls(t, run.id) : [];
      const ownerInstruction = !choices || evidence.some(c => c.owner && c.seq === c.callSeq);
      const ownerCall = evidence.find(c => c.owner);
      const continued = evidence.find(c => c.seq !== c.callSeq);
      const activity = ownerInstruction && ownerTurn(inSite, place, agent.ownerId, state);
      // One fact decides that a recording was already heard (`agent_heard`): the route never goes to Responses for it again.
      // Where other people are no statement is spent asking: the first plan shows whether its turn holds a recording
      // (`DbAgentPort.beginOnce`), and only then is this reply planned once more on the route that hears it (`audioRoute`).
      const hasAudio = async () => (await t.query(
        `select 1 from messages m ${VISIBLE_JOIN}
           join attachments a on a.message_id = m.id and a.conversation_id = m.conversation_id
          where m.conversation_id = $2 and m.seq = any($3::bigint[]) and m.sender_id = $4 and a.mime like 'audio/%'
            and not exists (select 1 from agent_heard h where h.agent_id = $1 and h.attachment_id = a.id) limit 1`,
        [agent.id, run.conversationId, state.call_seqs, agent.ownerId],
      )).rowCount === 1;
      const asked = flagsOf().audioOmissions ? undefined : activity ? hasAudio : flagsOf().audioRoute ? async () => true : undefined;
      let resolved;
      try {
        resolved = await source.resolve(t, agent, levelOf(agent, state.lane, forOthers), asked);
      } catch (err) {
        if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
        if (!(err instanceof KeyUnreadableError)) throw err;
        // As a key the provider refused: its owner must save it again. Not retryable as it is.
        log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
        return { end: KEY_UNREADABLE };
      }
      if (!resolved) return { end: MODEL_GONE };
      // Whether its name part alone, typed, calls it there (mentions.ts `namePartCalls`: how a send would read it — no
      // message is read): then the system text names both ways it is called. Not for a reply nobody asked for, whose text
      // says nobody called it.
      // A reply nobody asked for, or its owner's 重试 of one (an origin run, agents/origin.ts): told nobody called it.
      const unasked = state.lane === "proactive" || originOnly(state);
      const bare = group && !unasked && (await namePartCalls(t, run.conversationId, agent.namePart, agent.id)) ? agent.namePart : null;
      // The model's learned ratio, read once for the run: the context is planned at it when it is above 1 (`planRatio`),
      // and step 3 corrects by it the input estimate settlement falls back on (never the hold).
      const { key, ratio } = await source.ratio(t, resolved);
      const planned = planRatio(ratio);


      // What its assignment covers: its last call. Nothing after it is shown, nor reached by its tools — a call meanwhile waits for
      // a reply of its own (a greeting's and a told reply's too: they answer no call).
      const covers = Number(state.covers_seq ?? 0);
      // 备注名, slice 2: in the Agent's own conversation the same statement also reads whom the names its owner gave people mean, for
      // the ones its owner's latest messages hold (`remarksSaidSql`) — a column, never a statement more; elsewhere, and on a schema
      // without the table (`remarksOn`), the statement is what it was.
      const remarks = this.remarksOn && place === "own";
      const readRecent = activity && flagsOf().recent === undefined;
      const column = readRecent ? (remarks ? recentSql("$4", "$2") : recentSql("$2", "$3")) : "";
      const owner = await t.query<{
        display_name: string;
        remarked?: Array<{ remark: string; name: string; handle: string }>;
        recent?: RecentActivity;
      }>(
        `select display_name${remarks ? `, ${remarksSaidSql()} as remarked` : ""}${column} from principals where id = $1`,
        [agent.ownerId, ...(remarks ? [run.conversationId, covers] : []), ...(readRecent ? (remarks ? [agent.id] : [agent.id, run.conversationId]) : [])],
      );
      if (readRecent) {
        const budget = Math.min(900, Math.floor(resolved.contextTokens / (12 * planned)));
        flagsOf().recent = await recentActivity(t, agent, owner.rows[0]!.recent!, config.errands.enabled, budget);
      }
      const recent = activity ? flagsOf().recent ?? "" : "";
      const displayName = owner.rows[0]!.display_name;
      // What its Agent may be shown of its memory here (`notesFor`'s rules), read once with the rest, under the same locks.
      // An onboarding run (its own conversation, no persona yet) is shown none (`systemPrompt`), so none is read.
      // At most `MEMORY.passageShare` of the model's context goes to it: over that entries are left out (`fitNotes`).
      // A social run reads its place's notes (`loadNotes`, social: what a group is shown, minus hearsay and the origin exception; ring 1b),
      // never a group's. A group's keeps to its asker's line (`askerLine`, read here once for the whole run: the context below keeps to it
      // too): what was said at or before it is not shown in the notes either, unless the asker is not later than the Agent (`notesFor`,
      // with the Agent's stay read with the scene).
      const line = group ? await askerLine(t, run.id) : 0;
      // How the owner likes to be spoken to goes with a reply to them alone: never with an external Agent's connection check, which
      // answers no word of theirs (`isTest`, read once and only when it matters).
      const found =
        place === "own" && agent.persona === ""
          ? null
          : await loadNotes(
              t,
              agent,
              place === "own"
                ? { place: "own", manners: config.memory.learn.manner === "on" && !(await isTest()) ? config.memory.learn.mannerAt : null }
                : group
                  ? { place: "group", conversationId: run.conversationId, line, stay: groupScene?.stay }
                  : { place: "social" },
            );
      const notes = found === null ? NO_NOTES : fitNotes(found, place, zone, displayName, passageBudget(resolved.contextTokens, resolved.call.maxOutputTokens, config.memory.passageShare), planned).notes;
      // A social run records what it was shown: the refs of the notes `fitNotes` kept (each note a visitor may be shown carries its ref);
      // written with the admission (step 3), for its owner's eyes only (messages/read.ts `shownNotes`).
      // A reply in the owner's OWN conversation records, the same way, only the NEW notes `fitNotes` kept (written or changed within
      // `MEMORY.learn.freshDays`: `freshRefs`; 越用越懂你 T0.2) — what a later review may mark as used (memory/used.ts). It is read back
      // for nobody: `shownNotes` on the wire stays a social reply's (messages/read.ts). A group's run records nothing.
      const socialNotes =
        found === null
          ? null
          : social
            ? { shown: [...notes.owner, ...notes.self].flatMap((n) => ("ref" in n ? [(n as { ref: ShownNote }).ref] : [])) }
            : place === "own"
              ? { shown: freshRefs(notes, new Date(), config.memory.learn.freshDays), own: true }
              : null;
      // What the web search's offer says of the reply (the product owner's rules, lane websearch2): a reply of an Agent
      // whose `webSearch` is on may have it, in every lane and on every model (a provider model's searches are paid from
      // its owner's points, tools/web/hold.ts); the toolbox adds it only while the site offers it, to a reply offered tools
      // at all (below: never a greeting, a told reply, a model that cannot use them), and `web` is what its system text
      // says of it then.
      const mayWeb = agent.webSearch;
      let web: WebPrompt | undefined;
      /** Pictures in chat: what the reply's system text says of drawing (prompt.ts `DrawPrompt`), set with the offer below. */
      let drawing: DrawPrompt | undefined;
      let removed: RemovedTools | undefined;
      // Errands: whether the reply may be offered `ask_agent` (`mayAsk`), and whether the toolbox then offered it (its rules in the
      // system text). Never anything but its owner's own reply to their own words in its own conversation.
      const ask = ownerInstruction && mayAsk(config, agent, place, state);
      const received = ask && reportsBuilt(this.deps.built)
        ? await receivedReports(t, run, Math.min(...(state.call_seqs ?? []).map(Number)), siteDateTime(now, zone).date)
        : "";
      if (received) flagsOf().receivedMaterial = true;
      let asking = false;
      // Milestone 2 (R2 fix round 1, finding 10): whether the toolbox offered `consult_owner` (Y's lifted answer) — its passage then.
      let consulting = false;
      // Errands (B6b): Y's answer in the errand's conversation — a social reply with one line of whose Agent asks for whom
      // (`askedByOf`, plan D28) and no `read_file`.
      const answering = social && state.errand_step === "answer" && errand !== null;
      const askedBy = answering ? await askedByOf(t, errand.id) : null;
      // A reply to Y's interim is the owner's instruction for Y's next post only. Keep it out of S's history and
      // X's released revisions. Reading the original seqs again also gives a lost turn's retry the same instruction.
      let answer = "";
      let instructions: string[] = [];
      if (answering && extensionsBuilt(this.deps.built)) {
        // Here B is the speaker and X the recipient. The ordinary outward substitution must read B's contacts
        // and break a shared nickname in X's favour, the reverse of an opening. Leave B's own message alone.
        const { rows } = await t.query<{ key: string; text: string }>(
          `select k.key, ${saidOutward("b", "m.body ->> 'text'")} as text from errand_instructions i
             cross join (select $3::uuid as owner_id, $4::uuid as target_id) b
             join errand_marks k on k.key = 'errand-answer:' || i.id::text
             join agent_conversations ac on ac.conversation_id = i.own_conversation_id and ac.agent_id = $2
             join messages m on m.conversation_id = ac.conversation_id and m.seq = any(i.call_seqs) and m.sender_id = $3 and m.kind = 'text'
            where i.errand_id = $1 and i.outcome = 'extended' and i.revision is null and i.matched_id = $4
            order by m.seq`,
          [errand.id, agent.id, agent.ownerId, errand.initiatorId],
        );
        if (rows.length > 0) {
          instructions = rows.map((r) => withoutLinksAndCalls(r.text));
          answer = `这是主人对你刚才转述的事的答复。用自己的话把答复带给对方，只说和这件事有关的内容。\n${JSON.stringify(instructions)}`;
          flagsOf().answerMarks = rows.map((r) => r.key);
        }
      }
      // The language the message being answered is written in (lane lang), decided once here from that message and handed to
      // the system text as its code only: set below, for a reply offered tools that answers a call.
      let replyLanguage: ReplyLanguage | undefined;
      // A run still proactive when it starts (its stored lane: a mention that took it over changed it) is told nobody called it.
      // The system text with the run's mark and, in a group, its roster of who is there with those who spoke: a group's
      // carries both; the Agent's own conversation has neither (it says what to call the owner, if they set that). A reply
      // offered tools (`tools`) is not told it has none; one offered none is, as always.
      // A new Agent's first reply whose owner gave it a persona: a hello, with no proposal rules (owner, 2026-12-04).
      const hello = isHello(state, agent, place);
      // Whether the reply may carry a proposal's card (persona.ts `mayPropose`, the one check; fix round, review #3): else its system text
      // has no proposal rules.
      const proposes = mayPropose(state, run.conversationId === agent.conversationId);
      // The Agent's look (task L3): its passage after the persona, for a human-facing reply alone (`lookHere`); else nothing — the text
      // byte-identical to what it was.
      const { look, groupLook } = replyLook(state, place, told !== null, socialScene?.other.kind ?? null);
      // 备注名, slice 2: in the Agent's own conversation with its owner — an ordinary reply there, never an errand's run (those returned
      // above) — whom the names its owner gave people mean, for the ones its owner's latest messages hold; last in its system text.
      const remarked = remarksPassage(owner.rows[0]!.remarked ?? []);
      // One extra fact for ONE reply in the owner's conversation. It travels in the measured part of both plans, disappearing
      // with the tool if the model cannot take it. The invitation itself asks nothing of a tool, as a confirmation never does.
      let lookOffer: { points: string; ordinary: boolean } | undefined;
      let lookClosed = false;
      let portrait: Portrait | undefined;
      // Whether this deployment caches prompts: then the text is arranged for it (prompt.ts `arranged`). An external Agent's is not: its
      // own program calls its model, and finds its place in the text as it always was (external/view.ts).
      const forCache = inSite && config.reply.promptCache === "on";
      const system =
        (offered: boolean) =>
        (mark: string, speakers: readonly Speaker[]): SystemText => {
          const s = systemPlain(offered)(mark, speakers);
          const first = lookOffer
            ? offerLookLine(lookOffer.points, lookOffer.ordinary)
            : offered && portrait
              ? portraitLine(agent, portrait.kind === "create")
              : lookClosed
                ? LOOK_CLOSED_LINE
                : "";
          const buttons = offered && offer?.tools.some(t => t.name === OFFER_CHOICES) ? "只有调用 offer_choices 才会显示选项。要问对方在几个现成的答案里选哪个，就用它问，不要只写在话里；每种情况一两句就能答完的，直接都答，不用问。点选只补充原来的请求，不能授权新的操作。" : "";
          const poll = offered && offer?.tools.some(t => t.name === START_POLL) ? "只有调用 start_poll 才会显示投票或认领。投票和认领不能授权任何操作，所以对方点了你给出的选项来要，就可以直接发起，不用让对方再说一遍。" : "";
          // (With the tools, one of which it is told not to use for these; a model too small for them keeps its room. Not in a greeting.)
          const diagrams = !offered || state.greets || state.confirms ? "" : DIAGRAM_LINE;
          const extra = [diagrams, remarked, first, received, answer, buttons, poll].filter(Boolean).join("\n\n");
          return !extra ? s : { ...s, text: `${s.text}\n\n${extra}`, rest: `${s.rest}\n\n${extra}` };
        };
      const systemPlain =
        (offered: boolean) =>
        (mark: string, speakers: readonly Speaker[]): SystemText => {
          const plain: ToolsPrompt = !offered ? removed ?? false : {
            ...(web !== undefined ? { web } : {}),
            ...(asking ? { ask: true } : {}),
            ...(state.follow_up_of ? { following: true } : {}),
          };
          // (Pictures in chat: its word on drawing, when it has one — the text is otherwise exactly what it was.)
          const said: ToolsPrompt = offered && drawing !== undefined ? { ...(typeof plain === "object" ? plain : {}), draw: drawing } : plain;
          // Y's answer in an errand's conversation is offered no `read_file` (B6b): its passage does not name it.
          const tools: ToolsPrompt = offered && answering ? { ...(typeof said === "object" ? said : {}), noFile: true, ...(consulting ? { consult: true as const } : {}) } : said;
          const text = scene
            ? groupSystemText({ ...agent, bare, follow }, { displayName }, withRoster(scene, speakers), now, zone, mark, unasked, notes, told === null ? tools : "told", replyLanguage, calls.length, look, forCache)

            : socialScene
              ? socialSystemText(agent, socialScene.owners, socialScene.other, now, zone, mark, notes, tools, replyLanguage, askedBy ?? undefined, look, forCache)
              : systemText(agent, { displayName }, now, agent.persona === "" ? "onboarding" : hello ? "hello" : "normal", zone, notes, tools, replyLanguage, proposes, look, forCache);
          // A new Agent's first reply greets its owner in its own words (`greets`): the fixed instruction last — with no persona yet
          // the set-up's start (`GREETING_LINE`), with one a hello in its persona's voice (`helloLine`; owner, 2026-12-04).
          if (state.greets && place === "own") {
            const line = hello ? helloLine(agent.ownerAppellation) : GREETING_LINE;
            return { ...text, text: `${text.text}\n\n${line}`, rest: `${text.rest}\n\n${line}` };
          }
          // The reply queued as its owner confirmed a proposal says so in its own words (`confirms`): the fixed instruction last.
          if (state.confirms && place === "own") return { ...text, text: `${text.text}\n\n${CONFIRMED_LINE}`, rest: `${text.rest}\n\n${CONFIRMED_LINE}` };
          // What a reply `告诉他们` queued is to tell, after the rest (measured with it: `rest`).
          if (told === null) return text;
          const passage = toldPassage(told);
          return { ...text, text: `${text.text}\n\n${passage}`, rest: `${text.rest}\n\n${passage}` };
        };
      // In a group, at most `AGENT_GROUP_CONTEXT_TOKENS` of its latest `GROUP_CONTEXT_MESSAGES` messages are shown, and
      // nothing at or before its asker's line (`askerLine`, Task 10b: its askers — those whose questions it answers and everyone it
      // hears from, recorded as each call was accepted, runs.ts `heardIn`) but the calls it answers (`callsSeen`), read once,
      // here, for the whole run; nothing after its assignment's last call (`upTo`), so nobody it has not heard is shown.
      // A social run has no asker's line: the Agent is shown the whole conversation it can see (`after` 0), up to a group's cap (ring 1b:
      // `AGENT_GROUP_CONTEXT_TOKENS` of its latest `GROUP_CONTEXT_MESSAGES`), and the calls it answers.
      const calls = away ? await callsSeen(t, agent.id, run.id, line, choices) : [];
      // An invitation has an origin but no text or file to pin. Only that exact system notice can
      // supply the missing turn. Read it under the conversation lock, including for a waiting opening:
      // if anybody spoke since, the occasion has passed. No call, charge or notice of our own.
      const invitation = group && inSite && calls.length === 0 && state.origin_seq !== null
        ? await invitationAt(t, run.conversationId, Number(state.origin_seq), config, true)
        : null;
      if (away && calls.length === 0 && told === null && !invitation && timed === null) return { end: NOTHING_LEFT };
      const cap = group
        ? { maxTokens: config.agentGroupContextTokens, maxMessages: GROUP_CONTEXT_MESSAGES, after: invitation ? covers : line, calls }
        : social
          ? { maxTokens: config.agentGroupContextTokens, maxMessages: GROUP_CONTEXT_MESSAGES, after: 0, calls, place: "social" as const }
          : null;
      // The pair's summary and what of it may be shown, read once for every plan below (round 2, N-4: two indexed reads at
      // most, nothing of the conversation's history), here, under the row its job writes it under.
      // No summary in a social conversation (none is made there: summary/job.ts): nothing of one is shown.
      const skipSummary = invitation !== null || flagsOf().skipSummary === true;
      const summary = social || skipSummary ? { stored: null, shown: null } : await readPairSummary(t, { agentId: agent.id, ownerId: agent.ownerId, conversationId: run.conversationId, group }, config.memory.summaryMaxWeight).catch(() => { throw new SummaryReadFailed(); });
      const plan = {
        ...(choices ? { choices: true } : {}),
        agentId: agent.id,
        ownerId: agent.ownerId,
        conversationId: run.conversationId,
        coversSeq: covers,
        timeZone: zone,
        group: cap,
        ...(activity ? { ownerTurn: true as const } : {}),
        ...(inSite && state.errand_id === null ? { hears: true as const } : {}),
        skipSummary,
        planRatio: planned,
        summary,
        // Nothing after its assignment's last call (limits redesign, Part 2): what came since is another reply's.
        upTo: covers,
        // A reply nobody asked for and its retries answer no call (its origin is none): their coverage record names nobody.
        ...(unasked ? { answersNoCall: true } : {}),
        // An errand to a person (P7b): only a social conversation can hold a person thread's tagged messages, and only while errands and
        // errands to a person are on; there they are left out of what an ordinary run reads (context.ts `notThread`). Elsewhere, and with
        // errands off, the page statement is as it was.
        ...(social && config.errands.enabled && toPersonBuilt(this.deps.built) ? { notThreads: true } : {}),
        // In its own conversation, the calls it accepted (`call_seqs`; `covers_seq` when not known, as runs.ts reads them): the only messages
        // its coverage record names — one its owner sent without calling an Agent that answers only when called is not addressed to it.
        ...(!unasked && !away ? { addressed: state.call_seqs !== null ? state.call_seqs.map(Number) : state.covers_seq !== null ? [Number(state.covers_seq)] : [] } : {}),
      };

      // The tools the reply is offered, decided in this order: none for a reply `告诉他们` queued (`told`); none while
      // `TOOLS.enabled` is false; none for a model that
      // cannot use them (`Resolved.tools`: its configuration, or its owner's list); none without a toolbox, or when it
      // offers none; then what they take of the context — their definitions at the plan's ratio, as tools' text is planned
      // (`TOOL_TEXT_FACTOR`), and what providers add around them, reserved as the system text is — and room for what they
      // bring back (below).
      // (A social run is offered the tools scoped to its conversation alone: `RunScope.place`.)
      // Pictures in chat (design 2026-12-07 §4): authority BEFORE the offer — the reply answers a message its owner WROTE (`ownerCallOf`:
      // the owner's own reply to their own message, in their own conversation or addressing the Agent in a group; never a relay, a
      // member's call the owner retried, a reply nobody asked for, a greeting, a told reply, a confirmation, an errand's run or a social
      // conversation). Read only while the site can draw and the reply may be offered tools at all: one statement, none otherwise.
      const capable = this.toolsOn() && source.tools(resolved);
      const mayOffer = invitation === null && told === null && !state.greets && !state.confirms && capable;
      let drawFor = mayOffer && this.deps.pictures != null && !social && errand === null && state.lane === "own" && !unasked
        ? (choices ? ownerCall ?? null : await ownerCallOf(t, run.id)) : null;
      // A greeting cannot draw on the strength of being a greeting. It has to be the very run named by the owner's press,
      // at that price. One tool, words only, zero as the ledger key (no owner message). For an answer to the offer, the
      // ordinary owner-message check still comes first. Never on a retry, in a group, for an external Agent or on an errand.
      // (Its price: the one this reply was admitted at once it was — a plan made again —, else the price now, which admission then keeps.)
      const admittedPicture = state.first_look?.admitted ?? null;
      const price = state.first_look ? lookPrice(this.deps.pictures, admittedPicture === null ? null : BigInt(admittedPicture)) : null;
      if (state.first_look && price && inSite && !away && !unasked && !state.told && errand === null && state.lane === "own") {
        const calls = choices ? evidence.filter(c => c.owner && c.seq === c.callSeq).map(c => c.seq)
          : (state.call_seqs ?? (state.covers_seq === null ? [] : [state.covers_seq])).map(Number);
        const turn = firstLookTurn(state.first_look, {
          runId: run.id, greets: state.greets, confirms: state.confirms, version: agent.personaVersion, points: price, calls,
          asks: drawFor !== null && drawFor.text.trim() !== "", retry: state.retry_of !== null || state.first_look.retried === true, redraw: drawFor?.redraw ?? false, judge: this.deps.judge != null,
        });
        if (turn === "create" && !capable) await firstLookFailed(t, run.id, "model_cannot_draw");
        // An answer that cannot use the invitation (a retry, another price, another persona) is told it is over and stays an
        // ordinary reply: a picture the owner asks for there is drawn as any other, never set as the look.
        if (turn === "closed") lookClosed = true;
        if (turn === "offer" && capable && this.deps.pictures?.breaker.allows()) lookOffer = { points: price, ordinary: !state.confirms };
        if (capable && turn === "create") {
          portrait = { kind: "create", points: price };
          drawFor = { seq: 0, text: "", redraw: false };
        }
        if (capable && turn === "answer" && drawFor !== null) portrait = { kind: "answer", points: price, answerSeq: Number(state.first_look.answer_seq) };
      }
      // The latest visible human call supplies both the recipient and the source. A folded
      // tap cannot displace that call, even if the tap came last.
      const target = inSite && !unasked && timed === null && !state.follow_up_of
        ? evidence.find(c => !away || calls.includes(c.callSeq)) : undefined;
      // A tap on the Agent's own option may start a vote or a list too: neither can authorize anything, and the person who tapped is the one who asked.
      const poll = mayOffer && place === "group" && target && hasVisibleText(target.text)
        && await groupCanPoll(t, run.conversationId);
      let offer: Offer | null =
        mayOffer
          ? this.deps.toolbox!.offer(run, {
              place,
              ...(target ? { choices: true, poll: !!poll } : {}),
              ...(state.tap_only ? { tapOnly: true } : {}),
              ...(activity ? { activity: true as const } : {}),
              ...(drawFor !== null ? { draw: true } : {}),
              ...(mayWeb ? { web: true } : {}),
              ...(ask ? { ask: true } : {}),
              ...(answering ? { errand: "answer" as const } : {}),
              // (A timer's own reply is offered no `timer`: the owner's sentence it is given again sets nothing.)
              ...(timed !== null ? { timed: true as const } : {}),
              // Milestone 2, R2 (D4): Y's answer may consult B once steps are built (clamped: milestone 1's offer exactly).
              ...(answering && reportsBuilt(this.deps.built) ? { consult: true } : {}),
              ...(config.siteModelOffice === "on" ? { office: true } : {}),
            })
          : null;
      if (portrait?.kind === "create") {
        offer = { tools: [imageSpec], perTool: { [GENERATE_IMAGE]: 1 }, kinds: { [GENERATE_IMAGE]: "image" }, draw: true };
      } else if (portrait && offer?.draw) {
        offer.tools = offer.tools.map((tool) => tool.name === GENERATE_IMAGE ? answeringLook(tool) : tool);
        offer.perTool = { ...offer.perTool, [GENERATE_IMAGE]: 1 };
      }
      if (offer !== null && offer.tools.length === 0) offer = null;
      web = offer?.web;
      // What its system text says of drawing: it may (`offered`); or, the site drawing and the reply caused by somebody other than the
      // owner, that it draws only for its owner (`owner_only`). Nothing otherwise.
      drawing = portrait?.kind === "create" ? "portrait" : offer?.draw === true ? "offered" : offer !== null && this.deps.pictures != null && state.lane === "others" ? "owner_only" : undefined;
      asking = ask && offer?.ask === true;
      consulting = offer?.tools.some((t) => t.name === CONSULT_OWNER) === true;
      // Only a reply offered tools says its language (`REPLY_LANGUAGE`), and not one nobody called for. The message answered: in
      // the Agent's own conversation its owner's latest at or before what the run covers; in a group the latest call it answers.
      if (offer !== null && !unasked && state.tap_only) {
        replyLanguage = detectLanguage(continued?.text ?? "") ?? undefined;
      } else if (offer !== null && !unasked) {
        const answered = await t.query<{ text: string | null }>(
          away
            ? "select body ->> 'text' as text from messages where conversation_id = $1 and seq = $2"
            : "select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $3 and kind in ('text', 'file') and (body -> 'fixed') is distinct from 'true'::jsonb and seq <= $2 order by seq desc limit 1",
          away ? [run.conversationId, calls[calls.length - 1] ?? 0] : [run.conversationId, covers, agent.ownerId],
        );
        replyLanguage = detectLanguage(answered.rows[0]?.text ?? "") ?? undefined;
      }
      // A reply offered tools numbers the files its context labels (`[文件 〔f1〕：name]`), so that its file tool can name
      // them and its text cite them (tools/refs.ts) — afresh for each plan, and in a plan only those of the messages it can
      // show (context.ts `loadContext`), past any number someone typed in what it is shown; one offered none is shown them
      // as always. One offered the web search reads `〔w1〕` too (its numbers' letter, refs.ts).
      /**
       * One plan: offered tools (`numbered`), with numbers made afresh — and, in the Agent's own conversation, its earlier
       * replies' calls to a tool this reply is offered returning with them (`ContextRun.replay`; harness design §3) —; else
       * with none.
       */
      const planOf = async (numbered: boolean, reserved: number): Promise<{ loaded: LoadedContext; refs: RunRefs | null }> => {
        const refs = numbered ? new RunRefs({}, web === "offered") : null;
        // Polls exist only in groups. There, the maker may see the card call alone, never another tool's history.
        const tools = inSite && refs && offer ? offer.tools.filter(t => !away || (group && choices && isCard(t.name))) : [];
        const replay = tools.length ? { replay: { tools: new Map(tools.map(tool => [tool.name, tool.parameters])), timeZone: zone, maxCalls: maxCallsOf(config.tools) } } : {};
        const loaded = await loadContext(t, { ...plan, reserved, ...(inSite ? { search: numbered && offer?.tools.some((tool) => tool.name === SEARCH_MESSAGES) === true } : {}), ...(refs ? { refs } : {}), ...replay }, asPlanned(resolved), system(refs !== null), this.deps.drawMark);
        // Like an opening this turn has no new author. The original call still anchors the
        // history and authorises the tools. Put our fact after the answer, never in a replay
        // step with no result (which some protocols would send as an assistant prefill).
        if (state.follow_up_of) {
          finishAction(loaded.entries, loaded.places);
        }
        if (invitation) loaded.entries.push({ role: "user", text: invitation.statement, attachments: [], created: true });
        // A timer's moment: the fact, last, in the system's voice (never as if the owner had just written).
        // (Its present on the timers' clock — the worker's: `AgentPortDeps.timers.now`, the wall clock unless a test gives one.)
        if (timed !== null) loaded.entries.push({ role: "user", text: timedTurn(timed, zone, this.deps.timers?.now?.() ?? now, saidShown(timed, line, place === "own")), attachments: [], created: true });
        // The empty conversation's greeting turn has to be there BEFORE holdsNewest decides if the picture tool fits.
        if (portrait?.kind === "create" && !hasOwnerTurn(loaded)) loaded.entries.push({ role: "user", text: GREETING_TURN, attachments: [] });
        return { loaded, refs };
      };
      const definitions = definitionTokens(offer, planned);
      let reserved = definitions;
      let { loaded, refs } = await planOf(offer !== null, reserved);
      if (refs !== null && holdsNewest(loaded.entries, loaded.budget, loaded.planRatio)) {
        // And room for what the tools bring back, from what that plan gives the conversation (`resultReserve`), with
        // the last call's line: reserved as the definitions are.
        reserved = toolReserve(definitions, planned, config.tools.resultMaxWeight, loaded.budget);
        ({ loaded, refs } = await planOf(true, reserved));
      }
      if (refs !== null && !holdsNewest(loaded.entries, loaded.budget, loaded.planRatio)) {
        // With the tools reserved the conversation would not get the room a call needs at least: none are offered, and
        // the reply is planned, and made, as one that offers none (its system text saying so).
        removed = removedForRoom(offer);
        offer = null;
        reserved = 0;
        ({ loaded, refs } = await planOf(false, 0));
      }
      // An external Agent's connection check (pairing.ts: one `owner_test` row at seq 0): it answers no message, so the turn it is
      // asked is what is so (`TEST_TURN`), last, at the run's own place — the envelope asks it as an errand's instruction is asked
      // (hub.ts `renderRun`). Read for an external run in its own conversation only: no statement more for an in-site Agent.
      if (await isTest()) {
        loaded.entries.push({ role: "user", text: TEST_TURN, attachments: [] });
        loaded.places.push(covers);
      }
      // A new Agent's greeting before its owner has written: the one turn it is shown is what is so (`GREETING_TURN`).
      if (state.greets && place === "own" && !hasOwnerTurn(loaded)) loaded.entries.push({ role: "user", text: GREETING_TURN, attachments: [] });
      // A proposal's confirmation: the 确认 posts nothing, so the turn it answers is what is so (`CONFIRMED_TURN`), after the reply that
      // carried the card.
      if (state.confirms && place === "own" && loaded.entries.at(-1)?.role !== "user") loaded.entries.push({ role: "user", text: CONFIRMED_TURN, attachments: [] });
      // The system's fact is deliberately marked created. It supplies this turn without ever
      // counting as something the owner wrote (hasOwnerTurn excludes exactly such entries).
      if (!invitation && timed === null && !hasOwnerTurn(loaded)) return { end: loaded.topicStart > 0 && covers <= loaded.topicStart ? STARTED_OVER : BUSY };
      if (!holdsNewest(loaded.entries, loaded.budget, loaded.planRatio)) return { end: TOO_SMALL };
      // A reply offered tools also carries the text a reply offered none is sent (the same mark and roster), for whenever
      // its tools are not sent: an upstream that refuses them, or the ordinary call after a later round it refused
      // (`ModelCall.systemWithoutTools`). Its plan holds it: the tools' definitions it leaves out are larger.
      // Without the album's sentence here: it is added, and `read_file` given its album wording, only once the built context says the
      // call RENDERS an album (`BuiltContext.albums`, at admission below; T2 rereview 3, item B) — never from what was read.
      const withoutTools = offer === null ? null : system(false)(loaded.mark ?? "", loaded.speakers);
      // How far its tools reach (`RunScope.heardTo`): its assignment's last call, as what it is shown; nothing later.
      const heardTo = offer === null ? null : covers;
      // A reply offered the web search keeps what it was shown of its notes and hearsay for its query guard (tools/web).
      // Only an owner's own words exempt a query. With choices, pin those words to the
      // exact call or continuation the plan checked. Neither a retry nor a relay changes authors.
      const ownerWrote = offer?.web === "offered" && (choices ? !!ownerCall
        : place === "own" ? state.lane === "own" && state.triggered_by === "human" : await ownerWroteACall(t, run.id));
      // A search can leave before the guard ever sees Y's reply. Protect the words Y actually read, after
      // the same substitutions as in its prompt, just as we protect a note (without the prompt's wording).
      const shown = offer?.web === "offered" ? { shown: [...shownTexts(notes), ...instructions], ownerAsked: ownerWrote, ownerSeq: ownerCall?.seq } : {};
      // (Pictures in chat: a reply offered `generate_image` keeps the owner's message it may draw for.)
      // (A redraw — the owner's 重新生成 for this very message, `redraw_seq` — may make the next attempt: tools/image.ts.)
      const draw = offer?.draw === true && drawFor !== null ? { draw: { triggerSeq: drawFor.seq, ownerText: drawFor.text, ...(drawFor.redraw ? { redraw: true } : {}), ...(portrait ? { portrait } : {}) } } : {};
      const choiceSource = target && offer?.tools.some(t => t.name === OFFER_CHOICES)
        ? { source: { askedId: target.senderId, sourceSeq: target.seq }, poll: offer.tools.some(t => t.name === START_POLL) } : {};
      const tools = heardTo === null || refs === null ? null : { refs, heardTo, timeZone: zone, ...shown, ...draw, ...choiceSource, ...(state.tap_only ? { tapOnly: true } : {}) };
      return { continuedSeq: continued?.seq, basis: basisOf(state, agent, levelOf(agent, state.lane, forOthers)), resolved, loaded, covers, key, ratio, offer, removed, reserved, withoutTools, tools, recent, told: told !== null, forOthers, social: socialNotes, mayAsk: ask, lookOffer: lookOffer?.points, portrait, ...groupLook };
    }
  }

  /** `begin`'s second and third steps (`beginOnce`), for what its first planned (`opened`; a lifted step's input is read here, `stepSnapshot`). */
  private async afterPlan(
    run: RunTicket,
    opened: { end: RunEnd; recordedEnd?: Recorded | null; errandEnded?: ErrandNext | null } | FirstPlan | { pending: StepPending },
    mine: RunFlags,
    closing?: AbortSignal,
    retry?: PlanRetry,
  ): Promise<Prepared | RunEnd | typeof STALE_PLAN> {
    const { db, config, blobs, log } = this.deps;
    const retryOf = retry?.prepared;
    if ("end" in opened) {
      // Ended in that transaction (every call refused): what `finish` does once its transaction has committed, done here.
      if (opened.recordedEnd !== undefined) await this.afterEndedHere(run, opened.recordedEnd);
      await this.afterErrand(opened.errandEnded);
      return opened.end;
    }
    // A lifted step: its input and the guard state read now, in ONE snapshot (D6); a request that cannot fit ends `context_too_small`.
    let first: FirstPlan;
    if ("pending" in opened) {
      const planned = await this.stepSnapshot(opened.pending);
      if ("end" in planned) return planned.end;
      first = planned;
    } else first = opened;

    // This is the plan after making room, before even reading the attachments. A stop, a failed read or
    // admission itself can end the run here. Keep only what is already known: leftOut is the backlog the loader
    // saw, never a total inferred from the stamps. A stale plan below takes its estimates away with it.
    const { resolved, loaded, offer, removed } = first;
    const planned = planRatio(first.ratio);
    let systemEstimate = systemTokens(loaded.system, planned);
    const diagnostics = diagnosticsOf({
      window_tokens: resolved.contextTokens,
      window_basis: resolved.windowBasis,
      output_cap: resolved.call.maxOutputTokens,
      thinking_allowance: resolved.thinkingAllowance,
      reasoning_asked: first.basis.asked,
      system_tokens: systemEstimate,
      history_budget: loaded.budget,
      tool_reservation: first.reserved,
      floor_kept: false,
      summary_backlog: loaded.leftOut?.messages ?? 0,
      summary_carried: loaded.summary !== null,
      tools_removed_for_room: removed !== undefined,
    });
    diagnostics.gist_outcome = mine.gist ?? null;
    diagnostics.window_retry = retry !== undefined && "smaller" in retry.target;
    if (mine.following) diagnostics.promise = { asked: true, followed_up: true, acted: false };
    mine.diagnostics = diagnostics;

    const deadline = AbortSignal.timeout(config.agentRunTimeoutMs);
    let context: BuiltContext;
    try {
      context = await buildContext(blobs, first.loaded, first.resolved, log, {
        signal: closing ? AbortSignal.any([closing, deadline]) : deadline,
        stop: () => this.shouldStop(run),
        audioOmissions: mine.audioOmissions,
      });
    } catch (err) {
      if (closing?.aborted) throw closing.reason;
      if (!deadline.aborted && !(err instanceof BlobStoreDown)) throw err;
      log.error({ err, runId: run.id }, "agent run: its attachments could not be read");
      return BUSY;
    }
    if (closing?.aborted) throw closing.reason;

    // Only the rendered request can tell us that every clip fell out (format, duration, room
    // or a missing blob). Nothing was admitted or sent. Plan once on the kept interface with
    // the same omissions: swapping the protocol here would take the wrong tools, level and
    // ratio with it. A window retry already owns its route and must stay there.
    const sounds = context.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio"));
    // On the owner's own key the site holds nothing. What each call sending the clips costs at the vendor's list price is what a reply
    // somebody else caused counts toward the owner's number for others, instead of the nominal, whenever it is more (metering/others.ts).
    const clipMicro = resolved.source === "provider" && sounds.length
      ? BigInt(sounds.reduce((n, p) => n + p.billableTokens, 0)) * BigInt(AUDIO[resolved.call.protocol]?.listMicro ?? 0)
      : 0n;
    if (!retry && resolved.basis === "audio" && !sounds.length) {
      mine.audioOmissions = new Map();
      for (const entry of context.coverage) for (const item of entry.items) {
        if (item.state === "omitted") mine.audioOmissions.set(item.id, item.reason);
      }
      return this.beginOnce(run, closing);
    }

    // Occasionally only the bytes (never read with a lock held) uncover a gap. It is still a preview: nothing
    // has been admitted yet. At most one such restart, since tidy sets mine.gist even when it could do nothing.
    if (loaded.afterFiles && !loaded.leftOut && loaded.history?.gap && !mine.stop) {
      if (await this.tidy(run, mine, loaded, closing, retry, context)) return this.beginOnce(run, closing, retry);
      diagnostics.summary_backlog = first.loaded.leftOut?.messages ?? 0;
    }
    if (loaded.history) {
      diagnostics.floor_kept = context.floorKept;
      diagnostics.history_budget = loaded.budget;
      diagnostics.system_tokens = systemEstimate = systemTokens(context.system, planned);
    }
    // Keep the owner's question and its attachments together. A second user turn can break role alternation
    // at the gateway. This last part is held and metered with the rest of the request on every protocol and
    // through every tool round, but no reusable system text, history stamp or stored message acquires it.
    const last = context.messages.at(-1);
    let recent = first.recent ?? "";
    if (recent && last?.role === "user") {
      // Give the conversation its full plan first, even on the attempt without tools. Only the built parts
      // tell us what really fitted (including the album's labels and contents). Spend the remainder at the
      // plan's ratio, dropping oldest whole facts first. A heading on its own tells the model nothing.
      let room = loaded.budget;
      for (const message of context.messages) for (const part of message.parts) room -= partTokens(part, planned);
      while (recent && estimateTokens(recent, planned) > room) {
        const end = recent.lastIndexOf("\n");
        recent = end > recent.indexOf("\n") ? recent.slice(0, end) : "";
      }
      if (recent) {
        last.parts.push({ type: "text", text: recent });
        context.inputTokensEstimate += estimateTokens(recent);
      }
    }
    const { covers, key, ratio, reserved } = first;
    // The tools the reply is offered (step 1): `read_file` and the search in their album wording when what the call renders holds an album
    // (tools/index.ts `withAlbumWording`: the same bytes, so the same reservation and hold); else as before albums (de3c6525), byte for
    // byte. And the text it is sent when its tools are not, with the album's sentence on the same condition, as its own system text has
    // it (`context.system`).
    const tools = withAlbumWording(offer?.tools ?? [], context.albums);
    const withoutTools = first.withoutTools === null ? null : loaded.history
      ? historySystem(loaded.history, withAlbumNote(first.withoutTools, context.albums), false).text
      : albumNoted(first.withoutTools.text, context.albums);
    // The plan and every check of spare room use window tokens. Admission, the no-usage estimate
    // and every extension (including the last call with tools) reserve the same clips at their
    // billable rate. Apply the difference after correcting text so the learned ratio never scales it.
    const audioWindow = sounds.reduce((n, p) => n + p.windowTokens, 0);
    const extra = sounds.reduce((n, p) => n + p.billableTokens, 0) - audioWindow;
    const billableFixed = context.fixedTokens + extra;
    let roundFixed = billableFixed;
    let inputChars = correctedEstimate(context.inputTokensEstimate, context.fixedTokens, ratio) + extra;
    const preparedFor = (proposes: boolean, acknowledged: boolean): Prepared => ({
      call: {
        ...resolved.call,
        system: context.system.text,
        ...(tools.length > 0 && withoutTools !== null ? { systemWithoutTools: withoutTools } : {}),
        // Both texts stay up to a place of their own. All but the last turn is finished history, and the next reply sends it again —
        // but never where each run puts a fresh mark on every label: writing those turns to a cache would pay for what nobody reads.
        ...(context.system.stays === undefined ? {} : {
          cachePrefix: { system: context.system.stays, withoutTools: first.withoutTools?.stays, turns: loaded.mark === null ? context.messages.length - 1 : 0 },
        }),
        messages: context.messages,
        reasoning: resolved.reasoning,
      },
      inputChars,
      tools,
      // A reply that may carry a proposal's card (persona.ts `mayPropose`, the one check; fix round, review #3): its card never comes
      // bare (worker.ts `withOwnWords`). Never a greeting's, a confirmation's or an errand run's.
      ...(proposes ? { ownWords: { contextTokens: resolved.contextTokens, fixedTokens: billableFixed } } : {}),
      toolRun:
        offer === null || tools.length === 0
          ? null
          : {
              perTool: offer.perTool,
              kinds: offer.kinds,
              checkEnding: (used) => { if (mine.ending) mine.ending.used = used; },
              ...(mine.ending?.card && (config.chatChoicesHollow === "on" || config.chatChoicesPick === "on") ? {
                checkCard: (text, shutdown, deadline) => this.beforeCard(mine, text, shutdown, deadline),
              } : {}),
              // (Pictures in chat: `generate_image` answers its own repeats.)
              ...(offer.repeatsToTool ? { repeatsToTool: offer.repeatsToTool } : {}),
              // (A file being made: its status by what it is asked, tools/index.ts.)
              ...(offer.statusOf ? { statusOf: offer.statusOf } : {}),
              acknowledged,
              ...(mine.following ? { following: mine.following } : {}),
              contextTokens: resolved.contextTokens,
              get fixedTokens() { return roundFixed; },
              ratio,
              planRatio: planned,
              planned: correctedEstimate(context.inputTokensEstimate, context.fixedTokens, planned),
              // The plan's limit: the system text, the reservation (step 1) and the conversation's budget before a
              // group's cap — what the rounds may fill is what is left of it.
              limit:
                systemEstimate +
                reserved +
                contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, context.system, planned, reserved),
            },
    });

    const result = await db.tx(async (
      t,
    ): Promise<
      | { end: RunEnd; told?: Told; queued?: Announced; recordedEnd?: Recorded | null; errandEnded?: ErrandNext | null; friendSpent?: true }
      | { stale: true }
      | { prepared: Prepared; read: number | null; money: RunMoney; wasMarked: boolean; coverage: AttachmentCoverage | null; shownChars?: ReadonlyMap<string, number> }
    > => {
      const { agent, state, errand } = await this.lockRun(t, run);
      const halted = this.halted(run, agent, state);
      if (halted) return { end: halted };
      if (retryOf) {
        // The first request was refused before it started. A provider holds zero site funds (admit.ts),
        // but its admission still counted and ran the lane's hooks. Never admit, mark read or notify again.
        // Compare against the original admission even when returning to Chat. Its route, ratio
        // and coverage must all describe the same request for settlement and a later retry.
        // A run no longer ours, stopped or taken back in the meantime sends nothing.
        if (resolved.source !== "provider" || this.flags.get(run.id) !== mine || !mine.money) return { end: BUSY };
        const coverage = storedCoverage(context.coverage);
        if (!sameBasis(first.basis, basisOf(state, agent, levelOf(agent, state.lane, first.forOthers)))) return { end: BUSY };
        const updated = await t.query(
          `update agent_runs set input_estimate = $2, attachment_coverage = $3::jsonb, route = $5, ratio_key = $6
            where id = $1 and source = 'provider' and hold_micro = 0 and route = $4`,
          [run.id, context.fixedTokens === 0 && tools.length === 0 ? context.inputTokensEstimate : null,
            coverage === null ? null : JSON.stringify(coverage), routeOf(retryOf.call), routeOf(resolved.call), key],
        );
        if (updated.rowCount !== 1) return { end: BUSY };
        // A smaller plan can lose the card offer before any answer reached us.
        if (mine.ending?.card) {
          mine.ending.tools = tools.map(t => t.name);
          mine.ending.owner = loaded.personSaid ?? "";
          mine.ending.card = mine.ending.tools.includes(OFFER_CHOICES);
        }
        return {
          prepared: preparedFor(retryOf.ownWords !== undefined, retryOf.toolRun?.acknowledged === true),
          read: null,
          money: { ...mine.money, maxOutputTokens: resolved.call.maxOutputTokens },
          wasMarked: false,
          coverage,
          ...(context.shownChars === undefined ? {} : { shownChars: context.shownChars }),
        };
      }
      // ADMISSION (fix round 4, R3). The terms a reply is made on — its model and level, its output limit, its tool caps, the hold
      // and the numbers it is counted against — are decided ONCE, here, under its locks (the conversation's, the Agent's and the
      // run's: `lockRun`; every writer of a run's calls holds the conversation's row) and, in `admitRun`, its owner's account lock.
      // Its lane and caller never change (limits redesign, Part 2). Step 1 prepared a plan; the attachments were read with no lock. So
      // first the calls are held to the access decision once more (`dropRefusedCalls`: a block since, a limit's refusal since), and
      // then the row and the Agent are compared with what the plan was made for (`basisOf`: the calls left, the Agent's model, level
      // and web search). Any difference: the plan is STALE — nothing of it is sent, nothing is held — and `begin` makes a new one
      // (`STALE_PLAN`).
      // BOUNDARY: once `admitRun` below has written the hold, the run's money terms are FROZEN. A later ending of access never
      // rewrites them and never requeues the reply (its calls would be made, and charged, twice): it is ended as a whole when no call
      // it answers is left (social/agent-contacts.ts `endGroupCalls`, `standingCalls`), else it goes on, and its post leaves out
      // whoever is refused by then (`postAsAgent`); its usage settles either way.
      if (this.flags.get(run.id)?.place === "group" && !first.told && !originOnly(state)) {
        const kept = await dropRefusedCalls(t, run.id);
        if (kept === null) return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, BLOCKED_SINCE) };
        // (Whom the calls left answer is step 1's to read: a call taken out since makes the plan stale, and it is made again.)
        const { answers: _answers, ...left } = kept;
        Object.assign(state, left);
      }
      // The Agent's choice for this lane, even on an errand step that always runs at none. Only a plan made for
      // this choice can reach admission. The level the call actually runs at is resolved.reasoning.
      const asked = levelOf(agent, state.lane, first.forOthers);
      if ((resolved.source === "site" && !currentSitePlan(config, resolved)) || !sameBasis(first.basis, basisOf(state, agent, asked))) {
        log.info({ metric: "stale_plan" }, "agent run: its calls or its Agent's settings changed while it was prepared; its plan is made again");
        return { stale: true };
      }
      // A newer, unaddressed line does not change the assignment. Rebuild the offer without
      // M if it ceased to be the author's latest while the context was being prepared.
      if (first.continuedSeq !== undefined && (await choiceCalls(t, run.id))[0]?.seq !== first.continuedSeq) return { stale: true };
      // THE admission checks every run meets before it is admitted (`admissionChecks`, shared with an external run's, S1).
      const unadmissible = await this.admissionChecks(t, run, agent, state, errand, this.flags.get(run.id)?.place, closing, first.friend);
      if (unadmissible) return unadmissible;
      // What admission holds for the input: the most it can cost — its text at its utf-8 bytes, at most what the context
      // leaves beside the output limit (`holdTokens`), images and PDFs at their constants — whatever the model's ratio.
      // Offered tools go with the call too: their definitions are held at their bytes as well, and what providers add
      // around them. Every part is held at the bytes of the text the plan weighed it as (`partText`): an earlier reply's
      // replayed calls and results with the rest, once, and never among the images' and PDFs' constants.
      const messageTexts = context.messages.flatMap((m) => m.parts.flatMap((p) => partText(p) ?? []));
      const texts = [context.system.text, ...messageTexts];
      const held =
        tools.length === 0
          ? holdTokens(texts, resolved.contextTokens, resolved.call.maxOutputTokens) + billableFixed
          : holdTokens([...texts, JSON.stringify(tools)], resolved.contextTokens, resolved.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS + billableFixed;
      // On the free allowance a reply offered tools holds room for its last call too (admit.ts): what a last call after one
      // more round can cost — this call's input bound and what one round can add (`roomGrowth`), never more than one call
      // of its model can carry (its context beside its output limit, what providers add around tool definitions, its images
      // and PDFs) — and its whole output. Renewed a round at a time (`extend`).
      const roomCapTokens = Math.max(0, resolved.contextTokens - resolved.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS + billableFixed;
      // (A tool offered with no cap of its own has only the round cap: what one round brings back is not bounded below the
      // whole of a call, so the room is that.) One calculation for every lane: a reply for others keeps what the owner's own would,
      // for the same model, level and offered tools (fix round 1, F4).
      const growthTokens =
        offer === null
          ? 0
          : offer.tools.every((tool) => Object.hasOwn(offer.perTool, tool.name))
            ? roomGrowth(Object.values(offer.perTool).reduce((sum, n) => sum + n, 0), config.tools.resultMaxWeight, resolved.call.maxOutputTokens)
            : roomCapTokens;
      const lastCall = tools.length === 0 ? 0n : maxCostMicro(resolved, Math.min(held + growthTokens, roomCapTokens));
      let admission;
      // Errands (B6a): Y's answer for another owner's errand meets its asker's numbers too (`askerAdmissible`, under B's account lock).
      // Milestone 2 (R5, D12): Y's automatic report (lane `others`) meets A's share of B's N (`{ kind: "report" }`, up to the whole share;
      // turns do not refuse it). B's own press runs on lane `own`, on B's own points — never `asker` and never `OthersLimit`.
      const targetReport =
        reportsBuilt(this.deps.built) &&
        errand !== null &&
        state.errand_step === "report" &&
        run.agentId === errand.targetId &&
        errand.ownerId !== errand.targetOwnerId;
      const asker =
        state.lane === "others" && errand !== null
          ? state.errand_step === "answer"
            ? this.askerHook(t, errand)
            : targetReport
              ? this.askerHook(t, errand, "report")
              : undefined
          : undefined;
      // Milestone 2 (I3 step 6; design I3-8, §5 "A's spending"): X's step or extension, whose refusal for A's points stops the thread below.
      const xStep =
        reportsBuilt(this.deps.built) && errand !== null && (state.errand_step === "step" || state.errand_step === "extension") && run.agentId === errand.initiatorId;
      // Agent friends (step A §5): a friend chat's turn is admitted while something is left of the friend share of its owner's number,
      // under the owner's account lock (metering/others.ts `friendAdmissible`); else it ends here, before any call, nothing held. No
      // other run is asked.
      // A group always queues under its keeper. The writer of the visible cause decides who pays,
      // even for a model with no tools. Change the lane under the run lock before admitRun reads it:
      // the first hold, later rounds, every search and settlement must all see the same payer.
      const ownerGroup = first.ownerGroup;
      if (ownerGroup) await t.query("update agent_runs set lane = 'own' where id = $1", [run.id]);
      const friendHook =
        first.friend === undefined || ownerGroup
          ? undefined
          : async (at: Date): Promise<void> => {
              if (!(await friendAdmissible(t, config, run.ownerId, at))) throw new FriendShareSpent();
            };
      // (Fix round 2, finding 10: a refusal of that answer below ends the errand and owes X's final, and X's final refused for its owner's
      // points takes what X owes — every errand lock those need was taken by `lockRun`, before the run's row and the account.)
      try {
        // (The day its owner's number is read for is the day it is under the account lock, not the day `begin` started on.)
        admission = await admitRun(t, config, run.id, run.ownerId, resolved, held, () => new Date(), lastCall, asker ?? friendHook);
      } catch (err) {
        // I3 step 6: nothing is left of what A's points may pay X's step with — the thread stops `unavailable (money)` in THIS transaction
        // (as an answer refused for its asker's number below): A reads `points_self`, B `peer_stopped`, both finals owed and queued; no call,
        // nothing held. Admission's own rule decides it, as for any reply (owner's ruling 2026-12-12): what counts is what is spent, and
        // whatever is left admits one more step, which may overshoot it once. It is never refused for what it might cost, nor for what A's
        // other calls hold meanwhile: then it waits for them (`HeldBack`, below).
        if (xStep && errand !== null && err instanceof AppError && err.code === "no_quota") {
          // (The base ending directly, not `stopByLimit`: that one takes S and both Agents first, and admission already holds the account.)
          const ended = await endErrand(t, errand.id, "unavailable", { cause: "money", line: "points_self", ...closingOf(this.deps.built) });
          log.info({ metric: "errand_step_not_covered" }, "errand step: nothing is left of its owner's points; the errand ended");
          const queued = await takeFinals(t, errand.id, queueClamp(config.errands.turnsPerSide, this.deps.built, config.errands.lifetimeHours));
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "cancelled", error: "errand_ended" }), errandEnded: { errandId: errand.id, ended, queued } };
        }
        // Milestone 2 (R5, D12): Y's report refused at admission for A's share (`AskerRefused`) or B's one number (`OthersLimit`) never ends
        // the errand and tells A nothing: it ends HERE in admission's transaction (`endHere`: `failed` `no_quota`), recording the refusal
        // on its obligation with `no_summary_b` (engine.ts `reportEnded`), nothing held or charged.
        if (targetReport && (err instanceof AskerRefused || err instanceof OthersLimit)) {
          if (err instanceof AskerRefused) log.info({ metric: "errand_per_asker_refused", cause: err.refused }, "errand report: its asker's share is reached; no summary for B");
          else log.info({ metric: "others_limit_refused", at: "admission" }, "errand report: its owner's number for others' use is reached; no summary for B");
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "failed", error: "no_quota" }) };
        }
        // A friend chat's turn its owner's friend share (or whole number) does not cover: ended HERE, quietly, in admission's
        // transaction — no call, nothing held or charged — and after commit its owner alone is told once a day, the chat once that the
        // Agent cannot go on for now (agents/friends/spent.ts).
        if (first.friend !== undefined && (err instanceof FriendShareSpent || err instanceof OthersLimit)) {
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, ENDED_QUIETLY), friendSpent: true };
        }
        // Its owner's number or its asker's: ended here (`admissionRefused`, shared with an external run's, S1).
        const refusal = await this.admissionRefused(t, run, agent, state, errand, err);
        if (refusal !== null) return refusal;
        if (err instanceof HeldBack) {
          // Back to `queued`, under the account lock admission still holds, so none of the calls it waits for can have
          // ended unseen (each leaves `running` in a transaction that takes that lock): `claimNext` passes it over until
          // one of them has, and the owner's younger replies on the same source behind it. Its assignment is as it was (its mark
          // keeps a call of its identity from being folded into it: runs.ts `pairOf`).
          if (ownerGroup) await t.query("update agent_runs set lane = 'proactive' where id = $1", [run.id]);
          await t.query("update agent_runs set status = 'queued', started_at = null, held_back_by = $2::uuid[], held_back_on = $3 where id = $1", [run.id, err.behind, costsNothing(resolved.price) ? null : err.on]);

          const queued = await t.query<RunRow>(`select ${RUN_COLUMNS} from agent_runs r where r.id = $1`, [run.id]);
          return { end: HELD_BACK, queued: { ownerId: run.ownerId, conversationId: run.conversationId, run: toWireRun(queued.rows[0]!) } };
        }
        if (!(err instanceof AppError) || err.code !== "no_quota") throw err;
        if (first.portrait?.kind === "create") await firstLookFailed(t, run.id, "no_points");
        const resetsAt = err.details.resetsAt;
        const unpaid: RunEnd = { status: "failed", error: "no_quota", ...(typeof resetsAt === "string" ? { resetsAt } : {}) };
        // Milestone 2 (R1, R5; D12; fix round 1, finding 1): X's final — or Y's final/late (B's own points: automatic or pressed) — that its
        // owner's points cannot pay is ended HERE, in admission's transaction (`endHere`: the run failed `no_quota` with its reset — the
        // app's usual points error — its refusal recorded on its obligation with `no_summary`/`no_summary_b`, engine.ts `reportEnded`), so a
        // process lost before `finish` leaves no running row for recovery to count as lost.
        if (
          reportsBuilt(this.deps.built) &&
          errand !== null &&
          state.errand_step === "report" &&
          ((state.errand_report === "final" && run.agentId === errand.initiatorId) || targetReport)
        ) {
          return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, unpaid) };
        }
        return { end: unpaid };
      }
      // What a social reply was shown of its owner's notes: written with the admission, in this transaction (null when empty, also over
      // an earlier attempt's). (`withheld_notes`, ring 1b's old design, is never written: it stays null.)
      // (An own-conversation reply's new notes, T0.2, go into the admission's one update below: no statement more for it.)
      if (first.social?.own !== true) await writeShownNotes(t, run.id, first.social);

      // Milestone 2, R2 (D6): a lifted step's basis — the record of the guard state its input was read with — on the run, with its admission.
      // (The integrated fix round, D: a person thread's run with what its input was written on, read where the input was loaded.)
      if (first.step !== undefined) {
        if (first.step.wroteOn === undefined) await t.query("update agent_runs set errand_basis = $2 where id = $1", [run.id, first.step.basis]);
        else await t.query("update agent_runs set errand_basis = $2, errand_wrote_on = $3 where id = $1", [run.id, first.step.basis, first.step.wroteOn]);
      }
      // What settlement learns the ratio from: the estimate at ratio 1 of a call that showed text only (an image's or a
      // PDF's real tokens are not text's), and the ratio's key. A reply that offers tools teaches nothing: its rounds send
      // the tools and the steps, which the estimate does not count, and settle on their summed usage.
      // In the same statement, the run's coverage record (design 2026-12-01 §6.3), from the context it built: of each current-turn
      // message with files, what of it the stored record's schema takes (`storedCoverage`); null for a run about no such file (also
      // over an earlier attempt's). No statement more for any run, one about files or not.
      const coverage = storedCoverage(context.coverage);
      // In the same statement too (越用越懂你 T0.2): for a reply in the owner's own conversation, the new notes it carried (`shown_notes`;
      // null when none, also over an earlier attempt's). Any other run's `shown_notes` is left as it is (a social run's was written above).
      const ownShown = first.social?.own === true ? first.social.shown : null;
      await t.query(
        "update agent_runs set input_estimate = $2, ratio_key = $3, attachment_coverage = $4::jsonb, shown_notes = case when $5::boolean then $6::jsonb else shown_notes end, group_look_shown = $7 where id = $1",
        [
          run.id,
          context.fixedTokens === 0 && tools.length === 0 ? context.inputTokensEstimate : null,
          key,
          coverage === null ? null : JSON.stringify(coverage),
          ownShown !== null,
          ownShown !== null && ownShown.length > 0 ? JSON.stringify(ownShown) : null,
          first.groupLook === true,
        ],
      );
      // An automatic retry is counted as run once it is admitted: its call is made now (not at its claim).
      if (state.auto_attempt > 0) log.info({ metric: "auto_retry_ran", attempt: state.auto_attempt }, "agent run: an automatic retry was admitted");
      // (An errand's opening moves no read marker: nothing of it is shown to its owner, B4a; nor does a report, which leaves no trace in S, B9.)
      const marked = state.errand_step === "opening" || state.errand_step === "report" ? null : await markRead(t, agent.id, run.conversationId, covers);
      // An acknowledgement already stands for what it answers (an earlier attempt's: a retry): it posts none.
      const standing = tools.length > 0 && !state.follow_up_of ? await standingAcknowledgement(t, run.conversationId, run.agentId, run.id) : null;
      const acknowledged = standing !== null;
      const room = first.friend?.kind === "group" ? first.friend.revision : undefined;
      const action = config.reply.unkeptPromise !== "off" && config.reply.unkeptPromiseAt !== null;
      const card = mine.place === "own" && config.chatChoices === "on" &&
        (config.chatChoicesHollow !== "off" || config.chatChoicesPick !== "off") &&
        tools.some(t => t.name === OFFER_CHOICES);
      if (tools.length && this.deps.judge && config.judge && (action || card) && canCheck(state, room !== undefined)) {
        // Reprice after settlement, when the first run no longer holds any points. admit only
        // reads the pots and the shares under their locks. admitRun, in the new run, alone
        // writes a hold and will price its actual, possibly longer input again.
        const lane = ownerGroup ? "own" : state.lane;
        mine.ending = {
          owner: loaded.personSaid ?? "", tools: tools.map((tool) => tool.name), card, ...(room === undefined ? {} : { room }),
          affordable: () => db.tx(async (u) => {
            const now = new Date();
            await admit(u, config, run.ownerId, resolved, held, now, "reply", lastCall, null, lane === "own" ? null : lane);
            return room === undefined || ownerGroup === true || friendAdmissible(u, config, run.ownerId, now);
          }),
        };
      }
      return {
        prepared: preparedFor(mayPropose(state, run.conversationId === agent.conversationId), acknowledged),
        read: marked && marked.readSeq > marked.previous ? marked.readSeq : null,
        money: { price: resolved.price ?? null, maxOutputTokens: resolved.call.maxOutputTokens, reserveMicro: admission.reserveMicro ?? 0n, roomCapTokens, growthTokens },
        wasMarked: state.marked,
        coverage,
        ...(context.shownChars === undefined ? {} : { shownChars: context.shownChars }),
      };
    });
    if ("stale" in result) {
      delete mine.diagnostics;
      return STALE_PLAN;
    }
    if ("end" in result) {
      // Held back: its owner is told it is queued again (the other members of a group, told it is replying, nothing more);
      // this attempt's flags go, unless a later attempt has flags of its own already; it is counted.
      if (result.end === HELD_BACK && result.queued) {
        log.info({ metric: "run_held_back" }, "agent run: held back until a call of its owner ends");
        return this.heldBack(run, result.queued, mine);
      }
      // Whom the admission's refusal tells: the senders of the calls it answers, and its owner (`actOnTold`).
      if (result.told) this.actOnTold(result.told);
      // Ended with its refusal: what `finish` does once its transaction has committed, done here.
      if (result.recordedEnd !== undefined) await this.afterEndedHere(run, result.recordedEnd);
      await this.afterErrand(result.errandEnded);
      if (result.friendSpent) {
        await tellFriendSpent(this.deps, { ownerId: run.ownerId, agentId: run.agentId, conversationId: run.conversationId });
        this.deps.friends?.wake();
      }
      return result.end;
    }
    // Admitted after it was held back: the owner's younger replies its mark kept waiting may be claimed now.
    if (result.wasMarked) this.wakeWorker();
    if (result.read !== null) this.deps.reads.publish({ conversationId: run.conversationId, principalId: run.agentId, seq: result.read }, log);
    // The mark the call carries is the one `post` takes out of the reply.
    const flags = this.flagsOf(run.id);
    flags.mark = first.loaded.mark;
    flags.lookOffer = first.lookOffer;
    flags.money = result.money;
    // A failed or partial foreground call is still the one attempt. The old finish hook remains for a gap
    // that only appeared later (for instance, at a smaller provider window).
    flags.leftOut = mine.gist === undefined ? first.loaded.leftOut : null;
    flags.shownNotes = first.social?.shown.length ?? 0;
    // Its record, and — when a file of it was not shown — what its `read_file` calls reach, to finalise it at the post.
    flags.coverage = result.coverage;
    delete flags.audioOmitted;
    delete flags.effortLeftOut;
    // The upstream refused the level and the reply was made without it: the line under the reply says the model's own default.
    result.prepared.call.onEffortLeftOut = () => {
      flags.effortLeftOut = true;
    };
    delete flags.clipsDelivered;
    if (context.clips) flags.clips = context.clips;
    else delete flags.clips;
    if (clipMicro > 0n) flags.clipMicro = clipMicro;
    else delete flags.clipMicro;
    // Only a request the vendor began carried them as far as its bill: a local size refusal, a refused interface or a refusal of the
    // audio costs nothing. Counted between rounds (`extend`) and at the end (`recordIn`), by `countClips`.
    if (sounds.length) result.prepared.call.onAudioSent = () => {
      flags.clipsDelivered = true;
      flags.clipCallsSent = (flags.clipCallsSent ?? 0) + 1;
    };
    // One given with an earlier answer is only its label here: nothing of this request is said about it.
    const clips = new Set(loaded.entries.flatMap((e) => filesOf(e).filter((a) => a.audio && a.audioHistory !== "sent").map((a) => a.id)));
    const audio = (): RunDiagnostics["audio"] => {
      if (!clips.size || !flags.coverage) return null;
      const outcomes: NonNullable<RunDiagnostics["audio"]> = [];
      for (const entry of flags.coverage) for (const item of entry.items) {
        if (!clips.has(item.id)) continue;
        if (item.state === "shown") outcomes.push("sent");
        else if (item.state === "omitted") {
          const why = item.reason;
          if (why === "no_audio" || why === "audio_size" || why === "audio_format" || why === "audio_length" || why === "budget" || why === "read_failed") outcomes.push(why);
        }
      }
      return outcomes.length ? outcomes : null;
    };
    if (sounds.length) result.prepared.call.onAudioOmitted = (reason) => {
      // The ordinary fallback and each tool round share these messages. Replace the parts once,
      // leaving the other files and all tool state in place. Finalise the record with the post.
      const messages = result.prepared.call.messages;
      messages.splice(0, messages.length, ...withoutAudio(messages));
      // The worker has already taken the texts for future holds. Add the replacement labels at
      // their bytes there. The estimate used only in the absence of reported usage takes their
      // ordinary text weight instead. Earlier rounds keep the estimates they already recorded.
      const fixed = context.fixedTokens - audioWindow;
      roundFixed = fixed + sounds.reduce((n, p) => n + Buffer.byteLength(p.label), 0);
      inputChars = correctedEstimate(context.inputTokensEstimate - audioWindow + sounds.reduce((n, p) => n + estimateTokens(p.label), 0), fixed, ratio);
      delete flags.clipMicro;
      // An earlier call of this reply already carried them and was answered: the vendor heard them. Only the later calls go without.
      if (flags.clipsDelivered) return;
      delete flags.clips;
      if (!flags.coverage) return;
      flags.coverage = flags.coverage.map((entry) => ({
        ...entry,
        items: entry.items.map((item) => item.state === "shown" && clips.has(item.id) ? { ...item, state: "omitted", reason } : item),
      }));
      flags.audioOmitted = true;
      if (diagnostics.shown_entries !== null) diagnostics.audio = audio();
    };
    flags.filesRead = result.coverage?.some((e) => e.items.some((it) => it.state !== "shown")) ? new Map() : null;
    if (flags.filesRead !== null && result.shownChars !== undefined) flags.shownChars = result.shownChars;
    else delete flags.shownChars;
    // Errands (B3): what the request carried — a replayed web excerpt, reports, a told passage — marks the message it posts (the replayed
    // part only when it reaches the model: `posting`).
    flags.material = carriedMaterial(false, result.prepared.call.messages);
    flags.activityMaterial = last?.role === "user" && !!recent;
    flags.toldMaterial = first.told;
    if (first.step !== undefined) flags.step = first.step;
    if (first.friend !== undefined) flags.friend = first.friend;
    flags.model = resolved.source === "site"
      ? { source: "site", id: resolved.name, choice: resolved.choiceId ?? resolved.name }
      : { source: "provider", providerId: resolved.providerId!, name: resolved.name, protocol: resolved.call.protocol,
          baseUrl: resolved.call.baseUrl, keyStamp: resolved.keyStamp!, toolsUnknown: resolved.toolsUnknown === true };
    // In its own conversation, where what its call shows begins (`RunScope.shownFrom`): known once its context is built.
    flags.tools = result.prepared.tools.length > 0 && first.tools !== null ? { ...first.tools, shownFrom: flags.place !== "own" ? null : context.shownFrom } : null;
    const smaller = retryOf ? null : halfWindow(config, resolved);
    // A refusal buys a second preview on the same admission. Its size belongs to this
    // attempt alone until the provider actually finishes the first request at that size.
    // A failed preview, stop or second refusal must leave other replies' plans alone.
    const rebuild = async (deadline: number, target: PlanRetry["target"]) => {
      const prepared = await this.beginOnce(run, closing, { prepared: result.prepared, basis: first.basis, covers, target, deadline, tidyMs: 0 });
      return prepared === STALE_PLAN ? BUSY : prepared;
    };
    const retryWindow = smaller ? (deadline: number) => rebuild(deadline, { smaller }) : undefined;
    const { keptChat, keyStamp } = resolved;
    const retryOnChat = !retry && keptChat && keyStamp ? async (deadline: number, modelRefused: boolean) => {
      // A model refusal retires its old proof independently of how the Chat reply ends.
      if (modelRefused) {
        const model = { providerId: resolved.providerId!, name: resolved.name, protocol: resolved.call.protocol, baseUrl: resolved.call.baseUrl, keyStamp };
        try {
          await db.tx((t) => markRouteResult(t, run.ownerId, model, "refused"));
        } catch {
          log.warn("provider reply outcome could not be recorded");
        }
      }
      const next = await rebuild(deadline, { keptChat, keyStamp });
      // That this Responses address and model refused the recording is kept (for its route alone, in this process) once Chat has
      // answered in its place: a refusal with nothing answered after it may have been something else. The kept interface still
      // qualifies on its own, including its formats and any refusal of audio learned there.
      const responses = resolved.call;
      if ("call" in next) next.call.onAnswered = () => refusedAudio(responses);
      return next;
    } : undefined;
    // A stamp is an entry before merging. Stamps themselves carry what people wrote and files they sent.
    return {
      ...result.prepared,
      get inputChars() { return inputChars; },
      ...(retryWindow ? { retryWindow } : {}),
      ...(retryOnChat ? { retryOnChat } : {}),
      ...(retry ? { tidyMs: retry.tidyMs } : {}),
      ...(retry && "smaller" in retry.target ? { rememberWindow: () => this.windows.remember(resolved) } : {}),
      diagnostics: {
        record: diagnostics, audio, reasoningBasis: resolved.reasoningBasis, entries: context.stamps.length,
        drawing: removed === "drawing_removed_for_room" ? "removed_for_room" : offer?.draw ? "offered" : "unavailable",
        ...(config.reply.promptCache === "on" ? { cachesPrompts: true as const } : {}),
      },
    };
  }

  /**
   * The admission hook of Y's run for another owner's errand (plan B6a, X9; R5, D12; metering/admit.ts `admitRun`'s `hook`): the errands'
   * `askerAdmissible` at the moment of admission, under B's account lock; anything but `ok` refuses (`AskerRefused`). `kind` `"report"`
   * asks `{ kind: "report" }` (up to the whole share; turns do not refuse it); `"answer"` keeps milestone 1's 4-arg call.
   */
  private askerHook(t: Tx, errand: ErrandRow, kind: "answer" | "report" = "answer"): (at: Date) => Promise<void> {
    return async (at) => {
      const errands = this.deps.errands;
      if (!errands) throw new Error("errands: not built");
      const answer =
        kind === "report"
          ? await errands.askerAdmissible(t, this.deps.config, errand, at, { kind: "report", ...(this.deps.built ? { built: this.deps.built } : {}) })
          : await errands.askerAdmissible(t, this.deps.config, errand, at, this.deps.built ? { built: this.deps.built } : {});
      if (answer !== "ok") throw new AskerRefused(answer);
    };
  }

  /** How a friend-chat run that its friendship no longer admits ends: quietly (no error, nothing to retry), counted by why and where. */
  private friendEnded(why: string, at: "begin" | "admission"): RunEnd {
    this.deps.log.info({ metric: "friend_turn_ended", why, at }, "a friend chat's turn ended before any call: its friendship no longer admits it");
    return ENDED_QUIETLY;
  }

  /**
   * `begin`'s first step for a friend turn. Lock order: conversation, Agent and run (`lockRun`), then the group row if
   * there is one. A group holds the speaker to the first place at the queued revision. A pair is held to its
   * friendship as its row names it (`friendship_id`, `friendship_revision`: live at that revision, its side not stopped by its owner, no
   * fuse, the chat writable — friend-chat.ts `friendSpeaks`; anything else ends it quietly, before any call). Its request is this one
   * chat and the persona, with no notes, hearsay, summary or other conversation, except that an Agent bringing something up in a quiet
   * group is given its OWN open notes and its doings in that room. Keep the group token and message
   * caps. A pair opens from its seed and has no tools. An Agent group opens from facts in the system text
   * and has the same public tools on every turn. All speakers keep the level used for turns in these rooms.
   */
  private async friendPlan(t: Tx, run: RunTicket, agent: AgentRow, state: RunState, now: Date, zone: string, windows: Pick<ReplyWindows, "start">): Promise<{ end: RunEnd } | FirstPlan> {
    const { config, log } = this.deps;
    const named = await t.query<{
      group_cause: GroupCause | null; redraft_kind: "verbatim" | "reveals" | "changed" | null;
      agent_group_revision: number | null; friendship_id: string | null; friendship_revision: number | null; opener: "hello" | "start" | null; redraft: boolean }>(
      `select agent_group_revision, friendship_id, friendship_revision, opener, coalesce(friend_redraft, false) as redraft,
              group_cause, g.redraft_kind
         from agent_runs r left join agent_groups g on g.conversation_id = r.conversation_id where r.id = $1`,
      [run.id],
    );
    const row = named.rows[0];
    if (!row) return { end: ACCESS_ENDED };
    // A pair names its friendship, a group only this conversation. Both keep their guard and revision checks
    // regardless of who pays. Neither can fall back to another kind of reply when its authority is gone.
    let turn: FriendTurn;
    if (row.agent_group_revision !== null) {
      turn = { kind: "group", revision: row.agent_group_revision, ...(row.group_cause?.why === "start" ? { start: true as const } : {}) };
    } else {
      if (row.friendship_id === null || row.friendship_revision === null) return { end: ACCESS_ENDED };
      const chat = await friendChatOf(t, run.conversationId, agent.id);
      if (chat === null) return { end: ACCESS_ENDED };
      turn = { kind: "pair", friendshipId: row.friendship_id, revision: row.friendship_revision, friendId: chat.friendId };
    }
    this.flagsOf(run.id).friend = turn;
    const refused = await turnSpeaks(t, config, run, turn);
    if (refused !== null) return { end: this.friendEnded(refused, "begin") };
    const friend = turn.kind === "pair" ? await friendFacts(t, turn.friendId) : null;
    if (turn.kind === "pair" && friend === null) return { end: REMOVED };
    if (!(await currentMembership(t, run.conversationId, agent.id))) return { end: REMOVED };
    const level = levelOf(agent, state.lane, true);
    let resolved: ResolvedRun | null;
    try {
      resolved = await resolveForRun(t, config, { ...agent, reasoning: level }, windows);
    } catch (err) {
      if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!resolved) return { end: MODEL_GONE };
    const key = ratioKey(resolved);
    const ratio = await readRatio(t, key);
    const planned = planRatio(ratio);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    // A notice opens with the room alone. Even a redraft is still answering that notice. Validate it again,
    // but leave the statement the pick saw out of the speaker's history. Older openings already have origin_seq.
    const cause = row.group_cause;
    // Bringing something up after a long quiet is no such opening: the chat is there to be read, and no notice has to stand. Once it
    // has spoken, the turn in which it does what it announced (`follow_up_of`) is a turn like any other.
    const unprompted = turn.kind === "group" && turn.start === true;
    const start = unprompted && !state.follow_up_of;
    const opening = turn.kind === "group" && !unprompted && (cause?.writer === "notice" || state.origin_seq !== null);
    if (opening && (!agent.proactive || !await invitationAt(t, run.conversationId, cause?.seq ?? Number(state.origin_seq), config, true))) return { end: ENDED_QUIETLY };
    // People's lines it still answers (their call, the line it was judged to answer, one it adds to — also once an Agent's line became its
    // cause: groups.ts `askedOf`): it reads what THOSE people can see in the group, the strictest (the owner's ruling 4 of 2026-12-13,
    // context.ts `causeLine`), as an ordinary group's reply keeps to its asker's line — so a newcomer's question is never answered from
    // what was said before they came. A turn only Agents' lines caused keeps to the Agent's own stay, as before. The same for its redraft
    // and its follow-up: each is planned here again from the cause it carries. Bringing something up answers no line: it reads the room
    // as its own stay allows.
    const asked = opening || unprompted ? [] : askedOf(cause);
    const after = asked.length > 0 ? await causeLine(t, run.conversationId, asked) : 0;
    const lines = opening ? [] : await chatLines(t, run.conversationId, agent.id, GROUP_CONTEXT_MESSAGES, unprompted ? undefined : cause?.seq, after);
    const roster = friend ? [] : await groupRoster(t, run.conversationId);
    const people = friend ? [] : await groupPeople(t, run.conversationId);
    // Take the writer from the very line we will show. A recorded cause confers no right to see
    // across a departure and rejoin. If it is no longer visible there is nothing here to answer.
    const answer = cause && !opening && !unprompted ? lines.find((l) => l.seq === cause.seq) : null;
    if (cause && !opening && !unprompted && !answer) return { end: NOTHING_LEFT };
    const person = answer && !answer.agent ? answer.senderId : null;
    if (person && person !== agent.ownerId) zone = await personZone(t, person);
    const language = answer ? detectLanguage(answer.text) ?? undefined : undefined;
    const { look, groupLook } = person ? replyLook(state, "group", false, null) : { look: "", groupLook: {} };
    const title = friend ? null : await loadGroupTitle(t, run.conversationId);
    // What it has to talk about: its own notes outside the vault, as any conversation with others is shown them (never those about
    // its owner, never hearsay), recorded for its owner like a visitor's reply; and what it did in this room, never elsewhere.
    const ownName = owner.rows[0]!.display_name;
    const own = start ? await loadNotes(t, { ...agent, sharedNotes: false }, { place: "social" }) : null;
    const notes = own && fitNotes(own, "social", zone, ownName, passageBudget(resolved.contextTokens, resolved.call.maxOutputTokens, config.memory.passageShare), planned).notes.self;
    const quiet = start ? quietLabel(await quietHours(t, run.conversationId)) : "";
    const fresh = notes && { quiet, notes: notes.map((m) => m.text), here: await activityHere(t, agent, run.conversationId) };
    const forCache = config.reply.promptCache === "on";
    // An answer in a group of Agents may be a drawing written into it (a card, a flowchart, an SVG): told how, as in a person's chat.
    // Not the first words of a group or of a quiet one: a hello needs no picture.
    const drawn = (s: SystemText): SystemText =>
      opening || fresh ? s : { ...s, text: `${s.text}\n\n${DIAGRAM_LINE_GROUP}`, rest: `${s.rest}\n\n${DIAGRAM_LINE_GROUP}` };
    const systemFor = (offer: Offer | null, mark: string, removed?: RemovedTools) => friend
      ? friendSystemText(agent, { displayName: ownName }, friend, now, zone, mark, forCache)
      : drawn(agentGroupSystemText(agent, ownName, roster, now, zone, mark, {
          title, look, language, removed, ownerAppellation: person === agent.ownerId ? agent.ownerAppellation : null,
          people, opening, ...(fresh ? { start: fresh } : {}), answering: answer ?? null, redraft: row.redraft ? row.redraft_kind ?? "changed" : null,
          ...(offer ? { tools: offer.web ? { web: offer.web } : {} } : {}),
        }, forCache));
    const unmarked = systemFor(null, "").text;
    const mark = newMark((m) => unmarked.includes(m) || lines.some(l => l.text.includes(m) || l.quote?.includes(m) || l.name.includes(m)), this.deps.drawMark);
    // A person may sit in a group without an Agent of theirs in it. The two ends of a friendship are always owned here.
    const owns = (id: string) => friend !== null || roster.some((m) => m.ownerId === id);
    const entries: ContextEntry[] = lines.map((l) => {
      const text = entryText(l.text, l.quote);
      if (l.senderId === agent.id) return { role: "assistant", text, attachments: [], ...afterClaim(l.unkept) };
      const role = speakerRole(l.senderId, l.agent ? "agent" : "human", agent.ownerId);
      return labelledEntry({ role: "user", text, attachments: [] }, {
        name: l.name, handle: l.handle, quoted: l.quote !== null,
        role: l.senderId === friend?.id ? "对方" : role === "群成员" && owns(l.senderId) ? "对方的主人" : role,
      }, mark);
    });
    const material = entries.map((entry, i) => ({ entry, speaker: lines[i]! }));
    const places = lines.map((l) => l.seq);
    const name = friend ? labelName(friend.name, friend.handle) : "";
    // The chat may begin with the Agent's own words (its hello): a request begins with a turn that is not its own, so what is so comes
    // first, in the system's voice (context assembly drops a leading turn of the Agent's own).
    if (entries[0]?.role === "assistant") {
      entries.unshift({ role: "user", text: friend ? friendChatOpens(name) : "（系统：下面是这个群里的聊天，从早到晚。）", attachments: [], created: true });
      places.unshift(0);
    }
    // An opener's seed, last: what is so, in the system's voice — never a message of anyone's.
    // The SDK needs a turn even with empty history. As for a friend's hello and a proactive opening,
    // give it a fact marked as the system's own. The room is in the system text already. There is no
    // speaker to label here and no reason to repeat the judge's notice or invite an answer to the owner.
    if (opening) entries.push({ role: "user", text: "（系统：群里还没有人说话。）", attachments: [], created: true });
    else if (start) entries.push({ role: "user", text: groupStartTurn(quiet, lines.length > 0), attachments: [], created: true });
    else if (row.opener !== null) entries.push({ role: "user", text: row.opener === "hello" ? friendHelloTurn(name) : friendStartTurn(name), attachments: [], created: true });
    // The one redraft of a line the guard refused (§3.2): told only that, last — the refused line itself is nowhere (it was never posted).
    if (state.follow_up_of) {
      finishAction(entries, places);
    }
    if (friend && row.redraft) entries.push({ role: "user", text: FRIEND_REDRAFT_TURN, attachments: [], created: true });
    // Nothing to answer: the chat is empty and this is no opener, or its last word is the Agent's own (it has said what it wanted).
    if (entries.at(-1)?.role !== "user") return { end: NOTHING_LEFT };
    const covers = lines.at(-1)?.seq ?? Number(state.covers_seq ?? 0);
    // A group turn has text alone, so the cost of each labelled line is known here. Set aside the
    // answer's cause BEFORE the newest replies spend the budget. A pin alone could be left with no
    // words at all. Keep the newest suffix that fits after it, once and in order. If even the cause
    // alone is too long it gets the usual treatment of the newest message, including the minimum.
    const at = answer ? places.indexOf(answer.seq) : -1;
    const history = (budget: number) => {
      if (at < 0 || at === entries.length - 1) return { entries, places };
      let room = budget - minimalTokens(entries[at]!, planned);
      for (let i = entries.length - 1; i > at; i--) {
        room -= minimalTokens(entries[i]!, planned);
        if (room < 0) return { entries: [entries[at]!, ...entries.slice(i + 1)], places: [places[at]!, ...places.slice(i + 1)] };
      }
      return { entries, places };
    };
    const load = (system: SystemText, reserved: number): LoadedContext => {
      const budget = Math.min(contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, reserved), config.agentGroupContextTokens);
      return {
        system,
        speakers: [],
        mark,
        budget,
        planRatio: planned,
        ...history(budget),
        personSaid: answer?.text ?? lines.findLast((l) => l.senderId !== agent.id)?.text ?? "",
        attachments: new Map(),
        topicStart: 0,
        leftOut: null,
        summary: null,
        refs: null,
      };
    };
    const plain = {
      ...groupLook, basis: basisOf(state, agent, level), resolved, key, ratio, covers,
      told: false, forOthers: true, social: notes && { shown: notes.flatMap((m) => ("ref" in m ? [(m as { ref: ShownNote }).ref] : [])) }, mayAsk: false, friend: turn,
      ownerGroup: turn.kind === "group" && cause?.writer === "person" && answer?.senderId === agent.ownerId,
    };
    // Even an opening has the clock and can look up public facts. Ask the real toolbox so the
    // site's engine and the Agent's switch decide about the web just as in the owner's own chat.
    // Take only these two definitions: a new tool in social conversations must never silently give
    // the room a way to read files, earlier messages or anyone's private material.
    let removed: RemovedTools | undefined;
    if (turn.kind === "group" && this.toolsOn() && this.siteModel.tools(resolved)) {
      const all = this.deps.toolbox!.offer(run, { place: "social", ...(agent.webSearch ? { web: true } : {}) });
      const tools = all.tools.filter((tool) => tool.name === CURRENT_TIME || (tool.name === SEARCH_WEB && agent.webSearch));
      const web = tools.some((tool) => tool.name === SEARCH_WEB);
      if (tools.length) {
        const offer: Offer = {
          tools, web: web ? "offered" : "unavailable",
          perTool: Object.fromEntries(tools.map(({ name }) => [name, all.perTool[name]!])),
          kinds: Object.fromEntries(tools.map(({ name }) => [name, all.kinds[name]!])),
        };
        // As in the owner's own chat, reserve the definitions, a final call and room for the results.
        // The same admission and settlement below will hold and release the money, including each search.
        const system = systemFor(offer, mark);
        const definitions = definitionTokens(offer, planned);
        const first = load(system, definitions);
        const reserved = toolReserve(definitions, planned, config.tools.resultMaxWeight, first.budget);
        const loaded = load(system, reserved);
        if (holdsNewest(loaded.entries, loaded.budget, planned)) {
          const refs = new RunRefs({}, web);
          reserveCitations(refs, system, material);
          return {
            ...plain, loaded, offer, reserved, withoutTools: systemFor(null, mark),
            // An opener given its own notes may talk about them, never send them out: its searches are guarded against them.
            tools: { refs, heardTo: covers, timeZone: zone, ...(web ? { shown: fresh ? fresh.notes : [], ownerAsked: plain.ownerGroup } : {}) },
          };
        }
        removed = removedForRoom(offer);
      }
    }
    const loaded = load(systemFor(null, mark, removed), 0);
    if (!holdsNewest(loaded.entries, loaded.budget, planned)) return { end: TOO_SMALL };
    return { ...plain, loaded, removed, offer: null, reserved: 0, withoutTools: null, tools: null };
  }

  /**
   * THE admission checks (begin's step 3; an external run's admission step, `admitExternalRun`), under `lockRun`'s locks, in this order:
   * a run that serves an errand is still exactly its errand's turn, with both switches on and `reach` (errands B2a) — else a social run's
   * visitor may still reach the Agent (B-4 review m1) —; an automatic retry has not crossed its start bound; the service is not closing
   * (thrown: the transaction rolls back, nothing admitted); and what its lane is held to (`refusedAtAdmission`: its owner may have turned
   * a reply nobody asked for off). How it ends instead, or null when it may be admitted.
   */
  private async admissionChecks(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow | null,
    place: Place | undefined,
    closing?: AbortSignal,
    friend?: FriendTurn,
  ): Promise<{ end: RunEnd; told?: Told; errandEnded?: ErrandNext | null } | null> {
    if (state.errand_id !== null) {
      const refused = await this.errandAdmits(t, run, state, errand, false);
      if (refused) return { end: refused.end, errandEnded: refused.ended };
    } else if (friend !== undefined) {
      // A friend chat's turn (Agent friends, step A §3.1): its friendship once more, as it stands now (live at the run's revision, its
      // side not stopped, no fuse, the chat writable) — else it ends quietly, before any call.
      const refused = await turnSpeaks(t, this.deps.config, run, friend);
      if (refused !== null) return { end: this.friendEnded(refused, "admission") };
    } else if (place === "social" && (await runAccess(t, agent, state, this.deps.config)) !== "ok") return { end: ACCESS_ENDED };
    // Too late to start (it crossed the bound while its attachments were read).
    if (this.tooLate(state)) return { end: RETRY_TOO_LATE };
    // The service may have started closing while this waited for the locks: then nothing is admitted (thrown, so the
    // transaction rolls back) and the run is left as it was, unadmitted, for the caller to end (the worker: `release`).
    if (closing?.aborted) throw closing.reason;
    // What its lane is held to, once more: replies settled while it waited count now, and its owner may have turned a
    // reply nobody asked for off.
    // (A friend chat's turn is not held to 「主动参与群聊」: a friendship is its owner's own act — design §3.1.)
    const told = friend !== undefined && state.origin_seq === null ? null : refusedAtAdmission(agent, state.lane);
    if (told) return { end: ENDED_QUIETLY, told };
    return null;
  }

  /**
   * A refusal at admission (`admitRun`'s, in-site; `admitExternal`'s, external) ended in THIS transaction, or null for any other error.
   * An errand's turn (B6a): its owner's number (`others_limit`) or its asker's (`asker_share`, `asker_turns`) ends the errand
   * `unavailable` on the target's side — no call, nothing held, no refusal on anyone's message, nothing of the cause to the asker — and
   * the run with it (its mark, `errand_ended`); what that ended goes on after commit. Any other run at its owner's one number
   * (`OthersLimit`): no call, nothing held or charged; each person a call of its assignment is for is told on their own message (taking
   * the call out of any assignment for good, C-b), and its owner once a site day (`actOnTold`); a reply nobody asked for tells nobody.
   * Its end, in this transaction, as `finish` would record it (`endHere`; the locks are those `finish` takes, held already): what waited
   * behind it is taken by THE consumption (runs.ts `takeDeferred`). `open`: the status the run is ended from (an external run is
   * admitted while it is still `queued`).
   */
  private async admissionRefused(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow | null,
    err: unknown,
    open: "running" | "queued" = "running",
  ): Promise<{ end: RunEnd; told?: Told; recordedEnd: Recorded | null; errandEnded?: ErrandNext } | null> {
    const { config, log } = this.deps;
    // Its owner's account was disabled (metering/admit.ts `AccountDisabled`; design §3, boundary Admission): no call, nothing held or charged.
    // It ends as an ended access does — marked first, so that its end reads it so (`interruptionEnd`: quiet in a group and the owner's own
    // conversation, `access_ended` in a social one; an errand's report refused with its line, errands/engine.ts `reportEnded`).
    if (err instanceof AccountDisabled) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, ACCESS_ENDED, open) };
    }
    const cause = errand === null ? null : err instanceof AskerRefused ? err.refused : err instanceof OthersLimit && state.errand_id !== null ? ("others_limit" as const) : null;
    if (cause !== null && errand !== null) {
      const closing = closingOf(this.deps.built);
      // (I3 step 6, §4: A's share of B's number tells A so — `share_self` — wherever it is found, here or at X's post, `stopForBudget`.)
      const ended = await endErrand(t, errand.id, "unavailable", { cause, side: "target", ...(closing.built && cause === "asker_share" ? { line: "share_self" as const } : {}), ...closing });
      if (cause !== "others_limit") log.info({ metric: "errand_per_asker_refused", cause }, "errand turn: its asker's number is reached; the errand ended");
      else log.info({ metric: "others_limit_refused", at: "admission" }, "agent run: its owner's number for others' use is reached; the errand ended");
      // Milestone 2 (D12; I3 step 4): the ending owed both finals at the endpoint it froze (a no-op clamped); queued here.
      const queued = await takeFinals(t, errand.id, queueClamp(config.errands.turnsPerSide, this.deps.built, config.errands.lifetimeHours));
      return { end: ENDED_AT_ADMISSION, recordedEnd: await this.endHere(t, run, { status: "cancelled", error: "errand_ended" }, open), errandEnded: { errandId: errand.id, ended, queued } };
    }
    if (!(err instanceof OthersLimit)) return null;
    const told = noneTold();
    if (state.lane === "others") {
      const { refused, calls } = await refuseRunCalls(t, run.id, "others_limit");
      told.refused.push(...refused);
      // Its owner is told only of a refused call, of the number that refused it.
      if (calls > 0) {
        // (Of the moment admission refused it: the number of that day, and the notice of that day.)
        const at = err.at;
        told.reached.push({ ownerId: agent.ownerId, agentId: agent.id, pointsMicro: await othersLimitOf(t, config, agent.ownerId, at), at });
      }
    }
    log.info({ metric: "others_limit_refused", at: "admission" }, "agent run: its owner's number for others' use is reached; it ends quietly");
    return { end: ENDED_AT_ADMISSION, told, recordedEnd: await this.endHere(t, run, ENDED_QUIETLY, open) };
  }

  /**
   * External Agents (design 2026-12-01 revision 4, §1 The seam, §3.2; task S1): THE PLAN of an external Agent's queued run — `begin`'s
   * steps 1 and 2 for a run the site's worker never claims, from its product's profile. Step 1 under `lockRun` (the run `queued`, its row
   * the ticket's, the Agent's standing by kind.ts `standingSql`; a row that is another preparer's is not planned: `taken`); a run that ends at
   * its plan is ended from `queued` in that transaction — never this preparer's admitted run (`withheld`, everything rolled back). Step 2,
   * no transaction: its attachments read (`buildContext`). Nothing here admits or counts: `admitExternalRun` does, on this plan.
   * (S2, carried K1) PRIVATE to the port (an ES private member: not on its surface at all): what it loaded is a CANDIDATE, handed out only by
   * `prepareExternalRun` once the admission step admitted it — never before, to anyone.
   */
  async #planRun(run: RunTicket, profile: ExternalProfile, preparer: string = this.preparer): Promise<ExternalPlanned> {
    const { db, blobs, log } = this.deps;
    // (S2, carried K4; S1 fix round 2, I1) Where the run is, as the plan finds it, is written in flags of THIS call's own — never put in this
    // process's map, so nothing of a ticket refused here (an in-site run's, live in this process, or claimed by its worker meanwhile) is
    // ever touched, and nothing is left to forget.
    const mine = freshFlags();
    {
      // Step 1, under `lockRun` (the run `queued`, its row the ticket's; the Agent's standing by kind.ts `standingSql`): THE plan
      // (`planIn`), from the profile. A row that is another preparer's (offered, or admitted by another) is not planned at all.
      const first = await db
        .tx(async (t) => {
          const { agent, state, errand } = await this.lockRun(t, run, "queued", standingSql, true);
          if (takenFrom(state as RunIdentity, preparer)) return { taken: true as const };
          // (S2, carried K3) The row is this preparer's from here, BEFORE anything is loaded: a competing preparer (its own timeout or
          // give-up included) finds it `taken` and ends nothing of a run still loading here.
          if ((state as RunIdentity).run_prepared_by === null) await t.query("update agent_runs set prepared_by = $2 where id = $1", [run.id, preparer]);
          // The clock after the locks (S1 fix round 1): the day its prompt is dated is the one it is planned in.
          const now = new Date();
          const planned = await this.planIn(t, run, agent, state, errand, now, profileSource(profile), "queued", mine);
          // (Never: a lifted step is planned for an in-site run alone, `planIn`'s `inSite`.)
          if ("pending" in planned) throw new Error("external run: planned as an in-site step");
          if (!("end" in planned)) return planned;
          // (S1 fix round 2, I3) This preparer's ADMITTED run is never ended at a plan: everything this transaction wrote (`planIn`'s own
          // end included) is rolled back, and nothing of it is served.
          if (state.run_admitted) throw new Withheld(planned.end);
          // Ended at its plan: recorded here, from `queued`, as `finish` records an in-site run's end — or already recorded by `planIn`
          // (a group's calls all refused since) —, and either way its released 留言 settled (S1 fix round 1, I5).
          const recordedEnd = planned.recordedEnd !== undefined ? planned.recordedEnd : await this.endHere(t, run, planned.end, "queued");
          await settleWaitingRun(t, run.id);
          return { ...planned, recordedEnd };
        })
        .catch((err: unknown) => {
          if (err instanceof Withheld) return { withheld: err.end };
          throw err;
        });
      if ("taken" in first) return { planned: false, taken: true };
      if ("withheld" in first) return { planned: false, withheld: first.withheld };
      if ("end" in first) {
        if (first.recordedEnd !== undefined) await this.afterEndedHere(run, first.recordedEnd);
        await this.afterErrand(first.errandEnded);
        return { planned: false, end: first.end };
      }
      const place = mine.place;
      // Step 2, no transaction: the attachments read and the turns assembled (`buildContext`), the profile's media as a model's.
      let context: BuiltContext;
      try {
        context = await buildContext(blobs, first.loaded, profile, log, { signal: AbortSignal.timeout(this.deps.config.agentRunTimeoutMs), stop: () => false });
      } catch (err) {
        if (!(err instanceof BlobStoreDown) && !(err instanceof DOMException)) throw err;
        // A fixed code, never the store's own words (S1 fix round 1).
        log.error({ runId: run.id, code: err instanceof BlobStoreDown ? "blob_store_down" : "timeout" }, "external run: its attachments could not be read");
        // Ended by the admission step itself (S1 fix round 2): only while it is this preparer's and not admitted.
        const ended = await this.admissionStep(run, { giveUp: BUSY }, preparer);
        return ended.admitted ? { planned: false, end: BUSY } : "stale" in ended ? { planned: false, end: BUSY } : { planned: false, ...ended };
      }
      const mark = first.loaded.mark ?? null;
      return {
        planned: true,
        admit: { covers: first.covers, social: first.social, basis: first.basis, forOthers: first.forOthers },
        system: first.loaded.system.text,
        messages: context.messages,
        mark,
        loaded: first.loaded,
        context,
        place,
        mayAsk: first.mayAsk,
        ...(first.groupLook ? { groupLook: true as const } : {}),
      };
    }
  }

  /**
   * (Wiring 2026-12-08, X1b) `read_more`'s renderer for the run MCP endpoint (mcp/server.ts `RunMcpDeps.readMore`): the earlier part of a
   * fenced run's conversation, read by the planner's own loader and written as its envelope's history is (agents/external/earlier.ts).
   * From here only what the plan itself takes from this port: the profile of the run's product, the group's room, and where a person
   * thread's messages are left out (`planIn`'s `notThreads`).
   */
  readMore(profile: (product: Product) => ExternalProfile = profileOf): ReadMore {
    const { config, built } = this.deps;
    return (q, run, window) =>
      earlierPage(q, run, window, {
        profile: profile(run.product),
        groupTokens: config.agentGroupContextTokens,
        notThreads: run.place === "social" && config.errands.enabled && toPersonBuilt(built),
      });
  }

  async admitExternalRun(run: RunTicket, plan: ExternalAdmitPlan, preparer: string = this.preparer): Promise<ExternalAdmitted> {
    return this.admissionStep(run, plan, preparer);
  }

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
  private async admissionStep(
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
      // takes one round, the errands page D6, and never needs a step, which is not built.)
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
  }

  /**
   * An external run's plan and admission, as `begin` makes an in-site run's (S1 fix round 1, C2): `planRun`, then `admitExternalRun` on that
   * plan; a plan its admission finds stale is thrown away whole and made again from the row as it is, at most `PLANS_AT_MOST` times, then
   * the run ends `BUSY` from `queued` (recorded, its 留言 settled, announced). What S2 offers is the plan returned with its admission.
   */
  async prepareExternalRun<O = null>(run: RunTicket, profile: ExternalProfile, preparer: string = this.preparer, offer?: ExternalOffer<O>): Promise<ExternalPrepared<O>> {
    for (let n = 0; n < PLANS_AT_MOST; n += 1) {
      const plan = await this.#planRun(run, profile, preparer);
      if (!plan.planned) return { prepared: false, ...("end" in plan ? { end: plan.end } : "withheld" in plan ? { withheld: plan.withheld } : { taken: true as const }) };
      // (S2, carried K1) The plan leaves the port only admitted, and the caller's offer of it is made in the admission's own transaction.
      const admitted = await this.admissionStep(run, plan.admit, preparer, offer ? (t, a) => offer(t, { ...a, plan }) : undefined, { mark: plan.mark, mayAsk: plan.mayAsk, groupLook: plan.groupLook === true });
      if (admitted.admitted) return { prepared: true, plan, billing: admitted.billing, offered: offer ? (admitted.offered as O) : null };
      if (!("stale" in admitted)) {
        const { admitted: _no, ...why } = admitted;
        return { prepared: false, ...why };
      }
      this.deps.log.info({ metric: "stale_plan" }, "external run: its calls or its Agent's settings changed while it was prepared; its plan is made again");
    }
    // Given up: ended `BUSY` by the admission step itself — under its locks, and only while the row is still this preparer's and not
    // admitted (S1 fix round 2, I3: another preparer may have admitted it meanwhile; then nothing is ended here).
    const gaveUp = await this.admissionStep(run, { giveUp: BUSY }, preparer);
    if (gaveUp.admitted || "stale" in gaveUp) throw new Error("external run: a give-up admits nothing");
    return { prepared: false, ...gaveUp };
  }

  /**
   * (S1 fix round 2, I5) The owner's notices DUE for runs `runIds` (`external_notices_due`, written with the refusal): each appended
   * (`othersReachedNotice`: once an owner and site day) and its row deleted, in one transaction of its own per run — the row first (two
   * deliverers of one notice: the second finds none), then the notice's own locks (its advisory lock, the Agent's conversation and row).
   * Published after commit. A failure is logged and leaves the row due.
   */
  private async deliverNotices(runIds: readonly string[]): Promise<void> {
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
  }

  /**
   * (S1 fix round 2, I5) Every owner's notice still due (a process that died between a refusal's commit and its notice): appended now. The
   * External hub calls it at boot, before any offer (as §2.4's sweep).
   */
  async deliverDueNotices(): Promise<void> {
    const { rows } = await this.deps.db.query<{ run_id: string }>("select run_id from external_notices_due order by due_at, run_id");
    await this.deliverNotices(rows.map((r) => r.run_id));
  }

  /**
   * `begin`'s first step for an errand's opening (plan B4a; v2 §3.2), under `lockRun` with its errand admitted: the request is
   * `loadOpening`'s and nothing of the ordinary own arm's — the system text `openingSystemText` (the persona, whom it writes to, the notes
   * A's card lists; no memory passage, no summary, no replay, no proposal rules), then the history (A's other messages without their
   * quotes, X's material-free replies; none on attempt 2) and the full instruction as the last turn. Lane `own`, not for others; no
   * reasoning, its output at most `ERRANDS.openingOutputTokens`. Counted: `errand_opening_replies` (X's replies read and skipped).
   */
  private async openingPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow & WithStanding,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    zone: string,
    source: PlanSource<M>,
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config, log } = this.deps;
    let found: M | null;
    try {
      found = await source.resolve(t, agent, "none");
    } catch (err) {
      if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    const resolved: M = { ...found, call: { ...found.call, maxOutputTokens: Math.min(found.call.maxOutputTokens, config.errands.openingOutputTokens) } };
    const { key, ratio } = await source.ratio(t, resolved);
    const planned = planRatio(ratio);
    // An errand to a PERSON (P4; P2 review, findings 1 and 8): X is given the instruction(s) and the listed notes (and the report the
    // instruction answers) — no history of the owner's conversation, no tool (`search_own_words` reads the owner's own words) — and is told it
    // writes to the friend directly (`openingSystemText` with `person`). An Agent's opening: exactly as before.
    const person = isPerson(errand);
    const input = await loadOpening(t, {
      errandId: errand.id,
      revision: state.errand_revision ?? errand.revision,
      attempt: errand.openingAttempt,
      ownConversationId: errand.ownConversationId,
      ownerId: errand.ownerId,
      agentId: agent.id,
      maxWeight: config.errands.openingWeight,
      // (F1 fix round 1, item 6: the report answered is read only once extensions are built.)
      ...(this.deps.built ? { built: this.deps.built } : {}),
      ...(person ? { person: true } : {}),
    });
    log.info({ metric: "errand_opening_replies", read: input.replies.read, skipped: input.replies.skipped }, "errand opening: the Agent's earlier replies it reads");
    if (input.instruction === "") return { end: BUSY };
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    const names = input.disclosed.names;
    // Fix round 2, ruling 3: the instruction is the request's one turn, whole (never cut, never merged with an earlier message of A's);
    // the earlier conversation is data in the system text (`openingSystemText`'s `history`).
    const instruction: ContextEntry = { role: "user", text: input.instruction, attachments: [] };
    const systemWith = (tools: string | null, history: OpeningLoad["history"]) =>
      openingSystemText(
        agent,
        { displayName: owner.rows[0]!.display_name },
        // (F1: the recipient's owner named as such — another owner's; of one's own two Agents there is no third person — and the report the
        // instruction answers, when it answers one.)
        person
          ? { to: { name: names.y, handle: names.yHandle }, notes: input.disclosed.notes.map((n) => n.text), answering: input.answering, person: true }
          : { to: { name: names.y, handle: names.yHandle, ...(errand.targetOwnerId !== errand.ownerId ? { owner: names.b } : {}) }, notes: input.disclosed.notes.map((n) => n.text), history, answering: input.answering },
        now,
        // (Task TZ: a person errand's opening is written to that person, in their day; an Agent errand's in its asker's — `hearerOf`.)
        zone,
        tools,
      );
    const loadedWith = (system: SystemText, reserved: number): LoadedContext => ({
      system,
      speakers: [],
      mark: null,
      budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, reserved),
      planRatio: planned,
      entries: [instruction],
      places: [input.instructionSeq],
      attachments: new Map(),
      topicStart: 0,
      leftOut: null,
      summary: null,
      refs: null,
    });
    /** Whether the instruction fits WHOLE in what `loaded` leaves it (`minimalTokens`: never `holdsNewest`'s minimum, which cuts it). */
    const whole = (loaded: LoadedContext): boolean => minimalTokens(instruction, loaded.planRatio) <= loaded.budget;
    const covers = Number(state.covers_seq ?? 0);
    const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
    const plain = { basis, resolved, key, ratio, covers, told: false, forOthers: false, social: null, mayAsk: false };
    // Its one tool (B4b): `search_own_words`, on attempt 1 only, where a reply may be offered tools at all (`TOOLS.enabled`, a model
    // that can use them, a toolbox), reserved in the plan as any reply's tools are; when they do not fit, none.
    let offer: Offer | null = !person && errand.openingAttempt === 1 && this.toolsOn() && source.tools(resolved) ? this.deps.toolbox!.offer(run, { place: "own", errand: "opening" }) : null;
    if (offer !== null && offer.tools.length === 0) offer = null;
    // What fits, in this order: the history with the tool, the history alone, then (when there was a history) the same without it. The
    // first that leaves the instruction whole is made; none → no call, and the errand ends (engine.ts `causeOf`: `context_too_small`).
    for (const history of input.history.length > 0 ? [input.history, []] : [input.history]) {
      if (offer !== null) {
        const system = systemWith(OWN_WORDS_RULES, history);
        const definitions = estimateTokens(JSON.stringify(offer.tools), planned * TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
        const first = loadedWith(system, definitions);
        const reserved = definitions + finalLineTokens(planned) + resultReserve(config.tools.resultMaxWeight, planned, first.budget);
        const loaded = loadedWith(system, reserved);
        if (whole(loaded)) {
          // Ruling 2: what it may search ends where its history does — at the instruction (never what the run covers: A's later words).
          return { ...plain, loaded, offer, reserved, withoutTools: systemWith(null, history), tools: { refs: new RunRefs({}, false), heardTo: input.instructionSeq, timeZone: zone } };
        }
      }
      const removed = removedForRoom(offer);
      const loaded = loadedWith(systemWith(removed ? noTools(removed) : null, history), 0);
      if (whole(loaded)) return { ...plain, loaded, offer: null, removed, reserved: 0, withoutTools: null, tools: null };
    }
    return { end: TOO_SMALL };
  }

  /**
   * Milestone 2, R2 (D5): `begin`'s first step for X's lifted step, under `lockRun` with its errand admitted (exactly its turn): the model
   * (no reasoning, its output at most `ERRANDS.stepOutputTokens`), its ratio, and the offer — `consult_owner` alone (`where.errand` "step"),
   * where a reply may be offered tools at all. Nothing of the step's input is read here: it is read after this transaction, in ONE snapshot
   * with the guard state (`stepSnapshot`). Only X's own run (admission holds a step to its initiator).
   * Milestone 2, R7 (D7): X's EXTENSION (`extension`) the same way, at its revision R + 1 read at R; offered the guarded web search alone
   * (where X has it: its searches work from revision R too), never `consult_owner` — the extension is A's answer.
   */
  private async stepPlan(t: Tx, run: RunTicket, agent: AgentRow, state: RunState, errand: ErrandRow, extension: boolean, timeZone: string, windows: Pick<ReplyWindows, "start">): Promise<{ end: RunEnd } | { pending: StepPending }> {
    const { config, log } = this.deps;
    if (run.agentId !== errand.initiatorId || errand.conversationId === null) return { end: ACCESS_ENDED };
    let found: ResolvedRun | null;
    try {
      found = await resolveForRun(t, config, { ...agent, reasoning: "none" }, windows);
    } catch (err) {
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    const resolved: ResolvedRun = { ...found, call: { ...found.call, maxOutputTokens: Math.min(found.call.maxOutputTokens, config.errands.stepOutputTokens) } };
    const key = ratioKey(resolved);
    const ratio = await readRatio(t, key);
    // (R6, D5/D11: the guarded web search where X has it — `where.web`, as every reply's offer says it; the toolbox decides.)
    let offer: Offer | null =
      config.tools.enabled && resolved.tools && this.deps.toolbox
        ? this.deps.toolbox.offer(run, { place: "social", errand: "step", ...(extension ? {} : { consult: true }), ...(agent.webSearch ? { web: true } : {}) })
        : null;
    if (offer !== null && offer.tools.length === 0) offer = null;
    const n = errand.names;
    // (R7: an extension's revision is R + 1, unpublished; what it reads is R.)
    const revision = state.errand_revision ?? (extension ? errand.revision + 1 : errand.revision);
    return {
      pending: {
        names: n === null ? [] : [n.a, n.b, n.x, n.y].filter((s): s is string => typeof s === "string"),
        basis: basisOf(state, agent, levelOf(agent, state.lane, false)),
        resolved,
        key,
        ratio,
        covers: Number(state.covers_seq ?? 0),
        offer,
        errandId: errand.id,
        revision: extension ? revision - 1 : revision,
        conversationId: errand.conversationId,
        agent,
        ...(extension ? { extension: true as const } : {}),
        ...(isPerson(errand) ? { person: true as const } : {}),
        timeZone,
      },
    };
  }

  /**
   * Milestone 2, R2 (D5, D6): a lifted step's input and the guard state in ONE snapshot (db.ts `onSnapshot`: repeatable read, read only) —
   * `guardState` at the run's revision, then `loadStep` through what the run covers — so that the record kept (`basisHash`, written to the run
   * with its admission as `errand_basis`) is the state the input was read in. The request: `stepSystemText` (with `consult_owner`'s passage
   * when it is offered) and one fixed turn (`STEP_TURN`); a mark drawn for the post (none of it in the request).
   * Fix round 1, finding 5: X's name and persona and its owner's name are read in the same snapshot; the thread is given WHOLE (D5: from
   * its opening through what the run covers) when that fits, and only what does not fit is made smaller — the thread at half its weight,
   * with the tool then without — down to weight 1 of it; only then `context_too_small`. An extension (R7 fix round 1, finding 6) is never
   * made smaller: its whole thread fits, or it ends `context_too_small` at once.
   */
  private async stepSnapshot(p: StepPending): Promise<{ end: RunEnd } | FirstPlan> {
    const { config, db } = this.deps;
    const { resolved } = p;
    const planned = planRatio(p.ratio);
    const now = new Date();
    return onSnapshot(db, async (s) => {
      const guard = await guardState(s, p.errandId, p.revision);
      const who = await s.query<{ name: string; persona: string; owner: string }>(
        `select x.display_name as name, a.persona, o.display_name as owner
           from principals x join agents a on a.principal_id = x.id join principals o on o.id = x.owner_id where x.id = $1`,
        [p.agent.id],
      );
      const x = who.rows[0];
      if (x === undefined) return { end: ACCESS_ENDED };
      // The integrated fix round, D (review 10, 11): a PERSON thread is read through S's latest message as it stands in THIS snapshot — P's
      // reply that came after the run was queued (claimed, not yet loaded; or while A was consulted) is part of what it reads — and what it
      // was written on is recorded from the same snapshot: the seq of P's latest tagged reply it holds (`wroteOn`, `errand_wrote_on`).
      const thread =
        p.person === true && toPersonBuilt(this.deps.built)
          ? (
              await s.query<{ upto: string; wrote: string }>(
                `select greatest($3::bigint, coalesce((select max(m.seq) from messages m where m.conversation_id = $2), 0))::text as upto,
                        coalesce((select max(m.seq) from messages m join errands e on e.id = $1
                                   where m.conversation_id = $2 and m.errand_reply_of = e.id and m.sender_id = e.target_id), 0)::text as wrote`,
                [p.errandId, p.conversationId, p.covers],
              )
            ).rows[0]!
          : null;
      const upTo = thread === null ? p.covers : Number(thread.upto);
      const step: StepBasis = { basis: basisHash(guard), items: guard.items, revision: p.revision, ...(thread === null ? {} : { wroteOn: Number(thread.wrote) }) };
      // (R7, D7: an extension's own turn; its post is `acceptExtension`'s, which guards its text against revision R itself.)
      const turn: ContextEntry = { role: "user", text: p.extension ? EXTENSION_TURN : STEP_TURN, attachments: [] };
      const loadedWith = (system: SystemText, reserved: number, mark: string): LoadedContext => ({
        system,
        speakers: [],
        mark,
        budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, reserved),
        planRatio: planned,
        entries: [turn],
        places: [p.covers],
        attachments: new Map(),
        topicStart: 0,
        leftOut: null,
        summary: null,
        refs: null,
      });
      const fits = (loaded: LoadedContext): boolean => holdsNewest(loaded.entries, loaded.budget, loaded.planRatio);
      const plain = { basis: p.basis, resolved, key: p.key, ratio: p.ratio, covers: p.covers, told: false, forOthers: false, social: null, mayAsk: false, step };
      for (let weight = Number.POSITIVE_INFINITY; ; ) {
        // (P4, N7: a person errand reads its tagged thread alone, and is told of a person on the other side.)
        const person = p.person === true ? { person: true as const } : {};
        const range = { errandId: p.errandId, revision: p.revision, conversationId: p.conversationId, upTo, maxWeight: weight, ...person };
        // R7 (D7): an extension reads revision R and its own instruction (`loadExtension` at its revision R + 1), nothing staged.
        const extended = p.extension ? await loadExtension(s, { ...range, revision: p.revision + 1 }) : null;
        const input = extended ?? (await loadStep(s, range));
        const systemWith = (tool: boolean | RemovedTools): SystemText =>
          extended !== null
            ? extensionSystemText({ name: x.name, persona: x.persona }, { displayName: x.owner }, { ...extended, ...person }, now, p.timeZone, tool)
            : stepSystemText({ name: x.name, persona: x.persona }, { displayName: x.owner }, { ...input, ...person }, now, p.timeZone, tool);
        const withTool = p.offer === null ? null : systemWith(true);
        const without = systemWith(false);
        // The mark the post takes out of the reply: one that occurs nowhere in what the request says.
        const mark = newMark((m) => without.text.includes(m) || (withTool?.text.includes(m) ?? false), this.deps.drawMark ?? drawMark);
        if (p.offer !== null && withTool !== null) {
          const definitions = estimateTokens(JSON.stringify(p.offer.tools), planned * TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
          const reserved = definitions + finalLineTokens(planned) + resultReserve(config.tools.resultMaxWeight, planned, loadedWith(withTool, definitions, mark).budget);
          const loaded = loadedWith(withTool, reserved, mark);
          // R6 (D11): offered the web search, its query's guard keeps what this snapshot gave it — every listed note (`shown`) and the
          // four names, frozen and as now (`guard`); no owner's words exempt a query here (`ownerAsked` false).
          const web = p.offer.web === "offered";
          // (R6 fix round 1, finding 1: `shown` is every text A's card lists at the run's revision, read in this snapshot whatever X may read
          // now — a note X lost the right to read stays on the card and in the opening, so its words still never leave the service.)
          // (R7, D7: an extension's query guard holds the card of R + 1 too — the notes its pass staged, which it is not given, never leave
          // the service by a query either: A's instruction may name them.)
          const card = p.extension ? p.revision + 1 : p.revision;
          const searching = web
            ? { shown: [...new Set([...input.notes, ...(await cardNoteTexts(s, p.errandId, card))])], ownerAsked: false, guard: { names: [...p.names, x.name, x.owner, input.to.name, input.to.handle] } }
            : {};
          // (Finding 8: the numbers the request already holds are read before any `w` number is minted, as every other input's are.)
          const refs = new RunRefs({}, web);
          if (web) refs.plant(withTool.text);
          if (fits(loaded)) return { ...plain, loaded, offer: p.offer, reserved, withoutTools: without, tools: { refs, heardTo: p.covers, timeZone: p.timeZone, ...searching } };
        }
        const removed = removedForRoom(p.offer);
        const loaded = loadedWith(removed ? systemWith(removed) : without, 0, mark);
        if (fits(loaded)) return { ...plain, loaded, offer: null, removed, reserved: 0, withoutTools: null, tools: null };
        // (R7 fix round 1, finding 6 — D7, O3: an extension is given the WHOLE thread or nothing: never a part of it, so it never answers
        // with an earlier condition silently missing. It ends `context_too_small` — `too_long`, which A reads, X's final still owed.)
        if (p.extension) return { end: TOO_SMALL };
        // (The whole thread did not fit: half of what it weighed, and so on down to weight 1 — a step is never given no thread at all.)
        const given = Number.isFinite(weight) ? weight : input.thread.reduce((n, m) => n + textWeight(m.text), 0);
        const next = given <= 1 ? null : nextPageWeight(given);
        if (next === null) return { end: TOO_SMALL };
        weight = next;
      }
    });
  }

  /**
   * `begin`'s first step for an Agent's report (plan B9; v2 §3.5), under `lockRun` with its errand admitted (its kind in a state that
   * runs it): the request is `loadReport`'s and nothing else — the system text `reportSystemText` (the persona, whom it talked with, the
   * notes the owner's card listed at the run's revision, the thread through `withoutLinksAndCalls` as material, no tool) and one fixed
   * turn (`REPORT_TURN`). Lane `own` (caller A), not for others; no reasoning; its output at most `ERRANDS.reportOutputTokens`. The same
   * for `final`, `late` and `interim`.
   */
  private async reportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow & WithStanding,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    zone: string,
    source: PlanSource<M>,
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config, log } = this.deps;
    let found: M | null;
    try {
      found = await source.resolve(t, agent, "none");
    } catch (err) {
      if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    // Fix round 4, item 2: the asker's disclosed set is X's alone; a run of any other Agent is never given it (admission refused it).
    // Milestone 2 (R5, D12): across owners, Y's final and late reports use `loadEndReport` + `endReportSystemText` (persona & thread only).
    const lifted = reportsBuilt(this.deps.built);
    const side: Side | null = run.agentId === errand.initiatorId ? "initiator" : run.agentId === errand.targetId ? "target" : null;
    const kind = state.errand_report ?? "final";
    // (R5 fix round 1, finding 5: Y's report is held to `ERRANDS.endReportOutputTokens` — its call and its hold, both read from `resolved`.
    // The ratio is read before the refusal below, as it always was: milestone 1's statements for a refused ticket unchanged.)
    const outputCap = side === "target" ? config.errands.endReportOutputTokens : config.errands.reportOutputTokens;
    const resolved: M = { ...found, call: { ...found.call, maxOutputTokens: Math.min(found.call.maxOutputTokens, outputCap) } };
    const { key, ratio } = await source.ratio(t, resolved);
    const planned = planRatio(ratio);
    const covers = Number(state.covers_seq ?? 0);
    if (side === null || (side === "target" && (!lifted || (kind !== "interim" && errand.ownerId === errand.targetOwnerId)))) {
      return { end: ACCESS_ENDED };
    }
    // Milestone 2 (R1, R5; D12): a final or a late report by obligation reads its WHOLE range a page at a time — a final from the errand's
    // opening, a late from the previous report's endpoint, a later page from where the obligation's previous page ended (`pageBefore`),
    // carrying what the pages before came to (its running summary). Clamped: milestone 1's one range, cut at the weight.
    const paged = lifted && (kind === "final" || kind === "late");
    // Fix round 1, finding 2: a final never reads past the endpoint its errand froze (`end_seq`), whoever queued it and however much later
    // (a final queued by milestone 1's `queueTurn` covers S's last seq when queued).
    const frozen = paged && kind === "final" && errand.endSeq !== null ? errand.endSeq : null;
    const upTo = frozen === null ? covers : Math.min(covers, frozen);
    const before = paged ? await pageBefore(t, run.id) : null;
    // Use Y's report reader even for the question. Only the already shared thread can enter this direction;
    // X's opening instructions and the notes on A's card belong to X's reader alone.
    if (side === "target") {
      return this.pagedEndReportPlan(t, run, agent, state, errand, now, {
        zone,
        resolved,
        key,
        ratio,
        planned,
        covers,
        kind,
        upTo,
        maxWeight: config.errands.stepThreadWeight,
        before,
      });
    }
    const range = {
      errandId: errand.id,
      revision: state.errand_revision ?? errand.revision,
      conversationId: run.conversationId,
      side: "initiator" as const,
      upTo,
      maxWeight: config.errands.stepThreadWeight,
      // (P4, N3: a person errand's report reads its tagged thread alone.)
      ...(isPerson(errand) ? { person: true } : {}),
    };
    if (paged) return this.pagedReportPlan(t, run, agent, state, errand, now, { zone, resolved, key, ratio, planned, covers, kind, range, before });
    const input = await loadReport(t, range);
    // Fix round 3, ruling 3: a report with nothing new in its range (what came since the previous report's endpoint) is never started: no
    // call, no row, a late one's slot unspent — e.g. a late one owed behind a final queued again after a restart, which read B's words
    // already. It ended doing all it was for. (A side's first report always holds the opening.)
    if (input.thread.length === 0) return { end: input.since !== null ? NOTHING_NEW : BUSY };
    // One life (§3): a PERSON card's interim never records a message it gave cut as covered — it writes nothing (no call, no row); the
    // words stay news, and the card's final, which pages whole, carries them.
    if (isPerson(errand) && kind === "interim" && input.cutFirst === true) return { end: NOTHING_NEW };
    // Fix round 4, item 4: what this run is given — the endpoint of its range read whole (`ReportLoad.endpoint`) — is what its row will
    // cover (loaders.ts `reportEndSql`), recorded on the run (a report holds no turn: `errand_thread_seq` is free for it). Written again by
    // a later attempt of the same begin, from the same range.
    await t.query("update agent_runs set errand_thread_seq = $2 where id = $1", [run.id, input.endpoint]);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    const loaded = this.reportLoaded(agent,owner.rows[0]!.display_name, state, input, null, resolved, planned, covers, now, zone, isPerson(errand), errand.targetConsults > 0 && errand.initiatorConsults === 0);
    if (!holdsNewest(loaded.entries, loaded.budget, loaded.planRatio)) return { end: TOO_SMALL };
    const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
    return { basis, resolved, key, ratio, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
  }

  /**
   * Milestone 2 (R1, D12): `reportPlan` for X's final or late report by obligation — ONE page of its whole range (`loadReport` whole: a final
   * from the errand's opening, a late from what the reports cover, a later page from where the obligation's previous page ended,
   * `pageBefore`), carrying what the pages before came to (the running summary, given WHOLE: context assembly would drop the older entry
   * first, and the page would be summarised as if it were the first — fix round 1, finding 5).
   * Fix round 2, finding 5 (a report obligation is never dropped): a page whose request does not fit its model's context is SHRUNK — read
   * again at half the weight, down to the smallest part of a message (`nextPageWeight`, C4); only when even that cannot fit does it end
   * `context_too_small`, and then its obligation is recorded refused with its line (engine.ts `reportEnded`),
   * never ended bare. An empty range never suppresses a final (the opening is its own item); a late one with nothing new ends `NOTHING_NEW`.
   */
  private async pagedReportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    p: {
      /** Task TZ: its owner's zone (a report is to its own owner: `hearerOf`). */
      zone: string;
      resolved: M;
      key: string;
      ratio: number;
      planned: number;
      covers: number;
      kind: ReportKind;
      range: ReportRange;
      before: { after: number; from: number | null; summary: string } | null;
    },
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config } = this.deps;
    const { resolved, planned, covers, kind, range, before } = p;
    // (One life, §3: a PERSON card's final starts after the last WRITTEN report — an interim that told A is never told again; none
    // written: from the opening. An Agent's final reads from the opening, as before.)
    const after =
      before !== null ? before.after : kind === "final" ? (isPerson(errand) ? await writtenSince(t, errand.id) : null) : await coveredSince(t, errand.id);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    for (let weight = range.maxWeight; ; ) {
      const input = await loadReport(t, { ...range, maxWeight: weight, whole: true, after, from: before?.from ?? null });
      // (By obligation a late one reads past what the reports cover even before X's first is written — its final refused: nothing new.)
      if (input.thread.length === 0 && kind !== "final") return { end: NOTHING_NEW };
      const loaded = this.reportLoaded(agent,owner.rows[0]!.display_name, state, input, before, resolved, planned, covers, now, p.zone, isPerson(errand));
      const fits =
        holdsNewest(loaded.entries, loaded.budget, loaded.planRatio) && (before === null || loaded.entries.reduce((n, e) => n + minimalTokens(e, loaded.planRatio), 0) <= loaded.budget);
      if (fits) {
        // What the page gives is what its run covers (fix round 4, item 4: `errand_thread_seq`); a final queued past its frozen endpoint
        // covers that endpoint (`covers_seq`, fix round 1, finding 2); how far the page went into the message after its endpoint
        // (`ReportLoad.cut`, fix round 1, finding 5) is kept as `errand_turn` (free for a report: it holds no turn) for the next page.
        await t.query("update agent_runs set errand_thread_seq = $2, covers_seq = $3, errand_turn = $4 where id = $1", [run.id, input.endpoint, range.upTo, input.cut]);
        const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
        return { basis, resolved, key: p.key, ratio: p.ratio, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
      }
      // R1S (S3), C4: nothing refuses a page that further splitting would make fit — halved again, a page of several messages down to
      // one, a single message into smaller parts, down to the smallest part; only when even that cannot fit does it end
      // `context_too_small` (then refused with its line, `reportEnded`).
      const next = nextPageWeight(weight);
      if (next === null) return { end: TOO_SMALL };
      weight = next;
    }
  }

  /**
   * A report's request (plan B9; R1): the system text `reportSystemText` over `input` (the disclosed set at the run's revision and the page's
   * thread) and its turns — the fixed `REPORT_TURN`, and for a later page of a report by obligation the running summary `before` as X's own
   * answer to it first — with the budget its model's context leaves.
   */
  private reportLoaded(
  agent: AgentRow,
  ownerName: string,
  state: Pick<RunState, "errand_report">,
  input: ReportLoad,
  before: { summary: string } | null,
  resolved: Plannable,
  planned: number,
  covers: number,
  now: Date,
  timeZone: string,
  person = false,
  waiting = false,
): LoadedContext {
    const names = input.disclosed.names;
    const system = reportSystemText(
      agent,
      { displayName: ownerName },
      {
        kind: state.errand_report ?? "final",
        ...(waiting ? { waiting: true } : {}),
        to: { name: names.y, handle: names.yHandle },
        // Fix round 3, ruling 5: the whole disclosed set at the run's revision — the approved opening as its own item (never dependent on
        // what of the thread fits), the owner's later instructions for this thread (an errand's first instruction is revision 0's, the one
        // the opening carries out: `disclosedSet` orders them by revision), the listed notes that still hold at their recorded versions —
        // and the thread's range (ruling 3). The opening is a message of S: through `withoutLinksAndCalls` as the thread is.
        opening: input.disclosed.opening === null ? null : withoutLinksAndCalls(input.disclosed.opening).trim(),
        instructions: input.disclosed.instructions.slice(1),
        notes: input.disclosed.notes.map((n) => n.text),
        thread: input.thread,
        // (P4: X's report of a person errand is of what the friend said — `PERSON_REPORT_TASK`; an Agent's text unchanged.)
        ...(person ? { person: true as const } : {}),
      },
      now,
      timeZone,
    );
    // Milestone 2 (R1, D12): a later page carries the running summary as X's own answer to the same fixed turn on the pages before (no
    // sentence of anyone's; the summary is X's output, at most `reportOutputTokens`), then the turn again for this page.
    const turn: ContextEntry = { role: "user", text: REPORT_TURN, attachments: [] };
    const entries: ContextEntry[] = before === null ? [turn] : [turn, { role: "assistant", text: before.summary, attachments: [] }, turn];
    const loaded: LoadedContext = {
      system,
      speakers: [],
      mark: null,
      budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, 0),
      planRatio: planned,
      entries,
      places: entries.map(() => covers),
      attachments: new Map(),
      topicStart: 0,
      leftOut: null,
      summary: null,
      refs: null,
    };
    return loaded;
  }

  /**
   * Milestone 2 (R5, D12; v2 §3.6): `reportPlan` for Y's final or late report by obligation (cross-owner only) — ONE page of its whole
   * range (`loadEndReport`: persona and thread only, labels reversed, never `disclosedSet`), shrinking by `nextPageWeight` if its request
   * does not fit its model's context, carrying the running summary whole across pages (`pageBefore`), and refusing `context_too_small` only
   * when even the smallest part cannot fit (then recorded refused with `done_b`/`stopped_b`, engine.ts `reportEnded`).
   */
  private async pagedEndReportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    p: {
      /** Task TZ: its owner's zone (Y reports to its own owner: `hearerOf`). */
      zone: string;
      resolved: M;
      key: string;
      ratio: number;
      planned: number;
      covers: number;
      kind: ReportKind;
      upTo: number;
      maxWeight: number;
      before: { after: number; from: number | null; summary: string } | null;
    },
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config } = this.deps;
    const { resolved, planned, covers, kind, upTo, before } = p;
    const after = before !== null ? before.after : kind === "late" ? await coveredSince(t, errand.id, "target") : null;
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    for (let weight = p.maxWeight; ; ) {
      const input = await loadEndReport(t, {
        errandId: errand.id,
        conversationId: run.conversationId,
        interim: kind === "interim",
        upTo,
        maxWeight: weight,
        after,
        from: before?.from ?? null,
      });
      if (input.thread.length === 0 && kind !== "final") return { end: NOTHING_NEW };
      const loaded = this.endReportLoaded(agent, owner.rows[0]!.display_name, kind, input, before, resolved, planned, covers, now, p.zone);
      const fits =
        holdsNewest(loaded.entries, loaded.budget, loaded.planRatio) &&
        (before === null || loaded.entries.reduce((n, e) => n + minimalTokens(e, loaded.planRatio), 0) <= loaded.budget);
      if (fits) {
        await t.query("update agent_runs set errand_thread_seq = $2, covers_seq = $3, errand_turn = $4 where id = $1", [run.id, input.endpoint, upTo, input.cut]);
        const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
        return { basis, resolved, key: p.key, ratio: p.ratio, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
      }
      const next = nextPageWeight(weight);
      if (next === null) return { end: TOO_SMALL };
      weight = next;
    }
  }

  /** Y's report request (R5, D12): `endReportSystemText` (persona, who asked, reversed-label thread; no notes/instructions/opening) and `REPORT_TURN`. */
  private endReportLoaded(
    agent: AgentRow,
    ownerName: string,
    kind: ReportKind,
    input: EndReportLoad,
    before: { summary: string } | null,
    resolved: Plannable,
    planned: number,
    covers: number,
    now: Date,
    timeZone: string,
  ): LoadedContext {
    const system = endReportSystemText(agent, { displayName: ownerName }, { kind, from: input.from, thread: input.thread }, now, timeZone);
    const turn: ContextEntry = { role: "user", text: REPORT_TURN, attachments: [] };
    const entries: ContextEntry[] = before === null ? [turn] : [turn, { role: "assistant", text: before.summary, attachments: [] }, turn];
    return {
      system,
      speakers: [],
      mark: null,
      budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, 0),
      planRatio: planned,
      entries,
      places: entries.map(() => covers),
      attachments: new Map(),
      topicStart: 0,
      leftOut: null,
      summary: null,
      refs: null,
    };
  }

  /**
   * An Agent's report's post (plan B9): no message anywhere. Its text, cleaned as an opening's is (`openingText`: no block, cut, trimmed),
   * is written as the report's row (`addReport`: numbered, counted, its delivery to the owner queued in the outbox) in ONE transaction
   * under S's row, its Agents' rows and then the errand's — only while the run is still running and unmarked and its errand's state
   * still runs its kind; then the errands' door (`AfterCommit`) delivers it. A second `final` of a side writes nothing (`addReport`).
   * "refused" for a run ended or marked meanwhile, or an errand that no longer runs it; "empty" for a text with nothing visible.
   */
  /**
   * Report write inside an already-locked transaction (S → both Agents → errand locked; shared by `postReport` and `postExternal`).
   */
  private async postReportIn(
    t: Tx,
    run: RunTicket,
    r: { status: string; interrupted: string | null; errand_id: string | null; errand_report: ReportKind | null },
    e: ErrandRow | null,
    text: string,
    checked?: string,
  ): Promise<{ errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null> {
    if (r.status !== "running" || r.interrupted !== null || r.errand_id === null || r.errand_report === null) return null;
    const { config } = this.deps;
    if (!e || e.conversationId !== run.conversationId) return null;
    const side = run.agentId === e.initiatorId ? "initiator" : run.agentId === e.targetId ? "target" : null;
    // Milestone 2 (R1, R5; D12): X's final runs on an ended errand too (admitted at the endpoint the ending froze); across owners, Y's
    // final (`done`/`ended`) and late (`done` only) go by obligation too.
    const byObligation =
      reportsBuilt(this.deps.built) &&
      (r.errand_report === "final" || r.errand_report === "late") &&
      (side === "initiator" || (side === "target" && e.ownerId !== e.targetOwnerId));
    const runs =
      side === "target"
        ? r.errand_report === "interim"
          ? reportsBuilt(this.deps.built) && e.state === "open" && e.targetConsults > 0
          : byObligation && ((r.errand_report === "final" && (e.state === "done" || e.state === "ended")) || (r.errand_report === "late" && e.state === "done"))
        : r.errand_report === "interim"
          ? e.state === "open"
          : e.state === "open" || e.state === "done" || (byObligation && r.errand_report === "final" && e.state === "ended");
    if (side === null || !runs) return null;
    if (side === "target" && r.errand_report === "interim" && e.ownerId !== e.targetOwnerId) {
      // B can read the thread. That alone cannot vouch for a fresh paraphrase by Y. Hold the exact question to
      // A's guard again under the post's locks and never use a judgement made before the protected set changed.
      await lockMemoryOf(t, e);
      const guard = await guardState(t, e.id);
      if (checked !== basisHash(guard) || guardHit(reportAsShown(text), guard.items)) return null;
    }
    // Fix round 3, ruling 1: what Y's answer re-reads at its post (conversation.ts `errandRefusal`) — both switches, and `reach` for the
    // pair through the errand (X's own row with Y) — under the same locks, before the row is written. Either gone: no report; the run is
    // marked `access_ended` and the errand gets the one outcome of an access ending — a live one ends (`unavailable (switch)` or
    // `declined`) here; a `done` one stops listening and, for X's final, closes on A's screen with the done line at the run's end
    // (errands/engine.ts `runEnded`). A report written and delivered before is history and stays.
    // (The integrated fix round, F: a person errand's final for A asks no way to P — `personFinal`.)
    const access =
      !config.errands.enabled || !config.social.enabled || crossSwitchOff(config, e, side, "report")
        ? "switch"
        : !personFinal(e, side, "report", r.errand_report) && (await errandReach(t, e, config)) !== "ok"
          ? "reach"
          : null;
    if (access !== null) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      const closing = closingOf(this.deps.built);
      const ended =
        e.state === "done" || e.state === "ended" ? null : access === "switch" ? await endErrand(t, e.id, "unavailable", { cause: "switch", ...closing }) : await endWayClosed(t, e, closing.built);
      this.deps.log.info({ metric: "errand_access_ended", at: "report", why: access }, "errand report: refused at its post; nothing written");
      return { refused: { errandId: e.id, ended } };
    }
    // Milestone 2 (R1, R5; D12): a page that is not its report's last (its endpoint short of what the run covers, `reportPlan`) writes no
    // report: its text is the running summary, kept on the run (`errand_basis`) for the obligation's next page, queued at this run's end
    // (engine.ts `reportEnded`). Only the last page's text is the report.
    if (byObligation) {
      const page = await t.query("update agent_runs set errand_basis = $2 where id = $1 and errand_thread_seq < covers_seq returning id", [run.id, text]);
      if ((page.rowCount ?? 0) > 0) return { page: true };
    }
    // One life (§3; ⚠ a report lost or told twice): a PERSON card's report records what ITS OWN run read — the endpoint that run's
    // plan stored on its row (`errand_thread_seq`) — never `addReport`'s guess of the run by its start time. And an interim is FRESH
    // (R2-7): a tagged message of P's that came after the run was queued (`covers_seq`: nothing later is in its input) → nothing is
    // written, the run marked `notes_changed` and the interim owed again (taken at this run's end) — once: when the interim run before
    // this one ended so, this one is written as it is (its endpoint is truthful; the newer words are still news).
    let own: { uptoSeq: number } | null = null;
    if (isPerson(e) && side === "initiator") {
      const mine = await t.query<{ endpoint: string | null; covers: string }>("select errand_thread_seq::text as endpoint, covers_seq::text as covers from agent_runs where id = $1", [run.id]);
      if (mine.rows[0]?.endpoint != null) own = { uptoSeq: Number(mine.rows[0].endpoint) };
      if (r.errand_report === "interim") {
        const newer = await t.query(
          "select 1 from messages m where m.conversation_id = $1 and m.errand_reply_of = $2 and m.sender_id = $3 and m.seq > $4::bigint limit 1",
          [run.conversationId, e.id, e.targetId, mine.rows[0]?.covers ?? "0"],
        );
        const before = await t.query<{ error: string | null }>(
          `select error from agent_runs where errand_id = $1 and errand_step = 'report' and errand_report = 'interim' and id <> $2
              and status not in ('queued', 'running') order by created_at desc, id desc limit 1`,
          [e.id, run.id],
        );
        if ((newer.rowCount ?? 0) > 0 && before.rows[0]?.error !== "notes_changed") {
          await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [run.id]);
          await owe(t, e.id, "initiator", "interim", { keep: true, ...queueClamp(config.errands.turnsPerSide, this.deps.built, config.errands.lifetimeHours) });
          return null;
        }
      }
    }
    const added = await addReport(t, { errandId: e.id, side, kind: r.errand_report, text, ...(own ?? {}), ...(byObligation ? { byObligation } : {}) });
    // I3 step 4 (step 3's review #5; deliver.ts `bumpCard`'s rule: every writer of what a card shows raises its version in its own
    // transaction): a FINAL written changes its side's card — the summary no longer `running`, B's `endReport` — so a copy read during
    // the owner's paid retry can never replace the finished card. Lifted only (two statements; none clamped).
    if (byObligation && added !== null && r.errand_report === "final") await bumpCard(t, e.id, this.deps.built);
    // R1S (migration 084's trigger: a report obligation ends only by its report or a told refusal): once reports go by obligation a ticket
    // never takes its row (store.ts `takeOwed`). R2 fix round 2, F1: the post does NOT discharge it — the report reaches its owner through
    // the outbox, and a pending outbox row is no evidence that they were told. The post NAMES its report on the obligation (`report_id`:
    // this one, with its delivery to its owner, whose endpoint reaches the obligation's — checked by the trigger), which binds the
    // obligation to that outbox row: no run takes it again (`takeOwed`), nothing refuses it. The row is DISCHARGED (R2S: never deleted —
    // its `report_message_id` set to the stored message, which carries the obligation's delivery key) — and a late one's later words are
    // derived (`deriveLate`) — in the transaction that stores the report's message in its owner's own conversation (deliver.ts
    // `storeDelivery`), and by nothing earlier.
    if (byObligation && added !== null) {
      // (The report's outbox row records the obligation it was written for — its delivery key, `owed_key` (R2S): the outbox stores its
      // message with that key as its `client_txn` and discharges that obligation by it, and only a delivery so written makes a statement
      // more there.)
      await t.query(
        `with p as (select id, upto_seq from errand_reports where errand_id = $1 and side = $4 and n = $3),
              o as (update errand_owed o set report_id = p.id from p
                     where o.errand_id = $1 and o.side = $4 and o.kind = $2 and o.upto_seq is not null and o.refused_at is null and o.report_id is null
                       and o.upto_seq <= p.upto_seq
                    returning o.report_id, errand_owed_key(o.errand_id, o.side, o.kind, o.upto_seq) as key)
         update errand_deliveries d set owed_key = o.key from o where d.report_id = o.report_id and d.kind = 'report' and d.message_id is null`,
        [e.id, r.errand_report, added.n, side],
      );
    }
    // Fix round 1, finding 8: an ENDED errand's final closes with its ending's line, delivered as it ended — the `done` line the store's
    // `addReport` queues with every final of X's is for a settled thread, and is taken back here, in its own transaction, before anyone
    // could be given it. (A need for the frozen store: an option to `addReport`.)
    if (added !== null && side === "initiator" && e.state === "ended") {
      await t.query("delete from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' and code = 'done'", [e.id, e.ownerId]);
    }
    // R4, carried K2 (D2, D3, §4): a SETTLED thread's final closes with the cause its settling recorded (engine.ts `closingLine`) — a
    // provisional or fuse ending never reads `done`. The `done` line `addReport` queued with it is that line, in its own transaction,
    // before anyone could be given it (the frozen store's `addReport` knows no cause). Only once reports go by obligation: milestone 1
    // records no cause, its line stays `done`.
    if (added !== null && byObligation && side === "initiator" && r.errand_report === "final" && e.state === "done" && closingLine(e) !== "done") {
      // The cause's line may be there already AT THE SAME NUMBER (a final refused while X was paused told A with it; X resumed and the summary was asked
      // for again): then the `done` line just queued is simply taken back — renaming it would meet that line's key and roll the final
      // back (R4 review 2).
      await t.query(
        `delete from errand_deliveries d
          where d.errand_id = $1 and d.owner_id = $2 and kind = 'line' and d.code = 'done' and d.message_id is null
            and exists (select 1 from errand_deliveries x
                         where x.errand_id = $1 and x.owner_id = $2 and x.kind = 'line' and x.code = $3 and x.n = d.n)`,
        [e.id, e.ownerId, closingLine(e)],
      );
      await t.query(
        "update errand_deliveries set code = $3 where errand_id = $1 and owner_id = $2 and kind = 'line' and code = 'done' and message_id is null",
        [e.id, e.ownerId, closingLine(e)],
      );
    }
    // Milestone 2 (R5, D12, §4): Y's final on a SETTLED thread (`done`) closes on B's screen with B's cause line (`closingLine(e, "target")`:
    // `done_b`, `provisional_b`, `fuse_turns`, or `fuse_hours`). Never on `ended`, never on `late`.
    if (added !== null && byObligation && side === "target" && r.errand_report === "final" && e.state === "done") {
      await addDelivery(t, { errandId: e.id, ownerId: e.targetOwnerId, agentId: e.targetId, kind: "line", code: closingLine(e, "target") });
    }
    return { errandId: e.id, late: added !== null && r.errand_report === "late" };
  }

  /**
   * Y's question to B (an interim report of the target's, across owners), held to A's guard BEFORE its post: the judge is asked outside any
   * transaction, as for X's post, and what it was asked against is returned for `postReportIn` to compare under the post's locks
   * (`checked`). "refused": the question reveals what A keeps private. Nothing to hold (any other report): no `checked` — and a question
   * that comes to `postReportIn` without one is refused there. The one check for both posts: an in-site run's (`postReport`) and an
   * external one's (`postExternal`).
   */
  private async checkedQuestion(run: RunTicket, errandId: string | null | undefined, text: string): Promise<{ checked?: string } | "refused"> {
    if (!errandId || !reportsBuilt(this.deps.built)) return {};
    const e = await readErrand(this.deps.db, errandId);
    if (e?.targetId !== run.agentId || e.ownerId === e.targetOwnerId || e.state !== "open" || e.targetConsults === 0) return {};
    // (Review BLOCK 2: transform first, then guard, then deliver unchanged) What B will be given of it — the stored text as the outbox delivers
    // it (`reportAsShown`, deliver.ts) — is what the guard and the judge are shown, and `postReportIn` holds the same to the guard again: never
    // the words before their addresses and calls were taken out. Nothing visible left of it: nothing to ask.
    const shown = reportAsShown(text);
    if (!hasVisibleText(shown)) return "refused";
    const guard = await guardState(this.deps.db, errandId);
    if (guardHit(shown, guard.items)) return "refused";
    const judged = await reveals({ db: this.deps.db, config: this.deps.config, judge: this.deps.judge ?? null, log: this.deps.log }, e, shown, guard.revision, { items: guard.items });
    return judged.verdict === "clean" ? { checked: basisHash(guard) } : "refused";
  }

  /**
   * (Review BLOCK 3) An external run's question is judged ONCE in this process (`checkedQuestion`): a result the connector sends again on a
   * new socket while — or after — the first was being judged takes that judgement (a replay is the same text; another text for the same run
   * is refused unjudged), so the asking owner's allowance is never reserved twice for one question. Forgotten when the post that used it
   * ended the run (`postExternal`); a memory bound keeps the newest `JUDGED_KEPT`.
   */
  private questionOnce(run: RunTicket, errandId: string | null | undefined, text: string): Promise<{ checked?: string } | "refused"> {
    const prior = this.judgedQuestions.get(run.id);
    if (prior !== undefined) return prior.text === text ? prior.held : Promise.resolve("refused");
    const held = this.checkedQuestion(run, errandId, text);
    this.judgedQuestions.set(run.id, { text, held });
    if (this.judgedQuestions.size > JUDGED_KEPT) this.judgedQuestions.delete(this.judgedQuestions.keys().next().value!);
    return held;
  }

  private async postReport(run: RunTicket, said: Reply): Promise<"posted" | "refused" | "empty"> {
    const text = openingText(said, null);
    if (text === null) return "empty";
    // As for X's post, run the judge outside the transaction. Nothing of a refused question reaches the report
    // table, its delivery or the next own-chat request. An absent check also fails closed at postReportIn.
    const held = await this.checkedQuestion(run, this.flags.get(run.id)?.errandId, text);
    if (held === "refused") return "refused";
    const written = await this.deps.db.tx(async (t): Promise<{ errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null> => {
      if (!(await lockConversation(t, run.conversationId))) return null;
      await lockAgentsOf(t, run.conversationId);
      const row = await t.query<{ status: string; interrupted: string | null; errand_id: string | null; errand_report: ReportKind | null }>(
        "select status, interrupted, errand_id, errand_report from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3",
        [run.id, run.agentId, run.conversationId],
      );
      const r = row.rows[0];
      if (!r || r.status !== "running" || r.interrupted !== null || r.errand_id === null || r.errand_report === null) return null;
      const e = await lockErrand(t, r.errand_id);
      return this.postReportIn(t, run, r, e, text, held.checked);
    });
    if (written === null) return "refused";
    if ("page" in written) return "posted";
    if ("refused" in written) {
      await this.afterErrand(written.refused);
      return "refused";
    }
    // A late report written (B8a): counted, no more (no errand, no principal, no text).
    if (written.late) this.deps.log.info({ metric: "errand_late_report" }, "errand: a late report was written");
    await this.afterErrand({ errandId: written.errandId });
    return "posted";
  }

  /**
   * An errand's opening's post (plan B4a): no message. Its text, cleaned as a message of its own conversation would be (`openingText`),
   * goes to `acceptOpening` (lane A: the guard, `reveals`, the card). Whatever that says — held, a rewrite owed (taken at this run's own
   * end), private, ended — the run wrote what it was for ("posted"): nothing more is done for it here. "empty" for a text with nothing
   * visible.
   */
  private async postOpening(run: RunTicket, said: Reply): Promise<"posted" | "empty"> {
    const text = openingText(said, this.flags.get(run.id)?.tools?.refs ?? null);
    if (text === null) return "empty";
    const errands = this.deps.errands;
    if (!errands) throw new Error("errands: not built");
    await errands.acceptOpening(run.id, text);
    return "posted";
  }

  /**
   * Milestone 2, R7 (D7): X's extension's post — no message of this port's. Its text, made as a turn's is (`turnText`: its tokens out, cut
   * at `MESSAGE_TEXT_MAX`, the run's mark out), goes to `acceptExtension` (S3's seam), which guards it against revision R outside any
   * transaction and posts it in ONE commit with the revision raised to R + 1, the card version bumped and the extension row `posted` — or
   * ends the thread (private, a switch, the fuse) or refuses it, telling whom that concerns after its commit. "posted" only when it posted;
   * otherwise "refused" (the run's end then goes by the engine: `runEnded`). "empty" for a text with nothing visible. Nothing is logged here.
   */
  private async postExtension(run: RunTicket, said: Reply, flags: RunFlags): Promise<"posted" | "refused" | "empty"> {
    const { replayed: _replayed, ...written } = said;
    const refs = flags.tools?.refs ?? null;
    const placed = turnPlaced({ ...written, refs }, flags.mark ?? null);
    if (placed === null) return "empty";
    const errands = this.deps.errands;
    if (!errands) throw new Error("errands: not built");
    // (R7x, finding 9: what its text cites goes with it — `citedFields`, the writer a step's post uses: its validated `webSources` and
    // `webCites`, so a reader gets `plainLinks` too. In S no one is mentioned: no mention ranges, as `postAsAgent` there.)
    return (await errands.acceptExtension(run.id, placed.text, citedFields(placed.text, placed.cites, refs, []))) === "posted" ? "posted" : "refused";
  }

  emit(run: RunTicket, delta: Delta): void {
    // Checked now and again when the hub delivers it, against the flags it was emitted under: once the pause, delete or
    // removal from the run's group has answered, no delta goes out, however late it is delivered. A run that has
    // finished emits nothing, and a run in a group never does (to nobody, its owner included).
    const flags = this.flags.get(run.id);
    // (Nor does a run that serves an errand: an opening is never streamed to its owner, B4a.)
    if (!flags || flags.silenced || flags.place !== "own" || flags.errand !== null) return;
    flags.streamed = true;
    this.deps.realtime.pushDelta(run.ownerId, run.conversationId, run.id, delta, () => !flags.silenced);
  }

  /**
   * `AgentPort.tool`: through the toolbox that offered the tool (`begin`), for the run's scope as `begin` set it; with no
   * toolbox, or for a run this process did not begin with tools, nothing was offered and nothing runs.
   */
  async tool(run: RunTicket, call: ToolCall, signal: AbortSignal, until?: number, spent?: SpentSoFar): Promise<ToolOutcome> {
    const box = this.deps.toolbox;
    const flags = this.flags.get(run.id);
    if (!box || !flags?.tools) return Promise.reject(new Error("no tool is offered to this run"));
    if (flags.tools.tapOnly && (call.name === TIMER || call.name === ASK_AGENT || call.name === "my_activity")) {
      return { output: { error: UNUSABLE } };
    }
    // Pictures in chat (tools/image.ts): `generate_image` for a reply offered it — the owner's message it draws for, the worker's
    // deadline, its transactions under the run's locks (`lockRun`), and where a stored picture and the owner's note are kept for the
    // post (`RunFlags.picture`, `pictureNote`). Its outcome says the reply now carries a picture or that note (`ToolOutcome.carries`).
    // An Agent can hand over a file (tools/send-file.ts): `send_file` for any reply but an errand's or a friend chat's (neither is
    // offered it: each posts only the text its guard read) — the site's limits, its transactions under the run's locks (`lockRun`), and
    // where a stored file is kept for the post (`RunFlags.files`). A reply that holds one is posted when it ends with no words or is
    // stopped (`ToolOutcome.carries` "note": a reply that FAILS still fails, and its files are retired with it).
    if (call.name === OFFER_CHOICES || call.name === START_POLL) {
      if (!flags.tools.source || this.deps.config.chatChoices !== "on") return { output: { error: UNUSABLE } };
      if (flags.choice) return { output: { state: "already_offered", note: "这条回复已有一组选项，其余内容请用文字说明。" } };
      if (call.name === START_POLL) {
        if (flags.place !== "group" || !flags.tools.poll) return { output: { error: UNUSABLE } };
        const plan = await planPoll(this.deps.db, run, flags.tools.source, call.input);
        if (plan.card) flags.choice = plan.card;
        if (plan.point) flags.pollPoint = plan.point;
        return { output: plan.output };
      }
      const input = choiceInput.safeParse(call.input);
      if (!input.success) return { output: { error: "问题限 1 到 40 字，选项 2 到 4 个且不重复，每个 1 到 12 字。只用单行纯文字，不带链接、账号或引用。" } };
      flags.choice = { ...input.data, ...flags.tools.source };
      return { output: { state: "offered", note: "卡片已经带上了这个问题和选项，会显示在这条回复的下方。最后的话不用再问一遍，也不用解释可以点。" } };
    }
    if (call.name === SEND_FILE) {
      if (flags.errand !== null || flags.friend !== undefined) return Promise.resolve({ output: { error: UNUSABLE } });
      const { attachmentsPerMessage, attachmentQuotaBytes } = this.deps.config;
      const office = this.deps.config.siteModelOffice === "on" ? flags.model?.source : undefined;
      const send: SendScope = {
        perMessage: attachmentsPerMessage,
        quotaBytes: attachmentQuotaBytes,
        maxBytes: this.deps.config.attachmentMaxBytes,
        ...(office === undefined ? {} : { office }),
        held: () => flags.files?.length ?? 0,
        pictured: () => flags.picture !== undefined || (flags.drawing ?? 0) > 0,
        locked: (fn) =>
          this.deps.db.tx(async (t) => {
            const { state } = await this.lockRun(t, run);
            return fn(t, { interrupted: state.interrupted });
          }),
        stored: (file) => {
          const held = flags.files?.length ?? 0;
          const fits = held + (flags.picture !== undefined ? 1 : 0) < attachmentsPerMessage;
          if (fits) (flags.files ??= []).push(file);
          else (flags.spareFiles ??= []).push(file);
          return fits;
        },
      };
      const scope: RunScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, send };
      flags.sendingFile = true;
      return box.run(scope, call, signal).then((out) => (flags.picture !== undefined ? { ...out, carries: true as const } : (flags.files?.length ?? 0) > 0 ? { ...out, carries: "note" as const } : out));
    }
    if (call.name === GENERATE_IMAGE) {
      const drawFor = flags.tools.draw;
      if (drawFor === undefined) return Promise.resolve({ output: { error: UNUSABLE } });
      // A reply whose files already take every place one message has (`ATTACHMENTS_PER_MESSAGE`: its one, or an album's 10) has none for
      // a picture: said before anything is reserved or sent — as `send_file` counts a picture the reply holds (tools/send-file.ts), so
      // neither ever stores what its post could not carry.
      const { attachmentsPerMessage } = this.deps.config;
      if ((flags.files?.length ?? 0) >= attachmentsPerMessage) {
        return Promise.resolve({ output: { error: attachmentsPerMessage < ALBUM_MIN ? IMAGE_AFTER_FILE : imageMessageFull(attachmentsPerMessage) } });
      }
      const drawScope: DrawScope = {
        ...drawFor,
        until: until ?? null,
        locked: (fn) =>
          this.deps.db.tx(async (t) => {
            const { state } = await this.lockRun(t, run);
            return fn(t, { interrupted: state.interrupted });
          }),
        stored: (picture) => {
          flags.picture = picture;
          delete flags.pictureNote;
        },
        note: (note) => {
          if (flags.picture === undefined) flags.pictureNote = note;
        },
        noted: () => flags.pictureNote,
        once: (key) => {
          const seen = (flags.pictureOnce ??= new Set<string>());
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        },
        // (The same memory: a key no `once` asks for.)
        refuseMore: () => void (flags.pictureOnce ??= new Set<string>()).add("refused"),
        refused: () => flags.pictureOnce?.has("refused") === true,
        // (Another call of this reply than this one, still running: this one is counted from before it runs.)
        drawing: () => (flags.drawing ?? 0) > 1,
        // (How far the vendor says it is, when it says: on the drawing's live signal only — never written.)
        progress: (value) => this.activity(run, "image", value),
      };
      const scope: RunScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, draw: drawScope };
      flags.drawing = (flags.drawing ?? 0) + 1;
      // (Carried too, as `"note"`: the owner's note of a picture not made — a reply that then says nothing, or is stopped, still delivers
      // it to its owner; `postAsAgent` decides where it may go alone: their own conversation.)
      return box
        .run(scope, call, signal)
        .finally(() => void (flags.drawing! -= 1))
        .then((out) => (flags.picture !== undefined ? { ...out, carries: true as const } : flags.pictureNote !== undefined || (flags.files?.length ?? 0) > 0 ? { ...out, carries: "note" as const } : out));
    }
    // A timer (agents/timers/tool.ts): set, listed, changed or stopped in its own transactions, for the run's owner alone; the timers it
    // set or changed go with the reply (`RunFlags.timers`), and whoever sees them is told once each has committed.
    if (call.name === TIMER) {
      const place = flags.place;
      if (flags.errand !== null || flags.friend !== undefined || flags.timed !== undefined || (place !== "own" && place !== "group") || !this.deps.judge) return { output: { error: UNUSABLE } };
      return timerTool(
        {
          db: this.deps.db,
          now: this.deps.timers?.now ?? (() => this.now()),
          judge: { judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log },
          ...(this.deps.timers ? { changed: this.deps.timers.changed } : {}),
        },
        { runId: run.id, agentId: run.agentId, ownerId: run.ownerId, conversationId: run.conversationId, place },
        call.input,
        (id) => {
          const set = (flags.timers ??= []);
          if (!set.includes(id)) set.push(id);
        },
      );
    }
    const { shown, ownerAsked, ownerSeq, guard } = flags.tools;
    // A reply offered the web search: what it was shown and whose call it answers (its query guard), its pre-hold (`holdSearch`) —
    // and X's errand run, its own guard items (R6, D11: `errandGuard`, read by tools/web/tool.ts alone).
    const web = shown === undefined ? {} : { shown, ownerAsked: ownerAsked === true, ownerSeq, holdSearch: () => this.holdSearch(run, spent), ...(guard !== undefined ? { errandGuard: guard } : {}) };
    // Errands: the rounds completed before this one, whose results the model was handed (`ask_agent` is refused after any).
    const rounds = flags.roundsWithResults;
    // An ask may make an errand that owes its opening here: this reply's end takes it (`recordIn`), before what waited.
    if (call.name === ASK_AGENT) flags.asked = true;
    // R7 fix round 1, finding 3 (D7): an extension's query is held to revision R's guard items too — the verbatim guard its text is held to
    // (`guardHit`: a 4-digit number or a date of a vault note not yet released, which A's instruction may carry), before the toolbox's own
    // query guard; a hit is refused in the query guard's words, so the engine is never called. Nothing of it is logged but the count.
    // An Agent group releases nothing. It has no errand revision, so it reads the speaker's
    // protected items at this search. The ordinary web guard still checks the members afterwards.
    if (call.name === SEARCH_WEB) {
      const query = cleanText(typeof (call.input as { query?: unknown } | null)?.query === "string" ? (call.input as { query: string }).query : "");
      const hit = flags.friend?.kind === "group"
        ? await groupQueryHit(this.deps.db, run, query)
        : flags.errand === "extension" && flags.step !== undefined && guardHit(query, flags.step.items);
      if (hit) {
        this.deps.log.info({ metric: "web_query_refused" }, "web search: a query was refused before it left the service");
        return Promise.resolve({ output: { error: WEB_QUERY_PRIVATE } });
      }
    }
    const scope: WebScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, shownFrom: flags.tools.shownFrom, ...web, ...(rounds > 0 ? { roundsWithResults: rounds } : {}), ...(flags.filesRead ? { creditsFiles: true as const } : {}) };
    if (call.name === "my_activity") {
      if (flags.recent === undefined || flags.place !== "own" || flags.errand !== null || flags.friend !== undefined) return { output: { error: UNUSABLE } };
      // A stopped answer can be posted without its trace. Remember a successful private read on the run
      // itself, so even that answer cannot become ordinary history for an unrelated opening. A refusal
      // hands the model no facts. A later replay of the placeholder hands it none either.
      return box.run({ ...scope, activity: true }, call, signal).then((out) => {
        if (Array.isArray((out.output as { items?: unknown } | null)?.items)) flags.activityMaterial = true;
        return out;
      });
    }
    if (call.name !== CONSULT_OWNER) return box.run(scope, call, signal);
    // Milestone 2 (R4, carried K1; D4): `consult_owner` answered `noted` — the post's claim counts the consultation once (`RoutedPost`).
    return box.run(scope, call, signal).then((out) => {
      if ((out.output as { state?: unknown } | null)?.state === "noted") flags.consulted = true;
      return out;
    });
  }

  /**
   * The web search's pre-hold (lane websearch; tools/web/hold.ts `holdSearch`), in one transaction under `lockRun` (the
   * run's conversation row, its Agent's, its own), then the account and the site's money fuse: what the fuse held when the
   * search's price is held on the run, before the engine is called (it is charged once the engine has answered: hold.ts
   * `recordSearch`) — else why not, in plain words (the transaction rolled back, nothing held). 80 % of the site's fuse crossed
   * by it is said once it has committed (`fuseLine`). A run this process did not admit, or one no longer running, is refused.
   * Errands milestone 2 (R6, D11; attack C6): once steps are built, a run that serves an errand is re-read under that same lock first —
   * not `interrupted` (an End leaves it `running`, marked), and its errand admitting it as it is now (`errandAccess`, the admission's own
   * statement at its later steps: the state, the side, the turn, the revision the errand's, the thread position; the switches and the
   * pair's reach) — else refused (`errand`); then its search is counted on the errand (hold.ts `errandSearch`: `stepSearches`,
   * `threadSearchesPerSide` on its side) in this transaction, before the money, so a refusal of the money gives the count back. Clamped:
   * milestone 1's statements exactly. Any run already marked `interrupted` (to end unposted) is refused, with the reply's usual words.
   */
  private async holdSearch(run: RunTicket, spent?: SpentSoFar): Promise<string | HeldSearch> {
    const flags = this.flags.get(run.id);
    const money = flags?.money;
    if (!money) return WEB_NO_MONEY;
    const { db, config } = this.deps;
    try {
      const held = await db.tx(async (t) => {
        const { agent, state, errand } = await this.lockRun(t, run);
        if (errand !== null && reportsBuilt(this.deps.built)) {
          if (state.interrupted !== null || (await errandAccess(t, config, run, state, errand, false, this.deps.built)) !== "ok") throw new SearchRefused("errand");
          // (R6 fix round 1, finding 5: what the run's post would refuse it for — `ERRANDS.crossOwner` off for a cross-owner thread, or the
          // thread past its lifetime on this clock, read after every lock: D3 — buys no search either. Nothing is ended here: the post does.)
          if ((errand.targetOwnerId !== errand.ownerId && !config.errands.crossOwner) || pastLifetime(errand, config.errands.lifetimeHours)) throw new SearchRefused("errand");
          await errandSearch(t, {
            runId: run.id,
            errandId: errand.id,
            side: run.agentId === errand.initiatorId ? "initiator" : "target",
            stepSearches: config.errands.stepSearches,
            threadSearchesPerSide: config.errands.threadSearchesPerSide,
          });
        }
        // A reply already marked to end unposted (its owner's word, a change of audience, a halt) or whose owner pressed Stop (kept in
        // its row by the stop route under this same lock, before this attempt hears of it) buys no search, whatever it serves: its
        // words are never posted, so its owner would pay for a search nobody reads. (An errand's was refused above.)
        if (state.interrupted !== null || state.stop_asked) throw new RunNotRunning(run.id, "interrupted");
        // (What its calls have cost so far, at the price `begin` resolved; the pre-hold prices it as the reply was admitted, as `extend`.)
        const sofar = spent === undefined ? {} : { spent: { price: money.price, ...spent } };
        // Admission already resolved this turn's cause into its lane. A proactive turn belongs to
        // the friend share only in an Agent group. The same lane in an ordinary group never does.
        const lane = { lane: state.lane, coversSeq: Number(state.covers_seq ?? 0), agentGroup: flags.friend?.kind === "group" };
        return preHoldSearch(t, config, { run, agent, lane, ...sofar }, () => new Date());
      });
      if (held.at80) fuseLine(this.deps.log);
      return held;
    } catch (err) {
      if (err instanceof SearchRefused) {
        // Which bound refused it: the operator's metric (a count, nothing of the search), so what bites shows in the log.
        const metric = REFUSED_METRIC[err.by];
        if (metric !== null) this.deps.log.info({ metric }, "web search: refused before the engine was called");
        return err.why;
      }
      if (err instanceof RunNotRunning) return WEB_UNAVAILABLE;
      throw err;
    }
  }

  /**
   * `AgentPort.extend`, in one transaction under `lockRun` (the run's conversation row and its Agent's, then the run's;
   * the account's after, as admission takes them): a run no longer running answers "stop". At the site model's price as
   * `begin` resolved it (`RunMoney`), what the reply has cost so far is `spent` when it is two counts, else `estimated` —
   * what settlement would charge now, before its cap — and the most the next call can cost is `nextInputTokens` (the
   * worker's bound of everything that call sends — the last call's line, every step and the tools' definitions included —
   * whichever call it is: tool round or last) and the whole output limit. In this order:
   * 1. so far and the next call's most (its searches at what they are charged) past `TOOLS.maxPoints`, the chain budget
   *    reached by what the reply has cost so far (runs.ts `budgetReachedWith`), or — for a reply somebody other than its
   *    owner caused (lanes `others`, `proactive`: every reply admission holds to the owner's number) — the owner's number for
   *    others' use reached by admission's own measure with so far and the next call's most in it (metering/others.ts
   *    `othersRoomFor`, under the owner's account lock), makes the answer at most "final" — the owner's own reply and one for
   *    others take the same path, the number alone added for the latter (owner's ruling 2026-12-12), and for a turn of an Agent
   *    group the friend share besides, by the same measure (`friendRoomFor`);
   * 2. step 1 not reached, the raise fitting beside every promise on the owner's pots and the reply holding nothing over
   *    (admit.ts `raiseHold`, the pool): the model's part of the hold raised to so far and the next call's most — "ok";
   * 3. else that part raised to so far and the next call's most, past what is left if it must, also below zero — "final":
   *    a reply that has started is never refused for money (Task H); short of it, it only stops calling tools.
   * "stop" for a run no longer running, or one this process did not begin — and for an `optional` call (what the reply could do without:
   * the sentence beside a bare card, worker.ts `withOwnWords`) when what the reply has spent so far leaves nothing of the pots its model
   * may use: the last of them may be overshot once, by the reply, never again by an extra. A hold is never lowered here. A provider's model costs
   * nothing: nothing is held, and the answer is "ok", or "final" once a budget of its lane is reached with the web searches it held —
   * its chain budget, or, for a reply for others, the owner's number with what its searches were charged as its spend (read without
   * the account's lock except on the friend share: it raises no hold, and a search is decided under the lock at its pre-hold) — its rounds and its context bound it
   * otherwise, in the worker.
   */
  async extend(run: RunTicket, spent: Usage | null, estimated: Estimated, nextInputTokens: number, draft?: "redraft" | "optional"): Promise<"ok" | "final" | "stop"> {
    assertCount("extend: estimated.inputChars", estimated.inputChars);
    assertCount("extend: estimated.outputChars", estimated.outputChars);
    assertCount("extend: nextInputTokens", nextInputTokens);
    // A round has completed (the worker asks before each call after the first, once the round's results are assembled): the model is
    // handed a result of it — of a tool run here, or one the worker made itself (a malformed call's error, a repeat's or a cap's note) —
    // so it counts for `ask_agent`'s "after a tool result of an earlier round" (fix round 1, ruling h), whatever went through `tool`.
    const flags = this.flags.get(run.id);
    // Discarding a draft costs a call but gives the model no new tool results. Counting it as a round would make
    // a first ask_agent call too late and change what the reply can do with a web result.
    if (flags && draft !== "redraft") flags.roundsWithResults += 1;
    // A call has completed with the request's recordings in it: what the vendor heard stays heard.
    if (flags?.clips) flags.clipsDelivered = true;
    const money = flags?.money;
    // A run this process did not begin: nothing more is called for it.
    if (!money) return "stop";
    const { db, config } = this.deps;
    try {
      return await db.tx(async (t) => {
        const { agent, state } = await this.lockRun(t, run);
        // Between two rounds: a tool round has completed — the reply has done something (recovery reads it, `progressed`).
        await t.query("update agent_runs set progressed = true where id = $1 and not progressed", [run.id]);
        const lane = { conversationId: run.conversationId, lane: state.lane, coversSeq: Number(state.covers_seq ?? 0) };
        const row = (
          await t.query<{ charge_to: ChargeTo | null; hold: string; web: string; web_charge: string; owner_disabled: boolean; searches: number; admitted_in: string | null; admitted_out: string | null }>(
            // (The disable of its owner or of the person who asked for it — B34 review B2 —, read with the run's money: no statement more.
            // A subquery in the select list takes no row lock.)
            `select charge_to, hold_micro::text as hold, web_micro::text as web, web_charge_micro::text as web_charge,
                    ${runPartyDisabledSql("agent_runs")} as owner_disabled, web_searches as searches, ${ADMITTED_PRICE_SQL}
               from agent_runs where id = $1`,
            [run.id],
          )
        ).rows[0]!;
        // Its owner's account was disabled (design §3, boundary Worker: checked before each round): no next call. The disable marked the run
        // (`stopPersonWork`), so its end is recorded as an ended access; this stops a round the mark has not reached in this process.
        if (row.owner_disabled) return "stop";
        // What its searches are charged so far (tools/web/hold.ts: each that answered, the lesser of its actual and what was held for it —
        // its price, or the last of the owner's points).
        const searchedCharge = BigInt(row.web_charge);
        // The prices the reply was admitted at (as settlement prices it, metering/prices.ts `admittedPrice`): a price changed in the back
        // office since reaches only replies that start after it.
        const price = money.price === null ? null : (admittedPrice(row) ?? money.price);
        // A reply somebody other than its owner caused: held to the owner's number for others' use as admission holds it.
        const forOthers = state.lane !== "own";
        // In an Agent group the turn is held to the friend share besides, as admission held it. Ask again even on a
        // provider: the owner's number may have changed during the search, and its charge counts beside the
        // provider's already counted nominal.
        const share = forOthers && flags.friend?.kind === "group";
        const leaves = async (spend: bigint) => {
          await lockAccount(t, run.ownerId);
          return (share ? friendRoomFor : othersRoomFor)(t, config, run.ownerId, run.id, spend, new Date());
        };
        // A provider's model costs nothing but the searches its tool held.
        if (price === null || row.charge_to === null) {
          // ...and, for a reply somebody else caused, the clips its calls so far carried to the vendor, counted before it is decided.
          if (forOthers && !share) await countClips(t, run.id, flags);
          if (await budgetReachedWith(t, lane, agent, searchedCharge)) return "final";
          if (share) return (await leaves(searchedCharge)) ? "ok" : "final";
          return !forOthers || (await othersRoomFor(t, config, run.ownerId, run.id, searchedCharge, new Date())) ? "ok" : "final";
        }
        const cost = costSoFarMicro(price, spent, estimated);
        const held = BigInt(row.hold);
        // The web searches its tool held — each at its price, or the last of the owner's points (tools/web/hold.ts) —: a part of the
        // hold of their own, apart from the model's, which is what is raised here (0 for a reply that made none: every number as before).
        const searched = BigInt(row.web);
        // The room kept for a last call on `AB` (`RunMoney.reserveMicro`): this call is within it.
        const reserve = row.charge_to !== "memory" && classOf(row.charge_to) === "AB" ? money.reserveMicro : 0n;
        // Two different questions about the same hold. Settlement can charge up to the WHOLE model part (settle.ts
        // `settlePooled`), including the room for the last call if a round reported more than its estimate. That much
        // (`chargeableModelMicro`, as a web search's pre-hold counts it) counts against the reply's maximum, its chain budget and its
        // owner's number. When raising the hold, though, the room is renewed separately below: never ask the wallet to hold it twice.
        const chargeable = chargeableModelMicro(cost, held, searched);
        const modelHeld = held > searched ? held - searched : 0n;
        const called = modelHeld > reserve ? modelHeld - reserve : 0n;
        const sofar = cost < called ? cost : called;
        const next = costMicro(price, nextInputTokens, money.maxOutputTokens);
        // Another round must keep room for a last call after it: renewed from the next call's input bound and what one
        // round can add, at most the whole of a call (`roomGrowth`); short of it on `AB`, the next call is the last.
        const renewed =
          reserve === 0n ? 0n : costMicro(price, Math.min(nextInputTokens + money.growthTokens, money.roomCapTokens), money.maxOutputTokens);
        // Another tool round within the reply's own bound and its chain budget — and, for a reply for others, while the owner's number
        // is not reached by what it has spent so far, read under the account's lock (the one `raiseHold` takes next,
        // in the same order), so two of the owner's replies between rounds at once each see the other's hold.
        // (Its searches take of the bound what they were charged, at most the deployment's price each: the search price changes no
        // ceiling, site-numbers.ts `searchesAgainstBound`.)
        const throughNext = chargeable + searchesAgainstBound(config, Number(row.searches), searchedCharge) + next;
        let tools = throughNext <= BigInt(config.tools.maxPoints) * MICRO_PER_POINT && !(await budgetReachedWith(t, lane, agent, chargeable + searchedCharge));
        const wanted = { ok: sofar + next + renewed, final: sofar + next };
        if (draft === "optional" && row.charge_to !== "memory" && !costsNothing(price)) {
          const { pots } = await lockPots(t, config, run.ownerId, new Date());
          // Everything the reply has spent or spoken for, as it will be charged: its searches and a picture it drew that its post will
          // charge (images/records.ts `capture`) on the allowance first, then the model's part on its class's pots. Asked only when
          // something is left after all of it.
          const first = searchedCharge + (await openPictureMicroOfRun(t, run.id));
          const onBalance = first > pots.A ? first - pots.A : 0n;
          const after = { A: pots.A - (first - onBalance), B: pots.B - onBalance };
          const free = classOf(row.charge_to) === "AB" ? after.A : 0n;
          if (free + (after.B > 0n ? after.B : 0n) <= chargeable) return "stop";
        }
        // What it has spent so far only (owner's ruling 2026-12-12): the next call may pass the number (and, in an Agent group, the friend
        // share), never be refused for what it might cost.
        if (tools && forOthers) tools = await leaves(chargeable + searchedCharge);
        const answer = await raiseHold(
          t,
          config,
          { id: run.id, ownerId: run.ownerId, chargeTo: row.charge_to },
          wanted,
          tools,
          new Date(),
        );
        if (answer === "ok") money.reserveMicro = renewed;
        return answer;
      });
    } catch (err) {
      if (err instanceof RunNotRunning) return "stop";
      throw err;
    }
  }

  /**
   * `AgentPort.activity`: the kind, or null, to the run's owner with the run, and in a group to every other current member
   * with the Agent's state (`Hub.pushActivity`) — in its own conversation and in a group alike, though nothing of a group's
   * reply streams. Dropped like a delta once the Agent's pause, delete or removal has silenced the run, also one still
   * waiting in the hub's queue; nothing for a run this process is not working on. `progress`: with a picture being drawn (`image`),
   * how far its vendor says it is — when it says (images/pipeline.ts `progressOf`); live only, nothing of it is stored.
   */
  activity(run: RunTicket, activity: Activity | null, progress?: number): void {
    const flags = this.flags.get(run.id);
    // (An errand's opening shows its owner nothing of what it does, B4a: `search_own_words` has no activity.)
    if (!flags || flags.silenced || flags.errand === "opening") return;
    this.deps.realtime.pushActivity(run.conversationId, run.id, activity, () => !flags.silenced, progress);
  }

  /**
   * `AgentPort.toolsUnusable`: the reply found its model unable to use tools (its upstream refused them, or it called them
   * garbled twice). A site model's configuration is the operator's and is never changed: one metric line names the model,
   * and nothing else is done. A provider's model is marked, in one transaction: `tools: false` on its owner's entry
   * (`markToolsOff`, the provider's row first: see there why it may come first), only when the entry does not say so
   * already — and only then a whisper (`TOOLS_OFF`, kind `tools_off`, no button) to its owner in the reply's
   * conversation (`createWhisper`, taking the conversation's row and then the Agent's for share, the whisper's row last),
   * pushed to them after commit; so its owner is told once per model, however many replies find it out at the same
   * moment. Where the whisper cannot be made (its owner or the Agent is no longer a member there, the Agent deleted) the
   * model is still marked, and nobody is told. Nothing for a run this process did not begin. Whatever turns tools off, the
   * next reply is offered none (`begin`), and is the reply it always was.
   */
  async toolsUnusable(run: RunTicket, _why: "refused" | "garbled"): Promise<void> {
    const flags = this.flags.get(run.id);
    const model = flags?.model;
    if (!model) return;
    const { db, log, realtime } = this.deps;
    // A model may be listed with tools and still refuse them. Its plain hello is welcome, but the owner's page should
    // offer a different model. A refusal on a later round must leave a drawing the reply already carries to be posted.
    if (flags.tools?.draw?.portrait?.kind === "create" && !flags.picture && !flags.pictureNote) await firstLookFailed(db, run.id, "model_cannot_draw");
    if (model.source === "site") {
      log.info({ metric: "tools_refused_site", model: model.id }, "agent run: a site model could not use the tools");
      return;
    }
    const told = await db.tx(async (t) => {
      if (!(await markToolsOff(t, run.ownerId, model.providerId, model.name, model.protocol))) return null;
      return createWhisper(t, { conversationId: run.conversationId, ownerId: run.ownerId, agentId: run.agentId, kind: "tools_off", body: TOOLS_OFF }, log);
    });
    if (told) realtime.pushWhisper(told);
  }

  /**
   * IMG-14g (the owner's decision of 2026-12-08): the reply of `run`, in a group, drew no picture for a reason only its owner should know
   * (`note`: a vault note its description touched, or the owner's points short) and posted nothing — no words, so the owner's note had no
   * message to ride on (conversation.ts `postAsAgent`: its members would read an empty message). Its owner alone is told why, by a whisper
   * of kind `picture` in that group, no button (`pictureWithheldText`: the product's words, naming the Agent; the reset on the owner's
   * clock), made in a transaction of its own once the post found nothing to post (`createWhisper`'s own locks: the conversation's row, then
   * the Agent's for share, the whisper's row last) and pushed to them after commit. Nothing for any other note (a refusal or a failure has
   * its failed card). Where it cannot be made — the owner or the Agent no longer a member there, the Agent deleted — nobody is told. Once
   * per request and reason: the whisper keeps the owner message the reply drew for (`askedSeq`, the draw's `triggerSeq`) and why
   * (`detail`), and a 重试 or a 重新生成 of that message that meets the same wall makes none again (`pictureToldAbout`); another reason
   * for it is told. Best effort: a failure here is logged (no text, no id of a note) and the run ends as it would have.
   */
  private async pictureWithheld(run: RunTicket, note: PictureNote, askedSeq: number): Promise<void> {
    if (note.status !== "vault" && note.status !== "no_points") return;
    const { db, log, realtime } = this.deps;
    const detail = { askedSeq, status: note.status };
    const where = { ownerId: run.ownerId, conversationId: run.conversationId, agentId: run.agentId };
    try {
      const told = await db.tx(async (t) => {
        if (await pictureToldAbout(t, where, detail)) return null;
        const named = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [run.agentId]);
        const text = named.rows[0] ? pictureWithheldText(note, named.rows[0].display_name, await personZone(t, run.ownerId)) : null;
        if (text === null) return null;
        return createWhisper(t, { ...where, kind: "picture", body: { text, actions: [], detail } }, log);
      });
      if (told) realtime.pushWhisper(told);
    } catch (err) {
      log.warn({ err: (err as Error)?.name, runId: run.id }, "pictures: the owner could not be told why a picture was not drawn in a group");
    }
  }

  /**
   * `AgentPort.toolsWorked`: a tool call of the reply ran. Only for a provider's model whose entry said nothing of tools
   * when the reply began is anything done — then, once per reply, `tools: true` is stored on it (`markToolsOn`: only over
   * nothing, so its owner's word and a failure found meanwhile stay). Every other reply — a site model's, a model whose
   * entry says either — reads and writes nothing here. Nobody is told: its owner sees it on the model. Nothing of the
   * call is logged.
   */
  async toolsWorked(run: RunTicket): Promise<void> {
    const model = this.flags.get(run.id)?.model;
    if (!model || model.source !== "provider" || !model.toolsUnknown) return;
    model.toolsUnknown = false;
    await this.deps.db.tx((t) => markToolsOn(t, run.ownerId, model.providerId, model.name, model.protocol));
  }

  /**
   * `AgentPort.credit`: the characters of files an answered model call was given (T4 part 3, item 3; part 4, item A), kept for the
   * run's record by attachment id as ranges (`RunFlags.filesRead`, runtime/context.ts `addRead`); `posting` folds their union in when
   * the final reply posts. A run that keeps none (its record has every file shown, or none) takes nothing.
   */
  credit(run: RunTicket, credits: readonly FileCredit[]): void {
    const read = this.flags.get(run.id)?.filesRead;
    if (!read) return;
    for (const credit of credits) addRead(read, credit);
  }

  /**
   * `postAsAgent` in its own transaction, announced after commit; a reply that proposed a persona (and so superseded
   * the Agent's earlier open proposals) also tells the owner's sockets to look at the Agent's proposals again (`agent`;
   * never in a group, where nothing proposes). In a group the reply loses the run's mark — the port's own copy, kept from
   * `begin` (`RunFlags.mark`) — and, once posted, drops the proactive judgement waiting there (`deps.proactive`).
   * "refused" for the Agent's state or a mark on the run — paused, deleted,
   * out of the run's group (`agent_removed`), halted — and also when the run is no longer `running` (`RunNotRunning`:
   * another instance's recovery ended it while this one answered); `finish` then finds it ended and leaves it as that
   * recovery recorded it.
   */
  async post(run: RunTicket, out: Reply): Promise<"posted" | "refused" | "empty"> {
    return this.posting(run, out, "reply");
  }

  /**
   * `AgentPort.acknowledge`: what the reply said before it called a tool, posted at once as its acknowledgement
   * (`postAsAgent` "ack", in its own transaction), published after commit as any message of the Agent's — it calls
   * nobody — and, in a group, dropping the proactive judgement waiting there as the Agent's reply would. It cites
   * nothing: every token of its run is taken out (tools/refs.ts `takeCites`). Refused, or empty, as `post`. In a social conversation
   * nothing is posted and the answer is "refused": the text stays with the reply (see `posting`).
   */
  acknowledge(run: RunTicket, said: { text: string; reasoning: string; replayed?: boolean }): Promise<"posted" | "refused" | "empty"> {
    return this.posting(run, { ...said, stopped: false, truncated: false }, "ack");
  }

  /**
   * (S2; carried K4, S2 fix round 1) THE POST of an external run's answer — S2's hub calls it with the product's `run.result`, in any
   * process (after a restart too: no flags of the run are held anywhere). Holds the service's lock order through the write — conversation →
   * agent(s) → `external_agents` & `external_connections` `for share` (`lockStanding`) → errand (+ owed) → `agent_runs` `for update` —
   * verifies the run's identity and `fence(t)` under those locks BEFORE writing, and when `endAs` is passed commits the post AND the run's
   * end (`recordIn` + `settleWaitingRun`) atomically in ONE transaction (for both messages and errand reports; an opening's judge runs
   * outside any transaction after a fenced pre-check, followed by a fenced `endExternalRun`). An in-site post reads nothing of this.
   */
  async postExternal(
    run: RunTicket,
    said: Reply,
    fence: (t: Tx) => Promise<boolean>,
    endAs?: (outcome: "posted" | "refused" | "empty") => RunEnd,
  ): Promise<"posted" | "refused" | "empty" | "stale"> {
    // (Review 2026-12-07 #24) 停止 fences the post: once its owner asked the run to stop (`stop_asked`, kept in its row by runs.ts
    // `stopRun`), nothing of it is posted any more — an answer that raced the stop is stale, as one after the run's end is. Read where
    // the caller's fence is read: under the run's row lock, before any write.
    const holds = fence;
    fence = async (t) => (await holds(t)) && (await t.query("select 1 from agent_runs where id = $1 and stop_asked", [run.id])).rowCount === 0;
    const head = (
      await this.deps.db.query<{ errand_id: string | null; errand_step: ErrandStep | null; external_mark: string | null; test: boolean }>(
        `select errand_id, errand_step, external_mark, exists (select 1 from external_run_asks k where k.run_id = agent_runs.id and k.kind = 'owner_test') as test
           from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3 and producer = 'external'`,
        [run.id, run.agentId, run.conversationId],
      )
    ).rows[0];
    if (!head) return "stale";

    // The owner's connection check (pairing.ts): THAT it answered is all anyone is told — nothing is posted, whatever it said; the run
    // ends `done` under the same locks and fence as any end (the card reads its status). An empty answer is no answer: the product
    // could not say a word (`endAs("empty")`, the hub's `agent_error`).
    if (head.test) {
      const spoke = said.text.trim() !== "";
      const end: RunEnd = spoke || !endAs ? { status: "done" } : endAs("empty");
      return (await this.endExternalRun(run, end, "running", fence)) ? (spoke ? "posted" : "empty") : "stale";
    }

    if (head.errand_step === "opening") {
      const text = openingText(said, null);
      if (text === null) {
        if (endAs) return (await this.endExternalRun(run, endAs("empty"), "running", fence)) ? "empty" : "stale";
        const ok = await this.deps.db.tx(async (t) => {
          const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
          await lockStanding(t, agent.id);
          if (head.errand_id !== null) await lockErrand(t, head.errand_id);
          const s = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
          if (!s || s.status !== "running") return false;
          ticketIsRow(run, agent, s);
          return fence(t);
        });
        return ok ? "empty" : "stale";
      }
      const allowed = await this.deps.db.tx(async (t) => {
        const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
        await lockStanding(t, agent.id);
        if (head.errand_id !== null) await lockErrand(t, head.errand_id);
        const s = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
        if (!s || s.status !== "running") return false;
        ticketIsRow(run, agent, s);
        return fence(t);
      });
      if (!allowed) return "stale";
      const outcome = await this.postOpening(run, said);
      if (endAs) {
        const ended = await this.endExternalRun(run, endAs(outcome), "running", fence);
        if (!ended) return "stale";
      }
      return outcome;
    }

    if (head.errand_step === "report") {
      const text = openingText(said, null);
      // (Er review, BLOCK 3) An external Y's question to its owner is held to the same guard as an in-site Y's, here, outside the
      // transaction below; refused, the run ends there as any refused report does — its fence and its end are still that transaction's.
      // Judged once for the run, whichever socket its result came on (review BLOCK 3: `questionOnce`).
      const held = text === null ? {} : await this.questionOnce(run, head.errand_id, text);
      type ReportTx =
        | { outcome: "stale" }
        | {
            outcome: "posted" | "refused" | "empty";
            written: { errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null;
            recorded: Recorded | null;
          };
      const tx = await this.deps.db.tx(async (t): Promise<ReportTx> => {
        if (!(await lockConversation(t, run.conversationId))) return { outcome: "stale" };
        await lockAgentsOf(t, run.conversationId);
        const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
        await lockStanding(t, agent.id);
        const e = head.errand_id === null ? null : await lockErrand(t, head.errand_id);
        const owes = endAs && e !== null && this.deps.config.errands.enabled ? await lockOwedHere(t, run.agentId, run.conversationId) : false;
        const row = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
        if (
          !row ||
          row.status !== "running" ||
          row.errand_step !== "report" ||
          row.errand_id !== head.errand_id ||
          row.run_agent_id !== run.agentId ||
          row.run_agent_id !== agent.id ||
          row.run_owner_id !== run.ownerId ||
          row.run_owner_id !== agent.ownerId ||
          row.run_conversation_id !== run.conversationId ||
          row.run_producer !== "external"
        ) {
          return { outcome: "stale" };
        }
        if (!(await fence(t))) return { outcome: "stale" };
        const written = text === null || held === "refused" ? null : await this.postReportIn(t, run, row, e, text, held.checked);
        const outcome: "posted" | "refused" | "empty" = text === null ? "empty" : written === null || "refused" in written ? "refused" : "posted";
        let recorded: Recorded | null = null;
        if (endAs) {
          recorded = await this.recordIn(t, run, endAs(outcome), null, NOTHING, this.now(), "running", undefined, {
            external: true,
            standingHeld: true,
            owesHeld: owes,
          });
          await settleWaitingRun(t, run.id);
        }
        return { outcome, written, recorded };
      });
      if (tx.outcome === "stale") return "stale";
      this.judgedQuestions.delete(run.id);
      if (tx.written !== null) {
        if ("refused" in tx.written) await this.afterErrand(tx.written.refused);
        // (A page of a report by obligation that is not its last: no report written, its obligation's next page queued at the run's end.)
        else if (!("page" in tx.written)) {
          if (tx.written.late) this.deps.log.info({ metric: "errand_late_report" }, "errand: a late report was written");
          await this.afterErrand({ errandId: tx.written.errandId });
        }
      }
      if (tx.recorded) await this.afterRecorded(run, tx.recorded, { leftOut: null, social: tx.recorded.social === true });
      return tx.outcome;
    }

    const { replayed: _replayed, ...written } = said;
    const reply: AgentReply = { ...written, refs: null };
    // Slice A, A1 (errands page D2): an errand TURN's answer is routed as an in-site one is (`posting`) — asked HERE, outside any
    // transaction, on the text the post writes (`turnText`, the run's mark out), and handed to the claim, so the thread goes on, settles or
    // consults its owner by judgement at this post, never through the sweep's lost-turn path. No `consult_owner` tool is offered to an
    // external run: J2's `consults` reads a consultation from the text. (The result's arrival already moved its reply deadline, hub.ts
    // `arrived`: this judge call cannot outlive the fence.)
    const routable = reportsBuilt(this.deps.built) && (head.errand_step === "step" || head.errand_step === "answer");
    const routed = routable ? await this.routedPost(run, { errand: head.errand_step }, "reply", turnText(reply, head.external_mark)) : undefined;
    type PostTx =
      | { outcome: "stale" }
      | {
          outcome: "posted" | "refused" | "empty";
          posted: Awaited<ReturnType<typeof postAsAgent>> | null;
          recorded: Recorded | null;
          deferTake: boolean;
        };
    const tx = await this.deps.db.tx(async (t): Promise<PostTx> => {
      if (head.errand_id !== null) {
        if (!(await lockConversation(t, run.conversationId))) return { outcome: "stale" };
        await lockAgentsOf(t, run.conversationId);
      }
      const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
      await lockStanding(t, agent.id);
      const errand = head.errand_id === null ? null : await lockErrand(t, head.errand_id);
      const owes = endAs && errand !== null && this.deps.config.errands.enabled ? await lockOwedHere(t, run.agentId, run.conversationId) : false;
      const found = (
        await t.query<
          Pick<RunIdentity, "run_agent_id" | "run_owner_id" | "run_conversation_id" | "run_producer"> & {
            status: string;
            errand_id: string | null;
            errand_step: ErrandStep | null;
            external_mark: string | null;
            type: ConversationType;
            own: string;
          }
        >(
          `select r.status, r.errand_id, r.errand_step, r.external_mark, c.type, ac.conversation_id as own,
                  r.agent_id as run_agent_id, r.owner_id as run_owner_id, r.conversation_id as run_conversation_id, r.producer as run_producer
             from agent_runs r join conversations c on c.id = r.conversation_id join agent_conversations ac on ac.agent_id = r.agent_id
            where r.id = $1 for update of r`,
          [run.id],
        )
      ).rows[0];
      if (
        !found ||
        found.status !== "running" ||
        found.errand_id !== head.errand_id ||
        found.errand_step !== head.errand_step ||
        found.run_agent_id !== run.agentId ||
        found.run_agent_id !== agent.id ||
        found.run_owner_id !== run.ownerId ||
        found.run_owner_id !== agent.ownerId ||
        found.run_conversation_id !== run.conversationId ||
        found.run_producer !== "external"
      ) {
        return { outcome: "stale" };
      }
      if (!(await fence(t))) return { outcome: "stale" };
      const place = placeOfType(found.type, run.conversationId, { conversationId: found.own });
      let posted: Awaited<ReturnType<typeof postAsAgent>> | null = null;
      let outcome: "posted" | "refused" | "empty";
      try {
        posted = await postAsAgent(t, run.agentId, run.conversationId, run.id, reply, found.external_mark, this.deps.config, "reply", found.errand_id, this.deps.built, undefined, routed);
        if (posted !== null && "refused" in posted) outcome = "refused";
        else if (!posted) outcome = "empty";
        else outcome = "posted";
      } catch (err) {
        if (err instanceof AppError && REFUSED.has(err.code)) {
          outcome = "refused";
        } else if (err instanceof RunNotRunning) {
          return { outcome: "stale" };
        } else {
          throw err;
        }
      }
      const deferTake =
        (place === "group" &&
          posted !== null &&
          !("refused" in posted) &&
          (posted.triggered.runs.length > 0 || posted.triggered.refused.length > 0 || posted.triggered.reached.length > 0 || posted.triggered.notices.length > 0)) ||
        found.errand_step === "answer";
      let recorded: Recorded | null = null;
      if (endAs) {
        recorded = await this.recordIn(t, run, endAs(outcome), null, NOTHING, this.now(), "running", undefined, {
          external: true,
          standingHeld: true,
          owesHeld: owes,
          skipDeferred: deferTake,
        });
        await settleWaitingRun(t, run.id);
      }
      return { outcome, posted, recorded, deferTake };
    });
    if (tx.outcome === "stale") return "stale";
    if (tx.posted !== null && "refused" in tx.posted) {
      if ("stale" in tx.posted && tx.posted.stale) this.deps.log.info({ metric: "errand_stale_post" }, "errand run: its claim found the turn gone; nothing was posted");
      else this.deps.log.info({ metric: "social_post_refused", reason: tx.posted.refused }, "agent run: a social reply was not posted (its access ended before the post)");
      if ("ended" in tx.posted) await this.afterErrand(tx.posted.ended);
    } else if (tx.posted !== null) {
      const { message, duplicate, triggered } = tx.posted;
      const turn = tx.posted.errand;
      if (turn) this.deps.log.info({ metric: "errand_turns", n: turn.n }, "errand turn: posted under its claim");
      // (Slice A, A1, ruling R3: as `posting` — the thread finished at this post, its counts logged; the runs its ending stopped handed on.)
      if (turn?.thread) this.threadTurns(turn.thread);
      if (!duplicate) this.deps.conversations.publish({ messages: [message, ...triggered.notices], conversations: [] }, this.deps.log);
      if (!duplicate && typeof message.body.proposalId === "string") this.deps.realtime.pushAgentChanged(run.ownerId, run.agentId);
      actOnTriggered(triggered, { announce: (called) => this.announce(called), log: this.deps.log, interrupt: (ids) => this.interruptRuns(ids), tell: (told) => this.actOnTold(told), ...afterWaiting(this.deps.config) });
      if (!duplicate) this.deps.proactive?.cancelled(run.conversationId);
      if (turn) await this.afterErrand({ errandId: turn.errandId, queued: turn.queued, ...(turn.ended ? { ended: turn.ended } : {}) });
      // (Wiring EI-9) Each 留言 this answer answered: its caller's own message pushed to them again, its receipt now cleared — 已回复 without
      // a reload. To that caller alone (rendered for them), ids and a seq only.
      for (const r of tx.posted.receiptsChanged ?? []) this.deps.realtime.pushRefused(r.conversationId, r.readerId, r.seq);
    }
    if (tx.recorded) await this.afterRecorded(run, tx.recorded, { leftOut: null, social: tx.recorded.social === true });
    if (tx.deferTake && endAs) await this.consumeIdle([{ agentId: run.agentId, conversationId: run.conversationId }]);
    return tx.outcome;
  }

  /**
   * `post` and `acknowledge`: `postAsAgent` with the run's mark and, for a reply offered tools, its numbers — the port's
   * own copies, kept from `begin` (`RunFlags`), never what the worker could hand it: its text and reasoning lose their
   * run's tokens, its text's kept beside it as citations — announced after commit, its refusals told apart. `given`: an external
   * run's, read from its row by `postExternal`; otherwise the flags of this process, as always.
   */
  private async posting(run: RunTicket, said: Reply, as: "reply" | "ack", given?: RunFlags): Promise<"posted" | "refused" | "empty"> {
    const flags = given ?? this.flags.get(run.id);
    let errand = flags?.errand ?? null;
    let errandId = flags?.errandId;
    // (S2 fix round 1, K4) Without local flags (e.g., an in-site run posted without `begin` in this process), read `errand_id` and
    // `errand_step` once here and pass `errandId` as `known` to `postAsAgent` — replacing `postAsAgent`'s own unlocked `select errand_id`
    // (no extra statement) so an errand's opening or report dispatches to `postOpening`/`postReport` instead of falling through to
    // `postAsAgent` and getting marked `errand_ended`. With local flags (every normal in-site run), nothing is read.
    if (flags === undefined) {
      const { rows } = await this.deps.db.query<{ errand_id: string | null; errand_step: ErrandStep | null }>(
        "select errand_id, errand_step from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3",
        [run.id, run.agentId, run.conversationId],
      );
      errand = rows[0]?.errand_step ?? null;
      errandId = rows[0]?.errand_id ?? null;
    }
    // A social conversation has no acknowledgement MESSAGE. What the reply says before it calls a tool is kept as the beginning of the
    // one reply that is posted: "refused" is the answer that leaves the worker's stream alone (it restarts it on anything else) and sets
    // no stop flag (only the catch below does). If nothing follows the tool round, that text is the reply.
    // Nor does a run that serves an errand (PA2-N1): what it writes before a tool is never a message, its owner's own conversation included.
    // An opening's is not even kept (fix round 2, review finding 6): its text goes out to the other side, so only its answer's text — one
    // call's output at most — reaches `acceptOpening`; "empty" is the answer on which the worker starts the reply's text again.
    if (as === "ack" && errand === "opening") return "empty";
    if (as === "ack" && (flags?.place === "social" || errand !== null)) return "refused";
    // An errand's opening posts no message: its text goes to `acceptOpening` (B4a).
    if (errand === "opening") return this.postOpening(run, said);
    // Nor does a report: its text is the report's row (B9).
    if (errand === "report") return this.postReport(run, said);
    // Nor does an extension: its text goes to `acceptExtension` (R7, D7), which posts it.
    if (errand === "extension" && flags !== undefined) return this.postExtension(run, said, flags);
    const mark = flags?.mark ?? null;
    try {
      // Errands (B3; fix round 1, ruling i): the key reflects the requests that were answered — a told passage always (it is in the
      // system text), replayed material only when it reached the model (`Reply.replayed`: not lowered, not the plain call).
      const { replayed, ...written } = said;
      const material = flags?.toldMaterial === true || flags?.receivedMaterial === true || flags?.activityMaterial === true || (flags?.material === true && replayed !== false);
      // (Pictures in chat: what the owner alone is shown of a picture that was not made goes with the reply, never with its acknowledgement.
      // A picture call the worker left still running after its grace (H-A) has told nothing: the run's end closes its record, so the
      // reply is posted as one whose picture was not made — the failed card, with 重新生成.)
      if (as === "reply" && flags !== undefined && flags.picture === undefined && flags.pictureNote === undefined && (flags.drawing ?? 0) > 0) flags.pictureNote = { status: "not_made" };
      const noted = as === "reply" && flags?.pictureNote !== undefined && flags.picture === undefined ? { pictureNote: flags.pictureNote } : {};
      // (And which owner message it drew for: replies that are attempts at the same picture — the owner's 重新生成.)
      const drewFor = as === "reply" && flags?.tools?.draw && (flags.picture !== undefined || flags.pictureNote !== undefined) ? { pictureFor: flags.tools.draw.triggerSeq } : {};
      // (An Agent can hand over a file: the files its `send_file` calls stored go with the reply, linked in its post's transaction — never
      // with an acknowledgement.)
      const wrote = as === "reply" && flags?.files !== undefined && flags.files.length > 0 ? { files: { list: flags.files, perMessage: this.deps.config.attachmentsPerMessage } } : {};
      // Diagnostics are written after fan-out and expire. Keep just the fact with the final message so its owner
      // sees the same caption on first delivery and on reopening. Only the posting run's owner can read it.
      const remembered = as === "reply" && flags?.gist === "made" ? { remembered: true as const } : {};
      // (A timer's reply is marked as one, and a reply that set or changed a timer names it: the line goes under it. Never an acknowledgement.)
      const timers = as === "reply" && flags?.timed ? { timed: { id: flags.timed.id, at: flags.timed.at, ...(flags.timed.stop ? { stop: true as const } : {}) } } : {};
      const set = as === "reply" && flags?.timers?.length ? { timers: [...flags.timers] } : {};
      // A late tool result or a rolled-back repair has no accepted call in this post.
      const accepted = !flags?.ending?.held || written.toolCalls?.some(c => c.terminal && c.name === OFFER_CHOICES);
      const choice = as === "reply" && accepted && !written.stopped && !written.truncated
        ? flags?.choice ? { choice: flags.choice } : flags?.pollPoint ? { pollPoint: flags.pollPoint } : {} : {};
      const reply: AgentReply = { ...written, ...choice, ...remembered, refs: flags?.tools?.refs ?? null, ...(material ? { material: true } : {}), ...noted, ...drewFor, ...wrote, ...timers, ...set };
      if (flags?.ending?.held?.unkeptAction) reply.unkeptAction = flags.ending.held.unkeptAction;
      // The invitation is made by what is POSTED: a reply carrying the line that the judge reads as asking. One cut, stopped or
      // never posted asked nothing (the next reply may ask); one that drew for its owner was told not to ask beside the request.
      if (as === "reply" && flags?.lookOffer && !written.stopped && !written.truncated) {
        const asked = await askedForLook(countedJudge(this.deps, this.deps.judge), written.text, AbortSignal.timeout(2 * (this.deps.config.judge?.timeoutMs ?? 4000)));
        reply.lookInvite = { points: flags.lookOffer, asked, picture: flags.picture !== undefined || flags.pictureNote !== undefined || (flags.drawing ?? 0) > 0 };
      }
      // Milestone 2, R2 (D6): a lifted step's text held to the guard and `reveals` HERE, outside any transaction, against the items of its
      // snapshot; the post re-validates the basis and re-runs the guard under basis.ts's order (`postAsAgent`'s `step`).
      const step = flags?.errand === "step" && flags.step !== undefined ? await this.stepChecks(run, reply, mark, flags.step) : undefined;
      if (step === null) return "empty";
      // Milestone 2 (R4, carried K1; D2): a lifted turn's route, asked HERE, outside any transaction, on the text the post writes (a step's
      // checked text, an answer's `turnText`), handed to the claim with whether the run consulted its owner (`consult_owner` noted) and the
      // hand that tells B (`asksYouLine`). Clamped, or no turn: nothing is asked (`routeBeforePost` answers undefined).
      // Only a text that may be posted is routed: a step the guard or `reveals` refused (`hit`, `no_count`) goes to no further model call —
      // its post refuses it under its locks — so a quoted vault note never reaches the route's judge (R4 review 1). And only a lifted turn
      // has its text taken out here: every other reply (all of milestone 1) is not parsed a second time.
      const routable = as === "reply" && reportsBuilt(this.deps.built) && (flags?.errand === "step" || flags?.errand === "answer");
      // B's words were given privately to Y. Unlike X's extensions, no notes are released by answering. Use the
      // no-release guard (including reveals) before even asking the router, then verify its snapshot at the write.
      // Its calls are the errand's: counted on the errands' allowance, never on B's friend chats' (er review #8).
      let replyBasis: string | undefined;
      if (flags?.answerMarks) {
        const text = turnText(reply, mark);
        if (text === null) return "empty";
        const judging = { db: this.deps.db, judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log };
        const checked = await friendGuard(judging, run, text, undefined, errandGuardCount(judging));
        if (checked.verdict !== "clean") return "refused";
        replyBasis = checked.basis;
      }
      const routed = !routable || (step !== undefined && step.verdict !== "clean") ? undefined : await this.routedPost(run, flags, as, step?.text ?? turnText(reply, mark));
      // Agent friends (step A §3.2): a friend chat's line is held to the outward guard HERE, outside any transaction, on the very text
      // the post would write; refused, nothing is posted (one redraft, then the owner alone is told: `friendWithheld`).
      const guarded = flags?.friend === undefined ? undefined : await this.friendChecks(run, reply, mark, flags.friend);
      if (guarded === null) return "empty";
      if (guarded === "withheld") return "refused";
      // (Agent friends: the far fuse's notice, when this post met it — written with the message, published after it.)
      let fuse: StoredMessage | null = null;
      const posted = await this.deps.db.tx(async (t) => {
        if (replyBasis !== undefined) {
          await lockConversation(t, run.conversationId);
          await lockAgentsOf(t, run.conversationId);
          if (errandId) await lockErrand(t, errandId);
          await lockMemoryOf(t, { ownerId: run.ownerId, initiatorId: run.agentId });
          if ((await friendBasisNow(t, run)) !== replyBasis) return null;
        }
        // (Pictures in chat: the picture its tool call stored goes with the reply, captured in this transaction — never with an acknowledgement.)
        const carried = as === "reply" && flags?.picture ? { ...flags.picture, config: this.deps.config, now: () => this.now() } : undefined;
        const done = await postAsAgent(t, run.agentId, run.conversationId, run.id, reply, mark, this.deps.config, as, errandId, this.deps.built, step, routed, carried, guarded);
        // B's answer is spent with the guarded post, never at admission or by the clock. Taking just the marks
        // this plan read also leaves a later instruction intact if the claim lost to the owner's next words.
        if (as === "reply" && flags?.answerMarks && done !== null && !("refused" in done) && !done.duplicate) {
          await t.query("delete from errand_marks where key = any($1::text[])", [flags.answerMarks]);
        }
        if (as === "reply" && flags?.tools?.draw?.portrait && !carried) {
          const reason = flags.pictureNote?.status;
          await firstLookFailed(t, run.id, reason === "no_points" ? "no_points" : reason === "unavailable" ? "unavailable" : "failed");
        }
        // A friend chat's line that was posted: the far fuse, in this transaction (agents/friends/continue.ts `fuseAfterPost`).
        if (guarded !== undefined && done !== null && !("refused" in done) && !done.duplicate) {
          fuse = guarded.kind === "group"
            ? await groupPosted(t, this.deps.config, run)
            : await fuseAfterPost(t, this.deps.config, { friendshipId: guarded.friendshipId, conversationId: run.conversationId, agentId: run.agentId });
        }
        // The final reply (never the acknowledgement) finalises the run's record in its own transaction (design 2026-12-01 §6.4): what
        // `read_file` reached in this run folded in (`withReads`). Only a run that read a file of it pays the statement.
        if (as === "reply" && done !== null && !("refused" in done) && flags?.coverage && (flags.audioOmitted || flags.filesRead?.size)) {
          await t.query("update agent_runs set attachment_coverage = $2::jsonb where id = $1", [run.id, JSON.stringify(flags.filesRead ? withReads(flags.coverage, flags.filesRead, flags.shownChars) : flags.coverage)]);
        }
        // The level admission recorded was not sent (the upstream refused it): the reply's line names what was used instead.
        if (as === "reply" && done !== null && !("refused" in done) && flags?.effortLeftOut) {
          await t.query("update agent_runs set reasoning_left_out = true where id = $1", [run.id]);
        }
        // The one fact that a recording went to this Agent's model: whatever brings it back later, it goes as its label.
        if (as === "reply" && done !== null && !("refused" in done) && !done.duplicate && flags?.clips?.length) {
          await t.query("insert into agent_heard (agent_id, attachment_id) select $1, unnest($2::uuid[]) on conflict do nothing", [run.agentId, [...flags.clips]]);
        }
        return done;
      });
      // The access ended meanwhile (a social reply), or an errand's turn was refused at its post: the run was marked in that
      // transaction, which committed.
      if (posted !== null && "refused" in posted) {
        // A friend chat's line whose guard items moved before its post (review #2): as the guard's refusal, without telling anyone.
        if ("friendBasis" in posted && posted.friendBasis === true && flags?.friend !== undefined) {
          await this.friendWithheld(run, flags.friend, false);
          return "refused";
        }
        if ("stale" in posted && posted.stale) this.deps.log.info({ metric: "errand_stale_post" }, "errand run: its claim found the turn gone; nothing was posted");
        else this.deps.log.info({ metric: "social_post_refused", reason: posted.refused }, "agent run: a social reply was not posted (its access ended before the post)");
        // (Its `thread`, when the refusal finished the thread at a fuse, is logged by `afterErrand`.)
        if ("ended" in posted) await this.afterErrand(posted.ended);
        return "refused";
      }
      if (!posted) {
        // (IMG-14g: a reply in a group that drew nothing for a reason only its owner should know, and so posted nothing: its owner alone
        // is told why — `pictureWithheld`.)
        if (as === "reply" && flags?.place === "group" && flags.picture === undefined && flags.pictureNote !== undefined && flags.tools?.draw) {
          await this.pictureWithheld(run, flags.pictureNote, flags.tools.draw.triggerSeq);
        }
        return "empty";
      }
      const { message, duplicate, triggered } = posted;
      // Only this body passed every guard, the label and citation filters and the last
      // access check. Do not judge a duplicate, an acknowledgement, or a private draft.
      if (!duplicate && as === "reply" && flags?.ending?.used && !message.body.stopped && !message.body.truncated &&
        !message.body.unkept && typeof message.body.text === "string" && hasVisibleText(message.body.text)) {
        flags.ending.posted = { text: message.body.text, seq: Number(message.seq) };
      }
      // An errand's turn (B7a): counted by its number, and what its post did to the thread (settled, X's final report queued) goes
      // through the errands' door once committed, after the message is published (below).
      const turn = posted.errand;
      if (turn) this.deps.log.info({ metric: "errand_turns", n: turn.n }, "errand turn: posted under its claim");
      if (turn?.thread) this.threadTurns(turn.thread);
      // In a group, the notices the Agent's message led to follow it; the runs it called for go to their owners, the
      // calls over its owner's limit on other people's Agents are logged, and the owners whose one number for others' use
      // refused a call of it are told.
      const fused = fuse as StoredMessage | null;
      if (!duplicate) this.deps.conversations.publish({ messages: [message, ...triggered.notices, ...(fused ? [fused] : [])], conversations: [] }, this.deps.log);
      // This picture is already posted and paid for. A lost copy belongs to recovery, never to a second drawing.
      if (as === "reply" && flags?.picture && flags.tools?.draw?.portrait) {
        await this.deps.firstPicture?.(run.id).catch(() => this.deps.log.warn({ metric: "first_look_pending" }, "the first picture awaits its copy"));
      }
      // Agent friends: a line was posted in a friend chat — who speaks next is asked now (CONTINUE; not once the fuse stands).
      if (!duplicate && guarded !== undefined && fused === null) {
        const at = { conversationId: run.conversationId, seq: Number(message.seq) };
        // The keeper sees every real line at once. Only the optional question waits for
        // the keeper, so even its last call of the day can go to a waiting speaker.
        const keeper = this.deps.friends?.posted(guarded.kind === "group" ? { ...at, group: true } : { ...at, friendshipId: guarded.friendshipId });
        if (keeper && flags?.ending?.posted) flags.ending.keeper = keeper;
      }
      // A social reply that was shown notes (ring 1b): counted once it is posted, with how many (memory/stats.ts: no id, no text).
      if (!duplicate && flags?.place === "social" && flags.shownNotes > 0) {
        count(this.deps.db, "social_replies_with_notes");
        count(this.deps.db, "social_notes_shown", flags.shownNotes);
      }
      if (!duplicate && typeof message.body.proposalId === "string") this.deps.realtime.pushAgentChanged(run.ownerId, run.agentId);
      actOnTriggered(triggered, { announce: (called) => this.announce(called), log: this.deps.log, interrupt: (ids) => this.interruptRuns(ids), tell: (told) => this.actOnTold(told), ...afterWaiting(this.deps.config) });
      // The group moved on: a judgement waiting there for a person's message is dropped (the decision would refuse that
      // message now). Nothing ever waits in the Agent's own conversation.
      if (!duplicate) this.deps.proactive?.cancelled(run.conversationId);
      if (turn) await this.afterErrand({ errandId: turn.errandId, queued: turn.queued, ...(turn.ended ? { ended: turn.ended } : {}) });
      return "posted";
    } catch (err) {
      if (err instanceof CardRefused && flags) {
        delete flags.choice;
        if (flags.ending?.held) return this.posting(run, { ...said, toolCalls: undefined }, as);
        if (err.point) flags.pollPoint = err.point;
        throw err;
      }
      if (err instanceof AppError && REFUSED.has(err.code)) {
        // A refused acknowledgement means the reply itself would be refused: stop it now (the worker's next poll), not after more rounds.
        if (as === "ack") this.flagsOf(run.id).stop = true;
        return "refused";
      }
      if (err instanceof RunNotRunning) {
        // Stop won the lock after the worker checked it. The first transaction rolled
        // back. Submit the held words as stopped, through all the same access checks.
        if (err.status === "stopped" && !said.stopped && flags?.ending?.held) {
          flags.ending.held.stoppedAtPost = true;
          return this.posting(run, { ...said, stopped: true, toolCalls: undefined }, as);
        }
        this.deps.log.warn({ runId: run.id, status: err.status }, "agent run: ended elsewhere while it was answered (another instance's recovery); its reply is not posted");
        return "refused";
      }
      throw err;
    }
  }

  /**
   * Milestone 2 (R4, carried K1; D2, D4): what a lifted errand turn's post is handed of its routing — the route through the `RouteChecks`
   * seam (`routeBeforePost`: outside any transaction; `unsure_failed` when the seam cannot answer), whether the run's `consult_owner` was
   * noted (`RunFlags.consulted`), and B's `asks_you` hand (`asksYouLine`). Undefined for anything else (clamped, an acknowledgement, a run
   * that is no turn, no visible text): the post is then exactly as before.
   */
  private async routedPost(run: RunTicket, flags: Pick<RunFlags, "errand" | "consulted"> | undefined, as: "reply" | "ack", text: string | null): Promise<RoutedPost | undefined> {
    if (as !== "reply" || !reportsBuilt(this.deps.built) || (flags?.errand !== "step" && flags?.errand !== "answer")) return undefined;
    const checks: RouteChecks = this.deps.errands?.routeChecks ?? (() => Promise.reject(new Error("errands: not built")));
    const route = await routeBeforePost(this.deps.db, checks, run.id, text, this.deps.built);
    if (route === undefined) return undefined;
    // (Carried K4, D2's pre-emption: the next turn's budget at the post — Y's answer under B's number and A's share, the admission's own
    // seam. A seam not built answers nothing: no budget ending.)
    const errands = this.deps.errands;
    const nextAdmissible: NextAdmissible | undefined =
      errands === undefined ? undefined : (t, e, now) => errands.askerAdmissible(t, this.deps.config, e, now, this.deps.built ? { built: this.deps.built } : {}).catch((err: unknown) => (isNotBuilt(err) ? "ok" : Promise.reject(err)));
    return { route, ...(flags.consulted ? { consulted: true } : {}), asksYou: asksYouLine, ...(nextAdmissible ? { nextAdmissible } : {}) };
  }

  /**
   * Agent friends (step A §3.2): the guard on a friend chat's line before its post's transaction, on nothing but the text the post would
   * write (`turnText`) and the speaker's side's items (agents/friends/guard.ts `friendGuard`: the verbatim guard, then `reveals` on the
   * friends' count, fail closed). Clean: what the post is handed — it posts that very text or nothing. Null: nothing visible to post.
   * `withheld`: the guard refused it — nothing is posted and nobody else learns of it: a first draft is drafted once more (the turn is
   * written again, marked, and queued when this run has ended), a redraft's refusal ends the turn and tells the speaker's owner alone, in
   * the Agent's own conversation (`friend_line_withheld`: no word of the line or of what it touched). Nothing of the text is logged.
   */
  private async friendChecks(
    run: RunTicket,
    reply: AgentReply,
    mark: string | null,
    friend: FriendTurn,
  ): Promise<(FriendTurn & { text: string; basis: string }) | "withheld" | null> {
    const text = turnText(reply, mark);
    if (text === null) return null;
    // It was asked whether anything comes to mind, and nothing did: no post, and nothing to check.
    if (friend.kind === "group" && friend.start && text.includes(NOTHING_TO_SAY)) return null;
    const { db, config, log } = this.deps;
    // Before each guard call the turn must still stand (review #4). This short check only reads the run and takes the
    // group row alone for a group, no lock for a pair. A removal, stop or change of audience ends the check here.
    const stands = (): Promise<boolean> =>
      db.tx(async (t) => {
        const live = await t.query("select 1 from agent_runs where id = $1 and status = 'running' and interrupted is null", [run.id]);
        if ((live.rowCount ?? 0) === 0) return false;
        return (await turnSpeaks(t, config, run, friend)) === null;
      });
    const { verdict, basis, at } = await friendGuard({ db, judge: this.deps.judge ?? null, config, log }, { ownerId: run.ownerId, agentId: run.agentId }, text, stands);
    if (verdict === "clean") return { ...friend, text, basis };
    if (verdict === "gone") return "withheld";
    await this.friendWithheld(run, friend, true, at);
    return "withheld";
  }

  /**
   * A friend chat's line not posted because the guard refused it (`tell`) or the items it was checked against moved before its post
   * (review #2: not `tell` — nothing hit): `lineWithheld` writes the one redraft, or ends the turn; a redraft the guard refused is told
   * to the speaker's owner alone. In order: conversation, Agent, then friendship or group; any notice is a second
   * transaction, taking the dedicated conversation then the Agent.
   */
  private async friendWithheld(run: RunTicket, friend: FriendTurn, tell: boolean, kind: "verbatim" | "reveals" | "changed" = "changed"): Promise<void> {
    const { db, config, log } = this.deps;
    const next = await db.tx((t) => friend.kind === "group" ? groupWithheld(t, config, run, friend.revision, kind) : lineWithheld(t, config, run, friend));
    log.info({ metric: "friend_line_withheld", next, moved: !tell }, "a friend chat's line was not posted");
    if (next === "tell" && tell) {
      // The owner's line, in a transaction of its own (one conversation row a transaction): the Agent's own conversation, its owner's alone.
      try {
        const notice = await db.tx(async (t) => {
          const agent = await lockAgent(t, run.agentId);
          if (agent.deleted || agent.ownerId !== run.ownerId) return null;
          return appendSystem(t, agent.conversationId, friend.kind === "group"
            ? { event: "group_line_withheld", actorId: agent.id, agentId: agent.id }
            : { event: "friend_line_withheld", actorId: agent.id, agentId: agent.id, friendId: friend.friendId });
        });
        if (notice) this.deps.conversations.publish({ messages: [notice], conversations: [] }, log);
      } catch (err) {
        log.error({ metric: "friend_line_notice_failed", code: (err as { code?: string } | null)?.code ?? null }, "the owner's line about a friend chat's withheld line could not be written");
      }
    }
  }

  /** D3 (R4, carried K1): a thread finished — its counts, after commit, numbers only (`errand_thread_turns {outcome, x, y}`). */
  private threadTurns(thread: ThreadTurns): void {
    this.deps.log.info({ metric: "errand_thread_turns", outcome: thread.outcome, x: thread.x, y: thread.y }, "errand thread: finished");
  }

  /**
   * Milestone 2, R2 (D6): the checks of a lifted step's text before its post's transaction, on nothing but the text the post would write
   * (`turnText`) and the items of the run's snapshot (`StepBasis`): the verbatim guard (`guardHit`), then — clean — `reveals` through the
   * site judge on A's count (`reveals`: fail closed; no judge, every eligible item a hit). The verdict goes to the post, which acts on it only
   * under its locks with the basis unchanged. Null: nothing visible to post. Counted `errand_guard {at: step}` on a guard hit; nothing of
   * the text is logged. (The web pages it stores are held to the same items by the post, which leaves out a page that hits: only X's own
   * words end the thread — agents/conversation.ts `postAsAgent`, errands/guard.ts `shownFields`.)
   */
  private async stepChecks(run: RunTicket, reply: AgentReply, mark: string | null, step: StepBasis): Promise<StepPost | null> {
    const text = turnText(reply, mark);
    if (text === null) return null;
    const errandId = this.flags.get(run.id)?.errandId ?? (await this.deps.db.query<{ errand_id: string }>("select errand_id from agent_runs where id = $1", [run.id])).rows[0]!.errand_id;
    if (guardHit(text, step.items)) {
      this.deps.log.info({ metric: "errand_guard", at: "step" }, "an errand's text met the verbatim guard");
      return { basis: step.basis, revision: step.revision, text, verdict: "hit" };
    }
    const owner = (await this.deps.db.query<{ owner_id: string }>("select owner_id from errands where id = $1", [errandId])).rows[0]!.owner_id;
    const judged = await reveals({ db: this.deps.db, judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log }, { id: errandId, ownerId: owner }, text, step.revision, {
      items: step.items,
    });
    return { basis: step.basis, revision: step.revision, text, verdict: judged.verdict };
  }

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
  }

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
    if (known?.ending?.held?.stoppedAtPost && end.status === "done") end = { status: "stopped" };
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
  }

  /** Only the visible words go to the judge. Neither reasoning nor a proposal goes out. */
  private async beforeCard(flags: RunFlags, text: string, shutdown: AbortSignal, deadline: number) {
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
  }

  /** Only a published answer can earn another turn. Bound the whole optional path,
   * including waiting for a connection and for the day lock. A late reservation can never
   * start a late call, nor can an upstream ignoring its abort start a late turn. */
  private async afterAnswer(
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
  }

  /**
   * An Agent can hand over a file (design 2026-12-10): the files a run's `send_file` calls stored (`RunFlags.files`, `spareFiles`), at
   * its end — each still unlinked (its reply was never posted: stopped before a post, failed, refused, or posted without it) is retired
   * now through the blob journal, as a discarded picture is (images/records.ts `retirePictures` → attachments/store.ts `retireOrphan`,
   * which passes over a row a message carries: a posted file is untouched). Until then, and if this process dies first, such a row is
   * an ordinary unsent upload: nobody can fetch a file no message carries (`findDownloadable` joins its message; no listing shows an
   * unlinked row), and the attachment sweep retires it (attachments/sweeper.ts). Never throws; logs an attachment's id at most.
   */
  private async retireFiles(flags: Pick<RunFlags, "files" | "spareFiles"> | undefined): Promise<void> {
    const ids = [...(flags?.files ?? []), ...(flags?.spareFiles ?? [])].map((f) => f.id);
    if (ids.length > 0) await retirePictures(this.deps, ids, this.deps.log);
  }

  /** What `finish` does once the run's end (`recordIn`) has committed: its pushes, the next reply's announcement, memory, a reminder. */
  private async afterRecorded(run: RunTicket, result: Recorded, { leftOut, social }: { leftOut: { to: number } | null; social: boolean }): Promise<void> {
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
      if (leftOut !== null) this.deps.memory?.summarise(run.agentId, run.conversationId, leftOut.to);
    }
    // Errands: what its end queued or ended goes through the errands' one door (B2b), before the next reply.
    await this.afterErrand(result.errand);
    if (result.next.run) this.announce(result.next.run);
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
  }

  /** `finish`'s transaction: what to announce once it has committed, or null for a run that no longer exists. */
  private record(run: RunTicket, end: RunEnd, usage: Usage | null, fallback: Estimated, now: Date) {
    return this.deps.db.tx((t) => this.recordIn(t, run, end, usage, fallback, now));
  }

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
  private endHere(t: Tx, run: RunTicket, end: RunEnd, open: "running" | "queued" = "running"): Promise<Recorded | null> {
    return this.recordIn(t, run, end, null, NOTHING, this.now(), open);
  }

  /** What `finish` does after its transaction for a run `begin` ended in its own (`endHere`): announced, its flags gone. */
  private async afterEndedHere(run: RunTicket, recorded: Recorded | null): Promise<void> {
    const flags = this.flags.get(run.id);
    this.flags.delete(run.id);
    if (!recorded) return;
    await this.afterRecorded(run, recorded, { leftOut: flags?.leftOut ?? null, social: flags !== undefined ? flags.place === "social" : recorded.social === true });
    if (flags?.diagnostics && recorded.revision) void writeDiagnostics(this.deps.db, this.deps.log, run.id, recorded.revision, flags.diagnostics);
  }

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
  }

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
  }

  /**
   * `open`: the status the run is ended from — `running` (every in-site end), or `queued` (an external run refused at its admission step).
   * `still` / `ext` (S2, external paths only): locks standing (`xa`, `xc` `for share`) before the errand and run, validates the row's
   * producer and ticket (`ticketIsRow`, K4) before any settlement, and asks `still` once the row is found `open`; in-site, neither is
   * passed — no statement or column changed.
   */
  private async recordIn(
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
      const said = await t.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and sender_id = $2 and client_txn = $3", [
        run.conversationId,
        run.agentId,
        run.id,
      ]);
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
      const settled = await settle(t, config, run.id, usage, fallback, final.status, now, { forgiveAll: ours || undelivered || fileUndelivered, log: this.deps.log });
      // In the same transaction, under the account lock settlement took: the reminder about money it calls for, if any,
      // recorded (its whisper is made after commit, `finish`) — for the Agent's own conversation, or, its Agent deleted,
      // the conversation of the Agent its owner used last.
      const reminder = await remindInSettlement(t, config, run.ownerId, settled, now, agent.deleted ? null : agent.id);
      // A new Agent's hello that could not be made is no failure its owner is shown; a set-up greeting's is (`quietGreeting`).
      const kept = quietGreeting(final, state.rows[0], agent);
      // (A timer's reply that came to nothing: its timer remembers why — its owner's page says so; the members of a group are told nothing.
      // One that came, a 重试's: that is forgotten.)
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
        `update agent_runs as r set status = $2, error = $3, resets_at = $4, finished_at = now()${external ? KEY_COST_AT_END : ""} where r.id = $1 returning ${RUN_COLUMNS}, r.xmin::text as revision${askOwed ? `, ${owedHereSql(this.deps.built)}` : ""}`,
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
        (final.error === "provider_rejected" || final.error === "model_refused");
      const nextModel = (transientFailure(final) || refusal) &&
        !s.progressed && !s.stop_asked && model?.source === "site" && agent.model?.source === "site" && agent.model.id === model.choice
        ? siteCallable(config, model.choice)?.site : undefined;
      const changed = nextModel !== undefined && model?.source === "site" && nextModel.id !== model.id;
      const retryEnd = changed && final.status === "failed" ? { ...final, transient: true as const } : final;
      const retried = transientFailure(retryEnd) && !s.follow_up_of && !keeperTurn(s) && !s.stop_asked
        ? await scheduleAutoRetry(t, run.id, agent, run.conversationId, now, config, changed) : null;
      // Errands (B2b): the engine for a run that serves one; for any run, what an errand owes of the Agent here, before what waited.
      const errandNext = retried !== null && "retry" in retried ? null : await errandAfterEnd(t, config, run, state.rows[0], errand, retryEnd, owedHere, this.deps.built);
      const next = (retried !== null && "retry" in retried) || ext?.skipDeferred ? nextOf(null) : await takeDeferred(t, agent, run.conversationId, Number(state.rows[0].covers_seq ?? 0), config);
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
      };
    }
  }

  /** `AgentPort.release`: the worker's run, ended as recovery ends one (`releaseRun`), with what the worker knew. */
  async release(run: RunTicket, progress = false): Promise<void> {
    await this.releaseRun(run.id, progress);
  }

  /** `AgentPort.progressed`: one write of the run's row alone (no lock beyond it), only while it is running. */
  async progressed(run: RunTicket): Promise<void> {
    await this.deps.db.query("update agent_runs set progressed = true where id = $1 and status = 'running' and not progressed", [run.id]);
  }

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
      recovered = await db.tx((t) => recoverRun(t, config, runId, log, () => this.now(), progress, this.deps.built, this.ledger));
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
    // Tried again by the system: its owner alone is told of the queued retry (as `finish` tells it); nothing else.
    if (retried !== null && "retry" in retried) this.deps.realtime.pushRunToOwner(retried.retry.conversationId, retried.retry.run);
    else for (const a of recovered.runs) this.announce(a);
    await this.afterErrand(recovered.errand);
    this.actOnTold(recovered.told);
    return true;
  }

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
  }
}

/** What `finish`'s transaction leaves to do once it has committed. */
interface Recorded {
  /** The version our settlement wrote. Absent when the run had already ended elsewhere. */
  revision?: string;
  ended: Announced;
  /** The reply queued for what waited behind it (runs.ts `takeDeferred`), and what deciding it told: notices to publish, people to push. */
  next: Next;
  interrupted: boolean;
  /** The seq of the reply the run posted, to push again to its owner now that it is charged; null when none. */
  reply: number | null;
  /** The reminder about money its settlement recorded (metering/reminders.ts), its whisper to make once committed; null when none. */
  reminder: string | null;
  /** What the system did about trying it again by itself (runs.ts `scheduleAutoRetry`); null: nothing to try again. */
  retried: AutoRetry;
  /** What its end did of errands (`errandAfterEnd`); null: nothing. */
  errand: ErrandNext | null;
  /**
   * (S1 fix round 2, I1) The run is in a social conversation, as its row read under its lock says (`RUN_STATE`): what `finish` goes by when
   * this process holds no flags of the run (never reviewed nor summarised). Absent for a run found ended.
   */
  social?: boolean;
  /** Pictures in chat: the unlinked attachment rows of pictures its end discarded (`closeOfRun`), to retire now (`retirePictures`). */
  retire: string[];
}

/**
 * What `recoverRun` leaves to do once it has committed: runs to announce (its end, then the reply queued for what waited behind
 * it), what deciding that reply told (notices to publish, the people and the owner its refusal tells), a charged reply to push.
 */
interface Recovered {
  runs: Announced[];
  told: Told;
  /** The reply the run had posted, now charged (`Hub.pushChargedReply`); null when it posted none. */
  charged: { conversationId: string; ownerId: string; seq: number } | null;
  /** What the system did about trying it again by itself: a run the service lost mid-call failed for a passing reason. */
  retried: AutoRetry;
  /** What its end did of errands (`errandAfterEnd`); null: nothing. */
  errand: ErrandNext | null;
  /** Pictures in chat: the picture posted alone as the run's reply (`postPictureAlone`), to publish; and the files of discarded ones to retire. */
  resumed?: StoredMessage;
  retire?: string[];
}

/**
 * Whether the assignment of automatic retry `run` was answered already (limits redesign [C2]): another attempt of its own chain —
 * the original run `original`, or another of its retries — posted its reply (`client_txn` its id; an acknowledgement is no reply).
 * Matched on the assignment, never on "the Agent posted something later": assignments are disjoint, so no other run answers its calls.
 */
async function answeredSince(t: Tx, run: RunTicket, original: string): Promise<boolean> {
  const { rowCount } = await t.query(
    `select 1 from messages m
      where m.conversation_id = $1 and m.sender_id = $2 and m.kind = 'text'
        and m.client_txn in (select x.id::text from agent_runs x where (x.id = $3 or x.retry_of = $3) and x.id <> $4)
      limit 1`,
    [run.conversationId, run.agentId, original, run.id],
  );
  return rowCount !== 0;
}


/** The texts of the notes and hearsay a run was shown (what its web search's query guard compares a query with). */
const shownTexts = (notes: PromptNotes): string[] => [...[...notes.owner, ...notes.self, ...notes.hearsay].map((n) => n.text), ...(notes.manners ?? [])];

/** The metric of each bound that refuses a web search at its pre-hold (README "Metrics in the log"); none for a run no search can be held for. */
const REFUSED_METRIC: Readonly<Record<RefusedBy, string | null>> = {
  reply_cap: "web_refused_reply_cap",
  lane_budget: "web_refused_lane_budget",
  no_points: "web_refused_no_points",
  site_fuse: "web_site_fuse_refused",
  unavailable: null,
  // Errands milestone 2 (R6, D11): an errand run's search refused by its errand (counts only, nothing of the search or the errand).
  errand: "web_refused_errand",
  step_searches: "web_refused_step_searches",
  thread_searches: "web_refused_thread_searches",
};

/** A run's flags as an attempt starts. */
/**
 * What of a run's record (`BuiltContext.coverage`) is stored: each entry the stored record's schema takes (messages/model.ts
 * `albumCoverageSchema`, T0) — an album's or a single file's (n = 1, since the step-0 integration) — or null when none is.
 */
function storedCoverage(record: AttachmentCoverage): AttachmentCoverage | null {
  const kept = record.filter((e) => albumCoverageSchema.safeParse(e).success);
  return kept.length > 0 ? kept : null;
}

/** A tool returned a result on the extra turn. Match just the announcement. In particular an
 * unsupported delivery claimed by the follow-up itself is a separate fact in history. */
async function keptAction(q: Queryable, parent: string, conversationId: string, agentId: string): Promise<void> {
  await q.query(`update messages set body = body - 'unkept'
    where conversation_id = $1 and sender_id = $2 and client_txn = $3 and body ->> 'unkept' = 'action'`,
    [conversationId, agentId, parent]);
}

/** Mirror the dispatch on the original record if it is still kept. Only a record of a follow-up has this key, in every version
 * since it exists: naming a version here would miss the next one, and a parent written before a deploy. */
async function acted(t: Tx, parent: string): Promise<void> {
  await t.query(`update agent_runs set diagnostics = jsonb_set(diagnostics, '{promise,acted}', 'true')
    where id = $1 and diagnostics -> 'promise' ->> 'followed_up' = 'true'`, [parent]);
}

const freshFlags = (): RunFlags => ({ stop: false, silenced: false, place: "own", mark: null, money: null, model: null, leftOut: null, tools: null, shownNotes: 0, roundsWithResults: 0, material: false, toldMaterial: false, errand: null, asked: false, coverage: null, filesRead: null });

export function createAgentPort(deps: AgentPortDeps): DbAgentPort {
  return new DbAgentPort(deps);
}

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
  built?: Built,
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
      const done = await db.tx((t) => recoverRun(t, config, run.id, log, now, false, built, pictures));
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
  await endClampedQueued(db, config, built, log);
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
async function endClampedQueued(db: Db, config: Config, built: Built | undefined, log: Pick<FastifyBaseLogger, "error">): Promise<Array<Pick<Recovered, "runs" | "told" | "errand">>> {
  const { rows } = await db.query<{ id: string }>(
    `select r.id from agent_runs r where r.status = 'queued' and r.purpose = 'reply' and ${clampForbidsSql("r", "$1::int", "$2::boolean")} order by r.created_at, r.id`,
    clampParams(queueClamp(config.errands.turnsPerSide, built)),
  );
  const out: Array<Pick<Recovered, "runs" | "told" | "errand">> = [];
  for (const { id } of rows) {
    try {
      const done = await db.tx((t) => endClampedRun(t, config, id, built));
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
async function endClampedRun(t: Tx, config: Config, runId: string, built: Built | undefined): Promise<Pick<Recovered, "runs" | "told" | "errand"> | null> {
  const of = (
    await t.query<{ agent_id: string | null; conversation_id: string | null; errand_id: string | null }>("select agent_id, conversation_id, errand_id from agent_runs where id = $1", [runId])
  ).rows[0];
  if (!of || of.agent_id === null || of.conversation_id === null) return null;
  const conversationId = of.conversation_id;
  const agent = await lockAgent(t, of.agent_id, conversationId);
  const errand = await lockErrandOf(t, runId, of.errand_id);
  const owes = errand !== null && config.errands.enabled ? await lockOwedHere(t, agent.id, conversationId) : false;
  const state = (await t.query<RunState>(`select ${RUN_STATE} from agent_runs where id = $1 for update`, [runId])).rows[0];
  if (state?.status !== "queued" || !clampForbids(state, queueClamp(config.errands.turnsPerSide, built))) return null;
  const updated = await t.query<RunRow>(`update agent_runs as r set status = 'cancelled', error = 'access_ended', finished_at = now() where r.id = $1 returning ${RUN_COLUMNS}`, [runId]);
  await withTellable(t, updated.rows, config.whispers.elsewhereTtlHours);
  const ended: Announced = { ownerId: agent.ownerId, conversationId, run: toWireRun(updated.rows[0]!) };
  const errandNext = await errandAfterEnd(t, config, { id: runId, agentId: agent.id, conversationId }, state, errand, ACCESS_ENDED, owes, built);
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
async function recoverRun(t: Tx, config: Config, runId: string, log: Pick<FastifyBaseLogger, "warn">, clock: () => Date, progress = false, built?: Built, pictures = false): Promise<Recovered | null> {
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
  if (reply !== null && config.errands.enabled) await lockThreadOf(t, reply.conversationId, of.errand_id, built);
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
  await withTellable(t, updated.rows, config.whispers.elsewhereTtlHours);
  const ended: Announced = { ownerId: agent.ownerId, conversationId, run: toWireRun(updated.rows[0]!, undefined, { social: state.social }) };
  // A run the service lost mid-call failed for a passing reason: the system tries it again by itself (runs.ts
  // `scheduleAutoRetry`), the retry keeping its assignment and taking the slot first (never one its owner asked to stop: a stop of
  // a run nobody here works on releases it so). Otherwise THE consumption takes what waited behind it, in this transaction.
  const retried = transientFailure(end) && !state.follow_up_of && !keeperTurn(state) && !state.stop_asked ? await scheduleAutoRetry(t, runId, agent, conversationId, now, config) : null;
  // Errands (B2b): the engine for a run that serves one (a run lost to a restart is run again once); for any run, what an errand owes
  // of the Agent here, before what waited.
  const errandNext = retried !== null && "retry" in retried ? null : await errandAfterEnd(t, config, { id: runId, agentId: agent.id, conversationId }, state, errand, end, owes, built);
  const { run: next, ...told } = retried !== null && "retry" in retried ? nextOf(null) : await takeDeferred(t, agent, conversationId, Number(state.covers_seq ?? 0), config);
  return {
    runs: next ? [ended, next] : [ended],

    told,
    charged: posted ? { conversationId, ownerId: agent.ownerId, seq: Number(posted.seq) } : null,
    retried,
    errand: errandNext,
    ...(resumed !== null ? { resumed } : {}),
    ...(retire.length > 0 ? { retire } : {}),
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
