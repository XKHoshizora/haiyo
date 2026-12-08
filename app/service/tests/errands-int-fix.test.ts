import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { basisHash, BUILT, queueClamp } from "../src/errands/basis.ts";
import { guardState } from "../src/errands/guard.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { unfriend } from "../src/social/friends.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { pinToPerson } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

pinToPerson();

/**
 * An errand to a person, the integrated fix round (etp-INT-fix-prompt.md; the review etp-INT-review-codex.md), C to H through the app's own
 * worker, errands service and judge seams, as P4's suite drives them: C — a supplement to a person is held like an opening (A's preview card,
 * 10 s, 撤回 / 立即发送); D — every outward post of X's on a person thread checks P's latest tagged reply (what a run is written on recorded
 * when its input is loaded); E — X's owed person step is taken at the end of ANY run of X's in S, before waiting visitor calls; F — A's
 * final needs no way to P; G — `search_messages` never finds a tagged message for an ordinary run; H — X's step and supplement read the
 * whole outward instruction, revision 0 included. `BUILT.toPerson` pinned for this file. Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
const HOLD = 10;
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic(
    { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, holdSeconds: HOLD, intentAt: 0.5, sweepMs: 3_600_000 }) },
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
  a = await signUp(app, "intalice");
  zhou = await signUp(app, "intzhou");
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

let txn = 0;
async function ask(text: string): Promise<Record<string, unknown>> {
  const seq = await ownSay(a.id, text, `int-ask-${++txn}`);
  const run = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  const got = (await app.deps.errands.ask({ runId: run, agentId: x.id, ownerId: a.id, conversationId: x.own })) as unknown as Record<string, unknown>;
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
  await idle();
  await db.tx(async (t) => {
    await lockConversation(t, x.own);
    await takeOwed(t, { agentId: x.id, conversationId: x.own }, queueClamp(20, BUILT, 72));
  });
  return got;
}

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
const RAW = "帮我问问小周这周末要不要一起去爬山";

/** A posted card of X's to 小周: open in S, its revision-0 instruction `raw` stored. Its id and S. */
async function openCard(raw: string = RAW): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, zhou.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  const seq = await ownSay(a.id, raw, `int-raw-${id}`);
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

/** P's tagged reply through the send route. */
const reply = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `int-r-${++txn}`, errandReplyOf: id });
  expect(res.status).toBe(201);
  await idle();
  return Number(res.json.message.seq);
};
/** P's live row on X: today's rule lets P's untagged messages through (the visitor's path). */
const liveRow = () =>
  db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [x.id, zhou.id]);
/** P's ORDINARY message to X in S (no chip): today's visitor path. */
const chat = async (s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `int-c-${++txn}` });
  expect(res.status).toBe(201);
  await idle();
  return Number(res.json.message.seq);
};

const errandRow = async (id: string) =>
  (await db.query("select state, end_reason, end_cause, next_side, consulting, revision from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const xPosts = async (s: string) =>
  (await db.query<{ text: string; tag: string | null }>(
    "select body ->> 'text' as text, errand_reply_of as tag from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq",
    [s, x.id],
  )).rows;
const runsIn = async (s: string) =>
  (await db.query<{ step: string | null; report: string | null; status: string }>(
    "select errand_step as step, errand_report as report, status from agent_runs where conversation_id = $1 and agent_id = $2 order by created_at, id",
    [s, x.id],
  )).rows;
const reportsTo = async (id: string) =>
  (await db.query<{ text: string }>(
    "select m.body ->> 'text' as text from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq",
    [id],
  )).rows.map((r) => r.text);
const lastRequest = () => {
  const c = gateway.calls.at(-1)!;
  return JSON.stringify({ system: c.system, messages: c.messages });
};

/** A's card in A–X as the page draws it. */
async function cardOf(errandId: string): Promise<Record<string, unknown>> {
  const page = await api(app, a, "GET", `/api/conversations/${x.own}/messages?limit=100`);
  const m = (page.json.messages as Array<{ system?: { event: string; errandId?: string; card?: Record<string, unknown> } }>).find(
    (m) => m.system?.event === "errand" && m.system.errandId === errandId,
  );
  return m!.system!.card ?? {};
}
/** 立即发送 on A's card, at the version the card shows. */
async function sendNow(errandId: string): Promise<{ status: number; json: Record<string, unknown> }> {
  const card = await cardOf(errandId);
  // (One life, review #1: a supplement's 立即发送 names the supplement shown — its `holdUntil`.)
  const held = card.supplement as { holdUntil: string } | null | undefined;
  const res = await api(app, a, "POST", `/api/errands/${errandId}/send`, { version: card.version, ...(held ? { holdUntil: held.holdUntil } : {}) });
  await idle();
  return res;
}
/** A card consulting A: P asked what only A can decide, X passed it on, X's interim delivered to A. */
async function consulting(): Promise<{ id: string; s: string }> {
  const card = await openCard();
  await reply(card.id, card.s, "油钱怎么分？");
  route = "owner";
  expect(await runWith("这个我得问问阿丽，我转告她后再回复你。")).toBe(true);
  expect(await runWith("小周问油钱怎么分。")).toBe(true);
  expect(await errandRow(card.id)).toMatchObject({ consulting: null });
  route = "reply";
  return card;
}
const SUPPLEMENT = "阿丽说油钱她出一半，周六见？";

describe("C: a supplement to a person is held like an opening (its own preview: 撤回 / 立即发送)", () => {
  test("held: nothing in S; A's card shows X's exact text and the window; still consulting; 立即发送 posts it tagged and clears consulting", async () => {
    const { id, s } = await consulting();
    const before = await xPosts(s);
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    expect(await runWith(SUPPLEMENT)).toBe(true);
    expect(await xPosts(s)).toEqual(before);
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null, revision: 0 });
    const card = await cardOf(id);
    expect(card.supplement).toEqual({ text: SUPPLEMENT, holdUntil: expect.any(String) });
    const left = Date.parse((card.supplement as { holdUntil: string }).holdUntil) - Date.now();
    expect(left).toBeGreaterThan(5_000);
    expect(left).toBeLessThanOrEqual(HOLD * 1000);
    const sent = await sendNow(id);
    expect(sent.status).toBe(200);
    expect(sent.json.outcome).toBe("posted");
    expect((await xPosts(s)).at(-1)).toEqual({ text: SUPPLEMENT, tag: id });
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null, revision: 1 });
    expect((await cardOf(id)).supplement).toBeNull();
  });

  test("撤回: nothing posted, the card as it was (still consulting), the supplement gone from A's card; a later supplement is asked and reads none of the withdrawn one", async () => {
    const { id, s } = await consulting();
    const before = await xPosts(s);
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    expect(await runWith(SUPPLEMENT)).toBe(true);
    // (One life, §4 / review #1: 撤回 is bound to the preview shown — the supplement's own window, `holdUntil`.)
    const res = await api(app, a, "POST", `/api/errands/${id}/withdraw`, { holdUntil: ((await cardOf(id)).supplement as { holdUntil: string }).holdUntil });
    await idle();
    expect(res.status).toBe(200);
    expect(await xPosts(s)).toEqual(before);
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null, revision: 0 });
    expect((await cardOf(id)).supplement).toBeNull();
    // Not wedged: another supplement is asked, written from its own instruction alone.
    expect((await ask("跟小周说周日也行")).state).toBe("extended");
    expect(await runWith("阿丽说周日也行。")).toBe(true);
    expect(lastRequest()).toContain("周日也行");
    expect(lastRequest()).not.toContain("油钱我出一半");
    expect((await sendNow(id)).json.outcome).toBe("posted");
    expect((await xPosts(s)).at(-1)).toEqual({ text: "阿丽说周日也行。", tag: id });
  });

  test("the hold's own post (the timer's and the sweep's: postOpening) posts it once due, not before", async () => {
    const { id, s } = await consulting();
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    expect(await runWith(SUPPLEMENT)).toBe(true);
    expect(await postOpening(postDeps(Date.now()), id)).toBe("early");
    expect(await postOpening(postDeps(Date.now() + (HOLD + 1) * 1000), id)).toBe("posted");
    await idle();
    expect((await xPosts(s)).at(-1)).toEqual({ text: SUPPLEMENT, tag: id });
    expect(await postOpening(postDeps(Date.now() + (HOLD + 2) * 1000), id)).toBe("not_holding");
  });

  test("an Agent's supplement is unchanged: posted at once, no hold", async () => {
    const y = await mustCreateAgent(app, a, { handle: "ya", name: "小乙", model: { source: "site", id: "fast" } });
    const s = await db.tx(async (t) => (await (await import("../src/conversations/store.ts")).ensureSocial(t, x.id, y.id as string)).conversationId);
    const e = (await db.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, next_side, notes_revision)
       values ($1, $2, $3, $1, $4, $5, true, 'open', now(), 'initiator', 1) returning id`,
      [a.id, x.id, y.id, x.own, s],
    )).rows[0]!.id;
    await storeAskNames(db, e);
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs, state) values ($1, 1, '{}', 'passed')", [e]);
    const run = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at, errand_id, errand_step, errand_revision)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', now(), $4, 'extension', 1) returning id`,
      [s, x.id, a.id, e],
    )).rows[0]!.id;
    // (As its admission records it: the basis its input was read on; Y's row for X, as `seedErrand` writes it.)
    await db.query("update agent_runs set errand_basis = $2 where id = $1", [run, basisHash(await guardState(db, e, 0))]);
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved') on conflict do nothing", [y.id, x.id, a.id]);
    expect(await app.deps.errands.acceptExtension(run, "主人说周日也行")).toBe("posted");
    expect((await xPosts(s)).map((p) => p.text)).toEqual(["主人说周日也行"]);
    expect((await db.query<{ held: string | null }>("select held_text as held from errand_extensions where errand_id = $1", [e])).rows[0]!.held).toBeNull();
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [e]);
  });
});

describe("D: every outward post of X's on a person thread checks P's latest tagged reply (what a run is written on: recorded when its input is loaded)", () => {
  const queuedRun = async (s: string, step: string) =>
    (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and agent_id = $2 and errand_step = $3 and status = 'queued'", [s, x.id, step])).rows[0]!.id;
  const heldText = async (id: string) =>
    (await db.query<{ t: string | null }>("select held_text as t from errand_extensions where errand_id = $1 order by revision desc limit 1", [id])).rows[0]?.t ?? null;

  test("a step claimed before its input is read: P's correction meanwhile is in what it reads, and it is not owed again after it posts", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以，几点？");
    const run = await queuedRun(s, "step");
    // (The claimed window: the run taken, its input not yet loaded — P corrects.)
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
    await reply(id, s, "改成周日吧");
    await db.query("update agent_runs set status = 'queued', started_at = null where id = $1", [run]);
    expect(await runWith("周日几点都行？")).toBe(true);
    expect(lastRequest()).toContain("改成周日吧");
    expect((await xPosts(s)).at(-1)).toEqual({ text: "周日几点都行？", tag: id });
    expect((await runsIn(s)).filter((r) => r.status === "queued")).toEqual([]);
  });

  test("P corrects while X writes its supplement: nothing held or posted; regenerated once, reading the correction", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    expect(await runWith("那就周六早上八点见？")).toBe(true);
    const before = await xPosts(s);
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    await held.reached;
    await reply(id, s, "八点太早了，九点吧");
    held.release(SUPPLEMENT);
    expect(await running).toBe(true);
    await idle();
    expect(await heldText(id)).toBeNull();
    expect(await xPosts(s)).toEqual(before);
    expect((await runsIn(s)).filter((r) => r.status === "queued").map((r) => r.step)).toEqual(["extension"]);
    expect(await runWith("阿丽说油钱她出一半，九点也行。")).toBe(true);
    expect(lastRequest()).toContain("九点吧");
    expect(await heldText(id)).toBe("阿丽说油钱她出一半，九点也行。");
  });

  test("a reply that came while A was consulted, after the supplement was queued, is part of what the supplement reads", async () => {
    const { id, s } = await consulting();
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    await queuedRun(s, "extension");
    await reply(id, s, "其实周日我也有空");
    expect(await runWith(SUPPLEMENT)).toBe(true);
    expect(lastRequest()).toContain("其实周日我也有空");
  });

  test("P replies while the supplement is held: 立即发送 posts nothing; it is written again", async () => {
    const { id, s } = await consulting();
    const before = await xPosts(s);
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    expect(await runWith(SUPPLEMENT)).toBe(true);
    expect(await heldText(id)).toBe(SUPPLEMENT);
    await reply(id, s, "其实周日我也有空");
    const sent = await sendNow(id);
    expect(sent.status).toBe(200);
    expect(sent.json.outcome).toBe("redrafting");
    expect(await xPosts(s)).toEqual(before);
    // (Task R1a: a card consulting A holds nothing — P's reply got X's step first; the supplement is written again at its end.)
    expect((await runsIn(s)).filter((r) => r.status === "queued").map((r) => r.step)).toEqual(["step"]);
    expect(await runWith("好的，我跟阿丽说一声。")).toBe(true);
    expect((await runsIn(s)).filter((r) => r.status === "queued").map((r) => r.step)).toEqual(["extension"]);
    expect(await runWith("阿丽说油钱她出一半，周日也行。")).toBe(true);
    expect(lastRequest()).toContain("其实周日我也有空");
  });
});

describe("H: X's step and supplement read the whole outward instruction, revision 0 included", () => {
  test("pinned for this file only: BUILT.toPerson", () => expect(BUILT.toPerson).toBe(true));

  test("A's original ask said what to answer when P asks the time: the step that answers P's question has it", async () => {
    const { id, s } = await openCard("帮我问问小周周六去不去爬山，如果他问几点，就说两点钟出发");
    await reply(id, s, "去的，几点？");
    expect(await runWith("两点出发，山脚见？")).toBe(true);
    expect(lastRequest()).toContain("就说两点钟出发");
  });

  test("the supplement's run has revision 0 too", async () => {
    const { id, s } = await openCard("帮我问问小周周六去不去爬山，如果他问几点，就说两点钟出发");
    await reply(id, s, "我想想");
    expect(await runWith("好的，你想好了告诉我。")).toBe(true);
    expect((await ask("跟小周说也可以周日")).state).toBe("extended");
    expect(await runWith("阿丽说周日也可以。")).toBe(true);
    expect(lastRequest()).toContain("就说两点钟出发");
  });
});

describe("G: search_messages never returns a tagged message to an ordinary run", () => {
  test("a card's tagged reply in S: P's ordinary message's run searches and does not find it", async () => {
    const { id, s } = await openCard();
    await liveRow();
    await reply(id, s, "紫藤花开在三号门，到时候见");
    route = "done";
    expect(await runWith("好的，三号门见。")).toBe(true);
    // (One life, §2: a route `done` settles nothing — the card stays open and X owes A an interim.)
    expect((await errandRow(id)).state).toBe("open");
    // X's interim to A.
    expect(await runWith("小周说三号门见。")).toBe(true);
    await chat(s, "你记得紫藤在哪吗");
    const from = gateway.calls.length;
    gateway.callTools([{ name: "search_messages", input: { query: "紫藤" } }], { text: "我查一下。" }).reply("不记得了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await idle();
    const calls = JSON.stringify(gateway.calls.slice(from));
    expect(gateway.calls.length - from).toBe(2);
    expect(calls).not.toContain("三号门");
  });
});

describe("F: A's final needs no way to P", () => {
  test("P replies, the card expires, P unfriends A: X's final still reaches A", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    expect(await runWith("那就周六早上八点见？")).toBe(true);
    // (One life, 097: the card's deadline runs from its last update — both clocks moved back.)
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [id, new Date(Date.now() - app.deps.config.errands.lifetimeHours * 3_600_000 - 3_600_000)]);
    await app.deps.errands.sweep();
    await idle();
    // (One life: the deadline closes the card — ended, expired; never settled.)
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired" });
    expect((await runsIn(s)).filter((r) => r.status === "queued").map((r) => r.report)).toEqual(["final"]);
    await db.tx((t) => unfriend(t, zhou.id, a.id));
    expect(await runWith("小周说周六可以，我问了八点，他还没回。")).toBe(true);
    // (Delivered cleaned — full-width punctuation folded: fragments.)
    const reports = await reportsTo(id);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("我问了八点");
  });
});

describe("E: X's owed person step is taken at the end of any run of X's in S, before waiting visitor calls", () => {
  test("P's tagged reply while X answers P's ordinary message, and another ordinary message waiting: at that run's end the step is queued, the call still waits", async () => {
    const { id, s } = await openCard();
    await liveRow();
    await chat(s, "在吗");
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    await held.reached;
    await reply(id, s, "周六可以");
    await chat(s, "还有一件事");
    expect((await db.query("select 1 from deferred_calls where agent_id = $1 and conversation_id = $2", [x.id, s])).rowCount).toBe(1);
    held.release("在的。");
    await running;
    await idle();
    expect((await runsIn(s)).filter((r) => r.status === "queued")).toEqual([{ step: "step", report: null, status: "queued" }]);
    expect((await db.query("select 1 from deferred_calls where agent_id = $1 and conversation_id = $2", [x.id, s])).rowCount).toBe(1);
    expect(await runWith("那就周六早上八点见？")).toBe(true);
    expect((await xPosts(s)).at(-1)).toEqual({ text: "那就周六早上八点见？", tag: id });
    // The waiting call is taken at the step's end, as any run's end takes it.
    gateway.reply("还有什么事？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await idle();
  });
});
