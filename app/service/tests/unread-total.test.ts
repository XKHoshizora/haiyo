import { expect, it } from "vitest";
import { unreadTotal } from "../src/sync/unread.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";

const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });

/** Both readings of the same number: the one the phone asks for alone, and the one that comes with the conversation entries. */
async function check(who: Actor, total: number) {
  const { json } = await api(app, who, "GET", "/api/sync");
  expect(json.unreadTotal).toBe(total);
  expect((await unreadTotal(db, who.id, app.deps.config)).total).toBe(total);
  return json.conversations as Array<{ id: string; unread: number }>;
}

/** Put one message at the end without asking an Agent to run or sending any notification. */
async function post(id: string, sender: string, extra: object = {}) {
  await db.query(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c`,
    [id, sender, JSON.stringify({ text: "1", ...extra })],
  );
}

it("sums the conversations and both kinds of incoming requests, leaving out my own asks and those past their deadlines", async () => {
  const me = await signUp(app, "reader");
  const peer = await signUp(app, "peer");
  const asker = await signUp(app, "asker");
  const other = await signUp(app, "other");
  const { conversationId } = await befriend(app, me, peer);
  const agent = await mustCreateAgent(app, me);
  await post(conversationId, peer.id);
  await post(conversationId, me.id);
  await post(agent.conversationId, agent.id);
  await post(agent.conversationId, agent.id, { ack: true });
  await post(agent.conversationId, agent.id, { desk: true });
  await check(me, 2);

  expect((await api(app, me, "POST", "/api/friend-requests", { handle: other.handle })).status).toBe(201);
  expect((await api(app, asker, "POST", "/api/friend-requests", { handle: me.handle })).status).toBe(201);
  expect((await api(app, asker, "POST", "/api/agent-contacts", { agentId: agent.id })).status).toBe(202);
  await check(me, 4);
  await check(asker, 0);
  expect((await unreadTotal(db, me.id, { ...app.deps.config, social: { enabled: false } })).total).toBe(3);
  await db.query("update friend_requests set created_at = now() - interval '2 days', expires_at = now() - interval '1 day' where to_id = $1", [me.id]);
  await check(me, 3);
  await db.query("update agent_contacts set since = now() - interval '2 days', until = now() - interval '1 day' where agent_id = $1", [agent.id]);
  await check(me, 2);
});

it("the same group asks its member for a read and gives its watcher only the latest mark, on both ways of fetching the row", async () => {
  const sender = await signUp(app, "seat_sender");
  const member = await signUp(app, "seat_member");
  const watcher = await signUp(app, "seat_watcher");
  const id = await group(app, sender, "群聊", [member, watcher]);
  // The old entrance cannot make this arrangement. Give two people the very same history, including a
  // message before the point from which attention starts, so neither type nor visibility can stand in for a seat.
  await post(id, sender.id);
  await db.query(`update memberships set role = case when principal_id = $2 then 'observer' else role end,
                  attention_after_seq = (select seq from conversations where id = $1), seat_version = 2
                  where conversation_id = $1`, [id, watcher.id]);
  const floor = Number((await db.query("select seq from conversations where id = $1", [id])).rows[0].seq);
  await post(id, sender.id);
  await post(id, sender.id);
  await post(id, sender.id, { ack: true });
  const asker = await signUp(app, "seat_asker");
  for (const who of [member, watcher]) {
    expect((await api(app, asker, "POST", "/api/friend-requests", { handle: who.handle })).status).toBe(201);
    const row = async (n: number, latest: number, readSeq: number) => {
      const chat = who === watcher ? 0 : n;
      const entry = (await check(who, chat + 1)).find((c) => c.id === id);
      expect(entry).toMatchObject({ myRole: who === watcher ? "observer" : "speaker", unread: chat, readSeq,
        seatVersion: 2, attentionAfterSeq: floor, ...(who === watcher ? { watchSeq: latest } : {}) });
      expect((await api(app, who, "GET", `/api/conversations/${id}`)).json).toEqual(entry);
    };
    await row(2, floor + 2, 0);
    for (const seq of [floor, floor + 1, floor + 2]) {
      expect((await api(app, who, "POST", `/api/conversations/${id}/read`, { seq })).status).toBe(200);
      await row(Math.min(2, floor + 2 - seq), seq === floor + 2 ? 0 : floor + 2, seq);
    }
  }
});

it("the owner can still see unread inside a watched pair and a deleted Agent's chat without either asking for attention", async () => {
  const owner = await signUp(app, "owner");
  const visitor = await signUp(app, "visitor");
  const agent = await mustCreateAgent(app, owner);
  const { conversationId } = await seedSocial(app, { owner, visitor, agentId: agent.id });
  await post(conversationId, agent.id);
  await post(agent.conversationId, agent.id);
  await check(visitor, 1);
  expect((await check(owner, 1)).find((c) => c.id === conversationId)?.unread).toBe(1);
  await db.query("update agents set deleted_at = now() where principal_id = $1", [agent.id]);
  expect((await check(owner, 0)).find((c) => c.id === agent.conversationId)?.unread).toBe(1);
});

it("only my current membership can be muted and both readings keep the inside count but count only calls to me on the icon", async () => {
  const me = await signUp(app, "mute_reader");
  const peer = await signUp(app, "mute_peer");
  const other = await signUp(app, "mute_other");
  const { conversationId: direct } = await befriend(app, me, peer);
  const agent = await mustCreateAgent(app, me);
  const { conversationId: social } = await seedSocial(app, { owner: me, visitor: peer, agentId: agent.id });
  const id = await group(app, peer, "群聊", [me, other]);
  const set = async (who: Actor, chat: string, muted: boolean) => (await api(app, who, "PUT", `/api/conversations/${chat}/mute`, { muted })).status;
  expect(await set(other, direct, true)).toBe(404);
  for (const chat of [direct, agent.conversationId, social, id]) {
    expect(await set(me, chat, true)).toBe(200);
    expect(await set(me, chat, true)).toBe(200);
    expect((await api(app, me, "GET", `/api/conversations/${chat}`)).json.muted).toBe(true);
  }
  await post(direct, peer.id);
  await post(agent.conversationId, agent.id);
  await post(id, peer.id);
  const call = await api(app, peer, "POST", `/api/conversations/${id}/messages`, { text: `@${me.handle} @${me.handle}`, clientTxn: "mute_call" });
  expect(call.status).toBe(201);
  await post(id, peer.id);
  const row = (await check(me, 1)).find((c) => c.id === id);
  expect(row).toMatchObject({ unread: 3, muted: true, unreadMentions: 1 });
  expect((await api(app, me, "GET", `/api/conversations/${id}`)).json).toEqual(row);
  const theirs = (await check(other, 3)).find((c) => c.id === id);
  expect(theirs).not.toHaveProperty("muted");
  expect(theirs).not.toHaveProperty("unreadMentions");
  expect((await api(app, me, "POST", `/api/conversations/${id}/read`, { seq: call.json.message.seq })).status).toBe(200);
  expect((await check(me, 0)).find((c) => c.id === id)).toMatchObject({ unread: 1, unreadMentions: 0 });
  expect(await set(me, id, false)).toBe(200);
  expect((await check(me, 1)).find((c) => c.id === id)).not.toHaveProperty("muted");
});
