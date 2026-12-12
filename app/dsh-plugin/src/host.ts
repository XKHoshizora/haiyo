import { Worker } from "node:worker_threads";
import { Desk } from "./desk.ts";
import { defaultRouteOf, listRoutes, providersOf, streamOnce, type LlmService } from "./llm.ts";
import { isRecord, PAGE_NAMES, pageFail, pageOk, routeOf, siteOf, type DeskName, type ModelReply, type ModelRequest, type PageName, type PageResult, type WorkerConfig } from "./protocol.ts";
import { realClock, Supervisor, type Clock, type WorkerLike } from "./supervisor.ts";

/**
 * THE HOST HALF (docs/design/2026-12-11-dsh-desktop-plugin.md §5), on the DSH Host's main thread, inside the owner's app. Its whole job:
 *  (a) keep the plugin's worker thread running (`Supervisor`): started at load, started again after a fault, stopped on dispose;
 *  (b) run the worker's model requests — ONE `llm.stream` attempt each (`streamOnce`), aborted on the worker's word;
 *  (c) list the owner's routes for the page (`llm.listProviders()`, `listModels(provider)`, the app's current default);
 *  (d) serve the page's calls at `/api/haiyo/<name>` (DSH's connection applies its browser checks before any of them runs) — each handed
 *      to the worker, answered within a bound;
 *  (e) the desk session (src/desk.ts, docs/design/2026-12-12-dsh-native-session.md): DSH's sessions are reached from this thread, so the
 *      start, the prompt section, the recorder and the waiting list are here — the key and the signing stay in the worker, asked as the
 *      page's calls are (`op: "desk"`).
 * EVERY listener, timer, promise and handler here is caught: one uncaught fault in a plugin's callback ends the owner's whole app. Logs
 * carry types, ids, counts and codes only — never a message, an answer, a key, a token or a code.
 */

export const name = "haiyo-dsh";
/** Nothing required: the services used are looked up when used (as the measured probe did), so a missing one costs only its use. */
export const inject: string[] = [];

/** The site this plugin pairs with unless its row names another. */
export const DEFAULT_SITE = "https://haiyo.org";
/** How long a page call waits for the worker (a pairing's claim included). */
export const PAGE_MS = 20_000;

/** The parts of DSH's plugin context used here. */
export interface HostContext {
  get(name: string): unknown;
  effect(fn: () => () => void, label?: string): unknown;
  inject(names: string[], fn: (child: HostContext & Record<string, unknown>) => unknown): unknown;
  /** An event of the app (`agent/created`, `session/event`); the listener goes with the plugin. */
  on?(name: string, listener: (...args: any[]) => unknown, options?: Record<string, unknown>): unknown;
  logger?: { info?(m: string): void; warn?(m: string): void };
}

export interface HostDeps {
  spawn(config: WorkerConfig): WorkerLike;
  clock?: Clock;
  pageMs?: number;
  supervision?: { firstMs: number; maxMs: number; stableMs: number };
  /** The desk's waiting list's back-off (the tests shorten it). */
  sending?: { firstMs: number; maxMs: number };
  now?: () => Date;
}

/**
 * The real worker: `worker.mjs` beside this file, given the data folder and the site. No option of the Host's own command line is
 * passed on (`execArgv: []`): the worker is plain bundled JavaScript and needs none of the Host's loaders or flags.
 */
const realSpawn = (config: WorkerConfig): WorkerLike =>
  new Worker(new URL("./worker.mjs", import.meta.url), { workerData: config, execArgv: [], name: "haiyo-dsh" }) as unknown as WorkerLike;

/** Plugin entry. Never throws. */
export function apply(ctx: HostContext, config?: unknown): void {
  try {
    createHost(ctx, config, { spawn: realSpawn });
  } catch {
    say(ctx, "warn", "not started");
  }
}

function say(ctx: HostContext, level: "info" | "warn", text: string): void {
  try {
    ctx.logger?.[level]?.(`haiyo-dsh: ${text}`);
  } catch {
    // nothing else to do
  }
}

/** The Host half with its worker and clock given (the tests give stand-ins). Returns what the tests look at; null when inactive. */
export function createHost(ctx: HostContext, config: unknown, deps: HostDeps): { supervisor: Supervisor; desk: Desk } | null {
  const log = (level: "info" | "warn", text: string): void => say(ctx, level, text);
  let dataDir: string | undefined;
  try {
    const home = ctx.get("dshHomePath");
    dataDir = typeof home === "function" ? (home as (sub: string) => unknown)("haiyo") as string : undefined;
  } catch {
    dataDir = undefined;
  }
  if (typeof dataDir !== "string" || dataDir === "") {
    log("warn", "no DSH home path; inactive");
    return null;
  }
  const raw = isRecord(config) && config.site !== undefined ? config.site : DEFAULT_SITE;
  const site = siteOf(raw);
  if (site === null) {
    log("warn", "the configured site is not an https origin; inactive");
    return null;
  }
  const workerConfig: WorkerConfig = { dataDir, site };
  const clock = deps.clock ?? realClock;
  const pageMs = deps.pageMs ?? PAGE_MS;

  /** The current worker's model calls (by its ids), and the page calls waiting on it (by ours). */
  const calls = new Map<number, AbortController>();
  const waiting = new Map<number, (r: PageResult) => void>();
  let pageSeq = 0;

  const llm = (): LlmService | undefined => {
    try {
      const s = ctx.get("llm");
      return (typeof s === "object" || typeof s === "function") && s !== null && typeof (s as LlmService).stream === "function" ? (s as LlmService) : undefined;
    } catch {
      return undefined;
    }
  };
  const defaultRoute = () => {
    try {
      return defaultRouteOf(ctx.get("agentDefaultModel"));
    } catch {
      return null;
    }
  };

  const supervisor = new Supervisor({
    spawn: () => deps.spawn(workerConfig),
    onMessage: (m) => onWorker(m),
    onDown: () => {
      for (const c of calls.values()) c.abort();
      calls.clear();
      for (const answer of waiting.values()) answer(pageFail("haiyo/restarting"));
      waiting.clear();
    },
    log,
    clock,
    ...(deps.supervision === undefined ? {} : { times: deps.supervision }),
  });

  /** One message of the current worker. */
  function onWorker(m: unknown): void {
    if (!isRecord(m) || typeof m.op !== "string") return;
    const id = typeof m.id === "number" ? m.id : null;
    switch (m.op) {
      case "desk-wake":
        return desk.remote.wake(typeof m.agentId === "string" ? m.agentId : undefined);
      case "llm":
        if (id !== null && isRecord(m.options)) runModel(id, m.options as unknown as ModelRequest);
        return;
      case "abort":
        if (id !== null) calls.get(id)?.abort();
        return;
      case "default-route":
        if (id !== null) supervisor.post({ op: "default-route-result", id, route: defaultRoute() });
        return;
      case "reply":
        if (id !== null && isRecord(m.result)) waiting.get(id)?.(m.result as PageResult);
        return;
      case "log":
        if ((m.level === "info" || m.level === "warn") && typeof m.text === "string") log(m.level, m.text.slice(0, 200));
        return;
      default:
        return;
    }
  }

  /** The worker's model request `id`: one attempt, its end posted back to the same worker (never to a later one). */
  function runModel(id: number, request: ModelRequest): void {
    const generation = supervisor.generation;
    const abort = new AbortController();
    calls.get(id)?.abort();
    calls.set(id, abort);
    const service = llm();
    const attempt: Promise<ModelReply> =
      service === undefined
        ? Promise.resolve({ finish: "error", failure: { code: "NO_LLM" }, blocks: [] })
        : Promise.resolve().then(() => streamOnce(service, request, abort.signal));
    attempt
      .catch((): ModelReply => ({ finish: "error", failure: { code: "STREAM_FAILED" }, blocks: [] }))
      .then((reply) => {
        if (calls.get(id) === abort) calls.delete(id);
        if (supervisor.generation !== generation) return;
        if (!supervisor.post({ op: "llm-result", id, ...reply })) {
          // (An answer that cannot be handed over as it is — the worker is told it failed.)
          supervisor.post({ op: "llm-result", id, finish: "error", failure: { code: "NOT_SENT" }, blocks: [] });
        }
      })
      .catch(() => {});
  }

  /** A page call (or one of the desk's requests) handed to the worker, answered within `pageMs`. */
  function askWorker(name: PageName | DeskName, payload: unknown, op: "page" | "desk" = "page"): Promise<PageResult> {
    return new Promise((resolve) => {
      const id = ++pageSeq;
      const timer = clock.setTimeout(() => answer(pageFail("haiyo/timeout")), pageMs);
      const answer = (r: PageResult): void => {
        if (!waiting.delete(id)) return;
        clock.clearTimeout(timer);
        resolve(r);
      };
      waiting.set(id, answer);
      if (!supervisor.post({ op, id, name, payload })) answer(pageFail("haiyo/restarting"));
    });
  }

  const desk = new Desk({
    get: (n) => ctx.get(n),
    ask: (name, payload) => askWorker(name, payload, "desk"),
    dataDir,
    clock,
    log,
    ...(deps.sending === undefined ? {} : { times: deps.sending }),
    ...(deps.now === undefined ? {} : { now: deps.now }),
  });

  /** One page call, answered on the main thread (routes, the desk) or by the worker. Never rejects. */
  async function answerPage(name: PageName, payload: unknown): Promise<PageResult> {
    try {
      if (name === "routes") return pageOk(await listRoutes(llm(), defaultRoute()));
      if (name === "desk-start") return pageOk(await desk.start(payload));
      if (name === "desk-switch") return pageOk({ ok: await desk.remote.toggle(payload) });
      if (name === "desk-status") {
        const status = desk.status();
        return pageOk({ ...status, remote: desk.remote.status(), writeFailed: status.writeFailed || desk.remote.writeFailed });
      }
      if (name === "set-route") {
        const route = routeOf(payload);
        // Only a provider DSH has registered (its catalogue is advisory: any model name of it is passed on).
        if (route === null || !providersOf(llm()).some((p) => p.id === route.provider)) return pageFail("haiyo/bad-route");
        return await askWorker(name, route);
      }
      return await askWorker(name, payload);
    } catch {
      return pageFail("haiyo/internal");
    }
  }

  ctx.effect(() => {
    try {
      supervisor.start();
    } catch {
      log("warn", "worker not started");
    }
    return () => {
      try {
        supervisor.stop();
      } catch {
        // nothing else to do
      }
    };
  }, "haiyo-dsh.worker");

  // The desk session: the app's two events (each listener never throws), then the sections of sessions already live and what waited.
  listen(ctx, "agent/created", (payload: unknown) => desk.onAgentCreated(payload), log);
  listen(ctx, "session/event", (session: unknown, ev: unknown) => desk.onSessionEvent(session, ev), log, { global: true });
  ctx.effect(() => {
    desk.load();
    return () => desk.dispose();
  }, "haiyo-dsh.desk");

  try {
    ctx.inject(["connection"], (child) => {
      try {
        registerPage(child, answerPage, log);
      } catch {
        log("warn", "page calls not registered");
      }
    });
  } catch {
    log("warn", "page calls not registered");
  }
  return { supervisor, desk };
}

/**
 * `ctx.on(name, listener, options)`, its listener caught; with `options` refused (another version of the app), once more without them —
 * `session/event` is then heard for what the plugin's own context hears, which the recorder only ever narrows further.
 */
function listen(ctx: HostContext, name: string, listener: (...args: any[]) => void, log: (level: "info" | "warn", text: string) => void, options?: Record<string, unknown>): void {
  const caught = (...args: unknown[]): void => {
    try {
      listener(...args);
    } catch {
      // this event only
    }
  };
  if (typeof ctx.on !== "function") return log("warn", `no events; ${name} not heard`);
  try {
    ctx.on(name, caught, options);
    return;
  } catch {
    if (options === undefined) return log("warn", `${name} not heard`);
  }
  try {
    ctx.on(name, caught);
  } catch {
    log("warn", `${name} not heard`);
  }
}

/** DSH's connection: exact routes under its `/api`, its browser checks applied before the handler runs. */
interface FetchRegistry {
  register(route: { path: string; methods: string[]; requestBody: "buffered"; fetch: (request: Request) => Promise<Response> }): unknown;
}

/** Registers `/api/haiyo/<name>` for every page call (an envelope `{type: "client-request", rpcId, method, payload}` in, its result out). */
export function registerPage(child: Record<string, unknown>, answer: (name: PageName, payload: unknown) => Promise<PageResult>, log: (level: "info" | "warn", text: string) => void): void {
  const registry = (child.connection as { fetch?: FetchRegistry } | null | undefined)?.fetch;
  if (typeof registry?.register !== "function") return log("warn", "no connection service; the page has no calls");
  const stops: unknown[] = [];
  for (const name of PAGE_NAMES) {
    try {
      const stop: unknown = registry.register({ path: `/api/haiyo/${name}`, methods: ["POST"], requestBody: "buffered", fetch: (request) => pageCall(name, request, answer) });
      // A promise of a disposer that rejects is caught here, at once (an unhandled rejection in the Host ends the app).
      if (stop !== null && typeof stop === "object" && typeof (stop as { then?: unknown }).then === "function") (stop as Promise<unknown>).then(undefined, () => log("warn", `page call ${name} not registered`));
      stops.push(stop);
    } catch {
      log("warn", `page call ${name} not registered`);
    }
  }
  // The registry drops its routes with the plugin's fiber; what it handed back — a disposer, or a promise of one — is called too, as the
  // QQ plugin does (each disposer harmless twice).
  const dispose = (): void => {
    for (const stop of stops) {
      Promise.resolve(stop)
        .then((d) => (typeof d === "function" ? d() : undefined))
        .catch(() => {});
    }
  };
  try {
    const effect = child.effect;
    if (typeof effect === "function") effect.call(child, () => dispose, "haiyo-dsh.page");
  } catch {
    // left to the fiber
  }
}

const respond = (rpcId: string, result: PageResult): Response =>
  new Response(JSON.stringify({ type: "server-response", rpcId, result }), { status: 200, headers: { "content-type": "application/json" } });

/** One page call over DSH's connection. Never rejects. */
export async function pageCall(name: PageName, request: Request, answer: (name: PageName, payload: unknown) => Promise<PageResult>): Promise<Response> {
  let rpcId = "invalid-request";
  try {
    if (request.method !== "POST") return new Response("method not allowed", { status: 405 });
    const message: unknown = await request.json();
    if (!isRecord(message) || message.type !== "client-request" || typeof message.rpcId !== "string" || message.method !== `haiyo/${name}`) {
      return respond(isRecord(message) && typeof message.rpcId === "string" ? message.rpcId : rpcId, pageFail("haiyo/bad-request"));
    }
    rpcId = message.rpcId;
    return respond(rpcId, await answer(name, message.payload));
  } catch {
    try {
      return respond(rpcId, pageFail("haiyo/internal"));
    } catch {
      return new Response(null, { status: 500 });
    }
  }
}
