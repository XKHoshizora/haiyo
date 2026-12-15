import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { GENERATE_IMAGE, PROMPT_MAX } from "../src/agents/tools/image.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { grant } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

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
  it("keeps only the description sent, through a vault refusal and a repeat, and loses it with the message", async () => {
    const owner = await signUp(app, "md_picture");
    await grant(db, owner.id, 100_000_000n);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const conv = agent.conversationId as string;
    const say = async (text: string, clientTxn: string) => {
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn })).status).toBe(201);
    };
    const mark = "trace-private-";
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
    const saved = await db.query<{ id: string; calls: unknown }>(
      "select id::text, body -> 'toolCalls' as calls from messages where conversation_id = $1 and sender_id = $2 and body ? 'attachment'",
      [conv, agent.id],
    );
    expect(saved.rowCount).toBe(1);
    const { id, calls } = saved.rows[0]!;
    expect(isDeepStrictEqual(calls, [{ name: GENERATE_IMAGE, input: { prompt }, round: 2, outcome: "ok" }])).toBe(true);
    await say("再看看", "md2");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    expect(gateway.pending()).toBe(0);
    for (const path of [`/api/conversations/${conv}/messages`, `/api/conversations/${conv}/run`, "/api/agents", `/api/agents/${agent.id}`]) {
      const read = await api(app, owner, "GET", path);
      expect(read.status).toBe(200);
      expect(JSON.stringify(read.json).includes(mark)).toBe(false);
    }
    expect(lines.some((line) => line.includes(mark) || line.includes(locked))).toBe(false);
    const copies = async () => (await db.query(
      `select 1 from messages where conversation_id = $1 and body::text like $2
       union all select 1 from agent_runs r where conversation_id = $1 and to_jsonb(r)::text like $2
       union all select 1 from image_generations g where conversation_id = $1 and to_jsonb(g)::text like $2`,
      [conv, `%${mark}%`],
    )).rowCount;
    expect(await copies()).toBe(1);
    // attachments.message_id restricts deletion. Removing the picture alone leaves the trace on the reply until it too goes.
    expect((await db.query("delete from attachments where message_id = $1", [id])).rowCount).toBe(1);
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
