import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { lookWriterModel } from "../src/agents/look-writer.ts";
import type { SiteModel } from "../src/config.ts";
import { memoryModel } from "../src/memory/call.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { sealSiteKey } from "../src/providers/crypto.ts";
import { buildSite, parseBody, publishSite, readLive, type SiteBody, type SiteConnection } from "../src/site-config.ts";
import { connectionSlot } from "../src/site-keys.ts";
import { offeredTo, onShelf } from "../src/site-models.ts";
import { pinnedJobs } from "../src/site-store.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * What the back office says of the site's models becomes the list the site uses (src/site-config.ts, docs/design/2026-12-16-admin-models-
 * and-services.md §5): each entry checked alone, a model of a connection built from its route alone, whom a model is offered to, the jobs
 * pinned and what gives way when what they name is gone — and migration 155, which copies 站点模型's changes in as version 1.
 */

const DEPLOYED: SiteModel[] = [
  { id: "d/free", label: "Free", tier: "free", protocol: "openai_chat", baseUrl: "https://api.d.example/v1", apiKeyEnv: "SC_KEY", model: "free-1", inputMicroPerToken: 100, outputMicroPerToken: 400, maxOutputTokens: 2048, contextTokens: 32000, vision: true, pdf: false, reasoning: [], tools: true },
  { id: "d/paid", label: "Paid", tier: "paid", protocol: "anthropic", baseUrl: "https://api.e.example", apiKeyEnv: "SC_KEY", model: "paid-1", inputMicroPerToken: 3000, outputMicroPerToken: 15000, maxOutputTokens: 8192, contextTokens: 200000, vision: true, pdf: true, reasoning: ["low", "high"], tools: true },
];
const CONNECTION: SiteConnection = {
  id: "0b5f3c1e-7a2d-4c1f-9e3b-5d6a7b8c9d0e",
  vendor: "zhipu_zai",
  name: "Z.ai",
  protocol: "openai_chat",
  baseUrl: "https://api.z.ai/api/paas/v4",
  keyOrigins: ["https://api.z.ai"],
  slot: "connection:0b5f3c1e-7a2d-4c1f-9e3b-5d6a7b8c9d0e",
  variable: null,
  listing: ["glm-5.3-flash"],
  revision: 1,
  createdAt: new Date(0),
};
const ROUTE = { connection: CONNECTION.id, model: "glm-5.3-flash", contextTokens: 128000, maxOutputTokens: 8192, vision: false, pdf: false, reasoning: ["none" as const, "low" as const], thinkingSwitch: true, tools: true, official: { input: 0.15, output: 0.5 } };
const ADDED = { id: "zhipu_zai/glm-5.3-flash", label: "GLM-5.3-Flash", tier: "free" as const, inputMicroPerToken: 150, outputMicroPerToken: 500, route: ROUTE };

describe("the builder: the deployment's list, the live version and the connections", () => {
  it("no version: the deployment's list as it is, and no jobs", () => {
    const built = buildSite(DEPLOYED, null, []);
    expect(built.models).toEqual(DEPLOYED);
    expect(built.jobs).toBeNull();
  });

  it("an entry of a deployment's model changes only its name, tier, prices and whom it is offered to; a model of a connection comes after them, from its route alone, with its connection's slot", () => {
    const me = randomUUID();
    const body: SiteBody = {
      models: [{ id: "d/paid", label: "改名", audience: "no_new" }, { ...ADDED, audience: "me", me }],
      jobs: { memory: "zhipu_zai/glm-5.3-flash", look: "d/free" },
    };
    const built = buildSite(DEPLOYED, body, [CONNECTION]);
    expect(built.models.map((m) => m.id)).toEqual(["d/free", "d/paid", "zhipu_zai/glm-5.3-flash"]);
    expect(built.models[0]).toBe(DEPLOYED[0]);
    expect(built.models[1]).toEqual({ ...DEPLOYED[1], label: "改名", offShelf: true });
    expect(built.models[2]).toEqual({
      id: "zhipu_zai/glm-5.3-flash", label: "GLM-5.3-Flash", tier: "free", protocol: "openai_chat", baseUrl: CONNECTION.baseUrl, keySlot: CONNECTION.slot, model: "glm-5.3-flash",
      inputMicroPerToken: 150, outputMicroPerToken: 500, maxOutputTokens: 8192, contextTokens: 128000, vision: false, pdf: false, reasoning: ["none", "low"], thinkingSwitch: true, tools: true, onlyFor: [me],
    });
    // (A job never names a model only the operator may choose: memory's gives way.)
    expect(built.jobs).toEqual({ look: "d/free" });
    expect(built.dropped.jobs).toEqual(["memory"]);
    // Whom it is offered to: everybody, nobody new, only one person.
    expect([onShelf(built.models[0]!), onShelf(built.models[1]!), onShelf(built.models[2]!)]).toEqual([true, false, false]);
    expect([offeredTo(built.models[2]!, me), offeredTo(built.models[2]!, randomUUID()), offeredTo(built.models[1]!, me)]).toEqual([true, false, false]);
  });

  it("a missing connection gives way to the deployment at its own price in both directions", () => {
    const priced = DEPLOYED[1]!;
    const zero = { tier: "none" as const, inputMicroPerToken: 0, outputMicroPerToken: 0 };
    const local = { ...priced, ...zero, model: "local" };
    const offer = { ...ADDED, id: priced.id };
    const unpriced = { ...offer, ...zero, route: { ...ROUTE, model: "local", official: { input: 0, output: 0 } } };
    for (const [deployment, entry] of [[priced, unpriced], [local, offer]] as const) {
      const body = parseBody({ models: [entry], jobs: {} });
      expect(buildSite([deployment], body, [CONNECTION]).models[0]).toMatchObject({ tier: entry.tier, inputMicroPerToken: entry.inputMicroPerToken });
      expect(buildSite([deployment], body, []).models).toEqual([deployment]);
    }
    expect(parseBody({ models: [{ ...offer, tier: "none" }], jobs: {} }).models).toEqual([]);
  });

  it("what is gone gives way: a model whose connection is not there is the deployment's (or not offered), a job naming no model — or the look one that cannot see — is none", () => {
    const body: SiteBody = { models: [{ ...ADDED, id: "d/free" }, ADDED], jobs: { memory: "gone", look: "zhipu_zai/glm-5.3-flash" } };
    const built = buildSite(DEPLOYED, body, []);
    expect(built.models).toEqual(DEPLOYED);
    expect(built.jobs).toEqual({});
    expect(built.dropped).toEqual({ entries: ["d/free", "zhipu_zai/glm-5.3-flash"], jobs: ["memory", "look"] });
  });

  it("each stored entry is read alone: one the schema refuses, or a second of an id, is left out with one line; the others apply", () => {
    const lines: string[] = [];
    const body = parseBody(
      {
        models: [
          { id: "d/free", label: "好" },
          { id: "d/free", label: "第二个" },
          { id: "d/paid", inputMicroPerToken: -1 },
          { id: "d/paid", audience: "me" },
          { ...ADDED, tier: undefined },
          { id: "x", surprise: true },
          ADDED,
        ],
        jobs: { memory: 3 },
      },
      { warn: (_d, msg) => void lines.push(msg) },
    );
    expect(body.models.map((m) => m.id)).toEqual(["d/free", "zhipu_zai/glm-5.3-flash"]);
    expect(body.models[0]).toEqual({ id: "d/free", label: "好" });
    expect(body.jobs).toEqual({});
    expect(lines).toHaveLength(6);
    expect(parseBody(null).models).toEqual([]);
  });
});

describe("the running list", () => {
  const url = testDatabaseUrl();
  const { app, db } = useApp({
    agentWorker: false,
    env: { SC_KEY: "sc-deploy-key-0000000000", SITE_MODELS: JSON.stringify(DEPLOYED.map(({ tools: _t, ...m }) => m)), LOOK: JSON.stringify({ model: "nowhere" }) },
  });
  afterAll(async () => {
    await runMigrations(url, { quiet: true });
  });

  const connect = async (c: SiteConnection = CONNECTION) => {
    await db.query(
      "insert into site_connections (id, vendor, name, protocol, base_url, key_origins, slot, variable, listing, audit_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, 1)",
      [c.id, c.vendor, c.name, c.protocol, c.baseUrl, c.keyOrigins, c.slot, c.variable, JSON.stringify(c.listing)],
    );
    await db.query("insert into site_secrets (name, sealed, last4, audit_id) values ($1, $2, null, 1)", [c.slot, sealSiteKey("zai-connection-key-123456", app.deps.config.providerKeySecret, c.slot)]);
    await app.deps.siteKeys.reload();
  };
  const publishBody = async (body: SiteBody) => {
    await db.query("insert into site_versions (body, audit_id) values ($1::jsonb, 1)", [JSON.stringify(body)]);
    await publishSite(db, app.deps.config);
  };

  it("starts though LOOK names no site model (only its starting value now); a connection's model is called at its address with its own key, held to its origin", async () => {
    expect(app.deps.config.look.model).toBe("nowhere");
    expect(lookWriterModel(app.deps.config)).toBeNull();
    await connect();
    await publishBody({ models: [ADDED], jobs: {} });
    const owner = (await signUp(app, "scowner")).id;
    const resolved = await resolveModel(db, app.deps.config, { model: { source: "site", id: ADDED.id }, ownerId: owner });
    expect(resolved?.call).toMatchObject({ protocol: "openai_chat", baseUrl: CONNECTION.baseUrl, apiKey: "zai-connection-key-123456", keyOrigins: ["https://api.z.ai"], model: "glm-5.3-flash", thinkingSwitch: true, upstreamId: `site:${ADDED.id}` });
    // A deployment model's call carries its own address's origin.
    expect((await resolveModel(db, app.deps.config, { model: { source: "site", id: "d/free" }, ownerId: owner }))?.call.keyOrigins).toEqual(["https://api.d.example"]);
    // A connection's key is the table's alone: no variable answers for it.
    await db.query("delete from site_secrets where name = $1", [CONNECTION.slot]);
    await app.deps.siteKeys.reload();
    expect(await resolveModel(db, app.deps.config, { model: { source: "site", id: ADDED.id }, ownerId: owner })).toBeNull();
    expect(app.deps.siteKeys.siteKey(connectionSlot(randomUUID()))).toBeNull();
  });

  it("GET /api/models: a model offered only to the operator is a choice for that person alone; one offered to no new people is listed apart", async () => {
    const mine = await signUp(app, "scmine");
    const other = await signUp(app, "scother");
    await connect();
    await publishBody({ models: [{ ...ADDED, audience: "me", me: mine.id }, { id: "d/paid", audience: "no_new" }], jobs: {} });
    const listed = async (who: typeof mine) => {
      const r = await app.inject({ method: "GET", url: "/api/models", headers: { cookie: who.cookie } });
      expect(r.statusCode).toBe(200);
      const json = r.json() as { siteModels: Array<{ id: string }>; offShelfModels: Array<{ id: string }> };
      return { on: json.siteModels.map((m) => m.id), off: json.offShelfModels.map((m) => m.id) };
    };
    expect(await listed(mine)).toEqual({ on: ["d/free", ADDED.id], off: ["d/paid"] });
    expect(await listed(other)).toEqual({ on: ["d/free"], off: ["d/paid", ADDED.id] });
  });

  it("the jobs: EVERY one pinned at the first publication to what it uses now (none: null); then the pin wins over the cheapest, and a pin naming what is gone gives way to the deployment's choice", async () => {
    const config = app.deps.config;
    expect(memoryModel(config)?.id).toBe("d/free");
    // (Looks use none: LOOK names no seeing site model.)
    expect(pinnedJobs({}, config)).toEqual({ memory: "d/free", look: null });
    await connect();
    // A cheaper free model offered, and one that sees: with the jobs pinned, notes and looks do not go there by themselves.
    await publishBody({ models: [{ ...ADDED, inputMicroPerToken: 1, outputMicroPerToken: 1, route: { ...ROUTE, vision: true } }], jobs: pinnedJobs({}, config) });
    expect(config.siteJobs).toEqual({ memory: "d/free", look: null });
    expect(memoryModel(config)?.id).toBe("d/free");
    expect(lookWriterModel(config)).toBeNull();
    await publishBody({ models: [ADDED], jobs: { memory: ADDED.id, look: "d/paid" } });
    expect(memoryModel(config)?.id).toBe(ADDED.id);
    expect(lookWriterModel(config)?.id).toBe("d/paid");
    await publishBody({ models: [], jobs: { memory: ADDED.id } });
    expect(config.siteJobs).toEqual({});
    expect(memoryModel(config)?.id).toBe("d/free");
  });

  it("a job never resolves to a model only the operator may choose: not by its pin, not by MEMORY.model, not as the cheapest", async () => {
    const config = app.deps.config;
    const me = (await signUp(app, "scjobme")).id;
    await connect();
    // The cheapest free model, offered to the operator alone, and named by a pin: neither the pin nor the cheapest takes it.
    await publishBody({ models: [{ ...ADDED, inputMicroPerToken: 1, outputMicroPerToken: 1, audience: "me", me }], jobs: { memory: ADDED.id } });
    expect(config.siteJobs).toEqual({});
    expect(memoryModel(config)?.id).toBe("d/free");
    expect(memoryModel({ ...config, memory: { ...config.memory, model: ADDED.id } })?.id).toBe("d/free");
  });

  it("versions sort as numbers: the tenth and later are live in their turn", async () => {
    for (let n = 1; n <= 11; n += 1) await db.query("insert into site_versions (body, audit_id) values ($1::jsonb, 1)", [JSON.stringify({ models: [{ id: "d/free", label: `第 ${n} 版` }], jobs: {} })]);
    const live = await readLive(db);
    expect(live?.body.models[0]?.label).toBe("第 11 版");
    expect(Number(live?.id)).toBeGreaterThanOrEqual(11);
  });

  it("a connection's key goes only to the origins it was entered for: one whose address is on another is as gone (its models give way)", async () => {
    await connect({ ...CONNECTION, keyOrigins: ["https://elsewhere.example"] });
    await publishBody({ models: [ADDED], jobs: {} });
    expect(app.deps.config.siteModels.map((m) => m.id)).toEqual(["d/free", "d/paid"]);
  });

  it("155: undone with what came after it, its Down drops both tables and the connections' keys (the deployment's own slots stay), and the app goes on with the deployment's list; Up copies 站点模型's changes as version 1 (下架 as no new people, an entry left with nothing to say not copied)", async () => {
    const NAME = "155_site_connections";
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/site_versions/);
    await connect();
    await db.query("insert into site_secrets (name, sealed, last4, audit_id) values ('chat_models:SC_KEY', '\\x00', null, 1)");
    await publishBody({ models: [ADDED], jobs: {} });
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect((await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name).toBe(migrationBefore(NAME));
      expect((await db.query("select 1 from information_schema.tables where table_name in ('site_versions', 'site_connections')")).rowCount).toBe(0);
      expect((await db.query<{ name: string }>("select name from site_secrets order by name")).rows.map((r) => r.name)).toEqual(["chat_models:SC_KEY"]);
      await publishSite(db, app.deps.config);
      expect(app.deps.config.siteModels.map((m) => m.id)).toEqual(["d/free", "d/paid"]);
      expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
      // 站点模型's changes as they were left: one with 下架, one with a name, one only 上架.
      await db.query("delete from site_settings");
      await db.query("insert into site_settings (name, value, audit_id) values ('site_model_overrides', $1::jsonb, 7)", [
        JSON.stringify({ "d/paid": { shelf: "off", inputMicroPerToken: 9 }, "d/free": { label: "改过" }, "d/gone": { shelf: "on" } }),
      ]);
      await runMigrations(url, { quiet: true });
      const live = await readLive(db);
      expect(live?.body).toEqual({ models: [{ id: "d/free", label: "改过" }, { id: "d/paid", inputMicroPerToken: 9, audience: "no_new" }], jobs: {} });
      expect((await db.query("select audit_id::int as a from site_versions")).rows).toEqual([{ a: 7 }]);
      await publishSite(db, app.deps.config);
      expect(app.deps.config.siteModels.find((m) => m.id === "d/paid")).toMatchObject({ inputMicroPerToken: 9, offShelf: true });
    } finally {
      await runMigrations(url, { quiet: true });
      await db.query("delete from site_settings");
      await db.query("delete from site_versions");
      await publishSite(db, app.deps.config);
    }
  });
});
