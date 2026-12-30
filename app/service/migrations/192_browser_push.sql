-- Up Migration
-- A browser takes pushes as a phone does (src/push/web.ts, README "Push notifications"): a row of push_devices like any other, `env` 'web'.
-- Its token is the address its push service gave the page, and with it come the two keys of that subscription, base64url without padding:
-- what is sent there is locked with them, so that only that browser reads it. A phone has neither.
alter table push_devices
  add column p256dh text,
  add column auth text,
  drop constraint push_devices_env_check,
  drop constraint push_devices_token_check,
  add constraint push_devices_env_check check (env in ('sandbox', 'production', 'web')),
  add constraint push_devices_token_check check (
    case when env = 'web' then token ~ '^https://' and octet_length(token) <= 2000 else token ~ '^([0-9a-f]{2}){32,100}$' end),
  add constraint push_devices_keys_check check (
    case when env = 'web' then p256dh is not null and p256dh ~ '^[A-Za-z0-9_-]{87}$' and auth is not null and auth ~ '^[A-Za-z0-9_-]{22}$'
         else p256dh is null and auth is null end);

-- Down Migration
-- The code before it sends to Apple alone and would take a browser's address for a phone's token, so the browsers go.
delete from push_devices where env = 'web';
alter table push_devices
  drop constraint push_devices_keys_check,
  drop constraint push_devices_token_check,
  drop constraint push_devices_env_check,
  drop column p256dh,
  drop column auth,
  add constraint push_devices_token_check check (token ~ '^([0-9a-f]{2}){32,100}$'),
  add constraint push_devices_env_check check (env in ('sandbox', 'production'));
