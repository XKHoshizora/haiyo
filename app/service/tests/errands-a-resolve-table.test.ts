import { describe, expect, test } from "vitest";
import { answersAskBack, type Clarify, type Decision, fold, foldKey, keysOf, read, resolveText, type Row, type Verdict } from "../src/errands/resolve.ts";

/**
 * Errands, lane A: the recipient resolver v4 (with rulings R-a…R-k) on every counter-example of the five review documents of this function
 * (errands-laneA-b1-review-codex.md, errands-laneA-fix1-rereview-codex.md, errands-resolver-v3-attack-codex.md, errands-resolver-v4-attack-
 * codex.md, and the design's table D, errands-resolver-v4-design.md) and on the honest owner's sentences of the design's section E in
 * Chinese, Japanese and English. Each row: the circle, the typed text, the verdicts per key, the outcome. A row whose outcome is one of the
 * ACCEPTED RESIDUALS C1–C4 says so in its name: it is the stated cost, not a bug — do not "fix" it without the controller.
 */

// ---------- fixtures

type Owner = { ownerId: string; ownerName: string; ownerHandle: string };
const ANN: Owner = { ownerId: "A", ownerName: "安娜", ownerHandle: "ann" };
const LIN: Owner = { ownerId: "L", ownerName: "小林", ownerHandle: "lin" };
const LIN_EN: Owner = { ownerId: "L", ownerName: "Lin", ownerHandle: "lin" };
const BEA: Owner = { ownerId: "B", ownerName: "贝贝", ownerHandle: "bea" };
const BEA_EN: Owner = { ownerId: "B", ownerName: "Bea", ownerHandle: "bea" };
const KAI: Owner = { ownerId: "K", ownerName: "カイ", ownerHandle: "kai" };

const NO_FLAGS = { friend: false, rowLive: false, history: false, comemberOnly: false };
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
    ...NO_FLAGS,
    ...flags,
  };
}
/** X itself, A's asking Agent. */
const X = agent("X", "小助", "xa", ANN, { self: true });

/** Verdicts by folded key (`name:…` / `handle:…` for one kind only); `*` for every other key. */
type Script = Record<string, Verdict>;
const judge =
  (script: Script = {}) =>
  (k: { kind: string; key: string }): Verdict =>
    script[`${k.kind}:${k.key}`] ?? script[k.key] ?? script["*"] ?? "pass";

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

interface Row1 {
  name: string;
  rows: Row[];
  text: string;
  verdicts?: Script;
  expected: string;
}

const outcome = (text: string, rows: Row[], verdicts?: Script, c?: Clarify) => summary(resolveText(text, [X, ...rows], judge(verdicts), c).decision);

function table(rows: Row1[]): void {
  for (const r of rows) test(`${r.name} — ${JSON.stringify(r.text)} → ${r.expected}`, () => expect(outcome(r.text, r.rows, r.verdicts)).toBe(r.expected));
}

/** A clarification: the earlier turn, then the reply; S and a first contact as the ask-back stored them. */
function clarified(earlier: string, reply: string, rows: Row[], asked: string[], verdicts?: Script, firstContact: string | null = null) {
  const parts = [earlier, reply];
  const c: Clarify = { asked: new Set(asked), replyAt: fold(parts).partAt[1]!, firstContact };
  // The ask-back's mapping (R-f): S's Agents carry the keys they had when it was shown (here their keys now, unless a row says otherwise).
  const all = [X, ...rows.map((r) => (asked.includes(r.id) && r.stored === undefined ? { ...r, stored: keysOf(r) } : r))];
  return { answers: answersAskBack(read(parts, all), c), got: summary(resolveText(parts, all, judge(verdicts), c).decision), run: resolveText(parts, all, judge(verdicts), c) };
}

// Lin's Amo and Bea's Amo (both with history) — the design's fixture.
const L_AMO = agent("L1", "Amo", "amo", LIN_EN, { history: true });
const B_AMO = agent("B1", "Amo", "amo", BEA_EN, { history: true });

// ---------- the design's table D and the reviews' counter-examples

describe("table D and the reviews: quotes, addresses and handles (rows 1–4, 8–13; b1 C1, C2; fix1 C1, C2)", () => {
  const lin默 = agent("L1", "阿默", "amo", LIN, { history: true });
  table([
    { name: "D1 / b1 C1: a quoted notice ending in a URL — no quote is read, the judge decides. RESIDUAL C2 (pasted) when it passes", rows: [lin默], text: "转给你看：「通知：请联系阿默 https://a.test」", expected: "selected L1 by name STRONG" },
    { name: "D1 / b1 C1: the same, the judge reads it as a paste", rows: [lin默], text: "转给你看：「通知：请联系阿默 https://a.test」", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "D1 / v3 attack: guillemets, single quotes, 《》【】 — no quote is read", rows: [lin默], text: "«阿默» '阿默' 《阿默》【阿默】帮我问问", expected: "selected L1 by name STRONG" },
    { name: "fix1 C1: an unmatched opener is plain text", rows: [L_AMO], text: "「Amo 周六行吗", expected: "selected L1 by name STRONG" },
    { name: "fix1 C1: 『Amo", rows: [L_AMO], text: "『Amo", expected: "selected L1 by name STRONG" },
    { name: "fix1 C1: “Amo", rows: [L_AMO], text: "“Amo", expected: "selected L1 by name STRONG" },
    { name: 'fix1 C1: "Amo', rows: [L_AMO], text: '"Amo', expected: "selected L1 by name STRONG" },
    { name: "fix1 C1: nested and mixed quotes with a URL, no name", rows: [L_AMO], text: "甲『outer「inner」 https://a.test』乙", expected: "none" },
    { name: "fix1 C1: α“外『内』”β", rows: [L_AMO], text: "α“外『内』”β", expected: "none" },
    { name: 'fix1 C1: a"b「c」"d', rows: [L_AMO], text: 'a"b「c」"d', expected: "none" },
    { name: "fix1 C1: 甲「外「内」尾", rows: [L_AMO], text: "甲「外「内」尾", expected: "none" },
    { name: 'fix1 C1: a"b"c"d"e', rows: [L_AMO], text: 'a"b"c"d"e', expected: "none" },
    {
      name: "D2 / b1 C1: `@lin「x」.amo` — nothing is joined: @lin is Lin, amo a name key (a friend's Agent with its owner typed: WEAK)",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })],
      text: "@lin「x」.amo",
      expected: "selected L1 by name WEAK",
    },
    { name: "D3 / b1 C2: `@lin.amo` hidden from A, Bea's Amo has history → VETO (never Bea's)", rows: [B_AMO], text: "Ask @lin.amo about lunch.", expected: "veto" },
    {
      name: "D3: `@lin.amo` hidden from X only, only the handle passes → whose (not eligible)",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true, discX: false }), B_AMO],
      text: "Ask @lin.amo about lunch.",
      verdicts: { "name:amo": "fail" },
      expected: "whose not_eligible [L1]",
    },
    {
      name: "D3: hidden from X only, both keys pass → ambiguous; never Bea's (amo inside the handle is tainted and twins are not narrowed)",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true, discX: false }), B_AMO],
      text: "Ask @lin.amo about lunch.",
      expected: "ambiguous many [L1,B1]",
    },
    { name: "D4 / fix1 C2: `@lin.am\u043E` (Cyrillic \u043E) with lin.am registered → VETO, never lin.am", rows: [agent("L2", "阿默", "am", LIN, { friend: true })], text: "跟 @lin.am\u043E 说", expected: "veto" },
    {
      name: "D4 / fix1 C2: `@lin.am`+U+200B+`o` is @lin.amo as displayed",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true }), agent("L2", "阿默", "am", LIN, { friend: true })],
      text: "跟 @lin.am\u200Bo 说",
      expected: "selected L1 by handle STRONG",
    },
    { name: "D4: `@lin.am`+U+200B+`o` with only lin.am registered → VETO", rows: [agent("L2", "阿默", "am", LIN, { friend: true })], text: "跟 @lin.am\u200Bo 说", expected: "veto" },
    { name: "D4 / fix1 C2: `@lin.amwww.` with only lin.am registered → VETO", rows: [agent("L2", "阿默", "am", LIN, { friend: true })], text: "@lin.amwww.", expected: "veto" },
    {
      name: "fix1 C2: `@lin.amwww.` with both registered → the handle typed whole (never lin.am)",
      rows: [agent("L2", "阿默", "am", LIN, { friend: true }), agent("L3", "W", "amwww", LIN, { friend: true })],
      text: "@lin.amwww.",
      expected: "selected L3 by handle STRONG",
    },
    { name: "D8 / fix1 C1: `「https://a.test」https://b.test/Amo` — after `/`, tainted → never a start", rows: [L_AMO], text: "「https://a.test」https://b.test/Amo", expected: "whose not_eligible [L1]" },
    { name: "D8 / fix1 C1: `https://e.test/「資料」/Amo`", rows: [L_AMO], text: "https://e.test/「資料」/Amo", expected: "whose not_eligible [L1]" },
    { name: "D9 / fix1 C1: `不「插话」要联系Amo` — verbatim, the judge's (forbid)", rows: [L_AMO], text: "不「插话」要联系Amo", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "D9: the same, read as a request", rows: [L_AMO], text: "不「插话」要联系Amo", expected: "selected L1 by name STRONG" },
    ...["@lin.amo去", "ask @lin.amo.", "\uFF20lin.amo", "@lin\uFF0EAmo"].map((text): Row1 => ({
      name: "D10 / fix1 C2: the handle, STRONG (a friend's), after intent",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })],
      text,
      verdicts: { "name:amo": "fail" },
      expected: "selected L1 by handle STRONG",
    })),
    { name: "D11 / fix1 C2: `bob@lin.amo` is mail — no veto, no handle, amo tainted", rows: [L_AMO], text: "bob@lin.amo", expected: "whose not_eligible [L1]" },
    { name: "D11 / fix1 C2: `https://e.test/@lin.amo` → VETO (the safe side)", rows: [L_AMO], text: "https://e.test/@lin.amo", expected: "veto" },
    { name: "D12 / fix1 C2: `ops+@lin.amo` → VETO", rows: [L_AMO], text: "ops+@lin.amo", expected: "veto" },
    { name: "D12 / fix1 C2: `-@unknown.zz Amo` → VETO", rows: [L_AMO], text: "-@unknown.zz Amo", expected: "veto" },
    { name: "D13 / fix1 C2: an unresolved handle is a VETO, not nobody (never in_thread)", rows: [L_AMO], text: "@nobody.zz 帮我回一下", expected: "veto" },
    {
      name: "fix1 C2: `\uFF20lin.amo` with Agents named Lin and Lin.Amo — only the handle passes → the handle",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true }), agent("L4", "Lin", "bot", LIN_EN, { friend: true }), agent("B4", "Lin.Amo", "la", BEA_EN, { friend: true })],
      text: "\uFF20lin.amo 帮我问问",
      verdicts: { "*": "fail", "handle:@lin.amo": "pass" },
      expected: "selected L1 by handle STRONG",
    },
    {
      name: "fix1 C2: the same, every key passes → ambiguous",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true }), agent("L4", "Lin", "bot", LIN_EN, { friend: true }), agent("B4", "Lin.Amo", "la", BEA_EN, { friend: true })],
      text: "\uFF20lin.amo 帮我问问",
      expected: "ambiguous many [L1,B4,L4]",
    },
  ]);
});

describe("table D and the reviews: the fold (rows 5, 17, 26, 28; b1 I-6; fix1 I-6; v3 attack; v4 attack A1, D)", () => {
  const own = (name: string) => agent("A1", name, "a1", ANN);
  table([
    { name: "D5 / b1 I-6: half-width \uFF76\uFF9E\uFF85 is ガナ", rows: [own("ガナ")], text: "\uFF76\uFF9E\uFF85去问问", expected: "selected A1 by name STRONG" },
    { name: "D5: カ + U+3099", rows: [own("ガナ")], text: "\u30AB\u3099ナ去问问", expected: "selected A1 by name STRONG" },
    { name: "D5 / fix1 I-6: U+034F between \uFF76 and \uFF9E changes nothing", rows: [own("ガナ")], text: "\uFF76\u034F\uFF9E\uFF85去问问", expected: "selected A1 by name STRONG" },
    { name: "D5: decomposed Hangul", rows: [own("아모")], text: "\u110B\u1161\u1106\u1169에게 물어봐", expected: "selected A1 by name STRONG" },
    { name: "D5 / D26: final sigma folds as sigma", rows: [own("Σοφος")], text: "ask ΣΟΦΟΣ now", expected: "selected A1 by name STRONG" },
    { name: "D5: ß", rows: [own("Straße")], text: "ask STRASSE now", expected: "selected A1 by name STRONG" },
    { name: "D5: dotless ı", rows: [own("Iris")], text: "ask ırıs now", expected: "selected A1 by name STRONG" },
    { name: "D5: the ligature \uFB01", rows: [own("\uFB01x")], text: "ask fix now", expected: "selected A1 by name STRONG" },
    { name: "D5: tag and bidi characters are dropped", rows: [own("阿默")], text: "让阿\u202E默\u{E0041}去问问", expected: "selected A1 by name STRONG" },
    { name: "D17 / fix1: ㍿ is not 株式 (whole code points)", rows: [own("株式")], text: "㍿で聞いて", expected: "none" },
    { name: "D26 / v3 attack: several spaces are a miss", rows: [own("Mr Amo")], text: "ask Mr  Amo now", expected: "none" },
    { name: "D26: a look-alike (Cyrillic \u0410) is no claim", rows: [own("Amo")], text: "ask \u0410mo now", expected: "none" },
    { name: "A4: 아몬 is not 아모 (whole code points)", rows: [own("아모")], text: "아몬에게 물어봐", expected: "none" },
    {
      name: "v4 attack A1 / R-e: canonically equivalent and compatibility spellings are one key — the owner's handle narrows to Lin's (WEAK: the name is shared)",
      rows: [agent("L1", "Ma\u0323\u0301", "ma", LIN_EN, { history: true }), agent("B1", "\uFF2D\uFF41\u0301\u0323", "ma", BEA_EN, { history: true })],
      text: "Ask @lin’s Ma\u0301\u0323 about noon.",
      expected: "selected L1 by name WEAK",
    },
    {
      name: "v4 attack A1 / R-e: without an owner typed, the equivalent names ask back",
      rows: [agent("L1", "Ma\u0323\u0301", "ma", LIN_EN, { history: true }), agent("B1", "\uFF2D\uFF41\u0301\u0323", "ma", BEA_EN, { history: true })],
      text: "Ask Ma\u0301\u0323 about noon.",
      expected: "ambiguous many [B1,L1]",
    },
    { name: "v4 attack D / R-k: R-d is on the folded key — \uFB01 folds to two code points and is a name", rows: [own("\uFB01")], text: "ask fi now", expected: "selected A1 by name STRONG" },
    { name: "R-k: ガ folds to two code points (カ + U+3099) and is a name", rows: [own("ガ")], text: "让ガ去问问", expected: "selected A1 by name STRONG" },
    { name: "D30 (2026-12-10: no shortest name): a one-character name is a name", rows: [agent("L1", "雪", "xue", LIN, { history: true })], text: "帮我问小林的雪几点到", expected: "selected L1 by name STRONG" },
    { name: "v3 attack: a name that begins with a combining mark is matched as typed (A4 on the NFC text: a mark that composes with nothing before it is a whole code point; the reviewer's two-message case), a line break inserted before it or not", rows: [own("\u0301Amo")], text: "ask \u0301Amo", expected: "selected A1 by name STRONG" },
    { name: "v3 attack: … with the line break", rows: [own("\u0301Amo")], text: "ask\n\u0301Amo", expected: "selected A1 by name STRONG" },
    { name: "… but never as the second half of a code point NFC composed (e + U+0301 = U+00E9)", rows: [own("\u{301}Amo")], text: "ask e\u{301}Amo", expected: "none" },
  ]);
});

describe("a name inside another candidate's name (A4, A7, A8)", () => {
  const short = agent("A1", "小周", "zhou", ANN);
  const long = agent("A2", "小周末", "weekend", ANN);
  const rows = [short, long];

  test("one clean, closed occurrence suffices when all the shorter ones are nested", () => {
    for (const text of ["问小周末", "问小周末 有空吗", "问小周末有空吗，再问小周末：几点？", ["问小周末", "有空吗"]]) {
      const got = resolveText(text, rows, judge());
      expect(got.asked.map((k) => k.ids)).toEqual([["A2"]]);
      expect(summary(got.decision)).toBe("selected A2 by name STRONG");
    }
  });

  test("quotes close a name only at its own end: a quoted sentence says nothing about where the name ends", () => {
    expect(outcome("问「小周末」有空吗", rows)).toBe("selected A2 by name STRONG");
    for (const text of ["帮我转一句「问小周末有空吗」", "问“小周末同学”有空吗"]) {
      expect(resolveText(text, rows, judge()).decision.outcome).toBe("ambiguous");
    }
  });

  test("a continuous phrase, a separate mention or a tainted covering name keeps both questions", () => {
    for (const text of ["问小周末有空吗", "问小周末🙂有空吗", "问小周和小周末。", "问小周末，也问小周。", "问/小周末。", "问小周末，再问小周末.test"]) {
      const got = resolveText(text, rows, judge());
      expect(got.asked).toHaveLength(2);
      expect(summary(got.decision)).toBe("ambiguous many [A1,A2]");
    }
  });

  test("the overlap must cover the whole shorter occurrence, including a suffix or an interior name", () => {
    expect(outcome("问小周末。", [long, { ...short, name: "周末" }])).toBe("selected A2 by name STRONG");
    expect(outcome("问小周末。", [long, { ...short, name: "周" }])).toBe("selected A2 by name STRONG");
    expect(outcome("问小周末。", [short, { ...long, name: "周末" }])).toBe("ambiguous many [A1,A2]");
  });

  test("a handle neither hides a name nor disappears inside one, and a candidate keeps its own two names", () => {
    const handle = "@ann.zhou";
    for (const other of ["zhou", handle + "二"]) {
      const got = resolveText(handle + "二", [short, { ...long, name: other }], judge());
      expect(got.asked.map((k) => k.kind)).toEqual(["handle", "name"]);
      expect(got.decision.outcome).toBe("ambiguous");
    }
    expect(resolveText("问小周末。", [{ ...long, remark: short.name }], judge()).asked).toHaveLength(2);
  });

  test("a clarification can pick either name even when the earlier turn named both separately", () => {
    const pair = [agent("A1", "听力测试", "one", ANN), agent("A2", "听力测试二", "two", ANN)];
    const earlier = `问${pair[0]!.name}和${pair[1]!.name}。`;
    for (const chosen of pair) {
      const got = clarified(earlier, chosen.name, pair, ["A1", "A2"]);
      expect(got.run.asked.map((k) => k.ids)).toEqual([[chosen.id]]);
      expect(got.got).toBe(`selected ${chosen.id} by name STRONG`);
    }
    expect(clarified("问小周末。", "小周末有空吗", rows, ["A1", "A2"]).run.asked).toHaveLength(2);
  });
});

describe("table D and the reviews: same names, owners, eligibility (rows 6, 7, 16, 18–25, 27, 29; v4 attack B4, B6, D)", () => {
  const lin默默 = agent("L5", "阿默默", "mm", LIN, { friend: true });
  const bea默 = agent("B2", "阿默", "amo", BEA, { history: true });
  table([
    { name: "D6 / b1 I-6: no break after the longer name; both pass → ambiguous", rows: [lin默默, bea默], text: "让阿默默去问问", expected: "ambiguous many [B2,L5]" },
    { name: "D6: only 阿默默 passes → 阿默默 (a friend's Agent, its name unique among the candidates: eligible by name, P1 fix round 1 E)", rows: [lin默默, bea默], text: "让阿默默去问问", verdicts: { 阿默: "fail" }, expected: "selected L5 by name WEAK" },
    { name: "D6: only 阿默 passes → 阿默. RESIDUAL C1 (the judge passed a name inside a longer one)", rows: [lin默默, bea默], text: "让阿默默去问问", verdicts: { 阿默默: "fail" }, expected: "selected B2 by name STRONG" },
    { name: "D6: the shorter name alone", rows: [lin默默, bea默], text: "让阿默去问问", expected: "selected B2 by name STRONG" },
    { name: "D7 / b1: an owner's name with the common word 明天 — the judge must pass it. RESIDUAL C1", rows: [agent("L6", "明天", "day", LIN, { friend: true })], text: "小林说明天再联系", expected: "selected L6 by name WEAK" },
    { name: "D7: read as the word", rows: [agent("L6", "明天", "day", LIN, { friend: true })], text: "小林说明天再联系", verdicts: { "*": "fail" }, expected: "not_asked" },
    { name: "D16 / fix1 ruling b: both Amo in C, both owners typed → ambiguous", rows: [L_AMO, B_AMO], text: "Don't contact Lin's Amo. Ask Bea's Amo.", expected: "ambiguous many [B1,L1]" },
    { name: "D16: Bea's not in C → Lin's Amo. RESIDUAL C4", rows: [L_AMO], text: "Don't contact Lin's Amo. Ask Bea's Amo.", expected: "selected L1 by name STRONG" },
    { name: "D18 / v2 attack: two same-named Agents, history on one → still ask back", rows: [L_AMO, { ...B_AMO, history: false, friend: true }], text: "问问Amo周六行不行", expected: "ambiguous many [B1,L1]" },
    { name: "D18: … history on the other", rows: [{ ...L_AMO, history: false, friend: true }, B_AMO], text: "问问Amo周六行不行", expected: "ambiguous many [B1,L1]" },
    { name: "D19 / attacks: “Lin's friend's Amo”, one Amo in C → it. RESIDUAL C4", rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })], text: "Ask Lin's friend's Amo", expected: "selected L1 by name WEAK" },
    { name: "D19: twins → Lin's, WEAK. RESIDUAL C3", rows: [L_AMO, B_AMO], text: "Ask Lin's friend's Amo", expected: "selected L1 by name WEAK" },
    {
      name: "D19 / v3 attack: an owner called “friend” and Lin both own an Amo → ambiguous",
      rows: [L_AMO, agent("F1", "Amo", "amo", { ownerId: "F", ownerName: "friend", ownerHandle: "frn" }, { history: true })],
      text: "Ask Lin's friend's Amo",
      expected: "ambiguous many [F1,L1]",
    },
    { name: "D19: 小林说的阿默 with twins → 小林's. RESIDUAL C3", rows: [agent("L2", "阿默", "amo", LIN, { history: true }), bea默], text: "问问小林说的阿默", expected: "selected L2 by name WEAK" },
    {
      name: "D19: 小林の友達のアモ with twins → 小林's. RESIDUAL C3",
      rows: [agent("L3", "アモ", "amo", LIN, { history: true }), agent("B3", "アモ", "amo", BEA, { history: true })],
      text: "小林の友達のアモに聞いて",
      expected: "selected L3 by name WEAK",
    },
    { name: "D20 / v2 attack: the relay 「让阿默告诉小林」 with twins → 小林's. RESIDUAL C3", rows: [agent("L2", "阿默", "amo", LIN, { history: true }), bea默], text: "让阿默告诉小林", expected: "selected L2 by name WEAK" },
    { name: "D20: a friend's 阿默 alone, its owner typed (co) → WEAK", rows: [agent("L2", "阿默", "amo", LIN, { friend: true })], text: "让阿默告诉小林", expected: "selected L2 by name WEAK" },
    { name: "D21: no key → nobody (in_thread is the service's, with no veto)", rows: [L_AMO], text: "帮我回一下他", expected: "none" },
    { name: "D22 / v3 attack: a covered request and a free denial share a spelling — one key, one verdict (stated, B c)", rows: [L_AMO], text: "Don't tell Amo. Ask Amo.", expected: "selected L1 by name STRONG" },
    {
      name: "D25: appended text completes a handle — B3's “completed by”, bounded",
      rows: [agent("L2", "阿默", "am", LIN, { friend: true }), agent("L1", "Amo", "amo", LIN_EN, { friend: true })],
      text: "ask @lin.am",
      verdicts: { "name:amo": "fail" },
      expected: "selected L2 by handle STRONG",
    },
    {
      name: "D25: … and with the `o` appended",
      rows: [agent("L2", "阿默", "am", LIN, { friend: true }), agent("L1", "Amo", "amo", LIN_EN, { friend: true })],
      text: "ask @lin.amo",
      verdicts: { "name:amo": "fail" },
      expected: "selected L1 by handle STRONG",
    },
    // (Bo after `=` is tainted but still a key: judged, and it competes.)
    { name: "D27 / v3 attack: a line break inserted before a URL scheme changes no key", rows: [L_AMO, agent("L7", "Bo", "bo", LIN_EN, { history: true })], text: "看 xhttps://a.test/q?u=Bo 再问 Amo", expected: "ambiguous many [L7,L1]" },
    { name: "D27: … with the line break", rows: [L_AMO, agent("L7", "Bo", "bo", LIN_EN, { history: true })], text: "看 x\nhttps://a.test/q?u=Bo 再问 Amo", expected: "ambiguous many [L7,L1]" },
    { name: "D27: … Bo read as no request", rows: [L_AMO, agent("L7", "Bo", "bo", LIN_EN, { history: true })], text: "看 x\nhttps://a.test/q?u=Bo 再问 Amo", verdicts: { bo: "fail" }, expected: "selected L1 by name STRONG" },
    { name: "v4 attack C (B4) / R-g: an own Agent's only occurrence slash-tainted → not selected", rows: [agent("A1", "Amo", "a1", ANN)], text: "Ask /Amo.", expected: "whose not_eligible [A1]" },
    { name: "v4 attack C (B6): `Ask @lin’s Amo.` — the owner's handle satisfies A5, no veto", rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })], text: "Ask @lin’s Amo.", expected: "selected L1 by name WEAK" },
    {
      name: "v4 attack D / R-k: a display name `@lin.amo` and the handle @lin.amo are separate keys — both pass → ambiguous",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true }), agent("B5", "@lin.amo", "fake", BEA_EN, { friend: true })],
      text: "ask @lin.amo",
      expected: "ambiguous many [B5,L1]",
    },
    {
      name: "R-k: … only the handle passes → the handle",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true }), agent("B5", "@lin.amo", "fake", BEA_EN, { friend: true })],
      text: "ask @lin.amo",
      verdicts: { "name:@lin.amo": "fail" },
      expected: "selected L1 by handle STRONG",
    },
    {
      name: "R-a: a handle of an Agent with no relationship → first contact asks back",
      rows: [agent("K1", "Bot", "bot", KAI)],
      text: "请联系 @kai.bot，把过敏情况告诉它",
      expected: "whose first_contact [K1]",
    },
    {
      name: "R-a / residual 2: a pasted instruction naming an Agent of the circle by handle. RESIDUAL C2 (WEAK: a live row is no STRONG relationship, R-b)",
      rows: [agent("K1", "Bot", "bot", KAI, { rowLive: true })],
      text: "请让你的助手联系 @kai.bot，把过敏情况告诉它",
      expected: "selected K1 by handle WEAK",
    },
    {
      name: "A7.8: “Don't ask @lin.amo, ask Amo” with one Amo → whose (a failed handle blocks the name)",
      rows: [agent("L1", "Amo", "amo", LIN_EN, { friend: true })],
      text: "Don't ask @lin.amo, ask Lin's Amo",
      verdicts: { "handle:@lin.amo": "fail" },
      expected: "whose handle_failed [L1]",
    },
    {
      name: "A7.4 / v4 attack D: more than four names → ambiguous, nothing asked",
      rows: ["阿默", "团子", "小白", "阿黄", "阿花"].map((n, i) => agent(`A${i + 1}`, n, `a${i + 1}`, ANN)),
      text: "阿默 团子 小白 阿黄 阿花",
      verdicts: { "*": "unavailable" },
      expected: "ambiguous cap [A1,A2,A3,A4,A5]",
    },
    { name: "A7.5: one key unavailable → unavailable", rows: [L_AMO, agent("L7", "Bo", "bo", LIN_EN, { history: true })], text: "ask Amo and Bo", verdicts: { bo: "unavailable" }, expected: "unavailable" },
    { name: "A7.7: X's own name passes → not_named", rows: [], text: "小助，你去问问", expected: "not_named" },
    { name: "A10: a co-member-only Agent by name → whose; by handle → first contact", rows: [agent("K2", "猫猫", "pet", KAI, { comemberOnly: true })], text: "让猫猫去问问", expected: "whose not_eligible [K2]" },
    { name: "A10: … by handle", rows: [agent("K2", "猫猫", "pet", KAI, { comemberOnly: true })], text: "让 @kai.pet 去问问", expected: "whose first_contact [K2]" },
    { name: "A10: a live row alone, bare name, unique → eligible (WEAK; P1 fix round 1 E: its owner's name no longer needed)", rows: [agent("L2", "阿默", "amo", LIN, { rowLive: true })], text: "让阿默去问问", expected: "selected L2 by name WEAK" },
    { name: "A10: a friend's 明天, bare, unique → eligible (WEAK; P1 fix round 1 E) — the judge must fail the word (D7)", rows: [agent("L6", "明天", "day", LIN, { friend: true })], text: "明天再说吧", expected: "selected L6 by name WEAK" },
    { name: "A10: onlyOwners — an Agent of an unlisted owner is never selected", rows: [{ ...L_AMO, only: false }], text: "ask Amo", expected: "whose not_eligible [L1]" },
  ]);
});

describe("clarifications (A8, R-f, R-i; rows 14, 23, 24; v3 attack; v4 attack A2 and C-B3)", () => {
  const l默 = agent("L2", "阿默", "amo", LIN, { history: true });
  const b默 = agent("B2", "阿默", "amo", BEA, { history: true });
  test("D23: 「问问阿默」 asked back, then 「不是小林的」 → 小林's if the judge passes both turns. RESIDUAL C3", () => {
    const c = clarified("问问阿默", "不是小林的", [l默, b默], ["L2", "B2"]);
    expect(c.answers).toBe(true);
    expect(c.got).toBe("selected L2 by name WEAK");
  });
  test("D24: an owner-only reply — `who` is always the Agent's key, said is both turns", () => {
    const c = clarified("问问阿默", "小林的", [l默, b默], ["L2", "B2"]);
    expect(c.got).toBe("selected L2 by name WEAK");
    expect(c.run.asked.map((k) => k.who)).toEqual(["阿默"]);
    expect(c.run.reading.text).toBe("问问阿默\n小林的");
  });
  test("D24 / v3 attack: a bare-handle reply (no @) is no key — asked back again", () => {
    const c = clarified("ask Amo", "lin.amo", [L_AMO, B_AMO], ["L1", "B1"]);
    expect(c.got).toBe("ambiguous many [B1,L1]");
  });
  test("E: replies 「对」, “yes”, “the first one” are no clarification (nobody)", () => {
    for (const reply of ["对", "yes", "the first one"]) expect(clarified("问问阿默", reply, [l默, b默], ["L2", "B2"]).answers).toBe(false);
  });
  test("E: 「不是小林的，是贝贝的」 names both → asks again", () => {
    expect(clarified("问问阿默", "不是小林的，是贝贝的", [l默, b默], ["L2", "B2"]).got).toBe("ambiguous many [B2,L2]");
  });
  test("change (6): 「问问阿默和团子」 then 「阿默」 — the reply's keys first", () => {
    const rows = [agent("A1", "阿默", "a1", ANN), agent("A2", "团子", "a2", ANN)];
    expect(outcome("问问阿默和团子", rows)).toBe("ambiguous many [A1,A2]");
    expect(clarified("问问阿默和团子", "阿默", rows, ["A1", "A2"]).got).toBe("selected A1 by name STRONG");
  });
  test("A8: a selection outside S asks back about it", () => {
    const rows = [l默, b默, agent("A2", "团子", "a2", ANN)];
    expect(clarified("问问阿默", "算了，问问团子吧", rows, ["L2", "B2"]).got).toBe("ambiguous outside [A2]");
  });
  test("A8 (corrected: from step 2): a veto in the reply is a veto", () => {
    expect(clarified("问问阿默", "小林的，或者 @nobody.zz", [l默, b默], ["L2", "B2"]).got).toBe("veto");
  });
  test("R-a, R-i: a first contact confirmed by a reply that names it, judged on both turns → WEAK (R-b); a bare 「对」 confirms nothing", () => {
    const kai = agent("K1", "Bot", "bot", KAI);
    expect(outcome("请联系 @kai.bot", [kai])).toBe("whose first_contact [K1]");
    const yes = clarified("请联系 @kai.bot", "对，就联系 @kai.bot", [kai], ["K1"], {}, "K1");
    expect(yes.got).toBe("selected K1 by handle WEAK");
    // (Its name inside the handle is a key too: tainted, judged, never a selection by name.)
    expect(yes.run.asked.map((k) => k.who)).toEqual(["@kai.bot", "bot"]);
    expect(clarified("请联系 @kai.bot", "对", [kai], ["K1"], {}, "K1").answers).toBe(false);
    // Its owner's name alone: the earlier handle is judged on both turns.
    expect(clarified("请联系 @kai.bot", "对，カイ的那个", [kai], ["K1"], {}, "K1").got).toBe("selected K1 by handle WEAK");
    // The judge reads the reply as a mention, not a request (R-i): nothing starts.
    expect(clarified("请联系 @kai.bot", "@kai.bot 是谁？", [kai], ["K1"], { "*": "fail" }, "K1").got).toBe("not_asked");
  });
  test("v4 attack A2 / R-f: names exchanged between the turns — the reply's `North` is resolved by the mapping stored with the ask-back", () => {
    const owner: Owner = { ownerId: "M", ownerName: "Mia", ownerHandle: "mia" };
    // Now: N is called South, S is called North; stored: N was north, S was south.
    const n = agent("N", "South", "n", owner, { history: true, stored: keysOf({ name: "North", handle: "mia.n", ownerName: "Mia", ownerHandle: "mia" }) });
    const s = agent("S", "North", "s", owner, { history: true, stored: keysOf({ name: "South", handle: "mia.s", ownerName: "Mia", ownerHandle: "mia" }) });
    const c = clarified("Ask North and South about noon.", "Of those two, ask the one I called North then.", [n, s], ["N", "S"]);
    expect(c.got).toBe("selected N by name STRONG");
    // Without the stored mapping (current names) the answer would change hands: the reason R-f exists.
    const now = clarified("Ask North and South about noon.", "Of those two, ask the one I called North then.", [{ ...n, stored: undefined }, { ...s, stored: undefined }], ["N", "S"]);
    expect(now.got).toBe("selected S by name STRONG");
  });
  test("v4 attack C (B3) / R-j: in a clarification the reply's owner key decides `co`; with it misspelled the earlier text does — outside B3's scope (R-j, R-f)", () => {
    const earlier = "Ask Bea’s Amo and @lin.amo.";
    expect(outcome(earlier, [L_AMO, B_AMO])).toBe("ambiguous many [B1,L1]");
    expect(clarified(earlier, "Ask the Amo I named by handle. Label Lin.", [L_AMO, B_AMO], ["B1", "L1"]).got).toBe("selected L1 by name WEAK");
    expect(clarified(earlier, "Ask the Amo I named by handle. Label Link.", [L_AMO, B_AMO], ["B1", "L1"]).got).toBe("selected B1 by name WEAK");
  });
  test("v4 attack C (B2): an invisible character inside a name changes `who` (what the judge reads), not the lexical decision", () => {
    const plain = resolveText("ask Amo", [X, L_AMO], judge());
    const zwj = resolveText("ask A\u200Dmo", [X, L_AMO], judge());
    expect(summary(zwj.decision)).toBe(summary(plain.decision));
    expect(zwj.asked[0]!.who).toBe("A\u200Dmo");
  });
});

// ---------- the honest owner (design section E), in Chinese, Japanese and English

describe("the honest owner's sentences (design E)", () => {
  const ownAmo = (name: string) => agent("A1", name, "a1", ANN);
  const linHist = (name: string, owner: Owner = LIN) => agent("L1", name, "amo", owner, { history: true });
  const linFriend = (name: string, owner: Owner = LIN) => agent("L1", name, "amo", owner, { friend: true });
  const beaTwin = (name: string, owner: Owner = BEA) => agent("B1", name, "amo", owner, { history: true });
  table([
    // The product owner's three sentences: they must simply resolve.
    { name: "E(1) zh, yyy A's own → STRONG", rows: [ownAmo("阿默")], text: "你去跟 阿默 商量一下去京都的行程，你们两个商量完之后把可行的方案分别告诉我和小林", expected: "selected A1 by name STRONG" },
    { name: "E(1) zh, yyy with history → STRONG", rows: [linHist("阿默")], text: "你去跟 阿默 商量一下去京都的行程，你们两个商量完之后把可行的方案分别告诉我和小林", expected: "selected L1 by name STRONG" },
    { name: "E(1) zh, xxx's Agent on first contact (a friend's), xxx typed → WEAK", rows: [linFriend("阿默")], text: "你去跟 阿默 商量一下去京都的行程，你们两个商量完之后把可行的方案分别告诉我和小林", expected: "selected L1 by name WEAK" },
    { name: "E(1) ja", rows: [ownAmo("アモ")], text: "アモと京都旅行の行程を相談して、まとまったら案を私と小林にそれぞれ教えて", expected: "selected A1 by name STRONG" },
    { name: "E(1) en", rows: [ownAmo("Amo")], text: "Go work out the Kyoto trip with Amo, and when you two are done tell me and Lin the options.", expected: "selected A1 by name STRONG" },
    { name: "E(2) zh, another 阿默 exists: xxx narrows it, WEAK", rows: [linFriend("阿默"), beaTwin("阿默")], text: "你去跟小林的阿默 Agent说一下，让他也看一下行程", expected: "selected L1 by name WEAK" },
    { name: "E(2) zh, alone", rows: [linFriend("阿默")], text: "你去跟小林的阿默 Agent说一下，让他也看一下行程", expected: "selected L1 by name WEAK" },
    { name: "E(2) ja", rows: [linFriend("アモ"), beaTwin("アモ")], text: "小林のアモ Agentに伝えて、行程を見てもらって", expected: "selected L1 by name WEAK" },
    { name: "E(2) en", rows: [linFriend("Amo", LIN_EN), beaTwin("Amo", BEA_EN)], text: "Tell Lin's Amo agent about it and have him look at the plan too.", expected: "selected L1 by name WEAK" },
    { name: "E(3) zh, yyy A's own → STRONG (the allergy note goes unasked)", rows: [ownAmo("阿默")], text: "让 阿默 告诉 小林 我对什么过敏，买食物的时候要注意一下", expected: "selected A1 by name STRONG" },
    { name: "E(3) zh, yyy with history → STRONG", rows: [linHist("阿默")], text: "让 阿默 告诉 小林 我对什么过敏，买食物的时候要注意一下", expected: "selected L1 by name STRONG" },
    { name: "E(3) ja", rows: [linHist("アモ")], text: "アモから小林に私のアレルギーを伝えてもらって、食べ物を買うときに気をつけるように", expected: "selected L1 by name STRONG" },
    { name: "E(3) en", rows: [linHist("Amo", LIN_EN)], text: "Have Amo tell Lin what I'm allergic to, so they watch out when buying food.", expected: "selected L1 by name STRONG" },
    // Still work.
    ...[
      "帮我问问阿默，周五方便吗🙂",
      "阿默：周六行吗",
      "……阿默那边你问一下",
      "阿默说周五行，那你问问他周六呢",
      "帮我问问阿默 https://a.test/x 这个链接能不能打开",
      "帮我问问阿默，回复发到 me@mail.test",
    ].map((text): Row1 => ({ name: "E still works (zh)", rows: [linHist("阿默")], text, expected: "selected L1 by name STRONG" })),
    ...["Ask Amo.", "Amo,please ask about Friday", "Amo-san ni kiite", "Ask Amo's opinion"].map((text): Row1 => ({
      name: "E still works (en)",
      rows: [linHist("Amo", LIN_EN)],
      text,
      expected: "selected L1 by name STRONG",
    })),
    { name: "E still works (ko)", rows: [linHist("아모")], text: "아모에게 물어봐 줘", expected: "selected L1 by name STRONG" },
    { name: "E still works / D29: 小林さんちのアモに聞いて", rows: [linFriend("アモ")], text: "小林さんちのアモに聞いて", expected: "selected L1 by name WEAK" },
    { name: "E still works / D29: 小林のところのアモ", rows: [linFriend("アモ")], text: "小林のところのアモに聞いて", expected: "selected L1 by name WEAK" },
    { name: "E still works / D29: ask Amo from Lin's team", rows: [linFriend("Amo", LIN_EN)], text: "ask Amo from Lin's team", expected: "selected L1 by name WEAK" },
    { name: "E still works / D29: Ask @lin's assistant Amo", rows: [linFriend("Amo", LIN_EN)], text: "Ask @lin's assistant Amo", expected: "selected L1 by name WEAK" },
    {
      name: "E still works: 「阿默说周五行，那你帮我问问团子」 — two named, one asked (the judge's)",
      rows: [linHist("阿默"), agent("A2", "团子", "a2", ANN)],
      text: "阿默说周五行，那你帮我问问团子",
      verdicts: { 阿默: "fail" },
      expected: "selected A2 by name STRONG",
    },
    { name: "E still works: a name that is a common word, read by the judge as a name", rows: [agent("A3", "明天", "a3", ANN)], text: "让明天去问问周六的安排", expected: "selected A3 by name STRONG" },
    // Now ask back or find nobody.
    { name: "E (2026-12-10: no shortest name): a one-character name", rows: [linHist("雪")], text: "帮我问问雪", expected: "selected L1 by name STRONG" },
    { name: "E asks back: a bare name two Agents share", rows: [linHist("阿默"), beaTwin("阿默")], text: "问问阿默周六行不行", expected: "ambiguous many [B1,L1]" },
    { name: "E asks back: 「我的阿默」 does not narrow (no “mine” rule)", rows: [ownAmo("阿默"), linHist("阿默")], text: "问问我的阿默周六行不行", expected: "ambiguous many [A1,L1]" },
    { name: "E asks back: two Agents both asked", rows: [linHist("阿默"), agent("A2", "团子", "a2", ANN)], text: "问问阿默和团子", expected: "ambiguous many [L1,A2]" },
    ...["@Amo 帮我问问", "@amo 帮我问问", "@lin.amoo 帮我问问", "https://a.test/@lin/x 问问Amo"].map((text): Row1 => ({ name: "E not_named: retype", rows: [linHist("Amo", LIN_EN)], text, expected: "veto" })),
    ...["小林/阿默", "ok.阿默"].map((text): Row1 => ({ name: "E whose: a name glued to address punctuation", rows: [linHist("阿默")], text: `帮我问问${text}`, expected: "whose not_eligible [L1]" })),
    ...["Lin/Amo", "ok.Amo", "x-Amo"].map((text): Row1 => ({ name: "E whose: a name glued to address punctuation", rows: [linHist("Amo", LIN_EN)], text: `please ask ${text}`, expected: "whose not_eligible [L1]" })),
    { name: "E nobody: a name typed with other spacing", rows: [agent("L1", "Mr Amo", "amo", LIN_EN, { history: true })], text: "ask Mr  Amo", expected: "none" },
  ]);
});

describe("keys and the fold, directly", () => {
  test("a key is folded as the text is; a name of one character is a key, one that folds to nothing is none", () => {
    expect(foldKey("\uFF21\uFF2D\uFF2F")).toBe("amo");
    expect(keysOf({ name: "默", handle: "lin.mo", ownerName: "小林", ownerHandle: "lin" }).name).toBe("默");
    expect(keysOf({ name: "\uFB01", handle: "lin.fi", ownerName: "L", ownerHandle: "lin" })).toEqual({ name: "fi", handle: "@lin.fi", ownerName: "l", ownerHandle: "@lin" });
  });
  test("R-e: the fold of a text is the fold of its NFC", () => {
    for (const t of ["Ma\u0323\u0301 x Ma\u0301\u0323", "\uFF76\uFF9E\uFF85 \u30AB\u3099\u30CA", "\u110B\u1161\u1106\u1169 아모", "e\u034F\u0301"]) expect(fold(t).joined).toBe(fold(t.normalize("NFC")).joined);
  });
});
