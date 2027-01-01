import { afterEach, describe, expect, it } from "vitest";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { hermetic } from "./errands-b-config.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/** 转让群主: `PUT /api/conversations/:id/creator`. Who may, to whom, what goes with it, and who hears of it. */
const { app, db } = useApp(hermetic({}, { social: { enabled: true }, friends: { groups: true } }));
afterEach(closeAllSockets);

const RANDOM_ID = "00000000-0000-4000-8000-000000000000";
const give = async (who: Actor, conv: string, to: { id: string } | string) =>
  (await api(app, who, "PUT", `/api/conversations/${conv}/creator`, { principalId: typeof to === "string" ? to : to.id })).status;
const rename = async (who: Actor, conv: string, title: string) => (await api(app, who, "PATCH", `/api/conversations/${conv}`, { title })).status;
const entry = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}`)).json;
const creatorOf = async (conv: string) => (await db.query<{ creator_id: string }>("select creator_id from conversations where id = $1", [conv])).rows[0]!.creator_id;
const notices = async (who: Actor, conv: string) =>
  (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages.filter((m: any) => m.system?.event === "creator_changed").map((m: any) => ({ ...m.system, text: m.text }));

let n = 0;
async function three() {
  const at = ++n;
  const a = await signUp(app, `giva${at}`), b = await signUp(app, `givb${at}`), c = await signUp(app, `givc${at}`);
  await befriend(app, a, b);
  await befriend(app, a, c);
  return { a, b, c, g: await group(app, a, "周末", [b, c]) };
}

describe("handing a group on", () => {
  it("is done at once: everybody is told, what a creator may do is the other's, and only they can hand it back", async () => {
    const { a, b, c, g } = await three();
    const other = await connect(app, c);
    const told = other.next((e) => e.type === "conversation" && e.id === g, { from: other.events.length });
    expect(await give(a, g, b)).toBe(200);
    await told;
    for (const who of [a, b, c]) {
      const seen = await entry(who, g);
      expect(seen.creatorId).toBe(b.id);
      expect(seen.members.filter((m: any) => m.isCreator).map((m: any) => m.id)).toEqual([b.id]);
      expect(await notices(who, g)).toEqual([{ event: "creator_changed", actorId: a.id, principalId: b.id, text: `giva${n}把群主转让给了givb${n}` }]);
    }
    expect([await rename(a, g, "新名字"), await rename(b, g, "新名字")]).toEqual([403, 200]);
    expect((await api(app, a, "DELETE", `/api/conversations/${g}/members/${c.id}`)).status).toBe(403);
    expect([await give(a, g, a), await give(a, g, c), await give(b, g, a)]).toEqual([403, 403, 200]);
    expect(await creatorOf(g)).toBe(a.id);
    // The one who leaves as the creator still passes it to whoever has been here longest (two who came together: either).
    expect((await api(app, a, "POST", `/api/conversations/${g}/leave`, { keepAgents: false })).status).toBe(200);
    expect([b.id, c.id]).toContain(await creatorOf(g));
  });

  it("to oneself it changes and says nothing", async () => {
    const { a, g } = await three();
    expect(await give(a, g, a)).toBe(200);
    expect([await creatorOf(g), await notices(a, g)]).toEqual([a.id, []]);
  });

  it("never to an Agent, somebody who only watches, somebody who is not there any more, or anybody outside; nothing is written then", async () => {
    const { a, b, c, g } = await three();
    const stranger = await signUp(app, `givs${n}`);
    const x = await mustCreateAgent(app, b, { handle: `givx${n}` });
    expect((await api(app, b, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
    expect(await give(a, g, x)).toBe(403);
    // Bo goes and their Agent stays: they only watch now.
    expect((await api(app, b, "POST", `/api/conversations/${g}/leave`, { keepAgents: true })).status).toBe(200);
    expect(await give(a, g, b)).toBe(403);
    await db.query("update principals set disabled_at = now() where id = $1", [c.id]);
    expect(await give(a, g, c)).toBe(403);
    expect([await give(a, g, stranger), await give(a, g, RANDOM_ID), await give(stranger, g, stranger)]).toEqual([404, 404, 404]);
    expect((await api(app, a, "PUT", `/api/conversations/${g}/creator`, { principalId: "x" })).status).toBe(400);
    expect([await creatorOf(g), await notices(a, g)]).toEqual([a.id, []]);
  });

  it("a direct chat has no creator to change", async () => {
    const { a, b } = await three();
    const direct = (await api(app, a, "GET", "/api/sync")).json.conversations.find((x: any) => x.type === "direct" && x.peerId === b.id).id;
    expect(await give(a, direct, b)).toBe(404);
  });

  it("the other leaving at the same moment: either they have it and pass it on by leaving, or they were gone first", async () => {
    const { a, b, c, g } = await three();
    const [gave, left] = await Promise.all([give(a, g, b), api(app, b, "POST", `/api/conversations/${g}/leave`, { keepAgents: false })]);
    expect(left.status).toBe(200);
    expect([200, 404]).toContain(gave);
    // (The two who stay came together: either has been here longest.)
    expect([a.id, c.id]).toContain(await creatorOf(g));
  });

  it("in a group begun with Agents whoever only watches may have it too", async () => {
    const at = ++n;
    const a = await signUp(app, `giwa${at}`), b = await signUp(app, `giwb${at}`);
    await befriend(app, a, b);
    const x = await mustCreateAgent(app, a, { handle: `giwx${at}` }), y = await mustCreateAgent(app, b, { handle: `giwy${at}` });
    await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
    const made = await api(app, a, "POST", "/api/conversations", { title: "周末出行", memberIds: [], agentIds: [x.id, y.id] });
    expect(made.status).toBe(201);
    const g = made.json.id as string;
    expect([await give(b, g, b), await give(a, g, y), await give(a, g, b)]).toEqual([403, 403, 200]);
    expect((await entry(a, g)).creatorId).toBe(b.id);
    expect((await notices(b, g)).length).toBe(1);
    const title = async (who: Actor) => (await api(app, who, "PATCH", `/api/agent-groups/${g}`, { title: "改了" })).status;
    expect([await title(a), await title(b)]).toEqual([403, 200]);
  });
});
