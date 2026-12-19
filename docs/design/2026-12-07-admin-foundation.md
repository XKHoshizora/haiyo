# The back office (运营后台) — foundation design, revision 2

Status: revision 2 after an independent attack (`.superpowers/sdd/2026-11-22-polish/admin-design-attack-codex.md`, verdict REDESIGN) and the controller's rulings. No code yet. Builds on the research [2026-12-07-admin-backoffice-and-trial-points.md](../research/2026-12-07-admin-backoffice-and-trial-points.md). The owner asked on 2026-12-07 for **the foundation of a complete back office, so the first release is never torn down**. Web sources were read on 2026-12-06. The package tree was resolved the same day into a lockfile only (`npm install --package-lock-only`, nothing installed). Code facts come from this worktree.
**Status, 2026-12-19:** built and shipped (see `app/service/src/app.ts`).

**Revision 2026-12-18.** The owner removed the step-up proof because repeated prompts interrupted work and blocked testing.
Operators enter their password and authenticator code at sign-in. Commands use that session until it ends.
The 30-day login limit, 7-day idle limit, sign-out and password changes still end sessions.
Command permissions, operation binding, ceilings, audit receipts and the five-minute report material grant still apply.

**Controller's assumption, which the owner can overturn:** during the trial the owner is the only operator.

## 0. The whole idea on one page

```
 people ──► haiyo.org: user app, /api/*, sockets          operators ──► admin.haiyo.org: admin app, /api/admin/*
            (none of it answers on the admin host)                       (none of it answers on the user host)
   ┌──────────────────────────────── the same Railway service, one process ───────────────────────────────┐
   │ host check first ─► user routes                          host check first ─► admin routes            │
   │ people's login (public schema, as today)                 operators' login (schema operator_auth,     │
   │                                                          own secret; password + 6-digit code)        │
   │                    the same domain functions ◄──── command dispatcher: permission → ONE transaction  │
   │                    (applyLedger, invites, disable…)          = effect + receipt + audit row          │
   └──────────────────────────────────────── Postgres ──────────────┬────────────────────────────────────┘
                                CLI (signs in as a named operator) ─┘   each audit row also → log line + daily checkpoint mail
```
- **Two front doors, one engine.** People never reach admin routes or files, and operators never reach people's routes or files.
- **Every operator action is one named command with one meaning and one permission.** The page and the CLI use the same dispatcher. Money moves only through `applyLedger`.
- **The effect, its receipt and its audit row commit together, or not at all.** A retry after a lost answer never pays twice.
- **Operators have their own logins** in their own database schema. An authenticator code is needed at sign-in and again for each dangerous command.
- **Operators see metadata.** Report material opens only through a separate, recorded action. There is no way to read conversations.
- **First release: owner only, built as a vertical slice first** (§3). Screens use react-admin (MIT) through an adapter we own.

## 1. What a complete back office covers

### 1.1 How mature products organise theirs
| Product (source) | What it does | What we take |
| --- | --- | --- |
| Mastodon ([roles](https://docs.joinmastodon.org/admin/roles/), [moderation](https://docs.joinmastodon.org/admin/moderation/), [tootctl](https://docs.joinmastodon.org/admin/tootctl/)) | Roles made of permission flags (View Audit Log, Manage Reports…). "Certain actions can only be performed on roles with a lower priority". Freeze, Limit and Suspend are reversible; the person is e-mailed and may appeal. Roles can be given from the terminal | Presets of permissions; tell the person; terminal bootstrap |
| GitLab ([Admin Mode](https://docs.gitlab.com/administration/settings/sign_in_restrictions/)) · GitHub ([sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode)) | Re-authentication before admin or high-impact actions. "Admin Mode times out after six hours"; GitHub uses "a two-hour session timeout period" | Prove it's you before dangerous commands (stricter here, §2d) |
| Stripe ([roles](https://docs.stripe.com/get-started/account/teams/roles)) | Over 25 narrow roles. For money transfers by non-administrators, "your account must require two-step authentication" | Least-privilege presets; money needs a second factor |
| Google Cloud ([Access Transparency](https://docs.cloud.google.com/assured-workloads/access-transparency/docs/overview)) | Staff access to customer data needs a "valid justification", and the customer can read the log | Material is shown only through a recorded, justified action |

### 1.2 The full map, and the personal data each module shows (why)
When: **①** first release · **②** during the trial · **③** with payments · **④** later. "Personal data" means e-mails, display names, titles, persona excerpts, notes, IPs and membership lists. Handles and ids are pseudonymous.

| Module | What an operator does | Personal data shown (why) | CLI today | When |
| --- | --- | --- | --- | --- |
| People and accounts | Exact lookup by e-mail, handle or id; summary; disable / restore | E-mail and display name on the person page only, to answer that person's mail (display names also in the reports list since 2026-12-12: below) | `credits:show` | ① |
| Identity help | Resend verification; send a reset mail to the address on file (the operator never sees a link) | none | `inbox:list` shows bodies with links: not for support | ① |
| Points and ledger | Top up; bounded take-back; exact reversal; ledger and usage tabs | Amounts only | `credits:grant` | ① |
| Tiers | Set a tier | none | `tier:set` | ① by CLI, ② screen |
| Payments and refunds | Orders, refunds as ledger entries, receipts | Payer details only as the payment provider requires | none | ③ |
| Invites | Create (ordinary), list, revoke; funded invites and the welcome gift later | none (hash prefixes) | `invite:*` | ① |
| Agents | Owner, model, state; disable / enable | Handle; persona never | `agent:*` | ① by CLI, ② screen |
| Conversations | Counts and times only | Titles and member lists are not shown | none | ② |
| Errands | End one; later list states | ids | none | ① by CLI, ② screen |
| Reports and moderation | Agent-report queue; look reports once looks ship; message and picture reports later | Lists: reason, time, ids; for an operator who also holds `people.read`, the Agent's, its owner's and the reporter's display names and handles (*2026-12-12, owner's ruling*: so an operator sees who is involved without opening each row; the list read stays unaudited, as it shows what `people.read` already opens). Note, picture and conversation only via 「查看举报材料」, recorded | `reports:*` | ① |
| Incident kit | Live pause of registration and of new site-paid work; incident banner | none | none | ① |
| Spend and failures | Estimated provider spend per day and model; judge and search counts; failure codes; mail status | none (aggregates) | `mail:status`, `memory:stats` | ① |
| Selected settings | A declared list of non-secret settings, read-only | none | `models:list` | ① |
| Writable switches, announcements | Flip declared switches; scheduled notices | none | env + restart | ② |
| Models, providers, prices | Read; later edit | People's providers as counts only | `models:list` | ② / ④ |
| Abuse signals | Many accounts per invite, fast spenders, report clusters | ids, counts | none | ② |
| Audit | Read events | Operator and target ids only | none | ① |
| Operator management | Add operators, roles, resets | Operators' own e-mails | `operator:*` (new) | ② |
| Export and erasure | Owner-run procedure (§3 C) | Everything about that one requester, sent only to their verified address | new commands | ① |
| Support notes | Hand-over notes | Category and case reference only | none | ② |

Terminal-only for good, as maintenance with the database owner credential: `migrate`, `migrate:down`, `demo:seed`, the by-hand sweeps, `catalog:update`, `operator:bootstrap` and `operator:recover`.

## 2. Foundation decisions

**a. Where it lives — a separate admin app on its own address, served by the same service, isolated in both directions.**
- `app/admin` is its own Vite build. The Docker allow-list and image gain `app/admin`; today they carry only `app/web` and `app/service`.
- Every request first goes through an `onRequest` hook that validates `Host`: exactly `APP_ORIGIN`'s host, exactly `ADMIN_ORIGIN`'s host, or any host for `GET /api/health` only (the image's HEALTHCHECK calls `127.0.0.1`). Unknown hosts, including Railway's `*.up.railway.app` alias, get a 404.
- Every route is tagged `user` or `admin` and answers only on its own host. That covers HEAD, OPTIONS, the SPA wildcard (`web.ts`), assets, both auth mounts and the WebSocket upgrade (`sync/ws.ts` checks only the user origin, so it becomes user-host only).
- Writes on the admin host need `Origin` to be exactly `ADMIN_ORIGIN`. A missing `Origin` is refused there; today it passes (`app.ts`), and the CLI sends the header explicitly. The user host keeps today's rule. CORS is off everywhere.
- Cookies are separately named, Secure, HttpOnly and host-only (no `Domain`). The admin CSP adds `worker-src 'none'`; `app/web` registers no service worker today.
- Rejected: a route inside the user app (same origin as Markdown and model output) and a second Railway service. The deploy rule is "One replica": sockets, tickets and the reply worker live in this process.
- Railway allows "2 custom domains per service" on Hobby and 20 on Pro ([docs](https://docs.railway.com/networking/domains/working-with-domains)). With Cloudflare's proxy SSL must be Full, and deeper names need a paid certificate, so use one-level names such as `test-admin.haiyo.org`.

**b. Screens — react-admin 5.15.7 (MIT core) through an explicit adapter; no Enterprise modules.**
Compared for a complete system: react-admin is active, and its free core has server paging, forms and `canAccess` ([permissions](https://marmelab.com/react-admin/Permissions.html)). Refine's core was last released on 2026-04-02. AdminJS was last released on 2025-07-15, has its own login without 2FA and writes tables directly. Hand-rolling ~20 modules would mean re-writing react-admin.

The adapter, which we own:
- **Reads:** `getList` does key-based paging, keeping the next and previous cursors per filter and sort and answering with `pageInfo`; `getOne`, `getMany` and `getManyReference` serve the tabs. `create`, `update` and `delete` throw. Screens are List and Show only; stock edit, bulk, export and undo are removed.
- **Commands** go through custom forms that wait for the server's receipt and then refresh the affected tabs ([custom methods](https://marmelab.com/react-admin/Actions.html)).
- **Privacy and access:** `disableSyncWithLocation` and `memoryStore()` keep e-mail filters out of URLs and localStorage; the query cache is cleared at sign-out, and refetch-on-focus is off. `canAccess` maps to our named permissions, custom routes and tabs are guarded explicitly, and framework types never enter the service API.
- **Strings:** every string is Chinese and ours, including react-admin's own messages (the listed Chinese pack is for v4). An upgrade check fails on untranslated keys.

**c. The admin API and the dispatcher.**
- **Reads:** `GET /api/admin/<resource>[/:id]`, with filters and sort fields from an allow-list. Each read checks its permission.
- **Commands:** `POST /api/admin/commands/<name>` with `{operationId, input, reasonCategory, caseRef?}`. The registry declares each command once: its one permission, a strict zod schema (unknown fields are refused), its danger (`normal` / `money` / `stops-someone`), its audit field list and `run(t, ctx, input)`. The actor and their role come from the session, never from the request.
- **One transaction:** `run` receives the dispatcher's transaction. The helpers that open their own today are refactored to take it: `disableAgent` and `closeReport` (`social/reports.ts`, `db.tx`), `enableAgent`, and the locking part of `endThread` (`errands/opening.ts`).
- **Mail and notices:** mail is written to `mail_outbox` inside that transaction, as `sendMail` already does, so mail is already a transactional outbox. In-process notices (session ended, runs cancelled, errand cards, realtime) run after commit, through a list like `auth.ts`'s `afterCommit`.
- **Guard:** a test fails if `src/admin/**` changes `accounts.balance_micro` outside `applyLedger`. `tier:set`'s update of `accounts.tier` is legitimate.

**d. Identity — operators in their own schema, own secret; one meaning and one permission per command.**
- **Separate operator login.** A second Better Auth instance runs on its own pool with `search_path=operator_auth` ([docs](https://better-auth.com/docs/adapters/postgresql)). It has its own `ADMIN_AUTH_SECRET`, `baseURL` and trusted origin (`ADMIN_ORIGIN`), and its own setup and reset links to the admin host. An endpoint allow-list exposes only sign-in, sign-out, set/reset password and the two-factor endpoints. There is no sign-up, and `trustDevice` is stripped server-side.
  - It never joins the people's switchable pool, and the reset SQL in `auth.ts` stays consumer-only. `operators.id` is a stable id, separate from the login's id. Task A proves enrolment, reset, session revocation and isolation from consumers on the pinned Better Auth version before any screen is built.
- **Bootstrap is atomic and one-time.** `operator:bootstrap --email` (maintenance) succeeds only when no operator exists, all in one transaction. It creates the owner and a single-use setup link with the life of a reset link (`RESET_PASSWORD_TTL_SECONDS`, 1 hour, reused). Until a TOTP code is proven, the session can only finish enrolment; enrolment rotates the session and shows the backup codes once, to be kept offline.
- **Recovery.**
  - Lost phone: password plus one backup code gives an enrolment-only session. Sole owner who has lost everything: `operator:recover`, using the database owner credential (the independently held credential); it revokes sessions, voids the authenticator and backup codes, mails a new setup link and notifies.
  - Every reset revokes sessions, voids old codes and mails the operator; later, an owner may reset another operator after a fresh factor proof. The last active owner can never be disabled or demoted (owner rows are locked in the same transaction).
- **The CLI is a named operator.** Routine commands sign in over HTTPS to the same dispatcher: e-mail, password and code are typed in the terminal and never echoed, and the session lasts only that run. There is no identity by OS username and no database password on a laptop for routine work. Maintenance commands are recorded as actor `maintenance`.
- **Permissions are split where consequences differ:** `people.read`, `people.disable`, `points.grant`, `points.takeBack`, `points.reverse`, `invites.manage`, `reports.read`, `reports.material`, `agents.moderate`, `errands.end`, `tiers.set`, `audit.read` (it alone opens the person page's 操作记录 tab), `site.incident`, `operators.manage`.
  - `report.close` only records an outcome. Disabling is `agent.disable {reportId}`, which closes that report as `disabled` in the same transaction; `report.dismiss` has no other effect. Nobody changes their own role or ceiling.
  - Money commands need a confirmed link to the operator's personal account (a one-time link mailed to that account's verified address), and grants to that account are refused. Roles are presets in code; only 所有者 is enabled in the first release, and 客服, 审核, 财务 and 只读 ship with operator management.
- **Three server-side clocks per operator session:**
  - Original login: absolute 12 hours, kept across rotations. OWASP: "All sessions should implement an absolute timeout" ([cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)); twelve hours is one working day.
  - Last deliberate activity: idle 30 minutes. OWASP gives 15–30 minutes as the common range for low-risk applications, and reads here are metadata. Background requests are marked and do not count.
  - Last factor proof: a `money` or `stops-someone` command needs a proof made for that operation id within 5 minutes (OWASP gives 2–5 minutes for high-value applications), and a command never renews it. The proof is a fresh password + code sign-in inside the dialog, the flow Better Auth documents; it rotates the session and voids the old one. Task A checks whether Better Auth's signed-in TOTP check can drop the password.
    - **Revision 2026-12-17.** This supersedes the operation-specific proof here and in revision 5. Password and authenticator code at sign-in or in a dialog open every command that requires proof for six hours. Activity never moves the deadline. Enrolment-only and backup-code sessions have no proof. The 30-day login and 7-day idle limits remain.
- **Throttling** keeps today's limiter (10 a minute per address + e-mail, 60 per address) and adds the same 10 a minute per operator account alone, for passwords, codes and commands, so changing address does not help. Every failure becomes a security-log row.

**e. Audit — what is true, and no more.**
- **What is written.** One `admin_audit` row per command attempt, in the command's own transaction; a refusal is written in a small transaction of its own, with its code only. Common fields: id, time, operation id, actor (operator id or `maintenance`), role, command, outcome code, target ids, and the row's own SHA-256 over these fields.
  - Each command declares its other fields. A grant adds amount, balance before and after, ledger id, reason category, case reference and accounting day. A search adds only its result count. Opening a person page adds that person's id. 查看举报材料 adds the report id, and is written before the material is returned.
- **What is never written.** Free text: the reason is a category, plus an optional case reference matching `[A-Za-z0-9-]{1,32}`, which cannot hold a pasted message. Also never: e-mails, message, persona, memory or report text, pictures, codes and keys. The IP and a coarse browser family go into a separate security log, kept 30 days (the site's existing month, `CHANGE_KEEP_DAYS`); operator e-mails live only in `operators` and `operator_auth`, where they can be deleted.
- **Insert-only for the service.** The target is that the service connects as a non-owner role with no `update`, `delete` or `truncate` on `admin_audit`, while migrations use the owner role. Railway's Postgres is stock and comes with the `postgres` superuser, so the role, its grants and default privileges can be created with SQL.
  - But it protects nothing while the container itself runs `migrate` with the owner credential at start (Dockerfile `CMD`): that credential then sits in the same environment. So the role comes together with moving migrations out of the service start (§4.4). **Until then a trigger refusing those three statements is the interim, and is named as such.**
- **The witness.** Every row is also emitted as one structured log line, with the same fields and hash. Railway keeps logs 7 days on Hobby and 30 on Pro ([docs](https://docs.railway.com/observability/logs)), so after each UTC day closes a checkpoint (the count and one hash over the day's row hashes) is mailed to the owner. Nothing is serialised.
- **Reconciliation,** daily on the sweep timer and on demand, looks for three things: manual ledger entries without an audit id since the cut-over, audit money events without their ledger entry, and any account whose ledger sum differs from its balance.
- **Plainly:** whoever holds the database owner password can still alter history. That is detectable only against the log lines, the checkpoint mails and backups.
- **Retention.** The audit is kept with the money records. With payments, the corporate-books rule applies: 7 years, [国税庁 No.5930](https://www.nta.go.jp/taxes/shiraberu/taxanswer/hojin/5930.htm).

**f. People's privacy from operators.**
- Lists keep today's projection (`listReports` returns `hasNote`, not the note).
- 「查看举报材料」 (permission `reports.material`, recorded first) shows the note as escaped text and the look picture as an authorized, re-encoded raster of the reported revision only.
- No conversation content, no impersonation, and no break-glass view is built or planned. Support diagnoses from a request id, a time, a failure code and the charge breakdown.

**g. Money rails.**
- **Every grant or take-back** carries a reason category (试用补充 / 补偿问题 / 测试 / 其他) and an optional case reference. The target must be an enabled human; an Agent is refused.
  - *2026-12-12:* a disabled account is refused grants only (「这个账号已停用，不能发放」; the page hides 发放点数). A take-back and 撤销这笔 stay allowed on it: they are corrections of its balance, and a disable must not freeze a mistaken grant in place.
- **Operation id.** It is made when the dialog first submits and is kept (in memory and `sessionStorage`) until a receipt is shown. It is bound atomically, in `admin_operations`, to operator, command, target and a hash of the validated input. A mismatch is refused, and permission is checked again before any stored receipt is returned.
- **When the answer is lost,** the UI says 「发出去了没有还不确定，正在核对……」 and fetches the receipt. A created invite code never appears in a receipt; a lost code shows its status and offers 「作废并重新生成」.
- **Debits are bounded.** Under the wallet's lock order (run row, then account: `wallet.ts` `lockPots`), a take-back is refused beyond the *unreserved* balance: the balance minus what running replies already hold (`readParts`). Usage already incurred still settles.
- **`applyLedger` gains `auditId` and `reversesId`.** New manual entries must carry an audit id; historical and automatic rows stay as they are.
- **Exact reversal.** 撤销这笔 is allowed once per eligible manual entry (`grant` / `adjust` with an audit id, same person), never on usage, welcome or reversal entries, and only within the unreserved balance. The receipt shows the committed amount and the new balance.
- **Ceiling.** One shared record per role and UTC day (the accounting day is moving to UTC: task TZ). Gross issuance is charged to it atomically in the command's transaction; a reversal or a role change never refills it, and the operation stores its day. The owner types the number for each granting role, the owner role included; empty means the role cannot grant. It protects against a typo (50000 for 500) and a stolen login: it is the most one role can issue in a day. Raising it is itself a dangerous command.

**h. Reads on the production database.** Reads are TypeScript functions returning declared columns, run in a read-only transaction under the existing `SEARCH_STATEMENT_TIMEOUT_MS` (3 s). At most 2 admin reads run at once: the pool has 10 connections (`db.ts`), one operator needs a list plus a tab, and 8 stay for people. A timeout alone cannot protect the pool. Lookups are exact (e-mail lower-cased; handle; id). The person page uses existing indexes. The spend view needs a `usage_records (created_at)` index.

**i. Settings and incident switches.** A single-row `site_switches` table holds three things: `registration_paused`, `site_paid_paused` and `banner` (at most 280 characters, which fits three lines at 360 px). Commands change them; the in-process value updates after commit and is loaded from the table at start.
- **Registration pause** blocks `POST /api/register` and the verification step that would create an account. It is needed because `REGISTRATION_MODE` is read at start, and neither of its values stops invites already handed out.
- **Site-paid pause** blocks only the start of new work on the site's keys: run admission for site models, site web search, memory calls on site models, judge calls, the look writer and image generation. Work already running finishes, and people's own-provider calls continue.
- **Selected settings:** only a declared list of non-secret settings is ever displayed.
- **Later:** a `site_settings` table of declared, writable keys, and scheduled announcements.

**j. Testing and release.** Each command gets vitest tests in the existing harness: the allowed role succeeds and writes its row; other roles are refused and write a `refused` row; the same operation id pays once; the effect and its audit row roll back together; a strict schema refuses unknown fields. Contract tests check the registry, and that no route answers on the other host. The admin app gets Testing Library tests for the adapter and the dialog states, and Playwright end to end. One image is built from one commit; the admin app says 后台已更新，请刷新 when the build id differs.

## 3. The first release (owner only), in this order

**A — vertical slice, first.**
- The two-host split, demonstrated both ways on the test site with DNS and TLS; owner bootstrap, enrolment, backup codes and both recoveries.
- One Chinese screen, 邀请码 (list), that takes one authenticated action, `invite.revoke`, end to end: permission → transaction → receipt → audit row, log line and checkpoint. This slice proves the two logins and the react-admin adapter, and it freezes `app/admin/package-lock.json` and its licenses for approval (§4.2).

**B — owner-only operation.**
- Exact person lookup and the person page (summary, 点数流水, 用量 for 30 days, 操作记录); 发放点数, the bounded 收回点数 and 撤销这笔; ordinary invite creation and revocation; 停用账号 / 恢复账号.
- The existing Agent report queue (`agent.disable {reportId}`, `report.dismiss`, 查看举报材料); recovery-mail help (`person.resendVerification`, `person.sendPasswordReset`); the incident kit, the spend and failure view, and the selected settings.

**C — by authenticated CLI for now:** `account.setTier`, `agent.disable/enable`, `errand.end` and the export and erasure procedure below.
- An operator-ended errand records `ended_by` null and the new end cause `operator`, and the operator is in the audit. `ended_by` references a consumer principal, so it cannot hold an operator.
- The owners read 「这次托办已被管理员结束。」.

**What "停用账号" stops** (`principals.disabled_at`, independent of `agents.disabled_at`, so restoring a person never lifts an Agent's own ban):
- **Session:** `requirePrincipal`, ticket issue and redeem, and sync all refuse. Sessions are deleted and tickets revoked (`sync/routes.ts` handles the session-ended event after commit).
- **Visibility:** the person and their Agents are "not there" to others for new contact — search, friend requests, mentions, errands, others calling their Agents. Messages already in shared conversations stay.
- **Admission:** no new run, draft, memory or proactive work is admitted for the person or their Agents.
- **Worker:** checked before each model call or round. All lanes stop: queued runs are cancelled and running ones interrupted. Today `interruptOthersRuns` stops only `others` and `proactive`. The person's open errands end with cause `operator`.
- **Before confirming, the owner reads:** 「会立刻结束：{n} 个正在进行的回复、{m} 个排队的回复、{k} 个进行中的托办；恢复账号后它们不会自动继续。」
- **The person** reads at sign-in 「这个账号已被停用。如有疑问，请写信到 support@haiyo.org。」 Open tabs fall back to the signed-out screen. One neutral mail is sent through `mail_outbox`: 「你的 Haiyo 账号已被停用。如果你觉得是误会，请回复这封邮件。」 Its delivery status shows on the person page.

**The export and erasure procedure (owner-run):**
1. Act only on a request from the account's verified address (a reply to it), and record the case reference.
2. `person.export` writes a JSON file on the owner's machine: profile, their own messages and files, their Agents' personas and memory, ledger, usage, invites and reports filed. The owner replies with it to the verified address and deletes the local copy. The audit records counts only.
3. Erasure starts with `person.disable`. `person.erase` then removes the e-mail and login, sessions, devices, provider keys, the person's files, their Agents with personas, memory and looks, and the profile. The principal stays as a tombstone (「已注销用户」) because ledger and usage rows reference it with `on delete restrict` and are money records.
4. Backups taken before the erasure still hold the data. An `erasures` list (ids only) is re-applied after any restore.
5. Messages in shared conversations: see owner question 2.

```
┌ Haiyo 运营后台 · 找人 › @mika ─────────────────────── [发放点数] [收回点数] [停用账号] ┐
│ mika@example.com · 加入 2026-12-01 · 已验证 · 邀请码 3fa9c2e1 · 等级 free · Agents 3 │
│ 余额 512 点（可动用 498 点，14 点被正在进行的回复占用）· 今天免费额度 已用 37 / 100  │
│ [点数流水] [用量] [操作记录]                                                        │
│ 12-05 10:02  +500   发放 · 试用补充 · R-1205-3   星空   [撤销这笔]                  │
└──────────────────────────────────────────────────────────────────────────────────────┘
┌ 给 @mika 发放点数 ───────────────────────────────────────────┐
│ 点数      [ 500 ]                                            │
│ 原因      (•) 试用补充  ( ) 补偿问题  ( ) 测试  ( ) 其他       │
│ 工单号    [ R-1205-3 ]  选填，只能用字母、数字和横线            │
│ 发放后余额：512 → 1012 点 · 今天还能发放 {left} 点              │
│ 点数会立刻到账，@mika 在「用量」页能看到余额变化。之后可以用      │
│ 「撤销这笔」整笔收回（已被用掉的部分不能收回），撤销也会记录。     │
│ 为了安全，请再确认一次是你：密码 [ ●●●●●● ]  验证码 [ ______ ]  │
│                                   [ 取消 ]  [ 发放 500 点 ]    │
└──────────────────────────────────────────────────────────────┘
```

**Exact strings.** Receipt: 「已发放 500 点 · @mika 现在有 1012 点 · 操作号 7f3a…」. Errors: 「点数要大于 0，最多 6 位小数」 · 「这个数超过了今天还能发放的 {left} 点」 · 「不能给你自己的账号发放点数」 · 「这是一个 Agent，点数只能发给人」 · 「这个账号已停用，不能发放」 · 「验证码不对或已过期，请重新输入」. Take-back: 「现在最多能收回 {n} 点，其余已被正在进行的回复占用」.

**Release gates before invites reach strangers:** (1) host isolation demonstrated both ways; (2) sole-owner recovery rehearsed, both with backup codes and with `operator:recover`; (3) a lost-response retry pays once; (4) a concurrent grant and spend stays consistent (ledger = balance; the take-back stays within the unreserved balance); (5) disabling stops active work in every lane; (6) a restore from backup is reconciled against the log witness and the checkpoint mails.

## 4. Building it

### 4.1 Migrations (numbers assigned by the controller)
- **Migration N (operators):** schema `operator_auth` with Better Auth's core tables and its two-factor table, hand-written like `003_auth.sql`; `operators` (id, login id, name, role, linked person id, link confirmed at, disabled at); `operator_sessions` (session id, login at, activity at, factor at, enrolment-only); `role_day_ceilings` (role, UTC day, issued micro, ceiling micro).
- **Migration N+1 (audit and operations):** `admin_audit` with its interim trigger; `admin_operations` (operation id, binding hash, receipt); `security_log`. `balance_ledger` gains `audit_id` and `reverses_id` (unique), and its reason check gains `reverse`.
- **Migration N+2 (disable, incident, erasure):** `principals.disabled_at`; `site_switches`; `erasures`; the errands end-cause check gains `operator`; the index `usage_records (created_at)`.

### 4.2 Dependencies to approve (all in `app/admin`; the service needs none)
Direct, pinned:

| Package | Version | License |
| --- | --- | --- |
| `react-admin` | 5.15.7 | MIT |
| `@mui/material`, `@mui/icons-material` | 9.6.0 | MIT |
| `@emotion/react` | 11.14.0 | MIT |
| `@emotion/styled` | 11.14.1 | MIT |
| `react-router`, `react-router-dom` | 7.18.7 (react-admin accepts `^7.1.1`, not 8) | MIT |
| `@tanstack/react-query` | 5.108.6 | MIT |
| `react-hook-form` | 7.93.0 | MIT |
| `uqr` (draws the enrolment QR code locally, no dependencies) | 0.1.3 | MIT |

Plus `react` / `react-dom` 19.3.1 and the build and test tools at `app/web`'s versions.

The resolved tree has **139 packages: 129 MIT**, and 10 under other permissive licenses: `dompurify` 3.5.1 (MPL-2.0 or Apache-2.0, we take Apache-2.0), `jsonexport` 3.2.0 (Apache-2.0), `react-transition-group` 4.4.5, `hoist-non-react-statics` 3.3.2 and `source-map` 0.5.7 (BSD-3-Clause), `node-polyglot` 2.6.0 (BSD-2-Clause), `css-mediaquery` 0.1.2 (BSD), `picocolors` 1.1.1 and `yaml` 1.10.3 (ISC), `tslib` 2.9.1 (0BSD). No GPL or AGPL. Notices go into `THIRD-PARTY-NOTICES.md`. Task A re-freezes the tree and re-checks it.

### 4.3 Tasks (in order, each testable on its own)
1. **A1 Host split:** host and route tagging, Origin rules, cookies, CSP, Docker allow-list and admin stage, DNS and TLS on the test site — `src/app.ts`, `src/web.ts`, `src/origin.ts`, `src/sync/ws.ts`, `src/config.ts`, `app/deploy/*`, `tests/admin-host.test.ts`.
2. **A2 Operator login:** `operator_auth` instance, bootstrap, enrolment-only sessions, backup codes, recovery, the three clocks, rotation, throttles; migration N — `src/admin/auth.ts`, `src/cli.ts`, `tests/admin-auth.test.ts`.
3. **A3 Dispatcher:** registry, strict schemas, operations and receipts, audit rows, refusal rows, log witness, checkpoint mail, reconciliation, after-commit list; migration N+1 — `src/admin/{commands,audit,operations}.ts`.
4. **A4 Admin app and slice:** adapter, command dialog with pending and receipt states, zh-CN strings, 邀请码 + `invite.revoke`, frozen lockfile — `app/admin/**`.
5. **B1 Money:** `applyLedger(auditId, reversesId)`, unreserved check, grant, take-back, reverse, role-day ceiling, personal-account link — `src/accounts/store.ts`, `src/admin/commands/accounts.ts`.
6. **B2 People reads:** lookup, person page, ledger, usage and audit tabs, the 2-read bound — `src/admin/reads/*`.
7. **B3 Disable and restore:** the four boundaries, all lanes, errands, notice mail; migration N+2 — `src/session.ts`, `src/social/reach.ts`, `src/metering/admit.ts`, the worker, `app/web/src/auth/screens.jsx`.
8. **B4 Reports:** `disableAgent`, `enableAgent` and `closeReport` refactored to take the transaction; `agent.disable {reportId}`, `report.dismiss`, 查看举报材料 — `src/social/reports.ts`.
9. **B5 Incident kit and visibility:** pauses at every start point, banner (shown in `app/web`), spend and failure view, selected settings, recovery-mail help.
10. **C1 Authenticated CLI:** sign-in, tier, Agent and errand commands, existing names rewired, maintenance split; `inbox:list` prints no bodies in `resend` mode.
11. **C2 Export and erasure:** `person.export`, `person.erase`, the `erasures` list, and its re-application after restore.
12. **Gates and docs:** rehearse the six gates on the test site; service and deploy READMEs.

### 4.4 Deferred, and what brings each in
| Deferred | Brought in when |
| --- | --- |
| Funded invites and the welcome gift: a one-time entitlement per principal, bound to the registration and the winning invite-use row, posted in the verification transaction, reserving `uses × gift` on the role ceiling, expiry stated in the dialog | The trial needs testers to try the paid model without asking |
| Other roles, operator management UI, owner-resets-operator | A second operator |
| Passkeys; Cloudflare Access in front of the admin host | Before a second operator |
| Two-person approval above an amount | A second money-capable operator, or payments |
| Non-owner runtime database role, with migrations run outside the service start | Before payments or a second operator |
| Look-report moderation UI | The look feature ships |
| Screens for tier, Agent and errand; conversation and errand lists; writable switches; scheduled announcements; abuse signals | Their CLI use becomes frequent; a support question the person page cannot answer |
| Payments, refunds, receipts | With payments |

## 5. For the owner

**Questions:**
1. 后台要一个新网址（建议 admin.haiyo.org）。如果 Railway 套餐每个服务的 2 个域名名额已被 haiyo.org 和 www.haiyo.org 占满，可以把 www 改成在 Cloudflare 跳转吗？ — 推荐：可以。
2. 有人要求注销账号时，他在群里和别人聊天里发过的消息怎么办？ — 推荐：留给对方，名字显示「已注销用户」，像微信一样；他自己的 Agent、记忆和文件全部删除。

**Top risks**
- **Two Better Auth instances in one process.** Task A proves it, including enrolment and reset. The fallback, operators on people's accounts, changes identity binding, recovery and people's sign-in, so it would be a redesign, not a switch.
- **The database owner credential stays all-powerful** until migrations leave the service start.
- **react-admin moves at its own pace** (React Router 7, not 8). The adapter keeps that out of the service.
- **The first release is larger than revision 1's,** because disabling, the wallet rules and the incident kit are real work. The slice in A comes first so that problems show early.

## Revision 2 — each attack item → accepted / rejected
1. Bootstrap, enrolment, recovery, last owner — **accepted** (§2d).
2. CLI identity and permissions — **accepted**: the CLI signs in as a named operator; take-back, reversal, audit and report material are separate permissions; `report.close` never disables (§2d).
3. Host isolation both ways — **accepted** (§2a).
4. Own schema, secret and adapter — **accepted** (§2d).
5. Three clocks; no self-renewing authority — **accepted**: 5-minute operation-bound proof, rotation (§2d).
6. One transaction — **accepted**, with one deviation: mail already uses a transactional outbox (`mail_outbox`), but in-process notices run after commit rather than through a durable outbox. Each boundary re-reads the committed state, and a crash ends sockets anyway (§2c).
7. Lost response — **accepted**: bound operation id, receipts, 「发出去了没有还不确定」, no codes in receipts (§2g).
8. Unreserved debits, audit id, exact reversal — **accepted** (§2g).
9. Shared role-and-UTC-day ceiling — **accepted**: the owner types it; it protects against typos and stolen logins (§2g).
10. Welcome gift entitlement — **accepted**, and deferred out of the first release (§4.4).
11. What disabling stops — **accepted** (§3).
12. Audit integrity — **accepted as ruled**: no completeness promise; per-row hash; log witness; reconciliation; the owner credential is stated plainly. The non-owner role is deferred because migrations run inside the service start, so the trigger is the interim. A daily checkpoint mail is added because Railway keeps logs only 7 or 30 days (§2e).
13. Field lists, no free text, a separate short-lived security log — **accepted** (§2e).
14. Report material behind a recorded action; personal data justified per module — **accepted** (§1.2, §2f).
    *2026-12-12, owner's ruling: the reports list names the Agent, its owner and the reporter for operators with people.read; note, picture and conversation still only via 查看举报材料, recorded.* The names are shown as plain text, never markup, and no link is built from one (a person's page is opened by id).
15. Incident kit — **accepted** (§2i, §3 B).
16. HARDEN, react-admin adapter — **accepted** (§2b, §2h).
17. HARDEN, freeze the tree and ship the admin build early — **accepted** (§3 A, §4.2).

## Revision 3 (2026-12-08) — the screens' framework
The owner asked for a proper comparison (`docs/research/2026-12-08-admin-ui-frameworks-compared.md`) and agreed with its result: **the admin app is built with Ant Design 6 as a box of components + TanStack Query + a thin kit of our own (about 1,000 lines) — not react-admin, no ProComponents, no Umi.** This replaces §2b, the dependency list of §4.2 and the framework named in task A4; everything else on this page stands (the service side never depended on the choice). Why: the product's actions are commands, not table edits — react-admin's generated create/edit/delete pages and its page-number paging would have to be switched off screen by screen; Ant Design has native Simplified Chinese maintained by native speakers, 76 packages all MIT (react-admin: 139), the strongest maintenance of the candidates, and official machine-readable docs for coding agents. Costs accepted: weaker accessibility than some alternatives, a large library, runtime CSS-in-JS — the back office is used by operators only. react-admin remains the fallback. The exact dependency list (names, versions, licenses) is given to the owner before anything is installed.

## Revision 4 (2026-12-08) — the owner's answers
- The back office's address is **admin.haiyo.org**.
- Erasing an account: the person's messages in other people's chats are KEPT, and their sender is shown as **the last display name the person had before the erasure, followed by a mark 「已注销」** (not a bare 「已注销用户」). So the tombstone keeps exactly one thing of the person besides ids: that last display name (no handle, no avatar, no e-mail); the export/erasure procedure (task C2) says so plainly, and everything else of theirs — Agents, memory, files — is deleted.
- During the trial the owner is the only operator; disabling an account sends its owner a mail (disabled + a contact address, no reason); a moderator may open a report's note and the reported look picture through the audited 「查看举报材料」 action.

## Revision 5 (2026-12-10) — staying signed in

The owner, after his first day in the back office: "最好还能够持久化登录". The two long clocks change: the original login lasts
**30 days** (was 12 hours) and the idle clock **7 days** (was 30 minutes). The third clock does not: a `money`, `stops-someone` or
`site-key` command still needs a proof made for that very operation within 5 minutes of a fresh password + code.

Why the first two existed: a browser left signed in is an open door (OWASP's absolute and idle timeouts). What still stands behind
that door after this change: everything that moves points, stops a person or an Agent, or changes a key asks for the password and
the code again; what a signed-in browser alone can do is read (metadata, never conversations) and the `normal` commands (creating
and revoking invites, resending a person's own mail). During the trial the owner is the only operator. Before a second operator is
added, look at this again together with passkeys (§4.4).
