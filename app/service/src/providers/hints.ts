import { z } from "zod";
import { catalogue } from "./catalogue.ts";
import { mediaAbilities, undated, type Abilities, type CatalogEntry } from "./hint-index.ts";
import type { ModelLevel } from "./levels.ts";

export { abilitiesOf, type Abilities } from "./hint-index.ts";

/**
 * What a provider's model can do, as far as its name tells: hints for its owner, who can change them when adding it
 * (README "Model providers", `POST /api/providers/:id/models/list`). Automatic settings read these hints again for every
 * call (models/resolve.ts).
 *
 * `modelHints` looks the name up in the current models.dev catalogue (the vendored snapshot until a refresh succeeds);
 * a name it does not know is judged by `inferModelHints`, the name rules.
 */
export interface NameHints {
  vision: boolean;
  pdf: boolean;
  reasoning: boolean;
  /** False when the name suggests a model that does not chat (embeddings, speech, images, video, …). */
  chat: boolean;
}

/**
 * Which maker's models a name belongs to, as far as the interface rules need it (providers/interfaces.ts `familyOf`,
 * `modelRoute`): a model of Anthropic's is served on Anthropic Messages, a model of Google's on Gemini, every other
 * maker's — OpenAI's included — on what relays implement most completely.
 */
export type ModelFamily = "anthropic" | "google" | "other";

/** The makers whose family is Anthropic's or Google's, by the names a listing's `owned_by` and the catalogue's `lab` use. */
const ANTHROPIC_MAKERS = new Set(["anthropic", "claude"]);
const GOOGLE_MAKERS = new Set(["google", "gemini", "vertex", "vertex-ai"]);
/** `owned_by` values that name nobody: the listing does not say whose model it is. */
const UNNAMED_MAKERS = new Set(["custom", "system", "organization-owner", "user"]);

/**
 * The family of the maker `maker` names, by the wire literals of §3 and nothing else: `anthropic` / `claude` →
 * anthropic; `google` / `gemini` / `vertex` / `vertex-ai` → google; any other name → other. `custom`, `system`,
 * `organization-owner`, `user` and an empty value name nobody: undefined, and the caller looks further (the catalogue's
 * lab). So is anything that is not a text. Nothing is trimmed or lower-cased: `GOOGLE` is not `google`, and a value
 * with spaces around it is another value.
 */
export function makerFamily(maker: unknown): ModelFamily | undefined {
  if (typeof maker !== "string") return undefined;
  if (maker === "" || UNNAMED_MAKERS.has(maker)) return undefined;
  if (ANTHROPIC_MAKERS.has(maker)) return "anthropic";
  if (GOOGLE_MAKERS.has(maker)) return "google";
  return "other";
}

/**
 * The abilities as the routes answer them, each only as `true`, only for a model the catalogue knows itself (`modelHints`):
 * on a saved model and on a listed one (providers/routes.ts), and — without `reportedTools` and `alwaysThinks` — on a site model
 * (`GET /api/models`). Read only: no body takes any of them.
 */
export const abilitiesView = {
  reportedTools: z.literal(true).optional(),
  alwaysThinks: z.literal(true).optional(),
  ...mediaAbilities,
};

export interface ModelHints extends NameHints, Abilities {
  /** The catalogue knows the model: the hints are its, else they are guesses from the name. */
  known: boolean;
  /** The catalogue's display name (known models only). */
  label?: string;
  /** The catalogue's context, when it gives one (known models only; it need not lie within what a model may be saved with). */
  contextTokens?: number;
  /** The levels the model's own lab offers, when the catalogue has them (only for the model itself, like the abilities: not by prefix). */
  reasoningLevels?: ModelLevel[];
  /**
   * Which maker's models the name belongs to, as far as the catalogue knows: the family of the `lab` of the entry
   * found for it (design §3 `familyOf`). Not a hint: it is never shown and never sent, and it is not enumerable, so
   * spreading or copying `modelHints(name)` gives exactly what it gave before. Read it directly.
   */
  family?: ModelFamily;
}

/** The name a model's hints are read from: trimmed, lower case, only its last `/` part (`openai/gpt-6-sol` is `gpt-6-sol`). */
const lastPart = (raw: string): string => {
  const lower = raw.trim().toLowerCase();
  return lower.slice(lower.lastIndexOf("/") + 1);
};

/**
 * The catalogue's entry for `name` (a `lastPart`): the model itself — as it is, or without a trailing `-latest` and date —
 * else the entry of the longest id it starts with, followed by `-`, unless the name rules call it no chat model
 * (`gpt-4o-mini-tts` is not `gpt-4o-mini`). `itself` is the model's own entry when it has one. Undefined when the
 * catalogue does not know the name.
 */
function findEntry(name: string): { entry: CatalogEntry; itself?: CatalogEntry } | undefined {
  const { at, longestPrefix } = catalogue().hints;
  const short = undated(name);
  const itself = at(name) ?? at(short);
  if (itself) return { entry: itself, itself };
  const prefix = longestPrefix(short);
  return prefix && (inferModelHints(name).chat || !prefix.chat) ? { entry: prefix } : undefined;
}

/** Chat is spoken by many makers, and the interface rules group most of them under "other".
 * Only the model's own catalogue entry can put it under OpenAI's audio rule. As for audioIn,
 * allow a relay prefix and a dated snapshot, never a guess from the start of a model name. */
export const modelLab = (raw: string): string | undefined => findEntry(lastPart(raw))?.itself?.lab;
export const isOpenAIModel = (raw: string): boolean => modelLab(raw) === "openai";

/** What the catalogue calls the model itself (`deepseek/deepseek-v4-pro` is "DeepSeek V4 Pro"); undefined for one it only guesses at. */
export const catalogueName = (raw: string): string | undefined => findEntry(lastPart(raw))?.itself?.name;

/** A prefix can lend its window to a variant, but cannot promise the variant has that much room.
 * Ask while resolving the model: an hourly refresh could change the answer before the request comes back. */
export function contextByPrefix(raw: string): boolean {
  const found = findEntry(lastPart(raw));
  return found?.entry.contextTokens !== undefined && found.itself === undefined;
}

/**
 * What the name says the model can do. The name is trimmed and lower-cased, and only its last `/` part counts
 * (`openai/gpt-6-sol` is `gpt-6-sol`). Found in the catalogue as it is; else without a trailing `-latest` and date; else
 * by the longest id it starts with, followed by `-` (`claude-sonnet-5-5-thinking` is `claude-sonnet-5-5`) — unless the
 * name rules call it no chat model (`gpt-4o-mini-tts` is not `gpt-4o-mini`). Not found: the name rules, `known: false`.
 *
 * The abilities (`ABILITY_KEYS`) and the levels (`reasoningLevels`) are answered only for the model itself — the name as
 * it is, or without its `-latest` and date — never for a name that merely starts with an id: `vision`, `pdf`, `reasoning`,
 * the label and the context of a prefix supply the form and automatic settings, while
 * an ability or the levels are shown as the catalogue's fact (the levels as `reportedLevels`, read each time a saved
 * model is shown), and nothing says a variant
 * has its base's (`o1-mini` never called tools as `o1` does, nor took its levels; a relay's `gpt-4-all` is its own thing).
 * So whatever a page calls the catalogue's word is one kind of match. Such a model's tools are learned from its replies
 * instead (providers/store.ts `markToolsOn`, `markToolsOff`), and its levels fall back to the protocol.
 *
 * Beside the hints, `family`: the family of the lab of the entry found for the name (undefined when none is found, or
 * its lab names nobody). It is not a hint — never shown, never sent — and not enumerable, so that what a caller spreads
 * or copies is what it was.
 */
export function modelHints(raw: string): ModelHints {
  const name = lastPart(raw);
  const found = findEntry(name);
  if (found === undefined) return withFamily({ ...inferModelHints(name), known: false }, undefined);
  const { entry, itself } = found;
  return withFamily(
    {
      vision: entry.vision,
      pdf: entry.pdf,
      reasoning: entry.reasoning,
      chat: entry.chat,
      known: true,
      label: entry.name,
      ...(entry.contextTokens === undefined ? {} : { contextTokens: entry.contextTokens }),
      ...(itself?.reasoningLevels === undefined ? {} : { reasoningLevels: itself.reasoningLevels }),
      ...(itself === undefined ? {} : catalogue().hints.abilities.get(itself.id)),
    },
    makerFamily(entry.lab),
  );
}

/**
 * The lab's official price of the model ITSELF (docs/design/2026-12-16-admin-models-and-services.md: the site's own models' points follow
 * it), in US dollars per million tokens in and out: from its own catalogue entry — the name as it is, or without a trailing `-latest`
 * and date, its last `/` part only (a relay's `openai/gpt-6-luna` is `gpt-6-luna`) —, never a prefix's: a variant's price is not its
 * base's. Null when the catalogue gives none, or when two labs list the id at different prices (which one a vendor serves is not known).
 */
export function officialPrice(raw: string): { input: number; output: number } | null {
  const itself = findEntry(lastPart(raw))?.itself;
  const cost = itself?.cost;
  if (cost === undefined) return null;
  const same = catalogue().models.filter((m) => m.id === itself!.id).every((m) => m.cost?.input === cost.input && m.cost.output === cost.output);
  return same ? { input: cost.input, output: cost.output } : null;
}

/**
 * The longest prompt, in tokens, that `officialPrice` holds for: past it the vendor asks more for the whole request (Claude Haiku 5.5
 * five times as much past 100 000). The shortest any lab that lists the id states; null: it holds for any length, or nothing is known.
 */
export function officialPriceUpTo(raw: string): number | null {
  const id = findEntry(lastPart(raw))?.itself?.id;
  const steps = id === undefined ? [] : catalogue().models.flatMap((m) => (m.id === id && m.costUpTo !== undefined ? [m.costUpTo] : []));
  return steps.length > 0 ? Math.min(...steps) : null;
}

/** Null from `officialPrice` although the catalogue does state a price: labs that disagree, or one half of it. Somebody charges. */
export function priceUnclear(raw: string): boolean {
  if (officialPrice(raw) !== null) return false;
  const id = findEntry(lastPart(raw))?.itself?.id;
  return id !== undefined && catalogue().models.some((m) => m.id === id && (m.costPartial === true || m.cost !== undefined));
}

/** `hints` with its `family` — the family of the lab of the entry the lookup found, which the caller passes. Not enumerable. */
function withFamily(hints: ModelHints, family: ModelFamily | undefined): ModelHints {
  return Object.defineProperty(hints, "family", { value: family, enumerable: false, writable: true, configurable: true });
}

/** Names of models that do not chat: embeddings, rerankers, speech, image and video generation, moderation, music. */
const NOT_CHAT = [
  "embed",
  "rerank",
  "bge-",
  "tts",
  "whisper",
  "speech",
  "audio",
  "voice",
  "transcribe",
  "realtime",
  "image",
  "dall-e",
  "flux",
  "stable-diffusion",
  "sd-",
  "imagen",
  "midjourney",
  "video",
  "sora",
  "veo",
  "hailuo",
  "kling",
  "moderation",
  "music",
];
const GPT_MULTIMODAL = ["gpt-4o", "gpt-4.1", "gpt-5", "gpt-6"];
const VISION = [...GPT_MULTIMODAL, "claude", "gemini", "vision", "-vl", "llava", "pixtral", "glm-4v", "qvq"];
const PDF = [...GPT_MULTIMODAL, "claude", "gemini"];
/** Anywhere in the name; `-m2` and `-m3` are MiniMax's M series. */
const REASONING = ["gpt-5", "gpt-6", "gemini-2.5", "gemini-3", "thinking", "reason", "deepseek-r", "qwq", "-m2", "-m3"];
/** At the start of the name, or of its last `/` part (`openai/o3`). */
const REASONING_START = ["o1", "o3", "o4"];
/** Claude names that do not think: every other Claude does. */
const CLAUDE_WITHOUT_REASONING = ["claude-2", "claude-3-haiku", "claude-3-opus", "claude-3-sonnet", "claude-3-5", "claude-3.5", "claude-instant"];

const hasAny = (name: string, parts: readonly string[]) => parts.some((part) => name.includes(part));

/**
 * The name rules: what a name suggests, ignoring case, by plain substring tests over the short tables above (no
 * patterns, so linear in the name's length). For names the catalogue does not know.
 */
export function inferModelHints(raw: string): NameHints {
  const name = raw.toLowerCase();
  if (hasAny(name, NOT_CHAT)) return { vision: false, pdf: false, reasoning: false, chat: false };
  const last = name.slice(name.lastIndexOf("/") + 1);
  const reasoning =
    hasAny(name, REASONING) || REASONING_START.some((start) => last.startsWith(start)) || (name.includes("claude") && !hasAny(name, CLAUDE_WITHOUT_REASONING));
  return { vision: hasAny(name, VISION), pdf: hasAny(name, PDF), reasoning, chat: true };
}
