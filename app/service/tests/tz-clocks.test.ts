import { afterEach, describe, expect, test, vi } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * The app's clock and the database's (hardening, "errm2 R4" and "clocks"): an errand thread's far fuse — 72 hours from `opened_at`, which the
 * DATABASE writes (`now()`) — is decided at the queue on the database's clock (store.ts `fuseBlockedSql`, `clock_timestamp()`), and at a run's
 * admission (port-impl.ts `fuseAtAdmission`) on the same clock, so that the two never disagree by the hosts' skew (on Railway the app and
 * Postgres are separate hosts). The app's clock is moved alone here (Date), an hour either way, which no host would be off by: a decision
 * that follows it is a decision on the app's clock. Synthetic data.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

afterEach(() => {
  vi.useRealTimers();
});

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
});
const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => log };

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

/** A cross-owner open thread of A's X with B's Y, X's opening said, Y's answer (turn 1) queued as the app queues it (lifted). */
async function answerQueued(tag: string) {
  const a = await signUp(app, `clka_${tag}`);
  const b = await signUp(app, `clkb_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  return { ...e, s, run: q.run.id };
}

/** A port and a by-hand worker, built lifted, over a route seam that reads every post as a reply. */
function rig() {
  const c = config();
  const checks: RouteChecks = async () => ({ outcome: "reply", consults: false });
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, routeChecks: checks, consultOwner: async () => "noted" };
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db, blobs, searches, config: c, log, errands });
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built: LIFTED, toolbox });
  const gateway = scriptedGateway();
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { gateway, worker };
}

/** Runs the worker once with the app's clock (Date alone) moved by `shiftMs`. */
async function runShifted(worker: { runOnce(): Promise<boolean> }, shiftMs: number): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + shiftMs);
  try {
    expect(await worker.runOnce()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
}

const runOf = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0]!;
const HOUR = 3_600_000;

describe("admission's far fuse is the database's clock, as the queue's is (errm2 R4)", () => {
  test("71.5 hours on the database's clock: admitted — though the app's clock, an hour ahead, says 72.5", async () => {
    const th = await answerQueued("ahead");
    await db.query("update errands set opened_at = now() - interval '71 hours 30 minutes' where id = $1", [th.errand.id]);
    const r = rig();
    r.gateway.reply("周六可以，几点合适？");
    await runShifted(r.worker, HOUR);
    // The model was called: the run passed its admission. (Its post then holds the 72 hours on the app's clock, agents/conversation.ts —
    // listed in the report, not changed here — and with this clock an hour ahead it settles the thread there.)
    expect(r.gateway.calls).toHaveLength(1);
  });

  test("72.5 hours on the database's clock: refused at admission and settled `hours` — though the app's clock, an hour behind, says 71.5", async () => {
    const th = await answerQueued("behind");
    await db.query("update errands set opened_at = now() - interval '72 hours 30 minutes' where id = $1", [th.errand.id]);
    const r = rig();
    await runShifted(r.worker, -HOUR);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await runOf(th.run)).toEqual({ status: "cancelled", error: "errand_ended" });
    const e = (await readErrand(db, th.errand.id))!;
    expect([e.state, e.fuse]).toEqual(["done", "hours"]);
  });
});
