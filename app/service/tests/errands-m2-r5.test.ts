import { describe, expect, test } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { END_REPORT_DATA, END_REPORT_TASK, endReportSystemText, REPORT_LATE, REPORT_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { deliverPending } from "../src/errands/deliver.ts";
import { lockAgentsOf } from "../src/agents/store.ts";
import { closingLine, endCancelled, lateMessage, oweFinals, ownerInThread, oweTargetFinal, runEnded, settleAtPost, takeTargetReport } from "../src/errands/engine.ts";
import { endThread } from "../src/errands/opening.ts";
import { sweep, type SweepDeps } from "../src/errands/sweep.ts";
import { askerAdmissible, summaryPress } from "../src/errands/limits.ts";
import { coveredSince, loadEndReport, loadReport, unreportedSpeech } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, endErrand, lockErrand, oweFinal, oweds, owedKey, queueSummary, queueTurn, readErrand, settleErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { backendPid, waitersBehind } from "./helpers/locks.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, task R5 (docs/design/2026-12-01-errands-m2-plan.md, revision 3): Y's reports (D12) — `loadEndReport` (persona and
 * thread only, labels reversed, never `disclosedSet`), `endReportSystemText`, final on `done` and `ended` (paged with running summary,
 * frozen at `end_seq`, B's closing lines by cause), late after `done` only (never after an End), B's share admission (`askerAdmissible`
 * `{kind: "report"}`, B's N, B's own points, refusal recorded with `no_summary_b`, B's press 「让 {Y} 总结一下」 on lane `own` caller B),
 * same-owner `own` (one final in all: X's alone), and clamped milestone-1 parity.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED = { steps: true, extensions: true };
const LIFT20 = { built: LIFTED, turnsPerSide: 20, lifetimeHours: 72 };
const FREE = ["site", "fast"] as const;
const PAID = ["site", "thinker"] as const;
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

const config = (o: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...o },
});

const errandsDeps = (o: Partial<ErrandsDeps> = {}): ErrandsDeps => ({
  ...errandsNotBuilt,
  runEnded,
  askerAdmissible,
  afterCommit: () => {},
  ...o,
});

function rig(built: { steps: boolean; extensions: boolean }, cfg = config(), gateway = scriptedGateway(), errands = errandsDeps()) {
  const { blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db, config: cfg, blobs, realtime: app.realtime, conversations, reads, log, errands, built });
  const byHand = createAgentWorker({ port, models: gateway, runTimeoutMs: cfg.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: cfg.tools });
  const worker = {
    runOnce: async () => {
      const ran = await byHand.runOnce();
      if (ran) await deliverPending({ db, config: cfg, log });
      return ran;
    },
  };
  return { port, worker, gateway };
}

async function withModel(ids: string[], model: readonly [string, string]) {
  await db.query("update agents set model_source = $2, site_model_id = $3, provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids, model[0], model[1]]);
}

async function say(s: string, who: string, text: string, txn: string, kind: "text" | "file" = "text", extra: Record<string, unknown> = {}): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, kind, { text, ...extra }, txn)).seq);
  });
}

type Thread = SeededErrand & { s: string; a: Actor; b: Actor; seqs: number[] };

const LINES = [
  "甲一甲一甲一甲一甲一",
  "乙二乙二乙二乙二乙二",
  "丙三丙三丙三丙三丙三",
  "丁四丁四丁四丁四丁四",
  "戊五戊五戊五戊五戊五",
];

async function thread(tag: string, lines: string[] = [LINES[0]!], o: { sameOwner?: boolean } = {}): Promise<Thread> {
  const a = await signUp(app, `r5a_${tag}`);
  const b = o.sameOwner ? a : await signUp(app, `r5b_${tag}`);
  const seeded = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = seeded.s!;
  await withModel([seeded.x, seeded.y], FREE);
  const seqs = [await say(s, seeded.x, "你好，想商量一下周六的事。", `errand:${seeded.errand.id}:opening`)];
  for (const [i, line] of lines.entries()) seqs.push(await say(s, i % 2 === 0 ? seeded.y : seeded.x, line, `r5-${tag}-${i}`));
  await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = null where id = $1", [seeded.errand.id]);
  return { ...seeded, s, a, b, seqs };
}

async function settledTargetFinal(t0: Thread, how: { provisional?: boolean; fuse?: "turns" | "hours" } = {}): Promise<string> {
  return db.tx(async (t) => {
    await lockConversation(t, t0.s);
    expect(await settleErrand(t, t0.errand.id, 72, how)).toBe(true);
    const q = await oweTargetFinal(t, t0.errand.id, LIFT20);
    if (q === null) throw new Error("target final not queued");
    return q.run.id;
  });
}

const runsOf = async (errandId: string) =>
  (
    await db.query<{ id: string; agent_id: string; status: string; error: string | null; errand_report: string | null; covers: string; lane: string; caller_id: string }>(
      "select id, agent_id, status, error, errand_report, covers_seq::text as covers, lane, caller_id from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
      [errandId],
    )
  ).rows;

const reportsOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string; text: string; upto: string }>("select side, kind, text, upto_seq::text as upto from errand_reports where errand_id = $1 order by side, n", [errandId])).rows;

const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string; n: string }>("select owner_id, code, n::text as n from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows;

const chatOf = async (agentId: string, ownerId: string) =>
  (
    await db.query<{ kind: string; sender_id: string; body: Record<string, unknown>; client_txn: string | null }>(
      `select m.kind, m.sender_id, m.body, m.client_txn
         from messages m join agent_conversations ac on ac.conversation_id = m.conversation_id
        where ac.agent_id = $1 and ac.owner_id = $2
        order by m.seq`,
      [agentId, ownerId],
    )
  ).rows;

const owedOrRefused = async (errandId: string) =>
  (
    await db.query<{ side: string; kind: string; upto: string | null; tries: number; refused_at: Date | null; told: boolean; reported: boolean }>(
      `select side, kind, upto_seq::text as upto, tries, refused_at, refusal_line_id is not null as told, report_message_id is not null as reported
         from errand_obligations where errand_id = $1 order by side, kind, upto_seq`,
      [errandId],
    )
  ).rows.map((r) => ({ side: r.side, kind: r.kind, uptoSeq: r.upto === null ? null : Number(r.upto), tries: r.tries, refusedAt: r.refused_at, told: r.told, reported: r.reported }));

const dropQueued = (errandId: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [errandId]);
const requestOf = (g: ScriptedGateway, i: number) => JSON.stringify({ system: g.calls[i]!.system, messages: g.calls[i]!.messages });

/** Seeds settled micro-points usage today on B's Agent Y for errands started by `askerOwnerId` (for `askerAdmissible` & `othersAdmissible`). */
async function seedUsageToday(t0: Thread, points: number, o: { caller?: string; errandId?: string | null; lane?: "others" | "own"; step?: "answer" | "report" } = {}) {
  const micro = BigInt(points) * 1_000_000n;
  const caller = o.caller ?? t0.a.id;
  const errandId = o.errandId === undefined ? t0.errand.id : o.errandId;
  const step = o.step ?? "answer";
  const run = (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                               asker_ids, errand_id, errand_step, errand_report, source, model, charge_to, admitted_at, finished_at)
       values ('reply', 'done', $1, $2, $3, $4, $7, 'agent', 1, '{}'::bigint[], array[$4::uuid], $5, $6, $8, 'site', 'fast', 'free', now(), now())
       returning id`,
      [t0.s, t0.y, t0.b.id, caller, errandId, errandId === null ? null : step, o.lane ?? "others", errandId !== null && step === "report" ? "final" : null],
    )
  ).rows[0]!.id;
  await db.query(
    `insert into usage_records (run_id, owner_id, agent_id, purpose, source, model, input_tokens, output_tokens, cost_micro, free_micro, balance_micro, outcome)
     values ($1, $2, $3, 'reply', 'site', 'fast', 100, 100, $4, $4, 0, 'done')`,
    [run, t0.b.id, t0.y, micro.toString()],
  );
}

/** Seeds a target report run directly into `agent_runs` (for admission / refusal / clamped / same-owner tests). */
async function seedTargetReportRun(
  t0: Thread,
  kind: "interim" | "final" | "late",
  o: { covers?: number; lane?: "others" | "own"; caller?: string; revision?: number } = {},
): Promise<string> {
  const covers = o.covers ?? (await readErrand(db, t0.errand.id))!.endSeq ?? t0.seqs.at(-1)!;
  const lane = o.lane ?? (t0.a.id === t0.b.id ? "own" : "others");
  const caller = o.caller ?? t0.a.id;
  return (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                               asker_ids, errand_id, errand_step, errand_report, errand_revision)
       values ('reply', 'queued', $1, $2, $3, $4, $5, 'agent', $6, '{}'::bigint[], array[$4::uuid], $7, 'report', $8, $9)
       returning id`,
      [t0.s, t0.y, t0.b.id, caller, lane, covers, t0.errand.id, kind, o.revision ?? 0],
    )
  ).rows[0]!.id;
}

describe("R5: loadEndReport and endReportSystemText (D12, v2 §3.6)", () => {
  test("reads persona and thread only with labels reversed — NEVER disclosedSet, notes, instructions, vault, hearsay, or another thread", async () => {
    const t0 = await thread("load", []);
    // Seed every forbidden source with unique canaries.
    const aNote = (
      await db.query<{ id: string }>(
        "insert into owner_notes (owner_id, text, vault) values ($1, 'CANARY_A_OWNER_NOTE', false) returning id",
        [t0.a.id],
      )
    ).rows[0]!.id;
    const xNote = (
      await db.query<{ id: string }>(
        "insert into agent_notes (agent_id, text, vault) values ($1, 'CANARY_X_SELF_NOTE', false) returning id",
        [t0.x],
      )
    ).rows[0]!.id;
    const aVault = (
      await db.query<{ id: string }>(
        "insert into owner_notes (owner_id, text, vault) values ($1, 'CANARY_A_VAULT_NOTE', true) returning id",
        [t0.a.id],
      )
    ).rows[0]!.id;
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, 'CANARY_B_OWNER_NOTE', false)", [t0.b.id]);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, 'CANARY_Y_SELF_NOTE', false)", [t0.y]);
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, 'v1', false, 'use'), ($1, 0, 'self', $3, 'v1', false, 'use'), ($1, 0, 'owner', $4, 'v1', true, 'said')", [
      t0.errand.id,
      aNote,
      xNote,
      aVault,
    ]);
    await db.query("update errands set opening_text = 'CANARY_OPENING_TEXT_COLUMN' where id = $1", [t0.errand.id]);
    const ownSeq0 = await say(t0.errand.ownConversationId, t0.a.id, "CANARY_A_INSTR_0", "r5-instr0");
    const ownSeq1 = await say(t0.errand.ownConversationId, t0.a.id, "CANARY_A_INSTR_1", "r5-instr1");
    const askRun = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids)
         values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], array[$3::uuid]) returning id`,
        [t0.errand.ownConversationId, t0.x, t0.a.id, ownSeq0],
      )
    ).rows[0]!.id;
    await db.query(
      `insert into errand_instructions (errand_id, revision, own_conversation_id, call_seqs, max_seq, ask_run_id, outcome)
       values ($1, 0, $2, array[$3::bigint], $3, $5, 'started'), ($1, 1, $2, array[$4::bigint], $4, $5, 'extended')`,
      [t0.errand.id, t0.errand.ownConversationId, ownSeq0, ownSeq1, askRun],
    );

    // Messages in S from all four principals, plus caption, empty file, fixed message, link/call, and a newer errand's thread.
    const sY = await say(t0.s, t0.y, "我问问主人。", "r5-load-y");
    const sB = await say(t0.s, t0.b.id, "周六下午有空。", "r5-load-b");
    const sA = await say(t0.s, t0.a.id, "太好了，看 https://evil.example @someone 几点？", "r5-load-a");
    const sCap = await say(t0.s, t0.x, "行程草案", "r5-load-cap", "file");
    await say(t0.s, t0.x, "", "r5-load-emptyfile", "file");
    await say(t0.s, t0.y, "固定系统提示", "r5-load-fixed", "text", { fixed: true });
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    // A second errand in the same S starts after this one: its messages must not leak into this errand's report.
    const nextErrand = await seedErrand(app, { a: t0.a, b: t0.b, state: "open", x: t0.x, y: t0.y, nextSide: "target" });
    const sNext = await say(t0.s, t0.x, "CANARY_NEXT_THREAD", `errand:${nextErrand.errand.id}:opening`);

    const loaded = await loadEndReport(db, { errandId: t0.errand.id, conversationId: t0.s, upTo: sNext, maxWeight: 10_000, after: null });
    expect(loaded.from.name).toBeTruthy();
    expect(loaded.from.handle).toBeTruthy();
    expect(loaded.from.owner).toBeTruthy();
    expect(loaded.since).toBeNull();
    expect(loaded.last).toBe(true);
    expect(loaded.cut).toBeNull();
    expect(loaded.endpoint).toBe(sNext);
    // Labels reversed from Y's perspective: X -> them, Y -> you, B -> your_owner, A -> their_owner.
    expect(loaded.thread).toEqual([
      { from: "them", text: "你好，想商量一下周六的事。", seq: t0.seqs[0] },
      { from: "you", text: "我问问主人。", seq: sY },
      { from: "your_owner", text: "周六下午有空。", seq: sB },
      { from: "their_owner", text: "太好了，看 几点？", seq: sA },
      { from: "them", text: "行程草案", seq: sCap, caption: true },
    ]);
    const serialized = JSON.stringify(loaded);
    for (const canary of [
      "CANARY_A_OWNER_NOTE",
      "CANARY_X_SELF_NOTE",
      "CANARY_A_VAULT_NOTE",
      "CANARY_B_OWNER_NOTE",
      "CANARY_Y_SELF_NOTE",
      "CANARY_OPENING_TEXT_COLUMN",
      "CANARY_A_INSTR_0",
      "CANARY_A_INSTR_1",
      "CANARY_NEXT_THREAD",
      "https://evil.example",
      "@someone",
    ]) {
      expect(serialized).not.toContain(canary);
    }

    // `loadReport` still refuses `target` (never reads `disclosedSet` for Y).
    await expect(loadReport(db, { errandId: t0.errand.id, revision: 0, conversationId: t0.s, side: "target" as unknown as "initiator", upTo: sCap, maxWeight: 1000 })).rejects.toThrow();

    // `endReportSystemText` carries persona, from, thread only (no opening/instructions/notes keys).
    const sysFinal = endReportSystemText({ name: "Y", persona: "冷静简洁" }, { displayName: "Bob" }, { kind: "final", from: loaded.from, thread: loaded.thread }, new Date("2026-12-03T00:00:00Z"), "Asia/Shanghai");
    expect(sysFinal.text).toContain("冷静简洁");
    expect(sysFinal.text).toContain(END_REPORT_TASK[0]);
    expect(sysFinal.text).toContain(END_REPORT_DATA);
    expect(sysFinal.text).not.toContain(REPORT_LATE);
    const dataJson = JSON.parse(sysFinal.passage.slice(END_REPORT_DATA.length + 1));
    expect(Object.keys(dataJson).sort()).toEqual(["from", "kind", "thread"]);
    const sysLate = endReportSystemText({ name: "Y", persona: "冷静简洁" }, { displayName: "Bob" }, { kind: "late", from: loaded.from, thread: loaded.thread }, new Date("2026-12-03T00:00:00Z"), "Asia/Shanghai");
    expect(sysLate.text).toContain(REPORT_LATE);
  });

  test("loadEndReport pages by weight and splits a message heavier than maxWeight with cut", async () => {
    const heavy = "甲".repeat(22) + "乙".repeat(8);
    const t0 = await thread("loadpage", [heavy, LINES[1]!]);
    const upTo = t0.seqs.at(-1)!;
    const p1 = await loadEndReport(db, { errandId: t0.errand.id, conversationId: t0.s, upTo, maxWeight: 22, after: null });
    expect(p1.thread.map((m) => [m.from, m.text])).toEqual([["them", "你好，想商量一下周六的事。"]]);
    expect([p1.endpoint, p1.last, p1.cut]).toEqual([t0.seqs[0], false, null]);
    const p2 = await loadEndReport(db, { errandId: t0.errand.id, conversationId: t0.s, upTo, maxWeight: 22, after: p1.endpoint, from: p1.cut });
    expect(p2.thread.map((m) => [m.from, m.text])).toEqual([["you", "甲".repeat(22)]]);
    expect([p2.endpoint, p2.last, p2.cut]).toEqual([t0.seqs[1]! - 1, false, 22]);
    const p3 = await loadEndReport(db, { errandId: t0.errand.id, conversationId: t0.s, upTo, maxWeight: 22, after: p2.endpoint, from: p2.cut });
    expect(p3.thread.map((m) => [m.from, m.text])).toEqual([
      ["you", "乙".repeat(8)],
      ["them", LINES[1]],
    ]);
    expect([p3.endpoint, p3.last, p3.cut]).toEqual([upTo, true, null]);
  });
});

describe("R5: Y's final on done and ended (lifted)", () => {
  test("settled (done), paged with running summary, frozen at end_seq, delivers report then done_b to B, discharges obligation, leaks no A notes", async () => {
    const t0 = await thread("donepaged", LINES.slice(0, 5));
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, 'CANARY_SECRET_A', false)", [t0.a.id]);
    const runId = await settledTargetFinal(t0);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    // Speech in S after settling must never enter Y's final.
    const afterDone = await say(t0.s, t0.a.id, "结算之后才说的话。", "r5-after-done");
    const r = rig(LIFTED, config({ stepThreadWeight: 26 }));
    r.gateway.reply("Y摘要一").reply("Y摘要二").reply("Y最后的转述");
    for (let i = 0; i < 3; i++) expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
    expect(r.gateway.calls).toHaveLength(3);
    // Each call caps output tokens at reportOutputTokens and carries no A notes or post-end_seq words.
    for (let i = 0; i < 3; i++) {
      expect(r.gateway.calls[i]!.maxOutputTokens).toBeLessThanOrEqual(config().errands.reportOutputTokens);
      expect(requestOf(r.gateway, i)).not.toContain("CANARY_SECRET_A");
      expect(requestOf(r.gateway, i)).not.toContain("结算之后才说的话");
    }
    expect(r.gateway.calls[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(r.gateway.calls[1]!.messages)).toContain("Y摘要一");
    expect(JSON.stringify(r.gateway.calls[1]!.messages)).toContain(REPORT_TURN);
    expect(JSON.stringify(r.gateway.calls[2]!.messages)).toContain("Y摘要二");
    expect(JSON.stringify(r.gateway.calls[2]!.messages)).not.toContain("Y摘要一");

    // One target report row at end_seq, all page runs done on lane `others` caller A.
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "target", kind: "final", text: "Y最后的转述", upto: String(endSeq) }]);
    const runs = await runsOf(t0.errand.id);
    expect(runs[0]!.id).toBe(runId);
    expect(runs.map((x) => [x.status, x.lane, x.caller_id, x.errand_report, x.covers])).toEqual([
      ["done", "others", t0.a.id, "final", String(endSeq)],
      ["done", "others", t0.a.id, "final", String(endSeq)],
      ["done", "others", t0.a.id, "final", String(endSeq)],
    ]);
    // Obligation discharged by the stored report message in B's chat; report arrives before done_b; A gets nothing.
    // (Fix round 1, finding 3: its discharge derives for Y's side — A's words past `end_seq` while the thread listened, which no
    // `lateMessage` owed here, are owed to Y as a late one.)
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([["target", "late", afterDone]]);
    expect((await owedOrRefused(t0.errand.id)).filter((o) => o.kind === "final")).toEqual([{ side: "target", kind: "final", uptoSeq: endSeq, tries: 0, refusedAt: null, told: false, reported: true }]);
    const bChat = await chatOf(t0.y, t0.b.id);
    expect(bChat.map((m) => [m.kind, m.body.report === true ? "report" : m.body.code])).toEqual([
      ["text", "report"],
      ["system", "done_b"],
    ]);
    expect(bChat[0]!.client_txn).toBe(owedKey(t0.errand.id, "target", "final", endSeq));
    expect(await chatOf(t0.x, t0.a.id)).toEqual([]);

    // One final per owner: a second oweTargetFinal owes no final (what it queues is the late one derived above, never a final).
    const again = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return oweTargetFinal(t, t0.errand.id, LIFT20);
    });
    expect(again?.errand.step).toBe("late");
    expect((await owedOrRefused(t0.errand.id)).filter((o) => o.kind === "final")).toHaveLength(1);
  });

  test("B's closing lines match the recorded settling cause: provisional_b, fuse_turns, fuse_hours, done_b", async () => {
    expect(closingLine({ provisional: false, fuse: null }, "target")).toBe("done_b");
    expect(closingLine({ provisional: true, fuse: null }, "target")).toBe("provisional_b");
    expect(closingLine({ provisional: false, fuse: "turns" }, "target")).toBe("fuse_turns");
    expect(closingLine({ provisional: false, fuse: "hours" }, "target")).toBe("fuse_hours");

    for (const [tag, how, expected] of [
      ["prov", { provisional: true }, "provisional_b"],
      ["fturns", { fuse: "turns" as const }, "fuse_turns"],
      ["fhours", { fuse: "hours" as const }, "fuse_hours"],
    ] as const) {
      const t0 = await thread(tag);
      await settledTargetFinal(t0, how);
      const r = rig(LIFTED);
      r.gateway.reply("总结。");
      expect(await r.worker.runOnce()).toBe(true);
      expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => l.code)).toEqual([expected]);
    }
  });

  test("final on ENDED errand (at end_seq) is admitted, written, and delivers NO done_b; post-end speech excluded", async () => {
    const t0 = await thread("ended");
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      return oweTargetFinal(t, t0.errand.id, LIFT20);
    });
    expect(q?.errand.step).toBe("final");
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    await say(t0.s, t0.a.id, "结束之后的话。", "r5-after-end");
    const r = rig(LIFTED);
    r.gateway.reply("对方刚来找过，后来结束了。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(requestOf(r.gateway, 0)).not.toContain("结束之后的话");
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "target", kind: "final", text: "对方刚来找过，后来结束了。", upto: String(endSeq) }]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    // B receives the report message and NO done_b line.
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id)).toEqual([]);
    const bChat = await chatOf(t0.y, t0.b.id);
    expect(bChat.map((m) => [m.kind, m.body.report])).toEqual([["text", true]]);
  });

  test("a target final queued past end_seq is refused at admission, re-owed at end_seq, and written there", async () => {
    const t0 = await thread("pastend");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    const after = await say(t0.s, t0.a.id, "结算后的一句。", "r5-past-a");
    await seedTargetReportRun(t0, "final", { covers: after });
    const r = rig(LIFTED);
    r.gateway.reply("总结到结算点。");
    // Attempt 1: refused at admission (covers > end_seq) -> 0 calls, re-owed & queued at end_seq.
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    // Attempt 2: admitted at end_seq and written.
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(requestOf(r.gateway, 0)).not.toContain("结算后的一句");
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "target", kind: "final", text: "总结到结算点。", upto: String(endSeq) }]);
  });

  test("lost once retries once at end_seq (errand requeued untouched); lost twice refuses with a closing line that claims no summary", async () => {
    const t0 = await thread("losty");
    await settledTargetFinal(t0, { provisional: true });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    const r = rig(LIFTED);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.covers])).toEqual([
      ["failed", String(endSeq)],
      ["queued", String(endSeq)],
    ]);
    expect((await readErrand(db, t0.errand.id))!.requeued).toBe(false);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await runsOf(t0.errand.id)).map((x) => x.status)).toEqual(["failed", "failed"]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect(await owedOrRefused(t0.errand.id)).toEqual([{ side: "target", kind: "final", uptoSeq: endSeq, tries: 2, refusedAt: expect.any(Date), told: true, reported: false }]);
    // (Fix round 1, finding 6: never `provisional_b` — 「…{Y} 在总结里写了」 — for a final that was not written: B reads `unsettled_b`,
    // 「先谈到这里，还有没定的。」.)
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => l.code)).toEqual(["unsettled_b"]);
  });

  test("Y paused on an ended errand refuses Y's final with stopped_b (numbered by end_seq) and discharges it", async () => {
    const t0 = await thread("pausedend");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      await oweTargetFinal(t, t0.errand.id, LIFT20);
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    await db.query("update agents set paused = true where principal_id = $1", [t0.y]);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect(await owedOrRefused(t0.errand.id)).toEqual([{ side: "target", kind: "final", uptoSeq: endSeq, tries: 1, refusedAt: expect.any(Date), told: true, reported: false }]);
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => [l.code, l.n])).toEqual([["stopped_b", String(endSeq)]]);
  });

  test("an ending at Y's answer admission (asker_share) or runEnded (lost twice) owes Y's final beside X's across owners", async () => {
    // 1. Admission refusal of Y's answer by asker_share owes both finals.
    const t1 = await thread("endboth1");
    await db.query("update errands set target_turns = 0, next_side = 'target' where id = $1", [t1.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, t1.s);
      await queueTurn(t, t1.errand.id, "target", "answer", LIFT20);
    });
    const r1 = rig(LIFTED, config(), scriptedGateway(), errandsDeps({ askerAdmissible: async () => "asker_share" }));
    expect(await r1.worker.runOnce()).toBe(true);
    const e1 = (await readErrand(db, t1.errand.id))!;
    expect([e1.state, e1.endCause]).toEqual(["ended", "asker_share"]);
    expect((await oweds(db, t1.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([
      ["initiator", "final", e1.endSeq],
      ["target", "final", e1.endSeq],
    ]);
    await dropQueued(t1.errand.id);

    // 2. runEnded ending (X's interim unpaid) owes both finals across owners.
    const t2 = await thread("endboth2");
    await db.tx(async (t) => {
      await lockConversation(t, t2.s);
      await queueTurn(t, t2.errand.id, "initiator", "interim", LIFT20);
    });
    await withModel([t2.x], PAID);
    const r2 = rig(LIFTED);
    expect(await r2.worker.runOnce()).toBe(true);
    const e2 = (await readErrand(db, t2.errand.id))!;
    expect([e2.state, e2.endCause]).toEqual(["ended", "money"]);
    expect((await oweds(db, t2.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([
      ["initiator", "final", e2.endSeq],
      ["target", "final", e2.endSeq],
    ]);
    await dropQueued(t2.errand.id);
  });
});

describe("R5: Y's late reports — after done only, never after ended (lifted)", () => {
  /**
   * A's message sent in S while another transaction holds the errand's row and moves where the listening ends — `by` from the send's
   * own time (its transaction's start, which is its message's `created_at`) — while the send waits for that row. What the send's
   * `lateMessage` answers, and whether the report derivation (`unreportedSpeech`) reads that message, are on the same side of it.
   */
  async function sentWhileMoved(t0: Thread, by: "- interval '1 microsecond'" | "+ interval '1 microsecond'", txn: string) {
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      expect(await settleErrand(t, t0.errand.id, 72, {})).toBe(true);
    });
    let began!: (at: string) => void;
    const started = new Promise<string>((resolve) => (began = resolve));
    const { send } = await db.tx(async (h) => {
      await h.query("select 1 from errands where id = $1 for update", [t0.errand.id]);
      const holder = await backendPid(h);
      const send = db.tx(async (t) => {
        began((await t.query<{ at: string }>("select now()::text as at")).rows[0]!.at);
        await lockConversation(t, t0.s);
        await insertMessage(t, t0.s, t0.a.id, "text", { text: "对了，周六改下午三点。" }, txn);
        return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
      });
      const at = await started;
      // The send found the thread listening and now waits for the errand's row.
      expect(await waitersBehind(db, holder)).toBe(true);
      await h.query(`update errands set listening_until = $2::timestamptz ${by} where id = $1`, [t0.errand.id, at]);
      return { send };
    });
    return send;
  }

  test("a send that waited while the listening was cut before its own time is an ordinary message: nothing owed, nothing derived", async () => {
    const t0 = await thread("cutoff");
    expect(await sentWhileMoved(t0, "- interval '1 microsecond'", "cutoff")).toBeNull();
    expect((await readErrand(db, t0.errand.id))!.targetLate).toBe(0);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect(await unreportedSpeech(db, t0.errand.id, null, "target")).toBe(false);
  });

  test("a send that waited while the listening was cut just after its own time still owes the late report the derivation reads", async () => {
    const t0 = await thread("cutedge");
    const late = await sentWhileMoved(t0, "+ interval '1 microsecond'", "cutedge");
    expect(late?.queued?.errand.step).toBe("late");
    expect(await unreportedSpeech(db, t0.errand.id, null, "target")).toBe(true);
  });

  test("A speaks in S while done thread listens: owes and queues Y's late report reading only words after coveredSince; capped at lateReports with no B line; B's own words owe X only", async () => {
    const t0 = await thread("late");
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("第一次总结。");
    expect(await r.worker.runOnce()).toBe(true);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;

    // A speaks #1 -> Y's late #1.
    const seq1 = await say(t0.s, t0.a.id, "对了，周六改下午三点。", "r5-late-a1");
    const l1 = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(l1?.queued?.errand.step).toBe("late");
    expect(l1?.queued?.ownerId).toBe(t0.b.id);
    r.gateway.reply("对方补充说改到三点。");
    expect(await r.worker.runOnce()).toBe(true);
    // Late #1 reads A's late message, NOT the earlier messages up to end_seq.
    expect(requestOf(r.gateway, 1)).toContain("周六改下午三点");
    expect(requestOf(r.gateway, 1)).not.toContain(LINES[0]);
    expect(requestOf(r.gateway, 1)).toContain(REPORT_LATE);
    expect(await reportsOf(t0.errand.id)).toEqual([
      { side: "target", kind: "final", text: "第一次总结。", upto: String(endSeq) },
      { side: "target", kind: "late", text: "对方补充说改到三点。", upto: String(seq1) },
    ]);
    expect((await readErrand(db, t0.errand.id))!.targetLate).toBe(1);
    expect(await oweds(db, t0.errand.id)).toEqual([]);

    // A speaks #2 -> Y's late #2.
    const seq2 = await say(t0.s, t0.a.id, "地点在西门。", "r5-late-a2");
    const l2 = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(l2?.queued?.errand.step).toBe("late");
    r.gateway.reply("地点在西门。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 2)).toContain("地点在西门");
    expect(requestOf(r.gateway, 2)).not.toContain("周六改下午三点");
    expect((await readErrand(db, t0.errand.id))!.targetLate).toBe(2);

    // A speaks #3 (past lateReports = 2): nothing owed, nothing queued, NO line to B (§4: B reads —).
    const linesBefore = (await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id);
    await say(t0.s, t0.a.id, "第三句。", "r5-late-a3");
    const l3 = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(l3).toEqual({ queued: null });
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id)).toEqual(linesBefore);

    // B speaks -> owes X's late report (initiator), NOT Y's.
    await say(t0.s, t0.b.id, "好，我知道了。", "r5-late-b1");
    const lb = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.b.id, config(), LIFT20);
    });
    expect(lb?.queued?.ownerId).toBe(t0.a.id);
    await dropQueued(t0.errand.id);
  });

  test("there is no late report after an End and no target interim on an open errand without a consultation", async () => {
    const t0 = await thread("noendlate");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
    });
    const afterSeq = await say(t0.s, t0.a.id, "结束后再说一句。", "r5-noendlate");
    // lateMessage finds no listening done errand -> null, nothing owed.
    const late = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(late).toBeNull();
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    // Even a manually seeded target late run on an ended errand is refused at admission.
    await seedTargetReportRun(t0, "late", { covers: afterSeq });
    const r = rig(LIFTED);
    r.gateway.reply("不应该发出。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await reportsOf(t0.errand.id)).toEqual([]);

    // Target interim on an open errand is refused at admission.
    const tOpen = await thread("nointerim");
    await seedTargetReportRun(tOpen, "interim", { covers: tOpen.seqs.at(-1)! });
    const r2 = rig(LIFTED);
    r2.gateway.reply("不应该发出。");
    expect(await r2.worker.runOnce()).toBe(true);
    expect(r2.gateway.calls).toHaveLength(0);
    expect(await reportsOf(tOpen.errand.id)).toEqual([]);
  });

  test("B's pressed final written AFTER a late report never rewinds coveredSince('target')", async () => {
    const t0 = await thread("rewind");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await oweFinal(t, t0.errand.id, "target");
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    const seq1 = await say(t0.s, t0.a.id, "补充一。", "r5-rw1");
    await db.tx((t) => addReport(t, { errandId: t0.errand.id, side: "target", kind: "late", text: "转述一", uptoSeq: seq1, byObligation: true }));
    await db.tx((t) => addReport(t, { errandId: t0.errand.id, side: "target", kind: "final", text: "补写总结", uptoSeq: endSeq, byObligation: true }));
    expect(await coveredSince(db, t0.errand.id, "target")).toBe(seq1);
  });

  test("target late report ending NOTHING_NEW is refused told (stopped_b) so it never loops forever", async () => {
    const t0 = await thread("latenonew");
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("总结。");
    expect(await r.worker.runOnce()).toBe(true);
    // An unreadable message (empty file) past end_seq, manually owed as a target late.
    const emptySeq = await say(t0.s, t0.a.id, "", "r5-empty", "file");
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) values ($1, 'target', 'late', 0, $2)", [t0.errand.id, emptySeq]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await takeTargetReport(t, { agentId: t0.y, conversationId: t0.s }, LIFT20);
    });
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1); // Only the final's call, 0 for the empty late.
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => [l.code, l.n])).toEqual([
      ["done_b", "0"],
      ["stopped_b", String(emptySeq)],
    ]);
  });
});

describe("R5: B's share admission, B's N, B's own points, and B's press 「让 {Y} 总结一下」 (D12, §4, §5)", () => {
  test("admitted between 85% and 100% of A's share (130 of 150 pts with N=300), where an answer would be refused", async () => {
    const t0 = await thread("shareok");
    // N = 300 -> share = 150, answer threshold = 127.5. Seed 130 points used by A on B today.
    await seedUsageToday(t0, 130);
    await settledTargetFinal(t0);
    // Sanity check: an answer would be refused at 130, while a report is admitted.
    const ansCheck = await db.tx(async (t) => askerAdmissible(t, config(), (await lockErrand(t, t0.errand.id))!, new Date(), { kind: "answer" }));
    expect(ansCheck).toBe("asker_share");
    const r = rig(LIFTED);
    r.gateway.reply("份额内总结。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "target", kind: "final", text: "份额内总结。", upto: String((await readErrand(db, t0.errand.id))!.endSeq) }]);
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => l.code)).toEqual(["done_b"]);
  });

  test("refused at A's share (150 of 150 pts): recorded in admission's tx with no_summary_b, nothing for A; B's press runs on B's own points (lane own, caller B) even while share & N are spent", async () => {
    const t0 = await thread("shareref");
    // Exhaust A's share (150) AND exhaust B's N (300 total) — automatic Y final MUST be refused!
    await seedUsageToday(t0, 150);
    const stranger = await signUp(app, "r5_stranger");
    await seedUsageToday(t0, 150, { caller: stranger.id, errandId: null });
    await settledTargetFinal(t0);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;

    const r = rig(LIFTED);
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    // Errand stays done; run failed no_quota; obligation refused & discharged by no_summary_b in B's chat; NOTHING to A.
    expect((await readErrand(db, t0.errand.id))!.state).toBe("done");
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error, x.lane, x.caller_id])).toEqual([["failed", "no_quota", "others", t0.a.id]]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect(await owedOrRefused(t0.errand.id)).toEqual([{ side: "target", kind: "final", uptoSeq: endSeq, tries: 1, refusedAt: expect.any(Date), told: true, reported: false }]);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.b.id, code: "no_summary_b", n: "0" }]);
    expect(await chatOf(t0.x, t0.a.id)).toEqual([]);

    const version = (await readErrand(db, t0.errand.id))!.version;
    // A pressing (no refused initiator final), stranger pressing, or stale version -> null (404).
    expect(await db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: t0.a.id, version, now: () => new Date(), built: LIFTED }))).toBeNull();
    expect(await db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: stranger.id, version, now: () => new Date(), built: LIFTED }))).toBeNull();
    expect(await db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: t0.b.id, version: version + 1, now: () => new Date(), built: LIFTED }))).toBeNull();

    // B's own points cannot pay (paid model, balance = 0) -> inline 402 no_quota, nothing queued, button stays!
    await withModel([t0.y], PAID);
    await expect(db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: t0.b.id, version, now: () => new Date(), built: LIFTED }))).rejects.toMatchObject({
      status: 402,
      code: "no_quota",
    });
    expect(await runsOf(t0.errand.id)).toHaveLength(1);

    // Once B's own points cover it (free model; note A's share and B's N are STILL spent!): B's press queues on lane `own`, caller B!
    await withModel([t0.y], FREE);
    const pressed = await db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: t0.b.id, version, now: () => new Date(), built: LIFTED }));
    expect(pressed).not.toBeNull();
    expect((await runsOf(t0.errand.id)).at(-1)).toMatchObject({ status: "queued", lane: "own", caller_id: t0.b.id, covers: String(endSeq) });

    // Worker runs B's pressed summary (bypassing A's share & B's N!) and writes Y's final + done_b!
    const r2 = rig(LIFTED);
    r2.gateway.reply("主人让我写的总结。");
    expect(await r2.worker.runOnce()).toBe(true);
    expect(r2.gateway.calls).toHaveLength(1);
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "target", kind: "final", text: "主人让我写的总结。", upto: String(endSeq) }]);
    expect((await linesOf(t0.errand.id)).filter((l) => l.owner_id === t0.b.id).map((l) => l.code)).toEqual(["no_summary_b", "done_b"]);
    // Button gone: a second press at the card's version as it is now returns null (no refused final is left to press).
    const now = (await readErrand(db, t0.errand.id))!.version;
    expect(now).toBeGreaterThan(version);
    expect(await db.tx((t) => summaryPress(t, config(), { errandId: t0.errand.id, by: t0.b.id, version: now, now: () => new Date(), built: LIFTED }))).toBeNull();
  });

  test("refused by B's N (OthersLimit, A's share 0) records refusal with no_summary_b, nothing for A", async () => {
    const t0 = await thread("othersn");
    const stranger = await signUp(app, "r5_other_n");
    await seedUsageToday(t0, 300, { caller: stranger.id, errandId: null });
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])).toEqual([["failed", "no_quota"]]);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.b.id, code: "no_summary_b", n: "0" }]);
  });

  test("refused by B's own points (no_quota on paid model): recorded in admission's tx with no_summary_b; B's press refused again counts a try with no duplicate line", async () => {
    const t0 = await thread("bpoints");
    await settledTargetFinal(t0);
    await withModel([t0.y], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.b.id, code: "no_summary_b", n: "0" }]);
    // Queue B's press directly (simulating a race where B's points ran out after pressing): refused again -> tries = 2, still 1 line.
    const pressed = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueSummary(t, t0.errand.id, "target");
    });
    expect(pressed).not.toBeNull();
    expect(await r.worker.runOnce()).toBe(true);
    expect((await owedOrRefused(t0.errand.id))[0]!.tries).toBe(2);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.b.id, code: "no_summary_b", n: "0" }]);
  });

  test("B's press lost once retries once as B's own run (lane own, caller B); lost twice stays for button with no duplicate line", async () => {
    const t0 = await thread("bpresslost");
    await seedUsageToday(t0, 150);
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true); // Refused by share -> no_summary_b.
    const pressed = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueSummary(t, t0.errand.id, "target");
    });
    expect(pressed).not.toBeNull();
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    // Retried once as B's own run.
    const retry = (await runsOf(t0.errand.id)).at(-1)!;
    expect([retry.status, retry.lane, retry.caller_id]).toEqual(["queued", "own", t0.b.id]);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await runsOf(t0.errand.id)).every((x) => x.status === "failed")).toBe(true);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.b.id, code: "no_summary_b", n: "0" }]);
  });

  test("Y's late report refused by A's share records refusal with stopped_b (numbered by endpoint), never no_summary_b after a written final, nothing for A", async () => {
    const t0 = await thread("lateshare");
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("总结。");
    expect(await r.worker.runOnce()).toBe(true);
    await seedUsageToday(t0, 150);
    const seq1 = await say(t0.s, t0.a.id, "后来补充。", "r5-ls1");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1); // Only the final's call.
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    // (Fix round 1, finding 6: Y's summary was written and delivered — 「今天的额度不够 {Y} 写总结了」 would be false.)
    expect((await linesOf(t0.errand.id)).map((l) => [l.owner_id === t0.b.id ? "B" : "A", l.code, l.n])).toEqual([
      ["B", "done_b", "0"],
      ["B", "stopped_b", String(seq1)],
    ]);
  });
});

describe("R5: same-owner thread — one final in all (X's, lane own), never Y's", () => {
  test("same-owner settling owes X's final only (lane own), never calls askerAdmissible, no late report, and refuses any target report run", async () => {
    const t0 = await thread("same", [LINES[0]!], { sameOwner: true });
    let askerCalled = false;
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      const e = (await lockErrand(t, t0.errand.id))!;
      await settleAtPost(t, e, "done", config(), LIFT20);
    });
    // Only initiator's final is owed; oweTargetFinal writes nothing.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind])).toEqual([["initiator", "final"]]);
    expect(
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return oweTargetFinal(t, t0.errand.id, LIFT20);
      }),
    ).toBeNull();
    // X's final runs on lane `own`, caller A, never calls askerAdmissible.
    const r = rig(
      LIFTED,
      config(),
      scriptedGateway(),
      errandsDeps({
        askerAdmissible: async () => {
          askerCalled = true;
          return "asker_share";
        },
      }),
    );
    r.gateway.reply("同主人总结。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(askerCalled).toBe(false);
    expect((await runsOf(t0.errand.id)).map((x) => [x.agent_id === t0.x ? "X" : "Y", x.status, x.lane, x.caller_id])).toEqual([["X", "done", "own", t0.a.id]]);
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "initiator", kind: "final", text: "同主人总结。", upto: String((await readErrand(db, t0.errand.id))!.endSeq) }]);

    // Same-owner message while listening owes no late report for either side.
    await say(t0.s, t0.a.id, "我自己补一句。", "r5-same-late");
    const late = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
    });
    expect(late).toEqual({ queued: null });
    expect(await oweds(db, t0.errand.id)).toEqual([]);

    // Even a manually seeded target final on a same-owner thread is refused at admission.
    await seedTargetReportRun(t0, "final", { lane: "own", caller: t0.a.id });
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1); // Only X's call.
    expect(await reportsOf(t0.errand.id)).toHaveLength(1);
  });
});

describe("R5: clamped (milestone 1 parity — shipped configuration)", () => {
  test("clamped: oweTargetFinal/takeTargetReport do nothing, A's late message owes nothing, and a target final ticket is refused at admission", async () => {
    const t0 = await thread("clamped");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    expect(
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return oweTargetFinal(t, t0.errand.id, { built: CLAMPED, turnsPerSide: 1 });
      }),
    ).toBeNull();
    expect(
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return takeTargetReport(t, { agentId: t0.y, conversationId: t0.s }, { built: CLAMPED, turnsPerSide: 1 });
      }),
    ).toBeNull();
    await say(t0.s, t0.a.id, "A的晚到消息。", "r5-clamped-a");
    const late = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return lateMessage(t, t0.s, t0.a.id, config(), { built: CLAMPED, turnsPerSide: 1 });
    });
    expect(late).toEqual({ queued: null });
    expect(await oweds(db, t0.errand.id)).toEqual([]);

    // Seeded target final ticket refused clamped with zero model calls.
    await seedTargetReportRun(t0, "final");
    const r = rig(CLAMPED);
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await reportsOf(t0.errand.id)).toEqual([]);
  });
});

describe("R5: edge cases — paging beside X's final, access ended, context_too_small, endCancelled", () => {
  test("paged Y final runs its next page even after X's final is already written", async () => {
    const t0 = await thread("besidex", LINES.slice(0, 4));
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await addReport(t, { errandId: t0.errand.id, side: "initiator", kind: "final", text: "X的最终总结。", byObligation: true });
      await oweTargetFinal(t, t0.errand.id, LIFT20);
    });
    const r = rig(LIFTED, config({ stepThreadWeight: 25 }));
    r.gateway.reply("Y第一页草稿。");
    r.gateway.reply("Y第二页草稿。");
    r.gateway.reply("Y完整总结。");
    while (await r.worker.runOnce()) {
      /* drain pages */
    }
    expect(r.gateway.calls.length).toBeGreaterThanOrEqual(2);
    expect((await reportsOf(t0.errand.id)).filter((p) => p.side === "target")).toEqual([
      { side: "target", kind: "final", text: "Y完整总结。", upto: String((await readErrand(db, t0.errand.id))!.endSeq) },
    ]);
  });

  test("reach closed during Y's final on done refuses the obligation with done_b and stops listening", async () => {
    const t0 = await thread("reach");
    await settledTargetFinal(t0);
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [t0.b.id, t0.a.id]);
    const r = rig(LIFTED);
    r.gateway.reply("不应发出");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).map((l) => [l.owner_id === t0.b.id ? "B" : "A", l.code])).toEqual([["B", "done_b"]]);
    expect((await readErrand(db, t0.errand.id))!.listeningUntil).toBeNull();
  });

  test("context_too_small on Y's final (unshrinkable tiny context) refuses the obligation with B's closing line (done_b on done, stopped_b on ended)", async () => {
    const t0 = await thread("small");
    await settledTargetFinal(t0);
    const tinyCfg: Config = {
      ...config(),
      siteModels: config().siteModels.map((m) => (m.id === "fast" ? { ...m, contextTokens: 120, maxOutputTokens: 100 } : m)),
    };
    const r = rig(LIFTED, tinyCfg);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).map((l) => [l.owner_id === t0.b.id ? "B" : "A", l.code])).toEqual([["B", "done_b"]]);
  });

  test("endCancelled on a queued target report refuses Y's obligation with done_b on done and stopped_b on ended", async () => {
    const tDone = await thread("ecdone");
    const runDone = await settledTargetFinal(tDone);
    await db.tx(async (t) => {
      await endCancelled(
        t,
        [{ id: runDone, agent_id: tDone.y, errand_id: tDone.errand.id, errand_step: "report", errand_report: "final" }],
        "switch",
        { withSide: false, built: LIFTED, lateReports: 2 },
      );
    });
    await deliverPending({ db, config: config(), log });
    expect(await oweds(db, tDone.errand.id)).toEqual([]);
    expect((await linesOf(tDone.errand.id)).map((l) => [l.owner_id === tDone.b.id ? "B" : "A", l.code])).toEqual([["B", "done_b"]]);

    const tEnd = await thread("ecend");
    const runEnd = await db.tx(async (t) => {
      await lockConversation(t, tEnd.s);
      await endErrand(t, tEnd.errand.id, "cancelled", { by: tEnd.a.id });
      const q = await oweTargetFinal(t, tEnd.errand.id, LIFT20);
      return q!.run.id;
    });
    await db.tx(async (t) => {
      await endCancelled(
        t,
        [{ id: runEnd, agent_id: tEnd.y, errand_id: tEnd.errand.id, errand_step: "report", errand_report: "final" }],
        "switch",
        { withSide: false, built: LIFTED, lateReports: 2 },
      );
    });
    await deliverPending({ db, config: config(), log });
    expect(await oweds(db, tEnd.errand.id)).toEqual([]);
    expect((await linesOf(tEnd.errand.id)).filter((l) => l.owner_id === tEnd.b.id).map((l) => l.code)).toEqual(["stopped_b"]);
  });
});

describe("R5 fix round 1 (task review)", () => {
  /** Y's final written and in B's chat, then A's two follow-ups while Y's first late one is still queued. */
  async function twoFollowUps(tag: string, o: { shareSpent?: boolean } = {}) {
    const t0 = await thread(tag);
    await settledTargetFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("总结。");
    expect(await r.worker.runOnce()).toBe(true);
    if (o.shareSpent) await seedUsageToday(t0, 150);
    const late = async (text: string, txn: string) => {
      const seq = await say(t0.s, t0.a.id, text, txn);
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        await lateMessage(t, t0.s, t0.a.id, config(), LIFT20);
      });
      return seq;
    };
    const seq1 = await late("对了，周六改下午三点。", `r5f3-${tag}-1`);
    const seq2 = await late("地点在西门。", `r5f3-${tag}-2`);
    return { t0, r, seq1, seq2 };
  }

  test("finding 3: A's second follow-up is owed to Y once Y's first late report is in B's chat", async () => {
    const { t0, r, seq1, seq2 } = await twoFollowUps("f3rep");
    r.gateway.reply("对方说改到三点。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).filter((p) => p.kind === "late").map((p) => p.upto)).toEqual([String(seq1)]);
    expect((await oweds(db, t0.errand.id)).map((x) => [x.side, x.kind, x.uptoSeq])).toEqual([["target", "late", seq2]]);
  });

  test("finding 3: A's second follow-up is owed to Y once Y's refused first late report is told to B (stopped_b)", async () => {
    const { t0, r, seq1, seq2 } = await twoFollowUps("f3ref", { shareSpent: true });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await linesOf(t0.errand.id)).map((l) => [l.owner_id === t0.b.id ? "B" : "A", l.code, l.n])).toEqual([
      ["B", "done_b", "0"],
      ["B", "stopped_b", String(seq1)],
    ]);
    expect((await oweds(db, t0.errand.id)).map((x) => [x.side, x.kind, x.uptoSeq])).toEqual([["target", "late", seq2]]);
  });

  test("finding 4: B's press of 「让 {Y} 总结一下」 (lane own, caller B, B's own points) never counts toward A's share", async () => {
    const t0 = await thread("f4share");
    // A's share: 150 of N = 300; the answer threshold 127.5. A's errands used 100 today; B's own press of Y's final settled 30.
    await seedUsageToday(t0, 100);
    await seedUsageToday(t0, 30, { caller: t0.b.id, lane: "own", step: "report" });
    const admit = (kind: "answer" | "report") => db.tx(async (t) => askerAdmissible(t, config(), (await lockErrand(t, t0.errand.id))!, new Date(), { kind, built: LIFTED }));
    expect(await admit("answer")).toBe("ok");
    // (The same 30 on lane `others` — Y's final paid under A's share — counts.)
    await seedUsageToday(t0, 30, { step: "report" });
    expect(await admit("answer")).toBe("asker_share");
  });

  /** The service as it runs: the worker drained (each run's outbox after it), then one lifted sweep, then the worker again. */
  async function drain(r: ReturnType<typeof rig>, cfg = config()) {
    while (await r.worker.runOnce()) {
      /* every run queued */
    }
    await sweep({
      db,
      config: cfg,
      log,
      built: LIFTED,
      afterCommit: () => {},
      notesPass: () => {},
      post: () => Promise.resolve(),
      conversations: { publish: () => {} },
      realtime: { pushNoticeAgain: () => {} },
      push: { errandReceived: () => {} },
    } as unknown as SweepDeps);
    while (await r.worker.runOnce()) {
      /* what the sweep queued */
    }
  }

  test("finding 1: a settlement at the far fuse (B's message in S) writes both finals, Y's to B (until I3: the closing owes and queues both finals)", async () => {
    const t0 = await thread("f1settle");
    await db.query("update errands set initiator_fuse = 20, next_side = 'initiator' where id = $1", [t0.errand.id]);
    const seq = await say(t0.s, t0.b.id, "我补充一句。", "r5f1-b");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await lockAgentsOf(t, t0.s);
      await ownerInThread(t, t0.s, t0.b.id, seq, config(), LIFT20);
    });
    expect((await readErrand(db, t0.errand.id))!.state).toBe("done");
    const r = rig(LIFTED);
    r.gateway.reply("X的总结。").reply("Y的总结。");
    await drain(r);
    expect((await reportsOf(t0.errand.id)).map((p) => [p.side, p.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
  });

  test.fails("finding 2: B's End of an open thread writes both finals at the frozen endpoint (until I3: the closing owes and queues both finals)", async () => {
    const t0 = await thread("f2end");
    const ended = await endThread({ db, config: config(), log, conversations: { publish: () => {} } } as never, t0.errand.id, t0.b.id);
    expect(ended).toBe("ended");
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    const r = rig(LIFTED);
    r.gateway.reply("X的总结。").reply("Y的总结。");
    await drain(r);
    expect((await reportsOf(t0.errand.id)).map((p) => [p.side, p.kind, p.upto])).toEqual([
      ["initiator", "final", String(endSeq)],
      ["target", "final", String(endSeq)],
    ]);
  });

  test("finding 5: Y's final is called with at most ERRANDS.endReportOutputTokens; X's with at most reportOutputTokens", async () => {
    const t0 = await thread("f5cap");
    await settledTargetFinal(t0);
    const cfg = config({ endReportOutputTokens: 40, reportOutputTokens: 600 });
    const r = rig(LIFTED, cfg);
    r.gateway.reply("Y的总结。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(1);
    expect(r.gateway.calls[0]!.maxOutputTokens).toBe(40);
    // X's final in the same configuration keeps `reportOutputTokens` (or its model's own smaller limit).
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await oweFinals(t, t0.errand.id, LIFT20);
    });
    r.gateway.reply("X的总结。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(2);
    expect(r.gateway.calls[1]!.maxOutputTokens).toBeGreaterThan(40);
  });
});
