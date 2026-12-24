# CI: what runs on GitHub for every push

The workflow is `.github/workflows/ci.yml` (named "Verify"). It runs on every push to any branch but `master` (which only moves on to a commit that has passed on its branch) and on pull requests,
and a newer push to the same branch cancels the run that is still going. A push that only touches `docs/`,
`.superpowers/`, `*.md` files or `app/ios/` starts nothing, except that the root notices and the web vendor and model icon
directories always trigger verification. It needs no secret. The only outside value is the address of
a throwaway Postgres that each job starts for itself.

## The jobs (they run side by side)

| Job | What it does | Expected time |
| --- | --- | --- |
| service typecheck | `npm ci`, `npx tsc --noEmit` in `app/service` | under 1 min |
| service tests (shard 1/6 .. 6/6) | each shard has its own Postgres 18 and runs a sixth of the suite's time, three files at a time: `npx vitest run --shard=i/6 --maxWorkers=3` | 4 to 6 min each |
| service tests on the small database account | its own Postgres 18; `TEST_SMALL_ROLE=1` and the files of `app/service/tests/small-role-files.txt`, with the app on a second, smaller database account (below) | 2 to 3 min |
| memory calibration check | From `app/service`, run `node scripts/calibrate-memory.mjs --check`, `node scripts/calibrate-errands.mjs --check` and `node scripts/calibrate-friends.mjs --check --require-all` | under 1 min |
| web lint, tests, build | `npm test` (lint, then unit tests) and `npm run build` in `app/web` | about 4 min |
| connector tests | Install the web bundler and run `npm ci` and `npm test` in `app/connector` | about 1 min |
| DSH plugin tests | Install the web bundler and run `npm ci`, `npm run build` and `npm test` in `app/dsh-plugin` so the bundle tests run | under 1 min |
| third-party notices | Install the five locked trees and run `node scripts/generate-notices.mjs --check` from the root. Regenerate both files locally by omitting `--check`. | under 1 min |
| browser suite (Chromium, parts 1/4 .. 4/4) | a quarter of the Playwright spec files in `app/web/e2e` per part (`--shard=i/4`), each against its own Postgres and a service the suite starts itself | 6 to 9 min each |
| browser suite (WebKit, parts 1/4 .. 4/4) | the same job and the same four parts in WebKit (Safari's engine); only when started by hand | not on a push |

Why 6 service shards: the service suite is about 9,900 tests in 620 files. Each shard's global setup migrates its
database once and copies it for each of its three workers (`app/service/tests/helpers/global-setup.ts`), so three files
run side by side, each on a database of its own. The shards are split by each file's measured time
(`app/service/tests/durations.json`, `tests/helpers/sequencer.ts`), not by count: split by count, one shard took 19
minutes while another took 9. More shards only add about a minute of set-up each. To change the number, edit
`matrix.shard` and `--shard=${{ matrix.shard }}/6` in the `service` job. When the shards drift apart again (files
added or grown), refresh the measured times from a run's logs: `gh run view <run id> --job <job id> --log > shard-<i>.log`
for each service shard, then `node scripts/dev/test-durations.mjs shard-*.log`.
The browser suite is split the same way in 4 parts.

**The small database account.** A site may run its server as a database account that cannot empty or rewrite the audit log and the
ledger (`app/deploy/README.md`, A smaller database account). The job makes that account with the same `migrate` a deploy runs and gives
it to the app under test; the tests' own statements stay on the large one. When Postgres refuses the app a statement the job is red and the
file's failure names the table and the statement: either the code should not do that, or the table is wrongly on a list in
`app/service/src/db-role.ts`. Its 43 files reach 222 of the 228 source files that hold SQL; add one when a new part of the
service sends SQL of its own. The shards do not use it. On your own machine, with a test account that may make others:
`TEST_SMALL_ROLE=1 npx vitest run tests/<file>`; with one that may not, `TEST_SMALL_ROLE=rehearse` shows whether a file's tests hold with
the two apart, and the head of `scripts/dev/service-role/check.mjs` says how to ask Postgres what would be refused.

The Postgres of each job is started with `docker run` (not a service container) so it can run without waiting for the
disk: the tests empty the tables after every test and this database is thrown away with the job. The version is 18,
the one the acceptance database runs (`docs/acceptance/batch1/README.md` says a dump restores on Postgres 18).

## How to read a failed run

1. Open the run in the Actions tab. The red job names tell which part failed (`service tests (shard 3/6)`, `browser suite`...).
2. At the top of the run page, the Summary shows one table per service shard: passed, failed, skipped, total, and the
   names of the failed tests with their file.
3. Open the job and its failing step for the full log. A skipped count above a handful is worth a look.
4. A failed browser run keeps its report: at the bottom of the run page, download `playwright-report-chromium-<part>`
   (open `index.html` in it; traces of failed tests are inside).

## Run the WebKit browser suite

Actions tab, "Verify", "Run workflow", tick "Also run the browser suite in WebKit". (The button exists once this
file is on the default branch.)

## The daily model catalogue update

Once a day the list of models the service knows about (which can see pictures, think, use tools…) is refreshed from
the public models.dev catalogue. It is made of two files:

- **The job** — `.github/workflows/catalog-update.yml`, on the development branch. It checks out the development
  branch, downloads the catalogue and rewrites `app/service/src/providers/model-catalog.json` (and
  `provider-catalog.json`). If nothing changed, it stops. If something changed, it runs the service type check and the
  tests that read the catalogue, and only when they pass commits the new files to the development branch, with a
  message saying which models were added, removed or changed. If the download looks broken (the list shrank by more
  than a fifth, many models lost what they could do, one whole ability vanished or appeared everywhere), it refuses,
  the run is red, and nothing is committed.
- **The trigger** — `docs/dev/catalog-update-trigger.master.yml`. A dozen lines: run every day at 03:17 UTC (and from
  a button), allow writing to the repository, call the job at the development branch. It is kept under `docs/` so that
  it does nothing where it is.

**What the owner approves, once: one file on `master`.** GitHub only runs schedules (and only shows the Run button)
for workflow files on the default branch. To switch the daily update on, copy
`docs/dev/catalog-update-trigger.master.yml` to `master` as `.github/workflows/catalog-update-trigger.yml` — that file
and nothing else. From then on the steps, the guards and the list of tests are changed on the development branch like
any other code (the copy that is tested is the copy that runs); `master` is not touched again for them.

**When the development branch changes**: the branch is named in the trigger only, on two adjacent lines (after `@` in
`uses:`, and as `branch:`) — GitHub accepts no variable after `@`, so it cannot be one line. Change both to the new
name, in the copy on `master` and in the copy under `docs/dev/` (a test checks the two lines agree). The job's file
names no branch. The new branch must contain the job's file.

**Running it by hand.** Once the trigger is on `master`: Actions tab, "Model catalogue update", "Run workflow" (or
`gh workflow run catalog-update-trigger.yml`). That is the only button: the job has none of its own, on purpose — once
its file reaches `master` through an ordinary merge, a button there would run it on `master` and commit a snapshot
straight to it. Until the trigger is on `master`, run the update locally, from `app/service` on the development branch
(Postgres running, as for any service test):

    npm run catalog:update -- --guard
    npx tsc --noEmit
    npx vitest run tests/model-catalog.test.ts tests/provider-catalog.test.ts tests/provider-hints.test.ts tests/providers.test.ts tests/models-route.test.ts tests/build.test.ts

and, if the checks pass, commit the three files it wrote under `src/providers/` (`model-catalog.json`,
`provider-catalog.json`, `model-catalog.README.md`) to the development branch. If the first command says the snapshot
is unchanged apart from the date in `model-catalog.README.md`, there is nothing to commit: put that file back
(`git checkout -- src/providers/model-catalog.README.md`).

**After the trigger is on `master`**, a later merge of `master` into the development branch brings
`.github/workflows/catalog-update-trigger.yml` along. That is expected and harmless (GitHub runs a schedule only from
the default branch). A test allows exactly that file there, as long as it is the same text as the copy under
`docs/dev/`; any other workflow file that runs on a schedule or calls the job fails the test.

**Who looks at a red run.** Nobody is paged: a failed run shows red in the Actions tab and GitHub mails whoever last
edited the trigger (for scheduled runs). A red run is always safe — nothing was committed — and has one of three
causes: models.dev was unreachable three times in a row (tomorrow's run fixes itself); the guard refused the download
(look at the run's log: it says which number moved; if the catalogue really changed that much, run it by hand without
`--guard` and commit); or a test failed because the catalogue changed something a test relies on (fix the test on the
development branch). Until someone does, the snapshot simply stays as it is.

**Limits worth knowing** (GitHub's rules, checked against its documentation for reusable workflows):

- `uses:` takes no variable or expression, and inside the called job GitHub's own "current branch" is the caller's
  (`master`), not the development branch — which is why the trigger passes `branch`.
- Permissions pass from the trigger down to the job and can only stay the same or shrink there: the trigger must grant
  `contents: write`, and no secret needs to be passed. If the repository or organisation forbids workflows to write,
  or the development branch gets protection rules, the push is refused and the run is red.
- Calling the job "at the development branch" means whatever that branch contains at that moment runs with the right
  to push to the repository — the same people who can push to the development branch already decide what its code is.
  The token is not on disk while packages are installed and tests run, and only the last step names it. That keeps
  it from being read by those steps; it does not stop them from leaving something on the same machine that the last
  step then runs (a git hook, a line in the git settings or in the runner's environment files), and the two GitHub
  actions receive the token anyway. The packages installed are exactly the lock file's. A real wall would be a second
  job that receives only the three files; not built, because nothing here runs code from outside the branch.
- The guard counts per ability, and two abilities are on few models (video out on about 10, audio out on about 20):
  three or four of those retired upstream in one day refuse the whole update. Expect that red run now and then; the
  answer is the one above (run it by hand without `--guard`, look at the summary, commit).
- A commit the job pushes does not start "Verify" (GitHub does not start workflows from a workflow's own push); the
  next ordinary push does. The job itself has run the type check and the six test files.
- On a public repository GitHub switches a schedule off after 60 days without any repository activity.
- The actions (`actions/checkout@v4`, `actions/setup-node@v4`) and the Postgres image are pinned by major version, as
  in `ci.yml`, not by commit hash.

Details: `app/service/README.md`, "Model providers", The daily catalogue update.

## Re-run one shard on your own machine

From `app/service`, with your usual `.env`:

    npx vitest run --shard=2/6 --maxWorkers=3

To run exactly what CI runs for a shard, use the same numbers (`i/6`): every machine splits the files the same way, by
`tests/durations.json`. The global setup migrates the test database and each worker's copy (`<db>_w<n>`) itself, so a new
migration needs no fresh database; an edited one does (the shard runner always starts from fresh ones). The whole suite split over local databases:
`node ../../scripts/dev/shard-tests.mjs -n 3 --tag <letters>` (see `lane-rules.md`, "Running the service suite in shards").
Web: `npm test` and `npm run build` in `app/web`. Browser suite: `npm run e2e` in `app/web`.
