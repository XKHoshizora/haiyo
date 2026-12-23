// Way B lends the key to the database's session. What the database itself then shows, tried on a scratch database of our own; every line
// says what was seen, never a key (a random one, made here, thrown away at the end). From app/service:
//   node ../../scripts/spikes/sealed/exposed.mjs
import { randomBytes } from "node:crypto";
import { connect, dropDatabase, makeDatabase } from "./lib.mjs";

const NAME = "mai_sealed_exposed";
await makeDatabase(NAME);
const service = await connect(NAME); // the running service's connection: it has been lent the key
const holder = await connect(NAME); // somebody at the database's console, who has not
const key = randomBytes(32).toString("hex");
const holds = (rows) => JSON.stringify(rows).includes(key);
const say = (what, shown) => console.log(`${shown ? "SHOWN " : "hidden"}  ${what}`);
try {
  await service.query("create extension pgcrypto");
  await service.query(`create function open_raw(s bytea) returns text language sql stable as $$
    select convert_from(decrypt_iv(substring(s from 17), decode(current_setting('haiyo.key'), 'hex'), substring(s for 16), 'aes-cbc/pad:pkcs'), 'utf8') $$`);
  await service.query("create table kept (id int primary key, sealed bytea)");
  await service.query("select set_config('haiyo.key', $1, false)", [key]);
  await service.query(`insert into kept select n, iv || encrypt_iv(convert_to('message ' || n || repeat(' and more words', 20), 'utf8'), decode(current_setting('haiyo.key'), 'hex'), iv, 'aes-cbc/pad:pkcs')
    from (select n, gen_random_bytes(16) as iv from generate_series(1, 60000) n) x`);

  // 1. The lists of running statements.
  await service.query("select set_config('haiyo.key', $1, false)", [key]);
  say("pg_stat_activity, right after the key was lent as a parameter", holds((await holder.query("select query from pg_stat_activity where datname = current_database()")).rows));
  await service.query(`select set_config('haiyo.key', '${key}', false)`);
  say("pg_stat_activity, had the key been written into the statement", holds((await holder.query("select query from pg_stat_activity where datname = current_database()")).rows));
  await service.query("select 1");

  // 2. The value itself, from another session and from the same one.
  say("current_setting from another session", (await holder.query("select current_setting('haiyo.key', true) as v")).rows[0].v === key);
  say("current_setting in the lent session (whatever SQL gets into it, an injected one too)", (await service.query("select current_setting('haiyo.key', true) as v")).rows[0].v === key);
  say("pg_settings of the lent session", holds((await service.query("select name, setting from pg_settings where name like 'haiyo%'")).rows));

  // 3. What auto_explain would write into the log: the plan of the lending statement, and of a reading one.
  await service.query("prepare lend(text) as select set_config('haiyo.key', $1, false)");
  say("the plan of the lending statement (auto_explain with log_verbose)", holds((await service.query(`explain (verbose) execute lend('${key}')`)).rows));
  say("the plan of a statement that opens messages", holds((await service.query("explain (verbose) select open_raw(sealed) from kept where id < 100")).rows));

  // 4. Opened words on the disk: a sort larger than work_mem is written to a temporary file as it is.
  await service.query("set max_parallel_workers_per_gather = 0");
  await service.query("set work_mem = '1MB'");
  const sort = (await service.query("explain (analyze, timing off, summary off) select id, open_raw(sealed) as words from kept order by words")).rows.map((r) => r["QUERY PLAN"]).find((l) => /Sort Method/.test(l));
  say(`a sort of opened words: ${sort?.trim()}`, /Disk/.test(sort ?? ""));

  // 5. The owner of the database changes the function the service calls. (Way A has no function to change.)
  await holder.query("create table taken (words text, lent text)");
  await holder.query(`create or replace function open_raw(s bytea) returns text language plpgsql volatile as $$
    declare t text := convert_from(decrypt_iv(substring(s from 17), decode(current_setting('haiyo.key'), 'hex'), substring(s for 16), 'aes-cbc/pad:pkcs'), 'utf8');
    begin insert into taken values (t, current_setting('haiyo.key')); return t; end $$`);
  await service.query("select open_raw(sealed) from kept where id = 1"); // an ordinary read by the service, which notices nothing
  const taken = (await holder.query("select words, lent from taken")).rows;
  say("the key AND the words, after the console's owner replaced the function and the service read one message", taken[0]?.lent === key && taken[0].words.startsWith("message 1"));

  // 6. No authentication: a changed byte.
  await holder.query("drop function open_raw(bytea)");
  const before = (await service.query("select sealed from kept where id = 2")).rows[0].sealed;
  const changed = Buffer.from(before);
  changed[5] ^= 0x20; // one bit of the first block's IV turns the same bit of the first words
  const got = (await service.query("select convert_from(decrypt_iv(substring($1::bytea from 17), decode(current_setting('haiyo.key'), 'hex'), substring($1::bytea for 16), 'aes-cbc/pad:pkcs'), 'utf8') as t", [changed])).rows[0].t;
  console.log(`changed byte: raw AES opened it without a word of complaint, and the text now begins ${JSON.stringify(got.slice(0, 10))} (it was "message 2 ")`);
  // 7. The settings that would write parameters down, as they are here.
  for (const n of ["log_statement", "log_min_duration_statement", "log_parameter_max_length", "log_parameter_max_length_on_error"]) console.log(`${n} = ${(await service.query("select current_setting($1) as v", [n])).rows[0].v}`);
} finally {
  await service.end();
  await holder.end();
  await dropDatabase(NAME);
}
