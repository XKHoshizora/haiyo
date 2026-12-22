// The browser suite's service (app/web/e2e; e2e/support/system.mjs starts it with tsx): src/server.ts with two
// differences, both for the suite's local stubs. Its site models come from E2E_SITE_MODELS and its judgement model from
// E2E_JUDGE, and point at the stubs (http on 127.0.0.1, which SITE_MODELS and JUDGE refuse), and the app is built with
// `allowInsecureLocal`, the build option no configuration can set, without which the service calls no loopback address
// (neither a model nor the judgement model). It is test code only: the production
// build compiles src/ alone (tsconfig.build.json), and it refuses to start unless NODE_ENV is `test` and its database
// is one whose name ends in `_e2e` (tests/e2e-entry.test.ts).
import type { AgentPortDeps } from "../../src/agents/port/types.ts";
import { buildApp } from "../../src/app.ts";
import { loadConfig, type Config } from "../../src/config.ts";
import { catalogue, replaceCatalogue } from "../../src/providers/catalogue.ts";
import { normaliseBaseUrl } from "../../src/providers/guard.ts";

type Env = Record<string, string | undefined>;

/** Why this environment may not run the e2e service, or null when it may. */
function refusal(env: Env): string | null {
  if (env.NODE_ENV !== "test") return "the e2e service starts only with NODE_ENV=test";
  let database = "";
  try {
    database = decodeURIComponent(new URL(env.DATABASE_URL ?? "").pathname.replace(/^\/+/, ""));
  } catch {
    // (not a URL: no database name)
  }
  if (!database.endsWith("_e2e")) return "the e2e service starts only on a database whose name ends in _e2e";
  return null;
}

/** What a site model's address is while `loadConfig` checks everything else of it. */
const CHECKED_ELSEWHERE = "https://e2e-site-model.invalid/v1";
/** What a judgement channel's address is while `loadConfig` checks everything else of `JUDGE`. */
const JUDGE_CHECKED_ELSEWHERE = "https://e2e-judge.invalid/v1/judge";

/** `address` (an http(s) URL) normalised as the service stores one, when it is on 127.0.0.1; else null. */
function localAddress(address: unknown): string | null {
  const url = typeof address === "string" ? normaliseBaseUrl(address, true) : null;
  return url !== null && new URL(url).hostname === "127.0.0.1" ? url : null;
}

/**
 * The configuration from `env`, then the site models of E2E_SITE_MODELS (a JSON array of SITE_MODELS entries) and the
 * judgement model of E2E_JUDGE (a JUDGE object; when set it replaces JUDGE). They are checked by `loadConfig`'s own rules
 * except for their addresses, which must instead be http(s) URLs on 127.0.0.1.
 */
function e2eConfig(env: Env): Config {
  let models: unknown;
  try {
    models = JSON.parse(env.E2E_SITE_MODELS ?? "[]");
  } catch {
    throw new Error("E2E_SITE_MODELS must be valid JSON");
  }
  if (!Array.isArray(models)) throw new Error("E2E_SITE_MODELS must be a JSON array");
  const addresses = models.map((m: { baseUrl?: unknown }, i) => {
    const url = localAddress(m?.baseUrl);
    if (url === null) throw new Error(`E2E_SITE_MODELS: entry ${i} needs a baseUrl on 127.0.0.1`);
    return url;
  });
  let judge: { channels?: unknown } | null = null;
  if (env.E2E_JUDGE) {
    try {
      judge = JSON.parse(env.E2E_JUDGE) as { channels?: unknown };
    } catch {
      throw new Error("E2E_JUDGE must be valid JSON");
    }
    if (typeof judge !== "object" || judge === null || !Array.isArray(judge.channels)) throw new Error("E2E_JUDGE must be a JUDGE object with channels");
  }
  const channels: unknown[] = judge === null ? [] : (judge.channels as unknown[]);
  const judgeAddresses = channels.map((c, i) => {
    const url = localAddress((c as { url?: unknown } | null)?.url);
    if (url === null) throw new Error(`E2E_JUDGE: channel ${i} needs a url on 127.0.0.1`);
    return url;
  });
  const config = loadConfig({
    ...env,
    SITE_MODELS: JSON.stringify(models.map((m: object) => ({ ...m, baseUrl: CHECKED_ELSEWHERE }))),
    ...(judge === null ? {} : { JUDGE: JSON.stringify({ ...judge, channels: channels.map((c) => ({ ...(c as object), url: JUDGE_CHECKED_ELSEWHERE })) }) }),
  });
  config.siteModels = config.siteModels.map((m, i) => ({ ...m, baseUrl: addresses[i]! }));
  if (config.judge !== null && judge !== null) config.judge = { ...config.judge, channels: config.judge.channels.map((c, i) => ({ ...c, url: judgeAddresses[i]! })) };
  return config;
}

const why = refusal(process.env);
if (why !== null) {
  console.error(why);
  process.exit(1);
}

const config = e2eConfig(process.env);
// The browser suite moves a timer's moment to now and waits for it (app/web/e2e/agents-timers.spec.mjs): its worker looks every second
// unless the run says otherwise.
if (!process.env.AGENT_TIMERS_POLL_MS) config.agentTimersPollMs = 1000;
// E2E_CATALOGUE_COSTS (a JSON object, model id → {input, output} in dollars per million tokens): the official prices the catalogue gives
// those models here, as the hourly refresh brings them in production (providers/catalog-reduction.ts keeps `cost`) — the local walk of
// the back office's 供应商 (scripts/dev/live/admin-look.mjs) offers models at a price only with one.
if (process.env.E2E_CATALOGUE_COSTS) {
  const costs = JSON.parse(process.env.E2E_CATALOGUE_COSTS) as Record<string, { input: number; output: number }>;
  const models = catalogue().models.map((m) => (Object.hasOwn(costs, m.id) ? { ...m, cost: costs[m.id] } : m));
  replaceCatalogue(models, catalogue().providers);
}
// (NODE_ENV=test silences the app's own log; the suite keeps it, as src/server.ts would write it.)
const app = await buildApp({ config }, { allowInsecureLocal: true, logStream: process.stdout });
// E2E_EXTERNAL_MAY_ASK=1: an external Agent's own reply is offered `ask_agent` on THIS service (the port's `externalMayAsk`, "tests lift it") —
// for the live check that decides whether the source's gate opens (scripts/dev/live/ext-errands-local.mjs, E-ERR I1–I4). The constant
// `EXTERNAL_MAY_ASK` and the site stay as they are: nothing in src/ reads this variable.
if (process.env.E2E_EXTERNAL_MAY_ASK === "1") (app.agentPort as unknown as { deps: AgentPortDeps }).deps.externalMayAsk = true;

const shutdown = async (): Promise<void> => {
  await app.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: config.port, host: config.host });
