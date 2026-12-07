-- Up Migration
-- An errand to a person, the integrated fix round (docs/design/2026-12-04-errand-to-person.md, Revision 2, R2-6 and R2-7):
--  1. A's further ask to the same person while the card is open is a SUPPLEMENT with its own preview — held like an opening (A's card shows
--     X's exact text for the preview window, 撤回 / 立即发送), then posted. The held text lives on its extension's row until it is posted or
--     withdrawn: `held_text` (X's text, as checked), `held_cited` (what it cites, as a post stores it), `held_run` (the run that wrote it:
--     the post's `client_txn` and the basis it was checked against), `hold_until` (when the post is due). All four or none.
--  2. What a run of a person thread was written on (`agent_runs.errand_wrote_on`): the seq of the latest tagged reply of the person its input
--     held, recorded when the input is loaded; a reply newer than it at the post means the draft is not posted (regenerated once).
-- Nothing reads or writes these until errands to a person are built (`BUILT.toPerson`, errands/built.ts). Every existing row reads null.
-- It runs inside the deploy's one transaction (migrate.ts).

alter table errand_extensions
  add column held_text text,
  add column held_cited jsonb,
  add column held_run uuid,
  add column hold_until timestamptz,
  add constraint errand_extensions_held check (
    (held_text is null) = (hold_until is null) and (held_text is null) = (held_run is null)
    and (held_cited is null or held_text is not null)
    and (held_text is null or state = 'passed'));
create index errand_extensions_held on errand_extensions (hold_until) where hold_until is not null;

alter table agent_runs add column errand_wrote_on bigint;

-- Down Migration
-- REFUSES, naming how many (never a text), while a supplement is held on an OPEN errand (it would be lost without A seeing it posted or
-- withdrawn): post or withdraw it first (or end its errand). Otherwise it drops what Up added (a held text of an errand that ended is never
-- posted: nothing is lost); `errand_wrote_on` is only ever read by the post of the run that recorded it.
do $$
declare
  bad bigint;
begin
  select count(*) into bad from errand_extensions x join errands e on e.id = x.errand_id where x.held_text is not null and e.state = 'open';
  if bad > 0 then
    raise exception '087 Down refused: % held supplement(s) of an errand to a person — post or withdraw them first, then roll back', bad;
  end if;
end $$;

alter table agent_runs drop column errand_wrote_on;
drop index errand_extensions_held;
alter table errand_extensions
  drop constraint errand_extensions_held,
  drop column hold_until,
  drop column held_run,
  drop column held_cited,
  drop column held_text;
