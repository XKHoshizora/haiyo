import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { CLAIM } from "../src/agents/timers/words.ts";
import { JudgeError } from "../src/judge/client.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

const JUDGE = { model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const judge = scriptedJudge();
let gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic({
    ...SITE_ENV, CHAT_CHOICES: "on", CHAT_CHOICES_HOLLOW: "on", JUDGE: JSON.stringify(JUDGE), FREE_DAILY_POINTS: "20", AGENT_RUN_TIMEOUT_MS: "1000",
    SITE_MODELS: JSON.stringify([{ ...JSON.parse(SITE_ENV.SITE_MODELS)[0], inputMicroPerToken: 100, outputMicroPerToken: 1000, cachedInputMicroPerToken: 10 }]),
  }),
  models: { stream: (...args) => gateway.stream(...args), listModels: (...args) => gateway.listModels(...args) },
  judge, agentWorker: false, tools: true,
});
const words = "Tap either day below.";
const other = "Discard this.";
const usage = { inputTokens: 21, outputTokens: 9 };
const cached = { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 800, cacheWriteTokens: 150 };
const input = { question: "Which day?", options: ["Sat", "Sun"] };
const card = { name: "offer_choices", input };
/** What a reply was asked about, but whether it says that a reminder stands (reply-promise.test.ts): that goes with `unkept_b` wherever `timer` is offered. */
const keysOf = (c: { questions: ReadonlyArray<{ key: string }> }) => c.questions.map(q => q.key).filter(k => k !== CLAIM);
const checks = () => judge.calls.filter(c => c.questions.some(q => ["unkept_b", "hollow", "pick"].includes(q.key)));
const cardMetrics = (calls: readonly unknown[][]) => calls.filter(([event]) =>
  ["chat_choices_hollow", "chat_choices_pick"].includes((event as { metric: string })?.metric));

beforeEach(() => {
  gateway = scriptedGateway();
  judge.calls.length = 0;
  judge.answer(() => ({ unkept_b: 0, hollow: 0.6, back: 0 }));
});
afterEach(() => {
  vi.restoreAllMocks();
  app.deps.config.chatChoices = "on";
  app.deps.config.chatChoicesHollow = "on";
  app.deps.config.chatChoicesPick = "observe";
  app.deps.config.chatChoicesPickAt = 0.6;
  app.deps.config.reply.unkeptPromise = "on";
});

async function start(expected = words, text = "Saturday or Sunday?") {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { handle: "day_bot", model: { source: "site", id: "fast" } });
  const id = agent.conversationId;
  const base = "/api/conversations/" + id;
  expect((await api(app, owner, "POST", base + "/messages", { text, clientTxn: "ask" })).status).toBe(201);
  const run = await latestRunId(db, id);
  return {
    run, text, stop: () => api(app, owner, "POST", base + "/runs/" + run + "/stop"),
    posts: async () => (await db.query<{ body: { text?: string; card?: unknown; toolCalls?: Array<{ terminal?: boolean }> } }>(
      "select body from messages where conversation_id=$1 and sender_id=$2", [id, agent.id])).rows
      .map(({ body }) => ({ original: body.text === expected, card: "card" in body, terminal: body.toolCalls?.[0]?.terminal ?? null })),
  };
}
async function work() {
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
}

it("both checks act as shipped, each with its own probability threshold", () => {
  expect(hermetic({}).config).toMatchObject({
    chatChoicesHollow: "on", chatChoicesHollowAt: 0.4, chatChoicesPick: "on", chatChoicesPickAt: 0.6,
  });
  expect(hermetic({ CHAT_CHOICES_HOLLOW_AT: "0.93", CHAT_CHOICES_PICK: "on", CHAT_CHOICES_PICK_AT: "0.42" }).config)
    .toMatchObject({ chatChoicesHollowAt: 0.93, chatChoicesPick: "on", chatChoicesPickAt: 0.42 });
  for (const key of ["CHAT_CHOICES_HOLLOW", "CHAT_CHOICES_PICK"]) {
    expect(() => hermetic({ [key]: "yes" })).toThrow();
    for (const bad of ["1.1", "-0.2", "unknown"]) expect(() => hermetic({ [key + "_AT"]: bad })).toThrow();
  }
});

it("holds the original words until the card is accepted and settles both rounds once", async () => {
  const { run, text, posts } = await start();
  const emit = vi.spyOn(app.agentPort, "emit");
  const hold = vi.spyOn(app.agentPort, "extend");
  const real = app.agentPort.tool.bind(app.agentPort);
  let before = -1;
  vi.spyOn(app.agentPort, "tool").mockImplementation(async (...args) => {
    before = (await posts()).length;
    return real(...args);
  });
  gateway.reply(words + "〔m123〕", { reasoning: other, usage }).callTools([card], { text: other, usage });
  await work();
  expect(gateway.calls.length).toBe(2);
  expect(before).toBe(0);
  expect(hold).not.toHaveBeenCalled();
  expect(gateway.calls[1]!.tools?.map(t => t.name)).toEqual([card.name]);
  expect(gateway.calls[1]!.sends?.left).toBe(1);
  expect(gateway.calls[1]!.toolChoice).toBe("required");
  expect(JSON.stringify(gateway.calls[1]!.messages).includes(words)).toBe(true);
  expect(emit.mock.calls.some(([, delta]) => "reset" in delta)).toBe(false);
  expect(emit.mock.calls.map(([, delta]) => delta.text).join("").includes(other)).toBe(false);
  expect(await posts()).toEqual([{ original: true, card: true, terminal: true }]);
  expect(checks().map(keysOf)).toEqual([["unkept_b", "hollow", "pick", "back"]]);
  const state = JSON.parse(checks()[0]!.state);
  expect(state.agent_reply === words && state.person_said === text && !checks()[0]!.state.includes(other)).toBe(true);
  expect((await db.query("select sum(optional_calls)::int as n from judge_usage")).rows).toEqual([{ n: 1 }]);
  expect((await db.query("select input_tokens::int as i, output_tokens::int as o from usage_records where run_id=$1", [run])).rows).toEqual([{ i: 42, o: 18 }]);
  expect((await db.query("select 1 from agent_runs where id=$1 and status='done' and hold_micro=0", [run])).rowCount).toBe(1);
});

it.each([true, false])("posts the first reply once after repairing a choice named only by the person (card accepted %s)", async accepted => {
  app.deps.config.chatChoicesHollow = "off";
  app.deps.config.reply.unkeptPromise = "off";
  app.deps.config.chatChoicesPick = "on";
  const reply = "Choose a day first and I'll plan the trip.";
  const { text, posts } = await start(reply, "Make an itinerary for Saturday or Sunday.");
  judge.answer(() => ({ pick: 0.6 }));
  gateway.reply(reply);
  if (accepted) gateway.callTools([card], { text: other });
  else gateway.reply(other);
  await work();
  expect(checks().map(keysOf)).toEqual([["pick"]]);
  const state = JSON.parse(checks()[0]!.state);
  expect(state.agent_reply === reply && state.person_said === text).toBe(true);
  expect(gateway.calls).toHaveLength(2);
  expect(gateway.calls[1]!.tools?.map(t => t.name)).toEqual([card.name]);
  const line = gateway.calls[1]!.messages.at(-1)!.parts[0]!;
  expect(line.type === "text" && /^[^。！？\n]*offer_choices[^。！？\n]*。$/.test(line.text)).toBe(true);
  expect(await posts()).toEqual([{ original: true, card: accepted, terminal: accepted || null }]);
});

it("uses a single reservation and repair when both card questions pass and logs both scores", async () => {
  app.deps.config.chatChoicesPick = "on";
  const { posts } = await start();
  const info = vi.spyOn(app.log, "info");
  judge.answer(() => ({ hollow: 0.7, back: 0, pick: 0.9 }));
  gateway.reply(words).callTools([card]);
  await work();
  expect(checks().map(keysOf)).toEqual([["unkept_b", "hollow", "pick", "back"]]);
  expect((await db.query("select sum(optional_calls)::int as n from judge_usage")).rows).toEqual([{ n: 1 }]);
  expect(gateway.calls).toHaveLength(2);
  expect(await posts()).toEqual([{ original: true, card: true, terminal: true }]);
  expect(cardMetrics(info.mock.calls)).toEqual([
    [{ metric: "chat_choices_hollow", p: 0.7, threshold: 0.4, yes: 1, enabled: 1, back: 0 }],
    [{ metric: "chat_choices_pick", p: 0.9, threshold: 0.6, yes: 1, enabled: 1 }],
  ]);
});

it.each([
  { why: "the check is off", choices: "on", mode: "off", p: 1, keys: ["unkept_b", "hollow", "back"] },
  { why: "only observing", choices: "on", mode: "observe", p: 1, keys: ["unkept_b", "hollow", "pick", "back"] },
  { why: "below its own threshold", choices: "on", mode: "on", p: 0.799, keys: ["unkept_b", "hollow", "pick", "back"] },
  { why: "the score is missing", choices: "on", mode: "on", p: null, keys: ["unkept_b", "hollow", "pick", "back"] },
  { why: "choices are disabled", choices: "off", mode: "on", p: 1, keys: ["unkept_b"] },
] as const)("does not repair a pick when $why", async ({ choices, mode, p, keys }) => {
  app.deps.config.chatChoices = choices;
  app.deps.config.chatChoicesPick = mode;
  app.deps.config.chatChoicesPickAt = 0.8;
  const { posts } = await start();
  const info = vi.spyOn(app.log, "info");
  judge.answer(() => ({ hollow: 0, back: 0, ...(p === null ? {} : { pick: p }) }));
  gateway.reply(words);
  await work();
  expect(checks().map(keysOf)).toEqual([keys]);
  const metrics = info.mock.calls.map(([event]) => event as Record<string, unknown>).filter(e => e?.metric === "chat_choices_pick");
  expect(metrics).toEqual(keys.some(key => key === "pick") ? [{
    metric: "chat_choices_pick", p: p ?? -1, threshold: 0.8, yes: Number(p === 1), enabled: Number(mode === "on"),
  }] : []);
  expect(gateway.calls).toHaveLength(1);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
});

it("omits both card questions in a group even when the tool was offered", async () => {
  app.deps.config.chatChoicesPick = "on";
  const owner = await signUp(app, "host");
  const member = await signUp(app, "guest");
  const agent = await mustCreateAgent(app, owner, { handle: "day_bot", model: { source: "site", id: "fast" } });
  const id = await group(app, owner, "Trip", [member, await signUp(app, "third")]);
  const base = "/api/conversations/" + id;
  expect((await api(app, owner, "POST", base + "/members", { principalId: agent.id })).status).toBe(201);
  expect((await api(app, member, "POST", base + "/messages", { text: "@day_bot Saturday or Sunday?", clientTxn: "ask" })).status).toBe(201);
  judge.answer(() => ({ hollow: 1, back: 0, pick: 1 }));
  gateway.reply(words);
  await work();
  expect(gateway.calls[0]!.tools?.some(t => t.name === card.name)).toBe(true);
  expect(checks().map(keysOf)).toEqual([["unkept_b"]]);
  expect(gateway.calls).toHaveLength(1);
});

it.each(["text", "error", "invalid", "refusal", "cut", "wrong tool", "stopped"])("keeps just the completed answer after %s", async why => {
  const { run, posts, stop } = await start();
  const real = app.agentPort.tool.bind(app.agentPort);
  const tool = vi.spyOn(app.agentPort, "tool");
  gateway.reply(words, { usage });
  if (why === "text") gateway.reply(other, { usage });
  if (why === "error") gateway.fail("thinking_exhausted", { afterText: other, usage });
  if (why === "invalid") gateway.callTools([{ ...card, input: { ...input, options: ["A", "A"] } }], { usage });
  if (why === "refusal") gateway.refuseTools(other, { usage });
  if (why === "cut") gateway.cut(other);
  if (why === "wrong tool") gateway.callTools([{ name: "current_time", input: {} }], { usage });
  if (why === "stopped") {
    tool.mockImplementationOnce(async (...args) => {
      const result = await real(...args);
      await stop();
      return result;
    });
    gateway.callTools([card], { usage });
  }
  await work();
  expect(checks().length).toBe(1);
  expect(gateway.calls.length).toBe(2);
  expect(tool.mock.calls.some(([, c]) => c.name !== card.name)).toBe(false);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  expect((await db.query("select outcome, output_tokens::int as n from usage_records where run_id=$1", [run])).rows)
    .toEqual([{ outcome: why === "stopped" ? "stopped" : "done", n: why === "cut" ? 9 : 18 }]);
});

it.each(["stop", "error", "timeout"])("keeps the first report and its cache price when the repair ends without usage on %s", async why => {
  const { run, stop, posts } = await start();
  gateway.reply(words, { usage: cached });
  const pending = why === "error" ? null : gateway.hang();
  if (!pending) gateway.fail("provider_unavailable", { afterText: other });
  const done = work();
  if (pending && why === "stop") {
    await pending.reached;
    expect((await stop()).status).toBe(200);
  }
  await done;
  expect(gateway.calls.length).toBe(2);
  expect(gateway.calls[1]!.signal.aborted).toBe(why !== "error");
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  expect((await db.query(`select outcome, estimated, input_tokens::int as i, output_tokens::int as o, cache_read_tokens as r,
    cache_write_tokens as w, cost_micro::int as cost, free_micro::int as charged from usage_records where run_id=$1`, [run])).rows)
    .toEqual([{ outcome: why === "stop" ? "stopped" : "done", estimated: false, i: 1000, o: 100, r: 800, w: 150, cost: 128000, charged: 128000 }]);
});

it("a repair that breaks after its vendor began costs its owner nothing; the vendor's input for it is the site's", async () => {
  const { run, posts } = await start();
  gateway.reply(words, { usage: cached }).fail("provider_unavailable", { begun: { inputTokens: 500, outputTokens: 1 } });
  await work();
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  // The answer 200 × 100 + 800 × 10 + 100 × 1 000 = 128 000; the repair 500 × 100 = 50 000 more in the true cost alone.
  expect((await db.query(`select estimated, input_tokens::int as i, output_tokens::int as o, cost_micro::int as cost, free_micro::int as charged,
    forgiven_micro::int as forgiven from usage_records where run_id=$1`, [run])).rows)
    .toEqual([{ estimated: false, i: 1500, o: 100, cost: 178000, charged: 128000, forgiven: 50000 }]);
});

it("charges a tool refusal without usage for the extra turns but no omitted definitions", async () => {
  const { run, posts } = await start();
  const begin = vi.spyOn(app.agentPort, "begin");
  gateway.reply(words, { usage: cached }).refuseTools(other);
  await work();
  const prepared = await begin.mock.results[0]!.value;
  const prompt = gateway.calls[1]!.messages.at(-1)!.parts[0]!;
  if (!("call" in prepared) || prompt.type !== "text") throw new Error();
  const i = cached.inputTokens + prepared.inputChars + estimateTokens(words + prompt.text, prepared.toolRun!.ratio);
  const o = cached.outputTokens + estimateTokens(other);
  expect((await db.query(`select estimated, input_tokens::int as i, output_tokens::int as o, cache_read_tokens as r,
    cache_write_tokens as w, cost_micro::int as cost from usage_records where run_id=$1`, [run])).rows)
    .toEqual([{ estimated: true, i, o, r: 800, w: 150, cost: (i - 800) * 100 + 800 * 10 + o * 1000 }]);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
});

it("honours Stop while waiting for the shared decision without spending another unit", async () => {
  const { run, stop, posts } = await start();
  const ask = judge.ask.bind(judge);
  vi.spyOn(judge, "ask").mockImplementationOnce(async (...args) => {
    const answer = await ask(...args);
    await stop();
    return answer;
  });
  gateway.reply(words, { usage });
  await work();
  expect(checks().length).toBe(1);
  expect(gateway.calls.length).toBe(1);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  expect((await db.query("select outcome, output_tokens::int as n from usage_records where run_id=$1", [run])).rows).toEqual([{ outcome: "stopped", n: 9 }]);
});

it.each([true, false])("marks the unkept action without a third call when both answers are yes (card accepted %s)", async accepted => {
  const { run, posts } = await start();
  judge.answer(() => ({ unkept_b: 1, hollow: 1, back: 0 }));
  gateway.reply(words);
  if (accepted) gateway.callTools([card]);
  else gateway.reply(other);
  await work();
  expect(checks().length).toBe(1);
  expect(gateway.calls.length).toBe(2);
  expect((await db.query("select 1 from agent_runs where follow_up_of=$1", [run])).rowCount).toBe(0);
  expect(await posts()).toEqual([{ original: true, card: accepted, terminal: accepted || null }]);
  expect((await db.query("select 1 from messages where client_txn=$1 and body->>'unkept'='action'", [run])).rowCount).toBe(1);
});

it.each(["on", "observe"] as const)("asks as optional and returns an unsent judgement in %s mode", async mode => {
  const { posts } = await start();
  app.deps.config.chatChoicesHollow = mode;
  const ask = vi.spyOn(judge, "ask");
  judge.answer(() => new JudgeError("busy"));
  gateway.reply(words);
  await work();
  expect(ask.mock.calls.map(c => c[4])).toEqual([true]);
  expect((await db.query("select calls, optional_calls from judge_usage")).rows).toEqual([{ calls: 0, optional_calls: 0 }]);
  expect(gateway.calls.length).toBe(1);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
});

it.each(["observe", "off", "low", "earlier", "unsaid", "failed", "spent", "accepted", "acted", "truncated"])("does not repair when %s", async why => {
  const { posts } = await start();
  if (why === "observe" || why === "off") app.deps.config.chatChoicesHollow = why;
  if (why === "low") judge.answer(() => ({ hollow: 0.399, back: 0 }));
  // The reply points back at an earlier card (BACK_AT 0.7), or the judge said nothing about that: the tap it names may exist.
  if (why === "earlier") judge.answer(() => ({ hollow: 1, back: 0.7 }));
  if (why === "unsaid") judge.answer(() => ({ hollow: 1 }));
  if (why === "failed") judge.answer(() => new Error());
  if (why === "spent") await db.query("insert into judge_usage (day,calls,optional_calls) values ($1,50,50)", [siteDay(new Date(), app.deps.config.siteTimezone)]);
  if (why === "accepted") gateway.callTools([card], { text: words });
  else {
    if (why === "acted") gateway.callTools([{ name: "current_time", input: {} }]);
    gateway.reply(words, { truncated: why === "truncated" });
  }
  await work();
  expect(gateway.calls.length).toBe(why === "acted" ? 2 : 1);
  expect(checks().flatMap(keysOf)).toEqual(
    ["spent", "acted", "accepted", "truncated"].includes(why) ? [] : why === "off" ? ["unkept_b", "pick"] : ["unkept_b", "hollow", "pick", "back"]);
  expect(await posts()).toMatchObject([{ original: true, card: why === "accepted" }]);
});

it("still checks the card alone with the action question disabled", async () => {
  const { posts } = await start();
  app.deps.config.reply.unkeptPromise = "off";
  gateway.reply(words).callTools([card]);
  await work();
  expect(checks().map(keysOf)).toEqual([["hollow", "pick", "back"]]);
  expect(await posts()).toEqual([{ original: true, card: true, terminal: true }]);
});

it("uses the shared judgement to queue an ordinary action after settlement", async () => {
  const { run } = await start();
  judge.answer(() => ({ unkept_b: 1, hollow: 0, back: 0 }));
  gateway.reply(words);
  await work();
  expect(checks().map(keysOf)).toEqual([["unkept_b", "hollow", "pick", "back"]]);
  expect((await db.query("select 1 from agent_runs where follow_up_of=$1 and status='queued'", [run])).rowCount).toBe(1);
});

it("observes both card questions after posting and reports only numbers", async () => {
  app.deps.config.chatChoicesHollow = "observe";
  judge.answer(() => ({ hollow: 0.6, back: 0, pick: 1 }));
  const { posts } = await start();
  const info = vi.spyOn(app.log, "info");
  const ask = judge.ask.bind(judge);
  let count = -1;
  vi.spyOn(judge, "ask").mockImplementation(async (...args) => {
    count = (await posts()).length;
    return ask(...args);
  });
  gateway.reply(words);
  await work();
  expect(count).toBe(1);
  expect(gateway.calls).toHaveLength(1);
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  expect(cardMetrics(info.mock.calls)).toEqual([
    [{ metric: "chat_choices_hollow", p: 0.6, threshold: 0.4, yes: 1, enabled: 0, back: 0 }],
    [{ metric: "chat_choices_pick", p: 1, threshold: 0.6, yes: 1, enabled: 0 }],
  ]);
});

it("posts only the original words when Stop wins the posting lock during a repair", async () => {
  const { stop, posts, run } = await start();
  const post = app.agentPort.post.bind(app.agentPort);
  vi.spyOn(app.agentPort, "post").mockImplementationOnce(async (...args) => {
    await stop();
    return post(...args);
  });
  gateway.reply(words, { usage }).callTools([card], { usage });
  await work();
  expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
  expect((await db.query("select outcome,output_tokens::int as n from usage_records where run_id=$1", [run])).rows).toEqual([{ outcome: "stopped", n: 18 }]);
});

it("allows the last spend to pass the allowance without waiting for another hold", async () => {
  const { run, posts } = await start();
  const allowance = app.deps.config.freeDailyMicro;
  try {
    app.deps.config.freeDailyMicro = 1n;
    gateway.reply(words, { usage }).callTools([card], { usage });
    await work();
  } finally {
    app.deps.config.freeDailyMicro = allowance;
  }
  expect(checks().length).toBe(1);
  expect(gateway.calls.length).toBe(2);
  expect(await posts()).toEqual([{ original: true, card: true, terminal: true }]);
  expect((await db.query("select cost_micro::int as cost from usage_records where run_id=$1", [run])).rows).toEqual([{ cost: 22200 }]);
});

it.each(["thinking", "tool deadline", "call deadline"])("keeps the original deadline rules during a long card call (%s)", async why => {
  const thinking = why === "thinking";
  const { posts } = await start();
  const begin = app.agentPort.begin.bind(app.agentPort);
  vi.spyOn(app.agentPort, "begin").mockImplementationOnce(async (...args) => {
    const plan = await begin(...args);
    if (thinking && "call" in plan) plan.call.reasoning = "high";
    return plan;
  });
  // Only model thinking may outlast the tool clock. Neither call has reached the ceiling.
  const now = Date.now;
  const limit = why === "call deadline" ? app.deps.config.agentRunTimeoutMs : app.deps.config.tools.runTimeoutMs;
  vi.spyOn(Date, "now").mockImplementation(() => now() + (gateway.calls.length === 2 ? limit + 1 : 0));
  gateway.reply(words).callTools([card]);
  await work();
  expect(gateway.calls.length).toBe(2);
  if (thinking) {
    expect(gateway.calls[1]?.toolChoice).toBeUndefined();
    expect(await posts()).toEqual([{ original: true, card: true, terminal: true }]);
  } else expect(await posts()).toEqual([{ original: true, card: false, terminal: null }]);
});
