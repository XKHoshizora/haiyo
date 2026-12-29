import { afterEach, expect, it, vi } from "vitest";
import { ONLY_CALLED, ONLY_THIS } from "../src/agents/friends/said-before.ts";
import { partText } from "../src/agents/runtime/context.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";
import { pollDeadline } from "../src/messages/polls.ts";
import { pollInput } from "../src/messages/card-label.ts";
import { namedMessage } from "../src/push/alert.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { eraseAccount } from "../src/accounts/erase.ts";
import { messageLine } from "../src/push/preview.ts";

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
const { blobs } = useProbeBlobs();
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, CHAT_CHOICES: "on" }, agentWorker: false, models, tools: true });
afterEach(closeAllSockets);
const input = { mode: "vote", question: "哪天？", options: ["周六", "周日"] };
let n = 0;
const path = (room: string) => "/api/conversations/" + room + "/messages";
const say = async (who: Actor, room: string, text = "@host_bot 请大家投票", replyToSeq?: number) => {
  const r = await api(app, who, "POST", path(room), { text, clientTxn: "ask" + ++n, replyToSeq });
  expect(r.status).toBe(201);
  return r.json.message.seq as number;
};
const read = async (who: Actor, room: string, seq: number) => (await api(app, who, "GET", path(room) + "/" + seq)).json.message;
const answer = (who: Actor, room: string, seq: number, option: number, clientTxn = "vote" + ++n, chosen = true) =>
  api(app, who, "POST", path(room) + "/" + seq + "/card", { option, chosen, clientTxn });

it("the asker's clock and both inclusive bounds are checked, as are all labels", () => {
  const now = Date.parse("2026-12-16T00:00Z");
  const at = (v?: string) => pollDeadline(v, "Asia/Tokyo", now);
  expect(at()?.getTime()).toBe(now + 86_400_000);
  expect(at("2026-12-16 09:10")?.getTime()).toBe(now + 600_000);
  expect(at("2026-12-23T09:00")?.getTime()).toBe(now + 7 * 86_400_000);
  for (const s of ["2026-12-16 09:09", "2026-12-23 09:01", "2026-12-32 22:00", "later"]) expect(at(s)).toBeNull();
  for (const options of [["甲"], ["Ａ","A"], ["甲","a".repeat(17)], ["甲","＠人"], Array.from("一二三四五六七")])
    expect(pollInput.safeParse({ ...input, options }).success).toBe(false);
});

async function prepare() {
  const owner = await signUp(app, "host");
  const guest = await signUp(app, "guest");
  const other = await signUp(app, "third");
  const room = await group(app, owner, "出游", [guest, other]);
  const agent = await mustCreateAgent(app, owner, { handle: "host_bot", model: { source: "site", id: "fast" } });
  expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: agent.id })).status).toBe(201);
  const ask = async (who: Actor, args = input) => {
    const seq = await say(who, room);
    gateway.callTools([{ name: "start_poll", input: args }]).reply("大家来选吧");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls.at(-2)?.tools?.some(t => t.name === "start_poll")).toBe(true);
    return seq + 1;
  };
  return { owner, guest, other, room, agent, ask };
}

it("a vote changes or withdraws, retries do not toggle, and the last person closes it without a message or a run", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  const message = await read(owner, room, seq);
  expect(message.card).toMatchObject({ ...input, eligible: 3, closed: null, voters: [] });
  expect(Date.parse(message.card.closesAt) - Date.parse(message.createdAt)).toBeCloseTo(86_400_000, -3);
  const alert = await namedMessage(db, app.deps.config, other.id, room, seq, "full");
  expect(alert?.body.includes("[投票]")).toBe(true);
  const calls = gateway.calls.length;
  const runs = (await db.query("select 1 from agent_runs")).rowCount;
  let published = 0;
  const off = app.deps.conversations.onMessages(batch => { published += batch.length; });
  const vote = (who: Actor, index: number, key?: string) => answer(who, room, seq, index, key);
  expect((await vote(owner, 2)).status).toBe(409);
  const both = await Promise.all([vote(owner, 0, "first"), vote(owner, 0, "first")]);
  expect(both.map(r => r.status)).toEqual([200, 200]);
  expect(both.map(r => r.json.duplicate).sort()).toEqual([false, true]);
  expect((await vote(owner, 1, "first")).status).toBe(409);
  expect((await vote(owner, 1)).json.message.card.voters).toMatchObject([{ id: owner.id, options: [1] }]);
  expect((await vote(owner, 0, "first")).json.message.card.voters).toMatchObject([{ id: owner.id, options: [1] }]);
  expect((await answer(owner, room, seq, 1, undefined, false)).json.message.card.voters).toEqual([]);
  await vote(guest, 0);
  await Promise.all([vote(other, 1), vote(owner, 0)]);
  const card = (await read(owner, room, seq)).card;
  expect(card.closed).toBe("all_voted");
  expect(card.voters).toHaveLength(3);
  expect((await vote(owner, 0)).status).toBe(409);
  expect((await db.query("select 1 from card_answers")).rowCount).toBe(3);
  expect((await db.query("select 1 from messages where conversation_id=$1 and seq>$2", [room, seq])).rowCount).toBe(0);
  expect((await db.query("select 1 from agent_runs")).rowCount).toBe(runs);
  off();
  expect(published).toBe(0);
  expect(gateway.calls.length).toBe(calls);
  await say(owner, room, "@host_bot 结果呢");
  gateway.reply("好");
  await app.agentWorker.runOnce();
  const history = gateway.calls.at(-1)!.messages;
  expect(history.some(m => m.role === "user" && ["系统记录", "发起的投票", "all_voted", '"count":2', "guest", "closedAt"].every(w => JSON.stringify(m).replaceAll('\\', '').includes(w)))).toBe(true);
  expect(history.some(m => m.role === "assistant" && JSON.stringify(m).includes("all_voted"))).toBe(false);
});

it("sign-ups allow multiple items, stay open after everyone answers, survive the maker leaving and disappear on removal", async () => {
  const { owner, guest, other, room, agent, ask } = await prepare();
  const seq = await ask(guest, { ...input, mode: "signup", options: ["甲", "乙", "丙", "丁", "戊", "己"] });
  await db.query("update memberships set left_seq=$3 where conversation_id=$1 and principal_id=$2", [room, agent.id, seq]);
  for (const who of [owner, guest, other]) expect((await answer(who, room, seq, 5)).status).toBe(200);
  await answer(owner, room, seq, 2);
  const mine = async () => (await read(owner, room, seq)).card.voters.find((v: {id: string}) => v.id === owner.id);
  expect((await mine()).options).toEqual([2,5]);
  await answer(owner, room, seq, 5, undefined, false);
  expect((await mine()).options).toEqual([2]);
  await db.query("update message_cards set closes_at=now()-interval '1 second'");
  expect((await answer(owner, room, seq, 1)).status).toBe(409);
  expect((await read(owner, room, seq)).card.closed).toBe("time");
  await app.realtime.tick();
  expect((await db.query("select closed_why, closed_at=closes_at as exact from message_cards")).rows).toEqual([{ closed_why: "time", exact: true }]);
  await db.query("update messages set removed_at=now(), body=jsonb_build_object('removed',true) where conversation_id=$1 and seq=$2", [room,seq]);
  expect((await db.query("select 1 from card_answers")).rowCount).toBe(0);
  expect((await db.query("select 1 from message_cards")).rowCount).toBe(0);
});

it("only the original asker or owner can replace the room's open poll", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const first = await ask(guest);
  const denied = await ask(other);
  expect((await read(owner, room, denied)).card).toBeUndefined();
  expect((await read(owner, room, denied)).replyTo.seq).toBe(first);
  expect(JSON.stringify(gateway.calls.at(-1)!.steps).includes("already_open")).toBe(true);
  expect((await read(owner, room, first)).card.closed).toBeNull();
  const second = await ask(guest);
  expect((await read(owner, room, first)).card.closed).toBe("replaced");
  const third = await ask(owner);
  expect((await read(owner, room, second)).card.closed).toBe("replaced");
  expect((await read(owner, room, third)).card.closed).toBeNull();
  expect((await db.query("select 1 from message_cards where closed_at is null")).rowCount).toBe(1);
  await db.query("update message_cards set closes_at=now()-interval '1 minute' where closed_at is null");
  const fourth = await ask(other);
  expect((await read(owner, room, third)).card.closed).toBe("time");
  expect((await read(owner, room, fourth)).card.closed).toBeNull();
});

it("the live result is coalesced, named and visible only to those present at the question", async () => {
  const { owner, guest, room, ask } = await prepare();
  const seq = await ask(guest);
  const late = await signUp(app, "late");
  await befriend(app, owner, late);
  expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: late.id })).status).toBe(201);
  const before = await connect(app, owner);
  const after = await connect(app, late);
  expect((await answer(late, room, seq, 0)).status).toBe(409);
  for (const index of [1,0,1,0]) expect((await answer(guest, room, seq, index)).status).toBe(200);
  const changed = await before.next(f => f.type === "message" && f.cardUpdate && f.message?.seq === seq && f.message.card.voters[0]?.options[0] === 0);
  expect(changed.message.card.eligible).toBe(3);
  expect(before.events.filter(f => f.cardUpdate)).toHaveLength(1);
  expect(after.events.some(f => f.message?.seq === seq)).toBe(false);
  const search = "/search?q=" + encodeURIComponent("周六");
  for (const [who, count] of [[late, 0], [owner, 1]] as const) {
    for (const prefix of ["/api", "/api/conversations/" + room]) expect((await api(app, who, "GET", prefix + search)).json.messages).toHaveLength(count);
  }
  const line = messageLine(changed.message, { fromAgent: true, known: () => null });
  expect(line.text.includes("[投票]")).toBe(true);
  const quote = await say(owner, room, "看看", seq);
  expect((await read(owner, room, quote)).replyTo.text.includes("[投票]")).toBe(true);
  expect((await read(late, room, quote)).replyTo.visible).toBe(false);
});

it("a departing voter stays named, a pending deletion cannot tap, and a tombstone carries no former name", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  await answer(guest, room, seq, 0);
  await db.query("update memberships set left_seq=$3 where conversation_id=$1 and principal_id=$2", [room, guest.id, seq]);
  expect((await read(owner, room, seq)).card.voters[0].name.includes("已退群")).toBe(true);
  await db.query("update principals set deletion_requested_at=now() where id=any($1)", [[guest.id,other.id]]);
  expect((await answer(other, room, seq, 1)).status).toBeGreaterThanOrEqual(400);
  await db.query("update principals set deletion_requested_at=now()-interval '15 days' where id=$1", [guest.id]);
  expect((await eraseAccount({ ...app.deps, log: app.log }, guest.id)).erased).toBe(true);
  const result = (await answer(owner, room, seq, 1)).json.message.card;
  expect(result.closed).toBe("all_voted");
  expect(result.voters.find((v: {id: string}) => v.id === guest.id).name).toBe("已注销用户");
});

it("a tap on the Agent's own option can start a poll, and undoing 162 preserves the choice and the poll's words", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  await answer(owner, room, seq, 0);
  const source = await say(guest, room);
  gateway.callTools([{ name: "offer_choices", input: { question: "选哪个", options: input.options } }]).reply("选吧");
  await app.agentWorker.runOnce();
  const choice = source + 1;
  await say(other, room, "停车位在哪边？");
  expect((await api(app, guest, "POST", path(room) + "/" + choice + "/card", { option: 1, clientTxn: "choose" })).status).toBe(201);
  gateway.reply("好");
  await app.agentWorker.runOnce();
  expect(gateway.calls.at(-1)?.tools?.some(t => t.name === "start_poll")).toBe(true);
  // The tap finishes what was asked before it: none of that is mere background.
  const told = () => [ONLY_CALLED, ONLY_THIS].some((s) => JSON.stringify(gateway.calls.at(-1)!.messages).includes(s));
  expect(told()).toBe(false);
  // Nor is the poll's own record, asked about right after: nobody wrote it.
  await say(guest, room, "@host_bot 现在谁投了？");
  gateway.reply("一个人");
  await app.agentWorker.runOnce();
  expect(told()).toBe(false);
  await say(other, room, "停车位有几个？");
  await say(guest, room, "@host_bot 那现在呢？");
  gateway.reply("还是一个人");
  await app.agentWorker.runOnce();
  expect(told()).toBe(true);
  expect((await read(owner, room, seq)).card.closed).toBeNull();
  await app.realtime.idle();
  const url = testDatabaseUrl();
  try {
    await undoAfter(url, "162_group_polls");
    await undoMigration(url, "162_group_polls", { quiet: true, confirmed: true });
    const post = await read(owner, room, seq);
    expect(post.text === "大家来选吧").toBe(true);
    expect(post.card).toBeUndefined();
    expect((await read(owner, room, choice)).card.selected).toBe(1);
    expect((await db.query("select to_regclass('card_answers') as t")).rows[0].t).toBeNull();
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);

it("a vote closes when the last nonvoter leaves, even before the next sweep", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  await answer(owner, room, seq, 0);
  await answer(guest, room, seq, 1);
  await db.query("update memberships set left_seq=$3 where conversation_id=$1 and principal_id=$2", [room,other.id,seq]);
  expect((await read(owner, room, seq)).card.closed).toBe("all_voted");
  expect((await answer(owner, room, seq, 0)).status).toBe(409);
  await app.realtime.tick();
  expect((await read(owner, room, seq)).card.closed).toBe("all_voted");
});

it("the tool is absent from an own chat and from a group with only one person", async () => {
  const { agent, guest, other, owner, room } = await prepare();
  await db.query("update memberships set left_seq=joined_seq+1 where conversation_id=$1 and principal_id=any($2)", [room,[guest.id,other.id]]);
  for (const where of [room, agent.conversationId]) {
    await say(owner, where);
    gateway.reply("好");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const tools = gateway.calls.at(-1)!.tools;
    expect(tools?.some(t => t.name === "offer_choices")).toBe(true);
    expect(tools?.some(t => t.name === "start_poll")).toBe(false);
  }
});

it("people with matching names are distinguished and a late requester gets no reference to an invisible question", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  await db.query("update principals set display_name='同名' where id=any($1)", [[guest.id,other.id]]);
  const card = (await answer(guest,room,seq,0)).json.message.card;
  expect(card.voters[0].name.endsWith(" @" + guest.handle)).toBe(true);
  const late = await signUp(app, "late");
  await befriend(app, owner, late);
  await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: late.id });
  const reply = await read(late, room, await ask(late));
  expect(reply.card).toBeUndefined();
  expect(reply.replyTo).toBeUndefined();
  expect(JSON.stringify(gateway.calls.at(-1)!.messages).includes(input.question)).toBe(false);
  expect((await read(owner, room, seq)).card.closed).toBeNull();
});

it("a poll with words ends after that round", async () => {
  const { guest, room } = await prepare();
  const seq = await say(guest, room);
  const calls = gateway.calls.length;
  gateway.callTools([{ name: "start_poll", input }], { text: "一起选" });
  await app.agentWorker.runOnce();
  expect(gateway.calls.length - calls).toBe(1);
  expect((await read(guest, room, seq + 1)).card).toMatchObject(input);
});

it("migration 162 rejects a missing option in an answer and out-of-range retry keys", async () => {
  const { guest, room, ask } = await prepare();
  const seq = await ask(guest);
  expect((await db.query("select status,error from agent_runs")).rows).toEqual([{ status: "done", error: null }]);
  expect(gateway.pending()).toBe(0);
  expect((await read(guest, room, seq))?.card?.mode).toBe("vote");
  const rows = await db.query("select message_id from message_cards where conversation_id=$1", [room]);
  expect(rows.rowCount).toBe(1);
  const id = rows.rows[0]!.message_id;
  await expect(db.query(
    "insert into card_answers(message_id,person_id,options) values ($1,$2,'{NULL}')",
    [id, guest.id])).rejects.toMatchObject({ code: "23514" });
  await expect(db.query(
    "insert into card_answer_retries(message_id,request_hash,option) values ($1,'retry',6)",
    [id])).rejects.toMatchObject({ code: "23514" });
});

it("asking for the same selection with a fresh key leaves its version and state alone", async () => {
  const { owner, room, ask } = await prepare();
  const seq = await ask(owner, { ...input, mode: "signup" });
  const tap = (chosen: boolean, key?: string) => answer(owner, room, seq, 0, key, chosen);
  expect((await api(app, owner, "POST", path(room) + "/" + seq + "/card", { option: 0, clientTxn: "legacy" })).status).toBeGreaterThanOrEqual(400);
  const picked = (await tap(true, "first")).json.message.card;
  expect(picked.picks).toEqual([0]);
  expect((await tap(true, "again")).json.message.card).toMatchObject({ picks: [0], version: picked.version });
  expect((await tap(false, "first")).status).toBe(409);
  const withdrawn = (await tap(false)).json.message.card;
  expect((await tap(false)).json.message.card).toMatchObject({ picks: [], version: withdrawn.version });
  expect((await tap(true, "again")).json.message.card.picks).toEqual([]);
});

it("only opening the poll fetches people beyond the first five for an option", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const people = [owner, guest, other];
  for (let i = 0; i < 3; i++) {
    const who = await signUp(app, "extra" + i);
    await befriend(app, owner, who);
    expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: who.id })).status).toBe(201);
    people.push(who);
  }
  const seq = await ask(owner);
  const reader = people.at(-1)!;
  for (const who of people) expect((await answer(who, room, seq, 0)).status).toBe(200);
  const { card } = await read(reader, room, seq);
  expect(card).toMatchObject({ counts: [6, 0], participants: 6, picks: [0] });
  expect(card.voters).toHaveLength(5);
  const url = path(room) + "/" + seq + "?voters=all";
  expect((await api(app, reader, "GET", url)).json.message.card.voters).toHaveLength(6);
  const late = await signUp(app, "later");
  await befriend(app, owner, late);
  await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: late.id });
  expect((await api(app, late, "GET", url)).status).toBe(404);
});

it("a closed poll is sent again on departure and on erasure after departure", async () => {
  const { owner, guest, room, ask } = await prepare();
  const seq = await ask(owner);
  await answer(guest, room, seq, 0);
  await ask(owner);
  const version = (await read(owner, room, seq)).card.version;
  const socket = await connect(app, owner);
  expect((await api(app, guest, "POST", "/api/conversations/" + room + "/leave", { keepAgents: false })).status).toBe(200);
  const changed = (old: number) => socket.next(f => f.cardUpdate && f.message?.seq === seq && f.message.card.version > old, { timeoutMs: 5000 });
  const left = (await changed(version)).message.card;
  expect(left.voters[0].name.includes("已退群")).toBe(true);
  await db.query("update principals set deletion_requested_at=now()-interval '15 days' where id=$1", [guest.id]);
  expect((await eraseAccount({ ...app.deps, log: app.log }, guest.id)).erased).toBe(true);
  expect((await changed(left.version)).message.card.voters[0].name === "已注销用户").toBe(true);
});

it("one who was taken out and brought back is not called 已退群, and is still neither awaited nor able to answer", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(owner);
  await answer(guest, room, seq, 0);
  const socket = await connect(app, owner);
  const next = async (old: number) => (await socket.next(f => f.cardUpdate && f.message?.seq === seq && f.message.card.version > old, { timeoutMs: 5000 })).message.card;
  const { version } = (await read(owner, room, seq)).card;
  const { name } = (await read(owner, room, seq)).card.voters[0];
  for (const who of [guest, other]) expect((await api(app, owner, "DELETE", "/api/conversations/" + room + "/members/" + who.id)).status).toBe(200);
  let card = await next(version);
  while (card.eligible !== 2) card = await next(card.version);
  expect(card.voters[0].name).toBe(name + "（已退群）");
  for (const who of [guest, other]) expect((await api(app, owner, "POST", "/api/conversations/" + room + "/members", { principalId: who.id })).status).toBe(201);
  while (card.voters[0].name !== name) card = await next(card.version);
  expect([card.eligible, card.counts]).toEqual([2, [1, 0]]);
  expect((await answer(other, room, seq, 1)).status).toBe(409);
});

it("a different asker gets the open poll and latest recent result once each beyond a busy page", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  await ask(guest, { ...input, question: "最早" });
  const recent = await ask(guest, { ...input, question: "上回" });
  await answer(owner, room, recent, 0);
  await ask(guest, { ...input, question: "这回", mode: "signup" });
  await db.tx(async t => {
    for (let i = 0; i < 85; i++) await insertMessage(t, room, guest.id, "text", { text: "甲".repeat(500) }, "gap" + i);
  });
  const facts = async () => {
    await say(other, room, "@host_bot 结果呢");
    gateway.reply("好");
    await app.agentWorker.runOnce();
    return gateway.calls.at(-1)!.messages.filter(m => m.role === "user").map(m => JSON.stringify(m)).join("");
  };
  const shown = await facts();
  expect(shown.includes("最早")).toBe(false);
  expect(shown.split("上回").length).toBe(2);
  expect(shown.split("这回").length).toBe(2);
  expect(["系统记录", "replaced", "closedAt", "guest"].every(w => shown.includes(w))).toBe(true);
  await db.query("update message_cards set closed_at=now()-interval '8 days' where closed_at is not null");
  const older = await facts();
  expect(older.includes("上回")).toBe(false);
  expect(older.includes("这回")).toBe(true);
});

it("a stop accepted at the post leaves the original poll open with no replacement words", async () => {
  const { owner, room, ask } = await prepare();
  const seq = await ask(owner);
  const source = await say(owner, room);
  const post = app.agentPort.post.bind(app.agentPort);
  let status = 0;
  const spy = vi.spyOn(app.agentPort, "post").mockImplementationOnce(async (run, out) => {
    status = (await api(app, owner, "POST", "/api/conversations/" + room + "/runs/" + run.id + "/stop")).status;
    return post(run, out);
  });
  try {
    gateway.callTools([{ name: "start_poll", input }], { text: "已发起" });
    await app.agentWorker.runOnce();
    expect(status).toBe(200);
    expect((await read(owner, room, seq)).card.closed).toBeNull();
    expect((await read(owner, room, source + 1)) === undefined).toBe(true);
    expect((await db.query("select status from agent_runs where covers_seq=$1", [source])).rows[0].status).toBe("stopped");
  } finally { spy.mockRestore(); }
});

it("a refused card discards its draft and the model hears the refusal once", async () => {
  const { owner, guest, other, room, ask } = await prepare();
  const seq = await ask(guest);
  const source = await say(other, room);
  const calls = gateway.calls.length;
  gateway.callTools([{ name: "start_poll", input }], { text: "已发起" }).reply("沿用之前的投票");
  await app.agentWorker.runOnce();
  expect(gateway.calls.length - calls).toBe(2);
  expect(JSON.stringify(gateway.calls.at(-1)!.steps).includes("already_open")).toBe(true);
  expect(gateway.calls.at(-1)!.toolChoice).toBe("none");
  const result = await read(owner, room, source + 1);
  expect(result.text === "沿用之前的投票").toBe(true);
  expect(result.replyTo.seq).toBe(seq);
  expect(result.card).toBeUndefined();
});

it("a poll refused only at posting gets one correction without repeated tool work", async () => {
  const { owner, guest, other, room } = await prepare();
  const source = await say(owner, room);
  const post = app.agentPort.post.bind(app.agentPort);
  const spy = vi.spyOn(app.agentPort, "post").mockImplementationOnce(async (run, out) => {
    await db.query("update memberships set left_seq=$3 where conversation_id=$1 and principal_id=any($2)", [room,[guest.id,other.id],source]);
    return post(run, out);
  });
  try {
    gateway.callTools([{ name: "start_poll", input }], { text: "已发起" }).reply("没发成");
    await app.agentWorker.runOnce();
    expect(gateway.calls.length).toBe(2);
    expect(gateway.calls.at(-1)!.system.includes("未发出")).toBe(true);
    expect(JSON.stringify(gateway.calls.at(-1)!.steps).includes('"state":"offered"')).toBe(false);
    const result = await read(owner, room, source + 1);
    expect(result.text === "没发成").toBe(true);
    expect(result.card).toBeUndefined();
    expect((await db.query("select 1 from usage_records")).rowCount).toBe(1);
  } finally { spy.mockRestore(); }
});

it("an invalid choice cannot stand as a success even if the correction fails", async () => {
  const { owner, room } = await prepare();
  const source = await say(owner, room);
  gateway.callTools([{ name: "offer_choices", input: { question: "选哪个", options: ["甲","甲"] } }], { text: "已发出" })
    .fail("provider_unavailable", { status: 502 });
  await app.agentWorker.runOnce();
  expect(gateway.calls.length).toBe(2);
  expect(gateway.calls[1]?.toolChoice).toBe("none");
  expect((await db.query("select 1 from messages where conversation_id=$1 and seq>$2 and kind='text'", [room, source])).rowCount).toBe(0);
});

it("replays only the maker's posted card in a group with the original local deadline and a dated tally", async () => {
  const { guest, owner, room } = await prepare();
  await db.query("insert into accounts (principal_id,time_zone) values ($1,'Asia/Tokyo') on conflict (principal_id) do update set time_zone=excluded.time_zone", [guest.id]);
  const seq = await say(guest, room);
  const poll = { ...input, mode: "signup", closes_at: new Date(Date.now() + 86_400_000).toISOString().slice(0, 16) };
  gateway.callTools([{ name: "current_time", input: {} }]).callTools([{ name: "start_poll", input: poll }], { text: "一起选" });
  await app.agentWorker.runOnce();
  const body = (await db.query("select body from messages where conversation_id=$1 and seq=$2", [room, seq + 1])).rows[0]!.body;
  expect(body.toolCalls).toEqual([{ name: "start_poll", input: poll, round: 2, terminal: true, outcome: "ok", bindings: {} }]);
  expect(await read(owner, room, seq + 1)).not.toHaveProperty("toolCalls");
  expect((await answer(owner, room, seq + 1, 1)).status).toBe(200);
  expect(gateway.pending()).toBe(0);
  gateway = scriptedGateway();
  await say(owner, room, "@host_bot 结果呢");
  gateway.reply("好");
  await app.agentWorker.runOnce();
  const turns = gateway.calls.at(-1)!.messages;
  const parts = turns.flatMap(t => t.parts);
  expect(parts.filter(p => p.type === "tool-call")).toEqual([{ type: "tool-call", id: expect.any(String), name: "start_poll", input: poll }]);
  expect(parts.map(partText).join("").split(input.question)).toHaveLength(2);
  const facts = turns.filter(t => t.role === "user").flatMap(t => t.parts.map(partText)).join("");
  expect(["发起的认领", '"count":1', "closedAt", "not_yet"].every(s => facts.includes(s))).toBe(true);
  expect(input.options.some(s => facts.includes(s))).toBe(false);
});
