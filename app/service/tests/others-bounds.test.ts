import { afterEach, describe, expect, it } from "vitest";
import { FINAL_LINES, OVER_CAP, REPEATED, UNUSABLE } from "../src/agents/runtime/loop.ts";
import type { Config } from "../src/config.ts";
import type { ModelCall, ModelGateway, ToolCall } from "../src/models/gateway.ts";
import { isRunEnd, type Prepared } from "../src/agents/runtime/port.ts";
import { api } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { BIG_MODEL, OTHERS_ENV, PAID_MODEL, POINT, seedRun, setOwnerLimit } from "./helpers/others.ts";
import { boxOf, othersKitchen, SEARCH } from "./helpers/others-kitchen.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * A reply somebody other than the Agent's owner caused uses its tools as the owner's own reply does (owner's ruling 2026-12-12: the
 * one-round rule was the 2026-11-24 money rule's, left behind): round by round, each tool within its own count, while the reply's own
 * bound (`TOOLS.maxPoints`), its chain budget and the owner's one number for others' use leave room — that number by admission's own
 * measure with its own spend so far counted, never its next call's most (port-impl.ts `extend`, metering/others.ts `othersRoomFor`;
 * owner's ruling 2026-12-12: while anything is left the next call may call tools, and may carry the day past the number). Short of
 * it, it stops calling tools and answers: a reply that has started is never refused. Everything else of such a reply is the owner's
 * own reply's too: its output limit at the Agent's level for others, its wallet holds raised a call at a time, nothing it wrote
 * dropped. On the real port and database, with the scripted gateway; the others' lane is the member's @ call in a group.
 */

const lines: string[] = [];
const { app, db } = useApp({ env: OTHERS_ENV, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });
/** The metric lines named `name` logged since the test began. */
const metric = (name: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.metric === name);
afterEach(async () => {
  await closeAllSockets();
  lines.length = 0;
});

const isFinal = (call: ModelCall) => call.toolChoice === "none" && Object.values(FINAL_LINES).some((line) => call.system.endsWith(`\n\n${line}`));
const q = (query: string) => ({ name: "search", input: { query } });
const resultsOf = (call: ModelCall) => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));
const U = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });

/** The app's configuration with `TOOLS.maxPoints` at `points`. */
const maxPoints = (points: number): Config => ({ ...app.deps.config, tools: { ...app.deps.config.tools, maxPoints: points } });

describe("an others' reply's tools", () => {
  it("every call of it is made at the Agent's level for others with the model's own output limit, as the owner's own is at the owner's level", async () => {
    const k = await othersKitchen(app, db, { box: boxOf(), agent: { model: BIG_MODEL, reasoning: "low" } });
    k.gateway.reply("好。").reply("好。");
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    await k.askAsOwner();
    expect(await k.worker.runOnce()).toBe(true);
    // (A new Agent's level for others is 不思考.)
    expect(k.gateway.calls[0]).toMatchObject({ maxOutputTokens: 4096, reasoning: "none" });
    expect(k.gateway.calls[1]!.reasoning).toBe("low");
    expect(k.gateway.calls[1]!.maxOutputTokens).toBeGreaterThan(4096);
  });

  it("two tool rounds, as the owner's own reply makes them: both calls of the first run, then the second round's, and the third request answers", async () => {
    const box = boxOf();
    const k = await othersKitchen(app, db, { box });
    k.gateway.callTools([q("a"), q("b")], { usage: U(900, 40) }).callTools([q("c")], { usage: U(1100, 30) }).reply("川菜。", { usage: U(1300, 20) });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(box.ran.map((c) => c.input)).toEqual([{ query: "a" }, { query: "b" }, { query: "c" }]);
    expect(k.gateway.calls).toHaveLength(3);
    expect(k.gateway.calls.map(isFinal)).toEqual([false, false, false]);
    expect(resultsOf(k.gateway.calls[2]!)).toEqual([{ hits: [] }, { hits: [] }, { hits: [] }]);
    expect(await k.posted()).toEqual(["川菜。"]);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "others", hold: "0" });
  });

  it("each tool within its own count, as the owner's own: a repeat is answered REPEATED, an unknown tool UNUSABLE, a call past the tool's count OVER_CAP; the others run", async () => {
    const box = boxOf();
    const k = await othersKitchen(app, db, { box });
    // (The kitchen's search runs six times a reply.)
    const more = ["b", "c", "d", "e", "f", "g"].map(q);
    k.gateway.callTools([q("a"), q("a"), { name: "nope", input: {} }, ...more], { usage: U(900, 60) }).reply("好。", { usage: U(1300, 20) });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(box.ran).toHaveLength(6);
    expect(resultsOf(k.gateway.calls[1]!)).toEqual([{ hits: [] }, { note: REPEATED }, { error: UNUSABLE }, ...Array.from({ length: 5 }, () => ({ hits: [] })), { note: OVER_CAP }]);
    expect(isFinal(k.gateway.calls[1]!)).toBe(false);
  });

  it("a garbled first call is UNUSABLE, the usable call after it runs, and the next request may call tools again", async () => {
    const box = boxOf();
    const k = await othersKitchen(app, db, { box });
    k.gateway.callTools([{ name: "nope", input: {} }, q("a")], { usage: U(900, 60) }).reply("好。", { usage: U(1300, 20) });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(resultsOf(k.gateway.calls[1]!)).toEqual([{ error: UNUSABLE }, { hits: [] }]);
    expect(box.ran).toHaveLength(1);
    expect(isFinal(k.gateway.calls[1]!)).toBe(false);
  });

  it("TOOLS.maxPoints: once so far and the next call's most would pass it, the next call is the last — and it is made: the reply answers", async () => {
    // On the paid model (3 000 / 15 000 a token) its first round alone costs 3.6 points, past a one-point bound.
    const box = boxOf();
    const k = await othersKitchen(app, db, { box, agent: { model: PAID_MODEL }, config: maxPoints(1) });
    k.gateway.callTools([q("a")], { usage: U(900, 60) }).callTools([q("b")], { text: "川菜。", usage: U(1300, 20) });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(k.gateway.calls).toHaveLength(2);
    expect(isFinal(k.gateway.calls[1]!)).toBe(true);
    // A call in the last round is not run: its text is the answer.
    expect(box.ran).toHaveLength(1);
    expect(await k.posted()).toEqual(["川菜。"]);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "others", hold: "0" });
  });

  it("the owner's own reply is as ever: three calls run, and the next request is not yet the last", async () => {
    const box = boxOf([SEARCH]);
    const k = await othersKitchen(app, db, { box });
    k.gateway.callTools([q("a"), q("b"), q("c")], { usage: U(900, 60) }).reply("好。", { usage: U(1300, 20) });
    await k.askAsOwner();
    expect(await k.worker.runOnce()).toBe(true);
    expect(box.ran).toHaveLength(3);
    expect(isFinal(k.gateway.calls[1]!)).toBe(false);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "own" });
  });
});

describe("the owner's one number between an others' reply's rounds (admission's measure, its own spend counted)", () => {
  // On the paid model, `extend(U(1000, 100), …, 1000)`: so far 1000 × 3 000 + 100 × 15 000 = 4.5 points, the next call's most
  // 1000 × 3 000 + 800 × 15 000 = 15 points — 19.5 points, within TOOLS.maxPoints (20). The owner's number counts so far alone
  // (owner's ruling 2026-12-12): never refused for what the next call may cost.
  const SPEND = 4_500_000n;
  const NEXT = 15_000_000n;
  const none = { inputChars: 0, outputChars: 0 };
  /** An others' reply on the paid model, begun on its port: the kitchen, its ticket, and its port's `extend` as above. */
  async function begun() {
    const k = await othersKitchen(app, db, { box: boxOf(), agent: { model: PAID_MODEL } });
    await k.ask();
    const ticket = (await k.port.claimNext())!;
    const prepared = await k.port.begin(ticket);
    expect(isRunEnd(prepared)).toBe(false);
    expect((prepared as Prepared).toolRun).not.toHaveProperty("callsCap");
    return { k, ticket, extend: () => k.port.extend(ticket, U(1000, 100), none, 1000) };
  }
  const holdOf = async (runId: string) => BigInt((await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where id = $1", [runId])).rows[0]!.h);

  it("another tool round while settled use, the others' replies in flight and its own spend so far stay below the number, though the next call's most carries the day past it; at it, the last call", async () => {
    const { k, extend } = await begun();
    // The default 300 points: room.
    expect(await extend()).toBe("ok");
    // Exactly what it has spent: at the number is reached, as at admission.
    await setOwnerLimit(db, k.owner.id, SPEND);
    expect(await extend()).toBe("final");
    // A micro-point above: something is left, so another tool round — though its next call's most (15) would carry the day to 19.5.
    await setOwnerLimit(db, k.owner.id, SPEND + 1n);
    expect(await extend()).toBe("ok");
    // Settled use counts: a reply of the owner's for others settled meanwhile takes the last micro-point.
    await paidReply(db, { agentId: k.agent.id, ownerId: k.owner.id, conversationId: k.agent.conversationId, lane: "others", micro: 1n });
    expect(await extend()).toBe("final");
  });

  it("another of the owner's others' replies in flight counts by what it holds, as at admission; its own hold never counts against it", async () => {
    const { k, ticket, extend } = await begun();
    await setOwnerLimit(db, k.owner.id, SPEND + 6n * POINT);
    // Its own hold, raised to its spend and its next call's most — past the number — is not counted beside that spend.
    expect(await extend()).toBe("ok");
    expect(await holdOf(ticket.id)).toBeGreaterThanOrEqual(SPEND + NEXT);
    expect(SPEND + NEXT).toBeGreaterThan(SPEND + 6n * POINT);
    expect(await extend()).toBe("ok");
    // Another reply of the owner's for others, running and holding six points: together they reach the number.
    await seedRun(db, { ownerId: k.owner.id, agent: { agentId: k.agent.id, conversationId: k.agent.conversationId }, lane: "others", hold: 6n * POINT, admittedAt: new Date() });
    expect(await extend()).toBe("final");
    // The owner's own reply holding as much never counts: the number is others' use alone.
    await db.query("update agent_runs set lane = 'own' where owner_id = $1 and conversation_id = $2 and status = 'running'", [k.owner.id, k.agent.conversationId]);
    expect(await extend()).toBe("ok");
  });

  it("reached by its own spending mid-reply: the next call is its last and the reply finishes, charged in full; the next call of another person is refused as ever", async () => {
    // TOOLS.maxPoints far above: only the number stops it. 4.5 points: its first round (4.5) reaches it.
    const gateway = scriptedGateway().callTools([q("a")], { usage: U(1000, 100) }).callTools([q("b")], { text: "川菜。", usage: U(1500, 30) });
    const box = boxOf();
    const k = await othersKitchen(app, db, { box, gateway, agent: { model: PAID_MODEL }, config: maxPoints(1000) });
    expect((await api(app, k.owner, "PUT", "/api/me/others-limits", { points: "4.5" })).status).toBe(200);
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(2);
    expect(isFinal(gateway.calls[1]!)).toBe(true);
    expect(box.ran).toHaveLength(1);
    expect(await k.posted()).toEqual(["川菜。"]);
    const run = await k.lastRun();
    expect(run).toMatchObject({ status: "done", lane: "others", hold: "0" });
    // Charged what both calls used, past the number: nothing was cut for it.
    expect(await k.charged(run.id)).toBe(1000n * 3000n + 100n * 15_000n + 1500n * 3000n + 30n * 15_000n);
    // The day's number reached: the member's next call reaches nothing, as ever.
    const sent = await api(app, k.member, "POST", `/api/conversations/${k.g}/messages`, { text: "@chef 再问一次？", clientTxn: `ob-again-${k.g}` });
    expect(sent.json.message.refused).toEqual([{ agentId: k.agent.id, reason: "others_limit" }]);
    expect(await k.worker.runOnce()).toBe(false);
    expect(gateway.calls).toHaveLength(2);
  });

  it("the same reply with the number far off: the next call may call tools", async () => {
    const gateway = scriptedGateway().callTools([q("a")], { usage: U(1000, 100) }).reply("川菜。", { usage: U(1500, 30) });
    const k = await othersKitchen(app, db, { box: boxOf(), gateway, agent: { model: PAID_MODEL }, config: maxPoints(1000) });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(isFinal(gateway.calls[1]!)).toBe(false);
    expect(await k.posted()).toEqual(["川菜。"]);
  });
});

// --- What it may write, and what it holds: as the owner's own ------------------------------------------------------------------

/** A gateway that wraps `inner` and reads the run's hold each time a request is made (before it is sent): the hold at every request. */
function probed<G extends Pick<ModelGateway, "stream">>(inner: G, holdNow: () => Promise<bigint>): G & { holds: bigint[] } {
  const holds: bigint[] = [];
  const wrapped = Object.create(inner) as G & { holds: bigint[] };
  wrapped.holds = holds;
  wrapped.stream = ((call: ModelCall) => {
    const events = inner.stream(call);
    return (async function* () {
      holds.push(await holdNow());
      yield* events;
    })();
  }) as G["stream"];
  return wrapped;
}

/**
 * A provider that calls tools on every request, offered or not: its n-th request answers with `counts[n]` calls (the last count
 * repeats) and, from the second request on, the text 答案。; the first says 先查一下。 before its calls.
 */
function rogue(counts: number[]): Pick<ModelGateway, "stream"> & { calls: ModelCall[] } {
  const calls: ModelCall[] = [];
  return {
    calls,
    async *stream(call: ModelCall) {
      const n = calls.length;
      calls.push(call);
      const made: ToolCall[] = Array.from({ length: counts[Math.min(n, counts.length - 1)]! }, (_, i) => ({ id: `rogue-${n}-${i}`, name: "search", input: { query: `q${n}-${i}` } }));
      yield { type: "text" as const, delta: n === 0 ? "先查一下。" : "答案。" };
      for (const c of made) yield { type: "tool_call" as const, call: c };
      yield {
        type: "finish" as const,
        usage: null,
        truncated: false,
        toolCalls: made,
        assistant: made.length === 0 ? [] : [{ role: "assistant", content: made.map((c) => ({ type: "tool-call", toolCallId: c.id, toolName: c.name, input: c.input })) }],
      };
    },
  };
}

/** An others' reply on the paid model (no room kept for a last call there), its model `gateway`, run to its end; the hold at each request. */
async function runOthers<G extends Pick<ModelGateway, "stream"> & { calls: ModelCall[] }>(gateway: G) {
  let conv = "";
  const probe = probed(gateway, async () => BigInt((await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0]!.h));
  const box = boxOf();
  const k = await othersKitchen(app, db, { box, gateway: probe, onGroup: (g) => void (conv = g), agent: { model: PAID_MODEL } });
  await k.ask();
  const run = await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 order by created_at desc limit 1", [k.g]);
  const started = Date.now();
  expect(await k.worker.runOnce()).toBe(true);
  return { k, box, probe, runId: run.rows[0]!.id, tookMs: Date.now() - started, final: await k.lastRun() };
}

describe("what an others' reply writes and holds", () => {
  it("its hold is raised before its last call, as the owner's own is: never fixed at admission; settled to 0", async () => {
    const scripted = scriptedGateway().callTools([q("a")], { usage: U(900, 60) }).reply("川菜。", { usage: U(1300, 20) });
    const r = await runOthers(scripted);
    expect(r.probe.holds).toHaveLength(2);
    expect(r.probe.holds[1]!).toBeGreaterThan(r.probe.holds[0]!);
    expect(r.final).toMatchObject({ status: "done", hold: "0" });
    expect(r.box.ran).toHaveLength(1);
  });

  it("25 calls in the first turn: six run (the search's count), the others are answered with the note, its words are its acknowledgement; past TOOLS.maxPoints, the next request is the last", async () => {
    // (Its first round, 900 × 3 000 + 700 × 15 000 = 13.2 points, and the next call's most, 12 points of output alone, pass 20.)
    const scripted = scriptedGateway()
      .callTools(Array.from({ length: 25 }, (_, i) => q(`q${i}`)), { text: "先查一下。", usage: U(900, 700) })
      .reply("答案。", { usage: U(1300, 20) });
    const r = await runOthers(scripted);
    expect(r.box.ran).toHaveLength(6);
    expect(scripted.calls).toHaveLength(2);
    expect(isFinal(scripted.calls[1]!)).toBe(true);
    expect(resultsOf(scripted.calls[1]!).filter((o) => JSON.stringify(o) === JSON.stringify({ note: OVER_CAP }))).toHaveLength(19);
    expect(await r.k.posted()).toEqual(["先查一下。", "答案。"]);
    expect(r.final).toMatchObject({ status: "done", hold: "0" });
    expect(metric("others_turn_discarded")).toHaveLength(0);
    // What both requests cost is metered.
    expect((await db.query("select input_tokens::int as i, output_tokens::int as o from usage_records where run_id = $1", [r.runId])).rows).toEqual([{ i: 900 + 1300, o: 700 + 20 }]);
  });

  it("a model that calls tools on every request: bounded as the owner's own reply is — at most TOOLS.maxRounds rounds that called tools, then its last call, whose calls are ignored; the search run its count; a posted reply, inside two seconds", async () => {
    // (On the free model, cheap: the rounds' cap and the room for them end it, not the money.)
    const gateway = rogue([25]);
    const box = boxOf();
    const k = await othersKitchen(app, db, { box, gateway });
    await k.ask();
    const started = Date.now();
    expect(await k.worker.runOnce()).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(gateway.calls.length).toBeGreaterThan(2);
    expect(gateway.calls.length).toBeLessThanOrEqual(app.deps.config.tools.maxRounds + 1);
    expect(gateway.calls.map(isFinal)).toEqual([...Array.from({ length: gateway.calls.length - 1 }, () => false), true]);
    expect(box.ran).toHaveLength(6);
    // Its first words are its acknowledgement; what it wrote in each later request is its answer, nothing of it dropped.
    expect(await k.posted()).toEqual(["先查一下。", Array.from({ length: gateway.calls.length - 1 }, () => "答案。").join("\n\n")]);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "others", hold: "0" });
  });

  it("the last request refused 422, with usage reported or not: asked once more without tools, as the owner's own is", async () => {
    for (const usage of [undefined, { inputTokens: 2000, outputTokens: 10 }]) {
      const gateway = scriptedGateway().callTools([q("a")], { usage: U(900, 60) }).fail("provider_unavailable", { status: 422, ...(usage ? { usage } : {}) }).reply("好。", { usage: U(1300, 20) });
      const r = await runOthers(gateway);
      expect(gateway.calls).toHaveLength(3);
      expect(gateway.calls[2]!.tools ?? []).toEqual([]);
      expect(await r.k.posted()).toEqual(["好。"]);
      expect(r.final).toMatchObject({ status: "done", hold: "0" });
    }
  });

  it("the owner's own reply refused 422 on a later round is still asked once more without tools, as before", async () => {
    const gateway = scriptedGateway()
      .callTools([q("a")], { usage: U(900, 60) })
      .fail("provider_unavailable", { status: 422, usage: { inputTokens: 2000, outputTokens: 10 } })
      .reply("好。", { usage: U(1300, 20) });
    const k = await othersKitchen(app, db, { box: boxOf(), gateway });
    await k.askAsOwner();
    expect(await k.worker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(3);
    expect(await k.posted()).toEqual(["好。"]);
  });
});
