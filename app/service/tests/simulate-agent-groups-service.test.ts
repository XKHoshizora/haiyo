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
};
const LINES = Object.keys(answersTo);
const spoken = LINES.slice(1, -1);
function answer(state: string, keys: readonly string[]): ScriptedAnswers {
  if (!state.startsWith('{"room"')) return {};
  const { latest, x } = JSON.parse(state) as { latest: { text: string }; x: (typeof NAMES)[number] };
  const row = answersTo[latest.text]!;
  const mine = row[x] ?? [0, 0, 0];
  return Object.fromEntries(keys.map((k) => [k, ["hush", "room", "each"].includes(k) ? 0 : k === "closing" ? row.closing : k === "adds_waiting" ? mine[2] ?? 0 : mine[k.startsWith("addressed_") ? 0 : 1]]));
}

it("the bench asks the judge and the speakers exactly what the service asks them, line after line", async () => {
  const a = await signUp(app, "Bench One"), b = await signUp(app, "Bench Two");
  await befriend(app, a, b);
  const made: Member[] = [];
  for (const [i, name] of NAMES.entries()) {
    const owner: Actor = i === 1 ? b : a;
    const card = { intro: `简介${i}`, field: `擅长${i}`, persona: `人设${i}：说话简短。` };
    const agent = await mustCreateAgent(app, owner, { name, handle: `bench${i}`, proactive: true, model: { source: "site", id: "fast" }, ...card });
    made.push({ id: agent.id as string, handle: agent.handle as string, name, owner: i === 1 ? "Bench Two" : "Bench One", ownerId: owner.id, ownerHandle: owner.handle, ...card });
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
  await says(LINES[0]!);
  for (const text of spoken) {
    expect(await app.friends.tick()).toBe(1);
    gateway.reply(text);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
  }
  expect(await app.friends.tick()).toBe(0);
  await says(LINES.at(-1)!);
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
    people: [{ id: a.id, name: "Bench One", handle: a.handle }, { id: b.id, name: "Bench Two", handle: b.handle }],
    opening: { text: LINES[0]!, asks: "any" }, later: { kind: "closing", text: LINES.at(-1)!, asks: [] },
  };
  const played = await playRoom({ room, later: true, at: 100 }, models, app.deps.config.friends);
  expect(played.talks.map((t) => [t.after, t.lines, t.end])).toEqual([["opening", 4, "nobody"], ["closing", 0, "nobody"]]);

  const service = judge.calls.slice(calls).filter((c) => c.state.startsWith('{"room"')).map((c) => JSON.stringify([c.state, c.questions]));
  // Seven lines, one request for each Agent who may speak next, and the one place asked about again.
  expect(service).toHaveLength(3 + 4 * 2 + 1 + 3);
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
