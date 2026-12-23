import { beforeEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import { SEARCH_WEB } from "../src/agents/tools/web/words.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A stop that cuts a drawing off forgives the round that asked for the picture, and the picture; everything the reply had finished by
 * then — its other rounds, the searches that answered — is charged as in any stopped reply (README "Forgiveness"). On the real port,
 * toolbox, worker and database, with fake engines. Every amount is written out: a site model at 100 micro-points an input token and
 * 1 000 an output token, a search at 770 350, a picture at 6 000 000.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "METER_UPSTREAM_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
let gateway = scriptedGateway();
let draws: (signal: AbortSignal) => Promise<ImageOutcome>;
const imageEngine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: (_prompt, { signal }) => draws(signal) };
const webEngine: WebEngine = { name: "fake", searchWeb: async () => ({ results: [{ url: "https://news.example.com/a", title: "标题", snippet: "摘要", age: "2026-11-20T08:00:00Z" }] }) };
const { app, db } = useApp({
  env: { ...METER_ENV, FREE_DAILY_POINTS: "20", IMAGES: JSON.stringify(IMAGES), TOOLS: JSON.stringify({ web: { enabled: true, pointsMicroPerSearch: 770_350 } }) },
  models: { stream: (...args) => gateway.stream(...args), listModels: (...args) => gateway.listModels(...args) },
  agentWorker: false,
  tools: true,
  imageEngine,
  webEngine,
});
beforeEach(() => void (gateway = scriptedGateway()));

let n = 0;
async function asked(): Promise<{ owner: Actor; conv: string }> {
  const owner = await signUp(app, `drawcost${++n}`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "meter_free" }, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只猫", clientTxn: `dc${n}` })).status).toBe(201);
  return { owner, conv };
}
const stop = async (owner: Actor, conv: string) =>
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/${await latestRunId(db, conv)}/stop`)).status).toBe(200);
const settled = async (owner: Actor, conv: string) => ({
  ...(
    await db.query(
      `select u.outcome, u.input_tokens::int as input, u.output_tokens::int as output, u.cost_micro::int as cost, u.web_micro::int as web, u.free_micro::int as charged, u.forgiven_micro::int as forgiven
         from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1`,
      [conv],
    )
  ).rows[0],
  pictures: (await db.query("select coalesce(sum(free_micro + balance_micro), 0)::int as n from image_generations where conversation_id = $1", [conv])).rows[0].n,
  freeUsed: (await db.query("select coalesce(sum(used_micro), 0)::int as n from free_usage where owner_id = $1", [owner.id])).rows[0].n,
});
/** 1 000 × 100 + 10 × 1 000 = 110 000. */
const search = () => gateway.callTools([{ name: SEARCH_WEB, input: { query: "橘猫 品种" } }], { usage: { inputTokens: 1000, outputTokens: 10 } });
/** 2 000 × 100 + 20 × 1 000 = 220 000. */
const draw = () => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只在雨里的橘猫" } }], { usage: { inputTokens: 2000, outputTokens: 20 } });

describe("a reply stopped after it asked for a picture", () => {
  it("whose drawing had ended before the stop: every round and the search are charged", async () => {
    const { owner, conv } = await asked();
    draws = async () => ({ kind: "refused", category: "other" });
    draw();
    search();
    // 3 000 × 100 = 300 000, said as it began; nothing written.
    const third = gateway.hang({ inputTokens: 3000, outputTokens: 1 });
    const running = app.agentWorker.runOnce();
    await third.reached;
    await stop(owner, conv);
    await running;
    // 220 000 + 110 000 + 300 000 = 630 000, and the search's 770 350: 1 400 350.
    expect(await settled(owner, conv)).toEqual({ outcome: "stopped", input: 6000, output: 30, cost: 1_400_350, web: 770_350, charged: 1_400_350, forgiven: 0, pictures: 0, freeUsed: 1_400_350 });
  });

  it("whose drawing the stop cut off: the round that asked for it and the picture are forgiven; the round before and its search are charged", async () => {
    const { owner, conv } = await asked();
    let drawing!: () => void;
    const reached = new Promise<void>((r) => (drawing = r));
    draws = (signal) => {
      drawing();
      return new Promise((done) => signal.addEventListener("abort", () => done({ kind: "unknown", reason: "aborted" }), { once: true }));
    };
    search();
    draw();
    const running = app.agentWorker.runOnce();
    await reached;
    await stop(owner, conv);
    await running;
    // 110 000 + 770 350 = 880 350 charged; the asking round's 220 000 forgiven: 1 100 350 in all. The picture's 6 000 000 were never taken.
    expect(await settled(owner, conv)).toEqual({ outcome: "stopped", input: 3000, output: 30, cost: 1_100_350, web: 770_350, charged: 880_350, forgiven: 220_000, pictures: 0, freeUsed: 880_350 });
  });
});
