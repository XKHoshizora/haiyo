import { isRecord } from "../record.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import { choiceInput, isCard, OFFER_CHOICES, pollInput, pollTime, START_POLL } from "../messages/card-label.ts";
import { webCitesOf, webSourcesOf } from "../messages/lookups.ts";
import type { MadeDocument } from "../attachments/making/document.ts";
import type { Made } from "../attachments/making/store.ts";
import { modelView, type Table } from "../attachments/making/table.ts";
import { cutToWeight, weight } from "../metering/tokens.ts";
import type { ReplayCall, ReplayResult, ToolSpec } from "../models/gateway.ts";
import { cleanModelText } from "../schemas.ts";
import type { ContextEntry, ReplayRound } from "./runtime/context.ts";
import { UNUSABLE } from "./runtime/loop.ts";
import type { ToolTrace } from "./runtime/port.ts";
import { cleanText, TOOL_MATERIAL } from "./runtime/prompt.ts";
import { ASK_AGENT } from "./tools/ask.ts";
import { CURRENT_TIME } from "./tools/clock.ts";
import { GENERATE_IMAGE, PROMPT_MAX, type DrawingInput } from "./tools/image-words.ts";
import { APP_GUIDE } from "./tools/guide.ts";
import { fileNumber, takeCites, tokensIn, type RunRefs } from "./tools/refs.ts";
import { BAD_DATE, QUERY_TOO_LONG, QUERY_TOO_SHORT, SEARCH_BUSY, SEARCH_MESSAGES, SEARCH_TIMEOUT } from "./tools/search-words.ts";
import { CONTENT_PLACEHOLDER, SEND_FILE } from "./tools/send-file-words.ts";
import {
  SEARCH_WEB,
  WEB_BUSY,
  WEB_LANE_BUDGET,
  WEB_NO_MONEY,
  WEB_NO_RESULTS,
  WEB_NOT_SEARCHED,
  WEB_QUERY_LENGTH,
  WEB_QUERY_PRIVATE,
  WEB_REFUSED,
  WEB_REPLY_CAP,
  WEB_SITE_DAY,
  WEB_TIMEOUT,
  WEB_UNAVAILABLE,
} from "./tools/web/words.ts";

/**
 * An Agent's earlier tool use returned in its own conversation's history (docs/design/2026-11-24-agent-harness-design.md
 * §3, step 1; README "Agents and runs", Earlier tool use in history). A reply that ended as an answer after tool rounds
 * keeps the facts of the tools listed below beside the answer (`storedToolCalls`). In a group only a posted card can return.
 * Only a call the present request can still make exactly as kept goes back in the provider's own form (`replayOf`).
 * For the most recent replies that kept web excerpts (`REAL_REPLIES`), the excerpts stay inside the matching
 * results, under the material sentence. An input-side record can say how many results came back then, the sites
 * (hosts, never titles) and the date, or that a call was refused. It never carries material from a result.
 * The acknowledgement goes after the results, heading the answer
 * (`ContextEntry.ack`, runtime/context.ts). Chosen by the replay bench (fix round 2, design §3 "What was built"): a
 * placeholder alone was taken, with thinking on, for all the search had returned ("only site names: I made the details
 * up"), and an acknowledgement replayed before its call was copied as a template. One reader: the context of the same
 * Agent's later replies there (agents/context.ts `loadPage`); never the wire, search, a summary, a review or a
 * log. Pure, and every module it imports is a leaf of the agents' code (the tools' names and sentences live in modules of
 * their own): no import cycle can leave a value here unset.
 */

/** How many of the most recent replies show their excerpts, reports or drawings, counted separately (`mostRecent`). */
export const REAL_REPLIES = 2;
/** The most pages a web call keeps an excerpt of, and how much of each (as JSON text, escapes counted). */
export const EXCERPTS_MAX = 3;
export const EXCERPT_TITLE_MAX_WEIGHT = 20;
export const EXCERPT_SNIPPET_MAX_WEIGHT = 40;

/**
 * The tools a reply can keep facts about. A file read or a name the model made up takes no place here. The
 * message itself says which files went with the reply, even for a reply made before any calls were kept.
 */
// Kept here as a literal like the wire name: replay must not load the activity reader (it imports message reads).
const MY_ACTIVITY = "my_activity";
export const REPLAY_TOOLS: readonly string[] = [SEARCH_WEB, SEARCH_MESSAGES, CURRENT_TIME, ASK_AGENT, SEND_FILE, MY_ACTIVITY, APP_GUIDE, GENERATE_IMAGE, OFFER_CHOICES, START_POLL];

/**
 * Errands (B11; v2 §3.5): what a replayed `ask_agent` result holds. Of the thread's latest call in the 2 newest replies that hold one
 * (the context's choice, agents/context.ts), its Agent's own reports — at most `ASK_REPORTS_MAX`, the newest, each cut to
 * `ASK_REPORT_MAX_WEIGHT` as JSON text — under the material sentence; whom it went to (`to`, a handle, cut to `ASK_TO_MAX_WEIGHT`).
 * The whole result weighs at most `ASK_REAL_RESULT_MAX_WEIGHT` (with reports) or `RESULT_MAX_WEIGHT` (without), by construction.
 */
export const ASK_REPORTS_MAX = 3;
export const ASK_REPORT_MAX_WEIGHT = 200;
export const ASK_TO_MAX_WEIGHT = 40;
/** A status this module says for a call nothing is known of (no instruction row: the call was refused before the service, `not_now`, …). */
export const ASK_NOT_STARTED = "not_started";

/** Room for a whole web query (120 characters), or the chat query and its filters, JSON escapes included.
 * An unusually long filter costs the call its input, never just the end of a word. A drawing has its own bound. */
export const INPUT_MAX_WEIGHT = 256;
/**
 * A placeholder result, as JSON text, weighs at most this, and a real one (an excerpt) at most `REAL_RESULT_MAX_WEIGHT`,
 * by construction (checked by tests/replay.test.ts).
 */
// Test seam: Replay tests pin the size budget of a stored result independently of the encoder.
export const RESULT_MAX_WEIGHT = 100;
// Test seam: Replay tests check the larger budget for a real result.
export const REAL_RESULT_MAX_WEIGHT = 340;
/** An `ask_agent` result with its reports (`ASK_REPORTS_MAX` × (`ASK_REPORT_MAX_WEIGHT` + its kind) + the sentence and the rest). */
// Test seam: Replay tests check the separate budget for an ask result.
export const ASK_REAL_RESULT_MAX_WEIGHT = 800;
/** The most sites a web search's placeholder names, and the longest a site is (whole labels from the right). */
export const SITES_MAX = 3;
export const SITE_MAX_CHARS = 30;
/**
 * The most calls a stored body may hold, whatever the caps: a sanity bound of what is read back. What one reply keeps is
 * bounded by its tools' per-reply caps (`storedToolCalls` `maxCalls`): 10 at the default caps.
 */
const CALLS_MAX = 24;
/** The most rounds, and the most pages and messages a stored call may name (sanity bounds of a stored body). */
const ROUNDS_MAX = 32;
const PAGES_MAX = 20;
const FOUND_MAX = 1000;

/**
 * The results' fixed sentences: tool results, never the Agent's words, and nothing addressed to the owner. A search's
 * placeholder says, beside how many results came back then and `text_kept_here: false`, that the earlier answer was
 * written from those results, that their text is not here — not that they held nothing — and what follows from that: a
 * detail the answer did not give needs a new search (measured live: "the results were shown to you then" was read as
 * "that search did not have it"; sites and a date alone were read as all the search returned). A real result's says that
 * only an excerpt is kept and the answer was written from the whole. A refused call's says that the refusal was that
 * reply's alone: its own sentence speaks of `这次回复`, which a later reply took for itself. Short enough that each result
 * stays within its bound.
 */
export const WEB_NOTE = "那次回答是根据这些结果写的；原文没有保存在这里，回答以外的细节要重新搜索";
export const MESSAGES_NOTE = "回答以外的细节要重新查找";
export const EXCERPT_NOTE = "这里只留了摘录，那次回答是根据完整结果写的；回答以外的细节要重新搜索";
export const TIME_NOTE = "当时给过你那时的时间。";
/** (The guide is not kept: a later question about the app looks into it again, as the call in its history shows.) */
export const GUIDE_NOTE = "那次回答是看了使用说明写的；再问到应用里的事，要重新看。";
export const REFUSAL_NOTE = "只限那次回复";

/**
 * `bindings` is written only with a whole, checked input. Even the empty map matters: older rows can have
 * exactly the shape of a complete call after losing the end of a query, a filter or the portrait flag. There
 * is no way to tell by inspecting that string. Attachment ids are for comparison only, never part of a turn.
 */
type CardInput = z.input<typeof choiceInput> | z.input<typeof pollInput>;
type StoredInput = Record<string, string> | DrawingInput | CardInput;
export type StoredToolCall =
  | { name: string; round: number; outcome: "ok"; terminal?: true; input?: StoredInput; bindings?: Record<string, string>; found?: number; lookedTo?: string; pages?: number[]; excerpts?: Excerpt[] }
  | { name: string; round: number; outcome: "refused"; error: string };
/** A page's title and snippet as the model was handed them, cut (web text: untrusted, shown only inside a tool result). */
export interface Excerpt {
  title: string;
  snippet: string;
}

/** `text` cleaned, its token-shaped strings out (with `refs`), and cut so that its JSON text weighs at most `max`: "…" ends a cut one. */
function keptText(text: string, refs: RunRefs | null, max: number): string {
  const clean = refs ? takeCites(cleanText(text), refs, { cite: false }).text : cleanText(text);
  if (weight(JSON.stringify(clean)) <= max) return clean;
  let fit = clean;
  while (fit !== "" && weight(JSON.stringify(`${fit}…`)) > max) fit = cutToWeight(fit, Math.max(0, weight(fit) - 1));
  return `${fit.trimEnd()}…`;
}

/** What a web call keeps of its pages' titles and snippets, page for page, the first `EXCERPTS_MAX`. */
const keptExcerpts = (excerpts: readonly Excerpt[], refs: RunRefs | null): Excerpt[] =>
  excerpts.slice(0, EXCERPTS_MAX).map((e) => ({ title: keptText(String(e.title ?? ""), refs, EXCERPT_TITLE_MAX_WEIGHT), snippet: keptText(String(e.snippet ?? ""), refs, EXCERPT_SNIPPET_MAX_WEIGHT) }));

/**
 * The sentences a refused call keeps (its `error`): the tools' own refusals — the web search's (web/words.ts) and the
 * messages search's — and `UNUSABLE`. A call the loop answered (`REPEATED`, `OVER_CAP`: notes about that reply's own
 * rounds, one of them an imperative), or found garbled, or that failed, is kept as `UNUSABLE`, neutral; so is any other
 * sentence. None can be query text.
 */
export const REFUSAL_SENTENCES: ReadonlySet<string> = new Set([
  WEB_QUERY_LENGTH,
  WEB_QUERY_PRIVATE,
  WEB_BUSY,
  WEB_SITE_DAY,
  WEB_NO_MONEY,
  WEB_REPLY_CAP,
  WEB_LANE_BUDGET,
  WEB_UNAVAILABLE,
  WEB_TIMEOUT,
  WEB_REFUSED,
  WEB_NO_RESULTS,
  WEB_NOT_SEARCHED,
  SEARCH_TIMEOUT,
  SEARCH_BUSY,
  QUERY_TOO_SHORT,
  QUERY_TOO_LONG,
  BAD_DATE,
  UNUSABLE,
]);

/** Only these fields can be kept for lookups. A written file has no stored input. */
const INPUT_KEYS: Readonly<Record<string, readonly string[]>> = {
  [SEARCH_WEB]: ["query"],
  [SEARCH_MESSAGES]: ["query", "from", "before", "after"],
  [CURRENT_TIME]: [],
  [MY_ACTIVITY]: ["kind", "from", "until"],
  [ASK_AGENT]: [],
  [APP_GUIDE]: [],
};
/** Of a list of calls, how many are `ask_agent`'s and how many count against the step-1 caps. */
const asksIn = (calls: ReadonlyArray<{ name: string }>): number => calls.filter((c) => c.name === ASK_AGENT).length;
/** The history lookup and the app's guide, like a sent file, consume the common cap only. A clock or search beside it
 * still gets its own trace even if all the configured search and clock calls were made. */
const lookupsIn = (calls: ReadonlyArray<{ name: string }>): number => calls.filter((c) => c.name === MY_ACTIVITY || c.name === APP_GUIDE).length;

const drawingsIn = (calls: ReadonlyArray<{ name: string }>): number => calls.filter((c) => c.name === GENERATE_IMAGE).length;
/** Deliveries, cards and activity take no search or clock slot. The common limit still applies. */
const cappedIn = (calls: ReadonlyArray<{ name: string }>): number =>
  calls.length - asksIn(calls) - calls.filter((c) => c.name === SEND_FILE || c.name === GENERATE_IMAGE || isCard(c.name)).length - lookupsIn(calls);

const isCount = (n: unknown, max: number): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;

/**
 * A drawing is either the whole call the tool sent or no call at all. A cut description, a cleaned-up number or even
 * a list in a different order would show the model an example that never made this picture. Check on both sides of
 * storage without changing a byte. The numbers are historical arguments, never authority to read a file in another run.
 */
function isDrawingInput(input: unknown): input is DrawingInput {
  if (!isRecord(input) || Object.keys(input).some((key) => key !== "prompt" && key !== "images" && key !== "as_look")) return false;
  if (Object.hasOwn(input, "as_look") && typeof input.as_look !== "boolean") return false;
  const { prompt, images } = input;
  if (typeof prompt !== "string" || prompt === "" || cleanModelText(prompt) !== prompt || Array.from(prompt).length > PROMPT_MAX) return false;
  return !Object.hasOwn(input, "images") || (Array.isArray(images) && images.every((ref) => typeof ref === "string" && /^f[1-9]\d{0,5}$/.test(fileNumber(ref))));
}

/** Validate without replacing an argument with the label parser's trimmed copy. */
function isCardInput(name: string, input: unknown): input is CardInput {
  if (!isRecord(input) || !(name === START_POLL ? pollInput : choiceInput).safeParse(input).success) return false;
  if ("closes_at" in input && (typeof input.closes_at !== "string" || !pollTime(input.closes_at))) return false;
  return [input.question, ...input.options as string[]].every(s => typeof s === "string" && cleanText(s) === s)
    && weight(JSON.stringify(input)) <= INPUT_MAX_WEIGHT;
}

/** Check the entire object before keeping any part. The ask tool ignores extra arguments, but making
 * that an empty call in history would still be inventing an input. Do not retain the ignored words either. */
function storable(name: string, input: unknown): input is StoredInput {
  if (name === GENERATE_IMAGE) return isDrawingInput(input);
  if (isCard(name)) return isCardInput(name, input);
  if (!isRecord(input) || !Object.hasOwn(INPUT_KEYS, name)) return false;
  if ((name === SEARCH_WEB || name === SEARCH_MESSAGES) && typeof input.query !== "string") return false;
  return Object.entries(input).every(([key, value]) => INPUT_KEYS[name]!.includes(key) && typeof value === "string" && cleanText(value) === value)
    && weight(JSON.stringify(input)) <= INPUT_MAX_WEIGHT;
}

/**
 * A number can occur more than once and in more than one spelling. Read the same bracketed numbers as
 * the citation scanner, including look-alikes, and bare file numbers as the file reader takes them. Only
 * the comparison uses their normal form. Nothing rewrites the array or the string that will go on the wire.
 */
function references(input: StoredInput): Set<string> {
  const numbers = new Set<string>();
  // Drawing images are file numbers. Card options are ordinary text and can each contain a number.
  for (const [key, value] of Object.entries(input)) {
    if (key === "images" && Array.isArray(value)) for (const ref of value) numbers.add(fileNumber(ref));
    if (key === "options" && Array.isArray(value)) for (const label of value) scan(label);
    if (typeof value === "string") scan(value);
  }
  function scan(value: string) {
    const text = value.normalize("NFKC");
    for (const ref of tokensIn(text, true)) numbers.add(ref);
    for (const match of text.matchAll(/(?<![a-z0-9_])f\d{1,6}(?![a-z0-9_])/gi)) numbers.add(fileNumber(match[0]));
  }
  return numbers;
}

/**
 * Capture identity while the run that assigned the numbers still owns them. An unresolvable mark, including
 * an old page or message token, cannot be carried into another request. Keep the outcome alone in that case.
 * Never look up an attachment by a past number or allocate a new number on the strength of an old argument.
 */
function keptInput(name: string, input: unknown, refs: RunRefs | null): { input?: StoredInput; bindings?: Record<string, string> } {
  if (!storable(name, input)) return {};
  const bindings: Record<string, string> = {};
  for (const ref of references(input)) {
    const id = refs?.fileOf(ref);
    if (!id) return {};
    bindings[ref] = id;
  }
  return { input, bindings };
}

/** Only one card can have been posted. Only a call alone in the final round can share the answer's words. */
function validCards(calls: ReadonlyArray<{ name: string; round: number; terminal?: true }>): boolean {
  const cards = calls.filter(c => isCard(c.name));
  if (cards.length > 1) return false;
  const card = cards[0];
  return !card?.terminal || (calls.at(-1) === card && calls.at(-2)?.round !== card.round);
}

/**
 * Keep the rounds the answer used, subject to the original limits on the number of calls. A reply that
 * looped past its caps would otherwise displace much of the conversation. A refusal keeps its sentence
 * alone. Only the web tool also keeps excerpts, as material for a real tool result, never a record.
 */
export function storedToolCalls(trace: readonly ToolTrace[], refs: RunRefs | null, maxCalls: number): StoredToolCall[] | null {
  // Only the call that actually made the picture has an input (worker.ts). A refusal, a question or a repeat answered
  // from the record has none: never substitute an empty prompt for it, and never let it hide the call that did draw.
  // A file read may have supplied the brief for a drawing in a later round. Leave that read out before
  // counting slots, without closing up the rounds or losing the checked input of the drawing it led to.
  trace = trace.filter((c) => REPLAY_TOOLS.includes(c.name) && ((c.name !== GENERATE_IMAGE && !isCard(c.name)) || (c.outcome === "ok" && c.input !== undefined)));
  if (!validCards(trace)) return null;
  if (drawingsIn(trace) > 1 || trace.some((c) => c.name === GENERATE_IMAGE && !isDrawingInput(c.input))) return null;
  const asks = asksIn(trace);
  const capped = cappedIn(trace);
  if (trace.length === 0 || asks > 1 || capped > Math.min(maxCalls, CALLS_MAX) || trace.length - asks > CALLS_MAX) return null;
  if (!trace.every((c, i) => Number.isSafeInteger(c.round) && c.round >= 1 && c.round <= ROUNDS_MAX && (i === 0 || c.round >= trace[i - 1]!.round))) return null;
  return trace.map((c): StoredToolCall => {
    if (c.outcome !== "ok") return { name: c.name, round: c.round, outcome: "refused", error: c.said !== undefined && REFUSAL_SENTENCES.has(c.said) ? c.said : UNUSABLE };
    const found = c.name === SEARCH_MESSAGES ? { found: isCount(c.found, FOUND_MAX) ? c.found : 0, ...(c.lookedTo === undefined ? {} : { lookedTo: c.lookedTo }) } : {};
    const pages = c.name === SEARCH_WEB ? { pages: (c.pages ?? []).filter((n) => Number.isSafeInteger(n) && n >= 1).slice(0, PAGES_MAX) } : {};
    // Of what a web search found, only its excerpt.
    const excerpts = c.name === SEARCH_WEB && Array.isArray(c.excerpts) && c.excerpts.length > 0 ? { excerpts: keptExcerpts(c.excerpts, refs) } : {};
    const terminal = isCard(c.name) && c.terminal ? { terminal: true as const } : {};
    return { name: c.name, round: c.round, outcome: "ok", ...terminal, ...keptInput(c.name, c.input, refs), ...found, ...pages, ...excerpts };
  });
}

/** One stored call read back, or null when it is not one `storedToolCalls` writes. */
function storedCall(v: unknown): StoredToolCall | null {
  if (!isRecord(v) || typeof v.name !== "string" || !REPLAY_TOOLS.includes(v.name) || !Number.isSafeInteger(v.round) || (v.round as number) < 1 || (v.round as number) > ROUNDS_MAX) return null;
  const { name, round } = v as { name: string; round: number };
  if (v.terminal !== undefined && (!isCard(name) || v.terminal !== true)) return null;
  if (v.outcome === "refused") {
    if (isCard(name) || name === GENERATE_IMAGE || Object.hasOwn(v, "input") || typeof v.error !== "string" || !REFUSAL_SENTENCES.has(v.error)) return null;
    return { name, round, outcome: "refused", error: v.error };
  }
  if (v.outcome !== "ok") return null;
  const call: Extract<StoredToolCall, { outcome: "ok" }> = { name, round, outcome: "ok" };
  if (v.terminal === true) call.terminal = true;
  if (name === SEND_FILE) {
    // A legacy byte count belongs to neither the record nor a call. The post, including any cleaned
    // filename and the number this request gives it, is the sole evidence of what was delivered.
    if (v.input === undefined) return call;
    return isRecord(v.input) && Object.keys(v.input).length === 2 && typeof v.input.name === "string"
      && typeof v.input.content === "string" && CONTENT_PLACEHOLDER.test(v.input.content) ? call : null;
  }
  if (v.input !== undefined) {
    if (!storable(name, v.input)) return null;
    call.input = v.input;
    if (isRecord(v.bindings) && Object.values(v.bindings).every((id) => typeof id === "string" && id !== "")) call.bindings = v.bindings as Record<string, string>;
  }
  if (name === SEARCH_MESSAGES) {
    if (!isCount(v.found, FOUND_MAX) || (v.lookedTo !== undefined && (typeof v.lookedTo !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.lookedTo)))) return null;
    return { ...call, found: v.found, ...(v.lookedTo === undefined ? {} : { lookedTo: v.lookedTo }) };
  }
  if (name === SEARCH_WEB) {
    const pages = v.pages ?? [];
    if (!Array.isArray(pages) || pages.length > PAGES_MAX || !pages.every((n) => Number.isSafeInteger(n) && n >= 1)) return null;
    if (v.excerpts === undefined) return { ...call, pages: pages as number[] };
    const excerpts = v.excerpts;
    const fits = (x: unknown, max: number) => typeof x === "string" && weight(JSON.stringify(x)) <= max;
    if (!Array.isArray(excerpts) || excerpts.length > EXCERPTS_MAX || !excerpts.every((e) => isRecord(e) && Object.keys(e).length === 2 && fits(e.title, EXCERPT_TITLE_MAX_WEIGHT) && fits(e.snippet, EXCERPT_SNIPPET_MAX_WEIGHT))) return null;
    return { ...call, pages: pages as number[], excerpts: excerpts.map((e) => ({ title: e.title as string, snippet: e.snippet as string })) };
  }
  return call;
}

/** The most calls a reply keeps (`storedToolCalls`): the step-1 tools' per-reply caps, as configured, summed. */
export const maxCallsOf = (tools: { searchPerReply: number; timePerReply: number; web: { perReply: number } }): number => tools.web.perReply + tools.searchPerReply + tools.timePerReply;

/** The calls a stored body's `toolCalls` holds, as `storedToolCalls` wrote them, rounds in order; null when it is anything else. */
export function toolCallsOf(value: unknown): StoredToolCall[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > CALLS_MAX + 1) return null;
  const calls: StoredToolCall[] = [];
  for (const v of value) {
    if (isRecord(v) && typeof v.name === "string" && !REPLAY_TOOLS.includes(v.name)) continue;
    const c = storedCall(v);
    if (c === null || (calls.length > 0 && c.round < calls[calls.length - 1]!.round)) return null;
    calls.push(c);
  }
  const asks = asksIn(calls);
  return calls.length === 0 || asks > 1 || !validCards(calls) || drawingsIn(calls) > 1 || calls.length - asks > CALLS_MAX ? null : calls;
}

/**
 * A page's site as a placeholder names it: its host (as the address parses: ASCII, punycode for others), whole labels
 * kept from the right while it is at most `SITE_MAX_CHARS` — `www.tianqi.com`, `example.com` of a long host; null when even
 * its last label is longer, or the address does not parse.
 */
export function siteOf(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return null;
  }
  let site = "";
  for (const label of host.split(".").reverse()) {
    if (label === "") continue;
    const next = site === "" ? label : `${label}.${site}`;
    if (next.length > SITE_MAX_CHARS) break;
    site = next;
  }
  return site === "" ? null : site;
}

/**
 * A replayed call's id: 22 hex digits made from the message and the call's place in it (`index`, across its rounds) —
 * the same every time that reply is replayed, never the same for two calls; the gateway writes it in the protocol's style
 * (`replayWireId`). Nothing of the message can be read from it.
 */
export const replayId = (messageId: string, index: number): string => createHash("sha256").update(`replay:${messageId}:${index}`).digest("hex").slice(0, 22);

/** What a reply's message holds beside its calls that its replay is built from: its id, its site day, its pages and citations as stored. */
export interface ReplayFacts {
  /** The numbers already assigned by this request, absent during the first, unnumbered fit. */
  refs?: RunRefs | null;
  /** `messages.id`: what the calls' ids are made from (`replayId`). */
  messageId: string;
  /** The day it was posted, `YYYY-MM-DD` in the site's time zone. */
  day: string;
  /** The body's `webSources` and `webCites`, as stored (checked here: lookups.ts). */
  webSources: unknown;
  webCites: unknown;
  /** Errands (B11): what is known of the reply's `ask_agent` call (agents/context.ts reads it); absent or null: nothing. */
  asked?: AskedFacts | null;
  /** The posted picture is still here and among the newest drawings with a kept call (agents/context.ts). */
  drawing?: boolean;
  /** Only the visible card attached to this very post can vouch for a stored call. */
  card?: { seq: number; question: string; options: string[]; mode?: "vote" | "signup"; closesAt?: string; closesOffsetMs?: number };
}

function matchesCard(input: StoredInput, card: ReplayFacts["card"]): boolean {
  if (!card || !("options" in input) || !Array.isArray(input.options)) return false;
  if ("closes_at" in input) {
    const local = typeof input.closes_at === "string" && pollTime(input.closes_at);
    if (!local || !card.closesAt || local.wallMs !== Date.parse(card.closesAt) + (card.closesOffsetMs ?? 0)) return false;
  } else if (card.closesAt !== undefined) return false;
  return ("mode" in input ? input.mode : undefined) === card.mode
    && input.question === card.question && input.options.length === card.options.length && input.options.every((s, i) => s === card.options[i]);
}

/**
 * Errands (B11): an `ask_agent` call's facts, read by the context from the service's rows — never from S: whom the errand went to (the
 * target's handle; null when the call made none), its status (the errand's state, or how it ended; the call's outcome when it made no
 * errand), and, only for the thread's latest call among the 2 newest replies that hold one, that Agent's own reports to its owner, oldest
 * first, their links and calls already taken out.
 */
export interface AskedFacts {
  to: string | null;
  status: string;
  reports?: ReadonlyArray<{ kind: string; text: string }>;
  /** With `reports`: whose they are. Said to the plan (`ReplayRound.reported`), never in the result. */
  errandId?: string;
}

/** An `ask_agent` call's result (`resultOf`): `{to, status, date}`; with reports, those under the material sentence first. */
export function askResultOf(asked: AskedFacts | null | undefined, day: string): unknown {
  if (!asked) return { status: ASK_NOT_STARTED, date: day };
  const to = asked.to === null ? {} : { to: keptText(asked.to, null, ASK_TO_MAX_WEIGHT) };
  const status = keptText(asked.status, null, 30);
  const reports = (asked.reports ?? []).slice(-ASK_REPORTS_MAX).map((r) => ({ kind: keptText(r.kind, null, 12), text: keptText(r.text, null, ASK_REPORT_MAX_WEIGHT) }));
  return reports.length > 0 ? { about: TOOL_MATERIAL, ...to, status, date: day, reports } : { ...to, status, date: day };
}

/** A web search's sites: of its pages, those the reply cites first, then the rest, in order — each site once, at most `SITES_MAX`. */
function sitesOf(pages: readonly number[], facts: ReplayFacts): string[] {
  const sources = webSourcesOf(facts.webSources);
  const cited = new Set(webCitesOf(facts.webCites, sources).map((c) => c.n));
  const ordered = [...pages.filter((n) => cited.has(n)), ...pages.filter((n) => !cited.has(n))];
  const sites: string[] = [];
  for (const n of ordered) {
    const source = sources.find((s) => s.n === n);
    const site = source ? siteOf(source.url) : null;
    if (site !== null && !sites.includes(site)) sites.push(site);
    if (sites.length >= SITES_MAX) break;
  }
  return sites;
}

/** A web call's excerpts with each page's site (its host as `siteOf` keeps it; none when it keeps nothing). */
function excerptsOf(c: Extract<StoredToolCall, { outcome: "ok" }>, facts: ReplayFacts): Array<{ site?: string } & Excerpt> {
  const sources = webSourcesOf(facts.webSources);
  return (c.excerpts ?? []).map((e, i) => {
    const source = sources.find((s) => s.n === c.pages?.[i]);
    const site = source ? siteOf(source.url) : null;
    return { ...(site === null ? {} : { site }), title: e.title, snippet: e.snippet };
  });
}

/**
 * A stored call's result (harness design §3, Results): stored facts only. `real` (a reply among the most recent that kept
 * an excerpt, `mostRecent`): a web call with a stored excerpt shows it, under the material sentence; otherwise a web
 * search's placeholder says how many results came back then and that their text is not kept here, before its sites, so
 * that the sites are never read as the whole result.
 */
function resultOf(c: StoredToolCall, facts: ReplayFacts, real: boolean): unknown {
  if (c.outcome === "refused") return { error: c.error, note: REFUSAL_NOTE, date: facts.day };
  if (c.name === SEARCH_WEB) {
    const returned = (c.pages ?? []).length;
    if (real && (c.excerpts ?? []).length > 0) return { about: TOOL_MATERIAL, results_returned_then: returned, excerpts: excerptsOf(c, facts), note: EXCERPT_NOTE, date: facts.day };
    return { results_returned_then: returned, text_kept_here: false, note: WEB_NOTE, sites: sitesOf(c.pages ?? [], facts), date: facts.day };
  }
  // (Without the day a search came back to, "0 found" would read as "there is none".)
  if (c.name === SEARCH_MESSAGES) return { messages_found_then: c.found ?? 0, ...(c.lookedTo === undefined ? {} : { looked_back_to: c.lookedTo }), text_kept_here: false, note: MESSAGES_NOTE, date: facts.day };
  if (c.name === MY_ACTIVITY) return { text_kept_here: false, note: "当时查过自己做过的事，详情需要重新查。", date: facts.day };
  if (c.name === APP_GUIDE) return { text_kept_here: false, note: GUIDE_NOTE, date: facts.day };
  if (c.name === ASK_AGENT) return askResultOf(facts.asked, facts.day);
  if (isCard(c.name)) return { state: "offered", date: facts.day };
  if (c.name === GENERATE_IMAGE) return { date: facts.day }; // The number and the owner's words come from the post (withDeliveries).
  return { note: TIME_NOTE, date: facts.day };
}

/**
 * The live loop's quick shape check leaves limits and choices to the tool. History cannot run the tool
 * to ask it. Check the actual offer, including its enums and length bounds. Compile once per parameters
 * object, even when the plan fits the same page several times. Only take a verdict from the validator:
 * the object sent must be the stored one, never a parsed copy with defaults or unknown fields removed.
 */
const validators = new WeakMap<ToolSpec["parameters"], z.ZodType>();
function expressible(input: StoredInput, schema: ToolSpec["parameters"]): boolean {
  let validator = validators.get(schema);
  if (!validator) {
    validator = z.fromJSONSchema(schema);
    validators.set(schema, validator);
  }
  return validator.safeParse(input).success;
}

/**
 * This is the one decision about showing a call. A real argument is the stored object itself, with proof
 * that it was kept whole, that every number still names the same file and that the offer on THIS request
 * takes it. An ordinary picture and the answer to an invitation can have the very same tool name. During
 * the first fit there are no file numbers yet: a reference then gives a record, so planting text cannot
 * reserve its own number. The numbered fit makes the decision again with the run's actual mapping.
 *
 * Leave an empty round out altogether. A survivor keeps its place and its id and gets exactly one result.
 * Only bounded facts can move to the input side: never excerpts, reports, arguments or a guess at them.
 * Deliveries get their facts from the post itself (withDeliveries), whether or not it kept a trace.
 */
export function replayOf(toolCalls: unknown, facts: ReplayFacts, offered: ReplayScope["tools"], maxCalls: number, real = false, records: string[] = []): ReplayRound[] | null {
  const calls = toolCallsOf(toolCalls);
  if (calls === null || cappedIn(calls) > maxCalls) return null;
  const rounds: ReplayRound[] = [];
  let round = 0;
  for (const [index, c] of calls.entries()) {
    const schema = offered.get(c.name);
    const input = c.outcome === "ok" ? c.input : undefined;
    const bindings = c.outcome === "ok" ? c.bindings : undefined;
    // The dated state already describes a card whose call cannot return. Never add a second receipt.
    const card = isCard(c.name);
    if (card && (!input || !matchesCard(input, facts.card))) continue;
    const same = input && bindings && [...references(input)].every((ref) => Object.hasOwn(bindings, ref) && facts.refs?.fileOf(ref) === bindings[ref]);
    if (!input || !same || !schema || !expressible(input, schema) || (c.name === GENERATE_IMAGE && !facts.drawing)) {
      if (!card && c.name !== GENERATE_IMAGE && c.name !== SEND_FILE && (c.name !== ASK_AGENT || facts.asked)) {
        const asked = facts.asked ? { to: facts.asked.to, status: facts.asked.status } : null;
        const result = resultOf(c, { ...facts, asked }, false);
        records.push(`（系统记录，那次回复使用工具的情况）${JSON.stringify({ tool: c.name, result })}`);
      }
      continue;
    }
    if (c.round !== round || rounds.length === 0) {
      rounds.push({ calls: [], results: [] });
      round = c.round;
    }
    const id = replayId(facts.messageId, index);
    const call: ReplayCall = { type: "tool-call", id, name: c.name, input };
    const result: ReplayResult = { type: "tool-result", id, name: c.name, output: resultOf(c, facts, real) };
    const current = rounds[rounds.length - 1]!;
    if (card && facts.card) {
      current.cardSeq = facts.card.seq;
      if (c.outcome === "ok" && c.terminal) current.terminal = true;
    }
    if (c.name === ASK_AGENT && facts.asked?.reports?.length && facts.asked.errandId !== undefined) current.reported = facts.asked.errandId;
    current.calls.push(call);
    current.results.push(result);
  }
  return rounds.length > 0 ? rounds : null;
}

/** Where a plan replays: the tools this request offers and the most calls a reply keeps (agents/context.ts `ContextRun.replay`). */
export interface ReplayScope {
  tools: ReadonlyMap<string, ToolSpec["parameters"]>;
  maxCalls: number;
}

/**
 * An Agent's reply as a plan offered tools shows it (agents/context.ts `loadPage`; the replay bench builds its arm with
 * it): with its replay (`replayOf`; `real`: one of the most recent that kept an excerpt, `mostRecent`) when it returns
 * with one; as it was otherwise.
 */
export function withReplay(entry: ContextEntry, toolCalls: unknown, facts: ReplayFacts, scope: ReplayScope, real = false): ContextEntry {
  const records: string[] = [];
  const replay = replayOf(toolCalls, facts, scope.tools, scope.maxCalls, real, records);
  if (replay === null && records.length === 0) return entry;
  return { ...entry, ...(replay ? { replay } : {}), ...(records.length ? { receipt: records.join("\n") } : {}) };
}

/**
 * A reply can have delivered something even when it kept no trace: a drawing from before descriptions were kept, a reply
 * of files alone, a reply recovered after a stop. The post is the evidence here. Put the file numbers where the model
 * originally got them, in the tools' results. An assistant line saying what was attached taught the model to type the
 * line itself instead of making the call. Nothing here goes in the message body or changes what the person reads.
 *
 * A file's content was never kept. A drawing whose input the request cannot use needs the same treatment.
 * Keep these facts even when another tool in the same round already left a record. A gateway retry that
 * omits the calls must still be able to tell the model which picture it can adjust.
 */
export function withDeliveries(
  entry: ContextEntry,
  picture: { subject: string; ref: string | null } | "gone" | null,
  files: readonly { name: string; size: number; ref: string | null; made?: Made }[],
): ContextEntry {
  const records: string[] = entry.receipt ? [entry.receipt] : [];
  if (picture === "gone") records.push("（系统记录，你当时回复所附的图片已不可用。）");
  else if (picture) {
    const drawn = entry.replay?.flatMap((r) => r.results).find((p) => p.name === GENERATE_IMAGE);
    const facts = { picture: picture.ref, ...(picture.subject === "" ? {} : { subject: picture.subject }) };
    const record = `（系统记录，以下是你当时回复所附的内容）${JSON.stringify(facts)}`;
    if (drawn) {
      drawn.output = { ...drawn.output as object, ...facts };
      drawn.whenLowered = record;
    } else records.push(record);
  }
  for (const { name, size, ref, made } of files) records.push(`（系统记录，你当时写了文件，随回复一起发出）${JSON.stringify({ file: ref, name, size, ...(made === undefined ? {} : made.kind === "xlsx" ? { ...tableFact(made), ...(made.sent ? { about: TOOL_MATERIAL } : {}) } : documentFact(made)) })}`);
  if (records.length > 0) entry.receipt = records.join("\n");
  return entry;
}

/**
 * The most a made table's structure weighs in its reply's record (as JSON text) when it is given whole: a typical table — a few rows of
 * a few columns — is, so that 「加一列保修」 right after it needs no round to read it again. A larger one is given as its outline, and
 * read with `read_file` when it is changed.
 */
export const TABLE_FACT_MAX_WEIGHT = 800;
/**
 * A made table as its reply's record states it (design 2026-12-16 §1): the structure, calc cells and totals filled in; or its outline.
 * What was drawn of it stays with either, as the reply was told it: 「十月怎么这么多」 needs no round to read the file again.
 */
export function tableFact(table: Table): { sheets: unknown; chart?: unknown } | { outline: unknown; chart?: unknown; note: string } {
  const { sheets, ...drawn } = modelView(table);
  if (weight(JSON.stringify(sheets)) <= TABLE_FACT_MAX_WEIGHT) return { sheets, ...drawn };
  const outline = table.sheets.map((s) => ({ name: keptText(s.name, null, 40), columns: s.columns.slice(0, 20).map((c) => keptText(c.title, null, 20)), rows: s.rows.length }));
  return { outline, ...drawn, note: table.chart === undefined ? "表的内容在文件里，要改先用 read_file 读它" : "表的内容在文件里，要改先用 read_file 读它；只换图的画法不用读，send_file 只写 name、from 和 chart" };
}

/**
 * A made Word file or PDF as its reply's record states it: its Markdown, when it is short and has no picture (a picture's number belongs
 * to the run reading it: `read_file` gives it); else its outline — its headings and length — and where to read it whole.
 */
export function documentFact(made: MadeDocument): { content: string } | { outline: unknown; note: string } {
  if (made.pictures.length === 0 && weight(JSON.stringify(made.content)) <= TABLE_FACT_MAX_WEIGHT) return { content: made.content };
  // (Its headings were worked out when it was made, in the making worker: nothing of it is parsed here.)
  const headings = (made.headings ?? []).slice(0, 20).map((h) => keptText(h, null, 30));
  return { outline: { headings, characters: made.content.length, pictures: made.pictures.length }, note: "文档的内容在文件里，要改先用 read_file 读它" };
}

/** The `n` most recent of `items` (oldest first) that `has` holds for, newest first. */
export function mostRecent<T>(items: readonly T[], has: (item: T) => boolean, n = REAL_REPLIES): Set<T> {
  const out = new Set<T>();
  for (let i = items.length - 1; i >= 0 && out.size < n; i--) if (has(items[i]!)) out.add(items[i]!);
  return out;
}

/**
 * Whether a stored body's calls hold a web excerpt to show (`mostRecent` counts only those): a reply posted before
 * excerpts were kept holds none, and shows the placeholder however recent it is.
 */
export const hasExcerpt = (toolCalls: unknown): boolean => (toolCallsOf(toolCalls) ?? []).some((c) => c.outcome === "ok" && (c.excerpts ?? []).length > 0);
