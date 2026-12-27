import { expect, it } from "vitest";
import { candidates, DISCUSSION, groupQuestions, groupState, decideLine, nothingToAdd, whomItCalls, type Candidate } from "../src/agents/friends/group-decision.ts";
import { sayWhich } from "../src/agents/names.ts";
import { sameNamed } from "../src/agents/runtime/prompt.ts";
import { answeredBy, decideGroup, placesAfter, placesToCheck, type GroupCause } from "../src/agents/friends/groups.ts";
import type { FriendsWorkerDeps } from "../src/agents/friends/worker.ts";
import type { Answer } from "../src/judge/client.ts";

const roster: Candidate[] = Array.from({ length: 500 }, (_, i) => ({ id: String(i), name: i < 2 ? "同名" : `人${i}号`, handle: `owner.a${i}`, last: i, unavailable: false, proactive: true }));
const settings = { groupAt: 0.5, groupAddressedAt: 0.5, groupAddsAt: 0.85, groupClosingAt: 0.5, groupTalk: "observe" as const, groupRoomAt: null as number | null, groupEachAt: null as number | null };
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
  const requests = groupQuestions(two, true, { groupTalk: "off", groupRoomAt: null, groupEachAt: null });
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

it("a mention of one of two Agents of one name says which, by the stored mention and never by the words", () => {
  const shared = sameNamed(roster);
  const at = (text: string, ...ids: string[]) => {
    let from = 0;
    return sayWhich(text, ids.map((id) => {
      const name = `@${roster[Number(id)]!.name}`, start = text.indexOf(name, from);
      from = start + name.length;
      return { id, start, length: name.length };
    }), shared);
  };
  // No space after the name is needed, and a name in the words that nobody picked stays as it is.
  expect(at("@同名你想几点出门？ @同名", "1")).toBe("@同名（@owner.a1）你想几点出门？ @同名");
  expect(at("@同名 @同名 @人5号 几点出门？", "0", "1", "5")).toBe("@同名（@owner.a0） @同名（@owner.a1） @人5号 几点出门？");
  expect(sayWhich("@同名 几点出门？", null, shared)).toBe("@同名 几点出门？");
  // Typed as its full handle, it says which by itself.
  expect(sayWhich("@Owner.a1 几点出门？", [{ id: "1", start: 0, length: 9 }], shared)).toBe("@Owner.a1 几点出门？");
});

it("only a resolved call reaches a quiet Agent and neither a call nor a name brings back the writer", () => {
  const quiet = roster.slice(0, 3).map((m) => ({ ...m, proactive: false }));
  // A person who writes to the room has asked: quiet Agents can be the ones addressed, and the writer still cannot.
  expect(candidates(quiet, "9", "", [], true).map((m) => m.id)).toEqual(["0", "1", "2"]);
  expect(candidates(quiet, "0", "", [], true).map((m) => m.id)).toEqual(["1", "2"]);
  expect(candidates(quiet, "9", "", [])).toHaveLength(0);
  expect(candidates(quiet, "0", quiet[2]!.name, ["0"])).toHaveLength(0);
  const called = candidates(quiet, "0", "", ["1"]);
  expect(groupQuestions(called, true, { groupTalk: "on", groupRoomAt: 0.5, groupEachAt: 0.5 })[0]!.questions.map((q) => q.key)).toEqual(["hush", "closing"]);
  expect(decideLine(called, votes({ hush: 0, closing: 1 }), true, settings).picks).toEqual([{ id: "1", why: "called" }]);
  expect(decideLine(called, votes({ closing: 1 }), false, settings).picks).toEqual([{ id: "1", why: "called" }]);
  expect(decideLine(called, votes({ hush: 0.5, closing: 0 }), true, settings).picks).toEqual([]);
});

// 2026-12-23: the judgement model's account was out of money, and nobody a person called in a group of Agents answered, for hours.
it("whom a person called answers though nobody can say whether the line asked for quiet; nobody else does", () => {
  const some = candidates(roster, "9", "", [roster[1]!.id]).slice(0, 3);
  for (const unknown of [null, votes({}), votes({ closing: 0, room: 1, each: 1, "addressed_0": 1, "addressed_1": 1, "addressed_2": 1, "adds_2": 1 })]) {
    expect(decideLine(some, unknown, true, { ...settings, groupRoomAt: 0.5, groupEachAt: 0.5 }).picks.map((p) => [p.id, p.why])).toEqual([[roster[1]!.id, "called"]]);
  }
  const open = candidates(roster, "9", "", []).slice(0, 3);
  expect(decideLine(open, votes({ closing: 0, room: 1 }), true, { ...settings, groupRoomAt: 0.5 }).picks).toEqual([]);
  // Called by name, without an @: heard as a call only while nobody can say more about the line.
  expect(decideLine(open, null, true, settings, [open[2]!.id]).picks).toEqual([{ id: open[2]!.id, why: "called" }]);
  expect(decideLine(open, votes({ hush: 0, closing: 0 }), true, settings, [open[2]!.id]).picks).toEqual([]);
  expect(decideLine(open, votes({ hush: 1 }), true, settings, [open[2]!.id]).picks).toEqual([]);
});

it("a closing line starts no turn by address for a person or an Agent and an addition always needs an open line", () => {
  const one = candidates(roster, "9", "", []).slice(0, 1);
  for (const [addressed, adds, closing, why] of [
    [0.5, 1, 0.5, null], [0.5, 0, 0.49, "addressed"], [0.49, 0.85, 0.49, "adds"], [0, 0.849, 0, null], [0, 1, 0.5, null],
  ] as const) {
    const ballot = votes({ hush: 0, addressed_0: addressed, adds_0: adds, closing });
    for (const groupTalk of ["off", "observe", "on"] as const) {
      const config = { ...settings, groupTalk };
      expect(decideLine(one, ballot, true, config).picks).toEqual(why ? [{ id: "0", why, ...(why === "addressed" ? { named: true } : {}) }] : []);
      const agent = decideLine(one, ballot, false, config);
      expect(agent.picks).toEqual(closing < 0.5 && why && (why === "addressed" || groupTalk === "on") ? [{ id: "0", why }] : []);
      expect(agent.observed).toEqual(groupTalk === "observe" ? { candidates: 1, would_speak: Number(why === "adds"), closing: closing >= 0.5 } : undefined);
      expect(groupQuestions(one, false, { groupTalk, groupRoomAt: 0.5, groupEachAt: 0.5 })[0]!.questions.map((q) => q.key)).toEqual(groupTalk === "off" ? ["addressed_0", "closing"] : ["addressed_0", "adds_0", "closing"]);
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
      expect(pick({ closing: 1, addressed_1: 1 })).toEqual([called]);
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

it("whom a line calls: the picked mentions, without any the full handles, without those the names in its words; never its own writer", () => {
  const here = roster.slice(0, 6).map((m) => ({ ...m, unavailable: m.id === "2" }));
  const calls = (text: string, mentions: string[] = [], writer = "person") => whomItCalls(here, writer, text, mentions);
  expect(calls("@人2号 人3号上次推荐的那家店怎么样？", ["2"])).toEqual(["2"]);
  expect(calls("@OWNER.a2 人3号上次推荐的那家店怎么样？")).toEqual(["2"]);
  // Whoever is stopped is called all the same, and two names call two.
  expect(calls("人2号，你觉得选哪个？")).toEqual(["2"]);
  expect(calls("人2号，人3号上次推荐的那家店怎么样？")).toEqual(["2", "3"]);
  expect(calls("大家觉得选哪个？")).toEqual([]);
  // Somebody picked who is no Agent here is called too: nobody else is.
  expect(calls("@小李 人3号上次推荐的那家店怎么样？", ["li"])).toEqual(["li"]);
  // A name two of them share says neither which nor, from one of the two, that it means the other.
  expect(calls("同名，你觉得呢？")).toEqual(["0", "1"]);
  expect(calls("我是同名。", [], "0")).toEqual(["0", "1"]);
  expect(calls("我是人3号，@owner.a3，人4号你呢？", [], "3")).toEqual(["4"]);
});

// Seen on the live site, 2026-12-23: a question to the room, each Agent of four half addressed by it, and nobody answered.
it("a person's line that any of them may take up is taken by the one Agent it suits best, and by nobody when it asks for nothing", () => {
  const four = candidates(roster.slice(2, 6), "person", "", [], true);
  const seen = { hush: 0.01, closing: 0.02, addressed_0: 0.58, adds_0: 0.49, addressed_1: 0.75, adds_1: 0.7, addressed_2: 0.7, adds_2: 0.57, addressed_3: 0.64, adds_3: 0.79 };
  const rules: typeof settings = { ...settings, groupAddressedAt: 0.8, groupRoomAt: 0.5 };
  const picks = (more: Record<string, number>, over: Partial<typeof rules> = {}, person = true) => decideLine(four, votes({ ...seen, ...more }), person, { ...rules, ...over }).picks.map((m) => [m.id, m.why]);
  // Said to it and something to say count alike: 1.45 for the second, 1.43 for the last.
  expect(picks({ room: 0.5 })).toEqual([[four[1]!.id, "addressed"]]);
  expect(picks({ room: 0.9, adds_3: 0.84 })).toEqual([[four[3]!.id, "addressed"]]);
  // A remark, a stop, the end of an exchange, an Agent's line, or the question not asked: as before.
  for (const quiet of [picks({ room: 0.49 }), picks({}), picks({ room: 1, hush: 0.5 }), picks({ room: 1, closing: 0.5 }), picks({ room: 1 }, { groupRoomAt: null }), picks({ room: 1 }, {}, false)]) expect(quiet).toEqual([]);
  // Whoever is addressed or has enough to add answers already, and everybody where everybody is asked.
  expect(picks({ room: 1, addressed_2: 0.8 })).toEqual([[four[2]!.id, "addressed"]]);
  // Its answer to the question, not something said on top of it.
  expect(picks({ room: 1, adds_0: 0.85 })).toEqual([[four[0]!.id, "addressed"]]);
  expect(picks({ room: 1, addressed_0: 0.95, addressed_1: 0.95, addressed_2: 0.95, addressed_3: 0.95 })).toHaveLength(4);
  // Nothing is known of anybody but that the room was asked: whoever comes first in the ordinary order.
  expect(decideLine(four, votes({ hush: 0, room: 1 }), true, rules).picks.map((m) => m.id)).toEqual([four[0]!.id]);
});

// 主动参与 is off for a new Agent. It volunteers nothing, but a question to the room is put to it like to anybody there.
it("Agents that take no part by themselves leave no question to the room unanswered, and do not answer a remark they could add to", () => {
  const quiet = candidates(roster.slice(2, 4).map((m) => ({ ...m, proactive: false })), "person", "", [], true);
  const ballot = { hush: 0, closing: 0, addressed_0: 0.3, adds_0: 0.9, addressed_1: 0.4, adds_1: 0.95 };
  const rules = { ...settings, groupRoomAt: 0.5 };
  expect(decideLine(quiet, votes({ ...ballot, room: 0 }), true, rules).picks).toEqual([]);
  expect(decideLine(quiet, votes({ ...ballot, room: 1 }), true, rules).picks).toEqual([{ id: quiet[1]!.id, why: "addressed" }]);
});

it("the question about the room is asked of a person's line once, only when its threshold is set and nobody is called", () => {
  const two = candidates(roster, "9", "", [], true).slice(0, 2);
  const keys = (person: boolean, groupRoomAt: number | null) => groupQuestions(two, person, { groupTalk: "on", groupRoomAt, groupEachAt: null }).flatMap((r) => r.questions.map((q) => q.key));
  expect(keys(true, 0.5)).toEqual(["hush", "addressed_0", "adds_0", "closing", "room", "addressed_1", "adds_1"]);
  expect(keys(true, null)).not.toContain("room");
  expect(keys(false, 0.5)).not.toContain("room");
});

// 「每人说一个」 to six on the whole-conversation bench, 2026-12-23: three gave their places up at 0.81 to 0.84, beside others kept at 0.85.
it("a person's line that asks each for an answer of their own makes every place of those it is said to a lasting one, and no volunteer's", () => {
  const options = candidates(roster, "person", "", ["2"], true).slice(0, 4);
  expect(options[0]!.id).toBe("2");
  const said = { hush: 0, closing: 0, addressed_1: 0.95, addressed_2: 0.8, addressed_3: 0.3, adds_3: 0.9 };
  const rules: typeof settings = { ...settings, groupAddressedAt: 0.8, groupEachAt: 0.5 };
  const picks = (more: Record<string, number>, over: Partial<typeof rules> = {}, person = true) => decideLine(options, votes({ ...said, ...more }), person, { ...rules, ...over }).picks;
  const [called, first, second, volunteer] = [{ id: "2", why: "called" }, { id: options[1]!.id, why: "addressed" }, { id: options[2]!.id, why: "addressed" }, { id: options[3]!.id, why: "adds" }];
  expect(picks({ each: 0.5 })).toEqual([{ ...called, each: true }, { ...first, each: true }, volunteer, { ...second, each: true }]);
  // One answer is wanted, nobody could say, the question is not asked, or an Agent wrote the line: who speaks is the same, and the places as before.
  for (const plain of [picks({ each: 0.49 }), picks({}), picks({}, { groupEachAt: 0 }), picks({ each: 1 }, { groupEachAt: null })]) expect(plain).toEqual([called, first, volunteer, second]);
  expect(picks({ each: 1 }, {}, false)).toEqual([called, first, second]);
  // 「One each, please」 is said to everybody at 0.73 to 0.81: found at this question's number, and only where one from each is asked for.
  expect(picks({ each: 1, addressed_2: 0.5, adds_3: 0 })).toEqual([{ ...called, each: true }, { ...first, each: true }, { ...second, each: true }]);
  expect(picks({ each: 0.49, addressed_2: 0.79, adds_3: 0 })).toEqual([called, first]);
  // At a number of zero too, an Agent nobody could say anything about is not among them.
  const { addressed_2: _, ...unknown } = said;
  expect(decideLine(options, votes({ ...unknown, each: 1, adds_3: 0 }), true, { ...rules, groupEachAt: 0 }).picks.map((m) => m.id)).not.toContain(options[2]!.id);
  // Asked of two of them, the others stay out of it, and a stop is a stop.
  expect(picks({ each: 1, addressed_2: 0.49, adds_3: 0 })).toEqual([{ ...called, each: true }, { ...first, each: true }]);
  expect(picks({ each: 1, hush: 0.5 })).toEqual([]);
});

it("whether each is asked goes with the questions about a person's line, once, and not when the one there is called anyway", () => {
  const two = candidates(roster, "9", "", ["3"], true).slice(0, 2);
  const keys = (options: typeof two, person: boolean, groupEachAt: number | null) => groupQuestions(options, person, { groupTalk: "on", groupRoomAt: 0.5, groupEachAt }, null).map((r) => r.questions.map((q) => q.key));
  // Beside a call too: 「@A 你们都说说」 has others to keep.
  expect(keys(two, true, 0.5)).toEqual([["hush", "addressed_1", "adds_1", "closing", "each"]]);
  expect(keys(two.map((m) => ({ ...m, mentioned: false })), true, 0.5)).toEqual([["hush", "addressed_0", "adds_0", "closing", "room", "each"], ["addressed_1", "adds_1"]]);
  // With both called it still tells them whether one voice is enough (said-before.ts `yourTurn`).
  expect(keys(two.map((m) => ({ ...m, mentioned: true })), true, 0.5)).toEqual([["hush", "closing", "each"]]);
  expect(keys(two.slice(0, 1), true, 0.5)).toEqual([["hush", "closing"]]);
  for (const none of [keys(two, true, null), keys(two, false, 0.5)]) expect(none.flat()).not.toContain("each");
});

it("a place each was asked for is not asked about again whatever other Agents say, and is still owed to the person", () => {
  const each: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5], each: true };
  const plain: GroupCause = { seq: 5, writer: "person", why: "adds", asked: [5] };
  const made = placesAfter({ seq: 5, person: true, picks: [{ id: "b", why: "addressed", each: true }, { id: "c", why: "adds" }], wrote: null }, { waiting: [], causes: null }, new Set());
  expect(made).toEqual({ waiting: ["b", "c"], causes: { b: each, c: plain }, dropped: 0 });
  const options = [{ id: "b", label: "B" }, { id: "c", label: "C" }];
  const line = { seq: 9, person: false, options, answers: votes({ addressed_0: 0, addressed_1: 0 }), wrote: { ...each } };
  const checked = (waiting: string[], picks: Array<{ id: string; why: "addressed" | "adds" }> = []) => placesToCheck({ ...line, picks }, { waiting, causes: { b: each, c: plain } }).map((c) => c.agent);
  // Those behind it wait to hear what it says, as behind any place that stands.
  expect(checked(["b", "c"])).toEqual([]);
  expect(checked(["c", "b"])).toEqual(["c"]);
  expect(checked(["b", "c"], [{ id: "b", why: "adds" }])).toEqual([]);
  // Asked by another Agent it goes next, still for the person and still to stay.
  const after = placesAfter({ ...line, picks: [{ id: "b", why: "addressed" }] }, { waiting: ["c", "b"], causes: { b: each, c: plain } }, new Set());
  expect(after).toMatchObject({ waiting: ["b", "c"], causes: { b: each } });
});

it("while somebody still owes the person one of their own, an addition gets no place; asked by name one does, and afterwards it does again", () => {
  const each: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5], each: true };
  const line = (why: "adds" | "addressed") => ({ seq: 9, person: false, picks: [{ id: "a", why }], wrote: each });
  const owing = { waiting: ["c"], causes: { c: each } };
  expect(placesAfter(line("adds"), owing, new Set())).toEqual({ waiting: ["c"], causes: {}, dropped: 0 });
  expect(placesAfter(line("addressed"), owing, new Set()).waiting).toEqual(["a", "c"]);
  expect(placesAfter(line("adds"), { waiting: ["c"], causes: { c: { ...each, each: undefined } } }, new Set()).waiting).toEqual(["a", "c"]);
  expect(placesAfter(line("adds"), { waiting: [], causes: {} }, new Set()).waiting).toEqual(["a"]);
});

it("a line reaches six of a big group, but every one that was called, and everybody where it asks for one from each", () => {
  const options = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, label: `M${i}`, mentioned: false, proactive: true }));
  const said = (each: number, called = 0) => decideLine(options.map((o, i) => ({ ...o, mentioned: i < called })),
    votes({ hush: 0, closing: 0, room: 0, each, ...Object.fromEntries(options.flatMap((_, i) => [[`addressed_${i}`, 0.9 + i / 100], [`adds_${i}`, 0]])) }), true, { ...settings, groupEachAt: 0.6 }).picks;
  expect(said(0).map((m) => m.id)).toEqual(["m8", "m7", "m6", "m5", "m4", "m3"]);
  expect(said(1)).toHaveLength(9);
  expect(said(0, 8).filter((m) => m.why === "called")).toHaveLength(8);
});

// 「你们讨论一下」 is no question that one answer settles, and nobody is missing where one stays silent either.
it("a person's line that asks them to talk it over makes a place in the discussion for each of those it is said to, and where that is not asked for nothing changes", () => {
  const options = candidates(roster, "person", "", [], true).slice(0, 4);
  const [a, b, c, volunteer] = options.map((m) => m.id);
  const said = { hush: 0, closing: 0, each: 0, addressed_0: 0.96, addressed_1: 0.7, addressed_2: 0.65, addressed_3: 0.3, adds_3: 0.99 };
  const rules: typeof settings = { ...settings, groupAddressedAt: 0.95, groupAddsAt: 0.97, groupEachAt: 0.6 };
  const picks = (more: Record<string, number>, at: number | null = 0.5, person = true, over: Partial<typeof rules> = {}, called: string[] = []) =>
    decideLine(options, votes({ ...said, ...more }), person, { ...rules, ...over }, called, at).picks;
  const place = (id: string | undefined) => ({ id, why: "addressed", discuss: true });
  // Said to whoever the number of `each` finds: no remark either. Who only had something to add does not open it for them.
  expect(picks({ discuss: 0.5 })).toEqual([place(a), place(b), place(c)]);
  // Not asked for, nobody could say, the question is not asked, an Agent's line, or `each` switched off: as before.
  const before = [{ id: volunteer, why: "adds" }, { id: a, why: "addressed", named: true }];
  for (const plain of [picks({ discuss: 0.49 }), picks({}), picks({ discuss: 1 }, null), picks({ discuss: 1 }, 0.5, true, { groupEachAt: null })]) expect(plain).toEqual(before);
  expect(picks({ discuss: 1 }, 0.5, false).some((m) => m.discuss)).toBe(false);
  // One from each is the stronger of the two, and a stop is a stop.
  expect(picks({ discuss: 1, each: 0.6, adds_3: 0 })).toEqual([a, b, c].map((id) => ({ id, why: "addressed", each: true })));
  expect(picks({ discuss: 1, hush: 0.5 })).toEqual([]);
  // Two of them asked by name owe it; the others stay out of it.
  expect(picks({ discuss: 1, addressed_1: 0.96, addressed_2: 0.4, adds_3: 0 }, 0.5, true, {}, [a!, b!])).toEqual([a, b].map((id) => ({ ...place(id), named: true })));
  // 「@A，和 B 一起讨论」: beside the @ the name in words calls nobody, and B owes it all the same.
  const beside = (addressed_1: number, discuss: number) => decideLine(options.map((m, i) => ({ ...m, mentioned: i === 0, named: i < 2 })),
    votes({ ...said, discuss, addressed_1, addressed_2: 0.4, adds_3: 0 }), true, rules, [a!], 0.5).picks;
  expect(beside(0.7, 1)).toEqual([{ id: a, why: "called", discuss: true }, { ...place(b), named: true }]);
  expect(beside(0.5, 1).map((m) => m.id)).toEqual([a]);
  expect(beside(0.96, 0)).toEqual([{ id: a, why: "called" }, { id: b, why: "addressed" }]);
  // 「@A，大家讨论一下 B 的方案」 is said to all of them: B's name is the matter, and what is settled is settled for B too.
  const all = decideLine(options.map((m, i) => ({ ...m, mentioned: i === 0, named: i < 2 })), votes({ ...said, discuss: 1, addressed_1: 0.75, addressed_2: 0.75, addressed_3: 0.75, adds_3: 0 }), true, rules, [a!], 0.5).picks;
  expect(all.map((m) => [m.id, m.named ?? false])).toEqual([[a, false], [b, false], [c, false], [volunteer, false]]);
});

it("whether they are to talk it over is asked beside `each`, once, and only with a number to hold it to", () => {
  const two = candidates(roster, "9", "", [], true).slice(0, 2);
  const keys = (person: boolean, groupEachAt: number | null, at: number | null) => groupQuestions(two, person, { groupTalk: "on", groupRoomAt: null, groupEachAt }, at).map((r) => r.questions.map((q) => q.key));
  expect(keys(true, 0.5, 0.5)).toEqual([["hush", "addressed_0", "adds_0", "closing", "each", "discuss"], ["addressed_1", "adds_1"]]);
  for (const none of [keys(true, 0.5, null), keys(true, null, 0.5), keys(false, 0.5, 0.5)]) expect(none.flat()).not.toContain("discuss");
});

it("a place in a discussion goes to a clear no alone, ends with words that end the exchange, and comes before what the others have to add", () => {
  const talk: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5], discuss: true };
  const plain: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5] };
  expect(placesAfter({ seq: 5, person: true, picks: [{ id: "b", why: "addressed", discuss: true }], wrote: null }, { waiting: [], causes: null }, new Set()).causes).toEqual({ b: talk });
  const options = [{ id: "b", label: "B" }, { id: "c", label: "C" }];
  const line = { seq: 9, person: false, picks: [], options, answers: votes({ addressed_0: 0, addressed_1: 0 }), wrote: talk };
  expect(placesToCheck(line, { waiting: ["b", "c"], causes: { b: talk, c: plain } }).map((m) => [m.agent, m.discuss])).toEqual([["b", true], ["c", false]]);
  // One score, two places: hardly news, which settles a question, and still a voice in a discussion.
  const gives = (p: number, discuss: boolean) => nothingToAdd(votes({ adds_waiting: p }), { groupAddsAt: 0.97 }, discuss);
  expect([gives(0.9, false), gives(0.9, true), gives(DISCUSSION.newAt, true), gives(DISCUSSION.newAt - 0.001, true)]).toEqual([true, false, false, true]);
  expect(nothingToAdd(null, { groupAddsAt: 0.97 }, true)).toBe(false);
  // Whoever has spoken waits with more until everybody has had their turn; asked by another Agent it goes next.
  const more = (why: "adds" | "addressed") => placesAfter({ ...line, picks: [{ id: "a", why }] }, { waiting: ["b"], causes: { b: talk } }, new Set()).waiting;
  expect([more("adds"), more("addressed")]).toEqual([["b"], ["a", "b"]]);
  // It waits, so B is next: asked again like any other.
  expect(placesToCheck({ ...line, picks: [{ id: "a", why: "adds" }] }, { waiting: ["b"], causes: { b: talk } }).map((m) => m.agent)).toEqual(["b"]);
  // A person's remark leaves the round alone; what they ask the room meanwhile has an answer of its own, by whoever has one, and first.
  const meanwhile = (room: number) => {
    const { picks } = decideLine(options.map((m) => ({ ...m, mentioned: false })), votes({ hush: 0, closing: 0, each: 0, discuss: 0, room, addressed_0: 0.5, adds_0: 0.1, addressed_1: 0.4, adds_1: 0.99 }), true,
      { ...settings, groupAddressedAt: 0.95, groupAddsAt: 0.97, groupRoomAt: 0.75, groupEachAt: 0.6 });
    return [picks, placesAfter({ ...line, person: true, wrote: null, picks }, { waiting: ["b"], causes: { b: talk } }, new Set()).waiting];
  };
  expect(meanwhile(0.2)).toEqual([[{ id: "c", why: "adds" }], ["b"]]);
  expect(meanwhile(0.8)).toEqual([[{ id: "c", why: "addressed" }], ["c", "b"]]);
  // One that takes no part by itself was not asked about, for an Agent's line is not put to it: its place is checked all the same. Not known why
  // nothing was asked about it, or no answer about one that was: it keeps the place.
  const quiet = (more: object) => placesToCheck({ ...line, options: options.slice(1), answers: votes({ addressed_0: 0 }), ...more }, { waiting: ["b", "c"], causes: { b: talk, c: plain } }).map((m) => [m.agent, m.x]);
  expect(quiet({ unasked: [{ id: "b", label: "B" }] })).toEqual([["b", "B"], ["c", "C"]]);
  expect([quiet({}), quiet({ unasked: [{ id: "b", label: "B" }], answers: null })]).toEqual([[], [["b", "B"]]]);
  // 「好，就这么办」 ends it once somebody has spoken, not before; one asked by name still owes it.
  const closed = (cause: GroupCause, settled: number[]) => placesAfter({ seq: 9, person: true, picks: [], wrote: null, settled: new Set(settled) }, { waiting: ["b"], causes: { b: cause } }, new Set()).waiting;
  expect([closed(talk, [5]), closed(talk, []), closed({ ...talk, named: true }, [5])]).toEqual([[], ["b"], ["b"]]);
});

it("the measured question and its two numbers are what is asked (docs/acceptance/agent-friends/groups.md): another needs another measurement", () => {
  expect(DISCUSSION).toEqual({ wording: "zh", at: 0.5, newAt: 0.8 });
  const options = candidates(roster, "person", "", [], true).slice(0, 2), rules: typeof settings = { ...settings, groupAddressedAt: 0.95, groupEachAt: 0.6 };
  const talks = (discuss: number) => decideLine(options, votes({ hush: 0, closing: 0, each: 0, discuss, addressed_0: 0.7, addressed_1: 0.7 }), true, rules).picks.filter((m) => m.discuss).length;
  expect([talks(0.49), talks(0.5)]).toEqual([0, 2]);
  expect([0.79, 0.8].map((p) => nothingToAdd(votes({ adds_waiting: p }), { groupAddsAt: 0.97 }, true))).toEqual([true, false]);
});

it("a discussion reaches six of a big group, beside whoever is called, for nobody is missing where one is not heard", () => {
  const options = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, label: `M${i}`, mentioned: false, proactive: true }));
  const answers = votes({ hush: 0, closing: 0, room: 0, each: 0, discuss: 1, ...Object.fromEntries(options.flatMap((_, i) => [[`addressed_${i}`, 0.7 + i / 100], [`adds_${i}`, 0]])) });
  const picks = decideLine(options, answers, true, { ...settings, groupAddressedAt: 0.95, groupEachAt: 0.6 }, [], 0.5).picks;
  expect(picks.map((m) => [m.id, m.discuss])).toEqual(["m8", "m7", "m6", "m5", "m4", "m3"].map((id) => [id, true]));
  const called = decideLine(options.map((m) => ({ ...m, mentioned: m.id === "m0" })), answers, true, { ...settings, groupAddressedAt: 0.95, groupEachAt: 0.6 }, ["m0"], 0.5).picks;
  expect(called.map((m) => m.id)).toEqual(["m0", "m8", "m7", "m6", "m5", "m4", "m3"]);
});

// Whoever owes a person an answer owes it whatever other Agents say meanwhile. Each case is one line of an Agent's (seq 9) that picks B,
// who waits behind C, and what becomes of B's place. C answers line 5 of a person's.
it("another Agent's line never takes over a place owed to a person, and an addition takes over nothing but an older addition", () => {
  const person = (why: GroupCause["why"]): GroupCause => ({ seq: 5, writer: "person", why, asked: [5] });
  const agent = (why: GroupCause["why"]): GroupCause => ({ seq: 7, writer: "agent", why, asked: [5] });
  const options = [{ id: "b", label: "B" }, { id: "c", label: "C" }];
  const answers = votes({ addressed_0: 0, addressed_1: 0 });
  const at = (why: "addressed" | "adds", older: GroupCause, lapsed = false) => {
    const line = { seq: 9, person: false, picks: [{ id: "b", why }], options, answers, wrote: person("addressed") };
    const before = { waiting: ["c", "b"], causes: { b: older, c: person("addressed") } };
    const after = placesAfter(line, before, new Set(lapsed ? ["b"] : []));
    return { checked: placesToCheck(line, before).map((c) => [c.agent, c.origin]), waiting: after.waiting, cause: { ...before.causes, ...after.causes }.b, dropped: after.dropped };
  };
  // An addition leaves the place as and where it was, to be asked about again: against the line it answers, not against this one.
  for (const why of ["called", "addressed", "adds"] as const) {
    expect(at("adds", person(why))).toEqual({ waiting: ["c", "b"], cause: person(why), checked: [["c", 5], ...(why === "called" ? [] : [["b", 5]])], dropped: 0 });
  }
  expect(at("adds", agent("addressed"))).toEqual({ waiting: ["c", "b"], cause: agent("addressed"), checked: [["c", 5], ["b", 7]], dropped: 0 });
  expect(at("adds", agent("adds"))).toEqual({ waiting: ["b", "c"], cause: { seq: 9, writer: "agent", why: "adds", asked: [5] }, checked: [], dropped: 0 });
  // Nothing left to say to the person: now it is an addition like anybody else's, and no place is lost.
  expect(at("adds", person("addressed"), true)).toMatchObject({ waiting: ["b", "c"], cause: { seq: 9, writer: "agent", why: "adds", asked: [5] }, dropped: 0 });
  // Asked by another Agent it goes next, and still answers the person.
  for (const why of ["called", "addressed", "adds"] as const) expect(at("addressed", person(why))).toEqual({ waiting: ["b", "c"], cause: person(why), checked: [], dropped: 0 });
  expect(at("addressed", agent("addressed"))).toEqual({ waiting: ["b", "c"], cause: { seq: 9, writer: "agent", why: "addressed", asked: [5] }, checked: [], dropped: 0 });
});

it("an Agent whose owed place may fall away and who has something to add goes next either way, so nobody behind it is asked yet", () => {
  const cause: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5] };
  const line = { seq: 9, person: false, picks: [{ id: "b", why: "adds" as const }], options: [{ id: "b", label: "B" }, { id: "c", label: "C" }], answers: votes({ addressed_0: 0, addressed_1: 0 }) };
  expect(placesToCheck(line, { waiting: ["b", "c"], causes: { b: cause, c: cause } }).map((c) => c.agent)).toEqual(["b"]);
});

// B was called, C spoken to, D only had something to add to line 5 of a person's. E was asked by an Agent, F has done what it announced and
// G's place is older than causes are. Line 9 is a person's.
it("a person's line leaves their place to whoever a person asked and nobody else, unless it asks for quiet", () => {
  const person = (why: GroupCause["why"], more: Partial<GroupCause> = {}): GroupCause => ({ seq: 5, writer: "person", why, asked: [5], ...more });
  const before = {
    waiting: ["b", "c", "d", "e", "f", "g"],
    causes: { b: person("called"), c: person("addressed", { each: true }), d: person("adds"), e: { seq: 7, writer: "agent", why: "addressed", asked: [5] } as GroupCause, f: person("addressed", { spoke: true }) },
  };
  const at = (picks: Array<{ id: string; why: "called" | "addressed" | "adds"; each?: true }>, quiet = false) => placesAfter({ seq: 9, person: true, quiet, picks, wrote: null }, before, new Set());
  expect(at([])).toEqual({ waiting: ["b", "c"], causes: {}, dropped: 0 });
  expect(at([], true)).toEqual({ waiting: [], causes: {}, dropped: 0 });
  // Whoever the new line is said to goes first, and those who only had something to add before begin afresh.
  expect(at([{ id: "z", why: "called" }, { id: "d", why: "addressed" }])).toEqual({
    waiting: ["z", "d", "b", "c"], causes: { z: { seq: 9, writer: "person", why: "called", asked: [9] }, d: { seq: 9, writer: "person", why: "addressed", asked: [9] } }, dropped: 0,
  });
  // In both: one place, answering the newer line, with the older one kept under it.
  expect(at([{ id: "c", why: "addressed" }])).toEqual({ waiting: ["c", "b"], causes: { c: { seq: 9, writer: "person", why: "addressed", asked: [5, 9], older: before.causes.c } }, dropped: 0 });
  // Something to add to the newer line takes nothing from the place it has.
  expect(at([{ id: "b", why: "adds" }])).toEqual({ waiting: ["b", "c"], causes: {}, dropped: 0 });
});

it("a place that answers two lines of people's is never given up for having nothing left to say to one of them", () => {
  const older: GroupCause = { seq: 5, writer: "person", why: "called", asked: [5] };
  const both: GroupCause = { seq: 9, writer: "person", why: "addressed", asked: [5, 9], older };
  const options = [{ id: "b", label: "B" }, { id: "c", label: "C" }];
  const line = { seq: 11, person: false, options, answers: votes({ addressed_0: 0, addressed_1: 0 }), wrote: { ...older, seq: 9, asked: [9] } };
  const before = { waiting: ["b", "c"], causes: { b: both, c: { ...older, why: "addressed" } as GroupCause } };
  expect(placesToCheck({ ...line, picks: [] }, before)).toEqual([]);
  // Asked by the Agent that has just spoken it goes next, and still answers both.
  const after = placesAfter({ ...line, picks: [{ id: "b", why: "addressed" }] }, { ...before, waiting: ["c", "b"] }, new Set());
  expect(after).toMatchObject({ waiting: ["b", "c"], causes: { b: both } });
});

it("a question is one Agent's own when a person's line names it or is said to nobody else, and not when it is put to them all", () => {
  const options = candidates(roster.slice(2, 6), "person", "", [], true);
  const [a, b] = [options[0]!, options[1]!];
  const rules: typeof settings = { ...settings, groupRoomAt: 0.5, groupEachAt: 0.5 };
  const named = (more: Record<string, number>, called: string[] = [], person = true) =>
    decideLine(options, votes({ hush: 0, closing: 0, ...more }), person, rules, called).picks.map((m) => [m.id, m.named ?? false]);
  expect(named({ addressed_0: 1, addressed_1: 0.9 })).toEqual([[a.id, false], [b.id, false]]);
  expect(named({ addressed_0: 1, addressed_1: 0.9 }, [b.id])).toEqual([[a.id, false], [b.id, true]]);
  expect(named({ addressed_0: 1 })).toEqual([[a.id, true]]);
  // Picked to take up what was put to the room, or asked by another Agent, it has nothing of its own from a person.
  expect(named({ room: 1 })).toEqual([[a.id, false]]);
  expect(named({ addressed_0: 1 }, [a.id], false)).toEqual([[a.id, false]]);
  expect(placesAfter({ seq: 5, person: true, picks: [{ id: a.id, why: "addressed", named: true }], wrote: null }, { waiting: [], causes: null }, new Set()).causes)
    .toEqual({ [a.id]: { seq: 5, writer: "person", why: "addressed", asked: [5], named: true } });
});

it("nothing another Agent says takes a place from whoever a person named, and those behind it wait for its answer", () => {
  const cause: GroupCause = { seq: 5, writer: "person", why: "addressed", asked: [5] };
  const line = { seq: 9, person: false, picks: [], options: [{ id: "b", label: "B" }, { id: "c", label: "C" }], answers: votes({ addressed_0: 0, addressed_1: 0 }) };
  const checked = (b: GroupCause) => placesToCheck(line, { waiting: ["b", "c"], causes: { b, c: cause } }).map((c) => c.agent);
  expect(checked(cause)).toEqual(["b", "c"]);
  expect(checked({ ...cause, named: true })).toEqual([]);
});

// Line 5 was put to all of them and D has answered it, line 7 was too and nobody has.
it("words that only end the exchange end what was put to all of them and is answered, and nothing else", () => {
  const all = (seq: number, more: Partial<GroupCause> = {}): GroupCause => ({ seq, writer: "person", why: "addressed", asked: [seq], ...more });
  const settled = answeredBy([null, all(5), { seq: 8, writer: "agent", why: "adds", asked: [7] }]);
  expect([...settled]).toEqual([5, 8]);
  const at = (cause: GroupCause, closing = true) => {
    const after = placesAfter({ seq: 9, person: true, picks: [], wrote: null, ...(closing ? { settled } : {}) }, { waiting: ["b"], causes: { b: cause } }, new Set());
    return after.waiting.length ? after.causes.b ?? "as it was" : "gone";
  };
  expect(at(all(5))).toBe("gone");
  // Any other line of a person's leaves it: they may still want to hear the rest.
  expect(at(all(5), false)).toBe("as it was");
  for (const cause of [all(7), all(5, { why: "called" }), all(5, { named: true }), all(5, { each: true })]) expect(at(cause)).toBe("as it was");
  // Of two questions one place answers, the one that is over goes, whichever it is, with the person it was answered for.
  expect(at(all(7, { asked: [5, 7], older: all(5) }))).toEqual(all(7));
  expect(at(all(7, { why: "called", asked: [3, 5, 7], older: all(5, { asked: [3, 5], older: all(3) }) }))).toEqual(all(7, { why: "called", asked: [3, 7], older: all(3) }));
  expect(answeredBy([all(7, { older: all(5) })])).toEqual(new Set([7, 5]));
  expect(placesAfter({ seq: 9, person: true, picks: [], wrote: null, settled: new Set([5, 7]) }, { waiting: ["b"], causes: { b: all(7, { older: all(5) }) } }, new Set()).waiting).toEqual([]);
});

it("an Agent back for what it announced loses that place when a person speaks, and keeps the question it could not see then", () => {
  const first: GroupCause = { seq: 3, writer: "person", why: "called", asked: [3] };
  const back: GroupCause = { seq: 5, writer: "person", why: "called", asked: [5], spoke: true };
  const after = (cause: GroupCause) => placesAfter({ seq: 9, person: true, picks: [], wrote: null }, { waiting: ["b"], causes: { b: cause } }, new Set());
  expect(after(back)).toMatchObject({ waiting: [], causes: {} });
  expect(after({ ...back, older: first })).toMatchObject({ waiting: ["b"], causes: { b: first } });
  // Two lines it answered in one turn are both answered, and what lies under them is not.
  expect(after({ ...back, older: { ...first, spoke: true } })).toMatchObject({ waiting: [], causes: {} });
  expect(after({ ...back, older: { ...first, spoke: true, older: { ...first, seq: 2 } } })).toMatchObject({ waiting: ["b"], causes: { b: { ...first, seq: 2 } } });
});
