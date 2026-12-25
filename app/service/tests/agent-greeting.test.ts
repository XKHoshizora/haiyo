import { afterEach, describe, expect, it } from "vitest";
import { GREETING_LINE, GREETING_TURN, helloLine } from "../src/agents/runtime/prompt.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * A new Agent's first message (principle P2: the Agent never says a canned sentence): with a model, its creation queues an
 * ordinary reply of its owner's own lane that its model makes a greeting of — told so by a fixed line of its system text
 * (`GREETING_LINE` with no persona yet: the set-up's start; `helloLine` with one: a hello in its voice, owner 2026-12-04) and,
 * before its owner has written, shown one turn that says what is so (`GREETING_TURN`). Charged and admitted like any reply.
 * When a hello cannot be made there is simply no Agent message (and no failure is shown); a set-up greeting's failure is shown
 * (the chat then says that any message starts the set-up). Never a fixed line in its place.
 */

const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, greeting: true, tools: true });
const FAST = { source: "site", id: "fast" } as const;

afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const messagesOf = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages;
const runsOf = async (conv: string) =>
  (await db.query<{ status: string; error: string | null; greets: boolean; lane: string }>("select status, error, greets, lane from agent_runs where conversation_id = $1 order by created_at", [conv])).rows;

describe("a new Agent's greeting", () => {
  it("is its model's own reply: queued at creation, the model told to greet, its text the Agent's first message; charged like any reply", async () => {
    const owner = await signUp(app, "greet_a");
    const agent = await mustCreateAgent(app, owner, { name: "小新", model: FAST });
    // Nothing is posted as the Agent at creation: no fixed line.
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect(await runsOf(agent.conversationId)).toEqual([{ status: "queued", error: null, greets: true, lane: "own" }]);

    gateway.reply("你好呀，我是小新。想让我变成什么样的伙伴？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(call.system.endsWith(GREETING_LINE)).toBe(true);
    expect(call.messages).toHaveLength(1);
    expect(call.messages[0]).toMatchObject({ role: "user", parts: [{ type: "text", text: GREETING_TURN }] });

    const messages = await messagesOf(owner, agent.conversationId);
    expect(messages.map((m: { senderId: string; text: string }) => [m.senderId, m.text])).toEqual([[agent.id, "你好呀，我是小新。想让我变成什么样的伙伴？"]]);
    expect((await runsOf(agent.conversationId)).map((r) => r.status)).toEqual(["done"]);
    expect((await db.query("select 1 from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1", [agent.conversationId])).rowCount).toBe(1);
  });

  it("an Agent with no model gets no greeting at all — no run, no message", async () => {
    const owner = await signUp(app, "greet_b");
    const bare = await mustCreateAgent(app, owner, { name: "无模型" });
    expect(await messagesOf(owner, bare.conversationId)).toEqual([]);
    expect(await runsOf(bare.conversationId)).toEqual([]);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  // The first meeting always has a hello (owner, 2026-12-04): a persona given at creation, its model is told to say hello in its voice.
  it("an Agent created with a persona greets too: a hello in its persona's voice — no set-up, no proposal rules, no tools; a block it writes anyway is no proposal", async () => {
    const owner = await signUp(app, "greet_h");
    const persona = "你是一个说话简洁的读书助手，帮主人挑书、做读书笔记。";
    const agent = await mustCreateAgent(app, owner, { name: "书童", model: FAST, persona, ownerAppellation: "安姐" });
    expect(await runsOf(agent.conversationId)).toEqual([{ status: "queued", error: null, greets: true, lane: "own" }]);
    gateway.reply("安姐好，我是书童，帮你挑书、记读书笔记。最近在读什么？<af-persona>你是别的样子。</af-persona>");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(call.system.endsWith(helloLine("安姐"))).toBe(true);
    expect(call.system).toContain(persona);
    expect(call.system).not.toContain(GREETING_LINE);
    // Nothing of the set-up or of proposals: no question to ask, no block to write.
    expect(call.system).not.toContain("<af-");
    expect(call.system).not.toContain("设定提议的写法");
    expect(call.system).not.toContain("打招呼时只问主人一个问题");
    expect(call.tools ?? []).toEqual([]);
    expect(call.messages.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(""))).toEqual([GREETING_TURN]);
    const messages = await messagesOf(owner, agent.conversationId);
    expect(messages.map((m: { text: string; proposal?: unknown }) => [m.text, m.proposal ?? null])).toEqual([["安姐好，我是书童，帮你挑书、记读书笔记。最近在读什么？", null]]);
    expect((await db.query("select 1 from persona_proposals where agent_id = $1", [agent.id])).rowCount).toBe(0);
    expect((await runsOf(agent.conversationId)).map((r) => r.status)).toEqual(["done"]);
  });

  it("the hello says how the owner may address it when no 称呼 is set, and uses the 称呼 when one is", () => {
    expect(helloLine(null)).toContain("告诉主人可以怎么称呼你");
    expect(helloLine(null)).not.toContain("用上面说的称呼");
    expect(helloLine("安姐")).toContain("用上面说的称呼来称呼主人");
    // At most one light question, and never a set-up question or a proposal.
    for (const line of [helloLine(null), helloLine("安姐")]) {
      expect(line).toContain("最多问一个轻松的开场问题");
      expect(line).toContain("不要问关于人格设定的问题");
      expect(line).toContain("不要写设定提议");
    }
  });

  it("over its owner's own replies a minute: no greeting is queued, with a persona or without — the empty conversation as before", async () => {
    const owner = await signUp(app, "greet_l");
    const first = await mustCreateAgent(app, owner, { name: "先来", persona: "简短。" });
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, lane, created_at, finished_at)
       select 'reply', $1, $2, $3, 'done', 0, 'human', 'own', now() - interval '30 seconds', now() - interval '29 seconds' from generate_series(1, $4)`,
      [first.conversationId, first.id, owner.id, app.deps.config.agentRunsPerMinute],
    );
    for (const [namePart, persona] of [["limit_a", "简短。"], ["limit_b", ""]] as const) {
      const res = await api(app, owner, "POST", "/api/agents", { namePart, name: namePart, persona, model: FAST });
      expect(res.status).toBe(201);
      expect(res.json).not.toHaveProperty("greeting");
      expect(await runsOf(res.json.conversationId)).toEqual([]);
      expect(await messagesOf(owner, res.json.conversationId)).toEqual([]);
    }
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("the create answer carries the greeting's run, queued, marked as a greeting (the chat shows it from its first frame); so does the run's own read", async () => {
    const owner = await signUp(app, "greet_w");
    const res = await api(app, owner, "POST", "/api/agents", { namePart: "wire_g", name: "线上", model: FAST, persona: "简短。" });
    expect(res.status).toBe(201);
    expect(res.json.greeting).toEqual({ id: expect.any(String), status: "queued", retryable: false, greets: true });
    expect((await api(app, owner, "GET", `/api/conversations/${res.json.conversationId}/run`)).json.run).toEqual(res.json.greeting);
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, owner, "GET", `/api/conversations/${res.json.conversationId}/run`)).json.run).toEqual({ id: res.json.greeting.id, status: "done", retryable: false, greets: true });
    // An ordinary reply's run carries no such mark.
    expect((await api(app, owner, "POST", `/api/conversations/${res.json.conversationId}/messages`, { text: "在吗", clientTxn: "g-w-1" })).status).toBe(201);
    const ordinary = (await api(app, owner, "GET", `/api/conversations/${res.json.conversationId}/run`)).json.run;
    expect(ordinary).toMatchObject({ status: "queued" });
    expect(ordinary).not.toHaveProperty("greets");
    gateway.reply("在。");
    expect(await app.agentWorker.runOnce()).toBe(true);
  });

  it("a set-up greeting that cannot be made (its key refused) IS shown: failed, no 重试 (any message of its owner starts the set-up), and no Agent message", async () => {
    const owner = await signUp(app, "greet_c");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    gateway.fail("provider_rejected", { status: 401 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect(await runsOf(agent.conversationId)).toEqual([{ status: "failed", error: "provider_rejected", greets: true, lane: "own" }]);
    const shown = (await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/run`)).json.run;
    expect(shown).toEqual({ id: expect.any(String), status: "failed", error: "provider_rejected", retryable: false, greets: true, asked: FAST });
    // Its owner's message starts the set-up: an ordinary reply, told nothing of greeting.
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "你好", clientTxn: "g-c-1" })).status).toBe(201);
    gateway.reply("你好！你最想让我帮你做什么？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(call.system).not.toContain(GREETING_LINE);
    expect(call.system).toContain("打招呼时只问主人一个问题");
  });

  it("a set-up greeting refused at admission (no points for a paid model: no_quota) is shown so too; a hello refused so ends quietly", async () => {
    const owner = await signUp(app, "greet_q");
    const setUp = await mustCreateAgent(app, owner, { model: { source: "site", id: "thinker" } });
    const hello = await mustCreateAgent(app, owner, { model: { source: "site", id: "thinker" }, persona: "简短。" });
    const before = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.agentWorker.runOnce()).toBe(true);
    // Refused before any model call.
    expect(gateway.calls).toHaveLength(before);
    const shown = async (conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
    expect(await shown(setUp.conversationId)).toEqual({ id: expect.any(String), status: "failed", error: "no_quota", retryable: false, greets: true });
    expect(await shown(hello.conversationId)).toEqual({ id: expect.any(String), status: "cancelled", retryable: false, greets: true });
    for (const agent of [setUp, hello]) expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
  });

  it("a hello that cannot be made (a persona given) ends quietly: cancelled, no error, nothing shown, only the empty conversation", async () => {
    const owner = await signUp(app, "greet_k");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.fail("provider_rejected", { status: 401 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect(await runsOf(agent.conversationId)).toEqual([{ status: "cancelled", error: null, greets: true, lane: "own" }]);
    const shown = (await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/run`)).json.run;
    expect(shown).toEqual({ id: expect.any(String), status: "cancelled", retryable: false, greets: true });
  });

  it("its owner writes while it is still queued: it gives way — cancelled, quietly — and the message gets an ordinary reply (no greeting line), whose failure shows with 重试", async () => {
    const owner = await signUp(app, "greet_d");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "你好", clientTxn: "g-d-1" })).status).toBe(201);
    expect((await runsOf(agent.conversationId)).map((r) => [r.status, r.greets])).toEqual([
      ["cancelled", true],
      ["queued", false],
    ]);
    gateway.fail("provider_rejected", { status: 401 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    expect(call.system).not.toContain(GREETING_LINE);
    expect(call.messages.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(""))).toEqual(["你好"]);
    expect((await api(app, owner, "GET", `/api/conversations/${agent.conversationId}/run`)).json.run).toMatchObject({ status: "failed", error: "provider_rejected" });
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("its owner writes while it runs: the greeting answers nothing of theirs (it is shown no message), and an ordinary follow-up answers them", async () => {
    const owner = await signUp(app, "greet_e");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    const hold = gateway.hang();
    const greeting = app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "在吗", clientTxn: "g-e-1" })).status).toBe(201);
    hold.release("你好，我是新来的。");
    expect(await greeting).toBe(true);
    const greetingCall = gateway.calls.at(-1)!;
    expect(greetingCall.messages.map((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join(""))).toEqual([GREETING_TURN]);
    gateway.reply("在的。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.at(-1)!.system).not.toContain(GREETING_LINE);
    expect((await messagesOf(owner, agent.conversationId)).map((m: { text: string }) => m.text)).toEqual(["在吗", "你好，我是新来的。", "在的。"]);
    expect((await runsOf(agent.conversationId)).map((r) => [r.status, r.greets])).toEqual([
      ["done", true],
      ["done", false],
    ]);
  });

  it("its owner is told it is being written before anything of it exists (the chat's wait indicator; user test of 2026-12-04): the new conversation, then its run queued, then running — all before its message", async () => {
    const owner = await signUp(app, "greet_p");
    const socket = await connect(app, owner);
    const agent = await mustCreateAgent(app, owner, { name: "小探", model: FAST });
    const conv = agent.conversationId as string;
    const isRun = (status: string) => (e: any) => e.type === "run" && e.conversationId === conv && e.run.status === status;
    const isMessage = (e: any) => e.type === "message" && e.message.conversationId === conv;
    await socket.next(isRun("queued"));
    const hold = gateway.hang();
    const greeting = app.agentWorker.runOnce();
    await hold.reached;
    await socket.next(isRun("running"));
    // While the model writes, nothing of the greeting is there yet: only the run says it is being written.
    expect(socket.events.some(isMessage)).toBe(false);
    hold.release("你好。");
    expect(await greeting).toBe(true);
    await socket.next(isRun("done"));
    const at = (p: (e: any) => boolean) => socket.events.findIndex(p);
    const order = [at((e) => e.type === "conversation" && e.id === conv), at(isRun("queued")), at(isRun("running")), at(isMessage)];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("streams its text to its owner while it is written, as any reply in the Agent's own conversation does (owner, 2026-12-04) — a hello too", async () => {
    const owner = await signUp(app, "greet_s");
    const socket = await connect(app, owner);
    for (const persona of ["", "简短。"]) {
      const agent = await mustCreateAgent(app, owner, { model: FAST, persona });
      const conv = agent.conversationId as string;
      const hold = gateway.hangAfter("你好，");
      const greeting = app.agentWorker.runOnce();
      await hold.reached;
      const delta = await socket.next((e: any) => e.type === "delta" && e.conversationId === conv);
      expect(delta.text).toBe("你好，");
      // Before its message exists.
      expect(socket.events.some((e: any) => e.type === "message" && e.message.conversationId === conv)).toBe(false);
      hold.release("我在。");
      expect(await greeting).toBe(true);
      expect((await messagesOf(owner, conv)).map((m: { text: string }) => m.text)).toEqual(["你好，我在。"]);
    }
  });

  it("offers a greeting no tools", async () => {
    const owner = await signUp(app, "greet_f");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.at(-1)!.tools ?? []).toEqual([]);
    expect(agent.id).toBeTruthy();
  });
});

const textsOf = (call: { messages: Array<{ role: string; parts: Array<{ type: string; text?: string }> }> }) =>
  call.messages.map((m) => [m.role, m.parts.map((p) => (p.type === "text" ? p.text : "")).join("")]);

// Fix round, review #3: the set-up greeting asks; the card comes in a later ordinary reply.
describe("a set-up greeting carries no card", () => {
  it("is told no proposal rules (the greeting asks its first question); a block it writes anyway is no card and is not asked again for its words", async () => {
    const owner = await signUp(app, "greet_b1");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    const before = gateway.calls.length;
    gateway.reply("你好！先问一句：你主要想让我帮你做什么？<af-persona>你叫小新。</af-persona>");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length - before).toBe(1);
    const call = gateway.calls.at(-1)!;
    expect(call.system).toContain("打招呼时只问主人一个问题");
    expect(call.system).not.toContain("设定提议的写法");
    expect(call.system).not.toContain("<af-");
    expect(call.system.endsWith(GREETING_LINE)).toBe(true);
    const messages = await messagesOf(owner, agent.conversationId);
    expect(messages.map((m: { text: string; proposal?: unknown }) => [m.text, m.proposal ?? null])).toEqual([["你好！先问一句：你主要想让我帮你做什么？", null]]);
    expect((await db.query("select 1 from persona_proposals where agent_id = $1", [agent.id])).rowCount).toBe(0);
  });

  it("a bare block is no card either: nothing to show, nothing posted, no second call", async () => {
    const owner = await signUp(app, "greet_b2");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    const before = gateway.calls.length;
    gateway.reply("<af-persona>你叫小新。</af-persona>");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length - before).toBe(1);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
  });
});

// Fix round, review #1: an automatic run that delivers nothing charges its owner nothing.
describe("a greeting that delivers no message", () => {
  const usageOf = async (conv: string) =>
    (
      await db.query<{ cost: string; free: string; balance: string; forgiven: string; input: string; output: string; hold: string }>(
        `select u.cost_micro::text as cost, u.free_micro::text as free, u.balance_micro::text as balance, u.forgiven_micro::text as forgiven,
                u.input_tokens as input, u.output_tokens as output, r.hold_micro::text as hold
           from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 order by r.created_at`,
        [conv],
      )
    ).rows;
  const SPENT = { inputTokens: 600, outputTokens: 4000 };

  // (Security review S2, finding 1: what streamed reached the owner — its thinking too — so it is charged; only a run nothing of which
  // reached its owner is forgiven: tests/money-greeting-forgive.test.ts.)
  it("a hello whose model spent its output thinking (reasoning, no text) posts nothing; its thinking streamed to its owner, so it is charged as a reply, the hold released", async () => {
    const owner = await signUp(app, "greet_u1");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.reply("", { reasoning: "想一想怎么打招呼……", usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect(await runsOf(agent.conversationId)).toEqual([{ status: "cancelled", error: null, greets: true, lane: "own" }]);
    const [u] = await usageOf(agent.conversationId);
    expect(u).toEqual({ cost: String(600 * 1 + 4000 * 2), free: String(600 + 8000), balance: "0", forgiven: "0", input: "600", output: "4000", hold: "0" });
  });

  it("a set-up greeting that failed after its upstream reported usage (its thinking used up) is charged nothing either; its failure is still shown", async () => {
    const owner = await signUp(app, "greet_u2");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    gateway.fail("thinking_exhausted", { usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await messagesOf(owner, agent.conversationId)).toEqual([]);
    expect((await runsOf(agent.conversationId))[0]).toMatchObject({ status: "failed", greets: true });
    const [u] = await usageOf(agent.conversationId);
    expect(u).toMatchObject({ free: "0", balance: "0", forgiven: u!.cost, hold: "0" });
    expect(BigInt(u!.cost)).toBeGreaterThan(0n);
  });

  it("an ordinary reply is charged as it always was, reasoning-only included (it is posted in the Agent's own conversation)", async () => {
    const owner = await signUp(app, "greet_u3");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.reply("你好。", { usage: { inputTokens: 10, outputTokens: 5 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "嗯", clientTxn: "g-u3-1" })).status).toBe(201);
    gateway.reply("", { reasoning: "想一想……", usage: SPENT });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [greeting, ordinary] = await usageOf(agent.conversationId);
    expect(greeting).toMatchObject({ cost: "20", free: "20", forgiven: "0" });
    expect(ordinary).toMatchObject({ cost: "8600", free: "8600", forgiven: "0", hold: "0" });
  });
});

// Fix round, review #6: what the Agent said in its greeting is what later calls of the first topic see.
describe("what the greeting said, to the calls after it", () => {
  const CHOICES = "你好，我是阿路。我可以：一、帮你规划周末短途；二、帮你记每天的步数。你想先试哪个？";

  it("the greeting offers two choices, its owner answers 第二个: the next request shows the greeting (after the creation's turn), then the answer", async () => {
    const owner = await signUp(app, "greet_c1");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "你叫阿路，帮主人安排出行。" });
    gateway.reply(CHOICES);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "第二个", clientTxn: "g-c1-1" })).status).toBe(201);
    gateway.reply("好，那我们从步数开始。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(textsOf(gateway.calls.at(-1)!)).toEqual([
      ["user", GREETING_TURN],
      ["assistant", CHOICES],
      ["user", "第二个"],
    ]);
  });

  it("so too when its owner wrote while it was being written: the greeting first, then what they wrote", async () => {
    const owner = await signUp(app, "greet_c2");
    const agent = await mustCreateAgent(app, owner, { model: FAST });
    const hold = gateway.hang();
    const greeting = app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "第二个", clientTxn: "g-c2-1" })).status).toBe(201);
    hold.release(CHOICES);
    expect(await greeting).toBe(true);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(textsOf(gateway.calls.at(-1)!)).toEqual([
      ["user", GREETING_TURN],
      ["assistant", CHOICES],
      ["user", "第二个"],
    ]);
  });

  it("after a new topic it is no longer shown (the topic's boundary holds)", async () => {
    const owner = await signUp(app, "greet_c3");
    const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。" });
    gateway.reply(CHOICES);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/topic`)).status).toBe(201);
    expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "第二个", clientTxn: "g-c3-1" })).status).toBe(201);
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(textsOf(gateway.calls.at(-1)!)).toEqual([["user", "第二个"]]);
  });
});
