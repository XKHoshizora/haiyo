-- Up Migration
-- A text and the need to judge it commit together. While a worker is looking, judge_at is the end of its lease. The reservation
-- is made once for this message even if that worker dies, and judged_seq advances only with the result. The old callback may
-- never have been delivered; find those texts once here, so a normal pass need only look in the short due index.
alter table agent_groups add column judge_at timestamptz, add column judge_reserved boolean not null default false;
update agent_groups g set judge_at = now(), turn_at = null
 where not g.fused and exists (
   select 1 from messages m where m.conversation_id = g.conversation_id and m.kind = 'text' and m.seq > g.judged_seq);
create index agent_groups_judge_due_idx on agent_groups (judge_at) where judge_at is not null;

-- Down Migration
do $$
begin
  if exists (select 1 from agent_groups where judge_at is not null) then
    raise exception '129 cannot be undone with an Agent group judgement pending';
  end if;
end $$;
alter table agent_groups drop column judge_at, drop column judge_reserved;
