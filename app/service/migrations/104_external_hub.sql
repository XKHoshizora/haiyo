-- Up Migration
-- External Agents (design 2026-12-01 revision 4, §2.4, §4.2, §4.4; task S2, the External hub). What an external run's post and its
-- deadlines need that 103 does not hold, nothing switched on:
--  - `external_mark`: a GROUP run's mark (agents/runtime/prompt.ts `newMark`), drawn by its plan and written with its admission (the shared
--    admission step, agents/port-impl.ts), so its post strips it from the reply whichever process posts it (carried K4: the mark survives a
--    restart). An in-site run's mark lives in its call alone and is never stored: null on every in-site run (the check).
--  - `may_ask`: whether the run's reply may be offered `ask_agent` (`mayAsk`, decided at preparation, §4.4), written with its admission
--    for the run token's tools (M1). Null on every in-site run.
--  - The outcome a deadline stores (§2.4's table, `outcome_at_deadline`): `agent_offline` (failed), `agent_no_answer` (failed), `waiting`
--    (cancelled, its calls one 留言).
alter table agent_runs
  add column external_mark text,
  add column may_ask boolean;
alter table agent_runs
  add constraint agent_runs_external_state check (producer = 'external' or (external_mark is null and may_ask is null)),
  add constraint agent_runs_deadline_outcomes check (outcome_at_deadline is null or outcome_at_deadline in ('agent_offline', 'agent_no_answer', 'waiting'));

-- Down Migration
-- (Every external run's stored mark and `mayAsk` are lost: a group run admitted but not yet posted is posted without its mark — refused
-- by `postAsAgent` — and its deadline ends it. The deadline outcomes are no longer checked.)
alter table agent_runs
  drop constraint agent_runs_deadline_outcomes,
  drop constraint agent_runs_external_state;
alter table agent_runs
  drop column may_ask,
  drop column external_mark;
