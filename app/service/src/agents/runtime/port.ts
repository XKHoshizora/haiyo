import type { RunDiagnostics } from "../diagnostics.ts";
import type { DrawingInput } from "../tools/image-words.ts";
import type { LookupFields } from "../../messages/lookups.ts";
import type { Counts } from "../../metering/prices.ts";
import type { ModelCall, ToolCall, ToolSpec } from "../../models/gateway.ts";

/**
 * `AgentPort`: the reply worker's whole view of the system (README "Agents and runs"). Everything under
 * `src/agents/runtime/` reaches the database only through it (`tests/agent-port-boundary.test.ts`); its implementation,
 * where the SQL is, lives outside (`src/agents/port-impl.ts`). It is the shape an external Agent's connection would
 * have: read what the Agent may see, post as the Agent, report how a reply ended.
 */

/** A reply run the worker has claimed (it is `running`). */
export interface RunTicket {
  readonly id: string;
  readonly agentId: string;
  readonly ownerId: string;
  /** The run's own conversation (`agent_runs.conversation_id`), not necessarily the Agent's dedicated one. */
  readonly conversationId: string;
}

/** A run ready for its model call: the call (everything but its abort signal), its input size, and the tools it offers. */
export interface Prepared {
  /**
   * Count entries before neighbouring ones merge into a turn. Keep that count and the plan's offer beside
   * the record until the worker opens the first stream. Neither the record nor those facts go on the request.
   */
  readonly diagnostics?: { record: RunDiagnostics; audio?: () => RunDiagnostics["audio"]; reasoningBasis: NonNullable<RunDiagnostics["reasoning_basis"]>; entries: number; drawing: "unavailable" | "removed_for_room" | "offered";
    /** The deployment caches prompts (`REPLY.promptCache`): the record keeps what the vendor says was read from and written to one. */
    cachesPrompts?: true };
  /** A first length refusal can teach a guessed route a smaller window. Plan again on the same
   * admission, before any output, and give that one retry precedence over lowering replay. */
  readonly retryWindow?: (deadline: number) => Promise<Prepared | RunEnd>;
  /** An unanswered first request with a recording can go back to the kept Chat interface.
   * Only a refusal of the model itself should replace an earlier proof of a reply. */
  readonly retryOnChat?: (deadline: number, modelRefused: boolean) => Promise<Prepared | RunEnd>;
  /** On a rebuilt request only: time spent waiting for the optional writer, on its own clock
   * just as it was before the first request. The refusal and the rest of planning still count. */
  readonly tidyMs?: number;
  /** Only the first successful finish of the smaller request teaches the route. Later tool
   * rounds and posting the answer have no bearing on whether that request fitted. */
  readonly rememberWindow?: () => void;
  /** Holds a provider's key in plaintext: hand it to the gateway and nowhere else. Never carries `tools` itself. */
  readonly call: Omit<ModelCall, "signal">;
  /**
   * The call's input estimate: the system text and the turns in weight, corrected by the model's learned ratio, images
   * and PDFs at their constants (metering/tokens.ts) — what settlement counts when the upstream reports no usage (and
   * charges at most what admission held, the input's bound: `holdTokens`). A whole number of 0 or more. Without the
   * tools' definitions and the rounds: a reply that offers tools adds those per round (worker.ts).
   */
  readonly inputChars: number;
  /**
   * The tools the model is offered. Empty: none — the reply is exactly one call, as before tools existed, and `toolRun`
   * is null. Otherwise the reply runs the tool loop (worker.ts), bounded by `toolRun`; its context was planned with the
   * tools' definitions and room for their results reserved (port-impl.ts `begin`: with too little room left for the
   * conversation, none are offered).
   */
  readonly tools: readonly ToolSpec[];
  readonly toolRun: ToolRun | null;
  /**
   * A reply in the Agent's own conversation, where it may carry a persona proposal (agents/persona.ts): one whose card came with no
   * words of its own is asked once more for them (worker.ts `withOwnWords`; user test of 2026-12-04), that call held first at its
   * text's bytes within `contextTokens`, plus its images and PDFs (`fixedTokens`). Absent: anywhere else — no proposal is made there.
   */
  readonly ownWords?: { readonly contextTokens: number; readonly fixedTokens: number };
}

/** What bounds a reply's tool rounds besides the site's `TOOLS` (the worker's `ToolLimits`): the run's own numbers. */
export interface ToolRun {
  /**
   * Note that the ending could be checked once it is posted. The worker knows which tools actually
   * ran, but only the port will know whether anything was posted and what the reader finally saw.
   * This records names in memory only.
   */
  readonly checkEnding?: (used: readonly string[]) => void;
  /** After the last drawing call, check what the post can deliver even if the tool's answer
   * was lost. A stopped reply without a picture or file needs no message of its own. */
  readonly settlePicture?: (stopped: boolean) => Promise<boolean | "note">;
  /** Only an enabled card repair needs the shared decision before posting. */
  readonly checkCard?: (text: string, shutdown: AbortSignal, deadline: number) => Promise<string | null>;
  /** At most how many calls of each tool, by name, one reply runs (loop.ts `LoopGuard`); a tool not named has only the round cap. */
  readonly perTool: Readonly<Record<string, number>>;
  /**
   * What each tool's work is, by name: what the reply's status says while it runs (`AgentPort.activity`) and what it is
   * counted under in what the reply looked up (`Reply.lookups`). A tool not named shows nothing and counts nothing.
   */
  readonly kinds: Readonly<Record<string, Activity>>;
  /**
   * What the status says while a tool whose work depends on what it is asked is being written and run (`send_file`: a table being
   * made), from the tool's name and its input so far as text (a prefix while the model writes it). Never what it is counted under:
   * only `kinds` decides that. Absent, or undefined for a call: `kinds` alone.
   */
  readonly statusOf?: StatusOf;
  /**
   * An acknowledgement already stands for what the reply answers — an earlier attempt at the same question posted one and
   * never answered (a retry; agents/conversation.ts `standingAcknowledgement`) — so it posts none (worker.ts). Absent: false.
   */
  readonly acknowledged?: boolean;
  /** The posted announcement already spoke for this work. Giving the Agent this turn was
   * also the one repair of that reply. An ordinary retry with an acknowledgement still
   * has its own repair, so the presence of an acknowledgement alone cannot decide this.
   * `result`: a tool answered with something usable. `changed`, that it did something (`ToolOutcome.changed`): the announcement is kept
   * from then on. Anything else (a lookup, a list read before one is stopped) keeps it only with the answer that goes out. */
  readonly following?: { result(changed: boolean): Promise<void> };
  /**
   * Tools that answer a repeated call themselves (pictures in chat: `generate_image`, whose every later call is answered from its
   * message's record — design 2026-12-07 §4): a call the loop would answer as a repeat (`REPEATED`) is passed to the tool instead. Its
   * count (`perTool`) still holds. Absent: none.
   */
  readonly repeatsToTool?: readonly string[];
  /** The model's context, in tokens. */
  readonly contextTokens: number;
  /** The images, PDFs and audio the call shows, at billable rates (metering/prices.ts): sent, and held, in every round. */
  readonly fixedTokens: number;
  /** The model's learned ratio: a round's added text is estimated at it when no usage is reported, as `inputChars` is. */
  readonly ratio: number;
  /**
   * The ratio the context was planned at (metering/tokens.ts `planRatio`) and the call's input as planned at it (its text
   * times that ratio, images and PDFs at their constants): what the rounds may add is what the plan's limit leaves.
   */
  readonly planRatio: number;
  readonly planned: number;
  /**
   * The most the plan lets one call's input take, at `planRatio` (port-impl.ts `begin`): the system text, what was
   * reserved beside it — the tools' definitions and what providers add around them, the last call's line, and room for
   * what the tools bring back — and what the conversation may take before a group's cap (`contextBudget`). What the
   * rounds may add is what it leaves beside `planned`, the definitions, the line and that framing: at least the room
   * kept for results, and whatever of its budget the conversation left unused.
   */
  readonly limit: number;
}

/**
 * The status a tool's work shows while a reply runs tools (`web`: the web search, only for a run offered it; `image`: a picture being
 * made; `table`, `document`, `pdf`: an Excel, Word or PDF file being made, `ToolRun.statusOf`). The two results are no tool's kind: `picture` once a picture is stored,
 * `picture_failed` when the call ended without one. They replace the ordinary quiet, which a reader can also see just by reconnecting.
 */
export type Activity = "search" | "file" | "time" | "web" | "ask" | "image" | "picture" | "picture_failed" | "table" | "document" | "pdf";
/** A tool's status by what it is asked (`ToolRun.statusOf`): its name and its input as text, or a prefix of it. */
export type StatusOf = (tool: string, input: string) => Activity | undefined;

/**
 * What a tool call gave: its output (JSON-serialisable), for the model; and, for what the reply keeps of it
 * (messages/lookups.ts), the messages it found — conversation and seq, those it handed the model, in its order — and the
 * words it searched for. Neither is shown to the model, and each reader of the reply is sent only their part of them.
 */
export interface ToolOutcome {
  output: unknown;
  /** Only a picture made here in the Agent's own conversation. Never part of `output`, even for a repeat of that call. */
  drawing?: DrawingInput;
  /** Its kind of work. Not read: the kind comes with the offer (`ToolRun.kinds`), known before the call runs. */
  activity?: Activity;
  found?: ReadonlyArray<{ conversationId: string; seq: number }>;
  query?: string;
  /** The day a search of messages came back to, when it did not come to the beginning (messages/walk.ts). In `output` too, in words. */
  lookedTo?: string;
  /**
   * What the call showed of a file (tools/file.ts `read_file`, in a run whose record has a file not shown): credited to the run
   * (`AgentPort.credit`) only once a model call that carried this output was answered, for the characters it was given of it
   * (loop.ts `creditAfterCut`). Never shown to the model.
   */
  credit?: FileCredit;
  /**
   * The reply now CARRIES something of its own that its post delivers whatever it goes on to say (pictures in chat, design 2026-12-07
   * §5: a stored picture is a reply by itself): from here on a reply that ends with no words — stopped, out of time, its last call
   * failed or cut — is still posted (`AgentPort.post` with what it said, maybe nothing) and ends `done` or `stopped`, never dropped.
   * `"note"`: what it carries is only the owner's note of a picture that was not made (image fix round, finding 14a) — posted alone
   * where the post may carry it when the reply ends with an answer that has no words. A
   * reply that FAILS (its last call failed, was cut off or ran out of time) still fails, and keeps its 重试. So, too, a reply that holds a
   * file it wrote (`send_file`, design 2026-12-10): posted with the file when it ends with no words or is stopped; one that fails
   * still fails, and the file is retired with it.
   */
  carries?: true | "note";
  /**
   * The call changed something: a timer set, changed or stopped, somebody asked, what a friend may be told kept or ended. Only after such a call can what the reply said before it
   * (「好的，我来定」) stand as its whole answer (worker.ts `toolReply`, `changed`): a call that only looked something up, or that could not do
   * what was asked, leaves it to be told. Said by the tool that did it, never shown to the model.
   */
  changed?: true;
  /**
   * The output holds nobody's words: a text of the site's own, or the clock. A round of such answers alone does not keep `ask_agent` from
   * being asked in the next one (agents/port/tools.ts). Said by the tool that gave it, never shown to the model; left out, the answer
   * counts as somebody's.
   */
  ours?: true;
  /**
   * `ask_agent` came back with several it may mean, and the service hangs them under the reply as buttons (agents/port/tools.ts): the
   * stored instruction, whom each stands for, and the words on it. Never part of `output`.
   */
  buttons?: { ask: string; who: string[]; options: string[] };
  /** The drawing tool asked for another description in this very reply. Only the tool knows which
   * checks do that. The worker keeps the drawing live without reading the words given to the model. */
  retryDrawing?: true;
}

/**
 * The characters of a file a tool call's page holds (T4 part 4, item A): the file's attachment id, and the range `[from, to)` of the
 * file's text (as `fileText` gives it, counted in characters), never empty (`to > from`). `total`: where the text ends, when this page
 * reached the end (else null). The worker credits only what a model call actually received of it (`creditAfterCut`).
 */
export interface FileCredit {
  id: string;
  from: number;
  to: number;
  total: number | null;
}

/**
 * What calls are counted at when their upstream reports no usage: tokens by the weight estimate (input times the
 * model's learned ratio; metering/tokens.ts), whole numbers of 0 or more — what settlement falls back on (settle.ts
 * `fallback`); for a reply of several rounds, each round that reported its usage counts that instead (`finish`), and one
 * cut off after its vendor began, the input the vendor said then. The field names are settlement's own. The two cache
 * counts are parts of `inputChars`, as those rounds reported them; of a round cut off with nothing reported, at least what the round
 * before it had left in the cache (runtime/worker.ts `Meter`).
 */
export interface Estimated {
  inputChars: number;
  outputChars: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  /** As `Usage.forgiven`. */
  forgiven?: Counts;
}

/**
 * Why a reply failed, as the owner is told (`Run.error`). `busy`: the service's own trouble (the reply could not be
 * started or stored, or it had nothing to answer and no new topic explains why); such a run is charged nothing.
 * `context_too_small`: the model's context, less its output limit and the system text, cannot hold the owner's newest
 * message (or 200 tokens of it); no call is made. `rate_limited`: the owner had started their replies a minute in the
 * run's lane (`agentRunsPerMinute` for their own, `agentOthersRunsPerMinute` for everyone else's); the run was recorded
 * failed by the trigger (runs.ts), never by the worker, and nothing was called.
 * `picture_not_made`: the reply finished with a drawing label but no picture or answer to post. The owner can
 * retry the reply as usual; the calls did finish and are charged as usual.
 * `thinking_exhausted`: the model stopped at its output limit having only thought, no answer (charged what the
 * upstream reported). `took_too_long`: the reply's own time ran out (`AGENT_RUN_TIMEOUT_MS`, `TOOLS.runTimeoutMs`) before
 * it had anything to post — the model was reached and was still working (thinking, most often); a round it cut before any text or
 * thinking had come is not charged. `model_gone`: the Agent's model is not there to call any more — its provider model off the
 * provider's list or called through none of its provider's interfaces (unavailable), its provider gone, a site model no
 * longer configured (models/resolve.ts `resolveModel` null); no
 * call is made, and only choosing another model helps. `model_refused`: the provider does not serve the model on the
 * interface it was called through (models/gateway.ts `refusalOf`); permanent, never retried by itself. `content_refused`: the provider
 * will not take what was sent; the same request would be refused again, so the run's calls are left out of what that model is sent from
 * then on (agents/context.ts `loadPage`), and another model may be asked. `answer_refused`: the provider held back what the model
 * wrote; another attempt may write another answer, but only its owner asks for it.
 */
export type RunErrorCode =
  | "provider_rejected"
  | "provider_unpaid"
  | "provider_unavailable"
  | "address_not_allowed"
  | "no_quota"
  | "busy"
  | "context_too_small"
  | "rate_limited"
  | "thinking_exhausted"
  | "picture_not_made"
  | "took_too_long"
  | "model_gone"
  | "model_refused"
  | "content_refused"
  | "answer_refused";

/**
 * How a run ends, as the worker saw it. `finish` records what is true under the Agent's lock: a reply that was posted
 * stands (`done`, or `stopped` by its owner), and a run its Agent's pause, delete or removal from the run's conversation
 * (`agent_removed`), or a group member's halt (`halted`: an Agent's message had called for it), interrupted is
 * `cancelled` with that reason — the worker cannot tell an owner's stop from a pause, and a refused post looks the
 * same. `cancelled` with no error from `begin`: everything the reply was to answer is before a new topic its owner
 * started, or (a reply for others) others' use of its owner's Agents had reached the owner's number by the time it was admitted.
 */
export type RunEnd =
  | { readonly status: "done" }
  | { readonly status: "stopped" }
  | { readonly status: "cancelled"; readonly error?: "agent_paused" | "agent_deleted" | "agent_removed" | "halted" | "owner_spoke" | "access_ended" | "notes_changed" | "errand_ended" }
  | {
      readonly status: "failed";
      readonly error: RunErrorCode;
      readonly resetsAt?: string;
      /** The upstream's HTTP status, when the call failed with one (the gateway's `ModelError.upstreamStatus`). Never on the wire. */
      readonly upstreamStatus?: number;
      /**
       * It failed for a reason that clears by itself (`passingEnding`, THE classifier; set by the worker, and by recovery for
       * a run the service lost mid-call): the system may try the reply again (agents/runs.ts `scheduleAutoRetry`). Absent:
       * not. Never on the wire.
       */
      readonly transient?: true;
      /** An upstream refusal can pass on another route only before a tool or output. Never on the wire. */
      readonly upstreamProgress?: boolean;
    };

/**
 * The provider could not be reached or gave nothing usable (also how a run the previous process left running ends, and
 * how a persona draft fails then). Its literal type is kept: a draft's failure must stay a `ModelErrorCode`.
 */
export const UNAVAILABLE = { status: "failed", error: "provider_unavailable" } as const satisfies RunEnd;

/**
 * How a reply's model call ended badly, as the worker (and recovery) knows it: what `passingEnding` classifies. Each
 * carries `progress`, ONE fact about the reply as a whole, set once and never reset: whether it had produced anything yet
 * — any text or thinking received in any round, an acknowledgement posted, a tool round completed (for a run the service
 * lost, what its row recorded, `agent_runs.progressed`, and at a release what the worker knew: `AgentPort.release`).
 * - `upstream`: the call failed with an error of the gateway's (`code`), with the upstream's HTTP status when it answered one;
 * - `cut`: the stream ended without its finish; `timeout`: the reply's own time ran out;
 * - `nothing`: the answer finished and nothing visible was left (only thinking, a persona block cut at
 *   the limit, a group reply that was only the mark and labels);
 * - `lost`: the service lost the run mid-call (start-up recovery, the release at a stop or shutdown, the stale-run sweep).
 */
export type Ending =
  | { kind: "upstream"; code: RunErrorCode; status?: number; progress: boolean }
  | { kind: "cut"; progress: boolean }
  | { kind: "timeout"; progress: boolean }
  | { kind: "nothing" }
  | { kind: "lost"; progress: boolean };

/**
 * The port also checks whether a refusal without progress now has a different site model to call.
 * THE classifier of a passing (transient) ending (README "Replies", Automatic retry, table 1): only an explicit signal,
 * and only while the reply as a whole has produced nothing yet (`progress` false) — the upstream's 5xx, 408 or 429; a call
 * error with no status or a cut stream; or the service losing the run mid-call. After anything was produced nothing is
 * passing: the reply already spent and did things, and repeating them unattended is not acceptable. Never the reply's
 * own time running out (`took_too_long`: its model was reached and was still working, so another attempt would most
 * likely wait as long again, and its owner's provider may bill each attempt's thinking — the owner gets 重试 at once),
 * an answer that finished with nothing in it, another status, or an error of another kind.
 */
export function passingEnding(e: Ending): boolean {
  switch (e.kind) {
    case "upstream":
      if (e.progress || e.code !== "provider_unavailable") return false;
      return e.status === undefined || e.status >= 500 || e.status === 408 || e.status === 429;
    case "cut":
    case "lost":
      return !e.progress;
    case "timeout":
    case "nothing":
      return false;
  }
}

/** A failed end of `error` for `ending`: tagged `transient` when it is passing (`passingEnding`). */
export function failedEnd(error: RunErrorCode, ending: Ending, extra: { upstreamStatus?: number; resetsAt?: string } = {}): RunEnd {
  return {
    status: "failed", error, ...extra,
    ...(ending.kind === "upstream" ? { upstreamProgress: ending.progress } : {}),
    ...(passingEnding(ending) ? { transient: true as const } : {}),
  };
}
/** The service's own trouble: the reply could not be started or stored, or had nothing to answer. Charged nothing. */
export const BUSY = { status: "failed", error: "busy" } as const satisfies RunEnd;
/** No tokens at all: what a run that never called a model, or one recovered at start-up, is settled on. */
export const NOTHING: Readonly<Estimated> = { inputChars: 0, outputChars: 0 };

/**
 * The run is no longer `running`: something else ended it meanwhile — another instance's recovery at its start (a
 * deploy where old and new instances overlap), or the stale-run sweep. `begin` and `post` refuse it so; nothing more of
 * it is called, posted or recorded, and it stays as that recovery recorded it.
 */
export class RunNotRunning extends Error {
  constructor(
    readonly runId: string,
    readonly status: string | null,
  ) {
    super(`run ${runId} is ${status ?? "gone"}, not running`);
    this.name = "RunNotRunning";
  }
}

/** A piece of the reply on its way to the owner's sockets. */
export interface Delta {
  text?: string;
  reasoning?: string;
  /** Sent alone, in order, when a draft is replaced without posting an acknowledgement. The run goes on. */
  reset?: true;
}

/**
 * One tool call of the rounds a reply's answer was written with (worker.ts `toolReply`; harness design §3), as the worker
 * saw it answered — what agents/replay.ts `storedToolCalls` keeps of it beside the reply.
 */
export interface ToolTrace {
  /** The tool it called (any name: the store keeps none but those it replays). */
  name: string;
  /** Its round, the first 1. */
  round: number;
  /** "ok": the tool ran and answered with something usable; "refused": anything else (the tool's refusal, the loop's note). */
  outcome: "ok" | "refused";
  /** "ok" only: its input as the model wrote it. For a drawing, only what the tool says it sent. A refusal keeps none. */
  input?: unknown;
  /** Only the card that ended the reply shares its round with the posted words. */
  terminal?: true;
  /** "refused" only: the fixed sentence the model was answered with (`{error}` or the loop's `{note}`). */
  said?: string;
  /** "ok" `search_messages`: how many messages it handed over; and the day it came back to, when it did not look at everything. */
  found?: number;
  lookedTo?: string;
  /** "ok" `search_web`: the numbers of the pages it handed out (`〔w3〕` is 3), in order. */
  pages?: number[];
  /**
   * "ok" `search_web`: each page's title and snippet as the model was handed them, page for page (web text: untrusted).
   * Kept by agents/replay.ts `storedToolCalls`, cut there.
   */
  excerpts?: Array<{ title: string; snippet: string }>;
}

/**
 * What the worker posts as the Agent's message; a reply whose tools ran also what they looked up (`LookupFields`: a key
 * only for what there is, so a reply that ran none is posted as one offered none).
 */
export interface Reply extends LookupFields {
  text: string;
  reasoning: string;
  stopped: boolean;
  truncated: boolean;
  /**
   * The rounds carried by the answering request and any card that ended it in that same round
   * (worker.ts `toolReply`), for this Agent's later replies here (agents/replay.ts). Absent: none — the plain call, a
   * stop, a time-out, `extend` ending it, a reply offered no tools.
   */
  toolCalls?: readonly ToolTrace[];
  /**
   * Its tools did what was asked and it said nothing after them: `text` is what it said before them, which its acknowledgement shows
   * already. That very message becomes the reply; no second one is posted.
   */
  ahead?: true;
  /** Only which delivery labels the final answer copied, before taking the labels out. */
  claimed?: { picture: boolean; file: boolean };
  /**
   * Errands (fix round 3): false when none of the requests that were answered reached the model with the earlier replies' replayed
   * tool use — the gateway lowered it (`replay_lowered`), or it was the plain call, which sends none. Absent: as the request was
   * prepared. The port marks the message material only for what the answered requests carried.
   */
  replayed?: boolean;
}

/** Posting rolled back because the planned card can no longer be delivered. */
export class CardRefused extends Error {
  constructor(readonly point: number | null) {
    super("card refused at post");
  }
}

/** What a reply's calls used. The two cache counts are parts of the input, never added to it (models/gateway.ts `ModelUsage`). */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  /**
   * What of these counts the rounds nobody is charged for used (runtime/worker.ts `Round.free`; README "Forgiveness"): the vendor bills
   * the site for them, so they are in the true cost, and settlement takes them out of the charge. Absent: there was none.
   */
  forgiven?: Counts;
}

/** What a reply's calls have cost so far, as the worker tells `extend` (`spent`, `estimated`) and a tool call (`AgentPort.tool`). */
export interface SpentSoFar {
  usage: Usage | null;
  estimated: Estimated;
}

export interface AgentPort {
  /** Post-time work owns no worker slot. Include it when draining the service or a test. */
  idleChecks?(): Promise<void>;
  /**
   * The oldest queued reply whose owner has fewer than `agentMaxConcurrentRuns` running, now `running`; null when none. A
   * reply held back at admission is passed over while every call it waits for runs, and, until it is admitted, so are its
   * owner's younger replies that would be paid from the same source (first come, first served per payer and source).
   */
  claimNext(): Promise<RunTicket | null>;
  /**
   * Resolves the model, builds what the model is shown (never no turn at all), admits the call and marks the Agent's
   * read position — or says why the run ends at once (a reply held back at admission, its run queued again to wait for
   * room, ends this attempt here too: `finish` given that end does nothing, a later attempt being the run's own); rejects
   * with `RunNotRunning` when the run was
   * ended elsewhere meanwhile. Reading the attachments stops between files once the run should
   * stop (it then ends as `shouldStop` says) and is bounded by the run's time limit (`failed`, `busy`). `closing`
   * aborts when the service is closing: before the call is admitted, `begin` then rejects with its reason and records
   * nothing — the run is still `running`, unadmitted, and the caller ends it (`release`).
   */
  begin(run: RunTicket, closing?: AbortSignal): Promise<Prepared | RunEnd>;
  /**
   * Pushes a piece of the reply to the owner's sockets; nothing is stored. Dropped once the Agent's pause, delete or
   * removal from the run's conversation interrupted the run — also a piece that was already waiting to be delivered,
   * whenever it is delivered.
   */
  emit(run: RunTicket, delta: Delta): void;
  /**
   * Posts the reply as the Agent's message: "refused" when the Agent is paused or deleted, or its pause, delete or
   * removal from the run's conversation, or a group member's halt, interrupted the run, or the run is no longer running (another instance's
   * recovery ended it; `finish` then leaves it as that recorded it); "empty", storing nothing, when nothing of it is
   * left to show (a reply stopped or cut inside a persona block it never finished, with nothing before it; in a group,
   * also one that was nothing but the mark `begin` drew for the run, which the port keeps and takes out, and labels).
   */
  post(run: RunTicket, out: Reply): Promise<"posted" | "refused" | "empty">;
  /**
   * Posts what a reply said before it calls a tool, at once, as a message of its own ("先应一声、再交付"): its
   * acknowledgement — at most one per reply (the worker's rule), the answer coming later as its reply (`post`). Its text
   * and reasoning are kept as a reply's are (in a group without the run's mark), it calls nobody (its mentions are not
   * read), and it ends nothing: the run goes on. "refused" and "empty" as `post` says them. In a SOCIAL conversation there is no
   * acknowledgement message: the port posts nothing and answers "refused", which tells the worker to leave the stream alone, so that what
   * the reply said stays the beginning of the one reply that is posted (it restarts the stream on any other answer). `replayed` as
   * `Reply.replayed` says it (errands, fix round 3).
   */
  acknowledge(run: RunTicket, said: { text: string; reasoning: string; replayed?: boolean }): Promise<"posted" | "refused" | "empty">;
  /**
   * Settles the call and records how the run ended (one transaction, one usage record), then queues the reply for the calls
   * that waited behind it (runs.ts `takeDeferred`). `usage` is what the upstream reported; with none, `fallback` is what settlement counts,
   * and the record says it was estimated. A reply of several rounds (one that offers tools) is settled once, on their
   * sums: `usage` is the rounds' summed usage, null when any round reported none; `fallback` is then, summed over the
   * rounds, each round's reported usage when it has one (its hidden reasoning included, as the upstream counts it) and
   * its estimate only when it has none — what the upstreams said was read from a prompt cache keeping its price either way.
   */
  finish(run: RunTicket, end: RunEnd, usage: Usage | null, fallback: Estimated): Promise<void>;
  /**
   * Runs one tool call of the reply: a call of a tool `begin` offered whose input fits the tool's schema (the worker
   * checks both, and runs each call at most once). Never rejects for a call it cannot answer: its output then says why
   * (`{ error: "…" }`). `signal` aborts when the owner stops the reply, its time is up, or the tool has taken
   * `AGENT_RUN_TIMEOUT_MS`; a tool still running then is abandoned (its outcome is not used). `until`: when the reply's tools must be
   * done (epoch ms: the worker's own deadline), for a tool that plans a slow call within what is left (`generate_image`).
   * `spent`: what the reply's calls have cost so far, as `extend` is told it (the rounds' summed usage, or null and then `estimated`) —
   * a web search's pre-hold counts it as `extend` does (metering/prices.ts `chargeableModelMicro`); absent, the whole model part of the hold.
   */
  tool(run: RunTicket, call: ToolCall, signal: AbortSignal, until?: number, spent?: SpentSoFar): Promise<ToolOutcome>;
  /**
   * Before each call of a reply after its first (a reply that offers tools), in one transaction under the run's lock:
   * whether, and how, the reply may go on. What it has cost so far (`spent`, the rounds' summed usage, or with any round
   * unreported null and then `estimated`, counted as `finish`'s fallback is) and the most its next call can cost
   * (`nextInputTokens`, the bound of everything that call will send, and its whole output limit) are held for it — the
   * hold raised to that, never lowered. "ok": another round that may call tools (within `TOOLS.maxPoints`, no budget of
   * its lane reached, and what is left of its source covers the hold); "final": one last call, which calls none (else —
   * also when nothing is left: the hold may then pass what is left, even below zero; a reply that has started is never
   * refused for money); "stop": no further call, only for a run no longer running (ended elsewhere), the hold as it was —
   * the worker posts what the reply wrote. A provider's model holds nothing: "ok", or "final" once a budget of its lane
   * is reached. `draft`: "redraft", a draft thrown away and written again (no round of tools has completed); "optional", a call the reply
   * can do without: "stop" too when what it has spent leaves nothing of its owner's points.
   */
  extend(run: RunTicket, spent: Usage | null, estimated: Estimated, nextInputTokens: number, draft?: "redraft" | "optional"): Promise<"ok" | "final" | "stop">;
  /**
   * What the reply's tools are doing, for its status line: as a tool starts, its kind (`ToolRun.kinds`; told again only
   * when it changes); null as soon as the model is called again, a tool with no kind starts, or the reply ends while one
   * was shown. Only the kind: never a tool's name, input or output. Nothing is stored.
   */
  activity(run: RunTicket, activity: Activity | null): void;
  /**
   * The reply's model cannot use the tools: its upstream refused them ("refused", in the first round), or it made two
   * calls that could not be run ("garbled"). The reply goes on without them either way.
   */
  toolsUnusable(run: RunTicket, why: "refused" | "garbled"): Promise<void>;
  /**
   * The reply's model can use the tools: a call it made ran. Told at most once a reply, after the first round in which
   * one ran — never in a round that found it unable (`toolsUnusable` "garbled"). Nothing of the call is handed over.
   */
  toolsWorked(run: RunTicket): Promise<void>;
  /**
   * File pages the model was given (`ToolOutcome.credit`; design 2026-12-01 §6.4): told only once a model call that carried them,
   * each whole (never cut to fit), was answered — not a round that failed or was refused, not the plain call after one (it carries
   * no steps), nothing a reply ended before passing on. What a file never shown to the model never counts as looked at.
   * Optional: a port that keeps no coverage takes none.
   */
  credit?(run: RunTicket, credits: readonly FileCredit[]): void;
  /**
   * Ends a run that will not be finished here (the service is closing) exactly as recovery at start-up ends one: its
   * reply posted → `done` (`stopped` when its message says so); interrupted by its Agent's pause, delete or removal from
   * the run's conversation → `cancelled`; else `failed`, `provider_unavailable`, retryable — its hold released by a
   * settlement on no tokens, which
   * costs nothing, and the reply for what waited behind it queued by the one rule. Its owner is told. Nothing when it had ended already.
   * Rejects when that cannot be written: the run then stays `running`, for the stale-run sweep or the next start.
   * `progress`: what the worker knows of the reply as a whole — it had produced something (`Ending.progress`) — beside what
   * its row recorded (`progressed`), so that such a reply released is no passing failure either. Absent: false.
   */
  release(run: RunTicket, progress?: boolean): Promise<void>;
  /**
   * The reply has produced something: its first piece of text or thinking has come (the worker tells this once per reply,
   * as it comes). Recorded on its run (`agent_runs.progressed`, one write of that row alone, nothing for a run no longer
   * running), so that the run lost after it — a crash, the stale-run sweep — is no passing failure either (`Ending`
   * `lost`). Rejects when it cannot be written; the reply goes on.
   */
  progressed(run: RunTicket): Promise<void>;
  /** Whether the run should stop now: its owner asked, or the Agent was paused, deleted or taken out of the run's conversation. */
  shouldStop(run: RunTicket): boolean;
}

/** `begin`'s answer is a run end rather than a prepared call. */
export function isRunEnd(x: Prepared | RunEnd): x is RunEnd {
  return "status" in x;
}
