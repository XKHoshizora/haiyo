import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createModelGateway, MAX_REMEMBERED_UPSTREAMS, PromptCaches, TOOLS_REFUSAL_TTL_MS, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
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

/** A relay can accept the stream before checking the request. Stop the real fixture at
 * message_start, or after the first delta, so both sides of that boundary go through the SDK. */
function brokenStream(after: "start" | "text" | "reasoning", type = "invalid_request_error") {
  const events = cannedStream("anthropic", after === "reasoning" ? "reasoning" : "text").split("\n\n");
  const last = events.findIndex((event) => event.startsWith(after === "start" ? "event: message_start" : "event: content_block_delta"));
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

  it.each([200, 502, 403])("tries the same tools once without hints when the relay turns them down before the first delta over HTTP %i", async (status) => {
    const upstreamId = "relay-" + status;
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(status, { "content-type": status === 200 ? "text/event-stream" : "application/json" });
      res.end(status === 200 ? brokenStream("start") : JSON.stringify({ error: { message: "cache_control not allowed" } }));
    });
    expect(finished(await send({ upstreamId }))).toBe(1);
    await send({ upstreamId });
    expect(counts()).toEqual([2, 0, 0]);
    expect(stub.requests.every((r) => r.body.tools?.length === 1)).toBe(true);
  });

  it.each([429, 503, 529])("asks nothing more of an upstream that is only busy (%i), and learns nothing from it", async (status) => {
    const upstreamId = "busy-" + status;
    statuses({ status });
    await expect(send({ upstreamId })).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: status });
    await send({ upstreamId });
    expect(counts()).toEqual([2, 2]);
  });

  it("reads a busy upstream inside the stream as busy too", async () => {
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(brokenStream("start", "overloaded_error"));
    });
    await expect(send()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(counts()).toEqual([2]);
  });

  it("does not call a second time an upstream the first request never reached", async () => {
    stub.answer((_req, res) => { res.socket!.destroy(); });
    await expect(send()).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(counts()).toEqual([2]);
  });

  it("once a hinted request was answered a failure is about something else, unless it names the hint", async () => {
    const upstreamId = "known";
    const asked: ModelEvent[] = [];
    await send({ upstreamId });
    stub.reset();
    statuses({ status: 500 });
    await expect(send({ upstreamId })).rejects.toMatchObject({ upstreamStatus: 500 });
    expect(counts()).toEqual([2]);
    // A relay can move the model to a channel which takes no hints. The refusal says so itself.
    stub.reset();
    statuses({ status: 400, body: "cache_control: extra inputs are not permitted" });
    expect(finished(await send({ upstreamId }, asked))).toBe(1);
    await send({ upstreamId });
    expect(counts()).toEqual([2, 0, 0]);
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
    statuses({ status: 400, body: "prompt is too long" }, { status: 400, body: "prompt is too long" });
    await expect(send({ resizeOnRefusal: true })).rejects.toMatchObject({ name: "ModelError", upstreamStatus: 400 });
    expect(counts()).toEqual([2, 0]);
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
