import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { saidSha256 } from "../src/errands/askback.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { askPerson } from "../src/errands/to-person.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { pinToPerson } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

pinToPerson();

/**
 * An errand to a person, task R3 A (the third real-model run, tester's s07): ONE reply target per friend at any moment.
 *  1. The owner's reply under the report of a card that is still answerable (settled inside its lifetime) is a SUPPLEMENT on that card,
 *     reopening it — never a new card. A card really closed (ended, past its lifetime) still leads to a new card.
 *  2. A fresh named ask while a card to that friend is settled-but-answerable: the new card is made; the old one CLOSES in the
 *     transaction that posts the new opening (no line, no report for it).
 *  3. At most one answerable card per (owner, friend): where P's reply is admitted, the newest wins and an older settled one is closed.
 * Driven through the app's worker, errands service and judge seams (as errands-r2-person-card). Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic(
    { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, holdSeconds: 10, intentAt: 0.5, sweepMs: 3_600_000 }) },
    { social: { enabled: true }, judge: JUDGE },
  ),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

let route: keyof typeof ROUTE_QUESTION.options = "reply";
const choice = (options: Record<string, string>, top: string, p: number): Record<string, number> => {
  const keys = Object.keys(options);
  return Object.fromEntries(keys.map((k) => [k, k === top ? p : (1 - p) / (keys.length - 1)]));
};
function answers(_state: string, questions: readonly { key: string; type: string }[]): ScriptedAnswers {
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    if (q.key === "intent") out.intent = choice(INTENT_QUESTION.options, "ask_contact", 0.9);
    else if (q.key === "next") out.next = choice(ROUTE_QUESTION.options, route, 0.9);
    else if (q.key === "continues") out.continues = Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? 0.97 : o === "ack_only" ? 0.03 : 0]));
    else if (q.key === "consults") out.consults = route === "owner" ? 0.9 : 0.05;
    else if (q.key.startsWith("reveals")) out[q.key] = 0.1;
    else if (q.type !== "choice") out[q.key] = 0.05;
  }
  return out;
}

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };

beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  route = "reply";
  a = await signUp(app, "r3alice");
  zhou = await signUp(app, "r3zhou");
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

afterEach(() => expect(gateway.pending()).toBe(0));

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
};
async function runWith(text: string): Promise<boolean> {
  gateway.reply(text);
  const ran = await app.agentWorker.runOnce();
  await idle();
  return ran;
}
const ownSay = (sender: string, text: string, txn: string, extra: Record<string, unknown> = {}) =>
  db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, sender, "text", { text, ...extra }, txn)).seq);
  });

const T0 = Date.now();
const postDeps = (at = T0 + 10_000): PostDeps => ({
  db,
  config: app.deps.config,
  log: app.log,
  now: () => at,
  conversations: app.deps.conversations,
  social: app.deps.social,
  afterCommit: (id, o) => app.deps.errands.afterCommit(id, o),
});

/** A card of `agent`'s to 小周, held and then posted (the opening's real post): its id and S. */
async function openCard(agent: { id: string; own: string } = x, opening = "小周你好，我是阿丽的 Agent 小助，阿丽想问你周六能不能借相机？"): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, agent.id, zhou.id, agent.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  const seq = await db.tx(async (t) => {
    await lockConversation(t, agent.own);
    return Number((await insertMessage(t, agent.own, a.id, "text", { text: "帮我问问小周能不能借相机" }, `r3-raw-${id}`)).seq);
  });
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [agent.own, agent.id, a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $5, 'started', $3, 0, $4)",
    [agent.own, seq, id, zhou.id, askRun],
  );
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, opening, new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: agent.id, kind: "card" }));
  await deliver({ db, log: app.log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

let txn = 0;
const send = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `r3-r-${++txn}`, errandReplyOf: id });
  await idle();
  return res.status;
};
const reply = async (id: string, s: string, text: string) => expect(await send(id, s, text)).toBe(201);

const errandRow = async (id: string) =>
  (await db.query("select state, end_reason, consulting from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const reportsTo = async (id: string) =>
  (await db.query<{ text: string }>(
    "select m.body ->> 'text' as text from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq",
    [id],
  )).rows.map((r) => r.text);
const linesTo = async (id: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [id])).rows.map((r) => r.code);
async function cardOf(errandId: string, own = x.own): Promise<Record<string, unknown>> {
  const page = await api(app, a, "GET", `/api/conversations/${own}/messages?limit=100`);
  const m = (page.json.messages as Array<{ system?: { event: string; errandId?: string; card?: Record<string, unknown> } }>).find(
    (m) => m.system?.event === "errand" && m.system.errandId === errandId,
  );
  return m!.system!.card ?? {};
}
const syncOf = async (who: Actor, s: string) => {
  const res = await api(app, who, "GET", "/api/sync");
  return ((res.json.conversations as Array<{ id: string; errand?: Record<string, unknown> }>).find((c) => c.id === s)?.errand ?? null) as Record<string, unknown> | null;
};
const lifetimeMs = () => app.deps.config.errands.lifetimeHours * 3_600_000;
const tagOf = async (s: string, text: string) =>
  (await db.query<{ tag: string | null }>("select errand_reply_of as tag from messages where conversation_id = $1 and body ->> 'text' = $2", [s, text])).rows.map((r) => r.tag);
/** A's person cards to 小周 that P can answer now: `open`, or `done`, inside the lifetime — the invariant counts at most one. */
const answerable = async () =>
  (await db.query<{ id: string }>(
    `select id from errands where owner_id = $1 and target_id = $2 and target_kind = 'person' and state in ('open', 'done')
        and opened_at + make_interval(hours => $3) > now() order by created_at`,
    [a.id, zhou.id, app.deps.config.errands.lifetimeHours],
  )).rows.map((r) => r.id);

/** A card X settled: P said yes, X's post routed `done`, X's final delivered to A (the s07 Saturday card). */
async function settled(agent: { id: string; own: string } = x): Promise<{ id: string; s: string }> {
  const card = await openCard(agent);
  await reply(card.id, card.s, "周六可以，中午来拿。");
  route = "done";
  expect(await runWith("好的，周六中午见。")).toBe(true);
  expect((await errandRow(card.id)).state).toBe("done");
  expect(await runWith("小周说周六中午可以来拿相机。")).toBe(true);
  expect(await reportsTo(card.id)).toHaveLength(1);
  route = "reply";
  return card;
}

/** The ask tool as the app's errands service would call it for one of A's turns in X's own conversation (judge and continuation: yes). */
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const tool = () => createAskTool({ db, judge, config: app.deps.config, log, askPerson, continues: async () => "yes" });
/** A's turn (`text`, quoting `replyToSeq` when given) and the tool's answer for it. */
async function turn(text: string, replyToSeq?: number) {
  const seq = await ownSay(a.id, text, `r3-turn-${++txn}`, replyToSeq === undefined ? {} : { replyToSeq });
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  return tool()({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
}
const errandsOfA = async () => (await db.query<{ id: string }>("select id from errands where owner_id = $1 order by created_at", [a.id])).rows.map((r) => r.id);
const extensionsOf = async (id: string) => (await db.query<{ revision: number }>("select revision from errand_extensions where errand_id = $1", [id])).rows;

describe("R3 A1: the owner's reply under the report of a card still answerable is a supplement on that card", () => {
  test("s07: Saturday settled, 「那就改到周日」 under its report → the same card, reopened, a supplement staged; no new card", async () => {
    const sat = await settled();
    const before = await errandsOfA();
    const got = await turn("那就改到周日");
    expect(got.state).toBe("extended");
    expect(await errandsOfA()).toEqual(before);
    expect(await errandRow(sat.id)).toMatchObject({ state: "open" });
    expect(await extensionsOf(sat.id)).toHaveLength(1);
    expect(await answerable()).toEqual([sat.id]);
    // A's card reads it open (the friend can answer, the supplement goes there); P's sync reads it open too.
    expect(await cardOf(sat.id)).toMatchObject({ state: "open" });
    expect(await syncOf(zhou, sat.s)).toMatchObject({ id: sat.id, state: "open" });
  });

  test("quoting the report works the same: extended on that card", async () => {
    const sat = await settled();
    const rep = (await db.query<{ seq: string }>(
      "select m.seq::text as seq from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq desc limit 1",
      [sat.id],
    )).rows[0]!.seq;
    expect((await turn("那就改到周日", Number(rep))).state).toBe("extended");
    expect(await errandsOfA()).toHaveLength(1);
  });

  test("control: a card past its lifetime is closed — the reply under its report makes a NEW card, as today", async () => {
    const sat = await settled();
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [sat.id, new Date(Date.now() - lifetimeMs() - 60_000)]);
    expect((await turn("那就改到周日")).state).toBe("started");
    expect(await errandsOfA()).toHaveLength(2);
    expect(await errandRow(sat.id)).toMatchObject({ state: "done" });
  });

  test("control: a card the owner ended — the reply under its report makes a NEW card, as today", async () => {
    const sat = await settled();
    expect((await api(app, a, "POST", `/api/errands/${sat.id}/end`, {})).status).toBe(200);
    await idle();
    expect((await turn("那就改到周日")).state).toBe("started");
    expect(await errandsOfA()).toHaveLength(2);
  });
});

describe("R3 A2: a fresh named ask while a card is settled-but-answerable — the new card's post closes the old one", () => {
  test("askPerson (no binding) beside a settled card: a new card is made, as today", async () => {
    await settled();
    const seq = await ownSay(a.id, "再问问小周周日能不能借相机", `r3-named-${++txn}`);
    const runId = (await db.query<{ id: string }>(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
      [x.own, x.id, a.id],
    )).rows[0]!.id;
    const out = await askPerson(
      { db, config: app.deps.config, log },
      {
        ownerId: a.id,
        agentId: x.id,
        personId: zhou.id,
        ownConversationId: x.own,
        runId,
        maxSeq: seq,
        callSeqs: [seq],
        redecide: async () => ({ outcome: "person", id: zhou.id }),
        record: { v: 2, reason: "none", strong: true, saidSha256: saidSha256("再问问小周周日能不能借相机"), turns: 1, asked: [], mapped: [], keys: [] },
      },
    );
    expect(out.state).toBe("started");
    expect(await errandsOfA()).toHaveLength(2);
  });

  test("the s07 sequence: Sunday's card posted → Saturday's closed in that commit, ONE answerable card, the two cards read differently", async () => {
    const sat = await settled();
    const linesBefore = await linesTo(sat.id);
    const sun = await openCard(x, "小周你好，我是阿丽的 Agent 小助，阿丽想改成周日借相机，可以吗？");
    expect(sun.s).toBe(sat.s);
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    // No line and no report is written for it: the new question takes its place.
    expect(await linesTo(sat.id)).toEqual(linesBefore);
    expect(await reportsTo(sat.id)).toHaveLength(1);
    expect(await answerable()).toEqual([sun.id]);
    // The owner's two cards: Saturday's closed (not 已办完: `answered` false, reason cancelled), Sunday's open.
    expect(await cardOf(sat.id)).toMatchObject({ state: "ended", answered: false });
    expect(await cardOf(sun.id)).toMatchObject({ state: "open" });
    // The friend's S carries the newer card; a reply to Saturday's is refused (its card reads 这个问题已经结束), one to Sunday's goes there.
    expect(await syncOf(zhou, sun.s)).toMatchObject({ id: sun.id, state: "open" });
    expect(await send(sat.id, sat.s, "周六那个呢")).toBe(409);
    await reply(sun.id, sun.s, "周日也行");
    expect(await tagOf(sun.s, "周日也行")).toEqual([sun.id]);
    expect(await runWith("好的，周日见。")).toBe(true);
  });

  test("control: an old card past its lifetime is left as it is (done: it closed after an answer)", async () => {
    const sat = await settled();
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [sat.id, new Date(Date.now() - lifetimeMs() - 60_000)]);
    await openCard();
    expect(await errandRow(sat.id)).toMatchObject({ state: "done" });
  });
});

describe("R3 A3: where P's reply is admitted, at most one card per (owner, friend) is answerable — the newest wins", () => {
  /** The state the third run left (before R3): Saturday settled and still inside its lifetime beside Sunday's posted card, same S. */
  async function both(): Promise<{ sat: { id: string; s: string }; sun: { id: string; s: string } }> {
    const sat = await settled();
    const sun = await openCard();
    await db.query("update errands set state = 'done', end_reason = null, ended_by = null, ended_at = null where id = $1", [sat.id]);
    return { sat, sun };
  }

  test("P replies with the older card's id: admitted to the newer (tagged there), the older closed — never an error to P", async () => {
    const { sat, sun } = await both();
    await reply(sat.id, sat.s, "周日中午我在家");
    expect(await tagOf(sat.s, "周日中午我在家")).toEqual([sun.id]);
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    expect(await answerable()).toEqual([sun.id]);
    expect(await runWith("好的，周日中午见。")).toBe(true);
  });

  test("P replies with the newer card's id: admitted there, the older one closed too", async () => {
    const { sat, sun } = await both();
    await reply(sun.id, sun.s, "周日可以");
    expect(await tagOf(sun.s, "周日可以")).toEqual([sun.id]);
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended" });
    expect(await answerable()).toEqual([sun.id]);
    expect(await cardOf(sat.id)).toMatchObject({ state: "ended", answered: false });
    expect(await runWith("好的。")).toBe(true);
  });

  test("two Agents of A's, each with a settled card to 小周 in its own S: a reply to the older is refused and closes it; the newer stays", async () => {
    const created = await mustCreateAgent(app, a, { handle: "xb", name: "小帮", model: { source: "site", id: "fast" }, persona: "我是小帮。" });
    const x2 = { id: created.id as string, own: created.conversationId as string };
    const old = await settled();
    const sun = await openCard(x2);
    // (Both settled — what no post after R3 leaves, written straight.)
    await db.query("update errands set state = 'done', end_reason = null, ended_by = null, ended_at = null where id = $1", [old.id]);
    await db.query("update errands set state = 'done', end_seq = 1 where id = $1", [sun.id]);
    expect(await send(old.id, old.s, "还要借吗")).toBe(409);
    expect(await errandRow(old.id)).toMatchObject({ state: "ended" });
    expect(await errandRow(sun.id)).toMatchObject({ state: "done" });
    expect(await answerable()).toEqual([sun.id]);
  });
});
