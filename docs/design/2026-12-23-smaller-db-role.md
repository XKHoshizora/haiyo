# The running service gets a database account of smaller privileges (2026-12-23)

Owed before the real site gets a second human administrator (`2026-12-07-admin-foundation.md` §2e, §4.4). Built the same day
(`src/db-role.ts`) and switched on nowhere: a site without the new variable runs as before. How to switch it on, check it and go back:
`app/deploy/README.md`, A smaller database account. Paths are under `app/service/` unless they say otherwise.

**Today.** One account does everything: `DATABASE_URL`, on Railway the all-powerful `postgres` (§2e there). The container starts with `migrate` and then
the server, both with it (`app/deploy/Dockerfile:70`; `src/cli.ts:78`; `src/migrate.ts:13` applies all pending files in one transaction).
So whoever gets a statement into the server, or its environment out of it, can empty the operators' audit log and the points ledger: the
trigger that refuses it (`migrations/092_admin_audit.sql:62`) can be switched off by the same account, and the ledger has none.

**What the running service needs.** Read, add, change and remove rows in the tables of `public` and `operator_auth`; `nextval` on their
sequences (one by name, `src/admin/audit.ts:108`). Everything else it uses is open to any account: advisory locks (about twenty places),
`listen`/`pg_notify` on one channel (`src/agents/look-signal.ts:28`, `:129`), `set_config` and `set local`, `lock table` on `blocks` and
`operators` (allowed to whoever may change them), the functions of `citext`, `pgcrypto` and `pg_trgm`, the database's size
(`src/admin/health.ts:134`). It never creates, alters or truncates anything and uses no temporary table.

**What only the migration account does.** Extensions (`001_init.sql:2`), schemas (`091_operators.sql:8`), tables, triggers and functions,
temporary functions (085), writing `pgmigrations`, and `migrate:down`.

**What the service must never remove or rewrite, and whether it does today: it does not, anywhere.**

| Table | It may | The only writes in the code |
| --- | --- | --- |
| `admin_audit`, `admin_checkpoints` | add, read | `src/admin/audit.ts:112`, `:345` |
| `balance_ledger`, `usage_records` | add, read | `src/accounts/store.ts:165`, `src/metering/settle.ts:190`; erasing a person keeps both (`src/accounts/erase.ts:105`, `:192`) |
| `erasures`, `erased_handles`, `site_versions` | add, read | `src/accounts/erase.ts:378`, `:417`, `:585`, `:592`; `src/site-store.ts:26` |
| `admin_operations`, `operators`, `role_day_ceilings` | add, read, change | receipts lose an erased person's name (`src/accounts/erase.ts:523`); a day's sum moves (`src/admin/ceilings.ts:78`) |
| `pgmigrations`, `admin_ledger_cutover` | read | none (`src/accounts/others-routes.ts:113` reads the first) |

`security_log` is not in the list: its rows go after 30 days on purpose (`src/admin/audit.ts:192`).

**The arrangement: two accounts, one more variable.**
- `MIGRATION_DATABASE_URL`: today's account. `DATABASE_URL`: the small one, `haiyo_service`. Without the new variable everything is
  exactly as today, so development machines and tests need nothing.
- `migrate` and `migrate:down` connect with the first. After applying, `migrate` makes the small account if it is missing, with the name
  and password in `DATABASE_URL` (login, no superuser, no right to create databases or roles), and gives it the list above
  (`src/db-role.ts`), in one transaction and on every deploy; default rights make a table of a later migration usable the moment it
  exists. All under the migration lock, so two deploys at once take turns. Nobody ever types SQL.
- The start command becomes `migrate && exec env -u MIGRATION_DATABASE_URL node … server.js`: the server's process never holds the large
  account. The earlier design wanted migrations out of the service's start because the credential would lie beside the server; dropping
  it before the server exists meets that reason with no second service and keeps "a failed migration serves nothing". Railway's
  pre-deploy command would not be better: it is given the same variables as the application
  ([docs](https://docs.railway.com/deployments/pre-deploy-command)). Before payments, a second Railway service that only migrates
  would take the credential out of this service's settings too.
- `MIGRATION_DATABASE_URL` joins `SERVICE_SECRET_VARIABLES` (`src/config.ts:64`). The other maintenance commands work with the small
  account. The trigger of 092 stays as a second lock.
- The server says once in its log which account it runs as: a warning when it is the large one after all, or when the large address
  reached its environment. It starts in any case.

**The proof (`scripts/dev/service-role/`).** `record.cjs` writes down every statement the service's own code sends while ordinary
integration files run; `check.mjs` asks Postgres, on a database of its own, which of them the small list would refuse. The test account of
a lane may not create a second account, so there the one account gives up its own rights, and each statement is planned (which checks
every right on a table) and not run. **81 test files, 1776 different statements, from 222 of the 228 source files that hold any: none
refused, none that only an owner could send.** 37 controls came out as they must: 29 refused (`delete from balance_ledger`, `truncate`,
`create table`, `setval` …), 8 allowed. None of the 20 trigger functions writes what the list forbids. Not reached: `first-look.ts`,
`occasion.ts`, `mcp/server.ts`, `memory/sweep.ts`, `site-recipients.ts` and `db.ts` itself. A search of all of `src/`
covers those too: no update, delete, truncate or row lock on an add-only table, no removal from the three others, nothing only an owner
could send; and the places that build a table's name to write to it (`src/accounts/erase.ts:304`, `src/accounts/store.ts:257`,
`src/memory/write.ts:158`) name none of them. So the list can be granted without changing a statement of the service.

**A login that really is another account**, with the statements run and not planned, is the workflow's job "service tests on the small
database account" (`.github/workflows/ci.yml`, `tests/small-role-files.txt`): there the database account may create others, `useApp` gives
the app the small account and keeps the large one for the tests' own statements (they clean up tables the app may not), and a refused
statement fails its file, also one whose error the service caught. Its 43 files reach the same 222 source files. It has not run yet:
the first push does it.

**Two things to know.** Rows a foreign key removes are removed as the table's owner, whatever the service may do; none of the add-only
tables is reached that way. And a backup carries the grants but not the account: restore, then `migrate`, which makes both again.

**Putting it in, and back.** Set the two variables, deploy; then, as the small account, `delete from admin_audit` must be refused and
`/proc/1/environ` must not name the large one. Back: `DATABASE_URL` to the large account, the new variable removed, deploy; no data
changes either way. First the acceptance site, then the real one.

**What it does not do.** The service can still read everything and change people's rows, and can add a false row to a log: for that stay the
log lines, the daily mail and the reconciliation. Whoever holds the Railway account holds both accounts.
