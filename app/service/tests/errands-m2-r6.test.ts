import { describe, expect, test } from "vitest";
import { createAgentPort, type Toolbox } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine, WebResult } from "../src/agents/tools/web/engine.ts";
import { WEB_LANE_BUDGET, WEB_NO_RESULTS, WEB_QUERY_PRIVATE, WEB_SITE_DAY, WEB_UNAVAILABLE } from "../src/agents/tools/web/tool.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { endErrand, queueTurn, requeueOnce } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import type { ModelCall, ModelGateway } from "../src/models/gateway.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, R6 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R6; D11, attack C6): a web search inside an
 * errand run's hold — re-read under the run's lock that the run is not `interrupted`, that its revision is the errand's and that the errand
 * admits it (an End committed meanwhile refuses it: C6), then `stepSearches` (the run's) and `threadSearchesPerSide` (its side's,
 * `initiator_searches` / `target_searches`) consumed in that same transaction — a refusal later in it (the money, the site's fuse) gives the
 * count back. X's query passes the guard against every note A's card lists and the four names. Every rule runs with the clamp lifted through
 * the `built` dependency; clamped, an errand run's search is milestone 1's (nothing counted on the errand), but a run marked to end unposted
 * buys none there either: no reply so marked does (port-impl.ts `holdSearch`).
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };

type Limits = { stepSearches?: number; threadSearchesPerSide?: number; siteUsdPerDay?: number };
const config = (o: Limits = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: {
    ...app.deps.config.errands,
    enabled: true,
    crossOwner: true,
    turnsPerSide: 20,
    ...(o.stepSearches !== undefined ? { stepSearches: o.stepSearches } : {}),
    ...(o.threadSearchesPerSide !== undefined ? { threadSearchesPerSide: o.threadSearchesPerSide } : {}),
  },
  tools: {
    ...app.deps.config.tools,
    enabled: true,
    web: {
      ...app.deps.config.tools.web,
      enabled: true,
      pointsMicroPerSearch: 770_350,
      costMicroUsdPerSearch: 2000,
      ...(o.siteUsdPerDay !== undefined ? { siteUsdPerDay: o.siteUsdPerDay } : {}),
    },
  },
});

type Line = Record<string, unknown>;
const logOf = (lines: Line[]) => ({ info: (o: Line) => void lines.push(o), error: () => {}, warn: () => {}, debug: () => {} });

/** The engine: every query it was sent (what left the service), answering `results` (none by default). */
function engineOf(results: WebResult[] = []): { engine: WebEngine; queries: string[] } {
  const queries: string[] = [];
  return { queries, engine: { name: "fake", searchWeb: async (q) => (queries.push(q), { results }) } };
}

/** A gateway that runs `before` (once) as the run's first model call starts — after the run's begin, before any tool call of it. */
function withBefore(g: ScriptedGateway, before: () => Promise<unknown>): ModelGateway {
  let first = true;
  return {
    async *stream(call: ModelCall) {
      if (first) {
        first = false;
        await before();
      }
      yield* g.stream(call);
    },
    listModels: (p) => g.listModels(p),
  };
}

function rig(built: Built, o: { limits?: Limits; gateway?: ScriptedGateway; before?: () => Promise<unknown>; crossOwner?: boolean; results?: WebResult[] } = {}) {
  const base = config(o.limits);
  const c: Config = o.crossOwner === false ? { ...base, errands: { ...base.errands, crossOwner: false } } : base;
  const lines: Line[] = [];
  const log = logOf(lines);
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, consultOwner: async () => "noted" };
  const { engine, queries } = engineOf(o.results);
  const gateway = o.gateway ?? scriptedGateway();
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db, blobs, searches, config: c, log, errands, webEngine: engine });
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built, toolbox, judge: scriptedJudge().answer(() => ({ "reveals_*": 0.1 })) });
  const models = o.before ? withBefore(gateway, o.before) : gateway;
  const worker = createAgentWorker({ port, models, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway, queries, lines, config: c };
}

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

type Thread = SeededErrand & { s: string; a: Actor; b: Actor };

/** Both Agents on a site model with the web search on; X's opening in S. */
async function thread(tag: string, nextSide: "initiator" | "target"): Promise<Thread> {
  const a = await signUp(app, `r6a_${tag}`);
  const b = await signUp(app, `r6b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide });
  const s = e.s!;
  await db.query(
    "update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, web_search = true where principal_id = any($1::uuid[])",
    [[e.x, e.y]],
  );
  await say(s, e.x, "你好，我替主人来问问周末的安排。", `errand:${e.errand.id}:opening`);
  return { ...e, s, a, b };
}

/** Y's answer queued (lifted), turn 1. */
async function answerDue(tag: string): Promise<Thread> {
  const e = await thread(tag, "target");
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, e.s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answerDue: owed");
  return e;
}

const LISTED = "列出笔记主人下月去成都出差";
/** X's lifted step queued, turn 2, at revision 1, a note listed `use` at 1; the errand's four names frozen (084's columns). */
async function stepDue(tag: string): Promise<Thread> {
  const e = await thread(tag, "initiator");
  const id = e.errand.id;
  await say(e.s, e.y, "对方说周六可以", `y-${tag}`);
  const note = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, false, now() - interval '1 day') returning id", [e.a.id, LISTED])).rows[0]!;
  await db.query(
    `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
     select $1, 1, 'owner', o.id, ${exactTs("o.updated_at")}, false, 'use' from owner_notes o where o.id = $2`,
    [id, note.id],
  );
  await db.query(
    `update errands set revision = 1, notes_revision = 1, initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = 'initiator',
            owner_name = '甲方冻结名', target_owner_name = '乙方冻结名', initiator_name = '小记冻结名', target_name = '对方冻结名'
      where id = $1`,
    [id],
  );
  const q = await db.tx(async (t) => {
    await lockConversation(t, e.s);
    return queueTurn(t, id, "initiator", "step", LIFT20);
  });
  if (q === "deferred") throw new Error("stepDue: owed");
  return e;
}

const counts = async (id: string) =>
  (await db.query<{ i: number; t: number }>("select initiator_searches as i, target_searches as t from errands where id = $1", [id])).rows[0]!;
const runSearches = async (id: string, step: string) =>
  (await db.query<{ n: number; micro: string }>("select web_searches as n, web_micro::text as micro from agent_runs where errand_id = $1 and errand_step = $2 order by created_at desc limit 1", [id, step])).rows[0]!;
/** What the model was handed back for its tool rounds (call `i`'s steps: every round's results so far). */
const handed = (g: ScriptedGateway, i = 1) => JSON.stringify(g.calls[i]?.steps ?? []);
const search = (query: string) => [{ name: SEARCH_WEB, input: { query } }];
const dropQueued = (id: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);

describe("R6 (D11): Y's search inside the hold is counted on its side", () => {
  test("a lifted answer for another owner's Agent can search in two rounds and both searches belong to the same target turn", async () => {
    // Lift the step count as well as the milestone clamp. With the usual one search a turn a refusal by the errand itself would
    // be indistinguishable at the engine from the old one-round rule for others. Check the second result made it all the way back.
    const e = await answerDue("rounds");
    const r = rig(LIFTED, { limits: { stepSearches: 2, threadSearchesPerSide: 3 } });
    r.gateway.callTools(search("明天北京天气预报")).callTools(search("周六上海天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.map((c) => c.steps?.length ?? 0)).toEqual([0, 1, 2]);
    expect(r.gateway.calls[1]!.toolChoice).not.toBe("none");
    expect(r.queries.length).toBe(2);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 2 });
    expect(await runSearches(e.errand.id, "answer")).toEqual({ n: 2, micro: "1540700" });
    const runs = await db.query("select lane, status, hold_micro::text as hold from agent_runs where errand_id = $1 and errand_step = 'answer'", [e.errand.id]);
    expect(runs.rows).toEqual([{ lane: "others", status: "done", hold: "0" }]);
    await dropQueued(e.errand.id);
  });

  test("a held search: target_searches + 1 (never initiator_searches), the run's web_searches 1, the engine asked once", async () => {
    const e = await answerDue("held");
    const r = rig(LIFTED);
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual(["明天北京天气预报"]);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 1 });
    expect((await runSearches(e.errand.id, "answer")).n).toBe(1);
    expect(handed(r.gateway)).toContain(WEB_NO_RESULTS);
    await dropQueued(e.errand.id);
  });

  test("the side's thread count reached (threadSearchesPerSide): refused before the engine, nothing counted, the model told; the other side's count is not Y's", async () => {
    const e = await answerDue("thread");
    await db.query("update errands set target_searches = 2, initiator_searches = 0 where id = $1", [e.errand.id]);
    const r = rig(LIFTED, { limits: { threadSearchesPerSide: 2 } });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual([]);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 2 });
    expect((await runSearches(e.errand.id, "answer")).n).toBe(0);
    expect(handed(r.gateway)).toContain(WEB_LANE_BUDGET);
    expect(r.lines.filter((l) => l.metric === "web_refused_thread_searches")).toHaveLength(1);
    await dropQueued(e.errand.id);

    // X's side at its cap does not bar Y's.
    const e2 = await answerDue("thread2");
    await db.query("update errands set initiator_searches = 2 where id = $1", [e2.errand.id]);
    const r2 = rig(LIFTED, { limits: { threadSearchesPerSide: 2 } });
    r2.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r2.worker.runOnce()).toBe(true);
    expect(r2.queries).toHaveLength(1);
    expect(await counts(e2.errand.id)).toEqual({ i: 2, t: 1 });
    await dropQueued(e2.errand.id);
  });

  test("the run's own count (stepSearches 0): refused before the engine, the side's count untouched", async () => {
    const e = await answerDue("step0");
    const r = rig(LIFTED, { limits: { stepSearches: 0 } });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual([]);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect(handed(r.gateway)).toContain(WEB_LANE_BUDGET);
    expect(r.lines.filter((l) => l.metric === "web_refused_step_searches")).toHaveLength(1);
    await dropQueued(e.errand.id);
  });

  test("a refusal later in the same transaction (the site's money fuse) gives the side's count back", async () => {
    const e = await answerDue("fuse");
    const r = rig(LIFTED, { limits: { siteUsdPerDay: 0.000001 } });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_SITE_DAY);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect((await runSearches(e.errand.id, "answer")).n).toBe(0);
    await dropQueued(e.errand.id);
  });
});

describe("R6 (D11, attack C6): the errand must still admit the run when it searches", () => {
  test("an End committed after the run began (the run `running`, marked interrupted): refused, nothing counted, nothing held", async () => {
    const e = await answerDue("end");
    const r = rig(LIFTED, {
      before: () =>
        db.tx(async (t) => {
          await lockConversation(t, e.s);
          return endErrand(t, e.errand.id, "cancelled", { by: e.a.id });
        }),
    });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect(await runSearches(e.errand.id, "answer")).toEqual({ n: 0, micro: "0" });
    expect(r.lines.filter((l) => l.metric === "web_refused_errand")).toHaveLength(1);
  });

  test("interrupted alone (the errand still open — an owner's word in S made the run stale): refused", async () => {
    const e = await answerDue("interrupted");
    const r = rig(LIFTED, { before: () => db.query("update agent_runs set interrupted = 'errand_ended' where errand_id = $1 and status = 'running'", [e.errand.id]) });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    await r.worker.runOnce();
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    await dropQueued(e.errand.id);
  });

  test("the errand's revision moved on (an extension posted meanwhile): the run's revision is no longer the errand's — refused", async () => {
    const e = await answerDue("revision");
    const r = rig(LIFTED, { before: () => db.query("update errands set revision = revision + 1 where id = $1", [e.errand.id]) });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    await r.worker.runOnce();
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    await dropQueued(e.errand.id);
  });

  test("clamped (the shipped constants): nothing is counted on the errand, and a search after an End buys nothing — the End marked the run to end unposted, as any reply so marked", async () => {
    const e = await answerDue("clamped");
    const r = rig(CLAMPED, {
      before: () =>
        db.tx(async (t) => {
          await lockConversation(t, e.s);
          return endErrand(t, e.errand.id, "cancelled", { by: e.a.id });
        }),
    });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    await r.worker.runOnce();
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect((await runSearches(e.errand.id, "answer")).n).toBe(0);
  });
});

describe("R6 (D11): X's query passes the guard against every listed note and the four names", () => {
  test("a query sharing a listed note's words never leaves the service", async () => {
    const e = await stepDue("listed");
    const r = rig(LIFTED);
    r.gateway.callTools(search("主人下月去成都出差 酒店")).reply("好的，我们定周六。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls[0]!.tools?.map((t) => t.name)).toContain(SEARCH_WEB);
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_QUERY_PRIVATE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    await dropQueued(e.errand.id);
  });

  test("a query holding one of the errand's four names (as frozen on the errand) never leaves the service", async () => {
    for (const [i, name] of ["甲方冻结名", "乙方冻结名", "小记冻结名", "对方冻结名"].entries()) {
      const e = await stepDue(`name${i}`);
      const r = rig(LIFTED);
      r.gateway.callTools(search(`${name} 成都 天气`)).reply("好的，我们定周六。");
      expect(await r.worker.runOnce()).toBe(true);
      expect(r.queries).toEqual([]);
      expect(handed(r.gateway)).toContain(WEB_QUERY_PRIVATE);
      await dropQueued(e.errand.id);
    }
  });

  test("a clean query is held and counted on X's side (initiator_searches), once a step", async () => {
    const e = await stepDue("clean");
    const r = rig(LIFTED);
    r.gateway.callTools(search("成都 周六 天气预报")).callTools(search("成都 周日 天气预报")).reply("好的，我们定周六。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual(["成都 周六 天气预报"]);
    expect(await counts(e.errand.id)).toEqual({ i: 1, t: 0 });
    expect((await runSearches(e.errand.id, "step")).n).toBe(1);
    // The second search of the same step: `stepSearches` (1) reached.
    expect(handed(r.gateway, 2)).toContain(WEB_LANE_BUDGET);
    await dropQueued(e.errand.id);
  });
});

/** `s` percent-encoded character by character: an address whose path a reader decodes to `s`, holding none of it as stored. */
const percent = (s: string) => [...s].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");

describe("X's step shows its other reader the pages it was handed: a page that holds what A keeps back is left out, the step goes (etp-INT review #5; its review)", () => {
  test.each(["title", "url"] as const)("a vault number in one page's %s (an address percent-encoded): that page is left out of the stored message, the other kept; only X's words could end the thread", async (field) => {
    const e = await stepDue(`page${field}`);
    // The query and the answer carry none of it: only a page the run was handed, stored beside the text for B to read.
    const digits = "314159265358979";
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [e.a.id, digits]);
    const url = field === "url" ? `https://example.org/${percent(digits)}` : "https://example.org/";
    const r = rig(LIFTED, {
      results: [
        { url, title: field === "title" ? digits : "日历", snippet: "日期" },
        { url: "https://weather.example.test/b", title: "成都天气", snippet: "晴" },
      ],
    });
    r.gateway.callTools(search("成都 周六 天气预报")).reply("好的，我们定周六。〔w1〕〔w2〕");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual(["成都 周六 天气预报"]);
    expect((await db.query("select state from errands where id = $1", [e.errand.id])).rows).toEqual([{ state: "open" }]);
    const posted = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [e.s, e.x])).rows[0]!.body;
    expect(posted.text).toBe("好的，我们定周六。");
    expect(posted.webSources).toEqual([{ n: 2, url: "https://weather.example.test/b", title: "成都天气" }]);
    expect((posted.webCites as Array<{ n: number }>).map((c) => c.n)).toEqual([2]);
    expect(JSON.stringify(posted).includes(digits) || JSON.stringify(posted).includes(percent(digits))).toBe(false);
    await dropQueued(e.errand.id);
  });

  test("every page left out: none is stored, and the message still says its run was handed pages (its own links stay plain text)", async () => {
    const e = await stepDue("pagesall");
    const digits = "271828182845904";
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [e.a.id, digits]);
    const r = rig(LIFTED, { results: [{ url: `https://example.org/${digits}`, title: "日历", snippet: "日期" }] });
    r.gateway.callTools(search("成都 周六 天气预报")).reply("好的，我们定周六。");
    expect(await r.worker.runOnce()).toBe(true);
    const posted = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [e.s, e.x])).rows[0]!.body;
    expect([posted.text, posted.webSources, posted.webCites, posted.plainLinks]).toEqual(["好的，我们定周六。", undefined, undefined, true]);
    await dropQueued(e.errand.id);
  });
});

describe("R6 fix round 1 (the task review's BLOCK findings)", () => {
  test("finding 1: a note A's card lists is guarded even after X lost the right to read it (shared notes off; memory off)", async () => {
    for (const [i, off] of ["shared_notes = false", "memory = false"].entries()) {
      const e = await stepDue(`cardnote${i}`);
      await db.query(`update agents set ${off} where principal_id = $1`, [e.x]);
      const r = rig(LIFTED);
      r.gateway.callTools(search("主人下月去成都出差 酒店")).reply("好的，我们定周六。");
      expect(await r.worker.runOnce()).toBe(true);
      expect(r.gateway.calls[0]!.tools?.map((t) => t.name)).toContain(SEARCH_WEB);
      expect(r.queries).toEqual([]);
      expect(handed(r.gateway)).toContain(WEB_QUERY_PRIVATE);
      await dropQueued(e.errand.id);
    }
  });

  test("finding 3: a retry of the same turn (the run failed after searching, the turn queued again) does not get stepSearches afresh", async () => {
    const e = await answerDue("retry");
    const r = rig(LIFTED);
    r.gateway.callTools(search("明天北京天气预报")).fail("provider_unavailable");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual(["明天北京天气预报"]);
    await dropQueued(e.errand.id);
    const again = await db.tx(async (t) => {
      await lockConversation(t, e.s);
      return requeueOnce(t, e.errand.id, "target", "answer", { free: true, ...LIFT20 });
    });
    expect(typeof again).toBe("object");
    const r2 = rig(LIFTED);
    r2.gateway.callTools(search("后天北京天气预报")).reply("周六可以。");
    expect(await r2.worker.runOnce()).toBe(true);
    expect(r2.queries).toEqual([]);
    expect(handed(r2.gateway)).toContain(WEB_LANE_BUDGET);
    expect(r2.lines.filter((l) => l.metric === "web_refused_step_searches")).toHaveLength(1);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 1 });
    await dropQueued(e.errand.id);
  });

  // (Hardening, I3 step 4 review: with the switch already off the answer is refused at its admission — no call at all,
  // tests/errands-cross-switch.test.ts; here it is switched off once the answer was admitted, before its search.)
  test("finding 5: ERRANDS.crossOwner off for a cross-owner thread refuses the search (errand), nothing counted", async () => {
    const e = await answerDue("crossoff");
    const r: ReturnType<typeof rig> = rig(LIFTED, { before: async () => void (r.config.errands = { ...r.config.errands, crossOwner: false }) });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    await r.worker.runOnce();
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect(r.lines.filter((l) => l.metric === "web_refused_errand")).toHaveLength(1);
    await dropQueued(e.errand.id);
  });

  test("finding 5: the thread passed its lifetime (72 h from opened_at) while the answer ran: refused (errand), nothing counted", async () => {
    const e = await answerDue("lifetime");
    const r = rig(LIFTED, { before: () => db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [e.errand.id]) });
    r.gateway.callTools(search("明天北京天气预报")).reply("周六可以。");
    await r.worker.runOnce();
    expect(r.queries).toEqual([]);
    expect(handed(r.gateway)).toContain(WEB_UNAVAILABLE);
    expect(await counts(e.errand.id)).toEqual({ i: 0, t: 0 });
    expect(r.lines.filter((l) => l.metric === "web_refused_errand")).toHaveLength(1);
    await dropQueued(e.errand.id);
  });

  test("finding 8: a reference number already in X's input is never minted for a search result, so quoting it attaches nothing", async () => {
    const e = await stepDue("refs");
    await say(e.s, e.y, "我上次查到的是这个〔w1〕", "y2-refs");
    await db.query("update agent_runs set covers_seq = (select max(seq) from messages where conversation_id = $2) where errand_id = $1 and status = 'queued'", [e.errand.id, e.s]);
    const r = rig(LIFTED, { results: [{ url: "https://weather.example.test/a", title: "成都天气", snippet: "周六晴" }] });
    r.gateway.callTools(search("成都 周六 天气预报")).reply("你说的〔w1〕我看过了，好的，我们定周六。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.queries).toEqual(["成都 周六 天气预报"]);
    // The thread's own 〔w1〕 reached the step's request.
    expect(JSON.stringify(r.gateway.calls[0])).toContain("〔w1〕");
    const posted = (await db.query<{ body: { webCites?: unknown[] } }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [e.s, e.x])).rows[0]!;
    expect(posted.body.webCites ?? []).toEqual([]);
    await dropQueued(e.errand.id);
  });
});
