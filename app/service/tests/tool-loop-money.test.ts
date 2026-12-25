import { afterEach, describe, expect, it, vi } from "vitest";
import { mentionsAtSend } from "../src/agents/mentions.ts";
import { createAgentPort, staleAfterMs, type DbAgentPort, type Toolbox } from "../src/agents/port-impl.ts";
import { triggerFromAgent } from "../src/agents/runs.ts";
import { lockAgent } from "../src/agents/store.ts";
import { recordSearch } from "../src/agents/tools/web/hold.ts";
import { SEARCH_WEB, WEB_LANE_BUDGET, WEB_REPLY_CAP } from "../src/agents/tools/web/words.ts";
import { insertMessage } from "../src/messages/model.ts";
import { contextBudget } from "../src/agents/runtime/context.ts";
import { FINAL_LINES, LONGEST_FINAL_LINE } from "../src/agents/runtime/loop.ts";
import { isRunEnd, type Prepared, type ToolOutcome } from "../src/agents/runtime/port.ts";
import { CARE, DIAGRAM_LINE, GUIDE_WHEN, NEVER_KEPT, NO_TOOLS, noTools, OLD_MATTER, REPLY_LANGUAGE_FOR, systemPrompt, toolsPassage, weeksAround, withHistory } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { CONTEXT_HEADROOM, estimateTokens, holdTokens, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR } from "../src/metering/tokens.ts";
import type { ModelCall, ToolCall, ToolSpec } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { costOf, grant, METER_ENV, paidReply } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { setOwnerLimit } from "./helpers/others.ts";
import { providerBody } from "./helpers/providers.ts";
import { wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { multipart, MULTIPART } from "./helpers/multipart.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * The money of a reply that offers tools (agents/runtime/worker.ts, port-impl.ts `extend`, metering/admit.ts
 * `raiseHold`): one admission, its tools' definitions reserved in the context plan with room for what they bring back,
 * and held; before every later call
 * the hold raised — never lowered — to what the reply has cost so far and the most that call can cost (every step it
 * carries), another tool round while what the reply has spent leaves something of its points, of `TOOLS.maxPoints` and of
 * its lane's budgets, else one last call; and one settlement on the rounds' summed usage, each round's
 * reported usage counted where it has one. On the real port and database, the meter models (METER_ENV: 100
 * micro-points an input token, 1 000 an output token, at most 1 000 output tokens, a context of 100 000; 3 free points a
 * day) and a dear one (`pricey`: 1 000 a token either way, at most 4 096 output tokens), with tools offered through a
 * toolbox the test gives the port.
 */

const PRICEY = {
  id: "pricey",
  label: "Pricey",
  tier: "paid",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "METER_UPSTREAM_KEY",
  model: "pricey-1",
  inputMicroPerToken: 1000,
  outputMicroPerToken: 1000,
  maxOutputTokens: 4096,
  contextTokens: 100000,
  vision: false,
  pdf: false,
  reasoning: [],
};
/** The same for free: what a call of it may cost, and the room kept for a last one, are most of a day's points. */
const PRICEY_FREE = { ...PRICEY, id: "pricey_free", label: "Pricey free", tier: "free", model: "pricey-2" };
const ENV = { ...METER_ENV, SITE_MODELS: JSON.stringify([...JSON.parse(METER_ENV.SITE_MODELS), PRICEY, PRICEY_FREE]) };

const { app, db } = useApp({ env: ENV, agentWorker: false });

afterEach(async () => {
  await closeAllSockets();
});

const FREE = { source: "site", id: "meter_free" } as const;
const PAID = { source: "site", id: "meter_paid" } as const;
const DEAR = { source: "site", id: "pricey" } as const;
const DEAR_FREE = { source: "site", id: "pricey_free" } as const;
const POINT = 1_000_000n;
/** The meter models' output limit and context. */
const MAX_OUT = 1000;
const CONTEXT = 100_000;

const SEARCH: ToolSpec = {
  name: "search",
  description: "Search this conversation's messages.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};
const READ: ToolSpec = {
  name: "read_file",
  description: "Read a file shared here.",
  parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
};
const TOOLS = [SEARCH];
/** A search tool whose definition weighs about 600 (its description in Chinese). */
const BIG: ToolSpec = { ...SEARCH, description: "搜".repeat(560) };

const U = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens });
const plus = (...us: Array<{ inputTokens: number; outputTokens: number }>) =>
  us.reduce((a, b) => U(a.inputTokens + b.inputTokens, a.outputTokens + b.outputTokens), U(0, 0));

/** A toolbox that offers the search tool and runs it with `run` (default: an empty result at once). */
function toolbox(run: (call: ToolCall) => Promise<ToolOutcome> | ToolOutcome = () => ({ output: { hits: [] }, activity: "search" })): Toolbox {
  return { offer: () => ({ tools: TOOLS, perTool: { search: 6 }, kinds: { search: "search" } }), run: async (_run, call) => run(call) };
}

const WEB_SEARCH: ToolSpec = {
  name: SEARCH_WEB,
  description: "Search the web.",
  parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};
/** A toolbox that offers the web search and answers each call with what its pre-hold said (`refused` with its words, or `held`). */
function webBox(): Toolbox {
  return {
    offer: () => ({ tools: [WEB_SEARCH], perTool: { [SEARCH_WEB]: 3 }, kinds: { [SEARCH_WEB]: "web" }, web: "offered" }),
    run: async (scope) => {
      const pre = await scope.holdSearch!();
      if (typeof pre === "string") return { output: { refused: pre } };
      // (The engine answered, saying nothing of its cost.)
      await recordSearch(db, pre, { answered: true }, 1_000_000_000n);
      return { output: { held: true } };
    },
  };
}

/** The app's own port, but with `box`, and a worker on it run by hand. */
function toolWorker(gateway: ScriptedGateway, box: Toolbox | null = toolbox(), config: Config = app.deps.config): { port: DbAgentPort; worker: AgentWorker } {
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox: box });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker };
}

const withTools = (over: Partial<Config["tools"]>): Config => ({ ...app.deps.config, tools: { ...app.deps.config.tools, ...over } });

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tm${++txn}` });
  expect(sent.status).toBe(201);
};

async function owned(
  name: string,
  model: typeof FREE | typeof PAID | typeof DEAR | typeof DEAR_FREE | { source: "provider"; providerId: string; model: string } = FREE,
  over: Record<string, unknown> = {},
) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model, persona: "简短地回答。", ...over });
  return { owner, agent, conv: agent.conversationId as string };
}

/** A provider of `owner`'s with one model, `small8k`: a context of 8 192 tokens (its calls get the default 2 048 output). */
async function smallModel(owner: Actor) {
  const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "small8k", contextTokens: 8192 }] }))).json;
  return { source: "provider", providerId: provider.id as string, model: "small8k" } as const;
}

const runOf = async (ownerId: string) =>
  (
    await db.query<{ id: string; status: string; error: string | null; hold: string; input_estimate: number | null }>(
      "select id, status, error, hold_micro::text as hold, input_estimate from agent_runs where owner_id = $1 and purpose = 'reply' order by created_at desc limit 1",
      [ownerId],
    )
  ).rows[0]!;
const holdOf = async (runId: string) => BigInt((await db.query<{ hold: string }>("select hold_micro::text as hold from agent_runs where id = $1", [runId])).rows[0]!.hold);
const recordsOf = async (runId: string) =>
  (
    await db.query(
      `select input_tokens::int as input, output_tokens::int as output, estimated, source, outcome, cost_micro::text as cost, free_micro::text as free,
              balance_micro::text as balance, forgiven_micro::text as forgiven
         from usage_records where run_id = $1`,
      [runId],
    )
  ).rows;
const freeUsed = async (ownerId: string) =>
  (await db.query<{ used: string }>("select coalesce(sum(used_micro), 0)::text as used from free_usage where owner_id = $1", [ownerId])).rows[0]!.used;
const balanceOf = async (ownerId: string) =>
  BigInt((await db.query<{ b: string }>("select balance_micro::text as b from accounts where principal_id = $1", [ownerId])).rows[0]!.b);
/** Someone else's spending: the owner's free allowance used today, set to `micro`. */
const setFreeUsed = (ownerId: string, micro: bigint) =>
  db.query(
    `insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, $2)
     on conflict (owner_id, day) do update set used_micro = $2`,
    [ownerId, micro.toString()],
  );

/** The text parts a call sends. */
const textsOf = (call: Pick<ModelCall, "messages">) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const isFinal = (call: ModelCall) => call.toolChoice === "none" && Object.values(FINAL_LINES).some((line) => call.system.endsWith(`\n\n${line}`));
/** The hold precedes the choice of line, so even a shorter one was held at the longest. */
const withLine = (call: ModelCall) => `${call.toolChoice === "none" ? call.system.slice(0, call.system.lastIndexOf("\n\n")) : call.system}\n\n${LONGEST_FINAL_LINE}`;
/**
 * The most the call after `call`'s rounds can take as input, as the hold counts it: what `call` sends — the last call's
 * line too, the tools' definitions and every step at their bytes — and what providers add around tool definitions.
 */
const nextInput = (call: ModelCall, context = CONTEXT, maxOut = MAX_OUT) =>
  holdTokens([withLine(call), ...textsOf(call), JSON.stringify(call.tools), JSON.stringify(call.steps ?? [])], context, maxOut) + TOOL_PREAMBLE_TOKENS;
/** The most one call of `inputTokens` can cost on a meter model. */
const callMax = (inputTokens: number) => BigInt(inputTokens) * 100n + BigInt(MAX_OUT) * 1000n;
/** The same on `pricey`. */
const dearMax = (inputTokens: number) => BigInt(inputTokens) * 1000n + 4096n * 1000n;

describe("the money of a reply that offers tools", () => {
  for (const [limit, truth] of [
    ["the reply's own number", ""],
    ["the owner's number for others", ": spent so far reaching it, the next call is the last; a token below, another round, though that call's most carries the day past it"],
  ] as const) {
    it(`what settlement can take from the last call's room counts against ${limit}${truth}`, async () => {
      const others = limit === "the owner's number for others";
      const { owner, agent, conv } = await owned(others ? "room_others" : "room_own");
      await grant(db, owner.id, 100n * POINT);
      if (others) {
        const member = await signUp(app, "room_member");
        const g = await group(app, owner, "room", [member, await signUp(app, "room_peer")]);
        await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [g, agent.id]);
        await say(member, g, `@${agent.handle}`);
      } else await say(owner, conv, "？");
      const config = withTools({ maxPoints: 100 });
      const { port } = toolWorker(scriptedGateway(), toolbox(), config);
      const ticket = (await port.claimNext())!;
      const prepared = (await port.begin(ticket)) as Prepared;
      expect(isRunEnd(prepared)).toBe(false);
      const input = holdTokens([prepared.call.system, ...textsOf(prepared.call), JSON.stringify(TOOLS)], CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS;
      const first = callMax(input);
      // Each counts only what is spent (owner's ruling 2026-12-12): the first whole point above the first call's bound. The upstream
      // reports a little more than the first bound, still inside what settlement can charge. Without the room held for the last call
      // the comparison sees only the first bound and both sides of the line get another tool round.
      const next = 1000;
      const bound = (first / POINT + 1n) * POINT;
      if (others) await setOwnerLimit(db, owner.id, bound);
      else config.tools.maxPoints = Number(bound / POINT);
      const spent = U(Number(bound / 100n), 0);
      expect(costOf(spent)).toBeGreaterThan(first);
      expect(costOf(spent)).toBeLessThanOrEqual(await holdOf(ticket.id));
      const none = { inputChars: 0, outputChars: 0 };
      // N must have something left: reached by what is spent, the next call is the last.
      expect(await port.extend(ticket, spent, none, next)).toBe("final");
      // A token below N: something is left, so another tool round — though the next call's most would carry it past N.
      const below = U(spent.inputTokens - 1, 0);
      expect(costOf(below) + callMax(next)).toBeGreaterThan(bound);
      expect(await port.extend(ticket, below, none, next)).toBe("ok");
    });
  }

  // The same amount at a web search's pre-hold (tools/web/hold.ts): what settlement can charge of the model, the last call's room
  // included, beside the search's price. Before, the search counted the hold less that room and passed. (The reply's own bound no longer
  // meets a search in points: a reply's searches are a number of them, whatever the model spent — site-numbers.ts `searchRoom`, the
  // controller's ruling of 2026-12-16 — see the test after this one.)
  for (const [limit, truth] of [["the owner's number for others", ": spent so far reaching it, refused; a token below, made, though its price carries the day past it"]] as const) {
    it(`a web search counts what settlement can take from the last call's room against ${limit}${truth}`, async () => {
      const others = limit === "the owner's number for others";
      const { owner, agent, conv } = await owned(others ? "srch_others" : "srch_own");
      await grant(db, owner.id, 100n * POINT);
      if (others) {
        const member = await signUp(app, "srch_member");
        const g = await group(app, owner, "srch", [member, await signUp(app, "srch_peer")]);
        await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [g, agent.id]);
        await say(member, g, `@${agent.handle}`);
      } else await say(owner, conv, "？");
      const price = 2n * POINT;
      const config = withTools({ maxPoints: 100, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(price) } });
      const { port } = toolWorker(scriptedGateway(), webBox(), config);
      const ticket = (await port.claimNext())!;
      const prepared = (await port.begin(ticket)) as Prepared;
      expect(isRunEnd(prepared)).toBe(false);
      const input = holdTokens([prepared.call.system, ...textsOf(prepared.call), JSON.stringify([WEB_SEARCH])], CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS;
      const first = callMax(input);
      // The reply's own number counts the search's price with what is spent: the first whole point above the first call's bound and
      // the search. The owner's number counts only what is spent, never this search's price (owner's ruling 2026-12-12): the first
      // whole point above the first call's bound. Either way the hold less the room passes it.
      const ahead = others ? 0n : price;
      const bound = ((first + ahead) / POINT + 1n) * POINT;
      if (others) await setOwnerLimit(db, owner.id, bound);
      else config.tools.maxPoints = Number(bound / POINT);
      // The reply's own: spent so far with the search exactly the bound is held (it may be met exactly), one token more refused. The
      // owner's: spent so far exactly the bound is refused (nothing left), one token less held.
      const tokens = Number((bound - ahead) / 100n);
      const over = U(tokens + (others ? 0 : 1), 0);
      expect(costOf(over)).toBeGreaterThan(first);
      expect(costOf(over)).toBeLessThanOrEqual(await holdOf(ticket.id));
      const none = { inputChars: 0, outputChars: 0 };
      const search = (usage: ReturnType<typeof U>) =>
        port.tool(ticket, { id: "s1", name: SEARCH_WEB, input: { query: "北京 天气" } }, new AbortController().signal, undefined, { usage, estimated: none });
      expect((await search(over)).output).toEqual({ refused: others ? WEB_LANE_BUDGET : WEB_REPLY_CAP });
      const below = U(over.inputTokens - 1, 0);
      // Something left of the owner's number: the search is made, though its price carries the day past it.
      if (others) expect(costOf(below) + price).toBeGreaterThan(bound);
      expect((await search(below)).output).toEqual({ held: true });
    });
  }

  it("a reply's own bound never refuses its search for what its model spent: it may make TOOLS.maxPoints over the deployment's price of one, at least one", async () => {
    const { owner, conv } = await owned("srch_count");
    await grant(db, owner.id, 100n * POINT);
    await say(owner, conv, "？");
    // 2 points a search beside a bound of 3: one search a reply.
    const config = withTools({ maxPoints: 3, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(2n * POINT) } });
    const { port } = toolWorker(scriptedGateway(), webBox(), config);
    const ticket = (await port.claimNext())!;
    expect(isRunEnd(await port.begin(ticket))).toBe(false);
    const none = { inputChars: 0, outputChars: 0 };
    const search = (id: string) => port.tool(ticket, { id, name: SEARCH_WEB, input: { query: "北京 天气" } }, new AbortController().signal, undefined, { usage: U(1_000_000, 0), estimated: none });
    // Its model has spent far past the bound: its one search is still made; a second is past its number.
    expect((await search("s1")).output).toEqual({ held: true });
    expect((await search("s2")).output).toEqual({ refused: WEB_REPLY_CAP });
  });

  it("the chain budget counts what settlement can take from the last call's room: a relay's next call is its last once that reaches it", async () => {
    const { owner, agent } = await owned("chain_room");
    await grant(db, owner.id, 100n * POINT);
    const relay = await mustCreateAgent(app, owner, { handle: "chain_room_two", name: "另一个", model: FREE, persona: "简短。" });
    const mia = await signUp(app, "chain_mia");
    const g = await group(app, owner, "chain", [mia, await signUp(app, "chain_ned")]);
    for (const id of [agent.id, relay.id]) expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: id })).status).toBe(201);
    await say(mia, g, "大家好");
    await db.tx(async (t) => {
      const poster = await lockAgent(t, relay.id, g);
      const text = `@${agent.handle} 查一下`;
      const message = await insertMessage(t, g, relay.id, "text", { text }, null, await mentionsAtSend(t, { id: g, type: "group" }, text));
      return triggerFromAgent(t, g, message, poster, null, app.deps.config, null);
    });
    const config = withTools({ maxPoints: 100 });
    const { port } = toolWorker(scriptedGateway(), toolbox(), config);
    const ticket = (await port.claimNext())!;
    expect(ticket.agentId).toBe(agent.id);
    const prepared = (await port.begin(ticket)) as Prepared;
    expect(isRunEnd(prepared)).toBe(false);
    const input = holdTokens([prepared.call.system, ...textsOf(prepared.call), JSON.stringify(TOOLS)], CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS;
    const first = callMax(input);
    // A chain budget a whole point above the first call's bound: the hold less the room never reaches it.
    const budget = (first / POINT + 1n) * POINT;
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { chainBudget: String(budget / POINT) })).status).toBe(200);
    const spent = U(Number(budget / 100n), 0);
    expect(costOf(spent)).toBeGreaterThan(first);
    expect(costOf(spent)).toBeLessThanOrEqual(await holdOf(ticket.id));
    const none = { inputChars: 0, outputChars: 0 };
    expect(await port.extend(ticket, spent, none, 1000)).toBe("final");
    expect(await port.extend(ticket, U(spent.inputTokens - 1, 0), none, 1000)).toBe("ok");
  });

  it("each tool round resending audio holds its billable tokens again", async () => {
    const gateway = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }]).reply("ok");
    const config = { ...app.deps.config, siteModels: app.deps.config.siteModels.map((m) => ({
      ...m, protocol: "openai_chat" as const, model: pick("hears", (e) => e.audioIn === true).id,
    })) };
    const { worker, port } = toolWorker(gateway, toolbox(), config);
    const extend = vi.spyOn(port, "extend");
    const { owner, conv } = await owned("clip");
    const upload = await app.inject({
      method: "POST", url: `/api/conversations/${conv}/attachments`,
      headers: { cookie: owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "a.wav", type: "audio/wav", data: wave(60) }]),
    });
    const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: upload.json().id, clientTxn: `tm${++txn}` });
    expect(sent.status).toBe(201);
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.map((c) => c.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio")).length)).toEqual([1, 1]);
    const [first, second] = gateway.calls;
    const text = [first!.system + LONGEST_FINAL_LINE, JSON.stringify(TOOLS), JSON.stringify(second!.steps)];
    expect(extend.mock.calls[0]![3]).toBeGreaterThanOrEqual(holdTokens(text, CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS + 1200);
  });

  it("three rounds are admitted once and settled once: one usage record, its tokens the rounds' sums, charged once; the run teaches the ratio nothing", async () => {
    const gateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50) })
      .callTools([{ name: "search", input: { query: "b" } }], { usage: U(1500, 60) })
      .reply("去吃川菜。", { usage: U(2000, 70) });
    const { worker } = toolWorker(gateway);
    // On the balance: on the day's 3 free points a reply offered tools holds room for a whole-context last call (about 11
    // points on this model) and gets one round only (money-blocking.test.ts).
    const { owner, conv } = await owned("sumup", PAID);
    await grant(db, owner.id, 20n * POINT);
    await say(owner, conv, "附近有什么好吃的？");
    expect(await worker.runOnce()).toBe(true);

    expect(gateway.calls).toHaveLength(3);
    expect(gateway.calls[0]!.tools).toEqual(TOOLS);
    const run = await runOf(owner.id);
    expect(run).toMatchObject({ status: "done", hold: "0", input_estimate: null });
    const total = plus(U(1000, 50), U(1500, 60), U(2000, 70));
    const cost = costOf(total).toString();
    expect(await recordsOf(run.id)).toEqual([{ input: total.inputTokens, output: total.outputTokens, estimated: false, source: "site", outcome: "done", cost, free: "0", balance: cost, forgiven: "0" }]);
    expect(await balanceOf(owner.id)).toBe(20n * POINT - BigInt(cost));
    expect((await db.query("select count(*)::int as n from token_ratios")).rows[0].n).toBe(0);
  });

  it("the hold for the next round is what the reply has cost so far and the most that round can cost", async () => {
    const gateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50) })
      .callTools([{ name: "search", input: { query: "b" } }], { usage: U(1500, 60) });
    const third = gateway.hang();
    const { worker } = toolWorker(gateway);
    const { owner, conv } = await owned("holder", PAID);
    await grant(db, owner.id, 20n * POINT);
    await say(owner, conv, "附近有什么好吃的？");
    const running = worker.runOnce();
    const call = await third.reached;
    const run = await runOf(owner.id);
    // The text of the call the hold is for — the conversation, the tools and both rounds — at its bytes, and what
    // providers add around tool definitions.
    expect(await holdOf(run.id)).toBe(costOf(plus(U(1000, 50), U(1500, 60))) + callMax(nextInput(call)));
    third.release("好。", { usage: U(2000, 70) });
    await running;
    expect(await holdOf(run.id)).toBe(0n);
  });

  it("maxPoints: once the reply has spent it, the next call is the last; while anything is left of it another round runs, whatever that could cost at its most", async () => {
    // Spent: the first round alone costs a point (1 000 × 100 + 900 × 1 000), the cap.
    const spent = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 900) }).reply("就这样。", { usage: U(1000, 100) });
    const { worker } = toolWorker(spent, toolbox(), withTools({ maxPoints: 1 }));
    const a = await owned("capped", PAID);
    await grant(db, a.owner.id, 20n * POINT);
    await say(a.owner, a.conv, "查一查");
    await worker.runOnce();
    expect(spent.calls).toHaveLength(2);
    expect(isFinal(spent.calls[1]!)).toBe(true);
    expect(await recordsOf((await runOf(a.owner.id)).id)).toMatchObject([{ cost: costOf(U(2000, 1000)).toString(), outcome: "done" }]);

    // Could pass it: one point spent of two, and the next round could cost more than the point left. It runs (in a long chat every
    // round could, by its bytes alone), and passes the cap by what it did cost; the call after it is the last.
    const could = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 900) })
      .callTools([{ name: "search", input: { query: "b" } }], { usage: U(1000, 950) })
      .reply("就这样。", { usage: U(1000, 50) });
    const second = toolWorker(could, toolbox(), withTools({ maxPoints: 2 }));
    const b = await owned("capped2", PAID);
    await grant(db, b.owner.id, 20n * POINT);
    await say(b.owner, b.conv, "查一查");
    await second.worker.runOnce();
    expect(could.calls).toHaveLength(3);
    expect(could.calls.map(isFinal)).toEqual([false, false, true]);
    const [record] = await recordsOf((await runOf(b.owner.id)).id);
    expect(record.balance).toBe(costOf(U(3000, 1900)).toString());
  });

  it("the last points of a day: a reply looks things up again and again while anything is left, whatever its next call could cost; the round that spends the last of them is followed by its last call; the day then shows nothing left, never less", async () => {
    const { owner, conv } = await owned("lastpoints");
    // One of the day's 3 free points is left: less than any one of its calls holds.
    await setFreeUsed(owner.id, 2n * POINT);
    const look = (n: number) => [{ name: "search", input: { query: `第${n}次` } }];
    const gateway = scriptedGateway()
      .callTools(look(1), { usage: U(1000, 300) })
      .callTools(look(2), { usage: U(1000, 300) })
      .callTools(look(3), { usage: U(1000, 300) })
      .reply("找到了。", { usage: U(1000, 300) });
    await say(owner, conv, "查一查");
    expect(await toolWorker(gateway).worker.runOnce()).toBe(true);
    // 0.4 a call: 0.4 and 0.8 spent leave something, 1.2 nothing.
    expect(gateway.calls.map(isFinal)).toEqual([false, false, false, true]);
    const run = await runOf(owner.id);
    expect(run).toMatchObject({ status: "done", hold: "0" });
    // What passed the day is the site's: two calls at most, the third that found the last 0.2 and the last one.
    expect(await recordsOf(run.id)).toMatchObject([{ cost: "1600000", free: "1000000", balance: "0", forgiven: "600000" }]);
    expect(await freeUsed(owner.id)).toBe("3000000");
    expect(await balanceOf(owner.id)).toBe(0n);
    await say(owner, conv, "再查一查");
    expect(await toolWorker(gateway).worker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(4);
    expect(await runOf(owner.id)).toMatchObject({ status: "failed", error: "no_quota" });
  });

  it("the last points of a day: a reply searches the web while it has anything left, whatever its own next calls hold of the day; each search is charged from what is really left", async () => {
    const cities = ["北京", "上海"];
    // What is left, the price of a search, the searches: a dear model whose calls may cost some 15 points each and a search at 13, then
    // two searches at 1, the second of which has only the last of 2 points.
    let i = 0;
    for (const [model, left, price, searches] of [[DEAR_FREE, 40n, 13n, 2], [DEAR_FREE, 20n, 13n, 1], [DEAR, 40n, 13n, 2], [FREE, 2n, 1n, 2], [PAID, 2n, 1n, 2]] as const) {
      const where = `${model.id}, ${left} left`;
      const { owner, conv } = await owned(`lastsearch${i++}`, model);
      const config: Config = { ...withTools({ maxPoints: 1000, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(price * POINT) } }), freeDailyMicro: 100n * POINT };
      const free = model === FREE || model === DEAR_FREE;
      const dear = model === DEAR || model === DEAR_FREE;
      await setFreeUsed(owner.id, free ? (100n - left) * POINT : 100n * POINT);
      if (!free) await grant(db, owner.id, left * POINT);
      const told: unknown[] = [];
      const box = webBox();
      const listening: Toolbox = { ...box, run: async (...args) => {
        const out = await box.run(...args);
        told.push(out.output);
        return out;
      } };
      const gateway = cities.slice(0, searches).reduce((g, city) => g.callTools([{ name: SEARCH_WEB, input: { query: `${city} 天气` } }], { usage: U(1000, 300) }), scriptedGateway()).reply("都是晴天。", { usage: U(1000, 300) });
      await say(owner, conv, `北京和上海天气怎么样？${"想问问你。".repeat(dear ? 1500 : 1)}`);
      expect(await toolWorker(gateway, listening, config).worker.runOnce()).toBe(true);
      expect([where, told]).toEqual([where, Array(searches).fill({ held: true })]);
      // A call costs 1.3 of the dear model and 0.4 of the others: with 2 left the second search has the last 0.2, and only the last call
      // passes them.
      const cost = dear ? BigInt(searches + 1) * 1_300_000n + BigInt(searches) * 13n * POINT : 2_400_000n;
      const passed = dear ? 0n : 400_000n;
      expect([where, await recordsOf((await runOf(owner.id)).id)]).toMatchObject([where, [
        free ? { cost: `${cost}`, free: `${cost - passed}`, balance: "0", forgiven: `${passed}` } : { cost: `${cost}`, free: "0", balance: `${cost}`, forgiven: "0" },
      ]]);
    }
  });

  it("a search the engine does not answer gives back what it took of the reply's own hold", async () => {
    const { owner, conv } = await owned("searchback");
    await setFreeUsed(owner.id, POINT);
    const config = withTools({ maxPoints: 100, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(POINT) } });
    const row = async (id: string) =>
      (await db.query<Record<"hold" | "over" | "web", string>>("select hold_micro::text as hold, hold_over_micro::text as over, web_micro::text as web from agent_runs where id = $1", [id])).rows[0]!;
    let during: Awaited<ReturnType<typeof row>> | undefined;
    const { port } = toolWorker(scriptedGateway(), { ...webBox(), run: async (scope) => {
      const pre = await scope.holdSearch!();
      if (typeof pre === "string") return { output: { refused: pre } };
      during = await row(scope.id);
      await recordSearch(db, pre, { answered: false }, 1_000_000_000n);
      return { output: { held: true } };
    } }, config);
    await say(owner, conv, "北京天气怎么样？");
    const ticket = (await port.claimNext())!;
    expect(isRunEnd(await port.begin(ticket))).toBe(false);
    const before = await row(ticket.id);
    // More than the 2 points left is held for its calls: all of them promised, the rest over.
    expect([BigInt(before.over) > 0n, BigInt(before.hold) - BigInt(before.over)]).toEqual([true, 2n * POINT]);
    const spent = { usage: U(1000, 300), estimated: { inputChars: 0, outputChars: 0 } };
    expect((await port.tool(ticket, { id: "s1", name: SEARCH_WEB, input: { query: "北京 天气" } }, new AbortController().signal, undefined, spent)).output).toEqual({ held: true });
    expect(during).toEqual({ hold: `${BigInt(before.hold) + POINT}`, over: `${BigInt(before.over) + POINT}`, web: `${POINT}` });
    expect(await row(ticket.id)).toEqual(before);
  });

  it("the review's case: 6 points of balance, six searches of 3 000 weight each — the next call is held at its own most, every step it carries, above what is left, and may call tools again: something is left; the reply is charged in full, nothing forgiven", async () => {
    const six = Array.from({ length: 6 }, (_, i) => ({ name: "search", input: { query: `第${i}家` } }));
    const gateway = scriptedGateway().callTools(six, { usage: U(1200, 100) });
    const last = gateway.hang();
    const { worker } = toolWorker(gateway, toolbox(() => ({ output: "川".repeat(3000), activity: "search" })));
    const { owner, conv } = await owned("sixpoints", PAID);
    await grant(db, owner.id, 6n * POINT);
    await say(owner, conv, "附近有什么好吃的？");
    const running = worker.runOnce();
    const call = await last.reached;
    expect(isFinal(call)).toBe(false);
    const run = await runOf(owner.id);
    const spent = costOf(U(1200, 100));
    const ordinary = callMax(holdTokens([gateway.calls[0]!.system, ...textsOf(call)], CONTEXT, MAX_OUT));
    const most = callMax(nextInput(call));
    // An ordinary call's most would fit what is left; this call's own does not — it is held all the same.
    expect(spent + ordinary).toBeLessThan(6n * POINT);
    expect(spent + most).toBeGreaterThan(6n * POINT);
    expect(await holdOf(run.id)).toBe(spent + most);
    last.release("川菜馆有六家。", { usage: U(19_500, 300) });
    await running;
    const total = plus(U(1200, 100), U(19_500, 300));
    const cost = costOf(total);
    expect(cost).toBe(2_470_000n);
    expect(await recordsOf(run.id)).toEqual([
      { input: total.inputTokens, output: total.outputTokens, estimated: false, source: "site", outcome: "done", cost: cost.toString(), free: "0", balance: cost.toString(), forgiven: "0" },
    ]);
    expect(await balanceOf(owner.id)).toBe(6n * POINT - cost);
    expect(await holdOf(run.id)).toBe(0n);
  });

  it("the dearest model, at the default limits: six searches and four file reads of 3 000 weight, then the next call held at its own most; reported, nothing is forgiven; unreported, at most what its output estimate passes its output limit by", async () => {
    const box: Toolbox = {
      offer: () => ({ tools: [SEARCH, READ], perTool: { search: 6, read_file: 4 }, kinds: { search: "search", read_file: "file" } }),
      run: async (_run, call) => ({ output: "川".repeat(3000), activity: call.name === "read_file" ? "file" : "search" }),
    };
    const ten = [
      ...Array.from({ length: 6 }, (_, i) => ({ name: "search", input: { query: `第${i}家` } })),
      ...Array.from({ length: 4 }, (_, i) => ({ name: "read_file", input: { name: `菜单${i}.txt` } })),
    ];

    // Every round reported: the last call's real cost (32 000 tokens in, its whole output) is within its hold.
    const reported = scriptedGateway().callTools(ten, { usage: U(2000, 300) });
    const last = reported.hang();
    const a = await owned("dearreported", DEAR);
    await grant(db, a.owner.id, 60n * POINT);
    await say(a.owner, a.conv, "附近有什么好吃的？");
    const running = toolWorker(reported, box).worker.runOnce();
    const call = await last.reached;
    expect(isFinal(call)).toBe(false);
    const run = await runOf(a.owner.id);
    const spent = 2000n * 1000n + 300n * 1000n;
    expect(await holdOf(run.id)).toBe(spent + dearMax(nextInput(call, 100_000, 4096)));
    last.release("答案。", { usage: U(32_000, 4096) });
    await running;
    const cost = ((2000n + 32_000n) * 1000n + (300n + 4096n) * 1000n).toString();
    expect(await recordsOf(run.id)).toMatchObject([{ estimated: false, cost, balance: cost, forgiven: "0" }]);

    // The last call reported nothing: it is settled on its estimate. Its input's estimate is at most its bytes, which
    // the hold counts; only its output's (`weight`, not tokens) can pass what is held for it, its output limit — by
    // 904 000 here, which the input's estimate, about 62 000 tokens under its bytes, more than makes up: nothing is
    // forgiven.
    const text = "答".repeat(5000);
    const unreported = scriptedGateway().callTools(ten, { usage: U(2000, 300) }).reply(text, { usage: null });
    const b = await owned("dearestimated", DEAR);
    await grant(db, b.owner.id, 60n * POINT);
    await say(b.owner, b.conv, "附近有什么好吃的？");
    expect(await toolWorker(unreported, box).worker.runOnce()).toBe(true);
    const [record] = await recordsOf((await runOf(b.owner.id)).id);
    expect(record).toMatchObject({ estimated: true });
    expect(BigInt(Math.max(0, estimateTokens(text) - 4096)) * 1000n).toBe(904_000n);
    expect(record.forgiven).toBe("0");
  });

  it("the dearest model, a later call that reported nothing and wrote far past its output limit (a long Latin answer, a small input): what its estimate passes its hold by — its output's estimate over the limit, less what its input's estimate is under its bytes — is forgiven, exactly", async () => {
    const gateway = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }], { usage: U(2000, 300) });
    const last = gateway.hang();
    const { owner, conv } = await owned("dearlatin", DEAR);
    await grant(db, owner.id, 60n * POINT);
    await say(owner, conv, "附近有什么好吃的？");
    const running = toolWorker(gateway).worker.runOnce();
    const call = await last.reached;
    expect(isFinal(call)).toBe(false);
    const run = await runOf(owner.id);
    // Held for it: what the first round cost, and the most this call can send at its bytes and its whole output.
    const hold = (2000n + 300n) * 1000n + dearMax(nextInput(call, 100_000, 4096));
    expect(await holdOf(run.id)).toBe(hold);
    // (30 000 letters: what its input's estimate is under its bytes grew with the own conversation's fixed sentences, user test of
    // 2026-12-04; the output's overshoot must still pass it.)
    const text = "a".repeat(30_000);
    last.release(text, { usage: null });
    await running;

    const [record] = await recordsOf(run.id);
    expect(record).toMatchObject({ estimated: true, source: "site" });
    // Settled on the first round's report and this call's estimate: its input (the conversation, the tools and the
    // step it carried, in weight) and what it wrote — 10 000 tokens by weight, 5 904 past its output limit.
    const input = estimateTokens(call.system) + textsOf(call).reduce((n, t) => n + estimateTokens(t), 0) + estimateTokens(JSON.stringify(call.tools) + JSON.stringify(call.steps));
    expect([record.input, record.output]).toEqual([2000 + input, 300 + estimateTokens(text)]);
    const cost = BigInt(record.input + record.output) * 1000n;
    expect(record.cost).toBe(cost.toString());
    // Charged up to the hold; what passes it is forgiven, and it is less than the output's overshoot alone.
    const forgiven = cost - hold;
    expect(forgiven).toBeGreaterThan(0n);
    expect(forgiven).toBeLessThan(BigInt(estimateTokens(text) - 4096) * 1000n);
    expect(record).toMatchObject({ balance: hold.toString(), forgiven: forgiven.toString() });
    expect(await holdOf(run.id)).toBe(0n);
  });

  it("a hold is never lowered: whatever extend answers — another round or the last call — the run holds at least what it held before", async () => {
    const { port } = toolWorker(scriptedGateway());
    const { owner, conv } = await owned("neverlower", PAID);
    await grant(db, owner.id, 10n * POINT);
    await say(owner, conv, "你好");
    const ticket = (await port.claimNext())!;
    const prepared = (await port.begin(ticket)) as Prepared;
    expect(isRunEnd(prepared)).toBe(false);
    // Admission holds the call's text and the tools' definitions at their bytes, and what providers add around them.
    const admitted = callMax(holdTokens([prepared.call.system, ...textsOf(prepared.call), JSON.stringify(TOOLS)], CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS);
    expect(await holdOf(ticket.id)).toBe(admitted);

    const none = { inputChars: 0, outputChars: 0 };
    // What is left of the balance, the run's own hold added back, stays 10 points throughout (nothing else runs).
    const steps: Array<{ spent: ReturnType<typeof U>; next: number; answer: "ok" | "final" | "stop"; hold: (before: bigint) => bigint }> = [
      // A next call cheaper than the hold: another round, the hold kept as it is (not lowered to what was asked).
      { spent: U(100, 10), next: 100, answer: "ok", hold: (before) => before },
      // Within what is left: raised.
      { spent: U(100, 10), next: 60_000, answer: "ok", hold: () => costOf(U(100, 10)) + callMax(60_000) },
      // Cheap again: kept.
      { spent: U(100, 10), next: 100, answer: "ok", hold: (before) => before },
      // Past what is left, while something is left after what was spent: another round, held at its own most, above it.
      { spent: U(1000, 100), next: 95_000, answer: "ok", hold: () => costOf(U(1000, 100)) + callMax(95_000) },
      // Spent exactly what is left: the last call all the same — a reply that has started is never refused for money —,
      // held at what was spent and its most, past what is left.
      { spent: U(0, 10_000), next: 100, answer: "final", hold: () => costOf(U(0, 10_000)) + callMax(100) },
      // Spent a hundred micro-points less: another round, although it holds over; what it asks is below the hold, which is kept.
      { spent: U(9, 9_999), next: 100, answer: "ok", hold: (before) => before },
    ];
    for (const [i, step] of steps.entries()) {
      const before = await holdOf(ticket.id);
      const answer = await port.extend(ticket, step.spent, none, step.next);
      const after = await holdOf(ticket.id);
      expect({ i, answer, after }).toEqual({ i, answer: step.answer, after: step.hold(before) });
      expect(after).toBeGreaterThanOrEqual(before);
    }
  });

  it("two replies of one owner extending at the same moment cannot both be promised the same headroom: the account's lock lets one through, and the other holds the rest over; both go on until each has spent what the other is not promised", async () => {
    const owner = await signUp(app, "twins");
    const first = await mustCreateAgent(app, owner, { model: PAID, persona: "简短地回答。" });
    const second = await mustCreateAgent(app, owner, { model: PAID, persona: "简短地回答。" });
    await grant(db, owner.id, 8n * POINT);
    await say(owner, first.conversationId, "你好");
    await say(owner, second.conversationId, "你好");
    const { port } = toolWorker(scriptedGateway());
    const tickets = [(await port.claimNext())!, (await port.claimNext())!];
    for (const t of tickets) expect(isRunEnd(await port.begin(t))).toBe(false);
    const holds = await Promise.all(tickets.map((t) => holdOf(t.id)));
    // Each asks for 5.2 points: what is left after both admissions holds one such raise, not two.
    const spent = U(1000, 100);
    const wanted = costOf(spent) + callMax(40_000);
    expect(wanted).toBe(5_200_000n);
    expect(wanted).toBeLessThanOrEqual(8n * POINT - holds[1]!);
    expect(wanted).toBeLessThanOrEqual(8n * POINT - holds[0]!);
    expect(2n * wanted).toBeGreaterThan(8n * POINT);

    // Both wait on the owner's account row (the second behind the first), so both have read nothing yet when the first
    // goes on.
    const holder = await db.pool.connect();
    let answers: string[];
    try {
      await holder.query("begin");
      await holder.query("select 1 from accounts where principal_id = $1 for update", [owner.id]);
      const extending = Promise.all(tickets.map((t) => port.extend(t, spent, { inputChars: 0, outputChars: 0 }, 40_000)));
      await vi.waitFor(
        async () =>
          expect(
            (
              await db.query<{ n: number }>(
                "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%from accounts where principal_id = $1 for update%'",
              )
            ).rows[0]!.n,
          ).toBe(2),
        { timeout: 5_000 },
      );
      await holder.query("commit");
      answers = await extending;
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(answers).toEqual(["ok", "ok"]);
    // Both are held at what they asked, and promised the 8 points between them: 5.2 and 2.8, the rest of the second over.
    expect(await Promise.all(tickets.map((t) => holdOf(t.id)))).toEqual([wanted, wanted]);
    const overOf = async (id: string) => BigInt((await db.query<{ o: string }>("select hold_over_micro::text as o from agent_runs where id = $1", [id])).rows[0]!.o);
    const overs = await Promise.all(tickets.map((t) => overOf(t.id)));
    expect([...overs].sort()).toEqual([0n, 2n * wanted - 8n * POINT]);
    // The one with less goes on until it has spent its 2.8, never a point of the other's 5.2.
    const second2 = tickets[overs.findIndex((o) => o > 0n)]!;
    const none = { inputChars: 0, outputChars: 0 };
    expect(costOf(U(28_000, 0))).toBe(8n * POINT - wanted);
    expect(await port.extend(second2, U(27_999, 0), none, 100)).toBe("ok");
    expect(await port.extend(second2, U(28_000, 0), none, 100)).toBe("final");
  });

  it("the free allowance, less left than the next call's own most: another round, its most and the renewed room for a last call held; the last of it spent, the last call, made within the room the reply kept for it from its admission (its hold is not raised); the allowance spent with a balance there, the reply goes on, on the balance (Q1); with nothing left of either, the last call all the same", async () => {
    const hits = "川".repeat(3000);
    const two = [
      { name: "search", input: { query: "a" } },
      { name: "search", input: { query: "b" } },
    ];
    // Someone else's spending leaves `left` of the day's 3 free points while the first round's tools run; the reply's
    // hold then (its admission's) is kept in `held`.
    const held: bigint[] = [];
    const leaving = (ownerId: string, left: bigint) => async (): Promise<ToolOutcome> => {
      await setFreeUsed(ownerId, 3n * POINT - left);
      held.push(await holdOf((await runOf(ownerId)).id));
      return { output: hits, activity: "search" };
    };

    // 2 points left: an ordinary call's most would fit, this call's own most (its two steps) does not. Something is left: another round.
    const leave = 2n * POINT;
    const w = await owned("headwindow");
    const windowGateway = scriptedGateway().callTools(two, { usage: U(1000, 50) });
    const last = windowGateway.hang();
    await say(w.owner, w.conv, "查一查");
    const running = toolWorker(windowGateway, toolbox(leaving(w.owner.id, leave))).worker.runOnce();
    const call = await last.reached;
    expect(isFinal(call)).toBe(false);
    const run = await runOf(w.owner.id);
    const spent = costOf(U(1000, 50));
    const ordinary = callMax(holdTokens([windowGateway.calls[0]!.system, ...textsOf(call)], CONTEXT, MAX_OUT));
    const most = callMax(nextInput(call));
    expect(spent + ordinary).toBeLessThanOrEqual(leave);
    expect(spent + most).toBeGreaterThan(leave);
    // Its admission held its first call and room for a last call after one more round (README "Metering", The free
    // allowance's room: the first call's input and what one round can bring back — 6 searches of at most 3 × 3 000 bytes
    // and 200 of framing, 6 bytes an output token, 300 — at most the whole context): the last call fits in it.
    const firstInput = holdTokens([windowGateway.calls[0]!.system, ...textsOf(windowGateway.calls[0]!), JSON.stringify(TOOLS)], CONTEXT, MAX_OUT) + TOOL_PREAMBLE_TOKENS;
    const firstCall = callMax(firstInput);
    const growth = 6 * (3 * app.deps.config.tools.resultMaxWeight + 200) + 6 * MAX_OUT + 300;
    const lastCallRoom = callMax(Math.min(firstInput + growth, CONTEXT - MAX_OUT + TOOL_PREAMBLE_TOKENS));
    expect([...new Set(held)]).toEqual([firstCall + lastCallRoom]);
    expect(spent + most).toBeLessThanOrEqual(held[0]!);
    // The room is renewed for the call after this one: this call's input and what one round can add.
    expect(await holdOf(run.id)).toBe(spent + most + callMax(Math.min(nextInput(call) + growth, CONTEXT - MAX_OUT + TOOL_PREAMBLE_TOKENS)));
    last.release("就这两家。", { usage: U(3000, 100) });
    await running;
    const cost = costOf(plus(U(1000, 50), U(3000, 100)));
    expect(await recordsOf(run.id)).toMatchObject([{ cost: cost.toString(), free: cost.toString(), balance: "0", forgiven: "0" }]);
    expect(await freeUsed(w.owner.id)).toBe((3n * POINT - leave + cost).toString());

    // Its first round spends the one point there is: the last call, within the room kept for it since its admission.
    const end = await owned("headend");
    await setFreeUsed(end.owner.id, 2n * POINT);
    const endGateway = scriptedGateway().callTools(two, { usage: U(1000, 900) });
    const ending = endGateway.hang();
    await say(end.owner, end.conv, "查一查");
    let admitted = 0n;
    const endRunning = toolWorker(endGateway, toolbox(async () => {
      admitted = await holdOf((await runOf(end.owner.id)).id);
      return { output: hits, activity: "search" };
    })).worker.runOnce();
    const endCall = await ending.reached;
    expect(isFinal(endCall)).toBe(true);
    expect(costOf(U(1000, 900)) + callMax(nextInput(endCall))).toBeLessThanOrEqual(admitted);
    expect(await holdOf((await runOf(end.owner.id)).id)).toBe(admitted);
    ending.release("就这两家。", { usage: U(3000, 100) });
    await endRunning;
    expect(await recordsOf((await runOf(end.owner.id)).id)).toMatchObject([{ free: "1000000", balance: "0", forgiven: costOf(U(3000, 100)).toString() }]);

    // The allowance spent while the tools ran, a balance there: the two pots together still cover the next round, so it is
    // an ordinary one, not the last (Q1: the allowance first, then the balance, mid-reply too), and it answers. What it
    // wrote before its tool was its acknowledgement, posted then; the answer follows it. It is charged on the balance.
    const dear = await owned("headstop");
    await grant(db, dear.owner.id, 20n * POINT);
    const stopGateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 500), text: "我先查一下。" })
      .reply("就这样。", { usage: U(500, 100) });
    await say(dear.owner, dear.conv, "查一查");
    expect(await toolWorker(stopGateway, toolbox(leaving(dear.owner.id, 0n))).worker.runOnce()).toBe(true);
    expect(stopGateway.calls).toHaveLength(2);
    expect(isFinal(stopGateway.calls[1]!)).toBe(false);
    const dearRun = await runOf(dear.owner.id);
    expect(dearRun).toMatchObject({ status: "done", hold: "0" });
    const replies = (await api(app, dear.owner, "GET", `/api/conversations/${dear.conv}/messages`)).json.messages.filter((m: any) => m.senderId === dear.agent.id);
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({ text: "我先查一下。", ack: true });
    expect(replies[1]).toMatchObject({ text: "就这样。" });
    expect(replies[1].truncated ?? false).toBe(false);
    const dearCost = costOf(U(1000, 500)) + costOf(U(500, 100));
    expect(await recordsOf(dearRun.id)).toMatchObject([{ cost: dearCost.toString(), free: "0", balance: dearCost.toString(), forgiven: "0" }]);
    expect(await freeUsed(dear.owner.id)).toBe("3000000");
    expect(await balanceOf(dear.owner.id)).toBe(20n * POINT - dearCost);

    // A cheap first round, nothing written: the last call answers all the same.
    const mute = await owned("headmute");
    const muteGateway = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }], { usage: U(10, 1) }).reply("好。", { usage: U(10, 1) });
    await say(mute.owner, mute.conv, "查一查");
    expect(await toolWorker(muteGateway, toolbox(leaving(mute.owner.id, 0n))).worker.runOnce()).toBe(true);
    expect(muteGateway.calls).toHaveLength(2);
    expect(await runOf(mute.owner.id)).toMatchObject({ status: "done", error: null, hold: "0" });
    expect(await freeUsed(mute.owner.id)).toBe("3000000");
  });

  it("a later round the upstream refuses (400): the ordinary call that follows is held at its own most on top of what was spent, and the hold is not lowered for it", async () => {
    const gateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50) })
      .fail("provider_unavailable", { status: 400 });
    const plain = gateway.hang();
    const { worker } = toolWorker(gateway, toolbox(() => ({ output: "川".repeat(3000), activity: "search" })));
    const { owner, conv } = await owned("plainhold", PAID);
    await grant(db, owner.id, 20n * POINT);
    await say(owner, conv, "查一查");
    const running = worker.runOnce();
    const call = await plain.reached;
    expect(call).not.toHaveProperty("tools");
    expect(call).not.toHaveProperty("steps");
    const run = await runOf(owner.id);
    const spent = costOf(U(1000, 50));
    // Held for the second round (its step of 3 000 weight): more than the ordinary call's most, and kept.
    const second = gateway.calls[1]!;
    const ordinary = callMax(holdTokens([call.system, ...textsOf(call)], CONTEXT, MAX_OUT));
    expect(spent + callMax(nextInput(second))).toBeGreaterThan(spent + ordinary);
    expect(await holdOf(run.id)).toBe(spent + callMax(nextInput(second)));
    plain.release("不查也能说：川菜。", { usage: U(800, 20) });
    await running;
    const cost = costOf(plus(U(1000, 50), U(800, 20))).toString();
    expect(await recordsOf(run.id)).toMatchObject([{ estimated: false, cost, balance: cost, forgiven: "0" }]);
  });

  it("nothing is reserved against the owner's number for others' use: a reply whose one call could cost far more than it is admitted and made while use is below it; once use has reached it the next call reaches nothing, its sender is told, and the group nothing", async () => {
    const owner = await signUp(app, "budgetowner");
    const member = await signUp(app, "budgetmember");
    const g = await group(app, owner, "饭搭子", [member, await signUp(app, "budgetthird")]);
    // A paid model and a balance of 20 points; the owner's number one point, which not even its one call could be held within.
    const agent = await mustCreateAgent(app, owner, { handle: "chef", name: "chef", model: PAID, persona: "简短地回答。" });
    await grant(db, owner.id, 20n * POINT);
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "1" })).status).toBe(200);
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [g, agent.id]);
    const gateway = scriptedGateway().reply("面馆。", { usage: U(8000, 1200) });
    const { worker } = toolWorker(gateway);
    await say(member, g, "@chef 附近有什么好吃的？");
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(1);
    expect(await runOf(owner.id)).toMatchObject({ status: "done", hold: "0" });
    // Charged what it used, past the number: nothing was cut for it.
    const use = (await api(app, owner, "GET", "/api/me/others-use")).json;
    expect([Number(use.used) > 1, use.reached]).toEqual([true, true]);
    // Reached: the next call is refused where it is made — no call of the model — and its sender reads why on their message.
    const sent = await api(app, member, "POST", `/api/conversations/${g}/messages`, { text: "@chef 再问一次？", clientTxn: "tlm-again" });
    expect(sent.json.message.refused).toEqual([{ agentId: agent.id, reason: "others_limit" }]);
    expect(await worker.runOnce()).toBe(false);
    expect(gateway.calls).toHaveLength(1);
    expect((await db.query("select 1 from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'others_limit_reached'", [g])).rowCount).toBe(0);
  });

  it("stopped during its third round, which reported nothing: the first two rounds' reported tokens, their hidden reasoning in them, are charged; the third's estimate is added; the raised hold is released", async () => {
    const gateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 900), reasoning: "想".repeat(50) })
      .callTools([{ name: "search", input: { query: "b" } }], { usage: U(1500, 950), reasoning: "再想".repeat(30) });
    const third = gateway.hangAfter("我查到了一些，");
    const { port, worker } = toolWorker(gateway);
    const { owner, conv } = await owned("stopthird", PAID);
    await grant(db, owner.id, 20n * POINT);
    await say(owner, conv, "附近有什么好吃的？");
    const running = worker.runOnce();
    const call = await third.reached;
    expect(isFinal(call)).toBe(false);
    const run = await runOf(owner.id);
    expect(await holdOf(run.id)).toBe(costOf(plus(U(1000, 900), U(1500, 950))) + callMax(nextInput(call)));
    port.requestStop(run.id);
    await running;

    // Round 3's estimate: the conversation, the tools and both steps it carried; what it wrote before the stop.
    const thirdInput = estimateTokens(call.system) + textsOf(call).reduce((n, t) => n + estimateTokens(t), 0) + estimateTokens(JSON.stringify(TOOLS) + JSON.stringify(call.steps));
    const tokens = { input: 1000 + 1500 + thirdInput, output: 900 + 950 + estimateTokens("我查到了一些，") };
    const cost = costOf(U(tokens.input, tokens.output)).toString();
    expect(await recordsOf(run.id)).toEqual([{ ...tokens, estimated: true, source: "site", outcome: "stopped", cost, free: "0", balance: cost, forgiven: "0" }]);
    expect(await runOf(owner.id)).toMatchObject({ status: "stopped", hold: "0" });
  });

  it("a raised hold is released by every other ending of the tool phase too: a later round's failure, the reply's time running out, the service closing", async () => {
    // A later round fails (502): settled on the round that completed, failed.
    const failing = scriptedGateway()
      .callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50) })
      .fail("provider_unavailable", { status: 502 });
    const a = await owned("endfailed", PAID);
    await grant(db, a.owner.id, 20n * POINT);
    await say(a.owner, a.conv, "查一查");
    expect(await toolWorker(failing, toolbox()).worker.runOnce()).toBe(true);
    const failedRun = await runOf(a.owner.id);
    expect(failedRun).toMatchObject({ status: "failed", error: "provider_unavailable", hold: "0" });
    const failedCost = costOf(U(1000, 50)).toString();
    expect(await recordsOf(failedRun.id)).toMatchObject([{ input: 1000, output: 50, estimated: false, outcome: "failed", cost: failedCost, balance: failedCost }]);

    // The reply's time (TOOLS.runTimeoutMs) runs out in its second round: what it wrote before its tool was its
    // acknowledgement, posted then, and it wrote nothing after it — failed as a reply that timed out having said nothing;
    // settled on the first round's usage and the second's estimate, of which nothing had come: only the first round is charged.
    const slow = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50), text: "我先查一下。" });
    const hung = slow.hang();
    const b = await owned("endtimeout", PAID);
    await grant(db, b.owner.id, 20n * POINT);
    await say(b.owner, b.conv, "查一查");
    const timing = toolWorker(slow, toolbox(), withTools({ runTimeoutMs: 1_000 })).worker.runOnce();
    await hung.reached;
    const raised = await holdOf((await runOf(b.owner.id)).id);
    expect(raised).toBeGreaterThan(costOf(U(1000, 50)));
    await timing;
    const timedOut = await runOf(b.owner.id);
    expect(timedOut).toMatchObject({ status: "failed", error: "took_too_long", hold: "0" });
    const said = (await api(app, b.owner, "GET", `/api/conversations/${b.conv}/messages`)).json.messages.filter((m: any) => m.senderId === b.agent.id);
    expect(said).toMatchObject([{ text: "我先查一下。", ack: true }]);
    const [timedRecord] = await recordsOf(timedOut.id);
    expect(timedRecord).toMatchObject({ estimated: true, outcome: "failed", balance: costOf(U(1000, 50)).toString() });
    expect(BigInt(timedRecord.forgiven)).toBe(costOf(U(timedRecord.input - 1000, 0)));
    expect(timedRecord.input).toBeGreaterThan(1000);
    expect(timedRecord.output).toBe(50);

    // The service closes during the second round: the run is released as recovery releases one — nothing charged.
    const closing = scriptedGateway().callTools([{ name: "search", input: { query: "a" } }], { usage: U(1000, 50) });
    const open = closing.hang();
    const c = await owned("endclosing", PAID);
    await grant(db, c.owner.id, 20n * POINT);
    await say(c.owner, c.conv, "查一查");
    const { worker } = toolWorker(closing, toolbox());
    const closed = worker.runOnce();
    await open.reached;
    const closingRun = await runOf(c.owner.id);
    expect(await holdOf(closingRun.id)).toBeGreaterThan(costOf(U(1000, 50)));
    await worker.stop();
    await closed;
    expect(await runOf(c.owner.id)).toMatchObject({ status: "failed", error: "provider_unavailable", hold: "0" });
    expect(await recordsOf(closingRun.id)).toMatchObject([{ cost: "0", balance: "0" }]);
    expect(await balanceOf(c.owner.id)).toBe(20n * POINT);
  });

  it("a crashed run with a raised hold is swept after 2 × max(AGENT_RUN_TIMEOUT_MS, TOOLS.runTimeoutMs) + MODEL_CALL_CEILING_MS + 1 minute, and its hold released", async () => {
    // 2 × max(120 000, 300 000) + 1 800 000 + 60 000 = 2 460 000 ms: 41 minutes — no live call, however long it thinks, is that old.
    expect(staleAfterMs(app.deps.config)).toBe(2_460_000);
    expect(staleAfterMs({ agentRunTimeoutMs: 600_000, tools: { runTimeoutMs: 300_000 }, modelCallCeilingMs: 900_000 })).toBe(2 * 600_000 + 900_000 + 60_000);

    const { port } = toolWorker(scriptedGateway());
    const { owner, conv } = await owned("crashed", PAID);
    await grant(db, owner.id, 20n * POINT);
    await say(owner, conv, "你好");
    const ticket = (await port.claimNext())!;
    const prepared = await port.begin(ticket);
    expect(isRunEnd(prepared)).toBe(false);
    expect((prepared as Prepared).tools).toEqual(TOOLS);
    const admitted = await holdOf(ticket.id);
    // Raised as a reply between its rounds raises it: what one round cost and the most the next can cost.
    expect(await port.extend(ticket, U(1000, 100), { inputChars: 0, outputChars: 0 }, 6000)).toBe("ok");
    expect(await holdOf(ticket.id)).toBe(costOf(U(1000, 100)) + callMax(6000));
    expect(await holdOf(ticket.id)).not.toBe(admitted);

    const age = (minutes: number) => db.query("update agent_runs set started_at = now() - make_interval(mins => $2) where id = $1", [ticket.id, minutes]);
    await age(40);
    expect(await app.staleRunSweep.run()).toBe(0);
    await age(42);
    expect(await app.staleRunSweep.run()).toBe(1);
    expect(await runOf(owner.id)).toMatchObject({ status: "failed", error: "provider_unavailable", hold: "0" });
    expect(await recordsOf(ticket.id)).toMatchObject([{ cost: "0", free: "0", balance: "0" }]);
    expect(await freeUsed(owner.id)).toBe("0");
  });

  it("a provider's model: nothing held, nothing charged, and the loop still bounded by its rounds", async () => {
    const owner = await signUp(app, "ownmodel");
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "mine" }] }))).json;
    const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: provider.id, model: "mine" }, persona: "简短地回答。" });
    const gateway = scriptedGateway();
    for (let i = 0; i < 8; i++) gateway.callTools([{ name: "search", input: { query: `第${i}次` } }], { usage: U(100_000, 1000) });
    const last = gateway.hang();
    const { worker } = toolWorker(gateway);
    await say(owner, agent.conversationId, "查到底");
    const running = worker.runOnce();
    const call = await last.reached;
    expect(isFinal(call)).toBe(true);
    const run = await runOf(owner.id);
    expect(await holdOf(run.id)).toBe(0n);
    last.release("够了。", { usage: U(100_000, 1000) });
    await running;
    expect(gateway.calls).toHaveLength(9);
    expect(await recordsOf(run.id)).toMatchObject([{ source: "provider", cost: "0", free: "0", balance: "0", input: 900_000, output: 9000 }]);
  });

  it("a provider's model in an others' lane: extend answers ok while the owner's number leaves room (its own nominal count in it), final once others' use reaches it — nothing held, its owner's account never waited on", async () => {
    const owner = await signUp(app, "ownbudget");
    const member = await signUp(app, "ownbudgetmember");
    const g = await group(app, owner, "饭搭子", [member, await signUp(app, "ownbudgetthird")]);
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "mine" }] }))).json;
    const model = { source: "provider", providerId: provider.id as string, model: "mine" } as const;
    // Someone else's call, in the others' lane; the owner's number seven points: the reply's own chain counts six (the nominal of
    // a reply on the owner's own key), so one point is left.
    const agent = await mustCreateAgent(app, owner, { handle: "ownchef", name: "ownchef", model, persona: "简短地回答。" });
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "7" })).status).toBe(200);
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [g, agent.id]);
    await grant(db, owner.id, 20n * POINT);
    await say(member, g, "@ownchef 附近有什么好吃的？");
    const { port } = toolWorker(scriptedGateway());
    const ticket = (await port.claimNext())!;
    expect(isRunEnd(await port.begin(ticket))).toBe(false);
    const none = { inputChars: 0, outputChars: 0 };
    // However much the reply has used and its next call could send: it costs nothing.
    const extend = async () => {
      // Someone holds the owner's account row: nothing here waits on it.
      const holder = await db.pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select 1 from accounts where principal_id = $1 for update", [owner.id]);
        return await Promise.race([
          port.extend(ticket, U(100_000, 1000), none, 99_000),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("extend waited on the owner's account")), 3_000)),
        ]);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
    };

    // However much it has used (its model costs nothing): another round while the number leaves room.
    expect(await extend()).toBe("ok");
    expect(await holdOf(ticket.id)).toBe(0n);
    // Others' use reaches the number meanwhile (a reply settled for a point): the next call is the last.
    await paidReply(db, { agentId: agent.id, ownerId: owner.id, conversationId: g, lane: "others", micro: POINT });
    expect(await extend()).toBe("final");
    expect(await holdOf(ticket.id)).toBe(0n);
  });

  it("TOOLS.enabled false: no reply is offered tools, whatever the port could offer; the reply is one call, as before, and teaches the ratio", async () => {
    const gateway = scriptedGateway().reply("你好。", { usage: U(300, 10) });
    const { worker } = toolWorker(gateway, toolbox(), withTools({ enabled: false }));
    const { owner, conv } = await owned("notools");
    await say(owner, conv, "你好");
    await worker.runOnce();
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]).not.toHaveProperty("tools");
    expect(gateway.calls[0]).not.toHaveProperty("toolChoice");
    expect((await runOf(owner.id)).input_estimate).not.toBe(null);
  });
});

/**
 * What the own conversation's fixed sentences gained with the set-up's rules (user test of 2026-12-04, lane fix-onboard: the no-他/她
 * rule, the proposal's 称呼 and 关于你 lines, the persona about the Agent alone, the card never bare), in tokens, for these Agents
 * (memory on, no 称呼): the personas below were measured before it, so each is that much shorter now and leaves the conversation what it
 * left then. Measured on the text itself: the part between the proposal rule and the memory sentence, against what it was. And what came
 * after them all: what goes before any persona (CARE), the memory passage's words on what is never kept, the days of this week and the next
 * (measured as today's text has them: a date of two digits weighs more), and the sentence on older open matters.
 */
const SETUP_GROWTH = (() => {
  const text = systemPrompt({ name: "小", persona: "", ownerAppellation: null, memory: true }, { displayName: "x" }, new Date(), "normal", "UTC");
  const from = text.indexOf("主人没有这样要求时，不要写设定提议。") + "主人没有这样要求时，不要写设定提议。".length;
  const was = [
    "\n\n设定提议的写法：放在回复的最后，标记原样照写，整段只写一次，标记里面不要再写标记；简介和擅长领域两行可以省略。",
    "<af-intro>一句话简介，不超过40字</af-intro>",
    "<af-field>擅长领域，不超过20字</af-field>",
    "<af-persona>完整的人格设定正文</af-persona>",
    "主人会看到一张卡片。只有主人点了确认，这份设定才会生效；在那之前，不要说你的设定已经改好或已经生效。\n\n",
  ].join("\n");
  return estimateTokens(text.slice(from, text.indexOf("你有记忆："))) - estimateTokens(was) + estimateTokens(`\n\n${CARE}`) + estimateTokens(NEVER_KEPT) + estimateTokens(`\n${weeksAround(new Date(), "UTC")}`) + estimateTokens(`${OLD_MATTER}\n`);
})();

describe("the tools' definitions, and room for what they bring back, in the context plan", () => {
  /**
   * The system text's line saying the reply has no tools, with the line break before it: a reply offered tools is told
   * the tools' passage in its place (agents/runtime/prompt.ts `toolsPassage`), and before it the line of the language it
   * replies in (`REPLY_LANGUAGE`, lane prompt2: a reply offered tools only; lane lang: naming the language of the message answered, Chinese in these tests), so its plan is made with that text.
   */
  const NO_TOOLS_LINE = `\n${NO_TOOLS}`;
  const PASSAGE_LINES = `\n${REPLY_LANGUAGE_FOR.zh}\n${toolsPassage("own")}\n\n${DIAGRAM_LINE}`;
  /** `system` as a reply offered tools would have it. */
  const offered = (system: string, line = NO_TOOLS_LINE) => {
    expect(system.includes(line)).toBe(true);
    return system.replace(line, PASSAGE_LINES);
  };
  /** A toolbox offering `BIG`. */
  const big: Toolbox = { offer: () => ({ tools: [BIG], perTool: { search: 6 }, kinds: { search: "search" } }), run: async () => ({ output: { hits: [] }, activity: "search" }) };

  it("a small model whose system text leaves the conversation a few hundred tokens, too few beside 600 of tool definitions: no tools are offered, and the reply is one call, as one without tools", async () => {
    const owner = await signUp(app, "smallplan");
    const model = await smallModel(owner);
    // A persona that leaves the conversation about 465 tokens of the 8 192 − 2 048 (as the review's case: 10 % of what
    // the system text leaves is about that much).
    const agent = await mustCreateAgent(app, owner, { name: "小", model, persona: "简".repeat(5120 - SETUP_GROWTH) });
    const gateway = scriptedGateway().reply("去吃川菜。", { usage: U(6000, 10) });
    await say(owner, agent.conversationId, "附近有什么好吃的？");
    expect(await toolWorker(gateway, big).worker.runOnce()).toBe(true);

    expect(gateway.calls).toHaveLength(1);
    const call = gateway.calls[0]!;
    expect(call).not.toHaveProperty("tools");
    expect(call).not.toHaveProperty("toolChoice");
    expect(textsOf(call)).toEqual(["附近有什么好吃的？"]);
    // What the system text leaves the conversation, and what the tools would leave of it.
    const definitions = estimateTokens(JSON.stringify([BIG]), TOOL_TEXT_FACTOR);
    // About 600 weight of JSON, planned at 1.5 tokens a weight.
    expect(definitions).toBeGreaterThan(840);
    expect(definitions).toBeLessThan(960);
    const room = contextBudget(8192, call.maxOutputTokens, { rest: call.system, passage: "" });
    expect(room).toBeGreaterThan(400);
    expect(room).toBeLessThan(530);
    // With the tools offered the system text would have the tools' passage in place of its line saying there are none.
    expect(contextBudget(8192, call.maxOutputTokens, { rest: offered(call.system, `\n${noTools("removed_for_room")}`), passage: "" }, 1, definitions + TOOL_PREAMBLE_TOKENS)).toBeLessThan(
      estimateTokens("附近有什么好吃的？"),
    );
    // Exactly a reply without tools: answered, and its estimate recorded for the ratio.
    expect(await runOf(owner.id)).toMatchObject({ status: "done" });
    expect((await runOf(owner.id)).input_estimate).not.toBe(null);
  });

  it("a model with room: the tools are offered and their reservation is taken from the conversation's plan — fewer older messages are shown than to the same conversation without tools; on a model this small the room for what the tools bring back is a third of what the conversation would get", async () => {
    const owner = await signUp(app, "roomyplan");
    const model = await smallModel(owner);
    const tooled = await mustCreateAgent(app, owner, { name: "甲", model, persona: "简短地回答。" });
    const plain = await mustCreateAgent(app, owner, { name: "乙", model, persona: "简短地回答。" });
    const short = await mustCreateAgent(app, owner, { name: "甲", model, persona: "简短地回答。" });
    // 24 older messages of 310 weight each, then the question: more than either plan holds.
    const older = Array.from({ length: 24 }, (_, i) => `${String(i).padStart(2, "0")}${"字".repeat(309)}`);
    for (const agent of [tooled, plain]) {
      for (const text of older) await say(owner, agent.conversationId, text);
      await say(owner, agent.conversationId, "附近有什么好吃的？");
    }
    const withBox = scriptedGateway().reply("好。");
    expect(await toolWorker(withBox, big).worker.runOnce()).toBe(true);
    const without = scriptedGateway().reply("好。");
    expect(await toolWorker(without, null).worker.runOnce()).toBe(true);
    const [a, b] = [withBox.calls[0]!, without.calls[0]!];
    expect(a.tools).toEqual([BIG]);
    expect(b).not.toHaveProperty("tools");
    expect(a.system).not.toBe(b.system);
    // The same weight but for the line saying there are no tools, which only the reply offered none is told.
    expect(a.system).not.toContain(NO_TOOLS_LINE);
    expect(estimateTokens(a.system)).toBe(estimateTokens(offered(b.system)));

    await say(owner, short.conversationId, "附近有什么好吃的？");
    const all = scriptedGateway().reply("好。");
    expect(await toolWorker(all, big).worker.runOnce()).toBe(true);
    const complete = all.calls[0]!;
    expect(complete.tools).toEqual([BIG]);
    expect(textsOf(complete)).toHaveLength(1);
    // Only the long histories leave anything out. Both say so, even the one without tools. The
    // toolbox here offers a test tool, not search_messages, so neither line offers a way to look back.
    const gap = withHistory({ rest: "", text: "", passage: "" }, null, true, false).text;
    expect([complete, a, b].map((call) => call.system.endsWith(gap))).toEqual([false, true, true]);
    expect(estimateTokens(a.system.slice(0, -gap.length))).toBe(estimateTokens(complete.system));

    // The newest message, then older ones, newest first, while they fit what the plan leaves them. Reserved: the
    // definitions and what providers add around them; the last call's line; and room for what the tools bring back —
    // two results of `resultMaxWeight`, but at most a third of what the plan would give the conversation beside the
    // definitions. Only the line accounting for the
    // missing messages changes that third, with the same definitions and the same output limit.
    const definitions = estimateTokens(JSON.stringify([BIG]), TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
    const conversation = contextBudget(8192, a.maxOutputTokens, { rest: a.system, passage: "" }, 1, definitions);
    const results = Math.min(Math.ceil(2 * app.deps.config.tools.resultMaxWeight * TOOL_TEXT_FACTOR), Math.floor(conversation / 3));
    const full = contextBudget(8192, complete.maxOutputTokens, { rest: complete.system, passage: "" }, 1, definitions);
    expect(complete.maxOutputTokens).toBe(a.maxOutputTokens);
    // The line about the missing messages belongs to the system, before taking the third for results (a third of it, rounded either way).
    expect([3, 4]).toContain(Math.floor(full / 3) - results);
    expect(results).toBeGreaterThan(700);
    expect(results).toBeLessThan(1100);
    const reserved = definitions + estimateTokens(`\n\n${LONGEST_FINAL_LINE}`) + results;
    const shown = (budget: number) => 1 + Math.min(older.length, Math.floor((budget - estimateTokens("附近有什么好吃的？")) / 310));
    const plans = [contextBudget(8192, b.maxOutputTokens, { rest: b.system, passage: "" }), contextBudget(8192, a.maxOutputTokens, { rest: a.system, passage: "" }, 1, reserved)];
    expect([textsOf(b).length, textsOf(a).length]).toEqual(plans.map(shown));
    // 14 older messages and 5 (one more of each before CARE, two before the set-up's heavier fixed sentences, one before the line on the guide): the definitions and the
    // results' room are planned at 1.5 tokens a weight.
    expect([textsOf(b).length, textsOf(a).length]).toEqual([14, 5]);
    expect(textsOf(a).at(-1)).toBe("附近有什么好吃的？");
    expect(textsOf(a)).toEqual(textsOf(b).slice(9));
  });

  it("a long conversation that fills its plan, on the meter model: room is kept for what the tools bring back — fewer older messages are shown, a result of 3 000 weight goes back whole, and one result does not end the tool phase", async () => {
    // A system text of about 5 000 tokens, the search tool's definition, a context of 100 000; older messages of 3 000
    // weight fill what the definitions alone left the conversation to within about 200 tokens (the review's case: the
    // conversation filling its plan).
    // Keep this on the same narrow boundary: shorten the fixture by the language line and
    // the two sentences added in the tools passage, including their line breaks.
    const action = estimateTokens(toolsPassage("own").split("\n")[0]! + "\n") + estimateTokens(`\n${GUIDE_WHEN}`);
    const { owner, conv } = await owned("fullplan", PAID, { persona: "简".repeat(4480 - SETUP_GROWTH - action - estimateTokens(`\n${REPLY_LANGUAGE_FOR.zh}`) - estimateTokens(`\n\n${DIAGRAM_LINE}`)) });
    await grant(db, owner.id, 100n * POINT);
    // 32 older messages of 3 000 weight each, then the question: more than either plan holds.
    const older = Array.from({ length: 32 }, (_, i) => `${String(i).padStart(2, "0")}${"字".repeat(2999)}`);
    for (const text of older) await say(owner, conv, text);
    const question = "附近有什么好吃的？";
    await say(owner, conv, question);
    const hits = "川".repeat(3000);
    const gateway = scriptedGateway()
      .callTools([{ name: "search", input: { query: "川菜" } }], { usage: U(1000, 50) })
      .reply("川菜馆有一家。", { usage: U(1000, 20) });
    expect(await toolWorker(gateway, toolbox(() => ({ output: hits, activity: "search" }))).worker.runOnce()).toBe(true);

    expect(gateway.calls).toHaveLength(2);
    const [first, second] = gateway.calls as [ModelCall, ModelCall];
    expect(first.tools).toEqual(TOOLS);
    const system = { rest: first.system, passage: "" };
    const definitions = estimateTokens(JSON.stringify(TOOLS), TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
    const conversation = contextBudget(CONTEXT, MAX_OUT, system, 1, definitions);
    const results = Math.min(Math.ceil(2 * app.deps.config.tools.resultMaxWeight * TOOL_TEXT_FACTOR), Math.floor(conversation / 3));
    expect(results).toBe(9000);
    const reserved = definitions + estimateTokens(`\n\n${LONGEST_FINAL_LINE}`) + results;
    const shown = (budget: number) => 1 + Math.min(older.length, Math.floor((budget - estimateTokens(question)) / 3000));
    const planned = (texts: number) => estimateTokens(first.system) + estimateTokens(question) + (texts - 1) * 3000;
    const framing = estimateTokens(JSON.stringify(TOOLS), TOOL_TEXT_FACTOR) + estimateTokens(`\n\n${LONGEST_FINAL_LINE}`) + TOOL_PREAMBLE_TOKENS;
    // Before: the definitions alone reserved, 28 older messages shown, and the rounds left what the context leaves
    // beside the output limit, less its headroom, that input, the definitions, the line and the 400 — less than nothing:
    // the result went back as the mark alone, and the next call was the last.
    const before = shown(conversation);
    expect(Math.floor((CONTEXT - MAX_OUT) * (1 - CONTEXT_HEADROOM)) - planned(before) - framing).toBeLessThan(0);
    // Now: the line and two results' worth are kept out of the conversation's plan too, and the rounds have what the
    // plan's limit (the system text, the reservation, the conversation's budget) leaves: at least those two results.
    const budget = contextBudget(CONTEXT, MAX_OUT, system, 1, reserved);
    const after = shown(budget);
    expect([before, after]).toEqual([29, 26]);
    expect(estimateTokens(first.system) + reserved + budget - planned(after) - framing).toBeGreaterThanOrEqual(results);
    expect(textsOf(first)).toHaveLength(after);
    expect(textsOf(first).at(-1)).toBe(question);
    // The result went back whole, and the second call was another round, not the last.
    expect(isFinal(second)).toBe(false);
    expect(second.tools).toEqual(TOOLS);
    expect(second.steps?.map((s) => s.results.map((r) => r.output))).toEqual([[hits]]);
    expect(await runOf(owner.id)).toMatchObject({ status: "done", hold: "0" });
  });

  it("the plan's limit the rounds fill (ToolRun.limit): the system text, the reservation, and what the conversation may take before a group's cap — so the rounds get the room kept for results and what the conversation left unused; in a group, where a third of the cap is kept, the context beyond the cap too", async () => {
    const { port } = toolWorker(scriptedGateway());
    const lineTokens = estimateTokens(`\n\n${LONGEST_FINAL_LINE}`);
    const definitions = estimateTokens(JSON.stringify(TOOLS), TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
    /** What `prepared` was planned with, with the conversation's room capped at `cap` (a group's). */
    const planOf = (prepared: Prepared, cap: number | null, maxOut = MAX_OUT) => {
      const system = { rest: prepared.call.system, passage: "" };
      const capped = (n: number) => (cap === null ? n : Math.min(n, cap));
      const results = Math.min(Math.ceil(2 * app.deps.config.tools.resultMaxWeight * TOOL_TEXT_FACTOR), Math.floor(capped(contextBudget(CONTEXT, maxOut, system, 1, definitions)) / 3));
      const reserved = definitions + lineTokens + results;
      const whole = contextBudget(CONTEXT, maxOut, system, 1, reserved);
      const toolRun = prepared.toolRun!;
      expect(toolRun.limit).toBe(estimateTokens(prepared.call.system) + reserved + whole);
      // The rounds' room: the results' share, and what the conversation (the planned input less the system text) left
      // unused of what it may take — give or take the token the line and the definitions round to apart.
      const room = toolRun.limit - toolRun.planned - estimateTokens(JSON.stringify(TOOLS), TOOL_TEXT_FACTOR) - lineTokens - TOOL_PREAMBLE_TOKENS;
      const unused = whole - (toolRun.planned - estimateTokens(prepared.call.system));
      expect(room - (results + unused)).toBeGreaterThanOrEqual(0);
      expect(room - (results + unused)).toBeLessThanOrEqual(1);
      return { results, whole };
    };

    // Its own conversation: two results' worth.
    const a = await owned("limitown", PAID);
    await grant(db, a.owner.id, 20n * POINT);
    await say(a.owner, a.conv, "附近有什么好吃的？");
    const own = (await port.begin((await port.claimNext())!)) as Prepared;
    expect(isRunEnd(own)).toBe(false);
    expect(planOf(own, null).results).toBe(9000);

    // In a group: a third of its cap (12 000) is kept, and the rounds may go past the cap, as far as the context allows.
    const owner = await signUp(app, "limitgroup");
    const member = await signUp(app, "limitmember");
    const g = await group(app, owner, "饭搭子", [member, await signUp(app, "limitthird")]);
    const agent = await mustCreateAgent(app, owner, { handle: "limitchef", name: "limitchef", model: PAID, persona: "简短地回答。" });
    await grant(db, owner.id, 20n * POINT);
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [g, agent.id]);
    await say(member, g, "@limitchef 附近有什么好吃的？");
    const inGroup = (await port.begin((await port.claimNext())!)) as Prepared;
    expect(isRunEnd(inGroup)).toBe(false);
    const cap = app.deps.config.agentGroupContextTokens;
    expect(cap).toBe(12_000);
    // A member's call (lane `others`): its output is the model's own (MAX_OUT), as the owner's own reply's is.
    const plan = planOf(inGroup, cap);
    expect(plan.results).toBe(4000);
    expect(plan.whole).toBeGreaterThan(cap);
  });

  it("a model too small for the definitions and the room for what the tools bring back, though it has room for the definitions alone: no tools are offered, and the reply is one call, as one without tools", async () => {
    const owner = await signUp(app, "smallresults");
    const model = await smallModel(owner);
    // A persona that leaves the conversation about 260 tokens beside the search tool's definitions: enough for the
    // newest message's 200 alone, not once the line and a third of it for results are kept too. (Planned with the
    // system text a reply offered tools has: the tools' passage in place of its line saying there are none.)
    const agent = await mustCreateAgent(app, owner, { name: "小", model, persona: "简".repeat(4892 - SETUP_GROWTH + estimateTokens(NO_TOOLS_LINE) - estimateTokens(PASSAGE_LINES)) });
    const question = `附近有什么好吃的？${"我想吃辣的。".repeat(40)}`;
    const gateway = scriptedGateway().reply("去吃川菜。", { usage: U(6000, 10) });
    await say(owner, agent.conversationId, question);
    expect(await toolWorker(gateway).worker.runOnce()).toBe(true);

    expect(gateway.calls).toHaveLength(1);
    const call = gateway.calls[0]!;
    expect(call).not.toHaveProperty("tools");
    expect(call).not.toHaveProperty("toolChoice");
    expect(textsOf(call)).toEqual([question]);
    // What the conversation would get beside the definitions (enough: at least the 200 a call needs), and beside the
    // definitions, the line and the room for results (not enough).
    expect(estimateTokens(question)).toBeGreaterThan(200);
    const system = { rest: offered(call.system, `\n${noTools("removed_for_room")}`), passage: "" };
    const definitions = estimateTokens(JSON.stringify(TOOLS), TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
    const conversation = contextBudget(8192, call.maxOutputTokens, system, 1, definitions);
    expect(conversation).toBeGreaterThanOrEqual(200);
    const results = Math.min(Math.ceil(2 * app.deps.config.tools.resultMaxWeight * TOOL_TEXT_FACTOR), Math.floor(conversation / 3));
    expect(contextBudget(8192, call.maxOutputTokens, system, 1, definitions + estimateTokens(`\n\n${LONGEST_FINAL_LINE}`) + results)).toBeLessThan(200);
    // Exactly a reply without tools: answered, and its estimate recorded for the ratio.
    expect(await runOf(owner.id)).toMatchObject({ status: "done" });
    expect((await runOf(owner.id)).input_estimate).not.toBe(null);
  });
});
