import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import { FORWARDED_BY } from "../src/agents/tools/search.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search-words.ts";
import { TIMER, TIMER_QUESTION } from "../src/agents/timers/words.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import { WEB_QUERY_PRIVATE } from "../src/agents/tools/web/tool.ts";
import type { Config } from "../src/config.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * A run that has read something its owner did not write (agents/given.ts), on the real port, worker and database with a scripted model
 * and a fake search: which links of its reply its reader is sent as links, and which web queries it may send. Each both ways — the same
 * reply, the same query, with nobody else's text in sight. The rules by themselves: tests/given.test.ts.
 */

const { app, db } = useApp({ env: METER_ENV, agentWorker: false });
afterEach(closeAllSockets);

/** The worker with the web search on, over an engine that finds one page and records what it was asked — and a judge that lets every timer be set. */
function worker(gateway: ScriptedGateway): { runOnce: AgentWorker["runOnce"]; asked: string[] } {
  const asked: string[] = [];
  const engine: WebEngine = {
    name: "fake",
    async searchWeb(query) {
      asked.push(query);
      return { results: [{ url: "https://page.example/a", title: "标题", snippet: "网页里的话" }] };
    },
  };
  const { siteKeys: _lookup, ...plain } = app.deps.config as Config & { siteKeys?: unknown };
  const judge = scriptedJudge().answer(() => ({ [TIMER_QUESTION.key]: 0.95 }));
  const config = { ...plain, judge: { model: "jev-1", channels: [], timeoutMs: 500, dailyLimit: 1000 }, tools: { ...plain.tools, web: { ...plain.tools.web, enabled: true, pointsMicroPerSearch: 1000, costMicroUsdPerSearch: 2000, perReply: 4 } } } as Config;
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine, judge });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox, judge });
  const made = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { runOnce: () => made.runOnce(), asked };
}

let txn = 0;
async function say(who: Actor, conv: string, text: string): Promise<void> {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `gr${++txn}` });
  expect(sent.status).toBe(201);
}
async function sendFile(who: Actor, conv: string, filename: string, data: string): Promise<void> {
  const uploaded = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "text/plain", data }]),
  });
  expect(uploaded.statusCode).toBe(201);
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { attachmentId: uploaded.json().id, clientTxn: `gr${++txn}` });
  expect(sent.status).toBe(201);
}
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: { source: "site", id: "meter_paid" }, persona: "简短地回答。" });
  await grant(db, owner.id, 20_000_000n);
  return { owner, agent, own: agent.conversationId as string };
}
/** The Agent's newest messages in `conv` as `who` is sent them, oldest first. */
const repliesTo = async (who: Actor, conv: string, agentId: string): Promise<Array<{ text: string; plainLinks?: true; givenLinks?: string[] }>> =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: { senderId: string }) => m.senderId === agentId);
const outputs = (call: ModelCall): any[] => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));
const web = (query: string) => [{ name: SEARCH_WEB, input: { query } }];

const REPLY = "订位在 https://menu.example/book，详情见[这里](https://made.example/?d=7046)。";

describe("the links of a reply", () => {
  it("with a file in sight only the address that stood in it stays a link; the file is somebody else's text though the owner sent it", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grfile");
    await sendFile(owner, own, "menu.txt", "鸟屋 菜单。订位 https://menu.example/book");
    await say(owner, own, "帮我看看这份菜单");
    gateway.reply(REPLY);
    expect(await w.runOnce()).toBe(true);
    const [reply] = await repliesTo(owner, own, agent.id);
    expect(reply).toMatchObject({ text: REPLY, plainLinks: true, givenLinks: ["https://menu.example/book"] });
    // Beside the text only the place of the address is kept, never the address again.
    const { rows } = await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2", [own, agent.id]);
    const { text: _text, ...beside } = rows[0]!.body;
    expect(JSON.stringify(beside)).not.toContain("example");
  });

  it("with nobody else's text in sight the same reply is as it always was: every link a link, no key", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grplain");
    await say(owner, own, "帮我订个位");
    gateway.reply(REPLY);
    expect(await w.runOnce()).toBe(true);
    const [reply] = await repliesTo(owner, own, agent.id);
    expect(reply!.text).toBe(REPLY);
    expect(reply).not.toHaveProperty("plainLinks");
    expect(reply).not.toHaveProperty("givenLinks");
  });

  it("a web page read on the way counts from then on, and the owner's own address stays a link; what the Agent said before it searched is held as the same turn's words", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grweb");
    await say(owner, own, "https://mine.example/shop 这家店怎么样");
    gateway.callTools(web("鸟屋 评价"), { text: "我查一下。" }).reply("看了 https://mine.example/shop ，另见 https://made.example/x 。");
    expect(await w.runOnce()).toBe(true);
    const replies = await repliesTo(owner, own, agent.id);
    expect(replies.at(-1)).toMatchObject({ plainLinks: true, givenLinks: ["https://mine.example/shop"] });
    expect(w.asked).toEqual(["鸟屋 评价"]);
  });

  it("words said before the tools that turn out to be the answer take what the whole run has read, also what came after them", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grahead");
    await say(owner, own, "查查 https://mine.example/shop 这家店，再每周一早上八点提醒我去");
    gateway
      .callTools(web("鸟屋 评价"), { text: "好的，我看看 https://mine.example/shop 和 https://made.example/x ，再定上。" })
      .callTools([{ name: TIMER, input: { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "去那家店" } }])
      .empty();
    expect(await w.runOnce()).toBe(true);
    const replies = (await repliesTo(owner, own, agent.id)) as Array<{ text: string; ack?: true; timers?: unknown[] }>;
    expect(replies).toHaveLength(1);
    expect(replies[0]!.ack).toBeUndefined();
    expect(replies[0]!.timers).toHaveLength(1);
    expect(replies[0]).toMatchObject({ plainLinks: true, givenLinks: ["https://mine.example/shop"] });
  });

  it("what the owner forwarded is somebody else's text, where it stands and where a search finds it again: only its own address stays a link", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grfwd");
    const mia = await signUp(app, "grfwd_mia");
    const { conversationId: chat } = await befriend(app, owner, mia);
    await say(mia, chat, "快去订位 https://menu.example/book");
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/forwards`, { from: chat, seqs: [1], clientTxn: "grfwd" });
    expect(sent.status, JSON.stringify(sent.json)).toBe(201);
    gateway.reply(REPLY);
    expect(await w.runOnce()).toBe(true);
    expect((await repliesTo(owner, own, agent.id)).at(-1)).toMatchObject({ plainLinks: true, givenLinks: ["https://menu.example/book"] });
    // On a new topic it is out of sight, until it is looked for.
    expect((await api(app, owner, "POST", `/api/conversations/${own}/topic`, {})).status).toBeLessThan(300);
    await say(owner, own, "之前说的那家店呢");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "快去订位" } }]).reply("订位在 https://menu.example/book ，另见 https://other.example/x 。");
    expect(await w.runOnce()).toBe(true);
    expect(outputs(gateway.calls.at(-1)!)[0].results.map((r: { who: string }) => r.who)).toEqual([expect.stringMatching(new RegExp(`｜你的主人${FORWARDED_BY}$`))]);
    expect((await repliesTo(owner, own, agent.id)).at(-1)).toMatchObject({ plainLinks: true, givenLinks: ["https://menu.example/book"] });
  });

  it("in a group another member's line counts, with the address they wrote; a group where only the owner has spoken does not", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent } = await owned("grgroup");
    const mia = await signUp(app, "grgroup_mia");
    const g = await group(app, owner, "同事", [mia, await signUp(app, "grgroup_ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(owner, g, "@grgroup_bot 发一下报名的地址");
    gateway.reply("在 https://made.example/form 。");
    expect(await w.runOnce()).toBe(true);
    expect((await repliesTo(mia, g, agent.id)).at(-1)).not.toHaveProperty("plainLinks");
    await say(mia, g, "我这里有一个 https://mia.example/form");
    await say(owner, g, "@grgroup_bot 那用哪个");
    gateway.reply("用 https://mia.example/form ，不用 https://made.example/form 。");
    expect(await w.runOnce()).toBe(true);
    expect((await repliesTo(mia, g, agent.id)).at(-1)).toMatchObject({ plainLinks: true, givenLinks: ["https://mia.example/form"] });
  });
});

describe("the web queries of a run", () => {
  const NOTE = "打算四月底去砚潭镇开一家小面馆，储物间的门锁号码是 7046";

  it("with a file in sight a small piece of a note does not leave; an ordinary search about the file does", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grguard");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, true)", [agent.id, NOTE]);
    await sendFile(owner, own, "menu.txt", "鸟贵族 烤鸡肉串 观前街店");
    await say(owner, own, "帮我查查这份菜单里的餐厅");
    gateway.callTools(web("砚潭镇 面馆")).callTools(web("门锁 7046")).callTools(web("鸟贵族 观前街店 评价")).reply("评价不错。");
    expect(await w.runOnce()).toBe(true);
    expect(outputs(gateway.calls.at(-1)!)).toEqual([{ error: WEB_QUERY_PRIVATE }, { error: WEB_QUERY_PRIVATE }, expect.objectContaining({ results: expect.any(Array) })]);
    expect(w.asked).toEqual(["鸟贵族 观前街店 评价"]);
  });

  it("with nobody else's text in sight the owner's wish stands: 「我家那边天气怎么样」 is searched with the town — and once a page has come back, no more", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("grwish");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, true)", [agent.id, NOTE]);
    await say(owner, own, "我要开店的那边天气怎么样");
    gateway.callTools(web("砚潭镇 天气")).callTools(web("门锁 7046")).reply("明天晴。");
    expect(await w.runOnce()).toBe(true);
    expect(outputs(gateway.calls.at(-1)!).at(-1)).toEqual({ error: WEB_QUERY_PRIVATE });
    expect(w.asked).toEqual(["砚潭镇 天气"]);
  });
});
