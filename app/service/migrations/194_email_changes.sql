-- Up Migration
-- 更换登录邮箱: a change of the sign-in e-mail. Asked for, it holds the new address and a keyed hash of the code mailed there, with how often a
-- wrong one was typed. Made, it holds the address that was left and the link mailed to it, which changes the e-mail back for 7 days: a reset
-- link in `verification`, under the identifier `undo_link` (a hash). Null: that change has no way back any more.
create table email_changes (
  id bigint generated always as identity primary key,
  principal_id uuid not null references principals (id) on delete cascade,
  new_email text not null,
  code_hash text,
  tries int not null default 0,
  code_until timestamptz,
  old_email text,
  changed_at timestamptz,
  undo_link text
);
-- One change of an account waits for its code at a time: asking again takes the place of the one before.
create unique index email_changes_waiting on email_changes (principal_id) where changed_at is null;

-- Down Migration
-- The links that change an e-mail back go first: without this table they would be ordinary reset links, good for a week.
delete from verification where identifier in (select undo_link from email_changes where undo_link is not null);
drop table email_changes;
