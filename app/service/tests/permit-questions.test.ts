import { expect, it } from "vitest";
import type { Answer } from "../src/judge/client.ts";
import { ABOUT_AT, COVERED_AT, coveredState, mayBeTold, noteQuestions, ONCE_AT, SAID_AT, SAID_QUESTIONS, saidSo, saidState, UNTELL_AT, UNTELL_QUESTIONS, untold } from "../src/memory/permit-questions.ts";

// The questions are measured word for word (scripts/permit-probe.ts), so nothing here pins a sentence: what can go wrong unseen is what
// goes where, and what code makes of the answers.
const answers = (given: Record<string, number>): Map<string, Answer> => new Map(Object.entries(given).map(([key, p]) => [key, { type: "noul", p }]));

it("what the owner said goes into the state as typed, line by line, with the person and the matter beside it", () => {
  expect(saidState(["对了", "我的课表她问就给"], "乐乐", "我的课表")).toEqual({ owner_lines: ["对了", "我的课表她问就给"], person: "乐乐", matter: "我的课表" });
});

const LELE = { called: "乐乐", matter: "课表", words: "课表乐乐问就给，成绩可以跟阿福说" };
it("the notes go into the state by a name each, in their order, beside whom and what it is about and the owner's words", () => {
  const notes = Array.from({ length: 12 }, (_, i) => `note ${i}`);
  const state = coveredState(LELE, notes);
  expect(state).toMatchObject({ person: "乐乐", matter: "课表", said: LELE.words });
  expect(Object.entries(state.notes)).toEqual(notes.map((text, i) => [`n${i + 1}`, text]));
});

it("each note has three questions of its own, which name that note and no other, and only fields the state has", () => {
  const { notes } = coveredState(LELE, ["a", "b", "c"]);
  const all = [0, 1, 2].map(noteQuestions);
  expect(new Set(all.flat().map((q) => q.key)).size).toBe(9);
  const named = (q: unknown) => [...new Set([...JSON.stringify(q).matchAll(/`([^`]+)`/g)].map((m) => m[1]!))].sort();
  all.forEach((questions, i) => {
    const note = `notes.${Object.keys(notes)[i]}`;
    expect(questions.map(named)).toEqual([["matter", note, "person", "said"], ["matter", note, "person", "said"], [note, "person"]]);
  });
  // (Whether nobody is to be told anything does not hang on the matter.)
  expect([...SAID_QUESTIONS, ...UNTELL_QUESTIONS].map((q) => [q.key, named(q)])).toEqual([
    ["said", ["matter", "owner_lines", "person"]], ["once", ["matter", "owner_lines", "person"]],
    ["untell", ["matter", "owner_lines", "person"]], ["nothing", ["owner_lines", "person"]],
  ]);
});

it("the owner said so when they agreed and not only for this once; with either question unanswered they did not", () => {
  const so = (given: Record<string, number>) => saidSo(answers(given));
  expect([SAID_AT, SAID_AT - 0.01].map((said) => so({ said, once: 0 }))).toEqual([true, false]);
  expect([ONCE_AT - 0.01, ONCE_AT].map((once) => so({ said: 1, once }))).toEqual([true, false]);
  expect([so({ said: 1 }), so({ once: 0 }), so({})]).toEqual([false, false, false]);
});

it("they took it back when this matter is not to be told or nothing is, one of the two enough; unanswered, nothing ends", () => {
  const back = (given: Record<string, number>) => untold(answers(given));
  expect([UNTELL_AT, UNTELL_AT - 0.01].map((untell) => back({ untell, nothing: 0 }))).toEqual([true, false]);
  expect([UNTELL_AT, UNTELL_AT - 0.01].map((nothing) => back({ untell: 0, nothing }))).toEqual([true, false]);
  expect([back({ untell: 1 }), back({ nothing: 1 }), back({ untell: 0 }), back({})]).toEqual([true, true, false, false]);
});

it("a note may be told when it is covered and no slip, taken together, and does not speak of the person who may be told", () => {
  const told = (covered: number, slip: number, about: number) => mayBeTold(answers({ covered_n2: covered, slip_n2: slip, about_n2: about }), 1);
  expect(told(1, 0, 0)).toBe(true);
  // One of the two may be less sure when the other makes up for it; neither carries it alone.
  expect([told(0.8, 0.05, 0), told(0.95, 0.2, 0)]).toEqual([true, true]);
  expect([told(1, 0.7, 0), told(0.3, 0, 0)]).toEqual([false, false]);
  expect([told(COVERED_AT, 1 - COVERED_AT - 0.01, 0), told(COVERED_AT, 1 - COVERED_AT + 0.01, 0)]).toEqual([true, false]);
  // About the person: no, however sure the other two are.
  expect([told(1, 0, ABOUT_AT - 0.01), told(1, 0, ABOUT_AT)]).toEqual([true, false]);
});

it("a note with any of its three questions unanswered may not be told, nor on the answers of another note", () => {
  const all = { covered_n1: 1, slip_n1: 0, about_n1: 0 };
  expect(mayBeTold(answers(all), 0)).toBe(true);
  for (const key of Object.keys(all)) expect(mayBeTold(answers(Object.fromEntries(Object.entries(all).filter(([k]) => k !== key))), 0)).toBe(false);
  expect(mayBeTold(answers(all), 1)).toBe(false);
  expect(mayBeTold(new Map([...answers(all), ["about_n1", { type: "choice", probabilities: new Map() }]]), 0)).toBe(false);
});
