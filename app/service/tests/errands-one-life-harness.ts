import { afterEach, beforeEach, expect } from "vitest";
import { lockConversation } from "../src/conversations/store.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { deliver, storeAskNames } from "../src/errands/deliver.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { addDelivery, takeOwed } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * The harness of the one-life suites (docs/design/2026-12-08-person-card-one-life.md §9: `tests/errands-one-life-*.test.ts`, the harness of
 * errands-int-fix.test.ts): the app's own worker, errands service and judge seams, a posted person card of A's Agent X to 小周 (P), P's
 * tagged reply through the send route, A's ask through the errands service, and readers of the rows. Call `oneLife()` once at the top of a
 * test file (it registers that file's app and its `beforeEach`). Synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
export const HOLD = 10;
export const OPENING = "小周你好，我是阿丽的 Agent 小助，阿丽想约你这周末一起去爬山，你方便吗？";
const RAW = "帮我问问小周这周末要不要一起去爬山";

type RouteKey = keyof typeof ROUTE_QUESTION.options;

export function oneLife(o: { turnsPerSide?: number; tag?: string; errands?: Record<string, unknown> } = {}) {
  const tag = o.tag ?? "ol";
  const gateway = scriptedGateway();
  const judge = scriptedJudge();
  const errands = { enabled: true, crossOwner: true, holdSeconds: HOLD, intentAt: 0.5, sweepMs: 3_600_000, ...(o.turnsPerSide ? { turnsPerSide: o.turnsPerSide } : {}), ...(o.errands ?? {}) };
  const { app, db } = useApp({
    ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify(errands) }, { social: { enabled: true }, judge: JUDGE }),
    models: gateway,
    judge,
    agentWorker: false,
    tools: true,
  });

  const w = {
    app,
    db,
    gateway,
    judge,
    route: "reply" as RouteKey,
    a: undefined as unknown as Actor,
    zhou: undefined as unknown as Actor,
    x: undefined as unknown as { id: string; own: string },
  };
  const choice = (options: Record<string, string>, top: string, p: number): Record<string, number> => {
    const keys = Object.keys(options);
    return Object.fromEntries(keys.map((k) => [k, k === top ? p : (1 - p) / (keys.length - 1)]));
  };
  function answers(_state: string, questions: readonly { key: string; type: string }[]): ScriptedAnswers {
    const out: ScriptedAnswers = {};
    for (const q of questions) {
      if (q.key === "intent") out.intent = choice(INTENT_QUESTION.options, "ask_contact", 0.9);
      else if (q.key === "next") out.next = choice(ROUTE_QUESTION.options, w.route, 0.9);
      else if (q.key === "continues") out.continues = Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((k) => [k, k === "answer" ? 0.97 : k === "ack_only" ? 0.03 : 0]));
      else if (q.key === "consults") out.consults = w.route === "owner" ? 0.9 : 0.05;
      else if (q.key.startsWith("reveals")) out[q.key] = 0.1;
      else if (q.type !== "choice") out[q.key] = 0.05;
    }
    return out;
  }

  beforeEach(async () => {
    gateway.calls.splice(0);
    judge.calls.splice(0);
    judge.answer(answers);
    w.route = "reply";
    w.a = await signUp(app, `${tag}alice`);
    w.zhou = await signUp(app, `${tag}zhou`);
    await db.query("update principals set display_name = '阿丽' where id = $1", [w.a.id]);
    await db.query("update principals set display_name = '小周' where id = $1", [w.zhou.id]);
    const created = await mustCreateAgent(app, w.a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" }, persona: "我是小助。" });
    w.x = { id: created.id as string, own: created.conversationId as string };
    await befriend(app, w.a, w.zhou);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
  });
  afterEach(() => expect(gateway.pending()).toBe(0));

  const idle = async () => {
    await new Promise((r) => setTimeout(r, 30));
    await app.deps.errands.idle();
  };
  /** One run of the worker, its model answering `text`. Whether a run was claimed. */
  async function runWith(text: string): Promise<boolean> {
    gateway.reply(text);
    const ran = await app.agentWorker.runOnce();
    await idle();
    return ran;
  }
  const ownSay = (sender: string, text: string, txn: string) =>
    db.tx(async (t) => {
      await lockConversation(t, w.x.own);
      return Number((await insertMessage(t, w.x.own, sender, "text", { text }, txn)).seq);
    });
  let txn = 0;
  /** A's ask to X in A–X, through the errands service (the tool's call): its answer. */
  async function ask(text: string): Promise<Record<string, unknown>> {
    const seq = await ownSay(w.a.id, text, `${tag}-ask-${++txn}`);
    const run = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [w.x.own, w.x.id, w.a.id, seq],
    )).rows[0]!.id;
    const got = (await app.deps.errands.ask({ runId: run, agentId: w.x.id, ownerId: w.a.id, conversationId: w.x.own })) as unknown as Record<string, unknown>;
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
    await idle();
    await db.tx(async (t) => {
      await lockConversation(t, w.x.own);
      await takeOwed(t, { agentId: w.x.id, conversationId: w.x.own }, queueClamp(20, 72));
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

  /** A posted card of X's to 小周: open in S. Its id and S. */
  async function openCard(raw: string = RAW): Promise<{ id: string; s: string }> {
    const { rows } = await db.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
       values ($1, $2, $3, $3, $4, true, 'holding', 'person') returning id`,
      [w.a.id, w.x.id, w.zhou.id, w.x.own],
    );
    const id = rows[0]!.id;
    await storeAskNames(db, id);
    const seq = await ownSay(w.a.id, raw, `${tag}-raw-${id}`);
    const askRun = (await db.query<{ id: string }>(
      "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
      [w.x.own, w.x.id, w.a.id],
    )).rows[0]!.id;
    await db.query(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $5, 'started', $3, 0, $4)",
      [w.x.own, seq, id, w.zhou.id, askRun],
    );
    await db.query("update errands set opening_text = $2, hold_until = $3, notes_revision = 0 where id = $1", [id, OPENING, new Date(T0)]);
    await db.tx((t) => recordAccepted(t, id, new Date(T0 - 10_000)));
    await db.tx((t) => addDelivery(t, { errandId: id, ownerId: w.a.id, agentId: w.x.id, kind: "card" }));
    await deliver({ db, log: app.log }, id);
    expect(await postOpening(postDeps(), id)).toBe("posted");
    // The post's work after its commit goes on by itself, and its first step looks for a halt mark (service.ts `afterCommit`): over before
    // the card is given, or it finds the mark a test plants by hand and closes the card first.
    await app.deps.errands.idle();
    const s = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [id])).rows[0]!.c;
    return { id, s };
  }

  /** P's tagged reply through the send route: its status (and seq when stored). */
  async function send(id: string, s: string, text: string): Promise<{ status: number; seq: number | null; code: string | null }> {
    const res = await api(app, w.zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `${tag}-r-${++txn}`, errandReplyOf: id });
    await idle();
    const m = res.json?.message as { seq?: unknown } | undefined;
    return { status: res.status, seq: m && m.seq !== undefined ? Number(m.seq) : null, code: (res.json?.error as string | undefined) ?? (res.json?.code as string | undefined) ?? null };
  }
  const reply = async (id: string, s: string, text: string): Promise<number> => {
    const r = await send(id, s, text);
    expect(r.status).toBe(201);
    return r.seq!;
  };
  /** A's own message in S. Its status. */
  const aSend = async (s: string, text: string) => {
    const res = await api(app, w.a, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `${tag}-a-${++txn}` });
    await idle();
    return res.status;
  };
  /** A's 结束 on the card. Its status. */
  const end = async (id: string) => {
    const status = (await api(app, w.a, "POST", `/api/errands/${id}/end`, {})).status;
    await idle();
    return status;
  };
  /** P's 不回答. Its status. */
  const decline = async (id: string) => {
    const status = (await api(app, w.zhou, "POST", `/api/errands/${id}/decline`, {})).status;
    await idle();
    return status;
  };

  const errandRow = async (id: string) =>
    (await db.query(
      `select state, end_reason, end_cause, end_side, next_side, consulting, revision, fuse, initiator_turns, target_turns, initiator_fuse, target_fuse,
              end_seq::int as end_seq, person_last_at from errands where id = $1`,
      [id],
    )).rows[0] as Record<string, unknown>;
  const runsOf = async (id: string) =>
    (await db.query<{ step: string | null; report: string | null; status: string; turn: number | null }>(
      "select errand_step as step, errand_report as report, status, errand_turn as turn from agent_runs where errand_id = $1 order by created_at, id",
      [id],
    )).rows;
  const queuedOf = async (id: string) => (await runsOf(id)).filter((r) => r.status === "queued");
  const owedOf = async (id: string) =>
    (await db.query<{ side: string; kind: string; upto: number | null }>(
      "select side, kind, upto_seq::int as upto from errand_owed where errand_id = $1 order by side, kind",
      [id],
    )).rows;
  const reportsOf = async (id: string) =>
    (await db.query<{ kind: string; upto: number | null }>("select kind, upto_seq::int as upto from errand_reports where errand_id = $1 and side = 'initiator' order by n", [id])).rows;
  const linesOf = async (id: string) =>
    (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [id])).rows.map((r) => r.code);
  const xPosts = async (s: string) =>
    (await db.query<{ text: string; tag: string | null; seq: number }>(
      "select body ->> 'text' as text, errand_reply_of as tag, seq::int as seq from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq",
      [s, w.x.id],
    )).rows;
  /** A's card in A–X as the page draws it. */
  async function cardOf(errandId: string): Promise<Record<string, unknown>> {
    const page = await api(app, w.a, "GET", `/api/conversations/${w.x.own}/messages?limit=100`);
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
  /** Moves the card's clocks back by `ms`: its opening, its last update and every message of its thread. */
  const age = async (id: string, ms: number) => {
    await db.query("update errands set opened_at = opened_at - make_interval(secs => $2 / 1000.0), person_last_at = person_last_at - make_interval(secs => $2 / 1000.0) where id = $1", [id, ms]);
    await db.query("update messages set created_at = created_at - make_interval(secs => $2 / 1000.0) where errand_reply_of = $1", [id, ms]);
  };

  /** One sweep with the app's configuration and what is built (its posts and notes passes through the app's errands service). */
  const sweepNow = async (config = app.deps.config) => {
    const out = await sweep({
      db,
      config,
      log: app.log,
      post: async (id) => void (await postOpening(postDeps(Date.now()), id)),
      notesPass: () => {},
      afterCommit: (id, o) => app.deps.errands.afterCommit(id, o),
    });
    await idle();
    return out;
  };

  return { w, idle, runWith, sweepNow, ownSay, ask, postDeps, openCard, send, reply, aSend, end, decline, errandRow, runsOf, queuedOf, owedOf, reportsOf, linesOf, xPosts, cardOf, syncOf, lifetimeMs, age };
}
