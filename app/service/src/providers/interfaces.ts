import { PROTOCOLS, type Protocol } from "../config.ts";
import { DEFAULT_VERSION, namesVersion, type RootAddress } from "./base-url.ts";
import { makerFamily, modelFamily, type ModelFamily } from "./hints.ts";

/**
 * One provider, several interfaces (docs/design/2026-12-04-provider-endpoints.md §2, §3): the pure rules every other
 * part uses — what each interface's address is, which interface a model is called through, and where a saved key may
 * be sent. Nothing here reads the database, the network or the clock, and nothing here logs.
 *
 * `rootUrl` lives beside `providerBaseUrl` in base-url.ts, with which it shares the version rule; it is re-exported
 * here so that all of §2 and §3 is imported from one place.
 */
export { rootUrl, type RootAddress } from "./base-url.ts";
export type { Protocol };

/** A set of interfaces, as it is stored or answered; in `ENDPOINT_ORDER` when it comes from here. */
export type ProtocolSet = readonly Protocol[];

/** Every interface there is, in the order they are walked, listed and shown. */
export const ENDPOINT_ORDER = ["openai_chat", "openai_responses", "anthropic", "gemini"] as const satisfies readonly Protocol[];

/** Whether `value` names an interface. */
export function isProtocol(value: unknown): value is Protocol {
  return typeof value === "string" && (PROTOCOLS as readonly string[]).includes(value);
}

/** The interfaces among `values`, each once, in `ENDPOINT_ORDER`; anything that is not one is left out, and so is a `values` that is no list. */
export function protocolSet(values: unknown): Protocol[] {
  if (values === null || typeof values !== "object" || typeof (values as Iterable<unknown>)[Symbol.iterator] !== "function") return [];
  const present = new Set<Protocol>();
  for (const value of values as Iterable<unknown>) if (isProtocol(value)) present.add(value);
  return ENDPOINT_ORDER.filter((protocol) => present.has(protocol));
}

// --- what is stored ---------------------------------------------------------------------------------------------

/**
 * Where a model's name was listed: at `address` by a listing in an interface's own form ("list"), by a sibling listing
 * on the same origin ("sibling", listing-siblings.ts), or by the public catalogue for that host ("catalogue", which
 * declares nothing).
 */
export interface ModelSource {
  /** The address that listed the model: the interface's effective address ("list") or the sibling's listing URL ("sibling"). */
  address: string;
  kind: "list" | "sibling" | "catalogue";
  /** What that listing declared the model is served on (`supported_endpoint_types`, mapped); absent or empty: nothing. */
  declared?: Protocol[];
  /** The listing's `owned_by`, as it was given (absent: it named nobody). */
  ownedBy?: string;
}

/** A model name a provider lists, with every listing it came from (providers/probe.ts `listEntries`). */
export interface ListedEntry {
  name: string;
  sources: ModelSource[];
}

/** One row of `provider_endpoints`: an interface the provider has, and its stored override (null: it follows the main address). */
export interface ProviderEndpoint {
  protocol: Protocol;
  baseUrl: string | null;
}

/** What the rules need of a provider: its main address, and the interfaces it has (1–4 rows). */
export interface ProviderInterfaces {
  baseUrl: string;
  baseAsTyped: boolean;
  endpoints: readonly ProviderEndpoint[];
}

/** What the rules need of a model: its name, the interface chosen for it and by whom, and where it was listed. */
export interface RoutableModel {
  name: string;
  /** The interface stored for the model (null or absent: 自动). */
  interface?: Protocol | null;
  /** Whose choice `interface` is: the owner's, or the migration's pin. Absent: none, whatever `interface` holds. */
  interfaceBy?: "owner" | "migration";
  sources?: readonly ModelSource[] | null;
}

// --- addresses (§2) ---------------------------------------------------------------------------------------------

/**
 * The address an interface has from the main address alone: the main address as it is when it was typed so (`asTyped`)
 * or when a segment of its path names a version; else the main address with the interface's version (`/v1`; `/v1beta`
 * for Gemini). `main` is a stored main address (base-url.ts `rootUrl`).
 */
export function derivedBaseUrl(main: string, asTyped: boolean, protocol: Protocol): string {
  if (asTyped || namesVersion(main)) return main;
  return `${main}/${DEFAULT_VERSION[protocol]}`;
}

/**
 * The address an interface is called at: its stored override, else what the main address derives. An empty override is
 * none (a stored one is a whole address).
 */
export function effectiveBaseUrl(main: string, asTyped: boolean, protocol: Protocol, override?: string | null): string {
  return override ? override : derivedBaseUrl(main, asTyped, protocol);
}

/**
 * The main address an old row gets in the migration (§1), so that the one interface it had derives its old URL byte
 * for byte with no override. `storedUrl` is what `providerBaseUrl(protocol, typed)` stored, or what a row stored
 * before that rule.
 *  - It ends in its protocol's own version and what precedes it names no version: the URL without that version.
 *  - Else a segment of its path names a version: the URL itself — as typed when it ends in `/v1` or `/v1beta`, which
 *    `rootUrl` would take off again were the owner to save the form with the address unchanged.
 *  - Else: the URL itself, as typed.
 */
export function legacyMainAddress(protocol: Protocol, storedUrl: string): RootAddress {
  let path: string;
  try {
    path = new URL(storedUrl).pathname;
  } catch {
    return { url: storedUrl, asTyped: true };
  }
  const version = `/${DEFAULT_VERSION[protocol]}`;
  const without = path.endsWith(version) ? storedUrl.slice(0, -version.length) : null;
  if (without !== null && !namesVersion(without)) return { url: without, asTyped: false };
  if (namesVersion(storedUrl)) return { url: storedUrl, asTyped: /\/(?:v1|v1beta)$/.test(path) };
  return { url: storedUrl, asTyped: true };
}

// --- what a listing declares, and whose model it is (§3, §5) ------------------------------------------------------

/** The values of `supported_endpoint_types` that name one of our interfaces; every other value is ignored. */
const ENDPOINT_TYPES = new Map<string, Protocol>([
  ["openai", "openai_chat"],
  ["openai-response", "openai_responses"],
  ["anthropic", "anthropic"],
  ["gemini", "gemini"],
]);

/**
 * What a listing's raw `supported_endpoint_types` declares, as interfaces in `ENDPOINT_ORDER`: `openai` →
 * `openai_chat`, `openai-response` → `openai_responses`, `anthropic` → `anthropic`, `gemini` → `gemini` (each value
 * trimmed and lower-cased). Anything else — another value, a value that is no text, a field that is no list — is
 * ignored; an empty result is no declaration.
 */
export function mapEndpointTypes(raw: unknown): Protocol[] {
  if (!Array.isArray(raw)) return [];
  return protocolSet(raw.map((value) => (typeof value === "string" ? ENDPOINT_TYPES.get(value.trim().toLowerCase()) : undefined)));
}

/**
 * The model's family: what its listing's `owned_by` says (`anthropic` / `claude` → anthropic; `google` / `gemini` /
 * `vertex` / `vertex-ai` → google; any other name → other; `custom`, `system`, `organization-owner`, `user` and an
 * empty value name nobody), else the lab of the model's entry in the catalogue (hints.ts `modelFamily`, the lookup
 * `modelHints` uses), else undefined (unknown).
 */
export function familyOf(ownedBy: string | null | undefined, name: string): ModelFamily | undefined {
  return makerFamily(ownedBy) ?? modelFamily(name);
}

// --- which interface a model is called through (§3) --------------------------------------------------------------

/** Why a model is called through an interface: it was chosen (the owner's, or the migration's pin), or a rule chose it. */
export type RouteBasis = "owner" | "declared" | "family" | "default";

/** Why a model cannot be called at all: no declared interface is enabled, or none is on an address that listed it. */
export type RouteUnavailable = "interface_off" | "address_changed";

/**
 * The interface a model is called through, or why it cannot be: `{ via, basis }`, or
 * `{ unavailable, declared }` with every interface the model's sources declare.
 */
export type ModelRoute =
  | { via: Protocol; basis: RouteBasis; unavailable?: undefined; declared?: undefined }
  | { via?: undefined; basis?: undefined; unavailable: RouteUnavailable; declared: Protocol[] };

/** Which of several declared interfaces a model prefers, by its family: its maker's own first, then what relays serve most completely. */
const FAMILY_PREFERENCE: Readonly<Record<ModelFamily, readonly Protocol[]>> = {
  anthropic: ["anthropic", "openai_chat", "openai_responses", "gemini"],
  google: ["gemini", "openai_chat", "openai_responses", "anthropic"],
  other: ["openai_chat", "openai_responses", "anthropic", "gemini"],
};

/** The origin of an http(s) URL as the URL parser writes it; null for a text that is no URL, or a scheme no request goes to. */
function originOf(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** An address as it is compared with another: origin and path without trailing slashes; the text itself when it is no URL. */
function addressKey(address: string): string {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return address;
  }
}

/**
 * What the model's sources declare, and which of it this provider serves: `declared` is every interface a "list" or
 * "sibling" source declares (a catalogue source declares nothing), `usable` those of them the provider has AND whose
 * effective address is the address that listed the model — the same address for a "list" source, the same origin for
 * a "sibling" one. Both in `ENDPOINT_ORDER`.
 */
export function declarationsOf(model: RoutableModel, provider: ProviderInterfaces): { declared: Protocol[]; usable: Protocol[] } {
  const declared = new Set<Protocol>();
  const usable = new Set<Protocol>();
  for (const source of model.sources ?? []) {
    if (source.kind === "catalogue") continue;
    for (const protocol of protocolSet(source.declared ?? [])) {
      declared.add(protocol);
      const row = provider.endpoints.find((endpoint) => endpoint.protocol === protocol);
      if (row === undefined) continue;
      const effective = effectiveBaseUrl(provider.baseUrl, provider.baseAsTyped, protocol, row.baseUrl);
      const listedHere = source.kind === "list" ? addressKey(effective) === addressKey(source.address) : originOf(effective) !== null && originOf(effective) === originOf(source.address);
      if (listedHere) usable.add(protocol);
    }
  }
  return { declared: ENDPOINT_ORDER.filter((protocol) => declared.has(protocol)), usable: ENDPOINT_ORDER.filter((protocol) => usable.has(protocol)) };
}

/** The model's family: the first `owned_by` among its sources that names a maker, else the catalogue's. */
function familyOfModel(model: RoutableModel): ModelFamily | undefined {
  const owner = model.sources?.find((source) => makerFamily(source.ownedBy) !== undefined)?.ownedBy;
  return familyOf(owner, model.name);
}

/**
 * Which interface a model is called through on a provider, or why it cannot be. The first rule that applies wins:
 *  1. The interface stored for the model with `interfaceBy: "owner"`, when the provider has it. A migration pin
 *     (`interfaceBy: "migration"`) counts only while it is the provider's only interface: once another is enabled the
 *     model is 自动 again.
 *  2. What the model's sources declare: if it declares anything, the first declared interface the provider has on an
 *     address that listed it, in the family's preference; if it has none of the declared interfaces, `interface_off`;
 *     if it has one but not on an address that listed the model, `address_changed`.
 *  3. The family's own interface (anthropic → Anthropic, google → Gemini, other → OpenAI Chat), only for a model that
 *     declares nothing and only when the provider has it.
 *  4. OpenAI Chat if the provider has it, else the first interface in `ENDPOINT_ORDER`.
 *
 * Throws when the provider has no interface at all: a state the store and the routes refuse.
 */
export function modelRoute(model: RoutableModel, provider: ProviderInterfaces): ModelRoute {
  const has = (protocol: Protocol): boolean => provider.endpoints.some((endpoint) => endpoint.protocol === protocol);
  const pinned = model.interface !== undefined && model.interface !== null && isProtocol(model.interface) ? model.interface : null;
  const chosen = model.interfaceBy === "owner" || (model.interfaceBy === "migration" && provider.endpoints.length === 1);
  if (pinned !== null && chosen && has(pinned)) return { via: pinned, basis: "owner" };

  const family = familyOfModel(model);
  const { declared, usable } = declarationsOf(model, provider);
  if (declared.length > 0) {
    if (usable.length > 0) return { via: FAMILY_PREFERENCE[family ?? "other"].find((protocol) => usable.includes(protocol))!, basis: "declared" };
    return { unavailable: declared.some(has) ? "address_changed" : "interface_off", declared };
  }

  const native = family === "anthropic" ? "anthropic" : family === "google" ? "gemini" : family === "other" ? "openai_chat" : null;
  if (native !== null && has(native)) return { via: native, basis: "family" };
  const first = ENDPOINT_ORDER.find(has);
  if (first === undefined) throw new Error("a provider has at least one interface");
  return { via: first, basis: "default" };
}

// --- where a saved key may be sent (§2, §12) ----------------------------------------------------------------------

/**
 * Whether the saved key may be sent to `url`: its origin is one of `keyOrigins`, the origins the key was entered for
 * (compared as the URL parser writes them). False — and so nothing is sent — for a text that is no URL, a scheme no
 * request goes to, a URL that carries credentials, and an empty set. Every request that carries the saved key passes
 * this on its final URL before it goes through `guardedFetch`.
 */
export function keyMaySend(url: string, keyOrigins: readonly string[]): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (originOf(url) === null || target.username !== "" || target.password !== "") return false;
  return keyOrigins.some((origin) => originOf(origin) === target.origin);
}
