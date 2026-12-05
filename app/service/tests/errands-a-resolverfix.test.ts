import { describe, expect, test } from "vitest";
import { type Clarify, type Decision, fold, foldKey, keysOf, read, resolveText, type Row, SEPARATOR, type Verdict } from "../src/errands/resolve.ts";

/**
 * Errands, lane A: the resolver's conformance fixes (errands-laneA-resolver-review-codex.md, "Recipient discrepancies" and the conformance
 * table), each with the reviewer's exact input and the result the adopted rules give (errands-resolver-v4-design.md with rulings R-a…R-k).
 * Escapes `\u{…}` are the code points themselves.
 */

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "Ann", ownerHandle: "ann" };
const LIN: Owner = { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" };
const BEA: Owner = { ownerId: "B", ownerName: "Bea", ownerHandle: "bea" };

function agent(id: string, name: string, part: string, owner: Owner, flags: Partial<Row> = {}): Row {
  return {
    id,
    name,
    handle: `${owner.ownerHandle}.${part}`,
    ...owner,
    self: false,
    circle: true,
    own: owner.ownerId === "A",
    discX: true,
    only: true,
    friend: false,
    rowLive: false,
    history: false,
    comemberOnly: false,
    ...flags,
  };
}
const X = agent("X", "小助", "xa", ANN, { self: true });

type Script = Record<string, Verdict>;
const judge =
  (script: Script = {}) =>
  (k: { kind: string; key: string }): Verdict =>
    script[`${k.kind}:${k.key}`] ?? script["*"] ?? "pass";

function summary(d: Decision): string {
  switch (d.outcome) {
    case "selected":
      return `selected ${d.selection.id} by ${d.selection.by} ${d.strong ? "STRONG" : "WEAK"}`;
    case "ambiguous":
    case "whose":
      return `${d.outcome} ${d.reason} [${d.asked.join(",")}]`;
    default:
      return d.outcome;
  }
}

/** A clarification: the earlier turn's messages, then the reply's; S and a first contact as the ask-back stored them. */
function clarified(earlier: string[], reply: string[], rows: Row[], asked: string[], verdicts?: Script, firstContact: string | null = null) {
  const parts = [...earlier, ...reply];
  const c: Clarify = { asked: new Set(asked), replyAt: fold(parts).partAt[earlier.length]!, firstContact };
  // The ask-back's mapping: S's Agents with the keys they had when it was shown (here: their keys now, unless a row says otherwise).
  const mapped = rows.map((r) => (asked.includes(r.id) && r.stored === undefined ? { ...r, stored: keysOf(r) } : r));
  return resolveText(parts, [X, ...mapped], judge(verdicts), c);
}

describe("R-e literally: the whole text into NFC, then the per-code-point fold, which drops the ignorables", () => {
  const lin = agent("L1", "Ma\u{301}\u{34F}\u{323}", "ma", LIN, { history: true });
  const bea = agent("B1", "Ma\u{323}\u{301}", "ma", BEA, { history: true });

  test("review discrepancy 1: `Ask Bea about Ma\\u0301\\u034F\\u0323` — the CGJ keeps its marks' order through NFC and the fold drops it after: Lin's alone", () => {
    expect(foldKey(lin.name)).toBe("ma\u{301}\u{323}");
    expect(foldKey(bea.name)).toBe("ma\u{323}\u{301}");
    expect(summary(resolveText("Ask Bea about Ma\u{301}\u{34F}\u{323}", [X, lin, bea], judge()).decision)).toBe("selected L1 by name STRONG");
  });

  test("the attack's pair without the barrier: both mark orders are one key (NFC reorders them), so Bea's spelling is typed either way", () => {
    for (const typed of ["Ma\u{323}\u{301}", "Ma\u{301}\u{323}", "M\u{1EA1}\u{301}"]) {
      expect(foldKey(typed)).toBe("ma\u{323}\u{301}");
      expect(summary(resolveText(`Ask ${typed}`, [X, lin, bea], judge()).decision)).toBe("selected B1 by name STRONG");
    }
  });

  test("the fold is per code point of the NFC text: a key never ends inside a code point NFC composed", () => {
    // NFC("a\u{301}") is U+00E1: "a" alone is no whole code point of it.
    expect(fold("Ama\u{301}").cp).toEqual([0, 1, 2, 2]);
    expect(summary(resolveText("ask Ama\u{301}", [X, agent("A1", "Ama", "am", ANN)], judge()).decision)).toBe("none");
  });
});

describe("the separator between messages", () => {
  test("it is `\\n`: a starter that composes with nothing, not WORD, not a mark, not taint punctuation", () => {
    expect(SEPARATOR).toBe("\n");
    const f = fold(["Bo", "\u{301}名"]);
    expect(f.text).toBe("Bo\n\u{301}名");
    expect(f.joined).toBe("bo\n\u{301}名");
    expect(f.sep).toEqual([false, false, true, false, false]);
    expect(f.partAt).toEqual([0, 3]);
  });

  test("review discrepancy 2: two messages `Bo` and `\\u0301名`, two own Agents of those names — both keys occur: ambiguous", () => {
    const rows = [X, agent("A1", "Bo", "bo", ANN), agent("A2", "\u{301}名", "ming", ANN)];
    expect(summary(resolveText(["Bo", "\u{301}名"], rows, judge()).decision)).toBe("ambiguous many [A1,A2]");
  });

  test("no key matches across the separator, even one whose fold holds a line break", () => {
    const rows = [X, agent("A1", "Amo\u{2028}Bo", "amo", ANN)];
    expect(foldKey("Amo\u{2028}Bo")).toBe("amo\nbo");
    expect(read(["ask Amo", "Bo"], rows).keys).toEqual([]);
    expect(read(["ask Amo\u{2028}Bo"], rows).keys.map((k) => k.key)).toEqual(["amo\nbo"]);
  });

  test("a message's edges read as a text's: taint and WORD do not reach through the separator", () => {
    const rows = [X, agent("A1", "Amo", "amo", ANN)];
    expect(read(["ok.", "Amo"], rows).keys[0]!.occ[0]!.tainted).toBe(false);
    expect(read(["Amo", ".x"], rows).keys[0]!.occ[0]!.tainted).toBe(false);
    expect(read(["x", "Amo"], rows).keys).toHaveLength(1);
    expect(read(["x@", "lin.amo"], rows).veto).toBe(false);
  });
});

describe("A5: owner display names and owner handles are different key kinds", () => {
  test("review discrepancy 3: `Ask @ghost Amo`, Amo with history, its owner displayed as `@ghost` with handle `lin` — an unknown mention: veto", () => {
    const amo = agent("L1", "Amo", "amo", { ownerId: "L", ownerName: "@ghost", ownerHandle: "lin" }, { history: true });
    expect(summary(resolveText("Ask @ghost Amo", [X, amo], judge()).decision)).toBe("veto");
    // The owner's real handle answers the mention.
    expect(summary(resolveText("Ask @lin Amo", [X, amo], judge()).decision)).toBe("selected L1 by name STRONG");
  });

  test("an Agent's display name that is another Agent's full handle stays a name key: it answers no mention", () => {
    const named = agent("B1", "@lin.amo", "x", BEA, { history: true });
    expect(read("Ask @lin.amo", [X, named]).veto).toBe(true);
  });
});

describe("A7.6 co: the owner-key occurrence must not be an occurrence of the name key it narrows", () => {
  test("review discrepancy 4: `Ask Amo` → `Amo`, two history Amos, one's owner also named Amo — still ambiguous", () => {
    const lin = agent("L1", "Amo", "amo", { ownerId: "L", ownerName: "Amo", ownerHandle: "lin" }, { history: true });
    const bea = agent("B1", "Amo", "amo", BEA, { history: true });
    expect(summary(clarified(["Ask Amo"], ["Amo"], [lin, bea], ["L1", "B1"]).decision)).toBe("ambiguous many [B1,L1]");
    // The same in one turn: the owner typed once is the name.
    expect(summary(resolveText("Ask Amo", [X, lin, bea], judge()).decision)).toBe("ambiguous many [B1,L1]");
    // Integration part 3, item 1: an owner whose key IS the shared name makes the narrowing undecidable — Bea's key apart from the name no
    // longer narrows while Lin's owner is called Amo (was "selected B1").
    expect(summary(clarified(["Ask Amo"], ["Bea's"], [lin, bea], ["L1", "B1"]).decision)).toBe("ambiguous many [B1,L1]");
    // With no owner called like the twins, an owner key apart from the name still narrows.
    const lin2 = agent("L1", "Amo", "amo", { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" }, { history: true });
    expect(summary(clarified(["Ask Amo"], ["Bea's"], [lin2, bea], ["L1", "B1"]).decision)).toBe("selected B1 by name WEAK");
  });
});

describe("R-f: the earlier turn's keys denote by the mapping stored with the ask-back only", () => {
  test("review discrepancy 5: `Ask North and South` → owner-only `Ann`; another of Ann's Agents is called North since — the stored North is the original id", () => {
    const n = agent("N", "North", "n", ANN, { stored: keysOf({ name: "North", handle: "ann.n", ownerName: "Ann", ownerHandle: "ann" }) });
    const s = agent("S", "South", "s", ANN, { stored: keysOf({ name: "South", handle: "ann.s", ownerName: "Ann", ownerHandle: "ann" }) });
    const newcomer = agent("A3", "North", "c", ANN);
    const got = clarified(["Ask North and South"], ["Ann"], [n, s, newcomer], ["N", "S"], { "name:south": "fail" });
    expect(got.asked.map((k) => [k.key, k.ids])).toEqual([
      ["north", ["N"]],
      ["south", ["S"]],
    ]);
    expect(summary(got.decision)).toBe("selected N by name STRONG");
  });

  test("in the reply, a current name is read in W: the newcomer typed there is a candidate", () => {
    const n = agent("N", "Polaris", "n", ANN, { stored: keysOf({ name: "North", handle: "ann.n", ownerName: "Ann", ownerHandle: "ann" }) });
    const s = agent("S", "South", "s", ANN, { stored: keysOf({ name: "South", handle: "ann.s", ownerName: "Ann", ownerHandle: "ann" }) });
    const newcomer = agent("A3", "North", "c", ANN);
    expect(summary(clarified(["Ask North and South"], ["North"], [n, s, newcomer], ["N", "S"]).decision)).toBe("ambiguous many [A3,N]");
  });
});

describe("A8: `who` in a clarification is the key as typed at its first occurrence across the judged turns", () => {
  test("the first occurrence, tainted or not", () => {
    const lin = agent("L1", "Amo", "amo", LIN, { history: true });
    const bea = agent("B1", "Amo", "amo", BEA, { history: true });
    const got = clarified(["ask x-AMO"], ["Lin's Amo"], [lin, bea], ["L1", "B1"]);
    expect(got.asked.map((k) => k.who)).toEqual(["AMO"]);
    // An ordinary turn: the first untainted (A6).
    expect(resolveText("ask x-AMO or Amo", [X, lin], judge()).asked.map((k) => k.who)).toEqual(["Amo"]);
  });
});

describe("A8: a selected Agent outside S — the failed handle and eligibility come first (A7.8, A7.9), as for any selection", () => {
  test("an outsider not eligible is `whose`; one eligible is asked about", () => {
    const lin = agent("L1", "Amo", "amo", LIN, { history: true });
    const bea = agent("B1", "Amo", "amo", BEA, { history: true });
    // An Agent named bare with no relationship (no friend, no live row, no history): not eligible by name. (P1 fix round 1, E: a friend's
    // Agent by a unique name is eligible now — this row was a friend's; it is a stranger's since.)
    const friends = agent("K1", "团子", "tz", { ownerId: "K", ownerName: "Kai", ownerHandle: "kai" });
    expect(summary(clarified(["问问Amo"], ["算了，问问团子"], [lin, bea, friends], ["L1", "B1"]).decision)).toBe("whose not_eligible [K1]");
    // A friend's Agent by a unique name: eligible (E), asked about as an outsider.
    const friendsNow = agent("K1", "团子", "tz", { ownerId: "K", ownerName: "Kai", ownerHandle: "kai" }, { friend: true });
    expect(summary(clarified(["问问Amo"], ["算了，问问团子"], [lin, bea, friendsNow], ["L1", "B1"]).decision)).toBe("ambiguous outside [K1]");
    // The same Agent with history: eligible by name, asked about as an outsider.
    const known = agent("K1", "团子", "tz", { ownerId: "K", ownerName: "Kai", ownerHandle: "kai" }, { friend: true, history: true });
    expect(summary(clarified(["问问Amo"], ["算了，问问团子"], [lin, bea, known], ["L1", "B1"]).decision)).toBe("ambiguous outside [K1]");
    const own = agent("A2", "团子", "tz", ANN);
    expect(summary(clarified(["问问Amo"], ["算了，问问团子"], [lin, bea, own], ["L1", "B1"]).decision)).toBe("ambiguous outside [A2]");
  });
});
