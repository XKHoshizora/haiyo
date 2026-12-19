import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, oweds, queueTurn, readErrand, stopListening } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedDone, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";


/**
 * Errands lane B, B8a (T12): late reports while a `done` thread listens. A message an owner writes in S while its `done` errand listens
 * (`listening_until` ahead) owes the other side a late report, up to
 * `lateReports` (2), counting what is written, queued, running and owed; it queues no turn and stops nothing. On the real message route,
 * port, worker, database and delivery path.
 */
// (Errands on for the app: the message route's trigger reads a listening errand only while they are, as fix round 1 has it.)
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let metrics: string[] = [];
afterEach(() => {
  metrics = [];
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push((o as { metric: string }).metric)),
  warn: () => {},
  error: () => {},
};
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };

function rig(gateway: ScriptedGateway = scriptedGateway()): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway } {
  const config = configWith();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: { ...errands, afterCommit: app.deps.errands.afterCommit } });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  const runOnce = worker.runOnce.bind(worker);
  worker.runOnce = async () => {
    const ran = await runOnce();
    await app.deps.errands.idle();
    return ran;
  };
  return { port, gateway, worker };
}

/**
 * A one-exchange thread of A's X with Y (B's when `b`, else A's own) that settled: X's opening and Y's answer in S, `done`, listening
 * until 72 h after it opened (an hour ago); X's final report written already, unless `final` is `queued` (its run queued, its id).
 */
async function settled(a: Actor, b?: Actor, o: { final?: "written" | "queued"; x?: string; y?: string } = {}): Promise<SeededErrand & { final: string | null }> {
  const e = await seedErrand(app, { a, ...(b ? { b } : {}), ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}), state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const final = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: "周六可以，下午三点以后。" }, `y-answer-${e.errand.id}`);
    await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, opened_at = now() - interval '1 hour' where id = $1", [e.errand.id]);
    await seedDone(t, e.errand.id);
    if ((o.final ?? "written") === "written") {
      await addReport(t, { errandId: e.errand.id, side: "initiator", kind: "final", text: "对方说周六下午可以。" });
      return null;
    }
    const q = await queueTurn(t, e.errand.id, "initiator", "final");
    if (q === "deferred") throw new Error("deferred");
    return q.run.id;
  });
  return { ...e, final };
}

let txn = 0;
const says = async (who: Actor, s: string, text: string) => expect((await api(app, who, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `late${++txn}` })).status).toBe(201);
const reportRuns = async (errandId: string) =>
  (await db.query<{ id: string; status: string; errand_report: string; agent_id: string }>(
    "select id, status, errand_report, agent_id from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
    [errandId],
  )).rows;
const reportsOf = async (errandId: string) =>
  (await db.query<{ side: string; n: number; kind: string }>("select side, n, kind from errand_reports where errand_id = $1 order by n", [errandId])).rows.map((r) => [r.side, r.n, r.kind]);
const activeOfX = async (e: SeededErrand) =>
  Number((await db.query<{ n: string }>("select count(*) as n from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [e.x, e.s])).rows[0]!.n);

describe("B8a: late reports while a done thread listens", () => {
  it("B writes an hour after done → one late report run for X, one late row, one delivery to A; the second → a second; the third → none", async () => {
    const { worker, gateway } = rig();
    const a = await signUp(app, "La");
    const b = await signUp(app, "Lb");
    const e = await settled(a, b);
    await says(b, e.s!, "我想了一下，周日上午也可以。");
    expect((await reportRuns(e.errand.id)).map((r) => [r.agent_id === e.x ? "X" : "Y", r.status, r.errand_report])).toEqual([["X", "queued", "late"]]);
    // It stopped nothing and queued no turn of Y's.
    expect(await db.query("select 1 from agent_runs where errand_id = $1 and errand_step <> 'report'", [e.errand.id]).then((r) => r.rowCount)).toBe(0);
    gateway.reply("对方后来说周日上午也可以。");
    expect(await worker.runOnce()).toBe(true);
    expect(await reportsOf(e.errand.id)).toEqual([
      ["initiator", 1, "final"],
      ["initiator", 2, "late"],
    ]);
    // The late report reached the request: B's words are in it.
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).toContain("周日上午也可以");
    const delivered = await db.query<{ owner_id: string; n: number }>("select owner_id, n::int as n from errand_deliveries where errand_id = $1 and kind = 'report' order by n", [e.errand.id]);
    expect(delivered.rows).toEqual([
      { owner_id: a.id, n: 1 },
      { owner_id: a.id, n: 2 },
    ]);
    expect(metrics.filter((m) => m === "errand_late_report")).toEqual(["errand_late_report"]);
    await says(b, e.s!, "其实周日全天都行。");
    gateway.reply("对方又说周日全天都行。");
    expect(await worker.runOnce()).toBe(true);
    await says(b, e.s!, "还有，记得带伞。");
    expect(await worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      ["initiator", 1, "final"],
      ["initiator", 2, "late"],
      ["initiator", 3, "late"],
    ]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.initiatorLate, row.initiatorOwed, row.targetOwed]).toEqual(["done", 2, null, null]);
    expect(metrics.filter((m) => m === "errand_late_report").length).toBe(2);
  });

  it("two messages at once → one run; the second owed and run at its end, never two active runs", async () => {
    const { worker, gateway } = rig();
    const b = await signUp(app, "Tb");
    const e = await settled(await signUp(app, "Ta"), b);
    await Promise.all([says(b, e.s!, "第一句"), says(b, e.s!, "第二句")]);
    expect(await activeOfX(e)).toBe(1);
    expect((await readErrand(db, e.errand.id))!.initiatorOwed).toBe("late");
    gateway.reply("对方说了两句。");
    expect(await worker.runOnce()).toBe(true);
    expect(await activeOfX(e)).toBe(1);
    gateway.reply("对方说了两句。");
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect((await reportRuns(e.errand.id)).map((r) => [r.status, r.errand_report])).toEqual([
      ["done", "late"],
      ["done", "late"],
    ]);
    expect((await readErrand(db, e.errand.id))!.initiatorLate).toBe(2);
  });

  it("three messages while the second late report runs → no third", async () => {
    const { worker, gateway } = rig();
    const b = await signUp(app, "Hb");
    const e = await settled(await signUp(app, "Ha"), b);
    await says(b, e.s!, "一");
    gateway.reply("第一次转述。");
    expect(await worker.runOnce()).toBe(true);
    await says(b, e.s!, "二");
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    for (const line of ["三", "四", "五"]) await says(b, e.s!, line);
    held.release("第二次转述。");
    expect(await running).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect((await reportRuns(e.errand.id)).map((r) => r.errand_report)).toEqual(["late", "late"]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorLate, row.initiatorOwed]).toEqual([2, null]);
  });

  it("two messages behind a running final are read once each in their frozen late ranges", async () => {
    const { worker, gateway } = rig();
    const b = await signUp(app, "Fb");
    const e = await settled(await signUp(app, "Fa"), b, { final: "queued" });
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    await says(b, e.s!, "补充一句");
    await says(b, e.s!, "再补充一句");
    expect(await activeOfX(e)).toBe(1);
    held.release("对方说周六下午可以。");
    expect(await running).toBe(true);
    gateway.reply("对方后来补充了两句。");
    expect(await worker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).toContain("补充一句");
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).not.toContain("再补充一句");
    gateway.reply("对方再补充了一句。");
    expect(await worker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).toContain("再补充一句");
    expect(await worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      ["initiator", 1, "final"],
      ["initiator", 2, "late"],
      ["initiator", 3, "late"],
    ]);
  });

  it("B writes at 72 h + 1 s → nothing; nor after a new thread on the pair stopped the old one listening", async () => {
    const b = await signUp(app, "Eb");
    const a = await signUp(app, "Ea");
    const e = await settled(a, b);
    await db.query("update errands set opened_at = now() - interval '72 hours 1 second', listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
    await says(b, e.s!, "过期了吗");
    expect(await reportRuns(e.errand.id)).toEqual([]);
    const f = await settled(a, b);
    await db.tx(async (t) => {
      // A new thread on the pair (lane A's ask does this as it makes the errand).
      await stopListening(t, f.x, f.y);
    });
    await seedErrand(app, { a, b, x: f.x, y: f.y, state: "open" });
    await says(b, f.s!, "旧的还在听吗");
    expect(await reportRuns(f.errand.id)).toEqual([]);
    expect((await readErrand(db, f.errand.id))!.initiatorOwed).toBe(null);
  });

  it("A writing in S owes Y a late report and leaves X’s final queued", async () => {
    const a = await signUp(app, "Wa");
    const e = await settled(a, await signUp(app, "Wb"), { final: "queued" });
    await says(a, e.s!, "我也看到了");
    const runs = await reportRuns(e.errand.id);
    expect(runs.map((r) => [r.agent_id, r.status, r.errand_report])).toEqual([[e.x, "queued", "final"], [e.y, "queued", "late"]]);
    expect(runs[0]!.id).toBe(e.final);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorOwed, row.targetOwed]).toEqual(["final", "late"]);
  });

  it("the same owner writing in S (both sides theirs) owes nothing", async () => {
    const a = await signUp(app, "Sa");
    const e = await settled(a);
    await says(a, e.s!, "我自己补一句");
    expect(await reportRuns(e.errand.id)).toEqual([]);
  });

  it("a restart after the final's row was written, the late one owed behind it → recovery ends the final by its row and queues the late once", async () => {
    const { port, worker, gateway } = rig();
    const b = await signUp(app, "Rb");
    const e = await settled(await signUp(app, "Ra"), b, { final: "queued" });
    const ticket = (await port.claimNext())!;
    expect(ticket.id).toBe(e.final);
    expect("status" in (await port.begin(ticket))).toBe(false);
    await says(b, e.s!, "我再说一句");
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["final", "late"]);
    expect(await port.post(ticket, { text: "对方说周六下午可以。", reasoning: "", stopped: false, truncated: false })).toBe("posted");
    // The process dies before the final's end: start-up recovery finds its row (`reportWritten`: to the engine it is `done`, never run
    // again; its own row records it `done` too — fix round 2, ruling 9b) and takes the late marker, once.
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    expect((await reportRuns(e.errand.id)).map((r) => [r.status, r.errand_report])).toEqual([
      ["done", "final"],
      ["queued", "late"],
    ]);
    expect(await recoverRuns(db, configWith(), log)).toBe(0);
    gateway.reply("对方后来又说了一句。");
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      ["initiator", 1, "final"],
      ["initiator", 2, "late"],
    ]);
  });

  // Recovery retries a final at the original endpoint. New words still need their own report.
  it("a lost final retries its frozen range and the late report reads the later words", async () => {
    const { port, worker, gateway } = rig();
    const b = await signUp(app, "Qb");
    const e = await settled(await signUp(app, "Qa"), b, { final: "queued" });
    const ticket = (await port.claimNext())!;
    expect("status" in (await port.begin(ticket))).toBe(false);
    await says(b, e.s!, "我再说一句：周日也行");
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["final", "late"]);
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    expect((await reportRuns(e.errand.id)).map((r) => [r.status, r.errand_report])).toEqual([
      ["failed", "final"],
      ["queued", "final"],
    ]);
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["final", "late"]);
    gateway.reply("对方说周六下午可以，周日也行。");
    expect(await worker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).not.toContain("周日也行");
    gateway.reply("周日也行。");
    const calls = gateway.calls.length;
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls + 1);
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).toContain("周日也行");
    expect(await worker.runOnce()).toBe(false);
    expect((await reportRuns(e.errand.id)).map((r) => [r.status, r.errand_report])).toEqual([
      ["failed", "final"],
      ["done", "final"],
      ["done", "late"],
    ]);
    expect(await reportsOf(e.errand.id)).toEqual([["initiator", 1, "final"], ["initiator", 2, "late"]]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorOwed, row.initiatorLate]).toEqual([null, 1]);
  });
});
