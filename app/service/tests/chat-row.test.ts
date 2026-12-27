// 标为未读 and 不显示该聊天: two choices of one person about one chat of theirs, beside the mute and the pin.
import { afterEach, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { migrationNames, undoAfter } from "./helpers/migrations.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
afterEach(closeAllSockets);

type Entry = { id: string; lastSeq: number; readSeq: number; unread: number; peerReadSeq?: number; muted?: true; pinned?: true; markedUnread?: true; hiddenSeq?: number };
const put = async (who: Actor, chat: string, what: string, body: object) => (await api(app, who, "PUT", `/api/conversations/${chat}/${what}`, body)).status;
const mark = async (who: Actor, chat: string, unread: boolean) => expect(await put(who, chat, "unread", { unread })).toBe(200);
const hide = async (who: Actor, chat: string, seq: number | null) => expect(await put(who, chat, "hidden", { seq })).toBe(200);
/** `who`'s entry of `chat`, the same in the whole sync and alone. */
async function entry(who: Actor, chat: string): Promise<Entry> {
  const alone = (await api(app, who, "GET", `/api/conversations/${chat}`)).json as Entry;
  const { json } = await api(app, who, "GET", "/api/sync");
  expect(json.conversations.find((c: Entry) => c.id === chat)).toEqual(alone);
  return alone;
}
/** The number, the same in the sync and as a phone's badge reads it. */
async function number(who: Actor): Promise<number> {
  const { json } = await api(app, who, "GET", "/api/sync");
  expect((await unreadTotal(db, who.id, app.deps.config)).total).toBe(json.unreadTotal);
  return json.unreadTotal as number;
}
/** One line at the end of the chat, asking no Agent and telling nobody; its seq. */
async function line(chat: string, sender: string, kind: "text" | "system" = "text", body: object = { text: "1" }): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, $3, $4::jsonb from c returning seq`,
    [chat, sender, kind, JSON.stringify(body)],
  );
  return Number(rows[0]!.seq);
}
const read = async (who: Actor, chat: string, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${chat}/read`, { seq })).status).toBe(200);

it("标为未读: the chat counts as one with an unread message, for me alone, and the other side's 已读 does not change either way", async () => {
  const me = await signUp(app, "mark_me");
  const peer = await signUp(app, "mark_peer");
  const { conversationId: chat } = await befriend(app, me, peer);
  const said = await line(chat, peer.id);
  await read(me, chat, said);
  const theirs = await entry(peer, chat);
  expect(theirs.peerReadSeq).toBe(said);
  expect(await number(me)).toBe(0);

  await mark(me, chat, true);
  expect(await entry(me, chat)).toMatchObject({ markedUnread: true, unread: 0, readSeq: said });
  expect(await number(me)).toBe(1);
  expect(await entry(peer, chat)).toEqual(theirs);
  expect(await number(peer)).toBe(0);

  // Two new messages are two, not three; read, the mark is still there until it is taken off.
  await line(chat, peer.id);
  const last = await line(chat, peer.id);
  expect(await number(me)).toBe(2);
  await read(me, chat, last);
  expect(await number(me)).toBe(1);

  // Muted, it is as one unread message of a muted chat: it shows, and does not count.
  expect(await put(me, chat, "mute", { muted: true })).toBe(200);
  expect(await entry(me, chat)).toMatchObject({ markedUnread: true, muted: true });
  expect(await number(me)).toBe(0);
  expect(await put(me, chat, "mute", { muted: false })).toBe(200);

  await mark(me, chat, false);
  expect(await entry(me, chat)).not.toHaveProperty("markedUnread");
  expect(await number(me)).toBe(0);
  expect((await entry(peer, chat)).peerReadSeq).toBe(last);
});

it("不显示该聊天: off the list and out of the number until something is said by anybody, me included; a notice does not bring it back, and nothing else of the chat changes", async () => {
  const me = await signUp(app, "hide_me");
  const peer = await signUp(app, "hide_peer");
  const { conversationId: chat } = await befriend(app, me, peer);
  expect(await put(me, chat, "pin", { pinned: true })).toBe(200);
  await line(chat, peer.id);
  let last = await line(chat, peer.id);
  const before = await entry(me, chat);
  const theirs = await entry(peer, chat);
  expect(await number(me)).toBe(2);

  await hide(me, chat, last);
  expect(await entry(me, chat)).toEqual({ ...before, hiddenSeq: last });
  expect(await number(me)).toBe(0);
  expect(await entry(peer, chat)).toEqual(theirs);
  // A mark made by hand is no news either.
  await mark(me, chat, true);
  expect(await number(me)).toBe(0);
  await mark(me, chat, false);
  await line(chat, peer.id, "system", { event: "friendship_ended", actorId: peer.id, principalId: me.id });
  expect(await number(me)).toBe(0);

  expect(await entry(me, chat)).toMatchObject({ hiddenSeq: last });

  // Said by the other: back, with everything that is unread there, and its entry no longer says it was off.
  last = await line(chat, peer.id);
  expect(await entry(me, chat)).not.toHaveProperty("hiddenSeq");
  expect(await number(me)).toBe(3);
  // A seq past the chat's own newest is its newest: what is said next is not hidden with it.
  await hide(me, chat, last + 100);
  expect(await entry(me, chat)).toMatchObject({ hiddenSeq: last });
  expect(await number(me)).toBe(0);
  // Said by me, on another device say.
  last = await line(chat, me.id);
  expect(await number(me)).toBe(3);

  // 撤销.
  await hide(me, chat, last);
  expect(await number(me)).toBe(0);
  await hide(me, chat, null);
  expect(await entry(me, chat)).not.toHaveProperty("hiddenSeq");
  expect(await number(me)).toBe(3);
  // What was said since the page last heard of the chat is news to it: the chat is not hidden with it.
  await hide(me, chat, last - 1);
  expect(await entry(me, chat)).not.toHaveProperty("hiddenSeq");
  expect(await number(me)).toBe(3);
});

it("both in any chat I have a seat in: one that is over, a deleted Agent's, one I only watch; nobody else's entry has them, and they end with the stay", async () => {
  const me = await signUp(app, "row_me");
  const peer = await signUp(app, "row_peer");
  const other = await signUp(app, "row_other");
  const { conversationId: over } = await befriend(app, me, peer);
  const gone = await mustCreateAgent(app, me);
  const agent = await mustCreateAgent(app, me);
  const { conversationId: watched } = await seedSocial(app, { owner: me, visitor: peer, agentId: agent.id });
  const team = await group(app, other, "群聊", [me, peer]);
  expect((await api(app, me, "DELETE", `/api/friends/${peer.id}`)).status).toBeLessThan(300);
  expect((await api(app, me, "DELETE", `/api/agents/${gone.id}`)).status).toBeLessThan(300);
  const mine = [over, gone.conversationId, watched, team];
  expect(await number(me)).toBe(0);

  expect(await put(other, over, "unread", { unread: true })).toBe(404);
  expect(await put(other, over, "hidden", { seq: 1 })).toBe(404);
  for (const body of [{}, { unread: "yes" }, { unread: true, for: "all" }]) expect(await put(me, team, "unread", body)).toBe(400);
  for (const body of [{}, { seq: -1 }, { seq: 1.5 }, { seq: true }, { seq: 1, for: "all" }]) expect(await put(me, team, "hidden", body)).toBe(400);

  // Marked by hand each of them counts one, whatever my seat in it; off the list, none.
  for (const [i, chat] of mine.entries()) {
    await mark(me, chat, true);
    expect(await number(me)).toBe(i + 1);
  }
  for (const [i, chat] of mine.entries()) {
    const { lastSeq } = await entry(me, chat);
    await hide(me, chat, lastSeq);
    expect(await entry(me, chat)).toMatchObject({ markedUnread: true, hiddenSeq: lastSeq });
    expect(await number(me)).toBe(mine.length - i - 1);
  }
  for (const who of [peer, other]) {
    const { conversations } = (await api(app, who, "GET", "/api/sync")).json as { conversations: Entry[] };
    for (const c of conversations) expect([c.markedUnread, c.hiddenSeq]).toEqual([undefined, undefined]);
  }

  // Out of the group and in again: a new stay, neither marked nor off the list.
  expect((await api(app, me, "DELETE", `/api/conversations/${team}/members/${me.id}`)).status).toBeLessThan(300);
  expect((await api(app, other, "POST", `/api/conversations/${team}/members`, { principalId: me.id })).status).toBe(201);
  const again = await entry(me, team);
  expect([again.markedUnread, again.hiddenSeq]).toEqual([undefined, undefined]);
});

it("my own devices are told of both at once, and my phones' number is put right; nobody else in the chat hears of it", async () => {
  const me = await signUp(app, "row_told");
  const peer = await signUp(app, "row_untold");
  const team = await group(app, me, "群聊", [peer, await signUp(app, "row_third")]);
  const [mine, second, theirs] = [await connect(app, me), await connect(app, me), await connect(app, peer)];
  const told = (e: { type: string; id?: string }) => e.type === "conversation" && e.id === team;
  const asked: string[] = [];
  const badge = app.push.badgeMayHaveChanged;
  app.push.badgeMayHaveChanged = (who) => void asked.push(who);
  try {
    let n = 0;
    for (const change of [() => mark(me, team, true), () => mark(me, team, false), () => hide(me, team, 1), () => hide(me, team, null)]) {
      await change();
      n += 1;
      const all = (s: typeof mine) => s.events.filter(told).length === n;
      await Promise.all([mine, second].map((s) => s.waitFor(() => all(s))));
    }
    expect(asked).toEqual([me.id, me.id, me.id, me.id]);
  } finally {
    app.push.badgeMayHaveChanged = badge;
  }
  // (A message after them is the first the other hears of this chat.)
  expect((await api(app, me, "POST", `/api/conversations/${team}/messages`, { text: "在吗", clientTxn: "row_after" })).status).toBe(201);
  const heard = await theirs.waitFor((e) => e.type === "message");
  expect(theirs.events.slice(0, heard)).toEqual([]);
});

it("with the migration taken back a sync and the number go on working, and every chat is on its list again", async () => {
  const url = testDatabaseUrl();
  const NAME = migrationNames().find((n) => n.endsWith("_chat_row"))!;
  const me = await signUp(app, "row_back");
  const team = await group(app, me, "群聊", [await signUp(app, "row_back_b"), await signUp(app, "row_back_c")]);
  const stays = async () => (await db.query("select id, read_seq, muted, pinned from memberships where conversation_id = $1 order by id", [team])).rows;
  const saved = await stays();
  try {
    await undoAfter(url, NAME);
    await mark(me, team, true);
    await hide(me, team, 1);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect(await stays()).toEqual(saved);
    const now = await entry(me, team);
    expect([now.markedUnread, now.hiddenSeq]).toEqual([undefined, undefined]);
    expect(await number(me)).toBe(0);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await db.query("select marked_unread, hidden_seq from memberships where conversation_id = $1", [team])).rows).toEqual(Array(3).fill({ marked_unread: false, hidden_seq: null }));
  expect(DOWN_REMOVES[NAME]).toMatch(/drops memberships\.marked_unread and hidden_seq/);
});
