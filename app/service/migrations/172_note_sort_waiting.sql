-- Up Migration
-- A note nobody could judge is not a note judged private (memory/waiting.ts). While the judgement model does not answer, a new note goes into
-- the vault as before, and this says that it is there only for that: the note's own `updated_at` as that write left it. It holds only while
-- the two are still the same, so any later write that does not say otherwise — the owner's edit or lock, or the version of the service
-- before this one, which knows nothing of the column — ends it, and the note then stays in the vault. Null for every note there is now:
-- which of them were never judged is not known, so they stay as they are.
alter table owner_notes add column sort_waiting_at timestamptz;
alter table agent_notes add column sort_waiting_at timestamptz;
-- What the sweep looks for every quarter of an hour: nearly always nothing.
create index owner_notes_sort_waiting_idx on owner_notes (created_at) where sort_waiting_at is not null;
create index agent_notes_sort_waiting_idx on agent_notes (created_at) where sort_waiting_at is not null;

-- Down Migration
drop index agent_notes_sort_waiting_idx;
drop index owner_notes_sort_waiting_idx;
alter table agent_notes drop column sort_waiting_at;
alter table owner_notes drop column sort_waiting_at;
