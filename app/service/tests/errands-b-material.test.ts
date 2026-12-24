import { describe, expect, it } from "vitest";
import { carriedMaterial, createAgentPort, recoverRuns } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createElsewhere, type ElsewhereHook } from "../src/agents/tools/elsewhere.ts";
import { createToolbox, SEARCH_MESSAGES, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine, WebResult } from "../src/agents/tools/web/engine.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, B3 (T3, T9; plan X22, T26): an Agent's reply whose request carried material — a replayed web excerpt, report
 * material, a told passage — is stored with `material: true`, a key on no wire and in no search; `material_since` is recorded once;
 * and an errand's report (`body.report`) is read by no later own-conversation request, no `search_messages`, no lookup elsewhere.
 * Merged dark: none of it needs `ERRANDS` on.
 */
const { app, db } = useApp({ ...hermetic(METER_ENV), agentWorker: false });

const PAID = { source: "site", id: "meter_paid" } as const;
const RESULTS: WebResult[] = [1, 2].map((i) => ({ url: `https://news${i}.example.com/a/${i}`, title: `标题${i}`, snippet: `摘要${i}`, age: "2026-11-20T08:00:00Z" }));
const engine: WebEngine = { name: "fake", searchWeb: async () => ({ results: RESULTS }) };
const webConfig = (): Config => ({
  ...app.deps.config,
  tools: { ...app.deps.config.tools, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: 770_350, costMicroUsdPerSearch: 2000 } },
});

function worker(gateway: ScriptedGateway, elsewhere?: ElsewhereHook): AgentWorker {
  const config = webConfig();
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine, ...(elsewhere ? { elsewhere } : {}) });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
  return createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ebm${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: PAID, persona: "简短地回答。" });
  await grant(db, owner.id, 50_000_000n);
  return { owner, agent: agent as { id: string; conversationId: string }, own: agent.conversationId as string };
}

/** The Agent's messages in `conv` (not its notices), their bodies in seq order. */
const bodiesOf = async (conv: string, agentId: string) =>
  (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by messages.seq", [conv, agentId])).rows.map((r) => r.body);
/** Whether the request replayed a web excerpt (a tool result holding `excerpts`). */
const replayedExcerpt = (call: ModelCall): boolean => carriedMaterial(false, call.messages);

/** An errand's report delivered into A's own conversation, as lane A's outbox writes one: a message of X's whose body says `report`. */
async function report(own: string, agentId: string, text: string): Promise<void> {
  await db.tx(async (t) => {
    await lockConversation(t, own);
    await insertMessage(t, own, agentId, "text", { text, report: true }, `errand:report:${++txn}`);
  });
}

describe("the material key", () => {
  it("a reply whose request replayed a web excerpt is stored with material (one and two turns after the search); the search's own reply and a plain one without", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("ema");
    await say(owner, own, "北京今天天气怎么样？");
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }]).reply("今天晴〔w1〕。");
    expect(await w.runOnce()).toBe(true);
    for (const q of ["那明天呢？", "后天呢？"]) {
      await say(owner, own, q);
      gateway.reply("也晴。");
      expect(await w.runOnce()).toBe(true);
      expect(replayedExcerpt(gateway.calls.at(-1)!)).toBe(true);
    }
    expect((await bodiesOf(own, agent.id)).map((b) => b.material === true)).toEqual([false, true, true]);
    // A plain reply in a conversation with no search: none.
    const plain = await owned("emb");
    await say(plain.owner, plain.own, "你好");
    gateway.reply("你好。");
    expect(await w.runOnce()).toBe(true);
    expect((await bodiesOf(plain.own, plain.agent.id))[0]!.material).toBeUndefined();
  });

  it("what a material turn writes before a tool call (its acknowledgement) is stored with material too (fix round 1, C2)", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("emk");
    await say(owner, own, "北京今天天气怎么样？");
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }]).reply("今天晴〔w1〕。");
    expect(await w.runOnce()).toBe(true);
    await say(owner, own, "那上海呢？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "上海" } }], { text: "我查一下北京的结果对照。" }).reply("上海也晴。");
    expect(await w.runOnce()).toBe(true);
    expect(replayedExcerpt(gateway.calls.at(-1)!)).toBe(true);
    const bodies = await bodiesOf(own, agent.id);
    const ack = bodies.find((b) => b.ack === true);
    expect(ack?.text).toBe("我查一下北京的结果对照。");
    expect(ack!.material).toBe(true);
    // Every message of that turn carries the key: none of it is stored without it.
    expect(bodies.slice(1).every((b) => b.material === true)).toBe(true);
  });

  it("a reply whose answered request had the replay lowered by the gateway (replay_lowered) is stored without material (fix round 1, ruling i)", async () => {
    const inner = scriptedGateway();
    let lower = false;
    // The upstream refuses the request carrying the replay; the gateway makes it again without it (gateway.ts `replay_lowered`).
    const gateway = Object.assign(Object.create(inner) as ScriptedGateway, {
      stream: (call: ModelCall) =>
        (async function* () {
          if (lower) yield { type: "replay_lowered" as const };
          yield* inner.stream(call);
        })(),
    });
    const w = worker(gateway);
    const { owner, agent, own } = await owned("eml");
    await say(owner, own, "北京今天天气怎么样？");
    inner.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }]).reply("今天晴〔w1〕。");
    expect(await w.runOnce()).toBe(true);
    lower = true;
    await say(owner, own, "那明天呢？");
    inner.reply("也晴。");
    expect(await w.runOnce()).toBe(true);
    // Prepared with the excerpt, answered without it: no key.
    expect(replayedExcerpt(inner.calls.at(-1)!)).toBe(true);
    expect((await bodiesOf(own, agent.id)).map((b) => b.material === true)).toEqual([false, false]);
    // Answered with it again: the key.
    lower = false;
    await say(owner, own, "后天呢？");
    inner.reply("还是晴。");
    expect(await w.runOnce()).toBe(true);
    expect((await bodiesOf(own, agent.id)).map((b) => b.material === true)).toEqual([false, false, true]);
  });

  it("a reply whose request replayed only a placeholder (a search of messages, no excerpt) is stored without material", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("emc");
    await say(owner, own, "上次说的川菜馆叫什么？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "川菜馆" } }]).reply("没找到。");
    expect(await w.runOnce()).toBe(true);
    await say(owner, own, "那就算了");
    gateway.reply("好。");
    expect(await w.runOnce()).toBe(true);
    const last = gateway.calls.at(-1)!;
    expect(JSON.stringify(last.messages)).toContain(SEARCH_MESSAGES);
    expect(replayedExcerpt(last)).toBe(false);
    expect((await bodiesOf(own, agent.id)).map((b) => b.material === true)).toEqual([false, false]);
  });

  it("a told reply (a told passage in its system text) is stored with material", async () => {
    const gateway = scriptedGateway();
    const hook = createElsewhere({ db, searches: app.deps.searches, config: app.deps.config, realtime: app.realtime, log: app.log });
    const w = worker(gateway, hook);
    const { owner, agent, own } = await owned("emd");
    const mia = await signUp(app, "mia");
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, `ned${++txn}`)]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(owner, own, "记一下：蓝鲸计划在三楼");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where agent_id = $1 and status = 'queued'", [agent.id]);
    await say(mia, g, "@emd_bot 上次说的那个计划在哪？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "蓝鲸计划" } }]).reply("这个群的记录里没找到。");
    expect(await w.runOnce()).toBe(true);
    await hook.idle();
    const whisper = (await db.query<{ id: string }>("select id from whispers where owner_id = $1 and conversation_id = $2", [owner.id, g])).rows[0]!;
    expect((await api(app, owner, "POST", `/api/whispers/${whisper.id}/accept`)).status).toBe(200);
    gateway.reply("蓝鲸计划在三楼。");
    expect(await w.runOnce()).toBe(true);
    const said = await bodiesOf(g, agent.id);
    expect(said.map((b) => [b.text, b.material === true])).toEqual([
      ["这个群的记录里没找到。", false],
      ["蓝鲸计划在三楼。", true],
    ]);
  });

  it("the key is on no wire and in no search hit", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("eme");
    await say(owner, own, "北京今天天气怎么样？");
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }]).reply("今天晴〔w1〕。");
    expect(await w.runOnce()).toBe(true);
    await say(owner, own, "那明天呢？");
    gateway.reply("明天多云转晴。");
    expect(await w.runOnce()).toBe(true);
    expect((await bodiesOf(own, agent.id))[1]!.material).toBe(true);
    const page = await api(app, owner, "GET", `/api/conversations/${own}/messages`);
    const hit = await api(app, owner, "GET", `/api/conversations/${own}/search?q=${encodeURIComponent("多云转晴")}`);
    const all = await api(app, owner, "GET", `/api/search?q=${encodeURIComponent("多云转晴")}`);
    expect(hit.json.messages.length).toBe(1);
    expect(all.json.messages.length).toBe(1);
    for (const shown of [page.json, hit.json, all.json]) expect(JSON.stringify(shown).includes("material")).toBe(false);
  });

  it("material_since is written once, at the first start, and not again at the next", async () => {
    await recoverRuns(db, app.deps.config, app.log);
    const first = (await db.query<{ at: Date }>("select at from errand_marks where key = 'material_since'")).rows;
    expect(first.length).toBe(1);
    await new Promise((r) => setTimeout(r, 20));
    await recoverRuns(db, app.deps.config, app.log);
    const second = (await db.query<{ at: Date }>("select at from errand_marks where key = 'material_since'")).rows;
    expect(second.map((r) => r.at.getTime())).toEqual([first[0]!.at.getTime()]);
  });
});

describe("a report in the run path", () => {
  const CANARY = "REPORT-CANARY 阿默说小林对花生过敏";

  it("is in no later own-conversation request", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("emf");
    await say(owner, own, "你好");
    gateway.reply("你好。");
    expect(await w.runOnce()).toBe(true);
    await report(own, agent.id, CANARY);
    await say(owner, own, "刚才那件事怎么样了？");
    gateway.reply("我看看。");
    expect(await w.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!).includes("REPORT-CANARY")).toBe(false);
  });

  it("is in no later own-conversation request when its owner quotes it (the quote resolves to nothing; fix round 1, C1)", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("emq");
    await report(own, agent.id, CANARY);
    const reported = (await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and (body -> 'report') = 'true'::jsonb", [own])).rows[0]!;
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/messages`, { text: "这个怎么办？", clientTxn: `ebm${++txn}`, replyToSeq: Number(reported.seq) });
    expect(sent.status).toBe(201);
    gateway.reply("我看看。");
    expect(await w.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!).includes("REPORT-CANARY")).toBe(false);
    // Nothing of it reaches what the reply stores as not carrying material either: the request was plain.
    expect((await bodiesOf(own, agent.id)).at(-1)!.material).toBeUndefined();
  });

  it("is in no search_messages result", async () => {
    const gateway = scriptedGateway();
    const w = worker(gateway);
    const { owner, agent, own } = await owned("emg");
    await report(own, agent.id, CANARY);
    await say(owner, own, "上周说的花生那件事呢？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "花生过敏" } }]).reply("没找到。");
    expect(await w.runOnce()).toBe(true);
    const output = gateway.calls.at(-1)!.steps![0]!.results[0]!.output;
    expect(JSON.stringify(output).includes("REPORT-CANARY")).toBe(false);
  });

  it("is in no lookup elsewhere: a group's search that finds nothing finds no report either (no whisper)", async () => {
    const gateway = scriptedGateway();
    const hook = createElsewhere({ db, searches: app.deps.searches, config: app.deps.config, realtime: app.realtime, log: app.log });
    const w = worker(gateway, hook);
    const { owner, agent, own } = await owned("emh");
    const mia = await signUp(app, "mia");
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, `ned${++txn}`)]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await report(own, agent.id, CANARY);
    await say(mia, g, "@emh_bot 谁对花生过敏来着？");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "花生过敏" } }]).reply("这个群的记录里没找到。");
    expect(await w.runOnce()).toBe(true);
    await hook.idle();
    expect((await db.query("select 1 from whispers where owner_id = $1", [owner.id])).rowCount).toBe(0);
  });
});
