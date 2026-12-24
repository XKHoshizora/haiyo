-- Up Migration
-- What the locked words left behind, open, for one release (docs/design/2026-12-23-sealed-at-rest.md). The service of the release before
-- neither reads nor writes any of it, so it goes on working while this runs.
--
-- An ask's record in the old form, the names its owner typed in the key itself: `errand-ask:<ask>:<piece>:<words>`. 179 moved them; one here
-- was written while 179 ran. The records of today, `errand-ask:<ask>` with the words locked in `record`, stay: they are in use.
delete from errand_marks where key ~ '^errand-ask:[^:]+:';
-- The copy of a question's words beside its message, which 178 emptied. Last, as it is the one statement others wait for.
alter table message_cards drop column search_text;

-- Down Migration
-- Empty, as it was: 178's Down fills it. The old records do not come back; nothing read them.
alter table message_cards add column search_text text;
