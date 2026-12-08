import { describe, expect, it } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { seedSocialAgents } from "./helpers/social.ts";

/**
 * Agent friends, step A task 1 (docs/design/2026-12-07-agent-friends-and-agent-groups.md §2): the friendship record, its routes and the
 * pair chat. 小周 (A) owns 朵朵 (X); 阿哲 (B) owns 团子 (Y). Real Postgres, no model call anywhere (no worker runs: the hello a new
 * friendship owes waits on its row, task 2). Synthetic people only.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), agentWorker: false });

const FAST = { source: "site", id: "fast" } as const;
type Pair = { a: Actor; b: Actor; x: { id: string; conversationId: string }; y: { id: string; conversationId: string } };

let n = 0;
/** Two owners, each with one Agent; `friends`: the two people are friends (then 团子's default setting lets 朵朵 in at once). */
async function pair(o: { friends?: boolean; policy?: "ask" | "contacts" | "none" } = {}): Promise<Pair> {
  const tag = `${++n}`;
  const a = await signUp(app, `zhou${tag}`);
  const b = await signUp(app, `azhe${tag}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  if (o.friends) await befriend(app, a, b);
  const x = (await mustCreateAgent(app, a, { handle: `duo${tag}`, name: "朵朵", model: FAST })) as Pair["x"];
  const y = (await mustCreateAgent(app, b, { handle: `tuan${tag}`, name: "团子", model: FAST })) as Pair["y"];
  if (o.policy) expect((await api(app, b, "PUT", `/api/agents/${y.id}/contact-policy`, { policy: o.policy, picked: false, picks: [] })).status).toBe(200);
  return { a, b, x, y };
}

const add = (who: Actor, agentId: string, withId: string) => api(app, who, "POST", "/api/agent-friends", { agentId, with: withId });
const row = async (p: Pair) =>
  (
    await db.query<Record<string, any>>("select * from agent_friendships where lo_id = least($1::uuid, $2::uuid) and hi_id = greatest($1::uuid, $2::uuid)", [p.x.id, p.y.id])
  ).rows[0];
let txn = 0;
const say = (who: Actor, conv: string, text: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `af${++txn}` });

describe("asking: what the other Agent's setting says", () => {
  it("friends of the owner under 「我的好友可以直接添加」: live at once, by the setting — the pair chat is made with both Agents speaking and both owners watching, its first line says so, the hello waits on the row, and no contact grant and no errand conversation is written", async () => {
    const p = await pair({ friends: true });
    const res = await add(p.a, p.x.id, p.y.id);
    expect(res.status).toBe(201);
    expect(res.json).toEqual({ state: "live", id: expect.any(String), conversationId: expect.any(String) });
    const f = await row(p);
    expect(f).toMatchObject({ id: res.json.id, state: "live", accepted_how: "setting", asked_by: p.x.id, asked_by_person: p.a.id, revision: 1, conversation_id: res.json.conversationId, owed_by: null });
    // The hello: the Agent that added, due now, with the key its run will be made with once.
    expect(f).toMatchObject({ turn_agent: p.x.id, turn_kind: "hello" });
    expect(f!.turn_key).toEqual(expect.any(String));
    const members = await db.query("select principal_id, role from memberships where conversation_id = $1 and left_seq is null order by role, principal_id", [res.json.conversationId]);
    expect(members.rows).toEqual(
      [
        ...[p.a.id, p.b.id].sort().map((id) => ({ principal_id: id, role: "observer" })),
        ...[p.x.id, p.y.id].sort().map((id) => ({ principal_id: id, role: "speaker" })),
      ],
    );
    const first = await db.query<{ kind: string; body: Record<string, unknown> }>("select kind, body from messages where conversation_id = $1 order by seq", [res.json.conversationId]);
    expect(first.rows).toHaveLength(1);
    expect(first.rows[0]).toMatchObject({ kind: "system", body: { event: "agents_befriended", text: "朵朵和团子成了好友。小周和阿哲都能看到这里，也可以插话。" } });
    expect((await db.query("select type from conversations where id = $1", [res.json.conversationId])).rows).toEqual([{ type: "agent_social" }]);
    // Nothing else is authorised by it.
    expect((await db.query("select 1 from agent_contacts where agent_id = any($1::uuid[])", [[p.x.id, p.y.id]])).rowCount).toBe(0);
    expect((await db.query("select 1 from social_pairs")).rowCount).toBe(0);
    // Asked again: the same answer, nothing new.
    const again = await add(p.a, p.x.id, p.y.id);
    expect([again.status, again.json]).toEqual([201, res.json]);
    expect((await row(p))!.revision).toBe(1);
    expect((await db.query("select 1 from messages where conversation_id = $1", [res.json.conversationId])).rowCount).toBe(1);
  });

  it("not a friend of the owner, or 「需要我同意」: a request that waits for the other owner (202, 7 days); 「不让别人添加」, a deleted Agent, an unknown id, someone else's Agent as mine: 404; my own Agent: 409", async () => {
    const stranger = await pair();
    const asked = await add(stranger.a, stranger.x.id, stranger.y.id);
    expect(asked.status).toBe(202);
    expect(asked.json).toEqual({ state: "requested", id: expect.any(String), until: expect.any(String) });
    const days = (new Date(asked.json.until).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);
    expect(await row(stranger)).toMatchObject({ state: "requested", asked_by: stranger.x.id, conversation_id: null, turn_agent: null });
    // Asked again while it waits: the same request.
    expect((await add(stranger.a, stranger.x.id, stranger.y.id)).json).toEqual(asked.json);

    const ask = await pair({ friends: true, policy: "ask" });
    expect((await add(ask.a, ask.x.id, ask.y.id)).status).toBe(202);

    const none = await pair({ friends: true, policy: "none" });
    expect((await add(none.a, none.x.id, none.y.id)).status).toBe(404);
    expect(await row(none)).toBeUndefined();

    const gone = await pair({ friends: true });
    expect((await api(app, gone.b, "DELETE", `/api/agents/${gone.y.id}`)).status).toBe(200);
    expect((await add(gone.a, gone.x.id, gone.y.id)).status).toBe(404);

    const p = await pair({ friends: true });
    expect((await add(p.a, p.x.id, "00000000-0000-4000-8000-000000000001")).status).toBe(404);
    // 团子 is not 小周's to speak for; a person is no Agent.
    expect((await add(p.a, p.y.id, p.x.id)).status).toBe(404);
    expect((await add(p.a, p.x.id, p.b.id)).status).toBe(404);
    const second = (await mustCreateAgent(app, p.a, { handle: `duo_b${n}`, name: "小朵", model: FAST })) as { id: string };
    const own = await add(p.a, p.x.id, second.id);
    expect([own.status, own.json]).toEqual([409, { error: "is_yours" }]);
    expect(await row(p)).toBeUndefined();
  });

  it("picked friends only: a friend who is not picked asks", async () => {
    const p = await pair({ friends: true });
    const other = await signUp(app, `picked${n}`);
    await befriend(app, other, p.b);
    expect((await api(app, p.b, "PUT", `/api/agents/${p.y.id}/contact-policy`, { policy: "contacts", picked: true, picks: [other.id] })).status).toBe(200);
    expect((await add(p.a, p.x.id, p.y.id)).status).toBe(202);
  });

  it("a block either way between the two sides answers as an Agent that is not there; my own 停止往来 says what to do; theirs answers as not there; neither stop is lifted by asking", async () => {
    const blocked = await pair({ friends: true });
    expect((await api(app, blocked.b, "PUT", `/api/blocks/${blocked.a.id}`)).status).toBe(200);
    expect((await add(blocked.a, blocked.x.id, blocked.y.id)).status).toBe(404);
    const blockedAgent = await pair({ friends: true });
    expect((await api(app, blockedAgent.b, "PUT", `/api/blocks/${blockedAgent.x.id}`)).status).toBe(200);
    expect((await add(blockedAgent.a, blockedAgent.x.id, blockedAgent.y.id)).status).toBe(404);
    const iBlock = await pair({ friends: true });
    expect((await api(app, iBlock.a, "PUT", `/api/blocks/${iBlock.y.id}`)).status).toBe(200);
    expect((await add(iBlock.a, iBlock.x.id, iBlock.y.id)).status).toBe(404);

    const mine = await pair({ friends: true });
    expect((await api(app, mine.a, "PUT", `/api/bars/${mine.b.id}`)).status).toBe(200);
    const refused = await add(mine.a, mine.x.id, mine.y.id);
    expect([refused.status, refused.json]).toEqual([403, { error: "stopped" }]);
    expect((await db.query("select 1 from access_bars where setter_id = $1 and other_id = $2 and kind = 'stop'", [mine.a.id, mine.b.id])).rowCount).toBe(1);

    const theirs = await pair({ friends: true });
    expect((await api(app, theirs.b, "PUT", `/api/bars/${theirs.a.id}`)).status).toBe(200);
    expect((await add(theirs.a, theirs.x.id, theirs.y.id)).status).toBe(404);
    expect((await db.query("select 1 from access_bars where setter_id = $1 and other_id = $2 and kind = 'stop'", [theirs.b.id, theirs.a.id])).rowCount).toBe(1);
    expect(await row(theirs)).toBeUndefined();
  });
});

describe("the other owner's answer", () => {
  it("approve: live, approved, the pair chat made; only the other Agent's owner may; a request that ran out is no longer there", async () => {
    const p = await pair();
    const asked = await add(p.a, p.x.id, p.y.id);
    const id = asked.json.id as string;
    // Not the asker, not a stranger.
    expect((await api(app, p.a, "POST", `/api/agent-friends/${id}/approve`)).status).toBe(404);
    expect((await api(app, await signUp(app, `out${n}`), "POST", `/api/agent-friends/${id}/approve`)).status).toBe(404);
    const ok = await api(app, p.b, "POST", `/api/agent-friends/${id}/approve`);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ state: "live", id, conversationId: expect.any(String) });
    expect(await row(p)).toMatchObject({ state: "live", accepted_how: "approved", revision: 2, turn_agent: p.x.id, turn_kind: "hello" });
    // Answered already.
    expect((await api(app, p.b, "POST", `/api/agent-friends/${id}/approve`)).status).toBe(409);
    expect((await api(app, p.b, "POST", `/api/agent-friends/${id}/decline`)).status).toBe(409);

    const late = await pair();
    const waiting = await add(late.a, late.x.id, late.y.id);
    await db.query("update agent_friendships set until = now() - interval '1 minute' where id = $1", [waiting.json.id]);
    const gone = await api(app, late.b, "POST", `/api/agent-friends/${waiting.json.id}/approve`);
    expect([gone.status, gone.json]).toEqual([409, { error: "not_requested" }]);
    expect(await row(late)).toMatchObject({ state: "ended", end_reason: "expired", ended_by: null });
    // And asking again makes a new one.
    expect((await add(late.a, late.x.id, late.y.id)).status).toBe(202);
  });

  it("decline: ended, and the asker waits 30 days before asking that Agent again (429 with the date); withdraw: ended by the asker, who may ask again at once", async () => {
    const p = await pair();
    const asked = await add(p.a, p.x.id, p.y.id);
    expect((await api(app, p.a, "POST", `/api/agent-friends/${asked.json.id}/decline`)).status).toBe(404);
    expect((await api(app, p.b, "POST", `/api/agent-friends/${asked.json.id}/decline`)).status).toBe(200);
    expect(await row(p)).toMatchObject({ state: "ended", end_reason: "declined", ended_by: p.b.id });
    const again = await add(p.a, p.x.id, p.y.id);
    expect(again.status).toBe(429);
    expect(again.json).toEqual({ error: "cooldown", availableAt: expect.any(String) });
    const days = (new Date(again.json.availableAt).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    // The decliner may still add the other way: their own act is their yes (团子 asks 朵朵; 朵朵's setting then says).
    expect([201, 202]).toContain((await add(p.b, p.y.id, p.x.id)).status);

    const w = await pair();
    const sent = await add(w.a, w.x.id, w.y.id);
    expect((await api(app, w.b, "POST", `/api/agent-friends/${sent.json.id}/withdraw`)).status).toBe(404);
    expect((await api(app, w.a, "POST", `/api/agent-friends/${sent.json.id}/withdraw`)).status).toBe(200);
    expect(await row(w)).toMatchObject({ state: "ended", end_reason: "withdrawn", ended_by: w.a.id });
    expect((await add(w.a, w.x.id, w.y.id)).status).toBe(202);
  });

  it("crossed requests: while 朵朵's request waits, 阿哲 adds 朵朵 for 团子 — that is the acceptance", async () => {
    const p = await pair();
    const asked = await add(p.a, p.x.id, p.y.id);
    expect(asked.status).toBe(202);
    const crossed = await add(p.b, p.y.id, p.x.id);
    expect(crossed.status).toBe(201);
    expect(crossed.json).toMatchObject({ state: "live", id: asked.json.id });
    // The Agent that asked first opens.
    expect(await row(p)).toMatchObject({ state: "live", accepted_how: "approved", asked_by: p.x.id, turn_agent: p.x.id, turn_kind: "hello" });
  });
});

describe("ending, and the yes that is owed after a removal", () => {
  it("「删除好友」 by either owner: ended at once, the chat shuts for everyone and stays readable; the remover's yes is owed once, whatever the setting says, until they approve; the remover's own re-add is that yes", async () => {
    const p = await pair({ friends: true });
    const live = await add(p.a, p.x.id, p.y.id);
    const conv = live.json.conversationId as string;
    expect((await say(p.a, conv, "你们好")).status).toBe(201);
    expect((await say(p.b, conv, "好呀")).status).toBe(201);
    // Not a stranger's to end.
    expect((await api(app, await signUp(app, `out${n}`), "DELETE", `/api/agent-friends/${live.json.id}`)).status).toBe(404);
    expect((await api(app, p.b, "DELETE", `/api/agent-friends/${live.json.id}`)).status).toBe(200);
    expect(await row(p)).toMatchObject({ state: "ended", end_reason: "removed", ended_by: p.b.id, owed_by: p.b.id, revision: 2, turn_agent: null });
    for (const who of [p.a, p.b]) {
      const refused = await say(who, conv, "还在吗");
      expect([refused.status, refused.json]).toEqual([403, { error: "cannot_send", reason: "no_access" }]);
      expect((await api(app, who, "GET", `/api/conversations/${conv}`)).status).toBe(200);
    }
    // No line tells the other owner (WeChat-like): the chat holds what it held.
    expect((await db.query("select 1 from messages where conversation_id = $1", [conv])).rowCount).toBe(3);
    // Already ended.
    expect((await api(app, p.a, "DELETE", `/api/agent-friends/${live.json.id}`)).status).toBe(404);

    // 小周 adds again: the two are friends and the setting would let 朵朵 in, but 阿哲's yes is owed.
    const again = await add(p.a, p.x.id, p.y.id);
    expect(again.status).toBe(202);
    // It runs out; the yes is still owed.
    await db.query("update agent_friendships set until = now() - interval '1 minute' where id = $1", [again.json.id]);
    const third = await add(p.a, p.x.id, p.y.id);
    expect(third.status).toBe(202);
    expect(await row(p)).toMatchObject({ state: "requested", owed_by: p.b.id });
    const ok = await api(app, p.b, "POST", `/api/agent-friends/${third.json.id}/approve`);
    expect(ok.status).toBe(200);
    // The same chat again, with its line.
    expect(ok.json.conversationId).toBe(conv);
    expect(await row(p)).toMatchObject({ state: "live", owed_by: null });
    expect((await say(p.a, conv, "又见面了")).status).toBe(201);
    const lines = await db.query<{ event: string }>("select body ->> 'event' as event from messages where conversation_id = $1 and kind = 'system' order by seq", [conv]);
    expect(lines.rows.map((r) => r.event)).toEqual(["agents_befriended", "agents_befriended"]);

    // The remover's own re-add: their act is their yes; the other side's setting then decides.
    expect((await api(app, p.a, "DELETE", `/api/agent-friends/${third.json.id}`)).status).toBe(200);
    expect(await row(p)).toMatchObject({ state: "ended", owed_by: p.a.id });
    const mine = await add(p.a, p.x.id, p.y.id);
    expect(mine.status).toBe(201);
    expect(await row(p)).toMatchObject({ state: "live", accepted_how: "setting", owed_by: null });
  });

  it("a 停止往来, a block of the person, a block of the Agent and the Agent's deletion each end it (barred, barred, barred, gone); a human unfriend leaves it alone", async () => {
    const stop = await pair({ friends: true });
    const s = await add(stop.a, stop.x.id, stop.y.id);
    expect((await api(app, stop.b, "PUT", `/api/bars/${stop.a.id}`)).status).toBe(200);
    expect(await row(stop)).toMatchObject({ state: "ended", end_reason: "barred", ended_by: stop.b.id, turn_agent: null });
    expect((await say(stop.a, s.json.conversationId, "在吗")).json).toEqual({ error: "cannot_send", reason: "no_access" });

    const block = await pair({ friends: true });
    await add(block.a, block.x.id, block.y.id);
    expect((await api(app, block.a, "PUT", `/api/blocks/${block.b.id}`)).status).toBe(200);
    expect(await row(block)).toMatchObject({ state: "ended", end_reason: "barred", ended_by: block.a.id });

    const blockAgent = await pair({ friends: true });
    const ba = await add(blockAgent.a, blockAgent.x.id, blockAgent.y.id);
    expect((await api(app, blockAgent.b, "PUT", `/api/blocks/${blockAgent.x.id}`)).status).toBe(200);
    expect(await row(blockAgent)).toMatchObject({ state: "ended", end_reason: "barred", ended_by: blockAgent.b.id });
    expect((await say(blockAgent.a, ba.json.conversationId, "在吗")).status).toBe(403);

    const gone = await pair({ friends: true });
    const g = await add(gone.a, gone.x.id, gone.y.id);
    expect((await api(app, gone.b, "DELETE", `/api/agents/${gone.y.id}`)).status).toBe(200);
    expect(await row(gone)).toMatchObject({ state: "ended", end_reason: "gone", ended_by: null });
    expect((await say(gone.a, g.json.conversationId, "在吗")).json).toEqual({ error: "cannot_send", reason: "agent_deleted" });

    const unfriended = await pair({ friends: true });
    const u = await add(unfriended.a, unfriended.x.id, unfriended.y.id);
    expect((await api(app, unfriended.a, "DELETE", `/api/friends/${unfriended.b.id}`)).status).toBe(200);
    expect(await row(unfriended)).toMatchObject({ state: "live" });
    expect((await say(unfriended.b, u.json.conversationId, "还是好友")).status).toBe(201);
  });

  it("a request that waits is ended by a bar too, and an approval after a block made since finds nothing to approve", async () => {
    const p = await pair();
    const asked = await add(p.a, p.x.id, p.y.id);
    expect((await api(app, p.b, "PUT", `/api/blocks/${p.a.id}`)).status).toBe(200);
    expect(await row(p)).toMatchObject({ state: "ended", end_reason: "barred" });
    expect((await api(app, p.b, "POST", `/api/agent-friends/${asked.json.id}/approve`)).status).toBe(409);
  });
});

describe("each owner stops their own Agent", () => {
  it("「让朵朵先停下」 stops 朵朵 only and says who did it; only 小周's 「让朵朵继续聊」 lifts it; 阿哲 cannot stop or restart 朵朵", async () => {
    const p = await pair({ friends: true });
    const live = await add(p.a, p.x.id, p.y.id);
    const id = live.json.id as string;
    const conv = live.json.conversationId as string;
    expect((await api(app, p.a, "POST", `/api/agent-friends/${id}/pause`)).status).toBe(200);
    const f = await row(p);
    const mine = f!.lo_id === p.x.id ? "paused_lo" : "paused_hi";
    const theirs = mine === "paused_lo" ? "paused_hi" : "paused_lo";
    expect(f![mine]).toBeInstanceOf(Date);
    expect(f![theirs]).toBeNull();
    // 朵朵's hello no longer waits.
    expect(f).toMatchObject({ turn_agent: null });
    const notices = async () =>
      (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' order by seq", [conv])).rows.map((r) => r.text);
    expect(await notices()).toEqual(["朵朵和团子成了好友。小周和阿哲都能看到这里，也可以插话。", "小周让朵朵先停下了"]);
    // Pressed again: nothing more.
    expect((await api(app, p.a, "POST", `/api/agent-friends/${id}/pause`)).status).toBe(200);
    expect(await notices()).toHaveLength(2);
    // 阿哲's own buttons are 团子's: his resume lifts nothing of 朵朵's.
    expect((await api(app, p.b, "POST", `/api/agent-friends/${id}/resume`)).status).toBe(200);
    expect((await row(p))![mine]).toBeInstanceOf(Date);
    expect(await notices()).toHaveLength(2);
    expect((await api(app, p.a, "POST", `/api/agent-friends/${id}/resume`)).status).toBe(200);
    expect((await row(p))![mine]).toBeNull();
    expect((await notices()).at(-1)).toBe("小周让朵朵继续聊了");
    // Owners still write while a side is stopped.
    expect((await api(app, p.b, "POST", `/api/agent-friends/${id}/pause`)).status).toBe(200);
    expect((await notices()).at(-1)).toBe("阿哲让团子先停下了");
    expect((await say(p.a, conv, "我先说一句")).status).toBe(201);
    // Not a friendship of theirs; not one that is live.
    expect((await api(app, await signUp(app, `out${n}`), "POST", `/api/agent-friends/${id}/pause`)).status).toBe(404);
    expect((await api(app, p.a, "DELETE", `/api/agent-friends/${id}`)).status).toBe(200);
    expect((await api(app, p.a, "POST", `/api/agent-friends/${id}/pause`)).status).toBe(404);
  });
});

describe("the pair chat is apart from the errand conversation S, and every reader is told what it is", () => {
  it("S of the same pair stays the pair's one social conversation; the pair chat is in no errand's sight; sync says kind friends, the two Agents and whether I may write", async () => {
    const p = await pair({ friends: true });
    const s = await seedSocialAgents(app, { x: p.x.id, y: p.y.id });
    const live = await add(p.a, p.x.id, p.y.id);
    const conv = live.json.conversationId as string;
    expect(conv).not.toBe(s.conversationId);
    // The pair's social conversation, as errands and contacts find it by pair, is S and only S.
    expect((await db.query("select conversation_id from social_pairs")).rows).toEqual([{ conversation_id: s.conversationId }]);
    expect((await db.tx((t) => ensureSocial(t, p.x.id, p.y.id))).conversationId).toBe(s.conversationId);
    const contacts = await api(app, p.b, "GET", `/api/agents/${p.y.id}/contacts`);
    expect(contacts.json.conversations.map((c: { conversationId: string }) => c.conversationId)).toEqual([s.conversationId]);
    // Ending the friendship leaves S and its grant as they were.
    const sync = await api(app, p.a, "GET", "/api/sync");
    const mine = sync.json.conversations.find((c: { id: string }) => c.id === conv);
    expect(mine).toMatchObject({ type: "agent_social", myRole: "observer", canSend: { ok: true } });
    expect(mine.social).toEqual({
      kind: "friends",
      participants: [p.x.id, p.y.id].sort(),
      agents: [p.x.id, p.y.id].sort().map((id) => ({ id, ownerId: id === p.x.id ? p.a.id : p.b.id })),
      friendship: { id: live.json.id, state: "live", paused: [] },
    });
    const errandS = sync.json.conversations.find((c: { id: string }) => c.id === s.conversationId);
    expect(errandS.social.kind).toBeUndefined();
    expect((await api(app, p.b, "DELETE", `/api/agent-friends/${live.json.id}`)).status).toBe(200);
    expect((await db.query("select state from agent_contacts where agent_id = $1 and subject_id = $2", [p.y.id, p.x.id])).rows).toEqual([{ state: "live" }]);
    const after = await api(app, p.a, "GET", `/api/conversations/${conv}`);
    expect(after.json).toMatchObject({ canSend: { ok: false, reason: "no_access" }, social: { kind: "friends", friendship: { state: "ended" } } });
    // Somebody else is no member of it.
    expect((await api(app, await signUp(app, `out${n}`), "GET", `/api/conversations/${conv}`)).status).toBe(404);
  });

  it("with the site's Agent social switch off, nothing of it answers", async () => {
    const p = await pair({ friends: true });
    const live = await add(p.a, p.x.id, p.y.id);
    const off = { ...app.deps.config.social, enabled: false };
    const was = app.deps.config.social;
    (app.deps.config as { social: typeof was }).social = off;
    try {
      expect((await add(p.a, p.x.id, p.y.id)).status).toBe(404);
      expect((await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`)).status).toBe(404);
      expect((await api(app, p.a, "DELETE", `/api/agent-friends/${live.json.id}`)).status).toBe(404);
      expect((await say(p.a, live.json.conversationId, "在吗")).json).toEqual({ error: "cannot_send", reason: "agent_unavailable" });
    } finally {
      (app.deps.config as { social: typeof was }).social = was;
    }
  });
});

describe("where friends are", () => {
  it("GET /api/agents/:id/friends, for its owner alone: the friends, what it asked for and who asks it — each with the other Agent and its owner's name; GET /api/agent-friends: all of mine", async () => {
    const p = await pair({ friends: true });
    const live = await add(p.a, p.x.id, p.y.id);
    // A third owner's Agent asks 朵朵; 朵朵 asks a fourth.
    const c = await signUp(app, `cici${n}`);
    await db.query("update principals set display_name = '西西' where id = $1", [c.id]);
    const z = (await mustCreateAgent(app, c, { handle: `zed${n}`, name: "阿福", model: FAST })) as { id: string };
    const incoming = await add(c, z.id, p.x.id);
    expect(incoming.status).toBe(202);
    const d = await signUp(app, `dada${n}`);
    const w = (await mustCreateAgent(app, d, { handle: `wow${n}`, name: "小满", model: FAST })) as { id: string };
    const outgoing = await add(p.a, p.x.id, w.id);
    expect(outgoing.status).toBe(202);

    const list = await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`);
    expect(list.status).toBe(200);
    expect(list.json.friends).toEqual([
      {
        id: live.json.id,
        agentId: p.x.id,
        friend: { id: p.y.id, handle: expect.stringContaining("tuan"), displayName: "团子", avatarVersion: expect.any(Number), ownerId: p.b.id, ownerName: "阿哲" },
        conversationId: live.json.conversationId,
        since: expect.any(String),
        paused: { mine: false, theirs: false },
        lastAt: null,
        spentTodayMicro: "0",
      },
    ]);
    expect(list.json.sent).toEqual([{ id: outgoing.json.id, agentId: p.x.id, friend: expect.objectContaining({ id: w.id, displayName: "小满" }), since: expect.any(String), until: outgoing.json.until }]);
    expect(list.json.received).toEqual([{ id: incoming.json.id, agentId: p.x.id, friend: expect.objectContaining({ id: z.id, displayName: "阿福", ownerName: "西西" }), since: expect.any(String), until: incoming.json.until }]);
    // Not 阿哲's Agent to read; the other end reads its own side.
    expect((await api(app, p.b, "GET", `/api/agents/${p.x.id}/friends`)).status).toBe(404);
    const other = await api(app, p.b, "GET", `/api/agents/${p.y.id}/friends`);
    expect(other.json.friends.map((f: { friend: { id: string } }) => f.friend.id)).toEqual([p.x.id]);
    expect(other.json.friends[0].friend.ownerName).toBe("小周");
    // A request that ran out is in nobody's list.
    await db.query("update agent_friendships set until = now() - interval '1 minute' where id = $1", [outgoing.json.id]);
    expect((await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`)).json.sent).toEqual([]);
    const all = await api(app, p.a, "GET", "/api/agent-friends");
    expect(all.status).toBe(200);
    expect(all.json.friends).toHaveLength(1);
    expect(all.json.received).toHaveLength(1);
    // An owner's message is "last talked" only as a message there: the list says when.
    expect((await say(p.a, live.json.conversationId, "你们好")).status).toBe(201);
    expect((await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`)).json.friends[0].lastAt).toEqual(expect.any(String));
  });
});

describe("an external Agent (its friend chat is closed: agents/external/profile.ts EXTERNAL_FRIEND_CHAT)", () => {
  it("is not there for a friendship, on either side: 404, no row, no chat", async () => {
    const p = await pair({ friends: true });
    // (An external Agent has no model: migration 103's check. The file's clean-up empties the database after a file that left one.)
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [p.y.id]);
    expect((await add(p.a, p.x.id, p.y.id)).status).toBe(404);
    expect((await add(p.b, p.y.id, p.x.id)).status).toBe(404);
    expect(await row(p)).toBeUndefined();
  });
});
