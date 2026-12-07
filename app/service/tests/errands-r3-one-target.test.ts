import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { saidSha256 } from "../src/errands/askback.ts";
import { BUILT } from "../src/errands/basis.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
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
 * An errand to a person, task R3 A (the third real-model run, tester's s07): ONE reply target per friend at any moment — under one life
 * (docs/design/2026-12-08-person-card-one-life.md §5, §7: this file's R3 groups replaced) by migration 086's index alone:
 *  1. The owner's reply under the report of an OPEN card (X answered, the card still open) is a SUPPLEMENT on that card — never a new
 *     card. A card really closed (ended by its owner, closed by its deadline) leads to a new card.
 *  2. A fresh named ask while a card to that friend is open extends it (the same Agent) or is `busy` (another Agent of A's): never a
 *     second card, never a supersede.
 *  3. P replying with an old (closed) card's id never revives it.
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
/** A's person cards to 小周 that P can answer now (one life: `open`, inside its deadline) — 086's index allows at most one. */
const answerable = async () =>
  (await db.query<{ id: string }>(
    `select id from errands where owner_id = $1 and target_id = $2 and target_kind = 'person' and state = 'open'
        and coalesce(person_last_at, opened_at) + make_interval(hours => $3) > now() order by created_at`,
    [a.id, zhou.id, app.deps.config.errands.lifetimeHours],
  )).rows.map((r) => r.id);

/** One life (§2): the s07 Saturday card — P said yes, X's post routed `done`; the card stays OPEN, X's interim delivered to A. */
async function answeredByX(agent: { id: string; own: string } = x): Promise<{ id: string; s: string }> {
  const card = await openCard(agent);
  await reply(card.id, card.s, "周六可以，中午来拿。");
  route = "done";
  expect(await runWith("好的，周六中午见。")).toBe(true);
  expect((await errandRow(card.id)).state).toBe("open");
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
/** A fresh named ask of `agent`'s to 小周 (no binding to a report), through `askPerson` itself. */
async function namedAsk(agent: { id: string; own: string }, text: string) {
  const seq = await db.tx(async (t) => {
    await lockConversation(t, agent.own);
    return Number((await insertMessage(t, agent.own, a.id, "text", { text }, `r3-named-${++txn}`)).seq);
  });
  const runId = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [agent.own, agent.id, a.id],
  )).rows[0]!.id;
  return askPerson(
    { db, config: app.deps.config, log },
    {
      ownerId: a.id,
      agentId: agent.id,
      personId: zhou.id,
      ownConversationId: agent.own,
      runId,
      maxSeq: seq,
      callSeqs: [seq],
      redecide: async () => ({ outcome: "person", id: zhou.id }),
      record: { v: 2, reason: "none", strong: true, saidSha256: saidSha256(text), turns: 1, asked: [], mapped: [], keys: [] },
    },
  );
}
const errandsOfA = async () => (await db.query<{ id: string }>("select id from errands where owner_id = $1 order by created_at", [a.id])).rows.map((r) => r.id);
const extensionsOf = async (id: string) => (await db.query<{ revision: number }>("select revision from errand_extensions where errand_id = $1", [id])).rows;
const sweepNow = () => sweep({ db, config: app.deps.config, log, post: async () => {}, notesPass: () => {}, built: BUILT });

describe("one life §5: the owner's reply under the report of an open card is a supplement on that card", () => {
  test("s07: X answered Saturday, 「那就改到周日」 under its report → the same open card, a supplement staged; no new card", async () => {
    const sat = await answeredByX();
    const before = await errandsOfA();
    const got = await turn("那就改到周日");
    expect(got).toMatchObject({ state: "extended", reason: "staged" });
    expect(await errandsOfA()).toEqual(before);
    expect(await errandRow(sat.id)).toMatchObject({ state: "open" });
    expect(await extensionsOf(sat.id)).toHaveLength(1);
    expect(await answerable()).toEqual([sat.id]);
    expect(await cardOf(sat.id)).toMatchObject({ state: "open", close: null });
    expect(await syncOf(zhou, sat.s)).toMatchObject({ id: sat.id, state: "open", close: null });
  });

  // (Kept from R3, re-pointed to an open card X answered.)
  test("quoting the report works the same: extended on that card", async () => {
    const sat = await answeredByX();
    const rep = (await db.query<{ seq: string }>(
      "select m.seq::text as seq from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq desc limit 1",
      [sat.id],
    )).rows[0]!.seq;
    expect((await turn("那就改到周日", Number(rep))).state).toBe("extended");
    expect(await errandsOfA()).toHaveLength(1);
  });

  // (Kept from R3, re-pointed: a card past its deadline is closed by the sweep — never `done`.)
  test("control: a card closed by its deadline — the reply under its report makes a NEW card", async () => {
    const sat = await answeredByX();
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [sat.id, new Date(Date.now() - lifetimeMs() - 60_000)]);
    await sweepNow();
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended", end_reason: "expired" });
    expect((await turn("那就改到周日")).state).toBe("started");
    expect(await errandsOfA()).toHaveLength(2);
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended" });
  });

  // (Kept from R3, re-pointed to an open card X answered.)
  test("control: a card the owner ended — the reply under its report makes a NEW card", async () => {
    const sat = await answeredByX();
    expect((await api(app, a, "POST", `/api/errands/${sat.id}/end`, {})).status).toBe(200);
    await idle();
    expect((await turn("那就改到周日")).state).toBe("started");
    expect(await errandsOfA()).toHaveLength(2);
  });
});

describe("one life §5: one card per pair — a fresh named ask while a card is open never makes a second card", () => {
  test("the same Agent: extended on the open card, nothing superseded", async () => {
    const sat = await answeredByX();
    const out = await namedAsk(x, "再问问小周周日能不能借相机");
    expect(out).toMatchObject({ state: "extended", reason: "staged", errandId: sat.id });
    expect(await errandsOfA()).toEqual([sat.id]);
    expect(await errandRow(sat.id)).toMatchObject({ state: "open", end_reason: null });
    expect(await answerable()).toEqual([sat.id]);
  });

  test("another Agent of A's: `busy`, naming the Agent that is asking — nothing written, the open card untouched", async () => {
    const created = await mustCreateAgent(app, a, { handle: "xb", name: "小帮", model: { source: "site", id: "fast" }, persona: "我是小帮。" });
    const x2 = { id: created.id as string, own: created.conversationId as string };
    const sat = await answeredByX();
    const out = await namedAsk(x2, "帮我问问小周周日能不能借相机");
    expect(out).toMatchObject({ state: "busy", busyAgentId: x.id });
    expect(await errandsOfA()).toEqual([sat.id]);
    expect(await errandRow(sat.id)).toMatchObject({ state: "open" });
  });
});

describe("one life (kept from R3): P replying with an old card's id never revives it", () => {
  test("the old card ended, a new card open in the same S: a reply with the old id is refused `errand_closed`, the old stays closed; the new one answers", async () => {
    const sat = await answeredByX();
    expect((await api(app, a, "POST", `/api/errands/${sat.id}/end`, {})).status).toBe(200);
    await idle();
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [sat.s]);
    const sun = await openCard(x, "小周你好，我是阿丽的 Agent 小助，阿丽想改成周日借相机，可以吗？");
    expect(sun.s).toBe(sat.s);
    expect(await send(sat.id, sat.s, "周六那个呢")).toBe(409);
    expect(await tagOf(sat.s, "周六那个呢")).toEqual([]);
    expect(await errandRow(sat.id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    expect(await answerable()).toEqual([sun.id]);
    expect(await cardOf(sat.id)).toMatchObject({ state: "ended", close: "ended_self" });
    expect(await syncOf(zhou, sun.s)).toMatchObject({ id: sun.id, state: "open", close: null });
    await reply(sun.id, sun.s, "周日也行");
    expect(await tagOf(sun.s, "周日也行")).toEqual([sun.id]);
    expect(await runWith("好的，周日见。")).toBe(true);
  });

  test("a legacy `done` card (097's legacy-closed) is never answerable: a reply with its id is refused, it stays done", async () => {
    const sat = await answeredByX();
    await db.query("update errands set state = 'done', next_side = null where id = $1", [sat.id]);
    expect(await send(sat.id, sat.s, "还要借吗")).toBe(409);
    expect(await errandRow(sat.id)).toMatchObject({ state: "done" });
    expect(await answerable()).toEqual([]);
  });
});
