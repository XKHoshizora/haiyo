import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type Protocol } from "../src/config.ts";
import { createModelGateway, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, CANNED_TEXT, protocolStub, type ProtocolStub } from "./helpers/models.ts";

/**
 * The system's last words in a call (`asSystem`: what an Agent of a group is told when it is its turn) go to a Claude model that has a place
 * for them as a system turn of their own; to any other, and where that is refused, under their label in the person's turn.
 */
const LABELLED = "〔M 系统〕轮到你说了。", WORDS = "轮到你说了。", SAID = "〔M 小周〕去哪儿？";
const HAIKU = "claude-haiku-5-5";

let stub: ProtocolStub;
beforeAll(async () => { stub = await protocolStub(); });
afterAll(async () => { await stub.close(); });
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(8), allowInsecureLocal: true });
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
/** The first request refused with these words, whatever comes after answered. */
const refusing = (status: number, body: unknown, always = false) => {
  let first = true;
  stub.answer((req, res) => {
    if (!first && !always) return answerCanned(req, res);
    first = false;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
};

describe("the system's last words", () => {
  it.each(["claude-haiku-5-5", "claude-haiku-5-5-20261001", "claude-sonnet-5-5", "claude-sonnet-5.6", "claude-opus-4-8", "claude-opus-5", "claude-opus-5-6", "anthropic/claude-opus-5.6", "claude-fable-5-2", "claude-mythos-5"])(
    "%s is given them as a system turn, and nothing of the label", async (model) => {
      expect(await answered(call({ model }))).toBe(CANNED_TEXT);
      expect(turns()).toEqual([OWN]);
      expect(JSON.stringify(stub.requests[0]!.body)).not.toContain("asSystem");
    });

  it.each(["claude-haiku-4-5", "claude-sonnet-4-6", "claude-sonnet-5", "claude-sonnet-5-20260601", "claude-opus-4-7", "claude-opus-4-20250514", "MiniMax-M4", "deepseek-v4"])(
    "%s, which has no place for them, reads them under their label", async (model) => {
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
    await answered(call({ steps, tools: [{ name: "clock", description: "The time.", parameters: { type: "object", properties: {} } }] }));
    expect(turns()[0]!.map(([role]) => role)).toEqual(["user", "system", "assistant", "user"]);
  });

  it.each([
    ["naming the role", 400, { type: "error", error: { type: "invalid_request_error", message: "messages.1.role: Input should be 'user' or 'assistant'" } }],
    ["naming the system message", 422, { error: { message: "system message must be at the beginning" } }],
    ["naming nothing", 400, { error: { message: "the upstream provider rejected the request" } }],
  ])("refused (%s): asked again with them under their label, and that model's next call sends them so at once", async (what, status, body) => {
    const upstreamId = `provider:note-${what}`;
    refusing(status, body);
    expect(await answered(call({ upstreamId }))).toBe(CANNED_TEXT);
    expect(turns()).toEqual([OWN, UNDER_LABEL]);
    stub.reset();
    await answered(call({ upstreamId }));
    expect(turns()).toEqual([UNDER_LABEL]);
    // Another model behind the same key may well take them.
    stub.reset();
    await answered(call({ upstreamId, model: "claude-opus-5-6" }));
    expect(turns()).toEqual([OWN]);
  });

  it("a refusal of something else is the call's failure, asked once, and nothing is remembered", async () => {
    const upstreamId = "provider:note-else";
    refusing(400, { error: { message: "max_tokens is too large" } }, true);
    await expect(answered(call({ upstreamId }))).rejects.toMatchObject({ code: "provider_unavailable", upstreamStatus: 400 });
    stub.reset();
    await answered(call({ upstreamId }));
    expect(turns()).toEqual([OWN]);
  });
});
