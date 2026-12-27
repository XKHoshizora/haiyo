import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Protocol } from "../src/config.ts";
import { createModelGateway, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, CANNED_TEXT, protocolStub, type ProtocolStub } from "./helpers/models.ts";

/**
 * The system's last words in a call (`asSystem`: what an Agent of a group is told when it is its turn) go to Claude Haiku as a system turn
 * of their own; to any other model, and where a request with one fails, under their label in the person's turn.
 */
const LABELLED = "〔M 系统〕轮到你说了。", WORDS = "轮到你说了。", SAID = "〔M 小周〕去哪儿？";
const HAIKU = "claude-haiku-5-5";

let stub: ProtocolStub;
beforeAll(async () => { stub = await protocolStub(); });
afterAll(async () => { await stub.close(); });
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(8), allowInsecureLocal: true });
const clock = { name: "clock", description: "The time.", parameters: { type: "object", properties: {} } };
const closing = { type: "text", text: LABELLED, asSystem: WORDS } as const;
const call = (over: Partial<ModelCall> = {}): ModelCall => ({
  protocol: "anthropic", baseUrl: stub.baseUrl, apiKey: "sk-stub-0123456789abcdef", model: HAIKU, system: "You are a stub's Agent.",
  messages: [{ role: "user", parts: [{ type: "text", text: SAID }, closing] }],
  reasoning: "none", maxOutputTokens: 256, signal: new AbortController().signal, ...over,
});
async function answered(c: ModelCall): Promise<string> {
  let text = "";
  for await (const e of gateway.stream(c) as AsyncIterable<ModelEvent>) if (e.type === "text") text += e.delta;
  return text;
}
/** Each request's turns, an Anthropic one's: whose, and what texts it holds. */
const turns = () => stub.requests.map((r) => (r.body.messages as Array<{ role: string; content: Array<{ type: string; text?: string }> }>).map((m) => [m.role, ...m.content.map((c) => c.text ?? c.type)]));
const OWN = [["user", SAID], ["system", WORDS]], UNDER_LABEL = [["user", SAID, LABELLED]];
const holdsTurn = (body: Record<string, unknown>) => (body.messages as Array<{ role: string }>).some((m) => m.role === "system");
/** Every request `refuses` finds is refused with what it gives; any other is answered. */
const refusing = (refuses: (body: Record<string, unknown>, nth: number) => { status: number; body: unknown } | null) => {
  let nth = 0;
  stub.answer((req, res) => {
    const no = refuses(req.body, nth++);
    if (!no) return answerCanned(req, res);
    res.writeHead(no.status, { "content-type": "application/json" });
    res.end(JSON.stringify(no.body));
  });
};
const NOTHING_NAMED = { status: 400, body: { error: { message: "the upstream provider rejected the request" } } };

describe("the system's last words", () => {
  it.each(["claude-haiku-5-5", "claude-haiku-5-5-20261001", "claude-haiku-5.6", "anthropic/claude-haiku-6"])("%s is given them as a system turn, and nothing of the label", async (model) => {
    expect(await answered(call({ model }))).toBe(CANNED_TEXT);
    expect(turns()).toEqual([OWN]);
    expect(JSON.stringify(stub.requests[0]!.body)).not.toContain("asSystem");
  });

  // Sonnet and Opus would take one, and do not need it (docs/acceptance/agent-friends/groups.md).
  it.each(["claude-haiku-4-5", "claude-haiku-5", "claude-haiku-5-20260601", "claude-sonnet-5-5", "claude-sonnet-5-6", "claude-opus-5-6", "claude-fable-5-2", "MiniMax-M4", "deepseek-v4"])(
    "%s reads them under their label", async (model) => {
      await answered(call({ model }));
      expect(turns()).toEqual([UNDER_LABEL]);
    });

  it.each(["openai_chat", "openai_responses", "gemini"] satisfies Protocol[])("on %s they stay where they were", async (protocol) => {
    await answered(call({ protocol }));
    expect(stub.requests).toHaveLength(1);
    expect(stub.requests[0]!.raw).toContain(LABELLED);
    expect(stub.requests[0]!.raw).not.toContain("asSystem");
  });

  it("stay under their label when nobody's words stand before them: a system turn may only follow a person's", async () => {
    await answered(call({ messages: [{ role: "user", parts: [{ type: "text", text: SAID }] }, { role: "assistant", parts: [{ type: "text", text: "嗯。" }] }, { role: "user", parts: [closing] }] }));
    expect(turns()).toEqual([[["user", SAID], ["assistant", "嗯。"], ["user", LABELLED]]]);
  });

  it("stand before the answer's own rounds, whose tool results follow them", async () => {
    const steps = [{ assistant: [{ role: "assistant", content: [{ type: "tool-call", toolCallId: "toolu_1", toolName: "clock", input: {} }] }], results: [{ id: "toolu_1", name: "clock", output: "noon" }] }];
    await answered(call({ steps, tools: [clock] }));
    expect(turns()[0]!.map(([role]) => role)).toEqual(["user", "system", "assistant", "user"]);
  });
});

describe("a request with a system turn that fails", () => {
  it.each([
    ["names the role", 400, { type: "error", error: { type: "invalid_request_error", message: "messages.1.role: Input should be 'user' or 'assistant'" } }],
    ["names the system message", 422, { error: { message: "system message must be at the beginning" } }],
    ["names the beta header", 400, { type: "error", error: { type: "invalid_request_error", message: "The beta mid-conversation-system-2026-04-07 is not supported for this model" } }],
    ["names nothing", 400, NOTHING_NAMED.body],
    ["is a relay's code", 400, { error: { code: "bad_response_status_code", message: "bad response status code 400" } }],
    ["came as not found", 404, { error: { message: "no route for this request" } }],
    ["came as a fault", 500, { error: { message: "upstream error" } }],
  ])("(it %s) is made again with them under their label, and that model's next call sends them so at once", async (what, status, body) => {
    const upstreamId = `provider:turn-${what}`;
    refusing((sent) => (holdsTurn(sent) ? { status, body } : null));
    expect(await answered(call({ upstreamId }))).toBe(CANNED_TEXT);
    expect(turns()).toEqual([OWN, UNDER_LABEL]);
    stub.reset();
    await answered(call({ upstreamId }));
    expect(turns()).toEqual([UNDER_LABEL]);
    // Another model behind the same key may well take them.
    stub.reset();
    await answered(call({ upstreamId, model: "claude-haiku-5-6" }));
    expect(turns()).toEqual([OWN]);
  });

  // Whatever else that upstream refuses, the call goes on from there request by request as one that never had such a turn.
  const replayed: ModelCall["messages"] = [
    { role: "user", parts: [{ type: "text", text: "几点了？" }] },
    { role: "assistant", parts: [{ type: "tool-call", id: "0123456789abcdef01234567", name: "clock", input: {} }] },
    { role: "tool", parts: [{ type: "tool-result", id: "0123456789abcdef01234567", name: "clock", output: "noon" }] },
    { role: "assistant", parts: [{ type: "text", text: "中午。" }] },
  ];
  const named = (message: string) => ({ status: 400, body: { type: "error", error: { type: "invalid_request_error", message } } });
  it.each([
    ["nothing else", () => null, 1],
    ["the tools", (b: Record<string, unknown>) => (b.tools ? named("tools are not supported") : null), 3],
    ["the thinking switch", (b: Record<string, unknown>) => (b.thinking ? named("thinking: unknown field") : null), 3],
    ["the cache hints", (b: Record<string, unknown>) => (JSON.stringify(b).includes("cache_control") ? NOTHING_NAMED : null), 2],
    ["the earlier reply's tool use", (b: Record<string, unknown>) => (JSON.stringify(b.messages).includes("tool_use") ? NOTHING_NAMED : null), 3],
    ["everything", () => NOTHING_NAMED, 3],
  ] as const)("at an upstream that refuses %s as well costs the call none of its sends, and what follows is what it always was", async (what, also, sends) => {
    const run = async (last: ModelCall["messages"][number]["parts"][number], upstreamId: string) => {
      stub.reset();
      refusing((b) => (holdsTurn(b) ? NOTHING_NAMED : also(b)));
      const end = await answered(call({
        upstreamId, tools: [clock], cachePrefix: { system: 5, turns: 1 },
        messages: [...replayed, { role: "user", parts: [{ type: "text", text: SAID }, last] }],
      })).catch((e: { code: string; upstreamStatus?: number }) => [e.code, e.upstreamStatus]);
      return { end, sent: stub.requests.map((r) => r.body) };
    };
    const plain = await run({ type: "text", text: LABELLED }, `provider:plain-${what}`), own = await run(closing, `provider:own-${what}`);
    expect(plain.sent).toHaveLength(sends);
    expect(own.sent[0]!.messages).toContainEqual(expect.objectContaining({ role: "system" }));
    expect({ ...own, sent: own.sent.slice(1) }).toEqual(plain);
    // What that upstream was seen to refuse is remembered as it always was: the next call of each goes alike.
    const later = [await run({ type: "text", text: LABELLED }, `provider:plain-${what}`), await run(closing, `provider:own-${what}`)];
    expect({ ...later[1]!, sent: later[1]!.sent.filter((b) => !holdsTurn(b)) }).toEqual(later[0]);
  });

  it("when the other one fails too, is no sign of anything: the next call has such a turn again", async () => {
    const upstreamId = "provider:turn-else";
    refusing(() => ({ status: 400, body: { error: { message: "max_tokens is too large" } } }));
    await expect(answered(call({ upstreamId }))).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: 400 });
    expect(turns()).toEqual([OWN, UNDER_LABEL]);
    stub.reset();
    await answered(call({ upstreamId }));
    expect(turns()).toEqual([OWN]);
  });

  // A relay may have several routes behind one model: the reply is answered whichever it meets, and one that failed says nothing of the next.
  it.each([400, 500])("(%i) at a model that has taken one is answered all the same, and the next call has such a turn again", async (status) => {
    const upstreamId = `provider:turn-known-${status}`;
    await answered(call({ upstreamId }));
    refusing((b) => (holdsTurn(b) ? { status, body: NOTHING_NAMED.body } : null));
    for (let i = 0; i < 2; i++) {
      stub.requests.length = 0;
      expect(await answered(call({ upstreamId }))).toBe(CANNED_TEXT);
      expect(turns()).toEqual([OWN, UNDER_LABEL]);
    }
  });

  it("does not make the model one that takes none when another call's turn is taken before this one is answered", async () => {
    const upstreamId = "provider:turn-two";
    let failed = false;
    stub.answer((req, res) => {
      if (holdsTurn(req.body) && failed) return answerCanned(req, res);
      if (!holdsTurn(req.body)) return void answered(call({ upstreamId })).then(() => answerCanned(req, res));
      failed = true;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream error" } }));
    });
    expect(await answered(call({ upstreamId }))).toBe(CANNED_TEXT);
    expect(turns()).toEqual([OWN, UNDER_LABEL, OWN]);
    stub.reset();
    await answered(call({ upstreamId }));
    expect(turns()).toEqual([OWN]);
  });

  it.each([
    ["a refused key", 401, "invalid x-api-key"], ["no money", 402, "insufficient balance"], ["too many requests", 429, "rate limited"], ["an upstream that is busy", 529, "overloaded"],
    ["a request too long", 400, "prompt is too long: 250000 tokens > 200000 maximum"],
  ])("for %s is not made again: those words are not at fault", async (_, status, message) => {
    refusing(() => ({ status, body: { type: "error", error: { type: "error", message } } }));
    await expect(answered(call())).rejects.toBeTruthy();
    expect(turns()).toEqual([OWN]);
  });
});

it("on Chat a model said to take no system messages is still told as refused on that interface", async () => {
  refusing(() => ({ status: 400, body: { error: { message: "This model does not support system messages" } } }));
  await expect(answered(call({ protocol: "openai_chat", model: "some-model" }))).rejects.toMatchObject({ code: "model_refused" });
  expect(stub.requests).toHaveLength(1);
});
