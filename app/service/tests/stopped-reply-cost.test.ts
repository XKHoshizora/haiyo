import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search-words.ts";
import { costSoFarMicro } from "../src/metering/prices.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway, type Hold } from "./helpers/models.ts";

/**
 * A stop never costs more than what was used (README "Points and metering"): what the finished rounds of a stopped reply read from a
 * prompt cache keeps the cache's price, and of the round the stop cut off, what its vendor said as it began is its input. On the real
 * port, toolbox and database. Every amount is written out: a site model at 100 micro-points an input token, 10 for one read from the
 * cache and 1 000 an output token.
 */
const MODELS = JSON.stringify(JSON.parse(METER_ENV.SITE_MODELS).map((m: object) => ({ ...m, cachedInputMicroPerToken: 10 })));
let gateway = scriptedGateway();
const { app, db } = useApp({
  env: { ...METER_ENV, FREE_DAILY_POINTS: "20", SITE_MODELS: MODELS },
  models: { stream: (...args) => gateway.stream(...args), listModels: (...args) => gateway.listModels(...args) },
  agentWorker: false,
  tools: true,
});
beforeEach(() => void (gateway = scriptedGateway()));
afterEach(() => expect(gateway.pending()).toBe(0));

const FREE = { source: "site", id: "meter_free" } as const;
let n = 0;
async function asked() {
  const owner = await signUp(app, `stopcost${++n}`);
  const agent = await mustCreateAgent(app, owner, { handle: `sc${n}_bot`, model: FREE, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  await say(owner, conv, "上次说的店叫什么？");
  return { owner, agent, conv };
}
const say = async (who: Actor, conv: string, text: string) =>
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sc${++n}` })).status).toBe(201);
/** The run in `conv` stopped by `who`, its owner, once its call `held` hangs. Its id. */
async function stoppedAt(held: Hold, who: Actor, conv: string, worker: AgentWorker = app.agentWorker): Promise<string> {
  const running = worker.runOnce();
  await held.reached;
  const run = await latestRunId(db, conv);
  expect((await api(app, who, "POST", `/api/conversations/${conv}/runs/${run}/stop`)).status).toBe(200);
  await running;
  return run;
}
const record = async (run: string) =>
  (
    await db.query(
      `select outcome, estimated, input_tokens::int as input, output_tokens::int as output, cache_read_tokens as read, cache_write_tokens as written,
              cost_micro::int as cost, (free_micro + balance_micro)::int as charged, forgiven_micro::int as forgiven
         from usage_records where run_id = $1`,
      [run],
    )
  ).rows[0]!;

/** A round that looks something up. Its vendor reported it whole: 200 × 100 + 800 × 10 + 10 × 1 000 = 38 000 micro-points. */
const lookUp = () =>
  gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "店" } }], { usage: { inputTokens: 1000, outputTokens: 10, cachedInputTokens: 800, cacheWriteTokens: 150 } });
/** What the vendor of the round the stop cuts off said as it began. Nothing written: 500 × 100 + 1 500 × 10 = 65 000 micro-points. */
const BEGUN = { inputTokens: 2000, outputTokens: 1, cachedInputTokens: 1500, cacheWriteTokens: 400 };

describe("a reply its owner stops", () => {
  it("whose vendor reports only at the end: keeps the cache's price of the rounds it finished, and takes the round cut off to have read what the round before it had left there", async () => {
    const { owner, conv } = await asked();
    lookUp();
    const run = await stoppedAt(gateway.hang(), owner, conv);
    const r = await record(run);
    // The first round read 800 and wrote 150: the second is taken to have read those 950, as its vendor would have said at its end.
    expect(r).toMatchObject({ outcome: "stopped", estimated: true, output: 10, read: 1750, written: 150, forgiven: 0 });
    // The first round's 38 000 and 950 × 10 = 9 500; the rest of the second round's estimated input at 100.
    expect(r.input).toBeGreaterThan(1950);
    expect(r.cost - (r.input - 1950) * 100).toBe(47_500);
    expect(r.charged).toBe(r.cost);
  });

  it("counts for the round cut off what its vendor said as it began, in place of our estimate", async () => {
    const { owner, conv } = await asked();
    lookUp();
    const run = await stoppedAt(gateway.hang(BEGUN), owner, conv);
    // 38 000 + 65 000 = 103 000; the input 1 000 + 2 000, of it read 800 + 1 500 and written 150 + 400.
    expect(await record(run)).toEqual({ outcome: "stopped", estimated: true, input: 3000, output: 10, read: 2300, written: 550, cost: 103_000, charged: 103_000, forgiven: 0 });
  });

  it("of one call alone: the same, with the estimate of the words that came", async () => {
    const { db: pool, config, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox: null });
    const worker = createAgentWorker({ port, models: app.deps.models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    const { conv } = await asked();
    const held = gateway.hangAfter("abc", "", BEGUN);
    const running = worker.runOnce();
    expect((await held.reached).tools).toBeUndefined();
    const run = await latestRunId(db, conv);
    port.requestStop(run);
    await running;
    // 65 000 and one token of words at 1 000.
    expect(await record(run)).toEqual({ outcome: "stopped", estimated: true, input: 2000, output: 1, read: 1500, written: 400, cost: 66_000, charged: 66_000, forgiven: 0 });
  });

  it("in a group, answering somebody else: settled the same way", async () => {
    const { owner, agent } = await asked();
    gateway.reply("叫小满。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const member = await signUp(app, `stopcost${++n}`);
    const g = await group(app, owner, "周末", [member, await signUp(app, `stopcost${++n}`)]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(member, g, `@${agent.handle} 店叫什么？`);
    lookUp();
    const run = await stoppedAt(gateway.hang(BEGUN), owner, g);
    expect((await db.query("select lane from agent_runs where id = $1", [run])).rows).toEqual([{ lane: "others" }]);
    // 38 000 + 65 000, as in its own conversation.
    expect(await record(run)).toEqual({ outcome: "stopped", estimated: true, input: 3000, output: 10, read: 2300, written: 550, cost: 103_000, charged: 103_000, forgiven: 0 });
  });
});

it("between two rounds, a reply one of whose rounds reported nothing has cost what it would be charged: the cache's price where it was reported", () => {
  const price = { inputMicroPerToken: 100, outputMicroPerToken: 1000, cachedInputMicroPerToken: 10 };
  // 2 200 × 100 + 800 × 10 + 20 × 1 000.
  expect(costSoFarMicro(price, null, { inputChars: 3000, outputChars: 20, cachedInputTokens: 800 })).toBe(248_000n);
});
