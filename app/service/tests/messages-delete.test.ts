import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { GENERATE_IMAGE, PROMPT_MAX } from "../src/agents/tools/image.ts";
import { onMessages } from "../src/conversations/events.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { connect } from "./helpers/ws.ts";

/**
 * Drawing descriptions are private even from the person who asked for the picture. Follow one through a real post and a
 * later read. Count matches only: neither a failing assertion nor the worker's log should print the words we are looking for.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const gateway = scriptedGateway();
const lines: string[] = [];
const sent: string[] = [];
const { app, db } = useApp({
  env: { ...SITE_ENV, IMAGES: JSON.stringify(IMAGES) },
  models: gateway,
  agentWorker: false,
  tools: true,
  imageEngine: {
    model: "gpt-image-2.6-sunburst",
    async generate(prompt) {
      sent.push(prompt);
      return { kind: "made", bytes: await plainPng(32, 32) };
    },
  },
  logStream: { write: (line) => void lines.push(line) },
});

describe("what lives only as long as the drawing's reply", () => {
  it("keeps the checked description through a topic reset and attachment deletion and loses it with the reply", async () => {
    const owner = await signUp(app, "md_picture");
    await grant(db, owner.id, 100_000_000n);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const conv = agent.conversationId as string;
    const say = async (text: string, clientTxn: string) => {
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn })).status).toBe(201);
    };
    const mark = "trace-private-";
    const privatePart = (value: unknown) => {
      const json = JSON.stringify(value);
      return json.includes(mark) || json.includes('"toolCalls"');
    };
    // Subscribe twice as the hub and the notifier do. A clean rendering on the phone would say nothing about
    // what either listener had already received. Wait for the actual reply on both of the owner's sockets too.
    const sockets = [await connect(app, owner), await connect(app, owner)];
    const counts = [0, 0];
    let leaks = 0;
    const off = counts.map((_, i) => onMessages(app, (messages) => {
      if (privatePart(messages)) leaks++;
      if (messages.some((m) => m.conversationId === conv && m.senderId === agent.id && m.body.attachment)) counts[i]!++;
    }));
    const prompt = mark.padEnd(PROMPT_MAX, "雨");
    const locked = "春天樱花盛开的时候去散步";
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [owner.id, locked]);
    await say("画雨", "md1");
    // The first call never gets past the guard. The third gets the second one's success without even passing the guard.
    // A worker keeping the model's input on every successful result would store the locked words here.
    const draw = (prompt: string) => ({ name: GENERATE_IMAGE, input: { prompt } });
    gateway.callTools([draw(locked)]).callTools([draw(`  ${prompt}\n`), draw(locked)]).reply("好了。");
    await app.agentWorker.runOnce();
    expect(sent.length === 1 && sent[0] === prompt).toBe(true);
    const saved = await db.query<{ id: string; seq: string; calls: unknown }>(
      "select id::text, seq, body -> 'toolCalls' as calls from messages where conversation_id = $1 and sender_id = $2 and body ? 'attachment'",
      [conv, agent.id],
    );
    expect(saved.rowCount).toBe(1);
    const { id, calls } = saved.rows[0]!;
    for (const unsubscribe of off) unsubscribe();
    expect(counts).toEqual([1, 1]);
    for (const socket of sockets) {
      const seen = await socket.waitFor((e) => e.type === "message" && e.message.conversationId === conv && e.message.seq === Number(saved.rows[0]!.seq)).catch(() => -1);
      socket.close();
      expect(seen).toBeGreaterThanOrEqual(0);
      expect(privatePart(socket.events)).toBe(false);
    }
    expect.soft(leaks).toBe(0);
    expect(isDeepStrictEqual(calls, [{ name: GENERATE_IMAGE, input: { prompt }, bindings: {}, round: 2, outcome: "ok" }])).toBe(true);
    await say("再看看", "md2");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    expect(gateway.pending()).toBe(0);
    expect(privatePart(gateway.calls.at(-1)!.messages)).toBe(true);
    for (const path of [`/api/conversations/${conv}/messages`, `/api/conversations/${conv}/run`, "/api/sync", "/api/agents", `/api/agents/${agent.id}`]) {
      const read = await api(app, owner, "GET", path);
      expect(read.status).toBe(200);
      expect(privatePart(read.json)).toBe(false);
    }
    expect(lines.some((line) => line.includes(mark) || line.includes(locked))).toBe(false);
    const copies = async () => (await db.query(
      `select 1 from messages where conversation_id = $1 and body::text like $2
       union all select 1 from agent_runs r where conversation_id = $1 and to_jsonb(r)::text like $2
       union all select 1 from image_generations g where conversation_id = $1 and to_jsonb(g)::text like $2`,
      [conv, `%${mark}%`],
    )).rowCount;
    expect(await copies()).toBe(1);
    // Start again while the picture is still readable. If the file had gone first, a missing call in
    // the new topic would prove nothing about the cutoff. Neither action should edit the old reply.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);
    await say("继续", "md3");
    gateway.reply("好。");
    const before = gateway.calls.length;
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(before + 1);
    expect(privatePart(gateway.calls.at(-1)!.messages)).toBe(false);
    const intact = async () => isDeepStrictEqual((await db.query("select body -> 'toolCalls' as calls from messages where id = $1", [id])).rows[0]?.calls, calls);
    expect(await intact()).toBe(true);
    // attachments.message_id restricts deletion. Removing the picture alone leaves the trace on the reply until it too goes.
    expect((await db.query("delete from attachments where message_id = $1", [id])).rowCount).toBe(1);
    expect(await intact()).toBe(true);
    expect(await copies()).toBe(1);
    expect((await db.query("delete from messages where id = $1", [id])).rowCount).toBe(1);
    expect(await copies()).toBe(0);
  });

  it("keeps the trace out of the worker's log calls, the read routes, diagnostics and the summary writer", () => {
    const source = (file: string) => readFileSync(new URL(`../src/${file}.ts`, import.meta.url), "utf8");
    const logs = source("agents/runtime/worker").match(/\blog\.(?:debug|info|warn|error|fatal|trace)\([\s\S]*?\);/g) ?? [];
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.some((call) => /\b(?:input|prompt|images|trace|traces|toolCalls|roundTrace|reply|outcome|messages|steps)\b/.test(call.replace(/"[^"]*"/g, "")))).toBe(false);
    for (const file of ["messages/routes", "messages/read", "agents/routes", "agents/diagnostics", "agents/summary/store"]) {
      expect(/\b(?:toolCalls|tool_calls|storedToolCalls|toolCallsOf)\b|\.prompt\b(?!\.ts)/.test(source(file))).toBe(false);
    }
  });
});
