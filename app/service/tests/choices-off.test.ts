import { expect, it } from "vitest";
import { createToolbox } from "../src/agents/tools/index.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });

it("the ordinary deployment offers no choices, writes only words and keeps the old floor", async () => {
  const box = createToolbox({ ...app.deps, log: app.log });
  const ticket = { id: "run", agentId: "agent", ownerId: "owner", conversationId: "room" };
  expect(box.offer(ticket, { place: "own", choices: true }).tools.some(t => t.name === "offer_choices")).toBe(false);
  expect(box.offer(ticket, { place: "group", choices: true, poll: true }).tools.some(t => t.name === "start_poll")).toBe(false);
  const owner = await signUp(app, "plain");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const base = "/api/conversations/" + agent.conversationId + "/messages";
  await api(app, owner, "POST", base, { text: "问", clientTxn: "plain" });
  gateway.reply("答");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls[0]?.tools?.some(t => t.name === "offer_choices")).not.toBe(true);
  expect((await db.query("select body from messages where sender_id = $1 and kind = 'text'", [agent.id])).rows).toEqual([{ body: { text: "答" } }]);
  expect((await api(app, owner, "GET", "/api/site")).json.minWebBuild ?? 2).toBe(2);
  expect((await api(app, owner, "POST", base + "/2/card", { option: 0, clientTxn: "tap" })).status).toBe(404);
  expect((await db.query("select 1 from message_cards")).rowCount).toBe(0);
});
