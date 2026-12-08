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
 * An errand to a person, task R (etp-R-prompt.md; what twelve real-model conversations on the acceptance site showed), R1 — a person card
 * never waits on the owner and never locks the friend out: (a) a card consulting A holds nothing, (b) one life (replacing R1b): a card X
 * answered stays open until its one close (later words reach A as reports), (c) no report is told twice. Driven through the app's own
 * worker, errands service and judge seams, as the integrated fix round's suite drives them. `BUILT.toPerson` pinned for this file.
 * Synthetic data.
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
  a = await signUp(app, "rpalice");
  zhou = await signUp(app, "rpzhou");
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
  const seq = await ownSay(a.id, "帮我问问小周这周末要不要一起去爬山", `rp-raw-${id}`);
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
/** P's tagged reply through the send route: its status. */
const send = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `rp-r-${++txn}`, errandReplyOf: id });
  await idle();
  return res.status;
};
const reply = async (id: string, s: string, text: string) => expect(await send(id, s, text)).toBe(201);

const errandRow = async (id: string) =>
  (await db.query("select state, end_reason, consulting, next_side from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const xPosts = async (s: string) =>
  (await db.query<{ text: string; tag: string | null }>(
    "select body ->> 'text' as text, errand_reply_of as tag from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq",
    [s, x.id],
  )).rows;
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
const owedOf = async (id: string) =>
  (await db.query<{ kind: string }>("select kind from errand_owed where errand_id = $1 order by kind", [id])).rows.map((r) => r.kind);

describe("R1a: a card consulting A holds nothing", () => {
  test("P's reply while A is consulted gets X's step exactly as on a card that is not consulting; the card stays marked consulting for A", async () => {
    const { id, s } = await consulting();
    await reply(id, s, "其实我只有周六下午有空");
    expect(await queuedIn(s)).toEqual([{ step: "step", report: null }]);
    expect(await runWith("好的，下午也行，我跟阿丽说一声。")).toBe(true);
    expect((await xPosts(s)).at(-1)).toEqual({ text: "好的，下午也行，我跟阿丽说一声。", tag: id });
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null });
    expect((await syncOf(a, s))?.consulting ?? null).toBeNull();
  });
});

// One life (design 2026-12-08 §2, §6, §7: replaces R1b's "a card X settled stays answerable") — a card is open until its one close,
// whatever X's post was routed: never `done`, never reopened; what X's done-routed post owes A is an interim report.
describe("one life: a card X answered stays open until its one close", () => {
  test("after X's done-routed post the card is open on both sides; P's tagged reply is admitted, X answers, A gets a further report; no line", async () => {
    const { id, s } = await answeredByX();
    const p = await syncOf(zhou, s);
    expect(p).toMatchObject({ id, state: "open", targetKind: "person", close: null });
    expect(Date.parse(p!.expiresAt as string)).toBeGreaterThan(Date.now());
    expect(await syncOf(a, s)).toMatchObject({ state: "open", close: null });
    await reply(id, s, "对了，我带帐篷，要几顶？");
    expect(await queuedIn(s)).toEqual([{ step: "step", report: null }]);
    expect(await cardOf(id)).toMatchObject({ state: "open", close: null });
    route = "done";
    expect(await runWith("一顶就够，我也转告阿丽。")).toBe(true);
    expect((await xPosts(s)).at(-1)).toEqual({ text: "一顶就够，我也转告阿丽。", tag: id });
    expect(await queuedIn(s)).toEqual([{ step: "report", report: "interim" }]);
    expect(await runWith("小周后来说他会带一顶帐篷。")).toBe(true);
    const reports = await reportsTo(id);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain("帐篷");
    expect(await errandRow(id)).toMatchObject({ state: "open" });
    // No line along the way: nothing closed.
    expect(await linesTo(id)).toEqual([]);
  });

  test("X's plain reply on the answered card: no report owed, no final, no line — and P can still answer", async () => {
    const { id, s } = await answeredByX();
    await reply(id, s, "我会准时到");
    expect(await runWith("好，到时见。")).toBe(true);
    // (A plain `reply` route owes A nothing — §2; P's words reach A with the next report or the final.)
    expect(await owedOf(id)).toEqual([]);
    expect(await reportsTo(id)).toHaveLength(1);
    expect(await linesTo(id)).toEqual([]);
    expect(await errandRow(id)).toMatchObject({ state: "open" });
    await reply(id, s, "还有，我带零食");
    expect(await queuedIn(s)).toEqual([{ step: "step", report: null }]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
  });

  test("past its deadline the card is closed to P's reply: errand_closed, nothing stored", async () => {
    const { id, s } = await answeredByX();
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [id, new Date(Date.now() - app.deps.config.errands.lifetimeHours * 3_600_000 - 60_000)]);
    expect(await send(id, s, "还在吗")).toBe(409);
    expect(await queuedIn(s)).toEqual([]);
  });

  test("a card ended by A's 结束 stays closed", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "我想想");
    expect(await runWith("好的，想好了告诉我。")).toBe(true);
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await idle();
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    expect(await send(id, s, "想好了，去")).toBe(409);
  });
});

describe("R2: A's side of S while A's card is open there — the wire the web reads", () => {
  let n = 0;
  const aSend = async (s: string, text: string) => (await api(app, a, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `rp-a-${++n}` })).status;

  test("consulting: A's sync carries the card open (consulting A, its lifetime ahead) beside the pair's rule, and A's words to S are admitted", async () => {
    const { id, s } = await consulting();
    const res = await api(app, a, "GET", "/api/sync");
    const conv = (res.json.conversations as Array<{ id: string; myRole?: string; canSend?: { ok: boolean }; errand?: Record<string, unknown> }>).find((c) => c.id === s)!;
    expect(conv.myRole).toBe("observer");
    // (One life §6: no `consulting` on the person wire; `close` null while open.)
    expect(conv.errand).toMatchObject({ id, targetKind: "person", state: "open", close: null });
    expect(conv.errand).not.toHaveProperty("consulting");
    expect(Date.parse(conv.errand!.expiresAt as string)).toBeGreaterThan(Date.now());
    // (The pair's rule may say no — `canSend` is P and X's verdict; the web reads the card for A: selectors.js `socialBlock`.)
    expect(await aSend(s, "油钱我来出")).toBe(201);
    await idle();
    // (A's word is of the thread — what X's next run reads; A's supplement, said to X, is what clears the mark: R1a.)
    expect((await db.query("select errand_reply_of as tag from messages where conversation_id = $1 and sender_id = $2 and body ->> 'text' = '油钱我来出'", [s, a.id])).rows).toEqual([{ tag: id }]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
  });

  test("once A ends the card, A's sync reads it ended and A's words to S are refused", async () => {
    const { id, s } = await openCard();
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await idle();
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where conversation_id = $1 and status = 'queued'", [s]);
    expect((await syncOf(a, s))?.state).toBe("ended");
    expect(await aSend(s, "还在吗")).not.toBe(201);
  });
});

describe("R1c: no report is told twice", () => {
  test("A's 结束 right after an interim that told A everything writes no final", async () => {
    const { id, s } = await consulting();
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await idle();
    expect(await queuedIn(s)).toEqual([]);
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and kind in ('final', 'late')", [id])).rowCount).toBe(0);
    expect(await reportsTo(id)).toHaveLength(1);
    expect(await linesTo(id)).toContain("ended_self");
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'line' and code = 'ended_self' and message_id is not null", [id])).rowCount).toBe(1);
  });

  test("A's 结束 after P said something no report covers owes the final", async () => {
    const { id, s } = await consulting();
    await reply(id, s, "其实我只有周六下午有空");
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await idle();
    expect(await queuedIn(s)).toEqual([{ step: "report", report: "final" }]);
    expect(await runWith("小周说他只有周六下午有空。")).toBe(true);
    expect(await reportsTo(id)).toHaveLength(2);
  });
});
