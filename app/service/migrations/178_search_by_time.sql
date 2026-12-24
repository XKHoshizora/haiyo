-- Up Migration
-- A search no longer asks the database for words, which lie locked: the service goes back through somebody's messages, each chat by
-- itself and newest first, and looks at what it has opened (docs/design/2026-12-23-sealed-at-rest.md; src/messages/walk.ts).
--
-- The way back through one chat by time. No index had it: with (conversation_id, seq) alone the newest eight messages of a hundred chats
-- cost the reading and sorting of all hundred (measured with 300,000 messages: 336 ms, and 27 ms with this one). seq is in it so that what
-- lies before a reader's joining is passed over in the index, without a look at the messages.
-- (Built inside the deploy's transaction, as 081's: about 4 s a million messages, during which none can be written.)
create index messages_by_time on messages (conversation_id, created_at, seq);

-- No index over words, beside locked text it gives them away; and nothing asks these any more. Dropped and not emptied: an index of this
-- kind keeps the pieces of a word as its keys when the last message with the word is gone.
drop index messages_text_trgm_idx;
drop index messages_attachment_name_trgm_idx;
drop index messages_file_names_trgm_idx;
drop index message_cards_search;

-- A question's words are in its message's body, where the search looks at them. The copy beside it is emptied here and written no more. The
-- column itself stays for one release: while a deploy goes on, the service from before this one still writes it with each question. The
-- next release drops it, and with it what was written in those minutes.
alter table message_cards alter column search_text drop not null;
update message_cards set search_text = null;

-- Down Migration
-- Refused once words are locked, as 177's: the code it leads back to cannot open them, and its search would find none of them.
do $$
declare
  held bigint := public.words_locked();
begin
  if held > 0 then
    raise exception '178 Down refused: % stored values are locked, and the code before 177 cannot open them', held;
  end if;
end $$;
-- The copy is made again from the bodies, for the search from before this one looks nowhere else.
update message_cards c set search_text = concat_ws(' ', m.body -> 'card' ->> 'question',
    (select string_agg(o, ' ' order by n) from jsonb_array_elements_text(m.body -> 'card' -> 'options') with ordinality as t (o, n)))
  from messages m where m.id = c.message_id;
alter table message_cards alter column search_text set not null;
create index message_cards_search on message_cards using gin (search_text gin_trgm_ops);
create index messages_file_names_trgm_idx on messages using gin (message_file_names(body) gin_trgm_ops);
create index messages_attachment_name_trgm_idx on messages using gin (((body -> 'attachment') ->> 'name') gin_trgm_ops);
create index messages_text_trgm_idx on messages using gin ((body ->> 'text') gin_trgm_ops);
drop index messages_by_time;
