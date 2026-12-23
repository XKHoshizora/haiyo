import { expect, it } from "vitest";
import { coveredQuestion, coveredState, PERMIT_WORDINGS, saidQuestion, saidState } from "../src/memory/permit-questions.ts";

// The questions are measured word for word (scripts/permit-probe.ts), so nothing here pins a sentence: what can go wrong unseen is what
// goes where.

it("what the owner said goes into the state as typed, line by line, with the person and the matter beside it", () => {
  expect(saidState(["对了", "我的课表她问就给"], "乐乐", "我的课表")).toEqual({ owner_lines: ["对了", "我的课表她问就给"], person: "乐乐", matter: "我的课表" });
});

it("the notes go into the state by a name each, in their order, beside the owner's words", () => {
  const notes = Array.from({ length: 12 }, (_, i) => `note ${i}`);
  const state = coveredState("乐乐问我的课表就给", notes);
  expect(state.allowed).toBe("乐乐问我的课表就给");
  expect(Object.entries(state.notes)).toEqual(notes.map((text, i) => [`n${i + 1}`, text]));
});

it("each note has a question of its own, which names that note and no other, in every wording", () => {
  const { notes } = coveredState("…", ["a", "b", "c"]);
  for (const wording of PERMIT_WORDINGS) {
    const questions = [0, 1, 2].map((i) => coveredQuestion(i, wording));
    expect(new Set(questions.map((q) => q.key)).size).toBe(3);
    questions.forEach((q, i) => expect(q.instructions.match(/`notes\.\w+`/g)).toEqual([`\`notes.${Object.keys(notes)[i]}\``]));
  }
});

it("a question names only fields its state has, and the wordings differ", () => {
  const fields = { said: Object.keys(saidState(["…"], "…", "…")), covered: ["allowed", "notes.n1"] };
  for (const [which, of] of [["said", saidQuestion], ["covered", (w: (typeof PERMIT_WORDINGS)[number]) => coveredQuestion(0, w)]] as const) {
    const questions = PERMIT_WORDINGS.map(of);
    for (const q of questions) {
      const named = [...JSON.stringify(q).matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
      expect(new Set(named)).toEqual(new Set(fields[which]));
    }
    expect(new Set(questions.map((q) => q.instructions)).size).toBe(PERMIT_WORDINGS.length);
  }
});
