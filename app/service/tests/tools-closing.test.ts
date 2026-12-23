import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelCall } from "../src/models/gateway.ts";
import { FINAL_LINES } from "../src/agents/runtime/loop.ts";
import { TIMER, TIMER_QUESTION } from "../src/agents/timers/words.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * A reply whose tools did what was asked and whose last round then said nothing (audit of 2026-12-23, finding 6). Some models end so
 * once they have said their sentence before the call. The thing is done, so the chat may not say that the model could not be reached:
 * the words already posted are the answer; without any, the Agent is asked once more, with no tools, for the sentence. The timer tool
 * stands for every tool here: what it stored can be read, and its line goes under the message that is the answer.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const NOW = new Date("2026-12-16T06:05:00Z");
const { app, db } = useApp({ env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai", JUDGE: JSON.stringify(JUDGE) }, models: gateway, judge, agentWorker: false, tools: true, timersNow: () => NOW });

beforeEach(() => {
  judge.answer(() => ({ [TIMER_QUESTION.key]: 0.95 }));
});
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const WEEKLY = { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" };
let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tc${++txn}` })).status).toBe(201);
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
const fromAgent = async (who: Actor, conv: string, agentId: string): Promise<Array<Record<string, any>>> =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: { senderId: string }) => m.senderId === agentId);
const runs = async (conv: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where conversation_id = $1 order by created_at, id", [conv])).rows;
const timers = async (agentId: string) => (await db.query("select 1 from agent_timers where agent_id = $1", [agentId])).rowCount;

describe("the tools ran, and the last round came back finished with no words", () => {
  it("with words posted before the tool, those words are the answer: the run is done, and the message carries what the tool did", async () => {
    const w = await owned("tc_words");
    const s = await connect(app, w.owner);
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }], { text: "好的，我来定。" }).empty();
    expect(await app.agentWorker.runOnce()).toBe(true);

    expect(gateway.calls).toHaveLength(2);
    expect(await timers(w.agent.id)).toBe(1);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    const said = await fromAgent(w.owner, w.conv, w.agent.id);
    expect(said.map((m) => [m.text, m.ack])).toEqual([["好的，我来定。", undefined]]);
    expect(said[0]!.timers).toHaveLength(1);
    // A page that is open hears that the words it has are the answer.
    const pushed = s.events.filter((e) => e.type === "message" && e.message.senderId === w.agent.id);
    expect(pushed[0]!.message.ack).toBe(true);
    expect(pushed.at(-1)!.message).toMatchObject({ seq: said[0]!.seq, text: "好的，我来定。" });
    expect(pushed.at(-1)!.message.ack).toBeUndefined();

    // The next reply is shown them once, as what the Agent said.
    await say(w.owner, w.conv, "谢谢");
    gateway.reply("不客气。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const shown = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(shown.split("好的，我来定。")).toHaveLength(2);
  });

  it("a last round that only thought is one that said nothing: no empty message stands beside the words", async () => {
    const w = await owned("tc_thought");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }], { text: "好的，我来定。" }).reply("", { reasoning: "已经说过了，不用再说。" });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => m.text)).toEqual(["好的，我来定。"]);
  });

  it("in a group the same: every member has the words, and nobody a failure", async () => {
    const owner = await signUp(app, "tc_group");
    const mia = await signUp(app, "tc_group_m");
    const agent = await mustCreateAgent(app, owner, { handle: "tc_group_bot", model: FAST, persona: "简短。" });
    const g = await group(app, owner, "打卡群", [mia, await signUp(app, "tc_group_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    // (Its owner's call: a timer is set for nobody else.)
    await say(owner, g, "@tc_group_bot 每周一早上八点告诉我们这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }], { text: "好的，我来定。" }).empty();
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await timers(agent.id)).toBe(1);
    expect(await runs(g)).toEqual([{ status: "done", error: null }]);
    expect((await fromAgent(mia, g, agent.id)).map((m) => [m.text, m.ack])).toEqual([["好的，我来定。", undefined]]);
  });

  it("without any words, the Agent is asked once more, with no tools, and says it", async () => {
    const w = await owned("tc_asked");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }]).empty().reply("定好了，每周一早上八点。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const closing = gateway.calls[2]!;
    expect(gateway.calls).toHaveLength(3);
    expect(closing.toolChoice).toBe("none");
    expect(closing.system.endsWith(FINAL_LINES.silent)).toBe(true);
    expect(closing.steps).toHaveLength(1);
    expect(await timers(w.agent.id)).toBe(1);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    const said = await fromAgent(w.owner, w.conv, w.agent.id);
    expect(said.map((m) => [m.text, m.timers?.length])).toEqual([["定好了，每周一早上八点。", 1]]);
  });

  it("asked once more and still silent: it ends as a reply that said nothing, after that one extra call", async () => {
    const w = await owned("tc_silent");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }]).empty().empty();
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(3);
    expect(await runs(w.conv)).toEqual([{ status: "failed", error: "provider_unavailable" }]);
    expect(await fromAgent(w.owner, w.conv, w.agent.id)).toEqual([]);
  });

  it("a tool that refused did nothing: the words before it are no answer, and the Agent is asked once more", async () => {
    const w = await owned("tc_refused");
    await say(w.owner, w.conv, "取消那个提醒");
    gateway.callTools([{ name: TIMER, input: { do: "stop", number: 9 } }], { text: "好的，我来取消。" }).empty().reply("没有找到这个提醒。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(3);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => [m.text, m.ack])).toEqual([["好的，我来取消。", true], ["没有找到这个提醒。", undefined]]);
  });

  it("words that only announced a lookup are no answer: the Agent is asked once more for what it found", async () => {
    const w = await owned("tc_lookup");
    await say(w.owner, w.conv, "我上次说的书叫什么");
    gateway.callTools([{ name: "search_messages", input: { query: "上次的书" } }], { text: "我帮你查一下。" }).empty().reply("没有找到，你记得大概什么时候说的吗？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(3);
    expect(gateway.calls[2]!.system.endsWith(FINAL_LINES.silent)).toBe(true);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => [m.text, m.ack])).toEqual([["我帮你查一下。", true], ["没有找到，你记得大概什么时候说的吗？", undefined]]);
  });

  it("a list that worked and then a stop that did not: nothing was changed, so the words before them are no answer", async () => {
    const w = await owned("tc_list");
    await say(w.owner, w.conv, "取消那个提醒");
    gateway.callTools([{ name: TIMER, input: { do: "list" } }], { text: "好的，我来取消。" }).callTools([{ name: TIMER, input: { do: "stop", number: 9 } }]).empty().reply("没有找到这个提醒。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(4);
    expect(await runs(w.conv)).toEqual([{ status: "done", error: null }]);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => [m.text, m.ack])).toEqual([["好的，我来取消。", true], ["没有找到这个提醒。", undefined]]);
  });

  it("a lookup and then the change it was for: the words before both are the answer", async () => {
    const w = await owned("tc_list_stop");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }]).reply("定好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await say(w.owner, w.conv, "取消那个提醒");
    gateway.callTools([{ name: TIMER, input: { do: "list" } }], { text: "好的，我来取消。" }).callTools([{ name: TIMER, input: { do: "stop", number: 1 } }]).empty();
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => [m.text, m.ack])).toEqual([["定好了。", undefined], ["好的，我来取消。", undefined]]);
  });

  it("one timer set and the next refused: the words promised both, so the Agent is asked once more", async () => {
    const w = await owned("tc_second");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气，再定一个昨天的");
    gateway
      .callTools([{ name: TIMER, input: WEEKLY }, { name: TIMER, input: { do: "set", repeat: "once", date: "2026-12-01", time: "08:00", what: "昨天的事" } }], { text: "好的，两个都定上。" })
      .empty()
      .reply("每周一的定好了，另一个时间已经过了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await timers(w.agent.id)).toBe(1);
    expect(gateway.calls).toHaveLength(3);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => m.text)).toEqual(["好的，两个都定上。", "每周一的定好了，另一个时间已经过了。"]);
  });

  it("a last call that failed is still told as the failure it was", async () => {
    const w = await owned("tc_failed");
    await say(w.owner, w.conv, "每周一早上八点告诉我这周的天气");
    gateway.callTools([{ name: TIMER, input: WEEKLY }], { text: "好的，我来定。" }).fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await runs(w.conv)).toEqual([{ status: "failed", error: "provider_unavailable" }]);
    expect((await fromAgent(w.owner, w.conv, w.agent.id)).map((m) => [m.text, m.ack])).toEqual([["好的，我来定。", true]]);
  });
});
