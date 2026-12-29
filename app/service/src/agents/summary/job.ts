import type { Tx } from "../../db.ts";
import type { Config } from "../../config.ts";
import { AppError } from "../../errors.ts";
import { weight } from "../../metering/tokens.ts";
import { passingFailure } from "../../models/gateway.ts";
import { allowanceRefuses, callsAtCap, memoryCall, type MemoryCallDeps, type MemoryCallReport } from "../../memory/call.ts";
import { shown } from "../../memory/review.ts";
import { count } from "../../memory/stats.ts";
import { labelledEntry, toAttachment } from "../context.ts";
import { attachmentLabel, entryText, minimalTokens } from "../runtime/context.ts";
import { namesakesHere, sayWhich } from "../names.ts";
import { drawMark, NO_NAMESAKES, speakerRole } from "../runtime/prompt.ts";
import { placeOf, type Place } from "../../social/place.ts";
import { liveAgent, lockAgent } from "../store.ts";
import { atLongest, callPerson, capped, hasItems, mapItems, noItems, parseSummary, shownForm, summaryInput, summarySystem, whoIn, type Sections, type Speaker } from "./prompt.ts";
import {
  peopleNow,
  readAttempt,
  readPlaced,
  readSummary,
  settleAttempt,
  summaryBase,
  writeAttempt,
  writeSummary,
  type AttemptState,
  type PlacedMessage,
  type PlacedReader,
  type Summary,
} from "./store.ts";

/**
 * One rolling-summary job (README "The rolling summary"; queued after a reply by agents/port-impl.ts `finish`, run by the
 * memory reviewer's scheduler, memory/reviewer.ts, one job per Agent at a time within its cap): the messages of the pair
 * that a reply's context left out are folded, by ONE memory call (memory/call.ts `memoryCall`: its own `agent_runs` row of
 * purpose `memory`, held and settled on the memory allowance the site pays — or, on a model of the owner's own provider,
 * nothing), into the pair's summary, updated in place. Who said what is never text: the call names each speaker by a key
 * of the roster it is given (keys only for the senders of its messages and the speakers of the old summary it is given
 * back), and what is stored is the account each key stands for (prompt.ts), held to the cap as a reply would be shown it.
 *
 * When to call, and what after a call that wrote nothing, is the pair's attempt state, kept in the database (migration 059,
 * store.ts `AttemptState`): when it may be asked again (`not_before`), its failures in a row and how far the window that
 * failed reaches, the most messages its next window takes. One function decides whether to call (`shouldCall`), one what
 * a call that wrote nothing leaves (`afterFailure`), one what a write leaves (`afterWrite`); the window is claimed under the
 * pair's lock before the call is made: neither another process nor this one after a restart pays for it again meanwhile.
 * Nothing in process memory decides. Every window gets through or is set aside by rule: a failure that keeps coming back
 * halves the window down to `SUMMARY_MIN_WINDOW` messages, and one of those that fails three more times is set aside.
 *
 * Fail closed: a call that could not be made, failed, was abandoned, or answered nothing in the asked shape changes no
 * summary, nor does one that arrives once the pair has moved on (a new topic, the Agent out of the group or added back,
 * another write). An answer of the four lists, all empty, is no failure: nothing in the window was worth keeping, and what
 * the summary covers moves past it, its items as they were (for a long window, only when it says so twice in a row). Nothing
 * of any text is logged: counters only (memory/stats.ts).
 */

export type GistOutcome = import("../diagnostics.ts").RunDiagnostics["gist_outcome"];

export interface SummaryJob {
  /** The reply whose lane decides whether a group summary can use the owner's provider. */
  replyId?: string;
  /** Present only while a reply is waiting. The reviewer resolves it once it has given the slot back. */
  waiting?: { after: number; stop: AbortSignal; started: (upto: number) => void; outcome: GistOutcome; done: (outcome: GistOutcome) => void };
  kind: "summary";
  agentId: string;
  conversationId: string;
  /** The last place (agents/summary/store.ts) the reply's context left out: what is to be covered up to. */
  upTo: number;
}

export interface SummaryContext {
  /** The service is stopping: a call under way is abandoned and nothing is written (its claim lapses by itself). */
  closing: AbortSignal;
}

/** A memory call's dependencies, and the clock the job decides by (the wall clock unless given). */
export type SummaryDeps = MemoryCallDeps & { now?: () => number };

/** The most messages one job reads; the rest waits for the next job. */
export const SUMMARY_MAX_MESSAGES = 200;
/** The most weight a fold is shown of one message: what somebody pasted leaves the window for good, and only the writer still reads it. */
export const FOLD_MESSAGE_WEIGHT = 4_000;
/** The fewest messages a halved window takes (`nextWindow`). */
export const SUMMARY_MIN_WINDOW = 10;

/** The wait after the `failures`-th call in a row that wrote nothing: five minutes, doubling each time, at most a day. */
export const backoffMs = (failures: number): number => Math.min(5 * 60_000 * 2 ** Math.max(0, failures - 1), 24 * 60 * 60_000);

/** The longest wait after a transient failure (`afterFailure`): a provider back from an outage is asked within this. */
export const TRANSIENT_BACKOFF_MAX_MS = 60 * 60_000;
/** How long one window may fail transiently in a row before its failures count as its own (`afterFailure`). */
export const TRANSIENT_FOR_MS = 24 * 60 * 60_000;
/**
 * The most a gap between two transient failures of one run counts toward `TRANSIENT_FOR_MS`: twice the longest wait
 * between them. Longer, the pair was quiet (no job asked), and that is no evidence the provider was failing.
 */
export const TRANSIENT_GAP_MS = 2 * TRANSIENT_BACKOFF_MAX_MS;

/**
 * The wait after a transient failure, its run having been failing for `ranMs`: as long — five minutes at least, an hour at
 * most (5, 5, 10, 20, 40, 60, 60… minutes on a busy pair: doubling, as `backoffMs`, from the run's own length).
 */
export const transientBackoffMs = (ranMs: number): number => Math.min(TRANSIENT_BACKOFF_MAX_MS, Math.max(5 * 60_000, ranMs));

/**
 * Whether a started call that failed failed for a reason that clears by itself (a transient failure): the provider's 5xx,
 * 408 (timeout) or 429 (too many requests) — the statuses the standard retry policies retry —, or no status at all (a
 * network failure, a timeout, a stream cut short), or a failure the call did not name. Any other 4xx (but 401/403: a key
 * refused, and 404/405: the model or the address gone — both `no_model`, `outcomeOf`), and an answer the model ended with
 * nothing usable in it, are the window's own.
 */
export function isTransient(report: Pick<MemoryCallReport, "failure" | "upstreamStatus">): boolean {
  return report.failure === undefined || passingFailure(report.failure, report.upstreamStatus);
}

/** The most messages the window after one of `tried` messages that could not be summarised whole takes: half, at least `SUMMARY_MIN_WINDOW`. */
export const nextWindow = (tried: number): number => Math.max(SUMMARY_MIN_WINDOW, Math.floor(tried / 2));

/** How long a claim holds its window: the call's own deadline and a minute. A process that dies mid-call gives it back then. */
const claimMs = (config: Pick<Config, "agentRunTimeoutMs">): number => config.agentRunTimeoutMs + 60_000;

/** Whether the pair's attempt state lets it be asked at `now` (none: yes). */
export const due = (state: AttemptState | null, now: number): boolean => state === null || state.notBefore === null || now >= state.notBefore;

/**
 * THE decision: whether the job calls now — the pair is due (`due`: `now` is at or past its `not_before`), and the window is
 * worth a call: what it folds in weighs, as a reply would show it, at least `minFoldWeight`, or it is full (cut at its size,
 * so that a long run of one-word lines cannot hold back what comes after it).
 */
export const shouldCall = (state: AttemptState | null, now: number, window: { material: number; full: boolean }, minFoldWeight: number): boolean =>
  due(state, now) && (window.full || window.material >= minFoldWeight);

/** Failures in a row before each next one halves the window; failures at the floor before the window is set aside. */
export const FAILURES_BEFORE_HALVING = 3;
export const FAILURES_AT_FLOOR = 3;

/**
 * Whether `state`'s failure streak is that of the window starting at `start`: a window failed reaching up to `failedUpto`,
 * and `start` is before it — the same window, or the rest of it once a halved part of it got through. A window that starts
 * at or past it is a new one: its streak starts over (`carried`). The end of a window is no mark of it: a window that is not
 * full grows with every message posted, and what keeps failing in it is still there.
 */
const inStreak = (state: AttemptState | null, start: number): boolean => state !== null && state.failedUpto !== null && start < state.failedUpto;

/** `state` as the window starting at `start` carries it: whole in its streak; else only when it is due and what was ever set aside. */
const carried = (state: AttemptState | null, start: number): AttemptState =>
  inStreak(state, start)
    ? state!
    : {
        failedUpto: null,
        failures: 0,
        floorFailures: 0,
        emptyAnswer: false,
        notBefore: state?.notBefore ?? null,
        windowMessages: null,
        skippedMessages: state?.skippedMessages ?? 0,
        ...NO_TRANSIENT_RUN,
      };

/** No run of transient failures. */
const NO_TRANSIENT_RUN = { transientLast: null, transientMs: 0 } as const;

/** Whether a run of transient failures has failed a day in a row: from then on its failures are the window's own. */
const turnedOwn = (s: Pick<AttemptState, "transientMs">): boolean => s.transientMs >= TRANSIENT_FOR_MS;

/**
 * Why a call wrote nothing, for the rule (`afterFailure`): the window's own — `failed` (the call failed for a reason that
 * does not clear by itself: a 4xx that is not a key refused, as a moderation refusal comes, or the model's own failure),
 * `unusable` (answered, not in the asked shape, cut at its limit, or ended by a content filter), `too_big` (the input
 * does not fit the model), `empty` (a long window answered with nothing, doubted once) —; `transient`, a failure that
 * clears by itself (`isTransient`: a 5xx, 408 or 429, a network failure, a timeout); or `no_model`, no fault of the window:
 * nothing to call it on (none configured, a choice not allowed, a saved key that cannot be opened, a key or an address the
 * provider or the guard refused, a model or an address the provider does not have: 404, 405).
 */
export type FailureKind = "failed" | "unusable" | "too_big" | "empty" | "transient" | "no_model";

/**
 * THE failure rule: what the pair's state becomes after the call of the claim `lease` wrote nothing on a window of `n`
 * messages ending at `upto` (`full`: cut at its size), at `now` — and whether that window is set aside:
 * - every failure but a transient one is one more in a row, and the pair waits `backoffMs` of them;
 * - the window's own: from the `FAILURES_BEFORE_HALVING`-th in a row each halves the next window (`nextWindow`, down to
 *   `SUMMARY_MIN_WINDOW`); an input too big, or an unusable answer for a full window, halves it at once; a failure made at
 *   the floor counts there too, and the `FAILURES_AT_FLOOR`-th of those sets the window aside;
 * - `transient`: it never halves, never sets aside and counts no failure; the pair waits as long as the run of them has
 *   been failing, at most `TRANSIENT_BACKOFF_MAX_MS` (`transientBackoffMs`) — so a provider back from an outage is asked
 *   within an hour, the window whole. A run is failing time IN A ROW on the window (`transientMs`): each gap since the run's
 *   last failure (`transientLast`) counts, at most `TRANSIENT_GAP_MS` — a quiet pair (no job asked) is no evidence the
 *   provider was failing, so an old blip does not make a later outage a day long. Only once the run has failed
 *   `TRANSIENT_FOR_MS` is the next one counted as the window's own (`failed`), and every one after it until a write passes
 *   the window: one input a provider always answers with a 500 is cornered and set aside like any other — on a quiet pair
 *   too, since every gap counts up to two hours;
 * - `no_model`: the backoff only — it never halves and never sets anything aside;
 * - the window that failed reaches as far as the furthest that did (`failedUpto`), and the streak lasts until a write
 *   passes it (`afterWrite`). A failure of the window's own ends a run of transient ones.
 * Pure.
 */
export function afterFailure(lease: AttemptState, failed: { kind: FailureKind; n: number; full: boolean; upto: number }, now: number): { next: AttemptState; setAside: boolean } {
  const failedUpto = Math.max(lease.failedUpto ?? failed.upto, failed.upto);
  let run: Pick<AttemptState, "transientLast" | "transientMs"> = NO_TRANSIENT_RUN;
  if (failed.kind === "transient") {
    const gap = lease.transientLast === null ? 0 : Math.min(Math.max(0, now - lease.transientLast), TRANSIENT_GAP_MS);
    run = { transientLast: now, transientMs: Math.min(TRANSIENT_FOR_MS, (lease.transientLast === null ? 0 : lease.transientMs) + gap) };
    if (!turnedOwn(lease) && !turnedOwn(run)) {
      return { next: { ...lease, failedUpto, notBefore: now + transientBackoffMs(run.transientMs), ...run }, setAside: false };
    }
  }
  // A day of transient failures in a row on this window: from now on as its own (the run is kept, so the next one is too).
  const kind: Exclude<FailureKind, "transient"> = failed.kind === "transient" ? "failed" : failed.kind;
  const failures = lease.failures + 1;
  const ours = kind !== "no_model";
  const atFloor = lease.windowMessages !== null && lease.windowMessages <= SUMMARY_MIN_WINDOW;
  const floorFailures = ours && atFloor ? lease.floorFailures + 1 : lease.floorFailures;
  const halve = ours && (kind === "too_big" || (kind === "unusable" && failed.full) || failures >= FAILURES_BEFORE_HALVING);
  return {
    next: {
      failedUpto,
      failures,
      floorFailures,
      emptyAnswer: kind === "empty",
      notBefore: now + backoffMs(failures),
      windowMessages: halve ? nextWindow(failed.n) : lease.windowMessages,
      skippedMessages: lease.skippedMessages,
      ...run,
    },
    setAside: ours && floorFailures >= FAILURES_AT_FLOOR,
  };
}

/**
 * What the pair's state becomes after a write ending at `upto` (a summary, a window folded with nothing to add, or one set
 * aside: `skipped` its messages), from the claim's `lease`, at `now`: the pair waits `intervalMs`. Inside the window that
 * failed (`failedUpto` past `upto`, and nothing set aside) the streak goes on — the rest of that window is taken at its
 * halved size, and a failure there halves again at once, so that what fails is cornered rather than met afresh; a run of
 * transient failures ends with the write (the provider answered), unless it has already turned into the window's own —;
 * past it, or after a set-aside, it starts over: the next window is whole. Pure.
 */
export function afterWrite(lease: AttemptState, upto: number, now: number, intervalMs: number, skipped = 0): AttemptState {
  const fresh = { failedUpto: null, failures: 0, floorFailures: 0, emptyAnswer: false, windowMessages: null, ...NO_TRANSIENT_RUN };
  const inside = skipped === 0 && lease.failedUpto !== null && upto < lease.failedUpto;
  return {
    ...(inside ? { ...lease, floorFailures: 0, emptyAnswer: false, ...(turnedOwn(lease) ? {} : NO_TRANSIENT_RUN) } : fresh),
    notBefore: now + intervalMs,
    skippedMessages: lease.skippedMessages + skipped,
  };
}

/**
 * What `m` weighs as a reply would show it, by the context's own rules (agents/context.ts `labelledEntry`, runtime/context.ts
 * `entryText`, `minimalTokens`): its text and its attachment's name — in a group, one of someone else's with its label
 * (`mark`: any mark, every mark is as long). Its quote is not read here: what is measured only errs on the light side.
 */
function shownWeight(m: PlacedMessage, reader: PlacedReader, mark: string | null): number {
  const role = m.senderId === reader.agentId ? ("assistant" as const) : ("user" as const);
  const entry = { role, text: entryText(m.text, null), attachments: m.attachments.map((a) => toAttachment(a, m.seq, reader.conversationId, null)) };
  const speaker = reader.group && m.senderId !== reader.agentId ? { name: m.name, handle: m.handle, role: speakerRole(m.senderId, m.kind, reader.ownerId), quoted: false } : null;
  return minimalTokens(labelledEntry(entry, speaker, mark));
}

/**
 * A message's text as the call is shown it, cleaned and cut at `maxWeight`: one file's label and its text (as before albums);
 * an album's caption first, then its files' labels in what weight is left, then 「等 N 个附件」 (design 2026-12-01 §7.2).
 */
export function lineText(m: PlacedMessage, maxWeight: number): string {
  const labels = m.attachments.map((a) => attachmentLabel({ name: a.name, image: a.inline === true }));
  // (A forward begins with what says so: its files are no more its sender's than its words are.)
  if (m.forwarded) return shown([m.text, ...labels].join(" "), maxWeight);
  // The text as stored: an Agent's reply never holds a citation (its cites are stored beside it, tools/refs.ts; one of nothing
  // but token-shaped strings keeps them as text, citing nothing: conversation.ts `postAsAgent`), and what a person typed is
  // shown as typed everywhere.
  if (labels.length < 2) return shown([...labels, m.text].filter((s) => s !== "").join(" "), maxWeight);
  const tail = `等 ${labels.length} 个附件`;
  const room = maxWeight - weight(` ${tail}`);
  const parts = m.text === "" ? [] : [shown(m.text, room)];
  for (const label of labels) {
    if (weight([...parts, label].join(" ")) > room) break;
    parts.push(label);
  }
  return shown([...parts, tail].join(" "), maxWeight);
}

/**
 * How many of a window's messages one call takes, the oldest first: at most `limit` of them and `most` in weight (one is always taken),
 * cut between places (`at`), so that when the first left for later shares its place with the last taken, that place waits whole.
 */
export function taking(at: readonly number[], weights: readonly number[], limit: number, most: number): number {
  let n = Math.min(at.length, limit);
  let total = 0;
  for (let i = 0; i < n; i++) {
    if (i > 0 && total + weights[i]! > most) {
      n = i;
      break;
    }
    total += weights[i]!;
  }
  if (n < at.length && n > 0 && at[n] === at[n - 1]) {
    const place = at[n - 1];
    while (n > 0 && at[n - 1] === place) n--;
  }
  return n;
}

/** How many jobs texts of these `weights` take, one after the other (`taking`); Infinity when one of them could take nothing. */
function jobsFor(at: readonly number[], weights: readonly number[], limit: number, most: number): number {
  let jobs = 0;
  for (let from = 0; from < weights.length; jobs++) {
    const n = taking(at.slice(from, weights.length), weights.slice(from), limit, most);
    if (n === 0) return Infinity;
    from += n;
  }
  return jobs;
}

/** The cut at which texts of these `weights` are at most `most` together: the short ones whole, the longer each as much as is left for them. */
function evenCut(weights: readonly number[], most: number): number {
  let left = most;
  const rising = [...weights].sort((a, b) => a - b);
  for (const [i, w] of rising.entries()) {
    const share = Math.floor(left / (rising.length - i));
    if (w > share) return share;
    left -= w;
  }
  return rising.at(-1) ?? most;
}

/**
 * What a fold is shown of `messages` (oldest first): the text of each, cut at `FOLD_MESSAGE_WEIGHT`, and how many it takes (`taking`), at
 * most a review's input in weight. When what waits is more than two such jobs, the longer texts are cut shorter, evenly (`evenCut`), to about
 * as few jobs as if each were cut as a review cuts it (`reviewMessageWeight`), and not at all when that saves none: between two jobs is a least interval, and until the
 * last of them every reply reads the rest in full. When the first place alone is more than one job — several long texts sent before one
 * answer — each is cut as a review cuts it: a place that is never taken would hold back everything after it. So is each when the window is
 * `smaller`, taken again because it was too much: a few long texts are no fewer by half of two hundred messages.
 */
export function foldWindow(messages: readonly PlacedMessage[], limit: number, memory: Pick<SummaryDeps["config"]["memory"], "reviewMessages" | "reviewMessageWeight">, smaller = false): { texts: string[]; n: number } {
  const most = memory.reviewMessages * memory.reviewMessageWeight;
  const at = messages.map((m) => m.at);
  const cutAt = (max: number) => {
    const texts = messages.map((m) => lineText(m, max));
    const weights = texts.map(weight);
    return { texts, weights: weights.slice(0, limit), n: taking(at, weights, limit, most) };
  };
  const long = smaller ? null : cutAt(Math.min(FOLD_MESSAGE_WEIGHT, most));
  if (long === null || long.n === 0) return cutAt(memory.reviewMessageWeight);
  const jobs = jobsFor(at, long.weights, limit, most);
  if (jobs <= 2) return long;
  const few = Math.ceil(cutAt(memory.reviewMessageWeight).weights.reduce((sum, w) => sum + w, 0) / most);
  const even = cutAt(evenCut(long.weights, few * most));
  return even.n > 0 && jobsFor(at, even.weights, limit, most) < jobs ? even : long;
}

/**
 * The call that folds `lines` (each with its sender's account) into `old`, and how its answer is read: all of it but the database and the
 * model (`runSummary`; scripts/try-window.ts). `people`: everyone the two name, as they are now.
 */
export function foldCall(
  { group, old, lines, people }: { group: boolean; old: Sections | null; lines: ReadonlyArray<{ sender: string; text: string; forwarded?: true }>; people: ReadonlyMap<string, Speaker> },
  memory: Pick<SummaryDeps["config"]["memory"], "modelEntryMax" | "summaryMaxWeight" | "reviewMaxOutputTokens">,
): { system: string; user: string; maxOutputTokens: number; read: (answer: string) => { items: Sections | null; unknown: number; empty: boolean } } {
  // The call's roster: a key for everyone it is shown — the old summary's speakers first, then the senders of its
  // messages, and nobody else —, for this call only.
  const accounts = [...new Set([...(old === null ? [] : whoIn(old)), ...lines.map((l) => l.sender)])];
  const keyOf = new Map(accounts.map((id, i) => [id, `p${i + 1}`]));
  const accountOf = new Map(accounts.map((id, i) => [`p${i + 1}`, id]));
  // The old summary as it is built on: under the keys, its texts as stored (as a reply is shown them, store.ts
  // `shownSummary`); one with no item (a window folded with nothing to add) is none.
  const before = old === null || !hasItems(old) ? null : mapItems(old, (id) => keyOf.get(id)!);
  const itemMax = Math.min(memory.modelEntryMax, memory.summaryMaxWeight);
  // What is stored is held to the cap as a reply would be shown it with the names of now and every account at its
  // longest (prompt.ts `atLongest`, `capped`): a rename since can then only cost names, which a reply's passage shortens
  // before it drops any item (prompt.ts `fitted`).
  const longest = new Map([...people].map(([id, p]) => [id, atLongest(p)]));
  return {
    system: summarySystem(group, memory.summaryMaxWeight, itemMax, lines.some((l) => l.forwarded)),
    user: summaryInput(
      Object.fromEntries(accounts.map((id) => [keyOf.get(id)!, callPerson(people.get(id)!)])),
      before,
      lines.map((l) => ({ said_by: keyOf.get(l.sender)!, text: l.text })),
    ),
    // The answer names speakers by short keys: it is no bigger than the passage it becomes, which is held to the cap;
    // twice the cap leaves room for an answer that overshoots (it is then cut).
    maxOutputTokens: Math.max(memory.reviewMaxOutputTokens, 2 * memory.summaryMaxWeight),
    // Held to its shape (prompt.ts `parseSummary`): an item whose `said_by` is absent or no key it was given goes, counted;
    // each key back to the account it stands for; then held to the cap. Valid and within the cap is all it has to be.
    read(answer) {
      const parsed = parseSummary(answer, new Set(accountOf.keys()), itemMax);
      const items = parsed.sections && capped(mapItems(parsed.sections, (key) => accountOf.get(key)!), memory.summaryMaxWeight, (x) => JSON.stringify(shownForm(x, longest)));
      return { items, unknown: parsed.unknown, empty: parsed.empty };
    },
  };
}

/**
 * Why a call wrote nothing: `unchanged` — it could not start for a reason that clears by itself (the memory allowance
 * spent, the owner's calls running at once): nothing changes, the next job looks again; else a `FailureKind` for the rule.
 * A started call that failed for its key, its account or its address (`provider_rejected`, `provider_unpaid`, `address_not_allowed`), or that the provider
 * answered 404 or 405 (the model gone upstream, an address that is wrong: no fault of the window, which no retry of it
 * mends), or that refused the model on the interface it was called through (`model_refused`), is `no_model`; one the model answered with nothing usable, or whose answer its provider held back, is `unusable`; one that failed is `transient` or
 * `failed` by `isTransient`.
 */
function outcomeOf(report: MemoryCallReport, answer: string | null): "unchanged" | FailureKind {
  if (report.refused === true || report.capped === true) return "unchanged";
  if (report.unstartable !== undefined) return report.unstartable;
  if (report.failure === "provider_rejected" || report.failure === "provider_unpaid" || report.failure === "address_not_allowed") return "no_model";
  if (report.failure === "provider_unavailable" && (report.upstreamStatus === 404 || report.upstreamStatus === 405)) return "no_model";
  if (report.failure === "model_refused") return "no_model";
  if (report.failure === "answer_refused") return "unusable";
  if (report.answered || answer !== null) return "unusable";
  return isTransient(report) ? "transient" : "failed";
}

/**
 * The job: what to read, whether to call, the call, what to keep. The window is the pair's messages placed after what its
 * summary covers (or, with none, after where the Agent may be shown the conversation from: `summaryBase`) and up to
 * `job.upTo`, at most `SUMMARY_MAX_MESSAGES` of them — or the fewer its streak allows — and at most what a review is shown
 * in weight (`reviewMessages` × `reviewMessageWeight`, each cut at `FOLD_MESSAGE_WEIGHT` or shorter: `foldWindow`), cut between places, so that an
 * exchange is never split; the rest waits for the next job. A summary written before migration 059 (text only) is none to
 * build on: the window starts where a first summary's would. One whose words did not open is left as it lies, and no window is folded
 * into it: nobody could say what it held.
 *
 * Before the window is read, the pair's state (one row: not due, nothing else is read, however many replies come
 * meanwhile). Then the window is weighed and `shouldCall` decides; then whether a call could start now (the memory
 * allowance, counted when spent; the owner's calls running at once: either refusing changes nothing); then the claim.
 * After the call: a summary written (or the window folded with nothing to add) — `afterWrite`; a call that wrote nothing —
 * `afterFailure`, and a window it sets aside is written as passed, its messages in no summary, counted.
 */
export async function runSummary(deps: SummaryDeps, job: SummaryJob, ctx: SummaryContext): Promise<void> {
  const { db, config, log } = deps;
  const { waiting } = job;
  const outcomeOfJob = (outcome: GistOutcome) => { if (waiting) waiting.outcome = outcome; };
  const now = (): number => (deps.now ?? Date.now)();
  if (ctx.closing.aborted) return;
  const agent = await liveAgent(db, job.agentId);
  if (!agent) return;
  // A social conversation is never summarised (what a stranger said is no memory of the owner's): no job is made for one (port-impl.ts
  // `finish`), and one asked for anyway does nothing. A place that cannot be read is treated as social: the job does nothing (fails closed).
  if (job.conversationId !== agent.conversationId && (await placeOf(db, job.conversationId, agent).catch((): Place => "social")) === "social") return;
  const reader: PlacedReader = { agentId: agent.id, ownerId: agent.ownerId, conversationId: job.conversationId, group: job.conversationId !== agent.conversationId, timeZone: config.siteTimezone };

  const base = await summaryBase(db, agent.id, job.conversationId);
  if (base === null) return;
  const stored = await readSummary(db, job.conversationId, agent.id);
  if (stored?.lost) return outcomeOfJob("busy");
  // A summary from before where the Agent may be shown the conversation from now (a new topic, a new stay) is no summary;
  // nor, to build on, is one of text only (written before migration 059: its speakers were text).
  // A foreground call reads for this asker too. The pair may have met long before them: even the old
  // items and their speakers would carry that earlier conversation into the writer. Keep the Agent's own
  // base for both lease checks, and start a new passage at the later line when the old one crosses it.
  const lower = Math.max(base, waiting?.after ?? 0);
  const old = stored !== null && stored.fromSeq > lower && stored.items !== null ? { ...stored, items: stored.items } : null;
  // Even a passage we cannot give this asker has already been paid for. Count only new material towards
  // the threshold, just as the reply's backlog does, or a change of asker could buy the same window again.
  const start = Math.max(lower, stored && stored.fromSeq > base && stored.items !== null ? stored.uptoSeq : 0);
  if (job.upTo <= start) return;

  const { memory } = config;
  // Not due: one row read, nothing else.
  const state = await readAttempt(db, job.conversationId, agent.id);
  if (!due(state, now())) return outcomeOfJob("busy");

  const halved = carried(state, start).windowMessages;
  const limit = Math.min(SUMMARY_MAX_MESSAGES, halved ?? SUMMARY_MAX_MESSAGES);
  // What the call is shown, read in ONE snapshot (round 2, N-5): the messages, and who everyone they and the old summary
  // name is now — so that a rename while the call runs changes nothing it was shown (and what is stored is by account). Who said a
  // line is its key; whom its words call is in the words, so of two of one name it is said there which (`sayWhich`).
  const { read, people } = await db.tx(async (t) => {
    await t.query("set transaction isolation level repeatable read, read only");
    const placed = await readPlaced(t, reader, start, job.upTo, limit + 1, old?.fromSeq);
    const namesakes = reader.group && placed.some((m) => m.mentions !== null) ? await namesakesHere(t, job.conversationId) : NO_NAMESAKES;
    const read = placed.map((m) => ({ ...m, text: sayWhich(m.text, m.mentions, namesakes) }));
    return { read, people: await peopleNow(t, reader, [...new Set([...(old === null ? [] : whoIn(old.items)), ...read.map((m) => m.senderId)])]) };
  });
  const { texts, n } = foldWindow(read, limit, memory, halved !== null);
  const full = n < read.length;
  if (n === 0) return;
  const upto = full ? read[n - 1]!.at : job.upTo;
  // A recall between the snapshot and the claim, or while the model was working, invalidates this window
  // even when there was no earlier summary. Both checks run under the conversation lock.
  const lostSource = async (t: Tx) => (await t.query(
    "select 1 from messages where conversation_id = $1 and seq = any($2::bigint[]) and removed_at is not null limit 1",
    [job.conversationId, read.slice(0, n).map(m => m.seq)],
  )).rows.length > 0;
  // What is folded in: the messages with something left once cleaned, each weighed as a reply would show it.
  const mark = reader.group ? drawMark() : null;
  const taken = read.slice(0, n).flatMap((m, i) => (texts[i] === "" ? [] : [{ sender: m.senderId, text: texts[i]!, weight: shownWeight(m, reader, mark), ...(m.forwarded ? { forwarded: true as const } : {}) }]));
  const material = taken.reduce((sum, l) => sum + l.weight, 0);
  if (taken.length === 0 || !shouldCall(state, now(), { material, full }, memory.summaryMinFoldWeight)) return;
  // A call worth making that could not start now, for a reason that clears by itself: nothing changes; the next reply's
  // job looks again.
  if (await allowanceRefuses(db, config, agent.ownerId, new Date(now()))) {
    count(db, "memory_refused_allowance");
    return outcomeOfJob("no_allowance");
  }
  if (await callsAtCap(db, config, agent.ownerId)) return outcomeOfJob("busy");
  if (waiting?.stop.aborted) return;

  // The claim, under the pair's lock (the conversation's row, then the Agent's: the order a reply takes them in): the state
  // read again and, still due and as the window was read under, the window claimed until the call's deadline and a minute.
  let claim: { lease: AttemptState; before: AttemptState | null } | null;
  try {
    claim = await db.tx(async (t) => {
      const locked = await lockAgent(t, agent.id, job.conversationId);
      if (locked.deleted || (await summaryBase(t, agent.id, job.conversationId)) !== base) return null;
      if (!sameSummary(await readSummary(t, job.conversationId, agent.id), stored) || await lostSource(t)) return null;
      const before = await readAttempt(t, job.conversationId, agent.id);
      if (!due(before, now()) || carried(before, start).windowMessages !== carried(state, start).windowMessages) return null;
      const lease: AttemptState = { ...carried(before, start), notBefore: now() + claimMs(config) };
      await writeAttempt(t, job.conversationId, agent.id, lease);
      return { lease, before };
    });
  } catch (err) {
    if (err instanceof AppError && err.status === 404) return;
    throw err;
  }
  if (claim === null) return outcomeOfJob("busy");
  // Only a committed write of real items below will change this to made. A skipped window, a stale answer and
  // an empty answer must not earn the line under a reply, even when the writer advanced its bookkeeping.
  outcomeOfJob("failed");
  const lease = claim.lease;
  const next: Omit<Summary, "items"> = { fromSeq: old?.fromSeq ?? read[0]!.at, uptoSeq: upto, ...(old?.foreign || taken.some((m) => m.forwarded) ? { foreign: true } : {}) };

  const { read: kind, ...call } = foldCall({ group: reader.group, old: old?.items ?? null, lines: taken, people }, memory);
  count(db, "summary_run");
  const report: MemoryCallReport = { answered: false };
  const answer = await memoryCall(
    deps,
    agent.ownerId,
    {
      groupReply: reader.group ? job.replyId ?? null : undefined,
      ...(waiting ? { stop: waiting.stop, onStart: () => waiting.started(upto) } : {}),
      ...call,
    },
    ctx.closing,
    report,
  );
  // The service is stopping: nothing is written; the claim lapses by itself.
  if (ctx.closing.aborted) return;
  if (report.skippedProvider || waiting?.stop.aborted) {
    if (report.skippedProvider) outcomeOfJob(null);
    await settleAttempt(db, job.conversationId, agent.id, lease, claim.before);
    count(db, "summary_dropped");
    return;
  }
  if (report.timedOut) outcomeOfJob("timeout");
  else if (report.refused) outcomeOfJob("no_allowance");
  else if (report.capped) outcomeOfJob("busy");
  const parsed = answer === null ? null : kind(answer);
  count(db, "summary_who_unknown", parsed?.unknown ?? 0);
  const answered = parsed?.items ?? null;
  // The four lists, all empty: nothing worth keeping — the summary's items stay as they are, and what it covers moves on.
  // For a window that weighs twice the threshold or more, only when it is the second such answer in a row (N4-m1): the
  // first is doubted, and asked again by the failure rule.
  const doubted = parsed?.empty === true && material >= 2 * memory.summaryMinFoldWeight && !lease.emptyAnswer;
  const items = answered !== null && hasItems(answered) ? answered : parsed?.empty === true && !doubted ? (old?.items ?? noItems()) : null;

  let skipped = 0;
  if (items === null) {
    const outcome = doubted ? "empty" : outcomeOf(report, answer);
    if (outcome === "unchanged") {
      // It clears by itself: the claim is given back as if the job had not run.
      await settleAttempt(db, job.conversationId, agent.id, lease, claim.before);
      return;
    }
    if (outcome === "no_model") {
      count(db, "summary_no_model");
      // Once a backoff step at most: the next try is that far off.
      log.warn({ agentId: agent.id, conversationId: job.conversationId }, "summary: no memory model to call (none, a choice not allowed, its key or address refused, or the provider has no such model or address); asked again after a backoff");
    } else count(db, outcome === "too_big" ? "summary_too_big" : outcome === "empty" ? "summary_empty_retried" : "summary_failed");
    const after = afterFailure(lease, { kind: outcome, n, full, upto }, now());
    if (!after.setAside) {
      await settleAttempt(db, job.conversationId, agent.id, lease, after.next);
      return;
    }
    // Set aside: the window is written as passed — the summary's items as they were — and its messages are in no summary.
    skipped = n;
  }

  const kept = items ?? old?.items ?? noItems();
  let written: boolean;
  try {
    written = await db.tx(async (t) => {
      // The conversation's row, then the Agent's (the order a reply's run takes them in): no reply reads a half-written state.
      const locked = await lockAgent(t, agent.id, job.conversationId);
      if (locked.deleted) return false;
      const base2 = await summaryBase(t, agent.id, job.conversationId);
      if (base2 !== base || waiting?.stop.aborted) return false;
      // A slow call can outlive its claim without a single change to the old summary. Match the very lease
      // settleAttempt would return, under the same locks as the claimant, before replacing either row.
      const current = await readAttempt(t, job.conversationId, agent.id);
      if (current?.notBefore !== lease.notBefore || due(current, now())) return false;
      if (!sameSummary(await readSummary(t, job.conversationId, agent.id), stored) || await lostSource(t)) return false;
      await writeSummary(t, job.conversationId, agent.id, { ...next, items: kept });
      await writeAttempt(t, job.conversationId, agent.id, afterWrite(lease, upto, now(), memory.summaryMinIntervalMs, skipped));
      return true;
    });
  } catch (err) {
    if (err instanceof AppError && err.status === 404) written = false;
    else throw err;
  }
  // The pair moved on meanwhile (a new topic, the Agent out of the group or added back, another write): its claim lapses.
  if (!written) {
    count(db, "summary_dropped");
    return;
  }
  if (kept === answered && hasItems(kept)) outcomeOfJob("made");
  count(db, skipped > 0 ? "summary_skipped" : kept === answered ? "summary_written" : "summary_nothing_new");
}

const sameSummary = (a: Summary | null, b: Summary | null): boolean =>
  a === null || b === null ? a === b : a.fromSeq === b.fromSeq && a.uptoSeq === b.uptoSeq && JSON.stringify(a.items) === JSON.stringify(b.items);
