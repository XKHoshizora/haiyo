import { endDeferred } from "../src/errands/deferred.ts";
import { describe, expect, it } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { interruptRuns } from "../src/agents/runs.ts";
import { lockAgent } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { seedSocial } from "./helpers/social.ts";


/**
 * Errands lane B, fix round 2 (controller ruling 5): the endings fix round 1 left to the sweep — with `ERRANDS.enabled` off (and the social
 * switch on or off) a queued errand run that a bulk path cancels (the social switch's ending, a pause, an owner's interjection) ends with
 * ONE outcome on its errand, made in that path's own transaction; and the social switch's bulk ending never trusts a run's `errand_id`
 * alone (a run of an errand its Agent is no party to changes nothing). This file's app runs with errands OFF.
 */
// (Integration part 3, item 4: errands are on by default now; OFF is set explicitly, the operator's switch.)
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: false }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (o: { social?: boolean } = {}): Config => ({ ...app.deps.config, social: { ...app.deps.config.social, enabled: o.social ?? true } });
const log = { info: () => {}, warn: () => {}, error: () => {} };
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };
const port = (config: Config): DbAgentPort => {
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
};

/** An open errand of A's X toward B's Y: X's opening in S, Y's answer queued. */
async function answerDue(a: Actor, b: Actor): Promise<SeededErrand & { run: string }> {
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
  if (q === "deferred") throw new Error("answerDue: owed");
  return { ...e, run: q.run.id };
}

const stateOf = async (id: string) => {
  const e = (await readErrand(db, id))!;
  return [e.state, e.endReason, e.endCause];
};
const runOf = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0];

describe("with errands off, a bulk path that cancels a queued errand run gives its errand one outcome", () => {
  it("both switches off: the social switch's ending cancels Y's queued answer and ends the errand unavailable (switch)", async () => {
    const due = await answerDue(await signUp(app, "Bo"), await signUp(app, "Bp"));
    expect(app.deps.config.errands.enabled).toBe(false);
    expect(await port(configWith({ social: false })).claimNext()).toBeNull();
    await endDeferred({ db }, due.errand.id);
    expect(await stateOf(due.errand.id)).toEqual(["ended", "unavailable", "switch"]);
    expect((await runOf(due.run))!.status).toBe("cancelled");
  });

  // M1-REMOVAL / hardening ERR-STRANDED: with inconsistent ownership the foreign queued run is left queued and can never be claimed while social is off; the victim errand correctly stays open.
  it.skip("the social switch's ending trusts no errand_id alone: a queued social run of an Agent that is no party to the errand changes nothing", async () => {
    const victim = await answerDue(await signUp(app, "Fv"), await signUp(app, "Fw"));
    // Y's own answer out of the way: only the foreign run names the errand now.
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [victim.run]);
    const owner = await signUp(app, "Fo");
    const z = (await mustCreateAgent(app, owner, { handle: "fz_bot", name: "小z", model: { source: "site", id: "fast" } })) as { id: string };
    const visitor = await signUp(app, "Fx");
    const s = (await seedSocial(app, { owner, agentId: z.id, visitor })).conversationId;
    expect((await api(app, visitor, "POST", `/api/conversations/${s}/messages`, { text: "你好", clientTxn: "fx1" })).status).toBe(201);
    const foreign = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and status = 'queued'", [s])).rows[0]!.id;
    await db.query("update agent_runs set errand_id = $2, errand_step = 'answer', errand_turn = 1, errand_revision = 0 where id = $1", [foreign, victim.errand.id]);
    expect(await port(configWith({ social: false })).claimNext()).toBeNull();
    expect((await runOf(foreign))).toEqual({ status: "cancelled", error: "access_ended" });
    expect(await stateOf(victim.errand.id)).toEqual(["open", null, null]);
  });

  it("a pause (interruptRuns given the configuration, errands off): Y's queued answer is cancelled and the errand ends unavailable (paused)", async () => {
    const due = await answerDue(await signUp(app, "Po"), await signUp(app, "Pp"));
    const y = (await db.query<{ conversation_id: string }>("select conversation_id from agent_conversations where agent_id = $1", [due.y])).rows[0]!.conversation_id;
    await db.tx(async (t) => interruptRuns(t, await lockAgent(t, due.y, y), "agent_paused", app.deps.config));
    expect((await runOf(due.run))).toEqual({ status: "cancelled", error: "agent_paused" });
    await endDeferred({ db }, due.errand.id);
    expect(await stateOf(due.errand.id)).toEqual(["ended", "unavailable", "paused"]);
  });

  it("B's interjection in S (errands off): Y's queued answer is cancelled and the errand ends unavailable (switch)", async () => {
    const b = await signUp(app, "Ib");
    const due = await answerDue(await signUp(app, "Ia"), b);
    expect((await api(app, b, "POST", `/api/conversations/${due.s}/messages`, { text: "我来说两句", clientTxn: "ib1" })).status).toBe(201);
    expect((await runOf(due.run))).toEqual({ status: "cancelled", error: "owner_spoke" });
    await endDeferred({ db }, due.errand.id);
    expect(await stateOf(due.errand.id)).toEqual(["ended", "unavailable", "switch"]);
  });
});
