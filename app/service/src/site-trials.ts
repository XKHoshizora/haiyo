import { randomUUID } from "node:crypto";
import type { Config, Protocol, ReasoningLevel, SiteModel } from "./config.ts";
import { callLevel, providerAbilities, siteKeyOrigins } from "./models/resolve.ts";
import { ModelError, type ModelCall, type ModelGateway } from "./models/gateway.ts";
import { rootUrl } from "./providers/base-url.ts";
import { detectWith, firstFailure, readEveryList } from "./providers/discovery.ts";
import { catalogue } from "./providers/catalogue.ts";
import { modelHints } from "./providers/hints.ts";
import { derivedBaseUrl, ENDPOINT_ORDER, keyMaySend } from "./providers/interfaces.ts";
import type { ProviderCallError, ProviderProbe } from "./providers/probe.ts";
import type { SiteConnection } from "./site-config.ts";
import type { SiteKeys } from "./site-keys.ts";
import { keyVendor, OTHER_VENDOR, siteVendor, vendorName } from "./site-vendors.ts";

/**
 * Trials (docs/design/2026-12-16-admin-models-and-services.md §3 "Any untried change"): before anything the back office changes about the
 * site's models is saved, the service makes REAL calls and keeps, for 10 minutes and in this process alone, exactly what it called —
 * address, interface, key and model —; a command then takes only the trial's id and stores exactly those. So nothing untried can be
 * saved, and a key is never sent anywhere but where it was tried.
 *
 * - connecting a vendor (`connect`): the key's prefix checked (a key of another vendor is refused before anything is sent); the
 *   tile's one official address — the host the operator sees, never another region's — or 其他地址 (checked as people's are: https, a
 *   public address; its interface found by detection); its model list read;
 * - a new key of a connection (`key`): the list read with it at the connection's own address, and one model asked a sentence;
 * - a connection as it is (`connection`): its stored key, its list read again (to offer another of its models);
 * - a site model as it is (`siteModel`): to give a job to it;
 * - one model of a trial (`tryModel`): one sentence with one tool it must call, and — when it is said to see — one picture.
 * A trial is no command: it runs outside the dispatcher's transaction (a call may take 20 s) and leaves no audit row; nothing of an
 * upstream's answer is kept but the outcome. Nothing here logs a key or what was said.
 */

/** How long a trial is kept: the time to choose and save. */
export const TRIAL_MS = 10 * 60_000;
/** The most trials kept at once (the oldest go first): a bound on memory, never reached by one operator's work. */
const MAX_TRIALS = 50;
/** One call of a trial ends within this long, whatever the vendor does. */
export const TRIAL_CALL_MS = 20_000;
/** What a trial's chat call may answer at most (it is asked one word, or to call one tool). */
const TRIAL_OUTPUT_TOKENS = 256;

/** What one model of a trial did. */
export interface ModelTried {
  /** It answered (text, or the tool call). */
  answered: boolean;
  /** It called the tool it was offered. */
  tools: boolean;
  /** It described a picture: true; it was not asked (not said to see): null. */
  vision: boolean | null;
  latencyMs: number;
}

export type TrialKind = "connect" | "key" | "connection" | "siteModel";

/** A trial, in this process only. `key` is in memory alone: never answered, logged or stored but by the command that saves it. */
export interface Trial {
  id: string;
  operatorId: string;
  kind: TrialKind;
  at: number;
  vendor: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  keyOrigins: string[];
  key: string;
  connectionId: string | null;
  siteModel: string | null;
  listing: string[];
  tried: Map<string, ModelTried>;
}

/** Why a trial ended without one: a word for the page. */
export type TrialRefusal =
  | { error: "key_of_other_vendor"; vendor: string }
  | { error: "address_refused" }
  | { error: "key_refused" }
  | { error: "unpaid" }
  | { error: "unreachable" }
  | { error: "nothing_answers" }
  | { error: "model_refused" }
  | { error: "no_key" }
  | { error: "key_needed_again" };

export interface TrialDeps {
  config: Pick<Config, "siteModels" | "providerKeySecret" | "providerDefaultMaxOutputTokens" | "reasoningAllowanceTokens"> & Partial<Pick<Config, "providerDefaultContextTokens">>;
  probe: ProviderProbe;
  models: Pick<ModelGateway, "stream">;
  keys: Pick<SiteKeys, "siteKey">;
  /** Tests only (app.ts `BuildOptions.allowInsecureLocal`): 其他地址 may be a local stub. */
  allowInsecureLocal?: boolean;
  now?: () => number;
}

/** The trials, by id (one process: the service is one replica). */
const trials = new Map<string, Trial>();

function keep(t: Omit<Trial, "id" | "at" | "tried">, now: number): Trial {
  for (const [id, old] of trials) if (now - old.at >= TRIAL_MS) trials.delete(id);
  while (trials.size >= MAX_TRIALS) trials.delete(trials.keys().next().value!);
  const trial: Trial = { ...t, id: randomUUID(), at: now, tried: new Map() };
  trials.set(trial.id, trial);
  return trial;
}

/** The trial `id` of `operatorId`, still within its 10 minutes; else undefined. */
export function trialOf(id: string, operatorId: string): Trial | undefined {
  const t = trials.get(id);
  if (t === undefined || t.operatorId !== operatorId) return undefined;
  if (Date.now() - t.at >= TRIAL_MS) {
    trials.delete(id);
    return undefined;
  }
  return t;
}

/** Forgets a trial once a command stored what it tried (its key leaves this process's memory but for the hold of the stored row). */
export const endTrial = (id: string): void => void trials.delete(id);

// Test seam: Isolate the process-wide trial store between cases.
export const clearTrials = (): void => trials.clear();

const originOf = (address: string): string => new URL(address).origin;

/** A failure of a listing or a probe as the page's word. */
const refusalOf = (failure: ProviderCallError): TrialRefusal =>
  failure.code === "provider_rejected" ? { error: "key_refused" } : failure.code === "provider_unpaid" ? { error: "unpaid" } : failure.code === "address_not_allowed" ? { error: "address_refused" } : { error: "unreachable" };

/** The model names at `baseUrl` through `protocol` with `key` (the vendor's own list; else a sibling's or the catalogue's), or the refusal. */
async function listAt(deps: TrialDeps, protocol: Protocol, baseUrl: string, key: string): Promise<string[] | TrialRefusal> {
  const keyOrigins = [originOf(baseUrl)];
  const { outcomes, snapshot } = await readEveryList(deps.probe, { apiKey: key, keyOrigins, interfaces: { baseUrl, baseAsTyped: true, endpoints: [{ protocol, baseUrl: null }] } }, { discover: true });
  if (snapshot === null) return refusalOf(firstFailure(outcomes));
  return snapshot.entries.map((e) => e.name);
}

const isRefusal = (v: unknown): v is TrialRefusal => typeof v === "object" && v !== null && "error" in v;

/**
 * Connecting a vendor: `vendor` an id of the tiles or `other` (with `address`), `key` as pasted (trimmed). The key's known prefix first
 * (nothing is sent with another vendor's key); then each official address in turn until one takes the key, or 其他地址's interface by
 * detection; the list read there.
 */
export async function connectTrial(deps: TrialDeps, operatorId: string, input: { vendor: string; key: string; address?: string }): Promise<Trial | TrialRefusal> {
  const key = input.key.trim();
  const owner = keyVendor(key);
  const tile = input.vendor === OTHER_VENDOR ? undefined : siteVendor(input.vendor);
  if (owner !== null && owner !== (tile?.vendor ?? OTHER_VENDOR)) return { error: "key_of_other_vendor", vendor: vendorName(owner) };
  const now = (deps.now ?? Date.now)();
  if (input.vendor === OTHER_VENDOR) {
    const main = input.address === undefined ? null : rootUrl(input.address, deps.allowInsecureLocal === true);
    if (main === null) return { error: "address_refused" };
    // (A key refused already at the listing detection starts from leaves no interface to ask: said as the key's refusal.)
    let listingRefused = false;
    const found = await detectWith(
      deps.probe,
      { baseUrl: main.url, baseAsTyped: main.asTyped, apiKey: key, overrides: {}, keyOrigins: "typed" },
      { onListingFailure: (failure) => void (listingRefused ||= failure.code === "provider_rejected") },
    );
    const present = ENDPOINT_ORDER.find((p) => found.some((d) => d.protocol === p && d.result === "present"));
    if (present === undefined) {
      if (listingRefused || found.some((d) => d.result === "key_refused")) return { error: "key_refused" };
      if (found.some((d) => d.result === "unpaid")) return { error: "unpaid" };
      if (found.some((d) => d.result === "blocked")) return { error: "address_refused" };
      return { error: "nothing_answers" };
    }
    const baseUrl = derivedBaseUrl(main.url, main.asTyped, present);
    const listing = await listAt(deps, present, baseUrl, key);
    if (isRefusal(listing)) return listing;
    return keep({ operatorId, kind: "connect", vendor: OTHER_VENDOR, name: new URL(baseUrl).hostname, protocol: present, baseUrl, keyOrigins: [originOf(baseUrl)], key, connectionId: null, siteModel: null, listing }, now);
  }
  if (tile === undefined) return { error: "address_refused" };
  const listing = await listAt(deps, tile.protocol, tile.base, key);
  if (isRefusal(listing)) return listing;
  return keep({ operatorId, kind: "connect", vendor: tile.vendor, name: tile.name, protocol: tile.protocol, baseUrl: tile.base, keyOrigins: [originOf(tile.base)], key, connectionId: null, siteModel: null, listing }, now);
}

/**
 * A connection as it is (to offer another of its models), or with a new key (`key`: the list read with it at the connection's own
 * address, and one of `ask` — the connection's models people use — asked a sentence: a new key is used only once it answered).
 */
export async function connectionTrial(deps: TrialDeps, operatorId: string, connection: SiteConnection, input: { key?: string; ask?: string }): Promise<Trial | TrialRefusal> {
  const key = input.key?.trim() ?? deps.keys.siteKey(connection.slot)?.trim() ?? "";
  if (key === "") return { error: "no_key" };
  if (input.key !== undefined) {
    // (A moved-in route's vendor is its host's, ruling 9; 其他地址 has no exemption.)
    const owner = keyVendor(key);
    if (owner !== null && owner !== connection.vendor) return { error: "key_of_other_vendor", vendor: vendorName(owner) };
  } else if (!keyMaySend(connection.baseUrl, connection.keyOrigins)) {
    // The stored key goes only to the origins it was entered for: an address on another asks for the key again.
    return { error: "key_needed_again" };
  }
  const listing = await listAt(deps, connection.protocol, connection.baseUrl, key);
  if (isRefusal(listing)) return listing;
  const trial = keep(
    {
      operatorId,
      kind: input.key === undefined ? "connection" : "key",
      vendor: connection.vendor,
      name: connection.name,
      protocol: connection.protocol,
      baseUrl: connection.baseUrl,
      // A key entered now is for the address it is entered at (and the command stores that); the stored one keeps its own.
      keyOrigins: input.key === undefined ? [...connection.keyOrigins] : [originOf(connection.baseUrl)],
      key,
      connectionId: connection.id,
      siteModel: null,
      listing,
    },
    (deps.now ?? Date.now)(),
  );
  if (input.key !== undefined && input.ask !== undefined) {
    const tried = await tryModel(deps, trial, input.ask);
    if (isRefusal(tried)) {
      trials.delete(trial.id);
      return tried;
    }
  }
  return trial;
}

/** A site model as it is, to give a job to it: the call it would make now (its key read now), its one model to try. */
export async function siteModelTrial(deps: TrialDeps, operatorId: string, site: SiteModel): Promise<Trial | TrialRefusal> {
  const key = deps.keys.siteKey(site.keySlot ?? `chat_models:${site.apiKeyEnv ?? ""}`)?.trim() ?? "";
  if (key === "") return { error: "no_key" };
  return keep(
    { operatorId, kind: "siteModel", vendor: "", name: site.label, protocol: site.protocol, baseUrl: site.baseUrl, keyOrigins: siteKeyOrigins(site), key, connectionId: null, siteModel: site.id, listing: [site.model] },
    (deps.now ?? Date.now)(),
  );
}

/** A tiny picture (8×8, one plain colour) for a model said to see: the trial asks what colour it is. */
const RED_PNG = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII=", "base64"));
const OK_TOOL = { name: "ok", description: "Call this to say the test worked.", parameters: { type: "object", properties: {}, additionalProperties: false } };

/** One call of a trial's model; the events read to the end. Throws the gateway's `ModelError`. */
async function call(deps: TrialDeps, trial: Trial, model: string, parts: ModelCall["messages"][number]["parts"], tools: boolean): Promise<{ text: boolean; tool: boolean; said: string }> {
  const { reasoning, allowed, offByEffort } = providerAbilities({ name: model }, trial.protocol);
  const level: ReasoningLevel = callLevel(allowed, "none");
  let text = false;
  let tool = false;
  let said = "";
  for await (const e of deps.models.stream({
    protocol: trial.protocol,
    baseUrl: trial.baseUrl,
    apiKey: trial.key,
    keyOrigins: trial.keyOrigins,
    model,
    system: "",
    messages: [{ role: "user", parts }],
    reasoning: level,
    maxOutputTokens: TRIAL_OUTPUT_TOKENS,
    thinkingSwitch: reasoning,
    offByEffort: reasoning && offByEffort,
    thinks: reasoning,
    ...(tools ? { tools: [OK_TOOL] } : {}),
    signal: AbortSignal.timeout(TRIAL_CALL_MS),
  })) {
    if (e.type === "text" && e.delta.trim() !== "") text = true;
    if (e.type === "text" && said.length < 200) said += e.delta;
    if (e.type === "tool_call" && e.call.name === OK_TOOL.name) tool = true;
    if (e.type === "finish") break;
  }
  return { text, tool, said };
}

/**
 * One model of `trial`: one sentence with the one tool `ok` it is asked to call — it answered, and whether it called it — and, when the
 * catalogue (or the site model) says it sees, one picture: whether it described it. Kept on the trial; a refusal is the page's word.
 */
export async function tryModel(deps: TrialDeps, trial: Trial, model: string, o: { vision?: boolean } = {}): Promise<ModelTried | TrialRefusal> {
  const started = performance.now();
  try {
    const first = await call(deps, trial, model, [{ type: "text", text: "This is a connection test. Call the tool named ok now." }], true);
    if (!first.text && !first.tool) return { error: "nothing_answers" };
    const sees = o.vision ?? modelHints(model).vision;
    let vision: boolean | null = null;
    if (sees) {
      const seen = await call(deps, trial, model, [{ type: "image", mime: "image/png", data: RED_PNG }, { type: "text", text: "What colour is this picture? One word." }], false).catch(() => ({ text: false, tool: false, said: "" }));
      // It saw the picture only when it named its colour (the picture is red): any other text is no proof of sight.
      vision = /red|红/i.test(seen.said);
    }
    const tried: ModelTried = { answered: true, tools: first.tool, vision, latencyMs: Math.max(0, Math.round(performance.now() - started)) };
    trial.tried.set(model, tried);
    return tried;
  } catch (err) {
    if (err instanceof ModelError) {
      if (err.code === "thinking_exhausted") {
        // It spent its few tokens thinking: it answers (as the people's test takes it), the tool unknown — offered, as people's are.
        const tried: ModelTried = { answered: true, tools: false, vision: null, latencyMs: Math.max(0, Math.round(performance.now() - started)) };
        trial.tried.set(model, tried);
        return tried;
      }
      if (err.code === "model_refused") return { error: "model_refused" };
      if (err.code === "provider_unpaid") return { error: "unpaid" };
      if (err.upstreamStatus === 401 || err.upstreamStatus === 403) return { error: "key_refused" };
    }
    return { error: "unreachable" };
  }
}

/** What the page is told of a trial: never its key. */
export function trialView(trial: Trial): { id: string; vendor: string; name: string; host: string; models: string[]; expiresAt: string } {
  return { id: trial.id, vendor: trial.vendor, name: trial.name, host: new URL(trial.baseUrl).host, models: trial.listing, expiresAt: new Date(trial.at + TRIAL_MS).toISOString() };
}

/** No price in the first snapshot means we cannot yet tell an unlisted model from a priced one. */
export const pricesKnown = (): boolean => catalogue().models.some((m) => m.cost !== undefined);
export { officialPrice as priceOf, priceUnclear } from "./providers/hints.ts";

export { isRefusal };
