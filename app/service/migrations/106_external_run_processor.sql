-- Up Migration
-- External Agents (wiring 2026-12-08, EI-10; design 2026-12-01 revision 4, §3.5): who processed each external run. Written by the
-- External hub when the run is accepted (agents/external/hub.ts `accept`), from its Agent's latest self-check read
-- (`external_agents.processor`), '' when that was unread; the owner's `via` of the run's reply reads it (messages/read.ts), so a
-- processor read later is never shown for a run it did not process. Null: a run never accepted, or accepted before this column (its
-- `via` reads the Agent's processor, as before).
alter table agent_runs add column processor text;

-- Down Migration
-- (Every external run's recorded processor is dropped: the owner's `via` of an external reply then names the Agent's CURRENT processor.)
alter table agent_runs drop column processor;
