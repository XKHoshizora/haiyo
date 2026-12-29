import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { optionsFor, pickQuestion } from "../src/agents/proactive/candidates.ts";
import { decideProactive } from "../src/agents/proactive/decide.ts";
import { JudgeError, type Judge } from "../src/judge/client.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const JUDGE = { model: "jev-1", channels: [{ url: "https://judge.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 4000, dailyLimit: 20000 };
const IMAGES = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6000000, costMicroUsd: 6000 }, siteUsdPerDay: 1 };
const judge = scriptedJudge();
const models = scriptedGateway();
const { app, db } = useApp({
  env: { ...SITE_ENV, IMAGES: JSON.stringify(IMAGES), REPLY: '{"unkeptPromise":"off"}', EXTERNAL: '{"enabled":true}', PROACTIVE: '{"followAt":0.8}' },
  config: { judge: JUDGE }, models, judge, agentWorker: false, tools: true,
  imageEngine: { model: "gpt-image-2.6-sunburst", generate: async () => ({ kind: "made", bytes: await plainPng(64, 48) }) },
  proactive: { delayMs: 9000 },
});

let txn = 0;
const say = async (who: Actor, g: string, text: string, replyToSeq?: number) => {
  const sent = await api(app, who, "POST", `/api/conversations/${g}/messages`, { text, replyToSeq, clientTxn: `gf${++txn}` });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};

let current: string;
async function world(byOwner = true) {
  const owner = await signUp(app, "caller");
  const member = await signUp(app, "member");
  const g = await group(app, owner, "room", [member, await signUp(app, "third")]);
  current = g;
  const sender = byOwner ? owner : member;
  const join = async (handle: string, proactive = false) => {
    const a = await mustCreateAgent(app, owner, { handle, name: handle, model: { source: "site", id: "fast" }, proactive, memory: false });
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'speaker', seq from conversations where id = $1", [g, a.id]);
    return a;
  };
  const a = await join("brush");
  await say(sender, g, "@brush 画一片星空");
  models.reply("先画了三颗星。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const reply = (await db.query("select seq::int from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [g, a.id])).rows[0].seq as number;
  return { g, a, owner, member, join, sender, reply };
}

const decide = (seq: number, withJudge: Judge = judge) => {
  app.deps.proactive!.cancelled(current);
  return decideProactive({ db, config: app.deps.config, judge: withJudge, log: app.log }, current, seq);
};
const queued = async () => (await db.query(
  "select agent_id, lane, caller_id, triggered_by, call_seqs::int[] as calls, asker_ids from agent_runs where conversation_id = $1 and status = 'queued'", [current],
)).rows;
const keys = () => judge.calls.flatMap((c) => c.questions.map((q) => q.key));
beforeEach(() => {
  judge.calls.splice(0);
  app.deps.config.proactive.followAt = 0.8;
  judge.answer(() => ({ follow: 0.8, foreign: 0.01 }));
});
afterEach(async () => {
  app.deps.proactive!.cancelled(current);
  await app.deps.proactive!.idle();
  await closeAllSockets();
  vi.restoreAllMocks();
});

describe("continuing a group call", () => {
  it("two quick corrections are judged once and announced as one owner call which can draw", async () => {
    const { g, owner, member, a, join } = await world();
    await join("other");
    const socket = await connect(app, member);
    const timers = vi.spyOn(globalThis, "setTimeout");
    await say(owner, g, "换成蓝色");
    const seq = await say(owner, g, "再画一张");
    expect(timers.mock.calls.filter((c) => c[1] === 1500)).toHaveLength(2);
    await app.deps.proactive!.idle();
    expect(keys()).toEqual(["follow"]);
    expect(judge.calls[0]!.state.includes("换成蓝色")).toBe(true);
    expect(await queued()).toEqual([{ agent_id: a.id, lane: "own", caller_id: owner.id, triggered_by: "human", calls: [seq], asker_ids: [owner.id] }]);
    expect((await db.query("select mentions from messages where conversation_id = $1 and seq = $2", [g, seq])).rows[0].mentions).toBeNull();
    await socket.waitFor((e) => e.type === "run" && e.agentId === a.id && e.state === "replying");
    models.callTools([{ name: "generate_image", input: { prompt: "Three blue stars in the night sky" } }]).reply("画好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(models.calls.at(-2)!.system.includes("有人在消息里写了 @")).toBe(false);
    expect((await db.query("select state from image_generations where conversation_id = $1 and trigger_seq = $2", [g, seq])).rows).toEqual([{ state: "captured" }]);
  });

  it("uses one optional call even with a strong volunteer and records the member as caller", async () => {
    const { g, a, sender, join } = await world(false);
    await join("second", true);
    judge.answer(() => ({ follow: 0.8, pick: { a1: 1, nobody: 0 } }));
    const seq = await say(sender, g, "改成 SVG");
    await decide(seq);
    expect(judge.calls).toHaveLength(1);
    expect(keys().sort()).toEqual(["follow", "pick"]);
    expect(await queued()).toEqual([{ agent_id: a.id, caller_id: sender.id, lane: "others", triggered_by: "human", calls: [seq], asker_ids: [sender.id] }]);
    expect((await db.query("select calls, unasked_calls, optional_calls from judge_usage")).rows).toEqual([{ calls: 1, unasked_calls: 0, optional_calls: 1 }]);
    await decide(seq);
    expect(await queued()).toHaveLength(1);
    expect((await db.query("select count(*)::int as n from deferred_calls")).rows[0].n).toBe(0);
    models.reply("这是新版本。");
    await app.agentWorker.runOnce();
    expect(models.calls.at(-1)!.tools?.some((t) => t.name === "generate_image") ?? false).toBe(false);
  });

  it("a quote alone does not call anyone today and can address an older Agent across other speakers", async () => {
    const { g, a, member, owner, reply, join } = await world();
    const other = await join("another");
    await db.query("update messages set created_at = created_at - interval '1 day' where conversation_id = $1 and seq = $2", [g, reply]);
    await say(owner, g, "@another 好吗");
    models.reply("行。");
    await app.agentWorker.runOnce();
    const seq = await say(member, g, "还可以再多几颗吗", reply);
    expect(await queued()).toHaveLength(0);
    app.deps.config.proactive.transcriptMessages = 1;
    try {
      await decide(seq);
      expect(keys()).toEqual(["follow"]);
      expect(judge.calls[0]!.state.includes("三颗星")).toBe(true);
      expect((await queued()).map((r) => r.agent_id)).toEqual([a.id]);
      expect(a.id).not.toBe(other.id);
    } finally {
      app.deps.config.proactive.transcriptMessages = 15;
    }
  });

  it("a bound external Agent gets the same authority row as an explicit call", async () => {
    const { g, a, owner } = await world();
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [a.id]);
    const c = await db.query(`insert into external_connections (owner_id, kind, machine, public_key, capabilities)
      values ($1, 'connector', 'test', 'pk', '{"slots":2,"key":true}') returning id`, [owner.id]);
    await db.query(`insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form)
      values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')`, [a.id, c.rows[0].id]);
    const seq = await say(owner, g, "多画一颗");
    const result = await decide(seq);
    expect(result.runs).toHaveLength(1);
    expect((await db.query("select kind, seq::int from external_run_asks where run_id = $1", [result.runs[0]!.run.id])).rows)
      .toEqual([{ kind: "owner_message", seq }]);
  });

  it("a low follow answer leaves the ordinary pick alone", async () => {
    const { g, sender, join } = await world();
    const b = await join("second", true);
    judge.answer(() => ({ follow: 0.799, pick: { a1: 1, nobody: 0 } }));
    await decide(await say(sender, g, "大家有建议吗"));
    expect(judge.calls).toHaveLength(1);
    expect(keys()).toContain("follow");
    expect(await queued()).toMatchObject([{ agent_id: b.id, lane: "proactive", caller_id: null }]);
  });

  it("ten minutes at send is in range even after the unasked share is spent", async () => {
    const { g, a, reply, sender, join } = await world();
    await join("second", true);
    const seq = await say(sender, g, "画大一点");
    await db.query(`update messages set created_at = (select created_at from messages where conversation_id = $1 and seq = $2)
        - interval '10 minutes' where conversation_id = $1 and seq = $3`, [g, seq, reply]);
    await db.query("insert into judge_usage(day, calls, unasked_calls) values ($1, 4000, 4000)", [siteDay(new Date(), app.deps.config.siteTimezone)]);
    await decide(seq);
    expect(keys()).toEqual(["follow"]);
    expect(await queued()).toMatchObject([{ agent_id: a.id, lane: "own" }]);
    expect((await db.query("select calls, unasked_calls, optional_calls from judge_usage")).rows).toEqual([{ calls: 4001, unasked_calls: 4000, optional_calls: 1 }]);
  });

  it("a member who spent their minute gets the same refusal as for an @", async () => {
    const { g, member, a } = await world(false);
    const seq = await say(member, g, "再试一下");
    app.deps.proactive!.cancelled(g);
    const config = { ...app.deps.config, agentCallerRunsPerMinute: 1 };
    const result = await decideProactive({ db, judge, config, log: app.log }, g, seq);
    expect(result.callerLimited).toEqual([{ callerId: member.id, agentId: a.id, conversationId: g }]);
    expect((await db.query("select reason from call_refusals where conversation_id = $1 and seq = $2", [g, seq])).rows).toEqual([{ reason: "too_often" }]);
    expect(await queued()).toHaveLength(0);
  });

  it("a failed or incomplete judgement makes no call even when there is a pick", async () => {
    const { g, join, sender } = await world();
    await join("second", true);
    const seq = await say(sender, g, "多画几颗");
    judge.answer(() => new JudgeError("busy"));
    await decide(seq);
    expect((await db.query("select calls from judge_usage")).rows[0].calls).toBe(0);
    judge.answer(() => ({ pick: { a1: 1, nobody: 0 } }));
    await decide(seq);
    expect(await queued()).toEqual([]);
    expect(keys().filter((k) => k === "follow")).toHaveLength(2);
  });

  it("with the threshold closed a quote adds neither a call nor a byte to a normal judgement", async () => {
    app.deps.config.proactive.followAt = null;
    const { g, reply, join, sender } = await world();
    const seq = await say(sender, g, "再来", reply);
    await decide(seq);
    expect(judge.calls).toHaveLength(0);
    await join("second", true);
    const later = await say(sender, g, "再来", reply);
    await decide(later);
    const before = { state: "群聊记录：\n【新】caller：再来", questions: [pickQuestion(await optionsFor(db, g, later, sender.id, app.deps.config))] };
    expect(judge.calls).toHaveLength(1);
    expect(JSON.stringify(judge.calls[0]) === JSON.stringify(before)).toBe(true);
    expect(await queued()).toEqual([]);
  });

  it("the next reply can itself be continued, with no @ in either stored message", async () => {
    const { g, sender, a } = await world();
    const first = await say(sender, g, "再画一次");
    await decide(first);
    models.reply("换成了两颗星。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const second = await say(sender, g, "这次改成红色");
    await decide(second);
    expect(keys()).toEqual(["follow", "follow"]);
    expect(await queued()).toMatchObject([{ agent_id: a.id, lane: "own", calls: [second] }]);
    expect((await db.query("select 1 from messages where conversation_id = $1 and seq in ($2,$3) and mentions is not null", [g, first, second])).rowCount).toBe(0);
  });

  it("two concurrent decisions cannot call twice or leave a second call waiting", async () => {
    const { g, sender } = await world();
    const seq = await say(sender, g, "再试试");
    await Promise.all([decide(seq), decide(seq)]);
    expect(await queued()).toHaveLength(1);
    expect((await db.query("select 1 from deferred_calls")).rowCount).toBe(0);
  });

  it("a private reply needs no group decision even with follow-ups enabled", async () => {
    const { sender, a } = await world();
    const noted = vi.spyOn(app.deps.proactive!, "noted");
    await say(sender, a.conversationId, "帮我取一个标题");
    models.reply("夜空。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await say(sender, a.conversationId, "换一个");
    expect(noted).not.toHaveBeenCalled();
    expect(keys()).toEqual([]);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [a.conversationId])).rowCount).toBe(1);
  });

  it("a high quiet score and an unasked pick cannot override a recognised call", async () => {
    const { g, sender, a } = await world();
    await db.query("update agents set proactive = true where principal_id = $1", [a.id]);
    judge.answer(() => ({ follow: 1, q_a1: 1, pick: { a1: 1, nobody: 0 } }));
    await decide(await say(sender, g, "别再只说步骤，直接画"));
    expect(keys()).toEqual(["follow", "pick", "q_a1"]);
    expect(await queued()).toMatchObject([{ agent_id: a.id, lane: "own" }]);
    expect((await db.query("select 1 from agent_group_state where conversation_id = $1 and (quiet > 0 or surcharge > 0)", [g])).rowCount).toBe(0);
  });

  it("a listener shares the follow-up request even with no volunteers", async () => {
    const { g, member, a } = await world(false);
    await db.query("update agents set memory = true where principal_id = $1", [a.id]);
    judge.answer(() => ({ follow: 0.1, h1: 0.01 }));
    await decide(await say(member, g, "好的，谢谢"));
    expect(judge.calls.length).toBe(1);
    expect(keys()).toEqual(["follow", "h1"]);
    expect(await queued()).toHaveLength(0);
    expect((await db.query("select calls, optional_calls, unasked_calls from judge_usage")).rows).toEqual([{ calls: 1, optional_calls: 1, unasked_calls: 0 }]);
  });

  it("an Agent that answered by itself is gone on with by the person it answered, and by nobody else", async () => {
    const { g, sender, member, a } = await world();
    await db.query("update agents set proactive = true where principal_id = $1", [a.id]);
    judge.answer(() => ({ follow: 0.1, pick: { a1: 1, nobody: 0 } }));
    await decide(await say(sender, g, "大家知道几点开门吗"));
    expect(await queued()).toMatchObject([{ lane: "proactive" }]);
    models.reply("九点开门。");
    await app.agentWorker.runOnce();
    judge.calls.splice(0);
    // Somebody else, right after it: the ordinary pick alone.
    judge.answer(() => ({ pick: { a1: 0, nobody: 1 } }));
    await decide(await say(member, g, "那我下午去"));
    expect(keys()).not.toContain("follow");
    expect(await queued()).toHaveLength(0);
    await db.query("delete from messages where conversation_id = $1 and sender_id = $2", [g, member.id]);
    judge.answer(() => ({ follow: 0.9 }));
    const seq = await say(sender, g, "几点关门");
    await decide(seq);
    expect(await queued()).toEqual([{ agent_id: a.id, lane: "own", caller_id: sender.id, triggered_by: "human", calls: [seq], asker_ids: [sender.id] }]);
  });

  it.each([0.35, 0.97])("asked to be quiet after it spoke up by itself, it is, whatever the follow-up's answer (%s)", async (quiet) => {
    const { g, sender, a } = await world();
    await db.query("update agents set proactive = true where principal_id = $1", [a.id]);
    judge.answer(() => ({ follow: 0.1, pick: { a1: 1, nobody: 0 } }));
    await decide(await say(sender, g, "大家知道几点开门吗"));
    models.reply("九点开门。");
    await app.agentWorker.runOnce();
    judge.answer(() => ({ follow: 0.9, q_a1: quiet, pick: { a1: 0.9, nobody: 0.1 } }));
    await decide(await say(sender, g, "没问你，先别插话"));
    expect(await queued()).toEqual([]);
    expect((await db.query("select quiet from agent_group_state where conversation_id = $1 and agent_id = $2", [g, a.id])).rows[0].quiet).toBeGreaterThan(0.1);
    expect((await db.query("select optional_calls from judge_usage")).rows).toEqual([{ optional_calls: 1 }]);
  });

  it("an unasked reply made on its owner's 重试 can be asked on too, an opening is not", async () => {
    const { g, sender, a } = await world();
    const run = async (origin: number) => db.query(
      "update agent_runs set lane = 'own', caller_id = $2, call_seqs = '{}', origin_seq = $3 where conversation_id = $1", [g, a.ownerId ?? sender.id, origin]);
    const asked = (await db.query("select seq::int from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq desc limit 1", [g, sender.id])).rows[0].seq as number;
    await run(asked);
    await decide(await say(sender, g, "再画一张"));
    expect(keys()).toEqual(["follow"]);
    judge.calls.splice(0);
    await db.query("delete from agent_runs where conversation_id = $1 and status = 'queued'", [g]);
    await db.query("update messages set kind = 'system' where conversation_id = $1 and seq = $2", [g, asked]);
    await decide(await say(sender, g, "再画一次"));
    expect(keys()).toEqual([]);
  });

  it("a quote naming a different Agent leaves the explicit call in charge", async () => {
    const { g, reply, join, sender } = await world();
    const b = await join("second");
    const seq = await say(sender, g, "@second 你也画一次", reply);
    await decide(seq);
    expect(keys()).toEqual([]);
    expect(await queued()).toMatchObject([{ agent_id: b.id, calls: [seq] }]);
  });

  it.each(["interruption", "different caller", "expired", "no call", "ack", "explicit", "human quote", "paused", "owner only", "blocked", "halted", "left"] as const)(
    "does not ask about a follow after %s", async (reason) => {
      const { g, a, member, owner, reply } = await world(false);
      if (reason === "interruption") await say(owner, g, "我也在");
      if (reason === "expired") await db.query("update messages set created_at = created_at - interval '601 seconds' where conversation_id = $1 and seq = $2", [g, reply]);
      if (reason === "no call") await db.query("update agent_runs set call_seqs = '{}' where conversation_id = $1", [g]);
      if (reason === "ack") await db.query("update messages set client_txn = 'ack:' || client_txn where conversation_id = $1 and seq = $2", [g, reply]);
      if (reason === "paused") await db.query("update agents set paused = true where principal_id = $1", [a.id]);
      if (reason === "owner only") await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [a.id]);
      if (reason === "blocked") await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [owner.id, member.id]);
      const seq = await say(reason === "different caller" ? owner : member, g, reason === "explicit" ? "@brush 修改" : "再试试", reason === "human quote" ? reply - 1 : undefined);
      if (reason === "halted") await db.query("update conversations set agents_halted_seq = $2 where id = $1", [g, seq]);
      if (reason === "left") await db.query("update memberships set left_seq = $3 where conversation_id = $1 and principal_id = $2", [g, member.id, seq]);
      await decide(seq);
      expect(judge.calls).toHaveLength(0);
      expect(await queued()).toHaveLength(reason === "explicit" ? 1 : 0);
    },
  );

  it("an intervening person or a change of access during judgement prevents the call", async () => {
    const { g, sender, member, a } = await world();
    const seq = await say(sender, g, "再画一次");
    for (const change of [
      () => db.query("update agents set paused = true where principal_id = $1", [a.id]),
      () => say(member, g, "先等等"),
    ]) {
      await decide(seq, { ask: async (...args) => { await change(); return judge.ask(...args); } });
      expect(await queued()).toHaveLength(0);
      await db.query("update agents set paused = false where principal_id = $1", [a.id]);
    }
    expect(judge.calls).toHaveLength(2);
  });
});
