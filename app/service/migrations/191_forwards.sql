-- Up Migration
-- A forward (转发, docs/design/2026-12-29-forwarding.md) is a kind of its own, and the words in it are never in `body.text`: whoever reads
-- `text` or a message's kind as what its sender said themselves finds nothing here. The check below holds that; a removed or erased one is
-- what every such message is. As in 161, the old checks prove every existing row, so the table is not scanned under the lock.
alter table messages drop constraint messages_kind_check,
  add constraint messages_kind_check check (kind in ('text','file','system','tap','forward')) not valid,
  add constraint messages_forward_body check (kind <> 'forward' or body = '{"removed":true}' or body = '{"erased":true}' or
    (jsonb_typeof(body -> 'forwarded') is not distinct from 'object' and not (body ? 'text'))) not valid;

-- Down Migration
-- The code before it knows no forward, and turned into an ordinary message it would read as the words of whoever forwarded it. So every
-- forward becomes a removed notice at its place. Its files' rows go; a file nothing else names is held for the sweep.
insert into pending_blobs (key)
  select a.blob_key from attachments a join messages m on m.id = a.message_id where m.kind = 'forward'
  on conflict (key) do nothing;
delete from attachments a using messages m where m.id = a.message_id and m.kind = 'forward';
update messages set kind = 'system', body = '{"removed":true}', removed_at = coalesce(removed_at, now()) where kind = 'forward';
alter table messages drop constraint messages_forward_body, drop constraint messages_kind_check,
  add constraint messages_kind_check check (kind in ('text','file','system','tap')) not valid;
