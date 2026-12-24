import type { Protocol } from "../config.ts";
import { AppError } from "../errors.ts";
import { isRecord } from "../record.ts";
import { catalogueModels } from "./catalogue.ts";
import { GuardGaveUp } from "./guard.ts";
import { modelHints, type ModelFamily } from "./hints.ts";
import { effectiveBaseUrl, ENDPOINT_ORDER, familyOf, keyMaySend, mapEndpointTypes, protocolSet, type ListedEntry, type ModelSource } from "./interfaces.ts";
import { siblingListingUrls, SIBLING_TABLE, type SiblingTable } from "./listing-siblings.ts";
import { modelName } from "./store.ts";
import { DETAIL_BODY_BYTES, keyPieceMatcher, readHead, upstreamDetail, type UpstreamDetail } from "./upstream-detail.ts";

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
   * For an OpenAI-form listing only (§5: Chat, Responses); on an Anthropic or Gemini address it is ignored. Without it:
   * one request, its failure thrown (a 200 with no list in it too).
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
  /** From the owner's saved row only. The form can change the address to try, never supply a model to this probe. */
  saved?: ReadonlyArray<{ name: string; via: Protocol | undefined }>;
  /**
   * The origins the key may be sent to, always said: a saved key's, its saved `key_origins` (on edit); `"typed"`, a key typed now
   * (before saving, or a new key on edit): the typed origins — the main address's and every effective address's. So a saved key
   * is never sent to an origin only because it was typed.
   */
  keyOrigins: readonly string[] | "typed";
}

/** How `detect` is run. */
export interface DetectOptions {
  /** Ends it, besides its own `DETECT_DEADLINE_MS`. */
  signal?: AbortSignal;
  /**
   * Called when the listing gave no list (and so no interface had a candidate): its failure — the code, the upstream's
   * status when there was an answer, the owner-only `detail` — and the address it happened at (the derived Chat address, or
   * the sibling listing that refused). What it throws is not the detection's: it is ignored.
   */
  onListingFailure?: (failure: ProviderCallError, address: string) => void;
}

/** What detection found for one interface (§10 wire: `detected[]`). */
export type DetectResult = "present" | "failed" | "not_detected" | "key_refused" | "unpaid" | "blocked";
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
  detect?(t: DetectTarget, options?: DetectOptions): Promise<Detected[]>;
}

export type ProviderCallCode = "provider_rejected" | "provider_unpaid" | "provider_unavailable" | "address_not_allowed";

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

/**
 * A 200 whose JSON holds no list (`listEntries`' strict reading), told apart from a 200 that is no JSON (HTML), which is a
 * plain `ProviderCallError`: refresh reads this one as the empty list it always answered (listing-reads.ts `noListIsEmpty`).
 */
export class NoListInAnswer extends ProviderCallError {}

/** Any failure as a `ProviderCallError`: the guard's refusal keeps its code, anything else is `provider_unavailable`. */
export function toProviderCallError(err: unknown): ProviderCallError {
  if (err instanceof ProviderCallError) return err;
  if (err instanceof AppError && err.code === "address_not_allowed") return new ProviderCallError("address_not_allowed");
  return new ProviderCallError("provider_unavailable");
}

/** Whether an upstream's HTTP status says it refused the key (401, 403): `provider_rejected`, the judgement's `auth`. */
export const keyRefused = (status: number): boolean => status === 401 || status === 403;

/**
 * What an answer says when the account has no money left, not that calls come too fast or that the key is refused (read 2026-12-23): on
 * a 429, OpenAI's `insufficient_quota` and `credit_balance_exhausted` (developers.openai.com/api/docs/guides/error-codes) and Kimi's
 * `exceeded_current_quota_error` (platform.kimi.ai/docs/api/errors); on a 403, a One API / New API relay's `insufficient_user_quota`
 * and `pre_consume_token_quota_failed` (their source; the words beside them are Chinese whoever asks, so only the code is read).
 * DeepSeek, Anthropic and OpenRouter answer 402.
 */
const OUT_OF_MONEY: ReadonlySet<unknown> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "exceeded_current_quota_error",
  "insufficient_user_quota",
  "pre_consume_token_quota_failed",
]);

/** The statuses an empty account shares with something else: the body is read before the status is believed. */
const bodyDecides = (status: number): boolean => keyRefused(status) || status === 429;

/** Whether the error an answer is about (its `error`, else itself) says so: not one it only mentions, as a relay may of an earlier try. */
function saysOutOfMoney(body: string | null | undefined): boolean {
  let json: unknown;
  try {
    json = JSON.parse(body ?? "");
  } catch {
    return false;
  }
  if (!isRecord(json)) return false;
  const error = isRecord(json.error) ? json.error : json;
  return OUT_OF_MONEY.has(error.type) || OUT_OF_MONEY.has(error.code);
}

/**
 * The code of an upstream's error status, with its body when there is one: an account without money, a refused key, or neither. The body
 * is asked first: an empty account told as a refused key sends its owner to a key that is fine, and offers no 重试 after a top-up.
 */
export const failureOf = (status: number, body: string | null | undefined): "provider_rejected" | "provider_unpaid" | "provider_unavailable" =>
  status === 402 || (bodyDecides(status) && saysOutOfMoney(body)) ? "provider_unpaid" : keyRefused(status) ? "provider_rejected" : "provider_unavailable";

/** The guard a probe goes through (`guardedFetch` options): a model list is small, and an upstream that stalls is given up on. */
export const PROBE_GUARD = { maxResponseBytes: 2 * 1024 * 1024, timeoutMs: 15_000 } as const;

/** Every probe request ends within this long, whatever the upstream does. */
const PROBE_DEADLINE_MS = 30_000;
/** A detection — its listing, the siblings and the four requests together — ends within this long (§4). */
export const DETECT_DEADLINE_MS = 20_000;
/** How long a detection request that found no free slot of the guard waits before asking again (within the deadline). */
const BUSY_RETRY_MS = 50;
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

/**
 * The names in a model list: `data[].id` (OpenAI, Anthropic) or `models[].name` without `models/` (Gemini), each one
 * whose raw value is text holding no piece of `apiKey` (checked before `models/` comes off, §5), as it came otherwise.
 */
function namesIn(protocol: Protocol, json: unknown, apiKey: string): string[] {
  const field = protocol === "gemini" ? "models" : "data";
  const list = (json as Record<string, unknown> | null)?.[field];
  if (!Array.isArray(list)) return [];
  const holdsKey = keyPieceMatcher(apiKey);
  return list.flatMap((entry) => {
    const value = (entry as Record<string, unknown> | null)?.[protocol === "gemini" ? "name" : "id"];
    if (typeof value !== "string" || holdsKey(value)) return [];
    return [protocol === "gemini" ? value.replace(/^models\//, "") : value];
  });
}

/** A UTF-16 surrogate without its other half: text PostgreSQL's `jsonb` refuses (as it refuses NUL). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * An item's `owned_by` as kept: text that is not empty, holds no NUL and no lone surrogate (so it can be stored) and no
 * piece of the key (checked on the whole raw value). Longer than `MAX_OWNED_BY_CHARS`: its first `MAX_OWNED_BY_CHARS`
 * characters (one fewer when that would split a pair), which names the same family (`makerFamily`: every maker name it
 * reads is far shorter, so a long owner is "other" either way). Else undefined.
 */
function ownerOf(value: unknown, holdsKey: (text: string) => boolean): string | undefined {
  if (typeof value !== "string" || value === "" || value.includes("\u0000") || LONE_SURROGATE.test(value) || holdsKey(value)) return undefined;
  if (value.length <= MAX_OWNED_BY_CHARS) return value;
  const cut = value.slice(0, MAX_OWNED_BY_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/** Whether a failed answer says "no model list here" (404, 405) or gave something that is not one (a 200 that did not parse). */
export const notOffered = (err: ProviderCallError): boolean =>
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

/**
 * A deadline `ms` from now: its signal aborts then (a `TimeoutError`, as `AbortSignal.timeout`'s), by a timer of its own that
 * `done` clears — one clock for everything a detection does, which a test's fake clock moves as it moves `pause`.
 */
function deadline(ms: number): { signal: AbortSignal; done: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("The detection's deadline passed", "TimeoutError")), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/** Resolves after `ms`, or as soon as `signal` aborts or `early` (when given) resolves. */
function pause(ms: number, signal: AbortSignal, early: Promise<void> | null = null): Promise<void> {
  return new Promise((resolve) => {
    let over = false;
    const done = () => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    void early?.then(done);
  });
}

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
 * first `owned_by` and the declarations of both. Of an item, only `owned_by` (`ownerOf`) and `supported_endpoint_types`
 * (each value that holds a piece of the key dropped, then `mapEndpointTypes`) are read; anything else in it (prices,
 * display names, modalities) is not.
 */
function entriesOf(listing: Listing, apiKey: string): ListedEntry[] {
  const gemini = listing.form === "gemini";
  const items = (listing.json as Record<string, unknown> | null)?.[gemini ? "models" : "data"];
  if (!Array.isArray(items)) return [];
  const byName = new Map<string, { declared: Set<Protocol>; ownedBy?: string }>();
  // The key's pieces found once for the whole listing (an id, an owner and each endpoint type of up to a thousand items).
  const holdsKey = keyPieceMatcher(apiKey);
  for (const item of items.slice(0, MAX_LISTING_ENTRIES)) {
    if (item === null || typeof item !== "object") continue;
    const fields = item as Record<string, unknown>;
    const raw = fields[gemini ? "name" : "id"];
    if (typeof raw !== "string" || holdsKey(raw)) continue;
    const parsed = modelName.safeParse(gemini ? raw.replace(/^models\//, "") : raw);
    if (!parsed.success || holdsKey(parsed.data)) continue;
    const ownedBy = ownerOf(fields.owned_by, holdsKey);
    const types = fields.supported_endpoint_types;
    const declared = mapEndpointTypes(Array.isArray(types) ? types.filter((value) => !(typeof value === "string" && holdsKey(value))) : types);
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
  const holdsKey = keyPieceMatcher(apiKey);
  for (const raw of names.slice(0, MAX_LISTING_ENTRIES)) {
    const parsed = modelName.safeParse(raw);
    if (parsed.success && !holdsKey(parsed.data)) seen.add(parsed.data);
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

/**
 * The model detection asks on `protocol` (§4): one already routed there, then the listing's candidates below.
 * Without any of those the provider's first saved model is still worth a try, whatever its maker. On a new
 * relay the only evidence may be a listing with no declarations at all: try a chat model from it even when
 * the family points elsewhere. As above, prefer one that can answer in the probe's few tokens.
 * - one that declares `protocol`, whatever its name says — the provider's own word that it is served there, so what its name
 *   says only orders them: the first that chats by its hints and does not reason, else the first that does not reason (the
 *   probe's one or few output tokens suit a model that does not think first), else the first that chats, else the first;
 * - else one whose family's native interface it is, whatever else it declares, among those that chat: by their hints, or
 *   declared on some interface by the provider (a name the hints read as no chat model — an alias with "audio" in it — that
 *   the provider serves for generating); an embedding model nobody declares is never asked to chat on a guess. The first that
 *   chats by its hints and does not reason, else the first that chats by its hints, else the first.
 * None: undefined, and the interface gets no request.
 */
export function probeModel(entries: readonly ListedEntry[], protocol: Protocol, saved: DetectTarget["saved"] = []): string | undefined {
  // A relay can expose Messages for DeepSeek alone. The model actually routed there says more about what
  // to try than its maker. Keep the listing's preferences on a new provider, which has no saved models.
  const routed = saved.find((m) => m.via === protocol);
  if (routed) return routed.name;
  const hinted = (list: readonly ListedEntry[]) => list.map((entry) => ({ name: entry.name, hints: modelHints(entry.name) }));
  const declaring = hinted(entries.filter((entry) => declaredBy(entry).includes(protocol)));
  if (declaring.length > 0) {
    return (
      declaring.find(({ hints }) => hints.chat && !hints.reasoning) ??
      declaring.find(({ hints }) => !hints.reasoning) ??
      declaring.find(({ hints }) => hints.chat) ??
      declaring[0]
    )?.name;
  }
  const native = hinted(
    entries.filter((entry) => {
      const family = familyOf(entry.sources.map((source) => source.ownedBy), entry.name);
      return family !== undefined && NATIVE[family].includes(protocol) && (modelHints(entry.name).chat || declaredBy(entry).length > 0);
    }),
  );
  const preferred = native.find(({ hints }) => hints.chat && !hints.reasoning) ?? native.find(({ hints }) => hints.chat) ?? native[0] ?? saved[0];
  if (preferred) return preferred.name;
  // A relay may serve only DeepSeek through Messages. Silence about the interface is worth a try here,
  // but a model declared only elsewhere or one that cannot chat gives us no reason to guess.
  const listed = hinted(entries.filter((entry) => declaredBy(entry).length === 0)).filter(({ hints }) => hints.chat);
  return (listed.find(({ hints }) => !hints.reasoning) ?? listed[0])?.name;
}

/** Where a listing's failure happened, when not at the address asked (a sibling listing): what `detect` hands its caller. */
const failedAt = new WeakMap<ProviderCallError, string>();

/**
 * The default probe: one authenticated `GET {baseUrl}/models` in the protocol's own headers, through `fetch`
 * (always a `guardedFetch`). No money left → `provider_unpaid`, else 401/403 → `provider_rejected` (`failureOf`); anything but a 200 with JSON → `provider_unavailable`;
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
 * `detect` (§4): one listing at an effective address, with discovery on OpenAI; a probe model per interface
 * (`probeModel`); then one request per interface that has one, all at once (each waiting for a free slot of the guard),
 * to its effective address — every one of them, the listing and the siblings within the one `detectDeadlineMs` (and the
 * caller's signal). A listing that failed is handed to `onListingFailure`.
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
    new ProviderCallError(failureOf(status, body), status, upstreamDetail(status, body, p.apiKey));

  /** `fetch`, once `url` passes `keyMaySend`: else `address_not_allowed`, and nothing is sent. */
  function send(url: string, keyOrigins: readonly string[], init: RequestInit): Promise<Response> {
    if (!keyMaySend(url, keyOrigins)) return Promise.reject(new ProviderCallError("address_not_allowed"));
    return fetch(url, init);
  }

  /**
   * One authenticated GET of `url`: the parsed JSON of a 200, else a thrown `ProviderCallError`. With `wait` (detection), a moment
   * with no free slot of the guard is waited out (`sendWhenFree`) within `signal`, as detection's other requests are.
   */
  async function get(p: ProbeTarget, url: string, headers: Record<string, string>, signal: AbortSignal, wait = false): Promise<unknown> {
    let res: Response;
    try {
      const init = { method: "GET", headers: { accept: "application/json", ...headers }, signal };
      res = await (wait ? sendWhenFree(url, keyOriginsOf(p), init, signal) : send(url, keyOriginsOf(p), init));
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
  const own = (p: ProbeTarget, signal = AbortSignal.timeout(deadlineMs), wait = false) => get(p, `${p.baseUrl}/models`, keyHeaders(p), signal, wait);

  /** The names of a listing (strings holding no piece of the key, as they came; Gemini's without `models/`). */
  const namesOf = (listing: Listing, apiKey: string): string[] => namesIn(listing.form, listing.json, apiKey);

  /**
   * The address's own list, else (with `discover`) the first sibling's that gives a usable entry (`entriesOf`: a sibling
   * whose every name is dropped does not hide a later one); else the address's failure, thrown. With `strict`, a 200
   * with no list in it is that failure even without `discover` (`listEntries`: an address that gave no list is never
   * an empty one); without it, as `listModels` always answered, an empty list. A signal that aborted asks no further sibling.
   * A sibling's refusal of the address (`address_not_allowed`) is thrown with where it happened (`failedAt`). `wait`: as `get`.
   */
  async function listing(p: ProbeTarget, discover: boolean, signal: AbortSignal, strict = false, wait = false): Promise<Listing> {
    let first: ProviderCallError;
    try {
      const json = await own(p, signal, wait);
      if (hasList(p.protocol, json) || (!discover && !strict)) return { json, form: p.protocol, address: p.baseUrl, kind: "list" };
      // A 200 that is no list is "not offered" in every form (JSON without a list as HTML): the same failure, with its words.
      first = new NoListInAnswer("provider_unavailable", 200, upstreamDetail(200, JSON.stringify(json).slice(0, DETAIL_BODY_BYTES), p.apiKey));
      if (!discover) throw first;
    } catch (err) {
      first = toProviderCallError(err);
      if (!discover || !notOffered(first)) throw first;
    }
    for (const url of siblingListingUrls(p.baseUrl, siblings)) {
      if (signal.aborted) break;
      try {
        const sibling: Listing = { json: await get(p, url, { authorization: `Bearer ${p.apiKey}` }, signal, wait), form: "openai_chat", address: url, kind: "sibling" };
        if (entriesOf(sibling, p.apiKey).length > 0) return sibling;
      } catch (err) {
        const failure = toProviderCallError(err);
        if (failure.code === "address_not_allowed") {
          failedAt.set(failure, url);
          throw failure;
        }
        // A guessed path that refuses the key says nothing about the key: no more tries, and the answer stays the base's own.
        if (failure.code === "provider_rejected" || failure.code === "provider_unpaid") break;
      }
    }
    throw first;
  }

  /** `listEntries`; with `wait`, detection's listing, which waits out a moment with no free slot (`get`). */
  async function entries(p: ProbeTarget, options: ListingOptions, wait: boolean): Promise<ListedEntry[]> {
    // Discovery is for the OpenAI form only (§5).
    const discover = options.discover === true && (p.protocol === "openai_chat" || p.protocol === "openai_responses");
    const signal = either(AbortSignal.timeout(deadlineMs), options.signal);
    let found: Listing;
    try {
      found = await listing(p, discover, signal, true, wait);
    } catch (err) {
      const failure = toProviderCallError(err);
      // Cancelled or out of time: no catalogue either.
      const known = discover && notOffered(failure) && !signal.aborted ? catalogueModels(p.baseUrl) : null;
      if (known === null) throw failure;
      options.onCatalogue?.(failure);
      return catalogueEntries(known, p.baseUrl, p.apiKey);
    }
    return entriesOf(found, p.apiKey);
  }
  const listEntries = (p: ProbeTarget, options: ListingOptions = {}): Promise<ListedEntry[]> => entries(p, options, false);

  /**
   * `send`, waiting for a slot of the guard's calls in flight: while the guard gives up at once for want of one
   * (`GuardGaveUp` `busy`: nothing was sent), it is asked again as soon as a guard on the same count gives one back
   * (`GuardGaveUp.freed`: no moment a slot is free is missed between two looks), and every `BUSY_RETRY_MS` besides, until
   * `signal` ends it.
   */
  async function sendWhenFree(url: string, keyOrigins: readonly string[], init: RequestInit, signal: AbortSignal): Promise<Response> {
    for (;;) {
      try {
        return await send(url, keyOrigins, init);
      } catch (err) {
        if (!(err instanceof GuardGaveUp && err.gaveUp === "busy") || signal.aborted) throw err;
        await pause(BUSY_RETRY_MS, signal, err.freed());
        if (signal.aborted) throw err;
      }
    }
  }

  /** One interface's probe (§4) of `model` at `address`: what its answer says, and nothing else of it. */
  async function probe(protocol: Protocol, address: string, model: string, t: DetectTarget, keyOrigins: readonly string[], signal: AbortSignal): Promise<Detected> {
    const spec = PROBES[protocol];
    let res: Response;
    try {
      res = await sendWhenFree(
        `${address}${spec.path(model)}`,
        keyOrigins,
        {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json", ...keyHeaders({ protocol, apiKey: t.apiKey }) },
          body: JSON.stringify(spec.body(model)),
          signal,
        },
        signal,
      );
    } catch (err) {
      return { protocol, result: toProviderCallError(err).code === "address_not_allowed" ? "blocked" : "failed" };
    }
    const upstreamStatus = String(res.status);
    if (res.status !== 200) {
      // (Read only where the status alone does not tell: `failureOf`.)
      const body = bodyDecides(res.status) ? await res.text().catch(() => null) : null;
      if (body === null) void res.body?.cancel().catch(() => {});
      const said = failureOf(res.status, body);
      return { protocol, result: said === "provider_rejected" ? "key_refused" : said === "provider_unpaid" ? "unpaid" : "not_detected", upstreamStatus };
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

  /** `detect` within `signal`: the one deadline from its start (and the caller's), for the listing and every probe alike. */
  async function detectWithin(t: DetectTarget, options: DetectOptions, signal: AbortSignal): Promise<Detected[]> {
    const addresses = ENDPOINT_ORDER.map((protocol) => [protocol, effectiveBaseUrl(t.baseUrl, t.baseAsTyped, protocol, t.overrides?.[protocol] ?? null)] as const);
    const keyOrigins = t.keyOrigins === "typed" ? originsOf(t.baseUrl, ...addresses.map(([, address]) => address)) : t.keyOrigins;
    // Start where a saved model is actually called, or at Chat for a new provider. A Chat override supplies
    // its own listing too: guessing a sibling under the main address could miss an entire relay. If this
    // listing fails we can still ask the saved models, under the same deadline and final-URL key guard.
    const holdsKey = keyPieceMatcher(t.apiKey);
    const saved = t.saved?.filter((m) => !holdsKey(m.name)) ?? [];
    const first = t.overrides?.openai_chat ? "openai_chat" : saved.find((m) => m.via)?.via ?? "openai_chat";
    const listedAt = addresses.find(([protocol]) => protocol === first)![1];
    let listed: ListedEntry[] = [];
    let blockedListing = false;
    let unpaidListing = false;
    /** The lists that refused the key, each by where it was asked and how the key was presented: an interface left with no model says so. */
    const refusedLists = new Set<string>();
    const listOf = (protocol: Protocol, address: string): string => JSON.stringify([address, keyHeaders({ protocol, apiKey: t.apiKey })]);
    try {
      // Waiting for a free slot as the probes do: a moment's want of one is not "no list".
      listed = await entries({ protocol: first, baseUrl: listedAt, apiKey: t.apiKey, keyOrigins }, { discover: first === "openai_chat" || first === "openai_responses", signal }, true);
    } catch (err) {
      // An override used for the listing is itself a checked address. Say when the guard blocked it, even
      // when that leaves us with no candidate for a POST. Never attribute a sibling's failure to this address.
      const failure = toProviderCallError(err);
      unpaidListing = failure.code === "provider_unpaid";
      if (failure.code === "provider_rejected") refusedLists.add(listOf(first, listedAt));
      blockedListing = failure.code === "address_not_allowed" && t.overrides?.[first] !== undefined && (failedAt.get(failure) ?? listedAt) === listedAt;
      try {
        options.onListingFailure?.(failure, failedAt.get(failure) ?? listedAt);
      } catch {
        // the caller's own failure: the detection's answer stands
      }
    }
    // One list refused the key, which does not make it a wrong one: a vendor may take it only as its own interface sends it (Anthropic's and
    // Google's headers). The other interfaces' own lists are asked, each in its form, and any that answers gives the candidates.
    if (refusedLists.size > 0 && saved.length === 0) {
      const others = addresses.filter(([protocol, address]) => !refusedLists.has(listOf(protocol, address)));
      const lists = others.map(async ([protocol, address]): Promise<ListedEntry[]> => {
        try {
          return await entries({ protocol, baseUrl: address, apiKey: t.apiKey, keyOrigins }, { signal }, true);
        } catch (err) {
          const { code } = toProviderCallError(err);
          if (code === "provider_rejected") refusedLists.add(listOf(protocol, address));
          // (One that knows the account says it is empty: the key is no wrong one.)
          if (code === "provider_unpaid") unpaidListing = true;
          return [];
        }
      });
      listed = (await Promise.all(lists)).flat();
    }
    return Promise.all(
      addresses.map(([protocol, address]): Promise<Detected> | Detected => {
        if (protocol === first && blockedListing) return { protocol, result: "blocked" };
        // Without either a candidate or an attempted request, the interface is unverified — unless its list was refused, for money or for the key.
        const model = probeModel(listed, protocol, saved);
        if (model === undefined) return { protocol, result: unpaidListing ? "unpaid" : refusedLists.has(listOf(protocol, address)) ? "key_refused" : "not_detected" };
        // A refused address (`keyMaySend`, the guard) is blocked there, before anything is sent.
        return probe(protocol, address, model, t, keyOrigins, signal);
      }),
    );
  }

  return {
    async test(p) {
      await own(p);
    },
    async listModels(p, discover) {
      const found = await listing(p, discover !== undefined, AbortSignal.timeout(deadlineMs));
      if (found.kind === "sibling") discover?.onSibling(); // (always set here: without it there is no sibling)
      return namesOf(found, p.apiKey);
    },
    listEntries,
    async detect(t, options = {}) {
      const limit = deadline(detectDeadlineMs);
      try {
        return await detectWithin(t, options, either(limit.signal, options.signal));
      } finally {
        limit.done();
      }
    },
  };
}
