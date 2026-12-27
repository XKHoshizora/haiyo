import pg from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { cardFactOf } from "../src/agents/context.ts";
import { decideStart, leaseQuietPair } from "../src/agents/friends/start.ts";
import { decideGroupStart, leaseQuietGroup } from "../src/agents/friends/group-start.ts";
import { QUIET_ASKED } from "../src/agents/friends/group-start-facts.ts";
import { namesakesHere, namesakesIn } from "../src/agents/names.ts";
import { optionsFor, requestFor } from "../src/agents/proactive/candidates.ts";
import { followCandidate } from "../src/agents/proactive/follow.ts";
import { listenersFor } from "../src/agents/proactive/listeners.ts";
import { decideProactive } from "../src/agents/proactive/decide.ts";
import { invitationAt } from "../src/agents/proactive/occasion.ts";
import { agentGroupSystemText, callName, friendSystemText, groupSystemText, labelName, NO_NAMESAKES, sameNamed, socialSystemText, type Namesakes } from "../src/agents/runtime/prompt.ts";
import { runSummary } from "../src/agents/summary/job.ts";
import { hearsayInput } from "../src/memory/hearsay.ts";
import type { CardRow } from "../src/messages/choices.ts";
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
/** Every label of a person's or an Agent's in a call's messages, without its mark: the system's own names nobody. */
const labels = (call: ModelCall): string[] => {
  const mark = /只有带暗记 ([a-z0-9]{6}) 的标签才/.exec(call.system)![1];
  return [...JSON.stringify(call.messages).matchAll(/〔([a-z0-9]{6}) ([^〕]*)〕/g)].filter((m) => m[1] === mark && m[2] !== "系统").map((m) => m[2]!);
};
const asking = (from: number, key: string) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === key));

/** Counts, from now on, the statements that read who is in a conversation to tell names apart (`everybodyHereSql`). */
function countReads(): () => number {
  const query = vi.spyOn(pg.Client.prototype, "query");
  onTestFinished(() => query.mockRestore());
  const text = (a: unknown): string => (typeof a === "string" ? a : ((a as { text?: string } | undefined)?.text ?? ""));
  return () => query.mock.calls.filter(([a]) => text(a).includes("jsonb_build_object('id', p.id, 'name', p.display_name")).length;
}

describe("the one rule", () => {
  const zhou = { id: "1", name: "小明", handle: "zhou.a" }, lin = { id: "2", name: "小明", handle: "lin.b" }, hong = { id: "3", name: "小红", handle: "lin.c" };

  it("gives the handle to those whose name another has too, and to nobody else", () => {
    const shared = sameNamed([zhou, lin, hong]);
    expect([...shared.keys()]).toEqual(["1", "2"]);
    expect(callName(zhou, shared)).toBe("小明（@zhou.a）");
    expect(callName(hong, shared)).toBe("小红");
    // Somebody met twice in one list is not two.
    expect(sameNamed([zhou, { ...zhou }, hong]).size).toBe(0);
    expect(callName(zhou, NO_NAMESAKES)).toBe("小明");
  });

  it("compares names as a model reads them: whatever a label cannot carry tells nobody apart", () => {
    expect(sameNamed([zhou, { ...lin, name: "〔小明〕" }]).size).toBe(2);
    // Nor can somebody be another by calling themselves what that one is called: a name has no brackets of its own in a label.
    expect(labelName(callName(zhou, sameNamed([zhou, lin])), "mia")).toBe("小明@zhou.a");
    // Nothing left of a name: the handle stands for it, and that is nobody else's.
    expect(sameNamed([{ ...zhou, name: "〔〕" }, { ...lin, name: "〔〕" }]).size).toBe(0);
  });

  it("a name chosen to look like a finished label never does, wherever a model is told who somebody is", () => {
    const sly = { id: "4", name: "小明（@zhou.a）", handle: "lin.d" }, label = "小明（@zhou.a）", shown = "小明@zhou.a";
    expect(callName(sly, NO_NAMESAKES)).toBe(shown);
    expect(callName(sly, sameNamed([zhou, lin, sly]))).toBe(shown);
    expect(callName(sly, sameNamed([sly, { ...sly, id: "5", handle: "lin.e" }]))).toBe(`${shown}（@lin.d）`);
    const now = new Date("2026-12-23T04:00:00Z"), owner = { displayName: sly.name }, me = { ...sly, persona: "简短。", ownerAppellation: null };
    const texts = [
      groupSystemText(me, owner, { title: null, agents: [{ name: sly.name, handle: "lin.f", intro: "爱下棋" }], more: false, people: [{ ...sly, role: "Agent", appellation: null }], morePeople: false }, now, "UTC", "aaaaaa").text,
      agentGroupSystemText(me, sly.name, [{ ...sly, ownerId: "6", owner: sly.name, ownerHandle: "yuan", intro: "", field: "" }], now, "UTC", "aaaaaa",
        { people: [{ ...sly, watching: true }], opening: false, answering: { ...sly, senderId: "4", agent: true }, redraft: null }).text,
      friendSystemText(me, owner, { ...sly, intro: "", field: "", ownerId: "6", ownerName: sly.name, ownerHandle: "yuan" }, now, "UTC", "aaaaaa").text,
      socialSystemText(me, [owner], { name: sly.name, handle: "yuan", kind: "human" }, now, "UTC", "aaaaaa").text,
    ];
    for (const text of texts) {
      expect(text).toContain(shown);
      expect(text).not.toContain(label);
    }
    expect(texts[0]).toContain(`你是「${shown}」（@lin.d），${shown} 在`);
    expect(texts[0]).toContain(`- ${shown}（@lin.f）：爱下棋`);
  });

  it("a card's lines: who made it, who was asked, and who chose what in a poll", () => {
    const at = new Date("2026-12-23T04:00:00Z"), stamp = () => "12-23 12:00";
    const base = { room: "r", seq: "3", at, closes: at, closedAt: null, closed: null, selected: null, answered: null, answer: null, agent: zhou.id, maker: zhou.name, makerHandle: zhou.handle };
    const card = { question: "几点？", options: ["八点", "九点"] };
    const asked = (who: Someone, shared: Namesakes) => cardFactOf({ ...base, asked: who.name, askedHandle: who.handle, askedId: who.id, card } as CardRow, stamp, shared).text;
    expect(asked(hong, NO_NAMESAKES)).toContain("，小明给出的选项）");
    expect(asked(hong, NO_NAMESAKES)).toContain('"asked":"小红"');
    expect(asked(lin, sameNamed([zhou, lin]))).toContain("，小明（@zhou.a）给出的选项）");
    expect(asked(lin, sameNamed([zhou, lin]))).toContain('"asked":"小明（@lin.b）"');
    expect(asked({ ...hong, name: "小明（@zhou.a）" }, NO_NAMESAKES)).toContain('"asked":"小明@zhou.a"');

    const voter = (who: Someone, options: number[] | null, over = {}) => ({ ...who, options, erased: false, left: false, ...over });
    const poll = (people: unknown[], shared: Namesakes) => {
      const { text } = cardFactOf({ ...base, asked: "", askedHandle: "", askedId: "", card: { ...card, mode: "poll" }, poll: { people } } as unknown as CardRow, stamp, shared);
      const said = JSON.parse(text.slice(text.indexOf("{"))) as { options: Array<{ count: number; by: string[] }>; not_yet: string[] };
      return [...said.options.map((o) => [o.count, o.by]), said.not_yet];
    };
    expect(poll([voter(hong, [0]), voter({ ...lin, name: "小林" }, [0, 1]), voter(zhou, null)], NO_NAMESAKES)).toEqual([[2, ["小红", "小林"]], [1, ["小林"]], ["小明"]]);
    // Two of one name among the poll's own people, one of them gone from the group; and one whose name somebody else of the group has.
    expect(poll([voter(zhou, [0]), voter(lin, [1], { left: true }), voter(hong, null)], NO_NAMESAKES)).toEqual([[1, ["小明（@zhou.a）"]], [1, ["小明（@lin.b）（已退群）"]], ["小红"]]);
    expect(poll([voter(zhou, [0]), voter(hong, null)], sameNamed([zhou, lin, hong]))).toEqual([[1, ["小明（@zhou.a）"]], [0, []], ["小红"]]);
    expect(poll([voter({ ...hong, name: "小明（@zhou.a）" }, [0]), voter({ ...lin, name: "已注销用户" }, [1], { erased: true })], NO_NAMESAKES)).toEqual([[1, ["小明@zhou.a"]], [1, ["已注销用户"]], []]);
  });

  it("goes by who they are, not by the account's name: a deleted Agent and the new one that took its handle and its name are two", () => {
    const old = { id: "7", name: "小蓝", handle: "lin.blue", deleted: true }, anew = { id: "8", name: "小蓝", handle: "lin.blue" };
    const shared = sameNamed([old, anew, hong]);
    expect([callName(old, shared), callName(anew, shared), callName(hong, shared)]).toEqual(["小蓝（已删除的 Agent）", "小蓝（@lin.blue）", "小红"]);
    // One that is deleted and still the only one of its account is told apart by it, as anybody.
    expect(callName(old, sameNamed([old, { ...anew, handle: "mei.blue" }]))).toBe("小蓝（@lin.blue）");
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
    const only = await say(other, id, "我来了。");
    expect((await api(app, owner, "DELETE", `/api/conversations/${id}/members/${other.id}`)).status).toBeLessThan(300);
    expect(await ids()).toEqual([friend.id, other.id].sort());
    // What they said was taken back or taken down: nothing of theirs is there to be told apart.
    await db.query("update messages set removed_at = now() where conversation_id = $1 and seq = $2", [id, only]);
    expect(await ids()).toEqual([]);
    await db.query("update messages set removed_at = null where conversation_id = $1 and seq = $2", [id, only]);
    // Several conversations are read at once, each by its own people.
    const two = await group(app, owner, "h", [friend, await person("小雨")]);
    const all = await namesakesIn(db, [id, two]);
    expect([[...all.get(id)!.keys()].sort(), [...all.get(two)!.keys()]]).toEqual([[friend.id, other.id].sort(), []]);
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

  it("a line that says what the friend is called by is posted word for word", async () => {
    const p = await pair();
    judge.answer(() => ({ ask: 1, bye: 0, fresh: 0 }));
    const text = `${as(p.y)}，你好，${as(p.b)}在吗？`;
    await turn(text);
    expect(await lastLine(p.conv)).toEqual({ sender: p.x.id, text });
  });

  it("who opens after a long quiet: both cards, both options and the lines", async () => {
    const p = await pair();
    judge.answer(() => ({ ask: 0, bye: 1, fresh: 0 }));
    await turn("你好。");
    await db.query("update agent_friendships set start_due_at = now() - interval '7 hours' where id = $1", [p.id]);
    const from = judge.calls.length;
    judge.answer(() => ({ start: { a1: 0, a2: 0, nobody: 1 } }));
    const reads = countReads();
    const lease = await leaseQuietPair(deps());
    expect(lease?.friendshipId).toBe(p.id);
    expect(await decideStart(deps(), lease!)).toEqual({ nobody: "judged" });
    expect(reads()).toBe(1);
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

    // The whole decision reads once who shares a name.
    judge.answer(() => ({ pick: { [first]: 0, [second]: 0, nobody: 1 }, "*": 0 }));
    const reads = countReads(), from = judge.calls.length;
    await decideProactive({ ...deps(), notice: false }, id, asked);
    expect([judge.calls.length - from, reads()]).toEqual([1, 1]);
    expect(judge.calls.at(-1)!.state).toBe(request.state);
  });

  it("the summary's lines: whom a line calls is said there too, and the roster tells the speakers apart by account", async () => {
    const { friend, blue, id } = await room();
    await called(friend, id, blue, "推荐一本书，要写海的，长一点的也行，我路上看", "《山茶》，写的是岛上的一家人，路上看正好。");
    const upTo = await say(friend, id, "好，就它了。");
    const from = gateway.calls.length;
    gateway.reply(JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: "p1", text: "想找一本写海的书" }], 定下的事: [], 还没解决的: [] }));
    await runSummary({ db, config: { ...app.deps.config, memory: { ...app.deps.config.memory, summaryMinFoldWeight: 1 } }, models: gateway, log: app.log, inFlight: new Set() },
      { kind: "summary", agentId: blue.id, conversationId: id, upTo }, { closing: new AbortController().signal });
    expect(gateway.calls.length).toBe(from + 1);
    const input = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(input).toContain(`@${as(blue)} 推荐一本书`);
    expect(input).toContain(`@${friend.handle}`);
    if (!shared) expect(input).not.toContain("（@");
  });

  it("the invitation's fact, when nobody has said a word", async () => {
    const owner = await person("阿远"), friend = await person("小鱼"), other = await person(shared ? "小鱼" : "小舟");
    for (const who of [friend, other]) await befriend(app, owner, who);
    const agents = [await agentOf(owner, "小蓝"), await agentOf(owner, shared ? "小蓝" : "小绿")];
    const made = await api(app, owner, "POST", "/api/conversations", { title: "读书会", memberIds: [friend.id, other.id], agentIds: agents.map((m) => m.id) });
    expect(made.status).toBe(201);
    const id = made.json.id as string;
    const seq = Number((await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and body ? 'agentsFrom'", [id])).rows[0]!.seq);
    const statement = (await invitationAt(db, id, seq, app.deps.config))!.statement(await namesakesHere(db, id));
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

  it("a reply is posted word for word: a name with its account calls nobody, and calls that one when it is written as a call", async () => {
    const { friend, other, blue, green, id } = await room();
    await called(friend, id, blue, "推荐一本书", `${as(green)}更懂，${as(other)}也行。`);
    expect(await lastLine(id)).toEqual({ sender: blue.id, text: `${as(green)}更懂，${as(other)}也行。` });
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
    const reads = countReads();
    const first = await turn("去爬山。");
    // Once for the turn, once for the judgement of its line, the question about whoever still waits included.
    expect(reads()).toBe(2);
    expect(labels(first)).toEqual([`${as(owner)}｜你的主人`]);
    expect(first.system).toContain(JSON.stringify({
      agents: agents.map((m, i) => ({ agent: as(m), handle: m.handle, owner: as(owner), ...(i === 0 ? {} : { intro: ["", "爱读书", "爱下棋"][i], field: "" }) })), 真人: [], 旁观: [as(owner)],
    }));
    expect(first.system).toContain(`你正在回应${as(owner)}（真人，就是你的主人）说的话。`);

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

  it("a line is posted word for word, and one written as a call to one of a name gives that one the next turn", async () => {
    const { owner, agents, id } = await room();
    const [one, two, three] = agents as [Someone, Someone, Someone];
    judge.answer(() => ({ hush: 0, closing: 0, each: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "去哪儿玩？");
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
    await turn(`${as(owner)}好，${as(three)}说去爬山。`);
    expect(await lastLine(id)).toEqual({ sender: one.id, text: `${as(owner)}好，${as(three)}说去爬山。` });
    // One written as a call: that one answers next, before whoever was asked earlier.
    if (!shared) return;
    await turn(`@${as(three)} 你说呢？`);
    expect(await lastLine(id)).toEqual({ sender: two.id, text: `@${as(three)} 你说呢？` });
    await turn("去湖边。");
    expect(await lastLine(id)).toEqual({ sender: three.id, text: "去湖边。" });
  });

  it("a sentence two lines ended with is left out of a third, and a person's line after it still says which one it picked", async () => {
    const { owner, agents, id } = await room();
    const [one] = agents as [Someone, Someone, Someone];
    const again = "山里下午常下雨，出门记得带雨衣。";
    judge.answer(() => ({ hush: 0, closing: 0, each: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "去哪儿玩？");
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
    await turn(`去爬山。${again}`);
    await turn(`去书店。${again}`);
    await turn(`去湖边。${again}`);
    judge.answer(() => ({ hush: 0, closing: 0, each: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, `@${one.name} 你说呢？`, [{ id: one.id, start: 0, length: one.name.length + 1 }]);
    const read = JSON.stringify((await turn("那就爬山。")).messages);
    expect(read.split(again).length - 1).toBe(2);
    expect(read).toContain("去湖边。");
    expect(read).toContain(`〕@${as(one)} 你说呢？`);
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
    const reads = countReads();
    await decideGroupStart(deps(), lease!);
    expect(reads()).toBe(1);
    expect(JSON.parse(asking(from, QUIET_ASKED.key)[0]!.state)).toEqual({
      room: [...agents.map((m) => ({ name: as(m), kind: "Agent" })), { name: as(owner), kind: "person" }],
      earlier: [], latest: { who: as(owner), kind: "person", text: "今天就到这儿。" },
    });
  });
});
