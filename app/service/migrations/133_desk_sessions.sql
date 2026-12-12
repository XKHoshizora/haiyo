-- Up Migration
-- A native window may have no transcript yet, and the first turn after a topic notice can belong to a much older window.
-- Remember the opener itself. The old topic keeps its association so even a late first turn cannot open another topic.
create table external_desk_sessions (
  agent_id uuid not null references principals(id) on delete cascade,
  connection_id uuid not null references external_connections(id) on delete cascade,
  generation bigint not null,
  topic bigint not null,
  session text not null,
  primary key (agent_id, connection_id, generation, topic),
  unique (agent_id, connection_id, generation, session)
);

-- The reason a stop did not interrupt native work outlives the receipt that finishes the job.
alter table external_desk_jobs add column mixed boolean not null default false;

-- Down Migration
lock table external_desk_sessions, external_desk_jobs in access exclusive mode;
do $$
begin
  if exists (select 1 from external_desk_sessions) or exists (select 1 from external_desk_jobs where mixed) then
    raise exception '133 Down refused: desk session associations or mixed turn notices remain';
  end if;
end $$;
alter table external_desk_jobs drop column mixed;
drop table external_desk_sessions;
