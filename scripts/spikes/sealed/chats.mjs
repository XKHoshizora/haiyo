// Which index the walk back through somebody's chats needs (docs/design/2026-12-23-sealed-at-rest.md, Search). Asked of a table of locked
// messages: `small` has 1,000 of them in 10 chats, `large` 100,000 in 100 (half of them in one), `late` came last into a chat of 60,000; the
// rest is other people's. From app/service: node ../../scripts/spikes/sealed/chats.mjs [rows of the whole table, 300000]
// Its tables are unlogged, so that nothing of it goes to the server's log, and its database is dropped at the end.
import { randomBytes, randomUUID } from "node:crypto";
import { connect, dropDatabase, makeDatabase, round } from "./lib.mjs";

const TOTAL = Number(process.argv[2] ?? 300_000);
const NAME = "mai_sealed_chats";
await makeDatabase(NAME);
const c = await connect(NAME);
await c.query("set client_min_messages = warning");
await c.query("drop table if exists memberships, messages");
await c.query(`create unlogged table messages (id bigint generated always as identity primary key, conversation_id uuid not null, seq bigint not null,
  sender_id uuid not null, kind text not null, body jsonb not null, created_at timestamptz not null, unique (conversation_id, seq))`);
await c.query("create unlogged table memberships (conversation_id uuid not null, principal_id uuid not null, joined_seq bigint not null, left_seq bigint)");

const chat = (person, rows, joined = 0) => ({ id: randomUUID(), person, rows, joined });
const people = { small: randomUUID(), large: randomUUID(), late: randomUUID(), other: randomUUID() };
const chats = [
  ...Array.from({ length: 10 }, () => chat("small", 100)),
  chat("large", 50_000),
  ...Array.from({ length: 99 }, () => chat("large", 505)),
  chat("late", 60_000, 59_900),
];
const taken = chats.reduce((n, x) => n + x.rows, 0);
const left = Math.max(0, TOTAL - taken);
chats.push(...Array.from({ length: 1000 }, () => chat("other", Math.ceil(left / 1000))));
for (const x of chats) await c.query("insert into memberships values ($1, $2, $3, null)", [x.id, people[x.person], x.joined]);

// Every chat spread over the same two years, the table in the order things were said. (A token of 60 to 700 characters.)
const started = Date.now();
const queue = chats.flatMap((x) => Array.from({ length: x.rows }, (_, k) => ({ id: x.id, seq: k + 1, at: (k + Math.random()) / x.rows }))).sort((a, b) => a.at - b.at);
const noise = randomBytes(1 << 16).toString("base64url");
const token = () => `\uFDD0t1.${noise.slice(Math.floor(Math.random() * 50_000)).slice(0, 60 + Math.floor(Math.random() ** 3 * 640))}\uFDD1`;
for (let i = 0; i < queue.length; i += 5000) {
  const part = queue.slice(i, i + 5000);
  await c.query("insert into messages (conversation_id, seq, sender_id, kind, body, created_at) select u.c, u.s, u.c, 'text', jsonb_build_object('text', u.t), timestamptz '2025-01-01' + u.a * interval '700 days' from unnest($1::uuid[], $2::bigint[], $3::float8[], $4::text[]) u(c, s, a, t)", [part.map((r) => r.id), part.map((r) => r.seq), part.map((r) => r.at), part.map(token)]);
}
await c.query("vacuum analyze messages");
await c.query("analyze memberships");
console.error(`(${queue.length} messages in ${Math.round((Date.now() - started) / 1000)} s)`);

const VIS = "join memberships vis on vis.conversation_id = m.conversation_id and vis.principal_id = $1 and vis.left_seq is null and vis.joined_seq < m.seq";
/** The newest rows of all the person's chats in one ordered statement, as the search asks today. */
const whole = `select m.id from messages m ${VIS} order by m.created_at desc, m.conversation_id desc, m.seq desc limit $2`;
/** The newest few of each chat, each read by itself. */
const each = `select m.id from memberships me cross join lateral (select m.* from messages m ${VIS} where m.conversation_id = me.conversation_id order by m.created_at desc, m.seq desc limit $2) m where me.principal_id = $1 and me.left_seq is null`;

const time = async (sql, values) => {
  const ms = [];
  let rows = 0;
  for (let k = 0; k < 7; k++) {
    const from = performance.now();
    rows = (await c.query(sql, values)).rowCount;
    ms.push(performance.now() - from);
  }
  ms.sort((a, b) => a - b);
  return `${round(ms[0])} / ${round(ms[3])} ms, ${rows} rows`;
};
const plan = async (sql, values) => {
  const { rows } = await c.query(`explain (analyze, buffers, summary off, timing off, costs off) ${sql}`, values);
  return rows.map((r) => `      ${r["QUERY PLAN"].slice(0, 190)}`).join("\n");
};
const sets = [
  ["(conversation_id, seq) alone, as it is", null],
  ["and (conversation_id, created_at)", "create index two on messages (conversation_id, created_at)"],
  ["and (conversation_id, created_at, seq)", "create index three on messages (conversation_id, created_at, seq)"],
];
for (const [name, make] of sets) {
  await c.query("drop index if exists two");
  if (make) {
    const from = Date.now();
    await c.query(make);
    const size = (await c.query("select pg_relation_size($1::regclass) as n", [make.split(" ")[2]])).rows[0].n;
    console.log(`\n== ${name}: made in ${round((Date.now() - from) / 1000)} s, ${round(size / 1048576)} MB`);
  } else console.log(`\n== ${name}`);
  await c.query("analyze messages");
  for (const who of ["small", "large", "late"]) {
    const n = who === "large" ? 8 : 200;
    console.log(`  ${who}: all chats in one order ${await time(whole, [people[who], 500])} | each chat's newest ${n} ${await time(each, [people[who], n])}`);
    console.log(await plan(each, [people[who], n]));
  }
}
await c.end();
if (!process.argv.includes("--keep")) await dropDatabase(NAME);
