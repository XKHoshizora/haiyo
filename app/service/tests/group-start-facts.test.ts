import { expect, it } from "vitest";
import { A_DAY, factsNeeded, factsQuestions, factsState, openerOf, readFacts, THREE_DAYS, type Facts, type Wordings } from "../src/agents/friends/group-start-facts.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The table of a quiet group (src/agents/friends/group-start-facts.ts): what the words say is the model's to judge, the hours and the names
// are code's. No database and no network.
const silent = { name: "团子", named: false }, other = { name: "朵朵", named: false }, called = { name: "豆芽", named: true };
const facts = (over: Partial<Facts> = {}): Facts => ({ quiet: 0, person: 0, agent: [0, 0], ...over });
const zh: Wordings = { quiet: "zh", person: "zh", agent: "zh" };

it("after a day the longest silent opens, and before it nobody does without being asked", () => {
  const at = (hours: number) => openerOf([silent, other], true, hours, facts());
  expect(at(A_DAY)).toEqual({ opener: silent, p: 1 });
  expect(at(A_DAY - 0.1)).toEqual({ opener: silent, p: 0 });
  // A group where nobody has written yet: the same day, and no question at all.
  expect(openerOf([silent, other], false, A_DAY, null)).toEqual({ opener: silent, p: 1 });
  expect(openerOf([silent, other], false, 7, null)).toEqual({ opener: silent, p: 0 });
  expect(openerOf([], true, 100, facts())).toBeNull();
});

it("a request for quiet holds everybody, however long ago and whoever is asked", () => {
  for (const hours of [7, 30, 500]) {
    expect(openerOf([called, silent], true, hours, facts({ quiet: 1, agent: [1, 0] }))!.p).toBe(0);
  }
  // As sure as the least sure step to an opening.
  expect(openerOf([silent, other], true, 30, facts({ quiet: 0.2, person: 0.4 }))!.p).toBeCloseTo(0.6);
});

it("an Agent that was asked something opens at any hour, and it is that Agent", () => {
  const second = { name: "栗子", named: true };
  expect(openerOf([called, second, silent], true, 7, facts({ agent: [0.1, 0.9, 0] }))).toEqual({ opener: second, p: 0.9 });
  expect(openerOf([called, silent], true, 7, facts({ agent: [0.1, 0] }))!.p).toBeCloseTo(0.1);
});

it("a question a person has not answered holds the room for three days, and not for ever", () => {
  const at = (hours: number) => openerOf([silent, other], true, hours, facts({ person: 1 }))!.p;
  expect(at(A_DAY)).toBe(0);
  expect(at(THREE_DAYS - 1)).toBe(0);
  expect(at(THREE_DAYS)).toBe(1);
});

it("the model is asked only when its answer can change something, and no answer opens nothing", () => {
  expect(factsNeeded([silent, other], true, 7)).toBe(false);
  expect(factsNeeded([called, silent], true, 7)).toBe(true);
  expect(factsNeeded([silent, other], true, 25)).toBe(true);
  expect(factsNeeded([silent, other], false, 100)).toBe(false);
  expect(factsNeeded([], true, 100)).toBe(false);
  expect(openerOf([silent, other], true, 30, null)).toBeNull();
});

it("shows who is here and what was said, and neither cards nor hours", () => {
  expect(factsState(["团子", "豆芽"], ["小周"], [{ name: "团子", agent: true, text: "新炉子到了。" }, { name: "小周", agent: false, text: "真好。" }])).toEqual({
    room: [{ name: "团子", kind: "Agent" }, { name: "豆芽", kind: "Agent" }, { name: "小周", kind: "person" }],
    earlier: [{ who: "团子", kind: "Agent", text: "新炉子到了。" }],
    latest: { who: "小周", kind: "person", text: "真好。" },
  });
});

it("every wording is read from its own answers, all in one request, and a missing one is no answer", async () => {
  const openers = [called, silent];
  const en: Wordings = { quiet: "en", person: "en", agent: "en" }, third: Wordings = { quiet: "two", person: "waits", agent: "waits" };
  const questions = factsQuestions(openers, [zh, en, third]);
  // Only the Agent the latest line names is asked about, and the choice that serves two judgements goes once.
  expect(questions.map((q) => q.key)).toEqual(["quiet_zh", "person_zh", "agent_zh_0", "quiet_en", "person_en", "agent_en_0", "quiet_said", "quiet_lifted", "waits"]);
  expect(factsQuestions(openers, [zh]).map((q) => q.key)).toEqual(["quiet_zh", "person_zh", "agent_zh_0"]);
  const said = { quiet_zh: 0.1, person_zh: 0.2, agent_zh_0: 0.8, quiet_said: 0.9, quiet_lifted: 0.7, waits: { one_person: 0.1, one_agent: 0.6, everybody: 0.2, no_question: 0.1 } };
  const answers = await scriptedJudge().answer(() => said).ask("", questions);
  expect(readFacts(openers, answers, zh)).toEqual({ quiet: 0.1, person: 0.2, agent: [0.8, 0] });
  const read = readFacts(openers, answers, third)!;
  expect(read.quiet).toBeCloseTo(0.3);
  expect(read.person).toBeCloseTo(0.1);
  expect(read.agent[0]).toBeCloseTo(0.6);
  expect(readFacts(openers, answers, en)).toBeNull();
  expect(readFacts(openers, null, zh)).toBeNull();
  // Part of a choice is no choice.
  const part = await scriptedJudge().answer(() => ({ quiet_said: 0, quiet_lifted: 0, waits: { one_agent: 1 } })).ask("", questions);
  expect(readFacts(openers, part, third)).toBeNull();
});
