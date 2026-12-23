import { isRecord } from "../record.ts";
import { cleanText, modelNote } from "./clean.ts";
import { isDirection, type Direction } from "./manner-questions.ts";
import type { NoteKind } from "./store.ts";

/**
 * What a review may change, as the model's answer says it: a small list of operations on numbered notes. Nothing of
 * the answer is trusted: `parseOps` is pure and total (it never throws), keeps only operations of exactly the known
 * shapes naming a ref it was given, runs every text through `modelNote`, and drops what it does not understand.
 */

export type Op =
  | { op: "add"; kind: NoteKind; text: string }
  | { op: "replace"; ref: string; text: string }
  | { op: "remove"; ref: string }
  | { op: "lock"; ref: string }
  | { op: "unlock"; ref: string }
  /** The owner mentioned this existing note again: one stronger, seen now (no change is recorded, nobody is told). */
  | { op: "seen"; ref: string }
  /**
   * These notes (two or more, distinct) say parts of one thing: they are joined in their own words (pipeline.ts `joinedMerges`). Ids
   * only — the op carries no text, so nothing of the model's is written by it.
   */
  | { op: "merge"; refs: string[] }
  /**
   * 用上了 (越用越懂你 T0.3): the Agent's reply `reply` (an id the review was shown: `a2`) used the newly learned note `ref`. A claim only —
   * ids, no text, of a pair the review was offered (`Given`), for which it found nothing the owner had said themselves before that reply
   * (the answer's `said`, which is read and dropped here); nothing is written unless the program proves again, where it writes, that the
   * reply's run carried this note at this version (memory/used.ts).
   */
  | { op: "used"; ref: string; reply: string }
  /**
   * 怎么跟你说话 (越用越懂你, slice 1): in the line `line` (an id the review was shown: `o2`) the owner complains about how the reply before it
   * was said — of what the Agent had noticed already (`ref`: `h1`), or of something new, its kind and the wish in one short sentence,
   * `against` one of those it is the opposite of. A claim only: it changes no note, and memory/manners.ts decides what it comes to.
   */
  | { op: "manner"; line: string; ref: string }
  | { op: "manner"; line: string; direction: Direction; text: string; against?: string };

/** By note, the replies a `used` may name with it: those that were given the note (review.ts `ReviewInput.given`). None: it was not asked. */
export type Given = ReadonlyMap<string, ReadonlySet<string>>;
const NOTHING_GIVEN: Given = new Map();

/** What a review may name in a `manner`: the owner's lines that answer a reply, and what the Agent had noticed. None: it was not asked. */
export interface MannerIds {
  lines: ReadonlySet<string>;
  refs: ReadonlySet<string>;
}
const NO_MANNERS: MannerIds = { lines: new Set(), refs: new Set() };

/** The most operations of one answer that are looked at (a `seen` is no operation on a note: it is capped apart); the rest are dropped. */
export const MAX_OPS = 8;

/** The most `seen` entries of one answer that are looked at. */
export const MAX_SEEN = 20;

/**
 * The entries of an answer's list that are looked at: the first `MAX_OPS` that are not a `seen`, and the first `MAX_SEEN` that are, in order.
 * `manners`: whether the review was offered `manner` (memory/manners.ts); when it was not, one is an unknown entry, as before it existed.
 */
export function lookedAt(list: ReadonlyArray<unknown>, manners = false): unknown[] {
  let ops = 0;
  let seen = 0;
  const kept: unknown[] = [];
  for (const raw of list) {
    // (A `used`, and a `manner` offered, are no operation on a note either: they are capped with the `seen` ones.)
    const op = typeof raw === "object" && raw !== null ? (raw as { op?: unknown }).op : undefined;
    const isSeen = op === "seen" || op === "used" || (manners && op === "manner");
    if (isSeen ? seen >= MAX_SEEN : ops >= MAX_OPS) continue;
    if (isSeen) seen++;
    else ops++;
    kept.push(raw);
  }
  return kept;
}

const FENCE = /```(?:json)?[ \t]*\r?\n?([\s\S]*?)```/i;

/** The parsed JSON of the whole answer, or of the first fenced block in it; undefined when neither is JSON. */
export function parseAnswer(answer: string): unknown {
  const attempt = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  const whole = attempt(answer.trim());
  if (whole !== undefined) return whole;
  const fenced = FENCE.exec(answer);
  return fenced ? attempt(fenced[1]!.trim()) : undefined;
}

/** What two texts must differ in to be different: lower case, no whitespace, no punctuation. */
export const sameKey = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");

export const hasExactly = (o: Record<string, unknown>, keys: string[]): boolean => {
  const own = Object.keys(o);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(o, k));
};

/** Both kinds of memory review use the same envelope, with their own rules for the operations inside. */
export function operationList(answer: string): unknown[] {
  const parsed = parseAnswer(answer);
  if (!isRecord(parsed)) return [];
  return Array.isArray(parsed.ops) ? parsed.ops : [];
}

/** The notes a review was shown, by ref: what an op may name; with a note's text, the addresses it holds may stay in what replaces it. */
export interface ShownRefs {
  has(ref: string): boolean;
  get?(ref: string): { text: string } | undefined;
}

type Wanted = Extract<Op, { op: "add" | "replace" }>;

/** What an `add` or a `replace` of the known shape wants written, its text as the model gave it; null for any other entry. */
function wanted(o: Record<string, unknown>, refs: ShownRefs): Wanted | null {
  if (typeof o.text !== "string") return null;
  if (o.op === "add") return hasExactly(o, ["op", "kind", "text"]) && (o.kind === "owner" || o.kind === "self") ? { op: "add", kind: o.kind, text: o.text } : null;
  return o.op === "replace" && hasExactly(o, ["op", "ref", "text"]) && typeof o.ref === "string" && refs.has(o.ref) ? { op: "replace", ref: o.ref, text: o.text } : null;
}

/** That text as it may be stored (`modelNote`); `said`: the owner's own lines, whose addresses it may hold, and so those of the note it replaces. */
const written = (w: Wanted, refs: ShownRefs, said: readonly string[]): string | null => modelNote(w.text, w.op === "replace" ? [...said, refs.get?.(w.ref)?.text ?? ""] : said);

function one(raw: unknown, refs: ShownRefs, said: readonly string[], given: Given = NOTHING_GIVEN, manners: MannerIds = NO_MANNERS): Op | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const ref = typeof o.ref === "string" && refs.has(o.ref) ? o.ref : null;
  switch (o.op) {
    case "add":
    case "replace": {
      const w = wanted(o, refs);
      const text = w && written(w, refs, said);
      return w === null || text === null ? null : { ...w, text };
    }
    case "remove":
    case "lock":
    case "unlock":
    case "seen":
      return hasExactly(o, ["op", "ref"]) && ref !== null ? { op: o.op, ref } : null;
    case "used":
      // Exactly `op`, `ref`, `reply` and `said` (`parseOps` weighs it), and that reply was given that note: any other cannot have used it.
      return hasExactly(o, ["op", "ref", "reply", "said"]) && ref !== null && typeof o.reply === "string" && given.get(ref)?.has(o.reply) === true && (o.said === null || typeof o.said === "string")
        ? { op: "used", ref, reply: o.reply }
        : null;
    case "manner": {
      if (typeof o.line !== "string" || !manners.lines.has(o.line)) return null;
      if (hasExactly(o, ["op", "line", "ref"])) return typeof o.ref === "string" && manners.refs.has(o.ref) ? { op: "manner", line: o.line, ref: o.ref } : null;
      const against = Object.hasOwn(o, "against");
      if (!hasExactly(o, ["op", "line", "direction", "text", ...(against ? ["against"] : [])]) || !isDirection(o.direction) || typeof o.text !== "string") return null;
      if (against && !(typeof o.against === "string" && manners.refs.has(o.against))) return null;
      // Held to what a note a model wrote is held to: no link, no secret, nothing that gives orders to whoever reads it.
      const text = modelNote(o.text);
      return text === null ? null : { op: "manner", line: o.line, direction: o.direction, text, ...(against ? { against: o.against as string } : {}) };
    }
    case "merge": {
      // Exactly `op` and `refs`: a merge that brings a text (or anything else) is no merge, and is dropped whole.
      if (!hasExactly(o, ["op", "refs"]) || !Array.isArray(o.refs) || !o.refs.every((r) => typeof r === "string" && refs.has(r))) return null;
      const named = [...new Set(o.refs as string[])];
      return named.length < 2 ? null : { op: "merge", refs: named };
    }
    default:
      return null;
  }
}

/** What of an answer `parseOps` drops although it says what it wanted. */
export interface RefusedOps {
  /** The notes a dropped `replace`, `remove` or `lock` names: nothing else the answer wants of the same note is done without it. */
  refs: Set<string>;
  /** The `add`s and `replace`s whose text `modelNote` refuses, that text as the model gave it: what an owner who asked for it is told of. */
  texts: Wanted[];
  /**
   * A `replace` was dropped that nobody can be told of, for its shape or past the cap. It may have been the half of a combine that keeps
   * what a `remove` of the same answer throws away: none of the answer's ops in place is done without it.
   */
  half: boolean;
}

/**
 * The ops of the answer that are dropped for their text (`modelNote` refuses it), for their shape (a key too many or too few) or because
 * they fall past the cap (`lookedAt`). Each is dropped by itself: whatever else the answer holds stands, but for what it wants of the same
 * note (and `half`). `said` as for `parseOps`. Pure and total.
 */
export function refusedOps(answer: string, refs: ShownRefs, said: readonly string[], manners = false): RefusedOps {
  const refused: RefusedOps = { refs: new Set(), texts: [], half: false };
  try {
    const list = operationList(answer);
    const looked = new Set(lookedAt(list, manners));
    for (const raw of list) {
      if (!isRecord(raw)) continue;
      if (looked.has(raw) && one(raw, refs, said) !== null) continue;
      const w = looked.has(raw) ? wanted(raw, refs) : null;
      if (w !== null && cleanText(w.text) !== "") refused.texts.push(w);
      if ((raw.op === "replace" || raw.op === "remove" || raw.op === "lock") && typeof raw.ref === "string" && refs.has(raw.ref)) {
        refused.refs.add(raw.ref);
        if (raw.op === "replace" && w === null) refused.half = true;
      }
    }
  } catch {
    // An answer nobody can read says nothing of what it wanted.
  }
  return refused;
}

/**
 * The operations of a review's answer: one JSON object `{"ops":[…]}`, bare or in a fenced block (text around a fenced
 * block is ignored); anything else answers `[]`. Of the first `MAX_OPS` entries (and the first `MAX_SEEN` `seen` ones, counted apart), an entry with an unknown key, an unknown
 * `ref` (one not in `refs`), the wrong shape, or a text `modelNote` refuses is dropped. An `add` whose text equals one of
 * `existing`, or the text of an earlier `add` or `replace` of this answer, once case, whitespace and punctuation are
 * ignored, is dropped as well. A `seen` of a note already `seen` in this answer is dropped. A `merge` names two or more distinct notes it
 * was shown and nothing else (no text); one naming fewer, an unknown ref, or a note another entry of the answer names too (a replace,
 * remove, lock, unlock, seen or another merge of it — also one dropped for its shape or text, or past the cap: what the note becomes
 * would depend on which goes first) is dropped, and the rest of the answer stands. Whether its notes are of one room, and whether a merge may be applied at all, is the caller's (pipeline.ts `allowed`).
 * `said`: the owner's own lines the answer was made from; an address or a site that stands there word for word may be written down.
 */
export function parseOps(
  answer: string,
  refs: ShownRefs,
  existing: ReadonlyArray<string> = [],
  given: Given = NOTHING_GIVEN,
  manners: MannerIds = NO_MANNERS,
  said: readonly string[] = [],
): Op[] {
  try {
    const list = operationList(answer);
    const seen = new Set(existing.map(sameKey));
    const mentioned = new Set<string>();
    const usedRefs = new Set<string>();
    const complaints = new Set<string>();
    const ops: Op[] = [];
    for (const raw of lookedAt(list, manners.lines.size > 0)) {
      const op = one(raw, refs, said, given, manners);
      if (op === null) continue;
      // A note is used once: the first claim of an answer that can be true stands. It has to say what the owner had said of the fact
      // themselves before that reply; when there is anything, the reply answers them and not the note, and so does any later one.
      if (op.op === "used") {
        if (usedRefs.has(op.ref)) continue;
        usedRefs.add(op.ref);
        const { said: before } = raw as { said: string | null };
        if (before !== null && before.trim() !== "") continue;
      }
      // One line can complain of two things; the same thing said twice of it is said once.
      if (op.op === "manner") {
        const complaint = JSON.stringify(op);
        if (complaints.has(complaint)) continue;
        complaints.add(complaint);
      }
      // Once per note per review.
      if (op.op === "seen") {
        if (mentioned.has(op.ref)) continue;
        mentioned.add(op.ref);
      }
      if (op.op === "add" || op.op === "replace") {
        const key = sameKey(op.text);
        if (op.op === "add" && (key === "" || seen.has(key))) continue;
        seen.add(key);
      }
      ops.push(op);
    }
    return withoutSharedMerges(ops, namedIn(list, refs));
  } catch {
    return [];
  }
}

/**
 * How many entries of the answer's whole list name each note it was shown (by `ref`, or among `refs`; once per entry) — kept, dropped
 * (an unusable shape or text) or past the cap alike: an entry the model wrote about a note is a claim on it whether or not it is applied.
 */
function namedIn(list: readonly unknown[], refs: ShownRefs): Map<string, number> {
  const named = new Map<string, number>();
  for (const raw of list) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    // (A `used` claims nothing about what a note says: it never stands in a merge's way. Nor does a `manner`, which names no note.)
    if (o.op === "used" || o.op === "manner") continue;
    const mine = new Set<string>();
    if (typeof o.ref === "string" && refs.has(o.ref)) mine.add(o.ref);
    if (Array.isArray(o.refs)) for (const r of o.refs) if (typeof r === "string" && refs.has(r)) mine.add(r);
    for (const r of mine) named.set(r, (named.get(r) ?? 0) + 1);
  }
  return named;
}

/** `ops` without every `merge` that names a note some other entry of the answer names too (`named`, `namedIn`). */
function withoutSharedMerges(ops: Op[], named: ReadonlyMap<string, number>): Op[] {
  return ops.filter((op) => op.op !== "merge" || op.refs.every((ref) => named.get(ref) === 1));
}
