import { describe, expect, test } from "vitest";
import { friendNamed } from "../src/agents/tell/tool.ts";
import { type Clarify, type Decision, fold, keysOf, personRow, read, resolveText, type Row, type Verdict } from "../src/errands/resolve.ts";

/**
 * An errand to a person, P1 (docs/design/2026-12-04-errand-to-person.md, Revision 2, R2-4): the owner's current human friends are read as
 * candidates of the reading, marked as people — their display name (the name-key rules) and `@handle` are keys, they have no owner keys, and
 * every such key that occurs is JUDGED like an Agent's. Each row: the candidates, the typed text, the verdicts per key, the outcome. (Who is a
 * friend — the friendship, the blocks, cross-owner errands — is the loader's: tests/errands-a-ask-to-person.test.ts.)
 */

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "安娜", ownerHandle: "ann" };
const LIN: Owner = { ownerId: "L", ownerName: "小林", ownerHandle: "lin" };
const ZHOU_O: Owner = { ownerId: "PZ", ownerName: "小周", ownerHandle: "zhou" };

function agent(id: string, name: string, part: string, owner: Owner, flags: Partial<Row> = {}): Row {
  return { id, name, handle: `${owner.ownerHandle}.${part}`, ...owner, self: false, circle: true, own: owner.ownerId === "A", discX: true, only: true, friend: false, rowLive: false, history: false, comemberOnly: false, ...flags };
}
const X = agent("X", "小助", "xa", ANN, { self: true });

/** A's friends (people). */
const P_ZHOU = personRow({ id: "PZ", name: "小周", handle: "zhou" });
const P_ZHOU2 = personRow({ id: "PZ2", name: "小周", handle: "zhou2" });
const P_LI = personRow({ id: "PL", name: "小李", handle: "lili" });
const P_WEEKEND = personRow({ id: "PW", name: "周末", handle: "weekend" });

type Script = Record<string, Verdict>;
const judge =
  (script: Script = {}) =>
  (k: { kind: string; key: string }): Verdict =>
    script[`${k.kind}:${k.key}`] ?? script[k.key] ?? script["*"] ?? "pass";

function summary(d: Decision): string {
  switch (d.outcome) {
    case "selected":
      return `selected ${d.selection.id} by ${d.selection.by} ${d.strong ? "STRONG" : "WEAK"}`;
    case "person":
      return `person ${d.id}`;
    case "ambiguous":
    case "whose":
      return `${d.outcome} ${d.reason} [${d.asked.join(",")}]`;
    default:
      return d.outcome;
  }
}

const run = (text: string, rows: Row[], verdicts?: Script, c?: Clarify) => resolveText(text, [X, ...rows], judge(verdicts), c);
const outcome = (text: string, rows: Row[], verdicts?: Script) => summary(run(text, rows, verdicts).decision);

interface Case {
  name: string;
  rows: Row[];
  text: string;
  verdicts?: Script;
  expected: string;
  /** The keys judged, as `kind:key`, when the row pins them. */
  judged?: string[];
}

function table(cases: Case[]): void {
  for (const r of cases)
    test(`${r.name} — ${JSON.stringify(r.text)} → ${r.expected}`, () => {
      const got = run(r.text, r.rows, r.verdicts);
      expect(summary(got.decision)).toBe(r.expected);
      if (r.judged) expect(got.asked.map((k) => `${k.kind}:${k.key}`)).toEqual(r.judged);
    });
}

function clarified(earlier: string, reply: string, rows: Row[], asked: string[], verdicts?: Script) {
  const parts = [earlier, reply];
  const c: Clarify = { asked: new Set(asked), replyAt: fold(parts).partAt[1]!, firstContact: null };
  const all = [X, ...rows.map((r) => (asked.includes(r.id) && r.stored === undefined ? { ...r, stored: keysOf(r) } : r))];
  return summary(resolveText(parts, all, judge(verdicts), c).decision);
}

describe("a person's keys", () => {
  test("a friend's keys: the display name (the name-key rules) and @handle; no owner keys", () => {
    expect(keysOf(P_ZHOU)).toEqual({ name: "小周", handle: "@zhou", ownerName: null, ownerHandle: "" });
    expect(keysOf(personRow({ id: "P1", name: "周", handle: "zz9" })).name).toBe("周");
    const r = read("帮我问问小周", [X, P_ZHOU]);
    expect(r.keys.map((k) => [k.kind, k.key, k.ids])).toEqual([["name", "小周", ["PZ"]]]);
    expect(r.ownerOcc("PZ")).toEqual([]);
  });
});

describe("signs in a name that are no letters or digits (2026-12-25)", () => {
  const P_FLOWER = personRow({ id: "PF", name: "小林🌸", handle: "flower" });
  const P_LIN = personRow({ id: "PLIN", name: "小林", handle: "lin" });
  const P_LINZI = personRow({ id: "PLZ", name: "小林子❤️", handle: "linzi" });
  const P_LIN2 = personRow({ id: "PL2", name: "小林2️⃣", handle: "lin2" });
  const P_REMARKED = { ...personRow({ id: "PR", name: "林知夏", handle: "zhixia" }), remark: "小林🎈" };
  test("count neither in the key: emoji, stars, hearts, joined and coloured ones, a flag, a wave; a name of nothing else keeps them", () => {
    const keyOf = (name: string) => keysOf(personRow({ id: "P", name, handle: "p" })).name;
    for (const name of ["小林🌸", "🌸 小林 🌸", "小🌸林", "小林❤️", "★小林☆", "小林👨‍👩‍👧", "小林👍🏽", "小林🇨🇳", "小林🏴󠁧󠁢󠁥󠁮󠁧󠁿", "小林～"]) expect(keyOf(name)).toBe("小林");
    expect(keyOf("🌸🌸")).toBe("🌸🌸");
    // What the fold writes in letters is a word of the name, and so are the marks of one: C++ is not C.
    expect([keyOf("㊙小林"), keyOf("C++"), keyOf("A.小林"), keyOf("小林2️⃣")]).toEqual(["秘小林", "c++", "a.小林", "小林2"]);
  });
  table([
    { name: "a friend with an emoji in the name, by the plain name", rows: [P_FLOWER], text: "帮我问问小林周六能不能来", expected: "person PF", judged: ["name:小林"] },
    { name: "typed with it, or with another one", rows: [P_FLOWER], text: "帮我问问小林🎉周六能不能来", expected: "person PF", judged: ["name:小林"] },
    { name: "a plain name typed with a sign in it", rows: [P_LIN], text: "帮我问问小✨林周六能不能来", expected: "person PLIN" },
    { name: "two friends who are then alike: asked about, as two of one name", rows: [P_FLOWER, P_LIN], text: "帮我问问小林周六能不能来", expected: "ambiguous many [PF,PLIN]" },
    { name: "of two alike, the one whose name was typed whole, sign and all", rows: [P_FLOWER, P_LIN], text: "帮我问问小林🌸周六能不能来", expected: "person PF" },
    { name: "so with the name the owner gave them, a space before the sign", rows: [P_REMARKED, P_FLOWER, P_LIN], text: "帮我问问小林 🎈 周六能不能来", expected: "person PR" },
    { name: "a sign that is neither's says nothing: asked about", rows: [P_FLOWER, P_LIN], text: "帮我问问小林🎉周六能不能来", expected: "ambiguous many [PF,PLIN]" },
    { name: "the name that stands last counts: told first of one, then asked for the other", rows: [P_FLOWER, P_LIN], text: "问问小林，不对，是小林🌸，周六来不来", expected: "person PF" },
    { name: "a digit in its key's frame", rows: [P_LIN, P_LIN2], text: "问问小林2️⃣，来吗", expected: "person PL2" },
    { name: "an Agent with one, by the plain name", rows: [agent("L1", "阿默✨", "amo", LIN, { history: true })], text: "帮我问问阿默周六行吗", expected: "selected L1 by name STRONG", judged: ["name:阿默"] },
    { name: "a longer name that ends behind its sign still covers the shorter one in it", rows: [P_FLOWER, P_LINZI], text: "帮我问问小林子❤️，周六能不能来", expected: "person PLZ", judged: ["name:小林子"] },
    { name: "a name of signs alone is found by them", rows: [personRow({ id: "PS", name: "🌸🌸", handle: "ss" })], text: "帮我问问🌸🌸去不去", expected: "person PS" },
    { name: "no letters run together over a sign: ann in ann🌸bob, and not in annie", rows: [personRow({ id: "PA", name: "Ann", handle: "a1" })], text: "ask ann🌸bob", expected: "person PA" },
    { name: "a handle is read as typed", rows: [P_LIN], text: "帮我问问 @li🌸n 去不去", expected: "veto" },
  ]);
  test("a choice shown before (its keys kept with their signs) is still answered; what is shown of a name is what was typed", () => {
    const shown = { ...P_FLOWER, stored: { name: "小林🌸", handle: "@flower", ownerName: null, ownerHandle: "" } };
    expect(read("小林🌸", [shown]).keys.map((k) => k.ids)).toEqual([["PF"]]);
    expect(read("问小✨林吧", [P_LIN]).keys[0]!.who).toBe("小✨林");
  });
  test("may_tell is offered for such a friend named without the sign", () => {
    expect(friendNamed({ names: [["小林🌸", null, "@flower"]], said: ["以后可以告诉小林我几点下班"] })).toBe(true);
    expect(friendNamed({ names: [["小林🌸", null, "@flower"]], said: ["以后可以告诉小李我几点下班"] })).toBe(false);
  });
});

describe("the reading with friends as candidates", () => {
  table([
    { name: "a friend's name inside a closed Agent name costs no judgement", rows: [P_ZHOU, agent("Z1", "小周二", "zz", ANN)], text: "问小周二：几点？", expected: "selected Z1 by name STRONG", judged: ["name:小周二"] },
    { name: "a friend's own name can also be the longer one", rows: [P_ZHOU, agent("Z1", "周", "zz", ANN)], text: "问小周：几点？", expected: "person PZ", judged: ["name:小周"] },
    { name: "a friend by name in the recipient's place: judged, a person", rows: [P_ZHOU], text: "帮我问问小周这周末要不要一起旅行", expected: "person PZ", judged: ["name:小周"] },
    // (P1 fix round 1, B: a failed person's key is as if it were not there — `none`, where these two rows and the @handle one said `not_asked`.)
    { name: "the judge says the friend is not the recipient: nobody named", rows: [P_ZHOU], text: "小周说这周末下雨", verdicts: { "name:小周": "fail" }, expected: "none" },
    { name: "the parked defect: a friend called 周末 inside 这周末 — judged, and the judgement fails it", rows: [P_WEEKEND], text: "帮我问问小周这周末要不要一起旅行", verdicts: { "name:周末": "fail" }, expected: "none", judged: ["name:周末"] },
    { name: "周末 and 小周 both friends: 周末 fails, 小周 passes — 小周", rows: [P_ZHOU, P_WEEKEND], text: "帮我问问小周这周末要不要一起旅行", verdicts: { "name:周末": "fail" }, expected: "person PZ", judged: ["name:小周", "name:周末"] },
    { name: "a friend's bare @handle: a candidate, no veto, judged", rows: [P_ZHOU], text: "帮我问问 @zhou 这周末去不去", expected: "person PZ", judged: ["handle:@zhou"] },
    { name: "the same @handle judged no: nobody named (never a veto)", rows: [P_ZHOU], text: "帮我问问 @zhou 这周末去不去", verdicts: { "*": "fail" }, expected: "none" },
    { name: "a friend's name and @handle together: one candidate, a person", rows: [P_ZHOU], text: "问问小周（@zhou）去不去", expected: "person PZ" },
    { name: "an unknown @mention beside a friend: still a veto", rows: [P_ZHOU], text: "帮我问问小周和 @nobody", expected: "veto" },
    { name: "a friend and an Agent of one name: one key, two candidates — ambiguous many, the person among the choices", rows: [P_ZHOU, agent("Z1", "小周", "zz", LIN, { history: true })], text: "帮我问问小周这周末要不要一起旅行", expected: "ambiguous many [PZ,Z1]" },
    { name: "two friends of one name: ambiguous many", rows: [P_ZHOU, P_ZHOU2], text: "帮我问问小周", expected: "ambiguous many [PZ,PZ2]" },
    { name: "two people by two keys: ambiguous several", rows: [P_ZHOU, P_LI], text: "问问小周和小李这周末去不去", expected: "ambiguous several [PZ,PL]" },
    { name: "a friend and an Agent by two keys: ambiguous several", rows: [P_ZHOU, agent("L1", "阿默", "amo", LIN, { history: true })], text: "问问小周和阿默周末去不去", expected: "ambiguous several [PZ,L1]" },
    { name: "two people by two keys, one judged no: the other one", rows: [P_ZHOU, P_LI], text: "问问小周，小李也说想去", verdicts: { "name:小李": "fail" }, expected: "person PZ" },
    { name: "two Agents by two keys: many, as before", rows: [agent("L1", "阿默", "amo", LIN, { history: true }), agent("L2", "阿乐", "ale", LIN, { history: true })], text: "问问阿默和阿乐", expected: "ambiguous many [L1,L2]" },
    { name: "one key of a friend and an Agent, and the friend's @handle: not disjoint — many", rows: [P_ZHOU, agent("Z1", "小周", "zz", LIN, { history: true })], text: "问问小周 @zhou", expected: "ambiguous many [PZ,Z1]" },
    { name: "an Agent's handle under a friend's handle (@zhou.zz): the person's key is tainted there — not a candidate, not judged", rows: [P_ZHOU, agent("Z1", "助手", "zz", ZHOU_O, { friend: true })], text: "帮我问问 @zhou.zz 去不去", expected: "selected Z1 by handle STRONG", judged: ["handle:@zhou.zz"] },
    { name: "a friend's name typed tainted only (/小周): not a candidate", rows: [P_ZHOU], text: "看看 /小周 这个目录", expected: "none", judged: [] },
    { name: "an Agent by name and its owner a friend typed: the friend's name is judged too; judged no — the Agent", rows: [P_ZHOU, agent("Z1", "阿默", "amo", ZHOU_O, { friend: true })], text: "问问小周的阿默", verdicts: { "name:小周": "fail" }, expected: "selected Z1 by name WEAK" },
    { name: "the cap counts people's keys", rows: [P_ZHOU, P_LI, P_WEEKEND, personRow({ id: "PA", name: "阿花", handle: "ahua" }), personRow({ id: "PB", name: "阿草", handle: "acao" })], text: "小周 小李 周末 阿花 阿草", expected: "ambiguous cap [PZ,PL,PW,PA,PB]", judged: [] },
    { name: "an ask that names only an Agent: as before, no person key judged", rows: [P_ZHOU, agent("L1", "阿默", "amo", LIN, { history: true })], text: "帮我问问阿默周六行吗", expected: "selected L1 by name STRONG", judged: ["name:阿默"] },
  ]);
});

describe("an ask-back answered with a person (A8, R-f)", () => {
  const Z1 = agent("Z1", "小周", "zz", LIN, { history: true });
  test("by the friend's @handle: the person", () => expect(clarified("帮我问问小周", "@zhou", [P_ZHOU, Z1], ["PZ", "Z1"])).toBe("person PZ"));
  test("by the Agent's handle: the Agent, as before", () => expect(clarified("帮我问问小周", "@lin.zz", [P_ZHOU, Z1], ["PZ", "Z1"])).toBe("selected Z1 by handle STRONG"));
  test("two friends of one name, answered by one's @handle", () => expect(clarified("帮我问问小周", "@zhou2", [P_ZHOU, P_ZHOU2], ["PZ", "PZ2"])).toBe("person PZ2"));
  test("several, answered by one name: that one", () => expect(clarified("问问小周和小李", "先问小李", [P_ZHOU, P_LI], ["PZ", "PL"])).toBe("person PL"));
  test("a person outside S selected by the reply: asked back about", () => expect(clarified("帮我问问阿默", "不，问 @zhou", [P_ZHOU, agent("L1", "阿默", "amo", LIN, { history: true }), agent("B1", "阿默", "amo", { ownerId: "B", ownerName: "贝贝", ownerHandle: "bea" }, { history: true })], ["L1", "B1"])).toBe("ambiguous outside [PZ]"));
  test("the stored keys of a person map the earlier turn (a friend renamed since)", () => {
    const renamed = { ...P_ZHOU, name: "周周", stored: keysOf(P_ZHOU) };
    const parts = ["帮我问问小周", "对，好友那个"];
    const c: Clarify = { asked: new Set(["PZ", "Z1"]), replyAt: fold(parts).partAt[1]!, firstContact: null };
    // (P1 fix round 1, D (ii): the reply's type word 好友 now chooses the person among the two the stored 小周 denotes — was `ambiguous many`.)
    expect(summary(resolveText(parts, [X, renamed, { ...Z1, stored: keysOf(Z1) }], judge(), c).decision)).toBe("person PZ");
  });
});

describe("without people the reading is as before", () => {
  test("a friend's @handle with no person row is a veto, as the interim reads it", () => expect(outcome("帮我问问 @zhou 这周末去不去", [])).toBe("veto"));
});
