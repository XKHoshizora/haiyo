import { describe, expect, test } from "vitest";
import { type Clarify, type Decision, fold, keysOf, personRow, resolveText, type Row, type Verdict } from "../src/errands/resolve.ts";

/**
 * An errand to a person, P1 fix round 1 (etp-P1-fix-prompt.md), the resolver's part, as table tests beside P1's
 * (tests/errands-a-resolve-person.test.ts): B — a person's key the judge fails is as if it were not there (the `none` path, never
 * `not_asked` made by it alone); C — a friend's `@handle` is matched whole (never inside a longer handle); D — an ask-back's advertised
 * answers (an owner named in the reply is no person candidate; the name with its type word, 好友 / Agent, chooses); E — a friend's or a
 * live row's Agent by its name alone is eligible when the name is unique among the candidates read. Synthetic rows.
 */

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "安娜", ownerHandle: "ann" };
const LIN: Owner = { ownerId: "L", ownerName: "小林", ownerHandle: "lin" };
const LIN_EN: Owner = { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" };
const BEA: Owner = { ownerId: "B", ownerName: "贝贝", ownerHandle: "bea" };
const ZHOU_O: Owner = { ownerId: "PZ", ownerName: "小周", ownerHandle: "zhou" };

function agent(id: string, name: string, part: string, owner: Owner, flags: Partial<Row> = {}): Row {
  return { id, name, handle: `${owner.ownerHandle}.${part}`, ...owner, self: false, circle: true, own: owner.ownerId === "A", discX: true, only: true, friend: false, rowLive: false, history: false, comemberOnly: false, ...flags };
}
const X = agent("X", "小助", "xa", ANN, { self: true });

const P_ZHOU = personRow({ id: "PZ", name: "小周", handle: "zhou" });
const P_WEEKEND = personRow({ id: "PW", name: "周末", handle: "weekend" });
/** A's friend 小林, who is also the owner of the Agents `LIN` owns. */
const P_LIN = personRow({ id: "L", name: "小林", handle: "lin" });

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

interface Case {
  name: string;
  rows: Row[];
  text: string;
  verdicts?: Script;
  expected: string;
  judged?: string[];
}

function table(cases: Case[]): void {
  for (const r of cases)
    test(`${r.name} — ${JSON.stringify(r.text)} → ${r.expected}`, () => {
      const got = resolveText(r.text, [X, ...r.rows], judge(r.verdicts));
      expect(summary(got.decision)).toBe(r.expected);
      if (r.judged) expect(got.asked.map((k) => `${k.kind}:${k.key}`)).toEqual(r.judged);
    });
}

/** A reply to an ask-back that showed `asked` (their keys stored as shown, R-f): the decision and the keys judged. */
function clarified(earlier: string, reply: string, rows: Row[], asked: string[], verdicts?: Script) {
  const parts = [earlier, reply];
  const c: Clarify = { asked: new Set(asked), replyAt: fold(parts).partAt[1]!, firstContact: null };
  const all = [X, ...rows.map((r) => (asked.includes(r.id) && r.stored === undefined ? { ...r, stored: keysOf(r) } : r))];
  const got = resolveText(parts, all, judge(verdicts), c);
  return { outcome: summary(got.decision), judged: got.asked.map((k) => `${k.kind}:${k.key}`) };
}

describe("An owner mentioned elsewhere cannot settle a name shared by a friend and an Agent", () => {
  const owner = { ...ANN, ownerName: "栖禾" };
  const peer = personRow({ id: "peer", name: owner.ownerName, handle: "qihes" });
  const person = personRow({ id: "friend", name: "岚笺", handle: "lanjians" });
  const other = agent("bot", person.name, "lan", owner);
  const rows = [peer, person, other];
  const asked = [person.id, other.id];
  const earlier = `问问好友${person.name}，${peer.name}能来吗`;

  test("A separate mention of the owner in the request still asks which recipient", () => {
    const result = resolveText(earlier, [X, ...rows], judge({ [peer.name]: "fail" }));
    expect(result.decision.outcome).toBe("ambiguous");
    if (result.decision.outcome === "ambiguous") expect(result.decision.asked.sort()).toEqual([...asked].sort());
  });

  test("A shared name alone in the reply still asks which recipient", () => {
    expect(clarified(earlier, person.name, rows, asked).outcome).toBe("ambiguous many [bot,friend]");
  });

  test("An explicit friend in the reply wins over the earlier owner mention", () => {
    expect(clarified(earlier, `好友${person.name}`, rows, asked).outcome).toBe("person friend");
  });

  test("A friend's Agent with the friend's own name still leaves both choices in the reply", () => {
    const twin = agent(other.id, person.name, "twin", { ownerId: person.id, ownerName: person.name, ownerHandle: person.handle }, { friend: true });
    const pair = [person, twin];
    const request = `问问${person.name}明天能来吗`;
    expect(clarified(request, person.name, pair, asked).outcome).toBe("ambiguous many [bot,friend]");
    expect(clarified(request, `好友${person.name}`, pair, asked).outcome).toBe("person friend");
  });
});

describe("B: a person's key the judge fails is as if it were not there", () => {
  const AMO = agent("L1", "阿默", "amo", LIN, { history: true });
  table([
    { name: "only a friend 周末, failed: the none path, never not_asked", rows: [P_WEEKEND], text: "问老王这周末有空吗", verdicts: { "name:周末": "fail" }, expected: "none", judged: ["name:周末"] },
    { name: "a friend by name, failed: none", rows: [P_ZHOU], text: "小周说这周末下雨", verdicts: { "name:小周": "fail" }, expected: "none" },
    { name: "a friend's @handle, failed: none (no veto)", rows: [P_ZHOU], text: "帮我问问 @zhou 这周末去不去", verdicts: { "*": "fail" }, expected: "none" },
    { name: "an Agent's key failed beside a failed person's: not_asked", rows: [P_WEEKEND, AMO], text: "阿默说这周末下雨", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "one key of a friend and an Agent, failed: an Agent key was judged — not_asked", rows: [P_ZHOU, agent("Z1", "小周", "zz", LIN, { history: true })], text: "小周说这周末下雨", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "an Agent alone, failed: not_asked, as before", rows: [AMO], text: "阿默说周末下雨", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "a failed person's key beside a passing Agent's: the Agent", rows: [P_WEEKEND, AMO], text: "问问阿默这周末去不去", verdicts: { "name:周末": "fail" }, expected: "selected L1 by name STRONG" },
  ]);
});

describe("C: a friend's @handle is matched whole", () => {
  const ZB = agent("ZB", "助手", "bot", ZHOU_O, { friend: true });
  test("inside an Agent's full handle in a reply (the earlier turn typed it clean): no judgement, no several — the Agent", () => {
    const got = clarified("问 @zhou 和 @zhou.bot", "@zhou.bot", [P_ZHOU, ZB], ["PZ", "ZB"]);
    expect(got).toEqual({ outcome: "selected ZB by handle STRONG", judged: ["handle:@zhou.bot"] });
  });
  test("inside a longer handle it takes no JUDGED_MAX slot", () => {
    const four = ["a", "b", "c", "d"].map((p) => agent(`Z${p}`, `助手${p}`, p, ZHOU_O, { friend: true }));
    const got = clarified("问 @zhou", "@zhou.a @zhou.b @zhou.c @zhou.d", [P_ZHOU, ...four], ["PZ", ...four.map((r) => r.id)], { "*": "fail" });
    expect(got.judged).toEqual(["handle:@zhou.a", "handle:@zhou.b", "handle:@zhou.c", "handle:@zhou.d"]);
    expect(got.outcome).toBe("not_asked");
  });
  table([
    { name: "a fresh ask: the friend's @zhou inside @zhou.bot is no key", rows: [P_ZHOU, ZB], text: "问 @zhou.bot 去不去", expected: "selected ZB by handle STRONG", judged: ["handle:@zhou.bot"] },
    { name: "the friend's @zhou typed whole beside it: both keys, two recipients", rows: [P_ZHOU, ZB], text: "问 @zhou 和 @zhou.bot", expected: "ambiguous several [PZ,ZB]" },
    // The existing name-key rules, unchanged: a Han name inside a longer Han run occurs (the judge decides), a Latin one glued to letters does not.
    { name: "names: 小周 inside 小周周 occurs (unspaced script, as for an Agent's name)", rows: [P_ZHOU], text: "问问小周周", expected: "person PZ", judged: ["name:小周"] },
    { name: "names: Zhou inside Zhouxin does not occur (WORD glue, as for an Agent's name)", rows: [personRow({ id: "PE", name: "Zhou", handle: "zz" })], text: "ask Zhouxin", expected: "none", judged: [] },
  ]);
});

describe("D (i): after an ask-back between Agents, the reply's owner is no person candidate", () => {
  const L1 = agent("L1", "阿默", "amo", LIN, { friend: true });
  const B1 = agent("B1", "阿默", "amo", BEA, { friend: true });
  test("「小林的」 with 小林 also A's friend: read as before — the owner narrows to 小林's 阿默, 小林 not judged", () => {
    expect(clarified("帮我问问阿默", "小林的", [P_LIN, L1, B1], ["L1", "B1"], { "name:小林": "fail" })).toEqual({ outcome: "selected L1 by name WEAK", judged: ["name:阿默"] });
  });
  test("the same by the owner's @handle (the friend's @handle)", () => {
    expect(clarified("帮我问问阿默", "@lin 的那个", [P_LIN, L1, B1], ["L1", "B1"], { "handle:@lin": "fail" })).toEqual({ outcome: "selected L1 by name WEAK", judged: ["name:阿默"] });
  });
  test("without the ask-back the friend 小林 is a candidate as before", () => {
    expect(summary(resolveText("问问小林", [X, P_LIN, L1, B1], judge()).decision)).toBe("person L");
  });
});

describe("D (ii): after an ask-back holding a person and an Agent of one name, each advertised form selects its one", () => {
  const OWN = agent("A1", "小周", "zz", ANN);
  const LINS = agent("Z1", "小周", "zz", LIN, { friend: true });
  for (const [label, other, otherHandle, otherOutcome] of [
    ["A's own Agent", OWN, "@ann.zz", "selected A1 by name WEAK"],
    ["a friend's Agent", LINS, "@lin.zz", "selected Z1 by name WEAK"],
  ] as const) {
    const rows = [P_ZHOU, other];
    const asked = ["PZ", other.id];
    test(`${label}: the person's @handle → the person`, () => expect(clarified("帮我问问小周", "@zhou", rows, asked).outcome).toBe("person PZ"));
    test(`${label}: the Agent's full handle → the Agent`, () => expect(clarified("帮我问问小周", otherHandle, rows, asked).outcome).toMatch(new RegExp(`^selected ${other.id} by handle`)));
    for (const reply of ["好友小周", "小周（好友）", "是好友小周"]) test(`${label}: ${reply} → the person`, () => expect(clarified("帮我问问小周", reply, rows, asked).outcome).toBe("person PZ"));
    for (const reply of ["Agent 小周", "小周（Agent）", "agent小周"]) test(`${label}: ${reply} → the Agent`, () => expect(clarified("帮我问问小周", reply, rows, asked).outcome).toBe(otherOutcome));
    test(`${label}: both type words → still asked back`, () => expect(clarified("帮我问问小周", "好友小周还是 Agent 小周", rows, asked).outcome).toBe(`ambiguous many [${["PZ", other.id].sort().join(",")}]`));
  }
  test("a type word with Agents alone in the ask-back: no narrowing (as before)", () => {
    const L1 = agent("L1", "阿默", "amo", LIN, { history: true });
    const B1 = agent("B1", "阿默", "amo", BEA, { history: true });
    expect(clarified("帮我问问阿默", "Agent 阿默", [L1, B1], ["L1", "B1"]).outcome).toBe("ambiguous many [B1,L1]");
  });
  test("a type word inside a key's occurrence is no type word", () => {
    const P_HY = personRow({ id: "PH", name: "好友会", handle: "hy" });
    expect(clarified("帮我问问小周", "小周 好友会", [P_ZHOU, OWN, P_HY], ["PZ", "A1"], { "name:好友会": "fail" }).outcome).toBe("ambiguous many [A1,PZ]");
  });
  test("a fresh ask (no ask-back): the type word does not narrow", () => {
    expect(summary(resolveText("帮我问问好友小周", [X, P_ZHOU, OWN], judge()).decision)).toBe("ambiguous many [A1,PZ]");
  });
});

describe("E: a friend's or a live row's Agent by its name alone is eligible when the name is unique among the candidates read", () => {
  table([
    { name: "a friend's Agent, unique name, owner not typed: selected (was whose not_eligible)", rows: [agent("L1", "空白测试一号", "t1", LIN, { friend: true })], text: "去找叫空白测试一号的 Agent", expected: "selected L1 by name WEAK" },
    { name: "a live row's Agent, unique name: selected", rows: [agent("L2", "阿默", "amo", LIN, { rowLive: true })], text: "让阿默去问问", expected: "selected L2 by name WEAK" },
    { name: "a same-named Agent beside it: the ask-back stays", rows: [agent("L1", "阿默", "amo", LIN, { friend: true }), agent("B1", "阿默", "amo", BEA)], text: "让阿默去问问", expected: "ambiguous many [B1,L1]" },
    { name: "a same-named friend (person) beside it: the ask-back stays", rows: [agent("L1", "小周", "amo", LIN, { friend: true }), P_ZHOU], text: "让小周去问问", expected: "ambiguous many [L1,PZ]" },
    { name: "a stranger's Agent (no friend, no live row, no history), unique name: still whose", rows: [agent("B1", "阿默", "amo", BEA)], text: "让阿默去问问", expected: "whose not_eligible [B1]" },
    { name: "a friend's Agent typed tainted: still whose", rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })], text: "please ask /Amo", expected: "whose not_eligible [L1]" },
    { name: "a friend's Agent of a co-member only: still whose", rows: [agent("L1", "阿默", "amo", LIN, { comemberOnly: true })], text: "让阿默去问问", expected: "whose not_eligible [L1]" },
    { name: "a friend's Agent not discoverable: still whose", rows: [agent("L1", "阿默", "amo", LIN, { friend: true, discX: false })], text: "让阿默去问问", expected: "whose not_eligible [L1]" },
  ]);
});
