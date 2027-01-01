-- Up Migration
-- 群公告: which message of a group is its notice, and how far each person has seen the notices there. The words stay where they were said, in the
-- message alone: recalled or removed, it is no notice any more. `notice_seen_seq` belongs to one stay, as the mute (138) and the pin (183) do, so
-- whoever joins later has seen none. Null: the group has no notice.
alter table conversations add column notice_seq bigint;
alter table memberships add column notice_seen_seq bigint not null default 0;

-- Down Migration
alter table memberships drop column notice_seen_seq;
alter table conversations drop column notice_seq;
