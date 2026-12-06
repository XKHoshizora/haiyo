-- Up Migration
-- What a notification shows: the owner's choice (2026-12-07; README "Push notifications", What a push says). One setting per ACCOUNT,
-- so that it follows the person to every phone: `full` (who wrote, and the message's words — the default, as the mainstream messengers
-- have it), `sender` (who wrote only) or `none` (「你有新消息」, as every push said before). Every existing account reads `full` (the
-- column's default); an account without a settings row reads `full` too (push/detail.ts `getNotificationDetail`). Read at each push.
-- It runs inside the deploy's one transaction (migrate.ts).

alter table accounts
  add column notification_detail text not null default 'full'
  check (notification_detail in ('full', 'sender', 'none'));

-- Down Migration
-- Drops the column: every account's choice is lost, and the code before 088 pushes 「你有新消息」 to everyone, whatever they chose.

alter table accounts drop column notification_detail;
