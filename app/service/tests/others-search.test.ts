import { afterEach, describe, expect, it } from "vitest";
import { OWN_KEY_NOMINAL_MICRO } from "../src/metering/others.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine, WebResult } from "../src/agents/tools/web/engine.ts";
import { holdSearch, recordSearch, SearchRefused } from "../src/agents/tools/web/hold.ts";
import { WEB_NO_MONEY } from "../src/agents/tools/web/words.ts";
import { WEB_LANE_BUDGET } from "../src/agents/tools/web/tool.ts";
import { lockAgent } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import type { ModelCall, ModelGateway } from "../src/models/gateway.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { providerBody } from "./helpers/providers.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, paidReply, type MeteredAgent } from "./helpers/metering.ts";
import { agentsOf, NOON, OTHERS_ENV, POINT, seedRun, setOwnerLimit } from "./helpers/others.ts";
import { othersKitchen } from "./helpers/others-kitchen.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Lane B, B3 (plan): an owner's others' points at the web search's pre-hold, by admission's one measure under the account lock
 * (metering/others.ts `othersRoomFor`: settled use, the owner's other replies for others in flight, and the reply's own spend so far —
 * its model as its hold shows it and its searches so far, never this one's price: owner's ruling 2026-12-12, while anything is left the
 * search is made and may carry the day past the number); a reply whose search is refused goes on; the triggers' early check counts
 * what is settled. The price of a search is 0.77 points here.
 */

const lines: string[] = [];
const { app, db } = useApp({ env: { ...OTHERS_ENV, AGENT_RUNS_PER_MINUTE: "100" }, agentWorker: false, logStream: { write: (line) => void lines.push(line) } });
afterEach(async () => {
  await closeAllSockets();
  lines.length = 0;
});
const metric = (name: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((e) => e.metric === name);

const PRICE = 770_000n;
const webConfig = (price = PRICE): Config => ({
  ...app.deps.config,
  tools: { ...app.deps.config.tools, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: Number(price) } },
});

let n = 0;
const newOwner = async (): Promise<Actor> => {
  const owner = await signUp(app, `os${++n}x${Math.floor(Math.random() * 1e6)}`);
  await grant(db, owner.id, 10_000n * POINT);
  return owner;
};

/** `holdSearch` of `run` as port-impl.ts calls it, under `lockRun`'s locks, on `config`; `gate`: waited for before commit. */
const heldSearch = (r: { runId: string; ownerId: string; agent: MeteredAgent; lane: "others" | "proactive" }, gate?: { held: () => void; wait: Promise<void> }, config = webConfig()) =>
  db.tx(async (t) => {
    const locked = await lockAgent(t, r.agent.agentId, r.agent.conversationId);
    await t.query("select 1 from agent_runs where id = $1 for update", [r.runId]);
    const done = await holdSearch(
      t,
      config,
      { run: { id: r.runId, ownerId: r.ownerId, conversationId: r.agent.conversationId }, agent: locked, lane: { lane: r.lane, coversSeq: 0 } },
      NOON,
    );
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
const webOf = async (id: string) => (await db.query<{ n: number }>("select web_searches as n from agent_runs where id = $1", [id])).rows[0]!;
const holdOf = async (id: string) => BigInt((await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where id = $1", [id])).rows[0]!.h);
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "held",
    (err: unknown) => (err instanceof SearchRefused ? err.by : String(err)),
  );

describe("the pre-hold under the owner's number", () => {
  // Admission's one measure (metering/others.ts `othersRoomFor`): settled use today + what the owner's other replies for others hold in
  // flight + this reply's own spend so far — its model as its hold shows it (8.387 here) and its searches so far (none), never this
  // search's price (owner's ruling 2026-12-12) — below the number (20). Here 8.387 of its own: held while settled use is below 11.613,
  // though the search's 0.77 then carries the day past 20; refused from 11.613 on.
  for (const lane of ["others", "proactive"] as const) {
    it(`what counts is settled use, the other replies' holds and its own spend so far, this search's price aside (lane ${lane}): 11.612999 settled beside its 8.387 is below 20 and the search is held, though its 0.77 carries the day past 20; 11.613 reaches it and is refused`, async () => {
      for (const [settled, expected] of [
        [11_612_999n, "held"],
        [11_613_000n, "lane_budget"],
      ] as const) {
        const owner = await newOwner();
        const [a, b] = await agentsOf(app, db, owner, 2);
        await setOwnerLimit(db, owner.id, 20n * POINT);
        await paidReply(db, { agentId: b!.agentId, ownerId: owner.id, conversationId: b!.conversationId, lane: "others", micro: settled, at: NOON });
        const run = await seedRun(db, { ownerId: owner.id, agent: a!, lane, hold: 8_387_000n, admittedAt: NOON });
        expect([settled, await refusal(preHold({ runId: run, ownerId: owner.id, agent: a!, lane }))]).toEqual([settled, expected]);
        expect((await webOf(run)).n).toBe(expected === "held" ? 1 : 0);
        // Held: the day with it is past the number — settled, its model's 8.387 and the search's 0.77.
        if (expected === "held") expect(settled + (await holdOf(run))).toBe(20n * POINT + PRICE - 1n);
      }
    });
  }

  it("another running reply for others counts by what it holds, a proactive one beside an others' one: 11.612999 held beside its 8.387 is below 20 (the search held, its price carrying the day past 20), 11.613 reaches it; an own reply's hold never counts", async () => {
    for (const [lane, held, expected] of [
      ["proactive", 11_612_999n, "held"],
      ["proactive", 11_613_000n, "lane_budget"],
      ["own", 11_613_000n, "held"],
    ] as const) {
      const owner = await newOwner();
      const [a, b] = await agentsOf(app, db, owner, 2);
      await setOwnerLimit(db, owner.id, 20n * POINT);
      const mine = await seedRun(db, { ownerId: owner.id, agent: a!, lane: "others", hold: 8_387_000n, admittedAt: NOON });
      await seedRun(db, { ownerId: owner.id, agent: b!, lane, hold: held, admittedAt: NOON });
      expect([lane, held, await refusal(preHold({ runId: mine, ownerId: owner.id, agent: a!, lane: "others" }))]).toEqual([lane, held, expected]);
    }
  });

  it("the owner's example (ruling 2026-12-12): a number of 10 with 9 used — 8 settled and the reply's own 1 — a 2-point search is made and the day ends at 11, past the number; the next search finds nothing left and is refused", async () => {
    const owner = await newOwner();
    const [a, b] = await agentsOf(app, db, owner, 2);
    await setOwnerLimit(db, owner.id, 10n * POINT);
    await paidReply(db, { agentId: b!.agentId, ownerId: owner.id, conversationId: b!.conversationId, lane: "others", micro: 8n * POINT, at: NOON });
    const run = await seedRun(db, { ownerId: owner.id, agent: a!, lane: "others", hold: POINT, admittedAt: NOON });
    const r = { runId: run, ownerId: owner.id, agent: a!, lane: "others" as const };
    const twoPoints = webConfig(2n * POINT);
    // 9 of 10: something is left, so the search is made — not refused for what it would cost.
    expect(await refusal(preHold(r, undefined, twoPoints))).toBe("held");
    // The day with it: 8 settled and the reply's 3 (its model's 1 and the search's 2) — 11, past the number.
    expect(8n * POINT + (await holdOf(run))).toBe(11n * POINT);
    // Nothing is left now: the next search is refused, and the reply goes on without it.
    expect(await refusal(preHold(r, undefined, twoPoints))).toBe("lane_budget");
    expect((await webOf(run)).n).toBe(1);
  });
});

/** A fake web engine: three results, every query recorded. */
function fakeEngine() {
  const queries: string[] = [];
  const results: WebResult[] = [1, 2, 3].map((i) => ({ url: `https://news${i}.example.com/a/${i}`, title: `新闻标题${i}`, snippet: `摘要内容${i}`, age: "2026-11-20T08:00:00Z" }));
  const engine: WebEngine & { queries: string[] } = {
    name: "fake",
    queries,
    async searchWeb(query) {
      queries.push(query);
      return { results };
    },
  };
  return engine;
}

describe("a reply whose search is refused by its owner's number", () => {
  it.each([false, true])("a zero-price group reply counts once and only its search needs points (funded %s)", async (funded) => {
    const engine = fakeEngine();
    const config = webConfig();
    config.freeDailyMicro = 0n;
    config.siteModels = config.siteModels.map((m) => ({ ...m, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 }));
    const { db: pool, blobs, searches } = app.deps;
    const box = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine });
    const gateway = scriptedGateway().callTools([{ name: SEARCH_WEB, input: { query: "weather" } }]).reply("ok");
    const k = await othersKitchen(app, db, { box, config, gateway });
    if (!funded) expect(await grant(db, k.owner.id, -10_000n * POINT)).toBe(0n);
    await k.ask("@chef weather");
    expect(await k.worker.runOnce()).toBe(true);
    expect(engine.queries).toHaveLength(funded ? 1 : 0);
    if (!funded) expect(gateway.calls[1]?.steps?.some((s) => s.results.some((r) => (r.output as { error?: string }).error === WEB_NO_MONEY))).toBe(true);
    const run = await k.lastRun();
    expect(run).toMatchObject({ lane: "others", status: "done", hold: "0" });
    expect(await k.charged(run.id)).toBe(funded ? PRICE : 0n);
    await setOwnerLimit(db, k.owner.id, OWN_KEY_NOMINAL_MICRO + (funded ? PRICE : 0n));
    await k.ask();
    expect(await k.worker.runOnce()).toBe(false);
  });

  it("goes on without the search and posts: the engine is not called, the model is told, the last call follows", async () => {
    const engine = fakeEngine();
    const config = webConfig();
    const { db: pool, blobs, searches } = app.deps;
    const box = createToolbox({ db: pool, blobs, searches, config, log: app.log, webEngine: engine });
    const inner = scriptedGateway().callTools([{ name: SEARCH_WEB, input: { query: "上海 天气" } }], { usage: { inputTokens: 900, outputTokens: 40 } }).reply("查不了，凭印象说。", { usage: { inputTokens: 1200, outputTokens: 20 } });
    let conv = "";
    const ctx = { owner: "", agent: "", own: "" };
    let first = true;
    // On its first request, others' use of the owner's Agents is brought to the owner's number: its search is refused.
    const gateway = Object.create(inner) as ModelGateway & typeof inner;
    gateway.stream = ((call: ModelCall) => {
      const events = inner.stream(call);
      return (async function* () {
        if (first) {
          first = false;
          const hold = BigInt((await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where conversation_id = $1 order by created_at desc limit 1", [conv])).rows[0]!.h);
          expect(hold).toBeGreaterThan(0n);
          await paidReply(db, { agentId: ctx.agent, ownerId: ctx.owner, conversationId: ctx.own, lane: "others", micro: 300n * POINT });
        }
        yield* events;
      })();
    }) as ModelGateway["stream"];
    const k = await othersKitchen(app, db, { box, config, gateway, onGroup: (g) => void (conv = g) });
    Object.assign(ctx, { owner: k.owner.id, agent: k.agent.id, own: k.agent.conversationId as string });
    await k.ask("@chef 上海天气怎么样？");
    expect(await k.worker.runOnce()).toBe(true);
    expect(engine.queries).toEqual([]);
    const second = inner.calls[1]!;
    expect(second.steps?.flatMap((s) => s.results.map((r) => r.output))).toEqual([{ error: WEB_LANE_BUDGET }]);
    expect(await k.posted()).toEqual(["查不了，凭印象说。"]);
    expect(await k.lastRun()).toMatchObject({ status: "done", hold: "0" });
    expect(metric("web_refused_lane_budget")).toHaveLength(1);
  });
});

describe("the triggers' early check", () => {
  it("an Agent on its owner's own provider key is refused at the trigger as the site-model Agent beside it is: one number for all the owner's Agents", async () => {
    const k = await othersKitchen(app, db, { box: undefined });
    await setOwnerLimit(db, k.owner.id, 5n * POINT);
    await paidReply(db, { agentId: k.agent.id, ownerId: k.owner.id, conversationId: k.g, lane: "others", micro: 9n * POINT });
    const provider = (await api(app, k.owner, "POST", "/api/providers", providerBody({ models: [{ name: "mine" }] }))).json;
    const byok = await mustCreateAgent(app, k.owner, { handle: "byok", name: "byok", model: { source: "provider", providerId: provider.id as string, model: "mine" }, persona: "简短。" });
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select $1, $2, 'speaker', seq from conversations where id = $1", [k.g, byok.id]);
    const queued = async () => (await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [k.g])).rowCount;
    await k.ask("@byok 你好");
    expect(await queued()).toBe(0);
    await k.ask("@chef 你好");
    expect(await queued()).toBe(0);
    // The owner is told once.
    await expect.poll(() => k.notices()).toBe(1);
  });

  it("a member's call after others' use has reached the owner's number is not called; what running replies hold does not count; the owner is told once that site day; the owner's own call is never refused", async () => {
    const k = await othersKitchen(app, db, { box: undefined });
    await setOwnerLimit(db, k.owner.id, 20n * POINT);
    // 12 points settled and 8 held by a running reply of another Agent: not reached (a hold is not used).
    await paidReply(db, { agentId: k.agent.id, ownerId: k.owner.id, conversationId: k.g, lane: "others", micro: 12n * POINT });
    const other = (await agentsOf(app, db, k.owner, 1))[0]!;
    await seedRun(db, { ownerId: k.owner.id, agent: other, lane: "others", hold: 8n * POINT, admittedAt: new Date() });
    await k.ask();
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [k.g])).rowCount).toBe(1);
    await db.query("update agent_runs set status = 'done', hold_micro = 0, finished_at = now() where owner_id = $1 and status in ('queued', 'running')", [k.owner.id]);
    // Now 20 are used: that reply has ended, and what it held is settled.
    await paidReply(db, { agentId: k.agent.id, ownerId: k.owner.id, conversationId: k.g, lane: "others", micro: 8n * POINT });
    await k.ask("@chef 还在吗");
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [k.g])).rowCount).toBe(0);
    await expect.poll(() => k.notices()).toBe(1);
    await k.ask("@chef 再问一次");
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [k.g])).rowCount).toBe(0);
    expect(await k.notices()).toBe(1);
    await k.askAsOwner();
    expect((await k.lastRun()).lane).toBe("own");
  });
});
