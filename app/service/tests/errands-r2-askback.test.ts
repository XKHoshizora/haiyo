import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { type AskDeps, createAskTool } from "../src/errands/ask.ts";
import { BUILT } from "../src/errands/basis.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { type AskPerson, type PersonAsk, type PersonOutcome, storePersonInstruction } from "../src/errands/to-person.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { pinToPerson } from "./helpers/errands.ts";

pinToPerson();

/**
 * An errand to a person, R2 A (tester s08): a reply to "which of the two?" that names one of them selects that one. On a reply to an
 * ask-back offering a person, the REPLY ALONE is read first in the production form (INTENT with `others`): exactly one offered choice
 * passing there is the recipient, and the instruction is the reply's own words; a bare name or pointer (nothing passes alone), two or
 * none → the reading as before (the joined turns, narrowed to the one named). The real judgement path, scripted per (said, who, others).
 * Synthetic data.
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
type State = { said: string; who: string; others: string[] };
/** The judge answers each state by `yes(state)`. */
const judgeBy = (yes: (s: State) => boolean) => judge.answer((state) => ({ intent: intentIs(yes(JSON.parse(state) as State) ? 0.9 : 0.1) }));
const states = (): State[] => judge.calls.map((c) => JSON.parse(c.state) as State);
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});

const calls: PersonAsk[] = [];
const fake: AskPerson = async (_deps: AskDeps, ask) => {
  calls.push(ask);
  return db.tx(async (t): Promise<PersonOutcome> => {
    const d = await ask.redecide(t);
    if (d.outcome !== "person" || d.id !== ask.personId) return { state: "unavailable", redecided: d };
    await storePersonInstruction(t, ask, { outcome: "started", errandId: null, revision: 0 });
    return { state: "started" };
  });
};
const tool = () => createAskTool({ db, judge, config: config(), log, askPerson: fake });

let a: Actor;
let zhe: Actor;
let zhou: Actor;
let x: { id: string; own: string };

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

async function turn(text: string) {
  const seq = await message(x.own, a.id, text);
  const runId = await run([seq]);
  return { runId, seq, got: await tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

async function delivered(runId: string): Promise<void> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', $4::jsonb, $5)", [x.own, seq, x.id, JSON.stringify({ text: "先问哪一位？" }), runId]);
}

async function friendNamed(handle: string, name: string): Promise<Actor> {
  const p = await signUp(app, handle);
  await db.query("update principals set display_name = $2 where id = $1", [p.id, name]);
  await befriend(app, a, p);
  return p;
}

const named = (p: Actor, name: string) => ({ name, handle: `@${p.handle}`, type: "好友" });
const FIRST = "帮我问问阿哲和小周要不要去逛？";

/** The first turn, asked back (`several`); the ask-back delivered; the judge's calls cleared. */
async function askedBack(): Promise<number> {
  const first = await turn(FIRST);
  expect(first.got.state).toBe("ambiguous");
  expect((first.got as { reason?: string }).reason).toBe("several");
  await delivered(first.runId);
  judge.calls.splice(0);
  return first.seq;
}

beforeEach(async () => {
  Object.assign(BUILT, { toPerson: true });
  judge.calls.splice(0);
  judgeBy(() => true);
  calls.splice(0);
  a = await signUp(app, "alice");
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  x = { id: created.id as string, own: created.conversationId as string };
  zhe = await friendNamed("zhe", "阿哲");
  zhou = await friendNamed("zhou", "小周");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("R2 A: a reply to “which of the two?” that names one of them selects that one", () => {
  test("s08: 「那问问小周，阿哲周六去不去市集？…」 — 小周 alone passes on the reply alone: 小周, the instruction the reply's own words", async () => {
    await askedBack();
    const REPLY = "那问问小周，阿哲周六去不去市集？我想顺路把书还他。";
    // Read alone, the reply asks 小周 about 阿哲; joined with the first turn both are recipients (what the real model said).
    judgeBy((s) => s.said !== REPLY || s.who === "小周");
    const reply = await turn(REPLY);
    expect(reply.got).toEqual({ state: "started", named: [named(zhou, "小周")] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.personId).toBe(zhou.id);
    expect([...calls[0]!.callSeqs]).toEqual([reply.seq]);
    expect(states()).toEqual([
      { said: REPLY, who: "小周", others: ["阿哲"] },
      { said: REPLY, who: "阿哲", others: ["小周"] },
    ]);
  });

  test("a bare name 「小周」: nothing to read alone — the joined turns, narrowed to 小周; the instruction both turns", async () => {
    const firstSeq = await askedBack();
    const reply = await turn("小周");
    expect(reply.got).toEqual({ state: "started", named: [named(zhou, "小周")] });
    expect([...calls[0]!.callSeqs]).toEqual([firstSeq, reply.seq]);
    expect(states().map((s) => s.said)).toEqual([`${FIRST}\n小周`]);
  });

  test("「先问阿哲」: nothing passes on the reply alone — the joined turns decide, 阿哲, the instruction both turns", async () => {
    const firstSeq = await askedBack();
    judgeBy((s) => s.said !== "先问阿哲");
    const reply = await turn("先问阿哲");
    expect(reply.got).toEqual({ state: "started", named: [named(zhe, "阿哲")] });
    expect([...calls[0]!.callSeqs]).toEqual([firstSeq, reply.seq]);
    expect(states()).toEqual([
      { said: "先问阿哲", who: "阿哲", others: [] },
      { said: `${FIRST}\n先问阿哲`, who: "阿哲", others: [] },
    ]);
  });

  test("both pass on the reply alone: the joined reading as before (still two — asked back again)", async () => {
    await askedBack();
    const reply = await turn("那都问问吧，阿哲和小周");
    expect(reply.got.state).toBe("ambiguous");
    expect((reply.got as { reason?: string }).reason).toBe("several");
    expect(calls).toHaveLength(0);
  });

  test("a reply naming someone NOT offered beside an offered one: the outside rule as before — asked back about that one", async () => {
    const li = await friendNamed("li", "小李");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await askedBack();
    // 小李 passes alone and joined, 阿哲 nowhere: the one passing alone was not offered → the joined reading, 小李 outside the choices.
    judgeBy((s) => s.who === "小李");
    const reply = await turn("不找阿哲了，问问小李周六去不去");
    expect(reply.got.state).toBe("ambiguous");
    expect((reply.got as { named?: unknown[] }).named).toEqual([named(li, "小李")]);
    expect(calls).toHaveLength(0);
  });

  test("a reply naming only someone not offered is no answer to the ask-back: a fresh ask, as before", async () => {
    const li = await friendNamed("li", "小李");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const firstSeq = await askedBack();
    const reply = await turn("那问问小李，周六去不去");
    expect(reply.got).toEqual({ state: "started", named: [named(li, "小李")] });
    expect([...calls[0]!.callSeqs]).toEqual([reply.seq]);
    expect(firstSeq).toBeLessThan(reply.seq);
  });
});
