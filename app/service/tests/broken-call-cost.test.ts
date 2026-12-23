import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search-words.ts";
import { siteSpend } from "../src/metering/site-spend.ts";
import { createModelGateway, type ModelGateway } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { METER_ENV } from "./helpers/metering.ts";
import { cannedStream, protocolStub, scriptedGateway, STUB_MODEL, type ProtocolStub } from "./helpers/models.ts";

/**
 * A round that ended without its person wanting it — its vendor broke off, or our time limit cut it — before any text or thinking had come
 * costs them nothing (README "Forgiveness"), whatever its vendor had said it read by then; nor do the automatic retries after it. What
 * was finished before it stays charged. The vendor bills the site all the same: the site's own spending counts it. On the
 * real port, toolbox and database. Every amount is written out: a site model at 100 micro-points an input token, 10 for one read from
 * the cache and 1 000 an output token.
 */
const MODELS = JSON.stringify(JSON.parse(METER_ENV.SITE_MODELS).map((m: object) => ({ ...m, cachedInputMicroPerToken: 10 })));
let gateway: ModelGateway = scriptedGateway();
const { app, db } = useApp({
  // Retries that wait for nothing: they are run here one after another.
  env: { ...METER_ENV, FREE_DAILY_POINTS: "20", SITE_MODELS: MODELS, AGENTS: JSON.stringify({ autoRetryDelaysMs: [0, 0] }) },
  models: { stream: (...args) => gateway.stream(...args), listModels: (...args) => gateway.listModels(...args) },
  agentWorker: false,
  tools: true,
});
let stub: ProtocolStub;
beforeAll(async () => void (stub = await protocolStub()));
afterAll(() => stub.close());
beforeEach(() => stub.reset());

const FREE = { source: "site", id: "meter_free" } as const;
let n = 0;
async function asked() {
  const owner = await signUp(app, `brokecost${++n}`);
  const agent = await mustCreateAgent(app, owner, { handle: `bc${n}_bot`, model: FREE, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  await say(owner, conv, "上次说的店叫什么？");
  return { owner, agent, conv };
}
const say = async (who: Actor, conv: string, text: string) =>
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `bc${++n}` })).status).toBe(201);
const records = async (conv: string) =>
  (
    await db.query(
      `select u.outcome, u.estimated, u.input_tokens::int as input, u.output_tokens::int as output, u.cache_read_tokens as read,
              u.cost_micro::int as cost, (u.free_micro + u.balance_micro)::int as charged, u.forgiven_micro::int as forgiven
         from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 order by u.created_at, u.id`,
      [conv],
    )
  ).rows;
const freeUsed = async (who: Actor) =>
  (await db.query<{ used: number }>("select coalesce(sum(used_micro), 0)::int as used from free_usage where owner_id = $1", [who.id])).rows[0]!.used;
/** What the site spent on its models today, in micro-USD (a micro-USD is 1 000 micro-points). */
const siteModels = async () => (await siteSpend(db, app.deps.config, new Date()))[0]?.parts.models ?? 0n;

/** The real gateway, every call of it to the stub as an Anthropic deployment, or as an OpenAI-compatible relay. */
function real(protocol: "anthropic" | "openai_chat" = "anthropic"): ModelGateway {
  const real = createModelGateway({ calls: createSlots(4), allowInsecureLocal: true });
  return {
    stream: (call, opening) => real.stream({ ...call, protocol, baseUrl: stub.baseUrl, keyOrigins: [new URL(stub.baseUrl).origin], apiKey: "stub", model: STUB_MODEL }, opening),
    listModels: async () => [],
  };
}
/**
 * The vendor takes the request, says it read 500 tokens and 1 500 from its cache (its count of output is 1 before a word), then is
 * overloaded: at once, or once a tool call was opened and half its input had come.
 */
const breaksAfter = (what: "its start" | "half a tool call") =>
  stub.answer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const events = cannedStream("anthropic", "tool").split("\n\n");
    const last = events.findIndex((e) => e.startsWith(what === "its start" ? "event: message_start" : "event: content_block_delta"));
    const sent = events.slice(0, last + 1).map((e) => e.replace('"input_tokens":11,', '"input_tokens":500,"cache_creation_input_tokens":0,"cache_read_input_tokens":1500,'));
    res.end([...sent, `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } })}`, ""].join("\n\n"));
  });
/** An OpenAI-compatible relay that closes without a finish, having counted 2 000 tokens read, 1 500 of them from a cache, and `written`. */
const closesEarly = (text: string, written: number) =>
  stub.answer((_req, res) => {
    const chunk = (fields: object) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: STUB_MODEL, ...fields })}\n\n`;
    const usage = { prompt_tokens: 2000, completion_tokens: written, total_tokens: 2000 + written, prompt_tokens_details: { cached_tokens: 1500 } };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunk({ choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] }) + chunk({ choices: [], usage }));
  });

describe("a call that broke before any text or thinking had come", () => {
  it.each(["its start", "half a tool call"] as const)("(after %s) costs its person nothing, nor does either automatic retry that breaks the same way; the site's spending counts all three", async (after) => {
    const { owner, conv } = await asked();
    gateway = real();
    breaksAfter(after);
    for (let i = 0; i < 3; i++) expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(stub.requests).toHaveLength(3);
    // Each 500 × 100 + 1 500 × 10 = 65 000 micro-points: three are 195 000, which is 195 micro-USD.
    const free = { outcome: "failed", estimated: false, input: 2000, output: 0, read: 1500, cost: 65_000, charged: 0, forgiven: 65_000 };
    expect(await records(conv)).toEqual([free, free, free]);
    expect(await freeUsed(owner)).toBe(0);
    expect(await siteModels()).toBe(195n);
  });

  it("though its vendor counted it only as it broke off: the count is the site's cost", async () => {
    const { owner, conv } = await asked();
    gateway = real("openai_chat");
    closesEarly("", 0);
    expect(await app.agentWorker.runOnce()).toBe(true);
    // 500 × 100 + 1 500 × 10 = 65 000.
    expect(await records(conv)).toEqual([{ outcome: "failed", estimated: false, input: 2000, output: 0, read: 1500, cost: 65_000, charged: 0, forgiven: 65_000 }]);
    expect(await freeUsed(owner)).toBe(0);
    expect(await siteModels()).toBe(65n);
  });

  it("once words had come, is charged what its vendor counted as it broke off", async () => {
    const { owner, conv } = await asked();
    gateway = real("openai_chat");
    closesEarly("叫小满", 3);
    expect(await app.agentWorker.runOnce()).toBe(true);
    // 65 000 and three tokens written at 1 000: 68 000.
    expect(await records(conv)).toEqual([{ outcome: "failed", estimated: false, input: 2000, output: 3, read: 1500, cost: 68_000, charged: 68_000, forgiven: 0 }]);
    expect(await freeUsed(owner)).toBe(68_000);
  });

  it("after a round that finished with its output counted as 0, leaves that round to pay", async () => {
    const { owner, conv } = await asked();
    gateway = scriptedGateway()
      .callTools([{ name: SEARCH_MESSAGES, input: { query: "店" } }], { usage: { inputTokens: 280, outputTokens: 0 } })
      .fail("provider_unavailable", { begun: { inputTokens: 2000, outputTokens: 1, cachedInputTokens: 1500 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    // 280 × 100 = 28 000 charged; the second round's 65 000 the site's: 93 000 in all.
    expect(await records(conv)).toEqual([{ outcome: "failed", estimated: false, input: 2280, output: 0, read: 1500, cost: 93_000, charged: 28_000, forgiven: 65_000 }]);
    expect(await freeUsed(owner)).toBe(28_000);
  });

  it("cut by our time limit, in a reply with tools: the same, with what its vendor said as it began, else with our estimate", async () => {
    for (const begun of [{ inputTokens: 2000, outputTokens: 1, cachedInputTokens: 1500 }, undefined]) {
      const { owner, conv } = await asked();
      const scripted = scriptedGateway().callTools([{ name: SEARCH_MESSAGES, input: { query: "店" } }], { usage: { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 800 } });
      scripted.hang(begun);
      gateway = scripted;
      const { config } = app.deps;
      const worker = createAgentWorker({ port: app.agentPort, models: app.deps.models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: { ...config.tools, runTimeoutMs: 1_000 } });
      expect(await worker.runOnce()).toBe(true);
      const [r] = await records(conv);
      expect([r.outcome, r.output, r.charged]).toEqual(["failed", 10, 38_000]);
      // The first round's 38 000 charged. The one the time cut off: 65 000 of the site's; or, nothing reported, its estimated input.
      if (begun) expect(r).toMatchObject({ input: 3000, cost: 103_000, forgiven: 65_000 });
      else expect([r.estimated, r.input > 1000, r.forgiven > 0, r.cost - r.forgiven]).toEqual([true, true, true, 38_000]);
      expect(await freeUsed(owner)).toBe(38_000);
    }
  });

  it("in a later round leaves only the rounds that answered to pay", async () => {
    const { owner, conv } = await asked();
    gateway = scriptedGateway()
      .callTools([{ name: SEARCH_MESSAGES, input: { query: "店" } }], { usage: { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 800 } })
      .fail("provider_unavailable", { begun: { inputTokens: 2000, outputTokens: 1, cachedInputTokens: 1500 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    // The first round 200 × 100 + 800 × 10 + 10 × 1 000 = 38 000, charged; the second 65 000, the site's: 103 000 in all.
    expect(await records(conv)).toEqual([{ outcome: "failed", estimated: false, input: 3000, output: 10, read: 2300, cost: 103_000, charged: 38_000, forgiven: 65_000 }]);
    expect(await freeUsed(owner)).toBe(38_000);
    expect(await siteModels()).toBe(103n);
  });

  it("in a group, answering somebody else: the same", async () => {
    const { owner, agent } = await asked();
    gateway = scriptedGateway().reply("叫小满。", { usage: { inputTokens: 10, outputTokens: 1 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const member = await signUp(app, `brokecost${++n}`);
    const g = await group(app, owner, "周末", [member, await signUp(app, `brokecost${++n}`)]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(member, g, `@${agent.handle} 店叫什么？`);
    gateway = scriptedGateway()
      .callTools([{ name: SEARCH_MESSAGES, input: { query: "店" } }], { usage: { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 800 } })
      .fail("provider_unavailable", { begun: { inputTokens: 2000, outputTokens: 1, cachedInputTokens: 1500 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await db.query("select lane from agent_runs where id = $1", [await latestRunId(db, g)])).rows).toEqual([{ lane: "others" }]);
    expect(await records(g)).toEqual([{ outcome: "failed", estimated: false, input: 3000, output: 10, read: 2300, cost: 103_000, charged: 38_000, forgiven: 65_000 }]);
  });
});
