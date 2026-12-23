-- Up Migration
-- The replies a model's vendor refused for their content (agent_runs.error 'content_refused'): every later reply of that Agent there asks for
-- them, on its own route, to leave out what was refused (agents/context.ts `refusedThere`). Nearly every conversation has none, and then
-- the question reads an empty corner of this index and nothing else.
create index agent_runs_content_refused_idx on agent_runs (agent_id, conversation_id, route, created_at)
  where purpose = 'reply' and status = 'failed' and error = 'content_refused';

-- Down Migration
drop index agent_runs_content_refused_idx;
