// Way A in place: which of the shapes the service's SQL has go on working, untouched, when the sealed text stands where the text stood and
// the one door to the database opens what it hands on. Each shape is taken from the service (the place is named); the answer over sealed
// rows is compared with the answer over plain ones. From app/service: node ../../scripts/spikes/sealed/in-place.mjs
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { blind, connect, doorRefuses, dropDatabase, makeDatabase, openAll, sealInPlace } from "./lib.mjs";

const h = randomBytes(32);
if (["今天", "hotel", "", "x".repeat(200)].some((t) => blind(h, t) !== createHmac("sha256", h).update(t, "utf8").digest().readInt32LE(0))) throw new Error("blind() is not HMAC-SHA-256");
const NAME = "mai_sealed_inplace";
await makeDatabase(NAME);
const c = await connect(NAME);
try {
  const room = randomUUID(), key = randomBytes(32);
  const keyOf = (id) => { if (id !== room) throw new Error("another key"); return key; };
  const s = (t) => sealInPlace(t, room, key);
  await c.query("create extension if not exists pg_trgm");
  await c.query("create table plain (seq bigint primary key, body jsonb not null, note text)");
  await c.query("create table sealed (like plain including all)");
  const said = [["明天一起去看电影吗", "first"], ["", null], ["あした映画を見に行きましょう", "second"], ["Shall we see a film tomorrow?", "third"], ["小林 said so", null]];
  for (const [i, [text, note]] of said.entries()) {
    await c.query("insert into plain values ($1, $2, $3)", [i + 1, JSON.stringify({ text, lines: [text, "x"], fixed: i === 3 }), note]);
    await c.query("insert into sealed values ($1, $2, $3)", [i + 1, JSON.stringify({ text: s(text), lines: [s(text), s("x")], fixed: i === 3 }), note === null ? null : s(note)]);
  }
  const SHAPES = [
    ["selected as text (40 places)", "select seq, body ->> 'text' as text from T m order by seq"],
    ["the whole body (messages/read.ts)", "select seq, body from T order by seq"],
    ["not empty (12 places, memory/review.ts:42)", "select seq from T m where coalesce(m.body ->> 'text', '') <> '' order by seq"],
    ["not blank (errands/loaders.ts:512)", "select seq from T m where nullif(btrim(m.body ->> 'text'), '') is not null order by seq"],
    ["joined (6 places, errands/notes.ts:524)", "select string_agg(coalesce(m.body ->> 'text', ''), E'\\n' order by m.seq) as said from T m"],
    ["into a json object (memory/manners.ts:84)", "select jsonb_agg(jsonb_build_object('text', m.body ->> 'text', 'seq', seq) order by seq) as all from T m"],
    ["added to in SQL (social/reports.ts:32)", "select concat_ws(E'\\n\\n', note, note) as note from T order by seq"],
    ["is there a note (admin/commands/reports.ts:135)", "select seq, note is not null and note <> '' as has_note from T order by seq"],
    ["one part of the body changed (memory/heard-notices.ts:65)", "select jsonb_set(body, '{lines}', '[]') as body from T order by seq"],
    ["cut (agents/tools/image.ts:431)", "select left(body ->> 'text', 5) as text from T order by seq"],
    ["searched (messages/search.ts:36)", "select seq from T where body ->> 'text' ilike '%film%'"],
    ["a word found in it (principals/remarks.ts:67)", "select seq from T where position('小林' in body ->> 'text') > 0"],
    ["compared with a value (principals/remarks.ts:44)", "select seq from T where note = 'second'"],
    ["changed or not (principals/remarks.ts:154)", "select seq from T where note is distinct from 'second' order by seq"],
  ];
  for (const [what, sql] of SHAPES) {
    const want = JSON.stringify((await c.query(sql.replace(/\bT\b/g, "plain"))).rows);
    let got;
    try { got = JSON.stringify(openAll((await c.query(sql.replace(/\bT\b/g, "sealed"))).rows, keyOf)); } catch (err) { got = `(${err.code ?? err.message})`; }
    console.log(`${got === want ? "unchanged  " : "MUST CHANGE"}  ${what}`);
  }
  const stolen = s("somebody else's words");
  console.log(`\na stolen sealed text written into a field that is kept plain: ${JSON.stringify(openAll({ name: stolen }, keyOf)) === '{"name":"somebody else\'s words"}' ? "the door would OPEN it for the thief" : "stays shut"}; refused on the way in: ${doorRefuses([stolen], new Set())}; what the service sealed itself passes: ${!doorRefuses([stolen], new Set([stolen]))}`);
  console.log(`the same stolen text written as a message is sealed again, and comes back as the thief wrote it: ${openAll(sealInPlace(stolen, room, key), keyOf) === stolen}`);
} finally {
  await c.end();
  await dropDatabase(NAME);
}
