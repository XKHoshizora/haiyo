import { describe, expect, test, vi } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { oweFinals, runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { oweds, readErrand, settleErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * R1S S4 (D12), moved here by R2's carried C3: the owner's press of a final refused for points — the ROUTE's answer. The press route is
 * registered only once reports go by obligation (errands/routes.ts, `BUILT.steps`: I3's flip), so this file's app is built AS AFTER THE
 * FLIP — the clamp's constants lifted for the whole file (`vi.mock` of errands/basis.ts). Shipped, the route is no route
 * (tests/errands-m2-r2.test.ts: the app's own 404, no statement).
 */
vi.mock("../src/errands/basis.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/errands/basis.ts")>();
  return { ...real, STEPS_BUILT: true, EXTENSIONS_BUILT: true, BUILT: { steps: true, extensions: true } };
});

const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED = { steps: true, extensions: true };
const config = (): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const errandsDeps: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {} };

async function withModel(ids: string[], model: readonly [string, string]) {
  await db.query("update agents set model_source = $2, site_model_id = $3, provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids, model[0], model[1]]);
}
const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });
const runsOf = async (errandId: string) =>
  (await db.query<{ status: string; lane: string; caller_id: string; covers: string }>("select status, lane, caller_id, covers_seq::text as covers from agent_runs where errand_id = $1 order by created_at, id", [errandId])).rows;

describe("R1S S4: the owner's press of a final refused for points — the ROUTE's answer (built)", () => {
  test("pressed while A's points still cannot pay: 402 no_quota inline (the app's usual points error), nothing queued, still refused; others' presses 404; once payable, queued as A's own run", async () => {
    const a = await signUp(app, "r2pa");
    const b = await signUp(app, "r2pb");
    const t0 = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const s = t0.s!;
    await withModel([t0.x, t0.y], ["site", "fast"]);
    await say(s, t0.x, "你好。", `errand:${t0.errand.id}:opening`);
    await say(s, t0.y, "甲一甲一甲一甲一甲一", "r2p-1");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = null where id = $1", [t0.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, s);
      expect(await settleErrand(t, t0.errand.id, 72)).toBe(true);
      expect(await oweFinals(t, t0.errand.id, { built: LIFTED, turnsPerSide: 20 })).not.toBeNull();
    });
    await withModel([t0.x], ["site", "thinker"]);
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const worker = createAgentWorker({ port, models: scriptedGateway(), runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await worker.runOnce()).toBe(true);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    const runsBefore = (await runsOf(t0.errand.id)).length;
    const version = Number((await readErrand(db, t0.errand.id))!.version);
    const press = (who: Actor, v = version) => api(app, who, "POST", `/api/errands/${t0.errand.id}/summary`, { version: v });
    expect(await press(a)).toEqual({ status: 402, json: { error: "no_quota", reason: "balance" } });
    expect(await press(a)).toEqual({ status: 402, json: { error: "no_quota", reason: "balance" } });
    expect((await runsOf(t0.errand.id)).length).toBe(runsBefore);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null, o.tries])).toEqual([["final", true, 1]]);
    expect((await press(b)).status).toBe(404);
    expect((await press(a, version + 1)).status).toBe(404);
    await withModel([t0.x], ["site", "fast"]);
    expect(await press(a)).toEqual({ status: 200, json: { ok: true } });
    const queued = (await runsOf(t0.errand.id)).at(-1)!;
    expect([queued.status, queued.lane, queued.caller_id, queued.covers]).toEqual(["queued", "own", a.id, String((await readErrand(db, t0.errand.id))!.endSeq)]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [t0.errand.id]);
  });
});
