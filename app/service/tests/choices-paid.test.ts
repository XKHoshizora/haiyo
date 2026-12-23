import { expect, it } from "vitest";
import { NOTHING } from "../src/agents/runtime/port.ts";
import { WEB_QUERY_PRIVATE } from "../src/agents/tools/web/tool.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const judge = scriptedJudge();
let draws = 0;
let searches = 0;
const images = {
  enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 25_000_000, costMicroUsd: 6000 },
  siteUsdPerDay: 1,
};
const { app, db } = useApp({
  env: { ...SITE_ENV, CHAT_CHOICES: "on", TOOLS: JSON.stringify({ web: { enabled: true } }), IMAGES: JSON.stringify(images), FREE_DAILY_POINTS: "100" },
  agentWorker: false, tools: true, models: gateway, judge,
  webEngine: {
    name: "fake",
    async searchWeb() {
      searches++;
      return { error: "no_results" };
    },
  },
  imageEngine: {
    model: "gpt-image-2.6-sunburst",
    async generate() {
      draws++;
      return { kind: "failed", reason: "busy" };
    },
  },
});

it("a tap draws under the ordinary limit for M, with no extra judgement or owner tools", async () => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const path = "/api/conversations/" + agent.conversationId + "/messages";
  const text = "画张贺卡";
  const label = "现在就画";
  judge.answer(() => ({ "*": 0 }));
  draws = 0;
  const first = await api(app, owner, "POST", path, { text, clientTxn: "start" });
  gateway.callTools([{ name: "offer_choices", input: { question: "哪一种？", options: [label, "另一种"] } }]).reply("你选哪种？");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const tap = await api(app, owner, "POST", path + "/" + (first.json.message.seq + 1) + "/card", { clientTxn: "pick", option: 0 });
  expect(tap.status).toBe(201);
  gateway.callTools([{ name: "generate_image", input: { prompt: "一张贺卡" } }]).reply("收到");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(judge.calls.some(c => c.questions.some(q => q.key === "continues"))).toBe(false);
  expect(draws).toBe(1);
  expect((await db.query("select trigger_seq::int as seq from image_generations")).rows).toEqual([{ seq: first.json.message.seq }]);
  expect(gateway.calls.at(-2)?.tools?.some(t => ["ask_agent", "my_activity"].includes(t.name))).toBe(false);
  // (The tap answers the Agent's question about words its owner typed: a timer they ask for may be completed by it. Whether they do is for
  // the timer's own reader to say, agents/timers/exchange.ts.)
  expect(gateway.calls.at(-2)?.tools?.some(t => t.name === "timer")).toBe(true);
  expect(gateway.calls.at(-4)?.tools?.some(t => t.name === "timer")).toBe(true);
});

it("a later line after planning takes drawing away at admission and leaves the tap an answer", async () => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const path = "/api/conversations/" + agent.conversationId + "/messages";
  const first = await api(app, owner, "POST", path, { text: "画张贺卡", clientTxn: "start" });
  gateway.callTools([{ name: "offer_choices", input: { question: "样式？", options: ["甲", "乙"] } }]).reply("请选择");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await db.query("update agents set reply_mode='mention' where principal_id=$1", [agent.id]);
  const tap = await api(app, owner, "POST", path + "/" + (first.json.message.seq + 1) + "/card", { clientTxn: "pick", option: 0 });
  expect(tap.status).toBe(201);
  const real = app.deps.db.tx;
  let wrote = false;
  app.deps.db.tx = async fn => {
    const result = await real(fn);
    if (!wrote && result && typeof result === "object" && "loaded" in result) {
      wrote = true;
      expect((await api(app, owner, "POST", path, { text: "不用了", clientTxn: "later" })).status).toBe(201);
    }
    return result;
  };
  const before = gateway.calls.length;
  try {
    gateway.reply("收到");
    expect(await app.agentWorker.runOnce()).toBe(true);
  } finally {
    app.deps.db.tx = real;
  }
  expect(wrote).toBe(true);
  expect(gateway.calls.length).toBe(before + 1);
  expect(gateway.calls.at(-1)?.tools?.some(t => ["ask_agent", "my_activity", "generate_image", "offer_choices"].includes(t.name))).toBe(false);
});

it.each([true, false])("web search uses only M when it is current at admission (%s)", async current => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { persona: "简短回答。", model: { source: "site", id: "fast" } });
  const path = "/api/conversations/" + agent.conversationId + "/messages";
  const query = "海淀区中关村南大街";
  await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, true)", [agent.id, query]);
  const first = await api(app, owner, "POST", path, { text: query + "附近有公园吗", clientTxn: "start" });
  gateway.callTools([{ name: "offer_choices", input: { question: "怎么去？", options: ["步行", "开车"] } }]).reply("选一个");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await db.query("update agents set reply_mode='mention' where principal_id=$1", [agent.id]);
  if (!current) await api(app, owner, "POST", path, { text: query + "算了", clientTxn: "later" });
  expect((await api(app, owner, "POST", path + "/" + (first.json.message.seq + 1) + "/card", { clientTxn: "pick", option: 0 })).status).toBe(201);
  const before = searches;
  gateway.callTools([{ name: "search_web", input: { query } }]).reply("好");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.at(-2)?.tools?.some(t => t.name === "search_web")).toBe(true);
  expect(gateway.calls.at(-2)?.system.includes(query)).toBe(true);
  expect(searches - before).toBe(current ? 1 : 0);
  expect(JSON.stringify(gateway.calls.at(-1)?.steps).includes(WEB_QUERY_PRIVATE)).toBe(!current);
  expect(judge.calls.some(c => c.questions.some(q => q.key === "continues"))).toBe(false);
});

it("a relay folded after a tap cannot use M to draw", async () => {
  const owner = await signUp(app, "host");
  const room = await group(app, owner, "出游", [await signUp(app, "guest"), await signUp(app, "third")]);
  const handles = new Map<string, string>();
  for (const handle of ["first_bot", "other_bot"]) {
    const agent = await mustCreateAgent(app, owner, { handle, model: { source: "site", id: "fast" } });
    handles.set(agent.id, handle);
    expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: agent.id })).status).toBe(201);
  }
  const path = "/api/conversations/" + room + "/messages";
  const start = await api(app, owner, "POST", path, { text: "@first_bot @other_bot 你好", clientTxn: "start" });
  const maker = (await app.agentPort.claimNext())!;
  expect("call" in await app.agentPort.begin(maker)).toBe(true);
  const card = { id: "choice", name: "offer_choices", input: { question: "选哪个？", options: ["甲", "乙"] } };
  await app.agentPort.tool(maker, card, new AbortController().signal);
  const post = async (ticket: typeof maker, text: string) => {
    expect(await app.agentPort.post(ticket, { text, reasoning: "", stopped: false, truncated: false })).toBe("posted");
    await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
  };
  await post(maker, "请选择");
  const other = (await app.agentPort.claimNext())!;
  expect("call" in await app.agentPort.begin(other)).toBe(true);
  const tap = await api(app, owner, "POST", path + "/" + (start.json.message.seq + 1) + "/card", { clientTxn: "pick", option: 0 });
  expect(tap.status).toBe(201);
  await post(other, "@" + handles.get(maker.agentId) + " 收到");
  const queued = await db.query("select cardinality(call_seqs) as calls from agent_runs where agent_id=$1 and status='queued'", [maker.agentId]);
  expect(queued.rows).toEqual([{ calls: 2 }]);
  gateway.reply("好");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.at(-1)?.tools?.some(t => ["generate_image", "my_activity", "ask_agent"].includes(t.name))).toBe(false);
});
