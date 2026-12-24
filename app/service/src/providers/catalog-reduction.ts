/**
 * What the service and the daily update keep of models.dev. Node 24 runs the update before npm ci in the catalogue
 * job, so this module uses only erasable TypeScript and no packages. The script still takes saved documents too:
 * nothing here fetches them, writes them, or depends on which catalogue is in use.
 */
export interface CatalogEntry {
  id: string;
  lab: string;
  name: string;
  vision: boolean;
  pdf: boolean;
  reasoning: boolean;
  chat: boolean;
  contextTokens?: number;
  reasoningLevels?: string[];
  /** The lab gives no way to stop it thinking (`alwaysThinks`). */
  alwaysThinks?: true;
  tools?: true;
  audioIn?: true;
  videoIn?: true;
  imageOut?: true;
  videoOut?: true;
  audioOut?: true;
  /** The lab's official price, US dollars per million tokens in and out (models.dev's `cost`), when it gives both. */
  cost?: { input: number; output: number };
  /** The longest prompt, in tokens, that `cost` holds for, where the lab asks more for a longer one (absent: it holds for any). */
  costUpTo?: number;
  /** The lab states a price of which only one half can be read: it charges, how much is not known. */
  costPartial?: true;
}
export interface CatalogProvider {
  id: string;
  hosts: string[];
  models: string[];
}

export const MODELS_URL = "https://models.dev/models.json";
export const API_URL = "https://models.dev/api.json";
/** Keep an explicit off switch. Dropping it would make a model that accepts none indistinguishable from one that refuses it. */
export const LEVELS = ["none", "low", "medium", "high", "xhigh", "max"];
/**
 * The catalogue's `type` of models that do not chat. Their modalities alone would not say so: an embedding model or a
 * reranker takes text and answers "text" (numbers), and a realtime model talks over its own socket API.
 */
const NOT_CHAT_TYPES = new Set(["embedding", "reranking", "speech", "transcription", "image", "video", "realtime"]);
/** What a model can do, as the snapshot's entry says it: the three it always carries, then the six kept only when true. */
export const ABILITIES = ["vision", "pdf", "reasoning", "tools", "audioIn", "videoIn", "imageOut", "videoOut", "audioOut"] as const;
/** The most an update may shrink the snapshot by, and the most of the previous one's able ids it may lose (`guardCatalog`). */
export const GUARD = { maxShrink: 0.2, maxAbleLost: 0.05, maxAbilityLost: 0.2, maxAbilityFlipped: 0.2, minAbilityCount: 10 };
/** The longest lab or id kept (as a display name's limit): one short line each, since both are printed in summaries. */
const MAX_KEY_PART = 100;
export const MAX_DOWNLOAD_BYTES = 40 * 1024 * 1024;
const CONTROL = /\p{Cc}/u;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);
export const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The thinking levels a first-party entry of api.json offers: the values of its `effort` option that are our levels,
 * in our order; none (undefined) for no entry, no `effort` option (a `toggle` or `budget_tokens` one: the gateway maps
 * any level onto those), or nothing left of it.
 */
export function levelsOf(entry: unknown): string[] | undefined {
  if (!isObject(entry)) return undefined;
  const effort = (Array.isArray(entry?.reasoning_options) ? entry.reasoning_options : []).find((o) => o?.type === "effort");
  if (!effort) return undefined;
  const values = new Set(strings(effort.values));
  const levels = LEVELS.filter((level) => values.has(level));
  return levels.length > 0 ? levels : undefined;
}

/**
 * Whether the lab gives no way to stop the model thinking: an `effort` option without `none` (nor `minimal`, which some take for off), and
 * no other kind of option (a `toggle` or a `budget_tokens` is a way). Asked not to think, such a model refuses the call or thinks at the
 * lab's own default, which can be a high level. No `effort` option: not said, so nothing is concluded.
 */
export function alwaysThinks(entry: unknown): boolean {
  if (!isObject(entry) || !Array.isArray(entry.reasoning_options)) return false;
  const options = entry.reasoning_options.filter(isObject);
  const values = strings(options.find((o) => o.type === "effort")?.values);
  return levelsOf(entry) !== undefined && options.every((o) => o.type === "effort") && !values.includes("none") && !values.includes("minimal");
}

/**
 * Where a lab's price steps up: the shortest prompt length of its context tiers (models.dev's `tiers`, each `{input, output, tier: {type:
 * "context", size}}`: its prices are the whole request's once the prompt is longer than `size`) that asks more than `cost`, in or out.
 */
function stepOf(tiers: unknown, cost: { input: number; output: number }): number | undefined {
  const sizes = (Array.isArray(tiers) ? tiers : []).flatMap((t): number[] => {
    if (!isObject(t) || !isObject(t.tier) || t.tier.type !== "context") return [];
    const { size } = t.tier;
    const dearer = (typeof t.input === "number" && t.input > cost.input) || (typeof t.output === "number" && t.output > cost.output);
    return dearer && typeof size === "number" && Number.isInteger(size) && size > 0 ? [size] : [];
  });
  return sizes.length > 0 ? Math.min(...sizes) : undefined;
}

/**
 * The snapshot: for each canonical model `lab/model-id` of models.json, `{id, lab, name, vision, pdf, reasoning, chat,
 * contextTokens?, reasoningLevels?, alwaysThinks?, tools?, audioIn?, videoIn?, imageOut?, videoOut?, audioOut?, cost?, costUpTo?}`, sorted by id (then
 * lab). `id` is the key's last segment in lower case; two labs may share it (both are kept). `reasoningLevels`, `cost` and `costUpTo`
 * come from the lab's own entry in api.json (`api[lab].models[id]`): models.json gives no prices, and another seller's is not the lab's. The last six are there only as `true`: `tools` for the
 * catalogue's `tool_call: true`, `audioIn` / `videoIn` for audio / video among its input modalities, `imageOut` /
 * `videoOut` / `audioOut` for image / video / audio among its output modalities (absent: no, or not said).
 */
export function reduceCatalog(models: unknown, api: unknown = {}): CatalogEntry[] {
  if (!isObject(models)) throw new Error("models.json: expected an object of models keyed lab/model-id");
  const out: CatalogEntry[] = [];
  for (const [key, entry] of Object.entries(models)) {
    if (!isObject(entry)) continue;
    const parts = key.split("/");
    const id = parts[parts.length - 1]!.trim().toLowerCase();
    const lab = parts.length > 1 ? parts[0]! : "";
    // Not one short line each: left out (a lab or an id is printed in the update's summary and commit message).
    if (!id || CONTROL.test(id) || CONTROL.test(lab) || [...id].length > MAX_KEY_PART || [...lab].length > MAX_KEY_PART) continue;
    const modalities = isObject(entry.modalities) ? entry.modalities : undefined;
    const input = strings(modalities?.input);
    const output = strings(modalities?.output);
    const label = typeof entry.name === "string" ? entry.name.trim() : "";
    const reduced: CatalogEntry = {
      id,
      lab,
      name: label && !CONTROL.test(label) && [...label].length <= 100 ? label : id,
      vision: input.includes("image"),
      pdf: input.includes("pdf"),
      reasoning: entry.reasoning === true,
      chat: input.includes("text") && output.includes("text") && !(typeof entry.type === "string" && NOT_CHAT_TYPES.has(entry.type)),
    };
    const context = isObject(entry.limit) ? entry.limit.context : undefined;
    if (typeof context === "number" && Number.isInteger(context) && context > 0) reduced.contextTokens = context;
    const source = isObject(api) ? api[lab] : undefined;
    const offered = isObject(source) && isObject(source.models) ? source.models : undefined;
    const own = offered?.[parts.slice(1).join("/")];
    const levels = reduced.reasoning ? levelsOf(own) : undefined;
    if (levels) reduced.reasoningLevels = levels;
    if (reduced.reasoning && alwaysThinks(own)) reduced.alwaysThinks = true;
    if (entry.tool_call === true) reduced.tools = true;
    if (input.includes("audio")) reduced.audioIn = true;
    if (input.includes("video")) reduced.videoIn = true;
    if (output.includes("image")) reduced.imageOut = true;
    if (output.includes("video")) reduced.videoOut = true;
    if (output.includes("audio")) reduced.audioOut = true;
    // The official price, kept for the site's own models (docs/design/2026-12-16-admin-models-and-services.md: points follow it); both
    // halves or none, each a finite number of dollars per million tokens, 0 or more.
    const cost = isObject(own) && isObject(own.cost) ? own.cost : undefined;
    const price = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
    const costIn = price(cost?.input);
    const costOut = price(cost?.output);
    if (costIn !== undefined && costOut !== undefined) {
      reduced.cost = { input: costIn, output: costOut };
      const step = stepOf(cost?.tiers, reduced.cost);
      if (step !== undefined) reduced.costUpTo = step;
    } else if (costIn !== undefined || costOut !== undefined) reduced.costPartial = true;
    out.push(reduced);
  }
  return out.sort((a, b) => (a.id === b.id ? (a.lab < b.lab ? -1 : a.lab > b.lab ? 1 : 0) : a.id < b.id ? -1 : 1));
}

/** A model of the snapshot by what tells it from every other: its lab and id. */
export const keyOf = (e: CatalogEntry) => `${e.lab}/${e.id}`;
/** The abilities an entry has, as one string (`ABILITIES` order). */
export const abilitiesOf = (e: CatalogEntry) => ABILITIES.filter((a) => e[a] === true).join(",");

/**
 * Refuses (throws) a snapshot an upstream outage or a change of the catalogue's format would leave: one with more than
 * `GUARD.maxShrink` fewer entries than `prev`, or one in which more than `GUARD.maxAbleLost` of the models that had an
 * ability in `prev` are gone or have none left; and, ability by ability (`ABILITIES`) — a renamed field upstream takes
 * one ability away while every model keeps another — one that at least `GUARD.minAbilityCount` models had and more than
 * `GUARD.maxAbilityLost` of them no longer have (gone or without it), or one that changed either way on more than
 * `GUARD.maxAbilityFlipped` of the models both snapshots have (a mass gain too). Nothing to compare with (`prev`
 * empty): passes. A deliberate change of that size (a new ability kept) is run by hand, without `--guard`.
 */
export function guardCatalog(prev: readonly CatalogEntry[], next: readonly CatalogEntry[]) {
  if (prev.length === 0) return;
  if (next.length < prev.length * (1 - GUARD.maxShrink)) {
    throw new Error(`the snapshot shrank from ${prev.length} to ${next.length} models (more than ${GUARD.maxShrink * 100} %): not written`);
  }
  const is = new Map(next.map((e) => [keyOf(e), e]));
  const able = prev.filter((e) => abilitiesOf(e) !== "");
  const lost = able.filter((e) => !is.has(keyOf(e)) || abilitiesOf(is.get(keyOf(e))!) === "").length;
  if (lost > able.length * GUARD.maxAbleLost) {
    throw new Error(`${lost} of the ${able.length} models that had abilities are gone or have none left (more than ${GUARD.maxAbleLost * 100} %): not written`);
  }
  const both = prev.filter((e) => is.has(keyOf(e)));
  for (const ability of ABILITIES) {
    const had = prev.filter((e) => e[ability] === true);
    const kept = had.filter((e) => is.get(keyOf(e))!?.[ability] === true).length;
    if (had.length >= GUARD.minAbilityCount && had.length - kept > had.length * GUARD.maxAbilityLost) {
      throw new Error(`${had.length - kept} of the ${had.length} models that had ${ability} no longer have it (more than ${GUARD.maxAbilityLost * 100} %): not written`);
    }
    const flipped = both.filter((e) => (e[ability] === true) !== (is.get(keyOf(e))![ability] === true)).length;
    if (flipped > both.length * GUARD.maxAbilityFlipped) {
      throw new Error(`${ability} changed on ${flipped} of the ${both.length} models both snapshots have (more than ${GUARD.maxAbilityFlipped * 100} %): not written`);
    }
  }
}

/** The same for provider-catalog.json: refuses one with more than `GUARD.maxShrink` fewer providers, or fewer model ids in all, than `prev` (none: passes). */
export function guardProviders(prev: readonly CatalogProvider[], next: readonly CatalogProvider[]) {
  if (prev.length === 0) return;
  if (next.length < prev.length * (1 - GUARD.maxShrink)) {
    throw new Error(`the provider list shrank from ${prev.length} to ${next.length} providers (more than ${GUARD.maxShrink * 100} %): not written`);
  }
  const ids = (list: readonly CatalogProvider[]) => list.reduce((n, p) => n + (Array.isArray(p.models) ? p.models.length : 0), 0);
  if (ids(next) < ids(prev) * (1 - GUARD.maxShrink)) {
    throw new Error(`the provider list shrank from ${ids(prev)} to ${ids(next)} model ids (more than ${GUARD.maxShrink * 100} %): not written`);
  }
}

/** A plain DNS name as the URL parser leaves it (lower case, punycode): the service's rule for a host (no `${…}` placeholder, no space; a dot; letters, digits, hyphens). */
export const DNS_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A model id as a provider's owner could add it: trimmed, 1–100 characters, one line. */
const usableModelId = (id: string) => id !== "" && !CONTROL.test(id) && [...id].length <= 100;

/**
 * The catalogue's providers by the address they are called at (provider-catalog.json, `catalogueModels` in
 * src/providers/catalogue.ts): for each provider of api.json that names its API address (`api`, an https URL), `{id,
 * hosts, models}` — `hosts` that address's host name (lower case; `doc` is a documentation site, not where the API
 * answers, so it is not kept), `models` its model ids as that provider names them (api.json's keys, trimmed, usable as
 * a model name, each once, sorted). A provider without such an address or any usable id is left out. Sorted by id.
 */
export function reduceProviders(api: unknown): CatalogProvider[] {
  if (!isObject(api)) return [];
  const out: CatalogProvider[] = [];
  for (const [id, entry] of Object.entries(api)) {
    if (!isObject(entry) || typeof entry.api !== "string" || CONTROL.test(id)) continue;
    let host;
    try {
      const url = new URL(entry.api.trim());
      if (url.protocol !== "https:") continue;
      host = url.hostname.toLowerCase();
    } catch {
      continue;
    }
    const models = [...new Set(Object.keys(isObject(entry.models) ? entry.models : {}).map((m) => m.trim()))].filter(usableModelId).sort();
    if (!DNS_NAME.test(host) || models.length === 0) continue;
    out.push({ id, hosts: [host], models });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
