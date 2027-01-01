import { afterEach, describe, expect, it } from "vitest";
import { RUN_COLUMNS, toWireRun, type RunRow, type RunStatus } from "../src/agents/runs.ts";
import { NOTHING, type RunTicket } from "../src/agents/runtime/port.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedErrand } from "./helpers/errands.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets, connect, type Push } from "./helpers/ws.ts";

/**
 * Lane B, B5a: `placeOf` at every run site and in the hub. A social conversation (`agent_social`) is a place of its own: the run of an
 * Agent there is told to its owner as a run and to every other current member (the visitor) as a state, never as the run; whoever asked for
 * it, the visitor, is told beside it which one to stop (another one, when the system tries it again), may stop it, and is told that it was; the visitor reads `GET …/runs`; the owner stops and dismisses by the group path (as an observer, a current member); retry is 404; the visitor's
 * message that waited for a reply under way gets a reply of its own, its caller the visitor, in lane `others`.
 */
const gateway = scriptedGateway();
// (A reply that failed for a passing reason is tried again here, as it is on the site.)
const { app, db } = useApp({ env: { ...SITE_ENV, AGENTS: JSON.stringify({ autoRetryDelaysMs: [20_000] }) }, models: gateway, agentWorker: false, config: SOCIAL_ON });
afterEach(async () => {
  await closeAllSockets();
});

const FAST = { source: "site", id: "fast" } as const;
const ERROR_TEXT = "provider_unavailable";

async function world() {
  const [owner, v, stranger] = [await signUp(app, "spowner"), await signUp(app, "spvisitor"), await signUp(app, "spstranger")];
  const agent = (await mustCreateAgent(app, owner, { handle: "spbot", name: "spbot", model: FAST, persona: "简短地回答。" })) as { id: string; handle: string; conversationId: string };
  const seeded = await seedSocial(app, { owner, agentId: agent.id, visitor: v });
  return { owner, v, stranger, agent, conv: seeded.conversationId };
}

interface Seed {
  status: RunStatus;
  error?: string;
  caller?: string | null;
  lane?: "own" | "others";
  dismissed?: boolean;
}
async function seedRun(w: Awaited<ReturnType<typeof world>>, s: Seed): Promise<RunRow> {
  const seq = Number((await db.query<{ seq: string }>("select seq from conversations where id = $1", [w.conv])).rows[0]!.seq);
  const { rows } = await db.query<RunRow>(
    `insert into agent_runs as r (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, dismissed_at, triggered_by, caller_id, lane, started_at, finished_at, call_seqs)
     values ('reply', $1, $2, $3, $4, $5, $6, case when $7 then now() end, 'human', $8, $9, case when $4 <> 'queued' then now() end,
             case when $4 not in ('queued', 'running') then now() end, array[$6::bigint])
     returning ${RUN_COLUMNS}`,
    [w.conv, w.agent.id, w.owner.id, s.status, s.error ?? null, seq, s.dismissed === true, s.caller === undefined ? w.v.id : s.caller, s.lane ?? "others"],
  );
  return rows[0]!;
}
const announce = (w: Awaited<ReturnType<typeof world>>, row: RunRow) => app.agentPort.announce({ ownerId: w.owner.id, conversationId: w.conv, run: toWireRun(row) });
const runPushes = (events: Push[], conv: string) => events.filter((e) => e.type === "run" && e.conversationId === conv);
const rowOf = async (id: string) => (await db.query<RunRow>(`select ${RUN_COLUMNS} from agent_runs r where r.id = $1`, [id])).rows[0]!;

/** Every key of a value, at any depth. */
function keysDeep(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v !== null && typeof v === "object") for (const [k, x] of Object.entries(v)) (out.add(k), keysDeep(x, out));
  return out;
}

describe("the hub: a social run is told like a group's", () => {
  it("the owner's socket gets the run, the visitor's a state with no run, no id and no error at any depth; a stranger nothing", async () => {
    const w = await world();
    const [owner, visitor, stranger] = [await connect(app, w.owner), await connect(app, w.v), await connect(app, w.stranger)];
    const failed = await seedRun(w, { status: "failed", error: ERROR_TEXT });
    announce(w, failed);
    await owner.waitFor((e) => e.type === "run" && e.conversationId === w.conv);
    await visitor.waitFor((e) => e.type === "run" && e.conversationId === w.conv);
    const mine = runPushes(owner.events, w.conv);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ type: "run", conversationId: w.conv, agentId: w.agent.id, run: { id: failed.id, status: "failed" } });
    const theirs = runPushes(visitor.events, w.conv);
    expect(theirs).toEqual([{ type: "run", conversationId: w.conv, agentId: w.agent.id, state: "unavailable" }]);
    expect(JSON.stringify(theirs)).not.toContain(failed.id);
    expect(JSON.stringify(theirs)).not.toContain(ERROR_TEXT);
    const keys = keysDeep(theirs);
    for (const hidden of ["run", "id", "error", "retryable", "resetsAt"]) expect(keys.has(hidden)).toBe(false);
    expect(runPushes(stranger.events, w.conv)).toEqual([]);
  });

  it("a queued run: the visitor, whose it answers, is told replying and which one, and nothing else of it; one they did not ask for has no id", async () => {
    const w = await world();
    const visitor = await connect(app, w.v);
    const asked = await seedRun(w, { status: "queued" });
    announce(w, asked);
    const theirs = { type: "run", conversationId: w.conv, agentId: w.agent.id, state: "replying" };
    expect(await visitor.next((e) => e.type === "run" && e.conversationId === w.conv)).toEqual({ ...theirs, answer: { id: asked.id, status: "replying" } });
    await db.query("update agent_runs set lane = 'proactive' where id = $1", [asked.id]);
    const from = visitor.events.length;
    announce(w, asked);
    expect(await visitor.next((e) => e.type === "run" && e.conversationId === w.conv, { from })).toEqual(theirs);
  });
});

describe("GET …/runs answers the visitor; retry is 404; the owner stops and dismisses", () => {
  it("the visitor reads the state, the owner the run, a stranger and a bystander 404", async () => {
    const w = await world();
    const run = await seedRun(w, { status: "running" });
    const asVisitor = await api(app, w.v, "GET", `/api/conversations/${w.conv}/runs`);
    expect(asVisitor.status).toBe(200);
    expect(asVisitor.json).toEqual({ runs: [{ agentId: w.agent.id, state: "replying", answer: { id: run.id, status: "replying" } }] });
    const asOwner = await api(app, w.owner, "GET", `/api/conversations/${w.conv}/runs`);
    expect(asOwner.json.runs).toHaveLength(1);
    expect(asOwner.json.runs[0]).toMatchObject({ agentId: w.agent.id, state: "replying", run: { id: run.id } });
    expect(asOwner.json.runs[0]).not.toHaveProperty("answer");
    expect((await api(app, w.stranger, "GET", `/api/conversations/${w.conv}/runs`)).status).toBe(404);
  });

  it("retry is 404, whoever asks and whatever the latest run is", async () => {
    const w = await world();
    await seedRun(w, { status: "failed", error: ERROR_TEXT });
    for (const who of [w.owner, w.v, w.stranger]) {
      expect((await api(app, who, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: await latestRunId(db, w.conv, w.agent.id) })).status).toBe(404);
    }
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: await latestRunId(db, w.conv) })).status).toBe(404);
  });

  it("the owner stops a queued run; a running one is flagged", async () => {
    const w = await world();
    const queued = await seedRun(w, { status: "queued" });
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/${queued.id}/stop`)).status).toBe(200);
    expect((await rowOf(queued.id)).status).toBe("stopped");
    const running = await seedRun(w, { status: "running" });
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/${running.id}/stop`)).status).toBe(200);
    expect((await db.query<{ stop_asked: boolean }>("select stop_asked from agent_runs where id = $1", [running.id])).rows[0]!.stop_asked).toBe(true);
  });

  it("the owner dismisses a failed run by naming the Agent; the visitor's line goes; the visitor cannot dismiss", async () => {
    const w = await world();
    const failed = await seedRun(w, { status: "failed", error: ERROR_TEXT });
    expect((await api(app, w.v, "GET", `/api/conversations/${w.conv}/runs`)).json.runs).toEqual([{ agentId: w.agent.id, state: "unavailable" }]);
    expect((await api(app, w.v, "POST", `/api/conversations/${w.conv}/runs/dismiss`, { agentId: w.agent.id })).status).toBe(404);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/dismiss`, { agentId: w.agent.id })).status).toBe(200);
    expect((await rowOf(failed.id)).dismissed_at).not.toBeNull();
    expect((await api(app, w.v, "GET", `/api/conversations/${w.conv}/runs`)).json.runs).toEqual([]);
  });
});

describe("whoever asked for an answer may stop it, in that chat", () => {
  const stop = (who: Parameters<typeof api>[1], conv: string, run: string) => api(app, who, "POST", `/api/conversations/${conv}/runs/${run}/stop`);
  const readRuns = async (who: Parameters<typeof api>[1], conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/runs`)).json.runs;
  const say = async (w: Awaited<ReturnType<typeof world>>, text: string, clientTxn: string) => {
    const sent = await api(app, w.v, "POST", `/api/conversations/${w.conv}/messages`, { text, clientTxn });
    expect(sent.status).toBe(201);
    return sent.json.message.seq as number;
  };
  /** The replies there, oldest first. */
  const runsHere = async (w: Awaited<ReturnType<typeof world>>) =>
    (await db.query<{ id: string; status: string; auto_attempt: number; calls: number[] }>("select id, status, auto_attempt, call_seqs::int[] as calls from agent_runs where conversation_id = $1 order by created_at, id", [w.conv])).rows;

  it("while it is being written: what was written stands, marked stopped, and its owner is charged as for any; the chat goes on", async () => {
    const w = await world();
    const [owner, visitor] = [await connect(app, w.owner), await connect(app, w.v)];
    await say(w, "讲个长故事", "stop1");
    const hold = gateway.hangAfter("很久很久以前");
    const working = app.agentWorker.runOnce();
    await hold.reached;
    const [{ answer }] = await readRuns(w.v, w.conv);
    expect(answer).toEqual({ id: await latestRunId(db, w.conv, w.agent.id), status: "replying" });
    expect(await stop(w.v, w.conv, answer.id)).toEqual({ status: 200, json: { ok: true } });
    expect(await working).toBe(true);
    expect(await rowOf(answer.id)).toMatchObject({ status: "stopped", error: null });
    const line = await visitor.next((e) => e.type === "message" && e.message.senderId === w.agent.id);
    expect(line.message).toMatchObject({ text: "很久很久以前", stopped: true });
    expect((await owner.next((e) => e.type === "run" && e.run?.status === "stopped")).run).toEqual({ id: answer.id, status: "stopped", retryable: false });
    const told = await visitor.next((e) => e.type === "run" && e.state === null);
    expect(told).toMatchObject({ agentId: w.agent.id, answer: { id: answer.id, status: "stopped" } });
    expect((await db.query("select owner_id from usage_records where run_id = $1", [answer.id])).rows).toEqual([{ owner_id: w.owner.id }]);
    // Pressed again, and tried again: nothing to stop, and no 重试 there.
    expect((await stop(w.v, w.conv, answer.id)).status).toBe(200);
    expect((await api(app, w.v, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: answer.id })).status).toBe(404);
    await say(w, "换一个", "stop2");
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await visitor.next((e) => e.type === "message" && e.message.text === "好。")).message.stopped).toBeUndefined();
    expect(await readRuns(w.v, w.conv)).toEqual([]);
  });

  it.each(["v", "owner"] as const)("before its first word, by %s: they and the owner are told that none comes, and under which message", async (by) => {
    const w = await world();
    const visitor = await connect(app, w.v);
    const seq = await say(w, "在吗", "stop3");
    const [{ answer }] = await readRuns(w.v, w.conv);
    expect((await stop(w[by], w.conv, answer.id)).status).toBe(200);
    const stopped = { agentId: w.agent.id, answer: { id: answer.id, status: "stopped" }, after: seq };
    expect(await visitor.next((e) => e.type === "run" && e.state === null)).toEqual({ type: "run", conversationId: w.conv, state: null, ...stopped });
    expect(await readRuns(w.v, w.conv)).toEqual([stopped]);
    expect(await readRuns(w.owner, w.conv)).toEqual([{ agentId: w.agent.id, run: { id: answer.id, status: "stopped", retryable: false }, after: seq }]);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it.each([
    ["while it waits", false],
    ["while it is being written", true],
  ] as const)("tried again by the system after a passing failure: they are told which one it is now, as its owner is, and stop that one %s", async (_when, writing) => {
    const w = await world();
    const [owner, visitor] = [await connect(app, w.owner), await connect(app, w.v)];
    await say(w, "讲个长故事", "stop5");
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [first, again] = await runsHere(w);
    expect([first, again]).toMatchObject([{ status: "failed", auto_attempt: 0 }, { status: "queued", auto_attempt: 1 }]);
    const told = () => runPushes(visitor.events, w.conv).map((e) => [e.state, e.answer]);
    const replying = (run: { id: string }) => ["replying", { id: run.id, status: "replying" }];
    // Queued and claimed, then the one made in its place; that the first failed is told to nobody.
    await visitor.next((e) => e.type === "run" && e.answer?.id === again!.id);
    expect(told()).toEqual([replying(first!), replying(first!), replying(again!)]);
    await owner.next((e) => e.type === "run" && e.run?.id === again!.id);
    expect(runPushes(owner.events, w.conv).map((e) => [e.run.id, e.run.status])).toEqual([[first!.id, "queued"], [first!.id, "running"], [again!.id, "queued"]]);
    const runId = again!.id;
    if (writing) {
      // (Its wait is over, by whichever clock: the service claims by its own, which can be behind the database's.)
      await db.query("update agent_runs set not_before = 'epoch' where id = $1", [runId]);
      const hold = gateway.hangAfter("abc", "", { inputTokens: 40, outputTokens: 1 });
      const working = app.agentWorker.runOnce();
      await hold.reached;
      expect((await stop(w.v, w.conv, runId)).status).toBe(200);
      expect(await working).toBe(true);
    } else expect((await stop(w.v, w.conv, runId)).status).toBe(200);
    expect((await runsHere(w)).map((r) => [r.id, r.status])).toEqual([[first!.id, "failed"], [runId, "stopped"]]);
    await visitor.next((e) => e.type === "run" && e.answer?.status === "stopped");
    expect(told().slice(3)).toEqual([...(writing ? [replying(again!)] : []), [null, { id: runId, status: "stopped" }]]);
    expect(await app.agentWorker.runOnce()).toBe(false);
    // Nothing for one no model was asked for; else what its vendor said it read, and the one token it wrote.
    const { rows } = await db.query("select owner_id, outcome, input_tokens::int as input, output_tokens::int as output, cost_micro::int as cost from usage_records where run_id = $1", [runId]);
    expect(rows).toEqual(writing ? [{ owner_id: w.owner.id, outcome: "stopped", input: 40, output: 1, cost: 42 }] : []);
  });

  it("what they asked next, already waiting, is taken when they stop the first", async () => {
    const w = await world();
    const visitor = await connect(app, w.v);
    await say(w, "讲个长故事", "stop6");
    const hold = gateway.hangAfter("很久很久以前");
    const working = app.agentWorker.runOnce();
    await hold.reached;
    const next = await say(w, "先说在不在", "stop7");
    expect((await runsHere(w)).map((r) => r.status)).toEqual(["running"]);
    const [{ answer }] = await readRuns(w.v, w.conv);
    expect((await stop(w.v, w.conv, answer.id)).status).toBe(200);
    expect(await working).toBe(true);
    const [first, second] = await runsHere(w);
    expect([first, second]).toMatchObject([{ id: answer.id, status: "stopped" }, { status: "queued", calls: [next] }]);
    expect(await readRuns(w.v, w.conv)).toEqual([{ agentId: w.agent.id, state: "replying", answer: { id: second!.id, status: "replying" } }]);
    gateway.reply("在。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await visitor.next((e) => e.type === "message" && e.message.text === "在。")).message.stopped).toBeUndefined();
  });

  it("nobody else, and no run they did not ask for: each is the 404 of a run that does not exist", async () => {
    const w = await world();
    const unknown = await stop(w.v, w.conv, w.conv);
    expect(unknown.status).toBe(404);
    const run = await seedRun(w, { status: "queued" });
    const other = await signUp(app, "spother");
    const elsewhere = await seedSocial(app, { owner: w.owner, agentId: w.agent.id, visitor: other });
    for (const [who, conv] of [[w.stranger, w.conv], [other, w.conv], [other, elsewhere.conversationId], [w.v, elsewhere.conversationId], [w.v, w.agent.conversationId]] as const) {
      expect(await stop(who, conv, run.id)).toEqual(unknown);
    }
    const refused = async (label: string, set: string, args: unknown[] = []) => {
      await db.query(`update agent_runs set ${set} where id = $1`, [run.id, ...args]);
      expect([label, await stop(w.v, w.conv, run.id)]).toEqual([label, unknown]);
      expect([label, await readRuns(w.v, w.conv)]).toEqual([label, [{ agentId: w.agent.id, state: "replying" }]]);
    };
    await refused("sent by itself", "lane = 'proactive'");
    await refused("its owner's", "lane = 'own', caller_id = null");
    await refused("an Agent's call", "lane = 'others', caller_id = $2, triggered_by = 'agent'", [w.v.id]);
    await refused("a timer's", "triggered_by = 'timed', timed = '{}'::jsonb");
    const { errand } = await seedErrand(app, { a: w.owner, x: w.agent.id });
    await db.query("update agent_runs set triggered_by = 'human', timed = null, errand_id = $2, errand_step = 'answer' where id = $1", [run.id, errand.id]);
    expect(await stop(w.v, w.conv, run.id)).toEqual(unknown);
    await db.query("update agent_runs set errand_id = null, errand_step = null where id = $1", [run.id]);
    // Out of the chat, they stop nothing there any more.
    await db.query("update memberships set left_seq = 1 where conversation_id = $1 and principal_id = $2", [w.conv, w.v.id]);
    expect(await stop(w.v, w.conv, run.id)).toEqual(unknown);
    expect((await rowOf(run.id)).status).toBe("queued");
    await db.query("update memberships set left_seq = null where conversation_id = $1 and principal_id = $2", [w.conv, w.v.id]);
    expect((await stop(w.v, w.conv, run.id)).status).toBe(200);
  });

  it("in a group whoever called somebody else's Agent is told no more than before, and stops nothing", async () => {
    const w = await world();
    const g = await group(app, w.owner, "一起", [w.v, w.stranger]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    expect((await api(app, w.v, "POST", `/api/conversations/${g}/messages`, { text: "@spbot 在吗", clientTxn: "stop4" })).status).toBe(201);
    expect(await readRuns(w.v, g)).toEqual([{ agentId: w.agent.id, state: "replying" }]);
    const run = await latestRunId(db, g, w.agent.id);
    expect((await stop(w.v, g, run)).status).toBe(404);
    expect((await stop(w.owner, g, run)).status).toBe(200);
    expect(await readRuns(w.v, g)).toEqual([]);
  });
});

describe("what the visitor writes while a reply runs keeps its caller", () => {
  /** The visitor's queued reply, made running as the worker's claim makes it. */
  const claim = async (w: Awaited<ReturnType<typeof world>>): Promise<RunTicket> => {
    const { rows } = await db.query<{ id: string }>("update agent_runs set status = 'running', started_at = now() where agent_id = $1 and conversation_id = $2 and status = 'queued' returning id", [
      w.agent.id,
      w.conv,
    ]);
    return { id: rows[0]!.id, agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv };
  };

  it("a message the visitor sent during the run waits, and as the run ends its reply is queued with caller V and lane others", async () => {
    const w = await world();
    expect((await api(app, w.v, "POST", `/api/conversations/${w.conv}/messages`, { text: "第一句", clientTxn: "spf1a" })).status).toBe(201);
    const ticket = await claim(w);
    const sent = await api(app, w.v, "POST", `/api/conversations/${w.conv}/messages`, { text: "再问一句", clientTxn: "spf1" });
    expect(sent.status).toBe(201);
    const seq = sent.json.message.seq as number;
    expect((await db.query("select message_seq::int as seq, lane, caller_id from deferred_calls where agent_id = $1", [w.agent.id])).rows).toEqual([{ seq, lane: "others", caller_id: w.v.id }]);
    await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
    const { rows } = await db.query<{ status: string; caller_id: string; lane: string; triggered_by: string; asker_ids: string[]; calls: number[] }>(
      "select status, caller_id, lane, triggered_by, asker_ids, call_seqs::int[] as calls from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at desc limit 1",
      [w.agent.id, w.conv],
    );
    expect(rows[0]).toMatchObject({ status: "queued", caller_id: w.v.id, lane: "others", triggered_by: "human", calls: [seq] });
    expect(rows[0]!.asker_ids).toEqual([w.v.id]);
  });

  it("nothing is queued when the visitor no longer has access as the run ends", async () => {
    const w = await world();
    expect((await api(app, w.v, "POST", `/api/conversations/${w.conv}/messages`, { text: "第一句", clientTxn: "spf2a" })).status).toBe(201);
    const ticket = await claim(w);
    expect((await api(app, w.v, "POST", `/api/conversations/${w.conv}/messages`, { text: "再问一句", clientTxn: "spf2" })).status).toBe(201);
    await db.query(`update agent_contacts set state = 'ended', basis = null, end_reason = 'removed' where agent_id = $1 and subject_id = $2`, [w.agent.id, w.v.id]);
    await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
    expect((await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued'", [w.agent.id, w.conv])).rowCount).toBe(0);
    expect((await db.query("select 1 from deferred_calls where agent_id = $1", [w.agent.id])).rowCount).toBe(0);
  });
});

