import { loadConfig, type Config } from "../src/config.ts";

/**
 * Errands lane B: what every `errands-b-*` test file hands `useApp` so that nothing it asserts depends on the machine's own environment
 * file (block 3). The harness loads its configuration from `process.env`, into which `tests/helpers/env.ts` reads `app/service/.env`:
 * whatever that file enables (the web search and its key, a free allowance, the switches, the limits) would otherwise reach a test.
 * `hermetic(env, over)` is that same configuration loaded from `env` ALONE (the harness's fixed values, then the file's own `env`) and
 * passed whole as the harness's `config` override — every group at its default unless the file's `env` or `over` says otherwise. Only
 * where the process keeps its files and its database (`databaseUrl`, `blobDir`, `webDist`, `adminDist`, `port`, `host`, `s3`, the mail settings) is
 * left to the harness. The harness's own two test rules are kept: no automatic retry, no memory-change sweep timer.
 * `over` merges into the groups it names (`{ social: { enabled: true } }` is the social group with its switch on).
 */
export function hermetic(env: Readonly<Record<string, string>>, over: { [K in keyof Config]?: Partial<Config[K]> } = {}): { env: Record<string, string>; config: Partial<Config> } {
  const base = loadConfig({
    // The harness's own fixed values (tests/helpers/harness.ts `useApp`); the database URL is the harness's, never this one.
    DATABASE_URL: "postgres://hermetic.invalid/unused",
    AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
    PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
    APP_ORIGIN: "http://localhost:5173",
    RATE_LIMIT_SCALE: "1000",
    SWEEP_INTERVAL_MINUTES: "0",
    LEGAL: JSON.stringify({ required: true }),
    ...env,
  });
  const { databaseUrl: _d, blobDir: _b, webDist: _w, adminDist: _a, port: _p, host: _h, s3: _s, mail: _m, mailMode: _mm, ...rest } = base;
  const config: Record<string, unknown> = {
    ...rest,
    agents: { ...rest.agents, autoRetryDelaysMs: [] },
    memory: { ...rest.memory, changesSweepMs: 0 },
  };
  for (const [key, value] of Object.entries(over)) {
    const was = config[key];
    config[key] = was !== null && typeof was === "object" && !Array.isArray(was) && value !== null && typeof value === "object" ? { ...was, ...value } : value;
  }
  return { env: { ...env }, config: config as Partial<Config> };
}
