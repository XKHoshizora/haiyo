import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hearerOf } from "../src/agents/port-impl.ts";
import { queueRun } from "../src/agents/runs.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { CURRENT_TIME, currentTime } from "../src/agents/tools/clock.ts";
import { runTool, type RunScope, type ToolDeps } from "../src/agents/tools/index.ts";
import { TIME_ZONE_HEADER } from "../src/accounts/zone.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { SOCIAL_ON, seedSocial } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * What an Agent is told "now" is (task TZ, part c): the local time of the PERSON IT IS ANSWERING — in its owner's own conversation the
 * owner's zone; in a person's social conversation with someone's Agent that person's; in a group the zone of the person whose call it answers
 * (a proactive turn, nobody's call: its owner's) —, and its tools (the clock here) say the same "now". Two people, Tokyo and Los Angeles, at
 * 2026-12-07 20:00 UTC: Tuesday 05:00 in Tokyo, Monday 12:00 in Los Angeles. The accounting day is UTC's and is not what anyone is told.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 4000, dailyLimit: 20_000 };
const gateway = scriptedGateway();
const { app, db } = useApp({ env: SITE_ENV, models: gateway, agentWorker: false, tools: true, config: { ...SOCIAL_ON, judge: JUDGE } });

afterEach(async () => {
  vi.useRealTimers();
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const AT = new Date("2026-12-07T20:00:00Z");
const TOKYO = { zone: "Asia/Tokyo", today: "今天是2026年12月8日星期二。", clock: { date: "2026-12-08", weekday: "周二", time: "05:00", zone: "UTC+09:00" } };
const LA = { zone: "America/Los_Angeles", today: "今天是2026年12月7日星期一。", clock: { date: "2026-12-07", weekday: "周一", time: "12:00", zone: "UTC-08:00" } };
const FAST = { source: "site", id: "fast" } as const;

const carry = async (who: Actor, zone: string) =>
  expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: who.cookie, [TIME_ZONE_HEADER]: zone } })).statusCode).toBe(200);
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tzn${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
/** Runs the next queued reply at `AT` (the clock alone is moved: Date). */
async function runAt(): Promise<ModelCall> {
  const before = gateway.calls.length;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(AT);
  try {
    expect(await app.agentWorker.runOnce()).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  expect(gateway.calls.length).toBeGreaterThan(before);
  return gateway.calls.at(-1)!;
}
const todayLines = (call: ModelCall): string[] => [...String(call.system).matchAll(/今天是[^。\n]*。/g)].map((m) => m[0]);
const clockSaid = (call: ModelCall): unknown[] => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));

async function world() {
  const tokyo = await signUp(app, "tz_tokyo");
  const la = await signUp(app, "tz_la");
  await carry(tokyo, TOKYO.zone);
  await carry(la, LA.zone);
  // (A group has two members besides its creator: a third person, whose zone nobody is told.)
  const third = await signUp(app, "tz_third");
  const agent = (await mustCreateAgent(app, tokyo, { handle: "tkbot", name: "tkbot", model: FAST, persona: "简短地回答。", proactive: true })) as { id: string; conversationId: string };
  return { tokyo, la, third, agent };
}

describe("the clock tool's answer", () => {
  it("the date, weekday and time in the zone given, and that zone as an offset (never a place's name)", () => {
    expect(currentTime(AT, TOKYO.zone)).toEqual(TOKYO.clock);
    expect(currentTime(AT, LA.zone)).toEqual(LA.clock);
    expect(currentTime(AT, "UTC")).toEqual({ date: "2026-12-07", weekday: "周一", time: "20:00", zone: "UTC" });
  });
});

describe("whose now a reply is told", () => {
  it("in its owner's own conversation: the owner's (Tokyo), the system text and the clock alike", async () => {
    const w = await world();
    await say(w.tokyo, w.agent.conversationId, "现在几点？");
    gateway.callTools([{ name: CURRENT_TIME, input: {} }]).reply("五点。");
    const call = await runAt();
    expect(todayLines(call)).toEqual([TOKYO.today]);
    expect(clockSaid(call)).toEqual([TOKYO.clock]);
    // What it cost is counted on the accounting day — UTC's 2026-12-07 — never the Tokyo owner's 2026-12-08.
    expect((await db.query("select day::text as day from free_usage where owner_id = $1", [w.tokyo.id])).rows).toEqual([{ day: "2026-12-07" }]);
  });

  it("in a person's social conversation with someone's Agent: that person's (Los Angeles), never the owner's", async () => {
    const w = await world();
    const { conversationId } = await seedSocial(app, { owner: w.tokyo, agentId: w.agent.id, visitor: w.la });
    await say(w.la, conversationId, "你好，今天星期几？");
    gateway.callTools([{ name: CURRENT_TIME, input: {} }]).reply("星期一。");
    const call = await runAt();
    expect(todayLines(call)).toEqual([LA.today]);
    expect(clockSaid(call)).toEqual([LA.clock]);
  });

  it("in a group: the zone of the person whose call it answers — Los Angeles for LA's call, Tokyo for the owner's", async () => {
    const w = await world();
    const g = await group(app, w.tokyo, "跨时区", [w.la, w.third]);
    expect((await api(app, w.tokyo, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    await say(w.la, g, "@tkbot 今天几号？");
    gateway.callTools([{ name: CURRENT_TIME, input: {} }]).reply("7 号。");
    const laCall = await runAt();
    expect(todayLines(laCall)).toEqual([LA.today]);
    expect(clockSaid(laCall)).toEqual([LA.clock]);
    await say(w.tokyo, g, "@tkbot 那我这边呢？");
    gateway.reply("8 号。");
    expect(todayLines(await runAt())).toEqual([TOKYO.today]);
  });

  it("the owner's 重试 of a member's failed call in a group: still the member's (Los Angeles) — the retry is the owner's own reply, and it answers the member", async () => {
    const w = await world();
    const g = await group(app, w.tokyo, "重试", [w.la, w.third]);
    expect((await api(app, w.tokyo, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    await say(w.la, g, "@tkbot 今天几号？");
    // LA's call failed (as a provider's failure leaves it: failed, retryable).
    const failed = await db.query<{ id: string }>(
      "update agent_runs set status = 'failed', error = 'provider_unavailable', started_at = now(), finished_at = now() where conversation_id = $1 and status = 'queued' returning id",
      [g],
    );
    const retried = await api(app, w.tokyo, "POST", `/api/conversations/${g}/runs/retry`, { runId: failed.rows[0]!.id });
    expect(retried.status).toBe(201);
    expect((await db.query("select caller_id, lane from agent_runs where id = $1", [retried.json.run.id])).rows).toEqual([{ caller_id: w.tokyo.id, lane: "own" }]);
    gateway.callTools([{ name: CURRENT_TIME, input: {} }]).reply("7 号。");
    const call = await runAt();
    expect(todayLines(call)).toEqual([LA.today]);
    expect(clockSaid(call)).toEqual([LA.clock]);
  });

  it("a proactive turn in a group (nobody's call): its owner's (Tokyo), though LA wrote what it covers", async () => {
    const w = await world();
    const g = await group(app, w.tokyo, "主动", [w.la, w.third]);
    expect((await api(app, w.tokyo, "POST", `/api/conversations/${g}/members`, { principalId: w.agent.id })).status).toBe(201);
    const seq = await say(w.la, g, "有人知道明天天气吗");
    const run = await db.tx(async (t) => {
      await lockConversation(t, g);
      return queueRun(t, { id: w.agent.id, ownerId: w.tokyo.id }, g, seq, "human", { id: null, lane: "proactive" }, null, []);
    });
    app.agentPort.announce(run);
    gateway.reply("我也想知道。");
    expect(todayLines(await runAt())).toEqual([TOKYO.today]);
  });
});

describe("a reset an Agent is told (`ask_agent` answering `limit`)", () => {
  it("when it can ask again: the end of the accounting day (UTC), in the zone of whom it answers — never 明天, which it is not for either", async () => {
    const w = await world();
    const deps = { ...app.deps, now: () => AT, errands: { ask: async () => ({ state: "limit" }) } } as unknown as ToolDeps;
    const asked = async (zone: string) => {
      const scope = { id: randomUUID(), agentId: w.agent.id, ownerId: w.tokyo.id, conversationId: w.agent.conversationId, place: "own", timeZone: zone } as unknown as RunScope;
      return (await runTool(deps, scope, { id: "c1", name: ASK_AGENT, input: {} }, new AbortController().signal)).output as Record<string, unknown>;
    };
    // 2026-12-07 20:00 UTC: the day ends at 2026-12-08 00:00 UTC — 09:00 Tuesday in Tokyo, 16:00 Monday (today) in Los Angeles.
    const [tokyo, la] = [await asked(TOKYO.zone), await asked(LA.zone)];
    expect([tokyo.state, tokyo.again, la.state, la.again]).toEqual(["limit", "12月8日 09:00", "limit", "12月7日 16:00"]);
    for (const out of [tokyo, la]) expect([String(out.note).includes("again"), /明天|今天/.test(String(out.note))]).toEqual([true, false]);
  });
});

describe("whose zone each run kind is told (`hearerOf`, the one rule the port reads)", () => {
  const owner = "A";
  const person = { ownerId: "A", targetOwnerId: "P", targetKind: "person" as const };
  const agentErrand = { ownerId: "A", targetOwnerId: "B", targetKind: "agent" as const };
  it("a reply: its caller (the owner's own, someone else's), a proactive one or nobody's: the owner's", () => {
    expect(hearerOf(owner, { caller_id: "A", errand_step: null }, null)).toBe("A");
    expect(hearerOf(owner, { caller_id: "V", errand_step: null }, null)).toBe("V");
    expect(hearerOf(owner, { caller_id: null, errand_step: null }, null)).toBe("A");
  });
  it("an errand to a person: what X writes to the person (opening, step, extension) in the person's zone; X's report to its owner in the owner's", () => {
    for (const step of ["opening", "step", "extension"] as const) expect([step, hearerOf(owner, { caller_id: "A", errand_step: step }, person)]).toEqual([step, "P"]);
    expect(hearerOf(owner, { caller_id: "A", errand_step: "report" }, person)).toBe("A");
  });
  it("an errand to an Agent: the asking owner's zone for X's side; Y's answer its caller's; each side's report its own owner's", () => {
    for (const step of ["opening", "step", "extension"] as const) expect([step, hearerOf(owner, { caller_id: "A", errand_step: step }, agentErrand)]).toEqual([step, "A"]);
    expect(hearerOf("B", { caller_id: "A", errand_step: "answer" }, agentErrand)).toBe("A");
    expect(hearerOf("B", { caller_id: "B", errand_step: "report" }, agentErrand)).toBe("B");
  });
});
