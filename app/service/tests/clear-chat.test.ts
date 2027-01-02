// 清空聊天记录: what a person clears is gone from everything they can read, on their own side alone (conversations/store.ts `visibleAfterSql`).
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { lockConversation, visibleJoin } from "../src/conversations/store.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { insertMessage, type MessageBody, type StoredMessage } from "../src/messages/model.ts";
import { namedMessage } from "../src/push/alert.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { createWhisper } from "../src/whispers/store.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useProbeBlobs } from "./helpers/blobs.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { plainPng } from "./helpers/images.ts";
import { migrationNames, undoAfter } from "./helpers/migrations.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";
import { unzip } from "./helpers/ooxml.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const { blobs } = useProbeBlobs("af-clear-");
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, CHAT_CHOICES: "on", RATE_LIMIT_SCALE: "1000" }, config: SOCIAL_ON, agentWorker: false });
afterEach(closeAllSockets);

type Entry = { id: string; lastSeq: number; readSeq: number; joinedSeq?: number; clearedSeq?: number; clearedNewestAt?: string; unread: number; markedUnread?: true; whispers?: number; peerReadSeq?: number; notice?: { seq: number; text: string } };
type Wire = { conversationId: string; seq: number; text?: string; replyTo?: { seq: number; visible: boolean; text?: string }; attachment?: { id: string } };
const on = (chat: string) => `/api/conversations/${chat}`;
const clear = async (who: Actor, chat: string, seq: number, status = 200) => expect((await api(app, who, "PUT", `${on(chat)}/cleared`, { seq })).status).toBe(status);
const call = async (who: Actor, method: "POST" | "PUT", url: string, body: unknown, status = 201) => {
  const r = await api(app, who, method, url, body);
  expect(r.status, `${url} ${JSON.stringify(r.json)}`).toBe(status);
  return r.json;
};
const say = async (who: Actor, chat: string, text: string, over: object = {}): Promise<number> => (await call(who, "POST", `${on(chat)}/messages`, { text, clientTxn: randomUUID(), ...over })).message.seq;
async function send(who: Actor, chat: string, filename: string, text?: string): Promise<{ seq: number; id: string }> {
  const r = await app.inject({
    method: "POST", url: `${on(chat)}/attachments`, headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type: "application/octet-stream", data: filename.endsWith(".png") ? await plainPng(12, 8) : filename }]),
  });
  expect(r.statusCode, r.body).toBe(201);
  const { message } = await call(who, "POST", `${on(chat)}/messages`, { attachmentId: r.json().id, ...(text ? { text } : {}), clientTxn: randomUUID() });
  return { seq: message.seq, id: r.json().id };
}
/** A message as another part of the service stores it. */
const store = (chat: string, sender: string, body: MessageBody, kind: StoredMessage["kind"] = "text"): Promise<StoredMessage> =>
  db.tx(async (t) => {
    await lockConversation(t, chat);
    return insertMessage(t, chat, sender, kind, body, null);
  });
const sync = async (who: Actor) => (await api(app, who, "GET", "/api/sync")).json as { unreadTotal: number; conversations: Entry[]; messages: Wire[]; short?: string[]; whispers?: unknown[]; removed?: Wire[] };
/** `who`'s entry of `chat`, the same in the whole sync and alone. */
async function entry(who: Actor, chat: string): Promise<Entry> {
  const alone = (await api(app, who, "GET", on(chat))).json as Entry;
  expect((await sync(who)).conversations.find((c) => c.id === chat)).toEqual(alone);
  return alone;
}
const seqs = (r: { status: number; json: { messages: Wire[] } }): number[] | number => (r.status === 200 ? r.json.messages.map((m) => m.seq).sort((a, b) => a - b) : r.status);
const page = async (who: Actor, chat: string, query = "limit=100") => seqs(await api(app, who, "GET", `${on(chat)}/messages?${query}`));
const found = async (who: Actor, chat: string, query: Record<string, string>) => seqs(await api(app, who, "GET", `${on(chat)}/search?${new URLSearchParams({ limit: "50", ...query })}`));
const status = async (who: Actor, url: string) => (await app.inject({ method: "GET", url, headers: { cookie: who.cookie } })).statusCode;

it("everything a person reads of a chat begins after what they cleared, and is as it was for whoever joined with them", async () => {
  const [me, twin, maker] = [await signUp(app, "clear_me"), await signUp(app, "clear_twin"), await signUp(app, "clear_maker")];
  const chat = await group(app, maker, "旧事", [me, twin]);
  const { conversationId: elsewhere } = await befriend(app, me, twin);
  const old = {
    words: await say(maker, chat, "旧事一件，见 https://old.example/1"),
    mine: await say(me, chat, "旧事是我说的", { clientTxn: "clear_mine" }),
    picture: await send(maker, chat, "旧图.png"),
    file: await send(maker, chat, "旧事.txt"),
  };
  const aside = [await say(twin, elsewhere, "别处的一句"), await say(twin, elsewhere, "别处的又一句")];
  const record = (await call(twin, "POST", `${on(chat)}/forwards`, { from: elsewhere, seqs: aside, clientTxn: randomUUID(), merged: true })).messages[0].seq as number;
  const removed = await say(maker, chat, "旧事收回");
  await call(maker, "POST", `${on(chat)}/messages/${removed}/recall`, {}, 200);
  const newest = removed;
  await clear(me, chat, newest);
  const after = [await say(maker, chat, "新的旧事"), await say(maker, chat, "回你", { replyToSeq: old.words })];
  const before = [old.words, old.mine, old.picture.seq, old.file.seq];

  // Opening it, scrolling up, jumping to a place in it.
  expect(await page(me, chat)).toEqual(after);
  expect(await page(me, chat, `limit=30&before=${after[0]}`)).toEqual([]);
  expect(await page(me, chat, `limit=30&before=${old.mine + 1}`)).toEqual([]);
  expect((await api(app, me, "GET", `${on(chat)}/messages?limit=2`)).json.nextBefore).toBeNull();
  expect(await page(twin, chat)).toEqual(expect.arrayContaining([...before, ...after]));
  expect(await page(twin, chat, `limit=30&before=${after[0]}`)).toEqual(expect.arrayContaining(before));
  // One message, and the sender's own look for what a send of theirs stored.
  for (const seq of before) expect([await status(me, `${on(chat)}/messages/${seq}`), await status(twin, `${on(chat)}/messages/${seq}`)]).toEqual([404, 200]);
  expect(await status(me, `${on(chat)}/sent/clear_mine`)).toBe(404);
  expect([await status(me, `${on(chat)}/messages/${record}/record`), await status(twin, `${on(chat)}/messages/${record}/record`)]).toEqual([404, 200]);
  // A quote of one of them is a quote of a message from before I joined: there, and not to be read.
  const quoted = async (who: Actor) => ((await api(app, who, "GET", `${on(chat)}/messages/${after[1]}`)).json.message as Wire).replyTo;
  expect(await quoted(me)).toEqual({ seq: old.words, visible: false });
  expect(await quoted(twin)).toMatchObject({ seq: old.words, visible: true });
  expect((await api(app, me, "POST", `${on(chat)}/messages`, { text: "引用旧的", replyToSeq: old.words, clientTxn: randomUUID() })).status).not.toBe(201);

  // Finding: words, pictures, files, links, by who said it; in this chat, in all, and by its calendar.
  for (const [query, all] of [
    [{ q: "旧事" }, [old.words, old.mine, old.file.seq, after[0]]],
    [{ kind: "picture" }, [old.picture.seq]],
    [{ kind: "file" }, [old.file.seq]],
    [{ kind: "link" }, [old.words]],
    [{ q: "旧事", from: me.id }, [old.mine]],
  ] as Array<[Record<string, string>, number[]]>) {
    expect(await found(me, chat, query), JSON.stringify(query)).toEqual(all.filter((seq) => seq > newest));
    expect(await found(twin, chat, query), JSON.stringify(query)).toEqual(all);
  }
  const everywhere = async (who: Actor) => seqs(await api(app, who, "GET", `/api/search?${new URLSearchParams({ q: "旧事", limit: "50" })}`));
  expect([await everywhere(me), await everywhere(twin)]).toEqual([[after[0]], [old.words, old.mine, old.file.seq, after[0]]]);
  const month = new Date().toISOString().slice(0, 7);
  const days = async (who: Actor) => (await api(app, who, "GET", `${on(chat)}/days?month=${month}`)).json as { days: Array<{ seq: number }>; first: string | null };
  expect((await days(me)).days.every((d) => d.seq > newest)).toBe(true);
  expect((await days(twin)).days[0]!.seq).toBeLessThan(newest);

  // The files themselves, and taking any of it along to another chat.
  const files = [...[old.picture, old.file].map(({ id }) => `/api/attachments/${id}`), `/api/pictures/${old.picture.id}/small`, `/api/attachment-text/${old.file.id}`];
  for (const url of files) expect([await status(me, url), await status(twin, url)], url).toEqual([404, 200]);
  for (const seq of [old.words, old.file.seq]) {
    const along = (who: Actor) => api(app, who, "POST", `${on(elsewhere)}/forwards`, { from: chat, seqs: [seq], clientTxn: randomUUID() });
    expect([(await along(me)).status, (await along(twin)).status]).toEqual([404, 201]);
  }
  // Nor is one of them reported, or announced on the phone.
  expect((await api(app, me, "POST", "/api/reports/content", { kind: "message", conversationId: chat, seq: old.words, attach: true, reason: "spam" })).status).toBe(404);
  expect([await namedMessage(db, app.deps.config, me.id, chat, old.words, "full"), (await namedMessage(db, app.deps.config, twin.id, chat, old.words, "full"))?.body]).toEqual([null, expect.stringContaining("旧事一件")]);
  // My data holds what I can see of it.
  const mydata = async (who: Actor) => {
    const res = await app.inject({ method: "GET", url: "/api/me/data.zip", headers: { cookie: who.cookie } });
    const all = [...unzip(res.rawPayload).values()].map((bytes) => Buffer.from(bytes).toString("utf8")).join("\n");
    return ["旧事是我说的", "新的旧事"].map((words) => all.includes(words));
  };
  expect([await mydata(me), await mydata(twin)]).toEqual([[false, true], [true, true]]);

  // Loading the app, and connecting again from where a page had come to.
  const now = await sync(me);
  const here = (list: Wire[] | undefined) => (list ?? []).filter((m) => m.conversationId === chat).map((m) => m.seq);
  expect([here(now.messages), now.short ?? [], here(now.removed)]).toEqual([after, [], []]);
  expect(here((await sync(twin)).removed)).toEqual([removed]);
  const missed = await api(app, me, "POST", "/api/sync/catchup", { positions: { [chat]: old.words } });
  expect([seqs(missed), missed.json.more, missed.json.cleared]).toEqual([after, false, { [chat]: newest }]);
  const level = await api(app, me, "POST", "/api/sync/catchup", { positions: { [chat]: newest } });
  expect([seqs(level), level.json.cleared]).toEqual([after, undefined]);
});

it("a later clear goes on from an earlier one, and none goes back, nor past the chat's newest; it is my own side alone, on all my devices", async () => {
  const [me, peer] = [await signUp(app, "again_me"), await signUp(app, "again_peer")];
  const { conversationId: chat } = await befriend(app, me, peer);
  const said = [await say(peer, chat, "一"), await say(me, chat, "二"), await say(peer, chat, "三")];
  await api(app, peer, "POST", `${on(chat)}/read`, { seq: said[2] });
  const theirs = await entry(peer, chat);
  const mine = await entry(me, chat);
  expect(mine).not.toHaveProperty("clearedSeq");

  const [phone, desk, other] = [await connect(app, me), await connect(app, me), await connect(app, peer)];
  const asked: string[] = [];
  const badge = app.push.badgeMayHaveChanged;
  app.push.badgeMayHaveChanged = (who) => void asked.push(who);
  try {
    await clear(me, chat, said[1]!);
    for (const device of [phone, desk]) await device.waitFor((e) => e.type === "conversation" && e.id === chat);
  } finally {
    app.push.badgeMayHaveChanged = badge;
  }
  expect(asked).toEqual([me.id]);
  expect(await entry(me, chat)).toMatchObject({ clearedSeq: said[1], readSeq: mine.readSeq, unread: 1 });
  expect(await page(me, chat)).toEqual([said[2]]);

  await clear(me, chat, said[0]!);
  expect(await entry(me, chat)).toMatchObject({ clearedSeq: said[1] });
  await clear(me, chat, said[2]! + 100);
  expect(await entry(me, chat)).toMatchObject({ clearedSeq: said[2], unread: 0 });
  expect(await page(me, chat)).toEqual([]);

  // Nothing of it reaches the other, neither their list nor how far I have read.
  expect(await entry(peer, chat)).toEqual(theirs);
  expect(await page(peer, chat)).toEqual(expect.arrayContaining(said));
  const next = await say(me, chat, "四");
  const heard = await other.waitFor((e) => e.type === "message");
  expect(other.events.slice(0, heard)).toEqual([]);
  expect(await page(me, chat)).toEqual([next]);

  for (const body of [{}, { seq: -1 }, { seq: 1.5 }, { seq: null }, { seq: "1" }, { seq: 1, for: "all" }]) expect((await api(app, me, "PUT", `${on(chat)}/cleared`, body)).status).toBe(400);
  const stranger = await signUp(app, "again_else");
  await clear(stranger, chat, 1, 404);
  await clear(me, randomUUID(), 1, 404);
});

it("a cleared chat has nothing unread, keeps its place in the list, its notice and its choices, and says so in nobody else's entry", async () => {
  const [me, maker, third] = [await signUp(app, "place_me"), await signUp(app, "place_maker"), await signUp(app, "place_third")];
  const first = await group(app, maker, "先", [me, third]);
  const chat = await group(app, maker, "中", [me, third]);
  const last = await group(app, maker, "后", [me, third]);
  for (const room of [first, chat, last]) await say(maker, room, "说过话");
  const notice = (await call(maker, "PUT", `${on(chat)}/notice`, { text: "周六见", clientTxn: "place_notice" }, 200), (await entry(me, chat)).notice!);
  await say(maker, last, "又说了一句");
  for (const [what, body] of [["mute", { muted: true }], ["pin", { pinned: true }], ["unread", { unread: true }]] as const) await call(me, "PUT", `${on(chat)}/${what}`, body, 200);
  await call(me, "PUT", `${on(chat)}/mute`, { muted: false }, 200);
  const was = await entry(me, chat);
  const total = (await sync(me)).unreadTotal;
  const order = async () => {
    const { json } = await api(app, me, "GET", "/api/runs/latest");
    expect(json).toEqual({ conversations: {} });
    return (await sync(me)).conversations.map((c) => c.id);
  };
  const listed = await order();
  const newestAt = (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [chat, was.lastSeq])).rows[0]!.at.toISOString();

  await clear(me, chat, was.lastSeq);
  const { markedUnread: _mark, unreadMentions: _calls, ...kept } = was as Entry & { unreadMentions?: number };
  expect(await entry(me, chat)).toEqual({ ...kept, unread: 0, clearedSeq: was.lastSeq, clearedNewestAt: newestAt });
  expect((await entry(me, chat)).notice).toEqual(notice);
  expect((await sync(me)).unreadTotal).toBe(total - was.unread);
  expect((await unreadTotal(db, me.id, app.deps.config)).total).toBe(total - was.unread);
  expect(await order()).toEqual(listed);
  for (const who of [maker, third]) expect(await entry(who, chat)).not.toHaveProperty("clearedSeq");
  // A chat cleared before anything was said there: its place is when it was made, as ever.
  const quiet = await group(app, maker, "静", [me, third]);
  await clear(me, quiet, 1);
  expect(await entry(me, quiet)).toMatchObject({ clearedSeq: 1 });
});

it("a short sync reads the same chats whole as before one of them was cleared", async () => {
  const [me, maker] = [await signUp(app, "short_me"), await signUp(app, "short_maker")];
  await befriend(app, me, maker);
  const rooms: string[] = [];
  for (let i = 0; i < 24; i++) {
    const id = (await db.query<{ id: string }>("insert into conversations (type, title, creator_id, seq) values ('group', $1, $2, 0) returning id", [`群${i}`, maker.id])).rows[0]!.id;
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0), ($1, $3, 'speaker', 0)", [id, maker.id, me.id]);
    for (const text of ["一", "二", "三"]) await store(id, maker.id, { text });
    await db.query("update messages set created_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, 24 - i]);
    rooms.push(id);
  }
  const whole = async () => {
    const { json } = await api(app, me, "GET", "/api/sync?held=");
    const n = new Map<string, number>();
    for (const m of json.messages as Wire[]) n.set(m.conversationId, (n.get(m.conversationId) ?? 0) + 1);
    return { whole: rooms.filter((id) => n.get(id) === 3), none: rooms.filter((id) => !n.has(id)), short: (json.short ?? []) as string[] };
  };
  const before = await whole();
  const gone = before.whole.at(-1)!;
  await clear(me, gone, 3);
  const after = await whole();
  // (It is still one of the chats on top: no other was read whole in its stead, and it is not said to have older messages.)
  expect(after).toEqual({ whole: before.whole.filter((id) => id !== gone), none: [gone], short: before.short });
});

it("my Agents' whispers from before go with the messages they stand under, out of the count too; the next ones come", async () => {
  const [me, maker, third] = [await signUp(app, "hush_me"), await signUp(app, "hush_maker"), await signUp(app, "hush_third")];
  const agent = await mustCreateAgent(app, me);
  const chat = await group(app, maker, "悄悄", [me, third]);
  await call(me, "POST", `${on(chat)}/members`, { principalId: agent.id });
  const whisper = async (text: string) => (await db.tx((t) => createWhisper(t, { conversationId: chat, ownerId: me.id, agentId: agent.id, kind: "memory", body: { text, actions: ["tell", "dismiss"] } })))!.id;
  await say(maker, chat, "一");
  await whisper("早先的");
  const last = await say(maker, chat, "二");
  const old = await whisper("最后一句后面的");
  const texts = async () => {
    const listed = (await api(app, me, "GET", `${on(chat)}/whispers?limit=1`)).json as { whispers: Array<{ text: string }>; nextBefore: number | null };
    const synced = (await sync(me)).whispers as Array<{ text: string }> | undefined;
    const caught = (await api(app, me, "POST", "/api/sync/catchup", { positions: { [chat]: 0 } })).json.whispers as Array<{ text: string }> | undefined;
    return { listed: listed.whispers.map((w) => w.text), older: listed.nextBefore !== null, synced: (synced ?? []).map((w) => w.text), caught: (caught ?? []).map((w) => w.text), count: (await entry(me, chat)).whispers ?? 0 };
  };
  expect(await texts()).toEqual({ listed: ["最后一句后面的"], older: true, synced: ["早先的", "最后一句后面的"], caught: ["早先的", "最后一句后面的"], count: 2 });
  await clear(me, chat, last);
  expect(await texts()).toEqual({ listed: [], older: false, synced: [], caught: [], count: 0 });
  expect((await db.query("select 1 from whispers where id = $1", [old])).rowCount).toBe(1);

  await say(maker, chat, "三");
  await whisper("新的");
  expect(await texts()).toEqual({ listed: ["新的"], older: false, synced: ["新的"], caught: ["新的"], count: 1 });
});

it("any chat I have a seat in can be cleared: over, my Agent's, one I only watch; and a new stay begins with nothing cleared", async () => {
  const [me, peer, maker] = [await signUp(app, "seat_me"), await signUp(app, "seat_peer"), await signUp(app, "seat_maker")];
  const { conversationId: over } = await befriend(app, me, peer);
  await say(peer, over, "再见");
  const agent = await mustCreateAgent(app, me);
  const { conversationId: watched } = await seedSocial(app, { owner: me, visitor: peer, agentId: agent.id });
  await store(agent.conversationId, me.id, { text: "在吗" });
  await store(watched, peer.id, { text: "你好" });
  expect((await api(app, me, "DELETE", `/api/friends/${peer.id}`)).status).toBeLessThan(300);
  for (const chat of [over, agent.conversationId, watched]) {
    const { lastSeq } = await entry(me, chat);
    expect(await page(me, chat), chat).toContain(lastSeq);
    await clear(me, chat, lastSeq);
    expect(await entry(me, chat)).toMatchObject({ clearedSeq: lastSeq, unread: 0 });
    expect(await page(me, chat)).toEqual([]);
  }
  // (Who talks with my Agent there reads on as before, and never learns of it.)
  expect(await page(peer, watched)).toContain((await entry(peer, watched)).lastSeq);
  // Nobody but a person has a seat that was cleared.
  expect((await db.query("select p.kind, p.id from memberships ms join principals p on p.id = ms.principal_id where ms.cleared_seq is not null")).rows).toEqual(Array(3).fill({ kind: "human", id: me.id }));

  const team = await group(app, maker, "群聊", [me, peer]);
  const seen = await say(maker, team, "第一段");
  await clear(me, team, seen);
  expect((await api(app, me, "DELETE", `${on(team)}/members/${me.id}`)).status).toBeLessThan(300);
  await clear(me, team, seen, 404);
  await call(maker, "POST", `${on(team)}/members`, { principalId: me.id });
  const again = await entry(me, team);
  expect([again.clearedSeq, again.joinedSeq! >= seen]).toEqual([undefined, true]);
  expect(await page(me, team)).not.toContain(seen);
  const back = await say(maker, team, "第二段");
  expect(await page(me, team)).toContain(back);
});

it("with the migration taken back everything is read on as if nothing had been cleared", async () => {
  const url = testDatabaseUrl();
  const NAME = migrationNames().find((n) => n.endsWith("_cleared_chat"))!;
  const [me, peer] = [await signUp(app, "down_me"), await signUp(app, "down_peer")];
  const { conversationId: chat } = await befriend(app, me, peer);
  const said = await say(peer, chat, "还在");
  await clear(me, chat, said);
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect(await page(me, chat)).toContain(said);
    expect(await entry(me, chat)).not.toHaveProperty("clearedSeq");
    expect(await found(me, chat, { q: "还在" })).toEqual([said]);
    expect((await sync(me)).unreadTotal).toBe(1);
    expect(seqs(await api(app, me, "POST", "/api/sync/catchup", { positions: { [chat]: 0 } }))).toContain(said);
    expect(await status(me, `${on(chat)}/whispers?limit=10`)).toBe(404);
    expect((await db.query(`select 1 from (select $1::uuid as reader_id) r cross join messages m ${visibleJoin("r.reader_id")} where m.conversation_id = $2 and m.seq = $3`, [me.id, chat, said])).rowCount).toBe(1);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await db.query("select cleared_seq from memberships where conversation_id = $1", [chat])).rows).toEqual([{ cleared_seq: null }, { cleared_seq: null }]);
  expect(DOWN_REMOVES[NAME]).toMatch(/drops memberships\.cleared_seq/);
}, 120_000);
