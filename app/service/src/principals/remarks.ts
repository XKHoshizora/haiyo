import { namedIn, plainName } from "../../../shared/plain-name.mjs";
import type { Config } from "../config.ts";
import { tableThere, type Queryable, type Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { didOpen } from "../words/lock.ts";
import { agentSeenSql, handleOf } from "./store.ts";

// 备注名 (docs/design/2026-12-09-remark-names.md; migration 123, `contact_remarks`): a private name a person gives someone else — another
// person, or another person's Agent — shown to that person alone wherever the other's name is shown to them. Every read that names a
// principal to a viewer adds ONE optional field, `remark`, the viewer's own for that principal (absent: none), beside `displayName`, which
// stays the principal's own name: so a client shows `remark ?? displayName` and still has the real one, and nobody else's answer carries
// it. Slice 2: in the owner's OWN conversation with their Agent it is also a name the errand's recipient is read by, a name a search's `from` matches, and a short passage of the reply (`remarksGiven`); no other run is given it. Its text is never
// logged.

/**
 * Whether `contact_remarks` is there: the database is asked as the app starts (app.ts), and not again before every reading. On a schema
 * before 123 (the older migrations' tests run this code on one) every principal is read as before: nobody has a remark.
 */
export const remarksThere = (q: Queryable): Promise<boolean> => tableThere(q, "contact_remarks");

/**
 * Slice 2: the 备注名 `ownerId` gave each of `ids` (or everybody), by id (those with none are absent) — for what `ownerId`'s own conversation with their
 * Agent reads (errands/ask.ts candidates, the reply's passage). Empty before migration 123. One that did not open is nobody's name: it is
 * left out, and whom it was given to goes by their own.
 */
export async function remarksGiven(q: Queryable, ownerId: string, ids: readonly string[] | "all"): Promise<Map<string, string>> {
  if (ids.length === 0 || !(await remarksThere(q))) return new Map();
  const { rows } = await q.query<{ target_id: string; remark: string }>(
    `select target_id, remark from contact_remarks where owner_id = $1${ids === "all" ? "" : " and target_id = any($2::uuid[])"}`,
    ids === "all" ? [ownerId] : [ownerId, ids],
  );
  return new Map(rows.filter((r) => didOpen(r.remark)).map((r) => [r.target_id, r.remark]));
}

/** `rows` (`id`: a principal's) as `ownerId` calls them: each with the name `ownerId` gave them, where one was given (`remarksGiven`). */
export async function withRemarks<T extends { id: string }>(q: Queryable, ownerId: string, rows: readonly T[]): Promise<Array<T & { remark?: string }>> {
  const remarks = await remarksGiven(q, ownerId, rows.map((r) => r.id));
  return rows.map((r) => (remarks.has(r.id) ? { ...r, remark: remarks.get(r.id)! } : r));
}

/**
 * Slice 2: the handle (as everyone is shown it) of the ONE principal `ownerId` calls `remark`, exactly as typed — null when nobody or
 * more than one is called so. For a search's `from` in `ownerId`'s own conversation with their Agent (agents/tools/search.ts).
 */
export async function handleByRemark(q: Queryable, ownerId: string, remark: string): Promise<string | null> {
  if (!(await remarksThere(q))) return null;
  const { rows } = await q.query<{ handle: string; remark: string }>(
    `select ${handleOf("p")} as handle, cr.remark from contact_remarks cr join principals p on p.id = cr.target_id where cr.owner_id = $1`,
    [ownerId],
  );
  const called = rows.filter((r) => r.remark === remark);
  return called.length === 1 ? called[0]!.handle : null;
}

/** How many of the owner's latest text messages `remarksSaid` reads (about what a reply's context holds of them). */
const SAID_IN_LATEST = 20;

/** Whom a name the owner gave means: by the real name and the handle as everyone is shown it. */
export interface Remarked {
  remark: string;
  name: string;
  handle: string;
}
/** What `remarksSaidSql` reads: every name the owner gave, and their latest texts. */
export interface RemarksRead {
  names: Remarked[];
  said: Array<string | null>;
}

/**
 * Slice 2, SQL: the names owner `$1` gave people and Agents, and what `$1` wrote lately in conversation `$2` (their own conversation with
 * their Agent), up to message `$3`, for `remarksSaid`. A COLUMN of the statement that already reads the owner's name (agents/port-impl.ts
 * `begin`): an ordinary reply makes no statement more for it (tests/errands-b-quiet.test.ts). Names a table of migration 123: only where
 * `remarksThere` was true (the port's `remarksOn`, asked once when the app is ready).
 */
export const remarksSaidSql = (): string => `jsonb_build_object(
       'names', (select coalesce(jsonb_agg(jsonb_build_object('remark', cr.remark, 'name', rp.display_name, 'handle', ${handleOf("rp")}) order by rp.id), '[]'::jsonb)
                   from contact_remarks cr join principals rp on rp.id = cr.target_id where cr.owner_id = $1),
       'said', (select coalesce(jsonb_agg(l.words), '[]'::jsonb) from (select sm.body ->> 'text' as words from messages sm
                 where sm.conversation_id = $2::uuid and sm.sender_id = $1 and sm.kind = 'text' and sm.seq <= $3::bigint
                 order by sm.seq desc limit ${SAID_IN_LATEST}) l))`;

/**
 * Of the names the owner gave, those that occur in what they wrote lately. Only those: a reply is told whom a word of its owner's means,
 * never the owner's whole list. Ordered by the 备注名 (bytes: the same on every machine).
 */
export const remarksSaid = ({ names, said }: RemarksRead): Remarked[] =>
  names.filter((n) => didOpen(n.remark) && said.some((s) => typeof s === "string" && namedIn(s, n.remark))).sort((a, b) => Buffer.compare(Buffer.from(a.remark), Buffer.from(b.remark)));

export interface OutwardWords {
  text: string | null;
  /** Every name the owner gave; `its`: it is the recipient's. Theirs stand first. */
  names: Array<{ remark: string; name: string; its: boolean }> | null;
}

/** SQL: an instruction's words, with the names its owner gave people, in the same snapshot as the text, for `saidOutward`. */
export const outwardSql = (e: string, text: string): string =>
  `(select jsonb_build_object('text', s.t, 'names', (
       select jsonb_agg(jsonb_build_object('remark', cr.remark, 'name', rp.display_name, 'its', cr.target_id = ${e}.target_id) order by (cr.target_id = ${e}.target_id) desc)
         from contact_remarks cr join principals rp on rp.id = cr.target_id where cr.owner_id = ${e}.owner_id))
      from (select ${text} as t) s)`;

const words = new Intl.Segmenter("zh", { granularity: "word" });

/** The owner's aliases present in this instruction, as given or without the signs in them, the longest first, each with the name it stands for. A shared alias belongs to the
 * recipient if possible, then to the one whose alias is just that. Otherwise (null) the whole span is kept intact, including any shorter alias inside. */
function aliasesIn(text: string, names: NonNullable<OutwardWords["names"]>): Array<{ remark: string; name: string | null }> {
  const present = names
    .filter((n) => didOpen(n.remark))
    .flatMap((n) => [...new Set([n.remark, plainName(n.remark)])].map((remark) => ({ ...n, remark, whole: remark === n.remark })))
    .filter((n) => text.includes(n.remark));
  return [...new Set(present.map((n) => n.remark))]
    .sort((a, b) => b.length - a.length)
    .map((remark) => {
      const of = present.filter((n) => n.remark === remark);
      const whole = of.filter((n) => n.whole);
      const [first, ...others] = of[0]!.its || whole.length === 0 ? of : whole;
      return { remark, name: others.length === 0 || first!.its ? first!.name : null };
    });
}

/** Match whole words on the original instruction only. A display name may itself contain another private alias. */
export function saidOutward({ text, names }: OutwardWords): string {
  const matches = text && names ? aliasesIn(text, names) : [];
  if (!text || matches.length === 0) return text ?? "";
  const segments = [...words.segment(text)];
  const boundaries = new Set(segments.map((s) => s.index));
  boundaries.add(text.length);
  let result = "";
  let next = 0;
  for (const { index, segment } of segments) {
    if (index < next) continue;
    for (const { remark, name } of matches) {
      if (!text.startsWith(remark, index)) continue;
      // A doubled form of address that is one word names the person once.
      const end = index + (segment === remark + remark ? segment.length : remark.length);
      if (!boundaries.has(end)) continue;
      result += text.slice(next, index) + (name ?? text.slice(index, end));
      next = end;
      break;
    }
  }
  return result + text.slice(next);
}

/** SQL: the 备注名 `viewer` (a SQL expression: an id with its cast) gave principal `p` (a `principals` alias), or null. */
export const remarkSql = (p: string, viewer: string): string =>
  `(select cr.remark from contact_remarks cr where cr.owner_id = ${viewer} and cr.target_id = ${p}.id)`;

/**
 * SQL: `, <remarkSql> as remark` for a select list when the table is there (`remarksThere`); "" when it is not — the very statement it was
 * before 123.
 */
export const remarkColumn = (there: boolean, p: string, viewer: string): string => (there ? `, ${remarkSql(p, viewer)} as remark` : "");

/** A row's `remark` as the wire carries it: `{ remark }` when the viewer gave one, else nothing at all. */
export const remarkOf = (r: { remark?: string | null }): { remark?: string } => (typeof r.remark === "string" ? { remark: r.remark } : {});

/**
 * Sets (a string) or removes (null) `ownerId`'s 备注名 for `targetId`, in the caller's transaction. Whether anything changed: the same
 * name again, or removing none, changes nothing (no push follows).
 *
 * Only for a target the owner can open the card of (as whose picture they may load by id: principals/store.ts `findAvatarSubject`) — any
 * person, and an Agent they see (`agentSeenSql`: theirs, sharing a conversation with them now, blocked by them, or discoverable to them);
 * any other id, an Agent they do not see included, is answered 404 as an id that is no principal. Never themselves nor one of their own
 * Agents (400: an Agent of theirs has the name they gave it). Removing asks nothing of the target: it touches only the owner's own row, and
 * it answers alike for any id (a remark kept for an Agent no longer seen can still be removed).
 *
 * A refusal of the database (the target deleted meanwhile, a check) is answered as such, never thrown as it came: its detail would carry
 * the row, the remark's text with it, into the log.
 */
export async function setRemark(t: Tx, ownerId: string, targetId: string, remark: string | null, config: Pick<Config, "social">): Promise<boolean> {
  if (remark === null) {
    const removed = await t.query("delete from contact_remarks where owner_id = $1 and target_id = $2", [ownerId, targetId]);
    return (removed.rowCount ?? 0) > 0;
  }
  const { rows } = await t.query<{ kind: "human" | "agent"; owner_id: string | null; seen: boolean; remark: string | null }>(
    `select p.kind, p.owner_id, (p.kind = 'human' or ${agentSeenSql("p", "$2::uuid", config)}) as seen${remarkColumn(true, "p", "$2::uuid")}
       from principals p where p.id = $1`,
    [targetId, ownerId],
  );
  const target = rows[0];
  if (!target || !target.seen) throw new AppError(404, "not_found");
  if (targetId === ownerId || target.owner_id === ownerId) throw new AppError(400, "invalid_request");
  if (target.remark === remark) return false;
  try {
    await t.query(
      `insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)
       on conflict (owner_id, target_id) do update set remark = excluded.remark, updated_at = now()`,
      [ownerId, targetId, remark],
    );
    return true;
  } catch (err) {
    // An integrity refusal (class 23) is the only one whose detail carries the row: foreign_key_violation, the target gone meanwhile;
    // any other, what the route's rule let through and the table did not. Any other failure (a timeout: busy) goes on as it came.
    const code = (err as { code?: string }).code;
    if (code === "23503") throw new AppError(404, "not_found");
    if (typeof code === "string" && code.startsWith("23")) throw new AppError(400, "invalid_request");
    throw err;
  }
}
