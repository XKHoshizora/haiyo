-- Up Migration
-- Who may be told what (docs/design/2026-12-23-who-may-be-told.md, src/memory/permits.ts). What the owner said is kept with the person it names,
-- in their own words: 「我的行程」 also means trips not written down yet, so it is the sentence that is kept and not a list of notes. A table of
-- its own, not a kind of note: about twenty places read notes, and none of them may meet a permission by accident. One sentence may speak of
-- two friends or two matters (「行程可以告诉小林，工资可以告诉阿澈」), so what this permission is about stands beside it: `called`, the person as the
-- owner called them there, and `matter`, the piece of the sentence that says what. `created_at` is when the owner said it, not when it was
-- written here: of two things they said the later one counts.
create table tell_permits (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references principals (id) on delete cascade,
  person_id uuid not null references principals (id) on delete cascade,
  called text not null check (called <> ''),
  matter text not null check (matter <> ''),
  words text not null check (words <> ''),
  created_at timestamptz not null,
  check (owner_id <> person_id)
);
create index tell_permits_owner_idx on tell_permits (owner_id, person_id);
create index tell_permits_person_idx on tell_permits (person_id);
-- What the judgement model said of one note under one permission: whether everything in it falls within what was allowed. It counts for that very
-- version of the note (its `updated_at`), so whatever writes the note again, an older version of the service included, ends it.
create table permit_notes (
  permit_id uuid not null references tell_permits (id) on delete cascade,
  note_id uuid not null references owner_notes (id) on delete cascade,
  note_version timestamptz not null,
  covers boolean not null,
  primary key (permit_id, note_id)
);
create index permit_notes_note_idx on permit_notes (note_id);
-- When the owner last said that this note is not for others: a permission given before that does not reach it. Null for every note there is
-- now: every permission is given after anything that was said of them.
alter table owner_notes add column kept_at timestamptz;

-- Down Migration
alter table owner_notes drop column kept_at;
drop table permit_notes;
drop table tell_permits;
