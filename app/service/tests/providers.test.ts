import type { InjectOptions } from "fastify";
import http from "node:http";
import type net from "node:net";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { modelHints } from "../src/providers/hints.ts";
import { modelRoute } from "../src/providers/interfaces.ts";
import { loadProviderForCall, markToolsOff } from "../src/providers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { createAgent, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";
import { abilitiesIn, entryOf, hintsOf, mediaIn, pick } from "./helpers/catalog.ts";
import { providerBody, useProviderStub } from "./helpers/providers.ts";

const stub = useProviderStub();
const { app, db } = useApp({ env: SITE_ENV, allowInsecureLocal: true });

const RANDOM = "6a0d4c2e-1b3f-4a5e-9c7d-8e9f0a1b2c3d";
const secret = () => app.deps.config.providerKeySecret;

const create = (who: Actor, over: Record<string, unknown> = {}) => api(app, who, "POST", "/api/providers", providerBody(over));
async function mustCreate(who: Actor, over: Record<string, unknown> = {}) {
  const res = await create(who, over);
  if (res.status !== 201) throw new Error(`create provider: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}
/** A provider of one interface, OpenAI Chat (every provider these tests make): how a model is called on it (design 2026-12-04 §3). */
const ONE_CHAT = { baseUrl: "https://api.example.com", baseAsTyped: false, endpoints: [{ protocol: "openai_chat" as const, baseUrl: null }] };
const routed = (name: string) => {
  const route = modelRoute({ name }, ONE_CHAT);
  return { via: route.via, basis: route.basis };
};
const model = (name: string, over: Record<string, unknown> = {}) => {
  const { vision, pdf, reasoning, contextTokens } = modelHints(name);
  const automatic = over.contextTokens === undefined ? {} : { automaticContextTokens: contextTokens ?? 131000 };
  return { name, automaticAbilities: { vision, pdf, reasoning }, effectiveContextTokens: over.contextTokens ?? contextTokens ?? 131000, ...automatic, ...routed(name), ...over };
};
/** A test's answer without the interface it names (design §10: the test's answers carry `protocol`; the list's do not). */
const withoutProtocol = ({ protocol: _, ...rest }: Record<string, unknown>) => rest;
const useModel = (providerId: string, name: string) => ({ source: "provider", providerId, model: name });

describe("creating and reading providers", () => {
  it("shows the automatic window beside a blank choice and keeps a new 16000 through a read", async () => {
    const owner = await signUp(app, "window");
    const name = "gpt-6.3-astra";
    const p = await mustCreate(owner, { models: [{ name }] });
    expect(p.models[0]).not.toHaveProperty("contextTokens");
    expect(p.models[0].effectiveContextTokens).toBe(1_050_000);
    const edit = (models: unknown[]) => api(app, owner, "PATCH", `/api/providers/${p.id}`, { models });
    expect((await edit([{ name, contextTokens: 16000 }])).status).toBe(200);
    const read = (await api(app, owner, "GET", "/api/providers")).json.providers[0].models[0];
    // What clearing it would give, so the form's hint never previews another size than saving would take.
    expect(read).toMatchObject({ contextTokens: 16000, effectiveContextTokens: 16000, automaticContextTokens: 1_050_000 });
    expect((await edit([{ name }])).json.models).toEqual(p.models);
    expect(p.models[0]).not.toHaveProperty("automaticContextTokens");
  });

  it("answers the Provider: the baseUrl normalised, the key's last four, models with conservative defaults", async () => {
    const owner = await signUp(app, "olga");
    const res = await create(owner, {
      name: " Home lab ",
      baseUrl: "https://API.Example.com:443/v1/?x=1#frag",
      apiKey: "  sk-live-abcdef-WXYZ1234\n",
      models: [{ name: "gpt-x" }, { name: "deep", vision: true, pdf: true, reasoning: true, contextTokens: 200000 }],
    });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      name: "Home lab",
      // The main address; its one interface at the URL it always had (design 2026-12-04 §10: `protocol` is endpoints[0]'s).
      baseUrl: "https://api.example.com",
      endpoints: [{ protocol: "openai_chat", baseUrl: "https://api.example.com/v1", override: false }],
      keyLast4: "1234",
      models: [model("gpt-x"), model("deep", { vision: true, pdf: true, reasoning: true, contextTokens: 200000 })],
    });
    expect(await api(app, owner, "GET", "/api/providers")).toEqual({ status: 200, json: { providers: [res.json] } });

    expect(await loadProviderForCall(db, owner.id, res.json.id, secret())).toEqual({
      protocol: "openai_chat",
      baseUrl: "https://api.example.com/v1",
      apiKey: "sk-live-abcdef-WXYZ1234",
      // The view adds how each is called and the size a call would get today. Only a size the
      // owner chose belongs in storage: keep contextTokens in this comparison for the second model.
      models: res.json.models.map(({ via: _via, basis: _basis, effectiveContextTokens: _effective, automaticContextTokens: _blank, automaticAbilities: _automatic, ...stored }: Record<string, unknown>) => stored),
      // Its one interface, following its main address, and where the key may go (design 2026-12-04 §2).
      interfaces: { baseUrl: "https://api.example.com", baseAsTyped: false, endpoints: [{ protocol: "openai_chat", baseUrl: null }] },
      keyOrigins: ["https://api.example.com"],
      // Which saving of the key this is (a listing read with it is checked against it when it is stored): never the key.
      keyStamp: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const other = await signUp(app, "otto");
    expect(await loadProviderForCall(db, other.id, res.json.id, secret())).toBeNull();
    expect(await loadProviderForCall(db, owner.id, RANDOM, secret())).toBeNull();
  });

  it("lists only the caller's providers, oldest first", async () => {
    const [a, b] = [await signUp(app, "ann"), await signUp(app, "ben")];
    const first = await mustCreate(a, { name: "first" });
    await mustCreate(b, { name: "theirs" });
    const second = await mustCreate(a, { name: "second", protocol: "gemini" });
    expect((await api(app, a, "GET", "/api/providers")).json.providers.map((p: any) => p.id)).toEqual([first.id, second.id]);
  });

  it("refuses what does not fit (400) and accepts the boundaries", async () => {
    const owner = await signUp(app, "vlad");
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `m${i}` }));
    const bad: Array<Record<string, unknown>> = [
      { name: "" },
      { name: "x".repeat(41) },
      { name: "two\nlines" },
      { protocol: "openai" },
      { protocol: undefined },
      { baseUrl: "ftp://api.example.com/v1" },
      { baseUrl: "https://user:pw@api.example.com/v1" },
      { baseUrl: "https://exa_mple.com/v1" },
      { baseUrl: "not a url" },
      { baseUrl: `https://api.example.com/${"p".repeat(1000)}` },
      { baseUrl: undefined },
      { apiKey: undefined },
      { apiKey: "short" },
      { apiKey: "has a space in it" },
      { apiKey: "ключ-не-ascii-1234" },
      { apiKey: "x".repeat(1001) },
      { models: many(101) },
      { models: [{ name: "x".repeat(101) }] },
      { models: [{ name: "" }] },
      { models: [{ name: "a\u0000b" }] },
      { models: [{ name: "same" }, { name: "same" }] },
      { models: [{ name: "m", contextTokens: 999 }] },
      { models: [{ name: "m", contextTokens: 2_000_001 }] },
      { models: [{ name: "m", contextTokens: 1500.5 }] },
      { models: [{ name: "m", vision: "yes" }] },
      { models: [{ name: "m", extra: 1 }] },
      { models: "m1,m2" },
      // reasoningLevels: distinct levels, in order. Each choice is independent.
      { models: [{ name: "m", reasoning: true, reasoningLevels: ["high", "low"] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: ["low", "low"] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: ["low", "none"] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: ["minimal"] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: ["turbo"] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: [] }] },
      { models: [{ name: "m", reasoning: true, reasoningLevels: "low" }] },
      { models: [{ name: "m", automaticAbilities: { vision: true, pdf: true, reasoning: true } }] },
      { keyLast4: "1234" },
      { ownerId: owner.id },
    ];
    for (const over of bad) expect([over, (await create(owner, over)).status]).toEqual([over, 400]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([]);

    const edge = await create(owner, {
      name: "x".repeat(40),
      apiKey: "12345678",
      models: [
        { name: "y".repeat(100), contextTokens: 1000 },
        { name: "z", contextTokens: 2_000_000 },
        ...many(98),
      ],
    });
    expect(edge.status).toBe(201);
    expect(edge.json.models).toHaveLength(100);
    expect(edge.json.keyLast4).toBe("5678");
  });

  it("allows 10 providers per user; the 11th is 400 provider_limit; others are unaffected", async () => {
    const [a, b] = [await signUp(app, "max"), await signUp(app, "mia")];
    for (let i = 1; i <= 10; i++) await mustCreate(a, { name: `p${i}` });
    expect(await create(a, { name: "p11" })).toEqual({ status: 400, json: { error: "provider_limit" } });
    expect((await create(b, { name: "p1" })).status).toBe(201);
    // Deleting one makes room again.
    const list = (await api(app, a, "GET", "/api/providers")).json.providers;
    expect(list).toHaveLength(10);
    expect((await api(app, a, "DELETE", `/api/providers/${list[0].id}`)).status).toBe(200);
    expect((await create(a, { name: "p11" })).status).toBe(201);
  });

  it("ten concurrent creates at nine providers yield exactly one 201", async () => {
    const owner = await signUp(app, "rush");
    for (let i = 1; i <= 9; i++) await mustCreate(owner, { name: `p${i}` });
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => create(owner, { name: `late${i}` })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400, 400, 400, 400, 400, 400, 400, 400]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toHaveLength(10);
  });

  it("a name is unique per owner: 409 name_taken, on creation and on rename", async () => {
    const [a, b] = [await signUp(app, "nina"), await signUp(app, "noah")];
    const one = await mustCreate(a, { name: "Same" });
    const two = await mustCreate(a, { name: "Other" });
    expect(await create(a, { name: "Same" })).toEqual({ status: 409, json: { error: "name_taken" } });
    expect(await api(app, a, "PATCH", `/api/providers/${two.id}`, { name: "Same" })).toEqual({ status: 409, json: { error: "name_taken" } });
    expect((await api(app, a, "PATCH", `/api/providers/${one.id}`, { name: "Same" })).status).toBe(200);
    expect((await create(b, { name: "Same" })).status).toBe(201);
  });
});

describe("editing", () => {
  it("PATCH changes name, baseUrl and models; a new apiKey is sealed again; without one the stored key stays", async () => {
    const owner = await signUp(app, "edda");
    const p = await mustCreate(owner, { apiKey: "sk-first-key-0000AAAA", models: [{ name: "a" }] });
    const keyOf = async () => (await loadProviderForCall(db, owner.id, p.id, secret()))!.apiKey;
    const cipherOf = async () => (await db.query("select key_cipher from providers where id = $1", [p.id])).rows[0].key_cipher as Buffer;
    const before = await cipherOf();

    // Another path on the same origin keeps the stored key.
    const renamed = await api(app, owner, "PATCH", `/api/providers/${p.id}`, { name: "Renamed", baseUrl: "https://API.example.com:443/v2/" });
    expect(renamed).toEqual({
      status: 200,
      json: { ...p, name: "Renamed", baseUrl: "https://api.example.com/v2", endpoints: [{ protocol: "openai_chat", baseUrl: "https://api.example.com/v2", override: false }] },
    });
    expect(await keyOf()).toBe("sk-first-key-0000AAAA");
    expect((await cipherOf()).equals(before)).toBe(true);

    const rekeyed = await api(app, owner, "PATCH", `/api/providers/${p.id}`, { apiKey: "sk-second-key-0000BBBB" });
    expect(rekeyed.json.keyLast4).toBe("BBBB");
    expect(await keyOf()).toBe("sk-second-key-0000BBBB");
    expect((await cipherOf()).equals(before)).toBe(false);

    const remodelled = await api(app, owner, "PATCH", `/api/providers/${p.id}`, { models: [{ name: "b", reasoning: true }, { name: "c" }] });
    expect(remodelled.json.models).toEqual([model("b", { reasoning: true }), model("c")]);
    expect(await api(app, owner, "PATCH", `/api/providers/${p.id}`, {})).toEqual({ status: 200, json: remodelled.json });
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([remodelled.json]);
  });

  it("a baseUrl on another origin (scheme, host or port) needs the key in the same request: the stored key never follows a new address", async () => {
    const owner = await signUp(app, "redi");
    const p = await mustCreate(owner, { apiKey: "sk-first-key-0000AAAA" }); // https://api.example.com/v1
    const cipherOf = async () => (await db.query("select key_cipher from providers where id = $1", [p.id])).rows[0].key_cipher as Buffer;
    const before = await cipherOf();
    for (const baseUrl of ["https://other.example/v1", "https://api.example.com:8443/v1", "https://api.example.com.evil.test/v1", "https://203.0.113.9/v1"]) {
      for (const body of [{ baseUrl }, { baseUrl, name: "Moved" }, { baseUrl, models: [{ name: "m" }] }]) {
        // 接口地址换了域名，需要重新填写密钥 (design 2026-12-04 §2, §9).
        expect([body, await api(app, owner, "PATCH", `/api/providers/${p.id}`, body)]).toEqual([body, { status: 400, json: { error: "key_required" } }]);
      }
    }
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([p]);
    expect((await cipherOf()).equals(before)).toBe(true);

    // With the key, the provider moves; its new key is sealed.
    const moved = await api(app, owner, "PATCH", `/api/providers/${p.id}`, { baseUrl: "https://other.example/v1/", apiKey: "sk-other-key-0000CCCC" });
    expect(moved).toEqual({
      status: 200,
      json: { ...p, baseUrl: "https://other.example", endpoints: [{ protocol: "openai_chat", baseUrl: "https://other.example/v1", override: false }], keyLast4: "CCCC" },
    });
    expect((await loadProviderForCall(db, owner.id, p.id, secret()))!.apiKey).toBe("sk-other-key-0000CCCC");
    // Back on that origin, a path change alone is fine.
    expect((await api(app, owner, "PATCH", `/api/providers/${p.id}`, { baseUrl: "https://OTHER.example:443/v2" })).json.baseUrl).toBe("https://other.example/v2");
  });

  it("a picker that knows only the positive levels can edit a model without losing an explicit off", async () => {
    const owner = await signUp(app, "p_levels_older");
    const p = await mustCreate(owner, { models: [{ name: "m", reasoning: true, reasoningLevels: ["none", "low"] }] });
    const edit = (reasoningLevels?: string[]) => api(app, owner, "PATCH", `/api/providers/${p.id}`, { models: [{ name: "m", reasoning: true, vision: true, reasoningLevels }] });
    expect((await edit(["low"])).json.models[0].reasoningLevels).toEqual(["none", "low"]);
    expect((await edit()).json.models[0].reasoningLevels).toBeUndefined();
  });

  it("a model's reasoningLevels are kept and shown, on creation and edit; refresh keeps them; without them, every level", async () => {
    const owner = await signUp(app, "levi");
    const created = await mustCreate(owner, {
      baseUrl: stub.baseUrl(),
      models: [{ name: "some", reasoning: true, reasoningLevels: ["low", "high", "max"] }, { name: "all", reasoning: true }],
    });
    expect(created.models).toEqual([model("some", { reasoning: true, reasoningLevels: ["low", "high", "max"] }), model("all", { reasoning: true })]);
    const all5 = ["low", "medium", "high", "xhigh", "max"];
    const edited = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: [{ name: "some", reasoning: true, reasoningLevels: all5 }, { name: "all", reasoning: true }] });
    expect(edited.json.models[0]).toEqual(model("some", { reasoning: true, reasoningLevels: all5 }));
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: "some" }, { id: "new" }] }) }));
    const refreshed = await api(app, owner, "POST", `/api/providers/${created.id}/models/refresh`);
    expect(refreshed.json.provider.models).toEqual([model("some", { reasoning: true, reasoningLevels: all5 }), model("all", { reasoning: true }), model("new")]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers[0].models).toEqual(refreshed.json.provider.models);
  });

  it("reportedLevels: what the catalogue says the model supports is shown beside the levels in use, so a model set to every level can go back; absent for a model it does not know or one that does not reason", async () => {
    const owner = await signUp(app, "rhea");
    // "gpt-5.1" reasons and the catalogue lists its levels; it is saved with NO levels (every level): the choice made.
    // (o1 and o3-mini were the examples until the catalogue of 2026-12-12, which lists no levels for them.)
    const created = await mustCreate(owner, {
      baseUrl: stub.baseUrl(),
      models: [{ name: "gpt-5.1", reasoning: true }, { name: "my-own-think", reasoning: true }, { name: "gpt-5.1-plain" }, { name: "gpt-x" }, { name: "gpt-5.1-mini", reasoning: true }, { name: "gpt-5.1-2026-01-31", reasoning: true }],
    });
    const byName = Object.fromEntries(created.models.map((m: { name: string }) => [m.name, m]));
    expect(byName["gpt-5.1"].reasoningLevels).toBeUndefined();
    expect(byName["gpt-5.1"].reportedLevels).toEqual(["none", "low", "medium", "high"]);
    // Not known to the catalogue, or not reasoning: nothing is reported.
    expect(byName["my-own-think"]).not.toHaveProperty("reportedLevels");
    expect(byName["gpt-x"]).not.toHaveProperty("reportedLevels");
    expect(byName["gpt-5.1-plain"]).not.toHaveProperty("reportedLevels");
    // Only for the model itself (as it is, or without its date), like everything else shown as the catalogue's: a name that
    // merely starts with a known id is reported no levels (`gpt-5.1-mini` is not told `gpt-5.1`'s).
    expect(entryOf("gpt-5.1").reasoningLevels).toBeDefined();
    expect(byName["gpt-5.1-mini"]).not.toHaveProperty("reportedLevels");
    expect(byName["gpt-5.1-2026-01-31"].reportedLevels).toEqual(["none", "low", "medium", "high"]);
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: "gpt-5.1-mini" }, { id: "gpt-5.1" }] }) }));
    const offered = (await api(app, owner, "POST", `/api/providers/${created.id}/models/list`)).json.listed as Array<Record<string, unknown>>;
    expect(offered.map((m) => [m.name, m.known, m.reasoning, m.reasoningLevels])).toEqual([["gpt-5.1-mini", true, true, undefined], ["gpt-5.1", true, true, ["none", "low", "medium", "high"]]]);
    // The same after a reload (GET), and after the choice is put back to the levels it reports.
    const listed = (await api(app, owner, "GET", "/api/providers")).json.providers[0].models;
    expect(listed.find((m: { name: string }) => m.name === "gpt-5.1").reportedLevels).toEqual(["none", "low", "medium", "high"]);
    const back = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: [{ name: "gpt-5.1", reasoning: true, reasoningLevels: ["low", "medium", "high"] }] });
    expect(back.json.models[0]).toMatchObject({ reasoningLevels: ["low", "medium", "high"], reportedLevels: ["none", "low", "medium", "high"] });
    // It is not stored and not accepted back: what the service reports is the catalogue's.
    const refused = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: [{ name: "gpt-5.1", reasoning: true, reportedLevels: ["low"] }] });
    expect(refused.status).toBe(400);
  });

  it("the protocol cannot change, and other keys are refused (400)", async () => {
    const owner = await signUp(app, "pete");
    const p = await mustCreate(owner);
    for (const body of [{ protocol: "anthropic" }, { keyLast4: "0000" }, { id: RANDOM }, { ownerId: owner.id }, { apiKey: "short" }, { baseUrl: "ftp://api.example.com" }]) {
      expect([body, (await api(app, owner, "PATCH", `/api/providers/${p.id}`, body)).status]).toEqual([body, 400]);
    }
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([p]);
  });
});

describe("deleting", () => {
  it("is 409 provider_in_use naming the Agents that use it and are not deleted; once none do, it is deleted", async () => {
    const owner = await signUp(app, "dora");
    const p = await mustCreate(owner, { models: [{ name: "m" }] });
    const user = await mustCreateAgent(app, owner, { name: "User", model: useModel(p.id, "m") });
    const gone = await mustCreateAgent(app, owner, { name: "Gone", model: useModel(p.id, "m") });
    await mustCreateAgent(app, owner, { name: "Elsewhere", model: { source: "site", id: "fast" } });
    expect((await api(app, owner, "DELETE", `/api/agents/${gone.id}`)).status).toBe(200);

    expect(await api(app, owner, "DELETE", `/api/providers/${p.id}`)).toEqual({
      status: 409,
      json: { error: "provider_in_use", agents: [{ id: user.id, name: "User" }] },
    });
    expect((await api(app, owner, "PATCH", `/api/agents/${user.id}`, { model: null })).status).toBe(200);
    expect(await api(app, owner, "DELETE", `/api/providers/${p.id}`)).toEqual({ status: 200, json: { ok: true } });
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([]);
    // The deleted Agent no longer points at it.
    expect((await api(app, owner, "GET", `/api/agents/${gone.id}`)).json).toMatchObject({ deleted: true, model: null });
    expect((await api(app, owner, "DELETE", `/api/providers/${p.id}`)).status).toBe(404);
  });

  it("racing an Agent that takes the provider: never a 5xx, and never an Agent left on a deleted provider", async () => {
    const owner = await signUp(app, "race");
    for (let round = 0; round < 6; round++) {
      const p = await mustCreate(owner, { name: `r${round}`, models: [{ name: "m" }] });
      const agent = await mustCreateAgent(app, owner);
      const [patch, del] = await Promise.all([
        api(app, owner, "PATCH", `/api/agents/${agent.id}`, { model: useModel(p.id, "m") }),
        api(app, owner, "DELETE", `/api/providers/${p.id}`),
      ]);
      const outcome = `${patch.status}/${del.status}`;
      expect(["200/409", "400/200"]).toContain(outcome);
      if (del.status === 409) {
        // Free the provider for the next round's count.
        await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { model: null });
        expect((await api(app, owner, "DELETE", `/api/providers/${p.id}`)).status).toBe(200);
      }
    }
  });
});

describe("another person's provider", () => {
  it("is 404 on every route, exactly like an id that does not exist; their list does not show it; an Agent cannot use it", async () => {
    const [alice, eve] = [await signUp(app, "alice"), await signUp(app, "eve")];
    const theirs = await mustCreate(alice, { models: [{ name: "m" }], baseUrl: stub.baseUrl() });
    const requests = (id: string): InjectOptions[] => [
      { method: "PATCH", url: `/api/providers/${id}`, payload: { name: "mine now" } },
      { method: "PATCH", url: `/api/providers/${id}`, payload: { apiKey: "sk-attacker-key-0001" } },
      { method: "DELETE", url: `/api/providers/${id}` },
      { method: "POST", url: `/api/providers/${id}/test` },
      { method: "POST", url: `/api/providers/${id}/models/list` },
      { method: "POST", url: `/api/providers/${id}/models/refresh` },
    ];
    const observe = async (req: InjectOptions) => {
      const res = await app.inject({ ...req, headers: { cookie: eve.cookie } });
      return { status: res.statusCode, type: String(res.headers["content-type"]), body: res.body };
    };
    const reference = await Promise.all(requests(RANDOM).map(observe));
    for (const r of reference) expect([r.status, r.body]).toEqual([404, '{"error":"not_found"}']);
    const got = await Promise.all(requests(theirs.id).map(observe));
    expect(got).toEqual(reference);
    expect(stub.requests).toEqual([]); // nothing was called on their behalf

    expect((await api(app, eve, "GET", "/api/providers")).json.providers).toEqual([]);
    expect((await createAgent(app, eve, { model: useModel(theirs.id, "m") })).status).toBe(400);
    const agent = await mustCreateAgent(app, eve);
    expect((await api(app, eve, "PATCH", `/api/agents/${agent.id}`, { model: useModel(theirs.id, "m") })).status).toBe(400);
    expect((await api(app, alice, "GET", "/api/providers")).json.providers).toEqual([theirs]);
    expect((await loadProviderForCall(db, alice.id, theirs.id, secret()))!.apiKey).toBe(providerBody().apiKey);
  });
});

describe("testing the connection", () => {
  it("is one authenticated GET of {baseUrl}/models, with each protocol's own key header", async () => {
    const owner = await signUp(app, "tess");
    const KEY = "sk-protocol-key-1234";
    const expected: Record<string, Record<string, string | undefined>> = {
      openai_chat: { authorization: `Bearer ${KEY}`, "x-api-key": undefined, "x-goog-api-key": undefined },
      openai_responses: { authorization: `Bearer ${KEY}`, "x-api-key": undefined, "x-goog-api-key": undefined },
      anthropic: { authorization: undefined, "x-api-key": KEY, "anthropic-version": "2023-06-01", "x-goog-api-key": undefined },
      gemini: { authorization: undefined, "x-api-key": undefined, "x-goog-api-key": KEY },
    };
    for (const [protocol, headers] of Object.entries(expected)) {
      const p = await mustCreate(owner, { name: protocol, protocol, baseUrl: `${stub.baseUrl()}/`, apiKey: KEY });
      stub.requests.length = 0;
      expect(await api(app, owner, "POST", `/api/providers/${p.id}/test`)).toEqual({ status: 200, json: { ok: true, mode: "list", protocol, latencyMs: expect.any(Number) } });
      expect(stub.requests).toHaveLength(1);
      const [req] = stub.requests;
      expect([protocol, req!.method, req!.path]).toEqual([protocol, "GET", "/v1/models"]);
      for (const [name, value] of Object.entries(headers)) expect([protocol, name, req!.headers[name]]).toEqual([protocol, name, value]);
    }
  });

  it("401 and 403 are provider_rejected; anything but a 200 with JSON is provider_unavailable; a private address is address_not_allowed", async () => {
    const owner = await signUp(app, "tom");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl() });
    const test = () => api(app, owner, "POST", `/api/providers/${p.id}/test`);
    // The provider's HTTP status comes back as a string, and in `detail` with what it said (provider-ux.test.ts); a
    // redirect is refused before its status is kept.
    const cases: Array<[number, string, Record<string, string>, string, string | undefined, string | undefined]> = [
      [401, '{"error":"bad key"}', {}, "provider_rejected", "401", "bad key"],
      [403, '{"error":"forbidden"}', {}, "provider_rejected", "403", "forbidden"],
      [402, '{"error":"Insufficient Balance"}', {}, "provider_unpaid", "402", "Insufficient Balance"],
      [500, '{"error":"oops"}', {}, "provider_unavailable", "500", "oops"],
      [404, '{"error":"no such path"}', {}, "provider_unavailable", "404", "no such path"],
      [405, '{"error":"method not allowed"}', {}, "provider_unavailable", "405", "method not allowed"],
      [429, '{"error":"slow down"}', {}, "provider_unavailable", "429", "slow down"],
      [200, "<html>not json</html>", { "content-type": "text/html" }, "provider_unavailable", "200", "<html>not json</html>"],
      [302, "", { location: "https://127.0.0.1/" }, "provider_unavailable", undefined, undefined],
      [201, '{"data":[]}', {}, "provider_unavailable", "201", '{"data":[]}'],
    ];
    for (const [status, body, headers, error, upstreamStatus, message] of cases) {
      stub.answer(() => ({ status, body, headers }));
      const said = upstreamStatus === undefined ? {} : { upstreamStatus, detail: { upstreamStatus, message } };
      expect([status, await test()]).toEqual([status, { status: 200, json: { ok: false, error, protocol: "openai_chat", ...said } }]);
    }
    // (This app allows loopback for its stub, so the private addresses here are not loopback ones.)
    for (const baseUrl of ["https://10.0.0.5/v1", "https://169.254.169.254/latest", "https://[fd00::1]/v1"]) {
      const q = await mustCreate(owner, { name: baseUrl, baseUrl });
      expect([baseUrl, await api(app, owner, "POST", `/api/providers/${q.id}/test`)]).toEqual([
        baseUrl,
        { status: 200, json: { ok: false, error: "address_not_allowed", protocol: "openai_chat" } },
      ]);
    }
  });

  it("PROVIDER_MAX_CONCURRENT_CALLS caps the app's calls to providers: one count for the provider routes and the model gateway", async () => {
    // A provider that answers only when told to.
    const waiting: http.ServerResponse[] = [];
    const server = http.createServer((_req, res) => void waiting.push(res));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
    const capped = await buildApp(
      { config: { ...app.deps.config, providerMaxConcurrentCalls: 2 }, db },
      { allowInsecureLocal: true, answerFloor: NO_ANSWER_FLOOR, agentWorker: false },
    );
    try {
      const owner = await signUp(capped, "cappy");
      const p = (await api(capped, owner, "POST", "/api/providers", providerBody({ baseUrl }))).json;
      const test = () => api(capped, owner, "POST", `/api/providers/${p.id}/test`);
      const [first, second] = [test(), test()];
      const deadline = Date.now() + 5000;
      while (waiting.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      expect(waiting).toHaveLength(2);

      // A third call, through the routes or through the model gateway, finds no slot: refused at once.
      const started = Date.now();
      expect(await test()).toEqual({ status: 200, json: { ok: false, error: "provider_unavailable", protocol: "openai_chat" } });
      await expect(capped.deps.models.listModels({ protocol: "openai_chat", baseUrl, apiKey: "sk-test-abcdefgh12345678" })).rejects.toMatchObject({
        code: "provider_unavailable",
      });
      expect(Date.now() - started).toBeLessThan(1000);
      expect(waiting).toHaveLength(2);

      for (const res of waiting.splice(0)) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "stub-model" }] }));
      }
      expect([(await first).json, (await second).json]).toEqual([0, 0].map(() => ({ ok: true, mode: "list", protocol: "openai_chat", latencyMs: expect.any(Number) })));
    } finally {
      await capped.close();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  });
});

describe("refreshing the model list", () => {
  it("adding and refreshing models leave the four choices blank even when the catalogue has no answers", async () => {
    const owner = await signUp(app, "automatic");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: "gpt-5.1" }, { name: "unlisted-a" }] });
    const choices = async () => {
      const { rows } = await db.query("select models from providers where id = $1", [p.id]);
      return rows[0].models.map((m: Record<string, unknown>) => Object.keys(m).filter((k) => ["vision", "pdf", "reasoning", "reasoningLevels"].includes(k)));
    };
    expect(await choices()).toEqual([[], []]);
    expect(p.models[0]).toMatchObject({ automaticAbilities: { vision: true, pdf: false, reasoning: true }, reportedLevels: ["none", "low", "medium", "high"] });
    expect(p.models[1].automaticAbilities).toEqual({ vision: false, pdf: false, reasoning: false });
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: "gpt-6-sol" }, { id: "unlisted-b" }] }) }));
    const refresh = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    expect(refresh.status).toBe(200);
    expect(await choices()).toEqual([[], [], [], []]);
    expect(refresh.json.provider.models[2].automaticAbilities.reasoning).toBe(true);
  });

  it("each explicit choice survives a read even when equal and returning to automatic removes just that choice", async () => {
    const owner = await signUp(app, "choices");
    const name = "gpt-5.1";
    const chosen = { name, vision: true, pdf: false, reasoning: true, reasoningLevels: ["low", "medium", "high"] };
    const p = await mustCreate(owner, { models: [chosen] });
    const read = async () => (await db.query("select models from providers where id = $1", [p.id])).rows[0].models[0];
    expect(await read()).toEqual(chosen);
    const edit = (entry: object) => api(app, owner, "PATCH", `/api/providers/${p.id}`, { models: [entry] });
    for (const next of [{ name, reasoningLevels: ["high"] }, { name, reasoning: false, reasoningLevels: ["high"] }, { name }]) {
      expect((await edit(next)).status).toBe(200);
      expect(await read()).toEqual(next);
    }
  });

  it("merges the names the provider lists into models, keeping the flags of the ones already there", async () => {
    const owner = await signUp(app, "rita");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: "keep", reasoning: true, vision: true, contextTokens: 50000 }] });
    stub.answer(() => ({
      status: 200,
      body: JSON.stringify({
        data: [{ id: "new-1" }, { id: "keep" }, { id: "new-2" }, { id: 42 }, { id: "x".repeat(101) }, { id: "" }, { id: "bad\nname" }, { id: "new-1" }, {}, "loose"],
      }),
    }));
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    const models = [model("keep", { reasoning: true, vision: true, contextTokens: 50000 }), model("new-1"), model("new-2")];
    expect(res).toEqual({ status: 200, json: { listed: ["new-1", "keep", "new-2"], provider: { ...p, models } } });
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([{ ...p, models }]);
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models"]);
  });

  it("reads each protocol's list: data[].id for OpenAI and Anthropic, models[].name without models/ for Gemini", async () => {
    const owner = await signUp(app, "lena");
    const cases: Array<[string, unknown, string[]]> = [
      ["openai_responses", { object: "list", data: [{ id: "gpt-a", object: "model" }] }, ["gpt-a"]],
      ["anthropic", { data: [{ id: "claude-a", type: "model", display_name: "Claude A" }], has_more: false }, ["claude-a"]],
      ["gemini", { models: [{ name: "models/gemini-a", displayName: "A" }, { name: "gemini-b" }] }, ["gemini-a", "gemini-b"]],
      ["openai_chat", { unexpected: true }, []],
    ];
    for (const [protocol, body, names] of cases) {
      const p = await mustCreate(owner, { name: protocol, protocol, baseUrl: stub.baseUrl() });
      stub.answer(() => ({ status: 200, body: JSON.stringify(body) }));
      const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
      expect([protocol, res.status, res.json.listed, res.json.provider.models.map((m: any) => m.name)]).toEqual([protocol, 200, names, names]);
    }
  });

  it("never keeps more than 100 models: names past the hundredth are left out", async () => {
    const owner = await signUp(app, "hugo");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: Array.from({ length: 98 }, (_, i) => ({ name: `old${i}` })) });
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: ["n1", "n2", "n3", "n4"].map((id) => ({ id })) }) }));
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    expect(res.json.listed).toEqual(["n1", "n2", "n3", "n4"]);
    expect(res.json.provider.models).toHaveLength(100);
    expect(res.json.provider.models.slice(-2).map((m: any) => m.name)).toEqual(["n1", "n2"]);
  });

  it("a huge list (~150 000 names, just under the 2 MiB limit) is answered quickly: only the first 1 000 names are looked at", async () => {
    const owner = await signUp(app, "huge");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl() });
    const N = 149_000;
    const ids = Array.from({ length: N }, (_, i) => i.toString(36).padStart(4, "0"));
    const body = JSON.stringify({ data: ids.map((id) => ({ id })) });
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    stub.answer(() => ({ status: 200, body }));
    const started = Date.now();
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    const took = Date.now() - started;
    expect(res.status).toBe(200);
    expect(res.json.listed).toEqual(ids.slice(0, 1000));
    expect(res.json.provider.models.map((m: any) => m.name)).toEqual(ids.slice(0, 100));
    expect(took).toBeLessThan(2000);
  });

  it("an upstream refusal is 502 provider_rejected, a failure 502 provider_unavailable, a private address 400; nothing changes", async () => {
    const owner = await signUp(app, "fay");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: "kept" }] });
    const refresh = (id: string) => api(app, owner, "POST", `/api/providers/${id}/models/refresh`);
    stub.answer(() => ({ status: 401, body: '{"error":"nope"}' }));
    expect(await refresh(p.id)).toEqual({ status: 502, json: { error: "provider_rejected" } });
    stub.answer(() => ({ status: 503, body: "<html>down</html>" }));
    expect(await refresh(p.id)).toEqual({ status: 502, json: { error: "provider_unavailable" } });
    const q = await mustCreate(owner, { name: "private", baseUrl: "https://192.168.0.10/v1" });
    expect(await refresh(q.id)).toEqual({ status: 400, json: { error: "address_not_allowed" } });
    expect((await api(app, owner, "GET", "/api/providers")).json.providers.map((x: any) => x.models.map((m: any) => m.name))).toEqual([["kept"], []]);
  });
});

describe("what the catalogue knows of a saved model reaches its owner beside what is stored, read when shown and never stored", () => {
  const ABILITIES = ["reportedTools", "audioIn", "videoIn", "imageOut", "videoOut", "audioOut"];
  const byName = (models: Array<{ name: string }>) => Object.fromEntries(models.map((m) => [m.name, m as Record<string, unknown>]));
  const storedOf = async (id: string) => (await db.query<{ models: Array<Record<string, unknown>> }>("select models from providers where id = $1", [id])).rows[0]!.models;
  /** Four models the catalogue knows to use tools, and one it knows without them. */
  const able = (() => {
    const picked: ReturnType<typeof pick>[] = [];
    for (let i = 0; i < 4; i++) picked.push(pick("uses tools", (e) => e.chat && e.tools === true, picked));
    return picked.map((e) => e.id);
  })();
  const unable = pick("is known without tools", (e) => e.tools !== true).id;

  it("tools is only what is stored; reportedTools: true beside it whenever the catalogue knows the model to use tools, whatever is stored; a model it does not know, or knows without tools, has none", async () => {
    const owner = await signUp(app, "tessa");
    const [unsaid, upper, off, on] = [able[0]!, `SomeHost/${able[1]!.toUpperCase()}`, able[2]!, able[3]!];
    const created = await mustCreate(owner, {
      baseUrl: stub.baseUrl(),
      models: [{ name: unsaid }, { name: upper }, { name: off, tools: false }, { name: on, tools: true }, { name: "house-blend-tools" }, { name: unable }],
    });
    const expected = [
      [unsaid, undefined, false, true],
      [upper, undefined, false, true],
      [off, false, true, true],
      [on, true, true, true],
      ["house-blend-tools", undefined, false, undefined],
      [unable, undefined, false, undefined],
    ];
    const read = (models: Array<{ name: string }>) => Object.entries(byName(models)).map(([name, e]) => [name, e.tools, "tools" in e, e.reportedTools]);
    expect(read(created.models)).toEqual(expected);
    expect(read((await api(app, owner, "GET", "/api/providers")).json.providers[0].models)).toEqual(expected);
    // Not stored: the row says of tools only what its owner said, and nothing of what the catalogue reports.
    expect((await storedOf(created.id)).map((m) => [m.name, m.tools, "reportedTools" in m])).toEqual(expected.map(([name, tools]) => [name, tools, false]));
    // Never accepted back: not in an edit, not when a provider is created.
    expect((await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: [{ name: unsaid, reportedTools: true }] })).status).toBe(400);
    expect((await create(owner, { name: "plain second", baseUrl: stub.baseUrl(), models: [{ name: unsaid }] })).status).toBe(201);
    for (const key of ABILITIES) expect([key, (await create(owner, { name: `with ${key}`, baseUrl: stub.baseUrl(), models: [{ name: unsaid, [key]: true }] })).status]).toEqual([key, 400]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toHaveLength(2);
    // A refresh that adds a name the catalogue knows: reported at once, nothing stored of tools.
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: unsaid }, { id: "deepseek-reasoner" }] }) }));
    const refreshed = await api(app, owner, "POST", `/api/providers/${created.id}/models/refresh`);
    expect(read(refreshed.json.provider.models).at(-1)).toEqual(["deepseek-reasoner", undefined, false, abilitiesIn(entryOf("deepseek-reasoner")).reportedTools]);
  });

  it("a save that sends back what the page read stores nothing new: the catalogue's word never becomes the owner's, and a page read before a failure was found does not undo it", async () => {
    const owner = await signUp(app, "echo");
    const created = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: able[0]! }, { name: able[1]! }, { name: "house-blend" }] });
    const before = await storedOf(created.id);
    /** What the web form sends of a model it read and whose box was left alone (app/web/src/pages/Providers.jsx `wireModel`): the flags, the context — never `tools`. */
    const echo = (models: Array<Record<string, unknown>>) => models.map((m) => ({ name: m.name, vision: m.vision, pdf: m.pdf, reasoning: m.reasoning, contextTokens: m.contextTokens }));
    const page = (await api(app, owner, "GET", "/api/providers")).json.providers[0].models as Array<Record<string, unknown>>;
    expect(page.map((m) => [m.reportedTools, "tools" in m])).toEqual([[true, false], [true, false], [undefined, false]]);
    expect((await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: echo(page) })).status).toBe(200);
    expect(await storedOf(created.id)).toEqual(before);
    // A reply finds the first model unable while that page is still open; the page is then saved as it was read.
    expect(await db.tx((t) => markToolsOff(t, owner.id, created.id, able[0]!, "openai_chat"))).toBe(true);
    const saved = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: echo(page) });
    expect(saved.status).toBe(200);
    // The failure found stays, as learned on its interface (design 2026-12-04 §8); the view's `tools` is its owner's word only,
    // with the catalogue's word beside it.
    expect((await storedOf(created.id)).map((m) => [m.name, m.tools, m.learned])).toEqual([
      [able[0], undefined, { openai_chat: { tools: false } }],
      [able[1], undefined, undefined],
      ["house-blend", undefined, undefined],
    ]);
    expect(saved.json.models.map((m: Record<string, unknown>) => [m.tools, m.reportedTools])).toEqual([[undefined, true], [undefined, true], [undefined, undefined]]);
  });

  it("a save that says nothing of a model's tools keeps what is stored: a page read while it said true does not undo a failure found later, and a stored false stays false", async () => {
    const owner = await signUp(app, "stale");
    const created = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: able[0]!, tools: true }, { name: able[1]!, tools: false }, { name: able[2]!, tools: true }] });
    const page = (await api(app, owner, "GET", "/api/providers")).json.providers[0].models as Array<Record<string, unknown>>;
    expect(page.map((m) => m.tools)).toEqual([true, false, true]);
    // The page stays open; a reply finds the first model unable after all. It is learned, but its owner's `tools: true` still
    // wins, so what replies are offered did not change and nobody is told (T1 fix round 1, B5).
    expect(await db.tx((t) => markToolsOff(t, owner.id, created.id, able[0]!, "openai_chat"))).toBe(false);
    // The page is saved for another change, with no word of tools (the boxes were not clicked).
    const untouched = page.map((m) => ({ name: m.name, vision: true, pdf: m.pdf, reasoning: m.reasoning, contextTokens: m.contextTokens }));
    const saved = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: untouched });
    expect(saved.status).toBe(200);
    // Its owner's words stay as they were; the failure found stays as learned on its interface (design 2026-12-04 §8: the
    // owner's word wins over it).
    expect((await storedOf(created.id)).map((m) => [m.vision, m.tools, m.learned])).toEqual([
      [true, true, { openai_chat: { tools: false } }],
      [true, false, undefined],
      [true, true, undefined],
    ]);
    // A click is a word of its own: it is stored as sent.
    const clicked = await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: untouched.map((m, i) => (i === 1 ? { ...m, tools: true } : m)) });
    expect(clicked.json.models.map((m: Record<string, unknown>) => m.tools)).toEqual([true, true, true]);
  });

  it("a name that only starts with a known model's id is reported nothing: not reportedTools, not what it takes and answers with", async () => {
    const owner = await signUp(app, "prefix");
    const names = ["o1-mini", "gpt-4-all", "gpt-4o-search-preview", "qwen-plus-anything", "claude-sonnet-5-5-thinking"];
    const created = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: names.map((name) => ({ name })) });
    expect(created.models).toEqual(names.map((name) => model(name)));
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: names.map((id) => ({ id })) }) }));
    const listed = (await api(app, owner, "POST", `/api/providers/${created.id}/models/list`)).json.listed as Array<Record<string, unknown>>;
    expect(listed.map((m) => [m.name, m.known, ABILITIES.filter((a) => a in m)])).toEqual(names.map((name) => [name, true, []]));
  });

  it("audioIn, videoIn, imageOut, videoOut, audioOut: only as true, only for a model the catalogue knows; never stored, never accepted back", async () => {
    const owner = await signUp(app, "uma");
    const media = [
      pick("takes audio", (e) => e.audioIn === true),
      pick("takes video and answers with video", (e) => e.videoIn === true && e.videoOut === true),
      pick("answers with images", (e) => e.imageOut === true),
      pick("answers with audio", (e) => e.audioOut === true),
      pick("has no media ability", (e) => Object.keys(mediaIn(e)).length === 0),
    ].filter((e, i, all) => all.indexOf(e) === i);
    const created = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [...media.map((e) => ({ name: e.id })), { name: "my-audio-video-omni" }] });
    const m = byName(created.models);
    for (const e of media) expect([e.id, Object.fromEntries(ABILITIES.filter((a) => a in m[e.id]!).map((a) => [a, m[e.id]![a]]))]).toEqual([e.id, abilitiesIn(e)]);
    // Nothing is guessed from a name's wording.
    expect(m["my-audio-video-omni"]).toEqual(model("my-audio-video-omni"));
    expect((await api(app, owner, "GET", "/api/providers")).json.providers[0].models).toEqual(created.models);
    expect((await storedOf(created.id)).flatMap((e) => ABILITIES.filter((a) => a in e))).toEqual([]);
    for (const a of ABILITIES) {
      expect([a, (await api(app, owner, "PATCH", `/api/providers/${created.id}`, { models: [{ name: media[0]!.id, [a]: true }] })).status]).toEqual([a, 400]);
    }
  });
});

describe("listing the provider's models", () => {
  // Each row says how it would be called (design 2026-12-04 §5): on these one-interface providers, OpenAI Chat.
  const listed = (name: string, added = false) => ({ ...modelHints(name), name, added, via: "openai_chat" });

  it("answers the names the provider lists, in its order, with hints for each and whether it is already added; stores nothing", async () => {
    const owner = await signUp(app, "lily");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: "gpt-4o", reasoning: true, contextTokens: 50000 }] });
    stub.answer(() => ({
      status: 200,
      body: JSON.stringify({
        data: [
          { id: "o3-mini" },
          { id: "gpt-4o" },
          { id: "  claude-sonnet-5-5  " },
          { id: "text-embedding-3-small" },
          { id: "house-blend-v2" },
          { id: 42 },
          { id: "x".repeat(101) },
          { id: "" },
          { id: "bad\nname" },
          { id: "o3-mini" },
          {},
          "loose",
        ],
      }),
    }));
    const before = await api(app, owner, "GET", "/api/providers");
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/list`);
    expect(res).toEqual({
      status: 200,
      json: {
        ok: true,
        listed: [listed("o3-mini"), listed("gpt-4o", true), listed("claude-sonnet-5-5"), listed("text-embedding-3-small"), listed("house-blend-v2")],
        source: "upstream",
        unlisted: [],
        listingRev: 1,
      },
    });
    // Known to the catalogue: its display name, context and (from the lab) thinking levels; else guesses from the name.
    expect(res.json.listed[2]).toEqual({ name: "claude-sonnet-5-5", ...hintsOf(entryOf("claude-sonnet-5-5")), added: false, via: "openai_chat" });
    expect(res.json.listed[2]).toMatchObject({ known: true, label: "Claude Sonnet 5.5", reportedTools: true });
    expect(res.json.listed[2].reasoningLevels).toEqual(entryOf("claude-sonnet-5-5").reasoningLevels);
    // The catalogue's word is `reportedTools`; a listed row never says `tools`, which is what a saved model stores.
    expect(res.json.listed.filter((m: object) => "tools" in m)).toEqual([]);
    expect(res.json.listed.map((m: any) => [m.name, m.known, m.chat])).toEqual([
      ["o3-mini", true, true],
      ["gpt-4o", true, true],
      ["claude-sonnet-5-5", true, true],
      ["text-embedding-3-small", false, false],
      ["house-blend-v2", false, true],
    ]);
    expect(res.json.listed[4]).toEqual({ name: "house-blend-v2", vision: false, pdf: false, reasoning: false, chat: true, known: false, added: false, via: "openai_chat" });
    expect(stub.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models"]);
    // Nothing of the provider was changed (what was read is kept only as its listing snapshot, for a sync to apply).
    expect(await api(app, owner, "GET", "/api/providers")).toEqual(before);
    expect((await api(app, owner, "POST", `/api/providers/${p.id}/models/list`, {})).json.listed).toHaveLength(5);
    expect(await api(app, owner, "GET", "/api/providers")).toEqual(before);
  });

  it("neither a saved nor a freshly listed model on Messages promises audio", async () => {
    const owner = await signUp(app, "audio");
    const name = pick("hears", (e) => e.chat && e.audioIn === true).id;
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), protocol: "anthropic", models: [{ name }] });
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: name }] }) }));
    const list = await api(app, owner, "POST", `/api/providers/${p.id}/models/list`);
    expect(list.json.listed.length).toBe(1);
    expect(list.json.listed[0]).not.toHaveProperty("audioIn");
    expect(p.models[0]).not.toHaveProperty("audioIn");
  });

  it("a listed model the catalogue knows comes with its abilities — reportedTools, and what else it takes and answers with — only as true; an unknown name with none", async () => {
    const owner = await signUp(app, "abel");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl() });
    const known = [
      pick("uses tools and takes audio", (e) => e.chat && e.tools === true && e.audioIn === true),
      pick("answers with video", (e) => e.videoOut === true),
      pick("answers with images without tools", (e) => e.imageOut === true && e.tools !== true),
    ];
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [...known.map((e) => ({ id: e.id })), { id: "my-tools-audio-model" }] }) }));
    const got = (await api(app, owner, "POST", `/api/providers/${p.id}/models/list`)).json.listed;
    expect(got.slice(0, 3)).toEqual(known.map((e) => ({ name: e.id, ...hintsOf(e), added: false, via: "openai_chat" })));
    expect(got[0]).toMatchObject({ reportedTools: true, audioIn: true });
    expect(got[2]).not.toHaveProperty("reportedTools");
    expect(got[3]).toEqual({ name: "my-tools-audio-model", vision: false, pdf: false, reasoning: false, chat: false, known: false, added: false, via: "openai_chat" });
  });

  it("added follows the saved models; a body that is no object is 400", async () => {
    const owner = await signUp(app, "addy");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl() });
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [{ id: "a" }, { id: "b" }] }) }));
    const added = async () => (await api(app, owner, "POST", `/api/providers/${p.id}/models/list`)).json.listed.map((m: any) => [m.name, m.added]);
    expect(await added()).toEqual([["a", false], ["b", false]]);
    expect((await api(app, owner, "PATCH", `/api/providers/${p.id}`, { models: [{ name: "b" }, { name: "c" }] })).status).toBe(200);
    expect(await added()).toEqual([["a", false], ["b", true]]);
    for (const body of [[], [1]]) expect([body, (await api(app, owner, "POST", `/api/providers/${p.id}/models/list`, body)).status]).toEqual([body, 400]);
  });

  it("search receives the whole discovered list even when the provider lists more than 1 000 models", async () => {
    const owner = await signUp(app, "many");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl() });
    const ids = Array.from({ length: 149_000 }, (_, i) => i.toString(36).padStart(4, "0"));
    const body = JSON.stringify({ data: ids.map((id) => ({ id })) });
    expect(body.length).toBeLessThan(2 * 1024 * 1024);
    stub.answer(() => ({ status: 200, body }));
    const started = Date.now();
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/list`);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.json.listed.map((m: any) => m.name)).toEqual(ids.slice(0, 1000));
    // Past the first 1 000 entries nothing is looked at, even when none of those is a usable name.
    stub.answer(() => ({ status: 200, body: JSON.stringify({ data: [...Array.from({ length: 1000 }, () => ({ id: "" })), { id: "late" }] }) }));
    expect(await api(app, owner, "POST", `/api/providers/${p.id}/models/list`)).toEqual({ status: 200, json: { ok: true, listed: [], source: "upstream", unlisted: [], listingRev: 2 } });
  });

  it("a failure is answered as 测试连接 answers it (a 200, ok false, the code and the provider's status), with the code refresh would give", async () => {
    const owner = await signUp(app, "lars");
    const p = await mustCreate(owner, { baseUrl: stub.baseUrl(), models: [{ name: "kept" }] });
    const call = (route: string, id = p.id) => api(app, owner, "POST", `/api/providers/${id}/${route}`);
    const cases: Array<[number, string, Record<string, string>]> = [
      [401, '{"error":"bad key"}', {}],
      [403, '{"error":"forbidden"}', {}],
      [404, '{"error":"no such path"}', {}],
      [405, '{"error":"method not allowed"}', {}],
      [429, '{"error":"slow down"}', {}],
      [500, '{"error":"oops"}', {}],
      [200, "<html>not json</html>", { "content-type": "text/html" }],
      [302, "", { location: "https://127.0.0.1/" }],
    ];
    for (const [status, body, headers] of cases) {
      stub.answer(() => ({ status, body, headers }));
      const [list, test, refresh] = [await call("models/list"), await call("test"), await call("models/refresh")];
      expect(test.json.protocol).toBe("openai_chat");
      expect([status, list]).toEqual([status, { ...test, json: withoutProtocol(test.json) }]);
      expect([status, list.status, list.json.ok, list.json.error]).toEqual([status, 200, false, refresh.json.error]);
      expect(Object.keys(list.json).sort()).toEqual(status === 302 ? ["error", "ok"] : ["detail", "error", "ok", "upstreamStatus"]);
    }
    // (This host is in no catalogue: a 404 stays a failure. provider-catalog.test.ts has the catalogue's.)
    stub.answer(() => ({ status: 404, body: "{}" }));
    expect(await call("models/list")).toEqual({
      status: 200,
      json: { ok: false, error: "provider_unavailable", upstreamStatus: "404", detail: { upstreamStatus: "404", message: "{}" } },
    });
    const q = await mustCreate(owner, { name: "private", baseUrl: "https://192.168.0.10/v1" });
    expect(await call("models/list", q.id)).toEqual({ status: 200, json: { ok: false, error: "address_not_allowed" } });
    expect((await call("models/refresh", q.id)).json.error).toBe("address_not_allowed");
    // Nothing changed.
    expect((await api(app, owner, "GET", "/api/providers")).json.providers.map((x: any) => x.models.map((m: any) => m.name))).toEqual([["kept"], []]);
  });
});

describe("an Agent's provider model", () => {
  it("a stored models value that is malformed counts as no models: listing works and choosing one is 400, not 500", async () => {
    const owner = await signUp(app, "mal");
    const insert = async (name: string, models: string) =>
      (
        await db.query<{ id: string }>(
          // One interface, OpenAI Chat, at https://api.example.com/v1 (migration 085's shape).
          `with p as (insert into providers (owner_id, name, base_url, key_cipher, key_last4, models)
                      values ($1, $2, 'https://api.example.com', '\\x00', 'abcd', $3::jsonb) returning id),
                e as (insert into provider_endpoints (provider_id, protocol) select id, 'openai_chat' from p)
           select id from p`,
          [owner.id, name, models],
        )
      ).rows[0]!.id;
    const object = await insert("object", '{"name":"m"}');
    const text = await insert("text", '"m"');
    const mixed = await insert("mixed", '[1, {"name": 5}, {"name": "m", "reasoning": "yes"}, {"name": "ok", "vision": false, "pdf": false, "reasoning": true, "contextTokens": 4000}]');

    const listed = (await api(app, owner, "GET", "/api/providers")).json.providers;
    expect(listed.map((p: any) => [p.name, p.models.map((m: any) => m.name)])).toEqual([["object", []], ["text", []], ["mixed", ["ok"]]]);
    expect((await createAgent(app, owner, { model: useModel(object, "m") })).status).toBe(400);
    expect((await createAgent(app, owner, { model: useModel(text, "m") })).status).toBe(400);
    expect((await createAgent(app, owner, { model: useModel(mixed, "m") })).status).toBe(400);
    expect((await createAgent(app, owner, { model: useModel(mixed, "ok"), reasoning: "high" })).status).toBe(201);
  });
});
