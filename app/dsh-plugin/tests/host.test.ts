// The Host half (src/host.ts, src/supervisor.ts) with a stand-in worker, clock, model service and connection: the worker kept running
// with a back-off, the model calls run and answered, the page's calls carried — and nothing thrown or rejected out of any handler.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { createHost, type HostContext } from "../src/host.ts";
import type { PageResult, WorkerConfig } from "../src/protocol.ts";
import { Supervisor } from "../src/supervisor.ts";
import { FakeClock, removeDir, tempDir } from "./helpers.ts";

class FakeWorker extends EventEmitter {
  posted: Array<Record<string, any>> = [];
  terminated = false;
  throwOnPost = false;
  postMessage(m: unknown): void {
    if (this.throwOnPost) throw new Error("cannot clone");
    this.posted.push(structuredClone(m) as Record<string, any>);
  }
  terminate(): Promise<number> {
    this.terminated = true;
    return Promise.resolve(1);
  }
  unref(): void {}
  /** A fault: `error`, then `exit`, as Node's worker does. */
  fault(): void {
    this.emit("error", new Error("boom"));
    this.emit("exit", 1);
  }
}

/** Faults that escaped: an uncaught exception or an unhandled rejection anywhere in the test. */
const escaped: unknown[] = [];
const onEscape = (e: unknown): void => void escaped.push(e);
const tick = () => new Promise((r) => setTimeout(r, 15));

describe("the worker's keeper", () => {
  let clock: FakeClock;
  let workers: FakeWorker[];
  let downs: number;
  const keeper = (spawn?: () => FakeWorker) =>
    new Supervisor({
      spawn: spawn ?? (() => (workers.push(new FakeWorker()), workers.at(-1)!)),
      onMessage: () => {
        throw new Error("a handler that throws");
      },
      onDown: () => void downs++,
      log: () => {},
      clock,
    });
  beforeEach(() => {
    clock = new FakeClock();
    workers = [];
    downs = 0;
  });

  test("a worker that faults is started again after 1 s, then 2, 4 … up to 60 s; what waited on it is answered at once", () => {
    const s = keeper();
    s.start();
    assert.equal(workers.length, 1);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      workers.at(-1)!.fault();
      const before: number = workers.length;
      let waited = 0;
      while (workers.length === before) {
        clock.advance(100);
        waited += 100;
      }
      waits.push(waited);
    }
    assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    assert.equal(downs, 9);
    s.stop();
  });

  test("a worker that lived a minute and then ended: the back-off starts over at 1 s", () => {
    const s = keeper();
    s.start();
    workers[0]!.fault();
    clock.advance(1_000);
    workers[1]!.fault();
    clock.advance(2_000);
    assert.equal(workers.length, 3);
    clock.advance(61_000);
    workers[2]!.emit("exit", 0);
    clock.advance(1_000);
    assert.equal(workers.length, 4);
    s.stop();
  });

  test("stop: the worker terminated, never started again — its late exit included", () => {
    const s = keeper();
    s.start();
    s.stop();
    assert.equal(workers[0]!.terminated, true);
    workers[0]!.emit("exit", 1);
    clock.advance(10 * 60_000);
    assert.equal(workers.length, 1);
    assert.equal(s.post({}), false);
  });

  test("a worker that cannot even be made is tried again with the same back-off; a handler that throws stays inside", () => {
    let tries = 0;
    const s = keeper(() => {
      tries += 1;
      if (tries < 3) throw new Error("no worker");
      workers.push(new FakeWorker());
      return workers.at(-1)!;
    });
    s.start();
    clock.advance(1_000);
    clock.advance(2_000);
    assert.equal(workers.length, 1);
    assert.doesNotThrow(() => workers[0]!.emit("message", { op: "x" }));
    workers[0]!.throwOnPost = true;
    assert.equal(s.post({}), false);
    s.stop();
  });
});

describe("the Host half", () => {
  let clock: FakeClock;
  let workers: FakeWorker[];
  let spawned: WorkerConfig[];
  let routes: Map<string, { fetch(r: Request): Promise<Response> }>;
  let disposers: Array<() => void>;
  let services: Record<string, unknown>;
  let logs: string[];
  /** The app's events the Host half listens to, with the options it gave; `refuseOptions`: an app whose `on` takes none. */
  let heard: Map<string, { listener: (...args: unknown[]) => unknown; options: unknown }>;
  let refuseOptions: boolean;

  beforeEach(() => {
    escaped.length = 0;
    process.on("uncaughtException", onEscape);
    process.on("unhandledRejection", onEscape);
    clock = new FakeClock();
    workers = [];
    spawned = [];
    routes = new Map();
    disposers = [];
    logs = [];
    heard = new Map();
    refuseOptions = false;
    services = {
      dshHomePath: (sub: string) => join("C:/dsh-home-for-tests", sub),
      agentDefaultModel: { currentSelection: () => ({ provider: "deepseek-account", model: "deepseek-v4", reasoningEffort: "high" }) },
      llm: {
        listProviders: () => [{ id: "deepseek-account", name: "DeepSeek" }, { id: "gw", name: "Gateway" }, { name: "no id" }],
        listModels: async (p: string) => (p === "gw" ? [{ provider: "gw", id: "m-1", name: "M One" }] : [{ provider: p, id: "deepseek-v4", name: "V4" }]),
        stream: async function* () {
          yield { type: "block-start", index: 0, blockType: "text" };
          yield { type: "text-delta", index: 0, text: "你" };
          yield { type: "text-delta", index: 0, text: "好" };
          yield { type: "block-end", index: 0, block: { type: "text", text: "你好" } };
          yield { type: "usage", usage: { inputTokens: 5, outputTokens: 2, note: "not a number" } };
          yield { type: "finish", reason: { kind: "stop" }, replayState: { response: { id: "r" } } };
        },
      },
    };
  });
  afterEach(async () => {
    for (const d of disposers) d();
    await tick();
    process.off("uncaughtException", onEscape);
    process.off("unhandledRejection", onEscape);
    assert.deepEqual(escaped, [], "nothing escaped");
  });

  const ctx = (): HostContext => {
    const c: HostContext = {
      get: (name) => services[name],
      effect: (fn) => void disposers.push(fn()),
      inject: (_names, fn) => fn({ ...c, connection: { fetch: { register: (r: { path: string; fetch(r: Request): Promise<Response> }) => void routes.set(r.path, r) } } } as never),
      on: (name, listener, options) => {
        if (refuseOptions && options !== undefined) throw new TypeError("no options here");
        heard.set(name, { listener, options });
        return () => {};
      },
      logger: { info: (m) => void logs.push(m), warn: (m) => void logs.push(m) },
    };
    return c;
  };
  const host = (config: unknown = {}) =>
    createHost(ctx(), config, {
      spawn: (cfg) => {
        spawned.push(cfg);
        workers.push(new FakeWorker());
        return workers.at(-1)!;
      },
      clock,
      pageMs: 5_000,
    });
  const page = async (name: string, payload: unknown = {}, method = `haiyo/${name}`): Promise<{ status: number; body: any }> => {
    const res = await routes.get(`/api/haiyo/${name}`)!.fetch(
      new Request("http://dsh.local/api/haiyo/" + name, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "client-request", rpcId: "rpc-1", method, payload }) }),
    );
    return { status: res.status, body: await res.json() };
  };
  /** The worker answers its next page call with `result`. */
  const workerAnswers = async (result: PageResult) => {
    for (let i = 0; i < 100 && !workers.at(-1)!.posted.some((m) => m.op === "page"); i++) await new Promise((r) => setTimeout(r, 2));
    const asked = workers.at(-1)!.posted.find((m) => m.op === "page")!;
    workers.at(-1)!.emit("message", { op: "reply", id: asked.id, result });
    return asked;
  };

  test("inactive without the DSH home, or with a site that is not an https origin: no worker", () => {
    services.dshHomePath = undefined;
    assert.equal(host(), null);
    services.dshHomePath = () => "C:/x";
    assert.equal(host({ site: "http://haiyo.example" }), null);
    assert.equal(host({ site: "https://haiyo.org/path" }), null);
    assert.equal(spawned.length, 0);
  });

  test("the worker is started with the plugin's own folder and the site (haiyo.org unless the row names another); stopped on dispose", () => {
    host();
    assert.deepEqual(spawned, [{ dataDir: join("C:/dsh-home-for-tests", "haiyo"), site: "https://haiyo.org" }]);
    host({ site: "https://test.haiyo.org" });
    assert.equal(spawned[1]!.site, "https://test.haiyo.org");
    for (const d of disposers.splice(0)) d();
    assert.ok(workers.every((w) => w.terminated));
    for (const w of workers) w.emit("exit", 1);
    clock.advance(120_000);
    assert.equal(workers.length, 2);
  });

  test("a model request: ONE stream attempt, assembled, posted back with its replay state; the request frozen and given the signal", async () => {
    let seen: Record<string, any> | null = null;
    const original = (services.llm as any).stream;
    (services.llm as any).stream = (o: Record<string, any>) => ((seen = o), original());
    host();
    const options = { provider: "deepseek-account", model: "deepseek-v4", system: "SYS", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [] };
    workers[0]!.emit("message", { op: "llm", id: 7, options });
    await tick();
    assert.deepEqual(workers[0]!.posted.at(-1), {
      op: "llm-result",
      id: 7,
      finish: "stop",
      blocks: [{ type: "text", text: "你好" }],
      replayState: { response: { id: "r" } },
      usage: { inputTokens: 5, outputTokens: 2 },
    });
    assert.equal(seen!.system, "SYS");
    assert.ok(seen!.signal instanceof AbortSignal);
    assert.ok(Object.isFrozen(seen!.messages) && Object.isFrozen(seen!.messages[0].content[0]));
  });

  test("a stream that throws at once or midway, or no model service: an error finish posted back — nothing thrown", async () => {
    host();
    (services.llm as any).stream = () => {
      throw new Error("sync");
    };
    workers[0]!.emit("message", { op: "llm", id: 1, options: {} });
    (services.llm as any).stream = async function* () {
      yield { type: "text-delta", index: 0, text: "半" };
      throw new Error("midway");
    };
    workers[0]!.emit("message", { op: "llm", id: 2, options: {} });
    services.llm = undefined;
    workers[0]!.emit("message", { op: "llm", id: 3, options: {} });
    await tick();
    const results = workers[0]!.posted.filter((m) => m.op === "llm-result").sort((a, b) => a.id - b.id);
    assert.deepEqual(results.map((r) => [r.id, r.finish, r.failure.code]), [
      [1, "error", "STREAM_FAILED"],
      [2, "error", "STREAM_FAILED"],
      [3, "error", "NO_LLM"],
    ]);
  });

  test("the worker's abort ends its model call: an aborted finish", async () => {
    (services.llm as any).stream = (o: { signal: AbortSignal }) =>
      (async function* () {
        await new Promise((r) => o.signal.addEventListener("abort", r, { once: true }));
        yield { type: "finish", reason: { kind: "aborted", failure: { code: "ABORTED", message: "never logged" } } };
      })();
    host();
    workers[0]!.emit("message", { op: "llm", id: 4, options: {} });
    await tick();
    workers[0]!.emit("message", { op: "abort", id: 4 });
    await tick();
    assert.deepEqual(workers[0]!.posted.at(-1), { op: "llm-result", id: 4, finish: "aborted", failure: { code: "ABORTED" }, blocks: [] });
  });

  test("an answer that cannot be handed to the worker is replaced by a failure; a reply for a worker since restarted is dropped", async () => {
    (services.llm as any).stream = async function* () {
      yield { type: "finish", reason: { kind: "stop" }, replayState: { cannot: () => "be cloned" } };
    };
    host();
    workers[0]!.emit("message", { op: "llm", id: 8, options: {} });
    await tick();
    assert.deepEqual(workers[0]!.posted.at(-1), { op: "llm-result", id: 8, finish: "error", failure: { code: "NOT_SENT" }, blocks: [] });
    for (const d of disposers.splice(0)) d();
    workers.length = 0;

    let release: () => void = () => {};
    (services.llm as any).stream = () =>
      (async function* () {
        await new Promise<void>((r) => (release = r));
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    host();
    workers[0]!.emit("message", { op: "llm", id: 9, options: {} });
    await tick();
    workers[0]!.fault();
    clock.advance(1_000);
    assert.equal(workers.length, 2);
    release();
    await tick();
    assert.equal(workers[1]!.posted.filter((m) => m.op === "llm-result").length, 0);
  });

  test("the app's default route for the worker (its reasoning effort left out)", () => {
    host();
    workers[0]!.emit("message", { op: "default-route", id: 3 });
    assert.deepEqual(workers[0]!.posted.at(-1), { op: "default-route-result", id: 3, route: { provider: "deepseek-account", model: "deepseek-v4" } });
  });

  test("the page's calls: all eleven registered; one is carried to the worker and its answer back in DSH's envelope", async () => {
    host();
    assert.deepEqual([...routes.keys()].sort(), [
      "/api/haiyo/chat-read",
      "/api/haiyo/chat-send",
      "/api/haiyo/desk-start",
      "/api/haiyo/desk-status",
      "/api/haiyo/desk-switch",
      "/api/haiyo/disconnect",
      "/api/haiyo/pair-start",
      "/api/haiyo/pair-status",
      "/api/haiyo/routes",
      "/api/haiyo/set-route",
      "/api/haiyo/status",
    ]);
    const call = page("pair-start", { code: "ABCDEFGH" });
    const asked = await workerAnswers({ ok: true, value: { ok: true, check: "123456" } });
    assert.deepEqual({ name: asked.name, payload: asked.payload }, { name: "pair-start", payload: { code: "ABCDEFGH" } });
    assert.deepEqual(await call, { status: 200, body: { type: "server-response", rpcId: "rpc-1", result: { ok: true, value: { ok: true, check: "123456" } } } });
  });

  test("the owner's own chat: a send is carried to the worker as the page asked it, the site's answer (or refusal) back as it came", async () => {
    host();
    const sent = page("chat-send", { agentId: "a-1", clientTxn: "11111111-1111-4111-8111-111111111111", text: "你好" });
    const asked = await workerAnswers({ ok: true, value: { refused: "limited" } });
    assert.deepEqual({ name: asked.name, payload: asked.payload }, { name: "chat-send", payload: { agentId: "a-1", clientTxn: "11111111-1111-4111-8111-111111111111", text: "你好" } });
    assert.deepEqual((await sent).body.result, { ok: true, value: { refused: "limited" } });
    // Nothing of it reached the app's log.
    assert.ok(logs.every((l) => !l.includes("你好") && !l.includes("a-1")));
  });

  test("the desk: desk-start and desk-status answered on the main thread — the worker asked only as a `desk` request (who the Agent is; a finished turn), never as a page call; the app's two events heard, session/event for every session", async () => {
    const dir = tempDir();
    try {
      services.dshHomePath = (sub: string) => join(dir, sub);
      const agent = { id: "s-1", ctx: { systemPrompt: { section: () => () => {} } } };
      services.sessionController = { create: async () => ({ sessionId: "s-1", agentPreset: "ptc" }) };
      services.agents = { get: (id: string) => (id === "s-1" ? agent : undefined) };
      services.sessions = { get: (id: string) => ({ id }) };
      services.sessionTitle = { rename: () => {} };
      host();
      assert.deepEqual([...heard.keys()].sort(), ["agent/created", "session/event"]);
      assert.deepEqual(heard.get("session/event")!.options, { global: true });
      const started = page("desk-start", { agentId: "a-1" });
      for (let i = 0; i < 100 && !workers[0]!.posted.some((m) => m.op === "desk"); i++) await new Promise((r) => setTimeout(r, 2));
      const self = workers[0]!.posted.find((m) => m.op === "desk")!;
      assert.deepEqual({ name: self.name, payload: self.payload }, { name: "self", payload: { agentId: "a-1" } });
      workers[0]!.emit("message", { op: "reply", id: self.id, result: { ok: true, value: { name: "小海", persona: "", appellation: null, ownerName: "星空", notes: "", connectionId: "c-1", generation: 1 } } });
      await tick();
      const open = workers[0]!.posted.find((m) => m.op === "desk" && m.name === "exchange")!;
      assert.equal(open.payload.open, "s-1");
      workers[0]!.emit("message", { op: "reply", id: open.id, result: { ok: true, value: { connectionId: "c-1", generation: 1, topic: 1, epoch: 0, enabled: false, renewed: false, deliver: null } } });

      assert.deepEqual((await started).body.result, { ok: true, value: { ok: true, sessionId: "s-1" } });
      const posted = workers[0]!.posted.length;
      const status = await page("desk-status");
      assert.deepEqual(status.body.result.value.agents["a-1"], { sessions: 1, waiting: 0, stuck: 0, writeFailed: false });
      assert.equal(workers[0]!.posted.length, posted, "the counts are the main thread's own");
      // A turn of that session, heard from the app: a `turn` request to the worker, under the session's binding.
      const onEvent = heard.get("session/event")!.listener;
      onEvent({ id: "s-1" }, { type: "user/message", seq: 1, time: 0, data: { role: "user", content: [{ type: "text", text: "你好" }], source: { kind: "user" } } });
      onEvent({ id: "s-1" }, { type: "turn/end", seq: 2, time: 0, data: { turn: 1, reason: { kind: "aborted" } } });
      await tick();
      const turn = workers[0]!.posted.find((m) => m.op === "desk" && m.name === "turn")!;
      assert.deepEqual([turn.payload.connectionId, turn.payload.generation, turn.payload.turn, turn.payload.said, turn.payload.answer], ["c-1", 1, "s-1/1", "你好", null]);
      assert.ok(!workers[0]!.posted.some((m) => m.op === "page"));
      // Whatever the app hands the listeners, nothing escapes.
      const throwing = {
        get type(): string {
          throw new Error("x");
        },
      };
      assert.doesNotThrow(() => onEvent({ id: "s-1" }, throwing));
      assert.doesNotThrow(() => heard.get("agent/created")!.listener({ get agent(): unknown { throw new Error("x"); } }));
      assert.ok(logs.every((l) => !l.includes("你好") && !l.includes("小海") && !l.includes("s-1")));
    } finally {
      for (const d of disposers.splice(0)) d();
      await tick();
      removeDir(dir);
    }
  });

  test("an app whose `on` takes no options: session/event heard without them; one with no events at all: said, and the rest goes on", () => {
    refuseOptions = true;
    host();
    assert.deepEqual([...heard.entries()].map(([n, h]) => [n, h.options]).sort(), [
      ["agent/created", undefined],
      ["session/event", undefined],
    ]);
    const c = ctx();
    delete c.on;
    assert.notEqual(createHost(c, {}, { spawn: () => (workers.push(new FakeWorker()), workers.at(-1)!), clock }), null);
    assert.ok(logs.includes("haiyo-dsh: no events; session/event not heard"));
  });

  test("routes are listed on the main thread: each provider with its models, and the app's default", async () => {
    host();
    const r = await page("routes");
    assert.deepEqual(r.body.result.value, {
      providers: [
        { id: "deepseek-account", name: "DeepSeek", models: [{ id: "deepseek-v4", name: "V4" }] },
        { id: "gw", name: "Gateway", models: [{ id: "m-1", name: "M One" }] },
      ],
      fallback: { provider: "deepseek-account", model: "deepseek-v4" },
    });
    assert.equal(workers[0]!.posted.length, 0);
  });

  test("set-route: only a provider DSH has registered reaches the worker, and only its two names", async () => {
    host();
    const refused = await page("set-route", { provider: "nobody", model: "x" });
    assert.deepEqual(refused.body.result, { ok: false, error: { code: "haiyo/bad-route", message: "haiyo/bad-route", details: {} } });
    const call = page("set-route", { provider: "gw", model: "m-1", other: "dropped" });
    const asked = await workerAnswers({ ok: true, value: {} });
    assert.deepEqual(asked.payload, { provider: "gw", model: "m-1" });
    assert.equal((await call).body.result.ok, true);
  });

  test("a page call the worker does not answer in time, or whose worker ends meanwhile, is answered with a failure", async () => {
    host();
    const late = page("status");
    await tick();
    clock.advance(5_000);
    assert.equal((await late).body.result.error.code, "haiyo/timeout");
    const cut = page("status");
    await tick();
    workers[0]!.fault();
    assert.equal((await cut).body.result.error.code, "haiyo/restarting");
    const none = await page("status");
    assert.equal(none.body.result.error.code, "haiyo/restarting");
  });

  test("a page call that is not DSH's envelope, or not JSON at all, is answered — never thrown", async () => {
    host();
    const wrong = await page("status", {}, "haiyo/other");
    assert.equal(wrong.body.result.error.code, "haiyo/bad-request");
    const res = await routes.get("/api/haiyo/status")!.fetch(new Request("http://dsh.local/api/haiyo/status", { method: "POST", body: "{not json" }));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).result.error.code, "haiyo/internal");
  });

  test("nothing a worker or the app hands over escapes: garbage messages, a logger that throws, a worker that cannot be posted to", async () => {
    const c = ctx();
    c.logger = {
      info: () => {
        throw new Error("logger");
      },
      warn: () => {
        throw new Error("logger");
      },
    };
    createHost(c, {}, { spawn: () => (workers.push(new FakeWorker()), workers.at(-1)!), clock });
    const w = workers[0]!;
    for (const m of [null, 5, "x", [], {}, { op: "llm" }, { op: "llm", id: 1 }, { op: "reply", id: "a" }, { op: "log", level: "warn", text: 5 }, { op: "log", level: "warn", text: "fine" }, { op: "abort", id: 99 }]) {
      assert.doesNotThrow(() => w.emit("message", m));
    }
    w.throwOnPost = true;
    assert.doesNotThrow(() => w.emit("message", { op: "default-route", id: 1 }));
    assert.doesNotThrow(() => w.emit("message", { op: "llm", id: 2, options: {} }));
    assert.doesNotThrow(() => w.fault());
    clock.advance(1_000);
    await tick();
  });
});
