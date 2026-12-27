import { randomUUID } from "node:crypto";
import { refusedAudio, type AudioOmission } from "./audio.ts";
import { createAnthropic, type AnthropicLanguageModelOptions } from "@ai-sdk/anthropic";
import { createGoogle, type GoogleLanguageModelOptions } from "@ai-sdk/google";
import { createOpenAI, type OpenAILanguageModelChatOptions, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import {
  APICallError,
  jsonSchema,
  streamText,
  tool,
  type AssistantModelMessage,
  type FilePart,
  type JSONSchema7,
  type JSONValue,
  type LanguageModel,
  type LanguageModelUsage,
  type ModelMessage,
  type TextPart,
  type TextStreamPart,
  type ToolResultPart,
  type ToolSet,
} from "ai";
import type { Protocol, ReasoningLevel } from "../config.ts";
import { CALL_ATTACHMENT_MAX_BYTES } from "../attachments/limits.ts";
import { AppError } from "../errors.ts";
import { hasVisibleText } from "../schemas.ts";
import { addressNotAllowed, guardedFetch } from "../providers/guard.ts";
import { keyMaySend } from "../providers/interfaces.ts";
import { createProviderProbe, failureOf, PROBE_GUARD, ProviderCallError, type ProviderCallCode } from "../providers/probe.ts";
import type { Slots } from "../slots.ts";
import { ChatReasoningTap, ThinkTags } from "./chat-reasoning.ts";

/**
 * The model gateway: the one place the service talks to a language model. Every call goes out through the address
 * guard (`guardedFetch`), whoever's model it is (a site model or a person's provider), over one of four protocols,
 * through the Vercel AI SDK's provider packages (`streamText`; no hosted gateway, no telemetry).
 */

export type { ReasoningLevel } from "../config.ts";

export type Part =
  | { type: "audio"; mime: string; data: Uint8Array; label: string; windowTokens: number; billableTokens: number }
  // Dated card facts regain their question and labels if the matching call is lowered. `whenNoTools`: what it is in a request that sends
  // no tools (a file's label then names no tool to open it with: agents/runtime/context.ts `namePart`). `note`: the service put it beside
  // somebody's words (agents/runtime/beside.ts); never sent, only read by the guard on the answer. `asSystem`: the last words of a call,
  // which are the system's own: what a model with a place for those is given in place of `text` (`lastSystemWords`).
  | { type: "text"; text: string; whenLowered?: string; whenNoTools?: string; note?: true; asSystem?: string }
  | { type: "image"; mime: string; data: Uint8Array }
  // `pages`: what it is counted by (metering/prices.ts `pdfTokens`), where they could be told; never sent. `instead`: the line that is
  // sent in its place once the upstream refused a request that carried it (`withoutPdfs`).
  | { type: "file"; mime: "application/pdf"; name: string; data: Uint8Array; pages?: number; instead?: string };

/**
 * A tool call an earlier reply of this conversation made, returned in its history (README "Agents and runs", Earlier tool
 * use in history): never one of this answer's rounds (those are `steps`). `id`: what pairs it with its result, 22 hex
 * digits; on the wire it is in the protocol's style (`call_…`, `toolu_01…`: `replayWireId`). Only in an assistant turn.
 */
export interface ReplayCall {
  type: "tool-call";
  id: string;
  name: string;
  input: unknown;
}

/** What stands for that call's result (its placeholder, JSON): only in a `tool` turn, right after its call's turn. */
export interface ReplayResult {
  type: "tool-result";
  id: string;
  name: string;
  output: unknown;
  /** A delivered attachment remains part of the conversation when the provider refuses old calls. Its number
   * must still be usable, but a fact about the post must never become something the assistant said. */
  whenLowered?: string;
}

/** One part of a turn: a user's or an assistant's (`Part`), an earlier call (assistant turns), its result (`tool` turns). */
export type TurnPart = Part | ReplayCall | ReplayResult;

/** A tool the model may call: its name, what it is for, and its input as a JSON Schema (an object's). */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /**
   * Keys the tool takes whatever they hold, or left out though required, and answers for itself (never sent to a model): what is wrong
   * in one is a fact it tells, where anywhere else it is a call that cannot run (agents/runtime/loop.ts `fitsSchema`).
   */
  asWritten?: readonly string[];
}

/**
 * A tool call the model made. What the gateway guarantees, and nothing more:
 * - `name` is one of the tools the call offered when `input` is not null; otherwise it is arbitrary — a tool not
 *   offered, possibly empty.
 * - `input` is the call's arguments parsed as JSON and never checked against the tool's schema: `{}` for empty
 *   arguments; null when they were not JSON, when the name is not an offered tool, or when they were JSON `null`.
 * - `id` is the protocol's (Gemini's own when it sends one, else made up by the SDK); on Responses and Anthropic it is
 *   as the upstream sent it, so it may be empty or repeat within a round; on no protocol is it unique across rounds.
 * - Only `finish.truncated` says a round was cut: a call cut short may have `input` null, or `{}` when it was cut before
 *   its first argument.
 * - The gateway bounds no sizes: not a call's name, id or input, nor how many calls a round makes (only the 8 MiB a
 *   stream may have), nor what a call sends (`tools`, `steps`, results).
 */
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

/**
 * The text a call's arguments were written in, where the provider streamed it as the model wrote it (OpenAI's chat and responses,
 * Anthropic): what `input` was parsed from, its numbers as written (`input` holds them as doubles, which lose what a double cannot
 * hold: `999999999.00000001` parses as 999999999). Absent where the provider hands the arguments already parsed (Gemini sends a JSON
 * object, its numbers doubles before we see them) or did not stream them. Kept beside the call, never as one of its fields, so that
 * nothing that stores or copies a call carries it.
 */
const argumentTexts = new WeakMap<ToolCall, string>();
export const argumentText = (call: ToolCall): string | undefined => argumentTexts.get(call);
/** (Tests' gateways: a call's argument text, as a provider that streams it gives one.) */
export const withArgumentText = (call: ToolCall, text: string): ToolCall => {
  argumentTexts.set(call, text);
  return call;
};
/** Whether `text` parses to what `input` is. */
function sameJson(text: string, input: unknown): boolean {
  try {
    return JSON.stringify(JSON.parse(text)) === JSON.stringify(input);
  } catch {
    return false;
  }
}
/** The protocols whose streamed argument deltas are the model's own text. */
const STREAMS_ARGUMENT_TEXT: ReadonlySet<Protocol> = new Set(["openai_chat", "openai_responses", "anthropic"]);

/** What a tool call gave, for the next round: the call's id and name, and its output (JSON-serialisable). */
export interface ToolResult {
  id: string;
  name: string;
  output: unknown;
}

export interface ModelCall {
  protocol: Protocol;
  /** Used as the SDK provider's `baseURL` as it is: each protocol appends its own path (README, "Calling a model"). */
  baseUrl: string;
  apiKey: string;
  /**
   * A provider model's call: the origins its saved key was entered for (design 2026-12-04 §2, §12). Every request of the call is
   * held to them on its final url as it is dispatched (providers/interfaces.ts `keyMaySend`): one on another origin is refused
   * `address_not_allowed` and nothing is sent. (No redirect is ever followed: providers/guard.ts.) A site model's call carries its
   * address's origin (models/resolve.ts `siteKeyOrigins`). Absent (a call made without one: a key test, a script): not held to any.
   */
  keyOrigins?: readonly string[];
  model: string;
  /** Empty: no system text is sent. */
  system: string;
  /**
   * With `tools`: the system text to send in place of `system` whenever they are not sent — an upstream that refused
   * them is asked again without them, or left without them as one that refused before — so that an answer written with
   * no tools is never told it has some. Absent: `system` either way. Without tools it changes nothing.
   */
  systemWithoutTools?: string;
  /**
   * Where what the next reply sends again ends, only on a deployment that caches prompts (`REPLY.promptCache`): the length of the
   * part of `system` and of `systemWithoutTools` that stays (UTF-16, measured as the text was composed), and how many of
   * `messages` are finished history (0: none of them will be sent again behind the same text, as in a room whose labels carry a
   * fresh mark). Read for Anthropic alone, the one protocol that caches only what it is told to. Absent: the request is exactly a
   * call's without it.
   */
  cachePrefix?: { system: number; withoutTools?: number; turns: number };
  /**
   * The conversation, oldest first. An earlier reply's tool use may return in it (the replay: `ReplayCall` parts in an
   * assistant turn, then a `tool` turn of their `ReplayResult`s). An answer ending in a card puts its text with
   * that call. Otherwise the reply's text follows the results in the next assistant turn. The
   * replay is sent in the protocol's own form only when the tools are sent and offer every tool it calls; otherwise it
   * is lowered — its calls and results left out and the assistant turns they split joined again — which is exactly the
   * request the same conversation made without a replay. A call with no replay is sent as it always was.
   */
  /** A retry without audio must carry through to this reply's later rounds and its coverage. */
  onAudioOmitted?: (reason: AudioOmission) => void;
  /**
   * The same for its PDFs: the upstream refused a request that carried them, and it is made again with a line in each one's place.
   * `seen`: an earlier round of this answer carried them and was answered.
   */
  onPdfsOmitted?: (seen: boolean) => void;
  /**
   * Told when a request of the call that asked for a thinking level answers without it: the upstream refused that level (now,
   * or within the hour: `Refusals`), so the model thought as it does by default. What the reply's line then names.
   */
  onEffortLeftOut?: () => void;
  /** Told once a request of the call answered (`answered`): what a fallback before it may then remember (agents/port-impl.ts). */
  onAnswered?: () => void;
  /**
   * Told what the vendor said a request used as it began (Anthropic's `message_start`: its input, with what was read from the cache
   * and written to it). A call that is stopped, or fails, never reaches the finish that reports its usage: this is then all that is
   * known of it. Never told of a protocol, or a relay, that says nothing until the end.
   */
  onBegun?: (usage: ModelUsage) => void;
  /**
   * The sends left for this call over every fallback (`MAX_SENDS` in all): a call made again in place of a refused one — on
   * Chat after Responses refused a recording, at a smaller window — is given the same object. Absent: a fresh one.
   */
  sends?: SendBudget;
  /** The vendor began a request that carried the recordings: the only one its bill can hold them in. Once per such request. */
  onAudioSent?: () => void;
  messages: Array<{ role: "user" | "assistant" | "tool"; parts: TurnPart[] }>;
  reasoning: ReasoningLevel;
  /** Sent as it is: the reply's limit and, at a level, its thinking allowance (src/models/resolve.ts `outputLimit`). */
  maxOutputTokens: number;
  /**
   * Chat Completions only: the upstream thinks unless told not to and takes the common switch for it, `thinking:
   * {type: "disabled"}` at `none`, `{type: "enabled"}` at any other level. Absent or false: not sent.
   */
  thinkingSwitch?: boolean;
  /**
   * Chat Completions only: the model's own lab takes off as a value of its effort, so `none` is said as `reasoning_effort: "none"` in place
   * of the switch, which such an upstream may ignore without a word and think at its default level. Absent or false: as `thinkingSwitch` says.
   */
  offByEffort?: boolean;
  /**
   * The model is marked as one that may think (models/resolve.ts: a provider model's `reasoning`, a site model that
   * lists a level or takes the switch). Such a model may think whatever level it is asked for — some cannot switch it
   * off — so its calls may be silent for long at every level (`mayThink`). Absent or false: not marked.
   */
  thinks?: boolean;
  /**
   * A model of the site that at `none` cannot be thinking: it never does, or it is told off in a way its own lab takes
   * (models/resolve.ts `quickAtNone`). The first byte of its answer is then waited for `FIRST_BYTE_MS`. Never a person's own provider:
   * a slow machine at home is theirs to have.
   */
  quickAtNone?: true;
  /**
   * Who the upstream is (`site:<id>`, `provider:<id>@<baseUrl>`: a provider whose address changed is another): an
   * optional field it refused is remembered under it, in this process, and left out of its later calls. Absent:
   * nothing is remembered.
   */
  upstreamId?: string;

  /**
   * The worker can rebuild this first request at a smaller window. Only then may a refusal of
   * the input end the call before lowering a replay. A fixed window gets the same second
   * attempt it always did: leaving the replay out may itself make the conversation fit.
   */
  resizeOnRefusal?: true;
  /** This first request took a recording away from Chat. The worker still has its admission
   * and can build Chat's own request if Responses refuses before the reply starts. */
  returnToChat?: true;
  /**
   * The tools the model may call in this round (none is run here: the caller runs them and sends their results in the
   * next call's `steps`). Absent or empty: the request is exactly a call's without tools. On a call without `steps`, an
   * upstream that refuses them is asked once more without them, and once that one answered its later calls without `steps`
   * leave them out for an hour in this process (`ROUTE_MEMORY_MS`, `OptionalField` `tools`); a call with `steps` always sends them.
   */
  tools?: ToolSpec[];
  /**
   * With `tools`: whether the model may call one (`auto`) or must answer without (`none`: the tools are still sent, in
   * the protocol's way of saying none may be called — a last round, whose `steps` an upstream may refuse without the
   * tools' definitions). A card repair can require a call. Absent: as `auto`. Without tools: nothing is sent.
   */
  toolChoice?: "auto" | "none" | "required";
  /**
   * The rounds of this answer so far, oldest first, sent after `messages`: each round's assistant turn as its finish
   * gave it (`assistant`, passed back untouched), then its tool calls' results.
   */
  steps?: Array<{ assistant: unknown; results: ToolResult[] }>;
  /** Bounds the call: aborting it ends the stream at once and closes the upstream connection. */
  signal: AbortSignal;
}

/** How much of a call's input `tool_input` carries at most, in UTF-16 units: enough for its name and its first key. */
export const TOOL_INPUT_HEAD = 512;

/**
 * What one round used. `inputTokens` is all of its input on every protocol, what came from a cache and what was written to
 * one included (the adapter adds them up on Anthropic, whose own count leaves them out): the two other counts are parts of it, never
 * to be added to it. Each is absent when the upstream did not report it.
 */
export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

export type ModelEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  /**
   * A tool call being written: its tool, and the first `TOOL_INPUT_HEAD` characters of its input so far (empty at its start), each
   * time they grow. Only for what the reply's status says meanwhile (runtime/worker.ts, `ToolRun.statusOf`): the call itself is the
   * `tool_call` that follows, never this. A provider's own tool is none of ours.
   */
  | { type: "tool_input"; name: string; input: string }
  /**
   * The upstream refused (400 or 422, before anything came back) a request that sent an earlier reply's tool use in its
   * own form: it is asked once more with that replay lowered (`ModelCall.messages`), and that request gets every handling
   * a call gets. Only counted (the worker's metric `replay_lowered`); nothing is remembered of it.
   */
  | { type: "replay_lowered" }
  | {
      type: "finish";
      usage: ModelUsage | null;
      truncated: boolean;
      /** The round's tool calls, in order: [] when the model answered. */
      toolCalls: ToolCall[];
      /**
       * The round's assistant turn, for the next call's `steps`: opaque to the caller, JSON (it survives a JSON round
       * trip). What it carries is what the protocol needs back (thinking signatures, encrypted reasoning, Chat
       * Completions' `reasoning_content`).
       */
      assistant: unknown;
      /**
       * The call offered tools and they were not sent: the upstream refused them — this round was asked once more
       * without them, or they were left out because that upstream refused them before.
       */
      toolsRefused?: true;
    };

export interface ModelGateway {
  /**
   * One round of the answer: `text` / `reasoning` deltas and a `tool_call` for each tool call the model makes, then
   * exactly one `finish` (reasoning tokens are part of `outputTokens`; `usage` is null when the upstream reported none,
   * and is this round's alone; `truncated` when the model stopped for length; `toolCalls` and `assistant` for the next
   * round). A failure is a thrown `ModelError` — also an answer cut off at the output limit before any text or tool
   * call, having only thought (`thinking_exhausted`, carrying the reported usage). When `call.signal` aborts, the
   * iterator stops at once by throwing `call.signal.reason`. Where known, tell the caller once whether the first
   * attempt is sending tools. A remembered refusal can leave them out even on a stream that never finishes.
   */
  stream(call: ModelCall, opening?: (tools: boolean) => void): AsyncIterable<ModelEvent>;
  /** The provider's model list (the provider probe's `GET {baseUrl}/models`); a failure is a thrown `ModelError`. */
  listModels(p: Pick<ModelCall, "protocol" | "baseUrl" | "apiKey">): Promise<string[]>;
}

/**
 * The codes a model call fails with: those of a provider call (the address guard's, the provider's refusal, the rest),
 * `thinking_exhausted`: the model stopped at its output limit having only thought — no answer, though reasoning came or
 * reasoning tokens were reported; and `model_refused`: the provider will not serve this model on the interface it was
 * called through (`refusalOf`). A reply may retry it only on a different model before any progress. `content_refused`: the provider
 * will not take what was sent; `answer_refused`: it held back what the model wrote (`contentRefusal`).
 */
export type ModelErrorCode = ProviderCallCode | "thinking_exhausted" | "model_refused" | "content_refused" | "answer_refused";

/**
 * THE rule of a model call that failed for a reason that clears by itself (a transient failure): the provider could not
 * be reached or did not answer properly (`provider_unavailable`) with its 5xx, 408 (timeout) or 429 (too many requests) —
 * the statuses the standard retry policies retry — or with no status at all (a network failure, a timeout, a stream cut
 * short). Any other 4xx (a request it refuses, a model or address gone), a refused key, a refused address and a model
 * that thought its whole limit away are not. Read by the rolling summary's backoff (agents/summary/job.ts `isTransient`)
 * and by the automatic retry of a reply (agents/runs.ts `transientFailure`).
 */
export function passingFailure(code: string, upstreamStatus: number | undefined): boolean {
  if (code !== "provider_unavailable") return false;
  const s = upstreamStatus;
  return s === undefined || s >= 500 || s === 408 || s === 429;
}

/** One fixed sentence per code: nothing the upstream said is ever kept. */
const MESSAGES: Readonly<Record<ModelErrorCode, string>> = {
  provider_rejected: "The model provider refused the API key.",
  provider_unpaid: "The account at the model provider is out of money.",
  provider_unavailable: "The model provider could not be reached or did not answer properly.",
  address_not_allowed: "The model provider's address is not allowed.",
  thinking_exhausted: "The model used its whole output limit thinking and gave no answer.",
  model_refused: "The model provider does not serve this model on the interface it was called through.",
  content_refused: "The model provider does not accept the content it was sent.",
  answer_refused: "The model provider held back the answer.",
};

/**
 * A failed model call: the code, for the log only the upstream's HTTP status (when it answered with an error status),
 * and the usage the upstream reported for it, when it did (`thinking_exhausted`: what the call is charged). It never
 * carries the upstream's body, headers or a cause. As an `AppError` it answers 502 (400 for `address_not_allowed`) if it
 * reaches a route.
 */
export class ModelError extends AppError {
  declare readonly code: ModelErrorCode;

  constructor(
    code: ModelErrorCode,
    readonly upstreamStatus?: number,
    readonly usage?: ModelUsage,
    readonly retryAfter?: { seconds: number } | { until: number },
  ) {
    super(code === "address_not_allowed" ? 400 : 502, code);
    this.name = "ModelError";
    this.message = MESSAGES[code];
  }
}

/** A first request refused before any event. Only this distinction survives, never the provider's words. */
export class InputTooLong extends ModelError {
  constructor(status: number) {
    super("provider_unavailable", status);
  }
}

/** Only a refusal of the model itself retires its proof of a reply here. A rejected field or
 * missing endpoint still tells the worker where not to send the next recording. */
export class RecordingRefused extends ModelError {
  constructor(status: number, model = false) {
    super(model ? "model_refused" : "provider_unavailable", status);
  }
}

type ProviderOptions = NonNullable<Parameters<typeof streamText>[0]["providerOptions"]>;
type StreamPart = TextStreamPart<ToolSet>;

const openaiChat = (effort: "low" | "medium" | "high" | "xhigh" | "max") => ({
  openai: { reasoningEffort: effort, forceReasoning: true } satisfies OpenAILanguageModelChatOptions,
});
const openaiResponses = (effort: "low" | "medium" | "high" | "xhigh" | "max") => ({
  openai: { reasoningEffort: effort, reasoningSummary: "auto", forceReasoning: true } satisfies OpenAILanguageModelResponsesOptions,
});
const anthropicEffort = (effort: "low" | "medium" | "high" | "xhigh" | "max") => ({
  anthropic: { thinking: { type: "adaptive", display: "summarized" }, effort } satisfies AnthropicLanguageModelOptions,
});
const geminiLevel = (thinkingLevel: "low" | "medium" | "high" | "xhigh") => ({
  google: { thinkingConfig: { thinkingLevel, includeThoughts: true } } satisfies GoogleLanguageModelOptions,
});

/**
 * How each reasoning level is asked for, per protocol: the SDK provider options sent with the call (on the wire:
 * README, "Calling a model"). Gemini has no `max` thinking level and gets `xhigh`. At `none`, Anthropic
 * takes its disabled switch and Gemini has no such switch. OpenAI's two interfaces need to know the
 * model too: Chat gets its switch in chatFetch and Responses its explicit off in responsesFetch. Models
 * that do not reason can refuse even the presence of an effort. A positive level marks the model as one
 * that reasons (`forceReasoning`), so the effort is sent whatever the model is called.
 */
export const REASONING_PARAMS: Readonly<Record<Protocol, Readonly<Record<ReasoningLevel, ProviderOptions>>>> = {
  openai_chat: {
    none: {},
    low: openaiChat("low"),
    medium: openaiChat("medium"),
    high: openaiChat("high"),
    xhigh: openaiChat("xhigh"),
    max: openaiChat("max"),
  },
  openai_responses: {
    none: {},
    low: openaiResponses("low"),
    medium: openaiResponses("medium"),
    high: openaiResponses("high"),
    xhigh: openaiResponses("xhigh"),
    max: openaiResponses("max"),
  },
  anthropic: {
    none: { anthropic: { thinking: { type: "disabled" } } satisfies AnthropicLanguageModelOptions },
    low: anthropicEffort("low"),
    medium: anthropicEffort("medium"),
    high: anthropicEffort("high"),
    xhigh: anthropicEffort("xhigh"),
    max: anthropicEffort("max"),
  },
  gemini: {
    none: {},
    low: geminiLevel("low"),
    medium: geminiLevel("medium"),
    high: geminiLevel("high"),
    xhigh: geminiLevel("xhigh"),
    max: geminiLevel("xhigh"),
  },
};

/**
 * Provider options every call of a protocol carries besides its reasoning: a Responses call asks OpenAI not to keep
 * the response (`store: false`; nothing here ever refers to an earlier response).
 */
const PROTOCOL_OPTIONS: Readonly<Record<Protocol, ProviderOptions>> = {
  openai_chat: {},
  openai_responses: { openai: { store: false } satisfies OpenAILanguageModelResponsesOptions },
  anthropic: {},
  gemini: {},
};

/**
 * What a call may send that an upstream may not know, besides `REASONING_PARAMS`: `thinking`, the thinking switch of
 * a Chat Completions call with `thinkingSwitch` (body field `thinking: {type: "disabled"}` at `none`, `{type:
 * "enabled"}` at any other level, next to the level's `reasoning_effort`); `summary`, the reasoning summary a
 * Responses call asks for at any level but `none` (`reasoning.summary: "auto"`); `tools`, the tool definitions of a
 * call with `tools` (and the protocol's choice field the SDK sends with them). An upstream that refuses one — a 400 or
 * 422 whose body names it — is asked once more without it, and once that is answered its later calls leave it out
 * (`Refusals`). Tools are never taken for refused on a call with `steps` (an earlier round of the same answer was sent
 * them: such a call always sends them, and a 400 to it is the call's failure), nor by a body that speaks of the
 * request's length (leaving the tools out may only have made it fit); a remembered refusal of them is forgotten after an
 * hour, as every other (`ROUTE_MEMORY_MS`).
 */
export type OptionalField = "effort" | "thinking" | "summary" | "tools";
/**
 * How a refusal names each field: what a 400's or 422's body is looked through for (its first `REFUSAL_CHARS`). Tools
 * are named as such ("tools", "tool_choice", "tool_use", "tool_calls") by most, "function calling" by some (Gemini),
 * by the request's field alone by Gemini-compatible proxies (`toolConfig`, `functionDeclarations`), in Chinese by
 * relays ("工具", "函数调用", "函數調用").
 */
const NAMES: Readonly<Record<OptionalField, RegExp>> = {
  effort: /\breasoning[ ._-]?effort\b|\boutput_config\.effort\b|\bthinking[ ._-]?level\b/i,
  thinking: /thinking/i,
  summary: /summary/i,
  tools: /\btools?\b|tool_(?:use|choice|calls?)|function.?call|tool_?config|function_?declarations|工具|函数调用|函數調用/i,
};
/**
 * A body that speaks of the request's length: never a refusal of tools, whatever else it names. Only the context's
 * length, window, limit or size counts: a refusal that merely says "context" (a relay echoing the request) is one.
 */
const TOO_LONG = /context.{0,20}(?:length|window|limit|size)|too long|maximum.{0,40}tokens|token limit|上下文|超出.{0,10}长度/i;
const REFUSAL_CHARS = 4096;
/**
 * TOO_LONG can keep a refusal from being blamed on tools, but even an invalid output limit can match it.
 * Sending a second request needs positive evidence about the INPUT. Read only the error's own short
 * message or code, never an echoed request, and keep the same bound as the field checks.
 */
const OVERFLOW_CODES = new Set(["context_length_exceeded", "context_window_exceeded", "input_too_long", "prompt_too_long"]);
// A provider can give just the status again, or wrap any bad request in the same error type.
// Only then can its words decide. A more specific cause wins even when the words look exactly
// like a length refusal. Read the assertion at the start of the message, never a field's value
// quoted by a validator or a passage repeated by a content filter.
const REQUEST_ERRORS = new Set(["error", "invalid_request_error", "invalid_request", "bad_request"]);
const INPUT_LENGTH = [
  /^(?:(?:the|your) )?(?:input|prompt)(?: length)? (?:is )?too long(?:[.:!]|$)/i,
  /^(?:(?:the|your) )?input token count (?:exceeds|exceeded) the maximum number of tokens allowed(?:[.:!]|$)/i,
  /^(?:(?:the|your) )?input exceeds the context window(?: of this model)?(?:[.:!]|$)/i,
  /^(?:输入内容|输入文本|提示词)过长(?:[。！：，.:!]|$)/,
];

function inputRefusal(err: unknown): number | null {
  const answer = apiFailure(err);
  const status = answer?.statusCode;
  if (status !== 400 && status !== 422 && status !== 413) return null;
  const raw = (answer?.responseBody ?? "").slice(0, REFUSAL_CHARS);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    // A cut-off JSON object may contain quoted input anywhere. Treat only plain text as the message.
    if (/^\s*[<{\[]/.test(raw)) return null;
    body = raw;
  }
  const parsed = record(body);
  const error = record(parsed?.error);
  const causes = [error?.code, parsed?.code, error?.type, parsed?.type].flatMap((v) =>
    typeof v === "number" || typeof v === "string" ? [String(v).trim()] : [],
  ).filter((v) => v !== "" && v !== String(status) && !REQUEST_ERRORS.has(v));
  if (causes.length > 0) return causes.every((v) => OVERFLOW_CODES.has(v)) ? status : null;
  const message = [error?.message, parsed?.message, parsed?.error, body].find((m): m is string => typeof m === "string")?.trim();
  return message !== undefined && INPUT_LENGTH.some((phrase) => phrase.test(message)) ? status : null;
}

/** Upstreams whose refusals are remembered at most; the one used longest ago is forgotten first. */
export const MAX_REMEMBERED_UPSTREAMS = 1000;
/** How long cache hints a route refused are left out (`PromptCaches`, 6 hours). A refused field, tools included, is kept `ROUTE_MEMORY_MS`. */
export const TOOLS_REFUSAL_TTL_MS = 6 * 60 * 60 * 1000;
/**
 * How long anything else learned from an upstream's answer is kept, in this process only: a level, the thinking switch or the
 * summary it refused (a request with it was refused and the same request without it answered), and a model seen to take the off
 * value. Nothing of it is written anywhere: an error's words may have had another cause.
 */
export const ROUTE_MEMORY_MS = 60 * 60 * 1000;
/** A call is sent at most this many times, whatever made it ask again: a hint, a recording, a replay, a field, another interface. */
export const MAX_SENDS = 3;
/** What is left of a call's `MAX_SENDS`, shared by every request made for it. */
export interface SendBudget {
  left: number;
}

/** A Chat Completions call that says off as a value of the effort (`ModelCall.offByEffort`). */
const saysChatOff = (call: ModelCall): boolean => call.protocol === "openai_chat" && call.reasoning === "none" && call.offByEffort === true;

/** The optional fields the call sends, given what its upstream refused (`left`: left out). */
function optionalFields(call: ModelCall, left: ReadonlySet<OptionalField>): OptionalField[] {
  const fields: OptionalField[] = [];
  // A relay can call the disabled switch "reasoning effort none" even though that is not the spelling
  // on our wire. Responses takes the value itself on a reasoning model. At a positive level Chat may send
  // both fields: dropping the effort leaves the switch alone, and conversely.
  const chatOff = saysChatOff(call);
  const chatSwitch = call.protocol === "openai_chat" && call.thinkingSwitch === true && !chatOff && !left.has("thinking");
  const responsesOff = call.protocol === "openai_responses" && call.thinks === true;
  if (!left.has("effort") && (call.reasoning !== "none" || chatSwitch || chatOff || responsesOff || call.protocol === "anthropic")) fields.push("effort");
  if (chatSwitch && (call.reasoning !== "none" || !left.has("effort"))) fields.push("thinking");
  if (call.protocol === "openai_responses" && call.reasoning !== "none" && !left.has("summary")) fields.push("summary");
  if (offersTools(call) && (laterRound(call) || !left.has("tools"))) fields.push("tools");
  return fields;
}

const offersTools = (call: ModelCall): boolean => (call.tools?.length ?? 0) > 0;
/** A call with `steps`: a later round of an answer whose earlier rounds this upstream was sent the tools for. */
const laterRound = (call: ModelCall): boolean => (call.steps?.length ?? 0) > 0;

/**
 * What upstreams refused, by `ModelCall.upstreamId`, in this process: at most `MAX_REMEMBERED_UPSTREAMS` of them, each
 * field with when it was refused, each forgotten `ROUTE_MEMORY_MS` after it (`now`: the clock).
 */
export class Refusals {
  private readonly byUpstream = new Map<string, Map<OptionalField, number>>();
  /** When a model was last seen to take the off value on Responses, by route and level (`streamCall`'s `effortId`). */
  private readonly offTaken = new Map<string, number>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  of(upstreamId: string | undefined): Set<OptionalField> {
    const refused = upstreamId === undefined ? undefined : this.byUpstream.get(upstreamId);
    if (upstreamId === undefined || refused === undefined) return new Set();
    for (const [field, at] of refused) {
      if (this.now() - at >= ROUTE_MEMORY_MS) refused.delete(field);
    }
    this.byUpstream.delete(upstreamId);
    if (refused.size > 0) this.byUpstream.set(upstreamId, refused); // used now: forgotten last
    return new Set(refused.keys());
  }

  /** The model took the off value here within the hour: a refusal that names nothing is not blamed on it. */
  tookOff(id: string | undefined): boolean {
    const at = id === undefined ? undefined : this.offTaken.get(id);
    return at !== undefined && this.now() - at < ROUTE_MEMORY_MS;
  }

  /** A request carrying the off value answered (`answered`). */
  takeOff(id: string | undefined): void {
    if (id === undefined) return;
    this.offTaken.delete(id);
    this.offTaken.set(id, this.now());
    if (this.offTaken.size > MAX_REMEMBERED_UPSTREAMS) this.offTaken.delete(this.offTaken.keys().next().value!);
  }

  add(upstreamId: string | undefined, field: OptionalField): void {
    if (upstreamId === undefined) return;
    const refused = this.byUpstream.get(upstreamId) ?? new Map<OptionalField, number>();
    refused.set(field, this.now());
    this.byUpstream.delete(upstreamId);
    this.byUpstream.set(upstreamId, refused);
    if (this.byUpstream.size > MAX_REMEMBERED_UPSTREAMS) this.byUpstream.delete(this.byUpstream.keys().next().value!);
  }
}

/**
 * Whether each model takes cache hints, by upstream, interface and model (one key can lead to several models), in this process. A
 * hint is an optimisation: what is learned here decides only whether to send hints, and whether a failure can be their fault. A
 * refusal is forgotten as one of the tools is, so that one bad answer of a relay does not switch caching off until the next deploy.
 * Whether each takes a system turn after a person's (`lastSystemWords`) is kept in another of these.
 */
export class PromptCaches {
  private readonly known = new Map<string, { takes: boolean; at: number }>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  takes(key: string | undefined): boolean {
    return key !== undefined && this.known.get(key)?.takes === true;
  }

  refuses(key: string | undefined): boolean {
    const found = key === undefined ? undefined : this.known.get(key);
    return found?.takes === false && this.now() - found.at < TOOLS_REFUSAL_TTL_MS;
  }

  learned(key: string | undefined, takes: boolean): void {
    if (key === undefined) return;
    this.known.delete(key);
    this.known.set(key, { takes, at: this.now() });
    if (this.known.size > MAX_REMEMBERED_UPSTREAMS) this.known.delete(this.known.keys().next().value!);
  }
}

/** Answers that say the upstream is busy or slow, whatever was asked: the same question in another form would only add to it. */
const BUSY_STATUS: ReadonlySet<number> = new Set([408, 429, 503, 529]);
/**
 * Words about caching: Anthropic's field (`cache_control`), prompt caching, caching, a cache. Never the HTTP header
 * `Cache-Control`, which an error page of any proxy may print.
 */
const SPEAKS_OF_CACHING = /cache[_ ]?control|prompt[_ -]?cach|\bcach(?:e|ed|ing)\b(?!-control)/i;

/**
 * What a hinted request that failed before the vendor began says of its hints (`hintsAt`). `refused`: the hints were turned down — a
 * refusal (4xx) whose words speak of caching, or such words on a route that never took hints, in whatever status a relay wraps them —
 * so they go off for that model at once and the request is made once more without them; the model is never blamed for it. `maybe`: a
 * route that never took hints refused the request (4xx, but a key's refusal) in words of its own, which may be about the second system
 * block, so it is asked once more without them, and they go off only if that one is answered. Anything else (null) is the request's or the upstream's:
 * nothing is asked again, which keeps a failing upstream at the requests it gets today (the service tries a reply again by itself after
 * a 5xx, and each of those tries stays one request), and a route that has answered hints keeps them.
 */
function hintsAt(err: unknown, known: boolean): "refused" | "maybe" | null {
  const { status, words } = saidBy(err);
  if (typeof status === "number" && BUSY_STATUS.has(status)) return null;
  const refusal = typeof status === "number" && status >= 400 && status < 500;
  if (typeof words === "string" && SPEAKS_OF_CACHING.test(words.slice(0, REFUSAL_CHARS)) && (refusal || !known)) return "refused";
  return refusal && !known && !OWN_MEANING.has(status) ? "maybe" : null;
}

/** An upstream's failure: its status and its words. An `error` event of a stream it had accepted is an object of the adapter's own, with
 * the status its type stands for. */
function saidBy(err: unknown): { status: unknown; words: unknown } {
  const answer = apiFailure(err), event = record(err);
  return { status: answer?.statusCode ?? event?.statusCode, words: answer?.responseBody ?? event?.message };
}

/**
 * Whether a request that failed before the vendor began may have failed for its system turn (`lastSystemWords`), whatever it says: relays
 * name such a refusal in as many ways as there are, or not at all, and some wrap it in a 500. Not where the status or the words have a
 * meaning of their own that a turn less would not change. A model known (`known`) to take one is doubted for a refusal alone.
 */
function mayBeSystemTurn(err: unknown, known: boolean): boolean {
  const { status, words } = saidBy(err);
  if (typeof status !== "number" || OWN_MEANING.has(status) || (typeof words === "string" && TOO_LONG.test(words.slice(0, REFUSAL_CHARS)))) return false;
  return (status >= 400 && status < 500) || (!known && (status === 500 || status === 502));
}

function apiFailure(err: unknown): APICallError | undefined {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e != null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (APICallError.isInstance(e)) return e;
  }
  return undefined;
}

/**
 * Whether `err` is the upstream refusing `field`: a 400 or 422 whose body names it — for tools, and does not speak of
 * the request's length (`TOO_LONG`). Only read here; never kept.
 */
function refuses(err: unknown, field: OptionalField): boolean {
  const e = apiFailure(err);
  if (!e) return false;
  const body = (e.responseBody ?? "").slice(0, REFUSAL_CHARS);
  return (e.statusCode === 400 || e.statusCode === 422) && NAMES[field].test(body) && ((field !== "tools" && field !== "effort") || !TOO_LONG.test(body));
}

/**
 * Whether `err` is a 400 or 422 that names nothing: no parameter, no code of its own (a bare status or a generic request error
 * is none), and words that name no optional field (`NAMES`), not the request's length (`TOO_LONG`) and nothing it carried
 * (`MEDIA_WORDS`), read without the model's own id (`withoutModel`: "…-thinking" names no field). A relay that wraps its
 * upstream's refusal says only that (2026-12-16: "the upstream provider rejected the request"). Only read here; never kept.
 */
function namesNothing(err: unknown, model: string): boolean {
  const answer = apiFailure(err);
  const status = answer?.statusCode;
  if (status !== 400 && status !== 422) return false;
  const raw = (answer?.responseBody ?? "").slice(0, REFUSAL_CHARS);
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    // A cut-off JSON object or a page may say anything: only plain text is read as the message.
    if (/^\s*[<{\[]/.test(raw)) return false;
    body = raw;
  }
  const parsed = record(body);
  const error = record(parsed?.error);
  const named = [error?.param, parsed?.param, error?.code, parsed?.code].some((v) =>
    (typeof v === "string" || typeof v === "number") && !["", String(status)].includes(String(v).trim()) && !REQUEST_ERRORS.has(String(v).trim()),
  );
  if (named) return false;
  const message = withoutModel([error?.message, parsed?.message, parsed?.error, body].find((m): m is string => typeof m === "string") ?? "", model);
  return !TOO_LONG.test(message) && !MEDIA_WORDS.test(message) && !Object.values(NAMES).some((name) => name.test(message));
}

/** The codes that say the model is not served here (design 2026-12-04-provider-endpoints §7). */
const REFUSAL_CODES: ReadonlySet<string> = new Set(["model_not_supported", "model_not_found", "unsupported_model", "model_not_available"]);
/** Words that say the model is not served here, read only in a body with no code (§7). */
const NOT_ON_INTERFACE =
  /model_not_supported|model_not_found|unsupported_model|无可用渠道|(?:model|模型).{0,120}?(?:not supported|does not support|unsupported|not available|not found|does not exist|only supported|不支持|不存在|不可用)|(?:not supported|does not support|unsupported|不支持).{0,120}?(?:model|模型)/i;
/** A body that speaks of what was sent (an image, a file…): the request is refused, not the model (§7). */
const MEDIA_WORDS = /image|vision|pdf|audio|video|file|attachment|图片|文件/i;
/** Statuses whose meaning is their own, whatever their body says: a key refused, no money left, a timeout, too many requests. */
const OWN_MEANING: ReadonlySet<number> = new Set([401, 402, 403, 408, 429]);
/** The code the measured Responses refusal carries beside its `error.type: "model_not_supported"` (2026-12-04). */
const MEASURED_CODE = "2020";
/** Words that reject something. */
const REJECTING = String.raw`not supported|does not support|doesn't support|unsupported|not allowed|not available|not enabled|cannot|can't|invalid|不支持|不可用|无效`;
/**
 * Words rejecting an optional field (`NAMES`), within one sentence: "This model does not support tools", "tool_choice is
 * not supported", "Unsupported parameters for this model:\n- tools". A sentence ends at `.`, `。`, `!` or `！`; a line
 * break does not (a list of what was rejected goes on its own lines). A body refusing by its words that says so is about
 * the field, not the model; one that merely names the field ("Tools are available on Chat") is not.
 */
const FIELD_REJECTED: readonly RegExp[] = Object.values(NAMES).map(
  (name) => new RegExp(String.raw`(?:${REJECTING})[^.。!！]{0,60}?(?:${name.source})|(?:${name.source})[^.。!！]{0,60}?(?:${REJECTING})`, "i"),
);
/** What comes just before an occurrence of a plain-word model id that names the model: "model m", "模型：vision", "model `m`". */
const MODEL_BEFORE = /(?:model|模型)\s*[:：]?\s*["'`“‘「]?$/i;
const OPENING = new Set(['"', "'", "`", "“", "‘", "「", "(", "（", "["]);
const CLOSING = new Set(['"', "'", "`", "”", "’", "」", ")", "）", "]"]);
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A character that continues a word or id written next to it: a letter, digit, `_` or `-` — but not one of a script
 * written without spaces between words (Chinese, Japanese, Korean), which may stand right against an id: "模型<id>不存在".
 */
const ID_CHAR = String.raw`(?:(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}])[\p{L}\p{N}_\-])`;

/**
 * `message` with the occurrences of `model` that name the model taken out: whole ids only (not inside a longer word or
 * id: `ID_CHAR`, or a `.` joining one); and when the id is a plain word ("m", "vision") that the message may use as a
 * word, only where it is quoted or follows "model" / "模型" — so "vision input" keeps its media word.
 */
function withoutModel(message: string, model: string): string {
  if (model === "") return message;
  const plain = /^\p{L}+$/u.test(model);
  const whole = new RegExp(String.raw`(?<!${ID_CHAR}|\.)${escapeRegExp(model)}(?!${ID_CHAR}|\.${ID_CHAR})`, "gu");
  return message.replace(whole, (found: string, at: number) => {
    const names =
      !plain || MODEL_BEFORE.test(message.slice(Math.max(0, at - 12), at)) || (OPENING.has(message[at - 1] ?? "") && CLOSING.has(message[at + found.length] ?? ""));
    return names ? "" : found;
  });
}

/** What an upstream refusal is, when it is one: by its structured code, or by its text. */
type InterfaceRefusal = { status: number; by: "code" | "text" };

const record = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/**
 * `refusalOf`'s reading (§7), looking through causes for the upstream's answer:
 * 1. on a 4xx but 401, 403, 408 and 429, structured first: `error.code` or `code` one of `REFUSAL_CODES` → by code;
 *    `error.type` one of them with no code beside it, or `model_not_supported` beside the measured `MEASURED_CODE` (both
 *    measured bodies carry it there) → by code; any other `error.code` / `code` (non-empty) → not; Anthropic's
 *    `not_found_error` → by code when its message starts `model:`, else not;
 * 2. a body with no code, on 400, 404 or 422: its message (`error.message`, `message`, a string `error`, a body that is
 *    a JSON string, or a body that is not JSON — neither of those two an HTML page), whole, with the occurrences naming the model taken out
 *    (`withoutModel`), matching `NOT_ON_INTERFACE` and neither `TOO_LONG` nor `MEDIA_WORDS`, and not rejecting an optional
 *    field (`FIELD_REJECTED`: that is the field's refusal, handled as always) → by text.
 * Only read here; nothing of the body is kept.
 */
export function refusalOf(err: unknown, model: string): InterfaceRefusal | null {
  const answer = apiFailure(err);
  const status = answer?.statusCode;
  if (answer === undefined || status === undefined || status < 400 || status >= 500 || OWN_MEANING.has(status)) return null;
  const raw = answer.responseBody ?? "";
  let decoded: unknown;
  let isJson = false;
  try {
    decoded = JSON.parse(raw);
    isJson = true;
  } catch {
    // not JSON: read as text below
  }
  const parsed = record(decoded);
  const error = record(parsed?.error);
  const codes = [error?.code, parsed?.code].flatMap((c) => ((typeof c === "string" && c !== "") || typeof c === "number" ? [String(c)] : []));
  const type = typeof error?.type === "string" ? error.type : undefined;
  if (codes.some((c) => REFUSAL_CODES.has(c))) return { status, by: "code" };
  if (type !== undefined && REFUSAL_CODES.has(type) && (codes.length === 0 || (type === "model_not_supported" && codes.join() === MEASURED_CODE))) {
    return { status, by: "code" };
  }
  if (codes.length > 0) return null;
  if (type === "not_found_error") return typeof error?.message === "string" && error.message.startsWith("model:") ? { status, by: "code" } : null;
  if (status !== 400 && status !== 404 && status !== 422) return null;
  // The body's own text: a JSON string, or a body that is not JSON. An HTML page is no answer of the upstream's about the
  // model (a proxy's or a gateway's own page), whether it came as it is or as a JSON string: its words are not read.
  const bodyText = isJson ? (typeof decoded === "string" ? decoded : undefined) : raw;
  if (bodyText !== undefined && /^\s*</.test(bodyText)) return null;
  const message = bodyText ?? [error?.message, parsed?.message, parsed?.error].find((m): m is string => typeof m === "string");
  if (message === undefined) return null;
  const text = withoutModel(message, model);
  const refused = NOT_ON_INTERFACE.test(text) && !TOO_LONG.test(text) && !MEDIA_WORDS.test(text) && !FIELD_REJECTED.some((words) => words.test(text));
  return refused ? { status, by: "text" } : null;
}

/**
 * THE signs of a vendor's content refusal (`contentRefusal`), all here. A code or type that says it by itself, in lower case: Alibaba Model
 * Studio's two spellings, and Kimi's, which is also what the OpenAI-compatible ones say.
 */
const CONTENT_CODES: ReadonlySet<string> = new Set(["data_inspection_failed", "datainspectionfailed", "content_filter"]);
/**
 * The sentences that say it: DeepSeek's (its code is only `invalid_request_error`), Kimi's and Alibaba's, which a relay may pass on without
 * the code. Read at the start of the message alone: further on, a validator or another refusal is quoting.
 */
const CONTENT_SENTENCES =
  /^(?:content exists risk|the request was rejected because it was considered high risk|(?:<\d{3}> InternalError\.Algo\.DataInspectionFailed: ?)?(?:(?:input|output)(?: text)? )?data may contain inappropriate content)/i;
/** Numbers that say it only beside words about sensitive content, since a number may mean anything elsewhere (GLM 1301; MiniMax 1026, and 1027 for
 * an answer; read at docs.bigmodel.cn and platform.minimax.cn on 2026-12-24, never seen here). */
const CONTENT_NUMBERS: ReadonlySet<string> = new Set(["1301", "1026", "1027"]);
const SENSITIVE_WORDS = /sensitive|敏感|涉敏|不安全/i;
/** What a relay (One API, New API) calls any failure of the vendor behind it: no cause of its own, as `REQUEST_ERRORS` is none. */
const RELAY_ERRORS: ReadonlySet<string> = new Set(["upstream_error", "bad_response_status_code", "one_api_error", "new_api_error"]);
const OF_THE_ANSWER = /\b(?:output|response|completion|generated)\b|输出|生成/i;
const OF_WHAT_WAS_SENT = /\b(?:input|prompt|request)\b|输入/i;

/**
 * Whether a failure is the vendor refusing content, and whose: `content_refused`, what it was sent — also when it does not say which —;
 * `answer_refused`, what the model wrote: the refusal came once the answer had begun (`started`), or its words speak of the answer
 * alone.
 *
 * Only the vendor's own error object says it (its code, type and message; or an error inside the stream), and only outright: what it
 * refused is kept from the Agent afterwards (agents/context.ts `refusedThere`), so an ordinary fault taken for one costs a person's
 * words. A bare status says nothing, nor does a page or a plain text. A code goes before a type, and either before the sentence: one that
 * names another cause (a key, the length, a quota) is that cause, whatever the message quotes. The status counts only for the sentence,
 * where it has a meaning of its own (`OWN_MEANING`); a relay gives a code any status. Null: not such a refusal, or not surely one. Only read
 * here; nothing of it is kept.
 */
export function contentRefusal(err: unknown, started: boolean): { code: "content_refused" | "answer_refused"; status?: number } | null {
  const answer = apiFailure(err);
  const status = answer?.statusCode;
  let body: unknown = err;
  if (answer !== undefined) {
    try {
      body = JSON.parse(answer.responseBody ?? "");
    } catch {
      return null;
    }
    if (record(body) === undefined) return null;
  }
  const parsed = record(body);
  const error = record(parsed?.error);
  const causesIn = (...said: unknown[]): string[] =>
    said
      .flatMap((v) => (typeof v === "string" || typeof v === "number" ? [String(v).trim().toLowerCase()] : []))
      .filter((v) => v !== "" && v !== String(status) && !REQUEST_ERRORS.has(v) && !RELAY_ERRORS.has(v));
  const codes = causesIn(error?.code, parsed?.code);
  const types = causesIn(error?.type, parsed?.type);
  const causes = [...codes, ...types];
  // (An error inside a stream may reach us as its message alone.)
  const message = ([error?.message, parsed?.message, body].find((m): m is string => typeof m === "string") ?? "").trim().slice(0, REFUSAL_CHARS);
  const refused =
    (codes.length > 0 ? codes : types).some((c) => CONTENT_CODES.has(c)) ||
    (causes.length > 0 && causes.every((c) => CONTENT_NUMBERS.has(c)) && SENSITIVE_WORDS.test(message)) ||
    (causes.length === 0 && (status === undefined || !OWN_MEANING.has(status)) && CONTENT_SENTENCES.test(message));
  if (!refused) return null;
  const ofTheAnswer = started || (OF_THE_ANSWER.test(message) && !OF_WHAT_WAS_SENT.test(message));
  return { code: ofTheAnswer ? "answer_refused" : "content_refused", ...(status === undefined ? {} : { status }) };
}

/**
 * The call's provider options: the protocol's own, with the reasoning level's merged in, per provider namespace; a
 * Responses call whose upstream refused the summary asks for none (`reasoningSummary: null`: left out, where the SDK
 * would otherwise ask for one). An Anthropic call that sends tools asks for their input whole (`toolStreaming: false`:
 * no `eager_input_streaming` on each tool, a field compatible upstreams may not know; nothing here reads an input
 * before it is complete).
 */
function providerOptionsFor(call: ModelCall, left: ReadonlySet<OptionalField>): ProviderOptions {
  const base = PROTOCOL_OPTIONS[call.protocol];
  const reasoning = REASONING_PARAMS[call.protocol][call.reasoning];
  const merged: ProviderOptions = {};
  for (const name of new Set([...Object.keys(base), ...Object.keys(reasoning)])) merged[name] = { ...base[name], ...reasoning[name] };
  // These are fresh option objects. Keep the other requests (summaries, adaptive thinking, streaming
  // the thoughts) and the protocol's own defaults, including store: false on Responses.
  if (left.has("effort")) {
    if (merged.openai) delete merged.openai.reasoningEffort;
    if (merged.anthropic) {
      delete merged.anthropic.effort;
      if (call.reasoning === "none") delete merged.anthropic.thinking;
    }
    if (merged.google) merged.google.thinkingConfig = { includeThoughts: true };
  }
  if (call.protocol === "openai_responses" && call.reasoning !== "none" && left.has("summary")) {
    merged.openai = { ...merged.openai, reasoningSummary: null } satisfies OpenAILanguageModelResponsesOptions;
  }
  if (call.protocol === "anthropic" && optionalFields(call, left).includes("tools")) {
    merged.anthropic = { ...merged.anthropic, toolStreaming: false } satisfies AnthropicLanguageModelOptions;
  }
  return merged;
}

/** A model's answer may be long: the guard's size limit for one model stream. */
const MODEL_STREAM_MAX_BYTES = 8 * 1024 * 1024;
/**
 * How a model call ends — one of five ways, and no clock judges one that may be thinking:
 * (a) it finished;
 * (b) its connection died: closed or reset by the peer, or silently dead and found so by TCP keepalive
 *     (providers/guard.ts `KEEPALIVE_IDLE_MS`) — `provider_unavailable`;
 * (c) its caller stopped it (`ModelCall.signal`: the owner's stop, a pause, the service closing, a caller's own deadline);
 * (d) its budget ran out: the output limit sent with it (`maxOutputTokens`, thinking included) — a finish, `truncated`,
 *     or `thinking_exhausted`;
 * (e) the far ceiling (`GatewayOptions.ceilingMs`, `MODEL_CALL_CEILING_MS`): a reply's worker ends it there
 *     (`took_too_long`), and the guard gives up a stream silent for all of it (`provider_unavailable`).
 * What keeps a short limit: finding and connecting to the address, 60 s for every call; and a call that cannot be
 * thinking (`mayThink` false), which has no reason to be silent and is given up on after 60 s without a byte, before its
 * headers or between its bytes (`MODEL_IDLE_TIMEOUT_MS`). Progress is counted as ever (headers, any body byte); it is
 * only not required of a call that may be thinking while its connection lives. A model of the site that is told off and
 * takes it (`cannotThink`) has less for its first byte: `FIRST_BYTE_MS`.
 */
const MODEL_IDLE_TIMEOUT_MS = 60_000;
/**
 * How long a model of the site that cannot be thinking is waited for the first byte of its answer, from the request's start (headers are
 * no answer). Whole replies of the slower of the site's two took 3 s at the median, 9 s at 95 % and 18 s at 99 % (measured 2026-12-25):
 * one that has not begun by then hardly will, and the person is better served by the next try.
 */
const FIRST_BYTE_MS = 20_000;
/**
 * A second more for each so many bytes of the request: a long input or a picture is sent, and read, before the first word. Never more than
 * the idle limit, which is also the most that finding and connecting to the address may take; and that whole limit once a tool has run in
 * this reply: such a round is not asked again by itself, so what is given up on there costs the person the answer.
 */
const FIRST_BYTE_EXTRA_BYTES = 50_000;
/** The ceiling when the gateway is not told one: `MODEL_CALL_CEILING_MS`'s default, 30 minutes. */
const MODEL_CALL_CEILING_MS = 1_800_000;

/**
 * THE rule of whether a call may be thinking, and so may rightly be silent for long: it asks for a level other than
 * `none`, or its model is marked as one that may think (`ModelCall.thinks`: some think whatever they are asked). Read
 * by the gateway (which guard the call goes through) and by a reply's worker (which deadline bounds it).
 */
export const mayThink = (call: Pick<ModelCall, "reasoning" | "thinks">): boolean => call.reasoning !== "none" || call.thinks === true;

/**
 * Whether this request of a site model surely brings no thinking (`ModelCall.quickAtNone`). A model that can think is only known not to
 * while the request says so: once its upstream refused the off value the request goes without it (`sent`), and no clock judges it.
 */
const cannotThink = (call: ModelCall, sent: readonly OptionalField[]): boolean =>
  call.quickAtNone === true && call.reasoning === "none" && (call.thinks !== true || sent.includes("effort"));

export interface GatewayOptions {
  /** Where its calls are counted: the app's one count of calls through the guard (`GuardOptions.calls`). */
  calls: Slots;
  /** Tests only (`BuildOptions`): models may be reached at loopback addresses, over `http:` there. */
  allowInsecureLocal?: boolean;
  /** Default 60 s; tests shorten it. */
  idleTimeoutMs?: number;
  /** Default 20 s (`FIRST_BYTE_MS`); tests shorten it. */
  firstByteMs?: number;
  /**
   * The far ceiling of a call that may be thinking (`MODEL_CALL_CEILING_MS`; never less than `idleTimeoutMs`): a stream
   * silent for all of it is given up on. Default 30 minutes.
   */
  ceilingMs?: number;
}

/**
 * The gateway over the AI SDK. Its calls are counted with every other call through the guard (`options.calls`: at
 * most `PROVIDER_MAX_CONCURRENT_CALLS` in flight in the whole service).
 */
export function createModelGateway(options: GatewayOptions): ModelGateway {
  // The SDK reports settings a model ignores through `process.emitWarning`, outside the service's log: not wanted.
  globalThis.AI_SDK_LOG_WARNINGS = false;
  const guard = { calls: options.calls, ...(options.allowInsecureLocal === true ? { allowInsecureLocal: true } : {}) };
  const idleMs = options.idleTimeoutMs ?? MODEL_IDLE_TIMEOUT_MS;
  const sized = { ...guard, maxResponseBytes: MODEL_STREAM_MAX_BYTES };
  const ceilingMs = Math.max(idleMs, options.ceilingMs ?? MODEL_CALL_CEILING_MS);
  const fetch = guardedFetch({ ...sized, timeoutMs: idleMs });
  const patient = guardedFetch({ ...sized, timeoutMs: ceilingMs, connectTimeoutMs: idleMs });
  /**
   * Which guard a request goes through (`MODEL_IDLE_TIMEOUT_MS`): no no-progress limit short of the ceiling when it may be thinking, and
   * a short one to the first byte when a site model cannot be.
   */
  const silenceAllowed = (call: ModelCall, sent: readonly OptionalField[]): typeof globalThis.fetch => {
    if (!cannotThink(call, sent)) return mayThink(call) ? patient : fetch;
    // Anthropic sends a tool's input whole (`providerOptionsFor`), after as long a silence as it takes to write: past the first byte such a
    // model is waited for as before.
    const timeoutMs = call.protocol === "anthropic" && mayThink(call) ? ceilingMs : idleMs;
    return (input, init) => {
      const bytes = typeof init?.body === "string" ? Buffer.byteLength(init.body) : 0;
      const begins = (options.firstByteMs ?? FIRST_BYTE_MS) + Math.floor(bytes / FIRST_BYTE_EXTRA_BYTES) * 1000;
      const firstByteMs = laterRound(call) ? idleMs : Math.min(begins, idleMs);
      return guardedFetch({ ...sized, timeoutMs, firstByteMs })(input, init);
    };
  };
  const probe = createProviderProbe(guardedFetch({ ...guard, ...PROBE_GUARD }));
  const refusals = new Refusals();
  const caches = new PromptCaches(), systemTurns = new PromptCaches();
  return {
    stream: (call, opening) => streamCall(call, (sent) => keyBound(silenceAllowed(call, sent), call.keyOrigins), refusals, caches, systemTurns, opening),
    async listModels(p) {
      try {
        return await probe.listModels(p);
      } catch (err) {
        throw toModelError(err);
      }
    },
  };
}

/**
 * `fetch` with every request held to `keyOrigins` (`ModelCall.keyOrigins`) on its final url, the one it is dispatched to: a url on
 * no origin the key was entered for is refused `address_not_allowed` (the guard's refusal) before anything is sent. The innermost
 * wrapper, so what any wrapper above it did to the request is what is checked. `keyOrigins` absent: `fetch` itself.
 */
function keyBound(fetch: typeof globalThis.fetch, keyOrigins: readonly string[] | undefined): typeof globalThis.fetch {
  if (keyOrigins === undefined) return fetch;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!keyMaySend(url, keyOrigins)) return Promise.reject(addressNotAllowed());
    return fetch(input, init);
  }) as typeof globalThis.fetch;
}

/** The SDK's model for the call's protocol, at `baseUrl` as it is, with the key, every request through the guard. */
function languageModel(call: ModelCall, fetch: typeof globalThis.fetch): LanguageModel {
  const settings = { baseURL: call.baseUrl, apiKey: call.apiKey, fetch };
  switch (call.protocol) {
    case "openai_chat":
      return createOpenAI(settings).chat(call.model);
    case "openai_responses":
      return createOpenAI(settings).responses(call.model);
    case "anthropic":
      return createAnthropic(settings).messages(call.model);
    case "gemini":
      return createGoogle(settings).languageModel(call.model);
  }
}

/** Whether the call's turns hold an earlier reply's tool use (a replay: `ReplayCall` / `ReplayResult` parts, a `tool` turn). */
export const carriesReplay = (messages: ModelCall["messages"]): boolean =>
  messages.some((m) => m.role === "tool" || m.parts.some((p) => p.type === "tool-call" || p.type === "tool-result"));

/** Whether every tool an earlier reply's replayed call names is among the call's tools. */
const offersReplayed = (call: ModelCall): boolean => {
  const offered = new Set((call.tools ?? []).map((t) => t.name));
  return call.messages.every((m) => m.parts.every((p) => (p.type !== "tool-call" && p.type !== "tool-result") || offered.has(p.name)));
};

/** A replayed call's id as the protocol writes its own (`ReplayCall.id`, 22 hex digits): `toolu_01…` on Anthropic, `call_…` elsewhere. */
export const replayWireId = (protocol: Protocol, id: string): string => (protocol === "anthropic" ? `toolu_01${id}` : `call_${id}`);

/** A text or attachment part of an assistant turn, as the protocols take it from the model's side: text only. */
const assistantText = (p: Part): { type: "text"; text: string } => ({ type: "text", text: p.type === "text" ? p.text : p.type === "file" ? `[文件：${p.name}]` : "[图片]" });

/** A tool's result as the SDK takes it: a string output as it is, anything else as JSON (the one form steps and replays share). */
const resultPart = (toolCallId: string, toolName: string, output: unknown): ToolResultPart => ({
  type: "tool-result",
  toolCallId,
  toolName,
  output: typeof output === "string" ? { type: "text", value: output } : { type: "json", value: (output ?? null) as JSONValue },
});

/**
 * The call's turns as SDK messages. A user turn keeps every part: images as image files, PDFs as files with their
 * name. An assistant turn is text only (the protocols take no files from the model's side): a file in one is sent as
 * `[文件：{name}]`, an image as `[图片]`. An earlier reply's tool use (`ModelCall.messages`): with `native` (the protocol of a
 * request that sends the tools, which offer every tool it calls) its calls go in their assistant turn and each `tool`
 * turn as the protocol's tool results, ids in the protocol's style (`replayWireId`) — what `stepMessages` builds for a
 * round; without, it is lowered: calls and `tool` turns left out, an assistant turn left with nothing dropped, and an
 * assistant turn after a `tool` turn joined to the one before it — the turns as they were before any replay. A call
 * whose turns hold no replay is converted exactly as it always was. `tools`: whether the request sends any (a text's `whenNoTools`).
 */
function toModelMessages(messages: ModelCall["messages"], native: Protocol | null = null, audio?: Map<string, string>, tools = true): ModelMessage[] {
  const userTurn = (parts: TurnPart[]) => ({
    role: "user" as const,
    content: parts.flatMap((p): Array<TextPart | FilePart> =>
      p.type === "text"
        ? [{ type: "text" as const, text: (tools ? undefined : p.whenNoTools) ?? (native === null ? p.whenLowered : undefined) ?? p.text }]
        : p.type === "audio" && audio
          ? [audioPosition(audio, p)]
          : p.type === "image" || p.type === "audio"
            ? [{ type: "file" as const, mediaType: p.mime, data: p.data }]
            : p.type === "file"
              ? [{ type: "file" as const, mediaType: p.mime, data: p.data, filename: p.name }]
              : [],
    ),
  });
  if (!carriesReplay(messages)) {
    return messages.map((m): ModelMessage => (m.role === "assistant" ? { role: "assistant", content: m.parts.flatMap((p) => (p.type === "tool-call" || p.type === "tool-result" ? [] : [assistantText(p)])) } : userTurn(m.parts)));
  }
  const out: ModelMessage[] = [];
  // When a picture was the whole reply, lowering takes away the only assistant part between two user
  // turns. A provider that insists on alternating roles would refuse even the retry without tools. Put
  // the receipt and whatever follows it in the same turn, in order, keeping each text, image and file
  // as its own part. Only the new SDK arrays are ours to extend: a retry can share the original history.
  const addUser = (parts: TurnPart[]): void => {
    const turn = userTurn(parts);
    const last = out.at(-1);
    if (native === null && last?.role === "user" && Array.isArray(last.content)) last.content.push(...turn.content);
    else out.push(turn);
  };
  /** Lowering: a `tool` turn was just left out, so the next assistant turn goes on the one before it. */
  let joined = false;
  for (const m of messages) {
    if (m.role === "tool") {
      if (native !== null) out.push({ role: "tool", content: m.parts.flatMap((p) => (p.type === "tool-result" ? [resultPart(replayWireId(native, p.id), p.name, p.output)] : [])) });
      else {
        const records = m.parts.flatMap((p): TextPart[] => p.type === "tool-result" && p.whenLowered ? [{ type: "text", text: p.whenLowered }] : []);
        if (records.length > 0) addUser(records);
        joined = true;
      }
      continue;
    }
    if (m.role === "user") {
      joined = false;
      addUser(m.parts);
      continue;
    }
    const content: AssistantContent = m.parts.flatMap((p): AssistantContent =>
      p.type === "tool-call"
        ? native === null
          ? []
          : [{ type: "tool-call", toolCallId: replayWireId(native, p.id), toolName: p.name, input: p.input }]
        : p.type === "tool-result"
          ? []
          : [assistantText(p)],
    );
    const last = out[out.length - 1];
    if (native === null && joined && last?.role === "assistant" && Array.isArray(last.content)) last.content.push(...content);
    else if (native !== null || content.length > 0 || !m.parts.some((p) => p.type === "tool-call")) out.push({ role: "assistant", content });
    joined = false;
  }
  return out;
}

/**
 * Haiku from 5.5: the one that needs it (`lastSystemWords`). Opus from 4.8, Sonnet from 5.5, Fable and Mythos take a system turn among the
 * conversation's own as well (Anthropic's page on mid-conversation system messages, read 2026-12-28), but hardly ever mistake the label (0 to
 * 2 of 48), and Sonnet 5.6 can get a sum wrong with such a turn right after the question, by the same page. Later ones are taken to take it.
 */
const TAKES_SYSTEM_TURNS = /\bclaude-haiku-(?:5[.-][5-9]|[6-9])(?!\d)/i;

/**
 * The system's own words at the very end of the call (`asSystem`), where they can go as the system's: a turn of its own after what
 * somebody wrote. Standing in that person's turn, under whatever label, they are now and then taken for somebody's who poses as the
 * system: the Agent tells the whole room that it will not obey, and having said so once goes on saying it (Haiku 5.5, 23 of 72 answers
 * in a chat where it had; as a system turn 5 of 72, and with no such words at all 7 of 72; 2026-12-28, docs/acceptance/agent-friends/groups.md).
 * Null: there are none, the model is not one of those, or nothing of anybody's stands before them (the vendor takes a system turn after a
 * person's alone).
 */
function lastSystemWords(call: Pick<ModelCall, "protocol" | "model" | "messages">): string | null {
  if (call.protocol !== "anthropic" || !TAKES_SYSTEM_TURNS.test(call.model)) return null;
  const last = call.messages.at(-1);
  const words = last?.role === "user" && last.parts.length > 1 ? last.parts.at(-1)! : null;
  return words?.type === "text" ? words.asSystem ?? null : null;
}

/** An SDK assistant message's parts (text and tool calls: all a replay or a conversation's turn holds). */
type AssistantContent = Array<Extract<AssistantModelMessage["content"], unknown[]>[number]>;

/**
 * A cache hint as @ai-sdk/anthropic reads it: on a system message, or on a conversation message for its last part. Two of the four a
 * request may carry. The first covers the tools as well, which Anthropic puts before the system text.
 */
const HINT = { anthropic: { cacheControl: { type: "ephemeral" } } } as const;

/** The system text in two blocks, the part that stays hinted. Together they are the text, down to the line breaks between them. */
function hintedSystem(system: string, end: number): NonNullable<Parameters<typeof streamText>[0]["instructions"]> {
  if (end <= 0 || end > system.length) return system;
  return [
    { role: "system", content: system.slice(0, end), providerOptions: HINT },
    ...(end === system.length ? [] : [{ role: "system" as const, content: system.slice(end) }]),
  ];
}

/**
 * Hints the last turn of the finished history (`turns` of the call's) among the `converted` ones. Lowering a replay joins turns, so
 * the place is where those turns alone convert to. When they end on the person's side (a receipt) the newest question has joined that
 * turn: it is not history yet, and nothing is hinted.
 */
function hintHistory(converted: ModelMessage[], messages: ModelCall["messages"], native: Protocol | null, turns: number): void {
  const last = converted[toModelMessages(messages.slice(0, turns), native).length - 1];
  if (last !== undefined && last.role !== "user" && last.content.length > 0) last.providerOptions = HINT;
}

/** The tools as the SDK takes them: a description and an input schema each, and no `execute` (the caller runs them). */
function toolSet(specs: ToolSpec[]): ToolSet {
  return Object.fromEntries(specs.map((s) => [s.name, tool({ description: s.description, inputSchema: jsonSchema(s.parameters as JSONSchema7) })]));
}

/** A step's assistant turn: what an earlier finish gave as `assistant` (`assistantTurn`). */
const turnOf = (step: { assistant: unknown }): ModelMessage[] => step.assistant as ModelMessage[];

/**
 * The rounds so far as SDK messages, after the conversation: each round's assistant turn as its finish gave it, then
 * one tool message with its results (none: no tool message). A string output is sent as it is, anything else as JSON.
 */
function stepMessages(steps: NonNullable<ModelCall["steps"]>): ModelMessage[] {
  return steps.flatMap((step): ModelMessage[] => [
    ...turnOf(step),
    ...(step.results.length === 0 ? [] : [{ role: "tool" as const, content: step.results.map((r) => resultPart(r.id, r.name, r.output)) }]),
  ]);
}

/**
 * The round's assistant turn, as `steps` takes it back: the SDK's response messages for the round, its assistant
 * message only — text, reasoning with what the provider attached to it (Anthropic's signature, OpenAI's encrypted
 * reasoning), tool calls with theirs (Gemini's thought signature). The tool message the SDK adds for a call it found
 * invalid is left out: the caller answers every call. On Chat Completions, whose reasoning the SDK neither reads nor
 * sends, the reasoning read off the stream goes in as a reasoning part (`chatReasoning`; `chatFetch` sends it back).
 * Plain JSON: strings, numbers and objects only.
 */
function assistantTurn(messages: readonly ModelMessage[] | undefined, chatReasoning: string): AssistantModelMessage[] {
  const turn = (messages ?? []).filter((m): m is AssistantModelMessage => m.role === "assistant");
  const [first, ...rest] = turn;
  if (chatReasoning === "" || first === undefined) return turn;
  const content = typeof first.content === "string" ? [{ type: "text" as const, text: first.content }] : first.content;
  return [{ ...first, content: [{ type: "reasoning", text: chatReasoning }, ...content] }, ...rest];
}

/** Chat Completions: an earlier round's assistant message that called tools — its first call's id and the reasoning it read. */
interface ChatRound {
  firstCall: string;
  reasoning: string;
}

/**
 * Chat Completions: the reasoning each earlier round read off the stream (`assistantTurn`), round by round — one entry
 * for each assistant message of the steps that calls tools, in order, as the request's own assistant messages with
 * `tool_calls` come (the conversation's are text only). What upstreams that think while calling tools (DeepSeek, Kimi
 * and others) need back with it.
 */
function chatRounds(steps: ModelCall["steps"]): ChatRound[] {
  const rounds: ChatRound[] = [];
  for (const message of (steps ?? []).flatMap(turnOf)) {
    if (message.role !== "assistant" || typeof message.content === "string") continue;
    const call = message.content.find((p) => p.type === "tool-call");
    if (call === undefined) continue;
    rounds.push({ firstCall: call.toolCallId, reasoning: message.content.flatMap((p) => (p.type === "reasoning" ? [p.text] : [])).join("") });
  }
  return rounds;
}

/**
 * The reported usage, or null unless the upstream reported both counts. The adapters fill in zero for a cache count that never came,
 * so those are read from the raw usage, where silence still differs from a zero. On Chat Completions the standard count goes first, a
 * reported zero included, then the one some relays give in its place (`hits`: the adapter drops that field). A count that cannot be a
 * part of the input is none.
 */
function usageOf(usage: LanguageModelUsage, protocol: Protocol, hits?: number): ModelUsage | null {
  const { inputTokens, outputTokens, raw } = usage;
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number") return null;
  const part = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= inputTokens;
  const read = protocol === "anthropic" ? raw?.cache_read_input_tokens
    : protocol === "gemini" ? raw?.cachedContentTokenCount
    : protocol === "openai_chat" ? record(raw?.prompt_tokens_details)?.cached_tokens ?? hits
    : record(raw?.input_tokens_details)?.cached_tokens;
  const written = protocol === "anthropic" ? raw?.cache_creation_input_tokens : undefined;
  return { inputTokens, outputTokens, ...(part(read) ? { cachedInputTokens: read } : {}), ...(part(written) ? { cacheWriteTokens: written } : {}) };
}

/**
 * Any failure as a `ModelError`, looking through causes: the guard's refusal is `address_not_allowed`; an upstream
 * error status is `provider_unpaid` for an account without money, else `provider_rejected` for 401/403 and `provider_unavailable` otherwise
 * (providers/probe.ts `failureOf`); everything else (network,
 * timeout, size, a redirect, a stream that is malformed or cut short) is `provider_unavailable`.
 */
function toModelError(err: unknown): ModelError {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e != null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (e instanceof ModelError) return e;
    if (e instanceof ProviderCallError) return new ModelError(e.code as ModelErrorCode, e.upstreamStatus);
    if (e instanceof AppError && e.code === "address_not_allowed") return new ModelError("address_not_allowed");
    if (APICallError.isInstance(e) && e.statusCode !== undefined && e.statusCode >= 300) {
      // Retain only a duration or an instant. The gateway never passes upstream headers to its callers.
      const hint = e.statusCode === 429 ? e.responseHeaders?.["retry-after"]?.trim() : undefined;
      const retryAfter = !hint ? undefined : /^\d+$/.test(hint) ? { seconds: Number(hint) }
        : /GMT$/i.test(hint) && Number.isFinite(Date.parse(hint)) ? { until: Date.parse(hint) } : undefined;
      return new ModelError(failureOf(e.statusCode, e.responseBody), e.statusCode, undefined, retryAfter);
    }
  }
  return new ModelError("provider_unavailable");
}

/**
 * The `fetch` of a Chat Completions call: the request's JSON body gets the thinking switch when it is sent
 * (`thinking`) and, on the assistant message of each earlier round that read reasoning (`rounds`), that reasoning as
 * `reasoning_content`; and every successful response's body is read by `tap` on its way to the SDK, `tool_calls` and
 * all, unchanged. A body that gets neither is sent as the SDK wrote it. The key stays in the headers the SDK set;
 * nothing here reads them.
 */
function chatFetch(
  fetch: typeof globalThis.fetch,
  tap: ChatReasoningTap,
  thinking: { type: "enabled" | "disabled" } | null,
  off: boolean,
  rounds: readonly ChatRound[],
  replayed: ReadonlySet<string>,
): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetch(input, withChatFields(init, thinking, off, rounds, replayed));
    if (!res.ok || res.body === null) return res;
    return new Response(res.body.pipeThrough(tap.transform()), { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof globalThis.fetch;
}

/**
 * `chatFetch`'s request: the thinking switch or the off value (`off`) and the earlier rounds' reasoning added to its body, or as it was. The
 * body's assistant messages with `tool_calls` are the rounds, in order — but those of an earlier reply returned in the
 * history (their first call's id among `replayed`, the wire ids of the call's `ReplayCall`s), which are none of this
 * answer's and read no reasoning: the n-th of the rest gets the n-th round's reasoning when there is some and its first
 * call's id is that round's (ids alone may repeat from round to round).
 */
function withChatFields(
  init: RequestInit | undefined,
  thinking: { type: "enabled" | "disabled" } | null,
  off: boolean,
  rounds: readonly ChatRound[],
  replayed: ReadonlySet<string> = new Set(),
): RequestInit | undefined {
  if ((thinking === null && !off && !rounds.some((r) => r.reasoning !== "")) || typeof init?.body !== "string") return init;
  const body = JSON.parse(init.body) as { messages?: unknown; thinking?: unknown; reasoning_effort?: unknown };
  let changed = false;
  let n = 0;
  for (const message of Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []) {
    const calls = message?.role === "assistant" && Array.isArray(message.tool_calls) ? (message.tool_calls as Array<{ id?: unknown }>) : [];
    if (calls.length === 0) continue;
    if (typeof calls[0]?.id === "string" && replayed.has(calls[0].id)) continue;
    const round = rounds[n++];
    if (round === undefined || round.reasoning === "" || calls[0]?.id !== round.firstCall) continue;
    message.reasoning_content = round.reasoning;
    changed = true;
  }
  if (thinking !== null) {
    body.thinking = thinking;
    changed = true;
  }
  // Here and not through the SDK, as on Responses: forcing reasoning to send this one value would change the system role too.
  if (off) {
    body.reasoning_effort = "none";
    changed = true;
  }
  return changed ? { ...init, body: JSON.stringify(body) } : init;
}

/**
 * The SDK has separate tool and user messages. Gemini uses a user turn for both. Only here, after conversion,
 * can the function responses share their parts array with the owner's next words and files. A picture can be
 * the entire answer: no model words come between the responses and that next question. Keep every response
 * first, in the order of its calls, and leave an already alternating history byte for byte as it was.
 */
function geminiReplayFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  return ((input: string | URL | Request, init?: RequestInit) => {
    if (typeof init?.body !== "string") return fetch(input, init);
    const body = JSON.parse(init.body) as { contents: Array<{ role: string; parts: unknown[] }> };
    const turns: typeof body.contents = [];
    for (const turn of body.contents) {
      const last = turns.at(-1);
      if (turn.role === "user" && last?.role === "user") last.parts.push(...turn.parts);
      else turns.push(turn);
    }
    return fetch(input, turns.length === body.contents.length ? init : { ...init, body: JSON.stringify({ ...body, contents: turns }) });
  }) as typeof globalThis.fetch;
}

/**
 * The Responses adapter refuses inline audio and its file escape hatch would send input_file.
 * Let the adapter place a fresh opaque text part for each clip, including across a replay it
 * lowered. Replace only those exact user parts at the fetch boundary, never text inside another
 * part (in particular never a tool result). If the SDK changes shape, send nothing.
 */
function audioPosition(audio: Map<string, string>, p: Extract<Part, { type: "audio" }>): TextPart {
  const text = randomUUID();
  audio.set(text, `data:${p.mime};base64,${Buffer.from(p.data).toString("base64")}`);
  return { type: "text", text };
}

function responsesFetch(fetch: typeof globalThis.fetch, audio: Map<string, string>, off: boolean): typeof globalThis.fetch {
  return ((input, init) => {
    if (typeof init?.body !== "string") throw new ModelError("provider_unavailable");
    const body = JSON.parse(init.body);
    // Asking the SDK to force reasoning to send this one value also changes the system role
    // and asks for encrypted reasoning. Keep the off call as it was in every other respect.
    if (off) body.reasoning = { ...body.reasoning, effort: "none" };
    let count = 0;
    for (const item of body.input) {
      if (item.role !== "user" || !Array.isArray(item.content)) continue;
      for (const [i, part] of item.content.entries()) {
        const url = part.type === "input_text" ? audio.get(part.text) : undefined;
        if (url === undefined) continue;
        item.content[i] = { type: "input_audio", audio_url: url };
        count++;
      }
    }
    if (count !== audio.size) throw new ModelError("provider_unavailable");
    return fetch(input, { ...init, body: JSON.stringify(body) });
  }) as typeof globalThis.fetch;
}

const hasAudio = (call: ModelCall) => call.messages.some((m) => m.parts.some((p) => p.type === "audio"));

export function withoutAudio(messages: ModelCall["messages"]): ModelCall["messages"] {
  return messages.map((m) => ({ ...m, parts: m.parts.map((p) => p.type === "audio" ? { type: "text" as const, text: p.label } : p) }));
}

const hasPdf = (call: ModelCall) => call.messages.some((m) => m.role === "user" && m.parts.some((p) => p.type === "file"));

export function withoutPdfs(messages: ModelCall["messages"]): ModelCall["messages"] {
  return messages.map((m) => ({ ...m, parts: m.parts.map((p) => p.type === "file" ? { type: "text" as const, text: p.instead ?? `[文件：${p.name}]` } : p) }));
}

/** What an upstream calls a PDF it cannot read, or a request one made too long. */
const PDF_WORDS = /pdf|\b(?:documents?|pages?|files?)\b|文件|文档/i;

/** Whether `err` refuses the request as it was sent (400, 413 or 422): `pdf`, in words a PDF in it would explain; `maybe`, in any others. */
function refusedWithPdf(err: unknown): "pdf" | "maybe" | null {
  const e = apiFailure(err);
  if (e?.statusCode === 413) return "pdf";
  if (e?.statusCode !== 400 && e?.statusCode !== 422) return null;
  const words = (e.responseBody ?? "").slice(0, REFUSAL_CHARS);
  return PDF_WORDS.test(words) || TOO_LONG.test(words) ? "pdf" : "maybe";
}

// Relays put the modality on either side of the refusal, sometimes after a list heading.
// The words must belong to the same assertion. A mere mention of audio elsewhere in an
// error about a field is no reason to take the clip out of the request.
const AUDIO_INPUT = /\baudio\b|音频|音訊|语音/i;
const AUDIO_UNSUPPORTED = String.raw`not (?:supported|allowed|enabled|available|accepted|permitted)|unsupported|(?:does(?:n't| not)|cannot|can't) (?:support|accept|process|handle)|不支持|不可用`;
const REFUSES_AUDIO = new RegExp(
  String.raw`(?:${AUDIO_UNSUPPORTED})[^.。!！]{0,60}?(?:${AUDIO_INPUT.source})|(?:${AUDIO_INPUT.source})[^.。!！]{0,60}?(?:${AUDIO_UNSUPPORTED})`, "i",
);

/**
 * Look at the assertion, not a copy of the request a relay may include beside it. A structured
 * model error can be about one input modality. A rejection of this particular encoding, size or
 * recording lets us answer with a label too, but can never take the mark off another recording.
 */
function audioRejection(err: unknown, model: string): AudioOmission | null {
  const e = apiFailure(err);
  if (!e || e.statusCode === undefined || e.statusCode < 400 || e.statusCode >= 500 || OWN_MEANING.has(e.statusCode)) return null;
  const raw = e.responseBody ?? "";
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  const parsed = record(body);
  const error = record(parsed?.error);
  const message = [error?.message, parsed?.message, parsed?.error, body].find((v): v is string => typeof v === "string");
  // A relay can split the assertion across fields: the code says "not supported" and the
  // message says what. Read code and type too, including a type beside a numeric relay code.
  const codes = [error?.code, parsed?.code, error?.type, parsed?.type].filter((v): v is string => typeof v === "string");
  // Only an audio-specific code describes the clip itself. A generic invalid_request_error
  // beside a mention of the format does not say that the format is invalid.
  // A validator may say only "unknown parameter" and put the entire path in param. Look for
  // the submitted part's own field names before normalising underscores. Read no echoed input
  // or neighbouring fields: an error about something else can include a copy of the whole clip.
  const assertion = withoutModel((message ?? "").slice(0, REFUSAL_CHARS), model);
  const field = (e.statusCode === 400 || e.statusCode === 422) && [error?.param, parsed?.param, assertion].some(
    (v) => typeof v === "string" && /\b(?:input_audio|audio_url)\b/i.test(v.slice(0, REFUSAL_CHARS)),
  );
  // The vendor's own Chat interface refuses a recording without naming it (seen on the real one, 2026-12-16): the
  // content parts of this model "are expected to be either text or image_url". Said of a request that carried a
  // recording (the only caller), that is the recording's refusal.
  const partTypes = (e.statusCode === 400 || e.statusCode === 422) && /content (?:blocks?|parts?)[^.]{0,80}\b(?:either|only)\b[^.]{0,60}\btext\b[^.]{0,30}\bimage(?:_url)?\b/i.test(assertion)
    && !/audio/i.test(assertion);
  if (partTypes) return "no_audio";
  const words = [assertion, ...codes.filter((c) => /audio/i.test(c))].join(" ").replace(/[_-]/g, " ");
  if (!field && !AUDIO_INPUT.test(words)) return null;
  if (e.statusCode === 413 || /too large|size limit|too big|过大/i.test(words)) return "audio_size";
  if (/too long|exceeds? (?:the )?(?:maximum )?(?:duration|length)|duration limit|length limit|过长/i.test(words)) return "audio_length";
  if (/malformed|corrupt|invalid (?:input )?audio|cannot decode|failed to decode/i.test(words)) return "audio_format";
  if (/format|codec|encoding|格式/i.test(words) && /invalid|unsupported|not supported|does not support|不支持/i.test(words)) return "audio_format";
  return field || REFUSES_AUDIO.test(words) || codes.some((c) => REFUSAL_CODES.has(c) || /unsupported|not[_-]supported/i.test(c)) ? "no_audio" : null;
}

/** The address itself can refuse the Responses path before any model sees the request. As
 * with listing discovery, a missing path or method is enough. On a validation error demand
 * an explicit refusal of the interface: tools, replay and thinking have their own remedies.
 * A busy relay, a bad key and a server error say nothing about its ability to take audio. */
function responsesRefusal(err: unknown): number | null {
  const answer = apiFailure(err);
  const status = answer?.statusCode;
  if (status === 404 || status === 405 || status === 410) return status;
  if (status !== 400 && status !== 422) return null;
  const raw = answer?.responseBody ?? "";
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    body = raw;
  }
  const parsed = record(body);
  const error = record(parsed?.error);
  const refused = [error?.code, parsed?.code, error?.type, parsed?.type, error?.message, parsed?.message, parsed?.error, body].some(
    (v) => typeof v === "string" && /\b(?:(?:unsupported|unknown|missing) (?:endpoint|interface|route)|(?:endpoint|interface|route|\/responses|responses api)(?: is)? (?:not (?:found|supported|available|enabled)|unsupported))\b/i.test(v.slice(0, REFUSAL_CHARS).replace(/[_-]/g, " ")),
  );
  return refused ? status : null;
}

/**
 * `attempt`'s events: its finish also says how many reasoning tokens the upstream reported (0: none), and whether the vendor's content
 * filter ended the answer (`heldBack`). `begun`, once and before any
 * other: the vendor has begun to generate — it took the request and reported its usage (Anthropic's `message_start`: `usage`, the
 * input it counted) or sent the first of the answer. From there it may charge for the request whatever happens.
 */
type AttemptEvent =
  | Exclude<ModelEvent, { type: "finish" } | { type: "replay_lowered" }>
  | (Omit<Extract<ModelEvent, { type: "finish" }>, "toolsRefused"> & { reasoningTokens: number; heldBack: boolean })
  | { type: "begun"; usage: ModelUsage | null };

/** The stream's own parts, which say nothing of the vendor: its start, a step's, a failure, a keep-alive. */
const BEFORE_THE_VENDOR: ReadonlySet<StreamPart["type"]> = new Set(["start", "start-step", "error", "abort", "ping", "raw"]);

/**
 * What Anthropic's `message_start` says the request used so far (its usage, as the adapter passes it on), in the gateway's terms:
 * the input with what was read from the cache and written to it, as `usageOf` counts it at the finish. Null: it said no input, or
 * none yet — no request has 0 tokens of it: a relay that fills the count in at the end.
 */
function startUsage(metadata: unknown): ModelUsage | null {
  const raw = record(record(record(metadata)?.anthropic)?.usage);
  const count = (n: unknown): number | undefined => (typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : undefined);
  const input = count(raw?.input_tokens);
  if (input === undefined) return null;
  const read = count(raw?.cache_read_input_tokens);
  const written = count(raw?.cache_creation_input_tokens);
  const inputTokens = input + (read ?? 0) + (written ?? 0);
  if (inputTokens === 0) return null;
  return {
    inputTokens, outputTokens: count(raw?.output_tokens) ?? 0,
    ...(read === undefined ? {} : { cachedInputTokens: read }), ...(written === undefined ? {} : { cacheWriteTokens: written }),
  };
}

/** Whether `err` is the upstream answering 400 or 422 (looking through causes): a request it will not take as it is. */
function rejected(err: unknown): boolean {
  const seen = new Set<unknown>();
  for (let e: unknown = err; e != null && !seen.has(e); e = (e as { cause?: unknown }).cause) {
    seen.add(e);
    if (APICallError.isInstance(e)) return e.statusCode === 400 || e.statusCode === 422;
  }
  return false;
}

/**
 * Whether a request of `call` that sends `sent` sends an earlier reply's tool use in the protocol's own form: it carries a
 * replay, sends the tools, they offer every tool it calls, and it was not lowered already.
 */
const sendsReplay = (call: ModelCall, sent: readonly OptionalField[], lowered: boolean): boolean =>
  !lowered && sent.includes("tools") && carriesReplay(call.messages) && offersReplayed(call);

/**
 * The call as events: one attempt (`attempt`), and when the upstream refused an optional field it sent
 * (`OptionalField`) before anything came back, one more without it — the refusal remembered for the call's upstream, in
 * this process and for the hour (`ROUTE_MEMORY_MS`), once that one answered: finished as the model meant
 * to, with visible text or a whole tool call (`learn`). A refusal for some other reason, which fails the retry too, teaches
 * nothing, and nothing is ever written anywhere. The off value on Responses is also left out once after a 400 or 422 that
 * names nothing, unless the model took it within the hour (`namesNothing`, `Refusals.tookOff`). Every fallback, a call made
 * again in this one's place included (`ModelCall.sends`), shares `MAX_SENDS` sends, and an answer teaches only the last
 * request's one change. Tools are never left out of a call with `steps`. A call that offered tools and did not send
 * them finishes `toolsRefused`. A model that stopped for length with no answer (no text that shows anything, no tool
 * call with an input), having reasoned — reasoning came, or the upstream reported reasoning tokens — ends
 * `thinking_exhausted`, with the usage it reported, instead of finishing. An answer its vendor's content filter ended with nothing in it
 * ends `answer_refused`, likewise; with something in it, it stands as far as it goes.
 *
 * A vendor's refusal of the content (`contentRefusal`) is read before every rule below and ends the call at once: the same content asks
 * for the same refusal whatever field, replay or recording is left out, and it says nothing about any of them.
 *
 * A refusal of the audio alone replaces it with the label once, before deciding about the model or fields. The
 * resulting request still gets the ordinary fallbacks below. An upstream that does not serve the model on this
 * interface (`refusalOf`) ends the call `model_refused` at once: nothing is lowered, left out or remembered — but words rejecting an
 * optional field (`FIELD_REJECTED`) are about that field, and handled as they always were.
 *
 * A request that carried PDFs and is refused as it was sent (400, 413 or 422, before anything came back) is made once more with a line in
 * each one's place (`withoutPdfs`): one damaged file, or one too long after all, must not end every reply after it. At once when the refusal
 * speaks of a file or of the length; one that says neither goes through the rules below first, and the PDFs go with the last send left.
 *
 * Next, a request that sent an earlier reply's tool use in its own form (`sendsReplay`) and was answered 400 or
 * 422 before anything came back is made once more with that replay lowered (`replay_lowered`, counted by the caller):
 * that is the request the conversation makes with no replay, and it gets all of the above as any call does — its own
 * refusal of a field included. Nothing is remembered of the first one, nor is any field taken for refused by it.
 *
 * Before all of this, a request that carried cache hints (`ModelCall.cachePrefix`, on Anthropic) and failed before the vendor began
 * may be made once more as the call without them would be, with the same tools and replay (`hintsAt`): a hint never costs a reply, and
 * only that plain request says anything about the model, its tools, a field or the length of the input. Once the vendor began, nothing
 * is asked again: no error from inside a stream is one any rule here asks again for, so that attempt is the call's last. On a
 * deployment that caches prompts its failure carries the usage the vendor reported as it began — only when text or thinking had come:
 * before that the vendor's own count of output is no measure (Anthropic says 1 ahead of the first word), and `onBegun` alone was told.
 * What a vendor counted as it broke off (an OpenAI-compatible stream that ends without its finish) goes with the failure either way
 * (`attempt`). Who pays for it is the caller's to say.
 */
async function* streamCall(call: ModelCall, fetchFor: (sent: readonly OptionalField[]) => typeof globalThis.fetch, refusals: Refusals, caches: PromptCaches, systemTurns: PromptCaches, opening?: (tools: boolean) => void): AsyncGenerator<ModelEvent> {
  /** What the vendor reported for the attempt that failed after it began, kept on a deployment that caches prompts alone (off: as before). */
  let reported: ModelUsage | null = null;
  /** Text or thinking came. A tool call opened or half written is nothing a person got, and the reply is tried again by itself after it. */
  let wrote = false;
  try {
    call.signal.throwIfAborted();
    const left = refusals.of(call.upstreamId);
    // Refusing one value says nothing about another. Remember a successful omission under that level
    // alone, with the same bound and eviction as the other fields. No upstream id: remember nothing.
    const modelId = call.upstreamId === undefined ? undefined : JSON.stringify([call.upstreamId, call.protocol, call.baseUrl, call.model]);
    const effortId = modelId === undefined ? undefined : `${modelId}\0effort:${call.reasoning}`;
    if (refusals.of(modelId).has("thinking")) left.add("thinking");
    if (refusals.of(effortId).has("effort")) left.add("effort");
    /** The fields that may be left out on a refusal: all but the tools of a later round. */
    const droppable = (field: OptionalField) => field !== "tools" || !laterRound(call);
    /** Whether the call asks for its level in a field of its own: a request that leaves that field out does not say it. */
    const wantsEffort = optionalFields(call, new Set()).includes("effort");
    /** A request that carries the off value itself (Responses, and Chat where the model takes it so), which a reasoning model there may not know. */
    const offSent = (sent: readonly OptionalField[]) => ((call.protocol === "openai_responses" && call.reasoning === "none") || saysChatOff(call)) && sent.includes("effort");
    /** The sends left for this call, shared with a call made again in its place (`ModelCall.sends`). */
    const budget = call.sends ?? { left: MAX_SENDS };
    /**
     * What the latest request changed from the one before it, the one change it made: a field left out, the recording replaced,
     * the replay lowered or the cache hints dropped. Only an answer to it can teach, and only that change.
     */
    let changed: OptionalField | "audio" | "replay" | "hints" | null = null;
    /** The replay was lowered after the upstream refused the request carrying it. */
    let lowered = false;
    let retry = false;
    let omitted: AudioOmission | null = null;
    /** The PDFs were taken out of the call. */
    let pdfsOut = false;
    let hints = call.protocol === "anthropic" && !caches.refuses(modelId) ? call.cachePrefix : undefined;
    /** This request is the one made in place of a hinted one that failed: the same in everything but the hints. */
    let unhinted = false;
    /** The system's last words go as a turn of the system's own (`lastSystemWords`), until a request with one fails. */
    let ownTurn = lastSystemWords(call) !== null && !systemTurns.refuses(modelId);
    /** They had a turn of their own in this call, and stand under their label now. */
    let relabelled = false;
    /** This request is the one made in place of one with such a turn, by a model not known to take it: an answer to it says that it does not. */
    let doubted = false;
    /**
     * The latest request answered (`answered`): the call's own listener is told, and its one change is kept — a field it left
     * out, for the hour (`Refusals`), a recording refused as such, for the route (`refusedAudio`). A lowered replay or dropped
     * hints teach nothing here; nothing is ever written anywhere.
     */
    const learn = (): void => {
      call.onAnswered?.();
      if (changed === "audio") {
        if (omitted === "no_audio") refusedAudio(call);
        return;
      }
      if (changed === null || changed === "replay" || changed === "hints") return;
      refusals.add(changed === "effort" ? effortId : changed === "thinking" ? modelId : call.upstreamId, changed);
    };
    for (;;) {
      const sent = optionalFields(call, left);
      const fetch = fetchFor(sent);
      if (!retry && !lowered && !omitted && !unhinted && !pdfsOut && !relabelled) opening?.(sent.includes("tools"));
      const toolsRefused = offersTools(call) && !sent.includes("tools");
      const native = sendsReplay(call, sent, lowered);
      let started = false;
      /** The vendor began this attempt (`begun`). */
      let begun = false;
      let answered = false;
      let thought = false;
      // The planner knows the base64 lengths, but only here do we have the actual JSON,
      // including the system text, tools and this round's replay. Check after every adapter
      // rewrite and before the guarded fetch. Remember a local refusal across the SDK's error
      // wrapping so the sender gets the size reason and no route learns a refusal.
      let tooLarge = false;
      /** This request went out with the recording in it. */
      let audioSent = false;
      const send: typeof fetch = hasAudio(call) ? (input, init) => {
        if (typeof init?.body !== "string") throw new ModelError("provider_unavailable");
        if (Buffer.byteLength(init.body) > CALL_ATTACHMENT_MAX_BYTES) {
          tooLarge = true;
          throw new ModelError("provider_unavailable");
        }
        audioSent = true;
        return fetch(input, init);
      } : fetch;
      // An address the guard refused or a connection that failed never saw the hints.
      let reached = false;
      const sendHinted: typeof fetch = async (input, init) => {
        const answer = await send(input, init);
        reached = true;
        return answer;
      };
      // Counted before it goes: a call made again in another's place with nothing left sends nothing.
      if (budget.left <= 0) throw new ModelError("provider_unavailable");
      budget.left -= 1;
      try {
        for await (const event of attempt(call, hints ? sendHinted : send, left, native, hints, ownTurn)) {
          if (!started && !begun && hasAudio(call)) call.onAudioSent?.();
          if (event.type === "begun") {
            begun = true;
            // Only a request that differs in the hints alone can say they were at fault. A later success,
            // with a shorter replay or without the tools, cannot. A vendor that began took the request as it was.
            if (hints || unhinted) caches.learned(modelId, !unhinted);
            if (ownTurn || doubted) systemTurns.learned(modelId, ownTurn);
            if (event.usage !== null) call.onBegun?.(event.usage);
            if (call.cachePrefix !== undefined) reported = event.usage;
            continue;
          }
          if (!started && wantsEffort && !sent.includes("effort")) call.onEffortLeftOut?.();
          started = true;
          if (event.type === "text" || event.type === "reasoning") wrote ||= event.delta !== "";
          if (event.type === "finish") {
            reported = null;
            const { usage, truncated, reasoningTokens, toolCalls, assistant } = event;
            if (truncated && !answered && (thought || reasoningTokens > 0)) throw new ModelError("thinking_exhausted", undefined, usage ?? undefined);
            if (event.heldBack && !answered) throw new ModelError("answer_refused", undefined, usage ?? undefined);
            // An answer: finished as the model meant to, with words or a whole tool call. A finish at the length limit is none.
            if (answered && !truncated) {
              if (offSent(sent)) refusals.takeOff(effortId);
              learn();
            }
            yield { type: "finish", usage, truncated, toolCalls, assistant, ...(toolsRefused ? { toolsRefused: true as const } : {}) };
            return;
          }
          if (event.type === "text") answered ||= hasVisibleText(event.delta);
          else if (event.type === "tool_call") answered ||= event.call.input !== null; // a call cut short is no answer
          // (A call being written is neither an answer nor thought: only what the status shows meanwhile.)
          else if (event.type === "reasoning") thought = true;
          yield event;
        }
        return;
      } catch (err) {
        const content = call.signal.aborted ? null : contentRefusal(err, started);
        if (content !== null) throw new ModelError(content.code, content.status);
        // A turn of their own for the system's words only makes an answer better. Where the request with one fails, the call begins again
        // as if there had been none: that request counts for nothing, and whatever follows goes as it always has.
        doubted = ownTurn && !systemTurns.takes(modelId);
        if (ownTurn && !begun && !started && !call.signal.aborted && mayBeSystemTurn(err, !doubted)) {
          ownTurn = false;
          relabelled = true;
          budget.left += 1;
          continue;
        }
        doubted = false;
        /** Another request may still be sent for this call: not after it was stopped, and `MAX_SENDS` at most in all. */
        const another = !call.signal.aborted && budget.left > 0;
        const dropPdfs = (): void => {
          pdfsOut = true;
          call = { ...call, messages: withoutPdfs(call.messages) };
          call.onPdfsOmitted?.(laterRound(call));
        };
        /**
         * A recording goes to the upstream once per plan: a request made again in place of one that carried it carries its name
         * alone (`read_failed`: the model did not hear it this time). Such a request changes more than its own fallback, so no
         * answer to it teaches anything. True when the recording did not go, and the fallback is the request's one change. On the last
         * send left a PDF goes the same way, when the refusal named nothing that explains it (`guess`).
         */
        const alone = (guess = false): boolean => {
          const last = guess && budget.left === 1 && hasPdf(call);
          if (last) dropPdfs();
          if (!audioSent || !hasAudio(call)) return !last;
          omitted = "read_failed";
          call = { ...call, messages: withoutAudio(call.messages) };
          call.onAudioOmitted?.("read_failed");
          return false;
        };
        const blamed = hints !== undefined && reached && !begun && !call.signal.aborted ? hintsAt(err, caches.takes(modelId)) : null;
        unhinted = blamed !== null && another;
        if (unhinted) {
          if (blamed === "refused") caches.learned(modelId, false);
          hints = undefined;
          changed = alone() ? "hints" : null;
          continue;
        }
        if (blamed !== null) throw err;
        // An audio refusal can carry model_not_supported and echo the entire tools array. Decide it
        // before either classifier and keep the replay and every offered tool on the one label retry.
        // A repeated audio error after the replacement cannot justify another retry or tell us
        // anything about the model. An independent error on that same request still can.
        const reason: AudioOmission | null = tooLarge ? "audio_size" : omitted !== null || hasAudio(call) ? audioRejection(err, call.model) : null;
        // A recording visiting Responses has one more way to get through. Before any output
        // let the worker rebuild the original Chat turn, still with the clip. Once a tool has
        // run, or the clip itself was malformed or too large, the ordinary label retry stands.
        const canReturn = call.returnToChat && call.protocol === "openai_responses" && !started && !call.signal.aborted && !omitted && hasAudio(call);
        if (reason !== null) {
          if (omitted !== null || started || !another) throw err;
          if (canReturn && reason === "no_audio") throw new RecordingRefused(apiFailure(err)!.statusCode!);
          omitted = reason;
          call = { ...call, messages: withoutAudio(call.messages) };
          call.onAudioOmitted?.(reason);
          changed = "audio";
          continue;
        }
        // A permanent refusal of the model on this interface is thrown at once: no lowering, no field drop (§7). One rule,
        // `refusalOf`: words rejecting an optional field are that field's refusal, handled as always.
        const refusal = call.signal.aborted ? null : refusalOf(err, call.model);
        if (canReturn) {
          if (refusal) throw new RecordingRefused(refusal.status, true);
          const status = responsesRefusal(err);
          if (status !== null) throw new RecordingRefused(status);
        }
        if (refusal !== null) throw new ModelError("model_refused", refusal.status);
        // Each attempt starts its own stream. After lowering replay or dropping a field, even an
        // empty stream is no longer the first request on which the worker can change the window.
        if (call.resizeOnRefusal && !started && !call.signal.aborted && !retry && !lowered && !pdfsOut && !laterRound(call)) {
          const status = inputRefusal(err);
          if (status !== null) throw new InputTooLong(status);
        }
        const withPdf = !started && !begun && another && hasPdf(call) ? refusedWithPdf(err) : null;
        if (withPdf === "pdf") {
          dropPdfs();
          alone();
          changed = null;
          continue;
        }
        // An explicit refusal of the effort needs the same request without that field. Lowering a
        // replay first would spend a request on unrelated history and leave the refused value in it.
        if (native && !started && another && rejected(err) && !refuses(err, "effort")) {
          lowered = true;
          changed = alone(true) ? "replay" : null;
          yield { type: "replay_lowered" };
          continue;
        }
        let refused = started || retry || call.signal.aborted ? undefined : sent.find((field) => droppable(field) && refuses(err, field));
        /** What is left out was named by nobody. */
        let guessed = false;
        // A relay can refuse the disabled VALUE in the spelling of the switch itself. A bare
        // "unknown parameter thinking" says nothing about whether the model needs a positive level.
        if (!started && !retry && !call.signal.aborted && call.reasoning === "none" && sent.includes("effort") && refuses(err, "thinking")) {
          const body = (apiFailure(err)?.responseBody ?? "").slice(0, REFUSAL_CHARS);
          if (/\b(?:disabled|none|off)\b/i.test(body) && !TOO_LONG.test(body)) refused = "effort";
        }
        // A relay can refuse the off value on Responses in words that name nothing (`namesNothing`; seen 2026-12-16 on a model
        // that cannot stop thinking), and so can a content filter or a passing fault. For a model not seen to take the value
        // within the hour, one request without it: the reply goes on, and what its answer shows is kept for the hour only.
        // After a recording was replaced it is not tried: that request already changed something else.
        if (refused === undefined && !started && !retry && omitted === null && !call.signal.aborted && offSent(sent) && !refusals.tookOff(effortId) && namesNothing(err, call.model)) {
          refused = "effort";
          guessed = true;
        }
        if (refused === undefined && withPdf !== null) {
          dropPdfs();
          alone();
          changed = null;
          continue;
        }
        if (refused === undefined || !another) throw err;
        left.add(refused);
        changed = alone(guessed) ? refused : null;
        retry = true;
      }
    }
  } catch (err) {
    call.signal.throwIfAborted();
    const failed = toModelError(err);
    // Its own class says what the worker does next (`InputTooLong`, `RecordingRefused`): those come before anything began.
    if (reported === null || !wrote || failed.usage !== undefined || Object.getPrototypeOf(failed) !== ModelError.prototype) throw failed;
    throw new ModelError(failed.code, failed.upstreamStatus, reported, failed.retryAfter);
  }
}

/**
 * One request of the call, as events; a failure is thrown as it came (`streamCall` makes it a `ModelError`). On Chat
 * Completions (where the SDK reads no reasoning) a delta's own reasoning field is read off the stream
 * (`ChatReasoningTap`) and comes out in its place among the text, as soon as it arrives; an answer that streamed none
 * of it before its first text and opens with `<think>` has that block taken out as reasoning (`ThinkTags`). Reasoning
 * never becomes text. One round only (the SDK's default: one step): a tool call is reported (`tool_call`; its input
 * null when the SDK found it invalid — not JSON, or a tool the call did not offer) and never run; the finish names the
 * calls and carries the round's assistant turn (`assistantTurn`), which the SDK hands over (`onStepEnd`) before it
 * gives the finish. `native`: an earlier reply's tool use goes in the protocol's own form (`sendsReplay`); else lowered. `hints`:
 * where this request tells Anthropic to cache (`ModelCall.cachePrefix`); none, the request says nothing of caching. `ownTurn`: the
 * system's last words go as a system turn (`lastSystemWords`), not under their label in the person's.
 */
async function* attempt(call: ModelCall, fetch: typeof globalThis.fetch, left: ReadonlySet<OptionalField>, native = false, hints?: ModelCall["cachePrefix"], ownTurn = false): AsyncGenerator<AttemptEvent> {
  // Ends the upstream request however this iterator ends: finished, failed, stopped, or left early by its reader.
  const own = new AbortController();
  const tap = call.protocol === "openai_chat" ? new ChatReasoningTap() : null;
  const sent = optionalFields(call, left);
  const thinking = sent.includes("thinking") ? { type: call.reasoning === "none" ? ("disabled" as const) : ("enabled" as const) } : null;
  const tools = sent.includes("tools") ? toolSet(call.tools ?? []) : undefined;
  // Tools it offers that are not sent: the text for going without them, when the call gives one.
  const bare = offersTools(call) && tools === undefined && call.systemWithoutTools !== undefined;
  const system = bare ? call.systemWithoutTools! : call.system;
  /** Chat Completions: undecided until the first text, then whether the answer is looked at for `<think>`. */
  let tags: ThinkTags | null | undefined = tap ? undefined : null;
  /** Reasoning arrived in the protocol's own field. */
  let structured = false;
  /** Chat Completions: the reasoning read off the stream so far, for the round's assistant turn. */
  const tapped: string[] = [];
  /** Reasoning the tap gives, due now: the protocol's own (`structured`), and kept (`tapped`). */
  const fromTap = (deltas: string[]): string[] => {
    if (deltas.length > 0) structured = true;
    tapped.push(...deltas);
    return deltas;
  };
  const toolCalls: ToolCall[] = [];
  /** The calls being written in this round, by the stream's id: their tool and the start of their input (`tool_input`). */
  const writing = new Map<string, { name: string; input: string }>();
  /** Each call's whole argument text as streamed (`argumentText`), where the protocol streams the model's own. */
  const argumentsOf = new Map<string, string>();
  const streamsText = STREAMS_ARGUMENT_TEXT.has(call.protocol);
  /** The vendor began (`begun` was given). */
  let begun = false;
  /** The SDK's response messages for the round, once it has them. */
  let responded: ModelMessage[] | undefined;
  // The SDK rejects a text-only answer to a required call after reporting usage,
  // before emitting the ordinary finish. That round still belongs to the reply.
  let requiredUsage: ModelUsage | null = null;
  let parts: AsyncIterator<StreamPart> | undefined;
  try {
    // An earlier reply's calls, as the wire names them: none of this answer's rounds (`withChatFields`).
    const replayed = new Set(native ? call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" ? [replayWireId(call.protocol, p.id)] : []))) : []);
    const off = call.reasoning === "none" && sent.includes("effort");
    const audio = call.protocol === "openai_responses" && (off || hasAudio(call)) ? new Map<string, string>() : undefined;
    const send = audio ? responsesFetch(fetch, audio, off) : tap ? chatFetch(fetch, tap, thinking, off && saysChatOff(call), chatRounds(call.steps), replayed) : native && call.protocol === "gemini" ? geminiReplayFetch(fetch) : fetch;
    const wire = native && tools !== undefined ? call.protocol : null;
    const words = ownTurn ? lastSystemWords(call) : null;
    const said = words === null ? call.messages : [...call.messages.slice(0, -1), { ...call.messages.at(-1)!, parts: call.messages.at(-1)!.parts.slice(0, -1) }];
    const conversation = toModelMessages(said, wire, audio, tools !== undefined);
    // Never in this answer's own rounds (`steps`): they are still growing, and the next reply shows them in another form.
    if (hints && hints.turns > 0) hintHistory(conversation, call.messages, wire, hints.turns);
    const result = streamText({
      model: languageModel(call, send),
      ...(system === "" ? {} : { instructions: hints ? hintedSystem(system, (bare ? hints.withoutTools : hints.system) ?? 0) : system }),
      messages: [...conversation, ...(words === null ? [] : [{ role: "system" as const, content: words }]), ...stepMessages(call.steps ?? [])],
      // (The SDK takes one among the messages only when told to: a caller's own text could hold one. Here it is the service's words alone.)
      ...(words === null ? {} : { allowSystemInMessages: true }),
      // Keep the SDK default on an ordinary round.
      ...(tools === undefined ? {} : { tools, ...(call.toolChoice && call.toolChoice !== "auto" ? { toolChoice: call.toolChoice } : {}) }),
      maxOutputTokens: call.maxOutputTokens,
      providerOptions: providerOptionsFor(call, left),
      abortSignal: AbortSignal.any([call.signal, own.signal]),
      maxRetries: 0,
      telemetry: { isEnabled: false },
      // Failures arrive below as `error` parts; the default handler would print them, upstream text and all.
      onError: () => {},
      onLanguageModelCallEnd: call.toolChoice === "required" ? ({ usage }) => {
        requiredUsage = usageOf(usage, call.protocol, tap?.promptCacheHits);
      } : undefined,
      onStepEnd: (step) => {
        responded = step.response.messages;
      },
    });
    parts = result.stream[Symbol.asyncIterator]();
    let next: Promise<IteratorResult<StreamPart>> | null = null;
    while (true) {
      if (tap) {
        // Reasoning ahead of every text still to come is due now, whatever the SDK is waiting for.
        const due = fromTap(tap.leading());
        for (const delta of due) yield { type: "reasoning", delta };
        if (due.length > 0) continue;
      }
      next ??= parts.next();
      const got = tap ? await Promise.race([next, tap.changed().then(() => null)]) : await next;
      call.signal.throwIfAborted();
      if (got === null) continue;
      next = null;
      if (got.done) break;
      const part = got.value;
      if (!begun && !BEFORE_THE_VENDOR.has(part.type)) {
        begun = true;
        yield { type: "begun", usage: part.type === "custom" && part.kind === "anthropic.message_start" ? startUsage(part.providerMetadata) : null };
      }
      switch (part.type) {
        case "text-delta":
          if (part.text === "") break;
          for (const delta of fromTap(tap?.beforeText() ?? [])) yield { type: "reasoning", delta };
          if (tags === undefined) tags = structured ? null : new ThinkTags();
          if (tags) for (const split of tags.push(part.text)) yield split;
          else yield { type: "text", delta: part.text };
          break;
        case "reasoning-delta":
          if (part.text !== "") yield { type: "reasoning", delta: part.text };
          break;
        case "tool-input-start":
          if (part.providerExecuted === true) break;
          writing.set(part.id, { name: part.toolName, input: "" });
          yield { type: "tool_input", name: part.toolName, input: "" };
          break;
        case "tool-input-delta": {
          if (streamsText && writing.has(part.id)) argumentsOf.set(part.id, (argumentsOf.get(part.id) ?? "") + part.delta);
          const call = writing.get(part.id);
          if (call === undefined || call.input.length >= TOOL_INPUT_HEAD || part.delta === "") break;
          call.input = (call.input + part.delta).slice(0, TOOL_INPUT_HEAD);
          yield { type: "tool_input", name: call.name, input: call.input };
          break;
        }
        case "tool-call": {
          // A call the provider ran itself (a server tool of its own, `web_search` say) is none of ours: never handed to
          // the loop, where it would be run again or counted as garbled (lane websearch, attack I7).
          if (part.providerExecuted === true) break;
          // The reasoning the tap read before the call comes out before it.
          for (const delta of fromTap(tap?.leading() ?? [])) yield { type: "reasoning", delta };
          const made: ToolCall = { id: part.toolCallId, name: part.toolName, input: part.invalid === true ? null : part.input };
          // Its own text, when it is what the input was parsed from (anything else — a repaired or re-encoded text — is not kept).
          const text = argumentsOf.get(part.toolCallId);
          if (text !== undefined && made.input !== null && sameJson(text, made.input)) withArgumentText(made, text);
          toolCalls.push(made);
          yield { type: "tool_call", call: made };
          break;
        }
        case "error":
          if (requiredUsage) throw new ModelError("provider_unavailable", undefined, requiredUsage);
          throw part.error;
        case "abort":
          throw new ModelError("provider_unavailable");
        case "finish": {
          for (const delta of fromTap(tap?.rest() ?? [])) yield { type: "reasoning", delta };
          if (tags) for (const split of tags.end()) yield split;
          const usage = usageOf(part.totalUsage, call.protocol, tap?.promptCacheHits);
          // "interrupted": the stream ended without the protocol's completion; "error": the upstream reported one. What it had counted
          // by then, it bills.
          if (part.finishReason === "interrupted" || part.finishReason === "error") throw new ModelError("provider_unavailable", undefined, usage ?? undefined);
          yield {
            type: "finish",
            usage,
            truncated: part.finishReason === "length",
            heldBack: part.finishReason === "content-filter",
            reasoningTokens: part.totalUsage.outputTokenDetails?.reasoningTokens ?? 0,
            toolCalls,
            assistant: assistantTurn(responded, tapped.join("")),
          };
          return;
        }
      }
    }
    throw new ModelError("provider_unavailable");
  } finally {
    own.abort();
    // Not awaited: a read still pending ends with the abort.
    void parts?.return?.()?.catch(() => {});
  }
}
