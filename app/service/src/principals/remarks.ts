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
// 备注名 read as the real name (`saidOutward`, `outwardTexts`): an errand's instructions, its opening's history and tool, the notes its card
// lists (errands/loaders.ts, store.ts, agents/tools/own-words.ts), and what a told reply tells from the owner's own conversation
// (agents/tools/elsewhere.ts `toldHits`).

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

/**
 * Slice 2, SQL: an owner's instruction text (`text`: a SQL expression) as an errand's runs are given it — every 备注名 of the errand's
 * owner that occurs in it, read as the real name of whom it means (`e`: an `errands` alias). The words are the owner's private names:
 * left as typed, an opening says the recipient's to them (seen on the acceptance site, 2026-12-10), or a third person's to the recipient.
 * A run that talks to someone else never holds one, so it cannot say one; the owner's own message is untouched. The longest first (one
 * 备注名 inside another); a 备注名 two are called by is the recipient's when it is theirs, and otherwise left as typed (whom it means is
 * not known here: the owner's word, not a wrong name). With none in it, `text`.
 */
export const saidOutward = (e: string, text: string): string => saidOutwardBy(`${e}.owner_id`, `${e}.target_id`, text);

/**
 * `saidOutward` by its parts (SQL expressions): the 备注名 of `owner` in `text`, the one two are called by read as `recipient`'s when it
 * is theirs (null: none preferred — such a one is left as typed).
 */
export const saidOutwardBy = (owner: string, recipient: string, text: string): string =>
  `(select coalesce((with recursive r as (
                       select g.remark, g.name, row_number() over (order by char_length(g.remark) desc, g.remark collate "C") as n
                         from (select cr.remark, (array_agg(rp.display_name order by (cr.target_id = ${recipient}) desc))[1] as name
                                 from contact_remarks cr join principals rp on rp.id = cr.target_id
                                where cr.owner_id = ${owner} and position(cr.remark in s.t) > 0
                                group by cr.remark
                               having count(*) = 1 or bool_or(cr.target_id = ${recipient})) g),
                     f(n, t) as (select 0::bigint, s.t union all select r.n, replace(f.t, r.remark, r.name) from f join r on r.n = f.n + 1)
                     select f.t from f order by f.n desc limit 1), s.t)
      from (select ${text} as t) s)`;

/**
 * `texts` as a run that talks to someone else is given them (`saidOutwardBy`), in order, for a text read in TypeScript before it is shown:
 * each 备注名 of `ownerId`'s read as the real name — where two are called so, the recipient's of the errand `errandId` names (or of the
 * errand run `runId` serves), else left as typed (`null`: no errand). One statement; none for no text.
 */
export async function outwardTexts(q: Queryable, ownerId: string, of: { errandId: string } | { runId: string } | null, texts: readonly string[]): Promise<string[]> {
  if (texts.length === 0) return [];
  // (Always `$2`, a null for no errand: a parameter the statement does not name has no type Postgres can tell.)
  const recipient =
    of === null
      ? "$2::uuid"
      : "errandId" in of
        ? "(select re.target_id from errands re where re.id = $2::uuid)"
        : "(select re.target_id from agent_runs rr join errands re on re.id = rr.errand_id where rr.id = $2::uuid)";
  const { rows } = await q.query<{ t: string | null }>(
    `select ${saidOutwardBy("$1::uuid", recipient, "x.t")} as t from unnest($3::text[]) with ordinality as x (t, n) order by x.n`,
    [ownerId, of === null ? null : "errandId" in of ? of.errandId : of.runId, [...texts]],
  );
  return texts.map((t, i) => rows[i]?.t ?? t);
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
