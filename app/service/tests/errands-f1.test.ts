import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import { WEB_QUERY_PRIVATE } from "../src/agents/tools/web/tool.ts";
import { CONSULT_OWNER, createToolbox, runTool, SEARCH_WEB, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { OPENING_ANSWERING, OPENING_DATA, OPENING_TASK, OPENING_THEIR_OWNER, openingSystemText } from "../src/agents/runtime/prompt.ts";
import { errandReach } from "../src/errands/ground.ts";
import { withoutLinksAndCalls } from "../src/errands/text.ts";
import { postOpening, recordAccepted } from "../src/errands/opening.ts";
import { readErrand as readErrandRow } from "../src/errands/store.ts";
import { befriend } from "./helpers/actors.ts";
import type { Config } from "../src/config.ts";
import { createAskTool, type ContinuationJudge } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import { deliver } from "../src/errands/deliver.ts";
import { loadOpening } from "../src/errands/loaders.ts";
import { createErrands } from "../src/errands/service.ts";
import { addReport, queueTurn } from "../src/errands/store.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { siteDay } from "../src/accounts/store.ts";

/**
 * ERRANDS, task F1 (owner's test, 2026-12-05): an owner's words that answer a report go back to the other side — whether the thread is open
 * or has ended, from either side. A asked X to carry a message to B through Y; the thread settled; Y's report reached B in B's own
 * conversation with Y; B typed right under it 「收到，告诉对方，我明天中午吃完饭就去」. B's unnamed turn binds to that thread (it directly
 * follows, or replies to, the thread's latest report), the same `continues` judgement decides, and a NEW errand Y → X is drafted with the
 * report as its ground (`answers`, the opening's input), its card to B. And `consult_owner` answers (the real `createErrands`), and the
 * opening's prompt says who is written to and whose owner is who.
 */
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
/** What happens while the next question of the tool's is out, once. */
let meanwhile: (() => Promise<void>) | null = null;
const out = async () => {
  const act = meanwhile;
  meanwhile = null;
  await act?.();
};
const continuesDouble: ContinuationJudge = async (_ownerId, state) => {
  asked.push(state);
  await out();
  return continues;
};
const judging: typeof judge = {
  ...judge,
  // (Answered first: what happens meanwhile is not held to the call's own time.)
  ask: async (...args) => {
    const answers = await judge.ask(...args);
    await out();
    return answers;
  },
};
const tool = (c: Config = config()) => createAskTool({ db, judge: judging, config: c, log, started: (id) => void started.push(id), continues: continuesDouble });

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
  meanwhile = null;
  a = await signUp(app, "azhe");
  b = await signUp(app, "xzhou");
  x = await agentOf(a, "xa", "小记");
  y = await agentOf(b, "amo", "阿默");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

/** `owner` takes back the last thing they said to `agent`. */
const takeBack = (owner: Actor, agent: AgentOf) => async () => {
  const { rows } = await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [agent.own, owner.id]);
  expect((await api(app, owner, "POST", `/api/conversations/${agent.own}/messages/${rows[0]!.seq}/recall`, {})).status).toBe(200);
};

describe("words taken back while the decision model reads them", () => {
  test("an ask that asked nobody leaves no trace: neither what became of it nor the names typed in it", async () => {
    judge.answer(() => ({ intent: intentIs(0.1) }));
    const kept = () => count("errand_instructions i join errand_marks k on k.key = 'errand-ask:' || i.id");
    await agentOf(a, "zz", "小郑");
    meanwhile = takeBack(a, x);
    expect((await turn(a, x, "我昨天碰到小郑了")).got).toEqual({ state: "unavailable" });
    expect(judge.calls).toHaveLength(1);
    expect(await count("errand_instructions")).toBe(0);
    expect(await count("errand_marks where key like 'errand-ask:%'")).toBe(0);
    // (The same words that stand are kept, with the name.)
    expect((await turn(a, x, "我昨天碰到小郑了")).got.state).toBe("not_asked");
    expect(await kept()).toBeGreaterThan(0);
  });

  test("an answer to a visitor's question goes nowhere: the question is still out, and nothing is queued", async () => {
    const s = await thread("open");
    await message(s.s!, x.id, "明天能来吗？");
    await message(s.s!, y.id, "我先问问主人。");
    await db.query("update errands set target_consults = 1, consulting = 'target', next_side = null, idle_since = now() where id = $1", [s.errand.id]);
    await report(s.errand.id, "target", "明天能来吗？", "interim");
    const before = await readErrandRow(db, s.errand.id);
    meanwhile = takeBack(b, y);
    expect((await turn(b, y, "可以，午饭后到。")).got).toEqual({ state: "unavailable" });
    expect(asked).toHaveLength(1);
    expect(await readErrandRow(db, s.errand.id)).toEqual(before);
    expect(await count("errand_instructions")).toBe(0);
    expect(await count("errand_marks where key like 'errand-answer:%'")).toBe(0);
    expect(await count("agent_runs where errand_id = $1 and errand_step = 'answer'", [s.errand.id])).toBe(0);
  });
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
    const errands: ErrandsDeps = { ...errandsNotBuilt, acceptOpening: async () => "held" };
    const { db: pool, blobs, conversations, reads } = app.deps;
    const c = config();
    const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands });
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
    // A newer errand of the pair (either direction) that OPENED since (fix round 1, item 2: a never-posted draft supersedes nothing).
    await seedErrand(app, { a, b, state: "done", opened: true, x: x.id, y: y.id });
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

  test("B answering a report with no outstanding question still gets the link to that thread", async () => {
    const s = await thread("open");
    await report(s.errand.id, "target", "阿哲问你明天能不能过来", "interim");
    expect((await turn(b, y, "能，中午吃完饭就去")).got).toEqual({ state: "in_thread", peer: x.handle });
    expect(asked).toHaveLength(1);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  async function question() {
    const s = await thread("open");
    await message(s.s!, x.id, "明天能来吗？");
    await message(s.s!, y.id, "我先问问主人。");
    await message(s.s!, x.id, "好的。");
    await db.query("update errands set target_consults = 1, consulting = 'target', next_side = null, idle_since = now() where id = $1", [s.errand.id]);
    const delivered = await report(s.errand.id, "target", "明天能来吗？", "interim");
    return { ...s, delivered };
  }

  function answering(webEngine?: WebEngine, judged = false) {
    const gateway = scriptedGateway();
    const errands: ErrandsDeps = { ...errandsNotBuilt, afterCommit: () => {}, askerAdmissible: async () => "ok", routeChecks: async () => ({ outcome: "done", consults: false }) };
    const { db: pool, blobs, conversations, reads, searches } = app.deps;
    const c = config();
    if (webEngine) c.tools = { ...c.tools, web: { ...c.tools.web, enabled: true } };
    const toolbox = webEngine ? createToolbox({ db: pool, blobs, searches, config: c, log, webEngine }) : undefined;
    const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, toolbox, ...(judged ? { judge } : {}) });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
    return { gateway, worker };
  }

  test("the answer to Y's question in B's own chat wakes Y once on the same thread, even if the tool retries", async () => {
    const s = await question();
    const answer = await turn(b, y, "可以，午饭后到。");
    expect(answer.got.state).toBe("extended");
    expect((await answer.ask()).state).toBe("extended");
    expect(asked).toHaveLength(1);
    expect(await count("errands where id = $1 and state = 'open' and target_consults = 0 and consulting is null and next_side = 'target' and idle_since is null", [s.errand.id])).toBe(1);
    expect(await count("agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'answer' and status = 'queued'", [s.errand.id, y.id])).toBe(1);
    expect((await errandsOf(y.id)).rows).toHaveLength(0);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    const { gateway, worker } = answering();
    gateway.reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(1);
    expect(JSON.stringify(gateway.calls[0] ?? {}).includes("午饭后到")).toBe(true);
    expect(await count("messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [s.s, y.id])).toBe(2);
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, b.id])).toBe(0);
    expect(await count("errands where id = $1 and state = 'done'", [s.errand.id])).toBe(1);
  });

  test("B answering while Y is writing replaces that turn and only the replacement can settle the thread", async () => {
    const s = await question();
    await db.query("update errands set next_side = 'target', idle_since = null, requeued = true where id = $1", [s.errand.id]);
    await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer", { turnsPerSide: 20 }));
    const { gateway, worker } = answering();
    const held = gateway.hang();
    const first = worker.runOnce();
    const instruction = "可以，午饭后到。";
    expect(JSON.stringify(await held.reached).includes(withoutLinksAndCalls(instruction))).toBe(false);
    const answer = await turn(b, y, instruction);
    const marked = await count("agent_runs where errand_id = $1 and interrupted = 'owner_spoke'", [s.errand.id]);
    held.release("主人说午饭后能到。");
    expect(await first).toBe(true);
    expect(answer.got.state).toBe("extended");
    expect(marked).toBe(1);
    expect(await count("messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [s.s, y.id])).toBe(1);
    expect(await count("errand_marks where key like 'errand-answer:%'")).toBe(1);
    expect(await count("errands where id = $1 and state = 'open' and revision = 0 and next_side = 'target'", [s.errand.id])).toBe(1);
    expect(await count("agent_runs where errand_id = $1 and errand_step = 'answer' and status = 'queued'", [s.errand.id])).toBe(1);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    gateway.reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls[1]).includes(withoutLinksAndCalls(instruction))).toBe(true);
    expect(await count("messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [s.s, y.id])).toBe(2);
    expect(await count("errand_marks where key like 'errand-answer:%'")).toBe(0);
    expect(await count("errands where id = $1 and state = 'done'", [s.errand.id])).toBe(1);
  });

  test("B's answer is held to the guard on the errands' daily allowance: with B's friend chats' day used up it still goes to the visitor (er review #8)", async () => {
    const s = await question();
    // A vault note of B's: the guard asks the judge about it (nothing in the answer is a verbatim hit).
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [b.id, "保险箱：家门密码 0000"]);
    const limit = app.deps.config.friends.judgePerOwnerDay;
    await db.query("insert into friend_judge_usage (owner_id, day, guard_calls) values ($1, $2::date, $3)", [b.id, siteDay(new Date(), app.deps.config.siteTimezone), limit]);
    judge.answer(() => ({ intent: intentIs(0.9), "reveals_*": 0 }));
    const answer = await turn(b, y, "可以，午饭后到。");
    expect(answer.got.state).toBe("extended");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    const errandCalls = async () => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [b.id])).rows[0]!.n;
    const before = await errandCalls();
    const { gateway, worker } = answering(undefined, true);
    gateway.reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    expect(await count("messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [s.s, y.id])).toBe(2);
    expect(await errandCalls()).toBe(before + 1);
    expect((await db.query("select guard_calls from friend_judge_usage where owner_id = $1", [b.id])).rows).toEqual([{ guard_calls: limit }]);
  });

  test("the answer guard's lines name the errand's answer, never a friend chat", async () => {
    await question();
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [b.id, "保险箱：家门密码 4096"]);
    const answer = await turn(b, y, "可以，午饭后到。");
    expect(answer.got.state).toBe("extended");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    const { gateway, worker } = answering(undefined, true);
    gateway.reply("主人说午饭后能到，门密码是 4096。");
    lines.splice(0);
    expect(await worker.runOnce()).toBe(true);
    expect(lines.filter((l) => typeof l.metric === "string" && String(l.metric).endsWith("_guard")).map((l) => [l.metric, l.verdict, l.at])).toEqual([["errand_answer_guard", "hit", "verbatim"]]);
  });

  test("a page Y was handed that holds what B keeps private — written to B's vault while Y wrote — is left out of what Y posts; Y's words still go (its review, block 1)", async () => {
    const s = await thread("open");
    await message(s.s!, x.id, "明天成都天气怎么样？");
    await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer", { turnsPerSide: 20 }));
    const secret = "87654321";
    // The number only percent-encoded in the address: the stored form holds none of it, the form a reader decodes does.
    const encoded = [...secret].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    const { gateway, worker } = answering({
      name: "fake",
      searchWeb: async () => ({
        results: [
          { url: `https://pages.example.test/order/${encoded}`, title: "订单查询", snippet: "s" },
          { url: "https://weather.example.test/a", title: "成都天气", snippet: "晴" },
        ],
      }),
    });
    gateway.callTools([{ name: SEARCH_WEB, input: { query: "成都 天气" } }]);
    const held = gateway.hang();
    const run = worker.runOnce();
    await held.reached;
    // Written after Y's run began and searched: only the check made where the line is stored, under its locks, can see it.
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [b.id, `快递单号 ${secret}`]);
    held.release("明天成都晴。");
    expect(await run).toBe(true);
    const body = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [s.s, y.id])).rows[0]!.body;
    expect(body.text).toBe("明天成都晴。");
    expect(body.webSources).toEqual([{ n: 2, url: "https://weather.example.test/a", title: "成都天气" }]);
  });

  test("a queued turn reads B's answer once even if Y has spoken there outside that turn", async () => {
    const s = await question();
    await db.query("update errands set next_side = 'target', idle_since = null where id = $1", [s.errand.id]);
    await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer", { turnsPerSide: 20 }));
    const instruction = "可以，午饭后到。";
    const answer = await turn(b, y, instruction);
    expect(answer.got.state).toBe("extended");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    expect(await count("errand_marks where key like 'errand-answer:%'")).toBe(1);
    await message(s.s!, y.id, "主人说午饭后能到。");
    const { gateway, worker } = answering();
    gateway.reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    expect(await count("errand_marks where key like 'errand-answer:%'")).toBe(0);
    expect(gateway.calls.length).toBe(1);
    expect(JSON.stringify(gateway.calls[0]).includes(withoutLinksAndCalls(instruction))).toBe(true);
    expect(await count("agent_runs where errand_id = $1 and errand_step = 'answer'", [s.errand.id])).toBe(1);
    expect(await count("errand_owed where errand_id = $1 and kind = 'answer'", [s.errand.id])).toBe(0);
  });

  test("B's private nickname is replaced in the answer Y reads for the visitor", async () => {
    await question();
    const remark = crypto.randomUUID().slice(0, 8);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)", [b.id, a.id, remark]);
    const real = (await db.query<{ display_name: string }>("select display_name from principals where id = $1", [a.id])).rows[0]!.display_name;
    const instruction = "可以，午饭后到。" + remark;
    const answer = await turn(b, y, instruction);
    expect(answer.got.state).toBe("extended");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    const { gateway, worker } = answering();
    gateway.reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    const shown = JSON.stringify(gateway.calls[0]);
    expect(shown.includes(remark)).toBe(false);
    expect(shown.includes(withoutLinksAndCalls(instruction.replace(remark, real)))).toBe(true);
    expect((await db.query("select body ->> 'text' as text from messages where conversation_id = $1 and seq = $2", [y.own, answer.seq])).rows).toEqual([{ text: instruction }]);
  });

  test("Y cannot search with the booking number B gave in answer to a question", async () => {
    await question();
    const reference = "12345678";
    const answer = await turn(b, y, "可以，午饭后到。" + reference);
    expect(answer.got.state).toBe("extended");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [answer.runId]);
    let searches = 0;
    const { gateway, worker } = answering({ name: "fake", searchWeb: async () => {
      searches++;
      return { results: [] };
    } });
    gateway.callTools([{ name: SEARCH_WEB, input: { query: reference } }]).reply("主人说午饭后能到。");
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(2);
    expect(searches).toBe(0);
    expect(JSON.stringify(gateway.calls[1]).includes(WEB_QUERY_PRIVATE)).toBe(true);
  });

  test("naming the visitor in a reply to Y's question resumes that thread just once", async () => {
    const s = await question();
    await yReachesX();
    const answer = await turn(b, y, `告诉 @${x.handle} 周日可以`, { extra: { replyToSeq: s.delivered.seq } });
    expect(answer.got.state).toBe("extended");
    expect((await answer.ask()).state).toBe("extended");
    expect(asked).toHaveLength(1);
    expect((await errandsOf(y.id)).rows).toHaveLength(0);
    expect(await count("errand_instructions where errand_id = $1 and revision is null and matched_id = $2", [s.errand.id, x.id])).toBe(1);
    expect(await count("agent_runs where errand_id = $1 and agent_id = $2 and errand_step = 'answer' and status = 'queued'", [s.errand.id, y.id])).toBe(1);
  });

  test("naming the visitor for a different request still leaves the consultation unanswered", async () => {
    const s = await question();
    await yReachesX();
    continues = "no";
    const answer = await turn(b, y, `请 @${x.handle} 查一下车次`, { extra: { replyToSeq: s.delivered.seq } });
    expect(answer.got.state).toBe("busy");
    expect(asked).toHaveLength(1);
    expect(await count("errands where id = $1 and target_consults = 1 and next_side is null", [s.errand.id])).toBe(1);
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

  test("blocked, barred, deleted → the thread is no candidate (fix round 1, item 5): read as before, not_named; nothing judged, nothing made", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    // B's stop on A: Y cannot be sent to X now — no candidate (was `declined` before fix round 1).
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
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
    expect(asked).toEqual([]);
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

describe("F1 fix round 1", () => {
  /** An opened, settled errand `from` → `to` of `owner`'s (S made, `to`'s row for `from` live): a newer thread of the pair. */
  const settled = (owner: Actor, other: Actor, from: string, to: string) => seedErrand(app, { a: owner, b: other, state: "done", opened: true, x: from, y: to });
  const handlesOf = (got: { handles?: readonly string[] }) => [...(got.handles ?? [])].sort();

  test("2: a quote of a superseded report is not bound by adjacency to another thread — unbound, read as before, no judgement", async () => {
    const s = await thread("done");
    await yReachesX();
    const old = await report(s.errand.id, "target", "阿哲问你明天来不来");
    // A newer thread of the pair, opened (X → Y again): the old report is superseded.
    await settled(a, b, x.id, y.id);
    // Another owner's thread with Y, settled, its report the latest above B's turn.
    const c = await signUp(app, "chenw");
    const w = await agentOf(c, "wu", "阿吴");
    const t3 = await settled(c, b, w.id, y.id);
    await report(t3.errand.id, "target", "阿吴问你明天来不来");
    const { got } = await turn(b, y, "明天可以", { extra: { replyToSeq: old.seq } });
    expect(got.state).toBe("not_named");
    expect(asked).toEqual([]);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("2: a quote of an ended thread's older report (not its latest) is not bound by adjacency either", async () => {
    const s = await thread("done");
    await yReachesX();
    const older = await report(s.errand.id, "target", "阿哲先问了一句", "interim");
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const { got } = await turn(b, y, "好", { extra: { replyToSeq: older.seq } });
    expect(got.state).toBe("not_named");
    expect(asked).toEqual([]);
  });

  test("2: a withdrawn, never-posted newer draft of the pair supersedes nothing — the report still binds (binding and the locked recheck)", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await seedErrand(app, { a, b, state: "ended", x: x.id, y: y.id });
    expect((await turn(b, y, "告诉对方我明天去")).got).toEqual({ state: "started" });
    expect(asked).toHaveLength(1);
  });

  test("8: the newest-pair recheck under the locks — a newer opened errand appearing between the binding and the transaction → unavailable, nothing written, not stored", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const before = continues;
    let injected = false;
    const c = config();
    const racing = createAskTool({
      db,
      judge,
      config: c,
      log,
      continues: async (owner, state, o) => {
        // After the binding read the rows, before askForAgent's transaction: a newer errand of the pair opens.
        if (!injected) {
          injected = true;
          await settled(a, b, x.id, y.id);
        }
        return continuesDouble(owner, state, o);
      },
    });
    const seq = await message(y.own, b.id, "告诉对方我明天去");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
      [y.own, y.id, b.id, seq, [seq]],
    );
    const got = await racing({ runId: rows[0]!.id, agentId: y.id, ownerId: b.id, conversationId: y.own });
    expect(got.state).toBe("unavailable");
    expect(injected).toBe(true);
    expect((await errandsOf(y.id)).rows).toEqual([]);
    expect(await count("errand_instructions")).toBe(0);
    continues = before;
  });


  test("3: a friend read is decided by the reading (the person path), never bound", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const carol = await signUp(app, "carolg");
    await db.query("update principals set display_name = '陈卡罗' where id = $1", [carol.id]);
    await befriend(app, b, carol);
    const persons: string[] = [];
    const built = createAskTool({
      db,
      judge,
      config: config(),
      log,
      continues: continuesDouble,
      askPerson: async (_deps, p) => {
        persons.push(p.personId);
        return { state: "unavailable" };
      },
    });
    const seq = await message(y.own, b.id, "告诉陈卡罗我能来");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
      [y.own, y.id, b.id, seq, [seq]],
    );
    await built({ runId: rows[0]!.id, agentId: y.id, ownerId: b.id, conversationId: y.own });
    expect(persons).toEqual([carol.id]);
    expect(asked).toEqual([]);
  });

  test("4: the allowlist under the locks — the other side's owner not listed → what a named ask to a not-eligible Agent gets (whose); the speaker not listed → not_named; nothing made", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const got = (await turn(b, y, "告诉对方我明天去", { c: config({ onlyOwners: [b.id] }) })).got;
    expect(got.state).toBe("whose");
    expect((await errandsOf(y.id)).rows).toEqual([]);
    await message(y.own, y.id, "好");
    await report(s.errand.id, "target", "阿哲又说了一句", "interim");
    expect((await turn(b, y, "告诉对方我明天去", { c: config({ onlyOwners: [a.id] }) })).got.state).toBe("not_named");
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("5: two reports, one of a peer B's Agent can no longer be sent to (blocked) → the other binds", async () => {
    const s = await thread("done");
    await yReachesX();
    const c = await signUp(app, "chenx");
    const w = await agentOf(c, "wu", "阿吴");
    const t2 = await settled(c, b, w.id, y.id);
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await report(t2.errand.id, "target", "阿吴问你借书");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [c.id, b.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got).toEqual({ state: "started" });
    expect((await errandsOf(y.id)).rows.map((e) => e.target_id)).toEqual([x.id]);
  });

  test("5: one report alone of a peer deleted, barred or hidden → unbound, NO judgement call; read as before", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    await db.query("delete from access_bars");
    await message(y.own, y.id, "好");
    await report(s.errand.id, "target", "阿哲又说了一句", "interim");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [x.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [x.id]);
    await message(y.own, y.id, "好");
    await report(s.errand.id, "target", "阿哲再说一句", "interim");
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x.id]);
    expect((await turn(b, y, "告诉对方我明天去")).got.state).toBe("not_named");
    expect(asked).toEqual([]);
    expect((await errandsOf(y.id)).rows).toEqual([]);
  });

  test("5: two real candidates → ambiguous storing its choices (asked): a retry answers the same list", async () => {
    const s = await thread("done");
    const c = await signUp(app, "cheny");
    const w = await agentOf(c, "wu", "阿吴");
    const t2 = await settled(c, b, w.id, y.id);
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    await report(t2.errand.id, "target", "阿吴问你借书");
    const first = await turn(b, y, "好的，都行");
    expect(first.got.state).toBe("ambiguous");
    expect(handlesOf(first.got)).toEqual([x.handle, w.handle].sort());
    const again = await first.ask();
    expect(again.state).toBe("ambiguous");
    expect(handlesOf(again)).toEqual([x.handle, w.handle].sort());
    const row = (await db.query<{ id: string }>("select id from errand_instructions")).rows[0]!;
    expect((await readRecord(db, row.id))?.asked.map((g) => g.id).sort()).toEqual([x.id, w.id].sort());
    expect(asked).toEqual([]);
  });

  test("6: two Agents of one owner — the opening's prompt calls nobody a third person (to.owner absent, the third-person sentence left out); with another owner's it is there", () => {
    const own = openingSystemText({ name: "阿默", persona: "" }, { displayName: "小周" }, { to: { name: "小记", handle: "xzhou.xa" }, notes: [] }, new Date(), "Asia/Shanghai");
    expect(own.text).not.toContain('"owner"');
    expect(own.text).not.toContain(OPENING_THEIR_OWNER);
    expect(own.text).not.toMatch(/第三个人|另一个人/);
    const cross = openingSystemText({ name: "阿默", persona: "" }, { displayName: "小周" }, { to: { name: "小记", handle: "azhe.xa", owner: "阿哲" }, notes: [] }, new Date(), "Asia/Shanghai");
    expect(cross.text).toContain(OPENING_THEIR_OWNER);
    // The `answering` sentence only when there is a report answered.
    expect(own.text).not.toContain(OPENING_ANSWERING);
    const answering = openingSystemText({ name: "阿默", persona: "" }, { displayName: "小周" }, { to: { name: "小记", handle: "azhe.xa", owner: "阿哲" }, notes: [], answering: "阿哲让你明天过去一趟" }, new Date(), "Asia/Shanghai");
    expect(answering.text).toContain(OPENING_ANSWERING);
  });

  test("an opening includes the report the owner answered", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    expect((await turn(b, y, "告诉对方我明天去")).got).toEqual({ state: "started" });
    const made = (await errandsOf(y.id)).rows[0]!;
    const o = { errandId: made.id, revision: 0, attempt: 1 as const, ownConversationId: y.own, ownerId: b.id, agentId: y.id, maxWeight: 4000 };
    const on = await loadOpening(db, { ...o });
    expect(on.answering).toContain("让你明天过去一趟");
  });

  test("7: an answer needs no approval — X's owner asks approval of new contacts, the errand X sent is the ground: started, no request, no contact row; the post passes; reach still decides the rest", async () => {
    const s = await thread("done");
    // X takes approval-asked contacts (A and B are no friends): today a request, `needs_approval`.
    await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [x.id]);
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    const contacts = () => count("agent_contacts where agent_id = $1", [x.id]);
    const requests = () => count("agent_contacts where agent_id = $1 and state <> 'live'", [x.id]);
    expect((await turn(b, y, "告诉对方我明天中午去")).got).toEqual({ state: "started" });
    expect(await contacts()).toBe(0);
    expect(await requests()).toBe(0);
    const made = (await errandsOf(y.id)).rows[0]!;
    const e = (await readErrandRow(db, made.id))!;
    expect(await errandReach(db, e, config())).toBe("ok");
    // The post: held, accepted, posted — still no row for Y on X.
    const T0 = Date.now();
    await db.query("update errands set state = 'holding', opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [made.id, "小记你好，小周说明天中午过去。", new Date(T0 - 1000)]);
    await db.tx((t) => recordAccepted(t, made.id, new Date(T0 - 2000)));
    expect(await postOpening({ db, config: config(), log, now: () => T0, conversations: app.deps.conversations, social: app.deps.social }, made.id)).toBe("posted");
    expect(await contacts()).toBe(0);
    // Not ground: an unrelated errand Y → X (no report answered) still needs X's owner's approval.
    const plain = await seedErrand(app, { a: b, b: a, state: "ended", x: y.id, y: x.id });
    expect(await errandReach(db, plain.errand, config())).toBe("no_access");
    // Reach still decides the rest: A's block of B.
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, b.id]);
    expect(await errandReach(db, e, config())).toBe("blocked");
  });

  test("8: the preview is the delivered card message in B's own conversation (not only an outbox row)", async () => {
    const s = await thread("done");
    await yReachesX();
    await report(s.errand.id, "target", "阿哲让你明天过去一趟");
    expect((await turn(b, y, "告诉对方我明天去")).got).toEqual({ state: "started" });
    const made = (await errandsOf(y.id)).rows[0]!;
    await deliver({ db, config: config(), log }, made.id);
    const cards = await db.query<{ conversation_id: string }>("select conversation_id from messages where body ->> 'event' = 'errand' and body ->> 'errandId' = $1", [made.id]);
    expect(cards.rows).toEqual([{ conversation_id: y.own }]);
  });
});

describe("F1: consult_owner answers (the real createErrands, through the tool)", () => {
  const errands = () => createErrands({ db, judge, config: config(), log });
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
    const off = { errands: createErrands({ db, judge, config: config({ enabled: false }), log }) };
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
    expect(OPENING_TASK.join("")).toMatch(/用它自己的名字/);
    // (Fix round 1, item 6: the third-person sentence only when there is another owner — `OPENING_THEIR_OWNER`.)
    expect(OPENING_THEIR_OWNER).toMatch(/不要用它主人的名字称呼它/);
    expect(text).toContain(OPENING_THEIR_OWNER);
    // Without an owner or a report: neither field.
    const plain = openingSystemText({ name: "阿默", persona: "" }, { displayName: "小周" }, { to: { name: "小记", handle: "azhe.xa" }, notes: [] }, new Date(), "Asia/Shanghai");
    expect(plain.text).not.toContain('"owner"');
    expect(plain.text).not.toContain('"answering"');
  });
});
