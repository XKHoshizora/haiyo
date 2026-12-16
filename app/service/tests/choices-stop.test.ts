import { expect, it, vi } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, CHAT_CHOICES: "on" }, models: gateway, agentWorker: false, tools: true });

it("a stop during a terminal card call keeps the words once, charges the round and posts no card", async () => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const base = "/api/conversations/" + agent.conversationId;
  const first = await api(app, owner, "POST", base + "/messages", { text: "请选", clientTxn: "ask" });
  const run = await latestRunId(db, agent.conversationId);
  const real = app.agentPort.tool.bind(app.agentPort);
  const tool = vi.spyOn(app.agentPort, "tool").mockImplementation(async (...args) => {
    const result = await real(...args);
    expect((await api(app, owner, "POST", base + "/runs/" + run + "/stop")).status).toBe(200);
    return result;
  });
  const text = "你喜欢哪种？";
  gateway.callTools([{ name: "offer_choices", input: { question: "样式", options: ["甲","乙"] } }],
    { text, usage: { inputTokens: 111, outputTokens: 32 } });
  try {
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(tool).toHaveBeenCalledTimes(1);
  } finally {
    tool.mockRestore();
  }
  const answer = (await api(app, owner, "GET", base + "/messages/" + (first.json.message.seq + 1))).json.message;
  expect(answer?.text === text).toBe(true);
  expect(answer?.stopped).toBe(true);
  expect(answer.card).toBeUndefined();
  expect((await db.query("select body from messages where conversation_id=$1 and seq=$2", [agent.conversationId, first.json.message.seq + 1])).rows[0]!.body).not.toHaveProperty("toolCalls");
  expect(gateway.calls).toHaveLength(1);
  expect((await db.query("select outcome, output_tokens::int as tokens from usage_records where run_id=$1", [run])).rows)
    .toEqual([{ outcome: "stopped", tokens: 32 }]);
});
