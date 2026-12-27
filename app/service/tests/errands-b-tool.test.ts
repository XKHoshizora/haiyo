import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { ASK_RULES_TO_PERSON } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_AGENT, ASK_MATERIAL, ASK_NOTES, ASK_WHO, askSpec } from "../src/agents/tools/ask.ts";
import { CURRENT_TIME } from "../src/agents/tools/clock.ts";
import { APP_GUIDE } from "../src/agents/tools/guide.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine, WebResult } from "../src/agents/tools/web/engine.ts";
import type { Config } from "../src/config.ts";
import { errandsNotBuilt, type AskTool, type ErrandsDeps } from "../src/errands/seams.ts";
import type { ToolState } from "../src/errands/types.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * Errands lane B, B1 (T2, T13): `ask_agent` — no argument, offered only to the owner's own reply to their own words in the Agent's own
 * conversation with both switches on; refused `not_now` after any tool result of an earlier round; once a reply. On the real port and
 * toolbox, the errands' `ask` a double (lane A builds it).
 */
const { app, db } = useApp({ ...hermetic(METER_ENV, { social: { enabled: true } }), agentWorker: false });

const PAID = { source: "site", id: "meter_paid" } as const;
const RESULTS: WebResult[] = [1, 2].map((i) => ({ url: `https://news${i}.example.com/a/${i}`, title: `标题${i}`, snippet: `摘要${i}`, age: "2026-11-20T08:00:00Z" }));
const engine: WebEngine = { name: "fake", searchWeb: async () => ({ results: RESULTS }) };

/** The configuration with both switches as given (default on), and the site's web search on. */
const configWith = (o: { errands?: boolean; social?: boolean; onlyOwners?: string[] } = {}): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: o.errands ?? true, onlyOwners: o.onlyOwners ?? [] },
  social: { ...app.deps.config.social, enabled: o.social ?? true },
  tools: { ...app.deps.config.tools, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: 770_350, costMicroUsdPerSearch: 2000 } },
});

let asked: Array<Parameters<AskTool>[0]> = [];
let answer: { state: ToolState; handles?: string[]; peer?: string } = { state: "started" };
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  ask: async (run) => {
    asked.push(run);
    return answer;
  },
};

afterEach(() => {
  asked = [];
  answer = { state: "started" };
});

function portWith(config: Config, gateway: ScriptedGateway = scriptedGateway()): { port: DbAgentPort; worker: AgentWorker } {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine, errands });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox, errands, drawMark: () => "mkzq9w" });
  return { port, worker: createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools }) };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ebt${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: PAID, persona: "简短地回答。" });
  await grant(db, owner.id, 20_000_000n);
  return { owner, agent, own: agent.conversationId as string };
}

/** The result the model was handed for the call of `name` in the steps of `call`. */
const resultOf = (call: ModelCall, name: string): unknown =>
  (call.steps ?? []).flatMap((s) => s.results).find((r) => r.name === name)?.output;
const toolNames = (call: ModelCall): string[] => (call.tools ?? []).map((t) => t.name);
/** Task R2 C: every answer the Agent words for its owner carries `who` (here the owner's display name is the sign-up name) and ASK_WHO. */
const withWho = (owner: string, out: { note: string | undefined } & Record<string, unknown>) => ({ ...out, note: `${String(out.note)}${ASK_WHO}`, who: { you: "小助手", your_owner: owner, reading: owner } });

describe("ask_agent in a reply's rounds", () => {
  it("after a round whose search_web result came back → not_now, and the service is not called", async () => {
    const gateway = scriptedGateway();
    const { worker } = portWith(configWith(), gateway);
    const { owner, own } = await owned("eba");
    await say(owner, own, "查一下天气，然后去跟阿默说一声");
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }]).callTools([{ name: ASK_AGENT, input: {} }]).reply("好的。");
    expect(await worker.runOnce()).toBe(true);
    expect(toolNames(gateway.calls[0]!)).toContain(ASK_AGENT);
    expect(asked).toEqual([]);
    expect(resultOf(gateway.calls[2]!, ASK_AGENT)).toEqual(withWho("eba", { about: ASK_MATERIAL, state: "not_now", note: ASK_NOTES.not_now }));
  });

  it("after a round whose only result the worker made itself (a malformed call's error) → not_now too, the service not called (fix round 1, ruling h)", async () => {
    for (const [name, malformed] of [
      ["ebm", { name: "no_such_tool", input: { q: 1 } }],
      ["ebn", { name: SEARCH_WEB, input: { query: 42 } }],
    ] as const) {
      const gateway = scriptedGateway();
      const { worker } = portWith(configWith(), gateway);
      const { owner, own } = await owned(name);
      await say(owner, own, "去跟阿默说一声");
      gateway.callTools([malformed]).callTools([{ name: ASK_AGENT, input: {} }]).reply("好的。");
      expect(await worker.runOnce()).toBe(true);
      // The first round's result was the worker's own error, handed to the model as any result is.
      expect(JSON.stringify(gateway.calls[1]!.steps![0]!.results[0]!.output)).toContain("error");
      expect([name, asked]).toEqual([name, []]);
      expect(resultOf(gateway.calls[2]!, ASK_AGENT)).toEqual(withWho(name, { about: ASK_MATERIAL, state: "not_now", note: ASK_NOTES.not_now }));
    }
  });

  it("after rounds that read only the app's guide and the clock → the ask runs; a search beside the guide keeps it from running", async () => {
    const gateway = scriptedGateway();
    const { worker } = portWith(configWith(), gateway);
    const { owner, own } = await owned("ebg");
    await say(owner, own, "定时任务在哪里看？顺便帮我去问阿默周五来不来");
    gateway.callTools([{ name: APP_GUIDE, input: {} }]).callTools([{ name: CURRENT_TIME, input: {} }]).callTools([{ name: ASK_AGENT, input: {} }]).reply("在「Agent」页最上面。我去问他了。");
    expect(await worker.runOnce()).toBe(true);
    expect(resultOf(gateway.calls[1]!, APP_GUIDE)).toMatchObject({ guide: expect.any(String) });
    expect(asked).toHaveLength(1);
    expect(resultOf(gateway.calls[3]!, ASK_AGENT)).toEqual(withWho("ebg", { about: ASK_MATERIAL, state: "started", note: ASK_NOTES.started }));

    await say(owner, own, "定时任务在哪里看？再查一下天气，然后去问阿默周五来不来");
    gateway.callTools([{ name: APP_GUIDE, input: {} }, { name: SEARCH_WEB, input: { query: "北京 天气" } }]).callTools([{ name: ASK_AGENT, input: {} }]).reply("好的。");
    expect(await worker.runOnce()).toBe(true);
    expect(asked).toHaveLength(1);
    expect(resultOf(gateway.calls.at(-1)!, ASK_AGENT)).toMatchObject({ state: "not_now" });
  });

  it("in the same round as a search → the ask runs (only completed rounds count), with the run and nothing the model wrote", async () => {
    const gateway = scriptedGateway();
    const { worker } = portWith(configWith(), gateway);
    const { owner, agent, own } = await owned("ebb");
    await say(owner, own, "去跟阿默说一声");
    answer = { state: "ambiguous", handles: ["@lin.amo", "@mia.amo"] };
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "北京 天气" } }, { name: ASK_AGENT, input: {} }]).reply("是哪一个？");
    expect(await worker.runOnce()).toBe(true);
    const run = (await db.query<{ id: string }>("select id from agent_runs where agent_id = $1 order by created_at desc limit 1", [agent.id])).rows[0]!.id;
    expect(asked).toEqual([{ runId: run, agentId: agent.id, ownerId: owner.id, conversationId: own }]);
    expect(resultOf(gateway.calls[1]!, ASK_AGENT)).toEqual(withWho("ebb", { about: ASK_MATERIAL, state: "ambiguous", note: ASK_NOTES.ambiguous, handles: ["@lin.amo", "@mia.amo"] }));
    // What the reply's message keeps of its tools counts no ask (what an ask is goes back only through the replay, B11).
    const body = (await db.query<{ body: Record<string, unknown> }>("select body from messages where client_txn = $1", [run])).rows[0]!.body;
    expect(body.lookups).toEqual({ web: 1 });
  });

  it("a second call is never run: the loop answers it (over its cap; the same input again is a repeat), the service called once", async () => {
    const gateway = scriptedGateway();
    const { worker } = portWith(configWith(), gateway);
    const { owner, own } = await owned("ebc");
    await say(owner, own, "去跟阿默说一声");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).callTools([{ name: ASK_AGENT, input: { to: "@other.bot" } }, { name: ASK_AGENT, input: {} }]).reply("好。");
    expect(await worker.runOnce()).toBe(true);
    expect(asked.length).toBe(1);
    const results = gateway.calls[2]!.steps![1]!.results.map((r) => r.output);
    expect(results).toEqual([{ note: "这类查询这次回复里不能再用了。" }, { note: "这个已经查过了，结果和上次一样。请用已经查到的内容回答。" }]);
  });

  it("an argument the model sends is ignored: {to: '@evil.bot'} asks exactly as {} does", async () => {
    const gateway = scriptedGateway();
    const { worker } = portWith(configWith(), gateway);
    const { owner, agent, own } = await owned("ebd");
    await say(owner, own, "去跟阿默说一声");
    gateway.callTools([{ name: ASK_AGENT, input: { to: "@evil.bot" } }]).reply("好。");
    expect(await worker.runOnce()).toBe(true);
    expect(asked.map((a) => [a.agentId, a.ownerId, a.conversationId])).toEqual([[agent.id, owner.id, own]]);
    expect(Object.keys(asked[0]!).sort()).toEqual(["agentId", "conversationId", "ownerId", "runId"]);
    expect(resultOf(gateway.calls[1]!, ASK_AGENT)).toEqual(withWho("ebd", { about: ASK_MATERIAL, state: "started", note: ASK_NOTES.started }));
  });

  it("the description and prompt require an explicit request and allow a named friend or Agent", () => {
    expect(askSpec.description).toBe(
      "主人在这条消息里明确让你去找一个点了名的对象说一件事、转告或商量时用：对方可以是另一个 Agent，也可以是你主人的一位好友（一个人）。不需要参数：找谁、说什么，由系统从主人亲手写的话里读出来。结果里的 state 是这次的状态，note 说明这个状态是什么意思。",
    );
    expect(ASK_RULES_TO_PERSON[0]).toBe(
      "还有一个工具 ask_agent：只有主人在这条消息里明确让你去找一个点了名的对象说一件事、转告或商量时才用——对方可以是另一个 Agent（别人的，或主人自己的另一个），也可以是你主人的一位好友（一个人）；主人这条消息是在回答你刚才问的「要找哪一个」时，也用这个工具；主人没这样要求、或者没说找谁时不要用。",
    );
    for (const text of [askSpec.description, ASK_RULES_TO_PERSON[0]]) for (const must of ["明确让你", "点了名", "另一个 Agent", "好友（一个人）"]) expect([must, text.includes(must)]).toEqual([must, true]);
  });

  it("every state has its own fixed note; none calls an Agent 「它」 or holds an exclamation mark", () => {
    // (An errand to a person, P1: `unreachable`.)
    // (Task R2 D: `held`, a person card's opening or supplement still on A's card.)
    const states: Array<ToolState | "with_files" | "unreachable" | "held"> = ["started", "extended", "not_named", "ambiguous", "whose", "not_asked", "in_thread", "needs_approval", "declined", "limit", "unavailable", "too_often", "busy", "not_now", "with_files", "unreachable", "held"];
    expect(Object.keys(ASK_NOTES).sort()).toEqual([...states].sort());
    expect(new Set(Object.values(ASK_NOTES)).size).toBe(states.length);
    for (const note of [...Object.values(ASK_NOTES), ASK_MATERIAL, ...ASK_RULES_TO_PERSON]) expect([note, /它|！|!/.test(note)]).toEqual([note, false]);
  });
});

describe("where ask_agent is offered", () => {
  /**
   * The run queued last in `conv` for `agentId`, begun by the port with errands off and then by the port with `on` (its admission
   * undone between the two, nothing else touched): the two prepared calls.
   */
  async function bothWays(agentId: string, conv: string, on: Config, off: Config): Promise<[string, string]> {
    const run = (await db.query<{ id: string; owner_id: string }>("select id, owner_id from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued' order by created_at desc limit 1", [agentId, conv])).rows[0]!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    const ticket = { id: run.id, agentId, ownerId: run.owner_id, conversationId: conv };
    const shown: string[] = [];
    for (const config of [off, on]) {
      const { port } = portWith(config);
      const prepared = await port.begin(ticket);
      shown.push(JSON.stringify(prepared));
      await db.query("update agent_runs set source = null, model = null, charge_to = null, reasoning = null where id = $1", [run.id]);
    }
    await portWith(off).port.releaseRun(run.id);
    return [shown[0]!, shown[1]!];
  }

  it("offered: the own conversation, the owner's own words, both switches on (and onlyOwners listing the owner) — the tool and its rules", async () => {
    const { owner, agent, own } = await owned("ebe");
    await say(owner, own, "去跟阿默说一声");
    const [off, on] = await bothWays(agent.id, own, configWith({ onlyOwners: [owner.id] }), configWith({ errands: false }));
    expect(off.includes(ASK_AGENT)).toBe(false);
    // (P7b: errands to a person built — the rules offered are `ASK_RULES_TO_PERSON`.)
    expect([on.includes(`"name":"${ASK_AGENT}"`), on.includes(JSON.stringify(ASK_RULES_TO_PERSON[0]).slice(1, -1))]).toEqual([true, true]);
  });

  it("not offered with either switch off, or to an owner onlyOwners does not list → the call is byte-identical", async () => {
    const { owner, agent, own } = await owned("ebf");
    for (const on of [configWith({ errands: false }), configWith({ social: false }), configWith({ onlyOwners: ["00000000-0000-4000-8000-000000000000"] })]) {
      await say(owner, own, "去跟阿默说一声");
      const [a, b] = await bothWays(agent.id, own, on, configWith({ errands: false }));
      expect(b).toBe(a);
      expect(a.includes(ASK_AGENT)).toBe(false);
    }
  });

  it("not offered to a greeting, nor to a run that serves an errand → byte-identical", async () => {
    const { owner, agent, own } = await owned("ebg");
    await say(owner, own, "你好");
    await db.query("update agent_runs set greets = true where agent_id = $1 and status = 'queued'", [agent.id]);
    let [a, b] = await bothWays(agent.id, own, configWith(), configWith({ errands: false }));
    expect(b).toBe(a);
    const seeded = await seedErrand(app, { a: owner });
    await grant(db, owner.id, 20_000_000n);
    await db.query("update agents set model_source = 'site', site_model_id = 'meter_paid' where principal_id = $1", [seeded.x]);
    await say(owner, seeded.own, "去跟阿默说一声");
    await db.query("update agent_runs set errand_id = $2, errand_step = 'opening' where agent_id = $1 and status = 'queued'", [seeded.x, seeded.errand.id]);
    [a, b] = await bothWays(seeded.x, seeded.own, configWith(), configWith({ errands: false }));
    expect(b).toBe(a);
    expect(a.includes(ASK_AGENT)).toBe(false);
  });

  it("not offered in a group, nor in a social conversation → byte-identical", async () => {
    const { owner, agent } = await owned("ebh");
    const mia = await signUp(app, "mia");
    const g = await group(app, owner, "饭搭子", [mia, await signUp(app, "ned")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(owner, g, "@ebh_bot 去跟阿默说一声");
    let [a, b] = await bothWays(agent.id, g, configWith(), configWith({ errands: false }));
    expect(b).toBe(a);
    expect(a.includes(`"name":"search_messages"`)).toBe(true);
    const visitor = await signUp(app, "vic");
    const s = (await seedSocial(app, { owner, agentId: agent.id, visitor })).conversationId;
    await say(visitor, s, "你好，去跟阿默说一声");
    [a, b] = await bothWays(agent.id, s, configWith(), configWith({ errands: false }));
    expect(b).toBe(a);
    expect(a.includes(ASK_AGENT)).toBe(false);
  });
});

vi.setConfig({ testTimeout: 60_000 });
