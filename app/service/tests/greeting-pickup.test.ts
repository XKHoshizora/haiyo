import { afterAll, describe, expect, it, vi } from "vitest";
import { POLL_MS } from "../src/agents/runtime/worker.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * How long a new Agent's greeting waits before the worker claims it (owner, 2026-12-04: the seconds between 创建 and the Agent's
 * first words). The reply worker polls every `POLL_MS`; a queued run is meant to be woken at the commit that queued it (the route's
 * `agentPort.announce`, as a message's reply is). Here the worker's poll is a fake interval that is never advanced — only the wake-up
 * can claim a run. The model's own time is not this file's.
 */
vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
afterAll(() => {
  vi.useRealTimers();
});

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, greeting: true });
const FAST = { source: "site", id: "fast" } as const;

/** `p`, or a failure after `ms` of real time (setTimeout is not faked here). */
const within = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`not within ${ms} ms`)), ms))]);

describe("a new Agent's greeting is picked up", () => {
  it("at the commit that queued it, never by the poll: its model is called with the poll's interval never run", async () => {
    const owner = await signUp(app, "pick_a");
    const hold = gateway.hang();
    const asked = performance.now();
    const agent = await mustCreateAgent(app, owner, { name: "快来", model: FAST, persona: "简短。" });
    const answered = performance.now();
    await within(hold.reached, POLL_MS);
    const reached = performance.now();
    // From the create's answer to the model's call: the claim and the call's admission, no poll's wait (measured for the report).
    expect(reached - answered).toBeLessThan(POLL_MS);    expect(answered - asked).toBeGreaterThanOrEqual(0);
    hold.release("你好。");
    await app.agentWorker.idle();
    expect((await db.query<{ status: string }>("select status from agent_runs where conversation_id = $1", [agent.conversationId])).rows).toEqual([{ status: "done" }]);
  });

  it("whereas a run queued with no wake-up waits for the poll: claimed only once the interval runs (what the greeting would wait without its announce)", async () => {
    const owner = await signUp(app, "pick_b");
    const agent = await mustCreateAgent(app, owner, { name: "慢来", persona: "简短。" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast' where principal_id = $1", [agent.id]);
    const hold = gateway.hang();
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, caller_id, asker_ids, call_seqs, greets)
       values ('reply', $1, $2, $3, 'queued', 0, 'human', 'own', $3, array[$3::uuid], '{}', true)`,
      [agent.conversationId, agent.id, owner.id],
    );
    const early = await Promise.race([hold.reached.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 300))]);
    expect(early).toBe(false);
    vi.advanceTimersByTime(POLL_MS);
    await within(hold.reached, POLL_MS);
    hold.release("你好。");
    await app.agentWorker.idle();
  });
});
