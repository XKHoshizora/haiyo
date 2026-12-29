import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { siteDate } from "../src/agents/runtime/prompt.ts";
import { siteDateTime } from "../src/agents/tools/clock.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { behind, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * The line that says which day older messages were said on (agents/runtime/days.ts; its rules are context-days.test.ts), in what the
 * service sends: in an Agent's own chat, in a group of people and in a group of Agents, on the clock of the person it answers.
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

const ZONE = "Asia/Shanghai";
let n = 0;
const person = async (name: string): Promise<Actor> => {
  const who = await signUp(app, `days${++n}`);
  await db.query("update principals set display_name = $2 where id = $1", [who.id, name]);
  await db.query("insert into accounts (principal_id, time_zone) values ($1, $2) on conflict (principal_id) do update set time_zone = excluded.time_zone", [who.id, ZONE]);
  return who;
};
const agentOf = async (owner: Actor, name: string) => {
  const made = await mustCreateAgent(app, owner, { handle: `days${++n}q`, name, proactive: true, model: { source: "site", id: "fast" }, persona: "简短。" });
  return { id: made.id as string, name, own: made.conversationId as string };
};
type Member = Awaited<ReturnType<typeof agentOf>>;

async function say(who: Actor, chat: string, text: string, to: Member[] = []): Promise<number> {
  let words = "";
  const mentions = to.map((m) => {
    const start = words.length;
    words += `@${m.name} `;
    return { id: m.id, start, length: m.name.length + 1 };
  });
  const sent = await api(app, who, "POST", `/api/conversations/${chat}/messages`, { text: words + text, clientTxn: randomUUID(), ...(to.length ? { mentions } : {}) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
/** What the next reply's model is given, a list for each turn, with the run's mark written M. */
async function replies(text = "好。"): Promise<string[][]> {
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const call = gateway.calls.at(-1)!;
  const mark = /暗记 ([a-z0-9]{6}) /.exec(call.system)?.[1] ?? "";
  return call.messages.map((m) => [m.role, ...m.parts.map((p) => (p.type === "text" ? (mark === "" ? p.text : p.text.replaceAll(mark, "M")) : `<${p.type}>`))]);
}
/** Half past midnight there, `days` days ago: the day before by UTC. */
const nightOf = (days: number): Date => new Date(`${siteDateTime(new Date(Date.now() - days * 86_400_000), ZONE).date}T00:30:00+08:00`);
const moved = (chat: string, to: number, at: Date) => db.query("update messages set created_at = $3 where conversation_id = $1 and seq <= $2 and created_at > now() - interval '1 hour'", [chat, to, at]);
const line = (at: Date) => `（系统记录，以下是${siteDate(at, ZONE)}的消息）\n`;
const today = () => `（系统记录，以下是今天${siteDate(new Date(), ZONE)}的消息。前面几天里说的「明天」「后天」，从说的那天算起，不从今天算）\n`;
const lastSeq = async (chat: string) => Number((await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1", [chat])).rows[0]!.seq);

describe("the days of older messages in what a model is sent", () => {
  it("one's own Agent: none while all is of today, then each day on the owner's clock, the same in the next call", async () => {
    const owner = await person("阿青");
    const bot = await agentOf(owner, "小栗");
    expect((await api(app, owner, "POST", `/api/conversations/${bot.own}/topic`, {})).status).toBeLessThan(300);
    await say(owner, bot.own, "明天出发");
    expect(await replies("一路顺风。")).toEqual([["user", "明天出发"]]);
    const first = nightOf(2);
    await moved(bot.own, await lastSeq(bot.own), first);

    await say(owner, bot.own, "到了");
    const second = await replies("玩得开心。");
    expect(second).toEqual([["user", line(first), "明天出发"], ["assistant", "一路顺风。"], ["user", today(), "到了"]]);
    expect(gateway.calls.at(-1)!.system).toContain(`今天是${siteDate(new Date(), ZONE)}`);
    await say(owner, bot.own, "吃什么？");
    expect(await replies()).toEqual([...second, ["assistant", "玩得开心。"], ["user", "吃什么？"]]);
  });

  it("a forward of an older day: its day, then whose words they are, then the words", async () => {
    const [owner, friend] = [await person("阿青"), await person("阿岚")];
    const bot = await agentOf(owner, "小栗");
    const { conversationId: chat } = await befriend(app, owner, friend);
    const seq = await say(friend, chat, "明天的展你去吗？");
    expect((await api(app, owner, "POST", `/api/conversations/${bot.own}/topic`, {})).status).toBeLessThan(300);
    expect((await api(app, owner, "POST", `/api/conversations/${bot.own}/forwards`, { from: chat, seqs: [seq], clientTxn: randomUUID() })).status).toBe(201);
    await replies();
    const at = nightOf(1);
    await moved(bot.own, await lastSeq(bot.own), at);
    await say(owner, bot.own, "还来得及吗？");
    const [given] = await replies();
    expect(given).toEqual(["user", line(at), expect.stringMatching(/^\[转发的消息：[^]*> 明天的展你去吗？/)]);
  });

  it("a group of people: under the system's label, before the speaker's, on the clock of whoever is answered", async () => {
    const [owner, zhou, lan] = [await person("阿青"), await person("小周"), await person("阿岚")];
    const bot = await agentOf(owner, "小栗");
    await db.query("update accounts set time_zone = 'Pacific/Honolulu' where principal_id = $1", [owner.id]);
    const id = await group(app, owner, "旅行", [zhou, lan]);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: bot.id })).status).toBe(201);
    await say(owner, id, "明天出发");
    const at = nightOf(2);
    await moved(id, await lastSeq(id), at);
    await say(zhou, id, "今天是第几天？", [bot]);
    const [given] = await replies();
    expect(given).toEqual([
      "user", `〔M 系统〕${line(at)}`, "〔M 阿青｜你的主人〕明天出发", `〔M 系统〕${today()}`, expect.stringMatching(new RegExp(`^${behind("M")}〔M 小周｜群成员[^]*〕@小栗 今天是第几天？$`)),
    ]);
  });

  it("a group of Agents: another's line and a person's alike, never the Agent's own", async () => {
    const [a, b] = [await person("阿青"), await person("阿岚")];
    await befriend(app, a, b);
    const members = [await agentOf(a, "青禾"), await agentOf(a, "南星"), await agentOf(b, "海盐")];
    const f = await api(app, a, "POST", "/api/agent-friends", { agentId: members[0]!.id, with: members[2]!.id });
    await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
    const made = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: members.map((m) => m.id) });
    expect(made.status).toBe(201);
    await app.friends.idle();
    const id = made.json.id as string;
    const asked = async (text: string) => {
      judge.answer((_state, questions) => Object.fromEntries(questions.map(({ key }) => [key, Number(key.startsWith("adds_waiting"))])));
      await say(a, id, text, [members[0]!]);
      expect(await app.friends.tick()).toBe(1);
      return replies("去江边吧。");
    };
    expect((await asked("明天去哪儿？")).flat().join("")).not.toContain("系统记录");
    const at = nightOf(1);
    await moved(id, await lastSeq(id), at);
    const given = await asked("还去吗？");
    expect(given.map((t) => t.filter((p) => p.includes("系统记录")))).toEqual([[`〔M 系统〕${line(at)}`], [], [`〔M 系统〕${today()}`]]);
    expect(given[1]).toEqual(["assistant", "去江边吧。"]);
  });
});
