import type { Queryable } from "../../src/db.ts";

/**
 * How many of the rows `sql` gives hold `text` in the column it calls `words`. The words are read through the door and looked at here: where
 * they lie they are locked, and a `like` in the database finds nothing whether they are there or not.
 */
export async function holding(q: Queryable, text: string, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await q.query<{ words: unknown }>(sql, params);
  return rows.filter(({ words }) => (typeof words === "string" ? words : (JSON.stringify(words) ?? "")).includes(text)).length;
}

/** The ids of the rows `sql` gives (`id`, `words`) whose words are `text`: for a statement that is about those rows, which cannot find them by it. */
export async function saying(q: Queryable, text: string, sql: string, params: unknown[] = []): Promise<string[]> {
  const { rows } = await q.query<{ id: string; words: string | null }>(sql, params);
  return rows.flatMap((r) => (r.words === text ? [r.id] : []));
}
