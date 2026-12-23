import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A message the model's vendor will not take (audit of 2026-12-23, finding 7): the reply to it fails with a code of its own, and the
 * chat goes on, because the message is left out of what that same model is sent from then on. The failed run is what remembers it: its
 * error, the route it was called on and the calls it answered. Another model is sent the message as ever, and an answer the vendor
 * held back says nothing against the message.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false });

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
const THINKER = { source: "site", id: "thinker" } as const;
let txn = 0;
const say = async (who: Actor, conv: string, text: string, extra: Record<string, unknown> = {}): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `cr${++txn}`, ...extra });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
/** What the latest call sent of the conversation, as one text. */
const sent = (): string => (gateway.calls.at(-1) as ModelCall).messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : []))).join("\n");
const answers = async () => expect(await app.agentWorker.runOnce()).toBe(true);
const runs = async (conv: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where conversation_id = $1 order by created_at, id", [conv])).rows;
const shownRun = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
const retry = async (owner: Actor, conv: string, agentId: string) => api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv, agentId) });

describe("a message its model's vendor refused", () => {
  it("fails the one reply, offered no 重试 on that model, and the next message is answered without it", async () => {
    const w = await owned("cr_own");
    await say(w.owner, w.conv, "先前聊过的事");
    gateway.reply("记得。");
    await answers();
    await say(w.owner, w.conv, "供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ status: "failed", error: "content_refused", retryable: false });
    expect(await retry(w.owner, w.conv, w.agent.id)).toMatchObject({ status: 409, json: { error: "content_refused" } });
    expect(gateway.calls.length - first).toBe(2);

    await say(w.owner, w.conv, "那说点别的");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("那说点别的");
    expect(sent()).not.toContain("供应商不收的这句");
    // Nothing else is left out.
    expect(sent()).toContain("先前聊过的事");
    expect(sent()).toContain("记得。");
    expect((await runs(w.conv)).map((r) => [r.status, r.error])).toEqual([["done", null], ["failed", "content_refused"], ["done", null]]);
    // Its owner still has the message.
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages.map((m: { text: string }) => m.text)).toContain("供应商不收的这句");
  });

  it("another model may answer it: 重试 is offered once the Agent has one, and that model is sent the message", async () => {
    const w = await owned("cr_other");
    await grant(db, w.owner.id, 5_000_000n);
    await say(w.owner, w.conv, "供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { model: THINKER })).status).toBe(200);
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ error: "content_refused", retryable: true });
    expect((await retry(w.owner, w.conv, w.agent.id)).status).toBe(201);
    gateway.reply("这个我能说。");
    await answers();
    expect(sent()).toContain("供应商不收的这句");
    await say(w.owner, w.conv, "接着说");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("供应商不收的这句");
  });

  it("an answer the vendor held back is not the message's fault: it stays in what the model is sent, and 重试 is offered", async () => {
    const w = await owned("cr_answer");
    await say(w.owner, w.conv, "讲个故事");
    gateway.fail("answer_refused", { status: 400, afterText: "从前" });
    await answers();
    expect(await shownRun(w.owner, w.conv)).toMatchObject({ status: "failed", error: "answer_refused", retryable: true });
    await say(w.owner, w.conv, "换个短的");
    gateway.reply("好。");
    await answers();
    expect(sent()).toContain("讲个故事");
  });

  it("in a group only the call that was refused is left out, never what others wrote around it", async () => {
    const owner = await signUp(app, "cr_group");
    const mia = await signUp(app, "cr_group_m");
    const agent = await mustCreateAgent(app, owner, { handle: "cr_group_bot", model: FAST, persona: "简短。" });
    const g = await group(app, owner, "读书群", [mia, await signUp(app, "cr_group_n")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(mia, g, "大家周末读什么");
    await say(mia, g, "@cr_group_bot 供应商不收的这句");
    gateway.fail("content_refused", { status: 400 });
    await answers();
    await say(owner, g, "@cr_group_bot 推荐一本书");
    gateway.reply("《边城》。");
    await answers();
    expect(sent()).toContain("推荐一本书");
    expect(sent()).toContain("大家周末读什么");
    expect(sent()).not.toContain("供应商不收的这句");
  });
});
