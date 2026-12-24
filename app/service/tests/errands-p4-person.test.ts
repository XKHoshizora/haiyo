import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  CARE,
  EXTENSION_TASK,
  extensionSystemText,
  OPENING_TASK,
  openingSystemText,
  PERSON_EXTENSION_TASK,
  PERSON_OPENING_TASK,
  PERSON_REPORT_TASK,
  PERSON_STEP_TASK,
  REPORT_TASK,
  reportSystemText,
  siteDate,
  STEP_TASK,
  stepSystemText,
} from "../src/agents/runtime/prompt.ts";
import { SEARCH_OWN_WORDS } from "../src/agents/tools/own-words.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * An errand to a person, P4 (docs/design/2026-12-04-errand-to-person.md, Revision 2: R2-5, R2-6, R2-7, R2-8; build notes N7, N8, N9's
 * extension path; P2 review findings 1, 6, 8): X's side of a person thread through the app's own worker, errands service and judge seams —
 * the opening run's input and prompt, X's step (what it reads, both checks, its tagged post, nothing queued for P), the route (`done` →
 * settled and X's final; `owner` → an interim to A and `consulting`), staleness (once, twice), reach lost at each post, the supplement
 * (admitted through `personReach`, clearing `consulting`, posted tagged) and A's reply under a person report (open → extended; ended → a new
 * person errand answering it; naming another friend → that friend). Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic(
    { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, holdSeconds: 0, intentAt: 0.5, sweepMs: 3_600_000 }) },
    { social: { enabled: true }, judge: JUDGE },
  ),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

/** What the route judge reads the next post as (`next`), what `reveals` scores, what `continues` scores. */
let route: keyof typeof ROUTE_QUESTION.options = "reply";
let revealed = 0.1;
let continuesP = 0.97;
const choice = (options: Record<string, string>, top: string, p: number): Record<string, number> => {
  const keys = Object.keys(options);
  return Object.fromEntries(keys.map((k) => [k, k === top ? p : (1 - p) / (keys.length - 1)]));
};
function answers(_state: string, questions: readonly { key: string; type: string }[]): ScriptedAnswers {
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    if (q.key === "intent") out.intent = choice(INTENT_QUESTION.options, "ask_contact", 0.9);
    else if (q.key === "next") out.next = choice(ROUTE_QUESTION.options, route, 0.9);
    else if (q.key === "continues") out.continues = Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? continuesP : o === "ack_only" ? 1 - continuesP : 0]));
    else if (q.key === "consults") out.consults = route === "owner" ? 0.9 : 0.05;
    else if (q.key.startsWith("reveals")) out[q.key] = revealed;
    else if (q.type !== "choice") out[q.key] = 0.05;
  }
  return out;
}

let a: Actor;
let zhou: Actor;
let li: Actor;
let x: { id: string; own: string };

beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  route = "reply";
  revealed = 0.1;
  continuesP = 0.97;
  a = await signUp(app, "p4alice");
  zhou = await signUp(app, "p4zhou");
  li = await signUp(app, "p4li");
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await db.query("update principals set display_name = '小李' where id = $1", [li.id]);
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  await befriend(app, a, li);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

// Every scripted model answer is used by the test that queued it (a leftover would answer the next test's first call).
afterEach(() => expect(gateway.pending()).toBe(0));

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
};
/** Runs the next queued run with the model answering `text`; true when one ran. */
async function runWith(text: string): Promise<boolean> {
  gateway.reply(text);
  const ran = await app.agentWorker.runOnce();
  await idle();
  return ran;
}

/** A's text message in its own conversation with X (as the send stores it). */
const ownSay = (sender: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, sender, "text", { text }, txn)).seq);
  });

let txn = 0;
/** A's ask through the app's own ask tool (the tool's entry point, an asking run of A's own lane), then that run ended. */
async function ask(text: string): Promise<Record<string, unknown>> {
  const seq = await ownSay(a.id, text, `p4-ask-${++txn}`);
  const run = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  const got = (await app.deps.errands.ask({ runId: run, agentId: x.id, ownerId: a.id, conversationId: x.own })) as unknown as Record<string, unknown>;
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
  await idle();
  // What X owes in its own conversation (the opening) is taken now that the asking run has ended (as that run's end would take it).
  await db.tx(async (t) => {
    await lockConversation(t, x.own);
    await takeOwed(t, { agentId: x.id, conversationId: x.own }, queueClamp(20, 72));
  });
  return got;
}

const T0 = Date.now();
const postDeps = (): PostDeps => ({ db, config: app.deps.config, log: app.log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social });
const OPENING = "小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末一起去爬山，你方便吗？";

/** A posted card of X's to `person` (default 小周): the errand open in S, its revision-0 instruction stored. Its id and S. */
async function openCard(person: Actor = zhou): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, person.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  const seq = await ownSay(a.id, "帮我问问小周这周末要不要一起去爬山", `p4-raw-${id}`);
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [x.own, x.id, a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $5, 'started', $3, 0, $4)",
    [x.own, seq, id, person.id, askRun],
  );
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log: app.log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  return { id, s };
}

/** P's tagged reply through the send route (P3's). */
const reply = async (id: string, s: string, text: string, who: Actor = zhou) => {
  const res = await api(app, who, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `p4-r-${++txn}`, errandReplyOf: id });
  expect(res.status).toBe(201);
  await idle();
  return Number(res.json.message.seq);
};

const errandRow = async (id: string) =>
  (await db.query(
    "select state, end_reason, end_cause, end_side, next_side, consulting, revision, initiator_turns, target_turns from errands where id = $1",
    [id],
  )).rows[0] as Record<string, unknown>;
const xPosts = async (s: string) =>
  (await db.query<{ text: string; tag: string | null }>(
    // (S's system line introducing X, posted with the opening, is no post of the thread.)
    "select body ->> 'text' as text, errand_reply_of as tag from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq",
    [s, x.id],
  )).rows;
const runsOf = async (id: string) =>
  (await db.query<{ step: string; report: string | null; status: string; error: string | null; agent_id: string }>(
    "select errand_step as step, errand_report as report, status, error, agent_id from agent_runs where errand_id = $1 order by created_at, id",
    [id],
  )).rows;
const owedOf = async (id: string) => (await db.query<{ side: string; kind: string }>("select side, kind from errand_owed where errand_id = $1 order by side, kind", [id])).rows;
const linesOf = async (id: string) => (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by id", [id])).rows.map((r) => r.code);
const reportsTo = async (id: string) =>
  (await db.query<{ text: string; id: string }>(
    "select m.body ->> 'text' as text, m.id::text as id from errand_deliveries d join messages m on m.id = d.message_id where d.errand_id = $1 and d.kind = 'report' order by m.seq",
    [id],
  )).rows;
/** Nothing of P's side: no run for P, no target obligation, no contact row. */
async function nothingForP(id: string): Promise<void> {
  expect((await db.query("select 1 from agent_runs where agent_id = $1", [zhou.id])).rowCount).toBe(0);
  expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'target'", [id])).rowCount).toBe(0);
  expect((await db.query("select 1 from agent_contacts")).rowCount).toBe(0);
}
const lastRequest = () => {
  const c = gateway.calls.at(-1)!;
  return { system: String(c.system), all: JSON.stringify({ system: c.system, messages: c.messages }), tools: (c.tools ?? []) as Array<{ name: string }> };
};
/** A message in S by `sender` that is NOT of the thread (no tag): what no errand run may read. */
const untagged = (s: string, sender: string, text: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    await insertMessage(t, s, sender, "text", { text }, `p4-u-${++txn}`);
  });
const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

describe("an Agent errand's prompts with person errands enabled", () => {

  test("opening, step, extension and report system texts for an Agent match the pinned hashes", () => {
    const now = new Date("2026-12-05T04:00:00Z");
    const agent = { name: "小助", persona: "我是小助。" };
    const owner = { displayName: "阿丽" };
    const to = { name: "阿默", handle: "amo" };
    const thread = [{ from: "you", text: "你好" }, { from: "them", text: "周六可以" }];
    const texts = {
      opening: openingSystemText(agent, owner, { to: { ...to, owner: "小周" }, notes: ["喜欢川菜"], history: [{ role: "user", text: "早" }], answering: "汇报" }, now, "Asia/Shanghai").text,
      openingTools: openingSystemText(agent, owner, { to, notes: [] }, now, "Asia/Shanghai", "工具").text,
      step: stepSystemText(agent, owner, { to, opening: "开场", instructions: ["补充"], notes: ["笔记"], thread }, now, "Asia/Shanghai", true).text,
      extension: extensionSystemText(agent, owner, { to, opening: "开场", instructions: [], notes: [], thread, instruction: "周日也行" }, now, "Asia/Shanghai").text,
      report: reportSystemText(agent, owner, { kind: "final", to, opening: "开场", instructions: [], notes: [], thread }, now, "Asia/Shanghai").text,
    };
    const hashes = Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, sha(v.replace(`\n\n${CARE}`, ""))]));
    expect(hashes).toEqual(AGENT_PROMPT_HASHES);
  });

  test("the person constants speak of a person, never of an Agent on the other side, and carry no fixed sentence for P", () => {
    for (const lines of [PERSON_OPENING_TASK, PERSON_STEP_TASK, PERSON_EXTENSION_TASK, PERSON_REPORT_TASK]) {
      const all = lines.join("");
      expect(all).toMatch(/好友/);
      expect(all).not.toMatch(/另一个 Agent|对方的 Agent|对方的主人|转告它的主人/);
      expect(all).not.toMatch(/「/);
    }
    expect(PERSON_OPENING_TASK.join("")).toMatch(/说明你是/);
    expect(PERSON_STEP_TASK.join("")).toMatch(/转告/);
    // Each Agent task still says "another Agent".
    for (const lines of [OPENING_TASK, STEP_TASK, EXTENSION_TASK, REPORT_TASK]) expect(lines.join("")).toMatch(/另一个 Agent/);
  });
});

/** The Agent system texts above, without CARE (care-prompt.test.ts reads it). The step and extension still match the pre-P4 baseline. */
const AGENT_PROMPT_HASHES = {
  opening: "29f6c51b3059d30d",
  openingTools: "77aeea138c2c2e96",
  step: "d94bd5fd47efa159",
  extension: "20c3efb08cc800e7",
  report: "b84885951f4f6d49",
};

describe("the walk: ask, hold, opening, P replies, X answers, P replies, X settles, A's final", () => {
  test("through the app's worker; the opening reads only the instruction and notes, no tool; every X post tagged; nothing for P", async () => {
    // A's earlier private words with X, and X's answer: never in the person opening's input.
    await ownSay(a.id, "私事甲乙：我下周三去医院复查", "p4-priv");
    await ownSay(x.id, "好的，记下了，私事丙丁", "p4-priv-x");
    const asked = await ask("帮我问问小周这周末要不要一起去爬山");
    expect(asked.state).toBe("started");
    const id = (await db.query<{ id: string }>("select id from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!.id;
    expect(await runWith(OPENING)).toBe(true);
    const opening = lastRequest();
    expect(opening.all).toContain("帮我问问小周这周末要不要一起去爬山");
    expect(opening.all).not.toContain("私事甲乙");
    expect(opening.all).not.toContain("私事丙丁");
    expect(opening.tools.map((t) => t.name)).not.toContain(SEARCH_OWN_WORDS);
    expect(opening.tools).toEqual([]);
    for (const line of PERSON_OPENING_TASK) expect(opening.system).toContain(line);
    for (const line of OPENING_TASK.filter((l) => !(PERSON_OPENING_TASK as readonly string[]).includes(l))) expect(opening.system).not.toContain(line);
    await idle();
    const row = await errandRow(id);
    expect(row.state).toBe("open");
    const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);

    // P's untagged word in S (visitor chat): never read by the step.
    await untagged(s, zhou.id, "闲聊戊己：你主人最近好吗");
    await reply(id, s, "周六可以，几点出发？");
    route = "reply";
    expect(await runWith("早上八点在山脚见，可以吗？")).toBe(true);
    const step = lastRequest();
    // (The thread is shown cleaned — full-width punctuation folded: a fragment without it.)
    expect(step.all).toContain("几点出发");
    expect(step.all).toContain(OPENING);
    expect(step.all).not.toContain("闲聊戊己");
    expect(step.all).not.toContain("私事甲乙");
    for (const line of PERSON_STEP_TASK) expect(step.system).toContain(line);
    for (const line of STEP_TASK.filter((l) => !(PERSON_STEP_TASK as readonly string[]).includes(l))) expect(step.system).not.toContain(line);
    expect(await xPosts(s)).toEqual([
      { text: OPENING, tag: id },
      { text: "早上八点在山脚见，可以吗？", tag: id },
    ]);
    expect(await errandRow(id)).toMatchObject({ state: "open", next_side: "target" });
    expect((await runsOf(id)).filter((r) => r.status === "queued")).toEqual([]);

    await reply(id, s, "好，八点见！");
    route = "done";
    expect(await runWith("太好了，周六八点山脚见，我告诉阿丽。")).toBe(true);
    // (One life, §2: a route `done` settles nothing — the card stays open; what it owes is X's report to A, an interim.)
    expect(await errandRow(id)).toMatchObject({ state: "open" });
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.report)).toEqual(["interim"]);
    // X's report to A, queued and written; delivered into A's own conversation.
    expect(await runWith("小周答应了周六早上八点山脚见。")).toBe(true);
    const report = lastRequest();
    for (const line of PERSON_REPORT_TASK) expect(report.system).toContain(line);
    expect(report.all).not.toContain("闲聊戊己");
    expect((await reportsTo(id)).map((r) => r.text)).toEqual(["小周答应了周六早上八点山脚见。"]);
    expect((await xPosts(s)).every((p) => p.tag === id)).toBe(true);
    await nothingForP(id);
  });
});

describe("the owner route and consulting; the supplement", () => {
  test("`owner`: X's post tagged, the errand consulting, an interim to A; P's reply meanwhile gets X's step (task R1a); A's supplement clears it and posts tagged", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "我得看看阿丽能不能出一半油钱？");
    route = "owner";
    expect(await runWith("这个我得问问阿丽，我转告她后再回复你。")).toBe(true);
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null, next_side: "target" });
    // The interim owed in the post's commit, taken at X's run's end: run it.
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.report)).toEqual(["interim"]);
    expect(await runWith("小周问你能不能出一半油钱。")).toBe(true);
    expect((await reportsTo(id)).map((r) => r.text)).toEqual(["小周问你能不能出一半油钱。"]);
    // P's reply while consulting (task R1a, replacing N8's "queue nothing"): X's step, as on a card that is not consulting; the mark stays.
    route = "reply";
    await reply(id, s, "不急，等你消息");
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.step)).toEqual(["step"]);
    expect(await runWith("好的，有消息我告诉你。")).toBe(true);
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null });
    // A's supplement, naming 小周: extended, its run admitted through personReach, posted tagged, consulting cleared, nothing queued for P.
    route = "reply";
    const got = await ask("跟小周说油钱我出一半");
    expect(got.state).toBe("extended");
    expect(await runWith("阿丽说油钱她出一半，周六见？")).toBe(true);
    const ext = lastRequest();
    for (const line of PERSON_EXTENSION_TASK) expect(ext.system).toContain(line);
    expect(ext.all).toContain("等你消息");
    expect(await errandRow(id)).toMatchObject({ state: "open", consulting: null, revision: 1 });
    expect((await xPosts(s)).at(-1)).toEqual({ text: "阿丽说油钱她出一半，周六见？", tag: id });
    expect((await runsOf(id)).filter((r) => r.status === "queued")).toEqual([]);
    await nothingForP(id);
  });

  test("words of yesterday: the step and the supplement are told the day they were said on, and those of today add nothing", async () => {
    const SAID = "主人的话";
    const { id, s } = await openCard();
    await reply(id, s, "明天几点？");
    expect(await runWith("早上八点，可以吗？")).toBe(true);
    expect(lastRequest().system).not.toContain(`${SAID}是在`);
    await db.query("update messages set created_at = created_at - interval '1 day' where conversation_id = $1 and sender_id = $2", [x.own, a.id]);
    const { at } = (await db.query<{ at: Date }>("select max(created_at) as at from messages where conversation_id = $1 and sender_id = $2", [x.own, a.id])).rows[0]!;
    const day = siteDate(at, app.deps.config.siteTimezone);
    await reply(id, s, "可以，在哪见？");
    expect(await runWith("山脚见。")).toBe(true);
    expect(lastRequest().system).toContain(`${SAID}是在${day}说的`);
    // The supplement is of today, the ask it adds to of yesterday: each has its day.
    expect((await ask("跟小周说也可以周日")).state).toBe("extended");
    expect(await runWith("阿丽说周日也可以。")).toBe(true);
    expect(lastRequest().system).toContain(`${SAID}依次是在${day}、`);
  });

  test("the supplement's admission: through personReach — a healthy errand is never closed as if P were an Agent", async () => {
    const { id, s } = await openCard();
    expect((await ask("跟小周说也可以周日")).state).toBe("extended");
    expect(await runWith("阿丽说周日也可以。")).toBe(true);
    expect(await errandRow(id)).toMatchObject({ state: "open", end_reason: null });
    expect((await xPosts(s)).at(-1)).toEqual({ text: "阿丽说周日也可以。", tag: id });
  });

  test("the supplement's admission with P's way lost: ended unreachable (A reads 联系不上), nothing posted", async () => {
    const { id, s } = await openCard();
    expect((await ask("跟小周说也可以周日")).state).toBe("extended");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]);
    // Refused at its admission: no model call (nothing scripted for one).
    const calls = gateway.calls.length;
    await app.agentWorker.runOnce();
    await idle();
    expect(gateway.calls.length).toBe(calls);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect(await linesOf(id)).toContain("unreachable");
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });
});

describe("no next turn to pay on a person thread", () => {
  test("P's others number at 1 point (A's share of it ⌊0.5⌋ = 0: an Agent's next answer would be refused): X's step posts and the thread stays open", async () => {
    const { id, s } = await openCard();
    await db.query(
      "insert into accounts (principal_id, others_points_micro) values ($1, 1000000) on conflict (principal_id) do update set others_points_micro = 1000000",
      [zhou.id],
    );
    await reply(id, s, "周六可以");
    expect(await runWith("那就周六早上八点见？")).toBe(true);
    expect((await xPosts(s)).at(-1)).toEqual({ text: "那就周六早上八点见？", tag: id });
    expect(await errandRow(id)).toMatchObject({ state: "open", end_reason: null, next_side: "target" });
    await nothingForP(id);
  });
});

describe("the checks on every outward text", () => {
  async function vaulted() {
    await db.query("update agents set memory = true, shared_notes = true where principal_id = $1", [x.id]);
    await db.query("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, '阿丽下周三去医院复查身体', true, now() - interval '1 day')", [a.id]);
  }

  test("a step quoting a vault note (the guard): ended private, nothing posted", async () => {
    await vaulted();
    const { id, s } = await openCard();
    await reply(id, s, "她最近忙什么？");
    await runWith("阿丽下周三去医院复查身体，所以周六可以。");
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "private" });
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
    await nothingForP(id);
  });

  test("a step `reveals` scores a hit: ended private, nothing posted", async () => {
    await vaulted();
    const { id, s } = await openCard();
    await reply(id, s, "她最近忙什么？");
    revealed = 0.9;
    await runWith("她最近身体不太好，在看医生。");
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "private" });
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });

  test("a supplement quoting a vault note: ended private, nothing posted", async () => {
    await vaulted();
    const { id, s } = await openCard();
    expect((await ask("跟小周说周日也行")).state).toBe("extended");
    await runWith("阿丽下周三去医院复查身体，周日也行。");
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "private" });
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });
});

describe("staleness (R2-7): a reply of P's after the step's basis", () => {
  test("once: the post refused, the step regenerated from the new reply, then posted", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    await held.reached;
    await reply(id, s, "不过只能下午");
    held.release("那就周六上午见？");
    await running;
    await idle();
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.step)).toEqual(["step"]);
    expect(await runWith("那就周六下午两点见？")).toBe(true);
    expect(lastRequest().all).toContain("不过只能下午");
    expect((await xPosts(s)).map((p) => p.text)).toEqual([OPENING, "那就周六下午两点见？"]);
  });

  test("twice: the regeneration misses too — nothing posted, nothing queued, the step owed; P's next reply takes it", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    let held = gateway.hang();
    let running = app.agentWorker.runOnce();
    await held.reached;
    await reply(id, s, "不过只能下午");
    held.release("那就周六上午见？");
    await running;
    await idle();
    held = gateway.hang();
    running = app.agentWorker.runOnce();
    await held.reached;
    await reply(id, s, "三点以后");
    held.release("那就周六下午两点见？");
    await running;
    await idle();
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
    expect((await runsOf(id)).filter((r) => r.status === "queued")).toEqual([]);
    expect(await owedOf(id)).toEqual([{ side: "initiator", kind: "step" }]);
    expect(await app.agentWorker.runOnce()).toBe(false);
    await reply(id, s, "你看呢？");
    expect(await runWith("那就周六下午三点半见。")).toBe(true);
    expect((await xPosts(s)).map((p) => p.text)).toEqual([OPENING, "那就周六下午三点半见。"]);
  });
});

describe("reach (N9) re-read at each post of X's", () => {
  test("at the step's admission: P blocked X → ended unreachable, no call", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, x.id]);
    const calls = gateway.calls.length;
    await app.agentWorker.runOnce();
    await idle();
    expect(gateway.calls.length).toBe(calls);
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable" });
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });

  test("at the step's post: A unfriended P while X wrote → ended unreachable, nothing posted", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "周六可以");
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    await held.reached;
    await db.query("delete from friendships where (a_id = least($1::uuid, $2::uuid) and b_id = greatest($1::uuid, $2::uuid))", [a.id, zhou.id]);
    held.release("那就周六见！");
    await running;
    await idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect(await linesOf(id)).toContain("unreachable");
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });

  test("at the supplement's post: P blocked A while X wrote → ended unreachable, nothing posted", async () => {
    const { id, s } = await openCard();
    expect((await ask("跟小周说周日也行")).state).toBe("extended");
    const held = gateway.hang();
    const running = app.agentWorker.runOnce();
    await held.reached;
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [zhou.id, a.id]);
    held.release("阿丽说周日也行。");
    await running;
    await idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable" });
    expect(await xPosts(s)).toEqual([{ text: OPENING, tag: id }]);
  });
});

describe("A's reply under a person report (F1's binding, the same `continues`)", () => {
  /** A card with X's interim report delivered to A (X asked P something only A can decide). */
  async function interim(): Promise<{ id: string; s: string }> {
    const card = await openCard();
    await reply(card.id, card.s, "油钱怎么分？");
    route = "owner";
    await runWith("这个我得问问阿丽，我转告她。");
    await runWith("小周问油钱怎么分。");
    expect(await reportsTo(card.id)).toHaveLength(1);
    route = "reply";
    return card;
  }

  test("open → the open person errand is extended (no new errand)", async () => {
    const { id } = await interim();
    const got = await ask("我出一半吧");
    expect(got.state).toBe("extended");
    expect((await db.query("select 1 from errands where owner_id = $1", [a.id])).rowCount).toBe(1);
    expect((await db.query("select outcome, errand_id from errand_instructions where outcome = 'extended'")).rows).toEqual([{ outcome: "extended", errand_id: id }]);
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(1);
  });

  test("judged no answer (`continues` low): not extended", async () => {
    const { id } = await interim();
    continuesP = 0.02;
    const got = await ask("今天天气真好");
    expect(got.state).not.toBe("extended");
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
  });

  test("ended → a new person errand to P through askPerson, the report as `answering` in its opening's input", async () => {
    const { id } = await interim();
    await api(app, a, "POST", `/api/errands/${id}/end`, {});
    await idle();
    expect((await errandRow(id)).state).toBe("ended");
    // (Task R1c: the interim told A everything P said — A's end owes no final; the interim stays the thread's latest report, the one A's
    // turn answers. Before R1c a final repeating it was owed here.)
    expect((await runsOf(id)).filter((r) => r.status === "queued").map((r) => r.report)).toEqual([]);
    const report = (await reportsTo(id)).at(-1)!;
    const got = await ask("我出一半吧");
    expect(got.state).toBe("started");
    const made = (await db.query<{ id: string; target_id: string; target_kind: string }>("select id, target_id, target_kind from errands where owner_id = $1 and id <> $2", [a.id, id])).rows;
    expect(made).toEqual([{ id: expect.any(String), target_id: zhou.id, target_kind: "person" }]);
    expect(await runWith("小周你好，关于油钱，阿丽说她出一半。")).toBe(true);
    const opening = lastRequest();
    for (const line of PERSON_OPENING_TASK) expect(opening.system).toContain(line);
    expect(opening.all).toContain(report.text);
  });

  test("a turn naming another friend → an errand to that friend, not the bound thread", async () => {
    const { id } = await interim();
    const got = await ask("也问问小李去不去");
    expect(got.state).toBe("started");
    expect((await db.query("select target_id from errands where owner_id = $1 and id <> $2", [a.id, id])).rows).toEqual([{ target_id: li.id }]);
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
  });
});
