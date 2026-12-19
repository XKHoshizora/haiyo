import type { FastifyBaseLogger } from "fastify";
import pg from "pg";
import { beforeEach, describe, expect, test } from "vitest";
import { ASK_RULES_TO_PERSON } from "../src/agents/runtime/prompt.ts";
import {
  ASK_AMBIGUOUS_UNLISTED_TO_PERSON,
  ASK_MATERIAL,
  ASK_NOTES,
  ASK_NOTES_PERSON,
  ASK_NOT_NAMED_OWN,
  ASK_ONE_CHOICE,
  ASK_SEVERAL,
  askAgentTool,
} from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import { errandsNotBuilt } from "../src/errands/seams.ts";
import type { Config } from "../src/config.ts";
import { type AskDeps, createAskTool } from "../src/errands/ask.ts";
import { readRecord, saidSha256, storeRecord } from "../src/errands/askback.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { type AskPerson, type PersonAsk, type PersonOutcome, storePersonInstruction } from "../src/errands/to-person.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { seedErrand } from "./helpers/errands.ts";

/**
 * An errand to a person, P1 fix round 1 (etp-P1-fix-prompt.md), against the test database with a fake
 * `askPerson`: A — nobody who is not a current friend is named, fresh or replayed; B — the 周末 case on the real judgement path; C — a
 * friend's @handle inside an Agent's full handle in a reply; D — each form an ask-back advertises; F — the notes; G — an Agent-only ask's
 * friend lookups during an Agent-only ask. Synthetic data.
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
/** The judge, asked per key: yes to every `who` but those in `no`. */
const judgeSays = (no: string[] = []) => judge.answer((state) => ({ intent: intentIs(no.includes(JSON.parse(state).who) ? 0.1 : 0.9) }));
const whos = () => judge.calls.map((c) => JSON.parse(c.state).who as string);
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
});

const calls: PersonAsk[] = [];
let next: (t: Parameters<PersonAsk["redecide"]>[0], ask: PersonAsk) => Promise<PersonOutcome> = async () => ({ state: "unavailable" });
const fake: AskPerson = async (_deps: AskDeps, ask) => {
  calls.push(ask);
  return db.tx((t) => next(t, ask));
};
const storing =
  (outcome: "started" | "extended", after?: (t: Parameters<PersonAsk["redecide"]>[0]) => Promise<void>) =>
  async (t: Parameters<PersonAsk["redecide"]>[0], ask: PersonAsk): Promise<PersonOutcome> => {
    const d = await ask.redecide(t);
    if (d.outcome !== "person" || d.id !== ask.personId) return { state: "unavailable", redecided: d };
    await storePersonInstruction(t, ask, { outcome, errandId: null, revision: outcome === "started" ? 0 : 1 });
    if (after) await after(t);
    return { state: outcome };
  };
let current: Config;
const tool = (c: Config = current) => createAskTool({ db, judge, config: c, log, askPerson: fake });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string; handle: string };

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string; handle: string }> {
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

async function turn(text: string, c?: Config) {
  const seq = await message(x.own, a.id, text);
  const runId = await run([seq]);
  return { runId, seq, got: await tool(c)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

async function delivered(runId: string): Promise<void> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', $4::jsonb, $5)", [x.own, seq, x.id, JSON.stringify({ text: "问一下" }), runId]);
}

async function retry(runId: string, c?: Config) {
  const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
  const again = await run(seqs);
  return tool(c)({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
}

/** What the model is shown for a fresh turn, or for a retry of `runId`. */
async function shown(o: { text: string } | { retryOf: string }): Promise<Record<string, unknown>> {
  let runId: string;
  if ("text" in o) runId = await run([await message(x.own, a.id, o.text)]);
  else runId = await run((await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [o.retryOf])).rows[0]!.s.map(Number));
  const scope = { id: runId, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
  return (await askAgentTool({ ...errandsNotBuilt, ask: tool() }, scope)).output as Record<string, unknown>;
}

const instructions = async () =>
  (await db.query<{ id: string; outcome: string; matched_id: string | null }>("select id, outcome, matched_id from errand_instructions order by created_at")).rows;
const zhouNamed = () => ({ name: "小周", handle: `@${zhou.handle}`, type: "好友" });
const block = (by: Actor, of: Actor) => db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [by.id, of.id]);
const settle = () => db.query("update principals set name_changed_at = now() - interval '30 days'");

async function friendNamed(handle: string, name: string): Promise<Actor> {
  const p = await signUp(app, handle);
  await db.query("update principals set display_name = $2 where id = $1", [p.id, name]);
  await befriend(app, a, p);
  return p;
}

test("A reply to a retried question picks the friend shown under that name on the retry", async () => {
  const first = "岚笺";
  const second = "栖禾";
  const left = await friendNamed("lanjian", first);
  const right = await friendNamed("qihews", second);
  const { runId, got, seq } = await turn(`问问${first}和${second}明天能来吗`);
  expect(got.state).toBe("ambiguous");
  await db.query("update principals set display_name = case when id = $1 then $3 else $4 end where id in ($1, $2)", [left.id, right.id, second, first]);
  const again = await run([seq]);
  await db.query("update agent_runs set retry_of = $2 where id = $1", [again, runId]);
  const answer = await tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
  const choices = (answer as { named?: { name: string; handle: string }[] }).named;
  expect(choices?.some((c) => c.name === first && c.handle === `@${right.handle}`)).toBe(true);
  await delivered(again);
  expect((await turn(first)).got.state).toBe("started");
  expect(calls.map((c) => c.personId)).toEqual([right.id]);
});

beforeEach(async () => {
  current = config();
  judge.calls.splice(0);
  judgeSays();
  lines.splice(0);
  calls.splice(0);
  next = storing("started");
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  x = await agentOf(a, "xa", "小助");
  await settle();
});

const ASKED = "帮我问问小周这周末要不要一起旅行";

describe("A: nobody who is not a current friend is named", () => {
  test("a stored started replayed after the friendship is gone: not_named, nobody named", async () => {
    await befriend(app, a, zhou);
    const { runId } = await turn(ASKED);
    await db.query("delete from friendships");
    expect(await retry(runId)).toEqual({ state: "not_named" });
    expect(await shown({ retryOf: runId })).toEqual({ about: ASK_MATERIAL, state: "not_named", note: ASK_NOTES.not_named });
    expect(calls).toHaveLength(1);
  });

  // P2 fix round 1, C (review 9; the controller's ruling): a block either way is no part of the candidate rule — a current friend is
  // named whatever blocks stand (a friend's name is no secret to its friend). Was: not_named.
  for (const [label, cut] of [
    ["the person blocks the owner", () => block(zhou, a)],
    ["the owner blocks the person", () => block(a, zhou)],
  ] as const) {
    test(`a stored started replayed after ${label}: still a current friend — named (P2 fix round 1, C; was not_named)`, async () => {
      await befriend(app, a, zhou);
      const { runId } = await turn(ASKED);
      await cut();
      expect(await retry(runId)).toEqual({ state: "started", named: [zhouNamed()] });
      expect(calls).toHaveLength(1);
    });
  }

  test("a stored extended replayed after the friendship went: not_named", async () => {
    await befriend(app, a, zhou);
    next = storing("extended");
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "extended", named: [zhouNamed()] });
    await db.query("delete from friendships");
    expect(await retry(runId)).toEqual({ state: "not_named" });
  });

  test("a stored unreachable replayed after a block: still unreachable, named (P2 fix round 1, C: one answer for every lost way to a current friend; was not_named); after an unfriending: not_named", async () => {
    await befriend(app, a, zhou);
    next = async () => ({ state: "unreachable" });
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    await block(zhou, a);
    expect(await retry(runId)).toEqual({ state: "unreachable", named: [zhouNamed()] });
    await db.query("delete from friendships");
    expect(await retry(runId)).toEqual({ state: "not_named" });
  });

  test("a fresh unreachable for a person no longer a friend: not_named, nobody named (stored; replayed the same)", async () => {
    await befriend(app, a, zhou);
    next = async (t) => {
      await t.query("delete from friendships");
      return { state: "unreachable" };
    };
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "not_named" });
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["not_named", zhou.id]]);
    expect(await retry(runId)).toEqual({ state: "not_named" });
  });

  test("a fresh started for a person unfriended once askPerson stored it: not named, not confirmed — not_named (P2 fix round 1, C: was a block; a blocked current friend is named)", async () => {
    await befriend(app, a, zhou);
    next = storing("started", async (t) => void (await t.query("delete from friendships")));
    expect((await turn(ASKED)).got).toEqual({ state: "not_named" });
  });

  test("cross-owner errands off since: a stored started to a person is not_named on replay", async () => {
    await befriend(app, a, zhou);
    const { runId } = await turn(ASKED);
    expect(await retry(runId, config({ crossOwner: false }))).toMatchObject({ state: "not_named" });
  });

  test("a stored list drops a choice that is no friend now: two friends of one name, one unfriends — one choice, the one-choice note; both — none, the unlisted note (P2 fix round 1, C: was a block — a blocked current friend stays listed)", async () => {
    const zhou2 = await friendNamed("zhou2", "小周");
    await befriend(app, a, zhou);
    const { runId } = await turn(ASKED);
    const unfriended = (p: Actor) => db.query("delete from friendships where a_id = least($1::uuid, $2::uuid) and b_id = greatest($1::uuid, $2::uuid)", [a.id, p.id]);
    await unfriended(zhou2);
    expect(await retry(runId)).toEqual({ state: "ambiguous", handles: [], named: [zhouNamed()] });
    expect(await shown({ retryOf: runId })).toEqual({ about: ASK_MATERIAL, state: "ambiguous", note: ASK_ONE_CHOICE, named: [zhouNamed()] });
    await unfriended(zhou);
    expect(await retry(runId)).toEqual({ state: "ambiguous", handles: [], named: [] });
    expect(await shown({ retryOf: runId })).toEqual({ about: ASK_MATERIAL, state: "ambiguous", note: ASK_AMBIGUOUS_UNLISTED_TO_PERSON });
  });

  test("several, one of them no friend now: the list keeps the other, no longer several", async () => {
    const li = await friendNamed("lili", "小李");
    await befriend(app, a, zhou);
    const { runId, got } = await turn("问问小周和小李这周末去不去");
    expect((got as { reason?: string }).reason).toBe("several");
    await db.query("delete from friendships where a_id = least($1::uuid, $2::uuid) and b_id = greatest($1::uuid, $2::uuid)", [a.id, li.id]);
    expect(await retry(runId)).toEqual({ state: "ambiguous", handles: [], named: [zhouNamed()] });
  });

  test("cross-owner errands off since: a stored list names no person", async () => {
    const zhou2 = await friendNamed("zhou2", "小周");
    await befriend(app, a, zhou);
    const { runId } = await turn(ASKED);
    expect(zhou2.id).toBeTruthy();
    expect(await retry(runId, config({ crossOwner: false }))).toEqual({ state: "ambiguous", handles: [], named: [] });
  });
});

describe("B: a friend's key the judge fails is as if it were not there (the real judgement path, scripted per key)", () => {
  test("「问老王这周末有空吗」 with only a friend 周末: 周末 judged no → the none path, not_named (never not_asked)", async () => {
    await db.query("update principals set display_name = '周末' where id = $1", [zhou.id]);
    await befriend(app, a, zhou);
    judgeSays(["周末"]);
    expect((await turn("问老王这周末有空吗")).got).toEqual({ state: "not_named" });
    expect(whos()).toEqual(["周末"]);
    expect(calls).toHaveLength(0);
  });

  test("… with an incoming open errand: the incoming peer (in_thread), as before friends were candidates", async () => {
    await db.query("update principals set display_name = '周末' where id = $1", [zhou.id]);
    await befriend(app, a, zhou);
    const kai = await signUp(app, "kai");
    const k = await agentOf(kai, "kk", "小凯");
    await seedErrand(app, { a: kai, x: k.id, y: x.id, state: "open" });
    judgeSays(["周末"]);
    expect((await turn("问老王这周末有空吗")).got).toEqual({ state: "in_thread", peer: k.handle });
  });

  test("an Agent's key judged no: not_asked stays", async () => {
    await agentOf(a, "amo", "阿默");
    await settle();
    judgeSays(["阿默"]);
    expect((await turn("阿默说这周末下雨")).got).toEqual({ state: "not_asked" });
  });
});

describe("C: a friend's @handle inside an Agent's full handle", () => {
  test("after 「问 @zhou 和 @zhou.za」 (several), the reply 「@zhou.za」 judges the Agent's handle alone — the Agent, never several again", async () => {
    await befriend(app, a, zhou);
    const za = await agentOf(zhou, "za", "周的助手");
    await settle();
    const first = await turn(`问 @${zhou.handle} 和 @${za.handle} 周六行吗`);
    expect((first.got as { reason?: string }).reason).toBe("several");
    await delivered(first.runId);
    judge.calls.splice(0);
    const reply = await turn(`@${za.handle}`);
    expect(whos()).toEqual([`@${za.handle}`]);
    expect(reply.got.state).not.toBe("ambiguous");
    expect(calls).toHaveLength(0);
  });
});

describe("D: an ask-back's advertised answers", () => {
  test("(i) two Agents 阿默, their owner 小林 also A's friend: 「小林的」 is read as the owner — 小林's 阿默, 小林 never judged", async () => {
    const lin = await friendNamed("lin", "小林");
    const bea = await friendNamed("bea", "贝贝");
    const l1 = await agentOf(lin, "amo", "阿默");
    await agentOf(bea, "amo", "阿默");
    await settle();
    const first = await turn("帮我问问阿默明天的安排");
    expect(first.got.state).toBe("ambiguous");
    await delivered(first.runId);
    judge.calls.splice(0);
    judgeSays(["小林"]);
    const reply = await turn("小林的");
    expect(whos()).toEqual(["阿默"]);
    expect(["started", "needs_approval"]).toContain(reply.got.state);
    expect((await instructions()).at(-1)!.matched_id).toBe(l1.id);
    expect(calls).toHaveLength(0);
  });

  /** A friend 小周 and A's own Agent 小周: the ask-back, then `reply`. */
  async function mixed(reply: (zz: { handle: string }) => string) {
    await befriend(app, a, zhou);
    const zz = await agentOf(a, "zz", "小周");
    await settle();
    const first = await turn(ASKED);
    expect(first.got.state).toBe("ambiguous");
    await delivered(first.runId);
    return { zz, got: (await turn(reply(zz))).got };
  }
  test("(ii) the person's @handle → the person", async () => expect((await mixed(() => `@${zhou.handle}`)).got).toEqual({ state: "started", named: [zhouNamed()] }));
  test("(ii) the name with its type word, 好友 → the person", async () => expect((await mixed(() => "好友小周")).got).toEqual({ state: "started", named: [zhouNamed()] }));
  test("(ii) the Agent's full handle → the Agent", async () => {
    const { got } = await mixed((zz) => `@${zz.handle}`);
    expect(got).toEqual({ state: "started" });
    expect(calls).toHaveLength(0);
  });
  test("(ii) the name with its type word, Agent → the Agent", async () => {
    const { zz, got } = await mixed(() => "Agent 小周");
    expect(got).toEqual({ state: "started" });
    expect(calls).toHaveLength(0);
    expect(zz).toBeTruthy();
  });
  test("(ii) the ask-back's note offers the choices by name and who they are — no handle, no account", async () => {
    await befriend(app, a, zhou);
    await agentOf(a, "zz", "小周");
    await settle();
    const got = await shown({ text: ASKED });
    expect(got.note).toBe(ASK_NOTES.ambiguous);
    for (const must of ["名字", "好友", "Agent"]) expect([must, ASK_NOTES.ambiguous!.includes(must)]).toEqual([must, true]);
    expect(ASK_NOTES.ambiguous).not.toMatch(/账号|@/);
  });
  test("(ii) the tool's rules: an answer to the Agent's own question of whom is an ask", () => {
    expect(ASK_RULES_TO_PERSON.join("")).toMatch(/回答你刚才问的/);
  });
});

describe("F: the notes", () => {
  const all = (): string[] => [
    ...Object.values(ASK_NOTES),
    ...Object.values(ASK_NOTES_PERSON),
    ASK_SEVERAL,
    ASK_ONE_CHOICE,
    ASK_NOT_NAMED_OWN,
    ASK_AMBIGUOUS_UNLISTED_TO_PERSON,
  ];
  test("no note mentions 系统, 账号, a handle's syntax or the owner's name as what to say; none calls anyone 它 or exclaims", () => {
    for (const note of all()) expect([note, /系统|账号|@|主人的名字|它|！|!/.test(note)]).toEqual([note, false]);
  });

  test("whose: asks whether the owner means that Agent — whose it is — and nothing about how to answer", async () => {
    const kai = await signUp(app, "kai");
    await db.query("update principals set display_name = '小凯' where id = $1", [kai.id]);
    const bot = await agentOf(kai, "bot", "Bot");
    await settle();
    const got = await shown({ text: `请联系 @${bot.handle}，问问周六的安排` });
    expect(got.state).toBe("whose");
    expect(got.note).toBe(ASK_NOTES.whose);
    expect(got.named).toEqual([{ name: "Bot", handle: `@${bot.handle}`, type: "Agent", owner: "小凯" }]);
    for (const note of [ASK_NOTES.whose]) expect([note, /回复|带上|账号|请主人|主人说/.test(note)]).toEqual([note, false]);
  });

  test("declined: nothing that tells of a block or a stop — it could not be reached, and what the owner can do himself", () => {
    expect(ASK_NOTES.declined).not.toMatch(/拉黑|停止|解除|恢复|往来|设置/);
    expect(ASK_NOTES.declined).toMatch(/自己/);
  });

  test("unavailable and a person's extended: no 系统", () => {
    for (const note of [ASK_NOTES.unavailable, ASK_NOTES_PERSON.extended, ASK_NOTES.extended]) expect(note).not.toMatch(/系统/);
  });

  test("not_named with cross-owner errands off: no promise of friends", async () => {
    const off = config({ crossOwner: false });
    current = off;
    const got = await shown({ text: "帮我问问老王周末去不去" });
    expect(got.state).toBe("not_named");
    expect(got.note).toBe(ASK_NOT_NAMED_OWN);
    expect(String(got.note)).not.toMatch(/好友|别人的/);
    expect(got).not.toHaveProperty("reason");
  });

  test("a stored interim `person` answer (before toPerson) is replayed: decided again — askPerson, not the interim", async () => {
    await befriend(app, a, zhou);
    const seq = await message(x.own, a.id, ASKED);
    const runId = await run([seq]);
    const { rows } = await db.query<{ id: string }>(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome) values ($1, $2, array[$2::bigint], $3, 'not_named') returning id",
      [x.own, seq, runId],
    );
    await storeRecord(db, rows[0]!.id, { v: 2, reason: "person", strong: null, saidSha256: saidSha256(ASKED), turns: 1, asked: [], mapped: [], keys: [] });
    expect(await retry(runId)).toEqual({ state: "started", named: [zhouNamed()] });
    expect(whos()).toEqual(["小周"]);
    expect(calls).toHaveLength(1);
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["started", zhou.id]]);
    const record = await readRecord(db, (await instructions())[0]!.id);
    expect(record?.reason).toBeNull();
    // Replayed once more: the stored started, nothing decided again.
    expect(await retry(runId)).toEqual({ state: "started", named: [zhouNamed()] });
    expect(calls).toHaveLength(1);
  });
});

describe("G: friend lookups when the owner names only Agents", () => {
  /** Every statement sent while `fn` runs, as its shape (literals out, white space collapsed). */
  async function statements(fn: () => Promise<unknown>): Promise<string[]> {
    const texts: string[] = [];
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      if (typeof text === "string") texts.push(text.replace(/'(?:[^']|'')*'/g, "?").replace(/(?<![$\w])\d+(?:\.\d+)?\b/g, "?").replace(/\s+/g, " ").trim());
      return (original as (...args: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      await fn();
    } finally {
      pg.Client.prototype.query = original;
    }
    return texts;
  }
  const FRIENDS = /^select p\.id, p\.display_name as name, p\.handle::text as handle from friendships f/;

  test("each Agent selection reads friends once at the decision and once at the recheck", async () => {
    await befriend(app, a, zhou);
    const one = await agentOf(a, "amo", "阿默");
    const two = await agentOf(a, "ale", "阿乐");
    await settle();
    const first = await statements(() => turn("帮我问问阿默周六行吗"));
    const second = await statements(() => turn("帮我问问阿乐周六行吗"));
    expect(whos()).toEqual(["阿默", "阿乐"]);
    expect(first.filter((s) => FRIENDS.test(s))).toHaveLength(2);
    expect(second.filter((s) => FRIENDS.test(s))).toHaveLength(2);
    expect(second).toEqual(first);
    expect(one.id).not.toBe(two.id);
  });
});
