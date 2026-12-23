import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import type { Tx } from "../src/db.ts";
import { deliver, deliverCardIn, publishDelivered } from "../src/errands/deliver.ts";
import { acceptOpening, postOpening, type OpeningDeps, type PostDeps } from "../src/errands/opening.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { addDelivery, addReport, endErrand, queueTurn } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage, MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { toWireForReaders } from "../src/messages/read.ts";
import { endGrants, interruptOthersRuns } from "../src/social/agent-contacts.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { owedColumn, type SeededErrand, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { holdThen, someoneWaits, waitersBehind } from "./helpers/locks.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";


/**
 * Errands, lane A, fix round 3 (the review of block 3, findings C1–C2 and I3–I10, with the controller's rulings 1–10): what an accepted
 * opening rests on is checked again at its post; the owner sees the hold before anything leaves; a stale run changes nothing; every
 * deadline is read after the locks; the post's switches and lock order; who learns what; a report reaches its own owner by its own Agent
 * alone, and its words never travel in a quote; with errands off nothing more happens; an ending of access ends the errand of a queued run.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
});
const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, revealsAt: 0.5, ...errands },
});
const T0 = Date.parse("2026-11-29T03:00:00.000Z");
let clockMs = T0;
let after: Array<Parameters<AfterCommit>> = [];
let held: Array<{ errandId: string; at: Date; seen: Promise<unknown> }> = [];
const own = async (agentId: string) => (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;
const acceptDeps = (c: Config = config()): OpeningDeps => ({
  db,
  judge,
  config: c,
  log,
  now: () => clockMs,
  conversations: app.deps.conversations,
  afterCommit: (...args) => void after.push(args),
  // What the database holds when the hold is timed: A's card message and the errand's state.
  held: (errandId, at) =>
    void held.push({
      errandId,
      at,
      seen: db.query(
        `select e.state, (select count(*)::int from messages m where m.conversation_id = e.own_conversation_id and m.body ->> 'event' = 'errand') as cards
           from errands e where e.id = $1`,
        [errandId],
      ),
    }),
});
const postDeps = (c: Config = config()): PostDeps => ({
  db,
  config: c,
  log,
  now: () => clockMs,
  conversations: app.deps.conversations,
  social: app.deps.social,
  afterCommit: (...args) => void after.push(args),
});
const answering = (p: number) => (_state: string, questions: readonly { key: string }[]): ScriptedAnswers => Object.fromEntries(questions.map((q) => [q.key, p]));

let a: Actor;
let b: Actor;
beforeEach(async () => {
  lines.length = 0;
  after = [];
  held = [];
  clockMs = T0;
  judge.calls.splice(0);
  judge.answer(answering(0.1));
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});
afterEach(async () => {
  await closeAllSockets();
});

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";
let minutes = 0;
async function note(owner: Actor, text: string, vault: boolean): Promise<{ id: string; version: string }> {
  minutes++;
  return (
    await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, $3, now() - interval '1 day' + make_interval(mins => $4))
       returning id, ${exactTs("updated_at")} as version`,
      [owner.id, text, vault, minutes],
    )
  ).rows[0]!;
}
const list = (errandId: string, n: { id: string; version: string }, vault: boolean, how: string) =>
  db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, $4, $5)", [errandId, n.id, n.version, vault, how]);

/** A running opening run of `s` (any earlier run of it done), for its acceptance. */
async function openingRun(s: SeededErrand): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [s.errand.id]);
  return (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
      [s.own, s.x, s.errand.ownerId, s.errand.id],
    )
  ).rows[0]!.id;
}
/** A drafting cross-owner errand whose pass finished (Y lets A's Agents in), its card row pending unless `card`, its opening run running. */
async function drafting(o: { card?: boolean } = {}): Promise<SeededErrand & { runId: string }> {
  await befriend(app, a, b);
  const s = await seedErrand(app, { a, b, state: "drafting" });
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  if (o.card) await deliver({ db, log }, s.errand.id);
  return { ...s, runId: await openingRun(s) };
}
const row = async (id: string) =>
  (await db.query(`select state, opening_text, opening_attempt, ${owedColumn("initiator")}, hold_until, end_reason, end_cause, conversation_id from errands where id = $1`, [id])).rows[0];
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const nothingLeft = async (s: SeededErrand) => {
  expect(await count("social_pairs")).toBe(0);
  expect(await count("messages where client_txn = $1", [`errand:${s.errand.id}:opening`])).toBe(0);
  expect(await count("agent_contacts where state = 'live'")).toBe(0);
};
/** In a transaction of its own: `sql` takes a lock, then it waits for `release`; its backend's pid. */
function hold(sql: string, params: unknown[]): { pid: Promise<number>; release: () => void; done: Promise<void> } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let pid!: (n: number) => void;
  const got = new Promise<number>((r) => (pid = r));
  const done = db.tx(async (t: Tx) => {
    await t.query(sql, params);
    pid((await t.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid);
    await gate;
  });
  return { pid: got, release, done };
}

describe("finding C1 (ruling 1): the post re-reads what the accepted opening rests on", () => {
  for (const [what, change] of [
    ["moved into the vault", "update owner_notes set vault = true, vault_by = 'owner', updated_at = clock_timestamp() where id = $1"],
    ["edited", "update owner_notes set text = text || '，还有虾', updated_at = clock_timestamp() where id = $1"],
    ["deleted", "delete from owner_notes where id = $1"],
  ] as const) {
    test(`a listed note ${what} during the hold → nothing posted; the opening is drafted again once (the rewrite owed)`, async () => {
      const s = await drafting();
      const n = await note(a, "我对花生过敏", false);
      await list(s.errand.id, n, false, "use");
      expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
      clockMs = T0 + 5_000;
      await db.query(change, [n.id]);
      clockMs = T0 + 10_000;
      expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
      expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, opening_attempt: 2, initiator_owed: "rewrite", hold_until: null });
      await nothingLeft(s);
    });
  }

  test("a note edited during the hold of the REWRITTEN opening → private, nothing posted", async () => {
    const s = await drafting();
    const n = await note(a, "我对花生过敏", false);
    await list(s.errand.id, n, false, "use");
    await note(a, "我的银行卡密码是老家门牌号", true);
    expect(await acceptOpening(acceptDeps(), s.runId, "主人说密码是老家门牌号。")).toBe("rewrite");
    const second = await openingRun(s);
    expect(await acceptOpening(acceptDeps(), second, OPENING)).toBe("held");
    await db.query("update owner_notes set text = '我对花生和虾过敏', updated_at = clock_timestamp() where id = $1", [n.id]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("private");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "private" });
    await nothingLeft(s);
  });

  test("two connections: a vault move committed while the post waits for its locks is seen under them — nothing posted", async () => {
    const s = await drafting();
    const n = await note(a, "我对花生过敏", false);
    await list(s.errand.id, n, false, "use");
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 10_000;
    const h = hold("select 1 from agents where principal_id = $1 for update", [s.x]);
    const pid = await h.pid;
    const posting = postOpening(postDeps(), s.errand.id);
    expect(await waitersBehind(db, pid)).toBe(true);
    await db.query("update owner_notes set vault = true, vault_by = 'owner', updated_at = clock_timestamp() where id = $1", [n.id]);
    h.release();
    await h.done;
    expect(await posting).toBe("redrafted");
    await nothingLeft(s);
  });

  test("the guard and reveals are taken against ONE state: a note moved into the vault after the checks and before the acceptance commits is a hit (rewrite), not held", async () => {
    const s = await drafting();
    // Outside the vault when the checks read the notes: nothing to guard.
    const n = await note(a, "我主人想约小林周末一起吃饭", false);
    const h = hold("select 1 from conversations where id = $1 for update", [s.own]);
    const pid = await h.pid;
    const accepting = acceptOpening(acceptDeps(), s.runId, OPENING);
    expect(await waitersBehind(db, pid)).toBe(true);
    await db.query("update owner_notes set vault = true, vault_by = 'owner', updated_at = clock_timestamp() where id = $1", [n.id]);
    h.release();
    await h.done;
    expect(await accepting).toBe("rewrite");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, opening_attempt: 2 });
  });
});

describe("finding C2 (ruling 2): the owner can see the window before anything leaves", () => {
  test("A's card still pending at acceptance: it commits with the hold, and A's socket (subscribed before) gets it at holding before the hold is timed; B gets nothing", async () => {
    const s = await drafting();
    const sa = await connect(app, a);
    const sb = await connect(app, b);
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    const card = await sa.next((e) => e.type === "message" && e.message.system?.event === "errand", { timeoutMs: 3000 });
    expect(card.message.system.card).toMatchObject({ state: "holding", opening: OPENING, holdUntil: new Date(T0 + 10_000).toISOString() });
    // When the hold was timed, A's card was there and the errand holding (the timer starts after that commit).
    expect(held).toHaveLength(1);
    expect((await held[0]!.seen as { rows: unknown[] }).rows).toEqual([{ state: "holding", cards: 1 }]);
    expect(sb.events.filter((e) => JSON.stringify(e).includes(s.errand.id) || JSON.stringify(e).includes(s.y))).toEqual([]);
    expect(await count("errand_marks where starts_with(key, 'errand-unpublished:')")).toBe(0);
  });

  test("A's card delivered before: A's socket is told its own conversation changed, whose errands now say holding — before the post; B nothing", async () => {
    const s = await drafting({ card: true });
    const sa = await connect(app, a);
    const sb = await connect(app, b);
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    await sa.waitFor((e) => e.type === "conversation" && e.id === s.own, { timeoutMs: 3000 });
    const entry = (await api(app, a, "GET", "/api/sync")).json.conversations.find((x: { id: string }) => x.id === s.own);
    expect(entry.errands).toEqual([{ id: s.errand.id, targetId: s.y, state: "holding" }]);
    expect(await count("social_pairs")).toBe(0);
    expect(sb.events.filter((e) => JSON.stringify(e).includes(s.errand.id) || JSON.stringify(e).includes(s.y))).toEqual([]);
  });

  // Needs lane B (src/sync/hub.ts `pushCharged`): an errand card pushed again is dropped there today. Flips to passing when it lands.
  // (Integration part 2, seam 4: lane B's hub forwards a card pushed again (`pushNoticeAgain` → `pushCharged`), and the acceptance is given
  // the hub as the app gives it (`createErrands`' `realtime`): a plain test now.)
  test("A's card delivered before is pushed again at holding on A's socket (hub.ts forwards an errand card)", async () => {
    const s = await drafting({ card: true });
    const sa = await connect(app, a);
    expect(await acceptOpening({ ...acceptDeps(), realtime: app.realtime }, s.runId, OPENING)).toBe("held");
    await sa.waitFor((e) => e.type === "message" && e.message.system?.event === "errand" && e.message.system.card?.state === "holding", { timeoutMs: 1500 });
  });

  test("ruling 4: the hold's end is computed from a clock read after the acceptance's locks are held", async () => {
    const s = await drafting();
    const h = hold("select 1 from agents where principal_id = $1 for update", [s.x]);
    const pid = await h.pid;
    const accepting = acceptOpening(acceptDeps(), s.runId, OPENING);
    expect(await waitersBehind(db, pid)).toBe(true);
    clockMs = T0 + 11_000;
    h.release();
    await h.done;
    expect(await accepting).toBe("held");
    expect(((await row(s.errand.id)).hold_until as Date).toISOString()).toBe(new Date(T0 + 21_000).toISOString());
  });
});

describe("finding I3 (ruling 3): acceptance is conditioned on the whole tuple", () => {
  test("a second call of the same run after its first hit is stale: it neither holds the errand nor consumes the rewrite", async () => {
    const s = await drafting();
    await note(a, "我的银行卡密码是老家门牌号", true);
    expect(await acceptOpening(acceptDeps(), s.runId, "主人说密码是老家门牌号。")).toBe("rewrite");
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, opening_attempt: 2, initiator_owed: "rewrite" });
    expect(held).toEqual([]);
  });

  test("a second call of the same run that hits again does not end the errand private: the rewrite still gets its turn", async () => {
    const s = await drafting();
    await note(a, "我的银行卡密码是老家门牌号", true);
    expect(await acceptOpening(acceptDeps(), s.runId, "主人说密码是老家门牌号。")).toBe("rewrite");
    expect(await acceptOpening(acceptDeps(), s.runId, "再说一次：密码是老家门牌号。")).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_attempt: 2, end_reason: null });
  });

  test("a judge-count refusal ends only the errand in the state it was read in: one held meanwhile is left holding", async () => {
    const s = await drafting();
    await note(a, "我的银行卡密码是老家门牌号", true);
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 1)", [a.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    // Another connection holds the errand's row and, before it lets go, moves the errand on (held, as another acceptance of it would).
    const h = holdThen(db, ["select 1 from errands where id = $1 for update", [s.errand.id]], [
      "update errands set state = 'holding', opening_text = $2, hold_until = $3 where id = $1",
      [s.errand.id, OPENING, new Date(T0 + 10_000)],
    ]);
    await h.locked;
    const accepting = acceptOpening(acceptDeps(config({ judgePerOwnerDay: 1 })), s.runId, OPENING);
    await someoneWaits(db, ["%errands%for no key update%"]);
    h.release();
    await h.done;
    expect(await accepting).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "holding", end_reason: null, opening_text: OPENING });
  });
});

describe("finding I4 (ruling 4): the post's deadlines are read after its locks", () => {
  test("a post whose lock wait crosses the lost cutoff ends lost and sends nothing", async () => {
    const s = await drafting();
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 10_000;
    const h = hold("select 1 from agents where principal_id = $1 for update", [s.x]);
    const pid = await h.pid;
    const posting = postOpening(postDeps(), s.errand.id);
    expect(await waitersBehind(db, pid)).toBe(true);
    clockMs = T0 + 10_000 + app.deps.config.errands.sweepMs + 60_000 + 1;
    h.release();
    await h.done;
    expect(await posting).toBe("unavailable");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_cause: "lost" });
    await nothingLeft(s);
  });
});

describe("finding I6 (ruling 5): the post's switches and lock order", () => {
  test("a cross-owner hold that falls due while crossOwner is off ends unavailable (switch) and sends nothing", async () => {
    const s = await drafting();
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(config({ crossOwner: false })), s.errand.id)).toBe("unavailable");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "switch" });
    await nothingLeft(s);
  });

  test("the contact is locked before the errand: while the post waits for X's row on Y, the errand's row is free", async () => {
    const s = await drafting();
    // An old request of X's on Y that ran out: `reach` is no_access, so the post goes through the add flow, which locks this row.
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason) values ($1, $2, $3, 'ended', 'expired')", [s.y, s.x, a.id]);
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 10_000;
    const h = hold("select 1 from agent_contacts where agent_id = $1 and subject_id = $2 for update", [s.y, s.x]);
    const pid = await h.pid;
    const posting = postOpening(postDeps(), s.errand.id);
    expect(await waitersBehind(db, pid)).toBe(true);
    const free = await db.tx(async (t) => {
      try {
        await t.query("select 1 from errands where id = $1 for update nowait", [s.errand.id]);
        return true;
      } catch {
        return false;
      }
    });
    h.release();
    await h.done;
    expect(free).toBe(true);
    expect(await posting).toBe("posted");
  });
});

describe("finding I7 (ruling 6): who learns what", () => {
  async function receivedCard(s: SeededErrand) {
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: b.id, agentId: s.y, kind: "received" }));
    await deliver({ db, log }, s.errand.id);
    const bOwn = await own(s.y);
    return (await api(app, b, "GET", `/api/conversations/${bOwn}/messages?limit=100`)).json.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand_received").system.card;
  }

  test("B is told no cause of the asking side's failure (X out of money): only that it ended; of B's own side's (others_limit) the cause", async () => {
    const one = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => endErrand(t, one.errand.id, "unavailable", { cause: "money", side: "initiator" }));
    expect(await receivedCard(one)).toMatchObject({ state: "ended", cause: null });
    const two = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => endErrand(t, two.errand.id, "unavailable", { cause: "others_limit", side: "target" }));
    expect(await receivedCard(two)).toMatchObject({ state: "ended", cause: "others_limit" });
  });

  test("A's card shows Y's live card only while A may still find Y", async () => {
    const s = await drafting({ card: true });
    const cardOf = async () => (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand").system.card;
    expect((await cardOf()).target).toMatchObject({ id: s.y });
    await db.query("update agents set contact_policy = 'none' where principal_id = $1", [s.y]);
    expect((await cardOf()).target).toBeNull();
  });
});

describe("finding I8 (ruling 8): a quote of a report", () => {
  // (Integration part 2, seam 5: the quote's shape now carries the markers, so its owner is shown it MARKED — `report` and its `errand` —
  // never unmarked; before, with no marker on the shape, it was not shown at all.)
  test("never carries the report's words unmarked: to its owner the quote is shown marked (report, errand); the Agent as a reader gets nothing of either", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "interim", text: "小林说周末有空" }));
    await deliver({ db, log }, s.errand.id);
    const report = (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.body ->> 'report' = 'true'`, [s.own])).rows.map(toStored)[0]!;
    const reply = await db.tx((t) => insertMessage(t, s.own, a.id, "text", { text: "那就周六", replyToSeq: report.seq }, null, null));
    const page = (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages;
    const quoting = page.find((m: { seq: number }) => m.seq === reply.seq);
    expect(quoting.replyTo).toMatchObject({ seq: report.seq, visible: true, report: true, errand: { id: s.errand.id, conversationId: s.s } });
    expect(quoting.replyTo.mentions).toBeUndefined();
    const forAgent = (await toWireForReaders(db, [s.x], [report], app.deps.config)).get(s.x)!;
    expect(forAgent).toEqual([]);
  });
});

describe("finding I9 (ruling 7): a report reaches its own owner by its own Agent", () => {
  test("a same-owner errand: X's line does not drain Y's report into X's conversation; Y's report lands in Y's own conversation as Y", async () => {
    const s = await seedErrand(app, { a, state: "open" });
    await db.tx(async (t) => {
      await endErrand(t, s.errand.id, "expired");
      await addReport(t, { errandId: s.errand.id, side: "target", kind: "late", text: "这是阿默的转述" });
    });
    // Y's report row younger than X's line: the line is delivered first.
    await db.query("update errand_deliveries set created_at = now() + interval '1 minute' where errand_id = $1 and kind = 'report'", [s.errand.id]);
    await deliver({ db, log }, s.errand.id);
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.own, s.y])).toBe(0);
    const yOwn = await own(s.y);
    expect((await db.query("select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and body ->> 'report' = 'true'", [yOwn])).rows).toEqual([
      { sender_id: s.y, text: "这是阿默的转述" },
    ]);
  });
});

describe("finding I10 (ruling 9): errands switched off", () => {
  test("nothing leaves the outbox", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    expect(await deliver({ db, log, config: config({ enabled: false, crossOwner: false }) }, s.errand.id)).toBe(0);
    expect(await count("messages where conversation_id = $1 and kind = 'system'", [s.own])).toBe(0);
  });

  test("a card stays readable as history with nothing to do: no countdown, the vault card closed", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    await db.query("update errands set opening_text = $2, hold_until = $3 where id = $1", [s.errand.id, OPENING, new Date(Date.now() + 10_000)]);
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" });
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 });
    });
    await deliver({ db, log }, s.errand.id);
    const msgs = (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 order by m.seq`, [s.own])).rows.map(toStored).filter((m) => m.kind === "system");
    const off = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: false, crossOwner: false } };
    const wire = (await toWireForReaders(db, [a.id], msgs, off)).get(a.id)!;
    expect(wire.find((m) => m.system?.event === "errand")!.system!.card).toMatchObject({ state: "holding", opening: OPENING, holdUntil: null });
    expect(wire.find((m) => m.system?.event === "errand_vault")!.system!.card).toMatchObject({ open: false });
  });
});

describe("finding 5: what the sweep (A12) heals from is durable", () => {
  test("a delivery whose message committed and was never published keeps a mark until it is; a delivery published leaves none", async () => {
    const s = await seedErrand(app, { a, b, state: "holding" });
    await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
    // The process dies after the commit, before publishing:
    const stored = (await db.tx((t) => deliverCardIn(t, s.errand.id)))!;
    expect(await count("errand_marks where key = $1", [`errand-unpublished:${stored.deliveryId}`])).toBe(1);
    await publishDelivered({ db, log, conversations: app.deps.conversations }, [stored.message], [stored.deliveryId]);
    expect(await count("errand_marks where starts_with(key, 'errand-unpublished:')")).toBe(0);
    await db.tx(async (t) => {
      await addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "vault", n: 0 });
      await endErrand(t, s.errand.id, "withdrawn");
    });
    expect(await deliver({ db, log, conversations: app.deps.conversations }, s.errand.id)).toBe(2);
    expect(await count("errand_marks where starts_with(key, 'errand-unpublished:')")).toBe(0);
  });
});

describe("ruling 10: an ending of access that cancels an errand's queued run ends that errand in the same transaction", () => {
  async function answerQueued(): Promise<SeededErrand> {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer"));
    expect(await count("agent_runs where errand_id = $1 and status = 'queued'", [s.errand.id])).toBe(1);
    return s;
  }

  test("endGrants (B removes X from Y) → the errand ended declined, A's line, only reports can run", async () => {
    const s = await answerQueued();
    await db.tx((t) => endGrants(t, { agentId: s.y, subjectIds: [s.x] }, "removed"));
    await endDeferred({ db }, s.errand.id);
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ code: "declined" }]);
    expect(await count("agent_runs where errand_id = $1 and status = 'queued' and errand_step <> 'report'", [s.errand.id])).toBe(0);
  });

  test("interruptOthersRuns (the operator disables Y) → the errand ended declined", async () => {
    const s = await answerQueued();
    await db.tx((t) => interruptOthersRuns(t, s.y));
    await endDeferred({ db }, s.errand.id);
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "declined" });
  });
});
