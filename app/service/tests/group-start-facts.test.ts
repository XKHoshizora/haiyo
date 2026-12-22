import { expect, it } from "vitest";
import { A_DAY, factsQuestions, factsState, openerOf, PERSON_ASKED, QUIET_ASKED, readFacts, THREE_DAYS, WAITS_FOR, type Facts, type Quiet } from "../src/agents/friends/group-start-facts.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// The table of a quiet group (src/agents/friends/group-start-facts.ts): what the words say is the model's to judge, the hours, the names
// and how often it was tried are code's. No database and no network.
const silent = { name: "团子", named: false }, other = { name: "朵朵", named: false }, called = { name: "豆芽", named: true };
type Agent = typeof silent;
const offers = (asked: Agent | null, openers: Agent[]) => ({ asked, openers });
const facts = (over: Partial<Facts> = {}): Facts => ({ quiet: 0, person: 0, agent: null, ...over });
const after = (hours: number, over: Partial<Quiet> = {}): Quiet => ({ said: true, hours, spent: 0, ...over });

it("after a day the longest silent opens, and before it nobody does without being asked", () => {
  expect(openerOf(offers(null, [silent, other]), after(A_DAY), facts())).toEqual({ opener: silent, answers: false, p: 1 });
  expect(openerOf(offers(null, [silent, other]), after(A_DAY - 0.1), null)).toEqual({ opener: silent, answers: false, p: 0 });
  // A group where nobody has written yet: the same day, and no question at all.
  expect(openerOf(offers(null, [silent, other]), after(A_DAY, { said: false }), null)).toEqual({ opener: silent, answers: false, p: 1 });
  expect(openerOf(offers(null, [silent, other]), after(7, { said: false }), null)).toEqual({ opener: silent, answers: false, p: 0 });
  expect(openerOf(offers(null, []), after(100), facts())).toBeNull();
});

it("each try nobody took up doubles the day: a group is never spoken into every day", () => {
  for (const [spent, days] of [[1, 2], [2, 4], [3, 8], [5, 32]] as const) {
    for (const said of [true, false]) {
      expect(openerOf(offers(null, [silent, other]), after(days * A_DAY - 1, { spent, said }), null)!.p, `${spent}`).toBe(0);
      expect(openerOf(offers(null, [silent, other]), after(days * A_DAY, { spent, said }), facts())!.p, `${spent}`).toBe(1);
    }
  }
});

it("a request for quiet holds everybody, however long ago and whoever is asked", () => {
  for (const hours of [7, 30, 500]) expect(openerOf(offers(called, [called, silent]), after(hours), facts({ quiet: 1, agent: 1 }))!.p).toBe(0);
  // As sure as the least sure step to an opening.
  expect(openerOf(offers(null, [silent, other]), after(30), facts({ quiet: 0.2, person: 0.4 }))!.p).toBeCloseTo(0.6);
});

it("an Agent that was asked something opens at any hour, once; one that is only named has no claim", () => {
  expect(openerOf(offers(called, [called, silent]), after(7), facts({ agent: 0.9 }))).toEqual({ opener: called, answers: true, p: 0.9 });
  expect(openerOf(offers(called, [called, silent]), after(30), facts({ agent: 0.9 }))).toEqual({ opener: called, answers: true, p: 1 });
  expect(openerOf(offers(called, [called, silent]), after(30), facts({ agent: 0.1 }))).toEqual({ opener: silent, answers: false, p: 1 });
  // It may answer without being one that opens; when nobody asked it anything there is nobody then.
  expect(openerOf(offers(called, []), after(7), facts({ agent: 0.9 }))).toEqual({ opener: called, answers: true, p: 0.9 });
  expect(openerOf(offers(called, []), after(30), facts({ agent: 0.1 }))).toBeNull();
  // It had its turn: whatever comes next answers nothing, and is somebody else's while there is somebody else.
  expect(openerOf(offers(null, [called, silent]), after(7), null)).toEqual({ opener: silent, answers: false, p: 0 });
  expect(openerOf(offers(null, [called, silent]), after(30), facts())).toEqual({ opener: silent, answers: false, p: 1 });
  expect(openerOf(offers(null, [called]), after(30), facts())).toEqual({ opener: called, answers: false, p: 1 });
});

it("a question a person has not answered holds the room for three days, and not for ever", () => {
  const at = (hours: number) => openerOf(offers(null, [silent, other]), after(hours), facts({ person: 1 }))!.p;
  expect(at(A_DAY)).toBe(0);
  expect(at(THREE_DAYS - 1)).toBe(0);
  expect(at(THREE_DAYS)).toBe(1);
});

it("the model is asked only what can change something, and no answer opens nothing", () => {
  expect(factsQuestions(offers(null, [silent, other]), after(7))).toEqual([]);
  expect(factsQuestions(offers(called, [called, silent]), after(7))).toEqual([QUIET_ASKED, PERSON_ASKED, WAITS_FOR]);
  expect(factsQuestions(offers(null, [called, silent]), after(7))).toEqual([]);
  expect(factsQuestions(offers(null, [silent, other]), after(25))).toEqual([QUIET_ASKED, PERSON_ASKED]);
  expect(factsQuestions(offers(null, [called, silent]), after(30))).toEqual([QUIET_ASKED, PERSON_ASKED]);
  expect(factsQuestions(offers(called, []), after(7))).toEqual([QUIET_ASKED, PERSON_ASKED, WAITS_FOR]);
  expect(factsQuestions(offers(null, [silent, other]), after(100, { said: false }))).toEqual([]);
  expect(factsQuestions(offers(null, []), after(100))).toEqual([]);
  expect(openerOf(offers(null, [silent, other]), after(30), null)).toBeNull();
});

it("shows who is here and what was said, and neither cards nor hours", () => {
  expect(factsState(["团子", "豆芽"], ["小周"], [{ name: "团子", agent: true, text: "新炉子到了。" }, { name: "小周", agent: false, text: "真好。" }])).toEqual({
    room: [{ name: "团子", kind: "Agent" }, { name: "豆芽", kind: "Agent" }, { name: "小周", kind: "person" }],
    earlier: [{ who: "团子", kind: "Agent", text: "新炉子到了。" }],
    latest: { who: "小周", kind: "person", text: "真好。" },
  });
});

it("reads only a whole answer to everything that was asked", async () => {
  const all = [QUIET_ASKED, PERSON_ASKED, WAITS_FOR];
  const read = async (said: Record<string, number | Record<string, number>>, questions = all) => readFacts(questions, await scriptedJudge().answer(() => said).ask("", questions));
  const waits = { one_person: 0.1, one_agent: 0.6, everybody: 0.1, no_question: 0.2 };
  expect(await read({ quiet_zh: 0.1, person_en: 0.2, waits })).toEqual({ quiet: 0.1, person: 0.2, agent: 0.6 });
  expect(await read({ quiet_zh: 0.1, person_en: 0.2 }, [QUIET_ASKED, PERSON_ASKED])).toEqual({ quiet: 0.1, person: 0.2, agent: null });
  expect(await read({ quiet_zh: 0.1, person_en: 0.2 })).toBeNull();
  expect(await read({ quiet_zh: 0.1, waits })).toBeNull();
  // Part of a choice is no choice.
  expect(await read({ quiet_zh: 0.1, person_en: 0.2, waits: { one_agent: 1 } })).toBeNull();
  expect(readFacts(all, null)).toBeNull();
});
