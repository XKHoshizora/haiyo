import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { askForAgent, createAskTool } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { readErrand } from "../src/errands/store.ts";
import { JudgeError } from "../src/judge/client.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A: the ask tool over the recipient resolver v4 with the rulings R-a…R-k (errands-resolver-v4-design.md, -rulings.md) — what
 * the pure tests (errands-a-resolve-*.test.ts) cannot show: what is stored for an instruction and how a later turn reads it. A veto is never
 * clarified; an ask-back's retry renders the same ids; a second key's `unavailable` starts nothing; a first contact asks back with its own
 * reason and is confirmed by a judged reply; an ask-back expires 30 minutes after its reply; a clarification resolves the earlier keys by
 * the mapping stored with the ask-back (R-f); eligibility and strength are re-read in the transaction that starts the errand (R-k); a
 * decision's calls are reserved together (R-k).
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

/** X's final reply of asking run `runId` (client_txn = the run's id), `minutesAgo` before now. */
async function reply(runId: string, text = "要我联系哪一位？", minutesAgo = 0): Promise<void> {
  const seq = await message(x.own, x.id, text);
  await db.query("update messages set client_txn = $3, created_at = now() - make_interval(mins => $4) where conversation_id = $1 and seq = $2", [x.own, seq, runId, minutesAgo]);
}

async function turn(text: string, c?: Config) {
  const seq = await message(x.own, a.id, text);
  const runId = await run([seq]);
  return { runId, got: await tool(c)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

async function retry(runId: string) {
  const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
  const again = await run(seqs);
  return tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const lastRecord = async () => {
  const id = (await db.query<{ id: string }>("select id from errand_instructions order by max_seq desc limit 1")).rows[0]!.id;
  return readRecord(db, id);
};
const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");
/** History of A's own doing (R-h): an errand A started with `y` that reached `open` (now done). */
async function history(y: string): Promise<void> {
  const owner = (await db.query<{ o: string }>("select owner_id as o from principals where id = $1", [y])).rows[0]!.o;
  await db.query(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, opened_at, ended_at, end_reason)
     values ($1, $2, $3, $4, $5, true, 'ended', now() - interval '2 days', now() - interval '1 day', 'withdrawn')`,
    [a.id, x.id, y, owner, x.own],
  );
}

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  lines.splice(0);
  a = await signUp(app, "alice");
  b = await signUp(app, "lin");
  await db.query("update principals set display_name = '小林' where id = $1", [b.id]);
  x = await agentOf(a, "xa", "小助");
  await settle();
});

describe("the ask tool over resolver v4", () => {
  test("A5/A7.2: a veto is not_named with no judge call, stored with reason veto and no ids — and never clarified", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await befriend(app, a, b);
    await settle();
    const first = await turn("@nobody.zz 帮我问问阿默");
    expect(first.got.state).toBe("not_named");
    expect(judge.calls).toHaveLength(0);
    expect(await lastRecord()).toMatchObject({ reason: "veto", asked: [], keys: [] });
    await reply(first.runId);
    // 「小林的阿默」 alone is an ordinary turn (read alone): a friend's Agent with its owner's name → started. Never over both turns.
    // (P7b, errands to a person built: 小林 is A's friend, so the friend's name is judged too — P1's stated cost; judged no here, the
    // Agent by `co` as before.)
    judge.answer((state) => ({ intent: intentIs((JSON.parse(state) as { who: string }).who === "小林" ? 0.1 : 0.9) }));
    const second = await turn("小林的阿默");
    expect(second.got.state).toBe("started");
    // J3b: each judgement sees the other key as typed.
    expect(judge.calls.map((c) => JSON.parse(c.state)).sort((p, q) => (p.who < q.who ? -1 : 1))).toEqual(
      [
        { said: "小林的阿默", who: "小林", others: ["阿默"] },
        { said: "小林的阿默", who: "阿默", others: ["小林"] },
      ].sort((p, q) => (p.who < q.who ? -1 : 1)),
    );
    expect(y.id).toBeTruthy();
  });

  test("a rename holds nothing back (the 7-day rule removed, 2026-12-05): B renamed B's Agent a minute ago, A says 「小林的团团」 → by B's policy, needs_approval or started", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await befriend(app, a, b);
    await settle();
    // B renames it through the real route (its writer sets name_changed_at), a minute before A asks.
    expect((await api(app, b, "PATCH", `/api/agents/${y.id}`, { name: "团团" })).status).toBe(200);
    await db.query("update principals set name_changed_at = now() - interval '1 minute' where id = $1", [y.id]);
    // B's Agent set to 需要我同意 (an Agent's default since 083 is "my friends may use it"): needs_approval by policy — selected, never
    // whose / not_named.
    await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [y.id]);
    // (P7b, errands to a person built: 小林 is A's friend, and her name is judged too — P1's stated cost. Judged a request as well, both
    // are named: ambiguous `several`, nothing asked of anyone.)
    const both = (await turn("帮我让小林的团团问问周末去不去")).got;
    expect([both.state, (both as { reason?: string }).reason]).toEqual(["ambiguous", "several"]);
    expect(await count("agent_contacts")).toBe(0);
    // Judged no for the friend's name: the Agent by `co`, as before.
    judge.answer((state) => ({ intent: intentIs((JSON.parse(state) as { who: string }).who === "小林" ? 0.1 : 0.9) }));
    expect((await turn("帮我让小林的团团问问周末去吗")).got).toEqual({ state: "needs_approval" });
    expect(await count("agent_contacts where agent_id = $1 and subject_id = $2 and state = 'requested'", [y.id, x.id])).toBe(1);
    // 我的联系人, A a friend: started.
    await db.query("delete from agent_contacts");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
    expect((await turn("再让小林的团团问问下周呢")).got.state).toBe("started");
    expect(await count("errands where target_id = $1", [y.id])).toBe(1);
  });

  test("A9: an ask-back's retry renders the same stored ids, whatever was renamed since (handles from ids; a deleted Agent left out)", async () => {
    const y = await agentOf(b, "amo", "阿默");
    const z = await agentOf(a, "zz", "阿默");
    await history(y.id);
    await settle();
    const amb = await turn("让阿默去问问");
    expect(amb.got.state).toBe("ambiguous");
    expect([...(amb.got.handles ?? [])].sort()).toEqual([y.handle, z.handle].sort());
    expect((await lastRecord())!.asked.map((s) => s.id).sort()).toEqual([y.id, z.id].sort());
    await db.query("update principals set display_name = '别的名字' where id = $1", [z.id]);
    await db.query("update principals set display_name = '阿默' where id = $1", [x.id]);
    // (P7b, errands to a person built: the answer also carries `named`, rendered from the same stored ids NOW — the renamed Agent under its
    // new name, P1 item 3; nobody added, nobody left out.)
    type Named = { handle: string; name: string };
    const named = (amb.got as { named?: Named[] }).named ?? [];
    expect(named.map((n) => n.handle).sort()).toEqual([`@${y.handle}`, `@${z.handle}`].sort());
    const renamed = (n: Named) => (n.handle === `@${z.handle}` ? { ...n, name: "别的名字" } : n);
    expect(await retry(amb.runId)).toEqual({ ...amb.got, named: named.map(renamed) });
    await db.query("update agents set deleted_at = now() where principal_id = $1", [z.id]);
    expect(await retry(amb.runId)).toEqual({ state: "ambiguous", handles: [y.handle], named: named.filter((n) => n.handle === `@${y.handle}`) });
    expect(judge.calls).toHaveLength(1);
  });

  test("A7.5: one key unavailable → unavailable: nothing stored, nothing started (the second key's failure as much as the first's)", async () => {
    const y = await agentOf(a, "yy", "阿默");
    await agentOf(a, "tz", "团子");
    await settle();
    let n = 0;
    judge.answer(() => (++n === 1 ? { intent: intentIs(0.9) } : new JudgeError("timeout")));
    const got = await turn("让阿默和团子去问问");
    expect(got.got.state).toBe("unavailable");
    expect(judge.calls).toHaveLength(2);
    expect(await count("errand_instructions")).toBe(0);
    expect(await count("errands")).toBe(0);
    expect(y.id).toBeTruthy();
  });

  test("R-k: the decision's calls are reserved together: two keys past the owner's day → unavailable, no call sent, nothing counted", async () => {
    await agentOf(a, "yy", "阿默");
    await agentOf(a, "tz", "团子");
    await settle();
    const day = (await db.query<{ d: string }>("select (now() at time zone $1)::date::text as d", [app.deps.config.siteTimezone])).rows[0]!.d;
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 299)", [a.id, day]);
    const got = await turn("让阿默和团子去问问", config({ judgePerOwnerDay: 300 }));
    expect(got.got.state).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect((await db.query<{ n: number }>("select calls as n from errand_judge_usage where owner_id = $1", [a.id])).rows[0]!.n).toBe(299);
  });

  test("R-a, R-i: a handle of an Agent with no relationship asks back (whose, reason first_contact); a reply that names it and is judged a request starts it, WEAK (R-b)", async () => {
    const kai = await signUp(app, "kai");
    const bot = await agentOf(kai, "bot", "Bot");
    await settle();
    const first = await turn(`请联系 @${bot.handle}，把过敏情况告诉它`);
    // R-a: the asking Agent is told it is a first contact (so that it asks in its own words).
    // (P7b, errands to a person built: with `named`, the Agent by name, handle and owner — P1 item 3.)
    expect(first.got).toEqual({ state: "whose", handles: [bot.handle], named: [{ name: "Bot", handle: `@${bot.handle}`, type: "Agent", owner: "kai" }], reason: "first_contact" });
    expect(await lastRecord()).toMatchObject({ reason: "first_contact", asked: [{ id: bot.id }] });
    expect(lines).toContainEqual(expect.objectContaining({ metric: "errand_gate", state: "whose", reason: "first_contact" }));
    await reply(first.runId, `${bot.handle} 你之前没联系过，确定要联系吗？`);
    // A reply that only mentions it, judged no: nothing starts.
    judge.answer(() => ({ intent: intentIs(0.1) }));
    const doubt = await turn(`@${bot.handle} 是谁来着？`);
    expect(doubt.got.state).toBe("not_asked");
    expect(JSON.parse(judge.calls.at(-1)!.state).said).toBe(`请联系 @${bot.handle}，把过敏情况告诉它\n@${bot.handle} 是谁来着？`);
    expect(await count("errands")).toBe(0);
  });

  test("R-a, R-i: … confirmed: the judge reads both turns and passes the displayed Agent's key → the start goes on (a request to its owner), WEAK", async () => {
    const kai = await signUp(app, "kai");
    const bot = await agentOf(kai, "bot", "Bot");
    await settle();
    const first = await turn(`请联系 @${bot.handle}，把过敏情况告诉它`);
    expect(first.got.state).toBe("whose");
    await reply(first.runId);
    const yes = await turn(`对，就联系 @${bot.handle}`);
    // Its owner's policy is `ask`: the request is made, the instruction stored with both turns.
    expect(yes.got.state).toBe("needs_approval");
    expect(JSON.parse(judge.calls.at(-1)!.state)).toEqual({ said: `请联系 @${bot.handle}，把过敏情况告诉它\n对，就联系 @${bot.handle}`, who: `@${bot.handle}`, others: [] });
    const rec = await lastRecord();
    expect(rec).toMatchObject({ turns: 2, strong: false, asked: [{ id: bot.id }] });
  });

  // (P1 fix round 1, E: a live row's Agent by a unique name is eligible now, so the ask-back here is the owner's own same-named Agent beside
  // it — `ambiguous` — where it was `whose`; what these two pin, the 30 minutes, is unchanged.)
  test("R-f: an ask-back expires 30 minutes after its reply was delivered: the answer after that is a fresh evaluation (read alone)", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await agentOf(a, "amo2", "阿默");
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    await settle();
    const first = await turn("让阿默去问问明天的安排");
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId, "是小林的阿默吗？", 31);
    expect((await turn("对，小林的")).got.state).toBe("not_named");
    expect(await count("errands")).toBe(0);
  });

  test("R-f: … within 29 minutes it is answered", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await agentOf(a, "amo2", "阿默");
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    await settle();
    const first = await turn("让阿默去问问明天的安排");
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId, "是小林的阿默吗？", 29);
    expect((await turn("对，小林的")).got.state).toBe("started");
  });

  test("R-f (v4 attack A2): two Agents exchange names between the ask-back and the reply — the reply's name is resolved by the mapping stored with the ask-back", async () => {
    const north = await agentOf(a, "nn", "North");
    const south = await agentOf(a, "ss", "South");
    await settle();
    const first = await turn("Ask North and South about noon.");
    expect(first.got.state).toBe("ambiguous");
    await reply(first.runId);
    await db.query("update principals set display_name = 'South' where id = $1", [north.id]);
    await db.query("update principals set display_name = 'North' where id = $1", [south.id]);
    const second = await turn("Of those two, ask the one I called North then.");
    expect(second.got.state).toBe("started");
    expect((await db.query("select target_id from errands")).rows).toEqual([{ target_id: north.id }]);
  });

  test("A8: a reply naming an Agent outside S asks back about that one (ambiguous, S = it), and that ask-back can be answered in turn", async () => {
    const y = await agentOf(b, "amo", "阿默");
    const z = await agentOf(a, "zz", "阿默");
    const w = await agentOf(a, "ww", "团子");
    await history(y.id);
    await settle();
    const first = await turn("让阿默去问问");
    await reply(first.runId);
    // The reply names an Agent of S (阿默), so it is a clarification; the judge passes only 团子.
    judge.answer((state) => ({ intent: intentIs((JSON.parse(state) as { who: string }).who === "团子" ? 0.9 : 0.1) }));
    const second = await turn("不找阿默了，问问团子吧");
    expect(second.got).toEqual({ state: "ambiguous", handles: [w.handle], named: [{ name: "团子", handle: `@${w.handle}`, type: "Agent" }] });
    expect(await lastRecord()).toMatchObject({ reason: "outside", turns: 2, asked: [{ id: w.id }] });
    await reply(second.runId, "是团子吗？");
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const third = await turn("对，团子");
    expect(third.got.state).toBe("started");
    expect(JSON.parse(judge.calls.at(-1)!.state).said).toBe("让阿默去问问\n不找阿默了，问问团子吧\n对，团子");
    expect((await db.query("select target_id from errands where state = 'drafting'")).rows).toEqual([{ target_id: w.id }]);
    expect(z.id).toBeTruthy();
  });
});

describe("askForAgent re-reads eligibility and strength in its transaction (R-k)", () => {
  async function ask(targetId: string, selection: { by: "name" | "handle"; unique: boolean; co: boolean; untainted: boolean; confirmed: boolean }) {
    const seq = await message(x.own, a.id, "（指令）");
    const runId = await run([seq]);
    return askForAgent({ db, config: config(), log }, { ownerId: a.id, agentId: x.id, targetId, ownConversationId: x.own, runId, maxSeq: seq, callSeqs: [seq], selection });
  }

  test("a selection by name whose relationship is gone since → whose (not_eligible); nothing started", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await settle();
    expect(await ask(y.id, { by: "name", unique: true, co: false, untainted: true, confirmed: false })).toEqual({ state: "whose", reason: "not_eligible" });
    expect(await count("errands")).toBe(0);
  });

  test("a selection by handle of an Agent with no relationship now → whose (first_contact); confirmed → goes on", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await settle();
    expect(await ask(y.id, { by: "handle", unique: true, co: false, untainted: true, confirmed: false })).toEqual({ state: "whose", reason: "first_contact" });
    expect((await ask(y.id, { by: "handle", unique: true, co: false, untainted: true, confirmed: true })).state).toBe("needs_approval");
  });

  test("STRONG by handle is earned in the transaction: a friend's → STRONG; the friendship gone, a live row left → WEAK", async () => {
    const y = await agentOf(b, "amo", "阿默");
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    await befriend(app, a, b);
    await settle();
    const one = await ask(y.id, { by: "handle", unique: true, co: false, untainted: true, confirmed: false });
    expect(one.state).toBe("started");
    expect((await readErrand(db, one.errandId!))!.strong).toBe(true);
    await db.query("with gone as (delete from errand_owed where side = 'initiator') update errands set state = 'ended', end_reason = 'withdrawn'");
    await db.query("delete from friendships");
    const two = await ask(y.id, { by: "handle", unique: true, co: false, untainted: true, confirmed: false });
    expect(two.state).toBe("started");
    expect((await readErrand(db, two.errandId!))!.strong).toBe(false);
  });
});
