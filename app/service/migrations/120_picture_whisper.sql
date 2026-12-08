-- Up Migration
-- A whisper of kind `picture` (IMG-14g, the owner's decision of 2026-12-08): an Agent asked for a picture in a group drew nothing for a
-- reason only its owner should know — the description touched a vault note, or the owner's points were short — and its reply posted
-- nothing there: its owner alone is told why, in that group (agents/tools/image.ts `pictureWithheldText`). Only the kind's check
-- changes: no existing row changes, and the code before it never makes one.

alter table whispers drop constraint whispers_kind_check;
alter table whispers add constraint whispers_kind_check check (kind in ('found_elsewhere', 'tools_off', 'memory', 'allowance', 'picture'));

-- Down Migration
-- Deletes every `picture` whisper (an owner no longer reads why such a picture was not drawn) and puts the check back without the kind.
-- No other row changes.

delete from whispers where kind = 'picture';
alter table whispers drop constraint whispers_kind_check;
alter table whispers add constraint whispers_kind_check check (kind in ('found_elsewhere', 'tools_off', 'memory', 'allowance'));
