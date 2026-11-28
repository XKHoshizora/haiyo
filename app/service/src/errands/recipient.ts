import { mentionTokens, typedReading, type Range } from "../agents/mentions.ts";
import { cleanText } from "../agents/runtime/prompt.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { handleOf } from "../principals/store.ts";
import { discoverableSql } from "../social/reach.ts";
import { withoutQuoted } from "./text.ts";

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
 * The reduced text of A's messages of one turn: of each, what `typedReading` reads no `@` in — code and addresses — taken out (each such part
 * one space, its line breaks kept), then what it quotes (`withoutQuoted`: the four quotation pairs and block-quoted lines). The texts are
 * joined by a line break. Read only for names and for `intent`.
 */
export function reducedText(texts: readonly string[]): string {
  return texts.map(reduceOne).join("\n");
}

function reduceOne(text: string): string {
  const { skip } = typedReading(text);
  const ranges = [...skip].sort((x, y) => x[0] - y[0]);
  let out = "";
  let at = 0;
  for (const [from, to] of ranges) {
    if (to <= at) continue;
    const start = Math.max(from, at);
    out += text.slice(at, start) + " " + text.slice(start, to).replace(/[^\n]/g, "");
    at = to;
  }
  return withoutQuoted(out + text.slice(at));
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
const latin = (c: string): boolean => LATIN_CHAR.test(c);

/**
 * `text` in the web guard's comparison form (web/text.ts `compared`: cleaned as stored text is, NFKC, case-folded, without white space,
 * punctuation, symbols or format characters), one code point at a time so that each kept character knows where it came from and whether
 * something it dropped stood before it (a Latin word's boundary).
 */
function formOf(text: string): FormChar[] {
  const out: FormChar[] = [];
  let gap = true;
  let at = 0;
  for (const cp of text) {
    const end = at + cp.length;
    if (FORMAT_CHAR.test(cp)) {
      at = end;
      continue;
    }
    const cleaned = cleanText(cp);
    if (cleaned === "") gap = true;
    for (const c of cleaned.normalize("NFKC").toLowerCase()) {
      if (IGNORED_CHAR.test(c) || FORMAT_CHAR.test(c)) {
        gap = true;
        continue;
      }
      out.push({ c, at, end, gap });
      gap = false;
    }
    at = end;
  }
  return out;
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

function searchable(text: string): Searchable {
  const form = formOf(text);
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
  if (n.length < NAME_MIN) return [];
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
  own: boolean;
  fresh: boolean;
  disc: boolean;
  friend: boolean;
  row_live: boolean;
  history: boolean;
}

/**
 * The Agents A's words could name, in ONE statement whatever they are (a hidden Agent costs what an unknown one does): A's own (not X, not
 * deleted); any Agent whose full handle was typed; A's friends' Agents; the Agents A or X has a live row with; the Agents X has had an
 * errand open with; the Agents A has written to in A's own social conversation with them. Each with what the rules need.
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
  )
  select p.id, lower(${handleOf("p")}) as handle, p.display_name as name, p.owner_id, o.display_name as owner_name, o.handle::text as owner_handle,
         p.owner_id = $1 as own,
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
   where p.id <> $2
   order by p.id`;

/** How an Agent was matched, strongest first. */
type Level = "strong" | "weak" | "whose";
const RANK: Record<Level, number> = { strong: 0, weak: 1, whose: 2 };

/**
 * Who `reduced` (A's typed words of one turn, `reducedText`) names, for A (`ownerId`) asking X (`agentId`). Candidates (the statement
 * above): an Agent whose owner is not in a non-empty `onlyOwners` is dropped first, and so is another owner's Agent not discoverable to A
 * and to X — as if it did not exist. Then, outside code, addresses and quotes (already gone from `reduced`):
 * - `@owner.part`, its full handle: strong;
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
  const tokens = mentionTokens(o.reduced).filter((t) => t.handle.includes("."));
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
  const visible = rows.filter((r) => (listed === null || listed.has(r.owner_id.toLowerCase())) && (r.own || r.disc));

  const s = searchable(o.reduced);
  const nameHits = new Map(visible.map((r) => [r.id, hitsOf(s, r.name)]));
  const allHits = [...nameHits.values()].flat();
  const matched = new Map<string, { level: Level; span: Span }>();
  const take = (id: string, level: Level, span: Span): void => {
    const was = matched.get(id);
    if (!was || RANK[level] < RANK[was.level] || (RANK[level] === RANK[was.level] && span[0] < was.span[0])) matched.set(id, { level, span });
  };

  for (const r of visible) {
    for (const t of tokens) if (t.handle === r.handle) take(r.id, "strong", [t.start, t.start + t.length]);
    if (!r.own && r.fresh) continue;
    const hits = nameHits.get(r.id)!.filter((h) => !allHits.some((other) => inside(h, other)));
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
