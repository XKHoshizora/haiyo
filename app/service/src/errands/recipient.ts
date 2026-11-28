import { codeRanges, mentionTokens, typedReading, type Range } from "../agents/mentions.ts";
import { cleanText } from "../agents/runtime/prompt.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { handleOf } from "../principals/store.ts";
import { discoverableSql } from "../social/reach.ts";

/**
 * Errands (托办), lane A, A1: who the owner A asks their Agent X to go to, read from A's typed words only (docs/design/2026-11-28-errands-
 * v2-design.md §3.1; plan A1). Nothing a model wrote, quoted, pasted, fetched or remembered names anyone: the resolver reads the *reduced*
 * text and nothing else, and the matching rules decide who may be named and how. Pure but for one statement; nothing is logged.
 */

/** `[start, end)` of a text in code units. */
export type Span = Range;

/**
 * What one turn's words name: exactly one Agent (`strong`: by its handle, by its name with its owner's name or handle also typed, or one of
 * A's own Agents; weak: a bare name of another owner's Agent X or A has history with) and where in the reduced text; more than one (their
 * full handles, in the order first named); a bare name of an Agent A or X has a live row with but no history (`whose`: X asks whose); or
 * nobody.
 */
export type Resolution = { one: { id: string; strong: boolean; span: Span } } | { many: string[] } | { whose: string } | { none: true };

/**
 * The reduced text of A's messages of one turn: of each, everything removed that `typedReading` reads no `@` in — code and addresses — and
 * everything it quotes (the four quotation pairs of errands/text.ts `withoutQuoted`, and block-quoted lines), found together on the text as
 * typed (`removedRanges`), each removed span replaced by ONE line break (`SEPARATOR`): the two sides of a removed span never join into a
 * word, a name or a handle the owner never typed (fix round 1, C1). The texts are joined by a line break. Read only for names and `intent`.
 */
export function reducedText(texts: readonly string[]): string {
  return texts.map(reduceOne).join("\n");
}

/** What a removed span becomes: a line break, which no name crosses (`formOf`) and no handle runs over (`MENTION`). */
const SEPARATOR = "\n";

function reduceOne(text: string): string {
  let out = "";
  let at = 0;
  for (const [from, to] of removedRanges(text)) {
    out += text.slice(at, from) + SEPARATOR;
    at = to;
  }
  return out + text.slice(at);
}

/** The quotation marks (errands/text.ts `PAIRS`): opening mark → its closing mark (the ASCII double quote closes itself). */
const QUOTE_PAIRS: ReadonlyMap<string, string> = new Map([
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
  ['"', '"'],
]);
/** Any quotation mark. No address holds one (a URL writes `"` as `%22`, and the CJK marks are never in one unencoded). */
const QUOTE_MARK = /["「」『』“”]/;
/** A block-quoted line (errands/text.ts): its first character after optional spaces or tabs is `>`. */
const BLOCK_QUOTE = /^[ \t]*>/;
/** A fenced code block's range (errands/text.ts): it begins, after indentation, quote or list markers, with a fence of ``` or ~~~. */
const FENCED = /^[ \t>*+\-0-9.)]*(```|~~~)/;

/**
 * What `reduceOne` removes from `text`, merged and in order: code (`codeRanges`); addresses (`addressRanges`), each cut short before the
 * first quotation mark in it — so a quote that ends in a URL still closes (`「…https://x.y/a」`); every quoted span with its marks, read with
 * marks inside code not counted (`quotedRanges`); every block-quoted line outside a fenced code block, with its line break.
 */
function removedRanges(text: string): Array<[number, number]> {
  const { skip } = typedReading(text);
  const code = codeRanges(text);
  const addresses = skip
    .filter((r) => !code.some((c) => c[0] === r[0] && c[1] === r[1]))
    .map(([from, to]): [number, number] => {
      const mark = text.slice(from, to).search(QUOTE_MARK);
      return [from, mark === -1 ? to : from + mark];
    });
  const inCode = (at: number) => code.some(([from, to]) => at >= from && at < to);
  const ranges: Array<[number, number]> = [...code.map(([f, t]): [number, number] => [f, t]), ...addresses, ...quotedRanges(text, inCode), ...blockQuotedLines(text)];
  const merged: Array<[number, number]> = [];
  for (const [from, to] of ranges.filter(([f, t]) => t > f).sort((x, y) => x[0] - y[0])) {
    const last = merged.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged;
}

/**
 * The quoted spans of `text`, marks included (errands/text.ts `withoutQuoted`'s reading, as ranges): a mark at a position `skip` says (code)
 * is no mark; an opening mark's span ends at the first closing mark of its kind at its own depth, nested marks of its own kind counted
 * (marks of the other kinds inside it are text); the ASCII double quote pairs in order. One stricter rule (fix round 1, C1): an opening mark
 * whose depth never closes but which has a closing mark of its kind after it (「a「b」) quotes up to the LAST such mark — an unbalanced
 * quote is read as a quote, never as the owner's own words. An opening mark with no closing mark of its kind after it is text.
 */
function quotedRanges(text: string, skip: (at: number) => boolean): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let at = 0;
  while (at < text.length) {
    const open = text[at]!;
    const close = QUOTE_PAIRS.get(open);
    if (close === undefined || skip(at)) {
      at++;
      continue;
    }
    let end = -1;
    let last = -1;
    let depth = 1;
    for (let i = at + 1; i < text.length; i++) {
      if (skip(i)) continue;
      const ch = text[i]!;
      if (open === close) {
        if (ch === close) {
          end = i;
          break;
        }
      } else if (ch === open) depth++;
      else if (ch === close) {
        last = i;
        if (--depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) end = last;
    if (end === -1) {
      at++;
      continue;
    }
    out.push([at, end + 1]);
    at = end + 1;
  }
  return out;
}

/** The block-quoted lines of `text` outside fenced code blocks (errands/text.ts `withoutBlockQuotes`), each with its line break. */
function blockQuotedLines(text: string): Array<[number, number]> {
  const fenced = codeRanges(text).filter(([from, to]) => FENCED.test(text.slice(from, to)));
  const inFence = (at: number) => fenced.some(([from, to]) => at >= from && at < to);
  const out: Array<[number, number]> = [];
  let at = 0;
  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline + 1;
    const quote = BLOCK_QUOTE.exec(text.slice(at, end));
    if (quote && !inFence(at + quote[0].length - 1)) out.push([at, end]);
    at = end;
  }
  return out;
}

/** One character of a comparison form: itself, where it came from in the text, and whether anything ignored stood before it. */
interface FormChar {
  c: string;
  at: number;
  end: number;
  gap: boolean;
}

/** What the comparison form drops (web/text.ts `IGNORED`): white space and separators, punctuation and symbols. */
const IGNORED_CHAR = /^[\s\p{Z}\p{P}\p{S}]$/u;
/** Invisible format characters: dropped without making a gap (they separate nothing a reader sees). */
const FORMAT_CHAR = /^\p{Cf}$/u;
/** A character a Latin word is made of (web/text.ts `LATIN_WORD`). */
const LATIN_CHAR = /^[\p{Script=Latin}0-9]$/u;
/** A line break or other vertical space (line and paragraph separators included): a barrier in the comparison form. */
const BARRIER_CHAR = /^[\n\r\v\f\x85\p{Zl}\p{Zp}]$/u;
/** What a barrier is in the form: a line break, which no display name holds, so no name matches across one. */
const BARRIER = "\n";
const latin = (c: string): boolean => LATIN_CHAR.test(c);

/** A combining mark: it always belongs with what stands before it. */
const MARK = /^\p{M}$/u;

/** A code point of `text` and where it stands. */
interface Point {
  cp: string;
  at: number;
  end: number;
}

/**
 * `text` in the web guard's comparison form (web/text.ts `compared`: cleaned as stored text is, NFKC, case-folded, without white space,
 * punctuation, symbols or format characters), each kept character knowing where it came from and whether something it dropped stood before
 * it (a Latin word's boundary). Format (invisible) characters are removed first. NFKC is applied to the WHOLE of each run of text between
 * barriers (fix round 1, I-6: per code point, a half-width ｶﾞ or a decomposed カ + U+3099 never became ガ): see `normalizedRun`. A line
 * break is kept, as a barrier (`BARRIER`), and so is each of `masked` (the handle-shaped runs, `handleRuns`): one barrier for the whole run,
 * nothing of it read.
 */
function formOf(text: string, masked: ReadonlyArray<{ start: number; end: number }> = []): FormChar[] {
  const out: FormChar[] = [];
  let run: Point[] = [];
  const flush = (): void => {
    normalizedRun(run, out);
    run = [];
  };
  let at = 0;
  let m = 0;
  for (const cp of text) {
    const end = at + cp.length;
    while (m < masked.length && masked[m]!.end <= at) m++;
    if (m < masked.length && masked[m]!.start <= at) {
      if (masked[m]!.start === at) {
        flush();
        out.push({ c: BARRIER, at, end: masked[m]!.end, gap: true });
      }
    } else if (BARRIER_CHAR.test(cp)) {
      // A line break (what a removed span became, `SEPARATOR`) is kept as itself: no name matches across it.
      flush();
      out.push({ c: BARRIER, at, end, gap: true });
    } else if (!FORMAT_CHAR.test(cp)) {
      run.push({ cp, at, end });
    }
    at = end;
  }
  flush();
  return out;
}

/**
 * The comparison form of one run of text (no barrier, no format character in it), pushed onto `out`: NFKC of the whole run, cut into the
 * smallest pieces normalisation does not cross so that each kept character knows where it came from — a piece is a code point with every
 * combining mark after it, and with anything after it that normalises differently together than apart (the half-width voiced mark, a Hangul
 * vowel or final jamo). The pieces' forms are checked to make exactly the whole run's NFKC; when they do not (a composition the pieces cannot
 * show), the run is one piece. Then cleaned, case-folded, the ignored characters dropped (each makes a gap).
 */
function normalizedRun(run: readonly Point[], out: FormChar[]): void {
  if (run.length === 0) return;
  let pieces: Point[] = [];
  for (const p of run) {
    const last = pieces.at(-1);
    if (last && (MARK.test(p.cp) || (last.cp + p.cp).normalize("NFKC") !== last.cp.normalize("NFKC") + p.cp.normalize("NFKC"))) {
      pieces[pieces.length - 1] = { cp: last.cp + p.cp, at: last.at, end: p.end };
    } else pieces.push(p);
  }
  const whole = run.map((p) => p.cp).join("");
  if (pieces.map((p) => p.cp.normalize("NFKC")).join("") !== whole.normalize("NFKC")) pieces = [{ cp: whole, at: run[0]!.at, end: run.at(-1)!.end }];
  let gap = true;
  for (const piece of pieces) {
    const cleaned = cleanText(piece.cp);
    if (cleaned === "") gap = true;
    for (const c of cleaned.normalize("NFKC").toLowerCase()) {
      if (IGNORED_CHAR.test(c) || FORMAT_CHAR.test(c)) {
        gap = true;
        continue;
      }
      out.push({ c, at: piece.at, end: piece.end, gap });
      gap = false;
    }
  }
}

/** A name's occurrence in the text's form: from entry `from`, `length` entries. */
interface Hit {
  from: number;
  length: number;
}

/** The shortest name looked for, in characters of the comparison form (web/text.ts `NAME_MIN`). */
const NAME_MIN = 2;

/** The text's form, with what finding a name in it needs. */
interface Searchable {
  form: FormChar[];
  joined: string;
  /** Entry index of each code unit offset of `joined` where an entry begins. */
  entryAt: Map<number, number>;
}

function searchable(text: string, masked: ReadonlyArray<{ start: number; end: number }> = []): Searchable {
  const form = formOf(text, masked);
  const entryAt = new Map<number, number>();
  let joined = "";
  form.forEach((f, i) => {
    entryAt.set(joined.length, i);
    joined += f.c;
  });
  return { form, joined, entryAt };
}

/**
 * Every occurrence of `name` in `s`: the whole name in the comparison form, at least `NAME_MIN` characters; a name that begins (ends) with a
 * Latin letter or digit only where no Latin letter or digit runs into it from before (after) without a gap; and inside it, between two
 * Latin characters, a gap in the text exactly where the name has one (「Amo」 is not in 「Amos」 nor in 「a mo」).
 */
function hitsOf(s: Searchable, name: string): Hit[] {
  const n = formOf(name);
  if (n.length < NAME_MIN || n.some((f) => f.c === BARRIER)) return [];
  const needle = n.map((f) => f.c).join("");
  const out: Hit[] = [];
  for (let off = s.joined.indexOf(needle); off !== -1; off = s.joined.indexOf(needle, off + 1)) {
    const from = s.entryAt.get(off);
    if (from === undefined) continue;
    const last = from + n.length - 1;
    const before = s.form[from - 1];
    const after = s.form[last + 1];
    if (latin(n[0]!.c) && before && !s.form[from]!.gap && latin(before.c)) continue;
    if (latin(n[n.length - 1]!.c) && after && !after.gap && latin(after.c)) continue;
    let inside = true;
    for (let i = 1; i < n.length; i++) {
      if (latin(n[i - 1]!.c) && latin(n[i]!.c) && s.form[from + i]!.gap !== n[i]!.gap) inside = false;
    }
    if (inside) out.push({ from, length: n.length });
  }
  return out;
}

/** A character a handle is made of (agents/mentions.ts `MENTION`: ASCII word characters). */
const HANDLE_CHAR = /^[A-Za-z0-9_]$/;
/** A character before an `@` that makes it part of an address of its own (`bob@amo.com`): it is masked with what follows. */
const BEFORE_AT = /^[A-Za-z0-9_.+-]$/;
/** Scripts written without spaces between words: their characters right after a handle are ordinary typing, not part of it. */
const UNSPACED = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Bopomofo}]$/u;
/**
 * A character that, right after a handle's ASCII run, continues it — so the run is no handle, not a shorter one (fix round 1, C2; ruling d):
 * a mark, a format (invisible) character, or a letter or number of a script written with spaces (a Cyrillic `о`, a Greek `ο`, a fullwidth
 * `ｏ`, a digit of any kind). A Chinese or Japanese character is not one (`让@lin.amo去` is ordinary typing).
 */
const continuesHandle = (cp: string): boolean => /^[\p{M}\p{Cf}]$/u.test(cp) || (/^[\p{L}\p{N}]$/u.test(cp) && !UNSPACED.test(cp));

/**
 * A run of `text` shaped like a handle: from `start` (before the `@` when an address's characters stand before it) to `end`, the `@` at
 * `at`; `dotted`: it has an `owner.part` shape; `clean`: nothing but ASCII handle characters after its `@` (no look-alike, no invisible
 * character, no combining mark).
 */
interface HandleRun {
  start: number;
  at: number;
  end: number;
  dotted: boolean;
  clean: boolean;
}

/**
 * Every handle-shaped run of `text` (fix round 1, C2; rulings a and d): an `@` and the ASCII handle characters after it — a `.` followed
 * by more of them included, as far as they go —, then whatever continues it (`continuesHandle`, which makes it not `clean`). None of it is
 * ever read for a display name (it is masked in the comparison form); only a `clean` run that is exactly one typed `@owner.part`
 * (`mentionTokens`) can name an Agent, by its handle, whole.
 */
function handleRuns(text: string): HandleRun[] {
  const out: HandleRun[] = [];
  const cpAt = (i: number): string => String.fromCodePoint(text.codePointAt(i)!);
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > 0 && BEFORE_AT.test(text[start - 1]!)) start--;
    let end = at + 1;
    let clean = true;
    let dotted = false;
    while (end < text.length) {
      const cp = cpAt(end);
      if (HANDLE_CHAR.test(cp)) end += 1;
      else if (cp === "." && end + 1 < text.length && (HANDLE_CHAR.test(text[end + 1]!) || continuesHandle(cpAt(end + 1)))) {
        dotted = true;
        end += 1;
      } else if (continuesHandle(cp)) {
        clean = false;
        end += cp.length;
      } else break;
    }
    if (end === at + 1) continue;
    out.push({ start, at, end, dotted, clean });
    at = end - 1;
  }
  return out;
}

const overlaps = (x: Hit, y: Hit): boolean => x.from < y.from + y.length && y.from < x.from + x.length;
const inside = (x: Hit, y: Hit): boolean => y.from <= x.from && x.from + x.length <= y.from + y.length && y.length > x.length;
const spanOf = (s: Searchable, h: Hit): Span => [s.form[h.from]!.at, s.form[h.from + h.length - 1]!.end];

/** A candidate as the one statement reads it. */
interface Candidate {
  id: string;
  handle: string;
  name: string;
  owner_id: string;
  owner_name: string;
  owner_handle: string;
  /** X itself: never a candidate; read only so that X's own handle typed is no unresolved handle. */
  self: boolean;
  own: boolean;
  fresh: boolean;
  disc: boolean;
  friend: boolean;
  row_live: boolean;
  history: boolean;
}

/**
 * The Agents A's words could name, in ONE statement whatever they are (a hidden Agent costs what an unknown one does): A's own (not
 * deleted); any Agent whose full handle was typed; A's friends' Agents; the Agents A or X has a live row with; the Agents X has had an
 * errand open with; the Agents A has written to in A's own social conversation with them; and X itself (`self`, never a candidate). Each
 * with what the rules need.
 */
const CANDIDATES = (socialOn: string): string => `
  with ids as (
    select p.id from principals p where p.kind = 'agent' and p.owner_id = $1
    union
    select p.id from principals o join principals p on p.owner_id = o.id and p.kind = 'agent'
     where o.kind = 'human' and o.handle = any($3::citext[]) and lower(o.handle::text || '.' || p.handle::text) = any($4::text[])
    union
    select p.id from friendships f join principals p on p.kind = 'agent' and p.owner_id = (case when f.a_id = $1 then f.b_id else f.a_id end)
     where f.a_id = $1 or f.b_id = $1
    union
    select c.agent_id from agent_contacts c where c.subject_id in ($1::uuid, $2::uuid) and c.state = 'live'
    union
    select case when e.initiator_id = $2 then e.target_id else e.initiator_id end from errands e
     where (e.initiator_id = $2 or e.target_id = $2) and e.opened_at is not null
    union
    select case when sp.a_id = $1 then sp.b_id else sp.a_id end from social_pairs sp
     where (sp.a_id = $1 or sp.b_id = $1) and exists (select 1 from messages m where m.conversation_id = sp.conversation_id and m.sender_id = $1)
    union
    select $2::uuid
  )
  select p.id, lower(${handleOf("p")}) as handle, p.display_name as name, p.owner_id, o.display_name as owner_name, o.handle::text as owner_handle,
         p.id = $2 as self, p.owner_id = $1 as own,
         (p.name_changed_at > now() - make_interval(days => $5) or o.name_changed_at > now() - make_interval(days => $5)) as fresh,
         (${discoverableSql({ agent: "p.id", viewer: "$1::uuid", socialOn })} and ${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn })}) as disc,
         exists (select 1 from friendships f where f.a_id = least($1::uuid, p.owner_id) and f.b_id = greatest($1::uuid, p.owner_id)) as friend,
         exists (select 1 from agent_contacts c where c.agent_id = p.id and c.subject_id in ($1::uuid, $2::uuid) and c.state = 'live') as row_live,
         (exists (select 1 from errands e where least(e.initiator_id, e.target_id) = least($2::uuid, p.id)
                    and greatest(e.initiator_id, e.target_id) = greatest($2::uuid, p.id) and e.opened_at is not null)
          or exists (select 1 from social_pairs sp join messages m on m.conversation_id = sp.conversation_id and m.sender_id = $1
                      where sp.a_id = least($1::uuid, p.id) and sp.b_id = greatest($1::uuid, p.id))) as history
    from ids
    join principals p on p.id = ids.id
    join agents ag on ag.principal_id = p.id and ag.deleted_at is null
    join principals o on o.id = p.owner_id
   order by p.id`;

/** How an Agent was matched, strongest first. */
type Level = "strong" | "weak" | "whose";
const RANK: Record<Level, number> = { strong: 0, weak: 1, whose: 2 };

/**
 * Who `reduced` (A's typed words of one turn, `reducedText`) names, for A (`ownerId`) asking X (`agentId`). Candidates (the statement
 * above): an Agent whose owner is not in a non-empty `onlyOwners` is dropped first, and so is another owner's Agent not discoverable to A
 * and to X — as if it did not exist. Then, outside code, addresses and quotes (already gone from `reduced`):
 * - `@owner.part`, its full handle typed whole (`handleRuns`): strong; a typed `@owner.part` that names nobody A may reach → nobody at all
 *   (no other Agent is ever taken instead), and nothing of a handle-shaped run is read for a name (fix round 1, C2);
 * - its whole display name (`hitsOf`; a match inside another candidate's longer matched name is dropped): one of A's own → strong; another
 *   owner's, unless its name or its owner's was given or changed in the last `nameQuarantineDays` (then by handle only) — with its owner's
 *   display name or handle also typed (elsewhere in the text) and it a friend's, one A or X has a live row with, or one with history →
 *   strong; bare with history (X had an errand open with it, or A wrote in A's own social conversation with it) → weak; bare with only a
 *   live row → `whose`; else nothing (a friend's Agent named 「明天」 is not named by 「明天」, nor a group co-member's by its name).
 * Two or more Agents matched, of any kind → `many`, their full handles.
 */
export async function resolveRecipient(
  q: Queryable,
  config: Pick<Config, "errands" | "social">,
  o: { ownerId: string; agentId: string; reduced: string },
): Promise<Resolution> {
  const runs = handleRuns(o.reduced);
  // The typed `@owner.part`s: each a whole clean run, exactly as `mentionTokens` reads it (a run it reads shorter is no handle).
  const tokens = mentionTokens(o.reduced).filter((t) => t.handle.includes(".") && runs.some((r) => r.clean && r.at === t.start && r.end === t.start + t.length));
  const handles = [...new Set(tokens.map((t) => t.handle))];
  const owners = [...new Set(handles.map((h) => h.slice(0, h.indexOf("."))))];
  const { rows } = await q.query<Candidate>(CANDIDATES(config.social.enabled ? "true" : "false"), [
    o.ownerId,
    o.agentId,
    owners,
    handles,
    config.errands.nameQuarantineDays,
  ]);
  const listed = config.errands.onlyOwners.length === 0 ? null : new Set(config.errands.onlyOwners.map((id) => id.toLowerCase()));
  const visible = rows.filter((r) => !r.self && (listed === null || listed.has(r.owner_id.toLowerCase())) && (r.own || r.disc));
  const selfHandle = rows.find((r) => r.self)?.handle;

  // A typed `@owner.part` must name, whole, someone A may reach (or X itself); one that names nobody — unknown, hidden, deleted, outside
  // `onlyOwners`, or no handle at all (a look-alike or invisible character in it) — makes the turn name nobody: never another Agent.
  for (const run of runs) {
    if (run.start !== run.at || !run.dotted) continue;
    const token = tokens.find((t) => t.start === run.at);
    if (token === undefined || !(token.handle === selfHandle || visible.some((r) => r.handle === token.handle))) return { none: true };
  }

  const s = searchable(o.reduced, runs);
  // The quarantine first (fix round 1, I-6; ruling e): a name given or changed in the last `nameQuarantineDays` (another owner's Agent, or
  // its owner's) is no name at all here — it matches nothing, so it can neither hide, shorten nor win over a longer-standing one.
  const named = visible.filter((r) => r.own || !r.fresh);
  const nameHits = new Map(named.map((r) => [r.id, hitsOf(s, r.name)]));
  const allHits = [...nameHits.values()].flat();
  const matched = new Map<string, { level: Level; span: Span }>();
  const take = (id: string, level: Level, span: Span): void => {
    const was = matched.get(id);
    if (!was || RANK[level] < RANK[was.level] || (RANK[level] === RANK[was.level] && span[0] < was.span[0])) matched.set(id, { level, span });
  };

  for (const r of visible) {
    for (const t of tokens) if (t.handle === r.handle) take(r.id, "strong", [t.start, t.start + t.length]);
    const hits = (nameHits.get(r.id) ?? []).filter((h) => !allHits.some((other) => inside(h, other)));
    if (hits.length === 0) continue;
    const first = spanOf(s, hits[0]!);
    if (r.own) {
      take(r.id, "strong", first);
      continue;
    }
    const ownerHits = [...hitsOf(s, r.owner_name), ...hitsOf(s, r.owner_handle)];
    const withOwner = hits.find((h) => ownerHits.some((w) => !overlaps(h, w)));
    if (withOwner && (r.friend || r.row_live || r.history)) take(r.id, "strong", spanOf(s, withOwner));
    else if (r.history) take(r.id, "weak", first);
    else if (r.row_live) take(r.id, "whose", first);
  }

  if (matched.size === 0) return { none: true };
  if (matched.size > 1) {
    const byId = new Map(visible.map((r) => [r.id, r.handle]));
    return { many: [...matched.entries()].sort((x, y) => x[1].span[0] - y[1].span[0]).map(([id]) => byId.get(id)!) };
  }
  const [id, m] = [...matched.entries()][0]!;
  if (m.level === "whose") return { whose: id };
  return { one: { id, strong: m.level === "strong", span: m.span } };
}
