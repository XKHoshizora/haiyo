import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery } from "../src/errands/store.ts";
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
 * An errand to a person, task R2 B (testers' s04, s05, s06, s11): a person card shows ONE state to its owner while the friend can still
 * answer. From the opening's post until the card closes, A's card in A–X and A's `errand` in S read open, with its time (`expiresAt` on
 * A's card too); A may end it and write in S while it is open, whatever X's post was routed; no closing line 「已办完」 is written while
 * it is open; one life (2026-12-08 §6): `close` says how it closed. Driven through the app's worker, errands service and judge seams (as
 * errands-r-person). Synthetic data.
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
  a = await signUp(app, "r2alice");
  zhou = await signUp(app, "r2zhou");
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
const ownSay = (sender: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, sender, "text", { text }, txn)).seq);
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
const OPENING = "小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末一起去爬山，你方便吗？";

/** A posted card of X's to 小周: open in S. Its id and S. */
async function openCard(): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, zhou.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  const seq = await ownSay(a.id, "帮我问问小周这周末要不要一起去爬山", `r2-raw-${id}`);
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [x.own, x.id, a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $5, 'started', $3, 0, $4)",
    [x.own, seq, id, zhou.id, askRun],
  );
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log: app.log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

let txn = 0;
const send = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `r2-r-${++txn}`, errandReplyOf: id });
  await idle();
  return res.status;
};
const reply = async (id: string, s: string, text: string) => expect(await send(id, s, text)).toBe(201);
let n = 0;
const aSend = async (s: string, text: string) => (await api(app, a, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `r2-a-${++n}` })).status;
const end = async (id: string) => {
  const status = (await api(app, a, "POST", `/api/errands/${id}/end`, {})).status;
  await idle();
  return status;
};

const errandRow = async (id: string) =>
  (await db.query("select state, end_reason, consulting, next_side from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const queuedIn = async (s: string) =>
  (await db.query<{ step: string | null; report: string | null }>(
    "select errand_step as step, errand_report as report from agent_runs where conversation_id = $1 and agent_id = $2 and status = 'queued' order by created_at, id",
    [s, x.id],
  )).rows;
const reportsTo = async (id: string) =>
  (await db.query<{ text: string }>(
    "select m.body ->> 'text' as text from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq",
    [id],
  )).rows.map((r) => r.text);
const linesTo = async (id: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [id])).rows.map((r) => r.code);
async function cardOf(errandId: string): Promise<Record<string, unknown>> {
  const page = await api(app, a, "GET", `/api/conversations/${x.own}/messages?limit=100`);
  const m = (page.json.messages as Array<{ system?: { event: string; errandId?: string; card?: Record<string, unknown> } }>).find(
    (m) => m.system?.event === "errand" && m.system.errandId === errandId,
  );
  return m!.system!.card ?? {};
}
const syncOf = async (who: Actor, s: string) => {
  const res = await api(app, who, "GET", "/api/sync");
  return ((res.json.conversations as Array<{ id: string; errand?: Record<string, unknown> }>).find((c) => c.id === s)?.errand ?? null) as Record<string, unknown> | null;
};
const openedAt = async (id: string) => (await db.query<{ at: Date }>("select opened_at as at from errands where id = $1", [id])).rows[0]!.at.getTime();
const lifetimeMs = () => app.deps.config.errands.lifetimeHours * 3_600_000;

/** A card consulting A: P asked what only A can decide, X passed it on, X's interim delivered to A. */
async function consulting(): Promise<{ id: string; s: string }> {
  const card = await openCard();
  await reply(card.id, card.s, "油钱怎么分？");
  route = "owner";
  expect(await runWith("这个我得问问阿丽，我转告她后再回复你。")).toBe(true);
  expect(await runWith("小周问油钱怎么分。")).toBe(true);
  expect(await errandRow(card.id)).toMatchObject({ consulting: null });
  expect(await reportsTo(card.id)).toHaveLength(1);
  route = "reply";
  return card;
}

/** One life (§2): P said yes, X's post routed `done` — the card stays OPEN; X's interim delivered to A. */
async function answeredByX(): Promise<{ id: string; s: string }> {
  const card = await openCard();
  await reply(card.id, card.s, "周六可以，几点？");
  route = "done";
  expect(await runWith("好的，周六见。")).toBe(true);
  expect((await errandRow(card.id)).state).toBe("open");
  expect(await runWith("小周说周六可以。")).toBe(true);
  expect(await reportsTo(card.id)).toHaveLength(1);
  route = "reply";
  return card;
}

// One life (design 2026-12-08 §6, §7: replaces R2 B's `answered` and its `done`-inside-lifetime cases) — A reads ONE state while the card
// is open, whatever X's post was routed, and once it closes how it closed (`close`); P reads only that it closed.
describe("one life: the wire A reads of a person card — open until its one close, then how it closed", () => {
  test("an open card: A's card carries `targetKind`, its time (`expiresAt`, the opening's post + the lifetime) and `close` null", async () => {
    const { id, s } = await openCard();
    const card = await cardOf(id);
    const at = (await openedAt(id)) + lifetimeMs();
    expect(card).toMatchObject({ state: "open", targetKind: "person", close: null });
    expect(card).not.toHaveProperty("answered");
    expect(Date.parse(card.expiresAt as string)).toBe(at);
    expect(await syncOf(a, s)).toMatchObject({ id, state: "open", close: null });
  });

  test("after X's interim to A (a question for A): still open, `close` null — on A's card and A's sync", async () => {
    const { id, s } = await consulting();
    expect(await cardOf(id)).toMatchObject({ state: "open", close: null });
    expect(await syncOf(a, s)).toMatchObject({ state: "open", close: null });
  });

  test("after X's done-routed post: no closing line 「已办完」; the card reads open with its time ahead", async () => {
    const { id, s } = await answeredByX();
    expect(await linesTo(id)).toEqual([]);
    const card = await cardOf(id);
    expect(card).toMatchObject({ state: "open", close: null });
    expect(Date.parse(card.expiresAt as string)).toBeGreaterThan(Date.now());
    expect(await syncOf(a, s)).toMatchObject({ state: "open", close: null });
  });

  test("P answers again: A's card and A's sync read it open; X's next done-routed post reaches A as a further report", async () => {
    const { id, s } = await answeredByX();
    await reply(id, s, "对了，我带帐篷，要几顶？");
    expect(await cardOf(id)).toMatchObject({ state: "open", close: null });
    expect(await syncOf(a, s)).toMatchObject({ state: "open", close: null });
    route = "done";
    expect(await runWith("一顶就够，我也转告阿丽。")).toBe(true);
    expect(await runWith("小周后来说他会带一顶帐篷。")).toBe(true);
    expect(await reportsTo(id)).toHaveLength(2);
  });

  test("A's 结束 after X answered closes it for P — no repeated report; A reads `ended_self`, P only `closed`", async () => {
    const { id, s } = await answeredByX();
    expect(await end(id)).toBe(200);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "cancelled" });
    expect(await queuedIn(s)).toEqual([]);
    expect(await reportsTo(id)).toHaveLength(1);
    expect(await send(id, s, "还在吗")).toBe(409);
    expect(await cardOf(id)).toMatchObject({ state: "ended", reason: "cancelled", close: "ended_self" });
    expect(await syncOf(a, s)).toMatchObject({ state: "ended", close: "ended_self" });
    expect(await syncOf(zhou, s)).toMatchObject({ state: "ended", close: "closed" });
    expect(await linesTo(id)).toContain("ended_self");
  });

  test("A's 结束 after P said more: `ended_self`, never 已办完", async () => {
    const { id, s } = await answeredByX();
    await reply(id, s, "对了，我带帐篷");
    expect(await end(id)).toBe(200);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
    expect(await cardOf(id)).toMatchObject({ state: "ended", close: "ended_self" });
    expect(await syncOf(a, s)).toMatchObject({ state: "ended", close: "ended_self" });
  });

  test("A's 结束 on an open card before any report: `ended_self` (its own line 已结束 stands)", async () => {
    const { id, s } = await openCard();
    expect(await end(id)).toBe(200);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
    expect(await cardOf(id)).toMatchObject({ state: "ended", close: "ended_self" });
    expect(await linesTo(id)).toContain("ended_self");
  });

  test("P's 不回答 after P replied: closed by P — `ended_other` (「{P} 结束了这次提问。」), never 已办完", async () => {
    const { id, s } = await consulting();
    expect((await api(app, zhou, "POST", `/api/errands/${id}/decline`, {})).status).toBe(200);
    await idle();
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
    expect(await cardOf(id)).toMatchObject({ state: "ended", close: "ended_other" });
  });

  test("A may write in S on a card X answered while it is open: admitted, tagged; the card stays open", async () => {
    const { id, s } = await answeredByX();
    expect(await aSend(s, "带两顶吧")).toBe(201);
    await idle();
    expect((await db.query("select errand_reply_of as tag from messages where conversation_id = $1 and sender_id = $2 and body ->> 'text' = '带两顶吧'", [s, a.id])).rows).toEqual([{ tag: id }]);
    expect((await errandRow(id)).state).toBe("open");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
  });

  test("past its deadline (before the sweep) the card is closed: A's 结束 answered as done and the card closed by its deadline (review #7), A's words go by the pair's rule, its time passed", async () => {
    const { id, s } = await answeredByX();
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [id, new Date(Date.now() - lifetimeMs() - 60_000)]);
    expect(await end(id)).toBe(200);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired" });
    expect(await aSend(s, "还在吗")).not.toBe(201);
    const card = await cardOf(id);
    expect(Date.parse(card.expiresAt as string)).toBeLessThan(Date.now());
  });
});
