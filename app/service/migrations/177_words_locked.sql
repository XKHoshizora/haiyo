-- Up Migration
-- What people write is locked where it lies (docs/design/2026-12-23-sealed-at-rest.md; src/words/). This makes the database ready for it:
-- the code before it reads and writes as it did, and nothing here changes a row.
--
-- The keys themselves are never here. For each key the service has started with (its number in `TEXT_KEYS`), one word everybody may know,
-- locked with it: at every start it must open, or the service does not start (src/words/known.ts). And how far the job that locks what is
-- open has come (src/words/job.ts).
create table text_keys (
  number integer primary key check (number between 1 and 9999),
  known text not null,
  made_at timestamptz not null default now(),
  -- When a pass first found no open word in any column: from then on one means that a statement forgot to lock.
  words_done_at timestamptz,
  -- The files: the last one looked at, by its key, in a pass over all of them that is under way; and when the last pass began that left none
  -- unlocked. A later one looks again at what was stored since shortly before that.
  files_after text not null default '',
  files_done_at timestamptz
);

-- The columns where open words were found after that, for the operators' page. A column's name and counts, never what was found.
create table words_found_open (
  place text primary key,
  rows bigint not null check (rows > 0),
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now()
);

-- What "open" means, once, for the indexes below and for whoever asks them. src/words/lock.ts has the same list and the same token
-- (`READABLE_KEYS`, `WHOLE_TOKEN`), and tests/words-list.test.ts holds the two together. Every name is written
-- with its schema: a dump is restored with an empty search path. A key added to the list needs a migration that replaces the function and
-- makes the indexes on JSON columns again.
create function public.words_readable_keys() returns text[] language sql immutable parallel safe as $$
  select array[
    'actorId', 'agentId', 'agentIds', 'changeId', 'conversationId', 'digestId', 'errandId',
    'file', 'friendId', 'id', 'ledgerId', 'memberIds', 'newCreatorId', 'noteId',
    'ownerId', 'ownerIds', 'principalId', 'proposalId', 'senderId', 'speakerId', 'event',
    'kind', 'mime', 'op', 'repeat', 'status', 'type', 'unkept',
    'at', 'expiresAt', 'saidAt', 'version', 'lookOffer'
  ]
$$;

-- A text is open when anything but white space stands beside its whole tokens. (U+FDD0, chr(64976), begins one: a noncharacter, which
-- Unicode keeps for a program's own use.)
create function public.words_open(given text) returns boolean language sql immutable parallel safe as $$
  select case
    when given is null then false
    when strpos(given, chr(64976)) = 0 then given ~ '[^ \t\r\n]'
    else regexp_replace(given, '\uFDD0[tj][0-9]{1,4}\.[A-Za-z0-9_-]{39,}\uFDD1', '', 'g') ~ '[^ \t\r\n]'
  end
$$;

-- A JSON value is open when any string in it is, but one under a key that stays readable (a list's strings stand under the list's key).
create function public.words_open_under(key text, body jsonb) returns boolean language plpgsql immutable parallel safe as $$
declare
  part record;
begin
  case jsonb_typeof(body)
    when 'string' then
      return not (key = any (public.words_readable_keys())) and public.words_open(body #>> '{}');
    when 'array' then
      for part in select value from jsonb_array_elements(body) loop
        if public.words_open_under(key, part.value) then return true; end if;
      end loop;
    when 'object' then
      for part in select e.key, e.value from jsonb_each(body) e loop
        if public.words_open_under(part.key, part.value) then return true; end if;
      end loop;
    else
      null;
  end case;
  return false;
end
$$;
create function public.words_open(body jsonb) returns boolean language sql immutable parallel safe as $$
  select public.words_open_under('', body)
$$;

-- How many stored values are locked, for the Downs of this one and of the two after it, which refuse while there are any. (What the indexes
-- below are on is every locked column.)
create function public.words_locked() returns bigint language plpgsql stable as $$
declare
  place record;
  n bigint;
  held bigint := 0;
begin
  for place in
    select tablename as t, substr(indexname, length(tablename) + 2, length(indexname) - length(tablename) - 1 - length('_open_words')) as c
      from pg_indexes where schemaname = 'public' and indexname like '%\_open\_words'
  loop
    execute format('select count(*) from public.%I where strpos(%I::text, chr(64976)) > 0', place.t, place.c) into n;
    held := held + n;
  end loop;
  return held;
end
$$;

-- Lengths are the service's (its schemas and its cuts, which hold each of these already): a locked text is longer than its words. That a
-- text is there at all stays the column's own to say.
alter table agent_appellations drop constraint agent_appellations_appellation_check, add constraint agent_appellations_appellation_check check (appellation <> '');
alter table agent_hearsay drop constraint agent_hearsay_text_check, add constraint agent_hearsay_text_check check (text <> '');
alter table agent_looks drop constraint agent_looks_description_check;
alter table agent_manners drop constraint agent_manners_text_check, add constraint agent_manners_text_check check (text <> '');
alter table agent_notes drop constraint agent_notes_text_check, add constraint agent_notes_text_check check (text <> '');
alter table agent_timers drop constraint agent_timers_said_check;
alter table agent_timers drop constraint agent_timers_what_check, add constraint agent_timers_what_check check (what <> '');
alter table agents drop constraint agents_owner_appellation_check, add constraint agents_owner_appellation_check check (owner_appellation <> '');
alter table contact_remarks drop constraint contact_remarks_remark_check, add constraint contact_remarks_remark_check check (remark <> '');
alter table conversation_summaries drop constraint conversation_summaries_items_shape, add constraint conversation_summaries_items_shape check (items is null or jsonb_typeof(items) = 'object');
alter table conversation_summaries drop constraint conversation_summaries_text_check, add constraint conversation_summaries_text_check check (text <> '');
alter table image_generations drop constraint image_generations_subject_check;
alter table lesson_digests drop constraint lesson_digests_text_check, add constraint lesson_digests_text_check check (text <> '');
alter table owner_notes drop constraint owner_notes_text_check, add constraint owner_notes_text_check check (text <> '');

-- One index a locked column (src/words/plan.ts `WORDS_PLAN`), of nothing but the rows that have open words: empty when all is well, so
-- asking costs nothing at any size. (The indexed value is a constant: the job wants the rows, in any order.)
create index agent_runs_errand_basis_open_words on agent_runs ((0)) where public.words_open(errand_basis);
create index agent_runs_timed_open_words on agent_runs ((0)) where public.words_open(timed);
create index errands_opening_text_open_words on errands ((0)) where public.words_open(opening_text);
create index errand_reports_text_open_words on errand_reports ((0)) where public.words_open(text);
create index errand_extensions_held_text_open_words on errand_extensions ((0)) where public.words_open(held_text);
create index errand_extensions_held_cited_open_words on errand_extensions ((0)) where public.words_open(held_cited);
create index agents_persona_open_words on agents ((0)) where public.words_open(persona);
create index agents_owner_appellation_open_words on agents ((0)) where public.words_open(owner_appellation);
create index messages_body_open_words on messages ((0)) where public.words_open(body);
create index attachments_name_open_words on attachments ((0)) where public.words_open(name);
create index attachments_made_open_words on attachments ((0)) where public.words_open(made);
create index attachments_preview_open_words on attachments ((0)) where public.words_open(preview);
create index conversations_title_open_words on conversations ((0)) where public.words_open(title);
create index external_waiting_notices_text_open_words on external_waiting_notices ((0)) where public.words_open(text);
create index admin_operations_receipt_open_words on admin_operations ((0)) where public.words_open(receipt);
create index mail_outbox_body_open_words on mail_outbox ((0)) where public.words_open(body);
create index mail_outbox_html_open_words on mail_outbox ((0)) where public.words_open(html);
create index mail_outbox_subject_open_words on mail_outbox ((0)) where public.words_open(subject);
create index owner_notes_text_open_words on owner_notes ((0)) where public.words_open(text);
create index agent_notes_text_open_words on agent_notes ((0)) where public.words_open(text);
create index agent_manners_text_open_words on agent_manners ((0)) where public.words_open(text);
create index lesson_digests_text_open_words on lesson_digests ((0)) where public.words_open(text);
create index memory_changes_ops_open_words on memory_changes ((0)) where public.words_open(ops);
create index conversation_summaries_text_open_words on conversation_summaries ((0)) where public.words_open(text);
create index conversation_summaries_items_open_words on conversation_summaries ((0)) where public.words_open(items);
create index persona_proposals_persona_open_words on persona_proposals ((0)) where public.words_open(persona);
create index persona_proposals_intro_open_words on persona_proposals ((0)) where public.words_open(intro);
create index persona_proposals_field_open_words on persona_proposals ((0)) where public.words_open(field);
create index persona_proposals_appellation_open_words on persona_proposals ((0)) where public.words_open(appellation);
create index persona_proposals_about_open_words on persona_proposals ((0)) where public.words_open(about);
create index persona_proposals_kept_appellation_open_words on persona_proposals ((0)) where public.words_open(kept_appellation);
create index persona_proposals_not_kept_open_words on persona_proposals ((0)) where public.words_open(not_kept);
create index agent_appellations_appellation_open_words on agent_appellations ((0)) where public.words_open(appellation);
create index contact_remarks_remark_open_words on contact_remarks ((0)) where public.words_open(remark);
create index tell_permits_called_open_words on tell_permits ((0)) where public.words_open(called);
create index tell_permits_matter_open_words on tell_permits ((0)) where public.words_open(matter);
create index tell_permits_words_open_words on tell_permits ((0)) where public.words_open(words);
create index agent_timers_what_open_words on agent_timers ((0)) where public.words_open(what);
create index agent_timers_said_open_words on agent_timers ((0)) where public.words_open(said);
create index agent_looks_description_open_words on agent_looks ((0)) where public.words_open(description);
create index whispers_body_open_words on whispers ((0)) where public.words_open(body);
create index image_generations_subject_open_words on image_generations ((0)) where public.words_open(subject);
create index external_desk_jobs_command_open_words on external_desk_jobs ((0)) where public.words_open(command);
create index agent_hearsay_text_open_words on agent_hearsay ((0)) where public.words_open(text);
create index agent_reports_note_open_words on agent_reports ((0)) where public.words_open(note);
create index look_reports_note_open_words on look_reports ((0)) where public.words_open(note);

-- Down Migration
-- Before anything is locked nothing is lost by it. After, the code before 177 would show every locked word as a line of letters: refused.
do $$
declare
  held bigint := public.words_locked();
begin
  if held > 0 then
    raise exception '177 Down refused: % stored values are locked, and the code before 177 cannot open them', held;
  end if;
end $$;
drop index look_reports_note_open_words;
drop index agent_reports_note_open_words;
drop index agent_hearsay_text_open_words;
drop index external_desk_jobs_command_open_words;
drop index image_generations_subject_open_words;
drop index whispers_body_open_words;
drop index agent_looks_description_open_words;
drop index agent_timers_said_open_words;
drop index agent_timers_what_open_words;
drop index tell_permits_words_open_words;
drop index tell_permits_matter_open_words;
drop index tell_permits_called_open_words;
drop index contact_remarks_remark_open_words;
drop index agent_appellations_appellation_open_words;
drop index persona_proposals_not_kept_open_words;
drop index persona_proposals_kept_appellation_open_words;
drop index persona_proposals_about_open_words;
drop index persona_proposals_appellation_open_words;
drop index persona_proposals_field_open_words;
drop index persona_proposals_intro_open_words;
drop index persona_proposals_persona_open_words;
drop index conversation_summaries_items_open_words;
drop index conversation_summaries_text_open_words;
drop index memory_changes_ops_open_words;
drop index lesson_digests_text_open_words;
drop index agent_manners_text_open_words;
drop index agent_notes_text_open_words;
drop index owner_notes_text_open_words;
drop index mail_outbox_subject_open_words;
drop index mail_outbox_html_open_words;
drop index mail_outbox_body_open_words;
drop index admin_operations_receipt_open_words;
drop index external_waiting_notices_text_open_words;
drop index conversations_title_open_words;
drop index attachments_preview_open_words;
drop index attachments_made_open_words;
drop index attachments_name_open_words;
drop index messages_body_open_words;
drop index agents_owner_appellation_open_words;
drop index agents_persona_open_words;
drop index errand_extensions_held_cited_open_words;
drop index errand_extensions_held_text_open_words;
drop index errand_reports_text_open_words;
drop index errands_opening_text_open_words;
drop index agent_runs_timed_open_words;
drop index agent_runs_errand_basis_open_words;
alter table owner_notes drop constraint if exists owner_notes_text_check, add constraint owner_notes_text_check check (char_length(text) between 1 and 9000);
alter table lesson_digests drop constraint if exists lesson_digests_text_check, add constraint lesson_digests_text_check check (text is null or char_length(text) between 1 and 3000);
alter table image_generations drop constraint if exists image_generations_subject_check, add constraint image_generations_subject_check check (char_length(subject) <= 30);
alter table conversation_summaries drop constraint if exists conversation_summaries_text_check, add constraint conversation_summaries_text_check check (char_length(text) between 1 and 6000);
alter table conversation_summaries drop constraint if exists conversation_summaries_items_shape, add constraint conversation_summaries_items_shape check (items is null or (jsonb_typeof(items) = 'object' and octet_length(items::text) <= 262144));
alter table contact_remarks drop constraint if exists contact_remarks_remark_check, add constraint contact_remarks_remark_check check (char_length(remark) between 1 and 30);
alter table agents drop constraint if exists agents_owner_appellation_check, add constraint agents_owner_appellation_check check (char_length(owner_appellation) between 1 and 20);
alter table agent_timers drop constraint if exists agent_timers_what_check, add constraint agent_timers_what_check check (char_length(what) between 1 and 60);
alter table agent_timers drop constraint if exists agent_timers_said_check, add constraint agent_timers_said_check check (char_length(said) <= 2000);
alter table agent_notes drop constraint if exists agent_notes_text_check, add constraint agent_notes_text_check check (char_length(text) between 1 and 9000);
alter table agent_manners drop constraint if exists agent_manners_text_check, add constraint agent_manners_text_check check (char_length(text) between 1 and 600);
alter table agent_looks drop constraint if exists agent_looks_description_check, add constraint agent_looks_description_check check (char_length(description) <= 20000);
alter table agent_hearsay drop constraint if exists agent_hearsay_text_check, add constraint agent_hearsay_text_check check (char_length(text) between 1 and 600);
alter table agent_appellations drop constraint if exists agent_appellations_appellation_check, add constraint agent_appellations_appellation_check check (char_length(appellation) between 1 and 20);
drop function public.words_locked();
drop function public.words_open(jsonb);
drop function public.words_open_under(text, jsonb);
drop function public.words_open(text);
drop function public.words_readable_keys();
drop table words_found_open;
drop table text_keys;
