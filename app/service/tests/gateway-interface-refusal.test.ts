import type http from "node:http";
import { inspect } from "node:util";
import { APICallError } from "ai";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createModelGateway, interfaceRefusal, ModelError, passingFailure, type ModelCall, type ModelEvent, type ToolSpec } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, protocolStub, type ProtocolStub, type StubRequest } from "./helpers/models.ts";

/**
 * Design 2026-12-04-provider-endpoints §7: an upstream that will not serve the model on the interface it was called through
 * (`interfaceRefusal`) is `model_refused`, classified before anything is retried — no replay lowering, no field drop — and
 * so made in exactly one request. Everything else fails as it always did.
 */

const KEY = "sk-stub-REFUSAL-0123456789";
const GPT = "gpt-6-sol";
const VISION = "qwen-vision-max-2026";

/** The two bodies measured on the owner's gateway, 2026-12-04 (both HTTP 400). */
const measuredAnthropic = (model: string) =>
  JSON.stringify({ error: { message: `channel does not support native Anthropic Messages API for model ${model}`, type: "model_not_supported" }, type: "error" });
const measuredResponses = (model: string) =>
  JSON.stringify({ error: { message: `channel does not support the Responses API for model ${model}`, type: "model_not_supported", code: "2020" } });

/** An upstream's error, as the SDK hands it over. */
const apiError = (statusCode: number, responseBody: string) =>
  new APICallError({ message: "upstream error", url: "https://relay.example/v1/messages", requestBodyValues: {}, statusCode, responseBody });

const json = (v: unknown) => JSON.stringify(v);

describe("interfaceRefusal: structured codes first", () => {
  it.each([
    ["error.code model_not_supported", 400, json({ error: { code: "model_not_supported", message: "x" } })],
    ["error.code model_not_found (404)", 404, json({ error: { code: "model_not_found", message: "The model does not exist" } })],
    ["top-level code unsupported_model", 400, json({ code: "unsupported_model", message: "x" })],
    ["error.code model_not_available (403 is not, 409 is)", 409, json({ error: { code: "model_not_available", message: "x" } })],
    ["Anthropic not_found_error naming the model", 404, json({ type: "error", error: { type: "not_found_error", message: `model: ${GPT}` } })],
    ["the measured Anthropic body", 400, measuredAnthropic(GPT)],
    ["the measured Responses body (code 2020, type model_not_supported)", 400, measuredResponses("claude-sonnet-5-5")],
  ])("%s → refused", (_name, status, body) => {
    expect(interfaceRefusal(apiError(status, body), GPT)).toBe(true);
  });

  it.each([
    ["a structured code that is not one of the four, though its text would match", 400, json({ error: { code: "invalid_value", message: "model gpt-6-sol is not supported" } })],
    ["Anthropic not_found_error that names no model", 404, json({ type: "error", error: { type: "not_found_error", message: "Not found" } })],
    ["401 with a refusal code", 401, json({ error: { code: "model_not_supported" } })],
    ["403 with a refusal code", 403, json({ error: { code: "model_not_supported" } })],
    ["408 with a refusal code", 408, json({ error: { code: "model_not_supported" } })],
    ["429 with a refusal code", 429, json({ error: { code: "model_not_supported" } })],
    ["500 with a refusal code", 500, json({ error: { code: "model_not_supported" } })],
    ["503 'no channel'", 503, json({ error: { message: "当前分组 default 下对于模型 gpt-6-sol 无可用渠道" } })],
  ])("%s → not", (_name, status, body) => {
    expect(interfaceRefusal(apiError(status, body), GPT)).toBe(false);
  });
});

describe("interfaceRefusal: text only when the body has no code", () => {
  it.each([
    ["English, 400", 400, json({ error: { message: `The model ${GPT} is not supported on this endpoint`, type: "invalid_request_error", code: null } })],
    ["Chinese, 400", 400, json({ error: { message: `该接口不支持模型 ${GPT}` } })],
    ["无可用渠道, 400", 400, json({ error: { message: `当前分组下对于模型 ${GPT} 无可用渠道` } })],
    ["does not exist, 404", 404, json({ error: { message: `The model \`${GPT}\` does not exist` } })],
    ["422", 422, json({ message: `model ${GPT} not available` })],
    ["a plain text body", 400, `model ${GPT} not found`],
  ])("%s → refused", (_name, status, body) => {
    expect(interfaceRefusal(apiError(status, body), GPT)).toBe(true);
  });

  it("a model whose name holds a media word (`*-vision-*`) is still refused: its id is taken out before the media test", () => {
    expect(interfaceRefusal(apiError(400, measuredAnthropic(VISION)), VISION)).toBe(true);
    expect(interfaceRefusal(apiError(400, json({ error: { message: `model ${VISION} is not supported` } })), VISION)).toBe(true);
  });

  it.each([
    ["does not support image input", 400, json({ error: { message: "This model does not support image input" } })],
    ["PDFs", 400, json({ error: { message: "模型不支持 PDF 文件" } })],
    ["too long", 400, json({ error: { message: "This model's maximum context length is 8192 tokens; your messages are too long" } })],
    ["an HTML 404", 404, "<html><head><title>404 Not Found</title></head><body><center><h1>404 Not Found</h1></center><hr><center>nginx</center></body></html>"],
    ["a 500 whose text matches", 500, json({ error: { message: `model ${GPT} is not supported` } })],
    ["a 409 whose text matches (text only on 400, 404, 422)", 409, json({ error: { message: `model ${GPT} is not supported` } })],
    ["a 400 that says nothing of the model", 400, json({ error: { message: "bad request" } })],
    ["the model id alone is what matched", 400, json({ error: { message: "model-not-found-v2 failed" } })],
  ])("%s → not", (_name, status, body) => {
    expect(interfaceRefusal(apiError(status, body), _name === "the model id alone is what matched" ? "model-not-found-v2" : GPT)).toBe(false);
  });

  it("looks through causes; anything that is not an upstream status is not", () => {
    expect(interfaceRefusal(new Error("wrapped", { cause: apiError(400, measuredAnthropic(GPT)) }), GPT)).toBe(true);
    expect(interfaceRefusal(new Error("network"), GPT)).toBe(false);
    expect(interfaceRefusal(undefined, GPT)).toBe(false);
  });
});

describe("model_refused", () => {
  it("is a ModelError of its own: a fixed sentence, the status kept, not passing", () => {
    const e = new ModelError("model_refused", 400);
    expect(e.code).toBe("model_refused");
    expect(e.upstreamStatus).toBe(400);
    expect(e.status).toBe(502);
    expect(e.message).not.toMatch(/later|稍后/i);
    expect(passingFailure("model_refused", 400)).toBe(false);
  });
});

// ——— through the gateway, against a local stub of each protocol ———

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true });

const WEB: ToolSpec = {
  name: "search_web",
  description: "上网搜索。",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};
const ID = "0123456789abcdef012345";
/** A conversation whose earlier reply searched once: a replay, sent in the protocol's own form when the tools are sent. */
const REPLAYED: ModelCall["messages"] = [
  { role: "user", parts: [{ type: "text", text: "北京今天天气？" }] },
  { role: "assistant", parts: [{ type: "text", text: "我查一下。" }, { type: "tool-call", id: ID, name: "search_web", input: { query: "北京 天气" } }] },
  { role: "tool", parts: [{ type: "tool-result", id: ID, name: "search_web", output: { note: "当时给你看过。" } }] },
  { role: "assistant", parts: [{ type: "text", text: "今天晴。" }] },
  { role: "user", parts: [{ type: "text", text: "那明天呢？" }] },
];

function call(protocol: Protocol, over: Partial<ModelCall> = {}): ModelCall {
  return {
    protocol,
    baseUrl: stub.baseUrl,
    apiKey: KEY,
    model: GPT,
    system: "你是小助手。",
    systemWithoutTools: "你是小助手。你没有工具。",
    messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
    reasoning: "none",
    maxOutputTokens: 256,
    signal: new AbortController().signal,
    ...over,
  };
}

async function run(events: AsyncIterable<ModelEvent>): Promise<{ events: ModelEvent[]; error: unknown }> {
  const seen: ModelEvent[] = [];
  try {
    for await (const e of events) seen.push(e);
    return { events: seen, error: null };
  } catch (error) {
    return { events: seen, error };
  }
}

/** Always `status` with `body`. */
const always = (status: number, body: string, type = "application/json") => (_req: StubRequest, res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": type });
  res.end(body);
};

/** `status` with `body` to the first request, then the canned answer. */
const first = (status: number, body: string) => {
  let n = 0;
  return (req: StubRequest, res: http.ServerResponse) => {
    if (n++ > 0) return answerCanned(req, res);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  };
};

function expectRefused(error: unknown, status: number) {
  expect(error).toBeInstanceOf(ModelError);
  const e = error as ModelError;
  expect(e.code).toBe("model_refused");
  expect(e.upstreamStatus).toBe(status);
  expect(e.cause).toBeUndefined();
  for (const view of [e.message, String(e), e.stack ?? "", inspect(e, { depth: 10 }), JSON.stringify(e)]) {
    expect(view).not.toContain(KEY);
    expect(view).not.toContain("channel does not support");
  }
}

describe.each(PROTOCOLS)("%s: a refusal is thrown at once", (protocol) => {
  it("the measured body: model_refused after exactly one request", async () => {
    stub.answer(always(400, measuredAnthropic(GPT)));
    const { events, error } = await run(gateway.stream(call(protocol)));
    expect(events).toEqual([]);
    expectRefused(error, 400);
    expect(stub.requests).toHaveLength(1);
  });

  it("with tools sent: one request, the tools not dropped, nothing remembered", async () => {
    const upstreamId = `provider:refusal-tools-${protocol}@${stub.baseUrl}`;
    stub.answer(always(400, measuredResponses(GPT)));
    const { error } = await run(gateway.stream(call(protocol, { tools: [WEB], upstreamId })));
    expectRefused(error, 400);
    expect(stub.requests).toHaveLength(1);
    // The next call of that upstream still sends the tools.
    stub.reset();
    stub.answer(answerCanned);
    const { events } = await run(gateway.stream(call(protocol, { tools: [WEB], upstreamId })));
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(events.at(-1)).not.toHaveProperty("toolsRefused");
  });

  it("with a replay in history and the tools sent: one request, no replay_lowered", async () => {
    stub.answer(always(400, measuredAnthropic(GPT)));
    const { events, error } = await run(gateway.stream(call(protocol, { tools: [WEB], messages: REPLAYED })));
    expect(events.filter((e) => e.type === "replay_lowered")).toEqual([]);
    expectRefused(error, 400);
    expect(stub.requests).toHaveLength(1);
  });

  it("with a later round (steps) and the tools sent: one request", async () => {
    stub.answer(always(404, json({ error: { code: "model_not_found", message: "no such model" } })));
    const { error } = await run(gateway.stream(call(protocol, { tools: [WEB], steps: [{ assistant: [{ role: "assistant", content: [{ type: "text", text: "嗯" }] }], results: [] }] })));
    expectRefused(error, 404);
    expect(stub.requests).toHaveLength(1);
  });

  it("a model named *-vision-* refused is model_refused", async () => {
    stub.answer(always(400, measuredAnthropic(VISION)));
    const { error } = await run(gateway.stream(call(protocol, { model: VISION })));
    expectRefused(error, 400);
  });
});

describe("not a refusal: failing as before", () => {
  it.each([
    ["does not support image input", 400, json({ error: { message: "This model does not support image input" } }), "application/json"],
    ["too long", 400, json({ error: { message: "This model's maximum context length is 8192 tokens" } }), "application/json"],
    ["an HTML 404", 404, "<html><head><title>404 Not Found</title></head><body>nginx</body></html>", "text/html"],
    ["a 500", 500, json({ error: { code: "model_not_supported", message: `model ${GPT} is not supported` } }), "application/json"],
  ])("%s → provider_unavailable", async (_name, status, body, type) => {
    stub.answer(always(status, body, type));
    const { error } = await run(gateway.stream(call("openai_chat")));
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).code).toBe("provider_unavailable");
    expect((error as ModelError).upstreamStatus).toBe(status);
  });

  it("a replay refused for another reason is still lowered once, as before", async () => {
    stub.answer(first(400, json({ error: { message: "messages.2: tool_calls are not allowed here (tools)", type: "invalid_request_error" } })));
    const { events } = await run(gateway.stream(call("anthropic", { tools: [WEB], messages: REPLAYED })));
    expect(events.filter((e) => e.type === "replay_lowered")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(stub.requests).toHaveLength(2);
  });

  it("a body that names a field the request sent keeps today's handling: 'this model does not support tools' drops the tools", async () => {
    stub.answer(first(400, json({ error: { message: "This model does not support tools" } })));
    const { events } = await run(gateway.stream(call("openai_chat", { tools: [WEB], upstreamId: `site:refusal-names-tools` })));
    expect(events.at(-1)).toMatchObject({ type: "finish", toolsRefused: true });
    expect(stub.requests).toHaveLength(2);
  });

  it("… and when the request without the tools gets the same words, that 400 is the call's provider_unavailable, as before", async () => {
    stub.answer(always(400, json({ error: { message: "This model does not support tools.", type: "invalid_request_error", param: "tools", code: null } })));
    const { error } = await run(gateway.stream(call("openai_chat", { tools: [WEB], upstreamId: `site:refusal-names-tools-twice` })));
    expect(error).toMatchObject({ code: "provider_unavailable", upstreamStatus: 400 });
    expect(stub.requests).toHaveLength(2);
  });

  it("… and 'model does not support thinking' drops the thinking switch", async () => {
    stub.answer(first(400, json({ error: { message: "model does not support thinking" } })));
    const { events } = await run(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId: `site:refusal-names-thinking` })));
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(stub.requests).toHaveLength(2);
    expect(JSON.parse(stub.requests[1]!.raw)).not.toHaveProperty("thinking");
  });
});

// ——— fix round 1 (review prov-T2-review-codex) ———

describe("one classifier: a field is excepted only by words that reject it", () => {
  const notHere = json({ error: { message: `Model ${GPT} was not found on this interface. Tools are available on Chat` } });

  it("a refusal that merely mentions tools is a refusal, by interfaceRefusal and by the gateway alike: one request", async () => {
    expect(interfaceRefusal(apiError(400, notHere), GPT)).toBe(true);
    stub.answer(always(400, notHere));
    const { events, error } = await run(gateway.stream(call("anthropic", { tools: [WEB], messages: REPLAYED })));
    expect(events.filter((e) => e.type === "replay_lowered")).toEqual([]);
    expectRefused(error, 400);
    expect(stub.requests).toHaveLength(1);
  });

  it.each([
    ["This model does not support tools"],
    ["tool_choice is not supported for this model"],
    ["model does not support thinking"],
  ])("'%s' rejects a field: interfaceRefusal says no, as the gateway does", (message) => {
    expect(interfaceRefusal(apiError(400, json({ error: { message } })), GPT)).toBe(false);
  });
});

describe("explicit codes are honoured; the measured exceptions stay narrow", () => {
  it.each([
    ["type model_not_supported beside code unsupported_parameter", 400, json({ error: { type: "model_not_supported", code: "unsupported_parameter", message: "x" } })],
    ["type model_not_supported beside a code other than the measured 2020", 400, json({ error: { type: "model_not_supported", code: "2021", message: "x" } })],
    ["Anthropic not_found_error without the model: prefix, though its words match", 404, json({ type: "error", error: { type: "not_found_error", message: "Model configuration not found" } })],
  ])("%s → not", (_name, status, body) => {
    expect(interfaceRefusal(apiError(status, body), GPT)).toBe(false);
  });
});

describe("only the occurrence naming the model is taken out", () => {
  it("alias `m`: 'model m not found' is a refusal", () => {
    expect(interfaceRefusal(apiError(404, json({ error: { message: "model m not found" } })), "m")).toBe(true);
  });

  it("alias `vision`: 'Model vision does not support vision input' is a media limit, not a refusal", () => {
    expect(interfaceRefusal(apiError(400, json({ error: { message: "Model vision does not support vision input" } })), "vision")).toBe(false);
  });

  it("an id inside a path or quotes is taken out (`models/…`, `\"…\"`)", () => {
    expect(interfaceRefusal(apiError(404, json({ error: { message: `models/${VISION} is not found for this model API` } })), VISION)).toBe(true);
    expect(interfaceRefusal(apiError(404, json({ error: { message: `The model "${VISION}" does not exist` } })), VISION)).toBe(true);
  });
});

// ——— pass 2 (re-review prov-T2-rereview-codex, "Additional regressions") ———

describe("a field listed on its own line is still rejected by the words before it", () => {
  const listed = (field: string) => json({ error: { message: `Unsupported parameters for this model:\n- ${field}` } });

  it("tools: not a refusal; the retry without the tools succeeds", async () => {
    expect(interfaceRefusal(apiError(400, listed("tools")), GPT)).toBe(false);
    stub.answer(first(400, listed("tools")));
    const { events } = await run(gateway.stream(call("openai_chat", { tools: [WEB], upstreamId: "site:refusal-listed-tools" })));
    expect(events.at(-1)).toMatchObject({ type: "finish", toolsRefused: true });
    expect(stub.requests).toHaveLength(2);
  });

  it("thinking: not a refusal; the retry without the thinking switch succeeds", async () => {
    expect(interfaceRefusal(apiError(400, listed("thinking")), GPT)).toBe(false);
    stub.answer(first(400, listed("thinking")));
    const { events } = await run(gateway.stream(call("openai_chat", { thinkingSwitch: true, upstreamId: "site:refusal-listed-thinking" })));
    expect(events.at(-1)).toMatchObject({ type: "finish" });
    expect(stub.requests).toHaveLength(2);
    expect(JSON.parse(stub.requests[1]!.raw)).not.toHaveProperty("thinking");
  });
});

describe("an id written against CJK characters is taken out", () => {
  it.each([
    ["no spaces", `模型${VISION}不存在`],
    ["spaced", `模型 ${VISION} 不存在`],
  ])("%s: model_refused after one request, with a replay", async (_name, message) => {
    const body = json({ error: { message } });
    expect(interfaceRefusal(apiError(404, body), VISION)).toBe(true);
    stub.answer(always(404, body));
    const { events, error } = await run(gateway.stream(call("anthropic", { model: VISION, tools: [WEB], messages: REPLAYED })));
    expect(events.filter((e) => e.type === "replay_lowered")).toEqual([]);
    expect((error as ModelError).code).toBe("model_refused");
    expect(stub.requests).toHaveLength(1);
  });
});

describe("the whole message is read", () => {
  it("a media word after the first 4096 characters still excludes", () => {
    const message = `model ${GPT} is not supported ${"x".repeat(5000)} for image input`;
    expect(interfaceRefusal(apiError(400, json({ error: { message } })), GPT)).toBe(false);
  });
});

describe("a body that is a JSON string is its own text", () => {
  const body = json(`model ${GPT} not found`);

  it("interfaceRefusal reads it", () => {
    expect(interfaceRefusal(apiError(400, body), GPT)).toBe(true);
  });

  it("with a replay: model_refused after one request", async () => {
    stub.answer(always(400, body));
    const { events, error } = await run(gateway.stream(call("anthropic", { tools: [WEB], messages: REPLAYED })));
    expect(events.filter((e) => e.type === "replay_lowered")).toEqual([]);
    expect((error as ModelError).code).toBe("model_refused");
    expect(stub.requests).toHaveLength(1);
  });
});

describe("parked findings of the T2 re-review (night of 12-08)", () => {
  it("B5: an HTML page is not read for words, also when the body is that page as a JSON string", () => {
    const page = "<html><head><title>Model not found</title></head><body><h1>404</h1></body></html>";
    expect(interfaceRefusal(apiError(404, page), GPT)).toBe(false);
    expect(interfaceRefusal(apiError(404, json(page)), GPT)).toBe(false);
    expect(interfaceRefusal(apiError(404, json(`  \n${page}`)), GPT)).toBe(false);
  });

  it("the length and HTML cases are not refusals even with otherwise-matching refusal words; a structured refusal code wins though its message names tools", () => {
    expect(interfaceRefusal(apiError(400, json({ error: { message: `model ${GPT} is not supported: maximum context length is 8192 tokens` } })), GPT)).toBe(false);
    expect(interfaceRefusal(apiError(404, `<html><body>model ${GPT} is not supported</body></html>`), GPT)).toBe(false);
    expect(interfaceRefusal(apiError(400, json({ error: { code: "model_not_supported", message: "tools are not supported for this model" } })), GPT)).toBe(true);
  });
});
