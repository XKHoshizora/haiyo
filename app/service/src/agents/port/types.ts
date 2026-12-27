// The port’s dependencies, the flags of a live run and the records passed between planning, admission and settlement.
import type { Learned } from "../../metering/tokens.ts";
import type { FastifyBaseLogger } from "fastify";
import type { BlobStore } from "../../attachments/blob.ts";
import type { Config, Protocol } from "../../config.ts";
import type { ConversationEvents } from "../../conversations/events.ts";
import type { Db, Tx } from "../../db.ts";
import type { Place } from "../../social/place.ts";
import type { Price } from "../../metering/prices.ts";
import type { ShownNote } from "../../memory/passage.ts";
import type { Choice } from "../../messages/choices.ts";
import type { ReadEvents } from "../../messages/read.ts";
import type { ToolCall, ToolSpec } from "../../models/gateway.ts";
import { ReplyWindows, type ResolvedRun } from "../../models/resolve.ts";
import type { RunDiagnostics } from "../diagnostics.ts";
import { RunRefs } from "../tools/refs.ts";
import type { RunScope } from "../tools/index.ts";
import type { Hub } from "../../sync/hub.ts";
import type { BuiltContext, LeftOut, LoadedContext } from "../context.ts";
import type { RecentFacts } from "../activity.ts";
import type { Ask, ExternalStanding, WithStanding } from "../external/authority.ts";
import type { Billing } from "../external/admit.ts";
import type { FileReads } from "../runtime/context.ts";
import type { Pictures } from "../../images/pipeline.ts";
import type { PictureNote } from "../tools/image.ts";
import type { Portrait } from "../first-look.ts";
import type { AttachmentCoverage, AttachmentRef, CoverageReason, StoredMessage } from "../../messages/model.ts";
import type { Timed } from "../timers/words.ts";
import type { Reviewer } from "../../memory/reviewer.ts";
import type { ProactiveScheduler } from "../proactive/scheduler.ts";
import type { Activity, StatusOf, Prepared, RunEnd, RunTicket, ToolOutcome } from "../runtime/port.ts";
import type { RemovedTools, SystemText, WebPrompt } from "../runtime/prompt.ts";
import type { ErrandGuard } from "../tools/web/tool.ts";
import type { AutoRetry, Announced, Next, Told } from "../runs.ts";
import type { AgentRow } from "../store.ts";
import type { ErrandsDeps } from "../../errands/seams.ts";
import type { ThreadTurns } from "../../errands/engine.ts";
import type { GuardItem } from "../../errands/guard.ts";
import type { Judge, Question } from "../../judge/client.ts";
import type { FriendTurn } from "../friends/groups.ts";
import type { FriendsWorker } from "../friends/worker.ts";
import type { ErrandStep, QueuedTurn } from "../../errands/types.ts";
import type { EndedRuns } from "../group-leave.ts";
import type { Given } from "../given.ts";

export interface AgentPortDeps {
  db: Db;
  config: Config;
  /** Where attachments are read from for what the model is shown (`buildContext`). */
  blobs: BlobStore;
  realtime: Pick<Hub, "pushRun" | "pushRunToOwner" | "pushRetry" | "pushDelta" | "pushActivity" | "pushAgentChanged" | "pushChargedReply" | "pushWhisper" | "pushRefused">;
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
  memory?: (Pick<Reviewer, "noted" | "summarise"> & Partial<Pick<Reviewer, "tidy" | "wrote" | "friendNamed">>) | null;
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
   * tool counts by (default the port's). `ended`: a timer's reply has ended, after that commit (their worker looks soon). None: nobody is
   * told.
   */
  timers?: { changed: (conversationId: string) => void; ended?: () => void; now?: () => Date };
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
     * `ask`: the run may be offered `ask_agent` (errands, `mayAsk`); `ask` in the answer: it is (its rules: prompt.ts `askRules`).
     * Milestone 2, R2: `errand` "step" — X's step (its tools: `consult_owner` alone, or none); `consult` — the run may be offered
     * `consult_owner` (a lifted step or answer, D4).
     */
    where: { place: Place; choices?: boolean; poll?: boolean; tapOnly?: boolean; /** The tap answers the Agent's question about a message its owner typed: `timer` may complete what that message asked for. */ continues?: true; /** The owner named one of their friends in what they wrote last: `may_tell` (agents/tell). */ tell?: true; activity?: true; web?: boolean; ask?: boolean; errand?: "opening" | "answer" | "step"; consult?: boolean; /** Pictures in chat: the reply answers a message its owner wrote, so it may be offered `generate_image`. */ draw?: boolean; /** A timer's own reply: no `timer` (agents/timers). */ timed?: true; /** A turn of a group of Agents that answers its Agent's own owner: `timer` there too. */ timer?: true; /** Its model may make Office files. */ office?: boolean },
  ):{ tools: ToolSpec[]; perTool: Record<string, number>; kinds: Record<string, Activity>; web?: WebPrompt; ask?: true; /** `generate_image` is offered. */ draw?: true; repeatsToTool?: readonly string[]; statusOf?: StatusOf };
  run(scope: RunScope, call: ToolCall, signal: AbortSignal): Promise<ToolOutcome>;
}

/** What a toolbox offers a run. */
export type Offer = ReturnType<Toolbox["offer"]>;

/**
 * The model a run's call went to, kept from `begin` in this process (`RunFlags.model`): what `toolsUnusable` and
 * `toolsWorked` mark. `toolsUnknown`: its entry said nothing of tools when the reply began (`Resolved.toolsUnknown`).
 */
/** A provider model's `protocol`: the interface its reply is called through, as resolved when it began (what `markTools*` learn on). */
type RunModel = { source: "site"; id: string; choice: string } | { source: "provider"; providerId: string; name: string; protocol: Protocol; baseUrl: string; keyStamp: string; toolsUnknown: boolean };

/** What `extend` prices a reply's later calls by, kept from `begin` in this process (`RunFlags.money`). */
export interface RunMoney {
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
 * What a plan of `begin` was made for (limits redesign, Part 2: a run's lane and caller never change, so they are no part of it): the
 * calls of its assignment still to be answered (those a refusal took out are not) and the Agent's settings it was made with — its
 * model, the level it runs at, and whether it may search the web.
 */
export interface PlanBasis {
  asked: AgentRow["reasoning"];
  calls: string;
  settings: string;
}


/**
 * A run's in-process flags, from its claim until it has finished. A delta waiting to be delivered keeps the flags it
 * was emitted under, so once `silenced` it stays dropped, however late the hub gets to it — also after `finish` has
 * forgotten the run.
 */
export interface RunFlags {
  /** A recall can shorten an assignment after admission. The post still checks all the calls the tools answered. */
  toolSources?: string[];
  /** The owner's stop won the post lock after the worker's last check. */
  stoppedAtPost?: true;
  choice?: Choice;
  /** The service asked for its owner's taps (begin.ts `askPointed`): what each came to, for the note beside them and every later plan. */
  pointed?: unknown[];
  pollPoint?: number;
  /** A reply a timer made (agents/timers): the fact it was made from, for its last turn and its post's mark. */
  timed?: Timed;
  /** The timers this reply's `timer` calls set or changed: its post carries them, and the line goes under it. */
  timers?: string[];
  /** The numbers those calls were told, the only ones a later one may name (agents/timers/tool.ts). */
  timerNumbers?: Set<number>;
  /** Only for an ordinary answer to a person or a turn kept by an Agent room. The last
   * round and the actual post supply the remaining two facts. None goes in diagnostics. */
  ending?: {
    tools: string[];
    owner: string;
    affordable: () => Promise<boolean>;
    /** What is asked of a reply that set no timer: does it say that one stands (timers/words.ts `claimQuestions`)? */
    claims: () => Promise<Question[]>;
    used?: readonly string[];
    card: boolean;
    /** A held answer has already had its one check, even when that timed out. */
    held?: { checking?: AbortController; followUp?: string; unkeptAction?: string };
    posted?: { text: string; seq: number };
    room?: number;
    keeper?: Promise<void>;
  };
  /** The first call that changed something retires the announcement's private mark (`parent`: the run that made it). A failed write
   * can be repeated at settlement without ever calling the tool twice. `looked`: a call answered and changed nothing, which
   * retires it only with an answer that has words, in its post. */
  following?: { result(changed: boolean): Promise<void>; pending: boolean; parent: string; looked: boolean };
  /** Set even for an empty read. Replanning history or retrying the window must not move the cutoff mid-run. */
  recent?: RecentFacts;
  /** Private facts given to this reply, independently of replay. An offer alone or an empty tail gives it none. */
  activityMaterial?: boolean;
  /** The last plan we made, even if admission ended the reply. A stale plan is discarded with its record. */
  diagnostics?: RunDiagnostics;
  /** The optional reads failed in an earlier transaction of this plan. */
  skipSummary?: boolean;
  /** The files of this turn took the room of words the summary covers (context.ts `ContextRun.originals`): the summary stands for them. */
  bySummary?: true;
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
  /** What the summary is to take after the reply (context.ts `LoadedContext.leftOut`, `fold`), from `begin` once the call is admitted; null until then, or nothing. */
  leftOut: LeftOut | null;
  /**
   * A reply offered tools, from `begin` once the call is admitted: the numbers it gave the model (refs.ts — its context's
   * file labels, then what its tools hand over) and how far its conversation had come when it began (`RunScope.heardTo`).
   * Null for one offered none. Forgotten with the run's flags: no number outlives its reply. A reply offered the web
   * search also keeps the texts of the notes and hearsay it was shown (`shown`: its query guard's, never stored or logged).
   */
  tools: { tapOnly?: boolean; continues?: true; poll?: boolean; ownerSeq?: number; source?: Pick<Choice, "askedId" | "sourceSeq">; refs: RunRefs; heardTo: number; timeZone: string; shown?: readonly string[]; ownerAsked?: boolean; shownFrom: number | null; guard?: ErrandGuard; /** The owner's call (zero for 按档案生成), never stored or logged. */ draw?: { triggerSeq: number; ownerText: string; redraw?: boolean; portrait?: Portrait } } | null;
  /** A social reply: how many notes it was shown (its run's `shown_notes`), from `begin` once the call is admitted; 0 until then, and elsewhere. A count only. */
  shownNotes: number;
  /**
   * Errands (`ask_agent`): how many rounds of the reply have completed, each handing the model its results — of tools run through
   * `tool`, or made by the worker itself (a malformed call's error, a repeat's or a cap's note): a round completes when the worker asks
   * `extend` for the next call (fix round 1, ruling h). An ask is refused `not_now` once it is above 0 (tools/ask.ts); a call in the same
   * round as the ask never counts against it, nor does a round whose calls gave the site's own words alone (`ToolOutcome.ours`): the
   * rule keeps words from outside from starting an errand.
   */
  roundsWithResults: number;
  /** The round under way: the calls run through `tool`, and how many of them have answered with the site's own words. Absent: none yet. */
  round?: { calls: number; ours: number };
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
  /** The gateway took recordings or PDFs out of the call (`onAudioOmitted`, `onPdfsOmitted`): the record is written again with the post. */
  contentsOmitted?: true;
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
  /** The owner's latest lines name one of their friends: after the reply, what they take back there is looked at (agents/tell/untell.ts). */
  named?: true;
  /** The person a social reply is for, read from the rows as it began (`NotesPlace` `to`): the outward guard of an errand's answer leaves out what its owner allowed them to be told. */
  hears?: string | null;
  /** A delivered report in the system text is material on the plain call too, even if the tool replay was lowered. */
  receivedMaterial?: true;
  /** What the run has read (agents/given.ts): from `begin`, for the request it makes, and on with what each tool brings back (`tool`). */
  given?: Given;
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
   * the reply had no room for after all, and those it wrote again in the same place. Whatever of either no post linked is retired when
   * the run ends (`retireFiles`). Absent: it wrote none. Only the files' wire fields: never a character of their content.
   */
  files?: AttachmentRef[];
  spareFiles?: AttachmentRef[];
  /**
   * Agent friends (step A §3.1): the run is a turn of a friend chat — the friendship and the revision it was made for (its row's, read
   * once at `begin`), held to at both admissions and at its post (social/friend-chat.ts `friendSpeaks`). Absent for every other run.
   */
  friend?: FriendTurn;
}

/** What a lifted step's input was read with, in ONE snapshot (`stepSnapshot`): its record, the items, the revision. */
export interface StepBasis {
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
      /** `FirstPlan.passages`. */
      passages?: readonly string[];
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
 * (`call.maxOutputTokens`), the level it is called at (`reasoning`), whether it may think unasked (`call.thinks`) and whether it is shown images
 * and PDFs (`vision`, `pdf`). A site model (`Resolved`) and an external Agent's product profile (agents/external/profile.ts
 * `ExternalProfile`) both are.
 */
export interface Plannable {
  contextTokens: number;
  vision: boolean;
  pdf: boolean;
  reasoning?: AgentRow["reasoning"];
  call: { maxOutputTokens: number; thinks?: boolean };
}
/**
 * Where `planIn` (and an errand's `openingPlan` and `reportPlan`) reads its model: `resolve` it (null: none — `model_gone`), its learned
 * ratio and that ratio's key, and whether it may be offered tools.
 */
export interface PlanSource<M extends Plannable> {
  /** In-site only. A lifted step or a friend turn resolves its own model through the same windows. */
  windows?: Pick<ReplyWindows, "start">;
  resolve(t: Tx, agent: AgentRow & WithStanding, level: AgentRow["reasoning"], hasAudio?: () => Promise<boolean>, viaChat?: boolean): Promise<M | null>;
  ratio(t: Tx, m: M): Promise<{ key: string; learned: Learned }>;
  tools(m: M): boolean;
  /** In-site only: the route it is called on (`routeOf`). An external Agent's own program calls its model, and what a vendor refused there is not known here. */
  route?(m: M): string;
  /** In-site only: the window its model has in its owner's own chat (`REPLY.window`), or null: every word that fits. */
  window?(m: M): "observe" | "on" | null;
}

/** What `begin`'s first step plans (`beginOnce`; an errand's opening: `openingPlan`), for its third to admit. */
export interface FirstPlan {
  continuedSeq?: number;
  /** What the Agent did since it last answered its owner (`recentActivity`); the note of it is made once the request is whole (`recentNote`). */
  recent?: RecentFacts;
  /** The errands whose reports its system text gives (`receivedReports`). */
  reported?: readonly string[];
  /** How the owner likes to be spoken to (`mannersNote`), for the end of the message being answered; "" with none. */
  speaking?: string;
  /** Its owner's taps the service has to ask for before this plan is any good (`RunFlags.pointed`), and the zone the answer is told in. */
  pointed?: { taps: number[]; timeZone: string };
  /** What those asks came to, as a note (tools/ask.ts `tapNote`), for right after the tap; "" until they were made. */
  pointedNote?: string;
  lookOffer?: string;
  portrait?: Portrait;
  /** What the plan was made for (its calls left, the Agent's settings): step 3 admits it only for the same. */
  basis: PlanBasis;
  resolved: ResolvedRun;
  loaded: LoadedContext;
  covers: number;
  key: string;
  learned: Learned;
  offer: Offer | null;
  /** The final offer alone cannot say whether the plan had to give up tools to make room for the newest message. */
  removed?: RemovedTools;
  reserved: number;
  withoutTools: SystemText | null;
  /**
   * (`guard`, R6 (D11): X's errand run's own guard items for its web search — `tools/web/tool.ts` `ErrandGuard`; absent elsewhere.)
   * (`timeZone`, task TZ: the zone of the person the run answers, `hearerOf` — its tools' dates are in it, as its "now" is.)
   */
  tools: { tapOnly?: boolean; continues?: true; poll?: boolean; ownerSeq?: number; source?: Pick<Choice, "askedId" | "sourceSeq">; refs: RunRefs; heardTo: number; timeZone: string; shown?: readonly string[]; ownerAsked?: boolean; guard?: ErrandGuard } | null;
  told: boolean;
  /** The texts of others its system text holds (agents/given.ts): a passage it tells, reports handed to it, an errand's thread. Absent: none. */
  passages?: readonly string[];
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
export interface PlanRetry {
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
export interface StepPending {
  basis: PlanBasis;
  /** The model, with less and less room to think (models/resolve.ts `heldToAnswer`): the first the step's words fit beside. */
  sizes: readonly ResolvedRun[];
  key: string;
  learned: Learned;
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
/** The first step's plan for a model of kind `M` (`planIn`): a site model's is `FirstPlan`. */
export type FirstPlanOf<M extends Plannable> = Omit<FirstPlan, "resolved"> & { resolved: M };

/**
 * What a transaction did of errands, for after commit (`DbAgentPort.afterErrand`): `errandId` the errand an ending ended (`ended`, what
 * `endErrand` ended: runs cancelled, runs marked, idle pairs), and a run queued (owed or requeued; its own errand is
 * `queued.errand.errandId`).
 */
export interface ErrandNext {
  errandId: string | null;
  queued?: QueuedTurn | null;
  ended?: EndedRuns | null;
  /** R4, carried K4: the thread finished at a fuse here (admission, a run's end) — its counts, logged after commit (`errand_thread_turns`). */
  thread?: ThreadTurns;
}

/** What `finish`'s transaction leaves to do once it has committed. */
export interface Recorded {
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
  /** A timer made it (agents/timers): what became of that moment is on its owner's page, which is told to read it again. */
  timed?: true;
}

/**
 * What `recoverRun` leaves to do once it has committed: runs to announce (its end, then the reply queued for what waited behind
 * it), what deciding that reply told (notices to publish, the people and the owner its refusal tells), a charged reply to push.
 */
export interface Recovered {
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
  /** A timer made it, as in `Recorded`. */
  timed?: true;
}
