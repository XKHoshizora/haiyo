import type { Queryable } from "../db.ts";
import { personRow, type Row, type RowKeys } from "./resolve.ts";

/**
 * The owner’s current friends are candidates for a person errand. Read them
 * (a friendship row) as candidate rows of the reading (resolve.ts `personRow`), each with the keys an ask-back stored for it (`stored`,
 * R-f) when it is in that mapping. The caller reads them only with cross-owner errands on. One statement. P2 fix round 1, C (review 9): a
 * block either way is no part of the candidate rule — a blocked current friend is a candidate, and `askPerson`'s `personReach` answers
 * `unreachable` for it as for every lost way (ask.ts `friendNowSql`).
 */
export async function friendRows(q: Queryable, ownerId: string, stored?: ReadonlyMap<string, RowKeys>): Promise<Row[]> {
  const { rows } = await q.query<{ id: string; name: string; handle: string }>(
    `select p.id, p.display_name as name, p.handle::text as handle
       from friendships f join principals p on p.id = case when f.a_id = $1 then f.b_id else f.a_id end
      where (f.a_id = $1 or f.b_id = $1) and p.kind = 'human'
      order by p.id`,
    [ownerId],
  );
  return rows.map((r) => {
    const keys = stored?.get(r.id);
    return personRow({ id: r.id, name: r.name, handle: r.handle, ...(keys ? { stored: keys } : {}) });
  });
}