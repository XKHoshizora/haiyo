-- Up Migration
-- Which version of a note an Agent's mention of it was made from: the note's exact `updated_at` as the one call read it (memory/write.ts
-- `exactTs`). The words are shown only while the note still has it (memory/digest-read.ts): an undo puts an earlier time back, so "changed
-- since" cannot be told by a later one. Null (a row written before this): cannot be proved, so its words are no longer shown.
alter table lesson_digest_items add column version text;

-- Down Migration
alter table lesson_digest_items drop column version;
