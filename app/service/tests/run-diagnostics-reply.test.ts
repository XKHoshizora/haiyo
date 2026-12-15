import { afterEach, describe, expect, it, vi } from "vitest";
import { runDiagnostics } from "../src/agents/diagnostics.ts";
import { createAgentPort, type Toolbox } from "../src/agents/port-impl.ts";
import { NO_TOOLS } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Db } from "../src/db.ts";
import * as admission from "../src/metering/admit.ts";
import { insertMessage } from "../src/messages/model.ts";
import { InputTooLong, type ModelGateway } from "../src/models/gateway.ts";
import { ReplyWindows } from "../src/models/resolve.ts";
import * as hints from "../src/providers/hints.ts";
import { api, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, PROVIDER_DEFAULT_CONTEXT_TOKENS: "16000" }, agentWorker: false });
afterEach(() => vi.restoreAllMocks());

/** The real plan and settlement. Just the offer, the tool and the model's two answers are scripted. */
function worker(pool: Db, remove = false, draw = remove, models = scriptedGateway()) {
  const { config, blobs, conversations, reads } = app.deps;
  const toolbox: Toolbox = {
    offer: () => ({
      tools: [{ name: "t", description: "字".repeat(remove ? 8000 : 1), parameters: { type: "object", properties: { a: { type: "string" } } } }],
      perTool: { t: 1 }, kinds: { t: "search" }, ...(draw ? { draw: true } : {}),
    }),
    run: async () => ({ output: {}, activity: "search" }),
  };
  const port = createAgentPort({ db: pool, config, blobs, conversations, reads, realtime: app.realtime, log: app.log, toolbox });
  if (!remove) models.callTools([{ name: "t", input: { a: "字".repeat(5000) } }]);
  models.reply("1");
  return createAgentWorker({ port, models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

async function conversation(catalogue: boolean, newest = 1000, reasoning: "max" | "none" = "max") {
  const owner = await signUp(app, "history");
  const name = "test-window";
  const original = hints.modelHints;
  vi.spyOn(hints, "modelHints").mockImplementation((s) => s === name
    ? { chat: true, vision: false, pdf: false, reasoning: true, known: catalogue, ...(catalogue ? { contextTokens: 1_050_000 } : {}) }
    : original(s));
  const saved = await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name, reasoning: true, reasoningLevels: ["max"], tools: true }] }));
  expect(saved.status).toBe(201);
  const model = { source: "provider", providerId: saved.json.id, model: name };
  const agent = await mustCreateAgent(app, owner, { model, reasoning, persona: "1" });
  const conv = agent.conversationId;
  // Exactly eleven history entries. Consecutive messages merge, so counting the model's turns would pass the small
  // case accidentally and fail the large one. Store the first ten without queuing ten calls of their own.
  await db.tx(async (t) => {
    for (let i = 0; i < 10; i++) await insertMessage(t, conv, owner.id, "text", { text: "字".repeat(5000) }, null);
  });
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "字".repeat(newest), clientTxn: "last" })).status).toBe(201);
  return { id: await latestRunId(db, conv), owner, conv };
}

const queue = async (catalogue: boolean) => (await conversation(catalogue)).id;
const read = async (id: string) => (await db.query("select diagnostics from agent_runs where id = $1", [id])).rows[0].diagnostics;

describe("what the reply was shown", () => {
  it.each([false, true])("says once that tools did not fit and mentions drawing only if offered (drawing offered: %s)", async (draw) => {
    const id = await queue(false);
    const models = scriptedGateway();
    expect(await worker(app.deps.db, true, draw, models).runOnce()).toBe(true);
    expect(models.calls.length).toBe(1);
    const { system } = models.calls[0]!;
    const fact = "上下文空间不足，本次回复不能使用工具";
    expect(system.split(fact).length - 1).toBe(1);
    expect(system.split("也不能画图").length - 1).toBe(draw ? 1 : 0);
    // The explanation must itself fit beside a newest message that only just fit without the tools.
    const line = system.split("\n").find((s) => s.startsWith(fact))!;
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(Buffer.byteLength(NO_TOOLS));
    await vi.waitFor(async () => expect(await read(id)).toMatchObject({ tools_removed_for_room: true, drawing: draw ? "removed_for_room" : "unavailable" }));
  });

  it.each([
    { late: false, what: "runs the writer before the second request" },
    { late: true, what: "still sends the smaller request without the gist when the writer uses up the reply's time" },
  ])("a refusal that first uncovers a gap $what", async ({ late }) => {
    const { id, conv } = await conversation(false, 100, late ? "none" : "max");
    const { config, blobs, conversations, reads } = app.deps;
    // Between the two budgets: five exchanges that all fit at first. Only the smaller preview has
    // an uncovered answer. The same admission must buy the reply after that preview and the new one.
    await db.query(`update messages set body = jsonb_set(body, '{text}', to_jsonb(repeat('字', $3::int))),
                     sender_id = case when seq % 2 = 0 then (select agent_id from agent_runs where id = $2) else sender_id end
                    where conversation_id = $1 and seq < (select covers_seq from agent_runs where id = $2) and kind = 'text'`, [conv, id, late ? 800 : 400]);
    // The tool-free reply without thinking has only the ordinary clock. Advance it inside
    // the writer alone, after the refusal and the smaller preview, without a real wait.
    const tidy = vi.fn(async () => {
      if (late) vi.spyOn(Date, "now").mockReturnValue(Date.now() + config.agentRunTimeoutMs + 1);
      return "busy" as const;
    });
    const memory = { tidy, noted: vi.fn(), summarise: vi.fn() };
    const port = createAgentPort({ db: app.deps.db, config, blobs, conversations, reads, realtime: app.realtime, log: app.log, memory });
    const admit = vi.spyOn(admission, "admitRun");
    const counts: number[] = [];
    const models: Pick<ModelGateway, "stream"> = {
      async *stream() {
        counts.push(tidy.mock.calls.length);
        if (counts.length === 1) throw new InputTooLong(400);
        yield { type: "text", delta: "1" };
        yield { type: "finish", usage: null, truncated: false, assistant: [], toolCalls: [] };
      },
    };
    const worker = createAgentWorker({ port, models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    await worker.runOnce();
    expect(counts).toEqual([0, 1]);
    expect(admit.mock.calls.length).toBe(1);
    await vi.waitFor(async () => expect(await read(id)).toMatchObject({ window_retry: true, window_tokens: 8000, summary_carried: false, gist_outcome: late ? "timeout" : "busy" }));
  });

  it.each([false, true])("rebuilds once on one provider admission and settles once even if refused again (%s)", async (again) => {
    // A newest turn longer than the smaller budget also proves the request was rebuilt: counting
    // the turns would miss the cut of the newest one when all the earlier turns were merged.
    const { id, owner, conv } = await conversation(false, 5000);
    const { config, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: app.deps.db, config, blobs, conversations, reads, realtime: app.realtime, log: app.log });
    const admit = vi.spyOn(admission, "admitRun");
    // A second reply can start while the smaller request is still on the wire. That reply must
    // see the old window until the provider has actually accepted a request at the new one.
    const learned = vi.spyOn(ReplyWindows.prototype, "remember");
    const writes: number[] = [];
    const limits: number[] = [];
    const counts: number[] = [];
    const holds: string[] = [];
    const models: Pick<ModelGateway, "stream"> = {
      async *stream(request) {
        writes.push(learned.mock.calls.length);
        limits.push(request.maxOutputTokens);
        counts.push(request.messages.reduce((n, m) => n + m.parts.reduce((sum, p) => sum + (p.type === "text" ? p.text.length : 0), 0), 0));
        if (limits.length <= 2) holds.push((await db.query("select hold_micro from agent_runs where id = $1", [id])).rows[0].hold_micro);
        if (limits.length === 1 || again) throw new InputTooLong(400);
        yield { type: "text", delta: "1" };
        yield { type: "finish", usage: null, truncated: false, assistant: [], toolCalls: [] };
      },
    };
    const worker = createAgentWorker({ port, models, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    expect(await worker.runOnce()).toBe(true);
    expect(admit.mock.calls.length).toBe(1);
    expect(holds).toEqual(["0", "0"]);
    expect(limits).toEqual([9024, 5024]);
    expect(writes).toEqual([0, 0]);
    expect(learned.mock.calls.length).toBe(again ? 0 : 1);
    expect(counts[1]!).toBeLessThan(counts[0]!);
    const record = await vi.waitFor(async () => runDiagnostics.parse(await read(id)));
    expect(record).toMatchObject({ version: 9, cache_read_tokens: null, cache_write_tokens: null, promise: { asked: false, followed_up: false, acted: false }, audio: null, reasoning_basis: "saved", gist_outcome: null, window_retry: true, window_tokens: 8000, output_cap: 5024, thinking_allowance: 2976 });
    const settled = (await db.query("select status, (select count(*)::int from usage_records where run_id = $1) as charges from agent_runs where id = $1", [id])).rows[0];
    expect(settled.status).toBe(again ? "failed" : "done");
    expect(settled.charges).toBe(1);
    if (!again) {
      expect((await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { text: "1", clientTxn: "next" })).status).toBe(201);
      const next = await latestRunId(db, conv);
      expect(await worker.runOnce()).toBe(true);
      expect(admit.mock.calls.length).toBe(2);
      expect(limits).toEqual([9024, 5024, 5024]);
      await vi.waitFor(async () => expect(await read(next)).toMatchObject({ window_retry: false, window_tokens: 8000 }));
    }
  });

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
      reasoning_basis: null, reasoning_sent: null, shown_entries: null, tools_offered: null, drawing: null, tool_rounds: null, forced_final: null, plain_fallback: null,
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
      window_basis: catalogue ? "catalogue" : "default", window_tokens: catalogue ? 1_050_000 : 16_000, reasoning_asked: "max", reasoning_basis: "saved", reasoning_sent: "max",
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
