import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Config } from "../config.ts";
import { createSlots } from "../slots.ts";
import { API_URL, MAX_DOWNLOAD_BYTES, MODELS_URL, isObject, reduceCatalog, reduceProviders } from "./catalog-reduction.ts";
import { catalogue, replaceCatalogue } from "./catalogue.ts";
import { GuardGaveUp, guardedFetch } from "./guard.ts";

/**
 * The script can salvage an id from a broken entry, even filling in false for each missing ability. In a running
 * service that would replace a good answer with a guess. Check the inputs that supply required fields before that
 * reduction as well as checking the complete snapshots afterwards (catalogue.ts). A provider need not publish an
 * API address, so absence there is normal: reduceProviders keeps only the usable ones.
 */
const upstreamModel = z.object({
  name: z.string().trim().min(1),
  modalities: z.object({ input: z.array(z.string()), output: z.array(z.string()) }),
  reasoning: z.boolean(),
});
const upstreamProvider = z.object({ api: z.string().optional(), models: z.record(z.string(), z.object({})) });

const LIMITS = { timeoutMs: 60_000, maxBytes: MAX_DOWNLOAD_BYTES };
type Failure = "http" | "network" | "timeout" | "oversize" | "json" | "schema" | "guard";
class RefreshError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

/**
 * Forty MiB of short JSON values can make millions of objects, even in a field the reduction ignores. Count the
 * room left in each container before JSON.parse allocates any of them. Only the root and api.json's model maps
 * (three objects deep) need room for whole catalogues. Count a container and each comma against a shared
 * allowance of 64 per possible record, so a detailed entry can borrow from a short one. JSON.parse still
 * does all the syntax checking.
 */
function checkSize(text: string, records: number, listings: number): void {
  const left: number[] = [];
  let values = 64 * (records + listings);
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      // A quoted comma or brace is data. Count an escaped character once, including a \uXXXX code unit.
      let length = 0;
      while (++i < text.length && text[i] !== '"') {
        if (++length > 4096) throw new RefreshError("oversize");
        if (text[i] === "\\") i += text[i + 1] === "u" ? 5 : 1;
      }
    } else if (ch === "{" || ch === "[") {
      if (left.length >= 32 || --values < 0) throw new RefreshError("oversize");
      let limit = 256;
      if (ch === "{" && left.length === 0) limit = records;
      if (ch === "{" && left.length === 2 && listings) limit = listings;
      left.push(limit);
    } else if (ch === "}" || ch === "]") {
      left.pop();
    } else if (ch === "," && left.length) {
      const last = left.length - 1;
      const remaining = left[last]! - 1;
      if (--values < 0 || remaining < 1) throw new RefreshError("oversize");
      left[last] = remaining;
    }
  }
}

/**
 * Check the raw keys and fields before trimming, splitting, schema validation or sorting. Even a provider with
 * no API address costs work here. Count every occurrence of an id, however many providers list the same one.
 * Today's files have about 17 000 characters of lab/id keys and 167 000 of provider and listing ids. Bound
 * those separately: a character of the former can cost a whole trie node, even when every single id is short.
 */
function checkIds(document: Record<string, unknown>, listings: number): void {
  let characters = listings ? 750_000 : 100_000;
  function check(id: string, entry: unknown): Record<string, unknown> {
    characters -= id.length;
    if (characters < 0 || id.length > 200) throw new RefreshError("oversize");
    if (!isObject(entry)) throw new RefreshError("schema");
    if (typeof entry.id === "string" && entry.id.length > 200) throw new RefreshError("oversize");
    if (typeof entry.name === "string" && entry.name.length > 300) throw new RefreshError("oversize");
    return entry;
  }
  const providers = listings > 0;
  for (const key of Object.keys(document)) {
    const entry = check(key, document[key]);
    if (!providers || !isObject(entry.models)) continue;
    for (const id of Object.keys(entry.models)) {
      if (--listings < 0) throw new RefreshError("oversize");
      check(id, entry.models[id]);
    }
  }
}

/**
 * The guard limits the declared and streamed bytes and cancels the connection on abort. Count the actual bytes
 * here too so an injected transport has exactly the same bound, including a chunked response with no length.
 * Neither the text nor a parse error (which can quote that text) goes to the log.
 */
async function documentAt(fetcher: typeof fetch, url: string, signal: AbortSignal, maxBytes: number, records: number, listings = 0): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  const response = await fetcher(url, { headers: { accept: "application/json" }, redirect: "error", signal });
  if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new RefreshError(response.status !== 200 ? "http" : !response.body ? "json" : "oversize");
  }
  const reader = response.body.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let received = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxBytes) throw new RefreshError("oversize");
      text += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    text += decoder.decode();
    checkSize(text, records, listings);
    const document: unknown = JSON.parse(text);
    if (!isObject(document)) throw new RefreshError("schema");
    checkIds(document, listings);
    return document;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/**
 * A single deadline for both downloads: the guard's own clock starts again at each chunk. Race even a fetcher
 * that ignores cancellation, and publish only on the winning path. Stopping the app is no failed refresh.
 * Only the code and the counts still in service are logged, once for the whole attempt.
 */
export async function refreshCatalog(fetcher: typeof fetch, log: { warn(fields: object): void }, stop: AbortSignal, limits = LIMITS): Promise<void> {
  if (stop.aborted) return;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), limits.timeoutMs);
  const signal = AbortSignal.any([stop, deadline.signal]);
  const cancelled = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new RefreshError("timeout")), { once: true }));
  try {
    // Leave room for growth since the last good pair, but never let successive refreshes raise the ceiling.
    const current = catalogue();
    const room = (count: number) => Math.min(4 * count, 20_000);
    const listings = current.providers.reduce((n, p) => n + p.models.length, 0);
    const models = await Promise.race([documentAt(fetcher, MODELS_URL, signal, limits.maxBytes, room(current.models.length)), cancelled]);
    const api = await Promise.race([documentAt(fetcher, API_URL, signal, limits.maxBytes, room(current.providers.length), room(listings)), cancelled]);
    for (const [key, entry] of Object.entries(models)) {
      if (key.indexOf("/") < 1 || !upstreamModel.safeParse(entry).success) throw new RefreshError("schema");
    }
    for (const provider of Object.values(api)) if (!upstreamProvider.safeParse(provider).success) throw new RefreshError("schema");
    const entries = reduceCatalog(models, api);
    const providers = reduceProviders(api);
    if (entries.length !== Object.keys(models).length) throw new RefreshError("schema");
    // A provider can disappear from the document. One still listed but stripped of its address or all its ids
    // is different: the reducer would silently drop it, and losing just one would pass the count guard.
    const kept = new Set(providers.map((p) => p.id));
    if (catalogue().providers.some((p) => Object.hasOwn(api, p.id) && !kept.has(p.id))) throw new RefreshError("schema");
    signal.throwIfAborted();
    try {
      replaceCatalogue(entries, providers);
    } catch (err) {
      throw new RefreshError(err instanceof z.ZodError ? "schema" : "guard");
    }
  } catch (err) {
    if (stop.aborted) return;
    let code: Failure = "network";
    if (deadline.signal.aborted || (err instanceof GuardGaveUp && err.gaveUp === "stalled")) code = "timeout";
    else if (err instanceof GuardGaveUp && err.gaveUp === "oversize") code = "oversize";
    else if (err instanceof RefreshError) code = err.code;
    else if (err instanceof SyntaxError) code = "json";
    const current = catalogue();
    log.warn({ metric: "catalog_refresh", code, models: current.models.length, providers: current.providers.length });
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

/**
 * When this process last refreshed the catalogue and when it will next (null: not yet / no refresh runs): what 模型与功能 tells an
 * operator about a price not known yet (docs/design/2026-12-16-admin-models-and-services.md: points follow the catalogue's official prices).
 */
const schedule: { lastAt: Date | null; nextAt: Date | null } = { lastAt: null, nextAt: null };
export const catalogSchedule = (): { lastAt: Date | null; nextAt: Date | null } => ({ ...schedule });

/**
 * Each process keeps its own pair. A rollout can make every instance ready together, before the hourly jitter
 * has had a chance to spread them out. Serve the vendored pair while waiting a random part of the first minute.
 * One guarded connection of its own (no user's key, no slot taken from a reply), one attempt at a time. Tests
 * opt in by giving a fetcher and can choose each wait without changing the random draws of the rest of the app.
 */
export function registerCatalogRefresh(app: FastifyInstance, config: Config["catalogRefresh"], underTest: boolean, fetcher?: typeof fetch, random = Math.random): void {
  if (!config.enabled || (underTest && !fetcher)) return;
  const get = fetcher ?? guardedFetch({ calls: createSlots(1), timeoutMs: 30_000, maxResponseBytes: LIMITS.maxBytes });
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    await refreshCatalog(get, app.log, stop.signal);
    schedule.lastAt = new Date();
    if (stop.signal.aborted) return;
    const wait = Math.round(config.intervalMs * (0.95 + random() * 0.1));
    schedule.nextAt = new Date(Date.now() + wait);
    timer = setTimeout(tick, wait).unref();
  };
  // Once at start (within its first minute), then about hourly.
  app.addHook("onReady", async () => {
    const wait = Math.floor(random() * 60_000);
    schedule.nextAt = new Date(Date.now() + wait);
    timer = setTimeout(tick, wait).unref();
  });
  app.addHook("onClose", async () => {
    clearTimeout(timer);
    stop.abort();
  });
}
