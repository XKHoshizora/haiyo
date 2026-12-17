import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { INTENT, INTENT_QUESTION } from "../src/errands/judge.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, J3b (docs/design/2026-12-06-recipient-list-check.md, "Measured": reading (c)): the recipient reading sees the other names. Each
 * judged key's INTENT state is `{ said, who, others }` — `others` the OTHER judged keys of the turn as typed, in order of first occurrence,
 * never `who` itself, never more than the keys the resolver judges (its cap: more, and nothing is asked); `[]` with one key. Nothing about
 * who a name is goes into the state (R2-2): no owner's name, no handle that was not typed, no type word. Synthetic data.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
/** The judge says yes to every `who` but those in `no`. */
const judgeSays = (no: string[] = []) => judge.answer((state) => ({ intent: intentIs(no.includes((JSON.parse(state) as { who: string }).who) ? 0.1 : 0.9) }));
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});
const tool = () => createAskTool({ db, judge, config: config(), log });

let a: Actor;
let b: Actor;
interface AgentOf {
  id: string;
  own: string;
  handle: string;
}
let x: AgentOf;
let y: AgentOf;

async function agentOf(owner: Actor, part: string, name: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
}

async function message(conversation: string, sender: string, text: string): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [conversation, seq, sender, JSON.stringify({ text })]);
  return seq;
}

async function run(seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [x.own, x.id, a.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

/** X's final reply of asking run `runId` (what lets the next turn answer an ask-back, A8). */
async function reply(runId: string, text: string): Promise<void> {
  const seq = await message(x.own, x.id, text);
  await db.query("update messages set client_txn = $3 where conversation_id = $1 and seq = $2", [x.own, seq, runId]);
}

async function turn(text: string) {
  const seq = await message(x.own, a.id, text);
  const runId = await run([seq]);
  return { runId, got: await tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

type IntentState = { said: string; who: string; others: string[] };
/** Every INTENT state sent, parsed, in order; each checked to be exactly `{ said, who, others }` (no other field), sent with INTENT. */
const states = (): IntentState[] =>
  judge.calls.map((c) => {
    expect(c.questions).toEqual([{ key: "intent", type: "choice", instructions: INTENT, options: INTENT_QUESTION.options }]);
    const s = JSON.parse(c.state) as IntentState;
    expect(Object.keys(s)).toEqual(["said", "who", "others"]);
    expect(c.state).toBe(JSON.stringify({ said: s.said, who: s.who, others: s.others }));
    return s;
  });

beforeEach(async () => {
  judge.calls.splice(0);
  judgeSays();
  a = await signUp(app, "alice");
  b = await signUp(app, "lin");
  await db.query("update principals set display_name = '小林' where id = $1", [b.id]);
  x = await agentOf(a, "xa", "小助");
  y = await agentOf(b, "amo", "阿默");
  await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("J3b: INTENT sees the other names (reading c)", () => {
  test("the wording is reading (c)'s: INTENT with the one sentence after its first", () => {
    const first = INTENT.indexOf("。") + 1;
    expect(INTENT.slice(first, first + "others 是 said 里出现的其他称呼（可能没有）。".length)).toBe("others 是 said 里出现的其他称呼（可能没有）。");
  });

  test("one matched key: others is []", async () => {
    expect((await turn("让阿默去问问明天的安排")).got.state).toBe("started");
    expect(states()).toEqual([{ said: "让阿默去问问明天的安排", who: "阿默", others: [] }]);
  });

  test("the owner's second Agent is asked once even when the asking Agent's name is its prefix", async () => {
    await agentOf(a, "second", "小助二");
    const said = "帮我去问一下小助二：周末露营，晴天和阴天各推荐做一件什么事？问完回来告诉我。";
    const { got } = await turn(said);
    expect(got.state).toBe("started");
    expect(states()).toEqual([{ said, who: "小助二", others: [] }]);
  });

  test("a nested name takes no place among the four judged keys or their lists of other names", async () => {
    await agentOf(a, "second", "小助二");
    await agentOf(a, "tz", "团子");
    await turn(`问小助二、团子、阿默和 @${y.handle}`);
    const got = states();
    expect(got.map((s) => s.who)).toEqual(["小助二", "团子", "阿默", `@${y.handle}`]);
    for (const s of got) expect(s.others).not.toContain("小助");
  });

  test("two matched keys: each sees the other, never itself; an owner's name typed (小林) is no key and not among others", async () => {
    await agentOf(a, "tz", "团子");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    judgeSays(["团子"]);
    const said = "让小林的阿默去问问团子什么时候回来";
    expect((await turn(said)).got.state).toBe("started");
    expect(states()).toEqual([
      { said, who: "阿默", others: ["团子"] },
      { said, who: "团子", others: ["阿默"] },
    ]);
  });

  test("four matched keys: each call carries the three others, in order of first occurrence, as typed (KAI, not Kai; the handle as typed)", async () => {
    await agentOf(a, "tz", "团子");
    await agentOf(a, "kai", "Kai");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const handle = `@${y.handle}`;
    const said = `问问 KAI 和团子，再让阿默转告 ${handle}`;
    await turn(said);
    const got = states();
    expect(got.map((s) => s.who)).toEqual(["KAI", "团子", "阿默", handle]);
    const all = ["KAI", "团子", "阿默", handle];
    for (const s of got) {
      expect(s.said).toBe(said);
      expect(s.others).toEqual(all.filter((w) => w !== s.who));
      expect(s.others).not.toContain(s.who);
      for (const o of s.others) expect(said).toContain(o);
    }
  });

  test("five matched keys: over the resolver's cap — nothing is asked, so no state carries more than the judged keys", async () => {
    await agentOf(a, "tz", "团子");
    await agentOf(a, "kai", "Kai");
    await agentOf(a, "mia", "Mia");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const { got } = await turn(`问问 KAI、Mia 和团子，再让阿默转告 @${y.handle}`);
    expect(got.state).toBe("ambiguous");
    expect(judge.calls).toHaveLength(0);
  });

  test("a clarification's reply: the keys that turn judges (the reply's), said both turns, others the other judged key", async () => {
    // A's own Agent of the same name beside Y: the first turn asks back.
    await agentOf(a, "zz", "阿默");
    await agentOf(a, "tz", "团子");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const first = await turn("让阿默去问问明天的安排");
    expect(first.got.state).toBe("ambiguous");
    expect(states()).toEqual([{ said: "让阿默去问问明天的安排", who: "阿默", others: [] }]);
    await reply(first.runId, "是哪一个阿默？");
    judge.calls.splice(0);
    judgeSays(["团子"]);
    const second = await turn("对，小林的阿默，不用找团子");
    expect(second.got.state).toBe("started");
    const said = "让阿默去问问明天的安排\n对，小林的阿默，不用找团子";
    expect(states()).toEqual([
      { said, who: "阿默", others: ["团子"] },
      { said, who: "团子", others: ["阿默"] },
    ]);
  });
});
