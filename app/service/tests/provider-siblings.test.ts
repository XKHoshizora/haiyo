import { readFileSync } from "node:fs";
import type http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { catalogueModels } from "../src/providers/catalogue.ts";
import { guardedFetch } from "../src/providers/guard.ts";
import { hostUnderSuffix, MIN_SUFFIX_LABELS } from "../src/providers/host-suffix.ts";
import { MAX_SIBLING_REQUESTS, siblingListingUrls, type SiblingTable } from "../src/providers/listing-siblings.ts";
import { makerFamily } from "../src/providers/hints.ts";
import { createProviderProbe, MAX_OWNED_BY_CHARS, PROBE_GUARD, ProviderCallError } from "../src/providers/probe.ts";
import type { Resolve } from "../src/providers/guard.ts";
import { holdsKeyPiece } from "../src/providers/upstream-detail.ts";
import { createSlots } from "../src/slots.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { protocolStub, type ProtocolStub, type StubHandler } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";

/**
 * A provider's model list when its chat address does not offer one (README "Model providers", `POST /api/providers/:id/models/list`):
 * a short fixed set of sibling listing paths on the SAME origin is tried with the same key (src/providers/listing-siblings.json).
 */

const KEY = "sk-live-Q7f3K9pX2mZ8vB4n";
const send = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const NOT_SUPPORT = { code: "InvalidParameter", message: "Not support" };
const models = (...ids: string[]) => ({ object: "list", data: ids.map((id) => ({ id })) });
const origin = (stub: ProtocolStub) => new URL(stub.baseUrl).origin;

describe("the sibling table (data) and the host suffix rule", () => {
  const table = JSON.parse(readFileSync(new URL("../src/providers/listing-siblings.json", import.meta.url), "utf8")) as SiblingTable;

  it("hostUnderSuffix: the suffix itself or a name under it, on a label boundary", () => {
    expect([
      hostUnderSuffix("maas.aliyuncs.com", "maas.aliyuncs.com"),
      hostUnderSuffix("ws-1.cn-beijing.maas.aliyuncs.com", "maas.aliyuncs.com"),
      hostUnderSuffix("maas.aliyuncs.com.evil.example", "maas.aliyuncs.com"),
      hostUnderSuffix("xmaas.aliyuncs.com", "maas.aliyuncs.com"),
      hostUnderSuffix("aliyuncs.com", "maas.aliyuncs.com"),
      hostUnderSuffix("evil-maas.aliyuncs.com", "maas.aliyuncs.com"),
    ]).toEqual([true, true, false, false, false, false]);
  });

  it("every committed rule: lower-case suffixes of at least three labels, listing paths that start with / and end in /models; at most MAX_SIBLING_REQUESTS candidates for any host", () => {
    expect(table.rules.length).toBeGreaterThan(0);
    for (const rule of table.rules) {
      expect(rule.paths.length).toBeGreaterThan(0);
      for (const s of rule.hostSuffixes) expect([s, s === s.toLowerCase(), s.split(".").length >= MIN_SUFFIX_LABELS, /^[a-z0-9.-]+$/.test(s)]).toEqual([s, true, true, true]);
      for (const path of rule.paths) expect([path, /^\/[a-z0-9/_.-]*\/models$/.test(path)]).toEqual([path, true]);
    }
    for (const path of table.generic) expect([path, /^\/[a-z0-9/_.-]*\/models$/.test(path)]).toEqual([path, true]);
    expect(table.generic).toEqual(["/v1/models"]);
    expect(MAX_SIBLING_REQUESTS).toBeGreaterThanOrEqual(2);
    expect(MAX_SIBLING_REQUESTS).toBeLessThanOrEqual(3);
  });

  it("siblingListingUrls: the Aliyun family first lists /compatible-mode/v1/models, then the generic /v1/models; same origin only", () => {
    const ws = "https://ws-abc123.cn-beijing.maas.aliyuncs.com";
    expect(siblingListingUrls(`${ws}/apps/anthropic/v1`)).toEqual([`${ws}/compatible-mode/v1/models`, `${ws}/v1/models`]);
    for (const host of ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com", "maas.aliyuncs.com"]) {
      expect([host, siblingListingUrls(`https://${host}/api/v2/apps/anthropic`)]).toEqual([
        host,
        [`https://${host}/compatible-mode/v1/models`, `https://${host}/v1/models`],
      ]);
    }
    // A port stays; the scheme stays.
    expect(siblingListingUrls("https://ws-1.maas.aliyuncs.com:8443/x/v1")).toEqual([
      "https://ws-1.maas.aliyuncs.com:8443/compatible-mode/v1/models",
      "https://ws-1.maas.aliyuncs.com:8443/v1/models",
    ]);
  });

  it("siblingListingUrls: look-alike hosts get only the generic one; a base that already is /v1 gets none of its own listing again", () => {
    for (const host of ["maas.aliyuncs.com.evil.example", "xmaas.aliyuncs.com", "aliyuncs.com", "www.aliyuncs.com", "dashscope.aliyuncs.com.evil.example", "other.example"]) {
      expect([host, siblingListingUrls(`https://${host}/apps/anthropic/v1`)]).toEqual([host, [`https://${host}/v1/models`]]);
    }
    expect(siblingListingUrls("https://other.example/v1")).toEqual([]);
    expect(siblingListingUrls("https://ws-1.maas.aliyuncs.com/v1")).toEqual(["https://ws-1.maas.aliyuncs.com/compatible-mode/v1/models"]);
    expect(siblingListingUrls("https://api.example.com/api/v1")).toEqual(["https://api.example.com/v1/models"]);
    expect(siblingListingUrls("not a url")).toEqual([]);
  });

  it("siblingListingUrls: never more than MAX_SIBLING_REQUESTS, whatever a table holds", () => {
    const many: SiblingTable = { rules: [{ hostSuffixes: ["a.b.example"], paths: ["/1/models", "/2/models", "/3/models", "/4/models", "/5/models"] }], generic: ["/v1/models"] };
    expect(siblingListingUrls("https://x.a.b.example/y", many)).toHaveLength(MAX_SIBLING_REQUESTS);
  });
});

describe("the catalogue by host suffix", () => {
  it("a workspace host under maas.aliyuncs.com gets the Aliyun catalogue's models; look-alikes and the bare family get none", () => {
    const aliyun = catalogueModels("https://dashscope.aliyuncs.com/compatible-mode/v1")!;
    expect(aliyun.length).toBeGreaterThan(10);
    expect(catalogueModels("https://ws-abc123.cn-beijing.maas.aliyuncs.com/apps/anthropic/v1")).toEqual(aliyun);
    expect(catalogueModels("https://WS-1.MAAS.aliyuncs.com:8443/x")).toEqual(aliyun);
    for (const other of [
      "https://maas.aliyuncs.com.evil.example/v1",
      "https://xmaas.aliyuncs.com/v1",
      "https://evil-maas.aliyuncs.com/v1",
      "https://aliyuncs.com/v1",
      "https://www.aliyuncs.com/v1",
      "https://cn-beijing.aliyuncs.com/v1",
      "https://example.com/v1",
    ]) {
      expect([other, catalogueModels(other)]).toEqual([other, null]);
    }
  });

  // The catalogue of 2026-12-13 lists the Aliyun token plan under its new hosts (token-plan.maas.qianwenaiapi.com); the old
  // cn-beijing host is no catalogue host any more, so it is a maas.aliyuncs.com host like any other. An exact host still wins
  // over a suffix rule: the plan's own host has its own models, not DashScope's.
  it("an exact catalogue host still wins over a suffix rule (the token-plan host keeps its own models); a host the catalogue dropped follows its suffix", () => {
    const dashscope = catalogueModels("https://dashscope.aliyuncs.com/v1")!;
    expect(catalogueModels("https://token-plan.cn-beijing.maas.aliyuncs.com/v1")).toEqual(dashscope);
    const plan = catalogueModels("https://token-plan.maas.qianwenaiapi.com/v1")!;
    expect(plan.length).toBeGreaterThan(0);
    expect(plan).not.toEqual(dashscope);
  });
});

// --- the probe, with a table of our own (the loopback stub's host is not an Aliyun host) -------------------------------

let stub: ProtocolStub;
let other: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
  other = await protocolStub();
});
afterAll(async () => {
  await stub.close();
  await other.close();
});
beforeEach(() => {
  stub.reset();
  other.reset();
});

const probeWith = (table?: SiblingTable) => createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true }), table);
const loopbackTable = (paths: string[]): SiblingTable => ({ rules: [{ hostSuffixes: ["127.0.0.1"], paths }], generic: [] });
const target = (path: string, protocol: "anthropic" | "openai_chat" = "anthropic") => ({ protocol, baseUrl: `${origin(stub)}${path}`, apiKey: KEY });
const seen = () => stub.requests.map((r) => `${r.method} ${r.path}`);
/** Answers by path: the table's entries, else 404 "Not support". */
const byPath = (answers: Record<string, (res: http.ServerResponse) => void>): StubHandler => (req, res) => (answers[req.path] ?? ((r) => send(r, 404, NOT_SUPPORT)))(res);
const failure = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e)) as ProviderCallError;

describe("listModels with discovery (the probe)", () => {
  it("the measured case: /models is 404 Not support, the sibling lists: the names come from the sibling, in OpenAI form with Bearer; the base was asked first, in the protocol's own headers", async () => {
    stub.answer(byPath({ "/compatible-mode/v1/models": (res) => send(res, 200, models("qwen-max", "qwen-plus")) }));
    let sibling = 0;
    const names = await probeWith(loopbackTable(["/compatible-mode/v1/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => void sibling++ });
    expect([names, sibling]).toEqual([["qwen-max", "qwen-plus"], 1]);
    expect(seen()).toEqual(["GET /apps/anthropic/v1/models", "GET /compatible-mode/v1/models"]);
    const [first, second] = stub.requests;
    expect([first!.headers["x-api-key"], first!.headers.authorization]).toEqual([KEY, undefined]);
    expect([second!.headers.authorization, second!.headers["x-api-key"]]).toEqual([`Bearer ${KEY}`, undefined]);
  });

  it("without a discovery request the probe is as it was: one request, the base's failure", async () => {
    stub.answer(byPath({ "/compatible-mode/v1/models": (res) => send(res, 200, models("a")) }));
    const err = await failure(probeWith(loopbackTable(["/compatible-mode/v1/models"])).listModels(target("/apps/anthropic/v1")));
    expect([err.code, err.upstreamStatus, seen()]).toEqual(["provider_unavailable", 404, ["GET /apps/anthropic/v1/models"]]);
  });

  it("a base that lists is asked once, whatever else the table says, and never reports a sibling (also an empty list, and the OpenAI case)", async () => {
    for (const body of [models("a", "b"), models()]) {
      stub.reset();
      stub.answer(byPath({ "/v1/models": (res) => send(res, 200, body) }));
      let sibling = 0;
      const names = await probeWith(loopbackTable(["/compatible-mode/v1/models"])).listModels(target("/v1", "openai_chat"), { onSibling: () => void sibling++ });
      expect([names.length, sibling, seen()]).toEqual([(body as { data: unknown[] }).data.length, 0, ["GET /v1/models"]]);
    }
  });

  it("a 405 and a 200 that is no list (an HTML page, JSON without data) also look further; any other failure does not", async () => {
    const siblingList = (res: http.ServerResponse) => send(res, 200, models("found"));
    const cases: Array<[string, (res: http.ServerResponse) => void, boolean]> = [
      ["405", (res) => send(res, 405, "no"), true],
      ["html 200", (res) => send(res, 200, "<html>hi</html>", { "content-type": "text/html" }), true],
      ["json 200 without data", (res) => send(res, 200, { object: "thing" }), true],
      ["500", (res) => send(res, 500, "boom"), false],
      ["429", (res) => send(res, 429, "slow down"), false],
      ["401", (res) => send(res, 401, "no key"), false],
      ["400", (res) => send(res, 400, "bad"), false],
    ];
    for (const [label, base, looks] of cases) {
      stub.reset();
      stub.answer(byPath({ "/a/v1/models": base, "/s/models": siblingList }));
      const run = probeWith(loopbackTable(["/s/models"])).listModels(target("/a/v1"), { onSibling: () => {} });
      if (looks) expect([label, await run, seen().length]).toEqual([label, ["found"], 2]);
      else expect([label, (await failure(run)).code, seen().length]).toEqual([label, expect.any(String), 1]);
    }
  });

  it("no sibling lists either: the base's own failure (its status and its text), within the bound; MAX_SIBLING_REQUESTS candidates at most", async () => {
    stub.answer(byPath({}));
    const paths = Array.from({ length: 8 }, (_, i) => `/s${i}/models`);
    const err = await failure(probeWith(loopbackTable(paths)).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
    expect([err.code, err.upstreamStatus]).toEqual(["provider_unavailable", 404]);
    expect(err.detail).toEqual({ upstreamStatus: "404", message: "Not support" });
    expect(stub.requests).toHaveLength(1 + MAX_SIBLING_REQUESTS);
    expect(seen().slice(1)).toEqual(paths.slice(0, MAX_SIBLING_REQUESTS).map((p) => `GET ${p}`));
  });

  it("a sibling that refuses the key (401, 403) stops further tries, but is never a statement about the key: the answer is the base's own failure", async () => {
    for (const status of [401, 403]) {
      stub.reset();
      stub.answer(byPath({ "/s1/models": (res) => send(res, status, { error: { message: "bad key" } }), "/s2/models": (res) => send(res, 200, models("late")) }));
      const err = await failure(probeWith(loopbackTable(["/s1/models", "/s2/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
      expect([status, err.code, err.upstreamStatus, seen()]).toEqual([status, "provider_unavailable", 404, ["GET /apps/anthropic/v1/models", "GET /s1/models"]]);
      expect(err.detail).toEqual({ upstreamStatus: "404", message: "Not support" });
    }
  });

  it("the base's own 401/403 still says the key was refused (and nothing else is tried)", async () => {
    stub.answer(byPath({ "/apps/anthropic/v1/models": (res) => send(res, 401, { error: { message: "bad key" } }), "/s1/models": (res) => send(res, 200, models("late")) }));
    const err = await failure(probeWith(loopbackTable(["/s1/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
    expect([err.code, err.upstreamStatus, seen()]).toEqual(["provider_rejected", 401, ["GET /apps/anthropic/v1/models"]]);
  });

  it("a 200 that is not a usable list is not offered in every form: the failure with the upstream's own words once no sibling lists", async () => {
    const forms: Array<[string, (res: http.ServerResponse) => void, string]> = [
      ["json without a list", (res) => send(res, 200, NOT_SUPPORT), "Not support"],
      ["json, data is no array", (res) => send(res, 200, { data: "x", message: "odd" }), "odd"],
      ["html", (res) => send(res, 200, "<html>hello</html>", { "content-type": "text/html" }), "<html>hello</html>"],
    ];
    for (const [label, answer, said] of forms) {
      stub.reset();
      stub.answer(byPath({ "/a/v1/models": answer }));
      const err = await failure(probeWith(loopbackTable(["/s1/models"])).listModels(target("/a/v1"), { onSibling: () => {} }));
      expect([label, err.code, err.upstreamStatus, err.detail, seen()]).toEqual([label, "provider_unavailable", 200, { upstreamStatus: "200", message: said }, ["GET /a/v1/models", "GET /s1/models"]]);
    }
  });

  it("a list that cannot be read to its end carries no status (it is not a 200 that is no list)", async () => {
    stub.answer(
      byPath({
        "/a/v1/models": (res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(`{"data":[{"id":"${"x".repeat(PROBE_GUARD.maxResponseBytes + 10)}"}]}`);
        },
      }),
    );
    const err = await failure(probeWith(loopbackTable([])).listModels(target("/a/v1"), { onSibling: () => {} }));
    expect([err.code, err.upstreamStatus]).toEqual(["provider_unavailable", undefined]);
  });

  it("every sibling is resolved and checked again: a name that turns private between the requests is address_not_allowed, one request sent", async () => {
    const answers = [["127.0.0.1"], ["10.0.0.5"]];
    const resolve: Resolve = async () => (answers.shift() ?? ["10.0.0.5"]).map((address) => ({ address, family: 4 }));
    const table: SiblingTable = { rules: [{ hostSuffixes: ["rebind.test"], paths: ["/s1/models"] }], generic: [] };
    const probe = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true, resolve }), table);
    const port = new URL(stub.baseUrl).port;
    const err = await failure(probe.listModels({ protocol: "anthropic", baseUrl: `http://rebind.test:${port}/a/v1`, apiKey: KEY }, { onSibling: () => {} }));
    expect([err.code, seen()]).toEqual(["address_not_allowed", ["GET /a/v1/models"]]);
  });

  it("one deadline covers the whole listing: a sibling that never answers ends it, with the base's failure", async () => {
    // The base answers after 300 ms, the sibling never; the deadline is 400 ms from the START: if each request had its own
    // timer the end would come at about 700 ms, with one shared deadline at about 400.
    stub.answer((req, res) => {
      if (req.path === "/s1/models") return; // never answers
      setTimeout(() => send(res, 404, NOT_SUPPORT), 300);
    });
    const probe = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true }), loopbackTable(["/s1/models"]), 400);
    const started = performance.now();
    const err = await failure(probe.listModels(target("/a/v1"), { onSibling: () => {} }));
    const took = performance.now() - started;
    expect([err.code, err.upstreamStatus, took >= 380, took < 650]).toEqual(["provider_unavailable", 404, true, true]);
  });

  it("a sibling that fails otherwise (500, an oversize body) is skipped for the next one; both failing: the base's failure, and the one after the bound is not reached", async () => {
    const oversize = (res: http.ServerResponse) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"data":[{"id":"${"x".repeat(PROBE_GUARD.maxResponseBytes + 10)}"}]}`);
    };
    stub.answer(byPath({ "/s1/models": (res) => send(res, 500, "oops"), "/s2/models": oversize, "/s3/models": (res) => send(res, 200, models("third")) }));
    const err = await failure(probeWith(loopbackTable(["/s1/models", "/s2/models", "/s3/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
    expect([err.code, err.upstreamStatus, seen()]).toEqual(["provider_unavailable", 404, ["GET /apps/anthropic/v1/models", "GET /s1/models", "GET /s2/models"]]);
    stub.reset();
    stub.answer(byPath({ "/s1/models": (res) => send(res, 500, "oops"), "/s2/models": (res) => send(res, 200, models("second")) }));
    expect(await probeWith(loopbackTable(["/s1/models", "/s2/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} })).toEqual(["second"]);
  });

  it("a sibling that answers an empty list is not a list; the next is tried", async () => {
    stub.answer(byPath({ "/s1/models": (res) => send(res, 200, models()), "/s2/models": (res) => send(res, 200, models("second")) }));
    expect(await probeWith(loopbackTable(["/s1/models", "/s2/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} })).toEqual(["second"]);
  });

  it("a sibling redirecting to another origin: refused, nothing is sent there; the base's failure stands", async () => {
    stub.answer(byPath({ "/s1/models": (res) => send(res, 302, "", { location: `${origin(other)}/steal/models` }) }));
    other.answer((_req, res) => send(res, 200, models("stolen")));
    const err = await failure(probeWith(loopbackTable(["/s1/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
    expect([err.code, err.upstreamStatus]).toEqual(["provider_unavailable", 404]);
    expect(other.requests).toEqual([]);
    expect(seen()).toEqual(["GET /apps/anthropic/v1/models", "GET /s1/models"]);
  });

  it("the base redirecting away is not followed either, and a candidate on another origin is never built", async () => {
    stub.answer((_req, res) => send(res, 301, "", { location: `${origin(other)}/v1/models` }));
    const err = await failure(probeWith(loopbackTable(["/s1/models"])).listModels(target("/apps/anthropic/v1"), { onSibling: () => {} }));
    expect(err.code).toBe("provider_unavailable");
    expect(other.requests).toEqual([]);
    // A table path cannot name another origin: the URL is built from the base's own origin.
    expect(siblingListingUrls("https://ws-1.maas.aliyuncs.com/x/v1", { rules: [{ hostSuffixes: ["maas.aliyuncs.com"], paths: ["//evil.example/models", "/models"] }], generic: [] })).toEqual([
      "https://ws-1.maas.aliyuncs.com/models",
    ]);
  });

  it("the guard still decides: a refused address is address_not_allowed before any sibling is built", async () => {
    const err = await failure(createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8) })).listModels({ protocol: "anthropic", baseUrl: "https://10.0.0.5/apps/anthropic/v1", apiKey: KEY }, { onSibling: () => {} }));
    expect(err.code).toBe("address_not_allowed");
  });
});

// --- listEntries: every name with where it was listed (design 2026-12-04-provider-endpoints §5) ------------------------

/** One entry as the owner's gateway lists it: no `supported_endpoint_types`, `owned_by` is all it declares. */
const gatewayEntry = (id: string, owned_by: string) => ({
  id,
  object: "model",
  created: 1_764_806_400,
  owned_by,
  display_name: id,
  pricing: { input: 1, output: 2 },
  is_free: false,
  modalities: ["text"],
  effective_pricing: { input: 1, output: 2 },
});

describe("listEntries (the probe): sources and kinds", () => {
  it("the owner's gateway shape: a list source at the address itself, owned_by kept as given, nothing declared, nothing else of the entry", async () => {
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, { object: "list", data: [gatewayEntry("gpt-4o-mini", "openai"), gatewayEntry("claude-sonnet-4-5", "anthropic"), gatewayEntry("x", "custom")] }) }));
    const entries = await probeWith().listEntries(target("/v1", "openai_chat"));
    expect(entries).toEqual([
      { name: "gpt-4o-mini", sources: [{ address: `${origin(stub)}/v1`, kind: "list", ownedBy: "openai" }] },
      { name: "claude-sonnet-4-5", sources: [{ address: `${origin(stub)}/v1`, kind: "list", ownedBy: "anthropic" }] },
      { name: "x", sources: [{ address: `${origin(stub)}/v1`, kind: "list", ownedBy: "custom" }] },
    ]);
    expect(seen()).toEqual(["GET /v1/models"]);
  });

  it("the New API convention: supported_endpoint_types is read and mapped; other values are ignored, an empty result declares nothing", async () => {
    const data = [
      { id: "claude-sonnet-4-5", owned_by: "anthropic", supported_endpoint_types: ["anthropic", "openai"] },
      { id: "o3-pro", owned_by: "openai", supported_endpoint_types: ["openai-response"] },
      { id: "img", owned_by: "openai", supported_endpoint_types: ["image-generation", "jina-rerank"] },
      { id: "odd", supported_endpoint_types: "openai" },
    ];
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, { data }) }));
    const entries = await probeWith().listEntries(target("/v1", "openai_chat"));
    const at = `${origin(stub)}/v1`;
    expect(entries).toEqual([
      { name: "claude-sonnet-4-5", sources: [{ address: at, kind: "list", declared: ["openai_chat", "anthropic"], ownedBy: "anthropic" }] },
      { name: "o3-pro", sources: [{ address: at, kind: "list", declared: ["openai_responses"], ownedBy: "openai" }] },
      { name: "img", sources: [{ address: at, kind: "list", ownedBy: "openai" }] },
      { name: "odd", sources: [{ address: at, kind: "list" }] },
    ]);
  });

  it("the Gemini form: models[].name without models/, a list source at the address", async () => {
    stub.answer(byPath({ "/v1beta/models": (res) => send(res, 200, { models: [{ name: "models/gemini-2.0-flash" }, { name: "models/gemini-2.5-pro" }] }) }));
    const entries = await probeWith().listEntries({ protocol: "gemini", baseUrl: `${origin(stub)}/v1beta`, apiKey: KEY });
    expect(entries.map((e) => [e.name, e.sources])).toEqual([
      ["gemini-2.0-flash", [{ address: `${origin(stub)}/v1beta`, kind: "list" }]],
      ["gemini-2.5-pro", [{ address: `${origin(stub)}/v1beta`, kind: "list" }]],
    ]);
    expect(stub.requests[0]!.headers["x-goog-api-key"]).toBe(KEY);
  });

  it("not offered, with discovery: a sibling source at the sibling's listing URL, read in the OpenAI form", async () => {
    stub.answer(byPath({ "/compatible-mode/v1/models": (res) => send(res, 200, { data: [{ id: "qwen-max", owned_by: "system", supported_endpoint_types: ["openai"] }] }) }));
    const entries = await probeWith(loopbackTable(["/compatible-mode/v1/models"])).listEntries(target("/apps/anthropic/v1", "openai_chat"), { discover: true });
    expect(entries).toEqual([{ name: "qwen-max", sources: [{ address: `${origin(stub)}/compatible-mode/v1/models`, kind: "sibling", declared: ["openai_chat"], ownedBy: "system" }] }]);
    expect(seen()).toEqual(["GET /apps/anthropic/v1/models", "GET /compatible-mode/v1/models"]);
    expect(stub.requests[1]!.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it("without discovery: one request, the address's own failure", async () => {
    stub.answer(byPath({ "/s/models": (res) => send(res, 200, models("a")) }));
    const err = await failure(probeWith(loopbackTable(["/s/models"])).listEntries(target("/apps/anthropic/v1")));
    expect([err.code, err.upstreamStatus, seen()]).toEqual(["provider_unavailable", 404, ["GET /apps/anthropic/v1/models"]]);
  });

  it("nothing lists at a host the catalogue knows: catalogue sources at the address, declaring nothing; the address's failure is handed over, not thrown", async () => {
    const probe = createProviderProbe(toStub(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true })), loopbackTable([]));
    stub.answer(byPath({}));
    const handed: ProviderCallError[] = [];
    const entries = await probe.listEntries({ protocol: "openai_chat", baseUrl: "https://api.deepseek.com/v1", apiKey: KEY }, { discover: true, onCatalogue: (f) => void handed.push(f) });
    expect(entries.map((e) => e.name)).toEqual(catalogueModels("https://api.deepseek.com/v1"));
    for (const e of entries) expect(e.sources).toEqual([{ address: "https://api.deepseek.com/v1", kind: "catalogue" }]);
    expect(handed.map((f) => [f.code, f.upstreamStatus])).toEqual([["provider_unavailable", 404]]);
    // Without discovery the catalogue is not consulted.
    const err = await failure(probe.listEntries({ protocol: "openai_chat", baseUrl: "https://api.deepseek.com/v1", apiKey: KEY }));
    expect(err.upstreamStatus).toBe(404);
  });

  it("the same name twice in one listing: one entry, its declarations together, the first owned_by", async () => {
    stub.answer(
      byPath({
        "/v1/models": (res) =>
          send(res, 200, {
            data: [
              { id: "m", owned_by: "anthropic", supported_endpoint_types: ["anthropic"] },
              { id: "m", owned_by: "openai", supported_endpoint_types: ["openai"] },
              { id: " m " },
            ],
          }),
      }),
    );
    const entries = await probeWith().listEntries(target("/v1", "openai_chat"));
    expect(entries).toEqual([{ name: "m", sources: [{ address: `${origin(stub)}/v1`, kind: "list", declared: ["openai_chat", "anthropic"], ownedBy: "anthropic" }] }]);
  });
});

describe("listEntries: no piece of the key in anything listed", () => {
  it("a key piece in owned_by drops owned_by (the entry stays); in the id, the entry; in an endpoint type, that value", async () => {
    const piece = KEY.slice(8, 16);
    stub.answer(
      byPath({
        "/v1/models": (res) =>
          send(res, 200, {
            data: [
              { id: "a", owned_by: `org-${piece}`, supported_endpoint_types: ["openai"] },
              { id: `b-${piece}`, owned_by: "openai" },
              { id: "c", owned_by: "anthropic", supported_endpoint_types: ["anthropic", `x${piece}`, piece.toUpperCase()] },
              { id: "d", owned_by: piece.toLowerCase() },
            ],
          }),
      }),
    );
    const entries = await probeWith().listEntries(target("/v1", "openai_chat"));
    const at = `${origin(stub)}/v1`;
    expect(entries).toEqual([
      { name: "a", sources: [{ address: at, kind: "list", declared: ["openai_chat"] }] },
      { name: "c", sources: [{ address: at, kind: "list", declared: ["anthropic"], ownedBy: "anthropic" }] },
      { name: "d", sources: [{ address: at, kind: "list" }] },
    ]);
    expect(holdsKeyPiece(JSON.stringify(entries), KEY)).toBe(false);
  });

  it("a key piece in an endpoint type that maps to an interface drops that declaration (the type is checked before it is mapped)", async () => {
    // A synthetic key with "respon" in it: "openai-response" holds a six-character run of it, "openai" and "anthropic" hold none.
    const key = "zz-response-9999";
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, { data: [{ id: "m", supported_endpoint_types: ["openai-response", "anthropic", "openai"] }] }) }));
    const entries = await probeWith().listEntries({ ...target("/v1", "openai_chat"), apiKey: key });
    expect(entries).toEqual([{ name: "m", sources: [{ address: `${origin(stub)}/v1`, kind: "list", declared: ["openai_chat", "anthropic"] }] }]);
  });

  it("the raw id is checked before it is normalised: a piece that only Gemini's models/ prefix completes still drops the entry", async () => {
    const key = "xxs/qq-9876543210";
    stub.answer(byPath({ "/v1beta/models": (res) => send(res, 200, { models: [{ name: "models/qq-98" }, { name: "models/ok" }] }) }));
    // What is left after the prefix holds no piece of the key; the raw name does ("s/qq-9"); the other raw name does not.
    expect([holdsKeyPiece("qq-98", key), holdsKeyPiece("models/qq-98", key), holdsKeyPiece("models/ok", key)]).toEqual([false, true, false]);
    const entries = await probeWith().listEntries({ protocol: "gemini", baseUrl: `${origin(stub)}/v1beta`, apiKey: key });
    expect(entries.map((e) => e.name)).toEqual(["ok"]);
  });

  it("a sibling's owned_by with a key piece is dropped too", async () => {
    stub.answer(byPath({ "/s/models": (res) => send(res, 200, { data: [{ id: "q", owned_by: KEY }] }) }));
    const entries = await probeWith(loopbackTable(["/s/models"])).listEntries(target("/a/v1", "openai_chat"), { discover: true });
    expect(entries).toEqual([{ name: "q", sources: [{ address: `${origin(stub)}/s/models`, kind: "sibling" }] }]);
  });
});

describe("listEntries and listModels: where the key may go, and one signal", () => {
  it("keyOrigins without the address's origin: address_not_allowed, nothing sent (listModels and test alike)", async () => {
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, models("a")) }));
    const p = { ...target("/v1", "openai_chat"), keyOrigins: [origin(other)] };
    const probe = probeWith();
    for (const run of [() => probe.listEntries(p), () => probe.listModels(p), () => probe.test(p), () => probe.listEntries(p, { discover: true })]) {
      expect((await failure(run())).code).toBe("address_not_allowed");
    }
    expect(stub.requests).toEqual([]);
  });

  it("without keyOrigins the key goes to the address's own origin only, as before: the siblings there pass", async () => {
    stub.answer(byPath({ "/s/models": (res) => send(res, 200, models("sib")) }));
    expect(await probeWith(loopbackTable(["/s/models"])).listModels(target("/a/v1"), { onSibling: () => {} })).toEqual(["sib"]);
    expect(await probeWith(loopbackTable(["/s/models"])).listModels({ ...target("/a/v1"), keyOrigins: [`${origin(stub)}/`] }, { onSibling: () => {} })).toEqual(["sib"]);
  });

  it("a caller's signal spans the listing and the siblings", async () => {
    stub.answer((req, res) => {
      if (req.path === "/s1/models") return; // never answers
      setTimeout(() => send(res, 404, NOT_SUPPORT), 300);
    });
    const started = performance.now();
    const err = await failure(probeWith(loopbackTable(["/s1/models"])).listEntries(target("/a/v1", "openai_chat"), { discover: true, signal: AbortSignal.timeout(400) }));
    const took = performance.now() - started;
    expect([err.code, err.upstreamStatus, took >= 380, took < 650]).toEqual(["provider_unavailable", 404, true, true]);
    expect(seen()).toEqual(["GET /a/v1/models", "GET /s1/models"]);
  });

  it("an aborted signal sends nothing", async () => {
    const err = await failure(probeWith().listEntries(target("/v1", "openai_chat"), { signal: AbortSignal.abort() }));
    expect(err.code).toBe("provider_unavailable");
    expect(stub.requests).toEqual([]);
  });
});

describe("listing: the review's findings (fix round 1)", () => {
  it("listModels checks Gemini's raw name before models/ comes off: a piece only the prefix completes drops the name", async () => {
    const key = "xxs/qq-9876543210";
    stub.answer(byPath({ "/v1beta/models": (res) => send(res, 200, { models: [{ name: "models/qq-98" }, { name: "models/ok" }] }) }));
    expect(await probeWith().listModels({ protocol: "gemini", baseUrl: `${origin(stub)}/v1beta`, apiKey: key })).toEqual(["ok"]);
  });

  it("listEntries without discovery: a 200 with no list in it is the 200 failure, not an empty list (every form); listModels answers [] as ever", async () => {
    const forms: Array<[string, "openai_chat" | "anthropic" | "gemini"]> = [
      ["/v1", "openai_chat"],
      ["/anth/v1", "anthropic"],
      ["/v1beta", "gemini"],
    ];
    for (const [path, protocol] of forms) {
      stub.reset();
      stub.answer((_req, res) => send(res, 200, {}));
      const p = { protocol, baseUrl: `${origin(stub)}${path}`, apiKey: KEY };
      const err = await failure(probeWith().listEntries(p));
      expect([protocol, err.code, err.upstreamStatus]).toEqual([protocol, "provider_unavailable", 200]);
      expect(await probeWith().listModels(p)).toEqual([]);
    }
    // An empty list is a list.
    stub.reset();
    stub.answer((_req, res) => send(res, 200, { data: [] }));
    expect(await probeWith().listEntries(target("/v1", "openai_chat"))).toEqual([]);
  });

  it("a sibling whose every name is dropped (a key piece, no usable name) does not hide a later sibling that lists", async () => {
    stub.answer(
      byPath({
        "/s1/models": (res) => send(res, 200, { data: [{ id: `x-${KEY.slice(4, 12)}` }, { id: "   " }, { id: "a\nb" }] }),
        "/s2/models": (res) => send(res, 200, models("good")),
      }),
    );
    const entries = await probeWith(loopbackTable(["/s1/models", "/s2/models"])).listEntries(target("/a/v1", "openai_chat"), { discover: true });
    expect(entries).toEqual([{ name: "good", sources: [{ address: `${origin(stub)}/s2/models`, kind: "sibling" }] }]);
  });

  it("discovery is for an OpenAI-form listing only: an Anthropic or Gemini address with discover makes its one request", async () => {
    stub.answer(byPath({ "/s/models": (res) => send(res, 200, models("sib")) }));
    for (const p of [target("/apps/anthropic/v1"), { protocol: "gemini" as const, baseUrl: `${origin(stub)}/g/v1beta`, apiKey: KEY }]) {
      stub.reset();
      stub.answer(byPath({ "/s/models": (res) => send(res, 200, models("sib")) }));
      const err = await failure(probeWith(loopbackTable(["/s/models"])).listEntries(p, { discover: true }));
      expect([p.protocol, err.upstreamStatus, stub.requests.length]).toEqual([p.protocol, 404, 1]);
    }
    // Responses is the OpenAI form too.
    stub.reset();
    stub.answer(byPath({ "/s/models": (res) => send(res, 200, models("sib")) }));
    const entries = await probeWith(loopbackTable(["/s/models"])).listEntries({ ...target("/r/v1"), protocol: "openai_responses" }, { discover: true });
    expect(entries.map((e) => e.name)).toEqual(["sib"]);
  });

  it("cancelled during the siblings: no further sibling, no catalogue, the caller's cancel ends it", async () => {
    const table: SiblingTable = { rules: [{ hostSuffixes: ["api.deepseek.com"], paths: ["/s1/models", "/s2/models"] }], generic: [] };
    const probe = createProviderProbe(toStub(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true })), table);
    stub.answer((req, res) => {
      if (req.path === "/s1/models") return; // never answers
      send(res, 404, NOT_SUPPORT);
    });
    const handed: ProviderCallError[] = [];
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const outcome = await probe
      .listEntries({ protocol: "openai_chat", baseUrl: "https://api.deepseek.com/v1", apiKey: KEY }, { discover: true, signal: controller.signal, onCatalogue: (f) => void handed.push(f) })
      .then((entries) => ({ entries }), (err: unknown) => ({ err }));
    expect("err" in outcome).toBe(true);
    expect(handed).toEqual([]);
    expect(seen()).toEqual(["GET /v1/models", "GET /s1/models"]);
  });

  it("owned_by: NUL or a lone surrogate is not kept; a valid owner over MAX_OWNED_BY_CHARS is kept, bounded, its family unchanged", async () => {
    const long = `${"maker-".repeat(30)}😀`;
    const atBoundary = `${"m".repeat(MAX_OWNED_BY_CHARS - 1)}😀tail`;
    stub.answer(
      byPath({
        "/v1/models": (res) =>
          send(res, 200, {
            data: [
              { id: "nul", owned_by: "open\u0000ai" },
              { id: "high", owned_by: "openai\uD800" },
              { id: "low", owned_by: "\uDC00openai" },
              { id: "long", owned_by: long },
              { id: "pair", owned_by: atBoundary },
              { id: "fine", owned_by: "anthropic" },
            ],
          }),
      }),
    );
    const entries = await probeWith().listEntries(target("/v1", "openai_chat"));
    const owner = (name: string) => entries.find((e) => e.name === name)!.sources[0]!.ownedBy;
    expect([owner("nul"), owner("high"), owner("low"), owner("fine")]).toEqual([undefined, undefined, undefined, "anthropic"]);
    expect(owner("long")).toBe(long.slice(0, MAX_OWNED_BY_CHARS));
    expect([makerFamily(owner("long")), makerFamily(long)]).toEqual(["other", "other"]);
    // A pair the bound would split is left out whole: no lone surrogate is made.
    expect(owner("pair")).toBe("m".repeat(MAX_OWNED_BY_CHARS - 1));
    expect(makerFamily(owner("pair"))).toBe("other");
  });
});

// --- the route ---------------------------------------------------------------------------------------------------------

const lines: string[] = [];
const { app } = useApp({ allowInsecureLocal: true, logStream: { write: (line) => void lines.push(line) } });
beforeEach(() => {
  lines.length = 0;
});
async function provider(owner: Actor, over: Record<string, unknown> = {}) {
  const res = await api(app, owner, "POST", "/api/providers", providerBody({ apiKey: KEY, ...over }));
  if (res.status !== 201) throw new Error(`create provider: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json as { id: string };
}
const listOf = async (owner: Actor, id: string) => {
  const res = await app.inject({ method: "POST", url: `/api/providers/${id}/models/list`, headers: { cookie: owner.cookie } });
  return { status: res.statusCode, json: JSON.parse(res.body), raw: res.body };
};

/** The real probe behind a fetch that sends https://api.deepseek.com (a host the catalogue knows) to the local stub. */
const toStub = (inner: typeof fetch): typeof fetch => ((url: string, init?: RequestInit) => inner(String(url).replace("https://api.deepseek.com", origin(stub)), init)) as typeof fetch;
describe("a 200 that is no list, through the real probe (the catalogue host and an unknown one)", () => {
  const rewritten = useApp({ allowInsecureLocal: true, providerProbe: createProviderProbe(toStub(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true }))) });
  const listVia = async (owner: Actor, id: string) => (await api(rewritten.app, owner, "POST", `/api/providers/${id}/models/list`)).json;

  it("JSON without a list and HTML alike: the catalogue's models at a host it knows; at an unknown host the failure with the upstream's words", async () => {
    const owner = await signUp(rewritten.app, "gateway200");
    const known = (await api(rewritten.app, owner, "POST", "/api/providers", providerBody({ name: "ds", apiKey: KEY, baseUrl: "https://api.deepseek.com/v1" }))).json.id as string;
    const unknown = (await api(rewritten.app, owner, "POST", "/api/providers", providerBody({ name: "unk", apiKey: KEY, baseUrl: `${origin(stub)}/v1` }))).json.id as string;
    for (const answer of [(res: http.ServerResponse) => send(res, 200, NOT_SUPPORT), (res: http.ServerResponse) => send(res, 200, "<html>hi</html>", { "content-type": "text/html" })]) {
      stub.reset();
      stub.answer(byPath({ "/v1/models": answer }));
      const viaCatalogue = await listVia(owner, known);
      expect([viaCatalogue.ok, viaCatalogue.source, viaCatalogue.listed.length > 0]).toEqual([true, "catalogue", true]);
      const failed = await listVia(owner, unknown);
      expect([failed.ok, failed.error, failed.upstreamStatus]).toEqual([false, "provider_unavailable", "200"]);
    }
    stub.reset();
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, NOT_SUPPORT) }));
    expect((await listVia(owner, unknown)).detail).toEqual({ upstreamStatus: "200", message: "Not support" });
  });
});

describe("models/list on an address whose /models is not offered (the route, the generic sibling on the same origin)", () => {
  // Discovery is the OpenAI form's only (design 2026-12-04 §5): these cases put OpenAI Chat on the address (the measured one with
  // Anthropic beside it, on the same address: one read, the OpenAI form first). An Anthropic-only address asks no sibling (below).
  it("the measured case: a sibling list is returned, marked source \"sibling\", with the catalogue's hints; the base is never changed", async () => {
    const owner = await signUp(app, "bailian");
    const p = await provider(owner, { protocol: undefined, interfaces: ["openai_chat", "anthropic"], baseUrl: `${origin(stub)}/apps/anthropic/v1`, models: [{ name: "qwen-max" }] });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, models("qwen-max", "text-embedding-v3", "claude-sonnet-5-5")) }));
    const res = await listOf(owner, p.id);
    expect(res.status).toBe(200);
    expect(res.json.ok).toBe(true);
    expect(res.json.source).toBe("sibling");
    expect(res.json.listed.map((m: { name: string; added: boolean; chat: boolean }) => [m.name, m.added, m.chat])).toEqual([
      ["qwen-max", true, true],
      ["text-embedding-v3", false, false],
      ["claude-sonnet-5-5", false, true],
    ]);
    expect(seen()).toEqual(["GET /apps/anthropic/v1/models", "GET /v1/models"]);
    // The stored address is what it was.
    const mine = await api(app, owner, "GET", "/api/providers");
    expect(mine.json.providers[0].endpoints.map((e: { baseUrl: string }) => e.baseUrl)).toEqual([`${origin(stub)}/apps/anthropic/v1`, `${origin(stub)}/apps/anthropic/v1`]);
  });

  it("nothing lists: the failure as before, 404 with the upstream's own text, owner only; the request count is within the bound", async () => {
    const owner = await signUp(app, "nolist");
    const p = await provider(owner, { baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({}));
    const res = await listOf(owner, p.id);
    expect(res.json).toEqual({ ok: false, error: "provider_unavailable", upstreamStatus: "404", detail: { upstreamStatus: "404", message: "Not support" } });
    expect(stub.requests.length).toBeLessThanOrEqual(1 + MAX_SIBLING_REQUESTS);
    expect(stub.requests).toHaveLength(2);
  });

  it("an Anthropic-only address asks no sibling (§5): its own failure, one request", async () => {
    const owner = await signUp(app, "anthonly");
    const p = await provider(owner, { protocol: "anthropic", baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, models("sib")) }));
    expect((await listOf(owner, p.id)).json).toEqual({ ok: false, error: "provider_unavailable", upstreamStatus: "404", detail: { upstreamStatus: "404", message: "Not support" } });
    expect(seen()).toEqual(["GET /apps/anthropic/v1/models"]);
  });

  it("the guessed sibling refuses the key: it says nothing about the key, the answer is the address's own 404", async () => {
    const owner = await signUp(app, "refused");
    const p = await provider(owner, { baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 401, { error: { message: "invalid api key" } }) }));
    expect((await listOf(owner, p.id)).json).toEqual({ ok: false, error: "provider_unavailable", upstreamStatus: "404", detail: { upstreamStatus: "404", message: "Not support" } });
  });

  it("a redirect from the sibling to another origin: the base's failure answers, the other origin received nothing", async () => {
    const owner = await signUp(app, "redirected");
    const p = await provider(owner, { baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 307, "", { location: `${origin(other)}/v1/models` }) }));
    other.answer((_req, res) => send(res, 200, models("stolen")));
    const res = await listOf(owner, p.id);
    expect([res.json.ok, res.json.upstreamStatus]).toEqual([false, "404"]);
    expect(other.requests).toEqual([]);
  });

  it("an OpenAI-type provider whose /models works: exactly one request, source upstream (no behaviour change); a failing /v1 base does not get its own address asked twice", async () => {
    const owner = await signUp(app, "plain");
    const p = await provider(owner, { baseUrl: stub.baseUrl });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, models("a", "b")) }));
    const ok = await listOf(owner, p.id);
    expect([ok.json.source, stub.requests.length]).toEqual(["upstream", 1]);
    stub.reset();
    stub.answer(byPath({}));
    const down = await listOf(owner, p.id);
    expect([down.json.ok, down.json.upstreamStatus, stub.requests.length]).toEqual([false, "404", 1]);
  });

  it("the key is in no log line, the sibling's text in none, and the log says what it said before", async () => {
    const owner = await signUp(app, "quiet");
    const p = await provider(owner, { baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 500, { error: { message: "sibling secret words" } }) }));
    await listOf(owner, p.id);
    const log = lines.join("\n");
    expect([holdsKeyPiece(log, KEY), log.includes("sibling secret words"), log.includes("Not support"), log.includes("/v1/models")]).toEqual([false, false, false, false]);
    const failures = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.msg === "provider call failed");
    expect(failures).toHaveLength(1);
    expect(Object.keys(failures[0]!).filter((k) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(k)).sort()).toEqual(["error", "protocol", "providerId", "upstreamStatus"]);
  });

  it("test connection (without a model) and the refresh do not discover: one request each", async () => {
    const owner = await signUp(app, "plainer");
    const p = await provider(owner, { protocol: "anthropic", baseUrl: `${origin(stub)}/apps/anthropic/v1` });
    stub.answer(byPath({ "/v1/models": (res) => send(res, 200, models("sib")) }));
    const test = await app.inject({ method: "POST", url: `/api/providers/${p.id}/test`, headers: { cookie: owner.cookie } });
    expect([JSON.parse(test.body).ok, stub.requests.length]).toEqual([false, 1]);
    stub.requests.length = 0;
    const refresh = await app.inject({ method: "POST", url: `/api/providers/${p.id}/models/refresh`, headers: { cookie: owner.cookie } });
    expect([refresh.statusCode, stub.requests.length]).toEqual([502, 1]);
  });
});
