-- Up Migration
-- When each principal's display name was last given or changed (errands: a name changed within `ERRANDS.nameQuarantineDays` is held
-- back from matching a recipient). Every existing name counts as given when its principal was made.
alter table principals add column name_changed_at timestamptz;
update principals set name_changed_at = created_at;
alter table principals alter column name_changed_at set not null, alter column name_changed_at set default now();

-- Down Migration
alter table principals drop column name_changed_at;
