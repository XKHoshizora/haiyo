import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readOwnedAgent } from "../src/agents/store.ts";
import { REASONING_LEVELS, type Protocol, type ReasoningLevel, type SiteModel } from "../src/config.ts";
import { createSlots } from "../src/slots.ts";
import { loadSiteModels } from "../src/site-models.ts";
import { createModelGateway, REASONING_PARAMS, type ModelEvent } from "../src/models/gateway.ts";
import { callLevel, currentSitePlan, KeyOriginError, modelsUsable, outputLimit, providerAbilities, resolveForRun, resolveModel, sendableLevels, sentLevel, unlistedLevels } from "../src/models/resolve.ts";
import { catalogue, replaceCatalogue } from "../src/providers/catalogue.ts";
import * as hints from "../src/providers/hints.ts";
import { KeyUnreadableError } from "../src/providers/crypto.ts";
import { createProvider, type ProviderModel } from "../src/providers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { createAgent, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { answerCanned, CANNED_TEXT, protocolStub, STUB_MODEL, type ProtocolStub } from "./helpers/models.ts";
import { refusedAudio } from "../src/models/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { providerBody } from "./helpers/providers.ts";

/** resolveModel: an Agent's model choice as a callable model, or null when there is none to call. */

const { app, db } = useApp({ env: SITE_ENV, allowInsecureLocal: true, agentWorker: false });
const config = () => app.deps.config;

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});

async function agentWith(owner: Actor, over: Record<string, unknown>) {
  const created = await mustCreateAgent(app, owner, over);
  const row = await readOwnedAgent(db, owner.id, created.id);
  if (!row) throw new Error("agent not found");
  return row;
}

describe("resolveModel", () => {
  it("the saved list and the reply agree on whether the selected interface can take audio", async () => {
    const owner = await signUp(app, "hearing");
    const model = pick("an OpenAI model that listens", (e) => e.lab === "openai" && e.audioIn === true).id;
    for (const protocol of ["anthropic", "openai_chat", "gemini", "openai_responses"] as const) {
      const p = (await api(app, owner, "POST", "/api/providers", providerBody({ name: protocol, protocol, models: [{ name: model }] }))).json;
      const agent = await agentWith(owner, { model: { source: "provider", providerId: p.id, model } });
      const resolved = await resolveModel(db, config(), agent);
      const yes = protocol !== "anthropic";
      expect([p.models[0].audioIn === true, resolved?.audioIn === true]).toEqual([yes, yes]);
    }
  });

  it("a verified Responses route and its mark lose audio together when that model refuses", async () => {
    const owner = await signUp(app, "responses");
    const model = pick("an OpenAI model that listens", (e) => e.lab === "openai" && e.audioIn === true).id;
    const body = providerBody({ protocol: "openai_responses", models: [{ name: model }] });
    const p = (await api(app, owner, "POST", "/api/providers", body)).json;
    const agent = await agentWith(owner, { model: { source: "provider", providerId: p.id, model } });
    const marked = async () => (await api(app, owner, "GET", "/api/providers")).json.providers[0].models[0].audioIn === true;
    const before = await resolveModel(db, config(), agent);
    expect([before?.audioIn, await marked()]).toEqual([true, true]);
    refusedAudio(before!.call);
    expect([!!(await resolveModel(db, config(), agent))?.audioIn, await marked()]).toEqual([false, false]);
  });

  it("a free site model on Responses can listen while a paid one still waits for the tariff check", async () => {
    const model = pick("an OpenAI model that listens", (e) => e.lab === "openai" && e.audioIn === true).id;
    const siteModels = config().siteModels.map((m) => ({ ...m, protocol: "openai_responses" as const, model }));
    for (const { id, tier } of siteModels) {
      const resolved = await resolveModel(db, { ...config(), siteModels }, { ownerId: "", model: { source: "site", id } });
      expect(resolved?.audioIn === true).toBe(tier === "free");
    }
  });

  it("another maker's site model on Responses still receives only the file name even on the free tier", async () => {
    const model = pick("another maker", (e) => e.lab !== "openai" && e.chat && e.audioIn === true).id;
    const siteModels = config().siteModels.map((m) => ({ ...m, protocol: "openai_responses" as const, model }));
    const site = siteModels.find((m) => m.tier === "free")!;
    const resolved = await resolveModel(db, { ...config(), siteModels }, { ownerId: "", model: { source: "site", id: site.id } });
    expect(resolved?.audioIn).toBeUndefined();
  });

  it("is null for an Agent without a model", async () => {
    const owner = await signUp(app, "nadia");
    expect(await resolveModel(db, config(), await agentWith(owner, {}))).toBeNull();
  });

  it("a takeover calls the new route while keeping the choice's pot, tools, media and cheaper terms", async () => {
    const siteModels = config().siteModels.map(m => m.id === "fast" ? { ...m, tools: false, instead: "thinker" } : m);
    const resolved = await resolveModel(db, { ...config(), siteModels }, { ownerId: "", model: { source: "site", id: "fast" } });
    expect(resolved?.name).toBe("thinker");
    expect(resolved?.call.upstreamId).toBe("site:thinker");
    expect(resolved?.contextTokens).toBe(200000);
    expect(resolved?.price).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 2 });
    expect([resolved?.tier, resolved?.tools, resolved?.vision, resolved?.pdf]).toEqual(["free", false, false, false]);
  });

  it("a site model: its upstream and limits, its price and tier, the key read from its variable when called", async () => {
    const owner = await signUp(app, "sami");
    const agent = await agentWith(owner, { model: { source: "site", id: "thinker" }, reasoning: "medium" });
    expect(process.env.UPSTREAM_TEST_KEY).toBe(SITE_ENV.UPSTREAM_TEST_KEY); // useApp's env is the process's while the file runs
    expect(await resolveModel(db, config(), agent)).toEqual({
      source: "site",
      name: "thinker",
      // At medium the output limit is the model's 8192 and medium's thinking allowance (6000 by default).
      call: {
        protocol: "anthropic",
        baseUrl: "https://api.example.test/v1",
        apiKey: SITE_ENV.UPSTREAM_TEST_KEY,
        // (Held to its own address's origin, as people's keys are: docs/design/2026-12-16-admin-models-and-services.md, After review.)
        keyOrigins: ["https://api.example.test"],
        model: "think-1",
        maxOutputTokens: 8192 + 6000,
        thinkingSwitch: false,
        thinks: true,
        upstreamId: "site:thinker",
      },
      contextTokens: 200000,
      vision: true,
      pdf: true,
      reasoningAllowed: ["none", "low", "medium"],
      reasoning: "medium",
      price: { inputMicroPerToken: 3, outputMicroPerToken: 6 },
      tier: "paid",
      tools: true,
    });

    const fast = await resolveModel(db, config(), await agentWith(owner, { model: { source: "site", id: "fast" } }));
    expect(fast).toMatchObject({ source: "site", tier: "free", vision: false, pdf: false, reasoningAllowed: ["none"], call: { protocol: "openai_chat", model: "fast-1" } });

    const saved = process.env.UPSTREAM_TEST_KEY;
    try {
      process.env.UPSTREAM_TEST_KEY = "rotated-upstream-key";
      expect((await resolveModel(db, config(), agent))?.call.apiKey).toBe("rotated-upstream-key");
      delete process.env.UPSTREAM_TEST_KEY;
      expect(await resolveModel(db, config(), agent)).toBeNull();
    } finally {
      process.env.UPSTREAM_TEST_KEY = saved;
    }
  });

  it("a site model's prompt never goes past the length its one price holds for, as the catalogue says it now: whatever window was saved, and always with room to answer", async () => {
    const agent = { ownerId: "", model: { source: "site" as const, id: "thinker" } };
    const original = catalogue();
    const stepped = (costUpTo?: number) =>
      replaceCatalogue([...original.models, { id: "think-1", name: "think-1", lab: "test", vision: true, pdf: true, reasoning: true, chat: true, ...(costUpTo === undefined ? {} : { costUpTo }) }], original.providers);
    /** The window, and the longest prompt a call at `level` can be planned with. */
    const room = async (level: ReasoningLevel = "none", over: Partial<SiteModel> = {}) => {
      const siteModels = config().siteModels.map((m) => (m.id === "thinker" ? { ...m, ...over } : m));
      const resolved = (await resolveModel(db, { ...config(), siteModels }, { ...agent, reasoning: level }))!;
      return [resolved.contextTokens, resolved.contextTokens - resolved.call.maxOutputTokens];
    };
    try {
      expect(await room()).toEqual([200_000, 200_000 - 8192]);
      const planned = (await resolveModel(db, config(), agent))!;
      stepped(100_000);
      expect(await room()).toEqual([100_000 + 8192, 100_000]);
      // Thinking counts as output: it takes its room from the prompt, and never lengthens it past the step.
      expect((await room("medium"))[1]).toBe(100_000 - 6000);
      // A reply planned before the step was known is planned again.
      expect(currentSitePlan(config(), planned)).toBe(false);
      expect(currentSitePlan(config(), (await resolveModel(db, config(), agent))!)).toBe(true);
      // A window that ends before the step stays as it is. A step shorter than the reply's own limit still leaves a prompt of its length.
      expect(await room("none", { contextTokens: 64_000 })).toEqual([64_000, 64_000 - 8192]);
      stepped(8_000);
      expect(await room()).toEqual([8_000 + 8192, 8_000]);
      stepped();
      expect(await room()).toEqual([200_000, 200_000 - 8192]);
    } finally {
      replaceCatalogue(original.models, original.providers);
    }
  });

  it("is null for a site model that is no longer configured", async () => {
    const owner = await signUp(app, "tara");
    const agent = await agentWith(owner, { model: { source: "site", id: "thinker" } });
    const without = { ...config(), siteModels: config().siteModels.filter((m) => m.id !== "thinker") };
    expect(await resolveModel(db, without, agent)).toBeNull();
  });

  it("a provider model: the owner's provider with its key opened, the model's flags, the default output limit, no price", async () => {
    const owner = await signUp(app, "ugo");
    const models = [
      { name: "deep", vision: true, pdf: false, reasoning: true, contextTokens: 50000 },
      { name: "plain", vision: false, pdf: true, reasoning: false, contextTokens: 8000 },
    ];
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ protocol: "gemini", apiKey: "gm-key-0123456789", models }))).json;
    const deep = await agentWith(owner, { model: { source: "provider", providerId: provider.id, model: "deep" }, reasoning: "xhigh" });
    expect(await resolveModel(db, config(), deep)).toEqual({
      source: "provider",
      name: "deep",
      // At xhigh: the default output limit and xhigh's allowance (24 000), which half of what the context leaves beside
      // the limit (50 000 − 2 048) / 2 = 23 976 caps.
      call: {
        protocol: "gemini",
        baseUrl: "https://api.example.com/v1",
        apiKey: "gm-key-0123456789",
        // The origins its key was entered for: the gateway holds every request to them (T4 fix round 2, A1).
        keyOrigins: ["https://api.example.com"],
        model: "deep",
        maxOutputTokens: config().providerDefaultMaxOutputTokens + 23_976,
        thinkingSwitch: true,
        thinks: true,
        // Design §8: the interface it is called through is part of who the upstream is.
        upstreamId: `provider:${provider.id}:gemini@https://api.example.com/v1`,
      },
      // Its one interface, by the default rule (a provider made with one protocol pins nothing).
      via: "gemini",
      basis: "default",
      contextTokens: 50000,
      vision: true,
      pdf: false,
      // (Gemini has no `max` level: what it is sent for it is `xhigh`, so the levels it can run at end there. Fix round 3, ruling 5.)
      reasoningAllowed: ["none", "low", "medium", "high", "xhigh"],
      reasoning: "xhigh",
      // The provider's row: what the model's learned token ratio is kept under (metering/tokens.ts `ratioKey`).
      providerId: provider.id,
      keyStamp: expect.stringMatching(/^[a-f0-9]{64}$/),
      // Its entry says nothing of tools: not known yet, so its replies may be offered them.
      tools: true,
      toolsUnknown: true,
    });
    const plain = await agentWith(owner, { model: { source: "provider", providerId: provider.id, model: "plain" } });
    // Not marked as one that reasons: none only, the default output limit, no thinking switch.
    expect(await resolveModel(db, config(), plain)).toMatchObject({
      contextTokens: 8000,
      vision: false,
      pdf: true,
      reasoningAllowed: ["none"],
      reasoning: "none",
      call: { maxOutputTokens: config().providerDefaultMaxOutputTokens, thinkingSwitch: false, thinks: false },
    });

    // Its levels narrowed after the Agent chose one (xhigh): the run is not failed, and it is made at the nearest level
    // below the saved one that the model still lists — never at one it does not list; the lowest when none is below.
    const narrowed = async (reasoningLevels: string[] | undefined) => {
      const { reasoningLevels: _, ...rest } = { ...models[0], reasoningLevels };
      expect((await api(app, owner, "PATCH", `/api/providers/${provider.id}`, { models: [reasoningLevels ? { ...rest, reasoningLevels } : rest, models[1]] })).status).toBe(200);
      return resolveModel(db, config(), deep);
    };
    const room = Math.floor((50000 - config().providerDefaultMaxOutputTokens) / 2);
    const at = (level: "low" | "medium" | "high") => config().providerDefaultMaxOutputTokens + Math.min(config().reasoningAllowanceTokens[level], room);
    expect(await narrowed(["low"])).toMatchObject({ name: "deep", reasoningAllowed: ["none", "low"], reasoning: "low", call: { maxOutputTokens: at("low"), thinkingSwitch: true } });
    // (Listed `max` on this protocol is run, and so listed, as `xhigh`: the saved `xhigh` runs at it.)
    expect(await narrowed(["low", "medium", "max"])).toMatchObject({ reasoningAllowed: ["none", "low", "medium", "xhigh"], reasoning: "xhigh" });
    expect(await narrowed(["low", "medium"])).toMatchObject({ reasoningAllowed: ["none", "low", "medium"], reasoning: "medium", call: { maxOutputTokens: at("medium") } });
    expect(await narrowed(["high", "xhigh"])).toMatchObject({ reasoningAllowed: ["none", "high", "xhigh"], reasoning: "xhigh" });
    expect(await narrowed(["high"])).toMatchObject({ reasoningAllowed: ["none", "high"], reasoning: "high" });
    expect(await narrowed(["max"])).toMatchObject({ reasoningAllowed: ["none", "xhigh"], reasoning: "xhigh" });
    // Fix round 3, point 3b: this provider speaks Gemini, which has no `max` level (the call is sent `xhigh`: gateway.ts
    // REASONING_PARAMS). The level resolved IS the level sent: what the hold is sized for and what the owner's line says.
    // (`max` is no choice on it: a save takes what the picker offers. An Agent saved with it before is read here.)
    expect((await api(app, owner, "PATCH", `/api/agents/${deep.id}`, { reasoning: "max" })).status).toBe(400);
    const top = { ...deep, reasoning: "max" as const };
    const sent = await (async () => {
      expect((await api(app, owner, "PATCH", `/api/providers/${provider.id}`, { models })).status).toBe(200);
      return resolveModel(db, config(), top);
    })();
    expect(sent).toMatchObject({ reasoning: "xhigh", call: { maxOutputTokens: config().providerDefaultMaxOutputTokens + Math.min(config().reasoningAllowanceTokens.xhigh, room) } });
    for (const protocol of ["openai_chat", "openai_responses", "anthropic", "gemini"] as const) {
      for (const level of REASONING_LEVELS) expect([protocol, level, REASONING_PARAMS[protocol][sentLevel(protocol, level)]]).toEqual([protocol, level, REASONING_PARAMS[protocol][level]]);
    }
    expect(sendableLevels("gemini", ["low", "max"])).toEqual(["none", "low", "xhigh"]);
    // Chat Completions takes `max` (since 2026-12-13): a model that lists it runs at it.
    expect(sendableLevels("openai_chat", ["low", "max"])).toEqual(["none", "low", "max"]);
    expect(sendableLevels("openai_chat", REASONING_LEVELS)).toEqual([...REASONING_LEVELS]);
    expect(sendableLevels("anthropic", REASONING_LEVELS)).toEqual([...REASONING_LEVELS]);
    expect([sentLevel("openai_chat", "max"), sentLevel("gemini", "max"), sentLevel("anthropic", "max"), sentLevel("openai_responses", "max")]).toEqual(["max", "xhigh", "max", "max"]);
    // A model that reasons and lists no levels gets every level, but on Chat Completions not `max` (a compatible vendor may
    // refuse a value it does not know): its top there is `xhigh`.
    expect(unlistedLevels("openai_chat", "some-relay-model")).toEqual(["none", "low", "medium", "high", "xhigh"]);
    // … unless the catalogue says the model itself has `max` (the name as it is; a name that only starts with it does not count).
    expect(unlistedLevels("openai_chat", "gpt-6.3-astra")).toEqual([...REASONING_LEVELS]);
    expect(unlistedLevels("openai_chat", "gpt-6.3-astra-relay")).toEqual(["none", "low", "medium", "high", "xhigh"]);
    for (const protocol of ["openai_responses", "anthropic", "gemini"] as const) expect([protocol, unlistedLevels(protocol, "some-relay-model")]).toEqual([protocol, [...REASONING_LEVELS]]);
    expect(sendableLevels("openai_chat", unlistedLevels("openai_chat", "some-relay-model"))).toEqual(["none", "low", "medium", "high", "xhigh"]);
    expect(sendableLevels("gemini", unlistedLevels("gemini", "some-relay-model"))).toEqual(["none", "low", "medium", "high", "xhigh"]);
    // A model nothing stops thinking has no off: its lowest level stands for it, for a reply and for the page alike.
    expect(sendableLevels("openai_chat", ["low", "medium", "high"], true)).toEqual(["low", "medium", "high"]);
    expect(callLevel(sendableLevels("openai_chat", ["low", "medium", "high"], true), "none")).toBe("low");
    expect(sendableLevels("openai_chat", [], true)).toEqual(["none"]);
    await api(app, owner, "PATCH", `/api/agents/${deep.id}`, { reasoning: "xhigh" });
    // The Agent's own level is not rewritten by any of it.
    expect((await readOwnedAgent(db, owner.id, deep.id))?.reasoning).toBe("xhigh");
    // Every level again (no list): the saved level is the one sent.
    expect(await narrowed(undefined)).toMatchObject({ reasoningAllowed: ["none", "low", "medium", "high", "xhigh"], reasoning: "xhigh" });

    // Its address changed: another upstream, so what the old one refused (src/models/gateway.ts `Refusals`) is not
    // carried over to it.
    const moved = { baseUrl: "https://api.example.com/v2beta" };
    const asked = await api(app, owner, "PATCH", `/api/providers/${provider.id}`, moved);
    expect(asked.status).toBe(409);
    expect((await api(app, owner, "PATCH", `/api/providers/${provider.id}`, { ...moved, confirm: asked.json.changes })).status).toBe(200);
    expect((await resolveModel(db, config(), deep))?.call).toMatchObject({
      baseUrl: "https://api.example.com/v2beta",
      upstreamId: `provider:${provider.id}:gemini@https://api.example.com/v2beta`,
    });

    // The model taken off the provider’s list: nothing to call.
    expect((await api(app, owner, "PATCH", `/api/providers/${provider.id}`, { models: [models[1]], confirm: true })).status).toBe(200);
    expect(await resolveModel(db, config(), deep)).toBeNull();
    expect(await resolveModel(db, config(), plain)).not.toBeNull();
  });

  it("what it resolves is what the app's own gateway (Deps.models) calls, through the guard, the opened key on the wire", async () => {
    const owner = await signUp(app, "xena");
    const created = await api(app, owner, "POST", "/api/providers", providerBody({ protocol: "anthropic", baseUrl: stub.baseUrl, models: [{ name: STUB_MODEL }] }));
    const agent = await agentWith(owner, { model: { source: "provider", providerId: created.json.id, model: STUB_MODEL } });
    const resolved = await resolveModel(db, config(), agent);
    expect(resolved?.call.apiKey).toBe(providerBody().apiKey);
    stub.reset();
    const events: ModelEvent[] = [];
    const call = {
      ...resolved!.call,
      system: "",
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "Hi" }] }],
      reasoning: "none" as const,
      signal: new AbortController().signal,
    };
    for await (const e of app.deps.models.stream(call)) events.push(e);
    expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe(CANNED_TEXT);
    expect(stub.requests.map((r) => [r.path, r.headers["x-api-key"]])).toEqual([["/v1/messages", providerBody().apiKey]]);
  });

  it("the output limit is the reply's limit at none, and the level's thinking allowance on top at any other level", async () => {
    const owner = await signUp(app, "yuki");
    const at = (reasoning?: ReasoningLevel) => resolveModel(db, config(), { model: { source: "site", id: "thinker" }, ownerId: owner.id, ...(reasoning ? { reasoning } : {}) });
    expect(await at()).toMatchObject({ reasoning: "none", call: { maxOutputTokens: 8192 } }); // a persona draft names no level
    expect(await at("none")).toMatchObject({ reasoning: "none", call: { maxOutputTokens: 8192 } });
    expect(await at("low")).toMatchObject({ reasoning: "low", call: { maxOutputTokens: 8192 + 2000 } });
    // A level the model does not list is called (and sized) as the nearest one below it that it does: medium here.
    expect(await at("high")).toMatchObject({ reasoning: "medium", call: { maxOutputTokens: 8192 + 6000 } });
    // REASONING_ALLOWANCE_TOKENS is what is added.
    const custom = { ...config(), reasoningAllowanceTokens: { ...config().reasoningAllowanceTokens, low: 0, medium: 100_000 } };
    const thinker = (reasoning: ReasoningLevel) => resolveModel(db, custom, { model: { source: "site", id: "thinker" }, ownerId: owner.id, reasoning });
    expect((await thinker("low"))?.call.maxOutputTokens).toBe(8192);
    expect((await thinker("medium"))?.call.maxOutputTokens).toBe(8192 + 95_904); // (200 000 − 8 192) / 2
    // A site model sends the thinking switch only when its configuration says so.
    const switched = { ...config(), siteModels: config().siteModels.map((m) => (m.id === "fast" ? { ...m, thinkingSwitch: true } : m)) };
    expect((await resolveModel(db, switched, { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.call.thinkingSwitch).toBe(true);
    expect((await resolveModel(db, config(), { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.call.thinkingSwitch).toBe(false);
    // Whether the model may think (`ModelCall.thinks`: how long its calls may be silent) is the model's, whatever level is
    // asked: a site model that lists a level or takes the switch; one that lists none and takes none does not.
    expect((await thinker("none"))?.call.thinks).toBe(true);
    expect((await resolveModel(db, switched, { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.call.thinks).toBe(true);
    expect((await resolveModel(db, config(), { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.call.thinks).toBe(false);
    // `none` is no thinking level: a site model configured with it alone is not one that may think.
    const noneOnly = { ...config(), siteModels: config().siteModels.map((m) => (m.id === "fast" ? { ...m, reasoning: ["none" as const] } : m)) };
    expect((await resolveModel(db, noneOnly, { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.call.thinks).toBe(false);
  });

  it("whether its replies may be offered tools: a site model's configuration; a provider model's entry unless it says false", async () => {
    const owner = await signUp(app, "zoe");
    const off = { ...config(), siteModels: config().siteModels.map((m) => (m.id === "fast" ? { ...m, tools: false } : m)) };
    expect((await resolveModel(db, off, { model: { source: "site", id: "fast" }, ownerId: owner.id }))?.tools).toBe(false);
    expect((await resolveModel(db, off, { model: { source: "site", id: "thinker" }, ownerId: owner.id }))?.tools).toBe(true);
    const models = [{ name: "unsaid" }, { name: "able", tools: true }, { name: "unable", tools: false }];
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models }))).json;
    const tools = async (model: string) => (await resolveModel(db, config(), { model: { source: "provider", providerId: provider.id, model }, ownerId: owner.id }))?.tools;
    expect([await tools("unsaid"), await tools("able"), await tools("unable")]).toEqual([true, true, false]);
    // Whether its entry says nothing yet (what a reply whose tool call ran may store): never from the catalogue, which is not stored.
    const unknown = async (model: string) => (await resolveModel(db, config(), { model: { source: "provider", providerId: provider.id, model }, ownerId: owner.id }))?.toolsUnknown;
    expect([await unknown("unsaid"), await unknown("able"), await unknown("unable")]).toEqual([true, false, false]);
    expect((await resolveModel(db, off, { model: { source: "site", id: "thinker" }, ownerId: owner.id }))).not.toHaveProperty("toolsUnknown");
  });

  it("outputLimit: the allowance is at most half of what the context leaves beside the reply's limit, never below the reply's limit", () => {
    const allowance = { low: 2000, medium: 6000, high: 12000, xhigh: 24000, max: 48000 };
    expect(outputLimit(2048, 16_000, "none", allowance)).toBe(2048);
    expect(outputLimit(2048, 16_000, "low", allowance)).toBe(4048);
    expect(outputLimit(2048, 16_000, "high", allowance)).toBe(2048 + 6976);
    expect(outputLimit(2048, 1_000_000, "max", allowance)).toBe(2048 + 48_000);
    for (const level of REASONING_LEVELS) {
      for (const [reply, context] of [[2048, 2049], [2048, 2050], [1, 2], [4096, 100_000], [2048, 1000]] as const) {
        const limit = outputLimit(reply, context, level, allowance);
        expect(limit).toBeGreaterThanOrEqual(reply);
        if (context > reply) {
          expect(limit).toBeLessThanOrEqual(context - 1);
          expect(context - limit).toBeGreaterThanOrEqual(Math.floor((context - reply) / 2));
        } else {
          expect(limit).toBe(reply); // no room: no allowance
        }
      }
    }
  });

  it("a wanted level between choices rounds down and one below the whole list gets its lowest level", () => {
    expect(callLevel(["none", "low"], "low")).toBe("low");
    expect(callLevel(["none", "low"], "max")).toBe("low");
    expect(callLevel(["none", "low", "high"], "medium")).toBe("low");
    expect(callLevel(["none", "low", "high"], "xhigh")).toBe("high");
    expect(callLevel(["none", "low", "high"], "max")).toBe("high");
    expect(callLevel(["none", "high", "max"], "low")).toBe("none");
    expect(callLevel(["none", "max"], "xhigh")).toBe("none");
    expect(callLevel(["none"], "max")).toBe("none");
    // (However the list is ordered, and whether or not it says `none`.)
    expect(callLevel(["max", "low"], "high")).toBe("low");
    expect(callLevel(["high"], "low")).toBe("high");
    expect(callLevel(["max", "medium"], "none")).toBe("medium");
    for (const wanted of REASONING_LEVELS) expect(callLevel(REASONING_LEVELS, wanted)).toBe(wanted);
    for (const wanted of REASONING_LEVELS) expect(callLevel([], wanted)).toBe("none");
  });

  it("a site model that refuses off is taught nothing that lasts: this process leaves the value out for the hour, the level and the list stay", async () => {
    const owner = await signUp(app, "site_effort");
    const original = config().siteModels;
    const site = { ...original.find((m) => m.id === "thinker")!, protocol: "openai_responses" as const, baseUrl: stub.baseUrl };
    const agent = { model: { source: "site" as const, id: site.id }, reasoning: "none" as const, ownerId: owner.id };
    config().siteModels = [site];
    stub.reset();
    stub.answer((req, res) => {
      if (req.body.reasoning?.effort !== "none") return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported reasoning.effort" } }));
    });
    try {
      const reply = async () => {
        const resolved = (await resolveModel(db, config(), agent))!;
        const request = { ...resolved.call, system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "a" }] }], reasoning: resolved.reasoning, signal: new AbortController().signal };
        for await (const event of app.deps.models.stream(request)) expect(event.type).toBeDefined();
      };
      await reply();
      expect(stub.requests.map((r) => r.body.reasoning?.effort)).toEqual(["none", undefined]);
      // Nothing was written: the Agent still runs at its own level, the deployment loaded again lists off as before.
      expect((await resolveModel(db, config(), agent))?.reasoning).toBe("none");
      config().siteModels = (await loadSiteModels(db, [site])).models;
      expect((await api(app, owner, "GET", "/api/models")).json.siteModels[0].reasoning[0]).toBe("none");
      // In this process the route leaves it out, for the hour (models/gateway.ts `ROUTE_MEMORY_MS`).
      await reply();
      expect(stub.requests.map((r) => r.body.reasoning?.effort)).toEqual(["none", undefined, undefined]);
    } finally {
      config().siteModels = original;
      stub.reset();
    }
  });

  it("a site model whose configured levels were narrowed below an Agent's saved one: the nearest listed level below it, as for a provider model", async () => {
    const owner = await signUp(app, "sita");
    const agent = await agentWith(owner, { model: { source: "site", id: "thinker" }, reasoning: "medium" });
    const withLevels = (levels: Array<"low" | "medium" | "high" | "xhigh" | "max">) => ({ ...config(), siteModels: config().siteModels.map((m) => (m.id === "thinker" ? { ...m, reasoning: levels } : m)) });
    expect(await resolveModel(db, withLevels(["low", "high"]), agent)).toMatchObject({ reasoningAllowed: ["none", "low", "high"], reasoning: "low", call: { maxOutputTokens: 8192 + config().reasoningAllowanceTokens.low } });
    expect(await resolveModel(db, withLevels(["high"]), agent)).toMatchObject({ reasoningAllowed: ["none", "high"], reasoning: "none", call: { maxOutputTokens: 8192 } });
    expect(await resolveModel(db, withLevels([]), agent)).toMatchObject({ reasoningAllowed: ["none"], reasoning: "none" });
  });

  it("is null when the provider is not the Agent owner's (or gone)", async () => {
    const owner = await signUp(app, "vera");
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "m" }] }))).json;
    const agent = await agentWith(owner, { model: { source: "provider", providerId: provider.id, model: "m" } });
    const other = await signUp(app, "wim");
    expect(await resolveModel(db, config(), { ...agent, ownerId: other.id })).toBeNull();
    expect(await resolveModel(db, config(), { ...agent, model: { ...agent.model!, providerId: "6a0d4c2e-1b3f-4a5e-9c7d-8e9f0a1b2c3d" } as typeof agent.model })).toBeNull();
  });
});

/**
 * Design 2026-12-04-provider-endpoints §3, §8, §12: a provider model is called through the interface `modelRoute` gives it (`via`),
 * at that interface's effective address, under an upstream id that names the interface; its levels and what was learned are
 * those of `via`; a model that cannot be called through any interface (`unavailable`) resolves to nothing and is not usable; and
 * the saved key goes only to an origin it was entered for.
 */
describe("resolveModel through a provider's interfaces", () => {
  const MAIN = "https://relay.example.com";
  const entry = (name: string, over: Partial<ProviderModel> = {}): ProviderModel => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 16000, ...over });
  /** A provider of `owner`'s on `MAIN` with `interfaces` (and `overrides`), made through the store as T5's route will. */
  const make = (owner: Actor, interfaces: Protocol[], models: ProviderModel[], overrides: Array<{ protocol: Protocol; baseUrl: string }> = []) =>
    db.tx((t) => createProvider(t, owner.id, { name: "relay", apiKey: "sk-relay-key-0000WXYZ", main: { url: MAIN, asTyped: false }, interfaces, overrides, models }, config().providerKeySecret));
  /** Stores fields the server keeps (`sources`, a migration pin) on the named entries, as a sync or migration 085 would have. */
  const stamp = async (id: string, fields: Record<string, Record<string, unknown>>) => {
    const { rows } = await db.query<{ models: Array<Record<string, unknown>> }>("select models from providers where id = $1", [id]);
    const models = rows[0]!.models.map((m) => ({ ...m, ...fields[m.name as string] }));
    await db.query("update providers set models = $2::jsonb where id = $1", [id, JSON.stringify(models)]);
  };
  const of = (owner: Actor, providerId: string, model: string, reasoning?: ReasoningLevel) =>
    resolveModel(db, config(), { model: { source: "provider", providerId, model }, ownerId: owner.id, ...(reasoning ? { reasoning } : {}) });
  const listed = (kind: "list" | "sibling", address: string, declared: Protocol[]) => ({ sources: [{ address, kind, declared }] });

  it("a model nothing stops thinking has no off: a new Agent starts at its lowest level, and one saved at off runs there", async () => {
    const owner = await signUp(app, "always");
    const name = "gpt-6.3-astra";
    const made = await make(owner, ["openai_chat"], [{ name }]);
    const created = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.id, model: name } });
    expect(created.reasoning).toBe("low");
    // Saved at off before the catalogue said so (or by an older page): never refused, never rewritten, sent as the lowest.
    expect((await api(app, owner, "PATCH", `/api/agents/${created.id}`, { reasoning: "none" })).status).toBe(200);
    const resolved = await of(owner, made.id, name, "none");
    expect([resolved?.reasoningAllowed, resolved?.reasoning]).toEqual([["low", "medium", "high", "xhigh", "max"], "low"]);
  });

  it("a list without off, of a model the catalogue does not know, keeps both new and existing Agents at off until the model refuses it", async () => {
    const owner = await signUp(app, "floor");
    const name = "some-relay-model";
    const made = await make(owner, ["openai_chat"], [{ name, reasoning: true, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] }]);
    const model = { source: "provider", providerId: made.id, model: name };
    const created = await mustCreateAgent(app, owner, { model });
    expect([created.reasoning, created.othersReasoning, created.proactiveReasoning]).toEqual(["none", null, null]);
    const resolved = await of(owner, made.id, name, "none");
    expect(resolved?.reasoningAllowed).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    expect(resolved?.reasoning).toBe("none");
  });

  it.each(["openai_chat", "openai_responses", "anthropic", "gemini"] as const)("a saved list of positive levels leaves the off request over %s as it was", async (protocol) => {
    const owner = await signUp(app, "listed");
    const created = await api(app, owner, "POST", "/api/providers", providerBody({
      protocol, baseUrl: stub.baseUrl, models: [{ name: STUB_MODEL, reasoning: true, reasoningLevels: ["medium", "max"] }],
    }));
    expect(created.status).toBe(201);
    const resolved = await of(owner, created.json.id, STUB_MODEL, "none");
    expect(resolved?.reasoning).toBe("none");
    expect(resolved?.call.maxOutputTokens).toBe(config().providerDefaultMaxOutputTokens);
    stub.reset();
    const request = { ...resolved!.call, system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "a" }] }], reasoning: resolved!.reasoning, signal: new AbortController().signal };
    for await (const event of app.deps.models.stream(request)) expect(event.type).toBeDefined();
    expect(stub.requests.length).toBe(1);
    const body = stub.requests[0]!.body;
    expect(body.reasoning_effort ?? body.reasoning?.effort ?? body.output_config?.effort ?? body.generationConfig?.thinkingConfig?.thinkingLevel).toBe(protocol === "openai_responses" ? "none" : undefined);
    expect(body.thinking?.type).toBe(protocol === "openai_chat" || protocol === "anthropic" ? "disabled" : undefined);
    const models = [{ name: STUB_MODEL, reasoning: true, reasoningLevels: ["none", "medium"] }];
    expect((await api(app, owner, "PATCH", `/api/providers/${created.json.id}`, { models })).status).toBe(200);
    expect((await of(owner, created.json.id, STUB_MODEL, "none"))?.reasoning).toBe("none");
  });

  it.each(["openai_chat", "openai_responses"] as const)("off refused through %s is kept by this process alone, for the hour: nothing about the model is written", async (protocol) => {
    const owner = await signUp(app, "levels_" + protocol);
    const name = "some-relay-model";
    const models = [{ name, reasoning: true }, { name: STUB_MODEL, reasoning: true, reasoningLevels: ["low"] }];
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ protocol, baseUrl: stub.baseUrl, models }));
    const id = made.json.id;
    const model = { source: "provider", providerId: id, model: name };
    const agent = await agentWith(owner, { model, reasoning: "none" });
    const test = async () => expect((await api(app, owner, "POST", `/api/providers/${id}/test`, { model: name })).json.ok).toBe(true);
    const draft = async () => expect((await api(app, owner, "POST", "/api/agents/draft-persona", { name: "a", model })).status).toBe(200);
    const attempts = () => stub.requests.map(({ body }) => body.reasoning?.effort ?? body.reasoning_effort ?? body.thinking?.type);
    stub.reset();
    stub.answer((req, res) => {
      if (req.body.thinking?.type !== "disabled" && req.body.reasoning?.effort !== "none") return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported reasoning effort none" } }));
    });
    // Either call outside the worker meets the refusal first; the test also records a working interface (a write of its own).
    if (protocol === "openai_chat") await test();
    else await draft();
    expect(attempts()).toEqual([protocol === "openai_chat" ? "disabled" : "none", undefined]);
    // Nothing about the model changes: its levels still start at off, the Agent runs at off, and the stored model holds nothing of it.
    const next = await resolveModel(db, config(), agent);
    expect([next?.reasoningAllowed?.[0], next?.reasoning]).toEqual(["none", "none"]);
    const stored = (await db.query("select models from providers where id = $1", [id])).rows[0].models;
    expect(JSON.stringify(stored)).not.toContain("efforts");
    expect((await mustCreateAgent(app, owner, { model })).reasoning).toBe("none");
    // This process leaves it out for the hour, the draft and the test alike.
    if (protocol === "openai_chat") await draft();
    else await test();
    expect(attempts().slice(2)).toEqual([undefined]);
    // Another process knows nothing of it: it sends the value, is refused, and asks once more without it.
    const fresh = createModelGateway({ calls: createSlots(4), allowInsecureLocal: true });
    const request = { ...next!.call, system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "a" }] }], reasoning: next!.reasoning, signal: new AbortController().signal };
    for await (const event of fresh.stream(request)) expect(event.type).toBeDefined();
    expect(attempts().slice(3)).toEqual([protocol === "openai_chat" ? "disabled" : "none", undefined]);
    stub.reset();
  });

  it.each(["openai_chat", "openai_responses"] as const)("two Agents saved at off through %s: what one model's refusal teaches this process stays that model's, and lasts no longer than the hour", async (protocol) => {
    const owner = await signUp(app, "reply_" + protocol);
    const name = "some-relay-model";
    const models = [{ name, reasoning: true }, { name: STUB_MODEL, reasoning: true, reasoningLevels: ["low", "high"] }];
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ protocol, baseUrl: stub.baseUrl, models }));
    const create = (model: string) => mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.json.id, model }, reasoning: "none" });
    const first = await create(name);
    const neighbour = await create(STUB_MODEL);
    let txn = 0;
    stub.reset();
    stub.answer((req, res) => {
      if (req.body.model !== name || (req.body.thinking?.type !== "disabled" && req.body.reasoning?.effort !== "none")) return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported reasoning effort none" } }));
    });
    try {
      // The worker records that the route answered after the gateway learned the refusal. Make
      // both replies through it, so replacing that earlier write loses the second call's level.
      for (const agent of [first, neighbour, first, neighbour]) {
        const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "a", clientTxn: `levels${++txn}` });
        expect(sent.status).toBe(201);
        expect(await app.agentWorker.runOnce()).toBe(true);
      }
      const off = protocol === "openai_chat" ? "disabled" : "none";
      expect(stub.requests.map(({ body }) => body.reasoning?.effort ?? body.reasoning_effort ?? body.thinking?.type)).toEqual([off, undefined, off, undefined, off]);
    } finally {
      stub.reset();
    }
  });

  it("a refused positive effort is left out by this process alone, and no other value with it", async () => {
    const owner = await signUp(app, "levels_restart");
    const models = [{ name: STUB_MODEL, reasoning: true }];
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ baseUrl: stub.baseUrl, models }));
    stub.reset();
    stub.answer((req, res) => {
      if (req.body.reasoning_effort !== "low") return answerCanned(req, res);
      res.writeHead(422, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Unsupported reasoning_effort" } }));
    });
    const send = async (gateway: typeof app.deps.models, level: ReasoningLevel) => {
      const resolved = (await of(owner, made.json.id, STUB_MODEL, level))!;
      const request = { ...resolved.call, system: "", messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "a" }] }], reasoning: resolved.reasoning, signal: new AbortController().signal };
      for await (const event of gateway.stream(request)) expect(event.type).toBeDefined();
    };
    await send(app.deps.models, "low");
    await send(app.deps.models, "low");
    await send(app.deps.models, "medium");
    // Another process knows nothing of it.
    const fresh = createModelGateway({ calls: createSlots(4), allowInsecureLocal: true });
    await send(fresh, "low");
    expect(stub.requests.map(({ body }) => body.reasoning_effort)).toEqual(["low", undefined, undefined, "medium", "low", undefined]);
    stub.reset();
  });

  it("a model the catalogue learns about starts reading and thinking without an edit and the picker can save exactly those levels", async () => {
    const owner = await signUp(app, "later");
    const name = "unlisted-later";
    const made = await make(owner, ["openai_chat"], [{ name }]);
    const model = { source: "provider", providerId: made.id, model: name } as const;
    const read = async () => {
      const resolved = await of(owner, made.id, name, "max");
      return [resolved?.vision, resolved?.pdf, resolved?.call.thinkingSwitch, resolved?.call.thinks, resolved?.reasoningAllowed, resolved?.reasoning];
    };
    const original = catalogue();
    try {
      expect(await read()).toEqual([false, false, false, false, ["none"], "none"]);
      const entry = { id: name, name, lab: "test", vision: true, pdf: true, reasoning: true, chat: true };
      replaceCatalogue([...original.models, { ...entry, reasoningLevels: ["low", "high"] }], original.providers);
      expect(await read()).toEqual([true, true, true, true, ["none", "low", "high"], "high"]);
      expect((await createAgent(app, owner, { model, reasoning: "high" })).status).toBe(201);
      expect((await createAgent(app, owner, { model, reasoning: "medium" })).status).toBe(400);
      replaceCatalogue([...original.models, { ...entry, vision: false, reasoningLevels: ["medium"] }], original.providers);
      expect(await read()).toEqual([false, true, true, true, ["none", "medium"], "medium"]);
      const shown = (await api(app, owner, "GET", "/api/providers")).json.providers[0].models[0];
      expect(shown.automaticAbilities).toEqual({ vision: false, pdf: true, reasoning: true });
      expect(shown.reportedLevels).toEqual(["medium"]);
    } finally {
      replaceCatalogue(original.models, original.providers);
    }
  });

  it("each saved answer wins separately and only an unlisted level list falls back to the protocol", async () => {
    const owner = await signUp(app, "ability");
    const made = await make(owner, ["openai_chat"], [
      { name: "gpt-5.1", vision: false, pdf: true, reasoningLevels: ["max"] },
      { name: "gpt-5.1-latest", reasoning: false, reasoningLevels: ["max"] },
      { name: "gpt-5.1-20261001", reasoning: true },
      { name: "gpt-5.1-custom" },
      { name: "custom-vision-reason" },
      { name: "unlisted-owner", vision: true, pdf: true, reasoning: true },
    ]);
    const read = async (name: string) => {
      const resolved = await of(owner, made.id, name, "max");
      return [resolved?.vision, resolved?.pdf, resolved?.call.thinks, resolved?.reasoningAllowed];
    };
    expect(await read("gpt-5.1")).toEqual([false, true, true, ["none", "max"]]);
    expect(await read("gpt-5.1-latest")).toEqual([true, false, false, ["none"]]);
    expect(await read("gpt-5.1-20261001")).toEqual([true, false, true, ["none", "low", "medium", "high"]]);
    const chat = ["none", "low", "medium", "high", "xhigh"];
    expect(await read("gpt-5.1-custom")).toEqual([true, false, true, chat]);
    expect(await read("custom-vision-reason")).toEqual([true, false, true, chat]);
    expect(await read("unlisted-owner")).toEqual([true, true, true, chat]);
  });

  it("the basis follows the level list when thinking is on and the decision against thinking otherwise", async () => {
    const owner = await signUp(app, "basis");
    const made = await make(owner, ["openai_chat"], [
      { name: "gpt-5.1", reasoning: true },
      { name: "gpt-5.1-latest", reasoningLevels: ["high"] },
      { name: "gpt-5.1-20261001", reasoning: false },
      { name: "unlisted", reasoning: true },
    ]);
    const basis = async (model: string) => (await resolveForRun(db, config(), {
      ownerId: owner.id, model: { source: "provider", providerId: made.id, model }, reasoning: "max",
    }))?.reasoningBasis;
    expect(await basis("gpt-5.1")).toBe("catalogue");
    expect(await basis("gpt-5.1-latest")).toBe("saved");
    expect(await basis("gpt-5.1-20261001")).toBe("saved");
    expect(await basis("unlisted")).toBe("default");
  });

  it("via and basis: the owner's pin, a declaration on the address that listed it, else the family or the default; the call goes through via at its effective address", async () => {
    const owner = await signUp(app, "ifa");
    const made = await make(owner, ["openai_chat", "anthropic"], [entry("pinned", { interface: "anthropic" }), entry("declared"), entry("plain-model-x"), entry("migrated")], [
      { protocol: "anthropic", baseUrl: "https://claude.example.net/v1" },
    ]);
    await stamp(made.id, {
      declared: listed("sibling", `${MAIN}/api/models`, ["openai_chat"]),
      // A migration pin counts only while it is the provider's one interface: here it has two, so the model is 自动.
      migrated: { interface: "anthropic", interfaceBy: "migration" },
    });
    expect(await of(owner, made.id, "pinned")).toMatchObject({
      via: "anthropic",
      basis: "owner",
      call: { protocol: "anthropic", baseUrl: "https://claude.example.net/v1", upstreamId: `provider:${made.id}:anthropic@https://claude.example.net/v1` },
    });
    expect(await of(owner, made.id, "declared")).toMatchObject({
      via: "openai_chat",
      basis: "declared",
      call: { protocol: "openai_chat", baseUrl: `${MAIN}/v1`, upstreamId: `provider:${made.id}:openai_chat@${MAIN}/v1` },
    });
    expect(await of(owner, made.id, "plain-model-x")).toMatchObject({ via: "openai_chat", call: { protocol: "openai_chat", baseUrl: `${MAIN}/v1` } });
    expect(await of(owner, made.id, "migrated")).toMatchObject({ via: "openai_chat", call: { protocol: "openai_chat" } });
    // A family read from the listing's `owned_by`, for a model that declares nothing.
    await stamp(made.id, { "plain-model-x": { sources: [{ address: `${MAIN}/v1`, kind: "list", ownedBy: "anthropic" }] } });
    expect(await of(owner, made.id, "plain-model-x")).toMatchObject({ via: "anthropic", basis: "family", call: { protocol: "anthropic", baseUrl: "https://claude.example.net/v1" } });
  });

  it("unavailable: declared but not enabled (interface_off), or not on an address that listed it (address_changed): null, and not usable", async () => {
    const owner = await signUp(app, "ifb");
    const made = await make(owner, ["openai_chat", "anthropic"], [entry("ok", { interface: "anthropic" }), entry("responses-only"), entry("moved")]);
    await stamp(made.id, {
      "responses-only": listed("list", `${MAIN}/v1`, ["openai_responses"]),
      moved: listed("list", "https://old-relay.example.org/v1", ["anthropic"]),
    });
    expect(await of(owner, made.id, "responses-only")).toBeNull();
    expect(await of(owner, made.id, "moved")).toBeNull();
    expect(await of(owner, made.id, "ok")).not.toBeNull();
    const choose = (model: string) => ({ source: "provider" as const, providerId: made.id, model });
    expect(await modelsUsable(db, config(), owner.id, [choose("ok"), choose("responses-only"), choose("moved"), choose("not-listed")])).toEqual([true, false, false, false]);
    // Not offered for a new choice either: an Agent cannot be pointed at it.
    expect((await createAgent(app, owner, { model: choose("responses-only") })).status).toBe(400);
    expect((await createAgent(app, owner, { model: choose("ok") })).status).toBe(201);
  });

  it("the levels are those its interface sends: a model listing max runs at max through Anthropic and OpenAI Chat, at xhigh through Gemini; one listing none tops at xhigh through OpenAI Chat only; a save is held to the same", async () => {
    const owner = await signUp(app, "ifc");
    const levels = { reasoning: true, reasoningLevels: ["low", "max"] as Array<"low" | "max">, contextTokens: 100_000 };
    const unlisted = { reasoning: true, contextTokens: 100_000 };
    const made = await make(owner, ["openai_chat", "anthropic", "gemini"], [
      entry("deep-a", { ...levels, interface: "anthropic" }),
      entry("deep-c", { ...levels, interface: "openai_chat" }),
      entry("deep-g", { ...levels, interface: "gemini" }),
      entry("any-a", { ...unlisted, interface: "anthropic" }),
      entry("any-c", { ...unlisted, interface: "openai_chat" }),
    ]);
    const save = async (model: string, reasoning: ReasoningLevel) => (await createAgent(app, owner, { model: { source: "provider", providerId: made.id, model }, reasoning })).status;
    // Listing max: Anthropic and Chat Completions send it as it is; Gemini has no max and is sent xhigh for it.
    expect(await of(owner, made.id, "deep-a", "max")).toMatchObject({ via: "anthropic", reasoningAllowed: ["none", "low", "max"], reasoning: "max" });
    expect(await of(owner, made.id, "deep-c", "max")).toMatchObject({ via: "openai_chat", reasoningAllowed: ["none", "low", "max"], reasoning: "max" });
    expect(await of(owner, made.id, "deep-g", "max")).toMatchObject({ via: "gemini", reasoningAllowed: ["none", "low", "xhigh"], reasoning: "xhigh" });
    // Listing none: every level, but on Chat Completions not max (a compatible vendor may refuse it) — a max asked runs at xhigh.
    expect(await of(owner, made.id, "any-a", "max")).toMatchObject({ via: "anthropic", reasoningAllowed: [...REASONING_LEVELS], reasoning: "max" });
    expect(await of(owner, made.id, "any-c", "max")).toMatchObject({ via: "openai_chat", reasoningAllowed: ["none", "low", "medium", "high", "xhigh"], reasoning: "xhigh" });
    // A save takes exactly what is offered.
    expect([await save("deep-a", "max"), await save("deep-c", "max"), await save("deep-g", "max"), await save("deep-g", "xhigh")]).toEqual([201, 201, 400, 201]);
    expect([await save("any-a", "max"), await save("any-c", "max"), await save("any-c", "xhigh")]).toEqual([201, 400, 201]);
  });

  it("what was learned of tools is read on via only; the owner's own word wins", async () => {
    const owner = await signUp(app, "ifd");
    const made = await make(owner, ["openai_chat", "anthropic"], [entry("a", { interface: "anthropic" }), entry("c", { interface: "openai_chat" }), entry("o", { interface: "anthropic", tools: true })]);
    const off = { learned: { openai_chat: { tools: false } } };
    await stamp(made.id, { a: off, c: off, o: off });
    expect(await of(owner, made.id, "a")).toMatchObject({ tools: true, toolsUnknown: true });
    expect(await of(owner, made.id, "c")).toMatchObject({ tools: false, toolsUnknown: false });
    await stamp(made.id, { o: { learned: { anthropic: { tools: false } } } });
    expect(await of(owner, made.id, "o")).toMatchObject({ tools: true, toolsUnknown: false });
  });

  it("the saved key goes only to an origin it was entered for: otherwise nothing resolves to call, and the refusal says so (no address in it)", async () => {
    const owner = await signUp(app, "ife");
    const made = await make(owner, ["openai_chat", "anthropic"], [entry("pinned", { interface: "anthropic" }), entry("chat", { interface: "openai_chat" })], [
      { protocol: "anthropic", baseUrl: "https://claude.example.net/v1" },
    ]);
    // As if the override's origin had never been entered with the key (the store refuses such an edit: `key_required`).
    await db.query("update providers set key_origins = $2::text[] where id = $1", [made.id, [MAIN]]);
    const refused = await of(owner, made.id, "pinned").then(
      () => null,
      (err: unknown) => err,
    );
    expect(refused).toBeInstanceOf(KeyOriginError);
    expect(refused).toBeInstanceOf(KeyUnreadableError);
    expect(String((refused as Error).message)).not.toContain("claude.example.net");
    expect(await of(owner, made.id, "chat")).toMatchObject({ via: "openai_chat", call: { baseUrl: `${MAIN}/v1` } });
  });

  it("the call carries the origins its key was entered for, so the gateway checks every request's final url against them (A1); a site model's call carries its own address's", async () => {
    const owner = await signUp(app, "ifk");
    const made = await make(owner, ["openai_chat", "anthropic"], [entry("pinned", { interface: "anthropic" })], [{ protocol: "anthropic", baseUrl: "https://claude.example.net/v1" }]);
    const resolved = await of(owner, made.id, "pinned");
    expect(resolved!.call.keyOrigins).toEqual([MAIN, "https://claude.example.net"]);
    const site = await resolveModel(db, config(), { model: { source: "site", id: "fast" }, ownerId: owner.id });
    // (A site model's call carries its own address's origin: docs/design/2026-12-16-admin-models-and-services.md, After review.)
    expect(site!.call.keyOrigins).toEqual([new URL(site!.call.baseUrl).origin]);
  });

  it("a provider with one interface (as every migrated one) is called exactly as before: its protocol, its URL", async () => {
    const owner = await signUp(app, "iff");
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ protocol: "anthropic", baseUrl: "https://api.example.com/api/paas/v4", models: [{ name: "only" }] }))).json;
    await stamp(provider.id, { only: { interface: "anthropic", interfaceBy: "migration" } });
    expect(await of(owner, provider.id, "only")).toMatchObject({
      via: "anthropic",
      basis: "owner",
      call: { protocol: "anthropic", baseUrl: "https://api.example.com/api/paas/v4", upstreamId: `provider:${provider.id}:anthropic@https://api.example.com/api/paas/v4` },
    });
  });
});

describe("off, by the catalogue's word", () => {
  it("a model nothing stops thinking runs at its lowest level, one that takes none is told so on Chat, one the catalogue does not know is as before", () => {
    const of = (name: string, more: Partial<ProviderModel> = {}) => {
      const { allowed, offByEffort } = providerAbilities({ name, reasoning: true, ...more } as ProviderModel, "openai_chat");
      return { run: callLevel(allowed, "none"), off: allowed.includes("none"), offByEffort };
    };
    for (const name of ["grok-4.7", "x-ai/grok-4.7", "gpt-6.3-astra", "claude-opus-5-6"]) expect([name, of(name)]).toEqual([name, { run: "low", off: false, offByEffort: false }]);
    // The owner's own list cannot give it an off it does not have.
    expect(of("grok-4.7", { reasoningLevels: ["none", "medium", "high"] })).toEqual({ run: "medium", off: false, offByEffort: false });
    for (const name of ["grok-4.3", "gpt-6-luna"]) expect([name, of(name)]).toEqual([name, { run: "none", off: true, offByEffort: true }]);
    for (const name of ["some-relay-model", "grok-4.7-relay", "claude-haiku-5-5"]) expect([name, of(name)]).toEqual([name, { run: "none", off: true, offByEffort: false }]);
  });
});

describe("a site model that cannot be thinking at `none` (`ModelCall.quickAtNone`: its first byte is waited for 20 s)", () => {
  it("one that never thinks, or is told off as its own lab takes it: a value of its effort, or Anthropic's switch; never one that may think all the same", async () => {
    const quick = async (over: Partial<SiteModel>) => {
      const siteModels = config().siteModels.map((m) => (m.id === "fast" ? { ...m, reasoning: ["low", "high"] as ReasoningLevel[], ...over } : m));
      return (await resolveModel(db, { ...config(), siteModels }, { ownerId: "", model: { source: "site", id: "fast" } }))?.call.quickAtNone === true;
    };
    expect(await quick({ reasoning: [] })).toBe(true);
    for (const protocol of ["openai_chat", "openai_responses"] as const) expect([protocol, await quick({ protocol, model: "gpt-6-luna", thinkingSwitch: true })]).toEqual([protocol, true]);
    expect(await quick({ protocol: "anthropic", model: "claude-haiku-5-5" })).toBe(true);
    for (const over of [
      // The common switch of Chat Completions may be ignored without a word; Gemini has none; a model the catalogue does not know itself.
      { model: "claude-haiku-5-5", thinkingSwitch: true },
      { protocol: "gemini", model: "gemini-3.8-flash" },
      { protocol: "gemini", model: "gpt-6-luna" },
      { protocol: "anthropic", model: "claude-sonnet-5-5" },
      { protocol: "anthropic", model: "claude-haiku-5-5-thinking" },
      { protocol: "anthropic", model: "gpt-6-luna" },
      { model: "some-relay-model" },
      { thinkingSwitch: true, reasoning: [] },
      // Listing no level, it is told off by that switch alone.
      { model: "gpt-6-luna", thinkingSwitch: true, reasoning: [] },
      // It has nothing but `none`, so its upstream may refuse to be told; it always thinks, whatever this list says.
      { model: "gpt-6-luna", reasoning: ["none"] },
      { protocol: "anthropic", model: "claude-sonnet-5-5", reasoning: [] },
    ] satisfies Array<Partial<SiteModel>>) expect([over, await quick(over)]).toEqual([over, false]);
  });

  it("never a person's own provider", async () => {
    const owner = await signUp(app, "athome");
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ protocol: "openai_chat", models: [{ name: "gpt-6-luna" }, { name: "home-model", reasoning: false }] }));
    for (const model of ["gpt-6-luna", "home-model"]) {
      const resolved = await resolveModel(db, config(), { ownerId: owner.id, model: { source: "provider", providerId: made.json.id, model } });
      expect([model, resolved?.call.model, resolved?.call.quickAtNone]).toEqual([model, model, undefined]);
    }
  });
});

describe("a provider model's room", () => {
  it("refuses a window that no longer has room for the reply at the time of use", async () => {
    const owner = await signUp(app, "window");
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "unknown-window" }] }));
    const model = { source: "provider", providerId: made.json.id, model: "unknown-window" } as const;
    const hint = vi.spyOn(hints, "modelHints").mockReturnValue({ known: true, chat: true, vision: false, pdf: false, reasoning: false, contextTokens: config().providerDefaultMaxOutputTokens });
    try {
      expect((await createAgent(app, owner, { model })).status).toBe(400);
      expect(await resolveModel(db, config(), { ownerId: owner.id, model })).toBeNull();
    } finally {
      hint.mockRestore();
    }
    const small = { ...config(), providerDefaultContextTokens: config().providerDefaultMaxOutputTokens };
    expect(await resolveModel(db, small, { ownerId: owner.id, model })).toBeNull();
    expect(await modelsUsable(db, small, owner.id, [model])).toEqual([false]);
  });

  it("keeps an owner's number even when it equals the override and looks up only a blank field", async () => {
    const { providerContext } = await import("../src/models/resolve.ts");
    const config = { providerDefaultContextTokens: 16_000 };
    expect(providerContext(config, { name: "gpt-6.3-astra" })).toBe(1_050_000);
    expect(providerContext(config, { name: "some-relay-model" })).toBe(16_000);
    expect(providerContext(config, { name: "gpt-6.3-astra", contextTokens: 16_000 })).toBe(16_000);
  });
});
