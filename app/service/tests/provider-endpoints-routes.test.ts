import { modelHints } from "../src/providers/hints.ts";
import type http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DetectTarget, ProviderProbe } from "../src/providers/probe.ts";
import { loadProviderForCall } from "../src/providers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { answerCanned, protocolStub, STUB_MODEL, type ProtocolStub, type StubRequest } from "./helpers/models.ts";

/**
 * The provider routes with several interfaces (docs/design/2026-12-04-provider-endpoints.md §4, §5, §6, §10; task T5):
 * create with `interfaces` and with the shorthand, the two detection routes, PATCH's rules and errors, `route_change`, the
 * listing (one read per distinct address, carrying every interface on it) and its apply, and the test per interface.
 */

const { app, db } = useApp({ env: SITE_ENV, allowInsecureLocal: true });
let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});

const KEY = "sk-agg-Key-0123456789";
const ALL = ["openai_chat", "openai_responses", "anthropic", "gemini"];
/** The stub's root (`http://127.0.0.1:<port>`): the aggregator's one main address. */
const root = () => stub.baseUrl.replace(/\/v1$/, "");
const secret = () => app.deps.config.providerKeySecret;

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const form = (req: StubRequest): "openai" | "anthropic" | "gemini" | null =>
  req.headers.authorization === `Bearer ${KEY}` ? "openai" : req.headers["x-api-key"] === KEY ? "anthropic" : req.headers["x-goog-api-key"] === KEY ? "gemini" : null;

/** The measured aggregator (design §0): GPT and Claude on one /v1 list with `owned_by`, a Responses-only model declared. */
const AGG_LIST = {
  data: [
    { id: "gpt-6-sol", owned_by: "openai" },
    { id: "claude-sonnet-5-5", owned_by: "anthropic" },
    { id: "o9-pro", owned_by: "openai", supported_endpoint_types: ["openai-response"] },
  ],
};
const GEMINI_LIST = { models: [{ name: "models/gemini-2.5-pro", owned_by: "google" }] };

/** How the stub answers: each list by its path and form (null: 404), and each interface's request. */
const lists: { openai: unknown; anthropic: unknown; gemini: unknown; claudeAt: unknown } = { openai: AGG_LIST, anthropic: null, gemini: GEMINI_LIST, claudeAt: null };
function aggregator(req: StubRequest, res: http.ServerResponse) {
  const path = req.path.split("?")[0]!;
  if (req.method === "GET" && path === "/v1/models") {
    const which = form(req);
    const body = which === "openai" ? lists.openai : which === "anthropic" ? lists.anthropic : null;
    return body === null ? send(res, 404, '{"error":"not here"}') : send(res, 200, body);
  }
  if (req.method === "GET" && path === "/v1beta/models") return lists.gemini === null ? send(res, 404, "{}") : send(res, 200, lists.gemini);
  if (req.method === "GET" && path === "/claude/v1/models") return lists.claudeAt === null ? send(res, 404, "{}") : send(res, 200, lists.claudeAt);
  // Detection's one non-streaming request per interface (design §4): each interface's own 200 shape.
  if (req.method === "POST" && req.body?.stream !== true) {
    if (path === "/v1/chat/completions") return send(res, 200, { choices: [] });
    if (path === "/v1/responses") return send(res, 200, { object: "response" });
    if (path === "/v1/messages") return send(res, 200, { type: "message" });
    if (path.startsWith("/v1beta/models/")) return send(res, 404, "{}");
  }
  return answerCanned(req, res);
}

beforeEach(() => {
  stub.reset();
  stub.answer(aggregator);
  Object.assign(lists, { openai: AGG_LIST, anthropic: null, gemini: GEMINI_LIST, claudeAt: null });
});

const create = (who: Actor, body: Record<string, unknown>) => api(app, who, "POST", "/api/providers", { name: "Agg", apiKey: KEY, ...body });
async function mustCreate(who: Actor, body: Record<string, unknown>) {
  const res = await create(who, body);
  if (res.status !== 201) throw new Error(`create provider: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json;
}
const patch = (who: Actor, id: string, body: unknown) => api(app, who, "PATCH", `/api/providers/${id}`, body);
const stored = async (id: string) =>
  (await db.query<{ models: Array<Record<string, any>>; listing: any; listing_rev: number; key_origins: string[] }>("select models, listing, listing_rev, key_origins from providers where id = $1", [id])).rows[0]!;
const endpointRows = async (id: string) =>
  (await db.query<{ protocol: string; base_url: string | null }>("select protocol, base_url from provider_endpoints where provider_id = $1 order by protocol", [id])).rows;
const paths = () => stub.requests.map((r) => `${r.method} ${r.path.split("?")[0]} ${form(r)}`);
const plain = (name: string, over: Record<string, unknown> = {}) => {
  const { vision, pdf, reasoning, reasoningLevels, contextTokens } = modelHints(name);
  return { name, automaticAbilities: { vision, pdf, reasoning }, reportedLevels: reasoningLevels, effectiveContextTokens: contextTokens ?? 131000, ...over };
};
/** `gpt-6-sol` as a view shows it: the catalogue knows the gpt family (its family's interface, and its word that it calls tools). */
const gpt = (over: Record<string, unknown> = {}) => plain("gpt-6-sol", { reportedTools: true, ...over });

describe("creating with interfaces, and with the shorthand (§10)", () => {
  it("interfaces and overrides: the view has the main address, every interface with its effective address, no protocol; models carry via", async () => {
    const owner = await signUp(app, "cora");
    const res = await create(owner, {
      baseUrl: `${root()}/v1`,
      interfaces: ["anthropic", "openai_chat"],
      overrides: [{ protocol: "anthropic", baseUrl: `${root()}/claude` }],
      models: [{ name: "m", interface: "anthropic" }, { name: "n" }],
    });
    expect(res.status).toBe(201);
    expect(res.json).toEqual({
      id: expect.any(String),
      name: "Agg",
      keyLast4: "6789",
      baseUrl: root(),
      endpoints: [
        { protocol: "openai_chat", baseUrl: `${root()}/v1`, override: false },
        { protocol: "anthropic", baseUrl: `${root()}/claude/v1`, override: true },
      ],
      // (`automaticVia`: where 自动 would call the pinned model instead, as an unpinned one of the same kind is.)
      models: [plain("m", { interface: "anthropic", interfaceBy: "owner", via: "anthropic", basis: "owner", automaticVia: "openai_chat" }), plain("n", { via: "openai_chat", basis: "default" })],
    });
    expect(await endpointRows(res.json.id)).toEqual([
      { protocol: "anthropic", base_url: `${root()}/claude/v1` },
      { protocol: "openai_chat", base_url: null },
    ]);
    expect((await stored(res.json.id)).key_origins).toEqual([root()]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([res.json]);
  });

  it("the shorthand { protocol, baseUrl } is that one interface at exactly the URL it always stored (§1's main address)", async () => {
    const owner = await signUp(app, "shor");
    const cases: Array<[string, string, string, string]> = [
      // protocol, typed, effective (as before), shown main address
      ["anthropic", "https://api.example.com/v1", "https://api.example.com/v1", "https://api.example.com"],
      ["gemini", "https://api.example.com", "https://api.example.com/v1beta", "https://api.example.com"],
      ["openai_chat", "https://open.example.com/api/paas/v4", "https://open.example.com/api/paas/v4", "https://open.example.com/api/paas/v4"],
      ["openai_responses", "https://x.example.com/custom#", "https://x.example.com/custom", "https://x.example.com/custom#"],
    ];
    for (const [protocol, typed, effective, shown] of cases) {
      const p = await mustCreate(owner, { name: protocol, protocol, baseUrl: typed });
      expect([protocol, p.baseUrl, p.endpoints]).toEqual([protocol, shown, [{ protocol, baseUrl: effective, override: false }]]);
      expect(p).not.toHaveProperty("protocol");
      // What a call reads (unchanged): its one protocol at its one URL.
      const call = (await loadProviderForCall(db, owner.id, p.id, secret()))!;
      expect([call.protocol, call.baseUrl]).toEqual([protocol, effective]);
      // Saving the shown address back changes nothing.
      expect((await patch(owner, p.id, { baseUrl: p.baseUrl })).json).toEqual(p);
    }
  });

  it("refuses what does not fit (400 invalid_request) and creates nothing", async () => {
    const owner = await signUp(app, "refu");
    const base = { baseUrl: "https://api.example.com/v1" };
    const bad: Array<Record<string, unknown>> = [
      { ...base },
      { ...base, interfaces: [] },
      { ...base, interfaces: ["openai"] },
      { ...base, interfaces: ["openai_chat"], protocol: "openai_chat" },
      { ...base, interfaces: ["openai_chat", "openai_chat", "anthropic", "gemini", "openai_responses"] },
      { ...base, interfaces: ["openai_chat"], overrides: [{ protocol: "anthropic", baseUrl: "https://api.example.com/a" }] },
      { ...base, interfaces: ["anthropic"], overrides: [{ protocol: "anthropic", baseUrl: "ftp://api.example.com/a" }] },
      { ...base, interfaces: ["anthropic"], overrides: [{ protocol: "anthropic", baseUrl: null }] },
      { ...base, interfaces: ["anthropic"], overrides: [{ protocol: "anthropic", baseUrl: "https://a.example.com" }, { protocol: "anthropic", baseUrl: "https://b.example.com" }] },
      { ...base, interfaces: ["anthropic"], models: [{ name: "m", sources: [] }] },
      { ...base, interfaces: ["anthropic"], models: [{ name: "m", interface: "openai" }] },
      { ...base, interfaces: ["anthropic"], models: [{ name: "m", interfaceBy: "owner" }] },
      { baseUrl: "not a url", interfaces: ["anthropic"] },
    ];
    for (const body of bad) expect([body, (await create(owner, body)).status]).toEqual([body, 400]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([]);
  });
});

describe("detection (§4)", () => {
  /** The aggregator serves three interfaces. Trying a listed chat model on Gemini gets a real 404. */
  const AGG_DETECTED = [
    { protocol: "openai_chat", result: "present", upstreamStatus: "200" },
    { protocol: "openai_responses", result: "present", upstreamStatus: "200" },
    { protocol: "anthropic", result: "present", upstreamStatus: "200" },
    { protocol: "gemini", result: "not_detected", upstreamStatus: "404" },
  ];

  it("before saving: the typed key to the typed address only; one listing and one request per interface with a candidate; nothing stored", async () => {
    const owner = await signUp(app, "dete");
    const res = await api(app, owner, "POST", "/api/providers/detect", { baseUrl: `${root()}/v1`, apiKey: KEY });
    expect(res).toEqual({ status: 200, json: { detected: AGG_DETECTED } });
    expect(paths().sort()).toEqual([
      "GET /v1/models openai", "POST /v1/chat/completions openai", "POST /v1/messages anthropic", "POST /v1/responses openai",
      expect.stringMatching(/^POST \/v1beta\/models\/[^/]+:generateContent gemini$/),
    ]);
    // Every request carried the typed key, the way its interface presents it.
    expect(stub.requests.every((r) => form(r) !== null)).toBe(true);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([]);
    expect((await db.query("select count(*)::int as n from providers where owner_id = $1", [owner.id])).rows[0].n).toBe(0);
  });

  it("before saving: a body that does not fit is 400 and nothing is sent", async () => {
    const owner = await signUp(app, "detb");
    for (const body of [{}, { baseUrl: `${root()}/v1` }, { apiKey: KEY }, { baseUrl: "ftp://x.example.com", apiKey: KEY }, { baseUrl: `${root()}/v1`, apiKey: "short" }, { baseUrl: `${root()}/v1`, apiKey: KEY, overrides: [{ protocol: "x", baseUrl: root() }] }, { baseUrl: `${root()}/v1`, apiKey: KEY, other: 1 }]) {
      expect([body, (await api(app, owner, "POST", "/api/providers/detect", body)).status]).toEqual([body, 400]);
    }
    expect(stub.requests).toEqual([]);
  });

  it("on edit: the saved key, under keyMaySend; an address on an origin the key was not entered for gets nothing", async () => {
    const owner = await signUp(app, "dede");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat"] });
    expect(await api(app, owner, "POST", `/api/providers/${p.id}/detect`)).toEqual({ status: 200, json: { detected: AGG_DETECTED } });
    expect(stub.requests.every((r) => form(r) !== null)).toBe(true);

    // An unsaved main address elsewhere: its listing is refused before anything is sent, so nothing is detected.
    stub.requests.length = 0;
    const elsewhere = await api(app, owner, "POST", `/api/providers/${p.id}/detect`, { baseUrl: "https://elsewhere.example/v1" });
    expect(elsewhere.status).toBe(200);
    expect(elsewhere.json.detected.map((d: { result: string }) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
    expect(stub.requests).toEqual([]);

    // One interface moved elsewhere: that one is blocked, nothing goes there; the others as before.
    stub.requests.length = 0;
    const moved = await api(app, owner, "POST", `/api/providers/${p.id}/detect`, { overrides: [{ protocol: "anthropic", baseUrl: "https://elsewhere.example/v1" }] });
    expect(moved.json.detected).toEqual([AGG_DETECTED[0], AGG_DETECTED[1], { protocol: "anthropic", result: "blocked" }, AGG_DETECTED[3]]);
    expect(stub.requests.some((r) => r.path.startsWith("/v1/messages"))).toBe(false);

    // Someone else's provider: the 404 of an id that does not exist, nothing sent.
    const eve = await signUp(app, "evie");
    stub.requests.length = 0;
    expect(await api(app, eve, "POST", `/api/providers/${p.id}/detect`)).toEqual({ status: 404, json: { error: "not_found" } });
    expect(stub.requests).toEqual([]);
  });
});

describe("detection: what the probe is given", () => {
  const seen: DetectTarget[] = [];
  const recording: ProviderProbe = {
    test: async () => {},
    listModels: async () => [],
    detect: async (t) => {
      seen.push(t);
      return ALL.map((protocol) => ({ protocol: protocol as "openai_chat", result: "not_detected" as const }));
    },
  };
  // RATE_LIMIT_SCALE 1: the budget of the calls to providers is its real 10 a minute here (the harness raises it).
  const other = useApp({ env: { RATE_LIMIT_SCALE: "1" }, allowInsecureLocal: true, providerProbe: recording });
  beforeEach(() => void (seen.length = 0));

  it("before saving: the typed key, the typed main address and overrides, and the typed origins (said: \"typed\")", async () => {
    const owner = await signUp(other.app, "tyde");
    const res = await api(other.app, owner, "POST", "/api/providers/detect", {
      baseUrl: "https://api.example.com/v1",
      apiKey: KEY,
      overrides: [{ protocol: "anthropic", baseUrl: "https://claude.example.com" }],
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ baseUrl: "https://api.example.com", baseAsTyped: false, apiKey: KEY, overrides: { anthropic: "https://claude.example.com/v1" }, keyOrigins: "typed" }]);
  });

  it("on edit: the saved key and its saved origins, the stored overrides under what is typed", async () => {
    const owner = await signUp(other.app, "tyed");
    const p = (
      await api(other.app, owner, "POST", "/api/providers", {
        name: "x",
        apiKey: KEY,
        baseUrl: "https://api.example.com/v1",
        interfaces: ["openai_chat", "anthropic"],
        overrides: [{ protocol: "anthropic", baseUrl: "https://api.example.com/claude" }],
      })
    ).json;
    expect((await api(other.app, owner, "POST", `/api/providers/${p.id}/detect`)).status).toBe(200);
    expect((await api(other.app, owner, "POST", `/api/providers/${p.id}/detect`, { baseUrl: "https://api.example.com/v2", overrides: [{ protocol: "anthropic", baseUrl: null }] })).status).toBe(200);
    expect(seen).toEqual([
      { baseUrl: "https://api.example.com", baseAsTyped: false, apiKey: KEY, overrides: { anthropic: "https://api.example.com/claude/v1" }, keyOrigins: ["https://api.example.com"] },
      { baseUrl: "https://api.example.com/v2", baseAsTyped: false, apiKey: KEY, overrides: {}, keyOrigins: ["https://api.example.com"] },
    ]);
  });

  it("both routes charge the budget of the calls to providers (10 together) before any request", async () => {
    const owner = await signUp(other.app, "budg");
    const p = (await api(other.app, owner, "POST", "/api/providers", { name: "x", apiKey: KEY, baseUrl: "https://api.example.com/v1", interfaces: ["openai_chat"] })).json;
    for (let i = 0; i < 5; i++) expect((await api(other.app, owner, "POST", "/api/providers/detect", { baseUrl: "https://api.example.com/v1", apiKey: KEY })).status).toBe(200);
    for (let i = 0; i < 5; i++) expect((await api(other.app, owner, "POST", `/api/providers/${p.id}/detect`)).status).toBe(200);
    expect((await api(other.app, owner, "POST", "/api/providers/detect", { baseUrl: "https://api.example.com/v1", apiKey: KEY })).status).toBe(429);
    expect((await api(other.app, owner, "POST", `/api/providers/${p.id}/test`)).status).toBe(429);
    expect(seen).toHaveLength(10);
  });
});

describe("PATCH: interfaces, overrides, the model's interface, and their errors (§2, §10)", () => {
  it("ticks, overrides (set, cleared, an override ticking its row), the model's interface (owner's, then 自动)", async () => {
    const owner = await signUp(app, "pata");
    const p = await mustCreate(owner, { protocol: "anthropic", baseUrl: `${root()}/v1`, models: [{ name: "gpt-6-sol" }] });
    const id = p.id;
    const both = await patch(owner, id, { interfaces: ["openai_chat", "anthropic"] });
    expect(both.json.endpoints).toEqual([
      { protocol: "openai_chat", baseUrl: `${root()}/v1`, override: false },
      { protocol: "anthropic", baseUrl: `${root()}/v1`, override: false },
    ]);
    expect((await patch(owner, id, { overrides: [{ protocol: "anthropic", baseUrl: `${root()}/claude` }] })).json.endpoints[1]).toEqual({ protocol: "anthropic", baseUrl: `${root()}/claude/v1`, override: true });
    expect((await patch(owner, id, { overrides: [{ protocol: "anthropic", baseUrl: null }] })).json.endpoints[1]).toEqual({ protocol: "anthropic", baseUrl: `${root()}/v1`, override: false });
    const ticked = await patch(owner, id, { overrides: [{ protocol: "gemini", baseUrl: `${root()}/g` }] });
    expect(ticked.json.endpoints.map((e: { protocol: string }) => e.protocol)).toEqual(["openai_chat", "anthropic", "gemini"]);
    expect(ticked.json.endpoints[2]).toEqual({ protocol: "gemini", baseUrl: `${root()}/g/v1beta`, override: true });

    const pinned = await patch(owner, id, { models: [{ name: "gpt-6-sol", interface: "anthropic" }] });
    expect(pinned.json.models[0]).toEqual(gpt({ interface: "anthropic", interfaceBy: "owner", via: "anthropic", basis: "owner", automaticVia: "openai_chat" }));
    // A model sent without `interface` keeps the stored choice; null is 自动 again.
    expect((await patch(owner, id, { models: [{ name: "gpt-6-sol", vision: true }] })).json.models[0]).toMatchObject({ interface: "anthropic", interfaceBy: "owner", vision: true });
    expect((await patch(owner, id, { models: [{ name: "gpt-6-sol", interface: null }] })).json.models[0]).toEqual(gpt({ via: "openai_chat", basis: "family" }));
  });

  it("errors: 400 invalid_request for an empty set or an override outside it; 400 key_required for a new origin without the key; nothing written", async () => {
    const owner = await signUp(app, "pate");
    const p = await mustCreate(owner, { baseUrl: "https://api.example.com/v1", interfaces: ["openai_chat", "anthropic"] });
    const cases: Array<[unknown, number, string | undefined]> = [
      [{ interfaces: [] }, 400, "invalid_request"],
      [{ interfaces: ["openai_chat"], overrides: [{ protocol: "anthropic", baseUrl: "https://api.example.com/a" }] }, 400, "invalid_request"],
      [{ interfaces: ["openai"] }, 400, undefined],
      [{ overrides: [{ protocol: "anthropic", baseUrl: "ftp://api.example.com/a" }] }, 400, undefined],
      [{ overrides: [{ protocol: "anthropic", baseUrl: "https://other.example/v1" }] }, 400, "key_required"],
      [{ baseUrl: "https://other.example/v1" }, 400, "key_required"],
      [{ models: [{ name: "m", sources: [{ address: "https://x.example", kind: "list", declared: ["anthropic"] }] }] }, 400, undefined],
      [{ protocol: "anthropic" }, 400, undefined],
      [{ listingRev: "1" }, 400, undefined],
      [{ confirm: "yes" }, 400, undefined],
    ];
    for (const [body, status, error] of cases) {
      const res = await patch(owner, p.id, body);
      expect([body, res.status, error === undefined ? undefined : res.json.error]).toEqual([body, status, error]);
    }
    expect((await api(app, owner, "GET", "/api/providers")).json.providers).toEqual([p]);
    // With the key, an interface may move to another origin; the key's origins are then the main one and every effective one.
    const moved = await patch(owner, p.id, { overrides: [{ protocol: "anthropic", baseUrl: "https://other.example/v1" }], apiKey: "sk-new-key-00001111" });
    expect(moved.status).toBe(200);
    expect((await stored(p.id)).key_origins).toEqual(["https://api.example.com", "https://other.example"]);
  });
});

describe("route_change (§6)", () => {
  it("a repair saves just the model and interface tested even when other routes also answered", async () => {
    const owner = await signUp(app, "onerepair");
    const models = [{ name: "first" }, { name: "second" }];
    const p = await mustCreate(owner, { baseUrl: root(), interfaces: ["anthropic"], models });
    await patch(owner, p.id, { interfaces: ["anthropic", "openai_chat", "openai_responses"] });
    const test = (model: string, protocol: string) => api(app, owner, "POST", `/api/providers/${p.id}/test`, { model, protocol });
    for (const { name } of models) {
      stub.answer((_req, res) => send(res, 400, { error: { code: "model_not_supported", type: "new_api_error" } }));
      expect((await test(name, "anthropic")).json.error).toBe("model_refused");
      stub.answer(aggregator);
      expect((await test(name, "openai_chat")).json.ok).toBe(true);
    }
    expect((await test("second", "openai_responses")).json.ok).toBe(true);
    const missing = await patch(owner, p.id, { repair: { model: "first", protocol: "openai_responses" } });
    expect(missing.status).toBe(409);
    expect(missing.json.changes).toEqual([]);
    const saved = await patch(owner, p.id, { repair: { model: "second", protocol: "openai_responses" } });
    expect(saved.status).toBe(200);
    expect(saved.json.models.map((m: { via: string }) => m.via)).toEqual(["anthropic", "openai_responses"]);
  });

  it("a confirmation cannot move a conversation to a different proven interface", async () => {
    const owner = await signUp(app, "routeproof");
    const model = "gpt-6-sol";
    const p = await mustCreate(owner, { baseUrl: root(), interfaces: ["anthropic"], models: [{ name: model }] });
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: p.id, model } });
    const test = (protocol: string) => api(app, owner, "POST", `/api/providers/${p.id}/test`, { model, protocol });
    expect((await patch(owner, p.id, { interfaces: ["anthropic", "openai_chat", "openai_responses"] })).status).toBe(200);
    stub.answer((_req, res) => send(res, 400, { error: { code: "model_not_supported", type: "new_api_error" } }));
    expect((await test("anthropic")).json.error).toBe("model_refused");
    stub.answer(aggregator);
    expect((await test("openai_responses")).json.ok).toBe(true);
    const first = await patch(owner, p.id, {});
    expect(first.json.changes[0].to.protocol).toBe("openai_responses");
    expect((await test("openai_chat")).json.ok).toBe(true);
    const stale = await patch(owner, p.id, { confirm: true });
    expect(stale.status).toBe(409);
    expect(stale.json.changes[0].to.protocol).toBe("openai_chat");
    expect((await stored(p.id)).models[0]!.interface).toBe("anthropic");
    expect((await patch(owner, p.id, { confirm: first.json.changes })).status).toBe(409);
    expect((await patch(owner, p.id, { confirm: stale.json.changes })).status).toBe(200);
  });

  it("shows the path the Anthropic SDK actually uses for the bare official address with a trailing hash", async () => {
    const owner = await signUp(app, "barepath");
    const p = await mustCreate(owner, { baseUrl: root(), interfaces: ["anthropic"], models: [{ name: STUB_MODEL }] });
    await mustCreateAgent(app, owner, { model: { source: "provider", providerId: p.id, model: STUB_MODEL } });
    const result = await patch(owner, p.id, { baseUrl: "https://api.anthropic.com#", apiKey: KEY });
    expect(result.json.changes[0].to.url).toBe("https://api.anthropic.com/v1/messages");
  });

  it("a save that would move a live Agent's next turn is 409 with the Agents and nothing is written; with confirm it is saved", async () => {
    const owner = await signUp(app, "rout");
    const p = await mustCreate(owner, { protocol: "anthropic", baseUrl: `${root()}/v1`, models: [{ name: "gpt-6-sol" }, { name: "idle" }] });
    const agent = await mustCreateAgent(app, owner, { name: "Sol", model: { source: "provider", providerId: p.id, model: "gpt-6-sol" } });
    const origin = root();

    // Enabling Chat moves the GPT model there (rule 4: Chat when the provider has it).
    const move = { interfaces: ["openai_chat", "anthropic"], models: [{ name: "gpt-6-sol", interface: "openai_chat" }] };
    const refused = await patch(owner, p.id, move);
    expect(refused).toEqual({
      status: 409,
      json: { error: "route_change", changes: [{ model: "gpt-6-sol", agents: [{ id: agent.id, name: "Sol" }], from: { protocol: "anthropic", url: `${origin}/v1/messages`, state: "unverified" }, to: { protocol: "openai_chat", url: `${origin}/v1/chat/completions`, state: "unverified" } }] },
    });
    expect(await patch(owner, p.id, { ...move, confirm: false })).toEqual(refused);
    expect(await endpointRows(p.id)).toEqual([{ protocol: "anthropic", base_url: null }]);

    // A changed path alone moves the conversation. A rename alone does not.
    expect((await patch(owner, p.id, { baseUrl: `${origin}/team/v1` })).json.changes[0].to.url).toBe(`${origin}/team/v1/messages`);
    expect((await patch(owner, p.id, { name: "Renamed", models: [{ name: "gpt-6-sol" }, { name: "idle", vision: true }] })).status).toBe(200);

    const saved = await patch(owner, p.id, { ...move, confirm: refused.json.changes });
    expect(saved.status).toBe(200);
    expect(saved.json.models[0]).toMatchObject({ name: "gpt-6-sol", via: "openai_chat" });
    expect(await endpointRows(p.id)).toEqual([{ protocol: "anthropic", base_url: null }, { protocol: "openai_chat", base_url: null }]);
    // Removing a model makes it unavailable. Adding it back is a first destination, and neither sends turns elsewhere.
    expect((await patch(owner, p.id, { models: [] })).status).toBe(200);
    expect((await patch(owner, p.id, move)).status).toBe(200);
  });
});

describe("listing and applying a sync (§5): one read per distinct address, carrying every interface on it", () => {
  const aggregatorBody = (over: Record<string, unknown> = {}) => ({ baseUrl: `${root()}/v1`, interfaces: ALL, models: [{ name: "gpt-6-sol" }], ...over });
  const list = (who: Actor, id: string) => api(app, who, "POST", `/api/providers/${id}/models/list`);

  it("the aggregator end to end: create → list → apply; the saved models carry their sources and route by them, only the selected are added", async () => {
    const owner = await signUp(app, "aggr");
    const p = await mustCreate(owner, aggregatorBody());
    expect(p.models).toEqual([gpt({ via: "openai_chat", basis: "family" })]);

    const listed = await list(owner, p.id);
    expect(listed.status).toBe(200);
    // Chat, Responses and Anthropic share root/v1: read once, in the OpenAI form; Gemini at root/v1beta in its own.
    expect(paths()).toEqual(["GET /v1/models openai", "GET /v1beta/models gemini"]);
    expect(listed.json).toMatchObject({ ok: true, source: "upstream", unlisted: [], listingRev: 1 });
    expect(listed.json.listed.map((m: Record<string, unknown>) => [m.name, m.added, m.via, m.unavailable])).toEqual([
      ["gpt-6-sol", true, "openai_chat", undefined],
      ["claude-sonnet-5-5", false, "anthropic", undefined],
      ["o9-pro", false, "openai_responses", undefined],
      ["gemini-2.5-pro", false, "gemini", undefined],
    ]);
    const snapshot = (await stored(p.id)).listing;
    expect(snapshot.reads).toEqual([
      { protocols: ["openai_chat", "openai_responses", "anthropic"], address: `${root()}/v1`, listed: true },
      { protocols: ["gemini"], address: `${root()}/v1beta`, listed: true },
    ]);
    // Nothing of the models changed by listing.
    expect((await stored(p.id)).models).toEqual([{ name: "gpt-6-sol" }]);

    // 完成: the saved model and the one selected; sources come from the snapshot, never from the client.
    const applied = await patch(owner, p.id, { models: [{ name: "gpt-6-sol" }, { name: "o9-pro" }], listingRev: 1 });
    expect(applied.status).toBe(200);
    expect((await stored(p.id)).models.map((m) => [m.name, m.sources])).toEqual([
      ["gpt-6-sol", [{ address: `${root()}/v1`, kind: "list", ownedBy: "openai" }]],
      ["o9-pro", [{ address: `${root()}/v1`, kind: "list", declared: ["openai_responses"], ownedBy: "openai" }]],
    ]);
    expect(applied.json.models).toEqual([
      gpt({ via: "openai_chat", basis: "family" }),
      plain("o9-pro", { via: "openai_responses", basis: "declared", declared: ["openai_responses"] }),
    ]);
    // Sources and what was learned are not shown.
    expect(JSON.stringify(applied.json)).not.toMatch(/sources|learned"/);
  });

  it("one address: a Chat form that gives no list and an Anthropic form that does are one read, listed; neither erases the other", async () => {
    const owner = await signUp(app, "same");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"] });
    lists.openai = null;
    lists.anthropic = { data: [{ id: "claude-sonnet-5-5", type: "model" }] };
    const listed = await list(owner, p.id);
    expect(listed.json).toMatchObject({ ok: true, unlisted: [], listingRev: 1 });
    expect(listed.json.listed.map((m: { name: string }) => m.name)).toEqual(["claude-sonnet-5-5"]);
    expect(paths()[0]).toBe("GET /v1/models openai");
    expect(paths().at(-1)).toBe("GET /v1/models anthropic");
    expect((await stored(p.id)).listing.reads).toEqual([{ protocols: ["openai_chat", "anthropic"], address: `${root()}/v1`, listed: true }]);
    expect((await patch(owner, p.id, { models: [{ name: "claude-sonnet-5-5" }], listingRev: 1 })).status).toBe(200);
    expect((await stored(p.id)).models[0]!.sources).toEqual([{ address: `${root()}/v1`, kind: "list" }]);

    // A Chat form that lists answers for the address: the Anthropic form is not asked.
    lists.openai = AGG_LIST;
    stub.requests.length = 0;
    expect((await list(owner, p.id)).json).toMatchObject({ ok: true, unlisted: [], listingRev: 2 });
    expect(paths()).toEqual(["GET /v1/models openai"]);

    // Neither form lists: the address gave no list; nothing else did either, so it is the failure, and nothing is stored.
    lists.openai = null;
    lists.anthropic = null;
    const failed = await list(owner, p.id);
    expect(failed.json).toMatchObject({ ok: false, error: "provider_unavailable", upstreamStatus: "404" });
    expect((await stored(p.id)).listing_rev).toBe(2);
  });

  it("an address that gives no list keeps the sources it gave before, beside what another address lists now", async () => {
    const owner = await signUp(app, "keep");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic", "gemini"], models: [{ name: "claude-sonnet-5-5" }] });
    expect((await list(owner, p.id)).json.listingRev).toBe(1);
    expect((await patch(owner, p.id, { models: [{ name: "claude-sonnet-5-5" }], listingRev: 1 })).status).toBe(200);
    const v1 = { address: `${root()}/v1`, kind: "list", ownedBy: "anthropic" };
    expect((await stored(p.id)).models[0]!.sources).toEqual([v1]);

    // root/v1 gives no list now (in either form); Gemini's list names the model too.
    lists.openai = null;
    lists.gemini = { models: [{ name: "models/claude-sonnet-5-5" }] };
    const listed = await list(owner, p.id);
    expect(listed.json).toMatchObject({ ok: true, unlisted: ["openai_chat", "anthropic"], listingRev: 2 });
    expect((await patch(owner, p.id, { models: [{ name: "claude-sonnet-5-5" }], listingRev: 2 })).status).toBe(200);
    expect((await stored(p.id)).models[0]!.sources).toEqual([{ address: `${root()}/v1beta`, kind: "list" }, v1]);
    expect((await api(app, owner, "GET", "/api/providers")).json.providers[0].models[0]).toMatchObject({ via: "anthropic", basis: "family" });
  });

  it("an override that moves one interface to another address: two reads, each in its own form; the snapshot applies", async () => {
    const owner = await signUp(app, "over");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"], overrides: [{ protocol: "anthropic", baseUrl: `${root()}/claude/v1` }] });
    lists.claudeAt = { data: [{ id: "claude-sonnet-5-5", type: "model" }] };
    const listed = await list(owner, p.id);
    expect(paths()).toEqual(["GET /v1/models openai", "GET /claude/v1/models anthropic"]);
    expect(listed.json).toMatchObject({ ok: true, unlisted: [], listingRev: 1 });
    expect((await stored(p.id)).listing.reads).toEqual([
      { protocols: ["openai_chat"], address: `${root()}/v1`, listed: true },
      { protocols: ["anthropic"], address: `${root()}/claude/v1`, listed: true },
    ]);
    expect(listed.json.listed.map((m: { name: string }) => m.name)).toEqual(["gpt-6-sol", "claude-sonnet-5-5", "o9-pro"]);
    expect((await patch(owner, p.id, { models: [{ name: "claude-sonnet-5-5" }], listingRev: 1 })).status).toBe(200);
    expect((await stored(p.id)).models[0]!.sources).toEqual([
      { address: `${root()}/v1`, kind: "list", ownedBy: "anthropic" },
      { address: `${root()}/claude/v1`, kind: "list" },
    ]);
  });

  it("listing_stale: an address edit between list and apply, or a revision that is not the stored one; nothing is written", async () => {
    const owner = await signUp(app, "stal");
    const p = await mustCreate(owner, aggregatorBody());
    expect((await list(owner, p.id)).json.listingRev).toBe(1);
    expect((await patch(owner, p.id, { baseUrl: `${root()}/v2` })).status).toBe(200);
    const before = await stored(p.id);
    expect(await patch(owner, p.id, { models: [{ name: "gpt-6-sol" }, { name: "o9-pro" }], listingRev: 1 })).toEqual({ status: 409, json: { error: "listing_stale" } });
    expect(await stored(p.id)).toEqual(before);

    expect((await patch(owner, p.id, { baseUrl: `${root()}/v1` })).status).toBe(200);
    expect((await list(owner, p.id)).json.listingRev).toBe(2);
    expect(await patch(owner, p.id, { models: [{ name: "gpt-6-sol" }], listingRev: 1 })).toEqual({ status: 409, json: { error: "listing_stale" } });
    expect((await patch(owner, p.id, { models: [{ name: "gpt-6-sol" }], listingRev: 2 })).status).toBe(200);
  });

  it("/models/refresh reads every address, adds every name, stores the snapshot and applies it under one lock", async () => {
    const owner = await signUp(app, "refr");
    const p = await mustCreate(owner, aggregatorBody());
    const res = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    expect(res.status).toBe(200);
    expect(res.json.listed).toEqual(["gpt-6-sol", "claude-sonnet-5-5", "o9-pro", "gemini-2.5-pro"]);
    expect(paths()).toEqual(["GET /v1/models openai", "GET /v1beta/models gemini"]);
    expect(res.json.provider.models.map((m: Record<string, unknown>) => [m.name, m.via])).toEqual([
      ["gpt-6-sol", "openai_chat"],
      ["claude-sonnet-5-5", "anthropic"],
      ["o9-pro", "openai_responses"],
      ["gemini-2.5-pro", "gemini"],
    ]);
    expect((await stored(p.id)).listing_rev).toBe(1);
  });

  it("refresh keeps a live Agent on the same interface when a listing declares a different one", async () => {
    const owner = await signUp(app, "refc");
    // The model routes by default to Chat; once listed, Responses-only (declared) moves it.
    const p = await mustCreate(owner, aggregatorBody({ models: [{ name: "o9-pro" }] }));
    await mustCreateAgent(app, owner, { name: "Nine", model: { source: "provider", providerId: p.id, model: "o9-pro" } });
    const done = await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`);
    expect(done.status).toBe(200);
    expect(done.json.provider.models[0]).toMatchObject({ via: "openai_chat", basis: "kept", declared: ["openai_responses"] });
  });

  it("T5 (parked, night of 12-08): a key saved again while refresh or the list read upstream: what the old key read is listing_stale, and nothing is written", async () => {
    const owner = await signUp(app, "refk");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat"] });
    // While the list is read (with the key as it was), its owner saves the key again in another tab.
    let rekey = true;
    stub.answer(async (req, res) => {
      if (rekey && req.method === "GET" && req.path === "/v1/models") {
        rekey = false;
        await api(app, owner, "PATCH", `/api/providers/${p.id}`, { apiKey: KEY });
      }
      aggregator(req, res);
    });
    expect(await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`)).toEqual({ status: 409, json: { error: "listing_stale" } });
    expect((await stored(p.id)).models).toEqual([]);
    expect((await stored(p.id)).listing_rev).toBe(0);
    rekey = true;
    expect(await list(owner, p.id)).toEqual({ status: 409, json: { error: "listing_stale" } });
    expect((await stored(p.id)).listing_rev).toBe(0);
    // Read with the key it has: taken.
    expect((await api(app, owner, "POST", `/api/providers/${p.id}/models/refresh`)).status).toBe(200);
    expect((await stored(p.id)).listing_rev).toBe(1);
  });

  /** A 200 that is JSON without a list (an empty list, as refresh always read it), and one that is no JSON (a failure). */
  const NO_LIST = { object: "list" };
  const HTML = "<html><body>sign in</body></html>";
  const refresh = (who: Actor, id: string) => api(app, who, "POST", `/api/providers/${id}/models/refresh`);

  it("/models/refresh, two forms at one address: each form's own answer counts, every request once; the second GET's model is added", async () => {
    const owner = await signUp(app, "refo");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"] });
    const both = ["GET /v1/models openai", "GET /v1/models anthropic"];

    // The Chat form gives no list (JSON without one, or HTML); the Anthropic form's list is what is added.
    for (const first of [NO_LIST, HTML]) {
      stub.requests.length = 0;
      lists.openai = first;
      lists.anthropic = { data: [{ id: "claude-sonnet-5-5", type: "model" }] };
      const res = await refresh(owner, p.id);
      expect([first, res.status, res.json.listed]).toEqual([first, 200, ["claude-sonnet-5-5"]]);
      expect(paths()).toEqual(both);
    }
    expect((await stored(p.id)).models.map((m) => m.name)).toEqual(["claude-sonnet-5-5"]);

    // JSON without a list in one form, HTML in the other: the address answered (an empty list, nothing added, nothing stored),
    // read from those two answers — nothing is asked a second time.
    const rev = (await stored(p.id)).listing_rev;
    for (const [openai, anthropic] of [[NO_LIST, HTML], [HTML, NO_LIST], [NO_LIST, NO_LIST]]) {
      stub.requests.length = 0;
      Object.assign(lists, { openai, anthropic });
      const res = await refresh(owner, p.id);
      expect([openai, anthropic, res.status, res.json.listed]).toEqual([openai, anthropic, 200, []]);
      expect(paths()).toEqual(both);
    }
    expect((await stored(p.id)).listing_rev).toBe(rev);
    expect((await stored(p.id)).models.map((m) => m.name)).toEqual(["claude-sonnet-5-5"]);

    // HTML in both forms: the failure, as one interface's HTML always was; nothing asked twice.
    stub.requests.length = 0;
    Object.assign(lists, { openai: HTML, anthropic: HTML });
    expect(await refresh(owner, p.id)).toEqual({ status: 502, json: { error: "provider_unavailable" } });
    expect(paths()).toEqual(both);
  });

  it("/models/refresh, two addresses: a failed answer at one is that address's own; it neither hides nor replaces what the other gives", async () => {
    const owner = await signUp(app, "reft");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"], overrides: [{ protocol: "anthropic", baseUrl: `${root()}/claude/v1` }] });
    const two = ["GET /v1/models openai", "GET /claude/v1/models anthropic"];

    // HTML at the Chat address, a list at the Anthropic one: that list is added; the Chat address is the one that gave none.
    Object.assign(lists, { openai: HTML, claudeAt: { data: [{ id: "claude-sonnet-5-5", type: "model" }] } });
    const listed = await refresh(owner, p.id);
    expect([listed.status, listed.json.listed]).toEqual([200, ["claude-sonnet-5-5"]]);
    expect(paths()).toEqual(two);
    expect((await stored(p.id)).listing.reads).toEqual([
      { protocols: ["openai_chat"], address: `${root()}/v1`, listed: false },
      { protocols: ["anthropic"], address: `${root()}/claude/v1`, listed: true },
    ]);
    const rev = (await stored(p.id)).listing_rev;

    // JSON without a list at the first address (no models there) and HTML at the second: the second's failure is answered,
    // not the first's empty list; nothing stored, nothing asked twice.
    stub.requests.length = 0;
    Object.assign(lists, { openai: NO_LIST, claudeAt: HTML });
    expect(await refresh(owner, p.id)).toEqual({ status: 502, json: { error: "provider_unavailable" } });
    expect(paths()).toEqual(two);

    // The other way round: the first's HTML is its failure; the second's JSON without a list does not answer for it.
    stub.requests.length = 0;
    Object.assign(lists, { openai: HTML, claudeAt: NO_LIST });
    expect(await refresh(owner, p.id)).toEqual({ status: 502, json: { error: "provider_unavailable" } });
    expect(paths()).toEqual(two);

    // JSON without a list at both: the empty list refresh always answered; nothing stored, one request each.
    stub.requests.length = 0;
    Object.assign(lists, { openai: NO_LIST, claudeAt: NO_LIST });
    const empty = await refresh(owner, p.id);
    expect([empty.status, empty.json.listed]).toEqual([200, []]);
    expect(paths()).toEqual(two);

    expect((await stored(p.id)).listing_rev).toBe(rev);
    expect((await stored(p.id)).models.map((m) => [m.name, m.sources])).toEqual([["claude-sonnet-5-5", [{ address: `${root()}/claude/v1`, kind: "list" }]]]);
  });
});

describe("the test, per interface (§10)", () => {
  it("names the interface it went through; a list without a model, a model through its via or the one asked; a refusal is model_refused", async () => {
    const owner = await signUp(app, "test");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"], models: [{ name: STUB_MODEL }] });
    const test = (body?: unknown) => api(app, owner, "POST", `/api/providers/${p.id}/test`, body);
    // The address lists in the Anthropic form too, so a list through that interface succeeds.
    lists.anthropic = { data: [{ id: STUB_MODEL, type: "model" }] };

    expect(await test()).toEqual({ status: 200, json: { ok: true, mode: "list", protocol: "openai_chat", latencyMs: expect.any(Number) } });
    expect(await test({ protocol: "anthropic" })).toEqual({ status: 200, json: { ok: true, mode: "list", protocol: "anthropic", latencyMs: expect.any(Number) } });
    expect(paths()).toEqual(["GET /v1/models openai", "GET /v1/models anthropic"]);

    stub.requests.length = 0;
    expect((await test({ model: STUB_MODEL })).json).toMatchObject({ ok: true, mode: "chat", protocol: "openai_chat" });
    expect((await test({ model: STUB_MODEL, protocol: "anthropic" })).json).toMatchObject({ ok: true, mode: "chat", protocol: "anthropic" });
    expect(paths()).toEqual(["POST /v1/chat/completions openai", "POST /v1/messages anthropic"]);

    // An interface the provider does not have: 400, nothing sent.
    stub.requests.length = 0;
    expect((await test({ protocol: "gemini" })).status).toBe(400);
    expect((await test({ protocol: "openai" })).status).toBe(400);
    expect(stub.requests).toEqual([]);

    // The measured refusal (design §0): model_refused, one request, the interface named.
    stub.answer((_req, res) => send(res, 400, { error: { code: "model_not_supported", message: `channel does not support native Anthropic Messages API for model ${STUB_MODEL}`, type: "new_api_error" } }));
    expect(await test({ model: STUB_MODEL, protocol: "anthropic" })).toEqual({
      status: 200,
      json: { ok: false, error: "model_refused", protocol: "anthropic", upstreamStatus: "400", detail: { upstreamStatus: "400" } },
    });
    expect(stub.requests).toHaveLength(1);
  });

  it("an interface whose address the key was not entered for: address_not_allowed, nothing sent", async () => {
    const owner = await signUp(app, "tesk");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"], models: [{ name: STUB_MODEL }] });
    // As a row written before key origins existed could be: the key's origins say nothing of the address.
    await db.query("update providers set key_origins = '{https://elsewhere.example}' where id = $1", [p.id]);
    for (const body of [{ protocol: "anthropic" }, { model: STUB_MODEL, protocol: "anthropic" }]) {
      expect([body, (await api(app, owner, "POST", `/api/providers/${p.id}/test`, body)).json]).toEqual([body, { ok: false, error: "address_not_allowed", protocol: "anthropic" }]);
    }
    expect(stub.requests).toEqual([]);
  });

  it("a saved key that cannot be opened: provider_rejected, naming the interface asked for; nothing sent", async () => {
    const owner = await signUp(app, "tesu");
    const p = await mustCreate(owner, { baseUrl: `${root()}/v1`, interfaces: ["openai_chat", "anthropic"], models: [{ name: STUB_MODEL }] });
    const other = await mustCreate(owner, { name: "Other", baseUrl: `${root()}/v1`, interfaces: ["openai_chat"] });
    // Another row's sealed key: it does not open on this row.
    await db.query("update providers set key_cipher = (select key_cipher from providers where id = $1) where id = $2", [other.id, p.id]);
    for (const body of [{ protocol: "anthropic" }, { model: STUB_MODEL, protocol: "anthropic" }]) {
      expect([body, (await api(app, owner, "POST", `/api/providers/${p.id}/test`, body)).json]).toEqual([body, { ok: false, error: "provider_rejected", protocol: "anthropic" }]);
    }
    // Nothing asked of an interface: the answer names none (as before).
    expect((await api(app, owner, "POST", `/api/providers/${p.id}/test`)).json).toEqual({ ok: false, error: "provider_rejected" });
    expect(stub.requests).toEqual([]);
  });
});
