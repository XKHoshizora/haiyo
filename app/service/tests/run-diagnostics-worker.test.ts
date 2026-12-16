import { afterEach, describe, expect, it, vi } from "vitest";
import { diagnosticsOf } from "../src/agents/diagnostics.ts";
import { ContextPlan, contextBudget } from "../src/agents/runtime/context.ts";
import type { AgentPort, Prepared, RunEnd } from "../src/agents/runtime/port.ts";
import { systemTokens } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { DEFAULT_REASONING_ALLOWANCE } from "../src/config.ts";
import type { Queryable } from "../src/db.ts";
import { InputTooLong, type ModelCall } from "../src/models/gateway.ts";
import { halfWindow, ReplyWindows, resolveForRun, resolveModel } from "../src/models/resolve.ts";
import * as hints from "../src/providers/hints.ts";
import * as providers from "../src/providers/store.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

afterEach(() => vi.restoreAllMocks());

/**
 * Fix the catalogue itself: the same listing, saved without a size, before and after the catalogue knew its window.
 * The provider has only one interface and explicitly lists the highest level. Nothing here depends on the daily snapshot.
 */
async function resolve(window?: number, saved?: number) {
  const baseUrl = "https://example.test";
  const protocol = "openai_chat";
  vi.spyOn(providers, "loadProviderForCall").mockResolvedValue({
    baseUrl, protocol, apiKey: "", keyStamp: "", keyOrigins: [baseUrl],
    interfaces: { baseUrl, baseAsTyped: false, endpoints: [{ protocol, baseUrl: null }] },
    models: [{ name: "m", ...(saved === undefined ? {} : { contextTokens: saved }), vision: false, pdf: false, reasoning: true, reasoningLevels: ["max"] }],
  });
  vi.spyOn(hints, "modelHints").mockReturnValue({ vision: false, pdf: false, reasoning: true, chat: true, known: window !== undefined, contextTokens: window });
  const config = { siteModels: [], providerKeySecret: "", providerDefaultContextTokens: 16_000, providerDefaultMaxOutputTokens: 2048, reasoningAllowanceTokens: DEFAULT_REASONING_ALLOWANCE };
  const agent = { ownerId: "o", model: { source: "provider", providerId: "p", model: "m" }, reasoning: "max" } as const;
  const model = (await resolveForRun({} as Queryable, config, agent))!;
  const ordinary = (await resolveModel({} as Queryable, config, agent))!;
  expect(model.call.maxOutputTokens).toBe(ordinary.call.maxOutputTokens);
  expect(Object.keys(model.call)).toEqual(Object.keys(ordinary.call));
  expect(Object.hasOwn(ordinary, "windowBasis")).toBe(false);
  expect(Object.hasOwn(ordinary, "reasoningBasis")).toBe(false);
  return model;
}

const tool = { name: "t", description: "", parameters: { type: "object", properties: { a: { type: "string" } } } };
const call = { name: tool.name, input: {} };
const no = () => {};
const nothing = async () => {};

/** Eleven entries that merge into one turn. The last fits beside the reservation, the next one cannot. */
async function run(models: ScriptedGateway, options: {
  window?: number; rounds?: number; next?: "final" | "stop" | "busy" | "interrupt"; image?: boolean;
  stop?: boolean; ordinary?: boolean; resize?: boolean; shouldStop?: () => boolean;
  check?: () => void; cachePrefix?: ModelCall["cachePrefix"]; cached?: boolean;
} = {}) {
  const model = await resolve(options.window);
  const system = { rest: "界".repeat(1000), passage: "" };
  const reserved = 2000;
  const budget = contextBudget(model.contextTokens, model.call.maxOutputTokens, system, 1, reserved);
  const plan = new ContextPlan(Array.from({ length: 11 }, () => ({ role: "user", text: "字".repeat(3000), attachments: [] } as const)), budget);
  plan.keepOlder();
  const context = plan.build();
  const diagnostics = diagnosticsOf({
    window_tokens: model.contextTokens, window_basis: model.windowBasis, output_cap: model.call.maxOutputTokens, thinking_allowance: model.thinkingAllowance,
    reasoning_asked: "max", system_tokens: systemTokens(system), history_budget: budget, tool_reservation: reserved,
    floor_kept: true, summary_backlog: 0, summary_carried: false, tools_removed_for_room: false,
  });
  const prepared: Prepared = {
    diagnostics: {
      record: diagnostics, reasoningBasis: model.reasoningBasis, entries: context.stamps.length, drawing: options.ordinary ? "unavailable" : "offered",
      ...(options.cached === true ? { cachesPrompts: true as const } : {}),
    },
    call: { ...model.call, reasoning: model.reasoning, system: system.rest, messages: context.messages, ...(options.cachePrefix ? { cachePrefix: options.cachePrefix } : {}) },
    tools: options.ordinary ? [] : [tool],
    inputChars: context.tokens + systemTokens(system),
    toolRun: options.ordinary ? null : {
      ...(options.check ? { checkEnding: options.check } : {}),
      perTool: {}, kinds: { t: options.image ? "image" : "search" }, contextTokens: model.contextTokens, fixedTokens: 0, ratio: 1, planRatio: 1,
      planned: context.tokens + systemTokens(system), limit: systemTokens(system) + reserved + budget,
    },
  };
  let extended = 0;
  let stopped = options.stop ?? false;
  const retryWindow = vi.fn(async () => prepared);
  const endings: RunEnd["status"][] = [];
  const settled: Array<Parameters<AgentPort["finish"]>[2]> = [];
  const port: AgentPort = {
    claimNext: async () => ({ id: "r", agentId: "a", ownerId: "o", conversationId: "c" }),
    begin: async () => options.resize ? { ...prepared, retryWindow } : prepared,
    emit: no, acknowledge: async () => "posted", post: async () => "posted", release: nothing, progressed: nothing,
    finish: async (_run, end, usage) => {
      endings.push(end.status);
      settled.push(usage);
    },
    shouldStop: options.shouldStop ?? (() => stopped), activity: no, toolsWorked: nothing, toolsUnusable: nothing,
    tool: async () => ({ activity: "search", output: {} }),
    extend: async () => {
      extended++;
      if (options.next === "busy") throw new Error();
      if (options.next === "interrupt") {
        stopped = true;
        return "final";
      }
      return options.next ?? "ok";
    },
  };
  const worker = createAgentWorker({
    port, models, runTimeoutMs: 60_000, maxRunsInFlight: 1, background: false, log: { info: no, warn: no, error: no },
    tools: { maxRounds: options.rounds ?? 8, resultMaxWeight: 3000, runTimeoutMs: 120_000 },
  });
  expect(await worker.runOnce()).toBe(true);
  expect(models.calls.some((request) => Object.hasOwn(request, "diagnostics"))).toBe(false);
  return { diagnostics, extended, retryWindow, endings, settled };
}

describe("a reply at the highest level", () => {
  it.each(["stop", "final", "refusal", "plain", "omitted", "cut", "thinking"])("a reply with no eligible ending never asks about a promise (%s)", async (why) => {
    const check = vi.fn(async () => true);
    const models = scriptedGateway();
    if (why === "final") models.callTools([call]);
    if (why === "refusal") models.refuseTools("这就去画");
    else models.reply(why === "thinking" ? "" : "这就去画", { truncated: why === "cut", reasoning: "嗯" });
    let stopped = false;
    const stream = models.stream;
    models.stream = async function* (request, opened) {
      if (why === "omitted") opened?.(false);
      for await (const event of stream(request)) {
        if (why === "stop" && event.type === "finish") stopped = true;
        yield event;
      }
    };
    const { diagnostics } = await run(models, { check, ordinary: why === "plain", next: "final", shouldStop: () => stopped });
    expect(check).not.toHaveBeenCalled();
    expect(diagnostics.promise).toEqual({ asked: false, followed_up: false, acted: false });
  });

  it("reports a whole tool capable ending to the port without extending the run", async () => {
    const check = vi.fn();
    const { extended } = await run(scriptedGateway().reply("ok"), { check });
    expect(extended).toBe(0);
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("a late success cannot enlarge a route's smaller window or give it another six hours", async () => {
    const limits = { providerDefaultMaxOutputTokens: 2048, reasoningAllowanceTokens: DEFAULT_REASONING_ALLOWANCE };
    const first = await resolve();
    const larger = halfWindow(limits, first)!;
    const smaller = halfWindow(limits, larger)!;
    let now = 0;
    const windows = new ReplyWindows(() => now);
    // Two replies began at the original size. One succeeded at half, and a third reply
    // starting there already had to halve it again before the other finished.
    windows.remember(larger);
    now = 1000;
    windows.remember(smaller);
    now = 2000;
    windows.remember(larger);
    expect(windows.start(limits, first).contextTokens).toBe(4000);
    now = 3000;
    windows.remember(smaller);
    now = 1000 + 6 * 60 * 60 * 1000 - 1;
    expect(windows.start(limits, first).contextTokens).toBe(4000);
    now++;
    expect(windows.start(limits, first).contextTokens).toBe(16000);
  });

  it.each([true, false])("a stop seen just after the refusal ends the reply before rebuilding, without tools %s", async (ordinary) => {
    const models = scriptedGateway();
    let refused = false;
    models.stream = async function* () {
      // No timer has fired and there was no event to check after. The decision whether to try
      // again is the first place the worker can see this stop.
      refused = true;
      throw new InputTooLong(400);
    };
    const { retryWindow, endings } = await run(models, { ordinary, resize: true, shouldStop: () => refused });
    expect(retryWindow).not.toHaveBeenCalled();
    expect(endings).toEqual(["stopped"]);
  });

  it.each([true, false])("only the first request with another plan available can ask for a resize, without tools %s", async (ordinary) => {
    const fixed = scriptedGateway().fail("provider_unavailable");
    await run(fixed, { ordinary });
    expect(fixed.calls.map((c) => c.resizeOnRefusal === true)).toEqual([false]);

    const models = scriptedGateway().reply("1");
    const stream = models.stream;
    const resize: boolean[] = [];
    models.stream = (request, opening) => {
      resize.push(request.resizeOnRefusal === true);
      if (resize.length === 1) throw new InputTooLong(400);
      return stream(request, opening);
    };
    await run(models, { ordinary, resize: true });
    expect(resize).toEqual([true, false]);
  });

  it("a later tool round keeps its ordinary handling even when the first could have resized", async () => {
    const models = scriptedGateway().callTools([call]).reply("1");
    await run(models, { resize: true });
    expect(models.calls.map((c) => c.resizeOnRefusal === true)).toEqual([true, false]);
  });

  it.each([true, false])("a stop between admission and the first stream leaves only the plan with or without tools (ordinary: %s)", async (ordinary) => {
    const models = scriptedGateway();
    const { diagnostics } = await run(models, { stop: true, ordinary });
    expect(models.calls.length).toBe(0);
    expect(diagnostics).toMatchObject({
      window_tokens: 16_000, output_cap: 9024, reasoning_asked: "max", floor_kept: true, summary_backlog: 0, summary_carried: false,
      reasoning_basis: null, reasoning_sent: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
    });
  });

  it("a gateway that could not even open the stream leaves the observations empty", async () => {
    const models = scriptedGateway();
    models.stream = () => { throw new Error(); };
    const { diagnostics } = await run(models);
    expect(diagnostics).toMatchObject({
      reasoning_basis: null, reasoning_sent: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
    });
  });

  it("a first stream without tools still shows entries and has zero rounds even if it fails", async () => {
    const { diagnostics } = await run(scriptedGateway().fail("provider_unavailable"), { ordinary: true });
    expect(diagnostics).toMatchObject({
      reasoning_basis: "saved", reasoning_sent: "max", shown_entries: 1, tools_offered: 0, drawing: "unavailable", tool_rounds: 0, forced_final: null, plain_fallback: false,
    });
  });

  it.each([false, true, undefined])("a failed stream records only what the gateway knew at open about sending tools (%s)", async (sent) => {
    const models = scriptedGateway().fail("provider_unavailable");
    const stream = models.stream;
    models.stream = (request, opening) => {
      if (sent !== undefined) opening?.(sent);
      return stream(request);
    };
    const { diagnostics } = await run(models);
    expect(models.calls.length).toBe(1);
    expect(diagnostics).toMatchObject({
      shown_entries: 1, reasoning_basis: "saved", reasoning_sent: "max", tool_rounds: 0, tools_offered: sent === false ? 0 : 1,
      drawing: sent === undefined ? "unknown" : sent ? "offered" : "omitted_by_gateway",
    });
  });

  it("adds up what each round read from a cache and wrote to one, a charged failure's included, and tells silence from zero", async () => {
    const usage = { inputTokens: 80, outputTokens: 3, cachedInputTokens: 50, cacheWriteTokens: 20 };
    const counts = async (models: ScriptedGateway, ordinary = false) => {
      const { diagnostics: r } = await run(models, { ordinary, cached: true });
      return [r.cache_read_tokens, r.cache_write_tokens];
    };
    expect(await counts(scriptedGateway().callTools([call], { usage }).fail("thinking_exhausted", { usage: { ...usage, cachedInputTokens: 16 } }))).toEqual([66, 40]);
    expect(await counts(scriptedGateway().callTools([call]).reply("1", { usage }))).toEqual([50, 20]);
    expect(await counts(scriptedGateway().reply("1", { usage: { inputTokens: 1, outputTokens: 1 } }), true)).toEqual([null, null]);
    expect(await counts(scriptedGateway().reply("1", { usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } }), true)).toEqual([0, null]);
    // Settlement is told both counts over the rounds that reported them, to price what was read (metering/prices.ts `costMicro`).
    const { settled } = await run(scriptedGateway().callTools([call], { usage }).reply("1", { usage: { inputTokens: 90, outputTokens: 4, cachedInputTokens: 70 } }));
    expect(settled).toEqual([{ inputTokens: 170, outputTokens: 7, cachedInputTokens: 120, cacheWriteTokens: 20 }]);
    // A deployment that caches nothing keeps neither count, whatever the vendor reports: the one version nine says so with null.
    const { diagnostics: plain } = await run(scriptedGateway().callTools([call], { usage }).reply("1", { usage }));
    expect([plain.version, plain.cache_read_tokens, plain.cache_write_tokens]).toEqual([9, null, null]);
  });

  it("a call that can be made again behind the same text keeps its place in the cache, a one-off call asks for none", async () => {
    const cachePrefix = { system: 3, withoutTools: 2, turns: 1 };
    const places = async (models: ScriptedGateway, next?: "final") => {
      await run(models, { next, cachePrefix });
      return models.calls.map((c) => [c.steps?.length ?? 0, c.cachePrefix]);
    };
    expect(await places(scriptedGateway().callTools([call]).reply("1"))).toEqual([[0, cachePrefix], [1, cachePrefix]]);
    // The forced last round has a line of its own before the history; the fallback has neither the tools nor the rounds.
    expect(await places(scriptedGateway().callTools([call]).reply("1"), "final")).toEqual([[0, cachePrefix], [1, { ...cachePrefix, turns: 0 }]]);
    expect(await places(scriptedGateway().callTools([call]).fail("provider_unavailable", { status: 400 }).reply("1"))).toEqual([[0, cachePrefix], [1, cachePrefix], [0, undefined]]);
  });

  it.each([undefined, 1_050_000])("the same messages and tool round at a window of %s", async (window) => {
    const models = scriptedGateway().callTools([{ name: "t", input: { a: "字".repeat(4000) } }]).reply("1");
    const { diagnostics, extended } = await run(models, { window });
    expect(extended).toBe(1);
    expect(models.calls.length).toBe(2);
    expect(models.calls[1]!.tools?.length).toBe(1);
    expect(models.calls[1]!.toolChoice).toBe(window ? undefined : "none");
    expect(diagnostics).toMatchObject({
      window_tokens: window ?? 16_000, window_basis: window ? "catalogue" : "default", thinking_allowance: window ? 48_000 : 6976, output_cap: window ? 50_048 : 9024,
      reasoning_asked: "max", reasoning_basis: "saved", reasoning_sent: "max", shown_entries: window ? 11 : 1, tool_rounds: 1, forced_final: window ? null : "room",
    });
    if (!window) expect(diagnostics.history_budget).toBe(3578);
  });

  it("a site model sizes the allowance for the lower level it could actually send", async () => {
    const resolved = await resolveForRun({} as Queryable, {
      siteModels: [{
        id: "s", label: "s", tier: "free", protocol: "openai_chat", baseUrl: "https://example.test", apiKeyEnv: "S", model: "m",
        inputMicroPerToken: 1, outputMicroPerToken: 1, maxOutputTokens: 2048, contextTokens: 64_000, vision: false, pdf: false, reasoning: ["low"], tools: false,
      }],
      siteKeys: { siteKey: () => "" }, providerKeySecret: "", providerDefaultMaxOutputTokens: 2048, reasoningAllowanceTokens: DEFAULT_REASONING_ALLOWANCE,
    }, { ownerId: "o", model: { source: "site", id: "s" }, reasoning: "max" });
    expect([resolved?.windowBasis, resolved?.reasoningBasis, resolved?.reasoning, resolved?.thinkingAllowance]).toEqual(["site", "site", "low", 2000]);
  });

  it("a saved size stays saved and a catalogue size equal to the default still came from the catalogue", async () => {
    expect((await resolve(64_000, 16_000)).windowBasis).toBe("saved");
    expect((await resolve(16_000)).windowBasis).toBe("catalogue");
    expect((await resolve(64_000, 64_000)).windowBasis).toBe("saved");
  });

  it.each(["final", "stop", "busy", "interrupt"] as const)("the next hold answered %s and only a request that opened counts", async (next) => {
    const models = scriptedGateway().callTools([call, call, call]).reply("1");
    const { diagnostics, extended } = await run(models, { rounds: 1, next });
    expect(extended).toBe(1);
    expect(models.calls.length).toBe(next === "final" ? 2 : 1);
    expect(diagnostics.forced_final).toBe(next === "final" ? "spend" : null);
  });

  it("the round cap wins over repetition, repetition over malformed calls, and malformed calls over room", async () => {
    const bad = { name: "other", input: {} };
    const again = () => scriptedGateway().callTools([call, call, call, bad, bad]).reply("1");
    expect((await run(again(), { rounds: 1 })).diagnostics.forced_final).toBe("rounds");
    expect((await run(again())).diagnostics.forced_final).toBe("repeat");
    expect((await run(scriptedGateway().callTools([{ name: "t", input: { a: "字".repeat(4000) } }, bad, bad]).reply("1"))).diagnostics.forced_final).toBe("malformed");
  });

  it("a gateway omission is distinct from dispatch, and the plain retry cannot overwrite an opened final", async () => {
    expect((await run(scriptedGateway().refuseTools("1"))).diagnostics.drawing).toBe("omitted_by_gateway");
    const models = scriptedGateway().callTools([call]).fail("provider_unavailable", { status: 400 }).reply("1");
    const { diagnostics } = await run(models, { rounds: 1, image: true });
    expect(diagnostics).toMatchObject({ drawing: "invoked", forced_final: "rounds", plain_fallback: true, tool_rounds: 1 });
    expect(models.calls[2]!.tools === undefined).toBe(true);
  });
});
