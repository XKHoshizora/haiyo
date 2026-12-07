import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type AskerAdmissible, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, B6a (T12): Y's turn at admission — lane `others`, caller A, on B's wallet (same owner: `own`, no per-asker check); B's
 * one number reached or A's per-asker numbers (`askerAdmissible`) → no call, the errand `unavailable` with that cause on the target's
 * side, in the admission's own transaction; nothing of it on X's message or A's wire; Y paused, deleted or without a model at begin →
 * that cause at once.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });

const config = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let asked: Array<{ errandId: string }> = [];
let answer: Awaited<ReturnType<AskerAdmissible>> = "ok";
let metrics: Array<Record<string, unknown>> = [];
afterEach(() => {
  asked = [];
  answer = "ok";
  metrics = [];
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push(o as Record<string, unknown>)),
  warn: () => {},
  error: () => {},
};
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  runEnded,
  askerAdmissible: async (_t, _config, errand) => {
    asked.push({ errandId: errand.id });
    return answer;
  },
};

function rig(gateway: ScriptedGateway = scriptedGateway()): { worker: AgentWorker; gateway: ScriptedGateway } {
  const c = config();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands });
  return { worker: createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools }), gateway };
}

/** An open errand of A's X toward Y (B's when `b`, else A's own): X's opening in S, Y's answer queued; its run id and the opening's seq. */
async function answerDue(a: Actor, b?: Actor): Promise<SeededErrand & { run: string; opening: number }> {
  const e = await seedErrand(app, { a, ...(b ? { b } : {}), state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const opening = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    return (await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`)).seq;
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
  if (q === "deferred") throw new Error("answerDue: owed");
  return { ...e, run: q.run.id, opening };
}

const runOf = async (id: string) =>
  (await db.query<{ lane: string; caller_id: string; owner_id: string; status: string; error: string | null; source: string | null }>(
    "select lane, caller_id, owner_id, status, error, source from agent_runs where id = $1",
    [id],
  )).rows[0]!;

describe("Y's turn at admission", () => {
  it("is lane others, caller A, on B's wallet, asked of A's numbers; the same owner's is lane own and never asked", async () => {
    const r = rig();
    const a = await signUp(app, "Wa");
    const b = await signUp(app, "Wb");
    const cross = await answerDue(a, b);
    r.gateway.reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await runOf(cross.run)).toMatchObject({ lane: "others", caller_id: a.id, owner_id: b.id, status: "done", source: "site" });
    expect(asked).toEqual([{ errandId: cross.errand.id }]);
    // (X's final report, queued as that thread settled (B7a), is not this test's: out of the worker's way.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [cross.errand.id]);
    const same = await answerDue(await signUp(app, "Ws"));
    r.gateway.reply("周日可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await runOf(same.run)).toMatchObject({ lane: "own", status: "done" });
    expect(asked.length).toBe(1);
  });

  it("B's one number reached → no call, unavailable (others_limit) on the target's side; nothing on X's message or A's wire", async () => {
    const r = rig();
    const a = await signUp(app, "La");
    const b = await signUp(app, "Lb");
    const e = await answerDue(a, b);
    expect((await api(app, b, "PUT", "/api/me/others-limits", { points: "2" })).status).toBe(200);
    await paidReply(db, { agentId: e.y, ownerId: b.id, conversationId: e.s!, lane: "others", micro: 2_000_000 });
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.endReason, row.endCause, row.endSide]).toEqual(["ended", "unavailable", "others_limit", "target"]);
    expect(await runOf(e.run)).toMatchObject({ status: "cancelled", error: "errand_ended", source: null });
    const page = await api(app, a, "GET", `/api/conversations/${e.s}/messages`);
    const opening = (page.json.messages as Array<Record<string, unknown>>).find((m) => m.seq === e.opening)!;
    expect(opening).not.toHaveProperty("refused");
    expect(JSON.stringify(page.json)).not.toContain("others_limit");
    // One line for A, the other side's.
    expect((await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [e.errand.id])).rows).toEqual([{ code: "unavailable_other" }]);
  });

  // (I3's flip removed `askerTurnsPerDay`: `asker_share` is the one cause the seam still refuses with.)
  it("askerAdmissible refusing → no call, unavailable (asker_share), counted errand_per_asker_refused", async () => {
    const r = rig();
    let n = 0;
    for (const cause of ["asker_share"] as const) {
      answer = cause;
      const e = await answerDue(await signUp(app, `Aa${++n}`), await signUp(app, `Ab${n}`));
      expect(await r.worker.runOnce()).toBe(true);
      expect(r.gateway.calls.length).toBe(0);
      const row = (await readErrand(db, e.errand.id))!;
      expect([cause, row.state, row.endCause, row.endSide]).toEqual([cause, "ended", cause, "target"]);
      expect((await runOf(e.run)).source).toBe(null);
    }
    expect(metrics.filter((m) => m.metric === "errand_per_asker_refused").map((m) => m.cause)).toEqual(["asker_share"]);
  });

  it("Y paused, deleted or without a model at its begin → that cause at once, never requeued", async () => {
    const r = rig();
    const rows: Array<[string, (e: SeededErrand) => Promise<unknown>]> = [
      ["paused", (e) => db.query("update agents set paused = true where principal_id = $1", [e.y])],
      ["deleted", (e) => db.query("update agents set deleted_at = now() where principal_id = $1", [e.y])],
      ["model", (e) => db.query("update agents set site_model_id = 'no_such_model' where principal_id = $1", [e.y])],
    ];
    let n = 0;
    for (const [cause, make] of rows) {
      const e = await answerDue(await signUp(app, `Pa${++n}`), await signUp(app, `Pb${n}`));
      await make(e);
      expect(await r.worker.runOnce()).toBe(true);
      const row = (await readErrand(db, e.errand.id))!;
      expect([cause, row.state, row.endReason, row.endCause, row.endSide]).toEqual([cause, "ended", "unavailable", cause, "target"]);
      expect((await db.query("select 1 from agent_runs where errand_id = $1", [e.errand.id])).rowCount).toBe(1);
    }
    expect(r.gateway.calls.length).toBe(0);
  });
});
