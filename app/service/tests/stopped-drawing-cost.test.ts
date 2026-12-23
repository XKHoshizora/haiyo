import { beforeEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import { SEND_FILE } from "../src/agents/tools/send-file-words.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import { SEARCH_WEB } from "../src/agents/tools/web/words.ts";
import type { ImageEngine, ImageOutcome } from "../src/images/engine.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A stop while a picture or a file was being made forgives the round that was making it, and the picture; everything the reply had
 * finished by then — its other rounds, the searches that answered — is charged as in any stopped reply, whatever it had said before and
 * wherever it was asked (README "Forgiveness"). On the real port, toolbox, worker and database, with fake engines. Every amount is written out: a site model at 100 micro-points an input token and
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
/** An owner who asked their Agent for a picture, in its own conversation or in a group. */
async function asked(place: "own" | "group" = "own"): Promise<{ owner: Actor; conv: string }> {
  const owner = await signUp(app, `drawcost${++n}`);
  const agent = await mustCreateAgent(app, owner, { handle: `dc${n}_bot`, model: { source: "site", id: "meter_free" }, persona: "简短地回答。" });
  const conv = place === "own" ? (agent.conversationId as string) : await group(app, owner, "周末", [await signUp(app, `drawcost${n}_a`), await signUp(app, `drawcost${n}_b`)]);
  if (place === "group") expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: agent.id })).status).toBe(201);
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: place === "own" ? "画一只猫" : `@dc${n}_bot 画一只猫`, clientTxn: `dc${n}` })).status).toBe(201);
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
const search = (text = "") => gateway.callTools([{ name: SEARCH_WEB, input: { query: "橘猫 品种" } }], { text, usage: { inputTokens: 1000, outputTokens: 10 } });
/** 2 000 × 100 + 20 × 1 000 = 220 000. */
const draw = (text = "") => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只在雨里的橘猫" } }], { text, usage: { inputTokens: 2000, outputTokens: 20 } });
/** Runs the reply of `conv` and stops it once its picture is being drawn. */
async function stoppedWhileDrawing(owner: Actor, conv: string): Promise<void> {
  let drawing!: () => void;
  const reached = new Promise<void>((r) => (drawing = r));
  draws = (signal) => {
    drawing();
    return new Promise((done) => signal.addEventListener("abort", () => done({ kind: "unknown", reason: "aborted" }), { once: true }));
  };
  const running = app.agentWorker.runOnce();
  await reached;
  await stop(owner, conv);
  await running;
}

describe("a reply stopped after it asked for a picture or a file", () => {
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

  it.each([
    ["having said nothing", "own", "", ""],
    ["having said nothing", "group", "", ""],
    ["having said it would look something up", "own", "我先查一下。", ""],
    ["having said it would look something up", "group", "我先查一下。", ""],
    ["having said it would draw", "own", "", "我来画一只。"],
    ["having said it would draw", "group", "", "我来画一只。"],
  ] as const)("whose drawing the stop cut off, %s (%s): the round that asked for it and the picture are forgiven; the round before and its search are charged", async (_said, place, beforeSearch, beforeDrawing) => {
    const { owner, conv } = await asked(place);
    search(beforeSearch);
    draw(beforeDrawing);
    await stoppedWhileDrawing(owner, conv);
    // 110 000 + 770 350 = 880 350 charged; the asking round's 220 000 forgiven: 1 100 350 in all. The picture's 6 000 000 were never taken.
    expect(await settled(owner, conv)).toEqual({ outcome: "stopped", input: 3000, output: 30, cost: 1_100_350, web: 770_350, charged: 880_350, forgiven: 220_000, pictures: 0, freeUsed: 880_350 });
  });

  it("whose earlier file was refused: that round had ended, so it and the search are charged, and only the drawing's round is forgiven", async () => {
    const { owner, conv } = await asked();
    search();
    // 1 500 × 100 + 15 × 1 000 = 165 000: a kind of file that is not sent.
    gateway.callTools([{ name: SEND_FILE, input: { name: "猫.exe", content: "喵" } }], { usage: { inputTokens: 1500, outputTokens: 15 } });
    draw();
    await stoppedWhileDrawing(owner, conv);
    // 110 000 + 770 350 + 165 000 = 1 045 350 charged; the drawing's round 220 000 forgiven: 1 265 350 in all.
    expect(await settled(owner, conv)).toEqual({ outcome: "stopped", input: 4500, output: 45, cost: 1_265_350, web: 770_350, charged: 1_045_350, forgiven: 220_000, pictures: 0, freeUsed: 1_045_350 });
  });

  it("while it was still writing the file: that round is forgiven, as one whose file was being made; the search before it is charged", async () => {
    const { owner, conv } = await asked();
    search();
    // 3 000 × 100 = 300 000, said as it began.
    const writing = gateway.hangWriting(SEND_FILE, { inputTokens: 3000, outputTokens: 1 });
    const running = app.agentWorker.runOnce();
    await writing.reached;
    await stop(owner, conv);
    await running;
    // 880 350 as above; 300 000 forgiven: 1 180 350 in all.
    expect(await settled(owner, conv)).toEqual({ outcome: "stopped", input: 4000, output: 10, cost: 1_180_350, web: 770_350, charged: 880_350, forgiven: 300_000, pictures: 0, freeUsed: 880_350 });
  });
});
