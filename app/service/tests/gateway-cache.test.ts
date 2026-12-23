import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createModelGateway, InputTooLong, MAX_REMEMBERED_UPSTREAMS, ModelError, PromptCaches, TOOLS_REFUSAL_TTL_MS, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, cannedStream, protocolStub, STUB_MODEL, type ProtocolStub } from "./helpers/models.ts";

/**
 * Exercise the installed adapters. A field accepted by streamText may be ignored by one, and
 * a cache hint on a whole request would move every time the answer makes another tool call.
 * Compare bytes in memory. A failure here should only ever show a count or a yes or no.
 */
let stub: ProtocolStub;
beforeAll(async () => { stub = await protocolStub(); });
afterAll(async () => { await stub.close(); });
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(16), allowInsecureLocal: true });
const turn = (role: "user" | "assistant", n: number): ModelCall["messages"][number] => ({ role, parts: [{ type: "text", text: String(n) }] });
const history = [turn("user", 1), turn("assistant", 2), turn("user", 3)];
const tools = [{ name: "t", description: "test", parameters: { type: "object", properties: {} } }];
const ID = "1".repeat(22);
const calls: ModelCall["messages"] = [
  { role: "assistant", parts: [{ type: "tool-call", id: ID, name: "t", input: {} }] },
  { role: "tool", parts: [{ type: "tool-result", id: ID, name: "t", output: {}, whenLowered: "receipt" }] },
];
const replay: ModelCall["messages"] = [turn("user", 1), ...calls, ...history.slice(1)];

async function send(over: Partial<ModelCall> = {}, events: ModelEvent[] = []) {
  for await (const event of gateway.stream({
    protocol: "anthropic", baseUrl: stub.baseUrl, apiKey: "stub", model: STUB_MODEL, reasoning: "none",
    system: "fixed\n\nnow", systemWithoutTools: "plain\n\nnow", messages: history, maxOutputTokens: 256,
    tools, cachePrefix: { system: 5, withoutTools: 5, turns: (over.messages ?? history).length - 1 }, signal: new AbortController().signal, ...over,
  })) events.push(event);
  return events;
}

const counts = () => stub.requests.map((r) => r.raw.match(/"cache_control"/g)?.length ?? 0);
const finished = (events: ModelEvent[]) => events.filter((e) => e.type === "finish" && !e.toolsRefused).length;
/** The text of every block that carries a hint, in the order of the request. */
const hinted = (i: number): string[] => {
  const found: string[] = [];
  JSON.stringify(stub.requests[i]!.body, (_key, v) => {
    if (v?.cache_control) found.push(v.text ?? v.type);
    return v;
  });
  return found;
};
/** Answers each request with the status named for it in turn, and as usual after the last. */
const statuses = (...list: Array<{ status: number; body?: string }>) => stub.answer((req, res) => {
  const now = list[stub.requests.length - 1];
  if (now === undefined) return answerCanned(req, res);
  res.writeHead(now.status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: now.body ?? "no" } }));
});

/** A relay can accept the stream before checking the request. Stop the real fixture before its first event, at message_start
 * (whose usage may say what was written to the cache), or after the first delta of text, thinking or a tool's input, so every
 * side of the vendor's start goes through the SDK. */
function brokenStream(after: "nothing" | "start" | "text" | "reasoning" | "tool", type = "invalid_request_error", written?: number) {
  let events = cannedStream("anthropic", after === "reasoning" ? "reasoning" : after === "tool" ? "tool" : "text").split("\n\n");
  if (written !== undefined) events = events.map((e) => e.replace('"usage":{"input_tokens":11,', `"usage":{"input_tokens":11,"cache_creation_input_tokens":${written},"cache_read_input_tokens":0,`));
  const last = after === "nothing" ? -1 : events.findIndex((event) => event.startsWith(after === "start" ? "event: message_start" : "event: content_block_delta"));
  const error = { type: "error", error: { type, message: "cache_control" } };
  return [...events.slice(0, last + 1), `event: error\ndata: ${JSON.stringify(error)}`, ""].join("\n\n");
}

const prefix = (protocol: Protocol, i: number) => {
  const { body } = stub.requests[i]!;
  const turns = body.messages ?? body.input ?? body.contents;
  return JSON.stringify([body.tools, body.system ?? body.systemInstruction, turns.slice(0, protocol === "anthropic" || protocol === "gemini" ? 2 : 3)]);
};

describe("the prefix a reply offers the provider", () => {
  it.each(PROTOCOLS)("keeps the same tools, system and old turns byte for byte on %s", async (protocol) => {
    await send({ protocol });
    await send({ protocol, messages: [...history, turn("assistant", 4), turn("user", 5)] });
    // The history hint itself moved. The blocks through the first question must match exactly, and the
    // old answer still has exactly its text when the hint moves on.
    if (protocol === "anthropic") {
      expect(counts()).toEqual([2, 2]);
      const [first, next] = stub.requests.map((r) => r.body);
      expect(first.system.map((p: { text: string }) => p.text).join("") === "fixed\n\nnow").toBe(true);
      expect([hinted(0), hinted(1)]).toEqual([["fixed", "2"], ["fixed", "4"]]);
      expect(first.system[0].cache_control).toEqual({ type: "ephemeral" });
      expect(next.messages[3].content.at(-1).cache_control).toEqual({ type: "ephemeral" });
      delete first.messages[1].content.at(-1).cache_control;
    } else {
      expect(stub.requests.every((r) => !/cache_control|prompt_cache|cachedContent/i.test(r.raw))).toBe(true);
    }
    expect(prefix(protocol, 0) === prefix(protocol, 1)).toBe(true);
  });

  it("leaves a first question, a room's fresh labels, the current tool round and unrelated calls outside the hints", async () => {
    await send({ messages: [turn("user", 1)] });
    await send({ cachePrefix: { system: 5, turns: 0 } });
    await send({ steps: [{ assistant: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "t", input: {} }] }], results: [{ id: "a", name: "t", output: {} }] }] });
    await send({ cachePrefix: undefined });
    await send({ tools: [] });
    expect(stub.requests.map((_, i) => hinted(i))).toEqual([["fixed"], ["fixed"], ["fixed", "2"], [], ["fixed", "2"]]);
  });

  it("ends the finished history where the conversation did, not at what one call adds after it", async () => {
    // A card that came without words is shown back to the model once. It was never posted: no later request holds it.
    await send({ messages: [...history, turn("assistant", 4), turn("user", 5)], cachePrefix: { system: 5, turns: 2 } });
    expect(hinted(0)).toEqual(["fixed", "2"]);
  });

  it("marks a picture that was the whole answer by its receipt, and nothing once that receipt joins the question", async () => {
    const messages = [turn("user", 1), ...calls, turn("user", 3)];
    await send({ messages });
    await send({ messages, tools: [] });
    expect([hinted(0), hinted(1)]).toEqual([["fixed", "tool_result"], ["fixed"]]);
  });

  it("splits the text for going without tools at its own place", async () => {
    statuses({ status: 400, body: "tools" }, { status: 400, body: "tools" });
    await send({ systemWithoutTools: "other\n\nnow", upstreamId: "own-place" });
    await send({ systemWithoutTools: "other\n\nnow", upstreamId: "own-place" });
    expect(stub.requests.map((r) => [!!r.body.tools, r.body.system[0].text])).toEqual([[true, "fixed"], [true, "fixed\n\nnow"], [false, "other\n\nnow"], [false, "other"]]);
  });
});

describe("a hint can never cost a reply, a model or a tool", () => {
  it.each([400, 422])("asks plainly before touching a replay or the tools and remembers that for this model alone (%i)", async (status) => {
    const upstreamId = "cache-" + status;
    statuses({ status, body: status === 400 ? "This model does not support system.0.cache_control" : "unknown parameter" });
    const events = await send({ upstreamId, messages: replay });
    expect(events.some((e) => e.type === "replay_lowered")).toBe(false);
    expect(finished(events)).toBe(1);
    await send({ upstreamId, messages: replay });
    await send({ upstreamId, model: "another" });
    expect(counts()).toEqual([2, 0, 0, 2]);
    expect(stub.requests.every((r) => r.body.tools?.length === 1)).toBe(true);
    expect(stub.requests[1]!.raw === stub.requests[2]!.raw).toBe(true);
  });

  it.each(["with or without tools", "only with tools"])("keeps the model and its tools when a relay refuses two system blocks %s", async (condition) => {
    const onlyWithTools = condition === "only with tools";
    const upstreamId = "blocks-" + onlyWithTools;
    stub.answer((req, res) => {
      if (req.body.system.length === 1 || (onlyWithTools && !req.body.tools)) return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "This model does not support multiple system blocks" + (onlyWithTools ? " with tools" : "") } }));
    });
    // The second reply must still offer the tools. Compare both requests with the one
    // this caller would have made without a cache prefix, down to the system whitespace.
    for (let i = 0; i < 2; i++) expect(finished(await send({ upstreamId }))).toBe(1);
    await send({ cachePrefix: undefined });
    expect(stub.requests.map((r) => r.body.system.length)).toEqual([2, 1, 1, 1]);
    expect(stub.requests.slice(1).every((r) => r.raw === stub.requests[3]!.raw)).toBe(true);
  });

  it.each([200, 502, 403])("tries the same tools once without hints when the relay turns them down before the vendor began, over HTTP %i", async (status) => {
    const upstreamId = "relay-" + status;
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
      res.end(status === 200 ? brokenStream("nothing") : JSON.stringify({ error: { message: "cache_control not allowed" } }));
    });
    expect(finished(await send({ upstreamId }))).toBe(1);
    await send({ upstreamId });
    expect(counts()).toEqual([2, 0, 0]);
    expect(stub.requests.every((r) => r.body.tools?.length === 1)).toBe(true);
  });

  it("an account without money is asked once: that is no refusal of the hints", async () => {
    stub.answer((_req, res) => void res.writeHead(402, { "content-type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "billing_error", message: "billing" } })));
    expect(await send().catch((err: unknown) => err)).toMatchObject({ code: "provider_unpaid" });
    expect(stub.requests).toHaveLength(1);
  });

  it.each([408, 429, 503, 529])("asks nothing more of an upstream that is only busy or slow (%i), and learns nothing from it", async (status) => {
    const upstreamId = "busy-" + status;
    statuses({ status });
    await expect(send({ upstreamId })).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: status });
    await send({ upstreamId });
    expect(counts()).toEqual([2, 2]);
  });

  it("reads a busy upstream inside the stream as busy too", async () => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(brokenStream("nothing", "overloaded_error"));
    });
    await expect(send()).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: 529 });
    expect(counts()).toEqual([2]);
  });

  it.each([500, 502])("costs no second request when a route that never took hints fails %i without a word of caching, however often", async (status) => {
    // The service tries a reply again by itself after a 5xx. Were each of those tries two requests, an outage would double the load.
    const upstreamId = "cold-" + status;
    statuses({ status, body: "upstream error" }, { status, body: "upstream error" });
    for (let i = 0; i < 2; i++) await expect(send({ upstreamId })).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: status });
    expect(finished(await send({ upstreamId }))).toBe(1);
    expect(counts()).toEqual([2, 2, 2]);
  });

  it("never asks again without hints when the key itself was refused", async () => {
    statuses({ status: 401, body: "invalid x-api-key" });
    await expect(send({ upstreamId: "key" })).rejects.toMatchObject({ code: "provider_rejected", upstreamStatus: 401 });
    expect(counts()).toEqual([2]);
  });

  it("turns the hints off at once for a failure that speaks of caching, so a repeated one costs one request more, never twice as many", async () => {
    const upstreamId = "cold-cache-500";
    statuses(...Array.from({ length: 3 }, () => ({ status: 500, body: "prompt caching is unavailable" })));
    for (let i = 0; i < 2; i++) await expect(send({ upstreamId })).rejects.toMatchObject({ upstreamStatus: 500 });
    expect(counts()).toEqual([2, 0, 0]);
  });

  it("does not call a second time an upstream the first request never reached", async () => {
    stub.answer((_req, res) => { res.socket!.destroy(); });
    await expect(send()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(counts()).toEqual([2]);
  });

  it.each([
    [500, "cache-control: no-store"],
    [502, "prompt caching backend error"],
    [400, "messages.1: unexpected field"],
  ])("never blames the hints for a failure on a route that has answered them (%i)", async (status, body) => {
    const upstreamId = "known-" + status;
    await send({ upstreamId });
    stub.reset();
    statuses({ status, body });
    await expect(send({ upstreamId })).rejects.toMatchObject({ upstreamStatus: status });
    expect(finished(await send({ upstreamId }))).toBe(1);
    expect(counts()).toEqual([2, 2]);
  });

  it("takes a refusal that speaks of caching for the hints', never the model's, even on a route that took them before", async () => {
    // The system text alone was taken; the history's hint is not. The model itself answers the same question without any.
    const upstreamId = "history-hint";
    await send({ upstreamId, messages: [turn("user", 1)] });
    stub.reset();
    stub.answer((req, res) => {
      if (!req.raw.includes('"cache_control"')) return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "This model does not support caching assistant messages." } }));
    });
    expect(finished(await send({ upstreamId }))).toBe(1);
    expect(finished(await send({ upstreamId }))).toBe(1);
    expect(counts()).toEqual([2, 0, 0]);
  });

  it.each(["start", "tool", "reasoning", "text"] as const)("never asks again once the vendor has begun (%s); the failure carries what that attempt reported only when text or thinking had come", async (after) => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(brokenStream(after, "invalid_request_error", 1234));
    });
    const told: unknown[] = [];
    const failed = await send({ upstreamId: "begun-" + after, onBegun: (usage) => told.push(usage) }).catch((err: unknown) => err);
    const reported = { inputTokens: 11 + 1234, outputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 1234 };
    expect(told).toEqual([reported]);
    expect(failed).toMatchObject({ code: "provider_unavailable", usage: after === "start" || after === "tool" ? undefined : reported });
    expect(counts()).toEqual([2]);
    // A deployment that caches nothing reports a failure as it always did.
    expect(await send({ cachePrefix: undefined }).catch((err: unknown) => err)).toMatchObject({ code: "provider_unavailable", usage: undefined });
  });

  it("tells what the vendor said as it began, so that a call stopped before its finish is not unreported; a relay's 0 is no report", async () => {
    const told: unknown[] = [];
    const stoppedAfter = async (input: number) => {
      const stop = new AbortController();
      stub.answer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const start = cannedStream("anthropic", "text").split("\n\n")[0]!;
        res.write(start.replace('"input_tokens":11,', `"input_tokens":${input},"cache_creation_input_tokens":${input * 2},"cache_read_input_tokens":${input * 3},`) + "\n\n");
      });
      // Told, or (nothing to tell) after a moment: the stream stays open either way until it is stopped.
      setTimeout(() => stop.abort(new Error("stopped")), 300);
      await expect(send({ upstreamId: "stopped", signal: stop.signal, onBegun: (usage) => told.push(usage) })).rejects.toThrow("stopped");
    };
    await stoppedAfter(10);
    // 10 of its own, 20 written to the cache and 30 read from it.
    expect(told).toEqual([{ inputTokens: 60, outputTokens: 1, cachedInputTokens: 30, cacheWriteTokens: 20 }]);
    await stoppedAfter(0);
    expect(told).toHaveLength(1);
  });

  it("keeps the hints on while another refused field is left out or a replay is lowered", async () => {
    const upstreamId = "other-field";
    await send({ upstreamId });
    stub.reset();
    stub.answer((req, res) => {
      if (!req.raw.includes('"tool_use"')) return answerCanned(req, res);
      res.writeHead(400);
      res.end("unknown tool_use id");
    });
    const events = await send({ upstreamId, messages: replay });
    expect(events.filter((e) => e.type === "replay_lowered").length).toBe(1);
    expect([counts(), hinted(1)]).toEqual([[2, 2], ["fixed", "2"]]);
  });

  it.each(["text", "reasoning"] as const)("never starts the answer over after a %s delta even if the stream then refuses the hints", async (after) => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(brokenStream(after));
    });
    const events: ModelEvent[] = [];
    await expect(send({}, events)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(events.map((e) => e.type)).toEqual([after]);
    expect(counts()).toEqual([2]);
  });

  it("takes even a structured model refusal only from the request without hints", async () => {
    stub.answer((_req, res) => {
      res.writeHead(stub.requests.length === 1 ? 400 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "model_not_supported" } }));
    });
    await expect(send()).rejects.toMatchObject({ code: "model_refused", upstreamStatus: 404 });
    expect(counts()).toEqual([2, 0]);
  });

  it("takes a request that is too long for the model only from the one without hints", async () => {
    // Only the plain request may ask the reply to shrink its window: what the worker does next differs from any other failure's.
    statuses({ status: 400, body: "prompt is too long" }, { status: 400, body: "prompt is too long" });
    const failed = await send({ resizeOnRefusal: true }).catch((err: unknown) => err);
    expect([failed instanceof InputTooLong, (failed as ModelError).upstreamStatus]).toEqual([true, 400]);
    expect(counts()).toEqual([2, 0]);
    // A route that has answered hints is never asked twice, and the hinted request's refusal is the same signal.
    stub.reset();
    stub.answer((req, res) => {
      if (stub.requests.length === 1) return answerCanned(req, res);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "prompt is too long" } }));
    });
    await send({ upstreamId: "long" });
    expect(await send({ upstreamId: "long", resizeOnRefusal: true }).catch((err: unknown) => err)).toBeInstanceOf(InputTooLong);
    expect(counts()).toEqual([2, 2]);
  });

  it("gives a refused level and a refused tool their own remedies after the plain request, and blames the hints for neither", async () => {
    for (const [field, words] of [["effort", "output_config.effort is not supported"], ["tools", "tools"]] as const) {
      stub.reset();
      statuses({ status: 400, body: words }, { status: 400, body: words });
      const over: Partial<ModelCall> = { upstreamId: "twice-" + field, reasoning: "low" };
      const events = await send(over);
      expect(events.some((e) => e.type === "finish" && e.toolsRefused)).toBe(field === "tools");
      await send(over);
      // Nothing showed the hints to be at fault, so the next reply offers them again.
      expect(counts()).toEqual([2, 0, 0, 2]);
    }
  });

  it("says once, on the first request, whether the tools are sent", async () => {
    statuses({ status: 400 });
    const opened: boolean[] = [];
    for await (const _ of gateway.stream({
      protocol: "anthropic", baseUrl: stub.baseUrl, apiKey: "stub", model: STUB_MODEL, reasoning: "none", system: "fixed\n\nnow", messages: history,
      maxOutputTokens: 256, tools, cachePrefix: { system: 5, turns: 2 }, signal: new AbortController().signal,
    }, (sent) => { opened.push(sent); }));
    expect([counts(), opened]).toEqual([[2, 0], [true]]);
  });
});

describe("what this process remembers of each model's hints", () => {
  it("offers them again some hours after a refusal, never forgets an acceptance for it, and holds a bounded number", () => {
    let now = 0;
    const known = new PromptCaches(() => now);
    known.learned("a", false);
    known.learned("b", true);
    expect([known.refuses("a"), known.takes("a"), known.refuses("b"), known.takes("b"), known.refuses(undefined), known.takes("c")]).toEqual([true, false, false, true, false, false]);
    now = TOOLS_REFUSAL_TTL_MS;
    expect([known.refuses("a"), known.takes("b")]).toEqual([false, true]);
    for (let i = 0; i < MAX_REMEMBERED_UPSTREAMS; i++) known.learned("n" + i, true);
    expect([known.takes("b"), known.takes("n0")]).toEqual([false, true]);
    known.learned(undefined, true);
    expect(known.takes("n0")).toBe(true);
  });
});
