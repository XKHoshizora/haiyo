import { expect, it } from "vitest";
import { candidates, groupQuestions, groupState, decideLine, type Candidate } from "../src/agents/friends/group-decision.ts";
import { decideGroup } from "../src/agents/friends/groups.ts";
import type { FriendsWorkerDeps } from "../src/agents/friends/worker.ts";
import type { Answer } from "../src/judge/client.ts";

const roster: Candidate[] = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: i < 2 ? "同名" : `人${i}号`, handle: `owner.a${i}`, last: i, unavailable: false, proactive: true }));
const settings = { groupAt: 0.5, groupAddressedAt: 0.5, groupAddsAt: 0.85, groupClosingAt: 0.5, groupTalk: "observe" as const };
const votes = (ps: Record<string, number>) => new Map<string, Answer>(Object.entries(ps).map(([k, p]) => [k, { type: "noul", p }]));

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

it("the judge sees the measured room shape and each namesake has a distinct label", () => {
  const two = candidates(roster, "9", "", []).slice(0, 2);
  const requests = groupQuestions(two, true, "off");
  expect(requests.length).toBe(2);
  expect(requests.every((r, i) => r.x === two[i]!.label)).toBe(true);
  const q = requests.flatMap((r) => r.questions);
  expect(q.map((r) => r.key)).toEqual(["hush", "addressed_0", "adds_0", "closing", "addressed_1", "adds_1"]);
  expect(two.every((m, i) => requests[i]!.questions.filter((q) => q.key.endsWith(`_${i}`)).every((r) => r.instructions.includes(m.handle)))).toBe(true);
  const room = two.map((m) => ({ name: m.label, owner: "a", persona: "b" }));
  const latest = { name: "c", agent: false, text: "d" };
  const state = groupState(room, ["a"], { earlier: [{ ...latest, agent: true }], latest }, two[0]!.label);
  expect(Object.keys(state)).toEqual(["room", "watching_people", "earlier", "latest", "x"]);
  expect(Object.keys(state.room[0]!)).toEqual(["name", "kind", "owner", "persona"]);
  expect(Object.keys(state.latest)).toEqual(["who", "kind", "text"]);
  expect(state.x === two[0]!.label && state.earlier[0]!.kind === "Agent" && state.latest.kind === "person").toBe(true);
});

it("only a resolved call reaches a quiet Agent and neither a call nor a name brings back the writer", () => {
  const quiet = roster.slice(0, 3).map((m) => ({ ...m, proactive: false }));
  // A person who writes to the room has asked: quiet Agents can be the ones addressed, and the writer still cannot.
  expect(candidates(quiet, "9", "", [], true).map((m) => m.id)).toEqual(["0", "1", "2"]);
  expect(candidates(quiet, "0", "", [], true).map((m) => m.id)).toEqual(["1", "2"]);
  expect(candidates(quiet, "9", "", [])).toHaveLength(0);
  expect(candidates(quiet, "0", quiet[2]!.name, ["0"])).toHaveLength(0);
  const called = candidates(quiet, "0", "", ["1"]);
  expect(groupQuestions(called, true, "on")[0]!.questions.map((q) => q.key)).toEqual(["hush", "closing"]);
  expect(decideLine(called, votes({ hush: 0, closing: 1 }), true, settings).picks).toEqual([{ id: "1", why: "called" }]);
  expect(decideLine(called, votes({ closing: 1 }), false, settings).picks).toEqual([{ id: "1", why: "called" }]);
  expect(decideLine(called, votes({ hush: 0.5, closing: 0 }), true, settings).picks).toEqual([]);
});

it("only a person can close with an address that starts another turn and an addition always needs an open line", () => {
  const one = candidates(roster, "9", "", []).slice(0, 1);
  for (const [addressed, adds, closing, why] of [
    [0.5, 1, 0.5, "addressed"], [0.49, 0.85, 0.49, "adds"], [0, 0.849, 0, null], [0, 1, 0.5, null],
  ] as const) {
    const ballot = votes({ hush: 0, addressed_0: addressed, adds_0: adds, closing });
    for (const groupTalk of ["off", "observe", "on"] as const) {
      const config = { ...settings, groupTalk };
      expect(decideLine(one, ballot, true, config).picks).toEqual(why ? [{ id: "0", why }] : []);
      const agent = decideLine(one, ballot, false, config);
      expect(agent.picks).toEqual(closing < 0.5 && why && (why === "addressed" || groupTalk === "on") ? [{ id: "0", why }] : []);
      expect(agent.observed).toEqual(groupTalk === "observe" ? { candidates: 1, would_speak: Number(why === "adds"), closing: closing >= 0.5 } : undefined);
      expect(groupQuestions(one, false, groupTalk)[0]!.questions.map((q) => q.key)).toEqual(groupTalk === "off" ? ["addressed_0", "closing"] : ["addressed_0", "adds_0", "closing"]);
    }
  }
});

// The judge can omit a single key even on a successful call. Leave out the addition of the Agent
// addressed, and then an answer about a different Agent. Neither can undo a call or an address.
it("a missing answer costs only the place that depends on it in every mode", () => {
  const options = candidates(roster, "", "", [roster[0]!.id]).slice(0, 3);
  const called = { id: options[0]!.id, why: "called" };
  const addressed = { id: options[1]!.id, why: "addressed" };
  const adds = { id: options[2]!.id, why: "adds" };
  for (const groupTalk of ["off", "observe", "on"] as const) {
    const config = { ...settings, groupTalk };
    for (const person of [true, false]) {
      const pick = (ps: Record<string, number>) => decideLine(options, votes({ ...(person ? { hush: 0 } : {}), ...ps }), person, config).picks;
      expect(pick({ closing: 0, addressed_1: 1, addressed_2: 0 })).toEqual([called, addressed]);
      expect(pick({ closing: 0, addressed_1: 1, adds_1: 0 })).toEqual([called, addressed]);
      expect(pick({ addressed_1: 1, adds_2: 1 })).toEqual([called, addressed]);
      expect(pick({ closing: 0, adds_2: 1 })).toEqual(person || groupTalk === "on" ? [called, adds] : [called]);
      expect(pick({ closing: 1, addressed_1: 1 })).toEqual(person ? [called, addressed] : [called]);
    }
    expect(decideLine(options, votes({ hush: 1, addressed_1: 1 }), true, config).picks).toEqual([]);
  }
});

it("the stronger yes wins and observation alone cannot move anyone ahead of another speaker", () => {
  const three = candidates(roster, "9", "", []).slice(0, 3);
  const ballot = votes({ hush: 0, closing: 0, addressed_0: 0.6, addressed_1: 0.75, addressed_2: 0.75, adds_0: 0.9, adds_1: 0, adds_2: 0 });
  expect(decideLine(three, ballot, true, settings).picks.map((m) => m.id)).toEqual(["0", "1", "2"]);
  expect(decideLine(three, ballot, false, settings).picks.map((m) => m.id)).toEqual(["1", "2", "0"]);
  expect(decideLine(three, ballot, true, { ...settings, groupAddressedAt: 0.75, groupAddsAt: 0.91 }).picks.map((m) => m.id)).toEqual(["1", "2"]);
  for (const partial of [null, votes({ addressed_0: 1 }), votes({ hush: 1 })]) {
    expect(decideLine(three, partial, true, settings).picks).toEqual([]);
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
