import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { AgentPort } from "../src/agents/runtime/port.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, queueTurn, readErrand, settleErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, fix round 3: the controller's rulings 1–3 and 5 on X's report run (its post's access check, the count of late reports,
 * the range each report covers, the whole disclosed set). On the real message route, port, worker and database; the outbox (lane A's) is a
 * double.
 */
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
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok" };

interface Rig {
  port: DbAgentPort;
  worker: AgentWorker;
  gateway: ScriptedGateway;
  config: Config;
}

/** The port and a worker on it; `wrap` may stand between them (to act between a post and the run's end). */
function rig(o: { wrap?: (port: DbAgentPort) => AgentPort } = {}): Rig {
  const config = configWith();
  const gateway = scriptedGateway();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
  const worker = createAgentWorker({ port: o.wrap ? o.wrap(port) : port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, gateway, worker, config };
}

const OPENING = "你好，我替主人来问问周末的安排。";
const ANSWER = "周六可以，下午三点以后。";

/**
 * A one-exchange thread of A's X with B's Y that settled an hour ago: X's opening (also the errand's `opening_text`) and Y's answer in S,
 * `done`, listening; X's final report queued (its run's id), or written already (`final: "written"`).
 */
async function settled(a: Actor, b: Actor, o: { final?: "written" | "queued"; x?: string; y?: string } = {}): Promise<SeededErrand & { final: string | null }> {
  const e = await seedErrand(app, { a, b, ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}), state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const final = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: ANSWER }, `y-answer-${e.errand.id}`);
    await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, opening_text = $2, opened_at = now() - interval '1 hour' where id = $1", [e.errand.id, OPENING]);
    await settleErrand(t, e.errand.id, 72);
    if ((o.final ?? "queued") === "written") {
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
const says = async (who: Actor, s: string, text: string) => expect((await api(app, who, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `fix3-${++txn}` })).status).toBe(201);
const reportsOf = async (errandId: string) =>
  (await db.query<{ n: number; kind: string }>("select n, kind from errand_reports where errand_id = $1 and side = 'initiator' order by n", [errandId])).rows.map((r) => [r.n, r.kind]);
const reportRuns = async (errandId: string) =>
  (await db.query<{ status: string; error: string | null; errand_report: string }>(
    "select status, error, errand_report from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
    [errandId],
  )).rows.map((r) => [r.status, r.error, r.errand_report]);
const linesOf = async (errandId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows.map((r) => r.code);

/** A port whose post, once it has returned, runs `between` before the worker records the run's end. */
const postThen = (between: () => Promise<void>) => (port: DbAgentPort): AgentPort => {
  const wrapped = Object.create(port) as DbAgentPort;
  wrapped.post = async (run, reply) => {
    const posted = await port.post(run, reply);
    await between();
    return posted;
  };
  return wrapped;
};

describe("ruling 2: late reports are counted once", () => {
  it("B's second message committing between the first late report's row and its run's end → a second late report is owed and written", async () => {
    let b!: Actor;
    let e!: SeededErrand;
    let once = false;
    const r = rig({
      wrap: postThen(async () => {
        if (once) return;
        once = true;
        // The first late report's row is committed; its run is still running.
        expect([await reportsOf(e.errand.id), (await reportRuns(e.errand.id)).at(-1)]).toEqual([[[1, "final"], [2, "late"]], ["running", null, "late"]]);
        await says(b, e.s!, "第二句：周日全天都行。");
      }),
    });
    b = await signUp(app, "Cb");
    e = await settled(await signUp(app, "Ca"), b, { final: "written" });
    await says(b, e.s!, "第一句：周日上午也可以。");
    r.gateway.reply("对方后来说周日上午也可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await readErrand(db, e.errand.id))!.initiatorOwed === "late" || (await reportRuns(e.errand.id)).at(-1)![0] === "queued").toBe(true);
    r.gateway.reply("对方又说周日全天都行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(JSON.stringify(r.gateway.calls.at(-1)!.system)).toContain("周日全天都行");
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
      [3, "late"],
    ]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorLate, row.initiatorOwed]).toEqual([2, null]);
  });

  it("B's message committing while the first late report runs (before its row) → owed behind it, the cap still holds at two", async () => {
    const r = rig();
    const b = await signUp(app, "Db");
    const e = await settled(await signUp(app, "Da"), b, { final: "written" });
    await says(b, e.s!, "一");
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await says(b, e.s!, "二");
    await says(b, e.s!, "三");
    held.release("第一次转述。");
    expect(await running).toBe(true);
    r.gateway.reply("第二次转述。");
    expect(await r.worker.runOnce()).toBe(true);
    await says(b, e.s!, "四");
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
      [3, "late"],
    ]);
  });
});

describe("ruling 1: a report's post re-checks access", () => {
  const cases: Array<[string, (r: Rig, e: SeededErrand) => Promise<void>]> = [
    ["B removed X's row on Y while X wrote its final", async (_r, e) => void (await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]))],
    ["the errands switch turned off", async (r) => void ((r.config as { errands: Config["errands"] }).errands = { ...r.config.errands, enabled: false })],
    ["the social switch turned off", async (r) => void ((r.config as { social: Config["social"] }).social = { ...r.config.social, enabled: false })],
  ];
  for (const [name, change] of cases) {
    it(`${name} → no report is written; the thread stops listening, the done line closes it once, nothing is tried again`, async () => {
      const r = rig();
      const a = await signUp(app, "Aa");
      const b = await signUp(app, "Ab");
      const e = await settled(a, b);
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      await change(r, e);
      held.release("对方说周六下午可以。");
      expect(await running).toBe(true);
      expect(await r.worker.runOnce()).toBe(false);
      expect(await reportsOf(e.errand.id)).toEqual([]);
      expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "final"]]);
      const row = (await readErrand(db, e.errand.id))!;
      expect([row.state, row.initiatorOwed, row.listeningUntil]).toEqual(["done", null, null]);
      expect(await linesOf(e.errand.id)).toEqual(["done"]);
      expect(await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'report'", [e.errand.id]).then((x) => x.rowCount)).toBe(0);
    });
  }

  it("access ended before the final's begin → no call, no report, the done line once, never queued again", async () => {
    const r = rig();
    const e = await settled(await signUp(app, "Ga"), await signUp(app, "Gb"));
    await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]);
    expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
    expect(r.gateway.calls.length).toBe(0);
    expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "final"]]);
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    expect((await readErrand(db, e.errand.id))!.listeningUntil).toBe(null);
  });

  it("a late report whose access ended at its post writes nothing and owes nothing more; the thread no longer listens", async () => {
    const r = rig();
    const a = await signUp(app, "Al");
    const b = await signUp(app, "Bl");
    const e = await settled(a, b, { final: "written" });
    await says(b, e.s!, "周日上午也可以。");
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]);
    held.release("对方后来说周日上午也可以。");
    expect(await running).toBe(true);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"]]);
    expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "late"]]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.initiatorOwed, row.listeningUntil, row.initiatorLate]).toEqual(["done", null, null, 0]);
    // The final's own done line only: nothing is added for a late report that is not written.
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    expect(await r.worker.runOnce()).toBe(false);
  });
});
