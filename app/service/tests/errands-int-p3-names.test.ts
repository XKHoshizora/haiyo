import { describe, expect, test } from "vitest";
import { type Decision, resolveText, type Row, type Verdict } from "../src/errands/resolve.ts";

/**
 * Errands, integration part 3, item 1 (final review B-i, Part 2.3 first half): same-named Agents whose owner is called like them. A7.6 as
 * written — `co(Y, k)` holds when an untainted occurrence of an owner key of Y's owner is DISJOINT from some occurrence of `k` (the
 * occurrence-pair rule) — and, whenever an owner's key equals (after the fold) the key of the same-named Agents being narrowed, the
 * narrowing is undecidable: ask back.
 */

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "Ann", ownerHandle: "ann" };
const AMO: Owner = { ownerId: "M", ownerName: "Amo", ownerHandle: "amoh" };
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
    friend: true,
    rowLive: false,
    history: true,
    comemberOnly: false,
    ...flags,
  };
}
const X = agent("X", "小助", "xa", ANN, { self: true, friend: false, history: false });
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

describe("item 1: same-named Agents whose owner has the same name ask back", () => {
  const m = agent("M1", "Amo", "amo", AMO);
  const b = agent("B1", "Amo", "amo", BEA);

  test("the review's case: 'Ask Amo's Amo to meet Bea' → ask back, never Bea's Agent", () => {
    expect(summary(resolveText("Ask Amo's Amo to meet Bea", [X, m, b], pass).decision)).toBe("ambiguous many [B1,M1]");
  });

  test("an owner key equal to the twins' key makes the narrowing undecidable: 'Ask Bea's Amo' asks back too", () => {
    expect(summary(resolveText("Ask Bea's Amo", [X, m, b], pass).decision)).toBe("ambiguous many [B1,M1]");
    expect(summary(resolveText("让Bea的Amo问问", [X, m, b], pass).decision)).toBe("ambiguous many [B1,M1]");
  });

  test("the occurrence-pair rule: an owner occurrence inside one occurrence of the name counts when it is disjoint from another", () => {
    // Owner 阿默家 (no equal key); the name 阿默家宝 holds the owner key; typed twice, the owner occurrence in the first is disjoint from the
    // second occurrence of the name → co holds for 阿默家's Agent alone.
    const J: Owner = { ownerId: "J", ownerName: "阿默家", ownerHandle: "amojia" };
    const j = agent("J1", "阿默家宝", "bao", J);
    const l = agent("L1", "阿默家宝", "bao", { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" });
    expect(summary(resolveText("问阿默家宝", [X, j, l], pass).decision)).toBe("ambiguous many [J1,L1]");
    expect(summary(resolveText("问阿默家宝，就是阿默家宝", [X, j, l], pass).decision)).toBe("selected J1 by name WEAK");
  });

  test("a single Agent called like its owner, typed once, is still the name and not its owner: no first contact by name", () => {
    const only = agent("M2", "Amo", "amo", AMO, { history: false });
    // P1 fix round 1, E: a friend's Agent whose name is unique among the candidates is eligible by its name alone (WEAK) — no longer
    // `whose`; the one occurrence is still the name and not its owner (no `co`: the same outcome as by uniqueness alone).
    expect(summary(resolveText("Ask Amo", [X, only], pass).decision)).toBe("selected M2 by name WEAK");
    expect(summary(resolveText("Ask Amo's Amo", [X, only], pass).decision)).toBe("selected M2 by name WEAK");
  });
});
