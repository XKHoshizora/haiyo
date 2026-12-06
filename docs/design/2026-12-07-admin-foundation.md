# The back office (运营后台) — foundation design

Status: design for review, no code. Builds on [2026-12-07-admin-backoffice-and-trial-points.md](../research/2026-12-07-admin-backoffice-and-trial-points.md)
(what exists — a command-line tool only —, the license survey, the trial-points options) and replaces its "small `/admin` section"
with the owner's direction of 2026-12-07: **the foundation of a complete back office, so the first small release is never torn
down.** Web sources read 2026-12-06; package facts from `npm view` the same day; code facts from this worktree.

## 0. The whole idea on one page

```
  people ──► haiyo.org (user app, app/web)              operators ──► admin.haiyo.org (admin app, app/admin)
                 │ /api/*                                                 │ /api/admin/*   (404 on haiyo.org)
                 ▼                                                        ▼
   ┌──────────────────────────── the same Railway service, one process ─────────────────────────────┐
   │  people's login (Better Auth, as today)          operators' login (2nd Better Auth, op_* tables, │
   │                                                   password + 6-digit code, no sign-up)          │
   │  user routes                                     admin READS ──────── admin COMMANDS (named)     │
   │        │                                              │                 │  permission check      │
   │        └──────────► the same domain functions: applyLedger, createInvite, disableAgent, ... ◄─┘  │
   │                                                                          │  + one audit row      │
   └───────────────────────────────── Postgres ───────────────────────────────┼─────────────────────┘
                                                        CLI (thin caller) ───┘   admin_audit: append-only
```

- **Two front doors, one engine.** People use haiyo.org; operators use their own address on the same service. People never download admin code.
- **Every operator action is a named command** (`account.grantPoints`, `person.disable`, …), written once, used by the page and the terminal alike. Money still moves only through `applyLedger`; nothing edits a table directly, ever.
- **Operators have their own logins** (not people's accounts) with an authenticator code at every sign-in; **every command leaves an audit row** the service cannot quietly rewrite (who, when, what, why, before and after).
- **Operators see metadata, never conversations.** No "read their messages" button exists or is planned.
- **Screens are built on react-admin** (free, MIT), so lists, filters, forms and dialogs are not re-invented for ~20 modules.
- **First release:** find a person, see points and usage, grant or take back points, set a tier, invites with a welcome gift, disable a person or an Agent, end an errand, the reports queue, the audit log, operators.

## 1. What a complete back office covers

### 1.1 How mature products organise theirs

| Product (source) | How it is organised | What we take |
| --- | --- | --- |
| Mastodon ([roles](https://docs.joinmastodon.org/admin/roles/), [moderation](https://docs.joinmastodon.org/admin/moderation/), [tootctl](https://docs.joinmastodon.org/admin/tootctl/)) | Admin pages in the app; roles Owner / Admin / Moderator, each a set of permission flags (View Dashboard, View Audit Log, Manage Users, Manage Reports…) with a priority: "Certain actions can only be performed on roles with a lower priority". Freeze / Limit / Suspend are reversible; the person is e-mailed and may appeal. Roles are given from the terminal (`tootctl accounts modify --role`) | Role presets made of permissions; terminal bootstrap; reversible actions; tell the person |
| GitLab ([Admin Mode](https://docs.gitlab.com/administration/settings/sign_in_restrictions/)) | Admins re-authenticate before administrative tasks; "Admin Mode times out after six hours" | Confirm-it's-you before dangerous commands |
| GitHub ([sudo mode](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode)) | Re-authentication before high-impact actions; "a two-hour session timeout period", reset by each sensitive action | The window is extended by use |
| Stripe Dashboard ([user roles](https://docs.stripe.com/get-started/account/teams/roles)) | Over 25 narrow roles (Super Administrator, Administrator, IAM Administrator, Analyst, Refund Analyst, Support Specialist, View Only…); for money transfers by non-administrators "your account must require two-step authentication" | Least-privilege presets; money needs 2FA |
| Google Cloud ([Access Transparency](https://docs.cloud.google.com/assured-workloads/access-transparency/docs/overview)) | Staff access to customer data needs a "valid justification" and is logged where the customer reads it | If content access ever exists: reason, and the person sees it |

The common shape: a **person page** at the centre (summary, history tabs, action buttons), **queues**, an **audit log**, **settings**, **dashboards**, and **operator management** with roles.

### 1.2 The full map for this product

When: **①** before invites reach strangers (first release) · **②** during the trial · **③** with payments · **④** later.

| Module | What an operator does there | CLI today | When |
| --- | --- | --- | --- |
| People and accounts | Find by e-mail, handle or id; joined, verified, invite used, tier, balance, Agents; disable / enable | `credits:show` | ① |
| Identity and sessions | Sign a person out everywhere (part of disable); later resend verification, send a reset mail | none | ① / ② |
| Points and ledger | Grant / take back with a reason; reverse one entry; read ledger and usage | `credits:grant` (no operator recorded) | ① |
| Tiers | Set a tier; see what each tier allows | `tier:set` | ① |
| Payments and refunds | Orders, refunds as ledger entries, disputes, receipts | none | ③ |
| Invites and waitlist | Create with uses, expiry, welcome gift; list; revoke; who used a code; later a waitlist | `invite:create/list/revoke` | ① (waitlist ②) |
| Agents | Owner, model, created, disabled; disable / enable. Never the persona text | `agent:disable/enable` | ① |
| Conversations (metadata) | Counts, members, created, last activity. Never a message | none | ② |
| Errands | A person's errands and states; end one | none (participants only) | ① end, ② list |
| Reports and moderation | One queue: Agent reports, look reports, later message and generated-picture reports; close; hide a look | `reports:list/close`; `look:*` designed | ① |
| Models, providers, prices | Read site models and prices; later edit; people's providers as counts only | `models:list` | ② read, ④ edit |
| Site switches and flags | Read the effective configuration (never secrets); later flip declared switches | none (env + restart) | ② |
| Announcements | A banner to everyone or a group, with start and end | none | ② |
| Push and mail health | Mails per day, a refused key, pushes sent / failed | `mail:status`, `inbox:list` | ② |
| Usage and cost dashboards | Sign-ups, active people, site spend per day and model, searches, judge calls, memory counters | `memory:stats` | ② |
| Abuse signals | Many accounts from one invite, fast spenders, report clusters, rate-limit hits | none | ② |
| Audit | Every operator action: who, why, before / after | none | ① |
| Operator management | Add / disable operators, give roles, reset an authenticator | none | ① |
| Data export and deletion requests | Export a person's data; delete on request, keeping what law requires | none | ③ (before public launch) |
| Support notes | Private notes on a person for hand-over | none | ② (second operator) |

Terminal-only for good: `migrate`, `migrate:down`, `demo:seed`, by-hand sweeps, `catalog:update` — machine work, not judgement about people.

## 2. Foundation decisions

**a. Where it lives — a separate admin app on its own address, served by the same Railway service.**
- `app/admin` is its own Vite project and build. The service serves it only when the request's host is `ADMIN_ORIGIN` (`admin.haiyo.org`; for acceptance a one-level name such as `test-admin.haiyo.org`); on `APP_ORIGIN` every `/api/admin/*` is a 404. Own headers: a stricter CSP (no `blob:`, no WebSocket), `X-Robots-Tag: noindex`, `Cache-Control: no-store`.
- Rejected: **a route inside the user app** — same origin, so a script injected into the user app (which renders Markdown and model output) could drive admin calls with an operator's cookie, and the admin code would be downloadable from the public site. **A second Railway service** — "One replica" (`app/deploy/README.md`): sockets, the reply worker and some limits live in one process; "disable this person" must close their sockets and end their replies there. Revisit only if the service ever scales out.
- Railway allows "2 custom domains per service" on Hobby, 20 on Pro ([docs](https://docs.railway.com/networking/domains/working-with-domains)); with Cloudflare's proxy, SSL must be Full and a deeper name (`admin.test.…`) needs a paid certificate — hence one-level names. The host check is routing, not security (anyone can send any `Host`); security is the operator login (d).

**b. Screens — react-admin 5 (MIT core) on Material UI; no paid Enterprise modules.**

| For a complete system | react-admin 5.15.7 (2026-11-13) | Refine core 5.0.12 (2026-04-02) | AdminJS 7.8.17 (2025-07-15) | Hand-rolled |
| --- | --- | --- | --- | --- |
| Large lists: server paging, sort, filters | Built in | Built in (headless: we style all) | Built in, but writes tables itself | Write each |
| Forms and validation | react-hook-form | react-hook-form | Own | Write |
| Buttons calling our commands | The data provider "may contain custom methods, e.g. for calling RPC endpoints" ([docs](https://marmelab.com/react-admin/Actions.html)) | Yes | Record actions | Write |
| Role-aware UI | `canAccess` in the free core ([docs](https://marmelab.com/react-admin/Permissions.html)) | Access provider | `isAccessible` | Write |
| Chinese operator UI | i18n built in; no maintained v5 Chinese pack (`ra-language-chinese` 2022; `@haxqer/…` is for v4): we write one file | i18n provider | Translations | Inline |
| Login | Wraps ours | Wraps ours | **Its own, no 2FA** | Ours |
| Maintenance | Active, 27k stars | Slowing | Dormant | Ours alone |

Choice: **react-admin**. Its Enterprise audit and RBAC modules are not needed: the audit is ours on the server (e), and the server never sends a role what it may not see, so the free `canAccess` only hides buttons. Our data provider implements reads and one `command()` method; `create`, `update`, `delete` throw (no such endpoints exist). Hand-rolled was right for five screens; for ~20 modules it means re-writing react-admin, inconsistently. AdminJS also writes tables directly, bypassing `applyLedger`.

**c. The admin API — `/api/admin/*` in the existing service; every operator action is a named command.**
- **Reads:** `GET /api/admin/<resource>` (paging, sort and filters from an allow-list) and `GET /api/admin/<resource>/:id`.
- **Commands:** `POST /api/admin/commands/<name>` with `{input, reason, idempotencyKey}`. A registry (`src/admin/commands/`) declares each command once: name, the one permission it needs, its zod input schema, its danger (`normal` / `money` / `stops-someone`), and `run()` in one transaction that also writes its audit row. Commands call the existing functions (`applyLedger`, `createInvite`, `revokeInvite`, `disableAgent`, `closeReport`, `endErrand`), never their own SQL on money tables.
- **The CLI becomes a thin caller:** `credits:grant`, `tier:set`, `invite:*`, `agent:*`, `reports:*` keep their names but run the same commands (actor `cli`; `--reason` becomes required); `admin <name> --input '<json>' --reason '…'` runs any other. Nothing twice.
- **No generic table access, ever:** no endpoint takes a table or column name; a test fails if `src/admin/**` writes `accounts`, `balance_ledger` or `usage_records` outside `applyLedger`.

**d. Identity — operators have their own logins in a second Better Auth instance; roles are presets of permissions.**
- Mounted at `/api/admin/auth` on the admin address only; own tables (`op_user`, `op_session`, `op_account`, `op_verification`, `op_two_factor` — Better Auth renames tables with `modelName`, [docs](https://www.better-auth.com/docs/concepts/database)) and own cookie prefix ([docs](https://www.better-auth.com/docs/concepts/cookies)); no sign-up endpoint. An operator may be linked to their personal account (`person_id`) only so nobody can grant points to themselves.
- **2FA is mandatory.** Better Auth's two-factor plugin ships inside `better-auth`, already a dependency ([docs](https://www.better-auth.com/docs/plugins/2fa)); with it on, a sign-in gets no session until the second factor is checked. TOTP (an authenticator app) plus backup codes; "trust this device" never offered. Passkeys later.
- **Rejected:** people's accounts with a role (Mastodon, GitLab) — 2FA would enter every person's sign-in screens, the operator's everyday chat session would carry admin power, and a support hire would need a consumer account. Better Auth's **admin plugin** — it brings impersonation, which we never want, and role strings on people's rows; "disable" we implement ourselves.

| Role | Permissions (first release); each command needs exactly one |
| --- | --- |
| 所有者 owner | all, including `operators.manage`; no grant ceiling |
| 客服 support | `people.read`, `points.grant` (up to the role's daily ceiling), `tiers.set`, `invites.manage`, `audit.read` (own actions) |
| 审核 moderator | `people.read`, `people.disable`, `agents.moderate`, `reports.handle`, `errands.end` |
| 财务 finance | `people.read`, `points.grant`, `points.reverse`, `audit.read`; with payments, refunds |
| 只读 viewer | every `*.read` except the audit |

- **Bootstrap:** `cli.ts operator:create --email <e> --role owner --reason '…'` (as Mastodon's `tootctl`), where `DATABASE_URL` is; it mails a set-password link to the admin address; the first sign-in shows a QR code and the backup codes once. Then owners add operators from the page.
- **One number, 30 minutes, for two things:** signed out after 30 idle minutes, and a `money` or `stops-someone` command needs a sign-in (password + code) no older than 30 minutes, extended by each such command (GitHub's idea, shorter than its two hours because these commands move money and stop people). OWASP: "Common idle timeouts ranges are 2-5 minutes for high-value applications and 15-30 minutes for low risk applications" ([cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)): reads are low-risk metadata, and the dangerous part is re-checked. **Absolute 12 hours** (OWASP: "All sessions should implement an absolute timeout"): one working day, so a stolen cookie dies by evening; people's 7 days is far too long here. The re-check is a fresh sign-in inside the dialog, because Better Auth documents TOTP only in its sign-in flow.
- **Throttling reuses today's sign-in limiter** (10 a minute per address + e-mail, 60 per address, `auth.ts`). **No IP allow-list:** a home line has no fixed address; the practical form is Cloudflare Access in front of the admin address, postponed (§4.4).

**e. Audit — append-only, tamper-evident, readable in the page.**
- One `admin_audit` row per command attempt: time; actor (operator id and role at that moment, or `cli` with the OS user, or `system`);
  command; targets (kind + ids); the validated input (ids, amounts, choices); the operator's reason; before / after for money and status
  fields; result (`ok`, `refused` + code, `failed`); request id; idempotency key; the operator's IP and browser. Refused attempts are
  written after the rollback, in their own transaction (OWASP lists authorization failures among events to log). Opening one person's
  page or one report is recorded as a view; a search records the people it found, not the typed text.
- **Never recorded:** message text, persona text, memory notes, model answers, report notes, picture bytes, passwords, codes, keys.
- **Protection:** a trigger refuses `update`, `delete`, `truncate`; each row stores a SHA-256 over the previous row's hash and its own
  content, so a removed or edited row breaks the chain (the audit page says 记录完整 or where it breaks); each row is also one JSON line
  in the service log, which Railway keeps apart from the database. Honest limit: Postgres owners "can always re-grant their own
  privileges" ([docs](https://www.postgresql.org/docs/current/ddl-priv.html)) and can drop a trigger; whoever holds `DATABASE_URL` can
  rewrite, but not invisibly.
- **Retention:** never deleted while the service runs. With payments, money records need at least 7 years in Japan ("7年間", 10 in some
  cases: [国税庁 No.5930](https://www.nta.go.jp/taxes/shiraberu/taxanswer/hojin/5930.htm)). The audit holds ids, never a person's e-mail.

**f. People's privacy from operators — metadata by default; no content view in the foundation.**
- Screens show counts, times, states, points, ids, handles. A report shows what the reporter sent us for review (their note; a reported
  look picture while it is current), never the shared conversation (only "has a shared conversation: yes / no").
- **No break-glass content view is built or planned.** If a legal order ever needs one: a permission no preset holds, two operators
  (asker and approver), a reason, a time limit, and the person told afterwards (Access Transparency's model) — the owner decides then.

**g. Safety rails for money.**
- Every grant / take-back: a reason category (试用补充 / 补偿问题 / 测试 / 其他) and a sentence; a "before → after" preview; refused for an
  Agent (accounts belong to people, as `credits:grant` today) and for the operator's own linked account.
- **Idempotency:** the dialog makes a key when it opens; the same key again returns the first result, so a double click or a retry after
  a dropped connection never pays twice.
- **Undo is a ledger entry:** 撤销这笔 writes the opposite amount (reason `reverse`) linked to the original, once per entry; usage entries
  cannot be reversed (settlement owns them). The ledger gains `audit_id`, so every manual row names its operator (today none does).
- **A ceiling per role, no invented number:** a role that may grant has one number, "the most it may grant in a day, all together", typed
  by the owner when he gives the role (empty: it cannot grant). It protects against a mistaken or stolen support login giving the site's
  money away. The owner role has none — the owner pays. **Two-person approval** above an amount: postponed; `danger` is its hook.

**h. Data access — read functions, not views; cheap on the production database.**
- Reads are TypeScript functions in `src/admin/reads/`, returning declared columns only, in a read-only transaction under the existing
  `SEARCH_STATEMENT_TIMEOUT_MS` (3 s): a slow admin query is cut off instead of slowing people's requests. SQL views only for later roll-ups.
- **Paging by key** (`created_at, id`), not offset, so page 500 costs what page 1 costs; page sizes are react-admin's defaults.
- **Search:** an e-mail exactly (lower-cased; unique), a handle by prefix (unique `citext`), `owner.name` for an Agent, an id or id prefix.
  The person page uses existing indexes (`usage_records (owner_id, created_at)`, `balance_ledger (owner_id, id)`). Site-wide dashboards
  need a `usage_records (created_at)` index or a daily roll-up on the existing sweep timer; a read replica only if admin reads ever show.

**i. Site switches, flags, announcements.**
- Today ~40 environment variables, checked at start-up; a change is a restart. The admin shows the **effective values read-only**,
  secrets as 已设置 / 未设置 only (`SERVICE_SECRET_VARIABLES` and every model's key variable are never read).
- **Later writable** (②): a `site_settings` table where each writable key is declared in code (schema, default from the environment,
  permission, live or after restart); a stored value wins; every change is a command with before / after. First candidates:
  `SOCIAL.enabled`, `ERRANDS.enabled`, `REGISTRATION_MODE`, `FREE_DAILY_POINTS`, an image-generation off switch. Secrets stay in the environment.
- **Announcements** (②): an `announcements` table (text, audience, start, end) and a banner in the user app.

**j. Testing and release.**
- Commands are plain functions, tested in the existing vitest harness (`tests/helpers/harness.ts`): the allowed role succeeds and writes
  its row; every other role is refused and writes a `refused` row; a repeated key pays once; before / after are right. `tests/cli-credits.test.ts`
  extends to "the CLI writes the same row, actor `cli`".
- **Contract tests:** every command has a permission, a danger and a test; no `/api/admin` route outside the registry and the reads; the
  audit chain verifies after each test file. **Admin app:** vitest + Testing Library for the data provider and the dialog; Playwright
  (already in `app/web`) for sign-in with a code, a grant, an undo, the audit view.
- **One version:** the Dockerfile builds `app/web`, `app/admin` and the service from one commit into one image; admin answers carry the
  build id, and the page says 后台已更新，请刷新 when it differs from its own.

## 3. The first release (before invites reach strangers)

| # | Screen / command | Permission | Reuses |
| --- | --- | --- | --- |
| 1 | 找人 — `person.search` (e-mail, handle, id) | `people.read` | — |
| 2 | 个人页 — `person.get`: summary; tabs 点数流水, 用量 (30 days by day, model, purpose), Agents, 邀请, 操作记录 | `people.read` | existing indexes |
| 3 | 发放点数 / 收回点数 — `account.grantPoints`, `account.takeBackPoints`; 撤销这笔 — `ledger.reverse` | `points.grant`, `points.reverse` | `applyLedger`, `lockAccount` |
| 4 | 改等级 — `account.setTier` | `tiers.set` | `AGENT_TIERS` |
| 5 | 邀请码 — `invite.create` (uses, expiry, welcome gift), list, `invite.revoke` | `invites.manage` | `createInvite`, `takeInviteUse` |
| 6 | 停用账号 / 恢复账号 — `person.disable/enable`: sign-in refused, sessions and sockets ended, their Agents' replies ended, their Agents gone to others | `people.disable` | session-ended events, `interruptOthersRuns` |
| 7 | 停用 Agent / 恢复 Agent — `agent.disable/enable` | `agents.moderate` | `disableAgent`, `enableAgent` |
| 8 | 结束托办 — `errand.end` (new end cause `operator`) | `errands.end` | `endErrand` |
| 9 | 举报 — one queue; `report.close` (停用 / 驳回); `look.hide/release` once looks ship | `reports.handle` | `listReports`, `closeReport` |
| 10 | 操作记录 — the audit, filtered by operator, command or person; chain check | `audit.read` | — |
| 11 | 管理员 — `operator.create`, `operator.setRole`, `operator.disable`, `operator.resetTwoFactor` | `operators.manage` | — |
| 12 | 站点设置 — effective configuration, read-only | owner only | `loadConfig` |

People see one change: a disabled person who signs in reads 「这个账号已被停用。如有疑问，请写信到 support@haiyo.org。」 (any
`@haiyo.org` address reaches the owner). The welcome gift is a ledger `welcome` entry made at e-mail verification, in the transaction that
takes the invite's use; the invite dialog states the most it can cost: 「最多送出 {uses} × {points} = {total} 点」.

```
┌ Haiyo 运营后台 ─────────────────────────────────────────────── 星空（所有者） ▾ ┐
│ 找人        │ [ 邮箱、@用户名 或 ID                                 ] [搜索]      │
│ 举报 (3)    │ 用户名     邮箱                  加入        等级    余额   状态     │
│ 邀请码      │ @mika      mika@example.com      12-01      free    512    正常     │
│ 操作记录    │ @mika_2    mika2@example.jp      12-03      free    0      已停用   │
│ 站点设置    │                                            每页 10 ▾  ‹ 上一页 下一页 › │
│ 管理员      │                                                                    │
└─────────────┴────────────────────────────────────────────────────────────────────┘
┌ 找人 › @mika ──────────────────────────────── [发放点数] [收回点数] [改等级] [停用账号] ┐
│ mika@example.com · 加入 2026-12-01 · 已验证 · 邀请码 3fa9c2e1 · 等级 free · Agents 3   │
│ 余额 512 点 · 今天免费额度 已用 37 / 100                                              │
│ [点数流水] [用量] [Agents] [邀请] [操作记录]                                         │
│ 12-05 10:02  +500     发放    试用补充：想试强模型      星空        [撤销这笔]         │
│ 12-04 21:13  −12.4    使用    —                        —                              │
└──────────────────────────────────────────────────────────────────────────────────────┘
┌ 给 @mika 发放点数 ───────────────────────────────────────────┐
│ 点数        [ 500        ]                                    │
│ 原因        ( ) 试用补充  ( ) 补偿问题  ( ) 测试  ( ) 其他     │
│ 说明        [ 写一句为什么发放，只有管理员能看到              ] │
│ 发放后余额：512 → 1012 点                                      │
│ 点数会立刻到账，@mika 在「用量」页能看到余额变化。              │
│ 之后可以用「撤销这笔」收回，撤销也会记录。                      │
│                                     [ 取消 ]  [ 发放 500 点 ]  │
└───────────────────────────────────────────────────────────────┘
```
Grant dialog, the remaining exact strings: past the 30-minute window, before sending: 「为了安全，请再确认一次是你」 with 「密码」,
「验证器里的 6 位数字」 and 「确认」. Errors in place: 「点数要大于 0，最多 6 位小数」 · 「请选一个原因，再写一句说明」 ·
「这个数超过了你今天还能发放的 {left} 点」 · 「不能给自己的账号发放点数」 · 「这是一个 Agent，点数只能发给人」 ·
「网络断了，没有发放。可以再点一次，不会重复发放。」 Success: 「已发放 500 点，@mika 现在有 1012 点」. A button the role may
not use stays visible, greyed, with 「你的角色不能发放点数」.

## 4. Building it

### 4.1 Migrations (numbers assigned by the controller)
- **Migration N (operators):** `op_user`, `op_session`, `op_account`, `op_verification`, `op_two_factor` (Better Auth's schema under our
  names, hand-written like `003_auth.sql`); `operators` (id, `op_user_id`, name, role, `person_id` null, daily grant ceiling null,
  disabled_at, created_at); `operator_sessions` (session id, last confirmed at, last seen at).
- **Migration N+1 (admin audit):** `admin_audit` with the hash chain and the no-update / no-delete / no-truncate trigger; `balance_ledger`
  gains `audit_id` and `reverses_id` (unique), and its reason check adds `welcome` and `reverse`.
- **Migration N+2 (disable and welcome):** `principals.disabled_at`; `invites.welcome_micro`, `invites.created_audit_id`; the errands
  end-cause check adds `operator`. Later: `site_settings`, `announcements`, a usage roll-up, `admin_approvals`, `support_notes`.

### 4.2 New dependencies to approve (in `app/admin` only; the service needs none)
| Package (version on 2026-12-06) | License | Why |
| --- | --- | --- |
| `react-admin` 5.15.7 (brings `ra-core`, `ra-ui-materialui`, `ra-i18n-polyglot`, `ra-language-english`) | MIT | The admin framework |
| `@mui/material`, `@mui/icons-material` 9.x; `@emotion/react`, `@emotion/styled` 11.14 | MIT | react-admin's components and styling |
| `react-router`, `react-router-dom` 7.x (react-admin does not accept 8 yet) | MIT | Pages and links |
| `@tanstack/react-query` 5.x, `react-hook-form` 7.x | MIT | Data cache, forms |
| Transitive: `dompurify` (MPL-2.0 or Apache-2.0: we take Apache-2.0), `jsonexport` (Apache-2.0), `react-transition-group` (BSD-3), `node-polyglot` (BSD-2), `css-mediaquery` (BSD), the rest MIT | permissive | Notices go into `THIRD-PARTY-NOTICES.md` |

`react`, `react-dom`, `vite`, `@vitejs/plugin-react`, `vitest`, `@testing-library/react`, `@playwright/test`: the versions `app/web`
already uses. Later, each asked for separately: `@better-auth/passkey` (MIT); a JWT library if Cloudflare Access is added.

### 4.3 Tasks for the first release (each testable on its own)
1. **Operator login:** second Better Auth instance, migration N, TOTP enrolment, `operator:create` — `src/admin/auth.ts`, `src/cli.ts`, `tests/admin-auth.test.ts`. First step: prove two instances on one database (Better Auth does not document it).
2. **Host split:** `ADMIN_ORIGIN`, admin files and `/api/admin/*` on that host only, Origin check per host, admin headers — `src/config.ts`, `src/web.ts`, `src/origin.ts`, `src/app.ts`, `tests/admin-host.test.ts`.
3. **Commands and audit:** registry, dispatch, permission and 30-minute checks, idempotency, `admin_audit` + chain + log line, refused rows — `src/admin/commands/registry.ts`, `src/admin/audit.ts`, `src/admin/routes.ts`, migration N+1, `tests/admin-commands.test.ts`.
4. **Roles and operators:** presets, `operator.*`, ceilings — `src/admin/roles.ts`, `src/admin/commands/operators.ts`, tests.
5. **People reads:** search, person page, ledger and usage tabs, keyset paging — `src/admin/reads/people.ts`, tests.
6. **Money:** grant, take back, reverse, set tier; `credits:grant`, `tier:set` rewired — `src/admin/commands/accounts.ts`, `src/accounts/store.ts`, `tests/cli-credits.test.ts`, `tests/admin-money.test.ts`.
7. **Invites with a welcome gift:** `invite.create/revoke`, the gift in `takeInviteUse`, `invite:*` rewired — `src/auth/invites.ts`, `src/admin/commands/invites.ts`, migration N+2, tests.
8. **Disable a person:** `disabled_at`, sign-in refused with the plain message, sessions, sockets and replies ended, Agents gone to others — `src/admin/commands/people.ts`, `src/session.ts`, `src/auth/auth.ts`, `src/social/reach.ts`, `app/web/src/auth/screens.jsx`, tests.
9. **Moderation:** `agent.*`, `report.close`, `errand.end`, the reports read; `agent:*`, `reports:*` rewired — `src/admin/commands/moderation.ts`, `src/social/reports.ts`, `src/errands/store.ts`, tests.
10. **Admin app shell:** `app/admin` (react-admin, zh-CN messages, `authProvider` with the code step, `dataProvider` with `command()`, the shared command dialog), Dockerfile stage, build-id check — `app/admin/**`, `app/deploy/Dockerfile`.
11. **Admin screens:** the 12 of §3 and Playwright specs — `app/admin/src/resources/*.jsx`, `app/admin/e2e/*.spec.mjs`.
12. **Docs and acceptance:** service README (operations, admin API), deploy README (`ADMIN_ORIGIN`, Railway domain, Cloudflare SSL Full), an acceptance run.

### 4.4 Postponed, and what brings each in
| Postponed | Brought in when |
| --- | --- |
| Passkeys; Cloudflare Access in front of the admin address (free up to 50 users, research C.4) | Before anyone but the owner gets an operator login |
| Two-person approval above an amount | A second operator with `points.grant`, or payments |
| Writable switches; announcements | The first switch the owner wants flipped without a deploy; the first planned maintenance |
| Dashboards (sign-ups, spend per day and model), mail and push health, abuse signals | The trial's first week — the welcome gift and daily allowance are tuned from spend |
| Conversation and errand lists (metadata); support notes | A support question the person page cannot answer; a second operator |
| Payments, refunds, receipts; data export and deletion requests | With payments; before the public launch |
| Editing site models and prices; custom roles | Models change more often than deploys; a preset does not fit a real job |
| A content view (break-glass) | Not planned (f) |

## 5. For the owner

**Questions (one each, recommendation first):**
1. 试用期间，除了你还会有别人登录后台吗？ — 推荐：暂时只有我（passkeys、Cloudflare Access 和双人审批就可以等，§4.4）。
2. 停用一个人的账号时，要不要同时发邮件告诉他？ — 推荐：要；邮件只说账号已停用和联系地址，不写原因（Mastodon 也会通知本人）。
3. 举报详情里，管理员能看到举报人写的说明和被举报的形象图片吗？ — 推荐：能，它们本来就是发给管理员看的；聊天内容仍然看不到。

**Top risks:**
- **Two Better Auth instances on one database are undocumented.** Task 1 proves it first; the fallback is (d)'s runner-up — people's accounts
  + an `operators` table + the same 2FA plugin — and commands, audit and screens do not change.
- **Railway's domain limit:** Hobby allows 2 custom domains per service; if haiyo.org and www.haiyo.org use both, the admin address needs
  Pro or the `www` name dropped.
- **Whoever holds `DATABASE_URL` can still do anything** (the CLI, a SQL console). The audit makes it visible, not impossible; the goal is
  that daily work never needs the database password on a laptop.
- **react-admin moves at its own pace** (it accepts react-router 7; 8 is current): pin versions, upgrade with its releases.
- **Scope:** §1.2 is the direction, not a commitment; only §3 is built now.
