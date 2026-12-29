import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { runEnded } from "../src/errands/engine.ts";
import { loadStep } from "../src/errands/loaders.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, errandOfRun } from "../src/errands/store.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * An errand to a person, P3 (docs/design/2026-12-04-errand-to-person.md, Revision 2: R2-1, R2-2, R2-7, R2-9; build notes N3, N5, N6, N10's
 * `decline`, N12's send route), against the test database: who may send in S (P's tagged reply, every refusal
 * `errand_closed` with nothing stored, no run, no contact row, nothing counted; P untagged as today), A's own messages in S (tagged by the
 * service, an owner's interjection), the reply's obligation and queued step, 不回答 (`POST /api/errands/:id/decline`, and P's 结束), and the
 * wire (`errandReplyOf` on every tagged message, the opening's `errand: { id }`, through sync, history and the socket). Synthetic data.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({ ...app.deps.config, social: { ...app.deps.config.social, enabled: true }, errands: { ...app.deps.config.errands, enabled: true, crossOwner: true } });
const T0 = Date.now();
const postDeps = (): PostDeps => ({ db, config: config(), log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social });

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };

async function agentOf(owner: Actor, part: string, name: string): Promise<{ id: string; own: string }> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}

const OPENING = "小周你好，我主人想约你周末一起去爬山。";

/** A held opening of `agent` (default X) to `person` (default 小周), posted: the card open in S. Its id and S. */
async function openCard(o: { person?: Actor; agent?: { id: string; own: string } } = {}): Promise<{ id: string; s: string }> {
  const person = o.person ?? zhou;
  const agent = o.agent ?? x;
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, agent.id, person.id, agent.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: agent.id, kind: "card" }));
  await deliver({ db, log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

let txn = 0;
const say = (who: Actor, conversation: string, text: string, extra: Record<string, unknown> = {}) =>
  api(app, who, "POST", `/api/conversations/${conversation}/messages`, { text, clientTxn: `p3-${++txn}`, ...extra });

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const errandRow = async (id: string) =>
  (await db.query(
    "select state, end_reason, end_cause, end_side, ended_by, target_turns, initiator_turns, next_side, thread_seq::int as thread_seq, consulting from errands where id = $1",
    [id],
  )).rows[0] as Record<string, unknown>;
const contactsDump = async () => JSON.stringify((await db.query("select * from agent_contacts order by agent_id, subject_id")).rows);
const runsOf = async (errandId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; agent_id: string; owner_id: string; caller_id: string; lane: string; triggered_by: string; errand_step: string; errand_turn: number | null; covers_seq: string; conversation_id: string; interrupted: string | null }>(
    `select id::text, status, error, agent_id, owner_id, caller_id, lane, triggered_by, errand_step, errand_turn, covers_seq::text, conversation_id, interrupted
       from agent_runs where errand_id = $1 order by created_at, id`,
    [errandId],
  )).rows;
const owed = async (errandId: string) => (await db.query("select side, kind from errand_owed where errand_id = $1 order by side, kind", [errandId])).rows;

/** Everything a refused send must leave as it was: S's messages, every run, every contact row, every refusal recorded (the budget). */
async function snapshot(s: string) {
  return {
    messages: await count("messages where conversation_id = $1", [s]),
    runs: JSON.stringify((await db.query("select id, status, error, interrupted from agent_runs order by id")).rows),
    contacts: await contactsDump(),
    refusals: await count("call_refusals"),
    tagged: await count("messages where errand_reply_of is not null"),
  };
}

beforeEach(async () => {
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

describe("P's tagged reply (the send route takes errandReplyOf)", () => {

  test("allowed: stored tagged, no contact row and no write rule (X's policy is none), no visitor run; X owes a step and it is queued (lane own, A pays)", async () => {
    const { id, s } = await openCard();
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [x.id]);
    const before = await errandRow(id);
    const res = await say(zhou, s, "周六可以，几点？", { errandReplyOf: id });
    expect(res.status).toBe(201);
    expect(res.json.message.errandReplyOf).toBe(id);
    const msg = (await db.query<{ seq: string; errand_reply_of: string | null; sender_id: string }>(
      "select seq::text, errand_reply_of, sender_id from messages where conversation_id = $1 order by seq desc limit 1",
      [s],
    )).rows[0]!;
    expect(msg).toMatchObject({ errand_reply_of: id, sender_id: zhou.id });
    expect(await contactsDump()).toBe("[]");
    expect(await count("call_refusals")).toBe(0);
    // Bookkeeping as an Agent thread's incoming turn: the target's count, the turn passed to X, the thread position.
    // (One life, §3: the opening counted nothing; the step P's reply inserts counts once.)
    expect(await errandRow(id)).toMatchObject({ state: "open", target_turns: 1, initiator_turns: 0, next_side: "initiator", thread_seq: Number(before.thread_seq) + 1 });
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "queued",
      agent_id: x.id,
      owner_id: a.id,
      caller_id: a.id,
      lane: "own",
      triggered_by: "human",
      errand_step: "step",
      // (One life, §3/§8: X's first post after the opening is its turn 1.)
      errand_turn: 1,
      covers_seq: msg.seq,
      conversation_id: s,
    });
    // No run but the errand's: nothing of the visitor path.
    expect(await count("agent_runs where conversation_id = $1 and errand_id is null", [s])).toBe(0);
    expect(await owed(id)).toEqual([]);
  });

  test("consulting: the reply is stored tagged and gets X's step as on a card that is not consulting (task R1a, replacing P3 fix round 1, D); the mark stays", async () => {
    const { id, s } = await openCard();
    await db.query("update errands set consulting = 'initiator' where id = $1", [id]);
    const res = await say(zhou, s, "我得想想", { errandReplyOf: id });
    expect(res.status).toBe(201);
    expect(await count("messages where conversation_id = $1 and errand_reply_of = $2 and sender_id = $3", [s, id, zhou.id])).toBe(1);
    expect(await errandRow(id)).toMatchObject({ target_turns: 1, next_side: "initiator", consulting: "initiator" });
    expect((await runsOf(id)).map((r) => [r.status, r.errand_step])).toEqual([["queued", "step"]]);
  });

  test("the duplicate send (same clientTxn): 200 duplicate, one message, one run, one count", async () => {
    const { id, s } = await openCard();
    const body = { text: "可以", clientTxn: "p3-dup", errandReplyOf: id };
    const first = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, body);
    expect(first.status).toBe(201);
    const again = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, body);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ duplicate: true, message: { seq: first.json.message.seq, errandReplyOf: id } });
    expect(await count("messages where errand_reply_of = $1 and sender_id = $2", [id, zhou.id])).toBe(1);
    expect(await runsOf(id)).toHaveLength(1);
    expect((await errandRow(id)).target_turns).toBe(1);
    // The same key with another request (no tag now): refused as a reused key, nothing stored.
    const other = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text: "可以", clientTxn: "p3-dup" });
    expect([other.status, other.json.error]).toEqual([409, "client_txn_reused"]);
  });

  test("a second reply while X's step is queued: stored, still one queued run, which now covers the later reply", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    const second = await say(zhou, s, "早上九点？", { errandReplyOf: id });
    expect(second.status).toBe(201);
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "queued", covers_seq: String(second.json.message.seq) });
    // (One life, §3: a burst before X starts is one step, counted once.)
    expect((await errandRow(id)).target_turns).toBe(1);
  });

  test("ended between the send's first read and its lock: errand_closed, nothing stored, no run", async () => {
    const { id, s } = await openCard();
    const before = await snapshot(s);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Another transaction holds the errand's row and ends it; the send waits for that row under its earlier locks.
    const ender = db.tx(async (t) => {
      await t.query("select id from errands where id = $1 for update", [id]);
      locked();
      await held;
      await t.query("update errands set state = 'ended', end_reason = 'cancelled', ended_at = now(), next_side = null where id = $1", [id]);
    });
    await isLocked;
    const sending = say(zhou, s, "好的", { errandReplyOf: id });
    await new Promise((r) => setTimeout(r, 200));
    release();
    await ender;
    const res = await sending;
    expect([res.status, res.json.error]).toEqual([409, "errand_closed"]);
    expect(await snapshot(s)).toEqual(before);
  });

  describe("refused, every cause one answer — errand_closed: nothing stored, no run, no contact row made or changed, nothing counted", () => {
    const cases: Array<[string, (c: { id: string; s: string }) => Promise<{ who?: Actor; conversation?: string; errandReplyOf: string }>]> = [
      ["the card ended", async (c) => {
        await db.query("update errands set state = 'ended', end_reason = 'cancelled', ended_at = now(), next_side = null where id = $1", [c.id]);
        return { errandReplyOf: c.id };
      }],
      ["the card expired (past opened_at + lifetimeHours)", async (c) => {
        await db.query("update errands set opened_at = now() - make_interval(hours => $2 + 1), person_last_at = now() - make_interval(hours => $2 + 1) where id = $1", [c.id, app.deps.config.errands.lifetimeHours]);
        return { errandReplyOf: c.id };
      }],
      ["another person's card", async () => {
        const lin = await signUp(app, "lin");
        await befriend(app, a, lin);
        const other = await openCard({ person: lin });
        return { errandReplyOf: other.id };
      }],
      ["another conversation's (P's direct chat with A)", async (c) => {
        const direct = (await db.query<{ c: string }>("select conversation_id as c from direct_pairs where $1::uuid in (a_id, b_id) and $2::uuid in (a_id, b_id)", [a.id, zhou.id])).rows[0]!.c;
        return { conversation: direct, errandReplyOf: c.id };
      }],
      ["an Agent errand's id", async () => {
        const b = await signUp(app, "bob");
        await befriend(app, a, b);
        const agentErrand = await seedErrand(app, { a, b, state: "open" });
        return { errandReplyOf: agentErrand.errand.id };
      }],
      ["an id that is no errand's", async () => ({ errandReplyOf: "00000000-0000-4000-8000-000000000000" })],
      ["A sending with P's card id", async (c) => ({ who: a, errandReplyOf: c.id })],
    ];
    test.each(cases)("%s", async (_name, arrange) => {
      const card = await openCard();
      const asked = await arrange(card);
      const where = asked.conversation ?? card.s;
      const before = await snapshot(where);
      const beforeS = await snapshot(card.s);
      const res = await say(asked.who ?? zhou, where, "好的", { errandReplyOf: asked.errandReplyOf });
      expect([res.status, res.json]).toEqual([409, { error: "errand_closed" }]);
      expect(await snapshot(where)).toEqual(before);
      expect(await snapshot(card.s)).toEqual(beforeS);
    });

    test("P's way lost (P blocks X, the ending from outside not yet made): errand_closed, nothing stored — and the card ends as endUnreachable ends it", async () => {
      const { id, s } = await openCard();
      await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]);
      const before = await snapshot(s);
      const res = await say(zhou, s, "好的", { errandReplyOf: id });
      expect([res.status, res.json]).toEqual([409, { error: "errand_closed" }]);
      const now = await snapshot(s);
      expect({ ...now, runs: undefined }).toEqual({ ...before, runs: undefined });
      expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
      expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line'", [id])).rows).toEqual([{ owner_id: a.id, code: "unreachable" }]);
      expect(await count("agent_runs where errand_id = $1 and status in ('queued', 'running')", [id])).toBe(0);
    });

    test("a file with errandReplyOf: 400 (a reply is text), nothing stored", async () => {
      const { id, s } = await openCard();
      const before = await snapshot(s);
      const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { attachmentId: "00000000-0000-4000-8000-000000000001", clientTxn: "p3-file", errandReplyOf: id });
      expect(res.status).toBe(400);
      expect(await snapshot(s)).toEqual(before);
    });
  });

  test("P WITHOUT the field: today's rule exactly — the same outcome in S with an open card as in an S with none (no contact row: refused; a live row: a visitor's run)", async () => {
    const card = await openCard();
    const x2 = await agentOf(a, "xb", "小二");
    const plain = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x2.id)).conversationId);
    const outcome = async (s: string, agentId: string) => {
      const res = await say(zhou, s, "在吗？");
      const runs = (await db.query<{ lane: string; caller_id: string; errand_id: string | null }>(
        "select lane, caller_id, errand_id from agent_runs where conversation_id = $1 and agent_id = $2 order by created_at",
        [s, agentId],
      )).rows;
      const tag = res.status === 201 ? (await db.query<{ t: string | null }>("select errand_reply_of as t from messages where conversation_id = $1 and seq = $2", [s, res.json.message.seq])).rows[0]!.t : null;
      return { status: res.status, error: res.json.error ?? null, reason: res.json.reason ?? null, wireTag: res.json.message?.errandReplyOf ?? null, tag, runs: runs.map((r) => ({ lane: r.lane, caller: r.caller_id === zhou.id, errand: r.errand_id })) };
    };
    const before = await snapshot(card.s);
    const refusedWith = await outcome(card.s, x.id);
    const refusedWithout = await outcome(plain, x2.id);
    expect(refusedWith).toEqual(refusedWithout);
    expect(refusedWith.status).toBe(403);
    expect(await snapshot(card.s)).toEqual(before);
    // A live row for P on each Agent: the visitor's message, as today — stored untagged, a run of the visitor's (lane others).
    await db.query(
      `insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $3, $3, 'live', 'approved'), ($2, $3, $3, 'live', 'approved')`,
      [x.id, x2.id, zhou.id],
    );
    const withCard = await outcome(card.s, x.id);
    const without = await outcome(plain, x2.id);
    expect(withCard).toEqual(without);
    expect(withCard).toMatchObject({ status: 201, tag: null, wireTag: null, runs: [{ lane: "others", caller: true, errand: null }] });
    expect(await count("messages where errand_reply_of is not null and sender_id = $1", [zhou.id])).toBe(0);
  });
});

describe("A's own messages in S while A's person card is open", () => {
  test("stored tagged by the service (no field sent), with no contact row and no write rule; an S without a card keeps today's rule", async () => {
    const { id, s } = await openCard();
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [x.id]);
    const res = await say(a, s, "我补充一句：带上水。");
    expect(res.status).toBe(201);
    expect(res.json.message.errandReplyOf).toBe(id);
    expect((await db.query("select errand_reply_of as t from messages where conversation_id = $1 and seq = $2", [s, res.json.message.seq])).rows[0]).toEqual({ t: id });
    expect(await contactsDump()).toBe("[]");
    // X does not answer it: nothing queued.
    expect(await runsOf(id)).toEqual([]);
    // Another S of P with A's second Agent, no card: today's rule (policy none → refused).
    const x2 = await agentOf(a, "xb", "小二");
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [x2.id]);
    const plain = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x2.id)).conversationId);
    const refused = await say(a, plain, "你好");
    expect(refused.status).toBe(403);
    // A sending errandReplyOf itself is refused (the tag is the service's to set for A).
    expect((await say(a, s, "再补一句", { errandReplyOf: id })).json).toEqual({ error: "errand_closed" });
  });

  test("a forward answers no card: P's goes by the ordinary rule, whatever it says, and X owes nothing for it; A's is A's act in the thread, and X's step is given no word of it", async () => {
    const { id, s } = await openCard();
    const { conversationId: chat } = await befriend(app, zhou, await signUp(app, "lan"));
    const words = await say(zhou, chat, "可以，周六九点，我去");
    const forward = (who: Actor, from: string, seqs: number[], extra: Record<string, unknown> = {}) =>
      api(app, who, "POST", `/api/conversations/${s}/forwards`, { from, seqs, clientTxn: `p3-${++txn}`, ...extra });
    const before = await errandRow(id);
    // The request has no place for the card's id; without it P may write here only as anybody may.
    expect((await forward(zhou, chat, [words.json.message.seq], { errandReplyOf: id })).status).toBe(400);
    const refused = await forward(zhou, chat, [words.json.message.seq]);
    expect([refused.status, refused.json.error]).toEqual([403, "cannot_send"]);
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [x.id, zhou.id]);
    const sent = await forward(zhou, chat, [words.json.message.seq]);
    expect([sent.status, sent.json.messages?.[0].errandReplyOf], JSON.stringify(sent.json)).toEqual([201, undefined]);
    expect(await errandRow(id)).toEqual(before);
    expect([await runsOf(id), await owed(id)]).toEqual([[], []]);
    expect((await say(zhou, s, "我想想", { errandReplyOf: id })).status).toBe(201);
    // (Behind the visitor's own reply, which their forward asked for.)
    expect(await owed(id)).toEqual([{ side: "initiator", kind: "step" }]);
    const mine = await forward(a, x.own, [(await say(a, x.own, "他要是不去就算了")).json.message.seq]);
    expect([mine.status, mine.json.messages[0].errandReplyOf]).toEqual([201, id]);
    expect([await runsOf(id), await owed(id)]).toEqual([[], []]);
    const step = await loadStep(db, { errandId: id, conversationId: s, upTo: 1000, revision: 0, maxWeight: 4000, person: true });
    expect(step.thread.map((t) => t.text)).toEqual([OPENING, "我想想"]);
  });

  test("an interjection: X's QUEUED step for the card is cancelled (owner_spoke) and not requeued; nothing owed; the turn passes to P", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    expect((await runsOf(id))[0]?.status).toBe("queued");
    const res = await say(a, s, "我来回答：九点。");
    expect(res.status).toBe(201);
    const runs = await runsOf(id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "cancelled", error: "owner_spoke" });
    expect(await owed(id)).toEqual([]);
    // (One life, §3: neither the opening nor A's word counts.)
    expect(await errandRow(id)).toMatchObject({ state: "open", next_side: "target", initiator_turns: 0 });
  });

  test("an interjection: X's RUNNING step is interrupted (owner_spoke) and its end queues nothing again", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    const run = (await runsOf(id))[0]!;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run.id]);
    expect((await say(a, s, "我来回答：九点。")).status).toBe(201);
    expect((await runsOf(id))[0]).toMatchObject({ status: "running", interrupted: "owner_spoke" });
    // The run's end as the port records it: cancelled for its owner's words.
    const ended = await db.tx(async (t) => {
      await t.query("update agent_runs set status = 'cancelled', error = 'owner_spoke', finished_at = now() where id = $1", [run.id]);
      const of = (await errandOfRun(t, run.id))!;
      const c = config();
      return runEnded(t, { ...of, id: run.id }, { status: "cancelled", error: "owner_spoke" }, queueClamp(c.errands.turnsPerSide, c.errands.lifetimeHours), c);
    });
    expect(ended.queued).toBeNull();
    expect(await count("agent_runs where errand_id = $1 and status in ('queued', 'running')", [id])).toBe(0);
    expect(await owed(id)).toEqual([]);
  });

  test("after the card ended: today's rule — refused without P's contact row, untagged with one", async () => {
    const { id, s } = await openCard();
    await db.query("update errands set state = 'ended', end_reason = 'cancelled', ended_at = now(), next_side = null where id = $1", [id]);
    const refused = await say(a, s, "谢谢");
    expect([refused.status, refused.json.error]).toEqual([403, "cannot_send"]);
    await db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')`, [x.id, zhou.id]);
    const ok = await say(a, s, "再见");
    expect(ok.status).toBe(201);
    expect(ok.json.message.errandReplyOf).toBeUndefined();
    expect(await count("messages where errand_reply_of = $1 and sender_id = $2", [id, a.id])).toBe(0);
  });
});

describe("不回答 (POST /api/errands/:id/decline)", () => {
  const decline = (who: Actor, id: string) => api(app, who, "POST", `/api/errands/${id}/decline`, {});

  test("by P, never replied: ended declined (cause declined, side target, by P); A reads declined_by_person; no final owed; nothing told to P", async () => {
    const { id, s } = await openCard();
    const inS = await count("messages where conversation_id = $1", [s]);
    const res = await decline(zhou, id);
    expect([res.status, res.json]).toEqual([200, { ok: true }]);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "declined", end_cause: "declined", end_side: "target", ended_by: zhou.id });
    expect((await db.query("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line'", [id])).rows).toEqual([{ owner_id: a.id, code: "declined_by_person" }]);
    expect(await count("errand_obligations where errand_id = $1", [id])).toBe(0);
    expect(await count("errand_deliveries where errand_id = $1 and owner_id = $2", [id, zhou.id])).toBe(0);
    expect(await count("messages where conversation_id = $1", [s])).toBe(inS);
    await app.deps.errands.idle();
    const line = (await db.query<{ body: { event: string; code: string } }>("select body from messages where conversation_id = $1 and body ->> 'event' = 'errand_line'", [x.own])).rows;
    expect(line.map((l) => l.body.code)).toEqual(["declined_by_person"]);
  });

  test("by P after a reply: X's queued step cancelled, its obligations gone, X's final owed (there is something to summarise)", async () => {
    const { id, s } = await openCard();
    expect((await say(zhou, s, "周六可以", { errandReplyOf: id })).status).toBe(201);
    expect((await decline(zhou, id)).status).toBe(200);
    expect((await runsOf(id)).map((r) => [r.errand_step, r.status, r.error])).toContainEqual(["step", "cancelled", "errand_ended"]);
    expect(await count("errand_obligations where errand_id = $1 and side = 'initiator' and kind = 'final'", [id])).toBe(1);
    expect(await count("errand_obligations where errand_id = $1 and kind = 'step'", [id])).toBe(0);
    expect(await count("errand_obligations where errand_id = $1 and side = 'target'", [id])).toBe(0);
  });

  test("by A, by a stranger, twice, after expiry, an Agent errand: errand_closed, nothing changed", async () => {
    const { id } = await openCard();
    const stranger = await signUp(app, "stranger");
    for (const who of [a, stranger]) expect([who.handle, (await decline(who, id)).json]).toEqual([who.handle, { error: "errand_closed" }]);
    expect((await errandRow(id)).state).toBe("open");
    expect((await decline(zhou, id)).status).toBe(200);
    const twice = await decline(zhou, id);
    expect([twice.status, twice.json]).toEqual([409, { error: "errand_closed" }]);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'line'", [id])).toBe(1);
    // After expiry.
    const lin = await signUp(app, "lin");
    await befriend(app, a, lin);
    const late = await openCard({ person: lin });
    await db.query("update errands set opened_at = now() - make_interval(hours => $2 + 1), person_last_at = now() - make_interval(hours => $2 + 1) where id = $1", [late.id, app.deps.config.errands.lifetimeHours]);
    expect((await decline(lin, late.id)).json).toEqual({ error: "errand_closed" });
    // (One life, §1/§9: past its deadline the card is closed to every act — and the act that finds it closes it by its deadline.)
    expect(await errandRow(late.id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply" });
    // An Agent errand, by its target owner.
    const b = await signUp(app, "bob");
    await befriend(app, a, b);
    const agentErrand = await seedErrand(app, { a, b, state: "open" });
    expect((await decline(b, agentErrand.errand.id)).json).toEqual({ error: "errand_closed" });
    expect((await errandRow(agentErrand.errand.id)).state).toBe("open");
  });

  test("P's 结束 (POST …/end) on a person card is 不回答: the same ending, the same line", async () => {
    const { id } = await openCard();
    expect((await api(app, zhou, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "declined", end_cause: "declined", end_side: "target", ended_by: zhou.id });
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [id])).rows).toEqual([{ code: "declined_by_person" }]);
    expect(await count("errand_obligations where errand_id = $1", [id])).toBe(0);
  });
});

describe("the wire: errandReplyOf on every tagged message, the opening's errand { id } — to A and to P, by every path", () => {
  test("history (GET …/messages): the opening carries errand { id } and errandReplyOf; P's reply and A's message errandReplyOf; social_opened neither", async () => {
    const { id, s } = await openCard();
    await say(zhou, s, "周六可以", { errandReplyOf: id });
    await say(a, s, "九点见");
    for (const who of [a, zhou]) {
      const page = (await api(app, who, "GET", `/api/conversations/${s}/messages`)).json as { messages: Array<Record<string, unknown>> };
      const shown = page.messages.map((m) => ({ kind: m.kind, errand: m.errand, errandReplyOf: m.errandReplyOf }));
      expect([who.handle, shown]).toEqual([
        who.handle,
        [
          { kind: "system", errand: undefined, errandReplyOf: undefined },
          { kind: "text", errand: { id }, errandReplyOf: id },
          { kind: "text", errand: undefined, errandReplyOf: id },
          { kind: "text", errand: undefined, errandReplyOf: id },
        ],
      ]);
    }
  });

  test("sync (GET /api/sync and catch-up): the opening, then P's reply, carry their tag to A and P", async () => {
    const { id, s } = await openCard();
    for (const who of [a, zhou]) {
      const sync = (await api(app, who, "GET", "/api/sync")).json as { messages: Array<Record<string, unknown>> };
      expect([who.handle, sync.messages.find((m) => m.conversationId === s && m.kind === "text")]).toMatchObject([who.handle, { errand: { id }, errandReplyOf: id }]);
    }
    await say(zhou, s, "周六可以", { errandReplyOf: id });
    for (const who of [a, zhou]) {
      const caught = (await api(app, who, "POST", "/api/sync/catchup", { positions: { [s]: 0 } })).json as { messages: Array<Record<string, unknown>> };
      const texts = caught.messages.filter((m) => m.conversationId === s && m.kind === "text");
      expect([who.handle, texts.map((m) => [m.errand ?? null, m.errandReplyOf])]).toEqual([who.handle, [[{ id }, id], [null, id]]]);
    }
  });

  test("the socket: the opening reaches A and P with errand { id } and errandReplyOf, P's reply with errandReplyOf", async () => {
    const sa = await connect(app, a);
    const sz = await connect(app, zhou);
    const { id, s } = await openCard();
    for (const sock of [sa, sz]) {
      const pushed = await sock.next((e) => e.type === "message" && e.message.conversationId === s && e.message.kind === "text");
      expect(pushed.message).toMatchObject({ errand: { id }, errandReplyOf: id, text: OPENING });
    }
    const from = Math.max(sa.events.length, sz.events.length);
    await say(zhou, s, "周六可以", { errandReplyOf: id });
    for (const sock of [sa, sz]) {
      const pushed = await sock.next((e) => e.type === "message" && e.message.conversationId === s && e.message.text === "周六可以", { from: Math.min(from, sock.events.length) });
      expect(pushed.message.errandReplyOf).toBe(id);
      expect(pushed.message.errand).toBeUndefined();
    }
  });

  test("an S without a person card: a message's wire keys are what they were (no errandReplyOf, no errand)", async () => {
    const x2 = await agentOf(a, "xb", "小二");
    const plain = await db.tx(async (t) => (await ensureSocial(t, zhou.id, x2.id)).conversationId);
    await db.query(`insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')`, [x2.id, zhou.id]);
    const sent = await say(zhou, plain, "在吗？");
    expect(sent.status).toBe(201);
    const page = (await api(app, zhou, "GET", `/api/conversations/${plain}/messages`)).json as { messages: Array<Record<string, unknown>> };
    const text = page.messages.find((m) => m.kind === "text")!;
    expect(Object.keys(text).sort()).toEqual(["conversationId", "createdAt", "kind", "senderId", "seq", "text"].sort());
    expect(Object.keys(sent.json.message).sort()).toEqual(["conversationId", "createdAt", "kind", "senderId", "seq", "text"].sort());
    const caught = (await api(app, zhou, "POST", "/api/sync/catchup", { positions: { [plain]: 0 } })).json as { messages: Array<Record<string, unknown>> };
    expect(Object.keys(caught.messages.find((m) => m.conversationId === plain && m.kind === "text")!).sort()).toEqual(["conversationId", "createdAt", "kind", "senderId", "seq", "text"].sort());
  });
});
