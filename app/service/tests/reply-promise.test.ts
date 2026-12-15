import { isDeepStrictEqual } from "node:util";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GENERATE_IMAGE } from "../src/agents/tools/image.ts";
import type { ImageEngine } from "../src/images/engine.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const ENV = { ...SITE_ENV, FREE_DAILY_POINTS: "20", IMAGES: JSON.stringify(IMAGES), JUDGE: JSON.stringify(JUDGE) };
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
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: "promise" })).status).toBe(201);
}
async function own(tag = "one") {
  const owner = await signUp(app, `pr_${tag}`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const id = agent.conversationId as string;
  await say(owner, id, asked);
  return { owner, id, run: await latestRunId(db, id) };
}

/** Read only the counts back into assertions. In particular a broken post must never print the message bodies. */
async function posted(id: string, before: string, after: string) {
  return (await db.query(
    `select count(*)::int as messages, count(*) filter (where body->>'ack' = 'true')::int as acks,
            count(*) filter (where body->>'text' = $2)::int as first, count(*) filter (where body->>'text' = $3)::int as last,
            count(*) filter (where body->'attachment' is not null)::int as pictures
       from messages where conversation_id = $1 and sender_id in (select agent_id from agent_runs where conversation_id = $1)`,
    [id, before, after],
  )).rows[0];
}
async function record(run: string, asked: boolean, continued = false, acted = false) {
  await vi.waitFor(async () => {
    const row = (await db.query("select diagnostics->'promise' as events from agent_runs where id = $1", [run])).rows[0];
    expect(isDeepStrictEqual(row?.events, { asked, continued, acted })).toBe(true);
  });
}

describe("a reply that said it would act and stopped", () => {
  it.each([false, true])("a negative judgement adds only its reservation, even after a tool round (%s)", async (withTool) => {
    // Count at the socket as errands-b-quiet does. Exclude exactly one transaction by its statements,
    // so an extra lookup of either speaker's words anywhere in the reply would fail this comparison.
    judge.answer(() => ({ unkept_b: 0 }));
    async function measured(mode: "on" | "off") {
      const { run } = await own(mode);
      await app.realtime.idle();
      const statements: string[] = [];
      const query = pg.Client.prototype.query;
      const previous = app.deps.config.reply.unkeptPromise;
      app.deps.config.reply.unkeptPromise = mode;
      pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
        const q = args[0] as string | { text: string };
        statements.push(typeof q === "string" ? q : q.text);
        return (query as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof query;
      try {
        if (withTool) gateway.callTools([clock]);
        gateway.reply(last);
        expect(await app.agentWorker.runOnce()).toBe(true);
        await app.realtime.idle();
        await new Promise((r) => setTimeout(r, 50));
      } finally {
        pg.Client.prototype.query = query;
        app.deps.config.reply.unkeptPromise = previous;
      }
      await record(run, mode === "on");
      return statements;
    }
    const before = await measured("off");
    const after = await measured("on");
    expect(promise().length).toBe(1);
    const at = after.findIndex((s) => s.includes("from friend_judge_usage"));
    expect(at).toBeGreaterThan(1);
    const reservation = after.splice(at - 2, 7);
    expect(reservation.map((s, i) => s.includes(["begin", "pg_advisory_xact_lock", "from friend_judge_usage", "from judge_usage",
      "insert into friend_judge_usage", "insert into judge_usage", "commit"][i]!))).toEqual(Array(7).fill(true));
    expect(after.length).toBe(before.length);
    expect(isDeepStrictEqual(after.sort(), before.sort())).toBe(true);
  });

  it("the site can observe, turn the question off or change the measured threshold", () => {
    const reply = (value: object) => hermetic({ REPLY: JSON.stringify(value) }).config.reply;
    expect(hermetic({}).config.reply).toEqual({ unkeptPromise: "on", unkeptPromiseAt: 0.7 });
    expect(reply({ unkeptPromise: "observe", unkeptPromiseAt: 0.8 })).toEqual({ unkeptPromise: "observe", unkeptPromiseAt: 0.8 });
    expect(reply({ unkeptPromise: "off" })?.unkeptPromise).toBe("off");
    expect(() => reply({ unkeptPromise: "yes" })).toThrow();
    expect(() => reply({ unkeptPromiseAt: 1.01 })).toThrow();
  });

  it("the words arrive before the drawing, the picture arrives with the answer and the three rounds settle once", async () => {
    const { id, run, owner } = await own();
    let acks = 0;
    const tool = app.agentPort.tool.bind(app.agentPort);
    vi.spyOn(app.agentPort, "tool").mockImplementation(async (...args) => {
      acks = (await posted(id, first, last)).acks;
      return tool(...args);
    });
    gateway.reply(first, { usage }).callTools([{ name: GENERATE_IMAGE, input: { prompt: "一棵树" } }], { usage }).reply(last, { usage });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(promise().length).toBe(1);
    const question = promise()[0]!;
    expect(question.questions.length).toBe(1);
    const tools = gateway.calls[0]!.tools!;
    const table: Record<string, string> = { generate_image: "画图", search_web: "联网搜索", search_messages: "查聊天记录", send_file: "写文件并发送", read_file: "读文件", current_time: "看时间" };
    expect(isDeepStrictEqual(JSON.parse(question.state), {
      agent_can: tools.map((t) => table[t.name] ?? t.name), person_said: asked, agent_reply: first, tools_used_in_this_reply: [],
    })).toBe(true);
    expect(gateway.calls.length).toBe(3);
    const [start, again, answer] = gateway.calls;
    expect(isDeepStrictEqual(again!.tools, tools)).toBe(true);
    expect(again!.system.startsWith(start!.system + "\n\n")).toBe(true);
    expect(again!.system.slice(start!.system.length).trim().split("\n").length).toBe(1);
    expect(JSON.stringify(again!.steps).includes(first)).toBe(true);
    expect(answer!.system === start!.system).toBe(true);
    expect(acks).toBe(1);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 1, first: 1, last: 1, pictures: 1 });
    expect((await db.query("select count(*)::int as n from agent_runs where conversation_id = $1 and status = 'done' and hold_micro = 0", [id])).rows).toEqual([{ n: 1 }]);
    expect((await db.query("select input_tokens::int as input, output_tokens::int as output from usage_records where run_id = $1", [run])).rows).toEqual([{ input: 69, output: 21 }]);
    expect((await db.query("select guard_calls from friend_judge_usage where owner_id = $1", [owner.id])).rows).toEqual([{ guard_calls: 1 }]);
    expect((await db.query("select calls from judge_usage")).rows).toEqual([{ calls: 1 }]);
    await record(run, true, true, true);
  });

  it("a second promise is posted after the acknowledgement without a third turn", async () => {
    const { id, run } = await own();
    const again = "请稍等，我马上画。";
    gateway.reply(first).reply(again);
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(2);
    expect(promise().length).toBe(1);
    expect(await posted(id, first, again)).toEqual({ messages: 2, acks: 1, first: 1, last: 1, pictures: 0 });
    await record(run, true, true);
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

  it("a stop after sending the question counts it and never starts another turn", async () => {
    const { run } = await own();
    judge.answer(() => {
      app.agentPort.stopAsked(run);
      return "hang";
    });
    gateway.reply(first);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(promise().length).toBe(1);
    expect(gateway.calls.length).toBe(1);
    await record(run, true);
  });

  it("an earlier tool and its acknowledgement stand when the next ending makes a promise", async () => {
    const { run, id } = await own();
    const before = "我先看下时间。";
    const after = "这次先不画了。";
    gateway.callTools([clock], { text: before }).reply(first).reply(after);
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(3);
    expect(promise().length).toBe(1);
    expect(JSON.parse(promise()[0]!.state).agent_reply === first).toBe(true);
    expect(gateway.calls[2]!.steps!.map((s) => s.results.length)).toEqual([1, 0]);
    expect(await posted(id, before, `${first}\n\n${after}`)).toEqual({ messages: 2, acks: 1, first: 1, last: 1, pictures: 0 });
    await record(run, true, true);
  });

  it.each(["no", "unanswered", "failed", "observe", "off", "threshold", "spent", "hold"])("the original answer stands when the judgement or hold does not continue it (%s)", async (why) => {
    const { id, run, owner } = await own();
    if (why === "spent") await db.query("insert into friend_judge_usage (owner_id, day, guard_calls) values ($1, (now() at time zone $2)::date, $3)", [owner.id, app.deps.config.siteTimezone, app.deps.config.friends.judgePerOwnerDay]);
    if (why === "hold") vi.spyOn(app.agentPort, "extend").mockResolvedValue("final");
    const mode = app.deps.config.reply.unkeptPromise;
    if (why === "observe" || why === "off") app.deps.config.reply.unkeptPromise = why;
    judge.answer((): ScriptedAnswers | Error => why === "failed" ? new Error() : why === "unanswered" ? {} : { unkept_b: why === "no" ? 0 : why === "threshold" ? 0.699 : 1 });
    gateway.reply(first);
    try {
      await app.agentWorker.runOnce();
    } finally {
      app.deps.config.reply.unkeptPromise = mode;
    }
    const sent = why !== "off" && why !== "spent";
    expect(gateway.calls.length).toBe(1);
    expect(promise().length).toBe(Number(sent));
    expect(await posted(id, first, last)).toEqual({ messages: 1, acks: 0, first: 1, last: 0, pictures: 0 });
    await record(run, sent);
  });

  it("a group keeps the acknowledgement and the answer with no speaker label in the question", async () => {
    const a = await signUp(app, "pr_a");
    const b = await signUp(app, "pr_b");
    const agent = await mustCreateAgent(app, a, { handle: "pr_agent", model: { source: "site", id: "fast" } });
    const id = await group(app, a, "群聊", [b, await signUp(app, "pr_c")]);
    expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    const text = "@pr_agent 现在几点？";
    await say(b, id, text);
    gateway.reply(first).callTools([clock]).reply(last);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(promise().length).toBe(1);
    expect(JSON.parse(promise()[0]!.state).person_said === text).toBe(true);
    expect(await posted(id, first, last)).toEqual({ messages: 2, acks: 1, first: 1, last: 1, pictures: 0 });
    await record(await latestRunId(db, id), true, true, true);
  });
});
