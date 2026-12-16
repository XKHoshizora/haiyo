import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { agentSeenSql, handleOf } from "./store.ts";

// 备注名 (docs/design/2026-12-09-remark-names.md; migration 123, `contact_remarks`): a private name a person gives someone else — another
// person, or another person's Agent — shown to that person alone wherever the other's name is shown to them. Every read that names a
// principal to a viewer adds ONE optional field, `remark`, the viewer's own for that principal (absent: none), beside `displayName`, which
// stays the principal's own name: so a client shows `remark ?? displayName` and still has the real one, and nobody else's answer carries
// it. Slice 2: in the owner's OWN conversation with their Agent it is also a name the errand's recipient is read by, a name a search's `from` matches, and a short passage of the reply (`remarksGiven`); no other run is given it. Its text is never
// logged. A run that talks to someone else is given the owner's words — and the Agent's replies to them, which may repeat one — with each
// 备注名 read as the real name (`outwardTexts`, by `replaceRemarks`): see there for where.

/**
 * Whether `contact_remarks` is there: asked first, in the caller's snapshot, as one cheap statement — a statement that names a missing table
 * fails and would abort the caller's transaction (images/records.ts `recentPictures` does the same). A schema before 123 (its Down taken
 * while this code runs; the older migrations' tests run this code on one) then reads every principal as before: nobody has a remark.
 */
export async function remarksThere(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ there: boolean }>("select to_regclass('contact_remarks') is not null as there");
  return rows[0]?.there === true;
}

/**
 * Slice 2: the 备注名 `ownerId` gave each of `ids`, by id (those with none are absent) — for what `ownerId`'s own conversation with their
 * Agent reads (errands/ask.ts candidates, the reply's passage). Empty before migration 123.
 */
export async function remarksGiven(q: Queryable, ownerId: string, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0 || !(await remarksThere(q))) return new Map();
  const { rows } = await q.query<{ target_id: string; remark: string }>(
    "select target_id, remark from contact_remarks where owner_id = $1 and target_id = any($2::uuid[])",
    [ownerId, ids],
  );
  return new Map(rows.map((r) => [r.target_id, r.remark]));
}

/**
 * Slice 2: the handle (as everyone is shown it) of the ONE principal `ownerId` calls `remark`, exactly as typed — null when nobody or
 * more than one is called so. For a search's `from` in `ownerId`'s own conversation with their Agent (agents/tools/search.ts).
 */
export async function handleByRemark(q: Queryable, ownerId: string, remark: string): Promise<string | null> {
  if (!(await remarksThere(q))) return null;
  const { rows } = await q.query<{ handle: string }>(
    `select ${handleOf("p")} as handle from contact_remarks cr join principals p on p.id = cr.target_id
      where cr.owner_id = $1 and cr.remark = $2 limit 2`,
    [ownerId, remark],
  );
  return rows.length === 1 ? rows[0]!.handle : null;
}

/** How many of the owner's latest text messages `remarksSaid` reads (about what a reply's context holds of them). */
const SAID_IN_LATEST = 20;

/**
 * Slice 2, SQL: a jsonb array — of the names owner `$1` gave people and Agents, those that occur in what `$1` wrote lately in conversation
 * `$2` (their own conversation with their Agent), up to message `$3` — each `{remark, name, handle}`: whom it means, by the real name and
 * the handle as everyone is shown it. Only the ones that occur: a reply is told whom a word of its owner's means, never the owner's whole
 * list. Ordered by the 备注名 (bytes: the same on every machine). A COLUMN of the statement that already reads the owner's name
 * (agents/port-impl.ts `begin`): an ordinary reply makes no statement more for it (tests/errands-b-quiet.test.ts). Names a table of
 * migration 123: only where `remarksThere` was true (the port's `remarksOn`, asked once when the app is ready).
 */
export const remarksSaidSql = (): string => `(select coalesce(jsonb_agg(jsonb_build_object('remark', cr.remark, 'name', rp.display_name, 'handle', ${handleOf("rp")}) order by cr.remark collate "C", rp.id), '[]'::jsonb)
       from contact_remarks cr join principals rp on rp.id = cr.target_id
      where cr.owner_id = $1
        and exists (select 1 from (select sm.body ->> 'text' as text from messages sm
                                    where sm.conversation_id = $2::uuid and sm.sender_id = $1 and sm.kind = 'text' and sm.seq <= $3::bigint
                                    order by sm.seq desc limit ${SAID_IN_LATEST}) said
                     where position(cr.remark in said.text) > 0))`;

/** A 备注名 and the real name it is read as (`replaceRemarks`). */
export interface RemarkName {
  remark: string;
  name: string;
}

/**
 * THE way a 备注名 becomes the real name in what a run that talks to someone else is given (shared by every caller: `outwardTexts`, and any
 * other lane's use — one rule, one place). ONE pass over the original text, left to right: at each place the longest 备注名 that starts there
 * (equal lengths: by the 备注名, so the same on every machine) is put in as its real name and the pass goes on AFTER it, so a name put in is
 * never read again (「小胖」→「小安」 and 「小安」→「张三」 make 「小胖去西安」 「小安去西安」, never 「小张三…」). A one-character 备注名 is never read
 * in free text: one character occurs inside other words far too often to mean the person (「安」 in 「西安」). Pure.
 */
export function replaceRemarks(text: string, names: readonly RemarkName[]): string {
  const order = names
    .filter((n) => Array.from(n.remark).length > 1)
    .sort((a, b) => b.remark.length - a.remark.length || (a.remark < b.remark ? -1 : a.remark > b.remark ? 1 : 0));
  if (order.length === 0 || text === "") return text;
  let out = "";
  for (let i = 0; i < text.length; ) {
    const hit = order.find((n) => text.startsWith(n.remark, i));
    if (hit === undefined) {
      out += text[i];
      i += 1;
    } else {
      out += hit.name;
      i += hit.remark.length;
    }
  }
  return out;
}

/** Whose recipient breaks a tie when two are called by one 备注名: an errand's, the errand an errand run serves, a given one, or nobody. */
export type OutwardFor = { errandId: string } | { runId: string } | { recipientId: string } | null;

/**
 * `texts` as a run that talks to someone else is given them, in order: every 备注名 of `ownerId`'s in them read as the real name of whom it
 * means (`replaceRemarks`). The words are the owner's private names: left as typed, an opening says the recipient's to them (seen on the
 * acceptance site, 2026-12-10), or a third person's to the recipient. A run that talks to someone else never holds one, so it cannot say one;
 * the owner's own message is untouched. A 备注名 two are called by is the recipient's when it is theirs (`of`: the errand's, the errand run
 * `runId` serves, `recipientId`), and otherwise left as typed (whom it means is not known: the owner's word, not a wrong name). Where: an
 * errand's instructions, its opening's history and tool, the notes its card lists, the answer an owner gives an interim (errands/store.ts,
 * loaders.ts, agents/tools/own-words.ts, agents/port-impl.ts), and what a told reply tells from the owner's own conversation
 * (agents/tools/elsewhere.ts `toldHits`). One statement — the 备注名 that occur, with their names — and none for no text.
 */
export async function outwardTexts(q: Queryable, ownerId: string, of: OutwardFor, texts: readonly string[]): Promise<string[]> {
  if (texts.every((t) => t === "")) return [...texts];
  // (Always `$2`, a null for no recipient: a parameter the statement does not name has no type Postgres can tell.)
  const recipient =
    of === null || "recipientId" in of
      ? "$2::uuid"
      : "errandId" in of
        ? "(select re.target_id from errands re where re.id = $2::uuid)"
        : "(select re.target_id from agent_runs rr join errands re on re.id = rr.errand_id where rr.id = $2::uuid)";
  const { rows } = await q.query<RemarkName>(
    `select g.remark, g.name
       from (select cr.remark, (array_agg(rp.display_name order by (cr.target_id = ${recipient}) desc nulls last, rp.id))[1] as name,
                    count(*) as called, coalesce(bool_or(cr.target_id = ${recipient}), false) as theirs
               from contact_remarks cr join principals rp on rp.id = cr.target_id
              where cr.owner_id = $1::uuid and char_length(cr.remark) > 1
                and exists (select 1 from unnest($3::text[]) as x (t) where position(cr.remark in x.t) > 0)
              group by cr.remark) g
      where g.called = 1 or g.theirs`,
    [ownerId, of === null ? null : "errandId" in of ? of.errandId : "runId" in of ? of.runId : of.recipientId, [...texts]],
  );
  return rows.length === 0 ? [...texts] : texts.map((t) => replaceRemarks(t, rows));
}

/**
 * The searches that find what `ownerId` wrote about someone by the name they are known by (agents/tools/own-words.ts): `term` itself, and
 * `term` with each real name in it written as the 备注名 the owner gave that one (`replaceRemarks` the other way round: one pass, longest
 * first; a name two of the owner's people share is left as it is). One statement; just `term` when nothing changes.
 */
export async function termsByRemark(q: Queryable, ownerId: string, term: string): Promise<string[]> {
  const { rows } = await q.query<{ remark: string; name: string }>(
    `select min(cr.remark) as remark, rp.display_name as name
       from contact_remarks cr join principals rp on rp.id = cr.target_id
      where cr.owner_id = $1::uuid and char_length(cr.remark) > 1 and char_length(rp.display_name) > 1 and position(rp.display_name in $2::text) > 0
      group by rp.display_name having count(distinct cr.target_id) = 1`,
    [ownerId, term],
  );
  const other = replaceRemarks(term, rows.map((r) => ({ remark: r.name, name: r.remark })));
  return other === term ? [term] : [term, other];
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
  const { rows } = await t.query<{ kind: "human" | "agent"; owner_id: string | null; seen: boolean }>(
    `select p.kind, p.owner_id, (p.kind = 'human' or ${agentSeenSql("p", "$2::uuid", config)}) as seen
       from principals p where p.id = $1`,
    [targetId, ownerId],
  );
  const target = rows[0];
  if (!target || !target.seen) throw new AppError(404, "not_found");
  if (targetId === ownerId || target.owner_id === ownerId) throw new AppError(400, "invalid_request");
  try {
    const written = await t.query(
      `insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, $3)
       on conflict (owner_id, target_id) do update set remark = excluded.remark, updated_at = now()
         where contact_remarks.remark is distinct from excluded.remark`,
      [ownerId, targetId, remark],
    );
    return (written.rowCount ?? 0) > 0;
  } catch (err) {
    // An integrity refusal (class 23) is the only one whose detail carries the row: foreign_key_violation, the target gone meanwhile;
    // any other, what the route's rule let through and the table did not. Any other failure (a timeout: busy) goes on as it came.
    const code = (err as { code?: string }).code;
    if (code === "23503") throw new AppError(404, "not_found");
    if (typeof code === "string" && code.startsWith("23")) throw new AppError(400, "invalid_request");
    throw err;
  }
}
