// Searching what is locked. Three people in one table of 221,000 messages: 1,000 of the first's (10 conversations), 20,000 of the second's
// (60), 200,000 of the third's (400). From app/service: node ../../scripts/spikes/sealed/search.mjs [scale, 1 = the numbers above]
// The question is always the product's (src/messages/search.ts, searchAll): the newest 51 of the person's messages that hold the words.
//   plain    as today: `ilike` over the trigram index
//   scan     A: every sealed row of the person's conversations comes to the service, newest first, and is opened and compared there,
//            until 51 are found
//   db       B: the database opens and compares them (raw AES)
//   blind-1  A with a blind index, one hash key for the whole site
//   blind-c  A with a blind index, a hash key for each conversation
// Both blind ways open what the index names and compare it, so a wrong hit is never shown.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { aadOf, blind, connect, dropDatabase, makeDatabase, open, piecesOf, round, seal, textOf, wordAt } from "./lib.mjs";

const scale = Number(process.argv[2] ?? 1);
const PEOPLE = [["1,000", 1000, 10], ["20,000", 20000, 60], ["200,000", 200000, 400]].map(([label, rows, convs]) => ({ label, rows: Math.round(rows * scale), convs, id: randomUUID(), conversations: Array.from({ length: convs }, () => randomUUID()) }));
const NAME = "mai_sealed_search";
const master = randomBytes(32);
const siteHash = randomBytes(32);
const LIMIT = 51;
const PLANTED = "魑魅鹦鹉螺"; // in every 5,000th message, at least one a person; no word of the vocabulary holds any of its characters

await makeDatabase(NAME);
const c = await connect(NAME);
await c.query("create extension if not exists pg_trgm");
await c.query("create extension if not exists pgcrypto");
await c.query("set client_min_messages = warning");
await c.query("select set_config('haiyo.key', $1, false)", [master.toString("hex")]);
await c.query(`create or replace function open_raw(s bytea) returns text language sql stable parallel safe as $$
  select convert_from(decrypt_iv(substring(s from 17), decode(current_setting('haiyo.key'), 'hex'), substring(s for 16), 'aes-cbc/pad:pkcs'), 'utf8') $$`);

const keys = new Map(), hashKeys = new Map();
for (const p of PEOPLE) for (const id of p.conversations) {
  const k = randomBytes(32);
  keys.set(id, k);
  hashKeys.set(id, createHmac("sha256", k).update("haiyo/blind/v1").digest());
}
const said = (i) => (i % 5000 === 7 ? textOf(i) + PLANTED : textOf(i));
/** A message's marks, sorted: one hash of each different piece. */
const marks = (key, text) => `{${[...new Set(piecesOf(text).map((x) => blind(key, x)))].sort((a, b) => a - b).join(",")}}`;

const columns = "id bigint generated always as identity primary key, conversation_id uuid not null, seq bigint not null, sender_id uuid not null, body jsonb not null, created_at timestamptz not null";
await c.query(`create table messages_plain (${columns})`);
await c.query(`create table messages_db (${columns}, sealed bytea not null)`);
await c.query(`create table messages_a (${columns}, sealed bytea not null, marks_1 int4[], marks_c int4[])`);
let started = Date.now();
let i = 0, hashMs = 0, sealMs = 0;
// The three people's messages lie mixed in the table, as they would.
const queue = PEOPLE.flatMap((p) => Array.from({ length: p.rows }, (_, k) => ({ conv: p.conversations[k % p.convs], seq: Math.floor(k / p.convs) + 1, at: (k + 0.5) / p.rows }))).sort((a, b) => a.at - b.at);
for (; i < queue.length; i += 2000) {
  const part = queue.slice(i, i + 2000);
  const conv = part.map((r) => r.conv), seq = part.map((r) => r.seq), text = part.map((_, k) => said(i + k)), when = part.map((_, k) => new Date(1.75e12 + (i + k) * 1000));
  await c.query("insert into messages_plain (conversation_id, seq, sender_id, body, created_at) select u.c, u.s, u.c, jsonb_build_object('text', u.t), u.w from unnest($1::uuid[], $2::bigint[], $3::timestamptz[], $4::text[]) u(c, s, w, t)", [conv, seq, when, text]);
  await c.query("insert into messages_db (conversation_id, seq, sender_id, body, created_at, sealed) select u.c, u.s, u.c, '{}', u.w, iv || encrypt_iv(convert_to(u.t, 'utf8'), decode(current_setting('haiyo.key'), 'hex'), iv, 'aes-cbc/pad:pkcs') from (select *, gen_random_bytes(16) as iv from unnest($1::uuid[], $2::bigint[], $3::timestamptz[], $4::text[]) x(c, s, w, t)) u", [conv, seq, when, text]);
  let from = performance.now();
  const sealed = part.map((r, k) => seal(text[k], keys.get(r.conv), aadOf(r.conv, r.seq)));
  sealMs += performance.now() - from;
  from = performance.now();
  const one = text.map((t) => marks(siteHash, t));
  hashMs += performance.now() - from;
  const own = part.map((r, k) => marks(hashKeys.get(r.conv), text[k]));
  await c.query("insert into messages_a (conversation_id, seq, sender_id, body, created_at, sealed, marks_1, marks_c) select u.c, u.s, u.c, '{}', u.w, u.b, u.m::int4[], u.n::int4[] from unnest($1::uuid[], $2::bigint[], $3::timestamptz[], $4::bytea[], $5::text[], $6::text[]) u(c, s, w, b, m, n)", [conv, seq, when, sealed, one, own]);
}
for (const t of ["plain", "db", "a"]) {
  await c.query(`create unique index messages_${t}_place on messages_${t} (conversation_id, seq)`);
  await c.query(`create index messages_${t}_created on messages_${t} (created_at desc, conversation_id desc, seq desc)`);
}
console.error(`(filled in ${Math.round((Date.now() - started) / 1000)} s)`);
const built = {};
for (const [name, on] of [["trgm", "messages_plain using gin ((body ->> 'text') gin_trgm_ops)"], ["blind_1", "messages_a using gin (marks_1)"], ["blind_c", "messages_a using gin (marks_c)"]]) {
  started = Date.now();
  await c.query(`create index ${name} on ${on}`);
  built[name] = (Date.now() - started) / 1000;
}
for (const t of ["plain", "db", "a"]) await c.query(`vacuum analyze messages_${t}`);
const total = queue.length;
const s = (await c.query("select pg_relation_size('trgm') as trgm, pg_relation_size('blind_1') as one, pg_relation_size('blind_c') as own, (select sum(pg_column_size(marks_1)) from messages_a) as marks, (select sum(octet_length(body ->> 'text')) from messages_plain) as words, (select avg(cardinality(marks_1)) from messages_a) as per")).rows[0];
const mb = (n) => round(Number(n) / 1048576);
console.log(`${total} messages, ${mb(s.words)} MB of words, ${round(Number(s.per))} marks a message. Making one message's marks: ${round(hashMs / total)} ms; sealing it: ${round(sealMs / total)} ms.`);
console.log(`index MB: trigram ${mb(s.trgm)} (built in ${round(built.trgm)} s) | blind, one key ${mb(s.one)} (${round(built.blind_1)} s) | blind, a key each ${mb(s.own)} (${round(built.blind_c)} s) | the marks' own column ${mb(s.marks)}`);

const LIST = "m.id, m.conversation_id, m.seq, m.created_at";
const holds = (text, term) => text.toLowerCase().includes(term.toLowerCase());
const openRow = (r) => open(r.sealed, keys.get(r.conversation_id), aadOf(r.conversation_id, r.seq));
let opened = 0, openMs = 0;

const ways = {
  async plain(p, term) {
    return (await c.query(`select ${LIST}, m.body from messages_plain m where m.conversation_id = any($1::uuid[]) and (m.body ->> 'text') ilike $2 order by m.created_at desc, m.conversation_id desc, m.seq desc limit ${LIMIT}`, [p.conversations, `%${term}%`])).rows;
  },
  async scan(p, term) {
    // (Pages by place, not a cursor: told the page's size, Postgres walks the newest-first index for somebody whose messages are a good
    // part of the table, and sorts the few of somebody else's. A cursor walked the whole table for the person with 1,000.)
    const hits = [];
    let after = null;
    for (;;) {
      const { rows } = await c.query(`select ${LIST}, m.sealed from messages_a m where m.conversation_id = any($1::uuid[])${after ? " and (m.created_at, m.conversation_id, m.seq) < ($2::timestamptz, $3::uuid, $4::bigint)" : ""} order by m.created_at desc, m.conversation_id desc, m.seq desc limit 2000`, [p.conversations, ...(after ? [after.created_at, after.conversation_id, after.seq] : [])]);
      const from = performance.now();
      for (const r of rows) {
        opened++;
        if (holds(openRow(r), term) && hits.push(r) === LIMIT) break;
      }
      openMs += performance.now() - from;
      if (rows.length < 2000 || hits.length === LIMIT) break;
      after = rows.at(-1);
    }
    return hits;
  },
  async db(p, term) {
    return (await c.query(`select ${LIST}, open_raw(m.sealed) as text from messages_db m where m.conversation_id = any($1::uuid[]) and open_raw(m.sealed) ilike $2 order by m.created_at desc, m.conversation_id desc, m.seq desc limit ${LIMIT}`, [p.conversations, `%${term}%`])).rows;
  },
  async "blind-1"(p, term) {
    return byIndex(p, term, "m.marks_1 @> $3::int4[]", [piecesOf(term).map((x) => blind(siteHash, x))]);
  },
  async "blind-c"(p, term) {
    // A piece has another mark in every conversation: the message must hold one of them, for each piece.
    const each = piecesOf(term).map((x) => p.conversations.map((id) => blind(hashKeys.get(id), x)));
    // (Postgres cannot guess how few rows such a list finds and would read the table: for this statement it is told to use the index.)
    await c.query("set enable_seqscan = off");
    await c.query("set enable_indexscan = off");
    try { return await byIndex(p, term, each.map((_, k) => `m.marks_c && $${k + 3}::int4[]`).join(" and "), each); }
    finally { await c.query("reset enable_seqscan"); await c.query("reset enable_indexscan"); }
  },
};
async function byIndex(p, term, match, given) {
  const hits = [];
  let before = null;
  for (;;) {
    const { rows } = await c.query(`select ${LIST}, m.sealed from messages_a m where m.conversation_id = any($1::uuid[]) and ${match} and ($2::timestamptz is null or m.created_at < $2) order by m.created_at desc, m.conversation_id desc, m.seq desc limit ${LIMIT * 2}`, [p.conversations, before, ...given]);
    for (const r of rows) {
      opened++;
      if (holds(openRow(r), term) && hits.push(r) === LIMIT) return hits;
    }
    if (rows.length < LIMIT * 2) return hits;
    before = rows.at(-1).created_at;
  }
}

const TERMS = [["a common word", wordAt("zh", 40)], ["a rare word", wordAt("zh", 6000)], ["a phrase in 1 of 5,000", PLANTED], ["nowhere", "鹦鹉螺魑"], ["an English word", wordAt("en", 900)], ["part of one", wordAt("en", 900).slice(1)], ["one character", "茶"]];
console.log(`\nmilliseconds, quickest / median of the runs (hits shown; a way that finds other messages than plain is marked !)`);
console.log(`${"".padEnd(34)}${Object.keys(ways).map((w) => w.padStart(22)).join("")}   rows opened by scan, of it opening ms`);
for (const p of PEOPLE) {
  for (const [what, term] of TERMS) {
    const line = [];
    let truth = null, note = "";
    for (const [way, find] of Object.entries(ways)) {
      const runs = p.rows > 50_000 ? 3 : 9;
      const ms = [];
      let hits = [];
      opened = 0;
      openMs = 0;
      for (let k = 0; k < runs; k++) {
        const from = performance.now();
        hits = await find(p, term);
        ms.push(performance.now() - from);
      }
      if (way === "scan") note = `${Math.round(opened / runs)}, ${round(openMs / runs)}`;
      ms.sort((a, b) => a - b);
      const found = hits.map((r) => `${r.conversation_id}/${r.seq}`).join();
      truth ??= found;
      line.push(`${round(ms[0])} / ${round(ms[Math.floor(runs / 2)])} (${hits.length}${found === truth ? "" : "!"})`.padStart(22));
    }
    console.log(`${`${p.label}  ${what}`.padEnd(34)}${line.join("")}   ${note}`);
  }
}
// What the third person's searches ask of the database, once, without running time: which index each way uses.
const plan = async (label, sql, values) => {
  const { rows } = await c.query(`explain (analyze, buffers, summary, timing off) ${sql}`, values);
  console.log(`\n${label}\n${rows.map((r) => `  ${r["QUERY PLAN"].replace(/'\{[^']{80,}'/g, "'{…}'").replace(/[A-Za-z0-9+/=-]{300,}/g, "…").slice(0, 170)}`).slice(0, 14).join("\n")}`);
};
const big = PEOPLE[2];
await plan("plain, the rare word", `select ${LIST} from messages_plain m where m.conversation_id = any($1::uuid[]) and (m.body ->> 'text') ilike $2 order by m.created_at desc limit 51`, [big.conversations, `%${TERMS[1][1]}%`]);
await plan("blind-1, the rare word", `select ${LIST} from messages_a m where m.conversation_id = any($1::uuid[]) and m.marks_1 @> $2::int4[] order by m.created_at desc limit 102`, [big.conversations, `{${piecesOf(TERMS[1][1]).map((x) => blind(siteHash, x)).join(",")}}`]);
const own = piecesOf(TERMS[1][1]).map((x) => big.conversations.map((id) => blind(hashKeys.get(id), x)));
await plan("blind-c, the rare word", `select ${LIST} from messages_a m where m.conversation_id = any($1::uuid[]) and ${own.map((_, k) => `m.marks_c && $${k + 2}::int4[]`).join(" and ")} order by m.created_at desc limit 102`, [big.conversations, ...own]);
await c.end();
if (!process.argv.includes("--keep")) await dropDatabase(NAME);
