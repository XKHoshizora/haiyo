import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { siteDay } from "../../src/accounts/store.ts";
import { optionsFor } from "../../src/agents/proactive/candidates.ts";
import { runSummary } from "../../src/agents/summary/job.ts";
import { liveAgents, newDreamState, runDreamJob } from "../../src/memory/dream.ts";
import { startNoteJudge } from "../../src/memory/judge.ts";
import { runPersonaAid } from "../../src/memory/persona-aid.ts";
import { reviewableAgent, runReview } from "../../src/memory/pipeline.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";
import { scriptedGateway } from "../helpers/models.ts";

/**
 * External Agents, task S6 (design 2026-12-01 revision 4, §2.7 "The site's own calls are restored", ruling F; §0 sentence 9): the site's
 * small calls for an Agent never needed the Agent's own model, so an Agent WITHOUT one — as an external Agent is (`model_source` null,
 * §2.1: its replies come from its owner's product) — still gets them, under its owner's ordinary allowances: the rolling summary (on the
 * owner's memory model, charged to the memory allowance), the memory review and dreams (which Agents they take), the persona aid (which
 * personas it claims). Only the reply is never site-paid: proactive replies ARE replies, and stay off — such an Agent is never an option
 * of the judgement however its switch is set.
 *
 * Nothing in those paths reads the Agent's model today; these tests pin it (a gate added there turns them red: the report's mutation
 * table). Every assertion is on stored rows or on what the path returns.
 */

const model = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  label: id,
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "SMALL_CALLS_TEST_KEY",
  model: `${id}-1`,
  inputMicroPerToken: 1,
  outputMicroPerToken: 1,
  maxOutputTokens: 300,
  contextTokens: 3000,
  vision: false,
  pdf: false,
  reasoning: [],
  ...over,
});
const ENV = {
  SMALL_CALLS_TEST_KEY: "not-a-real-key",
  AGENT_TIERS: JSON.stringify({ free: 20, plus: 25 }),
  SITE_MODELS: JSON.stringify([model("small"), model("keeper", { contextTokens: 200_000, maxOutputTokens: 4000 })]),
  MEMORY: JSON.stringify({ model: "keeper", summaryMinIntervalMs: 0 }),
};
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "SMALL_CALLS_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const gateway = scriptedGateway();
// The judgement model, scripted (nothing leaves the process): every question it is asked is answered `p` (the persona aid's fact, a
// sorting, a dream's faithfulness).
const judge = scriptedJudge();
const P = 0.9;
const { app, db, clock } = useApp({ env: ENV, config: { social: { enabled: true }, judge: JUDGE }, models: gateway, judge, agentWorker: false, memory: true });
beforeEach(() => {
  clock.reset();
  judge.calls.splice(0);
  judge.answer((_s, qs) => Object.fromEntries(qs.filter((q) => q.type === "noul").map((q) => [q.key, P])));
});
afterEach(async () => {
  await app.deps.memory!.idle();
  expect(gateway.pending()).toBe(0);
});

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exsc${++n}x${Math.floor(Math.random() * 1e6)}`);

/** An Agent of `owner` (memory on unless said), then made model-less as an external Agent is (§2.1). */
async function modelLess(owner: Actor, over: Record<string, unknown> = {}): Promise<{ id: string; conversationId: string }> {
  const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "small" }, ...over })) as { id: string; conversationId: string };
  await db.query("update agents set model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
  return agent;
}

const long = (i: number): string => `第${i}条：` + "旅行计划的细节".repeat(14);
const ANSWER = JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "聊了旅行计划" }], 定下的事: [], 还没解决的: [] });

const today = () => siteDay(new Date(), app.deps.config.siteTimezone);
/** What the owner's memory allowance has used today, in micro-points (`memory_usage`). */
const memoryUsed = async (ownerId: string): Promise<bigint> =>
  BigInt((await db.query<{ u: string }>("select coalesce(sum(used_micro), 0)::text as u from memory_usage where owner_id = $1 and day = $2::date", [ownerId, today()])).rows[0]!.u);
/** The owner's memory allowance spent for today. */
const spendAllowance = (ownerId: string) =>
  db.query("insert into memory_usage (owner_id, day, used_micro) values ($1, $2::date, $3) on conflict (owner_id, day) do update set used_micro = excluded.used_micro", [
    ownerId,
    today(),
    (BigInt(app.deps.config.memory.freeDailyPoints) * 1_000_000n).toString(),
  ]);
/** The owner's memory calls, settled: what each was charged to and took of the memory allowance. */
const memoryRuns = async (ownerId: string) =>
  (
    await db.query<{ charge: string; memory: string }>(
      "select r.charge_to as charge, u.memory_micro::text as memory from agent_runs r join usage_records u on u.run_id = r.id where r.owner_id = $1 and r.purpose = 'memory' order by r.created_at",
      [ownerId],
    )
  ).rows;
const pipeline = (later = 0) => ({ db, config: app.deps.config, models: gateway, judge, log: app.log, inFlight: new Set<string>(), conversations: app.deps.conversations, now: () => clock.now() + later });
const summarise = (agent: { id: string; conversationId: string }, upTo: number) =>
  runSummary(
    { db, config: app.deps.config, models: gateway, log: app.log, inFlight: new Set<string>(), now: clock.now },
    { kind: "summary", agentId: agent.id, conversationId: agent.conversationId, upTo },
    { closing: new AbortController().signal },
  );
const summaries = async (agent: { id: string; conversationId: string }) =>
  (await db.query("select 1 from conversation_summaries where conversation_id = $1 and agent_id = $2", [agent.conversationId, agent.id])).rowCount;
const say = (conversationId: string, sender: string, text: string) => db.tx((t) => insertMessage(t, conversationId, sender, "text", { text }, null));
const ownerNotes = async (ownerId: string) => (await db.query<{ text: string }>("select text from owner_notes where owner_id = $1 order by created_at, id", [ownerId])).rows.map((r) => r.text);
const seedNote = async (owner: Actor, text: string) => {
  const res = await api(app, owner, "POST", "/api/memory/notes", { text, vault: false });
  expect(res.status).toBe(201);
};
const ops = (...o: unknown[]) => JSON.stringify({ ops: o });

describe("the site's small calls for an Agent without a model of its own (§2.7)", () => {
  it("the rolling summary is made on the owner's memory model, paid from the memory allowance, and stored for the projection; with the allowance spent none is made", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { memory: false });
    const seqs: number[] = [];
    for (let i = 0; i < 30; i++) seqs.push((await say(agent.conversationId, i % 2 === 0 ? owner.id : agent.id, long(i))).seq);
    gateway.reply(ANSWER);
    await summarise(agent, seqs.at(-1)!);
    expect(await summaries(agent)).toBe(1);
    const memory = await db.query<{ source: string; model: string; charge: string }>(
      "select source, model, charge_to as charge from agent_runs where owner_id = $1 and purpose = 'memory'",
      [owner.id],
    );
    expect(memory.rows).toEqual([{ source: "site", model: "keeper", charge: "memory" }]);
    // The memory allowance paid it, and nothing else (the balance, the free allowance) did.
    const [run] = await memoryRuns(owner.id);
    expect(BigInt(run!.memory)).toBeGreaterThan(0n);
    expect(await memoryUsed(owner.id)).toBe(BigInt(run!.memory));

    // Another owner's, the allowance spent: no call, no run, no summary (the owner's ordinary allowance, as for an in-site Agent).
    const spent = await person();
    const other = await modelLess(spent, { memory: false });
    const later: number[] = [];
    for (let i = 0; i < 30; i++) later.push((await say(other.conversationId, i % 2 === 0 ? spent.id : other.id, long(i))).seq);
    await spendAllowance(spent.id);
    const calls = gateway.calls.length;
    await summarise(other, later.at(-1)!);
    expect(gateway.calls.length).toBe(calls);
    expect(await summaries(other)).toBe(0);
    expect(await memoryRuns(spent.id)).toEqual([]);
  });

  it("the memory review runs for it: what the owner said is learned as a note, the call paid from the memory allowance; with the allowance spent it is refused and nothing is learned", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { memory: true });
    expect((await reviewableAgent(db, agent.id))?.id).toBe(agent.id);
    await say(agent.conversationId, owner.id, "记住，我喜欢喝茶，不加糖");
    gateway.reply(ops({ op: "add", kind: "owner", text: "喜欢喝茶，不加糖" }));
    await runReview(pipeline(), { kind: "review", agentId: agent.id, conversationId: agent.conversationId }, { closing: new AbortController().signal, attempted: () => {} });
    expect(await ownerNotes(owner.id)).toEqual(["喜欢喝茶，不加糖"]);
    const [run] = await memoryRuns(owner.id);
    expect(run!.charge).toBe("memory");
    expect(await memoryUsed(owner.id)).toBe(BigInt(run!.memory));
    expect(BigInt(run!.memory)).toBeGreaterThan(0n);

    const spent = await person();
    const other = await modelLess(spent, { memory: true });
    await say(other.conversationId, spent.id, "记住，我不吃香菜");
    await spendAllowance(spent.id);
    const calls = gateway.calls.length;
    expect(
      await runReview(pipeline(), { kind: "review", agentId: other.id, conversationId: other.conversationId }, { closing: new AbortController().signal, attempted: () => {} }),
    ).toBe("refused");
    expect(gateway.calls.length).toBe(calls);
    expect(await ownerNotes(spent.id)).toEqual([]);
    expect(await memoryRuns(spent.id)).toEqual([]);
  });

  it("the dream runs for it: the owner's notes are rewritten as the dream says, the call paid from the memory allowance; with the allowance spent no call is made", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { memory: true });
    expect((await liveAgents(db, owner.id)).map((a) => a.id)).toContain(agent.id);
    await seedNote(owner, "喜欢喝茶");
    const job = (who: Actor, agentId: string) => ({ kind: "dream" as const, agentId, conversationId: "dream", ownerId: who.id, scope: "all" });
    const ctx = () => ({ closing: new AbortController().signal, attempted: () => {}, dream: newDreamState(), enqueue: () => {} });
    gateway.reply(ops({ op: "rewrite", ref: "n1", text: "爱喝茶" }));
    await runDreamJob(pipeline(4 * 3_600_000), job(owner, agent.id), ctx());
    expect(await ownerNotes(owner.id)).toEqual(["爱喝茶"]);
    const [run] = await memoryRuns(owner.id);
    expect(run!.charge).toBe("memory");
    expect(await memoryUsed(owner.id)).toBe(BigInt(run!.memory));
    expect(BigInt(run!.memory)).toBeGreaterThan(0n);

    const spent = await person();
    const other = await modelLess(spent, { memory: true });
    await seedNote(spent, "不吃香菜");
    await spendAllowance(spent.id);
    const calls = gateway.calls.length;
    await runDreamJob(pipeline(4 * 3_600_000), job(spent, other.id), ctx());
    expect(gateway.calls.length).toBe(calls);
    expect(await ownerNotes(spent.id)).toEqual(["不吃香菜"]);
    expect(await memoryRuns(spent.id)).toEqual([]);
  });

  it("the persona aid claims its persona (the claim reads no model), asks the judgement of each sentence on the owner's count and leaves its card; at the owner's judgement limit nothing is asked", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { persona: "你说话简短。我住在杭州滨江区。" });
    await db.query("update agents set persona_version = persona_checked_version + 1 where principal_id = $1", [agent.id]);
    const worker = startNoteJudge({ db, config: app.deps.config, judge, log: app.log, conversations: app.deps.conversations, closing: new AbortController().signal }, { timer: false });
    const checked = async () =>
      (await db.query<{ due: boolean }>("select persona_version > persona_checked_version as due from agents where principal_id = $1", [agent.id])).rows[0]!.due;
    for (let i = 0; i < 50 && (await checked()); i++) await worker.runOnce();
    await worker.close();
    expect(await checked()).toBe(false);
    const cards = await db.query<{ sentence: string }>(
      "select body ->> 'sentence' as sentence from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'persona_fact' order by seq",
      [agent.conversationId],
    );
    expect(cards.rows.length).toBeGreaterThan(0);
    const judged = async (ownerId: string) =>
      (await db.query<{ calls: number }>("select coalesce(sum(calls), 0)::int as calls from memory_judge_usage where owner_id = $1", [ownerId])).rows[0]!.calls;
    expect(await judged(owner.id)).toBeGreaterThan(0);

    // The owner's judgements of the day used up: nothing asked, no card.
    const spent = await person();
    const other = await modelLess(spent, { persona: "我住在杭州滨江区。" });
    await db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, $3)", [spent.id, today(), app.deps.config.memory.judgePerOwnerDay]);
    const p = (await db.query<{ persona: string; v: number }>("select persona, persona_version as v from agents where principal_id = $1", [other.id])).rows[0]!;
    const asked = judge.calls.length;
    await runPersonaAid({ db, config: app.deps.config, judge, conversations: app.deps.conversations, log: app.log }, { id: other.id, ownerId: spent.id, persona: p.persona, personaVersion: p.v, names: { agent: "", owner: "" } }, new AbortController().signal);
    expect(judge.calls.length).toBe(asked);
    expect(
      (await db.query("select 1 from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'persona_fact'", [other.conversationId])).rowCount,
    ).toBe(0);
  });

  it("proactive replies stay off: with its switch on it is never an option of the judgement; an Agent with a model beside it is", async () => {
    const owner = await person();
    const friend = await person();
    const g = await group(app, owner, "小组", [friend, await person()]);
    const withModel = (await mustCreateAgent(app, owner, { model: { source: "site", id: "small" } })) as { id: string };
    const without = await modelLess(owner);
    for (const id of [withModel.id, without.id]) {
      const added = await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: id });
      expect(added.status).toBe(201);
    }
    await db.query("update agents set proactive = true where principal_id = any($1::uuid[])", [[withModel.id, without.id]]);
    const m = await db.tx((t) => insertMessage(t, g, friend.id, "text", { text: "有人知道杭州哪里好玩吗" }, null));
    const options = await optionsFor(db, g, m.seq, friend.id, app.deps.config);
    expect(options.map((o) => o.agentId)).toEqual([withModel.id]);
  });
});
