import { describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { loadConfig } from "../src/config.ts";
import { siteModelSpend, siteSpendWatch } from "../src/metering/site-spend.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner } from "./helpers/operators.ts";

/**
 * What the site itself spends on its models a day (src/metering/site-spend.ts): summed from what was really spent, read by operators on
 * 站点模型, with a warning at 80 % and 100 % of one deployment number. Nobody is refused because of it (the product owner, 2026-12-16).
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

/** One settled call: its cost in points, and of it its searches', its source, purpose and moment. */
async function settled(ownerId: string, points: number, o: { source?: "site" | "provider"; purpose?: string; web?: number; at?: Date; forgiven?: boolean } = {}) {
  const micro = Math.round(points * 1_000_000);
  await db.query(
    `insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, forgiven_micro, web_micro, outcome, created_at)
     values ($1, $2, $3, 'fast', $4, $5, $6, $7, 'done', $8)`,
    [ownerId, o.purpose ?? "reply", o.source ?? "site", micro, o.forgiven ? 0 : micro, o.forgiven ? micro : 0, Math.round((o.web ?? 0) * 1_000_000), o.at ?? NOON],
  );
}

describe("what the site spent on its models", () => {
  it("is every settled call on a site model at its true cost — replies, memory, drafts, and what was forgiven —, per accounting day; not searches, not people's own keys", async () => {
    const a = await signUp(people, "spenda");
    const b = await signUp(people, "spendb");
    expect(await siteModelSpend(db, app.deps.config, NOON)).toEqual([]);
    await settled(a.id, 1000);
    await settled(b.id, 250, { purpose: "memory" });
    await settled(b.id, 50, { purpose: "draft" });
    await settled(a.id, 200, { forgiven: true });
    await settled(a.id, 13.5, { web: 13 });
    await settled(a.id, 0, { source: "provider" });
    // 2026-12-15 16:00 UTC is the 16th's first instant in Shanghai.
    await settled(a.id, 100, { at: new Date("2026-12-15T16:00:00Z") });
    await settled(a.id, 4000, { at: new Date("2026-12-15T15:59:59Z") });
    await settled(a.id, 9000, { at: new Date("2026-12-09T04:00:00Z") });
    // One point is $0.001: 1 600.5 points are $1.6005.
    expect(await siteModelSpend(db, app.deps.config, NOON)).toEqual([{ day: "2026-12-16", microUsd: 1_600_500n }]);
    expect(await siteModelSpend(db, app.deps.config, NOON, 7)).toEqual([
      { day: "2026-12-16", microUsd: 1_600_500n },
      { day: "2026-12-15", microUsd: 4_000_000n },
    ]);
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
    // The next site day starts over; one that passes both lines between two reads is said once, as the higher.
    const next = new Date("2026-12-17T04:00:00Z");
    await settled(a.id, 5000, { at: next });
    await watch(next);
    await watch(next);
    expect(lines.map((l) => l.share)).toEqual([80, 100, 100]);
    const unread = { query: () => Promise.reject(new Error("read")) } as unknown as typeof db;
    await siteSpendWatch({ db: unread, config: { ...app.deps.config, siteModelsWarnUsdPerDay: null }, log })(NOON);
    expect(lines).toHaveLength(3);
  });

  it("is read on 站点模型 with the models: today and the last 7 days in US dollars, and the number operators are warned at", async () => {
    await clearOperators(db);
    const o = await enrolledOwner(app, db);
    const read = async () => (await o.b.call("GET", "/api/admin/site-models")).json.spent;
    expect(await read()).toEqual({ today: "0", days: [], warnUsdPerDay: null });
    const a = await signUp(people, "spendread");
    const now = new Date();
    const day = siteDay(now, app.deps.config.siteTimezone);
    await settled(a.id, 1234.5, { at: now });
    expect(await read()).toEqual({ today: "1.2345", days: [{ day, usd: "1.2345" }], warnUsdPerDay: null });
  });

  it("the number is US dollars above 0, or none; anything else stops the start, naming it", () => {
    const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "https://site.example.test", AUTH_SECRET: "a".repeat(32), PROVIDER_KEY_SECRET: "b".repeat(32) };
    const of = (v?: string) => loadConfig({ ...base, ...(v === undefined ? {} : { SITE_MODELS_WARN_USD_PER_DAY: v }) }).siteModelsWarnUsdPerDay;
    expect([of(), of(""), of("20"), of("2.5")]).toEqual([null, null, 20, 2.5]);
    for (const v of ["0", "-1", "20 USD", "1e3", "0.0000001"]) expect(() => of(v), v).toThrow(/SITE_MODELS_WARN_USD_PER_DAY/);
  });
});
