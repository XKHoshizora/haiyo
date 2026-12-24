import { namedIn } from "../../../../shared/plain-name.mjs";
import type { Queryable } from "../../db.ts";
import { friendRows } from "../../errands/person.ts";
import { foldKey, judged, keysOf, nameKey, onlyNames, read, wholeOf, type KeyRead, type Row } from "../../errands/resolve.ts";
import { saidSo, saidState, SAID_QUESTIONS } from "../../memory/permit-questions.ts";
import { endPermit, givePermit, listPermits } from "../../memory/permits.ts";
import { askAllOutcome, judgeConfigured, type SortDeps } from "../../memory/sort.ts";
import { withRemarks } from "../../principals/remarks.ts";
import { ownerExchange, stillStands, type OwnerExchange } from "../exchange.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { MAY_TELL_NOTES, NEEDS_MATTER } from "./words.ts";

/**
 * `may_tell` (docs/design/2026-12-23-who-may-be-told.md): the owner says in their own chat that a friend may be told something from now on,
 * or takes that back, and the Agent keeps it (memory/permits.ts).
 *
 * - Who: `allow` acts on what the owner TYPED there since the Agent's last reply and on nothing else (exchange.ts `ownerExchange`): never a
 *   quoted line, what is in a file, or the Agent's own words. A half that was missing may come after a question of the Agent's — which 小林,
 *   or which matter — and only then does the exchange before it count, for the other half (`linesOf`).
 * - Whom: one of the owner's friends, by the errands' own reading of the names typed (errands/resolve.ts). Two who answer to one name are
 *   never chosen between here: `ambiguous`, with their handles, until the owner types one or taps the option that names one.
 * - Whether: the decision model is asked about those lines, that friend and that matter (did they agree, and only for this once?). No is `unsure`, no answer is
 *   `unchecked`, and neither keeps anything.
 * - What is kept: this friend, this matter, and the lines the question was asked about, exactly. Which notes that reaches is asked
 *   afterwards (memory/coverage.ts).
 * - `stop` asks nobody and needs less: it can only make the Agent say less.
 *
 * Nothing here logs a name, a word or the matter.
 */

export interface MayTellDeps extends Omit<SortDeps, "ownerId"> {
  /** After a permission was kept: which of the owner's notes it reaches is still to be asked. */
  wrote?: (ownerId: string) => void;
}

export interface MayTellScope {
  runId: string;
  ownerId: string;
  conversationId: string;
}

/** The longest words kept (characters). Longer, the owner is asked to say it in a sentence: a page of theirs says more than this one thing. */
export const WORDS_MAX = 400;

type OwnLine = OwnerExchange["own"][number];

/** The owner's friends as the errands read them, each with the name the owner gave them (the memory page names them so too). */
export async function friendsOf(q: Queryable, ownerId: string): Promise<Row[]> {
  return withRemarks(q, ownerId, await friendRows(q, ownerId));
}

/** The friends who go by `person`: a name of theirs or the name the owner gave them (written whole, with its signs, one friend's alone), or a handle with or without its `@`. */
function calledBy(person: string, rows: readonly Row[]): Set<string> {
  const typed = foldKey(person.trim());
  const name = nameKey(person.trim());
  if (name === null) return new Set();
  const alike = rows.filter((r) => [keysOf(r).name, keysOf(r).remark].includes(name));
  const whole = wholeOf(alike, name, [...typed]);
  const handles = rows.filter((r) => [keysOf(r).handle, keysOf(r).handle.slice(1)].includes(typed));
  return new Set([...(whole ? [whole] : alike), ...handles].map((r) => r.id));
}

/** A key every use of which stands inside a longer name of somebody else: 「小林子」 may be 小林子, or 小林 and the next word. */
const within = (k: KeyRead, keys: readonly KeyRead[]): KeyRead[] =>
  keys.filter((o) => o !== k && o.occ[0]!.len > k.occ[0]!.len && k.occ.every((x) => o.occ.some((y) => y.at <= x.at && x.at + x.len <= y.at + y.len)));

/** The friends the owner named in `lines` by what the model calls `person`, and the name as they typed it; null: nobody by that name. */
function named(person: string, lines: readonly OwnLine[], rows: readonly Row[]): { ids: Set<string>; typed: string } | null {
  const by = calledBy(person, rows);
  const keys = judged(read(lines.map((l) => l.text), rows));
  // (The model may write a friend's handle where the owner typed their name: what the owner typed is what counts.)
  const want = nameKey(person.trim());
  const exact = keys.filter((k) => k.key === want || k.key === `@${foldKey(person.trim())}`);
  const mine = exact.length > 0 ? exact : keys.filter((k) => k.ids.some((id) => by.has(id)));
  if (mine.length === 0) return null;
  return { ids: new Set(mine.flatMap((k) => [k, ...within(k, keys)]).flatMap((k) => k.ids)), typed: mine[0]!.who };
}

/** Whether the owner's line `text` is nothing but names of their friends: an answer to 「哪个小林？」. */
const justNames = (text: string, rows: readonly Row[]): boolean => {
  const r = read(text, rows);
  return r.keys.length > 0 && onlyNames(r);
};

/** Of the friends `ids`, the one that an answer to 「哪个小林？」 singles out — typed alone, or the option tapped — or null. */
function singledOut(ids: ReadonlySet<string>, answers: readonly OwnLine[], rows: readonly Row[]): string | null {
  const one = new Set(answers.flatMap((l) => read(l.text, rows).keys.map((k) => k.ids.filter((id) => ids.has(id)))).flatMap((of) => (of.length === 1 ? of : [])));
  return one.size === 1 ? [...one][0]! : null;
}

/**
 * The owner's lines a permission is read from, whole, and kept in: those typed since the Agent's last reply, when they name both the friend
 * and the matter. When they hold one half only, because the Agent had asked for it, the lines before it count too, from the one that holds
 * the other half on: a permission complete in an earlier line was answered then, and may have been taken back on the memory page since.
 * Null: they do not say it.
 */
function linesOf(own: readonly OwnLine[], person: string, matter: string, rows: readonly Row[]): OwnLine[] | null {
  const typed = own.filter((l) => !l.tapped);
  const fresh = typed.filter((l) => l.fresh);
  const before = typed.filter((l) => !l.fresh);
  const tapped = own.some((l) => l.tapped && l.fresh);
  const holds = (lines: readonly OwnLine[]): boolean => lines.some((l) => foldKey(l.text).includes(foldKey(matter)));
  const names = (lines: readonly OwnLine[]): boolean => named(person, lines, rows) !== null;
  const both = () => typed.slice(Math.max(0, Math.min(...[holds, names].map((half) => typed.findLastIndex((l) => half([l]))))));
  if (holds(fresh)) return names(fresh) ? fresh : names(before) && !holds(before) ? both() : null;
  const answered = fresh.length === 0 ? tapped : fresh.every((l) => justNames(l.text, rows));
  return answered && holds(before) && names(typed) ? both() : null;
}

/** How many of the owner's latest lines a friend's name is looked for in: what the exchange is read from (exchange.ts), about. */
const NAMED_IN_LATEST = 5;

/** What `friendNamedSql` reads: what each friend goes by, and the owner's latest lines. */
export interface FriendsRead {
  names: Array<Array<string | null>>;
  said: Array<string | null>;
}

/**
 * SQL: what owner `$1`'s friends go by — their name, the name `$1` gave them, their `@handle` — and what `$1` wrote last in conversation
 * `$2`, up to message `$3`, for `friendNamed`. A column of the statement that reads the owner's name anyway (port-impl.ts), with the
 * parameters of principals/remarks.ts `remarksSaidSql` and, like it, only where the names they give are there.
 */
export const friendNamedSql = (): string => `jsonb_build_object(
       'names', (select coalesce(jsonb_agg(jsonb_build_array(np.display_name, nr.remark, '@' || np.handle::text)), '[]'::jsonb) from friendships nf
         join principals np on np.id = case when nf.a_id = $1 then nf.b_id else nf.a_id end and np.kind = 'human'
         left join contact_remarks nr on nr.owner_id = $1 and nr.target_id = np.id
        where nf.a_id = $1 or nf.b_id = $1),
       'said', (select coalesce(jsonb_agg(l.words), '[]'::jsonb) from (select sm.body ->> 'text' as words from messages sm
                where sm.conversation_id = $2::uuid and sm.sender_id = $1 and sm.kind in ('text', 'file') and sm.seq <= $3::bigint
                order by sm.seq desc limit ${NAMED_IN_LATEST}) l))`;

/**
 * Whether the owner named one of their friends in what they wrote last: whether the reply is offered the tool. Wider than the reading
 * above, which decides: 「小林」 inside a longer word offers a tool that then says `not_named`.
 */
export function friendNamed({ names, said }: FriendsRead): boolean {
  const alike = (s: string): string => s.normalize("NFKC").toLowerCase();
  const told = said.flatMap((s) => (s ? [alike(s)] : []));
  return names.flat().some((name) => {
    const called = alike(name?.trim() ?? "");
    return called !== "" && told.some((s) => namedIn(s, called));
  });
}

const answer = (state: keyof typeof MAY_TELL_NOTES, facts: object = {}): ToolOutcome => ({ output: { state, ...facts, note: MAY_TELL_NOTES[state] } });
const personFact = (r: Row) => ({ name: r.name, ...(r.remark ? { remark: r.remark } : {}), handle: `@${r.handle}` });
const ambiguous = (rows: readonly Row[]): ToolOutcome => answer("ambiguous", { handles: rows.map(personFact) });

/** One call of `may_tell` for `scope`'s reply, in the owner's own chat. */
export async function mayTellTool(deps: MayTellDeps, scope: MayTellScope, input: unknown, signal: AbortSignal): Promise<ToolOutcome> {
  if (typeof input !== "object" || input === null) return { output: { error: UNUSABLE } };
  const { do: act, person, matter: given } = input as Record<string, unknown>;
  if ((act !== "allow" && act !== "stop") || typeof person !== "string") return { output: { error: UNUSABLE } };
  const matter = typeof given === "string" ? given.trim() : "";
  const { db } = deps;
  const { ownerId } = scope;
  const call = await ownerExchange(db, scope.runId);
  // (Nothing of the owner's is being answered: there is nobody to take it from.)
  if (call === null) return answer("unsure");
  // (A site without a decision model: said before anything is asked back about whom or what.)
  if (act === "allow" && !judgeConfigured(deps)) return answer("unchecked");
  const rows = await friendsOf(db, ownerId);

  if (act === "stop") {
    const people = calledBy(person, rows);
    if (people.size === 0) return answer("not_named");
    const permits = (await listPermits(db, ownerId)).filter((p) => people.has(p.personId));
    const holders = rows.filter((r) => permits.some((p) => p.personId === r.id));
    if (holders.length === 0) return answer("none");
    if (holders.length > 1) return ambiguous(holders);
    const want = foldKey(matter);
    const exact = permits.filter((p) => p.matter === matter);
    const meant = permits.length === 1 || want === "" ? permits : exact.length > 0 ? exact : permits.filter((p) => foldKey(p.matter).includes(want) || want.includes(foldKey(p.matter)));
    if (meant.length !== 1) return answer("which", { person: personFact(holders[0]!), matters: permits.map((p) => p.matter) });
    // (Gone already is as good: what the owner asked for is so.)
    await db.tx((t) => endPermit(t, ownerId, meant[0]!.id));
    return { ...answer("stopped", { person: personFact(holders[0]!), taken_back: meant[0]!.matter }), changed: true };
  }

  const typed = call.own.filter((l) => !l.tapped);
  if (matter === "" || !typed.some((l) => foldKey(l.text).includes(foldKey(matter)))) return { output: { error: NEEDS_MATTER } };
  if (named(person, typed, rows) === null) return answer("not_named");
  const lines = linesOf(call.own, person, matter, rows);
  if (lines === null) return answer("unsure");
  const whom = named(person, lines, rows)!;
  const answers = call.own.filter((l) => l.fresh && (l.tapped || justNames(l.text, rows)));
  const only = whom.ids.size === 1 ? [...whom.ids][0]! : singledOut(whom.ids, answers, rows);
  if (only === null) return ambiguous(rows.filter((r) => whom.ids.has(r.id)));
  const friend = rows.find((r) => r.id === only)!;
  const words = lines.map((l) => l.text.trim()).join("\n");
  if (Array.from(words).length > WORDS_MAX) return answer("unsure");
  // What the owner called them; of two who go by that name, the handle says which.
  const called = whom.ids.size === 1 ? whom.typed : `${whom.typed}（@${friend.handle}）`;
  const asked = await askAllOutcome({ ...deps, ownerId }, JSON.stringify(saidState(lines.map((l) => l.text), called, matter)), SAID_QUESTIONS, "told", { closing: signal, json: true });
  const { answers: judged } = asked;
  if (judged === null || !SAID_QUESTIONS.every((q) => judged.has(q.key))) return answer("unchecked");
  if (!saidSo(judged)) return answer("unsure");
  const done = await db.tx(async (t) => {
    // (A line taken back while the question was asked says nothing any more.)
    if (!(await stillStands(t, scope.conversationId, call.seqs))) return "unsure" as const;
    // As of the last of the lines: 「别告诉别人」 in the bubble after it is about everybody else (memory/permits.ts `notKeptSinceSql`).
    return (await givePermit(t, ownerId, friend.id, { called, matter, words }, lines.at(-1)!.at)) ? ("kept" as const) : ("not_named" as const);
  });
  if (done !== "kept") return answer(done);
  deps.wrote?.(ownerId);
  return { ...answer("kept", { person: personFact(friend), matter }), changed: true };
}
