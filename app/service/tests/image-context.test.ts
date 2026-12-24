import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { REAL_REPLIES } from "../src/agents/replay.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { SEND_FILE } from "../src/agents/tools/send-file-words.ts";
import { PROTOCOLS, type Protocol } from "../src/config.ts";
import { createSlots } from "../src/slots.ts";
import { createModelGateway, type ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { plainPng } from "./helpers/images.ts";
import { answerCanned, protocolStub, scriptedGateway, STUB_MODEL, type ProtocolStub } from "./helpers/models.ts";
import { grant } from "./helpers/metering.ts";

/**
 * What the model saw itself do matters as much as the answer it gave. A label spoken by the assistant taught the next
 * turn to type the label and skip the drawing. Watch both sides of the gateway, including a provider that refuses a
 * tool id from an earlier reply. None of these assertions needs to print a request or the words of a reply.
 */
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(32, 32) }) };
const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10", IMAGES: JSON.stringify(IMAGES) }, models: gateway, agentWorker: false, tools: true, imageEngine: engine });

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
const resultsOf = (call: ModelCall, name: string) =>
  call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" && p.name === name ? [p.output as Record<string, unknown>] : [])));
const drawingsOf = (call: ModelCall) =>
  call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" && p.name === GENERATE_IMAGE ? [p.input] : [])));
const recordsOf = (call: ModelCall) =>
  partsOf(call).filter((p) => p.role === "user" && p.text?.includes("系统记录")).map((p) => p.text!).join("\n");

/**
 * Compare the arguments as bytes, including escapes and order. A successful protocol round trip would also work with
 * an invented input. That was enough to teach a real model to ask for a picture of the stand-in sentence itself.
 */
function argumentsOf(protocol: Protocol, body: any): string[] {
  switch (protocol) {
    case "openai_chat":
      return body.messages.flatMap((m: any) => (m.tool_calls ?? []).map((c: any) => c.function.arguments));
    case "openai_responses":
      return body.input.filter((c: any) => c.type === "function_call").map((c: any) => c.arguments);
    case "anthropic":
      return body.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === "tool_use").map((p: any) => JSON.stringify(p.input)) : []);
    case "gemini":
      return body.contents.flatMap((m: any) => m.parts.flatMap((p: any) => p.functionCall ? [JSON.stringify(p.functionCall.args)] : []));
  }
}

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});

const real = createModelGateway({ calls: createSlots(8), allowInsecureLocal: true });
async function wire(later: ModelCall, protocol: Protocol, how: "native" | "refused" | "plain") {
  stub.reset();
  if (how === "refused") {
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unknown tool id" } }));
    });
  }
  // (The recorded call is a site model's, whose key goes only to that model's origin (gateway `keyBound`): sent to the stub, the key is the stub's.)
  const at = { ...later, protocol, baseUrl: stub.baseUrl, keyOrigins: [new URL(stub.baseUrl).origin], apiKey: "sk-stub", model: STUB_MODEL, signal: AbortSignal.timeout(10_000) };
  for await (const _ of real.stream(how === "plain" ? { ...at, tools: [] } : at)) void _;
  expect(stub.requests.length).toBe(how === "refused" ? 2 : 1);
  const body = stub.requests.at(-1)!.body as Record<string, Array<{ role?: string }>>;
  const turns = body.messages ?? body.input ?? body.contents!;
  const items = turns.map((t) => JSON.stringify(t));
  return {
    inputs: argumentsOf(protocol, body),
    spoken: turns.filter((t) => t.role === "assistant" || t.role === "model").map((t) => JSON.stringify(t)).join(""),
    results: items.filter((t) => /"role":"tool"|"function_call_output"|"tool_result"|"functionResponse"/.test(t)),
    calls: items.filter((t) => /"tool_calls"|"function_call"|"tool_use"|"functionCall"/.test(t)),
    all: items.join(""),
  };
}

describe("pictures and written files in the protocol's own turns", () => {
  it("keeps the paired calls in order when the same round also wrote a file and refused a lookup", async () => {
    const owner = await signUp(app, "ic_mixed");
    await grant(db, owner.id, 100_000_000n);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const conv = agent.conversationId as string;
    await say(owner, conv, "画张图，附上说明");
    const input = { prompt: "morning" };
    gateway.callTools([
      { name: GENERATE_IMAGE, input },
      { name: SEND_FILE, input: { name: "brief.txt", content: "abcde" } },
      { name: "search_messages", input: { query: "x" } },
      { name: "current_time", input: {} },
    ]).reply("好了。");
    await app.agentWorker.runOnce();
    await say(owner, conv, "刚才做了什么？");
    gateway.reply("画了图，写了说明。");
    await app.agentWorker.runOnce();
    const later = gateway.calls.at(-1)!;
    const records = recordsOf(later);
    expect(records.includes("brief.txt") && records.includes("〔f2〕") && records.includes("search_messages")).toBe(true);
    const at = later.messages.findIndex((m) => m.parts.some((p) => p.type === "tool-call"));
    const calls = later.messages[at]!.parts.flatMap((p) => p.type === "tool-call" ? [p] : []);
    const results = later.messages[at + 1]!.parts.flatMap((p) => p.type === "tool-result" ? [p] : []);
    expect(calls.map((p) => p.name)).toEqual([GENERATE_IMAGE, "current_time"]);
    expect(results.map((p) => p.id)).toEqual(calls.map((p) => p.id));
    for (const protocol of PROTOCOLS) {
      const sent = await wire(later, protocol, "native");
      expect(JSON.stringify(sent.inputs) === JSON.stringify([JSON.stringify(input), "{}"])).toBe(true);
      expect(sent.all.includes("brief.txt") && !sent.spoken.includes("brief.txt") && !/abcde|内容不在这里|query/.test(sent.all)).toBe(true);
      expect(sent.results.join("").includes("〔f1〕")).toBe(true);
    }
    // The post still names the written file after its attachment goes. A number then would be
    // an invitation to read a file this request cannot read. The drawing is still available.
    expect((await db.query(
      "delete from attachments where not inline and message_id in (select id from messages where conversation_id = $1)",
      [conv],
    )).rowCount).toBe(1);
    await say(owner, conv, "再看看");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    const after = gateway.calls.at(-1)!;
    expect(resultsOf(after, GENERATE_IMAGE)[0]?.picture === "〔f1〕").toBe(true);
    expect(recordsOf(after).includes("brief.txt") && !recordsOf(after).includes("〔f2〕")).toBe(true);
  });

  for (const protocol of PROTOCOLS) {
    it(`${protocol} shows just the drawing as a call, keeps the facts when replay is refused and forgets the number of a removed drawing`, async () => {
      const owner = await signUp(app, "ic_wire");
      await grant(db, owner.id, 100_000_000n);
      const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
      const conv = agent.conversationId as string;
      await say(owner, conv, "画一张");
      const prompt = "draw-private-水彩\n" + "山间的雨".repeat(40);
      gateway.callTools([{ name: GENERATE_IMAGE, input: { prompt } }]).reply("第一回");
      await app.agentWorker.runOnce();
      await say(owner, conv, "写两份");
      gateway.callTools(["a.txt", "b.txt"].map((name) => ({ name: SEND_FILE, input: { name, content: "unrecorded-content" } }))).reply("第二回");
      await app.agentWorker.runOnce();
      const later = async () => {
        await say(owner, conv, "接着呢");
        gateway.reply("好");
        await app.agentWorker.runOnce();
        return gateway.calls.at(-1)!;
      };
      const first = await later();
      const { rows } = await db.query<{ calls: Array<{ input: unknown }> }>(
        "select body -> 'toolCalls' as calls from messages where conversation_id = $1 and body ? 'toolCalls' order by seq",
        [conv],
      );
      const stored = rows.flatMap((row) => row.calls.flatMap((c) => c.input === undefined ? [] : [JSON.stringify(c.input)]));
      expect(stored.length === 1 && stored[0] === JSON.stringify({ prompt })).toBe(true);
      const records = recordsOf(first);
      expect(["a.txt", "b.txt", "〔f2〕", "〔f3〕"].every((word) => records.includes(word))).toBe(true);
      for (const how of ["native", "refused", "plain"] as const) {
        const w = await wire(first, protocol, how);
        expect(/\[图片|\[你发的文件|unrecorded-/.test(w.all)).toBe(false);
        expect(w.spoken.includes("第一回") && w.spoken.includes("第二回") && !w.spoken.includes("〔f")).toBe(true);
        for (const ref of ["〔f1〕", "〔f2〕", "〔f3〕"]) expect(w.all.includes(ref)).toBe(true);
        if (how === "native") {
          expect(w.inputs.length === stored.length && w.inputs.every((input, i) => Buffer.from(input).equals(Buffer.from(stored[i]!)))).toBe(true);
          expect(w.calls.join("").split(GENERATE_IMAGE).length).toBe(2);
          expect(w.calls.join("").includes(SEND_FILE) || w.all.includes("内容不在这里")).toBe(false);
          expect(w.results.some((r) => r.includes("〔f1〕") && r.includes("画一张"))).toBe(true);
          for (const ref of ["〔f2〕", "〔f3〕"]) expect(w.results.some((r) => r.includes(ref))).toBe(false);
        } else {
          expect(w.calls.length + w.results.length).toBe(0);
          expect(w.all.includes("系统记录") && w.all.includes("画一张") && !w.all.includes("draw-private-")).toBe(true);
        }
      }
      const again = await later();
      expect(JSON.stringify(again.messages.slice(0, first.messages.length)) === JSON.stringify(first.messages)).toBe(true);
      // The foreign key on the drawing is set null. The message can still hold the old inline descriptor.
      expect((await db.query("delete from attachments where id in (select attachment_id from image_generations where conversation_id = $1)", [conv])).rowCount).toBe(1);
      const gone = await wire(await later(), protocol, "native");
      expect(gone.calls.some((t) => t.includes(GENERATE_IMAGE))).toBe(false);
      expect(gone.all.includes("图片已不可用") && !gone.all.includes("draw-private-")).toBe(true);
      expect(gone.all.includes("第一回") && !gone.all.includes("[图片") && !gone.all.includes("〔f3〕")).toBe(true);
    });
  }
});

describe("the Agent's earlier picture in a later turn", () => {
  it("does not teach the next reply a label an older model already copied and leaves the stored words alone", async () => {
    const owner = await signUp(app, "ic_past");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const conv = agent.conversationId as string;
    await say(owner, conv, "再来一张");
    gateway.reply("先前的话");
    await app.agentWorker.runOnce();
    const copied = "[图片：按主人的话「再来一张」画的]\n[你发的文件：旧.txt]\n先前的话";
    await db.query("update messages set body = jsonb_set(body, '{text}', to_jsonb($3::text)) where conversation_id = $1 and sender_id = $2", [conv, agent.id, copied]);
    await say(owner, conv, "再说说");
    gateway.reply("好");
    await app.agentWorker.runOnce();
    const mine = partsOf(gateway.calls.at(-1)!).filter((p) => p.role === "assistant");
    expect(mine.length === 1 && mine[0]?.text === "先前的话").toBe(true);
    const read = await api(app, owner, "GET", `/api/conversations/${conv}/messages`);
    expect(read.json.messages.some((m: { text?: string }) => m.text === copied)).toBe(true);
  });

  for (const model of ["fast", "thinker"] as const) {
    it(`returns through the tool with a number and the owner's words, never an image — on a model ${model === "thinker" ? "that sees pictures" : "without vision"}`, async () => {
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
      expect(parts.some((p) => p.type === "image")).toBe(false);
      const mine = parts.filter((p) => p.role === "assistant" && p.type === "text").map((p) => p.text ?? "");
      expect(mine.length === 1 && !mine[0]!.includes("[图片")).toBe(true);
      const results = resultsOf(later, GENERATE_IMAGE);
      expect(results.length === 1 && results[0]!.picture === "〔f1〕" && results[0]!.subject === "画一只淋雨的橘猫，要水彩的").toBe(true);
      expect(recordsOf(later) === "").toBe(true);
      // The description appears once, in the call alone.
      const all = JSON.stringify(later.messages) + later.system;
      expect(all.includes("[图片]") || all.includes("图片.webp")).toBe(false);
      expect(all.split("SECRET-PROMPT").length === 2 && JSON.stringify(drawingsOf(later)).includes("SECRET-PROMPT")).toBe(true);
    });
  }

  it("in a group, a member who joined after the owner's message gets the number without the owner's words or a label in the Agent's voice", async () => {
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
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ? 'toolCalls'", [g])).rowCount).toBe(0);
    expect(await holding(db, "an orange cat", "select body as words from messages where conversation_id = $1", [g])).toBe(0);
    expect(drawingsOf(call).length === 0 && recordsOf(call).includes("〔f1〕")).toBe(true);
    expect(all.includes("小橘子") || all.includes("an orange cat")).toBe(false);
    expect(all.includes("〔f1〕") && !all.includes("[图片")).toBe(true);
    expect(partsOf(call).some((p) => p.role === "assistant" && p.text?.includes("〔f1〕"))).toBe(false);
  });

  it("a finished reply with only a picture returns its call without an empty assistant turn, and losing the trace leaves only the record", async () => {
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
    const later = gateway.calls.at(-1)!;
    expect(drawingsOf(later).length).toBe(1);
    expect(resultsOf(later, GENERATE_IMAGE)[0]?.picture === "〔f1〕").toBe(true);
    expect(later.messages.every((m) => m.parts.length > 0)).toBe(true);
    expect(partsOf(later).some((p) => p.role === "assistant" && p.type === "text")).toBe(false);
    // The same post before descriptions were kept. Nothing can infer its prompt from the owner's words.
    expect((await db.query("update messages set body = body - 'toolCalls' where conversation_id = $1 and body ? 'toolCalls'", [conv])).rowCount).toBe(1);
    await say(owner, conv, "再说说");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    const old = gateway.calls.at(-1)!;
    expect(drawingsOf(old).length + resultsOf(old, GENERATE_IMAGE).length).toBe(0);
    expect(recordsOf(old).includes("〔f1〕") && recordsOf(old).includes("画一只猫") && !JSON.stringify(old.messages).includes("a cat")).toBe(true);
  });

  it("shows the newest drawings with their exact calls and keeps the older one's number on the input side", async () => {
    const owner = await signUp(app, "ic_recent");
    await grant(db, owner.id, 100_000_000n);
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
    const conv = agent.conversationId as string;
    const inputs = Array.from({ length: REAL_REPLIES + 1 }, (_, i) => ({ prompt: `draw-number-${i}` }));
    for (const input of inputs) {
      await say(owner, conv, "再画一张");
      gateway.callTools([{ name: GENERATE_IMAGE, input }]).reply("好了。");
      await app.agentWorker.runOnce();
    }
    await say(owner, conv, "接着说");
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    const later = gateway.calls.at(-1)!;
    expect(JSON.stringify(drawingsOf(later)) === JSON.stringify(inputs.slice(1))).toBe(true);
    expect(JSON.stringify(later.messages).includes(inputs[0]!.prompt)).toBe(false);
    expect(recordsOf(later).includes("〔f1〕") && !recordsOf(later).includes("〔f2〕")).toBe(true);
    expect(resultsOf(later, GENERATE_IMAGE).map((r) => r.picture)).toEqual(["〔f2〕", "〔f3〕"]);
  });
});
