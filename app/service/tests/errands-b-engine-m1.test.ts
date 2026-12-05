import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { type SeededErrand, seedErrand, setOwed, pinMilestone1 } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands lane B, B7a (T13): the engine at M1 — one exchange. Y's one answer posted under its claim brings both sides to their cap
 * (`turnsPerSide` 1): in the post's own transaction the thread settles `done` and X's final report is queued (or owed while X has a run
 * in S). No routing check, nothing else queued, nothing else triggered in S. On the real port, worker and database.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let metrics: Array<{ metric: string; n?: number }> = [];
afterEach(() => {
  metrics = [];
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push(o as { metric: string })),
  warn: () => {},
  error: () => {},
};
let after: Array<{ errandId: string; queued: string | null }> = [];
afterEach(() => {
  after = [];
});
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  runEnded,
  askerAdmissible: async () => "ok",
  afterCommit: (errandId, o) => void after.push({ errandId, queued: o?.queued?.run.id ?? null }),
};

function rig(gateway: ScriptedGateway = scriptedGateway()): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway; config: Config } {
  const config = configWith();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker, gateway, config };
}

async function withModel(ids: string[]) {
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids]);
}

/** An open errand of A's X toward Y (B's when `b`): X's opening posted in S and counted, Y's answer queued. */
async function answerDue(a: Actor, b?: Actor): Promise<SeededErrand & { run: string }> {
  const seeded = await seedErrand(app, { a, ...(b ? { b } : {}), state: "open", nextSide: "target" });
  await withModel([seeded.x, seeded.y]);
  await db.tx(async (t) => {
    await lockConversation(t, seeded.s!);
    await insertMessage(t, seeded.s!, seeded.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${seeded.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [seeded.errand.id]);
  const q = await db.tx((t) => queueTurn(t, seeded.errand.id, "target", "answer"));
  if (q === "deferred") throw new Error("deferred");
  return { ...seeded, run: q.run.id };
}

const runsIn = async (conv: string) =>
  (
    await db.query<{ id: string; agent_id: string; status: string; errand_step: string | null; errand_report: string | null; lane: string; caller_id: string; triggered_by: string }>(
      "select id, agent_id, status, errand_step, errand_report, lane, caller_id, triggered_by from agent_runs where conversation_id = $1 order by created_at, id",
      [conv],
    )
  ).rows;
const messagesOf = async (conv: string, sender: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system' order by seq", [conv, sender])).rows.map((r) => r.text);
const SAID = { text: "周六可以。", reasoning: "", stopped: false, truncated: false };

describe("B7a: one exchange", () => {
  it("opening + Y's one answer → done, listening 72 h from opening, X's final report queued in the post's transaction; nothing else queued or triggered in S; counted", async () => {
    const { worker, gateway } = rig();
    const a = await signUp(app, "Ea");
    const due = await answerDue(a, await signUp(app, "Eb"));
    gateway.reply("周六可以。");
    expect(await worker.runOnce()).toBe(true);
    expect(await messagesOf(due.s!, due.y)).toEqual(["周六可以。"]);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.initiatorTurns, e.targetTurns, e.nextSide, e.initiatorOwed, e.targetOwed]).toEqual(["done", 1, 1, null, null, null]);
    expect(e.listeningUntil!.getTime() - e.openedAt!.getTime()).toBe(72 * 3600_000);
    const runs = await runsIn(due.s!);
    expect(runs.map((r) => [r.agent_id === due.x ? "X" : "Y", r.status, r.errand_step, r.errand_report])).toEqual([
      ["Y", "done", "answer", null],
      ["X", "queued", "report", "final"],
    ]);
    expect([runs[1]!.lane, runs[1]!.caller_id, runs[1]!.triggered_by]).toEqual(["own", a.id, "human"]);
    expect(metrics.filter((m) => m.metric === "errand_turns")).toEqual([expect.objectContaining({ metric: "errand_turns", n: 1 })]);
    expect(after).toContainEqual({ errandId: due.errand.id, queued: runs[1]!.id });
  });

  it("X has a run in S when the thread settles → the marker final instead, no second run of X's", async () => {
    const { worker, gateway } = rig();
    const due = await answerDue(await signUp(app, "Fa"));
    // X busy in S (an interim report of its own, queued: an active run there).
    await setOwed(db, due.errand.id, "initiator", "interim");
    const interim = await db.tx((t) => queueTurn(t, due.errand.id, "initiator", "interim"));
    expect(interim).not.toBe("deferred");
    gateway.reply("周六可以。");
    // The worker takes the oldest queued run first: Y's answer.
    expect(await worker.runOnce()).toBe(true);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.initiatorOwed]).toEqual(["done", "final"]);
    expect((await runsIn(due.s!)).filter((r) => r.errand_report === "final")).toEqual([]);
  });

  it("two posts of the same turn racing → one message, one count, one final report run", async () => {
    const { port } = rig();
    const due = await answerDue(await signUp(app, "Ra"));
    const ticket = (await port.claimNext())!;
    expect(ticket.id).toBe(due.run);
    expect("status" in (await port.begin(ticket))).toBe(false);
    const both = await Promise.all([port.post(ticket, SAID), port.post(ticket, SAID)]);
    expect(both).toEqual(["posted", "posted"]);
    expect(await messagesOf(due.s!, due.y)).toEqual(["周六可以。"]);
    expect((await readErrand(db, due.errand.id))!.targetTurns).toBe(1);
    expect((await runsIn(due.s!)).filter((r) => r.errand_report === "final").length).toBe(1);
  });

  it("a failure injected after the message (the settling refused) leaves neither message nor marker nor count", async () => {
    const { port } = rig();
    const due = await answerDue(await signUp(app, "In"));
    const ticket = (await port.claimNext())!;
    expect("status" in (await port.begin(ticket))).toBe(false);
    const fn = `errb_fail_${due.errand.id.replaceAll("-", "")}`;
    await db.query(`create function ${fn}() returns trigger language plpgsql as $$ begin if new.state = 'done' then raise exception 'injected'; end if; return new; end $$`);
    await db.query(`create trigger ${fn} before update on errands for each row when (new.id = '${due.errand.id}') execute function ${fn}()`);
    try {
      await expect(port.post(ticket, SAID)).rejects.toThrow(/injected/);
    } finally {
      await db.query(`drop trigger ${fn} on errands`);
      await db.query(`drop function ${fn}()`);
    }
    expect(await messagesOf(due.s!, due.y)).toEqual([]);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.targetTurns, e.threadSeq, e.initiatorOwed]).toEqual(["open", 0, 1, null]);
    expect((await runsIn(due.s!)).filter((r) => r.errand_report !== null)).toEqual([]);
    expect(metrics.filter((m) => m.metric === "errand_turns")).toEqual([]);
  });

  it("a crash after the post's commit (before the run's end) still yields the final report once", async () => {
    const { port } = rig();
    const due = await answerDue(await signUp(app, "Cr"));
    const ticket = (await port.claimNext())!;
    expect("status" in (await port.begin(ticket))).toBe(false);
    expect(await port.post(ticket, SAID)).toBe("posted");
    // The process dies before `finish`: start-up recovery ends the answer run by its message.
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    const runs = await runsIn(due.s!);
    expect(runs.map((r) => [r.status, r.errand_step, r.errand_report])).toEqual([
      ["done", "answer", null],
      ["queued", "report", "final"],
    ]);
    expect((await readErrand(db, due.errand.id))!.initiatorOwed).toBe(null);
  });
});
