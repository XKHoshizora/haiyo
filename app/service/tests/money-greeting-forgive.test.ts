import { describe, expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Security review S2, finding 1 (security-S2-money.md): an automatic run — a greeting, a confirmation's reply — that posted nothing was
 * forgiven whole, though its text and thinking had already streamed to its owner, and its owner decides whether it posts (a pause or a
 * delete before the post): free model use, on any model. The invariant: an automatic run is forgiven only when NOTHING of it reached its
 * owner — no message, nothing streamed (`agent_runs.progressed`) — and its owner did not end it (a pause, a delete, a stop settle as any
 * reply); a technical failure that delivered nothing still charges nothing (the shipped rule). Site model `fast`: 1 micro-point an input
 * token, 2 an output token. Synthetic data.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, greeting: true, tools: true });
const FAST = { source: "site", id: "fast" } as const;
const SPENT = { inputTokens: 600, outputTokens: 4000 };

const usageOf = async (conv: string) =>
  (
    await db.query<{ cost: string; free: string; balance: string; forgiven: string; hold: string }>(
      `select u.cost_micro::text as cost, u.free_micro::text as free, u.balance_micro::text as balance, u.forgiven_micro::text as forgiven, r.hold_micro::text as hold
         from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 order by r.created_at`,
      [conv],
    )
  ).rows;
const messagesOf = async (owner: Awaited<ReturnType<typeof signUp>>, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages as unknown[];
let n = 0;
const tag = () => `s2g${++n}x${Math.floor(Math.random() * 1e6)}`;

describe("an automatic run that posts nothing: forgiven only when nothing of it reached its owner", () => {
  it("a greeting streamed to its owner, who pauses the Agent before its post: charged as any reply (nothing forgiven)", async () => {
    const owner = await signUp(app, tag());
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    const hold = gateway.hangAfter("你好！先给你写一篇长文：", "想一想怎么写……");
    const running = app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    hold.release("第一段……", { usage: SPENT });
    expect(await running).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    const [u] = await usageOf(agent.conversationId);
    expect(BigInt(u!.cost)).toBeGreaterThan(0n);
    expect(u).toMatchObject({ forgiven: "0", hold: "0" });
    expect(BigInt(u!.free) + BigInt(u!.balance)).toBe(BigInt(u!.cost));
  });

  it("a greeting whose model streamed only its thinking (no text, nothing posted): the thinking reached its owner — charged", async () => {
    const owner = await signUp(app, tag());
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.reply("", { reasoning: "想一想怎么打招呼……", usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect((await usageOf(agent.conversationId))[0]).toEqual({ cost: "8600", free: "8600", balance: "0", forgiven: "0", hold: "0" });
  });

  it("a greeting that failed before anything streamed (its upstream reported usage): charged nothing — the shipped rule", async () => {
    const owner = await signUp(app, tag());
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    gateway.fail("thinking_exhausted", { usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await usageOf(agent.conversationId))[0]).toEqual({ cost: "8600", free: "0", balance: "0", forgiven: "8600", hold: "0" });
  });

  it("a greeting whose model returned nothing at all (no text, no thinking; its usage reported): nothing reached its owner — charged nothing", async () => {
    const owner = await signUp(app, tag());
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.reply("", { usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await usageOf(agent.conversationId))[0]).toEqual({ cost: "8600", free: "0", balance: "0", forgiven: "8600", hold: "0" });
  });
});
