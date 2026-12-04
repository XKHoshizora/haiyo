import { describe, expect, test } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { interruptRuns } from "../src/agents/runs.ts";
import { lockAgent } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built } from "../src/errands/basis.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { haltedKey, queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, setOwed, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, I3 step 2 (errm2-I3-design.md, I3-4 as design v3 has it): an ending asked by a caller that does not hold S's row —
 * a pause, an access taken away, the social switch's cleanup — does not end an OPEN errand in its own transaction once reports go by
 * obligation. It halts the errand's runs and marks it (store.ts `endOrHalt`); the ending is made after commit, in a transaction of its own
 * under the ending's locks, with the reason read again (deferred.ts `endDeferred`: the service's `AfterCommit`, else the sweep).
 */
const LIFTED = { steps: true, extensions: true } as const satisfies Built;
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  agentWorker: false,
  config: { ...SOCIAL_ON },
  built: LIFTED,
});

const people = async (tag: string): Promise<[Actor, Actor]> => [await signUp(app, `${tag}a`), await signUp(app, `${tag}b`)];
const stateOf = async (id: string) => {
  const e = (await readErrand(db, id))!;
  return [e.state, e.endReason, e.endCause, e.endSide];
};
const marked = async (id: string): Promise<boolean> => ((await db.query("select 1 from errand_marks where key = $1", [haltedKey(id)])).rowCount ?? 0) > 0;
const linesOf = async (id: string): Promise<string[]> =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [id])).rows.map((r) => r.code);
const runsOf = async (id: string) =>
  (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1 order by id", [id])).rows.map((r) => [r.status, r.error]);

/** An open two-owner thread, X's opening in S and Y's answer queued. */
async function answerDue(a: Actor, b: Actor): Promise<SeededErrand> {
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
  if (q === "deferred") throw new Error("answerDue: owed");
  return e;
}

/** The pause's own transaction and nothing after it (runs.ts `interruptRuns`, as the route calls it) — the Agent paused first, as the route has it. */
async function pauseOnly(agentId: string, conversationId: string): Promise<void> {
  await db.query("update agents set paused = true where principal_id = $1", [agentId]);
  await db.tx(async (t) => interruptRuns(t, await lockAgent(t, agentId, conversationId), "agent_paused", app.deps.config, LIFTED));
}

describe("I3-4: an ending asked without S's row is made after commit, under the ending's locks", () => {
  test("a pause through the route: the thread ends unavailable (paused, the paused side) once the request's work is done; the mark is gone, A is told", async () => {
    const [a, b] = await people("dp");
    const s = await answerDue(a, b);
    expect((await api(app, b, "POST", `/api/agents/${s.y}/pause`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await stateOf(s.errand.id)).toEqual(["ended", "unavailable", "paused", "target"]);
    expect(await marked(s.errand.id)).toBe(false);
    expect(await linesOf(s.errand.id)).toEqual(["unavailable_other"]);
    expect(await runsOf(s.errand.id)).toEqual([["cancelled", "errand_ended"]]);
  });

  test("between the two commits: the pause's transaction halts the runs and marks the errand — still open, nothing told; endDeferred then ends it", async () => {
    const [a, b] = await people("dq");
    const s = await answerDue(a, b);
    await pauseOnly(s.y, s.s!);
    expect(await stateOf(s.errand.id)).toEqual(["open", null, null, null]);
    expect(await marked(s.errand.id)).toBe(true);
    expect(await linesOf(s.errand.id)).toEqual([]);
    expect(await runsOf(s.errand.id)).toEqual([["cancelled", "errand_ended"]]);
    expect(await endDeferred({ db, config: app.deps.config }, s.errand.id)).not.toBeNull();
    expect(await stateOf(s.errand.id)).toEqual(["ended", "unavailable", "paused", "target"]);
    expect(await marked(s.errand.id)).toBe(false);
    // Asked again: no mark, one read, nothing.
    expect(await endDeferred({ db, config: app.deps.config }, s.errand.id)).toBeNull();
    expect(await linesOf(s.errand.id)).toEqual(["unavailable_other"]);
  });

  test("the reason gone between the two commits (the pause lifted): nothing is ended, the thread stays open, the mark goes", async () => {
    const [a, b] = await people("dr");
    const s = await answerDue(a, b);
    await pauseOnly(s.y, s.s!);
    await db.query("update agents set paused = false where principal_id = $1", [s.y]);
    expect(await endDeferred({ db, config: app.deps.config }, s.errand.id)).toBeNull();
    expect(await stateOf(s.errand.id)).toEqual(["open", null, null, null]);
    expect(await marked(s.errand.id)).toBe(false);
    expect(await linesOf(s.errand.id)).toEqual([]);
  });

  test("a crash between the two commits: the sweep ends it", async () => {
    const [a, b] = await people("ds");
    const s = await answerDue(a, b);
    await pauseOnly(s.y, s.s!);
    expect(await stateOf(s.errand.id)).toEqual(["open", null, null, null]);
    await app.errandsSweep.run();
    await app.deps.errands.idle();
    expect(await stateOf(s.errand.id)).toEqual(["ended", "unavailable", "paused", "target"]);
    expect(await marked(s.errand.id)).toBe(false);
    expect(await linesOf(s.errand.id)).toEqual(["unavailable_other"]);
  });

  test("access taken away (B removes X from Y's contacts): ended declined as the other side's act, after commit", async () => {
    const [a, b] = await people("dt");
    const s = await answerDue(a, b);
    expect((await api(app, b, "DELETE", `/api/agent-contacts/${s.y}/${s.x}`)).status).toBe(200);
    await app.deps.errands.idle();
    expect(await stateOf(s.errand.id)).toEqual(["ended", "declined", null, "target"]);
    expect(await marked(s.errand.id)).toBe(false);
  });

  test("the social switch's cleanup at a claim: the errand is halted there and ended unavailable (switch) by endDeferred under that configuration", async () => {
    const [a, b] = await people("du");
    const s = await answerDue(a, b);
    const off: Config = { ...app.deps.config, social: { ...app.deps.config.social, enabled: false } };
    const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok" };
    const { db: pool, blobs, conversations, reads } = app.deps;
    const log = { info: () => {}, warn: () => {}, error: () => {} };
    const port: DbAgentPort = createAgentPort({ db: pool, config: off, blobs, realtime: app.realtime, conversations, reads, log, errands, built: LIFTED });
    expect(await port.claimNext()).toBeNull();
    expect(await stateOf(s.errand.id)).toEqual(["open", null, null, null]);
    expect(await marked(s.errand.id)).toBe(true);
    expect(await runsOf(s.errand.id)).toEqual([["cancelled", "errand_ended"]]);
    expect(await endDeferred({ db, config: off }, s.errand.id)).not.toBeNull();
    expect(await stateOf(s.errand.id)).toEqual(["ended", "unavailable", "switch", null]);
  });

  test("an errand not yet opened has no S to take: ended in the pause's own transaction, as before — no mark", async () => {
    const [a] = await people("dv");
    const s = await seedErrand(app, { a, state: "holding" });
    // (A pause ends an errand whose turn waits on the paused Agent: X's opening is owed.)
    await setOwed(db, s.errand.id, "initiator", "opening");
    await pauseOnly(s.x, s.own);
    expect((await stateOf(s.errand.id)).slice(0, 3)).toEqual(["ended", "unavailable", "paused"]);
    expect(await marked(s.errand.id)).toBe(false);
  });
});
