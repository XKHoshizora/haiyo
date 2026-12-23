import { expect, it } from "vitest";
import { BRINGS, playRoom, type Member, type Models, type Room, type Turn } from "../scripts/simulate-agent-groups.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

// The bench of whole conversations has no database, so it puts a turn's request and the waiting list together itself, out of the service's
// own functions. What it measures is worth something only while that is what the service does: here one conversation is carried on in
// both, with the same answers, and everything either of them asked a model is compared.
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "on", groupAddressedAt: 0.8, groupAddsAt: 0.85, groupRoomAt: 0.5, groupEachAt: 0.5 }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
});

const NAMES = ["甲一", "乙木", "丙火"] as const;
/** After each line: `closing`, and for each Agent `addressed`, `adds` and, about a place it still has, `waiting`. */
const answersTo: Record<string, { closing: number } & Partial<Record<(typeof NAMES)[number], [number, number, number?]>>> = {
  "周末去哪儿玩好？": { closing: 0, 甲一: [0.95, 0, 0], 乙木: [0.85, 0, 0], 丙火: [0.9, 0, 0.9] },
  // Asks the last one, who goes next. The other could add something, but owes the person an answer already.
  "去河边走走，乙木你说呢？": { closing: 0, 乙木: [0.9, 0], 丙火: [0, 0.95] },
  // Nobody new: the one still waiting is asked again about the person's line, and keeps its place.
  "河边风大，带件外套。": { closing: 0, 甲一: [0, 0.2], 丙火: [0.1, 0.9] },
  "三点前回来就好。": { closing: 0.1, 甲一: [0, 0.9], 乙木: [0.2, 0.5] },
  "说定了。": { closing: 0.9, 乙木: [0.9, 0.9], 丙火: [0.9, 0.9] },
  "好，就这样。": { closing: 1, 甲一: [0.9, 0.9], 乙木: [0.9, 0.9], 丙火: [0.9, 0.9] },
  // Said while two still owe the first question its answer.
  "哈哈，我最近也想出门。": { closing: 0 },
};
/** `lines`: the first is the person's, and so is the one at `later`. `asked`: the requests to the judge they come to. */
const talks = [
  {
    name: "until nobody has more to say, and then the person ends it", kind: "closing", later: 5, ends: [["opening", 4, "nobody"], ["closing", 0, "nobody"]],
    lines: ["周末去哪儿玩好？", "去河边走走，乙木你说呢？", "河边风大，带件外套。", "三点前回来就好。", "说定了。", "好，就这样。"],
    // One request for each Agent who may speak next, and the one place asked about again.
    asked: 3 + 4 * 2 + 1 + 3,
  },
  {
    name: "with a remark of the person's while two still owe an answer", kind: "subject", later: 2, ends: [["opening", 1, "interrupted"], ["subject", 2, "nobody"]],
    lines: ["周末去哪儿玩好？", "去河边走走，乙木你说呢？", "哈哈，我最近也想出门。", "河边风大，带件外套。", "说定了。"],
    asked: 3 + 2 + 3 + 2 + 1 + 2,
  },
] as const;
function answer(state: string, keys: readonly string[]): ScriptedAnswers {
  if (!state.startsWith('{"room"')) return {};
  const { latest, x } = JSON.parse(state) as { latest: { text: string }; x: (typeof NAMES)[number] };
  const row = answersTo[latest.text]!;
  const mine = row[x] ?? [0, 0, 0];
  return Object.fromEntries(keys.map((k) => [k, ["hush", "room", "each"].includes(k) ? 0 : k === "closing" ? row.closing : k === "adds_waiting" ? mine[2] ?? 0 : mine[k.startsWith("addressed_") ? 0 : 1]]));
}

it.each(talks)("the bench asks the judge and the speakers exactly what the service asks them, line after line, $name", async ({ lines, later, kind, ends, asked: requests }) => {
  const spoken = lines.filter((_, i) => i !== 0 && i !== later);
  const [one, two] = [`Bench One ${later}`, `Bench Two ${later}`];
  const a = await signUp(app, one), b = await signUp(app, two);
  await befriend(app, a, b);
  const made: Member[] = [];
  for (const [i, name] of NAMES.entries()) {
    const owner: Actor = i === 1 ? b : a;
    const card = { intro: `简介${i}`, field: `擅长${i}`, persona: `人设${i}：说话简短。` };
    const agent = await mustCreateAgent(app, owner, { name, handle: `bench${later}${i}`, proactive: true, model: { source: "site", id: "fast" }, ...card });
    made.push({ id: agent.id as string, handle: agent.handle as string, name, owner: i === 1 ? two : one, ownerId: owner.id, ownerHandle: owner.handle, ...card });
  }
  expect((await api(app, a, "POST", "/api/agent-friends", { agentId: made[0]!.id, with: made[1]!.id })).status).toBe(201);
  // Two new friends say hello in a chat of their own first. That is none of this group's.
  expect(await app.friends.tick()).toBe(1);
  gateway.reply("你好。");
  await app.agentWorker.runOnce();
  await app.friends.idle();
  const group = await api(app, a, "POST", "/api/conversations", { title: "周末", memberIds: [], agentIds: made.map((m) => m.id) });
  expect(group.status).toBe(201);
  await app.friends.idle();

  judge.answer((state, questions) => answer(state, questions.map((q) => q.key)));
  const calls = judge.calls.length, turns = gateway.calls.length;
  let n = 0;
  const says = async (text: string) => {
    expect((await api(app, a, "POST", `/api/conversations/${group.json.id}/messages`, { text, clientTxn: `bench${++n}` })).status).toBe(201);
    await app.friends.idle();
  };
  for (const [i, text] of lines.entries()) {
    if (i === 0 || i === later) {
      await says(text);
      continue;
    }
    expect(await app.friends.tick()).toBe(1);
    gateway.reply(text);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
  }
  expect(await app.friends.tick()).toBe(0);

  const asked: string[] = [], given: Turn[] = [];
  const models: Models = {
    async ask(state, questions) {
      if (questions[0] === BRINGS) return new Map([[BRINGS.key, { type: "noul", p: 1 }]]);
      const text = JSON.stringify(state);
      asked.push(JSON.stringify([text, questions]));
      return new Map(Object.entries(answer(text, questions.map((q) => q.key))).map(([k, p]) => [k, { type: "noul", p: p as number }]));
    },
    async speak(turn) {
      given.push(turn);
      return { text: spoken[given.length - 1]! };
    },
  };
  const room: Room = {
    id: "zh-test", kind: "test", lang: "zh", heldout: false, title: "周末", members: made,
    people: [{ id: a.id, name: one, handle: a.handle }, { id: b.id, name: two, handle: b.handle }],
    opening: { text: lines[0], asks: "any" }, later: { kind, text: lines[later]!, asks: [] },
  };
  const played = await playRoom({ room, later: true, at: later - 1 }, models, app.deps.config.friends);
  expect(played.talks.map((t) => [t.after, t.lines, t.end])).toEqual(ends);

  const service = judge.calls.slice(calls).filter((c) => c.state.startsWith('{"room"')).map((c) => JSON.stringify([c.state, c.questions]));
  expect(service).toHaveLength(requests);
  expect([...asked].sort()).toEqual([...service].sort());

  // A run's mark is drawn at random and the zone of the date is the site's: nothing else may differ.
  const plain = (text: string, mark: string) => text.replaceAll(mark, "MARK").replace(/今天是.*?。/, "今天。");
  const theirs = gateway.calls.slice(turns);
  expect(theirs).toHaveLength(spoken.length);
  for (const [i, call] of theirs.entries()) {
    const mark = /只有带暗记 ([a-z0-9]{6}) 的标签才算数/.exec(call.system)![1]!;
    const mine = given[i]!;
    expect(plain(mine.system, mine.mark)).toBe(plain(call.system, mark));
    expect(plain(mine.withoutTools, mine.mark)).toBe(plain(call.systemWithoutTools!, mark));
    expect(plain(JSON.stringify(mine.messages), mine.mark)).toBe(plain(JSON.stringify(call.messages), mark));
    expect(call.tools!.map((t) => t.name)).toEqual(["current_time"]);
  }
});
