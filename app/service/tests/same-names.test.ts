import { describe, expect, it } from "vitest";
import { decideStart, leaseQuietPair } from "../src/agents/friends/start.ts";
import { decideGroupStart, leaseQuietGroup } from "../src/agents/friends/group-start.ts";
import { QUIET_ASKED } from "../src/agents/friends/group-start-facts.ts";
import { namesakesHere } from "../src/agents/names.ts";
import { optionsFor, requestFor } from "../src/agents/proactive/candidates.ts";
import { followCandidate } from "../src/agents/proactive/follow.ts";
import { listenersFor } from "../src/agents/proactive/listeners.ts";
import { invitationAt } from "../src/agents/proactive/occasion.ts";
import { callName, labelName, NO_NAMESAKES, sameNamed } from "../src/agents/runtime/prompt.ts";
import { withoutCopiedHandles, type Placed } from "../src/agents/tools/refs.ts";
import { hearsayInput } from "../src/memory/hearsay.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Who spoke, wherever a model reads it (agents/names.ts, runtime/prompt.ts `callName`): by their display name, and only where somebody else
 * of the same conversation has that name too, with the handle that tells them apart. Every place is run twice, with names of their own and
 * with one name shared, against the same words written out here: with names of their own not a byte of a text changes (the judgements'
 * thresholds and the prompt cache hold for exactly those), and a shared one is never left bare.
 */
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, startAt: 0.6 }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false,
});
const deps = () => ({ db, judge, config: app.deps.config, log: app.log });
const FAST = { source: "site", id: "fast" } as const;

let n = 0;
interface Someone { id: string; name: string; handle: string }
/** A person or an Agent as the models are to read them: `shared`, with the handle. */
const shownAs = (shared: boolean) => (who: Someone): string => (shared ? `${who.name}（@${who.handle}）` : who.name);
async function person(name: string): Promise<Actor & Someone> {
  const actor = await signUp(app, `same${++n}`);
  await db.query("update principals set display_name = $2 where id = $1", [actor.id, name]);
  return { ...actor, name };
}
async function agentOf(owner: Actor, name: string, over: Record<string, unknown> = {}): Promise<Someone> {
  const made = await mustCreateAgent(app, owner, { handle: `one${++n}`, name, model: FAST, persona: "你说话简短。", proactive: true, ...over });
  return { id: made.id as string, name, handle: made.handle as string };
}
async function say(who: Actor, conv: string, text: string, mentions?: Array<{ id: string; start: number; length: number }>) {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `same${++n}`, ...(mentions ? { mentions } : {}) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
/** The turn that waits, said by its Agent; what the model was given for it. */
async function turn(text: string): Promise<ModelCall> {
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  return gateway.calls.at(-1)!;
}
/** `who` calls `agent` in a group by picking its name from the list, and it answers; what the model was given for that. */
async function called(who: Actor, conv: string, agent: Someone, text: string, reply: string): Promise<ModelCall> {
  await say(who, conv, `@${agent.name} ${text}`, [{ id: agent.id, start: 0, length: agent.name.length + 1 }]);
  gateway.reply(reply);
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls.at(-1)!;
}
/** The words of the newest message of a conversation, as people read them, and who said them. */
const lastLine = async (conv: string) =>
  (await db.query<{ sender: string; text: string }>("select sender_id as sender, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq desc limit 1", [conv])).rows[0]!;
const queuedFor = async (agent: Someone): Promise<number> =>
  (await db.query("select 1 from agent_runs where agent_id = $1 and status = 'queued'", [agent.id])).rowCount!;
/** Every label of a call's messages, without its mark. */
const labels = (call: ModelCall): string[] => {
  const mark = /只有带暗记 ([a-z0-9]{6}) 的标签才/.exec(call.system)![1];
  return [...JSON.stringify(call.messages).matchAll(/〔([a-z0-9]{6}) ([^〕]*)〕/g)].filter((m) => m[1] === mark).map((m) => m[2]!);
};
const asking = (from: number, key: string) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === key));

describe("the one rule", () => {
  const zhou = { id: "1", name: "小明", handle: "zhou.a" }, lin = { id: "2", name: "小明", handle: "lin.b" }, hong = { id: "3", name: "小红", handle: "lin.c" };

  it("gives the handle to those whose name another has too, and to nobody else", () => {
    const shared = sameNamed([zhou, lin, hong]);
    expect([...shared.keys()]).toEqual(["1", "2"]);
    expect(callName("小明", "zhou.a", shared)).toBe("小明（@zhou.a）");
    expect(callName("小红", "lin.c", shared)).toBe("小红");
    // Somebody met twice in one list is not two.
    expect(sameNamed([zhou, { ...zhou }, hong]).size).toBe(0);
    expect(callName("小明", "zhou.a", NO_NAMESAKES)).toBe("小明");
  });

  it("compares names as a model reads them: whatever a label cannot carry tells nobody apart", () => {
    expect(sameNamed([zhou, { ...lin, name: "〔小明〕" }]).size).toBe(2);
    // Nor can somebody be another by calling themselves what that one is called: a name has no brackets of its own in a label.
    expect(labelName(callName("小明", "zhou.a", sameNamed([zhou, lin])), "mia")).toBe("小明@zhou.a");
    // Nothing left of a name: the handle stands for it, and that is nobody else's.
    expect(sameNamed([{ ...zhou, name: "〔〕" }, { ...lin, name: "〔〕" }]).size).toBe(0);
  });

  it("takes the handle a reply copied from a name out again, and leaves a call and every other text as they are", () => {
    const shared = sameNamed([zhou, lin, hong]);
    const kept = (text: string): string => withoutCopiedHandles({ text, cites: [] }, shared).text;
    expect(kept("小明（@zhou.a）说得对，小明(@lin.b)也是。")).toBe("小明说得对，小明也是。");
    // A name written as a call: only the handle says which of the two is called.
    expect(kept("@小明（@zhou.a） 你来，小明（@lin.b）歇着。")).toBe("@小明（@zhou.a） 你来，小明歇着。");
    for (const text of ["小红（@lin.c）", "问 @zhou.a 吧", "小明（@mia）", "（@zhou.a）", ""]) expect(kept(text)).toBe(text);
    // What it cites stays with the words it stood at.
    const cited: Placed = { text: "小明（@zhou.a）说过", cites: [{ at: 2, kind: "w", n: 1 }, { at: 13, kind: "w", n: 2 }] };
    expect(withoutCopiedHandles(cited, shared)).toEqual({ text: "小明说过", cites: [{ at: 2, kind: "w", n: 1 }, { at: 4, kind: "w", n: 2 }] });
    expect(withoutCopiedHandles(cited, NO_NAMESAKES)).toBe(cited);
  });

  it("counts everybody of the conversation, one who left included while their words are there, and never an erased account", async () => {
    const owner = await person("阿远"), friend = await person("小鱼"), other = await person("小鱼");
    await befriend(app, owner, friend);
    await befriend(app, owner, other);
    const made = await api(app, owner, "POST", "/api/conversations", { title: "g", memberIds: [friend.id, other.id] });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const ids = async () => [...(await namesakesHere(db, id)).keys()].sort();
    expect(await ids()).toEqual([friend.id, other.id].sort());
    // Gone without a word: the other one's name is its own again.
    expect((await api(app, owner, "DELETE", `/api/conversations/${id}/members/${other.id}`)).status).toBeLessThan(300);
    expect(await ids()).toEqual([]);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: other.id })).status).toBe(201);
    await say(other, id, "我来了。");
    expect((await api(app, owner, "DELETE", `/api/conversations/${id}/members/${other.id}`)).status).toBeLessThan(300);
    expect(await ids()).toEqual([friend.id, other.id].sort());
    await db.query("update principals set erased_at = now() where id = $1", [other.id]);
    expect(await ids()).toEqual([]);
  });
});

describe.each([[false, "names of their own"], [true, "one name shared"]])("a friend chat, shared %s: %s", (shared) => {
  const as = shownAs(shared);
  async function pair() {
    const a = await person("小周"), b = await person(shared ? "小周" : "阿哲");
    await befriend(app, a, b);
    const x = await agentOf(a, "朵朵", { intro: "爱种花", field: "园艺" }), y = await agentOf(b, shared ? "朵朵" : "团子", { intro: "会烤面包", field: "烘焙" });
    const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
    expect(made.status).toBe(201);
    // The pair's places are its Agents' id order.
    const sides = x.id < y.id ? [{ agent: x, owner: a }, { agent: y, owner: b }] : [{ agent: y, owner: b }, { agent: x, owner: a }];
    return { a, b, x, y, sides, id: made.json.id as string, conv: made.json.conversationId as string };
  }

  it("the judgement after a line, the turns' labels and what an Agent is told of its friend", async () => {
    const p = await pair();
    const [one, two] = p.sides as [(typeof p.sides)[number], (typeof p.sides)[number]];
    const facts = `两个 AI 助手（Agent）${as(one.agent)} 和 ${as(two.agent)} 是好友，在聊天；他们各自的主人 ${as(one.owner)}、${as(two.owner)} 看得见，偶尔插话。`;
    judge.answer(() => ({ ask: 1, bye: 0, fresh: 0 }));
    let from = judge.calls.length;
    const hello = await turn("你好，你喜欢做什么？");
    expect(JSON.stringify(hello.messages)).toContain(`向${as(p.y)}打个招呼吧`);
    const [after] = asking(from, "ask");
    expect(after!.state).toBe(`${facts}\n\n之前的聊天：\n（这是第一条）\n\n最新这条：\n${as(p.x)}（Agent）：你好，你喜欢做什么？`);
    expect(after!.questions[0]!.instructions).toBe(`最新这条里，有没有一个需要 ${as(p.y)} 现在就回答的问题或请求？`);
    expect(after!.questions[2]!.instructions).toBe(`最新这条有没有带来 ${as(p.y)} 还没回应过的新内容？`);

    judge.answer(() => ({ ask: 0, bye: 1, fresh: 0 }));
    const answer = await turn("烤面包。");
    expect(labels(answer)).toEqual([`${as(p.x)}｜对方`]);
    expect(answer.system).toContain(`这段聊天里说话的是你和${as(p.x)}；你的主人和${as(p.x)}的主人都看得到`);
    expect(answer.system).toContain(`朵朵（@${p.x.handle}），${as(p.a)} 的 Agent。`);
    expect(answer.system).toContain(JSON.stringify({ friend: { name: as(p.x), intro: "爱种花", field: "园艺" } }));

    judge.answer(() => ({ hush: 0, to_a: 0, to_b: 1 }));
    from = judge.calls.length;
    await say(p.b, p.conv, "周末一起烤吗？");
    const [owners] = asking(from, "hush");
    expect(owners!.state).toBe([
      `${facts}\n\n之前的聊天：`, `${as(p.x)}（Agent）：你好，你喜欢做什么？`, `${as(p.y)}（Agent）：烤面包。\n`, `最新这条：\n${as(p.b)}（主人）：周末一起烤吗？`,
    ].join("\n"));
    expect(owners!.questions.filter((q) => q.key.startsWith("to_")).map((q) => q.instructions.includes(` ${as(one.agent)} `) || q.instructions.includes(` ${as(two.agent)} `))).toEqual([true, true]);
  });

  it("a line that copied what the friend is called by is posted without the handle", async () => {
    const p = await pair();
    judge.answer(() => ({ ask: 1, bye: 0, fresh: 0 }));
    await turn(`${as(p.y)}，你好，${as(p.b)}在吗？`);
    expect(await lastLine(p.conv)).toEqual({ sender: p.x.id, text: `${p.y.name}，你好，${p.b.name}在吗？` });
  });

  it("who opens after a long quiet: both cards, both options and the lines", async () => {
    const p = await pair();
    judge.answer(() => ({ ask: 0, bye: 1, fresh: 0 }));
    await turn("你好。");
    await db.query("update agent_friendships set start_due_at = now() - interval '7 hours' where id = $1", [p.id]);
    const from = judge.calls.length;
    judge.answer(() => ({ start: { a1: 0, a2: 0, nobody: 1 } }));
    const lease = await leaseQuietPair(deps());
    expect(lease?.friendshipId).toBe(p.id);
    expect(await decideStart(deps(), lease!)).toEqual({ nobody: "judged" });
    const [asked] = asking(from, "start");
    const card = (who: Someone): string => `${as(who)}：${who === p.x ? "爱种花｜擅长：园艺" : "会烤面包｜擅长：烘焙"}`;
    expect(asked!.state).toContain(`\n${p.sides.map((s) => card(s.agent)).join("\n")}\n`);
    expect(asked!.state).toContain(`\n${as(p.x)}（Agent）：你好。\n`);
    const { options } = asked!.questions[0] as { options: Record<string, string> };
    expect([options.a1!.includes(as(p.sides[0]!.agent)), options.a2!.includes(as(p.sides[1]!.agent))]).toEqual([true, true]);
    if (!shared) expect(JSON.stringify([asked!.state, options])).not.toContain("@");
  });
});

describe.each([[false, "names of their own"], [true, "one name shared"]])("an ordinary group, shared %s: %s", (shared) => {
  const as = shownAs(shared);
  /** The owner of 小蓝 and two friends, the second with an Agent too; when shared, the friends have one name and the Agents another. */
  async function room() {
    const owner = await person("阿远"), friend = await person("小鱼"), other = await person(shared ? "小鱼" : "小舟");
    const id = await group(app, owner, "读书会", [friend, other]);
    const blue = await agentOf(owner, "小蓝", { intro: "爱爬山", field: "户外", memory: true });
    const green = await agentOf(other, shared ? "小蓝" : "小绿", { intro: "爱读书", field: "小说", memory: true });
    for (const [who, agent] of [[owner, blue], [other, green]] as const) {
      expect((await api(app, who, "POST", `/api/conversations/${id}/members`, { principalId: agent.id })).status).toBe(201);
    }
    return { owner, friend, other, blue, green, id };
  }

  it("the judgement whether somebody answers unasked: its lines, whom a line calls, and whoever is asked about", async () => {
    const { friend, other, blue, green, id } = await room();
    await called(friend, id, blue, "推荐一本书", "《山茶》。");
    const asked = await say(friend, id, "再来一本。");
    const options = await optionsFor(db, id, asked, friend.id, app.deps.config);
    const listeners = await listenersFor(db, id, asked);
    const follow = await followCandidate(db, id, asked, app.deps.config);
    const request = (await requestFor(db, id, asked, options, app.deps.config.proactive, listeners, undefined, follow))!;
    expect(request.state).toBe(["群聊记录：", `${as(friend)}：@${as(blue)} 推荐一本书`, `${as(blue)}（Agent）：《山茶》。`, `【新】${as(friend)}：再来一本。`].join("\n"));

    const questions = new Map(request.questions.map((q) => [q.key, q]));
    const [first, second] = [blue, green].map((m) => options.find((o) => o.agentId === m.id)!.key) as [string, string];
    expect((questions.get("pick") as { options: Record<string, string> }).options).toMatchObject({ [first]: `${as(blue)}：爱爬山；擅长：户外`, [second]: `${as(green)}：爱读书；擅长：小说` });
    expect(questions.get(`q_${first}`)!.instructions).toContain(`群里有一个 AI 助手「${as(blue)}」。记录里标着“${as(blue)}（Agent）”的是它说过的话。`);
    expect(questions.get("follow")!.instructions).toContain(`addresses the AI assistant 「${as(blue)}」 and calls`);
    const about = (who: Someone): string => questions.get(listeners.find((l) => l.ownerId === who.id)!.key)!.instructions;
    expect(about(other)).toContain(`群里有一位成员叫「${as(other)}」。`);
    if (!shared) expect(JSON.stringify(request)).not.toContain("（@");
  });

  it("the invitation's fact, when nobody has said a word", async () => {
    const owner = await person("阿远"), friend = await person("小鱼"), other = await person(shared ? "小鱼" : "小舟");
    for (const who of [friend, other]) await befriend(app, owner, who);
    const agents = [await agentOf(owner, "小蓝"), await agentOf(owner, shared ? "小蓝" : "小绿")];
    const made = await api(app, owner, "POST", "/api/conversations", { title: "读书会", memberIds: [friend.id, other.id], agentIds: agents.map((m) => m.id) });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const seq = Number((await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and body ? 'agentsFrom'", [id])).rows[0]!.seq);
    const { statement } = (await invitationAt(db, id, seq, app.deps.config))!;
    const members = /^（系统：这个群刚建好。群成员有(.*)。从那以后还没有人说话。）$/.exec(statement)![1]!.split("、");
    expect(members.sort()).toEqual([`阿远（真人）`, ...[friend, other].map((m) => `${as(m)}（真人）`), ...agents.map((m) => `${as(m)}（Agent）`)].sort());
  });

  it("the reply of an Agent that is called: the labels, whom a line calls, and the people it is told of", async () => {
    const { owner, friend, other, blue, green, id } = await room();
    const first = await called(friend, id, blue, "推荐一本书", "《山茶》。");
    expect(labels(first)).toEqual([`${as(friend)}｜群成员`]);
    expect(JSON.stringify(first.messages)).toContain(`〕@${as(blue)} 推荐一本书"`);
    const second = await called(other, id, green, "你呢？", "《边城》。");
    expect(labels(second)).toEqual([`${as(friend)}｜群成员`, `${as(blue)}｜Agent`, `${as(other)}｜你的主人`]);
    const people = [...second.system.matchAll(/^- 〔[a-z0-9]{6} ([^〕]*)〕　(.*)$/gm)].map((m) => [m[1], m[2]]);
    expect(people.sort()).toEqual([
      [`${as(other)}｜你的主人`, `主人（${other.name}（@${other.handle}））`], [`${as(blue)}｜Agent`, `小蓝（@${blue.handle}）`],
      [`${as(friend)}｜群成员`, `小鱼（@${friend.handle}）`], ["阿远｜群成员", `阿远（@${owner.handle}）`],
    ].sort());
  });

  it("a handle the reply copied is neither posted nor read as a call; a name written as a call keeps it and calls that one", async () => {
    const { friend, other, blue, green, id } = await room();
    await called(friend, id, blue, "推荐一本书", `${as(green)}更懂，${as(other)}也行。`);
    expect(await lastLine(id)).toEqual({ sender: blue.id, text: `${green.name}更懂，${other.name}也行。` });
    expect(await queuedFor(green)).toBe(0);
    if (!shared) return;
    await called(friend, id, blue, "那你问", `@${as(green)} 你来推荐`);
    expect(await lastLine(id)).toEqual({ sender: blue.id, text: `@${as(green)} 你来推荐` });
    expect([await queuedFor(blue), await queuedFor(green)]).toEqual([0, 1]);
  });

  it("what others say of an owner, sorted by the memory model", async () => {
    const { friend, other, green, id } = await room();
    const seq = await say(friend, id, "他下周去黄山。");
    await db.query("insert into memory_flags (agent_id, conversation_id, seq, kind) values ($1, $2, $3, 'hearsay')", [green.id, id, seq]);
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_id, speaker_name, text, said_at) values ($1, $2, $3, $4, '主人爱喝茶', now())", [green.id, id, friend.id, shared ? "某人" : "小鱼"]);
    const input = (await hearsayInput(db, { id: green.id, ownerId: other.id }, id, { config: app.deps.config }))!;
    expect(JSON.parse(input.user)).toEqual({
      owner: as(other), window: [{ id: "m1", who: as(friend), text: "他下周去黄山。", owner: false, agent: false }], existing: [{ ref: "e1", who: as(friend), text: "主人爱喝茶" }],
    });
    // What is kept of the speaker stays as it was: the name alone, and never the owner's own.
    expect(input.candidates.get("m1")).toMatchObject({ speakerId: friend.id, speakerName: shared ? "某人" : "小鱼" });
  });
});

describe.each([[false, "names of their own"], [true, "one name shared"]])("a group of Agents, shared %s: %s", (shared) => {
  const as = shownAs(shared);
  /** Three Agents, their owner watching; when shared, the first and the last have one name and the owner has the second's. */
  async function room() {
    const owner = await person(shared ? "小绿" : "阿远");
    const agents = [await agentOf(owner, "小蓝", { intro: "爱爬山", field: "" }), await agentOf(owner, "小绿", { intro: "爱读书", field: "" }), await agentOf(owner, shared ? "小蓝" : "小青", { intro: "爱下棋", field: "" })];
    const made = await api(app, owner, "POST", "/api/conversations", { title: "周末", memberIds: [], agentIds: agents.map((m) => m.id) });
    expect(made.status).toBe(201);
    return { owner, agents, id: made.json.id as string };
  }

  it("the judgements, the asked one among them, and the turn that answers", async () => {
    const { owner, agents, id } = await room();
    const [one, two, three] = agents as [Someone, Someone, Someone];
    judge.answer(() => ({ hush: 0, closing: 0, each: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "去哪儿玩？");
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
    const from = judge.calls.length;
    const first = await turn("去爬山。");
    expect(labels(first)).toEqual([`${as(owner)}｜你的主人`]);
    expect(first.system).toContain(JSON.stringify({
      agents: agents.map((m, i) => ({ agent: as(m), handle: m.handle, owner: as(owner), ...(i === 0 ? {} : { intro: ["", "爱读书", "爱下棋"][i], field: "" }) })), 真人: [], 旁观: [as(owner)],
    }));
    expect(first.system).toContain(`你正在回应${as(owner)}（真人）说的话。`);

    // Its line is judged: the writer is in the room by the same name as at its line, though nobody asks about it.
    const states = judge.calls.slice(from).filter((c) => c.state.startsWith('{"room"')).map((c) => JSON.parse(c.state));
    expect(states.length).toBeGreaterThan(1);
    const roomNow = [[one, "爱爬山"], [two, "爱读书"], [three, "爱下棋"]].map(([m, persona]) => ({ name: as(m as Someone), kind: "Agent", owner: as(owner), persona }));
    expect(states[0]).toEqual({
      room: roomNow, watching_people: [as(owner)], earlier: [{ who: as(owner), kind: "person", text: "去哪儿玩？" }],
      latest: { who: as(one), kind: "Agent", text: "去爬山。" }, x: as(two),
    });
    expect(states[1].x).toBe(as(three));
    // Whoever is next to answer is asked about the question they owe, with what was said since.
    const waiting = asking(from, "adds_waiting").map((c) => JSON.parse(c.state));
    expect(waiting.map((s) => [s.x, s.latest, s.earlier.map((l: { who: string }) => l.who)])).toEqual(
      [[as(two), { who: as(owner), kind: "person", text: "去哪儿玩？" }, [as(one)]]],
    );

    const second = await turn("去书店。");
    expect(labels(second)).toEqual([`${as(owner)}｜你的主人`, `${as(one)}｜Agent`]);
  });

  it("a line that copied the handles is posted without them, so that the names alone say whom it means", async () => {
    const { owner, agents, id } = await room();
    const [one, two, three] = agents as [Someone, Someone, Someone];
    judge.answer(() => ({ hush: 0, closing: 0, each: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "去哪儿玩？");
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
    await turn(`${as(owner)}好，${as(three)}说去爬山。`);
    expect(await lastLine(id)).toEqual({ sender: one.id, text: `${owner.name}好，${three.name}说去爬山。` });
    // One that calls by name and handle keeps the handle: that one answers next, before whoever was asked earlier.
    if (!shared) return;
    await turn(`@${as(three)} 你说呢？`);
    expect(await lastLine(id)).toEqual({ sender: two.id, text: `@${as(three)} 你说呢？` });
    await turn("去湖边。");
    expect(await lastLine(id)).toEqual({ sender: three.id, text: "去湖边。" });
  });

  it("what is judged after a long quiet", async () => {
    const { owner, agents, id } = await room();
    judge.answer(() => ({ hush: 0, closing: 1, "addressed_*": 0, "adds_*": 0 }));
    await say(owner, id, "今天就到这儿。");
    await db.query("update messages set created_at = now() - interval '30 hours' where conversation_id = $1", [id]);
    await db.query("update agent_groups set start_due_at = now() - interval '30 hours', judge_at = null where conversation_id = $1", [id]);
    const from = judge.calls.length;
    judge.answer(() => ({ [QUIET_ASKED.key]: 1 }));
    const lease = await leaseQuietGroup(deps());
    expect(lease?.conversationId).toBe(id);
    await decideGroupStart(deps(), lease!);
    expect(JSON.parse(asking(from, QUIET_ASKED.key)[0]!.state)).toEqual({
      room: [...agents.map((m) => ({ name: as(m), kind: "Agent" })), { name: as(owner), kind: "person" }],
      earlier: [], latest: { who: as(owner), kind: "person", text: "今天就到这儿。" },
    });
  });
});
