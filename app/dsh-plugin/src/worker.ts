import { mkdirSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { WorkerApp } from "./app.ts";
import { isRecord, routeOf, siteOf, type ModelReply, type ModelRequest, type Route, type ToMain } from "./protocol.ts";

/**
 * THE WORKER THREAD'S ENTRY (docs/design/2026-12-11-dsh-desktop-plugin.md §5): the protocol client, the key store and the tool calls run
 * here, apart from the owner's app. A fault here ends this thread only — the main thread starts it again with a back-off. The model is
 * asked through the main thread (`op: "llm"`), which owns DSH's model service; the page's calls come in as `op: "page"`.
 */

const port = parentPort;
const config = isRecord(workerData) ? workerData : {};
const site = siteOf(config.site);
const dataDir = typeof config.dataDir === "string" && config.dataDir !== "" ? config.dataDir : null;

/** How long the main thread is given to name its default route. */
const DEFAULT_ROUTE_MS = 5_000;

if (port !== null && site !== null && dataDir !== null) {
  const send = (m: ToMain): void => {
    try {
      port.postMessage(m);
    } catch {
      // the main thread is going away
    }
  };
  const log = (level: "info" | "warn", text: string): void => send({ op: "log", level, text });

  let seq = 0;
  const models = new Map<number, (reply: ModelReply) => void>();
  const routes = new Map<number, (route: Route | null) => void>();

  /** One model attempt through the main thread; an abort answers at once (a late reply is dropped). */
  const model = (options: ModelRequest, signal: AbortSignal): Promise<ModelReply> =>
    new Promise((resolve) => {
      const id = ++seq;
      const settle = (reply: ModelReply): void => {
        if (!models.delete(id)) return;
        signal.removeEventListener("abort", onAbort);
        resolve(reply);
      };
      const onAbort = (): void => {
        send({ op: "abort", id });
        settle({ finish: "aborted", failure: { code: "ABORTED" }, blocks: [] });
      };
      models.set(id, settle);
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      send({ op: "llm", id, options });
    });

  const defaultRoute = (): Promise<Route | null> =>
    new Promise((resolve) => {
      const id = ++seq;
      const timer = setTimeout(() => routes.get(id)?.(null), DEFAULT_ROUTE_MS);
      routes.set(id, (route) => {
        routes.delete(id);
        clearTimeout(timer);
        resolve(route);
      });
      send({ op: "default-route", id });
    });

  try {
    mkdirSync(dataDir, { recursive: true });
  } catch {
    // the key store says so when it cannot keep a key
  }
  const app = new WorkerApp({ config: { site, dataDir }, model, defaultRoute, log, deskWake: (agentId) => send({ op: "desk-wake", agentId }) });

  port.on("message", (m: unknown) => {
    if (!isRecord(m) || typeof m.id !== "number") return;
    if (m.op === "llm-result") {
      const reply: ModelReply = {
        finish: typeof m.finish === "string" ? m.finish : null,
        blocks: Array.isArray(m.blocks) ? m.blocks : [],
        ...(isRecord(m.failure) && typeof m.failure.code === "string" ? { failure: { code: m.failure.code } } : {}),
        ...(m.replayState === undefined ? {} : { replayState: m.replayState }),
      };
      models.get(m.id)?.(reply);
    } else if (m.op === "default-route-result") {
      routes.get(m.id)?.(routeOf(m.route));
    } else if (m.op === "page" && typeof m.name === "string") {
      const id = m.id;
      void app.page(m.name, m.payload).then((result) => send({ op: "reply", id, result }));
    } else if (m.op === "desk" && typeof m.name === "string") {
      // (The desk session) the main thread's two signed requests: who the Agent is, and a finished turn.
      const id = m.id;
      void app.desk(m.name, m.payload).then((result) => send({ op: "reply", id, result }));
    }
  });

  app.start();
  log("info", "worker started");
}
