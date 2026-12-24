import type http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { guardedFetch } from "../src/providers/guard.ts";
import type { SiblingTable } from "../src/providers/listing-siblings.ts";
import { modelHints } from "../src/providers/hints.ts";
import { createProviderProbe, DETECT_DEADLINE_MS, PROBE_GUARD, type DetectTarget, type Detected, type ProviderCallError } from "../src/providers/probe.ts";
import { createSlots } from "../src/slots.ts";
import { protocolStub, type ProtocolStub, type StubHandler } from "./helpers/models.ts";

/**
 * Which interfaces a provider serves (docs/design/2026-12-04-provider-endpoints.md §4), against a local stub: one listing at
 * the derived OpenAI Chat address (with discovery), one probe model per interface, one non-streaming request per interface
 * to its effective address, and only the interface's own 200 shape counts as present. Nothing is stored; the key goes only
 * to the origins it may go to (§2, §12).
 */

const KEY = "sk-live-Q7f3K9pX2mZ8vB4n";
/** A promise and its resolve, for steps that wait on each other instead of on the clock. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const send = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};
const NOT_SUPPORT = { code: "InvalidParameter", message: "Not support" };
/** The measured refusal of §0: a GPT model asked for on Anthropic Messages. */
const MEASURED_400 = { error: { code: "model_not_supported", message: "channel does not support native Anthropic Messages API for model gpt-4o-mini", type: "new_api_error" } };
/** One entry as the owner's gateway lists it: no `supported_endpoint_types`, `owned_by` is all it declares. */
const gateway = (id: string, owned_by: string) => ({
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
const list = (...data: unknown[]) => ({ object: "list", data });

/** The four answers that count as present, one per interface. */
const SHAPES = {
  chat: { id: "c", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "h" }, finish_reason: "length" }] },
  responses: { id: "r", object: "response", status: "incomplete", output: [] },
  messages: { id: "m", type: "message", role: "assistant", content: [{ type: "text", text: "h" }] },
  gemini: { candidates: [{ content: { parts: [{ text: "h" }] } }] },
};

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

const origin = (s: ProtocolStub) => new URL(s.baseUrl).origin;
const guard = () => guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true });
const NO_SIBLINGS: SiblingTable = { rules: [], generic: [] };
const probeWith = (table: SiblingTable = NO_SIBLINGS, detectMs?: number) => createProviderProbe(guard(), table, undefined, detectMs);
const at = (over: Partial<DetectTarget> = {}): DetectTarget => ({ baseUrl: origin(stub), baseAsTyped: false, apiKey: KEY, keyOrigins: "typed", ...over });
const seen = (s: ProtocolStub = stub) => s.requests.map((r) => `${r.method} ${r.path}`);
const posts = (s: ProtocolStub = stub) => seen(s).filter((r) => r.startsWith("POST "));
/** Answers by `METHOD path`: the table's entries, else 404 "Not support". */
const byRoute = (answers: Record<string, (res: http.ServerResponse) => void>): StubHandler => (req, res) => (answers[`${req.method} ${req.path}`] ?? ((r) => send(r, 404, NOT_SUPPORT)))(res);
const results = (detected: Detected[]) => detected.map((d) => [d.protocol, d.result]);

/** A listing with one model of each family, and every interface answering its own shape. */
const THREE = list(gateway("gpt-4o-mini", "openai"), gateway("claude-3-5-haiku-20241022", "anthropic"), gateway("gemini-2.0-flash", "google"));
const allServed = (listing: unknown = THREE): StubHandler =>
  byRoute({
    "GET /v1/models": (res) => send(res, 200, listing),
    "POST /v1/chat/completions": (res) => send(res, 200, SHAPES.chat),
    "POST /v1/responses": (res) => send(res, 200, SHAPES.responses),
    "POST /v1/messages": (res) => send(res, 200, SHAPES.messages),
    "POST /v1beta/models/gemini-2.0-flash:generateContent": (res) => send(res, 200, SHAPES.gemini),
  });

describe("detect: the requests", () => {
  it("paths, headers and bodies: one listing at the derived Chat address, then one request per interface at its own address in its own form", async () => {
    stub.answer(allServed());
    await probeWith().detect(at());
    expect(seen()[0]).toBe("GET /v1/models");
    expect(posts().sort()).toEqual(
      ["POST /v1/chat/completions", "POST /v1/responses", "POST /v1/messages", "POST /v1beta/models/gemini-2.0-flash:generateContent"].sort(),
    );
    expect(stub.requests).toHaveLength(5);
    const by = (path: string) => stub.requests.find((r) => r.path === path)!;
    expect(by("/v1/models").headers.authorization).toBe(`Bearer ${KEY}`);

    const chat = by("/v1/chat/completions");
    expect([chat.headers.authorization, chat.headers["x-api-key"], chat.headers["content-type"]]).toEqual([`Bearer ${KEY}`, undefined, "application/json"]);
    expect(chat.body).toEqual({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }], max_tokens: 1 });

    const responses = by("/v1/responses");
    expect(responses.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(responses.body).toEqual({ model: "gpt-4o-mini", input: "hi", max_output_tokens: 16, store: false });

    const messages = by("/v1/messages");
    expect([messages.headers["x-api-key"], messages.headers["anthropic-version"], messages.headers.authorization]).toEqual([KEY, "2023-06-01", undefined]);
    expect(messages.body).toEqual({ model: "claude-3-5-haiku-20241022", max_tokens: 1, messages: [{ role: "user", content: "hi" }] });

    const gemini = by("/v1beta/models/gemini-2.0-flash:generateContent");
    expect([gemini.headers["x-goog-api-key"], gemini.headers.authorization, gemini.headers["x-api-key"]]).toEqual([KEY, undefined, undefined]);
    expect(gemini.body).toEqual({ contents: [{ parts: [{ text: "hi" }] }], generationConfig: { maxOutputTokens: 1 } });
    // Nothing is streamed.
    for (const r of stub.requests.filter((q) => q.method === "POST")) expect([r.path, r.body.stream]).toEqual([r.path, undefined]);
  });

  it("an override is called at its own address; the listing stays at the derived Chat address; a main address used as typed is used as it is", async () => {
    stub.answer(allServed());
    other.answer(byRoute({ "POST /alt/messages": (res) => send(res, 200, SHAPES.messages) }));
    const detected = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/alt` } }));
    expect(results(detected)).toEqual([
      ["openai_chat", "present"],
      ["openai_responses", "present"],
      ["anthropic", "present"],
      ["gemini", "present"],
    ]);
    expect(seen(other)).toEqual(["POST /alt/messages"]);
    expect(posts()).not.toContain("POST /v1/messages");

    stub.reset();
    stub.answer(
      byRoute({
        "GET /gw/models": (res) => send(res, 200, THREE),
        "POST /gw/chat/completions": (res) => send(res, 200, SHAPES.chat),
        "POST /gw/models/gemini-2.0-flash:generateContent": (res) => send(res, 200, SHAPES.gemini),
      }),
    );
    const typed = await probeWith().detect(at({ baseUrl: `${origin(stub)}/gw`, baseAsTyped: true }));
    expect(results(typed)).toEqual([
      ["openai_chat", "present"],
      ["openai_responses", "not_detected"],
      ["anthropic", "not_detected"],
      ["gemini", "present"],
    ]);
  });

  it("the Gemini model id is URL-encoded as one path segment", async () => {
    const id = "tuned/gemini x:1?a#b";
    stub.answer(byRoute({ "GET /v1/models": (res) => send(res, 200, list(gateway(id, "google"))) }));
    await probeWith().detect(at());
    expect(posts().sort()).toEqual(["POST /v1/chat/completions", "POST /v1/messages", "POST /v1/responses", `POST /v1beta/models/${encodeURIComponent(id)}:generateContent`]);
    expect(encodeURIComponent(id)).toBe("tuned%2Fgemini%20x%3A1%3Fa%23b");
  });
});

describe("detect: what counts as present", () => {
  it("each interface's own 200 shape ticks it, and every interface is answered, in ENDPOINT_ORDER", async () => {
    stub.answer(allServed());
    const detected = await probeWith().detect(at());
    expect(detected).toEqual([
      { protocol: "openai_chat", result: "present", upstreamStatus: "200" },
      { protocol: "openai_responses", result: "present", upstreamStatus: "200" },
      { protocol: "anthropic", result: "present", upstreamStatus: "200" },
      { protocol: "gemini", result: "present", upstreamStatus: "200" },
    ]);
  });

  it("a 200 in another interface's shape, or one that is no JSON, is not_detected: identical answers never give four ticks", async () => {
    const wrong: Array<[string, (res: http.ServerResponse) => void]> = [
      ["the same generic 200 everywhere", (res) => send(res, 200, { ok: true })],
      ["html", (res) => send(res, 200, "<html>welcome</html>", { "content-type": "text/html" })],
      ["choices that is no array", (res) => send(res, 200, { choices: {}, object: "responses", type: "messages", candidates: "x" })],
    ];
    for (const [label, answer] of wrong) {
      stub.reset();
      stub.answer((req, res) => (req.path === "/v1/models" ? send(res, 200, THREE) : answer(res)));
      const detected = await probeWith().detect(at());
      expect([label, results(detected)]).toEqual([label, [["openai_chat", "not_detected"], ["openai_responses", "not_detected"], ["anthropic", "not_detected"], ["gemini", "not_detected"]]]);
    }
    // Each shape only where it belongs: Chat's on Responses, Responses' on Messages, and so on.
    stub.reset();
    stub.answer(
      byRoute({
        "GET /v1/models": (res) => send(res, 200, THREE),
        "POST /v1/chat/completions": (res) => send(res, 200, SHAPES.gemini),
        "POST /v1/responses": (res) => send(res, 200, SHAPES.chat),
        "POST /v1/messages": (res) => send(res, 200, SHAPES.responses),
        "POST /v1beta/models/gemini-2.0-flash:generateContent": (res) => send(res, 200, SHAPES.messages),
      }),
    );
    expect(results(await probeWith().detect(at())).map(([, r]) => r)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
  });

  it("the measured 400 (a GPT model refused on Anthropic Messages) is not_detected, with its status and none of its words", async () => {
    stub.answer(
      byRoute({
        "GET /v1/models": (res) => send(res, 200, list(gateway("gpt-4o-mini", "openai"))),
        "POST /v1/chat/completions": (res) => send(res, 200, SHAPES.chat),
        "POST /v1/messages": (res) => send(res, 400, MEASURED_400),
      }),
    );
    const detected = await probeWith().detect(at());
    expect(detected.find((d) => d.protocol === "openai_chat")).toEqual({ protocol: "openai_chat", result: "present", upstreamStatus: "200" });
    // Even without a declaration the relay had a candidate. Its refusal tells us more than the model's family.
    expect(detected.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "not_detected", upstreamStatus: "400" });
    expect(posts()).toContain("POST /v1/messages");

    // With a model that declares Anthropic Messages, the request is made, and the measured 400 is not_detected.
    stub.reset();
    stub.answer(
      byRoute({
        "GET /v1/models": (res) => send(res, 200, list({ ...gateway("gpt-4o-mini", "openai"), supported_endpoint_types: ["anthropic", "openai"] })),
        "POST /v1/messages": (res) => send(res, 400, MEASURED_400),
      }),
    );
    const again = await probeWith().detect(at());
    expect(again.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "not_detected", upstreamStatus: "400" });
    expect(JSON.stringify(again)).not.toContain("channel");
    expect(stub.requests.find((r) => r.path === "/v1/messages")!.body.model).toBe("gpt-4o-mini");
  });

  it("401 and 403 are key_refused; a 500, a 429 and a 404 are not_detected", async () => {
    const statuses: Array<[number, Detected["result"]]> = [
      [401, "key_refused"],
      [403, "key_refused"],
      [500, "not_detected"],
      [429, "not_detected"],
      [404, "not_detected"],
    ];
    for (const [status, result] of statuses) {
      stub.reset();
      stub.answer((req, res) => (req.path === "/v1/models" ? send(res, 200, THREE) : send(res, status, { error: { message: `no ${KEY}` } })));
      const detected = await probeWith().detect(at());
      expect([status, detected.map((d) => [d.result, d.upstreamStatus])]).toEqual([status, Array.from({ length: 4 }, () => [result, String(status)])]);
      expect(JSON.stringify(detected)).not.toContain(KEY.slice(0, 8));
    }
  });

  it("an account without money is unpaid: by a 402, by a 429 or a 403 whose own error says so, and where the list was refused for it", async () => {
    const answers: Array<[number, unknown, Detected["result"]]> = [
      [402, { error: { message: "Insufficient Balance" } }, "unpaid"],
      [429, { error: { type: "insufficient_quota", message: "quota" } }, "unpaid"],
      [403, { error: { type: "new_api_error", code: "insufficient_user_quota", message: "用户额度不足" } }, "unpaid"],
      // A relay telling of an earlier try is not saying so of this one.
      [429, { error: { code: "rate_limit_exceeded", details: { previous: { code: "insufficient_quota" } } } }, "not_detected"],
    ];
    for (const [status, body, result] of answers) {
      stub.reset();
      stub.answer((req, res) => (req.path === "/v1/models" ? send(res, 200, THREE) : send(res, status, body)));
      expect((await probeWith().detect(at())).map((d) => [d.result, d.upstreamStatus])).toEqual(Array.from({ length: 4 }, () => [result, String(status)]));
    }
    stub.reset();
    stub.answer((_req, res) => send(res, 402, { error: { message: "Insufficient Balance" } }));
    expect((await probeWith().detect(at())).map((d) => d.result)).toEqual(["unpaid", "unpaid", "unpaid", "unpaid"]);
  });

  it("a wrong key is refused already at the model list, which leaves nothing to ask: each interface whose list refused it is key_refused, at once", async () => {
    const wrong = (res: http.ServerResponse) => send(res, 401, { error: { message: "invalid key" } });
    stub.answer(byRoute({ "GET /v1/models": wrong }));
    // (Chat, Responses and Messages have their list there; Gemini's address has none, and says nothing of the key.)
    expect(await probeWith().detect(at())).toEqual([
      { protocol: "openai_chat", result: "key_refused" },
      { protocol: "openai_responses", result: "key_refused" },
      { protocol: "anthropic", result: "key_refused" },
      { protocol: "gemini", result: "not_detected" },
    ]);
    // Each list once, in its own form; nothing was generated.
    expect(seen().sort()).toEqual(["GET /v1/models", "GET /v1/models", "GET /v1beta/models"]);
  });

  it("a key only one interface takes is not a wrong one: refused as OpenAI sends it, its models are read as Anthropic sends it, and that interface is present", async () => {
    stub.answer((req, res) => {
      if (req.headers["x-api-key"] !== KEY) return send(res, 401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } });
      if (req.path === "/v1/models") return send(res, 200, { data: [{ type: "model", id: "claude-haiku-4-6", display_name: "Claude Haiku 4.6" }], has_more: false });
      return req.path === "/v1/messages" ? send(res, 200, SHAPES.messages) : send(res, 404, NOT_SUPPORT);
    });
    expect((await probeWith().detect(at())).map((d) => [d.protocol, d.result])).toEqual([
      ["openai_chat", "key_refused"],
      ["openai_responses", "key_refused"],
      ["anthropic", "present"],
      ["gemini", "key_refused"],
    ]);
  });

  it("a key refused as OpenAI sends it, whose account Anthropic's own list says is empty: that is said, not a wrong key alone", async () => {
    stub.answer((req, res) =>
      req.headers["x-api-key"] === KEY ? send(res, 402, { type: "error", error: { type: "billing_error", message: "credit balance is too low" } }) : send(res, 401, { error: { message: "invalid key" } }),
    );
    expect((await probeWith().detect(at())).find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "unpaid" });
  });

  it("a redirect is not followed: failed, and the other origin receives nothing", async () => {
    stub.answer((req, res) => (req.path === "/v1/models" ? send(res, 200, THREE) : send(res, 307, "", { location: `${origin(other)}${req.path}` })));
    other.answer(allServed());
    const detected = await probeWith().detect(at());
    expect(detected.map((d) => d.result)).toEqual(["failed", "failed", "failed", "failed"]);
    expect(other.requests).toEqual([]);
  });
});

describe("detect: where the key may go", () => {
  it("an address whose origin is not among the key's origins is blocked: nothing is sent there", async () => {
    stub.answer(allServed());
    other.answer(allServed());
    // The edit case: the key was entered for the stub's origin only, and an override names another.
    const detected = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/v1` }, keyOrigins: [origin(stub)] }));
    expect(detected.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "blocked" });
    expect(other.requests).toEqual([]);
    expect(detected.filter((d) => d.protocol !== "anthropic").map((d) => d.result)).toEqual(["present", "present", "present"]);
  });

  it("the listing's origin not among the key's origins: nothing at all is sent; no candidate, so not_detected, and the listing's refusal is handed over", async () => {
    stub.answer(allServed());
    const handed: Array<[string, string]> = [];
    const detected = await probeWith().detect(at({ keyOrigins: [origin(other)] }), { onListingFailure: (f, address) => void handed.push([f.code, address]) });
    expect(stub.requests).toEqual([]);
    expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
    expect(handed).toEqual([["address_not_allowed", `${origin(stub)}/v1`]]);
  });

  it("with the typed key (keyOrigins \"typed\"), the key goes only to the typed origins: the main address and the overrides", async () => {
    stub.answer(allServed());
    other.answer(byRoute({ "POST /v1/messages": (res) => send(res, 200, SHAPES.messages) }));
    const detected = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/v1` } }));
    expect(detected.map((d) => d.result)).toEqual(["present", "present", "present", "present"]);
    expect(seen(other)).toEqual(["POST /v1/messages"]);
  });

  it("an address the guard refuses (a private network address) is blocked, even when it is among the key's origins", async () => {
    stub.answer(allServed());
    const strict = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8) }), NO_SIBLINGS);
    const detected = await strict.detect({ baseUrl: "https://10.0.0.5", baseAsTyped: false, apiKey: KEY, keyOrigins: "typed" });
    // The guard refuses the listing before any connection, so there is no candidate: no interface gets a request.
    expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
    stub.answer(byRoute({ "GET /v1/models": (res) => send(res, 200, THREE) }));
    const mixed = await createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true }), NO_SIBLINGS).detect(
      at({ overrides: { openai_chat: "https://10.0.0.5/v1" }, keyOrigins: [origin(stub), "https://10.0.0.5"] }),
    );
    expect(mixed.find((d) => d.protocol === "openai_chat")).toEqual({ protocol: "openai_chat", result: "blocked" });
  });

  it("an address with credentials in it is blocked: the key is not sent there", async () => {
    stub.answer(allServed());
    const port = new URL(stub.baseUrl).port;
    const detected = await probeWith().detect(at({ overrides: { anthropic: `http://user:pw@127.0.0.1:${port}/v1` } }));
    expect(detected.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "blocked" });
    expect(posts()).not.toContain("POST /v1/messages");
  });
});

describe("detect: the probe model", () => {
  it("a saved DeepSeek goes through Messages even when there is no listing and the interface has no native model", async () => {
    stub.answer(byRoute({ "POST /anthropic/v1/messages": (res) => send(res, 200, SHAPES.messages) }));
    const detected = await probeWith().detect(at({
      overrides: { anthropic: `${origin(stub)}/anthropic/v1` },
      saved: [{ name: "deepseek-chat", via: "anthropic" }],
    }));
    expect(seen()).toContain("GET /anthropic/v1/models");
    expect(posts()).toContain("POST /anthropic/v1/messages");
    expect(detected.find((d) => d.protocol === "anthropic")?.result).toBe("present");
  });

  it("a new relay listing only DeepSeek can answer on Messages before the owner has saved any model", async () => {
    stub.answer(allServed(list(gateway("deepseek-chat", "deepseek"))));
    const detected = await probeWith().detect(at());
    expect(posts().filter((path) => path === "POST /v1/messages")).toHaveLength(1);
    expect(detected.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "present", upstreamStatus: "200" });
  });

  it("a Chat override supplies the listing and a failed request on another family has a status too", async () => {
    stub.answer(byRoute({ "GET /relay/v1/models": (res) => send(res, 200, list(gateway("deepseek-chat", "deepseek"))) }));
    const detected = await probeWith().detect(at({ overrides: { openai_chat: `${origin(stub)}/relay/v1` } }));
    expect(seen()[0]).toBe("GET /relay/v1/models");
    expect(detected[0]).toMatchObject({ result: "not_detected", upstreamStatus: "404" });
    expect(detected[2]).toEqual({ protocol: "anthropic", result: "not_detected", upstreamStatus: "404" });
  });

  it("the last choice skips embeddings and a model declared only on another interface", async () => {
    stub.answer(allServed(list(gateway("text-embedding-3-small", "openai"), { ...gateway("gpt-4o-mini", "openai"), supported_endpoint_types: ["openai"] })));
    const detected = await probeWith().detect(at());
    expect(results(detected)).toEqual([
      ["openai_chat", "present"],
      ["openai_responses", "present"],
      ["anthropic", "not_detected"],
      ["gemini", "not_detected"],
    ]);
    expect(posts().sort()).toEqual(["POST /v1/chat/completions", "POST /v1/responses"]);
    expect(detected.find((d) => d.protocol === "anthropic")!.upstreamStatus).toBeUndefined();
  });

  it("an empty or failed listing: no candidate anywhere, no request but the listing", async () => {
    for (const answer of [(res: http.ServerResponse) => send(res, 200, list()), (res: http.ServerResponse) => send(res, 500, "boom")]) {
      stub.reset();
      stub.answer(byRoute({ "GET /v1/models": answer }));
      const detected = await probeWith().detect(at());
      expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
      expect(seen()).toEqual(["GET /v1/models"]);
    }
  });

  it("a model that declares the interface is chosen first; else the family's own; preferring one that does not reason; never one that does not chat", async () => {
    stub.answer(
      allServed(
        list(
          gateway("text-embedding-3-small", "openai"),
          gateway("o3", "openai"),
          gateway("gpt-4o-mini", "openai"),
          { ...gateway("gpt-5", "custom"), supported_endpoint_types: ["openai-response"] },
          gateway("claude-sonnet-4-5", "anthropic"),
          gateway("claude-3-5-haiku-20241022", "anthropic"),
          gateway("gemini-2.5-pro", "google"),
        ),
      ),
    );
    await probeWith().detect(at());
    const model = (path: string) => stub.requests.find((r) => r.path === path)?.body.model;
    expect([model("/v1/chat/completions"), model("/v1/responses"), model("/v1/messages")]).toEqual(["gpt-4o-mini", "gpt-5", "claude-3-5-haiku-20241022"]);
    // A reasoning model is still a candidate when it is the only one.
    expect(posts()).toContain("POST /v1beta/models/gemini-2.5-pro:generateContent");
  });

  it("owned_by that names nobody: the catalogue's family", async () => {
    stub.answer(allServed(list(gateway("claude-3-5-haiku-20241022", "custom"), gateway("gemini-2.0-flash", "system"))));
    await probeWith().detect(at());
    expect(posts().sort()).toEqual(["POST /v1/chat/completions", "POST /v1/messages", "POST /v1/responses", "POST /v1beta/models/gemini-2.0-flash:generateContent"]);
  });

  it("a listed id that holds a piece of the key is never sent as a model", async () => {
    stub.answer(allServed(list(gateway(`gpt-${KEY.slice(4, 12)}`, "openai"))));
    const detected = await probeWith().detect(at());
    expect(posts()).toEqual([]);
    expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
  });

  it("the listing discovers: a sibling's list gives the candidates", async () => {
    stub.answer(
      byRoute({
        "GET /s/models": (res) => send(res, 200, THREE),
        "POST /v1/chat/completions": (res) => send(res, 200, SHAPES.chat),
      }),
    );
    const detected = await probeWith({ rules: [{ hostSuffixes: ["127.0.0.1"], paths: ["/s/models"] }], generic: [] }).detect(at());
    expect(seen().slice(0, 2)).toEqual(["GET /v1/models", "GET /s/models"]);
    expect(detected[0]).toEqual({ protocol: "openai_chat", result: "present", upstreamStatus: "200" });
  });
});

describe("detect: one deadline", () => {
  it("is twenty seconds", () => {
    expect(DETECT_DEADLINE_MS).toBe(20_000);
  });

  it("spans discovery: the base answers late, the sibling never; it all ends at the deadline from the start", async () => {
    stub.answer((req, res) => {
      if (req.path === "/s1/models") return; // never answers
      setTimeout(() => send(res, 404, NOT_SUPPORT), 300);
    });
    const probe = probeWith({ rules: [{ hostSuffixes: ["127.0.0.1"], paths: ["/s1/models"] }], generic: [] }, 400);
    const started = performance.now();
    const detected = await probe.detect(at());
    const took = performance.now() - started;
    expect([took >= 380, took < 650]).toEqual([true, true]);
    expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
    expect(seen()).toEqual(["GET /v1/models", "GET /s1/models"]);
  });

  it("spans the probes too: a probe that never answers ends at the deadline, and the others keep their results", async () => {
    stub.answer((req, res) => {
      if (req.path === "/v1/models") return send(res, 200, THREE);
      if (req.path === "/v1/chat/completions") return send(res, 200, SHAPES.chat);
      // every other probe never answers
    });
    const started = performance.now();
    const detected = await probeWith(NO_SIBLINGS, 400).detect(at());
    const took = performance.now() - started;
    expect([took >= 380, took < 650]).toEqual([true, true]);
    expect(results(detected)).toEqual([
      ["openai_chat", "present"],
      ["openai_responses", "failed"],
      ["anthropic", "failed"],
      ["gemini", "failed"],
    ]);
  });

  it("a caller's own signal ends it too", async () => {
    stub.answer(() => {}); // nothing ever answers
    const started = performance.now();
    const detected = await probeWith().detect(at(), { signal: AbortSignal.timeout(200) });
    expect(performance.now() - started).toBeLessThan(500);
    expect(detected.map((d) => d.result)).toEqual(["not_detected", "not_detected", "not_detected", "not_detected"]);
  });
});

describe("detect: the review's findings (fix round 1)", () => {
  it("a model that declares the interface is its candidate whatever its name says: a declared Chat alias with audio in its name is asked", async () => {
    expect(modelHints("my-audio-alias").chat).toBe(false);
    stub.answer(allServed(list({ ...gateway("my-audio-alias", "custom"), supported_endpoint_types: ["openai"] })));
    await probeWith().detect(at());
    expect(stub.requests.find((r) => r.path === "/v1/chat/completions")?.body.model).toBe("my-audio-alias");
    // Among several that declare it, the hints still order them: one that chats comes before one that does not.
    stub.reset();
    stub.answer(allServed(list({ ...gateway("text-embedding-3-small", "openai"), supported_endpoint_types: ["openai"] }, { ...gateway("gpt-4o-mini", "openai"), supported_endpoint_types: ["openai"] })));
    await probeWith().detect(at());
    expect(stub.requests.find((r) => r.path === "/v1/chat/completions")?.body.model).toBe("gpt-4o-mini");
  });

  it("no declaration of P: a model of P's native family is a candidate even when it declares another interface", async () => {
    stub.answer(allServed(list({ ...gateway("claude-3-5-haiku-20241022", "anthropic"), supported_endpoint_types: ["openai"] })));
    await probeWith().detect(at());
    expect(stub.requests.find((r) => r.path === "/v1/messages")?.body.model).toBe("claude-3-5-haiku-20241022");
  });

  it("no candidate is not_detected before anything else: an override the key may not go to, with an empty listing, is not blocked", async () => {
    stub.answer(byRoute({ "GET /v1/models": (res) => send(res, 200, list()) }));
    const detected = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/v1` }, keyOrigins: [origin(stub)] }));
    expect(detected.find((d) => d.protocol === "anthropic")).toEqual({ protocol: "anthropic", result: "not_detected" });
    expect(other.requests).toEqual([]);
  });

  it("the probes wait for a free slot of the guard within the deadline: with one slot, all four are still asked and answered", async () => {
    stub.answer(allServed());
    const one = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(1), allowInsecureLocal: true }), NO_SIBLINGS);
    const detected = await one.detect(at());
    expect(detected.map((d) => d.result)).toEqual(["present", "present", "present", "present"]);
    expect(posts()).toHaveLength(4);
  });

  it("a listing that failed is handed over with its status, for the listing address (401, a guard refusal); a listing that answered hands nothing", async () => {
    stub.answer(byRoute({ "GET /v1/models": (res) => send(res, 401, { error: { message: "bad key" } }) }));
    const handed: Array<[string, number | undefined, string]> = [];
    const onListingFailure = (f: ProviderCallError, address: string) => void handed.push([f.code, f.upstreamStatus, address]);
    await probeWith().detect(at(), { onListingFailure });
    expect(handed).toEqual([["provider_rejected", 401, `${origin(stub)}/v1`]]);

    handed.length = 0;
    const strict = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8) }), NO_SIBLINGS);
    await strict.detect({ baseUrl: "https://10.0.0.5", baseAsTyped: false, apiKey: KEY, keyOrigins: "typed" }, { onListingFailure });
    expect(handed).toEqual([["address_not_allowed", undefined, "https://10.0.0.5/v1"]]);

    handed.length = 0;
    stub.reset();
    stub.answer(allServed());
    await probeWith().detect(at(), { onListingFailure });
    expect(handed).toEqual([]);
  });
});

describe("detect: parked findings of the T3 re-review (night of 12-08)", () => {
  /** A count of one slot, held by `hold` until `free()`: what the guard's other calls in flight look like to a detection. */
  const oneSlot = () => {
    const calls = createSlots(1);
    return { calls, probe: (detectMs?: number) => createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls, allowInsecureLocal: true }), NO_SIBLINGS, undefined, detectMs) };
  };

  it("F6: the listing waits for a free slot too: one taken at the moment the detection starts does not make every interface not_detected", async () => {
    stub.answer(allServed());
    const { calls, probe } = oneSlot();
    expect(calls.take("site")).toBe("taken");
    setTimeout(() => calls.release("site"), 120);
    const detected = await probe().detect(at());
    expect(detected.map((d) => d.result)).toEqual(["present", "present", "present", "present"]);
    expect(seen()[0]).toBe("GET /v1/models");
  });

  it("F6: a request waiting for a slot takes it as soon as another guarded call gives it back, not at its next look (a slot free only a moment is not missed)", async () => {
    // Another call holds the one slot until the stub answers it; a millisecond after it gives the slot back, the slot is taken
    // again for good (as a reply's call would take it). A detection waiting meanwhile must have taken it within that moment.
    // Each step waits for the one before it (no sleeps): the held call is at the stub, then the detection's listing has asked
    // for a slot and found none, then the held call is answered.
    const heldArrived = deferred<() => void>();
    stub.answer((req, res) => {
      if (req.path === "/held") return void heldArrived.resolve(() => send(res, 200, {}));
      return allServed()(req, res);
    });
    const base = createSlots(1);
    let stealing = false;
    const refused = deferred<void>();
    const calls = {
      take: (p: string) => {
        const taken = base.take(p);
        if (stealing && taken !== "taken") refused.resolve();
        return taken;
      },
      release: (p: string) => {
        base.release(p);
        if (stealing) setTimeout(() => base.take("site"), 1);
      },
      inProgress: (p?: string) => base.inProgress(p),
    };
    const fetch = guardedFetch({ ...PROBE_GUARD, calls, allowInsecureLocal: true });
    const held = fetch(`${origin(stub)}/held`).then((res) => res.text());
    const answerHeld = await heldArrived.promise;
    stealing = true;
    // (A deadline far beyond the run: what is tested is who takes the slot, not how long anything takes.)
    const detection = createProviderProbe(fetch, NO_SIBLINGS, undefined, 60_000).detect(at());
    await refused.promise;
    answerHeld();
    await held;
    const detected = await detection;
    // The listing took the slot the held call gave back before the other caller could, and so did each probe after it.
    expect(seen()).toContain("GET /v1/models");
    expect(detected.map((d) => d.result)).toEqual(["present", "present", "present", "present"]);
  });

  it("F4: a model that declares an interface is taken to chat: an Anthropic-owned alias declaring Chat is Anthropic's candidate, and ranks above a reasoning model", async () => {
    expect(modelHints("claude-audio-alias").chat).toBe(false);
    stub.answer(allServed(list({ ...gateway("claude-audio-alias", "anthropic"), supported_endpoint_types: ["openai"] })));
    await probeWith().detect(at());
    expect(stub.requests.find((r) => r.path === "/v1/messages")?.body.model).toBe("claude-audio-alias");
    // Both declare Chat: the one that does not reason is asked, though its name alone does not say it chats.
    stub.reset();
    stub.answer(allServed(list({ ...gateway("o3", "openai"), supported_endpoint_types: ["openai"] }, { ...gateway("my-audio-alias", "custom"), supported_endpoint_types: ["openai"] })));
    await probeWith().detect(at());
    expect(stub.requests.find((r) => r.path === "/v1/chat/completions")?.body.model).toBe("my-audio-alias");
  });

  it("F7: a sibling's refusal is handed over with the sibling's address, not the listing's", async () => {
    // The base offers no list; the sibling's name now resolves to a private address (the guard refuses it).
    let lookups = 0;
    const resolve = async () => [{ address: lookups++ === 0 ? "127.0.0.1" : "10.0.0.5", family: 4 }];
    stub.answer(byRoute({}));
    const port = new URL(stub.baseUrl).port;
    const probe = createProviderProbe(guardedFetch({ ...PROBE_GUARD, calls: createSlots(8), allowInsecureLocal: true, resolve }), { rules: [{ hostSuffixes: ["localhost"], paths: ["/s/models"] }], generic: [] });
    const handed: Array<[string, string]> = [];
    await probe.detect({ ...at(), baseUrl: `http://localhost:${port}`, keyOrigins: [`http://localhost:${port}`] }, { onListingFailure: (f, address) => void handed.push([f.code, address]) });
    expect(handed).toEqual([["address_not_allowed", `http://localhost:${port}/s/models`]]);
  });

  it("F7: a callback that throws does not make the detection fail", async () => {
    stub.answer(byRoute({ "GET /v1/models": (res) => send(res, 401, { error: { message: "bad key" } }) }));
    const detected = await probeWith().detect(at(), {
      onListingFailure: () => {
        throw new Error("a caller's own mistake");
      },
    });
    expect(detected.map((d) => d.result)).toEqual(["key_refused", "key_refused", "key_refused", "not_detected"]);
  });

  it("the key's origins are always said: the typed ones before saving (\"typed\"), the saved ones after", async () => {
    stub.answer(allServed());
    other.answer(byRoute({ "POST /v1/messages": (res) => send(res, 200, SHAPES.messages) }));
    const typed = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/v1` }, keyOrigins: "typed" }));
    expect(typed.find((d) => d.protocol === "anthropic")!.result).toBe("present");
    other.reset();
    const saved = await probeWith().detect(at({ overrides: { anthropic: `${origin(other)}/v1` }, keyOrigins: [origin(stub)] }));
    expect(saved.find((d) => d.protocol === "anthropic")!.result).toBe("blocked");
    expect(other.requests).toEqual([]);
  });

  it("the probes get what is left of the one deadline after a listing that answered late, not a deadline of their own", async () => {
    // A transport of the test's own and a fake clock: the listing answers when the test says, and the probes never answer.
    const listingAnswer = deferred<Response>();
    const posted: string[] = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "GET") return listingAnswer.promise;
      posted.push(String(url));
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    }) as typeof globalThis.fetch;
    // Lets the real I/O and promise jobs run without moving the fake clock (setImmediate is not faked).
    const until = async (ok: () => boolean) => {
      for (let i = 0; i < 1000 && !ok(); i++) await new Promise((r) => setImmediate(r));
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const detection = createProviderProbe(fetch, NO_SIBLINGS, undefined, 450)
        .detect(at())
        .then((d) => ((settled = true), d));
      await vi.advanceTimersByTimeAsync(300);
      listingAnswer.resolve(new Response(JSON.stringify(THREE), { status: 200, headers: { "content-type": "application/json" } }));
      await until(() => posted.length === 4);
      expect(posted).toHaveLength(4);
      // 450 from the start, not from the listing's answer (which would be 750).
      await vi.advanceTimersByTimeAsync(149);
      await until(() => settled);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await until(() => settled);
      expect(settled).toBe(true);
      expect((await detection).map((d) => d.result)).toEqual(["failed", "failed", "failed", "failed"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
