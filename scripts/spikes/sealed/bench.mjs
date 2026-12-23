// The daily work of a chat, on four ways of keeping a message: as today (plain, with the trigram index), A (the service seals), and B (the
// database opens with a key lent to the session) with raw AES and with PGP. `ain` is A in place: the sealed text stands inside the body where
// the text stood, and one place opens every row (lib.mjs `openAll`). From app/service:
//   node ../../scripts/spikes/sealed/bench.mjs <rows> [plain,a,ain,braw,bpgp] [--no-trigram]
// (--no-trigram: for the million rows on a disk with little room. No page reads that index; only the insert into `plain` looks cheaper.)
// Every conversation has 250 messages, their rows scattered over the table as they are when many talk at once. One connection, one
// statement at a time. The ways take turns inside each measurement (plain, A, B, plain, A, B, …), so that whatever else the machine does
// falls on all of them alike; `quiet` is the 10th of a hundred, the time when nothing else was in the way.
import { randomBytes, randomUUID } from "node:crypto";
import { aadOf, connect, dropDatabase, makeDatabase, open, openAll, random, round, seal, sealInPlace, textOf } from "./lib.mjs";

const ROWS = Number(process.argv[2] ?? 100_000);
const WAYS = (process.argv[3] ?? "plain,a,ain,braw,bpgp").split(",");
const TRIGRAM = !process.argv.includes("--no-trigram");
const PER = 250;
const CONVERSATIONS = Math.ceil(ROWS / PER);
const NAME = "mai_sealed_bench";
const BATCH = 2000;
const master = randomBytes(32);

await makeDatabase(NAME);
const c = await connect(NAME);
await c.query("create extension if not exists pg_trgm");
await c.query("create extension if not exists pgcrypto");
await c.query("set client_min_messages = warning");
// B: the key is a value of the session, lent as a parameter. (A text setting: raw AES needs its bytes, PGP takes the text itself.)
await c.query("select set_config('haiyo.key', $1, false)", [master.toString("hex")]);
await c.query(`create or replace function lock_raw(t text) returns bytea language sql volatile parallel safe as $$
  select iv || encrypt_iv(convert_to(t, 'utf8'), decode(current_setting('haiyo.key'), 'hex'), iv, 'aes-cbc/pad:pkcs') from (select gen_random_bytes(16) as iv offset 0) x $$`);
await c.query(`create or replace function open_raw(s bytea) returns text language sql stable parallel safe as $$
  select convert_from(decrypt_iv(substring(s from 17), decode(current_setting('haiyo.key'), 'hex'), substring(s for 16), 'aes-cbc/pad:pkcs'), 'utf8') $$`);
await c.query(`create or replace function lock_pgp(t text) returns bytea language sql volatile parallel safe as $$
  select pgp_sym_encrypt(t, current_setting('haiyo.key'), 'cipher-algo=aes256, s2k-mode=1, compress-algo=0') $$`);
await c.query(`create or replace function open_pgp(s bytea) returns text language sql stable parallel safe as $$ select pgp_sym_decrypt(s, current_setting('haiyo.key')) $$`);

const conversations = Array.from({ length: CONVERSATIONS }, () => randomUUID());
const sender = randomUUID();
/** A: the opened data keys the service holds, one for each conversation. */
const keys = new Map(conversations.map((id) => [id, randomBytes(32)]));
const columns = "id bigint generated always as identity primary key, conversation_id uuid not null, seq bigint not null, sender_id uuid not null, kind text not null, body jsonb not null, created_at timestamptz not null default now()";

async function make(way) {
  const from = Date.now();
  await c.query(`create table messages_${way} (${columns}${way === "plain" || way === "ain" ? "" : ", sealed bytea"})`);
  if (way === "a") {
    await c.query("create table conversation_keys (conversation_id uuid primary key, wrapped bytea not null)");
    await c.query("insert into conversation_keys select * from unnest($1::uuid[], $2::bytea[])", [
      conversations,
      conversations.map((id) => seal(keys.get(id).toString("base64"), master, Buffer.from(id))),
    ]);
  }
  for (let first = 0; first < ROWS; first += BATCH) {
    const at = Array.from({ length: Math.min(BATCH, ROWS - first) }, (_, k) => first + k);
    const conv = at.map((i) => conversations[i % CONVERSATIONS]);
    const seq = at.map((i) => Math.floor(i / CONVERSATIONS) + 1);
    const text = at.map(textOf);
    const when = at.map((i) => new Date(1.75e12 + i * 1000));
    if (way === "a") {
      const sealed = at.map((_, k) => seal(text[k], keys.get(conv[k]), aadOf(conv[k], seq[k])));
      await c.query("insert into messages_a (conversation_id, seq, sender_id, kind, body, created_at, sealed) select u.c, u.s, $5, 'text', '{}', u.w, u.b from unnest($1::uuid[], $2::bigint[], $3::timestamptz[], $4::bytea[]) u(c, s, w, b)", [conv, seq, when, sealed, sender]);
    } else {
      const into = way === "plain" || way === "ain" ? ["", "jsonb_build_object('text', u.t)", ""] : [", sealed", "'{}'::jsonb", `, lock_${way.slice(1)}(u.t)`];
      await c.query(`insert into messages_${way} (conversation_id, seq, sender_id, kind, body, created_at${into[0]}) select u.c, u.s, $5, 'text', ${into[1]}, u.w${into[2]} from unnest($1::uuid[], $2::bigint[], $3::timestamptz[], $4::text[]) u(c, s, w, t)`, [conv, seq, when, way === "ain" ? text.map((t, k) => sealInPlace(t, conv[k], keys.get(conv[k]))) : text, sender]);
    }
  }
  await c.query(`create unique index messages_${way}_place on messages_${way} (conversation_id, seq)`);
  await c.query(`create index messages_${way}_created on messages_${way} (created_at desc, conversation_id desc, seq desc)`);
  if (way === "plain" && TRIGRAM) await c.query("create index messages_plain_trgm on messages_plain using gin ((body ->> 'text') gin_trgm_ops)");
  await c.query(`vacuum analyze messages_${way}`);
  console.error(`(${way}: made in ${Math.round((Date.now() - from) / 1000)} s)`);
}

const words = { plain: "m.body ->> 'text' as text", ain: "m.body ->> 'text' as text", a: "m.sealed", braw: "open_raw(m.sealed) as text", bpgp: "open_pgp(m.sealed) as text" };
/** What the service does with A's rows before anybody uses them. */
const opened = (way, rows) => way === "ain" ? openAll(rows, (id) => keys.get(id)) : (way === "a" ? rows.map((r) => ({ ...r, text: open(r.sealed, keys.get(r.conversation_id), aadOf(r.conversation_id, r.seq)) })) : rows);

const draw = random(42);
const anyOf = () => conversations[Math.floor(draw() * CONVERSATIONS)];

/** Each way's `fn` in turn, `times` times: {way: {quiet, median}} in milliseconds. */
async function turns(fn, times, ways = WAYS) {
  const ms = Object.fromEntries(ways.map((w) => [w, []]));
  for (let i = -Math.ceil(times / 10); i < times; i++) {
    for (const way of ways) {
      const from = process.hrtime.bigint();
      await fn(way, i);
      if (i >= 0) ms[way].push(Number(process.hrtime.bigint() - from) / 1e6);
    }
  }
  return Object.fromEntries(ways.map((w) => [w, ms[w].sort((a, b) => a - b)]).map(([w, l]) => [w, `${round(l[Math.floor(l.length * 0.1)])} / ${round(l[Math.floor(l.length / 2)])}`]));
}
const show = (what, by) => console.log(`${what.padEnd(36)} ${WAYS.map((w) => String(by[w] ?? "-").padStart(18)).join("")}`);

for (const way of WAYS) await make(way);

console.log(`${ROWS} rows, ${CONVERSATIONS} conversations. Milliseconds, quiet / median.`);
show("", Object.fromEntries(WAYS.map((w) => [w, w])));
show("a round trip (select 1)", await turns(() => c.query("select 1"), 200));

// The texts were really kept: a thousand rows opened again and compared with what was written.
const right = {};
const size = { table: {}, index: {}, trigram: {} };
for (const way of WAYS) {
  const { rows } = await c.query(`select m.id, m.conversation_id, m.seq, m.created_at, ${words[way]} from messages_${way} m where m.id % $1 = 0 limit 1000`, [Math.max(1, Math.floor(ROWS / 1000))]);
  right[way] = `${opened(way, rows).filter((r) => r.text === textOf((r.created_at.getTime() - 1.75e12) / 1000)).length}/${rows.length}`;
  const s = (await c.query(`select pg_table_size('messages_${way}') as heap, pg_indexes_size('messages_${way}') as indexes, ${way === "plain" && TRIGRAM ? "pg_relation_size('messages_plain_trgm')" : "0"} as trgm`)).rows[0];
  size.table[way] = round(s.heap / 1048576);
  size.trigram[way] = round(s.trgm / 1048576);
  size.index[way] = round((s.indexes - s.trgm) / 1048576);
}
show("opened again and compared", right);
show("table, MB", size.table);
show("ordinary indexes, MB", size.index);
show("trigram index, MB", size.trigram);

const page = (limit) => async (way) => {
  const { rows } = await c.query({
    name: `page-${way}-${limit}`,
    text: `select m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.created_at, ${words[way]} from messages_${way} m where m.conversation_id = $1 and m.seq < $2 order by m.seq desc limit ${limit}`,
    values: [anyOf(), PER + 1],
  });
  if (opened(way, rows).length !== limit) throw new Error("a page of another length");
};
show("a page of 50", await turns(page(50), 300));
if (WAYS.includes("a")) {
  // The same page by a service that holds none of the keys yet: the wrapped key comes with the first row and is opened.
  show("  A, its key not held", await turns(async () => {
    const id = anyOf();
    const { rows } = await c.query({ name: "cold", text: "select m.id, m.conversation_id, m.seq, m.sender_id, m.kind, m.body, m.created_at, m.sealed, case when row_number() over () = 1 then (select k.wrapped from conversation_keys k where k.conversation_id = $1) end as wrapped from messages_a m where m.conversation_id = $1 and m.seq < $2 order by m.seq desc limit 50", values: [id, PER + 1] });
    const key = Buffer.from(open(rows.find((r) => r.wrapped).wrapped, master, Buffer.from(id)), "base64");
    for (const r of rows) open(r.sealed, key, aadOf(r.conversation_id, r.seq));
  }, 300, ["a"]));
}
show("an Agent's context, 200 rows", await turns(page(200), 200));
show("30 conversations, last line", await turns(async (way) => {
  const ids = Array.from({ length: 30 }, anyOf);
  const { rows } = await c.query({ name: `list-${way}`, text: `select x.id as conversation, l.* from unnest($1::uuid[]) x(id) cross join lateral (select m.conversation_id, m.seq, m.sender_id, m.created_at, ${words[way]} from messages_${way} m where m.conversation_id = x.id order by m.seq desc limit 1) l`, values: [ids] });
  if (opened(way, rows).length !== 30) throw new Error("a list of another length");
}, 300));
// (Without waiting for the disk at each commit: here that wait is 18 ms of any insert, the same for every way, and would hide the rest.)
await c.query("set synchronous_commit = off");
let seq = PER;
show("one message in, no disk wait", await turns(async (way, i) => {
  const id = conversations[0], text = textOf(i + 5_000_000);
  seq++;
  if (way === "a") await c.query({ name: "in-a", text: "insert into messages_a (conversation_id, seq, sender_id, kind, body, sealed) values ($1, $2, $3, 'text', '{}', $4) returning id, created_at", values: [id, seq, sender, seal(text, keys.get(id), aadOf(id, seq))] });
  else if (way === "plain" || way === "ain") await c.query({ name: `in-${way}`, text: `insert into messages_${way} (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', $4::text)) returning id, created_at`, values: [id, seq, sender, way === "ain" ? sealInPlace(text, id, keys.get(id)) : text] });
  else await c.query({ name: `in-${way}`, text: `insert into messages_${way} (conversation_id, seq, sender_id, kind, body, sealed) values ($1, $2, $3, 'text', '{}', lock_${way.slice(1)}($4)) returning id, created_at`, values: [id, seq, sender, text] });
}, 400));
await c.end();
await dropDatabase(NAME);
