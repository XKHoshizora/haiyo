-- Up Migration
-- Several attachments in one message (design 2026-12-01 §2). Ordinary: it runs inside the deploy's one transaction (migrate.ts), so
-- the index below is built WITHOUT `concurrently` and holds a write lock on messages while it builds (measure on a copy of
-- production before deploying).

-- The names of a message's files, in the sender's order, joined by U+001F (never in a name: attachments/routes.ts
-- `sanitizeFileName` strips every Cc character); null when it has none. Reads the body by THE RULE of messages/model.ts
-- (`attachmentsOf`, `attachmentsSql`): a body that is not an object has none; when it has the key `attachments`, that key alone
-- decides (an array: its files; else none); else `attachment` when it is an object; else none. A file is a well-formed reference:
-- an object whose `id` and `name` are strings, `size` a number, `inline` a boolean and `mime` absent or a string; any other element
-- is skipped. Never raises. Search (messages/search.ts) must match on exactly `message_file_names(m.body)` for the planner to use
-- the index.
create function message_file_names(body jsonb) returns text
  language sql immutable parallel safe
  as $$
    select string_agg(f ->> 'name', E'\x1f' order by o)
      from jsonb_array_elements(
             case
               when jsonb_typeof(body) is distinct from 'object' then '[]'::jsonb
               when body ? 'attachments' then
                 case when jsonb_typeof(body -> 'attachments') = 'array' then body -> 'attachments' else '[]'::jsonb end
               when jsonb_typeof(body -> 'attachment') = 'object' then jsonb_build_array(body -> 'attachment')
               else '[]'::jsonb
             end
           ) with ordinality as t (f, o)
     where jsonb_typeof(f) = 'object' and jsonb_typeof(f -> 'id') = 'string' and jsonb_typeof(f -> 'name') = 'string'
       and jsonb_typeof(f -> 'size') = 'number' and jsonb_typeof(f -> 'inline') = 'boolean'
       and (not (f ? 'mime') or jsonb_typeof(f -> 'mime') = 'string')
  $$;
-- Plain (not partial), as 007's: the planner combines it with the text index in a BitmapOr. 007's
-- messages_attachment_name_trgm_idx STAYS (a rollback's search matches on its expression); a later release drops it.
create index messages_file_names_trgm_idx on messages using gin (message_file_names(body) gin_trgm_ops);

-- The record, per current-turn album, of which of its files the run's model was shown (agents/port-impl.ts writes it,
-- messages/model.ts `AttachmentCoverage`); never sent as stored (messages/read.ts projects it to the album's sender).
alter table agent_runs add column attachment_coverage jsonb;

-- sha-256 (hex) of the request a message was sent with (design §4.3; written from step 1): a repeated clientTxn returns the stored
-- message only for an equal fingerprint. Null on every row from before, which keeps the old answer.
alter table messages add column client_fingerprint text;

-- The orphan sweep's tombstone of an unsent upload it retired (design §4.2; written from step 1), kept 7 days: a send that names
-- the id is told `expired`, not `not_yours`.
create table attachment_expiries (
  attachment_id uuid primary key,
  conversation_id uuid not null references conversations (id) on delete cascade,
  uploader_id uuid not null references principals (id) on delete cascade,
  expired_at timestamptz not null default now()
);
create index attachment_expiries_expired_at_idx on attachment_expiries (expired_at);

-- Down Migration
drop table attachment_expiries;
alter table messages drop column client_fingerprint;
alter table agent_runs drop column attachment_coverage;
drop index messages_file_names_trgm_idx;
drop function message_file_names(jsonb);
