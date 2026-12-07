# Trial points and an admin back office

Research for the first public trial (no points for sale; adults only; Japan and the US first). Code facts are from this
worktree (branch `claude/agent-family-review-8a6084`, head `fb2cdf1b`). Every web source was read on **2026-12-06** unless a
line says otherwise; GitHub and npm figures come from the GitHub API and `npm view` on the same day. Earlier research on how
products price credits: [2026-11-22-credit-pricing.md](2026-11-22-credit-pricing.md) (not repeated here).

## Short answers to the owner's three questions

1. **How do trial users get and keep points?** They already do, with no action from us: every account gets a free daily
   allowance that refills at midnight (100 points a day on the acceptance site), enough for well over a hundred replies on
   the site's free model. What they cannot get without us is the **stronger (paid-tier) model**, which is paid from the
   balance only, and the balance can only be filled by the command-line tool. Users can also connect their own model key at no
   cost to us. Recommendation (B.3): keep the daily allowance, add a one-time **welcome grant** attached to the invite code,
   and top up by hand from a small admin page when someone asks.
2. **When do we add an admin back office?** Before the trial goes beyond people the developer knows personally, i.e. as a
   prerequisite of the public-trial stage. Today every grant needs a terminal holding the production database password, and
   nobody can look a person up by e-mail, see their history or disable their account.
3. **Is there a ready-made one we can adapt commercially?** Yes, several with permissive licenses (AdminJS, react-admin,
   Refine, Appsmith, Forest Admin's agent). But the screens we need are buttons that run our own money and safety rules, not
   table editing, so the work is the same in any of them. Recommendation (D): a small `/admin` section in our own React app
   on our own login, about 1.5–2 weeks. Avoid AGPL (ToolJet, Lowcoder, Teable) and the source-available ones (NocoDB,
   Directus).

---

## A. What exists (from the code)

### A.1 The command-line tool (`app/service/src/cli.ts`)

| Command | What it does |
| --- | --- |
| `migrate`, `migrate:down --name <m> [--i-understand-this-deletes-data] [--in-production]` | Database migrations; the down only undoes the last one named. |
| `invite:create [--ttl-hours <n>] [--uses <n>]` | Prints a new invite code once (default 72 h, 1 use; up to 1 000 uses, `MAX_INVITE_USES`). |
| `invite:list` | Every code by hash prefix: uses/allowed, expiry, created, state (never the code). |
| `invite:revoke --prefix <hash prefix>` | Closes a code to further sign-ups. |
| `inbox:list [--to <email>]` | Prints the mail outbox. |
| `mail:status` | Mail counts per day (queued/sent/failed…). |
| `attachments:sweep [--older-than <min>]` | By-hand run of the server's sweeps (attachments, memory change records, whispers, money reminders). |
| `credits:grant --handle <h> --points <n> [--note <text>]` | Adds points (`grant`); a negative number takes them back (`adjust`). People only, never an Agent. Prints the new balance. |
| `credits:show --handle <h>` | Tier and balance only. |
| `tier:set --handle <h> --tier <name>` | Sets a tier named in `AGENT_TIERS`. |
| `models:list` | Site models and their prices (micro-points per token). |
| `memory:stats [--days <n>]` | Memory counters (counts only). |
| `demo:seed --email <address> …` | Makes or restores the App Review account. |
| `agent:disable <owner.name>`, `agent:enable <owner.name>` | Operator switch on one Agent (cancels its queued and running replies). |
| `reports:list [--open]`, `reports:close <id prefix> --outcome disabled\|dismissed` | Reports about Agents (prints no note or message text). |

`catalog:update` (model catalogue download) is a separate npm script, not in `cli.ts`. In production each command runs as
`node dist/cli.js …` with `DATABASE_URL` of the production database (`app/deploy/README.md`).

### A.2 How points work today

- **Unit.** Whole micro-points; 1 point = 0.001 USD of the upstream list price, no mark-up
  (`docs/design/2026-11-22-agent-social-plan-v2.md`, A5).
- **Pot 1: the free daily allowance** (`FREE_DAILY_POINTS`, default 200; **100 on the acceptance site**,
  `app/deploy/README.md`). Refills at midnight of `SITE_TIMEZONE` (default `Asia/Shanghai`, which is 01:00 in Tokyo and
  08:00/09:00 in California; for a Japan/US trial `Asia/Tokyo` would read more naturally). It pays for **free-tier** site
  models and for site web searches; it never pays a paid-tier model (`app/service/README.md`, Metering, Admission).
- **Pot 2: the balance.** Filled **only** by `credits:grant` (`applyLedger` in `src/accounts/store.ts` is the only writer;
  the only other caller is settlement, with reason `usage`). Pays paid-tier models, and free-tier ones once the allowance is
  used. May go below zero by one reply's overrun. Every change is a `balance_ledger` row (reason, note, time) — but the row does
  not record which operator made a grant.
- **Memory allowance**, site-paid, separate: `MEMORY.freeDailyPoints`, 20 a day by default.
- **Tiers** only set how many Agents an account may own (`AGENT_TIERS`, default `{"free":20}`). **No tier includes points.**
- **No signup grant, no referral bonus, no weekly refill** exist in code.
- **Others' use** of your Agents (friends, groups) is charged to the owner's pots, capped by `OTHERS.pointsPerDay` (300 a
  day by default, owner-adjustable; README, Agent social).
- **Rough prices** (design docs and config): a free-tier reply is "realistically under 1 point" (README, Metering); a
  paid-tier turn about 21 points, about 46 with a tool round and a search (`docs/design/2026-11-28-errands-v2-design.md`); a
  web search 13 points on Exa, 0.77 on the DeepSeek engine (`WEB_ENGINE_DEFAULTS`, `src/config.ts`).
- **Bring your own key already exists:** `src/providers/` and the `/api/providers` routes (README, Model providers), web page
  `app/web/src/pages/Providers.jsx`. A call on the owner's own provider costs no points (it is recorded only).
- **What the user is told:** the usage page says 余额目前由本站管理员发放 ("the balance is currently issued by the site's
  administrator", `app/web/src/pages/Usage.jsx`).
- **Sign-up guards:** invite codes (`REGISTRATION_MODE=invite`); the code's use is taken at e-mail verification
  (`src/auth/register.ts`), and `invite_uses` records which account used which code (migration 072). No CAPTCHA, phone or
  device check. The 18+ declaration is asked only when `LEGAL.required` is on (off until the texts are approved).
- **Rate limits:** per-person request limits (`src/limits.ts`), replies per minute (`AGENT_RUNS_PER_MINUTE` 20) and at once
  (`AGENT_MAX_CONCURRENT_RUNS` 4).

### A.3 What an operator can and cannot do today

Can (terminal only): make, list and revoke invites; grant or take back points by handle; see one person's tier and
balance; set a tier; disable or enable one Agent; list and close reports; read mail and memory counters.

Cannot:
- find a person by e-mail, list or search people, see when they joined or which invite they used (the data exists);
- see a person's ledger or usage history (both tables exist; `credits:show` prints only the balance);
- see site-wide spend per day or per model (the data is in `usage_records`);
- disable a **person's** account or sign them out; resend verification; reset a password;
- end an errand (only its participants can, `POST /api/errands/:id/end`);
- do anything without the production `DATABASE_URL` on their own machine, and nothing records which operator ran a command.

---

## B. How trials hand out usage

### B.1 What mature products do

| Product | Scheme | Source |
| --- | --- | --- |
| ChatGPT Free | **Rate limits, no balance.** "you can send unlimited everyday text messages, subject to safeguards against abuse"; tools such as image creation have separate limits; at a limit "ChatGPT shows when you can try again". | [OpenAI Help, Free Tier FAQ](https://help.openai.com/en/articles/9275245-chatgpt-free-tier-faq) |
| Claude Free | **Rolling window.** A session-based usage limit that resets every five hours. | [Claude Help, About free Claude usage](https://support.claude.com/en/articles/8602283-about-free-claude-usage) — *seen in the search index only; direct fetch returned 404* |
| Character.AI | **Queue, not refusal.** "free and unlimited messaging for ALL users"; subscribers (c.ai+) "skip waiting rooms" (post of 2023-05-11). | [Character.AI blog](https://blog.character.ai/introducing-c-ai/) |
| Manus | **Invite-only beta, then a daily refill that does not accumulate.** 300 daily refresh credits, must log in to claim, do not roll over, free users capped at 1 500 a month, only on the "Lite" mode. | [Manus Help](https://help.manus.im/en/articles/11985189-what-should-i-do-if-my-daily-credits-have-not-refreshed) |
| Lovable | **Small daily allowance + referral bonus.** Free: 5 credits a day, reset 00:00 UTC, at most 30 a month, no rollover. Referral: invitee 10 bonus credits; referrer 100 at the invitee's first payment, then 25 a month, max 400, expire after 12 months. | [Plans and credits](https://docs.lovable.dev/introduction/plans-and-credits), [Referral program](https://docs.lovable.dev/introduction/referral-program) |
| Midjourney (2023) | **Free trial ended because of abuse.** CEO cited "extraordinary demand and trial abuse"; new safeguards were not "sufficient" (2023-03-30). | [Engadget](https://www.engadget.com/midjourney-ends-free-trials-of-its-ai-image-generator-due-to-extraordinary-abuse-153853905.html) |
| Gemini API free tier | **Rate limits per project:** requests per minute, tokens per minute, requests per day (reset at midnight Pacific); "Rate limits are applied per project, not per API key"; "some projects need verification"; paid tiers need billing set up. | [Google AI Studio, Rate limits](https://aistudio.google.com/docs/rate-limits) |
| GitHub Copilot | **Bring your own key as the escape hatch:** users add their own provider; BYOK "allows you to use models without a Copilot subscription". | [GitHub Docs, BYOK](https://docs.github.com/en/copilot/concepts/models/bring-your-own-key) |
| Poe | Daily free points that reset and do not roll over. | Third-party only ([fast.io](https://fast.io/resources/poe-message-limit/)); *not verified with Poe* |

### B.2 What each scheme invites, and the usual counter

| Scheme | Abuse it invites | Usual counter (sourced where possible) |
| --- | --- | --- |
| Signup grant / free trial | **Multi-accounting**: throwaway accounts to farm the grant (Midjourney's "trial abuse", above). | Invite-only; verified e-mail with disposable and plus-addresses refused (Lovable's referral rules exclude both and withhold rewards on "duplicate accounts"); a bot check on the sign-up form ([Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/plans/): free plan, unlimited challenges, 20 widgets); per-device marks on iOS ([Apple DeviceCheck](https://developer.apple.com/documentation/devicecheck) keeps a few bits per device for your app — *page text could not be read by our tool; the "two bits" figure is not verified here*). |
| Daily refilling allowance | Each extra account multiplies the daily cost. | Keep it small and on a cheap model (Manus: Lite mode only, monthly cap; Lovable: 30 a month); invite-only bounds the account count. |
| Invite codes / waitlist | Codes leak or are **resold** (Manus codes listed for $1 000 and more during its closed beta: [Business Insider via AOL](https://www.aol.com/news/people-listing-invite-codes-chinese-185650711.html); it opened registration on 2025-05-13: [TechNode](https://technode.com/2025/05/13/chinese-ai-agent-platform-manus-opens-public-registrations/) — both via search summaries). | Few uses per code, expiry, revocation, and attach any grant to the code, not to the account. |
| Referral bonus | Self-referral farms. | Pay out only after the invitee pays; exclude own workspace, plus-addresses and temporary e-mail; daily caps on counted sign-ups (Lovable, above). Not applicable while we sell nothing. |
| Rate limits instead of balances | Scripted bulk use. | Per-account and per-project limits (Gemini, above); we already have per-minute and concurrency limits. |
| Bring your own key | Costs us nothing, but the platform can be used to spend **stolen keys** ("LLMjacking": stolen credentials resold through reverse proxies — [Sysdig](https://sysdig.com/blog/llmjacking-stolen-cloud-credentials-used-in-new-ai-attack/)). | Keys stored encrypted and never shown back (we do: `keyLast4` only); block private addresses as custom endpoints (we do: `address_not_allowed`); disable an account on a complaint (needs the admin page). |

### B.3 Three options for this product's trial

All three keep what exists: the daily allowance on the free model, bring-your-own-key, and invite codes.

**Option 1 — As is.** Free model every day; stronger model only for people the developer grants points to by terminal.
- User: never stuck (the free model keeps working); the stronger model shows as needing a balance they cannot get themselves.
- Build: nothing (perhaps say on the usage page how to ask).
- Operator: every grant is a terminal session with production credentials; fine for about 10–20 known testers.
- Abuse: low. An extra account costs at most 100 + 20 (memory) = 120 points a day = $0.12 at list price; invites bound the count.

**Option 2 — Welcome grant on the invite + top-ups from an admin page (recommended).**
- User: on e-mail verification the balance shows, for example, 500 points (about 24 plain turns on the paid-tier model at
  ~21 points, fewer with searches), with a line saying it was a welcome gift; when it runs out they are back on the free
  model, and the usage page says they can ask for more.
- Build: an optional `grant` on invite codes, applied once per account in the verification transaction as a ledger `grant`
  with a note naming the code (about half a day plus tests); the admin page (Section D).
- Operator: about 15 minutes a week (answer top-up requests, glance at spend).
- Abuse: bounded per code (uses × grant, shown when the code is made; a code posted publicly can carry no grant). Add a
  bot check on registration before any code goes into a public place.

**Option 3 — Weekly refill-to-level for the stronger model.** Each week a job tops every tester's balance **up to** N points
(never adds beyond N, so nothing accumulates — the Manus pattern).
- User: no asking; a fresh N every week.
- Build: a timer job, a "tester" tier and its N in configuration, tests (about 2–3 days; touches only the ledger, not the
  admission rules).
- Operator: none.
- Abuse: every account costs up to N a week, so it depends on invites being scarce.

**Recommendation: Option 2 now; Option 3 only if top-up requests become a chore (more than a few a week).** It gives every
tester a taste of the stronger model without anyone waiting, costs a known amount per invite, and reuses the existing ledger.
The numbers (500, and 100 a day) are starting points to tune from the admin page's spend view.

---

## C. Admin back-office options

What we need are **actions that run our rules** (grant with a note, set tier, invites, disable an account, end an errand,
show a person's ledger) — not raw table editing. Any tool that writes our tables directly bypasses `applyLedger`, the one
place that keeps the ledger summing to the balance.

### C.1 Candidates

**1. Our own `/admin` section (React + Fastify).** License: ours ([MIT](../../LICENSE)). Attaches: `/api/admin/*` routes in the
same service, a lazy-loaded section of the existing web app. Auth: our own Better Auth login plus an operator role, with 2FA
(Better Auth's [two-factor plugin](https://www.better-auth.com/docs/plugins/2fa): TOTP, backup codes, trusted devices).
Better Auth's [admin plugin](https://www.better-auth.com/docs/plugins/admin) (same library, [MIT](https://github.com/better-auth/better-auth/blob/main/LICENSE.md))
adds `role`, `banUser` ("preventing them from signing in and revokes all of their existing sessions"), user listing and
session revocation — and impersonation, which we should leave unused. Custom actions: exactly ours, mostly wrapping
functions the CLI already calls. Audit: our own append-only table. Maintenance: ours. Cost: build time only.

**2. AdminJS** (+ `@adminjs/fastify`, `@adminjs/sql`). [MIT](https://github.com/SoftwareBrothers/adminjs/blob/master/LICENSE.md)
([fastify plugin, MIT](https://github.com/SoftwareBrothers/adminjs-fastify/blob/main/LICENSE), [SQL adapter, MIT](https://github.com/SoftwareBrothers/adminjs-sql/blob/main/LICENSE)):
closed-source commercial use and changes allowed. Attaches inside our Fastify service (`buildAuthenticatedRouter`); the SQL
adapter reads Postgres without an ORM. Auth: its own login form calling an `authenticate(email, password)` function we write,
its own cookie session via `@fastify/session` ([docs](https://docs.adminjs.co/installation/plugins/fastify)); no built-in 2FA.
Custom actions: yes — record, resource and bulk actions with handlers, confirmation `guard`, `isAccessible` per operator,
before/after hooks ([docs](https://docs.adminjs.co/basics/action)). Audit: none built in (hooks, or `@adminjs/logger`, last
published 2023). Maintenance: **last release and last commit 2025-07-15** (v7.8.17), 9.0k stars; ships its own React 18 UI.
Cost: free.

**3. react-admin** (Marmelab). Core [MIT](https://github.com/marmelab/react-admin/blob/master/LICENSE.md). A React framework
for admin screens over any REST API: we still write `/api/admin/*`. Attaches as a separate small Vite app or a route; auth
through an `authProvider` wrapping our session; access checks (`canAccess`) are in the open-source core
([docs](https://marmelab.com/react-admin/Permissions.html)). Audit log and advanced RBAC are **Enterprise** modules
([react-admin EE](https://react-admin-ee.marmelab.com/): 145 €/month for up to 2 developers, annual; its module license
"only prevents you from creating competing derivative products" — closed-source use not stated, ask the vendor if used).
Maintenance: v5.15.7 on 2026-11-13, 27.0k stars; supports React 19. Cost: free core.

**4. Refine.** [MIT](https://github.com/refinedev/refine/blob/main/LICENSE). Headless React framework with data, auth,
access-control and **audit-log providers** ([docs](https://refine.dev/docs/guides-concepts/general-concepts/)). Same shape as
react-admin (we write the API). Maintenance: 36.1k stars, but the last core release on GitHub was 2026-04-02 and the last
commit 2026-09-10 — slowing. Cost: free.

**5. Forest Admin.** Agent [Apache-2.0](https://github.com/ForestAdmin/agent-nodejs/blob/main/LICENSE) runs in our
infrastructure; **the UI is Forest's hosted, proprietary service** ("Forest hosts the UI and runs a backend on your own
infrastructure"). Auth: operators sign in to Forest accounts (2FA/SSO listed from Starter), not ours. Custom actions: yes,
Single/Bulk/Global scopes with an `execute` handler ([docs](https://docs.forestadmin.com/developer-guide-agents-nodejs/agent-customization/actions/scope-context)).
Audit log retention is listed. Pricing ([forest.app/pricing](https://forest.app/pricing)): Sandbox free, up to 2 users and
500 actions a month (hard cap); Starter 499 a month (currency missing on the page), 12-month commitment, 70 € per extra user.
Maintenance: `@forestadmin/agent` 1.119.0 published 2026-12-03.

**6. Retool.** Proprietary SaaS. [Pricing](https://retool.com/pricing): Free up to 5 users; audit logs from Business
($50 per builder, $15 per internal user, monthly, billed annually); SSO, 2FA and self-hosting only on Enterprise (custom).
Retool Cloud needs our databases to "allow access from Retool's IP addresses" ([docs](https://docs.retool.com/data-sources/concepts/ip-allowlist-cloud-orgs)),
i.e. a production database reachable from the internet. Cost: free at our size, but audit and 2FA are paid.

**7. Appsmith.** Community edition [Apache-2.0](https://github.com/appsmithorg/appsmith/blob/release/LICENSE), self-hosted as a
separate app. [Pricing](https://www.appsmith.com/pricing): audit logs and custom roles only in Business ($15 per user a month);
SAML/OIDC in Enterprise. Connects to our database or our API; its own login. Maintenance: v2.7.3 on 2026-12-02, 41.3k stars.

**8. Budibase.** "You can consider Budibase to be GPLv3 licensed overall"; paid features under BSL, app runtime under MPL
([LICENSE](https://github.com/Budibase/budibase/blob/master/LICENSE)). Self-hosted Community $0 with unlimited users, audit
logs only in Enterprise ([pricing](https://budibase.com/pricing)). Internal use of unmodified GPL software is allowed;
distributing a modified copy is not without GPL terms. Separate app, its own login.

**9. ToolJet.** **[AGPL-3.0](https://github.com/ToolJet/ToolJet/blob/main/LICENSE)** (community edition). Audit logs from the
Team plan, $199 per builder a month billed yearly, 14 days ([pricing](https://www.tooljet.com/pricing)). Excluded by our no-AGPL rule.

**10. NocoDB.** **"Sustainable Use License" Version 1.0** (updated 2026-01-29, [LICENSE.md](https://github.com/nocodb/nocodb/blob/develop/LICENSE.md)):
"use or modify the software only for your own internal business purposes or for non-commercial or personal use".
Source-available ("fair-code"), not open source. A spreadsheet over our tables — raw editing.

**11. Directus.** **"Monospace Sustainable Core License, Version 1.0" (MSCL-1.0-GPL)** ([license](https://github.com/directus/directus/blob/main/license)):
any use except a "Competing Use", license-key-protected features may not be unlocked, and GPL-3.0 applies four years after a
version's release. The [pricing page](https://directus.com/pricing) offers organisations under $5M annual revenue and under
50 employees "fully permissive access to Directus at no software cost"; self-hosting on every tier. It introspects an
existing database and adds its own metadata tables; data-editing oriented, with "Flows" for automation.

**12. Supabase Studio.** [Apache-2.0](https://github.com/supabase/supabase/blob/master/LICENSE). Self-hosted it needs
`postgres-meta` and is "protected with HTTP basic authentication" with one shared login ([docs](https://supabase.com/docs/guides/self-hosting/docker)):
no per-operator identity, no audit. A database console, not a back office. (Railway's own [database view](https://docs.railway.com/guides/database-view)
browses and edits rows too — useful in an emergency, same caveat.)

**13. PostgREST + an admin UI.** [PostgREST, MIT](https://github.com/PostgREST/postgrest/blob/main/LICENSE) (v16.7, 2026-12-05)
with react-admin and [`@raphiniert/ra-data-postgrest`, MIT](https://github.com/raphiniert-com/ra-data-postgrest/blob/master/LICENSE)
(2.6.0, 2026-10-02). Exposes tables over HTTP governed by database roles; every action would have to be re-written as SQL
functions, duplicating rules that live in our TypeScript. Not a fit.

**14. Payload CMS.** [MIT](https://github.com/payloadcms/payload/blob/main/LICENSE.md); joined Figma on 2025-06-17 and "will
remain an open-source product" ([Figma](https://www.figma.com/blog/payload-joins-figma/)). Requires Next.js and installs into
its `/app` folder ([docs](https://payloadcms.com/docs/getting-started/installation)); its Postgres adapter uses Drizzle and
manages schema and migrations; on an existing database "by default, Payload drops the current database schema" unless the
tables are introspected and declared ([docs](https://payloadcms.com/docs/database/postgres)). A second app and a second
migration system: not a fit.

**Also seen:** Lowcoder **[AGPL-3.0](https://github.com/lowcoder-org/lowcoder/blob/main/LICENSE)**; Teable core
**AGPL-3.0** ([LICENSE](https://github.com/teableio/teable/blob/develop/LICENSE)); ILLA Builder (Apache-2.0, last release
2024-08-05); Saltcorn (MIT, 2.1k stars).

### C.2 License traps

- **AGPL-3.0 (excluded):** ToolJet community edition, Lowcoder, Teable's core apps.
- **GPL-3.0:** Budibase overall. Running it internally is allowed; modifying and distributing it brings GPL terms.
- **Source-available / "fair-code" / BSL:** NocoDB (internal business use only), Directus (MSCL-1.0-GPL; free below $5M and
  50 people, license-key features), Budibase's paid packages (BSL). These are not open-source licenses; terms can change by
  version.
- **Proprietary hosted UI:** Retool, Forest Admin's UI (its agent is Apache-2.0).
- **Paid modules on an MIT core:** react-admin's audit log and RBAC modules.
- **Safe for closed-source commercial use and modification:** MIT (AdminJS and its plugins, react-admin core, Refine,
  PostgREST, ra-data-postgrest, Payload, Better Auth, Saltcorn) and Apache-2.0 (Appsmith CE, Supabase, Forest agent; keep
  their NOTICE text in `THIRD-PARTY-NOTICES.md`).

### C.3 Comparison

| Option | License (closed-source commercial use + changes?) | Attaches | Our login + admin role? | Custom actions | Audit log | Maintenance signal | Cost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Own `/admin` | Ours (yes) | Same service and web app | Yes, + 2FA plugin | Exactly ours | Ours (append-only) | Ours | Build time |
| AdminJS | MIT (yes) | Inside Fastify | Own login form calling our check; no 2FA | Yes (handlers, guard, per-operator access) | Not built in | Dormant since 2025-07-15 | Free |
| react-admin | MIT core (yes); EE paid | Separate SPA or route over our API | Via authProvider | Yes (we write the API) | EE only (paid) | Active (2026-11-13) | Free / 145 €+ a month for EE |
| Refine | MIT (yes) | SPA over our API | Via authProvider | Yes (we write the API) | Provider (we implement) | Slowing (2026-04 release) | Free |
| Forest Admin | Agent Apache-2.0; UI proprietary SaaS | Agent in our infra + hosted UI | No, Forest accounts | Yes | Listed | Active (2026-12-03) | Sandbox free (2 users, 500 actions/mo); then 499/mo, 12-mo |
| Retool | Proprietary | Hosted; connects to DB | No, Retool accounts | Yes (queries/JS) | Business+ | Commercial | Free ≤5 users; audit from $50+$15/user/mo |
| Appsmith CE | Apache-2.0 (yes) | Separate self-hosted app | No, own accounts | Yes (queries/JS) | Business ($15/user/mo) | Active (2026-12-02) | Free CE |
| Budibase | GPL-3.0 + BSL | Separate app | No | Yes (automations) | Enterprise | Active | Free CE |
| ToolJet CE | **AGPL-3.0** | Separate app | No | Yes | Team+ | Active | Excluded |
| NocoDB | **Sustainable Use License** | Separate app over DB | No | Limited (table UI) | Not checked | Active | Excluded |
| Directus | **MSCL-1.0-GPL** | Separate app over DB | No | Flows | Not checked | Active | Free under $5M / 50 people |
| Supabase Studio | Apache-2.0 | Separate, via postgres-meta | No, one shared basic-auth login | No (table editor, SQL) | No | Active | Free |
| PostgREST + UI | MIT | Separate API over DB | DB roles | SQL functions | Build it | Active | Free |
| Payload | MIT | Separate Next.js app | No | Yes | Not checked | Active | Free |

### C.4 Security notes for any choice

- **A separate operator role, checked on the server for every admin request.** Hiding buttons is not security.
- **2FA for operators** (Better Auth two-factor plugin), and optionally an allow-list in front of an admin hostname:
  Cloudflare's Zero Trust free plan (which includes Access) has a "User Limit" of "50 users"
  ([Cloudflare plans](https://www.cloudflare.com/plans/sase-zero-trust/)). Never allow impersonation.
- **Every action in an audit log** — who, when, which action, target, amounts before and after, the note — append-only (no
  update or delete), readable in the admin page. OWASP lists "User administration actions such as addition or deletion of
  users, changes to privileges" and "access by application administrators including all actions by those users" among
  events to always log ([OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html)).
- **No message contents by default.** Usage screens show counts and points, as the CLI already does (reports print no
  note or message). If reading content is ever needed for a report, make it a separate, reason-required, logged action. The
  FTC's 2017 order against Uber followed allegations that it "rarely monitored internal access to personal information" and
  required 20 years of independent privacy audits ([FTC](https://www.ftc.gov/news-events/news/press-releases/2017/08/uber-settles-ftc-allegations-it-made-deceptive-privacy-data-security-claims)).
- **Money only through `applyLedger`.** No generic table editor gets write access to `accounts`, `balance_ledger` or
  `usage_records`.
- **Production database access.** Tools that connect straight to the database (Retool Cloud's IP allow-listing, NocoDB,
  Directus, Supabase Studio, Railway's view) bypass our rules and our audit, and some need the database reachable from the
  internet. Today the CLI itself requires the production `DATABASE_URL` on an operator's machine; an admin page inside the
  service removes that need. For later read-only analytics, use a read-only database role or a replica.
- **People are the weak point of internal tools.** In 2020 attackers phoned Twitter employees "and claimed to be from
  Twitter's IT department", obtained credentials to internal tools, and New York's regulator found Twitter lacked "adequate
  access controls and identity management, and adequate security monitoring" ([NYDFS](https://www.dfs.ny.gov/reports_and_publications/press_releases/pr202010141)).

---

## D. Recommendation

**Build a small `/admin` section inside our own React app, served by `/api/admin/*` routes in the existing Fastify
service, on our own login with an operator role and required 2FA.** Why, for a 1–2 person team now:
- the needed screens are actions with our rules; with any framework we would write the same handlers, and those handlers
  mostly already exist (the CLI calls `applyLedger`, `createInvite`, `revokeInvite`, `disableAgent`, `closeReport`);
- no second app, login, database connection or vendor; no license question; one audit table we control;
- it reuses the web app's existing components and styles, and code-splitting keeps it out of the normal bundle.

**Runners-up:** react-admin, if the admin grows past a dozen screens (it sits on the same `/api/admin` API, so nothing built
for v1 is thrown away); Forest Admin, if we wanted no front-end work at all and accept a hosted UI with its own accounts (free
Sandbox for 2 users, then a 12-month paid commitment). AdminJS looks closest (a Fastify plugin) but has had no release since
July 2025.

**Smallest first version (8 operator actions, plus two read-only pages):**
1. Find a person by handle or e-mail → summary: joined, verified, invite used, tier, balance, today's free allowance used,
   number of Agents, disabled or not.
2. Their usage and ledger: last 30 days by day, model and purpose; every ledger row with its note and the operator who made
   it. Never message text.
3. Grant or take back points, note required.
4. Set tier.
5. Invites: create (uses, expiry, optional welcome grant), list, revoke.
6. Disable / re-enable a person's account (sign-in refused, sessions ended, their Agents' queued and running replies ended).
7. Disable / enable an Agent; list and close reports.
8. End an errand.
- Read-only: a "today" page (sign-ups, active people, site spend by model, web searches, mail status) and the audit log.

**Postpone:** impersonation; reading messages; selling points or refunds; bulk grants (until Option 3 is needed); several
admin roles; editing site configuration from the page; per-person limit overrides; exports; automatic abuse alerts.

**Rough effort:** server (operator role and 2FA requirement, about 12 routes, the audit table, the invite grant, tests)
4–5 days; web section (5 screens) 3–4 days; review and acceptance 2 days — about **1.5–2 weeks**. Until it exists, the CLI
is acceptable for a trial of known testers.

**When:** as part of preparing the public trial, before invite codes reach people the developer does not know.

---

## E. Not verified

- Claude's five-hour free limit: the help page appeared in search results but returned 404 to our fetcher.
- Apple DeviceCheck's per-device bit count: the documentation page rendered no text for our fetcher.
- Manus invite resale prices and its May 2025 opening: from search summaries of Business Insider and TechNode, not the
  articles themselves.
- Poe's free daily points: third-party pages only.
- That Cloudflare's free Zero Trust plan protects a self-hosted admin page behind a login: from search summaries of the
  Access product pages (the 50-user limit itself is from the plans page).
- Cursor: `cursor.com/pricing` and its docs redirected to `grok.com` on 2026-12-06, so its free plan is not cited.
- Forest Admin's action scopes: from search summaries of its Node.js agent docs (the page itself returned 404 to our
  fetcher after a redirect to `docs.forest.app`).
- Forest Admin Starter price currency; whether NocoDB, Directus and Payload keep an audit log suitable for operator actions.
- react-admin Enterprise modules in a closed-source product: the vendor page does not say; ask Marmelab before using them.
