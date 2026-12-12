-- Up Migration
-- A reply's own estimates and counts. Null throughout the run, also when the worker went away after settlement, and
-- again after thirty days. There is no work to resume and nothing to backfill.
alter table agent_runs add column diagnostics jsonb;
create index agent_runs_diagnostics_expiry on agent_runs (finished_at) where diagnostics is not null;

-- The erasure list is also applied after a restore. Touch even a recent run whose record has not arrived yet: a writer
-- that read before this transaction committed can update only the row version it settled. Whichever update takes the
-- row first, the erasure wins. An older run is already past the writer's cut-off.
create function clear_erased_run_diagnostics() returns trigger language plpgsql as $$
begin
  update agent_runs set diagnostics = null
    where owner_id = new.principal_id and purpose = 'reply'
      and (diagnostics is not null or finished_at is null or finished_at > now() - interval '30 days');
  return new;
end;
$$;
create trigger erase_run_diagnostics after insert on erasures for each row execute function clear_erased_run_diagnostics();

-- A conversation or account cannot be deleted under a run (011, RESTRICT). If an erasure keeps a run by moving
-- it to a tombstone, its record must not move with it. Ordinary updates of the run never fire this trigger.
create function clear_reassigned_run_diagnostics() returns trigger language plpgsql as $$
begin
  new.diagnostics := null;
  return new;
end;
$$;
create trigger reassign_run_diagnostics before update of owner_id, conversation_id, agent_id on agent_runs
  for each row when (old.owner_id is distinct from new.owner_id or old.conversation_id is distinct from new.conversation_id or old.agent_id is distinct from new.agent_id)
  execute function clear_reassigned_run_diagnostics();

-- Down Migration
drop trigger reassign_run_diagnostics on agent_runs;
drop function clear_reassigned_run_diagnostics();
drop trigger erase_run_diagnostics on erasures;
drop function clear_erased_run_diagnostics();
alter table agent_runs drop column diagnostics;
