import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { countFrom, createTimer, TIMER_OF_RECALLED, TIMER_OF_REMOVED } from "../src/agents/timers/store.ts";
import type { Timed } from "../src/agents/timers/words.ts";
import type { Tx } from "../src/db.ts";
import { askForAgent } from "../src/errands/ask.ts";
import { readRecord, saidSha256, storeRecord } from "../src/errands/askback.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { forgetRemovedContext } from "../src/messages/removed.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { holdLocks, waitersBehind } from "./helpers/locks.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * What was made FROM a message that is recalled goes with it, as between two people: a reminder set from it, an errand it asked for that has
 * not gone out, a 留言 an external Agent's owner has not answered. (tests/recall.test.ts has the message itself, tests/recall-memory.test.ts
 * what memory holds.)
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, models: gateway, agentWorker: false });
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

async function say(who: Actor, id: string, text: string): Promise<number> {
  const res = await api(app, who, "POST", `/api/conversations/${id}/messages`, { clientTxn: randomUUID(), text });
  expect(res.status).toBe(201);
  return res.json.message.seq;
}
const recall = async (who: Actor, id: string, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {})).status).toBe(200);

/** The tables where `word` is anywhere in a row, read as text. */
async function holding(word: string): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>("select quote_ident(tablename) as t from pg_tables where schemaname = 'public' order by 1");
  const found: string[] = [];
  for (const { t } of rows) if (((await db.query(`select 1 from ${t} x where strpos(x::text, $1) > 0 limit 1`, [word])).rowCount ?? 0) > 0) found.push(t);
  return found;
}

const CLOCK = { zone: "Asia/Shanghai", held: "Asia/Shanghai" };
const RULE = { repeat: "weekly" as const, time: "08:00", weekdays: [5] };
/** A timer of `agentId` set from the owner's message at `seq`, as the tool makes it: in transaction `t`, or in one of its own (`set`). */
const making = (o: { agentId: string; ownerId: string; conversationId: string; seq: number; text: string }) => (t: Tx) =>
  createTimer(t, { agentId: o.agentId, ownerId: o.ownerId, conversationId: o.conversationId, rule: RULE, what: o.text, from: [{ seq: o.seq, text: o.text }], read: [o.seq], mine: [], count: countFrom({ rule: RULE, last_on: null }, CLOCK, new Date())! });
const set = (o: Parameters<typeof making>[0]) => db.tx(making(o));
/** A run that timer made, in `status`. */
const fired = async (timer: { id: string; n: number }, o: { agentId: string; ownerId: string; conversationId: string; seq: number; text: string }, status: "queued" | "done") => {
  const at = new Date().toISOString();
  const timed: Timed = { id: timer.id, n: timer.n, said: o.text, saidSeqs: [o.seq], what: o.text, setAt: at, at, firedAt: at };
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, timed, finished_at)
     values ('reply', $1, $2, $3, $4, $5, 'timed', $3, 'own', array[$3::uuid], '{}', $6::jsonb, case when $4 = 'done' then now() end) returning id`,
    [o.conversationId, o.agentId, o.ownerId, status, o.seq, JSON.stringify(timed)],
  );
  return rows[0]!.id;
};

it("a reminder set from a recalled message stops with it: the line says 已停掉, its words are nowhere, one that was about to come does nothing, and none can be set from it afterwards", async () => {
  const owner = await signUp(app, "madetimer");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const word = `w${randomUUID().slice(0, 8)}`;
  const seq = await say(owner, agent.conversationId, word);
  const o = { agentId: agent.id, ownerId: owner.id, conversationId: agent.conversationId, seq, text: word };
  const made = await set(o);
  if (typeof made === "string" || !("made" in made)) throw new Error("no timer");
  // (Its own reply is over: the timer's may be the Agent's one at work there.)
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [agent.conversationId]);
  await fired(made.made, o, "done");
  const waiting = await fired(made.made, o, "queued");
  const socket = await connect(app, owner);

  await recall(owner, agent.conversationId, seq);

  await socket.next((e) => e.type === "timers" && e.conversationId === agent.conversationId);
  const shown = (await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/timers`)).json.timers;
  expect(shown).toMatchObject([{ id: made.made.id, state: "stopped", what: TIMER_OF_RECALLED, next: null }]);
  expect(await holding(word)).toEqual([]);
  // The run that was about to begin is stopped with it, as the reply to a recalled message is: no model is asked, nothing is said.
  expect(await app.agentWorker.runOnce()).toBe(false);
  expect((await db.query("select status, error from agent_runs where id = $1", [waiting])).rows[0]).toEqual({ status: "stopped", error: null });
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [agent.conversationId, agent.id])).rowCount).toBe(0);
  // The model was still being asked about it when it was recalled: nothing is set.
  expect(await set({ ...o, seq })).toBe("taken_back");
}, 60_000);

it("a reminder set and its message recalled at the same moment: the second waits for the first, and none is left whichever came first", async () => {
  const owner = await signUp(app, "madeatonce");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const base = { agentId: agent.id, ownerId: owner.id, conversationId: agent.conversationId };
  const running = async () => (await db.query("select 1 from agent_timers where agent_id = $1 and state = 'on'", [agent.id])).rowCount;

  // The recall is under way: what it takes back is not committed, and the reminder must not be made from what can still be read.
  const first = { ...base, seq: await say(owner, agent.conversationId, "第一句"), text: "第一句" };
  const recalling = holdLocks(db, (t) => recallMessage(t, owner.id, agent.conversationId, first.seq));
  const recallPid = await recalling.pid;
  const late = set(first);
  const setWaited = await waitersBehind(db, recallPid);
  recalling.release();
  await recalling.done;
  expect(await late).toBe("taken_back");
  expect(setWaited).toBe(true);

  // The reminder is being made: the recall must find it, and stops it.
  const second = { ...base, seq: await say(owner, agent.conversationId, "第二句"), text: "第二句" };
  const setting = holdLocks(db, making(second));
  const setPid = await setting.pid;
  const recalled = recall(owner, agent.conversationId, second.seq);
  const recallWaited = await waitersBehind(db, setPid);
  setting.release();
  await setting.done;
  await recalled;
  expect(await running()).toBe(0);
  expect(recallWaited).toBe(true);
}, 60_000);

it("a reminder already being written when its message is recalled is not said", async () => {
  const owner = await signUp(app, "madefiring");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const word = `w${randomUUID().slice(0, 8)}`;
  const seq = await say(owner, agent.conversationId, word);
  const o = { agentId: agent.id, ownerId: owner.id, conversationId: agent.conversationId, seq, text: word };
  const made = await set(o);
  if (typeof made === "string" || !("made" in made)) throw new Error("no timer");
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [agent.conversationId]);
  const run = await fired(made.made, o, "queued");
  const hold = gateway.hangAfter("提醒你");
  const working = app.agentWorker.runOnce();
  await hold.reached;
  try {
    await recall(owner, agent.conversationId, seq);
  } finally {
    hold.release("一声");
    await working;
  }
  expect((await db.query("select status, error from agent_runs where id = $1", [run])).rows[0]).toEqual({ status: "stopped", error: null });
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [agent.conversationId, agent.id])).rowCount).toBe(0);
  expect(await holding(word)).toEqual([]);
}, 60_000);

it("an operator's removal stops a reminder set from the message too, and says so in its own words; one that was about to come does nothing; a reminder of another message stays", async () => {
  const owner = await signUp(app, "madeadmin");
  const peer = await signUp(app, "madepeer");
  const third = await signUp(app, `${peer.handle}c`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const g = await group(app, owner, "made", [peer, third]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  const word = `w${randomUUID().slice(0, 8)}`;
  const seq = await say(owner, g, word);
  const other = await say(owner, g, "另一句");
  const base = { agentId: agent.id, ownerId: owner.id, conversationId: g };
  const made = await set({ ...base, seq, text: word });
  if (typeof made === "string" || !("made" in made)) throw new Error("no timer");
  await set({ ...base, seq: other, text: "另一件" });
  const waiting = await fired(made.made, { ...base, seq, text: word }, "queued");
  const m = (await db.query<{ id: string; at: Date }>("select id::text, created_at as at from messages where conversation_id = $1 and seq = $2", [g, seq])).rows[0]!;
  const out = await db.tx(async (t) => {
    await t.query(`update messages set body = '{"removed": true}'::jsonb, removed_at = now() where id = $1`, [m.id]);
    return forgetRemovedContext(t, { id: m.id, conversationId: g, seq, senderId: owner.id, createdAt: m.at });
  });
  expect(out).toEqual({ notices: [], timers: true });
  expect((await db.query("select what, said, state from agent_timers where agent_id = $1 order by n", [agent.id])).rows).toEqual([
    { what: TIMER_OF_REMOVED, said: "", state: "stopped" },
    { what: "另一件", said: "另一件", state: "on" },
  ]);
  expect(await holding(word)).toEqual([]);
  // The run that was about to begin has nothing to do: it ends, no model is asked, nothing is said.
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await db.query("select status, error from agent_runs where id = $1", [waiting])).rows[0]).toEqual({ status: "cancelled", error: null });
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [g, agent.id])).rowCount).toBe(0);
}, 60_000);

it.each(["drafting", "holding"] as const)("an errand a recalled message asked for is withdrawn while it is %s: nothing goes out, its opening is not shown any more, and the names typed in it are forgotten", async (state) => {
  const a = await signUp(app, `madeera${state.slice(0, 2)}`);
  const b = await signUp(app, `madeerb${state.slice(0, 2)}`);
  const x = (await mustCreateAgent(app, a, { model: { source: "site", id: "fast" } })).id as string;
  const e = await seedErrand(app, { a, b, state, x });
  const word = `w${randomUUID().slice(0, 8)}`;
  const seq = await say(a, e.own, word);
  const run = await latestRunId(db, e.own);
  await db.query("update errands set opening_text = $2, hold_until = now() + interval '1 hour' where id = $1", [e.errand.id, state === "holding" ? `替主人问一句：${word}` : null]);
  const asked = (await db.query<{ id: string }>(
    `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0, $5) returning id`,
    [e.own, seq, run, e.errand.id, e.y],
  )).rows[0]!.id;
  await storeRecord(db, asked, { v: 2, reason: null, strong: true, saidSha256: saidSha256(word), turns: 1, asked: [], mapped: [], keys: [{ kind: "name", key: word, who: word, verdict: "pass", score: 0.9, ids: [e.y] }] });

  await recall(a, e.own, seq);

  expect((await db.query("select state, end_reason, opening_text, conversation_id from errands where id = $1", [e.errand.id])).rows[0]).toEqual({ state: "ended", end_reason: "withdrawn", opening_text: null, conversation_id: null });
  expect(await readRecord(db, asked)).toBeNull();
  expect(await holding(word)).toEqual([]);
}, 60_000);

it("an ask understood after its message was recalled asks nobody", async () => {
  const a = await signUp(app, "madelatea");
  const able = async () => (await mustCreateAgent(app, a, { model: { source: "site", id: "fast" } })).id as string;
  const e = await seedErrand(app, { a, state: "ended", x: await able(), y: await able() });
  const seq = await say(a, e.own, "去问问");
  const runId = await latestRunId(db, e.own);
  const ask = (n: number) =>
    askForAgent({ db, config: app.deps.config, log: app.log }, { ownerId: a.id, agentId: e.x, targetId: e.y, ownConversationId: e.own, runId, maxSeq: n, callSeqs: [n], strong: true });
  await recall(a, e.own, seq);
  expect(await ask(seq)).toEqual({ state: "unavailable" });
  // (The same ask from a message that stands goes out.)
  expect(await ask(await say(a, e.own, "还是去问问"))).toMatchObject({ state: "started" });
}, 60_000);

it("a recalled 留言 leaves the list of the external Agent's owner", async () => {
  const owner = await signUp(app, "madewaito");
  const peer = await signUp(app, "madewaitp");
  const third = await signUp(app, `${peer.handle}c`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const g = await group(app, owner, "made", [peer, third]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  const seq = await say(peer, g, "找你一下");
  const kept = await say(peer, g, "还有一句");
  for (const s of [seq, kept]) {
    await db.query("insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted) values ($1, $2, $3, $4, $5, 'others', 'human', $5, false)", [agent.id, owner.id, g, s, peer.id]);
  }
  await recall(peer, g, seq);
  expect((await db.query("select seq::int, state from external_waiting where agent_id = $1 order by seq", [agent.id])).rows).toEqual([
    { seq, state: "dismissed" },
    { seq: kept, state: "waiting" },
  ]);
}, 60_000);
