-- Up Migration
-- What stood beside the locked words and gave them away or needed them open (docs/design/2026-12-23-sealed-at-rest.md): the names an
-- ask remembers, the text a running timer is told apart by, and hashes of words, which can be guessed at.

-- An ask's record (src/errands/askback.ts) holds the names its owner typed and those they were matched with. It stood in the key, which is
-- found by its letters. It has a column of its own now, which the service locks like any other words, and the key is the instruction's id
-- alone. The records there are move with it, still open: the job that locks what is open (src/words/job.ts) finds them.
alter table errand_marks add column record text;
create function pg_temp.asked(written text) returns text language plpgsql as $$
begin
  return convert_from(decode(rpad(translate(written, '-_', '+/'), (length(written) + 3) / 4 * 4, '='), 'base64'), 'UTF8');
-- (One that cannot be read never could be: an ask without a record is put again.)
exception when others then
  return null;
end
$$;
insert into errand_marks (key, at, record)
select 'errand-ask:' || r.ask, r.at, r.record
  from (select split_part(key, ':', 2) as ask, min(at) as at, pg_temp.asked(string_agg(split_part(key, ':', 4), '' order by split_part(key, ':', 3)::int)) as record
          from errand_marks where key ~ '^errand-ask:[^:]+:[0-9]{1,6}:' group by 1) r
 where r.record is not null;
delete from errand_marks where key ~ '^errand-ask:[^:]+:';
drop function pg_temp.asked(text);
create index errand_marks_record_open_words on errand_marks ((0)) where public.words_open(record);

-- What a timer does is locked, and two locked texts are never equal: that no two of one ask run at one rule for one thing is held by a hash
-- of it, made with a key (src/words/lock.ts `keyed`). A timer from before has none: src/agents/timers/store.ts compares the words themselves,
-- under a lock, and this index only stands behind it.
alter table agent_timers add column what_mac text;
drop index agent_timers_one_per_ask;
create unique index agent_timers_one_per_ask on agent_timers (agent_id, conversation_id, said_seq, rule, what_mac) where said_seq is not null and state in ('on', 'paused');

-- Hashes of words get the same key. What is there stays valid and is hashed again by the job, which finds it by these two.
alter table external_desk_turns drop constraint external_desk_turns_hash_check;
create index messages_plain_fingerprint on messages ((0)) where client_fingerprint ~ '^[0-9a-f]{64}$';
create index external_desk_turns_plain_hash on external_desk_turns ((0)) where hash ~ '^[0-9a-f]{64}$';

-- Down Migration
-- Refused once words are locked, as 177's: the code it leads back to cannot open them.
do $$
declare
  held bigint := public.words_locked();
begin
  if held > 0 then
    raise exception '179 Down refused: % stored values are locked, and the code before 177 cannot open them', held;
  end if;
end $$;
-- The records go: the code before this reads them out of the keys, and an ask without one is put again. A hash made with a key cannot be made
-- plain again: a message or a turn at the desk that is sent once more is then refused as another one, never stored twice.
drop index external_desk_turns_plain_hash;
drop index messages_plain_fingerprint;
alter table external_desk_turns add constraint external_desk_turns_hash_check check (hash ~ '^[0-9a-f]{64}$') not valid;
drop index agent_timers_one_per_ask;
alter table agent_timers drop column what_mac;
create unique index agent_timers_one_per_ask on agent_timers (agent_id, conversation_id, said_seq, rule, what) where said_seq is not null and state in ('on', 'paused');
drop index errand_marks_record_open_words;
delete from errand_marks where key like 'errand-ask:%';
alter table errand_marks drop column record;
