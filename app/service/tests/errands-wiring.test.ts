import { randomUUID } from "node:crypto";
import { describe, expect, expectTypeOf, test, vi } from "vitest";
import type { AgentPort, Reply } from "../src/agents/runtime/port.ts";
import { buildApp } from "../src/app.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { wireMessageSchema } from "../src/messages/model.ts";
import { conversationEntrySchema } from "../src/sync/routes.ts";
import { api, signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

// The toolbox and the port are built through these two: spied, to see what the app hands them (nothing else changes).
const seen = vi.hoisted(() => ({ toolbox: [] as unknown[], port: [] as unknown[] }));
vi.mock("../src/agents/tools/index.ts", async (original) => {
  const real = await original<typeof import("../src/agents/tools/index.ts")>();
  return { ...real, createToolbox: (deps: Parameters<typeof real.createToolbox>[0]) => (seen.toolbox.push(deps), real.createToolbox(deps)) };
});
vi.mock("../src/agents/port-impl.ts", async (original) => {
  const real = await original<typeof import("../src/agents/port-impl.ts")>();
  return { ...real, createAgentPort: (deps: Parameters<typeof real.createAgentPort>[0]) => (seen.port.push(deps), real.createAgentPort(deps)) };
});

/**
 * Errands Step 0, Task 0.4: the wiring, the four route stubs and the sweep's handle, with errands OFF. (Integration part 3, item 4: errands
 * are on by default now; this file's world is the operator's off switch, set explicitly — `{"enabled": false}`.)
 */
const { app, db } = useApp({ agentWorker: false, tools: true, env: { ERRANDS: JSON.stringify({ enabled: false }) } });

const ROUTES: Array<{ path: (id: string) => string; body: unknown }> = [
  { path: (id) => `/api/errands/${id}/withdraw`, body: {} },
  { path: (id) => `/api/errands/${id}/end`, body: {} },
  { path: (id) => `/api/errands/${id}/notes`, body: { say: true } },
  { path: (id) => `/api/errands/${id}/notes/owner/${randomUUID()}`, body: { say: false } },
];

describe("the four route stubs", () => {
  test("401 with no session; 404 for a signed-in owner and for a stranger; a malformed id is the 400 a contact route answers", async () => {
    const a = await signUp(app, "Alice");
    const stranger = await signUp(app, "Stranger");
    // A real errand of A's: still 404, whoever asks.
    const agent = await api<{ id: string; conversationId: string }>(app, a, "POST", "/api/agents", { namePart: "lin", name: "小林" });
    const other = await api<{ id: string }>(app, a, "POST", "/api/agents", { namePart: "mi", name: "小米" });
    const { rows } = await db.query<{ id: string }>(
      "insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state) values ($1, $2, $3, $1, $4, true, 'drafting') returning id",
      [a.id, agent.json.id, other.json.id, agent.json.conversationId],
    );
    const errand = rows[0]!.id;
    const contactMalformed = await api(app, a, "DELETE", "/api/bars/not-a-uuid");
    for (const r of ROUTES) {
      const url = r.path(errand);
      expect([url, (await api(app, null, "POST", url, r.body)).status]).toEqual([url, 401]);
      for (const who of [a, stranger]) {
        const res = await api(app, who, "POST", url, r.body);
        expect([url, res.status, res.json]).toEqual([url, 404, { error: "not_found" }]);
      }
      const malformed = await api(app, a, "POST", r.path("not-a-uuid"), r.body);
      expect([url, malformed.status, malformed.json]).toEqual([url, contactMalformed.status, contactMalformed.json]);
    }
    // The kind is owner or self; the bodies are as stated.
    expect((await api(app, a, "POST", `/api/errands/${errand}/notes/other/${randomUUID()}`, { say: true })).status).toBe(400);
    expect((await api(app, a, "POST", `/api/errands/${errand}/notes/self/${randomUUID()}`, { say: true })).status).toBe(404);
    expect((await api(app, a, "POST", `/api/errands/${errand}/notes`, {})).status).toBe(400);
    expect((await api(app, a, "POST", `/api/errands/${errand}/notes`, { say: "yes" })).status).toBe(400);
  });
});

describe("app.deps.errands", () => {
  test("is lane A's service (A12): nothing of it is left unbuilt; the toolbox and the port receive it", async () => {
    expect(app.deps.errands).not.toBe(errandsNotBuilt);
    // (Integration part 2, seam 1: `runEnded` is lane B's engine, carried by the app's errands. M2's S1 built `routeChecks`:
    // errands-m2-s1.test.ts. I3's flip wired M2's `acceptExtension` — no longer `errandsNotBuilt`'s: asked for a run that is no
    // extension's, it refuses, never throws.)
    for (const f of ["acceptExtension"] as const) {
      expect(app.deps.errands[f], f).not.toBe(errandsNotBuilt[f]);
      await expect((app.deps.errands[f] as (...args: unknown[]) => Promise<unknown>)(randomUUID(), "你好"), f).resolves.toBe("refused");
    }
    expect(app.deps.errands.afterCommit(randomUUID())).toBeUndefined();
    await expect(app.deps.errands.sweep()).resolves.toBeUndefined();
    await expect(app.deps.errands.idle()).resolves.toBeUndefined();
    expect(seen.toolbox.some((d) => (d as { errands?: unknown }).errands === app.deps.errands)).toBe(true);
    expect(seen.port.some((d) => (d as { errands?: unknown }).errands === app.deps.errands)).toBe(true);
  });

  test("with ERRANDS off ({enabled: false}) the sweep ends a live errand unavailable (switch), and delivers nothing", async () => {
    const a = await signUp(app, "Ada");
    const x = await api<{ id: string; conversationId: string }>(app, a, "POST", "/api/agents", { namePart: "xu", name: "小许" });
    const y = await api<{ id: string }>(app, a, "POST", "/api/agents", { namePart: "yu", name: "小于" });
    const { rows } = await db.query<{ id: string }>(
      "insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state) values ($1, $2, $3, $1, $4, true, 'drafting') returning id",
      [a.id, x.json.id, y.json.id, x.json.conversationId],
    );
    await app.errandsSweep.run();
    expect((await db.query("select state, end_reason, end_cause from errands where id = $1", [rows[0]!.id])).rows[0]).toEqual({ state: "ended", end_reason: "unavailable", end_cause: "switch" });
    expect((await db.query("select message_id from errand_deliveries where errand_id = $1", [rows[0]!.id])).rows).toEqual([{ message_id: null }]);
  });
});

/** A second app on the same database, `errands` given, the background timers off but the errands' own. */
async function appWith(errands: Partial<ErrandsDeps>, config: { enabled: boolean; sweepMs?: number }) {
  const built = await buildApp(
    {
      config: { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: config.enabled, sweepMs: config.sweepMs ?? 1000 } },
      db: app.deps.db,
      errands: { ...errandsNotBuilt, ...errands },
    },
    { agentWorker: false, staleRunSweep: false, tools: false, greeting: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false },
  );
  await built.ready();
  return built;
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("the errands' sweep", () => {
  test("with ERRANDS off the sweep still runs by itself (A12: its switch condition): once after start, then every sweepMs; run() resolves", async () => {
    await expect(app.errandsSweep.run()).resolves.toBeUndefined();
    let sweeps = 0;
    const built = await appWith({ sweep: async () => void sweeps++ }, { enabled: false, sweepMs: 1000 });
    try {
      await wait(400);
      expect(sweeps).toBe(1);
      await wait(1300);
      expect(sweeps).toBeGreaterThanOrEqual(2);
    } finally {
      await built.close();
    }
  });

  test("a failed sweep is logged once, where the shared promise is made, as {metric: 'errands_sweep_failed', code} — never the error; run() resolves", async () => {
    const logged: string[] = [];
    const built = await buildApp(
      {
        config: { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true, sweepMs: 1000 } },
        db: app.deps.db,
        errands: { ...errandsNotBuilt, sweep: () => Promise.reject(Object.assign(new Error("secret text"), { code: "57014" })) },
      },
      { agentWorker: false, staleRunSweep: false, tools: false, greeting: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false, logStream: { write: (l: string) => void logged.push(l) } },
    );
    await built.ready();
    try {
      await Promise.all([built.errandsSweep.run(), built.errandsSweep.run()]);
      const failed = logged.map((l) => JSON.parse(l)).filter((o) => o.metric === "errands_sweep_failed");
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ metric: "errands_sweep_failed", code: "57014" });
      expect(Object.keys(failed[0]).includes("err")).toBe(false);
      expect(logged.join("")).not.toContain("secret text");
    } finally {
      await built.close();
    }
  });

  test("enabled: once after start, then every sweepMs, never two at once; stopped on close", async () => {
    let sweeps = 0;
    let running = 0;
    let most = 0;
    const built = await appWith(
      {
        sweep: async () => {
          sweeps++;
          most = Math.max(most, ++running);
          await wait(50);
          running--;
        },
      },
      { enabled: true, sweepMs: 1000 },
    );
    try {
      // (Margins wide enough for a loaded machine: the first run is due at once, the interval's at 1 s.)
      await wait(400);
      expect(sweeps).toBe(1);
      // A run by hand while one is under way joins it.
      await Promise.all([built.errandsSweep.run(), built.errandsSweep.run()]);
      await wait(1800);
      expect(sweeps).toBeGreaterThanOrEqual(3);
      expect(most).toBe(1);
    } finally {
      await built.close();
    }
    const after = sweeps;
    await wait(1200);
    expect(sweeps).toBe(after);
  });

  test("errandsSweepTimer: false — enabled, yet no first sweep and no timer; run() by hand still works", async () => {
    let sweeps = 0;
    const built = await buildApp(
      {
        config: { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true, sweepMs: 1000 } },
        db: app.deps.db,
        errands: { ...errandsNotBuilt, sweep: async () => void sweeps++ },
      },
      { agentWorker: false, staleRunSweep: false, tools: false, greeting: false, mail: { sender: false }, heartbeat: false, pushTimer: false, noteJudgeTimer: false, errandsSweepTimer: false },
    );
    await built.ready();
    try {
      await wait(1300);
      expect(sweeps).toBe(0);
      await built.errandsSweep.run();
      expect(sweeps).toBe(1);
    } finally {
      await built.close();
    }
  });

  test("closing the app with a sweep under way waits for it", async () => {
    let release!: () => void;
    let finished = false;
    const built = await appWith(
      {
        sweep: () =>
          new Promise<void>((r) => {
            release = () => {
              finished = true;
              r();
            };
          }),
      },
      { enabled: false },
    );
    const sweeping = built.errandsSweep.run();
    let closed = false;
    const closing = built.close().then(() => (closed = true));
    await wait(150);
    expect(closed).toBe(false);
    release();
    await sweeping;
    await closing;
    expect([finished, closed]).toEqual([true, true]);
  });
});

describe("fix round 2: useApp takes `errands`, and its sweep timer is off by default", () => {
  let sweeps = 0;
  const double: ErrandsDeps = { ...errandsNotBuilt, sweep: async () => void sweeps++ };
  const { app: doubled } = useApp({ agentWorker: false, tools: true, errands: double, env: { ERRANDS: JSON.stringify({ enabled: true, sweepMs: 1000 }) } });

  test("app.deps.errands is the double, and the toolbox and the port factories receive it", () => {
    expect(doubled.deps.errands).toBe(double);
    expect(seen.toolbox.some((d) => (d as { errands?: unknown }).errands === double)).toBe(true);
    expect(seen.port.some((d) => (d as { errands?: unknown }).errands === double)).toBe(true);
  });

  test("with ERRANDS enabled and the harness's default, no sweep runs at start nor on a timer", async () => {
    expect(doubled.deps.config.errands.enabled).toBe(true);
    await wait(1300);
    expect(sweeps).toBe(0);
    await doubled.errandsSweep.run();
    expect(sweeps).toBe(1);
  });
});

describe("fix round 2: the wire schemas carry the errands' fields", () => {
  const message = { conversationId: "c", seq: 12, senderId: "x", kind: "text" as const, text: "报告", createdAt: "2026-11-29T00:00:00.000Z" };
  test("wireMessageSchema: a report's `report` and `errand` kept when given, absent when not", () => {
    const populated = { ...message, report: true, errand: { id: "e", conversationId: "s" } };
    expect(wireMessageSchema.parse(populated)).toEqual(populated);
    const bare = wireMessageSchema.parse(message);
    expect(["report" in bare, "errand" in bare]).toEqual([false, false]);
    expect(() => wireMessageSchema.parse({ ...message, report: false })).toThrow();
  });

  const entry = {
    id: "c",
    type: "agent_social" as const,
    title: null,
    myRole: "observer" as const,
    closed: false,
    createdAt: "2026-11-29T00:00:00.000Z",
    canSend: { ok: false },
    members: [],
    lastSeq: 105,
    readSeq: 12,
    unread: 93,
  };
  test("conversationEntrySchema: S's `errand` and an own conversation's `errands` kept when given, absent when not", () => {
    const observed = {
      ...entry,
      errand: { id: "e", state: "done", initiatorId: "x", targetId: "y", nextSide: null, idle: false, listening: true },
    };
    expect(conversationEntrySchema.parse(observed)).toEqual(observed);
    const own = { ...entry, type: "agent" as const, errands: [{ id: "e", targetId: "y", state: "holding" }] };
    expect(conversationEntrySchema.parse(own)).toEqual(own);
    const bare = conversationEntrySchema.parse(entry);
    expect(["errand" in bare, "errands" in bare]).toEqual([false, false]);
    expect(() => conversationEntrySchema.parse({ ...own, errands: [{ id: "e", targetId: "y", state: "done" }] })).toThrow();
  });
});

describe("fix round 3: a reply and an acknowledgement carry `replayed` formally (typed: `npx tsc --noEmit` is the check)", () => {
  test("Reply and acknowledge's `said` take `replayed` as an optional boolean; without it they are as before", () => {
    const reply: Reply = { text: "答", reasoning: "", stopped: false, truncated: false, replayed: false };
    const bare: Reply = { text: "答", reasoning: "", stopped: false, truncated: false };
    const said: Parameters<AgentPort["acknowledge"]>[1] = { text: "稍等", reasoning: "", replayed: true };
    expectTypeOf<Reply["replayed"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<Parameters<AgentPort["acknowledge"]>[1]["replayed"]>().toEqualTypeOf<boolean | undefined>();
    expect([reply.replayed, "replayed" in bare, said.replayed]).toEqual([false, false, true]);
  });
});
