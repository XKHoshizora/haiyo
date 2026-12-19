-- Up Migration
-- A second sweep, even on another process, cannot queue the same notice twice for one owner.
alter table mail_outbox add column notice_key text;
create unique index mail_outbox_notice_key on mail_outbox (lower(recipient), notice_key) where notice_key is not null;

-- Down Migration
alter table mail_outbox drop column notice_key;
