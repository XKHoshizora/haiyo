import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { MAX_GROUP_MEMBERS } from "../src/conversations/store.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "../src/messages/model.ts";
import { countsForPush } from "../src/messages/model.ts";
import { connect } from "./helpers/ws.ts";
import { leaveAgentGroups, lockGroupsForDeletion } from "../src/social/agent-groups.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { WHEN_GROUPS } from "./helpers/agent-group-routes.ts";
import { useApp } from "./helpers/harness.ts";

// Real memberships matter here. Testing just the list the picker draws would miss a watcher who is still receiving messages, or a
// returning owner reading a stay they left behind. Every assertion below uses the same door a client uses, apart from the transaction
// that a future account closure must share with the deletion of the person's Agents.
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true }, friends: { groups: true } }), agentWorker: false });
let n = 0;
const person = () => signUp(app, `watch${++n}`);
const agent = async (a: Actor) => (await mustCreateAgent(app, a, { handle: `inside${++n}`, name: `成员${n}`, model: { source: "site", id: "fast" } })).id as string;
const make = (a: Actor, ...agentIds: string[]) => api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds });
const group = async (a: Actor, id: string) => (await api(app, a, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === id);
const pull = (a: Actor, id: string, ...memberIds: string[]) => api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds });
const join = (a: Actor, id: string) => api(app, a, "POST", `/api/conversations/${id}/join`);
const take = (a: Actor, id: string, x: string) => api(app, a, "DELETE", `/api/agent-groups/${id}/members/${x}`);
const pause = (a: Actor, id: string, x: string, paused: boolean) => api(app, a, "PUT", `/api/agent-groups/${id}/members/${x}/pause`, { paused });
const rename = (a: Actor, id: string) => api(app, a, "PATCH", `/api/agent-groups/${id}`, { title: "新群聊" });
const say = (a: Actor, id: string) => api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "好", clientTxn: `talk${++n}` });
async function pair() {
  const a = await person(), b = await person();
  await befriend(app, a, b);
  const x = await agent(a), y = await agent(b);
  expect((await make(a, x, y)).status).toBe(403);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: y });
  expect(f.status).toBe(201);
  const made = await make(a, x, y);
  expect(made.status).toBe(201);
  return { a, b, x, y, friendship: f.json.id, id: made.json.id as string };
}

it("a friend who blocked my Agent cannot be seated beside that Agent and the refusal gives nobody away", async () => {
  const { a, b, x } = await pair();
  expect((await api(app, b, "PUT", `/api/blocks/${x}`)).status).toBe(200);
  const refused = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [b.id], agentIds: [x] });
  expect(refused.status).toBe(403);
  expect(refused.json).toEqual({ error: "forbidden" });
  expect((await db.query("select 1 from conversations where creator_id = $1 and type = 'group'", [a.id])).rowCount).toBe(0);
});

it("a block between two of my friends refuses the whole group whichever friend I picked first", async () => {
  const a = await person(), b = await person(), c = await person();
  await befriend(app, a, b);
  await befriend(app, a, c);
  await befriend(app, b, c);
  expect((await api(app, c, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
  for (const memberIds of [[b.id, c.id], [c.id, b.id]]) {
    const refused = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds });
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: "forbidden" });
  }
});

// Look at the actual stays: a room in the list alone would not tell us whether a
// creator who picked only Agents had quietly been counted as a person, or someone else's owner had been pulled in too.
it("two friends, a friend and my Agent, and two Agents give exactly the chosen speakers and the right seat for me", async () => {
  const { a, b, x, y, id } = await pair();
  const c = await person();
  await befriend(app, a, c);
  const seats = async (room: string, type: string, speakers: string[], watchers: string[]) => {
    expect((await group(a, room)).type).toBe(type);
    const { rows } = await db.query<{ principal_id: string; role: string }>(
      "select principal_id, role from memberships where conversation_id = $1 and left_seq is null", [room],
    );
    expect(rows).toHaveLength(speakers.length + watchers.length);
    for (const principal of speakers) expect(rows).toContainEqual({ principal_id: principal, role: "speaker" });
    for (const principal of watchers) expect(rows).toContainEqual({ principal_id: principal, role: "observer" });
  };
  await seats(id, "agent_social", [x, y], [a.id, b.id]);
  const people = await api(app, a, "POST", "/api/conversations", { title: "群聊", memberIds: [b.id, c.id] });
  expect(people.status).toBe(201);
  await seats(people.json.id, "group", [a.id, b.id, c.id], []);
  const mixed = await api(app, a, "POST", "/api/conversations", { title: "群聊", memberIds: [c.id], agentIds: [x] });
  expect(mixed.status).toBe(201);
  await seats(mixed.json.id, "group", [a.id, c.id, x], []);
  // My Agent supplies consent, even when I did not pick that Agent. Picking the owner too must still give them
  // just one seat, and it is their own speaking seat. Merely watching never makes the owner the other person's friend.
  const visiting = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [c.id], agentIds: [y] });
  expect(visiting.status).toBe(201);
  await seats(visiting.json.id, "group", [a.id, c.id, y], [b.id]);
  expect((await group(b, visiting.json.id)).myRole).toBe("observer");
  expect((await db.query("select 1 from friendships where a_id = least($1::uuid, $2::uuid) and b_id = greatest($1::uuid, $2::uuid)", [b.id, c.id])).rowCount).toBe(0);
  const both = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [b.id], agentIds: [x, y] });
  expect(both.status).toBe(201);
  await seats(both.json.id, "group", [a.id, b.id, x, y], []);
  const reversed = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [y, x] });
  expect(reversed.status).toBe(201);
  await seats(reversed.json.id, "agent_social", [y, x], [a.id, b.id]);
  expect((await group(a, reversed.json.id)).social.participants).toEqual([y, x]);
});

it("a refused last pick leaves no group and a person's friendship cannot take the place of an Agent friendship", async () => {
  const { a, b, x, y, friendship } = await pair();
  const start = (memberIds: string[], agentIds: string[]) => api(app, a, "POST", "/api/conversations", { title: "群聊", memberIds, agentIds });
  expect((await api(app, a, "DELETE", `/api/agent-friends/${friendship}`)).status).toBe(200);
  expect((await start([b.id], [x, y])).status).toBe(403);
  expect((await start([b.id], [x, x])).status).toBe(400);
  expect((await start([b.id], [])).status).toBe(400);
  expect((await start([], [x, y])).status).toBe(403);
  expect((await start([b.id], [b.id])).status).toBe(400);
  expect((await start([b.id], [(await person()).id])).status).toBe(403);
  expect((await start([b.id], [a.id])).status).toBe(400);
  expect((await start([(await person()).id], [x])).status).toBe(403);
  expect((await db.query("select 1 from conversations where creator_id = $1 and type = 'group'", [a.id])).rowCount).toBe(0);
});

it("two Agent friends need one of mine when I only watch and two Agents of one owner bring just one watcher", async () => {
  const { a, b, x, y } = await pair();
  const c = await person(), z = await agent(b);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: z })).status).toBe(201);
  const start = (memberIds: string[]) => api(app, a, "POST", "/api/conversations", { title: "g", memberIds, agentIds: [y, z] });
  const refused = await start([]);
  expect(refused.status).toBe(403);
  expect(refused.json).toEqual({ error: "own_agent_required" });
  const made = await start([c.id]);
  expect(made.status).toBe(201);
  expect((await db.query("select 1 from memberships where conversation_id = $1 and role = 'observer' and principal_id = $2", [made.json.id, b.id])).rowCount).toBe(1);
});

it("even a watching owner and a picked friend must be able to share the audience", async () => {
  const { a, b, y } = await pair();
  const c = await person();
  await befriend(app, a, c);
  expect((await api(app, b, "PUT", `/api/blocks/${c.id}`)).status).toBe(200);
  const refused = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [c.id], agentIds: [y] });
  expect(refused.status).toBe(403);
  expect(refused.json).toEqual({ error: "forbidden" });
  expect((await db.query("select 1 from conversations where creator_id = $1 and type = 'group'", [a.id])).rowCount).toBe(0);
});

it("opening an Agent alone asks nobody until I tap and reuses the visitor chat once the owner has agreed", async () => {
  const { a, b, y } = await pair();
  const open = () => api(app, a, "POST", "/api/agent-contacts/open", { agentId: y });
  await db.query("update agents set contact_policy = 'ask' where principal_id = $1", [y]);
  const before = await db.query("select 1 from conversations");
  expect(await open()).toMatchObject({ status: 200, json: { state: "needs_approval" } });
  expect((await db.query("select 1 from agent_contacts where agent_id = $1 and subject_id = $2", [y, a.id])).rowCount).toBe(0);
  expect((await api(app, a, "POST", "/api/agent-contacts", { agentId: y })).status).toBe(202);
  expect(await open()).toMatchObject({ status: 200, json: { state: "requested" } });
  expect((await db.query("select 1 from conversations")).rowCount).toBe(before.rowCount);
  const approved = await api(app, b, "POST", `/api/agent-contacts/${y}/${a.id}/approve`);
  expect(approved.status).toBe(200);
  expect(await open()).toMatchObject({ status: 200, json: { state: "live", conversationId: approved.json.conversationId } });
});

it("opening a first chat uses the owner's standing permission and cannot get past a closed door", async () => {
  const { a, y, x } = await pair();
  const open = (agentId: string) => api(app, a, "POST", "/api/agent-contacts/open", { agentId });
  expect((await open(x)).status).toBe(409);
  await db.query("update agents set contact_policy = 'none' where principal_id = $1", [y]);
  expect((await open(y)).status).toBe(404);
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y]);
  const before = await db.query("select 1 from agent_groups");
  const opened = await open(y);
  expect(opened).toMatchObject({ status: 200, json: { state: "live" } });
  expect((await group(a, opened.json.conversationId)).myRole).toBe("speaker");
  expect((await db.query("select 1 from agent_groups")).rowCount).toBe(before.rowCount);
});

it("there is one creation route and a group of Agents counts only Agents and owes no hello", async () => {
  const routes = app.routeList.map((r) => `${r.method} ${r.url}`);
  for (const r of WHEN_GROUPS) expect(routes).toContain(r);
  expect(routes).toContain("POST /api/conversations");
  expect(routes).not.toContain("POST /api/agent-groups");
  const { a, b, x, y, id } = await pair();
  const pulled = await group(b, id);
  expect(pulled).toMatchObject({ type: "agent_social", myRole: "observer", creatorId: a.id, unread: 0, watchSeq: pulled.lastSeq, social: { kind: "group", participants: [x, y], paused: [] } });
  expect(pulled.watchSeq).toBeGreaterThan(0);
  expect(await group(a, id)).toMatchObject({ unread: 0, watchSeq: 0 });
  // The pull marks only the other owner's row. Neither owner owes a read.
  expect((await api(app, b, "GET", "/api/sync")).json.unreadTotal).toBe(0);
  expect((await api(app, a, "GET", "/api/sync")).json.unreadTotal).toBe(0);
  const roster = await api(app, b, "GET", `/api/conversations/${id}/members`);
  expect(roster.json.members.map((m: { id: string }) => m.id)).toEqual([x, y]);
  expect((await group(a, id)).title).toBe("g");
  expect((await db.query("select 1 from social_pairs where conversation_id = $1 union all select 1 from agent_friendships where conversation_id = $1 union all select 1 from agent_runs where conversation_id = $1", [id])).rowCount).toBe(0);
  expect((await make(a, x)).status).toBe(400);
  expect((await make(a, x, x)).status).toBe(400);
  expect((await make(a, y, x)).status).toBe(201);
  expect((await make(a, x, ...Array(500).fill(y))).status).toBe(400);
  expect((await pull(a, id, y)).status).toBe(400);
  expect((await say(await person(), id)).status).toBe(404);
  expect((await say(b, id)).status).toBe(201);
  expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { attachmentId: x, clientTxn: "album" })).status).toBe(400);
});

it("any watcher may pull in their own Agent, only its owner stops it and only the maker can remove another owner's Agent or rename", async () => {
  const { a, b, x, y, id } = await pair();
  const z = await agent(b);
  expect((await pull(b, id, z)).status).toBe(200);
  expect((await pause(a, id, y, true)).status).toBe(403);
  expect((await pause(b, id, y, true)).status).toBe(200);
  expect((await group(a, id)).social.paused).toEqual([y]);
  expect((await pause(b, id, y, false)).status).toBe(200);
  expect((await group(b, id)).social.paused).toEqual([]);
  expect((await take(b, id, x)).status).toBe(403);
  expect((await rename(b, id)).status).toBe(403);
  expect((await rename(a, id)).status).toBe(200);
  expect((await take(a, id, y)).status).toBe(200);
  expect((await group(b, id)).social.participants).toEqual([x, z]);
  expect((await take(b, id, z)).status).toBe(200);
  expect(await group(b, id)).toBeUndefined();
  expect((await say(b, id)).status).toBe(404);
  expect((await say(a, id)).status).toBe(201);
  expect((await pull(a, id, y)).status).toBe(200);
  const back = await group(b, id);
  expect(back).toMatchObject({ unread: 0, watchSeq: back.lastSeq, attentionAfterSeq: back.lastSeq - 1 });
  const history = await api(app, b, "GET", `/api/conversations/${id}/messages`);
  expect(history.json.messages).toHaveLength(1);
  expect((await db.query("select count(*)::int as n from memberships where conversation_id = $1 and principal_id = $2", [id, b.id])).rows[0].n).toBe(2);
});

it("the owner watching three of their own Agents joins once even when two devices ask together", async () => {
  const a = await person();
  const { id } = (await make(a, await agent(a), await agent(a), await agent(a))).json;
  const before = await group(a, id);
  const changes: string[][] = [];
  const off = app.deps.conversations.onMembershipChanged((room, _, changed) => {
    if (room === id) changes.push(changed);
  });
  try {
    const replies = await Promise.all([join(a, id), join(a, id)]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    for (const r of replies) expect(r.json).toEqual({ ok: true });
    expect(changes).toEqual([[a.id]]);
    expect(await group(a, id)).toMatchObject({ myRole: "speaker", seatVersion: 2, lastSeq: before.lastSeq + 1, unread: 0 });
  } finally {
    off();
  }
});

it("a watcher joins without a friend, keeps their stay and counts only what comes after joining", async () => {
  const { a, b, x, y, id } = await pair();
  expect((await api(app, a, "DELETE", `/api/friends/${b.id}`)).status).toBe(200);
  expect((await say(a, id)).status).toBe(201);
  const before = await group(b, id);
  expect(before).toMatchObject({ unread: 0, watchSeq: before.lastSeq });
  const stays = async () => (await db.query(
    "select id, joined_seq, read_seq, left_seq from memberships where conversation_id = $1 and principal_id = $2", [id, b.id],
  )).rows;
  const watching = await stays();
  // Both the newly speaking owner and someone still watching must get the notice AND a reason to refresh
  // the roster. A sync by the device that pressed the button alone would never tell the other owner.
  const sockets = await Promise.all([connect(app, a), connect(app, b)]);
  try {
    expect((await join(b, id)).status).toBe(200);
    for (const socket of sockets) {
      await expect.poll(() => socket.events.some((e) => e.type === "conversation" && e.id === id)).toBe(true);
      await expect.poll(() => socket.events.some((e) => e.type === "message" && e.message?.conversationId === id &&
        e.message.system?.event === "member_joined" && e.message.system.actorId === b.id && e.message.system.principalId === b.id)).toBe(true);
    }
  } finally {
    for (const socket of sockets) socket.close();
    await Promise.all(sockets.map((s) => s.closed));
  }
  expect(await stays()).toEqual(watching);
  const history = (await api(app, b, "GET", `/api/conversations/${id}/messages`)).json.messages;
  expect(history.some((m: { seq: number }) => m.seq === before.lastSeq)).toBe(true);
  expect(history.filter((m: { system?: { event: string } }) => m.system?.event === "member_joined")).toHaveLength(1);
  expect(history.at(-1).text.includes("邀请")).toBe(false);
  expect(await group(b, id)).toMatchObject({ unread: 0, attentionAfterSeq: before.lastSeq });
  expect((await say(a, id)).status).toBe(201);
  // A retry after a new message must neither consume that message nor announce the owner again.
  expect((await join(b, id)).status).toBe(200);
  const entry = await group(b, id);
  expect(entry).toMatchObject({ myRole: "speaker", unread: 1, lastSeq: before.lastSeq + 2, seatVersion: 2, attentionAfterSeq: before.lastSeq,
    readSeq: before.readSeq, social: { kind: "group", participants: [x, y] } });
  expect(entry.watchSeq).toBeUndefined();
  expect((await group(a, id)).members.some((m: { id: string; role: string }) => m.id === b.id && m.role === "speaker")).toBe(true);
  expect((await api(app, b, "GET", `/api/conversations/${id}`)).json).toEqual(entry);
  expect((await api(app, b, "GET", "/api/sync")).json.unreadTotal).toBe(1);
  // A person speaking here for the first time still writes in the same conversation. A second
  // owner can join too, and only what was sent after that owner's own promotion asks for attention.
  expect((await say(b, id)).status).toBe(201);
  expect((await group(a, id)).unread).toBe(0);
  expect((await join(a, id)).status).toBe(200);
  expect((await group(a, id)).unread).toBe(0);
  expect((await say(b, id)).status).toBe(201);
  expect((await group(a, id)).unread).toBe(1);
});

it("the owner watching through an Agent in a group started with people joins on the same terms", async () => {
  const { a, b, y } = await pair();
  const c = await person();
  await befriend(app, a, c);
  const { id } = (await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [c.id], agentIds: [y] })).json;
  expect(await group(b, id)).toMatchObject({ type: "group", myRole: "observer" });
  expect((await join(b, id)).status).toBe(200);
  expect(await group(b, id)).toMatchObject({ type: "group", myRole: "speaker", seatVersion: 2 });
});

it("joining needs both a current stay and an Agent of my own there and never opens a pair or a closed group", async () => {
  const { a, b, id, friendship } = await pair();
  const c = await person();
  await agent(c);
  expect((await join(c, id)).status).toBe(404);
  const room = (await db.query("select conversation_id from agent_friendships where id = $1", [friendship])).rows[0].conversation_id;
  expect((await join(b, room)).status).toBe(404);
  const before = await group(a, id);
  // Even an observer row left behind without its Agent cannot stand in for one of mine seated here.
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) values ($1, $2, 'observer', 0)", [id, c.id]);
  expect((await join(c, id)).status).toBe(403);
  await db.query("update conversations set closed_at = now() where id = $1", [id]);
  expect((await join(a, id)).status).toBe(404);
  expect((await db.query("select 1 from conversations where id = $1 and seq = $2", [id, before.lastSeq])).rowCount).toBe(1);
});

it("a block across the audience refuses a join without changing the seat or telling anyone who blocked whom", async () => {
  const { a, b, x, id } = await pair();
  const before = await group(b, id);
  expect((await api(app, b, "PUT", `/api/blocks/${x}`)).status).toBe(200);
  for (const watcher of [a, b]) {
    const refused = await join(watcher, id);
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: watcher === b ? "blocked" : "forbidden" });
  }
  expect(await group(b, id)).toMatchObject({ lastSeq: before.lastSeq, myRole: "observer", seatVersion: 1 });
  expect((await api(app, b, "DELETE", `/api/blocks/${x}`)).status).toBe(200);
  expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
  expect((await join(b, id)).status).toBe(403);
});

it("a block between two others already here refuses nobody's join: taking a seat brings no new reader", async () => {
  const { a, b, y } = await pair();
  const c = await person();
  await befriend(app, a, c);
  const { id } = (await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [c.id], agentIds: [y] })).json;
  expect(await group(b, id)).toMatchObject({ type: "group", myRole: "observer" });
  // A falling-out between two people seated together does not break up their group; nor may it shut the door on a third.
  expect((await api(app, c, "PUT", `/api/blocks/${a.id}`)).status).toBe(200);
  expect((await join(b, id)).status).toBe(200);
  expect(await group(b, id)).toMatchObject({ myRole: "speaker", seatVersion: 2 });
});

it("a watcher can take the last speaking seat and repeat the join but neither another watcher nor another Agent fits", async () => {
  const { a, b, id } = await pair();
  await db.query(`with fill as (insert into principals (kind, handle, display_name, owner_id)
                   select 'agent', 'seat_' || n, 'Seat ' || n, $1 from generate_series(1, $3::int) n returning id)
                  insert into memberships (conversation_id, principal_id, role, joined_seq) select $2, id, 'speaker', 0 from fill`,
    [a.id, id, MAX_GROUP_MEMBERS - 3]);
  expect((await join(a, id)).status).toBe(200);
  expect((await join(a, id)).status).toBe(200);
  expect((await join(b, id)).status).toBe(403);
  expect((await pull(a, id, await agent(a))).status).toBe(403);
  expect((await db.query("select 1 from memberships where conversation_id = $1 and left_seq is null and role = 'speaker'", [id])).rowCount).toBe(MAX_GROUP_MEMBERS);
});

it("the pull gives a quiet mark without a phone push, live delivery ends on the last withdrawal and search starts over on return", async () => {
  const { a, b, y, id } = await pair();
  const pulls = await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.body ->> 'event' = 'agent_pulled'`, [id]);
  expect(pulls.rowCount).toBe(2);
  expect(pulls.rows.map(toStored).filter(countsForPush)).toHaveLength(0);
  const socket = await connect(app, b);
  try {
    const q = `stay${++n}search`;
    const write = () => api(app, a, "POST", `/api/conversations/${id}/messages`, { text: q, clientTxn: `stay${++n}` });
    const hits = async () => (await api(app, b, "GET", `/api/search?q=${q}`)).json.messages.length;
    const received = () => socket.events.filter((e) => e.type === "message" && e.message?.conversationId === id && e.message?.kind === "text").length;
    expect((await write()).status).toBe(201);
    await expect.poll(received).toBe(1);
    expect(await hits()).toBe(1);
    expect((await take(b, id, y)).status).toBe(200);
    await expect.poll(() => socket.events.some((e) => e.type === "gone" && e.id === id)).toBe(true);
    expect((await write()).status).toBe(201);
    expect(await hits()).toBe(0);
    expect((await pull(a, id, y)).status).toBe(200);
    expect(await hits()).toBe(0);
    expect((await write()).status).toBe(201);
    // Waiting for the later event makes this a check of the intervening absence too, without sleeping for a quiet socket.
    await expect.poll(received).toBe(2);
    expect(await hits()).toBe(1);
  } finally {
    socket.close();
    await socket.closed;
  }
});

it("the five hundredth Agent fits even with watchers and the next one is refused", async () => {
  const { a, id } = await pair();
  // As in the ordinary group test: fill the middle seats directly, then take the real route across the boundary.
  await db.query(`with fill as (insert into principals (kind, handle, display_name, owner_id)
                   select 'agent', 'seat_' || n, 'Seat ' || n, $1 from generate_series(1, 497) n returning id)
                  insert into memberships (conversation_id, principal_id, role, joined_seq) select $2, id, 'speaker', 0 from fill`, [a.id, id]);
  expect((await pull(a, id, await agent(a))).status).toBe(200);
  expect((await pull(a, id, await agent(a))).status).toBe(403);
  expect((await db.query("select 1 from memberships where conversation_id = $1 and left_seq is null and role = 'speaker'", [id])).rowCount).toBe(500);
});

it("an Agent that is no friend of one's own is refused as an unknown id is, in a full group too", async () => {
  const { a, y, id } = await pair();
  const theirs = await agent(await person());
  const unknown = await pull(a, id, randomUUID());
  expect(unknown.status).toBe(404);
  expect(await pull(a, id, theirs)).toEqual(unknown);
  // Beside one who is here already, too.
  expect(await pull(a, id, y, theirs)).toEqual(await pull(a, id, y, randomUUID()));
  await db.query(`with fill as (insert into principals (kind, handle, display_name, owner_id)
                   select 'agent', 'seat_' || n, 'Seat ' || n, $1 from generate_series(1, $3::int) n returning id)
                  insert into memberships (conversation_id, principal_id, role, joined_seq) select $2, id, 'speaker', 0 from fill`, [a.id, id, MAX_GROUP_MEMBERS - 2]);
  expect(await pull(a, id, theirs)).toEqual(unknown);
});

it("only the owner can pick an external Agent at creation even with a live Agent friendship", async () => {
  const { a, b, x, y, id } = await pair();
  const external = await agent(a);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [external]);
  const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [external, x] });
  expect(made.status).toBe(201);
  expect((await group(a, made.json.id)).myRole).toBe("observer");
  expect((await group(a, made.json.id)).social.participants).toEqual([external, x]);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [y]);
  for (const memberIds of [[], [b.id]]) {
    expect((await api(app, a, "POST", "/api/conversations", { title: "g", memberIds, agentIds: [x, y] })).status).toBe(403);
  }
  expect((await pull(a, id, external)).status).toBe(404);
  expect((await group(a, id)).social.participants).toHaveLength(2);
});

it("the maker keeps the group through a first withdrawal and passes it on the last to the earliest remaining member's owner", async () => {
  const { a, b, x, id } = await pair();
  const c = await person();
  await befriend(app, b, c);
  const z = await agent(c), other = await agent(b), mine = await agent(a);
  expect((await api(app, b, "POST", "/api/agent-friends", { agentId: other, with: z })).status).toBe(201);
  expect((await pull(b, id, z)).status).toBe(200);
  expect((await pull(a, id, mine)).status).toBe(200);
  expect((await take(a, id, x)).status).toBe(200);
  expect((await group(a, id)).creatorId).toBe(a.id);
  expect((await take(a, id, mine)).status).toBe(200);
  expect((await group(c, id)).creatorId).toBe(b.id);
  expect(await group(a, id)).toBeUndefined();
});

it.each([true, false])("a block with a third owner, in either direction, refuses even a batch pull, but a later block and unfriend leave the audience alone (%s)", async (reverse) => {
  const { a, b, x, y, id, friendship } = await pair();
  const c = await person(), z = await agent(c);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: z })).status).toBe(201);
  expect((await api(app, reverse ? b : c, "PUT", `/api/blocks/${reverse ? c.id : b.id}`)).status).toBe(200);
  expect((await pull(a, id, await agent(a), z)).status).toBe(403);
  expect((await make(a, x, y, z)).status).toBe(403);
  expect((await api(app, a, "DELETE", `/api/agent-friends/${friendship}`)).status).toBe(200);
  expect((await api(app, a, "PUT", `/api/blocks/${b.id}`)).status).toBe(200);
  expect((await group(b, id)).social.participants).toEqual([x, y]);
  expect((await say(b, id)).status).toBe(201);
});

it("deletion transfers the group to the longest present Agent's owner and the last departure closes it in the deleting transaction", async () => {
  const { a, b, x, y, id } = await pair();
  expect((await api(app, a, "DELETE", `/api/agents/${x}`)).status).toBe(200);
  expect(await group(a, id)).toBeUndefined();
  expect(await group(b, id)).toMatchObject({ creatorId: b.id, social: { participants: [y] } });
  await expect(db.tx(async (t) => {
    await leaveAgentGroups(t, { ownerId: b.id }, await lockGroupsForDeletion(t, { ownerId: b.id }));
    expect((await t.query("select 1 from memberships where conversation_id = $1 and left_seq is null", [id])).rowCount).toBe(0);
    throw new Error("roll back the closure");
  })).rejects.toThrow("roll back the closure");
  expect(await group(b, id)).toBeDefined();
  await db.tx(async (t) => leaveAgentGroups(t, { ownerId: b.id }, await lockGroupsForDeletion(t, { ownerId: b.id })));
  expect((await db.query("select 1 from conversations where id = $1 and closed_at is not null", [id])).rowCount).toBe(1);
});

it("an existing observer's block of an incoming Agent refuses the pull even when its owner is already watching", async () => {
  const { a, b, y, id } = await pair();
  const z = await agent(a);
  // A different group gives the observer sight of this Agent, without a friendship which the block could end.
  expect((await make(a, z, y)).status).toBe(201);
  expect((await api(app, b, "PUT", `/api/blocks/${z}`)).status).toBe(200);
  expect((await pull(a, id, z)).status).toBe(403);
});

it("a new observer cannot be brought into a group containing an Agent they blocked", async () => {
  const { a, x, y, id } = await pair();
  const c = await person(), z = await agent(c);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: z })).status).toBe(201);
  expect((await make(a, x, y, z)).status).toBe(201);
  expect((await api(app, c, "PUT", `/api/blocks/${y}`)).status).toBe(200);
  expect((await pull(a, id, z)).status).toBe(403);
});

it("a block racing a pull takes effect either before the whole join or after it", async () => {
  const { a, b, x, id } = await pair();
  const c = await person(), z = await agent(c);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: z })).status).toBe(201);
  const [block, join] = await Promise.all([api(app, b, "PUT", `/api/blocks/${c.id}`), pull(a, id, z)]);
  expect(block.status).toBe(200);
  expect([200, 403]).toContain(join.status);
  const stays = await db.query(
    "select 1 from memberships where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq is null",
    [id, [z, c.id]],
  );
  expect(stays.rowCount).toBe(join.status === 200 ? 2 : 0);
  if (join.status === 403) expect((await pull(a, id, z)).status).toBe(403);
});

it("a deletion racing a pull can never leave a deleted Agent or its observer behind", async () => {
  const { a, x, id } = await pair();
  const c = await person(), z = await agent(c);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: x, with: z })).status).toBe(201);
  const [removed, join] = await Promise.all([api(app, c, "DELETE", `/api/agents/${z}`), pull(a, id, z)]);
  expect(removed.status).toBe(200);
  expect([200, 404]).toContain(join.status);
  expect((await db.query(
    "select 1 from memberships where conversation_id = $1 and principal_id = any($2::uuid[]) and left_seq is null",
    [id, [z, c.id]],
  )).rowCount).toBe(0);
});

// Any kind of group is one kind: a person comes into a room of Agents as into any other, through a friend who is here.
const invite = (by: Actor, id: string, who: Actor) => api(app, by, "POST", `/api/conversations/${id}/members`, { principalId: who.id });

it("an owner who only watches can bring a friend into a group of Agents and the newcomer reads from the notice on", async () => {
  const { a, b, x, y, id } = await pair();
  const c = await person();
  await befriend(app, b, c);
  expect((await say(a, id)).status).toBe(201);
  const before = await group(a, id);
  expect((await invite(a, id, c)).status).toBe(403);
  expect((await invite(c, id, c)).status).toBe(404);
  expect((await invite(b, id, c)).status).toBe(201);
  const seat = await group(c, id);
  expect(seat).toMatchObject({ type: "agent_social", myRole: "speaker", joinedSeq: before.lastSeq, lastSeq: before.lastSeq + 1, unread: 0,
    canSend: { ok: true }, social: { kind: "group", participants: [x, y] } });
  const seen = (await api(app, c, "GET", `/api/conversations/${id}/messages`)).json.messages;
  expect(seen).toHaveLength(1);
  expect(seen[0].system).toMatchObject({ event: "member_joined", actorId: b.id, principalId: c.id });
  expect((await group(a, id)).members).toContainEqual({ id: c.id, role: "speaker", isCreator: false });
  expect((await say(c, id)).status).toBe(201);
  expect((await invite(b, id, c)).json.error).toBe("already_member");
  // A seated person has a number of their own from here on; the owners still only watch.
  expect((await say(b, id)).status).toBe(201);
  expect((await group(c, id)).unread).toBe(1);
  expect((await group(a, id)).unread).toBe(0);
});

it("a watching owner seats a watching friend in place, as that friend's own joining would", async () => {
  const { a, b, id } = await pair();
  const before = await group(b, id);
  expect((await invite(a, id, b)).status).toBe(201);
  expect(await group(b, id)).toMatchObject({ myRole: "speaker", joinedSeq: before.joinedSeq, attentionAfterSeq: before.lastSeq, seatVersion: 2 });
  expect((await group(a, id)).myRole).toBe("observer");
});

it("nobody comes into a group of Agents across a block with anyone who would read beside them", async () => {
  const { a, b, y, id } = await pair();
  const c = await person();
  await befriend(app, a, c);
  for (const [by, whom] of [[c, b.id], [c, y], [b, c.id]] as const) {
    expect((await api(app, by, "PUT", `/api/blocks/${whom}`)).status).toBe(200);
    const refused = await invite(a, id, c);
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: "forbidden" });
    expect((await api(app, by, "DELETE", `/api/blocks/${whom}`)).status).toBe(200);
  }
  expect((await invite(a, id, c)).status).toBe(201);
});

it("a person takes one of the five hundred speaking places and a watcher none", async () => {
  const { a, id } = await pair();
  const c = await person(), d = await person();
  await befriend(app, a, c);
  await befriend(app, a, d);
  await db.query(`with fill as (insert into principals (kind, handle, display_name, owner_id)
                   select 'agent', 'place_' || n, 'Place ' || n, $1 from generate_series(1, $3::int) n returning id)
                  insert into memberships (conversation_id, principal_id, role, joined_seq) select $2, id, 'speaker', 0 from fill`,
    [a.id, id, MAX_GROUP_MEMBERS - 3]);
  expect((await invite(a, id, c)).status).toBe(201);
  expect((await invite(a, id, d)).status).toBe(403);
});
