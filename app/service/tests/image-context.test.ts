import { afterEach, describe, expect, it } from "vitest";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { grant } from "./helpers/metering.ts";

/**
 * Pictures in chat, T5 — the context label (design 2026-12-07 §11): in a later turn the Agent's own earlier picture is TEXT in its
 * history, never image content — a label with the run's file number and the owner's own words it was drawn for (the record's
 * `subject`), no stored prompt and no captioning call. Never 「[图片]」 alone.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(32, 32) }) };
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, IMAGES: JSON.stringify(IMAGES) }, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ic${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};
/** Every part of every message a call was sent, flattened. */
const partsOf = (call: ModelCall) => call.messages.flatMap((m) => m.parts.map((p) => ({ role: m.role, ...(p as { type: string; text?: string }) })));

describe("the Agent's earlier picture in a later turn", () => {
  for (const model of ["fast", "thinker"] as const) {
    it(`is a text label with a number and the owner's words, never an image — on a model ${model === "thinker" ? "that sees pictures" : "without vision"}`, async () => {
      const owner = await signUp(app, `ic_${model}`);
      await grant(db, owner.id, 100_000_000n);
      const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: model }, persona: "简短地回答。" });
      const conv = agent.conversationId as string;
      await say(owner, conv, "画一只淋雨的橘猫，要水彩的");
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "a wet orange cat, watercolour, SECRET-PROMPT" } }]);
      gateway.reply("画好了。");
      await app.agentWorker.runOnce();
      await say(owner, conv, "它是什么颜色的？");
      gateway.reply("橘色的。");
      await app.agentWorker.runOnce();

      const later = gateway.calls.at(-1)!;
      const parts = partsOf(later);
      // No image content anywhere in the later call.
      expect(parts.filter((p) => p.type !== "text")).toEqual([]);
      const mine = parts.filter((p) => p.role === "assistant").map((p) => p.text ?? "");
      const label = mine.join("\n").match(/\[图片[^\]]*\]/)?.[0];
      expect(label).toMatch(/^\[图片 〔f\d+〕：按主人的话「画一只淋雨的橘猫，要水彩的」画的\]$/);
      expect(mine.join("\n")).toContain("画好了。");
      // Never the bare label, never the file's name, never the description that was sent to the vendor.
      const all = JSON.stringify(later.messages) + later.system;
      expect(all).not.toContain("[图片]");
      expect(all).not.toContain("图片.webp");
      expect(all).not.toContain("SECRET-PROMPT");
    });
  }

  it("in a group, a member who joined after the owner's message reads the label WITHOUT that message's words: its file number alone", async () => {
    const owner = await signUp(app, "ic_g_owner");
    const member = await signUp(app, "ic_g_member");
    const late = await signUp(app, "ic_g_late");
    await grant(db, owner.id, 100_000_000n);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。", handle: "drawer" });
    const g = await group(app, owner, "画画组", [member, await signUp(app, "ic_g_third")]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    await say(owner, g, "@drawer 画我家的猫咪小橘子");
    const trigger = Number((await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [g, owner.id])).rows[0]!.seq);
    // (Someone speaks before the reply: the late member's history then starts with a person's turn, as a model call must.)
    await say(member, g, "好期待");
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "an orange cat" } }]);
    gateway.reply("画好了。");
    await app.agentWorker.runOnce();
    const reply = (await db.query<{ seq: string; run: string }>("select m.seq::text as seq, m.client_txn as run from messages m where m.conversation_id = $1 and m.sender_id = $2 and m.body ? 'attachment'", [g, agent.id])).rows[0]!;
    // The late member's history starts after the owner's message, before the reply; and the reply's run answers a later call too (as when
    // an Agent's relay is folded into the owner's queued run): its reply is in the late member's history, the owner's message is not.
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', $3)", [g, late.id, trigger]);
    await db.query("update agent_runs set covers_seq = $2 where id = $1", [reply.run, Number(reply.seq)]);
    await say(late, g, "@drawer 你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    const call = gateway.calls.at(-1)!;
    const all = JSON.stringify(call.messages);
    expect(all).not.toContain("小橘子");
    expect(all).toMatch(/\[图片 〔f\d+〕：你画的一张图\]/);
  });

  it("a picture alone (no words) is still a turn of the Agent's: its label", async () => {
    const owner = await signUp(app, "ic_alone");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
    const conv = agent.conversationId as string;
    await say(owner, conv, "画一只猫");
    gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt: "a cat" } }]);
    gateway.empty();
    await app.agentWorker.runOnce();
    await say(owner, conv, "好看");
    gateway.reply("谢谢。");
    await app.agentWorker.runOnce();
    const mine = partsOf(gateway.calls.at(-1)!).filter((p) => p.role === "assistant").map((p) => p.text ?? "");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(/^\[图片 〔f\d+〕：按主人的话「画一只猫」画的\]$/);
  });
});
