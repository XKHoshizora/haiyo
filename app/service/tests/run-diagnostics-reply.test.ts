import { afterEach, describe, expect, it, vi } from "vitest";
import { runDiagnostics } from "../src/agents/diagnostics.ts";
import { createAgentPort, type Toolbox } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Db } from "../src/db.ts";
import * as admission from "../src/metering/admit.ts";
import { insertMessage } from "../src/messages/model.ts";
import * as hints from "../src/providers/hints.ts";
import { api, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, PROVIDER_DEFAULT_CONTEXT_TOKENS: "16000" }, agentWorker: false });
afterEach(() => vi.restoreAllMocks());

/** The real plan and settlement. Just the offer, the tool and the model's two answers are scripted. */
function worker(pool: Db, remove = false) {
  const { config, blobs, conversations, reads } = app.deps;
  const toolbox: Toolbox = {
    offer: () => ({
      tools: [{ name: "t", description: "字".repeat(remove ? 8000 : 1), parameters: { type: "object", properties: { a: { type: "string" } } } }],
      perTool: { t: 1 }, kinds: { t: "search" }, ...(remove ? { draw: true } : {}),
    }),
    run: async () => ({ output: {}, activity: "search" }),
  };
  const port = createAgentPort({ db: pool, config, blobs, conversations, reads, realtime: app.realtime, log: app.log, toolbox });
  const models = scriptedGateway();
  if (!remove) models.callTools([{ name: "t", input: { a: "字".repeat(5000) } }]);
  models.reply("1");
  return createAgentWorker({ port, models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

async function queue(catalogue: boolean) {
  const owner = await signUp(app, "history");
  const name = "test-window";
  const original = hints.modelHints;
  vi.spyOn(hints, "modelHints").mockImplementation((s) => s === name
    ? { chat: true, vision: false, pdf: false, reasoning: true, known: catalogue, ...(catalogue ? { contextTokens: 1_050_000 } : {}) }
    : original(s));
  const saved = await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name, reasoning: true, reasoningLevels: ["max"], tools: true }] }));
  expect(saved.status).toBe(201);
  const model = { source: "provider", providerId: saved.json.id, model: name };
  const agent = await mustCreateAgent(app, owner, { model, reasoning: "max", persona: "1" });
  const conv = agent.conversationId;
  // Exactly eleven history entries. Consecutive messages merge, so counting the model's turns would pass the small
  // case accidentally and fail the large one. Store the first ten without queuing ten calls of their own.
  await db.tx(async (t) => {
    for (let i = 0; i < 10; i++) await insertMessage(t, conv, owner.id, "text", { text: "字".repeat(5000) }, null);
  });
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "字".repeat(1000), clientTxn: "last" })).status).toBe(201);
  return latestRunId(db, conv);
}

const read = async (id: string) => (await db.query("select diagnostics from agent_runs where id = $1", [id])).rows[0].diagnostics;

describe("what the reply was shown", () => {
  it.each(["busy", "refused"])("a run ended before its first call keeps its plan when admission is %s", async (reason) => {
    const id = await queue(false);
    // One goes back to the worker to finish, the other ends inside admission's own transaction. Neither
    // should need to open a stream for the plan it already made to survive.
    const admit = vi.spyOn(admission, "admitRun").mockRejectedValueOnce(reason === "busy" ? new Error() : new admission.AccountDisabled());
    expect(await worker(app.deps.db).runOnce()).toBe(true);
    expect(admit.mock.calls.length).toBe(1);
    const record = await vi.waitFor(async () => runDiagnostics.parse(await read(id)));
    expect(record).toMatchObject({
      window_basis: "default", window_tokens: 16_000, output_cap: 9024, thinking_allowance: 6976, reasoning_asked: "max",
      summary_backlog: 0, summary_carried: false, tools_removed_for_room: false,
      reasoning_sent: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
    });
    expect(record.system_tokens).toBeGreaterThan(0);
    expect(record.history_budget).toBeGreaterThan(0);
    expect(record.tool_reservation).toBeGreaterThan(0);
  });

  it.each([false, true])("the same conversation and one tool round with the catalogue window available: %s", async (catalogue) => {
    const id = await queue(catalogue);
    expect(await worker(app.deps.db).runOnce()).toBe(true);
    const record = await vi.waitFor(async () => runDiagnostics.parse(await read(id)));
    expect(record).toMatchObject({
      window_basis: catalogue ? "catalogue" : "default", window_tokens: catalogue ? 1_050_000 : 16_000, reasoning_asked: "max", reasoning_sent: "max",
      output_cap: catalogue ? 50_048 : 9024, thinking_allowance: catalogue ? 48_000 : 6976, shown_entries: catalogue ? 11 : 1,
      summary_carried: false, tools_offered: 1, tools_removed_for_room: false, drawing: "unavailable", tool_rounds: 1, forced_final: catalogue ? null : "room", plain_fallback: false,
    });
    // All are the same still-unanswered turn. Even the entries that did not fit have no earlier reply to fold
    // them into a summary with (context.ts leftOutTo).
    expect(record.summary_backlog).toBe(0);
    expect(record.system_tokens).toBeGreaterThan(0);
    expect(record.tool_reservation).toBeGreaterThan(0);
    if (!catalogue) expect(record.history_budget).toBeLessThan(5000);
  });

  it("an offer lost to room survives only as a reason, with the new plan's counts", async () => {
    const id = await queue(false);
    expect(await worker(app.deps.db, true).runOnce()).toBe(true);
    await vi.waitFor(async () => expect(await read(id)).toMatchObject({ tools_offered: 0, tool_reservation: 0, tools_removed_for_room: true, drawing: "removed_for_room", tool_rounds: 0 }));
  });

  it("a writer blocked after the commit and both notifications cannot delay the reply or change its settlement on failure", async () => {
    const id = await queue(false);
    const events: string[] = [];
    vi.spyOn(app.realtime, "pushChargedReply").mockImplementation(() => { events.push("reply"); });
    vi.spyOn(app.realtime, "pushRun").mockImplementation((_conv, run) => { if (run.status === "done") events.push("end"); });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const pool: Db = Object.create(app.deps.db);
    // db.tx returns only after commit. A write issued while still inside the transaction is too early, even if the
    // transaction has already inserted usage and the test can see the charge by the time runOnce returns.
    let inside = false;
    pool.tx = async (work) => {
      inside = true;
      try {
        return await db.tx(work);
      } finally {
        inside = false;
      }
    };
    pool.query = ((sql: string, values: unknown[]) => {
      if (!sql.startsWith("update agent_runs set diagnostics")) return db.query(sql, values);
      events.push(inside ? "early" : "write");
      return waiting.then(() => { throw new Error(); });
    }) as Db["query"];
    const settled = async () => (await db.query(
      "select status, hold_micro, diagnostics, (select count(*)::int from usage_records where run_id = $1) as charges from agent_runs where id = $1", [id],
    )).rows[0];
    try {
      expect(await worker(pool).runOnce()).toBe(true);
      expect(events).toEqual(["reply", "end", "write"]);
      expect(await settled()).toEqual({ status: "done", hold_micro: "0", diagnostics: null, charges: 1 });
    } finally {
      release();
    }
    expect(await settled()).toEqual({ status: "done", hold_micro: "0", diagnostics: null, charges: 1 });
  });
});
