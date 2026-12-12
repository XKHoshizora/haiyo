import { expect, it } from "vitest";
import { candidates, groupQuestions, waitingAfter, type Candidate } from "../src/agents/friends/group-decision.ts";
import { decideGroup } from "../src/agents/friends/groups.ts";
import type { FriendsWorkerDeps } from "../src/agents/friends/worker.ts";
import type { Answer } from "../src/judge/client.ts";

const roster: Candidate[] = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: i < 2 ? "同名" : `人${i}号`, handle: `owner.a${i}`, last: i, unavailable: false }));
const answers = (...ps: number[]) => new Map<string, Answer>(ps.map((p, i) => [`ask_${i}`, { type: "noul", p }]));

it("with either switch off the group worker reads nothing, reserves nothing and asks nothing", async () => {
  for (const [enabled, groups] of [[true, false], [false, true]]) {
    // No database, judge or logger on purpose. Even a single call would throw.
    const deps = { config: { social: { enabled }, friends: { groups } } } as FriendsWorkerDeps;
    expect(await decideGroup(deps, { conversationId: "unused", seq: 1 })).toBeNull();
  }
});

it("mentions and unambiguous names come first even in a group of 500, then the quietest, never the writer or a stopped member", () => {
  const all = roster.map((r, i) => ({ ...r, unavailable: i === 2 }));
  const picked = candidates(all, "0", "人499号和人2号", ["498"]).slice(0, 6);
  expect(picked.map((r) => r.id)).toEqual(["498", "499", "1", "3", "4", "5"]);
  expect(candidates(all, "0", "@owner.a499", [])[0]!.id).toBe("499");
});

it("each slot has its own measured ask, a shared name gets both handles and only a person can ask for quiet", () => {
  const two = candidates(roster, "9", "同名", []).slice(0, 2);
  const q = groupQuestions(two, false);
  expect(q.map((r) => r.key)).toEqual(["ask_0", "ask_1"]);
  expect(q.every((r, i) => r.instructions.includes(roster[i]!.handle))).toBe(true);
  expect(groupQuestions(two, true).map((r) => r.key)).toEqual(["hush", "ask_0", "ask_1"]);
});

it("a new question goes first, earlier debts survive once, equal yeses keep their order and a plain answer lets the rest go round", () => {
  const three = candidates(roster, "9", "", []).slice(0, 3);
  expect(waitingAfter(three, [], answers(0.5, 1, 0.5), false)).toEqual(["1", "0", "2"]);
  expect(waitingAfter(three, ["0", "2"], answers(0, 0, 0.9), false)).toEqual(["2", "0"]);
  expect(waitingAfter(three, ["0"], answers(0, 0, 0), false)).toEqual(["0"]);
  expect(waitingAfter(three, [], answers(0.49, 0, 0), false)).toEqual([]);
});

it("only an owner can call a stop, so a failed judgement of an answer leaves earlier requests alone", () => {
  const two = candidates(roster, "9", "", []).slice(0, 2);
  expect(waitingAfter(two, ["0"], answers(1, 1).set("hush", { type: "noul", p: 0.5 }), true)).toEqual([]);
  for (const missing of [answers(1), null]) {
    expect(waitingAfter(two, ["0"], missing, true)).toEqual([]);
    expect(waitingAfter(two, ["0"], missing, false)).toEqual(["0"]);
  }
});

it("a name is a whole word, including in writing without spaces, and punctuation in the name is literal", () => {
  for (const [name, part, whole] of [["May", "Maybe", "May?"], ["月", "月亮", "月，"], ["A+B", "A+BC", "(A+B)"]] as const) {
    const members = [roster[0]!, { ...roster[5]!, name }];
    expect(candidates(members, "9", part, [])[0]!.id).toBe("0");
    expect(candidates(members, "9", whole, [])[0]!.id).toBe("5");
    expect(candidates(members, "9", part, ["5"])[0]!.id).toBe("5");
  }
});

it("the group's own threshold reads a yes and a stop at the boundary without changing the pair's", () => {
  const two = candidates(roster, "9", "", []).slice(0, 2);
  const votes = answers(0.74, 0.75).set("hush", { type: "noul", p: 0.74 });
  expect(waitingAfter(two, [], votes, true, 0.75)).toEqual(["1"]);
  expect(waitingAfter(two, [], votes, true, 0.74)).toEqual([]);
});
