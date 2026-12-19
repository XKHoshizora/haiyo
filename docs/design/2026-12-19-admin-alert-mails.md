# The back office tells its owners · slice 5 · 2026-12-19

Slice 5 of [2026-12-16-admin-models-and-services.md](2026-12-16-admin-models-and-services.md) §8, cut to what a public trial needs. Slice 4
(own services as connections) is parked by the owner (2026-12-19); nothing here depends on it.

**Rewritten after review (2026-12-19).** The first draft tracked incidents from the in-memory rest timer (`SiteRest`) in a table of its
own, compared catalogues, and put a dollar amount into `site-numbers`. The review (`.work/slice5/review.md`) showed each of these wrong
or large: the timer forgets, resets and is per process; the stored vendor list is a snapshot; `site-numbers` is points and next-day
throughout. This version uses only facts already in the database and one new column. What was dropped is listed at the end.

## Why

The operator is one person who does not watch the pages. Since 2026-12-18 no command asks who he is, so what protects money and keys is
*being told afterwards*. Today he is told once a day about the day before (`admin/health.ts`), and at once only when people's words go to
a new company (`admin/commands/site.ts`). Replies failing on a site model, a day that costs too much, a key somebody changed: he learns
of them tomorrow, from a complaint, or never.

What others do: cloud consoles mail at fixed shares of a budget the owner typed (Google Cloud budgets: 50 / 90 / 100 %; AWS Budgets
likewise) and never stop service because of it; GitHub mails the account when a key or a token is added, even when the owner did it
himself. One mail per event, plain text.

## One mechanism

**Migration 164:** `mail_outbox.notice_key text null`, unique on `(lower(recipient), notice_key)` where it is not null. `sendMail` takes
an optional `noticeKey`; with one, the insert is `on conflict do nothing` and resolves to false when the row was there. That is the whole
of "once": no incident table, no state in memory, right across processes and restarts, and per recipient (an owner added later is not
owed old notices; one who was capped or failed is tried again at the next sweep because no row was written).

Two new kinds in `MailKind` and `EXPIRES_AFTER_SECONDS` (a day each): `site_alert`, `operator_action`. The hourly cap per address does
not apply to these two (recipients are the site's own operators; the first is bounded by its keys, the second by human commands and
their ceilings). `operator_notice` keeps its cap and its present uses.

One helper `mailOwners(t, kind, {subject, body}, policy, noticeKey?)` in `admin/owners.ts` over `activeOwnerEmails`, returning how many
were written; `health.ts` and the new-company mail use it. `report-notice.ts` keeps its own loop (its body differs per recipient).

## 1. Now-mails (kind `site_alert`)

Asked on the minute timer where `siteSpendWatch` runs, only with the back office configured (`config.admin`), each step caught and logged
so that neither can stop the other or the timer. Both read the database, never `SiteRest`.

**Replies are failing on a site model.** For each site model: of the runs that used it (`agent_runs`, `source = 'site'`) and finished in
the last 15 minutes, at least 3 failed for a reason that is the model's side (`provider_rejected`, `model_refused`,
`provider_unavailable` and the other codes `models/gateway.ts` gives for the provider; not `stopped`, not the person's own limits) and
none ended `done`. Key `model:<site model id>:<site day>`: at most one mail per model per site day, however often it flaps.
The mail: the model's **id** (labels are free text typed by an operator and stay out of mail), how many replies failed in the 15
minutes, the commonest reason in plain words (`copy` already has them for the page), and 「模型与功能」 as the place to look. It does
not say who answers instead: with a working stand-in replies end `done` and there is no mail.

A model nobody uses for 15 minutes mails nobody: no person was failed. A failed reply whose automatic retry was answered or is still
on its way is not counted. A reply that never reached a model (no key) records no model and is **not** counted (as built, after the
code review): the page shows a missing key, and clearing one mails its own notice.

**The day's spending reached the amount.** `spendWarnings(spent, config.siteModelsWarnUsdPerDay)` each minute, independent of the log
line's own memory (`siteSpendWatch` keeps logging as it does). For the highest share reached: key `spend:<site day>:<share>`. If 80 and 100 are both new, only the 100 mail is written; a later read finds 100's key
there and writes nothing. The mail: the share, the amount, the day's spending so far (估算 when the reader says so), 不会因此拒绝任何人.
A crossing in the last minute before midnight can be missed; the next morning's daily mail has it (hardening).

## 2. After-mails (kind `operator_action`)

Written by the **dispatcher** (`admin/commands.ts`), not by each command: after a command ends with a fresh `outcome = 'ok'` (not a
replay of an operation id, not a no-op), inside a savepoint in the same transaction, so that a mail that cannot be written is logged and
the command still succeeds. One table from command name to template; a command not in it mails nothing. To every active owner as read
**after** the command, the actor included (a stolen session is the case this is for).

| Commands | The mail says |
|---|---|
| `secret.set`, `secret.clear` (not an empty clear), `connection.key`, `connection.save` of a new connection, `connection.moveIn` that copied a key, `connection.retire` that deleted one | 一个密钥被更换/清除/新增: the service or vendor by its fixed id. Never the key, its last four, or a label |
| `account.grant`, `account.takeBack`, `account.reverse` | points with their sign (`fields.amountMicro`), the reason category. Not the account's handle or name |
| `siteNumber.set`, `siteNumber.clear` | which of the five numbers (its fixed Chinese name), from → to, from which day |

Every mail carries the actor's login mail, the time, and the audit row's id (操作编号), and ends with one sentence taken from what is
real: 如果不是你们中的某一位做的，请立刻登录运营后台查看，并按运营手册重设密码（`operator:recover`）。 No link is promised that the
back office does not have.

`connection.save` that also adds a company: the existing new-company mail gains the key line and is the only mail of that command.
That mail names the company as it always has (the connection's name and host): an owner must recognise who it is.

**Not covered, on purpose:** the maintenance CLI (`credits:grant`, `ceiling:set`, `operator:bootstrap`, `operator:recover`): it runs on
the host with the deployment's own access, outside the back office's sessions; `operator:recover` already mails. Operator management
has no commands yet; when it gets them they join the table. `site.publish` / `site.restore`: frequent, one tap to undo, and mailed
already when they add a company.

## 3. The amount

Stays the deployment's `SITE_MODELS_WARN_USD_PER_DAY` in this slice. Claude sets it on the acceptance site ($5 a day to begin with: the
site's own testing costs cents) and tells the owner. Making it a field on 每日额度 means teaching that page and `site-numbers` dollars
and "at once"; it is done together with the free daily amount, which changes the same page.

## Dropped from the first draft

- Incidents from `SiteRest`, the `site_alerts` table, "works again" detection.
- "A model the vendor no longer lists": the stored list is a snapshot from the day of connecting, truncated, sometimes empty.
- "The official price changed": only some routes keep a baseline, and there is no way yet to accept a new price. Hardening.
- Lines in the daily mail from the above. The daily mail is unchanged.
- The price rule: the first trial sells no points and the rule changes what people pay; the owner decides it with the free amount.

## What could go wrong

| Danger | Why it cannot |
|---|---|
| A mail storm | Alerts: one per model per site day, two per day for spending. Actions: one per human command |
| A secret or anybody's words in a mail | Templates take fixed ids, numbers, the actor's login mail and an audit id. A test puts sentinel strings into a key, its last four, a label, a handle and a reason note, runs every covered command and both alerts, and finds none in any subject or body |
| A mail failing a command | Savepoint; the failure is one log line with the command's name |
| The timer throwing | Each step caught; asked again next minute; the key makes a second attempt harmless |
| Two processes | The unique index decides |
| No active owner | Nothing is written; one log line a site day |
| The mail provider is what broke | As today: the outbox keeps the rows, the daily mail counts failed mails, `mail:status` on the host |

## Tests

Service: `sendMail` with a key (second call false, another recipient true, null keys unlimited, cap skipped for the two kinds only);
model alert (3 failed + 0 done → mail; 2 failed → none; 3 failed + 1 done → none; person-side reasons not counted; same day again → none;
next site day → mail); spending (80 → mail; 80 then 100 → second mail; both at once → one mail saying 100; amount unset → nothing read);
dispatcher (each covered command mails every owner once including the actor; a failed command, a replay and a no-op mail nothing; an
uncovered command mails nothing; a throwing mailer leaves the command committed; `connection.save` with a new company = one mail); the
sentinel test above. Looked at by Claude on the local real service: a grant and a key change put the mails in the outbox; a site model
with a wrong key and three messages puts the alert there within two minutes.

## Size

Service ≈ 300 lines + tests ≈ 400. No page changes. One migration.
