import { afterEach, expect, it, vi } from "vitest";
import { buildContext } from "../src/agents/context.ts";
import { smallerPlan } from "../src/agents/port-impl.ts";
import { contextBudget } from "../src/agents/runtime/context.ts";
import { DEFAULT_REASONING_ALLOWANCE, DEFAULT_TOOLS } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { halfWindow, ReplyWindows, resolveForRun } from "../src/models/resolve.ts";
import * as providers from "../src/providers/store.ts";

const config = { siteModels: [], providerKeySecret: "", providerDefaultContextTokens: 16_001, providerDefaultMaxOutputTokens: 2048, reasoningAllowanceTokens: DEFAULT_REASONING_ALLOWANCE };
const baseUrl = "https://example.test";

afterEach(() => vi.restoreAllMocks());

async function resolve(windows: ReplyWindows, name = "unknown-room", contextTokens?: number, providerId = "p") {
  const protocol = "openai_chat";
  vi.spyOn(providers, "loadProviderForCall").mockResolvedValue({
    baseUrl, protocol, apiKey: "", keyStamp: "", keyOrigins: [baseUrl],
    interfaces: { baseUrl, baseAsTyped: false, endpoints: [{ protocol, baseUrl: null }] },
    models: [{ name, contextTokens, vision: false, pdf: false, reasoning: true, reasoningLevels: ["max"] }],
  });
  const agent = { ownerId: "o", model: { source: "provider", providerId, model: name }, reasoning: "max" } as const;
  return (await resolveForRun({} as Queryable, config, agent, windows))!;
}

it("halves only an estimate, keeps the answer limit and measures thinking again", async () => {
  const windows = new ReplyWindows();
  const first = await resolve(windows);
  const next = halfWindow(config, first)!;
  expect([first.contextTokens, next.contextTokens, next.call.maxOutputTokens, next.thinkingAllowance]).toEqual([16001, 8000, 5024, 2976]);
  expect(halfWindow(config, { ...first, contextTokens: 4097 })).toBeNull();
  expect(halfWindow(config, { ...first, source: "site", windowBasis: "site" })).toBeNull();
  expect(halfWindow(config, await resolve(windows, "unknown-room", 16000))).toBeNull();
  expect(halfWindow(config, await resolve(windows, "gpt-6.3-astra"))).toBeNull();
  expect(halfWindow(config, await resolve(windows, "gpt-6.3-astra-latest"))).toBeNull();
  const variant = await resolve(windows, "gpt-6.3-astra-private");
  expect(variant.windowBasis).toBe("catalogue");
  expect(halfWindow(config, variant)?.contextTokens).toBe(525000);
});

it("starts there only on that route after success and forgets it six hours after success even if used", async () => {
  let time = 0;
  const windows = new ReplyWindows(() => time);
  const next = halfWindow(config, await resolve(windows))!;
  expect((await resolve(windows)).contextTokens).toBe(16001);
  windows.remember(next);
  time = 6 * 60 * 60 * 1000 - 1;
  expect((await resolve(windows)).call.maxOutputTokens).toBe(5024);
  expect((await resolve(windows, "another-room")).contextTokens).toBe(16001);
  expect((await resolve(windows, "unknown-room", undefined, "other")).contextTokens).toBe(16001);
  expect((await resolve(windows, "unknown-room", 16000)).contextTokens).toBe(16000);
  time++;
  expect((await resolve(windows)).contextTokens).toBe(16001);
});

it("bounds the number of routes and forgets the one least recently used", async () => {
  const windows = new ReplyWindows();
  const next = halfWindow(config, await resolve(windows))!;
  windows.remember(next);
  for (let i = 0; i < 1000; i++) windows.remember({ ...next, call: { ...next.call, model: String(i) } });
  expect((await resolve(windows)).contextTokens).toBe(16001);
  expect((await resolve(windows, "999")).contextTokens).toBe(8000);
});

it("builds a shorter conversation from the admitted entries, remeasures tools and keeps a whole instruction", async () => {
  const model = await resolve(new ReplyWindows());
  const small = halfWindow(config, model)!;
  const system = { text: "", rest: "", passage: "" };
  const first: Parameters<typeof smallerPlan>[0] = {
    basis: { asked: "max", calls: "", settings: "" }, resolved: model, covers: 2, key: "", ratio: 1,
    loaded: {
      system, speakers: [], mark: null, budget: contextBudget(model.contextTokens, model.call.maxOutputTokens, system), planRatio: 1,
      entries: [{ role: "user", text: "字".repeat(6000), attachments: [] }], places: [2], attachments: new Map(), topicStart: 0,
      leftOut: null, summary: null, refs: null,
    },
    offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false,
  };
  const settings = { tools: DEFAULT_TOOLS, agentGroupContextTokens: 2000 };
  const own = { place: "own", errand: null } as const;
  const next = smallerPlan(first, small, settings, own)!;
  expect(next.loaded.budget).toBe(contextBudget(8000, 5024, system));
  expect(smallerPlan(first, small, settings, { ...own, place: "group" })?.loaded.budget).toBe(2000);
  expect(smallerPlan(first, small, settings, { ...own, errand: "opening" })).toBeNull();
  const build = (p: typeof first) => buildContext({} as Parameters<typeof buildContext>[0], p.loaded, p.resolved, { error: () => {} });
  expect((await build(next)).inputTokensEstimate).toBeLessThan((await build(first)).inputTokensEstimate);
  const tool = { name: "t", description: "", parameters: { type: "object", properties: {} } };
  first.offer = { tools: [tool], perTool: {}, kinds: { t: "search" } };
  first.withoutTools = system;
  const offered = smallerPlan(first, small, settings, own)!;
  expect(offered.reserved).toBeGreaterThan(0);
  expect(offered.loaded.budget).toBeLessThan(next.loaded.budget);
  tool.description = "字".repeat(5000);
  const plain = smallerPlan(first, small, settings, own)!;
  expect([plain.reserved, plain.offer, plain.tools, plain.loaded.budget]).toEqual([0, null, null, next.loaded.budget]);
});
