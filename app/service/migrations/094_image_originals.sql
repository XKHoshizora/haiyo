-- Up Migration
-- The original of a picture an Agent drew (design 2026-12-07, docs/design/2026-12-07-image-generation-in-chat.md "Original, kept for
-- download"; README "Migration 094"): the vendor's own file, kept beside the re-encoded WebP so it can be downloaded. It runs inside the
-- deploy's one transaction (migrate.ts); it adds three nullable columns to `attachments` (no rewrite) and the code before it never reads
-- them.
--
-- `original_key`, `original_size`, `original_mime`: all three or none. Named by the picture's own attachment row, in the transaction that
-- inserts it (images/pipeline.ts): the original lives and dies with that row (attachments/store.ts `retire` holds both keys). A row
-- without them — every upload, every picture made before 094, a picture whose original could not be written — has no original.
alter table attachments
  add column original_key text,
  add column original_size bigint check (original_size is null or original_size >= 0),
  add column original_mime text,
  add constraint attachments_original check (
    (original_key is null and original_size is null and original_mime is null)
    or (original_key is not null and original_size is not null and original_mime is not null)
  );
-- The blob sweep (attachments/pending.ts) asks whether a held key is still referenced, by either key.
create index attachments_original_key_idx on attachments (original_key) where original_key is not null;

-- Down Migration
-- Every original's file is held in pending_blobs first (the sweep deletes it once nothing references it: nothing will), then the
-- columns are dropped. Every original is lost; the pictures themselves (the WebP files) stay as attachments of their messages.

insert into pending_blobs (key)
  select original_key from attachments where original_key is not null
  on conflict (key) do nothing;

drop index attachments_original_key_idx;
alter table attachments
  drop constraint attachments_original,
  drop column original_mime,
  drop column original_size,
  drop column original_key;
