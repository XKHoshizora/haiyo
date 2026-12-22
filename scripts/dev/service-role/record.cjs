// Development tool, half one of the smaller database role's proof (docs/design/2026-12-23-smaller-db-role.md): writes down which
// statements the SERVICE's own code sends while the ordinary integration files run. Loaded before anything else in every process of a
// run, so no test and no source file changes for it:
//   HAIYO_SQL_RECORD=<folder> NODE_OPTIONS="--require <this file, forward slashes>" node ../../scripts/dev/shard-tests.mjs -n 2 --tag <t> <files>
// Without HAIYO_SQL_RECORD it does nothing at all.
//
// With TEST_SMALL_ROLE=rehearse too, the app has connections of its own (tests/helpers/small-role.ts): what a TEST sends on those is kept as
// well, marked, for the workflow's job would run it on the small account.
//
// Kept: the statement's text as the code wrote it (values are always `$n`, and never written down), where it was sent from, and whether
// it went out on the operators' connections (their search_path differs). Each different one once per process, in <folder>/<pid>.jsonl.
// A statement a test sends itself is left out: the first frame of ours on the stack decides (tests/ or src/). One with no frame of ours
// (Better Auth's own, sent after an await that lost the stack) is kept and marked, so that nothing of the service's is missed silently.
"use strict";
const folder = process.env.HAIYO_SQL_RECORD;
if (folder) {
  const fs = require("node:fs");
  const path = require("node:path");
  const { createRequire } = require("node:module");
  const service = path.resolve(__dirname, "../../../app/service");
  let pg = null;
  try {
    pg = createRequire(path.join(service, "package.json"))("pg");
  } catch {
    // A process of the run that is not the service's (npm itself): nothing to record.
  }
  if (pg) {
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, `${process.pid}.jsonl`);
    const seen = new Set();
    Error.stackTraceLimit = Math.max(Error.stackTraceLimit ?? 10, 60);

    /** The test file this process runs: the first seen on a stack (each file has a process of its own). */
    let by = null;

    /**
     * `src/…:line` of the service's code that sent this, "test" for a test's own, "migrations" for the migration runner's (some files take
     * migrations back and forth) and for the grants `migrate` gives after them (db-role.ts): both the larger account's work. Null when no
     * frame is ours.
     */
    const sentFrom = () => {
      const stack = new Error().stack ?? "";
      by ??= /\/app\/service\/(tests\/[^)\s]+?\.test\.ts)/.exec(stack.replaceAll("\\", "/"))?.[1] ?? null;
      if (/[\\/]node-pg-migrate[\\/]|\b(?:grantSmallRole|makeSmallRole)\b/.test(stack)) return "migrations";
      for (const line of stack.split("\n").slice(1)) {
        const text = line.replaceAll("\\", "/");
        if (text.includes("/node_modules/") || text.includes("/scripts/dev/service-role/")) continue;
        const at = /\/app\/service\/(src|tests)\/([^)\s]+?):(\d+)(?::\d+)?\)?$/.exec(text);
        if (!at) continue;
        if (at[1] === "tests") return "test";
        // The pool's own wrapper (`tx`, `query`) is on every stack: whoever called it is the one meant.
        if (at[2].split("?")[0] === "db.ts") continue;
        return `src/${at[2].split("?")[0]}:${at[3]}`;
      }
      return null;
    };

    const keep = (config, options, application) => {
      // Only a test worker, or a command a test started: never the runner or vitest's own set-up, whose databases and migrations are the
      // larger role's work.
      if (!process.env.VITEST_POOL_ID) return;
      const text = typeof config === "string" ? config : config?.text;
      if (typeof text !== "string") return;
      let from = sentFrom();
      if (from === "test") {
        if (application !== "haiyo_small_role") return;
        from = `a test, on the app's connections (${by ?? "unknown"})`;
      }
      const operators = /search_path=operator_auth/.test(options ?? "");
      const key = `${operators}\0${from}\0${text}`;
      if (seen.has(key)) return;
      seen.add(key);
      fs.appendFileSync(file, `${JSON.stringify({ from, operators, text, by })}\n`);
    };

    // A pool's `query` hands the statement to a client later, with the caller's stack gone: it is read here, and the client's own
    // `query` — which every transaction uses — passes over what a pool sent (`viaPool`).
    let viaPool = 0;
    const poolQuery = pg.Pool.prototype.query;
    pg.Pool.prototype.query = function (text, ...rest) {
      keep(text, this.options?.options, /[?&]application_name=([^&]*)/.exec(this.options?.connectionString ?? "")?.[1]);
      const connect = this.connect;
      // The pool calls `this.connect(callback)` once for this statement; the client it is given is marked for the one call that follows.
      const once = Object.create(this, {
        connect: {
          value: (cb) =>
            connect.call(this, (err, client, release) => {
              viaPool++;
              try {
                cb(err, client, release);
              } finally {
                viaPool--;
              }
            }),
        },
      });
      return poolQuery.call(once, text, ...rest);
    };
    const clientQuery = pg.Client.prototype.query;
    pg.Client.prototype.query = function (config, ...rest) {
      if (viaPool === 0) keep(config, this.connectionParameters?.options, this.connectionParameters?.application_name);
      return clientQuery.call(this, config, ...rest);
    };
  }
}
