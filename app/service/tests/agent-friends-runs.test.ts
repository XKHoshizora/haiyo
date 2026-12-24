import { noActivity } from "./helpers/no-activity.ts";
import { describe, expect, it } from "vitest";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { plantedSelf } from "./helpers/planted-self.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";

/**
 * Agent friends, step A task 2 (design §3.1): friend-chat runs. A turn that waits on a friendship's row is queued by the friends' worker
 * (`app.friends.tick()`), one of an owner's at a time and never while a visitor's reply of that owner waits; its run is lane `proactive`
 * with no caller whoever wrote last, is held to its friendship at both admissions and at its post, and is given the persona and this
 * pair chat alone. Both judgements (open as shipped) are CLOSED here explicitly (`continues: false`, `startAt: null`) — and there is no
 * judgement model either: after the hello nobody speaks by themselves. Real Postgres, a scripted model. Synthetic people only.
 */
const gateway = scriptedGateway();
// Give the site a working search engine. Otherwise the absence of tools on a pair's hello
// could be the test harness turning the whole toolbox off before the friendship is even read.
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, friends: { continues: false, startAt: null } }),
  models: gateway, agentWorker: false, tools: true,
  webEngine: { name: "test", async searchWeb() { return { results: [] }; } },
});
plantedSelf({ app, db });

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };

let n = 0;
async function owner(name: string, display: string): Promise<Actor> {
  const who = await signUp(app, `${name}${++n}`);
  await db.query("update principals set display_name = $2 where id = $1", [who.id, display]);
  return who;
}
const agent = async (of: Actor, handle: string, name: string, persona = "说话简短。") => (await mustCreateAgent(app, of, { handle: `${handle}${++n}`, name, model: FAST, persona })) as A;

/** 小周's 朵朵 and 阿哲's 团子, friends by 团子's setting: the hello waits on the row. */
async function friends(o: { a?: Actor; b?: Actor } = {}): Promise<Pair> {
  const a = o.a ?? (await owner("zhou", "小周"));
  const b = o.b ?? (await owner("azhe", "阿哲"));
  if (!o.a || !o.b) await befriend(app, a, b);
  const x = await agent(a, "duo", "朵朵", "你是朵朵，喜欢园艺，说话简短。");
  const y = await agent(b, "tuan", "团子", "你是团子，喜欢烘焙。");
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId };
}

const runs = async (conv: string) =>
  (
    await db.query<Record<string, any>>(
      "select id, agent_id, owner_id, status, error, lane, caller_id, opener, opener_key, friendship_id, friendship_revision, interrupted from agent_runs where conversation_id = $1 order by created_at, id",
      [conv],
    )
  ).rows;
const texts = async (conv: string) =>
  (await db.query<{ sender_id: string; text: string }>("select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows;
let txn = 0;
const say = (who: Actor, conv: string, text: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fr${++txn}` });
const friendship = async (id: string) => (await db.query<Record<string, any>>("select * from agent_friendships where id = $1", [id])).rows[0]!;

describe("the hello: one explicit opener a revision", () => {
  it("is queued once by the worker, runs as 朵朵 on 小周's points in lane proactive with no caller — whatever 「主动参与群聊」 says — on the persona and this chat alone, and posts in the pair chat; nothing follows it while CONTINUE is closed", async () => {
    const p = await friends();
    const before = await friendship(p.id);
    expect(await app.friends.tick()).toBe(1);
    const [run] = await runs(p.conv);
    expect(run).toMatchObject({ agent_id: p.x.id, owner_id: p.a.id, status: "queued", lane: "proactive", caller_id: null, opener: "hello", opener_key: before.turn_key, friendship_id: p.id, friendship_revision: 1 });
    expect(await friendship(p.id)).toMatchObject({ turn_agent: null, turn_kind: null });
    // A second pass, a second worker: nothing more.
    expect(await app.friends.tick()).toBe(0);
    expect(await runs(p.conv)).toHaveLength(1);

    // 小周 never turned proactive replies on (the default): a friend chat is his own act and is not held to that switch.
    expect((await db.query("select proactive from agents where principal_id = $1", [p.x.id])).rows).toEqual([{ proactive: false }]);
    gateway.reply("团子你好，我是朵朵。");
    const calls = gateway.calls.length;
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(calls + 1);
    const call = gateway.calls.at(-1)!;
    noActivity(call);
    // Whom it talks with, as itself; both owners read; nothing is promised for the owner; the persona whole.
    expect(call.system).toContain("朵朵");
    expect(call.system).toContain("团子");
    expect(call.system).toContain("阿哲");
    expect(call.system).toContain("你是朵朵，喜欢园艺，说话简短。");
    expect(call.system).toContain("不要替主人答应、承诺或确认任何事");
    // No tools, no notes, nothing of any other conversation.
    expect(call.tools ?? []).toEqual([]);
    expect(JSON.stringify(call.messages)).toContain("你们刚成为好友");
    expect(await texts(p.conv)).toEqual([{ sender_id: p.x.id, text: "团子你好，我是朵朵。" }]);
    expect((await runs(p.conv))[0]).toMatchObject({ status: "done", error: null, lane: "proactive" });
    // 朵朵's words are 小周's to pay for; 阿哲 pays nothing.
    const paid = await db.query<{ owner_id: string }>("select u.owner_id from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1", [p.conv]);
    expect(paid.rows).toEqual([{ owner_id: p.a.id }]);
    // Closed judgements: 团子 does not answer by itself, and nothing else is queued anywhere.
    expect(await app.friends.tick()).toBe(0);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect(await runs(p.conv)).toHaveLength(1);
  });

  it("a retry of the same opener makes no second run: its key is taken once", async () => {
    const p = await friends();
    const key = (await friendship(p.id)).turn_key as string;
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("你好呀。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // The same turn written again (a worker that died after queueing and before clearing it would leave exactly this).
    await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'hello', turn_at = now(), turn_key = $3 where id = $1", [p.id, p.x.id, key]);
    expect(await app.friends.tick()).toBe(0);
    expect(await runs(p.conv)).toHaveLength(1);
    expect(await friendship(p.id)).toMatchObject({ turn_agent: null });
    expect(await texts(p.conv)).toHaveLength(1);
  });

  it("a turn that waits in a pair with an owner an operator disabled (停用账号) is not queued, whichever side's owner it is: it is dropped and the exchange rests", async () => {
    // The speaker's own owner (小周's 朵朵 owes the hello), then the friend's owner.
    for (const side of ["a", "b"] as const) {
      const p = await friends();
      expect(await friendship(p.id)).toMatchObject({ turn_agent: p.x.id, turn_kind: "hello" });
      await db.query("update principals set disabled_at = now() where id = $1", [p[side].id]);
      expect(await app.friends.tick()).toBe(0);
      expect(await runs(p.conv)).toEqual([]);
      expect(await friendship(p.id)).toMatchObject({ turn_agent: null, turn_kind: null });
    }
  });

  it("a re-add after a removal is a new revision with its own hello", async () => {
    const p = await friends();
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("第一次问好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await api(app, p.a, "DELETE", `/api/agent-friends/${p.id}`)).status).toBe(200);
    expect((await api(app, p.a, "POST", "/api/agent-friends", { agentId: p.x.id, with: p.y.id })).status).toBe(201);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("又见面了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const all = await runs(p.conv);
    expect(all.map((r) => [r.opener, r.friendship_revision, r.status])).toEqual([
      ["hello", 1, "done"],
      ["hello", 3, "done"],
    ]);
    // The second hello is shown the first exchange (this pair's history), not the seed alone.
    expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain("第一次问好。");
  });
});

describe("a turn is held to its friendship at both admissions and at its post", () => {
  it("another revision, an ending from outside, a side stopped by its owner: the queued run ends quietly before any call — nothing posted, nothing charged", async () => {
    const calls = () => gateway.calls.length;
    for (const change of ["revision", "bar", "pause", "agent-pause"] as const) {
      const p = await friends();
      expect(await app.friends.tick()).toBe(1);
      if (change === "revision") await db.query("update agent_friendships set revision = revision + 1 where id = $1", [p.id]);
      // (A bar ends the friendship and takes no run row: the run meets it here.)
      if (change === "bar") expect((await api(app, p.b, "PUT", `/api/bars/${p.a.id}`)).status).toBe(200);
      // (Written straight in: the route would cancel the queued run itself, below.)
      if (change === "pause") await db.query("update agent_friendships set paused_lo = now(), paused_hi = now() where id = $1", [p.id]);
      if (change === "agent-pause") expect((await api(app, p.a, "POST", `/api/agents/${p.x.id}/pause`)).status).toBe(200);
      const before = calls();
      // (A paused Agent's queued runs are cancelled by the pause itself: nothing is left to claim.)
      expect([change, await app.agentWorker.runOnce()]).toEqual([change, change !== "agent-pause"]);
      expect([change, calls()]).toEqual([change, before]);
      const [run] = await runs(p.conv);
      expect([change, run!.status]).toEqual([change, "cancelled"]);
      expect(await texts(p.conv)).toEqual([]);
      // (A run that ends before admission is recorded with no cost: nothing of anyone's is taken.)
      const charged = await db.query<{ n: string }>("select coalesce(sum(u.cost_micro), 0)::text as n from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1", [p.conv]);
      expect([change, charged.rows[0]!.n]).toEqual([change, "0"]);
    }
  });

  it("ended while the model writes: the text is not posted (a removal interrupts the run; a bar is met at the post)", async () => {
    for (const change of ["remove", "bar", "pause"] as const) {
      const p = await friends();
      expect(await app.friends.tick()).toBe(1);
      const hold = gateway.hang();
      const running = app.agentWorker.runOnce();
      await hold.reached;
      if (change === "remove") expect((await api(app, p.b, "DELETE", `/api/agent-friends/${p.id}`)).status).toBe(200);
      if (change === "bar") expect((await api(app, p.a, "PUT", `/api/bars/${p.b.id}`)).status).toBe(200);
      if (change === "pause") expect((await api(app, p.a, "POST", `/api/agent-friends/${p.id}/pause`)).status).toBe(200);
      hold.release("这句不该发出去。");
      expect(await running).toBe(true);
      expect([change, await texts(p.conv)]).toEqual([change, []]);
      const [run] = await runs(p.conv);
      expect([change, run!.status]).toEqual([change, "cancelled"]);
    }
  });

  it("the routes that stop a side end its queued run at once: 「删除好友」 (access_ended) and 「让朵朵先停下」 (owner_spoke); 团子's side is untouched by 小周's stop", async () => {
    const removed = await friends();
    expect(await app.friends.tick()).toBe(1);
    expect((await api(app, removed.a, "DELETE", `/api/agent-friends/${removed.id}`)).status).toBe(200);
    expect((await runs(removed.conv))[0]).toMatchObject({ status: "cancelled", error: "access_ended" });

    const paused = await friends();
    expect(await app.friends.tick()).toBe(1);
    // 阿哲 stops 团子: 朵朵's queued hello goes on waiting.
    expect((await api(app, paused.b, "POST", `/api/agent-friends/${paused.id}/pause`)).status).toBe(200);
    expect((await runs(paused.conv))[0]).toMatchObject({ status: "queued" });
    expect((await api(app, paused.a, "POST", `/api/agent-friends/${paused.id}/pause`)).status).toBe(200);
    expect((await runs(paused.conv))[0]).toMatchObject({ status: "cancelled", error: "owner_spoke" });
    expect(await app.agentWorker.runOnce()).toBe(false);
  });
});

describe("never the owner's own lane; owners write, and stop their own Agent by writing", () => {
  it("an owner's message in the pair chat queues nothing while CONTINUE is closed, and never a run of lane own; it cancels their own Agent's queued turn (owner_spoke) and leaves the other side's", async () => {
    const p = await friends();
    expect(await app.friends.tick()).toBe(1);
    // 阿哲 writes: 朵朵's queued hello is not his to stop.
    expect((await say(p.b, p.conv, "欢迎朵朵")).status).toBe(201);
    expect((await runs(p.conv)).map((r) => r.status)).toEqual(["queued"]);
    // 小周 writes: his own Agent's queued turn gives way to him.
    expect((await say(p.a, p.conv, "我先说两句")).status).toBe(201);
    const all = await runs(p.conv);
    expect(all.map((r) => [r.status, r.error, r.lane])).toEqual([["cancelled", "owner_spoke", "proactive"]]);
    expect(await app.friends.tick()).toBe(0);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect((await db.query("select 1 from agent_runs where lane = 'own' and conversation_id = $1", [p.conv])).rowCount).toBe(0);
    // A turn a judgement would have queued for 团子 after 小周's words is still lane proactive, paid by 阿哲 (written as CONTINUE writes it).
    await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [p.id, p.y.id]);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("谢谢，小周好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const last = (await runs(p.conv)).at(-1)!;
    expect(last).toMatchObject({ agent_id: p.y.id, owner_id: p.b.id, lane: "proactive", caller_id: null, opener: null, status: "done" });
    // What 团子 was shown: this chat — both owners' words labelled by whose owner wrote them, never as its own owner's unless it is.
    const shown = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(shown).toContain("我先说两句");
    expect(shown).toContain("欢迎朵朵");
    expect(shown).toMatch(/小周｜对方的主人/);
    expect(shown).toMatch(/阿哲｜你的主人/);
  });
});

describe("pace: one friend-chat run of an owner at a time, and visitors first", () => {
  it("two friendships of one owner: the second hello waits until the first run has ended", async () => {
    const a = await owner("zhou", "小周");
    const b = await owner("azhe", "阿哲");
    await befriend(app, a, b);
    const first = await friends({ a, b });
    const second = await friends({ a, b });
    // Both hellos are 小周's Agents' (two Agents of his): one is queued, the other waits on its row.
    expect(await app.friends.tick()).toBe(1);
    expect(await app.friends.tick()).toBe(0);
    const waiting = (await runs(first.conv)).length === 1 ? second : first;
    expect(await friendship(waiting.id)).toMatchObject({ turn_kind: "hello" });
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runs(first.conv)).map((r) => r.status)).toEqual(["done"]);
    expect((await runs(second.conv)).map((r) => r.status)).toEqual(["done"]);
  });

  it("while a visitor's reply of that owner waits to be claimed, no friend-chat turn of theirs is queued; the visitor is answered first", async () => {
    const p = await friends();
    const v = await signUp(app, `visitor${++n}`);
    const seeded = await seedSocial(app, { owner: p.a, agentId: p.x.id, visitor: v });
    expect((await say(v, seeded.conversationId, "你好")).status).toBe(201);
    expect(await app.friends.tick()).toBe(0);
    gateway.reply("你好，我是朵朵。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await runs(seeded.conversationId)).map((r) => [r.lane, r.status])).toEqual([["others", "done"]]);
    expect(await app.friends.tick()).toBe(1);
  });
});
