// DbAgentPort owns the live run state and composes the database port. All reads of notes for a reply stay here.
import { randomUUID } from "node:crypto";
import { ianaZone, personZone, UNKNOWN_ZONE } from "../accounts/zone.ts";
import { currentMembership, VISIBLE_JOIN } from "../conversations/store.ts";
import { type Tx, onSnapshot } from "../db.ts";
import { placeOf, type Place } from "../social/place.ts";
import { socialOnSql } from "../social/reach.ts";
import { activityHere, recentActivity, recentSql, type RecentActivity } from "./activity.ts";
import { estimateTokens, planRatio, ratioKey, readRatio, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR, weight as textWeight } from "../metering/tokens.ts";
import { freshRefs, loadNotes, type ShownNote } from "../memory/passage.ts";
import { selfFor } from "../memory/self.ts";
import { isCard } from "../messages/card-label.ts";
import { groupCanPoll, START_POLL } from "../messages/polls.ts";
import { choiceCalls, OFFER_CHOICES } from "../messages/choices.ts";
import { broughtWith, broughtWithSql, forwardEntry } from "../messages/forwarded.ts";
import { KeyOriginError, ReplyWindows, resolveForRun, routeOf, type ResolvedRun } from "../models/resolve.ts";
import type { RunDiagnostics } from "./diagnostics.ts";
import { afterClaim } from "./runtime/deliveries.ts";
import { hasVisibleText } from "../schemas.ts";
import { toldHits, toldPassage } from "./tools/elsewhere.ts";
import { RunRefs } from "./tools/refs.ts";
import { APP_GUIDE, CONSULT_OWNER, CURRENT_TIME, isTableName, mayBeDocument, READ_FILE, SEARCH_MESSAGES, SEARCH_WEB, SEND_FILE } from "./tools/index.ts";
import { KeyUnreadableError } from "../providers/crypto.ts";
import {
  askedByOf,
  receivedReports,
  askerLine,
  causeLine,
  BlobStoreDown,
  buildContext,
  callsSeen,
  filesToOpen,
  quotedAlbumLabel,
  readPairSummary,
  SummaryReadFailed,
  GROUP_CONTEXT_MESSAGES,
  hasOwnerTurn,
  loadContext,
  labelledEntry,
  loadGroupScene,
  loadGroupWords,
  reserveCitations,
  loadSocialScene,
  toAttachment,
  withAlbumNote,
  withRoster,
  type BuiltContext,
  type LoadedContext,
  type Speaker,
} from "./context.ts";
import { maxCallsOf } from "./replay.ts";
import { isTestTurn, type WithExternal, type WithStanding } from "./external/authority.ts";
import type { ExternalProfile } from "./external/profile.ts";
import { standingSql } from "./external/kind.ts";
import { settleWaitingRun } from "./external/waiting.ts";
import { type Day, dayOf } from "./runtime/days.ts";
import { attachmentLabel, contextBudget, ContextPlan, filesOf, holdsNewest, isAlbumEntry, minimalTokens, type ContextEntry, type ConversationFloor } from "./runtime/context.ts";
import { GENERATE_IMAGE, answeringLook, imageSpec } from "./tools/image.ts";
import { offersChart } from "./tools/send-file.ts";
import { firstLookFailed, firstLookSql, firstLookTurn, lookPrice, type Portrait } from "./first-look.ts";
import { ledgerOn } from "../images/settings.ts";
import { timedToAnswer } from "./timers/store.ts";
import { ownerExchange } from "./exchange.ts";
import { friendNamed, friendNamedSql, type FriendsRead } from "./tell/tool.ts";
import { saidShown, timedHistory, timedTurn, TIMER } from "./timers/words.ts";
import { loadExtension, loadStep, saidWhen } from "../errands/loaders.ts";
import { finalLineTokens } from "./runtime/loop.ts";
import { mayPropose, missedConfirmationSql } from "./persona.ts";
import { namePartCalls } from "./mentions.ts";
import { namesakesHere, sayWhich } from "./names.ts";
import { invitationAt } from "./proactive/occasion.ts";
import { BUSY, RunNotRunning, type AgentPort, type RunEnd, type RunTicket } from "./runtime/port.ts";
import { detectLanguage, type ReplyLanguage } from "./runtime/language.ts";
import {
  TEST_TURN,
  remarksPassage,
  CONFIRMED_LINE,
  CONFIRMED_REMINDER,
  CONFIRMED_TURN,
  DIAGRAM_LINE,
  DIAGRAM_LINE_CHART,
  DIAGRAM_LINE_GROUP,
  drawMark,
  EXTENSION_TURN,
  extensionSystemText,
  fitNotes,
  GREETING_LINE,
  GREETING_TURN,
  groupSystemText,
  helloLine,
  LOOK_CLOSED_LINE,
  mannersNote,
  newMark,
  NO_NAMESAKES,
  NO_NOTES,
  offerLookLine,
  passageBudget,
  portraitLine,
  socialSystemText,
  STEP_TURN,
  stepSystemText,
  systemText,
  type DrawPrompt,
  type RemovedTools,
  type SystemText,
  type ToolsPrompt,
  type WebPrompt,
  FRIEND_REDRAFT_TURN,
  friendChatOpens,
  friendHelloTurn,
  friendStartTurn,
  friendSystemText,
  callName,
  labelName,
  speakerRole,
  agentGroupSystemText,
  groupStartTurn,
} from "./runtime/prompt.ts";
import { outwardSql, type OutwardWords, type RemarksRead, remarksSaid, remarksSaidSql, saidOutward } from "../principals/remarks.ts";
import { dropRefusedCalls, ownerCallOf, ownerWroteACall, type Announced } from "./runs.ts";
import { originOnly } from "./origin.ts";
import { lockAgent, type AgentRow } from "./store.ts";
import { basisHash } from "../errands/basis.ts";
import { exactTs } from "../memory/write.ts";
import { guardState } from "../errands/guard.ts";
import { friendChatOf } from "../social/friend-chat.ts";
import { askedOf, groupPeople, groupRoster, quietHours, seqsOf, turnSpeaks, whoAnswered, type FriendTurn, type GroupCause } from "./friends/groups.ts";
import { saidOnce, sentAlone, spokenSince, stillOwed, wantsOf, yourTurn } from "./friends/said-before.ts";
import { besideNote } from "./runtime/beside.ts";
import { tapNote } from "./tools/ask.ts";
import { siteDateTime } from "./tools/clock.ts";
import { quietLabel } from "./friends/start.ts";
import { chatLines, friendFacts } from "./friends/turns.ts";
import { withoutLinksAndCalls } from "../errands/text.ts";
import type { ErrandRow } from "../errands/types.ts";
import type {
  AgentPortDeps,
  Offer,
  RunFlags,
  StepBasis,
  ExternalAdmitPlan,
  ExternalAdmitted,
  ExternalPlanned,
  ExternalPrepared,
  ExternalOffer,
  Plannable,
  PlanSource,
  FirstPlan,
  StepPending,
  FirstPlanOf,
  ErrandNext,
  Recorded,
} from "./port/types.ts";
import {
  STARTED_OVER,
  NOTHING_LEFT,
  BLOCKED_SINCE,
  ACCESS_ENDED,
  TOO_SMALL,
  KEY_UNREADABLE,
  KEY_NOT_FOR_ORIGIN,
  MODEL_GONE,
  Withheld,
  REMOVED,
  ENDED_QUIETLY,
  ENDED_AT_ADMISSION,
  PLANS_AT_MOST,
  keeperTurn,
  type RunState,
  POINTED,
  TAP_ONLY,
  RUN_STATE,
  lookStateSql,
  type RunIdentity,
  RUN_IDENTITY,
  takenFrom,
  ticketIsRow,
  RETRY_TOO_LATE,
  runAccess,
  freshFlags,
} from "./port/state.ts";
import {
  removedForRoom,
  resultReserve,
  definitionTokens,
  toolReserve,
  nextPageWeight,
  basisOf,
  levelOf,
  ownerTurn,
  finishAction,
  replyLook,
  isHello,
  profileSource,
  asPlanned,
  hearerOf,
  answeredSince,
  shownTexts,
} from "./port/planning.ts";
import { calledByOwner, effectivePlannedSeqs, leaveDroppedAsks, mayAsk } from "./port/errands.ts";
import { methods, type PortMethods } from "./port/methods.ts";

export {
  type AgentPortDeps,
  type Toolbox,
  type ExternalAdmitPlan,
  type ExternalAdmitted,
  type ExternalPlanned,
  type ExternalPrepared,
  type ExternalOffer,
  type Plannable,
} from "./port/types.ts";
export { nextPageWeight, ownerTurn, hearerOf } from "./port/planning.ts";
export { carriedMaterial } from "./port/begin.ts";
export { TOOLS_OFF } from "./port/tools.ts";
export { recoverRuns, staleAfterMs, sweepStaleRuns, startStaleRunSweep } from "./port/recovery.ts";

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

// Only the port's public methods form part of the caller's interface.
export interface DbAgentPort extends Pick<PortMethods,
  | "drawRefusal" | "claimNext" | "begin" | "readMore" | "deliverDueNotices" | "emit" | "tool" | "extend" | "activity"
  | "toolsUnusable" | "toolsWorked" | "credit" | "post" | "acknowledge" | "postExternal" | "actOnTold" | "finish"
  | "stopExternalRun" | "endExternalRun" | "release" | "progressed" | "releaseRun" | "consumeIdle"
> {}

/**
 * `AgentPort` over the database, the hub and the event registries: the one place the reply worker's work turns into
 * SQL. Besides the port it offers the routes what they need to reach a run in flight: `announce`, `requestStop`,
 * `interruptRuns` (called after their transactions commit, before they answer).
 */
export class DbAgentPort implements AgentPort {
  // Install the methods once, with the same descriptors as the methods declared on this class.
  static {
    for (const [name, value] of Object.entries(methods)) {
      Object.defineProperty(this.prototype, name, { value, configurable: true, writable: true });
    }
  }

  declare private errandOf: PortMethods["errandOf"];
  declare private lockThread: PortMethods["lockThread"];
  declare private sameErrand: PortMethods["sameErrand"];
  declare private errandAdmits: PortMethods["errandAdmits"];
  declare private afterErrand: PortMethods["afterErrand"];
  declare private halted: PortMethods["halted"];
  declare private tooLate: PortMethods["tooLate"];
  declare private admissionStep: PortMethods["admissionStep"];
  declare private openingPlan: PortMethods["openingPlan"];
  declare private stepPlan: PortMethods["stepPlan"];
  declare private reportPlan: PortMethods["reportPlan"];
  declare private endHere: PortMethods["endHere"];
  declare private afterEndedHere: PortMethods["afterEndedHere"];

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
        return { key, learned: await readRatio(t, key) };
      },
      tools: (m) => m.tools,
      route: (m) => routeOf(m.call),
      // The models a person is not asked to pay for by their balance alone. By the tier of the model they chose, whichever pot pays the
      // reply and whichever model stands in for it: the edge of what is read as it was said must not come and go with either.
      window: (m) => (this.deps.config.reply.window !== "off" && m.source === "site" && (m.tier === "free" || m.tier === "none") ? this.deps.config.reply.window : null),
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
    const ownPlan = withLook && run.conversationId === agent.conversationId;
    const firstLook = ownPlan && this.deps.pictures ? firstLookSql : "";
    const confirmation = ownPlan && agent.personaVersion > 0 && errand === null;
    const state = await t.query<RunState & Partial<RunIdentity>>(
      `select ${RUN_STATE}${withLook ? TAP_ONLY : ""}${ownPlan && this.deps.config.chatChoices === "on" ? POINTED : ""}${withLook ? lookStateSql(socialOnSql(this.deps.config)) : ""}${firstLook}${confirmation ? missedConfirmationSql : ""}${open === "queued" ? RUN_IDENTITY : ""} from agent_runs where id = $1 for update`,
      confirmation ? [run.id, agent.personaVersion - 1] : [run.id],
    );
    // Ended elsewhere meanwhile (another instance's recovery, or the stale-run sweep): nothing more of it is done here. (An external
    // run's plan, `planRun`, locks it `queued`: the worker never claims it.)
    if (state.rows[0]?.status !== open) throw new RunNotRunning(run.id, state.rows[0]?.status ?? null);
    if (open === "queued") ticketIsRow(run, agent, state.rows[0] as RunIdentity);
    this.sameErrand(run, state.rows[0]);
    return { agent, state: state.rows[0], errand };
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
    // external run's step is planned by the social arm, by the external policy (catch-up merge, 2026-12-07: see the lane's report).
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
        // X's step reads the request and guard state in one snapshot after this transaction.
        if (inSite && state.errand_step === "step") return this.stepPlan(t, run, agent, state, errand!, false, zone, windows);
        if (inSite && state.errand_step === "extension") return this.stepPlan(t, run, agent, state, errand!, true, zone, windows);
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
      // A reply a timer made (agents/timers): the fact it was made from, read for it alone (no other run pays it). It answers no call: none is
      // dropped, and an empty assignment is no reason to end it.
      const timed = state.triggered_by === "timed" ? await timedToAnswer(t, run) : null;
      if (timed !== null) flagsOf().timed = timed;
      // (Nothing is left to do: its message was recalled or removed, its timer stopped, or its moment answered by another attempt.)
      else if (state.triggered_by === "timed") return { end: ENDED_QUIETLY };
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
      // A tap that answers the Agent's question about what its owner typed: the one thing it can complete is a timer those words ask for.
      // Whether it does is for the timer's own reader to say (agents/exchange.ts), so that the tool offered here finds it there.
      const tapped = state.tap_only ? { tapOnly: true, ...((await ownerExchange(t, run.id)) !== null ? { continues: true as const } : {}) } : {};
      // (A forward alone is their turn, and its files are read as any they send; but no word in it is theirs.)
      const theirTurn = ownerTurn(inSite, place, agent.ownerId, state);
      const activity = ownerInstruction && theirTurn;
      // One fact decides that a recording was already heard (`agent_heard`): the route never goes to Responses for it again.
      // Where other people are no statement is spent asking: the first plan shows whether its turn holds a recording
      // (`DbAgentPort.beginOnce`), and only then is this reply planned once more on the route that hears it (`audioRoute`).
      const hasAudio = async () => (await t.query(
        `select 1 from messages m ${VISIBLE_JOIN}
           join attachments a on a.message_id = m.id and a.conversation_id = m.conversation_id
          where m.conversation_id = $2 and (m.seq = any($3::bigint[]) or ${broughtWithSql("m", "$3::bigint[]")}) and m.sender_id = $4 and a.mime like 'audio/%'
            and not exists (select 1 from agent_heard h where h.agent_id = $1 and h.attachment_id = a.id) limit 1`,
        [agent.id, run.conversationId, state.call_seqs, agent.ownerId],
      )).rowCount === 1;
      const asked = flagsOf().audioOmissions ? undefined : theirTurn ? hasAudio : flagsOf().audioRoute ? async () => true : undefined;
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
      const { key, learned } = await source.ratio(t, resolved);
      const planned = planRatio(learned, resolved);


      // What its assignment covers: its last call. Nothing after it is shown, nor reached by its tools — a call meanwhile waits for
      // a reply of its own (a greeting's and a told reply's too: they answer no call).
      const covers = Number(state.covers_seq ?? 0);
      // 备注名, slice 2: in the Agent's own conversation the same statement also reads whom the names its owner gave people mean, for
      // the ones its owner's latest messages hold (`remarksSaidSql`) — a column, never a statement more; elsewhere, and on a schema
      // without the table (`remarksOn`), the statement is what it was.
      const remarks = this.remarksOn && place === "own";
      // And whether they name one of their friends there: only then can they be saying who may be told something (agents/tell), and only of
      // what this Agent shares with their others. One column more, no statement.
      const mayTell = remarks && agent.memory && agent.sharedNotes && (activity || "continues" in tapped);
      // Errands: whether the reply may be offered `ask_agent` (`mayAsk`), and whether the toolbox then offered it (its rules in the
      // system text). Never anything but its owner's own reply to their own words in its own conversation.
      const ask = ownerInstruction && mayAsk(config, agent, place, state);
      /** Whether this reply can be given tools at all, and with them the calls of its earlier ones. */
      const capable = this.toolsOn() && source.tools(resolved);
      const readRecent = activity && flagsOf().recent === undefined;
      const column = readRecent ? (remarks ? recentSql("$4", "$2") : recentSql("$2", "$3")) : "";
      const owner = await t.query<{
        display_name: string;
        remarked?: RemarksRead;
        named?: FriendsRead;
        recent?: RecentActivity;
      }>(
        `select display_name${remarks ? `, ${remarksSaidSql()} as remarked` : ""}${mayTell ? `, ${friendNamedSql()} as named` : ""}${column} from principals where id = $1`,
        [agent.ownerId, ...(remarks ? [run.conversationId, covers] : []), ...(readRecent ? (remarks ? [agent.id] : [agent.id, run.conversationId]) : [])],
      );
      if (readRecent) {
        const budget = Math.min(900, Math.floor(resolved.contextTokens / (12 * planned)));
        flagsOf().recent = { facts: await recentActivity(t, agent, owner.rows[0]!.recent!, config.errands.enabled), budget };
      }
      const [remarkedRead, friendsRead] = [owner.rows[0]!.remarked, owner.rows[0]!.named];
      const namesFriend = friendsRead !== undefined && friendNamed(friendsRead);
      if (namesFriend) flagsOf().named = true;
      const recent = activity ? flagsOf().recent : undefined;
      const displayName = owner.rows[0]!.display_name;
      // What its Agent may be shown of its memory here (`notesFor`'s rules), read once with the rest, under the same locks.
      // An onboarding run (its own conversation, no persona yet) is shown none (`systemPrompt`), so none is read.
      // At most `MEMORY.passageShare` of the model's context goes to it: over that entries are left out (`fitNotes`).
      // A social run reads its place's notes (`loadNotes`, social: what a group is shown, minus hearsay and the origin exception; ring 1b),
      // never a group's. A group's keeps to its asker's line (`askerLine`, read here once for the whole run: the context below keeps to it
      // too): what was said at or before it is not shown in the notes either, unless the asker is not later than the Agent (`notesFor`,
      // with the Agent's stay read with the scene).
      const line = group ? await askerLine(t, run.id) : 0;
      // Whom a social reply is for, whom its owner may have allowed to be told something (memory/permits.ts): the person in this
      // conversation, or, when another Agent brought an errand, the person whose errand it is, in the step that answers it. By the rows
      // alone: what anyone there calls themselves is only what they typed.
      const hears = socialScene === null ? null : socialScene.other.kind === "human" ? socialScene.other.id : state.errand_step === "answer" && errand !== null ? errand.ownerId : null;
      if (hears !== null) flagsOf().hears = hears;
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
                  : { place: "social", to: hears },
            );
      const notes = found === null ? NO_NOTES : fitNotes(found, place, zone, displayName, passageBudget(resolved.contextTokens, resolved.call.maxOutputTokens, config.memory.passageShare), planned).notes;
      // What it wrote about itself (memory/self.ts) is for its owner alone: read for a reply to their own words in their own conversation,
      // and nowhere else. Every other request is as if there were none.
      const self = activity ? await selfFor(t, config, agent) : [];
      // How its owner likes to be spoken to stands beside the message being answered (port/begin.ts): the plan keeps its room. An external
      // Agent's request names every part of its messages by the message it came from (external/view.ts): there it ends the system text.
      const spokenTo = place === "own" ? mannersNote(notes) : "";
      const speaking = inSite ? spokenTo : "";
      // Its owner's tap on whom an errand is for (docs/design/2026-12-24-errand-by-tap.md): asked by the service between two plans
      // (`askPointed`), and what it came to is told right after the tap: that nothing did, when asking has been switched off since.
      const pointed = inSite && state.pointed?.length && calledByOwner(place, state) ? { taps: state.pointed.map(Number), timeZone: zone } : undefined;
      const pointedNote = pointed && flagsOf().pointed ? besideNote(tapNote(flagsOf().pointed!)) : "";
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
      const reports = (side: "target" | "initiator", asked?: number) =>
        receivedReports(t, run, Math.min(...(state.call_seqs ?? []).map(Number)), siteDateTime(now, zone).date, side, asked);
      const visits = ask ? await reports("target") : null;
      const received = visits?.text ?? "";
      if (received) flagsOf().receivedMaterial = true;
      // An in-site Agent reads what its own errands came to where its ask is replayed; an external one's plan replays no call.
      let carried = ask && !inSite ? (await reports("initiator")).text : "";
      let asking = false;
      // Milestone 2 (R2 fix round 1, finding 10): whether the toolbox offered `consult_owner` (Y's lifted answer) — its passage then.
      let consulting = false;
      // Errands (B6b): Y's answer in the errand's conversation — a social reply with one line of whose Agent asks for whom
      // (`askedByOf`, plan D28) and no `read_file`.
      const answering = social && state.errand_step === "answer" && errand !== null;
      const askedBy = answering ? await askedByOf(t, errand.id, socialScene?.namesakes ?? NO_NAMESAKES) : null;
      // A reply to Y's interim is the owner's instruction for Y's next post only. Keep it out of S's history and
      // X's released revisions. Reading the original seqs again also gives a lost turn's retry the same instruction.
      let answer = "";
      let instructions: string[] = [];
      if (answering) {
        // Here B is the speaker and X the recipient. The ordinary outward substitution must read B's contacts
        // and break a shared nickname in X's favour, the reverse of an opening. Leave B's own message alone.
        const { rows } = await t.query<{ key: string; text: OutwardWords }>(
          `select k.key, ${outwardSql("b", "m.body ->> 'text'")} as text from errand_instructions i
             cross join (select $3::uuid as owner_id, $4::uuid as target_id) b
             join errand_marks k on k.key = 'errand-answer:' || i.id::text
             join agent_conversations ac on ac.conversation_id = i.own_conversation_id and ac.agent_id = $2
             join messages m on m.conversation_id = ac.conversation_id and m.seq = any(i.call_seqs) and m.sender_id = $3 and m.kind = 'text'
            where i.errand_id = $1 and i.outcome = 'extended' and i.revision is null and i.matched_id = $4
            order by m.seq`,
          [errand.id, agent.id, agent.ownerId, errand.initiatorId],
        );
        if (rows.length > 0) {
          instructions = rows.map((r) => withoutLinksAndCalls(saidOutward(r.text)));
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
      // When the automatic turn gave way, answer the owner normally and acknowledge the change in that same reply.
      const reminder = activity && !state.follow_up_of && state.missed_confirmation ? CONFIRMED_REMINDER : "";
      // Whether the reply may carry a proposal's card (persona.ts `mayPropose`, the one check; fix round, review #3): else its system text
      // has no proposal rules.
      const proposes = mayPropose(state, run.conversationId === agent.conversationId);
      // The Agent's look (task L3): its passage after the persona, for a human-facing reply alone (`lookHere`); else nothing — the text
      // byte-identical to what it was.
      const { look, groupLook } = replyLook(state, place, told !== null, socialScene?.other.kind ?? null);
      // 备注名, slice 2: in the Agent's own conversation with its owner — an ordinary reply there, never an errand's run (those returned
      // above) — whom the names its owner gave people mean, for the ones its owner's latest messages hold; last in its system text.
      const remarked = remarksPassage(remarkedRead === undefined ? [] : remarksSaid(remarkedRead));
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
          const diagrams = !offered || state.greets || state.confirms ? "" : offer && offersChart(offer.tools) ? DIAGRAM_LINE_CHART : DIAGRAM_LINE;
          const extra = [diagrams, remarked, reminder, first, received, carried, answer, buttons, poll, inSite ? "" : spokenTo].filter(Boolean).join("\n\n");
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
              : systemText(agent, { displayName }, now, agent.persona === "" ? "onboarding" : hello ? "hello" : "normal", zone, notes, tools, replyLanguage, proposes, look, forCache, self);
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
      // Not for a reply nobody asked for, one that tells or does something it was given, or one that owes several calls an answer.
      const turn = calls.length === 1 && !unasked && told === null && timed === null && !state.follow_up_of ? { turn: calls[0]! } : {};
      // The one message it is for: that call, or what a reply nobody asked for was started by (an invitation is no message).
      const only = turn.turn ?? (unasked && !invitation ? covers : undefined);
      const cap = group
        ? { maxTokens: config.agentGroupContextTokens, maxMessages: GROUP_CONTEXT_MESSAGES, after: invitation ? covers : line, calls, namesakes: scene?.namesakes, ...turn, ...(only === undefined ? {} : { only }) }
        : social
          ? { maxTokens: config.agentGroupContextTokens, maxMessages: GROUP_CONTEXT_MESSAGES, after: 0, calls, place: "social" as const, namesakes: socialScene?.namesakes }
          : null;
      // The pair's summary and what of it may be shown, read once for every plan below (round 2, N-4: two indexed reads at
      // most, nothing of the conversation's history), here, under the row its job writes it under.
      // No summary in a social conversation (none is made there: summary/job.ts): nothing of one is shown.
      const skipSummary = invitation !== null || flagsOf().skipSummary === true;
      const summary = social || skipSummary ? { stored: null, shown: null } : await readPairSummary(t, { agentId: agent.id, ownerId: agent.ownerId, conversationId: run.conversationId, group }, config.memory.summaryMaxWeight).catch(() => { throw new SummaryReadFailed(); });
      const window = source.window?.(resolved) ?? null;
      // An ask in the stretch the window has folded is replayed no more, and no summary holds a report: what it came to is said here instead.
      if (inSite && place === "own" && ask && window === "on" && summary.shown !== null && summary.stored !== null) carried = (await reports("initiator", summary.stored.uptoSeq)).text;
      const plan = {
        ...(choices ? { choices: true } : {}),
        agentId: agent.id,
        ownerId: agent.ownerId,
        conversationId: run.conversationId,
        coversSeq: covers,
        timeZone: zone,
        now,
        group: cap,
        ...(theirTurn ? { ownerTurn: true as const } : {}),
        ...(inSite && state.errand_id === null ? { hears: true as const } : {}),
        ...(source.route ? { route: source.route(resolved) } : {}),
        skipSummary,
        planRatio: planned,
        summary,
        // The window (README "The rolling summary") is the owner's own chat's alone. Where there is one, a model without it is given every word
        // that fits; with the setting off no summary is made early, and nothing here is read otherwise than before there was a window.
        ...(inSite && place === "own" && config.reply.window !== "off" ? { ...(window === null ? {} : { window }), ...(window === "on" || flagsOf().bySummary ? {} : { originals: true as const }) } : {}),
        // (Not where a word of the system's comes after what the reply answers: a timer's moment, an action it still owes.)
        ...(inSite && place === "own" && window === "on" && timed === null && !state.follow_up_of ? { older: { log: this.deps.log } } : {}),
        // Nothing after its assignment's last call (limits redesign, Part 2): what came since is another reply's.
        upTo: covers,
        // A reply nobody asked for and its retries answer no call (its origin is none): their coverage record names nobody.
        ...(unasked ? { answersNoCall: true } : {}),
        // An errand to a person (P7b): only a social conversation can hold a person thread's tagged messages, and only while errands and
        // errands to a person are on; there they are left out of what an ordinary run reads (context.ts `notThread`). Elsewhere, and with
        // errands off, the page statement is as it was.
        ...(social && config.errands.enabled ? { notThreads: true } : {}),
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
              ...tapped,
              ...(activity ? { activity: true as const } : {}),
              ...(namesFriend ? { tell: true as const } : {}),
              ...(drawFor !== null ? { draw: true } : {}),
              ...(mayWeb ? { web: true } : {}),
              ...(ask ? { ask: true } : {}),
              ...(answering ? { errand: "answer" as const } : {}),
              // (A timer's own reply is offered no `timer`: the owner's sentence it is given again sets nothing.)
              ...(timed !== null ? { timed: true as const } : {}),
              ...(answering ? { consult: true } : {}),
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
      if (offer !== null && !unasked) {
        const answered = state.tap_only ? continued : (await t.query<{ text: string | null }>(
          away
            ? "select body ->> 'text' as text from messages where conversation_id = $1 and seq = $2"
            : "select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $3 and kind in ('text', 'file') and (body -> 'fixed') is distinct from 'true'::jsonb and seq <= $2 order by seq desc limit 1",
          away ? [run.conversationId, calls[calls.length - 1] ?? 0] : [run.conversationId, covers, agent.ownerId],
        )).rows[0];
        // Without the names in it, as far as this reply has read them for something else: whoever is here, and in the Agent's own
        // conversation its owner's friends and whomever they gave a name. Nobody is read for this alone.
        replyLanguage = detectLanguage(answered?.text ?? "", [
          agent.name, displayName, ...(groupScene?.names ?? []), socialScene?.other.name ?? null,
          ...(remarkedRead?.names ?? []).flatMap((n) => [n.remark, n.name]), ...(friendsRead?.names.flat() ?? []),
        ]) ?? undefined;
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
        const loaded = await loadContext(t, { ...plan, reserved: reserved + estimateTokens(speaking, planned) + estimateTokens(pointedNote, planned), ...(inSite ? { search: numbered && offer?.tools.some((tool) => tool.name === SEARCH_MESSAGES) === true } : {}), ...(refs ? { refs } : {}), ...(numbered && offer?.tools.some((tool) => tool.name === READ_FILE) ? { opens: mayBeDocument } : {}), ...(numbered && config.siteModelOffice === "on" && offer?.tools.some((tool) => tool.name === SEND_FILE) ? { tables: isTableName } : {}), ...replay }, asPlanned(resolved), system(refs !== null), this.deps.drawMark);
        // Like an opening this turn has no new author. The original call still anchors the
        // history and authorises the tools. Put our fact after the answer, never in a replay
        // step with no result (which some protocols would send as an assistant prefill).
        if (state.follow_up_of) {
          finishAction(loaded.entries, loaded.places, loaded.mark);
        }
        const says = (text: string) => loaded.entries.push(labelledEntry({ role: "user", text, attachments: [], created: true }, null, loaded.mark));
        if (invitation) says(invitation.statement(scene?.namesakes ?? NO_NAMESAKES));
        // A timer's moment: the fact, last, in the system's voice (never as if the owner had just written).
        // (Its present on the timers' clock — the worker's: `AgentPortDeps.timers.now`, the wall clock unless a test gives one.)
        if (timed !== null) says(timedTurn(timed, zone, this.deps.timers?.now?.() ?? now, saidShown(timed, line, place === "own")));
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
      const shown = offer?.web === "offered" ? { shown: [...shownTexts(notes), ...self, ...instructions], ownerAsked: ownerWrote, ownerSeq: ownerCall?.seq } : {};
      // (Pictures in chat: a reply offered `generate_image` keeps the owner's message it may draw for.)
      // (A redraw — the owner's 重新生成 for this very message, `redraw_seq` — may make the next attempt: tools/image.ts.)
      const draw = offer?.draw === true && drawFor !== null ? { draw: { triggerSeq: drawFor.seq, ownerText: drawFor.text, ...(drawFor.redraw ? { redraw: true } : {}), ...(portrait ? { portrait } : {}) } } : {};
      const choiceSource = target && offer?.tools.some(t => t.name === OFFER_CHOICES)
        ? { source: { askedId: target.senderId, sourceSeq: target.seq }, poll: offer.tools.some(t => t.name === START_POLL) } : {};
      const tools = heardTo === null || refs === null ? null : { refs, heardTo, timeZone: zone, ...shown, ...draw, ...choiceSource, ...tapped };
      return { continuedSeq: continued?.seq, basis: basisOf(state, agent, levelOf(agent, state.lane, forOthers)), resolved, loaded, covers, key, learned, offer, removed, reserved, withoutTools, tools, recent, reported: visits?.errands, speaking, ...(pointed ? { pointed, pointedNote } : {}), told: told !== null, passages: [...(told === null ? [] : [toldPassage(told)]), received, carried, pointedNote], forOthers, social: socialNotes, mayAsk: ask, lookOffer: lookOffer?.points, portrait, ...groupLook };
    }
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
   * A timer's moment (`timed`) answers no line either: the chat is there to be read, as far as its owner may see it, and the fact it is
   * made from comes last, as in any other room.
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
    const timed = state.triggered_by === "timed" ? await timedToAnswer(t, run) : null;
    if (timed !== null) this.flagsOf(run.id).timed = timed;
    else if (state.triggered_by === "timed") return { end: ENDED_QUIETLY };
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
    const learned = await readRatio(t, key);
    const planned = planRatio(learned, resolved);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    // A notice opens with the room alone. Even a redraft is still answering that notice. Validate it again,
    // but leave the statement the pick saw out of the speaker's history. Older openings already have origin_seq.
    const cause = row.group_cause;
    // Bringing something up after a long quiet is no such opening: the chat is there to be read, and no notice has to stand. Once it
    // has spoken, the turn in which it does what it announced (`follow_up_of`) is a turn like any other.
    const unprompted = turn.kind === "group" && turn.start === true;
    const start = unprompted && !state.follow_up_of;
    const opening = turn.kind === "group" && !unprompted && timed === null && (cause?.writer === "notice" || state.origin_seq !== null);
    if (opening && (!agent.proactive || !await invitationAt(t, run.conversationId, cause?.seq ?? Number(state.origin_seq), config, true))) return { end: ENDED_QUIETLY };
    // People's lines it still answers (their call, the line it was judged to answer, one it adds to — also once an Agent's line became its
    // cause: groups.ts `askedOf`): it reads what THOSE people can see in the group, the strictest (the owner's ruling 4 of 2026-12-13,
    // context.ts `causeLine`), as an ordinary group's reply keeps to its asker's line — so a newcomer's question is never answered from
    // what was said before they came. A turn only Agents' lines caused keeps to the Agent's own stay, as before. The same for its redraft
    // and its follow-up: each is planned here again from the cause it carries. Bringing something up answers no line, and yet it is said
    // right under the last one, a question perhaps: the same holds for it. A timer's moment reads what its owner can see, who asked for it.
    const asked = opening ? [] : askedOf(cause);
    const after = asked.length > 0 ? await causeLine(t, run.conversationId, asked) : 0;
    const namesakes = await namesakesHere(t, run.conversationId);
    const lines = opening ? [] : (await chatLines(t, run.conversationId, agent.id, GROUP_CONTEXT_MESSAGES, unprompted ? undefined : seqsOf(cause), after, friend ? undefined : { route: routeOf(resolved.call) }, zone))
      .map((l) => ({ ...l, as: callName({ id: l.senderId, name: l.name, handle: l.handle }, namesakes), said: sayWhich(l.text, l.mentions, namesakes) }));
    const roster = friend ? [] : await groupRoster(t, run.conversationId);
    const people = friend ? [] : await groupPeople(t, run.conversationId);
    // Take the writer from the very line we will show. A recorded cause confers no right to see
    // across a departure and rejoin. If it is no longer visible there is nothing here to answer.
    const answers = !opening && !unprompted && timed === null;
    const answer = cause && answers ? lines.find((l) => l.seq === cause.seq) : null;
    if (cause && answers && !answer) return { end: NOTHING_LEFT };
    // The lines it answers: whose they are, their pictures told apart from the older ones, their files what its record names.
    const owed = new Set(answer ? seqsOf(cause) : []);
    const brought = broughtWith(lines.map((l) => ({ seq: l.seq, senderId: l.senderId, forward: l.forward !== null })).reverse(), owed, true);
    const person = answer && !answer.agent ? answer.senderId : null;
    if (person && person !== agent.ownerId) zone = await personZone(t, person);
    const ownName = owner.rows[0]!.display_name;
    const language = answer ? detectLanguage(answer.text, [agent.name, ownName, ...roster.map((m) => m.name), ...people.map((p) => p.name)]) ?? undefined : undefined;
    const { look, groupLook } = person ? replyLook(state, "group", false, null) : { look: "", groupLook: {} };
    const room = friend ? null : await loadGroupWords(t, run.conversationId);
    // Who has answered the person already. Where Agents go on among themselves there is no such question.
    const answered = person && cause ? await whoAnswered(t, run.conversationId, cause.seq, agent.id) : null;
    // What it has to talk about: its own notes outside the vault, as any conversation with others is shown them (never those about
    // its owner, never hearsay), recorded for its owner like a visitor's reply; and what it did in this room, never elsewhere.
    const own = start ? await loadNotes(t, { ...agent, sharedNotes: false }, { place: "social", to: null }) : null;
    const notes = own && fitNotes(own, "social", zone, ownName, passageBudget(resolved.contextTokens, resolved.call.maxOutputTokens, config.memory.passageShare), planned).notes.self;
    const quiet = start ? quietLabel(await quietHours(t, run.conversationId)) : "";
    const fresh = notes && { quiet, notes: notes.map((m) => m.text), here: await activityHere(t, agent, run.conversationId, after) };
    const forCache = config.reply.promptCache === "on";
    // An answer in a group of Agents may be a drawing written into it (a card, a flowchart, an SVG): told how, as in a person's chat.
    // Not the first words of a group or of a quiet one: a hello needs no picture.
    const drawn = (s: SystemText): SystemText =>
      opening || fresh ? s : { ...s, text: `${s.text}\n\n${DIAGRAM_LINE_GROUP}`, rest: `${s.rest}\n\n${DIAGRAM_LINE_GROUP}` };
    const systemFor = (offer: Offer | null, mark: string, removed?: RemovedTools) => friend
      ? friendSystemText(agent, { displayName: ownName }, friend, now, zone, mark, forCache, namesakes)
      : drawn(agentGroupSystemText(agent, ownName, roster, now, zone, mark, {
          ...room, look, language, removed, ownerAppellation: person === agent.ownerId ? agent.ownerAppellation : null,
          people, namesakes, opening, ...(fresh ? { start: fresh } : {}), answering: answer ?? null, owed: lines.filter((l) => owed.has(l.seq)).map((l) => l.senderId), answered, redraft: row.redraft ? row.redraft_kind ?? "changed" : null,
          ...(offer ? { tools: { ...(offer.web ? { web: offer.web } : {}), ...(offer.tools.some((tool) => tool.name === READ_FILE) ? { file: true as const } : {}) } } : {}),
        }, forCache));
    const unmarked = systemFor(null, "").text;
    // (A timer's words may be older than every line shown.)
    const kept = [...lines.flatMap((l) => l.timed ?? []), ...(timed ? [timed] : [])];
    const mark = newMark((m) => unmarked.includes(m) || kept.some((of) => of.said.includes(m) || of.what.includes(m)) || lines.some(l => l.said.includes(m) || l.quote?.includes(m) || l.as.includes(m) || l.fileNames.some((name) => name.includes(m))), this.deps.drawMark);
    // A person may sit in a group without an Agent of theirs in it. The two ends of a friendship are always owned here.
    const owns = (id: string) => friend !== null || roster.some((m) => m.ownerId === id);
    // What several Agents have said already is not put before this one again and again, or it says it too (friends/said-before.ts). Whom a
    // line means stands at its places in the whole text, so that is written in first (`said`).
    const words = friend ? lines.map((l) => l.said) : saidOnce(lines.map((l) => ({ agent: l.agent, text: l.said })));
    const files = (l: (typeof lines)[number], refs: RunRefs | null) =>
      l.files.map((a) => ({ ...toAttachment(a, l.seq, run.conversationId, refs, l.own, owed.has(l.seq) ? "answered" : undefined), saysWhy: true as const }));
    // (What somebody forwarded, they did not say.)
    const ownWords = (l: (typeof lines)[number] | undefined) => (l === undefined || l.forward !== null ? "" : l.text);
    // Each entry, and how it is written with its files' numbers, once a reply that may read them is planned.
    const written = new Map<ContextEntry, (refs: RunRefs | null) => ContextEntry>();
    const write = (entry: (refs: RunRefs | null) => ContextEntry): ContextEntry => {
      const plain = entry(null);
      written.set(plain, entry);
      return plain;
    };
    const entries: ContextEntry[] = lines.map((l, i) => write((refs) => {
      const passed = l.forward === null ? null : forwardEntry(l.forward, l.files.length);
      const text = passed && l.files.length > 1 ? passed.text : l.withQuote(words[i]!, refs);
      if (l.senderId === agent.id) return { role: "assistant", text, attachments: [], ...afterClaim(l.unkept) };
      const role = speakerRole(l.senderId, l.agent ? "agent" : "human", agent.ownerId);
      // (`pinned`: one it answers that is too long for the room there is, and not the last here, is cut and not left out.)
      return labelledEntry({ ...passed, role: "user", day: dayOf(l.at, now, zone), text, attachments: files(l, refs), ...(l.files.length ? { source: { seq: l.seq, senderId: l.senderId } } : {}), ...(owed.has(l.seq) || brought.has(l.seq) ? { pinned: true as const } : {}) }, {
        name: l.name, handle: l.handle, as: l.as, quoted: l.quote !== null,
        role: l.senderId === friend?.id ? "对方" : role === "群成员" && owns(l.senderId) ? "对方的主人" : role,
      }, mark);
    }));
    const material: Parameters<typeof reserveCitations>[2][number][] = entries.map((entry, i) => ({ entry, speaker: lines[i]!, quotedNames: lines[i]!.fileNames }));
    const places = lines.map((l) => l.seq);
    const name = friend ? callName(friend, namesakes) : "";
    const says = (text: string, day?: Day) => labelledEntry({ role: "user", ...(day ? { day } : {}), text, attachments: [], created: true }, null, mark);
    // Before each of its lines that a timer made, the fact it was made from, as in any other room (context.ts).
    for (const [i, { timed: of, at }] of [...lines.entries()].reverse()) {
      if (!of) continue;
      const fact = says(timedHistory(of, zone, saidShown(of, after, false)), dayOf(at, now, zone));
      material.push({ entry: fact });
      entries.splice(i, 0, fact);
      places.splice(i, 0, 0);
    }
    // The chat may begin with the Agent's own words (its hello): a request begins with a turn that is not its own, so what is so comes
    // first, in the system's voice (context assembly drops a leading turn of the Agent's own).
    if (entries[0]?.role === "assistant") {
      entries.unshift(says(friend ? friendChatOpens(name) : "（系统：下面是这个群里的聊天，从早到晚。）"));
      places.unshift(0);
    }
    // An opener's seed, last: what is so, in the system's voice — never a message of anyone's.
    // The SDK needs a turn even with empty history. As for a friend's hello and a proactive opening,
    // give it a fact marked as the system's own. The room is in the system text already. There is no
    // speaker to label here and no reason to repeat the judge's notice or invite an answer to the owner.
    if (opening) entries.push(says("（系统：群里还没有人说话。）"));
    else if (start) entries.push(says(groupStartTurn(quiet, lines.length > 0)));
    else if (row.opener !== null) entries.push(says(row.opener === "hello" ? friendHelloTurn(name) : friendStartTurn(name)));
    // The one redraft of a line the guard refused (§3.2): told only that, last — the refused line itself is nowhere (it was never posted).
    if (state.follow_up_of) {
      finishAction(entries, places, mark);
    }
    if (friend && row.redraft) entries.push(says(FRIEND_REDRAFT_TURN));
    // The last word is the Agent's own, and a person's older question still waits for it (somebody who came in later was answered first,
    // friends/groups.ts `queueGroup`): it is told which, last, as nothing else here asks it anything.
    const reminder = answer && !cause?.spoke && entries.at(-1)?.role === "assistant" ? write((refs) => {
      const sent = files(answer, refs);
      return labelledEntry(stillOwed(answer.as, answer.said || (sent.length > 1 ? quotedAlbumLabel(sent) : sent.map(attachmentLabel).join("")), answer.forward !== null), null, mark);
    }) : null;
    if (reminder) entries.push(reminder);
    const moment = timed && says(timedTurn(timed, zone, this.deps.timers?.now?.() ?? now, saidShown(timed, after, false)));
    if (moment) {
      material.push({ entry: moment });
      entries.push(moment);
    }
    // Nothing to answer: the chat is empty and this is no opener, or its last word is the Agent's own (it has said what it wanted).
    if (entries.at(-1)?.role !== "user") return { end: NOTHING_LEFT };
    // An answer to one line, no redraft and nothing it announced: what other Agents have just said is no news to anybody.
    if (cause && answer && !row.redraft && !state.follow_up_of && seqsOf(cause).length === 1)
      entries.push(...yourTurn(spokenSince(lines.map((l) => ({ seq: l.seq, agent: l.agent, as: l.senderId === agent.id ? null : l.as })), cause.seq), sentAlone(answer.said, files(answer, null), answer.forward !== null), wantsOf(cause)).map((e) => labelledEntry(e, null, mark)));
    const covers = lines.at(-1)?.seq ?? Number(state.covers_seq ?? 0);
    // By name, the cost of each labelled line is known here. Set aside the lines it answers BEFORE the newest
    // replies spend the budget, and before any file's content does (`floor`). A pin alone could be left with no
    // words at all. Keep the newest suffix that fits after them, once and in order. If even those
    // alone are too long they get the usual treatment of the newest messages, including the minimum.
    // The line that closes the turn is set aside with them: it goes with whatever is left of what it answers. So is the one that brings an
    // older question back, and the system's own last line: a timer's moment, what it announced and did not do (with the reply that announced
    // it), what an opening is for.
    const announced = state.follow_up_of ? entries.findLastIndex((e) => e.role === "assistant") : -1;
    const pins = entries.flatMap((e, i) => (e.closes || e === reminder || i === announced || (e.created && i === entries.length - 1) || owed.has(places[i]!) || brought.has(places[i]!) ? [i] : []));
    const history = (budget: number): { entries: ContextEntry[]; places: number[]; floor?: ConversationFloor } => {
      const held = (kept: ContextEntry[], places: number[]) => {
        const units = pins.flatMap((i) => (entries[i]!.closes ? [] : [[kept.indexOf(entries[i]!)]])).reverse();
        return { entries: kept, places, ...(units.length ? { floor: { window: 2 * budget, units } } : {}) };
      };
      let room = pins.reduce((left, i) => left - minimalTokens(entries[i]!, planned), budget);
      for (let i = entries.length - 1; i > (pins[0] ?? i); i--) {
        if (pins.includes(i)) continue;
        room -= minimalTokens(entries[i]!, planned);
        if (room >= 0) continue;
        const kept = (_: unknown, k: number) => k > i || pins.includes(k);
        return held(entries.filter(kept), places.filter(kept));
      }
      return held([...entries], [...places]);
    };
    const albums = entries.some(isAlbumEntry);
    const noted = (system: SystemText): SystemText => withAlbumNote(system, albums);
    const budgetOf = (system: SystemText, reserved: number): number =>
      Math.min(contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, noted(system), planned, reserved), config.agentGroupContextTokens);
    // `reads`: the reply is offered `read_file`. Without numbers (`refs` null) a file has its name, and its content where that is shown.
    const load = async (system: SystemText, reserved: number, refs: RunRefs | null, reads = false): Promise<LoadedContext> => {
      const budget = budgetOf(system, reserved);
      const kept = history(budget);
      const plan = (): ContextPlan => {
        const could = new ContextPlan(kept.entries, budget, planned, kept.floor);
        could.keepOlder();
        return could;
      };
      let could = plan();
      // As in any group (context.ts `loadContext`): the numbers somebody typed first, then the files of the messages it can show, the
      // oldest first, and the plan once more with the labels as they are now.
      if (refs) {
        reserveCitations(refs, noted(system), material);
        for (const at of could.shownAt()) kept.entries[at] = written.get(kept.entries[at]!)?.(refs) ?? kept.entries[at]!;
        could = plan();
      }
      return {
        system: noted(system),
        ...(albums ? { systemWithoutAlbumNote: system } : {}),
        speakers: [],
        mark,
        budget,
        planRatio: planned,
        ...kept,
        personSaid: ownWords(answer ?? lines.findLast((l) => l.senderId !== agent.id)),
        ...(await filesToOpen(t, { agentId: agent.id, conversationId: run.conversationId, route: routeOf(resolved.call) }, could, resolved.vision)),
        topicStart: 0,
        leftOut: null,
        summary: null,
        refs,
        recorded: [...owed],
        ...(reads ? { opens: mayBeDocument } : {}),
      };
    };
    const forOwner = turn.kind === "group" && cause?.writer === "person" && answer?.senderId === agent.ownerId;
    const plain = {
      ...groupLook, basis: basisOf(state, agent, level), resolved, key, learned, covers,
      told: false, forOthers: true, social: notes && { shown: notes.flatMap((m) => ("ref" in m ? [(m as { ref: ShownNote }).ref] : [])) }, mayAsk: false, friend: turn,
      ownerGroup: forOwner || timed !== null,
    };
    // Even an opening has the clock and can look up public facts. Ask the real toolbox so the
    // site's engine and the Agent's switch decide about the web just as in the owner's own chat.
    // Take only these definitions: a new tool in social conversations must never silently give
    // the room a way to earlier messages or anyone's private material. `read_file` takes the files this turn can see
    // and no other (tools/file.ts `visibleFile`). The app's guide is the
    // same public text for everybody, and only a person asks how the app works: not in a turn between Agents. `timer` where a line
    // of its own owner's caused the turn (exchange.ts `ownerExchange`: the very words it would be set from), nobody else's.
    let removed: RemovedTools | undefined;
    if (turn.kind === "group" && this.toolsOn() && this.siteModel.tools(resolved)) {
      const sets = answer != null && !answer.agent && (await ownerExchange(t, run.id)) !== null;
      const all = this.deps.toolbox!.offer(run, { place: "social", ...(agent.webSearch ? { web: true } : {}), ...(sets ? { timer: true as const } : {}) });
      const tools = all.tools.filter((tool) => (tool.name === TIMER && sets) || tool.name === CURRENT_TIME || tool.name === READ_FILE || (tool.name === APP_GUIDE && person !== null) || (tool.name === SEARCH_WEB && agent.webSearch));
      const web = tools.some((tool) => tool.name === SEARCH_WEB);
      const reads = tools.some((tool) => tool.name === READ_FILE);
      if (tools.length) {
        const offer: Offer = {
          tools, web: web ? "offered" : "unavailable",
          perTool: Object.fromEntries(tools.flatMap(({ name }) => (all.perTool[name] === undefined ? [] : [[name, all.perTool[name]]]))),
          kinds: Object.fromEntries(tools.flatMap(({ name }) => (all.kinds[name] === undefined ? [] : [[name, all.kinds[name]]]))),
          ...(all.repeatsToTool ? { repeatsToTool: all.repeatsToTool } : {}),
        };
        // As in the owner's own chat, reserve the definitions, a final call and room for the results.
        // The same admission and settlement below will hold and release the money, including each search.
        const system = systemFor(offer, mark);
        const definitions = definitionTokens(offer, planned);
        const reserved = toolReserve(definitions, planned, config.tools.resultMaxWeight, budgetOf(system, definitions));
        const refs = new RunRefs({}, web);
        const loaded = await load(system, reserved, refs, reads);
        if (holdsNewest(loaded.entries, loaded.budget, planned)) {
          return {
            ...plain, loaded, offer, reserved, withoutTools: systemFor(null, mark),
            // An opener given its own notes may talk about them, never send them out: its searches are guarded against them.
            tools: { refs, heardTo: covers, timeZone: zone, ...(web ? { shown: fresh ? fresh.notes : [], ownerAsked: forOwner } : {}) },
          };
        }
        removed = removedForRoom(offer);
      }
    }
    const loaded = await load(systemFor(null, mark, removed), 0, null);
    if (!holdsNewest(loaded.entries, loaded.budget, planned)) return { end: TOO_SMALL };
    return { ...plain, loaded, removed, offer: null, reserved: 0, withoutTools: null, tools: null };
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
        ...(first.passages ? { passages: first.passages } : {}),
      };
    }
  }

  async admitExternalRun(run: RunTicket, plan: ExternalAdmitPlan, preparer: string = this.preparer): Promise<ExternalAdmitted> {
    return this.admissionStep(run, plan, preparer);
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
   * Milestone 2, R2 (D5, D6): a lifted step's input and the guard state in ONE snapshot (db.ts `onSnapshot`: repeatable read, read only) —
   * `guardState` at the run's revision, then `loadStep` through what the run covers — so that the record kept (`basisHash`, written to the run
   * with its admission as `errand_basis`) is the state the input was read in. The request: `stepSystemText` (with `consult_owner`'s passage
   * when it is offered) and one fixed turn (`STEP_TURN`); a mark drawn for the post (none of it in the request).
   * Fix round 1, finding 5: X's name and persona and its owner's name are read in the same snapshot; the thread is given WHOLE (D5: from
   * its opening through what the run covers) when that fits, and only what does not fit is made smaller — the thread at half its weight,
   * with the tool then without — down to weight 1 of it; only then `context_too_small`. An extension (R7 fix round 1, finding 6) is never
   * made smaller: its whole thread fits, or it ends `context_too_small` at once.
   */
  private async stepSnapshot(p: StepPending, resolved: ResolvedRun): Promise<{ end: RunEnd } | FirstPlan> {
    const { config, db } = this.deps;
    const planned = planRatio(p.learned, resolved);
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
        p.person === true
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
      const plain = { basis: p.basis, resolved, key: p.key, learned: p.learned, covers: p.covers, told: false, forOthers: false, social: null, mayAsk: false, step };
      // (When its owner said what it is given of theirs: a person errand's from the first ask on, `loadStep`; a supplement's own words last.)
      const said = await saidWhen(s, { errandId: p.errandId, ownerId: p.agent.ownerId, from: p.person === true ? 0 : 1, to: p.extension ? p.revision + 1 : p.revision });
      for (let weight = Number.POSITIVE_INFINITY; ; ) {
        // (P4, N7: a person errand reads its tagged thread alone, and is told of a person on the other side.)
        const person = p.person === true ? { person: true as const } : {};
        const range = { errandId: p.errandId, revision: p.revision, conversationId: p.conversationId, upTo, maxWeight: weight, ...person };
        // R7 (D7): an extension reads revision R and its own instruction (`loadExtension` at its revision R + 1), nothing staged.
        const extended = p.extension ? await loadExtension(s, { ...range, revision: p.revision + 1 }) : null;
        const input = extended ?? (await loadStep(s, range));
        // (What the other side wrote in the thread; this Agent's own turns and its owner's are not somebody else's.)
        const passages = input.thread.filter((m) => m.from === "them" || m.from === "their_owner").map((m) => m.text);
        const systemWith = (tool: boolean | RemovedTools): SystemText =>
          extended !== null
            ? extensionSystemText({ name: x.name, persona: x.persona }, { displayName: x.owner }, { ...extended, ...person, said }, now, p.timeZone, tool)
            : stepSystemText({ name: x.name, persona: x.persona }, { displayName: x.owner }, { ...input, ...person, said }, now, p.timeZone, tool);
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
          if (fits(loaded)) return { ...plain, passages, loaded, offer: p.offer, reserved, withoutTools: without, tools: { refs, heardTo: p.covers, timeZone: p.timeZone, ...searching } };
        }
        const removed = removedForRoom(p.offer);
        const loaded = loadedWith(removed ? systemWith(removed) : without, 0, mark);
        if (fits(loaded)) return { ...plain, passages, loaded, offer: null, removed, reserved: 0, withoutTools: null, tools: null };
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
}

export function createAgentPort(deps: AgentPortDeps): DbAgentPort {
  return new DbAgentPort(deps);
}
