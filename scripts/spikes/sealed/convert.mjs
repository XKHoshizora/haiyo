// Moving what is there over, while the site runs: a table of plain messages sealed in batches of 1,000 by one worker, with another
// connection reading and writing messages all the while, as people do. Then the master key changed. From app/service:
//   node ../../scripts/spikes/sealed/convert.mjs [rows = 100000]
import { randomBytes, randomUUID } from "node:crypto";
import { aadOf, connect, dropDatabase, makeDatabase, open, round, seal, textOf } from "./lib.mjs";

const ROWS = Number(process.argv[2] ?? 100_000);
const NAME = "mai_sealed_convert";
const conversations = Array.from({ length: Math.ceil(ROWS / 250) }, () => randomUUID());
const keys = new Map(conversations.map((id) => [id, randomBytes(32)]));
await makeDatabase(NAME);
const worker = await connect(NAME), site = await connect(NAME);
await worker.query("create extension if not exists pg_trgm");
await worker.query("create table messages (id bigint generated always as identity primary key, conversation_id uuid not null, seq bigint not null, body jsonb not null, sealed bytea, created_at timestamptz not null default now(), unique (conversation_id, seq))");
for (let i = 0; i < ROWS; i += 2000) {
  const at = Array.from({ length: Math.min(2000, ROWS - i) }, (_, k) => i + k);
  await worker.query("insert into messages (conversation_id, seq, body) select c, s, jsonb_build_object('text', t) from unnest($1::uuid[], $2::bigint[], $3::text[]) u(c, s, t)", [at.map((n) => conversations[n % conversations.length]), at.map((n) => Math.floor(n / conversations.length) + 1), at.map(textOf)]);
}
await worker.query("create index messages_trgm on messages using gin ((body ->> 'text') gin_trgm_ops)");
await worker.query("vacuum analyze messages");
const size = async () => (await worker.query("select pg_table_size('messages') as t, pg_relation_size('messages_trgm') as g")).rows.map((r) => `table ${round(r.t / 1048576)} MB, trigram index ${round(r.g / 1048576)} MB`)[0];
console.log(`${ROWS} messages. Before: ${await size()}`);

/** What the site does meanwhile: a page read and a message in, again and again; its times. The reader takes either kind of row. */
let going = true;
let n = 1_000_000;
const reads = [], writes = [];
const live = async () => {
  while (going) {
    const id = conversations[n % conversations.length];
    let from = performance.now();
    const { rows } = await site.query("select seq, body, sealed from messages where conversation_id = $1 order by seq desc limit 50", [id]);
    for (const r of rows) if ((r.sealed ? open(r.sealed, keys.get(id), aadOf(id, r.seq)) : r.body.text).length === 0) throw new Error("a message was lost");
    reads.push(performance.now() - from);
    from = performance.now();
    const seq = n++, text = textOf(seq);
    await site.query("insert into messages (conversation_id, seq, body, sealed) values ($1, $2, '{}', $3)", [id, seq, seal(text, keys.get(id), aadOf(id, seq))]);
    writes.push(performance.now() - from);
    await new Promise((r) => setTimeout(r, 20));
  }
};
const mid = (l, p = 0.5) => round([...l].sort((a, b) => a - b)[Math.floor(l.length * p)]);
const alone = live();
await new Promise((r) => setTimeout(r, 6000));
going = false;
await alone;
console.log(`the site alone: a page ${mid(reads)} ms (p95 ${mid(reads, 0.95)}), a message in ${mid(writes)} ms (p95 ${mid(writes, 0.95)})`);
reads.length = writes.length = 0;
going = true;
const beside = live();

const started = performance.now();
let last = "0", moved = 0;
for (;;) {
  const { rows } = await worker.query("select id, conversation_id, seq, body from messages where id > $1 and sealed is null order by id limit 1000", [last]);
  if (rows.length === 0) break;
  last = rows.at(-1).id;
  // A row somebody changed since it was read is left for the next round: the body it had is asked for again in the update.
  const done = await worker.query("update messages m set sealed = u.sealed, body = m.body - 'text' from unnest($1::bigint[], $2::bytea[], $3::jsonb[]) u(id, sealed, was) where m.id = u.id and m.sealed is null and m.body = u.was", [
    rows.map((r) => r.id), rows.map((r) => seal(r.body.text, keys.get(r.conversation_id), aadOf(r.conversation_id, r.seq))), rows.map((r) => JSON.stringify(r.body)),
  ]);
  moved += done.rowCount;
}
const seconds = (performance.now() - started) / 1000;
going = false;
await beside;
console.log(`moved ${moved} rows in ${round(seconds)} s: ${Math.round(moved / seconds)} a second, the trigram index still kept up`);
console.log(`the site meanwhile: a page ${mid(reads)} ms (p95 ${mid(reads, 0.95)}), a message in ${mid(writes)} ms (p95 ${mid(writes, 0.95)})`);
console.log(`plain rows left: ${(await worker.query("select count(*)::int as n from messages where body ? 'text' or sealed is null")).rows[0].n}`);
const { rows: sample } = await worker.query("select id, conversation_id, seq, sealed from messages where id % $1 = 0 and id <= $2", [Math.max(1, Math.floor(ROWS / 1000)), ROWS]);
console.log(`opened again and compared: ${sample.filter((r) => open(r.sealed, keys.get(r.conversation_id), aadOf(r.conversation_id, r.seq)) === textOf(Number(r.id) - 1)).length}/${sample.length}`);
// The old words are still in the table's dead rows and in the index until these are written anew.
console.log(`after: ${await size()}`);
let from = performance.now();
await worker.query("drop index messages_trgm");
// (What the server itself says of it: a row changed too lately for somebody's open snapshot is carried over, with its old words.)
const said = [];
worker.on("notice", (n) => said.push(`${n.message} ${n.detail ?? ""}`));
await worker.query("vacuum (full, verbose) messages");
console.log(said.filter((l) => /row versions/.test(l)).map((l) => `  the server: ${l.replace(/\s+/g, " ").slice(0, 260)}`).join("\n"));
const { rows: holders } = await worker.query("select state, backend_type, backend_xmin is not null as holds, count(*)::int as n from pg_stat_activity where datname = current_database() group by 1, 2, 3");
console.log(`  who is in this database: ${JSON.stringify(holders)}`);
console.log(`index dropped and the table written anew in ${round((performance.now() - from) / 1000)} s (locked for that long): table ${round((await worker.query("select pg_table_size('messages') as t")).rows[0].t / 1048576)} MB`);

// `vacuum full` carries over every row whose change is younger than the oldest transaction still open anywhere on the server, another
// database's included: the plain words then outlive the rewriting, and nothing fails. The live rows copied into a new table leave them.
said.length = 0;
await worker.query("create table messages_new as select * from messages");
await worker.query("vacuum (verbose) messages_new");
console.log(`copied into a new table instead: ${round((await worker.query("select pg_table_size('messages_new') as t")).rows[0].t / 1048576)} MB; the server: ${said.join(" ").match(/\d+ are dead but not yet removable/)?.[0]}`);

// The master key changed: only the wrapped data keys are written again.
const old = randomBytes(32), next = randomBytes(32), many = 100_000;
await worker.query("create table data_keys (owner uuid primary key, version int not null, wrapped bytea not null)");
for (let i = 0; i < many; i += 5000) {
  const ids = Array.from({ length: 5000 }, () => randomUUID());
  await worker.query("insert into data_keys select o, 1, w from unnest($1::uuid[], $2::bytea[]) u(o, w)", [ids, ids.map((id) => seal(randomBytes(32).toString("base64"), old, Buffer.from(id)))]);
}
from = performance.now();
for (let done = 0; ; ) {
  const { rows } = await worker.query("select owner, wrapped from data_keys where version = 1 limit 5000");
  if (rows.length === 0) break;
  await worker.query("update data_keys d set wrapped = u.w, version = 2 from unnest($1::uuid[], $2::bytea[]) u(o, w) where d.owner = u.o", [rows.map((r) => r.owner), rows.map((r) => seal(open(r.wrapped, old, Buffer.from(r.owner)), next, Buffer.from(r.owner)))]);
  done += rows.length;
}
console.log(`the master key changed: ${many} data keys wrapped anew in ${round((performance.now() - from) / 1000)} s; their table ${round((await worker.query("select pg_total_relation_size('data_keys') as t")).rows[0].t / 1048576)} MB; no message touched`);
await worker.end();
await site.end();
await dropDatabase(NAME);
