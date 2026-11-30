import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import type { EndedRuns } from "../src/agents/group-leave.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import type { Owed, QueuedTurn, Side } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, the adaptation to Step 0's fix rounds: the `RunEnded` seam returns `{queued, ended}`, and the port treats both after
 * commit — the run queued announced (pushed to its owner unless it is in an own conversation; the worker woken either way), and what
 * an ending ended exactly as any other ending's (`announceEnded`): each cancelled run pushed, the running ones stopped, the idle pairs
 * taken — then both handed to `AfterCommit`, the queued run under ITS errand's id.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

type Door = { errandId: string; ended: EndedRuns | null | undefined; queued: QueuedTurn | null | undefined };
let door: Door[] = [];
let pushed: Array<{ id: string; status: string }> = [];
afterEach(() => {
  door = [];
  pushed = [];
  vi.restoreAllMocks();
});
const log = { info: () => {}, warn: () => {}, error: () => {} };
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, afterCommit: (errandId, o) => void door.push({ errandId, ended: o?.ended, queued: o?.queued }) };

function rig(gateway: ScriptedGateway = scriptedGateway(), ask?: ErrandsDeps["ask"]): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway } {
  const config = configWith();
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  vi.spyOn(app.realtime, "pushRun").mockImplementation((_c, run) => void pushed.push({ id: run.id, status: run.status }));
  // With `ask`: the real toolbox, its `ask_agent` answered by that double.
  const deps = ask ? { ...errands, ask } : errands;
  const toolbox = ask ? createToolbox({ db: pool, blobs, searches, config, log: app.log, errands: deps }) : undefined;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: deps, ...(toolbox ? { toolbox } : {}) });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker, gateway };
}

async function queued(errandId: string, side: Side, what: Owed): Promise<string> {
  const q = await db.tx((t) => queueTurn(t, errandId, side, what));
  if (q === "deferred") throw new Error("queued: deferred");
  return q.run.id;
}

/** An open errand of A's X toward Y: X's opening posted in S, Y's answer queued. */
async function answerDue(a: Actor): Promise<SeededErrand & { run: string }> {
  const seeded = await seedErrand(app, { a, state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[seeded.x, seeded.y]]);
  await db.tx(async (t) => {
    await lockConversation(t, seeded.s!);
    await insertMessage(t, seeded.s!, seeded.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${seeded.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [seeded.errand.id]);
  return { ...seeded, run: await queued(seeded.errand.id, "target", "answer") };
}

describe("after a run of an errand ended", () => {
  it("a turn requeued is pushed to its owner and handed to AfterCommit under its errand's id", async () => {
    const { port } = rig();
    const due = await answerDue(await signUp(app, "Rq"));
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [due.run]);
    expect(await port.releaseRun(due.run)).toBe(true);
    const again = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and status = 'queued'", [due.errand.id])).rows[0]!.id;
    expect(pushed).toContainEqual({ id: again, status: "queued" });
    expect(door.map((d) => [d.errandId, d.queued?.run.id ?? null])).toEqual([[due.errand.id, again]]);
  });

  it("an ending at a run's end: the runs it cancelled are pushed, and AfterCommit gets what it ended", async () => {
    const { worker } = rig();
    const due = await answerDue(await signUp(app, "Mq"));
    // X's interim report queued in S beside Y's answer; Y's answer is refused for money → the errand ends, the report run is cancelled.
    const report = await queued(due.errand.id, "initiator", "interim");
    await db.query("update agents set site_model_id = 'thinker' where principal_id = $1", [due.y]);
    expect(await worker.runOnce()).toBe(true);
    expect((await readErrand(db, due.errand.id))!.endCause).toBe("money");
    expect(pushed).toContainEqual({ id: report, status: "cancelled" });
    const ended = door.find((d) => d.errandId === due.errand.id && d.ended);
    expect(ended?.ended?.cancelled.map((c) => c.run.id)).toEqual([report]);
    expect(ended?.ended?.idle).toEqual([{ agentId: due.x, conversationId: due.s }]);
  });

  it("the idle pairs an ending leaves are taken after commit (consumeIdle)", async () => {
    const { port, worker } = rig();
    const due = await answerDue(await signUp(app, "Iq"));
    await queued(due.errand.id, "initiator", "interim");
    await db.query("update agents set site_model_id = 'thinker' where principal_id = $1", [due.y]);
    const taken = vi.spyOn(port, "consumeIdle");
    expect(await worker.runOnce()).toBe(true);
    expect(taken).toHaveBeenCalledWith([{ agentId: due.x, conversationId: due.s }]);
  });

  it("an opening queued in the own conversation at the end of the asking reply is not pushed, and AfterCommit names its errand", async () => {
    const a = await signUp(app, "Oq");
    const seeded = await seedErrand(app, { a });
    // The reply asks (`ask_agent`): the double makes the errand owe its opening, its notes pass done.
    const { worker, gateway } = rig(scriptedGateway(), async () => {
      await db.query("update errands set notes_revision = 0 where id = $1", [seeded.errand.id]);
      await setOwed(db, seeded.errand.id, "initiator", "opening");
      return { state: "started" };
    });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [seeded.x]);
    expect((await api(app, a, "POST", `/api/conversations/${seeded.own}/messages`, { text: "去跟小二说一声", clientTxn: "oq1" })).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]);
    const held = gateway.hang();
    const running = worker.runOnce();
    await held.reached;
    held.release("好的，我去说。");
    expect(await running).toBe(true);
    const opening = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1", [seeded.errand.id])).rows[0]!.id;
    expect(pushed.map((p) => p.id)).not.toContain(opening);
    expect(door.map((d) => [d.errandId, d.queued?.run.id ?? null, d.queued?.errand.own ?? null])).toEqual([[seeded.errand.id, opening, true]]);
  });
});
