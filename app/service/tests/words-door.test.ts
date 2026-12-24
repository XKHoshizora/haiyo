import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AS_STORED, wordsPool } from "../src/words/door.ts";
import { admit, MARK, seal, sealBody, sealPiece, UNOPENED } from "../src/words/lock.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { createAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * The one door between the service and its database (src/words/door.ts): every token a statement gives back is opened, and no token goes
 * in but the ones this process made. First a connection by itself, then the whole service with a token pasted wherever words are typed.
 */
const { app, db } = useApp({ env: { ...SITE_ENV } });

const SECRET = "这句谁也不该看见";
/** A token as it lies in the database: what somebody with a stolen backup has. */
const stolen = () => admit(seal(SECRET));

// One connection of a pool, kept: the table is its own. (A pool closes a connection whose statement failed.)
let pool: pg.Pool;
let c: pg.PoolClient;
beforeAll(async () => {
  pool = wordsPool({ connectionString: testDatabaseUrl(), max: 1 });
  c = await pool.connect();
  await c.query("create temp table words_door (id int primary key, t text, l text[], b jsonb)");
});
afterAll(async () => {
  c?.release();
  await pool?.end();
});

/** What lies in the table, past the door's parsers. */
const lies = async (id: number) => (await c.query({ text: "select t, l, b from words_door where id = $1", types: AS_STORED }, [id])).rows[0] as { t: string; l: string[]; b: any };
const read = async (id: number) => (await c.query("select t, l, b from words_door where id = $1", [id])).rows[0] as { t: string; l: string[]; b: any };

it("what was sealed lies locked and is read open, as a text, in a list and in JSON, by every way of asking", async () => {
  const body = { text: "正文", event: "e", n: 1, lines: ["一"], toolCalls: [{ q: "查" }] };
  await c.query("insert into words_door values ($1, $2, $3, $4)", [1, seal("你好"), [seal("甲"), seal("乙")], sealBody(body)]);
  const at = await lies(1);
  expect(at.t).toMatch(/^\uFDD0t1\.[A-Za-z0-9_-]+\uFDD1$/);
  expect(at.l.every((x) => x.startsWith(MARK))).toBe(true);
  expect(at.b).toMatchObject({ event: "e", n: 1 });
  expect(JSON.stringify(at)).not.toMatch(/你好|甲|乙|正文|一|查/);
  expect(await read(1)).toEqual({ t: "你好", l: ["甲", "乙"], b: body });

  // What a statement makes of it: a key's text, a piece's JSON, the value as a text, a row as JSON, words glued together.
  const { rows } = await c.query(
    "select b ->> 'text' as a, b ->> 'toolCalls' as b, b -> 'toolCalls' as c, t || '、' || (b ->> 'text') as d, array_agg(t) as e, jsonb_agg(b) as f, to_jsonb(t) as g from words_door where id = 1 group by b, t",
  );
  expect(rows[0]).toEqual({ a: "正文", b: '[{"q":"查"}]', c: [{ q: "查" }], d: "你好、正文", e: ["你好"], f: [body], g: "你好" });

  // A named statement, rows as lists, a configuration with its own values, a callback.
  expect((await c.query({ name: "words-door-by-id", text: "select t from words_door where id = $1" }, [1])).rows).toEqual([{ t: "你好" }]);
  expect((await c.query({ text: "select t from words_door where id = $1", values: [1], rowMode: "array" })).rows).toEqual([["你好"]]);
  const back = await new Promise((resolve, reject) => c.query("select t from words_door where id = $1", [1], (err, r) => (err ? reject(err) : resolve(r.rows))));
  expect(back).toEqual([{ t: "你好" }]);
});

it("old words and new ones are read alike, and an update by SQL keeps both", async () => {
  await c.query("insert into words_door (id, t, b) values (2, 'plain', '{\"text\": \"plain\"}')");
  await c.query("update words_door set t = t || $1, b = b || jsonb_build_object('more', $2::text) where id = 2", [seal("，新的"), seal("新的")]);
  expect(await read(2)).toMatchObject({ t: "plain，新的", b: { text: "plain", more: "新的" } });
  expect((await lies(2)).t).toMatch(/^plain\uFDD0t1\./);
});

it("a token somebody brought is never opened: whole, in a list, in JSON, as JSON's own spelling, or half on each side of `||`", async () => {
  const token = stolen();
  await c.query("insert into words_door values (3, $1, $2, $3)", [token, [token, `x${token}`], { text: token, deep: [{ [token]: token }] }]);
  await c.query("insert into words_door (id, b) values (4, $1::jsonb)", [JSON.stringify({ text: token })]);
  // What JSON may spell: Postgres reads `\ufdd0` as the mark.
  await c.query("insert into words_door (id, b) values (5, $1::jsonb)", [JSON.stringify({ text: token }).replace(MARK, "\\uFdD0")]);
  await c.query("insert into words_door (id, b) values (6, $1::jsonb)", [JSON.stringify({ text: token }).replace(MARK, `\\u${MARK}fdd0`)]);
  for (const cut of [1, 2, 5, 30]) {
    const { rows } = await c.query("select $1::text || $2::text as glued, jsonb_build_object('a', $1::text || $2::text) as body", [token.slice(0, cut), token.slice(cut)]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(rows[0].glued).toBe(token.slice(1));
  }
  for (const id of [3, 4, 5, 6]) {
    expect(JSON.stringify(await read(id))).not.toContain(SECRET);
    expect(JSON.stringify(await lies(id))).not.toContain(MARK);
  }
  // Beside words of the service's own, and inside words that are then locked: what comes out of a token is nobody's token.
  await c.query("update words_door set t = $1 where id = 3", [`${seal("好")}${token}`]);
  expect((await read(3)).t).toBe(`好${token.slice(1)}`);
  await c.query("update words_door set t = $1 where id = 3", [seal(token)]);
  expect((await read(3)).t).toBe(token.slice(1));
  // The letters `\ufdd0` in somebody's text about characters are only letters, in JSON as the driver writes it.
  await c.query("update words_door set b = $1 where id = 3", [{ text: "content: '\\ufdd0'" }]);
  expect((await read(3)).b).toEqual({ text: "content: '\\ufdd0'" });
});

it("the user-defined characters of old encodings go in and come out as words: in a text, a list and JSON, locked and not", async () => {
  const old = "外字\uE000、\uE001\uE002";
  await c.query("insert into words_door values (8, $1, $2, $3), (9, $4, $5, $6)", [old, [old], { text: old }, seal(old), [seal(old)], sealBody({ text: old })]);
  for (const id of [8, 9]) expect(await read(id)).toEqual({ t: old, l: [old], b: { text: old } });
  expect(await lies(8)).toEqual({ t: old, l: [old], b: { text: old } });
});

it("words that did not open are shown as such, never throw, and are never written back; the row stays as it was", async () => {
  await c.query("insert into words_door values (7, $1, null, $2)", [seal("会坏的"), sealBody({ text: "好的", other: "会坏的", queries: ["会坏的"] })]);
  // (By SQL: a letter of the ciphertext changed, as a damaged row or a missing key would have it.)
  await c.query("update words_door set t = overlay(t placing '____' from 10 for 4), b = jsonb_set(jsonb_set(b, '{other}', to_jsonb(overlay(b ->> 'other' placing '____' from 10 for 4))), '{queries}', to_jsonb(overlay(b ->> 'queries' placing '____' from 10 for 4))) where id = 7");
  const before = await lies(7);
  const shown = await read(7);
  expect(shown).toEqual({ t: UNOPENED, l: null, b: { text: "好的", other: UNOPENED } });
  for (const values of [[shown.t], [seal("x") + shown.t], [shown.b], [JSON.stringify(shown.b)], [[shown.t]]]) {
    await expect(c.query("update words_door set t = $1 where id = 7", values)).rejects.toThrow("words_unopened");
  }
  expect(() => seal(shown.t)).toThrow("words_unopened");
  expect(await lies(7)).toEqual(before);
});

it("a statement goes in as a text and its values: words in the statement itself, a cursor or a copy is refused, by promise and by callback", async () => {
  await expect(c.query(`select '${seal("x")}'`)).rejects.toThrow("as a parameter");
  await expect(c.query({ submit: () => {} } as never)).rejects.toThrow("its text and its values");
  const err = await new Promise((resolve) => c.query(`select '${MARK}'`, (e: Error) => resolve(e)));
  expect(String(err)).toContain("as a parameter");
  // Dates, buffers, numbers and null go in as they always did.
  const when = new Date("2026-12-23T00:00:00.000Z");
  expect((await c.query("select $1::timestamptz as a, $2::bytea as b, $3::int as c, $4::text as d", [when, Buffer.from("x"), 3, null])).rows[0]).toEqual({ a: when, b: Buffer.from("x"), c: 3, d: null });
});

it("a statement reaches the driver in the form it was given, once, so that what counts statements there counts these", async () => {
  // (Many tests look on at `pg.Client.prototype.query` for how often a table is asked: a text must still be a text there.)
  const own = wordsPool({ connectionString: testDatabaseUrl(), max: 1 });
  const spy = vi.spyOn(pg.Client.prototype, "query") as unknown as { mock: { calls: unknown[][] }; mockRestore(): void };
  try {
    const token = stolen();
    expect((await own.query("select $1::text as shape", [token])).rows).toEqual([{ shape: token.slice(1) }]);
    await own.query("select 1 as shape");
    await c.query("select 2 as shape");
    await c.query({ text: "select $1::text as shape", rowMode: "array" }, [token]);
    await c.query({ text: "select $1::text as shape", values: [token] });
    const calls = spy.mock.calls.filter(([q]) => (typeof q === "string" ? q : (q as { text: string }).text).includes("as shape"));
    expect(calls.map(([q, v]) => [q, Array.isArray(v) ? v : null])).toEqual([
      ["select $1::text as shape", [token.slice(1)]],
      ["select 1 as shape", null],
      ["select 2 as shape", null],
      [{ text: "select $1::text as shape", rowMode: "array" }, [token.slice(1)]],
      [{ text: "select $1::text as shape", values: [token.slice(1)] }, null],
    ]);
  } finally {
    spy.mockRestore();
    await own.end();
  }
  // Values that are no list would go past the door's look at them.
  for (const args of [["select $1::text", MARK], [{ text: "select $1::text", values: MARK }], [{ text: "select $1::text" }, { 0: MARK, length: 1 }]]) {
    await expect((c.query as (...a: unknown[]) => Promise<unknown>)(...args)).rejects.toThrow("its text and its values");
  }
});

it("one piece that is null, a list or a flag comes back as it went in", async () => {
  for (const [i, v] of [[1, 2], [], true, "words", { a: null }].entries()) {
    await c.query("insert into words_door (id, b) values ($1, $2)", [20 + i, { queries: sealPiece(v) }]);
    expect((await read(20 + i)).b).toEqual({ queries: v });
  }
});

it("a stolen token pasted as a message, a name, a remark, a group's name, an Agent's introduction and a file's name is never opened for anybody", async () => {
  const a = await signUp(app, "pastea");
  const b = await signUp(app, "pasteb");
  const third = await signUp(app, "pastec");
  const conv = await group(app, a, "读书会", [b, third]);
  const token = stolen();
  const saw: string[] = [];
  const paste = async (method: "POST" | "PUT" | "PATCH", url: string, body: unknown) => {
    const res = await api(app, a, method, url, body);
    saw.push(JSON.stringify(res.json));
    return res.status;
  };
  expect(await paste("POST", `/api/conversations/${conv}/messages`, { text: `看 ${token}`, clientTxn: "p1" })).toBe(201);
  // As the wire may spell it, and one half of it in each of two messages.
  const raw = await app.inject({ method: "POST", url: `/api/conversations/${conv}/messages`, headers: { cookie: a.cookie, "content-type": "application/json" }, payload: JSON.stringify({ text: token, clientTxn: "p2" }).replace(MARK, "\\ufdd0") });
  expect(raw.statusCode).toBe(201);
  expect(await paste("POST", `/api/conversations/${conv}/messages`, { text: token.slice(0, 20), clientTxn: "p3" })).toBe(201);
  expect(await paste("POST", `/api/conversations/${conv}/messages`, { text: token.slice(20), clientTxn: "p4" })).toBe(201);
  // (A name and a remark are shorter than a token: refused by their length, or kept as gibberish. Neither opens.)
  await paste("PATCH", "/api/me", { displayName: token });
  await paste("PATCH", "/api/me", { displayName: token.slice(0, 30) });
  await paste("PUT", `/api/principals/${b.id}/remark`, { remark: token });
  await paste("PUT", `/api/principals/${b.id}/remark`, { remark: token.slice(0, 30) });
  await paste("POST", "/api/conversations", { title: token, memberIds: [b.id, third.id] });
  await paste("POST", "/api/conversations", { title: token.slice(0, 40), memberIds: [b.id, third.id] });
  const agent = await createAgent(app, a, { persona: `你是${token}`, intro: token.slice(0, 30) });
  expect(agent.status).toBe(201);
  saw.push(JSON.stringify(agent.json));
  const file = await app.inject({ method: "POST", url: `/api/conversations/${conv}/attachments`, headers: { cookie: a.cookie, "content-type": MULTIPART }, payload: multipart([{ name: "file", filename: `${token}.txt`, type: "text/plain", data: Buffer.from("x") }]) });
  saw.push(file.body);
  if (file.statusCode === 201) await paste("POST", `/api/conversations/${conv}/messages`, { attachmentId: file.json().id, clientTxn: "p5" });

  for (const who of [a, b]) {
    for (const url of ["/api/me", "/api/conversations", `/api/conversations/${conv}/messages`, "/api/social", "/api/agents", `/api/agents/${agent.json.id}`]) saw.push(JSON.stringify((await api(app, who, "GET", url)).json));
  }
  expect(saw.join("\n")).toContain(token.slice(4, 20)); // it is there, as the letters it is
  expect(saw.join("\n")).not.toContain(SECRET);
  // And nowhere does it lie with its mark, by which it would be opened: only inside a token of this service's own, or as letters.
  const { rows: tables } = await db.query<{ t: string }>("select quote_ident(tablename) as t from pg_tables where schemaname = 'public' order by 1");
  const holding: string[] = [];
  for (const { t } of tables) if (((await db.query(`select 1 from ${t} x where strpos(x::text, chr(64976) || $1) > 0 limit 1`, [token.slice(1, 20)])).rowCount ?? 0) > 0) holding.push(t);
  expect(holding).toEqual([]);
}, 60_000);

it("every connection of the service is made at the door: no other file of its source makes one, but the migrations' and the accounts' set-up", () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const at = path.join(dir, name);
      return statSync(at).isDirectory() ? files(at) : /\.(ts|mjs)$/.test(name) ? [at] : [];
    });
  // A value of the driver's can make a connection; its types cannot.
  const drives = (source: string): boolean => /^\s*import\s+(?!type\b)[^;]*?from\s+["']pg(-[a-z]+|\/[^"']*)?["']/m.test(source) || /(import|require)\(\s*["']pg(-[a-z]+|\/[^"']*)?["']\s*\)/.test(source);
  const found = [...files(path.join(root, "src")), ...files(path.join(root, "scripts"))].filter((f) => drives(readFileSync(f, "utf8"))).map((f) => path.relative(root, f).replaceAll("\\", "/"));
  expect(found.sort()).toEqual([
    // Counts for an operator at the command line, never a word (their own headers say what they print).
    "scripts/memory-spend.mjs",
    "scripts/memory-stats.mjs",
    // The accounts and the migrations, before the service runs.
    "src/db-role.ts",
    "src/migrate.ts",
    "src/words/door.ts",
  ]);
  expect(drives('import type pg from "pg";')).toBe(false);
  expect(drives('import pg from "pg";') && drives('import { Pool } from "pg";') && drives('const { default: x } = await import("pg-pool")')).toBe(true);
});
