/**
 * Errands (托办), lane A: the recipient resolver, v4 (.superpowers/sdd/2026-11-22-polish/errands-resolver-v4-design.md with the controller's
 * rulings R-a…R-k, errands-resolver-v4-rulings.md). PURE: no clock, no locale, no segmenter, no database. It reads, from the owner A's own
 * typed words, WHICH Agent A wants contacted; the judge (`intent`, asked once per key) must then agree.
 *
 * The whole of it, in order:
 *  - FOLD (A1, R-e): every code point whose own fold is empty is dropped; the rest is cut into normalisation pieces (a code point with every
 *    combining mark after it, and with anything after it that composes with it); each piece is put into NFC — so the text is in NFC as a
 *    whole —, then NFKD, each code point upper-cased then each result lower-cased, NFKD again, Default_Ignorable code points dropped, vertical
 *    space → `\n`, other white space → U+0020. Every folded character keeps its piece (and so the typed code points it came from). Keys are
 *    folded the same way.
 *  - KEYS (A3, R-k): per Agent of the circle its name key (≥ 2 folded code points, R-d), per Agent of W its handle key `@owner.part`, per
 *    owner of an Agent of the circle (A included) its owner keys (name ≥ 2, `@ownerhandle`). Name, handle and owner keys are separate kinds
 *    even when their strings coincide; owner keys are never judged and never counted.
 *  - OCCURRENCE (A4): a key is a plain substring of the fold that begins and ends on piece boundaries, is not glued to a WORD character on a
 *    side where the key itself is WORD (or begins with `@`), and is not followed by a combining mark. All occurrences count. TAINT: `@` `/`
 *    `\` before, `@` after, `. - + =` before joining a word, `.` after joining a word.
 *  - VETO (A5): a mention `@` that does not start an untainted handle or `@ownerhandle` occurrence.
 *  - DECIDE (A7, R-a, R-b, R-g): veto → cap (more than 4 judged keys) → a verdict per key → the Agents each passing key denotes, narrowed by
 *    `co` when a name is shared → one Agent, eligibility (by handle: discoverable, listed, a relationship or a confirmed first contact; by
 *    name: an untainted occurrence and own, or history, or a friend's or live-row Agent with its owner's name typed) → strength.
 *  - CLARIFICATION (A8, R-f, R-i): the turn after an ask-back is read with the earlier turns, the Agents of the stored set S carrying the keys
 *    stored when it was shown; the reply's keys first; a selection outside S asks back about it.
 */

/** The shortest name key, in folded code points (R-d, R-k: on the folded key). */
export const KEY_MIN = 2;
/** The most keys judged for one decision (A6; R-k: each judged kind once). More → `ambiguous`, nothing asked. */
export const JUDGED_MAX = 4;
/** The most handles an ask-back lists (A7). The whole set is stored. */
export const SHOWN_MAX = 8;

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
export const isUnspaced = (c: string): boolean => UNSPACED.test(c);
export const isMark = (c: string): boolean => MARK.test(c);
export const isDefaultIgnorable = (c: string): boolean => DEFAULT_IGNORABLE.test(c);

// ---------- the fold

/** A1 on one piece of text (no piece boundary needed inside it): NFC, NFKD, upper then lower per code point, NFKD, ignorables dropped, spaces. */
function foldPiece(piece: string): string[] {
  let cased = "";
  for (const c of piece.normalize("NFC").normalize("NFKD")) for (const u of c.toUpperCase()) cased += u.toLowerCase();
  const out: string[] = [];
  for (const c of cased.normalize("NFKD")) {
    if (DEFAULT_IGNORABLE.test(c)) continue;
    out.push(VERTICAL.test(c) ? "\n" : WHITE.test(c) ? " " : c);
  }
  return out;
}

/** The fold of one code point alone (what the Unicode-table hash pins, and what decides that a code point is invisible here). */
export const foldCodePoint = (c: string): string => foldPiece(c).join("");

/** A folded text: its characters, each knowing its piece, and where each piece stands in the typed text (UTF-16 offsets). */
export interface Folded {
  chars: string[];
  joined: string;
  /** UTF-16 offset in `joined` where a character begins → its index in `chars`. */
  index: Map<number, number>;
  piece: number[];
  /** The character is the first (`start`) / last (`end`) folded character of its piece. */
  start: boolean[];
  end: boolean[];
  /** Each piece's typed range `[from, to)` in the typed text. */
  pieces: Array<[number, number]>;
}

/** A1 with R-e: see the file's comment. */
export function fold(text: string): Folded {
  const kept: Array<{ cp: string; from: number; to: number }> = [];
  let at = 0;
  for (const cp of text) {
    if (foldCodePoint(cp) !== "") kept.push({ cp, from: at, to: at + cp.length });
    at += cp.length;
  }
  type Piece = { s: string; from: number; to: number };
  let pieces: Piece[] = [];
  for (const k of kept) {
    const last = pieces.at(-1);
    if (last && (MARK.test(k.cp) || (last.s + k.cp).normalize("NFC") !== last.s.normalize("NFC") + k.cp.normalize("NFC"))) {
      last.s += k.cp;
      last.to = k.to;
    } else pieces.push({ s: k.cp, from: k.from, to: k.to });
  }
  const whole = kept.map((k) => k.cp).join("");
  if (pieces.length > 1 && pieces.map((p) => p.s.normalize("NFC")).join("") !== whole.normalize("NFC")) {
    // A composition the pieces cannot show: the text is one piece (every key then misses rather than matches across it).
    pieces = [{ s: whole, from: kept[0]!.from, to: kept.at(-1)!.to }];
  }
  const out: Folded = { chars: [], joined: "", index: new Map(), piece: [], start: [], end: [], pieces: [] };
  pieces.forEach((p, n) => {
    out.pieces.push([p.from, p.to]);
    const folded = foldPiece(p.s);
    folded.forEach((c, i) => {
      out.index.set(out.joined.length, out.chars.length);
      out.joined += c;
      out.chars.push(c);
      out.piece.push(n);
      out.start.push(i === 0);
      out.end.push(i === folded.length - 1);
    });
  });
  return out;
}

/** A key's folded form. */
export const foldKey = (s: string): string => fold(s).joined;
const length = (s: string): number => [...s].length;

// ---------- occurrences

/** An occurrence of a key in a fold: from character `at`, `len` characters, and whether it is tainted (A4). */
export interface Occurrence {
  at: number;
  len: number;
  tainted: boolean;
}

const JOINERS = new Set([".", "-", "+", "="]);

/** Every occurrence of `key` in `f` (A4): overlapping and nested ones included. */
export function occurrences(f: Folded, key: string): Occurrence[] {
  const k = [...key];
  const out: Occurrence[] = [];
  if (k.length === 0) return out;
  for (let off = f.joined.indexOf(key); off !== -1; off = f.joined.indexOf(key, off + 1)) {
    const i = f.index.get(off);
    if (i === undefined) continue;
    const j = i + k.length;
    // (1) whole pieces.
    if (!f.start[i] || !f.end[j - 1]) continue;
    const b1 = f.chars[i - 1];
    const b2 = f.chars[i - 2];
    const a1 = f.chars[j];
    const a2 = f.chars[j + 1];
    // (2), (3): not glued to a WORD character where the key itself is WORD (or begins with `@`).
    if ((isWord(k[0]) || k[0] === "@") && isWord(b1)) continue;
    if (isWord(k[k.length - 1]) && isWord(a1)) continue;
    // (4): never before a combining mark.
    if (a1 !== undefined && MARK.test(a1)) continue;
    const tainted =
      b1 === "@" || b1 === "/" || b1 === "\\" || a1 === "@" || (b1 !== undefined && JOINERS.has(b1) && isWord(b2)) || (a1 === "." && isWord(a2));
    out.push({ at: i, len: k.length, tainted });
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

/** The typed range `[from, to)` of an occurrence: from its first piece's start to its last piece's end. */
export function typedRange(f: Folded, o: Occurrence): [number, number] {
  return [f.pieces[f.piece[o.at]!]![0], f.pieces[f.piece[o.at + o.len - 1]!]![1]];
}

/** The index of the first folded character whose piece starts at or after typed offset `offset` (the fold's length if none). */
export function charFrom(f: Folded, offset: number): number {
  const i = f.piece.findIndex((p) => f.pieces[p]![0] >= offset);
  return i === -1 ? f.chars.length : i;
}

// ---------- rows and keys

/** What the rules read of an Agent (A0): flags are the statement's; `circle`: in C (else only in U, read by its handle). */
export interface Flags {
  own: boolean;
  fresh: boolean;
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
  /** R-f: the keys as stored when an ask-back showed this Agent; they replace the current ones in a clarification. */
  stored?: RowKeys;
}

/** An Agent's keys (A3): its name key (null under `KEY_MIN`), its handle key, and its owner's keys. */
export interface RowKeys {
  name: string | null;
  handle: string;
  ownerName: string | null;
  ownerHandle: string;
}

const nameKey = (s: string): string | null => {
  const k = foldKey(s);
  return length(k) >= KEY_MIN ? k : null;
};

/** A row's keys now (or as stored, R-f). */
export function keysOf(r: Pick<Row, "name" | "handle" | "ownerName" | "ownerHandle" | "stored">): RowKeys {
  if (r.stored) return r.stored;
  return {
    name: nameKey(r.name),
    handle: `@${r.handle.toLowerCase()}`,
    ownerName: nameKey(r.ownerName),
    ownerHandle: `@${r.ownerHandle.toLowerCase()}`,
  };
}

export type Kind = "name" | "handle";

/** A judged key as read: its kind and string, the Agents it denotes (D(k)), its occurrences, and the typed text `who` the judge is shown. */
export interface KeyRead {
  kind: Kind;
  key: string;
  ids: string[];
  occ: Occurrence[];
  who: string;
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
  /** Each owner's keys' occurrences (owners of Agents of the circle). */
  owners: Map<string, Occurrence[]>;
  rows: Map<string, Row>;
  keysById: Map<string, RowKeys>;
}

/** A0–A5: the keys of `rows` in `text`, their occurrences, the owners', and the veto. */
export function read(text: string, rows: readonly Row[]): Reading {
  const folded = fold(text);
  const byKey = new Map<string, { kind: Kind; key: string; ids: string[] }>();
  const add = (kind: Kind, key: string, id: string): void => {
    const k = keyId({ kind, key });
    const got = byKey.get(k) ?? { kind, key, ids: [] };
    if (!got.ids.includes(id)) got.ids.push(id);
    byKey.set(k, got);
  };
  const ownerKeys = new Map<string, Set<string>>();
  const keysById = new Map<string, RowKeys>();
  for (const r of rows) {
    const k = keysOf(r);
    keysById.set(r.id, k);
    add("handle", k.handle, r.id);
    if (!r.circle) continue;
    if (k.name !== null) add("name", k.name, r.id);
    const own = ownerKeys.get(r.ownerId) ?? new Set<string>();
    if (k.ownerName !== null) own.add(k.ownerName);
    own.add(k.ownerHandle);
    ownerKeys.set(r.ownerId, own);
  }
  const occCache = new Map<string, Occurrence[]>();
  const occ = (key: string): Occurrence[] => {
    let o = occCache.get(key);
    if (o === undefined) occCache.set(key, (o = occurrences(folded, key)));
    return o;
  };
  const keys: KeyRead[] = [];
  for (const k of byKey.values()) {
    const o = occ(k.key);
    if (o.length === 0) continue;
    const first = o.find((x) => !x.tainted) ?? o[0]!;
    const [from, to] = typedRange(folded, first);
    keys.push({ ...k, occ: o, who: text.slice(from, to) });
  }
  keys.sort((x, y) => x.occ[0]!.at - y.occ[0]!.at || (x.kind < y.kind ? -1 : x.kind > y.kind ? 1 : 0) || (x.key < y.key ? -1 : 1));
  const owners = new Map<string, Occurrence[]>();
  for (const [ownerId, set] of ownerKeys)
    owners.set(
      ownerId,
      [...set].flatMap((k) => occ(k)),
    );

  // A5: every mention starts an untainted occurrence of a handle key or an `@ownerhandle` key.
  const starts = new Set<number>();
  for (const k of byKey.values()) if (k.kind === "handle") for (const o of occ(k.key)) if (!o.tainted) starts.add(o.at);
  for (const set of ownerKeys.values()) for (const k of set) if (k.startsWith("@")) for (const o of occ(k)) if (!o.tainted) starts.add(o.at);
  const veto = mentionsOf(folded).some((i) => !starts.has(i));
  return { text, folded, veto, keys, owners, rows: new Map(rows.map((r) => [r.id, r])), keysById };
}

// ---------- clarification

/** A8 with R-f, R-i: the stored ask-back a reply answers. `replyAt`: the folded index where the reply begins in the joined text. */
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
  for (const id of c.asked) {
    const row = r.rows.get(id);
    if (row === undefined) continue;
    const keys = r.keysById.get(id)!;
    const f = r.folded;
    if ((keys.ownerName !== null && inReply(occurrences(f, keys.ownerName))) || inReply(occurrences(f, keys.ownerHandle))) return true;
  }
  return false;
}

/** K (A6; A8): the keys to judge — every occurring key; in a clarification the reply's, else the earlier text's that denote an Agent of S. */
export function judged(r: Reading, c?: Clarify): KeyRead[] {
  if (c === undefined) return r.keys;
  const reply = r.keys.filter((k) => k.occ.some((o) => o.at >= c.replyAt));
  if (reply.length > 0) return reply;
  return r.keys.filter((k) => k.ids.some((id) => c.asked.has(id)));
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

export type AskBackReason = "cap" | "many" | "outside" | "handle_failed" | "not_eligible" | "first_contact";

export type Decision =
  | { outcome: "veto" }
  | { outcome: "none" }
  | { outcome: "unavailable" }
  | { outcome: "not_asked" }
  | { outcome: "not_named" }
  | { outcome: "ambiguous"; asked: string[]; reason: "cap" | "many" | "outside" }
  | { outcome: "whose"; asked: [string]; reason: "handle_failed" | "not_eligible" | "first_contact" }
  | { outcome: "selected"; selection: Selection; strong: boolean };

/** Whether `y`'s owner has an untainted owner-key occurrence in `region` disjoint from some occurrence of `k` (A7.6's `co`). */
function co(r: Reading, y: Row, k: KeyRead, region: (o: Occurrence) => boolean): boolean {
  const owned = (r.owners.get(y.ownerId) ?? []).filter((o) => !o.tainted && region(o));
  return owned.some((o) => k.occ.some((q) => q.at + q.len <= o.at || o.at + o.len <= q.at));
}

/** A9/A10 with R-a, R-g: whether the selected Agent may be the recipient. */
export function eligibility(f: Flags, s: Pick<Selection, "by" | "co" | "untainted" | "confirmed">): "ok" | "not_eligible" | "first_contact" {
  if (!f.discX || !f.only) return "not_eligible";
  if (s.by === "handle") return f.own || f.history || f.friend || f.rowLive || s.confirmed ? "ok" : "first_contact";
  if (!s.untainted) return "not_eligible";
  if (f.own) return "ok";
  if (f.fresh || f.comemberOnly) return "not_eligible";
  return f.history || ((f.friend || f.rowLive) && s.co) ? "ok" : "not_eligible";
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
  if (passed.length === 0) return { outcome: "not_asked" };

  // A8: `co` read in the reply when an Agent the key denotes has an owner key there, else in the earlier text.
  const regionFor = (k: KeyRead): ((o: Occurrence) => boolean) => {
    if (c === undefined) return () => true;
    const inReply = k.ids.some((id) => {
      const row = r.rows.get(id);
      return row !== undefined && (r.owners.get(row.ownerId) ?? []).some((o) => o.at >= c.replyAt);
    });
    return inReply ? (o) => o.at >= c.replyAt : (o) => o.at < c.replyAt;
  };
  const coOf = (y: Row, k: KeyRead): boolean => co(r, y, k, regionFor(k));
  const denoted = new Map<string, Set<string>>();
  for (const k of passed) {
    let n = k.ids;
    if (k.kind === "name" && k.ids.length > 1) {
      const narrowed = k.ids.filter((id) => coOf(r.rows.get(id)!, k));
      if (narrowed.length === 1) n = narrowed;
    }
    denoted.set(keyId(k), new Set(n));
  }
  const t = new Set([...denoted.values()].flatMap((s) => [...s]));
  if (t.size > 1) return { outcome: "ambiguous", asked: inOrder(r, t), reason: "many" };
  const id = [...t][0]!;
  const y = r.rows.get(id)!;
  if (y.self) return { outcome: "not_named" };
  if (c !== undefined && !c.asked.has(id)) return { outcome: "ambiguous", asked: [id], reason: "outside" };

  const yKeys = r.keysById.get(id)!;
  const handleKey = keys.find((k) => k.kind === "handle" && k.key === yKeys.handle);
  if (handleKey !== undefined && verdict(handleKey) === "fail") return { outcome: "whose", asked: [id], reason: "handle_failed" };
  const by: Kind = handleKey !== undefined && verdict(handleKey) === "pass" ? "handle" : "name";
  const key = by === "handle" ? handleKey! : passed.find((k) => k.kind === "name" && denoted.get(keyId(k))!.has(id))!;
  const selection: Selection = {
    id,
    by,
    key,
    unique: key.ids.length === 1,
    co: coOf(y, key),
    untainted: key.occ.some((o) => !o.tainted),
    confirmed: c !== undefined && c.firstContact === id,
  };
  const e = eligibility(y, selection);
  if (e !== "ok") return { outcome: "whose", asked: [id], reason: e };
  return { outcome: "selected", selection, strong: strength(y, selection) };
}

/** The whole of it with verdicts given per key, synchronously (tests; the service judges between `judged` and `decide`). */
export function resolveText(
  text: string,
  rows: readonly Row[],
  verdictOf: (k: KeyRead) => Verdict,
  c?: Clarify,
): { reading: Reading; asked: KeyRead[]; decision: Decision } {
  const reading = read(text, rows);
  const keys = reading.veto ? [] : judged(reading, c);
  const asked = keys.length > JUDGED_MAX ? [] : keys;
  const verdicts = new Map(asked.map((k) => [keyId(k), verdictOf(k)]));
  return { reading, asked, decision: decide(reading, verdicts, c) };
}
