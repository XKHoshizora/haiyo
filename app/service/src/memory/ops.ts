import { isRecord } from "../record.ts";
import { cleanText, modelNote } from "./clean.ts";
import { isDirection, type Direction } from "./manner-questions.ts";
import type { NoteKind } from "./store.ts";

/**
 * What a review may change, as the model's answer says it: a small list of operations on numbered notes. Nothing of
 * the answer is trusted: `readAnswer` is pure and total (it never throws), keeps only operations of exactly the known
 * shapes naming a ref it was given, runs every text through `modelNote`, and says what became of each entry it does not keep.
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

/** An op that changes a note in place: what depends on the other such ops of its answer, and what a pending change may ask about. */
export const inPlace = (op: Op): op is Extract<Op, { op: "replace" | "remove" | "lock" }> => op.op === "replace" || op.op === "remove" || op.op === "lock";

/**
 * The most operations of one answer that are looked at (a `seen` is no operation on a note: it is capped apart). As many as the review's
 * output can hold (`MEMORY.reviewMaxOutputTokens`, 2000 tokens; the shortest operation is about ten): what an owner asked for in one
 * breath is never too much, and an answer that goes on past its limit is cut, which is a review that failed.
 */
export const MAX_OPS = 200;

/** The most `seen` entries of one answer that are looked at. */
export const MAX_SEEN = 20;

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

/** Both kinds of memory review use the same envelope, with their own rules for the operations inside. Null: this is none, or was cut off. */
export function operationList(answer: string): unknown[] | null {
  const parsed = parseAnswer(answer);
  return isRecord(parsed) && Array.isArray(parsed.ops) ? parsed.ops : null;
}

/** The notes a review was shown, by ref: what an op may name; with a note's text, the addresses it holds may stay in what replaces it. */
export interface ShownRefs {
  has(ref: string): boolean;
  get?(ref: string): { text: string } | undefined;
}

export type Wanted = Extract<Op, { op: "add" | "replace" }>;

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

/** What became of one entry of a review's answer. */
export type Entry =
  /** To be carried out. */
  | { as: "op"; op: Op }
  /** An `add` of what a note says already, or an earlier entry of this answer: its text as it would have been written. */
  | { as: "repeat"; kind: NoteKind; text: string }
  /** An `add` or a `replace` whose text may not be written down (`modelNote`), that text as the model gave it. */
  | { as: "refused"; wanted: Wanted }
  /** The model's word that it was asked to keep a password, a key or a card's number: whatever else the entry holds is not read. */
  | { as: "secret" }
  /**
   * It wanted something, and nobody can say or do it: an unknown operation, a key too many or too few, a note the review was not shown, or
   * past the cap. `ref`: the note it is about, when it was to change one; `text`: what it was to write, when it says so.
   */
  | { as: "lost"; op: "replace" | "remove" | "lock" | "other"; ref: string | null; text: string | null }
  /** Nothing is lost with it: a second `seen` of a note, a claim that cannot be true, a merge that is none. */
  | { as: "nothing" };

/** Entries that are no operation on a note: capped apart, and nothing the owner asked for is lost with one. */
const isClaim = (op: unknown, manners: boolean): boolean => op === "seen" || op === "used" || (manners && op === "manner");

/** What an entry that is not carried out comes to. */
function dropped(raw: unknown, refs: ShownRefs, looked: boolean): Entry {
  if (!isRecord(raw)) return { as: "lost", op: "other", ref: null, text: null };
  const w = looked ? wanted(raw, refs) : null;
  const text = typeof raw.text === "string" && cleanText(raw.text) !== "" ? raw.text : null;
  if (w !== null && text !== null) return { as: "refused", wanted: w };
  if (raw.op === "merge" || raw.op === "manner" || (w !== null && w.op === "add")) return { as: "nothing" };
  // (A note replaced by nothing was to go.)
  const op = w !== null ? "remove" : raw.op === "replace" || raw.op === "remove" || raw.op === "lock" ? raw.op : "other";
  return { as: "lost", op, ref: op !== "other" && typeof raw.ref === "string" && refs.has(raw.ref) ? raw.ref : null, text };
}

/**
 * A review's answer, read once: what became of every entry of its one JSON object `{"ops":[…]}`, bare or in a fenced block (text around a
 * fenced block is ignored), in order; null when it is anything else, or cut off. Of the first `MAX_OPS` entries (and the first `MAX_SEEN`
 * `seen` ones, counted apart), one with an unknown key, an unknown `ref` (one not in `refs`), the wrong shape, or a text `modelNote`
 * refuses is not carried out. Nor is an `add` whose text equals one of `existing`, or the text of an earlier `add` or `replace` of this
 * answer, once case, whitespace and punctuation are ignored, nor a `seen` of a note already `seen`. A `merge` names two or more distinct
 * notes it was shown and nothing else (no text); one naming fewer, an unknown ref, or a note another entry of the answer names too (a
 * replace, remove, lock, unlock, seen or another merge of it — also one that is not carried out itself: what the note becomes would depend
 * on which goes first) is none, and the rest of the answer stands. Whether its notes are of one room, and whether a merge may be applied at
 * all, is the caller's (pipeline.ts `allowed`). `said`: the owner's own lines the answer was made from; an address or a site that stands
 * there word for word may be written down.
 */
export function readAnswer(
  answer: string,
  refs: ShownRefs,
  existing: ReadonlyArray<string> = [],
  given: Given = NOTHING_GIVEN,
  manners: MannerIds = NO_MANNERS,
  said: readonly string[] = [],
): Entry[] | null {
  const list = operationList(answer);
  if (list === null) return null;
  const offered = manners.lines.size > 0;
  const seen = new Set(existing.map(sameKey));
  const mentioned = new Set<string>();
  const usedRefs = new Set<string>();
  const complaints = new Set<string>();
  const named = namedIn(list, refs);
  let claims = 0;
  let others = 0;
  return list.map((raw): Entry => {
    const nothing: Entry = { as: "nothing" };
    const claim = isClaim(isRecord(raw) ? raw.op : undefined, offered);
    const looked = claim ? claims++ < MAX_SEEN : others++ < MAX_OPS;
    if (isRecord(raw) && raw.op === "secret") return { as: "secret" };
    const op = looked ? one(raw, refs, said, given, manners) : null;
    if (op === null) return claim ? nothing : dropped(raw, refs, looked);
    // A note is used once: the first claim of an answer that can be true stands. It has to say what the owner had said of the fact
    // themselves before that reply; when there is anything, the reply answers them and not the note, and so does any later one.
    if (op.op === "used") {
      if (usedRefs.has(op.ref)) return nothing;
      usedRefs.add(op.ref);
      const { said: before } = raw as { said: string | null };
      if (before !== null && before.trim() !== "") return nothing;
    }
    // One line can complain of two things; the same thing said twice of it is said once.
    if (op.op === "manner") {
      const complaint = JSON.stringify(op);
      if (complaints.has(complaint)) return nothing;
      complaints.add(complaint);
    }
    // Once per note per review.
    if (op.op === "seen") {
      if (mentioned.has(op.ref)) return nothing;
      mentioned.add(op.ref);
    }
    if (op.op === "add" || op.op === "replace") {
      const key = sameKey(op.text);
      if (op.op === "add" && (key === "" || seen.has(key))) return { as: "repeat", kind: op.kind, text: op.text };
      seen.add(key);
    }
    if (op.op === "merge" && !op.refs.every((ref) => named.get(ref) === 1)) return nothing;
    return { as: "op", op };
  });
}

/** The operations of an answer that are to be carried out (`readAnswer`), and nothing of the others. */
export const parseOps = (...of: Parameters<typeof readAnswer>): Op[] => (readAnswer(...of) ?? []).flatMap((e) => (e.as === "op" ? [e.op] : []));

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
