import type { Protocol } from "../config.ts";
import { AppError } from "../errors.ts";
import { catalogueModels } from "./catalogue.ts";
import { makerFamily, modelHints, type ModelFamily } from "./hints.ts";
import { derivedBaseUrl, effectiveBaseUrl, ENDPOINT_ORDER, familyOf, keyMaySend, mapEndpointTypes, protocolSet, type ListedEntry, type ModelSource } from "./interfaces.ts";
import { siblingListingUrls, SIBLING_TABLE, type SiblingTable } from "./listing-siblings.ts";
import { modelName } from "./store.ts";
import { DETAIL_BODY_BYTES, holdsKeyPiece, readHead, upstreamDetail, type UpstreamDetail } from "./upstream-detail.ts";

/**
 * Talking to a provider without generating anything: the connection test, the model list (as names, or as entries with
 * where each was listed) and the detection of the interfaces it serves (docs/design/2026-12-04-provider-endpoints.md
 * §4, §5). Used by the provider routes (`Deps.providerProbe`) and by the model gateway's `listModels`.
 *
 * Every request here carries the key, and every one first passes `keyMaySend` on the URL it is sent to (§2, §12): the
 * key goes only to the origins it was entered for. Then it goes through `fetch` — always a `guardedFetch`: https, no
 * credentials, a plain host, a sane port, a public address pinned for the connection, no redirect followed. Nothing here
 * logs, and nothing an upstream says is kept but the names, `owned_by` and endpoint types of a listing (each without a
 * piece of the key) and, of a failure, its bounded `detail`.
 */

/** What a call to a provider needs. */
export interface ProbeTarget {
  protocol: Protocol;
  baseUrl: string;
  apiKey: string;
  /**
   * The origins the key may be sent to (`providers.key_origins`, §2). Absent: the origin of `baseUrl` alone — the
   * address the key was given with, and the only one a provider of one interface ever had.
   */
  keyOrigins?: readonly string[];
}

/** How `listEntries` reads a list. */
export interface ListingOptions {
  /**
   * When the address's own `/models` is not offered (404, 405, a 200 that is no list): the siblings of
   * listing-siblings.json (same origin, same key, the OpenAI form), then the public catalogue's models for that host.
   * The caller asks for it on an OpenAI-form listing only (§5). Without it: one request, its failure thrown.
   */
  discover?: boolean;
  /** Ends the listing, siblings included, when it aborts (besides the probe's own deadline). */
  signal?: AbortSignal;
  /** Called with the address's own failure when the catalogue answers instead (so the caller may log it). */
  onCatalogue?: (failure: ProviderCallError) => void;
}

/** A main address with its overrides, and the key, as detection needs them (§4). */
export interface DetectTarget {
  /** The main address as stored (base-url.ts `rootUrl`). */
  baseUrl: string;
  baseAsTyped: boolean;
  apiKey: string;
  /** An interface's own address, where one is given (else it is derived from the main address). */
  overrides?: Partial<Record<Protocol, string>>;
  /**
   * The origins the key may be sent to: on edit, the saved `key_origins`. Absent (before saving, with the typed key):
   * the typed origins — the main address's and every effective address's.
   */
  keyOrigins?: readonly string[];
}

/** What detection found for one interface (§10 wire: `detected[]`). */
export type DetectResult = "present" | "not_detected" | "key_refused" | "blocked";
export interface Detected {
  protocol: Protocol;
  result: DetectResult;
  /** The upstream's HTTP status, when a request was answered. Nothing else of the answer is kept. */
  upstreamStatus?: string;
}

/** The calls the provider routes make upstream (`Deps.providerProbe`). */
export interface ProviderProbe {
  /** Resolves when the provider accepts the key; otherwise throws a `ProviderCallError`. */
  test(p: ProbeTarget): Promise<void>;
  /**
   * The model names the provider's list endpoint gives; throws a `ProviderCallError`. With `discover`, when the
   * address's own `/models` is not offered the siblings of listing-siblings.json are tried too (same origin, same key);
   * `onSibling` is called when the names came from one. Without it, one request, as ever.
   */
  listModels(p: ProbeTarget, discover?: { onSibling: () => void }): Promise<string[]>;
  /**
   * The provider's list as entries: each name once, with where it was listed (`ModelSource`: the address itself, a
   * sibling's listing URL, or the catalogue) and what that listing said of it (`declared`, `ownedBy`). Throws a
   * `ProviderCallError`. Optional: a probe without it (a test's stub) is read through `listModels`' names.
   */
  listEntries?(p: ProbeTarget, options?: ListingOptions): Promise<ListedEntry[]>;
  /** Which of the four interfaces the provider serves (§4): one entry per interface, in `ENDPOINT_ORDER`. Never throws. */
  detect?(t: DetectTarget, options?: { signal?: AbortSignal }): Promise<Detected[]>;
}

export type ProviderCallCode = "provider_rejected" | "provider_unavailable" | "address_not_allowed";

/**
 * A failed call to a provider: a code for the owner and, for the log only, the upstream's HTTP status. `detail` is what
 * the upstream said (upstream-detail.ts: bounded, cleaned, never a piece of the key), for the provider's owner on
 * `/test` and `/models/list` only: it is held in a private field, so no log line, error body or serialised copy of the
 * error ever carries it.
 */
export class ProviderCallError extends AppError {
  readonly #detail: UpstreamDetail | undefined;

  constructor(
    code: ProviderCallCode,
    readonly upstreamStatus?: number,
    detail?: UpstreamDetail,
  ) {
    super(code === "address_not_allowed" ? 400 : 502, code);
    this.#detail = detail;
  }

  /** What the upstream said, for its owner's `/test` and `/models/list` answers only (never logged). */
  get detail(): UpstreamDetail | undefined {
    return this.#detail;
  }
}

/** Any failure as a `ProviderCallError`: the guard's refusal keeps its code, anything else is `provider_unavailable`. */
export function toProviderCallError(err: unknown): ProviderCallError {
  if (err instanceof ProviderCallError) return err;
  if (err instanceof AppError && err.code === "address_not_allowed") return new ProviderCallError("address_not_allowed");
  return new ProviderCallError("provider_unavailable");
}

/** Whether an upstream's HTTP status says it refused the key (401, 403): `provider_rejected`, the judgement's `auth`. */
export const keyRefused = (status: number): boolean => status === 401 || status === 403;

/** The guard a probe goes through (`guardedFetch` options): a model list is small, and an upstream that stalls is given up on. */
export const PROBE_GUARD = { maxResponseBytes: 2 * 1024 * 1024, timeoutMs: 15_000 } as const;

/** Every probe request ends within this long, whatever the upstream does. */
const PROBE_DEADLINE_MS = 30_000;
/** A detection — its listing, the siblings and the four requests together — ends within this long (§4). */
export const DETECT_DEADLINE_MS = 20_000;
/** How many entries of a list are read at most (as the routes' `MAX_LISTED_NAMES`). */
export const MAX_LISTING_ENTRIES = 1_000;
/** An `owned_by` longer than this is not kept (the makers' names it is read for are a few characters). */
export const MAX_OWNED_BY_CHARS = 100;
const ANTHROPIC_VERSION = "2023-06-01";

/** The protocol's way of presenting the key. */
function keyHeaders(p: Pick<ProbeTarget, "protocol" | "apiKey">): Record<string, string> {
  if (p.protocol === "anthropic") return { "x-api-key": p.apiKey, "anthropic-version": ANTHROPIC_VERSION };
  if (p.protocol === "gemini") return { "x-goog-api-key": p.apiKey };
  return { authorization: `Bearer ${p.apiKey}` };
}

/** The names in a model list: `data[].id` (OpenAI, Anthropic) or `models[].name` without `models/` (Gemini). */
function namesIn(protocol: Protocol, json: unknown): unknown[] {
  const field = protocol === "gemini" ? "models" : "data";
  const list = (json as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(list)) return [];
  return list.map((entry) => {
    const value = (entry as Record<string, unknown> | null)?.[protocol === "gemini" ? "name" : "id"];
    return protocol === "gemini" && typeof value === "string" ? value.replace(/^models\//, "") : value;
  });
}

/** Whether a failed answer says "no model list here" (404, 405) or gave something that is not one (a 200 that did not parse). */
const notOffered = (err: ProviderCallError): boolean =>
  err.code === "provider_unavailable" && (err.upstreamStatus === 404 || err.upstreamStatus === 405 || err.upstreamStatus === 200);

/** Whether a parsed answer has a model list at all (an empty one is a list). */
function hasList(protocol: Protocol, json: unknown): boolean {
  return Array.isArray((json as Record<string, unknown> | null)?.[protocol === "gemini" ? "models" : "data"]);
}

/** The origin of `address` as the URL parser writes it, in a list (empty for a text that is no URL). */
function originsOf(...addresses: string[]): string[] {
  const out = new Set<string>();
  for (const address of addresses) {
    try {
      out.add(new URL(address).origin);
    } catch {
      // no URL: no origin, so nothing may be sent there
    }
  }
  return [...out];
}

/** The origins `p`'s key may go to: its own, else the origin of its address. */
const keyOriginsOf = (p: ProbeTarget): readonly string[] => p.keyOrigins ?? originsOf(p.baseUrl);

/** `signal` and the caller's, as one: whichever aborts first. */
const either = (signal: AbortSignal, caller: AbortSignal | undefined): AbortSignal => (caller === undefined ? signal : AbortSignal.any([signal, caller]));

/** A listing that answered: its parsed JSON, the form it is in, where it was read, and as what. */
interface Listing {
  json: unknown;
  form: Protocol;
  address: string;
  kind: "list" | "sibling";
}

/**
 * The entries of a listing (§5): of its first `MAX_LISTING_ENTRIES` items, each whose raw id (Gemini: `name`) is text
 * holding no piece of the key, normalised (Gemini's `models/` taken off, then `modelName`: trimmed, one line, at most 100
 * characters) and holding none after that either. Each name once, in the listing's order; a name listed twice keeps its
 * first `owned_by` and the declarations of both. Of an item, only `owned_by` (kept as given, when it is text of at most
 * `MAX_OWNED_BY_CHARS` that holds no piece of the key) and `supported_endpoint_types` (each value that holds a piece of
 * the key dropped, then `mapEndpointTypes`) are read; anything else in it (prices, display names, modalities) is not.
 */
function entriesOf(listing: Listing, apiKey: string): ListedEntry[] {
  const gemini = listing.form === "gemini";
  const items = (listing.json as Record<string, unknown> | null)?.[gemini ? "models" : "data"];
  if (!Array.isArray(items)) return [];
  const byName = new Map<string, { declared: Set<Protocol>; ownedBy?: string }>();
  for (const item of items.slice(0, MAX_LISTING_ENTRIES)) {
    if (item === null || typeof item !== "object") continue;
    const fields = item as Record<string, unknown>;
    const raw = fields[gemini ? "name" : "id"];
    if (typeof raw !== "string" || holdsKeyPiece(raw, apiKey)) continue;
    const parsed = modelName.safeParse(gemini ? raw.replace(/^models\//, "") : raw);
    if (!parsed.success || holdsKeyPiece(parsed.data, apiKey)) continue;
    const owner = fields.owned_by;
    const ownedBy = typeof owner === "string" && owner !== "" && owner.length <= MAX_OWNED_BY_CHARS && !holdsKeyPiece(owner, apiKey) ? owner : undefined;
    const types = fields.supported_endpoint_types;
    const declared = mapEndpointTypes(Array.isArray(types) ? types.filter((value) => !(typeof value === "string" && holdsKeyPiece(value, apiKey))) : types);
    const held = byName.get(parsed.data);
    if (held === undefined) {
      byName.set(parsed.data, { declared: new Set(declared), ...(ownedBy === undefined ? {} : { ownedBy }) });
    } else {
      for (const protocol of declared) held.declared.add(protocol);
      held.ownedBy ??= ownedBy;
    }
  }
  return [...byName].map(([name, { declared, ownedBy }]) => {
    const set = protocolSet(declared);
    const source: ModelSource = { address: listing.address, kind: listing.kind, ...(set.length > 0 ? { declared: set } : {}), ...(ownedBy === undefined ? {} : { ownedBy }) };
    return { name, sources: [source] };
  });
}

/** The catalogue's models for `address`'s host as entries, each with one catalogue source at `address` (declaring nothing). */
function catalogueEntries(names: readonly string[], address: string, apiKey: string): ListedEntry[] {
  const seen = new Set<string>();
  for (const raw of names.slice(0, MAX_LISTING_ENTRIES)) {
    const parsed = modelName.safeParse(raw);
    if (parsed.success && !holdsKeyPiece(parsed.data, apiKey)) seen.add(parsed.data);
  }
  return [...seen].map((name) => ({ name, sources: [{ address, kind: "catalogue" as const }] }));
}

// --- detection (§4) -------------------------------------------------------------------------------------------------

/**
 * Each interface's one probe: the path under its effective address, the body (non-streaming, one or a few output
 * tokens), and the only 200 answer that counts as present.
 */
const PROBES: Readonly<Record<Protocol, { path: (model: string) => string; body: (model: string) => unknown; present: (json: Record<string, unknown>) => boolean }>> = {
  openai_chat: {
    path: () => "/chat/completions",
    body: (model) => ({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
    present: (json) => Array.isArray(json.choices),
  },
  openai_responses: {
    path: () => "/responses",
    body: (model) => ({ model, input: "hi", max_output_tokens: 16, store: false }),
    present: (json) => json.object === "response",
  },
  anthropic: {
    path: () => "/messages",
    body: (model) => ({ model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
    present: (json) => json.type === "message",
  },
  gemini: {
    // The id is one path segment, whatever it holds (`/`, `:`, `?`, `#`, spaces).
    path: (model) => `/models/${encodeURIComponent(model)}:generateContent`,
    body: () => ({ contents: [{ parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } }),
    present: (json) => Array.isArray(json.candidates),
  },
};

/** The interfaces a family's models are natively served on: Chat and Responses for an OpenAI or other model. */
const NATIVE: Readonly<Record<ModelFamily, readonly Protocol[]>> = {
  anthropic: ["anthropic"],
  google: ["gemini"],
  other: ["openai_chat", "openai_responses"],
};

/** Everything an entry's sources declare, in `ENDPOINT_ORDER`. */
const declaredBy = (entry: ListedEntry): Protocol[] => protocolSet(entry.sources.flatMap((source) => source.declared ?? []));

/** An entry's family: the maker its sources' `owned_by` name, when they name one and the same; else the catalogue's. */
function familyOfEntry(entry: ListedEntry): ModelFamily | undefined {
  const named = new Set(entry.sources.map((source) => makerFamily(source.ownedBy)).filter((family) => family !== undefined));
  return named.size === 1 ? [...named][0] : familyOf(undefined, entry.name);
}

/**
 * The model detection asks on `protocol` (§4): among the entries that chat (as far as their hints tell), one that
 * declares `protocol`; else, among those that declare nothing, one whose family's native interface it is. Of those,
 * the first whose hints say it does not reason, else the first. None: undefined, and the interface gets no request.
 */
export function probeModel(entries: readonly ListedEntry[], protocol: Protocol): string | undefined {
  const chatting = entries.filter((entry) => modelHints(entry.name).chat);
  const declaring = chatting.filter((entry) => declaredBy(entry).includes(protocol));
  const pool =
    declaring.length > 0
      ? declaring
      : chatting.filter((entry) => {
          const family = declaredBy(entry).length === 0 ? familyOfEntry(entry) : undefined;
          return family !== undefined && NATIVE[family].includes(protocol);
        });
  return (pool.find((entry) => !modelHints(entry.name).reasoning) ?? pool[0])?.name;
}

/**
 * The default probe: one authenticated `GET {baseUrl}/models` in the protocol's own headers, through `fetch`
 * (always a `guardedFetch`). 401/403 → `provider_rejected`; anything but a 200 with JSON → `provider_unavailable`;
 * the guard's refusal → `address_not_allowed`. Of a failed answer, the first `DETAIL_BODY_BYTES` are read for the
 * error's `detail` (`upstreamDetail`: bounded, cleaned, dropped when it holds a piece of the key) and nothing else kept;
 * of a good one, only the parsed names.
 *
 * Discovery (`listModels` with `discover`): when that listing is not offered (404, 405, or a 200 with no list in it), up
 * to `MAX_SIBLING_REQUESTS` sibling listings (`siblingListingUrls`, from `siblings`) are asked, in the OpenAI form
 * (`Authorization: Bearer`), all within the one `PROBE_DEADLINE_MS`. The first that gives a non-empty list wins. A sibling
 * that refuses the key stops further tries but is never reported as a refused key (a guessed path says nothing about it);
 * any other failure of a sibling is skipped; when none lists, the base's own failure is what is thrown. A 200 that is no
 * usable list (HTML, JSON without a list) counts as failed with status 200 and its words, in every form. A caller's
 * `signal` (`listEntries`) ends it too.
 *
 * `listEntries` reads the same requests as `listModels` into entries (`entriesOf`); with `discover`, when no sibling
 * lists either and the base's own failure says "no list here", the public catalogue's models for the host answer
 * instead (`catalogueModels`), as the routes' listing does.
 *
 * `detect` (§4): one listing at the derived OpenAI Chat address, with discovery; a probe model per interface
 * (`probeModel`); then one request per interface that has one, all at once, to its effective address — every one of
 * them, the listing and the siblings within the one `detectDeadlineMs` (and the caller's signal).
 *
 * Before every request, its URL passes `keyMaySend` against the target's key origins; a refusal is
 * `address_not_allowed` (detection: `blocked`) and nothing is sent.
 */
export function createProviderProbe(
  fetch: typeof globalThis.fetch,
  siblings: SiblingTable = SIBLING_TABLE,
  deadlineMs: number = PROBE_DEADLINE_MS,
  detectDeadlineMs: number = DETECT_DEADLINE_MS,
): Required<ProviderProbe> {
  /** The failure for an upstream answer of `status` whose body was `body`. */
  const failed = (p: ProbeTarget, status: number, body: string | null) =>
    new ProviderCallError(keyRefused(status) ? "provider_rejected" : "provider_unavailable", status, upstreamDetail(status, body, p.apiKey));

  /** `fetch`, once `url` passes `keyMaySend`: else `address_not_allowed`, and nothing is sent. */
  function send(url: string, keyOrigins: readonly string[], init: RequestInit): Promise<Response> {
    if (!keyMaySend(url, keyOrigins)) return Promise.reject(new ProviderCallError("address_not_allowed"));
    return fetch(url, init);
  }

  /** One authenticated GET of `url`: the parsed JSON of a 200, else a thrown `ProviderCallError`. */
  async function get(p: ProbeTarget, url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    let res: Response;
    try {
      res = await send(url, keyOriginsOf(p), { method: "GET", headers: { accept: "application/json", ...headers }, signal });
    } catch (err) {
      throw toProviderCallError(err);
    }
    if (res.status !== 200) throw failed(p, res.status, await readHead(res));
    let text: string;
    try {
      text = await res.text();
    } catch {
      // Cut off, stalled or too long: not an answer that said "no list", so no status.
      throw new ProviderCallError("provider_unavailable");
    }
    try {
      return JSON.parse(text);
    } catch {
      throw failed(p, res.status, text.slice(0, DETAIL_BODY_BYTES));
    }
  }
  const own = (p: ProbeTarget, signal = AbortSignal.timeout(deadlineMs)) => get(p, `${p.baseUrl}/models`, keyHeaders(p), signal);

  /** The names of a listing (strings only, as they came). */
  const namesOf = (listing: Listing): string[] => namesIn(listing.form, listing.json).filter((n): n is string => typeof n === "string");

  /** The address's own list, else (with `discover`) the first sibling's that names a model; else the address's failure, thrown. */
  async function listing(p: ProbeTarget, discover: boolean, signal: AbortSignal): Promise<Listing> {
    let first: ProviderCallError;
    try {
      const json = await own(p, signal);
      if (!discover || hasList(p.protocol, json)) return { json, form: p.protocol, address: p.baseUrl, kind: "list" };
      // A 200 that is no list is "not offered" in every form (JSON without a list as HTML): the same failure, with its words.
      first = failed(p, 200, JSON.stringify(json).slice(0, DETAIL_BODY_BYTES));
    } catch (err) {
      first = toProviderCallError(err);
      if (!discover || !notOffered(first)) throw first;
    }
    for (const url of siblingListingUrls(p.baseUrl, siblings)) {
      try {
        const sibling: Listing = { json: await get(p, url, { authorization: `Bearer ${p.apiKey}` }, signal), form: "openai_chat", address: url, kind: "sibling" };
        if (namesOf(sibling).length > 0) return sibling;
      } catch (err) {
        const failure = toProviderCallError(err);
        if (failure.code === "address_not_allowed") throw failure;
        // A guessed path that refuses the key says nothing about the key: no more tries, and the answer stays the base's own.
        if (failure.code === "provider_rejected") break;
      }
    }
    throw first;
  }

  async function listEntries(p: ProbeTarget, options: ListingOptions = {}): Promise<ListedEntry[]> {
    const discover = options.discover === true;
    let found: Listing;
    try {
      found = await listing(p, discover, either(AbortSignal.timeout(deadlineMs), options.signal));
    } catch (err) {
      const failure = toProviderCallError(err);
      const known = discover && notOffered(failure) ? catalogueModels(p.baseUrl) : null;
      if (known === null) throw failure;
      options.onCatalogue?.(failure);
      return catalogueEntries(known, p.baseUrl, p.apiKey);
    }
    return entriesOf(found, p.apiKey);
  }

  /** One interface's probe (§4) of `model` at `address`: what its answer says, and nothing else of it. */
  async function probe(protocol: Protocol, address: string, model: string, t: DetectTarget, keyOrigins: readonly string[], signal: AbortSignal): Promise<Detected> {
    const spec = PROBES[protocol];
    let res: Response;
    try {
      res = await send(`${address}${spec.path(model)}`, keyOrigins, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json", ...keyHeaders({ protocol, apiKey: t.apiKey }) },
        body: JSON.stringify(spec.body(model)),
        signal,
      });
    } catch (err) {
      return { protocol, result: toProviderCallError(err).code === "address_not_allowed" ? "blocked" : "not_detected" };
    }
    const upstreamStatus = String(res.status);
    if (res.status !== 200) {
      void res.body?.cancel().catch(() => {});
      return { protocol, result: keyRefused(res.status) ? "key_refused" : "not_detected", upstreamStatus };
    }
    let json: unknown;
    try {
      json = JSON.parse(await res.text());
    } catch {
      return { protocol, result: "not_detected", upstreamStatus };
    }
    const present = json !== null && typeof json === "object" && !Array.isArray(json) && spec.present(json as Record<string, unknown>);
    return { protocol, result: present ? "present" : "not_detected", upstreamStatus };
  }

  return {
    async test(p) {
      await own(p);
    },
    async listModels(p, discover) {
      const found = await listing(p, discover !== undefined, AbortSignal.timeout(deadlineMs));
      if (found.kind === "sibling") discover?.onSibling(); // (always set here: without it there is no sibling)
      return namesOf(found);
    },
    listEntries,
    async detect(t, options = {}) {
      const signal = either(AbortSignal.timeout(detectDeadlineMs), options.signal);
      const addresses = ENDPOINT_ORDER.map((protocol) => [protocol, effectiveBaseUrl(t.baseUrl, t.baseAsTyped, protocol, t.overrides?.[protocol] ?? null)] as const);
      const keyOrigins = t.keyOrigins ?? originsOf(t.baseUrl, ...addresses.map(([, address]) => address));
      let entries: ListedEntry[] = [];
      try {
        entries = await listEntries({ protocol: "openai_chat", baseUrl: derivedBaseUrl(t.baseUrl, t.baseAsTyped, "openai_chat"), apiKey: t.apiKey, keyOrigins }, { discover: true, signal });
      } catch {
        // No list: no candidate anywhere, so no interface gets a request.
      }
      return Promise.all(
        addresses.map(([protocol, address]): Promise<Detected> | Detected => {
          // Known without sending anything: the key may not go there at all.
          if (!keyMaySend(address, keyOrigins)) return { protocol, result: "blocked" };
          const model = probeModel(entries, protocol);
          if (model === undefined) return { protocol, result: "not_detected" };
          return probe(protocol, address, model, t, keyOrigins, signal);
        }),
      );
    },
  };
}
