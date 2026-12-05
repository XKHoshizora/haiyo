import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { ASK_AGENT, ASK_AMBIGUOUS_UNLISTED_TO_PERSON, ASK_NOTES, ASK_NOTES_TO_PERSON, askAgentTool } from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type AskTool, type ErrandsDeps } from "../src/errands/seams.ts";
import { createErrands } from "../src/errands/service.ts";
import { owedSql, queueTurn } from "../src/errands/store.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 2, seam 1: lane B (the run lane) against the REAL lane A (the service lane), where each was built against a
 * double of the other. Everything the real resolver answers reaches the owner's Agent as a tool sentence it can act on — `ambiguous` with no
 * handle to list (an ask-back that can no longer be read), `not_named` from a clarification (a candidate gone since); the real
 * `acceptOpening` answering `ended` (errands switched off, a spent run) ends the opening run with nothing more; the `ask_agent` replay
 * reads a stored `declined` whose end side is the target, or the asking Agent itself disabled, as `unavailable` — the line A reads — so that
 * the Agent cannot tell its owner what the line hides; and the app's `errands` carries lane B's `runEnded`.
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
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true }, judge: JUDGE }), judge, agentWorker: false });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const configWith = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true, web: { ...app.deps.config.tools.web, enabled: false } },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
});

beforeEach(() => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
});

const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");

describe("the ask_agent tool over the real resolver", () => {
  let a: Actor;
  let x: { id: string; own: string };
  beforeEach(async () => {
    a = await signUp(app, "alice");
    const made = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
    x = { id: made.id as string, own: made.conversationId as string };
    await settle();
  });

  /** A message of `sender` in X's own conversation, `minutesAgo` before now; its seq. */
  async function message(sender: string, text: string, minutesAgo = 0): Promise<number> {
    const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
    await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, created_at) values ($1, $2, $3, 'text', $4::jsonb, now() - make_interval(mins => $5))", [
      x.own,
      seq,
      sender,
      JSON.stringify({ text }),
      minutesAgo,
    ]);
    return seq;
  }
  /** An asking run of X's answering `seqs`, running. */
  async function asking(seqs: number[]): Promise<string> {
    await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
      [x.own, x.id, a.id, Math.max(...seqs), seqs],
    );
    return rows[0]!.id;
  }
  /** The asking reply's text as delivered (`client_txn` its run), `minutesAgo` before now. */
  async function delivered(runId: string, minutesAgo: number): Promise<void> {
    const seq = await message(x.id, "要我联系哪一位？", minutesAgo);
    await db.query("update messages set client_txn = $3 where conversation_id = $1 and seq = $2", [x.own, seq, runId]);
  }
  /** The real lane A tool behind lane B's `ask_agent`, for an owner's turn `text`: what the model is shown. */
  async function turn(text: string, minutesAgo = 0): Promise<{ runId: string; shown: Record<string, unknown> }> {
    const runId = await asking([await message(a.id, text, minutesAgo)]);
    const real: ErrandsDeps = { ...errandsNotBuilt, ask: createAskTool({ db, judge, config: configWith(), log }) };
    const scope = { id: runId, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
    return { runId, shown: (await askAgentTool(real, scope)).output as Record<string, unknown> };
  }
  const lastInstruction = async () => (await db.query<{ id: string }>("select id from errand_instructions order by max_seq desc limit 1")).rows[0]!.id;

  it("ambiguous with no handle (the ask-back's record unreadable): no handles, and a sentence that points at no list", async () => {
    await mustCreateAgent(app, a, { handle: "nn", name: "North", model: { source: "site", id: "fast" } });
    await mustCreateAgent(app, a, { handle: "ss", name: "South", model: { source: "site", id: "fast" } });
    await settle();
    const first = await turn("Ask North and South about noon.", 10);
    expect(first.shown.state).toBe("ambiguous");
    expect((first.shown.handles as string[]).length).toBe(2);
    // (P7b, errands to a person built: the built notes — ASK_NOTES_TO_PERSON, ASK_AMBIGUOUS_UNLISTED_TO_PERSON, P1's audit.)
    expect(first.shown.note).toBe(ASK_NOTES_TO_PERSON.ambiguous);
    await db.query("delete from errand_marks where key like $1", [`errand-ask:${await lastInstruction()}:%`]);
    await delivered(first.runId, 9);
    const { shown } = await turn("Ask North", 2);
    expect(shown).toEqual({ about: expect.any(String), state: "ambiguous", note: ASK_AMBIGUOUS_UNLISTED_TO_PERSON });
    expect(String(shown.note)).not.toMatch(/handles/);
  });

  it("not_named from a clarification (the candidate the reply names was deleted since): the not_named sentence, no handles, no reason", async () => {
    const north = await mustCreateAgent(app, a, { handle: "nn", name: "North", model: { source: "site", id: "fast" } });
    await mustCreateAgent(app, a, { handle: "ss", name: "South", model: { source: "site", id: "fast" } });
    await settle();
    const first = await turn("Ask North and South about noon.", 10);
    expect(first.shown.state).toBe("ambiguous");
    await delivered(first.runId, 9);
    await db.query("update agents set deleted_at = now() where principal_id = $1", [north.id]);
    const { shown } = await turn("Ask North", 2);
    expect(shown).toEqual({ about: expect.any(String), state: "not_named", note: ASK_NOTES_TO_PERSON.not_named });
    expect((await db.query("select 1 from errands")).rowCount).toBe(0);
  });

  it("a first contact's reason is the service's: the model is shown the whose sentence and the handle, nothing else", async () => {
    const kai = await signUp(app, "kai");
    const bot = await mustCreateAgent(app, kai, { handle: "bot", name: "Bot", model: { source: "site", id: "fast" } });
    await settle();
    const handle = `${kai.handle}.bot`;
    expect(bot.id).toBeTruthy();
    const { shown } = await turn(`请联系 @${handle}`);
    expect(shown).toEqual({ about: expect.any(String), state: "whose", note: ASK_NOTES_TO_PERSON.whose, handles: [handle], named: [{ name: "Bot", handle: `@${handle}`, type: "Agent", owner: "kai" }] });
  });
});

describe("the app's errands", () => {
  it("carry lane B's runEnded (Step 0's value rejected)", () => {
    expect(app.deps.errands.runEnded).toBe(runEnded);
  });
});

describe("the opening run over the real acceptOpening", () => {
  /** A drafting errand of A's X toward Y, both on a site model, its notes pass done, A's instruction recorded; the opening run queued. */
  async function drafting(name: string): Promise<{ e: SeededErrand; run: string }> {
    const a = await signUp(app, name);
    const e = await seedErrand(app, { a });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
    const seq = await db.tx(async (t) => {
      await lockConversation(t, e.own);
      return (await insertMessage(t, e.own, a.id, "text", { text: "告诉对方周六见。" }, null)).seq;
    });
    const asked = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [e.own, e.x, a.id, seq],
    );
    await db.query(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision)
       values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)`,
      [e.own, seq, asked.rows[0]!.id, e.errand.id],
    );
    const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
    if (q === "deferred") throw new Error("drafting: the opening stayed owed");
    return { e, run: q.run.id };
  }

  /** Runs the queued opening on the real port, with lane A's errands built on `laneA` (the port's own configuration has errands on). */
  async function runOpening(laneA: Config): Promise<void> {
    const errands = createErrands({ db, judge, config: laneA, log });
    const config = configWith();
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: { ...errands, runEnded } });
    const gateway = scriptedGateway();
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    gateway.reply("你好，周六见。");
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    await errands.idle();
  }

  const after = async (e: SeededErrand) => ({
    runs: (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows,
    errand: (await db.query(`select state, opening_text, requeued, ${owedSql("initiator", "errands")} as owed from errands where id = $1`, [e.errand.id])).rows[0],
    deliveries: (await db.query("select kind from errand_deliveries where errand_id = $1", [e.errand.id])).rowCount,
    own: (await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [e.own, e.x])).rowCount,
  });

  it("errands switched off where acceptOpening runs: ended — the run done, nothing stored, owed, queued again or delivered", async () => {
    const { e } = await drafting("Off");
    await runOpening(configWith({ enabled: false }));
    expect(await after(e)).toEqual({ runs: [{ status: "done", error: null }], errand: { state: "drafting", opening_text: null, requeued: false, owed: null }, deliveries: 0, own: 0 });
  });

  it("a spent run (its one answer had): ended — the run done, nothing stored, owed, queued again or delivered", async () => {
    const { e, run } = await drafting("Spent");
    await db.query("insert into errand_marks (key) values ($1)", [`errand-rewritten:${run}`]);
    await runOpening(configWith());
    expect(await after(e)).toEqual({ runs: [{ status: "done", error: null }], errand: { state: "drafting", opening_text: null, requeued: false, owed: null }, deliveries: 0, own: 0 });
  });
});

describe("the ask_agent replay reads what A's line reads", () => {
  const FAST = { source: "site", id: "fast" } as const;
  let made: SeededErrand | null = null;
  /** The double of lane A's ask that writes what `askAgent` writes: the instruction and an open errand toward `b`'s new Agent. */
  const doubled = (b: () => Actor): AskTool => async (run) => {
    const seq = Number((await db.query<{ s: string }>("select coalesce(max(s), 0)::text as s from agent_runs r, unnest(r.call_seqs) as s where r.id = $1", [run.runId])).rows[0]!.s);
    const known = await db.query("select 1 from errand_instructions where own_conversation_id = $1 and max_seq = $2", [run.conversationId, seq]);
    if ((known.rowCount ?? 0) > 0) return { state: "started" };
    const owner = { id: run.ownerId } as Actor;
    made = await seedErrand(app, { a: owner, b: b(), x: run.agentId, state: "open" });
    await db.query(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $3, $4, 'started', $5, 0)",
      [run.conversationId, seq, [seq], run.runId, made.errand.id],
    );
    return { state: "started" };
  };
  const askResults = (call: ModelCall) =>
    call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" && p.name === ASK_AGENT ? [p.output as Record<string, unknown>] : [])));

  let txn = 0;
  async function statusAfter(name: string, end: (e: SeededErrand) => Promise<void>): Promise<unknown> {
    const owner = await signUp(app, name);
    const agent = await mustCreateAgent(app, owner, { handle: `${name.toLowerCase()}_bot`, name: "小助手", model: FAST, persona: "简短地回答。" });
    const b = await signUp(app, `${name}b`);
    const config = configWith();
    const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, ask: doubled(() => b) };
    const { db: pool, blobs, conversations, reads, searches } = app.deps;
    const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, errands });
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox, errands });
    const gateway = scriptedGateway();
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    const say = async (text: string) => {
      const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text, clientTxn: `seam1-${++txn}` });
      if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
    };
    await say("去跟小林说周六的事");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await worker.runOnce()).toBe(true);
    await end(made!);
    await say("后来怎么样了？");
    gateway.reply("我再看看。");
    expect(await worker.runOnce()).toBe(true);
    return askResults(gateway.calls.at(-1)!)[0]?.status;
  }

  it("declined by the other side's ending of access (end_side target) → unavailable; the owner's own ending (no side) stays declined", async () => {
    expect(await statusAfter("Rva", (e) => db.query("update errands set state = 'ended', end_reason = 'declined', end_side = 'target', ended_at = now() where id = $1", [e.errand.id]).then(() => {}))).toBe(
      "unavailable",
    );
    expect(await statusAfter("Rvb", (e) => db.query("update errands set state = 'ended', end_reason = 'declined', ended_at = now() where id = $1", [e.errand.id]).then(() => {}))).toBe("declined");
  });

  it("declined because the operator disabled X itself (end_side initiator) → unavailable", async () => {
    expect(await statusAfter("Rvc", (e) => db.query("update errands set state = 'ended', end_reason = 'declined', end_side = 'initiator', ended_at = now() where id = $1", [e.errand.id]).then(() => {}))).toBe(
      "unavailable",
    );
  });
});
