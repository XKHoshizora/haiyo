import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { handleOf } from "../principals/store.ts";
import { discoverableSql } from "../social/reach.ts";
import { blockedEitherWay } from "../social/relations.ts";
import type { AskedAgent } from "./askback.ts";
import { ownerMayErrand } from "./owners.ts";
import { type Folded, foldKey, KEY_MIN, keysOf, mentionsOf, occurrences, personRow, type Reading, type Row, type RowKeys } from "./resolve.ts";

/**
 * Errands (托办), lane A: an errand asked of a PERSON (user test 2026-12-04). Errands reach only Agents; when no Agent was read from the
 * owner's typed words but those words name one or more of the owner's current human friends (no block either way) — by display name or by
 * `@handle`, read by the resolver's own fold and occurrence rules (resolve.ts: the whole key, an untainted occurrence, a name key of at least
 * `KEY_MIN` folded code points) — the tool answers `person` in place of `not_named`: the Agent tells its owner that it cannot contact a
 * person yet, and what it can offer (one of that friend's Agents, or a draft for the owner to send). No judge, no model call; nothing is
 * logged here.
 */

/** The most handles of a named friend's Agents the answer lists. */
export const PERSON_HANDLES_MAX = 3;

/** A friend named in the typed words: who, and where their `@handle` begins in the fold (each untainted occurrence). */
export interface FriendNamed {
  id: string;
  handleAt: number[];
}

/**
 * The owner's current human friends (no block either way) whose display name or `@handle` occurs untainted in `folded` (the text the
 * resolver read), in the order of their first such occurrence. One statement.
 */
export async function friendsNamed(q: Queryable, ownerId: string, folded: Folded): Promise<FriendNamed[]> {
  const { rows } = await q.query<{ id: string; name: string; handle: string }>(
    `select p.id, p.display_name as name, p.handle::text as handle
       from friendships f join principals p on p.id = case when f.a_id = $1 then f.b_id else f.a_id end
      where (f.a_id = $1 or f.b_id = $1) and p.kind = 'human' and not ${blockedEitherWay("$1::uuid", "p.id")}
      order by p.id`,
    [ownerId],
  );
  const found: Array<FriendNamed & { first: number }> = [];
  for (const r of rows) {
    const name = foldKey(r.name);
    const byName = [...name].length >= KEY_MIN ? occurrences(folded, name).filter((o) => !o.tainted) : [];
    const byHandle = occurrences(folded, `@${r.handle.toLowerCase()}`).filter((o) => !o.tainted);
    if (byName.length === 0 && byHandle.length === 0) continue;
    found.push({ id: r.id, handleAt: byHandle.map((o) => o.at), first: Math.min(...[...byName, ...byHandle].map((o) => o.at)) });
  }
  return found.sort((p, o) => p.first - o.first || (p.id < o.id ? -1 : 1)).map(({ id, handleAt }) => ({ id, handleAt }));
}

/**
 * An errand to a person, P1 (once `BUILT.toPerson`; docs/design/2026-12-04-errand-to-person.md, R2-4): the owner's current human friends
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

/**
 * Under a veto (A5), whether every mention is accounted for by an owner's HANDLE key of a row of the circle or by a named friend's `@handle`,
 * with no Agent key read at all: the owner typed a friend's `@handle` (a person with no Agent in the circle), not an unknown account.
 */
export function vetoIsFriends(reading: Reading, friends: readonly FriendNamed[]): boolean {
  if (reading.keys.length > 0 || friends.length === 0) return false;
  const starts = new Set(friends.flatMap((f) => f.handleAt));
  for (const r of reading.rows.values()) {
    if (!r.circle) continue;
    for (const o of occurrences(reading.folded, reading.keysById.get(r.id)!.ownerHandle)) if (!o.tainted) starts.add(o.at);
  }
  return mentionsOf(reading.folded).every((i) => starts.has(i));
}

/**
 * The Agents the asking Agent could be sent to now, of the friends `of` (in their order, then by handle) or, for a stored answer, among the
 * Agent ids `among` (in their order): not deleted, discoverable to the owner and to the asking Agent (the rule `askAgent` checks), with
 * cross-owner errands on and their owner among `onlyOwners`. With their keys (what the stored record keeps). One statement.
 */
export async function friendsAgents(
  q: Queryable,
  config: Pick<Config, "errands" | "social">,
  o: { ownerId: string; agentId: string } & ({ of: readonly string[] } | { among: readonly string[] }),
): Promise<Array<AskedAgent & { handle: string }>> {
  const ids = "of" in o ? o.of : o.among;
  if (!config.errands.crossOwner || ids.length === 0) return [];
  const socialOn = config.social.enabled ? "true" : "false";
  const by = "of" in o ? "p.owner_id" : "p.id";
  const { rows } = await q.query<{ id: string; owner_id: string; name: string; handle: string; owner_name: string; owner_handle: string }>(
    `select p.id, p.owner_id, p.display_name as name, ${handleOf("p")} as handle, w.display_name as owner_name, w.handle::text as owner_handle
       from principals p join agents ag on ag.principal_id = p.id and ag.deleted_at is null join principals w on w.id = p.owner_id
      where p.kind = 'agent' and p.owner_id <> $2 and ${by} = any($1::uuid[])
        and ${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn })} and ${discoverableSql({ agent: "p.id", viewer: "$3::uuid", socialOn })}
      order by array_position($1::uuid[], ${by}), lower(${handleOf("p")}), p.id`,
    [ids, o.ownerId, o.agentId],
  );
  return rows
    .filter((r) => ownerMayErrand(config.errands.onlyOwners, r.owner_id))
    .map((r) => ({ id: r.id, handle: r.handle, keys: keysOf({ name: r.name, handle: r.handle, ownerName: r.owner_name, ownerHandle: r.owner_handle }) }));
}
