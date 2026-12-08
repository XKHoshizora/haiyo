import { describe, expect, it } from "vitest";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Pictures in chat, IMG-2 — a reply that ends badly around a picture the site has already paid for: its owner's stop lands while the
 * picture is being stored, or its final post fails after it was stored. Before, the run's end discarded the picture (the site paid, the
 * owner got nothing). Now the worker waits for the picture call it abandoned, and a reply that carries a picture whose post failed is
 * ended as recovery ends a run: the picture reaches the conversation, charged exactly once. On the real port, toolbox, worker and
 * database, with the scripted chat model and a fake image engine.
 *
 * (The stop's test is LAST: the reply it stops ends after its tool round, with no call answering that round — a scripted gateway models
 * one answer at a time, and a later reply on it would be taken for one that left its steps out.)
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "20", SITE_TIMEZONE: "Asia/Shanghai", IMAGES: JSON.stringify(IMAGES) };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(64, 48) }) };
const gateway = scriptedGateway();
const { app, db } = useApp({ env: ENV, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

async function asked(name: string): Promise<{ owner: Actor; agentId: string; conv: string }> {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
  const conv = agent.conversationId as string;
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只猫", clientTxn: `ie-${name}` })).status).toBe(201);
  return { owner, agentId: agent.id as string, conv };
}
const fromAgent = async (owner: Actor, conv: string, agentId: string): Promise<Array<{ text: string; attachment?: unknown; stopped?: boolean }>> =>
  (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: { senderId: string }) => m.senderId === agentId);
const records = async (conv: string) => (await db.query("select state, (free_micro + balance_micro)::text as charged from image_generations where conversation_id = $1", [conv])).rows;
const runOf = async (conv: string) => (await db.query("select status, error from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0];
const draw = () => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只在雨里的橘猫" } }], { text: "好的，我来画。" });

describe("a reply ending around a picture the site has paid for", () => {
  it("its final post fails after the picture is stored: the run is ended as recovery ends one — the picture posted alone, charged once, the run done", async () => {
    const { owner, agentId, conv } = await asked("ie_post_fails");
    draw();
    gateway.reply("画好了。");
    const port = app.agentPort;
    port.post = () => Promise.reject(new Error("Connection terminated unexpectedly"));
    try {
      await app.agentWorker.runOnce();
    } finally {
      delete (port as { post?: unknown }).post;
    }
    expect((await fromAgent(owner, conv, agentId)).map((m) => [m.text, Boolean(m.attachment)])).toEqual([
      ["好的，我来画。", false],
      ["", true],
    ]);
    expect(await records(conv)).toEqual([{ state: "captured", charged: "6000000" }]);
    expect(await runOf(conv)).toEqual({ status: "done", error: null });
    // The picture's 6 points; the reply's own words, lost by our failure, cost nothing (as recovery forgives a run it ends).
    const used = (await db.query<{ used: string }>("select coalesce(sum(used_micro), 0)::text as used from free_usage where owner_id = $1", [owner.id])).rows[0]!.used;
    expect(used).toBe("6000000");
    expect(gateway.pending()).toBe(0);
  });

  it("its owner's stop lands while the picture's storing transaction runs (its bytes are in the store): the worker waits for the call it abandoned — the stopped reply carries the picture, charged once", async () => {
    const { owner, agentId, conv } = await asked("ie_stop");
    draw();
    const runId = await latestRunId(db, conv);
    // Once the picture's bytes are written, the run's row is held by the test, so that the picture's storing transaction (which locks
    // it) is under way, waiting, when the stop comes; the test lets go once the worker has abandoned the call. (A stop that lands while
    // the bytes are still being WRITTEN cuts the write: image-bound.test.ts.)
    const pictures = app.deps.pictures!;
    const real = pictures.blobs;
    let letGo!: () => void;
    const released = new Promise<void>((r) => (letGo = r));
    let holding!: () => void;
    const held = new Promise<void>((r) => (holding = r));
    let holder: Promise<void> | undefined;
    const isPicture = (body: unknown) => Buffer.isBuffer(body) && body.subarray(0, 4).toString("latin1") === "RIFF";
    pictures.blobs = {
      put: async (key, body, call) => {
        const written = await real.put(key, body, call);
        if (isPicture(body)) {
          holder = db.tx(async (t) => {
            await t.query("select 1 from agent_runs where id = $1 for update", [runId]);
            holding();
            await released;
          });
          await held;
        }
        return written;
      },
      get: real.get.bind(real),
      delete: real.delete.bind(real),
    };
    // The call's own signal, as the worker hands it to the port: aborted once the worker has abandoned the call.
    const port = app.agentPort;
    const tool = port.tool.bind(port);
    let signal: AbortSignal | undefined;
    port.tool = (run, call, s, until) => ((signal = s), tool(run, call, s, until));
    try {
      const running = app.agentWorker.runOnce();
      await held;
      // The stop route's step after its transaction (runs.ts `stopRun` kept it in the row): this process's attempt stops.
      port.stopAsked(runId);
      for (let i = 0; signal?.aborted !== true; i++) {
        if (i > 200) throw new Error("the worker never abandoned the call");
        await new Promise((r) => setTimeout(r, 10));
      }
      letGo();
      await holder;
      await running;
    } finally {
      letGo();
      pictures.blobs = real;
      delete (port as { tool?: unknown }).tool;
    }
    expect((await fromAgent(owner, conv, agentId)).map((m) => [m.text, Boolean(m.attachment), m.stopped === true])).toEqual([
      ["好的，我来画。", false, false],
      ["", true, true],
    ]);
    expect(await records(conv)).toEqual([{ state: "captured", charged: "6000000" }]);
    expect(await runOf(conv)).toEqual({ status: "stopped", error: null });
    expect(gateway.pending()).toBe(0);
  });
});
