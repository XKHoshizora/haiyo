import { createPrivateKey } from "node:crypto";
import { isIP } from "node:net";
import path from "node:path";
import { z } from "zod";
import { costsNothing } from "./metering/prices.ts";
import { CLOUD_PRODUCTS, type CloudProduct } from "./agents/external/cloud/products.ts";
import { normaliseBaseUrl } from "./providers/guard.ts";
import { chatModelSlot, isSiteKeySlot, judgeSlots, SITE_KEY_SLOT_MAX } from "./site-key-slots.ts";
import type { SiteNumbers } from "./site-numbers.ts";
import { parseTextKeys, type TextKeys } from "./words/lock.ts";

/** Which X-Forwarded-For hops Fastify trusts: none, or those that come from these addresses / ranges. */
export type TrustProxy = false | string[];

/** An address, or an address with a prefix length in range for its family (`10.0.0.0/8`, `fd00::/8`). */
function isAddressOrRange(entry: string): boolean {
  const [address = "", prefix, ...rest] = entry.split("/");
  const family = isIP(address);
  if (family === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  return /^(0|[1-9][0-9]{0,2})$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * `TRUST_PROXY`: unset, empty, `false` or `0` trust nothing; otherwise a comma-separated list of the proxies'
 * addresses / CIDR ranges, so X-Forwarded-For is only read when the connection comes from one of them (Fastify
 * then takes the right-most entry not from a listed proxy). Refused, with a message saying why: a bare `true`
 * (Fastify would take the left-most X-Forwarded-For entry, which the client writes) and a hop count (it cannot
 * tell the proxy from a client that connects directly; Fastify 5 ignores it and trusts nothing).
 */
function parseTrustProxy(raw: string | undefined): TrustProxy | string {
  if (raw === undefined || raw === "false" || raw === "0") return false;
  const instead =
    "set CLIENT_IP_HEADER to the header your proxy sets (e.g. x-real-ip), or TRUST_PROXY to the proxies' addresses/CIDRs";
  if (raw === "true") return `TRUST_PROXY=true would trust a client-supplied X-Forwarded-For and is not accepted; ${instead}`;
  if (/^[0-9]+$/.test(raw)) return `TRUST_PROXY=${raw}: a hop count cannot tell the proxy from a direct client and is not accepted; ${instead}`;
  const entries = raw.split(",").map((s) => s.trim());
  const bad = entries.filter((e) => !isAddressOrRange(e));
  if (bad.length > 0) {
    return `TRUST_PROXY must be a comma-separated list of addresses/CIDRs (not ${JSON.stringify(bad.join(","))})`;
  }
  return entries;
}

export const PROTOCOLS = ["openai_chat", "openai_responses", "anthropic", "gemini"] as const;
export type Protocol = (typeof PROTOCOLS)[number];
export const REASONING_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningLevel = (typeof REASONING_LEVELS)[number];
/** How readily an Agent answers unprompted (`agents.proactive_level`; the keys of `ProactiveConfig.base`). */
export const PROACTIVE_LEVELS = ["less", "normal", "more"] as const;
export type ProactiveLevel = (typeof PROACTIVE_LEVELS)[number];
/** The levels that think: every level but `none`. */
export type ThinkingLevel = Exclude<ReasoningLevel, "none">;
/**
 * Tokens of thinking a call at each level may use on top of its reply's own output limit (`REASONING_ALLOWANCE_TOKENS`;
 * how the sum is bounded: `outputLimit` in src/models/resolve.ts).
 */
export type ReasoningAllowance = Readonly<Record<ThinkingLevel, number>>;
export const DEFAULT_REASONING_ALLOWANCE: ReasoningAllowance = { low: 2000, medium: 6000, high: 12000, xhigh: 24000, max: 48000 };

/**
 * The service's own secrets: a site model's `apiKeyEnv` may not name one (its value would be sent upstream as a key). `PGPASSWORD` is
 * the database's when `DATABASE_URL` carries no password (the driver reads it); `MIGRATION_DATABASE_URL` is read by `migrate` alone
 * (db-role.ts) and is no part of the configuration.
 */
export const SERVICE_SECRET_VARIABLES = ["DATABASE_URL", "MIGRATION_DATABASE_URL", "AUTH_SECRET", "PROVIDER_KEY_SECRET", "TEXT_KEYS", "S3_SECRET_ACCESS_KEY", "S3_ACCESS_KEY_ID", "RESEND_API_KEY", "APNS_KEY_P8", "ADMIN_AUTH_SECRET", "PGPASSWORD"] as const;

/**
 * A model the site itself offers: one of the deployment's `SITE_MODELS`, or one the back office added from a vendor connected on its
 * 供应商 page (src/site-config.ts). Its key is found by its slot (src/site-keys.ts `siteKey`): `apiKeyEnv` names the deployment variable
 * of a deployment's model (and of a route moved into the back office: its slot stays `chat_models:<that variable>`), `keySlot` the slot
 * of a connection the back office made (`connection:<id>`); exactly one of the two is there.
 */
export interface SiteModel {
  /** Validated declarations of the live version. The route and prices below remain this model's own. */
  instead?: string;
  standIn?: string;
  id: string;
  label: string;
  tier: "free" | "paid" | "none";
  protocol: Protocol;
  baseUrl: string;
  apiKeyEnv?: string;
  keySlot?: string;
  /**
   * A model of a connection of the back office (src/site-config.ts): the origins its key was entered for (`site_connections.key_origins`),
   * the only ones its calls may send it to. Absent: a deployment's model, whose key goes to its address's origin.
   */
  keyOrigins?: readonly string[];
  model: string;
  /** Micro-points per token. */
  inputMicroPerToken: number;
  outputMicroPerToken: number;
  /**
   * Micro-points per token of input the vendor read from its prompt cache (metering/prices.ts `costMicro`), never charged above
   * `inputMicroPerToken`. Absent: such input costs what any input costs, as before there was one.
   */
  cachedInputMicroPerToken?: number;
  maxOutputTokens: number;
  contextTokens: number;
  vision: boolean;
  pdf: boolean;
  reasoning: ReasoningLevel[];
  /**
   * Chat Completions only: the upstream thinks unless told not to, and takes the common switch for it (`thinking:
   * {type: "enabled" | "disabled"}`, src/models/gateway.ts). Absent: false, nothing of it is sent.
   */
  thinkingSwitch?: boolean;
  /**
   * Whether its replies may be offered tools (README "Agents and runs", Tools in a reply). Absent from the JSON: true —
   * every model is given them until it is known not to cope; `false` is the operator's word, for a model measured unable
   * (the acceptance run decides). The service never changes it: a site model that refuses tools is only logged.
   */
  tools: boolean;
  /**
   * 不给新的人选 on 模型与功能 in the back office (src/site-config.ts): not offered for a new choice; Agents that use it go on answering.
   * Absent: offered. Never from `SITE_MODELS`.
   */
  offShelf?: true;
  /**
   * 先只给我自己试 (src/site-config.ts): offered for a new choice only to these people (the operator's own account); to everybody else it
   * is as one off the shelf. Absent: everybody. Never from `SITE_MODELS`.
   */
  onlyFor?: readonly string[];
}

/**
 * The models the site's own jobs use, as the back office pinned them (src/site-config.ts): memory and tidying a long chat (`memory`),
 * describing a look (`look`) — each a site model's id, always one offered to everybody (never one only the operator may choose), or
 * null: the job has no model (it was pinned while the deployment gave it none). Absent (no publication yet): the deployment's starting
 * value (`MEMORY.model`, `LOOK.model`, else the cheapest free one offered to everybody).
 */
export interface SiteJobs {
  memory?: string | null;
  look?: string | null;
}

/**
 * What names an upstream's key (`apiKeyEnv`): the environment variable holding it. At most 64 characters. (A site model's is also
 * part of the id its key is kept under in the back office — `chat_models:<it>`, src/site-key-slots.ts — and so shorter still: checked
 * in `loadConfig`.)
 */
const keyVariable = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be an environment variable name")
  .max(64, "must be an environment variable name of at most 64 characters");

const siteModelSchema = z.strictObject({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(100),
  tier: z.enum(["free", "paid", "none"]),
  protocol: z.enum(PROTOCOLS),
  baseUrl: z.url(),
  apiKeyEnv: keyVariable,
  model: z.string().min(1),
  inputMicroPerToken: z.number().int().min(0),
  outputMicroPerToken: z.number().int().min(0),
  cachedInputMicroPerToken: z.number().int().min(0).optional(),
  maxOutputTokens: z.number().int().positive(),
  contextTokens: z.number().int().positive(),
  vision: z.boolean(),
  pdf: z.boolean(),
  reasoning: z.array(z.enum(REASONING_LEVELS)),
  thinkingSwitch: z.boolean().optional(),
  tools: z.boolean().default(true),
}).refine((m) => m.tier !== "none" || costsNothing(m), "a model offered without points must have zero prices");

/**
 * The site's day of judgements (`JUDGE.dailyLimit`) is shared out, each kind held to a share of its own (judge/day.ts): errands
 * (`ERRANDS.judgeShare`, 0.3), friend chats' turns and privacy guards (`FRIENDS.judgeShare`, 0.2), memory (`MEMORY.judgeShare`, 0.2),
 * everything said in groups that no one asked an Agent about (`PROACTIVE.judgeShare`, 0.2), a picture's questions (`PICTURE_JUDGE_SHARE`,
 * 0.05) and the optional question after a reply (this, 0.05). Together at most the whole day (checked at start), so that no kind,
 * however busy, can take what another needs.
 */
export const OPTIONAL_JUDGE_SHARE = 0.05;
/** A picture's questions' share of the site's day (above): whether a reply invited a portrait, which picture was meant, whose words. */
export const PICTURE_JUDGE_SHARE = 0.05;

/** The judgement model's configuration (`JUDGE`): where to ask, with which keys, and how long and how often. */
export interface JudgeConfig {
  /**
   * Name one version, not an alias that moves (`jev-latest`): the thresholds in this file go with `jev-1.16.0` (compared with 1.14.0 on
   * one set of samples, 2026-12-23: docs/acceptance/judge-1.16-2026-12-23.md), and another version's probabilities are on another
   * scale. The vendor moves the alias on a day nobody here chooses.
   */
  model: string;
  /**
   * One or two channels, tried in order; each `apiKeyEnv` names ANOTHER variable that holds its key. `model`: the name this channel knows
   * the model by, where it is not the site's (a relay that takes the alias only).
   */
  channels: { url: string; apiKeyEnv: string; model?: string | undefined }[];
  timeoutMs: number;
  /** Judgements the site makes a day, at most (counted by the proactive worker). */
  dailyLimit: number;
}

const judgeSchema = z.strictObject({
  model: z.string().min(1).max(200),
  channels: z
    .array(
      z.strictObject({
        url: z.url(),
        apiKeyEnv: keyVariable,
        model: z.string().min(1).max(200).optional(),
      }),
    )
    .min(1)
    .max(2),
  timeoutMs: z.number().int().min(500).max(30_000).default(4000),
  // A million is about 25 dollars of the decision model a day. At 40 000 it guarded one dollar, and a thousand people arriving on one day
  // would have used it up by noon: nobody then speaks up in groups and friends' chats stop (the owner's rule: no site-wide limit an
  // ordinary person meets). Each owner's own numbers stay what holds one runaway account.
  dailyLimit: z.number().int().min(1).max(10_000_000).default(1_000_000),
});

/**
 * The description writer of an Agent's look (`LOOK`; agents/look-writer.ts, design docs/design/2026-12-07-agent-look.md §4): a site
 * vision model the site pays for, called directly (the decision model's pattern: one call, a time limit, a daily budget, no owner
 * metering). Every field has a default; unset or empty: all of them.
 */
export interface LookConfig {
  /**
   * The id of a site model with `vision: true` that writes the descriptions; null: the cheapest free-tier site model that sees images
   * (agents/look-writer.ts `lookWriterModel`). None: the owner writes by hand.
   */
  model: string | null;
  /**
   * Calls one owner's looks may make an accounting day (uploads' drafts and 看图重写 together; 10), and the whole site's (300): counted
   * before the call. The site pays them, so a small budget of their own bounds them — never the owner's points or memory allowance.
   */
  perOwnerDay: number;
  siteDay: number;
  /** How long one call may take, in ms. */
  timeoutMs: number;
  /**
   * The most output tokens one call may use. Room for a long paragraph: the writer is asked for as long a description as the picture
   * needs and no longer, and an answer cut at this limit is a failure (nothing is cut silently).
   */
  maxOutputTokens: number;
}

const lookSchema = z.strictObject({
  model: z.string().min(1).max(64).nullable().default(null),
  perOwnerDay: z.number().int().min(1).max(100_000).default(10),
  siteDay: z.number().int().min(1).max(10_000_000).default(5_000),
  timeoutMs: z.number().int().min(1000).max(120_000).default(30_000),
  maxOutputTokens: z.number().int().min(100).max(8000).default(1000),
});

/** What the proactive replies are tuned by (`PROACTIVE`); every number is a site setting with this default. */
export interface ProactiveConfig {
  /** A person's continuation of an Agent's reply counts as a call at this probability. Closed until measured. */
  followAt: number | null;
  debounceMs: number;
  transcriptMessages: number;
  transcriptChars: number;
  base: { less: number; normal: number; more: number };
  surchargeStep: number;
  surchargeMax: number;
  surchargeHalfLifeS: number;
  surchargeHalfMessages: number;
  quietBig: { at: number; raise: number; halfLifeS: number };
  quietSmall: { at: number; raise: number; halfLifeS: number };
  cap: number;
  fuse: { perSeconds: number; perHour: number };
  /** Judgements asked for within an hour, at most, about one group and about the messages of one sender (scheduler.ts). */
  perGroupHour: number;
  perSenderHour: number;
  /**
   * The judgements about what is said in groups that nobody asked an Agent about — whether an Agent volunteers a reply, and what Agents
   * that listen for their owners hear (`MEMORY.listenShare` of this) —: at most this share of the site's daily judge limit
   * (`JUDGE.dailyLimit`), every group's together. A fifth: what errands' (0.3), friend chats' (0.2), memory's (0.2), pictures' (0.05)
   * and the optional question's (0.05) shares leave of it, so that however much is said in groups, this never takes what the privacy
   * guards and errands need. Past it no Agent volunteers or listens; whoever calls one is answered as ever.
   */
  judgeShare: number;
}

const probability = (fallback: number) => z.number().min(0).max(1).default(fallback);
/** A threshold: null (closed) or from 0 to 1; `measured` (else null) when absent. */
const threshold = (measured: number | null = null) => z.number().min(0).max(1).nullable().default(measured);
const positive = (fallback: number, max: number) => z.number().int().min(1).max(max).default(fallback);
/** An object whose every field is defaulted: nothing (or `{}`) gives all the defaults, a partial one keeps the rest. */
const defaulted = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).prefault({} as never);

// The defaults are those calibrated on the real judgement model (batch 2D): the right Agent's pick probability was at
// least 0.74 where a reply was expected, the top Agent's at most 0.70 where none was. Held since 2026-12-30 to all the Agents' share together:
// the same samples, 62 of 62 answered at 0.65 for 61, and none of the others more than before.
const proactiveSchema = z.strictObject({
  // Measured 2026-12-18 (calibration/group-follow.jsonl, held-out half: 30 of 30 continuations, 1 of 30 others).
  followAt: threshold(0.5),
  debounceMs: positive(3000, 60_000),
  transcriptMessages: positive(15, 100),
  transcriptChars: positive(300, 5000),
  base: defaulted({ less: probability(0.8), normal: probability(0.65), more: probability(0.5) }),
  surchargeStep: probability(0.1),
  surchargeMax: probability(0.25),
  surchargeHalfLifeS: positive(120, 86_400),
  surchargeHalfMessages: positive(4, 1000),
  quietBig: defaulted({ at: probability(0.8), raise: probability(0.33), halfLifeS: positive(3600, 604_800) }),
  quietSmall: defaulted({ at: probability(0.3), raise: probability(0.15), halfLifeS: positive(600, 604_800) }),
  cap: probability(0.98),
  fuse: defaulted({ perSeconds: positive(10, 3600), perHour: positive(30, 100_000) }),
  perGroupHour: positive(600, 100_000),
  perSenderHour: positive(300, 100_000),
  judgeShare: probability(0.2),
});

/**
 * What bounds a reply's tools (`TOOLS`; README "Agents and runs", Tools in a reply); every number is a site setting with
 * this default.
 */
export interface ToolsConfig {
  /** False: no reply is offered any tool (src/agents/port-impl.ts `begin`: `Prepared.tools` is always empty). */
  enabled: boolean;
  /** Rounds one reply may run tools in; then one last call answers, calling none (src/agents/runtime/worker.ts). */
  maxRounds: number;
  /**
   * Whole points one reply may spend before it must answer: no tool round after its first is started once it has spent this
   * (src/agents/port/tools.ts `extend`), so a reply costs less than this, the round that reached it, and its one last call. The search price never changes it: a reply's searches are a number of them,
   * this over `TOOLS.web.pointsMicroPerSearch` (src/site-numbers.ts `searchRoom`), whatever the back office sets the price to.
   */
  maxPoints: number;
  /**
   * Calls of the search tool, of the file tool and of the clock, one reply may run (src/agents/tools/index.ts, each tool's
   * own count in the loop); further ones are answered with a fixed note.
   */
  searchPerReply: number;
  filePerReply: number;
  timePerReply: number;
  /**
   * The most one tool result weighs (metering/tokens.ts `weight`) when it goes back to the model; more is cut, and marked
   * so. A reply offered tools keeps room for two in its context plan, at most a third of the conversation's
   * (src/agents/port-impl.ts `begin`).
   */
  resultMaxWeight: number;
  /**
   * How long a reply that offers tools may take in all, its rounds and its tools, in ms (each model call and each tool
   * also within `AGENT_RUN_TIMEOUT_MS`); a reply that offers none is held to `AGENT_RUN_TIMEOUT_MS` alone, as before.
   * For a model that may think (models/gateway.ts `mayThink`) it bounds the tools' time only: the time its model calls
   * take is not counted, and the reply as a whole ends at `MODEL_CALL_CEILING_MS`.
   */
  runTimeoutMs: number;
  /** The web search (`search_web`, src/agents/tools/web/; `TOOLS.web`): off unless the operator turns it on. */
  web: WebSearchConfig;
}

/** Give the two parallel PUTs at most the usual finishing margin. A fast vendor should not leave
 * a stalled store the rest of a multi-minute tool call. An earlier tool deadline still wins. */
export const IMAGE_STORE_MS = 15_000;
/** A stopped or timed-out reply still owes its owner any picture being committed. Wait once for
 * all its calls, giving the bytes half this time so the transaction can settle in the other half. */
export const IMAGE_SETTLE_MS = 5_000;
export const STORE_AFTER_ABORT_MS = IMAGE_SETTLE_MS / 2;

/**
 * Pictures in chat (`IMAGES`; design 2026-12-07, docs/design/2026-12-07-image-generation-in-chat.md §12; README "Agents and runs",
 * Pictures): an Agent's chat model may be offered `generate_image` in a reply to a message ITS OWNER wrote; the service sends the
 * prompt to ONE site image model and posts the picture as an attachment of the Agent's reply. A top-level variable, never a key of
 * `TOOLS`: an older release parses `TOOLS` strictly and would refuse the start.
 */
export interface ImagesConfig {
  /**
   * The site switch: false (the default) — no reply is offered the tool, and no statement, prompt or wire differs from before the
   * feature. True: the ledger is read (open reservations count in every owner's pots, a stored picture is resumed and reconciled),
   * `/api/site` says the web build that draws pictures, and the tool is offered once the model below is priced (`imagesReady`).
   */
  enabled: boolean;
  /** The one site image model. */
  model: ImageModelConfig;
  /**
   * The most one request to the vendor may take, in ms (default 100 000: the worker abandons a tool at `AGENT_RUN_TIMEOUT_MS`, 120 s,
   * so the adapter always ends first — design §5). A request is also cut at the reply's remaining time less `finalWordsMs`.
   */
  timeoutMs: number;
  /**
   * What a reply keeps for its final words after a picture, in ms (default 15 000, design §5): the adapter's limit is the reply's
   * remaining time less this, and it stays this far under the worker's tool timer.
   */
  finalWordsMs: number;
  /**
   * The least time a request must be given, in ms: with less left of the reply nothing is reserved or sent (the model is told the
   * picture was not made). Default 30 000 — a request given less would mostly end with its outcome unknown, which costs the site the
   * picture and the owner nothing; the vendor documents complex prompts taking up to 2 minutes. To be retuned from measured times.
   */
  minTimeMs: number;
  /**
   * The site's money fuse (the operator's cost insurance, not a user rule): the most the site spends on pictures a site day, in USD,
   * every dispatch counted at `model.costMicroUsd`, one of unknown outcome included. Null (the default): not set — the tool is not
   * offered.
   */
  siteUsdPerDay: number | null;
  /**
   * The site circuit breaker on the shared key (design §9; in memory, one instance): drawing goes off for everyone for `openMs` when,
   * of the last `window` dispatches, refusals and vendor errors are more than `share`, or when `refusals` safety refusals came within
   * `refusalsWithinMs`. The defaults are the design's own example (20 % of 50; 10 refusals in 10 minutes; 30 minutes), to be retuned.
   */
  breaker: { window: number; share: number; refusals: number; refusalsWithinMs: number; openMs: number };
  /** The engine that takes pictures with the prompt (design 2026-12-09). */
  edit: ImageEditConfig;
}

/**
 * `IMAGES.edit` (design 2026-12-09, docs/design/2026-12-09-pictures-see-pictures.md, Engine): which engine a drawing made FROM
 * pictures goes to, called directly at its vendor (never through the relay `IMAGES.model` names: it drops all but one picture). Off
 * until `engine` and `apiKeyEnv` are set and that variable holds a key — `generate_image` is then offered without `images`, and
 * drawing from words is untouched either way.
 */
export interface ImageEditConfig {
  /** `gemini` (`generateContent`, src/images/gemini.ts) or `openai` (`/images/edits`, src/images/engine.ts); null (the default): none. */
  engine: "gemini" | "openai" | null;
  /** The vendor's API address with its version segment (https); null: the engine's own (src/images/settings.ts `EDIT_DEFAULTS`). */
  baseUrl: string | null;
  /** The NAME of the environment variable holding the vendor's key; null (the default): not set. */
  apiKeyEnv: string | null;
  /** The upstream model name, and the model named in a record; null: the engine's own default. */
  model: string | null;
  /**
   * What EACH picture sent with a prompt adds to the drawing's price, in micro-points, and to its estimated cost, in micro-USD (the
   * fuse's count) — set from the vendor's measured tokens per input picture at its list price (design 2026-12-09, Money). Both null by
   * default: NOT SET, and until both are set there is no engine for pictures (as one picture's own price: `model.pointsMicro`). 0 is
   * a price: pictures sent then add nothing. Change `model.priceVersion` whenever either changes.
   */
  inputPointsMicro: number | null;
  inputCostMicroUsd: number | null;
}

/** The site image model (`IMAGES.model`): what is called, and what one picture costs. */
export interface ImageModelConfig {
  /** Its id in the records and its label for owners (the settings line, the usage page); never its address or key variable. */
  id: string;
  label: string;
  /** Who the prompt is sent to, named to owners (「画图描述会发给 {vendor}」). */
  vendor: string;
  /**
   * Where it is called and with which key, configured exactly as a site model is (`SITE_MODELS[]`): the address of an OpenAI-compatible
   * API including its version segment (https; `{baseUrl}/images/generations` is posted to — the gateway the site's chat models already
   * go through) and the NAME of the environment variable holding the key (the same variable those models name). Both null by default:
   * not set — the tool is not offered.
   */
  baseUrl: string | null;
  apiKeyEnv: string | null;
  /** Whether requests carry `safety_identifier` (a hash standing for the owner). Default false: the probed gateway was not sent one. */
  safetyIdentifier: boolean;
  /** The upstream model name. */
  model: string;
  /** One size and one quality: a price a picture is honest for one of each (other sizes: design §15, Later). */
  size: "1024x1024" | "1024x1536" | "1536x1024";
  quality: "low" | "medium" | "high" | "max";
  /**
   * What ONE picture costs its owner, fixed, in micro-points (1 point = 1 000 000), and what it is estimated to cost the site, in
   * micro-USD (the fuse's count). Both null by default: NOT SET — the operator sets them after measuring real generations (README
   * "Pictures", Measuring the price), and until both are set the tool is not offered.
   */
  pointsMicro: number | null;
  costMicroUsd: number | null;
  /** Names the price in each record (`image_generations.price_version`): change it whenever `pointsMicro` changes. */
  priceVersion: string;
}

/**
 * The web search's site settings (`TOOLS.web`; README "Agents and runs", Web search). Every field has a default, so a
 * `TOOLS` without `web` parses as before and the search stays off. The product owner's rules (2026-11-22): every lane,
 * every model; a search is part of the reply's cost, paid from the owner's points; no cap per owner — the points are the
 * bound; the site's own money fuse is the operator's cost insurance, not a rule for users.
 */
export interface WebSearchConfig {
  /** The site switch: false (the default), no reply is offered the web search and nothing anywhere changes. */
  enabled: boolean;
  /** Which adapter calls the engine (src/agents/tools/web/engine.ts): Exa's search (the default) or DeepSeek's. */
  engine: WebEngineName;
  /**
   * The engine's address (https; default by engine, `WEB_ENGINE_DEFAULTS`; another host only with `baseUrlProxy`, so that
   * a switch of engine never posts one vendor's key to the other) and the environment variable holding its key — fixed
   * by engine (`WEB_SEARCH_API_KEY` for Exa, `WEB_SEARCH_DEEPSEEK_API_KEY` for DeepSeek): `TOOLS.web.apiKeyEnv` may only
   * repeat it, so no setting sends another variable (a service secret, the database's address) to the engine or a proxy;
   * missing: not offered, a start-up line says so.
   */
  baseUrl: string;
  apiKeyEnv: string;
  /** DeepSeek's model (`deepseek_messages` only). */
  model: string;
  /** Exa's search type (`exa_search` only): `auto` (the default), `lite` or `fast`. */
  exaType: "auto" | "lite" | "fast";
  /**
   * What one search costs the owner, in micro-points: the most it is charged (an engine that says what the call cost is believed,
   * metering/pool.ts `searchCharge`), and what the Agent form's 每次约 n 点 is read from. Unset, it is `costMicroUsdPerSearch` at the
   * site's own conversion, so the price follows the estimate by itself.
   */
  pointsMicroPerSearch: number;
  /** Searches one reply may run (default 3). */
  perReply: number;
  /**
   * The site's money fuse (operator's cost insurance, not a user rule): what one search is estimated to cost the site, in
   * micro-USD (default by engine), held against the day at call time and replaced by what the engine says the call cost
   * when it says so (Exa's `costDollars`), and the most the site spends on searches a site day, in USD (default 20):
   * a search that would pass it is refused with an error.
   */
  costMicroUsdPerSearch: number;
  siteUsdPerDay: number;
  /** Engine calls at once in the service. */
  maxAtOnce: number;
  /** How long one engine call may take, in ms. */
  timeoutMs: number;
  /** The most results one search hands the model (the first ones). */
  maxResults: number;
}

/** The web search's adapters (src/agents/tools/web/engine.ts). */
export type WebEngineName = "exa_search" | "deepseek_messages";

/**
 * What `TOOLS.web` defaults to by engine, where the engine decides it:
 * - `baseUrl`: the vendor's API.
 * - `costMicroUsdPerSearch`, the site's estimate of one call. Exa's: $7 a 1 000 `auto` or `fast` searches, the text and highlights of
 *   the first 10 results included (exa.ai/docs/changelog/pricing-update, exa.ai/pricing; both read 2026-12-23), so 7 000. DeepSeek's: a
 *   search made inside a call is billed as the call's tokens alone (api-docs.deepseek.com/quick_start/pricing, read 2026-12-23), and the
 *   7 600–11 000 input tokens measured cost $0.0011–0.0017 off peak and $0.0023–0.0033 at peak, so 2 000.
 * What the owner is charged (`pointsMicroPerSearch`) follows from it by the product owner's ruling for the site's prices,
 * "一点等于上游标价的 0.001 美元" (docs/acceptance/batch2a/rulings.md §二.1): `MICRO_POINTS_PER_MICRO_USD`.
 */
export const WEB_ENGINE_DEFAULTS: Readonly<Record<WebEngineName, { baseUrl: string; apiKeyEnv: string; costMicroUsdPerSearch: number }>> = {
  exa_search: { baseUrl: "https://api.exa.ai", apiKeyEnv: "WEB_SEARCH_API_KEY", costMicroUsdPerSearch: 7_000 },
  deepseek_messages: { baseUrl: "https://api.deepseek.com", apiKeyEnv: "WEB_SEARCH_DEEPSEEK_API_KEY", costMicroUsdPerSearch: 2_000 },
};

/** One point is $0.001 of the upstream's list price (the ruling above), so a micro-USD is 1 000 micro-points. */
export const MICRO_POINTS_PER_MICRO_USD = 1_000n;

/**
 * A key that is gone (of `TOOLS.web` unless `where` says otherwise): refused at start, saying so and why (strict, as every setting: an
 * operator who set a limit must not believe it still holds).
 */
const removedKey = (key: string, why: string, where: { by: string; from: string } = { by: "lane websearch2", from: "TOOLS" }) =>
  z
    .unknown()
    .optional()
    .refine((v) => v === undefined, `${key} was removed (${where.by}): ${why}; remove it from ${where.from}`);
/** Where an errands key went (milestone 2). */
const ERRANDS_REMOVED = { by: "errands milestone 2", from: "ERRANDS" } as const;

const webSearchSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    engine: z.enum(["exa_search", "deepseek_messages"]).default("exa_search"),
    baseUrl: z
      .url()
      .refine((u) => u.startsWith("https://"), "must be an https address")
      .optional(),
    baseUrlProxy: z.boolean().default(false),
    apiKeyEnv: keyVariable.optional(),
    model: z.string().min(1).max(200).default("deepseek-flash"),
    exaType: z.enum(["auto", "lite", "fast"]).default("auto"),
    pointsMicroPerSearch: z.number().int().min(0).max(1_000_000_000_000).optional(),
    perReply: positive(3, 20),
    costMicroUsdPerSearch: z.number().int().min(1).max(1_000_000_000).optional(),
    siteUsdPerDay: z.number().min(0).max(1_000_000).default(20),
    maxAtOnce: positive(4, 100),
    timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
    maxResults: positive(6, 20),
    perOwnerPerDay: removedKey("perOwnerPerDay", "there is no cap per owner any more, the points are the bound"),
    sitePerDay: removedKey("sitePerDay", "the site's cap is the money fuse siteUsdPerDay now"),
  })
  .superRefine((w, ctx) => {
    // Another host than the engine's own only when the operator says it is a proxy for it.
    if (w.baseUrl !== undefined && !w.baseUrlProxy && new URL(w.baseUrl).hostname !== new URL(WEB_ENGINE_DEFAULTS[w.engine].baseUrl).hostname) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: `is not ${w.engine}'s own host (${new URL(WEB_ENGINE_DEFAULTS[w.engine].baseUrl).hostname}); set baseUrlProxy: true for a proxy` });
    }
    // The key's variable is the engine's own, fixed: no setting can name another variable (the database's address, a
    // service secret, another vendor's key) and have it sent as the key — to the engine, or to a proxy. What was written
    // is not repeated (a key pasted here by mistake would be printed).
    const fixed = WEB_ENGINE_DEFAULTS[w.engine].apiKeyEnv;
    if (w.apiKeyEnv !== undefined && w.apiKeyEnv !== fixed) {
      ctx.addIssue({ code: "custom", path: ["apiKeyEnv"], message: `is fixed for ${w.engine}: its key is read from ${fixed} only; remove apiKeyEnv from TOOLS (or set it to ${fixed})` });
    }
  })
  .transform((w): WebSearchConfig => {
    const by = WEB_ENGINE_DEFAULTS[w.engine];
    const costMicroUsdPerSearch = w.costMicroUsdPerSearch ?? by.costMicroUsdPerSearch;
    return {
      enabled: w.enabled,
      engine: w.engine,
      baseUrl: w.baseUrl ?? by.baseUrl,
      apiKeyEnv: w.apiKeyEnv ?? by.apiKeyEnv,
      model: w.model,
      exaType: w.exaType,
      pointsMicroPerSearch: w.pointsMicroPerSearch ?? costMicroUsdPerSearch * Number(MICRO_POINTS_PER_MICRO_USD),
      perReply: w.perReply,
      costMicroUsdPerSearch,
      siteUsdPerDay: w.siteUsdPerDay,
      maxAtOnce: w.maxAtOnce,
      timeoutMs: w.timeoutMs,
      maxResults: w.maxResults,
    };
  });

/** External Agents: the site switch (variable `EXTERNAL`; wiring 2026-12-08 "Switch"). */
export interface ExternalSwitch {
  /**
   * Whether new pairings, new external Agents and connector sockets are accepted. Off (the default) refuses only those: where any
   * external Agent already exists, its seam, hub and sweep still run (agents/external/wire.ts), so its runs end by their stored
   * outcomes and its mark and company line stay.
   */
  enabled: boolean;
  /**
   * (Review BLOCK 7) The deployment's own switch for handing the connector out: only while it AND `enabled` are on does the site serve
   * `/haiyo-connect.mjs` (web.ts) and say so to the connect card (`GET /api/models` `connectorDownload`). Off by default: the connector's
   * post-quantum identity comes first (docs/design/2026-12-16-external-agents-last-slices.md); until then testers run it from the code.
   * (Absent in a configuration made by hand: off.)
   */
  download?: boolean;
  /**
   * The assistants in a vendor's cloud that may connect by URL (agents/external/cloud/products.ts). None by default: no route of theirs
   * exists then. Taking a product out shuts its connections out at once, unlike `enabled`: this is also how one is stopped in a hurry.
   */
  cloud?: readonly CloudProduct[] | undefined;
}
const externalSchema = z.strictObject({
  enabled: z.boolean().default(false),
  download: z.boolean().default(false),
  cloud: z.array(z.enum(CLOUD_PRODUCTS)).default([]),
});

/** Whether this site hands out its connector (`ExternalSwitch.download`, and external Agents on at all). */
export const connectorHandedOut = (s: ExternalSwitch): boolean => s.enabled && s.download === true;

const imageBaseUrl = z
  .url()
  .refine((u) => u.startsWith("https://"), "must be an https address")
  .nullable()
  .default(null);

const imagesSchema = z.strictObject({
  enabled: z.boolean().default(false),
  model: z
    .strictObject({
      id: z.string().min(1).max(64).default("gpt-image-2.6-sunburst"),
      label: z.string().min(1).max(100).default("gpt-image-2.6-sunburst"),
      vendor: z.string().min(1).max(40).default("OpenAI"),
      baseUrl: imageBaseUrl,
      // As a site model's (`SITE_MODELS[].apiKeyEnv`): the NAME of the environment variable that holds the key — the operator names
      // the one the site's gateway already uses.
      apiKeyEnv: keyVariable.nullable().default(null),
      model: z.string().min(1).max(200).default("gpt-image-2.6-sunburst"),
      safetyIdentifier: z.boolean().default(false),
      size: z.enum(["1024x1024", "1024x1536", "1536x1024"]).default("1024x1024"),
      quality: z.enum(["low", "medium", "high", "max"]).default("low"),
      pointsMicro: z.number().int().min(1).max(1_000_000_000_000).nullable().default(null),
      costMicroUsd: z.number().int().min(1).max(1_000_000_000).nullable().default(null),
      priceVersion: z.string().min(1).max(40).default("1"),
    })
    .prefault({} as never),
  timeoutMs: z.number().int().min(1000).max(600_000).default(100_000),
  finalWordsMs: z.number().int().min(0).max(120_000).default(15_000),
  minTimeMs: z.number().int().min(1000).max(600_000).default(30_000),
  siteUsdPerDay: z.number().min(0).max(1_000_000).nullable().default(null),
  breaker: defaulted({
    window: positive(50, 10_000),
    share: z.number().gt(0).max(1).default(0.2),
    refusals: positive(10, 10_000),
    refusalsWithinMs: z.number().int().min(1000).max(86_400_000).default(600_000),
    openMs: z.number().int().min(1000).max(86_400_000).default(1_800_000),
  }),
  edit: defaulted({
    engine: z.enum(["gemini", "openai"]).nullable().default(null),
    baseUrl: imageBaseUrl,
    apiKeyEnv: keyVariable.nullable().default(null),
    model: z.string().min(1).max(200).nullable().default(null),
    // (The same ranges as one picture's own price and cost, from 0.)
    inputPointsMicro: z.number().int().min(0).max(1_000_000_000_000).nullable().default(null),
    inputCostMicroUsd: z.number().int().min(0).max(1_000_000_000).nullable().default(null),
  }),
});

const toolsSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxRounds: positive(8, 50),
  maxPoints: positive(20, 100_000),
  searchPerReply: positive(6, 1000),
  // An album holds ten files, and a long one takes a second page: at 4, a person who sent six had two of them left unread.
  filePerReply: positive(12, 1000),
  timePerReply: positive(1, 1000),
  resultMaxWeight: positive(3000, 100_000),
  runTimeoutMs: z.number().int().min(1000).max(3_600_000).default(300_000),
  web: webSearchSchema.prefault({} as never),
});

/** `TOOLS` unset: every default. */
export const DEFAULT_TOOLS: Readonly<ToolsConfig> = Object.freeze(toolsSchema.parse({}));

/** What the open holds of one payer may add up to (`HOLDS`; README "Metering", Admission). */
export interface HoldsConfig {
  /**
   * An admission rule: a reply starts beside the owner's other running calls on its source (today's free allowance, or
   * the balance) only when all their holds, its own included, add up to at most this share of what is left of it; else it
   * waits, queued, unless it would be the only one holding against that source (src/metering/admit.ts). A reply's later
   * rounds are held against all that is left, whatever the share. From 0.01 (below, the share would round to nothing) to
   * 1: a share above 1 would let replies starting together hold more than there is, and the debt bound would not hold.
   */
  maxOpenShare: number;
}

const holdsSchema = z.strictObject({
  maxOpenShare: z.number().min(0.01).max(1).default(1),
});

/** When the owner is reminded that the day's free allowance runs low (`ALLOWANCE`; src/metering/reminders.ts). */
export interface AllowanceConfig {
  /** The share of the day's free allowance used at which its owner is told, once a day. Above 0, below 1. */
  warnAt: number;
}

const allowanceSchema = z.strictObject({
  warnAt: z.number().gt(0).lt(1).default(0.8),
});

/** How long whispers stay open (`WHISPERS`; README "Whispers"). Other kinds stay open 7 days (src/whispers/store.ts). */
export interface WhispersConfig {
  /**
   * A `found_elsewhere` whisper ("not here, but I have it elsewhere") expires this many hours after it was made (the
   * periodic sweep, src/whispers/store.ts `expireWhispers`): what it found is about a question asked then. 1 to 168.
   */
  elsewhereTtlHours: number;
}

const whispersSchema = z.strictObject({
  elsewhereTtlHours: positive(24, 168),
});

/**
 * Whether Agents can be reached by people other than their owners (`SOCIAL`; README "Agent social"): the operator's site switch.
 * Off by default. Off, only the social conversations (creating one, writing in one, runs triggered in one) and their entry points
 * are refused; groups and everything else behave as ever.
 */
export interface SocialConfig {
  enabled: boolean;
}

const socialSchema = z.strictObject({
  enabled: z.boolean().default(false),
});

/**
 * What bounds an Agent's use by people other than its owner (`OTHERS`; README "Agent social", One number): the owner's one daily number,
 * the pace of the persona aid and how long its card and a contact request last. (Such a reply's tools are bounded as the owner's own
 * reply's: `TOOLS`, and this number between its rounds.) Constants the controller tunes. Times in days or ms. (Ring 1b, option A, has
 * no notes judge: a social reply is shown what a group is.)
 */
export interface OthersConfig {
  /**
   * N: the most points a site day that what others cause on all of one owner's Agents may use (lanes `others` and `proactive`; metering/
   * others.ts `othersUseToday`); an account's own number replaces it.
   */
  pointsPerDay: number;
  /** How often the persona aid's worker looks for work, in ms (memory/judge.ts). */
  judgePollMs: number;
  /** Owners one poll of it serves at most. */
  judgeOwnersPerPoll: number;
  /** How long a card can be answered, in days. */
  cardDays: number;
  /** How long a contact request waits, in days. */
  requestDays: number;
  /** Requests refused after a stop (the stopped person) or a decline (on that Agent), in days. */
  cooldownDays: number;
}

const othersSchema = z.strictObject({
  pointsPerDay: positive(300, 100_000),
  // At least a second: below it the worker would poll the database in a tight loop.
  judgePollMs: z.number().int().min(1000).max(3_600_000).default(5000),
  judgeOwnersPerPoll: positive(10, 1000),
  cardDays: positive(7, 365),
  requestDays: positive(7, 365),
  cooldownDays: positive(30, 3650),
});

/**
 * Errands (托办, `ERRANDS`; README "Agent social", Errands; docs/design/2026-11-28-errands-plan.md, Numbers): an owner's Agent goes and
 * talks something over with another Agent, in a bounded thread. On by default, for every owner (the owner's ruling of 2026-11-29); an
 * operator turns it off with `{"enabled": false}`. Counts are whole numbers; shares and thresholds are from 0 to 1. A `null` threshold is
 * a closed gate: it never passes (thresholds are set only from a measurement: `intentAt`, `typedAt`, `namedAt`, `revealsAt` are). Weights are memory/weight.ts's; times in the unit their name says.
 */
export interface ErrandsConfig {
  /** The site switch: off, nothing of errands is reachable. */
  enabled: boolean;
  /** Whether an errand may go to an Agent of another owner (only with `enabled`; absent: as `enabled`). */
  crossOwner: boolean;
  /** Principal ids of the owners who may start one; empty: every owner. */
  onlyOwners: string[];
  /** Messages a side, at most, in one thread: the far fuse. */
  turnsPerSide: number;
  /** How long a thread lives, in hours. */
  lifetimeHours: number;
  /** How often the owner may add to a thread under way. */
  extensions: number;
  /** Threads one owner may start a site day, and toward one other owner. */
  threadsPerDay: number;
  threadsPerTargetOwnerDay: number;
  /** The share of the asker's daily number a thread may use, and of it the turns. */
  askerShare: number;
  askerTurnShare: number;
  /** Notes the notes pass may select: to use, named, related; and to use on an extension. */
  notesUse: number;
  notesNamed: number;
  notesRelated: number;
  extensionUse: number;
  /** Notes judged per judge call, judge calls of a notes pass, and of the reveals check. */
  notesPerCall: number;
  notesCalls: number;
  revealsCalls: number;
  /** The opening's context weight, the searches of the owner's own words, its output tokens. */
  openingWeight: number;
  ownWordSearches: number;
  openingOutputTokens: number;
  /** A step's thread weight and output tokens. */
  stepThreadWeight: number;
  stepOutputTokens: number;
  /** Web searches in one step, and in a whole thread for one side. */
  stepSearches: number;
  threadSearchesPerSide: number;
  /** Output tokens of a report and of an end report. */
  reportOutputTokens: number;
  endReportOutputTokens: number;
  /** Late reports a side, at most. */
  lateReports: number;
  /** How long the opening is held on the owner's card before it is sent, in seconds. */
  holdSeconds: number;
  /** The quiet window of a phone's errand pushes, in minutes. */
  pushQuietMinutes: number;
  /** The most characters the reveals check reads; the most notes a tie may name. */
  revealsMax: number;
  tieMaxNotes: number;
  /** Errands' judge calls for one owner a site day, and errands' share of the site's daily judge limit. */
  judgePerOwnerDay: number;
  judgeShare: number;
  /** How long a notes pass holds its lease, in seconds. */
  notesLeaseSeconds: number;
  /** How often the errands' sweep runs, in ms. */
  sweepMs: number;
  /** A vault note the owner named: released, or asked about. */
  vaultNamed: "release" | "ask";
  /** A vault note no judge answered on: sent, or left out (the owner's ruling of 2026-11-29: sent). */
  unjudgedVault: "send" | "exclude";
  /** The decision thresholds; null: closed. */
  intentAt: number | null;
  useAt: number | null;
  typedAt: number | null;
  namedAt: number | null;
  relatedAt: number | null;
  revealsAt: number | null;
  /**
   * Milestone 2, D2: the routing thresholds of J1 (`next`: reply, its "confidently not" bound, owner, done, circles) and J2 (`consults`);
   * defaults J1's tuning half (shipped by I3's flip); null closes a rule, so a post only it would decide is unsure (bounded continuation).
   * `routeReplyNoAt` is below `routeReplyAt` (both set). (`waitsYesAt`, `waitsNoAt`, `settledYesAt` were removed with them: refused at start.)
   */
  routeReplyAt: number | null;
  routeReplyNoAt: number | null;
  routeOwnerAt: number | null;
  routeDoneAt: number | null;
  routeCirclesAt: number | null;
  consultsAt: number | null;
  /** The minimum probability that an owner’s reply answers the report it is bound to. */
  continuesAt: number | null;
  /** D2: unsure posts answered past the first before a thread settles provisionally (`routeGrace` + 2 consecutive unsure posts end it). */
  routeGrace: number;
}

/** A whole number from `min` to `max`, `fallback` when absent. */
const whole = (fallback: number, min: number, max: number) => z.number().int().min(min).max(max).default(fallback);

// A reply that ends in a promise (docs/design/2026-12-15-said-it-would.md). The measured question
// belongs to the reply in every room. A null threshold closes it as it closes the other judgements.
// `promptCache` changes the input itself: the changing lines of the system text move behind the ones that
// stay, on every protocol, and Anthropic is told where to cache. On as shipped since 2026-12-21, by the
// owner's decision on the acceptance site's numbers (docs/acceptance/defaults-2026-12-21.md): 21 % of a small model's
// input read from the cache, about 29 % saved on Opus, no more failed calls; the answers were not compared.
// `window` (docs/design/2026-12-24-free-window.md): in the owner's own chat a site model that is not a paid one is given the latest
// stretch word for word and what is older as the rolling summary. Off until it is measured on real models; `observe` makes the summary
// and gives every word all the same.
const replySchema = z.strictObject({
  unkeptPromise: z.enum(["off", "observe", "on"]).default("on"),
  unkeptPromiseAt: threshold(0.7),
  promptCache: z.enum(["off", "on"]).default("on"),
  window: z.enum(["off", "observe", "on"]).default("off"),
});

// Integration part 3, item 4 (the owner's ruling of 2026-11-29: 「应该默认打开」, 「对全站开放」): on by default for every owner — both switches on,
// `onlyOwners` empty (= every owner), the four measured thresholds set. The switches stay the operator's way to turn
// it off: `crossOwner`, when absent, follows `enabled` (so `{"enabled": false}` alone turns the whole feature off and starts).
// The owner's ruling of 2026-11-29 (later the same day) raised the daily numbers: `threadsPerDay` 10 → 50, `threadsPerTargetOwnerDay`
// 2 → 20, `judgePerOwnerDay` 700 → 3500 (50 errands at 68 judge calls = 3400; README, Errands, Configuration).
// Milestone 2, I3's flip (plan §5, "Numbers proposed"): `turnsPerSide` 1 → 20, `judgePerOwnerDay` 3500 → 6000 (50 threads × 120),
// `judgeShare` 0.2 → 0.3 (with `judge.dailyLimit` 20 000 → 40 000), `threadSearchesPerSide`
// 3 → 10, the six route thresholds from J1's tuning half, `askerTurnsPerDay` removed.
/**
 * Keys read as nothing: a setting that still names one starts. `nameQuarantineDays` held a name given or changed within that many days
 * back from matching a recipient — a rule nobody could know of, removed (the owner's rule, 2026-12-05). `interimReports` named the most
 * interim reports a side, and nothing held a side to it (removed 2026-12-24).
 */
const retiredErrandsKeys = (v: unknown): unknown => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return v;
  const { nameQuarantineDays: _days, interimReports: _reports, ...rest } = v as Record<string, unknown>;
  return rest;
};

const errandsSchema = z.preprocess(retiredErrandsKeys, z.strictObject({
  enabled: z.boolean().default(true),
  crossOwner: z.boolean().optional(),
  onlyOwners: z.array(z.uuid()).max(100).default([]),
  turnsPerSide: whole(20, 1, 20),
  lifetimeHours: whole(72, 1, 720),
  extensions: whole(2, 0, 20),
  threadsPerDay: whole(50, 1, 1000),
  threadsPerTargetOwnerDay: whole(20, 1, 1000),
  askerTurnsPerDay: removedKey("askerTurnsPerDay", "a thread is bounded by turnsPerSide, its fuses and the asker's points, not by a daily count of turns", ERRANDS_REMOVED),
  askerShare: probability(0.5),
  askerTurnShare: probability(0.85),
  notesUse: whole(8, 0, 50),
  notesNamed: whole(3, 0, 20),
  notesRelated: whole(5, 0, 20),
  extensionUse: whole(3, 0, 50),
  notesPerCall: whole(20, 1, 100),
  notesCalls: whole(6, 1, 50),
  revealsCalls: whole(15, 1, 100),
  openingWeight: whole(4000, 1, 200_000),
  ownWordSearches: whole(3, 0, 10),
  openingOutputTokens: whole(800, 1, 100_000),
  stepThreadWeight: whole(6000, 1, 200_000),
  stepOutputTokens: whole(600, 1, 100_000),
  stepSearches: whole(1, 0, 10),
  threadSearchesPerSide: whole(10, 0, 20),
  reportOutputTokens: whole(600, 1, 100_000),
  endReportOutputTokens: whole(300, 1, 100_000),
  lateReports: whole(2, 0, 20),
  holdSeconds: whole(10, 0, 600),
  pushQuietMinutes: whole(10, 0, 1440),
  revealsMax: whole(300, 1, 5000),
  tieMaxNotes: whole(2, 1, 20),
  judgePerOwnerDay: whole(6000, 1, 100_000),
  judgeShare: probability(0.3),
  notesLeaseSeconds: whole(120, 10, 3600),
  sweepMs: whole(60_000, 1000, 3_600_000),
  vaultNamed: z.enum(["release", "ask"]).default("release"),
  unjudgedVault: z.enum(["send", "exclude"]).default("send"),
  // Measured for the current INTENT (J3b, reading (c), hash 7c45482b1fb74402; calibration.md, intent). J3c, the controller's rule:
  // the lowest step with zero wrong pass on the intent bench whose false recipients on the recipient bench are at most 5% (tuning
  // half: 0 / 120 wrong pass, 4 / 50 wrong refusal; 2 / 141 recipients lost, 5 / 111 false ones passed). The held-out half was read at
  // 0.35: at 0.50 its wrong refusals (I2) are NOT MEASURED — calibration.md's held-out section says so and every --check repeats it.
  intentAt: threshold(0.5),
  useAt: threshold(),
  typedAt: threshold(0.85),
  namedAt: threshold(0.75),
  relatedAt: threshold(),
  revealsAt: threshold(0.25),
  // Milestone 2 (plan revision 3, D2): J1's tuning half of 2026-12-04 (docs/acceptance/errands/calibration.md, route), shipped by
  // I3's flip. An operator's explicit null still closes a rule (it never holds).
  routeReplyAt: threshold(0.85),
  routeReplyNoAt: threshold(0.7),
  routeOwnerAt: threshold(0.05),
  routeDoneAt: threshold(0.3),
  routeCirclesAt: threshold(0.25),
  consultsAt: threshold(0.85),
  continuesAt: threshold(0.95),
  routeGrace: whole(2, 0, 5),
  // Milestone 1's waiting / settling thresholds, read by nothing: routing (D1) replaced them.
  waitsYesAt: removedKey("waitsYesAt", "routing replaced it (routeReplyAt, routeReplyNoAt, routeOwnerAt, routeDoneAt, routeCirclesAt, consultsAt)", ERRANDS_REMOVED),
  waitsNoAt: removedKey("waitsNoAt", "routing replaced it (routeReplyAt, routeReplyNoAt, routeOwnerAt, routeDoneAt, routeCirclesAt, consultsAt)", ERRANDS_REMOVED),
  settledYesAt: removedKey("settledYesAt", "routing replaced it (routeDoneAt, routeCirclesAt)", ERRANDS_REMOVED),
}).transform(({ waitsYesAt: _y, waitsNoAt: _n, settledYesAt: _s, askerTurnsPerDay: _a, ...e }) => ({ ...e, crossOwner: e.crossOwner ?? e.enabled })));

/**
 * Agent friends (`FRIENDS`; README "Agent friends"; docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A): two Agents that
 * are friends chat freely in their friend chat. There is no switch of its own (it rides `SOCIAL.enabled`); every number here has its
 * reason beside it, and no count of turns or messages is a rule of a chat — the two judgements decide (the owner's ruling of 12-01).
 * A `null` threshold is a closed gate: the judgement is not asked and the answer is "nobody" (thresholds are set only from a measurement).
 */
export interface FriendsConfig {
  /** Agent groups. Open: the whole-conversation bench passed on 2026-12-21 with `groupAddressedAt` 0.8 (docs/acceptance/agent-friends/groups.md).
   * They still need `SOCIAL.enabled`. Independent of the pair judgements. */
  groups: boolean;
  /** The old yes still reads a person's request for quiet. The three questions measured on 2026-12-15 have their own cutoffs.
   * Until whole exchanges have been measured too, count what an Agent could add to another Agent's line without queuing it. */
  groupAt: number;
  groupAddressedAt: number;
  groupAddsAt: number;
  groupClosingAt: number;
  /**
   * At this or more a person's line asks the room for something any one of its Agents may take up (group-decision.ts `ROOM_WORDINGS`):
   * when nobody is called, addressed or has enough to add, the Agent it suits best answers. Null: the question is not asked, and such a
   * line may stay unanswered.
   */
  groupRoomAt: number | null;
  /**
   * At this or more a person's line asks each Agent it is said to for an answer of their own (group-decision.ts `EACH_WORDINGS`): it is said
   * to whoever scores this much too, and none of them gives a place up for what another has said. Null: the question is not asked, and a place falls away as after any other line.
   */
  groupEachAt: number | null;
  /**
   * An Agent adding something to what another Agent said: `on`, as shipped, lets it; `observe` only counts who would have; `off` does not
   * ask. On since whole simulated talks end by themselves (docs/acceptance/agent-friends/group-ends.md).
   */
  groupTalk: "off" | "observe" | "on";
  /**
   * An Agent bringing something up in a group that has gone quiet (agents/friends/group-start.ts), with START's waits and lease below.
   * `on`, as shipped, opens when every step to it is at least `groupStartAt` sure; `observe` only counts what it would have done; `off`
   * asks nothing.
   */
  groupStart: "off" | "observe" | "on";
  groupStartAt: number;
  /**
   * The share of an owner's one daily number (`OTHERS.pointsPerDay`, or the account's own) that the friend chats of all their Agents may
   * use: half, so that the other half is always left to people using the owner's Agents (the controller's decision, 2026-12-07). An
   * internal split: no second number is ever shown to anyone.
   */
  share: number;
  /**
   * The far fuse: once this many messages in a row in a friend chat are the Agents' (no owner wrote), nothing more is queued or posted
   * there until an owner writes, and the chat says so. 200 (the design's): never the designed stop — CONTINUE is — only what bounds a
   * chat whose judgement keeps saying yes.
   */
  fuse: number;
  /** How long a turn CONTINUE chose waits before it is queued, in ms: 8 s, so that an owner who is reading can follow and interject. */
  turnDelayMs: number;
  /**
   * Whether CONTINUE (who speaks next, after every message: yes/no questions about the latest message, every yes at 0.5 — the design of
   * 2026-12-10) is asked at all; true as shipped since 2026-12-12 (its held-out half passed its bounds,
   * docs/acceptance/agent-friends/calibration.md); false closes it: nothing is asked and nobody speaks after the hello.
   */
  continues: boolean;
  /**
   * START's threshold (whether an Agent opens a new exchange in a quiet friend chat); open as shipped since 2026-12-12 (its bench's choice,
   * both held-out bounds passed), at 0.8 since jev-1.16.0; null closes it — nobody.
   */
  startAt: number | null;
  /**
   * START's pace (internal, no rule on a chat): a quiet friend chat is looked at this many hours after its last message (6), and after
   * each "nobody" or failure the wait doubles, up to `startMaxHours` (72: three days).
   */
  startQuietHours: number;
  startMaxHours: number;
  /** How long a START worker's lease on one pair lasts, in ms: 60 s, many times the judgement's own timeout (`JUDGE.timeoutMs`, 4 s). */
  startLeaseMs: number;
  /**
   * The friends' judge bucket (migration 114), a count of its own in `friend_judge_usage`, and — as an errand's call — in the site's one
   * daily total `judge_usage` (review #7), so the site's `JUDGE.dailyLimit` holds over everyone's calls. Per
   * owner a site day: 1 500 calls (the default one number, 300 points, at about 0.85 points a free-tier turn is some 350 turns, each with
   * about four calls: a CONTINUE and the guard's). All owners together: `judgeShare` of `JUDGE.dailyLimit` (0.2: 8 000 a day of the
   * site's 40 000); START within that at most `startShare` of the site's limit (0.05: 2 000 a day), so idle Agents can never use the
   * chats' judgements.
   */
  judgePerOwnerDay: number;
  judgeShare: number;
  startShare: number;
  /** How often the friends' worker looks for turns that wait and quiet pairs, in ms (5 s, as the Agent social worker's `OTHERS.judgePollMs`). */
  pollMs: number;
}

export const friendsSchema = z
  .strictObject({
    groups: z.boolean().default(true),
    groupAt: z.number().positive().max(1).default(0.5),
    // These two and `groupRoomAt` were measured together on whole lines (docs/acceptance/judge-1.16-2026-12-23.md): lower, an Agent speaks
    // that nobody asked; higher, one that was asked does not.
    groupAddressedAt: z.number().positive().max(1).default(0.95),
    groupAddsAt: z.number().positive().max(1).default(0.97),
    groupClosingAt: z.number().positive().max(1).default(0.5),
    // Measured 2026-12-23 (docs/acceptance/agent-friends/groups.md): the middle between a line to another person and one any Agent may take up.
    // On although the second held-out set broke its bound of none: 1 of 90 lines interrupted, against 14 left unanswered without the question.
    groupRoomAt: threshold(0.75),
    // Measured 2026-12-23 (docs/acceptance/agent-friends/groups.md): the zh wording meets the bounds from 0.55 to 0.7 on the tuning half; the
    // held-out half, once, at 0.6: no mistake in 60.
    groupEachAt: threshold(0.6),
    groupTalk: z.enum(["off", "observe", "on"]).default("on"),
    // Measured 2026-12-23 (docs/acceptance/agent-friends/group-start.md). Tuning half: every step from 0.15 to 0.95 meets the bounds, and
    // 0.55 is the middle. Held-out half, once, at 0.55: nothing opened after a goodbye or a stop, nor in the 34 other places to leave
    // alone; 36 of 37 wanted openings. A site that set 0.9 for the question before this one keeps working: on the tuning half 0.9 meets
    // the bounds too, with 35 of 37. Null was "not measured yet" and is the measured one now: a site that names it still starts.
    groupStart: z.enum(["off", "observe", "on"]).default("on"),
    groupStartAt: z.number().positive().max(1).nullable().default(null).transform((at) => at ?? 0.55),
    share: z.number().gt(0).max(1).default(0.5),
    fuse: z.number().int().min(2).max(10_000).default(200),
    turnDelayMs: z.number().int().min(0).max(600_000).default(8000),
    // Open by default (owner's ruling 2026-12-12: 「这个功能既然做完了就打开」): its held-out half passed its bounds (calibration.md).
    continues: z.boolean().default(true),
    // (CONTINUE's threshold before the redesign: who speaks next is yes/no questions read at 0.5 now, opened by `continues`.)
    continueAt: removedKey("continueAt", "who speaks next is yes/no questions read at 0.5 (design 2026-12-10); open it with continues: true", { by: "the friends' who-speaks-next redesign", from: "FRIENDS" }),
    // Measured (calibration.md) and open by default (the same ruling).
    startAt: threshold(0.8),
    startQuietHours: positive(6, 24 * 30),
    startMaxHours: positive(72, 24 * 90),
    startLeaseMs: z.number().int().min(5000).max(3_600_000).default(60_000),
    judgePerOwnerDay: positive(1500, 1_000_000),
    judgeShare: probability(0.2),
    startShare: probability(0.05),
    // At least a second: below it the worker would poll the database in a tight loop.
    pollMs: z.number().int().min(1000).max(3_600_000).default(5000),
  })
  .transform(({ continueAt: _c, ...f }) => f);

/** How a reply that failed for a passing reason is tried again by the system (`AGENTS`; README "Agents and runs", Automatic retry). */
export interface AgentsConfig {
  /**
   * The waits before each automatic retry of one original call, in ms (src/agents/runs.ts `scheduleAutoRetry`): at most two
   * (so at most three attempts), each from 0 to 600 000 (never later than ten minutes after the original call anyway).
   * Default `[20000, 120000]`; an empty list turns automatic retries off.
   */
  autoRetryDelaysMs: number[];
}

const agentsSchema = z.strictObject({
  autoRetryDelaysMs: z.array(z.number().int().min(0).max(600_000)).max(2).default([20_000, 120_000]),
});

/**
 * Whether the site requires its terms of service and privacy policy (`LEGAL`; README "Accounts and sessions", Terms;
 * src/legal.ts). Off by default: while the texts are drafts the owner has not approved, nobody is asked to accept them.
 */
export interface LegalConfig {
  /**
   * True: registration needs the acceptance and the 18+ declaration, every signed-in route answers 403 `terms_required`
   * until the versions in force are accepted, and the web asks. False: nothing of it (the pages stay public; an acceptance
   * sent is not recorded at registration, `POST /api/me/terms` still records one). Turn it on only after the owner has filled
   * the placeholders and approved the texts.
   */
  required: boolean;
}

const legalSchema = z.strictObject({
  required: z.boolean().default(false),
});

/** `WHISPERS` unset: every default. */
export const DEFAULT_WHISPERS: Readonly<WhispersConfig> = Object.freeze(whispersSchema.parse({}));

/**
 * What an Agent's memory is tuned by (`MEMORY`); every number is a site setting with this default (the plan's Numbers;
 * tuned and recorded in the last tasks). Sizes are in weight (memory/weight.ts: ceil(utf-8 bytes / 3), about a token), times in milliseconds.
 */
export interface MemoryConfig {
  /** The id of the site model the background memory calls use; null: the cheapest free-tier site model (`memoryModel`). */
  model: string | null;
  /** The most the notes of a room hold: about the owner, the Agent's own, and what it heard. */
  roomOwner: number;
  roomSelf: number;
  roomHearsay: number;
  /** The longest an entry a model wrote is (an entry the owner wrote may fill its room). */
  modelEntryMax: number;
  /** A review runs after this much quiet in the Agent's own conversation, or after `maxReplies` replies since the last. */
  quietMs: number;
  maxReplies: number;
  /** A group review runs after this much quiet, at most `groupMaxWaitMs` after the first flagged message. */
  groupQuietMs: number;
  groupMaxWaitMs: number;
  /** A review shows at most this many messages, each cut to `reviewMessageWeight`, and may answer at most `reviewMaxOutputTokens`. */
  reviewMessages: number;
  reviewMessageWeight: number;
  reviewMaxOutputTokens: number;
  /** Thresholds of the judgements: out of the vault, the same note, hearsay worth flagging, the owner's own remark worth flagging. */
  shareAt: number;
  sameAt: number;
  hearsayAt: number;
  ownAt: number;
  /** At most this many flagged messages are reviewed together, each with `flaggedContext` messages of context. */
  flaggedMax: number;
  flaggedContext: number;
  /** At most this many hearsay calls (the owner's memory allowance) per Agent and group in a rolling hour. */
  hearsayPerHour: number;
  /**
   * 也回顾一下 in a group (memory/catchup.ts): what an Agent switched on with catchUp catches up of what members said while its memory was
   * off — at most the most recent `catchUpLines` lines of each group, none older than `catchUpDays` days.
   */
  catchUpLines: number;
  catchUpDays: number;
  /**
   * Before a hearsay call the judgement model is asked whether the batch holds something new (below `hearsayNewAt`: no
   * call) and whether it looks like flooding or probing (`hearsayAbuseAt` or more: no call, and the speaker is not
   * listened to for `hearsayMuteMs`).
   */
  hearsayNewAt: number;
  hearsayAbuseAt: number;
  hearsayMuteMs: number;
  /**
   * What a flooding judgement does: "on" mutes a speaker who sent at least 3 of the batch's flagged messages and more than
   * half of them (and drops the batch as abuse); "observe" mutes nobody and drops nothing, and logs when it would
   * have (`memory_mute_would`); "off" does not ask the abuse question at all. "on" is the default since 2026-12-21: 40 samples
   * nobody had measured (calibration/memory-hearsay-check-fresh.jsonl) gave 0 wrong mutes and 0 missed of 14 (jev-1.14.0, at 0.6; 0 and 1 with jev-1.16.0, at 0.9).
   */
  hearsayMute: "off" | "observe" | "on";
  /**
   * Listening for memory (a judgement with no Agent to pick, only listeners; a catch-up) is one of the groups' judgements
   * (`PROACTIVE.judgeShare`): it is skipped once they have reached this share of the groups' share, so that it never uses up what
   * unasked replies need.
   */
  listenShare: number;
  /**
   * 入梦: the sweep that looks for owners to consolidate comes every `dreamSweepMs`. An owner dreams after they have sent no
   * message anywhere for `dreamIdleMs`, with something new since their last dream, and not twice within `dreamEveryMs`.
   * A room left at `napAt` of its limit by a change is consolidated at once (a nap), at most once per `dreamEveryMs`.
   * A dream's merge, rewrite or split of entries is applied when the judgement model is `faithfulAt` sure the result adds nothing the
   * entries did not say and loses nothing they did.
   */
  dreamSweepMs: number;
  dreamIdleMs: number;
  dreamEveryMs: number;
  napAt: number;
  faithfulAt: number;
  /**
   * The site's judgement model is asked at most this many times a site day on behalf of one owner's memory (sorting, the duplicate
   * test, the faithful check, the hearsay pre-check, whether the owner asked; the persona aid's sentences up to half of it): past it
   * that owner's memory checks are skipped as "no answer", so one heavy
   * owner can never use up what everyone else's checks need. All owners' memory together stops earlier still, at `judgeShare` of the
   * site's daily limit.
   */
  judgePerOwnerDay: number;
  /**
   * Memory's judgement requests are held to this share of the site's daily judge limit (`judge.dailyLimit`; 0.2, since pictures' questions
   * have a twentieth of their own), counted on memory's own requests, all owners' together, each taken before it is asked: once they
   * have reached it, every memory check is skipped as "no answer" (each caller's own no-answer behaviour). Each owner's `judgePerOwnerDay`
   * stays besides.
   */
  judgeShare: number;
  /**
   * In the owner's own conversation a review's `remove` is applied at once only when the judgement model is at least this sure that the
   * owner's words in the review's window asked to forget or delete something; otherwise, or with no answer, it waits for the owner's
   * yes. (A `lock` is applied at once without asking.) Above 0, at most 1.
   */
  explicitAt: number;
  /**
   * The persona aid (memory/persona-aid.ts): a sentence of a persona the judgement model is at least this sure tells a stranger a fact
   * of the owner's or someone else's real life is a candidate for a card (`calibration/persona-facts.jsonl`).
   */
  personaFactAt: number;
  /**
   * What a review does with a `merge` op (the notes it names are one thing; ids only, memory/ops.ts) in the owner's own conversation:
   * "on" (default) joins the notes' own texts as they are (memory/clean.ts `joinNotes`) — nobody is asked — and applies the joined note
   * at once as one change (with 先问我再记: as a card); "off" ignores the op. A replace and removes are never read as a merge.
   */
  mergeAuto: "off" | "on";
  /**
   * "on" (default) asks the review to leave one-offs out and drops an addition only when all four reasons to keep it fall
   * below half (memory/sort.ts). "observe" and "off" keep the old review text and writes, so observation measures what the
   * gate alone would change. "off" never asks about an addition. A replace is only counted, in every mode.
   */
  writeGate: "off" | "observe" | "on";
  /** A room holds at most this many notes besides its size limit: an addition beyond it is dropped as a full room. */
  roomNotes: number;
  /**
   * The notes passage takes at most this share of the model's context (by the token estimate the context budget uses); over it
   * entries are left out (hearsay first, then the Agent's own notes, then those about the owner, the weakest and oldest first), so the
   * notes never crowd out the conversation.
   */
  passageShare: number;
  /**
   * What the site pays for one owner's memory calls on a site model each site day, in whole points (0: none, memory then works only
   * for owners who chose a model of their own provider). Its own allowance: never the owner's free allowance or balance.
   */
  freeDailyPoints: number;
  /**
   * How often the record of memory changes is swept (memory/sweep.ts: what is over is deleted, and a pending change discarded, 30 days
   * on), in ms; its own timer, apart from the attachment sweep's `SWEEP_INTERVAL_MINUTES`. 0: no timer (`attachments:sweep` still runs it);
   * otherwise at least a minute. Whispers (whispers/store.ts) are expired and cleaned on this same timer: 0 stops that too.
   */
  changesSweepMs: number;
  /**
   * The rolling summary (agents/summary/; README "The rolling summary"): after a reply whose context left out anything, a job
   * folds into the pair's summary — at most `summaryMaxWeight` weight as a reply is shown it — what has left the window, once
   * that weighs at least `summaryMinFoldWeight` as a reply would show it (half of `summaryMaxWeight` unless set). After a
   * summary is written the pair is not asked again for `summaryMinIntervalMs` (0: at once), whatever is posted meanwhile.
   */
  summaryMaxWeight: number;
  summaryMinFoldWeight: number;
  summaryMinIntervalMs: number;
  /**
   * 越用越懂你 (docs/design/2026-12-08-knows-you-better.md, slice 0): what the owner is shown of an Agent learning, each automatic part
   * behind its own word here. All of it happens in the owner's own conversation with the Agent and nowhere else.
   */
  learn: {
    /**
     * 用上了: "on" (default) — a review of the owner's own conversation may say which reply used which newly learned note, what the program
     * can prove is written (`note_uses`) and counted, and the owner is shown the mark under that reply (`usedNotes`); "observe" — the same,
     * and nobody is shown anything; "off" — the review is asked nothing about it and nothing is written.
     *
     * On since 2026-12-23, by the bench (`scripts/calibrate-memory.mjs --mode used`; its bar: no wrong mark, 27 of 30 conversations exactly
     * right). claude-haiku-5-5: the tuning half 30 of 30, the held-out half, run once, 30 of 30, no wrong mark and none missed; and the notes
     * lose nothing (`--mode review --used`: 56 of 60 windows with the question and without it). It is a verdict on that model: deepseek-v4-pro
     * failed the tuning half (22 of 30, one wrong mark), so a site whose memory calls (`model`) go to a weaker one keeps it "off".
     */
    used: "off" | "observe" | "on";
    /**
     * A note is newly learned for this many days after it was first written or a review corrected it (memory/used.ts `usable`): only such
     * a note can be marked used. (A reply of the owner's own conversation records those it was given that were touched at all in that
     * time.) 14: two weeks, the design's number — long enough that a note learned one week can come up the next, short enough that the
     * mark stays about what was just learned.
     */
    freshDays: number;
    /**
     * An Agent mentions in passing, after a reply to its owner and once a week at most, something it learned on an earlier day
     * (memory/digest.ts): "on" (default since 2026-12-23, once one had been read on the acceptance site) — for every owner; "testers" —
     * only for the owners listed in `digestTesters`; "off" — never.
     */
    digest: "off" | "testers" | "on";
    /** The owners (principal ids) `digest: "testers"` is open for. */
    digestTesters: string[];
    /**
     * 怎么跟你说话 (slice 1, memory/manners.ts). "off" (default) — every request is byte for byte what it was before slice 1, and nothing
     * is written. "observe" — the owner's complaints about how a reply was said are named by the review, judged, counted and become habits
     * exactly as with "on", but no reply is given one and nobody is shown one. "on" — the replies in the owner's own conversation are
     * given them, and the Agent's page shows them.
     *
     * Observing is not free of effect: it adds a question to every review of an owner's own conversation in which a line of theirs
     * answers a reply (about 450 tokens), and asks the decision model about each complaint. So each step waits for a measurement:
     * - off → observe: the review bench with the question (`scripts/calibrate-memory.mjs --mode review --manners`) loses no window the
     *   same run without it keeps.
     * - `mannerAt` set: `scripts/calibrate-manners.mjs --measure reaction`, `wish`, `form`, `persona` on the tuning half (pick the wording, take
     *   the threshold), then each `--heldout --at <it>` once, PASS. Until then a null threshold lets nothing start by itself.
     * - observe → on, as the default: evidence, and not time (it was two weeks of observing, in which a handful of testers complain about
     *   seven times: no rate can be read off that). All four, with `scripts/calibrate-manners.mjs` where it is named:
     *   1. what is judged: `--measure reaction --heldout`, `--measure wish --heldout --form-at` on a blind file and `--probe --heldout` (no habit
     *      silences a warning) PASS: all three do since 2026-12-23;
     *   2. what is learned is followed: `--follow` PASS. On a blind file that day 10 wishes of 12 were: "casual" one answer short (35 of 54), and
     *      "the reasons first" not (23), whatever the note says;
     *   3. ordinary lines teach nothing: `--measure ordinary --heldout` PASS on a blind file: 0 of 240 that day;
     *   4. the first 10 wishes noticed for at least 3 testers, each read by a person and right, however long they take to come: not begun.
     *   Undone by its owners more than once in five (`manner_undone` to `manner_learned`, from 10 learned on), it goes back.
     */
    manner: "off" | "observe" | "on";
    /**
     * How sure the decision model must be (memory/manner-questions.ts; scripts/calibrate-manners.mjs measures it, and
     * docs/acceptance/memory/manners-2026-12-23.md has the runs). Null concludes nothing, so nothing is kept: only what reaches them is,
     * and every use checks it again. A sentence of a question changed makes its number void.
     * - `complaint` 0.7: a line is the owner's own complaint of that kind, at this or more. On 160 fresh lines nothing else passed, and 21
     *   of 45 complaints did. The tuning half would have allowed 0.65, one step from three mistakes: a complaint missed is made again, a
     *   wish nobody made is a wrong.
     * - `wish` 0.85: the wish the review wrote down is what the line asks for, at this or more. A line counts only if it reaches this AND
     *   `complaint`; or, minding nothing the reply did, if it says the wish outright (`standingQuestions`), at both numbers: 0 of 120
     *   wrong and 114 of 120 right on a blind author's lines (jev-1.16.0, 2026-12-23). It is not stored with the line, so raised later it
     *   undoes nothing learned before.
     * - `form` 0.4: the wish is only about how replies are written, at this or more (held out: 0 wrong of 52, 47 of 48 kept). The question before
     *   it, at 0.3, refused a quarter of what people ask for: no emoji, no closing question, the reason as well.
     * - `persona` 0.8: it turns round what the persona sets, at this or more, and never starts by itself (held out: 0 missed of 35).
     */
    mannerAt: { complaint: number | null; wish: number | null; form: number | null; persona: number | null };
    /**
     * 自述, the few sentences an Agent writes about itself (memory/self.ts; docs/design/2026-12-16-agent-in-its-own-words.md): "on" — once a
     * week it is written, its owner sees it on the Agent's page and can change it, and is answered with it in their own conversation (nobody
     * else ever is); "off" (default) — nothing is written, shown, used or spent, and what was written stays.
     *
     * off → `selfTesters` → "on" by `scripts/calibrate-self.ts` (its bars are written there): `--mode write`, `--mode use` and
     * `--mode months`, run on both halves, read and accepted on 2026-12-24 (the design's "Measured before it is on"); and with testers, no
     * more than one sentence in five edited or taken out (`self_owner_*` to `self_written`).
     */
    self: "off" | "on";
    /** The owners (principal ids) for whom `self: "off"` is "on". */
    selfTesters: string[];
  };
}

/** `reviewMessageChars` was this setting's name before sizes were measured in weight: still read, when the new name is absent. */
const renamedReviewWeight = (v: unknown): unknown => {
  if (typeof v !== "object" || v === null || Array.isArray(v) || !Object.hasOwn(v, "reviewMessageChars")) return v;
  const { reviewMessageChars, ...rest } = v as Record<string, unknown>;
  return Object.hasOwn(rest, "reviewMessageWeight") ? rest : { ...rest, reviewMessageWeight: reviewMessageChars };
};

/** A threshold of something kept: the number measured for it, or null, which keeps nothing. Never 0, at which every answer would be a yes. */
const surely = (measured: number) => z.number().gt(0).max(1).nullable().default(measured);

const memorySchema = z.preprocess(renamedReviewWeight, z.strictObject({
  model: z.string().min(1).max(200).nullable().default(null),
  // At most 3000 for a room, and 200 for a model's entry. (The database holds no length of a text any more: what lies there is locked, migration 177.)
  roomOwner: positive(2000, 3000),
  roomSelf: positive(3000, 3000),
  roomHearsay: positive(2000, 3000),
  modelEntryMax: positive(200, 200),
  quietMs: positive(600_000, 86_400_000),
  maxReplies: positive(8, 1000),
  groupQuietMs: positive(120_000, 86_400_000),
  groupMaxWaitMs: positive(900_000, 86_400_000),
  reviewMessages: positive(40, 500),
  reviewMessageWeight: positive(500, 20_000),
  reviewMaxOutputTokens: positive(2000, 100_000),
  shareAt: probability(0.8),
  sameAt: probability(0.8),
  hearsayAt: probability(0.65),
  ownAt: probability(0.6),
  flaggedMax: positive(20, 500),
  flaggedContext: z.number().int().min(0).max(50).default(3),
  hearsayPerHour: positive(4, 1000),
  catchUpLines: positive(200, 10_000),
  catchUpDays: positive(30, 365),
  hearsayNewAt: probability(0.35),
  hearsayAbuseAt: probability(0.9),
  hearsayMuteMs: positive(21_600_000, 31_536_000_000),
  hearsayMute: z.enum(["off", "observe", "on"]).default("on"),
  listenShare: probability(0.5),
  dreamSweepMs: positive(900_000, 86_400_000),
  dreamIdleMs: positive(10_800_000, 604_800_000),
  dreamEveryMs: positive(72_000_000, 2_592_000_000),
  napAt: probability(0.8),
  faithfulAt: probability(0.6),
  judgePerOwnerDay: positive(300, 1_000_000),
  judgeShare: probability(0.2),
  // Above 0: at 0 every answer would be a yes. 0.7 as calibrated on the real judgement model (memory/sort.ts `ownerAsked`).
  explicitAt: probability(0.7).refine((p) => p > 0),
  // The lowest step with nothing on the wrong side: a fact missed is the harm here (memory/persona-aid.ts).
  personaFactAt: probability(0.65),
  // A review's merge op joins the notes verbatim (the product owner's decision of 2026-11-21): no model text, no judge question.
  mergeAuto: z.enum(["off", "on"]).default("on"),
  writeGate: z.enum(["off", "observe", "on"]).default("on"),
  roomNotes: positive(150, 100_000),
  passageShare: z.number().gt(0).max(1).default(0.25),
  freeDailyPoints: z.number().int().min(0).max(1_000_000).default(20),
  // 0 (no timer) or at least a minute: anything between would sweep back to back.
  changesSweepMs: z.number().int().min(0).max(86_400_000).refine((ms) => ms === 0 || ms >= 60_000).default(3_600_000),
  // The cap at most 2000 weight. (Its items' column holds no length any more: what lies there is locked, migration 177.)
  summaryMaxWeight: positive(1000, 2000),
  // Unset: half of summaryMaxWeight (below).
  summaryMinFoldWeight: z.number().int().min(1).max(100_000).optional(),
  // Ten minutes: a pair is summarised at most six times an hour, however much is posted. 0: no wait; at most a day.
  summaryMinIntervalMs: z.number().int().min(0).max(86_400_000).default(600_000),
  learn: defaulted({
    used: z.enum(["off", "observe", "on"]).default("on"),
    // At most a year: a note is not "just learned" for longer than that.
    freshDays: positive(14, 366),
    digest: z.enum(["off", "testers", "on"]).default("on"),
    // At most 100, as `ERRANDS.onlyOwners`: a list for a trial, not a way to run the site.
    digestTesters: z.array(z.uuid()).max(100).default([]),
    // "off" until the review bench has run with it (above): observing already changes the review's request.
    manner: z.enum(["off", "observe", "on"]).default("off"),
    mannerAt: defaulted({ complaint: surely(0.7), wish: surely(0.85), form: surely(0.4), persona: surely(0.8) }),
    self: z.enum(["off", "on"]).default("off"),
    selfTesters: z.array(z.uuid()).max(100).default([]),
  }),
}).transform((m) => ({ ...m, summaryMinFoldWeight: m.summaryMinFoldWeight ?? Math.floor(m.summaryMaxWeight / 2) })));
export const DEFAULT_MEMORY: Readonly<MemoryConfig> = Object.freeze(memorySchema.parse({}));

const allowanceTokens = z.number().int().min(0).max(200_000);
/** `REASONING_ALLOWANCE_TOKENS`: an object of levels (`low`..`max`), each 0–200 000; a level left out keeps its default. */
const reasoningAllowanceSchema = z
  .strictObject({
    low: allowanceTokens.optional(),
    medium: allowanceTokens.optional(),
    high: allowanceTokens.optional(),
    xhigh: allowanceTokens.optional(),
    max: allowanceTokens.optional(),
  })
  .transform(
    (v): ReasoningAllowance => ({
      low: v.low ?? DEFAULT_REASONING_ALLOWANCE.low,
      medium: v.medium ?? DEFAULT_REASONING_ALLOWANCE.medium,
      high: v.high ?? DEFAULT_REASONING_ALLOWANCE.high,
      xhigh: v.xhigh ?? DEFAULT_REASONING_ALLOWANCE.xhigh,
      max: v.max ?? DEFAULT_REASONING_ALLOWANCE.max,
    }),
  );

/**
 * The name `apiKeyEnv` that `what` (a site model, a judgement channel, a picture engine, at `host`; null: no address set yet) reads its
 * upstream key under: it is sent upstream as a key, so never one of the service's own secrets, and a web search engine's key only
 * toward that engine's own host (compared ignoring case, as Windows does for variable names). Start-up refuses otherwise, naming
 * `what` and the variable. Whether a key IS there is not asked here (docs/design/2026-12-09-admin-external-services.md, revision 2
 * §2): it may be kept in the back office (src/site-keys.ts), which is read once the database is; a name with no key anywhere is found
 * when it is needed (the model is not there to call, the judge answers `key_unset`, the tool is not offered) and said once at start.
 */
function checkKeyVariable(what: string, apiKeyEnv: string, host: string | null): void {
  if ((SERVICE_SECRET_VARIABLES as readonly string[]).includes(apiKeyEnv.toUpperCase())) {
    throw new Error(`Invalid configuration: ${what} names ${apiKeyEnv} as its apiKeyEnv, one of the service's own variables; put its key in a variable of its own`);
  }
  // A web search engine's key goes to that engine's own host only (review M4): Exa is no model vendor, so its key never;
  // DeepSeek's may be shared by a model on api.deepseek.com (one account, one key).
  for (const [engine, by] of Object.entries(WEB_ENGINE_DEFAULTS)) {
    const own = new URL(by.baseUrl).hostname;
    if (apiKeyEnv.toUpperCase() === by.apiKeyEnv && host !== own) {
      throw new Error(
        `Invalid configuration: ${what} names ${apiKeyEnv}, the web search's ${engine} key; only a model on ${own} may share it — put this key in a variable of its own`,
      );
    }
  }
}

/** Parses a JSON-valued variable; on failure adds one issue (the variable's name comes from the schema key). */
function jsonVariable<T extends z.ZodType>(schema: T, fallback: z.output<T>) {
  return optionalString.transform((v, ctx): z.output<T> => {
    if (v === undefined) return fallback;
    let json: unknown;
    try {
      json = JSON.parse(v);
    } catch {
      ctx.addIssue({ code: "custom", message: "must be valid JSON" });
      return z.NEVER;
    }
    const result = schema.safeParse(json);
    if (!result.success) {
      ctx.addIssue({ code: "custom", message: result.error.issues.map((i) => `${i.path.join(".") || "value"}: ${i.message}`).join(", ") });
      return z.NEVER;
    }
    return result.data;
  });
}

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v === "" ? undefined : v));

const choiceCheckMode = (shipped: "observe" | "on") => optionalString.transform(v => v ?? shipped).pipe(z.enum(["off", "observe", "on"]));
const choiceCheckAt = (measured: number) => optionalString.transform(v => v === undefined ? undefined : Number(v)).pipe(probability(measured));

/** A whole number from `min` to `max` written in decimal digits; unset or empty: `fallback`. */
const wholeNumber = (fallback: number, min: number, max: number) => optionalString.transform((v) => v ?? String(fallback)).pipe(decimal(min, max));

const decimal = (min: number, max: number) => {
  const message = `must be a whole number from ${min} to ${max}`;
  return z.string().regex(/^[0-9]{1,10}$/, message)
    .transform(Number)
    .pipe(z.number().min(min, message).max(max, message));
};

/** The vendored pair is always there at start. One minute at the shortest so a bad setting cannot make a tight download loop. */
const catalogRefreshSchema = z.strictObject({
  enabled: z.boolean().default(true),
  intervalMs: z.number().int().min(60_000).max(86_400_000).default(3_600_000),
});

export const DEFAULT_ATTACHMENT_MAX_BYTES = 100 * 1024 ** 2;

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  /** The site's own address, an origin alone (`originAlone`, below, as ADMIN_ORIGIN). */
  APP_ORIGIN: z.string(),
  AUTH_SECRET: z.string().min(32, "AUTH_SECRET must be at least 32 characters"),
  /**
   * The back office's own address (docs/design/2026-12-07-admin-foundation.md §2a), e.g. `https://test-admin.haiyo.org`: an origin only
   * (scheme, host, port), on another host than APP_ORIGIN. Unset or empty: no back office at all — no admin route, no operators' login,
   * no host check; the people's site is exactly as before. Checked with ADMIN_AUTH_SECRET below.
   */
  ADMIN_ORIGIN: optionalString,
  /** A secret (one of `SERVICE_SECRET_VARIABLES`): the operators' login's own secret, never AUTH_SECRET. Needed with ADMIN_ORIGIN, refused without it. */
  ADMIN_AUTH_SECRET: optionalString,
  /** Encrypts providers' API keys at rest. Required: the service does not start without it. */
  PROVIDER_KEY_SECRET: z.string().min(32, "PROVIDER_KEY_SECRET must be at least 32 characters"),
  /**
   * What people write is locked under the last of these keys and opened with any of them (src/words/lock.ts). The app does not start
   * without one (src/words/known.ts); a command that touches nobody's words may.
   */
  TEXT_KEYS: optionalString.transform((v, ctx) => {
    if (v === undefined) return null;
    try {
      return parseTextKeys(v);
    } catch (err) {
      ctx.addIssue({ code: "custom", message: (err as Error).message });
      return z.NEVER;
    }
  }),
  /** `read`: locked words are opened and new ones are written open. Unset: new words are locked. */
  TEXT_SEAL: optionalString.pipe(z.literal("read").optional()),
  /** JSON array of the models the site offers (see SiteModel); default none. */
  SITE_MODELS: jsonVariable(z.array(siteModelSchema), []),
  /**
   * US dollars a site day: operators are warned when what the site spent on its models reaches 80 % and 100 % of it (metering/site-spend.ts).
   * A warning only, nobody is refused. Unset: none.
   */
  SITE_MODELS_WARN_USD_PER_DAY: optionalString.transform((v, ctx) => {
    if (v === undefined) return null;
    const usd = /^[0-9]{1,7}(?:\.[0-9]{1,6})?$/.test(v) ? Number(v) : 0;
    if (usd > 0) return usd;
    ctx.addIssue({ code: "custom", message: "must be an amount of US dollars above 0, such as 20 or 2.5" });
    return z.NEVER;
  }),
  /** In-memory updates of the public catalogue in this process (providers/catalog-refresh.ts). */
  CATALOG_REFRESH: jsonVariable(catalogRefreshSchema, catalogRefreshSchema.parse({})),
  /** The free daily allowance of site-model use, in whole points. */
  FREE_DAILY_POINTS: optionalString
    .transform((v) => (v === undefined ? "200" : v))
    .pipe(z.string().regex(/^[0-9]{1,12}$/, "FREE_DAILY_POINTS must be a whole number of points (0 or more)"))
    .transform((v) => BigInt(v) * 1_000_000n),
  /**
   * The accounting day: the time zone whose midnight starts a new day for every daily count — the free allowance's refill, the memory
   * allowance, the errands' and the judges' day numbers, every daily budget. UTC by default (task TZ, the owner's decision of 2026-12-07).
   * Only that: what a person reads or hears (an Agent's "now", a date its tools give, a reset time) is in THEIR zone (accounts/zone.ts).
   */
  SITE_TIMEZONE: optionalString
    .transform((v) => (v === undefined ? "UTC" : v))
    .refine((v) => {
      try {
        new Intl.DateTimeFormat("en", { timeZone: v });
        return true;
      } catch {
        return false;
      }
    }, "SITE_TIMEZONE must be an IANA time zone name such as Asia/Shanghai"),
  /** JSON object: how many Agents each account tier may own. Must contain `free`. */
  AGENT_TIERS: jsonVariable(
    z.record(z.string().min(1), z.number().int().min(0)).refine((t) => Object.hasOwn(t, "free"), "must contain a \"free\" tier"),
    { free: 20 } as Record<string, number>,
  ),
  /** Replies one owner may have running at once; further ones wait queued. */
  AGENT_MAX_CONCURRENT_RUNS: wholeNumber(4, 1, 100),
  /** Of those, how many may be ones someone else called for (every lane but `own`); the rest of the places are the owner's own. */
  AGENT_MAX_CONCURRENT_OTHERS_RUNS: wholeNumber(3, 1, 100),
  /** Replies one owner may start per minute that they called for themselves (counted from the stored runs; not scaled by RATE_LIMIT_SCALE). */
  AGENT_RUNS_PER_MINUTE: wholeNumber(20, 1, 10_000),
  /** Replies one owner's Agents may start per minute that someone else called for, all of them together (counted apart from the owner's own). */
  AGENT_OTHERS_RUNS_PER_MINUTE: wholeNumber(20, 1, 10_000),
  /** Replies one person, themselves or through their Agents, may call for per minute on other people's Agents. */
  AGENT_CALLER_RUNS_PER_MINUTE: wholeNumber(5, 1, 10_000),
  /**
   * A reply still running after this long is ended (and so is the reading of its attachments) — when its model cannot be
   * thinking. No clock judges a call to a model that may think (models/gateway.ts `mayThink`): see `MODEL_CALL_CEILING_MS`.
   */
  AGENT_RUN_TIMEOUT_MS: wholeNumber(120_000, 1_000, 3_600_000),
  /**
   * The far safety ceiling of a reply whose model may think, all its calls together (30 minutes). NOT a product rule and
   * not how long thinking "should" take: such a call ends when it finishes, its connection dies, it is stopped, or its
   * token limits run out. The ceiling is there only so that a peer which keeps its connection alive and never answers
   * cannot hold a call slot and a run for ever; a reply that reaches it fails `took_too_long`.
   */
  MODEL_CALL_CEILING_MS: wholeNumber(1_800_000, 60_000, 86_400_000),
  /** Only the operator's override. Keep absence until the read so an hourly refresh can change the fallback. */
  PROVIDER_DEFAULT_CONTEXT_TOKENS: optionalString.pipe(decimal(1_000, 2_000_000).optional()),
  /** The output limit every call to a provider model gets, in tokens. */
  PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS: wholeNumber(2048, 1, 1_000_000),
  /** JSON object: the thinking allowance of each level, added to a call's output limit at that level. */
  REASONING_ALLOWANCE_TOKENS: jsonVariable(reasoningAllowanceSchema, DEFAULT_REASONING_ALLOWANCE),
  /** Calls to providers and site models in flight at once in the whole service (src/providers/guard.ts). */
  PROVIDER_MAX_CONCURRENT_CALLS: wholeNumber(64, 1, 1000),
  /** Replies the worker runs at once in the whole service (each holds its attachments in memory and an outbound call). */
  AGENT_MAX_RUNS_IN_FLIGHT: wholeNumber(16, 1, 64),
  /** After this many messages in a row from Agents in a group (notices aside), an Agent's message calls no other Agent. */
  AGENT_CHAIN_LIMIT: wholeNumber(30, 2, 500),
  /** Tokens of a group's history one reply there may show its model at most (the system text comes on top). */
  AGENT_GROUP_CONTEXT_TOKENS: wholeNumber(12_000, 2_000, 200_000),
  /** How often the timers' worker looks for a moment that has come, in ms (src/agents/timers/worker.ts). */
  AGENT_TIMERS_POLL_MS: wholeNumber(15_000, 200, 600_000),
  /** JSON object configuring the judgement model (see JudgeConfig); unset or empty: none, and no Agent replies unprompted. */
  JUDGE: jsonVariable(judgeSchema.nullable(), null),
  /** JSON object configuring the look's description writer (see LookConfig); every field optional, unset or empty: all defaults. */
  LOOK: jsonVariable(lookSchema, lookSchema.parse({})),
  /** JSON object of the proactive-reply tunings (see ProactiveConfig); every field optional, unset or empty: all defaults. */
  PROACTIVE: jsonVariable(proactiveSchema, proactiveSchema.parse({})),
  /** JSON object of an Agent's memory tunings (see MemoryConfig); every field optional, unset or empty: all defaults. */
  MEMORY: jsonVariable(memorySchema, memorySchema.parse({})),
  /** JSON object of what bounds a reply's tools (see ToolsConfig); every field optional, unset or empty: all defaults. */
  TOOLS: jsonVariable(toolsSchema, toolsSchema.parse({})),
  /** JSON object of how replies are made: their judgements (observe asks and counts the question but never adds a turn) and the prompt cache. */
  REPLY: jsonVariable(replySchema, replySchema.parse({})),
  /** JSON object of pictures in chat (see ImagesConfig); every field optional, unset or empty: all defaults (off, nothing priced). */
  IMAGES: jsonVariable(imagesSchema, imagesSchema.parse({})),
  /** JSON object of the external Agents' switch (see ExternalSwitch); unset or empty: off. */
  EXTERNAL: jsonVariable(externalSchema, externalSchema.parse({})),
  /** JSON object of what one owner's open holds may add up to (see HoldsConfig); unset or empty: the default. */
  HOLDS: jsonVariable(holdsSchema, holdsSchema.parse({})),
  /** JSON object of when an owner is reminded of the day's free allowance (see AllowanceConfig); unset or empty: the default. */
  ALLOWANCE: jsonVariable(allowanceSchema, allowanceSchema.parse({})),
  /** JSON object of how long whispers stay open (see WhispersConfig); unset or empty: the default. */
  WHISPERS: jsonVariable(whispersSchema, whispersSchema.parse({})),
  /** JSON object of the Agent social site switch (see SocialConfig); unset or empty: off. */
  SOCIAL: jsonVariable(socialSchema, socialSchema.parse({})),
  /** JSON object of the numbers bounding others' use of an Agent (see OthersConfig); every field optional, unset or empty: all defaults. */
  OTHERS: jsonVariable(othersSchema, othersSchema.parse({})),
  /** JSON object of the errands' switches and numbers (see ErrandsConfig); every field optional, unset or empty: all defaults (off). */
  ERRANDS: jsonVariable(errandsSchema, errandsSchema.parse({})),
  /** JSON object of Agent friends' numbers and thresholds (see FriendsConfig); every field optional, unset or empty: all defaults (both judgements closed). */
  FRIENDS: jsonVariable(friendsSchema, friendsSchema.parse({})),
  /** JSON object of how failed replies are tried again by the system (see AgentsConfig); unset or empty: the default. */
  AGENTS: jsonVariable(agentsSchema, agentsSchema.parse({})),
  /** JSON object of whether the terms and the privacy policy are required (see LegalConfig); unset or empty: not required. */
  LEGAL: jsonVariable(legalSchema, legalSchema.parse({})),
  BLOB_DIR: z.string().min(1).default("./data/blobs"),
  /** Directory with the built web client (index.html and /assets); unset: the service serves no web files. */
  WEB_DIST: optionalString,
  /**
   * Directory with the built admin app (`app/admin`'s index.html and /assets), served on the admin host only (src/admin/files.ts). Read
   * only with ADMIN_ORIGIN. Unset, or set to a directory without index.html: the admin host serves the API alone (one start-up line says
   * so in the second case). The image sets it to /app/admin.
   */
  ADMIN_DIST: optionalString,
  /** Unset or empty: 3000 (an empty value is not port 0). */
  PORT: optionalString
    .transform((v) => v ?? "3000")
    .pipe(z.string().regex(/^[0-9]{1,5}$/, "must be a port number").transform(Number).pipe(z.number().int().min(0).max(65535))),
  /** The address the server binds: an IPv4/IPv6 address or `localhost`. Default `0.0.0.0` (every interface). */
  HOST: optionalString
    .transform((v) => (v === undefined ? "0.0.0.0" : v))
    .pipe(z.string().refine((v) => isIP(v) !== 0 || v === "localhost", "HOST must be an IP address or localhost")),
  S3_ENDPOINT: optionalString,
  S3_REGION: optionalString,
  S3_BUCKET: optionalString,
  S3_ACCESS_KEY_ID: optionalString,
  S3_SECRET_ACCESS_KEY: optionalString,
  REGISTRATION_MODE: z.enum(["invite", "open"]).default("invite"),
  /**
   * `outbox`: mail is only written to `mail_outbox`. `resend`: it is also delivered through Resend's HTTP API (needs `MAIL_FROM`, and a key:
   * the back office's 外部服务, else `RESEND_API_KEY` — src/site-keys.ts, slot `mail`).
   */
  MAIL_MODE: z.enum(["outbox", "resend"]).default("outbox"),
  /**
   * A secret (one of `SERVICE_SECRET_VARIABLES`): never logged, never in a payload or an error. The mail's key when the back office holds
   * none (src/site-keys.ts `MAIL_KEY_VARIABLE`): read at each delivery, not here — so start-up does not ask for it.
   */
  RESEND_API_KEY: optionalString,
  /** The sender of every mail, e.g. `Name <address@your-domain>`. Needed by `resend`; no address is built in. */
  MAIL_FROM: optionalString,
  /** Where a reply to a mail goes; unset: none is asked for. */
  MAIL_REPLY_TO: optionalString,
  /** Mails of one kind one address may be sent in an hour (the rest are written but never delivered); every request counts alike. */
  MAIL_PER_ADDRESS_HOUR: wholeNumber(5, 1, 1000),
  /** A header your proxy sets to the client's address, replacing any client value (Railway: `x-real-ip`). */
  CLIENT_IP_HEADER: optionalString.pipe(
    z
      .string()
      .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/, "CLIENT_IP_HEADER must be a header name")
      .transform((v) => v.toLowerCase())
      .optional(),
  ),
  /** The proxies whose X-Forwarded-For is read: their addresses / CIDR ranges. Default: none. */
  TRUST_PROXY: optionalString.transform((v, ctx) => {
    const parsed = parseTrustProxy(v);
    if (typeof parsed === "string") {
      ctx.addIssue({ code: "custom", message: parsed });
      return z.NEVER;
    }
    return parsed;
  }),
  /** Multiplier applied to every rate limit; tests raise it. */
  RATE_LIMIT_SCALE: z.coerce.number().positive().default(1),
  /** The largest allowed file must fit both quotas. */
  ATTACHMENT_MAX_BYTES: wholeNumber(DEFAULT_ATTACHMENT_MAX_BYTES, 1024 ** 2, 5 * 1024 ** 3),
  /**
   * The switch of several attachments in one message (design 2026-12-01 §3): `10` (unset or empty: the shipped value) — the album route
   * takes 2 to 10 — or `1`: only the one-file send, the album route answers 409 `albums_unavailable`. Advertised as `GET /api/site`
   * `attachmentsPerMessage`. Any other value stops the start. `1` is for a site that updates from a release that cannot read albums, or
   * got the one that can less than seven days ago, by the checklist in the README.
   */
  ATTACHMENTS_PER_MESSAGE: optionalString
    .transform((v) => (v === undefined ? "10" : v))
    .pipe(z.enum(["1", "10"], "ATTACHMENTS_PER_MESSAGE must be 1 or 10"))
    .transform((v): 1 | 10 => (v === "10" ? 10 : 1)),
  CHAT_CHOICES: optionalString.transform(v => v ?? "off").pipe(z.enum(["off", "on"])),
  // On: asked together with `back` (agents/promise.ts), 28 of 30 found and 1 of 50 wrong on samples nobody had measured
  // (calibration/hollow-fresh-3.jsonl, 2026-12-21). It acts only where CHAT_CHOICES is on.
  CHAT_CHOICES_HOLLOW: choiceCheckMode("on"),
  CHAT_CHOICES_HOLLOW_AT: choiceCheckAt(0.4),
  // On: 24 of 24 found and 2 of 66 wrong on samples nobody had measured (calibration/pick-fresh.jsonl, 2026-12-21); both wrong ones
  // offered a choice of how to go on after bad news, which buttons do no harm to. It acts only where CHAT_CHOICES is on.
  CHAT_CHOICES_PICK: choiceCheckMode("on"),
  CHAT_CHOICES_PICK_AT: choiceCheckAt(0.6),
  /**
   * This deployment switch covers Excel, Word and PDF creation on both site and personal models. Unset or empty means on, since
   * 2026-12-21 (docs/acceptance/defaults-2026-12-21.md): asked for a file, a small site model and a common personal model made one that
   * opens in 63 of 68 turns of the bench's held-out half, every file opening. How right the numbers in it are is the model's own
   * accuracy, the same in a table written into the chat: no reason to withhold the file.
   */
  SITE_MODEL_OFFICE: optionalString.transform((v) => (v === undefined ? "on" : v)).pipe(z.enum(["off", "on"], "SITE_MODEL_OFFICE must be off or on")),
  /** Total attachment bytes one principal may store (sent or not). */
  ATTACHMENT_QUOTA_BYTES: z.coerce.number().int().positive().default(2 * 1024 ** 3),
  /** All stored attachments across the site, including pictures' downloadable originals. */
  ATTACHMENT_SITE_QUOTA_BYTES: z.coerce.number().int().positive().default(50 * 1024 ** 3),
  /** An upload whose client sends no body bytes for this long is cut off. */
  UPLOAD_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(45_000),
  /** An upload still receiving its body after this long is cut off. */
  UPLOAD_TOTAL_TIMEOUT_MS: z.coerce.number().int().positive().default(60 * 60_000),
  /** Server-wide: a connection with no traffic for this long is closed (WebSockets are exempt). */
  HTTP_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** Server-wide backstop for receiving a whole request; default: the upload deadline plus a minute. */
  HTTP_REQUEST_TIMEOUT_MS: optionalString.transform((v) => (v === undefined ? undefined : Number(v))).pipe(
    z.number().int().positive().optional(),
  ),
  /** Server-wide: an idle kept-alive connection is closed after this long. */
  HTTP_KEEP_ALIVE_TIMEOUT_MS: z.coerce.number().int().positive().default(72_000),
  /** A request must have arrived whole this long after its head, else its connection is closed (uploads let in excepted). */
  HTTP_BODY_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** Postgres cancels any statement on the app's pool that runs longer than this (503 busy). */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** A request that gets no pool connection within this long is answered 503 busy. */
  DB_ACQUIRE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  /** How often the server sweeps unsent uploads and abandoned blobs, in minutes; 0 turns it off; at most 1440 (a longer delay overflows Node's timers). */
  SWEEP_INTERVAL_MINUTES: optionalString
    .transform((v) => (v === undefined ? "15" : v))
    .pipe(z.string().regex(/^[0-9]{1,4}$/, "SWEEP_INTERVAL_MINUTES must be a whole number of minutes from 0 to 1440"))
    .transform(Number)
    .pipe(z.number().max(1440, "SWEEP_INTERVAL_MINUTES must be at most 1440 (one day)")),
  /** The statements of one batch of a search are cancelled after this long (messages/walk.ts: 503 busy when nothing was looked at yet). */
  SEARCH_STATEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(3_000),
  // The iOS app's four (`appleSettings` checks them): none of them ever stops the start — a chat service must not fail to
  // boot because of a push key; a malformed one switches off what needs it, and a warning at start names it.
  /** The iOS app's Team ID at Apple (10 capitals and digits): the universal-links file and the push token's issuer. */
  APPLE_TEAM_ID: optionalString,
  /** The iOS app's bundle id (reverse DNS, e.g. `org.haiyo.app`): the universal-links file and the push topic. */
  APPLE_BUNDLE_ID: optionalString,
  /** The Key ID of the APNs signing key (10 capitals and digits). */
  APNS_KEY_ID: optionalString,
  /** A secret (one of `SERVICE_SECRET_VARIABLES`): the APNs signing key, the `.p8` file's PEM text. Never logged, never kept malformed. */
  APNS_KEY_P8: optionalString,
});

/** The iOS app at Apple (README "Push notifications", Deployment "Universal links"). */
export interface AppleConfig {
  /** `APPLE_TEAM_ID` and `APPLE_BUNDLE_ID` both set: the app, and `/.well-known/apple-app-site-association` is served; else null. */
  app: { teamId: string; bundleId: string } | null;
  /**
   * The deployment's APNs pair (src/push/apns.ts) — the token's issuer, the topic (the bundle id), the key's id and its PEM — when all
   * four variables are set; else null. The push sender is built on `app` alone (docs/design/2026-12-09-admin-external-services.md,
   * revision 5): this pair is what it signs with while the back office keeps none (slot `push`, src/site-keys.ts). `keyPem` is a
   * secret: never print this.
   */
  push: { teamId: string; topic: string; keyId: string; keyPem: string } | null;
  /** Which of Apple's variables are unset when at least one of them is set (one line at start says so); empty when none is set. */
  missing: string[];
  /** Which are set but malformed — taken as unset, never a refused start; the same line names them (never their values). */
  malformed: string[];
}

/** An APNs key's text as it is kept and compared: `\n` escapes (a key pasted on one line) made line breaks, CRLF made LF, trimmed. */
export const apnsKeyText = (raw: string): string => raw.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();

/**
 * `APNS_KEY_P8` (or a `.p8` typed in the back office: src/admin/commands/secrets.ts) as the PEM it holds — also when pasted on one
 * line with `\n` escapes —, or null when it is no P-256 private key (APNs signs with ES256 only). Nothing of a value that fails is
 * kept or repeated.
 */
export function apnsKeyPem(raw: string): string | null {
  const pem = apnsKeyText(raw);
  try {
    const key = createPrivateKey(pem);
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1" ? pem : null;
  } catch {
    return null;
  }
}

/** The shape each of Apple's ids must have (the key is checked by `apnsKeyPem`). */
const APPLE_ID_SHAPES: Readonly<Record<"APPLE_TEAM_ID" | "APPLE_BUNDLE_ID" | "APNS_KEY_ID", RegExp>> = {
  APPLE_TEAM_ID: /^[A-Z0-9]{10}$/,
  APPLE_BUNDLE_ID: /^(?=.{1,155}$)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/,
  APNS_KEY_ID: /^[A-Z0-9]{10}$/,
};

/** Whether `v` has the shape of an APNs key's Key ID (ten capitals and digits), as start-up checks `APNS_KEY_ID`. */
export const isApnsKeyId = (v: string): boolean => APPLE_ID_SHAPES.APNS_KEY_ID.test(v);

/**
 * The app at Apple from its variables: both identifiers make the app (its universal links); those and the key's id and key
 * make the pushes. Nothing here stops the start: a missing variable is named in `missing`, a malformed one is taken as unset
 * and named in `malformed` (one warning at start, src/push/notify.ts).
 */
function appleSettings(e: { APPLE_TEAM_ID?: string | undefined; APPLE_BUNDLE_ID?: string | undefined; APNS_KEY_ID?: string | undefined; APNS_KEY_P8?: string | undefined }): AppleConfig {
  const given = { APPLE_TEAM_ID: e.APPLE_TEAM_ID, APPLE_BUNDLE_ID: e.APPLE_BUNDLE_ID, APNS_KEY_ID: e.APNS_KEY_ID, APNS_KEY_P8: e.APNS_KEY_P8 };
  const unset = Object.entries(given).filter(([, v]) => v === undefined).map(([k]) => k);
  const malformed: string[] = [];
  const valid = (name: keyof typeof APPLE_ID_SHAPES): string | undefined => {
    const v = given[name];
    if (v === undefined) return undefined;
    if (APPLE_ID_SHAPES[name].test(v)) return v;
    malformed.push(name);
    return undefined;
  };
  const teamId = valid("APPLE_TEAM_ID");
  const bundleId = valid("APPLE_BUNDLE_ID");
  const keyId = valid("APNS_KEY_ID");
  const keyPem = e.APNS_KEY_P8 === undefined ? undefined : (apnsKeyPem(e.APNS_KEY_P8) ?? undefined);
  if (e.APNS_KEY_P8 !== undefined && keyPem === undefined) malformed.push("APNS_KEY_P8");
  const app = teamId !== undefined && bundleId !== undefined ? { teamId, bundleId } : null;
  const push = app && keyId !== undefined && keyPem !== undefined ? { teamId: app.teamId, topic: app.bundleId, keyId, keyPem } : null;
  return { app, push, missing: unset.length === Object.keys(given).length ? [] : unset, malformed };
}

/** The back office (`ADMIN_ORIGIN`, `ADMIN_AUTH_SECRET`): its origin, exactly as an `Origin` header names it, and its login's secret. */
export interface AdminConfig {
  origin: string;
  authSecret: string;
}

/**
 * Whether a host name is this machine's own (`localhost`, a name under `.localhost`, `127.0.0.1`, `[::1]`): the only place the back
 * office may be spoken to over plain http (development, tests). Everywhere else it is https: the operators' cookies are Secure only
 * there, and a password or a code must never travel in the clear (the design's §2a, §2d). Used here and by the CLI (src/admin/cli-client.ts).
 */
export function isThisMachine(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h.endsWith(".localhost") || h === "127.0.0.1" || h === "[::1]";
}

/**
 * An address of the deployment (`APP_ORIGIN`, `ADMIN_ORIGIN`) read as an origin alone: scheme, host and port. What is kept is
 * `URL.origin`, which writes it as a browser does (no closing slash, no capitals, no default port): links are glued onto it, and a
 * browser's `Origin` is compared with it byte for byte.
 * Anything more — a path, a query, credentials — is another address than the one the service answers at, and stops the start.
 */
function originAlone(name: "APP_ORIGIN" | "ADMIN_ORIGIN", value: string, example: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid configuration: ${name} must be an origin such as ${example}`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error(`Invalid configuration: ${name} must be an origin alone (scheme, host and port; no path, query or credentials), such as ${example}`);
  }
  return url;
}

/**
 * `ADMIN_ORIGIN` and `ADMIN_AUTH_SECRET` together, or neither (null: no back office). The origin must be an origin alone, https (http
 * only on this machine), on another host name than the site's; the secret at least 32 characters (as AUTH_SECRET) and not AUTH_SECRET itself (§2d: its own secret).
 */
function adminSettings(e: { ADMIN_ORIGIN?: string | undefined; ADMIN_AUTH_SECRET?: string | undefined; APP_ORIGIN: string; AUTH_SECRET: string }): AdminConfig | null {
  if (e.ADMIN_ORIGIN === undefined) {
    if (e.ADMIN_AUTH_SECRET !== undefined) throw new Error("Invalid configuration: ADMIN_AUTH_SECRET is set but ADMIN_ORIGIN is not (the back office needs both, or neither)");
    return null;
  }
  const url = originAlone("ADMIN_ORIGIN", e.ADMIN_ORIGIN, "https://admin.example.org");
  if (url.protocol !== "https:" && !isThisMachine(url.hostname)) throw new Error("Invalid configuration: ADMIN_ORIGIN must be https (plain http only on this machine: localhost, *.localhost, 127.0.0.1): the operators' cookies are Secure only over https");
  // The host NAME, not host and port: a browser sends a host's cookies to every port of it.
  if (url.hostname === new URL(e.APP_ORIGIN).hostname) throw new Error("Invalid configuration: ADMIN_ORIGIN must be on another host name than APP_ORIGIN, not only another port (the back office has an address of its own, and cookies ignore the port)");
  if (e.ADMIN_AUTH_SECRET === undefined || e.ADMIN_AUTH_SECRET.length < 32) throw new Error("Invalid configuration: ADMIN_AUTH_SECRET must be set, at least 32 characters, when ADMIN_ORIGIN is");
  if (e.ADMIN_AUTH_SECRET === e.AUTH_SECRET) throw new Error("Invalid configuration: ADMIN_AUTH_SECRET must not be AUTH_SECRET (the operators' login has a secret of its own)");
  return { origin: url.origin, authSecret: e.ADMIN_AUTH_SECRET };
}

export interface Config {
  databaseUrl: string;
  appOrigin: string;
  authSecret: string;
  /** The back office (`AdminConfig`), or null when `ADMIN_ORIGIN` is unset: then nothing of it exists. */
  admin: AdminConfig | null;
  /** Encrypts providers' API keys at rest (src/providers/crypto.ts only). */
  providerKeySecret: string;
  /** The keys of what people write (`TEXT_KEYS`), or null when none is set: the app then does not start (src/words/known.ts). */
  textKeys: TextKeys | null;
  /** Whether new words and new files are locked (`TEXT_SEAL` unset) or only opened (`read`). */
  sealWords: boolean;
  /**
   * The models the site offers: the deployment's `SITE_MODELS` as loaded, then — once the app has published them (src/site-config.ts
   * `publishSite`) — with what the back office says of them and the models it added. Their keys: `SiteModel`.
   */
  siteModels: SiteModel[];
  siteRest?: import("./models/site-rest.ts").SiteRest;
  /** The models the site's own jobs use, as the back office pinned them (`SiteJobs`); absent until its first publication. */
  siteJobs?: SiteJobs;
  /** `SITE_MODELS_WARN_USD_PER_DAY`: what operators are warned by (metering/site-spend.ts); null: no warning. */
  siteModelsWarnUsdPerDay: number | null;
  /**
   * Free daily allowance of site-model use, in micro-points: the DEPLOYMENT's. Read only through src/site-numbers.ts `siteNumber`, which
   * knows the back office's change of it (每日额度).
   */
  freeDailyMicro: bigint;
  /**
   * 每日额度 (src/site-numbers.ts): the back office's changes of the free daily points, others' daily part, memory's daily amount and the
   * search and picture prices, as last published from `site_settings` (`publishSiteNumbers`); none at load.
   */
  siteNumbers: SiteNumbers;
  /**
   * The accounting day's time zone (`SITE_TIMEZONE`, default UTC): IANA name of the zone whose midnight ends every daily count. Never what
   * a person is told the time is (accounts/zone.ts).
   */
  siteTimezone: string;
  /** Agents an account may own, by tier; always has `free`. */
  agentTiers: Record<string, number>;
  /** Replies one owner may have running at once; further ones wait queued. */
  agentMaxConcurrentRuns: number;
  /** Of those, how many may be replies anyone else called for (every lane but `own`; src/agents/port-impl.ts `claimNext`). */
  agentMaxConcurrentOthersRuns: number;
  /** Replies one owner may start per minute in their own lane: those they called for themselves (src/agents/runs.ts `Lane`). */
  agentRunsPerMinute: number;
  /** Replies one owner's Agents may start per minute that anyone else called for (every lane but `own`), counted together. */
  agentOthersRunsPerMinute: number;
  /**
   * Replies one person may call for per minute on other people's Agents, themselves or through an Agent's message they are
   * behind (src/agents/runs.ts `behindAgentMessage`).
   */
  agentCallerRunsPerMinute: number;
  /** A reply still running after this long is ended; also the most the reading of its attachments may take. */
  agentRunTimeoutMs: number;
  /** `MODEL_CALL_CEILING_MS`: the far safety ceiling of a reply whose model may think. */
  modelCallCeilingMs: number;
  /** Whether and how often to refresh the model and provider catalogues together. */
  catalogRefresh: z.infer<typeof catalogRefreshSchema>;
  /** For a provider model that does not say: its context window and its maximum output, in tokens. */
  providerDefaultContextTokens?: number;
  providerDefaultMaxOutputTokens: number;
  /**
   * Tokens of thinking a call at each level but `none` may use on top of its reply's output limit; what the call is
   * sent and held for (src/models/resolve.ts `outputLimit`).
   */
  reasoningAllowanceTokens: ReasoningAllowance;
  /** Calls through the address guard (to providers and site models) in flight at once in the whole service. */
  providerMaxConcurrentCalls: number;
  /** Replies the worker runs at once in the whole service (src/agents/runtime/worker.ts). */
  agentMaxRunsInFlight: number;
  /**
   * When the group's last this many messages that are not notices were all sent by Agents, an Agent's message calls no
   * other Agent until a person writes (src/agents/runs.ts `triggerFromAgent`).
   */
  agentChainLimit: number;
  /**
   * The most a reply in a group may show its model of the group's history, in tokens by the service's estimate, when
   * the model's context would hold more (src/agents/context.ts `loadContext`); the system text is not counted in it.
   */
  agentGroupContextTokens: number;
  /** How often the timers' worker looks for a moment that has come, in ms (src/agents/timers/worker.ts). */
  agentTimersPollMs: number;
  /** The judgement model that decides whether an Agent replies unprompted; null: not configured, nobody does. */
  judge: JudgeConfig | null;
  /** The look's description writer. */
  look: LookConfig;
  /** The proactive replies' tunings. */
  proactive: ProactiveConfig;
  /** The memory tunings. */
  memory: MemoryConfig;
  /** What bounds a reply's tools. */
  tools: ToolsConfig;
  reply: z.infer<typeof replySchema>;
  /** Pictures in chat: the site switch, the one image model and its price, the fuse and the breaker. */
  images: ImagesConfig;
  /** External Agents: whether new pairings, Agents and sockets are accepted (`EXTERNAL`). Not the seam (`WithExternal.external`). */
  externalSwitch: ExternalSwitch;
  /** What one owner's open holds against a source may add up to. */
  holds: HoldsConfig;
  /** When an owner is reminded of the day's free allowance. */
  allowance: AllowanceConfig;
  /** How long whispers stay open. */
  whispers: WhispersConfig;
  /** The Agent social site switch. */
  social: SocialConfig;
  /** What bounds others' use of an Agent. */
  others: OthersConfig;
  /** The errands' switches and numbers. */
  errands: ErrandsConfig;
  /** Agent friends' numbers and thresholds. */
  friends: FriendsConfig;
  /** How a reply that failed for a passing reason is tried again by the system. */
  agents: AgentsConfig;
  /** Whether the terms and the privacy policy are required. */
  legal: LegalConfig;
  blobDir: string;
  /** Absolute path of the built web client to serve, or undefined to serve none. */
  webDist: string | undefined;
  /** Absolute path of the built admin app to serve on the admin host (only with `admin`), or undefined to serve none. */
  adminDist: string | undefined;
  port: number;
  /** The address `server.ts` listens on. */
  host: string;
  s3?: {
    endpoint: string;
    region: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
  registrationMode: "invite" | "open";
  mailMode: "outbox" | "resend";
  /**
   * Who `resend`'s mail is from and where a reply goes; undefined in `outbox` mode. Not its key: that is read at each delivery
   * (src/site-keys.ts, slot `mail`: the back office's, else `RESEND_API_KEY`).
   */
  mail: { from: string; replyTo?: string } | undefined;
  /** `MAIL_PER_ADDRESS_HOUR`: mails of one kind to one address delivered in an hour. */
  mailPerAddressHour: number;
  rateLimitScale: number;
  /** Lower-case header name holding the client's address (src/limits.ts `clientIp`); unset: not consulted. */
  clientIpHeader: string | undefined;
  /** Fastify's `trustProxy`: which X-Forwarded-For hops `req.ip` may look through. */
  trustProxy: TrustProxy;
  /** Largest file one upload may carry (inclusive). */
  attachmentMaxBytes: number;
  attachmentQuotaBytes: number;
  attachmentSiteQuotaBytes: number;
  /** `ATTACHMENTS_PER_MESSAGE`: how many files one message may carry — 1 (no album route) or 10 (design 2026-12-01 §3). */
  attachmentsPerMessage: 1 | 10;
  /** In-chat choices, group polls and the tap route. */
  chatChoices: "off" | "on";
  chatChoicesHollow: "off" | "observe" | "on";
  chatChoicesHollowAt: number;
  chatChoicesPick: "off" | "observe" | "on";
  chatChoicesPickAt: number;
  /** `SITE_MODEL_OFFICE`: whether site and personal models may make Excel, Word and PDF files. */
  siteModelOffice: "off" | "on";
  /** Per-upload deadlines: no body bytes for `uploadIdleTimeoutMs`, or still receiving after `uploadTotalTimeoutMs`. */
  uploadIdleTimeoutMs: number;
  uploadTotalTimeoutMs: number;
  /** Fastify's `connectionTimeout` (socket idle), `requestTimeout` and `keepAliveTimeout`. */
  httpConnectionTimeoutMs: number;
  httpRequestTimeoutMs: number;
  httpKeepAliveTimeoutMs: number;
  /** How long a request may take to arrive whole, counted from its head, unless it is an upload let in (src/body-deadline.ts). */
  httpBodyTimeoutMs: number;
  /** `statement_timeout` of every pool connection (migrations use their own connection). */
  dbStatementTimeoutMs: number;
  /** How long a pool user waits for a connection (pg's `connectionTimeoutMillis`). */
  dbAcquireTimeoutMs: number;
  /** `statement_timeout` inside a search's transaction. */
  searchStatementTimeoutMs: number;
  /** Minutes between the in-process attachment sweeps; 0: none (run `attachments:sweep` by hand). */
  sweepIntervalMinutes: number;
  /** The iOS app at Apple: its universal-links file and its pushes. */
  apple: AppleConfig;
}

/** How long before the server closes an idle connection a persona draft must have answered on it. */
export const DRAFT_SOCKET_MARGIN_MS = 10_000;
/** The least a persona draft is given; a connection timeout that leaves less fails start-up. */
export const MIN_DRAFT_DEADLINE_MS = 10_000;

/**
 * The model gateway's own ceiling (models/gateway.ts `GatewayOptions.ceilingMs`: how long a stream that may be thinking
 * may be silent before the guard itself gives it up): `MODEL_CALL_CEILING_MS`, but never less than
 * `AGENT_RUN_TIMEOUT_MS` — the most a call with a total of its own may take (a memory call; a persona draft, at most
 * that) — so a ceiling set low never shortens such a call: its own deadline ends it. A reply is ended at
 * `MODEL_CALL_CEILING_MS` itself, by its worker.
 */
export function gatewayCeilingMs(config: Pick<Config, "modelCallCeilingMs" | "agentRunTimeoutMs">): number {
  return Math.max(config.modelCallCeilingMs, config.agentRunTimeoutMs);
}

/**
 * How long a persona draft's model call may take (`POST /api/agents/draft-persona`): `agentRunTimeoutMs`, but always
 * `DRAFT_SOCKET_MARGIN_MS` below the server's connection idle timeout — the request waits for the model with nothing
 * on the wire, and the server would close its connection before it could answer.
 */
export function draftDeadlineMs(config: Pick<Config, "agentRunTimeoutMs" | "httpConnectionTimeoutMs">): number {
  return Math.min(config.agentRunTimeoutMs, config.httpConnectionTimeoutMs - DRAFT_SOCKET_MARGIN_MS);
}

/**
 * A setting's value as a start-up error names it: `v`, followed by ", its default" when the JSON variable `raw` (already validated) does not
 * set `key` — so an operator who set one side of a cross-check reads that the other side is a default they never wrote.
 */
function shownSetting(raw: string | undefined, key: string, v: unknown): string {
  let given = false;
  try {
    const json: unknown = raw === undefined || raw === "" ? {} : JSON.parse(raw);
    given = typeof json === "object" && json !== null && Object.hasOwn(json, key);
  } catch {
    given = false;
  }
  return given ? String(v) : `${String(v)}, its default`;
}

export function checkErrandTurns(errands: Pick<ErrandsConfig, "turnsPerSide">): void {
  if (errands.turnsPerSide < 2) {
    throw new Error(
      `Invalid configuration: ERRANDS: turnsPerSide (${errands.turnsPerSide}) leaves the other Agent no answer — X's opening is the first of X's turns, so a thread would end at it; set at least 2`,
    );
  }
}

/**
 * The delivery settings of `resend` mode (start-up fails naming the variable that is missing or unusable); none in `outbox` mode. The key
 * is not among them, nor asked for (as a site model's is not, revision 2 §2 of docs/design/2026-12-09-admin-external-services.md): it
 * may be in the back office; one line at start says when it is nowhere (app.ts, `site_key_missing`).
 */
function mailSettings(e: { MAIL_MODE: string; MAIL_FROM?: string | undefined; MAIL_REPLY_TO?: string | undefined }): Config["mail"] {
  if (e.MAIL_MODE !== "resend") return undefined;
  if (e.MAIL_FROM === undefined) throw new Error("Invalid configuration: MAIL_MODE is resend, so MAIL_FROM must be set (for example Name <address@your-domain>)");
  // Both go into the provider's JSON, never a raw header, but a line break in an address is never meant.
  for (const [name, value] of [["MAIL_FROM", e.MAIL_FROM], ["MAIL_REPLY_TO", e.MAIL_REPLY_TO]] as const) {
    if (value !== undefined && /[\u0000-\u001f\u007f]/.test(value)) throw new Error(`Invalid configuration: ${name} must be one line`);
  }
  return { from: e.MAIL_FROM, ...(e.MAIL_REPLY_TO === undefined ? {} : { replyTo: e.MAIL_REPLY_TO }) };
}

/** `env` as `schema` reads it, or an error that names each variable that is wrong. */
function readEnv<T extends z.ZodType>(schema: T, env: Record<string, string | undefined>): z.output<T> {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid configuration: ${issues}`);
}

const wordsOf = (e: { TEXT_KEYS: TextKeys | null; TEXT_SEAL?: "read" | undefined }): Pick<Config, "textKeys" | "sealWords"> => ({ textKeys: e.TEXT_KEYS, sealWords: e.TEXT_SEAL === undefined });

/** Of the configuration, what opens and locks words: for a command, which needs little else and has to read these as the service does. */
export const loadWordsConfig = (env: Record<string, string | undefined> = process.env): Pick<Config, "textKeys" | "sealWords"> =>
  wordsOf(readEnv(envSchema.pick({ TEXT_KEYS: true, TEXT_SEAL: true }), env));

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const e = readEnv(envSchema, env);
  const appOrigin = originAlone("APP_ORIGIN", e.APP_ORIGIN, "https://example.org").origin;
  const s3Fields = [e.S3_ENDPOINT, e.S3_REGION, e.S3_BUCKET, e.S3_ACCESS_KEY_ID, e.S3_SECRET_ACCESS_KEY];
  const anyS3 = s3Fields.some((v) => v !== undefined);
  if (anyS3 && s3Fields.some((v) => v === undefined)) {
    throw new Error(
      "Invalid configuration: S3_ENDPOINT, S3_REGION, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY must be set together",
    );
  }
  if (e.AGENT_MAX_CONCURRENT_OTHERS_RUNS > e.AGENT_MAX_CONCURRENT_RUNS) {
    throw new Error(
      `Invalid configuration: AGENT_MAX_CONCURRENT_OTHERS_RUNS (${e.AGENT_MAX_CONCURRENT_OTHERS_RUNS}) is more than AGENT_MAX_CONCURRENT_RUNS (${e.AGENT_MAX_CONCURRENT_RUNS})`,
    );
  }
  for (const m of e.SITE_MODELS) {
    // A provider's base URL rule (src/providers/guard.ts): https, no credentials, a plain host name or address; and
    // nothing after the path, which a provider's would silently lose. Stored as a provider's is (lower-case host, no
    // default port, no trailing slash). Whether its address may be called is decided at every call, as for providers.
    const normalised = /[?#]/.test(m.baseUrl) ? null : normaliseBaseUrl(m.baseUrl, false);
    if (normalised === null) {
      throw new Error(
        `Invalid configuration: SITE_MODELS: model "${m.id}" has a baseUrl that is not an https URL a provider could have (no credentials, query or fragment)`,
      );
    }
    m.baseUrl = normalised;
    if (m.contextTokens <= m.maxOutputTokens) {
      throw new Error(
        `Invalid configuration: SITE_MODELS: model "${m.id}" has contextTokens ${m.contextTokens}, not more than its maxOutputTokens ${m.maxOutputTokens}: nothing would be left for the conversation`,
      );
    }
  }
  for (const m of e.SITE_MODELS) checkKeyVariable(`SITE_MODELS: model "${m.id}"`, m.apiKeyEnv, new URL(m.baseUrl).hostname);
  // A chat-model key is kept in the back office under `chat_models:<its variable's name>` (src/site-key-slots.ts), which must fit the
  // table's 64 characters and an audit row's token: a name that would not is refused here, by its length — never repeated.
  for (const m of e.SITE_MODELS) {
    if (!isSiteKeySlot(chatModelSlot(m.apiKeyEnv))) {
      throw new Error(
        `Invalid configuration: SITE_MODELS: model "${m.id}" has an apiKeyEnv of ${m.apiKeyEnv.length} characters; a model's key variable may have at most ${SITE_KEY_SLOT_MAX - chatModelSlot("").length} (its key is kept in the back office under that name)`,
      );
    }
  }
  // The picture engines' key names, by the same rule (revision 2 §4: they could name any variable — one of the service's own secrets
  // would have been sent to the picture vendor as its key). With no address named — none yet, or the vendor's own for the engine that
  // takes pictures (images/settings.ts `EDIT_DEFAULTS`: never a web search engine's host) — a web search engine's key is refused too.
  if (e.IMAGES.model.apiKeyEnv !== null) {
    checkKeyVariable("IMAGES: model", e.IMAGES.model.apiKeyEnv, e.IMAGES.model.baseUrl === null ? null : new URL(e.IMAGES.model.baseUrl).hostname);
  }
  if (e.IMAGES.edit.apiKeyEnv !== null) {
    checkKeyVariable("IMAGES: edit", e.IMAGES.edit.apiKeyEnv, e.IMAGES.edit.baseUrl === null ? null : new URL(e.IMAGES.edit.baseUrl).hostname);
  }
  for (const channel of e.JUDGE?.channels ?? []) {
    // A site model's address rule. The URL is the endpoint itself, not a base URL: kept exactly as given, its path too.
    if (/[?#]/.test(channel.url) || normaliseBaseUrl(channel.url, false) === null) {
      throw new Error("Invalid configuration: JUDGE: a channel has a url that is not an https URL (no credentials, query or fragment)");
    }
    checkKeyVariable("JUDGE: a channel", channel.apiKeyEnv, new URL(channel.url).hostname);
  }
  // A channel's key is kept in the back office under `judge:<its host>` (src/site-key-slots.ts), which must fit the table's 64
  // characters and an audit row's token (letters, digits, `.`, `-`, `_`: a bracketed IPv6 address does not).
  for (const [i, slot] of judgeSlots(e.JUDGE?.channels ?? []).entries()) {
    if (!isSiteKeySlot(slot)) {
      throw new Error(
        `Invalid configuration: JUDGE: channel ${i + 1} has a host its key cannot be kept under in the back office: a host name of letters, digits, ".", "-" and "_", at most ${SITE_KEY_SLOT_MAX - "judge:".length - 3} characters (no IPv6 address)`,
      );
    }
  }
  // (A `LOOK.model` that is no site model with vision no longer stops the start — docs/design/2026-12-16-admin-models-and-services.md,
  // After review 6: it is only the deployment's starting value, the back office may name another; app.ts says so in one line, and no
  // description is written until a writer is there.)
  const duplicate = e.SITE_MODELS.find((m, i) => e.SITE_MODELS.findIndex((o) => o.id === m.id) !== i);
  if (duplicate) throw new Error(`Invalid configuration: SITE_MODELS: id "${duplicate.id}" appears more than once`);
  if (e.PROVIDER_DEFAULT_CONTEXT_TOKENS !== undefined && e.PROVIDER_DEFAULT_CONTEXT_TOKENS <= e.PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS) {
    throw new Error(
      `Invalid configuration: PROVIDER_DEFAULT_CONTEXT_TOKENS (${e.PROVIDER_DEFAULT_CONTEXT_TOKENS}) must be more than PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS (${e.PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS}): nothing would be left for the conversation`,
    );
  }
  for (const quota of ["ATTACHMENT_QUOTA_BYTES", "ATTACHMENT_SITE_QUOTA_BYTES"] as const) {
    if (e.ATTACHMENT_MAX_BYTES > e[quota]) {
      throw new Error(`Invalid configuration: ATTACHMENT_MAX_BYTES (${e.ATTACHMENT_MAX_BYTES}) must not exceed ${quota} (${e[quota]})`);
    }
  }
  if (e.ERRANDS.crossOwner && !e.ERRANDS.enabled) {
    throw new Error("Invalid configuration: ERRANDS: crossOwner is true while enabled is false");
  }
  // (Flip review: an operator who set one side of a cross-check can meet the other's default — the error says which value is a default.)
  const errandsValue = (key: string, v: unknown) => shownSetting(env.ERRANDS, key, v);
  // The judgements' shares (OPTIONAL_JUDGE_SHARE above): more than the whole day, and a busy kind could take what another needs. (A
  // billionth's room for binary fractions: 0.3 + 0.2 + 0.2 + 0.2 + 0.05 + 0.05 is the whole day.)
  if (e.ERRANDS.judgeShare + e.FRIENDS.judgeShare + e.MEMORY.judgeShare + e.PROACTIVE.judgeShare + OPTIONAL_JUDGE_SHARE + PICTURE_JUDGE_SHARE > 1 + 1e-9) {
    const of = (name: "FRIENDS" | "MEMORY" | "PROACTIVE", v: number) => `${name} judgeShare (${shownSetting(env[name], "judgeShare", v)})`;
    throw new Error(
      `Invalid configuration: the shares of JUDGE's dailyLimit together are more than 1: ERRANDS judgeShare (${errandsValue("judgeShare", e.ERRANDS.judgeShare)}), ${of("FRIENDS", e.FRIENDS.judgeShare)}, ${of("MEMORY", e.MEMORY.judgeShare)}, ${of("PROACTIVE", e.PROACTIVE.judgeShare)}, and the optional question's ${OPTIONAL_JUDGE_SHARE} and pictures' ${PICTURE_JUDGE_SHARE}`,
    );
  }
  if (e.FRIENDS.startShare > e.FRIENDS.judgeShare) {
    throw new Error(`Invalid configuration: FRIENDS: startShare (${e.FRIENDS.startShare}) is more than judgeShare (${e.FRIENDS.judgeShare})`);
  }
  if (e.FRIENDS.startQuietHours > e.FRIENDS.startMaxHours) {
    throw new Error(`Invalid configuration: FRIENDS: startQuietHours (${e.FRIENDS.startQuietHours}) is more than startMaxHours (${e.FRIENDS.startMaxHours})`);
  }
  // D2: a confident `circles`, `owner` or `done` needs P(reply) ≤ routeReplyNoAt, a `reply` P(reply) ≥ routeReplyAt: strictly below, so
  // the two never both hold.
  if (e.ERRANDS.routeReplyNoAt !== null && e.ERRANDS.routeReplyAt !== null && e.ERRANDS.routeReplyNoAt >= e.ERRANDS.routeReplyAt) {
    throw new Error(
      `Invalid configuration: ERRANDS: routeReplyNoAt (${errandsValue("routeReplyNoAt", e.ERRANDS.routeReplyNoAt)}) is not below routeReplyAt (${errandsValue("routeReplyAt", e.ERRANDS.routeReplyAt)})`,
    );
  }
  // The per-upload deadlines govern uploads: the server-wide timeouts must never cut one off first.
  const httpRequestTimeoutMs = e.HTTP_REQUEST_TIMEOUT_MS ?? e.UPLOAD_TOTAL_TIMEOUT_MS + 60_000;
  if (e.HTTP_CONNECTION_TIMEOUT_MS <= e.UPLOAD_IDLE_TIMEOUT_MS) {
    throw new Error("Invalid configuration: HTTP_CONNECTION_TIMEOUT_MS must be greater than UPLOAD_IDLE_TIMEOUT_MS");
  }
  if (httpRequestTimeoutMs <= e.UPLOAD_TOTAL_TIMEOUT_MS) {
    throw new Error("Invalid configuration: HTTP_REQUEST_TIMEOUT_MS must be greater than UPLOAD_TOTAL_TIMEOUT_MS");
  }
  // A persona draft answers its request only when the model has: it must do so before the idle connection is closed.
  if (e.HTTP_CONNECTION_TIMEOUT_MS - DRAFT_SOCKET_MARGIN_MS < MIN_DRAFT_DEADLINE_MS) {
    throw new Error(
      `Invalid configuration: HTTP_CONNECTION_TIMEOUT_MS (${e.HTTP_CONNECTION_TIMEOUT_MS}) must be at least ${DRAFT_SOCKET_MARGIN_MS + MIN_DRAFT_DEADLINE_MS}: a persona draft must answer ${DRAFT_SOCKET_MARGIN_MS / 1000} s before the connection's idle timeout, which would leave it less than ${MIN_DRAFT_DEADLINE_MS / 1000} s`,
    );
  }
  return {
    databaseUrl: e.DATABASE_URL,
    appOrigin,
    authSecret: e.AUTH_SECRET,
    admin: adminSettings(e),
    providerKeySecret: e.PROVIDER_KEY_SECRET,
    ...wordsOf(e),
    siteModels: e.SITE_MODELS,
    siteModelsWarnUsdPerDay: e.SITE_MODELS_WARN_USD_PER_DAY,
    freeDailyMicro: e.FREE_DAILY_POINTS,
    siteNumbers: {},
    siteTimezone: e.SITE_TIMEZONE,
    agentTiers: e.AGENT_TIERS,
    agentMaxConcurrentRuns: e.AGENT_MAX_CONCURRENT_RUNS,
    agentMaxConcurrentOthersRuns: e.AGENT_MAX_CONCURRENT_OTHERS_RUNS,
    agentRunsPerMinute: e.AGENT_RUNS_PER_MINUTE,
    agentOthersRunsPerMinute: e.AGENT_OTHERS_RUNS_PER_MINUTE,
    agentCallerRunsPerMinute: e.AGENT_CALLER_RUNS_PER_MINUTE,
    agentRunTimeoutMs: e.AGENT_RUN_TIMEOUT_MS,
    modelCallCeilingMs: e.MODEL_CALL_CEILING_MS,
    catalogRefresh: e.CATALOG_REFRESH,
    providerDefaultContextTokens: e.PROVIDER_DEFAULT_CONTEXT_TOKENS,
    providerDefaultMaxOutputTokens: e.PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS,
    reasoningAllowanceTokens: e.REASONING_ALLOWANCE_TOKENS,
    providerMaxConcurrentCalls: e.PROVIDER_MAX_CONCURRENT_CALLS,
    agentMaxRunsInFlight: e.AGENT_MAX_RUNS_IN_FLIGHT,
    agentChainLimit: e.AGENT_CHAIN_LIMIT,
    agentGroupContextTokens: e.AGENT_GROUP_CONTEXT_TOKENS,
    agentTimersPollMs: e.AGENT_TIMERS_POLL_MS,
    judge: e.JUDGE,
    look: e.LOOK,
    proactive: e.PROACTIVE,
    memory: e.MEMORY,
    tools: e.TOOLS,
    reply: e.REPLY,
    images: e.IMAGES,
    externalSwitch: e.EXTERNAL,
    holds: e.HOLDS,
    allowance: e.ALLOWANCE,
    whispers: e.WHISPERS,
    social: e.SOCIAL,
    others: e.OTHERS,
    errands: e.ERRANDS,
    friends: e.FRIENDS,
    agents: e.AGENTS,
    legal: e.LEGAL,
    blobDir: e.BLOB_DIR,
    webDist: e.WEB_DIST === undefined ? undefined : path.resolve(e.WEB_DIST),
    adminDist: e.ADMIN_DIST === undefined ? undefined : path.resolve(e.ADMIN_DIST),
    port: e.PORT,
    host: e.HOST,
    ...(anyS3
      ? {
          s3: {
            endpoint: e.S3_ENDPOINT!,
            region: e.S3_REGION!,
            bucket: e.S3_BUCKET!,
            accessKeyId: e.S3_ACCESS_KEY_ID!,
            secretAccessKey: e.S3_SECRET_ACCESS_KEY!,
          },
        }
      : {}),
    registrationMode: e.REGISTRATION_MODE,
    mailMode: e.MAIL_MODE,
    mail: mailSettings(e),
    mailPerAddressHour: e.MAIL_PER_ADDRESS_HOUR,
    rateLimitScale: e.RATE_LIMIT_SCALE,
    clientIpHeader: e.CLIENT_IP_HEADER,
    trustProxy: e.TRUST_PROXY,
    attachmentMaxBytes: e.ATTACHMENT_MAX_BYTES,
    attachmentQuotaBytes: e.ATTACHMENT_QUOTA_BYTES,
    attachmentSiteQuotaBytes: e.ATTACHMENT_SITE_QUOTA_BYTES,
    attachmentsPerMessage: e.ATTACHMENTS_PER_MESSAGE,
    chatChoices: e.CHAT_CHOICES,
    chatChoicesHollow: e.CHAT_CHOICES_HOLLOW,
    chatChoicesHollowAt: e.CHAT_CHOICES_HOLLOW_AT,
    chatChoicesPick: e.CHAT_CHOICES_PICK,
    chatChoicesPickAt: e.CHAT_CHOICES_PICK_AT,
    siteModelOffice: e.SITE_MODEL_OFFICE,
    uploadIdleTimeoutMs: e.UPLOAD_IDLE_TIMEOUT_MS,
    uploadTotalTimeoutMs: e.UPLOAD_TOTAL_TIMEOUT_MS,
    httpConnectionTimeoutMs: e.HTTP_CONNECTION_TIMEOUT_MS,
    httpRequestTimeoutMs,
    httpKeepAliveTimeoutMs: e.HTTP_KEEP_ALIVE_TIMEOUT_MS,
    httpBodyTimeoutMs: e.HTTP_BODY_TIMEOUT_MS,
    dbStatementTimeoutMs: e.DB_STATEMENT_TIMEOUT_MS,
    dbAcquireTimeoutMs: e.DB_ACQUIRE_TIMEOUT_MS,
    searchStatementTimeoutMs: e.SEARCH_STATEMENT_TIMEOUT_MS,
    sweepIntervalMinutes: e.SWEEP_INTERVAL_MINUTES,
    apple: appleSettings(e),
  };
}
