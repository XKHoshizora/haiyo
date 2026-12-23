import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import type { Owed, Side } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { endGrants } from "../src/social/agent-contacts.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { someoneWaits } from "./helpers/locks.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";


/**
 * Errands lane B, B2b (T14, T16): an errand turn's post — the conversation, both Agents and the errand locked, both switches and
 * `reach(X, Y)` on X's own row read again, the atomic claim made with the message — and a run's end (`RunEnded`): requeued once, free
 * when its owner's words stopped it, ended at once for money, a pause or a missing model, never retried by the automatic retry; what
 * is owed taken before what waited. On the real port, worker and database; the scripted gateway answers.
 */
// (Errands on for the app too: an owner's line in S stops and owes a turn again only while they are, fix round 1 ruling a.)
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (o: { errands?: boolean; social?: boolean; retry?: number[] } = {}): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: o.errands ?? true },
  social: { ...app.deps.config.social, enabled: o.social ?? true },
  ...(o.retry ? { agents: { ...app.deps.config.agents, autoRetryDelaysMs: o.retry } } : {}),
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
// (Y's answer for another owner meets its asker's numbers at admission, B6a: admitted here.)
const errands: ErrandsDeps = { ...errandsNotBuilt, routeChecks: async () => ({ outcome: "done", consults: false }), askerAdmissible: async () => "ok" };

function rig(
  config: Config = configWith(),
  gateway: ScriptedGateway = scriptedGateway(),
  ask?: ErrandsDeps["ask"],
): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway; config: Config } {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  // With `ask`: the real toolbox, its `ask_agent` answered by that double (lane A's `ask`).
  const deps = ask ? { ...errands, ask } : errands;
  const toolbox = ask ? createToolbox({ db: pool, blobs, searches, config, log: app.log, errands: deps }) : undefined;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: deps, ...(toolbox ? { toolbox } : {}) });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker, gateway, config };
}

const FAST = ["site", "fast"] as const;
async function withModel(ids: string[], model: readonly [string, string] = FAST) {
  await db.query("update agents set model_source = $2, site_model_id = $3, provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids, model[0], model[1]]);
}

async function queued(errandId: string, side: Side, what: Owed): Promise<string> {
  const q = await db.tx((t) => queueTurn(t, errandId, side, what));
  if (q === "deferred") throw new Error("queued: deferred");
  return q.run.id;
}

/** An open errand of A's X toward Y (B's when `b`): X's opening posted in S, Y's answer queued. */
async function answerDue(a: Actor, b?: Actor): Promise<SeededErrand & { run: string; opening: number }> {
  const seeded = await seedErrand(app, { a, ...(b ? { b } : {}), state: "open", nextSide: "target" });
  await withModel([seeded.x, seeded.y]);
  const opening = await db.tx(async (t) => {
    await lockConversation(t, seeded.s!);
    return (await insertMessage(t, seeded.s!, seeded.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${seeded.errand.id}:opening`)).seq;
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [seeded.errand.id]);
  return { ...seeded, opening, run: await queued(seeded.errand.id, "target", "answer") };
}

const messagesOf = async (conv: string, sender: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by messages.seq", [conv, sender])).rows.map((r) => r.text);
const runRow = async (id: string) =>
  (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0]!;
const runsOf = async (errandId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; retry_of: string | null; errand_step: string; errand_report: string | null }>(
    "select id, status, error, retry_of, errand_step, errand_report from agent_runs where errand_id = $1 order by created_at, id",
    [errandId],
  )).rows;

describe("the claim at post", () => {
  it("Y's turn posts under the claim: one message, Y's count and the thread position raised by one, nobody next when routing says done", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Pa"));
    gateway.reply("周六可以。");
    expect(await worker.runOnce()).toBe(true);
    expect(await messagesOf(due.s!, due.y)).toEqual(["周六可以。"]);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.targetTurns, e.threadSeq, e.nextSide, e.requeued]).toEqual([1, 2, null, false]);
    expect((await runRow(due.run)).status).toBe("done");
  });

  it("reach not ok at post (X's own row ended while Y wrote) → nothing posted, the errand ended declined", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Ra"), await signUp(app, "Rb"));
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [due.y, due.x]);
    held.release("周六可以。");
    await running;
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.endReason, e.targetTurns]).toEqual(["ended", "declined", 0]);
  });

  it("a row for X's owner grants nothing: the post reads X's own row (T16)", async () => {
    const { worker, gateway } = rig();
    const a = await signUp(app, "Ta");
    const due = await answerDue(a, await signUp(app, "Tb"));
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    await db.query("delete from agent_contacts where agent_id = $1 and subject_id = $2", [due.y, due.x]);
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $2, 'live', 'approved')", [due.y, a.id]);
    held.release("周六可以。");
    await running;
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
    expect((await readErrand(db, due.errand.id))!.endReason).toBe("declined");
  });

  it("either switch off at post → nothing posted", async () => {
    let n = 0;
    for (const which of ["errands", "social"] as const) {
      const r = rig();
      const due = await answerDue(await signUp(app, `Sw${++n}`));
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      // The port reads its configuration at the post.
      (r.config as { errands: Config["errands"]; social: Config["social"] })[which] = { ...r.config[which], enabled: false } as never;
      held.release("周六可以。");
      await running;
      expect([which, await messagesOf(due.s!, due.y)]).toEqual([which, []]);
      expect([which, (await readErrand(db, due.errand.id))!.endCause]).toEqual([which, "switch"]);
    }
  });

  it("a run that read revision 1 cannot post after revision 2: zero rows, errand_ended, settled once, counted; its turn queued afresh once", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Rv"));
    // (Queued for revision 1: a run keeps the revision it was queued for, fix round 1 ruling d.)
    await db.query("update errands set revision = 1, notes_revision = 1 where id = $1", [due.errand.id]);
    await db.query("update agent_runs set errand_revision = 1 where id = $1", [due.run]);
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    await db.query("update errands set revision = 2 where id = $1", [due.errand.id]);
    held.release("周六可以。");
    await running;
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
    expect(await runRow(due.run)).toEqual({ status: "cancelled", error: "errand_ended" });
    expect((await db.query("select 1 from usage_records where run_id = $1", [due.run])).rowCount).toBe(1);
    expect(metrics.filter((m) => m === "errand_stale_post")).toEqual(["errand_stale_post"]);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.targetTurns, e.requeued]).toEqual(["open", 0, true]);
    expect((await runsOf(due.errand.id)).map((r) => r.status)).toEqual(["cancelled", "queued"]);
  });

  it("an errand post and endGrants on two connections both commit (no deadlock); nothing is posted", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Ga"), await signUp(app, "Gb"));
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const agentsLocked = new Promise<void>((r) => (locked = r));
    const ending = db.tx(async (t) => {
      await t.query("select principal_id from agents where principal_id = any($1::uuid[]) order by principal_id for update", [[due.x, due.y]]);
      locked();
      await gate;
      await endGrants(t, { agentId: due.y, subjectIds: [due.x] }, "left");
    });
    await agentsLocked;
    held.release("周六可以。");
    try {
      await someoneWaits(db, ["%from agents a%for no key update of a%"]);
    } finally {
      release();
    }
    await ending;
    await running;
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
  });
});

describe("a run's end", () => {
  it("a failed errand run makes no automatic retry (no retry_of row): its turn is queued again by the errand's own rule", async () => {
    const { worker, gateway } = rig(configWith({ retry: [1000] }));
    const due = await answerDue(await signUp(app, "Fa"));
    gateway.fail("provider_unavailable", { status: 502 });
    expect(await worker.runOnce()).toBe(true);
    const runs = await runsOf(due.errand.id);
    expect(runs.map((r) => [r.status, r.retry_of])).toEqual([
      ["failed", null],
      ["queued", null],
    ]);
    expect((await readErrand(db, due.errand.id))!.requeued).toBe(true);
  });

  it("a marker owed while a run was running survives a crash before the run's end and is taken by recovery", async () => {
    const { port } = rig();
    const due = await answerDue(await signUp(app, "Cr"), await signUp(app, "Ct"));
    const ticket = (await port.claimNext())!;
    expect(ticket.id).toBe(due.run);
    const prepared = await port.begin(ticket);
    expect("status" in prepared).toBe(false);
    expect(await port.post(ticket, { text: "周六可以。", reasoning: "", stopped: false, truncated: false })).toBe("posted");
    // Y’s own answer is still running, so the final created by closing must wait for recovery.
    expect((await readErrand(db, due.errand.id))!.targetOwed).toBe("final");
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    // (Y's answer settled the thread, which queued X's final report in its post's transaction, B7a; Y's marker is taken by recovery.)
    const runs = (await runsOf(due.errand.id)).map((r) => r.id);
    const of = async (id: string) =>
      (await db.query<{ who: string; status: string; errand_step: string; errand_report: string | null }>(
        "select case when agent_id = $2 then 'Y' else 'X' end as who, status, errand_step, errand_report from agent_runs where id = $1",
        [id, due.y],
      )).rows[0]!;
    expect(await Promise.all(runs.map(of))).toEqual([
      { who: "Y", status: "done", errand_step: "answer", errand_report: null },
      { who: "X", status: "queued", errand_step: "report", errand_report: "final" },
      { who: "Y", status: "queued", errand_step: "report", errand_report: "final" },
    ]);
    expect((await readErrand(db, due.errand.id))!.targetOwed).toBe("final");
  });

  it("an errand answer posts at zero with neither allowance nor balance", async () => {
    const { config, worker, gateway } = rig();
    config.freeDailyMicro = 0n;
    config.siteModels = config.siteModels.map((m) => m.id === "fast" ? { ...m, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 } : m);
    const due = await answerDue(await signUp(app, "zeroask"));
    gateway.reply("ok", { usage: { inputTokens: 100, outputTokens: 20 } });
    expect(await worker.runOnce()).toBe(true);
    expect((await runRow(due.run)).status).toBe("done");
    expect((await db.query("select cost_micro::text as cost from usage_records where run_id = $1", [due.run])).rows).toEqual([{ cost: "0" }]);
  });

  it("no_quota on a turn → unavailable (money) at once, not requeued", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Mo"));
    await withModel([due.y], ["site", "thinker"]);
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(0);
    expect(await runRow(due.run)).toEqual({ status: "failed", error: "no_quota" });
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.endReason, e.endCause, e.endSide, e.requeued]).toEqual(["ended", "unavailable", "money", "target", false]);
    expect((await runsOf(due.errand.id)).length).toBe(2);
    expect((await db.query("select errand_report from agent_runs where errand_id = $1 and status = 'queued'", [due.errand.id])).rows).toEqual([{ errand_report: "final" }]);
  });

  it("B interrupts Y’s queued answer and then X’s running step. Only X posts once and no retry is spent", async () => {
    const { worker, gateway } = rig();
    const b = await signUp(app, "Bee");
    const due = await answerDue(await signUp(app, "Ay"), b);
    let n = 0;
    const bSays = async (text: string) => expect((await api(app, b, "POST", `/api/conversations/${due.s}/messages`, { text, clientTxn: `bp${++n}` })).status).toBe(201);
    // The first interjection interrupts the answer. Further messages update the same thread.
    for (const line of ["等等", "我先说一下", "周六上午不行"]) await bSays(line);
    const opening = await messagesOf(due.s!, due.x);
    expect(opening).toHaveLength(1);
    expect((await runsOf(due.errand.id)).map((r) => [r.status, r.error])).toEqual([
      ["cancelled", "owner_spoke"],
      ["queued", null],
    ]);
    expect((await readErrand(db, due.errand.id))!.requeued).toBe(false);
    // Running: a line stops it; its end owes it again, free.
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    await bSays("下午可以");
    held.release("好的，那就周六下午。");
    await running;
    expect((await readErrand(db, due.errand.id))!.requeued).toBe(false);
    gateway.reply("好的，那就周六下午。");
    expect(await worker.runOnce()).toBe(true);
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
    expect(await messagesOf(due.s!, due.x)).toEqual([...opening, "好的，那就周六下午。"]);
    const e = (await readErrand(db, due.errand.id))!;
    // Each of B’s four interjections counts as a turn on the target side.
    expect([e.initiatorTurns, e.targetTurns, e.requeued]).toEqual([2, 4, false]);
    // The retried step saw the last interjection.
    const call = gateway.calls.at(-1)!;
    expect(JSON.stringify([call.system, call.messages])).toContain("下午可以");
  });

  it("an opening run lost to a restart is run again once; lost twice → unavailable (lost)", async () => {
    const { port } = rig();
    const seeded = await seedErrand(app, { a: await signUp(app, "Op") });
    await db.query("update errands set notes_revision = 0 where id = $1", [seeded.errand.id]);
    const first = await queued(seeded.errand.id, "initiator", "opening");
    const lose = async (id: string) => {
      await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [id]);
      expect(await port.releaseRun(id)).toBe(true);
    };
    await lose(first);
    let runs = await runsOf(seeded.errand.id);
    expect(runs.map((r) => [r.status, r.retry_of])).toEqual([
      ["failed", null],
      ["queued", null],
    ]);
    await lose(runs[1]!.id);
    runs = await runsOf(seeded.errand.id);
    expect(runs.length).toBe(2);
    const e = (await readErrand(db, seeded.errand.id))!;
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "lost"]);
  });

  it("X paused while the opening is owed, or while it runs → unavailable (paused) in the pause's transaction", async () => {
    const a = await signUp(app, "Pz");
    const owed = await seedErrand(app, { a });
    await setOwed(db, owed.errand.id, "initiator", "opening");
    expect((await api(app, a, "POST", `/api/agents/${owed.x}/pause`)).status).toBe(200);
    let e = (await readErrand(db, owed.errand.id))!;
    expect([e.state, e.endReason, e.endCause, e.initiatorOwed]).toEqual(["ended", "unavailable", "paused", null]);
    const b = await signUp(app, "Pz2");
    const runningOne = await seedErrand(app, { a: b });
    await db.query("update errands set notes_revision = 0 where id = $1", [runningOne.errand.id]);
    const run = await queued(runningOne.errand.id, "initiator", "opening");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
    expect((await api(app, b, "POST", `/api/agents/${runningOne.x}/pause`)).status).toBe(200);
    e = (await readErrand(db, runningOne.errand.id))!;
    expect([e.state, e.endCause]).toEqual(["ended", "paused"]);
  });

  it("a final report run lost to a restart is run again once; lost twice → no report, and the done line is still delivered", async () => {
    const { port } = rig();
    const seeded = await seedErrand(app, { a: await signUp(app, "Fr"), state: "done" });
    await db.query("update errands set listening_until = now() + interval '1 day' where id = $1", [seeded.errand.id]);
    const first = await queued(seeded.errand.id, "initiator", "final");
    const lose = async (id: string) => {
      await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [id]);
      expect(await port.releaseRun(id)).toBe(true);
    };
    await lose(first);
    let runs = await runsOf(seeded.errand.id);
    expect(runs.map((r) => [r.status, r.errand_report])).toEqual([
      ["failed", "final"],
      ["queued", "final"],
    ]);
    await lose(runs[1]!.id);
    runs = await runsOf(seeded.errand.id);
    expect(runs.length).toBe(2);
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [seeded.errand.id])).rowCount).toBe(0);
    const lines = await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [seeded.errand.id]);
    expect(lines.rows.map((r) => r.code)).toEqual(["done"]);
  });

  /** A's own conversation where X's reply asks (`ask_agent`; the double makes the errand owe its opening, its notes pass done). */
  async function asking(name: string) {
    const a = await signUp(app, name);
    const seeded = await seedErrand(app, { a });
    await withModel([seeded.x]);
    const ask: ErrandsDeps["ask"] = async () => {
      await db.query("update errands set notes_revision = 0 where id = $1", [seeded.errand.id]);
      await setOwed(db, seeded.errand.id, "initiator", "opening");
      return { state: "started" };
    };
    const { worker, gateway } = rig(configWith(), scriptedGateway(), ask);
    expect((await api(app, a, "POST", `/api/conversations/${seeded.own}/messages`, { text: "去跟小二说一声", clientTxn: `${name}1` })).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]);
    return { a, seeded, worker, gateway };
  }
  const queuedIn = async (conv: string) =>
    (await db.query<{ errand_step: string | null }>("select errand_step from agent_runs where conversation_id = $1 and status = 'queued'", [conv])).rows;

  it("the opening an ask owes is queued at the end of the asking reply, before a message that waited", async () => {
    const { a, seeded, worker, gateway } = await asking("Ow");
    // The asking reply's last call is under way; A's next message waits behind the reply.
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    expect((await api(app, a, "POST", `/api/conversations/${seeded.own}/messages`, { text: "还有一件事", clientTxn: "ow2" })).status).toBe(201);
    held.release("好的，我去说。");
    expect(await running).toBe(true);
    expect(await queuedIn(seeded.own)).toEqual([{ errand_step: "opening" }]);
    expect((await db.query("select 1 from deferred_calls where conversation_id = $1", [seeded.own])).rowCount).toBe(1);
  });

  it("its end takes the errand's row before the run's (and the account's): held by another meanwhile, the end waits for it and still queues the opening first (fix round 1, ruling g)", async () => {
    const { a, seeded, worker, gateway } = await asking("Ol");
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    expect((await api(app, a, "POST", `/api/conversations/${seeded.own}/messages`, { text: "还有一件事", clientTxn: "ol2" })).status).toBe(201);
    const run = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and status = 'running'", [seeded.own])).rows[0]!.id;
    // Another transaction holds the errand's row (a notes pass finishing, say) while the reply ends.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    const holder = db.tx(async (t) => {
      await t.query("select 1 from errands where id = $1 for update", [seeded.errand.id]);
      locked();
      await gate;
    });
    await isLocked;
    held.release("好的，我去说。");
    try {
      await someoneWaits(db, ["%from errands e%for no key update%"]);
      // It waits on the errand holding no row of the run's (nor of the account's): the errand comes first.
      const probe = await db.tx(async (t) => (await t.query("select 1 from agent_runs where id = $1 for update nowait", [run])).rowCount);
      expect(probe).toBe(1);
    } finally {
      release();
    }
    await holder;
    expect(await running).toBe(true);
    expect(await queuedIn(seeded.own)).toEqual([{ errand_step: "opening" }]);
  });
});
