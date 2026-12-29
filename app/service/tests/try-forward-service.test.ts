import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

// scripts/try-forward.mjs puts the request of a reply to a forward together itself, out of the service's own functions. What it measures is
// worth something only while that is what the service sends.
const bench = await import(new URL("../scripts/try-forward.mjs", import.meta.url).href);
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true });

it("one's own Agent is sent what the bench sends: a message alone, one with a note, and a record", async () => {
  const [owner, friend] = [await signUp(app, "fwdbench"), await signUp(app, "fwdbench_friend")];
  const agent = await mustCreateAgent(app, owner, { handle: "fwdbench_bot", model: { source: "site", id: "fast" }, persona: "简短。" });
  const { conversationId: chat } = await befriend(app, owner, friend);
  const name = async (id: string, as: string) => db.query("update principals set display_name = $2 where id = $1", [id, as]);
  await name(owner.id, "阿青");
  await name(friend.id, "阿岚");
  await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [owner.id]);
  const lines = [["阿岚", "周六去吗？\n几点？"], ["阿青", "去，九点"], ["阿岚", "好"]];
  const said: Array<{ seq: number; createdAt: string }> = [];
  for (const [who, text] of lines) {
    const sent = await api(app, who === "阿青" ? owner : friend, "POST", `/api/conversations/${chat}/messages`, { text, clientTxn: randomUUID() });
    expect(sent.status).toBe(201);
    said.push(sent.json.message);
  }
  for (const [sample, over] of [
    [{ kind: "question", lines: lines.slice(0, 1) }, {}],
    [{ kind: "question", lines: lines.slice(0, 1), note: "怎么回" }, { note: "怎么回" }],
    [{ kind: "record", lines, note: "帮我总结" }, { merged: true, note: "帮我总结" }],
  ] as const) {
    // Each on a new topic: a request holds this forward and nothing before it.
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/topic`, {})).status).toBeLessThan(300);
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/forwards`, { from: chat, seqs: said.slice(0, sample.lines.length).map((m) => m.seq), clientTxn: randomUUID(), ...over })).status).toBe(201);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // (When a line was said is the bench's own invention.)
    const plain = (messages: unknown) => JSON.stringify(messages).replace(/\d{4}-\d\d-\d\d \d\d:\d\d/g, "TIME");
    expect(plain(bench.turnOf(sample, "forwarded").messages)).toBe(plain(gateway.calls.at(-1)!.messages));
  }
  expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain("阿岚和阿青的聊天记录，共 3 条");
});
