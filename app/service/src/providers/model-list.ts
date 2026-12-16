import { z } from "zod";
import { PROTOCOLS, type Protocol } from "../config.ts";
import { userText } from "../schemas.ts";
import { ENDPOINT_ORDER, protocolSet, type ListedEntry, type ModelSource, type ProviderInterfaces } from "./interfaces.ts";
import { modelLevels, type ModelLevel } from "./levels.ts";

/**
 * The pure half of people's providers (docs/design/2026-12-16-admin-models-and-services.md §6): what a provider's models, its
 * interfaces and its listing snapshot ARE, read and combined without a database and without naming an owner — moved out of
 * providers/store.ts as it was, so that the site's own connections (src/site-connections.ts) read listings and models with the same
 * rules. providers/store.ts re-exports every name, so no importer changed.
 */

/** A model's name: what the provider calls it, 1–100 characters, one line. */
export const modelName = userText(1, 100, { singleLine: true });
export const CONTEXT_TOKENS = { min: 1_000, max: 2_000_000 } as const;

/** What was learned of a model on one interface (design 2026-12-04 §8): whether its replies there could use tools. */
export interface LearnedOn {
  tools?: boolean;
  /** Written by releases that kept a refused level here; no longer read, and dropped from the model's next write. */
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

export const protocolEnum = z.enum(PROTOCOLS);
export const storedSource = z.strictObject({
  address: z.string(),
  kind: z.enum(["list", "sibling", "catalogue"]),
  declared: z.array(protocolEnum).optional(),
  ownedBy: z.string().optional(),
});
const observation = z.strictObject({ baseUrl: z.string(), keyStamp: z.string(), at: z.iso.datetime() });
export type RouteObservation = z.infer<typeof observation>;
const learnedOn = z.strictObject({
  tools: z.boolean().optional(),
  efforts: z.strictObject({ baseUrl: z.string(), values: modelLevels }).optional(),
  reply: observation.optional(),
  refused: observation.optional(),
});
export const storedModel = z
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
export function toModel(m: z.infer<typeof storedModel>): ProviderModel {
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
    // (`efforts`, what releases before kept of a refused level, is no longer read: left out, it goes with the next write.)
    if (on && (on.tools !== undefined || on.reply || on.refused)) out[protocol] = withoutUndefined({ ...on, efforts: undefined });
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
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

/** What the routing rules (providers/interfaces.ts) need of a provider. */
export function providerInterfaces(p: Pick<ProviderRow, "mainUrl" | "baseAsTyped" | "endpoints">): ProviderInterfaces {
  return { baseUrl: p.mainUrl, baseAsTyped: p.baseAsTyped, endpoints: p.endpoints.map((e) => ({ protocol: e.protocol, baseUrl: e.override })) };
}

/** The origin of an http(s) address as the URL parser writes it; null for anything else. */
export function originOf(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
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

export const snapshotSchema = z.object({
  entries: z.array(z.object({ name: z.string(), sources: z.array(z.unknown()) })),
  reads: z.array(z.object({ protocols: z.array(protocolEnum), address: z.string(), listed: z.boolean() })),
});

/** The interfaces whose address gave no list in `snapshot` (`unlisted`), in `ENDPOINT_ORDER`. */
export function unlistedOf(snapshot: ListingSnapshot): Protocol[] {
  return protocolSet(snapshot.reads.filter((r) => !r.listed).flatMap((r) => r.protocols));
}

/** An address as compared: origin and path without trailing slashes; the text itself when it is no URL. */
export function addressKey(address: string): string {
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
