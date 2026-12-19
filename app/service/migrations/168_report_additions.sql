-- Up Migration
-- The routes check each submission. The material an operator reads can now include several full notes.
alter table agent_reports drop constraint agent_reports_note_check;
alter table look_reports drop constraint look_reports_note_check;

-- Down Migration
-- Let validation refuse the rollback if either table has a longer note. Never trim evidence.
alter table agent_reports add constraint agent_reports_note_check check (char_length(note) <= 500);
alter table look_reports add constraint look_reports_note_check check (char_length(note) <= 500);
