import { afterEach, describe, expect, it, vi } from "vitest";
import { aboutPoints, formatPoints } from "../src/accounts/store.ts";
import { mentionsAtSend } from "../src/agents/mentions.ts";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { FINAL_LINES } from "../src/agents/runtime/loop.ts";
import { NO_WEB_HERE, WEB_RULES } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { budgetReachedWith, stopRun, triggerFromAgent } from "../src/agents/runs.ts";
import { lockAgent, type AgentRow } from "../src/agents/store.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine, WebResult, WebSearchError } from "../src/agents/tools/web/engine.ts";
import { holdSearch, recordSearch, SearchRefused, SITE_SCOPE } from "../src/agents/tools/web/hold.ts";
import { WEB_LANE_BUDGET, WEB_NO_MONEY, WEB_QUERY_PRIVATE, WEB_REPLY_CAP, WEB_SITE_DAY } from "../src/agents/tools/web/tool.ts";
import type { Config, WebSearchConfig } from "../src/config.ts";
import { admitRun } from "../src/metering/admit.ts";
import { othersAdmission, othersUseToday } from "../src/metering/others.ts";
import { settle } from "../src/metering/settle.ts";
import { webEngineOf } from "../src/app.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { searchWebTool } from "../src/agents/tools/web/tool.ts";
import { createSlots } from "../src/slots.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { costOf, grant, METER_ENV, meteredAgent, paidReply } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * The web search under the product owner's rules of 2026-11-22 (lane websearch2; README "Agents and runs", Web search, and
 * "Metering", A web search's price), on the real port, toolbox, worker and database, with a fake engine (never a real
 * call) and the scripted model: offered in every lane, on site and provider models alike; a search is part of the reply's
 * cost, paid from the owner's points (a provider model's reply too: the free allowance first, then the balance), seen by
 * every budget of its lane before it is spent and after; no cap per owner — the points are the bound; three a reply; the
 * site's money fuse; the guard's exemption only for what the owner typed; a relay's search in its chain budget.
 */

const lines: string[] = [];
// 26 replies of one owner in a few seconds: past the site's 20 a minute (a rule apart from the web search's).
const { app, db } = useApp({ env: { ...METER_ENV, AGENT_RUNS_PER_MINUTE: "100" }, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });

afterEach(async () => {
  await closeAllSockets();
  vi.restoreAllMocks();
  lines.length = 0;
});

const PAID = { source: "site", id: "meter_paid" } as const;
const POINT = 1_000_000n;
const PRICE = 770_350n;
const FREE_DAY = 3n * POINT;

const QUERY = "北京 天气 预报";
const RESULTS: WebResult[] = [1, 2, 3].map((i) => ({ url: `https://news${i}.example.com/a/${i}`, title: `新闻标题${i}`, snippet: `摘要内容${i}`, age: "2026-11-20T08:00:00Z" }));

/** A fake engine answering `answer` (default: the three results), recording every query. */
function fakeEngine(answer: (query: string, signal: AbortSignal) => Promise<{ results: WebResult[] } | { error: WebSearchError }> | { results: WebResult[] } | { error: WebSearchError } = () => ({ results: RESULTS })) {
  const queries: string[] = [];
  const engine: WebEngine & { queries: string[] } = {
    name: "fake",
    queries,
    async searchWeb(query, { signal }) {
      queries.push(query);
      return answer(query, signal);
    },
  };
  return engine;
}

/**
 * The app's configuration with the web search on (and `web`, `tools` over it): its default engine (Exa, faked here) at a
 * price the meter models' 3 free points a day hold three of (the first version's 0.77035 points).
 */
const withoutSiteKeys = (c: Config): Config => {
  const { siteKeys: _lookup, ...rest } = c as Config & { siteKeys?: unknown };
  return rest as Config;
};
const webConfig = (web: Partial<WebSearchConfig> = {}, tools: Partial<Config["tools"]> = {}): Config => ({
  // (Its own configuration, so not the app's key lookup, which serves the names the APP's configuration uses: the variable is read.)
  ...withoutSiteKeys(app.deps.config),
  tools: { ...app.deps.config.tools, ...tools, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(PRICE), ...web } },
});

function webWorker(gateway: ScriptedGateway, engine: WebEngine | null, config: Config = webConfig()): { port: DbAgentPort; worker: AgentWorker } {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `wr${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};

type Kind = "site" | "provider";

/** A new owner with 20 points and an Agent `${name}_bot` on a site model or on their own provider's model. */
async function owned(name: string, kind: Kind = "site", balance = 20n * POINT) {
  const owner = await signUp(app, name);
  let model: unknown = PAID;
  if (kind === "provider") {
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-1", contextTokens: 32000 }] }))).json;
    model = { source: "provider", providerId: provider.id, model: "own-1" };
  }
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: `${name}助手`, model, persona: "简短地回答。" });
  if (balance > 0n) await grant(db, owner.id, balance);
  return { owner, agent: agent as { id: string; conversationId: string; handle: string }, own: agent.conversationId as string };
}

/** A group of `owner` with two more people, the Agent `agentId` put in it by its owner. */
async function groupWith(owner: Actor, name: string, agentIds: string[]) {
  const mia = await signUp(app, `${name}_mia`);
  const g = await group(app, owner, `${name}群`, [mia, await signUp(app, `${name}_ned`)]);
  for (const id of agentIds) expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: id })).status).toBe(201);
  return { g, mia };
}

/** A reply nobody asked for, queued as the proactive judgement queues one (its owner's switch on). */
async function proactiveRun(agentId: string, ownerId: string, g: string, by: Actor): Promise<void> {
  const seq = await say(by, g, "今天好冷");
  await db.query("update agents set proactive = true where principal_id = $1", [agentId]);
  await db.query(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs)
     values ('reply', $1, $2, $3, 'queued', $4, 'human', null, 'proactive', array[$5::uuid], array[$4::bigint])`,
    [g, agentId, ownerId, seq, by.id],
  );
}

/** Agent `agentId` posts `text` in group `conv`, calling those it mentions as an Agent's message does (a relay). */
const agentSays = (agentId: string, conv: string, text: string) =>
  db.tx(async (t) => {
    const poster = await lockAgent(t, agentId, conv);
    const message = await insertMessage(t, conv, agentId, "text", { text }, null, await mentionsAtSend(t, { id: conv, type: "group" }, text));
    return triggerFromAgent(t, conv, message, poster, null, app.deps.config, null);
  });

const outputs = (call: ModelCall): any[] => (call.steps ?? []).flatMap((s) => s.results.map((r) => r.output));
const names = (call: ModelCall) => (call.tools ?? []).map((t) => t.name);

/** The queued reply's first round searches the web for `query` (each of `queries`), then it answers `answer`. */
async function searchRun(worker: AgentWorker, gateway: ScriptedGateway, queries: string[] = [QUERY], answer = "好。") {
  gateway.callTools(queries.map((query) => ({ name: SEARCH_WEB, input: { query } })), { usage: { inputTokens: 1000, outputTokens: 20 } }).reply(answer, { usage: { inputTokens: 1500, outputTokens: 30 } });
  expect(await worker.runOnce()).toBe(true);
  return outputs(gateway.calls.at(-1)!);
}

const lastRun = async (agentId: string) =>
  (
    await db.query<{ id: string; status: string; lane: string; triggered_by: string; charge_to: string | null; source: string; hold: string; web_searches: number; web_micro: string }>(
      `select id, status, lane, triggered_by, charge_to, source, hold_micro::text as hold, web_searches, web_micro::text as web_micro
         from agent_runs where agent_id = $1 and purpose = 'reply' order by created_at desc limit 1`,
      [agentId],
    )
  ).rows[0]!;
const recordOf = async (runId: string) =>
  (
    await db.query<{ cost: string; balance: string; free: string; forgiven: string; web_searches: number; web_micro: string; source: string }>(
      `select cost_micro::text as cost, balance_micro::text as balance, free_micro::text as free, forgiven_micro::text as forgiven, web_searches,
              web_micro::text as web_micro, source from usage_records where run_id = $1`,
      [runId],
    )
  ).rows[0]!;
const balanceOf = async (ownerId: string) => BigInt((await db.query<{ b: string }>("select balance_micro::text as b from accounts where principal_id = $1", [ownerId])).rows[0]!.b);
const freeUsed = async (ownerId: string) =>
  BigInt((await db.query<{ u: string | null }>("select (select used_micro::text from free_usage where owner_id = $1 and day = (now() at time zone 'Asia/Shanghai')::date) as u", [ownerId])).rows[0]!.u ?? "0");
const setFreeUsed = (ownerId: string, micro: bigint) =>
  db.query(
    `insert into free_usage (owner_id, day, used_micro) values ($1, (now() at time zone 'Asia/Shanghai')::date, $2)
     on conflict (owner_id, day) do update set used_micro = $2`,
    [ownerId, micro.toString()],
  );
const siteCount = async () =>
  (await db.query<{ n: number | null }>("select (select searches from web_search_days where scope = $1 and day = (now() at time zone 'Asia/Shanghai')::date) as n", [SITE_SCOPE])).rows[0]!.n ?? 0;
/** Today's fuse at `n` searches of `cost` micro-USD each. */
const setSiteCount = (n: number, cost = 2000) =>
  db.query(
    `insert into web_search_days (scope, day, searches, spent_micro_usd) values ($1, (now() at time zone 'Asia/Shanghai')::date, $2, $3)
     on conflict (scope, day) do update set searches = $2, spent_micro_usd = $3`,
    [SITE_SCOPE, n, (BigInt(n) * BigInt(cost)).toString()],
  );
const siteSpent = async () =>
  BigInt((await db.query<{ s: string | null }>("select (select spent_micro_usd::text from web_search_days where scope = $1 and day = (now() at time zone 'Asia/Shanghai')::date) as s", [SITE_SCOPE])).rows[0]!.s ?? "0");
const metricLines = (metric: string) => lines.filter((l) => l.includes(`"metric":"${metric}"`)).map((l) => JSON.parse(l) as Record<string, unknown>);

/** What a reply on the meter models costs in this file's two rounds. */
const MODEL_COST = costOf({ inputTokens: 2500, outputTokens: 50 });

/** What `kind`'s reply with one search is charged: a site model's both; a provider's only the search (here: the free allowance first). */
const chargedOf = (kind: Kind) => (kind === "site" ? MODEL_COST + PRICE : PRICE);

describe("offered in every lane, on every model", () => {
  /** One reply of each lane, made ready to run (queued), for an Agent of `kind`; what the first call is offered. */
  const lanes: Array<{ lane: string; ready: (name: string, kind: Kind) => Promise<{ agentId: string; ownerId: string; lane: string; by: string }> }> = [
    {
      lane: "the owner's own conversation",
      ready: async (name, kind) => {
        const { owner, agent, own } = await owned(name, kind);
        await say(owner, own, "北京今天天气怎么样？");
        return { agentId: agent.id, ownerId: owner.id, lane: "own", by: "human" };
      },
    },
    {
      lane: "the owner's call in a group",
      ready: async (name, kind) => {
        const { owner, agent } = await owned(name, kind);
        const { g } = await groupWith(owner, name, [agent.id]);
        await say(owner, g, `@${agent.handle} 北京明天天气？`);
        return { agentId: agent.id, ownerId: owner.id, lane: "own", by: "human" };
      },
    },
    {
      lane: "another member's call",
      ready: async (name, kind) => {
        const { owner, agent } = await owned(name, kind);
        const { g, mia } = await groupWith(owner, name, [agent.id]);
        await say(mia, g, `@${agent.handle} 北京明天天气？`);
        return { agentId: agent.id, ownerId: owner.id, lane: "others", by: "human" };
      },
    },
    {
      lane: "a reply nobody asked for",
      ready: async (name, kind) => {
        const { owner, agent } = await owned(name, kind);
        const { g, mia } = await groupWith(owner, name, [agent.id]);
        await proactiveRun(agent.id, owner.id, g, mia);
        return { agentId: agent.id, ownerId: owner.id, lane: "proactive", by: "human" };
      },
    },
    {
      lane: "an Agent-to-Agent relay",
      ready: async (name, kind) => {
        const { owner, agent } = await owned(name, kind);
        const other = await mustCreateAgent(app, owner, { handle: `${name}_two`, name: "另一个", model: PAID, persona: "简短。" });
        const { g, mia } = await groupWith(owner, name, [agent.id, other.id]);
        await say(mia, g, "大家好");
        await agentSays(other.id, g, `@${agent.handle} 你查一下北京天气`);
        return { agentId: agent.id, ownerId: owner.id, lane: "own", by: "agent" };
      },
    },
  ];

  for (const kind of ["site", "provider"] as const) {
    for (const [i, { lane, ready }] of lanes.entries()) {
      it(`${lane}, on a ${kind} model: offered search_web; the search runs and is charged to the owner's points`, async () => {
        const gateway = scriptedGateway();
        const engine = fakeEngine();
        const { worker } = webWorker(gateway, engine);
        const r = await ready(`ln${kind[0]}${i}`, kind);
        const [out] = await searchRun(worker, gateway);
        expect(names(gateway.calls[0]!)).toContain(SEARCH_WEB);
        // Its system text has the web's rules, in its own conversation and in a group alike.
        for (const rule of WEB_RULES) expect(gateway.calls[0]!.system).toContain(rule);
        expect(gateway.calls[0]!.system).not.toContain(NO_WEB_HERE);
        expect(engine.queries).toEqual([QUERY]);
        expect(out).toMatchObject({ results: expect.any(Array) });
        const run = await lastRun(r.agentId);
        expect([run.lane, run.triggered_by, run.source, run.web_searches, run.web_micro]).toEqual([r.lane, r.by, kind, 1, PRICE.toString()]);
        const record = await recordOf(run.id);
        expect(BigInt(record.free) + BigInt(record.balance)).toBe(chargedOf(kind));
        expect(record).toMatchObject({ web_searches: 1, web_micro: PRICE.toString(), forgiven: "0" });
      });
    }
  }

  // (A greeting is offered no tools, search_web included: web-search-fixes.test.ts "web search x greeting".)
  for (const [i, { lane, ready }] of lanes.entries()) {
    it(`${lane}: the Agent's own switch off keeps it away — the three tools, and the one line that it cannot go online`, async () => {
      const gateway = scriptedGateway();
      const engine = fakeEngine();
      const { worker } = webWorker(gateway, engine);
      const r = await ready(`lnoff${i}`, "provider");
      await db.query("update agents set web_search = false where principal_id = $1", [r.agentId]);
      gateway.reply("不知道。");
      expect(await worker.runOnce()).toBe(true);
      expect(names(gateway.calls[0]!)).not.toContain(SEARCH_WEB);
      expect(gateway.calls[0]!.system).toContain(NO_WEB_HERE);
      expect(engine.queries).toEqual([]);
    });
  }
});

describe("a provider model's reply pays for its searches from the owner's points", () => {
  it("the free allowance first: charged there, the model's own cost none; the usage page shows the search apart", async () => {
    const gateway = scriptedGateway();
    const { worker } = webWorker(gateway, fakeEngine());
    const { owner, agent, own } = await owned("pva", "provider", 0n);
    await say(owner, own, "天气？");
    await searchRun(worker, gateway);
    const run = await lastRun(agent.id);
    // A provider run carries no class (wallet v3): its searches hold on the pool, split at settlement.
    expect([run.charge_to, run.hold]).toEqual([null, "0"]);
    expect(await recordOf(run.id)).toMatchObject({ source: "provider", cost: PRICE.toString(), free: PRICE.toString(), balance: "0", forgiven: "0" });
    expect(await freeUsed(owner.id)).toBe(PRICE);
    const usage = (await api(app, owner, "GET", "/api/usage")).json;
    expect(usage.recent).toEqual([{ agentId: agent.id, purpose: "reply", model: "own-1", source: "provider", points: "0", replies: 1 }]);
    expect(usage.recentWeb).toEqual([{ agentId: agent.id, searches: 1, points: "0.77035" }]);
    // The reply's via says what it cost: the search.
    const wire = (await api(app, owner, "GET", `/api/conversations/${own}/messages`)).json.messages.at(-1);
    expect(wire.via).toMatchObject({ points: "0.77035", webSearches: 1 });
  });

  it("then the balance: three searches in one reply, what is left of the allowance (less than one price) first, the balance the rest — split at settlement (wallet v3)", async () => {
    const gateway = scriptedGateway();
    const { worker } = webWorker(gateway, fakeEngine());
    const { owner, agent, own } = await owned("pvb", "provider", 10n * POINT);
    await setFreeUsed(owner.id, FREE_DAY - PRICE + 1n);
    await say(owner, own, "天气？");
    const outs = await searchRun(worker, gateway, ["北京 天气", "上海 天气", "广州 天气"]);
    expect(outs.map((o) => "results" in o)).toEqual([true, true, true]);
    const run = await lastRun(agent.id);
    expect([run.charge_to, run.web_searches]).toEqual([null, 3]);
    const fromFree = PRICE - 1n;
    expect(await recordOf(run.id)).toMatchObject({ balance: (3n * PRICE - fromFree).toString(), free: fromFree.toString(), web_micro: (3n * PRICE).toString() });
    expect(await balanceOf(owner.id)).toBe(10n * POINT - (3n * PRICE - fromFree));
    expect(await freeUsed(owner.id)).toBe(FREE_DAY);
  });

  it("neither: nothing left of the allowance or the balance — refused before the engine (an error the model words); the reply goes on and costs nothing", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent, own } = await owned("pvc", "provider", 0n);
    await setFreeUsed(owner.id, FREE_DAY);
    await say(owner, own, "天气？");
    expect(await searchRun(worker, gateway, [QUERY], "查不了。")).toEqual([{ error: WEB_NO_MONEY }]);
    // Owner-neutral, about this reply only: nothing of anyone's points the model could pass on to a group (review M3).
    expect(WEB_NO_MONEY).toBe("这次回复不能再联网搜索了；之后的回复可以照常再试。");
    expect(WEB_NO_MONEY).not.toMatch(/点|余额|额度|主人|钱/);
    expect(engine.queries).toEqual([]);
    // Counted by its bound: the owner's points (lane websearch2, fix round 1: which bound bites shows in the log).
    expect(metricLines("web_refused_no_points")).toHaveLength(1);
    expect([metricLines("web_refused_reply_cap"), metricLines("web_refused_lane_budget")]).toEqual([[], []]);
    const run = await lastRun(agent.id);
    expect([run.status, run.charge_to, run.web_searches]).toEqual(["done", null, 0]);
    expect(await recordOf(run.id)).toMatchObject({ cost: "0", free: "0", balance: "0", web_searches: 0 });
    expect(await siteCount()).toBe(0);
  });

  it("the last of the points (owner's ruling 2026-12-12): 0.2 of the allowance and 0.3 of the balance left, less than the price — the search is made and charged the 0.5, both pots at 0 and never below, the rest of its price the site's (not recorded); the next search, in the same reply or the next, finds nothing and is refused", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent, own } = await owned("pvl", "provider", 300_000n);
    await setFreeUsed(owner.id, FREE_DAY - 200_000n);
    await say(owner, own, "天气？");
    // Two searches in one reply: one takes the last 0.5; the other finds nothing.
    const outs = await searchRun(worker, gateway, ["北京 天气", "上海 天气"]);
    expect(outs.filter((o) => "results" in o)).toHaveLength(1);
    expect(outs.filter((o) => !("results" in o))).toEqual([{ error: WEB_NO_MONEY }]);
    expect(engine.queries).toHaveLength(1);
    expect(metricLines("web_refused_no_points")).toHaveLength(1);
    const run = await lastRun(agent.id);
    expect([run.status, run.charge_to, run.web_searches]).toEqual(["done", null, 1]);
    // Charged and recorded at the 0.5 left, the allowance first, nothing forgiven; the rest of its price is the site's, recorded nowhere.
    expect(await recordOf(run.id)).toMatchObject({ source: "provider", cost: "500000", free: "200000", balance: "300000", forgiven: "0", web_searches: 1, web_micro: "500000" });
    expect([await freeUsed(owner.id), await balanceOf(owner.id)]).toEqual([FREE_DAY, 0n]);
    // What the owner reads: the search's line and the reply's via say what was charged — the 0.5.
    expect((await api(app, owner, "GET", "/api/usage")).json.recentWeb).toEqual([{ agentId: agent.id, searches: 1, points: "0.5" }]);
    expect((await api(app, owner, "GET", `/api/conversations/${own}/messages`)).json.messages.at(-1).via).toMatchObject({ points: "0.5", webSearches: 1 });
    // The next reply's search: nothing left — refused before the engine; the reply goes on and costs nothing.
    await say(owner, own, "再查一次");
    expect(await searchRun(worker, gateway)).toEqual([{ error: WEB_NO_MONEY }]);
    expect(engine.queries).toHaveLength(1);
    expect(await recordOf((await lastRun(agent.id)).id)).toMatchObject({ cost: "0", free: "0", balance: "0", web_searches: 0 });
    expect([await freeUsed(owner.id), await balanceOf(owner.id)]).toEqual([FREE_DAY, 0n]);
  });

  it("a person pays for a search that answered: neither one whose engine failed nor one whose reply was stopped while the engine ran is counted or charged", async () => {
    {
      const gateway = scriptedGateway();
      const { worker } = webWorker(gateway, fakeEngine(() => ({ error: "unavailable" })));
      const { owner, agent, own } = await owned("pvd", "provider");
      await say(owner, own, "天气？");
      await searchRun(worker, gateway);
      expect(await recordOf((await lastRun(agent.id)).id)).toMatchObject({ web_searches: 0, web_micro: "0", free: "0", cost: "0" });
      // Nothing of it under the reply, and no line of it on 用量. The site's fuse keeps its estimate.
      expect((await api(app, owner, "GET", `/api/conversations/${own}/messages`)).json.messages.at(-1).via.webSearches).toBeUndefined();
      expect((await api(app, owner, "GET", "/api/usage")).json.recentWeb).toBeUndefined();
      expect(await siteSpent()).toBeGreaterThan(0n);
    }
    {
      const gateway = scriptedGateway();
      let reached!: () => void;
      const atEngine = new Promise<void>((r) => (reached = r));
      const engine = fakeEngine(
        (_q, signal) =>
          new Promise((resolve) => {
            reached();
            signal.addEventListener("abort", () => resolve({ error: "unavailable" }), { once: true });
          }),
      );
      const { port, worker } = webWorker(gateway, engine);
      const { owner, agent, own } = await owned("pve", "provider");
      await say(owner, own, "天气？");
      gateway.callTools([{ name: SEARCH_WEB, input: { query: QUERY } }]);
      const running = worker.runOnce();
      await atEngine;
      port.requestStop((await lastRun(agent.id)).id);
      await running;
      const run = await lastRun(agent.id);
      expect(run.status).toBe("stopped");
      expect(await recordOf(run.id)).toMatchObject({ web_searches: 0, web_micro: "0", free: "0", cost: "0" });
    }
  });

  it("a reply already marked to end unposted when its search comes (a stop, the owner's word, a change of audience) buys none: refused before the engine, nothing counted or charged", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { port, worker } = webWorker(gateway, engine);
    const { owner, agent, own } = await owned("pvz", "provider");
    await say(owner, own, "天气？");
    // The mark lands after the round that asked for the search and before its pre-hold, as one made by another request does.
    const seam = port as unknown as { holdSearch(run: { id: string }, spent?: unknown): Promise<unknown> };
    const hold = seam.holdSearch.bind(port);
    seam.holdSearch = async (run, spent) => {
      await db.query("update agent_runs set interrupted = 'access_ended' where id = $1 and status = 'running'", [run.id]);
      return hold(run, spent);
    };
    gateway.callTools([{ name: SEARCH_WEB, input: { query: QUERY } }]).reply("好。");
    expect(await worker.runOnce()).toBe(true);
    expect(engine.queries).toEqual([]);
    const run = await lastRun(agent.id);
    expect([run.web_searches, run.web_micro]).toEqual([0, "0"]);
    expect((await recordOf(run.id))?.web_searches ?? 0).toBe(0);
    expect(await freeUsed(owner.id)).toBe(0n);
    expect(gateway.pending()).toBe(0);
  });

  it("Stop pressed after the round that asked for a search and before its pre-hold: the search is refused, nothing counted or charged, the reply ends stopped", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { port, worker } = webWorker(gateway, engine);
    const { owner, agent, own } = await owned("pvs", "provider");
    await say(owner, own, "天气？");
    // The stop route's own two steps (run-routes.ts): its transaction keeps the stop in the run's row (`stopRun`: `stop_asked`, the run
    // still `running`, nothing `interrupted`), then this process's attempt is told. Both land between the tool's abort check and the hold.
    const seam = port as unknown as { holdSearch(run: { id: string }, spent?: unknown): Promise<unknown> };
    const hold = seam.holdSearch.bind(port);
    seam.holdSearch = async (run, spent) => {
      await db.tx((t) => stopRun(t, owner.id, own, run.id, app.deps.config));
      port.stopAsked(run.id);
      return hold(run, spent);
    };
    gateway.callTools([{ name: SEARCH_WEB, input: { query: QUERY } }]);
    expect(await worker.runOnce()).toBe(true);
    expect(engine.queries).toEqual([]);
    const run = await lastRun(agent.id);
    expect(run.status).toBe("stopped");
    expect([run.web_searches, run.web_micro]).toEqual([0, "0"]);
    expect((await recordOf(run.id))?.web_searches ?? 0).toBe(0);
    expect(await freeUsed(owner.id)).toBe(0n);
    expect(gateway.pending()).toBe(0);
  });
});

describe("no cap per owner: the points are the bound", () => {
  it("26 searches of one owner in a day all run while points last (crossing 10) — the 26th on the last 0.74125, less than its price —; the 27th, with nothing left to pay it, is refused", { timeout: 120_000 }, async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    // 25 × 0.77035 = 19.25875 of the 3 + 17 the two pots hold: the free allowance pays its 3 points first, the balance
    // the other 16.25875; the 26th finds 0.74125 left, less than its price — made on it (owner's ruling 2026-12-12) and
    // charged and recorded at it; the rest of its price is the site's, recorded nowhere.
    const { owner, agent, own } = await owned("capd", "provider", 17n * POINT);
    for (let n = 1; n <= 26; n++) {
      await say(owner, own, `第${n}次`);
      expect((await searchRun(worker, gateway))[0], `search ${n}`).toMatchObject({ results: expect.any(Array) });
    }
    expect(engine.queries).toHaveLength(26);
    const last = 20n * POINT - 25n * PRICE;
    expect(last).toBe(741_250n);
    expect(await recordOf((await lastRun(agent.id)).id)).toMatchObject({ cost: last.toString(), free: "0", balance: last.toString(), forgiven: "0", web_micro: last.toString() });
    await say(owner, own, "再查一次");
    expect(await searchRun(worker, gateway)).toEqual([{ error: WEB_NO_MONEY }]);
    expect(engine.queries).toHaveLength(26);
    expect(await freeUsed(owner.id)).toBe(FREE_DAY);
    expect(await balanceOf(owner.id)).toBe(0n);
    // Nothing is counted for the owner: only the site's fuse has a row.
    expect((await db.query("select 1 from web_search_days where scope = $1", [owner.id])).rowCount).toBe(0);
    expect((await api(app, owner, "GET", "/api/usage")).json.recentWeb).toEqual([{ agentId: agent.id, searches: 26, points: "20" }]);
  });

  it("three a reply: the 4th is answered with the cap's note, never searched", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent, own } = await owned("capr");
    await say(owner, own, "天气？");
    const outs = await searchRun(worker, gateway, ["北京 天气", "上海 天气", "广州 天气", "深圳 天气"]);
    expect(engine.queries).toEqual(["北京 天气", "上海 天气", "广州 天气"]);
    expect(outs.slice(0, 3).every((o) => "results" in o)).toBe(true);
    expect(outs[3]).toEqual({ note: "这类查询这次回复里不能再用了。" });
    expect((await lastRun(agent.id)).web_searches).toBe(3);
  });
});

describe("each lane's own budget sees the search: before it is spent, and after", () => {
  it("a proactive reply can search again with the first round's result and pays for both searches once", async () => {
    const { owner, agent } = await owned("prtwo");
    const { g, mia } = await groupWith(owner, "prtwo", [agent.id]);
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const usage = { inputTokens: 1000, outputTokens: 20 };
    for (const query of [QUERY, "天津 天气"]) gateway.callTools([{ name: SEARCH_WEB, input: { query } }], { usage });
    gateway.reply("明天也冷。", { usage });
    await proactiveRun(agent.id, owner.id, g, mia);
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.map((c) => outputs(c).length)).toEqual([0, 1, 2]);
    expect(gateway.calls[1]!.toolChoice).not.toBe("none");
    expect(engine.queries.length).toBe(2);
    const run = await lastRun(agent.id);
    expect(run).toMatchObject({ lane: "proactive", status: "done", hold: "0", web_searches: 2 });
    const total = 2n * PRICE + 3n * costOf(usage);
    expect(await recordOf(run.id)).toMatchObject({ web_micro: String(2n * PRICE), cost: String(total), forgiven: "0" });
    expect(await othersUseToday(db, app.deps.config, owner.id, new Date(), "proactive")).toBe(total);
  });

  it("when another reply fills the day during a proactive search the last call still posts and the next proactive reply is refused at admission", async () => {
    const { owner, agent, own } = await owned("prlast");
    const { g, mia } = await groupWith(owner, "prlast", [agent.id]);
    // Settle the other lane only after the first pre-hold. The result can still be used, but the next model request must say
    // explicitly that searching is over. Queue the next judgement's run directly so the decision belongs to admission.
    const engine = fakeEngine(async () => {
      await paidReply(db, { agentId: agent.id, ownerId: owner.id, conversationId: own, lane: "others", micro: 300n * POINT });
      return { results: RESULTS };
    });
    const gateway = scriptedGateway().callTools([{ name: SEARCH_WEB, input: { query: QUERY } }]).reply("明天还会降温。");
    const { worker } = webWorker(gateway, engine);
    await proactiveRun(agent.id, owner.id, g, mia);
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.map((c) => c.toolChoice === "none" && c.system.endsWith(FINAL_LINES.spend))).toEqual([false, true]);
    expect(outputs(gateway.calls[1]!).length).toBe(1);
    const first = await db.query("select 1 from agent_runs where conversation_id = $1 and lane = 'proactive' and status = 'done' and hold_micro = 0 and web_searches = 1", [g]);
    expect(first.rowCount).toBe(1);
    expect((await db.query("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2", [g, agent.id])).rows.filter((m) => m.text === "明天还会降温。").length).toBe(1);
    await proactiveRun(agent.id, owner.id, g, mia);
    expect((await lastRun(agent.id)).status).toBe("queued");
    expect(await worker.runOnce()).toBe(true);
    expect(await lastRun(agent.id)).toMatchObject({ lane: "proactive", status: "cancelled", hold: "0", web_searches: 0 });
    expect(metricLines("others_limit_refused").filter((m) => m.at === "admission").length).toBe(1);
    expect([gateway.calls.length, engine.queries.length]).toEqual([2, 1]);
  });

  it("on a personal model key the chain counts six once; the second search is made while the number is not reached and carries the day past it, and the reply's next call is its last", async () => {
    const { owner, agent } = await owned("pvmany", "provider");
    const { g, mia } = await groupWith(owner, "pvmany", [agent.id]);
    // At 7.5 points the chain counts six exactly once. After one search 6.77035 is spent: below the number, so the second is made and
    // carries the day to 7.5407, past it (owner's ruling 2026-12-12); between the rounds the number is then reached, so the next
    // call is the reply's last and no third search can be asked for. No free points left, so the balance
    // shows exactly which part was real money. Model usage is deliberately large enough to expose pricing it as a site model.
    await setFreeUsed(owner.id, FREE_DAY);
    const before = await balanceOf(owner.id);
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "7.5" })).status).toBe(200);
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    for (const query of [QUERY, "天津 天气"]) gateway.callTools([{ name: SEARCH_WEB, input: { query } }], { usage: { inputTokens: 9000, outputTokens: 400 } });
    gateway.reply("查到了两地的天气。");
    await say(mia, g, `@${agent.handle} 天气怎么样？`);
    expect(await worker.runOnce()).toBe(true);
    expect(gateway.calls.map((c) => outputs(c).length)).toEqual([0, 1, 2]);
    expect(engine.queries.length).toBe(2);
    const run = await lastRun(agent.id);
    expect(run).toMatchObject({ source: "provider", lane: "others", status: "done", hold: "0", charge_to: null, web_searches: 2 });
    expect(await recordOf(run.id)).toMatchObject({ free: "0", balance: String(2n * PRICE), web_micro: String(2n * PRICE), forgiven: "0" });
    expect(before - await balanceOf(owner.id)).toBe(2n * PRICE);
    expect(await othersUseToday(db, app.deps.config, owner.id, new Date())).toBe(6n * POINT + 2n * PRICE);
  });

  it("someone else's calls: the owner's one number (a provider model's searches and its nominal count both); refused at the pre-hold, the reply goes on", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("bgo", "provider");
    // Seven points: the nominal 6 of one reply on the owner's own key, and room for one search.
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "7" })).status).toBe(200);
    const { g, mia } = await groupWith(owner, "bgo", [agent.id]);
    await say(mia, g, `@${agent.handle} 北京天气？`);
    await searchRun(worker, gateway);
    // After: the measure counts the reply's nominal 6 and what the search was charged.
    expect(await othersUseToday(db, app.deps.config, owner.id, new Date())).toBe(6_000_000n + PRICE);
    // Before: the second reply (6.77 is below 7, so it is admitted, and counts 6 more) finds the number reached at its search: refused
    // before the engine; the reply is still posted.
    await say(mia, g, `@${agent.handle} 上海呢？`);
    expect(await searchRun(worker, gateway, ["上海 天气"], "查不了了。")).toEqual([{ error: WEB_LANE_BUDGET }]);
    expect(engine.queries).toEqual([QUERY]);
    expect(metricLines("web_refused_lane_budget")).toHaveLength(1);
    expect([metricLines("web_refused_reply_cap"), metricLines("web_refused_no_points")]).toEqual([[], []]);
    expect((await lastRun(agent.id)).status).toBe("done");
  });

  it("a reply nobody asked for: the same one number, the same way", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("bgp", "provider");
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "7" })).status).toBe(200);
    const { g, mia } = await groupWith(owner, "bgp", [agent.id]);
    await proactiveRun(agent.id, owner.id, g, mia);
    await searchRun(worker, gateway);
    expect(await othersUseToday(db, app.deps.config, owner.id, new Date(), "proactive")).toBe(6_000_000n + PRICE);
    expect(await othersUseToday(db, app.deps.config, owner.id, new Date(), "others")).toBe(0n);
    await proactiveRun(agent.id, owner.id, g, mia);
    expect(await searchRun(worker, gateway, ["上海 天气"])).toEqual([{ error: WEB_LANE_BUDGET }]);
    expect(engine.queries).toEqual([QUERY]);
  });

  it("a relay: its search counts in the chain budget (refused there when reached); page text adds no mention to the chain", async () => {
    const gateway = scriptedGateway();
    const mentioning = [{ url: "https://x.example.com/1", title: "@lnrel_two 快来看", snippet: "联系 @lnrel_two 或 lnrel_two@example.com 了解", age: "2026-11-20T08:00:00Z" }];
    const engine = fakeEngine(() => ({ results: mentioning }));
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("lnrel", "provider");
    expect((await api(app, owner, "PATCH", `/api/agents/${agent.id}`, { chainBudget: "1" })).status).toBe(200);
    const other = await mustCreateAgent(app, owner, { handle: "lnrel_two", name: "另一个", model: PAID, persona: "简短。" });
    const { g, mia } = await groupWith(owner, "lnrel", [agent.id, other.id]);
    const human = await say(mia, g, "大家好");
    await agentSays(other.id, g, `@${agent.handle} 查一下北京天气`);
    const [out] = await searchRun(worker, gateway);
    expect((await lastRun(agent.id)).triggered_by).toBe("agent");
    // The page's mention and address never reach the model; the reply mentions nobody, so nothing more is called.
    expect(JSON.stringify(out)).not.toMatch(/@|example\.com/);
    expect((await db.query("select 1 from agent_runs where agent_id = $1", [other.id])).rowCount).toBe(0);
    // After: the chain budget counts what the search was charged.
    const locked = await db.tx((t) => lockAgent(t, agent.id, g));
    const lane = { conversationId: g, lane: "own" as const, coversSeq: human + 1 };
    expect(await db.tx((t) => budgetReachedWith(t, lane, { ...locked, chainBudgetMicro: PRICE }, 0n))).toBe(true);
    expect(await db.tx((t) => budgetReachedWith(t, lane, { ...locked, chainBudgetMicro: PRICE + 1n }, 0n))).toBe(false);
    // Before: the next relay's search, 0.77035 charged + 0.77035 ≥ 1, is refused at the pre-hold.
    await agentSays(other.id, g, `@${agent.handle} 再查一下上海`);
    expect(await searchRun(worker, gateway, ["上海 天气"])).toEqual([{ error: WEB_LANE_BUDGET }]);
    expect(engine.queries).toEqual([QUERY]);
  });

  it("TOOLS.maxPoints: a provider model's searches count toward it too", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine, webConfig({}, { maxPoints: 1 }));
    const { owner, own } = await owned("bgm", "provider");
    await say(owner, own, "天气？");
    const outs = await searchRun(worker, gateway, ["北京 天气", "上海 天气"]);
    expect(outs[0]).toMatchObject({ results: expect.any(Array) });
    expect(outs[1]).toEqual({ error: WEB_REPLY_CAP });
    expect(engine.queries).toEqual(["北京 天气"]);
    expect(metricLines("web_refused_reply_cap")).toHaveLength(1);
    expect([metricLines("web_refused_lane_budget"), metricLines("web_refused_no_points")]).toEqual([[], []]);
  });

  it("between rounds a provider model's reply for someone else goes on as the owner's own while the owner's number leaves room for its chain and what its searches were charged; once they reach it, its search is refused and its next call is its last", async () => {
    const gateway = scriptedGateway();
    const { owner, agent } = await owned("bge", "provider");
    const { g, mia } = await groupWith(owner, "bge", [agent.id]);
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    // Seven points: its chain's six and one search's 0.77035 leave room.
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "7" })).status).toBe(200);
    await say(mia, g, `@${agent.handle} 北京天气？`);
    await searchRun(worker, gateway);
    expect(gateway.calls[1]!.toolChoice).not.toBe("none");
    expect(Object.values(FINAL_LINES).some((line) => gateway.calls[1]!.system.endsWith(line))).toBe(false);
    // The next reply, the number twelve: admitted below it (the first chain's six and its search), then its own chain's six carry the
    // day past it (12.77035) — nothing is left, so its search is refused and its next call is its last.
    await db.query("update accounts set others_points_micro = $2 where principal_id = $1", [owner.id, (12n * POINT).toString()]);
    await say(mia, g, `@${agent.handle} 上海呢？`);
    expect(await searchRun(worker, gateway, ["上海 天气"])).toEqual([{ error: WEB_LANE_BUDGET }]);
    expect(engine.queries).toEqual([QUERY]);
    expect(gateway.calls[3]!.toolChoice).toBe("none");
    expect(gateway.calls[3]!.system.endsWith(FINAL_LINES.spend)).toBe(true);
  });
});

describe("the pre-hold under the owner's one number", () => {
  /** A running reply of `agent` in `conversationId`, lane `lane`, admitted on its model (a provider's: no source yet). */
  async function admittedIn(ownerId: string, agent: Awaited<ReturnType<typeof meteredAgent>>, conversationId: string, lane: "own" | "others" | "proactive") {
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane) values ('reply', $1, $2, $3, 'running', now(), $4) returning id`,
      [conversationId, agent.agentId, ownerId, lane],
    );
    await db.tx((t) => admitRun(t, webConfig(), rows[0]!.id, ownerId, agent.resolved, 10_000, new Date()));
    return rows[0]!.id;
  }
  /** `holdSearch` of run `runId` as port-impl.ts calls it, under `lockRun`'s locks; `gate`: waited for before commit. */
  const heldSearch = (r: { runId: string; ownerId: string; agentId: string; conversationId: string; lane: "own" | "others" | "proactive" }, over: Partial<AgentRow>, config: Config, gate?: { held: () => void; wait: Promise<void> }) =>
    db.tx(async (t) => {
      const locked = await lockAgent(t, r.agentId, r.conversationId);
      await t.query("select 1 from agent_runs where id = $1 for update", [r.runId]);
      const done = await holdSearch(t, config, { run: { id: r.runId, ownerId: r.ownerId, conversationId: r.conversationId }, agent: { ...locked, ...over }, lane: { lane: r.lane, coversSeq: 0 } }, new Date());
      if (gate) {
        gate.held();
        await gate.wait;
      }
      return done;
    });
  /** A search held and answered, the engine saying nothing of its cost. */
  const preHold = async (...o: Parameters<typeof heldSearch>) => {
    const held = await heldSearch(...o);
    await recordSearch(db, held, { answered: true }, 1_000_000_000n);
    return held;
  };
  const webOf = async (id: string) => (await db.query<{ n: number; m: string; c: string | null }>("select web_searches as n, web_micro::text as m, charge_to as c from agent_runs where id = $1", [id])).rows[0]!;

  /** Sets the owner's number for others' use to `micro` (as the use page's PUT stores it). */
  const numberOf = (ownerId: string, micro: bigint) => db.query("update accounts set others_points_micro = $2 where principal_id = $1", [ownerId, micro.toString()]);

  it("a search of a reply for others is held to the owner's number by admission's own measure: settled use, what the owner's other replies for others hold, and its own spend so far — its model as its hold shows it and its searches so far, this one's price aside: while anything is left it is made, though it carries the day past the number", async () => {
    const owner = await signUp(app, "bgnum");
    await grant(db, owner.id, 10n * POINT);
    const agent = await meteredAgent(app, db, owner, PAID);
    const g1 = await group(app, owner, "一", [await signUp(app, "bgnum_a"), await signUp(app, "bgnum_b")]);
    const g2 = await group(app, owner, "二", [await signUp(app, "bgnum_c"), await signUp(app, "bgnum_d")]);
    // Each reply is admitted holding two points for its model (10 000 tokens in, 1 000 out).
    const others = await admittedIn(owner.id, agent, g1, "others");
    const r = { runId: others, ownerId: owner.id, agentId: agent.agentId, conversationId: g1, lane: "others" as const };
    // One point left beside its model's two: the first search is made (2 below 3), and so is the second (2.77035 with the first, still
    // below), though it carries the day to 3.5407, past the number; the third finds it past and is refused.
    await numberOf(owner.id, 3n * POINT);
    await preHold(r, {}, webConfig());
    await preHold(r, {}, webConfig());
    await expect(preHold(r, {}, webConfig())).rejects.toMatchObject({ by: "lane_budget" });
    expect(await webOf(others)).toMatchObject({ n: 2, m: (2n * PRICE).toString() });
    // Another of the owner's replies for others in flight counts by what it holds (2 + 2 × 0.77035 = 3.5407): beside the proactive
    // reply's own two, 5.5407 — at that number its search is refused, one micro-point above it made.
    await numberOf(owner.id, 10n * POINT);
    const proactive = await admittedIn(owner.id, agent, g2, "proactive");
    const p = { runId: proactive, ownerId: owner.id, agentId: agent.agentId, conversationId: g2, lane: "proactive" as const };
    await numberOf(owner.id, 5_540_700n);
    await expect(preHold(p, {}, webConfig())).rejects.toMatchObject({ by: "lane_budget" });
    await numberOf(owner.id, 5_540_701n);
    await preHold(p, {}, webConfig());
    expect((await webOf(proactive)).n).toBe(1);
    // Settled use counts: either's next search finds 3.5407 + 2.77035 = 6.31105 spent (both replies' holds, its own price aside), below
    // 7 — a point settled today carries it past, and it is refused; the owner's own reply's search never is.
    await numberOf(owner.id, 7n * POINT);
    await paidReply(db, { agentId: agent.agentId, ownerId: owner.id, conversationId: g1, lane: "proactive", micro: POINT });
    for (const x of [r, p]) await expect(preHold(x, {}, webConfig())).rejects.toMatchObject({ by: "lane_budget" });
    await numberOf(owner.id, POINT);
    const own = { runId: await admittedIn(owner.id, agent, agent.conversationId, "own"), ownerId: owner.id, agentId: agent.agentId, conversationId: agent.conversationId, lane: "own" as const };
    await preHold(own, {}, webConfig());
    expect((await webOf(own.runId)).n).toBe(1);
  });

  it("on a provider's model too: beside its chain's six, a search is made while anything is left of the number, though it carries the day past it; at the number or past it, refused", async () => {
    const owner = await signUp(app, "bgprov");
    await grant(db, owner.id, 10n * POINT);
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-1", contextTokens: 32000 }] }))).json;
    const agent = await meteredAgent(app, db, owner, { source: "provider", providerId: provider.id, model: "own-1" });
    const g = await group(app, owner, "三", [await signUp(app, "bgprov_a"), await signUp(app, "bgprov_b")]);
    const r = { runId: await admittedIn(owner.id, agent, g, "others"), ownerId: owner.id, agentId: agent.agentId, conversationId: g, lane: "others" as const };
    // One search's price left beside its chain's six (6.77035): the first is made (6 below it); the second, with the first, finds the
    // day at the number and is refused.
    await numberOf(owner.id, 6n * POINT + PRICE);
    await preHold(r, {}, webConfig());
    await expect(preHold(r, {}, webConfig())).rejects.toMatchObject({ by: "lane_budget" });
    // One micro-point more: the second is made, though it carries the day to 7.5407, past the number; the third finds it past.
    await numberOf(owner.id, 6n * POINT + PRICE + 1n);
    await preHold(r, {}, webConfig());
    await expect(preHold(r, {}, webConfig())).rejects.toMatchObject({ by: "lane_budget" });
    expect(await webOf(r.runId)).toEqual({ n: 2, m: (2n * PRICE).toString(), c: null });
  });

  it("two searches in one round of a member's call, half a point left: the first is made though its price carries the day past the number, the second refused as over it (its line, its metric), and the reply goes on", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("bgtwo", "provider");
    const { g, mia } = await groupWith(owner, "bgtwo", [agent.id]);
    // Its chain counts six: half a point left — the first search (0.77035) carries the day to 6.77035, past it.
    expect((await api(app, owner, "PUT", "/api/me/others-limits", { points: "6.5" })).status).toBe(200);
    await say(mia, g, `@${agent.handle} 北京和上海的天气？`);
    const outs = await searchRun(worker, gateway, ["北京 天气", "上海 天气"]);
    expect(outs[0]).toMatchObject({ results: expect.any(Array) });
    expect(outs[1]).toEqual({ error: WEB_LANE_BUDGET });
    expect(engine.queries).toEqual(["北京 天气"]);
    expect(metricLines("web_refused_lane_budget")).toHaveLength(1);
    expect(await lastRun(agent.id)).toMatchObject({ status: "done", lane: "others", web_searches: 1 });
  });

  it("a provider model's reply: refused (unavailable) only when it is not admitted; its searches hold on the pool, the balance paying what the allowance cannot (wallet v3)", async () => {
    const owner = await signUp(app, "pvsrc");
    await grant(db, owner.id, 10n * POINT);
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-1", contextTokens: 32000 }] }))).json;
    const agent = await meteredAgent(app, db, owner, { source: "provider", providerId: provider.id, model: "own-1" });
    const r = { runId: await admittedIn(owner.id, agent, agent.conversationId, "own"), ownerId: owner.id, agentId: agent.agentId, conversationId: agent.conversationId, lane: "own" as const };
    await preHold(r, {}, webConfig());
    expect(await webOf(r.runId)).toEqual({ n: 1, m: PRICE.toString(), c: null });
    // The allowance now all but used beside its hold: the next search is held all the same, the balance there for it.
    await setFreeUsed(owner.id, FREE_DAY - 2n * PRICE + 1n);
    await preHold(r, {}, webConfig());
    expect(await webOf(r.runId)).toEqual({ n: 2, m: (2n * PRICE).toString(), c: null });
    // A run not admitted yet has no model to pay beside: unavailable.
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at) values ('reply', $1, $2, $3, 'running', now()) returning id`,
      [await group(app, owner, "四", [await signUp(app, "pvsrc_a"), await signUp(app, "pvsrc_b")]), agent.agentId, owner.id],
    );
    const lone = { ...r, runId: rows[0]!.id };
    await expect(db.tx(async (t) => holdSearch(t, webConfig(), { run: { id: lone.runId, ownerId: owner.id, conversationId: agent.conversationId }, agent: await lockAgent(t, agent.agentId, agent.conversationId), lane: { lane: "own", coversSeq: 0 } }, new Date()))).rejects.toMatchObject({ by: "unavailable" });
  });
});

describe("the site's money fuse (the operator's cost insurance)", () => {
  // $0.024 a day at $0.002 a search: 12 searches.
  const fused = (over: Partial<WebSearchConfig> = {}) => webConfig({ siteUsdPerDay: 0.024, costMicroUsdPerSearch: 2000, ...over });

  it("past the day's money (crossing 10): refused before the engine, nothing charged; one line at 80 %", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine, fused());
    await setSiteCount(8);
    const a = await owned("fza");
    for (let n = 9; n <= 12; n++) {
      await say(a.owner, a.own, `第${n}次`);
      expect((await searchRun(worker, gateway))[0]).toMatchObject({ results: expect.any(Array) });
      expect(await siteCount()).toBe(n);
      // 80 %: 10 × $0.002 ≥ 0.8 × $0.024 at the 10th, and only then.
      expect(metricLines("web_site_fuse").map((l) => l.share)).toEqual(n < 10 ? [] : [80]);
    }
    const b = await owned("fzb");
    await say(b.owner, b.own, "天气？");
    expect(await searchRun(worker, gateway)).toEqual([{ error: WEB_SITE_DAY }]);
    expect(engine.queries).toHaveLength(4);
    expect(await siteCount()).toBe(12);
    const run = await lastRun(b.agent.id);
    expect([run.web_searches, (await recordOf(run.id)).web_micro]).toEqual([0, "0"]);
    expect(metricLines("web_site_fuse")).toHaveLength(1);
    // Each search the fuse refuses: a count for the operator.
    expect(metricLines("web_site_fuse_refused")).toHaveLength(1);
  });

  it("fed by what the engine says a call cost (Exa's costDollars): the estimate held at call time, replaced by the actual; absent, the estimate stands", async () => {
    // At an estimate of $0.013 only one search fits $0.024 — but each really costs $0.0081, so two do, and then
    // a third does not (0.0162 + 0.013 > 0.024).
    const gateway = scriptedGateway();
    let cost: bigint | undefined = 8100n;
    const engine: WebEngine & { queries: string[] } = {
      name: "fake",
      queries: [],
      async searchWeb(query) {
        engine.queries.push(query);
        return cost === undefined ? { results: RESULTS } : { results: RESULTS, costMicroUsd: cost };
      },
    };
    const { worker } = webWorker(gateway, engine, webConfig({ siteUsdPerDay: 0.024, costMicroUsdPerSearch: 13_000 }));
    const a = await owned("fzr");
    for (const [n, spent] of [
      [1, 8100n],
      [2, 16_200n],
    ] as const) {
      await say(a.owner, a.own, `第${n}次`);
      expect((await searchRun(worker, gateway))[0]).toMatchObject({ results: expect.any(Array) });
      expect(await siteSpent()).toBe(spent);
    }
    await say(a.owner, a.own, "第3次");
    expect(await searchRun(worker, gateway)).toEqual([{ error: WEB_SITE_DAY }]);
    expect(engine.queries).toHaveLength(2);
    // The engine saying nothing of its cost: the estimate stays in the day's money.
    // As a new day would start: nothing spent, the 80 % line not said yet.
    await db.query("update web_search_days set spent_micro_usd = 0, searches = 0, warned_80 = false where scope = $1", [SITE_SCOPE]);
    cost = undefined;
    await say(a.owner, a.own, "第4次");
    await searchRun(worker, gateway);
    expect(await siteSpent()).toBe(13_000n);
    // An actual above the estimate raises it, and says 80 % when that crosses it.
    // As a new day would start: nothing spent, the 80 % line not said yet.
    await db.query("update web_search_days set spent_micro_usd = 0, searches = 0, warned_80 = false where scope = $1", [SITE_SCOPE]);
    cost = 20_000n;
    lines.length = 0;
    await say(a.owner, a.own, "第5次");
    await searchRun(worker, gateway);
    expect(await siteSpent()).toBe(20_000n);
    expect(metricLines("web_site_fuse").map((l) => l.share)).toEqual([80]);
  });

  it("two owners racing for the fuse's last search: one gets it, the other's hold is given back", async () => {
    const first = await owned("fzc");
    const second = await owned("fzd");
    const run = async (o: Awaited<ReturnType<typeof owned>>) => {
      const agent = await meteredAgent(app, db, o.owner, PAID);
      const { rows } = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at) values ('reply', $1, $2, $3, 'running', now()) returning id`,
        [agent.conversationId, agent.agentId, o.owner.id],
      );
      await db.tx((t) => admitRun(t, fused(), rows[0]!.id, o.owner.id, agent.resolved, 10_000, new Date()));
      return { runId: rows[0]!.id, ownerId: o.owner.id, agentId: agent.agentId, conversationId: agent.conversationId };
    };
    const ra = await run(first);
    const rb = await run(second);
    await setSiteCount(11);
    const pre = (r: typeof ra, gate?: { held: () => void; wait: Promise<void> }) =>
      db.tx(async (t) => {
        const locked = await lockAgent(t, r.agentId, r.conversationId);
        await t.query("select 1 from agent_runs where id = $1 for update", [r.runId]);
        const done = await holdSearch(t, fused(), { run: { id: r.runId, ownerId: r.ownerId, conversationId: r.conversationId }, agent: locked, lane: { lane: "own", coversSeq: 0 } }, new Date());
        if (gate) {
          gate.held();
          await gate.wait;
        }
        return done;
      });
    let held!: () => void;
    const heldNow = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    const a = pre(ra, { held, wait });
    await heldNow;
    const b = pre(rb).then(
      () => "held",
      (err: unknown) => (err instanceof SearchRefused ? err.why : String(err)),
    );
    await new Promise((r) => setTimeout(r, 100));
    release();
    // 22 000 of 24 000 already (the row set so): this is the day's first search past 80 %, which marks it.
    expect(await a).toMatchObject({ at80: true, estimateMicroUsd: 2000n });
    expect(await b).toBe(WEB_SITE_DAY);
    expect(await siteCount()).toBe(12);
    const holds = await db.query<{ id: string; hold: string; web: string }>("select id, hold_micro::text as hold, web_micro::text as web from agent_runs where id = any($1::uuid[])", [[ra.runId, rb.runId]]);
    const byId = new Map(holds.rows.map((h) => [h.id, h]));
    expect([byId.get(ra.runId)!.web, byId.get(rb.runId)!.web]).toEqual([PRICE.toString(), "0"]);
    expect(BigInt(byId.get(ra.runId)!.hold) - BigInt(byId.get(rb.runId)!.hold)).toBe(PRICE);
  });
});

describe("the guard in every lane: the owner's own words, and only theirs", () => {
  it("someone else's call carrying the owner's note is refused — their words are not the owner's —, the owner's own call with them is not; a reply nobody asked for and a relay are guarded too", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("gde");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, "主人住在北京市海淀区中关村南大街五号"]);
    const other = await mustCreateAgent(app, owner, { handle: "gde_two", name: "另一个", model: PAID, persona: "简短。" });
    const { g, mia } = await groupWith(owner, "gde", [agent.id, other.id]);
    const query = "海淀区中关村南大街 美食";
    await say(mia, g, `@${agent.handle} 海淀区中关村南大街附近有什么好吃的？`);
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect((await lastRun(agent.id)).lane).toBe("others");
    await proactiveRun(agent.id, owner.id, g, mia);
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    await agentSays(other.id, g, `@${agent.handle} 海淀区中关村南大街附近有什么好吃的？`);
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect((await lastRun(agent.id)).triggered_by).toBe("agent");
    expect(engine.queries).toEqual([]);
    await say(owner, g, `@${agent.handle} 海淀区中关村南大街附近有什么好吃的？`);
    expect((await searchRun(worker, gateway, [query]))[0]).toMatchObject({ results: expect.any(Array) });
    expect(engine.queries).toEqual([query]);
  });
});

describe("what people see of the price", () => {
  it("the words a lane budget's refusal hands the model say nothing of the owner or of a cap (re-review N1); its own metric stays", () => {
    expect(WEB_LANE_BUDGET).toBe("这次回复不能再联网搜索了。");
    expect(WEB_LANE_BUDGET).not.toMatch(/主人|上限|点数/);
  });

  it("about the price: one decimal at most, no trailing zero; at least 0.1 for a price above 0", () => {
    expect([770_350n, 1_000_000n, 1_250_000n, 1_240_000n, 50_000n, 40_000n, 1n, 0n, 12_000_000n].map(aboutPoints)).toEqual(["0.8", "1", "1.3", "1.2", "0.1", "0.1", "0.1", "0", "12"]);
  });
});

describe("fix round 1 (review websearch2-review.md)", () => {
  /** The app's own configuration with the web search on and nothing else changed: what ships (Exa, 7 points a search). */
  const shipped = (): Config => ({ ...app.deps.config, tools: { ...app.deps.config.tools, web: { ...app.deps.config.tools.web, enabled: true } } });
  /** A running reply of `agent` in `conversationId`, lane `lane`, admitted on its model. */
  async function running(ownerId: string, agent: Awaited<ReturnType<typeof meteredAgent>>, conversationId: string, lane: "own" | "others" | "proactive", config: Config) {
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane) values ('reply', $1, $2, $3, 'running', now(), $4) returning id`,
      [conversationId, agent.agentId, ownerId, lane],
    );
    await db.tx((t) => admitRun(t, config, rows[0]!.id, ownerId, agent.resolved, 10_000, new Date()));
    return { runId: rows[0]!.id, ownerId, agentId: agent.agentId, conversationId, lane };
  }
  type Running = Awaited<ReturnType<typeof running>>;
  /**
   * `holdSearch` of `r` under `lockRun`'s locks, with the Agent's own budgets as stored (`gate`: waited for before commit); then the engine's
   * answer, saying nothing of its cost.
   */
  const pre = async (r: Running, config: Config, gate?: { held: () => void; wait: Promise<void> }) => {
    const held = await db.tx(async (t) => {
      const locked = await lockAgent(t, r.agentId, r.conversationId);
      await t.query("select 1 from agent_runs where id = $1 for update", [r.runId]);
      const held = await holdSearch(t, config, { run: { id: r.runId, ownerId: r.ownerId, conversationId: r.conversationId }, agent: locked, lane: { lane: r.lane, coversSeq: 0 } }, new Date());
      if (gate) {
        gate.held();
        await gate.wait;
      }
      return held;
    });
    await recordSearch(db, held, { answered: true }, 1_000_000_000n);
    return held;
  };
  /** `r` settled as done and ended, as `finish` would. */
  const ended = async (r: Running, config: Config) => {
    await db.tx((t) => settle(t, config, r.runId, null, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: app.log }));
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [r.runId]);
  };
  /** A new Agent of `owner` on their provider's model (the provider added at the first call for that owner). */
  const providers = new Map<string, string>();
  const providerOf = async (owner: Actor) => {
    if (!providers.has(owner.id)) providers.set(owner.id, (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-1", contextTokens: 32000 }] }))).json.id);
    return meteredAgent(app, db, owner, { source: "provider", providerId: providers.get(owner.id)!, model: "own-1" });
  };
  const gated = () => {
    let held!: () => void;
    const heldNow = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    return { gate: { held, wait }, heldNow, release };
  };

  it("at the shipped defaults (7 points a search, TOOLS.maxPoints 20, the owner's one number of 300 a day for others' use, nothing of an Agent's own): two searches a reply, and 23 replies a day on the owner's own key with a search each; the 24th is admitted at 299 and searches no more, then no reply for others is admitted — in either lane others cause (review I1: a change of any of the numbers shows here)", async () => {
    const config = shipped();
    expect([config.tools.web.pointsMicroPerSearch, config.tools.maxPoints, config.tools.web.perReply]).toEqual([7_000_000, 20, 3]);
    const owner = await signUp(app, "dflta");
    await grant(db, owner.id, 200n * POINT);
    const agent = await providerOf(owner);
    const view = (await api(app, owner, "GET", `/api/agents/${agent.agentId}`)).json;
    expect([Object.hasOwn(view, "othersLimit"), Object.hasOwn(view, "proactiveBudget"), view.chainBudget]).toEqual([false, false, "50"]);
    // A provider model's reply: 7 and 14 ≤ 20, then 21 > 20 — its own bound, though perReply is 3.
    const own = await running(owner.id, agent, agent.conversationId, "own", config);
    await pre(own, config);
    await pre(own, config);
    await expect(pre(own, config)).rejects.toMatchObject({ by: "reply_cap" });
    // A site model's reply, the same number of searches whatever its model holds.
    const site = await meteredAgent(app, db, owner, PAID);
    const siteRun = await running(owner.id, site, site.conversationId, "own", config);
    await pre(siteRun, config);
    await pre(siteRun, config);
    await expect(pre(siteRun, config)).rejects.toMatchObject({ by: "reply_cap" });
    // Replies for others a day, on the owner's own key: each counts 6 (nominal, admitted) and its search 7, so after 23 the day is at
    // 299. The 24th is admitted (299 < 300) and counts 305 with its own 6: past the number, so it answers without a search. Then no
    // reply is admitted (admission's measure). Either lane alike.
    for (const lane of ["others", "proactive"] as const) {
      const o = await signUp(app, `dflt${lane.slice(0, 2)}o`);
      await grant(db, o.id, 400n * POINT);
      const a = await providerOf(o);
      const g = await group(app, o, `${lane}一`, [await signUp(app, `dflt${lane.slice(0, 2)}a`), await signUp(app, `dflt${lane.slice(0, 2)}b`)]);
      for (let i = 0; i < 23; i++) {
        const day = await running(o.id, a, g, lane, config);
        await pre(day, config);
        await ended(day, config);
      }
      expect(await othersUseToday(db, config, o.id, new Date())).toBe(299n * POINT);
      const last = await running(o.id, a, g, lane, config);
      expect(await othersUseToday(db, config, o.id, new Date())).toBe(305n * POINT);
      await expect(pre(last, config)).rejects.toMatchObject({ by: "lane_budget" });
      await ended(last, config);
      expect(await othersUseToday(db, config, o.id, new Date())).toBe(305n * POINT);
      expect(await db.tx((t) => othersAdmission(t, config, o.id, null, new Date()))).toBe("limit");
    }
  });

  it("two provider-model replies of one owner racing for the last of the free allowance at their first search: one takes its price, the other the last of it; then nothing is left, until the balance (neither carries a class: wallet v3)", async () => {
    const owner = await signUp(app, "pvrace");
    const a = await providerOf(owner);
    const b = await providerOf(owner);
    await setFreeUsed(owner.id, FREE_DAY - (3n * PRICE) / 2n);
    const config = webConfig();
    const ra = await running(owner.id, a, a.conversationId, "own", config);
    const rb = await running(owner.id, b, b.conversationId, "own", config);
    const { gate, heldNow, release } = gated();
    const first = pre(ra, config, gate);
    await heldNow;
    const refused = (p: Promise<unknown>) =>
      p.then(
        () => "held",
        (err: unknown) => (err instanceof SearchRefused ? err.by : String(err)),
      );
    const second = refused(pre(rb, config));
    await new Promise((r) => setTimeout(r, 100));
    release();
    await first;
    // B waited on the owner's account; it then saw A's hold of a whole price, and held only what A left of the allowance — half a price
    // (owner's ruling 2026-12-12: while anything is left the next spend goes through). There is no balance.
    expect(await second).toBe("held");
    const of = async (id: string) =>
      (await db.query<{ c: string | null; n: number; web: string }>("select charge_to as c, web_searches as n, web_micro::text as web from agent_runs where id = $1", [id])).rows[0]!;
    const half = (3n * PRICE) / 2n - PRICE;
    expect([await of(ra.runId), await of(rb.runId)]).toEqual([
      { c: null, n: 1, web: PRICE.toString() },
      { c: null, n: 1, web: half.toString() },
    ]);
    // Nothing left: either reply's next search is refused, nothing counted.
    expect([await refused(pre(ra, config)), await refused(pre(rb, config))]).toEqual(["no_points", "no_points"]);
    expect([(await of(ra.runId)).n, (await of(rb.runId)).n]).toEqual([1, 1]);
    // A point on the balance: held whole.
    await grant(db, owner.id, POINT);
    await pre(rb, config);
    expect(await of(rb.runId)).toEqual({ c: null, n: 2, web: (half + PRICE).toString() });
  });

  it("a price of 0: a provider model's search runs (held at no charge); a fuse of 0, or of less than one search: web search is not offered at all (review M1, re-review N3)", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine, webConfig({ pointsMicroPerSearch: 0 }));
    const { owner, agent, own } = await owned("zeroa", "provider", 0n);
    await say(owner, own, "天气？");
    expect((await searchRun(worker, gateway))[0]).toMatchObject({ results: expect.any(Array) });
    const run = await lastRun(agent.id);
    expect([run.status, run.charge_to, run.web_searches, run.web_micro]).toEqual(["done", null, 1, "0"]);
    expect(await recordOf(run.id)).toMatchObject({ web_searches: 1, free: "0", balance: "0", cost: "0" });
    const said: string[] = [];
    const log = { info: (d: object) => said.push(JSON.stringify(d)), warn: (d: object) => said.push(JSON.stringify(d)) };
    process.env.WEB_SEARCH_API_KEY_ZERO_FUSE = "not-a-real-key";
    try {
      expect(webEngineOf(webConfig({ siteUsdPerDay: 0, apiKeyEnv: "WEB_SEARCH_API_KEY_ZERO_FUSE" }), log)).toBeNull();
      expect(said).toEqual([JSON.stringify({ metric: "web_search_off", siteMicroUsdPerDay: "0", costMicroUsdPerSearch: 7000 })]);
      // A fuse above 0 but below one search's estimate ($0.006 at $0.007) would refuse every search too (re-review N3).
      expect(webEngineOf(webConfig({ siteUsdPerDay: 0.006, apiKeyEnv: "WEB_SEARCH_API_KEY_ZERO_FUSE" }), log)).toBeNull();
      expect(said[1]).toBe(JSON.stringify({ metric: "web_search_off", siteMicroUsdPerDay: "6000", costMicroUsdPerSearch: 7000 }));
      // One search's worth is enough to be offered.
      expect(webEngineOf(webConfig({ siteUsdPerDay: 0.007, apiKeyEnv: "WEB_SEARCH_API_KEY_ZERO_FUSE" }), log)?.name).toBe("exa_search");
      expect(said).toHaveLength(2);
    } finally {
      delete process.env.WEB_SEARCH_API_KEY_ZERO_FUSE;
    }
  });

  it("an engine's cost report from a tenth to ten times the estimate is believed; beyond, the estimate stands and a metric says so (review M2)", async () => {
    const gateway = scriptedGateway();
    let cost = 100n;
    const engine: WebEngine & { queries: string[] } = {
      name: "fake",
      queries: [],
      async searchWeb(query) {
        engine.queries.push(query);
        return { results: RESULTS, costMicroUsd: cost };
      },
    };
    const { worker } = webWorker(gateway, engine, webConfig({ costMicroUsdPerSearch: 13_000 }));
    const a = await owned("trusta");
    for (const [n, report, spent, ignored] of [
      [1, 100n, 13_000n, 1],
      [2, 200_000n, 26_000n, 2],
      [3, 1300n, 27_300n, 2],
      [4, 130_000n, 157_300n, 2],
    ] as const) {
      cost = report;
      await say(a.owner, a.own, `第${n}次`);
      await searchRun(worker, gateway);
      expect([n, await siteSpent(), metricLines("web_cost_ignored").length]).toEqual([n, spent, ignored]);
    }
  });

  it("the owner is charged a search's actual inside the trusted band — the price scaled by it, rounded up, never above the price; outside the band, or with no figure, the price (wallet v3 §5)", async () => {
    const gateway = scriptedGateway();
    let cost: bigint | undefined;
    const engine: WebEngine = {
      name: "fake",
      async searchWeb() {
        return cost === undefined ? { results: RESULTS } : { results: RESULTS, costMicroUsd: cost };
      },
    };
    const { worker } = webWorker(gateway, engine, webConfig({ costMicroUsdPerSearch: 13_000 }));
    const a = await owned("actual", "provider", 100n * POINT);
    let total = 0n;
    for (const [n, report, charge] of [
      [1, 7_000n, 414_804n], // 770 350 × 7 000 / 13 000 = 414 803.85 → up
      [2, 1_299n, PRICE], // below a tenth: the price
      [3, 1_300n, 77_035n], // the band's edge, exact
      [4, 130_001n, PRICE], // above ten times: the price
      [5, 20_000n, PRICE], // inside, above the estimate: never above the price
      [6, undefined, PRICE], // no figure
    ] as const) {
      cost = report;
      await say(a.owner, a.own, `第${n}次`);
      await searchRun(worker, gateway);
      const run = await lastRun(a.agent.id);
      const row = (await db.query<{ web: string; charge: string }>("select web_micro::text as web, web_charge_micro::text as charge from agent_runs where id = $1", [run.id])).rows[0]!;
      const record = await recordOf(run.id);
      // Held at the price; charged at its actual, the allowance first, then the balance; the record says what it was charged.
      expect([n, row, record.cost, BigInt(record.free) + BigInt(record.balance), record.web_micro]).toEqual([
        n,
        { web: PRICE.toString(), charge: charge.toString() },
        charge.toString(),
        charge,
        charge.toString(),
      ]);
      total += charge;
    }
    expect((await api(app, a.owner, "GET", "/api/usage")).json.recentWeb).toEqual([{ agentId: a.agent.id, searches: 6, points: formatPoints(total) }]);
  });

  it("a settled run keeps what it was charged (here settled, not yet moved out of running): an answer that comes after changes the site's fuse only", async () => {
    const owner = await signUp(app, "latefix");
    await grant(db, owner.id, 10n * POINT);
    const provider = (await api(app, owner, "POST", "/api/providers", providerBody({ models: [{ name: "own-1", contextTokens: 32000 }] }))).json;
    const agent = await meteredAgent(app, db, owner, { source: "provider", providerId: provider.id, model: "own-1" });
    const { rows } = await db.query<{ id: string }>(
      "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at) values ('reply', $1, $2, $3, 'running', now()) returning id",
      [agent.conversationId, agent.agentId, owner.id],
    );
    const runId = rows[0]!.id;
    const config = webConfig({ costMicroUsdPerSearch: 13_000 });
    await db.tx((t) => admitRun(t, config, runId, owner.id, agent.resolved, 10_000, new Date()));
    const held = await db.tx(async (t) => {
      const locked = await lockAgent(t, agent.agentId, agent.conversationId);
      await t.query("select 1 from agent_runs where id = $1 for update", [runId]);
      return holdSearch(t, config, { run: { id: runId, ownerId: owner.id, conversationId: agent.conversationId }, agent: locked, lane: { lane: "own", coversSeq: 0 } }, new Date());
    });
    await db.tx((t) => settle(t, config, runId, null, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: app.log }));
    const before = await siteSpent();
    // (Not charged: the run no longer holds — so its answer would not be handed to the model either.)
    expect(await recordSearch(db, held, { answered: true, actual: 7_000n }, 20_000_000n)).toEqual({ ignored: false, at80: false, charged: false });
    expect(await siteSpent()).toBe(before - 6_000n);
    expect((await db.query<{ c: string }>("select web_charge_micro::text as c from agent_runs where id = $1", [runId])).rows[0]!.c).toBe("0");
    expect(await recordOf(runId)).toMatchObject({ cost: "0", web_micro: "0" });
  });

  it("the 80 % line comes once a site day, whatever corrections come after (review M3)", async () => {
    // A fuse of $0.05 (80 %: $0.04) at an estimate of $0.013: 0 → 30 000; then 43 000 (crossed: said), corrected down to
    // 35 000; then 48 000 (crossed again: not said again).
    const gateway = scriptedGateway();
    let cost = 30_000n;
    const engine: WebEngine & { queries: string[] } = {
      name: "fake",
      queries: [],
      async searchWeb(query) {
        engine.queries.push(query);
        return { results: RESULTS, costMicroUsd: cost };
      },
    };
    const { worker } = webWorker(gateway, engine, webConfig({ costMicroUsdPerSearch: 13_000, siteUsdPerDay: 0.05 }));
    const a = await owned("onceb");
    for (const [n, report, spent, said] of [
      [1, 30_000n, 30_000n, 0],
      [2, 5_000n, 35_000n, 1],
      [3, 13_000n, 48_000n, 1],
    ] as const) {
      cost = report;
      await say(a.owner, a.own, `第${n}次`);
      await searchRun(worker, gateway);
      expect([n, await siteSpent(), metricLines("web_site_fuse").length]).toEqual([n, spent, said]);
    }
  });

  it("in a group the owner's own earlier line exempts nothing of someone else's call: only the owner's own call is theirs to search (review M6)", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("gdf");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, "主人住在北京市海淀区中关村南大街五号"]);
    const { g, mia } = await groupWith(owner, "gdf", [agent.id]);
    const query = "海淀区中关村南大街 美食";
    await say(owner, g, "我就住海淀区中关村南大街那边");
    await say(mia, g, `@${agent.handle} 那附近有什么好吃的？`);
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect(engine.queries).toEqual([]);
    await say(owner, g, `@${agent.handle} 海淀区中关村南大街附近有什么好吃的？`);
    expect((await searchRun(worker, gateway, [query]))[0]).toMatchObject({ results: expect.any(Array) });
    expect(engine.queries).toEqual([query]);
  });

  it("the owner's 重试 of a member's call is the owner's own reply, yet no call it answers is one the owner wrote: the owner's earlier line exempts nothing (review 5, item 7)", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("gdr");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, "主人住在北京市海淀区中关村南大街五号"]);
    const { g, mia } = await groupWith(owner, "gdr", [agent.id]);
    const query = "海淀区中关村南大街 美食";
    await say(owner, g, "我就住海淀区中关村南大街那边");
    await say(mia, g, `@${agent.handle} 那附近有什么好吃的？`);
    await db.query("update agent_runs set status = 'failed', error = 'busy', finished_at = now() where agent_id = $1 and status = 'queued'", [agent.id]);
    expect((await api(app, owner, "POST", `/api/conversations/${g}/runs/retry`, { runId: await latestRunId(db, g, agent.id) })).status).toBe(201);
    expect(await lastRun(agent.id)).toMatchObject({ status: "queued", lane: "own", triggered_by: "human" });
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect(engine.queries).toEqual([]);
  });

  it("a forward is nothing the owner typed: neither its words nor those of a line before it are let out by it; the same words typed are", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, own, agent } = await owned("gfw");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, "主人住在北京市海淀区中关村南大街五号"]);
    const friend = await signUp(app, "gfw_mia");
    const { conversationId: chat } = await befriend(app, owner, friend);
    const query = "海淀区中关村南大街 美食";
    const said = "海淀区中关村南大街那边有什么好吃的？";
    await say(owner, own, said);
    gateway.reply("我不太清楚。");
    expect(await worker.runOnce()).toBe(true);
    const sent = await api(app, owner, "POST", `/api/conversations/${own}/forwards`, { from: chat, seqs: [await say(friend, chat, said)], clientTxn: "gfw" });
    expect(sent.status).toBe(201);
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect(engine.queries).toEqual([]);
    await say(owner, own, said);
    expect((await searchRun(worker, gateway, [query]))[0]).toMatchObject({ results: expect.any(Array) });
  });

  it("the owner's own @ while a member's call is queued waits for a reply of its own (a reply's caller never changes): the member's reply answers no call the owner wrote, so the owner's words are not its to search; the owner's own reply after it may", async () => {
    const gateway = scriptedGateway();
    const engine = fakeEngine();
    const { worker } = webWorker(gateway, engine);
    const { owner, agent } = await owned("gdo");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, $2, false)", [agent.id, "主人住在北京市海淀区中关村南大街五号"]);
    const { g, mia } = await groupWith(owner, "gdo", [agent.id]);
    const query = "海淀区中关村南大街 美食";
    await say(mia, g, `@${agent.handle} 附近有什么好吃的？`);
    await say(owner, g, `@${agent.handle} 海淀区中关村南大街附近有什么好吃的？`);
    expect(await lastRun(agent.id)).toMatchObject({ status: "queued", lane: "others" });
    expect(await searchRun(worker, gateway, [query])).toEqual([{ error: WEB_QUERY_PRIVATE }]);
    expect(engine.queries).toEqual([]);
    expect(await lastRun(agent.id)).toMatchObject({ status: "queued", lane: "own" });
    expect((await searchRun(worker, gateway, [query]))[0]).toMatchObject({ results: expect.any(Array) });
    expect(engine.queries).toEqual([query]);
  });

  it("a pre-hold that answers anything but what the fuse held is a refusal: the engine is never called", async () => {
    const engine = fakeEngine();
    const { owner, agent, own } = await owned("notheld");
    const deps = { engine, slots: createSlots(4, 4), config: { maxResults: 6, siteUsdPerDay: 20 }, resultMaxWeight: 3000, timeZone: "Asia/Shanghai", db, log: { info: () => {}, warn: () => {} } };
    const scope = (answer: unknown) => ({ id: "run-y", agentId: agent.id, ownerId: owner.id, conversationId: own, place: "own" as const, refs: new RunRefs({}, true), heardTo: 0, mark: null, shown: [], ownerAsked: true, holdSearch: async () => answer as never });
    for (const answer of [undefined, null, 0, {}, { day: 1 }]) {
      expect((await searchWebTool(deps, scope(answer), { query: QUERY }, new AbortController().signal)).output).toEqual({ error: "联网搜索暂时用不了。" });
    }
    expect((await searchWebTool(deps, scope("点数不够。"), { query: QUERY }, new AbortController().signal)).output).toEqual({ error: "点数不够。" });
    expect(engine.queries).toEqual([]);
  });

  it("what came of a search that cannot be written keeps the estimate in the fuse, hands the model no answer it was not charged for, and says so with its code only (review M10)", async () => {
    const said: string[] = [];
    const log = { info: (d: object, m: string) => said.push(JSON.stringify({ d, m })), warn: (d: object, m: string) => said.push(JSON.stringify({ d, m })), error: () => {} };
    const failing = { query: db.query.bind(db), tx: async () => Promise.reject(Object.assign(new Error("the database went away"), { code: "08006" })) } as unknown as typeof db;
    const { owner, agent, own } = await owned("costfail");
    const engine = fakeEngine(() => ({ results: RESULTS, costMicroUsd: 5000n }) as never);
    const out = await searchWebTool(
      { engine, slots: createSlots(4, 4), config: { maxResults: 6, siteUsdPerDay: 20 }, resultMaxWeight: 3000, timeZone: "Asia/Shanghai", db: failing, log },
      { id: "run-x", agentId: agent.id, ownerId: owner.id, conversationId: own, place: "own" as const, refs: new RunRefs({}, true), heardTo: 0, mark: null, shown: [], ownerAsked: true, holdSearch: async () => ({ day: "2026-11-22", estimateMicroUsd: 13_000n, at80: false, runId: "run-x", priceMicro: 13_000_000n }) },
      { query: QUERY },
      new AbortController().signal,
    );
    expect(out.output).toEqual({ error: "联网搜索暂时用不了。" });
    const line = said.find((l) => l.includes("web_site_cost_unrecorded"));
    expect(line && JSON.parse(line).d).toEqual({ metric: "web_site_cost_unrecorded", code: "08006" });
    expect(said.join("")).not.toMatch(/went away|北京|example\.com/);
  });
});
