import { afterEach, expect, it } from "vitest";
import { checkTextKeys } from "../src/words/known.ts";
import { admit, bodyIsOpen, MARK, parseTextKeys, READABLE_KEYS, seal, sealBody, sealPiece, useTextKeys, WHOLE_TOKEN } from "../src/words/lock.ts";
import { JSON_WORDS, LOCKED_COLUMNS } from "../src/words/plan.ts";
import { useApp } from "./helpers/harness.ts";
import { holdLocks, waitersBehind } from "./helpers/locks.ts";
import { TEST_TEXT_KEYS } from "./helpers/text-keys.ts";

/**
 * What is open is said in SQL (migration 177), for the indexes that find an open row, and must be what the lock leaves open (TypeScript).
 * Here the two are held to each other, and the indexes to `WORDS_PLAN`. And the word by which a start knows its keys.
 */
const { db } = useApp({ agentWorker: false });
afterEach(async () => {
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  // (The next file starts its service on this very database: a record of another key would stop it.)
  await db.query("delete from text_keys");
});

const END = "\uFDD1";
/** As it lies in the database: what the client would have let in. */
const lies = (v: string): string => admit(v);
const liesBody = (v: unknown): unknown => JSON.parse(admit(JSON.stringify(v)));
/** The marks of a value written as two signs, which SQL turns back: the client lets no mark through that is not on a token of its own. */
const sent = (v: string): string => v.replaceAll(MARK, "⟦").replaceAll(END, "⟧");
const BACK = "translate($1, '⟦⟧', chr(64976) || chr(64977))";

it("the keys that stay readable and the shape of a token are the same in SQL and in TypeScript", async () => {
  const { rows } = await db.query<{ keys: string[]; source: string }>(
    "select public.words_readable_keys() as keys, pg_get_functiondef('public.words_open(text)'::regprocedure) as source",
  );
  expect(rows[0]!.keys).toEqual([...READABLE_KEYS]);
  expect(rows[0]!.source).toContain(`'${WHOLE_TOKEN}'`);
});

it("SQL and TypeScript call the same texts open", async () => {
  const token = lies(seal("一句话"));
  const other = lies(seal("另一句"));
  const piece = lies(sealPiece({ q: "找什么" }) as string);
  const cases: Array<[string | null, boolean]> = [
    [null, false],
    ["", false],
    [" \t\r\n", false],
    ["words", true],
    ["。", true],
    // (Any other white space is a sign somebody wrote.)
    ["\u00a0", true],
    [token, false],
    [piece, false],
    [`${token}\n\n${other} ${piece}`, false],
    [`${token}后来加的`, true],
    [`称呼：${token}`, true],
    [`${token}, ${other}`, true],
    // What is left of a token that was cut or changed is not a token.
    [token.slice(0, -1), true],
    [token.slice(1), true],
    [token.slice(0, 20), true],
    [token.replace("t1.", "x1."), true],
    [token.replace("t1.", "t12345."), true],
    [token.replace("t1.", "t9999."), false],
    [token.replace(".", ".!"), true],
    [`${MARK}t1.short${END}`, true],
    [MARK, true],
    // The user-defined characters of old encodings are words like any other.
    ["\uE000t1\uE001", true],
  ];
  for (const [i, [text, open]] of cases.entries()) {
    const { rows } = await db.query<{ open: boolean }>(`select public.words_open(${BACK}) as open`, [text === null ? null : sent(text)]);
    expect([i, text === null ? false : bodyIsOpen(text), rows[0]!.open]).toEqual([i, open, open]);
  }
});

it("SQL and TypeScript call the same bodies open, a tap's and a removed one among them", async () => {
  const body = { text: "正文", agentIds: ["a"], attachment: { id: "f", name: "名单.xlsx", size: 3 }, toolCalls: [{ q: "找" }], lines: ["一", ""] };
  const locked = liesBody(sealBody(body)) as Record<string, unknown>;
  const cases: Array<[unknown, boolean]> = [
    [{ card: 7, option: 2 }, false],
    [{ removed: true }, false],
    [{ erased: true }, false],
    [{}, false],
    [[], false],
    [null, false],
    [3, false],
    [body, true],
    [locked, false],
    ["words", true],
    [lies(seal("words")), false],
    [{ text: "" }, false],
    [{ text: " \n" }, false],
    // Under a listed key a string and a list's strings stay readable; an object under it is read by its own keys.
    [{ id: "x", kind: "y", memberIds: ["a", "b"] }, false],
    [{ memberIds: [["a"]] }, false],
    [{ id: { name: "x" } }, true],
    [{ id: { id: "x" } }, false],
    [["a"], true],
    [[{ id: "a" }, { id: "b", say: "c" }], true],
    [{ ...locked, addedNextYear: "没锁" }, true],
    [{ ...locked, deep: [{ deeper: { still: ["没锁"] } }] }, true],
    [{ ...locked, count: 9, flag: false, nothing: null }, false],
    // (A key is not looked at: keys are the service's own.)
    [{ 某人: 1 }, false],
  ];
  for (const [i, [value, open]] of cases.entries()) {
    const { rows } = await db.query<{ open: boolean }>(`select public.words_open(${BACK}::jsonb) as open`, [sent(JSON.stringify(value))]);
    expect([i, bodyIsOpen(value), rows[0]!.open]).toEqual([i, open, open]);
  }
});

it("every locked column has its index of open rows, and there is no other: a column added to WORDS_PLAN needs a migration", async () => {
  const { rows } = await db.query<{ t: string; name: string; def: string }>(
    "select tablename as t, indexname as name, indexdef as def from pg_indexes where schemaname = 'public' and indexname like '%\\_open\\_words'",
  );
  expect(rows.map((r) => r.name).sort()).toEqual(LOCKED_COLUMNS.map((c) => `${c.replace(".", "_")}_open_words`).sort());
  for (const r of rows) {
    const column = r.name.slice(r.t.length + 1, -"_open_words".length);
    expect(LOCKED_COLUMNS).toContain(`${r.t}.${column}`);
    expect(r.def).toMatch(new RegExp(`WHERE (public\\.)?words_open\\(${column}\\)$`));
  }
  // Which of them hold JSON: a parameter for one is locked string by string (words/statement.ts).
  const types = await db.query<{ place: string; type: string }>("select table_name || '.' || column_name as place, data_type as type from information_schema.columns where table_schema = 'public'");
  const of = new Map(types.rows.map((r) => [r.place, r.type]));
  expect([...new Set(LOCKED_COLUMNS.map((c) => of.get(c)))].sort()).toEqual(["jsonb", "text"]);
  expect(LOCKED_COLUMNS.filter((c) => of.get(c) === "jsonb").sort()).toEqual([...JSON_WORDS].sort());
  // The question the job asks is answered from the index alone.
  const plan = await db.tx(async (t) => {
    await t.query("set local enable_seqscan = off");
    return (await t.query("explain select ctid from messages where public.words_open(body) limit 500")).rows.map((r) => r["QUERY PLAN"]).join("\n");
  });
  expect(plan).toContain("messages_body_open_words");
});

it("no index, check, trigger or function compares a locked column with a fixed word: a column that is looked at so holds the service's codes, and stays readable", async () => {
  const { rows } = await db.query<{ t: string | null; said: string }>(
    `select tablename as t, indexdef as said from pg_indexes where schemaname = 'public'
     union all select conrelid::regclass::text, pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace and conrelid <> 0
     union all select tgrelid::regclass::text, pg_get_triggerdef(oid) from pg_trigger where not tgisinternal
     union all select null, prosrc from pg_proc where pronamespace = 'public'::regnamespace`,
  );
  // (`<> ''` says only that there are words, which a token says as well; and a removed message's body, `{"removed": true}`, has none.)
  const compared = (column: string) => new RegExp(`\\b${column}(::\\w+)? *(=|<>|!=|!?~~?\\*?|(not )?i?like|(not )?in|is (not )?distinct from) *(any *)?[( ]*(array\\[)?'[^'{]`, "i");
  expect("where ((error = 'content_refused'::text) and x)").toMatch(compared("error"));
  expect("if new.error in ('a', 'b')").toMatch(compared("error"));
  expect("check ((error = any (array['a'::text])))").toMatch(compared("error"));
  expect("check ((error <> ''::text))").not.toMatch(compared("error"));
  const found = LOCKED_COLUMNS.filter((place) => {
    const [table, column] = place.split(".") as [string, string];
    return rows.some((r) => (r.t === null || r.t === table) && compared(column).test(r.said));
  });
  expect(found).toEqual([]);
});

const key = (n: number, fill: string): string => `${n}:${Buffer.alloc(32, fill).toString("base64")}`;
const known = async () => (await db.query<{ number: number }>("select number from text_keys order by number")).rows.map((r) => r.number);

it("while nothing is locked yet no key leaves a record, so one start with a mistyped key does not keep the right one out", async () => {
  await db.query("delete from text_keys");
  useTextKeys(parseTextKeys(key(1, "mistyped")));
  await checkTextKeys(db, false);
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  await checkTextKeys(db, false);
  expect(await known()).toEqual([]);
});

it("a database without text_keys is refused while new words are locked, and only then", async () => {
  await db.tx(async (t) => {
    await t.query("alter table text_keys rename to text_keys_away");
    // (A look at a table that is not there ends its transaction: each gets one of its own inside this.)
    const start = async (locks: boolean) => {
      await t.query("savepoint looked");
      const said = await checkTextKeys({ query: t.query.bind(t) } as unknown as typeof db, locks).then(() => "started", (err: Error) => err.message);
      await t.query("rollback to savepoint looked");
      return said;
    };
    expect(await start(true)).toMatch(/^this database has no text_keys \(migration 177\).*node dist\/cli\.js migrate/);
    expect(await start(false)).toBe("started");
    await t.query("alter table text_keys_away rename to text_keys");
  });
});

it("the first start that locks with a key keeps its known word; from then on another key under that number, or none, is refused, and told what to do", async () => {
  await db.query("delete from text_keys");
  await checkTextKeys(db, true);
  await checkTextKeys(db, true);
  expect(await known()).toEqual([1]);

  // (Also where nothing is locked any more, as with `TEXT_SEAL=read`: what was locked must open.)
  for (const locks of [true, false]) {
    useTextKeys(parseTextKeys(key(1, "another")));
    const today = new Date().toISOString().slice(0, 10);
    const refused = await checkTextKeys(db, locks).catch((err: Error) => err.message);
    expect(refused).toContain(`TEXT_KEYS: what is written here is locked with key 1 since ${today}, and the key given under that number is another one`);
    // The two ways on; the second only while nothing was written with it.
    expect(refused).toContain("a new key goes behind it, under a number of its own");
    expect(refused).toContain("`delete from text_keys where number = 1`");
    useTextKeys(parseTextKeys(key(2, "second")));
    await expect(checkTextKeys(db, locks)).rejects.toThrow("and TEXT_KEYS does not list it");
  }
  expect(await known()).toEqual([1]);

  // A second key beside the first: the last one locks, and both must open from now on.
  useTextKeys(parseTextKeys(`${TEST_TEXT_KEYS},${key(2, "second")}`));
  await checkTextKeys(db, true);
  expect(await known()).toEqual([1, 2]);
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  await expect(checkTextKeys(db, true)).rejects.toThrow("with key 2 since");
});

it("instances that start at once with one key agree; of two first starts with different keys one keeps its record and the other does not start", async () => {
  await db.query("delete from text_keys");
  await Promise.all([checkTextKeys(db, true), checkTextKeys(db, true), checkTextKeys(db, true)]);
  expect(await known()).toEqual([1]);

  await db.query("delete from text_keys");
  // The other instance, with a key of another number, is writing its record as this one looks.
  useTextKeys(parseTextKeys(key(2, "second")));
  const word = seal("Haiyo");
  const other = holdLocks(db, async (t) => {
    await t.query("select pg_advisory_xact_lock(hashtextextended('text_keys', 0))");
    await t.query("insert into text_keys (number, known) values (2, $1)", [word]);
  });
  const pid = await other.pid;
  useTextKeys(parseTextKeys(TEST_TEXT_KEYS));
  const late = checkTextKeys(db, true).then(() => "started", (err: Error) => err.message);
  expect(await waitersBehind(db, pid)).toBe(true);
  other.release();
  await other.done;
  expect(await late).toContain("with key 2 since");
  expect(await known()).toEqual([2]);
});
