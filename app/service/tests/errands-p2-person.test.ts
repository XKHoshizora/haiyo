import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ASK_NOTES_PERSON, askAgentTool } from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import type { Tx } from "../src/db.ts";
import { askAgent, createAskTool } from "../src/errands/ask.ts";
import { BUILT } from "../src/errands/basis.ts";
import { deliver, errandWireOf, storeAskNames } from "../src/errands/deliver.ts";
import { continuationOf } from "../src/errands/extension.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { acceptOpening, postOpening, recordAccepted, withdraw, type OpeningDeps, type PostDeps } from "../src/errands/opening.ts";
import { personReach } from "../src/errands/person-reach.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { addDelivery, cardVersion, isHalted, oweFinal, readErrand } from "../src/errands/store.ts";
import { askPerson, type PersonAsk } from "../src/errands/to-person.ts";
import { errandsNotBuilt } from "../src/errands/seams.ts";
import { setBar } from "../src/social/agent-contacts.ts";
import { blockPrincipal } from "../src/social/blocks.ts";
import { unfriend } from "../src/social/friends.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pinToPerson, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

pinToPerson();

/**
 * An errand to a person, P2 (docs/design/2026-12-04-errand-to-person.md, Revision 2; build notes N1–N4, N9, N11–N13), against the test
 * database with `BUILT.toPerson` pinned: the real `askPerson` (started, extended, busy, unreachable for every reach reason, the day's
 * numbers, the hold, 撤回 and 立即发送), the opening's post to a person (S made or reused, the tag, nothing queued, no contact row), the endings
 * from outside, and the wire (A's card, sync's fields on S; an Agent's errand byte for byte as before). Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, revealsAt: 0.5, ...errands },
});
const T0 = Date.parse("2026-12-05T03:00:00.000Z");
let clockMs = T0;
let after: Array<Parameters<AfterCommit>> = [];
let started: string[] = [];
const postDeps = (c: Config = config()): PostDeps => ({
  db,
  config: c,
  log,
  now: () => clockMs,
  conversations: app.deps.conversations,
  social: app.deps.social,
  afterCommit: (...args) => void after.push(args),
});
const tool = (c: Config = config()) => createAskTool({ db, judge, config: c, log, askPerson, started: (id) => void started.push(id) });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string; handle: string };

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string; handle: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  await db.query("update principals set name_changed_at = now() - interval '30 days' where id = $1", [created.id]);
  return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
}

async function message(conversation: string, sender: string, text: string): Promise<{ seq: number; id: string }> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb) returning id::text", [
    conversation,
    seq,
    sender,
    JSON.stringify({ text }),
  ]);
  return { seq, id: rows[0]!.id };
}

async function run(agent: { id: string; own: string }, seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [agent.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [agent.own, agent.id, a.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

async function turn(text: string, o: { c?: Config; agent?: { id: string; own: string } } = {}) {
  const agent = o.agent ?? x;
  const { seq } = await message(agent.own, a.id, text);
  const runId = await run(agent, [seq]);
  return { runId, seq, got: await tool(o.c)({ runId, agentId: agent.id, ownerId: a.id, conversationId: agent.own }) };
}

/** `askPerson` called straight (the tool's decision taken as made: P), for what only it decides — the reach, the day's numbers. */
async function direct(c: Config = config(), agent: { id: string; own: string } = x) {
  const { seq } = await message(agent.own, a.id, "帮我问问小周周末去不去");
  const runId = await run(agent, [seq]);
  const ask: PersonAsk = {
    ownerId: a.id,
    agentId: agent.id,
    personId: zhou.id,
    ownConversationId: agent.own,
    runId,
    maxSeq: seq,
    callSeqs: [seq],
    redecide: async () => ({ outcome: "person", id: zhou.id }),
    record: { v: 2, reason: null, strong: null, saidSha256: "0".repeat(64), turns: 1, asked: [], mapped: [], keys: [] },
  };
  return askPerson({ db, config: c, log, started: (id) => void started.push(id) }, ask);
}

/** A person errand of `agent` (default X) toward 小周, written straight: `state`, with S (P–X, `ensureSocial`) when open or done. */
async function personErrand(o: { state?: "drafting" | "holding" | "open" | "done" | "ended"; agent?: { id: string; own: string }; openedAt?: boolean } = {}): Promise<{ id: string; s: string | null }> {
  const state = o.state ?? "drafting";
  const agent = o.agent ?? x;
  const opened = o.openedAt ?? (state === "open" || state === "done");
  const s = opened ? await db.tx(async (t) => (await ensureSocial(t, zhou.id, agent.id)).conversationId) : null;
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, end_reason, opened_at, target_kind)
     values ($1, $2, $3, $3, $4, $5, true, $6, case when $6 = 'ended' then 'cancelled' end, case when $5::uuid is not null then now() end, 'person') returning id`,
    [a.id, agent.id, zhou.id, agent.own, s, state],
  );
  await storeAskNames(db, rows[0]!.id);
  return { id: rows[0]!.id, s };
}

/** A held opening to 小周 (due at T0 + 10 s), its basis recorded, A's card delivered. */
async function holding(): Promise<string> {
  const { id } = await personErrand({ state: "holding" });
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0 + 10_000)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log }, id);
  return id;
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandRow = async (id: string) =>
  (await db.query("select state, end_reason, end_cause, end_side, target_kind, target_id, target_owner_id, conversation_id, strong, initiator_turns, next_side from errands where id = $1", [id])).rows[0];
const instructions = async () =>
  (await db.query<{ outcome: string; matched_id: string | null; errand_id: string | null; revision: number | null }>("select outcome, matched_id, errand_id, revision from errand_instructions order by created_at")).rows;
const contactsDump = async () => JSON.stringify((await db.query("select * from agent_contacts order by agent_id, subject_id")).rows);
const zhouNamed = () => ({ name: "小周", handle: `@${zhou.handle}`, type: "好友" });
const OPENING = "小周你好，我主人想约你周末一起去爬山。";
const ASKED = "帮我问问小周这周末要不要一起去爬山";

beforeEach(async () => {
  lines.splice(0);
  after = [];
  started = [];
  clockMs = T0;
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  a = await signUp(app, "alice");
  zhou = await signUp(app, "zhou");
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  x = await agentOf(a, "xa", "小助");
  await befriend(app, a, zhou);
});
afterEach(async () => {
  await closeAllSockets();
});

describe("askPerson (the real one behind P1's seam)", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("started: a person errand (target_kind person, target_id = target_owner_id = P, strong), drafting, the opening owed, the instruction, A's card; no S, no contact row; the notes pass told after commit", async () => {
    const { got } = await turn(ASKED);
    expect(got).toEqual({ state: "started", named: [zhouNamed()] });
    const { rows } = await db.query<{ id: string }>("select id from errands");
    expect(rows).toHaveLength(1);
    const id = rows[0]!.id;
    expect(await errandRow(id)).toMatchObject({ state: "drafting", target_kind: "person", target_id: zhou.id, target_owner_id: zhou.id, conversation_id: null, strong: true });
    expect((await readErrand(db, id))?.targetKind).toBe("person");
    expect((await db.query("select side, kind, revision from errand_owed where errand_id = $1", [id])).rows).toEqual([{ side: "initiator", kind: "opening", revision: 0 }]);
    expect(await instructions()).toEqual([{ outcome: "started", matched_id: zhou.id, errand_id: id, revision: 0 }]);
    expect((await db.query("select owner_id, agent_id, kind from errand_deliveries where errand_id = $1", [id])).rows).toEqual([{ owner_id: a.id, agent_id: x.id, kind: "card" }]);
    expect((await db.query("select owner_name, target_owner_name, initiator_name, target_name from errands where id = $1", [id])).rows[0]).toEqual({
      owner_name: "阿丽",
      target_owner_name: "小周",
      initiator_name: "小助",
      target_name: "小周",
    });
    expect(started).toEqual([id]);
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("social_pairs")).toBe(0);
    expect(lines).toContainEqual({ metric: "errand_to_person", state: "started" });
    expect(JSON.stringify(lines)).not.toMatch(/小周|爬山|zhou|阿丽/);
  });

  test("another copy stored a success to a different friend after selection: the answer names only the friend it went to", async () => {
    const other = await signUp(app, "p2other");
    await befriend(app, a, other);
    const { seq } = await message(x.own, a.id, ASKED);
    const runId = await run(x, [seq]);
    const ticket = { runId, agentId: x.id, ownerId: a.id, conversationId: x.own };
    const raced = createAskTool({
      db,
      config: config(),
      judge,
      log,
      askPerson: async (deps, ask) => {
        expect(ask.personId === zhou.id).toBe(true);
        const won = await askPerson(deps, { ...ask, personId: other.id, redecide: async () => ({ outcome: "person", id: other.id }) });
        expect(won.state).toBe("started");
        return askPerson(deps, ask);
      },
    });
    const answer = await raced(ticket);
    const replay = await tool()(ticket);
    expect(answer.state).toBe("started");
    expect(JSON.stringify(answer) === JSON.stringify(replay)).toBe(true);
    expect(await count("errands where target_id = $1", [other.id])).toBe(1);
    expect(await count("errands")).toBe(1);
  });

  test("a copy asking a person answers the Agent instruction that won just as a retry does", async () => {
    const y = await agentOf(a, "winner", "Y");
    const { seq } = await message(x.own, a.id, ASKED);
    const runId = await run(x, [seq]);
    const ticket = { runId, agentId: x.id, ownerId: a.id, conversationId: x.own };
    const raced = createAskTool({
      db,
      config: config(),
      judge,
      log,
      askPerson: async (deps, ask) => {
        const won = await askAgent(deps, { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId, maxSeq: seq, callSeqs: [seq], strong: true });
        expect(won.state).toBe("started");
        return askPerson(deps, ask);
      },
    });
    expect(await raced(ticket)).toEqual({ state: "started" });
    expect(await tool()(ticket)).toEqual({ state: "started" });
    expect(await count("errands where target_id = $1", [y.id])).toBe(1);
    expect(await count("errands")).toBe(1);
  });

  test("a retry answers the stored started: no second errand, askPerson's transaction finds the instruction", async () => {
    const first = await turn(ASKED);
    const seqs = (await db.query<{ s: string[] }>("select call_seqs::text[] as s from agent_runs where id = $1", [first.runId])).rows[0]!.s.map(Number);
    const again = await run(x, seqs);
    expect(await tool()({ runId: again, agentId: x.id, ownerId: a.id, conversationId: x.own })).toEqual({ state: "started", named: [zhouNamed()] });
    expect(await count("errands")).toBe(1);
    expect(started).toHaveLength(1);
  });

  test("extended: X's open person errand to P — the extension staged at R + 1, the instruction extended at R + 1; no new errand", async () => {
    const open = await personErrand({ state: "open" });
    const { got } = await turn("再问问小周几点出发");
    // (One life, §4: with what is true of the supplement now — this turn staged it.)
    expect(got).toEqual({ state: "extended", named: [zhouNamed()], reason: "staged" });
    expect(await count("errands")).toBe(1);
    expect((await db.query("select errand_id, revision from errand_extensions")).rows).toEqual([{ errand_id: open.id, revision: 1 }]);
    expect(await instructions()).toEqual([{ outcome: "extended", matched_id: zhou.id, errand_id: open.id, revision: 1 }]);
    expect(started).toEqual([open.id]);
  });

  test("X's own person errand before its post (drafting, holding): held (P named), nothing stored (重试 extends it once open)", async () => {
    await personErrand({ state: "holding" });
    // (Task R2 D: `held`, not `unavailable` — the message is on the card and goes out by itself; the note says so.)
    // (One life, §4: the opening's text on the card — `holding` — is a preview.)
    expect((await turn(ASKED)).got).toEqual({ state: "held", named: [zhouNamed()], reason: "preview" });
    expect(await instructions()).toEqual([]);
    expect(await count("errands")).toBe(1);
  });

  test("busy: another of A's Agents is asking P — answered with both named, nothing written or stored; the Agent is told it can add there", async () => {
    const other = await agentOf(a, "xb", "小帮");
    await personErrand({ state: "open", agent: other });
    const { got, runId, seq } = await turn(ASKED);
    expect(got).toEqual({ state: "busy", named: [zhouNamed(), { name: "小帮", handle: `@${other.handle}`, type: "Agent" }] });
    expect(await instructions()).toEqual([]);
    expect(await count("errands")).toBe(1);
    // What the model is shown: the busy note for a person.
    const again = await run(x, [seq]);
    void runId;
    const scope = { id: again, agentId: x.id, ownerId: a.id, conversationId: x.own, roundsWithResults: 0 } as unknown as RunScope;
    const shown = (await askAgentTool({ ...errandsNotBuilt, ask: tool() }, scope)).output as Record<string, unknown>;
    expect(shown).toMatchObject({ state: "busy", note: ASK_NOTES_PERSON.busy });
    expect(/它|！|!|系统|账号|@/.test(ASK_NOTES_PERSON.busy)).toBe(false);
    expect(ASK_NOTES_PERSON.busy).toContain("用你自己的话");
  });

  test.each([
    ["the friendship removed", async () => void (await db.query("delete from friendships"))],
    ["A blocks P", async () => void (await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [a.id, zhou.id]))],
    ["P blocks A", async () => void (await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id]))],
    ["P blocks X", async () => void (await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]))],
    ["P's bar on A (停止往来)", async () => void (await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [zhou.id, a.id]))],
  ])("unreachable — %s: the same neutral answer, nothing written (no errand, no instruction, no contact row)", async (_name, cut) => {
    await cut();
    expect(await personReach(db, { ownerId: a.id, agentId: x.id, personId: zhou.id })).toBe("unreachable");
    expect(await direct()).toEqual({ state: "unreachable" });
    expect(await count("errands")).toBe(0);
    expect(await instructions()).toEqual([]);
    expect(await count("agent_contacts")).toBe(0);
  });

  test("P blocks X through the tool: unreachable, stored as P1 stores it (a not_named row whose matched_id is P)", async () => {
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]);
    expect((await turn(ASKED)).got).toEqual({ state: "unreachable", named: [zhouNamed()] });
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["not_named", zhou.id]]);
  });

  test("the day's numbers, P the target owner: one toward P opened today → limit (stored), A's total too", async () => {
    await personErrand({ state: "ended", openedAt: true, agent: await agentOf(a, "xc", "小三") });
    expect(await direct(config({ threadsPerTargetOwnerDay: 1 }))).toEqual({ state: "limit" });
    expect(await count("errands where state = 'drafting'")).toBe(0);
    expect(await direct(config({ threadsPerDay: 1 }))).toEqual({ state: "limit" });
    expect((await turn(ASKED, { c: config({ threadsPerTargetOwnerDay: 1 }) })).got).toEqual({ state: "limit" });
    expect((await instructions()).map((r) => [r.outcome, r.matched_id])).toEqual([["limit", zhou.id]]);
    // Below the numbers: started.
    expect((await direct(config({ threadsPerTargetOwnerDay: 2 }))).state).toBe("started");
  });

  test("the hold: the accepted opening of a person errand is held 10 s (P is not A); 撤回 in the window leaves nothing of P's side", async () => {
    const { got } = await turn(ASKED);
    expect(got.state).toBe("started");
    const id = (await db.query<{ id: string }>("select id from errands")).rows[0]!.id;
    await db.query("update errands set notes_revision = 0 where id = $1", [id]);
    await deliver({ db, log }, id);
    await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
    const runId = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
        [x.own, x.id, a.id, id],
      )
    ).rows[0]!.id;
    judge.answer((_s, questions) => Object.fromEntries(questions.map((q) => [q.key, 0.1])));
    const held: Array<[string, Date]> = [];
    const deps: OpeningDeps = { db, judge, config: config(), log, now: () => T0, afterCommit: (...args) => void after.push(args), held: (e, at) => void held.push([e, at]) };
    expect(await acceptOpening(deps, runId, OPENING)).toBe("held");
    expect(held).toEqual([[id, new Date(T0 + 10_000)]]);
    expect(await withdraw(postDeps(), id, zhou.id)).toBe("not_found");
    expect(await withdraw(postDeps(), id, a.id)).toBe("withdrawn");
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "withdrawn", conversation_id: null });
    expect(await count("social_pairs")).toBe(0);
    expect(await count("agent_contacts")).toBe(0);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("not_holding");
  });

  test("立即发送: A's press on the held card posts before the window ends; P's press does nothing", async () => {
    const id = await holding();
    clockMs = T0 + 2_000;
    const version = await cardVersion(db, id);
    expect(await postOpening(postDeps(), id, { by: zhou.id, version })).toBe("not_holding");
    expect(await postOpening(postDeps(), id, { by: a.id, version })).toBe("posted");
    expect((await errandRow(id))?.state).toBe("open");
  });
});

describe("the opening's post to a person", () => {
  test("S made (P and X speakers, A an observer; social_opened first), the opening X's message tagged errand_reply_of and errand { id }; nothing queued, no received card, no contact row, P has no Agent", async () => {
    const id = await holding();
    expect(await count("agents a join principals p on p.id = a.principal_id where p.owner_id = $1", [zhou.id])).toBe(0);
    clockMs = T0 + 9_900;
    expect(await postOpening(postDeps(), id)).toBe("early");
    expect(await count("social_pairs")).toBe(0);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("posted");
    const row = await errandRow(id);
    // (One life, §3: the opening counts nothing — `touchPerson`.)
    expect(row).toMatchObject({ state: "open", initiator_turns: 0, next_side: "target" });
    const s = row.conversation_id as string;
    expect((await db.query("select principal_id, role from memberships where conversation_id = $1 order by role, principal_id", [s])).rows).toEqual(
      [
        { principal_id: a.id, role: "observer" },
        ...[x.id, zhou.id].sort().map((p) => ({ principal_id: p, role: "speaker" })),
      ],
    );
    const msgs = (await db.query<{ id: string; kind: string; sender_id: string; body: Record<string, unknown>; client_txn: string | null; errand_reply_of: string | null }>(
      "select id::text, kind, sender_id, body, client_txn, errand_reply_of from messages where conversation_id = $1 order by seq",
      [s],
    )).rows;
    expect(msgs.map((m) => [m.kind, m.body.event ?? m.body.text])).toEqual([
      ["system", "social_opened"],
      ["text", OPENING],
    ]);
    expect(msgs[1]).toMatchObject({ sender_id: x.id, client_txn: `errand:${id}:opening`, errand_reply_of: id, body: { text: OPENING, errand: { id } } });
    expect(msgs[0]!.errand_reply_of).toBeNull();
    expect(await count("agent_runs where errand_id = $1", [id])).toBe(0);
    expect((await db.query("select kind from errand_deliveries where errand_id = $1 order by kind", [id])).rows).toEqual([{ kind: "card" }]);
    expect(await count("agent_contacts")).toBe(0);
    expect(after).toHaveLength(1);
    expect(after[0]![1]).toEqual({ queued: null });
    expect(await postOpening(postDeps(), id)).toBe("not_holding");
  });

  test("S reused: P and X had S already (an earlier thread) — the opening appended to it, no second social_opened", async () => {
    const earlier = await personErrand({ state: "ended", openedAt: true });
    await db.query("update errands set state = 'ended' where id = $1", [earlier.id]);
    const id = await holding();
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("posted");
    expect((await errandRow(id))?.conversation_id).toBe(earlier.s);
    expect(await count("social_pairs")).toBe(1);
    expect(await count("messages where conversation_id = $1 and kind = 'system'", [earlier.s])).toBe(1);
    expect(await count("messages where conversation_id = $1 and errand_reply_of = $2", [earlier.s, id])).toBe(1);
  });

  test("P with a requested and an ended contact row toward X's side: both left exactly as they were, before and after", async () => {
    const pa = await agentOf(zhou, "pa", "周的助手");
    await db.query(
      `insert into agent_contacts (agent_id, subject_id, person_id, state, until) values ($1, $2, $3, 'requested', now() + interval '1 day')`,
      [x.id, zhou.id, zhou.id],
    );
    await db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason) values ($1, $2, $3, 'ended', 'declined')`, [x.id, pa.id, zhou.id]);
    const before = await contactsDump();
    const id = await holding();
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("posted");
    expect(await contactsDump()).toBe(before);
  });

  test("the way lost during the hold (P blocks X): nothing posted — ended unavailable, cause unreachable, A's line 「联系不上」; no S", async () => {
    const id = await holding();
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("unavailable");
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target", conversation_id: null });
    expect((await db.query("select owner_id, kind, code from errand_deliveries where errand_id = $1 and kind = 'line'", [id])).rows).toEqual([{ owner_id: a.id, kind: "line", code: "unreachable" }]);
    expect(await count("social_pairs")).toBe(0);
    // No target obligation of any kind is ever written for a person.
    expect(await count("errand_owed where errand_id = $1 and side = 'target'", [id])).toBe(0);
  });

  test("a person owes nothing: a target final asked for is not written (on a final-eligible row: ended, with an end_seq)", async () => {
    // P2 fix round 1, E (review 16): the row is one an Agent's target final WOULD be written for — ended, its endpoint frozen — so that
    // removing the person guard fails this test. The control: the same row with its target an Agent owes it.
    const open = await personErrand({ state: "open" });
    await db.query("update errands set state = 'ended', end_reason = 'unavailable', end_cause = 'unreachable', end_side = 'target', ended_at = now(), end_seq = 1 where id = $1", [open.id]);
    expect(await db.tx((t: Tx) => oweFinal(t, open.id, "target"))).toBe(false);
    expect(await count("errand_owed where errand_id = $1 and side = 'target'", [open.id])).toBe(0);
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const control = await seedErrand(app, { a, b, state: "open" });
    await db.query("update errands set state = 'ended', end_reason = 'unavailable', end_side = 'target', ended_at = now(), end_seq = 1 where id = $1", [control.errand.id]);
    expect(await db.tx((t: Tx) => oweFinal(t, control.errand.id, "target"))).toBe(true);
  });
});

describe("endings from outside: A's live person errand to P ends at once, in the change's transaction", () => {
  const cases: Array<[string, (t: Tx) => Promise<{ errands?: string[] }>]> = [
    ["A unfriends P", async (t) => {
      const r = await unfriend(t, a.id, zhou.id);
      return r.ok ? r.ended : {};
    }],
    ["P unfriends A", async (t) => {
      const r = await unfriend(t, zhou.id, a.id);
      return r.ok ? r.ended : {};
    }],
    ["A blocks P", async (t) => (await blockPrincipal(t, a.id, zhou.id)).ended],
    ["P blocks A", async (t) => (await blockPrincipal(t, zhou.id, a.id)).ended],
    ["P blocks X", async (t) => (await blockPrincipal(t, zhou.id, x.id)).ended],
    ["P stops A (a bar)", async (t) => setBar(t, zhou.id, a.id, "stop")],
    ["A stops P (a bar)", async (t) => setBar(t, a.id, zhou.id, "stop")],
  ];
  test.each(cases)("%s → ended unavailable, cause unreachable, side target; A's line unreachable; returned for AfterCommit", async (_name, change) => {
    const open = await personErrand({ state: "open" });
    const drafting = await personErrand({ state: "drafting", agent: await agentOf(a, "xd", "小四") }).catch(() => null);
    // (086: one live person errand per owner and person — the second insert is refused, as it must be.)
    expect(drafting).toBeNull();
    const ended = await db.tx((t) => change(t));
    expect(ended.errands).toContain(open.id);
    // (One life, §1: the change holds no S row — the open card is halted in its transaction and closed by the caller's AfterCommit,
    // deferred.ts `endDeferred`, made here as the app's AfterCommit makes it.)
    expect(await isHalted(db, open.id)).toBe(true);
    await endDeferred({ db, built: BUILT }, open.id);
    expect(await errandRow(open.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line'", [open.id])).rows).toEqual([{ owner_id: a.id, code: "unreachable" }]);
    expect(await count("errand_owed where errand_id = $1", [open.id])).toBe(0);
  });

  test("a change between others leaves it open; a block A sets on a stranger does not touch it", async () => {
    const open = await personErrand({ state: "open" });
    const stranger = await signUp(app, "stranger");
    await db.tx((t) => blockPrincipal(t, a.id, stranger.id));
    await db.tx((t) => blockPrincipal(t, stranger.id, x.id));
    expect((await errandRow(open.id))?.state).toBe("open");
  });

  test("an Agent's errand is not ended by these (its own endings stand: endGrants), a person errand by endGrants never", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const agentErrand = await seedErrand(app, { a, b, state: "open" });
    const open = await personErrand({ state: "open" });
    await db.tx((t) => blockPrincipal(t, zhou.id, x.id));
    // (One life: halted here, closed by the AfterCommit's `endDeferred`.)
    await endDeferred({ db, built: BUILT }, open.id);
    expect((await errandRow(agentErrand.errand.id))?.state).toBe("open");
    expect((await errandRow(open.id))?.end_cause).toBe("unreachable");
  });
});

// (P4, the brief's item 5, changed the last test from "bound to nothing": an unnamed turn under a person report binds to that person errand.)
describe("continuationOf (F1's binding): a person thread binds as its own kind", () => {
  async function reported(errandId: string): Promise<void> {
    const rep = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', '对方说周六可以') returning id", [errandId])).rows[0]!.id;
    const m = await message(x.own, x.id, "对方说周六可以");
    await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, message_id) values ($1, $2, $3, 'report', $4, $5)", [errandId, a.id, x.id, rep, m.id]);
  }
  const bind = async () => {
    const { seq } = await message(x.own, a.id, "好的，就周六吧");
    return continuationOf(db, { ownerId: a.id, agentId: x.id, conversationId: x.own, seqs: [seq], socialOn: true });
  };

  test("an Agent's thread with a report directly before the turn binds (the fixture's control)", async () => {
    const s = await seedErrand(app, { a, state: "open", x: x.id });
    await reported(s.errand.id);
    expect(await bind()).toMatchObject({ errandId: s.errand.id, side: "initiator", open: true });
  });

  test("the same for a person thread: bound to it, marked a person's (the person its other side)", async () => {
    const open = await personErrand({ state: "open" });
    await reported(open.id);
    expect(await bind()).toMatchObject({ errandId: open.id, side: "initiator", open: true, otherId: zhou.id, person: true });
  });
});

describe("the wire", () => {
  const cardOf = async (id: string) => {
    const notice = (await db.query<{ id: string }>("select message_id::text as id from errand_deliveries where errand_id = $1 and kind = 'card'", [id])).rows[0]!.id;
    const { rows } = await db.query("select m.*, m.id::text as id from messages m where m.id = $1", [notice]);
    const r = rows[0] as { id: string; conversation_id: string; seq: string; sender_id: string; kind: string; body: Record<string, unknown> };
    const msg = { id: r.id, conversationId: r.conversation_id, seq: Number(r.seq), senderId: r.sender_id, kind: r.kind, body: r.body } as unknown as Parameters<typeof errandWireOf>[1][number];
    return (await errandWireOf(db, [msg], { socialOn: true })).get(r.id)?.card as unknown as Record<string, unknown>;
  };

  test("A's card of a person errand: target { kind: person, id, name, handle }, S's conversationId after the post; null once P cannot be reached", async () => {
    const id = await holding();
    expect((await cardOf(id)).target).toEqual({ kind: "person", id: zhou.id, name: "小周", handle: zhou.handle });
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("posted");
    const card = await cardOf(id);
    expect(card.conversationId).toBe((await errandRow(id))?.conversation_id);
    expect(card.targetName).toBe("小周");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id]);
    expect((await cardOf(id)).target).toBeNull();
  });

  test("an Agent's errand: A's card keys and sync's errand keys exactly as before P2 (no targetKind, no person fields)", async () => {
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    await deliver({ db, log }, s.errand.id);
    const card = await cardOf(s.errand.id);
    expect(Object.keys(card).sort()).toEqual(
      ["state", "reason", "target", "targetName", "opening", "holdUntil", "notes", "conversationId", "first", "version", "turns", "nextSide", "consulting", "provisional", "fuse", "summary"].sort(),
    );
    expect((card.target as { kind: string }).kind).toBe("agent");
    const sync = (await api(app, a, "GET", "/api/sync")).json as { conversations: Array<{ id: string; errand?: Record<string, unknown> }> };
    const thread = sync.conversations.find((c) => c.id === s.s)!.errand!;
    // P2 fix round 1, E (review 16): the VALUES, each id on its own key (an initiator and target swapped fails), not the key set alone.
    expect(thread).toEqual({ id: s.errand.id, state: "open", initiatorId: s.x, targetId: s.y, nextSide: null, idle: false, listening: false, consulting: null });
    expect(s.x).not.toBe(s.y);
  });

  // (One life §6: `consulting` and `answered` left the person wire; `close` — null while open — took their place.)
  test("sync's errand on S of a person errand: targetKind, ownerId, ownerName, agentName, expiresAt (the post + the lifetime), close — to A and to P", async () => {
    const id = await holding();
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), id)).toBe("posted");
    const { conversation_id: s, opened_at: openedAt } = (await db.query<{ conversation_id: string; opened_at: Date }>("select conversation_id, opened_at from errands where id = $1", [id])).rows[0]!;
    const expiresAt = new Date(openedAt.getTime() + app.deps.config.errands.lifetimeHours * 3_600_000).toISOString();
    for (const who of [a, zhou]) {
      const sync = (await api(app, who, "GET", "/api/sync")).json as { conversations: Array<{ id: string; errand?: Record<string, unknown> }> };
      const thread = sync.conversations.find((c) => c.id === s)?.errand;
      expect([who.handle, thread]).toEqual([
        who.handle,
        {
          id,
          state: "open",
          initiatorId: x.id,
          targetId: zhou.id,
          nextSide: "target",
          idle: false,
          listening: false,
          targetKind: "person",
          ownerId: a.id,
          ownerName: "阿丽",
          agentName: "小助",
          expiresAt,
          close: null,
        },
      ]);
    }
  });
});
