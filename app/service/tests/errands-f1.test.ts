import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { CONSULT_OWNER, runTool, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { OPENING_DATA, OPENING_TASK, openingSystemText } from "../src/agents/runtime/prompt.ts";
import type { Config } from "../src/config.ts";
import { createAskTool, type ContinuationJudge } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import type { Built } from "../src/errands/basis.ts";
import { deliver } from "../src/errands/deliver.ts";
import { loadOpening } from "../src/errands/loaders.ts";
import { createErrands } from "../src/errands/service.ts";
import { addReport, queueTurn } from "../src/errands/store.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";

/**
 * ERRANDS, task F1 (owner's test, 2026-12-05): an owner's words that answer a report go back to the other side — whether the thread is open
 * or has ended, from either side. A asked X to carry a message to B through Y; the thread settled; Y's report reached B in B's own
 * conversation with Y; B typed right under it 「收到，告诉对方，我明天中午吃完饭就去」. B's unnamed turn binds to that thread (it directly
 * follows, or replies to, the thread's latest report), the same `continues` judgement decides, and a NEW errand Y → X is drafted with the
 * report as its ground (`answers`, the opening's input), its card to B. And `consult_owner` answers (the real `createErrands`), and the
 * opening's prompt says who is written to and whose owner is who.
 */
const LIFTED: Built = { steps: true, extensions: true };
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, turnsPerSide: 20, ...errands },
});
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));

let started: string[] = [];
let asked: Array<{ said: string; report: string }> = [];
let continues: "yes" | "no" | "unavailable" = "yes";
const continuesDouble: ContinuationJudge = async (_ownerId, state) => {
  asked.push(state);
  return continues;
};
const tool = (c: Config = config()) => createAskTool({ db, judge, config: c, log, started: (id) => void started.push(id), built: LIFTED, continues: continuesDouble });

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

/** A message in `conversation`, as `sender` (body `extra` beside its text); its seq. */
async function message(conversation: string, sender: string, text: string, extra: Record<string, unknown> = {}): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [conversation, seq, sender, JSON.stringify({ text, ...extra })]);
  return seq;
}

/** A turn of `owner`'s in `agent`'s own conversation, and the tool asked from its asking run. */
async function turn(owner: Actor, agent: AgentOf, text: string, o: { c?: Config; extra?: Record<string, unknown> } = {}) {
  const seq = await message(agent.own, owner.id, text, o.extra);
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [agent.id, agent.own]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [agent.own, agent.id, owner.id, seq, [seq]],
  );
  const runId = rows[0]!.id;
  const ask = () => tool(o.c)({ runId, agentId: agent.id, ownerId: owner.id, conversationId: agent.own });
  return { seq, runId, ask, got: await ask() };
}

/** A's thread X → Y in `state` (S opened). */
const thread = (state: "open" | "done" | "ended") => seedErrand(app, { a, b, state, opened: true, x: x.id, y: y.id, nextSide: state === "open" ? "target" : null });

/** A report of `side` on `errandId`, delivered to that side's owner: its row id, its message id and seq in that own conversation. */
async function report(errandId: string, side: "initiator" | "target", text: string, kind: "interim" | "final" = "final") {
  await db.tx((t) => addReport(t, { errandId, side, kind, text }));
  await deliver({ db, config: config(), log }, errandId);
  const { rows } = await db.query<{ id: string; message_id: string; seq: string }>(
    `select r.id, m.id as message_id, m.seq::text as seq from errand_reports r join errand_deliveries d on d.report_id = r.id join messages m on m.id = d.message_id
      where r.errand_id = $1 order by r.created_at desc, m.seq desc limit 1`,
    [errandId],
  );
  return { id: rows[0]!.id, messageId: rows[0]!.message_id, seq: Number(rows[0]!.seq) };
}

/** X's row for Y live: Y may reach X (what an errand Y → X needs, as Y's row for X lets X reach Y). */
const yReachesX = () =>
  db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved') on conflict do nothing", [x.id, y.id, b.id]);

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandsOf = (initiator: string) =>
  db.query<{ id: string; owner_id: string; target_id: string; state: string; own_conversation_id: string }>(
    "select id, owner_id, target_id, state, own_conversation_id from errands where initiator_id = $1 order by created_at",
    [initiator],
  );

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  lines.splice(0);
  started = [];
  asked = [];
  continues = "yes";
  a = await signUp(app, "azhe");
  b = await signUp(app, "xzhou");
  x = await agentOf(a, "xa", "小记");
  y = await agentOf(b, "amo", "阿默");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("F1: an owner's answer to a report goes back (binding, both sides, after the end)", () => {
  test("B's turn directly under Y's final report of a settled thread → a NEW errand Y → X (B's), drafted with the report as its ground; the card to B; the judgement read B's words and the report as delivered", async () => {
    const s = await thread("done");
    await yReachesX();
    const r = await report(s.errand.id, "target", "阿哲托小记来说：让你明天过去一趟 https://map.example.test/x");
    const { seq, got } = await turn(b, y, "收到，告诉对方，我明天中午吃完饭就去");
    expect(got).toEqual({ state: "started" });
    expect(asked).toEqual([{ said: "收到，告诉对方，我明天中午吃完饭就去", report: expect.stringContaining("让你明天过去一趟") }]);
    expect(asked[0]!.report).not.toContain("example.test");
    const made = (await errandsOf(y.id)).rows;
    expect(made).toEqual([{ id: expect.any(String), owner_id: b.id, target_id: x.id, state: "drafting", own_conversation_id: y.own }]);
    const instruction = (await db.query<{ id: string; outcome: string; errand_id: string; matched_id: string; call_seqs: string[] }>(
      "select id, outcome, errand_id, matched_id, call_seqs::text[] as call_seqs from errand_instructions",
    )).rows;
    expect(instruction).toEqual([{ id: expect.any(String), outcome: "started", errand_id: made[0]!.id, matched_id: x.id, call_seqs: [String(seq)] }]);
    expect((await readRecord(db, instruction[0]!.id))?.answers).toBe(r.messageId);
    // The card to B (the preview, with withdraw / send now): nothing is sent before it.
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'card' and owner_id = $2 and agent_id = $3", [made[0]!.id, b.id, y.id])).toBe(1);
    expect(await count("errands where id = $1 and conversation_id is null", [made[0]!.id])).toBe(1);
    expect(started).toEqual([made[0]!.id]);
    // The opening's input: the report as delivered, what B is answering.
    const input = await loadOpening(db, { errandId: made[0]!.id, revision: 0, attempt: 1, ownConversationId: y.own, ownerId: b.id, agentId: y.id, maxWeight: 4000 });
    expect(input.answering).toContain("让你明天过去一趟");
    expect(input.answering).not.toContain("example.test");
    expect(input.instruction).toBe("收到，告诉对方，我明天中午吃完饭就去");
    const aName = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [a.id])).rows[0]!.n;
    expect(input.disclosed.names).toMatchObject({ y: "小记", b: aName });
  });

  test("the opening's request (the real port): the report as `answering`, the recipient's owner named as its owner", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲托小记来说：让你明天过去一趟");
    expect((await turn(b, y, "收到，告诉对方，我明天中午吃完饭就去")).got).toEqual({ state: "started" });
    const made = (await errandsOf(y.id)).rows[0]!;
    await db.query("update errands set notes_revision = 0 where id = $1", [made.id]);
    const gateway = scriptedGateway();
    const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held" };
    const { db: pool, blobs, conversations, reads } = app.deps;
    const c = config();
    const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built: LIFTED });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
    await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [y.id]);
    const q = await db.tx((t) => queueTurn(t, made.id, "initiator", "opening"));
    expect(q).not.toBe("deferred");
    gateway.reply("小记你好，请转告你的主人阿哲：小周明天中午吃完饭就过去。");
    expect(await worker.runOnce()).toBe(true);
    const system = gateway.calls.at(-1)!.system;
    const aName = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [a.id])).rows[0]!.n;
    const data = JSON.parse(system.slice(system.indexOf(OPENING_DATA) + OPENING_DATA.length).trim().split("\n")[0]!) as { to: Record<string, string>; answering?: string };
    expect(data.to).toEqual({ name: "小记", handle: x.handle, owner: aName });
    // (Cleaned as every string of the data is: `cleanText` folds the full-width colon.)
    expect(data.answering).toContain("让你明天过去一趟");
  });

  test("the same by quoting the report after other chat (replyToSeq) → the new errand", async () => {
    const s = await thread("done");
    await yReachesX();
    const r = await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await message(y.own, b.id, "今天天气不错");
    await message(y.own, y.id, "是啊，适合出门");
    expect((await turn(b, y, "就说我明天中午吃完饭就去", { extra: { replyToSeq: r.seq } })).got).toEqual({ state: "started" });
    expect((await errandsOf(y.id)).rows).toHaveLength(1);
    // Without the quote, after other chat: nothing binds (read as before).
    await message(y.own, y.id, "好的");
    expect((await turn(b, y, "再说一声我会带水果")).got.state).toBe("not_named");
    expect(asked).toHaveLength(1);
  });

  test("A's side after the end: A's turn under X's final report of an ended thread → a new errand X → Y (A's)", async () => {
    const s = await thread("ended");
    const r = await report(s.errand.id, "initiator", "阿默说小周明天中午过来");
    const { got } = await turn(a, x, "好，跟他说我在家等");
    expect(got).toEqual({ state: "started" });
    expect(asked[0]!.report).toBe("阿默说小周明天中午过来");
    const made = (await errandsOf(x.id)).rows.filter((e) => e.id !== s.errand.id);
    expect(made).toEqual([{ id: expect.any(String), owner_id: a.id, target_id: y.id, state: "drafting", own_conversation_id: x.own }]);
    const row = (await db.query<{ id: string }>("select id from errand_instructions where errand_id = $1", [made[0]!.id])).rows[0]!;
    expect((await readRecord(db, row.id))?.answers).toBe(r.messageId);
  });

  test("a newer thread between the pair makes the old report unbound (the newest thread is the one a reply means)", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    // A newer errand of the pair (any direction, any state) since: here A's, withdrawn.
    await seedErrand(app, { a, b, state: "ended", x: x.id, y: y.id });
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    expect(asked).toEqual([]);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("`continues` says no → read as before: an ended thread's `not_named`; an open thread on B's side `in_thread` with its peer", async () => {
    continues = "no";
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    expect((await turn(b, y, "今天好累")).got.state).toBe("not_named");
    expect(asked).toHaveLength(1);
    expect((await errandsOf(y.id)).rows).toEqual([]);
    // An open thread (a fresh pair): B's turn judged no → milestone 1's `in_thread`, the incoming peer.
    const z = await agentOf(a, "zz", "小郑");
    const open = await seedErrand(app, { a, b, state: "open", x: z.id, y: y.id, nextSide: "target" });
    await report(open.errand.id, "target", "小郑问你周末有没有空", "interim");
    expect((await turn(b, y, "今天好累")).got).toEqual({ state: "in_thread", peer: z.handle });
  });

  test("an open thread on B's side, judged its answer → `in_thread` with that thread's other Agent (the pair's one open thread is this one; written as a need)", async () => {
    const s = await thread("open");
    await report(s.errand.id, "target", "阿哲问你明天能不能过来", "interim");
    expect((await turn(b, y, "能，中午吃完饭就去")).got).toEqual({ state: "in_thread", peer: x.handle });
    expect(asked).toHaveLength(1);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("two candidate threads → `ambiguous` with their other Agents; nothing judged, nothing made", async () => {
    const s = await thread("done");
    const c = await signUp(app, "chen");
    const w = await agentOf(c, "wu", "阿吴");
    const t2 = await seedErrand(app, { a: c, b, state: "done", opened: true, x: w.id, y: y.id });
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await report(t2.errand.id, "target", "阿吴问你借书");
    const { got } = await turn(b, y, "好的，都行");
    expect(got.state).toBe("ambiguous");
    expect([...(got.handles ?? [])].sort()).toEqual([x.handle, w.handle].sort());
    expect(asked).toEqual([]);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("blocked, barred, deleted → what an ask answers today; nothing made", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    // B's stop on A (B's side closed the way): `declined`.
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("declined");
    await db.query("delete from access_bars");
    // A's block of B: X hidden from B → `not_named`.
    await message(y.own, y.id, "好");
    await report(s.errand.id, "target", "阿哲又说了一句", "interim");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, b.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    await db.query("delete from blocks");
    // X deleted: `not_named`.
    await message(y.own, y.id, "好");
    await report(s.errand.id, "target", "阿哲再说一句", "interim");
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("a retry of the same turn → the same errand, not a second", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const first = await turn(b, y, "告诉对方我明天中午去");
    expect(first.got).toEqual({ state: "started" });
    expect(await first.ask()).toEqual({ state: "started" });
    expect((await errandsOf(y.id)).rows).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(started).toHaveLength(1);
  });
});

describe("F1: consult_owner answers (the real createErrands, through the tool)", () => {
  const errands = () => createErrands({ db, judge, config: config(), log, built: LIFTED });
  const consult = (deps: { errands: ReturnType<typeof errands> }, scope: { id: string; agentId: string; ownerId: string; conversationId: string }) =>
    runTool({ ...deps, config: config() } as unknown as ToolDeps, scope as unknown as RunScope, { id: "c1", name: CONSULT_OWNER, input: { about: "要不要订酒店" } }, new AbortController().signal);
  /** A running run of `agent` in `conversation`, of errand `errandId`'s `step` (or none). */
  async function run(agent: string, owner: string, conversation: string, errandId: string | null, step: string | null): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at, errand_id, errand_step, errand_revision, errand_report)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}'::bigint[], now(), $4, $5::text, 0, case when $5::text = 'report' then 'final' end) returning id`,
      [conversation, agent, owner, errandId, step],
    );
    return rows[0]!.id;
  }

  test("noted for a running step or answer of an open thread in its S; not_now otherwise; unavailable with errands off", async () => {
    const s = await thread("open");
    const deps = { errands: errands() };
    const answer = await run(y.id, b.id, s.s!, s.errand.id, "answer");
    expect((await consult(deps, { id: answer, agentId: y.id, ownerId: b.id, conversationId: s.s! })).output).toMatchObject({ state: "noted" });
    const step = await run(x.id, a.id, s.s!, s.errand.id, "step");
    expect((await consult(deps, { id: step, agentId: x.id, ownerId: a.id, conversationId: s.s! })).output).toMatchObject({ state: "noted" });
    // An ordinary reply, a report run, an interrupted run, a thread no longer open: not_now.
    const plain = await run(x.id, a.id, x.own, null, null);
    expect((await consult(deps, { id: plain, agentId: x.id, ownerId: a.id, conversationId: x.own })).output).toMatchObject({ state: "not_now" });
    await db.query("update agent_runs set interrupted = 'owner_spoke' where id = $1", [step]);
    expect((await consult(deps, { id: step, agentId: x.id, ownerId: a.id, conversationId: s.s! })).output).toMatchObject({ state: "not_now" });
    await db.query("update agent_runs set interrupted = null where id = $1", [step]);
    // Errands off.
    const off = { errands: createErrands({ db, judge, config: config({ enabled: false }), log, built: LIFTED }) };
    expect((await consult(off, { id: step, agentId: x.id, ownerId: a.id, conversationId: s.s! })).output).toMatchObject({ state: "unavailable" });
    // A run no longer running; a report run.
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer]);
    expect((await consult(deps, { id: answer, agentId: y.id, ownerId: b.id, conversationId: s.s! })).output).toMatchObject({ state: "not_now" });
    const rep = await run(y.id, b.id, s.s!, s.errand.id, "report");
    expect((await consult(deps, { id: rep, agentId: y.id, ownerId: b.id, conversationId: s.s! })).output).toMatchObject({ state: "not_now" });
    // The thread no longer open.
    await db.query("update errands set state = 'done' where id = $1", [s.errand.id]);
    expect((await consult(deps, { id: step, agentId: x.id, ownerId: a.id, conversationId: s.s! })).output).toMatchObject({ state: "not_now" });
  });
});

describe("F1: the opening names the right one", () => {
  test("the recipient's own name and its owner's name are both given, each labelled; the report answered is data", () => {
    const sys = openingSystemText(
      { name: "阿默", persona: "简短" },
      { displayName: "小周" },
      { to: { name: "小记", handle: "azhe.xa", owner: "阿哲" }, notes: [], answering: "阿哲让你明天过去一趟" },
      new Date("2026-12-05T00:00:00Z"),
      "Asia/Shanghai",
    );
    const text = `${sys.text}`;
    const data = JSON.parse(text.slice(text.indexOf(OPENING_DATA) + OPENING_DATA.length).trim().split("\n")[0]!) as Record<string, unknown>;
    expect(data.to).toEqual({ name: "小记", handle: "azhe.xa", owner: "阿哲" });
    expect(data.answering).toBe("阿哲让你明天过去一趟");
    // The labels: `name` is the other Agent's own name, `owner` its owner (a third person), `answering` what the owner answers.
    expect(OPENING_DATA).toMatch(/name 是它自己的名字/);
    expect(OPENING_DATA).toMatch(/owner 是它的主人/);
    expect(OPENING_DATA).toMatch(/answering/);
    expect(OPENING_TASK.join("")).toMatch(/不要用它主人的名字称呼它/);
    // Without an owner or a report: neither field.
    const plain = openingSystemText({ name: "阿默", persona: "" }, { displayName: "小周" }, { to: { name: "小记", handle: "azhe.xa" }, notes: [] }, new Date(), "Asia/Shanghai");
    expect(plain.text).not.toContain('"owner"');
    expect(plain.text).not.toContain('"answering"');
  });
});
