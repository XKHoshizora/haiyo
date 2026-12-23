import { beforeEach, describe, expect, it } from "vitest";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { loadConfig } from "../src/config.ts";
import { INTENT_QUESTION, NAMED_QUESTION } from "../src/errands/judge.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 4, item 1: the browser spec (app/web/e2e/errands.spec.mjs) runs errands AS SHIPPED — no threshold set, only
 * the Agent social switch on. This is walk 2 on the real app under those defaults (the measured `intentAt`, `typedAt`, `namedAt`,
 * `revealsAt`; `useAt` and `relatedAt` closed; the hold and the sweep shortened for the test only), the judge answering as a calibrated
 * one would (the browser suite's judge stub answers the same choices): the vault note A's sentence points at is named and released, the
 * opening is posted, Y answers, X reports, done.
 * I3's flip: the shipped defaults are milestone 2's — `turnsPerSide` 20 and the measured routing thresholds — so Y's answer is routed (the
 * judge reads it `done`), the thread settles, and both finals are written: X's to A, Y's to B.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
// Test-only timings: the browser's 10-second hold would only slow this file down; nothing else is set.
const ERRANDS = { holdSeconds: 0, sweepMs: 3_600_000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify(ERRANDS) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

const ALLERGY = "我对花生和虾过敏";

function judgeAnswers(state: string, questions: readonly { key: string }[]): ScriptedAnswers {
  if (state.startsWith("主人对助手说的话：\n")) {
    const pointed = state.endsWith(ALLERGY) ? 0.9 : 0;
    return { note: Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((o) => [o, o === "pointed" ? pointed : o === "unrelated" ? 1 - pointed : 0])) };
  }
  const parsed = JSON.parse(state) as Record<string, unknown>;
  // (I3's flip: the routing is shipped — Y's answer says it all, thanks and no question: `done`, consulting nobody.)
  if ("topic" in parsed && "text" in parsed) return { next: { circles: 0, reply: 0.05, owner: 0, done: 0.95 }, consults: 0.02 };
  if ("said" in parsed && "who" in parsed) {
    // P7b, errands to a person built: 小林 is A's friend, so her name is judged too (P1's stated cost). In 「让阿默告诉小林…」 the assistant is
    // to contact 阿默 and 小林 is only who the message is for — INTENT's `other_one`, as a calibrated judge (and the browser's stub) answers.
    if (parsed.who === "小林") return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "other_one" ? 0.9 : o === "ask_contact" ? 0.1 : 0])) };
    return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0])) };
  }
  const out: ScriptedAnswers = {};
  for (const q of questions) out[q.key] = q.key.startsWith("reveals_") ? 0.05 : q.key.startsWith("use_") ? 0.9 : 0.1;
  return out;
}

async function runAll(): Promise<number> {
  let n = 0;
  for (;;) {
    await app.deps.errands.idle();
    if (!(await app.agentWorker.runOnce())) {
      await app.deps.errands.idle();
      await new Promise((done) => setTimeout(done, 50));
      await app.deps.errands.idle();
      if (!(await app.agentWorker.runOnce())) return n;
    }
    n++;
  }
}

let a: Actor;
let b: Actor;
let x: { id: string; own: string };
let y: { id: string; own: string };
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(judgeAnswers);
  a = await signUp(app, "defa");
  b = await signUp(app, "defb");
  await befriend(app, a, b);
  const xs = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  const ys = await mustCreateAgent(app, b, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  y = { id: ys.id as string, own: ys.conversationId as string };
  await db.query("update principals set display_name = $2 where id = $1", [a.id, "阿夏"]);
  await db.query("update principals set display_name = $2 where id = $1", [b.id, "小林"]);
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, ALLERGY]);
});

describe("walk 2 under the shipped errands defaults (the browser spec's configuration)", () => {
  it("the configuration is the shipped one: on, cross-owner, every owner, the measured thresholds, use and related closed", () => {
    const e = app.deps.config.errands;
    const shipped = loadConfig({ DATABASE_URL: "postgres://x.invalid/x", AUTH_SECRET: "test-secret-test-secret-test-secret-0000", PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000", APP_ORIGIN: "http://localhost:5173" }).errands;
    expect({ ...e, holdSeconds: shipped.holdSeconds, sweepMs: shipped.sweepMs }).toEqual(shipped);
    expect([e.enabled, e.crossOwner, e.onlyOwners, e.intentAt, e.typedAt, e.namedAt, e.revealsAt, e.useAt, e.relatedAt]).toEqual([true, true, [], 0.5, 0.85, 0.75, 0.25, null, null]);
  });

  it("the vault note pointed at is named and released; posted; Y's answer; X's report; done", async () => {
    await seedErrand(app, { a, b, x: x.id, y: y.id, state: "done" });
    await api(app, a, "POST", `/api/conversations/${x.own}/messages`, { text: "让阿默告诉小林我对什么过敏，买食物的时候要注意一下", clientTxn: "def1" });
    const opening = `阿默你好, 我主人${ALLERGY}. 麻烦转告小林, 买食物的时候留意一下.`;
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去跟阿默说。");
    gateway.reply(opening);
    gateway.reply("好的, 我会转告小林, 买菜时避开花生和虾.");
    gateway.reply("阿默说会转告小林, 买菜时会避开花生和虾.");
    // (I3's flip: a cross-owner thread settled owes both finals — Y's to B as well, after X's.)
    gateway.reply("小记替阿夏转告, 阿夏对花生和虾过敏, 买食物时要避开.");
    expect(await runAll()).toBe(5);
    const e = (await db.query<{ id: string; state: string; opening_text: string }>("select id, state, opening_text from errands where initiator_id = $1 order by created_at desc limit 1", [x.id])).rows[0]!;
    expect(e.state).toBe("done");
    expect(e.opening_text).toBe(opening);
    const notes = await db.query("select o.text, en.how from errand_notes en join owner_notes o on o.id = en.note_id where en.errand_id = $1", [e.id]);
    expect(notes.rows).toEqual([{ text: ALLERGY, how: "named" }]);
    const reports = await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and (body -> 'report') = 'true'::jsonb order by seq", [x.own]);
    expect(reports.rows.map((r) => r.text)).toEqual(["阿默说会转告小林, 买菜时会避开花生和虾."]);
    const yReports = await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and (body -> 'report') = 'true'::jsonb order by seq", [y.own]);
    expect(yReports.rows.map((r) => r.text)).toEqual(["小记替阿夏转告, 阿夏对花生和虾过敏, 买食物时要避开."]);
    const lines = await db.query<{ code: string }>("select body ->> 'code' as code from messages where conversation_id = $1 and body ->> 'event' = 'errand_line' order by seq", [x.own]);
    expect(lines.rows.map((r) => r.code)).toEqual(["done"]);
  });
});
