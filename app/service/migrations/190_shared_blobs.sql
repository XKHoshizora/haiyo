-- Up Migration
-- A file passed on to another chat is not copied: its new row names the same stored file (src/attachments/store.ts `shareAttachments`). So a
-- file may stand in several rows, and goes with the last of them (src/attachments/pending.ts).
drop index attachments_blob_key_key;
create index attachments_blob_key_idx on attachments (blob_key);

-- Down Migration
-- Two rows with one file cannot be made two files here, and neither row is ours to take: so it refuses. (The code from before would delete
-- the file with the first of the two messages that is recalled.)
do $$
declare shared bigint;
begin
  select count(*) into shared from (select blob_key from attachments group by blob_key having count(*) > 1) f;
  if shared > 0 then
    raise exception 'Down refused: % stored files stand in more than one message, and the code before would delete each of them with the first that is recalled', shared;
  end if;
end $$;
drop index attachments_blob_key_idx;
create unique index attachments_blob_key_key on attachments (blob_key);
