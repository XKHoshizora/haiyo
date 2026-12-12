import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { ASK_MATERIAL, ASK_NOTES, askAgentTool } from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { readRecord } from "../src/errands/askback.ts";
import { BUILT, type Built } from "../src/errands/built.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { errandsNotBuilt } from "../src/errands/seams.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands asked of a PERSON (user test 2026-12-04, errands/person.ts): where no Agent is read from the owner's typed words and those words
 * name the owner's current human friend (no block either way) by display name or `@handle`, the tool answers `person` — stored, no judge —
 * listing at most three of that friend's Agents the asking Agent could be sent to. An Agent read from the words still wins. Synthetic data.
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
// P7b: errands to a person are built and shipped (`BUILT.toPerson`); this file pins the INTERIM — the answer while they were not — which
// stays in the code for `built: { toPerson: false }`, passed explicitly here. The built answers: errands-a-ask-to-person.test.ts.
const INTERIM: Built = { ...BUILT, toPerson: false };
const tool = (c: Config = config()) => createAskTool({ db, judge, config: c, log, built: INTERIM });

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
  return { runId, got: await tool(c)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

const count = async (sql: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`)).rows[0]!.n;
const persons = () => lines.filter((l) => l.metric === "errand_ask_person");

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  lines.splice(0);
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  x = await agentOf(a, "xa", "小助");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

const ASKED = "帮我问问小周这周末要不要一起旅行";

describe("an errand asked of a person", () => {
  test("a stored answer names nobody once the owner may no longer ask, without erasing the decision", async () => {
    await befriend(app, a, zhou);
    const { runId, got } = await turn(ASKED);
    expect(got.state).toBe("person");
    const again = { runId, agentId: x.id, ownerId: a.id, conversationId: x.own };
    expect(await tool(config({ onlyOwners: [zhou.id] }))(again)).toEqual({ state: "not_named" });
    expect((await tool()(again)).state).toBe("person");
    expect(await count("errand_instructions")).toBe(1);
    expect(judge.calls.length).toBe(0);
  });

  test("a friend named by display name: person, no handle, no judge, stored as not_named with the record's reason; counted without text", async () => {
    await befriend(app, a, zhou);
    const { got } = await turn(ASKED);
    expect(got).toEqual({ state: "person", handles: [] });
    expect(judge.calls).toHaveLength(0);
    expect(await count("errands")).toBe(0);
    const row = (await db.query<{ id: string; outcome: string }>("select id, outcome from errand_instructions")).rows;
    expect(row.map((r) => r.outcome)).toEqual(["not_named"]);
    expect((await readRecord(db, row[0]!.id))?.reason).toBe("person");
    expect(persons()).toEqual([{ metric: "errand_ask_person", listed: 0 }]);
    expect(lines.filter((l) => l.metric === "errand_gate").map((l) => l.state)).toEqual(["person"]);
    expect(JSON.stringify(lines)).not.toContain("小周");
  });

  test("a friend named by @handle (a person with no Agent: the mention is the friend's): person", async () => {
    await befriend(app, a, zhou);
    expect((await turn(`帮我问问 @${zhou.handle} 这周末去不去`)).got).toEqual({ state: "person", handles: [] });
    expect(judge.calls).toHaveLength(0);
  });

  test("an unknown @mention beside the friend's name is still a veto: not_named", async () => {
    await befriend(app, a, zhou);
    expect((await turn("帮我问问小周和 @nobody 这周末去不去")).got.state).toBe("not_named");
  });

  test("a friend and the owner's own Agent with the same name: the Agent is read first (judged, started)", async () => {
    await befriend(app, a, zhou);
    await agentOf(a, "zz", "小周");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    expect((await turn(ASKED)).got).toEqual({ state: "started" });
    expect(judge.calls).toHaveLength(1);
    expect(persons()).toHaveLength(0);
  });

  test("a blocked friend (either way): not_named, as today", async () => {
    await befriend(app, a, zhou);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id]);
    expect((await turn(ASKED)).got.state).toBe("not_named");
    await db.query("delete from blocks");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, zhou.id]);
    expect((await turn(`${ASKED}吗`)).got.state).toBe("not_named");
    expect(persons()).toHaveLength(0);
  });

  test("a person who is not a friend: not_named", async () => {
    expect((await turn(ASKED)).got.state).toBe("not_named");
    expect(persons()).toHaveLength(0);
  });

  test("a friend with discoverable Agents: at most three handles listed, a hidden one never", async () => {
    await befriend(app, a, zhou);
    const made = [];
    for (const part of ["za", "zb", "zc", "zd"]) made.push(await agentOf(zhou, part, `周的助手${part}`));
    const hidden = await agentOf(zhou, "aa", "周的秘书");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [hidden.id]);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const { got } = await turn(ASKED);
    expect(got).toEqual({ state: "person", handles: made.slice(0, 3).map((m) => m.handle) });
    expect(persons()).toEqual([{ metric: "errand_ask_person", listed: 3 }]);
  });

  test("a friend whose only Agent is hidden: person, none listed", async () => {
    await befriend(app, a, zhou);
    const hidden = await agentOf(zhou, "zs", "周的秘书");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [hidden.id]);
    expect((await turn(ASKED)).got).toEqual({ state: "person", handles: [] });
  });

  test("cross-owner errands off: no friend looked up, not_named — by name and by @handle; a stored person replayed with the switch off since: not_named", async () => {
    await befriend(app, a, zhou);
    await agentOf(zhou, "za", "周的助手");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const off = config({ crossOwner: false });
    expect((await turn(ASKED, off)).got.state).toBe("not_named");
    expect((await turn(`帮我问问 @${zhou.handle} 去不去`, off)).got.state).toBe("not_named");
    expect(persons()).toHaveLength(0);
    const { runId, got } = await turn(`${ASKED}呀`);
    expect(got.state).toBe("person");
    const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
    const again = await run(seqs);
    expect((await tool(off)({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own })).state).toBe("not_named");
  });

  test("the stored outcome answers a retry: the same state and handles, one instruction, nothing judged", async () => {
    await befriend(app, a, zhou);
    const helper = await agentOf(zhou, "za", "周的助手");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const { runId, got } = await turn(ASKED);
    expect(got).toEqual({ state: "person", handles: [helper.handle] });
    const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [runId])).rows[0]!.s.map(Number);
    const again = await run(seqs);
    expect(await tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own })).toEqual({ state: "person", handles: [helper.handle] });
    expect(await count("errand_instructions")).toBe(1);
    expect(judge.calls).toHaveLength(0);
  });

  test("errands not allowed for the owner: not_named, nothing new read", async () => {
    await befriend(app, a, zhou);
    expect((await turn(ASKED, config({ onlyOwners: [zhou.id] }))).got.state).toBe("not_named");
    expect(persons()).toHaveLength(0);
  });

  test("what the model is shown: the material, the person note and the handles; the note never says the system did not recognise, never asks for an account", async () => {
    await befriend(app, a, zhou);
    const helper = await agentOf(zhou, "za", "周的助手");
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const seq = await message(x.own, a.id, ASKED);
    const runId = await run([seq]);
    const scope = { id: runId, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
    const shown = (await askAgentTool({ ...errandsNotBuilt, ask: tool() }, scope)).output;
    expect(shown).toEqual({ about: ASK_MATERIAL, state: "person", note: ASK_NOTES.person, handles: [helper.handle] });
    // Number-neutral (fix round 1): the accounts belong to the friend(s) mentioned, never to one 「这位」 friend; the owner is asked which one.
    for (const bad of ["没认出", "没能认出", "@账号", "账号是", "它", "这位", "！", "!"]) expect([bad, ASK_NOTES.person.includes(bad)]).toEqual([bad, false]);
    for (const must of ["好友", "不是 Agent", "还不能替主人联系一个人", "handles", "属于主人提到的好友", "想找哪一个", "写好", "自己发"]) expect([must, ASK_NOTES.person.includes(must)]).toEqual([must, true]);
  });
});
