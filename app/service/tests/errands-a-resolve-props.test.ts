import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
// The production code under test. NOTHING below the "reference" heading uses any of it.
import { type Clarify, type Decision, fold, foldCodePoint, isDefaultIgnorable, isMark, isUnspaced, isWord, occurrences, resolveText, type Row } from "../src/errands/resolve.ts";

/**
 * Errands, lane A: the recipient resolver v4's properties B1–B7 in the scopes ruling R-j gives them, checked against an INDEPENDENT
 * REFERENCE — a second, naive implementation of the rules (errands-resolver-v4-design.md A0–A8 with rulings R-a…R-k, and the conformance
 * rulings of errands-laneA-resolverfix-report.md), written from the text of the rules and sharing no code with src/errands/resolve.ts: its
 * own character classes, its own fold (NFC of the whole typed text, then each code point folded), its own typed-range map (every
 * position where NFC splits the text, found by trying them all), its own occurrence scan, keys, veto and decision. Production must agree
 * with it on every generated case, ordinary turns and clarifications with stored key mappings alike; each property is then checked on its
 * own, with the reference's readings as preconditions where a property needs one.
 *
 * Generator: circles of 6–10 Agents of 4 owners (X itself among them) with same-named Agents, names inside names, Chinese, Japanese,
 * Korean and Latin names, names whose marks are in either order or kept apart by U+034F, names that begin with a mark, a name with an emoji, compatibility forms,
 * owners whose display name begins with `@`; texts of 1–3 messages from keys spelled in other equivalent forms, owner keys, taint
 * punctuation, `@`, white space, emoji, filler, invisible code points; clarifications whose ask-back stored a key mapping, with Agents
 * renamed since and newcomers carrying an old name. Insertions are tried at EVERY code point boundary of a text of at most
 * `EXHAUSTIVE_UP_TO` code points, and at sampled boundaries of longer texts.
 */

// =====================================================================================================================================
// THE REFERENCE — naive, slow, from the rules' text. No import from src.
// =====================================================================================================================================

type RRow = Row;
type RVerdict = "pass" | "fail" | "unavailable";
interface RKeys {
  name: string | null;
  handle: string;
  ownerName: string | null;
  ownerHandle: string;
}

const R_SCRIPTS = ["Han", "Hiragana", "Katakana", "Hangul", "Bopomofo", "Thai", "Lao", "Khmer", "Myanmar", "Tibetan"].map((s) => new RegExp(`^\\p{Script=${s}}$`, "u"));
/** A2. */
function rWord(c: string | undefined): boolean {
  if (c === undefined) return false;
  if (c === "_") return true;
  const lnm = /^\p{L}$/u.test(c) || /^\p{N}$/u.test(c) || /^\p{M}$/u.test(c);
  return lnm && !R_SCRIPTS.some((re) => re.test(c));
}
const rMark = (c: string | undefined): boolean => c !== undefined && /^\p{M}$/u.test(c);

/** A1 on one code point. */
function rFoldOne(cp: string): string[] {
  let s = "";
  for (const a of cp.normalize("NFKD")) {
    const up = a.toUpperCase();
    for (const b of up) s += b.toLowerCase();
  }
  const out: string[] = [];
  for (const c of s.normalize("NFKD")) {
    if (/^\p{Default_Ignorable_Code_Point}$/u.test(c)) continue;
    if (c === "\n" || c === "\r" || c === "\v" || c === "\f" || c === "\u{85}" || /^[\p{Zl}\p{Zp}]$/u.test(c)) out.push("\n");
    else if (/^\p{White_Space}$/u.test(c)) out.push(" ");
    else out.push(c);
  }
  return out;
}

interface RChar {
  c: string;
  cp: number;
  first: boolean;
  last: boolean;
  sep: boolean;
}
interface RFold {
  typed: string;
  chars: RChar[];
  /** NFC code point → typed [from, to). */
  cpTyped: Array<[number, number]>;
  /** folded index where each message begins. */
  partAt: number[];
}

/** The typed offsets (UTF-16) where NFC splits `t`: NFC(t[..b]) + NFC(t[b..]) = NFC(t), with the NFC code points before each. */
function rSplits(t: string): Array<[number, number]> {
  const whole = t.normalize("NFC");
  const out: Array<[number, number]> = [];
  let off = 0;
  const cps = [...t];
  for (let i = 0; i <= cps.length; i++) {
    const pre = t.slice(0, off).normalize("NFC");
    if (pre + t.slice(off).normalize("NFC") === whole) out.push([off, [...pre].length]);
    if (i < cps.length) off += cps[i]!.length;
  }
  return out;
}

/** R-e: the WHOLE typed text (the messages joined by `\n`) into NFC, then each code point folded; the separators are the `\n`s between messages. */
function rFold(messages: readonly string[]): RFold {
  const typed = messages.join("\n");
  const nfc = [...typed.normalize("NFC")];
  // The separator after message m is the (newlines in messages 0..m) + m -th `\n` of the NFC text (NFC adds and removes no `\n`).
  const sepOrdinals = new Set<number>();
  let nl = 0;
  for (let m = 0; m + 1 < messages.length; m++) {
    nl += [...messages[m]!].filter((c) => c === "\n").length;
    sepOrdinals.add(nl + m);
  }
  const splits = rSplits(typed);
  const cpTyped: Array<[number, number]> = nfc.map((_, p) => {
    const from = Math.max(...splits.filter(([, n]) => n <= p).map(([o]) => o));
    const to = Math.min(...splits.filter(([, n]) => n >= p + 1).map(([o]) => o));
    return [from, to];
  });
  const chars: RChar[] = [];
  const partAt = [0];
  let ordinal = -1;
  nfc.forEach((c, p) => {
    let sep = false;
    if (c === "\n") {
      ordinal++;
      sep = sepOrdinals.has(ordinal);
    }
    const f = rFoldOne(c);
    f.forEach((x, i) => chars.push({ c: x, cp: p, first: i === 0, last: i === f.length - 1, sep }));
    if (sep) partAt.push(chars.length);
  });
  return { typed, chars, cpTyped, partAt };
}

/** SIGNS: a folded character that is no letter or digit but a picture, a star, a heart, a tone of skin, a key's frame, a wave. */
const rSign = (c: string): boolean =>
  [/^\p{Other_Symbol}$/u, /^\p{Extended_Pictographic}$/u, /^[\u{1F3FB}-\u{1F3FF}]$/u, /^[\u{20E3}~\u{301C}\u{FF5E}]$/u].some((re) => re.test(c)) && !/^[\p{L}\p{N}]/u.test(c);
/** A name's key: without its signs and the space they leave at its ends; one of nothing else as it is. */
function rKey(s: string): string {
  const all = rFold([s]).chars.map((x) => x.c);
  const said = all.filter((c) => !rSign(c)).join("");
  return said.replace(/^\s+|\s+$/g, "") || all.join("");
}
function rKeysOf(r: Pick<RRow, "name" | "handle" | "ownerName" | "ownerHandle" | "stored">): RKeys {
  if (r.stored) return r.stored;
  const name = rKey(r.name);
  const ownerName = rKey(r.ownerName);
  return {
    name: name !== "" ? name : null,
    handle: `@${r.handle.toLowerCase()}`,
    ownerName: ownerName !== "" ? ownerName : null,
    ownerHandle: `@${r.ownerHandle.toLowerCase()}`,
  };
}

interface ROcc {
  at: number;
  len: number;
  tainted: boolean;
}
/** A4, scanning every position; with SIGNS, a sign typed between two characters of a name is stepped over. */
function rOcc(f: RFold, key: string): ROcc[] {
  const k = [...key];
  const S = f.chars;
  const steps = k[0] !== "@" && !k.some(rSign);
  const out: ROcc[] = [];
  for (let i = 0; i + k.length <= S.length; i++) {
    let same = k.length > 0;
    let end = i;
    for (let j = 0; j < k.length && same; j++) {
      while (steps && j > 0 && end < S.length && rSign(S[end]!.c)) end++;
      if (S[end]?.c !== k[j]) same = false;
      end++;
    }
    if (!same) continue;
    if (!S[i]!.first || !S[end - 1]!.last) continue;
    let crosses = false;
    for (let j = i; j < end; j++) if (S[j]!.sep) crosses = true;
    if (crosses) continue;
    const nextTo = (c: string | undefined): string | undefined => (c !== undefined && rSign(c) ? " " : c);
    const b1 = nextTo(S[i - 1]?.c);
    const b2 = S[i - 2]?.c;
    const a1 = nextTo(S[end]?.c);
    const a2 = S[end + 1]?.c;
    if ((rWord(k[0]) || k[0] === "@") && rWord(b1)) continue;
    if (rWord(k[k.length - 1]) && rWord(a1)) continue;
    if (rMark(a1)) continue;
    let tainted = false;
    if (b1 === "@" || b1 === "/" || b1 === "\\") tainted = true;
    if (a1 === "@") tainted = true;
    if ((b1 === "." || b1 === "-" || b1 === "+" || b1 === "=") && rWord(b2)) tainted = true;
    if (a1 === "." && rWord(a2)) tainted = true;
    out.push({ at: i, len: end - i, tainted });
  }
  return out;
}

interface RKey {
  kind: "name" | "handle";
  key: string;
  ids: string[];
  mapped: string[];
  occ: ROcc[];
  who: string;
}
interface RClar {
  asked: ReadonlySet<string>;
  replyAt: number;
  firstContact: string | null;
}
interface RResult {
  summary: string;
  judged: Array<{ kind: string; key: string; who: string; ids: string[] }>;
  veto: boolean;
  beforeCap: RKey[];
  fold: RFold;
}

/** `o` and `q` share no folded character (A7.6 as written, integration part 3 item 1: the occurrence-pair rule). */
const disjoint = (o: ROcc, q: ROcc): boolean => o.at + o.len <= q.at || q.at + q.len <= o.at;

/** A7: the name (and the signs behind it) ends where the message, a space or a punctuation mark ends it. */
function rClosed(f: RFold, o: ROcc): boolean {
  const next = f.chars.slice(o.at + o.len).find((x) => !rSign(x.c));
  return !next || next.sep || /[\p{Punctuation}\p{White_Space}]/u.test(next.c);
}

/** A0–A10 with R-a…R-k: the decision, from scratch. */
function reference(messages: readonly string[], rows: readonly RRow[], verdictOf: (k: { kind: string; key: string }) => RVerdict, clar?: RClar): RResult {
  const f = rFold(messages);
  const keysOf = new Map(rows.map((r) => [r.id, rKeysOf(r)]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const table = new Map<string, { kind: "name" | "handle"; key: string; ids: string[]; mapped: string[] }>();
  const enter = (kind: "name" | "handle", key: string, r: RRow) => {
    const id = `${kind}|${key}`;
    if (!table.has(id)) table.set(id, { kind, key, ids: [], mapped: [] });
    const e = table.get(id)!;
    if (!e.ids.includes(r.id)) e.ids.push(r.id);
    if (r.stored && !e.mapped.includes(r.id)) e.mapped.push(r.id);
  };
  for (const r of rows) {
    const k = keysOf.get(r.id)!;
    enter("handle", k.handle, r);
    if (r.circle && k.name !== null) enter("name", k.name, r);
  }
  const typedOf = (o: ROcc): string => f.typed.slice(f.cpTyped[f.chars[o.at]!.cp]![0], f.cpTyped[f.chars[o.at + o.len - 1]!.cp]![1]);
  /** SIGNS: the signs typed in an occurrence and beside it, a space at most between the name and them. */
  const signsAt = (o: ROcc): string => {
    const around = (step: 1 | -1, from: number): string[] => {
      const out: string[] = [];
      for (let i = from; ; i += step) {
        const c = f.chars[i]?.c;
        if (c !== undefined && rSign(c)) out.push(c);
        else if (c !== " " || !rSign(f.chars[i + step]?.c ?? "")) return out;
      }
    };
    const inside = f.chars.slice(o.at, o.at + o.len).map((x) => x.c).filter(rSign);
    return [...around(-1, o.at - 1).reverse(), ...inside, ...around(1, o.at + o.len)].join("");
  };
  const signsIn = (name: string): string => rFold([name]).chars.map((x) => x.c).filter(rSign).join("");
  const keys: RKey[] = [];
  for (const all of table.values()) {
    const occ = rOcc(f, all.key);
    if (occ.length === 0) continue;
    const last = occ.filter((o) => !o.tainted).pop();
    const signs = last && all.kind === "name" ? signsAt(last) : "";
    const whole = signs === "" ? [] : all.ids.filter((id) => rKey(byId.get(id)!.name) === all.key && signsIn(byId.get(id)!.name) === signs);
    const e = all.ids.length > 1 && whole.length === 1 ? { ...all, ids: whole, mapped: all.mapped.filter((id) => id === whole[0]) } : all;
    const firstUntainted = occ.find((o) => !o.tainted) ?? occ[0]!;
    keys.push({ ...e, occ, who: typedOf(clar ? occ[0]! : firstUntainted) });
  }
  keys.sort((p, q) => p.occ[0]!.at - q.occ[0]!.at || (p.kind === q.kind ? 0 : p.kind === "handle" ? -1 : 1) || (p.key < q.key ? -1 : 1));
  const ownerOcc = (id: string): ROcc[] => {
    const r = byId.get(id)!;
    if (!r.circle) return [];
    const k = keysOf.get(id)!;
    return [...(k.ownerName !== null ? rOcc(f, k.ownerName) : []), ...rOcc(f, k.ownerHandle)];
  };

  // A5: owner HANDLE keys (not display names) and Agents' handle keys.
  const starts = new Set<number>();
  for (const r of rows) {
    for (const o of rOcc(f, keysOf.get(r.id)!.handle)) if (!o.tainted) starts.add(o.at);
    if (r.circle) for (const o of rOcc(f, keysOf.get(r.id)!.ownerHandle)) if (!o.tainted) starts.add(o.at);
  }
  let veto = false;
  f.chars.forEach((x, i) => {
    if (x.c === "@" && !rWord(f.chars[i - 1]?.c) && rWord(f.chars[i + 1]?.c) && !starts.has(i)) veto = true;
  });

  // K (A6, A8 with R-f).
  let K: RKey[];
  let region = (_o: ROcc) => true;
  if (!clar) K = keys;
  else {
    const reply = keys.filter((k) => k.occ.some((o) => o.at >= clar.replyAt));
    region = (o) => (o.at >= clar.replyAt) === (reply.length > 0);
    K = reply.length > 0 ? reply : keys.filter((k) => k.occ.some((o) => o.at < clar.replyAt) && k.mapped.some((id) => clar.asked.has(id))).map((k) => ({ ...k, ids: k.mapped }));
  }
  // Try every pair of occurrences. Every short occurrence needs a clean cover that is closed.
  K = K.filter((k) => {
    if (k.kind === "handle") return true;
    const longer = K.filter((q) => q.kind === "name" && q.ids.every((id) => !k.ids.includes(id))).flatMap((q) => q.occ.filter(region));
    const covers = k.occ.filter(region).map((o) => longer.filter((q) => !q.tainted && q.len > o.len && q.at <= o.at && o.at + o.len <= q.at + q.len));
    return !covers.every((xs) => xs.some((q) => rClosed(f, q)));
  });
  const firstAt = (id: string): number => Math.min(...keys.filter((k) => k.ids.includes(id)).map((k) => k.occ[0]!.at), Infinity);
  const ordered = (ids: Iterable<string>): string[] => [...new Set(ids)].sort((p, q) => firstAt(p) - firstAt(q) || (p < q ? -1 : p > q ? 1 : 0));
  const out = (summary: string, judged: RKey[] = []): RResult => ({
    summary,
    judged: judged.map((k) => ({ kind: k.kind, key: k.key, who: k.who, ids: [...k.ids].sort() })),
    veto,
    beforeCap: K,
    fold: f,
  });

  if (veto) return out("veto");
  if (K.length === 0) return out("none");
  if (K.length > 4) return out(`ambiguous cap [${ordered(K.flatMap((k) => k.ids)).join(",")}]`);
  const v = new Map(K.map((k) => [`${k.kind}|${k.key}`, verdictOf({ kind: k.kind, key: k.key })]));
  const vOf = (k: RKey) => v.get(`${k.kind}|${k.key}`)!;
  if (K.some((k) => vOf(k) === "unavailable")) return out("unavailable", K);
  const P = K.filter((k) => vOf(k) === "pass");
  if (P.length === 0) return out("not_asked", K);

  const inReplyRegion = (k: RKey): boolean => clar !== undefined && k.ids.some((id) => ownerOcc(id).some((o) => o.at >= clar.replyAt));
  const co = (id: string, k: RKey): boolean => {
    const region = (o: ROcc) => (clar === undefined ? true : inReplyRegion(k) ? o.at >= clar.replyAt : o.at < clar.replyAt);
    return ownerOcc(id).some((o) => !o.tainted && region(o) && k.occ.some((q) => disjoint(o, q)));
  };
  // An owner (of an Agent the key denotes) whose name or handle key IS the shared name: the narrowing cannot be read.
  const ownerIsName = (k: RKey): boolean => k.ids.some((id) => keysOf.get(id)!.ownerName === k.key || keysOf.get(id)!.ownerHandle === k.key);
  const N = new Map<RKey, string[]>();
  for (const k of P) {
    if (k.kind === "handle" || k.ids.length === 1 || ownerIsName(k)) N.set(k, k.ids);
    else {
      const O = k.ids.filter((id) => co(id, k));
      N.set(k, O.length === 1 ? O : k.ids);
    }
  }
  const T = new Set([...N.values()].flat());
  if (T.size > 1) return out(`ambiguous many [${ordered(T).join(",")}]`, K);
  const y = [...T][0]!;
  const Y = byId.get(y)!;
  if (Y.self) return out("not_named", K);
  const hk = K.find((k) => k.kind === "handle" && k.key === keysOf.get(y)!.handle && k.ids.includes(y));
  if (hk && vOf(hk) === "fail") return out(`whose handle_failed [${y}]`, K);
  const byHandle = hk !== undefined && vOf(hk) === "pass";
  const nk = byHandle ? hk! : P.find((k) => k.kind === "name" && N.get(k)!.includes(y))!;
  const confirmed = clar !== undefined && clar.firstContact === y;
  // A9/A10, R-a, R-g.
  let elig: "ok" | "not_eligible" | "first_contact";
  if (!Y.discX || !Y.only) elig = "not_eligible";
  else if (byHandle) elig = Y.own || Y.history || Y.friend || Y.rowLive || confirmed ? "ok" : "first_contact";
  else if (!nk.occ.some((o) => !o.tainted)) elig = "not_eligible";
  else if (Y.own) elig = "ok";
  else if (Y.comemberOnly) elig = "not_eligible";
  // P1 fix round 1, E: a friend's or live row's Agent by a name only it has among the candidates is eligible without its owner typed.
  else elig = Y.history || ((Y.friend || Y.rowLive) && (co(y, nk) || nk.ids.length === 1)) ? "ok" : "not_eligible";
  if (elig !== "ok") return out(`whose ${elig} [${y}]`, K);
  if (clar !== undefined && !clar.asked.has(y)) return out(`ambiguous outside [${y}]`, K);
  const strong = byHandle ? Y.own || Y.history || Y.friend : nk.ids.length === 1 && (Y.own || Y.history);
  return out(`selected ${y} by ${byHandle ? "handle" : "name"} ${strong ? "STRONG" : "WEAK"}`, K);
}

/** Whether typed offset `at` is a place where NFC splits `t` (the reference's own test). */
const rSplitsAt = (t: string, at: number): boolean => rSplits(t).some(([o]) => o === at);

// =====================================================================================================================================
// The generator
// =====================================================================================================================================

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

/** Agent names: each with spellings that fold alike under R-e (the first is the registered one). */
const NAMES: ReadonlyArray<readonly string[]> = [
  ["阿默"],
  ["阿默默"],
  ["默"],
  ["Amo", "amo", "AMO", "\u{FF21}\u{FF2D}\u{FF2F}"],
  ["Amos"],
  ["アモ", "\u{FF71}\u{FF93}"],
  ["아모", "\u{110B}\u{1161}\u{1106}\u{1169}"],
  ["아몬"],
  ["Ma\u{323}\u{301}", "Ma\u{301}\u{323}", "\u{FF2D}\u{FF41}\u{301}\u{323}", "M\u{1EA1}\u{301}"],
  ["Ma\u{301}\u{34F}\u{323}"],
  ["\u{301}名"],
  ["ガナ", "\u{FF76}\u{FF9E}\u{FF85}", "カ\u{3099}ナ"],
  ["株式"],
  ["明天"],
  ["Zo\u{EB}", "Zoe\u{308}", "ZO\u{CB}"],
  ["Σοφος", "σοφοσ", "ΣΟΦΟΣ"],
  ["Lin.Amo"],
  ["@lin.amo"],
  ["团子"],
  ["\u{FB01}x", "fix"],
  ["小默🌸", "小默", "小✨默", "🌸 小默 👍🏽"],
];
const OWNERS: ReadonlyArray<{ id: string; handle: string; names: readonly string[] }> = [
  { id: "A", handle: "ann", names: ["安娜", "Ann"] },
  // "阿默家" and "Amo Kai" hold an Agent's name (fix round 4, B-i: an owner key that contains the name is the owner typed, and counts).
  { id: "L", handle: "lin", names: ["小林", "Lin", "@ghost", "阿默家"] },
  { id: "B", handle: "bea", names: ["贝贝", "Bea", "Amo"] },
  { id: "K", handle: "kai", names: ["カイ", "Kai", "카이", "@kai", "Amo Kai"] },
];
const PARTS = ["amo", "mo", "bot", "am", "amwww", "xa", "zz"];
const FILLER = [
  "请", "帮我问问", "跟", "说一下", "的", "和", "に聞いて", "の", "さん", "에게", " ask ", " about ", " and ", " don't ", " 不要 ", "周六行吗",
  "🙂", "👍🏽", "。", "\u{FF0C}", "\u{FF01}", "\u{FF1F}", "\n", " ", "  ", "\u{FF1A}", "'s ", "’s ", "x", "ok", "1", "e",
];
const PUNCT = ["@", ".", "/", "\\", "-", "+", "=", "_", ":", "「", "」", "“", "”", '"', "'", "`", "https://", "e.test/", "\u{FF20}", "\u{FF0E}", "\u{FF9E}", "\u{FF9F}"];
const MARKS = ["\u{301}", "\u{323}", "\u{3099}", "\u{308}"];
const INVISIBLE = ["\u{200B}", "\u{200C}", "\u{200D}", "\u{2060}", "\u{FEFF}", "\u{AD}", "\u{34F}", "\u{202E}", "\u{2066}", "\u{E0041}", "\u{FE0F}", "\u{180E}", "\u{115F}"];

interface World {
  rows: Row[];
  spellings: string[];
  owners: string[];
}

function world(r: Rng, names: ReadonlyArray<readonly string[]> = NAMES): World {
  const owners = OWNERS.map((o) => ({ ...o, name: pick(r, o.names) }));
  const n = 6 + Math.floor(r() * 5);
  const rows: Row[] = [];
  const used = new Set<string>();
  const spellings: string[] = [];
  for (let i = 0; i < n; i++) {
    const self = i === 0;
    const owner = self ? owners[0]! : pick(r, owners);
    let part = self ? "xa" : pick(r, PARTS);
    while (used.has(`${owner.handle}.${part}`)) part = `${pick(r, PARTS)}${i}`;
    used.add(`${owner.handle}.${part}`);
    const ns = self ? ["小助"] : pick(r, names);
    const own = owner.id === "A";
    const row: Row = {
      id: `${owner.id}${i}`,
      name: ns[0]!,
      handle: `${owner.handle}.${part}`,
      ownerId: owner.id,
      ownerName: owner.name,
      ownerHandle: owner.handle,
      self,
      circle: self || chance(r, 0.85),
      own,
      friend: !own && chance(r, 0.4),
      rowLive: !own && chance(r, 0.3),
      history: !own && chance(r, 0.35),
      comemberOnly: false,
      discX: own || chance(r, 0.9),
      only: chance(r, 0.95),
    };
    row.comemberOnly = !own && !row.friend && !row.rowLive && !row.history && chance(r, 0.5);
    rows.push(row);
    spellings.push(...ns, `@${row.handle}`, `@${row.handle.toUpperCase()}`);
  }
  const ownerSpellings = owners.flatMap((o) => [...o.names, `@${o.handle}`]);
  spellings.push(...ownerSpellings);
  return { rows, spellings, owners: ownerSpellings };
}

function piece(r: Rng, w: World): string {
  const x = r();
  if (x < 0.45) return pick(r, w.spellings);
  if (x < 0.75) return pick(r, FILLER);
  if (x < 0.87) return pick(r, PUNCT);
  if (x < 0.93) return pick(r, MARKS);
  return pick(r, INVISIBLE);
}
function message(r: Rng, w: World, parts = 2 + Math.floor(r() * 7)): string {
  let out = "";
  for (let i = 0; i < parts; i++) out += piece(r, w);
  return out;
}
/** 1–3 messages; a message may begin with a mark. */
function messages(r: Rng, w: World): string[] {
  const n = chance(r, 0.6) ? 1 : 2 + Math.floor(r() * 2);
  return Array.from({ length: n }, () => (chance(r, 0.15) ? pick(r, MARKS) : "") + message(r, w));
}
/** Owners and keys a few characters apart (where co and insertions between them matter). */
function spaced(r: Rng, w: World): string {
  const gaps = [" ", " x ", " and ", "，", " ask ", "的", "说", " 和 ", "  ", " ok "];
  let out = "";
  for (let i = 0, n = 3 + Math.floor(r() * 5); i < n; i++) out += i % 2 === 1 ? pick(r, gaps) : chance(r, 0.5) ? pick(r, w.owners) : pick(r, w.spellings);
  return out;
}
const TWIN_NAMES: ReadonlyArray<readonly string[]> = [NAMES[0]!, NAMES[1]!, NAMES[3]!, NAMES[8]!];

/**
 * Integration part 3, item 1 (final review B-i): same-named Agents one of which is owned by a person called like them — "Ask Amo's Amo to
 * meet Bea". Two Agents of the circle of different owners get one name; one of those owners is given that name (in another equivalent
 * spelling, sometimes); the texts put the name as owner and as Agent beside the other owners.
 */
function homonym(r: Rng): { w: World; parts: string[] } {
  const w = world(r, TWIN_NAMES);
  const ns = pick(r, [NAMES[0]!, NAMES[3]!, NAMES[8]!, NAMES[11]!]);
  const others = w.rows.filter((x) => !x.self);
  const p = pick(r, others);
  const elsewhere = others.filter((x) => x.ownerId !== p.ownerId);
  const q = elsewhere.length > 0 ? pick(r, elsewhere) : undefined;
  const ownerName = pick(r, ns);
  const rows = w.rows.map((x) => {
    let y = x;
    if (x.id === p.id || (q !== undefined && x.id === q.id)) y = { ...y, name: ns[0]!, circle: true };
    if (x.ownerId === p.ownerId) y = { ...y, ownerName };
    return y;
  });
  const other = rows.find((x) => q !== undefined && x.id === q.id) ?? pick(r, rows);
  const spell = () => pick(r, ns);
  const templates = [
    () => `Ask ${spell()}'s ${spell()} to meet ${other.ownerName}`,
    () => `Ask ${other.ownerName}'s ${spell()}`,
    () => `问${spell()}的${spell()}，也提到${other.ownerName}`,
    () => `让${spell()}告诉${other.ownerName}`,
    () => `ask ${spell()}`,
    () => `${spell()}の${spell()}に聞いて`,
    () => `ask @${p.ownerHandle}'s ${spell()}`,
    () => spaced(r, { ...w, rows, spellings: [...w.spellings, ...ns], owners: [...w.owners, ownerName] }),
  ];
  return { w: { ...w, rows, spellings: [...w.spellings, ...ns], owners: [...w.owners, ownerName] }, parts: [pick(r, templates)()] };
}

/** A clarification: an ask-back's S and its stored mapping (keys as shown), Agents renamed since, newcomers with an old name. */
function clarification(r: Rng, w: World): { parts: string[]; c: Clarify; rows: Row[] } {
  const others = w.rows.filter((x) => !x.self);
  const asked = new Set(
    [...others]
      .sort(() => r() - 0.5)
      .slice(0, 1 + Math.floor(r() * 3))
      .map((x) => x.id),
  );
  const extra = chance(r, 0.4) ? pick(r, others).id : null;
  const oldNames = new Map<string, string>();
  let rows = w.rows.map((x) => {
    if (!asked.has(x.id) && x.id !== extra) return x;
    // The keys as they were when the ask-back was shown (the reference's own key function).
    const stored = rKeysOf(x);
    oldNames.set(x.id, x.name);
    const renamed = chance(r, 0.3) ? pick(r, NAMES)[0]! : x.name;
    return { ...x, name: renamed, stored };
  });
  if (chance(r, 0.35) && oldNames.size > 0) {
    // A newcomer: an Agent outside the mapping now called like one of S was.
    const name = pick(r, [...oldNames.values()]);
    const free = rows.filter((x) => !x.self && x.stored === undefined);
    if (free.length > 0) {
      const id = pick(r, free).id;
      rows = rows.map((x) => (x.id === id ? { ...x, name, circle: true } : x));
    }
  }
  const earlier = messages(r, w);
  const reply = messages(r, w);
  const parts = [...earlier, ...reply];
  const replyAt = rFold(parts).partAt[earlier.length]!;
  return { parts, rows, c: { asked, replyAt, firstContact: chance(r, 0.3) ? [...asked][0]! : null } };
}

function judgeFor(seed: number, unavailable = 0.04): (k: { kind: string; key: string }) => RVerdict {
  return (k) => {
    const x = createHash("sha256").update(`${seed}|${k.kind}:${k.key}`).digest().readUInt32BE(0) / 4294967296;
    return x < unavailable ? "unavailable" : x < 0.62 ? "pass" : "fail";
  };
}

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
/** Insertions are tried at every code point boundary of a text of at most this many code points. */
const EXHAUSTIVE_UP_TO = 10;
const shuffle = <T>(r: Rng, xs: readonly T[]): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
};
const why = (seed: number, parts: readonly string[], rows: readonly Row[], extra = ""): string =>
  `seed ${seed}\nparts ${JSON.stringify(parts)}\nrows ${JSON.stringify(rows.map((x) => [x.id, x.name, x.handle, x.ownerName, x.stored?.name]))}\n${extra}`;

/** Every code point boundary of `t` (UTF-16 offsets) when it is short, else `n` of them at random (both ends included). */
function boundaries(r: Rng, t: string, n = 4): number[] {
  const cps = [...t];
  const all: number[] = [0];
  let off = 0;
  for (const c of cps) all.push((off += c.length));
  if (cps.length <= EXHAUSTIVE_UP_TO) return all;
  return [0, off, ...shuffle(r, all.slice(1, -1)).slice(0, n)];
}
/** An insertion into one message: keys, key prefixes and suffixes, punctuation, WORD characters, marks, invisibles, filler. */
function insertion(r: Rng, w: World): string {
  const x = r();
  const s = pick(r, w.spellings);
  const cps = [...s];
  if (x < 0.25) return s;
  if (x < 0.35) return cps.slice(0, 1 + Math.floor(r() * cps.length)).join("");
  if (x < 0.45) return cps.slice(Math.floor(r() * cps.length)).join("");
  if (x < 0.65) return pick(r, PUNCT);
  if (x < 0.75) return pick(r, ["x", "k", "s", "é", "1", "_", "o", "о"]);
  if (x < 0.82) return pick(r, MARKS);
  if (x < 0.9) return pick(r, INVISIBLE);
  return pick(r, FILLER);
}

// =====================================================================================================================================
// The properties
// =====================================================================================================================================

describe("resolver v4: production equals the independent reference", () => {
  test("ordinary turns (1–3 messages) and clarifications with stored key mappings: the same decision, the same judged keys, the same `who`", () => {
    let clarifications = 0;
    let selected = 0;
    for (let seed = 1; seed <= SEEDS * 2; seed++) {
      const r = mulberry32(seed);
      const h = chance(r, 0.1) ? homonym(r) : null;
      const w = h?.w ?? world(r, chance(r, 0.3) ? TWIN_NAMES : NAMES);
      const verdict = judgeFor(seed);
      const clar = chance(r, 0.35) ? clarification(r, w) : null;
      const parts = clar?.parts ?? h?.parts ?? (chance(r, 0.3) ? [spaced(r, w)] : messages(r, w));
      const rows = clar?.rows ?? w.rows;
      const ref = reference(parts, rows, verdict, clar?.c);
      const got = resolveText(parts, rows, verdict, clar?.c);
      const mine = got.asked.map((k) => ({ kind: k.kind as string, key: k.key, who: k.who, ids: [...k.ids].sort() }));
      const sortK = (xs: typeof mine) => [...xs].sort((p, q) => (`${p.kind}|${p.key}` < `${q.kind}|${q.key}` ? -1 : 1));
      const w1 = why(seed, parts, rows, clar ? `clarification ${JSON.stringify([...clar.c.asked])} replyAt ${clar.c.replyAt}` : "");
      expect(summary(got.decision), w1).toBe(ref.summary);
      expect(got.reading.veto, w1).toBe(ref.veto);
      if (!ref.veto && ref.judged.length <= 4) expect(sortK(mine), w1).toEqual(sortK(ref.judged));
      expect(got.reading.folded.joined, w1).toBe(ref.fold.chars.map((x) => x.c).join(""));
      if (clar) clarifications++;
      if (got.decision.outcome === "selected") selected++;
    }
    expect(clarifications).toBeGreaterThan(SEEDS / 2);
    expect(selected).toBeGreaterThan(SEEDS / 10);
  });

  test("same-named Agents one of whose owners is called like them (integration part 3, item 1): the same decision as the reference, and never a selection by that shared name", () => {
    let asked = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed + 5_000_000);
      const { w, parts } = homonym(r);
      const verdict = chance(r, 0.5) ? () => "pass" as const : judgeFor(seed);
      const ref = reference(parts, w.rows, verdict);
      const got = resolveText(parts, w.rows, verdict).decision;
      const w1 = why(seed, parts, w.rows);
      expect(summary(got), w1).toBe(ref.summary);
      if (got.outcome === "ambiguous" && got.reason === "many") asked++;
      if (got.outcome === "selected" && got.selection.by === "name") {
        const key = rKeysOf(w.rows.find((x) => x.id === got.selection.id)!).name;
        const same = w.rows.filter((x) => x.circle && rKeysOf(x).name === key);
        if (same.length > 1) expect(same.some((x) => rKeysOf(x).ownerName === key), w1).toBe(false);
      }
    }
    expect(asked).toBeGreaterThan(SEEDS / 10);
  });

  test("A4: production's occurrences of every key equal the reference's scan, in every generated text", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const parts = messages(r, w);
      const f = fold(parts);
      const rf = rFold(parts);
      for (const s of new Set(w.spellings.map(rKey))) {
        expect(
          occurrences(f, s).map((o) => `${o.at}:${o.tainted}`),
          why(seed, parts, w.rows, `key ${JSON.stringify(s)}`),
        ).toEqual(rOcc(rf, s).map((o) => `${o.at}:${o.tainted}`));
      }
    }
  });
});

describe("resolver v4: properties (R-j scopes)", () => {
  test("B1 pure: the decision is a function of (the typed messages with their code points, the rows, the verdict per key, the stored ask-back) — the same inputs, copied, in any row order, after other decisions, give the same decision", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const other = world(mulberry32(seed + 1_000_000));
      const verdict = judgeFor(seed);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const parts = clar?.parts ?? messages(r, w);
      const rows = clar?.rows ?? w.rows;
      // Something else decided first on the same text (other rows, other verdicts): no state may carry over. The expected decision is
      // the independent reference's.
      resolveText(parts, other.rows, judgeFor(seed + 7));
      const reference1 = reference(parts, rows, verdict, clar?.c).summary;
      expect(summary(resolveText(structuredClone(parts), structuredClone(rows), verdict, clar ? { ...clar.c, asked: new Set(clar.c.asked) } : undefined).decision), why(seed, parts, rows)).toBe(reference1);
      const first = summary(resolveText(parts, rows, verdict, clar?.c).decision);
      resolveText(parts, shuffle(r, other.rows), judgeFor(seed + 9));
      const again = summary(resolveText(parts, shuffle(r, rows), verdict, clar?.c).decision);
      expect(first, why(seed, parts, rows)).toBe(reference1);
      expect(again, why(seed, parts, rows)).toBe(reference1);
    }
  });

  test("B2, as R-e makes it true: inserting code points whose fold is empty at a place where NFC splits the text — before and after the insertion — changes no decision (verdicts fixed); every boundary of a short text tried", () => {
    let tried = 0;
    let notSplit = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const parts = messages(r, w);
      const m = Math.floor(r() * parts.length);
      const verdict = judgeFor(seed);
      const before = summary(resolveText(parts, w.rows, verdict).decision);
      for (const at of boundaries(r, parts[m]!)) {
        for (const inv of [pick(r, INVISIBLE), pick(r, INVISIBLE)]) {
          expect(foldCodePoint(inv), JSON.stringify(inv)).toBe("");
          const t = parts[m]!;
          const t2 = t.slice(0, at) + inv + t.slice(at);
          // The precondition, by the reference's own test: NFC splits t at `at`, and t2 at both ends of the insertion.
          if (!(rSplitsAt(t, at) && rSplitsAt(t2, at) && rSplitsAt(t2, at + inv.length))) {
            notSplit++;
            continue;
          }
          tried++;
          const parts2 = parts.map((p, i) => (i === m ? t2 : p));
          expect(summary(resolveText(parts2, w.rows, verdict).decision), why(seed, parts2, w.rows, `inserted at ${at}`)).toBe(before);
        }
      }
    }
    expect(tried).toBeGreaterThan(SEEDS * 4);
    expect(notSplit).toBeGreaterThan(0);
  });

  test("B2's limit under R-e: an invisible code point between a base and its marks can change the key (U+034F blocks canonical reordering before the fold drops it)", () => {
    const row = (id: string, name: string, ownerId: string): Row => ({
      id, name, handle: `${ownerId.toLowerCase()}.${id}`, ownerId, ownerName: ownerId === "L" ? "Lin" : "Bea", ownerHandle: ownerId === "L" ? "lin" : "bea",
      self: false, circle: true, own: false, friend: false, rowLive: false, history: true, comemberOnly: false, discX: true, only: true,
    });
    const x: Row = { ...row("X", "小助", "A"), ownerHandle: "ann", self: true, own: true, history: false };
    const rows = [x, row("L1", "Ma\u{301}\u{34F}\u{323}", "L"), row("B1", "Ma\u{323}\u{301}", "B")];
    const pass = () => "pass" as const;
    expect(summary(resolveText("ask Ma\u{301}\u{323}", rows, pass).decision)).toBe("selected B1 by name STRONG");
    expect(summary(resolveText("ask Ma\u{301}\u{34F}\u{323}", rows, pass).decision)).toBe("selected L1 by name STRONG");
    expect(rSplitsAt("ask Ma\u{301}\u{323}", 6)).toBe(false);
  });

  test("B3 insertion (an ordinary turn, verdicts fixed): when T selects A and T with I inserted selects B ≠ A, a key of B or of B's owner occurs in T′ within two folded characters of F(I) — every boundary of a short text tried", () => {
    let switched = 0;
    for (let seed = 1; seed <= SEEDS * 16; seed++) {
      const r = mulberry32(seed);
      const h = chance(r, 0.15) ? homonym(r) : null;
      const w = h?.w ?? world(r, chance(r, 0.7) ? TWIN_NAMES : NAMES);
      const parts = h?.parts ?? (chance(r, 0.6) ? [spaced(r, w)] : messages(r, w));
      const verdict = judgeFor(seed, 0);
      const d0 = resolveText(parts, w.rows, verdict).decision;
      if (d0.outcome !== "selected") continue;
      const m = Math.floor(r() * parts.length);
      for (const [at, ins] of boundaries(r, parts[m]!, 8).flatMap((b) => [0, 1, 2].map(() => [b, insertion(r, w)] as const))) {
        const parts2 = parts.map((p, i) => (i === m ? p.slice(0, at) + ins + p.slice(at) : p));
        const d1 = resolveText(parts2, w.rows, verdict).decision;
        if (d1.outcome !== "selected" || d1.selection.id === d0.selection.id) continue;
        switched++;
        // F(I) by the reference: the folded characters whose NFC code point's typed range meets the insertion.
        const rf = rFold(parts2);
        const from = parts2.slice(0, m).reduce((n, p) => n + p.length + 1, 0) + at;
        const to = from + ins.length;
        const touched = rf.chars.map((c, i) => [c, i] as const).filter(([c]) => rf.cpTyped[c.cp]![0] < to && rf.cpTyped[c.cp]![1] > from).map(([, i]) => i);
        const lo = touched.length > 0 ? touched[0]! : rf.chars.findIndex((c) => rf.cpTyped[c.cp]![0] >= from);
        const hi = touched.length > 0 ? touched.at(-1)! : lo - 1;
        const b = w.rows.find((x) => x.id === d1.selection.id)!;
        const k = rKeysOf(b);
        const near = [k.name, k.handle, k.ownerName, k.ownerHandle]
          .filter((s): s is string => s !== null)
          .some((s) => rOcc(rf, s).some((o) => o.at - 2 <= hi && o.at + o.len - 1 + 2 >= lo));
        expect(near, why(seed, parts2, w.rows, `${JSON.stringify(parts)} → inserted ${JSON.stringify(ins)} at ${at}: ${summary(d0)} → ${summary(d1)}`)).toBe(true);
      }
    }
    expect(switched).toBeGreaterThan(25);
    // (24 000 seeds, every boundary of a short text: 14–25 s on this machine under the suite's load — its own limit, not the default 15 s.)
  }, 120_000);

  test("B4 typed (R-g): a selected Agent has a key that occurs in the judged text (by the reference's scan) and passed; by name, that key has an untainted occurrence — the owner's own Agents included", () => {
    let checked = 0;
    for (let seed = 1; seed <= SEEDS * 4; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const verdict = judgeFor(seed);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const parts = clar?.parts ?? (chance(r, 0.5) ? [spaced(r, w)] : messages(r, w));
      const rows = clar?.rows ?? w.rows;
      const { decision: d } = resolveText(parts, rows, verdict, clar?.c);
      if (d.outcome !== "selected") continue;
      checked++;
      const w1 = why(seed, parts, rows, summary(d));
      const ref = reference(parts, rows, verdict, clar?.c);
      const y = rows.find((x) => x.id === d.selection.id)!;
      const ks = rKeysOf(y);
      const key = d.selection.by === "handle" ? ks.handle : ks.name;
      const kind = d.selection.by;
      const judgedK = ref.judged.find((k) => k.kind === kind && k.key === key);
      expect(judgedK, w1).toBeDefined();
      expect(judgedK!.ids, w1).toContain(y.id);
      expect(verdict({ kind, key: key! }), w1).toBe("pass");
      expect(rOcc(ref.fold, key!).length, w1).toBeGreaterThan(0);
      if (kind === "name") expect(rOcc(ref.fold, key!).some((o) => !o.tainted), w1).toBe(true);
    }
    expect(checked).toBeGreaterThan(SEEDS / 10);
  });

  test("B5 same name: a selected Agent sharing its folded name with another of the circle was picked by its handle, or by co for it alone (the reference's co); exchanging every flag of two same-named Agents never changes which Agent is selected", () => {
    let byCo = 0;
    let twins = 0;
    for (let seed = 1; seed <= SEEDS * 3; seed++) {
      const r = mulberry32(seed);
      // A quarter of the seeds: same-named Agents one of whose owners is called like them (integration part 3, item 1).
      const h = chance(r, 0.25) ? homonym(r) : null;
      const w = h?.w ?? world(r, TWIN_NAMES);
      const parts = h?.parts ?? (chance(r, 0.6) ? [spaced(r, w)] : messages(r, w));
      const verdict = judgeFor(seed);
      const { decision: d } = resolveText(parts, w.rows, verdict);
      const named = new Map<string, Row[]>();
      for (const x of w.rows.filter((x) => x.circle)) {
        const k = rKeysOf(x).name;
        if (k !== null) named.set(k, [...(named.get(k) ?? []), x]);
      }
      const w1 = why(seed, parts, w.rows, summary(d));
      if (d.outcome === "selected" && d.selection.by === "name") {
        const y = w.rows.find((x) => x.id === d.selection.id)!;
        const same = named.get(rKeysOf(y).name ?? "") ?? [];
        if (same.length > 1) {
          byCo++;
          const rf = rFold(parts);
          const key = rKeysOf(y).name!;
          const kOcc = rOcc(rf, key);
          const coOf = (x: Row) => {
            const kx = rKeysOf(x);
            const owned = [...(kx.ownerName !== null ? rOcc(rf, kx.ownerName) : []), ...rOcc(rf, kx.ownerHandle)].filter((o) => !o.tainted);
            return owned.some((o) => kOcc.some((q) => disjoint(o, q)));
          };
          // No owner of the same-named Agents is called by the name itself (that narrowing is undecidable, it asks back).
          expect(same.some((x) => rKeysOf(x).ownerName === key || rKeysOf(x).ownerHandle === key), w1).toBe(false);
          expect(coOf(y), w1).toBe(true);
          expect(same.filter((x) => x.id !== y.id).some(coOf), w1).toBe(false);
        }
      }
      const pair = [...named.values()].find((xs) => xs.length > 1);
      if (pair === undefined) continue;
      twins++;
      const [p, q] = pair;
      const FLAGS = ["own", "friend", "rowLive", "history", "comemberOnly", "discX", "only"] as const;
      const swapped = w.rows.map((x) => {
        if (x.id !== p!.id && x.id !== q!.id) return x;
        const from = x.id === p!.id ? q! : p!;
        return { ...x, ...Object.fromEntries(FLAGS.map((f) => [f, from[f]])) };
      });
      const d2 = resolveText(parts, swapped, verdict).decision;
      if (d.outcome === "selected" && d2.outcome === "selected") expect(d2.selection.id, `${w1}\nswapped ${p!.id}/${q!.id} → ${summary(d2)}`).toBe(d.selection.id);
    }
    expect(twins).toBeGreaterThan(SEEDS);
    expect(byCo).toBeGreaterThan(50);
  });

  test("B6 veto absorbs (an actual veto by the REFERENCE, of a fresh decision): not_named for every judge, and with content appended", () => {
    let vetoes = 0;
    let ownerNamedAt = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const parts = messages(r, w);
      if (!reference(parts, w.rows, () => "pass").veto) continue;
      vetoes++;
      if (w.rows.some((x) => x.ownerName.startsWith("@") && parts.join("\n").includes(x.ownerName))) ownerNamedAt++;
      for (const s of [seed, seed + 1, seed + 2]) {
        const all: Array<(k: { kind: string; key: string }) => RVerdict> = [judgeFor(s), () => "pass", () => "fail", () => "unavailable"];
        for (const v of all) expect(resolveText(parts, w.rows, v).decision.outcome, why(seed, parts, w.rows)).toBe("veto");
      }
      const longer = [...parts, `阿默 Amo @${w.rows[1]!.handle} 小林`];
      if (reference(longer, w.rows, () => "pass").veto) expect(resolveText(longer, w.rows, () => "pass").decision.outcome).toBe("veto");
    }
    expect(vetoes).toBeGreaterThan(100);
    expect(ownerNamedAt).toBeGreaterThan(0);
  });

  test("B7 strength (R-b, R-c): a selection is STRONG exactly when it is by a passed handle of an own, history or friend's Agent, or by a name that denotes it alone in the circle (in a clarification's earlier turns: by the stored mapping) when it is own or has history; a co-member-only Agent of another owner only by handle", () => {
    let strong = 0;
    let weak = 0;
    for (let seed = 1; seed <= SEEDS * 4; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const clar = chance(r, 0.3) ? clarification(r, w) : null;
      const parts = clar?.parts ?? (chance(r, 0.5) ? [spaced(r, w)] : messages(r, w));
      const rows = clar?.rows ?? w.rows;
      const verdict = judgeFor(seed);
      const { decision: d } = resolveText(parts, rows, verdict, clar?.c);
      if (d.outcome !== "selected") continue;
      const y = rows.find((x) => x.id === d.selection.id)!;
      const w1 = why(seed, parts, rows, summary(d));
      let expected: boolean;
      if (d.selection.by === "handle") expected = y.own || y.history || y.friend;
      else {
        const ref = reference(parts, rows, verdict, clar?.c);
        const k = ref.judged.find((x) => x.kind === "name" && x.key === rKeysOf(y).name)!;
        expected = k.ids.length === 1 && (y.own || y.history);
      }
      expect(d.strong, w1).toBe(expected);
      if (!y.own && y.comemberOnly) expect(d.selection.by, w1).toBe("handle");
      if (d.strong) strong++;
      else weak++;
    }
    expect(strong).toBeGreaterThan(20);
    expect(weak).toBeGreaterThan(20);
  });

  test("the cap: more than 4 keys left after nesting ask back with no verdict asked", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const r = mulberry32(seed);
      const w = world(r);
      const parts = [message(r, w) + message(r, w)];
      let asked = 0;
      const ref = reference(parts, w.rows, () => "pass");
      if (ref.veto || ref.beforeCap.length <= 4) continue;
      const { decision } = resolveText(parts, w.rows, () => (asked++, "pass"));
      expect(asked).toBe(0);
      expect(decision).toMatchObject({ outcome: "ambiguous", reason: "cap" });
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
      h.update(`${cp.toString(16)}:${flags}:${f}:${nfc === c ? "" : nfc}\u{0}`);
    }
    // Node's ICU and Unicode tables at the time this was written (node 25/26, Unicode 16/17). A different value means the runtime's Unicode
    // data changed: read the release's changes, re-run the resolver's tests, and only then update this value.
    expect(h.digest("hex"), `Unicode ${process.versions.unicode}, ICU ${process.versions.icu}`).toBe(PINNED);
  });

  test("R-e's canonical ordering and composition: each mark's combining class (by its order against reference marks) and each canonical composite's recomposition hash to the pinned value", () => {
    // Reference marks of known classes: 1, 7, 9, 202, 216, 220, 230, 232, 233, 234, 240.
    const refs = [0x334, 0x93c, 0x94d, 0x327, 0x31b, 0x323, 0x301, 0x315, 0x35c, 0x35d, 0x345].map((x) => String.fromCodePoint(x));
    const h = createHash("sha256");
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      const d = c.normalize("NFD");
      let line = "";
      if (/^\p{M}$/u.test(c) && d === c) line += refs.map((m) => `${(c + m).normalize("NFD") === c + m ? 0 : 1}${(m + c).normalize("NFD") === m + c ? 0 : 1}`).join("");
      if (d !== c) line += `:${d.normalize("NFC") === c ? 1 : 0}`;
      if (line !== "") h.update(`${cp.toString(16)}${line}\u{0}`);
    }
    expect(h.digest("hex"), `Unicode ${process.versions.unicode}, ICU ${process.versions.icu}`).toBe(PINNED_CANONICAL);
  });
});

/** Recorded on this lane's runtime (see the tests above for what an update means). */
const PINNED = "3e133c40d3fada6c4e615d85b33b3f59ab935eab4aa1035597f3eee249d6e4f5";
const PINNED_CANONICAL = "b4a16b66b69b9c98246dcb002de93b962e8444f3d4e4d5130af28fd3316efded";
