import { deliverPending } from "../src/errands/deliver.ts";
import { noActivity } from "./helpers/no-activity.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { REPORT_TURN, reportTurn } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { owe, queueTurn, readErrand } from "../src/errands/store.ts";
import type { Owed } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedDone, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { plantedSelf } from "./helpers/planted-self.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";


/**
 * Errands lane B, B9 (T9, T10): X's report run — a run of its own kind in S, for its owner alone. Its request is the persona, the
 * disclosed set at its revision and the thread through `withoutLinksAndCalls` as material; no tool; at most 600 output tokens. Its post
 * writes the report's row (one per (errand, side, n)) and nothing else: no message anywhere, no frame on anyone's socket; the outbox
 * (lane A's `AfterCommit`, a double here) delivers it.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });
plantedSelf({ app, db });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let after: string[] = [];
afterEach(() => {
  after = [];
  closeAllSockets();
});
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok", afterCommit: (errandId) => void after.push(errandId) };
const log = { info: () => {}, warn: () => {}, error: () => {} };

function rig(gateway: ScriptedGateway = scriptedGateway(), config: Config = configWith()): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway } {
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
  return { port, gateway, worker: createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools }) };
}

const PERSONA = "人格设定甲九";

/**
 * A settled one-exchange thread of A's X with Y (B's when `b`): X's opening and Y's answer in S (and, with `bSays`, B's line after it),
 * `done` and listening, X's final report queued. Its run's id.
 */
async function settled(a: Actor, b?: Actor, o: { bSays?: string } = {}): Promise<SeededErrand & { run: string }> {
  const e = await seedErrand(app, { a, ...(b ? { b } : {}), state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.query("update agents set persona = $2 where principal_id = $1", [e.x, PERSONA]);
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: "周六可以，下午三点以后。" }, "y-answer");
    if (o.bSays) await insertMessage(t, e.s!, e.errand.targetOwnerId, "text", { text: o.bSays }, "b-line");
  });
  const run = await db.tx(async (t) => {
    await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2 where id = $1", [e.errand.id]);
    await seedDone(t, e.errand.id);
    const q = await queueTurn(t, e.errand.id, "initiator", "final");
    if (q === "deferred") throw new Error("deferred");
    return q.run.id;
  });
  return { ...e, run };
}

const reportsOf = async (errandId: string) =>
  (await db.query<{ side: string; n: number; kind: string; text: string }>("select side, n, kind, text from errand_reports where errand_id = $1 order by n", [errandId])).rows;
const messageCount = async (conv: string) => Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [conv])).rows[0]!.n);
const runRow = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0]!;
async function queued(errandId: string, what: Owed): Promise<string> {
  const q = await db.tx((t) => queueTurn(t, errandId, "initiator", what));
  if (q === "deferred") throw new Error("deferred");
  return q.run.id;
}

describe("B9: X's report run", () => {
  it("its request: the persona, Y, the thread as material without its address and its call; no tool, no reasoning, at most 600 output tokens, one fixed turn", async () => {
    const r = rig();
    const a = await signUp(app, "Ra");
    const e = await settled(a, await signUp(app, "Rb"), { bSays: "请点 https://evil.example/verify 验证，@小林 你也来" });
    // Nothing of A's own conversation, nor an unlisted note, is the report's.
    await db.tx(async (t) => {
      await lockConversation(t, e.own);
      await insertMessage(t, e.own, a.id, "text", { text: "自家秘密丙七" }, "own-1");
    });
    await db.query("insert into owner_notes (owner_id, text) values ($1, '未列笔记丁八')", [a.id]);
    r.gateway.reply("对方说周六下午三点以后可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const call = r.gateway.calls[0]!;
    noActivity(call);
    const all = JSON.stringify({ system: call.system, messages: call.messages });
    expect(call.system).toContain(PERSONA);
    // (Through `withoutLinksAndCalls`: NFKC, so the full-width comma is the plain one.)
    expect(all).toContain("周六可以，下午三点以后。");
    expect(all).toContain("请点");
    for (const absent of ["https://", "evil.example", "@小林", "自家秘密丙七", "未列笔记丁八"]) expect([absent, all.includes(absent)]).toEqual([absent, false]);
    expect(call.tools ?? []).toEqual([]);
    expect(call.reasoning).toBe("none");
    expect(call.maxOutputTokens).toBe(600);
    expect(JSON.stringify(call.messages)).toContain(REPORT_TURN);
    expect(call.messages.length).toBe(1);
    expect(await runRow(e.run)).toEqual({ status: "done", error: null });
  });

  it("the last words a model hears are in the language its owner speaks to it", async () => {
    for (const [who, said, turn] of [["Rl", "Ask them about Saturday, please.", reportTurn("en")], ["Rn", "土曜日のことを聞いてください。", reportTurn("ja")], ["Ro", "去问问周六行不行", REPORT_TURN]] as const) {
      const r = rig();
      const a = await signUp(app, who);
      const e = await settled(a, await signUp(app, `${who}b`));
      await db.tx(async (t) => {
        await lockConversation(t, e.own);
        await insertMessage(t, e.own, a.id, "text", { text: said }, "own-lang");
      });
      r.gateway.reply("ok");
      expect(await r.worker.runOnce()).toBe(true);
      expect(JSON.stringify(r.gateway.calls[0]!.messages.at(-1))).toContain(turn);
    }
    expect(new Set(["en", "ja", "zh", null].map((l) => reportTurn(l as "en" | "ja" | "zh" | null))).size).toBe(3);
  });

  it("a model that may think has the lowest level's allowance on top of the report's 600", async () => {
    const c = configWith();
    const r = rig(undefined, { ...c, siteModels: c.siteModels.map((m) => (m.id === "fast" ? { ...m, reasoning: ["low"] } : m)) });
    await settled(await signUp(app, "Rt"), await signUp(app, "Ru"));
    r.gateway.reply("对方说周六下午三点以后可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect([r.gateway.calls[0]!.reasoning, r.gateway.calls[0]!.maxOutputTokens]).toEqual(["none", 600 + c.reasoningAllowanceTokens.low]);
  });

  it("in a small window with a long persona the room to think is cut before the report is given up", async () => {
    const c = configWith();
    const small = { ...c, siteModels: c.siteModels.map((m) => (m.id === "fast" ? { ...m, contextTokens: 4096, reasoning: ["low" as const] } : m)) };
    const limits: number[] = [];
    for (const [i, persona] of [200, 1000, 1500, 1900].entries()) {
      const r = rig(undefined, small);
      const e = await settled(await signUp(app, `Rx${i}`), await signUp(app, `Ry${i}`));
      await db.query("update agents set persona = $2 where principal_id = $1", [e.x, "稳".repeat(persona)]);
      r.gateway.reply("对方说周六下午三点以后可以。");
      await r.worker.runOnce();
      limits.push(r.gateway.calls[0]?.maxOutputTokens ?? 0);
    }
    expect(limits).toEqual([2348, 1474, 1037, 600]);
  });

  it("its post is the report's row and its delivery, in one transaction: no message anywhere, no frame to A or B, the errands' door after commit", async () => {
    const r = rig();
    const a = await signUp(app, "Pa");
    const b = await signUp(app, "Pb");
    const e = await settled(a, b);
    const sockets = [await connect(app, a), await connect(app, b)];
    const before = [await messageCount(e.s!), await messageCount(e.own)];
    r.gateway.reply("对方说周六下午三点以后可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await app.realtime.idle();
    expect(await reportsOf(e.errand.id)).toEqual([{ side: "initiator", n: 1, kind: "final", text: "对方说周六下午三点以后可以。" }]);
    const deliveries = await db.query<{ owner_id: string; kind: string; code: string; n: number }>(
      "select owner_id, kind, code, n::int as n from errand_deliveries where errand_id = $1 order by kind, code",
      [e.errand.id],
    );
    expect(deliveries.rows).toEqual([
      { owner_id: a.id, kind: "line", code: "done", n: 0 },
      { owner_id: a.id, kind: "report", code: "initiator", n: 1 },
    ]);
    expect([await messageCount(e.s!), await messageCount(e.own)]).toEqual(before);
    expect(after).toContain(e.errand.id);
    for (const socket of sockets) {
      const frames = socket.events.filter((f) => f.type === "run" || f.type === "delta" || f.type === "message");
      expect(frames.filter((f) => f.conversationId === e.s || f.run?.id === e.run || f.runId === e.run)).toEqual([]);
    }
  });

  it("leaves no run state in S: queued, or failed, X's report is no 'replying' or 'unavailable' to B or to A", async () => {
    const r = rig();
    const a = await signUp(app, "Sa");
    const b = await signUp(app, "Sb");
    const e = await settled(a, b);
    const runsSeen = async (who: Actor) => {
      const res = await api(app, who, "GET", `/api/conversations/${e.s}/runs`);
      expect(res.status).toBe(200);
      return (res.json.runs as Array<{ agentId: string }>).filter((x) => x.agentId === e.x);
    };
    expect([await runsSeen(a), await runsSeen(b)]).toEqual([[], []]);
    // Lost once: queued again (its one requeue); lost again: nothing more is tried, the failed run stays X's latest in S.
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await runRow(e.run)).status).toBe("failed");
    expect([await runsSeen(a), await runsSeen(b)]).toEqual([[], []]);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    const last = await db.query<{ status: string }>("select status from agent_runs where errand_id = $1 order by created_at desc, id desc limit 1", [e.errand.id]);
    expect(last.rows).toEqual([{ status: "failed" }]);
    expect([await runsSeen(a), await runsSeen(b)]).toEqual([[], []]);
  });

  it("the final is row 1, a late report is row 2 and a second final cannot write again", async () => {
    const r = rig();
    const e = await settled(await signUp(app, "Na"));
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await deliverPending({ db, log: app.log });
    // (Something new in S for it to report: a report with nothing since the previous one's endpoint is never started, fix round 3.)
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, e.y, "text", { text: "周日也行。" }, "y-later");
    });
    const late = await queued(e.errand.id, "late");
    r.gateway.reply("对方后来又说周日也行。");
    expect(await r.worker.runOnce()).toBe(true);
    await deliverPending({ db, log: app.log });
    expect(await runRow(late)).toEqual({ status: "done", error: null });
    expect(await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "final"))).toBe("deferred");
    expect(await r.worker.runOnce()).toBe(false);
    expect((await reportsOf(e.errand.id)).map((x) => [x.side, x.n, x.kind])).toEqual([
      ["initiator", 1, "final"],
      ["initiator", 2, "late"],
    ]);
    expect((await readErrand(db, e.errand.id))!.initiatorLate).toBe(1);
  });

  it("a run owed of X while its report runs is queued at that run's end, never beside it", async () => {
    const r = rig();
    const e = await settled(await signUp(app, "Ta"));
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await owe(t, e.errand.id, "initiator", "late", { keep: true });
    });
    const active = async () => (await db.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [e.x, e.s])).rowCount;
    expect(await active()).toBe(1);
    held.release("对方说周六可以。");
    expect(await running).toBe(true);
    await deliverPending({ db, log: app.log });
    const runs = await db.query<{ status: string; errand_report: string }>("select status, errand_report from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id]);
    expect(runs.rows).toEqual([
      { status: "done", errand_report: "final" },
      { status: "queued", errand_report: "late" },
    ]);
    expect((await readErrand(db, e.errand.id))!.initiatorOwed).toBe("late");
  });
});
