import { afterEach, expect, it } from "vitest";
import { ownerCallOf, ownerWroteACall } from "../src/agents/runs.ts";
import { ownerExchange } from "../src/agents/exchange.ts";
import { project, renderEnvelope } from "../src/agents/external/view.ts";
import { profileOf } from "../src/agents/external/profile.ts";
import { isOwnerMessage, ownersOwnWords, writeAsks } from "../src/agents/external/authority.ts";
import { judgeable } from "../src/agents/proactive/candidates.ts";
import { partText } from "../src/agents/runtime/context.ts";
import { NOTHING } from "../src/agents/runtime/port.ts";
import { choiceInput } from "../src/messages/choices.ts";
import { namedMessage } from "../src/push/alert.ts";
import { messageLine } from "../src/push/preview.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { searchMessages } from "../src/agents/tools/search.ts";
import { WEB_QUERY_PRIVATE } from "../src/agents/tools/web/tool.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { lockMessages } from "./helpers/searches.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

// A reply can end with a card call. Its script must not expect the next test's
// independent reply to pass that call back for another model round.
let gateway = scriptedGateway();
const models = {
  stream: (...args: Parameters<typeof gateway.stream>) => gateway.stream(...args),
  listModels: (...args: Parameters<typeof gateway.listModels>) => gateway.listModels(...args),
};
afterEach(() => {
  const left = gateway.pending();
  gateway = scriptedGateway();
  expect(left).toBe(0);
});
const { app, db } = useApp({ env: { ...SITE_ENV, CHAT_CHOICES: "on" }, models, agentWorker: false, tools: true });
afterEach(closeAllSockets);
const input = { question: "样式？", options: ["典雅", "素朴"] };
const tool = { name: "offer_choices", input };
let id = 0;
const path = (room: string) => "/api/conversations/" + room + "/messages";
const tap = (who: Actor, room: string, seq: number, option = 0, clientTxn = "tap" + ++id) =>
  api(app, who, "POST", path(room) + "/" + seq + "/card", { option, clientTxn });
const say = async (who: Actor, room: string, text: string, replyToSeq?: number) => {
  const r = await api(app, who, "POST", path(room), { text, clientTxn: "say" + ++id, replyToSeq });
  expect(r.status).toBe(201);
  return r.json.message;
};
const read = async (who: Actor, room: string, seq: number) => (await api(app, who, "GET", path(room) + "/" + seq)).json.message;
const run = async () => { expect(await app.agentWorker.runOnce()).toBe(true); };
async function offer(shared = false) {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { handle: "host_bot", name: "向导", model: { source: "site", id: "fast" } });
  const who = shared ? await signUp(app, "guest") : owner;
  const room: string = shared ? await group(app, owner, "出游", [who, await signUp(app, "third")]) : agent.conversationId;
  if (shared) expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: agent.id })).status).toBe(201);
  const m = await say(who, room, shared ? "@host_bot 选风格" : "帮我画张卡片");
  gateway.callTools([tool, { name: "search_messages", input: { query: "样式" } }], { text: "先看看。" }).reply("你喜欢哪种？");
  await run();
  const seq = m.seq + 2;
  expect((await read(who, room, seq - 1)).text === "先看看。").toBe(true);
  expect((await read(who, room, seq - 1)).card).toBeUndefined();
  const message = await read(who, room, seq);
  expect(message.card).toMatchObject({ ...input, askedId: who.id, closed: null });
  expect(message.text === "你喜欢哪种？").toBe(true);
  return { owner, agent, who, room, seq, m };
}

it("checks the whole offer before accepting any labels", () => {
  expect(choiceInput.safeParse(input).success).toBe(true);
  for (const options of [[], ["一"], ["Ａ", "A"], ["甲", "甲 "], ["a","b","c","d","e"],
    ...["", "x".repeat(13), "a\nb", "@人", "＠x", "x.com", "https://a", "〔m1〕", "\u202e", "a\u2067b"].map(s => ["一", s])]) {
    expect(choiceInput.safeParse({ ...input, options }).success).toBe(false);
  }
  for (const question of ["", "x".repeat(41), "a\nb", "@人"]) expect(choiceInput.safeParse({ ...input, question }).success).toBe(false);
});

it("a tap is textless, quotes its question and continues exactly M in one reply, including a chained offer", async () => {
  const { owner, room, seq, m } = await offer();
  expect((await api(app, owner, "GET", "/api/site")).json.minWebBuild).toBe(4);
  const r = await tap(owner, room, seq, 1, "once");
  expect(r.status).toBe(201);
  expect(r.json.message).not.toHaveProperty("text");
  expect(r.json.message).toMatchObject({ kind: "tap", senderId: owner.id, tap: { option: 1, label: "素朴" }, replyTo: { seq, text: input.question } });
  expect((await tap(owner, room, seq, 1, "once")).status).toBe(200);
  expect((await tap(owner, room, seq, 0, "once")).status).toBe(409);
  expect((await tap(owner, room, seq, 0)).status).toBe(409);
  expect((await db.query("select body from messages where kind = 'tap'")).rows).toEqual([{ body: { card: seq, option: 1 } }]);
  const runId = await latestRunId(db, room);
  gateway.callTools([tool]).reply("再选一次？");
  await run();
  expect(await ownerWroteACall(db, runId)).toBe(false);
  expect(await ownerCallOf(db, runId)).toBeNull();
  // (What a tap may complete is a reminder the typed message asked for: tests/timers-exchange.test.ts. This site has no decision model.)
  expect(await ownerExchange(db, runId)).toMatchObject({ own: [{ seq: m.seq, text: m.text, always: true }, { seq, text: "素朴", always: true }], lines: ["素朴"] });
  expect(gateway.calls.at(-2)?.tools?.some(t => ["timer", "my_activity", "ask_agent"].includes(t.name))).toBe(false);
  expect((await read(owner, room, seq)).card).toMatchObject({ selected: 1, closed: "answered" });
  const turns = gateway.calls.at(-2)!.messages;
  expect(turns.some(t => t.role === "user" && JSON.stringify(t).includes("点了选项"))).toBe(true);
  expect(turns.some(t => t.role === "assistant" && JSON.stringify(t).includes("系统记录"))).toBe(false);
  expect((await db.query("select distinct (body->'card'->>'sourceSeq')::int as n from messages where body->'card' ? 'sourceSeq'")).rows).toEqual([{ n: m.seq }]);
  expect((await read(owner, room, seq + 2)).card.askedId).toBe(owner.id);
});

it("a choice card and my own tap on it cannot be recalled", async () => {
  const { room, seq, who } = await offer();
  const result = await tap(who, room, seq);
  expect(result.status).toBe(201);
  for (const target of [seq, result.json.message.seq]) {
    expect((await api(app, who, "POST", path(room) + "/" + target + "/recall", {})).status).toBe(404);
  }
});

it("only the person answered may tap in a group and concurrent picks make just one ordinary call", async () => {
  const { room, seq, owner, who, agent } = await offer(true);
  expect((await tap(owner, room, seq)).status).toBe(409);
  await db.query("update conversations set agents_halted_seq = seq where id = $1", [room]);
  const both = await Promise.all([tap(who, room, seq), tap(who, room, seq, 1)]);
  expect(both.map(r => r.status).sort()).toEqual([201,409]);
  const alert = await namedMessage(db, app.deps.config, owner.id, room, seq + 1, "full");
  expect(alert?.body.includes("：[选项] ")).toBe(true);
  const runId = await latestRunId(db, room, agent.id);
  expect((await db.query("select caller_id,lane from agent_runs where id=$1", [runId])).rows[0]).toEqual({ caller_id: who.id, lane: "others" });
  gateway.reply("收到");
  await run();
  expect(await ownerWroteACall(db, runId)).toBe(false);
  expect(gateway.calls.at(-1)!.messages.some(t => t.role === "user" && JSON.stringify(t).includes("点了选项"))).toBe(true);
});

it("typing instead closes the card with the next reply", async () => {
  const { room, seq, owner } = await offer();
  await say(owner, room, "换一个");
  gateway.reply("好");
  await run();
  expect((await read(owner, room, seq)).card.closed).toBe("moved_on");
  expect((await tap(owner, room, seq)).status).toBe(409);
});

it("a forward instead closes the card as well; and a reply with buttons goes on as its words, with its question", async () => {
  const { room, seq, owner } = await offer();
  const friend = await signUp(app, "friend");
  const { conversationId: chat } = await befriend(app, owner, friend);
  const forward = async (to: string, from: string, seqs: number[]) => {
    const r = await api(app, owner, "POST", "/api/conversations/" + to + "/forwards", { from, seqs, clientTxn: "fw" + ++id });
    expect(r.status).toBe(201);
    return r.json.messages[0];
  };
  const sent = await forward(chat, room, [seq]);
  expect((await read(friend, chat, sent.seq)).text).toBe("你喜欢哪种？\n样式？");
  expect((await read(friend, chat, sent.seq)).card).toBeUndefined();
  expect((await read(owner, room, seq)).card.closed).toBeNull();
  await forward(room, chat, [(await say(friend, chat, "典雅")).seq]);
  gateway.reply("好");
  await run();
  expect((await read(owner, room, seq)).card.closed).toBe("moved_on");
  expect((await tap(owner, room, seq)).status).toBe(409);
});

it("newer unaddressed words invalidate every continuation without lending their own authority", async () => {
  const { room, seq, owner, agent } = await offer();
  await db.query("update agents set reply_mode = 'mention' where principal_id=$1", [agent.id]);
  await say(owner, room, "不用了");
  expect((await tap(owner, room, seq)).status).toBe(201);
  const runId = await latestRunId(db, room);
  gateway.reply("收到");
  await run();
  expect(await ownerWroteACall(db, runId)).toBe(false);
  expect(await ownerCallOf(db, runId)).toBeNull();
  expect(await ownerExchange(db, runId)).toBeNull();
  const offered = gateway.calls.at(-1)!.tools?.map(t => t.name);
  expect(offered).not.toContain("my_activity");
  expect(offered).not.toContain("ask_agent");
});

it("the label is plain in a push and quote, and found with the question alike in the chat and over all chats", async () => {
  const { room, seq, owner } = await offer();
  const r = await tap(owner, room, seq);
  const line = messageLine(r.json.message, { fromAgent: false, known: () => null });
  expect(line.text).toBe("[选项] 典雅");
  expect((await say(owner, room, "好", seq + 1)).replyTo.text).toBe(line.text);
  const search = "/search?q=" + encodeURIComponent("典雅");
  // (On words that lie open, and again on the same words locked.)
  for (const lock of [false, true]) {
    if (lock) await lockMessages(db);
    const local = await api(app, owner, "GET", "/api/conversations/" + room + search);
    expect(local.json.messages.map((x: {seq: number}) => x.seq)).toEqual([seq + 1, seq]);
    // (The list of chats says how many there are, and a tap there opens the chat's own: the same ones, drawn from the same.)
    expect((await api(app, owner, "GET", "/api" + search)).json.messages).toEqual(local.json.messages);
  }
});

it("the next reply sees an expired unanswered card as a dated input fact", async () => {
  const { room, owner } = await offer();
  await db.query("update message_cards set closes_at=now()-interval '1 second'");
  await say(owner, room, "还有别的吗");
  gateway.reply("有");
  await run();
  const history = gateway.calls.at(-1)!.messages;
  expect(history.some(m => m.role === "user" && JSON.stringify(m).includes("已过期") && JSON.stringify(m).includes("closedAt"))).toBe(true);
});

it("an expired or removed question cannot be answered", async () => {
  const { room, seq, owner } = await offer();
  await db.query("update message_cards set closes_at=now()-interval '1 second'");
  expect((await tap(owner, room, seq)).status).toBe(409);
  await db.query("update messages set removed_at=now(), body=jsonb_build_object('removed',true) where conversation_id=$1 and seq=$2", [room,seq]);
  expect((await db.query("select 1 from message_cards")).rowCount).toBe(0);
  expect((await tap(owner, room, seq)).status).toBe(409);
});

it("an unprompted, social, timed or errand turn never offers buttons", async () => {
  const box = createToolbox({ ...app.deps, log: app.log });
  const ticket = { id: "run", agentId: "agent", ownerId: "owner", conversationId: "room" };
  for (const where of [{ place: "own" }, { place: "group" }, { place: "social", choices: true },
    { place: "own", choices: true, timed: true }, { place: "own", choices: true, errand: "opening" },
    { place: "group", choices: true, errand: "answer" }, { place: "group", choices: true, errand: "step" }] as const) {
    expect(box.offer(ticket, where).tools.some(t => t.name === tool.name)).toBe(false);
  }
});

it("a second offer leaves the first question intact and is answered in the loop", async () => {
  const { owner, room } = await offer();
  const next = await say(owner, room, "再问我");
  gateway.callTools([tool, { name: tool.name, input: { ...input, options: ["小", "大"] } }]).reply("选哪一个？");
  await run();
  expect((await read(owner, room, next.seq + 1)).card.options).toEqual(input.options);
  expect(JSON.stringify(gateway.calls.at(-1)?.steps).includes("already_offered")).toBe(true);
});

it("an owner retry cannot spend the same tap a second time", async () => {
  const { owner, room, seq } = await offer();
  await tap(owner, room, seq);
  gateway.fail("provider_unavailable", { status: 502 });
  await run();
  const runId = await latestRunId(db, room);
  expect(await ownerWroteACall(db, runId)).toBe(false);
  expect((await api(app, owner, "POST", "/api/conversations/" + room + "/runs/retry", { runId })).status).toBe(201);
  gateway.reply("好");
  await run();
  const retry = await latestRunId(db, room);
  expect(retry).not.toBe(runId);
  expect(await ownerCallOf(db, retry)).toBeNull();
  expect(gateway.calls.at(-1)?.tools?.some(t => ["my_activity", "offer_choices", "ask_agent"].includes(t.name))).toBe(false);
  const retryHistory = gateway.calls.at(-1)!.messages;
  expect(retryHistory.some(t => t.parts.some(p => p.type === "tool-call" && p.name === tool.name))).toBe(false);
  expect(retryHistory.some(t => t.role === "user" && t.parts.some(p => p.type === "text" && [input.question, ...input.options, "closedAt"].every(s => p.text.includes(s))))).toBe(true);
});

it("the web exception is M alone and a tap never starts an errand", async () => {
  const { owner, agent, room, seq, m } = await offer();
  await tap(owner, room, seq);
  gateway.reply("好");
  await run();
  const runId = await latestRunId(db, room);
  const box = createToolbox({ ...app.deps, log: app.log, webEngine: { name: "fake", searchWeb: async () => { throw new Error("unexpected search"); } } });
  const newer = "查查天气预报";
  const check = async (query: string) => box.run({
    id: runId, agentId: agent.id, conversationId: room, ownerId: owner.id, place: "own", refs: new RunRefs({}, true), heardTo: seq + 2, mark: null,
    ownerSeq: m.seq, ownerAsked: true, shown: [m.text, newer], holdSearch: async () => "checked",
  }, { id: "one", name: "search_web", input: { query } }, new AbortController().signal);
  expect((await check(m.text)).output).toEqual({ error: "checked" });
  expect((await check(newer)).output).toEqual({ error: WEB_QUERY_PRIVATE });
  expect(await app.deps.errands.ask({ runId, ownerId: owner.id, agentId: agent.id, conversationId: room })).toMatchObject({ state: "not_named" });
  expect((await db.query("select 1 from errand_instructions")).rowCount).toBe(0);
});

it("later members cannot read a pre-join question through a tap, its quote or its search hit", async () => {
  const { owner, who, room, seq, agent } = await offer(true);
  const late = await signUp(app, "late");
  await befriend(app, owner, late);
  expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: late.id })).status).toBe(201);
  const before = await connect(app, owner);
  const after = await connect(app, late);
  const picked = await tap(who, room, seq);
  expect(picked.status).toBe(201);
  const answer = await read(late, room, picked.json.message.seq);
  expect(answer.tap).toBeUndefined();
  expect(answer.removed).toBeUndefined();
  await before.waitFor(f => f.type === "message" && f.message?.seq === seq && f.message.card?.selected === 0 && f.cardUpdate === true);
  const quote = await say(owner, room, "好", picked.json.message.seq);
  await after.waitFor(f => f.type === "message" && f.message?.seq === quote.seq);
  expect(after.events.some(f => f.type === "message" && f.message?.seq === seq)).toBe(false);
  expect((await read(late, room, quote.seq)).replyTo.visible).toBe(false);
  const finds = async () => {
    const pages = await Promise.all(["/api", "/api/conversations/" + room].map((prefix) => api(app, late, "GET", prefix + "/search?q=" + encodeURIComponent("典雅"))));
    return pages.map((page) => page.json.messages.length);
  };
  expect(await finds()).toEqual([0, 0]);
  const id = await latestRunId(db, room);
  const look = async (where: string) => searchMessages({ ...app.deps, log: app.log }, {
    id, agentId: agent.id, conversationId: where, ownerId: owner.id, place: where === room ? "group" : "own",
    refs: new RunRefs(), heardTo: quote.seq, mark: null,
  }, { query: "素朴" }, new AbortController().signal);
  expect((await look(room)).found?.length).toBe(1);
  expect((await look(agent.conversationId)).found).toBeUndefined();
  // The same once every word is locked.
  await lockMessages(db);
  expect(await finds()).toEqual([0, 0]);
  expect((await look(room)).found?.length).toBe(1);
  expect((await look(agent.conversationId)).found).toBeUndefined();
});

it("beside a search result a question with buttons is what it asked and what was picked, as far as the reply had heard; a tap is both", async () => {
  const { owner, agent, who, room, seq } = await offer(true);
  const id = await latestRunId(db, room);
  const picked = (await tap(who, room, seq, 1)).json.message.seq;
  const last = (await say(owner, room, "换个话题")).seq;
  const beside = async (query: string, heardTo: number) => {
    const { output } = await searchMessages({ ...app.deps, log: app.log }, { id, agentId: agent.id, conversationId: room, ownerId: owner.id, place: "group", refs: new RunRefs(), heardTo, mark: null }, { query }, new AbortController().signal);
    const { results } = output as { results: Array<{ said_before?: unknown; said_after?: unknown }> };
    return results.map((r) => [r.said_before, r.said_after]);
  };
  const check = async () => {
    // (Before the first stands the message this reply answers.)
    const tapped = { who: expect.stringContaining("｜群成员"), text: "「样式？」选了「素朴」" };
    const question = { who: "你自己", text: "「样式？」选了「素朴」 你喜欢哪种？" };
    expect(await beside("先看看", seq)).toEqual([[undefined, [{ who: "你自己", text: "样式？ 你喜欢哪种？" }]]]);
    expect(await beside("先看看", picked)).toEqual([[undefined, [question, tapped]]]);
    expect(await beside("换个话题", last)).toEqual([[[{ who: "你自己", text: "先看看。" }, question, tapped], undefined]]);
  };
  await check();
  // The same once every word is locked.
  await lockMessages(db);
  await check();
});

it("an Agent leaving a group disables its open question", async () => {
  const { who, agent, room, seq } = await offer(true);
  await db.query("update memberships set left_seq=$3 where conversation_id=$1 and principal_id=$2", [room, agent.id, seq]);
  expect((await read(who, room, seq)).card.closed).toBe("gone");
  expect((await tap(who, room, seq)).status).toBe(409);
});

it("only a session can submit one of the offered indexes, with no extra fields", async () => {
  const { owner, room, seq } = await offer();
  const url = path(room) + "/" + seq + "/card";
  expect((await api(app, null, "POST", url, { clientTxn: "a", option: 0 })).status).toBe(401);
  expect((await api(app, owner, "POST", url, { clientTxn: "b", option: 1, text: "x" })).status).toBe(400);
  expect((await tap(owner, room, seq, -1)).status).toBe(400);
  expect((await tap(owner, room, seq, 2)).status).toBe(409);
  await db.query("update principals set deletion_requested_at=now() where id=$1", [owner.id]);
  expect((await tap(owner, room, seq)).status).toBeGreaterThanOrEqual(400);
  expect((await db.query("select 1 from messages where kind='tap'")).rowCount).toBe(0);
});

it("the database will not accept text on a tap even from another writer", async () => {
  const { room, seq, owner } = await offer();
  await tap(owner, room, seq);
  await expect(db.query("update messages set body=body || jsonb_build_object('text','x') where kind='tap'")).rejects.toMatchObject({ code: "23514" });
});

it("human identity without typed evidence cannot release an external owner-only reply", () => {
  const caller = { id: "p", lane: "own" } as const;
  expect(isOwnerMessage({ by: caller, triggeredBy: "human", typed: false }, "p")).toBe(false);
  expect(ownersOwnWords({ caller, via: "human", typed: false, kind: "owner_message", authorisedBy: "p", seq: 1, rev: null, errand: null }, "p")).toBe(false);
});

it("a tap for a busy Agent cannot invite another Agent to answer", async () => {
  const { owner, who, room, seq, agent } = await offer(true);
  const other = await mustCreateAgent(app, owner, { handle: "second_bot", model: { source: "site", id: "fast" } });
  expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: other.id })).status).toBe(201);
  await say(owner, room, "@host_bot 下一步");
  const ticket = (await app.agentPort.claimNext())!;
  const picked = await tap(who, room, seq);
  expect(picked.status).toBe(201);
  expect((await db.query("select agent_id from deferred_calls where conversation_id=$1", [room])).rows).toEqual([{ agent_id: agent.id }]);
  const invited = await judgeable(db, room, picked.json.message.seq);
  await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
  expect(invited).toBeNull();
});

it("a run cannot see the answer to a card beyond its history cutoff", async () => {
  const { owner, room, seq } = await offer();
  await say(owner, room, "下一步");
  const ticket = (await app.agentPort.claimNext())!;
  expect((await tap(owner, room, seq)).status).toBe(201);
  const begun = await app.agentPort.begin(ticket);
  await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
  expect("call" in begun).toBe(true);
  const history = "call" in begun ? JSON.stringify(begun.call.messages) : "";
  expect(history.includes("给出的选项")).toBe(true);
  expect(history.includes("answered")).toBe(false);
});

it.each([false, true])("turning off choices cancels a queued tap quietly, including an owner retry (%s)", async retry => {
  const { room, owner, seq } = await offer();
  await tap(owner, room, seq);
  if (retry) {
    gateway.fail("provider_unavailable", { status: 502 });
    await run();
    const runId = await latestRunId(db, room);
    expect((await api(app, owner, "POST", "/api/conversations/" + room + "/runs/retry", { runId })).status).toBe(201);
  }
  const id = await latestRunId(db, room);
  const before = gateway.calls.length;
  app.deps.config.chatChoices = "off";
  try {
    await run();
  } finally {
    app.deps.config.chatChoices = "on";
  }
  expect(gateway.calls.length).toBe(before);
  expect((await db.query("select status,error,admitted_at from agent_runs where id=$1", [id])).rows[0])
    .toEqual({ status: "cancelled", error: null, admitted_at: null });
});

it.each([true, false])("typed calls keep their ordinary tools when folded with a tap (tap first %s)", async tapFirst => {
  const { room, owner, seq } = await offer();
  if (tapFirst) await tap(owner, room, seq);
  const typed = await say(owner, room, "换一种");
  if (!tapFirst) await tap(owner, room, seq);
  const id = await latestRunId(db, room);
  gateway.callTools([tool]).reply("好");
  await run();
  expect(await ownerCallOf(db, id)).toMatchObject({ seq: typed.seq });
  // (A tap made after they had typed on is no answer of theirs; one made before is.)
  expect(await ownerExchange(db, id)).toMatchObject({ lines: tapFirst ? ["典雅", "换一种"] : ["换一种"] });
  expect((await ownerExchange(db, id))!.own.at(-1)).toMatchObject({ seq: typed.seq, text: "换一种", always: true, tapped: false, fresh: true });
  expect(gateway.calls.at(-2)?.tools?.some(t => t.name === "my_activity")).toBe(true);
  expect(gateway.calls.at(-2)?.tools?.some(t => t.name === "offer_choices")).toBe(true);
  const latest = await db.query("select source_seq::int as seq from message_cards where conversation_id=$1 and closed_at is null", [room]);
  expect(latest.rows).toEqual([{ seq: typed.seq }]);
});

it("the words with just a card finish the reply, settle once and keep the preceding lookup", async () => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const room = agent.conversationId;
  const socket = await connect(app, owner);
  const start = await say(owner, room, "选风格");
  const before = gateway.calls.length;
  const usage = { inputTokens: 321, outputTokens: 42 };
  gateway.callTools([{ name: "search_messages", input: { query: "样式" } }], { usage })
    .callTools([tool], { text: "喜欢哪种？", usage });
  await run();
  expect(gateway.calls.length - before).toBe(2);
  await socket.waitFor(f => f.type === "run" && f.run.status === "done");
  const deltas = socket.events.filter(f => f.type === "delta");
  expect(deltas.some(f => f.reset)).toBe(false);
  expect(deltas.map(f => f.text ?? "").join("") === "喜欢哪种？").toBe(true);
  const posted = socket.events.filter(f => f.type === "message" && f.message.senderId === agent.id);
  expect(posted.map(f => f.message.seq)).toEqual([start.seq + 1, start.seq + 1]);
  expect(posted.every(f => f.message.card && !f.message.ack)).toBe(true);
  const reply = await read(owner, room, start.seq + 1);
  expect(reply.text === "喜欢哪种？").toBe(true);
  expect(reply.card).toMatchObject(input);
  const runId = await latestRunId(db, room);
  expect((await db.query("select input_tokens::int as i, output_tokens::int as o from usage_records where run_id=$1", [runId])).rows)
    .toEqual([{ i: 642, o: 84 }]);
  expect((await db.query("select 1 from messages where conversation_id=$1 and seq>$2", [room,start.seq])).rowCount).toBe(1);
  await say(owner, room, "继续");
  const ticket = (await app.agentPort.claimNext())!;
  const begun = await app.agentPort.begin(ticket);
  await app.agentPort.finish(ticket, { status: "done" }, null, NOTHING);
  const history = "call" in begun ? JSON.stringify(begun.call.messages) : "";
  expect(history.split("喜欢哪种？").length).toBe(2);
  expect(history.includes("search")).toBe(true);
  const turns = "call" in begun ? begun.call.messages : [];
  expect(turns.map(t => t.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "user"]);
  expect(turns[3]?.parts).toEqual([{ type: "text", text: "喜欢哪种？" }, { type: "tool-call", id: expect.any(String), ...tool }]);
  expect(turns[4]?.parts).toEqual([{ type: "tool-result", name: tool.name, id: (turns[3]?.parts[1] as { id: string }).id, output: { state: "offered", date: expect.any(String) } }]);
});

it("keeps both lone card calls privately and shows each once on the third request", async () => {
  const owner = await signUp(app, "host");
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const room = agent.conversationId;
  const socket = await connect(app, owner);
  let events = 0;
  let leaked = false;
  const off = app.deps.conversations.onMessages(batch => {
    events += batch.length;
    leaked ||= JSON.stringify(batch).includes("toolCalls");
  });
  const first = await say(owner, room, "选风格");
  gateway.callTools([tool], { text: "第一组" });
  await run();
  const seq = first.seq + 1;
  const saved = (await db.query("select body from messages where conversation_id=$1 and seq=$2", [room, seq])).rows[0]!.body;
  off();
  expect(saved.toolCalls).toEqual([{ ...tool, round: 1, outcome: "ok", bindings: {}, terminal: true }]);
  expect(events).toBeGreaterThan(0);
  expect(leaked).toBe(false);
  expect((await tap(owner, room, seq, 1)).status).toBe(201);
  expect(gateway.pending()).toBe(0);
  gateway = scriptedGateway();
  const second = { name: tool.name, input: { question: "尺寸？", options: ["小", "大"] } };
  gateway.callTools([second], { text: "第二组" });
  await run();
  expect(gateway.calls[0]!.messages.some(t => t.parts.some(p => p.type === "tool-call" && p.name === tool.name))).toBe(true);
  expect(gateway.pending()).toBe(0);
  gateway = scriptedGateway();
  await socket.waitFor(f => f.type === "message" && f.message.seq === seq + 2);
  expect(JSON.stringify(socket.events).includes("toolCalls")).toBe(false);
  expect(await read(owner, room, seq)).not.toHaveProperty("toolCalls");
  for (const prefix of ["/api", "/api/conversations/" + room]) {
    const found = await api(app, owner, "GET", prefix + "/search?q=" + encodeURIComponent("第一组"));
    expect(found.json.messages).toHaveLength(1);
    expect(JSON.stringify(found.json).includes("toolCalls")).toBe(false);
    const privateKey = await api(app, owner, "GET", prefix + "/search?q=offer_choices");
    expect(privateKey.json.messages).toHaveLength(0);
  }
  await say(owner, room, "再来");
  gateway.reply("好");
  await run();
  const turns = gateway.calls.at(-1)!.messages;
  expect(turns.map(t => t.role)).toEqual(["user", "assistant", "tool", "user", "assistant", "tool", "user"]);
  const visible = turns.flatMap(t => t.parts.map(partText)).join("");
  for (const s of ["第一组", "第二组", input.question, second.input.question, "点了选项", "answered"]) expect(visible.split(s)).toHaveLength(2);
  expect(turns[3]!.parts.map(partText).join("")).toContain("closedAt");
  expect(turns[6]!.parts.map(partText).join("")).toContain("closes");
  const ids = turns.flatMap(t => t.parts.flatMap(p => p.type === "tool-call" || p.type === "tool-result" ? [p.id] : []));
  expect(ids).toEqual([ids[0], ids[0], ids[2], ids[2]]);
  expect(ids[0]).not.toBe(ids[2]);
});

it("retains the full dated fact without guessing an old call, even beside another replay", async () => {
  const { owner, room, seq } = await offer();
  const { body } = (await db.query<{ body: { toolCalls: Array<{ name: string }> } }>("select body from messages where conversation_id=$1 and seq=$2", [room, seq])).rows[0]!;
  await db.query("update messages set body=$3::jsonb where conversation_id=$1 and seq=$2", [room, seq, JSON.stringify({ ...body, toolCalls: body.toolCalls.filter(c => c.name === "search_messages") })]);
  await say(owner, room, "再来");
  gateway.reply("好");
  await run();
  const history = gateway.calls.at(-1)!.messages;
  expect(history.flatMap(t => t.parts.flatMap(p => p.type === "tool-call" ? [p.name] : []))).toEqual(["search_messages"]);
  expect(history.some(t => t.role === "user" && t.parts.some(p => p.type === "text" && [input.question, ...input.options, "给出的选项"].every(s => p.text.includes(s))))).toBe(true);
});

it("keeps a mixed round before the final words and drops a second offer that never made a card", async () => {
  const { owner, room } = await offer();
  const next = await say(owner, room, "再问我");
  gateway.callTools([tool, { name: tool.name, input: { ...input, options: ["小", "大"] } }]).reply("选哪一个？");
  await run();
  const body = (await db.query("select body from messages where conversation_id=$1 and seq=$2", [room, next.seq + 1])).rows[0]!.body;
  expect(body.toolCalls).toEqual([{ ...tool, round: 1, outcome: "ok", bindings: {} }]);
  const turns = gateway.calls.at(-1)!.messages;
  const i = turns.findIndex(t => t.parts.some(p => p.type === "tool-call" && p.name === tool.name));
  expect(i).toBeGreaterThan(0);
  expect(turns[i]!.parts.map(p => p.type)).toEqual(["tool-call", "tool-call"]);
  expect(turns[i + 1]!.parts.map(p => p.type)).toEqual(["tool-result", "tool-result"]);
  expect(turns[i + 2]!.parts.map(partText)).toEqual(["先看看。", "你喜欢哪种？"]);
});

it("never sends a local card trace when the same conversation is later prepared for an external Agent", async () => {
  const { owner, agent, room, seq } = await offer();
  const next = await say(owner, room, "继续");
  await db.query("update agent_runs set status='cancelled',finished_at=now() where conversation_id=$1 and status='queued'", [room]);
  await db.query("update agents set producer='external',model_source=null,site_model_id=null where principal_id=$1", [agent.id]);
  const c = await db.query("insert into external_connections(owner_id,kind,machine,public_key) values ($1,'connector','laptop','pk') returning id", [owner.id]);
  await db.query("insert into external_agents(agent_id,connection_id,product,family,route,billing,billing_seen,form) values ($1,$2,'claude_code','local','cli','key','key','full')", [agent.id, c.rows[0]!.id]);
  const id = (await db.query(`insert into agent_runs(purpose,conversation_id,agent_id,owner_id,status,lane,caller_id,call_seqs,covers_seq,triggered_by)
    values ('reply',$1,$2,$3,'queued','own',$3,array[$4::bigint],$4,'human') returning id`, [room, agent.id, owner.id, next.seq])).rows[0]!.id;
  await db.tx(t => writeAsks(t, id, [{ seq: next.seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }], "new"));
  const out = await app.agentPort.prepareExternalRun({ id, agentId: agent.id, conversationId: room, ownerId: owner.id }, profileOf("claude_code"));
  if (!out.prepared) throw new Error("missing external plan");
  const sent = renderEnvelope(project(out.plan), { asked: [next.seq], session: { resume: false, epoch: 1 }, choice: null });
  if (!sent.ok) throw new Error(sent.reason);
  const text = JSON.stringify(sent.envelope);
  expect(text.includes("给出的选项")).toBe(true);
  expect(/toolCalls|offer_choices|tool-call|tool-result|bindings/.test(text)).toBe(false);
  const saved = (await db.query("select body from messages where conversation_id=$1 and seq=$2", [room, seq])).rows[0]!.body;
  expect(saved.toolCalls.some((c: { name: string }) => c.name === tool.name)).toBe(true);
});

it("turning choices off hides earlier card calls and state while a lookup in the same reply still returns", async () => {
  const { owner, room } = await offer();
  app.deps.config.chatChoices = "off";
  try {
    await say(owner, room, "继续");
    gateway.reply("好");
    await run();
    const history = gateway.calls.at(-1)!.messages;
    expect(history.flatMap(t => t.parts.flatMap(p => p.type === "tool-call" ? [p.name] : []))).toEqual(["search_messages"]);
    expect([tool.name, input.question, ...input.options, "给出的选项"].some(s => JSON.stringify(history).includes(s))).toBe(false);
  } finally {
    app.deps.config.chatChoices = "on";
  }
});
