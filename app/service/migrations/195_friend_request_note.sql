-- Up Migration
-- 好友申请附一句话: the sentence somebody sent with a friend request, for the two of them alone. Null: none was written. Locked like the words
-- of a chat (src/words/plan.ts); how long it may be is held by the service alone (src/schemas.ts `requestNote`), for a locked one is longer.
alter table friend_requests add column note text;
create index friend_requests_note_open_words on friend_requests ((0)) where public.words_open(note);

-- Down Migration
alter table friend_requests drop column note;
