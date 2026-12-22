import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { buildApp, type BuildOptions, type Deps } from "../../src/app.ts";
import { loadConfig, type Config } from "../../src/config.ts";
import { createDb, type Db } from "../../src/db.ts";
import { externalRowsExist } from "../../src/agents/external/wire.ts";
import { settled as memoryCountsSettled } from "../../src/memory/stats.ts";
import { testDatabaseUrl } from "./env.ts";
import { smallRole, smallUrl } from "./small-role.ts";

const MIGRATIONS_TABLE = "pgmigrations";

/**
 * The clock the reviewer's timers run on in tests (`memory: true`), and the push's quiet windows (src/push/notify.ts
 * `REQUEST_QUIET_MS`) and badge corrections (`BADGE_DEBOUNCE_MS`): nothing sleeps. `advance(ms)` moves `now()` and
 * fires, in order of due time, every timer that has come due. `reset()` forgets every timer and puts the clock back on
 * the wall clock.
 */
export interface TestClock {
  now(): number;
  setTimer(fn: () => void, ms: number): { clear(): void };
  advance(ms: number): void;
  /** Timers waiting. */
  timers(): number;
  reset(): void;
}

export function testClock(): TestClock {
  let offset = 0;
  const waiting = new Set<{ at: number; fn: () => void }>();
  const now = (): number => Date.now() + offset;
  return {
    now,
    setTimer(fn, ms) {
      const timer = { at: now() + ms, fn };
      waiting.add(timer);
      return { clear: () => void waiting.delete(timer) };
    },
    advance(ms) {
      offset += ms;
      for (;;) {
        const due = [...waiting].filter((t) => t.at <= now()).sort((a, b) => a.at - b.at)[0];
        if (!due) return;
        waiting.delete(due);
        due.fn();
      }
    },
    timers: () => waiting.size,
    reset() {
      waiting.clear();
      offset = 0;
    },
  };
}

/**
 * The harness's own statements do not run under the app's `statement_timeout`: a file that sets it to a second to test
 * it (db-timeout, search-limits) must not have the clean-up between its tests cut off by it. And a truncate of the
 * ~60 tables is not quick on a busy machine: each table's file is synced to disk (`DataFileImmediateSync`), and with
 * other test runs writing too one truncate was seen to take 5 to 8 seconds, and over 25 on a machine at its limit. They
 * have a limit of their own that leaves room for that (below `hookTimeout`, vitest.config.ts), so that a lock nobody
 * releases still fails the hook rather than hangs it.
 */
const HARNESS_STATEMENT_TIMEOUT = "110s";

/** The first words of the clean-up's one statement (tests/harness.test.ts finds it at work by them). */
export const CLEAN_UP_MARK = "/* harness clean-up */";

/**
 * Every table but the migrations', children before the tables they reference (foreign keys; ties in name order) — the order a DELETE of
 * each, whole, is allowed in. Read once per process: the schema does not change under a test run.
 */
let deleteOrder: Promise<string[]> | null = null;
async function tablesChildrenFirst(c: Pick<Db, "query">): Promise<string[]> {
  const tables = (
    await c.query<{ t: string }>("select tablename as t from pg_tables where schemaname = 'public' and tablename <> $1 order by tablename", [MIGRATIONS_TABLE])
  ).rows.map((r) => r.t);
  const fks = (
    await c.query<{ child: string; parent: string }>(
      `select ch.relname as child, pa.relname as parent from pg_constraint k
         join pg_class ch on ch.oid = k.conrelid join pg_class pa on pa.oid = k.confrelid
        where k.contype = 'f' and k.connamespace = 'public'::regnamespace and k.conrelid <> k.confrelid`,
    )
  ).rows;
  const out: string[] = [];
  const left = new Set(tables);
  while (left.size > 0) {
    // A table goes once no table still left references it.
    const next = [...left].filter((t) => !fks.some((f) => f.parent === t && left.has(f.child)));
    if (next.length === 0) throw new Error("harness: a cycle of foreign keys between tables; no DELETE order");
    for (const t of next) {
      out.push(t);
      left.delete(t);
    }
  }
  return out;
}

/**
 * Tables the clean-up never deletes from itself: their rows go by the stated cascade of a parent it deletes (R2S D5). The external
 * Agents' three (migration 100) are refused their own DELETE as well — a row of `external_run_asks` goes only with its run, one of
 * `external_run_asks_left` only with that row, one of `external_deferred_asks` only with its call — and go by those cascades.
 */
const BY_CASCADE: ReadonlySet<string> = new Set(["errand_obligations", "external_run_asks", "external_run_asks_left", "external_deferred_asks"]);

/**
 * Insert-only tables (migration 092: the back office's audit and its checkpoints) and the trigger that refuses every update, delete and
 * truncate of them — the design's named interim until the service runs as a non-owner role. No cascade reaches them, so the clean-up sets
 * that one trigger aside around its own delete, INSIDE its transaction (an `alter table … disable trigger` is transactional: nothing else
 * ever sees it off). What the test database's owner can do here, the site's owner credential can do too: the design says so plainly.
 */
const INSERT_ONLY: ReadonlyMap<string, string> = new Map([
  ["admin_audit", "admin_audit_insert_only"],
  ["admin_checkpoints", "admin_checkpoints_insert_only"],
]);

/**
 * Empties every table but the migrations' by DELETE, children first (`tablesChildrenFirst`), and puts every sequence back at its start —
 * in ONE statement (several in one simple query), in one transaction. Not TRUNCATE (R2 fix round 2, F1): migration 084 refuses every TRUNCATE
 * that reaches `errand_owed` — and a TRUNCATE of `errands`, `errand_reports`, `errand_deliveries` or any table they reference reaches it by
 * its cascade. A report obligation (`errand_obligations`) is refused its own DELETE too ("a report obligation ends only by its report or
 * a told refusal") but for its errand's cascade (R2S D5): the clean-up deletes no obligation itself and sets no trigger aside — it deletes
 * the errands, and every obligation goes with its errand (`errand_id … on delete cascade`, which the trigger lets through once the errand
 * is gone). Its other references (the outbox row, the report, the message it names) are deferred to the commit, so the children-first
 * order deletes those before the errands, as it does every other table.
 *
 * Two things it does only as far as they are needed, for they were most of its time (about 50 ms of each test on a busy machine): the
 * insert-only tables' guard is set aside only while one of them has rows to remove (an `alter table` writes the catalogue and makes
 * every connection reload the table's description); and a sequence goes back to its start by `setval(…, start, false)`, which leaves
 * it exactly as `alter sequence … restart` did (its next value is its start) without giving it a new file on disk, as a restart does:
 * the eight restarts took about 40 ms. Unlike a restart, a `setval` is not undone by a rollback: a clean-up that fails has failed the test anyway.
 */
export async function truncateAll(db: Db, once = false): Promise<void> {
  await db.tx(async (c) => {
    await c.query(`set local statement_timeout = '${HARNESS_STATEMENT_TIMEOUT}'`);
    // (`once`: the table list is read for this call and not remembered — for a caller about to change the schema, errands-m2-084.)
    if (!once)
      deleteOrder ??= tablesChildrenFirst(c).catch((e: unknown) => {
        deleteOrder = null;
        throw e;
      });
    const tables = once ? await tablesChildrenFirst(c) : await deleteOrder!;
    if (tables.length === 0) return;
    // (The sequences OWNED by the tables emptied — what `restart identity` restarted: never the migrations table's.)
    const sequences = (
      await c.query<{ s: string; start: string }>(
        `select format('%I.%I', n.nspname, s.relname) as s, q.seqstart::text as start
           from pg_class s join pg_namespace n on n.oid = s.relnamespace join pg_sequence q on q.seqrelid = s.oid
           join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = s.oid and d.refclassid = 'pg_class'::regclass and d.deptype in ('a', 'i')
           join pg_class tb on tb.oid = d.refobjid
          where s.relkind = 'S' and n.nspname = 'public' and tb.relname = any($1::text[])`,
        [tables],
      )
    ).rows;
    const q = (t: string): string => `"${t.replace(/"/g, '""')}"`;
    const literal = (t: string): string => `'${t.replace(/'/g, "''")}'`;
    const statements = tables.filter((t) => !BY_CASCADE.has(t)).map((t) => `delete from public.${q(t)}`);
    const present = [...INSERT_ONLY].filter(([t]) => tables.includes(t));
    // (Which of them has rows: one column each, "0", "1"…)
    const holding: Record<string, boolean> =
      present.length === 0 ? {} : (await c.query(`select ${present.map(([t], i) => `exists (select 1 from public.${q(t)}) as "${i}"`).join(", ")}`)).rows[0];
    const guarded = present.filter((_, i) => holding[String(i)] === true);
    const off = guarded.map(([t, trigger]) => `alter table public.${q(t)} disable trigger ${q(trigger)}`);
    const on = guarded.map(([t, trigger]) => `alter table public.${q(t)} enable trigger ${q(trigger)}`);
    const restart = sequences.length === 0 ? [] : [`select ${sequences.map((r) => `setval(${literal(r.s)}, ${r.start}, false)`).join(", ")}`];
    await c.query(`${CLEAN_UP_MARK} ${[...off, ...statements, ...on, ...restart].join("; ")}`);
  });
}

/** How long `untilIdle` waits for the app's own work to end before it gives up and lets the truncate go on. */
const IDLE_WAIT_MS = 10_000;

/** Whether `idle()` (a promise that resolves when a component has nothing under way) has resolved already. */
const idleNow = async (idle: (() => Promise<void>) | undefined): Promise<boolean> =>
  idle === undefined ? true : Promise.race([idle().then(() => true), new Promise<boolean>((r) => setImmediate(() => r(false)))]);

/**
 * Waits until the app has nothing of its own under way — what a test leaves behind when it ends: a reply the worker's
 * loop claimed or is about to claim, the memory reviewer's and proactive scheduler's jobs, the memory counters written
 * without anyone waiting (`memory/stats.ts`), the realtime hub's deliveries, and (what none of those names) any
 * transaction of this database still open on another connection — one running a statement, and one between two
 * statements (`idle in transaction`) alike: a transaction that has read one table and is about to read another holds the
 * first while it waits for the second. A truncate that starts while any of those is still at work takes its table locks
 * one by one against theirs, and Postgres ends the cycle with `deadlock detected` (tests/harness.test.ts).
 * Nothing here retries: it only does not start the truncate until the work is over. It looks until two looks in a row
 * find everything quiet (work can start work: a reply's follow-up, a delivery's next step), and gives up after
 * `IDLE_WAIT_MS` (something a test leaves running on purpose then costs that, once, as it always did the truncate).
 */
async function untilIdle(app: FastifyInstance, db: Db, backgroundWorker: boolean): Promise<void> {
  const deadline = Date.now() + IDLE_WAIT_MS;
  let quiet = 0;
  while (quiet < 2 && Date.now() < deadline) {
    await memoryCountsSettled();
    let busy = !(await idleNow(app.deps.memory?.idle.bind(app.deps.memory))) || !(await idleNow(app.deps.proactive?.idle.bind(app.deps.proactive)));
    busy ||= !(await idleNow(() => app.deps.errands.idle()));
    busy ||= !(await idleNow(app.hasDecorator("realtime") ? () => app.realtime.idle() : undefined));
    busy ||= !(await idleNow(app.hasDecorator("push") ? () => app.push.idle() : undefined));
    if (backgroundWorker) {
      // What the loop has not yet claimed is run now (by this hook, in the loop's place); what it has claimed is waited for.
      if ((await app.agentWorker.drain()) > 0) busy = true;
      if (!(await idleNow(() => app.agentWorker.idle()))) busy = true;
    }
    const open = await db.query<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'
          and (state = 'active' or state like 'idle in transaction%')`,
    );
    if (open.rows[0]!.n > 0) busy = true;
    if (busy) {
      quiet = 0;
      await new Promise((r) => setTimeout(r, 5));
    } else {
      quiet++;
      await new Promise((r) => setImmediate(r));
    }
  }
}

/**
 * What runs between two tests: the database emptied once the app is quiet (`untilIdle`), with nothing started by a timer
 * meanwhile — the reply worker's loop is held from before the first look until the truncate has ended (its poll and its
 * wake-ups wait; what they asked for is claimed once released), the hub's heartbeat and the push's own timer (its counters
 * and its expired-phone sweep, src/push/notify.ts) have no timer under the harness
 * (`BuildOptions.heartbeat`, `BuildOptions.pushTimer`), and the sweeps none unless a file asks for one (`useApp`); the proactive scheduler's and the
 * memory reviewer's timers are part of their `idle()`.
 */
export async function betweenTests(app: FastifyInstance, db: Db, backgroundWorker: boolean): Promise<void> {
  const release = app.agentWorker.hold();
  try {
    await untilIdle(app, db, backgroundWorker);
    await truncateAll(db);
  } finally {
    release();
  }
}

/**
 * No answer floor (`BuildOptions.answerFloor`): registrations and reset requests answer as soon as they are done.
 * What `useApp()` uses unless a test asks for a floor; pass it to an app a test builds itself.
 */
export const NO_ANSWER_FLOOR = { ms: 0, jitterMs: 0 } as const;

/**
 * Builds the app once per test file (against TEST_DATABASE_URL, with rate limits
 * raised and no answer floor) and truncates every table except the migrations table before each test.
 * `env` is the app's configuration and, while the file runs, also set in `process.env` (restored after), as it would
 * be in production: what is read when used rather than at start-up (a site model's key, `resolveModel`) sees it too.
 * `allowInsecureLocal` lets the app's providers reach a local stub over plain HTTP (src/providers/guard.ts).
 * `models` replaces the model gateway (a `scriptedGateway()` from helpers/models.ts), `providerProbe` how the provider
 * routes reach a provider, `judge` the judgement model (`scriptedJudge()` from helpers/judge.ts), `webEngine` the web search's
 * engine (a fake: no test calls a real one; with it the site offers web search, whatever `TOOLS.web` says of a key). `agentWorker: false` turns the
 * reply worker's background loop off: the test then runs replies itself with `app.agentWorker.runOnce()`. The stale-run
 * sweep's timer is off unless `staleRunSweep` asks for it (`app.staleRunSweep.run()` sweeps by hand). So is the
 * proactive scheduler unless `proactive` asks for it (`{}`, or `{ delayMs }` for a shorter wait; built only when the
 * judgement model is configured, `config.judge`): `app.deps.proactive` is null otherwise. So are the tools replies may be
 * offered unless `tools` asks for them (the app's own port then has the real toolbox; without it every reply is one call,
 * as before tools).
 * `config` replaces fields of the loaded configuration, past `loadConfig`'s rules (a file that needs a value they
 * refuse, such as a connection timeout of under a second, for what it tests; nothing else is affected).
 * `app` is a stable handle that forwards to the instance built in beforeAll. `db` is the test's own way to the tables; with
 * `TEST_SMALL_ROLE` (tests/helpers/small-role.ts) the app has another, on the account a site's server runs as.
 * Before each truncate the harness waits for the app's own background work to be over (`untilIdle`), and the truncate
 * runs outside the app's statement timeout.
 */
export function useApp(
  extra: Partial<Pick<Deps, "blobs" | "uploads" | "models" | "providerProbe" | "judge" | "webEngine" | "imageEngine" | "imageEditEngine" | "apns" | "errands">> & { env?: Record<string, string>; config?: Partial<Config> } & Omit<BuildOptions, "memory" | "tools" | "heartbeat" | "greeting" | "pushTimer" | "pushNow" | "pushSetTimer" | "noteJudgeTimer" | "errandsSweepTimer" | "lookWriter" | "timersTimer"> & {
      memory?: boolean;
      tools?: boolean;
      greeting?: boolean;
      /** The errands' sweep by itself (first run after start, timer) while `ERRANDS.enabled`: off unless a file asks (`app.errandsSweep.run()` by hand). */
      errandsSweepTimer?: boolean;
    } = {},
): { app: FastifyInstance; db: Db; clock: TestClock } {
  const { env, config: configured, logStream, sweepInitialDelayMs, answerFloor = NO_ANSWER_FLOOR, allowInsecureLocal, catalogFetch, catalogRandom, agentWorker, staleRunSweep = false, proactive = false, memory = false, tools = false, greeting = false, errandsSweepTimer = false, mail, apnsOrigins, timersNow, ...overrides } =
    extra;
  const clock = testClock();
  const options: BuildOptions = {
    answerFloor,
    staleRunSweep,
    proactive,
    memory: memory ? { now: clock.now, setTimer: clock.setTimer } : false,
    ...(tools ? {} : { tools: false as const }),
    // A new Agent's greeting reply is queued only when a file asks for it: a test's first reply is the one it scripts.
    ...(greeting ? {} : { greeting: false as const }),
    ...(logStream ? { logStream } : {}),
    ...(sweepInitialDelayMs === undefined ? {} : { sweepInitialDelayMs }),
    ...(allowInsecureLocal ? { allowInsecureLocal } : {}),
    ...(catalogFetch ? { catalogFetch, catalogRandom } : {}),
    ...(agentWorker === false ? { agentWorker } : {}),
    // The mail sender's timer is off in tests unless a file asks for it (`app.mailSender.runOnce()` delivers by hand).
    mail: { sender: false, ...mail },
    // Nor does the hub's heartbeat run on a timer (`app.realtime.tick()` beats by hand): see `betweenTests`.
    heartbeat: false,
    // Nor the push's own timer (`app.push.sweepExpired()` / `flush()` by hand): see `betweenTests`. Its quiet windows run on this
    // file's clock (`clock.advance` ends one without waiting; it is the wall clock until a test moves it).
    pushTimer: false,
    pushNow: clock.now,
    // And its badge corrections' timers (a read's, src/push/notify.ts `badgeMayHaveChanged`): on this clock too — nothing fires unless a
    // test moves it, so no correction of one test lands in the next one's.
    pushSetTimer: clock.setTimer,
    // Nor the Agent social worker's (`app.noteJudge.runOnce()` works by hand).
    noteJudgeTimer: false,
    // Nor Agent friends' worker (`app.friends.tick()` works by hand).
    friendsTimer: false,
    // Nor the timers' worker (`app.timers.tick(now)` works by hand, at a given clock); and the `timer` tool's clock, when a file gives one.
    timersTimer: false,
    ...(timersNow ? { timersNow } : {}),
    // Nor the look's description writer (`app.lookWriter.runOnce()` writes by hand).
    lookWriter: false,
    // Nor the errands' sweep by itself, unless the file asks (`app.errandsSweep.run()` by hand).
    ...(errandsSweepTimer ? {} : { errandsSweepTimer: false as const }),
    // The app's own push sender (and push's key test) pointed at local stand-ins for Apple, when a file gives them.
    ...(apnsOrigins ? { apnsOrigins } : {}),
  };
  let instance: FastifyInstance | undefined;
  let database: Db | undefined;
  let appDatabase: Db | undefined;
  const current = <T>(v: T | undefined): T => {
    if (!v) throw new Error("useApp(): app is only available inside tests and hooks");
    return v;
  };
  const forward = <T extends object>(get: () => T): T =>
    new Proxy({} as T, {
      get(_t, prop) {
        const target = get();
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  const previous = new Map<string, string | undefined>();
  beforeAll(async () => {
    for (const [name, value] of Object.entries(env ?? {})) {
      previous.set(name, process.env[name]);
      process.env[name] = value;
    }
    const loaded = {
      ...loadConfig({
        ...process.env,
        DATABASE_URL: testDatabaseUrl(),
        AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
        PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
        APP_ORIGIN: "http://localhost:5173",
        RATE_LIMIT_SCALE: "1000",
        SWEEP_INTERVAL_MINUTES: "0", // no background timer unless a test asks for one
        // The terms required, as the site will have them once the owner approves the texts (tests/terms.test.ts tries it off too).
        LEGAL: JSON.stringify({ required: true }),
        ...env,
      }),
      ...configured,
    };
    // Nor the memory-change sweep's own timer, unless the file's MEMORY names `changesSweepMs`.
    const asked = (env?.MEMORY ?? "").includes("changesSweepMs") || configured?.memory?.changesSweepMs !== undefined;
    const swept = asked ? loaded : { ...loaded, memory: { ...loaded.memory, changesSweepMs: 0 } };
    // Nor does the system retry a failed reply by itself (src/agents/runs.ts `scheduleAutoRetry`), unless the file's env
    // names AGENTS or its config `agents`: a test that scripts a failure sees the failure.
    const quiet = env?.AGENTS !== undefined || configured?.agents !== undefined ? swept : { ...swept, agents: { autoRetryDelaysMs: [] } };
    // The requests the tests hold word for word are the arrangement without prompt caching, unless the file's REPLY names
    // `promptCache`: the arrangement with it, the shipped one, has files of its own (tests/prompt-cache*.test.ts).
    const plain = (env?.REPLY ?? "").includes("promptCache") ? quiet : { ...quiet, reply: { ...quiet.reply, promptCache: "off" as const } };
    // Nor is `send_file` offered with its Office kinds unless the file's env names SITE_MODEL_OFFICE: the tool lists the tests hold are
    // the ones without them, and the Office kinds have files of their own (tests/send-table.test.ts, tests/send-document.test.ts).
    const config = env?.SITE_MODEL_OFFICE !== undefined ? plain : { ...plain, siteModelOffice: "off" as const };
    database = createDb(config.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs });
    // External Agents' rows a run that was cut short left behind (afterAll, below, clears a finished file's): the app must not be built
    // wired by them (wire.ts reads at build whether any exists). One cheap look; nothing to do on a schema below 103.
    if (await externalRowsExist(database).catch(() => false)) await truncateAll(database, true);
    const its = smallRole ? { ...config, databaseUrl: smallUrl(config.databaseUrl) } : config;
    appDatabase = smallRole ? createDb(its.databaseUrl, { statementTimeoutMs: config.dbStatementTimeoutMs, acquireTimeoutMs: config.dbAcquireTimeoutMs }) : database;
    instance = await buildApp({ config: its, db: appDatabase, ...overrides }, options);
    await instance.ready();
  });

  beforeEach(async () => {
    // Before the truncate, what the previous test left running is over, and nothing starts meanwhile (`betweenTests`).
    await betweenTests(current(instance), current(database), agentWorker !== false);
  });

  afterAll(async () => {
    await instance?.close();
    if (appDatabase !== database) await appDatabase?.close();
    // The database is emptied BEFORE each test, so a file's last test leaves its rows to the next file. An errand to a person, a tagged
    // message or a held supplement makes 086's and 087's Down refuse — a migration test that rolls back in its beforeAll would be refused
    // by rows that are none of its business (seen in the cloud's shards, 2026-12-06). A file that leaves such rows empties the errands
    // (and what hangs on them) as it goes. One cheap look for every file; a schema below 086 has no such column: nothing to do.
    if (database) {
      const left = await database
        .query("select exists (select 1 from errands where target_id = target_owner_id) or exists (select 1 from messages where errand_reply_of is not null) as found")
        .then((r) => r.rows[0]?.found === true, () => false); // (a schema below 086 has no such column: nothing to do)
      // So do audit rows the back office wrote: 092's Down refuses while one exists (a schema below 092 has no such table: nothing to do).
      const audited = await database.query("select exists (select 1 from admin_audit) as found").then((r) => r.rows[0]?.found === true, () => false);
      // By the harness's own clean-up (children first): `truncate errands cascade` is refused by the obligations' guard, and a first
      // version of this swallowed that refusal and cleaned nothing (2026-12-07).
      // So do external Agents' rows: the next file's app would be built WIRED by them (src/agents/external/wire.ts reads, at build,
      // whether any exists) — a file that made none of them must not get the seam, the hub and their routes from a neighbour's last test.
      const external = await externalRowsExist(database).catch(() => false);
      // So do the back office's settings (站点模型) and what 模型与功能 and 供应商 wrote (site_versions, site_connections, migration 155):
      // the next file's app reads them when it is built, before its first clean-up (a schema below 124 or 155 has no such table: nothing
      // to do for it).
      const settings = await database.query("select exists (select 1 from site_settings) as found").then((r) => r.rows[0]?.found === true, () => false);
      const site = await database.query("select exists (select 1 from site_versions) or exists (select 1 from site_connections) as found").then((r) => r.rows[0]?.found === true, () => false);
      if (left || audited || external || settings || site) await truncateAll(database, true);
    }
    await database?.close();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  return { app: forward(() => current(instance)), db: forward(() => current(database)), clock };
}
