import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { startReading } from "../src/attachments/reading/gate.ts";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { canCheck } from "../src/agents/promise.ts";
import { CLAIM, CLAIM_KNOWN, CLAIM_STOPPED } from "../src/agents/timers/words.ts";
import { besideNote } from "../src/agents/runtime/beside.ts";
import { OPEN_FIRST } from "../src/agents/runtime/context.ts";
import { afterClaim } from "../src/agents/runtime/deliveries.ts";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import { APP_GUIDE } from "../src/agents/tools/index.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { hermetic } from "./errands-b-config.ts";
import { docx } from "./fixtures/reading/make.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const [fast] = JSON.parse(SITE_ENV.SITE_MODELS);
const listens = { ...fast, id: "listens", protocol: "gemini", model: pick("a model that listens", (e) => e.audioIn === true).id };
const ENV = { ...SITE_ENV, SITE_MODELS: JSON.stringify([...JSON.parse(SITE_ENV.SITE_MODELS), listens]), FREE_DAILY_POINTS: "20", IMAGES: JSON.stringify(IMAGES), JUDGE: JSON.stringify(JUDGE) };
const engine: ImageEngine = { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(64, 48) }) };
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic(ENV), models: gateway, judge, agentWorker: false, tools: true, imageEngine: engine });
const asked = "画一棵树";
const first = "这就去画";
const last = "画好了。";
const usage = { inputTokens: 23, outputTokens: 7 };
const clock = { name: "current_time", input: {} };
const promise = () => judge.calls.filter((c) => c.questions.some((q) => q.key === "unkept_b"));

beforeEach(() => {
  judge.calls.length = 0;
  judge.answer(() => ({ unkept_b: 0.7 }));
  gateway.calls.length = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function say(who: Actor, id: string, text: string) {
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: crypto.randomUUID() })).status).toBe(201);
}
async function own(tag = "one", text = asked) {
  const owner = await signUp(app, `pr_${tag}`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const id = agent.conversationId as string;
  await say(owner, id, text);
  return { owner, id, run: await latestRunId(db, id) };
}

/** Read only the counts back into assertions. In particular a broken post must never print the message bodies. */
async function posted(id: string, before: string, after: string) {
  const { rows } = await db.query<{ body: { ack?: boolean; text?: string; attachment?: unknown } }>(
    "select body from messages where conversation_id = $1 and sender_id in (select agent_id from agent_runs where conversation_id = $1)", [id],
  );
  const of = (what: (body: (typeof rows)[number]["body"]) => boolean) => rows.filter((r) => what(r.body)).length;
  return { messages: rows.length, acks: of((b) => b.ack === true), first: of((b) => b.text === before), last: of((b) => b.text === after), pictures: of((b) => b.attachment !== undefined) };
}
/** `who` sends a file with `asked` to their own Agent. The message's place. */
async function sends(who: Actor, id: string, filename: string, type: string, data: Buffer): Promise<number> {
  const upload = await app.inject({
    method: "POST", url: `/api/conversations/${id}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { attachmentId: upload.json().id, text: asked, clientTxn: crypto.randomUUID() });
  expect(sent.status).toBe(201);
  return sent.json.message.seq;
}
const textsOf = (call: (typeof gateway.calls)[number]) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
async function record(run: string, asked: boolean, followed_up = false, acted = false) {
  await vi.waitFor(async () => {
    // (Every record is version nine now: the follow-up's mark on the announcing run's record names no version.)
    const row = (await db.query("select diagnostics->'promise' as events, diagnostics->>'version' as version from agent_runs where id = $1", [run])).rows[0];
    expect(isDeepStrictEqual([row?.version, row?.events], ["9", { asked, followed_up, acted }])).toBe(true);
  });
}

async function work() {
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
}

async function marked(run: string) {
  return (await db.query("select 1 from messages where client_txn = $1 and body ? 'unkept'", [run])).rowCount;
}

describe("a reply that says it will act and ends without doing so", () => {
  it("installs the link at 146 without taking the place of another migration at 145", async () => {
    expect((await db.query("select 1 from pgmigrations where name = '146_reply_follow_up'")).rowCount).toBe(1);
  });

  it("the site can observe, turn the question off or change the measured threshold", () => {
    const reply = (value: object) => hermetic({ REPLY: JSON.stringify(value) }).config.reply;
    expect(hermetic({}).config.reply).toEqual({ unkeptPromise: "on", unkeptPromiseAt: 0.7, promptCache: "on", window: "off" });
    expect(reply({ unkeptPromise: "observe", unkeptPromiseAt: 0.8 })).toMatchObject({ unkeptPromise: "observe", unkeptPromiseAt: 0.8 });
    expect(reply({ unkeptPromise: "off" })?.unkeptPromise).toBe("off");
    expect(() => reply({ unkeptPromise: "yes" })).toThrow();
    expect(() => reply({ unkeptPromiseAt: 1.01 })).toThrow();
  });

  it("only considers replies to people and ordinary turns in a room of Agents", () => {
    // A greeting can offer a portrait, and a private step and an answer can both have a
    // person behind them. Checking just the tool count or just who paid would admit all three.
    const person = { triggered_by: "human", lane: "own", caller_id: "caller", origin_seq: null, greets: false,
      confirms: false, told: false, errand_id: null, errand_step: null, follow_up_of: null };
    const room = { ...person, triggered_by: "agent", caller_id: null, lane: "proactive" };
    expect(canCheck(person, false)).toBe(true);
    expect(canCheck(room, true)).toBe(true);
    expect(canCheck(room, false)).toBe(false);
    for (const step of ["opening", "step", "answer", "report", "extension"]) {
      expect(canCheck({ ...person, errand_id: "work", errand_step: step }, false)).toBe(false);
    }
    for (const change of [{ greets: true }, { confirms: true }, { told: true }, { follow_up_of: "run" }, { errand_id: "work" }]) {
      expect(canCheck({ ...person, ...change }, false)).toBe(false);
      expect(canCheck({ ...room, ...change }, true)).toBe(false);
    }
    expect(canCheck({ ...room, triggered_by: "notice", origin_seq: "1" }, true)).toBe(false);
  });

  it("posts the whole answer and finishes its run before asking even when the judge is slow", async () => {
    const { id, run } = await own();
    const order: string[] = [];
    const off = app.deps.conversations.onMessages((messages) => {
      if (messages.some((m) => m.conversationId === id)) order.push("posted");
    });
    const ask = judge.ask.bind(judge);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(judge, "ask").mockImplementation(async (...args) => {
      const done = await db.query("select 1 from agent_runs where id = $1 and status = 'done' and hold_micro = 0", [run]);
      order.push(done.rowCount ? "asked after settlement" : "asked too soon");
      await waiting;
      return ask(...args);
    });
    judge.answer(() => ({ unkept_b: 0 }));
    gateway.reply(first);
    let returned = false;
    const running = app.agentWorker.runOnce().then(() => { returned = true; });
    try {
      await vi.waitFor(() => expect(order.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(order).toEqual(["posted", "asked after settlement"]));
      expect(returned).toBe(true);
    } finally {
      release();
      await running;
      await app.agentWorker.idle();
      off();
    }
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
    await record(run, true);
  });

  it("gives the Agent a new input turn and settles the picture and the announcement separately", async () => {
    const { id, run } = await own();
    gateway.reply(first, { usage }).callTools([{ name: GENERATE_IMAGE, input: { prompt: "一棵树" } }], { usage }).reply(last, { usage });
    await work();
    expect(gateway.calls.length).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
    const next = await latestRunId(db, id);
    expect(next !== run).toBe(true);
    await work();
    expect(promise().length).toBe(1);
    const question = promise()[0]!;
    expect(question.questions.map((q) => q.key)).toEqual(["unkept_b", CLAIM]);
    const tools = gateway.calls[0]!.tools!;
    const state = JSON.parse(question.state);
    expect(state.person_said === asked && state.agent_reply === first).toBe(true);
    // (Every tool by its measured name; the app's guide has none and is not told: what the question was measured on stays as it was.)
    expect(state.agent_can.length === tools.filter((t) => t.name !== APP_GUIDE).length && state.agent_can.every((s: string) => !/^[a-z_]+$/.test(s))).toBe(true);
    expect(state.tools_used_in_this_reply.length).toBe(0);
    expect(gateway.calls.length).toBe(3);
    const again = gateway.calls[1]!;
    expect(isDeepStrictEqual(again.tools, tools)).toBe(true);
    expect(again.steps?.length ?? 0).toBe(0);
    expect(again.messages.at(-1)?.role).toBe("user");
    // The fresh input already says what is missing and invites the call. The historical
    // correction is for a later reader if this attempt ends without one.
    expect(JSON.stringify(again.messages.at(-1)).includes("没有执行")).toBe(false);
    expect(JSON.stringify(again.messages.at(-1)).includes("上条回复")).toBe(true);
    expect(again.messages.some((m) => m.role === "assistant" && JSON.stringify(m).includes(first))).toBe(true);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 1 });
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'done' and hold_micro = 0", [id])).rowCount).toBe(2);
    expect((await db.query("select input_tokens::int as input, output_tokens::int as output from usage_records where run_id in ($1, $2) order by input_tokens", [run, next])).rows)
      .toEqual([{ input: 23, output: 7 }, { input: 46, output: 14 }]);
    expect(await marked(run)).toBe(0);
    await record(run, true, true, true);
    await record(next, true, true, true);
  });

  it("keeps the fact beside the announcement in history when the next run calls nothing", async () => {
    const { id, run, owner } = await own();
    let leaked = 0;
    const off = app.deps.conversations.onMessages((messages) => {
      leaked += messages.filter((m) => Object.hasOwn(m.body, "unkept")).length;
    });
    try {
      gateway.reply(first).reply(last);
      await work();
      await work();
      expect(promise().length).toBe(1);
      expect(await marked(run)).toBe(1);
      expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
      // Publish the saved body too. The first publication necessarily predates the judgement.
      const saved = (await db.query("select body from messages where client_txn = $1", [run])).rows[0];
      app.deps.conversations.publish({ messages: [saved], conversations: [] }, app.log);
      expect(leaked).toBe(0);
      await record(run, true, true);
      await record(await latestRunId(db, id), true, true);
      judge.answer(() => ({ unkept_b: 0 }));
      await say(owner, id, asked);
      gateway.reply(last);
      await work();
      const messages = gateway.calls.at(-1)!.messages;
      const at = messages.findIndex((m) => m.role === "assistant" && JSON.stringify(m).includes(first));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(messages[at + 1]?.role).toBe("user");
      expect(JSON.stringify(messages[at + 1]).includes("没有执行")).toBe(true);
    } finally {
      off();
    }
  });

  it("an answer that copies the note beside its history is posted without it, and one that quotes such marks keeps them", async () => {
    const { id, owner } = await own();
    gateway.reply(first).reply(last);
    await work();
    await work();
    judge.answer(() => ({ unkept_b: 0 }));
    const note = afterClaim("action").after!;
    for (const [written, kept] of [[`${last}\n${note}`, last], [`${last}${besideNote("别的")}`, `${last}${besideNote("别的")}`]] as const) {
      await say(owner, id, asked);
      gateway.reply(written);
      await work();
      expect(JSON.stringify(gateway.calls.at(-1)!.messages).includes(JSON.stringify(note).slice(1, -1))).toBe(true);
      const said = (await db.query("select body ->> 'text' as text from messages where client_txn = $1", [await latestRunId(db, id)])).rows[0]?.text;
      expect(said === kept).toBe(true);
    }
  });

  it("tells the follow-up that the recording went with the reply it follows, without sending it again", async () => {
    const owner = await signUp(app, "pr_clip");
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "listens" } });
    const id = agent.conversationId as string;
    await sends(owner, id, "a.wav", "audio/wav", wave(1));
    gateway.reply(first).reply(last);
    await work();
    await work();
    expect(gateway.calls.length).toBe(2);
    const clips = (n: number) => gateway.calls[n]!.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio")).length;
    expect([clips(0), clips(1)]).toEqual([1, 0]);
    // The follow-up answers the same call, but the reply before it already had the recording.
    const texts = textsOf(gateway.calls[1]!);
    expect(texts.some((s) => s.includes("a.wav") && s.endsWith("（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）"))).toBe(true);
    expect(texts.some((s) => s.includes("仅收到文件名"))).toBe(false);
  });

  it("a document sent with the question is to be read first in the follow-up too, whose record says that it was not opened", async () => {
    // (The reader of documents runs only on Linux unless a test asks.)
    const reading = (on: boolean) => startReading({ env: on ? { READING_UNBOUNDED: "1" } : {}, platform: "win32", log: { info: () => {}, warn: () => {} } as never });
    expect(await reading(true)).toBe(true);
    try {
      const owner = await signUp(app, "pr_doc");
      const id = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } })).conversationId as string;
      const seq = await sends(owner, id, "合同.docx", "application/octet-stream", docx("<w:p><w:r><w:t>押一付三</w:t></w:r></w:p>"));
      gateway.reply(first).reply(last);
      await work();
      await work();
      expect(await posted(id, first, last)).toMatchObject({ messages: 2, first: 1, last: 1 });
      for (const call of gateway.calls) expect(textsOf(call).join("\n")).toContain(`[文件 〔f1〕：合同.docx]${OPEN_FIRST}`);
      const { rows } = await db.query("select attachment_coverage as files from agent_runs where conversation_id = $1", [id]);
      expect(rows).toEqual([1, 2].map(() => ({ files: [expect.objectContaining({ seq, n: 1, items: [expect.objectContaining({ state: "omitted", reason: "not_opened" })] })] })));
    } finally {
      await reading(false);
    }
  });

  it("keeps the fact if the queued turn cannot run", async () => {
    const { owner, id, run } = await own();
    gateway.reply(first);
    await work();
    const next = await latestRunId(db, id);
    expect(next !== run).toBe(true);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/runs/${next}/stop`)).status).toBe(200);
    expect(await marked(run)).toBe(1);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it.each(["a person writes", "the owner stops the announcement"])("gives up the turn quietly when %s after the worker claims it", async (why) => {
    const { owner, id, run } = await own();
    gateway.reply(first, { usage });
    await work();
    const next = await latestRunId(db, id);
    expect(next !== run).toBe(true);
    // A claim has already made the child running. A check at enqueue or even at claim would miss
    // both events. Put them just before the first locked read and let the real worker end the run:
    // that ending also owns taking the call that waited behind it.
    const begin = app.agentPort.begin.bind(app.agentPort);
    let stopped = 0;
    vi.spyOn(app.agentPort, "begin").mockImplementationOnce(async (...args) => {
      if (why === "a person writes") await say(owner, id, last);
      else stopped = (await api(app, owner, "POST", `/api/conversations/${id}/runs/${run}/stop`)).status;
      return begin(...args);
    });
    await work();
    expect(stopped).toBe(why === "a person writes" ? 0 : 200);
    expect(gateway.calls.length).toBe(1);
    expect((await db.query("select 1 from agent_runs where id = $1 and status = 'cancelled' and error is null and hold_micro = 0", [next])).rowCount).toBe(1);
    expect((await db.query("select 1 from usage_records where run_id = $1 and cost_micro <> 0", [next])).rowCount).toBe(0);
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
    expect(await marked(run)).toBe(1);
    if (why === "a person writes") {
      judge.answer(() => ({ unkept_b: 0 }));
      gateway.reply(last);
      await work();
      expect(gateway.calls.length).toBe(2);
      expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
    }
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("honours Stop on the follow-up itself once its call has begun", async () => {
    const { owner, id } = await own();
    gateway.reply(first);
    await work();
    const next = await latestRunId(db, id);
    const hold = gateway.hang();
    const running = work();
    try {
      await hold.reached;
      expect((await api(app, owner, "POST", `/api/conversations/${id}/runs/${next}/stop`)).status).toBe(200);
      // Stop is polled while the gateway is silent. Releasing it first would race an ordinary empty finish.
      await running;
    } finally {
      hold.release();
    }
    expect((await db.query("select 1 from agent_runs where id = $1 and status = 'stopped' and hold_micro = 0", [next])).rowCount).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
  });

  it("neither invites nor posts another acknowledgement before the result", async () => {
    const { id } = await own();
    gateway.reply(first).callTools([clock], { text: first }).reply(last);
    await work();
    await work();
    const invites = (i: number) => gateway.calls[i]!.system.includes("先用一句很短的话说一声");
    expect(invites(0)).toBe(true);
    expect.soft(invites(1)).toBe(false);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
  });

  it("offers no retry for a failed follow-up and refuses one by id even with automatic retries enabled", async () => {
    const { owner, id } = await own();
    gateway.reply(first).fail("provider_unavailable");
    await work();
    const next = await latestRunId(db, id);
    const limits = app.deps.config.agents;
    const delays = limits.autoRetryDelaysMs;
    try {
      limits.autoRetryDelaysMs = [0];
      await work();
    } finally {
      limits.autoRetryDelaysMs = delays;
    }
    const shown = (await api(app, owner, "GET", `/api/conversations/${id}/run`)).json.run;
    expect(shown.id === next && shown.status === "failed").toBe(true);
    expect.soft(shown.retryable).toBe(false);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/runs/retry`, { runId: next })).status).toBe(400);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1", [id])).rowCount).toBe(2);
  });

  it("posts a follow-up with an unsupported delivery marked without buying a second repair", async () => {
    const { id, run } = await own();
    gateway.reply(first).reply(`${last}[图片：你画的一张图]`);
    await work();
    const next = await latestRunId(db, id);
    await work();
    expect(gateway.calls.length).toBe(2);
    expect(promise().length).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
    expect(await marked(run)).toBe(1);
    expect(await marked(next)).toBe(1);
  });

  it.each(["fails", "refuses"])("keeps the announcement marked when the only tool call %s", async (how) => {
    const { id, run } = await own();
    gateway.reply(first).callTools([clock]).reply(last);
    await work();
    const tool = vi.spyOn(app.agentPort, "tool");
    if (how === "fails") tool.mockRejectedValueOnce(new Error());
    else tool.mockResolvedValueOnce({ output: { error: "refused" } });
    await work();
    expect(tool.mock.calls.length).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
    expect(await marked(run)).toBe(1);
    await record(run, true, true, true);
    await record(await latestRunId(db, id), true, true, true);
  });

  it("keeps the announcement through a refused call and clears it when what a later call returned is told", async () => {
    const { run } = await own();
    gateway.reply(first).callTools([{ name: GENERATE_IMAGE, input: { prompt: asked } }]).callTools([clock]).reply(last);
    await work();
    vi.spyOn(app.agentPort, "tool").mockResolvedValueOnce({ output: { error: "refused" } });
    const extend = app.agentPort.extend.bind(app.agentPort);
    const marks: number[] = [];
    vi.spyOn(app.agentPort, "extend").mockImplementation(async (...args) => {
      marks.push((await marked(run)) ?? 0);
      return extend(...args);
    });
    await work();
    expect(marks).toEqual([1, 1]);
    expect(await marked(run)).toBe(0);
  });

  it("keeps the announcement marked when it only looked something up and the answering round fails", async () => {
    const { run } = await own();
    gateway.reply(first).callTools([clock]).fail("provider_unavailable");
    await work();
    await work();
    expect(await marked(run)).toBe(1);
    await record(run, true, true, true);
  });

  it("keeps the announcement marked when its owner stops the answer to what was looked up before a word of it; one stopped after some words told it", async () => {
    for (const [tag, words, left] of [["before", "", 1], ["after", "现在是", 0]] as const) {
      const { owner, id, run } = await own(tag);
      gateway.reply(first).callTools([clock]);
      const hold = gateway.hangAfter(words, "想想怎么说");
      await work();
      const next = await latestRunId(db, id);
      const running = work();
      await hold.reached;
      expect((await api(app, owner, "POST", `/api/conversations/${id}/runs/${next}/stop`)).status).toBe(200);
      await running;
      hold.release();
      const { rows } = await db.query("select body ->> 'text' as text, body ->> 'reasoning' as thought, body -> 'stopped' as stopped from messages where client_txn = $1", [next]);
      expect([tag, rows]).toEqual([tag, [{ text: words, thought: "想想怎么说", stopped: true }]]);
      expect([tag, await marked(run)]).toEqual([tag, left]);
    }
  });

  it("recognises the picture recovered before the tool could return to the worker", async () => {
    const { id, run } = await own();
    // That process's gateway will never see the answering round. Give it its own script
    // so the next test does not inherit an unanswered tool call.
    const lost = scriptedGateway();
    vi.spyOn(gateway, "stream").mockImplementation(lost.stream);
    lost.reply(first).callTools([{ name: GENERATE_IMAGE, input: { prompt: asked } }]);
    await work();
    // Simulate a lost process between the store and the tool's answer. Recovery has just
    // the committed rows, no worker's memory or diagnostics for this turn.
    const tool = app.agentPort.tool.bind(app.agentPort);
    let recovered = 0;
    vi.spyOn(app.agentPort, "tool").mockImplementationOnce(async (...args) => {
      await tool(...args);
      recovered = await recoverRuns(db, app.deps.config, app.log);
      throw new Error();
    });
    await work();
    expect(recovered).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 0, pictures: 1 });
    expect(await marked(run)).toBe(0);
    await record(run, true, true, true);
  });

  it("clears the announcement when recovery posts the stored picture on its own", async () => {
    const { id, run } = await own();
    gateway.reply(first).callTools([{ name: GENERATE_IMAGE, input: { prompt: asked } }]).reply(last);
    await work();
    vi.spyOn(app.agentPort, "post").mockRejectedValueOnce(new Error("Connection terminated unexpectedly"));
    await work();
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 0, pictures: 1 });
    expect(await marked(run)).toBe(0);
    await record(run, true, true, true);
  });

  it("with a judge available but no tools offered there is no question or reservation", async () => {
    const { run } = await own();
    const tools = app.deps.config.tools;
    const enabled = tools.enabled;
    try {
      tools.enabled = false;
      gateway.reply(first);
      expect(await app.agentWorker.runOnce()).toBe(true);
    } finally {
      tools.enabled = enabled;
    }
    expect(gateway.calls.length).toBe(1);
    expect(gateway.calls[0]!.tools?.length ?? 0).toBe(0);
    expect(promise().length).toBe(0);
    expect((await db.query("select 1 from judge_usage")).rowCount).toBe(0);
    await record(run, false);
  });

  it("asks about the post after its product labels are taken out", async () => {
    const { id } = await own();
    judge.answer(() => ({ unkept_b: 0 }));
    gateway.reply(`${first}〔m12345〕`);
    await work();
    expect(promise().length).toBe(1);
    const reply = JSON.parse(promise()[0]!.state).agent_reply as string;
    const said = (await db.query<{ text: string | null }>("select body ->> 'text' as text from messages where conversation_id = $1", [id])).rows;
    // (Whether they are the same, and never what either is.)
    expect(said.filter((m) => m.text === reply).length).toBe(1);
  });

  it("honours Stop on the posted run while the judge is answering", async () => {
    const { owner, id, run } = await own();
    const ask = judge.ask.bind(judge);
    let stopped = 0;
    vi.spyOn(judge, "ask").mockImplementation(async (...args) => {
      stopped = (await api(app, owner, "POST", `/api/conversations/${id}/runs/${run}/stop`)).status;
      return ask(...args);
    });
    gateway.reply(first);
    await work();
    expect(stopped).toBe(200);
    expect(await latestRunId(db, id) === run).toBe(true);
    expect(gateway.calls.length).toBe(1);
    expect((await db.query("select 1 from agent_runs where id = $1 and status = 'done'", [run])).rowCount).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
  });

  it("asks nothing about a reply that called a tool: the question was measured on replies that called none", async () => {
    const { run, id } = await own();
    const before = "我先看下时间。";
    gateway.callTools([clock], { text: before }).reply(first);
    await work();
    expect(promise().length).toBe(0);
    expect(gateway.calls.length).toBe(2);
    expect(await marked(run)).toBe(0);
    expect(await posted(id, before, first)).toEqual({ messages: 2, acks: 1, first: 1, last: 1, pictures: 0 });
    await record(run, false);
  });

  it.each(["no", "unanswered", "failed", "observe", "off", "threshold", "spent", "slow"])("leaves the post alone when the answer is %s", async (why) => {
    const { id, run } = await own();
    // (Its own twentieth of the site's day used.)
    if (why === "spent") await db.query("insert into judge_usage (day, calls, optional_calls) values ($1::date, $2, $2)", [siteDay(new Date(), app.deps.config.siteTimezone), app.deps.config.judge!.dailyLimit / 20]);
    const mode = app.deps.config.reply.unkeptPromise;
    if (why === "observe" || why === "off") app.deps.config.reply.unkeptPromise = why;
    judge.answer((): ScriptedAnswers | Error | "hang" => why === "slow" ? "hang" : why === "failed" ? new Error() : why === "unanswered" ? {} : { unkept_b: why === "no" ? 0 : why === "threshold" ? 0.699 : 1 });
    gateway.reply(first);
    try {
      await work();
    } finally {
      app.deps.config.reply.unkeptPromise = mode;
    }
    const sent = !["off", "spent"].includes(why);
    expect(await latestRunId(db, id) === run).toBe(true);
    expect(await marked(run)).toBe(0);
    expect(gateway.calls.length).toBe(1);
    expect(promise().length).toBe(Number(sent));
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
    await record(run, sent);
  });

  it("does not take a place after its time ran out waiting for the day's row", async () => {
    const { run } = await own();
    gateway.reply(first);
    const day = siteDay(new Date(), app.deps.config.siteTimezone);
    await db.tx(async (t) => {
      await t.query("insert into judge_usage (day) values ($1::date)", [day]);
      await work();
    });
    // Take the same row again. Any reservation the timed-out caller left on the
    // connection has now had a chance to run. It must still leave the day alone.
    await db.tx(async (t) => {
      expect((await t.query("select calls, optional_calls from judge_usage where day = $1::date for update", [day])).rows).toEqual([{ calls: 0, optional_calls: 0 }]);
    });
    expect(promise().length).toBe(0);
    await record(run, false);
  });

  it("does not spend a judgement when the first call uses up the points", async () => {
    const { run } = await own();
    const free = app.deps.config.freeDailyMicro;
    app.deps.config.freeDailyMicro = 1n;
    try {
      gateway.reply(first, { usage });
      await work();
    } finally {
      app.deps.config.freeDailyMicro = free;
    }
    expect(gateway.calls.length).toBe(1);
    expect(promise().length).toBe(0);
    await record(run, false);
  });

  it.each(["图片：你画的一张图", "你发的文件：a.txt"])("does not repair a copied label twice and remembers an unsupported claim", async (label) => {
    const { run, owner, id } = await own();
    const draft = `${first}[${label}]`;
    gateway.reply(draft).reply(draft);
    await work();
    expect(gateway.calls.length).toBe(2);
    expect(promise().length).toBe(0);
    expect(await marked(run)).toBe(1);
    judge.answer(() => ({ unkept_b: 0 }));
    await say(owner, id, asked);
    gateway.reply(last);
    await work();
    const messages = gateway.calls.at(-1)!.messages;
    const at = messages.findIndex((m) => m.role === "assistant" && JSON.stringify(m).includes(first));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(messages[at + 1]?.role).toBe("user");
    expect(JSON.stringify(messages[at + 1]).includes(label.startsWith("图片") ? "没有发出图片" : "没有发出文件")).toBe(true);
  });

  it("does not judge a clean replacement for a copied label", async () => {
    const { run } = await own();
    gateway.reply("[图片：你画的一张图]").reply(first);
    await work();
    expect(gateway.calls.length).toBe(2);
    expect(promise().length).toBe(0);
    expect(await marked(run)).toBe(0);
  });

  it("answers a member in a group again on the same lane", async () => {
    const a = await signUp(app, "pr_a");
    const b = await signUp(app, "pr_b");
    const agent = await mustCreateAgent(app, a, { handle: "pr_agent", model: { source: "site", id: "fast" } });
    const id = await group(app, a, "群聊", [b, await signUp(app, "pr_c")]);
    expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    const text = "@pr_agent 现在几点？";
    await say(b, id, text);
    gateway.reply(first).callTools([clock]).reply(last);
    await work();
    await work();
    expect(promise().length).toBe(1);
    expect(JSON.parse(promise()[0]!.state).person_said === text).toBe(true);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 0, first: 1, last: 1, pictures: 0 });
    await record(await latestRunId(db, id), true, true, true);
  });

  // Seen on the test site (2026-12-24): after two refused tries the Agent said "12:00 on the 30th, a reminder to hand in the receipt" and had
  // called nothing. The owner relied on a reminder that was in no list.
  describe("a reply that says a reminder stands", () => {
    const said = "12 月 30 日中午 12 点提醒你把押金条交给房东。";
    const asks = () => promise().at(-1)!.questions;
    const stand = (id: string, what: string, over: { seqs?: number[]; state?: string; from?: number; to?: number } = {}) => db.query(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, said_seqs, state, next_at)
       select r.agent_id, r.owner_id, r.conversation_id, n, '{"repeat":"daily","time":"21:00"}', $2, '话', $3, $4, case when $4 = 'on' then now() + interval '1 day' end
         from (select * from agent_runs where conversation_id = $1 limit 1) r, generate_series($5::int, $6::int) n`,
      [id, what, over.seqs ?? [], over.state ?? "on", over.from ?? 1, over.to ?? over.from ?? 1],
    );

    it("which was never set gets the turn that sets it", async () => {
      const { id, run } = await own("claim");
      // (The decision model says that the owner asked for the reminder: what is seen here is that the Agent gets the turn to set it.)
      judge.answer((_, questions) => Object.fromEntries(questions.map((q) => [q.key, q.key === "unkept_b" ? 0.1 : 0.9])));
      gateway.reply(said).callTools([{ name: "timer", input: { do: "set", repeat: "once", in_minutes: 90, what: "押金条" } }]).reply(last);
      await work();
      expect(asks().map((q) => q.key)).toEqual(["unkept_b", CLAIM]);
      expect(await marked(run)).toBe(1);
      await work();
      expect(JSON.stringify(gateway.calls[1]!.messages.at(-1))).toContain("已经安排好、停掉了");
      expect(await posted(id, said, last)).toMatchObject({ messages: 2, first: 1, last: 1 });
      expect((await db.query("select what, state from agent_timers where conversation_id = $1", [id])).rows).toEqual([{ what: "押金条", state: "on" }]);
      await record(run, true, true, true);
    });

    it("is held against those that come: not a paused one, and nothing is asked where one of them cannot be named", async () => {
      judge.answer(() => ({ unkept_b: 0.1 }));
      const { owner, id } = await own("paused");
      const again = async () => { await say(owner, id, asked); gateway.reply(said); await work(); return asks().map((q) => q.key); };
      await stand(id, "提醒背单词", { state: "paused" });
      expect(await again()).toEqual(["unkept_b", CLAIM]);
      await stand(id, "提醒背单词", { from: 2, to: 21 });
      expect(await again()).toEqual(["unkept_b", CLAIM, CLAIM_KNOWN, CLAIM_STOPPED]);
      await stand(id, "提醒背单词", { from: 22 });
      expect(await again()).toEqual(["unkept_b"]);
      // In a group: one whose lines the reply's strictest reader never saw.
      const agent = (await db.query<{ agent_id: string }>("select agent_id from agent_runs where conversation_id = $1 limit 1", [id])).rows[0]!.agent_id;
      const room = await group(app, owner, "群聊", [await signUp(app, "pr_e"), await signUp(app, "pr_f")]);
      expect((await api(app, owner, "POST", `/api/conversations/${room}/members`, { principalId: agent })).status).toBe(201);
      const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [agent])).rows[0]!.handle;
      const there = async () => { await say(owner, room, `@${handle} ${asked}`); gateway.reply(said); await work(); return asks().map((q) => q.key); };
      expect(await there()).toEqual(["unkept_b", CLAIM]);
      await stand(room, "提醒背单词", { seqs: [1_000], from: 31 });
      expect(await there()).toEqual(["unkept_b", CLAIM, CLAIM_KNOWN, CLAIM_STOPPED]);
      await stand(room, "只有主人知道的事", { from: 32 });
      expect(await there()).toEqual(["unkept_b"]);
      expect(judge.calls.some((c) => JSON.stringify(c.questions).includes("只有主人知道的事"))).toBe(false);
    });

    it("asks its other question all the same when the reminders cannot be read", async () => {
      const { unkeptPromise } = await import("../src/agents/promise.ts");
      const got = await unkeptPromise({ db, judge, config: hermetic(ENV).config as never, log: app.log }, { tools: ["timer"], owner: "o", reply: said, used: [], card: false },
        new AbortController().signal, () => false, () => {}, async () => { throw new Error("no answer"); });
      expect(got).toEqual({ action: true, repair: false });
      expect(asks().map((q) => q.key)).toEqual(["unkept_b"]);
    });

    it("and is one of those that do is left alone, as is one nobody could tell from them", async () => {
      const { id, run, owner } = await own("known");
      await stand(id, "提醒背单词");
      judge.answer((_, questions) => Object.fromEntries(questions.map((q) => [q.key, q.key === "unkept_b" || q.key === CLAIM_STOPPED ? 0.1 : 0.9])));
      gateway.reply(said);
      await work();
      expect(asks().map((q) => q.key)).toEqual(["unkept_b", CLAIM, CLAIM_KNOWN, CLAIM_STOPPED]);
      expect(JSON.stringify(asks()[2])).toContain('1. \\"提醒背单词\\", every day at 21:00');
      await record(run, true);
      // Another than the one standing.
      judge.answer((_, questions) => Object.fromEntries(questions.map((q) => [q.key, q.key === CLAIM ? 0.9 : 0.1])));
      await say(owner, id, asked);
      gateway.reply(said);
      await work();
      await record(await firstOf(id), true, true);
    });

    // Seen on the test site (2026-12-27): 「停掉吧」 was answered 「已经停掉」, and nothing had been called.
    it("or that one was stopped, which still stands, gets the turn that stops it", async () => {
      const { id, run } = await own("stopped", "背单词的提醒不用了，停掉吧");
      await stand(id, "提醒背单词");
      judge.answer((_, questions) => Object.fromEntries(questions.map((q) => [q.key, q.key === CLAIM_STOPPED ? 0.9 : 0.1])));
      gateway.reply("好，已经停掉了。").callTools([{ name: "timer", input: { do: "list" } }]).callTools([{ name: "timer", input: { do: "stop", number: 1 } }]).reply("这回真的停了。");
      await work();
      expect(JSON.stringify(asks()[3])).toContain('1. \\"提醒背单词\\", every day at 21:00');
      await work();
      expect((await db.query("select state from agent_timers where conversation_id = $1", [id])).rows).toEqual([{ state: "stopped" }]);
      expect(await marked(run)).toBe(0);
      await record(run, true, true, true);
    });

    it("stays unkept where the turn only listed them and then failed, and is kept once the turn has stopped it, though it failed after", async () => {
      judge.answer((_, questions) => Object.fromEntries(questions.map((q) => [q.key, q.key === CLAIM_STOPPED ? 0.9 : 0.1])));
      const list = { name: "timer", input: { do: "list" } };
      for (const [tag, state, left] of [["listed", "on", 1], ["halted", "stopped", 0]] as const) {
        const { id, run } = await own(tag, "背单词的提醒不用了，停掉吧");
        await stand(id, "提醒背单词");
        gateway.reply("好，已经停掉了。").callTools([list]);
        if (state === "stopped") gateway.callTools([{ name: "timer", input: { do: "stop", number: 1 } }]);
        gateway.fail("provider_unavailable");
        await work();
        await work();
        expect((await db.query("select state from agent_timers where conversation_id = $1", [id])).rows).toEqual([{ state }]);
        expect([tag, await marked(run)]).toEqual([tag, left]);
      }
    });

    it("is not asked about where no reminder can be set", async () => {
      const { run } = await own("none");
      const { unkeptPromise } = await import("../src/agents/promise.ts");
      let claims = 0;
      await unkeptPromise({ db, judge, config: hermetic(ENV).config as never, log: app.log }, { tools: ["current_time"], owner: "o", reply: said, used: [], card: false },
        new AbortController().signal, () => false, () => {}, async () => { claims++; return []; });
      expect(claims).toBe(0);
      expect(run).toBeTruthy();
    });

    /** The newest reply to a message: the one a follow-up was made from. */
    const firstOf = async (id: string) =>
      (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and follow_up_of is null order by created_at desc limit 1", [id])).rows[0]!.id;
  });
});
