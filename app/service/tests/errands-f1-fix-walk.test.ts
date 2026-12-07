import { beforeEach, describe, expect, it } from "vitest";
import { ASK_RULES_ANSWER, toolsPassage } from "../src/agents/runtime/prompt.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION } from "../src/errands/judge.ts";
import { deliver } from "../src/errands/deliver.ts";
import { addReport } from "../src/errands/store.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * ERRANDS F1, fix round 1, item 1 (review BLOCK 1): B's answer under Y's final report goes back through the PRODUCTION entry point of a
 * reply — B's message posted through the API, the reply run taken by the app's own worker, the toolbox the port offers (with the rule that
 * tells the Agent to call `ask_agent` for such a turn), a scripted model that calls `ask_agent` with no argument, and the app's own
 * `createErrands` (the real `continues` judgement at the shipped `continuesAt`, asked through a scripted judge transport — no injected
 * `continues`). The new errand Y → X is drafted and B's preview card is delivered into B's own conversation.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ holdSeconds: 600, sweepMs: 3_600_000 }) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

const SAID = "收到，告诉对方，我明天中午吃完饭就去";
const REPORT = "小记替阿夏来说 让你明天过去一趟。";

/** The continuation question: the real one, answered `answer` 0.97 (above the shipped 0.95); anything else: nothing passes. */
function judgeAnswers(state: string, questions: readonly { key: string }[]): ScriptedAnswers {
  if (questions.some((q) => q.key === "continues")) {
    const parsed = JSON.parse(state) as { report: string; said: string };
    const p = parsed.said === SAID && parsed.report.includes("让你明天过去一趟") ? 0.97 : 0.02;
    return { continues: Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? p : o === "ack_only" ? 1 - p : 0])) };
  }
  if (questions.some((q) => q.key === "intent")) return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "mention" ? 1 : 0])) };
  const out: ScriptedAnswers = {};
  for (const q of questions) out[q.key] = 0.05;
  return out;
}

let a: Actor;
let b: Actor;
let x: { id: string; own: string };
let y: { id: string; own: string };
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(judgeAnswers);
  a = await signUp(app, "fxa");
  b = await signUp(app, "fxb");
  await befriend(app, a, b);
  const xs = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  const ys = await mustCreateAgent(app, b, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  y = { id: ys.id as string, own: ys.conversationId as string };
  await db.query("update principals set display_name = $2 where id = $1", [a.id, "阿夏"]);
  await db.query("update principals set display_name = $2 where id = $1", [b.id, "小周"]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("F1 fix 1: the Agent calls the tool for an answer to a report", () => {
  it("the passage: once extensions are built, the rules say to use ask_agent when the owner answers what an errand just brought — the tool works out for whom, the owner is not asked who 对方 is; no sentence to say", () => {
    expect(ASK_RULES_ANSWER).toMatch(/转述/);
    expect(ASK_RULES_ANSWER).toMatch(/也用这个工具/);
    expect(ASK_RULES_ANSWER).toMatch(/回给谁由系统/);
    expect(ASK_RULES_ANSWER).toMatch(/不要先问主人对方是谁/);
    expect(ASK_RULES_ANSWER).not.toMatch(/它|！|!|「/);
    const passage = toolsPassage("own", undefined, true);
    expect(passage).toContain(ASK_RULES_ANSWER);
    expect(passage.indexOf(ASK_RULES_ANSWER)).toBeGreaterThan(passage.indexOf("还有一个工具 ask_agent"));
    // Not offered the tool: not told.
    expect(toolsPassage("own", undefined, false)).not.toContain(ASK_RULES_ANSWER);
  });

  it("B's turn under Y's final report, through the run: the model is told the rule, calls ask_agent with no argument, the real continues judgement passes it, the errand Y → X is drafted and B's preview card delivered", async () => {
    const s = await seedErrand(app, { a, b, x: x.id, y: y.id, state: "done" });
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "target", kind: "final", text: REPORT }));
    await deliver({ db, config: app.deps.config, log: app.log }, s.errand.id);
    await api(app, b, "POST", `/api/conversations/${y.own}/messages`, { text: SAID, clientTxn: "fxb1" });
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我这就替你回话。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.deps.errands.idle();
    // The reply was offered the tool, told the rule.
    const first = gateway.calls[0]!;
    expect(first.system).toContain(ASK_RULES_ANSWER);
    expect(JSON.stringify(first.tools ?? [])).toContain(ASK_AGENT);
    // The real judgement was asked: CONTINUES over { report, said }.
    const asked = judge.calls.filter((c) => c.questions.some((q) => q.key === "continues"));
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.state)).toEqual({ report: REPORT, said: SAID });
    // The new errand Y → X (B's), drafting, from B's own conversation.
    const made = (await db.query<{ id: string; owner_id: string; target_id: string; state: string; own_conversation_id: string }>(
      "select id, owner_id, target_id, state, own_conversation_id from errands where initiator_id = $1",
      [y.id],
    )).rows;
    expect(made).toEqual([{ id: expect.any(String), owner_id: b.id, target_id: x.id, state: "drafting", own_conversation_id: y.own }]);
    // B's preview card, delivered: a message in B's own conversation with Y, the errand's card event.
    const cards = await db.query<{ sender_id: string }>(
      "select sender_id from messages where conversation_id = $1 and body ->> 'event' = 'errand' and body ->> 'errandId' = $2",
      [y.own, made[0]!.id],
    );
    expect(cards.rows).toEqual([{ sender_id: expect.any(String) }]);
    // Nothing reached X's side yet.
    expect((await db.query("select 1 from errands where id = $1 and conversation_id is null", [made[0]!.id])).rowCount).toBe(1);
  });
});
