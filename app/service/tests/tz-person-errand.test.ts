import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { TIME_ZONE_HEADER, UNKNOWN_ZONE } from "../src/accounts/zone.ts";
import { openingSystemText, recipientNow, siteDate } from "../src/agents/runtime/prompt.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { BUILT, queueClamp } from "../src/errands/basis.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { takeOwed } from "../src/errands/store.ts";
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
 * Task TZ, end to end on an errand to a PERSON (TZ-cov; TZ-6b): the owner A and the friend P in two zones whose dates always differ — Kiritimati
 * (UTC+14) and Pago Pago (UTC-11), 25 hours apart, so at any instant A's date is one or two days after P's. What X writes TO P (the opening, a
 * step) is told P's date, and the opening P's clock too (it has no tools to look it up: an instruction to tell P the time can be met); X's
 * report to A is told A's date. Through the app's own worker, errands service and judge seams, on the real clock (each line is checked
 * against the instants just before and just after its call). Synthetic data.
 */
const OWNER_ZONE = "Pacific/Kiritimati";
const FRIEND_ZONE = "Pacific/Pago_Pago";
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

/** What the route judge reads X's next post as. */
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
    else if (q.key === "consults") out.consults = 0.05;
    else if (q.key.startsWith("reveals")) out[q.key] = 0.1;
    else if (q.type !== "choice") out[q.key] = 0.05;
  }
  return out;
}

let a: Actor;
let zhou: Actor;
let x: { id: string; own: string };

const carry = async (who: Actor, zone: string) =>
  expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: who.cookie, [TIME_ZONE_HEADER]: zone } })).statusCode).toBe(200);

beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  route = "reply";
  a = await signUp(app, "tzpalice");
  zhou = await signUp(app, "tzpzhou");
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  await carry(a, OWNER_ZONE);
  await carry(zhou, FRIEND_ZONE);
  const created = await mustCreateAgent(app, a, { handle: "tzpx", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

afterEach(() => {
  vi.useRealTimers();
  expect(gateway.pending()).toBe(0);
});

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
};

/** Runs the next queued run with the model answering `text`; its request's system text and the instants just before and after it. */
async function runWith(text: string): Promise<{ system: string; from: Date; to: Date }> {
  gateway.reply(text);
  const from = new Date();
  expect(await app.agentWorker.runOnce()).toBe(true);
  const to = new Date();
  await idle();
  return { system: String(gateway.calls.at(-1)!.system), from, to };
}

/** The `今天是…。` lines of a system text. */
const todayLines = (system: string): string[] => [...system.matchAll(/今天是[^。\n]*。/g)].map((m) => m[0]);
/** What `line` reads at `from` or at `to` (a minute or a date may turn between them). */
const either = (line: (at: Date) => string, from: Date, to: Date): string[] => [...new Set([line(from), line(to)])];

let txn = 0;
const ownSay = (sender: string, text: string) =>
  db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, sender, "text", { text }, `tzp-${++txn}`)).seq);
  });

/** A's ask through the app's own ask tool, then that asking run ended and what X owes taken (as its end would). */
async function ask(text: string): Promise<Record<string, unknown>> {
  const seq = await ownSay(a.id, text);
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

/** P's tagged reply through the send route. */
const reply = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `tzp-r-${++txn}`, errandReplyOf: id });
  expect(res.status).toBe(201);
  await idle();
};

describe("an errand to a person, the owner and the friend 25 hours apart", () => {
  test("the zones are what the test says: at any instant the two dates differ", () => {
    for (const at of ["2026-12-07T00:00:00Z", "2026-12-07T10:59:00Z", "2026-12-07T11:00:00Z", "2026-12-07T23:59:00Z"]) {
      expect(siteDate(new Date(at), OWNER_ZONE)).not.toBe(siteDate(new Date(at), FRIEND_ZONE));
    }
  });

  test("the opening is told the friend's date and clock; X's step the friend's date; X's report to its owner the owner's date — never each other's", async () => {
    expect((await ask("帮我问问小周这周末要不要一起去爬山，顺便告诉他我这边现在几点")).state).toBe("started");
    const id = (await db.query<{ id: string }>("select id from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!.id;

    const opening = await runWith("小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末去爬山，你方便吗？");
    const friendNow = (at: Date) => recipientNow(at, FRIEND_ZONE);
    expect(either(friendNow, opening.from, opening.to)).toContain(todayLines(opening.system)[0]);
    expect(todayLines(opening.system)).toHaveLength(1);
    expect(todayLines(opening.system)[0]).toMatch(/^今天是\d{4}年\d{1,2}月\d{1,2}日星期.，现在是\d\d:\d\d（对方那里的时间）。$/);
    expect(opening.system).not.toContain(siteDate(opening.from, OWNER_ZONE));
    const s = (await db.query<{ c: string; state: string }>("select conversation_id as c, state from errands where id = $1", [id])).rows[0]!;
    expect(s.state).toBe("open");

    await reply(id, s.c, "周六可以，几点出发？");
    route = "reply";
    const step = await runWith("早上八点在山脚见，可以吗？");
    expect(either((at) => `今天是${siteDate(at, FRIEND_ZONE)}。`, step.from, step.to)).toContain(todayLines(step.system)[0]);
    expect(step.system).not.toContain(siteDate(step.from, OWNER_ZONE));

    await reply(id, s.c, "好，八点见！");
    route = "done";
    await runWith("太好了，周六八点山脚见，我告诉阿丽。");
    expect((await db.query<{ report: string }>("select errand_report as report from agent_runs where errand_id = $1 and status = 'queued'", [id])).rows).toEqual([{ report: "interim" }]);
    const report = await runWith("小周答应了周六早上八点山脚见。");
    expect(either((at) => `今天是${siteDate(at, OWNER_ZONE)}。`, report.from, report.to)).toContain(todayLines(report.system)[0]);
    expect(report.system).not.toContain(siteDate(report.from, FRIEND_ZONE));
  });
});

describe("a person card's deadline at a step's admission is the database's clock, as the queue's is (hardening, clocks)", () => {
  test("the thread last moved 71.5 hours ago on the database's clock: X's step is admitted — though the app's clock, an hour ahead, says 72.5", async () => {
    expect((await ask("帮我问问小周这周末要不要一起去爬山")).state).toBe("started");
    const id = (await db.query<{ id: string }>("select id from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!.id;
    await runWith("小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末去爬山，你方便吗？");
    const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
    await reply(id, s, "周六可以，几点出发？");
    expect((await db.query<{ step: string }>("select errand_step as step from agent_runs where errand_id = $1 and status = 'queued'", [id])).rows).toEqual([{ step: "step" }]);
    // (Written by the database: `tagMessage` stamps `person_last_at` with its `now()`.)
    await db.query("update errands set person_last_at = now() - interval '71 hours 30 minutes', opened_at = now() - interval '71 hours 40 minutes' where id = $1", [id]);
    route = "reply";
    gateway.reply("早上八点在山脚见，可以吗？");
    const before = gateway.calls.length;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 3_600_000);
    try {
      expect(await app.agentWorker.runOnce()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    await idle();
    // The model was called: the step passed its admission. (Its post holds the deadline on the app's clock: listed in the report, not here.)
    expect(gateway.calls.length).toBe(before + 1);
  });
});

describe("the opening's clock (TZ-6b)", () => {
  test("a person opening says the friend's date and time; an Agent errand's opening keeps its date line alone", () => {
    const at = new Date("2026-12-07T20:00:00Z");
    expect(recipientNow(at, "America/Los_Angeles")).toBe("今天是2026年12月7日星期一，现在是12:00（对方那里的时间）。");
    expect(recipientNow(at, "Asia/Tokyo")).toBe("今天是2026年12月8日星期二，现在是05:00（对方那里的时间）。");
    const agent = { name: "小助", persona: "我是小助。" };
    const owner = { displayName: "阿丽" };
    const person = openingSystemText(agent, owner, { to: { name: "小周", handle: "zhou" }, notes: [], person: true }, at, "America/Los_Angeles").text;
    expect(todayLines(person)).toEqual(["今天是2026年12月7日星期一，现在是12:00（对方那里的时间）。"]);
    const agentErrand = openingSystemText(agent, owner, { to: { name: "阿默", handle: "amo" }, notes: [] }, at, "America/Los_Angeles").text;
    expect(todayLines(agentErrand)).toEqual(["今天是2026年12月7日星期一。"]);
  });

  test("a friend whose zone is not known: the opening is told UTC and says it is UTC, never that it is the friend's (review B6)", () => {
    const at = new Date("2026-12-07T12:00:00Z");
    expect(recipientNow(at, UNKNOWN_ZONE)).toBe("今天是2026年12月7日星期一，现在是12:00（UTC 时间）。");
    const person = openingSystemText({ name: "小助", persona: "我是小助。" }, { displayName: "阿丽" }, { to: { name: "小周", handle: "zhou" }, notes: [], person: true }, at, UNKNOWN_ZONE).text;
    expect(todayLines(person)).toEqual(["今天是2026年12月7日星期一，现在是12:00（UTC 时间）。"]);
  });
});

describe("an errand to a friend who never said a zone (review B6)", () => {
  test("the opening run is told the UTC date and clock, labelled UTC", async () => {
    await db.query("update accounts set time_zone = null where principal_id = $1", [zhou.id]);
    expect((await ask("帮我问问小周这周末要不要一起去爬山")).state).toBe("started");
    const opening = await runWith("小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末去爬山，你方便吗？");
    expect(either((at) => recipientNow(at, UNKNOWN_ZONE), opening.from, opening.to)).toContain(todayLines(opening.system)[0]);
    expect(todayLines(opening.system)[0]).toMatch(/（UTC 时间）。$/);
    expect(opening.system).not.toContain("对方那里的时间");
  });
});
