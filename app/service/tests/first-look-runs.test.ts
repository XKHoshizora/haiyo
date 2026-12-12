import { afterEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import * as looks from "../src/agents/set-look.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * The two doors to a first picture meet at the real post. Count the vendor calls and the ledger rows independently: a second
 * request that happened to end for free would be as wrong here as two charges. The model and picture engine are stand-ins.
 */
const images = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 25_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const models = JSON.parse(SITE_ENV.SITE_MODELS).map((m: { id: string }) => ({ ...m, tier: "free", tools: m.id === "fast", vision: true }));
const gateway = scriptedGateway();
let draws = 0;
let refuse = false;
let beforeReturn: (() => Promise<void>) | undefined;
const engine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate() {
    draws++;
    await beforeReturn?.();
    return refuse ? { kind: "refused", category: "safety" } : { kind: "made", bytes: await plainPng(96, 128) };
  },
};
const { app, db } = useApp({
  env: { ...SITE_ENV, SITE_MODELS: JSON.stringify(models), IMAGES: JSON.stringify(images), FREE_DAILY_POINTS: "100" },
  agentWorker: false,
  greeting: true,
  tools: true,
  models: gateway,
  judge: null,
  imageEngine: engine,
});
afterEach(() => {
  vi.restoreAllMocks();
  expect(gateway.pending()).toBe(0);
  draws = 0;
  refuse = false;
  beforeReturn = undefined;
});
const fast = { source: "site", id: "fast" };
let n = 0;
async function created(over: Record<string, unknown> = {}) {
  const owner = await signUp(app, `first_${++n}`);
  const agent = await mustCreateAgent(app, owner, { model: fast, persona: "爱看海。", intro: "潮汐", field: "航海", lookPoints: "25", ...over });
  return { owner, id: agent.id as string, conv: agent.conversationId as string };
}
type Made = Awaited<ReturnType<typeof created>>;
async function upload(a: Made) {
  return (await app.inject({ method: "PUT", url: `/api/agents/${a.id}/look`, headers: { cookie: a.owner.cookie, "content-type": "image/png" }, payload: await plainPng(128, 96) })).statusCode;
}
const read = async (a: Made) => (await api(app, a.owner, "GET", `/api/agents/${a.id}?firstLook=1`)).json;
async function answer(a: Made, text: string, replyToSeq?: number) {
  expect((await api(app, a.owner, "POST", `/api/conversations/${a.conv}/messages`, { clientTxn: `first${++n}`, text, replyToSeq })).status).toBe(201);
}
async function run() {
  const at = gateway.calls.length;
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls[at]!;
}
const picture = (extra: Record<string, unknown> = {}) => gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一幅半身肖像", ...extra } }]).reply("好了。");
const reply = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);
async function confirm(a: Made) {
  await answer(a, "商量一下设定");
  gateway.reply("看看这份提议。\n<af-persona>喜欢看海。</af-persona>");
  await run();
  const card = await reply(a.owner, a.conv);
  expect((await api(app, a.owner, "POST", `/api/agents/${a.id}/proposals/${card.proposal.id}/confirm`, {})).status).toBe(200);
  gateway.reply("现在可以出发了。想看看我的自画像吗？");
  return run();
}
async function interviewing() {
  const a = await created({ persona: "", intro: "", field: "", lookPoints: undefined });
  gateway.reply("想一起做什么？");
  await run();
  return a;
}
const charged = async () => (await db.query("select 1 from image_generations where state = 'captured' and balance_micro + free_micro = 25000000")).rowCount;

describe("a look at creation", () => {
  it("only the chosen greeting draws, from the profile, once, and the usual writer takes over", async () => {
    const a = await created();
    expect((await read(a)).firstLook).toBe("drawing");
    picture();
    const call = await run();
    expect(call.tools?.map((t) => t.name)).toEqual([GENERATE_IMAGE]);
    expect(["爱看海", "潮汐", "航海"].every((s) => call.system.includes(s))).toBe(true);
    expect(draws).toBe(1);
    expect(await charged()).toBe(1);
    const view = await read(a);
    expect(view.firstLook).toBe("done");
    expect(view.look?.revision).toBe(1);
    expect(view.look?.job).toBe("queued");
    gateway.reply("半身像。");
    expect(await app.lookWriter.runOnce()).toBe(true);
    expect((await read(a)).look?.source).toBe("writer");
    expect(draws).toBe(1);
  });

  it("an ordinary greeting, a stale quote and a model without tools create normally and never spend picture points", async () => {
    for (const [over, status] of [[{ lookPoints: undefined }, undefined], [{ lookPoints: "24" }, "unavailable"], [{ model: { source: "site", id: "thinker" } }, "model_cannot_draw"]] as const) {
      const a = await created(over);
      gateway.reply("你好。");
      expect((await run()).tools?.length ?? 0).toBe(0);
      expect((await read(a)).firstLook).toBe(status);
      expect((await read(a)).look).toBeNull();
    }
    expect(draws).toBe(0);
  });

  it("even a model listed with tools may refuse them at the first call, leaving the Agent and no charge", async () => {
    const a = await created();
    gateway.refuseTools();
    await run();
    expect((await read(a)).firstLook).toBe("model_cannot_draw");
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
  });

  it("a copy lost just after the post is made once on the next sweep, without another drawing or another charge", async () => {
    const a = await created();
    vi.spyOn(looks, "finishFirstLooks").mockRejectedValueOnce(new Error("lost after capture"));
    picture();
    await run();
    expect(await charged()).toBe(1);
    expect((await read(a)).firstLook).toBe("drawing");
    await app.staleRunSweep.run();
    await app.staleRunSweep.run();
    expect((await read(a)).look?.revision).toBe(1);
    expect((await read(a)).firstLook).toBe("done");
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
  });

  it("uploading and then removing a look while the vendor draws wins over the late picture, even after a sweep", async () => {
    const a = await created();
    const changes: number[] = [];
    beforeReturn = async () => {
      changes.push(await upload(a));
      changes.push((await api(app, a.owner, "DELETE", `/api/agents/${a.id}/look?rev=1`)).status);
    };
    picture();
    await run();
    expect(changes).toEqual([200, 200]);
    await looks.finishFirstLooks(app);
    expect((await read(a)).firstLook).toBe("not_set");
    expect((await read(a)).look).toBeNull();
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
  });

  it("a refusal leaves the Agent with no picture, no charge and no second try", async () => {
    refuse = true;
    const a = await created();
    picture();
    await run();
    expect((await read(a)).firstLook).toBe("failed");
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(1);
    expect(await charged()).toBe(0);
  });

  it("an owner without room for a picture still gets the Agent", async () => {
    const a = await created();
    await db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2, 90000000)", [a.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    picture();
    await run();
    expect((await read(a)).firstLook).toBe("no_points");
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(0);
  });

  it("only the first confirmation carries the question and the price, and a yes sets the reply picture without a tap", async () => {
    const a = await interviewing();
    const asked = await confirm(a);
    expect(asked.system.includes("还没有形象")).toBe(true);
    expect(asked.tools?.length ?? 0).toBe(0);
    expect((await reply(a.owner, a.conv)).lookOffer).toBe("25");
    expect(draws).toBe(0);
    await answer(a, "好呀！");
    picture({ as_look: true });
    await run();
    expect((await read(a)).look?.revision).toBe(1);
    expect(await charged()).toBe(1);
    expect(draws).toBe(1);
  });

  it("a yes quoting an earlier message answers that message even when it immediately follows the invitation", async () => {
    const a = await interviewing();
    const earlier = await reply(a.owner, a.conv);
    await confirm(a);
    await answer(a, "好呀", earlier.seq);
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    expect(await charged()).toBe(0);
    expect((await read(a)).look).toBeNull();
  });

  it("an upload before the first confirmation leaves no invitation", async () => {
    const a = await interviewing();
    expect(await upload(a)).toBe(200);
    await confirm(a);
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect(draws).toBe(0);
  });

  it("silence runs nothing and a request for another picture in the answer still belongs only to the chat", async () => {
    const a = await interviewing();
    await confirm(a);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(draws).toBe(0);
    await answer(a, "换个话题，画一座桥");
    picture({ as_look: false });
    await run();
    expect((await reply(a.owner, a.conv)).lookOffer).toBeUndefined();
    expect((await read(a)).look).toBeNull();
    expect(draws).toBe(1);
  });

  it("a decline cannot be turned into a portrait even by a mistaken tool call, and a later picture is ordinary", async () => {
    const a = await interviewing();
    await confirm(a);
    await answer(a, "先不画");
    picture({ as_look: true });
    await run();
    expect(draws).toBe(0);
    await answer(a, "画一艘船");
    picture();
    await run();
    expect(draws).toBe(1);
    expect((await read(a)).look).toBeNull();
    expect((await confirm(a)).system.includes("还没有形象")).toBe(false);
  });
});
