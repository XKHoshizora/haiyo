import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { deliver, republishCards, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, takeOwed } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { PushEvent } from "../src/sync/hub.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect, type TestSocket } from "./helpers/ws.ts";

/**
 * An errand to a person, P7b part 2 (the controller's browser walk): a person errand that changes state with nothing posted in S — settled
 * and closed by X's final to A, ended by A, declined by P, expired with no reply, unreachable, consulting set or cleared — tells the members
 * of S who have it open (A, the observer, and P) that S changed: S's conversation update (`{type: "conversation", id: S}`), after the
 * commit, so that their card (「2 天内可以回答」, the chip, A's bar 「对话进行中」) is drawn anew without a reload. Published where every such
 * change already passes — the cards drawn again (deliver.ts `pushCards`) —, and so for an errand between two Agents, to its two owners.
 * Synthetic data.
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
let sockets: { a: TestSocket; p: TestSocket };

beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  route = "reply";
  a = await signUp(app, "p7alice");
  zhou = await signUp(app, "p7zhou");
  await db.query("update principals set display_name = '阿丽' where id = $1", [a.id]);
  await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
  const created = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
  x = { id: created.id as string, own: created.conversationId as string };
  await befriend(app, a, zhou);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  sockets = { a: await connect(app, a), p: await connect(app, zhou) };
});

afterEach(async () => {
  expect(gateway.pending()).toBe(0);
  await closeAllSockets();
});

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
  await app.realtime.idle();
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
/** A's ask through the app's own ask tool, its asking run then ended and what X owes taken (errands-p4-person.test.ts's way). */
async function ask(text: string): Promise<Record<string, unknown>> {
  const seq = await ownSay(a.id, text, `p7-ask-${++txn}`);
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
    await takeOwed(t, { agentId: x.id, conversationId: x.own }, queueClamp(20, 72));
  });
  return got;
}

const T0 = Date.now();
const postDeps = (): PostDeps => ({ db, config: app.deps.config, log: app.log, now: () => T0 + 10_000, conversations: app.deps.conversations, social: app.deps.social });

/** A posted card of X's to 小周: the errand open in S. Its id and S. */
async function openCard(): Promise<{ id: string; s: string }> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
     values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
    [a.id, x.id, zhou.id, x.own],
  );
  const id = rows[0]!.id;
  await storeAskNames(db, id);
  const seq = await ownSay(a.id, "帮我问问小周这周末要不要一起去爬山", `p7-raw-${id}`);
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [x.own, x.id, a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $5, 'started', $3, 0, $4)",
    [x.own, seq, id, zhou.id, askRun],
  );
  await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, "小周你好，阿丽想约你周末去爬山。", new Date(T0)]);
  await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
  await db.tx((t) => addDelivery(t, { errandId: id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, log: app.log }, id);
  expect(await postOpening(postDeps(), id)).toBe("posted");
  const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
  await idle();
  return { id, s };
}
const reply = async (id: string, s: string, text: string) => {
  const res = await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `p7-r-${++txn}`, errandReplyOf: id });
  expect(res.status).toBe(201);
  await idle();
};
const errandRow = async (id: string) => (await db.query("select state, end_reason, end_cause, consulting from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const inS = async (s: string) => (await db.query<{ n: number }>("select count(*)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n;

/** Where each socket's events stand now: what comes after is the change's. */
const mark = () => ({ a: sockets.a.events.length, p: sockets.p.events.length });
const isS = (s: string) => (e: PushEvent | Record<string, unknown>) => (e as { type?: string }).type === "conversation" && (e as { id?: string }).id === s;
/** A and P each told S changed, after `from` (each socket's own position). */
async function bothTold(s: string, from: { a: number; p: number }): Promise<void> {
  await sockets.a.waitFor(isS(s), { from: from.a, timeoutMs: 3000 });
  await sockets.p.waitFor(isS(s), { from: from.p, timeoutMs: 3000 });
}

describe("a person errand's state changes with nothing posted in S: A and P are told S changed, after the commit", () => {
  test("ended by A (结束)", async () => {
    const { id, s } = await openCard();
    const before = await inS(s);
    const from = mark();
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await idle();
    expect((await errandRow(id)).state).toBe("ended");
    expect(await inS(s)).toBe(before);
    await bothTold(s, from);
  });

  test("declined by P (不回答)", async () => {
    const { id, s } = await openCard();
    const before = await inS(s);
    const from = mark();
    expect((await api(app, zhou, "POST", `/api/errands/${id}/decline`, {})).status).toBe(200);
    await idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "declined" });
    expect(await inS(s)).toBe(before);
    await bothTold(s, from);
  });

  test("expired with no reply (the sweep)", async () => {
    const { id, s } = await openCard();
    const before = await inS(s);
    // (One life, 097: the deadline runs from the card's last update — both clocks moved.)
    await db.query("update errands set opened_at = $2, person_last_at = $2 where id = $1", [id, new Date(Date.now() - app.deps.config.errands.lifetimeHours * 3_600_000 - 1_000)]);
    const from = mark();
    await sweep({ db, config: app.deps.config, log: app.log, post: async () => {}, notesPass: () => {}, conversations: app.deps.conversations, realtime: app.realtime });
    await idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply" });
    expect(await inS(s)).toBe(before);
    await bothTold(s, from);
  });

  test("unreachable (A unfriends P)", async () => {
    const { id, s } = await openCard();
    const before = await inS(s);
    const from = mark();
    expect((await api(app, a, "DELETE", `/api/friends/${zhou.id}`)).status).toBeLessThan(300);
    await idle();
    expect(await errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable" });
    expect(await inS(s)).toBe(before);
    await bothTold(s, from);
  });

  test("X's post routed done (one life, §2): the card stays open; X's interim to A posts nothing in S", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "好，周六八点见！");
    route = "done";
    expect(await runWith("太好了，周六八点山脚见，我告诉阿丽。")).toBe(true);
    expect((await errandRow(id)).state).toBe("open");
    const before = await inS(s);
    expect(await runWith("小周答应了周六早上八点山脚见。")).toBe(true);
    expect(await inS(s)).toBe(before);
    expect((await errandRow(id)).state).toBe("open");
  });

  test("consulting set (X passes it to A) and cleared (A's supplement)", async () => {
    const { id, s } = await openCard();
    await reply(id, s, "阿丽能不能出一半油钱？");
    route = "owner";
    let from = mark();
    expect(await runWith("这个我得问问阿丽，我转告她后再回复你。")).toBe(true);
    expect((await errandRow(id)).consulting ?? null).toBeNull();
    await bothTold(s, from);
    // X's interim to A: nothing in S.
    expect(await runWith("小周问你能不能出一半油钱。")).toBe(true);
    route = "reply";
    from = mark();
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    expect(await runWith("阿丽说油钱她出一半，周六见？")).toBe(true);
    expect((await errandRow(id)).consulting).toBeNull();
    await bothTold(s, from);
  });
});

describe("the publish itself (deliver.ts `pushCards`)", () => {
  const spies = () => {
    const published: unknown[] = [];
    return {
      published,
      deps: { db, config: app.deps.config, log: app.log, realtime: { pushNoticeAgain: () => Promise.resolve(true) }, conversations: { publish: (e: unknown) => void published.push(e) } },
    };
  };

  test("a person errand's cards drawn again: S's update to A and P, nothing else, no message", async () => {
    const { id, s } = await openCard();
    const { published, deps } = spies();
    expect(await republishCards(deps, id)).toBe(true);
    expect(published).toEqual([{ messages: [], conversations: [{ conversationId: s, principalIds: [a.id, zhou.id] }] }]);
  });

  test("an errand between two of A's own Agents: S's update to A, once", async () => {
    const seeded = await seedErrand(app, { a, state: "open", opened: true, nextSide: "target" });
    const { published, deps } = spies();
    expect(await republishCards(deps, seeded.errand.id)).toBe(true);
    expect(published).toEqual([{ messages: [], conversations: [{ conversationId: seeded.s, principalIds: [a.id] }] }]);
  });
});

describe("an Agent errand's end, however it came: both owners, who may have S open, are told S changed", () => {
  const endings: Record<string, (e: Awaited<ReturnType<typeof seedErrand>>, b: Actor) => Promise<unknown>> = {
    "ended by the asking owner": (e) => api(app, a, "POST", `/api/errands/${e.errand.id}/end`, {}),
    "ended by the other owner": (e, b) => api(app, b, "POST", `/api/errands/${e.errand.id}/end`, {}),
    "the asking Agent deleted": (e) => api(app, a, "DELETE", `/api/agents/${e.x}`),
    "the asked Agent deleted": (e, b) => api(app, b, "DELETE", `/api/agents/${e.y}`),
    "one owner blocks the other": (_, b) => api(app, b, "PUT", `/api/blocks/${a.id}`),
    "the other owner's account closed": (_, b) => api(app, b, "POST", "/api/me/delete", { password: b.password }),
    "its time is up (the sweep)": async (e) => {
      await db.query("update errands set opened_at = $2 where id = $1", [e.errand.id, new Date(Date.now() - app.deps.config.errands.lifetimeHours * 3_600_000 - 1_000)]);
      await app.deps.errands.sweep();
    },
  };
  for (const [name, end] of Object.entries(endings)) {
    test(name, async () => {
      const b = await signUp(app, "p7bob");
      await befriend(app, a, b);
      const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
      const other = await connect(app, b);
      await idle();
      const from = { a: sockets.a.events.length, b: other.events.length };
      await end(e, b);
      await idle();
      expect(["ended", "done"]).toContain((await errandRow(e.errand.id)).state);
      // Told once the end can be read: what an open page asks for then says so.
      await sockets.a.waitFor(isS(e.s!), { from: from.a, timeoutMs: 3000 });
      expect((await api(app, a, "GET", `/api/conversations/${e.s}`)).json).toMatchObject({ errand: { id: e.errand.id, state: expect.stringMatching(/^(ended|done)$/) } });
      // (Who closed their account is signed out everywhere.)
      if (!name.includes("account closed")) await other.waitFor(isS(e.s!), { from: from.b, timeoutMs: 3000 });
    });
  }
});
