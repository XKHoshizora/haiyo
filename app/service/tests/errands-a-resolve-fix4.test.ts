import { describe, expect, test } from "vitest";
import { recordKeys, recordOf } from "../src/errands/askback.ts";
import { type Decision, fold, keysOf, namedByStoredKeys, read, resolveText, type Row, unreadableNamed, type Verdict } from "../src/errands/resolve.ts";

/**
 * Errands, lane A, fix round 4 (the re-review of the resolver fix): B-i, co-occurrence as the rulings say — with same-named Agents EVERY
 * owner whose key occurs (an occurrence that is not the name itself) is counted, more than one asks back; B-ii, the ask-back record of
 * every version this branch ever stored is read, or refused.
 */

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "Ann", ownerHandle: "ann" };
const BEA: Owner = { ownerId: "B", ownerName: "Bea", ownerHandle: "bea" };
const AMOJIA: Owner = { ownerId: "J", ownerName: "阿默家", ownerHandle: "amojia" };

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
    fresh: false,
    friend: false,
    rowLive: false,
    history: false,
    comemberOnly: false,
    ...flags,
  };
}
const X = agent("X", "小助", "xa", ANN, { self: true });
const pass = (): Verdict => "pass";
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

describe("B-i: every owner whose key occurs is counted", () => {
  const j = agent("J1", "阿默", "amo", AMOJIA, { history: true });
  const b = agent("B1", "阿默", "amo", BEA, { history: true });

  test("the re-review's case: 「问阿默家的阿默，也提到Bea」 with twins of 阿默家 and Bea → both owners occur → ask back (never Bea)", () => {
    expect(summary(resolveText("问阿默家的阿默，也提到Bea", [X, j, b], pass).decision)).toBe("ambiguous many [B1,J1]");
  });

  test("an owner key that contains the name still counts; one owner alone narrows to its Agent", () => {
    expect(summary(resolveText("问阿默家的阿默", [X, j, b], pass).decision)).toBe("selected J1 by name WEAK");
    expect(summary(resolveText("问Bea的阿默", [X, j, b], pass).decision)).toBe("selected B1 by name WEAK");
  });

  test("an owner whose key equals the twins' name makes the narrowing undecidable (integration part 3, item 1): every such sentence asks back", () => {
    const named: Owner = { ownerId: "L", ownerName: "Amo", ownerHandle: "lin" };
    const l = agent("L1", "Amo", "amo", named, { history: true });
    const bea = agent("B2", "Amo", "amo", BEA, { history: true });
    expect(summary(resolveText("Ask Amo", [X, l, bea], pass).decision)).toBe("ambiguous many [B2,L1]");
    // Was "selected B2" (the owner key "Amo" read as the name only): every "Amo" is also the owner Amo typed — which was meant cannot be read.
    expect(summary(resolveText("Ask Bea's Amo", [X, l, bea], pass).decision)).toBe("ambiguous many [B2,L1]");
    // The handle decides when the shared name's own key is not passed (`amo` inside `@bea.amo` is a judged name key too).
    const handleOnly = (k: { kind: string }): Verdict => (k.kind === "handle" ? "pass" : "fail");
    expect(summary(resolveText("Ask @bea.amo", [X, l, bea], handleOnly).decision)).toBe("selected B2 by handle STRONG");
    expect(summary(resolveText("Ask @bea.amo", [X, l, bea], pass).decision)).toBe("ambiguous many [B2,L1]");
  });
});

describe("B-iii: what a clarification names by the ask-back's stored keys, and whether the decision can read it", () => {
  const LIN: Owner = { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" };
  const north = agent("N", "North", "n", LIN);
  const south = agent("S", "South", "s", BEA);
  const stored = [
    { id: "N", keys: keysOf(north) },
    { id: "S", keys: keysOf(south) },
  ];
  const parts = ["Ask North and South", "Ask North"];
  const replyAt = fold(parts).partAt[1]!;
  const rowsWith = (...rows: Row[]) => read(parts, [X, ...rows.map((r) => ({ ...r, stored: keysOf(r) }))]);

  test("named by the stored keys whether or not the Agent is in the rows; by an owner key too", () => {
    expect(namedByStoredKeys(rowsWith(south), replyAt, stored)).toEqual(["N"]);
    expect(namedByStoredKeys(read(["Ask North and South", "Lin's one"], [X]), fold(["Ask North and South", "Lin's one"]).partAt[1]!, stored)).toEqual(["N"]);
  });

  test("unreadable: gone from the rows, or out of the circle with no handle of its typed in the reply; readable otherwise", () => {
    expect(unreadableNamed(rowsWith(south), replyAt, ["N"])).toEqual(["N"]);
    expect(unreadableNamed(rowsWith(north, south), replyAt, ["N"])).toEqual([]);
    expect(unreadableNamed(rowsWith({ ...north, circle: false }, south), replyAt, ["N"])).toEqual(["N"]);
    const byHandle = ["Ask North and South", "Ask @lin.n"];
    expect(unreadableNamed(read(byHandle, [X, { ...north, circle: false, stored: keysOf(north) }, south]), fold(byHandle).partAt[1]!, ["N"])).toEqual([]);
  });
});

describe("B-ii: every record version this branch stored", () => {
  /** A v1 record exactly as 123d53e1's `storeRecord` wrote it: chunk numbers zero-padded to 3 digits, no `mapped`, keys without `who`/`score`. */
  function v1Keys(id: string, record: unknown): string[] {
    const encoded = Buffer.from(JSON.stringify(record), "utf8").toString("base64url");
    const keys: string[] = [];
    for (let i = 0, n = 0; i < encoded.length || n === 0; i += 1500, n++) keys.push(`errand-ask:${id}:${String(n).padStart(3, "0")}:${encoded.slice(i, i + 1500)}`);
    return keys;
  }
  const ID = "00000000-0000-4000-8000-000000000001";
  const keysN = { name: "north", handle: "@lin.n", ownerName: "lin", ownerHandle: "@lin" };
  const keysS = { name: "south", handle: "@bea.s", ownerName: "bea", ownerHandle: "@bea" };

  test("a v1 record is read: S with its stored keys, no mapping besides S, the keys' who and score empty", () => {
    const v1 = {
      v: 1,
      reason: "many",
      strong: null,
      saidSha256: "0".repeat(64),
      turns: 1,
      asked: [
        { id: "N", keys: keysN },
        { id: "S", keys: keysS },
      ],
      keys: [{ kind: "name", key: "north", verdict: "pass", ids: ["N"] }],
    };
    const got = recordOf(ID, v1Keys(ID, v1));
    expect(got).toEqual({
      v: 2,
      reason: "many",
      strong: null,
      saidSha256: "0".repeat(64),
      turns: 1,
      asked: [
        { id: "N", keys: keysN },
        { id: "S", keys: keysS },
      ],
      mapped: [],
      keys: [{ kind: "name", key: "north", who: "", verdict: "pass", score: null, ids: ["N"] }],
    });
  });

  test("a v2 record reads back as written; a record of a version never stored, or not well formed, is refused (null)", () => {
    const v2 = { v: 2 as const, reason: "many" as const, strong: null, saidSha256: "1".repeat(64), turns: 1, asked: [{ id: "N", keys: keysN }], mapped: [{ id: "S", keys: keysS }], keys: [] };
    expect(recordOf(ID, recordKeys(ID, v2))).toEqual(v2);
    expect(recordOf(ID, v1Keys(ID, { ...v2, v: 3 }))).toBeNull();
    expect(recordOf(ID, v1Keys(ID, { v: 1, reason: "many", asked: [{ id: "N" }] }))).toBeNull();
    expect(recordOf(ID, v1Keys(ID, { v: 2, reason: "many", asked: [{ id: "N", keys: keysN }], mapped: "x" }))).toBeNull();
  });
});
