import { expect, it } from "vitest";
import { holds, lower } from "../src/messages/search.ts";
import { useApp } from "./helpers/harness.ts";

const { db } = useApp({ agentWorker: false });

it("small letters are what the database's are, for every sign there is", async () => {
  const { rows } = await db.query<{ n: number; small: string }>(
    `select n, lower(chr(n)) as small from generate_series(1, 1114111) n
      where n not between 55296 and 57343 and n not between 64976 and 65007 and lower(chr(n)) <> chr(n)`,
  );
  expect(rows.length).toBeGreaterThan(1300);
  const small = new Map(rows.map((r) => [r.n, r.small]));
  const other: string[] = [];
  for (let n = 1; n <= 0x10ffff; n++) {
    if ((n >= 0xd800 && n <= 0xdfff) || (n >= 0xfdd0 && n <= 0xfdef)) continue;
    const sign = String.fromCodePoint(n);
    const [ours, theirs] = [lower(sign), small.get(n) ?? sign];
    // (A script newer than one of the two is left as it is by that one: nothing it could find is missed, only its capitals.)
    if (ours !== theirs && ours !== sign && theirs !== sign) other.push(`U+${n.toString(16)}`);
  }
  expect(other).toEqual([]);
  // The two that JavaScript has its own mind about: an İ, and a Σ at the end of a word.
  expect([lower("İSTANBUL"), lower("ΟΔΟΣ ΟΔΟΣ")]).toEqual(["istanbul", "οδοσ οδοσ"]);
  expect((await db.query<{ a: string; b: string }>("select lower('İSTANBUL') as a, lower('ΟΔΟΣ ΟΔΟΣ') as b")).rows[0]).toEqual({ a: "istanbul", b: "οδοσ οδοσ" });
});

it("a text holds the words as they are written, in any case: the same as `ilike` said", async () => {
  const texts = ["Hello World", "100% sure", "snake_case", "snakeXcase", "C:\\temp\\x", "ＡＢＣ 全角", "École de café", "ſales", "Straße", "a  b", "two\nlines", "İzmir", "ΟΔΟΣ", "明天在镰仓站见", "", "ß", "K"];
  const terms = ["hello", "O W", "%", "_", "e_c", "\\", "\\t", "p\\", "ａｂｃ", "abc", "ÉCOLE", "ecole", "sales", "ſALES", "STRASSE", "straẞe", "a b", "a  b", "two lines", "two\nlines", "izmir", "οδος", "οδοσ", "仓站", "k", "K"];
  const { rows } = await db.query<{ held: boolean[] }>(
    `select array(select t ilike '%' || replace(replace(replace(q, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%' escape '\\' from unnest($1::text[]) with ordinality as x (t, i) order by i) as held
       from unnest($2::text[]) with ordinality as y (q, j) order by j`,
    [texts, terms],
  );
  expect(terms.map((q) => [q, texts.filter(holds(q))])).toEqual(terms.map((q, j) => [q, texts.filter((_, i) => rows[j]!.held[i])]));
  expect(holds("x")(null)).toBe(false);
});
