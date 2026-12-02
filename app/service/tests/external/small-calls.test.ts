import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { optionsFor } from "../../src/agents/proactive/candidates.ts";
import { runSummary } from "../../src/agents/summary/job.ts";
import { liveAgents } from "../../src/memory/dream.ts";
import { startNoteJudge } from "../../src/memory/judge.ts";
import { reviewableAgent } from "../../src/memory/pipeline.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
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
const gateway = scriptedGateway();
const { app, db, clock } = useApp({ env: ENV, config: { social: { enabled: true } }, models: gateway, agentWorker: false, memory: true });
beforeEach(() => clock.reset());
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

describe("the site's small calls for an Agent without a model of its own (§2.7)", () => {
  it("the rolling summary is made on the owner's memory model, paid from the memory allowance, and stored for the projection", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { memory: false });
    const seqs: number[] = [];
    for (let i = 0; i < 30; i++) seqs.push((await db.tx((t) => insertMessage(t, agent.conversationId, i % 2 === 0 ? owner.id : agent.id, "text", { text: long(i) }, null))).seq);
    gateway.reply(ANSWER);
    await runSummary(
      { db, config: app.deps.config, models: gateway, log: app.log, inFlight: new Set<string>(), now: clock.now },
      { kind: "summary", agentId: agent.id, conversationId: agent.conversationId, upTo: seqs.at(-1)! },
      { closing: new AbortController().signal },
    );
    const stored = await db.query<{ upto: string }>("select upto_seq::text as upto from conversation_summaries where conversation_id = $1 and agent_id = $2", [
      agent.conversationId,
      agent.id,
    ]);
    expect(stored.rows.map((r) => Number(r.upto))).toHaveLength(1);
    const memory = await db.query<{ source: string; model: string; charge: string }>(
      "select source, model, charge_to as charge from agent_runs where owner_id = $1 and purpose = 'memory'",
      [owner.id],
    );
    expect(memory.rows).toEqual([{ source: "site", model: "keeper", charge: "memory" }]);
  });

  it("the memory review and dreams take it: a model-less Agent with memory on is reviewable and among its owner's live Agents", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { memory: true });
    expect((await reviewableAgent(db, agent.id))?.id).toBe(agent.id);
    expect((await liveAgents(db, owner.id)).map((a) => a.id)).toContain(agent.id);
  });

  it("the persona aid claims its persona (the claim reads no model)", async () => {
    const owner = await person();
    const agent = await modelLess(owner, { persona: "你说话简短。我住在杭州。" });
    await db.query("update agents set persona_version = persona_checked_version + 1 where principal_id = $1", [agent.id]);
    const judge = startNoteJudge({ db, config: app.deps.config, judge: null, log: app.log, conversations: app.deps.conversations, closing: new AbortController().signal }, { timer: false });
    const checked = async () =>
      (await db.query<{ due: boolean }>("select persona_version > persona_checked_version as due from agents where principal_id = $1", [agent.id])).rows[0]!.due;
    for (let i = 0; i < 50 && (await checked()); i++) await judge.runOnce();
    await judge.close();
    expect(await checked()).toBe(false);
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
