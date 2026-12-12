-- Up Migration
-- The first picture (design 2026-12-13). At most one request or invitation per Agent. A greeting has no owner message: zero is
-- its own place, before the first real message. Nobody can ask for a redraw of zero. The ledger, its unique key and the money
-- on it are otherwise exactly those of a picture its owner asked for in chat.
alter table image_generations add column greeting boolean not null default false;
alter table image_generations drop constraint image_generations_trigger_seq_check;
alter table image_generations add constraint image_generations_trigger_seq_check
  check ((not greeting and trigger_seq > 0) or (greeting and trigger_seq = 0 and n = 1));

create table agent_first_looks (
  agent_id uuid primary key references principals (id) on delete cascade,
  status text not null check (status in ('waiting', 'offered', 'drawing', 'done', 'failed', 'no_points', 'model_cannot_draw', 'unavailable', 'not_set', 'superseded')),
  points text,
  offer_seq bigint check (offer_seq > 0),
  run_id uuid references agent_runs (id) on delete cascade,
  check (status <> 'offered' or (offer_seq is not null and points is not null)),
  check (status <> 'drawing' or (run_id is not null and points is not null))
);
create unique index agent_first_looks_drawing on agent_first_looks (run_id) where status = 'drawing';

-- Down Migration
-- A record at zero can be a charge. Never throw one away or give it somebody else's message number to make the old check fit.
do $$
begin
  if exists (select 1 from image_generations where trigger_seq = 0)
    or exists (select 1 from agent_first_looks where status = 'drawing') then
    raise exception '129 Down refused: a greeting picture is recorded or a first picture is still in progress';
  end if;
end $$;

drop table agent_first_looks;
alter table image_generations drop constraint image_generations_trigger_seq_check;
alter table image_generations drop column greeting;
alter table image_generations add constraint image_generations_trigger_seq_check check (trigger_seq > 0);
