import { describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { loadConfig } from "../src/config.ts";
import { JUDGEMENT_MICRO_USD, siteSpend, siteSpendWatch } from "../src/metering/site-spend.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner } from "./helpers/operators.ts";

/**
 * What the site itself spends a day (src/metering/site-spend.ts) — its models, web searches, pictures and judgements —, summed from the
 * records there are, read by operators on 模型与功能, with a warning at 80 % and 100 % of one deployment number. Nobody is refused because
 * of it (the product owner, 2026-12-16).
 * Synthetic records only.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ...ADMIN_ENV, SITE_TIMEZONE: "Asia/Shanghai" }, agentWorker: false });
const NOON = new Date("2026-12-16T04:00:00Z"); // 12:00 in Shanghai
/** People, as the helpers reach the site's own host (the back office has another). */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

/** One settled call: its cost in points, and of it its searches', its source, purpose and moment; whether its usage was estimated. */
async function settled(ownerId: string, points: number, o: { source?: "site" | "provider"; purpose?: string; web?: number; at?: Date; forgiven?: boolean; estimated?: boolean } = {}) {
  const micro = Math.round(points * 1_000_000);
  await db.query(
    `insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, forgiven_micro, web_micro, outcome, created_at, estimated)
     values ($1, $2, $3, 'fast', $4, $5, $6, $7, 'done', $8, $9)`,
    [ownerId, o.purpose ?? "reply", o.source ?? "site", micro, o.forgiven ? 0 : micro, o.forgiven ? micro : 0, Math.round((o.web ?? 0) * 1_000_000), o.at ?? NOON, o.estimated ?? false],
  );
}

/**
 * One call on a site model that failed with nothing written (nobody pays for it) after its upstream read `input` tokens, at `inPrice`
 * micro-points a token, as its run was admitted; `reported`: the upstream said how many (else the count is the service's own).
 * `forgiven`: recorded at that cost, all of it forgiven, as settlement does since 2026-12-23; before, at 0.
 */
async function failed(ownerId: string, input: number, inPrice: number, reported = true, forgiven = false) {
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, owner_id, status, source, model, charge_to, input_micro_per_token, output_micro_per_token, finished_at)
     values ('draft', $1, 'done', 'site', 'fast', 'balance', $2, 99, now()) returning id`,
    [ownerId, inPrice],
  );
  await db.query(
    `insert into usage_records (owner_id, run_id, purpose, source, model, input_tokens, output_tokens, estimated, cost_micro, forgiven_micro, outcome, created_at)
     values ($1, $2, 'draft', 'site', 'fast', $3, 0, $4, $6, $6, 'failed', $5)`,
    [ownerId, run.rows[0]!.id, input, !reported, NOON, forgiven ? input * inPrice : 0],
  );
}

/** The days' totals alone. */
const totals = async (now: Date, days?: number) => (await siteSpend(db, app.deps.config, now, days)).map(({ parts: _parts, ...d }) => d);
/** A site day's money for searches, its pictures and its judgements, as their own rows keep them. */
async function others(day: string, o: { searches?: number; pictures?: number; judgements?: number }) {
  if (o.searches !== undefined) await db.query("insert into web_search_days (scope, day, searches, spent_micro_usd) values ('site', $1::date, 1, $2)", [day, o.searches]);
  if (o.pictures !== undefined) await db.query("insert into image_days (day, dispatched, spent_micro_usd) values ($1::date, 1, $2)", [day, o.pictures]);
  if (o.judgements !== undefined) await db.query("insert into judge_usage (day, calls) values ($1::date, $2)", [day, o.judgements]);
}

describe("what the site spent on its models", () => {
  it("is every settled call on a site model at its true cost — replies, memory, drafts, and what was forgiven —, per accounting day; not searches, not people's own keys", async () => {
    const a = await signUp(people, "spenda");
    const b = await signUp(people, "spendb");
    expect(await totals(NOON)).toEqual([]);
    await settled(a.id, 1000);
    await settled(b.id, 250, { purpose: "memory" });
    await settled(b.id, 50, { purpose: "draft" });
    await settled(a.id, 200, { forgiven: true });
    await settled(a.id, 13.5, { web: 13 });
    // A call on somebody's own key costs the site nothing, whatever it is recorded at.
    await settled(a.id, 777, { source: "provider" });
    // 2026-12-15 16:00 UTC is the 16th's first instant in Shanghai.
    await settled(a.id, 100, { at: new Date("2026-12-15T16:00:00Z") });
    await settled(a.id, 4000, { at: new Date("2026-12-15T15:59:59Z") });
    await settled(a.id, 9000, { at: new Date("2026-12-09T04:00:00Z") });
    // One point is $0.001: 1 600.5 points are $1.6005.
    expect(await totals(NOON)).toEqual([{ day: "2026-12-16", microUsd: 1_600_500n, estimated: false }]);
    expect(await totals(NOON, 7)).toEqual([
      { day: "2026-12-16", microUsd: 1_600_500n, estimated: false },
      { day: "2026-12-15", microUsd: 4_000_000n, estimated: false },
    ]);
  });

  it("a call that failed with nothing written is charged to nobody, yet what its upstream read is the site's: counted at its admitted price; a day with a count the service estimated says it is an estimate", async () => {
    const a = await signUp(people, "spendfail");
    // 1 000 000 tokens read at 3 micro-points: 3 points, $0.003.
    await failed(a.id, 1_000_000, 3);
    expect(await totals(NOON)).toEqual([{ day: "2026-12-16", microUsd: 3_000n, estimated: false }]);
    // The upstream said nothing of what it read: the service's own count is an estimate, and so is the day's figure.
    await failed(a.id, 2_000_000, 3, false);
    expect(await totals(NOON)).toEqual([{ day: "2026-12-16", microUsd: 9_000n, estimated: true }]);
    // One recorded at its true cost, forgiven, is counted once: 500 000 × 3 micro-points, $0.0015.
    await failed(a.id, 500_000, 3, true, true);
    expect(await totals(NOON)).toEqual([{ day: "2026-12-16", microUsd: 10_500n, estimated: true }]);
    // A call whose usage was not reported and that cost something: estimated too. One that cost nothing changes nothing.
    await settled(a.id, 1, { estimated: true, at: new Date("2026-12-15T04:00:00Z") });
    await settled(a.id, 0, { estimated: true, at: new Date("2026-12-14T04:00:00Z") });
    await settled(a.id, 2, { at: new Date("2026-12-14T04:00:00Z") });
    expect(await totals(NOON, 7)).toEqual([
      { day: "2026-12-16", microUsd: 10_500n, estimated: true },
      { day: "2026-12-15", microUsd: 1_000n, estimated: true },
      { day: "2026-12-14", microUsd: 2_000n, estimated: false },
    ]);
  });

  it("counts everything the site paid that day, each part by itself: searches at what they cost, pictures and judgements at what one is taken to cost, which makes the day an estimate", async () => {
    const a = await signUp(people, "spendall");
    await settled(a.id, 2100);
    await others("2026-12-16", { searches: 310_000, pictures: 750_000, judgements: 10_000 });
    // A day with nothing but searches is a day the site paid for; nothing of a day before the ones asked for is read.
    await others("2026-12-15", { searches: 7_000 });
    await others("2026-12-01", { searches: 9_000_000, pictures: 9_000_000, judgements: 9_000 });
    // The first version's per-owner counters are nobody's money.
    await db.query("insert into web_search_days (scope, day, searches, spent_micro_usd) values ('someone', '2026-12-16', 1, 5000000)");
    const judged = 10_000n * JUDGEMENT_MICRO_USD;
    expect(await siteSpend(db, app.deps.config, NOON, 7)).toEqual([
      { day: "2026-12-16", microUsd: 3_160_000n + judged, estimated: true, parts: { models: 2_100_000n, searches: 310_000n, pictures: 750_000n, judgements: judged } },
      { day: "2026-12-15", microUsd: 7_000n, estimated: false, parts: { models: 0n, searches: 7_000n, pictures: 0n, judgements: 0n } },
    ]);
  });

  it("the warning is about all of it: pictures and searches alone reach the line with no reply at all", async () => {
    const lines: Array<Record<string, unknown>> = [];
    const watch = siteSpendWatch({ db, config: { ...app.deps.config, siteModelsWarnUsdPerDay: 1 }, log: { warn: (o: object) => void lines.push(o as Record<string, unknown>) } });
    await others("2026-12-16", { searches: 300_000, pictures: 500_000 });
    await watch(NOON);
    expect(lines).toEqual([{ metric: "site_models_spend", share: 80, usdPerDay: 1 }]);
  });

  it("operators are warned at 80 % and at 100 % of the deployment's number, each once a site day; with none set nothing is read", async () => {
    const a = await signUp(people, "spendwarn");
    const lines: Array<Record<string, unknown>> = [];
    const log = { warn: (o: object) => void lines.push(o as Record<string, unknown>) };
    const watch = siteSpendWatch({ db, config: { ...app.deps.config, siteModelsWarnUsdPerDay: 1 }, log });
    await settled(a.id, 799);
    await watch(NOON);
    expect(lines).toEqual([]);
    await settled(a.id, 1);
    await watch(NOON);
    await watch(NOON);
    expect(lines).toEqual([{ metric: "site_models_spend", share: 80, usdPerDay: 1 }]);
    await settled(a.id, 200);
    await watch(NOON);
    await watch(NOON);
    expect(lines.map((l) => l.share)).toEqual([80, 100]);
    // The next site day starts over; one that passes both lines between two reads says both, in one line.
    const next = new Date("2026-12-17T04:00:00Z");
    await settled(a.id, 5000, { at: next });
    await watch(next);
    await watch(next);
    expect(lines.slice(2)).toEqual([{ metric: "site_models_spend", share: 100, passed: [80, 100], usdPerDay: 1 }]);
    const unread = { query: () => Promise.reject(new Error("read")) } as unknown as typeof db;
    await siteSpendWatch({ db: unread, config: { ...app.deps.config, siteModelsWarnUsdPerDay: null }, log })(NOON);
    expect(lines).toHaveLength(3);
  });

  it("is read on 模型与功能 with the models: today and the last 7 days in US dollars, and the number operators are warned at", async () => {
    await clearOperators(db);
    const o = await enrolledOwner(app, db);
    const read = async () => (await o.b.call("GET", "/api/admin/site")).json.spent;
    const none = { models: "0", searches: "0", pictures: "0", judgements: "0" };
    expect(await read()).toEqual({ today: "0", todayEstimated: false, parts: none, days: [], warnUsdPerDay: null });
    const a = await signUp(people, "spendread");
    const now = new Date();
    const day = siteDay(now, app.deps.config.siteTimezone);
    await settled(a.id, 1234.5, { at: now });
    expect(await read()).toEqual({ today: "1.2345", todayEstimated: false, parts: { ...none, models: "1.2345" }, days: [{ day, usd: "1.2345", estimated: false }], warnUsdPerDay: null });
    await settled(a.id, 1, { at: now, estimated: true });
    expect(await read()).toEqual({ today: "1.2355", todayEstimated: true, parts: { ...none, models: "1.2355" }, days: [{ day, usd: "1.2355", estimated: true }], warnUsdPerDay: null });
    await others(day, { searches: 7_000, pictures: 14_000 });
    expect(await read()).toEqual({ today: "1.2565", todayEstimated: true, parts: { ...none, models: "1.2355", searches: "0.007", pictures: "0.014" }, days: [{ day, usd: "1.2565", estimated: true }], warnUsdPerDay: null });
  });

  it("the number is US dollars above 0, or none; anything else stops the start, naming it", () => {
    const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "https://site.example.test", AUTH_SECRET: "a".repeat(32), PROVIDER_KEY_SECRET: "b".repeat(32) };
    const of = (v?: string) => loadConfig({ ...base, ...(v === undefined ? {} : { SITE_MODELS_WARN_USD_PER_DAY: v }) }).siteModelsWarnUsdPerDay;
    expect([of(), of(""), of("20"), of("2.5")]).toEqual([null, null, 20, 2.5]);
    for (const v of ["0", "-1", "20 USD", "1e3", "0.0000001"]) expect(() => of(v), v).toThrow(/SITE_MODELS_WARN_USD_PER_DAY/);
  });
});
