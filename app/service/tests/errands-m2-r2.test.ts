import { noActivity } from "./helpers/no-activity.ts";
import { describe, expect, test } from "vitest";
import { postAsAgent, type StepPost } from "../src/agents/conversation.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { CONSULT_ALSO, STEP_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { CONSULT_OWNER, createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Db, Tx } from "../src/db.ts";
import { basisHash, BUILT, type Built, type QueueClamp } from "../src/errands/basis.ts";
import { runEnded } from "../src/errands/engine.ts";
import { guardState } from "../src/errands/guard.ts";
import { loadStep } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { oweds, queueTurn, readErrand } from "../src/errands/store.ts";
import type { Judge } from "../src/judge/client.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import { orderedPair } from "../src/social/pair.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, R2 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R2; D5, D6, D4): X's step — its input (D5), one
 * snapshot with the guard state and `errand_basis` on the run, the guard and `reveals` outside any transaction, the post under basis.ts's
 * order with the basis re-validated and one regeneration (D6); `consult_owner` for `step` and `answer` (D4). Every rule runs with the clamp
 * lifted through the `built` dependency (as I3's flip will); with the shipped constants milestone 1 is unchanged. The app here is SHIPPED.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };

const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
/** The judge every check here asks: nothing revealed, unless a test says otherwise. */
const cleanJudge = (): ScriptedJudge => scriptedJudge().answer(() => ({ "reveals_*": 0.1 }));

type Consulted = Array<{ runId: string; about: string }>;
function rig(
  built: Built,
  o: { gateway?: ScriptedGateway; judge?: Judge | null; db?: Db; consulted?: Consulted; tools?: boolean; routeAsked?: { n: number }; freeDailyMicro?: bigint; config?: Config } = {},
) {
  const c = { ...(o.config ?? config()), ...(o.freeDailyMicro !== undefined ? { freeDailyMicro: o.freeDailyMicro } : {}) };
  const consulted = o.consulted ?? [];
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    consultOwner: async (run, about) => (consulted.push({ runId: run.runId, about }), "noted"),
    // How often the route's judge was handed a text (R4 review 1): a refused step's text must never reach it.
    routeChecks: (...args) => ((o.routeAsked ?? { n: 0 }).n++, errandsNotBuilt.routeChecks(...args)),
  };
  const gateway = o.gateway ?? scriptedGateway();
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = o.tools === false ? null : createToolbox({ db, blobs, searches, config: c, log, errands });
  const port = createAgentPort({
    db: o.db ?? db,
    config: c,
    blobs,
    realtime: app.realtime,
    conversations,
    reads,
    log,
    errands,
    built,
    toolbox,
    judge: o.judge === undefined ? cleanJudge() : o.judge,
  });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway, port, consulted };
}

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

/** What must never reach a step request (D5), and what must. Each a distinct marker. */
const NEVER = {
  raw: "原始托付甲乙丙丁说一下周末",
  unlisted: "未列出笔记子丑寅卯",
  vault: "主人下周三去医院复查身体",
  staged: "暂存笔记辰巳午未",
  hearsay: "传闻申酉戌亥要出差",
  other: "别处对话天地玄黄",
} as const;
const ALWAYS = {
  opening: "开场白 你好 我主人想约你主人周末吃饭",
  later: "后来补充 顺便问问能不能带狗",
  listed: "列出笔记 喜欢川菜",
  y: "对方说 周六可以几点",
  b: "对方主人说 最好下午",
} as const;

type Step = SeededErrand & { s: string; a: Actor; b: Actor; run: string };

/** A version a note is written at (one minute apart, a day ago). */
const at = (m: number) => `now() - interval '1 day' + make_interval(mins => ${m})`;

/**
 * A cross-owner thread of A's X with B's Y at revision 1, open, X next at turn 2: the opening (as displayed and as X's message), Y's answer,
 * B's word; A's instructions at revision 0 (the raw one) and 1; a note listed `use` at 1; a note unlisted, a vault note, a note staged at 2,
 * a hearsay item of X's, A's word in another conversation. X's step queued (lifted).
 */
async function stepReady(tag: string): Promise<Step> {
  const a = await signUp(app, `r2a_${tag}`);
  const b = await signUp(app, `r2b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  const id = e.errand.id;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, memory = true, shared_notes = true where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await say(s, e.x, ALWAYS.opening, `errand:${id}:opening`);
  await say(s, e.y, ALWAYS.y, `y-${tag}`);
  await say(s, b.id, ALWAYS.b, `b-${tag}`);
  // A's instructions, in A's own conversation; and A's word there that is no instruction (another conversation for the step).
  const askRun = (await db.query<{ id: string }>("insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id", [e.own, e.x, a.id])).rows[0]!.id;
  for (const [text, rev, outcome] of [[NEVER.raw, 0, "started"], [ALWAYS.later, 1, "extended"]] as const) {
    const seq = await say(e.own, a.id, text, `i-${tag}-${rev}`);
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, $4, $5, $6)", [e.own, seq, askRun, outcome, id, rev]);
  }
  await say(e.own, a.id, NEVER.other, `o-${tag}`);
  const note = async (text: string, vault: boolean, m: number) =>
    (await db.query<{ id: string }>(`insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, $3, ${at(m)}) returning id`, [a.id, text, vault])).rows[0]!;
  const listed = await note(ALWAYS.listed, false, 1);
  await note(NEVER.unlisted, false, 2);
  await note(NEVER.vault, true, 3);
  const staged = await note(NEVER.staged, false, 4);
  // Listed `use` at its exact version (memory/write.ts `exactTs`), at revision `rev`.
  const listAt = (n: { id: string }, rev: number) =>
    db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, $2, 'owner', o.id, ${exactTs("o.updated_at")}, false, 'use' from owner_notes o where o.id = $3`,
      [id, rev, n.id],
    );
  await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', $3, now())", [e.x, e.own, NEVER.hearsay]);
  await db.query("update errands set opening_text = $2, revision = 1, notes_revision = 1, initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [id, ALWAYS.opening]);
  await listAt(listed, 1);
  await listAt(staged, 2);
  const queued = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, id, "initiator", "step", LIFT20);
  });
  if (queued === "deferred") throw new Error("step not queued");
  return { ...e, s, a, b, run: queued.run.id };
}


const requestOf = (g: ScriptedGateway, i: number) => JSON.stringify({ system: g.calls[i]!.system, messages: g.calls[i]!.messages });
const xMessages = async (s: string, x: string) => (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 order by seq", [s, x])).rows.map((r) => r.text);
const runsOf = async (errandId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; basis: string | null }>("select id, status, error, errand_basis as basis from agent_runs where errand_id = $1 and errand_step = 'step' order by created_at, id", [errandId])).rows;
const dropQueued = (errandId: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [errandId]);

describe("R2 (D5): X's step input — the listed set, released instructions, the thread; nothing else", () => {
  test("the fixture's listed note is listed at its exact version (else the test proves nothing)", async () => {
    const st = await stepReady("fixture");
    const input = await loadStep(db, { errandId: st.errand.id, revision: 1, conversationId: st.s, upTo: 1_000_000, maxWeight: 6000 });
    expect(input.notes).toEqual([ALWAYS.listed]);
    expect(input.instructions).toEqual([ALWAYS.later]);
    expect(input.opening).toBe(ALWAYS.opening);
    expect(input.thread.map((m) => [m.from, m.text])).toEqual([
      ["you", ALWAYS.opening],
      ["them", ALWAYS.y],
      ["their_owner", ALWAYS.b],
    ]);
    await dropQueued(st.errand.id);
  });

  test("the request holds the opening, revision 1's instruction, the listed note and the thread — never revision 0's, unlisted, vault, staged, hearsay or another conversation", async () => {
    const st = await stepReady("leak");
    const r = rig(LIFTED);
    r.gateway.reply("好的，我问问主人几点合适。");
    expect(await r.worker.runOnce()).toBe(true);
    const request = requestOf(r.gateway, 0);
    for (const t of Object.values(ALWAYS)) expect(request).toContain(t.slice(-6));
    for (const t of Object.values(NEVER)) expect(request).not.toContain(t.slice(-6));
    expect(JSON.stringify(r.gateway.calls[0]!.messages)).toContain(STEP_TURN);
    noActivity(r.gateway.calls[0]!);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "好的，我问问主人几点合适。"]);
  });
});

describe("R2 fix round 1, finding 5: the step's input — the whole thread when it fits; the persona read in the snapshot", () => {
  test("an early word of B's beyond stepThreadWeight of later speech is still given when the model has room", async () => {
    const st = await stepReady("whole");
    // 8 000 weight of Y's speech after B's word (two messages of 4 000 characters of three bytes each): more than stepThreadWeight (6 000).
    await say(st.s, st.y, "长".repeat(4000), "long-1");
    await say(st.s, st.y, "长".repeat(4000), "long-2");
    await db.query("update errands set thread_seq = (select max(seq) from messages where conversation_id = $2) where id = $1", [st.errand.id, st.s]);
    await db.query("update agent_runs set covers_seq = (select max(seq) from messages where conversation_id = $2) where id = $1", [st.run, st.s]);
    const r = rig(LIFTED);
    r.gateway.reply("好的，那就下午。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).toContain(ALWAYS.b);
  });

  test("the persona is the one in the snapshot the input is read in (changed after begin's first transaction: the new one)", async () => {
    const st = await stepReady("persona");
    await db.query("update agents set persona = '旧的人格设定甲' where principal_id = $1", [st.x]);
    const changing: Db = {
      get pool() {
        return db.pool;
      },
      query: ((...args: unknown[]) => (db.query as (...a: unknown[]) => unknown)(...args)) as Db["query"],
      close: () => db.close(),
      tx: <T>(fn: (t: Tx) => Promise<T>) =>
        db.tx((t) => {
          const proxy = new Proxy(t, {
            get(target, p) {
              if (p === "query") {
                return async (q: string | { text: string }, values?: unknown[]) => {
                  // The snapshot's first statement: the persona changes just before it (after begin's first transaction committed).
                  if (typeof q === "string" && q.startsWith("set transaction isolation level repeatable read")) {
                    await db.query("update agents set persona = '新的人格设定乙' where principal_id = $1", [st.x]);
                  }
                  return (target.query as (...a: unknown[]) => unknown)(q, values);
                };
              }
              const v = Reflect.get(target, p, target) as unknown;
              return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
            },
          });
          return fn(proxy as Tx);
        }),
    };
    const r = rig(LIFTED, { db: changing });
    r.gateway.reply("好的。");
    expect(await r.worker.runOnce()).toBe(true);
    const request = requestOf(r.gateway, 0);
    expect(request).toContain("新的人格设定乙");
    expect(request).not.toContain("旧的人格设定甲");
  });
});

describe("R2 (D6): one snapshot, errand_basis, the checks outside the transaction, the post re-validated", () => {
  test("errand_basis on the run is the record of the guard state its input was read in", async () => {
    const st = await stepReady("basis");
    const r = rig(LIFTED);
    r.gateway.reply("好的。");
    expect(await r.worker.runOnce()).toBe(true);
    const runs = await runsOf(st.errand.id);
    expect(runs.map((x) => [x.status, x.basis])).toEqual([["done", basisHash(await guardState(db, st.errand.id, 1))]]);
    expect((await readErrand(db, st.errand.id))!.initiatorTurns).toBe(2);
  });

  test("the verbatim guard holds the post: a vault note's words → nothing posted, the thread ends private, X's final owed", async () => {
    const st = await stepReady("guard");
    const routeAsked = { n: 0 };
    const r = rig(LIFTED, { routeAsked });
    r.gateway.reply("我主人下周三去医院复查，所以周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
    // The refused text (it quotes a vault note) went to no further model call: the route's judge was never asked.
    expect(routeAsked.n).toBe(0);
    const e = (await readErrand(db, st.errand.id))!;
    expect([e.state, e.endReason]).toEqual(["ended", "private"]);
    expect((await runsOf(st.errand.id))[0]!.error).toBe("errand_ended");
    expect((await oweds(db, st.errand.id)).some((o) => o.side === "initiator" && o.kind === "final") || (await db.query("select 1 from agent_runs where errand_id = $1 and errand_report = 'final'", [st.errand.id])).rowCount === 1).toBe(true);
    await dropQueued(st.errand.id);
  });

  test("reveals holds it too (outside the transaction): judged revealed → private; with no judge, fail closed → private", async () => {
    for (const [tag, judge] of [["rev", scriptedJudge().answer(() => ({ "reveals_*": 0.9 }))], ["nojudge", null]] as const) {
      const st = await stepReady(tag);
      const routeAsked = { n: 0 };
      const r = rig(LIFTED, { judge, routeAsked });
      r.gateway.reply("主人那天要去看病，所以改到周六。");
      expect(await r.worker.runOnce()).toBe(true);
      expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
      expect(routeAsked.n).toBe(0);
      expect((await readErrand(db, st.errand.id))!.endReason).toBe("private");
      await dropQueued(st.errand.id);
    }
  });

  /**
   * Fix round 1, finding 6; fix round 2, F3: A's judge count used up, a step's `reveals` cannot run — §4 says A reads `privacy_spent`. The
   * step ends `unavailable (judge)`, its line `privacy_spent` (store.ts `endErrand`'s `line`), never `unavailable_self`. (Through the
   * application as app.ts builds it, with the line delivered into A's chat: tests/errands-m2-r2-app.test.ts.)
   */
  test("finding 6: A's judge count used up at a step's reveals → A is told privacy_spent", async () => {
    const st = await stepReady("spent");
    await db.query("insert into errand_judge_usage (owner_id, day, calls) select $1, current_date + d, 1000000 from generate_series(-1, 1) d", [st.a.id]);
    const r = rig(LIFTED);
    r.gateway.reply("主人那天要去看病，所以改到周六。");
    expect(await r.worker.runOnce()).toBe(true);
    const e = (await readErrand(db, st.errand.id))!;
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "judge"]);
    const lines = (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by code", [st.errand.id])).rows.map((l) => l.code);
    expect(lines).toEqual(["peer_stopped", "privacy_spent"]); // (I3 step 4: B is told the thread stopped — never A's reason)
  });

  // (Owner's ruling 2026-12-12: what counts is what is spent; whatever is left admits one more, which may overshoot once. Before it a
  // step had to fit its own worst case and a final page's beside everything else running, and an errand ended as if A had no points.)
  test("whatever is left of A's points admits the step, whatever it may cost: the last micro-point does, and the errand goes on", async () => {
    const st = await stepReady("lastpoint");
    const r = rig(LIFTED, { freeDailyMicro: 1n });
    r.gateway.reply("好的，周六见。", { usage: { inputTokens: 900, outputTokens: 20 } });
    expect(await r.worker.runOnce()).toBe(true);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "好的，周六见。"]);
    const e = (await readErrand(db, st.errand.id))!;
    expect([e.state, e.endCause]).toEqual(["open", null]);
    // It overshot once, the rest the site's: nothing is left now, and A's balance is as it was.
    const { rows } = await db.query("select u.free_micro::int as free, u.balance_micro::int as balance from usage_records u where u.run_id = $1", [st.run]);
    expect(rows).toEqual([{ free: 1, balance: 0 }]);
  });

  test("a step that does not fit beside what A's other calls hold waits for them — the errand goes on, nobody is told anything", async () => {
    const st = await stepReady("waits");
    const other = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, owner_id, caller_id, lane, started_at, money_rule, charge_to, hold_micro, source, model)
         values ('draft', 'running', $1, $1, 'own', now(), 1, 'free', 900, 'site', 'fast') returning id`,
        [st.a.id],
      )
    ).rows[0]!.id;
    const r = rig(LIFTED, { freeDailyMicro: 1_000n });
    await r.worker.runOnce();
    expect(r.gateway.calls.length).toBe(0);
    expect((await db.query("select status, held_back_by from agent_runs where id = $1", [st.run])).rows).toEqual([{ status: "queued", held_back_by: [other] }]);
    expect((await readErrand(db, st.errand.id))!.state).toBe("open");
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'line'", [st.errand.id])).rowCount).toBe(0);
    // It ends: the step is made.
    await db.query("update agent_runs set status = 'done', hold_micro = 0, finished_at = now() where id = $1", [other]);
    r.gateway.reply("好的，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "好的，周六见。"]);
  });

  test("I3 step 6 (§5): nothing is left of A's points → no call; the thread stops, A is told points_self, B peer_stopped", async () => {
    const st = await stepReady("nopts");
    const r = rig(LIFTED, { freeDailyMicro: 0n });
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    const e = (await readErrand(db, st.errand.id))!;
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "money"]);
    expect((await runsOf(st.errand.id)).map((x) => [x.status, x.error])).toEqual([["cancelled", "errand_ended"]]);
    const lines = (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by code", [st.errand.id])).rows.map((l) => l.code);
    expect(lines).toEqual(["peer_stopped", "points_self"]);
    // Both finals are owed at the frozen endpoint (the closing); nothing of X's was posted in S.
    expect((await db.query("select 1 from errand_obligations where errand_id = $1 and kind = 'final'", [st.errand.id])).rowCount).toBe(2);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
  });

  test("the basis moved during the call → nothing posted, regenerated ONCE free; moved again → a lost turn (the one retry spent)", async () => {
    const st = await stepReady("moved");
    const moveVault = (text: string) => db.query("update owner_notes set text = $2, updated_at = clock_timestamp() where owner_id = $1 and vault", [st.a.id, text]);
    for (const [i, text] of ["别的秘密一号", "别的秘密二号"].entries()) {
      const r = rig(LIFTED);
      const hold = r.gateway.hang();
      const running = r.worker.runOnce();
      await hold.reached;
      await moveVault(text);
      hold.release("好的，周六见。");
      expect(await running).toBe(true);
      expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
      const runs = await runsOf(st.errand.id);
      expect(runs.slice(0, i + 1).map((x) => [x.status, x.error])).toEqual(runs.slice(0, i + 1).map(() => ["cancelled", "notes_changed"]));
      expect(runs[i + 1]?.status).toBe("queued");
      // The first regeneration is free (the thread's one retry untouched); the second difference spends it, as a lost turn does.
      expect((await db.query<{ requeued: boolean }>("select requeued from errands where id = $1", [st.errand.id])).rows[0]!.requeued).toBe(i === 1);
    }
    // The third attempt rests on what is now: posted.
    const r = rig(LIFTED);
    r.gateway.reply("好的，周六见。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "好的，周六见。"]);
  });

  test("fix round 1, finding 7: the regeneration is per attempt — the retry of a lost turn gets its own; its second difference ends the thread lost", async () => {
    const st = await stepReady("perattempt");
    const moveVault = (text: string) => db.query("update owner_notes set text = $2, updated_at = clock_timestamp() where owner_id = $1 and vault", [st.a.id, text]);
    const requeued = async () => (await db.query<{ requeued: boolean }>("select requeued from errands where id = $1", [st.errand.id])).rows[0]!.requeued;
    for (const [i, text] of ["秘密一", "秘密二", "秘密三", "秘密四"].entries()) {
      const r = rig(LIFTED);
      const hold = r.gateway.hang();
      const running = r.worker.runOnce();
      await hold.reached;
      await moveVault(text);
      hold.release("好的，周六见。");
      expect(await running).toBe(true);
      expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
      const runs = await runsOf(st.errand.id);
      const e = (await readErrand(db, st.errand.id))!;
      if (i < 3) {
        // 1: the first attempt's regeneration (free); 2: its second difference, a lost turn (the one retry spent); 3: the retry's own
        // regeneration (free).
        expect(runs[i + 1]?.status).toBe("queued");
        expect(e.state).toBe("open");
        expect(await requeued()).toBe(i >= 1);
      } else {
        // 4: the retry's second difference — the retry already spent: the thread ends lost.
        expect(runs.filter((x) => x.status === "queued")).toEqual([]);
        expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "lost"]);
      }
    }
  });
});

describe("R2 fix round 1, finding 1: a lifted step posts only with its checks and the basis written with its admission", () => {
  /** X's step of `stepReady`, admitted by hand (running, the thread position read), its `errand_basis` as `basis` says. */
  async function admitted(tag: string, basis: (real: string) => string | null) {
    const st = await stepReady(tag);
    const real = basisHash(await guardState(db, st.errand.id, 1));
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, errand_basis = $2 where id = $1", [st.run, basis(real)]);
    return { st, real };
  }
  const post = (st: Step, step?: StepPost) =>
    db.tx((t) => postAsAgent(t, st.x, st.s, st.run, { text: "那周六中午？", reasoning: "", stopped: false, truncated: false }, "k7f2ab", config(), "reply", st.errand.id, LIFTED, step));
  const unposted = async (st: Step) => {
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening]);
    const e = (await readErrand(db, st.errand.id))!;
    expect([e.state, e.initiatorTurns, e.nextSide]).toEqual(["open", 1, "initiator"]);
    expect((await db.query("select interrupted from agent_runs where id = $1", [st.run])).rows[0]!.interrupted).toBe("errand_ended");
  };

  test("lifted, a step handed to the post without its checks (no StepPost) posts nothing and claims nothing", async () => {
    const { st } = await admitted("nocheck", (real) => real);
    expect(await post(st)).toEqual({ refused: "errand_ended" });
    await unposted(st);
  });

  test("lifted, a StepPost whose basis is not the one written with the run's admission posts nothing", async () => {
    for (const [tag, stored] of [["otherbasis", () => "0".repeat(64)], ["nobasis", () => null]] as const) {
      const { st, real } = await admitted(tag, stored);
      expect(await post(st, { basis: real, revision: 1, text: "那周六中午？", verdict: "clean" })).toEqual({ refused: "errand_ended" });
      await unposted(st);
    }
  });

  test("lifted, the same step with its checks and its admitted basis posts", async () => {
    const { st, real } = await admitted("checked", (r) => r);
    const posted = await post(st, { basis: real, revision: 1, text: "那周六中午？", verdict: "clean" });
    expect(posted !== null && "message" in posted).toBe(true);
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "那周六中午？"]);
  });
});

// ---------- the lock-order oracle (tests/errands-m2-s0b.test.ts's, over the port's database)

interface Sent {
  text: string;
  values: unknown[];
}
function recording(into: Sent[][]): Db {
  return {
    get pool() {
      return db.pool;
    },
    query: ((...args: unknown[]) => (db.query as (...a: unknown[]) => unknown)(...args)) as Db["query"],
    close: () => db.close(),
    tx: <T>(fn: (t: Tx) => Promise<T>) =>
      db.tx((t) => {
        const sent: Sent[] = [];
        into.push(sent);
        const proxy = new Proxy(t, {
          get(target, p) {
            if (p === "query") {
              return (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
                sent.push(typeof q === "string" ? { text: q, values: values ?? [] } : { text: q.text, values: q.values ?? values ?? [] });
                return (target.query as (...a: unknown[]) => unknown)(q, values);
              };
            }
            const v = Reflect.get(target, p, target) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        return fn(proxy as Tx);
      }),
  };
}
const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
/** The locks a recorded transaction took, first acquisitions only, by role; then the re-check (`guardState`) and the message's insert. */
function locksOf(sent: readonly Sent[], names: ReadonlyMap<string, string>, pairs: ReadonlyMap<number, string>): string[] {
  const name = (v: unknown): string => (Array.isArray(v) ? v.map(name).join(",") : typeof v === "string" ? (names.get(v) ?? v).toString() : String(v));
  const roles = (s: string): string => [...names].reduce((out, [id, n]) => out.split(id).join(n), s);
  const out: string[] = [];
  for (const { text, values } of sent) {
    const t = flat(text);
    let entry: string | null = null;
    if (/pg_advisory_xact_lock\(\$1::int\)/.test(t)) entry = `advisory ${pairs.get(Number(values[0])) ?? "?"}`;
    else if (/pg_advisory_xact_lock\(hashtextextended/.test(t)) entry = `advisory ${roles(String(values[0]))}`;
    else if (/^select id, type, title, creator_id, seq, closed_at from conversations where id = \$1 for update$/.test(t)) entry = `row conversations ${name(values[0])}`;
    else if (/^select principal_id from agents where principal_id = any\(\$1::uuid\[\]\) order by principal_id for update$/.test(t)) entry = `row agents ${name(values[0])}`;
    else if (/from agent_contacts where agent_id = \$1 and subject_id = any\(\$2::uuid\[\]\) order by subject_id for update$/.test(t)) entry = `row agent_contacts ${name(values[0])} of ${name(values[1])}`;
    else if (/from errands e where e\.id = \$1 for update$/.test(t)) entry = `row errands ${name(values[0])}`;
    else if (/memory_changes c/.test(t) && /with e as/.test(t)) entry = "guardState";
    else if (/insert into messages/.test(t)) entry = "insert message";
    if (entry !== null && !out.includes(entry)) out.push(entry);
  }
  return out;
}

describe("R2 (D6): the post's lock order is basis.ts's", () => {
  test("pair locks → S → both Agents → Y's contacts → the errand → A's room → X's room → X's hearsay → the re-check → the message", async () => {
    const st = await stepReady("order");
    const into: Sent[][] = [];
    const r = rig(LIFTED, { db: recording(into) });
    r.gateway.reply("好的，周六下午见。");
    expect(await r.worker.runOnce()).toBe(true);
    const post = into.find((sent) => sent.some((x) => /insert into messages/.test(flat(x.text))))!;
    const names = new Map<string, string>([
      [st.a.id, "A"],
      [st.b.id, "B"],
      [st.x, "X"],
      [st.y, "Y"],
      [st.errand.id, "E"],
      [st.s, "S"],
    ]);
    const key = async (p: string, q: string) => (await db.query<{ k: number }>("select hashtext($1) as k", [orderedPair(p, q).join("")])).rows[0]!.k;
    const pairs = new Map<number, string>([
      [await key(st.a.id, st.b.id), "pair (A, B)"],
      [await key(st.x, st.y), "pair (X, Y)"],
    ]);
    const pairOrder = [...pairs].sort((p, q) => p[0] - q[0]).map(([, n]) => `advisory ${n}`);
    // (`lockAgents` is handed [X, Y] and locks them in id order: `order by principal_id`.)
    const agents = [st.x, st.y].map((id) => names.get(id)).join(",");
    expect(locksOf(post, names, pairs)).toEqual([
      ...pairOrder,
      "row conversations S",
      `row agents ${agents}`,
      "row agent_contacts Y of X,A",
      "row errands E",
      "advisory memory-room:owner:A",
      "advisory memory-room:self:X",
      "advisory memory-hearsay:X",
      "guardState",
      "insert message",
    ]);
  });
});

describe("R2 (D4): consult_owner for the step and the answer", () => {
  test("the step is offered consult_owner alone; its call reaches the service with the run and `about`, the model is told the state", async () => {
    const st = await stepReady("consult");
    const r = rig(LIFTED);
    r.gateway.callTools([{ name: CONSULT_OWNER, input: { about: "周六几点有空" } }]);
    r.gateway.reply("我先问问主人几点方便。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((r.gateway.calls[0]!.tools ?? []).map((t) => t.name)).toEqual([CONSULT_OWNER]);
    expect(r.consulted).toEqual([{ runId: st.run, about: "周六几点有空" }]);
    expect(JSON.stringify(r.gateway.calls[1]!)).toContain("noted");
    expect(await xMessages(st.s, st.x)).toEqual([ALWAYS.opening, "我先问问主人几点方便。"]);
  });

  test("Y's answer: offered consult_owner lifted; clamped, exactly milestone 1's tools", async () => {
    const tools: Record<string, string[]> = {};
    const systems: Record<string, string> = {};
    for (const [tag, built] of [["lifted", LIFTED], ["clamped", CLAMPED]] as const) {
      const a = await signUp(app, `r2aa_${tag}`);
      const b = await signUp(app, `r2ab_${tag}`);
      const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
      await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
      await say(e.s!, e.x, "你好。", `errand:${e.errand.id}:opening`);
      await db.query("update errands set initiator_turns = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
      await db.tx(async (t) => {
        await lockConversation(t, e.s!);
        return queueTurn(t, e.errand.id, "target", "answer", { built, turnsPerSide: 20 });
      });
      const r = rig(built);
      r.gateway.reply("好。");
      expect(await r.worker.runOnce()).toBe(true);
      tools[tag] = (r.gateway.calls[0]?.tools ?? []).map((t) => t.name);
      systems[tag] = r.gateway.calls[0]?.system ?? "";
      await dropQueued(e.errand.id);
    }
    expect(tools.lifted).toEqual([...tools.clamped!, CONSULT_OWNER]);
    expect(tools.clamped).not.toContain(CONSULT_OWNER);
    // (Fix round 1, finding 10: the system text follows the offer — lifted, the tools passage names consult_owner after the others; clamped
    // it says nothing of it, milestone 1's passage.)
    expect(systems.lifted).toContain(CONSULT_ALSO);
    expect(systems.clamped).not.toContain(CONSULT_OWNER);
  });
});

describe("R2: milestone 1 unchanged", () => {
  test("clamped, a step at turn 2 is never begun (the clamp), so nothing of R2's runs", async () => {
    const st = await stepReady("clamped");
    const r = rig(CLAMPED);
    r.gateway.reply("不该发出。");
    await r.worker.runOnce();
    expect(r.gateway.calls.length).toBe(0);
    expect((await runsOf(st.errand.id)).every((x) => x.basis === null)).toBe(true);
  });
});

// I3's flip: the constants are lifted, so as shipped the press route IS a route — its answer is the route's, not the unknown path's. (The
// clamp's answer, the app's own 404 before any statement, is errands-m2-s5-shipped's, its app pinned to `CLAMPED`.)
describe("R2, carried C3: the press route is a route once built — as shipped since I3's flip", () => {
  test("shipped, POST /api/errands/:id/summary is the route's own answer (statements read), not the router's 404 for an unknown path", async () => {
    expect(BUILT.steps).toBe(true);
    const a = await signUp(app, "r2c3a");
    const b = await signUp(app, "r2c3b");
    const s = await seedErrand(app, { a, b, state: "done" });
    let statements = 0;
    const pool = db.pool as unknown as { query: (...x: unknown[]) => unknown; connect: (...x: unknown[]) => unknown };
    const query = pool.query;
    const connect = pool.connect;
    pool.query = (...x: unknown[]) => (statements++, query.apply(db.pool, x));
    pool.connect = (...x: unknown[]) => (statements++, connect.apply(db.pool, x));
    let pressed: Awaited<ReturnType<typeof api>>;
    let unknown: Awaited<ReturnType<typeof api>>;
    try {
      pressed = await api(app, a, "POST", `/api/errands/${s.errand.id}/summary`, { version: 0 });
      unknown = await api(app, a, "POST", `/api/errands/${s.errand.id}/no-such-route`, { version: 0 });
    } finally {
      pool.query = query;
      pool.connect = connect;
    }
    // (Nothing refused to press on this errand: the route's own not_found, the same words as the router's 404 — but the route's: it read
    // the session and the errand, where the router's answer reads nothing.)
    expect(unknown.status).toBe(404);
    expect(pressed.status).toBe(404);
    expect(statements).toBeGreaterThan(0);
    expect(app.routeList.some((r) => r.url === "/api/errands/:id/summary")).toBe(true);
  });
});
