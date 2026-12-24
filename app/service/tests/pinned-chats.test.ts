// 置顶聊天 (docs/design/2026-12-24-chat-list.md, B): a choice of one person about one chat of theirs.
import { afterEach, expect, it } from "vitest";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
afterEach(closeAllSockets);

const pin = async (who: Actor, chat: string, body: object) => (await api(app, who, "PUT", `/api/conversations/${chat}/pin`, body)).status;
/** Which chats `who` has pinned, by the whole sync; each of them reads the same alone. */
async function pinned(who: Actor): Promise<string[]> {
  const entries = (await api(app, who, "GET", "/api/sync")).json.conversations as Array<{ id: string; pinned?: boolean }>;
  for (const entry of entries) expect((await api(app, who, "GET", `/api/conversations/${entry.id}`)).json.pinned).toBe(entry.pinned);
  for (const entry of entries) expect([true, undefined]).toContain(entry.pinned);
  return entries.filter((c) => c.pinned).map((c) => c.id).sort();
}

it("any chat I have a seat in can be pinned, one I only watch too; nobody else sees it, and it ends with the stay", async () => {
  const me = await signUp(app, "pin_me");
  const peer = await signUp(app, "pin_peer");
  const other = await signUp(app, "pin_other");
  const { conversationId: direct } = await befriend(app, me, peer);
  const agent = await mustCreateAgent(app, me);
  // (My Agent's talk with somebody: I watch it.)
  const { conversationId: watched } = await seedSocial(app, { owner: me, visitor: peer, agentId: agent.id });
  const team = await group(app, peer, "群聊", [me, other]);
  const mine = [direct, agent.conversationId, watched, team].sort();

  expect(await pin(other, direct, { pinned: true })).toBe(404);
  expect(await pin(me, team, { pinned: "yes" })).toBe(400);
  expect(await pin(me, team, { pinned: true, for: "all" })).toBe(400);
  for (const chat of mine) for (let i = 0; i < 2; i += 1) expect(await pin(me, chat, { pinned: true })).toBe(200);
  expect(await pinned(me)).toEqual(mine);
  expect(await pinned(peer)).toEqual([]);
  expect(await pinned(other)).toEqual([]);

  expect(await pin(me, direct, { pinned: false })).toBe(200);
  expect(await pinned(me)).toEqual(mine.filter((id) => id !== direct));

  // Out of the group and in again: a new stay, not pinned.
  expect((await api(app, me, "DELETE", `/api/conversations/${team}/members/${me.id}`)).status).toBeLessThan(300);
  expect((await api(app, peer, "POST", `/api/conversations/${team}/members`, { principalId: me.id })).status).toBe(201);
  expect(await pinned(me)).not.toContain(team);
  expect((await db.query("select pinned from memberships where conversation_id = $1 and principal_id = $2 order by joined_seq", [team, me.id])).rows.at(-1)).toEqual({ pinned: false });
});

it("my own devices are told at once, and nobody else in the chat", async () => {
  const me = await signUp(app, "pin_told");
  const peer = await signUp(app, "pin_untold");
  const other = await signUp(app, "pin_third");
  const team = await group(app, me, "群聊", [peer, other]);
  const [mine, second, theirs] = [await connect(app, me), await connect(app, me), await connect(app, peer)];
  expect(await pin(me, team, { pinned: true })).toBe(200);
  const told = (e: { type: string; id?: string }) => e.type === "conversation" && e.id === team;
  await Promise.all([mine.waitFor(told), second.waitFor(told)]);
  // (A message after it is the first the other hears of this chat.)
  expect((await api(app, me, "POST", `/api/conversations/${team}/messages`, { text: "在吗", clientTxn: "pin_after" })).status).toBe(201);
  const heard = await theirs.waitFor((e) => e.type === "message");
  expect(theirs.events.slice(0, heard).filter(told)).toEqual([]);
});
