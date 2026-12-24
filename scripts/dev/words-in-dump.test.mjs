import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { main } from "./words-in-dump.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "words-in-dump-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const put = (name, content) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), content);
  return path.join(dir, name);
};
const WORDS = ["周末去爬山吗", "Peanut Allergy", '他说"好"', "两行\\n的字", "小林", "ok"];
const words = put("words.txt", `${WORDS.join("\r\n")}\r\n\r\n小林\r\n`);
async function look(...argv) {
  const lines = [];
  const code = await main(["--words", words, ...argv], (l) => lines.push(l));
  const all = lines.join("\n");
  for (const w of WORDS) assert.ok(w === "ok" || !all.includes(w), "a word was printed");
  return { code, lines };
}
const token = (payload) => `\uFDD0t1.${payload}\uFDD1`;

test("says how many words lie open, by table and in how many rows, and none of the words", async () => {
  const dump = put("open.sql", [
    "-- PostgreSQL database dump",
    "CREATE TABLE public.messages (id bigint, body jsonb);",
    "COPY public.messages (id, body) FROM stdin;",
    '1\t{"text": "我们周末去爬山吗？"}',
    '2\t{"text": "a peanut allergy, 小林"}',
    '3\t{"text": "他说\\\\"好\\\\"。"}',
    '4\t{"text": "nothing"}',
    "\\.",
    "",
    "COPY public.errand_marks (key) FROM stdin;",
    `ask:${Buffer.from("的小林吧，我的").toString("base64url")}`,
    `ask:${Buffer.from("x周末去爬山吗").toString("base64url")}`,
    "\\.",
    "INSERT INTO operator_auth.\"user\" VALUES (1, 'nobody",
    "小林');",
    "SELECT pg_catalog.setval('messages_id_seq', 4, true);",
  ].join("\n"));
  assert.deepEqual(await look("--dump", dump), {
    code: 1,
    lines: [`${WORDS.length} words are looked for`, "errand_marks: 2 words, in 2 rows", "messages: 4 words, in 3 rows", "operator_auth.user: 1 words, in 1 rows"],
  });
});

test("looks past what is locked: a short word inside a token is there by chance; beside a token it lies open", async () => {
  const locked = put("locked.sql", ["COPY public.owner_notes (text) FROM stdin;", token("AAokAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"), "\\."].join("\n"));
  assert.deepEqual(await look("--dump", locked), { code: 0, lines: [`${WORDS.length} words are looked for`, "the dump: none of them"] });
  const beside = put("beside.sql", ["COPY public.owner_notes (text) FROM stdin;", `${token("AAAA")}小林`, "\\."].join("\n"));
  assert.equal((await look("--dump", beside)).code, 1);
});

test("the folder: words in the files and logs under it, and how many files are locked", async () => {
  put("store/a/1", Buffer.concat([Buffer.from("\u0089haiyo\u0000\u0001", "latin1"), Buffer.from("ok 小林")]));
  assert.deepEqual((await look("--files", path.join(dir, "store"))).lines.at(-1), "the folder: none of them; 1 files, 1 of them locked");
  put("store/a/2", "报名表：小林");
  put("store/day.log", '{"msg":"\\u5c0f\\u6797 said ok"}\n');
  assert.deepEqual(await look("--files", path.join(dir, "store")), { code: 1, lines: [`${WORDS.length} words are looked for`, "the folder: 2 words, in 2 files; 3 files, 1 of them locked"] });
});

test("says that it could not look, where nothing found would mean nothing: a packed dump, no words, no such file", async () => {
  for (const argv of [["--dump", put("af.dump", "PGDMP\u0001…")], ["--dump", path.join(dir, "gone.sql")], [], ["--what"]]) assert.equal((await look(...argv)).code, 2);
  assert.equal(await main(["--words", put("none.txt", "\n \n"), "--dump", put("x.sql", "")], () => {}), 2);
});
