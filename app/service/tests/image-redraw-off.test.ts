import { describe, expect, it } from "vitest";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * 重新生成 while the site does not draw (no image engine — `IMAGES` off or not set up: `Deps.pictures` null, so no reply is offered the
 * tool): refused before any reply is queued (agents/runs.ts `redrawPicture`, the port's `drawRefusal`). The failed card, from when the
 * site drew, is made by hand: the reply's note and the message it drew for, as the tool writes them.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });

describe("重新生成 while the site does not draw", () => {
  it("is refused before any reply is queued (`pictures_off`)", async () => {
    const owner = await signUp(app, "rdo_owner");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。" });
    const conv = agent.conversationId as string;
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "画一只猫", clientTxn: "rdo1" });
    const asked = sent.json.message.seq as number;
    gateway.reply("这张图创作失败。");
    await app.agentWorker.runOnce();
    const reply = (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.find((m: { senderId: string }) => m.senderId === agent.id);
    await db.query("update messages set body = body || $3::jsonb where conversation_id = $1 and seq = $2", [conv, reply.seq, JSON.stringify({ pictureNote: { status: "not_made" }, pictureFor: asked })]);
    const runs = async () => (await db.query<{ n: number }>("select count(*)::int as n from agent_runs where conversation_id = $1", [conv])).rows[0]!.n;
    const before = await runs();
    const res = await api(app, owner, "POST", `/api/conversations/${conv}/pictures/redraw`, { seq: reply.seq });
    expect([res.status, res.json.error]).toEqual([409, "pictures_off"]);
    expect(await runs()).toBe(before);
  });
});
