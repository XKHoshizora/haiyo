import type { Protocol } from "../config.ts";
import { catalogueModels } from "./catalogue.ts";
import { ENDPOINT_ORDER, type ListedEntry } from "./interfaces.ts";
import { NoListInAnswer, ProviderCallError, toProviderCallError, type ProviderProbe } from "./probe.ts";
import type { ListingRead, ListingSnapshot } from "./store.ts";
import { modelName } from "./store.ts";
import { keyPieceMatcher } from "./upstream-detail.ts";

/**
 * Reading a provider's model lists for `POST …/models/list` and `…/models/refresh` (docs/design/2026-12-04-provider-endpoints.md
 * §5): one read per distinct effective address, carrying every interface on that address — the shape `storeListing` accepts
 * (store.ts `snapshotFits`) and `applyListing` reads.
 *
 * How one address's outcome is made, when several interfaces share it (the measured aggregator: Chat, Responses and Anthropic
 * all at root + /v1): its forms are asked in `ENDPOINT_ORDER` — the OpenAI form (Chat or Responses, one request for both; with
 * discovery when the caller asks for it), then the Anthropic form, then the Gemini form — and the FIRST form that gives a list
 * (the address's own, or a sibling's) answers for the whole address: the read is `listed`, and no later form is asked. A form
 * that gives no list does not unlist the address when another of its forms lists. When no form lists, the read is not listed
 * (`unlisted` names every interface on it); the catalogue's names for the host (only from the OpenAI form's discovery) are
 * then its entries, and still count as no list. A provider with one interface makes exactly the one request it made before.
 */

/** One address to read, and the interfaces on it (in `ENDPOINT_ORDER`). */
export interface ReadGroup {
  address: string;
  protocols: Protocol[];
}

/** An address as `store.ts` compares it (`addressKey`): origin and path without trailing slashes; the text itself when no URL. */
function addressKey(address: string): string {
  try {
    const url = new URL(address);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return address;
  }
}

/** The distinct effective addresses of `endpoints` (each `{protocol, baseUrl}` with its effective address), each with its interfaces. */
export function readGroups(endpoints: ReadonlyArray<{ protocol: Protocol; baseUrl: string }>): ReadGroup[] {
  const groups: ReadGroup[] = [];
  for (const protocol of ENDPOINT_ORDER) {
    const endpoint = endpoints.find((e) => e.protocol === protocol);
    if (endpoint === undefined) continue;
    const group = groups.find((g) => addressKey(g.address) === addressKey(endpoint.baseUrl));
    if (group) group.protocols.push(protocol);
    else groups.push({ address: endpoint.baseUrl, protocols: [protocol] });
  }
  return groups;
}

/** The forms an address is read in: the OpenAI form once for Chat and Responses, then Anthropic, then Gemini. */
function formsOf(protocols: readonly Protocol[]): Protocol[] {
  const forms: Protocol[] = [];
  const openai = protocols.find((p) => p === "openai_chat" || p === "openai_responses");
  if (openai !== undefined) forms.push(openai);
  if (protocols.includes("anthropic")) forms.push("anthropic");
  if (protocols.includes("gemini")) forms.push("gemini");
  return forms;
}

const isOpenAiForm = (protocol: Protocol): boolean => protocol === "openai_chat" || protocol === "openai_responses";
const notOffered = (err: ProviderCallError): boolean =>
  err.code === "provider_unavailable" && (err.upstreamStatus === 404 || err.upstreamStatus === 405 || err.upstreamStatus === 200);

/** What one form at one address gave: entries from a list (`kind` list or sibling), or the catalogue's, or a failure. */
type FormOutcome = { entries: ListedEntry[]; catalogue: boolean } | { failure: ProviderCallError };

/** What one address gave. */
export interface ReadOutcome {
  read: ListingRead;
  entries: ListedEntry[];
  /** The first form's failure, when no form listed (with the catalogue answering or not). */
  failure?: ProviderCallError;
  /** Which form `failure` came from. */
  failedAs?: Protocol;
}

export interface ReadTarget {
  apiKey: string;
  keyOrigins: readonly string[];
}

/** The usable names of a plain list (a probe without `listEntries`): as `modelName` reads them, each once, none holding a piece of the key. */
function usableNames(names: readonly string[], apiKey: string, limit: number): string[] {
  const seen = new Set<string>();
  const holdsKey = keyPieceMatcher(apiKey);
  for (const raw of names.slice(0, limit)) {
    const parsed = modelName.safeParse(raw);
    if (parsed.success && !holdsKey(parsed.data)) seen.add(parsed.data);
  }
  return [...seen];
}

/**
 * One form at one address. Through the probe's `listEntries` when it has one; else (a test's stub probe) through `listModels`
 * — its names as list entries at the address (a sibling's as sibling entries), and with discovery, when the address offers no
 * list, the catalogue's names for the host — so a probe without `listEntries` keeps working.
 */
async function readForm(probe: ProviderProbe, target: ReadTarget, form: Protocol, address: string, discover: boolean, limit: number): Promise<FormOutcome> {
  const p = { protocol: form, baseUrl: address, apiKey: target.apiKey, keyOrigins: target.keyOrigins };
  const discovering = discover && isOpenAiForm(form);
  if (probe.listEntries) {
    let catalogue = false;
    try {
      const entries = await probe.listEntries(p, { discover: discovering, onCatalogue: () => void (catalogue = true) });
      return { entries: entries.slice(0, limit), catalogue };
    } catch (err) {
      return { failure: toProviderCallError(err) };
    }
  }
  let sibling = false;
  try {
    const names = await probe.listModels(p, discovering ? { onSibling: () => void (sibling = true) } : undefined);
    return { entries: usableNames(names, target.apiKey, limit).map((name) => ({ name, sources: [{ address, kind: sibling ? ("sibling" as const) : ("list" as const) }] })), catalogue: false };
  } catch (err) {
    const failure = toProviderCallError(err);
    const known = discovering && notOffered(failure) ? catalogueModels(address) : null;
    if (known === null) return { failure };
    return { entries: usableNames(known, target.apiKey, limit).map((name) => ({ name, sources: [{ address, kind: "catalogue" as const }] })), catalogue: true };
  }
}

/**
 * How an address is read. `noListIsEmpty` (refresh): a form whose 200 was JSON without a list (`NoListInAnswer`) answered —
 * the empty list refresh always read it as — so when no form of the address lists, the address is not listed (its sources
 * are kept) but has no failure either, whatever another of its forms failed with; a 200 that is no JSON stays a failure.
 * Each form's own answer decides: nothing is asked twice.
 */
export interface ReadOptions {
  discover: boolean;
  limit: number;
  noListIsEmpty?: boolean;
}

/** One address: its forms in order until one lists (see the module comment). */
export async function readAddress(probe: ProviderProbe, target: ReadTarget, group: ReadGroup, opts: ReadOptions): Promise<ReadOutcome> {
  let failure: ProviderCallError | undefined;
  let failedAs: Protocol | undefined;
  let catalogue: ListedEntry[] | undefined;
  let answeredEmpty = false;
  for (const form of formsOf(group.protocols)) {
    const outcome = await readForm(probe, target, form, group.address, opts.discover, opts.limit);
    if ("failure" in outcome) {
      if (opts.noListIsEmpty === true && outcome.failure instanceof NoListInAnswer) answeredEmpty = true;
      else if (failure === undefined) [failure, failedAs] = [outcome.failure, form];
      continue;
    }
    if (outcome.catalogue) {
      catalogue ??= outcome.entries;
      continue;
    }
    return { read: { protocols: [...group.protocols], address: group.address, listed: true }, entries: outcome.entries };
  }
  return {
    read: { protocols: [...group.protocols], address: group.address, listed: false },
    entries: catalogue ?? [],
    ...(failure === undefined || answeredEmpty ? {} : { failure, failedAs }),
  };
}

/** Every address's outcome, read one after another in `ENDPOINT_ORDER` of their first interface. */
export async function readAll(probe: ProviderProbe, target: ReadTarget, groups: readonly ReadGroup[], opts: ReadOptions): Promise<ReadOutcome[]> {
  const out: ReadOutcome[] = [];
  for (const group of groups) out.push(await readAddress(probe, target, group, opts));
  return out;
}

/**
 * The snapshot of what was read: every name once, in the order of the addresses (`ENDPOINT_ORDER`) and then of each list, with the
 * sources of every address that named it; at most `limit` names. Null when nothing was read at all — no address listed and none
 * had the catalogue's names: the caller answers the failure and stores nothing.
 */
export function snapshotOf(outcomes: readonly ReadOutcome[], limit: number): ListingSnapshot | null {
  if (!outcomes.some((o) => o.read.listed || o.entries.length > 0)) return null;
  const byName = new Map<string, ListedEntry>();
  for (const outcome of outcomes) {
    for (const entry of outcome.entries) {
      const held = byName.get(entry.name);
      if (held) held.sources.push(...entry.sources);
      else if (byName.size < limit) byName.set(entry.name, { name: entry.name, sources: [...entry.sources] });
    }
  }
  return { entries: [...byName.values()], reads: outcomes.map((o) => o.read) };
}

/**
 * Where the answered names came from, as the list route always said it: "upstream" when an address's own list named one (or an
 * address listed none at all), else "sibling" when a sibling's did, else "catalogue".
 */
export function sourceOf(snapshot: ListingSnapshot): "upstream" | "sibling" | "catalogue" {
  const kinds = new Set(snapshot.entries.flatMap((e) => e.sources.map((s) => s.kind)));
  if (kinds.has("list")) return "upstream";
  if (kinds.has("sibling")) return "sibling";
  return kinds.has("catalogue") ? "catalogue" : "upstream";
}
