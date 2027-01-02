// 清空聊天记录, where an Agent has a part in the chat: it knows what it knew, and the lines and cards it left go from the view of who cleared.
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

const gateway = scriptedGateway();
const { app, db } = useApp({ env: { ...SITE_ENV, CHAT_CHOICES: "on", RATE_LIMIT_SCALE: "1000" }, models: gateway, agentWorker: false, tools: true });
afterEach(async () => {
  await closeAllSockets();
  expect(gateway.pending()).toBe(0);
});

const FAST = { source: "site", id: "fast" } as const;
const on = (chat: string) => `/api/conversations/${chat}`;
const say = async (who: Actor, chat: string, text: string): Promise<number> => {
  const r = await api(app, who, "POST", `${on(chat)}/messages`, { text, clientTxn: randomUUID() });
  expect(r.status).toBe(201);
  return r.json.message.seq;
};
const clear = async (who: Actor, chat: string, seq: number) => expect((await api(app, who, "PUT", `${on(chat)}/cleared`, { seq })).status).toBe(200);
const page = async (who: Actor, chat: string) => ((await api(app, who, "GET", `${on(chat)}/messages?limit=100`)).json.messages as Array<{ seq: number; text?: string; kind: string }>);
const newest = async (chat: string) => Number((await db.query<{ seq: string }>("select seq from conversations where id = $1", [chat])).rows[0]!.seq);

it("the Agent still knows what we talked about; only my own view is empty", async () => {
  const me = await signUp(app, "knows_me");
  const { conversationId: chat } = await mustCreateAgent(app, me, { model: FAST, persona: "简短。" });
  await say(me, chat, "我的猫叫豆包");
  gateway.reply("记住了，豆包。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await clear(me, chat, await newest(chat));
  expect(await page(me, chat)).toEqual([]);

  const asked = await say(me, chat, "它叫什么？");
  gateway.reply("豆包。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const read = JSON.stringify(gateway.calls.at(-1)!.messages);
  for (const words of ["我的猫叫豆包", "记住了，豆包。", "它叫什么？"]) expect(read).toContain(words);
  expect((await page(me, chat)).map((m) => m.text)).toEqual(["它叫什么？", "豆包。"]);
  expect((await page(me, chat))[0]!.seq).toBe(asked);
});

it("in a group the Agent reads what its owner cleared, and searches it for its owner too", async () => {
  const [me, friend, third] = [await signUp(app, "still_me"), await signUp(app, "still_friend"), await signUp(app, "still_third")];
  const agent = await mustCreateAgent(app, me, { handle: "still_bot", name: "小北", model: FAST, persona: "简短。" });
  const chat = await group(app, me, "露营", [friend, third]);
  expect((await api(app, me, "POST", `${on(chat)}/members`, { principalId: agent.id })).status).toBe(201);
  const said = await say(friend, chat, "帐篷在阿俊那里");
  await clear(me, chat, said);
  await say(me, chat, "@still_bot 帐篷在谁那里？");
  gateway.callTools([{ name: "search_messages", input: { query: "帐篷" } }]).reply("在阿俊那里。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  const last = gateway.calls.at(-1)!;
  expect(JSON.stringify(last.messages)).toContain("帐篷在阿俊那里");
  expect(JSON.stringify(last.steps)).not.toContain("error");
  expect((await page(me, chat)).map((m) => m.text)).not.toContain("帐篷在阿俊那里");
  expect((await page(friend, chat)).map((m) => m.text)).toContain("帐篷在阿俊那里");
});

it("a failed or stopped reply's line goes with what it was to answer, one being written keeps its line, and a later failure is shown", async () => {
  const me = await signUp(app, "lines_me");
  const { conversationId: chat } = await mustCreateAgent(app, me, { model: FAST, persona: "简短。" });
  const shown = async () => {
    const alone = (await api(app, me, "GET", `${on(chat)}/run`)).json;
    expect((await api(app, me, "GET", "/api/runs/latest")).json.conversations[chat]).toEqual(alone);
    return alone.run as { status: string } | null;
  };
  const fail = async (text: string) => {
    const seq = await say(me, chat, text);
    gateway.fail("provider_unavailable");
    await app.agentWorker.runOnce();
    expect(await shown()).toMatchObject({ status: "failed" });
    return seq;
  };
  const first = await fail("一");
  await clear(me, chat, first - 1);
  expect(await shown()).toMatchObject({ status: "failed" });
  await clear(me, chat, first);
  expect(await shown()).toBeNull();
  await fail("二");

  const stopped = await say(me, chat, "三");
  const { id } = (await shown()) as unknown as { id: string };
  expect((await api(app, me, "POST", `${on(chat)}/runs/${id}/stop`)).status).toBe(200);
  expect(await shown()).toMatchObject({ status: "stopped" });
  await clear(me, chat, stopped);
  expect(await shown()).toBeNull();

  const asked = await say(me, chat, "四");
  const held = gateway.hang();
  const work = app.agentWorker.runOnce();
  await held.reached;
  await clear(me, chat, asked);
  expect(await shown()).toMatchObject({ status: "running" });
  held.release("好了。");
  await work;
  expect(await page(me, chat)).toMatchObject([{ text: "好了。" }]);
  // It was to answer something I cleared, and fails only now: I am told of it, as it happens.
  const late = await say(me, chat, "五");
  await clear(me, chat, late);
  gateway.fail("provider_unavailable");
  await app.agentWorker.runOnce();
  expect(await shown()).toMatchObject({ status: "failed" });
  // A page that had heard less of the chat clears less: it stays. Cleared once more, it goes.
  await clear(me, chat, first);
  expect(await shown()).toMatchObject({ status: "failed" });
  await clear(me, chat, late);
  expect(await shown()).toBeNull();
});

it("in a group the lines of the replies before go from my view alone", async () => {
  const [me, friend, third] = [await signUp(app, "glines_me"), await signUp(app, "glines_friend"), await signUp(app, "glines_third")];
  const agent = await mustCreateAgent(app, me, { handle: "glines_bot", model: FAST, persona: "简短。" });
  const theirs = await mustCreateAgent(app, friend, { handle: "glines_two", model: FAST, persona: "简短。" });
  const chat = await group(app, me, "项目", [friend, third]);
  for (const [who, id] of [[me, agent.id], [friend, theirs.id]] as const) expect((await api(app, who, "POST", `${on(chat)}/members`, { principalId: id })).status).toBe(201);
  const seed = async (agentId: string, owner: Actor, state: string, covers: number) =>
    void (await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, triggered_by, started_at, finished_at)
       values ('reply', $1, $2, $3, $4, case when $4 = 'failed' then 'provider_unavailable' end, $5, 'human', now(), case when $4 <> 'running' then now() end)`,
      [chat, agentId, owner.id, state, covers],
    ));
  const states = async (who: Actor) => {
    const alone = (await api(app, who, "GET", `${on(chat)}/runs`)).json;
    const all = (await api(app, who, "GET", "/api/runs/latest")).json.conversations;
    expect(all[chat]).toEqual(alone);
    return Object.fromEntries((alone.runs as Array<{ agentId: string; state?: string; run?: { status: string } }>).map((r) => [r.agentId, r.run?.status ?? r.state]));
  };
  const asked = await say(friend, chat, "几点出发？");
  await seed(agent.id, me, "failed", asked);
  await seed(theirs.id, friend, "failed", asked);
  expect(await states(me)).toEqual({ [agent.id]: "failed", [theirs.id]: "unavailable" });
  await clear(me, chat, asked);
  expect(await states(me)).toEqual({});
  expect(await states(friend)).toEqual({ [agent.id]: "unavailable", [theirs.id]: "failed" });

  // One being written is shown whatever it answers, and a failure to answer something later.
  await seed(theirs.id, friend, "running", asked);
  expect(await states(me)).toEqual({ [theirs.id]: "replying" });
  // It fails only now: I am told of that, until I clear the chat once more.
  const ends = (state: string) => db.query("update agent_runs set status = $2, error = case when $2 = 'failed' then 'provider_unavailable' end, finished_at = case when $2 = 'failed' then now() end where agent_id = $1 and status in ('running', 'failed') and created_at = (select max(created_at) from agent_runs where agent_id = $1)", [theirs.id, state]);
  await ends("failed");
  expect(await states(me)).toEqual({ [theirs.id]: "unavailable" });
  await clear(me, chat, asked);
  expect(await states(me)).toEqual({});
  expect(await states(friend)).toEqual({ [agent.id]: "unavailable", [theirs.id]: "failed" });
  await ends("running");
  const next = await say(friend, chat, "还有谁没到？");
  await seed(agent.id, me, "failed", next);
  expect(await states(me)).toEqual({ [agent.id]: "failed", [theirs.id]: "replying" });
});

it("a poll asked for before its asker cleared the chat is still held; the cards before are out of their reach, and say to the others what they said", async () => {
  const [me, friend, third] = [await signUp(app, "poll_me"), await signUp(app, "poll_friend"), await signUp(app, "poll_third")];
  const agent = await mustCreateAgent(app, me, { handle: "poll_bot", model: FAST, persona: "简短。" });
  const chat = await group(app, me, "出游", [friend, third]);
  expect((await api(app, me, "POST", `${on(chat)}/members`, { principalId: agent.id })).status).toBe(201);
  const hold = async (question: string, meanwhile?: (asked: number) => Promise<void>) => {
    const asked = await say(me, chat, "@poll_bot 请大家投票");
    await meanwhile?.(asked);
    gateway.callTools([{ name: "start_poll", input: { mode: "vote", question, options: ["周六", "周日"] } }]).reply("大家来选吧");
    expect(await app.agentWorker.runOnce()).toBe(true);
    return asked + 1;
  };
  const card = async (who: Actor, seq: number) => (await api(app, who, "GET", `${on(chat)}/messages/${seq}`)).json?.message?.card;
  const tap = async (who: Actor, seq: number, option: number) => (await api(app, who, "POST", `${on(chat)}/messages/${seq}/card`, { option, chosen: true, clientTxn: randomUUID() })).status;

  const first = await hold("哪天？", (asked) => clear(me, chat, asked));
  expect(await card(me, first)).toMatchObject({ question: "哪天？", closed: null });
  expect([await tap(me, first, 0), await tap(friend, first, 1)]).toEqual([200, 200]);

  await clear(me, chat, await newest(chat));
  expect(await card(me, first)).toBeUndefined();
  // (Refused as a card from before one joined is.)
  expect(await tap(me, first, 1)).toBe(409);
  // My vote stands, and nobody is told that I cleared anything.
  expect((await card(friend, first)).voters.map((v: { id: string }) => v.id).sort()).toEqual([me.id, friend.id].sort());

  // The next one takes its place, as the next one of the same asker does.
  const second = await hold("几点？");
  expect((await card(friend, first)).closed).toBe("replaced");
  expect(await card(me, second)).toMatchObject({ question: "几点？", closed: null });
});

it("taking back a message I cleared is told to the others, and is nothing to me", async () => {
  const [me, peer] = [await signUp(app, "back_me"), await signUp(app, "back_peer")];
  const { conversationId: chat } = await befriend(app, me, peer);
  const said = await say(peer, chat, "说错了");
  await clear(me, chat, said);
  const [mine, theirs] = [await connect(app, me), await connect(app, peer)];
  expect((await api(app, peer, "POST", `${on(chat)}/messages/${said}/recall`, {})).status).toBe(200);
  await theirs.waitFor((e) => e.type === "removed");
  const next = await say(peer, chat, "这句才对");
  await mine.waitFor((e) => e.type === "message" && e.message.seq === next);
  expect(mine.events.filter((e) => e.type === "removed")).toEqual([]);
});
