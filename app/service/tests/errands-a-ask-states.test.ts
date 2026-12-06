import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { startNotesPass } from "../src/errands/notes.ts";
import { readErrand } from "../src/errands/store.ts";
import { JudgeError } from "../src/judge/client.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { pinMilestone1 } from "./helpers/errands.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands, lane A, A4 (docs/design/2026-11-28-errands-plan.md; T2): the tool's states. Idempotent by (own conversation, max call seq),
 * only terminal outcomes stored (X23), a turn read together with the one before only after that one's ambiguous / whose / not_named,
 * `in_thread` from the target's side, `intent` before any ask.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
/** A whole answer to INTENT: P(ask_contact) = `p`, the rest on `mention`. */
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
});
const tool = (c: Config = config()) => createAskTool({ db, judge, config: c, log });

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
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [
    conversation,
    seq,
    sender,
    JSON.stringify({ text, ...extra }),
  ]);
  return seq;
}

/** The reply run answering `seqs` in `agent`'s own conversation, running (any earlier one of that Agent ended): an asking run. */
async function run(owner: Actor, agent: AgentOf, seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [agent.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [agent.own, agent.id, owner.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

/**
 * P1 fix round 1, E: a live row's Agent named bare with a unique name is eligible now, so the ask-back these tests answer is made by A's own
 * Agent of the same name beside Y (`ambiguous`, both handles) where it was Y alone (`whose`); 「对，小林的」 narrows to Y as before.
 */
async function twin(): Promise<AgentOf> {
  const z = await agentOf(a, "zz", "阿默");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  return z;
}

/** X's final reply of asking run `runId` (its client_txn the run's id): what A8 needs before a turn can answer an ask-back. */
async function reply(runId: string, text: string): Promise<number> {
  const seq = await message(x.own, x.id, text);
  await db.query("update messages set client_txn = $3 where conversation_id = $1 and seq = $2", [x.own, seq, runId]);
  return seq;
}

/** A turn of A's in X's own conversation, and the tool asked from its run. */
async function turn(text: string, c?: Config) {
  const seq = await message(x.own, a.id, text);
  const runId = await run(a, x, [seq]);
  return { runId, got: await tool(c)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

/** The owner's 重试 of asking run `runId`: a new run over the same calls, and the tool asked from it. */
async function retry(runId: string) {
  const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
  const again = await run(a, x, seqs);
  return tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const gates = () => lines.filter((l) => l.metric === "errand_gate").map((l) => l.state);

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  lines.splice(0);
  a = await signUp(app, "alice");
  b = await signUp(app, "lin");
  await db.query("update principals set display_name = '小林' where id = $1", [b.id]);
  x = await agentOf(a, "xa", "小助");
  y = await agentOf(b, "amo", "阿默");
  // X may reach Y (a live row); no history between them.
  await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("the ask tool", () => {
  test("a handle, intent yes: started — WEAK with a live row only (R-b: STRONG by handle needs own, history or a friend's); counted errand_gate once", async () => {
    const { got } = await turn(`让 @${y.handle} 帮我问问`);
    expect(got).toEqual({ state: "started" });
    const e = (await db.query<{ id: string }>("select id from errands")).rows[0]!;
    expect((await readErrand(db, e.id))!).toMatchObject({ targetId: y.id, strong: false, state: "drafting" });
    expect(gates()).toEqual(["started"]);
  });

  test("R-b: a handle of a friend's Agent → STRONG", async () => {
    await befriend(app, a, b);
    expect((await turn(`让 @${y.handle} 帮我问问`)).got).toEqual({ state: "started" });
    const e = (await db.query<{ id: string }>("select id from errands")).rows[0]!;
    expect((await readErrand(db, e.id))!).toMatchObject({ targetId: y.id, strong: true });
  });

  test("the same run asking twice, an automatic retry and the owner's 重试: one instruction, the same outcome", async () => {
    const { runId, got } = await turn(`让 @${y.handle} 帮我问问`);
    expect(got.state).toBe("started");
    const again = await tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
    expect(again.state).toBe("started");
    // A retry is a new run over the same calls.
    const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
    const retry = await run(a, x, seqs);
    expect((await tool()({ runId: retry, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("started");
    expect(await count("errand_instructions")).toBe(1);
    expect(await count("errands")).toBe(1);
    expect(judge.calls).toHaveLength(1);
    expect(gates()).toEqual(["started", "started", "started"]);
  });

  test("a judge outage: unavailable, no instruction stored; the 重试 with the judge back: started", async () => {
    judge.answer(() => new JudgeError("timeout"));
    const { runId, got } = await turn(`让 @${y.handle} 帮我问问`);
    expect(got.state).toBe("unavailable");
    expect(await count("errand_instructions")).toBe(0);
    expect(await count("errands")).toBe(0);
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
    const retry = await run(a, x, seqs);
    expect((await tool()({ runId: retry, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("started");
  });

  test("intent no: not_asked, stored (no Agent matched: matched_id null); no errand", async () => {
    judge.answer(() => ({ intent: intentIs(0.2) }));
    expect((await turn(`@${y.handle} 昨天说得对`)).got.state).toBe("not_asked");
    expect((await db.query("select outcome, matched_id from errand_instructions")).rows).toEqual([{ outcome: "not_asked", matched_id: null }]);
    expect(await count("errands")).toBe(0);
  });

  test("an ask-back (was whose; P1 fix round 1, E), then 「对，小林的」: the two turns resolve together — started, WEAK (a name with its owner's name, resolver v4)", async () => {
    const z = await twin();
    const first = await turn("让阿默去问问明天的安排");
    expect(first.got.state).toBe("ambiguous");
    expect([...(first.got.handles ?? [])].sort()).toEqual([y.handle, z.handle].sort());
    // v4: the key is judged before eligibility (A7.5 before A7.9).
    expect(judge.calls).toHaveLength(1);
    expect(JSON.parse(judge.calls[0]!.state)).toEqual({ said: "让阿默去问问明天的安排", who: "阿默", others: [] });
    await reply(first.runId, "是小林的阿默吗？");
    const second = await turn("对，小林的");
    expect(second.got.state).toBe("started");
    const e = (await db.query<{ id: string }>("select id from errands")).rows[0]!;
    expect((await readErrand(db, e.id))!).toMatchObject({ targetId: y.id, strong: false });
    // The judge was shown both turns' words, exactly as typed, and the name's typed text.
    expect(JSON.parse(judge.calls[1]!.state)).toEqual({ said: "让阿默去问问明天的安排\n对，小林的", who: "阿默", others: [] });
  });

  test("the started instruction is BOTH turns (fix round 1, I-2): its call seqs, and the full instruction the notes pass reads", async () => {
    await twin();
    const one = await message(x.own, a.id, "让阿默去问问明天的安排");
    const firstRun = await run(a, x, [one]);
    expect((await tool()({ runId: firstRun, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("ambiguous");
    await reply(firstRun, "是小林的阿默吗？");
    const second = await turn("对，小林的");
    expect(second.got.state).toBe("started");
    const two = Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1 and sender_id = $2", [x.own, a.id])).rows[0]!.s);
    const stored = (await db.query<{ call_seqs: string[]; max_seq: string; errand_id: string }>("select call_seqs::text[] as call_seqs, max_seq::text, errand_id from errand_instructions where outcome = 'started'")).rows[0]!;
    expect(stored.call_seqs.map(Number)).toEqual([one, two]);
    expect(Number(stored.max_seq)).toBe(two);
    // The notes pass reads the instruction from those seqs: both turns.
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '喜欢川菜', false)", [a.id]);
    judge.calls.splice(0);
    judge.answer(() => ({}));
    await startNotesPass({ db, judge, config: config(), log }, stored.errand_id);
    expect(JSON.parse(judge.calls[0]!.state).instruction).toBe("让阿默去问问明天的安排\n对，小林的");
  });

  test("a refusal whose reply never reached the owner is not read back (fix round 1, I-2): X posted nothing after the ask-back", async () => {
    await twin();
    expect((await turn("让阿默去问问明天的安排")).got.state).toBe("ambiguous");
    // X's reply failed: the owner never saw 「是谁的阿默？」, and writes again.
    expect((await turn("对，小林的")).got.state).toBe("not_named");
    expect(await count("errands")).toBe(0);
    // (Only the first turn's key was judged.)
    expect(judge.calls).toHaveLength(1);
  });

  test("a message of X's that is not the asking run's own reply does not open the ask-back (A8)", async () => {
    await twin();
    expect((await turn("让阿默去问问明天的安排")).got.state).toBe("ambiguous");
    await message(x.own, x.id, "是小林的阿默吗？");
    expect((await turn("对，小林的")).got.state).toBe("not_named");
    expect(judge.calls).toHaveLength(1);
  });

  test("an ask-back, then an unrelated message: not_named; and the turn after reads back one turn only", async () => {
    await twin();
    const first = await turn("让阿默去问问");
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId, "是谁的阿默？");
    const second = await turn("今天天气不错");
    expect(second.got.state).toBe("not_named");
    await reply(second.runId, "好的");
    expect((await turn("对，小林的")).got.state).toBe("not_named");
    expect(judge.calls).toHaveLength(1);
    expect((await db.query("select outcome from errand_instructions order by max_seq")).rows.map((r) => r.outcome)).toEqual(["ambiguous", "not_named", "not_named"]);
  });

  test("an owner's message between: the previous turn is not read back", async () => {
    await twin();
    expect((await turn("让阿默去问问")).got.state).toBe("ambiguous");
    await message(x.own, a.id, "等一下");
    expect((await turn("对，小林的")).got.state).toBe("not_named");
  });

  test("only A's typed words of this turn are read: X's reply, a quoted reply, another message of A's name nobody", async () => {
    const xs = await message(x.own, x.id, `好的，我去找 @${y.handle}（小林的阿默）`);
    await message(x.own, a.id, `小林的阿默`);
    const seq = await message(x.own, a.id, "那就这样吧", { replyToSeq: xs });
    const runId = await run(a, x, [seq]);
    expect((await tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("not_named");
    expect(judge.calls).toHaveLength(0);
  });

  test("two matches: ambiguous with both handles, stored", async () => {
    const z = await agentOf(a, "zz", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const { got } = await turn(`让 @${y.handle} 和阿默一起`);
    expect(got.state).toBe("ambiguous");
    expect([...(got.handles ?? [])].sort()).toEqual([y.handle, z.handle].sort());
    expect((await db.query("select outcome from errand_instructions")).rows).toEqual([{ outcome: "ambiguous" }]);
  });

  test("Y asked by B while Y is the target of an open thread, naming nobody: in_thread with the peer's handle, no errand", async () => {
    const s = await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [x.id]);
    await db.query(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
       values ($1, $2, $3, $4, $5, $6, true, 'open', now())`,
      [a.id, x.id, y.id, b.id, x.own, s.rows[0]!.id],
    );
    const seq = await message(y.own, b.id, "帮我回一下他");
    const runId = await run(b, y, [seq]);
    expect(await tool()({ runId, agentId: y.id, ownerId: b.id, conversationId: y.own })).toEqual({ state: "in_thread", peer: x.handle });
    expect(await count("errands")).toBe(1);
    expect((await db.query("select outcome from errand_instructions")).rows).toEqual([{ outcome: "in_thread" }]);
  });

  test("a stored outcome is returned whole on a retry (fix round 1, I-3): ambiguous with its handles, whose with its handle, in_thread with its peer", async () => {
    const z = await agentOf(a, "zz", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const amb = await turn(`让 @${y.handle} 和阿默一起`);
    expect(amb.got.state).toBe("ambiguous");
    expect(await retry(amb.runId)).toEqual(amb.got);
    expect([...(amb.got.handles ?? [])].sort()).toEqual([y.handle, z.handle].sort());

    await db.query("update agents set deleted_at = now() where principal_id = $1", [z.id]);
    await message(x.own, x.id, "好的");
    // (P1 fix round 1, E: Y by its bare unique name is eligible now; a name typed tainted is still `whose`.)
    const whose = await turn("让 /阿默 去问问");
    // (P7b, errands to a person built: with `named`, the Agent by name, handle and owner — P1 item 3.)
    expect(whose.got).toEqual({ state: "whose", handles: [y.handle], named: [{ name: "阿默", handle: `@${y.handle}`, type: "Agent", owner: "小林" }] });
    expect(await retry(whose.runId)).toEqual(whose.got);

    const s = await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [x.id]);
    await db.query(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at)
       values ($1, $2, $3, $4, $5, $6, true, 'open', now())`,
      [a.id, x.id, y.id, b.id, x.own, s.rows[0]!.id],
    );
    const seq = await message(y.own, b.id, "帮我回一下他");
    const yRun = await run(b, y, [seq]);
    const first = await tool()({ runId: yRun, agentId: y.id, ownerId: b.id, conversationId: y.own });
    expect(first).toEqual({ state: "in_thread", peer: x.handle });
    const again = await run(b, y, [seq]);
    expect(await tool()({ runId: again, agentId: y.id, ownerId: b.id, conversationId: y.own })).toEqual(first);
  });

  test("the same instruction twice at once (fix round 1, I-3): one outcome, one judge call, one instruction, the notes pass started once", async () => {
    let starts = 0;
    const once = createAskTool({ db, judge, config: config(), log, started: () => void starts++ });
    // The judge would answer the two copies differently: only one may ask.
    let calls = 0;
    judge.answer(() => ({ intent: intentIs(++calls === 1 ? 0.9 : 0.1) }));
    const seq = await message(x.own, a.id, `让 @${y.handle} 帮我问问`);
    const runId = await run(a, x, [seq]);
    const both = await Promise.all([once({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }), once({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own })]);
    expect(both[0]).toEqual(both[1]);
    expect(both[0].state).toBe("started");
    expect(judge.calls).toHaveLength(1);
    expect(await count("errand_instructions")).toBe(1);
    expect(await count("errands")).toBe(1);
    expect(starts).toBe(1);
  });

  test("two copies racing in two tools, a no committed between the yes's lookup and its insert (fix round 1, I-3): one stored outcome, no error", async () => {
    let calls = 0;
    judge.answer(() => ({ intent: intentIs(++calls === 1 ? 0.9 : 0.1) }));
    const seq = await message(x.own, a.id, `让 @${y.handle} 帮我问问`);
    const runId = await run(a, x, [seq]);
    const asking = { runId, agentId: x.id, ownerId: a.id, conversationId: x.own };
    // A's account held: the yes copy stops in its transaction after its lookup of a stored outcome, before it inserts.
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    let locked!: () => void;
    const holding = new Promise<void>((done) => (locked = done));
    const blocker = db.tx(async (t) => {
      await t.query("select 1 from accounts where principal_id = $1 for update", [a.id]);
      locked();
      await held;
    });
    await holding;
    const yes = tool()(asking).then((v) => v, (e: Error) => e);
    const waiting = () => count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
    for (let i = 0; i < 200 && (await waiting()) < 1; i++) await new Promise((done) => setTimeout(done, 25));
    expect(await waiting()).toBe(1);
    // The no copy, in another tool (another process's), while the yes copy waits.
    const no = tool()(asking).then((v) => v, (e: Error) => e);
    for (let i = 0; i < 40 && (await waiting()) < 2; i++) await new Promise((done) => setTimeout(done, 25));
    release();
    await blocker;
    const got = await Promise.all([yes, no]);
    expect(got[0]).not.toBeInstanceOf(Error);
    expect(got[1]).not.toBeInstanceOf(Error);
    expect(got[0]).toEqual(got[1]);
    expect(await count("errand_instructions")).toBe(1);
  });

  test("what intent judges is what the resolver selected (fix round 1, ruling b): `who` is the matched text of the target, the errand's target the id that match produced", async () => {
    const z = await agentOf(a, "zz", "阿白");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const cases = [
      { text: `让 @${y.handle} 帮我问问`, who: `@${y.handle}`, target: y.id },
      { text: "让小林的阿默帮我问问", who: "阿默", target: y.id },
      { text: "小林说让阿白帮我问问", who: "阿白", target: z.id },
    ];
    for (const [i, c] of cases.entries()) {
      const { got } = await turn(c.text);
      expect(got.state, c.text).toBe("started");
      const state = JSON.parse(judge.calls[i]!.state) as { said: string; who: string; others: string[] };
      // J3b: one key judged each time (an owner's name typed is no key) — no others.
      expect(state, c.text).toEqual({ said: c.text, who: c.who, others: [] });
      const e = (await db.query<{ id: string; target_id: string }>("select id, target_id from errands where state = 'drafting'")).rows;
      expect(e.map((r) => r.target_id), c.text).toEqual([c.target]);
      // The instruction stores the same id as its match.
      expect((await db.query("select matched_id from errand_instructions where errand_id = $1", [e[0]!.id])).rows).toEqual([{ matched_id: c.target }]);
      await db.query("with gone as (delete from errand_owed where errand_id = $1 and side = 'initiator') update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [e[0]!.id]);
      await message(x.own, x.id, "好的");
    }
  });

  test("onlyOwners set and A not listed: not_named, nothing asked", async () => {
    const { got } = await turn(`让 @${y.handle} 帮我问问`, config({ onlyOwners: [b.id] }));
    expect(got.state).toBe("not_named");
    expect(judge.calls).toHaveLength(0);
    expect(await count("errands")).toBe(0);
  });

  test("a transient refusal (busy) is not stored; a terminal one from the ask (declined) is", async () => {
    const z = await agentOf(a, "zz", "小白");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    expect((await turn("让小白去问问")).got.state).toBe("started");
    expect((await turn("让小白再去问问")).got.state).toBe("busy");
    expect(await count("errand_instructions")).toBe(1);
    // B's stop is the other side's: unavailable, not stored (integration part 4, item 2); A's own stop is terminal: declined, stored.
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await turn(`让 @${y.handle} 帮我问问`)).got.state).toBe("unavailable");
    expect(await count("errand_instructions")).toBe(1);
    await db.query("update access_bars set setter_id = $1, other_id = $2", [a.id, b.id]);
    expect((await turn(`让 @${y.handle} 帮我问一下`)).got.state).toBe("declined");
    expect(await count("errand_instructions where outcome = 'declined'")).toBe(1);
    expect(z.id).toBeTruthy();
  });

  test("not the asking run of an own conversation: throws", async () => {
    const seq = await message(x.own, a.id, `让 @${y.handle} 帮我问问`);
    const runId = await run(a, x, [seq]);
    await expect(tool()({ runId, agentId: y.id, ownerId: a.id, conversationId: x.own })).rejects.toThrow();
    await db.query("update agent_runs set call_seqs = '{}' where id = $1", [runId]);
    await expect(tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own })).rejects.toThrow();
    await db.query("update agent_runs set call_seqs = array[$2::bigint], lane = 'others' where id = $1", [runId, seq]);
    await expect(tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own })).rejects.toThrow();
    expect(await count("errand_instructions")).toBe(0);
  });
});
