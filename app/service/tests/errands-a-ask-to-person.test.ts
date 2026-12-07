import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { toolsPassage, ASK_RULES_TO_PERSON } from "../src/agents/runtime/prompt.ts";
import {
  ASK_AMBIGUOUS_UNLISTED_TO_PERSON,
  ASK_DESCRIPTION_TO_PERSON,
  ASK_MATERIAL,
  ASK_NOTES,
  ASK_NOTES_PERSON,
  ASK_NOTES_TO_PERSON,
  ASK_SEVERAL,
  askAgentTool,
  askSpec,
} from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import { errandsNotBuilt } from "../src/errands/seams.ts";
import type { Config } from "../src/config.ts";
import { type AskDeps, createAskTool } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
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
 * An errand to a person, P1 (docs/design/2026-12-04-errand-to-person.md, Revision 2, R2-4), against the test database with `BUILT.toPerson`
 * pinned (`pinToPerson`) and a fake `askPerson` (P2 builds the real one): the owner's current friends are candidates, each key judged; one
 * person → `askPerson`, with the right person; what it stores, replayed; `unreachable` stored; `redecided` as the Agent path. Synthetic data.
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

/** The fake `askPerson`: every call kept; `next` decides what it does (P2's shape: re-decide in its transaction, then store or not). */
const calls: PersonAsk[] = [];
let next: (t: Parameters<PersonAsk["redecide"]>[0], ask: PersonAsk) => Promise<PersonOutcome> = async () => ({ state: "unavailable" });
const fake: AskPerson = async (_deps: AskDeps, ask) => {
  calls.push(ask);
  return db.tx((t) => next(t, ask));
};
/** As P2 will: the decision made again; still this person → the instruction stored `outcome`. */
const storing =
  (outcome: "started" | "extended", before?: (t: Parameters<PersonAsk["redecide"]>[0]) => Promise<void>) =>
  async (t: Parameters<PersonAsk["redecide"]>[0], ask: PersonAsk): Promise<PersonOutcome> => {
    if (before) await before(t);
    const d = await ask.redecide(t);
    if (d.outcome !== "person" || d.id !== ask.personId) return { state: "unavailable", redecided: d };
    await storePersonInstruction(t, ask, { outcome, errandId: null, revision: outcome === "started" ? 0 : 1 });
    return { state: outcome };
  };
const tool = (c: Config = config()) => createAskTool({ db, judge, config: c, log, askPerson: fake });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };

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

/** The asking run's reply delivered (what lets the next turn answer an ask-back, A8). */
async function delivered(runId: string): Promise<void> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', $4::jsonb, $5)", [x.own, seq, x.id, JSON.stringify({ text: "问一下" }), runId]);
}

async function retry(runId: string) {
  const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
  const again = await run(seqs);
  return tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own });
}

const instructions = async () =>
  (await db.query<{ id: string; outcome: string; matched_id: string | null; call_seqs: string[] }>("select id, outcome, matched_id, call_seqs::text[] as call_seqs from errand_instructions order by created_at")).rows;
const zhouNamed = () => ({ name: "小周", handle: `@${zhou.handle}`, type: "好友" });

beforeEach(async () => {
  judge.calls.splice(0);
  judgeSays();
  lines.splice(0);
  calls.splice(0);
  next = storing("started");
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  x = await agentOf(a, "xa", "小助");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

const ASKED = "帮我问问小周这周末要不要一起旅行";

describe("a friend is a candidate (BUILT.toPerson pinned)", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("a friend by name: judged (who = the name), askPerson with the right person, stored as askAgent stores a selected Agent; counted without text", async () => {
    await befriend(app, a, zhou);
    const { runId, seq, got } = await turn(ASKED);
    expect(got).toEqual({ state: "started", named: [zhouNamed()] });
    expect(whos()).toEqual(["小周"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ ownerId: a.id, agentId: x.id, personId: zhou.id, ownConversationId: x.own, runId, maxSeq: seq, callSeqs: [seq] });
    const rows = await instructions();
    expect(rows.map((r) => [r.outcome, r.matched_id])).toEqual([["started", zhou.id]]);
    const record = await readRecord(db, rows[0]!.id);
    expect(record).toMatchObject({ reason: null, strong: null, turns: 1, asked: [{ id: zhou.id, keys: { name: "小周", handle: `@${zhou.handle}`, ownerName: null, ownerHandle: "" } }] });
    expect(record?.keys.map((k) => [k.kind, k.key, k.verdict, k.ids])).toEqual([["name", "小周", "pass", [zhou.id]]]);
    expect(lines).toContainEqual({ metric: "errand_to_person", state: "started" });
    expect(lines.filter((l) => l.metric === "errand_gate").map((l) => l.state)).toEqual(["started"]);
    expect(lines.filter((l) => l.metric === "errand_ask_person")).toEqual([]);
    expect(JSON.stringify(lines)).not.toMatch(/小周|周末|zhou/);
  });

  test("a stored started (or extended) to a person is replayed with who it went to: askPerson and the judge not asked again", async () => {
    await befriend(app, a, zhou);
    const { runId } = await turn(ASKED);
    expect(await retry(runId)).toEqual({ state: "started", named: [zhouNamed()] });
    expect(calls).toHaveLength(1);
    expect(judge.calls).toHaveLength(1);
    next = storing("extended");
    const second = await turn("再问问小周几点出发");
    expect(second.got).toEqual({ state: "extended", named: [zhouNamed()] });
    // (One life, §4: a person's `extended` is replayed with what became of its supplement, read now — this stub staged no row: unsent.)
    expect(await retry(second.runId)).toEqual({ state: "extended", named: [zhouNamed()], reason: "unsent" });
    expect(calls).toHaveLength(2);
  });

  test("the parked defect: a friend called 周末 inside 这周末 — judged, the judgement fails it, nothing asked (P1 fix round 1, B: the none path — not_named, was not_asked)", async () => {
    await db.query("update principals set display_name = '周末' where id = $1", [zhou.id]);
    await befriend(app, a, zhou);
    judgeSays(["周末"]);
    expect((await turn(ASKED)).got.state).toBe("not_named");
    expect(whos()).toEqual(["周末"]);
    expect(calls).toHaveLength(0);
  });

  test("a friend's @handle: a candidate, no veto — askPerson", async () => {
    await befriend(app, a, zhou);
    expect((await turn(`帮我问问 @${zhou.handle} 这周末去不去`)).got).toEqual({ state: "started", named: [zhouNamed()] });
    expect(whos()).toEqual([`@${zhou.handle}`]);
    expect(calls.map((c) => c.personId)).toEqual([zhou.id]);
  });

  test("a friend and the owner's Agent of one name: ambiguous many, the choices with name, handle and type; answered by the friend's @handle → askPerson", async () => {
    await befriend(app, a, zhou);
    const zz = await agentOf(a, "zz", "小周");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const first = await turn(ASKED);
    expect(first.got.state).toBe("ambiguous");
    expect(first.got.handles).toEqual([zz.handle]);
    expect(new Set((first.got as { named?: unknown[] }).named)).toEqual(new Set([zhouNamed(), { name: "小周", handle: `@${zz.handle}`, type: "Agent" }]));
    expect((first.got as { reason?: string }).reason).toBeUndefined();
    expect(calls).toHaveLength(0);
    // The ask-back's answer (A8, R-f): the friend's @handle chooses the person.
    await delivered(first.runId);
    const reply = await turn(`@${zhou.handle}`);
    expect(reply.got).toEqual({ state: "started", named: [zhouNamed()] });
    expect(calls.map((c) => [c.personId, [...c.callSeqs]])).toEqual([[zhou.id, [first.seq, reply.seq]]]);
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["ambiguous", null], ["started", zhou.id]]);
    // The ask-back's stored mapping carries the person, its keys as shown.
    const record = await readRecord(db, (await instructions())[0]!.id);
    expect(record?.asked.map((p) => p.id).sort()).toEqual([zhou.id, zz.id].sort());
  });

  test("two friends of one name: ambiguous many, both people among the choices, replayed with them", async () => {
    const zhou2 = await signUp(app, "zhou2");
    await db.query("update principals set display_name = '小周' where id = $1", [zhou2.id]);
    await befriend(app, a, zhou);
    await befriend(app, a, zhou2);
    const { runId, got } = await turn(ASKED);
    expect(got.state).toBe("ambiguous");
    expect(got.handles).toEqual([]);
    const named = (got as { named?: unknown[] }).named;
    expect(new Set(named)).toEqual(new Set([zhouNamed(), { name: "小周", handle: `@${zhou2.handle}`, type: "好友" }]));
    expect(await retry(runId)).toEqual(got);
  });

  test("two people by two keys: ambiguous several, nothing sent; stored with the reason several", async () => {
    const li = await signUp(app, "lili");
    await db.query("update principals set display_name = '小李' where id = $1", [li.id]);
    await befriend(app, a, zhou);
    await befriend(app, a, li);
    const { runId, got } = await turn("问问小周和小李这周末去不去");
    expect(got).toEqual({ state: "ambiguous", handles: [], named: [zhouNamed(), { name: "小李", handle: `@${li.handle}`, type: "好友" }], reason: "several" });
    expect(calls).toHaveLength(0);
    expect((await readRecord(db, (await instructions())[0]!.id))?.reason).toBe("several");
    // Replayed as such: the Agent is told again that it is one at a time.
    expect(await retry(runId)).toEqual(got);
  });

  test("a blocked friend (either way) is a candidate — askPerson answers its lost way (unreachable, named); a former friend is none: not_named, nothing judged (P2 fix round 1, C; was not_named for a block)", async () => {
    await befriend(app, a, zhou);
    // (The fake stands for P2's askPerson: a block either way makes `personReach` unreachable.)
    next = async () => ({ state: "unreachable" });
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id]);
    expect((await turn(ASKED)).got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    await db.query("delete from blocks");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, zhou.id]);
    expect((await turn(`${ASKED}吗`)).got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect(calls.map((c) => c.personId)).toEqual([zhou.id, zhou.id]);
    await db.query("delete from blocks");
    await db.query("delete from friendships");
    judge.calls.splice(0);
    expect((await turn(`${ASKED}呀`)).got.state).toBe("not_named");
    expect(judge.calls).toHaveLength(0);
    expect(calls).toHaveLength(2);
  });

  test("cross-owner errands off: no friend is a candidate — not_named, nothing judged, no interim", async () => {
    await befriend(app, a, zhou);
    const off = config({ crossOwner: false });
    // (P1 fix round 1, F: told `own_only` — its note promises no friend; the reason is never shown.)
    expect((await turn(ASKED, off)).got).toEqual({ state: "not_named", reason: "own_only" });
    expect((await turn(`帮我问问 @${zhou.handle} 去不去`, off)).got).toEqual({ state: "not_named", reason: "own_only" });
    expect(judge.calls).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  test("unreachable: stored (a not_named row whose record says unreachable, matched_id the person), answered with who; replayed", async () => {
    await befriend(app, a, zhou);
    next = async () => ({ state: "unreachable" });
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    const rows = await instructions();
    expect(rows.map((r) => [r.outcome, r.matched_id])).toEqual([["not_named", zhou.id]]);
    expect((await readRecord(db, rows[0]!.id))?.reason).toBe("unreachable");
    expect(await retry(runId)).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect(calls).toHaveLength(1);
    expect(lines).toContainEqual({ metric: "errand_to_person", state: "unreachable" });
  });

  test("unavailable: not stored — a 重试 asks again", async () => {
    await befriend(app, a, zhou);
    next = async () => ({ state: "unavailable" });
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "unavailable" });
    expect(await instructions()).toEqual([]);
    next = storing("started");
    expect(await retry(runId)).toEqual({ state: "started", named: [zhouNamed()] });
    expect(calls).toHaveLength(2);
  });

  test("redecided: the friendship gone in askPerson's transaction → not_named (P2 fix round 1, A: never re-selected — the neutral answer, stored as an unreachable ask)", async () => {
    await befriend(app, a, zhou);
    next = storing("started", async (t) => void (await t.query("delete from friendships")));
    expect((await turn(ASKED)).got).toEqual({ state: "not_named" });
    expect(calls).toHaveLength(1);
    expect((await instructions()).map((r) => r.outcome)).toEqual(["not_named"]);
  });

  test("redecided: a same-named Agent appeared meanwhile → not back through selection: unreachable, P named (P2 fix round 1, A; was ambiguous with both choices)", async () => {
    await befriend(app, a, zhou);
    next = storing("started", async () => {
      await agentOf(a, "zz", "小周");
    });
    const { got } = await turn(ASKED);
    expect(got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect(calls).toHaveLength(1);
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["not_named", zhou.id]]);
  });
});

describe("what the model is shown (BUILT.toPerson pinned)", () => {
  async function shownFor(text: string): Promise<Record<string, unknown>> {
    const seq = await message(x.own, a.id, text);
    const runId = await run([seq]);
    const scope = { id: runId, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
    return (await askAgentTool({ ...errandsNotBuilt, ask: tool() }, scope)).output as Record<string, unknown>;
  }
  const banned = /它|！|!|规则|首次联系|资格|设置|flag|eligib|first contact/i;

  test("the description and the rules say another Agent or one of the owner's friends", () => {
    expect(askSpec.description).toBe(ASK_DESCRIPTION_TO_PERSON);
    expect(toolsPassage("own", undefined, true)).toContain(ASK_RULES_TO_PERSON[0]);
    for (const text of [askSpec.description, ASK_RULES_TO_PERSON[0]]) for (const must of ["另一个 Agent", "好友", "一个人"]) expect([must, text.includes(must)]).toEqual([must, true]);
  });

  test("a person started: the person's note and who — named, no handles", async () => {
    await befriend(app, a, zhou);
    expect(await shownFor(ASKED)).toEqual({ about: ASK_MATERIAL, state: "started", note: ASK_NOTES_PERSON.started, named: [zhouNamed()] });
  });

  test("unreachable: the neutral note, who it was", async () => {
    await befriend(app, a, zhou);
    next = async () => ({ state: "unreachable" });
    expect(await shownFor(ASKED)).toEqual({ about: ASK_MATERIAL, state: "unreachable", note: ASK_NOTES.unreachable, named: [zhouNamed()] });
  });

  test("several: one at a time, the choices named; never the reason itself", async () => {
    const li = await signUp(app, "lili");
    await db.query("update principals set display_name = '小李' where id = $1", [li.id]);
    await befriend(app, a, zhou);
    await befriend(app, a, li);
    expect(await shownFor("问问小周和小李这周末去不去")).toEqual({
      about: ASK_MATERIAL,
      state: "ambiguous",
      note: ASK_SEVERAL,
      named: [zhouNamed(), { name: "小李", handle: `@${li.handle}`, type: "好友" }],
    });
  });

  test("two friends of one name: the built ambiguous note, the people named (no handles: they are no Agents)", async () => {
    const zhou2 = await signUp(app, "zhou2");
    await db.query("update principals set display_name = '小周' where id = $1", [zhou2.id]);
    await befriend(app, a, zhou);
    await befriend(app, a, zhou2);
    const shown = await shownFor(ASKED);
    expect(shown.note).toBe(ASK_NOTES_TO_PERSON.ambiguous);
    expect(shown.handles).toBeUndefined();
    expect((shown.named as unknown[]).length).toBe(2);
  });

  test("not_named once built: the Agent says it can reach friends and Agents, and asks who is meant", async () => {
    expect((await shownFor("帮我问问老王周末去不去")).note).toBe(ASK_NOTES_TO_PERSON.not_named);
    for (const must of ["好友", "Agent", "问主人指的是谁"]) expect([must, ASK_NOTES_TO_PERSON.not_named!.includes(must)]).toEqual([must, true]);
  });

  test("every new note: no rule named, no 「它」, no exclamation mark; each tells the owner a next step", () => {
    const notes = [...Object.values(ASK_NOTES_TO_PERSON), ...Object.values(ASK_NOTES_PERSON), ASK_SEVERAL, ASK_NOTES.unreachable, ASK_AMBIGUOUS_UNLISTED_TO_PERSON, ASK_DESCRIPTION_TO_PERSON, ...ASK_RULES_TO_PERSON];
    for (const note of notes) expect([note, banned.test(note!)]).toEqual([note, false]);
    for (const note of [ASK_SEVERAL, ASK_NOTES.unreachable, ...Object.values(ASK_NOTES_PERSON)]) expect([note, note.includes("用你自己的话")]).toEqual([note, true]);
  });
});

describe("an ask that names only Agents is decided as before", () => {
  test("an Agent named, a friend not: one judgement (the Agent's), askAgent, askPerson never", async () => {
    await befriend(app, a, zhou);
    await agentOf(a, "amo", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    expect((await turn("帮我问问阿默周六行吗")).got).toEqual({ state: "started" });
    expect(whos()).toEqual(["阿默"]);
    // J3b: one key judged — no others.
    expect(JSON.parse(judge.calls[0]!.state)).toEqual({ said: "帮我问问阿默周六行吗", who: "阿默", others: [] });
    expect(calls).toHaveLength(0);
  });

  test("J3b: a friend's name and an Agent's in one turn — each judgement sees the other as typed, in order; nothing of who either is", async () => {
    await befriend(app, a, zhou);
    await agentOf(a, "amo", "阿默");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    judgeSays(["小周"]);
    const said = "帮我问问阿默，小周周六来不来";
    await turn(said);
    expect(judge.calls.map((c) => JSON.parse(c.state))).toEqual([
      { said, who: "阿默", others: ["小周"] },
      { said, who: "小周", others: ["阿默"] },
    ]);
    // No handle, no type word (好友), no id.
    for (const c of judge.calls) {
      expect(c.state).not.toContain(zhou.handle);
      expect(c.state).not.toContain("好友");
      expect(c.state).not.toContain(zhou.id);
    }
  });

  test("an Agent of the friend by its full handle: the friend's @handle inside it is no key — one judgement", async () => {
    await befriend(app, a, zhou);
    const za = await agentOf(zhou, "za", "周的助手");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await turn(`帮我问问 @${za.handle} 周六行吗`);
    expect(whos()).toEqual([`@${za.handle}`]);
    expect(calls).toHaveLength(0);
  });
});
