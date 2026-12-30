import { isRecord } from "../record.ts";
import type { Config } from "../config.ts";
import { guardedFetch, GuardGaveUp } from "../providers/guard.ts";
import { keyRefused } from "../providers/probe.ts";
import { judgeSlots, variableSiteKey, type SiteKeys } from "../site-keys.ts";
import { createSlots } from "../slots.ts";
import type { JudgeWatch } from "./watch.ts";

/**
 * The judgement model: a small upstream that answers typed questions about a piece of text with probabilities. The
 * request is `POST <url>` with `{ model, state, questions }` and the answer `{ answers }` (see `Question`). Nothing
 * here logs, and no error carries the key, the path, the state, a question or an answer.
 */

/**
 * A question about the state: a yes/no probability (`noul`), or a probability for each of a few named options. A yes/no question may
 * say what makes it a yes and what a no (`criteria`, sent as the protocol's `criteria: { "true": …, "false": … }`).
 */
export type Question =
  | { key: string; type: "noul"; instructions: string; criteria?: Readonly<{ true: string; false: string }> }
  | { key: string; type: "choice"; instructions: string; options: Readonly<Record<string, string>> };

/** What a question was answered. A probability is always a finite number in [0, 1]. */
export type Answer = { type: "noul"; p: number } | { type: "choice"; probabilities: ReadonlyMap<string, number> };

/**
 * Why a channel gave no answer, coarsely (to count, never with any text of it): the upstream refused the key (401, 403:
 * `auth`), wants money first (402: `unpaid`) or answered another status (`status`); no answer in time (`timeout`); an answer over the size cap
 * (`oversize`) or not of the protocol's shape (`shape`); the key's variable not set (`key_unset`); no place among the calls
 * in flight (`busy`: nothing was sent, and a moment later there may be one); anything else on the way — the connection, the
 * address (`network`).
 */
export type JudgeFailure = "auth" | "unpaid" | "status" | "timeout" | "oversize" | "shape" | "key_unset" | "busy" | "network";

/**
 * No channel gave an answer; `reason` is why the last one tried did not. `sent`: whether any channel's request went out — every
 * failure but a key unset (`key_unset`) and no place among the calls in flight (`busy`) is one that tried to reach the upstream.
 * `busy`: whether any channel found no place, whatever the last one's reason. Made by hand (a test's script), both follow the reason
 * unless given.
 */
export class JudgeError extends Error {
  constructor(
    readonly reason: JudgeFailure,
    readonly sent: boolean = reason !== "busy" && reason !== "key_unset",
    readonly busy: boolean = reason === "busy",
  ) {
    super("the judgement model gave no answer");
    this.name = "JudgeError";
  }
}

export interface Judge {
  /**
   * Asks `questions` about `state` in one call. A key whose answer is missing or malformed is left out of the map (the
   * caller reads that as "no answer"); so is a question that cannot be sent (`askable`), and a key asked again after the
   * first. Rejects with a `JudgeError` when every channel failed, and with the signal's reason when `signal` aborts. `optional`: nobody's
   * line needs the answer (a quiet group's question): it takes a place among the calls in flight only while at least half of them are
   * free, and never waits for one — else it is `busy`, and nothing is sent. The last places stay for the questions a line needs.
   */
  ask(state: string, questions: readonly Question[], signal?: AbortSignal, format?: "json", optional?: boolean): Promise<Map<string, Answer>>;
}

/** The most options one choice question is sent with; one with more is not sent (`askable`). */
export const MAX_CHOICE_OPTIONS = 254;
/** An answer is a few numbers; this is plenty. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** A channel had its whole time from this share of it on: what the caller did before it was asked is not the channel's. */
const WHOLE_TIME = 0.9;
/** Calls in flight at once, for the judgement alone. */
const MAX_CALLS = 32;

const isProbability = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

/** Whether `q` can be sent at all: a choice needs 1 to `MAX_CHOICE_OPTIONS` options, each with a name. */
export function askable(q: Question): boolean {
  if (q.type === "noul") return true;
  const names = Object.keys(q.options);
  return names.length > 0 && names.length <= MAX_CHOICE_OPTIONS && names.every((n) => n !== "");
}

/** The request's body: each question under its key, in an object with no prototype (a key is only ever a key). */
function bodyOf(model: string, state: string | object, questions: readonly Question[]): string {
  const sent: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const q of questions) {
    sent[q.key] =
      q.type === "noul"
        ? { type: "noul", instructions: q.instructions, ...(q.criteria ? { criteria: { true: q.criteria.true, false: q.criteria.false } } : {}) }
        : { type: "choice", instructions: q.instructions, criteria: q.options };
  }
  return JSON.stringify({ model, state, questions: sent });
}

/** How many other models one channel is told of (`onOtherModel`). */
const MAX_OTHER_MODELS = 5;
/** A name as a vendor writes one: what else an upstream may send as its model is no name, and is never handed on. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;

/**
 * The answers of a good response, and the model it says they came from (null: it names none); null when the body is not
 * `{ "answers": { … } }`, or answers none of the questions.
 */
function parse(text: string, questions: readonly Question[]): { answers: Map<string, Answer>; model: string | null } | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(json) || !isRecord(json.answers)) return null;
  const answers = json.answers;
  const out = new Map<string, Answer>();
  for (const q of questions) {
    const a = Object.hasOwn(answers, q.key) ? answers[q.key] : undefined;
    if (!isRecord(a)) continue;
    if (q.type === "noul") {
      if (isProbability(a.noul)) out.set(q.key, { type: "noul", p: a.noul });
      continue;
    }
    if (!isRecord(a.probabilities)) continue;
    const probabilities = new Map<string, number>();
    for (const name of Object.keys(q.options)) {
      const p = Object.hasOwn(a.probabilities, name) ? a.probabilities[name] : undefined;
      if (isProbability(p)) probabilities.set(name, p);
    }
    if (probabilities.size > 0) out.set(q.key, { type: "choice", probabilities });
  }
  return out.size > 0 ? { answers: out, model: typeof json.model === "string" && MODEL_NAME.test(json.model) ? json.model : null } : null;
}

export function createJudge(
  config: NonNullable<Config["judge"]>,
  /**
   * `keys`: the site's key lookup (src/site-keys.ts), which the app gives: each channel has its own use — the slot of its address's
   * host (`judgeSlots`: stable when the channels swap places) —, whose key is the back office's for that slot, else the channel's
   * deployment variable.
   * Without it a channel's key is the variable of its name in `env` (default the process's), never one of the service's own secrets.
   * `watch`: told how each call to a channel ended (watch.ts).
   * `onOtherModel`: told, once for each name, that a channel's answers come from another model than `config.model` names: its probabilities
   * are on another scale than the one the thresholds were measured on. The answers count all the same: a judgement a little off is worth
   * more than none.
   */
  opts: {
    allowInsecureLocal?: boolean;
    env?: NodeJS.ProcessEnv;
    keys?: Pick<SiteKeys, "siteKey">;
    watch?: Pick<JudgeWatch, "saw">;
    onOtherModel?: (channel: number, model: string) => void;
  } = {},
): Judge {
  const slots = judgeSlots(config.channels);
  const keyOf = (channel: { url: string; apiKeyEnv: string }): string | null =>
    opts.keys ? opts.keys.siteKey(slots[config.channels.indexOf(channel)] ?? "") : variableSiteKey(channel.apiKeyEnv, opts.env ?? process.env);
  const calls = createSlots(MAX_CALLS);
  /** The other models each channel's answers have named so far, a few at most: the names are the upstream's to make up. */
  const others = config.channels.map(() => new Set<string>());
  const fetch = guardedFetch({
    maxResponseBytes: MAX_RESPONSE_BYTES,
    timeoutMs: config.timeoutMs,
    calls,
    ...(opts.allowInsecureLocal === true ? { allowInsecureLocal: true } : {}),
  });

  /** One attempt at one channel: the answers, or why there are none. */
  async function attempt(
    channel: { url: string; apiKeyEnv: string },
    body: string,
    questions: readonly Question[],
    signal: AbortSignal | undefined,
    optional: boolean,
  ): Promise<{ answers: Map<string, Answer>; model: string | null } | JudgeFailure> {
    // The key is read now, at each attempt, as a site model's is, and never kept: one changed in the back office is used by the next.
    const key = keyOf(channel);
    if (key === null) return "key_unset";
    // Read and taken in the same turn of the event loop (the guard takes its place before its first wait): no other call comes between.
    if (optional && MAX_CALLS - calls.inProgress() < MAX_CALLS / 2) return "busy";
    const bound = AbortSignal.timeout(config.timeoutMs);
    try {
      const res = await fetch(channel.url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json; charset=utf-8" },
        body,
        signal: signal ? AbortSignal.any([signal, bound]) : bound,
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {});
        return keyRefused(res.status) ? "auth" : res.status === 402 ? "unpaid" : "status";
      }
      return parse(await res.text(), questions) ?? "shape";
    } catch (err) {
      // This attempt's time, or the guard's wait for progress, ran out; or the guard's size cap, or no place among its calls; or anything else.
      if (bound.aborted || (err instanceof GuardGaveUp && err.gaveUp === "stalled")) return "timeout";
      if (err instanceof GuardGaveUp && err.gaveUp !== "redirect") return err.gaveUp === "busy" ? "busy" : "oversize";
      return "network";
    }
  }

  return {
    async ask(state, questions, signal, format, optional = false) {
      signal?.throwIfAborted();
      // What can be sent, each key once (the first question asked under it).
      const keys = new Set<string>();
      const sendable = questions.filter((q) => {
        if (!askable(q) || keys.has(q.key)) return false;
        keys.add(q.key);
        return true;
      });
      if (sendable.length === 0) return new Map();
      // The group bench used a JSON object as state. All existing callers send strings, including transcripts
      // which happen to be valid JSON. Only an explicit request may change their wire representation.
      const sentState: string | object = format === "json" ? JSON.parse(state) : state;
      let failure: JudgeFailure = "network";
      let sent = false;
      let busy = false;
      for (const [i, channel] of config.channels.entries()) {
        const started = performance.now();
        const got = await attempt(channel, bodyOf(channel.model ?? config.model, sentState, sendable), sendable, signal, optional);
        // The caller gave up: that is its abort, not a channel's failure, and no other channel is tried. Only when the channel had its whole
        // time was it silent: a caller waits as long as its channels may take together, so its own end comes with the last one's.
        if (signal?.aborted) {
          if (typeof got === "string" && performance.now() - started >= config.timeoutMs * WHOLE_TIME) opts.watch?.saw(i, "timeout");
          signal.throwIfAborted();
        }
        opts.watch?.saw(i, typeof got === "string" ? got : null);
        if (typeof got !== "string") {
          if (got.model !== null && got.model !== config.model && !others[i]!.has(got.model) && others[i]!.size < MAX_OTHER_MODELS) {
            others[i]!.add(got.model);
            opts.onOtherModel?.(i, got.model);
          }
          return got.answers;
        }
        failure = got;
        if (got === "busy") busy = true;
        else if (got !== "key_unset") sent = true;
      }
      throw new JudgeError(failure, sent, busy);
    },
  };
}
