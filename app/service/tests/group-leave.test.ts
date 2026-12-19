import { expect, it } from "vitest";
import { MAX_GROUP_MEMBERS } from "../src/conversations/store.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

// The two storage kinds still have different workers. Run each all the way to a posted reply:
// finding the Agent in the list would miss a lost turn or a worker that now refuses the owner.
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0 },
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false,
});

let n = 0;
const person = () => signUp(app, `leaver${++n}`);
const agent = (owner: Actor) => mustCreateAgent(app, owner, { handle: `helper${++n}`, model: { source: "site", id: "fast" } });
const join = (me: Actor, id: string) => api(app, me, "POST", `/api/conversations/${id}/join`);
const leave = (me: Actor, id: string, keepAgents: boolean) => api(app, me, "POST", `/api/conversations/${id}/leave`, { keepAgents });
const remove = (me: Actor, id: string, who: Actor, keepAgents: boolean) => api(app, me, "POST", `/api/conversations/${id}/members/${who.id}/remove`, { keepAgents });
const invite = (me: Actor, id: string, who: Actor) => api(app, me, "POST", `/api/conversations/${id}/members`, { principalId: who.id });
const history = async (me: Actor, id: string) => (await api(app, me, "GET", `/api/conversations/${id}/messages`)).json.messages;
const sync = async (me: Actor) => (await api(app, me, "GET", "/api/sync")).json;
const group = async (me: Actor, id: string) => (await sync(me)).conversations.find((c: { id: string }) => c.id === id);
const say = (me: Actor, id: string, text: string) => api(app, me, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `leave${++n}` });

async function start(kind: string) {
  const a = await person(), b = await person();
  await befriend(app, a, b);
  const x = await agent(a), y = await agent(b), z = await agent(a);
  const friendship = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(friendship.status).toBe(201);
  // As in agent-group-turns, clear the pair's first hello. Otherwise a tick can quite correctly
  // answer in that older conversation while the question in this one is still waiting.
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [friendship.json.id]);
  const made = await api(app, a, "POST", "/api/conversations", {
    title: "群聊", memberIds: kind === "group" ? [b.id] : [], agentIds: [x.id, y.id, z.id],
  });
  expect(made.status).toBe(201);
  const id = made.json.id as string;
  if (kind === "agent_social") {
    expect((await join(a, id)).status).toBe(200);
    await db.query("update agents set proactive = true where principal_id = any($1::uuid[])", [[x.id, y.id, z.id]]);
  }
  expect(await group(a, id)).toMatchObject({ type: kind, myRole: "speaker" });
  return { a, b, x, y, z, id };
}

const kinds = ["group", "agent_social"];
it.each(["removal", "withdrawal", "deletion"])("a watcher's access ends with their last Agent on %s in an ordinary group", async (how) => {
  const { a, b, y, id } = await start("group");
  const other = await agent(b);
  const members = `/api/conversations/${id}/members`;
  expect((await api(app, b, "POST", members, { principalId: other.id })).status).toBe(201);
  expect((await leave(b, id, true)).status).toBe(200);
  const takeOut = (agentId: string) => how === "deletion"
    ? api(app, b, "DELETE", `/api/agents/${agentId}`)
    : api(app, how === "removal" ? a : b, "DELETE", `${members}/${agentId}`);
  expect((await takeOut(other.id)).status).toBe(200);
  expect((await group(b, id)).myRole).toBe("observer");
  expect((await takeOut(y.id)).status).toBe(200);
  // Both stays end at that one notice. Checking the roster alone would miss a lost refresh
  // or a server that still accepts a send at the old address after hiding the row from sync.
  const after = await group(a, id);
  expect((await db.query(
    "select 1 from memberships where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq = $3",
    [id, [y.id, b.id], after.lastSeq],
  )).rowCount).toBe(2);
  expect(await group(b, id)).toBeUndefined();
  expect((await api(app, b, "GET", `/api/conversations/${id}/messages`)).status).toBe(404);
  expect((await say(b, id, "1")).status).toBe(404);
});

it.each(["withdrawal", "removal", "deletion"])("a speaker in a group started with Agents keeps the same seat after the last Agent's %s", async (how) => {
  const { a, b, y, id } = await start("agent_social");
  expect((await join(b, id)).status).toBe(200);
  const before = await group(b, id);
  const removed = how === "deletion"
    ? await api(app, b, "DELETE", `/api/agents/${y.id}`)
    : await api(app, how === "removal" ? a : b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  expect(removed.status).toBe(200);
  expect(await group(b, id)).toMatchObject({ myRole: "speaker", seatVersion: before.seatVersion, lastSeq: before.lastSeq + 1 });
  expect((await api(app, b, "GET", `/api/conversations/${id}/messages`)).status).toBe(200);
  expect((await leave(b, id, false)).status).toBe(200);
  expect(await group(b, id)).toBeUndefined();
});

it("the maker who joined can stay on after every Agent has gone and close the group by leaving", async () => {
  const { a, b, x, y, z, id } = await start("agent_social");
  const withdraw = (me: Actor, agentId: string) => api(app, me, "DELETE", `/api/agent-groups/${id}/members/${agentId}`);
  for (const agent of [x, z]) expect((await withdraw(a, agent.id)).status).toBe(200);
  expect((await group(b, id)).creatorId).toBe(a.id);
  expect((await withdraw(b, y.id)).status).toBe(200);
  expect(await group(b, id)).toBeUndefined();
  expect(await group(a, id)).toMatchObject({ myRole: "speaker", creatorId: a.id, closed: false });
  expect((await say(a, id, "1")).status).toBe(201);
  await app.friends.idle();
  expect((await leave(a, id, false)).status).toBe(200);
  expect((await db.query("select 1 from conversations where id = $1 and closed_at is not null", [id])).rowCount).toBe(1);
});

it.each(kinds)("leaving my Agents in %s changes my seat once and I can watch them answer and join again", async (kind) => {
  const { a, b, x, y, z, id } = await start(kind);
  const stays = async () => (await db.query(
    "select id, principal_id, joined_seq, read_seq, left_seq from memberships where conversation_id = $1 order by id", [id],
  )).rows;
  const before = await stays();
  if (kind === "agent_social") judge.answer(() => ({ hush: 1 }));
  expect((await say(b, id, "有空吗？")).status).toBe(201);
  await app.friends.idle();
  const speaking = await group(a, id);
  expect(speaking.unread).toBe(1);
  const replies = await Promise.all([leave(a, id, true), leave(a, id, true)]);
  expect(replies.map((r) => r.status)).toEqual([200, 200]);
  expect(await stays()).toEqual(before);
  const watching = await group(a, id);
  expect(watching).toMatchObject({ myRole: "observer", creatorId: a.id, seatVersion: speaking.seatVersion + 1,
    lastSeq: speaking.lastSeq + 1, watchSeq: speaking.lastSeq, unread: 0, readSeq: speaking.readSeq });
  expect((await sync(a)).unreadTotal).toBe(0);
  const speakers = watching.members.filter((m: { role: string }) => m.role === "speaker").map((m: { id: string }) => m.id);
  expect(speakers).toEqual(expect.arrayContaining([x.id, y.id, z.id]));
  expect(speakers).not.toContain(a.id);
  const history = (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages;
  expect(history.at(-1).system).toMatchObject({ event: "member_left", principalId: a.id, actorId: a.id, newCreatorId: null });

  if (kind === "agent_social") judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  expect((await say(a, id, `@${x.handle} 你怎么看？`)).status).toBe(201);
  await app.friends.idle();
  if (kind === "agent_social") {
    expect((await db.query("select 1 from agent_groups where conversation_id = $1 and waiting[1] = $2", [id, x.id])).rowCount).toBe(1);
    expect(await app.friends.tick()).toBe(1);
    // Two owners share this room. The guard also needs its answer before the worker
    // may post, unlike the single-owner examples where nobody else can learn anything.
    judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0, "reveals_*": 0 }));
  }
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect((await db.query(
    "select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' and seq > $3", [id, x.id, watching.lastSeq],
  )).rowCount).toBe(1);
  const answered = await group(a, id);
  expect(answered).toMatchObject({ unread: 0, watchSeq: answered.lastSeq, seatVersion: watching.seatVersion });
  expect((await sync(a)).unreadTotal).toBe(0);
  expect((await leave(a, id, true)).status).toBe(200);
  expect((await group(a, id)).lastSeq).toBe(answered.lastSeq);
  expect((await join(a, id)).status).toBe(200);
  expect(await group(a, id)).toMatchObject({ myRole: "speaker", unread: 0, attentionAfterSeq: answered.lastSeq, seatVersion: watching.seatVersion + 1 });
});

it("an owner who joined an idle group can call their Agent and see one reply", async () => {
  const { a, x, id } = await start("agent_social");
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  expect((await say(a, id, `@${x.handle}`)).status).toBe(201);
  await app.friends.idle();
  expect((await db.query("select 1 from agent_groups where conversation_id = $1 and waiting[1] = $2", [id, x.id])).rowCount).toBe(1);
  expect(await app.friends.tick()).toBe(1);
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0, "reveals_*": 0 }));
  gateway.reply("1");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, x.id])).rowCount).toBe(1);
});

it.each(kinds)("a member can invite a friend watching %s without starting a new stay", async (kind) => {
  const { a, b, id } = await start(kind);
  if (kind === "group") expect((await leave(b, id, true)).status).toBe(200);
  const stays = async () => (await db.query(
    "select id, joined_seq, read_seq, left_seq from memberships where conversation_id = $1 and principal_id = $2", [id, b.id],
  )).rows;
  const before = await group(b, id);
  expect(before.myRole).toBe("observer");
  const original = await stays();
  const pull = () => api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: b.id });
  expect((await pull()).status).toBe(201);
  expect(await stays()).toEqual(original);
  expect(await group(b, id)).toMatchObject({ myRole: "speaker", seatVersion: before.seatVersion + 1, attentionAfterSeq: before.lastSeq,
    lastSeq: before.lastSeq + 1, unread: 0 });
  const history = (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages;
  expect(history.at(-1).system).toMatchObject({ event: "member_joined", actorId: a.id, principalId: b.id });
  expect((await join(b, id)).status).toBe(200);
  expect((await group(b, id)).lastSeq).toBe(before.lastSeq + 1);
});

it.each(kinds)("the notice in %s says I still watch through my Agent only when I stay", async (kind) => {
  const { a, b, id } = await start(kind);
  expect((await leave(a, id, true)).status).toBe(200);
  const history = async () => (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages;
  const notice = (await history()).at(-1);
  expect(notice.system).toMatchObject({ event: "member_left", watching: true });
  expect(notice.text.endsWith("不再是群成员，因 Agent 还在群里，仍可旁观")).toBe(true);
  expect((await join(a, id)).status).toBe(200);
  expect((await leave(a, id, false)).status).toBe(200);
  const left = (await history()).findLast((m: { system?: { principalId: string } }) => m.system?.principalId === a.id);
  expect(left.system.watching).toBeUndefined();
  expect(left.text.includes("退出了群聊")).toBe(true);
});

it.each(kinds)("when I leave %s with my Agents only our stays end and the next owner takes over once", async (kind) => {
  const { a, b, x, y, z, id } = await start(kind);
  const before = await group(b, id);
  const replies = await Promise.all([leave(a, id, false), leave(a, id, false)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 404]);
  expect(await group(a, id)).toBeUndefined();
  expect((await api(app, a, "GET", `/api/conversations/${id}/messages`)).status).toBe(404);
  const after = await group(b, id);
  expect(after).toMatchObject({ creatorId: b.id, closed: false, lastSeq: before.lastSeq + 3 });
  expect(after.members.map((m: { id: string }) => m.id).sort()).toEqual([b.id, y.id].sort());
  const notices = (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages.slice(-3);
  expect(notices.map((m: { system: { event: string } }) => m.system.event)).toEqual(Array(3).fill("member_left"));
  expect(notices.map((m: { system: { principalId: string } }) => m.system.principalId).sort()).toEqual([a.id, x.id, z.id].sort());
  expect(notices.filter((m: { system: { newCreatorId: string } }) => m.system.newCreatorId === b.id)).toHaveLength(1);
  if (kind === "agent_social") expect((await join(b, id)).status).toBe(200);
  expect((await leave(b, id, false)).status).toBe(200);
  expect((await db.query("select 1 from conversations where id = $1 and closed_at is not null", [id])).rowCount).toBe(1);
  expect((await db.query("select 1 from memberships where conversation_id = $1 and left_seq is null", [id])).rowCount).toBe(0);
});

it.each(kinds)("a person with no Agent in %s leaves alone and a retry cannot announce them again", async (kind) => {
  const { a, id } = await start(kind);
  const c = await person();
  // A pull of a person into an Agent group is still to come. Seat that member directly so leaving
  // never depends on finding an Agent through which the caller first got here.
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'speaker', 0)", [id, c.id]);
  const before = await group(a, id);
  expect((await leave(c, id, true)).status).toBe(403);
  expect((await leave(c, id, false)).status).toBe(200);
  expect((await leave(c, id, false)).status).toBe(404);
  expect(await group(c, id)).toBeUndefined();
  const after = await group(a, id);
  expect(after.lastSeq).toBe(before.lastSeq + 1);
  expect(after.members).toEqual(before.members.filter((m: { id: string }) => m.id !== c.id));
});

it.each([false, true])("a joined owner can leave after Agent groups are switched off (keep Agents: %s)", async (keep) => {
  const { a, b, id } = await start("agent_social");
  const friends = app.deps.config.friends;
  const before = friends.groups;
  friends.groups = false;
  try {
    expect((await group(a, id)).myRole).toBe("speaker");
    expect((await join(b, id)).status).toBe(404);
    expect((await remove(a, id, b, false)).status).toBe(404);
    expect((await leave(a, id, keep)).status).toBe(200);
    const after = await group(a, id);
    if (keep) expect(after.myRole).toBe("observer");
    else expect(after).toBeUndefined();
    expect((await group(b, id)).myRole).toBe("observer");
  } finally {
    friends.groups = before;
  }
});

it("a stale leave cannot withdraw the Agents of someone already watching or end a pair", async () => {
  const { a, b, id } = await start("agent_social");
  const before = await group(b, id);
  expect((await leave(b, id, false)).status).toBe(403);
  expect(await group(b, id)).toEqual(before);
  const pair = (await db.query("select conversation_id from agent_friendships")).rows[0].conversation_id;
  expect((await leave(a, pair, false)).status).toBe(404);
  expect((await leave(a, pair, true)).status).toBe(404);
});

it("a watcher sees their own block on rejoining but learns nothing about someone else's block", async () => {
  const { a, b, id } = await start("group");
  expect((await leave(b, id, true)).status).toBe(200);
  expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
  expect((await join(b, id)).json).toEqual({ error: "forbidden" });
  expect((await api(app, b, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
  expect((await join(b, id)).json).toEqual({ error: "blocked" });
  expect((await group(b, id)).myRole).toBe("observer");
});

it("going back to watching frees the last place for another speaker in an ordinary group", async () => {
  const { a, b, id } = await start("group");
  await db.query(`with fill as (insert into principals (kind, handle, display_name, owner_id)
                   select 'agent', 'seat_' || n, 'Seat ' || n, $1 from generate_series(1, $3::int) n returning id)
                  insert into memberships (conversation_id, principal_id, role, joined_seq) select $2, id, 'speaker', 0 from fill`,
    [a.id, id, MAX_GROUP_MEMBERS - 5]);
  const add = async () => api(app, b, "POST", `/api/conversations/${id}/members`, { principalId: (await agent(b)).id });
  expect((await add()).status).toBe(403);
  expect((await leave(a, id, true)).status).toBe(200);
  expect((await add()).status).toBe(201);
  expect(await join(a, id)).toMatchObject({ status: 403, json: { error: "group_full" } });
});

// Who is asked, what each answer takes away and who hears of it. The Agents' work goes on through one answer and
// ends with the other, so a removal is judged by what they can still do, not by the list alone.
it.each(kinds)("the creator can take just the person out of %s: their Agents go on and the person watches until somebody invites them back", async (kind) => {
  const { a, b, x, y, z, id } = await start(kind);
  if (kind === "agent_social") expect((await join(b, id)).status).toBe(200);
  const before = await group(b, id);
  expect(before.myRole).toBe("speaker");
  // Only the creator. The same refusal whichever answer was picked.
  for (const keep of [true, false]) expect((await remove(b, id, a, keep)).status).toBe(403);
  const gone = await Promise.all([remove(a, id, b, true), remove(a, id, b, true)]);
  expect(gone.map((r) => r.status)).toEqual([200, 200]);
  const watching = await group(b, id);
  expect(watching).toMatchObject({ myRole: "observer", removed: true, seatVersion: before.seatVersion + 1, lastSeq: before.lastSeq + 1, unread: 0 });
  expect(watching.members.filter((m: { role: string }) => m.role === "speaker").map((m: { id: string }) => m.id).sort()).toEqual([a.id, x.id, y.id, z.id].sort());
  const notice = (await history(b, id)).at(-1);
  expect(notice.system).toMatchObject({ event: "member_removed", actorId: a.id, principalId: b.id, watching: true });
  expect(notice.text.endsWith("的 Agent 还在群里，仍可旁观")).toBe(true);
  // Looking and writing stay, as for any owner whose Agent is here. The way back does not: it takes an invitation.
  expect((await join(b, id)).status).toBe(403);
  expect((await say(b, id, "我还在看")).status).toBe(201);
  await app.friends.idle();
  expect((await invite(a, id, b)).status).toBe(201);
  const back = await group(b, id);
  expect(back).toMatchObject({ myRole: "speaker", seatVersion: before.seatVersion + 2, unread: 0 });
  expect(back.removed).toBeUndefined();
  // Having been invited back, leaving and coming back are the person's own again.
  expect((await leave(b, id, true)).status).toBe(200);
  expect((await group(b, id)).removed).toBeUndefined();
  expect((await join(b, id)).status).toBe(200);
});

it.each(kinds)("the creator can take a person out of %s together with their Agents and nobody is left reading", async (kind) => {
  const { a, b, x, y, z, id } = await start(kind);
  if (kind === "agent_social") expect((await join(b, id)).status).toBe(200);
  const before = await group(a, id);
  expect((await remove(a, id, b, false)).status).toBe(200);
  expect(await group(b, id)).toBeUndefined();
  expect((await api(app, b, "GET", `/api/conversations/${id}/messages`)).status).toBe(404);
  const after = await group(a, id);
  expect(after).toMatchObject({ creatorId: a.id, lastSeq: before.lastSeq + 2 });
  expect(after.members.map((m: { id: string }) => m.id).sort()).toEqual([a.id, x.id, z.id].sort());
  const notices = (await history(a, id)).slice(-2).map((m: { system: Record<string, unknown> }) => m.system);
  expect(notices).toContainEqual(expect.objectContaining({ event: "member_removed", actorId: a.id, principalId: b.id }));
  expect(notices.find((s: { event: string }) => s.event === "member_removed").watching).toBeUndefined();
  expect(notices).toContainEqual(expect.objectContaining({ event: "member_left", actorId: b.id, principalId: y.id, newCreatorId: null }));
  expect((await remove(a, id, b, false)).status).toBe(404);
});

it.each(kinds)("in %s someone without an Agent is simply taken out whichever answer reaches the service", async (kind) => {
  for (const keep of [true, false]) {
    const { a, id } = await start(kind);
    const c = await person();
    await befriend(app, a, c);
    expect((await invite(a, id, c)).status).toBe(201);
    expect((await remove(a, id, c, keep)).status).toBe(200);
    expect(await group(c, id)).toBeUndefined();
    const last = (await history(a, id)).at(-1).system;
    expect(last).toMatchObject({ event: "member_removed", principalId: c.id });
    expect(last.watching).toBeUndefined();
  }
});

it("an Agent's answer under way survives the removal of its owner alone", async () => {
  const { a, b, y, id } = await start("group");
  expect((await say(a, id, `@${y.handle} 你怎么看？`)).status).toBe(201);
  expect((await remove(a, id, b, true)).status).toBe(200);
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, y.id])).rowCount).toBe(1);
  // An Agent is taken out by its own route; a person who was never here is nobody to remove.
  expect((await api(app, a, "POST", `/api/conversations/${id}/members/${y.id}/remove`, { keepAgents: true })).status).toBe(403);
  expect((await remove(a, id, await person(), true)).status).toBe(404);
});
