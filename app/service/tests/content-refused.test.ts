import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A message the model's vendor will not take (audit of 2026-12-23, finding 7): the reply to it fails with a code of its own, and the
 * chat goes on, because the message is left out of what that same model is sent from then on. The failed run is what remembers it: its
 * error, the route it was called on and the calls it answered. Refused again without them, the trouble was elsewhere: then everything new
 * since the last answer on that route goes too, and the third message is answered (review of 2026-12-24, C). Another model is sent it all
 * as ever, and an answer the vendor held back says nothing against the message.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
const THINKER = { source: "site", id: "thinker" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `cr${++txn}`, ...extra });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
/** What the latest call sent of the conversation, as one text. */
const sent = (): string => (gateway.calls.at(-1) as ModelCall).messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n");
const answers = async () => expect(await app.agentWorker.runOnce()).toBe(true);
/** One message and its reply: with `words`, or refused. */
async function turn(who: Actor, conv: string, text: string, words: string | null, extra: Record<string, unknown> = {}): Promise<number> {
  const seq = await say(who, conv, text, extra);
  if (words === null) gateway.fail("content_refused", { status: 400 });
  else gateway.reply(words);
  await answers();
  return seq;
}
const runs = async (conv: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where conversation_id = $1 order by created_at, id", [conv])).rows;
const shownRun = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
const retry = async (owner: Actor, conv: string, agentId: string) => api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv, agentId) });

describe("a message its model's vendor refused", () => {
  it("fails the one reply, offered no 重试 on that model, and the next message is answered without it", async () => {
    const w = await owned("cr_own");
    await say(w.owner, w.conv, "先前聊过的事");
    gateway.reply("记得。");
    await answers();
    await say(w.owner, w.conv, "供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ status: "failed", error: "content_refused", retryable: false });
    expect(await retry(w.owner, w.conv, w.agent.id)).toMatchObject({ status: 409, json: { error: "content_refused" } });
    expect(gateway.calls.length - first).toBe(2);

    await say(w.owner, w.conv, "那说点别的");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("那说点别的");
    expect(sent()).not.toContain("供应商不收的这句");
    // Nothing else is left out.
    expect(sent()).toContain("先前聊过的事");
    expect(sent()).toContain("记得。");
    expect((await runs(w.conv)).map((r) => [r.status, r.error])).toEqual([["done", null], ["failed", "content_refused"], ["done", null]]);
    // Its owner still has the message.
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.map((m: { text: string }) => m.text)).toContain("供应商不收的这句");
  });

  it("another model may answer it: 重试 is offered once the Agent has one, and that model is sent the message", async () => {
    const w = await owned("cr_other");
    await grant(db, w.owner.id, 5_000_000n);
    await say(w.owner, w.conv, "供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { model: THINKER })).status).toBe(200);
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ error: "content_refused", retryable: true });
    expect((await retry(w.owner, w.conv, w.agent.id)).status).toBe(201);
    gateway.reply("这个我能说。");
    await answers();
    expect(sent()).toContain("供应商不收的这句");
    await say(w.owner, w.conv, "接着说");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("供应商不收的这句");
  });

  it("an answer the vendor held back is not the message's fault: it stays in what the model is sent, and 重试 is offered", async () => {
    const w = await owned("cr_answer");
    await say(w.owner, w.conv, "讲个故事");
    gateway.fail("answer_refused", { status: 400, afterText: "从前" });
    await answers();
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ status: "failed", error: "answer_refused", retryable: true });
    await say(w.owner, w.conv, "换个短的");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("讲个故事");
  });

  it("in a group only the call that was refused is left out, never what others wrote around it", async () => {
    const owner = await signUp(app, "cr_group");
    const mia = await signUp(app, "cr_group_m");
    const agent = await mustCreateAgent(app, owner, { handle: "cr_group_bot", model: FAST, persona: "简短。" });
    const g = await group(app, owner, "读书群", [mia, await signUp(app, "cr_group_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(mia, g, "大家周末读什么");
    await say(mia, g, "@cr_group_bot 供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    await say(owner, g, "@cr_group_bot 推荐一本书");
    gateway.reply("《边城》。");
    await answers();
    expect(sent()).toContain("推荐一本书");
    expect(sent()).toContain("大家周末读什么");
    expect(sent()).not.toContain("供应商不收的这句");
  });

  it("in a group a line nobody called the Agent with is refused twice at most: the third call is answered, and later ones stay whole", async () => {
    const owner = await signUp(app, "cr_uncalled");
    const wang = await signUp(app, "cr_uncalled_w");
    const li = await signUp(app, "cr_uncalled_l");
    const agent = await mustCreateAgent(app, owner, { handle: "cr_uncalled_bot", model: FAST, persona: "简短。" });
    const g = await group(app, owner, "读书群", [wang, li]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await turn(owner, g, "@cr_uncalled_bot 开场的问题", "好。");
    await say(wang, g, "供应商不收的这句");
    await turn(li, g, "@cr_uncalled_bot 无辜的第一问", null);
    expect(sent()).toContain("供应商不收的这句");
    await turn(li, g, "@cr_uncalled_bot 无辜的第二问", null);
    expect(sent()).not.toContain("无辜的第一问");
    await turn(li, g, "@cr_uncalled_bot 第三问", "在。");
    expect(sent()).toContain("第三问");
    expect(sent()).toContain("开场的问题");
    for (const gone of ["供应商不收的这句", "无辜的第一问", "无辜的第二问"]) expect(sent()).not.toContain(gone);

    // Answered there since: the next refusal is judged from here, and costs only itself.
    await say(wang, g, "周末读什么好");
    await turn(li, g, "@cr_uncalled_bot 又一句不收的", null);
    await turn(li, g, "@cr_uncalled_bot 最后一问", "行。");
    for (const kept of ["开场的问题", "第三问", "周末读什么好", "最后一问"]) expect(sent()).toContain(kept);
    for (const gone of ["供应商不收的这句", "又一句不收的"]) expect(sent()).not.toContain(gone);
  });

  it("after a change of model what the new one's vendor refuses of the past is refused twice at most, and the former one still has it", async () => {
    const w = await owned("cr_switch");
    await grant(db, w.owner.id, 5_000_000n);
    await turn(w.owner, w.conv, "从前说过的那句", "好。");
    const use = async (model: typeof FAST | typeof THINKER) => expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { model })).status).toBe(200);
    await use(THINKER);
    await turn(w.owner, w.conv, "换了以后第一句", null);
    await turn(w.owner, w.conv, "换了以后第二句", null);
    expect(sent()).toContain("从前说过的那句");
    await turn(w.owner, w.conv, "换了以后第三句", "在。");
    expect(sent()).toContain("换了以后第三句");
    for (const gone of ["从前说过的那句", "换了以后第一句", "换了以后第二句"]) expect(sent()).not.toContain(gone);
    await use(FAST);
    await turn(w.owner, w.conv, "换回来了", "好。");
    for (const kept of ["从前说过的那句", "换了以后第一句", "换了以后第三句"]) expect(sent()).toContain(kept);
  });

  it("an answer of the Agent's own that its vendor will not take back goes with the second refusal; the question before it stays", async () => {
    const w = await owned("cr_own_words");
    await turn(w.owner, w.conv, "先前的问题", "后来不收的回答");
    await turn(w.owner, w.conv, "第一句", null);
    await turn(w.owner, w.conv, "第二句", null);
    expect(sent()).toContain("后来不收的回答");
    await turn(w.owner, w.conv, "第三句", "在。");
    expect(sent()).toContain("先前的问题");
    expect(sent()).not.toContain("后来不收的回答");
  });

  it("three messages answered by one reply are left out together, and nothing before them", async () => {
    const w = await owned("cr_three");
    await turn(w.owner, w.conv, "先前聊过的事", "记得。");
    for (const text of ["连着说的甲", "连着说的乙"]) await say(w.owner, w.conv, text);
    await turn(w.owner, w.conv, "连着说的丙", null);
    for (const text of ["连着说的甲", "连着说的乙", "连着说的丙"]) expect(sent()).toContain(text);
    await turn(w.owner, w.conv, "那说点别的", "好。");
    for (const gone of ["连着说的甲", "连着说的乙", "连着说的丙"]) expect(sent()).not.toContain(gone);
    for (const kept of ["先前聊过的事", "记得。", "那说点别的"]) expect(sent()).toContain(kept);
  });

  it("a message that quotes a refused one is answered without the quote", async () => {
    const w = await owned("cr_quote");
    const refused = await turn(w.owner, w.conv, "供应商不收的这句", null);
    await turn(w.owner, w.conv, "这句怎么了", "没看到是哪句。", { replyToSeq: refused });
    expect(sent()).toContain("这句怎么了");
    expect(sent()).not.toContain("供应商不收的这句");
  });
});
