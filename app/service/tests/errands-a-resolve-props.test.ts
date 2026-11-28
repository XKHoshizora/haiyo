import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  type Clarify,
  type Decision,
  fold,
  foldCodePoint,
  foldKey,
  isDefaultIgnorable,
  isMark,
  isUnspaced,
  isWord,
  JUDGED_MAX,
  keyId,
  keysOf,
  type KeyRead,
  occurrences,
  read,
  resolveText,
  type Row,
  type Verdict,
} from "../src/errands/resolve.ts";

/**
 * Errands, lane A: the recipient resolver v4's properties B1–B7, in the scopes ruling R-j gives them, checked on a seeded generator with a
 * judge scripted per key (no network, no database: the resolver is pure). Each property was seen to fail once under a named mutation of
 * src/errands/resolve.ts (the report, errands-laneA-resolver-report.md, lists them); a failure prints the seed, the text and the circle.
 *
 * Generator: circles of 6–10 Agents of 4 owners (A included, X itself among them) with same-named Agents, names that are substrings of
 * others, Chinese, Japanese, Korean and Latin names, names with combining marks in both orders and compatibility forms, and handles; texts
 * concatenated from keys (spelled in other but equivalent forms), owner keys, the taint rule's punctuation, `@`, white space, emoji, CJK and
 * Latin filler and invisible code points; then insertions.
 */

// ---------- a seeded generator

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rng = () => number;
const pick = <T>(r: Rng, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const chance = (r: Rng, p: number): boolean => r() < p;

/** Agent names: each with spellings that fold alike (the first is the registered one; any may be typed). */
const NAMES: ReadonlyArray<readonly string[]> = [
  ["阿默"],
  ["阿默默"],
  ["默"],
  ["Amo", "amo", "AMO", "\uFF21\uFF2D\uFF2F"],
  ["Amos"],
  ["アモ", "\uFF71\uFF93"],
  ["아모", "\u110B\u1161\u1106\u1169"],
  ["아몬"],
  ["Ma\u0323\u0301", "Ma\u0301\u0323", "\uFF2D\uFF41\u0301\u0323", "M\u1EA1\u0301"],
  ["ガナ", "\uFF76\uFF9E\uFF85", "カ\u3099ナ"],
  ["株式"],
  ["明天"],
  ["Zo\u00EB", "Zoe\u0308", "ZO\u00CB"],
  ["Σοφος", "σοφοσ", "ΣΟΦΟΣ"],
  ["Lin.Amo"],
  ["@lin.amo"],
  ["团子"],
  ["\uFB01x", "fix"],
];
/** Owners: handle, display names (spellings), and who they are. A is `ann`. */
const OWNERS: ReadonlyArray<{
  id: string;
  handle: string;
  names: readonly string[];
}> = [
  { id: "A", handle: "ann", names: ["安娜", "Ann"] },
  { id: "L", handle: "lin", names: ["小林", "Lin"] },
  { id: "B", handle: "bea", names: ["贝贝", "Bea"] },
  { id: "K", handle: "kai", names: ["カイ", "Kai", "카이"] },
];
const PARTS = ["amo", "mo", "bot", "am", "amwww", "xa", "zz"];
const FILLER = [
  "请",
  "帮我问问",
  "跟",
  "说一下",
  "的",
  "和",
  "に聞いて",
  "の",
  "さん",
  "에게",
  " ask ",
  " about ",
  " and ",
  " don't ",
  " 不要 ",
  "周六行吗",
  "🙂",
  "👍🏽",
  "。",
  "\uFF0C",
  "\uFF01",
  "\uFF1F",
  "\n",
  " ",
  "  ",
  "\uFF1A",
  "'s ",
  "’s ",
  "x",
  "ok",
  "1",
];
const PUNCT = ["@", ".", "/", "\\", "-", "+", "=", "_", ":", "「", "」", "“", "”", '"', "'", "`", "https://", "e.test/", "\uFF20", "\uFF0E", "\uFF9E", "\uFF9F"];
const INVISIBLE = [
  "\u200B",
  "\u200C",
  "\u200D",
  "\u2060",
  "\uFEFF",
  "\u00AD",
  "\u034F",
  "\u202E",
  "\u2066",
  "\u{E0041}",
  "\uFE0F",
  "\u180E",
  "\u115F",
];

interface World {
  rows: Row[];
  /** Typeable spellings of every key: the Agents' names (registered and equivalent), handles, owners' names and handles. */
  spellings: string[];
  /** The owners' names and handles alone. */
  owners: string[];
}

function world(r: Rng, names: ReadonlyArray<readonly string[]> = NAMES): World {
  const owners = OWNERS.map((o) => ({ ...o, name: pick(r, o.names) }));
  const n = 6 + Math.floor(r() * 5);
  const rows: Row[] = [];
  const used = new Set<string>();
  const spellings: string[] = [];
  const names_ = names;
  for (let i = 0; i < n; i++) {
    const self = i === 0;
    const owner = self ? owners[0]! : pick(r, owners);
    let part = self ? "xa" : pick(r, PARTS);
    while (used.has(`${owner.handle}.${part}`)) part = `${pick(r, PARTS)}${i}`;
    used.add(`${owner.handle}.${part}`);
    const names = self ? ["小助"] : pick(r, names_);
    const own = owner.id === "A";
    rows.push({
      id: `${owner.id}${i}`,
      name: names[0]!,
      handle: `${owner.handle}.${part}`,
      ownerId: owner.id,
      ownerName: owner.name,
      ownerHandle: owner.handle,
      self,
      circle: self || chance(r, 0.85),
      own,
      fresh: !own && chance(r, 0.15),
      friend: !own && chance(r, 0.4),
      rowLive: !own && chance(r, 0.3),
      history: !own && chance(r, 0.35),
      comemberOnly: false,
      discX: own || chance(r, 0.9),
      only: chance(r, 0.95),
    });
    const last = rows.at(-1)!;
    last.comemberOnly = !own && !last.friend && !last.rowLive && !last.history && chance(r, 0.5);
    spellings.push(...names, `@${last.handle}`, `@${last.handle.toUpperCase()}`);
  }
  const ownerSpellings = owners.flatMap((o) => [...o.names, `@${o.handle}`]);
  spellings.push(...ownerSpellings);
  return { rows, spellings, owners: ownerSpellings };
}

/** Keys and owners alternating with short fillers (B3: owners and shared names a few characters apart, where an insertion can land between). */
function spaced(r: Rng, w: World): string {
  const gaps = [" ", " x ", " and ", "，", " ask ", "的", "说", " 和 ", "  ", " ok "];
  let out = "";
  for (let i = 0, n = 3 + Math.floor(r() * 5); i < n; i++) out += i % 2 === 1 ? pick(r, gaps) : chance(r, 0.5) ? pick(r, w.owners) : pick(r, w.spellings);
  return out;
}

function text(r: Rng, w: World): string {
  let out = "";
  const parts = 2 + Math.floor(r() * 8);
  for (let i = 0; i < parts; i++) {
    const x = r();
    if (x < 0.4) out += pick(r, w.spellings);
    else if (x < 0.7) out += pick(r, FILLER);
    else if (x < 0.9) out += pick(r, PUNCT);
    else out += pick(r, INVISIBLE);
  }
  return out;
}

/** A code point boundary of `t`, at random. */
function boundary(r: Rng, t: string): number {
  const cps = [...t];
  const k = Math.floor(r() * (cps.length + 1));
  return cps.slice(0, k).join("").length;
}

/** An insertion drawn from keys, key prefixes and suffixes, the punctuation, WORD characters, marks, invisibles and full-width forms. */
function insertion(r: Rng, w: World): string {
  const x = r();
  const s = pick(r, w.spellings);
  const cps = [...s];
  if (x < 0.25) return s;
  if (x < 0.35) return cps.slice(0, 1 + Math.floor(r() * cps.length)).join("");
  if (x < 0.45) return cps.slice(Math.floor(r() * cps.length)).join("");
  if (x < 0.65) return pick(r, PUNCT);
  if (x < 0.75) return pick(r, ["x", "k", "s", "é", "1", "_", "o", "о"]);
  if (x < 0.82) return pick(r, ["́", "̣", "゙"]);
  if (x < 0.9) return pick(r, INVISIBLE);
  return pick(r, FILLER);
}

/** Few names, so that most Agents have a twin (B3, B5: what narrowing by `co` decides). */
const TWIN_NAMES: ReadonlyArray<readonly string[]> = [NAMES[0]!, NAMES[1]!, NAMES[3]!, NAMES[8]!];

/** A judge that answers per key, fixed for a seed: the same key always gets the same verdict. */
function judgeFor(seed: number, unavailable = 0.04): (k: { kind: string; key: string }) => Verdict {
  return (k) => {
    const h = createHash("sha256")
      .update(`${seed}|${keyId(k as KeyRead)}`)
      .digest();
    const x = h.readUInt32BE(0) / 4294967296;
    return x < unavailable ? "unavailable" : x < 0.62 ? "pass" : "fail";
  };
}

/** What a decision comes to, for comparing (the selected id and strength, the asked set in order). */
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

const SEEDS = Number(process.env.RESOLVER_PROP_SEEDS ?? 1500);
const shuffle = <T>(r: Rng, xs: readonly T[]): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
const describeCase = (seed: number, t: string, w: World): string =>
  `seed ${seed}\ntext ${JSON.stringify(t)}\nrows ${JSON.stringify(w.rows.map((x) => [x.id, x.name, x.handle, x.ownerName]))}`;

/** A stored ask-back for a clarification: S drawn from the circle, the earlier text, the reply. */
function clarification(r: Rng, w: World): { said: string; c: Clarify } {
  const earlier = text(r, w);
  const reply = text(r, w);
  const said = `${earlier}\n${reply}`;
  const f = fold(said);
  const replyAt = f.piece.findIndex((p) => f.pieces[p]![0] >= earlier.length + 1);
  const others = w.rows.filter((x) => !x.self);
  const asked = new Set(
    shuffle(r, others)
      .slice(0, 1 + Math.floor(r() * 3))
      .map((x) => x.id),
  );
  return {
    said,
    c: {
      asked,
      replyAt: replyAt === -1 ? f.chars.length : replyAt,
      firstContact: chance(r, 0.3) ? [...asked][0]! : null,
    },
  };
}

// ---------- the properties

describe("resolver v4: properties (R-j scopes)", () => {
  test("B1 pure: the decision is a function of (text with its code points, rows, verdict per key, stored ask-back) — the same inputs in any row order give the same decision, whatever was decided before", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const other = world(mulberry32(seed + 1_000_000));
      const t = text(r, w);
      const verdict = judgeFor(seed);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const said = clar?.said ?? t;
      // The reference: the same inputs, copied, as a text the resolver has not seen (a word joiner in front, which B2 says changes nothing).
      const reference = summary(resolveText(`⁠${said}`, structuredClone(w.rows), verdict, clar?.c).decision);
      // Something else decided first, on the same text: no state may carry over.
      resolveText(said, other.rows, judgeFor(seed + 7));
      const first = summary(resolveText(said, w.rows, verdict, clar?.c).decision);
      resolveText(said, shuffle(r, other.rows), judgeFor(seed + 9));
      const again = summary(resolveText(said, shuffle(r, w.rows), verdict, clar?.c).decision);
      expect(first, describeCase(seed, said, w)).toBe(reference);
      expect(again, describeCase(seed, said, w)).toBe(reference);
    }
  });

  test("B1 / A4: occurrences equal a naive reading of A4, character by character", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const t = text(r, w);
      const f = fold(t);
      for (const s of new Set(w.spellings.map(foldKey))) {
        const k = [...s];
        const naive: string[] = [];
        for (let i = 0; i + k.length <= f.chars.length; i++) {
          if (!k.every((c, j) => f.chars[i + j] === c)) continue;
          const j = i + k.length;
          if (!f.start[i] || !f.end[j - 1]) continue;
          if ((isWord(k[0]) || k[0] === "@") && isWord(f.chars[i - 1])) continue;
          if (isWord(k[k.length - 1]) && isWord(f.chars[j])) continue;
          if (f.chars[j] !== undefined && /\p{M}/u.test(f.chars[j]!)) continue;
          const b1 = f.chars[i - 1];
          const tainted =
            ["@", "/", "\\"].includes(b1 ?? "") ||
            f.chars[j] === "@" ||
            ([".", "-", "+", "="].includes(b1 ?? "") && isWord(f.chars[i - 2])) ||
            (f.chars[j] === "." && isWord(f.chars[j + 1]));
          naive.push(`${i}:${tainted}`);
        }
        expect(
          occurrences(f, s).map((o) => `${o.at}:${o.tainted}`),
          describeCase(seed, t, w) + `\nkey ${JSON.stringify(s)}`,
        ).toEqual(naive);
      }
    }
  });

  test("B2 invisible text: inserting code points whose fold is empty, at any code point boundary, changes no decision (verdicts fixed per key)", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const t = text(r, w);
      const verdict = judgeFor(seed);
      const before = summary(resolveText(t, w.rows, verdict).decision);
      let u = t;
      for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) {
        const at = boundary(r, u);
        const inv = pick(r, INVISIBLE);
        expect(foldCodePoint(inv), JSON.stringify(inv)).toBe("");
        u = u.slice(0, at) + inv + u.slice(at);
      }
      expect(summary(resolveText(u, w.rows, verdict).decision), describeCase(seed, `${t}  →  ${u}`, w)).toBe(before);
    }
  });

  test("B3 insertion (an ordinary turn, verdicts fixed per key): when a+b selects A and a+I+b selects B ≠ A, a key of B or of B's owner occurs in or within two folded characters of the insertion", () => {
    let switched = 0;
    for (let seed = 1; seed <= SEEDS * 16; seed++) {
      const r = mulberry32(seed);
      const w = world(r, chance(r, 0.7) ? TWIN_NAMES : NAMES);
      const t = chance(r, 0.5) ? spaced(r, w) : text(r, w);
      const verdict = judgeFor(seed, 0);
      const d0 = resolveText(t, w.rows, verdict).decision;
      if (d0.outcome !== "selected") continue;
      for (let trial = 0; trial < 12; trial++) {
        const at = boundary(r, t);
        const ins = insertion(r, w);
        const t2 = t.slice(0, at) + ins + t.slice(at);
        const d1 = resolveText(t2, w.rows, verdict).decision;
        if (d1.outcome !== "selected" || d1.selection.id === d0.selection.id) continue;
        switched++;
        const f = fold(t2);
        // F(I): the folded characters whose piece meets the inserted typed range; widened by two each side.
        const touched = f.chars
          .map((_, i) => i)
          .filter((i) => {
            const [from, to] = f.pieces[f.piece[i]!]!;
            return from < at + ins.length && to > at;
          });
        const lo = touched.length > 0 ? touched[0]! : f.piece.findIndex((p) => f.pieces[p]![0] >= at);
        const hi = touched.length > 0 ? touched.at(-1)! : lo - 1;
        const b = w.rows.find((x) => x.id === d1.selection.id)!;
        const keys = keysOf(b);
        const bKeys = [keys.name, keys.handle, keys.ownerName, keys.ownerHandle].filter((k): k is string => k !== null);
        const near = bKeys.some((k) => occurrences(f, k).some((o) => o.at - 2 <= hi && o.at + o.len - 1 + 2 >= lo));
        expect(near, describeCase(seed, `${t}  →  ${t2}`, w) + `\n${summary(d0)} → ${summary(d1)}`).toBe(true);
      }
    }
    // The generator does produce switches (each one checked above).
    expect(switched).toBeGreaterThan(25);
  });

  test("B4 typed (R-g): a selected Agent has a key that occurs in the judged text and passed; by name, that key has an untainted occurrence — the owner's own Agents included", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const t = clar?.said ?? text(r, w);
      const verdict = judgeFor(seed);
      const { asked, decision: d } = resolveText(t, w.rows, verdict, clar?.c);
      if (d.outcome !== "selected") continue;
      const why = describeCase(seed, t, w) + `\n${summary(d)}`;
      const k = d.selection.key;
      expect(
        asked.some((a) => keyId(a) === keyId(k)),
        why,
      ).toBe(true);
      expect(verdict(k), why).toBe("pass");
      expect(k.ids, why).toContain(d.selection.id);
      const ks = keysOf(w.rows.find((x) => x.id === d.selection.id)!);
      expect(k.kind === "handle" ? ks.handle : ks.name, why).toBe(k.key);
      if (d.selection.by === "name")
        expect(
          occurrences(fold(t), k.key).some((o) => !o.tainted),
          why,
        ).toBe(true);
    }
  });

  test("B5 same name: a selected Agent sharing its folded name with another of the circle was picked by its handle, or by co for it alone; exchanging every flag of two same-named Agents never exchanges the selection", () => {
    let twins = 0;
    for (let seed = 1; seed <= SEEDS * 2; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const t = text(r, w);
      const verdict = judgeFor(seed);
      const { reading, decision: d } = resolveText(t, w.rows, verdict);
      const named = new Map<string, Row[]>();
      for (const x of w.rows.filter((x) => x.circle)) {
        const k = keysOf(x).name;
        if (k !== null) named.set(k, [...(named.get(k) ?? []), x]);
      }
      const why = describeCase(seed, t, w) + `\n${summary(d)}`;
      if (d.outcome === "selected") {
        const y = w.rows.find((x) => x.id === d.selection.id)!;
        const same = named.get(keysOf(y).name ?? "") ?? [];
        if (same.length > 1) {
          if (d.selection.by === "name") {
            const coOf = (x: Row) => {
              const owned = (reading.owners.get(x.ownerId) ?? []).filter((o) => !o.tainted);
              return owned.some((o) => d.selection.key.occ.some((q) => q.at + q.len <= o.at || o.at + o.len <= q.at));
            };
            expect(coOf(y), why).toBe(true);
            expect(same.filter((x) => x.id !== y.id).some(coOf), why).toBe(false);
          }
        }
      }
      // The corollary: two same-named Agents exchange every flag.
      const pair = [...named.values()].find((xs) => xs.length > 1);
      if (pair === undefined) continue;
      twins++;
      const [p, q] = pair;
      const FLAGS = ["own", "fresh", "friend", "rowLive", "history", "comemberOnly", "discX", "only"] as const;
      const swapped = w.rows.map((x) => {
        if (x.id !== p!.id && x.id !== q!.id) return x;
        const from = x.id === p!.id ? q! : p!;
        return { ...x, ...Object.fromEntries(FLAGS.map((f) => [f, from[f]])) };
      });
      const d2 = resolveText(t, swapped, verdict).decision;
      if (d.outcome === "selected" && d2.outcome === "selected" && d.selection.id !== d2.selection.id) {
        expect([d.selection.id, d2.selection.id].sort(), why + `\nswapped → ${summary(d2)}`).not.toEqual([p!.id, q!.id].sort());
      }
    }
    expect(twins).toBeGreaterThan(100);
  });

  test("B6 veto absorbs (an actual veto of a fresh decision): a mention @ that starts no untainted handle or @ownerhandle occurrence gives not_named for every judge", () => {
    let vetoes = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const t = text(r, w);
      if (!read(t, w.rows).veto) continue;
      vetoes++;
      for (const s of [seed, seed + 1, seed + 2]) {
        const all: Array<(k: KeyRead) => Verdict> = [judgeFor(s), () => "pass", () => "fail", () => "unavailable"];
        for (const v of all) expect(resolveText(t, w.rows, v).decision.outcome, describeCase(seed, t, w)).toBe("veto");
      }
      // Content far from the vetoing mention (appended after a line break and a space) changes nothing either.
      const longer = `${t}\n 阿默 Amo @${w.rows[1]!.handle} 小林`;
      if (read(longer, w.rows).veto) expect(resolveText(longer, w.rows, () => "pass").decision.outcome).toBe("veto");
    }
    expect(vetoes).toBeGreaterThan(100);
  });

  test("B7 strength (R-b, R-c): STRONG only by a passed handle of an own, history or friend's Agent, or by a name that denotes it alone in the circle when it is own or has history; a fresh or co-member-only Agent of another owner only by handle", () => {
    for (let seed = 1; seed <= SEEDS * 2; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const t = clar?.said ?? text(r, w);
      const { decision: d } = resolveText(t, w.rows, judgeFor(seed), clar?.c);
      if (d.outcome !== "selected") continue;
      const y = w.rows.find((x) => x.id === d.selection.id)!;
      const why = describeCase(seed, t, w) + `\n${summary(d)}`;
      if (d.strong) {
        if (d.selection.by === "handle") expect(y.own || y.history || y.friend, why).toBe(true);
        else {
          const k = keysOf(y).name;
          expect(
            w.rows.filter((x) => x.circle && keysOf(x).name === k).map((x) => x.id),
            why,
          ).toEqual([y.id]);
          expect(y.own || y.history, why).toBe(true);
        }
      }
      if (!y.own && (y.fresh || y.comemberOnly)) expect(d.selection.by, why).toBe("handle");
    }
  });

  test("the cap: more than JUDGED_MAX occurring keys ask back with no verdict asked", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const t = text(r, w) + text(r, w);
      let asked = 0;
      const { reading, decision } = resolveText(t, w.rows, () => (asked++, "pass"));
      if (reading.veto || reading.keys.length <= JUDGED_MAX) continue;
      expect(asked).toBe(0);
      expect(decision.outcome).toBe("ambiguous");
    }
  });
});

// ---------- B1's tables: an upgrade of the Unicode data must fail this test, not change a recipient

describe("resolver v4: the Unicode data the fold depends on, pinned", () => {
  test("WORD, UNSPACED, \\p{M}, Default_Ignorable, NFC and the fold of every code point hash to the pinned value", () => {
    const h = createHash("sha256");
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      const f = foldCodePoint(c);
      const nfc = c.normalize("NFC");
      const flags = (isWord(c) ? 1 : 0) | (isUnspaced(c) ? 2 : 0) | (isMark(c) ? 4 : 0) | (isDefaultIgnorable(c) ? 8 : 0);
      if (flags === 0 && f === c && nfc === c) continue;
      h.update(`${cp.toString(16)}:${flags}:${f}:${nfc === c ? "" : nfc}\u0000`);
    }
    // Node's ICU and Unicode tables at the time this was written (node 25/26, Unicode 16/17). A different value means the runtime's Unicode
    // data changed: read the release's changes, re-run the resolver's tests, and only then update this value.
    expect(h.digest("hex"), `Unicode ${process.versions.unicode}, ICU ${process.versions.icu}`).toBe(PINNED);
  });
});

/** Recorded on this lane's runtime (see the test above for what an update means). */
const PINNED = "3e133c40d3fada6c4e615d85b33b3f59ab935eab4aa1035597f3eee249d6e4f5";
