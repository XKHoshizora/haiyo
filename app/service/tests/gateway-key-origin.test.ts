import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createModelGateway, ModelError, type ModelCall, type ModelEvent } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { answerCanned, protocolStub, type ProtocolStub } from "./helpers/models.ts";

/**
 * Design 2026-12-04-provider-endpoints §2, §12 (T4 fix round 2, A1): a provider's saved key goes only to an origin it was entered
 * for — checked by the gateway on every request's FINAL url as it is dispatched (`ModelCall.keyOrigins`), not only on the address
 * the model was resolved at. A request refused there is `address_not_allowed` and nothing is sent; a redirect is never followed, so
 * the key never reaches the origin it points to. A call without `keyOrigins` (a site model's: the operator's key) is not held to it.
 */

let stub: ProtocolStub;
let elsewhere: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
  elsewhere = await protocolStub();
});
afterAll(async () => {
  await stub.close();
  await elsewhere.close();
});
beforeEach(() => {
  stub.reset();
  elsewhere.reset();
});
const gateway = createModelGateway({ calls: createSlots(64), allowInsecureLocal: true });
const originOf = (s: ProtocolStub) => new URL(s.baseUrl).origin;

const callOn = (protocol: Protocol, keyOrigins: readonly string[] | undefined, later = false): ModelCall =>
  ({
    protocol,
    baseUrl: stub.baseUrl,
    apiKey: "sk-origin-test-0000",
    model: "gpt-6-sol",
    system: "s",
    messages: [{ role: "user", parts: [{ type: "text", text: "Hi" }] }],
    reasoning: "none",
    maxOutputTokens: 64,
    signal: new AbortController().signal,
    ...(keyOrigins === undefined ? {} : { keyOrigins }),
    ...(later ? { steps: [{ assistant: [{ role: "assistant", content: [{ type: "text", text: "嗯" }] }], results: [] }] } : {}),
  }) as ModelCall;

async function run(call: ModelCall): Promise<{ events: ModelEvent[]; error: unknown }> {
  const events: ModelEvent[] = [];
  try {
    for await (const e of gateway.stream(call)) events.push(e);
    return { events, error: null };
  } catch (error) {
    return { events, error };
  }
}

describe("the saved key goes only to an origin it was entered for, checked on every request as it is sent (A1)", () => {
  for (const protocol of PROTOCOLS) {
    for (const later of [false, true]) {
      it(`${protocol}${later ? ", a later round" : ""}: a request whose final url is on no origin the key was entered for is address_not_allowed, nothing sent`, async () => {
        const { error } = await run(callOn(protocol, ["https://relay.example.com"], later));
        expect(error).toBeInstanceOf(ModelError);
        expect((error as ModelError).code).toBe("address_not_allowed");
        expect(stub.requests).toHaveLength(0);
      });

      it(`${protocol}${later ? ", a later round" : ""}: control — on an origin the key was entered for, the request is sent and answered`, async () => {
        const { events, error } = await run(callOn(protocol, [originOf(stub)], later));
        expect(error).toBeNull();
        expect(events.at(-1)).toMatchObject({ type: "finish" });
        expect(stub.requests).toHaveLength(1);
      });
    }
  }

  it("a redirect to another origin is not followed: that origin gets nothing (the key never goes there), the call fails provider_unavailable", async () => {
    stub.answer((_req, res) => {
      res.writeHead(307, { location: `${elsewhere.baseUrl}/chat/completions` });
      res.end();
    });
    elsewhere.answer(answerCanned);
    const { error } = await run(callOn("openai_chat", [originOf(stub)]));
    expect(stub.requests).toHaveLength(1);
    expect(elsewhere.requests).toHaveLength(0);
    expect((error as ModelError).code).toBe("provider_unavailable");
  });

  it("a redirect on the same origin is not followed either: one request, provider_unavailable", async () => {
    stub.answer((req, res) => {
      if (req.path.endsWith("/chat/completions")) {
        res.writeHead(308, { location: `${stub.baseUrl}/v2/chat/completions` });
        res.end();
        return;
      }
      answerCanned(req, res);
    });
    const { error } = await run(callOn("openai_chat", [originOf(stub)]));
    expect(stub.requests).toHaveLength(1);
    expect((error as ModelError).code).toBe("provider_unavailable");
  });

  it("a call without keyOrigins (a site model: the operator's key) is not held to it", async () => {
    const { error } = await run(callOn("anthropic", undefined));
    expect(error).toBeNull();
    expect(stub.requests).toHaveLength(1);
  });
});
