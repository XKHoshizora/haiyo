import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { loadOpening } from "../src/errands/loaders.ts";
import { JudgeError } from "../src/judge/client.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * An ask of the owner's that nothing took is still what they are asking (seen on the acceptance site, 2026-12-23): they asked their Agent
 * to go and ask another one, it only said that it would, and the next line was 「是的，就去问……，直接发」. The errand was made of that line
 * alone, which names no matter, and what went out was an older question. Here: the errand is made of both, and of nothing the owner did
 * not say as an ask to that very Agent. The real judgement path, scripted by the words it is shown. Synthetic data.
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
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});

let a: Actor;
interface AgentOf {
  id: string;
  own: string;
}
let x: AgentOf;
let y: AgentOf;

async function agentOf(part: string, name: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, a, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}

async function message(sender: string, text: string, body: Record<string, unknown> = {}): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [x.own, seq, sender, JSON.stringify({ text, ...body })]);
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

/** The owner's turn, answered in words alone: the tool was never called, whatever the answer says. */
async function onlySaid(text: string, answer = "好，我这就去问，发出去之前会先给你看。"): Promise<{ seq: number; runId: string }> {
  const seq = await message(a.id, text);
  const runId = await run([seq]);
  await message(x.id, answer);
  return { seq, runId };
}

/** The owner's turn whose reply calls the tool. */
async function asked(text: string) {
  const seq = await message(a.id, text);
  const runId = await run([seq]);
  const got = await createAskTool({ db, judge, config: config(), log })({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
  return { seq, runId, got };
}

/** The newest errand: whom it goes to, and the seqs its instruction is made of. */
const latest = async () =>
  (
    await db.query<{ id: string; target: string; seqs: number[] }>(
      `select e.id, e.target_id as target, i.call_seqs::int[] as seqs from errand_instructions i join errands e on e.id = i.errand_id order by i.max_seq desc limit 1`,
    )
  ).rows[0]!;
const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
/** An errand that is over: the next one to the same Agent is a new one. */
const over = () => db.query("update errands set state = 'ended', ended_at = now(), end_reason = 'withdrawn' where state <> 'ended'");
const words = () => judge.calls.map((c) => (JSON.parse(c.state) as { said: string }).said);

const HIKE = "帮我问问阿默，周六下午去爬山行不行";
const SIGN_UP = "帮我问问阿默：土曜のイベントの申し込み方法を教えて";
const GO = "是的，就去问阿默，直接发出去。";

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  a = await signUp(app, "alice");
  x = await agentOf("xa", "小助");
  y = await agentOf("yy", "阿默");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("an ask that nothing took, and the owner's next word", () => {
  test("the go-ahead after it is an errand about THAT matter: its instruction holds both messages, and not the older errand's", async () => {
    expect((await asked(HIKE)).got.state).toBe("started");
    await over();
    const signUpAsk = await onlySaid(SIGN_UP);
    const go = await asked(GO);
    expect(go.got.state).toBe("started");
    const e = await latest();
    expect(e.seqs).toEqual([signUpAsk.seq, go.seq]);
    const opening = await loadOpening(db, { errandId: e.id, revision: 0, attempt: 1, ownConversationId: x.own, ownerId: a.id, agentId: x.id, maxWeight: 4000 });
    expect(opening.instruction).toBe(`${SIGN_UP}\n${GO}`);
    // The older matter stays what it was: something said before, never part of the commission; and the ask is not told twice.
    expect(opening.history.map((t) => t.text)).toContain(HIKE);
    expect(opening.history.map((t) => t.text)).not.toContain(SIGN_UP);
  });

  test("a go-ahead that names nobody goes to the one the ask named", async () => {
    const before = await onlySaid(SIGN_UP);
    const go = await asked("好，发吧");
    expect(go.got.state).toBe("started");
    expect(await latest()).toMatchObject({ target: y.id, seqs: [before.seq, go.seq] });
    // The two are judged as one text: a word that takes the ask back is read with it.
    expect(words().at(-1)).toBe(`${SIGN_UP}\n好，发吧`);
    const id = (await db.query<{ id: string }>("select id from errand_instructions")).rows[0]!.id;
    expect(await readRecord(db, id)).toMatchObject({ turns: 2 });
  });

  test("a next line that takes it back starts nothing", async () => {
    await onlySaid(SIGN_UP);
    judge.answer((state) => ({ intent: intentIs((JSON.parse(state) as { said: string }).said.includes("算了") ? 0.1 : 0.9) }));
    expect((await asked("算了，不用了")).got.state).toBe("not_named");
    expect(await count("errands")).toBe(0);
  });

  test("the same ask pressed twice before anything went out: the matter of the first is not lost", async () => {
    const first = await onlySaid(SIGN_UP);
    const again = await onlySaid("你快去问阿默呀");
    const go = await asked("去问阿默，现在就去");
    expect((await latest()).seqs).toEqual([first.seq, again.seq, go.seq]);
  });
});

describe("what is never joined to an errand", () => {
  /** After `before`, a complete ask of its own: its instruction is its own message, alone. */
  async function alone(text = GO): Promise<void> {
    const go = await asked(text);
    expect(go.got.state).toBe("started");
    expect((await latest()).seqs).toEqual([go.seq]);
  }

  test("an ask an errand was made of", async () => {
    await asked(HIKE);
    await over();
    await alone();
  });

  test("words that only speak of that Agent: they were never meant for it", async () => {
    const PRIVATE = "阿默最近老是答非所问，我有点烦它";
    await onlySaid(PRIVATE);
    judge.answer((state) => ({ intent: intentIs((JSON.parse(state) as { said: string }).said === PRIVATE ? 0.1 : 0.9) }));
    await alone();
    // … nor with a line that names nobody: that line has no recipient, as before.
    await over();
    await onlySaid(PRIVATE);
    expect((await asked("嗯，好")).got.state).toBe("not_named");
  });

  test("an ask to somebody else", async () => {
    await agentOf("tz", "团子");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await onlySaid("帮我问问团子，明天几点开门");
    await alone();
  });

  test("an ask with other words of the owner's after it", async () => {
    await onlySaid(SIGN_UP);
    await onlySaid("算了，先不问了", "好。");
    await alone();
    // Those words answered by no reply are words all the same.
    await over();
    await onlySaid(SIGN_UP);
    await message(a.id, "先等等");
    await alone();
  });

  test("an ask whose reply the owner stopped, one they recalled, one from before a new topic, one said at the desk", async () => {
    const stopped = await onlySaid(SIGN_UP);
    await db.query("update agent_runs set stop_asked = true where id = $1", [stopped.runId]);
    await alone();
    await over();
    const recalled = await onlySaid(SIGN_UP);
    await db.query("update messages set removed_at = now(), body = '{}'::jsonb where conversation_id = $1 and seq = $2", [x.own, recalled.seq]);
    await alone();
    await over();
    await onlySaid(SIGN_UP);
    const reset = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
    await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'system', $4::jsonb)", [x.own, reset, a.id, JSON.stringify({ event: "topic_reset", actorId: a.id })]);
    await alone();
    await over();
    const desk = await onlySaid(SIGN_UP);
    await db.query(`update messages set body = body || '{"desk": true}'::jsonb where conversation_id = $1 and seq = $2`, [x.own, desk.seq]);
    await alone();
  });
});

test("the judge silent on the earlier ask: nothing is started or stored, so that asking again decides it whole", async () => {
  const before = await onlySaid(SIGN_UP);
  judge.answer((state) => ((JSON.parse(state) as { said: string }).said === SIGN_UP ? new JudgeError("timeout") : { intent: intentIs(0.9) }));
  const go = await asked(GO);
  expect(go.got.state).toBe("unavailable");
  expect(await count("errands")).toBe(0);
  expect(await count("errand_instructions")).toBe(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  await db.query("update agent_runs set status = 'failed', finished_at = now() where id = $1", [go.runId]);
  const again = await run([go.seq]);
  expect((await createAskTool({ db, judge, config: config(), log })({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("started");
  expect((await latest()).seqs).toEqual([before.seq, go.seq]);
});
