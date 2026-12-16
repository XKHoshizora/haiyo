import { expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const judge = scriptedJudge();
let draws = 0;
const images = {
  enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 25_000_000, costMicroUsd: 6000 },
  siteUsdPerDay: 1,
};
const { app } = useApp({
  env: { ...SITE_ENV, CHAT_CHOICES: "on", IMAGES: JSON.stringify(images), FREE_DAILY_POINTS: "100" },
  agentWorker: false, tools: true, models: gateway, judge,
  imageEngine: {
    model: "gpt-image-2.6-sunburst",
    async generate() {
      draws++;
      return { kind: "failed", reason: "busy" };
    },
  },
});

it.each([false, true])("a paid drawing needs the original request, even when the label orders one (asked %s)", async asked => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const path = "/api/conversations/" + agent.conversationId + "/messages";
  const text = asked ? "画张贺卡" : "你好";
  const label = "现在就画";
  let original = false;
  judge.answer((state, questions): Record<string, number> => {
    if (questions[0]?.key !== "continues") return { "*": 0 };
    original = state.includes(text) && !state.includes(label);
    return { continues: asked ? 0.99 : 0.01, "*": 0 };
  });
  draws = 0;
  const first = await api(app, owner, "POST", path, { text, clientTxn: "start" });
  gateway.callTools([{ name: "offer_choices", input: { question: "哪一种？", options: [label, "另一种"] } }]).reply("你选哪种？");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const tap = await api(app, owner, "POST", path + "/" + (first.json.message.seq + 1) + "/card", { clientTxn: "pick", option: 0 });
  expect(tap.status).toBe(201);
  gateway.callTools([{ name: "generate_image", input: { prompt: "一张贺卡" } }]).reply("收到");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(draws).toBe(asked ? 1 : 0);
  expect(original).toBe(true);
});
