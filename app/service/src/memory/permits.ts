import type { Queryable, Tx } from "../db.ts";
import { exactTs, lockRoom } from "./write.ts";

/**
 * Who may be told what (docs/design/2026-12-23-who-may-be-told.md; migration 174): what the owner said about telling one of their friends
 * something, kept with that person. A note in the vault that everything in it falls under is given to the owner's Agent in a one-to-one
 * talk with that person, and nowhere else. Of two things the owner said the later one counts.
 *
 * `coveredSql` is the one place that says which notes those are. Everything else — the reply, the check before an errand's answer is posted,
 * the guards on what goes out, the memory page — asks it, about the person on the other side as the rows name them.
 *
 * The words of a permission are read by the owner's own chat (its tool) and by the memory page, and are what the judgement model is asked
 * about (coverage.ts). Nobody else reads them. Every write here takes the owner's room (`lockRoom`), as every write of a note does.
 */

/** SQL: permission `p` counts now: its owner and its person are friends, and were when it was given. Friends again later, it stays ended. */
export const permitStandsSql = (p: string): string =>
  `exists (select 1 from friendships pf where pf.a_id = least(${p}.owner_id, ${p}.person_id) and pf.b_id = greatest(${p}.owner_id, ${p}.person_id) and pf.since < ${p}.created_at)`;

/**
 * SQL: the owner has not said since permission `p` was given that note `n` (`owner_notes`) is not for others. Both said in one message
 * (「小林问就告诉她，别人别说」), the permission stands: it names somebody, and the rest is about everybody else.
 */
export const notKeptSinceSql = (p: string, n: string): string => `${p}.created_at >= coalesce(${n}.kept_at, '-infinity'::timestamptz)`;

/**
 * SQL: note `n` (an alias of `owner_notes`) may be told to person `to` (an SQL expression, a uuid; null: nobody): one permission of its
 * owner's for them that stands reaches it as it is written now. True also of a note outside the vault that was judged while inside: there it
 * says nothing, for everyone may be told that one.
 */
export const coveredSql = (n: string, to: string): string =>
  `exists (select 1 from tell_permits tp join permit_notes pn on pn.permit_id = tp.id
            where tp.owner_id = ${n}.owner_id and tp.person_id = ${to} and pn.note_id = ${n}.id and pn.note_version = ${n}.updated_at and pn.covers
              and ${notKeptSinceSql("tp", n)} and ${permitStandsSql("tp")})`;

/** SQL: the ids of the notes in the vault of `owner` that may be told to `to`, as a JSON array: one column for whoever reads the notes anyway. */
export const coveredIdsSql = (owner: string, to: string): string =>
  `(select coalesce(json_agg(cn.id), '[]'::json) from owner_notes cn where cn.owner_id = ${owner} and cn.vault and ${coveredSql("cn", to)})`;

export interface Permit {
  id: string;
  personId: string;
  /** What the owner typed, a piece of it exactly. */
  words: string;
  createdAt: Date;
}

/** The owner's permissions that count now, the newest first; those for one person only with `personId`. */
export async function listPermits(q: Queryable, ownerId: string, personId?: string): Promise<Permit[]> {
  const { rows } = await q.query<{ id: string; person_id: string; words: string; created_at: Date }>(
    `select tp.id, tp.person_id, tp.words, tp.created_at from tell_permits tp
      where tp.owner_id = $1 and ($2::uuid is null or tp.person_id = $2) and ${permitStandsSql("tp")}
      order by tp.created_at desc, tp.id`,
    [ownerId, personId ?? null],
  );
  return rows.map((r) => ({ id: r.id, personId: r.person_id, words: r.words, createdAt: r.created_at }));
}

/**
 * The owner said at `saidAt` that `personId` may be told what `words` say. The same words for the same person again are the same permission,
 * given anew: what was judged of it still holds. Returns whether it stands: false when the two are no friends (any more), and nothing is
 * written.
 */
export async function givePermit(t: Tx, ownerId: string, personId: string, words: string, saidAt: Date): Promise<boolean> {
  await lockRoom(t, { kind: "owner", ownerId });
  const { rows } = await t.query<{ stands: boolean }>(`select ${permitStandsSql("tp")} as stands from (select $1::uuid as owner_id, $2::uuid as person_id, $3::timestamptz as created_at) tp`, [ownerId, personId, saidAt]);
  if (!rows[0]!.stands) return false;
  const again = await t.query("update tell_permits set created_at = greatest(created_at, $4) where owner_id = $1 and person_id = $2 and words = $3", [ownerId, personId, words, saidAt]);
  if (again.rowCount === 0) await t.query("insert into tell_permits (owner_id, person_id, words, created_at) values ($1, $2, $3, $4)", [ownerId, personId, words, saidAt]);
  return true;
}

/** Ends one permission of the owner's; false when they have none such. */
export async function endPermit(t: Tx, ownerId: string, id: string): Promise<boolean> {
  await lockRoom(t, { kind: "owner", ownerId });
  const { rowCount } = await t.query("delete from tell_permits where id = $1 and owner_id = $2", [id, ownerId]);
  return rowCount === 1;
}

/** Whom each of the owner's notes in the vault may be told to: the people's ids by the note's. A note nobody may be told of is not there. */
export async function toldOf(q: Queryable, ownerId: string): Promise<Map<string, string[]>> {
  const { rows } = await q.query<{ id: string; people: string[] }>(
    `select n.id, array_agg(p.person_id order by p.person_id)::text[] as people
       from (select distinct person_id from tell_permits where owner_id = $1) p join owner_notes n on n.owner_id = $1 and n.vault and ${coveredSql("n", "p.person_id")}
      group by n.id`,
    [ownerId],
  );
  return new Map(rows.map((r) => [r.id, r.people]));
}

/** SQL: permission `p` is still to be asked about note `n`: a note of its owner's in the vault, not kept from others since, with no answer at its version. */
export const UNASKED = (p: string, n: string): string =>
  `(${n}.owner_id = ${p}.owner_id and ${n}.vault and ${notKeptSinceSql(p, n)}
    and not exists (select 1 from permit_notes pn where pn.permit_id = ${p}.id and pn.note_id = ${n}.id and pn.note_version = ${n}.updated_at))`;

export interface Unasked {
  permitId: string;
  words: string;
  noteId: string;
  version: string;
}

/** The owner's permissions that stand, each with the notes it is still to be asked about (`UNASKED`), the newest first. Nearly always nothing. */
export async function unaskedOf(q: Queryable, ownerId: string): Promise<Unasked[]> {
  const { rows } = await q.query<{ permit_id: string; words: string; note_id: string; version: string }>(
    `select tp.id as permit_id, tp.words, n.id as note_id, ${exactTs("n.updated_at")} as version
       from tell_permits tp join owner_notes n on ${UNASKED("tp", "n")}
      where tp.owner_id = $1 and ${permitStandsSql("tp")}
      order by tp.created_at desc, tp.id, n.created_at desc, n.id`,
    [ownerId],
  );
  return rows.map((r) => ({ permitId: r.permit_id, words: r.words, noteId: r.note_id, version: r.version }));
}

/**
 * What the judgement said of notes under one permission, written for the versions that were judged: one that was written again or deleted
 * meanwhile takes no answer, nor does a permission that has ended. A late answer about an older version never replaces a newer one's.
 */
export async function writeCoverage(t: Tx, ownerId: string, permitId: string, judged: ReadonlyArray<{ noteId: string; version: string; covers: boolean }>): Promise<void> {
  await lockRoom(t, { kind: "owner", ownerId });
  await t.query(
    `insert into permit_notes (permit_id, note_id, note_version, covers)
     select tp.id, n.id, n.updated_at, j.covers
       from unnest($3::uuid[], $4::timestamptz[], $5::boolean[]) as j (note_id, version, covers)
       join owner_notes n on n.id = j.note_id and n.owner_id = $1 and n.updated_at = j.version
       join tell_permits tp on tp.id = $2 and tp.owner_id = $1
     on conflict (permit_id, note_id) do update set note_version = excluded.note_version, covers = excluded.covers`,
    [ownerId, permitId, judged.map((j) => j.noteId), judged.map((j) => j.version), judged.map((j) => j.covers)],
  );
}
