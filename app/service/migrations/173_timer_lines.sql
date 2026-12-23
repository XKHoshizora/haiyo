-- Up Migration
-- A timer is made from every line its owner asked for it in, not from the newest alone (agents/timers/exchange.ts): 「每天讲个睡前故事，主角是小兔子」
-- 「几点？」 「八点半」. `said` holds those lines, oldest first, and `said_seqs` where each of them stands, in the same order; `said_seq` is the
-- last of them. Any of them taken back stops the timer, and its note is shown only to who could read them all. Null (a row written before
-- this): `said_seq` alone.
alter table agent_timers add column said_seqs bigint[];
-- Two things asked for at one time in one message are two timers, so what is to be done is part of what makes one the same.
drop index agent_timers_one_per_ask;
create unique index agent_timers_one_per_ask on agent_timers (agent_id, conversation_id, said_seq, rule, what) where said_seq is not null and state in ('on', 'paused');

-- Down Migration
-- The code before 173 holds one running timer per message and rule: of two, the later one stops.
update agent_timers t set state = 'stopped', why = 'owner', next_at = null, changed_at = now()
 where t.state in ('on', 'paused') and t.said_seq is not null
   and exists (select 1 from agent_timers o where o.agent_id = t.agent_id and o.conversation_id = t.conversation_id and o.said_seq = t.said_seq
                                              and o.rule = t.rule and o.state in ('on', 'paused') and o.n < t.n);
drop index agent_timers_one_per_ask;
create unique index agent_timers_one_per_ask on agent_timers (agent_id, conversation_id, said_seq, rule) where said_seq is not null and state in ('on', 'paused');
alter table agent_timers drop column said_seqs;
