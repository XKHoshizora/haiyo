import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { PROTOCOLS } from "../src/config.ts";
import { createModelGateway, type ModelCall } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, protocolStub, STUB_MODEL, type ProtocolStub } from "./helpers/models.ts";

/**
 * The bytes a call puts on the wire when its deployment does not cache prompts (`REPLY.promptCache` off, the default): the whole
 * body of every shape of request a reply makes, on each protocol, as ONE snapshot. The snapshot was written by this file on
 * f33e1daf, before the gateway knew of cache hints at all, so a later change that alters a byte of an uncached request fails here.
 * Only made-up texts are in it, none of the product's own prompts: a change of a prompt never touches it (what the model is given
 * of those is pinned by `multiattach-step0-golden.test.ts`, whose snapshot that change left as it was too).
 */
let stub: ProtocolStub;
beforeAll(async () => { stub = await protocolStub(); });
afterAll(async () => { await stub.close(); });
beforeEach(() => stub.reset());

const gateway = createModelGateway({ calls: createSlots(16), allowInsecureLocal: true });
const ID = "1".repeat(22);
const said = (role: "user" | "assistant", text: string): ModelCall["messages"][number] => ({ role, parts: [{ type: "text", text }] });
const tools = [
  { name: "look_up", description: "Looks something up.", parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false } },
  { name: "clock", description: "Tells the time.", parameters: { type: "object", properties: {}, additionalProperties: false } },
];
const history = [said("user", "first question"), said("assistant", "first answer"), said("user", "second question\n")];
const replayed: ModelCall["messages"] = [
  said("user", "first question"),
  { role: "assistant", parts: [{ type: "tool-call", id: ID, name: "look_up", input: { query: "q" } }] },
  { role: "tool", parts: [{ type: "tool-result", id: ID, name: "look_up", output: { found: 1 } }] },
  ...history.slice(1),
];
const steps: ModelCall["steps"] = [{
  assistant: [{ role: "assistant", content: [{ type: "text", text: "one moment" }, { type: "tool-call", toolCallId: "call_1", toolName: "clock", input: {} }] }],
  results: [{ id: "call_1", name: "clock", output: { now: "noon" } }],
}];
const picture: ModelCall["messages"] = [...history.slice(0, 2), { role: "user", parts: [{ type: "text", text: "and this?" }, { type: "image", mime: "image/png", data: new Uint8Array([1, 2, 3]) }] }];

/** Every shape a reply's request takes: a plain one, with tools, a replay, a later round, a last one, a thinking one. */
const shapes: Record<string, Partial<ModelCall>> = {
  plain: {},
  empty_system: { system: "" },
  tools: { tools, systemWithoutTools: "fixed, no tools\n\ntoday" },
  thinking: { tools, reasoning: "high", thinks: true, thinkingSwitch: true },
  thinking_off: { thinks: true, thinkingSwitch: true },
  replay: { tools, messages: replayed },
  lowered: { messages: replayed },
  later_round: { tools, steps },
  last_round: { tools, steps, toolChoice: "none" },
  picture: { messages: picture },
};

it.each(PROTOCOLS)("sends every uncached request byte for byte as before caching existed on %s", async (protocol) => {
  const bodies: Record<string, string[]> = {};
  for (const [name, over] of Object.entries(shapes)) {
    stub.reset();
    const call: ModelCall = {
      protocol, baseUrl: stub.baseUrl, apiKey: "stub", model: STUB_MODEL, reasoning: "none", system: "fixed\n\ntoday",
      messages: history, maxOutputTokens: 256, signal: new AbortController().signal, ...over,
    };
    for await (const _ of gateway.stream(call));
    bodies[name] = stub.requests.map((r) => r.raw);
  }
  // A refused upstream is asked again: the second requests are part of what must not move.
  stub.reset();
  stub.answer((req, res) => {
    if (!req.raw.includes('"look_up"')) return answerCanned(req, res);
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "tools are not supported" } }));
  });
  for await (const _ of gateway.stream({
    protocol, baseUrl: stub.baseUrl, apiKey: "stub", model: STUB_MODEL, reasoning: "none", system: "fixed\n\ntoday", systemWithoutTools: "fixed, no tools\n\ntoday",
    messages: replayed, tools, maxOutputTokens: 256, signal: new AbortController().signal,
  }));
  bodies.refused = stub.requests.map((r) => r.raw);
  expect(bodies).toMatchSnapshot();
});
