import { afterEach, expect, it } from "vitest";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";
import { pollDeadline, pollInput } from "../src/messages/polls.ts";
import { onMessages } from "../src/conversations/events.ts";
import { messageAlert } from "../src/push/alert.ts";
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
const answer = (who: Actor, room: string, seq: number, option: number, clientTxn = "vote" + ++n) =>
  api(app, who, "POST", path(room) + "/" + seq + "/card", { option, clientTxn });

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
  const alert = await messageAlert(db, app.deps.config, other.id, room, seq, "full");
  expect(alert?.body.includes("[投票]")).toBe(true);
  const calls = gateway.calls.length;
  const runs = (await db.query("select 1 from agent_runs")).rowCount;
  let published = 0;
  const off = onMessages(app, batch => { published += batch.length; });
  const vote = (who: Actor, index: number, key?: string) => answer(who, room, seq, index, key);
  expect((await vote(owner, 2)).status).toBe(409);
  const both = await Promise.all([vote(owner, 0, "first"), vote(owner, 0, "first")]);
  expect(both.map(r => r.status)).toEqual([200, 200]);
  expect(both.map(r => r.json.duplicate).sort()).toEqual([false, true]);
  expect((await vote(owner, 1, "first")).status).toBe(409);
  expect((await vote(owner, 1)).json.message.card.voters).toMatchObject([{ id: owner.id, options: [1] }]);
  expect((await vote(owner, 0, "first")).json.message.card.voters).toMatchObject([{ id: owner.id, options: [1] }]);
  expect((await vote(owner, 1)).json.message.card.voters).toEqual([]);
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
  await answer(owner, room, seq, 5);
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
    expect((await api(app, who, "GET", "/api/conversations/" + room + search)).json.messages).toHaveLength(count);
  }
  expect((await api(app, owner, "GET", "/api" + search)).json.messages).toHaveLength(0);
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

it("a choice tap alone cannot start a poll, and undoing 162 preserves the choice and the poll's words", async () => {
  const { owner, guest, room, ask } = await prepare();
  const seq = await ask(guest);
  await answer(owner, room, seq, 0);
  const source = await say(guest, room);
  gateway.callTools([{ name: "offer_choices", input: { question: "选哪个", options: input.options } }]).reply("选吧");
  await app.agentWorker.runOnce();
  const choice = source + 1;
  expect((await answer(guest, room, choice, 1)).status).toBe(201);
  gateway.reply("好");
  await app.agentWorker.runOnce();
  expect(gateway.calls.at(-1)?.tools?.some(t => t.name === "start_poll")).toBe(false);
  expect((await read(owner, room, seq)).card.closed).toBeNull();
  await app.realtime.idle();
  const url = testDatabaseUrl();
  try {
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
