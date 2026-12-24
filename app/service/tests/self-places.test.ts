import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GREETING_TURN } from "../src/agents/runtime/prompt.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { JUDGE, MIN } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { plantedSelf, SELF_CANARY } from "./helpers/planted-self.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { codeOf, naming } from "./helpers/sources.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * What an Agent wrote about itself (自述, src/memory/self.ts) is read by its owner alone: their own chat's replies, and their page. The
 * guarantee is the shape of the code — one file names the table, one function gives it to a reply, one place calls it — and then a marked
 * sentence is looked for in what every other kind of request really sends. More kinds are searched where they are driven anyway, by
 * `noActivity`: friends' chats (agent-friends-runs), the Agents' own groups (agent-group-turns), an errand's opening, answer and report
 * (errands-b-opening, -answer, -report, errands-m2-r2); and the computer session in external/owner-desk.
 */
describe("the shape of the code", () => {
  it("one file names the table, beside the two lists every table is in", () => {
    expect(naming(/agent_self_lines/)).toEqual(["accounts/erase.ts", "memory/self.ts", "migrate.ts", "words/plan.ts"]);
    const lines = (file: string) => codeOf(file).match(/.*agent_self_lines.*/g);
    expect(lines("accounts/erase.ts")).toEqual([expect.stringMatching(/^\s*\{ column: "agent_self_lines\.agent_id", act: "delete", /)]);
    expect(lines("words/plan.ts")).toEqual([expect.stringMatching(/^\s*\{ table: "agent_self_lines", columns: \["text"\], act: "whole", lock: "locked", /)]);
  });

  it("one reader for replies, called in one place and only for the owner's own turn there; one for the owner's page and their own data", () => {
    expect(naming(/\bselfFor\b/)).toEqual(["agents/port-impl.ts", "memory/self.ts"]);
    expect(codeOf("agents/port-impl.ts").match(/.*\bselfFor\(.*/g)).toEqual(["      const self = activity ? await selfFor(t, config, agent) : [];"]);
    expect(naming(/\bselfPassage\b/)).toEqual(["agents/runtime/prompt.ts"]);
    expect(naming(/\bselfPage\b/)).toEqual(["memory/routes.ts", "memory/self.ts", "mydata/facts.ts"]);
    // The writer reads what it is to add to, and nothing else does.
    expect(naming(/\breadSelf\b/)).toEqual(["memory/self-writer.ts", "memory/self.ts"]);
    expect(naming(/from "(?:\.\.?\/)+(?:memory\/)?self\.ts"/)).toEqual([
      "accounts/erase.ts",
      "agents/port-impl.ts",
      "agents/routes.ts",
      "memory/dream.ts",
      "memory/pipeline.ts",
      "memory/routes.ts",
      "memory/self-writer.ts",
      "memory/sweep.ts",
      "mydata/facts.ts",
    ]);
  });
});

/** Nothing is drawn: the engine keeps what it was asked for. */
const prompts: string[] = [];
const imageEngine: ImageEngine = {
  model: "gpt-image-2.6-sunburst",
  async generate(prompt) {
    prompts.push(prompt);
    return { kind: "made", bytes: await plainPng(64, 48) };
  },
};
/** A model with so little room that a talk of a few dozen lines is folded into a summary. */
const SMALL = { ...JSON.parse(SITE_ENV.SITE_MODELS)[0], id: "small", label: "small", contextTokens: 3600, maxOutputTokens: 300 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({
  env: {
    ...SITE_ENV,
    SITE_MODELS: JSON.stringify([...JSON.parse(SITE_ENV.SITE_MODELS), SMALL]),
    FREE_DAILY_POINTS: "20",
    IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 }),
  },
  models: gateway,
  judge,
  agentWorker: false,
  greeting: true,
  memory: true,
  tools: true,
  imageEngine,
  config: { judge: JUDGE, ...SOCIAL_ON },
});
plantedSelf({ app, db });
const memory = () => app.deps.memory!;
beforeEach(() => {
  clock.reset();
  judge.calls.splice(0);
  judge.answer(() => ({ sort: 0.05, foreign: 0.02 }));
  prompts.length = 0;
  app.deps.config.memory.learn.digest = "off";
});
afterEach(async () => {
  app.deps.config.memory.learn.digest = "testers";
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

let txn = 0;
/** What was sent while the Agent answered `text`, call by call; `script` queues what the models answer. */
async function asked(who: Actor, conv: string, text: string, script: () => void = () => void gateway.reply("好的。")): Promise<string[]> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `sp${++txn}` });
  expect(sent.status).toBe(201);
  const before = gateway.calls.length;
  script();
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls.slice(before).map((c) => JSON.stringify(c));
}
/** An owner and their Agent, and the greeting it made of itself. */
async function made(name: string, model = "fast") {
  const owner = await signUp(app, name);
  const agent = (await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小满", model: { source: "site", id: model }, persona: "说话简短，喜欢植物。" })) as { id: string; handle: string; conversationId: string };
  const before = gateway.calls.length;
  gateway.reply("你好，我是小满。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return { owner, agent, conv: agent.conversationId, greeting: JSON.stringify(gateway.calls.slice(before)) };
}
const found = (sent: string): boolean => sent.includes("SELF-CANARY") || sent.includes("你对自己的认识");

describe("what each kind of request really sends", () => {
  it("a reply to the owner in their own chat has it; the greeting before they ever wrote, a group — also when its owner asks there — and a visitor's chat have nothing of it", async () => {
    const w = await made("sp_places");
    expect([w.greeting.includes(GREETING_TURN), found(w.greeting)]).toEqual([true, false]);
    const [own] = await asked(w.owner, w.conv, "在吗");
    expect([own!.includes(SELF_CANARY), own!.includes("你对自己的认识")]).toEqual([true, true]);

    const [mia, ned] = [await signUp(app, "sp_mia"), await signUp(app, "sp_ned")];
    const g = await group(app, w.owner, "饭搭子", [mia, ned]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    const social = await seedSocial(app, { owner: w.owner, agentId: w.agent.id, visitor: mia });
    for (const [who, conv, text] of [[w.owner, g, `@${w.agent.handle} 你怕什么`], [mia, g, `@${w.agent.handle} 你怕什么`], [mia, social.conversationId, "你怕什么"]] as const) {
      const sent = (await asked(who, conv, text)).join();
      expect([sent.includes("说话简短，喜欢植物"), found(sent)]).toEqual([true, false]);
    }
  });

  it("a picture is drawn from its description alone, and what is asked about it has nothing of the text", async () => {
    const w = await made("sp_draw");
    await asked(w.owner, w.conv, "画一只在雨里的橘猫", () => void gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "一只在雨里的橘猫" } }], { text: "好。" }).reply("画好了。"));
    expect(prompts).toEqual([expect.stringContaining("橘猫")]);
    expect(found(JSON.stringify([prompts, judge.calls]))).toBe(false);
  });

  it("the review of their chat and the dream over the notes have nothing of it, nor has what they ask the decision model", async () => {
    const w = await made("sp_back");
    await asked(w.owner, w.conv, "我不吃香菜");
    const before = gateway.calls.length;
    gateway.reply('{"ops":[{"op":"add","kind":"owner","text":"不吃香菜"},{"op":"add","kind":"self","text":"说话再短一点"}]}');
    clock.advance(10 * MIN);
    await memory().idle();
    await memory().resume();
    gateway.reply('{"ops":[]}').reply('{"ops":[]}');
    clock.advance(4 * 60 * MIN);
    await memory().idle();
    const sent = gateway.calls.slice(before).map((c) => JSON.stringify(c));
    expect([sent.filter((s) => s.includes("记忆整理员")).length, sent.filter((s) => s.includes("梦中整理员")).length]).toEqual([1, 2]);
    expect(found(sent.join() + JSON.stringify(judge.calls))).toBe(false);
  });

  it("a summary of an older part of their chat has nothing of it, though the reply it is made for has", async () => {
    const w = await made("sp_sum", "small");
    for (let i = 0; i < 40; i++) {
      const text = `第${i}条：${"旅行计划的细节".repeat(14)}`;
      await db.tx((t) => insertMessage(t, w.conv, i % 2 === 0 ? w.owner.id : w.agent.id, "text", { text }, null));
    }
    const sections = { 人物与称呼: [], 说过的事: [{ said_by: null, text: "聊了旅行计划" }], 定下的事: [], 还没解决的: [] };
    const sent = await asked(w.owner, w.conv, "在吗", () => void gateway.reply(JSON.stringify(sections)).reply("在。"));
    const summary = sent.filter((s) => s.includes("对话摘要整理员"));
    expect([summary.length, sent.length, summary.some(found)]).toEqual([1, 2, false]);
    expect(sent.find((s) => !s.includes("对话摘要整理员"))).toContain(SELF_CANARY);
  });
});
