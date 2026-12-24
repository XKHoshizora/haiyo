# Deploying Agent Family (one container: service + web client + admin app)

The image holds the service (`app/service`), the built web client (`app/web`), which the service serves
from the same origin (`WEB_DIST`, see `app/service/README.md`, Deployment), and the built admin app (`app/admin`),
which it serves on the back office's own address only (`ADMIN_DIST`, below). Postgres is not part of it.

## Build

The build context is the **repository root**, not this directory:

```
docker build -f app/deploy/Dockerfile -t agent-family .
```

`app/deploy/Dockerfile.dockerignore` (BuildKit picks it up next to the Dockerfile and prefers it to the root
`.dockerignore`, which belongs to the old app) lets only `app/web`, `app/connector`, `app/admin`, `app/service` and `app/shared` into the context,
minus `node_modules`, `.env*`, `dist`, `app/service/data` and the tests. `spikes/`, `prototype-v2/`, `.git`, `.claude`
and `.superpowers` never enter.

Stages: (1) `app/web`: `npm ci && npm run build` (with `app/connector` beside it: the build makes the connector one file of the site, `/haiyo-connect.mjs`); (1b) `app/admin`: `npm ci && npm run build`; (2) `app/service`:
`npm ci && npm run build`; (3) the runtime image on `node:24-slim`: `npm ci --omit=dev` for the service, `dist/`,
`migrations/`, the web build at `/app/web` (`WEB_DIST=/app/web`) and the admin build at `/app/admin`
(`ADMIN_DIST=/app/admin`). It runs as the unprivileged `node` user.

## Two addresses: the site and the back office

One container answers two domains, decided by each request's `Host` (`app/service/README.md`, Back office):

| Domain | Variable | What answers there |
| --- | --- | --- |
| the site, e.g. `haiyo.org` | `APP_ORIGIN` | the web client (`/app/web`), the people's API `/api/*`, the WebSocket `/api/ws` |
| the back office, e.g. `admin.haiyo.org` | `ADMIN_ORIGIN` | the admin app (`/app/admin`), `/api/admin/*` and the operators' login `/api/admin/auth/*` |
| any other (Railway's `*.up.railway.app` alias, an IP) | — | `GET /api/health` only; everything else is 404 |

Nothing of one answers on the other: the people's pages, API and socket are 404 on the back office's domain, and the
admin app and `/api/admin/*` are 404 on the site's. Without `ADMIN_ORIGIN` none of the back office exists and the people's
pages answer as they do with it (the admin files stay in the image, unserved). **With `REGISTRATION_MODE=invite`, the default,
the back office is required:** invite codes are made there and nowhere else, so without it nobody can register. A site that
already runs turns it on with steps 1, 2 and 4 to 6 of the list below.

## The first day of a new site

In this order. Until the last step nobody can register, the site's owner included.
Railway's commands name the service: `P="--project <id> --environment <id> --service <id>"`. On another host,
`docker exec <container>` stands where `railway ssh $P --` does.

1. **The two domains.** Add both to the one service (Railway: custom domains; Hobby allows 2 per service) and point their DNS at it.
   - The site's is **DNS only** at Cloudflare (the grey cloud). Behind Cloudflare's proxy every request comes from one of
     Cloudflare's addresses, so the people who share one also share one person's limits on registering, signing in and
     everything else, and are refused for each other's requests. To check, once the site answers:
     `curl -sI https://<site>/api/health` shows no `cf-ray` line.
   - The back office's, which few people use, may stay behind the proxy. SSL must then be Full, and the name one level deep
     (`admin.haiyo.org`, `test-admin.haiyo.org`): deeper names need a paid certificate. The security log then holds Cloudflare's
     address for each sign-in, not the operator's.
2. **The variables** (Environment, below): the five required ones, `CLIENT_IP_HEADER`, the attachment store, `ADMIN_ORIGIN` with the
   back office's address and `ADMIN_AUTH_SECRET` with a new secret. Give the platform its draining time as well (Must hold, One replica),
   and switch the database's backups on (Backup and restore, below).
3. **Mail, before anybody needs it:** `MAIL_MODE=resend`, `MAIL_FROM` on a domain verified at the provider, and `RESEND_API_KEY`. Deploy.
   `curl -s https://<site>/api/site` then says `"mailDelivered":true`. `false` means that no mail goes out: the mode or the key is missing.
4. **The first operator:** `railway ssh $P -- node dist/cli.js operator:bootstrap --email <the owner's address>`. It works once, and mails a
   link that opens once, within an hour. No mail: `railway ssh $P -- node dist/cli.js inbox:list --to <the owner's address>` prints it,
   link included. Too late: `railway ssh $P -- node dist/cli.js operator:recover --email <the owner's address>` mails a new one.
5. **Open the link:** set a password, sign in at the back office, and bind an authenticator app on a phone. Keep the 10 backup codes, shown
   this once, on paper.
6. **How many points an owner may give out in a day** (UTC): `railway ssh $P -- node dist/cli.js ceiling:set --role owner --points <n>`.
   Until it is set, 发放点数 is refused; everything else works without it.
7. **The first invite code:** in the back office, 邀请码, 生成邀请码. The link and the code are shown this once; the link is what to send: it opens the
   registration page with the code filled in. The first account made with it is an
   ordinary person's: being an operator and having an account on the site are two things.

People can register and write to each other now. For the Agents this is still missing, the first thing first:

- **A model.** Without one an Agent answers nobody, unless its owner connects a provider of their own. In the back office, 供应商: the
  vendor's key, then the models to offer. Or the variable `SITE_MODELS`, with each model's key in a variable of its own.
- **`JUDGE`.** Without it an Agent answers in its own chat and where a group names it, and nowhere else: 主动参与群聊 cannot be turned
  on. What an Agent remembers stays in its owner's vault, because nobody has judged what may be told.
- **`SOCIAL`** `{"enabled":true}`. Without it only its owner can chat with an Agent; other people reach it in the groups they share.

## A smaller database account

By default one database account does everything: it migrates, and the server runs as it. With one more variable the server gets an account
of its own, which uses every table and cannot empty or rewrite the audit log, the points ledger and the other records of what happened
(`docs/design/2026-12-23-smaller-db-role.md`; the list is `app/service/src/db-role.ts`). Without the variable nothing below applies.

| | |
| --- | --- |
| `MIGRATION_DATABASE_URL` | the large account: what `DATABASE_URL` holds before the switch. Only `migrate` and `migrate:down` read it |
| `DATABASE_URL` | the same address with the small account's name and password. **Nobody makes that account by hand:** `migrate` makes it from this address at the next deploy, and gives it its rights again at every one |

`migrate` needs the large account to be one that may make others (Railway's `postgres` is). Two deploys at once take turns. The start
command (`Dockerfile`, `CMD`) drops `MIGRATION_DATABASE_URL` before the server starts, so the server never holds it.

**Switch it on** (Git Bash; nothing here prints a value). `P` names the service, as for every Railway command.

1. The running deployment must already be of a version that has this section, and the Railway service must have no Start Command of its own
   (Settings, Deploy): one there replaces the image's. Take a database backup.
2. Set both variables. The first waits (`--skip-deploys`), the second starts the one deploy that uses both:

   ```bash
   P="--project <id> --environment <id> --service <id>"
   LARGE=$(railway variable list $P --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).DATABASE_URL')
   case "$LARGE" in
     *//haiyo_service:*) echo "nothing set: DATABASE_URL names the small account already" ;;
     postgres*://*)
       SMALL=$(LARGE="$LARGE" node -p 'const u = new URL(process.env.LARGE); u.username = "haiyo_service"; u.password = require("crypto").randomBytes(24).toString("hex"); u.href')
       printf %s "$LARGE" | railway variable set MIGRATION_DATABASE_URL --stdin --skip-deploys $P > /dev/null &&
       printf %s "$SMALL" | railway variable set DATABASE_URL --stdin $P > /dev/null && echo "both set" ;;
     *) echo "nothing set: DATABASE_URL could not be read" ;;
   esac
   unset LARGE SMALL
   ```

   In the dashboard instead: `MIGRATION_DATABASE_URL` gets exactly what `DATABASE_URL` shows (a reference such as
   `${{Postgres.DATABASE_URL}}` stays a reference), and `DATABASE_URL` the same address with the other name and a new password of
   letters and digits; deploy both changes together.

**Check that it is on.** Both must hold:

1. The new deployment's log has these two lines, and no `database_account` warning:

   ```bash
   railway logs $P --deployment --lines 500 | grep -iE "database account|database_account"
   # the server's database account is ready: it can use every table, and cannot empty or rewrite the audit log and the ledger   (migrate)
   # {… "metric":"database_account","state":"small" …}                                                                        (the server)
   ```

2. Postgres itself refuses the running container's account (asked for a removal that could take no row either way):

   ```bash
   railway ssh $P -- node dist/cli.js database:account
   # small: this account cannot empty or rewrite the audit log and the ledger (Postgres: permission denied for table balance_ledger)
   ```

**When a line says otherwise.** The site runs in all of these but the last:

| In the log | What it means |
| --- | --- |
| `WARNING: DATABASE_URL names an account with rights over the whole database` (migrate), `"state":"large"` (the server) | `DATABASE_URL` still names the large account: do step 2 |
| `started with MIGRATION_DATABASE_URL in its environment` | the service has a Start Command of its own: remove it, or use the image's |
| `migrate` fails: `may not make or change accounts`, `cannot sign in where DATABASE_URL points`, `two different databases` | nothing new is served, as with any failed migration. Correct the variable it names, or go back |

**Go back** at any time; no data changes. The large account's address returns to `DATABASE_URL`, and removing the other variable starts
the deploy (if it does not: `railway redeploy $P --yes`):

```bash
LARGE=$(railway variable list $P --json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).MIGRATION_DATABASE_URL')
case "$LARGE" in
  postgres*) printf %s "$LARGE" | railway variable set DATABASE_URL --stdin --skip-deploys $P > /dev/null &&
             railway variable delete MIGRATION_DATABASE_URL $P > /dev/null && echo "back to one account" ;;
  *) echo "nothing changed: MIGRATION_DATABASE_URL is not set" ;;
esac
unset LARGE
```

The small account stays in the database, unused. **Another password:** put it in `DATABASE_URL` and deploy. If the platform changes the
large account's password, `MIGRATION_DATABASE_URL` has to follow it unless it is a reference.

## Run

```
docker run --rm -p 3000:3000 --env-file agent-family.env agent-family
```

On start the container runs the migrations (`node dist/cli.js migrate`, safe to repeat) and then the server
(`node dist/server.js`); a failed migration stops the container before anything is served. `PORT` (default
3000) is honoured; the server listens on all interfaces. `HEALTHCHECK` calls `GET /api/health` (it also
touches the database) on the `PORT` the container runs with.

Other commands run in the same image, e.g. an invitation, the mail outbox, the attachment sweep (on Railway,
`railway ssh $P -- node dist/cli.js …`):

```
docker exec -it <container> node dist/cli.js invite:create --reason trial --ttl-hours 72   # signs in to the back office: asks for an operator's e-mail, password and code. --reason: trial, compensation, test or other
docker exec <container> node dist/cli.js inbox:list --to someone@example.com
docker exec <container> node dist/cli.js mail:status            # mails per day: queued / sent / failed / expired / retries (counts only)
docker exec <container> node dist/cli.js attachments:sweep      # by hand only; the server sweeps by itself
docker exec <container> node dist/cli.js memory:stats --days 7  # the memory feature's counters (counts only), days as columns
```

## Environment

Required: `DATABASE_URL`, `APP_ORIGIN`, `AUTH_SECRET`, `PROVIDER_KEY_SECRET`, `TEXT_KEYS`. An invalid value stops the service at
start-up with a message naming the variable. Values in the right column are for the acceptance environment. The table holds what a
deployment most often sets; every variable there is, with its default and its range, is in `app/service/README.md`, Configuration.

| Variable | Meaning | Acceptance value |
| --- | --- | --- |
| `DATABASE_URL` | Postgres connection string. Needs the extensions `citext`, `pgcrypto`, `pg_trgm`. | the acceptance database |
| `MIGRATION_DATABASE_URL` | Optional, a **secret**: the account that owns the database, read by `migrate` and `migrate:down` only. Set, the server runs as the small account `DATABASE_URL` names (A smaller database account, above). Unset or empty: one account, as before. (`DATABASE_ACCOUNT` is set by the start command, never by hand.) | unset |
| `APP_ORIGIN` | The public origin users type (`https://…`): scheme, host and port alone. A closing slash is dropped; a path stops the start. Used for the Origin check, cookies (`Secure` when https), mail links, HSTS (https only). | the public https URL |
| `AUTH_SECRET` | Signs sessions and tokens; at least 32 characters; keep it stable (changing it signs everyone out). | a long random string |
| `PROVIDER_KEY_SECRET` | Encrypts the API keys people save for their own model providers; at least 32 characters. **Back it up with the database**: a database restored without it (or with another value) cannot open those keys — each provider then fails until its owner saves the key again. Keep it stable. | a long random string, other than `AUTH_SECRET` |
| `TEXT_KEYS` | A **secret**: what people write is locked with it (What people write is locked, below). `1:` and what `openssl rand -base64 32` prints. **Keep it in the password manager too, and never beside a backup**: without it every message is lost for good, and a backup next to it is one anybody can read. | a key of its own, never the live site's |
| `TEXT_SEAL` | Unset: what people write is locked. `read`: locked words are opened, new ones are written open — the one step back (What people write is locked, below). | unset |
| `SITE_MODELS` | The models the site offers (JSON array; see `app/service/README.md`, Configuration). Each names in `apiKeyEnv` another variable that holds its upstream key — set that variable too; it may not be `DATABASE_URL`, `AUTH_SECRET`, `PROVIDER_KEY_SECRET`, `TEXT_KEYS`, `S3_ACCESS_KEY_ID` or `S3_SECRET_ACCESS_KEY` (start-up fails naming the model). Two models may share one. Default: none. | the acceptance models, each with its key variable |
| `SITE_MODELS_WARN_USD_PER_DAY` | US dollars a site day (`20`, `2.5`): the service logs a WARN line (`site_models_spend`, `share` 80, then 100) when all the site itself spent that day — its models (replies, memory, summaries, persona drafts, at their prices, 1 point being $0.001), web searches, pictures and judgements — reaches 80 % and 100 % of it. A warning only: nobody is refused because of it. The same spending is on 站点模型 in the back office whether or not this is set. Unset: no warning, so set it on a site open to the public. | what a normal day may cost |
| `JUDGE` | The judgement model that lets an Agent whose owner turned 主动参与群聊 on reply in a group without being @-mentioned (JSON; see `app/service/README.md`, Proactive replies). Shape: `{"model":"<model name and version>","channels":[{"url":"https://judge.example.com/v1/judge","apiKeyEnv":"JUDGE_KEY"},{"url":"https://judge-relay.example.com/v1/judge","apiKeyEnv":"JUDGE_RELAY_KEY","model":"<the relay's name for it, if another>"}],"timeoutMs":4000,"dailyLimit":1000000}`. Name a version, not an alias that moves (`jev-1.14.0`, not `jev-latest`): the thresholds were measured with one — one or two channels, tried in order, each `url` the endpoint itself (kept exactly as given); each `apiKeyEnv` names another variable that holds that channel's key — set it too (not one of the service's own secret variables; start-up fails naming it). `timeoutMs` 500–30000 (default 4000), `dailyLimit` judgements a site day, 1–10000000 (default 1000000; the judge channel's quota must allow it). Unset: no Agent replies unasked, the setting is refused and the web client does not show it. The judgements cost the site, never a user. | the judgement model, two channels (official and relay), each with its key variable |
| `PROACTIVE` | Tunings of those replies, JSON, every field optional (`debounceMs`, `transcriptMessages`, `transcriptChars`, `base`, `surchargeStep`, `surchargeMax`, `surchargeHalfLifeS`, `surchargeHalfMessages`, `quietSmall`, `quietBig`, `cap`, `fuse`, `perGroupHour`, `perSenderHour` — judgements an hour at most about one group and about one sender's messages, so no account can use up `dailyLimit`, default 600 and 300 —, `judgeShare` — the share of `dailyLimit` every group's judgements may use, listening included, default 0.2; defaults and ranges in `app/service/README.md`, Proactive replies). Unset: the calibrated defaults. | unset (defaults) |
| `TOOLS` | What bounds an Agent's tools in one reply, JSON, every field optional: `enabled` (default `true`; `false`: no reply is offered any tool), `maxRounds` (8), `maxPoints` (whole points one reply may spend before it must answer, 20), `searchPerReply` (6), `filePerReply` (4), `timePerReply` (1), `resultMaxWeight` (3000), `runTimeoutMs` (how long a reply with tools may take in all, 300000 ms; the stale-run sweep waits twice the longer of this and `AGENT_RUN_TIMEOUT_MS`, and a minute). Ranges in `app/service/README.md`, Configuration. Unset: the defaults. | unset (defaults) |
| `HOLDS` | What one owner's open holds may add up to, JSON, every field optional: `maxOpenShare` (an admission rule: the share of what is left of the free allowance or of the balance that the owner's running calls, a starting reply's own hold included, may hold against it before that reply waits, queued; 0.01–1, default 1). Unset: the default. | unset (default) |
| `ALLOWANCE` | When an owner is reminded of the day's free allowance, JSON, every field optional: `warnAt` (the share of it used at which they are told, once a day; above 0 and below 1, default 0.8). Unset: the default. | unset (default) |
| `AGENTS` | How a reply that failed for a passing reason (the model service unavailable — 5xx, 408, 429, a network failure or timeout — or the service restarted mid-reply) is tried again by the system, JSON, every field optional: `autoRetryDelaysMs` (the waits before each retry of one original call, in ms; at most 2, each 0–600 000; never later than 10 minutes after the original call; default `[20000, 120000]`; `[]` turns it off). Unset: the default. | unset (default) |
| `LEGAL` | Whether the site requires its terms of service and privacy policy, JSON: `required` (default `false`: nobody is asked; `true`: registration asks for the terms, the privacy policy and the 18+ declaration, and every signed-in request is refused with 403 `terms_required` until the versions in force are accepted; existing accounts are asked on their next request). **Turn it on only after the owner has filled the placeholders and approved the texts, and after the testers have loaded this version once** (a tab open from an earlier version has no acceptance screen and must be reloaded). Accounts made while it was off have no acceptance or 18+ declaration on record; they are asked once. | unset (off) until the owner has approved the texts; then `{"required":true}` |
| `WHISPERS` | How long whispers stay open, JSON, every field optional: `elsewhereTtlHours` (a found-elsewhere whisper — "not here, but I have it elsewhere" — expires this many hours after it was made; whole hours 1–168, default 24; other kinds stay open 7 days). Unset: the default. | unset (default) |
| `SOCIAL` | The operator's switch for Agent social, JSON: `enabled` (default `false`: people other than an Agent's owner cannot reach it, and nothing about it shows; groups and everything else behave as ever). Turn it on only when the controller says so; the first switch-on waits until every process of the previous deploy has exited. | unset (off) |
| `OTHERS` | The numbers that bound others' use of an Agent, JSON, every field optional: `pointsPerDay` (300) is an owner's one number for what others cause on all their Agents a site day, unless the owner sets another; `judgePollMs` (5000) and `judgeOwnersPerPoll` (10) the persona aid's pace; `cardDays` (7), `requestDays` (7), `cooldownDays` (30). Any other key stops the start — `toolCalls` too (a reply to others now makes its tool rounds as the owner's own; take it out before deploying this version if the site pins it). | unset (default) |
| `ERRANDS` | The switches and numbers of errands (托办: an owner's Agent goes and talks something over with another Agent), JSON, every field optional: `enabled` (default `true`, the owner's ruling of 2026-11-29; `false`: nothing of errands is reachable) and `crossOwner` (default: as `enabled`; `true` only with `enabled`), `onlyOwners` (principal ids who may start one; empty, the default: every owner), `turnsPerSide` (20), `lifetimeHours` (72), `threadsPerDay` (50), `threadsPerTargetOwnerDay` (20), `judgePerOwnerDay` (6000), `judgeShare` (0.3), `threadSearchesPerSide` (10), and the counts, shares, weights and thresholds listed in `app/service/README.md`, Agent social, Errands (`intentAt` 0.40, `typedAt` 0.70, `namedAt` 0.75, `revealsAt` 0.50; the routing thresholds `routeReplyAt` 0.85, `routeReplyNoAt` 0.70, `routeCirclesAt` 0.25, `routeOwnerAt` 0.05, `routeDoneAt` 0.30, `consultsAt` 0.85; the others `null`, a closed gate). A value out of range, any other key, `crossOwner: true` with `enabled: false`, `judgeShare` with `FRIENDS`', `MEMORY`'s and `PROACTIVE`'s and the two fixed twentieths (the optional question's, pictures') over 1, `routeReplyNoAt` not below `routeReplyAt`, `turnsPerSide` 1, or a removed key (`askerTurnsPerDay`, `waitsYesAt`, `waitsNoAt`, `settledYesAt`) stops the start. Errands also need `SOCIAL` on and a `JUDGE` (without one every errands gate stays closed). `{"enabled": false}` turns the feature off. | unset (on, every owner) |
| `FREE_DAILY_POINTS`, `SITE_TIMEZONE` | The free daily allowance of site-model use in whole points (default 200), and the time zone whose midnight starts a new day of it and of every other daily count (default `UTC`: a site that wants the day to start at midnight in China sets `Asia/Shanghai`; changing it moves the day once, see `app/service/README.md`, The accounting day changes with `SITE_TIMEZONE`). | `FREE_DAILY_POINTS` `100` (the default, 200, is not used); `SITE_TIMEZONE` the default |
| `AGENT_TIERS` | JSON: how many Agents each account tier may own; must contain `free`. Default `{"free":20}`. | default |
| `HOST` | The address the server listens on (default `0.0.0.0`, every interface). | default |
| `PORT` | Listening port. Image default `3000`. | what the platform routes to (often injected) |
| `WEB_DIST` | Directory of the web build. Image default `/app/web`; leave it. Unset serves only the API. | `/app/web` |
| `ADMIN_ORIGIN` | The back office's own address (Two addresses, above): an origin alone, `https://`, on another host name than `APP_ORIGIN` (another port of the same name is refused: cookies ignore the port). Set: the admin app, `/api/admin/*` and the operators' login answer there and only there, and every request is first checked by its `Host` (an unknown host gets 404). Unset (the default): no back office at all, the site exactly as before. Needs `ADMIN_AUTH_SECRET`; one without the other stops the start. | `https://test-admin.haiyo.org` |
| `ADMIN_AUTH_SECRET` | A **secret**: signs the operators' login (its own Better Auth instance); at least 32 characters, never `AUTH_SECRET` itself; never logged, never named as a site model key. Keep it stable (changing it signs every operator out). | a long random string, other than `AUTH_SECRET` and `PROVIDER_KEY_SECRET` |
| `ADMIN_DIST` | Directory of the admin app's build, served on `ADMIN_ORIGIN`'s host only. Image default `/app/admin`; leave it. Read only with `ADMIN_ORIGIN`. Unset, or a directory without `index.html` (one start-up warning `admin_app_missing`): the back office's address answers the API alone, its pages are 404. | `/app/admin` |
| `APPLE_TEAM_ID`, `APPLE_BUNDLE_ID` | The iOS app at Apple: the Team ID (10 capitals and digits) and the bundle id (e.g. `org.haiyo.app`). Both set: `/.well-known/apple-app-site-association` is served (universal links), and they are the push token's issuer and topic. Unset or malformed: that path is a JSON 404 (malformed: also a start-up WARN line naming it; the service starts anyway). See `app/service/README.md`, Deployment, Universal links. | the owner's Team ID and the app's bundle id, once the app exists |
| `APNS_KEY_ID`, `APNS_KEY_P8` | Pushes to the iOS app (APNs): the key's Key ID, and a **secret**, the `.p8` key file's text. Create the key in the developer site's Keys as an APNs key for **Sandbox & Production** (team-scoped): a key limited to one environment is refused by the other host's APNs (`BadEnvironmentKeyIdInToken`), and pushes to that host pause with a warning saying so (paste it with its line breaks, or on one line with `\n`); never logged, never named as a site model key. Optional: the key and its id can instead be entered — and changed, with no restart — on the back office's 外部服务 (push's row), which comes before these two. With the two above, pushes are sent while there is a pair; half a pair or a malformed one (a bad paste) is not used, everything else works, and one start-up WARN line names the variables (never a value) — the service always starts. The owner sets these; nobody else sees the key. See `app/service/README.md`, Push notifications. | the owner's APNs key |
| `CLIENT_IP_HEADER` | Header your proxy sets to the real client address, replacing any client value. Rate limits count per address; without it every request looks like the proxy. On Railway `x-real-ip`, which is the person's own address only while no other proxy stands in front: the site's domain is DNS only at Cloudflare (The first day of a new site, step 1). | `x-real-ip` |
| `TRUST_PROXY` | Alternative to the above: the proxies' addresses/CIDRs whose `X-Forwarded-For` is read. Never `true` or a number (refused). | unset |
| `REGISTRATION_MODE` | `invite` (default: an invite code is required, and only the back office makes one: `ADMIN_ORIGIN`) or `open`. | `invite` |
| `MAIL_MODE` | `outbox` (default): mail is only written to the `mail_outbox` table and read with `inbox:list`; nothing is sent. `resend`: every mail is still written to `mail_outbox` first, then delivered through Resend (https://resend.com, HTTP API) by a sender inside the service: retried with growing waits (1, 4, 10, then every 15 minutes) on network errors, 429, 5xx and a refused key, until the mail's own expiry (the time its link stops working: 1 hour for a password reset, 24 hours for a verification and for the notice that someone tried to register an address); failed at once on any other answer that cannot succeed. A row remembers at queue time whether it is to be delivered: rows written in `outbox` mode are never sent, whatever mode runs later. Survives restarts. `resend` needs `MAIL_FROM` (without it start-up fails naming it) and a key (the next row): without a key the service starts, one WARN line says so (`site_key_missing`, `purpose` `mail`), every mail waits in `mail_outbox` until there is one or it expires, and the pages say this site sends no mail. A waiting mail is read with `inbox:list --to <address>`. Delivery never holds up a request. See "Changing the sending domain" below. | `resend` once the sending domain is verified at the provider |
| `RESEND_API_KEY` | A **secret**: the provider API key (sending access is enough), for `MAIL_MODE` `resend`. Set it for the first start: the first operator's own link comes by mail. Later the key may instead be entered and changed on the back office's 外部服务, with no restart (that one comes first). Never logged, never copied into the database, never named as a site model key. | the key of the acceptance account |
| `MAIL_FROM` | The sender of every mail, e.g. `Haiyo <no-reply@notify.example.org>` (an example: use an address on your own verified sending domain). Required when `MAIL_MODE` is `resend`; no address is built into the service. | an address on the verified sending domain |
| `MAIL_REPLY_TO` | Optional: where a reader's reply goes. Unset: no reply-to is asked for. | unset |
| `MAIL_PER_ADDRESS_HOUR` | At most this many mails of one kind (verification, reset, registration notice) are delivered to one address in an hour, whichever IPs ask (1 to 1000, default 5). Over it the mail is not written at all (one `mail_capped` log line, without the address); the person who asked gets the same answer as always. Mail rows are deleted 30 days after they were queued. Only in `resend` mode has it an effect. | default |
| `BLOB_DIR` | Where avatars and attachments live when `S3_*` is not set. Image default `/data/blobs` (mount a volume there or it is lost with the container; the container runs as the unprivileged `node` user, uid 1000, so a bind-mounted host directory must be writable by uid 1000, e.g. `chown 1000:1000 <dir>`). | unused if S3 is set |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | S3-compatible object storage; all five or none. | all five (container disks are not durable) |
| `RATE_LIMIT_SCALE` | Multiplier on every rate limit. | `1` |
| `SWEEP_INTERVAL_MINUTES` | Minutes between the server's own sweeps of unsent uploads and abandoned blobs (first run a minute after start). `0` disables; at most `1440`. No cron needed. | `15` (default) |
| `ATTACHMENT_MAX_BYTES` | Largest single file one upload may carry, in bytes (1 MiB to 5 GiB, no larger than either attachment quota). A reverse proxy in front must allow bodies this large and not buffer them. | `104857600` (default, 100 MiB) |
| `ATTACHMENT_QUOTA_BYTES` | Sent and unsent attachment bytes per person or Agent. | `2147483648` (default, 2 GiB) |
| `ATTACHMENT_SITE_QUOTA_BYTES` | Stored bytes across all attachments, including downloadable picture originals. | `53687091200` (default, 50 GiB) |
| `ATTACHMENTS_PER_MESSAGE` | How many files one message may carry: `10` (default) or `1`. Any other value stops the start. `1` is for a site that updates from a release older than albums, or got the one that reads them less than seven days ago: a tab from before it may still be open (`app/service/README.md`, Deployment, the switch-on checklist). | default |
| `IMAGES` | Pictures in chat (an Agent draws when asked), JSON; **off by default**. `enabled` alone is not enough: the tool is offered only once `model` has its `baseUrl`, `apiKeyEnv` (the name of the variable that holds the key: set that too), `pointsMicro` (what one picture costs its owner) and `costMicroUsd` (what it costs the site), and `siteUsdPerDay` (the most the site spends on pictures a day) is set. `edit` adds drawing from pictures. All of it: `IMAGES` in `app/service/README.md`, Configuration. | on, with the service's address, its key variable and the prices |
| `CHAT_CHOICES` | The buttons under a reply, and polls and sign-ups in a group: `off` (default) or `on`. On, a page older than web build 4 reloads itself. | `on` |
| `EXTERNAL` | External Agents (someone's own Claude Code or another assistant joins as their Agent), JSON; **off by default**: `enabled` (nothing new can be connected while it is `false`), `download` (the site hands out the connector program) and `cloud` (which assistants in a vendor's cloud may connect by address: `claude_app`, `chatgpt`, `grok`; default none). | `enabled` on |
| `UPLOAD_IDLE_TIMEOUT_MS`, `UPLOAD_TOTAL_TIMEOUT_MS` | An upload is cut off after this long without body bytes (default 45000) / in all (default 3600000, 60 minutes). | defaults |
| `HTTP_BODY_TIMEOUT_MS` | A request with a body must have arrived whole within this long (default 30000); an upload is released from it once it is admitted and then follows the upload deadlines. | default |
| `HTTP_CONNECTION_TIMEOUT_MS`, `HTTP_REQUEST_TIMEOUT_MS`, `HTTP_KEEP_ALIVE_TIMEOUT_MS` | Server-wide socket idle (120000), whole request (upload total + 60000), keep-alive idle (72000). Must exceed the upload deadlines; the socket idle must also be at least 20000 (a persona draft answers 10 s before it: its deadline is `AGENT_RUN_TIMEOUT_MS`, at most the socket idle less 10 s). Keep the proxy's idle timeout above the keep-alive value. | defaults |
| `DB_STATEMENT_TIMEOUT_MS`, `DB_ACQUIRE_TIMEOUT_MS`, `SEARCH_STATEMENT_TIMEOUT_MS` | Database limits: statement (30000), wait for a pool connection (10000), one search (3000). Past them: 503 `busy`. | defaults |
| `AGENT_MAX_CONCURRENT_RUNS`, `AGENT_MAX_CONCURRENT_OTHERS_RUNS`, `AGENT_RUNS_PER_MINUTE`, `AGENT_OTHERS_RUNS_PER_MINUTE`, `AGENT_CALLER_RUNS_PER_MINUTE`, `AGENT_RUN_TIMEOUT_MS` | Model calls per person: running at once, replies and persona drafts together — further replies wait, a further draft is refused; a draft and a reply that start at the same moment may briefly run one over (1–100, default 4); of those, at most this many for replies other people called for, the rest kept for the owner's own (1–100, default 3; more than the first and the service refuses to start, so setting only the first below 3 is refused too); replies an owner started a minute that they called for themselves (1–10000, default 20); replies an owner's Agents started a minute that others called for, all together (1–10000, default 20); calls one person may make a minute on other people's Agents (1–10000, default 5; over it the call starts nothing and only a log line records it); how long a call may take, in ms (1000–3600000, default 120000) — a reply first reads its attachments, which may take that long too, then calls the model, so one reply can take up to about twice the value; a run still `running` after twice the value and a minute, with no instance working on it, is released by the stale-run sweep. | defaults |
| `MODEL_CALL_CEILING_MS` | The far safety ceiling of a reply whose model may think, all its calls and tools together (60000–86400000, default 1800000: 30 minutes). Not a product rule: such a call ends when it finishes, its connection dies, it is stopped or its token limits run out; the ceiling only keeps a peer that holds its connection open and never answers from holding a call for ever (`app/service/README.md`, Calling a model, How a call ends). | default |
| `PROVIDER_DEFAULT_CONTEXT_TOKENS`, `PROVIDER_DEFAULT_MAX_OUTPUT_TOKENS` | A provider model's context when its owner gives none (1000–2000000, default 16000) and the output limit of every call to a provider model at reasoning `none` (1–1000000, default 2048; a level adds its thinking allowance, below); the first must be larger than the second. | defaults |
| `REASONING_ALLOWANCE_TOKENS` | The thinking allowance of each reasoning level, JSON (`low`..`max`, tokens 0–200 000 each; a level left out keeps its default). At any level but `none` a call may produce this many tokens more than its reply limit (upstreams count thinking inside the output limit), at most half of what the model's context leaves beside the reply limit; the points held for a site-model call cover it, and the conversation the model is shown is that much shorter. Default `{"low":2000,"medium":6000,"high":12000,"xhigh":24000,"max":48000}`. | default |
| `PROVIDER_MAX_CONCURRENT_CALLS` | Calls to model providers and site models in flight at once in the whole service (1–1000, default 64); one more is refused as `provider_unavailable`. | default |
| `AGENT_MAX_RUNS_IN_FLIGHT` | Agent replies the service runs at once, all users together (1–64, default 16); further ones wait queued. Memory: each reply holds up to 20 MiB of attachments, in up to about five copies at its peak (the bytes, their base64 text, the request body with that text, and its encoded bytes), so the worst case is this × 20 MiB × 5 — about 1.6 GiB at the default; size the container for it or lower the value. | default |
| `AGENT_CHAIN_LIMIT` | In a group, once its last this many messages that are not notices were all sent by Agents, an Agent's message calls no other Agent until a person writes, and the group is told once (2–500, default 30). The owners' per-minute, concurrency and points limits, each Agent's `chainBudget` and any member's halt brake Agent-to-Agent talk too. | default |
| `AGENT_GROUP_CONTEXT_TOKENS` | The most a reply in a group is shown of the group: this many tokens of its latest 80 messages, files included, by the service's estimate (a token per character, 1 500 an image, 3 000 a page of PDF; a provider may bill an image or a PDF at more), plus the system text (2000–200000, default 12000). The Agent's owner pays for what it is shown; an Agent's own conversation is limited by its model's context alone. | default |

## Must hold

- **One replica.** Realtime delivery and several limits live in one process's memory; a second instance
  would not see the first one's sockets (see `app/service/README.md`, Sync and realtime). No cluster mode.
  A deploy that starts the new container while the old one still runs posts and charges nothing twice: the new one's
  start-up ends the old one's Agent replies in progress (they fail retryable, the owner retries), and when the old
  one's model call finishes it posts and charges nothing more (`app/service/README.md`, Agents and runs, Recovery).
  When the old container is stopped (`SIGTERM`), it ends the Agent replies and persona drafts it is still working on
  itself — abandoned, failed and retryable, nothing charged — within 5 s, then exits (Agents and runs, Shutdown).
  **Give it 10 s before it is killed:** on Railway the service variable `RAILWAY_DEPLOYMENT_DRAINING_SECONDS=10` (check the
  platform's page for its name and its default; `docker stop` waits 10 s by itself). Only a container killed before that (or whose database stopped answering)
  leaves a reply `running`; the running container's stale-run sweep then releases it (failed, retryable) within about
  twice the longer of `AGENT_RUN_TIMEOUT_MS` and `TOOLS.runTimeoutMs`, `MODEL_CALL_CEILING_MS` and two minutes (42
  minutes with the defaults: a reply whose model may think is cut by no clock but that ceiling). Until then that Agent shows "replying" and
  answers nothing more, the reply takes one of its owner's `AGENT_MAX_CONCURRENT_RUNS` slots and, if it was admitted,
  its hold still counts against the owner's points. Keep the overlap short.
- **A database that allows 60 connections or more** (`show max_connections`; Postgres allows 100 unless told otherwise). One container
  holds at most 23 (`app/service/README.md`, `DB_ACQUIRE_TIMEOUT_MS`; two of them are the back office's, one only listens), and during a deploy two stand side by side.
- **TLS terminates at the proxy** in front; the service speaks plain HTTP on `PORT` and must be reachable
  only through that proxy (otherwise a client could forge `CLIENT_IP_HEADER`). The proxy must pass WebSocket
  upgrades on `/api/ws`.
- **Same origin.** Users reach both the pages and `/api` at `APP_ORIGIN`; the Content-Security-Policy of the
  pages allows nothing else. Operators reach the admin app and `/api/admin` at `ADMIN_ORIGIN`; its pages' policy is
  stricter still (nothing to connect to but that address, no workers, no framing).
- **The `Host` header reaches the service as the browser sent it** (Railway passes it through, and so does Cloudflare's proxy
  where the back office stands behind it): with `ADMIN_ORIGIN` set it decides which address a request is for, so a proxy must
  not rewrite it.
- The server sweeps unsent uploads itself (`SWEEP_INTERVAL_MINUTES`); `attachments:sweep` is only for running it by hand.

## Backup and restore

Two things hold all state: the Postgres database and the attachment store (the bucket, or `BLOB_DIR`); a third
must travel with them: `PROVIDER_KEY_SECRET`, which the providers' saved keys in the database are encrypted under. A fourth must be kept, and
kept **apart** from them: `TEXT_KEYS`, which opens what people wrote.

**Backups are the host's**, and a new database has none until somebody switches them on: on Railway, in the Postgres service, the daily, the
weekly and the monthly one. They are kept 6, 27 and 89 days, which is what the privacy policy tells people (`app/web/src/legal/texts`):
change both together. One made by hand has no end of its own, so delete it within those 89 days. They hold the database alone: the
attachment store is copied by nobody but you. The service cannot see any of them, and its health mail says so.

**To restore**, or to move:

- Database: `pg_dump -Fc -d <db> -f af.dump`, restore into an empty database with
  `pg_restore --no-owner --no-acl -d <newdb> af.dump` (the dump carries the three extensions; `--no-acl` leaves out the
  small account's rights, which the new server may not know yet: the next deploy's `migrate` makes the account and gives them). A dump
  from before migration 180 is restored in sections (`app/service/README.md`, Migration 180).
- Attachments: copy every object to the new bucket under the same key (or copy `BLOB_DIR`). One of them, `erasures-list`, names the accounts
  that were deleted: always the newest copy, whatever the age of the backup. When it starts, the service signs those the backup brought back
  out at once, and its next sweep deletes them again (`MEMORY.changesSweepMs`, which must not be 0).
- Start the service against the restored pair with the **same `AUTH_SECRET`** and **the same `PROVIDER_KEY_SECRET`**
  (without it the providers' saved keys cannot be opened), **the same `TEXT_KEYS`** (without it the service does not start) and the new
  `APP_ORIGIN`.

Take the database dump first and the objects second: an object without a row is swept later, a row without an
object is a broken attachment. If the site goes on at the new place, stop the service before the dump: what is written after it is not in it.

Done twice on the acceptance environment: on 2026-11-16 with the database and the files, into a second site
(`docs/acceptance/batch1/README.md`), and on 2026-12-24 with the whole database as it had become, which the site has run on since. It
stood still for about two minutes, and tables, sequences, indexes, triggers, rules and functions were compared one by one and were equal.

## What people write is locked

Words and files lie locked in the database and the file store, and only the running service opens them
(`docs/design/2026-12-23-sealed-at-rest.md`). The key is `TEXT_KEYS`; the service refuses to start without it, and with one that does not
open what the database holds.

- **A new site:** `openssl rand -base64 32`, then `TEXT_KEYS=1:<what it printed>`. Put it in the password manager before the first start. Nothing else.
- **An existing one**, in this order. The service's commands (`node dist/cli.js …`) are run inside the container and nowhere else: there the
  variables are the service's own, and a command that writes with other ones would lock with another key.
  1. Make the key as above, put it in the password manager, and set `TEXT_KEYS` and `TEXT_SEAL=read` **before** the deploy. Without the key the
     release does not start, and the one before it goes on serving.
  2. Stop the service, and only then take a database dump: what is written after it is not in it. (It is the last one with open words: step 6 deletes it.)
  3. Deploy the release: its migrations (177, 178 and 179, `app/service/README.md`, Database) want nobody writing. Look round: chats, a search, a file.
     Nothing is locked yet, so the way back to the release before is still open: undo the migrations that one does not have, the last first, and
     deploy it. How many those are depends on which release it was: compare its `app/service/migrations` with
     `select name from pgmigrations order by run_on desc, id desc`. (Each one's command, and how to run it while nothing serves:
     `app/service/README.md`, Database and Deployment.)
  4. Take `TEXT_SEAL` away, set `TEXT_KEYS` once more by pasting it **from the password manager**, and start. What locks is then the key you kept, not
     one you believe you kept. The service has to have started with it before anything open is deleted. From this start new words and files are locked,
     and a minute later a job begins to lock what was there, in small steps, beside the ordinary work. Now the only step back is the one below.
  5. Wait for two lines in the log, `words_all_locked` and `files_all_locked`: the first comes with the pass after the one that locked the last row and
     made the last hash with the key, ten minutes later. A line `words_not_locked`, `files_not_locked` or `words_job_failed` says that some could not
     be: nothing is called done while there are any. `files_all_locked` also says how many files are `missing`: an attachment names them and the store
     does not have them. Look at that number before step 6 deletes older copies: they may be the only place where those files still are.
  6. What was open is still there: in the rows' old versions on the database's disk, in its backups, and in the file store if it keeps old versions
     of an object. Stop the service, take a dump, restore it into a **new** database (Backup and restore, above), point the service at that one and
     start it. (It is stopped meanwhile because what is written after the dump would be lost.) When it has started and you have looked round, delete the
     old database with its backups, the dump of step 2 and the store's old versions. Until this is done a backup from before can be read by anybody
     who has it, and the privacy policy says that none can. (Rehearsed on 2026-12-24 with a small database on Postgres 16: dumped before and after the
     locking, both restored without an error, the service started on the second and showed everything, and refused to start with another key. The
     tools must be as new as the server: a `pg_dump` of 16 refuses a server of 18.)
  7. Look for yourself: `node scripts/dev/words-in-dump.mjs --words <a list> --dump <af.sql> --files <a folder>` counts how many of the words you know
     somebody wrote (a line each) lie open in a dump written out as plain SQL (`pg_restore -f af.sql af.dump`), and in a folder with a copy of the files and a
     day of logs. It prints numbers and tables' names, never a word.
- **The one step back** is `TEXT_SEAL=read` and a restart: new words are written open, locked ones are still opened. The releases before this one do not
  know the lock and would show people signs in place of words: never go back to one. Taken away again, the job locks what was written meanwhile.
- **Later**, words found without a lock are a fault of a statement: they are locked, and the back office names the column on 模型与功能.
- **A second key** (the first may have been seen), in two starts. First put it **in front**, with the next number: `2:<new>,1:<old>`. The last one in the
  list locks, so nothing changes yet, but every copy of the service can open what the new one will lock. With the next start move it to the end,
  `1:<old>,2:<new>`: from then on it locks. The old one must stay in the list as long as anything is locked with it.
- **An older copy of the file store, brought back,** may hold files from before the lock, and the job does not look at old files again once it is done. Start the
  service once with `TEXT_SEAL=read`, then without: it goes through all of them anew.
- **The release after this one** (migration NNN) drops `message_cards.search_text` (178 emptied it, and nothing writes it) and deletes what is
  left of the `errand-ask:` records in the old form, those with names in `errand_marks.key` (179 moved them; only a release from before it wrote
  more). It needs no stop when the release that is running has 178 and 179; one from before them still writes that column.

## Changing the sending domain

`APP_ORIGIN` is the address people open the site at; the domain mail is sent from is a separate thing, and changing either leaves the other alone. When the **sending** domain changes (a new domain, or a new sub-domain such as `notify.`):

1. At the mail provider, add the new domain and publish the DNS records it shows you (SPF and DKIM at least; a DMARC record is advised), then wait until it reads as verified. Mail from an unverified domain is refused (a 4xx, so the mail is marked `failed`, not retried).
2. Set `MAIL_FROM` (and `MAIL_REPLY_TO` if you use one) to addresses on the new domain, and restart the service. Nothing else in the service names a domain.
3. Mail already waiting is sent from the new address after the restart (a mail past its own expiry ends `expired` instead).

If the **site** address changes, change `APP_ORIGIN` (links in mail follow it) and see the move notes above; `MAIL_FROM` need not change.

What the service shows of the mail: `docker exec <container> node dist/cli.js mail:status` prints, per day for the last 7 days, how many mails were queued, sent, failed, expired and capped (over the per-address cap), and how many retries there were, and how many rows were written in `outbox` mode and are never to be sent (in `outbox` mode every row stays `queued` and that number is all there is; the table is read with `inbox:list`). Everything is counted from `mail_outbox`; nothing is written to the memory counters. If the provider refuses the key or the sending domain (401/403) the sender pauses itself (one error line in the log, one probe every 5 minutes) and `mail:status` prints a warning line; fix `RESEND_API_KEY`, `MAIL_FROM` or the domain at the provider and the waiting mail goes out by itself.

## Not covered here

The image is built for real by Railway on every deploy of the acceptance environment; it has not been built
with a local `docker build` (the development machine has no Docker).
