/**
 * Errands (托办), lane A: the recipient resolver, v4 (.superpowers/sdd/2026-11-22-polish/errands-resolver-v4-design.md with the controller's
 * rulings R-a…R-k, errands-resolver-v4-rulings.md). PURE: no clock, no locale, no segmenter, no database. It reads, from the owner A's own
 * typed words, WHICH Agent A wants contacted; the judge (`intent`, asked once per key) must then agree.
 *
 * The whole of it, in order:
 *  - INPUT (A0): the typed text of a turn is its messages joined by `SEPARATOR` (`\n`). The separator is a starter that composes with
 *    nothing, so under NFC nothing of one message combines with, reorders into or attaches to another message or the separator; it is not
 *    WORD, not a mark and not taint punctuation, so each message reads at its edges as a text does at its start and end; and no occurrence
 *    contains a separator.
 *  - FOLD (A1 with R-e, literally and in this order): the WHOLE typed text is put into NFC; then each code point of the result is folded
 *    on its own — NFKD, each code point upper-cased then each result lower-cased, NFKD again, Default_Ignorable code points dropped (by the
 *    fold, after NFC: an ignorable that blocks canonical reordering or composition has done so before it is dropped), vertical space → `\n`,
 *    other white space → U+0020 — and the folds are concatenated. Every folded character keeps its NFC code point; every NFC code point
 *    knows the typed range it came from (a normalisation segment of the typed text). Keys are folded the same way.
 *  - SIGNS (2026-12-25): a sign of the fold that is no letter or digit (emoji, stars, hearts: app/shared/plain-name.mjs) counts neither in a
 *    name's key nor between the characters of one that occurs: 「小林」 finds 「小林🌸」. The fold keeps it, so what stands beside an occurrence
 *    is read as it was typed. A name of nothing else keeps its signs, and is looked for with them. Of several who are alike without them,
 *    the one whose name has just the signs typed (`wholeOf`) is meant: 「小林🌸」 is not 小林.
 *  - KEYS (A3, R-k): per candidate of the circle its nonempty name and remark keys, per candidate of W its handle key, per
 *    owner of an Agent of the circle (A included) its owner keys — the owner's NAME and the owner's HANDLE `@ownerhandle`, two kinds.
 *    Name, handle, owner-name and owner-handle keys are separate kinds even when their strings coincide; owner keys are never judged and
 *    never counted.
 *  - OCCURRENCE (A4): a key is a plain substring of the fold that begins at the first and ends at the last folded character of NFC code
 *    points, is not glued to a WORD character on a side where the key itself is WORD (or begins with `@`), is not followed by a combining
 *    mark and contains no separator. Keep every occurrence, even overlapping and nested ones, for the whole-key test in A7.
 *    TAINT: `@` `/` `\` before, `@` after, `. - + =` before joining a word, `.` after joining a word.
 *  - VETO (A5): a mention `@` that does not start an untainted occurrence of an Agent's handle key or of an owner's HANDLE key (an owner's
 *    display name that begins with `@` never answers a mention).
 *  - DECIDE (A7, R-a, R-b, R-g): veto → omit a name only when every occurrence lies strictly inside another candidate's untainted longer
 *    name that ends at a message boundary, white space or punctuation (a closing quote is one)
 *    → cap (more than 4 judged keys) → a verdict per key → the Agents each passing key denotes, narrowed by
 *    `co` when a name is shared (an untainted owner-key occurrence disjoint from some occurrence of the name key; every owner so
 *    typed counts, two or more ask back; an owner key equal to the shared name asks back) → one Agent,
 *    a failed handle, eligibility (by handle: discoverable, listed, a relationship or a confirmed first contact; by name: an untainted
 *    occurrence and own, or history, or a friend's or live-row Agent with its owner's name typed or its name unique among the candidates
 *    — P1 fix round 1, E) → in a clarification, a selection
 *    outside S asks back about it → strength.
 *  - CLARIFICATION (A8, R-f, R-i): the turn after an ask-back is read with the earlier turns. The Agents the ask-back's mapping holds carry
 *    the keys stored when it was shown; in the EARLIER turns a key denotes only by that mapping (never a current name, never a newcomer);
 *    in the reply, by the keys of W (the mapped Agents with their stored keys). Test nesting in the reply alone when judging its keys,
 *    in the earlier text alone on fallback. `who` is still a key's first occurrence in the joined text.
 */

import { isSign } from "../../../shared/plain-name.mjs";

/** The most keys judged for one decision (A6; R-k: each judged kind once). More → `ambiguous`, nothing asked. */
export const JUDGED_MAX = 4;
/** The most handles an ask-back lists (A7). The whole set is stored. */
export const SHOWN_MAX = 8;
/** What joins the messages of a turn, and the earlier turns to a reply (A0, A8). */
export const SEPARATOR = "\n";

// ---------- characters

const DEFAULT_IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u;
const VERTICAL = /^[\n\r\v\f\u0085\p{Zl}\p{Zp}]$/u;
const WHITE = /^\p{White_Space}$/u;
const MARK = /^\p{M}$/u;
/** Scripts written without spaces between words, by Script (not Script_Extensions) (A2). */
const UNSPACED =
  /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Bopomofo}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}\p{sc=Tibetan}]$/u;
const LETTER_NUMBER_MARK = /^[\p{L}\p{N}\p{M}]$/u;

/** A2: `_`, or a letter, number or mark of a script written with spaces. The text's start and end (undefined) are not WORD. */
export function isWord(c: string | undefined): boolean {
  return c !== undefined && (c === "_" || (LETTER_NUMBER_MARK.test(c) && !UNSPACED.test(c)));
}
// Test seam: Check boundary classification independently of the final match.
export const isUnspaced = (c: string): boolean => UNSPACED.test(c);
// Test seam: Check combining marks at individual code points.
export const isMark = (c: string): boolean => MARK.test(c);
// Test seam: Check ignorable characters before matching can hide their effect.
export const isDefaultIgnorable = (c: string): boolean => DEFAULT_IGNORABLE.test(c);

/**
 * Whether a code point's canonical decomposition begins with a starter (canonical combining class 0): U+0334 has class 1 and U+0345 class
 * 240, so a class above 1 reorders before U+0334 and a class below 240 reorders after U+0345. Used only to cut the typed text into
 * normalisation segments (what `who` maps back to); the keys and occurrences are read in the NFC text itself.
 */
function isStarter(c: string): boolean {
  const d = [...c.normalize("NFD")][0];
  if (d === undefined) return true;
  const LOW = String.fromCodePoint(0x334);
  const HIGH = String.fromCodePoint(0x345);
  return (d + LOW).normalize("NFD") === d + LOW && (HIGH + d).normalize("NFD") === HIGH + d;
}

// ---------- the fold

/** A1 on ONE code point (of the NFC text): NFKD, upper then lower per code point, NFKD, ignorables dropped, spaces. */
function foldChars(c: string): string[] {
  let cased = "";
  for (const u of c.normalize("NFKD")) for (const v of u.toUpperCase()) cased += v.toLowerCase();
  const out: string[] = [];
  for (const x of cased.normalize("NFKD")) {
    if (DEFAULT_IGNORABLE.test(x)) continue;
    out.push(VERTICAL.test(x) ? "\n" : WHITE.test(x) ? " " : x);
  }
  return out;
}

/** The fold of one code point alone (what the Unicode-table hash pins, and what decides that a code point is invisible here). */
// Test seam: Property tests compare each fold with its expansion.
export const foldCodePoint = (c: string): string => foldChars(c).join("");

/** A folded text: its characters, each knowing its NFC code point, and where each NFC code point stands in the typed text. */
export interface Folded {
  chars: string[];
  joined: string;
  /** UTF-16 offset in `joined` where a character begins → its index in `chars`. */
  index: Map<number, number>;
  /** `joined` and `index` without the signs (SIGNS). */
  plain: string;
  plainIndex: Map<number, number>;
  /** The NFC code point (index into `cps`) each folded character came from. */
  cp: number[];
  /** The character is the first (`start`) / last (`end`) folded character of its NFC code point. */
  start: boolean[];
  end: boolean[];
  /** The character is a separator between two messages (no occurrence contains one). */
  sep: boolean[];
  /** Each NFC code point's typed range `[from, to)` (UTF-16 offsets): the normalisation segment it belongs to. */
  cps: Array<[number, number]>;
  /** The folded index where each message (part) begins. */
  partAt: number[];
  /** The typed text: the parts joined by `SEPARATOR`. */
  text: string;
}

/**
 * A1 with R-e: see the file's comment. `input`: one message, or the messages of a turn (and of the earlier turns before a reply), joined
 * by `SEPARATOR`.
 */
export function fold(input: string | readonly string[]): Folded {
  const parts = typeof input === "string" ? [input] : [...input];
  const text = parts.join(SEPARATOR);
  const partStart: number[] = [];
  const sepAt = new Set<number>();
  {
    let at = 0;
    parts.forEach((p, n) => {
      if (n > 0) sepAt.add(at++);
      partStart.push(at);
      at += p.length;
    });
  }
  // Normalisation segments of the typed text: NFC(text) = the concatenation of NFC(segment). A cut before a code point whose decomposition
  // begins with a starter and that does not compose with the segment before it (nothing after a starter reorders or composes across it),
  // and on both sides of every separator.
  type Seg = { s: string; from: number; to: number; sep: boolean };
  let segs: Seg[] = [];
  {
    let at = 0;
    let afterSep = false;
    for (const cp of text) {
      const last = segs.at(-1);
      const isSep = sepAt.has(at);
      if (last === undefined || isSep || afterSep || (isStarter(cp) && (last.s + cp).normalize("NFC") === last.s.normalize("NFC") + cp.normalize("NFC"))) {
        segs.push({ s: cp, from: at, to: at + cp.length, sep: isSep });
      } else {
        last.s += cp;
        last.to = at + cp.length;
      }
      afterSep = isSep;
      at += cp.length;
    }
  }
  // Each segment cut further wherever its own NFC splits there (a mark that composes and reorders with nothing before it): a segment is
  // independent of the others under NFC, so a split of it is a split of the whole — `who` then maps to the fewest typed code points.
  segs = segs.flatMap((g) => {
    const cps = [...g.s];
    if (g.sep || cps.length < 2) return [g];
    const out: Seg[] = [];
    let from = 0;
    let off = 0;
    for (let i = 1; i < cps.length; i++) {
      off += cps[i - 1]!.length;
      const head = cps.slice(from, i).join("");
      const tail = cps.slice(i).join("");
      const whole = cps.slice(from).join("");
      if (head.normalize("NFC") + tail.normalize("NFC") === whole.normalize("NFC")) {
        out.push({ s: head, from: g.from + (off - head.length), to: g.from + off, sep: false });
        from = i;
      }
    }
    const rest = cps.slice(from).join("");
    out.push({ s: rest, from: g.to - rest.length, to: g.to, sep: false });
    return out;
  });
  if (segs.map((g) => g.s.normalize("NFC")).join("") !== text.normalize("NFC")) {
    // (Never seen: a segmentation the NFC of the whole does not confirm.) Each message is then one segment — only `who`'s typed range widens;
    // the keys and occurrences are read in the NFC text either way.
    segs = [];
    parts.forEach((p, n) => {
      if (n > 0) segs.push({ s: SEPARATOR, from: partStart[n]! - 1, to: partStart[n]!, sep: true });
      if (p !== "") segs.push({ s: p, from: partStart[n]!, to: partStart[n]! + p.length, sep: false });
    });
  }
  const out: Folded = { chars: [], joined: "", index: new Map(), plain: "", plainIndex: new Map(), cp: [], start: [], end: [], sep: [], cps: [], partAt: [], text };
  let part = 0;
  for (const g of segs) {
    while (part < partStart.length && partStart[part]! <= g.from) {
      out.partAt.push(out.chars.length);
      part++;
    }
    for (const c of g.s.normalize("NFC")) {
      const n = out.cps.length;
      out.cps.push([g.from, g.to]);
      const folded = foldChars(c);
      folded.forEach((x, i) => {
        out.index.set(out.joined.length, out.chars.length);
        out.joined += x;
        if (!isSign(x)) {
          out.plainIndex.set(out.plain.length, out.chars.length);
          out.plain += x;
        }
        out.chars.push(x);
        out.cp.push(n);
        out.start.push(i === 0);
        out.end.push(i === folded.length - 1);
        out.sep.push(g.sep);
      });
    }
  }
  while (part < partStart.length) {
    out.partAt.push(out.chars.length);
    part++;
  }
  return out;
}

/** A key's folded form (R-e: NFC, then the per-code-point fold). */
export const foldKey = (s: string): string => fold(s).joined;

// ---------- occurrences

/** An occurrence of a key in a fold: from character `at`, `len` characters, and whether it is tainted (A4). */
export interface Occurrence {
  at: number;
  len: number;
  tainted: boolean;
}

const JOINERS = new Set([".", "-", "+", "="]);

/** Every occurrence of `key` in `f` (A4, SIGNS): overlapping and nested ones included. */
export function occurrences(f: Folded, key: string): Occurrence[] {
  const k = [...key];
  const out: Occurrence[] = [];
  if (k.length === 0) return out;
  // (A handle has no signs, and none is read into one.)
  const [text, index] = k[0] === "@" || k.some(isSign) ? [f.joined, f.index] : [f.plain, f.plainIndex];
  for (let off = text.indexOf(key); off !== -1; off = text.indexOf(key, off + 1)) {
    const i = index.get(off);
    const last = index.get(off + key.length - k[k.length - 1]!.length);
    if (i === undefined || last === undefined) continue;
    const j = last + 1;
    // (1) whole NFC code points.
    if (!f.start[i] || !f.end[j - 1]) continue;
    // Never across a message separator.
    if (f.sep.slice(i, j).some(Boolean)) continue;
    // (A sign ends a name as a space does, the frame of a key too, which is a mark.)
    const beside = (c: string | undefined): string | undefined => (c !== undefined && isSign(c) ? " " : c);
    const b1 = beside(f.chars[i - 1]);
    const b2 = f.chars[i - 2];
    const a1 = beside(f.chars[j]);
    const a2 = f.chars[j + 1];
    // (2), (3): not glued to a WORD character where the key itself is WORD (or begins with `@`).
    if ((isWord(k[0]) || k[0] === "@") && isWord(b1)) continue;
    if (isWord(k[k.length - 1]) && isWord(a1)) continue;
    // (4): never before a combining mark.
    if (a1 !== undefined && MARK.test(a1)) continue;
    const tainted =
      b1 === "@" || b1 === "/" || b1 === "\\" || a1 === "@" || (b1 !== undefined && JOINERS.has(b1) && isWord(b2)) || (a1 === "." && isWord(a2));
    out.push({ at: i, len: j - i, tainted });
  }
  return out;
}

/** A5's mentions: every `@` with no WORD character before it and a WORD character after it. */
export function mentionsOf(f: Folded): number[] {
  const out: number[] = [];
  f.chars.forEach((c, i) => {
    if (c === "@" && !isWord(f.chars[i - 1]) && isWord(f.chars[i + 1])) out.push(i);
  });
  return out;
}

/** The typed range `[from, to)` of an occurrence: from its first code point's segment start to its last code point's segment end. */
export function typedRange(f: Folded, o: Occurrence): [number, number] {
  return [f.cps[f.cp[o.at]!]![0], f.cps[f.cp[o.at + o.len - 1]!]![1]];
}

// ---------- rows and keys

/** What the rules read of an Agent (A0): flags are the statement's; `circle`: in C (else only in U, read by its handle). */
export interface Flags {
  own: boolean;
  friend: boolean;
  rowLive: boolean;
  history: boolean;
  comemberOnly: boolean;
  discX: boolean;
  only: boolean;
}

export interface Row extends Flags {
  id: string;
  name: string;
  /** `owner.part`. */
  handle: string;
  ownerId: string;
  ownerName: string;
  ownerHandle: string;
  self: boolean;
  circle: boolean;
  /**
   * 备注名, slice 2 (docs/design/2026-12-09-remark-names.md): the name A gave this candidate, read for A's own conversation alone (ask.ts
   * `circle`). One more name key of the row, beside its own name (`keysOf`); absent or null: none.
   */
  remark?: string | null;
  /**
   * An errand to a person, P1 (docs/design/2026-12-04-errand-to-person.md, R2-4): the row is one of the owner's current human friends, read
   * as a candidate (`personRow`). Its keys are its display name and `@handle`; it has no owner keys (`ownerName` null, `ownerHandle` ""),
   * no eligibility and no strength — the friendship and the blocks are its eligibility, re-read under locks at the post (P2). A key of a
   * person counts only where it occurs untainted (`read`).
   */
  person?: boolean;
  /**
   * R-f: the keys as stored when an ask-back was shown, for every Agent its mapping holds; in a clarification they replace the current
   * ones, and only they denote in the earlier turns.
   */
  stored?: RowKeys;
}

/**
 * An Agent's keys (A3): its name key (null when it folds to nothing), its handle key, and its owner's keys (name and handle).
 * A person's (P1): its name key, `@handle`, and no owner keys — `ownerName` null and `ownerHandle` "" (the empty key occurs nowhere).
 */
export interface RowKeys {
  name: string | null;
  handle: string;
  ownerName: string | null;
  ownerHandle: string;
  /** A's 备注名 for the row as a name key, of any length (null: it folds to nothing); absent: none, or keys stored before there was one. */
  remark?: string | null;
}

/** A name's key (SIGNS), or null: it folds to nothing. */
export const nameKey = (s: string): string | null => {
  const f = fold(s);
  const k = f.plain.trim() || f.joined;
  // No shortest length (2026-12-10): a friend whose name is one character is found by it as any other; whether a word that occurs names
  // the recipient is the judge's to say, and a reading is made only when the Agent asks to contact someone.
  return k === "" ? null : k;
};

/** The signs in a text, in their order (SIGNS). */
const signsOf = (chars: readonly string[]): string => chars.filter(isSign).join("");

/** SIGNS: of `rows`, who are alike by the name key `key`, the one whose name or 备注名 has just the signs `typed`; null: none was typed, nobody's are these, or several people's. */
export function wholeOf<R extends Pick<Row, "name" | "remark">>(rows: readonly R[], key: string, typed: readonly string[]): R | null {
  const signs = signsOf(typed);
  if (signs === "") return null;
  const so = rows.filter((r) => [r.name, r.remark].some((n) => typeof n === "string" && nameKey(n) === key && signsOf(fold(n).chars) === signs));
  return so.length === 1 ? so[0]! : null;
}

/** What is typed in an occurrence and of signs right beside it (a space before a sign is between it and the name). */
function withSigns(f: Folded, o: Occurrence): string[] {
  const sign = (i: number): boolean => f.chars[i] !== undefined && isSign(f.chars[i]!);
  let from = o.at;
  let to = o.at + o.len;
  while (sign(from - 1) || (f.chars[from - 1] === " " && sign(from - 2))) from--;
  while (sign(to) || (f.chars[to] === " " && sign(to + 1))) to++;
  return f.chars.slice(from, to);
}

/** A row's keys now (or as stored, R-f). */
export function keysOf(r: Pick<Row, "name" | "handle" | "ownerName" | "ownerHandle" | "stored" | "person" | "remark">): RowKeys {
  if (r.stored) return r.stored;
  // (Only a row that has one carries the field: a row without is keyed exactly as before.)
  const remark = typeof r.remark === "string" ? { remark: nameKey(r.remark) } : {};
  if (r.person) return { name: nameKey(r.name), handle: `@${r.handle.toLowerCase()}`, ownerName: null, ownerHandle: "", ...remark };
  return {
    name: nameKey(r.name),
    handle: `@${r.handle.toLowerCase()}`,
    ownerName: nameKey(r.ownerName),
    ownerHandle: `@${r.ownerHandle.toLowerCase()}`,
    ...remark,
  };
}

export type Kind = "name" | "handle";

/**
 * P1: one of the owner's current human friends as a candidate row (`Row.person`): `handle` is the person's handle (no `@`), `stored` the
 * keys an ask-back stored for it (R-f). Every flag false (none is read for a person), in the circle (its name is a key), never X.
 */
export function personRow(p: { id: string; name: string; handle: string; stored?: RowKeys }): Row {
  return {
    id: p.id,
    name: p.name,
    handle: p.handle,
    ownerId: p.id,
    ownerName: "",
    ownerHandle: "",
    self: false,
    circle: true,
    person: true,
    own: false,
    friend: false,
    rowLive: false,
    history: false,
    comemberOnly: false,
    discX: true,
    only: true,
    ...(p.stored ? { stored: p.stored } : {}),
  };
}

/**
 * A judged key as read: its kind and string, the Agents it denotes (D(k): by their keys now, the mapped ones by their stored keys), those
 * it denotes by an ask-back's stored mapping alone (`mapped`: what it denotes in the earlier turns of a clarification), its occurrences,
 * and the typed text the judge is shown: `who` (A6: the first untainted occurrence, else the first) and `first` (A8: the first occurrence).
 */
export interface KeyRead {
  kind: Kind;
  key: string;
  ids: string[];
  mapped: string[];
  occ: Occurrence[];
  who: string;
  first: string;
}

/** The identity of a key for verdicts: its kind and its string (R-k: kinds are separate). */
export const keyId = (k: { kind: Kind; key: string }): string => `${k.kind}:${k.key}`;

/** A text as the rules read it (no verdict yet). */
export interface Reading {
  text: string;
  folded: Folded;
  veto: boolean;
  /** Every name and handle key that occurs, by first occurrence. */
  keys: KeyRead[];
  rows: Map<string, Row>;
  keysById: Map<string, RowKeys>;
  /** The occurrences of the owner keys (name and handle) of a row of the circle, by row id. */
  ownerOcc: (id: string) => Occurrence[];
}

/** A0–A5: the keys of `rows` in the typed text (one message, or the messages joined), their occurrences, and the veto. */
export function read(input: string | readonly string[], rows: readonly Row[]): Reading {
  const folded = fold(input);
  const text = folded.text;
  const byKey = new Map<string, { kind: Kind; key: string; ids: string[]; mapped: string[] }>();
  const add = (kind: Kind, key: string, id: string, mapped: boolean): void => {
    const k = keyId({ kind, key });
    const got = byKey.get(k) ?? { kind, key, ids: [], mapped: [] };
    if (!got.ids.includes(id)) got.ids.push(id);
    if (mapped && !got.mapped.includes(id)) got.mapped.push(id);
    byKey.set(k, got);
  };
  const keysById = new Map<string, RowKeys>();
  for (const r of rows) {
    const k = keysOf(r);
    keysById.set(r.id, k);
    add("handle", k.handle, r.id, r.stored !== undefined);
    if (r.circle && k.name !== null) add("name", k.name, r.id, r.stored !== undefined);
    // 备注名: A's own name for the row is a name of it too — the same kind of key, under every rule a name key is under.
    if (r.circle && typeof k.remark === "string") add("name", k.remark, r.id, r.stored !== undefined);
  }
  const occCache = new Map<string, Occurrence[]>();
  const occ = (key: string): Occurrence[] => {
    let o = occCache.get(key);
    if (o === undefined) occCache.set(key, (o = occurrences(folded, key)));
    return o;
  };
  const byId = new Map(rows.map((r) => [r.id, r]));
  const keys: KeyRead[] = [];
  for (const got of byKey.values()) {
    // P1 fix round 1, C: a person's `@handle` is matched whole — inside a longer handle (`@zhou` in `@zhou.bot`: followed by `.` and a WORD
    // character) it is no occurrence at all, in any turn. A handle key of no person is as before (an Agent's handle is `owner.part`).
    const whole = got.kind === "handle" && got.ids.every((id) => byId.get(id)?.person === true);
    const o = whole ? occ(got.key).filter((x) => !(folded.chars[x.at + x.len] === "." && isWord(folded.chars[x.at + x.len + 1]))) : occ(got.key);
    if (o.length === 0) continue;
    // P1: a person's key counts only where it occurs untainted (a friend's `@zhou` inside an Agent's `@zhou.bot`, a name typed as `/name`
    // denote no one): the person is left out of a key typed only tainted. A key of no person is as before.
    const notPerson = (id: string): boolean => byId.get(id)?.person !== true;
    const clean = o.findLast((x) => !x.tainted);
    let k = clean ? got : { ...got, ids: got.ids.filter(notPerson), mapped: got.mapped.filter(notPerson) };
    if (k.ids.length === 0) continue;
    // SIGNS: typed whole where it stands last, a name is that one's alone.
    const one = clean && k.kind === "name" && k.ids.length > 1 ? wholeOf(k.ids.map((id) => byId.get(id)!), k.key, withSigns(folded, clean)) : null;
    if (one) k = { ...k, ids: [one.id], mapped: k.mapped.filter((id) => id === one.id) };
    const slice = (x: Occurrence): string => {
      const [from, to] = typedRange(folded, x);
      return text.slice(from, to);
    };
    keys.push({ ...k, occ: o, who: slice(o.find((x) => !x.tainted) ?? o[0]!), first: slice(o[0]!) });
  }
  keys.sort((x, y) => x.occ[0]!.at - y.occ[0]!.at || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0) || (x.key < y.key ? -1 : 1));
  const ownerOcc = (id: string): Occurrence[] => {
    const r = byId.get(id);
    const k = keysById.get(id);
    if (r === undefined || k === undefined || !r.circle) return [];
    return [...(k.ownerName !== null ? occ(k.ownerName) : []), ...occ(k.ownerHandle)];
  };

  // A5: every mention starts an untainted occurrence of an Agent's handle key or of an owner's HANDLE key — never of an owner's display name.
  const starts = new Set<number>();
  for (const k of byKey.values()) if (k.kind === "handle") for (const o of occ(k.key)) if (!o.tainted) starts.add(o.at);
  for (const r of rows) if (r.circle) for (const o of occ(keysById.get(r.id)!.ownerHandle)) if (!o.tainted) starts.add(o.at);
  const veto = mentionsOf(folded).some((i) => !starts.has(i));
  return { text, folded, veto, keys, rows: byId, keysById, ownerOcc };
}

// ---------- clarification

/** A8 with R-f, R-i: the stored ask-back a reply answers. `replyAt`: the folded index where the reply begins (`fold(…).partAt`). */
export interface Clarify {
  asked: ReadonlySet<string>;
  replyAt: number;
  /** R-a, R-i: the id an ask-back about a first contact showed; confirmed when the reply selects it. */
  firstContact: string | null;
}

/** Whether a name, handle or owner key of an Agent of S occurs in the reply (A8's last condition). */
export function answersAskBack(r: Reading, c: Clarify): boolean {
  const inReply = (o: Occurrence[]): boolean => o.some((x) => x.at >= c.replyAt);
  for (const k of r.keys) if (k.ids.some((id) => c.asked.has(id)) && inReply(k.occ)) return true;
  for (const id of c.asked) if (inReply(r.ownerOcc(id))) return true;
  return false;
}

/**
 * Fix round 4, B-iii: of `agents` (an ask-back's S and mapping, each with the keys STORED when it was shown), those a key of which — its
 * name, its handle, its owner's name or handle, as stored — occurs in the reply (at or after `replyAt` of `r`'s fold), whether or not the
 * Agent is in the rows now. What the reply names by the ask-back's own mapping, read without the rows: a candidate hidden, deleted or out
 * of the circle since is still named.
 */
export function namedByStoredKeys(r: Pick<Reading, "folded">, replyAt: number, agents: ReadonlyArray<{ id: string; keys: RowKeys }>): string[] {
  const inReply = (key: string | null): boolean => key !== null && occurrences(r.folded, key).some((o) => o.at >= replyAt);
  return agents
    .filter((a) => inReply(a.keys.name) || inReply(a.keys.remark ?? null) || inReply(a.keys.handle) || inReply(a.keys.ownerName) || inReply(a.keys.ownerHandle))
    .map((a) => a.id);
}

/**
 * Fix round 4, B-iii: of `named`, those the decision cannot read as a candidate now — not in the rows (hidden from A, deleted), or in them
 * but out of the circle with no handle key of theirs in the reply (their name no longer denotes them: only a handle reaches an Agent of U).
 * Deciding without them could select ANOTHER Agent of S by an earlier key; a clarification that names one of them must not decide.
 */
export function unreadableNamed(r: Reading, replyAt: number, named: readonly string[]): string[] {
  return named.filter((id) => {
    const row = r.rows.get(id);
    if (row === undefined) return true;
    if (row.circle) return false;
    return !r.keys.some((k) => k.kind === "handle" && k.ids.includes(id) && k.occ.some((o) => o.at >= replyAt));
  });
}

/** A7: a separate use of the short name keeps the whole key. Without a break, the longer reading could just run into the next word. */
function withoutNestedNames(f: Folded, keys: KeyRead[], from = 0, to = f.chars.length): KeyRead[] {
  const names = keys.filter((k) => k.kind === "name");
  if (names.length < 2) return keys;
  const inTurn = (o: Occurrence): boolean => o.at >= from && o.at < to;
  const closed = (o: Occurrence): boolean => {
    let end = o.at + o.len;
    while (f.chars[end] !== undefined && isSign(f.chars[end]!)) end++;
    const next = f.chars[end];
    return next === undefined || f.sep[end] === true || WHITE.test(next) || /^\p{P}$/u.test(next);
  };
  return keys.filter((k) => {
    if (k.kind !== "name") return true;
    const inner = k.occ.filter(inTurn);
    const covered = new Set<Occurrence>();
    for (const other of names) {
      // A candidate's own remark and name are two names of the same recipient.
      if (other.occ[0]!.len <= k.occ[0]!.len || other.ids.some((id) => k.ids.includes(id))) continue;
      // Both lists are in text order. Repeated names need no new search from the start for each occurrence.
      let first = 0;
      for (const outer of other.occ) {
        // Each use is read on its own: a name that plainly ends in one place says nothing of 「小白兔子」 in another.
        if (outer.tainted || !inTurn(outer) || !closed(outer)) continue;
        while (first < inner.length && inner[first]!.at < outer.at) first++;
        for (let i = first; i < inner.length; i++) {
          const o = inner[i]!;
          if (o.at + o.len > outer.at + outer.len) break;
          covered.add(o);
        }
      }
    }
    return covered.size !== inner.length;
  });
}

/**
 * K (A6; A8): the keys to judge after A7's nesting test. In a clarification the reply's (what they denote in W), else the earlier text's that
 * denote an Agent of S by the stored mapping (never a newcomer: R-f), each with `who` its first occurrence in the joined text (A8).
 */
export function judged(r: Reading, c?: Clarify): KeyRead[] {
  if (c === undefined) return withoutNestedNames(r.folded, r.keys);
  // A person-only key that names an owner of an offered Agent answers whose Agent was meant.
  const ownerKeys = new Set<string>();
  for (const id of c.asked) {
    const k = r.keysById.get(id);
    if (k === undefined || r.rows.get(id)?.person === true) continue;
    if (k.ownerName !== null) ownerKeys.add(k.ownerName);
    ownerKeys.add(k.ownerHandle);
  }
  const isPerson = (id: string): boolean => r.rows.get(id)?.person === true;
  const reply = r.keys
    .filter((k) => k.occ.some((o) => o.at >= c.replyAt))
    // If the owner and an Agent share this key, dropping the person would choose the Agent before the reply's type word is read.
    .filter((k) => !ownerKeys.has(k.key) || !k.ids.every(isPerson))
    .map((k) => ({ ...k, who: k.first }));
  if (reply.length > 0) return withoutNestedNames(r.folded, reply, c.replyAt);
  const earlier = r.keys
    .filter((k) => k.occ.some((o) => o.at < c.replyAt) && k.mapped.some((id) => c.asked.has(id)))
    .map((k) => ({ ...k, ids: k.mapped, who: k.first }));
  return withoutNestedNames(r.folded, earlier, 0, c.replyAt);
}

/**
 * J3b (docs/design/2026-12-06-recipient-list-check.md, "Measured": reading (c)): what INTENT is shown beside `k` — the typed text (`who`) of
 * the OTHER keys of `keys` (the keys this decision judges: `judged`, at most `JUDGED_MAX`), in their order (first occurrence), without
 * `k` and without any text equal to `k`'s own `who`, each text once. Typed spans only: nothing about whom a key denotes (R2-2).
 */
export function othersOf(keys: readonly KeyRead[], k: KeyRead): string[] {
  const out: string[] = [];
  for (const o of keys) if (keyId(o) !== keyId(k) && o.who !== k.who && o.who !== "" && !out.includes(o.who)) out.push(o.who);
  return out;
}

// ---------- decide

export type Verdict = "pass" | "fail" | "unavailable";

/** How the one Agent was selected (A7.8): its key, whether that key denotes it alone, `co`, and an untainted occurrence of the key. */
export interface Selection {
  id: string;
  by: Kind;
  key: KeyRead;
  unique: boolean;
  co: boolean;
  untainted: boolean;
  /** R-a, R-i: a first contact confirmed by a clarification. */
  confirmed: boolean;
}

export type Decision =
  | { outcome: "veto" }
  | { outcome: "none" }
  | { outcome: "unavailable" }
  | { outcome: "not_asked" }
  | { outcome: "not_named" }
  | { outcome: "ambiguous"; asked: string[]; reason: "cap" | "many" | "several" | "outside" }
  | { outcome: "whose"; asked: [string]; reason: "handle_failed" | "not_eligible" | "first_contact" }
  | { outcome: "selected"; selection: Selection; strong: boolean }
  /** P1 (R2-4): the one candidate is a person, one of the owner's friends — no eligibility, strength or first contact is read for it. */
  | { outcome: "person"; id: string };

/**
 * A7.6's `co`, as written (integration part 3, item 1): some untainted occurrence, in `region`, of an owner key (name or handle) of `y`'s
 * owner is DISJOINT from some occurrence of `k` — the occurrence-pair rule. An owner called like the Agent, typed once, is the name and
 * nothing more (`Ask Amo`: the one owner occurrence is the one name occurrence); typed as owner and Agent (`Ask Amo's Amo`) the pair is
 * disjoint. With same-named Agents every owner so typed is counted: two or more → ask back (A7.6: |O| > 1 → D(k)); and an owner key EQUAL
 * to the shared name makes the narrowing undecidable (`undecidable`).
 */
function co(r: Reading, y: Row, k: KeyRead, region: (o: Occurrence) => boolean): boolean {
  const owned = r.ownerOcc(y.id).filter((o) => !o.tainted && region(o));
  return owned.some((o) => k.occ.some((q) => o.at + o.len <= q.at || q.at + q.len <= o.at));
}

/**
 * Integration part 3, item 1: whether an owner of the same-named Agents `k` denotes has a key (name or handle) that equals `k` after the
 * fold. Every occurrence of the name is then also an occurrence of that owner: which Agent the owner meant cannot be read — ask back.
 */
function undecidable(r: Reading, k: KeyRead): boolean {
  return k.ids.some((id) => {
    const keys = r.keysById.get(id);
    return keys !== undefined && (keys.ownerName === k.key || keys.ownerHandle === k.key);
  });
}

/** A9/A10 with R-a, R-g: whether the selected Agent may be the recipient. */
export function eligibility(f: Flags, s: Pick<Selection, "by" | "unique" | "co" | "untainted" | "confirmed">): "ok" | "not_eligible" | "first_contact" {
  if (!f.discX || !f.only) return "not_eligible";
  if (s.by === "handle") return f.own || f.history || f.friend || f.rowLive || s.confirmed ? "ok" : "first_contact";
  if (!s.untainted) return "not_eligible";
  if (f.own) return "ok";
  if (f.comemberOnly) return "not_eligible";
  // P1 fix round 1, E (owner's test 2026-12-05): a friend's or a live row's Agent by its name alone, the name unique among the candidates
  // read — no owner's name needed; with a same-named candidate the narrowing (`co`) or the ask-back stays.
  return f.history || ((f.friend || f.rowLive) && (s.co || s.unique)) ? "ok" : "not_eligible";
}

/** A7.10 with R-b, R-c: STRONG by handle with a relationship (own, history, a friend's), by a name only it has in the circle when own or with history. */
export function strength(f: Flags, s: Pick<Selection, "by" | "unique">): boolean {
  return s.by === "handle" ? f.own || f.history || f.friend : s.unique && (f.own || f.history);
}

/** The ids of `ids`, in the order their keys first occur in the reading (A7: an ask-back lists by first occurrence). */
export function inOrder(r: Reading, ids: Iterable<string>): string[] {
  const first = new Map<string, number>();
  for (const k of r.keys) for (const id of k.ids) if (!first.has(id) || first.get(id)! > k.occ[0]!.at) first.set(id, k.occ[0]!.at);
  return [...new Set(ids)].sort((x, y) => (first.get(x) ?? Infinity) - (first.get(y) ?? Infinity) || (x < y ? -1 : x > y ? 1 : 0));
}

/** P1 fix round 1, D (ii): the type words an ask-back's choices are shown with (ask.ts `Named.type`), folded. */
const TYPE_WORDS = { person: foldKey("好友"), agent: foldKey("Agent") } as const;

/**
 * P1 fix round 1, D (ii): the one type word (好友 → a person, Agent → an Agent) the reply (from `replyAt`) holds outside every key's
 * occurrence (the occurrence rules of a key: `Agent` not glued to letters), or null — none, or both.
 */
function typeWordIn(r: Reading, replyAt: number): "person" | "agent" | null {
  const covered = (o: Occurrence): boolean => r.keys.some((k) => k.occ.some((q) => q.at < o.at + o.len && o.at < q.at + q.len));
  const found = (w: string): boolean => occurrences(r.folded, w).some((o) => o.at >= replyAt && !covered(o));
  const person = found(TYPE_WORDS.person);
  const agent = found(TYPE_WORDS.agent);
  return person === agent ? null : person ? "person" : "agent";
}

/**
 * R2 A (an errand to a person): whether text `r` is only names — every letter and number of it inside an occurrence of a key or of a type
 * word (好友 / Agent): 「小周」「@zhou」「好友小周」. Such a reply carries no request of its own; nothing is read from it alone.
 */
export function onlyNames(r: Reading): boolean {
  const covered = new Array<boolean>(r.folded.chars.length).fill(false);
  const cover = (o: Occurrence): void => {
    for (let i = o.at; i < o.at + o.len; i++) covered[i] = true;
  };
  for (const k of r.keys) for (const o of k.occ) cover(o);
  for (const w of Object.values(TYPE_WORDS)) for (const o of occurrences(r.folded, w)) cover(o);
  return r.folded.chars.every((ch, i) => covered[i] || !LETTER_NUMBER.test(ch));
}
const LETTER_NUMBER = /^[\p{L}\p{N}]$/u;

/** A7 from step 2 (step 1, a stored row, is the caller's), on judged keys `k` with their verdicts. */
export function decide(r: Reading, verdicts: ReadonlyMap<string, Verdict>, c?: Clarify): Decision {
  if (r.veto) return { outcome: "veto" };
  const keys = judged(r, c);
  if (keys.length === 0) return { outcome: "none" };
  if (keys.length > JUDGED_MAX)
    return {
      outcome: "ambiguous",
      asked: inOrder(
        r,
        keys.flatMap((k) => k.ids),
      ),
      reason: "cap",
    };
  const verdict = (k: KeyRead): Verdict => verdicts.get(keyId(k)) ?? "unavailable";
  if (keys.some((k) => verdict(k) === "unavailable")) return { outcome: "unavailable" };
  const passed = keys.filter((k) => verdict(k) === "pass");
  // P1 fix round 1, B: a person's key the judge failed is as if it were not there — with no Agent's key judged, the turn named nobody
  // (`none`: what it was before friends were candidates). `not_asked` is for an Agent's key judged and failed.
  if (passed.length === 0) return keys.every((k) => k.ids.every((id) => r.rows.get(id)?.person === true)) ? { outcome: "none" } : { outcome: "not_asked" };

  // A8: `co` read in the reply when an Agent the key denotes has an owner key there, else in the earlier text.
  const regionFor = (k: KeyRead): ((o: Occurrence) => boolean) => {
    if (c === undefined) return () => true;
    const inReply = k.ids.some((id) => r.ownerOcc(id).some((o) => o.at >= c.replyAt));
    return inReply ? (o) => o.at >= c.replyAt : (o) => o.at < c.replyAt;
  };
  const coOf = (y: Row, k: KeyRead): boolean => co(r, y, k, regionFor(k));
  // P1 fix round 1, D (ii): in a clarification, the type word the ask-back's choices were shown with (好友 / Agent), typed in the reply,
  // narrows a name shared by a person and an Agent to the one of that type — the owner said which one, as an owner typed does (`co`).
  const typeWord = c === undefined ? null : typeWordIn(r, c.replyAt);
  const byType = new Set<string>();
  const denoted = new Map<string, Set<string>>();
  for (const k of passed) {
    let n = k.ids;
    if (typeWord !== null && k.kind === "name" && n.length > 1) {
      const ofType = n.filter((id) => (r.rows.get(id)?.person === true) === (typeWord === "person"));
      if (ofType.length > 0) n = ofType;
      if (n.length === 1) byType.add(n[0]!);
    }
    // An owner can distinguish Agents, but may also be the subject of a question to a same-named friend.
    if (k.kind === "name" && n.length > 1 && !n.some((id) => r.rows.get(id)?.person) && !undecidable(r, k)) {
      const narrowed = n.filter((id) => coOf(r.rows.get(id)!, k));
      if (narrowed.length === 1) n = narrowed;
    }
    denoted.set(keyId(k), new Set(n));
  }
  const t = new Set([...denoted.values()].flatMap((s) => [...s]));
  if (t.size > 1) {
    // P1 (R2-4): passed keys that cannot name the same candidate (two of them denote disjoint sets) with a person among T — "小周和小李", a
    // friend and an Agent — are several recipients: one at a time (`several`). One key denoting several, or Agents alone: as before.
    const sets = [...denoted.values()];
    const disjoint = sets.some((p, i) => sets.some((q, j) => j > i && ![...p].some((x) => q.has(x))));
    const people = [...t].some((x) => r.rows.get(x)?.person === true);
    return { outcome: "ambiguous", asked: inOrder(r, t), reason: people && disjoint ? "several" : "many" };
  }
  const id = [...t][0]!;
  const y = r.rows.get(id)!;
  if (y.self) return { outcome: "not_named" };
  if (y.person) {
    // P1: a person — the friendship and the blocks are its eligibility (read by the loader, re-read under locks at the post, P2). A8: one
    // outside S asks back about it, as an Agent does.
    if (c !== undefined && !c.asked.has(id)) return { outcome: "ambiguous", asked: [id], reason: "outside" };
    return { outcome: "person", id };
  }

  const yKeys = r.keysById.get(id)!;
  const handleKey = keys.find((k) => k.kind === "handle" && k.key === yKeys.handle && k.ids.includes(id));
  if (handleKey !== undefined && verdict(handleKey) === "fail") return { outcome: "whose", asked: [id], reason: "handle_failed" };
  const by: Kind = handleKey !== undefined && verdict(handleKey) === "pass" ? "handle" : "name";
  // (A row may be named twice — its own name and A's 备注名 for it: of its passing names the one read is the best placed, typed clean
  // before tainted, its alone before shared, then the first; with one name this is that name.)
  const names = passed.filter((k) => k.kind === "name" && denoted.get(keyId(k))!.has(id));
  const placed = (k: KeyRead): number => (k.occ.some((o) => !o.tainted) ? 2 : 0) + (k.ids.length === 1 ? 1 : 0);
  const key = by === "handle" ? handleKey! : names.reduce((best, k) => (placed(k) > placed(best) ? k : best), names[0]!);
  const selection: Selection = {
    id,
    by,
    key,
    unique: key.ids.length === 1,
    co: coOf(y, key) || byType.has(id),
    untainted: key.occ.some((o) => !o.tainted),
    confirmed: c !== undefined && c.firstContact === id,
  };
  const e = eligibility(y, selection);
  if (e !== "ok") return { outcome: "whose", asked: [id], reason: e };
  // A8: a SELECTED Y outside S asks back about it.
  if (c !== undefined && !c.asked.has(id)) return { outcome: "ambiguous", asked: [id], reason: "outside" };
  return { outcome: "selected", selection, strong: strength(y, selection) };
}

// Test seam: Supply deterministic verdicts between reading and deciding and inspect which keys were judged.
export function resolveText(
  input: string | readonly string[],
  rows: readonly Row[],
  verdictOf: (k: KeyRead) => Verdict,
  c?: Clarify,
): { reading: Reading; asked: KeyRead[]; decision: Decision } {
  const reading = read(input, rows);
  const keys = reading.veto ? [] : judged(reading, c);
  const asked = keys.length > JUDGED_MAX ? [] : keys;
  const verdicts = new Map(asked.map((k) => [keyId(k), verdictOf(k)]));
  return { reading, asked, decision: decide(reading, verdicts, c) };
}
