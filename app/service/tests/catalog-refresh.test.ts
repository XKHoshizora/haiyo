import { readFileSync } from "node:fs";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { providerContext, unlistedLevels } from "../src/models/resolve.ts";
import { API_URL, MAX_DOWNLOAD_BYTES, MODELS_URL, type CatalogProvider } from "../src/providers/catalog-reduction.ts";
import { catalogSchedule, refreshCatalog, registerCatalogRefresh } from "../src/providers/catalog-refresh.ts";
import { catalogue, catalogueModels, replaceCatalogue } from "../src/providers/catalogue.ts";
import * as hints from "../src/providers/hint-index.ts";
import { modelHints } from "../src/providers/hints.ts";
import { SNAPSHOT } from "./helpers/catalog.ts";

const providers: CatalogProvider[] = JSON.parse(readFileSync(new URL("../src/providers/provider-catalog.json", import.meta.url), "utf8"));
const address = "https://added.example.org";
const added = "added-only-by-refresh";
const entry = { name: "Added", modalities: { input: ["text", "image"], output: ["text"] }, reasoning: true, tool_call: true, limit: { context: 120000 } };

/**
 * Reconstruct the two inputs from today's snapshots. Keep every ability and every provider's ids so that an
 * addition goes through the same checks as a live refresh and still does after the daily job changes the files.
 */
const models = Object.fromEntries(SNAPSHOT.map((m) => [`${m.lab}/${m.id}`, {
  name: m.name,
  modalities: {
    input: ["text", m.vision && "image", m.pdf && "pdf", m.audioIn && "audio", m.videoIn && "video"].filter(Boolean),
    output: [m.chat && "text", m.imageOut && "image", m.videoOut && "video", m.audioOut && "audio"].filter(Boolean),
  },
  reasoning: m.reasoning,
  tool_call: m.tools,
  limit: { context: m.contextTokens },
}]));
const api = Object.fromEntries(providers.map((p) => [p.id, { api: `https://${p.hosts[0]}`, models: Object.fromEntries(p.models.map((id) => [id, {}])) }]));
const nextModels = { ...models, ["added/" + added]: entry };
const nextApi = { ...api, added: { api: address, models: { [added]: { reasoning_options: [{ type: "effort", values: ["max"] }] } } } };
const serve = (first: unknown, second: unknown): typeof fetch => async (url) => {
  if (url === MODELS_URL) return Response.json(first);
  if (url === API_URL) return Response.json(second);
  throw new Error("unexpected request");
};
const listed = providers.reduce((n, p) => n + p.models.length, 0);
const moreListings = (count: number, width: number) => ({
  ...api, extra: { models: Object.fromEntries(Array.from({ length: count }, (_, i) => [String(i).padEnd(width, "x"), {}])) },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  replaceCatalogue(SNAPSHOT, providers);
});

describe("the catalogue in this process", () => {
  it("publishes the rounded lower quartile of chat windows with the hints and leaves a fixed fallback alone", async () => {
    const unknown = { name: "absent-from-both" };
    expect(providerContext({}, unknown)).toBe(131_000);
    const changed = Object.fromEntries(Object.entries(models).map(([key, m]) => [
      key, { ...m, limit: { context: m.modalities.output.includes("text") ? 96_789 : 1000 } },
    ]));
    const warn = vi.fn();
    await refreshCatalog(serve(changed, api), { warn }, new AbortController().signal);
    expect(warn).not.toHaveBeenCalled();
    expect(providerContext({}, unknown)).toBe(96_000);
    expect(providerContext({ providerDefaultContextTokens: 24_000 }, unknown)).toBe(24_000);
    expect(() => replaceCatalogue([], providers)).toThrow();
    expect(providerContext({}, unknown)).toBe(96_000);
  });

  it("counts only chat models that give a window and keeps the last size when none do", () => {
    const sizes = [6000, 15_999, 30_000, 50_000, 70_000, 80_000, 90_000, 100_000];
    const few = SNAPSHOT.map(({ contextTokens, ...m }) =>
      !m.chat ? { ...m, contextTokens: 1000 } : sizes.length === 0 ? m : { ...m, contextTokens: sizes.pop() });
    replaceCatalogue(few, providers);
    expect(providerContext({}, { name: added })).toBe(15_000);
    expect(() => replaceCatalogue(SNAPSHOT.map(({ contextTokens, ...m }) => m), providers)).toThrow();
    expect(providerContext({}, { name: added })).toBe(15_000);
  });

  it("starts on the vendored files and publishes both indexes only after the second document arrives", async () => {
    expect(modelHints(SNAPSHOT[0]!.id).known).toBe(true);
    expect(catalogueModels(`https://${providers[0]!.hosts[0]}`)).toContain(providers[0]!.models[0]);
    const stored = { name: added };
    const config = { providerDefaultContextTokens: 16000 };
    expect(providerContext(config, stored)).toBe(16000);
    expect(unlistedLevels("openai_chat", added)).not.toContain("max");
    const warn = vi.fn();
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      expect(modelHints(added).known).toBe(false);
      expect(catalogueModels(address)).toBeNull();
      return serve(nextModels, nextApi)(url);
    });
    await refreshCatalog(fetcher, { warn }, new AbortController().signal);
    expect(warn).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([MODELS_URL, API_URL]);
    expect(modelHints(added)).toMatchObject({ known: true, vision: true, contextTokens: 120000, reportedTools: true, reasoningLevels: ["max"] });
    expect(modelHints(added + "-latest").reportedTools).toBe(true);
    expect(providerContext(config, stored)).toBe(120000);
    expect(providerContext(config, { ...stored, contextTokens: 32000 })).toBe(32000);
    expect(unlistedLevels("openai_chat", added)).toContain("max");
    expect(catalogueModels(address)).toEqual([added]);
  });

  it("refuses many long distinct ids before building a trie and keeps the last good pair with one warning", async () => {
    const warn = vi.fn();
    await refreshCatalog(serve(nextModels, nextApi), { warn }, new AbortController().signal);
    expect(warn).not.toHaveBeenCalled();
    const before = catalogue();
    const index = vi.spyOn(hints, "indexHints").mockImplementation(() => { throw new Error("unexpected index"); });
    // Even the reducer accepts each id on its own. Put the number first so almost none of the steps after it
    // can be shared. The count still fits, and every old entry is there so all the change checks would pass.
    const extra = Object.fromEntries(Array.from({ length: 2 * SNAPSHOT.length }, (_, i) => [`lab/${String(i).padEnd(96, "x")}`, entry]));
    const large = { ...nextModels, ...extra };
    expect(Buffer.byteLength(JSON.stringify(large))).toBeLessThan(MAX_DOWNLOAD_BYTES);
    const fetcher = vi.fn<typeof fetch>(serve(large, nextApi));
    await refreshCatalog(fetcher, { warn }, new AbortController().signal);
    expect(warn.mock.calls).toEqual([[{ metric: "catalog_refresh", code: "oversize", models: before.models.length, providers: before.providers.length }]]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(index).not.toHaveBeenCalled();
    expect(catalogue() === before).toBe(true);
    expect(modelHints(added).known).toBe(true);
    expect(catalogueModels(address)).toEqual([added]);
  });

  it("runs the change checks before building either replacement index", async () => {
    const index = vi.spyOn(hints, "indexHints");
    expect(() => replaceCatalogue([], providers)).toThrow();
    expect(index).not.toHaveBeenCalled();
  });

  it("counts escaped characters once and ignores punctuation inside a quoted field", async () => {
    const warn = vi.fn();
    const extra = { ...entry, note: '"\\,{}[]\n'.repeat(512) };
    await refreshCatalog(serve({ ...nextModels, ["added/" + added]: extra }, nextApi), { warn }, new AbortController().signal);
    expect(warn).not.toHaveBeenCalled();
    expect(modelHints(added).known).toBe(true);
  });

  it.each([
    ["invalid JSON", "json", async () => new Response("{")],
    ["a bad root", "schema", serve([], {})],
    ["a missing required field on one model", "schema", serve({ ...models, "added/broken": { ...entry, modalities: undefined } }, api)],
    ["a provider losing its address", "schema", serve(models, { ...api, added: { models: { [added]: {} } } })],
    ["a bad provider model", "schema", serve(models, { ...api, added: { api: address, models: { [added]: null } } })],
    ["a missing lab", "schema", serve({ ...models, "/broken": entry }, api)],
    ["too many models", "oversize", serve(Object.fromEntries(Array.from({ length: 4 * (SNAPSHOT.length + 1) + 1 }, (_, i) => [`lab/${i}`, entry])), api)],
    ["a long model key", "oversize", serve({ ...models, [`lab/${"x".repeat(201)}`]: entry }, api)],
    ["a long name before trimming", "oversize", serve({ ...models, "lab/new": { ...entry, name: "x".padEnd(301) } }, api)],
    ["a long string in a list", "oversize", serve({ ...models, "lab/new": { ...entry, modalities: { input: ["x".repeat(4097)], output: [] } } }, api)],
    ["a long id in a provider record", "oversize", serve(models, { ...api, extra: { models: { short: { id: "x".repeat(201) } } } })],
    ["too many providers", "oversize", serve(models, Object.fromEntries(Array.from({ length: 4 * (providers.length + 1) + 1 }, (_, i) => [i, { models: {} }])))],
    ["a long provider id", "oversize", serve(models, { ...api, ["x".repeat(201)]: { models: {} } })],
    ["a long provider model id even without an address", "oversize", serve(models, { ...api, extra: { models: { ["x".repeat(201)]: {} } } })],
    ["too many provider models across addresses", "oversize", serve(models, moreListings(20_001 - listed, 1))],
    ["too many characters across provider model ids", "oversize", serve(models, moreListings(6000, 128))],
    ["an oversized list in one entry", "oversize", serve({ ...models, "lab/new": { ...entry, modalities: { input: Array(100_000).fill(""), output: [] } } }, api)],
    ["too few models", "guard", serve({ ["added/" + added]: entry }, api)],
    ["too few providers", "guard", serve(models, {})],
    ["an HTTP error", "http", async () => new Response(null, { status: 503 })],
    ["an oversized document without a content length", "oversize", async () => new Response("123456789"), 8],
    ["a stalled body", "timeout", async () => new Response(new ReadableStream())],
    ["a fetch that never settles", "timeout", () => new Promise<Response>(() => {})],
    ["a network failure", "network", async () => { throw new Error("not for the log"); }],
  ] as const)("keeps the last good pair and logs once after %s", async (_why, code, fetcher, maxBytes: number = MAX_DOWNLOAD_BYTES) => {
    const warn = vi.fn();
    // A return to the vendored pair would lose the new entries too.
    await refreshCatalog(serve(nextModels, nextApi), { warn }, new AbortController().signal);
    expect(warn).not.toHaveBeenCalled();
    vi.useFakeTimers();
    const pending = refreshCatalog(fetcher, { warn }, new AbortController().signal, { timeoutMs: 500, maxBytes });
    await vi.advanceTimersByTimeAsync(501);
    await pending;
    expect(warn.mock.calls).toEqual([[{ metric: "catalog_refresh", code, models: SNAPSHOT.length + 1, providers: providers.length + 1 }]]);
    expect(modelHints(added).contextTokens).toBe(120000);
    expect(catalogueModels(address)).toEqual([added]);
  });
});

describe("the catalogue timer", () => {
  const intervalMs = 3_600_000;
  const config = { enabled: true, intervalMs };

  it("defaults to an hour and accepts only a switch and a bounded whole interval", () => {
    const base = { DATABASE_URL: "unused", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "a".repeat(32), PROVIDER_KEY_SECRET: "b".repeat(32) };
    expect(loadConfig(base).catalogRefresh).toEqual(config);
    const changed = { enabled: false, intervalMs: 60000 };
    expect(loadConfig({ ...base, CATALOG_REFRESH: JSON.stringify(changed) }).catalogRefresh).toEqual(changed);
    for (const value of [{ enabled: 1 }, { intervalMs: 59999 }, { intervalMs: 60000.5 }, { intervalMs: 86400001 }, { url: "" }]) {
      expect(() => loadConfig({ ...base, CATALOG_REFRESH: JSON.stringify(value) })).toThrow(/CATALOG_REFRESH/);
    }
  });

  it("does no work under test without an injected fetcher or when switched off", async () => {
    vi.useFakeTimers();
    const app = Fastify();
    const fetcher = vi.fn<typeof fetch>();
    registerCatalogRefresh(app, config, true);
    registerCatalogRefresh(app, { ...config, enabled: false }, true, fetcher);
    await app.ready();
    expect(vi.getTimerCount()).toBe(0);
    await app.close();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("spreads the first downloads across the minute after readiness even when replicas start together", async () => {
    vi.useFakeTimers();
    const first = Fastify();
    const second = Fastify();
    const early = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    const late = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    registerCatalogRefresh(first, config, true, early, () => 0.25);
    registerCatalogRefresh(second, config, true, late, () => 0.75);
    await Promise.all([first.ready(), second.ready()]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(early).not.toHaveBeenCalled();
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(early).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(late).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(late).toHaveBeenCalledTimes(1);
    await Promise.all([first.close(), second.close()]);
  });

  it("cancels the first download if the app closes during the initial wait", async () => {
    vi.useFakeTimers();
    const app = Fastify();
    const fetcher = vi.fn<typeof fetch>();
    registerCatalogRefresh(app, config, true, fetcher, () => 0.5);
    await app.ready();
    await vi.advanceTimersByTimeAsync(1);
    await app.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("lets the app start, tries again with jitter after failure and stops when the app closes", async () => {
    vi.useFakeTimers();
    const app = Fastify();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    registerCatalogRefresh(app, config, true, fetcher, () => 0);
    await app.ready();
    expect(fetcher).not.toHaveBeenCalled();
    // Once at start: 模型与功能 can say when an unknown price is looked up (`catalogSchedule`).
    expect(catalogSchedule().nextAt?.getTime()).toBe(Date.now());
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(catalogSchedule().lastAt?.getTime()).toBe(Date.now());
    expect(catalogSchedule().nextAt?.getTime()).toBe(Date.now() + intervalMs * 0.95);
    await vi.advanceTimersByTimeAsync(intervalMs * 0.95 - 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await app.close();
    await vi.advanceTimersByTimeAsync(intervalMs * 2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("repeats a successful refresh and forgets ids removed from both indexes", async () => {
    vi.useFakeTimers();
    const app = Fastify();
    const fetcher = vi.fn<typeof fetch>(serve(nextModels, nextApi));
    registerCatalogRefresh(app, config, true, fetcher, () => 0);
    await app.ready();
    await vi.advanceTimersByTimeAsync(0);
    expect(modelHints(added).known).toBe(true);
    expect(catalogueModels(address)).toEqual([added]);
    fetcher.mockImplementation(serve(models, api));
    await vi.advanceTimersByTimeAsync(intervalMs * 1.05);
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(modelHints(added).known).toBe(false);
    expect(catalogueModels(address)).toBeNull();
    await app.close();
  });

  it("aborts a refresh already in flight without logging a failure or starting another", async () => {
    vi.useFakeTimers();
    const app = Fastify();
    const warn = vi.spyOn(app.log, "warn");
    const fetcher = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    registerCatalogRefresh(app, config, true, fetcher, () => 0);
    await app.ready();
    await vi.advanceTimersByTimeAsync(0);
    await app.close();
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(intervalMs * 2);
    expect(warn).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
