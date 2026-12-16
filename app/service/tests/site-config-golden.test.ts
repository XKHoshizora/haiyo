import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { draftLookDescription, lookWriterModel } from "../src/agents/look-writer.ts";
import type { SiteModel } from "../src/config.ts";
import { memoryCall, memoryModel } from "../src/memory/call.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { publishSite, readLive } from "../src/site-config.ts";
import { bodyOf, deploymentRoutes, lockSite, moveIn } from "../src/site-store.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { jpegWithGps } from "./helpers/images.ts";
import { protocolStub, type ProtocolStub } from "./helpers/models.ts";

/**
 * The golden test of docs/design/2026-12-16-admin-models-and-services.md §5 "First start after 153": the same environment with the back
 * office's tables EMPTY gives the deployment's configuration exactly — and after every deployment route is moved in (搬进后台: each a
 * connection of the back office, its models entries with their routes, its key copied into its own slot), a list deep-equal but for
 * where each key is kept, and THE SAME REQUEST BYTES for every job:
 * a reply on each site model, and the jobs themselves as they run — a memory call (`memoryCall`) and a look description (看图重写,
 * `draftLookDescription`) —, each through its own code, not a call made up to look like it. Only where each value comes from changed; nothing is sent elsewhere,
 * with another key, or otherwise. (The jobs are pinned at that first publication to what they used: the same models.)
 */

let stub: ProtocolStub;
const env: Record<string, string> = { GOLDEN_KEY_A: "golden-key-a-000000000000", GOLDEN_KEY_B: "golden-key-b-111111111111" };
/** The deployment's list, at the local stub (plain http: put past `loadConfig`'s https rule, as the harness's `config` does). */
const configured: { siteModels: SiteModel[] } = { siteModels: [] };
beforeAll(async () => {
  stub = await protocolStub();
  const at = stub.baseUrl;
  configured.siteModels = [
    { id: "golden/chat", label: "Golden chat", tier: "free", protocol: "openai_chat", baseUrl: at, apiKeyEnv: "GOLDEN_KEY_A", model: "chat-1", inputMicroPerToken: 150, outputMicroPerToken: 600, maxOutputTokens: 2048, contextTokens: 32000, vision: true, pdf: false, reasoning: ["none", "low"], thinkingSwitch: true, tools: true },
    { id: "golden/claude", label: "Golden claude", tier: "paid", protocol: "anthropic", baseUrl: at, apiKeyEnv: "GOLDEN_KEY_A", model: "claude-1", inputMicroPerToken: 3000, outputMicroPerToken: 15000, maxOutputTokens: 8192, contextTokens: 200000, vision: true, pdf: true, reasoning: ["low", "medium", "high"], tools: true },
    { id: "golden/gem", label: "Golden gem", tier: "free", protocol: "gemini", baseUrl: at, apiKeyEnv: "GOLDEN_KEY_B", model: "gem-1", inputMicroPerToken: 100, outputMicroPerToken: 400, maxOutputTokens: 4096, contextTokens: 64000, vision: false, pdf: false, reasoning: [], tools: false },
  ];
});
afterAll(async () => {
  await stub?.close();
});
const { blobs } = useProbeBlobs("af-golden-");
const { app, db } = useApp({ agentWorker: false, allowInsecureLocal: true, env, config: configured, blobs });
const never = new AbortController().signal;

/** What a call sends: its method, path, the key's header and the body exactly as it arrived. */
interface Sent {
  method: string;
  path: string;
  key: string | undefined;
  raw: string;
}

/** The one request `stub` received, as it arrived. */
function sentNow(): Sent {
  expect(stub.requests).toHaveLength(1);
  const req = stub.requests[0]!;
  const key = req.headers.authorization ?? req.headers["x-api-key"] ?? req.headers["x-goog-api-key"];
  return { method: req.method, path: req.path, key: Array.isArray(key) ? key.join(",") : key, raw: req.raw };
}

/** The memory job as it runs (`memoryCall`: its model, its key, its request), the upstream's bytes recorded. */
async function memorySent(ownerId: string): Promise<Sent> {
  stub.reset();
  await memoryCall({ db, config: app.deps.config, models: app.deps.models, log: app.log, inFlight: new Set() }, ownerId, { system: "the golden memory text", user: "你好，golden", maxOutputTokens: 64 }, never);
  return sentNow();
}

/** The look job as it runs (看图重写 on an Agent's look: `draftLookDescription`), the upstream's bytes recorded. */
async function lookSent(owner: Actor, agentId: string): Promise<Sent> {
  stub.reset();
  await draftLookDescription({ db, config: app.deps.config, models: app.deps.models, blobs, log: app.log }, owner.id, agentId, never);
  return sentNow();
}

/** One call on the site model `id` as a reply resolves it, the upstream's bytes recorded (whatever it answered). */
async function sentOn(id: string, ownerId: string): Promise<Sent> {
  stub.reset();
  const resolved = await resolveModel(db, app.deps.config, { model: { source: "site", id }, ownerId, reasoning: "low" });
  expect(resolved).not.toBeNull();
  const stream = app.deps.models.stream({
    ...resolved!.call,
    system: "the golden system text",
    messages: [{ role: "user", parts: [{ type: "text", text: "你好，golden" }] }],
    reasoning: resolved!.reasoning,
    signal: AbortSignal.timeout(10_000),
  });
  try {
    for await (const _ of stream) {
      // drained
    }
  } catch {
    // (What it answered does not matter here: only what was sent.)
  }
  const req = stub.requests[0]!;
  const key = req.headers.authorization ?? req.headers["x-api-key"] ?? req.headers["x-goog-api-key"];
  return { method: req.method, path: req.path, key: Array.isArray(key) ? key.join(",") : key, raw: req.raw };
}

/** Everything the configuration says and sends: the list, the jobs' models, each use's key, and every job's request bytes. */
async function snapshot(owner: Actor, agentId: string) {
  const config = app.deps.config;
  const list: SiteModel[] = structuredClone(config.siteModels);
  const jobs = { memory: memoryModel(config)?.id ?? null, look: lookWriterModel(config)?.id ?? null };
  const keys = Object.fromEntries(app.deps.siteKeys.uses().map((u) => [u.slot, app.deps.siteKeys.siteKey(u.slot)]));
  const replies: Record<string, Sent> = {};
  for (const m of config.siteModels) replies[m.id] = await sentOn(m.id, owner.id);
  return { list, jobs, keys, replies, memory: await memorySent(owner.id), look: await lookSent(owner, agentId) };
}

describe("golden: the back office's tables change nothing until it publishes, and moving every route in changes nothing either", () => {
  it("empty tables: the deployment's list exactly, no jobs pinned; after 搬进后台 of every route: a deep-equal list, the same jobs, keys and request bytes", async () => {
    const owner = await signUp(app, "golden");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "golden/chat" } });
    const put = await app.inject({ method: "PUT", url: `/api/agents/${agent.id}/look`, headers: { cookie: owner.cookie, "content-type": "image/jpeg" }, payload: await jpegWithGps(400, 300) });
    expect(put.statusCode).toBe(200);
    const config = app.deps.config;
    await publishSite(db, config);
    expect(await readLive(db)).toBeNull();
    expect(config.siteJobs).toBeUndefined();
    expect(config.siteModels).toEqual(configured.siteModels);
    const before = await snapshot(owner, agent.id);
    expect(before.jobs).toEqual({ memory: "golden/gem", look: "golden/chat" });

    // 搬进后台, one route after the other, as the command does (under the lock, the jobs pinned at the first publication).
    const routes = deploymentRoutes(config, bodyOf(await readLive(db)));
    expect(routes.map((r) => [r.protocol, r.variable, r.models])).toEqual([
      ["openai_chat", "GOLDEN_KEY_A", ["golden/chat"]],
      ["anthropic", "GOLDEN_KEY_A", ["golden/claude"]],
      ["gemini", "GOLDEN_KEY_B", ["golden/gem"]],
    ]);
    for (const route of routes) {
      const rows = await db.tx(async (t) => {
        await lockSite(t);
        return (await moveIn(t, config, app.deps.siteKeys, bodyOf(await readLive(t)), route, "1")).rows;
      });
      for (const row of rows) app.deps.siteKeys.stored(row);
      await publishSite(db, config);
    }
    expect((await db.query("select count(*)::int as n from site_connections where variable is not null")).rows[0]).toEqual({ n: 3 });
    expect(deploymentRoutes(config, bodyOf(await readLive(db)))).toEqual([]);
    expect(config.siteJobs).toEqual({ memory: "golden/gem", look: "golden/chat" });

    const after = await snapshot(owner, agent.id);
    // The same list but for where each key is kept: a copy in its connection's own slot, one per route — the two routes that read
    // GOLDEN_KEY_A each have theirs.
    expect(isDeepStrictEqual(after.list.map(({ keySlot: _slot, ...m }) => m), before.list.map(({ apiKeyEnv: _variable, ...m }) => m))).toBe(true);
    const slots = after.list.map((m) => m.keySlot);
    expect([slots.every((s) => s?.startsWith("connection:")), new Set(slots).size]).toEqual([true, 3]);
    expect(slots.map((s) => app.deps.siteKeys.siteKey(s!))).toEqual([env.GOLDEN_KEY_A, env.GOLDEN_KEY_A, env.GOLDEN_KEY_B]);
    expect(after.jobs).toEqual(before.jobs);
    expect(after.keys).toEqual(before.keys);
    expect(after.replies).toEqual(before.replies);
    expect(after.memory).toEqual(before.memory);
    expect(after.look).toEqual(before.look);
    // (And the bytes are real requests: each key went to its own model, each protocol to its own path.)
    expect(before.replies["golden/chat"]!.path).toBe("/v1/chat/completions");
    expect(before.replies["golden/claude"]!.key).toBe(env.GOLDEN_KEY_A);
    expect(before.replies["golden/gem"]!.key).toBe(env.GOLDEN_KEY_B);
    expect(before.memory.raw).toContain("the golden memory text");
    expect(before.look.raw).toContain("image");
  });

  it("a model 站点模型 had changed (version 1 of migration 153) keeps its values in effect when its route is moved in", async () => {
    const config = app.deps.config;
    await db.query("insert into site_versions (body, audit_id) values ($1::jsonb, 1)", [
      JSON.stringify({ models: [{ id: "golden/claude", label: "改过的名字", inputMicroPerToken: 2500, audience: "no_new" }], jobs: {} }),
    ]);
    await publishSite(db, config);
    const changed = structuredClone(config.siteModels);
    expect(changed.find((m) => m.id === "golden/claude")).toMatchObject({ label: "改过的名字", inputMicroPerToken: 2500, offShelf: true });
    const route = deploymentRoutes(config, bodyOf(await readLive(db))).find((r) => r.models.includes("golden/claude"))!;
    const rows = await db.tx(async (t) => {
      await lockSite(t);
      return (await moveIn(t, config, app.deps.siteKeys, bodyOf(await readLive(t)), route, "2")).rows;
    });
    for (const row of rows) app.deps.siteKeys.stored(row);
    await publishSite(db, config);
    const unkeyed = (list: SiteModel[]) => list.map(({ apiKeyEnv: _variable, keySlot: _slot, ...m }) => m);
    expect(isDeepStrictEqual(unkeyed(config.siteModels), unkeyed(changed))).toBe(true);
    expect((await readLive(db))!.body.models.find((e) => e.id === "golden/claude")).toMatchObject({ audience: "no_new", route: { model: "claude-1" } });
  });
});
