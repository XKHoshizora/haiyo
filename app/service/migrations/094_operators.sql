-- Up Migration
-- The back office's operators (docs/design/2026-12-07-admin-foundation.md §2d, §4.1 "Migration N"). Numbered 094: 089 to 093 are taken
-- by other lanes not yet merged into this branch (the runner applies by numeric prefix; a gap is nothing to it).
--
-- 1. Schema operator_auth: the operators' own Better Auth tables — the core four as 003_auth.sql has them, plus the two-factor
--    plugin's table and its column on "user" — as Better Auth 1.7.25's planner expects them for the options in src/admin/auth.ts
--    (tests/admin-auth-proof.test.ts: its `getMigrations` finds nothing to create or add). The operators' instance reaches this schema
--    alone (its pool's search_path); the people's instance never does.
create schema operator_auth;

create table operator_auth."user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" boolean not null, "image" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null, "twoFactorEnabled" boolean default false);

create table operator_auth."session" ("id" text not null primary key, "expiresAt" timestamptz not null, "token" text not null unique, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null, "ipAddress" text, "userAgent" text, "userId" text not null references operator_auth."user" ("id") on delete cascade);

create table operator_auth."account" ("id" text not null primary key, "accountId" text not null, "providerId" text not null, "userId" text not null references operator_auth."user" ("id") on delete cascade, "accessToken" text, "refreshToken" text, "idToken" text, "accessTokenExpiresAt" timestamptz, "refreshTokenExpiresAt" timestamptz, "scope" text, "password" text, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz not null);

create table operator_auth."verification" ("id" text not null primary key, "identifier" text not null, "value" text not null, "expiresAt" timestamptz not null, "createdAt" timestamptz default CURRENT_TIMESTAMP not null, "updatedAt" timestamptz default CURRENT_TIMESTAMP not null);

create table operator_auth."twoFactor" ("id" text not null primary key, "secret" text not null, "backupCodes" text not null, "userId" text not null references operator_auth."user" ("id") on delete cascade, "verified" boolean default true, "failedVerificationCount" integer default 0, "lockedUntil" timestamptz);

create index "session_userId_idx" on operator_auth."session" ("userId");
create index "account_userId_idx" on operator_auth."account" ("userId");
create index "verification_identifier_idx" on operator_auth."verification" ("identifier");
create index "twoFactor_secret_idx" on operator_auth."twoFactor" ("secret");
create index "twoFactor_userId_idx" on operator_auth."twoFactor" ("userId");

-- 2. The operators: a stable id of our own, separate from the login's id (a login may be replaced; the operator, and every audit row
--    naming them, stays). A role from the presets in code (§2d; only 'owner' is used in the first release). The personal account a
--    money command needs a confirmed link to (B1). No content of people's conversations, and no e-mail: that lives in the login alone.
create table operators (
  id uuid primary key default gen_random_uuid(),
  login_id text not null unique references operator_auth."user" (id) on delete restrict,
  name text not null check (char_length(name) between 1 and 64),
  role text not null check (role in ('owner', 'support', 'moderator', 'finance', 'readonly')),
  linked_principal_id uuid references principals (id) on delete set null,
  link_confirmed_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz not null default now(),
  check (link_confirmed_at is null or linked_principal_id is not null)
);
create index operators_active_owners on operators (id) where role = 'owner' and disabled_at is null;

-- 3. The three server-side clocks of an operator session (§2d), one row per Better Auth session, gone with it: the original login
--    (kept across rotations), the last deliberate activity, the last factor proof (and the operation it was made for), and whether the
--    session may only finish enrolment.
create table operator_sessions (
  session_id text primary key references operator_auth."session" (id) on delete cascade,
  operator_id uuid not null references operators (id) on delete cascade,
  login_at timestamptz not null,
  activity_at timestamptz not null,
  factor_at timestamptz,
  proof_operation_id uuid,
  enrolment_only boolean not null,
  check (enrolment_only = (factor_at is null)),
  check (proof_operation_id is null or factor_at is not null)
);
create index operator_sessions_operator on operator_sessions (operator_id);

-- 4. The shared ceiling per role and UTC day (§2g): what one role may issue in a day, and what it has issued. Written by B1.
create table role_day_ceilings (
  role text not null check (role in ('owner', 'support', 'moderator', 'finance', 'readonly')),
  day date not null,
  issued_micro bigint not null default 0 check (issued_micro >= 0),
  ceiling_micro bigint check (ceiling_micro is null or ceiling_micro >= 0),
  primary key (role, day)
);

-- Down Migration
drop table role_day_ceilings;
drop table operator_sessions;
drop table operators;
drop schema operator_auth cascade;
