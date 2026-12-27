import { untilAborted } from "../../until-aborted.ts";
import { DEFAULT_TOOLS, IMAGE_SETTLE_MS, type ToolsConfig } from "../../config.ts";
import { isCard, OFFER_CHOICES } from "../../messages/card-label.ts";
import { LookedUp, type LookupFields } from "../../messages/lookups.ts";
import { isCount } from "../../metering/prices.ts";
import { CONTEXT_HEADROOM, estimateTokens, holdTokens, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR, weightWithin } from "../../metering/tokens.ts";
import { InputTooLong, MAX_SENDS, mayThink, ModelError, RecordingRefused, type ModelCall, type SendBudget, type ModelEvent, type ModelGateway, type ModelUsage, type ToolCall, type ToolResult } from "../../models/gateway.ts";
import { cleanModelText, hasVisibleText } from "../../schemas.ts";
import { APP_GUIDE } from "../tools/guide.ts";
import { GENERATE_IMAGE } from "../tools/image-words.ts";
import { SEND_FILE } from "../tools/send-file-words.ts";
import { creditAfterCut, cutResult, FINAL_LINES, finalLineTokens, fitsSchema, isRefusal, LEAST_RESULT, LEAST_RESULTS_SHARE, LONGEST_FINAL_LINE, LoopGuard, OVER_CAP, refusedInput, REPEATED, UNUSABLE, withFinalLine } from "./loop.ts";
import {
  BUSY,
  failedEnd,
  isRunEnd,
  NOTHING,
  CardRefused,
  RunNotRunning,
  UNAVAILABLE,
  type Activity,
  type AgentPort,
  type Estimated,
  type FileCredit,
  type Prepared,
  type Reply,
  type RunEnd,
  type RunErrorCode,
  type RunTicket,
  type SpentSoFar,
  type ToolOutcome,
  type ToolRun,
  type ToolTrace,
  type Usage,
} from "./port.ts";
import { notesIn } from "./beside.ts";
import { deliveryClaims, hasPictureLabel, missingDelivery } from "./deliveries.ts";
import { partText } from "./context.ts";
import { CARD_AGAIN_TURN, OWN_WORDS_TURN } from "./prompt.ts";
import { BLOCK_TAG, parseProposalBlock, renderProposalBlock } from "../persona.ts";
import { ReplyStream } from "./stream.ts";
import { fileNumber } from "../tools/refs.ts";
import { CLOSE, OPEN, tokenRef } from "../tools/tokens.ts";
import { queryForm } from "../tools/web/text.ts";

/**
 * The reply worker (README "Agents and runs"): claims queued replies, calls the model, streams the reply to the owner
 * and posts it, all through `AgentPort`. A reply that offers tools calls the model round by round, runs the calls it
 * makes through the port between them, and ends its tool phase with one last call that may call none (`toolReply`). It
 * runs in the service's process; it never holds a database transaction open across a model call (begin, post, extend
 * and finish are each their own).
 */

/** How often the worker looks for queued replies besides being woken by a trigger. */
export const POLL_MS = 2_000;
/** How often a reply in flight checks whether it should stop (owner's stop, pause, delete). */
export const STOP_CHECK_MS = 50;
/**
 * How long the service's stop gives the runs it was working on to end (their calls abandoned, each ended as recovery
 * would end it, `AgentPort.release`), and the persona drafts under way likewise; what has not ended by then is left
 * `running`, for the stale-run sweep or the next start.
 */
export const SHUTDOWN_GRACE_MS = 5_000;

/** Whether `promise` settled within `ms` (it is not stopped when it did not). */
export async function within(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise.then(() => true, () => true), late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface WorkerLog {
  info(details: Record<string, unknown>, msg: string): void;
  error(details: Record<string, unknown>, msg: string): void;
  warn(details: Record<string, unknown>, msg: string): void;
}

export interface WorkerOptions {
  port: AgentPort;
  models: Pick<ModelGateway, "stream">;
  /**
   * A reply still streaming after this long is ended: posted as truncated if it said something, else failed
   * (`AGENT_RUN_TIMEOUT_MS`) — a reply whose model cannot be thinking. Also the most one tool may take.
   */
  runTimeoutMs: number;
  /**
   * The far ceiling of a reply whose model may think (models/gateway.ts `mayThink`), all its calls and tools together
   * (`MODEL_CALL_CEILING_MS`): no other clock cuts its model calls — they end when they finish, their connection dies,
   * they are stopped or their token limits run out. Absent: `runTimeoutMs`.
   */
  callCeilingMs?: number;
  /**
   * Replies the background loop runs at once in the whole service (`AGENT_MAX_RUNS_IN_FLIGHT`): each holds its
   * attachments in memory and an outbound call (see the guard's own cap). `runOnce` is not counted against it.
   */
  maxRunsInFlight: number;
  /** False: no background loop; replies run only through `runOnce` / `drain` (tests drive the worker by hand). */
  background: boolean;
  log: WorkerLog;
  /** What bounds a reply that offers tools (`TOOLS`); default the configuration's defaults. */
  tools?: ToolLimits;
}

/**
 * The site's bounds of a reply's tool rounds: at most `maxRounds` rounds that call tools, each result cut to
 * `resultMaxWeight`, the whole reply within `runTimeoutMs` (each model call and each tool also within `runTimeoutMs` of
 * `WorkerOptions`, `AGENT_RUN_TIMEOUT_MS`) — for a model that may think, its tools' time only: its calls are bounded by
 * `WorkerOptions.callCeilingMs` alone, over the whole reply.
 */
export type ToolLimits = Pick<ToolsConfig, "maxRounds" | "resultMaxWeight" | "runTimeoutMs">;

export interface AgentWorker {
  /** Starts the background loop (when there is one). */
  start(): void;
  /** Looks for queued replies now: a trigger's post-commit signal. */
  wake(): void;
  /** Claims the oldest queued reply and runs it to its end; false when none was queued. */
  runOnce(): Promise<boolean>;
  /** Whether this worker is working on the run now (from its claim until its `finish` has returned). */
  isWorking(runId: string): boolean;
  /** `runOnce` until nothing is queued (the replies queued for calls that waited included); how many ran. */
  drain(): Promise<number>;
  /** Resolves once no claim is under way and no run is in flight (for tests: what a finished test leaves running). */
  idle(): Promise<void>;
  /**
   * Holds the background loop (for tests: the harness between two tests, tests/helpers/harness.ts): from now on no claim
   * starts by itself — neither the poll nor a wake-up; one asked for meanwhile is made once released — and a pump under way
   * claims nothing more (`idle()` waits for it). `runOnce` and `drain` still claim. Returns the release (once; holds nest).
   */
  hold(): () => void;
  /**
   * Stops (once; later calls wait for the same stop): no more claims; calls in flight, and replies still reading their
   * attachments, are abandoned without posting or admitting, and each such run is ended here as recovery would end it
   * (`AgentPort.release`); replies already being posted finish. Resolves once nothing runs any more, or after
   * `SHUTDOWN_GRACE_MS` at most: a run whose end could not be written by then (or at all) stays `running`, for the
   * stale-run sweep or the next start.
   */
  stop(): Promise<void>;
}

type Interruption = "stop" | "timeout" | "shutdown";

/** The tools whose work is a thing the person gets or does not: a picture, a file. A round cut while making one gave them nothing. */
const MAKING: ReadonlySet<string> = new Set([GENERATE_IMAGE, SEND_FILE]);

/** How a model round finished: its usage, whether it was cut at its limit, the tools it called and its assistant turn. */
interface Finished {
  usage: ModelUsage | null;
  truncated: boolean;
  toolCalls: ToolCall[];
  assistant: unknown;
  toolsRefused: boolean;
}

/** One model round as the worker saw it end. */
interface Round {
  /**
   * Its finish — or, as cut, the usage its upstream reported with a failure: the model had finished (`thinking_exhausted`), or text or
   * thinking had come; else null.
   */
  finished: Finished | null;
  failure: RunErrorCode | null;
  /** A failure's upstream HTTP status, when the upstream answered with one. */
  status?: number;
  why: Interruption | null;
  /** Whether the model was called at all: a stop, pause or close before it means no call was made. */
  opened: boolean;
  /** Whether any text or thinking came in this round (what decides whether a failure without a status is passing). */
  said: boolean;
  /** All its vendor reported of a round that never finished: as it began (`ModelCall.onBegun`), or as it broke off having said nothing. */
  begun?: Usage;
  /** Nobody is charged for it (README "Forgiveness"): decided once, as it ended (`call`), for `Meter` to add up. */
  free: boolean;
  /** The gateway knew before opening this request that it would leave its tools out. */
  omitted?: true;
  /** The gateway made this round's request again without an earlier reply's replayed tool use (`replay_lowered`). */
  lowered?: boolean;
  /** A positive refusal before the gateway emitted anything, including reasoning or a tool call. */
  inputTooLong?: true;
  recordingRefused?: true;
  /** The sends this call had left over every fallback: a call made again in its place shares them (`ModelCall.sends`). */
  sends?: SendBudget;
}

/**
 * Errands (fix round 1, ruling i): what the worker tells the port, in a reply or an acknowledgement, of the requests that were answered —
 * `Reply.replayed` (Step 0 fix round 3), false when none of them reached the model with the earlier replies' replayed tool use.
 */
type Answered = Pick<Reply, "replayed">;

/** What a reply said before its tools, as its acknowledgement was handed it. */
type Ahead = { text: string; reasoning: string };

/** A reply that can make no further call: what it wrote stands, as cut. */
const CUT_SHORT: Finished = { usage: null, truncated: true, toolCalls: [], assistant: [], toolsRefused: false };

/**
 * `extend` said "stop": the run is no longer running here (ended elsewhere meanwhile), and it wrote nothing; `finish`
 * finds it so and leaves it as that recorded it. Money never stops a reply that has started: short of it, the next call is
 * its last ("final").
 */
const ENDED_ELSEWHERE: RunEnd = { status: "cancelled" };

/** `extend` allowed no further call: what was written stands, as cut; nothing written, the run ended elsewhere ("stop") or the trouble is ours ("busy"). */
const noNextCall = (said: "stop" | "busy") => ({ last: { finished: CUT_SHORT, failure: null, why: null }, noAnswer: said === "stop" ? ENDED_ELSEWHERE : BUSY });

/** The sum of `rounds`: of what they read from a prompt cache and wrote to one, over those that said — absent when none did. */
function sumOf(rounds: readonly Usage[]): Usage {
  const sum: Usage = { inputTokens: 0, outputTokens: 0 };
  for (const { inputTokens, outputTokens, cachedInputTokens: read, cacheWriteTokens: written } of rounds) {
    sum.inputTokens += inputTokens;
    sum.outputTokens += outputTokens;
    if (read !== undefined) sum.cachedInputTokens = (sum.cachedInputTokens ?? 0) + read;
    if (written !== undefined) sum.cacheWriteTokens = (sum.cacheWriteTokens ?? 0) + written;
  }
  return sum;
}

/**
 * What a reply's rounds used, for its one settlement (and for `extend`, which counts it the same way): each round's
 * reported usage, its estimate (`Estimated`) and whether it is `free`, which settlement takes out of the charge. `usage` is
 * the rounds' sum, or null when there is no round or any round reported none — settlement then counts `estimated`, and the
 * record says it was estimated: per round its reported usage when it has one (hidden reasoning included, as the upstream
 * counts it), its estimate only when it has none. One round that reported nothing changes nothing of the others: what they
 * read from a cache is in both sums.
 */
class Meter {
  private readonly rounds: Array<{ usage: Usage | null; estimate: Usage; free: boolean }> = [];

  /**
   * Counts `round` as it ended, `input` and `output` our estimate of it. One that finished, or broke off, with a report: that. One cut
   * short by us (a stop, the time, a close): what it wrote by the estimate, on the input its vendor said as it began. A vendor that
   * says nothing until the end leaves our estimate of the input, and the round is taken to have read from the cache at least what the
   * round before it read or wrote there: stopping it must not cost more than letting it finish. One that broke with no report, or was
   * never opened, used nothing that is known.
   */
  count({ finished, why, opened, begun, free }: Round, input: number, output: number): void {
    if (!opened || (finished === null && why === null && begun === undefined)) return;
    const before = finished === null && begun === undefined ? this.rounds.at(-1)?.usage : undefined;
    const kept = (before?.cachedInputTokens ?? 0) + (before?.cacheWriteTokens ?? 0);
    this.rounds.push({
      usage: (finished !== null ? finished.usage : why === null ? begun : null) ?? null,
      estimate: { inputTokens: input, ...(kept > 0 ? { cachedInputTokens: Math.min(input, kept) } : {}), ...begun, outputTokens: output },
      free,
    });
  }

  /** The latest round turned out to be free after all: what its tool was making when the reply was cut never arrived (`toolReply`). */
  forgiveLast(): void {
    const last = this.rounds.at(-1);
    if (last) last.free = true;
  }

  usage(): Usage | null {
    const reported = this.rounds.flatMap(({ usage }) => usage ?? []);
    return reported.length === 0 || reported.length < this.rounds.length ? null : { ...sumOf(reported), ...this.forgiven() };
  }

  estimated(): Estimated {
    const { inputTokens, outputTokens, ...cache } = sumOf(this.rounds.map(counted));
    return { inputChars: inputTokens, outputChars: outputTokens, ...cache, ...this.forgiven() };
  }

  private forgiven(): Pick<Usage, "forgiven"> {
    const free = this.rounds.filter((r) => r.free);
    return free.length === 0 ? {} : { forgiven: sumOf(free.map(counted)) };
  }
}

/** A round as it is counted: its report, else its estimate. */
const counted = ({ usage, estimate }: { usage: Usage | null; estimate: Usage }): Usage =>
  usage !== null && isCount(usage.inputTokens) && isCount(usage.outputTokens) ? usage : estimate;

/** What `settledBefore` answers for a promise that had not settled in time. */
const UNSETTLED: unique symbol = Symbol("unsettled");

/** `promise`'s value if it settles before `at` (epoch ms), else `UNSETTLED` (it is not stopped). It never rejects: `promise` must not. */
async function settledBefore<T>(promise: Promise<T>, at: number): Promise<T | typeof UNSETTLED> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof UNSETTLED>((resolve) => {
    timer = setTimeout(() => resolve(UNSETTLED), Math.max(0, at - Date.now()));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The numbers of the web pages a web search's output handed out (`〔w3〕` is 3), in order: what its trace keeps
 * (`ToolTrace.pages`), read from the results' `ref`s (tools/web/tool.ts), before the output is cut for the model.
 */
function pagesOf(output: unknown): number[] {
  const results = typeof output === "object" && output !== null ? (output as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) return [];
  return results.flatMap((r): number[] => {
    const ref = typeof r === "object" && r !== null ? (r as { ref?: unknown }).ref : undefined;
    if (typeof ref !== "string" || !ref.startsWith(OPEN) || !ref.endsWith(CLOSE)) return [];
    const n = tokenRef(ref.slice(OPEN.length, -CLOSE.length), true);
    return n !== null && n.startsWith("w") ? [Number(n.slice(1))] : [];
  });
}

/**
 * Each page's title and snippet as a web search's output handed them to the model (tools/web/tool.ts), page for page: what
 * its trace carries (`ToolTrace.excerpts`; agents/replay.ts keeps the first pages', cut).
 */
function excerptsOf(output: unknown): Array<{ title: string; snippet: string }> {
  const results = typeof output === "object" && output !== null ? (output as { results?: unknown }).results : undefined;
  if (!Array.isArray(results)) return [];
  return results.flatMap((r) => {
    const { title, snippet } = (typeof r === "object" && r !== null ? r : {}) as { title?: unknown; snippet?: unknown };
    return typeof title === "string" ? [{ title, snippet: typeof snippet === "string" ? snippet : "" }] : [];
  });
}

/** What a call the loop or its tool did not run was answered with: the sentence of its `{error}` or `{note}`, else `UNUSABLE`. */
function sentenceOf(output: unknown): string {
  const o = typeof output === "object" && output !== null ? (output as { error?: unknown; note?: unknown }) : {};
  return typeof o.error === "string" ? o.error : typeof o.note === "string" ? o.note : UNUSABLE;
}

/** What goes between two rounds' text (or reasoning) in a reply: a paragraph break after visible text, none at its start. */
function gapAfter(so: string): string {
  if (!hasVisibleText(so) || so.endsWith("\n\n")) return "";
  return so.endsWith("\n") ? "\n" : "\n\n";
}

export function createAgentWorker(opts: WorkerOptions): AgentWorker {
  const { port, models, log, maxRunsInFlight } = opts;
  const ceilingMs = opts.callCeilingMs ?? opts.runTimeoutMs;
  const inFlight = new Set<Promise<void>>();
  /** Per run being worked on: aborts when the service closes. */
  const shutdowns = new Map<string, AbortController>();
  let started = false;
  let closing = false;
  let pumping: Promise<void> | null = null;
  let stopping: Promise<void> | null = null;
  let again = false;
  let timer: NodeJS.Timeout | null = null;
  /** How many `hold()`s are not yet released, and whether a wake-up came meanwhile (answered at the last release). */
  let holds = 0;
  let wokenWhileHeld = false;

  async function finish(run: RunTicket, end: RunEnd, usage: Usage | null, fallback: Estimated): Promise<void> {
    try {
      await port.finish(run, end, usage, fallback);
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not record how it ended; it stays running until the stale-run sweep or the next start releases it");
    }
  }

  /**
   * The service is closing: the run is ended here, as recovery would end it, instead of being left for the next start —
   * with what is known here of its reply (`progress`: it had produced something; `AgentPort.release`).
   */
  async function release(run: RunTicket, progress = false): Promise<void> {
    try {
      await port.release(run, progress);
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not be ended as the service closed; it stays running until the stale-run sweep or the next start releases it");
    }
  }

  /** The replies (this attempt's ticket) whose run has been told they produced something. */
  const producing = new WeakSet<RunTicket>();
  /**
   * The reply has produced something — its first piece of text or thinking, in any round: told the port once per reply,
   * for its run to record (`AgentPort.progressed`), so that the run lost after it is no passing failure either. A failure
   * to record it is logged and the reply goes on (only a crash after it would then be taken as passing).
   */
  async function produced(run: RunTicket): Promise<void> {
    if (producing.has(run)) return;
    producing.add(run);
    try {
      await port.progressed(run);
    } catch (err) {
      log.warn({ err, runId: run.id }, "agent run: could not record that its reply had produced something");
    }
  }

  async function post(run: RunTicket, reply: Reply): Promise<"posted" | "refused" | "empty" | "failed"> {
    try {
      return await port.post(run, reply);
    } catch (err) {
      if (err instanceof CardRefused) throw err;
      log.error({ err, runId: run.id }, "agent run: could not post the reply");
      return "failed";
    }
  }

  /** The end of a run whose reply was offered to `post`; a reply that could not be stored is our failure, not the provider's. */
  const ended = (posted: "posted" | "refused" | "failed", ok: RunEnd): RunEnd =>
    posted === "posted" ? ok : posted === "refused" ? { status: "cancelled" } : BUSY;

  /**
   * One model call (`request` and an abort signal of its own), what the model says going to `say` as it comes: how it
   * ended. It is abandoned at once when the owner stops the reply, after `timeoutMs`, and when the service closes.
   */
  async function call(
    run: RunTicket,
    request: Omit<ModelCall, "signal">,
    say: (kind: "text" | "reasoning", delta: string) => void,
    shutdown: AbortSignal,
    timeoutMs: number,
    diagnostics?: Prepared["diagnostics"],
    retry?: Pick<Prepared, "retryWindow" | "retryOnChat">,
    /** A tool call being written (the gateway's `tool_input`): its tool and its input so far, for the status alone. */
    writing?: (tool: string, input: string) => void,
  ): Promise<Round> {
    const controller = new AbortController();
    let why: Interruption | null = null;
    const interrupt = (reason: Interruption): void => {
      if (why !== null) return;
      why = reason;
      // (Named as any deadline's: the site's rest tells a vendor that did not answer in time from a call somebody stopped.)
      const words = `agent run interrupted: ${reason}`;
      controller.abort(reason === "timeout" ? new DOMException(words, "TimeoutError") : new Error(words));
    };
    const onShutdown = () => interrupt("shutdown");
    const stopCheck = setInterval(() => port.shouldStop(run) && interrupt("stop"), STOP_CHECK_MS);
    const deadline = setTimeout(() => interrupt("timeout"), timeoutMs);
    stopCheck.unref();
    deadline.unref();
    shutdown.addEventListener("abort", onShutdown, { once: true });
    if (shutdown.aborted) interrupt("shutdown");
    if (port.shouldStop(run)) interrupt("stop");
    // Rebuilding a refused call used some of the reply's time. A zero-delay timer would still allow
    // the gateway to dispatch before the next turn of the event loop.
    if (timeoutMs <= 0) interrupt("timeout");

    // Only the reply's first call says what was shown and offered. Every call says what it read from a cache.
    const first = diagnostics?.record.shown_entries === null ? diagnostics : undefined;
    let finished: Finished | null = null;
    let failure: RunErrorCode | null = null;
    let status: number | undefined;
    let opened = false;
    let stream: AsyncIterable<ModelEvent> | undefined;
    let sent: boolean | undefined;
    let spoke = false;
    let lowered = false;
    let started = false;
    let inputTooLong = false;
    let recordingRefused = false;
    /** The gateway left this call's level out (the upstream refused it): what the record says was sent. */
    let leftOut = false;
    let begun: Usage | undefined;
    /** It was writing a call of a tool that makes something for the person (`MAKING`). */
    let making = false;
    // A call that may be made again in another form (`retry`) keeps one count of sends with it (gateway.ts `MAX_SENDS`).
    const sends = request.sends ?? (retry?.retryOnChat || retry?.retryWindow ? { left: MAX_SENDS } : undefined);
    try {
      if (why === null) {
        opened = true;
        stream = models.stream({
          ...request, signal: controller.signal,
          onEffortLeftOut: () => {
            leftOut = true;
            request.onEffortLeftOut?.();
          },
          // (Its count of output is no measure yet: Anthropic says 1 ahead of the first word.)
          onBegun: (usage) => {
            begun = { ...usage, outputTokens: 0 };
          },
          ...(retry?.retryWindow ? { resizeOnRefusal: true } : {}),
          ...(retry?.retryOnChat ? { returnToChat: true } : {}),
          ...(sends ? { sends } : {}),
        }, first || request.tools ? (tools) => { sent = tools; } : undefined);
        for await (const event of stream) {
          // Lowering replay is a local decision. No answer, reasoning or tool call has
          // escaped if the next attempt is the one which refuses the recording.
          if (event.type !== "replay_lowered") started = true;
          if (event.type === "finish") {
            const { usage, truncated, toolCalls, assistant } = event;
            finished = { usage, truncated, toolCalls, assistant, toolsRefused: event.toolsRefused === true };
            break;
          }
          // Acted on at the finish, which alone says whether the round was cut (a call offering no tools gets none).
          if (event.type === "tool_call") continue;
          if (event.type === "tool_input") {
            making ||= MAKING.has(event.name);
            writing?.(event.name, event.input);
            continue;
          }
          // The upstream refused the request carrying an earlier reply's tool use; it was made again with that lowered
          // (gateway.ts `replay_lowered`). Counted only, by protocol and, for a site model, its id (an owner's provider is
          // never named): a broken builder, or an upstream that takes the form badly, shows as a rising count.
          if (event.type === "replay_lowered") {
            const site = request.upstreamId?.startsWith("site:") ? { model: request.upstreamId.slice("site:".length) } : {};
            log.info({ metric: "replay_lowered", protocol: request.protocol, ...site }, "agent run: a request carrying earlier tool calls was refused; it was made again without them");
            lowered = true;
            continue;
          }
          if (event.delta !== "") spoke = true;
          say(event.type, event.delta);
          // The reply's first piece: its run records that it has produced something (once per reply, before more is read).
          if (spoke && !producing.has(run)) await produced(run);
          if (port.shouldStop(run)) {
            interrupt("stop");
            break;
          }
        }
      }
    } catch (err) {
      if (why === null) {
        inputTooLong = !started && !lowered && err instanceof InputTooLong;
        recordingRefused = !started && err instanceof RecordingRefused;
        failure = err instanceof ModelError ? err.code : "provider_unavailable";
        // The upstream reported usage with the failure: the model did finish (`thinking_exhausted`), or it broke off (`Round`).
        if (err instanceof ModelError && err.usage) {
          if (spoke || failure === "thinking_exhausted") finished = { usage: err.usage, truncated: true, toolCalls: [], assistant: [], toolsRefused: false };
          else begun = err.usage;
        }
        if (!(err instanceof ModelError)) log.error({ err, runId: run.id }, "agent run: the model call failed unexpectedly");
        // An upstream that refused (429) or failed (5xx) is counted: an operator reads how often from the log.
        status = err instanceof ModelError ? err.upstreamStatus : undefined;
        if (status !== undefined && (status === 429 || status >= 500)) log.info({ metric: "upstream_refused", status }, "agent run: the upstream refused the call");
      }
    } finally {
      clearInterval(stopCheck);
      clearTimeout(deadline);
      shutdown.removeEventListener("abort", onShutdown);
    }
    // A gateway can throw before returning a stream. Leave the accounting of the attempt alone: only a
    // stream we actually obtained can tell us what was shown. The gateway knows at open if a remembered
    // refusal kept the tools back. Without that observation a finish can still tell us; a failure cannot.
    // A later refusal and retry inside this call do not change the number offered on its first attempt.
    if (first && stream) {
      const { record, entries, drawing } = first;
      record.shown_entries = entries;
      record.audio = first.audio?.() ?? null;
      record.reasoning_sent = request.reasoning;
      record.reasoning_left_out = leftOut;
      record.reasoning_basis = first.reasoningBasis;
      record.tools_offered = sent === false ? 0 : request.tools?.length ?? 0;
      record.drawing = drawing;
      if (drawing === "offered") {
        if (sent === false || finished?.toolsRefused) record.drawing = "omitted_by_gateway";
        else if (sent === undefined && (!finished || failure !== null)) record.drawing = "unknown";
      }
      record.tool_rounds = 0;
      record.plain_fallback = false;
    }
    // A round that reported nothing says nothing about the others, and a reply none of whose rounds did stays unknown (one that never
    // finished: what its vendor said as it began). Each count is a part of that round's input already. Only a deployment that caches
    // prompts keeps them: elsewhere they stay null.
    if (diagnostics?.record.shown_entries != null && diagnostics.cachesPrompts === true) {
      const { record } = diagnostics;
      const { cachedInputTokens: read, cacheWriteTokens: written } = finished?.usage ?? begun ?? {};
      if (read !== undefined) record.cache_read_tokens = (record.cache_read_tokens ?? 0) + read;
      if (written !== undefined) record.cache_write_tokens = (record.cache_write_tokens ?? 0) + written;
    }
    const cut = why as Interruption | null;
    const ended = finished as Finished | null;
    // The one decision on who pays for this round (README "Forgiveness"); everything after it only adds up. It goes by what had come of
    // it, shown to somebody or not, so a group's reply costs what the same one costs in its own conversation.
    // - It finished: its person pays. Not for an empty one, nor one that broke off after some words, of which its vendor counted no output.
    // - Its person stopped it: they pay for what it did, but not while it was writing a picture's or a file's call.
    // - Its vendor broke off, or our time cut it: nobody pays when no text or thinking had come — nor when the vendor broke off after
    //   some and reported nothing: what it said is lost with the reply.
    const free =
      ended !== null ? !ended.usage?.outputTokens && (failure !== null || (!spoke && ended.toolCalls.length === 0))
      : cut === "stop" ? making
      : cut === null || !spoke;
    return {
      finished, failure, ...(status === undefined ? {} : { status }), why: cut, opened, said: spoke, free, ...(begun ? { begun } : {}),
      ...(lowered ? { lowered } : {}), ...(inputTooLong ? { inputTooLong: true as const } : {}), ...(sent === false ? { omitted: true as const } : {}),
      ...(recordingRefused ? { recordingRefused: true as const } : {}),
      ...(sends ? { sends } : {}),
    };
  }

  /**
   * One tool call through the port. Its signal aborts when the owner stops the reply, the service closes, the reply's
   * time is up (`deadline`), or the tool has taken `runTimeoutMs` (`AGENT_RUN_TIMEOUT_MS`); a tool that ignores it is
   * not waited for. `outcome` null: it failed or took too long (the call is answered `UNUSABLE`); `interrupted`: the
   * reply itself ends. A failure is logged by its kind only, never its message.
   * `settles` (a picture's call, IMG-2): what the call still does after it was abandoned is handed back (`abandoned`: its
   * outcome once it settles, null for a failure), for the reply to wait for before it ends — the site has paid for a picture
   * whose storing step may still commit, and that picture must reach the reply, never be left behind its end.
   * `spent`: what the reply's calls have cost so far, its round included (`AgentPort.tool`: a web search's pre-hold counts it).
   */
  async function runTool(
    run: RunTicket,
    toolCall: ToolCall,
    shutdown: AbortSignal,
    deadline: number,
    settles = false,
    spent?: SpentSoFar,
  ): Promise<{ outcome: ToolOutcome | null; interrupted: Interruption | null; abandoned?: Promise<ToolOutcome | null> }> {
    const controller = new AbortController();
    let why: Interruption | "slow" | null = null;
    const abort = (reason: Interruption | "slow"): void => {
      if (why !== null) return;
      why = reason;
      controller.abort(new Error(`agent tool interrupted: ${reason}`));
    };
    const onShutdown = () => abort("shutdown");
    const stopCheck = setInterval(() => port.shouldStop(run) && abort("stop"), STOP_CHECK_MS);
    const slow = setTimeout(() => abort("slow"), opts.runTimeoutMs);
    const late = setTimeout(() => abort("timeout"), Math.max(0, deadline - Date.now()));
    stopCheck.unref();
    slow.unref();
    late.unref();
    shutdown.addEventListener("abort", onShutdown, { once: true });
    if (shutdown.aborted) abort("shutdown");
    let working: Promise<ToolOutcome> | undefined;
    try {
      working = port.tool(run, toolCall, controller.signal, deadline, spent);
      return { outcome: await untilAborted(working, controller.signal), interrupted: null };
    } catch (err) {
      const reason = why as Interruption | "slow" | null;
      if (reason === null) log.error({ runId: run.id, tool: toolCall.name, failure: err instanceof Error ? err.name : typeof err }, "agent run: a tool failed");
      if (reason === "slow") log.warn({ runId: run.id, tool: toolCall.name, metric: "tool_timeout" }, "agent run: a tool took too long and was abandoned");
      // (Abandoned — not failed by itself: its signal is aborted, so it ends soon; what it ends with is the reply's to wait for.)
      const abandoned = settles && reason !== null && working !== undefined ? { abandoned: working.then((o): ToolOutcome | null => o, (): null => null) } : {};
      return { outcome: null, interrupted: reason === null || reason === "slow" ? null : reason, ...abandoned };
    } finally {
      clearInterval(stopCheck);
      clearTimeout(slow);
      clearTimeout(late);
      shutdown.removeEventListener("abort", onShutdown);
    }
  }

  /**
   * What `out` has said so far, posted as the reply's acknowledgement (`AgentPort.acknowledge`), what is pending of it
   * pushed first so the owner's stream is in order with the message. Once it is posted, or found to show nothing, the
   * reply starts again (its text and reasoning are that message's, or nothing); refused, or failing (only the log hears
   * of a failure), what it said stays the reply's. The words it posted; null when it posted none.
   */
  async function acknowledge(run: RunTicket, out: ReplyStream, answered: Answered = {}): Promise<Ahead | null> {
    out.flushNow();
    try {
      const said: Ahead = { text: out.words(), reasoning: cleanModelText(out.reasoning) };
      const posted = await port.acknowledge(run, { ...said, ...answered });
      if (posted !== "refused") out.restart();
      return posted === "posted" ? said : null;
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not post its acknowledgement; what it said stays with the reply");
      return null;
    }
  }

  /** `AgentPort.toolsUnusable`, whose failure only the log hears of: the reply goes on without the tools either way. */
  async function toolsUnusable(run: RunTicket, why: "refused" | "garbled"): Promise<void> {
    try {
      await port.toolsUnusable(run, why);
    } catch (err) {
      log.error({ err, runId: run.id, why }, "agent run: could not record that its model cannot use the tools");
    }
  }

  /** `AgentPort.toolsWorked`, whose failure only the log hears of: the reply goes on either way. */
  async function toolsWorked(run: RunTicket): Promise<void> {
    try {
      await port.toolsWorked(run);
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not record that its model can use the tools");
    }
  }

  /**
   * The end of a reply once its model has stopped — after its one call, or the last round of several (`last`): what it
   * said is posted, with what its tools looked up (`looked`; nothing for a reply offered none), or the run fails, and it
   * is settled on `usage`, else `fallback` (`failedFallback` when the run fails). `noAnswer`: how a reply that said
   * nothing fails when it did not fail otherwise. `trace`: the calls of the rounds its answer was written with
   * (`Reply.toolCalls`), handed over only with an answer — never with what a stop or a time-out left.
   */
  async function conclude(
    run: RunTicket,
    out: ReplyStream,
    last: Pick<Round, "finished" | "failure" | "why" | "status"> & { progress?: boolean; ceiling?: boolean },
    usage: Usage | null,
    fallback: Estimated,
    failedFallback: Estimated,
    noAnswer: RunEnd = UNAVAILABLE,
    looked: LookupFields = {},
    trace: readonly ToolTrace[] = [],
    answered: Answered = {},
    /**
     * A tool call of the reply stored something its post delivers by itself (`ToolOutcome.carries`: a picture): wherever the reply
     * would end with nothing posted — a failed or cut last call, the far ceiling, a stop or an answer with no words — it is posted
     * with whatever it said (`carried`), and ends `done` (`stopped` for a stop). `"note"`: it carries only the owner's note of a picture
     * not made, posted only for an answer with no words, or a file, also posted on a stop.
     */
    carrying: boolean | "note" = false,
    /**
     * What the reply said before its tools, the last of which changed something: the answer of a reply whose last round finished with no
     * words — some models end so, having said their sentence already. What was asked for is done, and its reader has the words.
     */
    ahead: Ahead | null = null,
  ): Promise<void> {
    const { finished, failure, why } = last;
    // The service is closing: nothing is posted, and the run is ended here as recovery would end it (no charge).
    if (finished === null && why === "shutdown") {
      out.discard();
      return release(run, last.progress === true);
    }
    out.end();
    const failed = (end: RunEnd) => finish(run, end, usage, failedFallback);
    /**
     * The run's end once its reply was offered to `post`. A reply that carries a picture and whose post FAILED (its transaction did not
     * go through: our trouble, IMG-2) is not finished `busy` — that would discard the stored picture the site has paid for — but ended
     * as recovery ends a run (`release`): the picture is posted alone as its reply and captured there (charged once), the reply's own
     * tokens are forgiven as `busy` forgives them, and, should that fail too, the stale-run sweep or the next start does the same.
     */
    const afterPost = (posted: "posted" | "refused" | "failed", ok: RunEnd, settledOn: Estimated): Promise<void> =>
      posted === "failed" && carrying === true ? release(run, true) : finish(run, ended(posted, ok), usage, settledOn);
    /**
     * What a reply that carries something posts where it would otherwise post nothing: what it said so far (maybe nothing), as cut —
     * settled on what its calls reported (`failedFallback`: a failed call counts only that). True when it was posted (the run is
     * finished); false when the post found nothing to show after all, and the reply ends as it would have.
     */
    const carried = async (stopped: boolean): Promise<boolean> => {
      if (carrying === false) return false;
      // (Cut: its last call failed, was cut off or ran out of time — not a stop, and not an answer that simply had no words.)
      const cut = !stopped && (failure !== null || finished === null || finished.truncated);
      // (A note alone is no reply by itself: a failing reply keeps failing.)
      if (carrying === "note" && !stopped && (failure !== null || finished === null)) return false;
      // A finished answer may leave the picture to speak for itself. It saw the drawing's round just as an answer
      // with words did. A stop, a failure and a picture recovered without an answering round still keep no trace.
      const toolCalls = finished !== null && !stopped && failure === null && trace.some((c) => c.name === GENERATE_IMAGE && c.input !== undefined) ? { toolCalls: trace } : {};
      const posted = await post(run, { text: out.words(), reasoning: cleanModelText(out.reasoning), stopped, truncated: cut, ...looked, ...toolCalls, ...answered });
      if (posted === "empty") return false;
      await afterPost(posted, { status: stopped ? "stopped" : "done" }, stopped ? fallback : failedFallback);
      return true;
    };
    // Tagged passing or not by THE classifier (port.ts `passingEnding`), with the upstream's status when it answered one.
    if (failure !== null) {
      if (await carried(false)) return;
      const ending = { kind: "upstream" as const, code: failure, ...(last.status === undefined ? {} : { status: last.status }), progress: last.progress === true };
      return failed(failedEnd(failure, ending, last.status === undefined ? {} : { upstreamStatus: last.status }));
    }
    // The upstream ended the stream without its finish (cut off midway).
    if (finished === null && why === null) return (await carried(false)) ? undefined : failed(failedEnd("provider_unavailable", { kind: "cut", progress: last.progress === true }));
    // The far ceiling ended it (`last.ceiling`: a reply whose model may think): ALWAYS the failure `took_too_long`, whatever
    // it had produced — thinking alone, or half an answer after half an hour, is no reply. As with any failed reply,
    // what it had said is discarded and nothing is posted; its owner has 重试 (never tried again by itself).
    if (finished === null && why === "timeout" && last.ceiling === true) return (await carried(false)) ? undefined : failed(failedEnd("took_too_long", { kind: "timeout", progress: last.progress === true }));

    const draft = cleanModelText(out.text);
    const text = out.words();
    const reasoning = cleanModelText(out.reasoning);
    const said = hasVisibleText(text) || hasVisibleText(reasoning);
    // In a group `post` takes the run's mark out of what is kept of the reply (the port keeps the mark from `begin`), and
    // a reply that was nothing but the mark and labels is then "empty". Nothing of a group's reply was streamed
    // (`AgentPort.emit`).
    if (finished === null && why === "stop") {
      // Stopped by its owner (or by a pause or delete, which `post` and `finish` find out): what was said so far.
      if (!said) return (await carried(true)) ? undefined : finish(run, { status: "stopped" }, usage, fallback);
      const posted = await post(run, { text, reasoning, stopped: true, truncated: false, ...looked, ...answered });
      // All it said was inside a persona block it never finished (in a group, also: it only thought, or said only the
      // mark and labels): as a stop with nothing said.
      if (posted === "empty") return finish(run, { status: "stopped" }, usage, fallback);
      return afterPost(posted, { status: "stopped" }, fallback);
    }
    // A complete answer, or one cut off by the time limit (posted as truncated). Nothing said: failed — an answer that
    // finished with nothing in it is the provider's answer (`provider_unavailable`); the reply's time running out is said
    // as that (`took_too_long`: its model was reached, and still working), which is never passing (`passingEnding`).
    const nothing = (): RunEnd => {
      if (noAnswer !== UNAVAILABLE) return noAnswer;
      if (finished === null) return failedEnd("took_too_long", { kind: "timeout", progress: last.progress === true });
      // A picture or a note the reply really carries gets first claim below. With neither, a drawing
      // label alone means the model answered but no picture was made. Say so on the failed run, where
      // the owner can retry it. There are no words of the Agent's to post and no passing failure to retry.
      return failedEnd(hasPictureLabel(draft) ? "picture_not_made" : "provider_unavailable", { kind: "nothing" });
    };
    const toolCalls = finished !== null && trace.length > 0 ? { toolCalls: trace } : {};
    /** The words before its tools become the reply (`Reply.ahead`); that message gone meanwhile, there is nothing more to post. */
    const stands = async (words: Ahead): Promise<void> => {
      const thought = [words.reasoning, reasoning].filter((r) => hasVisibleText(r)).join("\n\n");
      const posted = await post(run, { text: words.text, reasoning: thought, stopped: false, truncated: false, ahead: true, ...looked, ...toolCalls, ...answered });
      return posted === "empty" ? finish(run, { status: "done" }, usage, fallback) : afterPost(posted, { status: "done" }, fallback);
    };
    const words = ahead !== null && carrying === false && finished !== null && !finished.truncated && noAnswer === UNAVAILABLE && !hasPictureLabel(draft) ? ahead : null;
    if (words !== null && !hasVisibleText(text)) return stands(words);
    if (!said) return (await carried(false)) ? undefined : failed(nothing());
    const posted = await post(run, { text, reasoning, ...deliveryClaims(draft), stopped: false, truncated: finished === null || finished.truncated, ...looked, ...toolCalls, ...answered });
    // All it said was inside a persona block that a limit cut off (in a group, also: it only thought, or said only the
    // mark and labels): as an answer that said nothing — it had produced something, so it is never passing.
    if (posted === "empty" && words !== null) return stands(words);
    if (posted === "empty") return failed(finished === null && noAnswer === UNAVAILABLE ? failedEnd("took_too_long", { kind: "timeout", progress: true }) : noAnswer);
    return afterPost(posted, { status: "done" }, fallback);
  }

  /**
   * A proposal's card never comes bare (user test of 2026-12-04): a reply in the Agent's own conversation (`Prepared.ownWords`) that
   * finished whole (not stopped, cut or failed) and whose text is a proposal's block with nothing of its own beside it
   * (agents/persona.ts `parseProposalBlock`: no visible text) is asked ONCE more, with no tools (`request`), for the sentence the card
   * comes with: the conversation, the reply as it was, and `OWN_WORDS_TURN` in the system's voice — the call held first (`extend`) at
   * its text's bytes and its images, and never made when nothing is left of its owner's points: the reply has its card —, and what it used
   * added to `meter`. Nothing of it is streamed: it arrives with the stored message.
   * What it says, up to any block of its own, goes before the card (`out.text`); a whole proposal of its own WITH words replaces the
   * first; nothing visible (or a failure, a stop, a refused hold): the reply stays as it was — never a fixed sentence in its place
   * (principle P2). Whether the call was made.
   *
   * So is a reply whose block cannot be read (two of them, a nested or unknown tag, a persona too long: no card, and its owner was streamed
   * none of it), for the card written again (`CARD_AGAIN_TURN`). What it said before the block its owner has already seen come: those words
   * stand, with the card of the second answer under them. With none, the second answer is the reply, whole. Unreadable again: the words
   * stand alone (the post drops the tags, conversation.ts `postAsAgent`), and with no words anywhere the reply said nothing.
   */
  async function withOwnWords(
    run: RunTicket,
    prepared: Prepared,
    request: Omit<ModelCall, "signal">,
    out: ReplyStream,
    last: Pick<Round, "finished" | "failure" | "why">,
    meter: Meter,
    shutdown: AbortSignal,
  ): Promise<boolean> {
    const room = prepared.ownWords;
    if (room === undefined || last.failure !== null || last.why !== null || last.finished === null || last.finished.truncated) return false;
    const text = out.words();
    const bare = parseProposalBlock(text);
    const unreadable = bare === null ? text.search(BLOCK_TAG) : -1;
    if (bare === null ? unreadable < 0 : hasVisibleText(bare.visible)) return false;
    const turn = bare === null ? CARD_AGAIN_TURN : OWN_WORDS_TURN;
    const texts = request.messages.flatMap((m) => m.parts.flatMap((p) => partText(p) ?? []));
    let next: "ok" | "final" | "stop";
    try {
      next = await port.extend(run, meter.usage(), meter.estimated(), holdTokens([request.system, ...texts, text, turn], room.contextTokens, request.maxOutputTokens) + room.fixedTokens, "optional");
    } catch (err) {
      log.error({ err, runId: run.id }, "agent run: could not hold what asking for its own words can cost; its proposal is posted as it is");
      return false;
    }
    if (next === "stop") return false;
    const said = { text: "", reasoning: "" };
    const again = await call(
      run,
      {
        ...request,
        messages: [...request.messages, { role: "assistant", parts: [{ type: "text", text }] }, { role: "user", parts: [{ type: "text", text: turn }] }],
      },
      (kind, delta) => {
        said[kind] += delta;
      },
      shutdown,
      opts.runTimeoutMs,
      prepared.diagnostics,
    );
    const input = prepared.inputChars + estimateTokens(text + turn);
    meter.count(again, input, estimateTokens(said.text) + estimateTokens(said.reasoning));
    log.info({ metric: bare === null ? "proposal_unreadable" : "proposal_own_words", runId: run.id, answered: again.finished !== null }, bare === null ? "agent run: its proposal could not be read; asked for once more" : "agent run: its proposal came with no words of its own; asked once more");
    if (again.finished === null || again.finished.truncated) return true;
    const words = cleanModelText(said.text);
    const whole = parseProposalBlock(words);
    if (bare === null) {
      const before = text.slice(0, unreadable).trim();
      if (!hasVisibleText(before)) out.text = words;
      else if (whole !== null) out.text = `${before}\n\n${renderProposalBlock(whole.proposal)}`;
      return true;
    }
    if (whole !== null && hasVisibleText(whole.visible)) {
      out.text = words;
      return true;
    }
    const at = words.search(BLOCK_TAG);
    const before = (at < 0 ? words : words.slice(0, at)).trim();
    if (hasVisibleText(before)) out.text = `${before}\n\n${text}`;
    return true;
  }

  async function execute(run: RunTicket): Promise<void> {
    const shutdown = new AbortController();
    shutdowns.set(run.id, shutdown);
    if (closing) shutdown.abort(new Error("the service is closing"));
    try {
      await work(run, shutdown.signal);
    } finally {
      // Only this attempt's: a run held back and claimed again by this worker meanwhile has its own.
      if (shutdowns.get(run.id) === shutdown) shutdowns.delete(run.id);
    }
  }

  async function work(run: RunTicket, shutdown: AbortSignal): Promise<void> {
    let prepared: Prepared | RunEnd;
    try {
      prepared = await port.begin(run, shutdown);
    } catch (err) {
      // The service is closing before the call was admitted (nothing was): the run is ended here.
      if (shutdown.aborted) return release(run);
      // Ended elsewhere meanwhile (another instance's recovery, or the stale-run sweep): expected, not an error; `finish`
      // then finds it ended and changes nothing.
      if (err instanceof RunNotRunning) log.warn({ runId: run.id, status: err.status }, "agent run: ended elsewhere before it could start; nothing is called");
      else log.error({ err, runId: run.id }, "agent run: could not start");
      return finish(run, BUSY, null, NOTHING);
    }
    if (isRunEnd(prepared)) return finish(run, prepared, null, NOTHING);
    return answer(run, prepared, shutdown, Date.now());
  }

  /**
   * A refused first request has produced no events, no usage and no tool work. Discard its empty stream
   * and start the reply on the rebuilt plan, which may offer a different set of tools. Keep the original
   * clocks and admission. Returning through this same path a second time cannot ask for another plan.
   */
  async function retryPlan(run: RunTicket, prepared: Prepared, round: Round, shutdown: AbortSignal, start: number, deadline: number): Promise<boolean> {
    const retry = round.recordingRefused ? prepared.retryOnChat : round.inputTooLong ? prepared.retryWindow : undefined;
    if (!retry || shutdown.aborted) return false;
    // The refusal closed the stream and its stop poll. A stop seen in the gap before rebuilding
    // belongs to this reply: returning false would leave the caller to settle the upstream failure.
    if (port.shouldStop(run)) {
      await finish(run, { status: "stopped" }, null, NOTHING);
      return true;
    }
    let next;
    try {
      next = await retry(deadline, round.failure === "model_refused");
    } catch {
      if (shutdown.aborted) await release(run);
      else await finish(run, BUSY, null, NOTHING);
      return true;
    }
    if (isRunEnd(next)) await finish(run, next, null, NOTHING);
    else await answer(run, next, shutdown, start + (next.tidyMs ?? 0), true, round.sends);
    return true;
  }

  async function answer(run: RunTicket, prepared: Prepared, shutdown: AbortSignal, start: number, retried = false, sends?: SendBudget): Promise<void> {
    if (prepared.tools.length > 0 && prepared.toolRun !== null) return toolReply(run, prepared, prepared.toolRun, shutdown, start, retried, sends);

    // A reply that offers no tools: one call, as before tools existed.
    const out = new ReplyStream((delta) => port.emit(run, delta), undefined, false, notesIn(prepared.call.messages));
    // Its one call: within a reply's time, or, to a model that may think, only within the far ceiling.
    const limit = mayThink(prepared.call) ? ceilingMs : opts.runTimeoutMs;
    const remaining = retried ? Math.max(0, start + limit - Date.now()) : limit;
    const round = await call(run, sends ? { ...prepared.call, sends } : prepared.call, (kind, delta) => out.add(kind, delta), shutdown, remaining, prepared.diagnostics, retried ? undefined : prepared);
    if (!retried && (round.inputTooLong || round.recordingRefused) && (await retryPlan(run, prepared, round, shutdown, start, start + limit))) return;
    if (round.finished && !round.failure && !round.why) prepared.rememberWindow?.();
    // A call never made (a stop or pause landed between `begin` and it) costs nothing, not even its input.
    const meter = new Meter();
    meter.count(round, prepared.inputChars, out.outputChars());
    // A card that came bare is asked once more for its words (`withOwnWords`): then settled on both calls.
    if (round.finished !== null && (await withOwnWords(run, prepared, prepared.call, out, round, meter, shutdown))) {
      const both = meter.estimated();
      return conclude(run, out, { ...round, progress: true }, meter.usage(), both, both);
    }
    // A reply of one call that fails is charged only what its vendor reported: on our estimate nobody pays, what it said is discarded
    // and not counted, and its input is the site's cost. Whether the reply had produced anything (port.ts `passingEnding`): what its
    // one call streamed.
    const unreported = round.opened && round.finished === null && round.why === null;
    const fallback: Estimated = unreported ? { inputChars: prepared.inputChars, outputChars: 0 } : meter.estimated();
    const { inputChars, outputChars: _said, forgiven: _free, ...cache } = fallback;
    const unpaid: Estimated = { inputChars, outputChars: 0, ...cache, forgiven: { inputTokens: inputChars, outputTokens: 0, ...cache } };
    // Ended by time, a model that may think was ended by the far ceiling (its only clock): always a failure (`conclude`).
    return conclude(run, out, { ...round, progress: round.said, ceiling: round.why === "timeout" && mayThink(prepared.call) }, meter.usage(), fallback, unpaid);
  }

  /**
   * A reply that offers tools (README "Agents and runs", Tools in a reply). Round by round, the model is called with the
   * tools and, after the first round, every round so far (`steps`); a round that calls none normally ends the reply.
   * Once, a reply that promised action can keep the turn (`continuePromise`), with its words posted as before a tool.
   * Each call of a round that called tools is answered, in order, by its place in the round (never by its id), with its own id and
   * name as it came:
   * - garbled — a tool not offered, an input null or one the tool's schema refuses (`fitsSchema`), or any call of a round
   *   cut at its limit (its input may be cut) — is not run: `UNUSABLE`, or which fields it left out (`refusedInput`); the reply's second marks the tools unusable;
   * - a repeat (`LoopGuard`) is answered `REPEATED`, a call over its tool's count `OVER_CAP`, neither run;
   * - anything else runs through the port (`runTool`), its output cut (`cutResult`) to `resultMaxWeight` and, past `LEAST_RESULT`, to
   *   what the model's context has left for the rounds (`room`: what the plan's limit, `ToolRun.limit`, leaves beside the planned
   *   input, the tools' definitions and the last call's line, at the plan's ratio — the tools' text, definitions, steps and
   *   results alike, times `TOOL_TEXT_FACTOR` — and what providers add around the definitions — at least the room the
   *   plan kept for results).
   * While a tool runs the reply's status says its kind (`AgentPort.activity`, from `ToolRun.kinds`, once per change), and
   * nothing as soon as the model is called again; the counts, the messages found and the search words of the calls that
   * ran and answered go with the posted reply (messages/lookups.ts `LookedUp`).
   * Then the port holds what the next call can cost (`extend`; its bound: the call's text, the tools and every step at
   * their bytes, as admission holds a call, and what providers add around tool definitions, `TOOL_PREAMBLE_TOKENS`). The
   * tool phase ends — the next call is the last: the same tools and steps,
   * `toolChoice` `none`, the system text with the reason (`FINAL_LINES`) — after `maxRounds` such rounds, a call made a third time, the
   * second garbled call, once the steps have filled the room, or when `extend` says "final"; a tool call that comes in
   * the last round is not run, and no call follows. An upstream that refused the tools (the first round): they are marked
   * unusable, and that round's text is the answer. A later round the upstream refuses (400 or 422: something in the
   * rounds it will not take) is followed, once, by the ordinary call — no tools, no rounds, its cost held first — whose
   * answer is the reply's. `extend` saying "stop" — the run no longer running here; money never says it — ends the reply
   * with what it wrote, as cut (nothing written: `ENDED_ELSEWHERE`). A stop, the reply's time (`runTimeoutMs` in all; each call and tool also within
   * `AGENT_RUN_TIMEOUT_MS`) and the service closing are honoured between events, between tool calls and between rounds,
   * and end it as they end a reply of one call. Text and reasoning stream as they come, a later round's after a
   * paragraph break. A card alone with words finishes the reply there. Otherwise the first visible preface is posted at once — before
   * its tools run — as the reply's acknowledgement (`acknowledge`; one per reply, the first; none before a look into the guide alone, nor when an earlier
   * attempt's stands, `ToolRun.acknowledged`), and the answer is what the
   * reply says after it; a later round's text before its calls is part of the answer. A last round that finishes with no words adds
   * nothing to a preface after which the last thing done was a change: the preface is the answer (`conclude`, `ahead`). Any other is
   * asked once more, by the last call above (`FINAL_LINES.silent`), for what it has to say. One settlement: the rounds' summed usage, or with any round unreported the sum, per round, of its
   * reported usage, or of its estimate when it reported none (the conversation's, plus the tools and the steps it carried,
   * at the model's ratio — no tools for a round whose upstream refused them; what it wrote, its calls included); a round
   * that failed counts only the usage its upstream reported. Who pays for a round is decided as it ends (`Round.free`), and once more
   * for the one whose picture or file was still being made when the reply was cut. Only counts and outcome classes are logged.
   */
  async function toolReply(run: RunTicket, prepared: Prepared, bounds: ToolRun, shutdown: AbortSignal, start: number, retried: boolean, sends?: SendBudget): Promise<void> {
    const limits = opts.tools ?? DEFAULT_TOOLS;
    /**
     * The reply's time. A model that cannot be thinking: `runTimeoutMs` in all, each call also within a call's time. A
     * model that may think (`patient`): no clock on its calls but the far ceiling, counted from here over the whole reply;
     * `deadline` then bounds its tools' time alone — the time each call took is given back to it.
     */
    const patient = mayThink(prepared.call);
    let deadline = start + limits.runTimeoutMs;
    const ceiling = start + ceilingMs;
    const timeUp = (): boolean => Date.now() >= deadline || (patient && Date.now() >= ceiling);
    const tools = [...prepared.tools];
    // The ordinary call, made once after a later round its upstream refused: no tools, so the text for going without
    // them (`ModelCall.systemWithoutTools`) when the call has one.
    // It asks for no cache: without the tools in front nothing of it was written by the calls before it, and none comes after it.
    const { systemWithoutTools, cachePrefix, ...withTools } = prepared.call;
    const ordinary: Omit<ModelCall, "signal"> = systemWithoutTools === undefined ? withTools : { ...withTools, system: systemWithoutTools };
    const offered = new Map(tools.map((t) => [t.name, t]));
    const toolsText = JSON.stringify(tools);
    // Every text the call sends, an earlier reply's replayed calls and results included, as the plan weighs them
    // (`partText`): what each hold below counts at its bytes.
    const texts = prepared.call.messages.flatMap((m) => m.parts.flatMap((p) => partText(p) ?? []));
    /** What the tools' text — definitions, steps, results — is planned at: the plan's ratio times `TOOL_TEXT_FACTOR`. */
    const toolRatio = bounds.planRatio * TOOL_TEXT_FACTOR;
    const room = bounds.limit - bounds.planned - estimateTokens(toolsText, toolRatio) - finalLineTokens(bounds.planRatio) - TOOL_PREAMBLE_TOKENS;
    // A file call is the same call whatever form of its file's number it gives (refs.ts `fileNumber`): `f1`, `〔f1〕`; a web
    // search the same whatever spacing, width or case its query has (tools/web/text.ts `queryForm`).
    const same = (c: ToolCall): unknown => {
      const input = c.input as Record<string, unknown> | null;
      const kind = Object.hasOwn(bounds.kinds, c.name) ? bounds.kinds[c.name] : undefined;
      if (kind === "web" && input !== null && typeof input === "object" && typeof input.query === "string") return { ...input, query: queryForm(input.query) };
      return kind === "file" && input !== null && typeof input === "object" && typeof input.file === "string" ? { ...input, file: fileNumber(input.file) } : c.input;
    };
    const guard = new LoopGuard({ maxRounds: limits.maxRounds, perTool: bounds.perTool, same });
    // No token-shaped string is streamed, as the stored reply keeps none (its citations are beside its text); a reply
    // offered the web search holds its `〔w1〕` too.
    const web = Object.values(bounds.kinds).includes("web");
    const out = new ReplyStream((delta) => port.emit(run, delta), undefined, web ? "web" : true, notesIn(prepared.call.messages));
    const meter = new Meter();
    const steps: Array<{ assistant: unknown; results: ToolResult[] }> = [];
    /** Each step's calls as they were answered (`ToolTrace`), step for step. */
    const traces: ToolTrace[][] = [];
    /** Each step's file characters given (`ToolOutcome.credit`, `creditAfterCut`), step for step; the first `credited` steps' were told to the port. */
    const pages: FileCredit[][] = [];
    let credited = 0;
    /** The calls of the steps the request that wrote the answer carried: set only when that round finished. */
    let trace: readonly ToolTrace[] = [];
    let stepsTokens = 0;
    /**
     * What a round's own turn takes of the room: its JSON as the tools' text is planned, but what its vendor attached to it
     * (`providerOptions`: sealed reasoning, signatures) never more than the output the vendor reported for the round. A thinking round
     * carries kilobytes of sealed letters for a hundred tokens. With no output reported, or none, by its letters.
     */
    const ownTurnTokens = (finished: Finished): number => {
      let attached = "";
      const said = JSON.stringify(finished.assistant, (key, value: unknown) => {
        if (key !== "providerOptions") return value;
        attached += JSON.stringify(value);
        return undefined;
      });
      const sealed = estimateTokens(attached, toolRatio);
      return estimateTokens(said, toolRatio) + Math.min(sealed, finished.usage?.outputTokens || sealed);
    };
    /** What results may still take past the room, so that each says at least what its call came to (`LEAST_RESULT`). */
    const spare = Math.floor((bounds.contextTokens - prepared.call.maxOutputTokens) * CONTEXT_HEADROOM * LEAST_RESULTS_SHARE);
    // The correction belongs to just the next request, and only once in the run. The result of a tool that
    // really ran (even a refusal) stands: a copied label must never order the same work a second time.
    let correction: { step: number; system: string; first: Round; text: string; reasoning: string } | null = null;
    const invoked = new Set<string>();
    const tally = { rounds: 0, calls: 0, ran: 0, repeats: 0, over: 0, garbled: 0, failed: 0, plain: false };
    const diagnostics = prepared.diagnostics?.record;
    let forced: keyof typeof FINAL_LINES | null = null;
    let cardOffered = false;
    let cardRefused = false;
    /** The upstream refused a later round: the reply is asked for once more as one without tools (`prepared.call`). */
    let plain = false;
    /** A round so far was answered with the earlier replies' replayed tool use reaching the model (`Answered`, ruling i). */
    let replayed = false;
    let unusable = false;
    /** `toolsWorked` was told of this reply. */
    let worked = false;
    /** The reply's acknowledgement was posted, or an earlier attempt's stands (`ToolRun.acknowledged`): no later round's text is. */
    let acknowledged = bounds.acknowledged === true;
    /**
     * The words of the one this attempt posted, and whether the last thing its tools did was to change something (`ToolOutcome.changed`):
     * both, and they can be the answer. A lookup or a failure after the change has something to tell that they do not say.
     */
    let ahead: Ahead | null = null;
    let changed = false;
    /**
     * A tool call stored something the reply's post delivers by itself (`ToolOutcome.carries`): it is posted however it ends — or, only
     * the owner's note of a picture not made (`"note"`), when it ends with no words.
     */
    let carrying: boolean | "note" = false;
    /** What a call's outcome says the reply now carries (`ToolOutcome.carries`): a picture over the owner's note, never the reverse. */
    const carry = (outcome: ToolOutcome): void => {
      if (outcome.carries === true) carrying = true;
      else if (outcome.carries === "note" && carrying === false) carrying = "note";
    };
    /** The tool whose picture or file was not made yet when the reply was cut (`MAKING`): its round is free if that never arrived. */
    let unmade: string | null = null;
    /** A drawing may still commit after a stop or timeout has cut off its answer. */
    const abandoned: Array<{ tool: string; settled: Promise<ToolOutcome | null> }> = [];
    /** What the tools that ran looked up, for the reply's message. */
    const looked = new LookedUp();
    /**
     * What the reply's status says now: the kind of the tool that is running, or nothing — or the result of a
     * drawing. That stays until the reply ends or another tool's kind replaces it (the reader keeps its place).
     */
    let shown: Activity | null = null;
    // A drawing can span several model calls. A check can ask for new words, and a call already
    // abandoned can still store its picture while the model goes on. Count the calls still able to
    // do that, including one running now: the last failure decides, but any picture wins at once.
    let drawing = 0;
    let rewriting = false;
    let watching = true;
    const drawn = (outcome: ToolOutcome | null): void => {
      // A missing receipt leaves this drawing pending until the port checks what committed.
      if (outcome === null && bounds.settlePicture) return;
      drawing--;
      if (!watching || shown === "picture") return;
      rewriting = outcome?.carries !== true && (rewriting || outcome?.retryDrawing === true);
      if (outcome?.carries !== true && (drawing > 0 || rewriting)) return;
      shown = outcome?.carries === true ? "picture" : "picture_failed";
      port.activity(run, shown);
    };
    const quiet = (): void => {
      if (shown === null || shown === "image" || shown === "picture" || shown === "picture_failed") return;
      shown = null;
      port.activity(run, null);
    };
    /** The status says `status` from now on, once per change (a drawing's stays until it ends); undefined changes nothing. */
    const show = (status: Activity | undefined): void => {
      if (status === undefined || status === shown || shown === "image") return;
      shown = status;
      port.activity(run, status);
    };
    /** What ends the reply now, between two rounds or two tool calls. */
    const interrupted = (): Interruption | null =>
      shutdown.aborted ? "shutdown" : port.shouldStop(run) ? "stop" : timeUp() ? "timeout" : null;
    /** The port's word on the next call, whose input is held at `nextInput`; failing to get it is our trouble (`BUSY`). */
    const extend = async (nextInput: number, draft?: "redraft"): Promise<"ok" | "final" | "stop" | "busy"> => {
      try {
        return await port.extend(run, meter.usage(), meter.estimated(), nextInput + bounds.fixedTokens, draft);
      } catch (err) {
        log.error({ err, runId: run.id }, "agent run: could not hold what its next call can cost; it ends with what it wrote");
        return "busy";
      }
    };
    /** What a call with every step so far can cost at most: the last call's bound, whichever call is next. */
    const lastCallTokens = (): number =>
      holdTokens([withFinalLine(prepared.call.system, LONGEST_FINAL_LINE), ...texts, toolsText, JSON.stringify(steps)], bounds.contextTokens, prepared.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS;
    let ending: { last: Pick<Round, "finished" | "failure" | "why" | "status"> & { ceiling?: boolean }; noAnswer?: RunEnd };
    const atCeiling = (): boolean => patient && Date.now() >= ceiling;
    /**
     * ONE fact about the reply as a whole, set once and never reset (port.ts `passingEnding`): it has produced something —
     * text or thinking received in any round, its acknowledgement posted, a tool round completed.
     */
    let progress = false;

    // This extra round can contribute only a card. Keep its words and reasoning out of
    // the stream and preserve the original finish even if the extra call fails.
    const repairCard = async (text: string) => {
      const name = OFFER_CHOICES;
      const spec = offered.get(name);
      if (!spec || interrupted()) return;
      const prompt = `刚才的回复还没发出，原话会保留，请只调用 ${name} 把对话中供对方选择的答案做成按钮。`;
      const definitions = JSON.stringify([spec]);
      if (bounds.planned + estimateTokens(text + prompt, bounds.planRatio) + estimateTokens(definitions, toolRatio) + TOOL_PREAMBLE_TOKENS > bounds.limit) return;
      // This is the last spend. Waiting for another hold could block the post behind the account lock.
      const said = { text: "", reasoning: "" };
      const calledAt = Date.now();
      const until = patient ? ceiling : Math.min(calledAt + opts.runTimeoutMs, deadline);
      const again = await call(run, {
        ...prepared.call, tools: [spec], sends: { left: 1 },
        ...(patient ? {} : { toolChoice: "required" as const }),
        messages: [...prepared.call.messages, { role: "assistant", parts: [{ type: "text", text }] },
          { role: "user", parts: [{ type: "text", text: prompt }] }],
      }, (kind, delta) => { said[kind] += delta; }, shutdown, until - calledAt, prepared.diagnostics);
      if (patient) deadline += Date.now() - calledAt;
      deadline = Math.min(deadline, until);
      const { finished } = again;
      // One that never finished adds nothing to what the reply costs, a stopped one neither: the person has their answer. What its
      // vendor reported is the site's. Only a completed answer can need an estimate.
      if (!finished) return meter.count({ ...again, why: null, free: true }, 0, 0);
      const sent = finished.toolsRefused || again.omitted ? "" : definitions;
      const input = prepared.inputChars + estimateTokens(sent + text + prompt, bounds.ratio);
      const calls = finished.toolCalls.length ? estimateTokens(JSON.stringify(finished.toolCalls)) : 0;
      meter.count(again, input, estimateTokens(said.text) + estimateTokens(said.reasoning) + calls);
      if (finished.truncated || finished.toolsRefused || again.omitted || again.failure || again.why || interrupted()) return;
      const card = finished.toolCalls[0];
      if (!card || finished.toolCalls.length !== 1 || card.name !== name || !fitsSchema(card.input, spec.parameters) || guard.admit(card) !== "run") return;
      tally.calls++;
      tally.rounds++;
      if (diagnostics) diagnostics.tool_rounds = tally.rounds;
      const { outcome } = await runTool(run, card, shutdown, deadline);
      if ((outcome?.output as { state?: string } | null)?.state !== "offered" || interrupted()) return;
      tally.ran++;
      trace = [...trace, { name, input: card.input, outcome: "ok", round: tally.rounds, terminal: true }];
      if (!worked && !unusable) void toolsWorked(run);
    };

    for (;;) {
      const now = interrupted();
      if (now !== null) {
        ending = { last: { finished: null, failure: null, why: now, ceiling: now === "timeout" && atCeiling() } };
        break;
      }
      // The model is called again: no tool is running.
      quiet();
      const redraft = !plain && correction?.step === steps.length ? correction : null;
      const request: Omit<ModelCall, "signal"> = plain
        ? ordinary
        : {
            ...prepared.call,
            ...(redraft ? { system: redraft.system } : {}),
            ...(forced !== null ? { system: withFinalLine(prepared.call.system, FINAL_LINES[forced]), toolChoice: "none" as const } : {}),
            // The line is in this request alone and stands before the history: no other request sends those turns behind it again.
            ...(cachePrefix && (redraft || forced !== null) ? { cachePrefix: { ...cachePrefix, turns: 0 } } : {}),
            tools,
            ...(steps.length > 0 ? { steps: [...steps] } : {}),
            // The first round of a call made again in place of a refused one goes on with its sends; every later round has its own.
            ...(sends && steps.length === 0 && redraft === null && forced === null ? { sends } : {}),
          };
      // How many steps this request carries: the plain call none.
      const carried = plain ? 0 : steps.length;
      const said = { text: "", reasoning: "" };
      const gap = { text: gapAfter(out.text), reasoning: gapAfter(out.reasoning) };
      const calledAt = Date.now();
      const round = await call(
        run,
        request,
        (kind, delta) => {
          if (gap[kind] !== "") out.add(kind, gap[kind]);
          gap[kind] = "";
          said[kind] += delta;
          out.add(kind, delta);
        },
        shutdown,
        Math.max(0, patient ? ceiling - Date.now() : Math.min(opts.runTimeoutMs, deadline - Date.now())),
        prepared.diagnostics,
        !retried && correction === null && !plain && steps.length === 0 ? prepared : undefined,
        plain ? undefined : (tool, input) => show(bounds.statusOf?.(tool, input)),
      );
      if (!plain && correction === null && steps.length === 0) {
        if (round.finished && !round.failure && !round.why) prepared.rememberWindow?.();
        if (!retried && (round.inputTooLong || round.recordingRefused) && (await retryPlan(run, prepared, round, shutdown, start, patient ? Math.min(ceiling, deadline) : deadline))) return;
      }
      if (patient) deadline += Date.now() - calledAt;
      const { finished } = round;
      // A stop can still win after the hold, even inside call(). Count only what actually opened, once per worker
      // call: the gateway can make attempts of its own. A plain retry of a refused final carries no tool choice.
      if (diagnostics && round.opened) {
        if (plain) diagnostics.plain_fallback = true;
        // (The record keeps why tool use was ended. A silent reply had ended it by itself: only the log line below has that.)
        else if (forced !== null && forced !== "silent") diagnostics.forced_final = forced;
      }
      if (round.said) progress = true;
      // The steps this request carried reached the model, which answered (it finished, or said something before it was stopped): the
      // file characters given in them are credited now (`AgentPort.credit`) — never on a failed or refused round, never by the
      // plain call (no steps), never for a step no call carried.
      if (!plain && carried > credited && round.failure === null && (finished !== null || round.said)) {
        const given = pages.slice(credited, carried).flat();
        credited = carried;
        if (given.length > 0) port.credit?.(run, given);
      }
      // A round answered with the earlier replies' replayed tool use as the request carried it: not the plain call (it sends none),
      // not one the gateway made again without it (`lowered`), not one whose upstream refused the tools (answered without them).
      if (round.opened && (round.said || finished !== null) && !plain && round.lowered !== true && finished?.toolsRefused !== true) replayed = true;
      // Only the hold and the plan need the longest line. When usage is missing count exactly the
      // suffix sent with this request, including its paragraph break only if there was one.
      const input = plain
        ? prepared.inputChars
        : prepared.inputChars + estimateTokens(toolsText + (steps.length > 0 ? JSON.stringify(steps) : "") + request.system.slice(prepared.call.system.length), bounds.ratio);
      // A round whose upstream refused the tools was answered without them: its input is the conversation's alone.
      const refused = finished?.toolsRefused === true && forced === null;
      const calls = finished !== null && finished.toolCalls.length > 0 ? estimateTokens(JSON.stringify(finished.toolCalls)) : 0;
      // A failed round counts only what its upstream reported, even if we still have an answer to post.
      meter.count(round, refused ? prepared.inputChars : input, estimateTokens(said.text) + estimateTokens(said.reasoning) + calls);
      // A correction can improve an answer, but a refusal or a broken stream must not cost the owner the
      // answer already written. Only that very call can fall back: after a tool ran, the first draft would
      // precede its result. Keep the original finish and the steps it saw, discard any half of the new draft,
      // and let the ordinary post replace what was streamed. A stop, a time limit and shutdown stand as usual.
      if (redraft && round.why === null && (round.failure !== null || finished === null) && hasVisibleText(out.words(redraft.text))) {
        out.restart();
        out.text = redraft.text;
        out.reasoning = redraft.reasoning;
        ending = { last: redraft.first };
        trace = traces.slice(0, carried).flat();
        break;
      }
      if (round.failure !== null) {
        // A later round the upstream refused (400, 422, or as content: something in the rounds it will not take, which nothing of ours
        // can mend): once, the reply is asked for as one that offers no tools, from the conversation alone, its cost held first.
        // Not a refusal of the model on its interface (`model_refused`, design §7): no request of it would be served.
        if (steps.length > 0 && !plain && (round.failure === "content_refused" || (round.failure === "provider_unavailable" && (round.status === 400 || round.status === 422)))) {
          const next = await extend(holdTokens([ordinary.system, ...texts], bounds.contextTokens, prepared.call.maxOutputTokens));
          if (next === "stop" || next === "busy") {
            ending = noNextCall(next);
            break;
          }
          plain = true;
          tally.plain = true;
          continue;
        }
        ending = { last: round };
        break;
      }
      if (finished === null) {
        // Interrupted (stop, time, close: what it wrote counts), or cut off by the upstream (failed: nothing does).
        // (The only clock on a call of a model that may think is the ceiling.)
        ending = { last: { ...round, ceiling: round.why === "timeout" && patient } };
        break;
      }
      if (refused) {
        // Its upstream refused the tools: this round's text is the answer, and nothing more is called.
        await toolsUnusable(run, "refused");
        ending = { last: round };
        break;
      }
      // An answer; or the last round, whose tool calls are not run. Its request carried `carried` steps: their calls are
      // what the answer was written with (harness design §3).
      // Correct the evidence of a missing delivery, never guess from the person's request or from the Agent's
      // prose. Do it here, after metering the discarded draft and before ending the tool phase: the same steps,
      // offers, deadlines, money and loop guard still apply. There is no new tool round until a call is made.
      // A forced last call, a provider without tools or too little room for the correction simply keeps the words
      // (conclude). Never resend the draft as an example and never start the whole run over on a length refusal.
      if (!bounds.following && !plain && forced === null && !finished.truncated && finished.toolCalls.length === 0 && correction === null) {
        const fact = missingDelivery(cleanModelText(said.text), (name) => offered.has(name) && !invoked.has(name));
        if (fact !== null && estimateTokens(`\n\n${fact}`, bounds.planRatio) <= room - stepsTokens + finalLineTokens(bounds.planRatio)) {
          const system = withFinalLine(prepared.call.system, fact);
          const next = holdTokens([system, ...texts, toolsText, ...(steps.length ? [JSON.stringify(steps)] : [])], bounds.contextTokens, prepared.call.maxOutputTokens);
          if (await extend(next + TOOL_PREAMBLE_TOKENS, "redraft") === "ok") {
            correction = { step: steps.length, system, first: round, text: cleanModelText(out.text), reasoning: cleanModelText(out.reasoning) };
            // An acknowledgement's message takes the place of what the owner has already seen. Here no
            // message is posted. Drop the unsent pieces and tell the same sockets, in order with the
            // pieces already sent, to forget this draft before any of the next one reaches them.
            out.restart();
            port.emit(run, { reset: true });
            continue;
          }
        }
      }
      // The tools ran, and the round that should have told what came of it finished with no words. Nothing was said that could stand as
      // the answer (words before a lookup, or before something that failed, only announce it): it is asked once more, with no tools, its cost held first as every call's is. (A picture speaks for itself; a
      // follow-up owes its reader no second message.)
      if (forced === null && !plain && !finished.truncated && finished.toolCalls.length === 0 && tally.ran > 0 && !(ahead !== null && changed) && !bounds.following &&
        carrying === false && !invoked.has(GENERATE_IMAGE) && !hasVisibleText(out.words())) {
        const next = await extend(lastCallTokens());
        if (next === "stop" || next === "busy") {
          ending = noNextCall(next);
          break;
        }
        forced = "silent";
        continue;
      }
      if (forced !== null || plain || finished.toolCalls.length === 0) {
        ending = { last: round };
        trace = traces.slice(0, carried).flat();
        // One repair per ending, including a redraft that itself offered to do something. A refused,
        // omitted or forced tool set is no offer, and a draft with a copied label has its own remedy.
        if (!plain && forced === null && !finished.truncated && !round.omitted && round.why === null &&
          correction === null && interrupted() === null && hasVisibleText(out.words(said.text))) {
          bounds.checkEnding?.([...invoked]);
          if (bounds.checkCard && !invoked.size && !cardOffered && !deliveryClaims(out.text).claimed) {
            const check = bounds.checkCard(out.words(), shutdown, patient ? Math.min(deadline, ceiling) : deadline);
            const repair = await check.catch(() => null);
            // Even a failed tool or transport must not turn a completed reply into a failed run.
            if (repair) await repairCard(repair).catch(() => {});
            if (port.shouldStop(run)) ending = { last: { finished: null, failure: null, why: "stop" } };
          }
        }
        break;
      }
      // Keep the words provisional until we know whether the card can go with them.
      const cardRound = !bounds.following && finished.toolCalls.some(c => isCard(c.name));
      const endsWithCard = cardRound && finished.toolCalls.length === 1 &&
        hasVisibleText(out.words(said.text));
      // Work follows: what the reply said before it, when it shows anything, is posted at once as its acknowledgement —
      // one per reply — and the answer is what it says after it.
      // The announcement already did this for a follow-up. A model can still speak before
      // calling the tool. Discard that preface on every such round, including from the live
      // draft, or it would be joined to the answer and posted there a second time.
      if (bounds.following) {
        if (out.text || out.reasoning) {
          out.restart();
          port.emit(run, { reset: true });
        }
      } else if (!acknowledged && hasVisibleText(out.words()) && finished.toolCalls.every((c) => c.name === APP_GUIDE)) {
        // The guide answers at once, so nobody is told to wait for it: said all the same, it was a message of its own that announced
        // nothing (「Let me check the app guide」 to a Chinese question, 4 of 8 on one model, 2026-12-25). What it thought stays the reply's.
        const thought = out.reasoning;
        out.restart();
        port.emit(run, { reset: true });
        if (thought !== "") out.add("reasoning", thought);
      } else if (!cardRound && !cardOffered && !acknowledged && hasVisibleText(out.words())) {
        ahead = await acknowledge(run, out, replayed ? {} : { replayed });
        acknowledged = ahead !== null;
      }
      if (acknowledged) progress = true;

      guard.roundDone();
      tally.rounds++;
      if (diagnostics) diagnostics.tool_rounds = tally.rounds;
      const results: ToolResult[] = [];
      const roundTrace: ToolTrace[] = [];
      const roundPages: FileCredit[] = [];
      const ownTurn = ownTurnTokens(finished) + estimateTokens(JSON.stringify({ assistant: null, results: [] }), toolRatio);
      let left = room - stepsTokens - ownTurn;
      let cut: Interruption | null = null;
      for (const toolCall of finished.toolCalls) {
        cut = interrupted();
        if (cut !== null) break;
        tally.calls++;
        const spec = toolCall.input === null ? undefined : offered.get(toolCall.name);
        let output: unknown;
        /** The call as its trace keeps it when it ran and answered with something usable; else it was refused. */
        let traced: ToolTrace | null = null;
        /** It changed something. Null: a call already answered, asked again, which leaves things as they were. */
        let changes: boolean | null = false;
        if (finished.truncated || spec === undefined || !fitsSchema(toolCall.input, spec.parameters, spec.asWritten)) {
          tally.garbled++;
          output = { error: finished.truncated || spec === undefined ? UNUSABLE : refusedInput(toolCall.input, spec.parameters, spec.asWritten) };
        } else {
          const counted = guard.admit(toolCall);
          // A tool that answers its own repeats is handed them (`ToolRun.repeatsToTool`); its count still holds.
          const admitted = counted === "repeat" && bounds.repeatsToTool?.includes(toolCall.name) === true ? "run" : counted;
          if (admitted === "repeat") {
            tally.repeats++;
            changes = null;
            output = { note: REPEATED };
          } else if (admitted === "over") {
            tally.over++;
            output = { note: OVER_CAP };
          } else {
            // The status says what this tool does while it runs (its kind from the offer — or, for a tool whose work depends on what
            // it is asked, `statusOf`), once per change; a tool with neither shows nothing.
            const kind = Object.hasOwn(bounds.kinds, toolCall.name) ? bounds.kinds[toolCall.name] : undefined;
            const status = kind ?? bounds.statusOf?.(toolCall.name, JSON.stringify(toolCall.input));
            if (status === undefined) quiet();
            else show(status);
            if (kind === "image") {
              if (diagnostics) diagnostics.drawing = "invoked";
              drawing++;
              rewriting = false;
            }
            invoked.add(toolCall.name);
            if (diagnostics?.promise.followed_up) diagnostics.promise.acted = true;
            const ran = await runTool(run, toolCall, shutdown, patient ? Math.min(deadline, ceiling) : deadline, kind === "image", { usage: meter.usage(), estimated: meter.estimated() });
            if (ran.abandoned) {
              // Observe settlement now. Waiting for the final join below could leave a failed
              // drawing spinning for all the time the next model call takes to answer.
              const settled = ran.abandoned.then((outcome) => {
                drawn(outcome);
                return outcome;
              });
              abandoned.push({ tool: toolCall.name, settled });
            } else if (kind === "image") drawn(ran.outcome);
            if (ran.interrupted !== null) {
              cut = ran.interrupted;
              break;
            }
            if (ran.outcome === null) {
              tally.failed++;
              output = { error: UNUSABLE };
            } else {
              carry(ran.outcome);
              const madeCard = isCard(toolCall.name) && (ran.outcome.output as { state?: string } | null)?.state === "offered";
              // (The service's own card, for whom an errand is for, is one that is offered as well.)
              if (madeCard || ran.outcome.buttons) cardOffered = true;
              const framing = estimateTokens(JSON.stringify({ id: toolCall.id, name: toolCall.name, output: "" }), toolRatio);
              try {
                const fits = (tokens: number): number => weightWithin(Math.max(0, tokens - framing), toolRatio);
                output = cutResult(ran.outcome.output, Math.min(limits.resultMaxWeight, Math.max(fits(left), Math.min(LEAST_RESULT, fits(left + spare)))));
                // A file page is credited for the characters the model is given of it: all of it sent whole, what came through a cut
                // to fit, nothing when none did (`creditAfterCut`; T4 part 4, item A).
                const given = ran.outcome.credit === undefined ? null : creditAfterCut(ran.outcome.credit, ran.outcome.output, output);
                if (given !== null) roundPages.push(given);
                // It ran and answered with something usable: what it looked up is the reply's. Its own refusal is not.
                if (!isRefusal(ran.outcome.output)) {
                  changes = ran.outcome.changed === true;
                  looked.ran(kind, ran.outcome);
                  traced = {
                    name: toolCall.name,
                    round: tally.rounds,
                    outcome: "ok",
                    // A note asking which picture was meant and a success from an earlier call both count as usable.
                    // Neither sent this description. Only the drawing tool knows which input actually passed its checks.
                    // An already open poll or a second offer never made the card that will be posted.
                    input: toolCall.name === GENERATE_IMAGE ? ran.outcome.drawing : isCard(toolCall.name) && !madeCard ? undefined : toolCall.input,
                    ...(madeCard && endsWithCard ? { terminal: true } : {}),
                    ...(kind === "search" ? { found: ran.outcome.found?.length ?? 0, ...(ran.outcome.lookedTo === undefined ? {} : { lookedTo: ran.outcome.lookedTo }) } : {}),
                    ...(kind === "web" ? { pages: pagesOf(ran.outcome.output), excerpts: excerptsOf(ran.outcome.output) } : {}),
                  };
                }
                // Counted as run only once its answer is the model's: a call is run or failed, never both.
                tally.ran++;
              } catch {
                // Not JSON (a port's bug): nothing of it goes to the model.
                tally.failed++;
                output = { error: UNUSABLE };
              }
            }
          }
        }
        if (changes !== null) changed = changes;
        if (changes === true) guard.acted(toolCall);
        // Count the same usable result as the trace. An error, something the loop answered
        // itself, or a call that threw never got one. This is independent of whether the model
        // will finish another round or the conversation keeps traces at all.
        if (traced && bounds.following) await bounds.following.result(changes === true);
        const result: ToolResult = { id: toolCall.id, name: toolCall.name, output };
        results.push(result);
        // Refused (the tool's refusal, the loop's note, garbled, failed): the sentence it got, never its input.
        roundTrace.push(traced ?? { name: toolCall.name, round: tally.rounds, outcome: "refused", said: sentenceOf(output) });
        left -= estimateTokens(JSON.stringify(result), toolRatio);
      }
      if (cut !== null) {
        // (By our time limit, as for any round it cuts: only when no text or thinking had come of it.)
        if (cut === "stop" || !round.said) unmade = finished.toolCalls.slice(results.length).find((c) => MAKING.has(c.name))?.name ?? null;
        ending = { last: { finished: null, failure: null, why: cut, ceiling: cut === "timeout" && atCeiling() } };
        break;
      }
      const step = { assistant: finished.assistant, results };
      steps.push(step);
      traces.push(roundTrace);
      pages.push(roundPages);
      // A tool round has completed: the reply has done something.
      progress = true;
      stepsTokens += ownTurn + estimateTokens(JSON.stringify(results), toolRatio);
      if (tally.garbled >= 2 && !unusable) {
        unusable = true;
        await toolsUnusable(run, "garbled");
      }
      // A call ran, and nothing says the model cannot use them: the port hears of it, once a reply.
      if (tally.ran > 0 && !worked && !unusable) {
        worked = true;
        await toolsWorked(run);
      }

      if (cardRound && !cardOffered) {
        cardRefused = true;
        ending = { last: round };
        break;
      }
      // A mixed choice and lookup still gets its acknowledgement once
      // the choice was accepted. A poll can still be refused at posting.
      if (cardRound && !endsWithCard && !finished.toolCalls.some(c => c.name === "start_poll") &&
          !acknowledged && hasVisibleText(out.words())) {
        ahead = await acknowledge(run, out, replayed ? {} : { replayed });
        acknowledged = ahead !== null;
      }
      if (endsWithCard) {
        // The card is part of the answer itself. No further model request carries this final step.
        trace = traces.flat();
        const why = interrupted();
        ending = { last: why === null ? round : { finished: null, failure: null, why, ceiling: why === "timeout" && atCeiling() } };
        break;
      }

      // What the next call can cost, held before it is made: its text, the tools and every step at their bytes, what
      // providers add around tool definitions, its images and PDFs at their constants, and its whole output. The last
      // call's line is in it whichever call is next: the port may answer "ok" and the call still be the last (the caps
      // and the room below), so one bound is held, the last call's. When no further call can be made, what the reply
      // wrote stands, as cut.
      const next = await extend(lastCallTokens());
      if (next === "stop" || next === "busy") {
        ending = noNextCall(next);
        break;
      }
      // The first test that ends tool use, in the same short-circuit order. This is only a decision so far.
      forced = next === "final" ? "spend" : guard.exhausted() ? "rounds" : guard.mustEnd() ? "repeat" : unusable ? "malformed" : stepsTokens >= room ? "room" : null;
    }

    // There may be no reply time left. Give every abandoned drawing the same deadline,
    // then ask the port what actually committed, even if the call failed or never answered.
    const settleBy = Date.now() + IMAGE_SETTLE_MS;
    for (const late of abandoned) {
      const outcome = await settledBefore(late.settled, settleBy);
      if (outcome === UNSETTLED) {
        log.warn({ runId: run.id, tool: late.tool, metric: "tool_left_unsettled" }, "agent run: a picture call did not answer within the grace");
        continue;
      }
      if (outcome !== null) {
        carry(outcome);
        if (bounds.following && !isRefusal(outcome.output)) await bounds.following.result(outcome.changed === true);
      }
    }
    // Nothing settling after the grace may publish into a run that has ended. If the model
    // stopped at a request to rewrite, only now do we know there will be no further attempt.
    watching = false;
    if (invoked.has(GENERATE_IMAGE) && bounds.settlePicture && ending.last.why !== "shutdown") {
      try {
        carrying = await bounds.settlePicture(ending.last.why === "stop");
      } catch (err) {
        // Recovery checks the same record under the run's locks. Finishing blind could discard it.
        log.warn({ runId: run.id, failure: err instanceof Error ? err.name : typeof err }, "agent run: could not check its picture before posting");
        out.discard();
        return release(run, true);
      }
      if (shown === "image") port.activity(run, carrying === true ? "picture" : "picture_failed");
    } else if (rewriting && drawing === 0) port.activity(run, "picture_failed");
    // (A picture can have been stored all the same, and is then in the reply; a file cut off never is.)
    if (unmade !== null && !(unmade === GENERATE_IMAGE && carrying === true)) meter.forgiveLast();
    quiet();
    log.info({ metric: "tool_rounds", runId: run.id, ...tally, final: forced !== null, silent: forced === "silent", room, taken: stepsTokens, planned: bounds.planned, limit: bounds.limit }, "agent run: its tool rounds");
    const settle = () => {
      const estimate = meter.estimated();
      return conclude(run, out, { ...ending.last, progress }, meter.usage(), estimate, estimate, ending.noAnswer, looked.fields(), trace, replayed ? {} : { replayed }, carrying, changed ? ahead : null);
    };
    if (!cardRefused) {
      if (ending.noAnswer === undefined && (await withOwnWords(run, prepared, ordinary, out, ending.last, meter, shutdown))) progress = true;
      try {
        return await settle();
      } catch (err) {
        // A poll can still lose permission under the posting lock. The transaction
        // rolled back and the port dropped the card before asking for new words.
        if (!(err instanceof CardRefused)) throw err;
      }
    }
    // One final call, with the refusal and no further tool work. Never fall
    // back to the discarded success draft, even if the last call cannot run.
    out.restart();
    port.emit(run, { reset: true });
    const reason = "卡片未发出。请如实说明，不能说已经发出。";
    const system = withFinalLine(prepared.call.system, reason);
    // If the transaction refused an earlier offer, its provisional result
    // is no longer true. Preserve all unrelated calls and their results.
    const corrected = cardRefused ? steps : steps.map(step => ({
      ...step,
      results: step.results.map(r => isCard(r.name) ? { ...r, output: { error: reason } } : r),
    }));
    const stepText = JSON.stringify(corrected);
    const next = await extend(holdTokens([system, ...texts, toolsText, stepText], bounds.contextTokens, prepared.call.maxOutputTokens) + TOOL_PREAMBLE_TOKENS);
    if (next === "stop" || next === "busy") {
      ending = noNextCall(next);
      return settle();
    }
    const last = await call(run, { ...prepared.call, system, tools, steps: corrected, toolChoice: "none" },
      (kind, delta) => out.add(kind, delta), shutdown,
      Math.max(0, patient ? ceiling - Date.now() : Math.min(opts.runTimeoutMs, deadline - Date.now())), prepared.diagnostics);
    const input = prepared.inputChars + estimateTokens(toolsText + stepText + system.slice(prepared.call.system.length), bounds.ratio);
    meter.count(last, input, out.outputChars());
    if (last.failure === null && (last.finished || last.said)) {
      const given = pages.slice(credited).flat();
      if (given.length) port.credit?.(run, given);
    }
    trace = traces.flat().filter(c => !isCard(c.name));
    ending = { last: { ...last, ceiling: last.why === "timeout" && patient } };
    return settle();
  }

  function track(run: RunTicket): Promise<void> {
    const running = execute(run).catch((err: unknown) => log.error({ err, runId: run.id }, "agent run failed"));
    inFlight.add(running);
    void running.then(() => {
      inFlight.delete(running);
      wake(); // the reply for what waited behind it, or a reply that waited for a free place
    });
    return running;
  }

  function wake(): void {
    if (!opts.background || !started || closing) return;
    if (holds > 0) {
      wokenWhileHeld = true;
      return;
    }
    if (pumping) {
      again = true;
      return;
    }
    const pump = (async () => {
      try {
        do {
          again = false;
          while (!closing && holds === 0 && inFlight.size < maxRunsInFlight) {
            const run = await port.claimNext();
            if (!run) break;
            void track(run);
          }
        } while (again && !closing);
      } catch (err) {
        log.error({ err }, "agent worker: could not claim a reply; trying again shortly");
      }
    })();
    // Cleared once the pump has ended, never before it is set: a pump with every place taken ends without awaiting
    // anything, and a `finally` inside it would run before this assignment and leave the worker stuck for good. A
    // wake-up that came after the pump's last look is answered by a new one.
    pumping = pump.finally(() => {
      pumping = null;
      if (again) wake();
    });
  }

  return {
    start() {
      if (started || closing) return;
      started = true;
      if (!opts.background) return;
      timer = setInterval(wake, POLL_MS);
      timer.unref();
      wake();
    },
    wake,
    isWorking: (runId) => shutdowns.has(runId),
    async runOnce() {
      if (closing) return false;
      const run = await port.claimNext();
      if (!run) return false;
      await track(run);
      return true;
    },
    async drain() {
      let n = 0;
      while (await this.runOnce()) n++;
      return n;
    },
    async idle() {
      do {
        while (pumping || inFlight.size > 0) await Promise.allSettled([pumping, ...inFlight]);
        await port.idleChecks?.();
      } while (pumping || inFlight.size > 0);
    },
    hold() {
      holds++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds--;
        if (holds === 0 && wokenWhileHeld) {
          wokenWhileHeld = false;
          wake();
        }
      };
    },
    stop() {
      stopping ??= (async () => {
        closing = true;
        if (timer) clearInterval(timer);
        for (const shutdown of shutdowns.values()) shutdown.abort(new Error("the service is closing"));
        const ended = (async () => {
          await pumping;
          await Promise.all([...inFlight]);
          await port.idleChecks?.();
        })();
        if (!(await within(ended, SHUTDOWN_GRACE_MS))) {
          log.warn(
            { runIds: [...shutdowns.keys()] },
            `agent worker: replies not ended within ${SHUTDOWN_GRACE_MS} ms of the stop; they stay running until the stale-run sweep or the next start releases them`,
          );
        }
      })();
      return stopping;
    },
  };
}
