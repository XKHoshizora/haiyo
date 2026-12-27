import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { TIMER, TIMER_QUESTION } from "../src/agents/timers/words.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { SiteRest } from "../src/models/site-rest.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * What a timer promised is made although its first try failed (README "Automatic retry", "An Agent's timers"): a timed reply that failed
 * for a passing reason, or was lost with the process, is tried again as any reply is, from the same fact (`agent_runs.timed`); a moment is
 * posted at most once; and when nothing more is tried its owner's page says that it was not made. The retries here wait for nothing
 * (`autoRetryDelaysMs` zero: how long a retry waits is tests/auto-retry.test.ts's). The owner lives in Shanghai.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const NOW = new Date("2026-12-16T06:05:00Z");
/** The clock of what an owner does with a timer: each test begins at `NOW`. */
let now = NOW;
const { app, db } = useApp({
  env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai", JUDGE: JSON.stringify(JUDGE), AGENTS: JSON.stringify({ autoRetryDelaysMs: [0, 0] }) },
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
  timersNow: () => now,
});
beforeEach(() => {
  now = NOW;
  judge.answer(() => ({ [TIMER_QUESTION.key]: 0.95 }));
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const PILLS = { do: "set", repeat: "daily", time: "21:00", what: "吃药" };
const MOM = { do: "set", repeat: "once", date: "2026-12-16", time: "21:00", what: "给妈妈打电话" };
/** 21:00 in Shanghai on the 16th, and a day later. */
const NINE = new Date("2026-12-16T13:00:01Z");
const NEXT_NINE = new Date("2026-12-17T13:00:01Z");

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tr${++txn}` });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};
async function owned(name: string, handle?: string) {
  const owner = await signUp(app, name);
  await db.query(
    "insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone",
    [owner.id],
  );
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。", ...(handle ? { handle } : {}) });
  return { owner, agent, conv: agent.conversationId as string };
}
type Where = Awaited<ReturnType<typeof owned>>;
/** The owner asks for a timer and the Agent sets it; the message's seq. */
async function sets(w: Pick<Where, "owner" | "conv">, text: string, call: Record<string, unknown>): Promise<number> {
  const seq = await say(w.owner, w.conv, text);
  gateway.callTools([{ name: TIMER, input: call }]).reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return seq;
}
const runsOf = async (agentId: string) =>
  (
    await db.query<{ id: string; status: string; error: string | null; auto_attempt: number; timed: any; calls: string[] }>(
      "select id, status, error, auto_attempt, timed, call_seqs::text[] as calls from agent_runs where agent_id = $1 and triggered_by = 'timed' order by created_at, auto_attempt",
      [agentId],
    )
  ).rows;
const statuses = async (agentId: string) => (await runsOf(agentId)).map((r) => [r.status, r.auto_attempt]);
/** What the timers posted, in order. */
const posted = async (w: Pick<Where, "owner" | "conv">): Promise<string[]> =>
  (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages
    .filter((m: { timed?: unknown }) => m.timed !== undefined)
    .map((m: { text: string }) => m.text);
/** The one timer as its owner's page shows it. */
const page = async (w: Pick<Where, "owner" | "agent">) => (await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/timers`)).json.timers[0] as Record<string, unknown>;
const port = () => app.agentPort as DbAgentPort;
/** The message of run `runId` stands, as its post commits it, and the process went before the run's end was written. */
const postedAs = (w: Where, runId: string, text: string) =>
  db.query(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body, client_txn)
     select $1, c.seq, $2, 'text', jsonb_build_object('text', $4::text, 'timed', jsonb_build_object('id', r.timed ->> 'id', 'at', r.timed ->> 'at')), r.id::text
       from c, agent_runs r where r.id = $3`,
    [w.conv, w.agent.id, runId, text],
  );

describe("a timer's reply that failed for a passing reason", () => {
  it("is tried again by itself, from the same fact, and comes: the page never says it was not made", async () => {
    const w = await owned("trt_passing");
    await sets(w, "今晚九点提醒我给妈妈打电话", MOM);
    expect(await app.timers.tick(NINE)).toBe(1);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [first, second] = await runsOf(w.agent.id);
    expect([first!.status, second?.status, second?.auto_attempt]).toEqual(["failed", "queued", 1]);
    expect(second!.timed).toEqual(first!.timed);
    expect(second!.calls).toEqual([]);
    expect(await page(w)).toMatchObject({ state: "done", missed: null, outcome: "pending" });

    gateway.reply("该给妈妈打电话了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const asked = gateway.calls.at(-1)!.messages.at(-1)!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
    expect(asked).toContain("「今晚九点提醒我给妈妈打电话」");
    expect(await posted(w)).toEqual(["该给妈妈打电话了。"]);
    expect(await page(w)).toMatchObject({ state: "done", missed: null, outcome: "posted" });
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("when every try failed, the page says it was not made — and not before the last one has", async () => {
    const w = await owned("trt_all");
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    expect(await app.timers.tick(NINE)).toBe(1);
    for (const missed of [null, null, "failed"]) {
      gateway.fail("provider_unavailable", { status: 503 });
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await page(w)).toMatchObject({ state: "on", missed });
    }
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["failed", 1],
      ["failed", 2],
    ]);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("a reason that does not pass is not tried again: the page says it at once", async () => {
    const w = await owned("trt_refused");
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    await app.timers.tick(NINE);
    gateway.fail("provider_unavailable", { status: 400 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await statuses(w.agent.id)).toEqual([["failed", 0]]);
    expect(await page(w)).toMatchObject({ missed: "failed" });
  });

  it("moves to the site model's backup, as any reply does", async () => {
    const w = await owned("trt_backup");
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    const config = { ...app.deps.config, siteModels: app.deps.config.siteModels.map((m) => (m.id === FAST.id ? { ...m, standIn: "thinker" } : m)) };
    config.siteRest = new SiteRest(config);
    const { db: pool, conversations, reads, blobs } = app.deps;
    const other = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox: null });
    const worker = createAgentWorker({
      port: other,
      models: config.siteRest.watch(gateway),
      runTimeoutMs: config.agentRunTimeoutMs,
      callCeilingMs: config.modelCallCeilingMs,
      maxRunsInFlight: 1,
      background: false,
      log: app.log,
      tools: config.tools,
    });
    await app.timers.tick(NINE);
    // (The site's own account with it is empty: no passing reason in itself, tried again because there is another model to try.)
    gateway.fail("provider_unpaid", { status: 402 });
    expect(await worker.runOnce()).toBe(true);
    gateway.reply("该吃药了。");
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.slice(-2).map((c) => c.upstreamId)).toEqual(["site:fast", "site:thinker"]);
    expect(await posted(w)).toEqual(["该吃药了。"]);
  });

  it("in a group: its members are told nothing of the failure or the retry", async () => {
    const w = await owned("trt_group", "trtgroup");
    const member = await signUp(app, "trt_group_m");
    const conv = await group(app, w.owner, "打卡群", [member, await signUp(app, "trt_group_n")]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${conv}/members`, { principalId: w.agent.id })).status).toBe(201);
    await sets({ owner: w.owner, conv }, "@trtgroup 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "打卡" });
    expect(await app.timers.tick(NINE)).toBe(1);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["queued", 1],
    ]);
    expect((await api(app, member, "GET", `/api/conversations/${conv}/runs`)).json.runs.filter((r: { state: string }) => r.state === "unavailable")).toEqual([]);
    gateway.reply("打卡啦。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted({ owner: member, conv })).toEqual(["打卡啦。"]);
  });
});

describe("a timer's reply lost with the process", () => {
  it("is tried again after the restart, and the moment comes once", async () => {
    const w = await owned("trt_lost");
    await sets(w, "今晚九点提醒我给妈妈打电话", MOM);
    await app.timers.tick(NINE);
    expect(await port().claimNext()).not.toBeNull();
    expect(await recoverRuns(db, app.deps.config, app.log)).toBe(1);
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["queued", 1],
    ]);
    expect(await page(w)).toMatchObject({ missed: null, outcome: "pending" });
    gateway.reply("该给妈妈打电话了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(w)).toEqual(["该给妈妈打电话了。"]);
    expect(await page(w)).toMatchObject({ missed: null, outcome: "posted" });
  });

  it("the last try lost too: the page says it was not made", async () => {
    const w = await owned("trt_lost_all");
    await sets(w, "今晚九点提醒我给妈妈打电话", MOM);
    await app.timers.tick(NINE);
    for (let i = 0; i < 3; i++) {
      expect(await port().claimNext()).not.toBeNull();
      expect(await recoverRuns(db, app.deps.config, app.log)).toBe(1);
    }
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["failed", 1],
      ["failed", 2],
    ]);
    expect(await page(w)).toMatchObject({ state: "done", missed: "failed", outcome: null });
  });

  it("its reply already posted when the process went: that is its answer, nothing is made again and the page says it came", async () => {
    const w = await owned("trt_lost_posted");
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    await app.timers.tick(NINE);
    gateway.fail("provider_unavailable", { status: 503 });
    await app.agentWorker.runOnce();
    const run = await port().claimNext();
    expect(run).not.toBeNull();
    await postedAs(w, run!.id, "该吃药了。");
    expect(await recoverRuns(db, app.deps.config, app.log)).toBe(1);
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["done", 1],
    ]);
    expect(await page(w)).toMatchObject({ missed: null, outcome: "posted" });
    expect(await app.agentWorker.runOnce()).toBe(false);
  });
});

describe("while a retry waits", () => {
  /** A timer whose reply failed for a passing reason, its retry queued. */
  async function waiting(name: string) {
    const w = await owned(name);
    const seq = await sets(w, "每天晚上九点提醒我吃药", PILLS);
    expect(await app.timers.tick(NINE)).toBe(1);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await statuses(w.agent.id)).toEqual([
      ["failed", 0],
      ["queued", 1],
    ]);
    return { ...w, seq, timer: (await page(w)).id as string };
  }

  it("the timer's next moment comes after it, not beside it: one post for each", async () => {
    const w = await waiting("trt_next");
    expect(await app.timers.tick(NEXT_NINE)).toBe(0);
    gateway.reply("该吃药了（16 日）。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.timers.tick(NEXT_NINE)).toBe(1);
    gateway.reply("该吃药了（17 日）。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(w)).toEqual(["该吃药了（16 日）。", "该吃药了（17 日）。"]);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });

  it("the owner stops the timer: the retry says nothing", async () => {
    const w = await waiting("trt_stopped");
    expect((await api(app, w.owner, "POST", `/api/timers/${w.timer}/stop`, {})).status).toBe(200);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(w)).toEqual([]);
    expect((await runsOf(w.agent.id)).at(-1)).toMatchObject({ status: "cancelled", error: null });
  });

  it("the owner takes back the message it was set from: the retry says nothing", async () => {
    const w = await waiting("trt_recalled");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${w.seq}/recall`, {})).status).toBe(200);
    while (await app.agentWorker.runOnce());
    expect(await posted(w)).toEqual([]);
    expect((await runsOf(w.agent.id)).filter((r) => r.status === "queued")).toEqual([]);
  });

  it("the moment's reply was posted by another attempt: the retry ends quietly", async () => {
    const w = await waiting("trt_twice");
    const [first] = await runsOf(w.agent.id);
    await postedAs(w, first!.id, "该吃药了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runsOf(w.agent.id)).at(-1)).toMatchObject({ status: "cancelled", error: null });
    expect(await posted(w)).toEqual(["该吃药了。"]);
  });

  it("the owner's 重试 finds it there (busy_run), and nothing to do once it came: never two for one moment", async () => {
    const w = await waiting("trt_manual");
    const [first] = await runsOf(w.agent.id);
    const press = async () => {
      const r = await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: first!.id });
      return [r.status, r.json.error];
    };
    expect(await press()).toEqual([409, "busy_run"]);
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect(await press()).toEqual([409, "nothing_to_retry"]);
  });
});

describe("its owner sees to the timer while its reply is being written", () => {
  /** A daily timer's reply under way: its model has begun and is held; `done` lets it end with `text`. */
  async function writing(name: string) {
    const w = await owned(name);
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    expect(await app.timers.tick(NINE)).toBe(1);
    const held = gateway.hangAfter("该吃");
    const run = app.agentWorker.runOnce();
    await held.reached;
    const done = async (text: string) => {
      held.release(text);
      expect(await run).toBe(true);
    };
    return { ...w, done, timer: (await page(w)).id as string };
  }

  it("stopped: nothing is posted, and nothing comes after", async () => {
    const w = await writing("trt_w_stop");
    expect((await api(app, w.owner, "POST", `/api/timers/${w.timer}/stop`, {})).status).toBe(200);
    await w.done("药了。");
    expect(await posted(w)).toEqual([]);
    expect(await runsOf(w.agent.id)).toMatchObject([{ status: "cancelled", error: null }]);
    expect(await page(w)).toMatchObject({ state: "stopped", why: "owner", missed: null });
    expect(await app.timers.tick(NEXT_NINE)).toBe(0);
  });

  it("changed, its words or its time: this moment is said as it was asked for, and the change counts from the next one on", async () => {
    for (const [name, body, next] of [["trt_w_words", { what: "喝一杯水" }, "2026-12-17T13:00:00.000Z"], ["trt_w_time", { time: "21:30" }, "2026-12-17T13:30:00.000Z"]] as const) {
      const w = await writing(name);
      now = new Date(NINE.getTime() + 2_000);
      expect((await api(app, w.owner, "PATCH", `/api/timers/${w.timer}`, body)).status).toBe(200);
      await w.done("药了。");
      expect(await posted(w)).toEqual(["该吃药了。"]);
      expect(await page(w)).toMatchObject({ state: "on", missed: null, next });
      expect(await app.timers.tick(new Date(NINE.getTime() + 3_600_000))).toBe(0);
      expect(await app.timers.tick(new Date(Date.parse(next) + 1_000))).toBe(1);
      gateway.reply("到点了。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(JSON.stringify(gateway.calls.at(-1)!.messages.at(-1))).toContain("what" in body ? body.what : "吃药");
      expect(await posted(w)).toEqual(["该吃药了。", "到点了。"]);
      // (The next round's passes look at every timer: this one is done with.)
      expect((await api(app, w.owner, "POST", `/api/timers/${w.timer}/stop`, {})).status).toBe(200);
      now = NOW;
    }
  });

  it("stopped while the owner's own 重试 of it is being written: that was asked for, and is said", async () => {
    const w = await owned("trt_w_retry");
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    expect(await app.timers.tick(NINE)).toBe(1);
    gateway.fail("provider_unavailable", { status: 400 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    const [failed] = await runsOf(w.agent.id);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: failed!.id })).status).toBe(201);
    const held = gateway.hangAfter("该吃");
    const run = app.agentWorker.runOnce();
    await held.reached;
    expect((await api(app, w.owner, "POST", `/api/timers/${(await page(w)).id}/stop`, {})).status).toBe(200);
    held.release("药了。");
    expect(await run).toBe(true);
    expect(await posted(w)).toEqual(["该吃药了。"]);
  });
});

describe("the moment a timer says it stops, its answers unread", () => {
  /** Three answers left unread, then the moment that stops it — whose reply failed for a passing reason, its retry queued. */
  async function stopping(name: string) {
    const w = await owned(name);
    await sets(w, "每天晚上九点提醒我吃药", PILLS);
    for (const day of [16, 17, 18]) {
      expect(await app.timers.tick(new Date(`2026-12-${day}T13:00:01Z`))).toBe(1);
      gateway.reply("该吃药了。");
      await app.agentWorker.runOnce();
    }
    expect(await app.timers.tick(new Date("2026-12-19T13:00:01Z"))).toBe(1);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runsOf(w.agent.id)).at(-1)).toMatchObject({ status: "queued", auto_attempt: 1, timed: { stop: true } });
    return { ...w, timer: (await page(w)).id as string };
  }

  it("is tried again and says it", async () => {
    const w = await stopping("trt_unread");
    gateway.reply("我先停下啦。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await posted(w)).at(-1)).toBe("我先停下啦。");
    expect(await page(w)).toMatchObject({ state: "paused", why: "unread", missed: null });
  });

  it("its owner pressed 继续 meanwhile: it no longer says that it stopped", async () => {
    const w = await stopping("trt_unread_on");
    expect((await api(app, w.owner, "POST", `/api/timers/${w.timer}/resume`, {})).status).toBe(200);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runsOf(w.agent.id)).at(-1)).toMatchObject({ status: "cancelled", error: null });
    expect((await posted(w)).length).toBe(3);
    expect(await page(w)).toMatchObject({ state: "on", missed: null });
  });

  it("nor when 继续 is pressed while it is being written", async () => {
    const w = await stopping("trt_unread_late");
    const held = gateway.hangAfter("我先");
    const run = app.agentWorker.runOnce();
    await held.reached;
    expect((await api(app, w.owner, "POST", `/api/timers/${w.timer}/resume`, {})).status).toBe(200);
    held.release("停下啦。");
    expect(await run).toBe(true);
    expect((await posted(w)).length).toBe(3);
    expect(await page(w)).toMatchObject({ state: "on", missed: null });
  });
});
