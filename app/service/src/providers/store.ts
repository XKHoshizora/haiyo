import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { lockAccount } from "../accounts/store.ts";
import { PROTOCOLS, REASONING_LEVELS, type Protocol } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, notFound, type ErrorDetails } from "../errors.ts";
import { forgetProviderRatios } from "../metering/tokens.ts";
import { userText } from "../schemas.ts";
import { KeyUnreadableError, openKey, sealKey } from "./crypto.ts";
import { modelLevels, type ModelLevel } from "./levels.ts";
import {
  effectiveBaseUrl,
  ENDPOINT_ORDER,
  isProtocol,
  keyMaySend,
  legacyMainAddress,
  modelRoute,
  protocolSet,
  type ListedEntry,
  type ModelSource,
  type ProviderInterfaces,
  type RootAddress,
} from "./interfaces.ts";

/** Providers one person may have. */
export const MAX_PROVIDERS = 10;
/** Models one provider may list. */
export const MAX_MODELS = 100;

/** A model's name: what the provider calls it, 1–100 characters, one line. */
export const modelName = userText(1, 100, { singleLine: true });
export const CONTEXT_TOKENS = { min: 1_000, max: 2_000_000 } as const;

export { MODEL_LEVELS, modelLevels, type ModelLevel } from "./levels.ts";

/** What was learned of a model on one interface (design 2026-12-04 §8): whether its replies there could use tools. */
export interface LearnedOn {
  tools?: boolean;
  /** Values actually refused here. A compatible endpoint at another path can serve the same
   * model quite differently, so even the same interface at a new address starts afresh. */
  efforts?: { baseUrl: string; values: ModelLevel[] };
  /** The last conclusive answer for this model here. A temporary failure can neither grant nor revoke one. */
  reply?: RouteObservation;
  refused?: RouteObservation;
}

/**
 * Stored as this JSON in `providers.models`. Each ability is the owner's word alone. Even false is a choice:
 * filling it in for a model a listing cannot describe would keep it off long after the catalogue caught up.
 */
export interface ProviderModel {
  name: string;
  vision?: boolean;
  pdf?: boolean;
  reasoning?: boolean;
  /** Absent follows the catalogue. Even a number equal to today's default is the owner's own choice. */
  contextTokens?: number;
  /** Independent of the switch. A saved list can wait while automatic reasoning is off. */
  reasoningLevels?: ModelLevel[];
  /**
   * Whether its replies may be offered tools, as its OWNER said (the form): it wins over what was learned (`learned`;
   * `toolsOf`). Absent: the owner said nothing.
   */
  tools?: boolean;
  /**
   * The interface it is called through when chosen (providers/interfaces.ts `modelRoute`): with `interfaceBy: "owner"` the
   * owner's choice; with `"migration"` migration 085's original pin; with "kept" the previous automatic route an edit
   * would otherwise have displaced. The last two are still 自动 in the form.
   */
  interface?: Protocol;
  interfaceBy?: "owner" | "migration" | "kept";
  /** Where the model was listed (design §5): set by the server from its listing snapshot only, never taken from a client. */
  sources?: ModelSource[];
  /**
   * What was learned of it per interface (design §8): `tools: false` once a reply through that interface found it unable to
   * use them (`markToolsOff`), `true` once a reply's tool call there ran (`markToolsOn`).
   */
  learned?: Partial<Record<Protocol, LearnedOn>>;
}

/** What an owner (a route) gives for a model: its own fields, and `interface` — a protocol (the owner's choice) or null (自动). */
export type ModelPatch = Pick<ProviderModel, "name" | "vision" | "pdf" | "reasoning" | "contextTokens" | "reasoningLevels" | "tools"> & {
  /** Absent: what is stored stays; null: 自动; a protocol: the owner's choice. */
  interface?: Protocol | null;
};

const protocolEnum = z.enum(PROTOCOLS);
const storedSource = z.strictObject({
  address: z.string(),
  kind: z.enum(["list", "sibling", "catalogue"]),
  declared: z.array(protocolEnum).optional(),
  ownedBy: z.string().optional(),
});
const observation = z.strictObject({ baseUrl: z.string(), keyStamp: z.string(), at: z.iso.datetime() });
type RouteObservation = z.infer<typeof observation>;
const learnedOn = z.strictObject({
  tools: z.boolean().optional(),
  efforts: z.strictObject({ baseUrl: z.string(), values: modelLevels }).optional(),
  reply: observation.optional(),
  refused: observation.optional(),
});
const storedModel = z
  .strictObject({
    name: modelName,
    vision: z.boolean().optional(),
    pdf: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    contextTokens: z.number().int().min(CONTEXT_TOKENS.min).max(CONTEXT_TOKENS.max).optional(),
    reasoningLevels: modelLevels.optional(),
    tools: z.boolean().optional(),
    interface: protocolEnum.optional(),
    interfaceBy: z.enum(["owner", "migration", "kept"]).optional(),
    // A source that is not whole is left out; the model stays.
    sources: z.array(z.unknown()).optional(),
    learned: z.partialRecord(protocolEnum, learnedOn).optional(),
  });

/** A parsed entry as a `ProviderModel`, with only the keys it holds (no key set to undefined). */
function toModel(m: z.infer<typeof storedModel>): ProviderModel {
  const sources = m.sources?.flatMap((s) => {
    const parsed = storedSource.safeParse(s);
    return parsed.success ? [withoutUndefined(parsed.data) as ModelSource] : [];
  });
  const learned = m.learned === undefined ? undefined : learnedOf(m.learned);
  return withoutUndefined({
    name: m.name,
    vision: m.vision,
    pdf: m.pdf,
    reasoning: m.reasoning,
    contextTokens: m.contextTokens,
    reasoningLevels: m.reasoningLevels,
    tools: m.tools,
    interface: m.interface,
    interfaceBy: m.interfaceBy,
    sources,
    learned,
  }) as ProviderModel;
}

/** What was learned, in `ENDPOINT_ORDER`, without an interface that holds nothing; undefined when none holds anything. */
function learnedOf(raw: Partial<Record<Protocol, LearnedOn | undefined>>): ProviderModel["learned"] {
  const out: Partial<Record<Protocol, LearnedOn>> = {};
  for (const protocol of ENDPOINT_ORDER) {
    const on = raw[protocol];
    if (on && (on.tools !== undefined || on.efforts || on.reply || on.refused)) out[protocol] = withoutUndefined({ ...on });
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * The stored `models` value as a list. Something malformed reads as no models: a value that is not an array is
 * none, and an entry that is not a whole, valid model is left out (as is a second entry of the same name).
 */
export function parseModels(raw: unknown): ProviderModel[] {
  if (!Array.isArray(raw)) return [];
  const out: ProviderModel[] = [];
  for (const entry of raw) {
    const parsed = storedModel.safeParse(entry);
    if (parsed.success && !out.some((m) => m.name === parsed.data.name)) out.push(toModel(parsed.data));
  }
  return out;
}

/**
 * Whether a model's replies through `via` may be offered tools (design §8): its owner's word, else what was learned on that
 * interface, else undefined — not known yet, so offered.
 */
export function toolsOf(model: Pick<ProviderModel, "tools" | "learned">, via: Protocol): boolean | undefined {
  return model.tools ?? model.learned?.[via]?.tools;
}

/** One interface of a provider as read: its stored override (null: it follows the main address) and its effective address. */
export interface EndpointRow {
  protocol: Protocol;
  override: string | null;
  baseUrl: string;
}

/** A provider as its owner sees it: never the key, only its last four characters. */
export interface ProviderRow {
  id: string;
  name: string;
  /** The main address (`providers.base_url`; base-url.ts `rootUrl`), and whether it is used as typed. */
  mainUrl: string;
  baseAsTyped: boolean;
  /** Its interfaces (1–4), in `ENDPOINT_ORDER`. */
  endpoints: EndpointRow[];
  /** The origins the saved key was entered for (design §2). */
  keyOrigins: string[];
  /** The revision of its last listing snapshot (design §5): 0 when it has none. */
  listingRev: number;
  /**
   * Its first interface in `ENDPOINT_ORDER` and that interface's effective address: for a provider with one interface (every
   * provider migration 085 made) the one protocol and the one URL it had before — what the routes and resolution read until
   * they route per model.
   */
  protocol: Protocol;
  baseUrl: string;
  keyLast4: string;
  models: ProviderModel[];
}

interface ProviderDbRow {
  id: string;
  name: string;
  base_url: string;
  base_as_typed: boolean;
  key_origins: string[];
  listing_rev: number;
  key_last4: string;
  key_stamp: string;
  models: unknown;
  endpoints: Array<{ protocol: string; baseUrl: string | null }> | null;
}

/** The interfaces of the `providers` row named `row` in the query, as JSON: `[{protocol, baseUrl}]`. */
const endpointsOf = (row: string) =>
  `coalesce((select json_agg(json_build_object('protocol', e.protocol, 'baseUrl', e.base_url)) from provider_endpoints e where e.provider_id = ${row}.id), '[]'::json) as endpoints`;
const ENDPOINTS = endpointsOf("p");
/** The columns of `ProviderRow`, of `providers p`. `key_cipher` is read by `loadProviderForCall` alone. */
const COLUMNS = `p.id, p.name, p.base_url, p.base_as_typed, p.key_origins, p.listing_rev, p.key_last4, encode(sha256(p.key_cipher), 'hex') as key_stamp, p.models, ${ENDPOINTS}`;

/** The interfaces as stored, in `ENDPOINT_ORDER`, with their effective addresses. Throws for none: every provider has one. */
function endpointRows(main: string, asTyped: boolean, raw: ProviderDbRow["endpoints"]): EndpointRow[] {
  const rows = ENDPOINT_ORDER.flatMap((protocol) => {
    const found = (raw ?? []).find((e) => e.protocol === protocol);
    return found ? [{ protocol, override: found.baseUrl, baseUrl: effectiveBaseUrl(main, asTyped, protocol, found.baseUrl) }] : [];
  });
  if (rows.length === 0) throw new Error("a provider has at least one interface");
  return rows;
}

const toRow = (r: ProviderDbRow): ProviderRow => {
  const endpoints = endpointRows(r.base_url, r.base_as_typed, r.endpoints);
  return {
    id: r.id,
    name: r.name,
    mainUrl: r.base_url,
    baseAsTyped: r.base_as_typed,
    endpoints,
    keyOrigins: r.key_origins,
    listingRev: r.listing_rev,
    protocol: endpoints[0]!.protocol,
    baseUrl: endpoints[0]!.baseUrl,
    keyLast4: r.key_last4,
    models: parseModels(r.models).map((m) => validObservations(m, endpoints, r.key_stamp)),
  };
};

/** What the routing rules (providers/interfaces.ts) need of a provider. */
export function providerInterfaces(p: Pick<ProviderRow, "mainUrl" | "baseAsTyped" | "endpoints">): ProviderInterfaces {
  return { baseUrl: p.mainUrl, baseAsTyped: p.baseAsTyped, endpoints: p.endpoints.map((e) => ({ protocol: e.protocol, baseUrl: e.override })) };
}

/** The last four characters (code points) of a key: all that is ever shown of it. */
const lastFour = (key: string): string => [...key].slice(-4).join("");

const UNIQUE_VIOLATION = "23505";
const nameTaken = () => new AppError(409, "name_taken");
const invalid = () => new AppError(400, "invalid_request");

/** Runs an insert or update of `providers`, turning the per-owner name uniqueness into 409 `name_taken`. */
async function uniqueName<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw nameTaken();
    throw err;
  }
}

/** The origin of an http(s) address as the URL parser writes it; null for anything else. */
function originOf(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** The origins a key entered now is for (design §2): the main address's, then every effective address's, each once. */
function keyOriginsFor(main: RootAddress, endpoints: readonly EndpointRow[]): string[] {
  const out: string[] = [];
  for (const address of [main.url, ...endpoints.map((e) => e.baseUrl)]) {
    const origin = originOf(address);
    if (origin !== null && !out.includes(origin)) out.push(origin);
  }
  return out;
}

/** A model as the owner gave it, on what is stored for its name: the owner's fields from `given`, what the server keeps from `stored`. */
function mergeModel(given: ModelPatch, stored: ProviderModel | undefined): ProviderModel {
  const choice =
    given.interface === undefined
      ? { interface: stored?.interface, interfaceBy: stored?.interfaceBy }
      : given.interface === null || !isProtocol(given.interface)
        ? {}
        : { interface: given.interface, interfaceBy: "owner" as const };
  return withoutUndefined({
    name: given.name,
    vision: given.vision,
    pdf: given.pdf,
    reasoning: given.reasoning,
    contextTokens: given.contextTokens,
    // Older pickers could send only positive levels. An edit in one must not erase explicit
    // evidence that off is supported. Clearing the override altogether still restores automatic.
    reasoningLevels: given.reasoningLevels && stored?.reasoningLevels?.includes("none") && !given.reasoningLevels.includes("none")
      ? ["none", ...given.reasoningLevels] : given.reasoningLevels,
    // A model given without `tools` keeps what its owner said before.
    tools: given.tools ?? stored?.tools,
    ...choice,
    sources: stored?.sources,
    learned: stored?.learned,
  }) as ProviderModel;
}

/** The owner's providers, oldest first. */
export async function listProviders(q: Queryable, ownerId: string): Promise<ProviderRow[]> {
  const { rows } = await q.query<ProviderDbRow>(`select ${COLUMNS} from providers p where p.owner_id = $1 order by p.created_at, p.id`, [ownerId]);
  return rows.map(toRow);
}

/** An interface's own address, given by the owner: already as stored (base-url.ts `providerBaseUrl`); null: follow the main address. */
export interface OverrideInput {
  protocol: Protocol;
  baseUrl: string | null;
}

/**
 * A new provider. Either its main address (base-url.ts `rootUrl`), the interfaces it has (1–4) and their own addresses; or the
 * shorthand of one `protocol` and the URL `providerBaseUrl` stores for it, which means that one interface and the main address
 * migration 085 would give such a row (interfaces.ts `legacyMainAddress`): it is called at exactly that URL.
 */
export type NewProvider = { name: string; apiKey: string; models: ModelPatch[] } & (
  | { protocol: Protocol; baseUrl: string; main?: undefined; interfaces?: undefined; overrides?: undefined }
  | { main: RootAddress; interfaces: readonly Protocol[]; overrides?: ReadonlyArray<{ protocol: Protocol; baseUrl: string }>; protocol?: undefined; baseUrl?: undefined }
);

/**
 * The interfaces after applying `overrides` to `current` (each `{protocol, override}`), with `interfaces` the set when given.
 * Without it an override with an address ticks its row. 400 `invalid_request` for an empty set, an override outside it, two
 * overrides of one interface, or an empty address.
 */
function nextEndpoints(
  current: ReadonlyArray<{ protocol: Protocol; override: string | null }>,
  interfaces: readonly Protocol[] | undefined,
  overrides: readonly OverrideInput[] | undefined,
): Array<{ protocol: Protocol; override: string | null }> {
  const given = overrides ?? [];
  if (given.some((o) => !isProtocol(o.protocol) || o.baseUrl === "")) throw invalid();
  if (new Set(given.map((o) => o.protocol)).size !== given.length) throw invalid();
  let set: Protocol[];
  if (interfaces !== undefined) {
    if (!Array.isArray(interfaces) || interfaces.some((p) => !isProtocol(p))) throw invalid();
    set = protocolSet(interfaces);
  } else {
    set = protocolSet([...current.map((e) => e.protocol), ...given.filter((o) => o.baseUrl !== null).map((o) => o.protocol)]);
  }
  if (set.length === 0) throw invalid();
  if (given.some((o) => !set.includes(o.protocol))) throw invalid();
  return set.map((protocol) => {
    const override = given.find((o) => o.protocol === protocol);
    return { protocol, override: override !== undefined ? override.baseUrl : (current.find((e) => e.protocol === protocol)?.override ?? null) };
  });
}

const withAddresses = (main: RootAddress, endpoints: ReadonlyArray<{ protocol: Protocol; override: string | null }>): EndpointRow[] =>
  endpoints.map((e) => ({ protocol: e.protocol, override: e.override, baseUrl: effectiveBaseUrl(main.url, main.asTyped, e.protocol, e.override) }));

/** Replaces the provider's interfaces with `endpoints`. */
async function writeEndpoints(t: Tx, providerId: string, endpoints: readonly EndpointRow[]): Promise<void> {
  await t.query("delete from provider_endpoints where provider_id = $1", [providerId]);
  await t.query(
    "insert into provider_endpoints (provider_id, protocol, base_url) select $1, e.protocol, e.base_url from unnest($2::text[], $3::text[]) as e (protocol, base_url)",
    [providerId, endpoints.map((e) => e.protocol), endpoints.map((e) => e.override)],
  );
}

/** Reads the owner's provider row `id` (`lock`: the row lock to take); null when there is none of theirs. */
async function readOwned(q: Queryable, ownerId: string, id: string, lock = ""): Promise<ProviderRow | null> {
  const { rows } = await q.query<ProviderDbRow>(`select ${COLUMNS} from providers p where p.id = $1 and p.owner_id = $2 ${lock}`, [id, ownerId]);
  return rows[0] ? toRow(rows[0]) : null;
}

/**
 * Creates a provider with its key sealed under `secret` for the new row (its id is made first: the key is bound to it), and the
 * key's origins (design §2: the main address's and every effective address's). The owner's account lock serialises the count, so
 * concurrent creates cannot pass `MAX_PROVIDERS` (400 `provider_limit`). 409 `name_taken`; 400 `invalid_request` for an empty set
 * of interfaces or an override outside it.
 */
export async function createProvider(t: Tx, ownerId: string, input: NewProvider, secret: string): Promise<ProviderRow> {
  let main: RootAddress;
  let endpoints: EndpointRow[];
  if (input.protocol !== undefined) {
    if (!isProtocol(input.protocol)) throw invalid();
    main = legacyMainAddress(input.protocol, input.baseUrl);
    endpoints = withAddresses(main, [{ protocol: input.protocol, override: null }]);
  } else {
    main = input.main;
    endpoints = withAddresses(main, nextEndpoints([], input.interfaces, input.overrides));
  }
  await lockAccount(t, ownerId);
  const { rows: count } = await t.query<{ n: number }>("select count(*)::int as n from providers where owner_id = $1", [ownerId]);
  if (count[0]!.n >= MAX_PROVIDERS) throw new AppError(400, "provider_limit");
  const id = randomUUID();
  const sealed = sealKey(input.apiKey, secret, { ownerId, providerId: id });
  const models = input.models.map((m) => mergeModel({ ...m, interface: m.interface ?? null }, undefined));
  await uniqueName(() =>
    t.query(
      `insert into providers (id, owner_id, name, base_url, base_as_typed, key_cipher, key_last4, key_origins, models)
       values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9::jsonb)`,
      [id, ownerId, input.name, main.url, main.asTyped, sealed, lastFour(input.apiKey), keyOriginsFor(main, endpoints), JSON.stringify(models)],
    ),
  );
  await writeEndpoints(t, id, endpoints);
  return (await readOwned(t, ownerId, id))!;
}

/**
 * Locks the owner's provider row `for update` and then reads it, with its interfaces, in a statement of its own; 404 when there
 * is none, or it is someone else's. `for update` conflicts with the `for key share` an Agent takes it by (`lockProviderModels`,
 * and the foreign key of `agents.provider_id`), so no Agent takes it between the edit's route check (`refuseRouteChanges`) and
 * its commit. The read comes after the lock, in a new statement (a new snapshot under read committed): an edit that waited for
 * another one reads the interfaces and models that one wrote, not those of the moment it began waiting.
 */
async function lockOwnedProvider(t: Tx, ownerId: string, id: string): Promise<ProviderRow> {
  const { rows } = await t.query("select 1 from providers where id = $1 and owner_id = $2 for update", [id, ownerId]);
  if (rows.length === 0) throw notFound();
  return (await readOwned(t, ownerId, id))!;
}

export interface ProviderPatch {
  name?: string;
  /** The new main address (base-url.ts `rootUrl` of what the owner typed). */
  main?: RootAddress;
  /**
   * The shorthand of a provider with one protocol: the URL `providerBaseUrl` stores for what the owner typed, given the
   * provider's first interface. Its main address becomes what migration 085 would give that URL (`legacyMainAddress`), so that
   * interface is called at exactly it. Ignored when `main` is given.
   */
  baseUrl?: (protocol: Protocol) => string;
  /** The interfaces it has (1–4); absent: those it has, and every interface an override with an address is given for. */
  interfaces?: readonly Protocol[];
  /** Interfaces' own addresses, as stored (`providerBaseUrl`); null: follow the main address. */
  overrides?: readonly OverrideInput[];
  /** A new key, sealed again; absent: the stored one stays. */
  apiKey?: string;
  /**
   * Replaces the list. A model given without `tools` keeps what its owner said before; `interface` as `ModelPatch` says;
   * `sources` and what was learned are the server's and stay.
   */
  models?: ModelPatch[];
  /** Applying a sync (design §5): the revision of the listing snapshot the owner chose from. Not the stored one: 409 `listing_stale`. */
  listingRev?: number;
  /**
   * The destination changes the edit makes (design §6): `true`, the owner confirmed them; `false`, not yet — an edit that would
   * move a live Agent is 409 `route_change`. Absent: not asked — the caller cannot offer the confirmation (today's PATCH, whose
   * body has no `confirm`), so the check is not made; it begins with the route that sends `confirm` (T5).
   */
  confirm?: boolean;
}

/**
 * Edits the owner's provider. 404 when it is not theirs, 409 `name_taken`. 400 `invalid_request` for an empty set of interfaces
 * or an override outside it. Without `apiKey`, an edit after which the main origin or an effective origin is not one the key
 * was entered for is 400 `key_required`: the stored key never follows an address its owner did not save it for. With `apiKey`,
 * the key's origins become the main one and every effective one. With `listingRev`, the stored snapshot's sources are applied
 * (`applyListing`; 409 `listing_stale` when it is not the stored revision). An edit that would change where a live Agent's next
 * turn goes (`destinationChanges`) is 409 `route_change` unless `confirm`. Nothing is written when it throws.
 */
export async function updateProvider(t: Tx, ownerId: string, id: string, patch: ProviderPatch, secret: string): Promise<ProviderRow> {
  const current = await lockOwnedProvider(t, ownerId, id);
  const main: RootAddress =
    patch.main ?? (patch.baseUrl !== undefined ? legacyMainAddress(current.protocol, patch.baseUrl(current.protocol)) : { url: current.mainUrl, asTyped: current.baseAsTyped });
  const endpoints = withAddresses(main, nextEndpoints(current.endpoints, patch.interfaces, patch.overrides));
  const keyOrigins = patch.apiKey !== undefined ? keyOriginsFor(main, endpoints) : current.keyOrigins;
  if (patch.apiKey === undefined && [main.url, ...endpoints.map((e) => e.baseUrl)].some((address) => !keyMaySend(address, current.keyOrigins))) {
    throw new AppError(400, "key_required");
  }

  let models = patch.models?.map((m) => mergeModel(m, current.models.find((c) => c.name === m.name))) ?? current.models;
  if (patch.listingRev !== undefined) {
    // The snapshot was read with the locked row's current key. Even a re-entry saves a new key stamp.
    // Refuse the whole edit before applying any sources, just as for a listing that lost a race with a key save.
    if (patch.apiKey !== undefined) throw new AppError(409, "listing_stale");
    const listing = await readListing(t, ownerId, id);
    // Read at addresses the provider will not have after this edit (an address edit since, or in this one): stale too.
    if (listing === null || listing.snapshot === null || listing.rev !== patch.listingRev || !snapshotFits(listing.snapshot, endpoints)) {
      throw new AppError(409, "listing_stale");
    }
    models = applyListing(models, listing.snapshot);
  }
  const interfaces = providerInterfaces({ mainUrl: main.url, baseAsTyped: main.asTyped, endpoints });
  models = keepRoutes(current, interfaces, models.map((m) => validObservations(m, endpoints, patch.apiKey === undefined ? undefined : null)), patch);
  if (patch.confirm === false) {
    await refuseRouteChanges(t, id, { interfaces: providerInterfaces(current), models: current.models }, { interfaces, models });
  }

  const name = patch.name ?? current.name;
  await uniqueName(() =>
    t.query(
      `update providers set name = $2, base_url = $3, base_as_typed = $4, models = $5::jsonb, key_origins = $6::text[] where id = $1`,
      [id, name, main.url, main.asTyped, JSON.stringify(models), keyOrigins],
    ),
  );
  if (patch.apiKey !== undefined) {
    // The stamp protects the read until storeListing. Once stored, that snapshot belongs to this saving of
    // the key too: forget it on the same locked write, even on a re-entry of the same key. Keep the revision
    // counter so the next read cannot revive an older tab's choice.
    await t.query("update providers set key_cipher = $2, key_last4 = $3, listing = null where id = $1", [id, sealKey(patch.apiKey, secret, { ownerId, providerId: current.id }), lastFour(patch.apiKey)]);
  }
  await writeEndpoints(t, id, endpoints);
  return (await readOwned(t, ownerId, id))!;
}

/**
 * Adds the names a provider listed to its models (new ones entirely automatic, including the window
 * and thinking levels), keeping every model already there with its flags — `tools`
 * too —, up to `MAX_MODELS`. With `listing` (`/models/refresh`: list and apply in one transaction, under the row lock), the
 * snapshot is stored as a new revision and its sources applied to every model (`applyListing`); one read at addresses the
 * provider no longer has (it was fetched before an edit committed), or with a key saved since (`keyStamp`, the stamp of the key it
 * was read with: `loadProviderForCall`), is 409 `listing_stale`. With `confirm: false`, a change of where a live Agent's next turn
 * goes is 409 `route_change` (`ProviderPatch.confirm`).
 */
export async function mergeListedModels(
  t: Tx,
  ownerId: string,
  id: string,
  names: string[],
  opts: { listing?: ListingSnapshot; confirm?: boolean; keyStamp?: string } = {},
): Promise<ProviderRow> {
  const current = await lockOwnedProvider(t, ownerId, id);
  if (opts.listing !== undefined && !snapshotFits(opts.listing, current.endpoints)) throw new AppError(409, "listing_stale");
  if (opts.keyStamp !== undefined && (await keyStampOf(t, id)) !== opts.keyStamp) throw new AppError(409, "listing_stale");
  let models = [...current.models];
  const known = new Set(models.map((m) => m.name));
  for (const name of names) {
    if (models.length >= MAX_MODELS) break;
    if (known.has(name)) continue;
    known.add(name);
    models.push({ name });
  }
  if (opts.listing !== undefined) models = keepRoutes(current, providerInterfaces(current), applyListing(models, opts.listing));
  if (opts.confirm === false) {
    const interfaces = providerInterfaces(current);
    await refuseRouteChanges(t, id, { interfaces, models: current.models }, { interfaces, models });
  }
  if (opts.listing !== undefined) await storeListing(t, ownerId, id, opts.listing, opts.keyStamp);
  await t.query("update providers set models = $2::jsonb where id = $1", [id, JSON.stringify(models)]);
  return (await readOwned(t, ownerId, id))!;
}

// --- the listing snapshot (design §5) ------------------------------------------------------------------------------

/** One address a listing read: the interfaces it serves, and whether it gave a list. */
export interface ListingRead {
  protocols: Protocol[];
  address: string;
  listed: boolean;
}

/** What `POST …/models/list` read, as stored (`providers.listing`): every name with its sources, and every address read. */
export interface ListingSnapshot {
  entries: ListedEntry[];
  reads: ListingRead[];
}

const snapshotSchema = z.object({
  entries: z.array(z.object({ name: z.string(), sources: z.array(z.unknown()) })),
  reads: z.array(z.object({ protocols: z.array(protocolEnum), address: z.string(), listed: z.boolean() })),
});

/** The interfaces whose address gave no list in `snapshot` (`unlisted`), in `ENDPOINT_ORDER`. */
export function unlistedOf(snapshot: ListingSnapshot): Protocol[] {
  return protocolSet(snapshot.reads.filter((r) => !r.listed).flatMap((r) => r.protocols));
}

/**
 * Whether `snapshot` was read at the addresses `endpoints` have: one read per distinct effective address, serving exactly the
 * interfaces on it. A snapshot read before an address or interface edit does not fit what the provider has after it.
 */
function snapshotFits(snapshot: ListingSnapshot, endpoints: readonly EndpointRow[]): boolean {
  const want = new Map<string, Protocol[]>();
  for (const e of endpoints) want.set(addressKey(e.baseUrl), protocolSet([...(want.get(addressKey(e.baseUrl)) ?? []), e.protocol]));
  if (snapshot.reads.length !== want.size) return false;
  return snapshot.reads.every((r) => {
    const protocols = want.get(addressKey(r.address));
    const read = protocolSet(r.protocols);
    return protocols !== undefined && protocols.length === read.length && protocols.every((p, i) => p === read[i]);
  });
}

/**
 * Stores `snapshot` as the owner's provider's listing, a new revision; answers it. 404 when it is not theirs; 409
 * `listing_stale` when it was not read at the addresses the provider has now (an edit committed after it was fetched), or (with
 * `keyStamp`, the stamp of the key it was read with) not with the key it has now. Under the provider's row, locked first.
 */
export async function storeListing(t: Tx, ownerId: string, id: string, snapshot: ListingSnapshot, keyStamp?: string): Promise<number> {
  const { rows: found } = await t.query("select 1 from providers where id = $1 and owner_id = $2 for no key update", [id, ownerId]);
  if (found.length === 0) throw notFound();
  // Read after the lock, in a new statement: the interfaces and the key an edit committed while this waited for it.
  if (!snapshotFits(snapshot, (await readOwned(t, ownerId, id))!.endpoints)) throw new AppError(409, "listing_stale");
  if (keyStamp !== undefined && (await keyStampOf(t, id)) !== keyStamp) throw new AppError(409, "listing_stale");
  const { rows } = await t.query<{ rev: number }>(
    "update providers set listing = $3::jsonb, listing_rev = listing_rev + 1 where id = $1 and owner_id = $2 returning listing_rev as rev",
    [id, ownerId, JSON.stringify(snapshot)],
  );
  return rows[0]!.rev;
}

/** The owner's provider's listing snapshot and its revision (`snapshot` null when it has none, or it is unreadable); null when it is not theirs. */
export async function readListing(q: Queryable, ownerId: string, id: string): Promise<{ rev: number; snapshot: ListingSnapshot | null } | null> {
  const { rows } = await q.query<{ listing: unknown; listing_rev: number }>("select listing, listing_rev from providers where id = $1 and owner_id = $2", [id, ownerId]);
  const row = rows[0];
  if (!row) return null;
  const parsed = snapshotSchema.safeParse(row.listing);
  if (!parsed.success) return { rev: row.listing_rev, snapshot: null };
  const entries = parsed.data.entries.map((e) => ({
    name: e.name,
    sources: e.sources.flatMap((s) => {
      const source = storedSource.safeParse(s);
      return source.success ? [withoutUndefined(source.data) as ModelSource] : [];
    }),
  }));
  return { rev: row.listing_rev, snapshot: { entries, reads: parsed.data.reads } };
}

/** An address as compared: origin and path without trailing slashes; the text itself when it is no URL. */
function addressKey(address: string): string {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return address;
  }
}

/**
 * Whether `source` came from `read`: a "list" source from the read at its very address; a sibling or catalogue source from
 * discovery, which runs on an OpenAI-form listing only (design §5) — a read serving Chat or Responses on its origin.
 */
function cameFrom(source: ModelSource, read: ListingRead): boolean {
  if (source.kind === "list") return addressKey(source.address) === addressKey(read.address);
  if (!read.protocols.some((p) => p === "openai_chat" || p === "openai_responses")) return false;
  const origin = originOf(read.address);
  return origin !== null && origin === originOf(source.address);
}

/**
 * The sources of every model whose name is in `snapshot` (design §5): the snapshot's, and every stored one that came from a read
 * that gave no list this time (and from none that did). A stored source no read of this snapshot accounts for — an address the
 * provider no longer has — goes. A model whose name is not in the snapshot is as it was.
 */
export function applyListing(models: readonly ProviderModel[], snapshot: ListingSnapshot): ProviderModel[] {
  const listed = snapshot.reads.filter((r) => r.listed);
  const unlisted = snapshot.reads.filter((r) => !r.listed);
  return models.map((m) => {
    const entry = snapshot.entries.find((e) => e.name === m.name);
    if (entry === undefined) return m;
    const kept = (m.sources ?? []).filter((s) => unlisted.some((r) => cameFrom(s, r)) && !listed.some((r) => cameFrom(s, r)));
    const sources: ModelSource[] = [];
    for (const source of [...entry.sources, ...kept]) {
      if (!sources.some((s) => s.kind === source.kind && addressKey(s.address) === addressKey(source.address))) sources.push(source);
    }
    return { ...m, sources };
  });
}

/**
 * Keep the route a model actually has before an edit, under the same lock as the edit. A family or a new declaration
 * can tell us where to try a NEW model. Neither tells us that a relay serves an existing one there. Only write a pin
 * when the rules would change their answer (or the original migration pin would expire): this also leaves the reason
 * for an unchanged choice visible. A pin the old rules already ignored must never spring back to life.
 *
 * 高级 chooses an interface explicitly, or hands an owner choice back to 自动. A new key or a changed address
 * invalidates what answered there (validObservations) but says nothing about which protocol the relay speaks.
 * Only removing the interface leaves us needing a first choice again, by the same rules as for a new model.
 * The caller compares the full destinations afterwards, including a changed path on the very same interface.
 */
function keepRoutes(current: ProviderRow, interfaces: ProviderInterfaces, models: ProviderModel[], patch: ProviderPatch = {}): ProviderModel[] {
  const before = providerInterfaces(current);
  return models.map((model) => {
    const saved = current.models.find((m) => m.name === model.name);
    if (!saved) return model;
    const { interface: pin, interfaceBy, ...automatic } = model;
    const enabled = pin !== undefined && interfaces.endpoints.some((e) => e.protocol === pin);
    const choice = patch.models?.find((m) => m.name === model.name)?.interface;
    const { via } = modelRoute(saved, before);
    // An old owner pin could name an interface that was off. Bringing that interface back must not revive
    // the pin over today's route. A choice made in this very edit is of course deliberate.
    if (interfaceBy === "owner" && enabled && (pin === via || choice === pin)) return model;
    if (saved.interfaceBy === "owner" && choice === null) return automatic;
    if (!via || !interfaces.endpoints.some((e) => e.protocol === via)) return automatic;
    // Never replay a turn elsewhere on failure. A later save can offer a repair (with the same confirmation
    // as any other destination change) only after this model was permanently refused AND actually answered
    // on an enabled alternative. An explicit owner choice above wins even over this evidence.
    if (model.learned?.[via]?.refused) {
      const proven = repliedOn(model).filter((p) => p !== via);
      if (proven.length > 0) {
        const preferred = modelRoute(automatic, interfaces).via;
        return { ...automatic, interface: preferred && proven.includes(preferred) ? preferred : proven[0]!, interfaceBy: "kept" };
      }
    }
    if (interfaceBy === "migration" && current.endpoints.length === 1 && interfaces.endpoints.length === 1) return model;
    if (saved.interfaceBy === "kept" || (saved.interfaceBy === "migration" && current.endpoints.length === 1) || modelRoute(automatic, interfaces).via !== via) {
      return { ...automatic, interface: via, interfaceBy: "kept" };
    }
    // An already expired migration pin is inert on a provider that still has several interfaces. Keep that stored
    // history on an unrelated edit; the owner can still clear it with an explicit null.
    return interfaceBy === "migration" && enabled && interfaces.endpoints.length > 1 ? model : automatic;
  });
}

// --- destination changes (design §6) -------------------------------------------------------------------------------

/** The actual destination, including the relay path. The probe request can have a different path (Gemini). */
export interface Destination {
  protocol: Protocol;
  url: string;
  state: "recent" | "unverified";
}

/** Mirror the streaming SDK paths used in models/gateway.ts. Google accepts both a bare id and a resource path. */
function requestUrl(address: string, protocol: Protocol, model: string): string {
  const base = address.replace(/\/$/, "");
  switch (protocol) {
    case "openai_chat": return `${base}/chat/completions`;
    case "openai_responses": return `${base}/responses`;
    case "anthropic": return `${base}/messages`;
    case "gemini": return new URL(`${base}/${model.includes("/") ? model : `models/${model}`}:streamGenerateContent?alt=sse`).href;
  }
}

/** A model whose next turn would go elsewhere, and the live Agents on it. Null: it cannot be called (unavailable). */
export interface RouteChange {
  model: string;
  agents: Array<{ id: string; name: string }>;
  from: Destination | null;
  to: Destination | null;
}

/** A provider's interfaces and models, as compared before and after an edit. */
export interface RouteState {
  interfaces: ProviderInterfaces;
  models: readonly ProviderModel[];
}

function destinationOf(model: ProviderModel, interfaces: ProviderInterfaces): Destination | null {
  if (interfaces.endpoints.length === 0) return null;
  const route = modelRoute(model, interfaces);
  if (route.via === undefined) return null;
  const endpoint = interfaces.endpoints.find((e) => e.protocol === route.via)!;
  const address = effectiveBaseUrl(interfaces.baseUrl, interfaces.baseAsTyped, route.via, endpoint.baseUrl);
  const proof = model.learned?.[route.via]?.reply;
  return {
    protocol: route.via,
    url: requestUrl(address, route.via, model.name),
    state: proof?.baseUrl === address && repliedOn(model).includes(route.via) ? "recent" : "unverified",
  };
}

const sameDestination = (a: Destination | null, b: Destination | null): boolean => (a === null || b === null ? a === b : a.url === b.url);

/**
 * Every model a live Agent uses whose next turn would go elsewhere: another request URL, or between usable and
 * unavailable (design §6). A model not on the list (before or after) cannot be called there, as an unavailable one: taking it off
 * the list is a change to null, putting it back one from null. In the order of the Agents given; each model once, with its Agents.
 */
export function destinationChanges(before: RouteState, after: RouteState, agents: ReadonlyArray<{ id: string; name: string; model: string }>): RouteChange[] {
  const out: RouteChange[] = [];
  const seen = new Set<string>();
  for (const agent of agents) {
    const known = out.find((c) => c.model === agent.model);
    if (known) {
      known.agents.push({ id: agent.id, name: agent.name });
      continue;
    }
    if (seen.has(agent.model)) continue;
    seen.add(agent.model);
    const was = before.models.find((m) => m.name === agent.model);
    const is = after.models.find((m) => m.name === agent.model);
    const from = was === undefined ? null : destinationOf(was, before.interfaces);
    const to = is === undefined ? null : destinationOf(is, after.interfaces);
    if (!sameDestination(from, to)) out.push({ model: agent.model, agents: [{ id: agent.id, name: agent.name }], from, to });
  }
  return out;
}

/** The live Agents on provider `providerId`, with their models, oldest first. */
async function liveAgents(q: Queryable, providerId: string): Promise<Array<{ id: string; name: string; model: string }>> {
  const { rows } = await q.query<{ id: string; name: string; model: string }>(
    `select p.id, p.display_name as name, a.provider_model as model
       from agents a join principals p on p.id = a.principal_id
      where a.provider_id = $1 and a.deleted_at is null and a.provider_model is not null
      order by a.created_at, p.id`,
    [providerId],
  );
  return rows;
}

/** 409 `route_change` with the changes when the edit from `before` to `after` would move a live Agent of provider `providerId`. */
async function refuseRouteChanges(q: Queryable, providerId: string, before: RouteState, after: RouteState): Promise<void> {
  // Availability changes still refresh the Agent in other sessions. Only a move between two real destinations
  // can send the conversation somewhere else; removing a model or making one callable is not such a move.
  const changes = destinationChanges(before, after, await liveAgents(q, providerId)).filter((c) => c.from && c.to);
  // The changes are nested records; the error body carries them as they are (errors.ts sends details as JSON).
  if (changes.length > 0) throw new AppError(409, "route_change", { changes } as unknown as ErrorDetails);
}

// --- what is learned (design §8) -----------------------------------------------------------------------------------

/**
 * Proof travels with one model and one effective address. Check the generation on every read (the SQL digest is the
 * same SHA-256 of the sealed bytes as stampOf, without selecting the cipher into a view). On edit, undefined keeps
 * the already checked generation; null retires it. Prune on write too, so reverting an address cannot revive old
 * evidence. Tool support has its own lifetime and follows the existing rules.
 */
function validObservations(model: ProviderModel, endpoints: readonly EndpointRow[], stamp: string | null | undefined): ProviderModel {
  if (!model.learned) return model;
  const learned: NonNullable<ProviderModel["learned"]> = {};
  for (const protocol of ENDPOINT_ORDER) {
    const on = model.learned[protocol];
    if (!on) continue;
    const baseUrl = endpoints.find((e) => e.protocol === protocol)?.baseUrl;
    const valid = (value?: RouteObservation) => value && value.baseUrl === baseUrl && (stamp === undefined || value.keyStamp === stamp);
    const kept: LearnedOn = on.tools === undefined ? {} : { tools: on.tools };
    if (on.efforts && on.efforts.baseUrl === baseUrl) kept.efforts = on.efforts;
    if (valid(on.refused)) kept.refused = on.refused!;
    else if (valid(on.reply)) kept.reply = on.reply!;
    if (Object.keys(kept).length > 0) learned[protocol] = kept;
  }
  const { learned: _old, ...fields } = model;
  return Object.keys(learned).length > 0 ? { ...fields, learned } : fields;
}

/**
 * A refusal replaces the reply on that interface, and validObservations has removed evidence for a different
 * address or key. Time alone tells us nothing about whether a model can still answer on a seldom used interface.
 */
export function repliedOn(model: ProviderModel): Protocol[] {
  return ENDPOINT_ORDER.filter((p) => model.learned?.[p]?.reply !== undefined);
}

/**
 * A real reply, or the vendor's permanent refusal of this very model. Keep the address and generation captured at
 * admission: reading them anew at the end would vouch for a key or path the run never used. As for markTools, lock
 * the provider first, read its interfaces after waiting, and replace just the one learned entry. No conversation,
 * upstream words, key or request body is kept. agent_runs.route records admission and has no credential generation.
 */
export async function markRouteResult(
  t: Tx,
  ownerId: string,
  call: { providerId: string; name: string; protocol: Protocol; baseUrl: string; keyStamp: string },
  result: "reply" | "refused",
): Promise<boolean> {
  const { providerId, name, protocol, baseUrl, keyStamp } = call;
  const at = new Date().toISOString();
  const { rows } = await t.query<{ models: unknown }>("select models from providers where id = $1 and owner_id = $2 for no key update", [providerId, ownerId]);
  const stored = rows[0]?.models;
  if (!Array.isArray(stored) || (await keyStampOf(t, providerId)) !== keyStamp) return false;
  const current = await readOwned(t, ownerId, providerId);
  if (current?.endpoints.find((e) => e.protocol === protocol)?.baseUrl !== baseUrl) return false;
  const i = stored.findIndex((entry) => storedModel.safeParse(entry).data?.name === name);
  if (i < 0) return false;
  const on = current.models.find((m) => m.name === name)?.learned?.[protocol];
  const previous = on?.reply ?? on?.refused;
  if (previous && previous.at > at) return false;
  // Nothing new to know: the same result, for the same address and key, is already stored. A reply is not a reason to
  // rewrite the provider's row (it would be one write, under the row's lock, for every reply an Agent gives): the time
  // kept is when this was first found, and only a change of what is known is written.
  const same = on?.[result];
  if (same && same.baseUrl === baseUrl && same.keyStamp === keyStamp) return false;
  const next = { tools: on?.tools, efforts: on?.efforts, [result]: { baseUrl, keyStamp, at } };
  const entry = stored[i];
  stored[i] = { ...entry, learned: { ...entry.learned, [protocol]: next } };
  await t.query("update providers set models = $2::jsonb where id = $1", [providerId, JSON.stringify(stored)]);
  return true;
}

/**
 * The same row lock as markRouteResult. A provider edit can finish while the retry is in flight,
 * or two calls can learn different things together. Check the address after waiting and add just
 * this value to what is there now. The rest of the list, and the owner's choices, stay as stored.
 */
export async function markEffortRefused(
  t: Tx,
  ownerId: string,
  providerId: string,
  call: { model: string; protocol: Protocol; baseUrl: string; reasoning: ModelLevel },
): Promise<void> {
  const { model, protocol, baseUrl, reasoning } = call;
  const { rows } = await t.query<{ models: unknown }>("select models from providers where id = $1 and owner_id = $2 for no key update", [providerId, ownerId]);
  const stored = rows[0]?.models;
  if (!Array.isArray(stored)) return;
  const current = await readOwned(t, ownerId, providerId);
  if (current?.endpoints.find((e) => e.protocol === protocol)?.baseUrl !== baseUrl) return;
  const i = stored.findIndex((entry) => storedModel.safeParse(entry).data?.name === model);
  if (i < 0) return;
  const on = current.models.find((m) => m.name === model)?.learned?.[protocol];
  const before = on?.efforts?.values ?? [];
  if (before.includes(reasoning)) return;
  const efforts = { baseUrl, values: REASONING_LEVELS.filter((level) => level === reasoning || before.includes(level)) };
  const entry = stored[i];
  stored[i] = { ...entry, learned: { ...entry.learned, [protocol]: { ...on, efforts } } };
  await t.query("update providers set models = $2::jsonb where id = $1", [providerId, JSON.stringify(stored)]);
}

/**
 * Marks that the owner's provider model `model` cannot use tools through `protocol` — the interface the reply was called
 * through, as resolved when it began (agents/port-impl.ts `toolsUnusable`, once a reply found it unable to use them), never
 * worked out again now: an edit since may route the model elsewhere. Writes `learned[protocol].tools: false` when the provider
 * is theirs, the model is on its list, and what was learned there is not `false` already. True only when that changed what
 * replies through `protocol` are offered — its owner said nothing of tools (their `tools` wins: `toolsOf`) —, which is when
 * its owner is told; then only that entry changed, as stored. False otherwise, written or not. Under the provider's row
 * (`for no key update`), so of two replies finding it out at the same moment one writes and the other, waiting for it, finds
 * it written. Nothing that holds a conversation's or an Agent's row then takes a provider's other than `for key share`
 * (`lockProviderModels`), which this does not wait for: it may come first in a transaction. Told only while the model goes through
 * `protocol` now (`modelRoute`): a reply begun before a route switch, finding it out late, changes nothing replies are offered.
 */
export async function markToolsOff(t: Tx, ownerId: string, providerId: string, model: string, protocol: Protocol): Promise<boolean> {
  const wrote = await markTools(t, ownerId, providerId, model, false, protocol, (learned) => learned !== false);
  if (wrote === null || wrote.owner !== undefined) return false;
  // Only while replies go through `protocol` is what they are offered changed: one a route switch since sends elsewhere is not
  // (the interfaces read after the row lock `markTools` took, in a statement of their own: what an edit committed meanwhile).
  const row = await readOwned(t, ownerId, providerId);
  const now = row?.models.find((m) => m.name === model);
  return row !== null && now !== undefined && modelRoute(now, providerInterfaces(row)).via === protocol;
}

/**
 * The other half: stores `learned[protocol].tools: true` after a reply through `protocol` (as resolved when it began) in which a
 * tool call ran (agents/port-impl.ts `toolsWorked`) — only when nothing is said of it: neither its owner (`tools`) nor what was
 * learned there. True when this wrote it. Otherwise as `markToolsOff`.
 */
export async function markToolsOn(t: Tx, ownerId: string, providerId: string, model: string, protocol: Protocol): Promise<boolean> {
  return (await markTools(t, ownerId, providerId, model, true, protocol, (learned, owner) => learned === undefined && owner === undefined)) !== null;
}

/**
 * Writes `learned[protocol].tools = value` on that model's entry when `writable` says so (`markToolsOff`, `markToolsOn`);
 * answers its owner's `tools` when it wrote, null when it did not.
 */
async function markTools(
  t: Tx,
  ownerId: string,
  providerId: string,
  model: string,
  value: boolean,
  protocol: Protocol,
  writable: (learned: boolean | undefined, owner: boolean | undefined) => boolean,
): Promise<{ owner: boolean | undefined } | null> {
  if (!isProtocol(protocol)) return null;
  const { rows } = await t.query<{ models: unknown }>("select models from providers where id = $1 and owner_id = $2 for no key update", [providerId, ownerId]);
  const stored = rows[0]?.models;
  if (!Array.isArray(stored)) return null;
  // The entry `parseModels` reads for that name: the first whole, valid one.
  for (const [i, entry] of stored.entries()) {
    const parsed = storedModel.safeParse(entry);
    if (!parsed.success || parsed.data.name !== model) continue;
    const found = toModel(parsed.data);
    if (!writable(found.learned?.[protocol]?.tools, found.tools)) return null;
    const raw = entry as Record<string, unknown>;
    const learned = (raw.learned !== null && typeof raw.learned === "object" ? raw.learned : {}) as Record<string, Record<string, unknown> | undefined>;
    const models = stored.map((e, j) => (j === i ? { ...raw, learned: { ...learned, [protocol]: { ...learned[protocol], tools: value } } } : e));
    await t.query("update providers set models = $2::jsonb where id = $1", [providerId, JSON.stringify(models)]);
    return { owner: found.tools };
  }
  return null;
}

/**
 * Deletes the owner's provider. Refused (409 `provider_in_use`, with the Agents) while an Agent that is not deleted
 * uses it; deleted Agents that still name it lose their model. The row is locked `for update` first, so an Agent
 * cannot take it meanwhile (`lockProviderModels` waits, then finds nothing). Its interfaces go with it (on delete cascade),
 * and its models' learned token ratios (`forgetProviderRatios`), in the same transaction. 404 when it is not theirs.
 */
export async function deleteProvider(t: Tx, ownerId: string, id: string): Promise<void> {
  const { rows: found } = await t.query("select 1 from providers where id = $1 and owner_id = $2 for update", [id, ownerId]);
  if (found.length === 0) throw notFound();
  const { rows: users } = await t.query<{ id: string; name: string }>(
    `select p.id, p.display_name as name
       from agents a join principals p on p.id = a.principal_id
      where a.provider_id = $1 and a.deleted_at is null
      order by a.created_at, p.id`,
    [id],
  );
  if (users.length > 0) throw new AppError(409, "provider_in_use", { agents: users.map((u) => ({ id: u.id, name: u.name })) });
  await t.query(
    "update agents set model_source = null, provider_id = null, provider_model = null where provider_id = $1 and deleted_at is not null",
    [id],
  );
  await t.query("delete from providers where id = $1", [id]);
  // What its models' replies taught is that provider's own (metering/tokens.ts `ratioKey`): it goes with it.
  await forgetProviderRatios(t, id);
}

/**
 * The models of the owner's provider, its interfaces, and its first interface (`ProviderRow.protocol`), or null when there is
 * no such provider of theirs. Takes a `for key share` lock: inside a transaction that is about to point an Agent at it, a
 * concurrent delete waits until it is done (and is then refused), or has already removed it (and this finds nothing). The
 * interfaces are read in the locking statement itself: a caller that may wait for an edit takes the lock first, in a statement of
 * its own (agents/store.ts `assertModelChoice` does), so what this reads is what that edit wrote, not what it removed.
 */
export async function lockProviderModels(
  q: Queryable,
  ownerId: string,
  providerId: string,
): Promise<{ models: ProviderModel[]; protocol: Protocol; interfaces: ProviderInterfaces } | null> {
  const found = await readOwned(q, ownerId, providerId, "for key share of p");
  return found ? { models: found.models, protocol: found.protocol, interfaces: providerInterfaces(found) } : null;
}

/**
 * A provider's saved key that cannot be opened (`KeyUnreadableError`), with what the same read of its row said of its models and
 * interfaces: whether the model asked for is there to call at all is decided from that read, never from another one an edit may
 * have changed since (models/resolve.ts). Held in private fields: a log line of the error carries none of it.
 */
export class ProviderKeyUnreadable extends KeyUnreadableError {
  readonly #models: ProviderModel[];
  readonly #interfaces: ProviderInterfaces;

  constructor(models: ProviderModel[], interfaces: ProviderInterfaces) {
    super();
    this.#models = models;
    this.#interfaces = interfaces;
  }

  get models(): ProviderModel[] {
    return this.#models;
  }

  get interfaces(): ProviderInterfaces {
    return this.#interfaces;
  }
}

/** A stamp of a sealed key (`key_cipher`): another one once the key is saved again (a new nonce each time), never the key. */
const stampOf = (cipher: Buffer): string => createHash("sha256").update(cipher).digest("hex");

/** The stamp of the key the provider has now (`stampOf`), read in a statement of its own (after a lock: what an edit committed). */
async function keyStampOf(q: Queryable, id: string): Promise<string | null> {
  const { rows } = await q.query<{ key_cipher: Buffer }>("select key_cipher from providers where id = $1", [id]);
  return rows[0] ? stampOf(rows[0].key_cipher) : null;
}

/**
 * What calling the owner's provider takes, its key in plaintext; null when there is no such provider of theirs.
 * The one reader of a key outside crypto.ts: it goes straight to the upstream call and nowhere else. A key that
 * cannot be opened — another `PROVIDER_KEY_SECRET`, or a value sealed for another row (it is opened as this row's,
 * by the owner and id stored on it) — throws `ProviderKeyUnreadable` (a `KeyUnreadableError`). `protocol` and `baseUrl` are its
 * first interface and that interface's effective address (`ProviderRow`); `interfaces` all of them, `keyOrigins` where the key
 * may go (interfaces.ts `keyMaySend`); `keyStamp` which saving of the key this is (what a listing read with it is checked against
 * when it is stored: `storeListing`, `mergeListedModels`).
 */
export async function loadProviderForCall(
  q: Queryable,
  ownerId: string,
  providerId: string,
  secret: string,
): Promise<{ protocol: Protocol; baseUrl: string; apiKey: string; models: ProviderModel[]; interfaces: ProviderInterfaces; keyOrigins: string[]; keyStamp: string } | null> {
  const { rows } = await q.query<ProviderDbRow & { owner_id: string; key_cipher: Buffer }>(
    `select ${COLUMNS}, p.owner_id, p.key_cipher from providers p where p.id = $1 and p.owner_id = $2`,
    [providerId, ownerId],
  );
  const r = rows[0];
  if (!r) return null;
  const row = toRow(r);
  let apiKey: string;
  try {
    apiKey = openKey(r.key_cipher, secret, { ownerId: r.owner_id, providerId: r.id });
  } catch (err) {
    if (err instanceof KeyUnreadableError) throw new ProviderKeyUnreadable(row.models, providerInterfaces(row));
    throw err;
  }
  return {
    protocol: row.protocol,
    baseUrl: row.baseUrl,
    apiKey,
    models: row.models,
    interfaces: providerInterfaces(row),
    keyOrigins: row.keyOrigins,
    keyStamp: stampOf(r.key_cipher),
  };
}
