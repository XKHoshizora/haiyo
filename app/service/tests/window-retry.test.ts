import { expect, it, vi } from "vitest";
import type { AgentPort, Prepared } from "../src/agents/runtime/port.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { InputTooLong, MAX_SENDS, ModelError, RecordingRefused, type ModelEvent, type ModelGateway, type SendBudget } from "../src/models/gateway.ts";

const noop = () => {};
const nothing = async () => {};
const tool = { name: "t", description: "", parameters: { type: "object", properties: {} } };

async function run(options: { tools?: boolean; again?: boolean; started?: ModelEvent; ordinary?: boolean; eligible?: boolean; later?: boolean; expired?: boolean; chat?: boolean } = {}) {
  const smaller = vi.fn(async () => {
    if (options.expired) vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000_000);
    return plan(5024);
  });
  function plan(cap: number): Prepared {
    return {
      call: { baseUrl: "", apiKey: "", model: "m", system: "", protocol: "openai_chat", messages: [], maxOutputTokens: cap, reasoning: "max" },
      inputChars: 1, tools: options.tools ? [tool] : [],
      toolRun: options.tools ? {
        perTool: {}, kinds: { t: "search" }, contextTokens: 16000, fixedTokens: 0, ratio: 1, planRatio: 1, planned: 1, limit: 10000,
      } : null,
    };
  }
  const begin = vi.fn(async () => ({ ...plan(9024), ...(options.chat ? { retryOnChat: smaller } : options.eligible === false ? {} : { retryWindow: smaller }) }));
  const finish = vi.fn(nothing);
  const post = vi.fn(async () => "posted" as const);
  const port: AgentPort = {
    claimNext: async () => ({ id: "r", agentId: "a", ownerId: "o", conversationId: "c" }), begin,
    emit: noop, acknowledge: async () => "posted", post, finish, release: nothing, progressed: nothing,
    shouldStop: () => false, activity: noop, toolsWorked: nothing, toolsUnusable: nothing,
    tool: async () => ({ activity: "search", output: {} }), extend: async () => "ok",
  };
  const sent: number[] = [];
  const budgets: Array<SendBudget | undefined> = [];
  const models: Pick<ModelGateway, "stream"> = {
    async *stream(request) {
      sent.push(request.maxOutputTokens);
      budgets.push(request.sends);
      if (request.sends) request.sends.left -= 1;
      if (options.later && sent.length === 1) {
        yield { type: "finish", truncated: false, usage: null, assistant: [], toolCalls: [{ id: "1", name: "t", input: {} }] };
        return;
      }
      if (options.started) yield options.started;
      if (options.ordinary) throw new ModelError("provider_unavailable", 400);
      if (sent.length === 1 || options.again || options.later) throw options.chat ? new RecordingRefused(400) : new InputTooLong(400);
      yield { type: "text", delta: "1" };
      yield { type: "finish", usage: null, truncated: false, assistant: [], toolCalls: [] };
    },
  };
  const worker = createAgentWorker({
    port, models, runTimeoutMs: 60_000, maxRunsInFlight: 1, background: false, log: { info: noop, warn: noop, error: noop },
  });
  expect(await worker.runOnce()).toBe(true);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
  return { sent, smaller, post, budgets };
}

it.each([[false, false], [true, false], [false, true], [true, true]])("the plan made again (tools %s, on Chat %s) goes on with the first call's sends: three in all", async (tools, chat) => {
  const { sent, budgets } = await run({ tools, chat });
  expect(sent).toEqual([9024, 5024]);
  expect(budgets[0]).toBeDefined();
  expect(budgets[1]).toBe(budgets[0]);
  expect(budgets[0]!.left).toBe(MAX_SENDS - 2);
});

it.each([true, false])("a first refusal gets one new plan on the same admission, with tools offered %s", async (tools) => {
  const { sent, smaller, post } = await run({ tools });
  expect(sent).toEqual([9024, 5024]);
  expect(smaller).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledTimes(1);
});

it("the smaller plan cannot restart a reply whose clock has already run out", async () => {
  try {
    const { sent } = await run({ expired: true });
    expect(sent).toEqual([9024]);
  } finally {
    vi.restoreAllMocks();
  }
});

it("a second refusal ends the reply without another retry", async () => {
  const { sent, smaller, post } = await run({ again: true });
  expect(sent).toEqual([9024, 5024]);
  expect(smaller).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
});

it("a refusal after any event cannot replay the reply, even without visible text", async () => {
  for (const started of [
    { type: "text", delta: "1" }, { type: "reasoning", delta: "1" },
    { type: "tool_call", call: { id: "1", name: "t", input: {} } }, { type: "replay_lowered" },
  ] satisfies ModelEvent[]) expect((await run({ started, tools: true })).sent.length).toBe(1);
});

it("leaves other failures, fixed sizes and later tool rounds to their ordinary endings", async () => {
  expect((await run({ ordinary: true })).sent.length).toBe(1);
  expect((await run({ eligible: false })).sent.length).toBe(1);
  expect((await run({ later: true, tools: true })).smaller).not.toHaveBeenCalled();
});
