import { describe, expect, it } from "vitest";
import { personReach } from "../src/errands/person-reach.ts";
import { api, befriend, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * 停用账号 and the PERSON's visibility (B34 review B5; docs/design/2026-12-07-admin-foundation.md §3 "What 停用账号 stops": "the person and
 * their Agents are 'not there' to others for new contact — search, friend requests, mentions, errands … Messages already in shared
 * conversations stay"). Their Agents are covered by social/reach.ts. Here the person: not found by handle nor in a friend's circle, no
 * friend request to them and none of theirs accepted, not put into a group, not named by a mention, no new errand card to them, and no
 * message to them in a direct chat, which nobody would read. What stays: the groups and direct chat they share, and what was said there.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000" }, config: SOCIAL_ON, agentWorker: false });

let n = 0;
async function world() {
  const tag = `${++n}${Math.random().toString(36).slice(2, 5)}`;
  const p = await signUp(app, `vp${tag}`);
  const f = await signUp(app, `vf${tag}`);
  const g2 = await signUp(app, `vg${tag}`);
  const s = await signUp(app, `vs${tag}`);
  const shared = await group(app, f, "老朋友", [p, g2]);
  return { tag, p, f, g2, s, shared };
}
const disable = (id: string) => db.query("update principals set disabled_at = now() where id = $1", [id]);

describe("a disabled person is not there for new contact (B5)", () => {
  it("lookup by handle and the search: not found; a friend's circle does not hold them", async () => {
    const w = await world();
    expect((await api(app, w.s, "GET", `/api/principals/lookup?handle=${w.p.handle}`)).status).toBe(200);
    await disable(w.p.id);
    expect((await api(app, w.s, "GET", `/api/principals/lookup?handle=${w.p.handle}`)).status).toBe(404);
    const exact = await api(app, w.s, "GET", `/api/principals/search?q=${w.p.handle}&exact=1`);
    expect(exact.status).toBe(200);
    expect(exact.json.exact).toBeNull();
    const circle = await api(app, w.f, "GET", `/api/principals/search?q=${w.p.handle}`);
    expect(circle.json.circle.map((c: { id: string }) => c.id)).not.toContain(w.p.id);
  });

  it("no friend request to them (404, as a handle nobody has); their outstanding request cannot be accepted (404)", async () => {
    const w = await world();
    const theirs = await api<{ id: string }>(app, w.p, "POST", "/api/friend-requests", { handle: w.s.handle });
    expect(theirs.status).toBe(201);
    await disable(w.p.id);
    expect((await api(app, w.s, "POST", "/api/friend-requests", { handle: w.p.handle })).status).toBe(404);
    expect((await api(app, w.s, "POST", `/api/friend-requests/${theirs.json.id}/accept`)).status).toBe(404);
    expect((await db.query("select count(*)::int as n from friendships where (a_id = $1 and b_id = $2) or (a_id = $2 and b_id = $1)", [w.p.id, w.s.id])).rows[0].n).toBe(0);
    // Declining it is no contact: still possible.
    expect((await api(app, w.s, "POST", `/api/friend-requests/${theirs.json.id}/reject`)).status).toBe(200);
  });

  it("a friend cannot put them into a new group nor add them to one; the group they share stays", async () => {
    const w = await world();
    await befriend(app, w.f, w.s);
    await disable(w.p.id);
    expect((await api(app, w.f, "POST", "/api/conversations", { title: "新群", memberIds: [w.p.id, w.s.id] })).status).toBe(403);
    const other = await api<{ id: string }>(app, w.f, "POST", "/api/conversations", { title: "另一个", memberIds: [w.s.id, w.g2.id] });
    expect(other.status).toBe(201);
    expect((await api(app, w.f, "POST", `/api/conversations/${other.json.id}/members`, { principalId: w.p.id })).status).toBe(403);
    // The shared group: P is still a member, and a message there is sent as before.
    expect((await db.query("select count(*)::int as n from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null", [w.shared, w.p.id])).rows[0].n).toBe(1);
    expect((await api(app, w.f, "POST", `/api/conversations/${w.shared}/messages`, { text: "还在吗", clientTxn: `vk${w.tag}` })).status).toBe(201);
  });

  it("a mention does not name them", async () => {
    const w = await world();
    const mentionsOf = async (txn: string) =>
      ((await db.query<{ m: Array<{ id: string }> | null }>("select mentions as m from messages where conversation_id = $1 and client_txn = $2", [w.shared, txn])).rows[0]!.m ?? []).map((x) => x.id);
    expect((await api(app, w.f, "POST", `/api/conversations/${w.shared}/messages`, { text: `@${w.p.handle} 你好`, clientTxn: `vm1${w.tag}` })).status).toBe(201);
    expect(await mentionsOf(`vm1${w.tag}`)).toContain(w.p.id);
    await disable(w.p.id);
    expect((await api(app, w.f, "POST", `/api/conversations/${w.shared}/messages`, { text: `@${w.p.handle} 你好`, clientTxn: `vm2${w.tag}` })).status).toBe(201);
    expect(await mentionsOf(`vm2${w.tag}`)).not.toContain(w.p.id);
  });

  it("no message to them in the direct chat, nor said to have been sent: `account_unavailable`, before a send and as it is refused; the group goes on, and once restored all is as before", async () => {
    const w = await world();
    const { conversationId: direct } = await befriend(app, w.p, w.s);
    const canSend = async () => [(await api(app, w.s, "GET", `/api/conversations/${direct}`)).json.canSend, (await api(app, w.s, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === direct).canSend];
    const say = (conv: string, txn: string, who = w.s) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text: "在吗", clientTxn: `${txn}${w.tag}` });
    expect((await say(direct, "vd1")).status).toBe(201);
    await disable(w.p.id);
    expect(await canSend()).toEqual([{ ok: false, reason: "account_unavailable" }, { ok: false, reason: "account_unavailable" }]);
    expect(await say(direct, "vd2")).toMatchObject({ status: 403, json: { error: "cannot_send", reason: "account_unavailable" } });
    expect((await db.query("select count(*)::int as n from messages where conversation_id = $1 and client_txn like 'vd%'", [direct])).rows[0].n).toBe(1);
    expect((await say(w.shared, "vd3", w.f)).status).toBe(201);
    // Asked to be deleted while stopped: the lasting reason is the one said.
    await db.query("update principals set deletion_requested_at = now() where id = $1", [w.p.id]);
    expect((await canSend())[0]).toEqual({ ok: false, reason: "account_closed" });
    await db.query("update principals set deletion_requested_at = null, disabled_at = null where id = $1", [w.p.id]);
    expect(await canSend()).toEqual([{ ok: true }, { ok: true }]);
    expect((await say(direct, "vd2")).status).toBe(201);
  });

  it("the chat of their Agent and a friend's takes no message of the friend's while they are stopped", async () => {
    const w = await world();
    const fast = { source: "site", id: "fast" } as const;
    const x = (await mustCreateAgent(app, w.p, { handle: `vq${w.tag}`, model: fast })) as { id: string };
    const y = (await mustCreateAgent(app, w.f, { handle: `vr${w.tag}`, model: fast })) as { id: string };
    const made = await api<{ id: string; state: string; conversationId: string }>(app, w.p, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
    expect(made.json).toMatchObject({ state: "live" });
    const canSend = async () => (await api(app, w.f, "GET", `/api/conversations/${made.json.conversationId}`)).json.canSend;
    expect(await canSend()).toEqual({ ok: true });
    await disable(w.p.id);
    expect(await canSend()).toEqual({ ok: false, reason: "agent_unavailable" });
    await db.query("update principals set disabled_at = null where id = $1", [w.p.id]);
    expect(await canSend()).toEqual({ ok: true });
  });

  it("no errand card to them: their friend's Agent cannot reach them (unreachable, the neutral line)", async () => {
    const w = await world();
    const x = (await mustCreateAgent(app, w.f, { handle: `vx${w.tag}` })) as { id: string };
    expect(await personReach(db, { ownerId: w.f.id, agentId: x.id, personId: w.p.id })).toBe("ok");
    await disable(w.p.id);
    expect(await personReach(db, { ownerId: w.f.id, agentId: x.id, personId: w.p.id })).toBe("unreachable");
  });

  it("their waiting request for contact with someone's Agent cannot be approved: answered as a request that is no longer there, nobody let in, no conversation made (re-review R2)", async () => {
    const w = await world();
    const y = (await mustCreateAgent(app, w.f, { handle: `vy${w.tag}` })) as { id: string };
    expect((await api(app, w.f, "PUT", `/api/agents/${y.id}/contact-policy`, { policy: "ask", picked: false, picks: [] })).status).toBe(200);
    const asked = await api(app, w.p, "POST", "/api/agent-contacts", { agentId: y.id });
    expect(asked.json).toMatchObject({ state: "requested" });
    await disable(w.p.id);
    const approved = await api(app, w.f, "POST", `/api/agent-contacts/${y.id}/${w.p.id}/approve`);
    expect([approved.status, approved.json]).toEqual([409, { error: "not_requested" }]);
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [y.id, w.p.id])).rows).toEqual([{ state: "requested" }]);
    expect((await db.query("select 1 from social_pairs where $1::uuid in (a_id, b_id)", [w.p.id])).rowCount).toBe(0);
    // Declining it is no contact: still possible.
    expect((await api(app, w.f, "POST", `/api/agent-contacts/${y.id}/${w.p.id}/decline`)).status).toBe(200);
  });

  it("their Agent's waiting friend request to someone's Agent cannot be approved: answered as a request that is no longer there, no friendship and no pair chat (re-review R2)", async () => {
    const w = await world();
    const fast = { source: "site", id: "fast" } as const;
    const x = (await mustCreateAgent(app, w.p, { handle: `vw${w.tag}`, model: fast })) as { id: string };
    const y = (await mustCreateAgent(app, w.f, { handle: `vz${w.tag}`, model: fast })) as { id: string };
    expect((await api(app, w.f, "PUT", `/api/agents/${y.id}/contact-policy`, { policy: "ask", picked: false, picks: [] })).status).toBe(200);
    const asked = await api<{ id: string; state: string }>(app, w.p, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
    expect(asked.json).toMatchObject({ state: "requested" });
    await disable(w.p.id);
    const approved = await api(app, w.f, "POST", `/api/agent-friends/${asked.json.id}/approve`);
    expect([approved.status, approved.json]).toEqual([409, { error: "not_requested" }]);
    expect((await db.query("select state, conversation_id from agent_friendships where id = $1", [asked.json.id])).rows).toEqual([{ state: "requested", conversation_id: null }]);
    // Declining it is no contact: still possible.
    expect((await api(app, w.f, "POST", `/api/agent-friends/${asked.json.id}/decline`)).status).toBe(200);
  });
});
