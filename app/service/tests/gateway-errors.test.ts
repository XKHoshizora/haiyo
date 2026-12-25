import { SiteRest } from "../src/models/site-rest.ts";
import { answering } from "../src/site-takeovers.ts";
import type { SiteModel } from "../src/config.ts";
import type http from "node:http";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createModelGateway, InputTooLong, ModelError, type ModelCall, type ModelErrorCode, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, CANNED_TEXT_DELTAS, cannedKeyError, cannedStream, protocolOfPath, protocolStub, STUB_MODEL, type ProtocolStub, type StubHandler } from "./helpers/models.ts";

/**
 * How the gateway fails: every upstream failure becomes a `ModelError` whose code is all that is kept (its message is a
 * fixed sentence, its only other field the upstream's HTTP status); stopping a call ends it at once and closes the
 * upstream connection.
 */

const KEY = "sk-stub-SECRET-0123456789";

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true });

function call(protocol: Protocol, over: Partial<ModelCall> = {}): ModelCall {
  return {
    protocol,
    baseUrl: stub.baseUrl,
    apiKey: KEY,
    model: STUB_MODEL,
    system: "",
    messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
    reasoning: "none",
    maxOutputTokens: 256,
    signal: new AbortController().signal,
    ...over,
  };
}

/** Runs the stream to its end: the events it gave and how it ended (null when it finished normally). */
async function run(events: AsyncIterable<ModelEvent>): Promise<{ events: ModelEvent[]; error: unknown }> {
  const seen: ModelEvent[] = [];
  try {
    for await (const e of events) seen.push(e);
    return { events: seen, error: null };
  } catch (error) {
    return { events: seen, error };
  }
}

/** The fixed sentence of a code. */
const sentence = (code: ModelErrorCode) => new ModelError(code).message;

/** Asserts `error` is the ModelError of `code` and that nothing of the key (or the upstream answer) is anywhere in it. */
function expectModelError(error: unknown, code: ModelErrorCode, upstreamStatus?: number) {
  expect(error).toBeInstanceOf(ModelError);
  const e = error as ModelError;
  expect(e.code).toBe(code);
  expect(e.message).toBe(sentence(code));
  expect(e.upstreamStatus).toBe(upstreamStatus);
  expect(e.cause).toBeUndefined();
  for (const view of [e.message, String(e), e.stack ?? "", inspect(e, { depth: 10 }), JSON.stringify(e)]) expect(view).not.toContain(KEY);
}

const respond = (status: number, body: string, type = "application/json") => (_req: unknown, res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": type });
  res.end(body);
};

describe("upstream refusals and failures become ModelError codes", () => {
  it("never takes another refusal or the words it quotes for a request to shorten the input", async () => {
    for (const body of [
      { error: { code: "content_filter", message: "Blocked quoted text: ‘prompt too long’" } },
      { error: { message: 'Validation failed: invalid field "prompt too long"' } },
      { message: "Validation failed because the prompt is too long for this field" },
      { message: '"prompt too long"' },
      { error: { message: "prompt too long is not a valid field" } },
      { error: { message: "不支持的字段：「输入内容过长」" } },
      { error: { type: "safety", message: "prompt too long" } },
      { code: "invalid_field", error: { message: "prompt too long" } },
      ...["content_filter", "policy_violation", "authentication_error", "rate_limit_exceeded", "unsupported_parameter"].map(
        (code) => ({ error: { code, message: "prompt too long" } }),
      ),
    ]) {
      stub.answer(respond(400, JSON.stringify(body)));
      const { error } = await run(gateway.stream(call("openai_chat", { resizeOnRefusal: true })));
      expectModelError(error, JSON.stringify(body).includes("content_filter") ? "content_refused" : "provider_unavailable", 400);
      expect.soft(error instanceof InputTooLong).toBe(false);
    }
  });

  it("a vendor that will not take the content says so in a code of its own, by code, type or words; what it wrote and held back is told apart", async () => {
    for (const [status, body, code] of [
      // DeepSeek: only the words tell it.
      [400, { error: { message: "Content Exists Risk", type: "invalid_request_error", param: null, code: "invalid_request_error" } }, "content_refused"],
      // Alibaba Model Studio, compatible and native, for what was sent and for what was written.
      [400, { error: { code: "data_inspection_failed", type: "data_inspection_failed", message: "Input data may contain inappropriate content." } }, "content_refused"],
      [400, { code: "DataInspectionFailed", message: "Input data may contain inappropriate content." }, "content_refused"],
      [400, { error: { code: "data_inspection_failed", message: "Output data may contain inappropriate content." } }, "answer_refused"],
      // Kimi: for either, and it does not say which.
      [400, { error: { type: "content_filter", message: "The request was rejected because it was considered high risk" } }, "content_refused"],
      // (A number alone says nothing: another vendor's may mean anything.)
      [400, { error: { code: "1301", message: "系统检测到输入或生成内容可能包含不安全或敏感内容，请您避免输入易产生敏感内容的提示语" } }, "content_refused"],
      [400, { error: { code: 1026, message: "input new_sensitive" } }, "content_refused"],
      [400, { error: { code: "1026", message: "输入内容涉敏" } }, "content_refused"],
      [400, { error: { code: 1027, message: "output new_sensitive" } }, "answer_refused"],
      [400, { error: { code: "1301", message: "invalid parameter" } }, "provider_unavailable"],
      // A relay puts the vendor's words into its own body and gives it another status.
      [500, { error: { message: "Content Exists Risk (request id: 2026)", type: "upstream_error", code: "bad_response_status_code" } }, "content_refused"],
      // Not a content refusal: the words of another one, and a page.
      [400, { error: { code: "invalid_parameter", message: "content is required" } }, "provider_unavailable"],
      [400, { error: { message: "Invalid content type: image/bmp" } }, "provider_unavailable"],
      // Words that only look like one: the status alone, and a cause of another kind that the answer names itself.
      [451, { error: { message: "blocked" } }, "provider_unavailable"],
      [403, { error: { code: "invalid_api_key", message: "Content Exists Risk: this key was reported" } }, "provider_rejected"],
      [403, { error: { message: "Content Exists Risk" } }, "provider_rejected"],
      [400, { error: { code: "context_length_exceeded", message: "Content Exists Risk … your prompt is too long" } }, "provider_unavailable"],
      [400, { error: { type: "invalid_request_error", code: "unsupported_parameter", message: "Content Exists Risk" } }, "provider_unavailable"],
      [429, { error: { code: 1026, type: "rate_limit_exceeded", message: "sensitive traffic" } }, "provider_unavailable"],
      // Quoted, not said: what comes first is another complaint.
      [400, { error: { type: "invalid_request_error", message: "Unknown field 'Content Exists Risk'" } }, "provider_unavailable"],
    ] as const) {
      const before = stub.requests.length;
      stub.answer(respond(status, JSON.stringify(body)));
      const { error } = await run(gateway.stream(call("openai_chat")));
      expectModelError(error, code, status);
      // Nothing we could leave out or lower makes the content another one: it is asked once.
      if (code !== "provider_unavailable") expect(stub.requests.length - before).toBe(1);
    }
  });

  it("an answer that is no error of the vendor's own says nothing about the content, whatever words are in it", async () => {
    for (const [status, body, type, code] of [
      [451, "", "text/plain", "provider_unavailable"],
      [451, "<html><body>Content Exists Risk</body></html>", "text/html", "provider_unavailable"],
      [400, "<html><title>Blocked</title>considered high risk</html>", "text/html", "provider_unavailable"],
      [400, JSON.stringify("<html>may contain inappropriate content</html>"), "application/json", "provider_unavailable"],
      [400, "Content Exists Risk", "text/plain", "provider_unavailable"],
      [403, "<html>This request may contain inappropriate content</html>", "text/html", "provider_rejected"],
    ] as const) {
      stub.answer(respond(status, body, type));
      expectModelError((await run(gateway.stream(call("openai_chat")))).error, code, status);
    }
  });

  it("a refusal that comes once the answer has begun is of the answer; an answer held back with nothing in it is no empty answer", async () => {
    const chunk = (delta: unknown, finish: string | null = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    const stream = (...parts: string[]) => respond(200, parts.join(""), "text/event-stream");
    const refused = `data: ${JSON.stringify({ error: { code: "data_inspection_failed", message: "data may contain inappropriate content." } })}\n\n`;
    stub.answer(stream(chunk({ role: "assistant", content: "从前" }), refused));
    expectModelError((await run(gateway.stream(call("openai_chat")))).error, "answer_refused");
    // (500: what the SDK calls an error that is the first thing in a stream answered 200.)
    stub.answer(stream(refused));
    expectModelError((await run(gateway.stream(call("openai_chat")))).error, "content_refused", 500);
    stub.answer(stream(chunk({ role: "assistant", content: "" }), chunk({}, "content_filter"), "data: [DONE]\n\n"));
    expectModelError((await run(gateway.stream(call("openai_chat")))).error, "answer_refused");
    // With words in it the answer stands as far as it goes.
    stub.answer(stream(chunk({ role: "assistant", content: "从前有座山。" }), chunk({}, "content_filter"), "data: [DONE]\n\n"));
    const kept = await run(gateway.stream(call("openai_chat")));
    expect(kept.error).toBeNull();
    expect(kept.events.at(-1)).toMatchObject({ type: "finish" });
  });

  it("recognises only positive refusals of the input, without retaining the upstream body", async () => {
    for (const [status, body, positive] of [
      [400, { error: { code: "context_length_exceeded" } }, true],
      [422, { code: "context_window_exceeded" }, true],
      [400, { error: { message: "prompt is too long" } }, true],
      [400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } }, true],
      [400, { error: { code: 400, message: "Your input exceeds the context window of this model." } }, true],
      [400, { message: "The input token count exceeds the maximum number of tokens allowed" }, true],
      [400, { error: { message: "输入内容过长" } }, true],
      [400, { error: { message: "maximum output tokens too long, context window, token limit, 上下文" } }, false],
      [400, { error: { message: "unsupported", request: { code: "context_length_exceeded" } } }, false],
      [400, { message: "x".repeat(4096) + " prompt is too long" }, false],
      [429, { code: "context_length_exceeded" }, false],
      [500, { error: { message: "prompt is too long" } }, false],
    ] as const) {
      stub.answer(respond(status, JSON.stringify(body)));
      const { error } = await run(gateway.stream(call("openai_chat", { resizeOnRefusal: true })));
      expectModelError(error, "provider_unavailable", status);
      expect(error instanceof InputTooLong).toBe(positive);
    }
  });

  it.each(PROTOCOLS)("%s: the protocol's own key error (which echoes the key) is provider_rejected, and the key is nowhere", async (protocol) => {
    const { status, body } = cannedKeyError(protocol, KEY);
    expect(body).toContain(KEY);
    stub.answer(respond(status, body));
    const { events, error } = await run(gateway.stream(call(protocol)));
    expect(events).toEqual([]);
    expectModelError(error, "provider_rejected", status);
  });

  it("401 and 403 are provider_rejected; 400, 404, 429, 500 and 503 are provider_unavailable", async () => {
    for (const [status, code] of [
      [401, "provider_rejected"],
      [403, "provider_rejected"],
      [400, "provider_unavailable"],
      [404, "provider_unavailable"],
      [429, "provider_unavailable"],
      [500, "provider_unavailable"],
      [503, "provider_unavailable"],
    ] as const) {
      stub.answer(respond(status, JSON.stringify({ error: { message: `failure echoing ${KEY}` } })));
      const { error } = await run(gateway.stream(call("openai_chat")));
      expectModelError(error, code, status);
    }
  });

  // The vendors' own pages, read 2026-12-23 (providers/probe.ts `failureOf`): some answer 402, some a 429 that only its code tells from too many calls.
  it.each([
    ["DeepSeek", "openai_chat", 402, { error: { message: "Insufficient Balance", type: "unknown_error" } }],
    ["Anthropic", "anthropic", 402, { type: "error", error: { type: "billing_error", message: "billing" } }],
    ["OpenAI", "openai_chat", 429, { error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } }],
    ["OpenAI, the newer code", "openai_responses", 429, { error: { message: "No credit", type: "insufficient_quota", code: "credit_balance_exhausted" } }],
    ["Kimi", "openai_chat", 429, { error: { message: "Account balance is insufficient", type: "exceeded_current_quota_error" } }],
    // A One API / New API relay answers with a refused key's status, in Chinese whatever the caller speaks: only its code tells.
    ["a relay, the account", "openai_chat", 403, { error: { message: "用户额度不足", type: "new_api_error", code: "insufficient_user_quota" } }],
    ["a relay, the key's own allowance", "anthropic", 403, { type: "error", error: { message: "预扣费额度失败", type: "new_api_error", code: "pre_consume_token_quota_failed" } }],
    ["a relay handing on a vendor's own code", "openai_responses", 401, { error: { message: "quota", type: "insufficient_quota" } }],
  ] as const)("%s: an account without money is provider_unpaid, and nothing of the answer is kept", async (_vendor, protocol, status, body) => {
    stub.answer(respond(status, JSON.stringify({ ...body, echo: KEY })));
    const { events, error } = await run(gateway.stream(call(protocol)));
    expect(events).toEqual([]);
    expectModelError(error, "provider_unpaid", status);
    expect(stub.requests).toHaveLength(1);
  });

  it("a 429 that says calls come too fast stays provider_unavailable", async () => {
    for (const type of ["rate_limit_error", "rate_limit_reached_error", "engine_overloaded_error"]) {
      stub.answer(respond(429, JSON.stringify({ error: { message: "slow down: insufficient_quota is another thing", type } })));
      expectModelError((await run(gateway.stream(call("openai_chat")))).error, "provider_unavailable", 429);
    }
  });

  it("a 401 or 403 that only mentions the money of another try is still a refused key", async () => {
    for (const status of [401, 403]) {
      stub.answer(respond(status, JSON.stringify({ error: { code: "invalid_api_key", message: "insufficient_user_quota", details: { previous: { code: "insufficient_user_quota" } } } })));
      expectModelError((await run(gateway.stream(call("openai_chat")))).error, "provider_rejected", status);
    }
  });

  it("each status is answered once: nothing is retried", async () => {
    stub.answer(respond(503, JSON.stringify({ error: { message: "overloaded" } })));
    await run(gateway.stream(call("anthropic")));
    expect(stub.requests).toHaveLength(1);
  });

  it("a redirect is not followed: provider_unavailable", async () => {
    stub.answer((_req, res) => {
      res.writeHead(307, { location: `${stub.baseUrl}/elsewhere` });
      res.end();
    });
    const { error } = await run(gateway.stream(call("openai_responses")));
    expectModelError(error, "provider_unavailable");
    expect(stub.requests).toHaveLength(1);
  });

  it.each(PROTOCOLS)("%s: the socket closed in the middle of the stream is provider_unavailable, after the text that arrived", async (protocol) => {
    const body = cannedStream(protocol, "text");
    const cut = body.indexOf(", world");
    expect(cut).toBeGreaterThan(0);
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Up to the end of the event before ", world": that event is lost with the socket.
      res.write(body.slice(0, body.lastIndexOf("\n\n", cut) + 2));
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const { events, error } = await run(gateway.stream(call(protocol)));
    expectModelError(error, "provider_unavailable");
    expect(events).toEqual([{ type: "text", delta: "Hello" }]);
  });

  it.each(PROTOCOLS)("%s: a stream that ends cleanly but without the protocol's completion is provider_unavailable", async (protocol) => {
    const body = cannedStream(protocol, "text");
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(body.slice(0, body.lastIndexOf("\n\n", body.indexOf(", world")) + 2));
    });
    const { events, error } = await run(gateway.stream(call(protocol)));
    expectModelError(error, "provider_unavailable");
    expect(events.filter((e) => e.type === "finish")).toEqual([]);
  });

  it.each(PROTOCOLS)("%s: an HTML page instead of an event stream is provider_unavailable (200 and 502)", async (protocol) => {
    const page = `<!doctype html><html><body><h1>Bad gateway</h1><p>key ${KEY}</p></body></html>`;
    for (const status of [200, 502]) {
      stub.answer(respond(status, page, "text/html"));
      const { events, error } = await run(gateway.stream(call(protocol)));
      expect(events.filter((e) => e.type !== "finish")).toEqual([]);
      expectModelError(error, "provider_unavailable", status === 200 ? undefined : status);
    }
  });

  it("an upstream silent for longer than the idle limit is provider_unavailable", async () => {
    const quick = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true, idleTimeoutMs: 300 });
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": nothing yet\n\n");
    });
    const started = Date.now();
    const { error } = await run(quick.stream(call("gemini")));
    expectModelError(error, "provider_unavailable");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  describe("no clock judges a call that may be thinking: silent, it is waited for while its connection lives (the owner's report: a provider that streams nothing while it thinks)", () => {
    // Scaled down: 200 ms stands for the 60 s a call that cannot be thinking may be silent, 10 s for the far ceiling.
    const IDLE = 200;
    const patient = () => createModelGateway({ calls: createSlots(64), allowInsecureLocal: true, idleTimeoutMs: IDLE, ceilingMs: 10_000 });
    /** Silent for ten idle limits, then the protocol's plain answer: after its headers (`headersFirst`), or before any. */
    const thinksSilently = (headersFirst: boolean): StubHandler => (req, res) => {
      const protocol = protocolOfPath(req.path)!;
      // Flushed: the headers are on the wire now (Node would hold them back until the first body byte), so the silence
      // that follows is after the headers, not before them.
      if (headersFirst) res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }).flushHeaders();
      setTimeout(() => {
        if (headersFirst) res.end(cannedStream(protocol, "text"));
        else answerCanned(req, res);
      }, IDLE * 10);
    };

    it.each(["openai_chat", "anthropic"] as const)("%s at a thinking level: silent after its headers for longer than the idle limit, then the answer — it arrives whole", async (protocol) => {
      stub.answer(thinksSilently(true));
      const { events, error } = await run(patient().stream(call(protocol, { reasoning: "high" })));
      expect(error).toBeNull();
      expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe(CANNED_TEXT_DELTAS.join(""));
      expect(events.at(-1)).toMatchObject({ type: "finish" });
    });

    it.each(["openai_chat", "anthropic"] as const)("%s at a thinking level: nothing at all, not even headers, for longer than the idle limit, then the answer — it arrives whole", async (protocol) => {
      stub.answer(thinksSilently(false));
      const { events, error } = await run(patient().stream(call(protocol, { reasoning: "high" })));
      expect(error).toBeNull();
      expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe(CANNED_TEXT_DELTAS.join(""));
    });

    it("a model that may think is allowed the same silence at `none` (one that thinks whatever it is asked): the answer arrives whole", async () => {
      for (const headersFirst of [true, false]) {
        stub.answer(thinksSilently(headersFirst));
        const { events, error } = await run(patient().stream(call("openai_chat", { reasoning: "none", thinks: true })));
        expect(error).toBeNull();
        expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe(CANNED_TEXT_DELTAS.join(""));
      }
    });

    it("a call that does not think keeps the idle limit: the same silence is provider_unavailable, before and after the headers", async () => {
      for (const headersFirst of [true, false]) {
        stub.answer(thinksSilently(headersFirst));
        const started = Date.now();
        expectModelError((await run(patient().stream(call("openai_chat")))).error, "provider_unavailable");
        expect(Date.now() - started).toBeLessThan(IDLE * 10);
      }
    });

    it("its connection dying while it is silent ends it at once: provider_unavailable, long before any ceiling", async () => {
      stub.answer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
        setTimeout(() => res.socket?.destroy(), IDLE * 3);
      });
      const started = Date.now();
      expectModelError((await run(patient().stream(call("anthropic", { reasoning: "none", thinks: true })))).error, "provider_unavailable");
      expect(Date.now() - started).toBeGreaterThanOrEqual(IDLE * 3 - 50);
      expect(Date.now() - started).toBeLessThan(3_000);
    });

    it("never for ever: the gateway's own backstop gives a call silent for the whole ceiling up (its caller's deadline, the same ceiling, comes first in a reply)", async () => {
      const bounded = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true, idleTimeoutMs: IDLE, ceilingMs: IDLE * 2 });
      stub.answer((_req, res) => void res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders());
      const started = Date.now();
      expectModelError((await run(bounded.stream(call("anthropic", { reasoning: "high" })))).error, "provider_unavailable");
      expect(Date.now() - started).toBeGreaterThanOrEqual(IDLE * 2 - 50);
      expect(Date.now() - started).toBeLessThan(2_500);
    });

    it("the caller's abort still cuts a silent thinking call at once: its reason is thrown, long before any ceiling", async () => {
      stub.answer(() => {}); // never answers
      const controller = new AbortController();
      const reason = new Error("the reply's time is up");
      setTimeout(() => controller.abort(reason), IDLE * 2);
      const started = Date.now();
      const { error } = await run(patient().stream(call("openai_chat", { reasoning: "high", signal: controller.signal })));
      expect(error).toBe(reason);
      expect(Date.now() - started).toBeLessThan(1_500);
    });
  });

  describe("a site model that cannot be thinking has 20 s for the first byte of its answer (on 2026-12-25 one said nothing for three minutes, and a person looked on)", () => {
    // The real limits, on a clock the test turns; the sockets are real.
    beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
    afterEach(() => void vi.useRealTimers());
    /** As models/resolve.ts makes them: a model told off by its effort, and one told so by Anthropic's own switch. */
    const LUNA = { upstreamId: "site:luna", thinks: true, thinkingSwitch: true, offByEffort: true, quickAtNone: true } as const;
    const HAIKU = { upstreamId: "site:haiku", thinks: true, quickAtNone: true } as const;
    const settle = async () => {
      for (let i = 0; i < 50; i++) await new Promise((next) => setImmediate(next));
    };
    /** A call its vendor has been given and says nothing to: what it comes to, whether it has ended, and the vendor's side. */
    async function held(made: ModelCall) {
      let res: http.ServerResponse | undefined;
      stub.answer((_req, r) => void (res = r));
      const state = { ended: false };
      const end = run(createModelGateway({ calls: createSlots(4), allowInsecureLocal: true }).stream(made)).finally(() => (state.ended = true));
      while (res === undefined) await new Promise((next) => setImmediate(next));
      return { end, res, state };
    }
    /** Lets `ms` pass, and what it brings about happen. */
    const pass = async (ms: number) => {
      await settle();
      await vi.advanceTimersByTimeAsync(ms);
      await settle();
    };
    const said = (events: ModelEvent[]) => events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
    const WHOLE = CANNED_TEXT_DELTAS.join("");

    it.each([["openai_chat", LUNA], ["openai_responses", LUNA], ["anthropic", HAIKU], ["openai_chat", { upstreamId: "site:plain", quickAtNone: true }]] as const)(
      "%s: a vendor that takes the connection and says nothing is given up on after 20 s, asked once, with nothing to pay",
      async (protocol, model) => {
        const { end, state } = await held(call(protocol, model));
        await pass(19_999);
        expect(state.ended).toBe(false);
        await pass(1);
        const { events, error } = await end;
        expectModelError(error, "provider_unavailable");
        expect([events, (error as ModelError).usage, stub.requests.length]).toEqual([[], undefined, 1]);
      },
    );

    it("one that answers at 19 s is heard whole", async () => {
      const { end, res } = await held(call("openai_chat", LUNA));
      await pass(19_000);
      answerCanned(stub.requests[0]!, res);
      const { events, error } = await end;
      expect([error, said(events)]).toEqual([null, WHOLE]);
    });

    it("headers are no answer: one that sends them and then nothing is given up on at the same 20 s", async () => {
      const { end, res, state } = await held(call("openai_chat", LUNA));
      await pass(5_000);
      res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      await pass(14_999);
      expect(state.ended).toBe(false);
      await pass(1);
      expectModelError((await end).error, "provider_unavailable");
    });

    it("once it has begun its bytes may be 60 s apart, as ever; Anthropic's, whose tool inputs come whole after a silence, longer", async () => {
      for (const [protocol, model, silence] of [["openai_chat", LUNA, 59_000], ["anthropic", HAIKU, 300_000]] as const) {
        stub.reset();
        const { end, res } = await held(call(protocol, model));
        const body = cannedStream(protocol, "text");
        const cut = body.indexOf("\n\n") + 2;
        await pass(19_000);
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(body.slice(0, cut));
        await pass(silence);
        res.end(body.slice(cut));
        const { events, error } = await end;
        expect([protocol, error, said(events)]).toEqual([protocol, null, WHOLE]);
      }
      const { end, res, state } = await held(call("openai_chat", LUNA));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": here\n\n");
      await pass(59_999);
      expect(state.ended).toBe(false);
      await pass(1);
      expectModelError((await end).error, "provider_unavailable");
    });

    it("a person's own provider has its 60 s: one that answers at 40 s is heard whole", async () => {
      const { end, res } = await held(call("openai_chat", { upstreamId: "provider:p1:openai_chat@http://home.test/v1", thinks: false }));
      await pass(40_000);
      answerCanned(stub.requests[0]!, res);
      const { events, error } = await end;
      expect([error, said(events)]).toEqual([null, WHOLE]);
    });

    it("no clock where it may be thinking: at a level, or once its upstream refused to be told off", async () => {
      const { end, res } = await held(call("openai_chat", { ...LUNA, reasoning: "low" }));
      await pass(600_000);
      answerCanned(stub.requests[0]!, res);
      expect(said((await end).events)).toBe(WHOLE);

      stub.reset();
      const waiting: http.ServerResponse[] = [];
      stub.answer((req, r) => (req.body.reasoning_effort === "none" ? respond(400, '{"error":{"message":"Unsupported value: reasoning_effort none"}}')(req, r) : void waiting.push(r)));
      const refused = run(createModelGateway({ calls: createSlots(4), allowInsecureLocal: true }).stream(call("openai_chat", LUNA)));
      while (waiting.length === 0) await new Promise((next) => setImmediate(next));
      await pass(600_000);
      answerCanned(stub.requests[1]!, waiting[0]!);
      expect(said((await refused).events)).toBe(WHOLE);
    });

    it("a long input is waited for longer: a second more for every 50 KB of the request", async () => {
      const long = { messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "长".repeat(100_000) }] }] };
      const { end, state } = await held(call("openai_chat", { ...LUNA, ...long }));
      await pass(25_999);
      expect(state.ended).toBe(false);
      await pass(1);
      expectModelError((await end).error, "provider_unavailable");

      stub.reset();
      const huge = await held(call("openai_chat", { ...LUNA, messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: "长".repeat(1_000_000) }] }] }));
      await pass(59_999);
      expect(huge.state.ended).toBe(false);
      await pass(1);
      expectModelError((await huge.end).error, "provider_unavailable");
    });

    it("after a tool has run in the reply the next round has 60 s: it is not asked again by itself", async () => {
      const steps = [{ assistant: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "t", input: {} }] }], results: [{ id: "a", name: "t", output: {} }] }];
      const { end, state } = await held(call("openai_chat", { ...LUNA, steps }));
      await pass(59_999);
      expect(state.ended).toBe(false);
      await pass(1);
      expectModelError((await end).error, "provider_unavailable");
    });

    it("a stop by the person ends it at once in every phase: before the headers, after them, and between its words", async () => {
      const first = cannedStream("openai_chat", "text").split("\n\n").slice(0, 2).join("\n\n") + "\n\n";
      for (const phase of ["silent", "headers", "words"] as const) {
        stub.reset();
        const stop = new AbortController();
        const { end, res } = await held(call("openai_chat", { ...LUNA, signal: stop.signal }));
        const closed = new Promise((gone) => res.on("close", gone));
        await pass(3_000);
        if (phase !== "silent") res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
        if (phase === "words") res.write(first);
        await settle();
        const reason = new Error("stopped by its owner");
        stop.abort(reason);
        expect([phase, (await end).error]).toEqual([phase, reason]);
        await closed;
      }
    });
  });

  it("the guard's refusal is address_not_allowed, and nothing is sent", async () => {
    const strict = createModelGateway({ calls: createSlots(64) });
    for (const baseUrl of [stub.baseUrl, "https://10.0.0.7/v1", "https://169.254.169.254/v1", "ftp://example.com/v1"]) {
      const { error } = await run(strict.stream(call("openai_chat", { baseUrl })));
      expectModelError(error, "address_not_allowed");
    }
    expect(stub.requests).toEqual([]);
  });

  it("nothing is printed, failing or not: no upstream text on the console, no SDK warning", async () => {
    const printed: string[] = [];
    const note = (...args: unknown[]) => void printed.push(args.map((a) => inspect(a)).join(" "));
    const spies = [
      vi.spyOn(console, "error").mockImplementation(note),
      vi.spyOn(console, "warn").mockImplementation(note),
      vi.spyOn(console, "log").mockImplementation(note),
      vi.spyOn(console, "info").mockImplementation(note),
      vi.spyOn(process, "emitWarning").mockImplementation(note),
    ];
    try {
      for (const protocol of PROTOCOLS) {
        const { status, body } = cannedKeyError(protocol, KEY);
        stub.answer(respond(status, body));
        expectModelError((await run(gateway.stream(call(protocol, { reasoning: "max" })))).error, "provider_rejected", status);
      }
      stub.reset();
      for (const protocol of PROTOCOLS) expect((await run(gateway.stream(call(protocol, { reasoning: "max" })))).error).toBeNull();
      // A model the SDK knows cannot switch thinking off: it drops `thinking: disabled` and warns (as process warnings).
      expect((await run(gateway.stream(call("anthropic", { model: "claude-opus-5-5", reasoning: "none" })))).error).toBeNull();
      expect(stub.requests.at(-1)!.body.thinking).toBeUndefined();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(printed).toEqual([]);
  });

  it("ModelError's message is one fixed sentence per code", () => {
    const codes: ModelErrorCode[] = ["provider_rejected", "provider_unavailable", "address_not_allowed", "thinking_exhausted"];
    const messages = codes.map(sentence);
    expect(new Set(messages).size).toBe(4);
    for (const [i, code] of codes.entries()) expect(new ModelError(code, 418).message).toBe(messages[i]);
  });
});

// --- an answer the model only thought: thinking_exhausted -----------------------------------------------------------

type SseEvent = { event?: string; data: any };
const parseSse = (body: string): SseEvent[] =>
  body
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7);
      const raw = lines.find((l) => l.startsWith("data: "))!.slice(6);
      return { ...(event ? { event } : {}), data: raw === "[DONE]" ? raw : JSON.parse(raw) };
    });
const writeSse = (events: SseEvent[]) =>
  events.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${typeof e.data === "string" ? e.data : JSON.stringify(e.data)}\n\n`).join("");

/**
 * The protocol's canned reasoning stream with no answer in it, stopped for length (the usage still reports 12
 * reasoning tokens of 19); `withReasoning: false` leaves the reasoning text out too (only the usage tells).
 */
function thoughtOnly(protocol: Protocol, { withReasoning = true } = {}): string {
  const events = parseSse(cannedStream(protocol, "reasoning"));
  switch (protocol) {
    case "openai_chat":
      return writeSse(
        events
          .filter((e) => !e.data.choices?.[0]?.delta?.content && (withReasoning || !e.data.choices?.[0]?.delta?.reasoning_content))
          .map((e) => (e.data.choices?.[0]?.finish_reason ? { data: { ...e.data, choices: [{ ...e.data.choices[0], finish_reason: "length" }] } } : e)),
      );
    case "openai_responses": {
      const answerEvent = (e: SseEvent) => e.data.item?.type === "message" || /output_text|content_part/.test(e.event ?? "");
      const reasoningEvent = (e: SseEvent) => e.data.item?.type === "reasoning" || /reasoning_summary/.test(e.event ?? "");
      return writeSse(
        events
          .filter((e) => !answerEvent(e) && (withReasoning || !reasoningEvent(e)))
          .map((e) =>
            e.event === "response.completed"
              ? {
                  event: "response.incomplete",
                  data: { ...e.data, type: "response.incomplete", response: { ...e.data.response, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
                }
              : e,
          ),
      );
    }
    case "anthropic":
      return writeSse(
        events
          .filter((e) => e.data.index !== 1 && e.event !== "ping")
          .map((e) => (e.event === "message_delta" ? { ...e, data: { ...e.data, delta: { ...e.data.delta, stop_reason: "max_tokens" } } } : e)),
      );
    case "gemini": {
      const thoughts = events.filter((e) => e.data.candidates[0].content.parts.some((p: any) => p.thought));
      const last = events.at(-1)!;
      const end = { data: { ...last.data, candidates: [{ ...last.data.candidates[0], content: { parts: [], role: "model" }, finishReason: "MAX_TOKENS" }] } };
      return writeSse([...(withReasoning ? thoughts : []), end]);
    }
  }
}
const stream = (body: string) => (_req: unknown, res: http.ServerResponse) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(body);
};

describe("an answer cut off at the output limit having only thought: thinking_exhausted", () => {
  it.each(PROTOCOLS)("%s: the reasoning came, then the error, carrying the reported usage (what the call is charged)", async (protocol) => {
    stub.answer(stream(thoughtOnly(protocol)));
    const { events, error } = await run(gateway.stream(call(protocol, { reasoning: "high" })));
    expect(events.map((e) => e.type)).toEqual(["reasoning", "reasoning"]);
    expectModelError(error, "thinking_exhausted");
    expect((error as ModelError).usage).toMatchObject({ inputTokens: 11, outputTokens: 19 });
    expect((error as ModelError).status).toBe(502);
  });

  it.each(PROTOCOLS.filter((p) => p !== "anthropic"))("%s: no reasoning text, but the usage reports reasoning tokens: thinking_exhausted too", async (protocol) => {
    stub.answer(stream(thoughtOnly(protocol, { withReasoning: false })));
    const { events, error } = await run(gateway.stream(call(protocol, { reasoning: "high" })));
    expect(events).toEqual([]);
    expectModelError(error, "thinking_exhausted");
    expect((error as ModelError).usage).toMatchObject({ inputTokens: 11, outputTokens: 19 });
  });

  it("an answer whose only text shows nothing counts as none; an unclosed <think> is reasoning", async () => {
    const chunk = (delta: object, finish: string | null = null) => ({
      data: { id: "c", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [{ index: 0, delta, finish_reason: finish }] },
    });
    const usage = { data: { id: "c", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, choices: [], usage: { prompt_tokens: 5, completion_tokens: 9 } } };
    for (const deltas of [[{ reasoning_content: "hmm" }, { content: " \n​" }], [{ content: "<think>still thinking" }]]) {
      stub.answer(stream(writeSse([...deltas.map((d) => chunk(d)), chunk({}, "length"), usage, { data: "[DONE]" }])));
      expectModelError((await run(gateway.stream(call("openai_chat")))).error, "thinking_exhausted");
    }
  });

  it("not thinking_exhausted: cut off after some answer, cut off with no reasoning at all, or a complete answer that only thought", async () => {
    // Some answer before the limit: a truncated finish (the existing rule).
    stub.answer((req, res) => answerCanned(req, res, "length"));
    expect((await run(gateway.stream(call("anthropic")))).events.at(-1)).toEqual({ type: "finish", usage: { inputTokens: 11, outputTokens: 7 }, truncated: true, toolCalls: [], assistant: expect.anything() });
    // No answer and no sign of thinking: a truncated finish with nothing said (the reply fails as unavailable).
    const nothing = parseSse(cannedStream("openai_chat", "length")).filter((e) => !e.data.choices?.[0]?.delta?.content);
    stub.answer(stream(writeSse(nothing)));
    expect((await run(gateway.stream(call("openai_chat")))).events).toEqual([{ type: "finish", usage: { inputTokens: 11, outputTokens: 7 }, truncated: true, toolCalls: [], assistant: expect.anything() }]);
    // Only thought, but not stopped for length: an ordinary finish.
    const stopped = parseSse(thoughtOnly("anthropic")).map((e) => (e.event === "message_delta" ? { ...e, data: { ...e.data, delta: { ...e.data.delta, stop_reason: "end_turn" } } } : e));
    stub.answer(stream(writeSse(stopped)));
    const { events, error } = await run(gateway.stream(call("anthropic", { reasoning: "high" })));
    expect(error).toBeNull();
    expect(events.at(-1)).toEqual({ type: "finish", usage: { inputTokens: 11, outputTokens: 19 }, truncated: false, toolCalls: [], assistant: expect.anything() });
  });
});

describe("stopping a call", () => {
  /** The stub sends the first delta of the protocol's stream and then holds the connection open, noting when it closes. */
  function holdAfterFirstDelta(protocol: Protocol) {
    const state = { closed: false, closedAt: 0 };
    const body = cannedStream(protocol, "text");
    stub.answer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(body.slice(0, body.lastIndexOf("\n\n", body.indexOf(", world")) + 2));
      res.on("close", () => {
        state.closed = true;
        state.closedAt = Date.now();
      });
    });
    return state;
  }

  const waitUntil = async (check: () => boolean, ms = 2_000) => {
    const end = Date.now() + ms;
    while (!check() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    return check();
  };

  it.each(PROTOCOLS)("%s: aborting the signal ends the iterator at once with the signal's reason and closes the upstream connection", async (protocol) => {
    const upstream = holdAfterFirstDelta(protocol);
    const controller = new AbortController();
    const seen: ModelEvent[] = [];
    let abortedAt = 0;
    let error: unknown = null;
    try {
      for await (const e of gateway.stream(call(protocol, { signal: controller.signal }))) {
        seen.push(e);
        if (seen.length === 1) {
          setTimeout(() => {
            abortedAt = Date.now();
            controller.abort();
          }, 30);
        }
      }
    } catch (e) {
      error = e;
    }
    const endedAt = Date.now();
    expect(seen).toEqual([{ type: "text", delta: "Hello" }]);
    expect(error).toBe(controller.signal.reason);
    expect(endedAt - abortedAt).toBeLessThan(500);
    expect(await waitUntil(() => upstream.closed)).toBe(true);
    expect(upstream.closedAt - abortedAt).toBeLessThan(1_000);
  });

  it("a consumer that stops reading early closes the upstream connection too", async () => {
    const upstream = holdAfterFirstDelta("anthropic");
    for await (const e of gateway.stream(call("anthropic"))) {
      expect(e).toEqual({ type: "text", delta: "Hello" });
      break;
    }
    expect(await waitUntil(() => upstream.closed)).toBe(true);
  });

  it("a signal aborted before the call starts sends nothing", async () => {
    const controller = new AbortController();
    controller.abort();
    const { events, error } = await run(gateway.stream(call("openai_chat", { signal: controller.signal })));
    expect(events).toEqual([]);
    expect(error).toBe(controller.signal.reason);
    expect(stub.requests).toEqual([]);
  });
});
it("a site model silent twice running is not asked a third time: its stand-in is", async () => {
  const a: SiteModel = {
    id: "a", label: "甲", baseUrl: stub.baseUrl, model: STUB_MODEL, apiKeyEnv: "ST_A", protocol: "openai_chat",
    contextTokens: 10000, maxOutputTokens: 256, tools: false, vision: false, pdf: false, reasoning: [],
    tier: "free", inputMicroPerToken: 1, outputMicroPerToken: 2, standIn: "b",
  };
  const base = { siteModels: [a, { ...a, id: "b", standIn: undefined }], siteKeys: { siteKey: () => KEY } };
  const siteRest = new SiteRest(base);
  const watched = siteRest.watch(createModelGateway({ calls: createSlots(4), allowInsecureLocal: true, firstByteMs: 100 }));
  const next = () => answering({ ...base, siteRest }, "a")!.id;
  stub.answer(() => {}); // takes the connection and says nothing
  const asked: string[] = [];
  for (let i = 0; i < 2; i++) {
    asked.push(next());
    expectModelError((await run(watched.stream(call("openai_chat", { upstreamId: `site:${next()}`, quickAtNone: true })))).error, "provider_unavailable");
  }
  expect([...asked, next()]).toEqual(["a", "a", "b"]);
});
it("a site's stand-in answers during Retry-After, with dates and seconds measured on the same clock", async () => {
  const a: SiteModel = {
    id: "a", label: "甲", baseUrl: stub.baseUrl, model: STUB_MODEL, apiKeyEnv: "ST_A", protocol: "openai_chat",
    contextTokens: 10000, maxOutputTokens: 256, tools: false, vision: false, pdf: false, reasoning: [],
    tier: "free", inputMicroPerToken: 1, outputMicroPerToken: 2, standIn: "b",
  };
  const b = { ...a, id: "b", standIn: undefined };
  let now = Date.UTC(2026, 0, 1);
  let key = KEY;
  const base = { siteModels: [a, b], siteKeys: { siteKey: () => key } };
  const siteRest = new SiteRest(base, () => now);
  const config = { ...base, siteRest };
  const watched = siteRest.watch(gateway);
  const ask = (id: string) => watched.stream(call("openai_chat", { upstreamId: "site:" + id }));
  const current = () => answering(config, "a")?.id;
  for (const [header, seconds] of [["45", 45], [new Date(now + 90000).toUTCString(), 45], ["1", 10], ["9999", 600], ["invalid", 60]] as const) {
    stub.answer((_req, res) => {
      res.writeHead(429, { "content-type": "application/json", "Retry-After": header });
      res.end("{}");
    });
    expect((await run(ask("a"))).error).toMatchObject({ upstreamStatus: 429 });
    now += seconds * 1000 - 1;
    expect(current()).toBe("b");
    stub.answer(answerCanned);
    expect((await run(ask(current()!))).error).toBeNull();
    now++;
    expect(current()).toBe("a");
  }
  // Out of money, by a 402 or by the code of a 429 or a 403: ten minutes at once, not the minute of a busy vendor.
  for (const [status, body] of [[402, "{}"], [429, '{"error":{"code":"insufficient_quota"}}'], [403, '{"error":{"code":"insufficient_user_quota"}}']] as const) {
    stub.answer(respond(status, body));
    await run(ask("a"));
    expect(siteRest.resting(a)?.reason).toBe("provider_unpaid");
    now += 599_999;
    expect(current()).toBe("b");
    now++;
    expect(current()).toBe("a");
  }
  stub.answer(respond(503, "{}"));
  await run(ask("a"));
  expect(current()).toBe("a");
  await run(ask("a"));
  expect(current()).toBe("b");
  stub.answer(respond(401, "{}"));
  await run(ask("b"));
  expect(current()).toBe("a");
  now += 120000;
  expect(siteRest.resting(a)).toBeUndefined();
  expect(siteRest.resting(b)?.reason).toBe("provider_rejected");
  stub.answer(answerCanned);
  for await (const event of ask("b")) {
    if (event.type === "finish") {
      expect(siteRest.resting(b)).toBeUndefined();
      break;
    }
  }
  stub.answer(respond(401, "{}"));
  await run(ask("a"));
  expect(current()).toBe("b");
  key += "2";
  expect(current()).toBe("a");
  key = KEY;
  now += 600000;
  // One 403 can be about this one request; a call that ran out of its time without a word is a failure like a 5xx.
  stub.answer(respond(403, "{}"));
  await run(ask("a"));
  expect(current()).toBe("a");
  stub.answer(() => {});
  await run(watched.stream(call("openai_chat", { upstreamId: "site:a", signal: AbortSignal.timeout(50) })));
  expect(current()).toBe("b");
  // One that somebody stopped says nothing.
  now += 120000;
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error("stopped")), 50);
  await run(watched.stream(call("openai_chat", { upstreamId: "site:a", signal: stop.signal })));
  expect(siteRest.resting(a)).toBeUndefined();
});
