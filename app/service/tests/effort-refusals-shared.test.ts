import { describe, expect, it } from "vitest";
import { refusedEffortsOf } from "../src/models/resolve.ts";

const at = (baseUrl: string, values: ("none" | "low")[]) => ({ efforts: { baseUrl, values } });

describe("a level a model refused is known on both OpenAI interfaces", () => {
  it("what Chat learned serves Responses, and the other way round", () => {
    const model = { learned: { openai_chat: at("https://relay.example/v1", ["none"]) } };
    expect(refusedEffortsOf(model, "openai_responses")).toEqual(["none"]);
    expect(refusedEffortsOf(model, "openai_chat")).toEqual(["none"]);
    expect(refusedEffortsOf({ learned: { openai_responses: at("https://relay.example/v1", ["none"]) } }, "openai_chat")).toEqual(["none"]);
  });
  it("both lists are joined, in the levels' order", () => {
    const model = { learned: { openai_chat: at("https://relay.example/v1", ["low"]), openai_responses: at("https://relay.example/v1", ["none"]) } };
    expect(refusedEffortsOf(model, "openai_chat")).toEqual(["none", "low"]);
  });
  it("another address's refusal, another maker's interface and nothing learned stay apart", () => {
    const model = { learned: { openai_chat: at("https://a.example/v1", ["low"]), openai_responses: at("https://b.example/v1", ["none"]) } };
    expect(refusedEffortsOf(model, "openai_chat")).toEqual(["low"]);
    expect(refusedEffortsOf({ learned: { openai_chat: at("https://a.example/v1", ["none"]) } }, "anthropic")).toBeUndefined();
    expect(refusedEffortsOf({}, "openai_chat")).toBeUndefined();
  });
});
