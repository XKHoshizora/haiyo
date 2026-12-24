import type { Db } from "../../src/db.ts";
import { JSON_WORDS } from "../../src/words/plan.ts";

/**
 * Words that do not open, as where a key was lost: the tokens of `place` (`table.column`) in the rows of `where` say another key's number.
 * What comes back puts the number right again: the key was found, and whatever nobody wrote over is read as before. `at`: only what
 * stands there in a JSON column (a path as Postgres writes it).
 */
export async function loseKey(db: Db, place: string, where: string, params: unknown[] = [], at?: string): Promise<() => Promise<void>> {
  const [table, column] = place.split(".") as [string, string];
  const renumber = async (from: number, to: number) => {
    const renumbered = `replace((${at === undefined ? column : `${column} #> '${at}'`})::text, chr(64976) || 't${from}.', chr(64976) || 't${to}.')::${JSON_WORDS.has(place) ? "jsonb" : "text"}`;
    const put = at === undefined ? renumbered : `jsonb_set(${column}, '${at}', ${renumbered})`;
    // (Words that lie open have no key to lose.)
    return (await db.query(`update ${table} set ${column} = ${put} where (${where}) and strpos(${column}::text, chr(64976) || 't${from}.') > 0`, params)).rowCount ?? 0;
  };
  if ((await renumber(1, 9)) === 0) throw new Error(`no row of ${table} is meant, or none is locked`);
  return async () => void (await renumber(9, 1));
}
