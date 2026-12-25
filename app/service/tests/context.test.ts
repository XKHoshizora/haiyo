import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memo, wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { readPrefix } from "../src/agents/context.ts";
import { CALL_ATTACHMENT_MAX_BYTES, ContextPlan, CUT_MARK, fileText, notShownSuffix, PDF_NOT_OPENED, sameFileNote, type ContextEntry } from "../src/agents/runtime/context.ts";
import type { BlobStore } from "../src/attachments/blob.ts";
import { IMAGE_TOKENS, PDF_TOKENS_PER_PAGE } from "../src/metering/prices.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { CONTEXT_HEADROOM } from "../src/metering/tokens.ts";
import { isRunEnd, NOTHING, type RunEnd } from "../src/agents/runtime/port.ts";
import { systemPrompt } from "../src/agents/runtime/prompt.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, seatPerson, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, markOf, mustCreateAgent, PNG } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { providerBody } from "./helpers/providers.ts";

/**
 * What the model is shown (spec 6.2 "新话题", 6.5 "发给模型的内容", "思考程度"; README "Agents and runs"): the
 * conversation after the latest topic reset, newest turns kept within the model's context, with images, text files and
 * PDFs when the model can take them; never the stored reasoning. Read off the scripted gateway's recorded calls.
 */

const model = (id: string, over: Record<string, unknown>) => ({
  id,
  label: id,
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "CONTEXT_TEST_KEY",
  model: `${id}-1`,
  // One micro-point per input token and none for output: a call's hold is its input estimate.
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 4096,
  contextTokens: 1_000_000,
  vision: true,
  pdf: true,
  reasoning: ["low", "medium"],
  ...over,
});

const ENV = {
  ATTACHMENTS_PER_MESSAGE: "10",
  CONTEXT_TEST_KEY: "not-a-real-key",
  SITE_MODELS: JSON.stringify([
    model("eyes", {}),
    model("hears", { protocol: "openai_chat", model: pick("hears", (e) => e.audioIn === true).id }),
    model("listens", { protocol: "gemini", model: pick("hears", (e) => e.audioIn === true).id }),
    model("short", { protocol: "gemini", model: pick("hears", (e) => e.audioIn === true).id, contextTokens: 8000, maxOutputTokens: 500 }),
    model("blind", { vision: false, pdf: false, reasoning: [] }),
    model("tiny", { contextTokens: 2000, maxOutputTokens: 200 }),
    // As small as still holds a group's fixed sentences with a full roster, and a short line beside them.
    model("snug", { contextTokens: 2500, maxOutputTokens: 200 }),
    model("mid", { contextTokens: 8000, maxOutputTokens: 500 }),
  ]),
};

const gateway = scriptedGateway();
const store = useProbeBlobs("af-context-");
/** While set, every blob read waits for `opened` (a store that hangs), after calling `reached`. */
let held: { opened: Promise<void>; reached: () => void } | null = null;
const blobs: BlobStore = {
  ...store.blobs,
  async get(key) {
    if (held) {
      held.reached();
      await held.opened;
    }
    return store.blobs.get(key);
  },
};
const { app, db } = useApp({ env: ENV, models: gateway, blobs, agentWorker: false });

let first = 0;
beforeEach(() => {
  first = gateway.calls.length;
  held = null;
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
});

const PERSONA = "你说话简短。";

/** An owner and their Agent. Its memory is off: the budgets here are measured on the system text without memory's sentence (memory-prompt.test.ts covers it). */
async function owned(name: string, modelId = "eyes", over: Record<string, unknown> = {}) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: modelId }, persona: PERSONA, memory: false, ...over });
  return { owner, agent, conv: agent.conversationId as string };
}

let txn = 0;
const say = async (owner: Actor, conv: string, text: string, extra: Record<string, unknown> = {}) => {
  const res = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `c${++txn}`, ...extra });
  expect(res.status).toBe(201);
  return res.json.message;
};
async function upload(owner: Actor, conv: string, filename: string, data: Buffer | string): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: owner.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}
/** Uploads the file and sends it, with `caption` when given. */
async function sendFile(owner: Actor, conv: string, filename: string, data: Buffer | string, caption?: string) {
  const attachmentId = await upload(owner, conv, filename, data);
  const res = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, {
    attachmentId,
    ...(caption === undefined ? {} : { text: caption }),
    clientTxn: `c${++txn}`,
  });
  expect(res.status).toBe(201);
  return attachmentId;
}
const blobKeyOf = async (attachmentId: string) =>
  (await db.query<{ blob_key: string }>("select blob_key from attachments where id = $1", [attachmentId])).rows[0]!.blob_key;

const callsHere = () => gateway.calls.slice(first);
const lastCall = (): ModelCall => {
  const calls = callsHere();
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1]!;
};
/** Every text the call shows, in order. */
const textsOf = (call: ModelCall) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const latestRun = async (owner: Actor, conv: string) => (await api(app, owner, "GET", `/api/conversations/${conv}/run`)).json.run;
const fromAgent = async (owner: Actor, conv: string, agentId: string): Promise<any[]> =>
  (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.senderId === agentId);
const usageInput = async (runId: string) =>
  (await db.query<{ input: number; estimated: boolean }>("select input_tokens::int as input, estimated from usage_records where run_id = $1", [runId]))
    .rows[0];

/** Runs the queued reply, answering `reply`. */
async function answer(reply: string, options: Parameters<typeof gateway.reply>[1] = {}) {
  gateway.reply(reply, options);
  expect(await app.agentWorker.runOnce()).toBe(true);
}

describe("turns", () => {
  it("the owner's messages are user turns and the Agent's assistant turns, in the order they were answered; consecutive ones of one side are one turn; the call ends on the owner's", async () => {
    const { owner, agent, conv } = await owned("ord");
    const hold = gateway.hang();
    await say(owner, conv, "甲");
    const running = app.agentWorker.runOnce();
    await hold.reached;
    await say(owner, conv, "乙");
    await say(owner, conv, "丙");
    hold.release("答甲");
    await running;
    // Stored in this order: 甲 1, 乙 2, 丙 3, 答甲 4. 答甲 answers 甲 (its run covered seq 1), so it is shown right
    // after it; the follow-up answers 乙 and 丙 and ends on them.
    const stored = (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages;
    expect(stored.map((m: any) => [m.seq, m.text, m.senderId === agent.id])).toEqual([
      [1, "甲", false],
      [2, "乙", false],
      [3, "丙", false],
      [4, "答甲", true],
    ]);
    await answer("答乙丙");
    expect(lastCall().messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "甲" }] },
      { role: "assistant", parts: [{ type: "text", text: "答甲" }] },
      {
        role: "user",
        parts: [
          { type: "text", text: "乙" },
          { type: "text", text: "丙" },
        ],
      },
    ]);

    await say(owner, conv, "丁");
    await answer("答丁");
    expect(lastCall().messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "甲" }] },
      { role: "assistant", parts: [{ type: "text", text: "答甲" }] },
      {
        role: "user",
        parts: [
          { type: "text", text: "乙" },
          { type: "text", text: "丙" },
        ],
      },
      { role: "assistant", parts: [{ type: "text", text: "答乙丙" }] },
      { role: "user", parts: [{ type: "text", text: "丁" }] },
    ]);
  });

  it("carry no label and the run no mark (those are a group's): the system text is exactly its own, and a reply that looks like a label is stored as written", async () => {
    const { owner, agent, conv } = await owned("own");
    await say(owner, conv, "你好");
    const ticket = (await app.agentPort.claimNext())!;
    const before = new Date();
    const prepared = await app.agentPort.begin(ticket);
    const after = new Date();
    if (isRunEnd(prepared)) throw new Error(`begin ended the run: ${JSON.stringify(prepared)}`);
    // `begin` reads the clock between these two: its date is one of theirs, also across midnight.
    const own = (now: Date) =>
      systemPrompt({ name: agent.name, persona: PERSONA, ownerAppellation: null }, { displayName: "own" }, now, "normal", app.deps.config.siteTimezone);
    expect([own(before), own(after)]).toContain(prepared.call.system);
    // No sentence of what to call the owner (the set-up's rules name the 称呼 since the user test of 2026-12-04: the no-他/她 rule, the
    // proposal's 称呼 line).
    expect(prepared.call.system).not.toContain("称呼你的主人为");
    expect(prepared.call.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "你好" }] }]);
    await app.agentPort.finish(ticket, { status: "cancelled" }, null, NOTHING);

    await say(owner, conv, "照写这一行");
    await answer("〔abc123 own｜你的主人〕abc123 照写", { reasoning: "想想 abc123" });
    expect((await fromAgent(owner, conv, agent.id)).at(-1)).toMatchObject({ text: "〔abc123 own｜你的主人〕abc123 照写", reasoning: "想想 abc123" });
  });

  it("are told what to call the owner once the owner set that — one sentence after who it talks to, shown as a label shows a name — and nothing else of the system text changes", async () => {
    const { owner, agent, conv } = await owned("named");
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { ownerAppellation: "老〔板｜" })).status).toBe(200);
    await say(owner, conv, "你好");
    const ticket = (await app.agentPort.claimNext())!;
    const before = new Date();
    const prepared = await app.agentPort.begin(ticket);
    const after = new Date();
    if (isRunEnd(prepared)) throw new Error(`begin ended the run: ${JSON.stringify(prepared)}`);
    const own = (now: Date, ownerAppellation: string | null) =>
      systemPrompt({ name: agent.name, persona: PERSONA, ownerAppellation }, { displayName: "named" }, now, "normal", app.deps.config.siteTimezone);
    expect([own(before, "老〔板｜"), own(after, "老〔板｜")]).toContain(prepared.call.system);
    expect(prepared.call.system).toContain("现在和你对话的是你的主人 named。称呼你的主人为「老板」。\n今天是");
    // Besides that sentence, only the proposal's 称呼 line differs: a card asks for none once one is set (user test of 2026-12-04).
    const callLine = "\n<af-call>主人想让你怎么称呼，不超过20字；主人没说过就省略这一行</af-call>";
    expect([own(before, null), own(after, null)].map((text) => text.replace(callLine, ""))).toContain(prepared.call.system.replace("称呼你的主人为「老板」。", ""));
    await app.agentPort.finish(ticket, { status: "cancelled" }, null, NOTHING);
  });

  it("a quoted message is shown before the text as > and its first 200 characters", async () => {
    const { owner, conv } = await owned("quo");
    await say(owner, conv, "讲一段");
    const long = `第一行\n${"长".repeat(300)}`;
    await answer(long);
    const reply = (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages.at(-1);
    await say(owner, conv, "这段什么意思？", { replyToSeq: reply.seq });
    await answer("就是这个意思。");
    const shown = Array.from(long).slice(0, 200).join("");
    expect(textsOf(lastCall()).at(-1)).toBe(`> 第一行\n> ${shown.slice("第一行\n".length)}\n这段什么意思？`);
  });
});

describe("a new topic", () => {
  it("after a topic reset nothing older is sent, while history and search still have it", async () => {
    const { owner, agent, conv } = await owned("topic");
    await say(owner, conv, "旧话题ALPHAWORD");
    await answer("旧回复BETAWORD");
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);
    await say(owner, conv, "新话题");
    await answer("好的");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "新话题" }] }]);
    expect(JSON.stringify(lastCall().messages)).not.toMatch(/ALPHAWORD|BETAWORD/);

    const history = (await api(app, owner, "GET", `/api/conversations/${conv}/messages`)).json.messages;
    expect(history.map((m: any) => (m.kind === "system" ? m.system.event : m.text))).toEqual([
      "旧话题ALPHAWORD",
      "旧回复BETAWORD",
      "topic_reset",
      "新话题",
      "好的",
    ]);
    expect((await api(app, owner, "GET", "/api/search?q=ALPHAWORD")).json.messages).toHaveLength(1);
    expect((await api(app, owner, "GET", `/api/conversations/${conv}/search?q=BETAWORD`)).json.messages).toHaveLength(1);
    expect((await fromAgent(owner, conv, agent.id)).map((m) => m.text)).toEqual(["旧回复BETAWORD", "好的"]);
  });

  it("a reply whose messages are all before a new topic never reaches the model: it is cancelled, with nothing to retry", async () => {
    const { owner, conv } = await owned("over");
    const calls = gateway.calls.length;
    await say(owner, conv, "算了，换个话题");
    // The owner starts over before the queued reply has begun.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    const run = await latestRun(owner, conv);
    expect(run).toEqual({ id: run.id, status: "cancelled", retryable: false });
    expect(await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: await latestRunId(db, conv) })).toEqual({ status: 400, json: { error: "invalid_request" } });
    // Never admitted: no model on its record and nothing charged.
    expect((await db.query("select outcome, source, cost_micro::text as cost from usage_records where run_id = $1", [run.id])).rows).toEqual([
      { outcome: "cancelled", source: null, cost: "0" },
    ]);
    // The next message is answered from the new topic on.
    await say(owner, conv, "新话题");
    await answer("好。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "新话题" }] }]);
  });

  it("a retry of a reply that failed before a new topic is refused, with nothing left to answer: no reply is made to end without a word", async () => {
    const { owner, conv } = await owned("retryover");
    gateway.fail("provider_unavailable");
    await say(owner, conv, "你好");
    await app.agentWorker.runOnce();
    expect((await latestRun(owner, conv)).error).toBe("provider_unavailable");
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);

    const calls = gateway.calls.length;
    const failed = await latestRunId(db, conv);
    expect(await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: failed })).toEqual({ status: 409, json: { error: "nothing_to_retry", reason: "new_topic" } });
    expect(await latestRunId(db, conv)).toBe(failed);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(gateway.calls.length).toBe(calls);
  });

  it("a reply with nothing to answer and no new topic to explain it fails busy, retryable, without a model call", async () => {
    const { owner, agent, conv } = await owned("nothing");
    // A run that covers nothing (no trigger makes one; inserted as the service would queue it).
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq)
       values ('reply', $1, $2, $3, 'queued', 0)`,
      [conv, agent.id, owner.id],
    );
    const calls = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    const run = await latestRun(owner, conv);
    expect(run).toEqual({ id: run.id, status: "failed", error: "busy", retryable: true });
    // Its 重试 is taken: with no new topic, nothing it covers (0) is from before one.
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/runs/retry`, { runId: run.id })).status).toBe(201);
    expect(await app.agentWorker.runOnce()).toBe(true);
  });
});

describe("audio in the owner's conversation", () => {
  const record = async (conv: string) => (await db.query("select attachment_coverage, diagnostics from agent_runs where id = $1", [await latestRunId(db, conv)])).rows[0];
  const clips = (call: ModelCall) => call.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio"));
  const delivered = "（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）";
  const nameOnly = "（本轮仅收到文件名，未收到音频内容）";

  it("holds billable seconds and sends the bytes only in the turn that brought the clip", async () => {
    const { owner, conv } = await owned("hear", "hears");
    const b = wave(60);
    const hold = gateway.hang();
    await sendFile(owner, conv, "a.wav", b);
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    const amount = Number((await db.query("select hold_micro from agent_runs where status = 'running'")).rows[0].hold_micro);
    hold.release("ok");
    await running;
    expect(clips(call).length).toBe(1);
    expect(b.equals(clips(call)[0]!.data)).toBe(true);
    expect(amount).toBe(Buffer.byteLength(call.system) + 1200);
    expect(await usageInput(await latestRunId(db, conv))).toEqual({ input: estimateTokens(call.system) + 1200, estimated: true });
    expect((await record(conv)).attachment_coverage[0].items[0].state).toBe("shown");
    await say(owner, conv, "more");
    store.probe.gets = [];
    const next = gateway.hang();
    const answering = app.agentWorker.runOnce();
    const follow = await next.reached;
    const held = Number((await db.query("select hold_micro from agent_runs where status = 'running'")).rows[0].hold_micro);
    next.release("ok");
    await answering;
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(follow).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
    expect(textsOf(follow).some((s) => s.includes("仅收到文件名"))).toBe(false);
    expect(held).toBe(Buffer.byteLength(follow.system) + textsOf(follow).reduce((n, s) => n + Buffer.byteLength(s), 0));
    expect(textsOf(lastCall()).includes("ok")).toBe(true);
    expect(store.probe.gets.length).toBe(0);
  });

  it("an earlier album says which recording went through while the new clip goes through as usual", async () => {
    const { owner, conv } = await owned("history", "hears");
    const ids = [await upload(owner, conv, "a.wav", wave(1)), await upload(owner, conv, "b.m4a", memo(2))];
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/albums`, { attachmentIds: ids, clientTxn: `c${++txn}` });
    expect(sent.status).toBe(201);
    await answer("ok");
    expect(clips(lastCall()).map((p) => p.data.length)).toEqual([wave(1).length]);
    expect(textsOf(lastCall()).some((s) => s.includes("b.m4a") && s.includes(nameOnly) && s.includes("不支持这种音频格式"))).toBe(true);
    await sendFile(owner, conv, "c.wav", wave(3));
    await answer("ok");
    expect(clips(lastCall()).map((p) => p.data.length)).toEqual([wave(3).length]);
    const texts = textsOf(lastCall());
    expect(texts.some((s) => s.includes("这次对话不能听语音"))).toBe(false);
    expect(texts.some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
    expect(texts.some((s) => s.includes("b.m4a") && s.includes(nameOnly))).toBe(true);
    expect(clips(lastCall())[0]!.label.endsWith(nameOnly)).toBe(true);
  });

  it.each([
    ["no coverage", "update agent_runs set attachment_coverage = null where id = $1"],
    ["coverage of another file", "update agent_runs set attachment_coverage = jsonb_set(attachment_coverage, '{0,items,0,id}', to_jsonb(gen_random_uuid())) where id = $1"],
    ["only an acknowledgement", "update messages set client_txn = 'ack:' || client_txn where client_txn = $1::text"],
  ])("with %s the next turn says only that the recording is absent now", async (_what, change) => {
    const { owner, conv } = await owned("unknown", "hears");
    await sendFile(owner, conv, "a.wav", wave(1));
    await answer("ok");
    expect(clips(lastCall()).length).toBe(1);
    // A plan alone can say shown, even for an attempt that got no further than its
    // acknowledgement. Leave the diagnostic in place too: it identifies no recording.
    expect((await db.query(change, [await latestRunId(db, conv)])).rowCount).toBe(1);
    await say(owner, conv, "2");
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    const texts = textsOf(lastCall());
    expect(texts.some((s) => s.includes("a.wav") && s.endsWith("（本轮未附上这段录音）"))).toBe(true);
    expect(texts.some((s) => s.includes(nameOnly) || s.includes(delivered))).toBe(false);
  });

  it("a recording before a separate mention still belongs to the current turn until the Agent answers", async () => {
    const { owner, conv } = await owned("beforecall", "hears", { replyMode: "mention", handle: "beforecall_bot" });
    await sendFile(owner, conv, "a.wav", wave(1));
    await say(owner, conv, "@beforecall_bot 1");
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith(nameOnly))).toBe(true);
    expect((await record(conv)).attachment_coverage).toBeNull();
    await say(owner, conv, "@beforecall_bot 2");
    await answer("ok");
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith("（本轮未附上这段录音）"))).toBe(true);
  });

  it("a recording and its answer can be read on different pages", async () => {
    const { owner, conv } = await owned("pages", "hears");
    await sendFile(owner, conv, "a.wav", wave(1));
    await answer("ok");
    // The answer is the oldest of the 200 rows on the first page. Its recording just
    // misses that page, but there is plenty of room to show the whole exchange.
    await db.query(
      `with c as (update conversations set seq = seq + 198 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body)
       select $1, c.seq - 198 + k, $2, 'text', jsonb_build_object('text', k::text) from c, generate_series(1, 198) k`,
      [conv, owner.id],
    );
    await say(owner, conv, "2");
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
  });

  it("Gemini gets the memo with its sniffed MIME", async () => {
    const { owner, conv } = await owned("memo", "listens");
    await sendFile(owner, conv, "a.bin", memo(60));
    await answer("ok");
    const clip = clips(lastCall())[0];
    expect([clip?.mime, clip?.windowTokens, clip?.billableTokens]).toEqual(["audio/mp4", 1920, 1920]);
  });

  it.each([
    ["eyes", wave(1), "no_audio"],
    ["hears", memo(1), "audio_format"],
    ["listens", wave(1).subarray(0, 100), "audio_length"],
    ["short", memo(900), "budget"],
  ] as const)("an omitted audio file on %s leaves a factual label and the stored reason", async (id, data, reason) => {
    const { owner, conv } = await owned("skip", id);
    await sendFile(owner, conv, "a.bin", data);
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.bin") && s.includes("仅收到文件名"))).toBe(true);
    expect((await record(conv)).attachment_coverage[0].items[0].reason).toBe(reason);
    await say(owner, conv, "2");
    await answer("ok");
    expect(textsOf(lastCall()).some((s) => s.includes("a.bin") && s.endsWith(nameOnly))).toBe(true);
    expect(clips(lastCall()).length).toBe(0);
  });

  it("an unreported label retry is settled on the text that went through", async () => {
    const { owner, conv } = await owned("adjust", "hears");
    await sendFile(owner, conv, "a.wav", wave(60));
    const hold = gateway.hang();
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    const label = clips(call)[0]?.label;
    call.onAudioOmitted?.("no_audio");
    hold.release("ok");
    await running;
    expect(typeof label).toBe("string");
    expect((await usageInput(await latestRunId(db, conv)))?.input).toBe(estimateTokens(call.system) + estimateTokens(label!));
  });

  it("a retry with the name corrects the stored coverage and the diagnostic without touching the other file", async () => {
    const { owner, conv } = await owned("retryclip", "hears");
    const ids = [await upload(owner, conv, "a.wav", wave(1)), await upload(owner, conv, "b.png", PNG)];
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/albums`, { attachmentIds: ids, clientTxn: `c${++txn}` });
    expect(sent.status).toBe(201);
    const hold = gateway.hang();
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    call.onAudioOmitted?.("no_audio");
    hold.release("ok");
    await running;
    const row = await record(conv);
    expect(row.attachment_coverage[0].items.map((i: { state: string; reason?: string }) => i.reason ?? i.state)).toEqual(["no_audio", "shown"]);
    await expect.poll(async () => (await record(conv)).diagnostics?.audio).toEqual(["no_audio"]);
  });
});

describe("audio where other people are", () => {
  const clips = (call: ModelCall) => call.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio"));
  const delivered = "（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）";
  const absent = "（本轮未附上这段录音）";
  const nameOnly = "（本轮仅收到文件名，未收到音频内容）";
  /** A group of an owner and two people, with the owner's Agents on `models`, each called by the mention returned for it. */
  async function room(name: string, models: readonly string[]) {
    const [owner, mia, ned] = [await signUp(app, `${name}own`), await signUp(app, `${name}mia`), await signUp(app, `${name}ned`)];
    const g = await group(app, owner, "录音群", [mia, ned]);
    const calls: string[] = [];
    for (const [i, id] of models.entries()) {
      const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot${i}`, model: { source: "site", id }, persona: PERSONA, memory: false });
      expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
      calls.push(`@${name}_bot${i}`);
    }
    return { owner, mia, g, calls };
  }

  it("a member's recording reaches each Agent's model once, in that Agent's first reply after it, whether or not it was the call", async () => {
    const { mia, g, calls: [a, b] } = await room("grpclip", ["listens", "listens"]);
    await sendFile(mia, g, "a.wav", wave(2), `${a} 听听`);
    await answer("ok");
    expect(clips(lastCall()).map((p) => p.data.length)).toEqual([wave(2).length]);
    // The other Agent was not called by the recording. Its first reply since still has it in its turn,
    // as a picture would be: it hears it then, and never again.
    await say(mia, g, `${b} 你怎么看`);
    await answer("ok");
    expect(clips(lastCall()).map((p) => p.data.length)).toEqual([wave(2).length]);
    await say(mia, g, `${a} 再说说`);
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith(delivered))).toBe(true);
    // Its record names only the calls it answered, so this one cannot say what went with that reply.
    await say(mia, g, `${b} 再说说`);
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith(absent))).toBe(true);
    expect(textsOf(lastCall()).some((s) => s.includes(nameOnly) || s.includes(delivered))).toBe(false);
  });

  it("an Agent whose model cannot listen gets the name and the sender is told why", async () => {
    const { mia, g, calls: [a] } = await room("grpdeaf", ["eyes"]);
    await sendFile(mia, g, "a.wav", wave(1), `${a} 听听`);
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav") && s.endsWith(nameOnly))).toBe(true);
    const run = (await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [g])).rows[0];
    expect(run.attachment_coverage[0].items[0].reason).toBe("no_audio");
  });

  // Review 2026-12-16, BLOCK 1: with the one who asked gone, the line falls back to nobody earlier than that person (`askerLine`, lane c-aud).
  it("a recording or a picture sent before someone joined never reaches a reply to them, even once they have left", async () => {
    const { owner, mia, g, calls: [a] } = await room("grpleft", ["listens"]);
    await sendFile(mia, g, "a.wav", wave(1));
    await sendFile(mia, g, "p.png", PNG);
    const pat = await signUp(app, "grpleftpat");
    await befriend(app, owner, pat);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: pat.id })).status).toBe(201);
    await say(pat, g, `${a} 我刚来，之前发了什么`);
    // Everyone left in the group joined before both files: only the one who asked bounds what the reply may see.
    expect((await api(app, pat, "DELETE", `/api/conversations/${g}/members/${pat.id}`)).status).toBe(200);
    store.probe.gets = [];
    await answer("ok");
    const call = lastCall();
    expect(call.messages.flatMap((m) => m.parts.filter((p) => p.type !== "text")).length).toBe(0);
    expect(textsOf(call).some((s) => s.includes("a.wav") || s.includes("p.png"))).toBe(false);
    expect(store.probe.gets.length).toBe(0);
  });

  it("an Agent added after the recording was sent never gets it, not even its name", async () => {
    const { owner, mia, g } = await room("grplate", []);
    await sendFile(mia, g, "a.wav", wave(1));
    const agent = await mustCreateAgent(app, owner, { handle: "grplate_bot", model: { source: "site", id: "listens" }, persona: PERSONA, memory: false });
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    store.probe.gets = [];
    await say(mia, g, "@grplate_bot 你听到了吗");
    await answer("ok");
    expect(clips(lastCall()).length).toBe(0);
    expect(textsOf(lastCall()).some((s) => s.includes("a.wav"))).toBe(false);
    expect(store.probe.gets.length).toBe(0);
  });
});

describe("attachments", () => {
  it("a seeing stand-in gets no picture for a text-only choice", async () => {
    const { owner, conv } = await owned("standin", "blind");
    const config = app.deps.config;
    const saved = config.siteModels;
    const rest = vi.spyOn(config.siteRest!, "resting").mockImplementation(m =>
      m.id === "blind" ? { since: 1, until: 2, reason: "provider_unavailable" } : undefined);
    try {
      config.siteModels = saved.map(m => m.id === "blind" ? { ...m, standIn: "eyes" } : m);
      await sendFile(owner, conv, "pixel.png", PNG);
      await answer("好");
      expect(lastCall().upstreamId).toBe("site:eyes");
      expect(lastCall().messages.flatMap(m => m.parts.map(p => p.type))).toEqual(["text"]);
    } finally {
      rest.mockRestore();
      config.siteModels = saved;
    }
  });

  it("a model that can see gets the image's bytes, counted as 1 500 tokens; one that cannot gets its name and the blob is not read", async () => {
    const { owner, conv } = await owned("vis");
    const hold = gateway.hang();
    await sendFile(owner, conv, "pixel.png", PNG, "这是什么？");
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    expect(call.messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "这是什么？" },
          { type: "image", mime: "image/png", data: PNG },
        ],
      },
    ]);
    // The hold is the most the input can cost (1 micro-point per input token, outputs free): the system text and the
    // text at their utf-8 bytes, a token a byte at most, and the image at its constant.
    const bytes = Buffer.byteLength(call.system, "utf8") + Buffer.byteLength("这是什么？", "utf8");
    const held = await db.query<{ hold: string }>("select hold_micro::text as hold from agent_runs where status = 'running'");
    expect(held.rows).toEqual([{ hold: String(bytes + IMAGE_TOKENS) }]);
    hold.release("一个像素。");
    await running;
    // No usage reported: settled on the estimate (text in weight), images included.
    const estimate = estimateTokens(call.system) + estimateTokens("这是什么？") + IMAGE_TOKENS;
    expect(await usageInput((await latestRun(owner, conv)).id)).toEqual({ input: estimate, estimated: true });

    const blind = await owned("blind", "blind");
    const attachment = await sendFile(blind.owner, blind.conv, "pixel.png", PNG);
    // (Only the reply's reads are measured: the upload itself reads a picture once, for its metadata — attachments/strip.ts.)
    store.probe.gets = [];
    await answer("看不到图。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "[图片：pixel.png]" }] }]);
    expect(store.probe.gets).not.toContain(await blobKeyOf(attachment));
  });

  it("only PNG, JPEG and WebP are sent as images (every protocol takes them); a GIF is named and not read", async () => {
    const { owner, conv } = await owned("gif");
    const gif = Buffer.from("47494638396101000100800000000000ffffff21f90401000000002c00000000010001000002024401003b", "hex");
    const attachment = await sendFile(owner, conv, "dance.gif", gif, "动图");
    store.probe.gets = []; // (the reply's reads only, as above)
    await answer("看不了动图。");
    expect(lastCall().messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "动图" },
          { type: "text", text: "[图片：dance.gif]" },
        ],
      },
    ]);
    expect(store.probe.gets).not.toContain(await blobKeyOf(attachment));
  });

  it("at most 10 images in one call, the newest", async () => {
    const { owner, agent, conv } = await owned("many");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    for (let i = 0; i < 12; i++) await sendFile(owner, conv, `p${i}.png`, PNG);
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "都看看");
    await answer("看了。");
    const parts = lastCall().messages.flatMap((m) => m.parts);
    expect(parts.filter((p) => p.type === "image")).toHaveLength(10);
    expect(textsOf(lastCall())).toEqual(["[图片：p0.png]", "[图片：p1.png]", "都看看"]);
  });

  it("a text file is shown by its content, not its name: cut at 100 000 characters with a mark, BOM and unsafe characters removed", async () => {
    const { owner, conv } = await owned("txt");
    const bidi = String.fromCodePoint(0x202e);
    await sendFile(owner, conv, "notes", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`第一行\nsecond${bidi} line\n`)]), "看看笔记");
    const long = `${"a".repeat(99_990)}0123456789TAILWORD${"b".repeat(50_000)}`;
    await sendFile(owner, conv, "long.txt", long);
    await answer("读完了。");
    expect(textsOf(lastCall())).toEqual(["看看笔记", "[文件：notes]\n第一行\nsecond line\n", `[文件：long.txt]\n${long.slice(0, 100_000)}${CUT_MARK}`]);
    expect(CUT_MARK).toBe("…（已截断）");
  });

  it("at most 200 000 characters of files in one call: the oldest file over it is cut, older ones are named", async () => {
    const { owner, agent, conv } = await owned("cap");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    await sendFile(owner, conv, "a.txt", "A".repeat(80_000));
    await sendFile(owner, conv, "b.txt", "B".repeat(90_000));
    await sendFile(owner, conv, "c.txt", "C".repeat(90_000));
    await sendFile(owner, conv, "d.txt", "D".repeat(10));
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "汇总");
    await answer("好。");
    // Newest first: d (10), c (90 000), b (90 000) fill 180 010; a gets the 19 990 left.
    expect(textsOf(lastCall())).toEqual([
      `[文件：a.txt]\n${"A".repeat(19_990)}${CUT_MARK}`,
      `[文件：b.txt]\n${"B".repeat(90_000)}`,
      `[文件：c.txt]\n${"C".repeat(90_000)}`,
      `[文件：d.txt]\n${"D".repeat(10)}`,
      "汇总",
    ]);
  });

  it("a binary file named .txt, and any other file, is shown by its name; a message with only an attachment is still a turn", async () => {
    const { owner, conv } = await owned("bin");
    const binary = Buffer.from([0x50, 0x4b, 0x00, 0x01, 0xff, 0xfe, 0x00, 0x00, 0x13, 0x37]);
    await sendFile(owner, conv, "data.txt", binary);
    await answer("这是二进制文件。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "[文件：data.txt]" }] }]);
    await sendFile(owner, conv, "bad.txt", Buffer.from([0x68, 0x69, 0xc3, 0x28, 0x0a])); // not UTF-8
    await sendFile(owner, conv, "ctl.txt", Buffer.from(`ok${"\u0007".repeat(5)}${"x".repeat(100)}`)); // many control characters
    await answer("都打不开。");
    expect(textsOf(lastCall()).slice(-2)).toEqual(["[文件：bad.txt]", "[文件：ctl.txt]"]);
  });

  it("a PDF whose pages cannot be told goes to a model that reads PDFs as a file, counted at 300 tokens a kilobyte; to one that does not, by name", async () => {
    const pdf = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n${"% filler\n".repeat(300)}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
    const { owner, conv } = await owned("pdf");
    await sendFile(owner, conv, "doc.pdf", pdf, "总结");
    await answer("是个空文档。");
    const call = lastCall();
    expect(call.messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: "总结" },
          { type: "file", mime: "application/pdf", name: "doc.pdf", instead: `[文件：doc.pdf]${PDF_NOT_OPENED}`, data: pdf },
        ],
      },
    ]);
    const estimate = estimateTokens(call.system) + estimateTokens("总结") + Math.ceil((pdf.length * 300) / 1000);
    expect(await usageInput((await latestRun(owner, conv)).id)).toEqual({ input: estimate, estimated: true });

    const blind = await owned("pdfblind", "blind");
    await sendFile(blind.owner, blind.conv, "doc.pdf", pdf);
    await answer("看不了 PDF。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "[文件：doc.pdf]" }] }]);
  });

  /** A PDF of `pages` pages and `bytes` bytes at least; `mark` tells one from another. */
  const pdfOf = (pages: number, bytes = 0, mark = "a"): Buffer =>
    Buffer.from(`%PDF-1.4\n% ${mark}\n${Array.from({ length: pages }, (_, i) => `${i + 3} 0 obj\n<< /Type /Page >>\nendobj\n`).join("")}${"%".repeat(bytes)}\n%%EOF\n`, "latin1");
  const files = (call: ModelCall) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "file" ? [p.name] : [])));

  it("a PDF is counted by its pages: a large scan is shown, and settled on, at what it costs", async () => {
    const { owner, conv } = await owned("scan");
    // By its size it would be 1 200 000 tokens, more than the model's whole context.
    const scan = pdfOf(3, 4_000_000);
    await sendFile(owner, conv, "scan.pdf", scan, "看看");
    await answer("三页。");
    const call = lastCall();
    expect(call.messages[0]!.parts.at(-1)).toMatchObject({ type: "file", name: "scan.pdf", pages: 3 });
    const estimate = estimateTokens(call.system) + estimateTokens("看看") + 3 * PDF_TOKENS_PER_PAGE;
    expect(await usageInput((await latestRun(owner, conv)).id)).toEqual({ input: estimate, estimated: true });
  });

  it("a PDF too long for the call is read once to count its pages, and not again for the next reply", async () => {
    const { owner, conv } = await owned("thick");
    const id = await sendFile(owner, conv, "book.pdf", pdfOf(400, 0, "thick"), "读一下");
    store.probe.gets = [];
    await answer("太长了。");
    expect(files(lastCall())).toEqual([]);
    expect(store.probe.gets).toEqual([await blobKeyOf(id)]);
    store.probe.gets = [];
    await say(owner, conv, "那算了");
    await answer("好。");
    expect(store.probe.gets).toEqual([]);
  });

  it("one as large as another that is shown is read once to tell whether it is the same file, and not again for the next reply", async () => {
    const { owner, conv } = await owned("samesize");
    const thick = pdfOf(400, 0, "size");
    const thin = pdfOf(1, thick.length - pdfOf(1, 0, "size").length, "size");
    expect(thin.length).toBe(thick.length);
    const ids = [await sendFile(owner, conv, "thick.pdf", thick), await sendFile(owner, conv, "thin.pdf", thin)];
    store.probe.gets = [];
    await answer("一份看不下。");
    expect(files(lastCall())).toEqual(["thin.pdf"]);
    expect(store.probe.gets).toEqual([await blobKeyOf(ids[1]!), await blobKeyOf(ids[0]!)]);
    store.probe.gets = [];
    await say(owner, conv, "那算了");
    await answer("好。");
    expect(files(lastCall())).toEqual(["thin.pdf"]);
    expect(store.probe.gets).toEqual([await blobKeyOf(ids[1]!)]);
  });

  it("a locked PDF is not sent: its line says why, alone or in an album, its sender's line too, and it is read once", async () => {
    const { owner, conv } = await owned("locked");
    const locked = Buffer.from(`${pdfOf(2, 0, "locked").toString("latin1")}trailer\n<< /Root 1 0 R /Encrypt 9 0 R >>\n%%EOF\n`, "latin1");
    await sendFile(owner, conv, "bill.pdf", locked, "看看");
    await answer("打不开。");
    expect(files(lastCall())).toEqual([]);
    expect(textsOf(lastCall())).toEqual(["看看", `[文件：bill.pdf]${notShownSuffix("pdf_locked")}`]);
    const covered = async () => (await db.query("select attachment_coverage from agent_runs where id = $1", [await latestRunId(db, conv)])).rows[0].attachment_coverage;
    expect((await covered())[0].items).toMatchObject([{ state: "omitted", reason: "pdf_locked" }]);
    store.probe.gets = [];
    await say(owner, conv, "为什么？");
    await answer("它是加密的。");
    expect(store.probe.gets).toEqual([]);
    const attachmentIds = [await upload(owner, conv, "bill.pdf", locked), await upload(owner, conv, "open.pdf", pdfOf(1, 0, "open"))];
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/albums`, { attachmentIds, clientTxn: `c${++txn}` })).status).toBe(201);
    await answer("看了一份。");
    expect(textsOf(lastCall()).slice(-2)).toEqual([`[文件：bill.pdf]${notShownSuffix("pdf_locked")}`, "[文件：open.pdf]"]);
    expect((await covered())[0].items).toMatchObject([{ state: "omitted", reason: "pdf_locked" }, { state: "shown" }]);
  });

  it("a PDF the vendor refused: the request made again says so in its place, the record says it was refused, and it is settled on what went through", async () => {
    const { owner, conv } = await owned("refused");
    await sendFile(owner, conv, "broken.pdf", pdfOf(5, 0, "broken"), "看看");
    const hold = gateway.hang();
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    expect(files(call)).toEqual(["broken.pdf"]);
    // (The gateway: tests/gateway-protocols.test.ts "a PDF the upstream refuses".)
    call.onPdfsOmitted!(false);
    hold.release("这份打不开。");
    await running;
    // The call's own turns, which every later round is sent.
    expect(call.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "看看" }, { type: "text", text: `[文件：broken.pdf]${PDF_NOT_OPENED}` }] }]);
    const run = await latestRunId(db, conv);
    expect((await db.query("select attachment_coverage from agent_runs where id = $1", [run])).rows[0].attachment_coverage[0].items).toMatchObject([{ state: "omitted", reason: "pdf_refused" }]);
    expect((await usageInput(run))?.input).toBe([call.system, "看看", `[文件：broken.pdf]${PDF_NOT_OPENED}`].reduce((n, t) => n + estimateTokens(t), 0));
  });

  /** The queued reply, whose vendor refuses the PDFs it is sent: the gateway makes the request again without them (tests/gateway-protocols.test.ts). */
  async function refused(names: string[], reply: string) {
    const hold = gateway.hang();
    const running = app.agentWorker.runOnce();
    const call = await hold.reached;
    expect(files(call)).toEqual(names);
    call.onPdfsOmitted!(false);
    hold.release(reply);
    await running;
  }

  it("a PDF the vendor refused is not sent to it again in the conversation: every later request says so at once; sent again, or to another model, it is tried", async () => {
    const { owner, agent, conv } = await owned("refusedonce");
    const line = `[文件：broken.pdf]${PDF_NOT_OPENED}`;
    const broken = pdfOf(5, 0, "once");
    await sendFile(owner, conv, "broken.pdf", broken, "看看");
    await refused(["broken.pdf"], "这份打不开。");
    store.probe.gets = [];
    for (const text of ["那先聊别的", "再说一件事"]) {
      await say(owner, conv, text);
      await answer("好。");
      expect(files(lastCall())).toEqual([]);
      expect(textsOf(lastCall()).slice(0, 2)).toEqual(["看看", line]);
    }
    expect(store.probe.gets).toEqual([]);
    // Another vendor may well open it.
    const use = async (id: string) => expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { model: { source: "site", id } })).status).toBe(200);
    await use("listens");
    await say(owner, conv, "换个模型看看");
    await answer("看到了。");
    expect(files(lastCall())).toEqual(["broken.pdf"]);
    await use("eyes");
    await say(owner, conv, "换回来");
    await answer("好。");
    expect(files(lastCall())).toEqual([]);
    // The person sends it once more: asked for, so tried.
    await sendFile(owner, conv, "broken.pdf", broken, "重新发一次");
    await answer("这次看到了。");
    expect(files(lastCall())).toEqual(["broken.pdf"]);
  });

  it("of several PDFs in a refused request nobody knows which it was: none is held back from the next one", async () => {
    const { owner, conv } = await owned("refusedtwo");
    const attachmentIds = [await upload(owner, conv, "one.pdf", pdfOf(1, 0, "one")), await upload(owner, conv, "two.pdf", pdfOf(2, 0, "two"))];
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/albums`, { attachmentIds, clientTxn: `c${++txn}` })).status).toBe(201);
    await refused(["one.pdf", "two.pdf"], "打不开。");
    expect((await db.query("select attachment_coverage from agent_runs where id = $1", [await latestRunId(db, conv)])).rows[0].attachment_coverage[0].items).toMatchObject([
      { state: "omitted", reason: "read_failed" },
      { state: "omitted", reason: "read_failed" },
    ]);
    await say(owner, conv, "再试试");
    await answer("好。");
    expect(files(lastCall())).toEqual(["one.pdf", "two.pdf"]);
  });

  it("one file sent again and again goes once, at its newest place; the older places say which it is the same as", async () => {
    const { owner, agent, conv } = await owned("again");
    const list = pdfOf(1, 2000, "list");
    const as = (name: string) => sameFileNote("下面", `[文件：${name}]`);
    await sendFile(owner, conv, "list.pdf", list, "第一版");
    await answer("收到。");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    // As large as the others and another file: it goes too.
    await sendFile(owner, conv, "other.pdf", pdfOf(1, 2000, "tsil"));
    await sendFile(owner, conv, "list (1).pdf", list);
    await sendFile(owner, conv, "list (2).pdf", list);
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "有什么不同？");
    await answer("都一样。");
    const call = lastCall();
    expect(files(call)).toEqual(["other.pdf", "list (2).pdf"]);
    expect(textsOf(call)).toEqual(["第一版", `[文件：list.pdf]${as("list (2).pdf")}`, "收到。", `[文件：list (1).pdf]${as("list (2).pdf")}`, "有什么不同？"]);
    const estimate = estimateTokens(call.system) + textsOf(call).reduce((n, t) => n + estimateTokens(t), 0) + 2 * PDF_TOKENS_PER_PAGE;
    expect(await usageInput((await latestRun(owner, conv)).id)).toEqual({ input: estimate, estimated: true });
    // Known for copies by now, the older ones are not read again to say so.
    store.probe.gets = [];
    await say(owner, conv, "好的");
    await answer("嗯。");
    expect(files(lastCall())).toEqual(["other.pdf", "list (2).pdf"]);
    expect(store.probe.gets).toHaveLength(2);
  });
});

describe("reading attachments", () => {
  it("withdrawing a takeover during the attachment read replans before any call or charge", async () => {
    const { owner, conv } = await owned("undoduringread");
    const config = app.deps.config;
    const saved = config.siteModels;
    let reached!: () => void;
    let open!: () => void;
    const reading = new Promise<void>(resolve => { reached = resolve; });
    await sendFile(owner, conv, "pixel.png", PNG);
    held = { opened: new Promise<void>(resolve => { open = resolve; }), reached };
    config.siteModels = saved.map(m => m.id === "eyes" ? { ...m, instead: "mid" } : m);
    try {
      gateway.reply("好");
      const running = app.agentWorker.runOnce();
      await reading;
      config.siteModels = saved;
      open();
      await running;
      expect(gateway.calls.slice(first).map(c => c.upstreamId)).toEqual(["site:eyes"]);
      expect((await db.query("select model from usage_records")).rows).toEqual([{ model: "eyes" }]);
    } finally {
      held = null;
      config.siteModels = saved;
      open();
    }
  });

  it("happens with no transaction open: the owner's message is accepted and a pause answers while a file is being read; the pause then ends the run without a model call", async () => {
    const { owner, agent, conv } = await owned("hang");
    let open!: () => void;
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => (reached = resolve));
    // (Sent before the store hangs: the upload reads a picture once itself, for its metadata — attachments/strip.ts.)
    await sendFile(owner, conv, "pixel.png", PNG, "看图");
    held = { opened: new Promise<void>((resolve) => (open = resolve)), reached };
    try {
      const calls = gateway.calls.length;
      const running = app.agentWorker.runOnce();
      await reading;
      // Both take the conversation's lock; neither waits for the read.
      const later = await say(owner, conv, "还在吗？");
      expect(later.text).toBe("还在吗？");
      expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
      open();
      await running;
      expect(gateway.calls.length).toBe(calls);
      const run = await latestRun(owner, conv);
      expect(run).toEqual({ id: run.id, status: "cancelled", error: "agent_paused", retryable: false });
      expect(await fromAgent(owner, conv, agent.id)).toEqual([]);
      // Never admitted: nothing held, nothing charged.
      expect((await db.query("select source, hold_micro::text as hold from agent_runs where id = $1", [run.id])).rows).toEqual([
        { source: null, hold: "0" },
      ]);
    } finally {
      held = null;
      open();
    }
  });

  it("holds at most 20 MiB of attachments in one call", () => {
    const pdf = (i: number): ContextEntry => ({ role: "user", text: "", attachment: { id: `a${i}`, name: `${i}.pdf`, image: false } });
    const plan = new ContextPlan([0, 1, 2].map(pdf), 100_000_000);
    expect(CALL_ATTACHMENT_MAX_BYTES).toBe(20 * 1024 * 1024);
    const tenMegabytes = new Uint8Array(10 * 1024 * 1024);
    const offered = plan.attachments(false).map(([slot]) => plan.offer(slot, { type: "pdf", data: tenMegabytes }));
    // Newest first: two of 10 MiB fill it; the oldest is named.
    expect(offered).toEqual([true, true, false]);
    expect(plan.bytesLeft).toBe(0);
    expect(plan.build().messages[0]!.parts[0]).toEqual({ type: "text", text: "[文件：0.pdf]" });
  });

  it("another copy of a file shown counts as shown, says so where there is room, and in an album points up to the first", () => {
    const file = (id: string) => ({ id, name: `${id}.pdf`, image: false });
    const album: ContextEntry = { role: "user", text: "", attachments: [file("a"), file("b")], source: { seq: 1, senderId: "u" } };
    const content = { type: "pdf" as const, data: new Uint8Array(1000), pages: 1 };
    const built = (budget: number) => {
      const plan = new ContextPlan([album], budget);
      const shown = plan.offer(0, content, 0);
      plan.sameAs(0, 1, content);
      return { shown, tokens: plan.build().tokens, last: plan.build().messages[0]!.parts.at(-1), states: plan.coverage()[0]!.items.map((i) => i.reason ?? i.state) };
    };
    const roomy = built(10_000);
    expect(roomy).toMatchObject({ shown: true, last: { type: "text", text: `[文件：b.pdf]${sameFileNote("上面", "[文件：a.pdf]")}` }, states: ["shown", "shown"] });
    // No room to say so: never "not shown", which it is not.
    const least = built(PDF_TOKENS_PER_PAGE + 2 * estimateTokens("[文件：a.pdf]"));
    expect(least).toMatchObject({ shown: true, last: { type: "text", text: "[文件：b.pdf]" }, states: ["shown", "shown"] });
    // The one it is the same as is not shown after all: neither is this one.
    expect(built(PDF_TOKENS_PER_PAGE)).toMatchObject({ shown: false, states: ["budget", "budget"] });
  });
});

describe("a reply with no call", () => {
  it("one that started over is followed by a reply to what its owner wrote while it ended", async () => {
    const { owner, conv } = await owned("follow");
    await say(owner, conv, "旧话题的话");
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);
    // The worker's steps by hand, so the owner can write between begin and finish.
    const run = (await app.agentPort.claimNext())!;
    const end = await app.agentPort.begin(run);
    expect(end).toEqual({ status: "cancelled" });
    const later = await say(owner, conv, "新话题的第一句");
    await app.agentPort.finish(run, end as RunEnd, null, { inputChars: 0, outputChars: 0 });
    expect((await db.query("select status, error from agent_runs where id = $1", [run.id])).rows).toEqual([{ status: "cancelled", error: null }]);
    const next = await latestRun(owner, conv);
    expect(next).toMatchObject({ status: "queued" });
    expect((await db.query("select covers_seq::int as c from agent_runs where id = $1", [next.id])).rows).toEqual([{ c: later.seq }]);
    await answer("好的。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "新话题的第一句" }] }]);
  });

  it("a model whose context cannot hold the owner's message fails context_too_small and is not called; retryable, for the persona or the model can be changed", async () => {
    const owner = await signUp(app, "smallctx");
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "small", contextTokens: 16_000 }] }))).json;
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: provider.id, model: "small" }, persona: PERSONA });
    // A window no larger than the output limit makes the model unavailable before planning.
    // Leave one token beside the answer so the route is usable, but the system text leaves
    // no room for the owner's message. Only then is this the planner's refusal.
    const contextTokens = app.deps.config.providerDefaultMaxOutputTokens + 1;
    const changed = await api(app, owner, "PATCH", `/api/providers/${provider.id}`, { models: [{ name: "small", contextTokens }] });
    expect(changed.status).toBe(200);
    expect(changed.json.models[0].effectiveContextTokens).toBe(contextTokens);
    const calls = gateway.calls.length;
    await say(owner, agent.conversationId, "你好");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    const run = await latestRun(owner, agent.conversationId);
    expect(run).toEqual({ id: run.id, status: "failed", error: "context_too_small", retryable: true });
    expect((await db.query("select source, cost_micro::text as cost from usage_records where run_id = $1", [run.id])).rows).toEqual([
      { source: null, cost: "0" },
    ]);
  });

  it("the conversation must have room for the owner's newest message whole, or for 200 tokens of it", async () => {
    // A 2 000-token context, 200 of them for the output, and a persona that leaves under 200 for the conversation: what the system
    // text without the persona leaves, less 130 (a 简 is one token), so the test holds whatever the fixed sentences weigh.
    const bare = estimateTokens(systemPrompt({ name: "roomy_x", persona: "", ownerAppellation: null }, { displayName: "roomy" }, new Date(), "normal", app.deps.config.siteTimezone));
    const { owner, conv } = await owned("roomy", "tiny", { persona: "简".repeat(2000 - 200 - bare - 130) });
    await say(owner, conv, "你好");
    await answer("好。");
    const budget = 2000 - 200 - estimateTokens(lastCall().system);
    expect(budget).toBeGreaterThan(60);
    expect(budget).toBeLessThan(200);

    const calls = gateway.calls.length;
    await say(owner, conv, "长".repeat(300));
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    expect(await latestRun(owner, conv)).toMatchObject({ status: "failed", error: "context_too_small", retryable: true });

    // A message that fits whole is answered (what does not fit before it is left out).
    await say(owner, conv, "短一点：".concat("字".repeat(40)));
    await answer("收到。");
    expect(textsOf(lastCall()).at(-1)).toBe("短一点：".concat("字".repeat(40)));
  });
});

describe("the context budget", () => {
  it("with a 2 000-token context the oldest turns are gone and the newest owner message is there", async () => {
    const { owner, agent, conv } = await owned("tiny", "tiny");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    const sent = Array.from({ length: 10 }, (_, i) => `M${i}:${"字".repeat(196)}`);
    for (const text of sent) await say(owner, conv, text);
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "最后一句");
    await answer("好。");
    const call = lastCall();
    const texts = textsOf(call);
    expect(texts.at(-1)).toBe("最后一句");
    expect(texts).not.toContain(sent[0]);
    // The newest that fit, with no gap.
    const kept = texts.slice(0, -1);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept).toEqual(sent.slice(sent.length - kept.length));
    const used = texts.reduce((n, t) => n + estimateTokens(t), 0);
    const room = Math.floor((2000 - 200 - estimateTokens(call.system)) * (1 - CONTEXT_HEADROOM));
    expect(used).toBeLessThanOrEqual(room);
    expect(used + 200).toBeGreaterThan(room);
  });

  it("the newest owner message alone over the budget is cut from the front", async () => {
    const { owner, conv } = await owned("huge", "tiny");
    await say(owner, conv, `HEAD${"长".repeat(5000)}TAIL`);
    await answer("太长了。");
    const call = lastCall();
    const [text] = textsOf(call);
    expect(text!.startsWith("…")).toBe(true);
    expect(text!.endsWith("TAIL")).toBe(true);
    expect(text).not.toContain("HEAD");
    // It fills the budget: what the context leaves beside the output limit and the system text, less the tenth kept free.
    expect(estimateTokens(text!)).toBe(Math.floor((2000 - 200 - estimateTokens(call.system)) * (1 - CONTEXT_HEADROOM)));
  });

  // An 8 000-token context with 500 for the output: about 6 800 tokens for the conversation; an image counts 1 500.
  it("an older message's attachment goes, leaving its name, before older messages do", async () => {
    const { owner, agent, conv } = await owned("midold", "mid");
    const early = `早${"文".repeat(5399)}`;
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    await say(owner, conv, early);
    await sendFile(owner, conv, "old.png", PNG, "旧图");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "看图");
    await answer("看不清。");
    await say(owner, conv, "比较");
    await answer("比较完了。");
    // The image would fit without the long first message; that message stays, the image is named.
    expect(lastCall().messages).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", text: early },
          { type: "text", text: "旧图" },
          { type: "text", text: "[图片：old.png]" },
          { type: "text", text: "看图" },
        ],
      },
      { role: "assistant", parts: [{ type: "text", text: "看不清。" }] },
      { role: "user", parts: [{ type: "text", text: "比较" }] },
    ]);
  });

  it("the image the owner just sent is kept before older messages", async () => {
    const { owner, agent, conv } = await owned("midnew", "mid");
    await sendFile(owner, conv, "old.png", PNG, "旧图");
    await answer("看到旧图了。");
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/pause`)).status).toBe(200);
    const sent = Array.from({ length: 6 }, (_, i) => `段${i}${"文".repeat(997)}`);
    for (const text of sent) await say(owner, conv, text);
    expect((await api(app, owner, "POST", `/api/agents/${agent.id}/resume`)).status).toBe(200);
    await say(owner, conv, "继续");
    await answer("好的。");
    await sendFile(owner, conv, "new.png", PNG, "比较一下");
    await answer("比较完了。");
    const { messages } = lastCall();
    expect(messages.at(-1)).toEqual({
      role: "user",
      parts: [
        { type: "text", text: "比较一下" },
        { type: "image", mime: "image/png", data: PNG },
      ],
    });
    // Those six lines and the last question share one answer. The newest image still wins
    // outside the half window, but there is no room for that entire exchange beside it. A
    // fragment of the question with the answer would suggest the rest had never been asked.
    expect(messages.length).toBe(1);
  });

  it("in a group the budget is what the system text leaves, its roster included: a full roster still leaves the newest message whole; once a longer persona leaves too little for it, the run fails context_too_small with no call", async () => {
    const [owner, mia, ned] = [await signUp(app, "rosterown"), await signUp(app, "rostermia"), await signUp(app, "rosterned")];
    const g = await group(app, owner, "大群", [mia, ned]);
    const agent = await mustCreateAgent(app, owner, { handle: "roster_bot", model: { source: "site", id: "snug" }, persona: PERSONA });
    expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    for (let i = 1; i <= 40; i++) await seatPerson(app, g, `成员${String(i).padStart(2, "0")}`, 1000 + i);
    await say(mia, g, "@roster_bot 你好");
    await answer("好。");
    const call = lastCall();
    expect(call.system.match(/^- 〔/gm)).toHaveLength(30);
    expect(call.system).toContain("\n……群里还有别的人，这里没有一一列出。\n");
    const [newest] = textsOf(call);
    expect(textsOf(call)).toEqual([`〔${markOf(call)} rostermia｜群成员〕@roster_bot 你好`]);
    const left = 2500 - 200 - estimateTokens(call.system);
    expect(estimateTokens(newest!)).toBeLessThan(left);

    // A persona longer by all but 10 of the tokens left: the system text, roster and all, leaves too little.
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { persona: `${PERSONA}${"简".repeat(left - 10)}` })).status).toBe(200);
    const calls = gateway.calls.length;
    await say(mia, g, "@roster_bot 你好");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.length).toBe(calls);
    expect((await db.query("select status, error from agent_runs where agent_id = $1 order by created_at desc, id limit 1", [agent.id])).rows).toEqual([
      { status: "failed", error: "context_too_small" },
    ]);
  });
});

describe("a persona the Agent proposed", () => {
  const proposalsOf = async (agentId: string) =>
    (await db.query("select status from persona_proposals where agent_id = $1", [agentId])).rows.map((r) => r.status);

  it("is shown to it again in its assistant turn, as the block it wrote, after the reply's text; and is not read as a new one", async () => {
    const { owner, agent, conv } = await owned("proposer");
    await say(owner, conv, "帮我想个设定");
    await answer("好的，我整理了一下。\n<af-intro>读书伙伴</af-intro>\n<af-persona>你是一个陪主人读书的伙伴。</af-persona>");
    expect((await fromAgent(owner, conv, agent.id))[0].text).toBe("好的，我整理了一下。");
    await say(owner, conv, "再活泼一点");
    await answer("好，我再改改。");
    expect(lastCall().messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "帮我想个设定" }] },
      {
        role: "assistant",
        parts: [{ type: "text", text: "好的，我整理了一下。\n\n<af-intro>读书伙伴</af-intro>\n<af-persona>你是一个陪主人读书的伙伴。</af-persona>" }],
      },
      { role: "user", parts: [{ type: "text", text: "再活泼一点" }] },
    ]);
    // Only the new reply was read for a block: the re-rendered one made nothing.
    expect(await proposalsOf(agent.id)).toEqual(["open"]);
  });

  it("from before a new topic is not shown", async () => {
    const { owner, agent, conv } = await owned("topicprop");
    await say(owner, conv, "想个设定");
    await answer("<af-persona>旧话题里的设定。</af-persona>");
    expect(await proposalsOf(agent.id)).toEqual(["open"]);
    expect((await api(app, owner, "POST", `/api/conversations/${conv}/topic`)).status).toBe(201);
    await say(owner, conv, "新话题");
    await answer("好。");
    expect(lastCall().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "新话题" }] }]);
  });

  it("counts toward the budget: a 10 000-character proposal that does not fit is left out with what is older", async () => {
    // An 8 000-token context with 500 for the output.
    const { owner, agent, conv } = await owned("bigprop", "mid");
    await say(owner, conv, "写一份很长的设定");
    const persona = "设".repeat(10_000);
    await answer(`<af-persona>${persona}</af-persona>`);
    expect(await proposalsOf(agent.id)).toEqual(["open"]);
    await say(owner, conv, "收到了吗");
    await answer("收到了。");
    const call = lastCall();
    expect(textsOf(call)).toEqual(["收到了吗"]);
    const budget = 8000 - 500 - estimateTokens(call.system);
    expect(budget).toBeLessThan(10_000);

    // With room for it, it is there in full: the reply had no text of its own (no sentence stands in for it), only the block.
    const roomy = await owned("bigroom", "eyes");
    await say(roomy.owner, roomy.conv, "写一份很长的设定");
    await answer(`<af-persona>${persona}</af-persona>`);
    await say(roomy.owner, roomy.conv, "收到了吗");
    await answer("收到了。");
    expect(textsOf(lastCall())[1]).toBe(`<af-persona>${persona}</af-persona>`);
  });
});

describe("reasoning", () => {
  it("is stored with the reply (at most 32 000 characters) and returned, but never sent to a model again or found by search", async () => {
    const { owner, agent, conv } = await owned("rsn");
    const thought = `思考SECRETTHOUGHT${"想".repeat(40_000)}`;
    await say(owner, conv, "一加一？");
    await answer("二。", { reasoning: thought });
    const [reply] = await fromAgent(owner, conv, agent.id);
    expect(reply.reasoning).toBe(Array.from(thought).slice(0, 32_000).join(""));
    expect((await api(app, owner, "GET", "/api/search?q=SECRETTHOUGHT")).json.messages).toEqual([]);

    await say(owner, conv, "再加一？");
    await answer("三。");
    expect(lastCall().messages).toEqual([
      { role: "user", parts: [{ type: "text", text: "一加一？" }] },
      { role: "assistant", parts: [{ type: "text", text: "二。" }] },
      { role: "user", parts: [{ type: "text", text: "再加一？" }] },
    ]);
    expect(JSON.stringify(lastCall())).not.toContain("SECRETTHOUGHT");
  });

  it("the call carries the Agent's level when the model lists it, else the nearest listed level below it", async () => {
    const { owner, agent, conv } = await owned("lvl", "eyes", { reasoning: "medium" });
    await say(owner, conv, "想一想");
    await answer("想好了。");
    expect(lastCall().reasoning).toBe("medium");
    // A level the model does not (or no longer) offer, e.g. after the site's configuration changed.
    await db.query("update agents set reasoning = 'high' where principal_id = $1", [agent.id]);
    await say(owner, conv, "再想想");
    await answer("又想好了。");
    expect(lastCall().reasoning).toBe("medium");
  });
});

describe("reading files for the model", () => {
  it("decides text by its bytes: valid UTF-8 without NUL and with few control characters", () => {
    const utf8 = (s: string) => new Uint8Array(Buffer.from(s, "utf8"));
    const text = (bytes: Uint8Array, complete: boolean, maxChars: number) => fileText(bytes, complete, maxChars)?.text ?? null;
    // A form feed does not make it binary; like every control character but tab and line breaks it is not passed on.
    expect(text(utf8("hello\r\n\tworld\f"), true, 100)).toBe("hello\r\n\tworld");
    expect(text(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]), true, 100)).toBe("hi");
    expect(text(new Uint8Array([0x68, 0x00, 0x69]), true, 100)).toBeNull();
    expect(text(new Uint8Array([0x68, 0xc3, 0x28]), true, 100)).toBeNull();
    expect(text(utf8(`${"\u001b".repeat(2)}${"x".repeat(98)}`), true, 1000)).toBeNull();
    expect(text(utf8(`\u001b${"x".repeat(99)}`), true, 1000)).toBe("x".repeat(99));
    expect(text(new Uint8Array(0), true, 100)).toBeNull();
    // Cut inside a character: the partial character is dropped, and the text is marked cut.
    const word = utf8("你好");
    expect(fileText(word.subarray(0, 4), false, 100)).toEqual({ text: `你${CUT_MARK}`, chars: 1 });
    expect(fileText(utf8("abcdef"), true, 3)).toEqual({ text: `abc${CUT_MARK}`, chars: 3 });
    expect(fileText(utf8("abc"), true, 3)).toEqual({ text: "abc", chars: 3 });
  });

  it("reads at most what it is allowed, and gives up on a blob that does not come", async () => {
    const stalled: BlobStore = {
      put: async () => ({ size: 0 }),
      get: () => new Promise<Readable>(() => {}),
      delete: async () => {},
    };
    await expect(readPrefix(stalled, "att-x", 10, { timeoutMs: 50 })).rejects.toThrow(/did not arrive/);

    let pulled = 0;
    const endless: BlobStore = {
      ...stalled,
      get: async () =>
        new Readable({
          read() {
            pulled++;
            this.push(Buffer.alloc(1024, 0x61));
          },
        }),
    };
    const read = await readPrefix(endless, "att-y", 5000, { timeoutMs: 1000 });
    expect(read).toMatchObject({ complete: false });
    expect(read!.data.length).toBe(5000);
    expect(pulled).toBeLessThan(20);

    const missing: BlobStore = { ...stalled, get: async () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })) };
    expect(await readPrefix(missing, "att-z", 10, { timeoutMs: 1000 })).toBeNull();
  });
});
