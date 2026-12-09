-- Up Migration
-- 备注名 (docs/design/2026-12-09-remark-names.md): a private name a person gives someone else — another person, or another person's
-- Agent — shown to that person alone wherever the other's name is shown to them; nobody else ever reads it, the one named included. One
-- row per owner and target (`owner_id`, `target_id`); `remark` the name as kept (cleaned as a display name is, src/schemas.ts
-- `remarkName`: 1 to 30 characters); no row, no remark. It is the owner's, about the target: no friendship or membership is needed to
-- keep it (it survives an unfriend), and it goes with either account (`on delete cascade`, as the per-person tables since 113 do). A new
-- table: no existing row changes, and an empty table changes nothing anyone is shown.
create table contact_remarks (
  owner_id uuid not null references principals (id) on delete cascade,
  target_id uuid not null references principals (id) on delete cascade,
  remark text not null check (char_length(remark) between 1 and 30),
  updated_at timestamptz not null default now(),
  primary key (owner_id, target_id),
  check (owner_id <> target_id)
);
-- A deleted target's rows are found through it (the cascade), not by a scan.
create index contact_remarks_target_idx on contact_remarks (target_id);

-- Down Migration
-- Drops the table: every 备注名 is lost for good, and everyone is shown everyone's own name again. No other row changes.

drop table contact_remarks;
