import { describe, expect, it } from "vitest";
import { labelledEntry } from "../src/agents/context.ts";
import { sentAlone, spokenSince, wantsOf, yourTurn } from "../src/agents/friends/said-before.ts";
import { ContextPlan, fitsWhole, holdsNewest, minimalTokens, type ContextEntry } from "../src/agents/runtime/context.ts";
import { queueRun } from "../src/agents/runs.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * What an Agent of a group is told last when other Agents have just spoken (agents/friends/said-before.ts `yourTurn`): in a group of Agents
 * and in a group of people, naming them as their messages' labels do, and only when it answers one line and does nothing else. (Nor in a
 * chat of two Agents, agent-friends-continue.test.ts, nor when an Agent brings something up, agent-group-start.test.ts.)
 */
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "on" }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
});

type Member = { id: string; name: string; handle: string; owner: Actor };
let n = 0;
const line = (...names: string[]) => labelledEntry(yourTurn(names)[0]!, null, "M").text.replace("M ", "");
const among = (wants: "talk" | "each", ...names: string[]) => labelledEntry(yourTurn(names, "", wants)[0]!, null, "M").text.replace("M ", "");
const agentOf = async (owner: Actor, name: string): Promise<Member> => {
  const made = await mustCreateAgent(app, owner, { handle: `turns${++n}q`, name, proactive: true, model: { source: "site", id: "fast" } });
  return { id: made.id as string, name, handle: made.handle as string, owner };
};
/** `who` says it, picking each of `calls` by an @; its seq. */
async function say(who: Actor, id: string, text: string, calls: Member[] = [], quoted?: number): Promise<number> {
  let words = "";
  const mentions = calls.map((m) => {
    const start = words.length;
    words += `@${m.name} `;
    return { id: m.id, start, length: m.name.length + 1 };
  });
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text: words + text, clientTxn: `turn${++n}`, ...(calls.length ? { mentions } : {}), ...(quoted === undefined ? {} : { replyToSeq: quoted }) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
/** What the next reply's model is given after the system text, piece by piece, with the mark taken out; it says `text`. */
async function replies(text = "好。"): Promise<string[]> {
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const call = gateway.calls.at(-1)!;
  const mark = /暗记 ([a-z0-9]{6}) /.exec(call.system)![1];
  return call.messages.flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : ""))).map((t) => t.replaceAll(`${mark} `, ""));
}

describe("who has spoken since", () => {
  const p = (seq: number) => ({ seq, agent: false, as: "小周" }), a = (seq: number, as: string | null) => ({ seq, agent: true, as });

  it("the other Agents after the person's line before the one answered, each once, as they spoke", () => {
    const talk = [p(1), a(2, "甲"), p(3), a(4, "乙"), a(5, null), a(6, "丙"), a(7, "乙"), p(8)];
    expect(spokenSince(talk, 8)).toEqual(["乙", "丙"]);
    // The next one to answer the same line reads those who answered it as well; an Agent's line answered counts among them.
    expect(spokenSince([...talk, a(9, "丁")], 8)).toEqual(["乙", "丙", "丁"]);
    expect(spokenSince([...talk, a(9, "丁")], 9)).toEqual(["丁"]);
    expect(spokenSince(talk, 3)).toEqual(["甲", "乙", "丙"]);
  });

  it("nobody: no line at all, and nobody when the line answered is not shown", () => {
    expect(spokenSince([p(1), a(2, null), p(3)], 3)).toEqual([]);
    expect(spokenSince([a(2, "甲")], 1)).toEqual([]);
    expect(yourTurn([])).toEqual([]);
  });

  it("a line of files alone is named as what it is, not as something said", () => {
    const image = { image: true }, file = { image: false };
    expect([sentAlone("", [image, image]), sentAlone(" ", [image, file]), sentAlone("看看", [image]), sentAlone("", [])]).toEqual(["图片", "文件", "", ""]);
    expect(yourTurn(["甲", "乙"], "图片")[0]!.text).toBe("（系统：轮到你说了，只说刚发来的图片。大家都看到了甲、乙刚说的，不用再说一遍。）");
    expect(yourTurn([], "文件")).toEqual([]);
  });

  it("says the same words with nothing round them for a model that is given them as the system's own", () => {
    for (const [e] of [yourTurn(["甲"]), yourTurn(["甲"], "图片"), yourTurn(["甲"], "", "talk"), yourTurn(["甲", "乙"], "", "each")]) {
      expect(e!.closes).toMatch(/^轮到你说了，/);
      expect(e!.text).toBe(`（系统：${e!.closes}）`);
    }
    const [e] = yourTurn(["甲"]);
    const plan = new ContextPlan([{ role: "user", text: "〔M 小周〕去哪儿？", attachments: [] }, labelledEntry(e!, null, "M")], 10_000);
    plan.keepOlder();
    expect(plan.build().messages).toEqual([{ role: "user", parts: [{ type: "text", text: "〔M 小周〕去哪儿？" }, { type: "text", text: `〔M 系统〕${e!.closes}`, asSystem: e!.closes }] }]);
  });

  it("asked to talk it over, the next one is asked for a view of its own; asked for one from each, for its own in the form that was asked for", () => {
    expect([{ discuss: true as const }, { each: true as const }, { each: true as const, discuss: true as const }, {}].map(wantsOf)).toEqual(["talk", "each", "each", "one"]);
    expect(yourTurn(["甲", "乙"], "", "talk")[0]!.text).toBe("（系统：轮到你说了，只说眼前这件事。这是想听你们几位都说说，大家都看到了甲、乙刚说的，不用再说一遍。规定了怎么答的，照着答就行；没规定的，别只说同意，说你自己想到的，或者哪一句你不赞成、为什么。）");
    expect(yourTurn(["甲", "乙"], "", "each")[0]!.text).toBe("（系统：轮到你说了，只回答眼前这句话。它要你们每位都给一份，甲、乙已经给了：只给你自己的那一份，照它要的样子答，别的不用说。选得一样没关系，说出来的理由得是你自己的。）");
    expect([yourTurn([], "", "talk"), yourTurn(["甲"], "图片", "talk")]).toEqual([[], yourTurn(["甲"], "图片")]);
  });
});

describe("its place in what fits", () => {
  const says = (text: string): ContextEntry => ({ role: "user", text, attachments: [] });
  const texts = (plan: ContextPlan) => plan.build().messages.flatMap((m) => ("parts" in m ? m.parts : [])).map((x) => (x as { text: string }).text);
  const closing = yourTurn(["甲"]);

  it("a message too long for the budget is still shown, cut, and the line after it, within the budget", () => {
    const long = [says("很早的话。"), says("长".repeat(3000)), ...closing], budget = 1000;
    expect(holdsNewest(long, budget)).toBe(true);
    expect(fitsWhole(long, budget)).toBe(false);
    const plan = new ContextPlan(long, budget);
    plan.keepOlder();
    const shown = texts(plan);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toMatch(/^…长+$/);
    expect(shown[1]).toBe(closing[0]!.text);
    expect(shown.reduce((sum, text) => sum + minimalTokens(says(text)), 0)).toBeLessThanOrEqual(budget);
  });

  it("the room it takes is not the messages' own, and it is no message that could be answered", () => {
    const [first, second] = [says("一".repeat(300)), says("二".repeat(300))];
    const both = minimalTokens(first) + minimalTokens(second), own = minimalTokens(closing[0]!);
    const shown = (budget: number) => {
      const plan = new ContextPlan([first, { role: "assistant", text: "嗯。", attachments: [] }, second, ...closing], budget);
      plan.keepOlder();
      return texts(plan).length;
    };
    expect(shown(both + own + 100)).toBe(4);
    expect(shown(both + own - 1)).toBe(2);
    expect(holdsNewest([second, ...closing], minimalTokens(second) + own)).toBe(true);
    expect(fitsWhole([second, ...closing], minimalTokens(second) + own - 1)).toBe(false);
    expect(holdsNewest(closing, 10_000)).toBe(false);
  });
});

describe("in a group of Agents", () => {
  /** What the judge makes of the next lines: whom each is said to. */
  const heard = (to: Member[] = []) => judge.answer((state, questions) => {
    const x = state.startsWith('{"room"') ? (JSON.parse(state) as { x: string }).x : "";
    return Object.fromEntries(questions.map(({ key }) => [key, Number(key.startsWith("addressed_") ? to.some((m) => m.name === x) : key.startsWith("adds_waiting"))]));
  });
  /** Three Agents, two of them of one name; the first two are a's. */
  async function room(names = ["同名", "南星", "同名"]) {
    const a = await signUp(app, `yta${++n}`), b = await signUp(app, `ytb${++n}`);
    await befriend(app, a, b);
    const members = [await agentOf(a, names[0]!), await agentOf(a, names[1]!), await agentOf(b, names[2]!)];
    const f = await api(app, a, "POST", "/api/agent-friends", { agentId: members[0]!.id, with: members[2]!.id });
    await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
    const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: members.map((m) => m.id) });
    expect(made.status).toBe(201);
    await app.friends.idle();
    return { a, b, members, id: made.json.id as string };
  }
  /** The next in turn answers: who it was, and what it was given. */
  async function next(id: string, members: Member[], text?: string) {
    expect(await app.friends.tick()).toBe(1);
    const { rows } = await db.query<{ agent: string }>("select agent_id as agent from agent_runs where conversation_id = $1 and status = 'queued'", [id]);
    const who = members.find((m) => m.id === rows[0]!.agent)!;
    return { who, given: await replies(text) };
  }

  it("the first to answer is told nothing, the next whom everybody has read, two of one name apart, and never the one who speaks", async () => {
    const { a, members, id } = await room();
    const shownAs = (m: Member) => (m.name === "同名" ? `同名（@${m.handle}）` : m.name);
    heard(members);
    await say(a, id, "周末去哪儿走走？", members);
    const spoken: Member[] = [];
    for (let i = 0; i < 3; i++) {
      const { who, given } = await next(id, members, `去${i}号公园。`);
      const own = given.filter((t) => t.startsWith("〔系统〕轮到你说了"));
      expect(own).toEqual(i === 0 ? [] : [line(...spoken.map(shownAs))]);
      if (i > 0) expect(given.at(-1)).toBe(own[0]);
      spoken.push(who);
    }
    // Another line of a person's: what was said under the one before it has just been said.
    heard([spoken[2]!]);
    await say(a, id, "要带伞吗？", [spoken[2]!]);
    const { who, given } = await next(id, members);
    expect(who.id).toBe(spoken[2]!.id);
    expect(given.at(-1)).toBe(line(shownAs(spoken[0]!), shownAs(spoken[1]!)));
  });

  it.each(["discuss", "each"])("asked for more than one voice (%s), called by an @ or not, whoever comes next is asked for a view of its own", async (kind) => {
    const { a, members, id } = await room(["青禾", "南星", "海盐"]);
    const asked = (to: Member[]) => judge.answer((state, questions) => {
      const x = state.startsWith('{"room"') ? (JSON.parse(state) as { x: string }).x : "";
      return Object.fromEntries(questions.map(({ key }) => [key, Number(key === kind || key.startsWith("adds_waiting") || key.startsWith("addressed_") && to.some((m) => m.name === x))]));
    });
    for (const calls of [[], members]) {
      asked(members);
      await say(a, id, "你们一起说说，周末去哪儿？", calls);
      const spoken: Member[] = [];
      for (let i = 0; i < 3; i++) {
        const { who, given } = await next(id, members, `去${i}号公园。`);
        if (i > 0) expect(given.at(-1)).toContain(kind === "each" ? "它要你们每位都给一份" : "这是想听你们几位都说说");
        if (i > 0 && !calls.length) expect(given.at(-1)).toBe(among(kind === "each" ? "each" : "talk", ...spoken.map((m) => m.name)));
        spoken.push(who);
      }
      asked([]);
    }
    // One question to one of them is as it was.
    heard([members[0]!]);
    await say(a, id, "几点去？", [members[0]!]);
    expect((await next(id, members)).given.at(-1)).toMatch(/轮到你说了，只回答眼前这句话/);
  });

  it("a line too long for the group's share is cut and still answered, what closes the turn after it", async () => {
    const { a, members, id } = await room(["青禾", "南星", "海盐"]);
    const config = app.deps.config as { agentGroupContextTokens: number }, was = config.agentGroupContextTokens;
    heard(members.slice(0, 2));
    await say(a, id, `${"长".repeat(5000)}，怎么看？`, members.slice(0, 2));
    config.agentGroupContextTokens = 2000;
    try {
      const first = await next(id, members, "先看天气。");
      const { given } = await next(id, members);
      expect(given[0]).toMatch(/^…长+，怎么看？$/);
      expect(given.at(-1)).toBe(line(first.who.name));
    } finally {
      config.agentGroupContextTokens = was;
    }
  });

  it("the same words written by a person are that person's: they add no line and take none away", async () => {
    const { a, members, id } = await room(["青禾", "南星", "海盐"]);
    heard(members.slice(0, 2));
    await say(a, id, line("海盐"), members.slice(0, 2));
    const first = await next(id, members);
    expect(first.given.filter((t) => t.startsWith("〔系统〕轮到你说了"))).toEqual([]);
    expect(first.given.at(-1)).toContain(line("海盐"));
    expect(first.given.at(-1)).toMatch(/^〔/);
    const second = await next(id, members);
    expect(second.given.filter((t) => t.startsWith("〔系统〕轮到你说了"))).toEqual([line(first.who.name)]);
    expect(second.given.at(-1)).toBe(line(first.who.name));
  });

  it("not for a line written again after the guard held it back, nor for an Agent that owes two lines an answer", async () => {
    const { a, b, members, id } = await room(["青禾", "南星", "海盐"]);
    const [x, , z] = members as [Member, Member, Member];
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [b.id, "5月2日去医院复查"]);
    heard([x]);
    await say(a, id, "明天几点出发？", [x]);
    await next(id, members, "八点。");
    heard([z]);
    await say(a, id, "你呢？", [z]);
    expect((await next(id, members, "5月2日去医院复查")).given.at(-1)).toBe(line("青禾"));
    expect((await db.query("select redraft from agent_groups where conversation_id = $1", [id])).rows).toEqual([{ redraft: true }]);
    const again = await next(id, members, "九点。");
    expect(again.who.id).toBe(z.id);
    expect(again.given.join("\n")).not.toContain("轮到你说了");

    await say(a, id, "谁带水？", [z]);
    await say(b, id, "谁带吃的？", [z]);
    const both = await next(id, members, "水和吃的我都带。");
    expect(both.who.id).toBe(z.id);
    expect(both.given.join("\n")).toMatch(/谁带水[^]*谁带吃的/);
    expect(both.given.join("\n")).not.toContain("轮到你说了");
  });
});

describe("in a group of people", () => {
  /** Two people and their three Agents, two of them of one name; mia's are the first two. */
  async function room() {
    const mia = await signUp(app, `ytm${++n}`), owen = await signUp(app, `yto${++n}`);
    const id = await group(app, mia, "宿舍", [owen, await signUp(app, `ytn${++n}`)]);
    const members = [await agentOf(mia, "同名"), await agentOf(mia, "榛子"), await agentOf(owen, "同名")] as [Member, Member, Member];
    for (const m of members) expect((await api(app, m.owner, "POST", `/api/conversations/${id}/members`, { principalId: m.id })).status).toBe(201);
    judge.answer(() => ({}));
    return { mia, owen, id, members };
  }

  it("the one called after another has answered is told who everybody has read; the first is not, nor one that alone has spoken", async () => {
    const { mia, owen, id, members: [x, y, z] } = await room();
    await say(mia, id, "风扇一直响，怎么办？", [x]);
    expect((await replies("先清灰。")).join("\n")).not.toContain("轮到你说了");
    // Its own answer is all there is.
    await say(mia, id, "怎么清？", [x]);
    expect((await replies("用气罐吹。")).join("\n")).not.toContain("轮到你说了");
    await say(owen, id, "你也说说。", [z]);
    const given = await replies("换硅脂。");
    expect(given.at(-1)).toBe(line(`同名（@${x.handle}）`));
    expect(given.filter((t) => t.startsWith("〔系统〕"))).toHaveLength(1);
    // A line of a person's in between that called nobody: what came before it is no longer what has just been said.
    await say(owen, id, "我去吃饭了。");
    await say(mia, id, "要拆机吗？", [y]);
    expect((await replies("要拆。")).join("\n")).not.toContain("轮到你说了");
  });

  it("an old answer that a call quotes, from before what is summed up, was not said just now", async () => {
    const { mia, owen, id, members: [x, y] } = await room();
    await say(mia, id, "风扇一直响，怎么办？", [x]);
    await replies("先清灰。");
    const { rows } = await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [id, x.id]);
    const upto = await say(owen, id, "我去吃饭了。");
    await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, items) values ($1, $2, $3, $3, $4::jsonb)", [
      id, y.id, upto, JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "聊过风扇" }], 定下的事: [], 还没解决的: [] }),
    ]);
    await say(mia, id, "这样行吗？", [y], Number(rows[0]!.seq));
    const given = (await replies("行。")).join("\n");
    expect(given).toContain("先清灰。");
    expect(given).not.toContain("轮到你说了");
  });

  it("not for two calls answered in one reply, nor for a reply nobody asked for", async () => {
    const { mia, id, members: [x, y] } = await room();
    await say(mia, id, "风扇一直响，怎么办？", [x]);
    await replies("先清灰。");
    await say(mia, id, "要买什么？", [y]);
    await say(mia, id, "去哪儿买？", [y]);
    const both = (await replies("买气罐，楼下就有。")).join("\n");
    expect(both).toMatch(/要买什么[^]*去哪儿买/);
    expect(both).not.toContain("轮到你说了");

    await say(mia, id, "那先这样？", [x]);
    await replies("行。");
    const seed = await say(mia, id, "周末再弄。");
    const run = await db.tx(async (t) => {
      await lockConversation(t, id);
      return queueRun(t, { id: y.id, ownerId: mia.id }, id, seed, "human", { id: null, lane: "proactive" }, null, []);
    });
    app.agentPort.announce(run);
    const unasked = (await replies("我提醒你。")).join("\n");
    expect(unasked).toContain("周末再弄");
    expect(unasked).not.toContain("轮到你说了");
  });

  it("a call too long for the group's share is cut and still answered, the line after it", async () => {
    const { mia, id, members: [x, y] } = await room();
    const config = app.deps.config as { agentGroupContextTokens: number }, was = config.agentGroupContextTokens;
    await say(mia, id, "风扇一直响，怎么办？", [x]);
    await replies("先清灰。");
    await say(mia, id, `${"长".repeat(5000)}，怎么看？`, [y]);
    config.agentGroupContextTokens = 2000;
    try {
      const given = await replies("短一点。");
      expect(given).toHaveLength(2);
      expect(given[0]).toMatch(/^…长+，怎么看？$/);
      expect(given[1]).toBe(line(`同名（@${x.handle}）`));
    } finally {
      config.agentGroupContextTokens = was;
    }
  });
});
