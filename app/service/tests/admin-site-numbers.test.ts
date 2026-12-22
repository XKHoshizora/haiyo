import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { reconcile } from "../src/admin/audit.ts";
import { lockAgent } from "../src/agents/store.ts";
import { holdSearch, recordSearch } from "../src/agents/tools/web/hold.ts";
import { admitRun, memoryLeft } from "../src/metering/admit.ts";
import { settle } from "../src/metering/settle.ts";
import { othersLimitOf, othersReplyCeilingMicro } from "../src/metering/others.ts";
import { lockPots } from "../src/metering/wallet.ts";
import { nextDay, publishSiteNumbers, searchRoom, siteNumber } from "../src/site-numbers.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { ESTIMATE, METER_ENV, meteredAgent, runningRun, type MeteredAgent } from "./helpers/metering.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, type Answer, type Owner } from "./helpers/operators.ts";

/**
 * 每日额度, service side (docs/design/2026-12-16-free-allowance.md §4; src/site-numbers.ts): the owner changes the free points a day,
 * others' daily part, memory's daily amount and the search and picture prices with `siteNumber.set` / `siteNumber.clear`.
 * The page reads `GET /api/admin/site-numbers`. A daily amount changes at the next reset and can be taken back before; a price at once, and
 * a reply keeps the prices it was admitted at; typing errors are refused; every change is in the audit, its receipt and the page's list.
 * The deployment here: 200 points a day, 300 for others, 20 for memory, 13 a search, 25 a picture.
 */

const M = 1_000_000n;
const { app, db } = useApp({
  env: {
    ...ADMIN_ENV,
    ...METER_ENV,
    RATE_LIMIT_SCALE: "1000",
    FREE_DAILY_POINTS: "200",
    TOOLS: JSON.stringify({ web: { pointsMicroPerSearch: 13_000_000 } }),
    IMAGES: JSON.stringify({ enabled: true, model: { baseUrl: "https://pictures.example.test/v1", apiKeyEnv: "METER_UPSTREAM_KEY", pointsMicro: 25_000_000, costMicroUsd: 25_000 }, siteUsdPerDay: 5 }),
  },
  agentWorker: false,
});
/** The app's one configuration (the harness makes the app per file: read it inside tests and hooks). */
const cfg = () => app.deps.config;

/** The app as the people's helpers reach it: on the user host. */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

beforeEach(async () => {
  await clearOperators(db);
  // The clean-up between tests emptied `site_settings` under the app: its numbers are published from what is there now.
  await publishSiteNumbers(db, cfg());
});

const today = () => siteDay(new Date(), cfg().siteTimezone);
const tomorrow = () => nextDay(new Date(), cfg().siteTimezone);
const body = (input: Record<string, unknown>) => ({ operationId: randomUUID(), input, reasonCategory: "other" });
type Body = ReturnType<typeof body>;
const post = (o: Owner, command: string, b: Body): Promise<Answer> => o.b.call("POST", `/api/admin/commands/${command}`, b);
/** 修改, as the page sends it: the value, the entry and the site day the page showed, the value again past threefold. */
const set = (o: Owner, name: string, expected: unknown, value: bigint, again?: bigint, day = today()) =>
  post(o, "siteNumber.set", body({ name, expected, day, value: Number(value), ...(again === undefined ? {} : { again: Number(again) }) }));
/** 撤回 a change still waiting, as the page sends it. */
const withdraw = (o: Owner, name: string, expected: unknown, day = today()) => post(o, "siteNumber.clear", body({ name, expected, day, action: "withdraw" }));
/** 恢复 the deployment's value, as the page sends it (the value again past threefold). */
const restore = (o: Owner, name: string, expected: unknown, again?: bigint, day = today()) =>
  post(o, "siteNumber.clear", body({ name, expected, day, action: "restore", ...(again === undefined ? {} : { again: Number(again) }) }));
const yesterday = () => siteDay(new Date(Date.now() - 86_400_000), cfg().siteTimezone);
interface Row {
  name: string;
  value: string | null;
  source: string;
  entry: Record<string, unknown> | null;
  next: { value: string; from: string; at: string; source: string } | null;
  [k: string]: unknown;
}
const page = async (o: Owner) => {
  const answer = await o.b.call("GET", "/api/admin/site-numbers");
  expect(answer.status).toBe(200);
  return { ...answer.json, rows: Object.fromEntries((answer.json.numbers as Row[]).map((r) => [r.name, r])) as Record<string, Row> };
};
const stored = async () => (await db.query<{ value: Record<string, unknown> }>("select value from site_settings where name = 'site_numbers'")).rows.map((r) => r.value);
/** An entry written as if the reset it waited for had come (the day is the accounting zone's), and published as a page read would. */
const inEffect = async (numbers: Record<string, unknown>) => {
  await db.query("insert into site_settings (name, value, audit_id) values ('site_numbers', $1::jsonb, 1) on conflict (name) do update set value = excluded.value", [JSON.stringify(numbers)]);
  await publishSiteNumbers(db, cfg());
};
const audit = async () =>
  (await db.query<{ command: string; outcome: string; target_ids: string[]; fields: Record<string, unknown> }>("select command, outcome, target_ids, fields from admin_audit where actor <> 'maintenance' order by id")).rows;
const usage = async (who: Actor) => (await api(people, who, "GET", "/api/usage")).json;

describe("每日额度: the page", () => {
  it("one row per number at the deployment's values, what may be typed, and whether the site uses it; no change yet", async () => {
    const o = await enrolledOwner(app, db);
    const p = await page(o);
    expect(p.today).toBe(today());
    expect(p.numbers.map((r: Row) => [r.name, r.value, r.deployed, r.source, r.entry, r.next])).toEqual([
      ["freeDaily", "200", "200", "deployment", null, null],
      ["othersDaily", "300", "300", "deployment", null, null],
      ["memoryDaily", "20", "20", "deployment", null, null],
      ["searchPrice", "13", "13", "deployment", null, null],
      ["picturePrice", "25", "25", "deployment", null, null],
    ]);
    expect(p.numbers.map((r: Row) => [r.name, r.kind, r.min, r.max, r.whole, r.available])).toEqual([
      ["freeDaily", "daily", "50", "10000", true, true],
      ["othersDaily", "daily", "10", "2000", true, true],
      ["memoryDaily", "daily", "0", "200", true, true],
      ["searchPrice", "price", "0", "100", false, true],
      ["picturePrice", "price", "0", "500", false, true],
    ]);
    // The search is off in this deployment (no engine): the page says the price is not used now.
    expect(p.rows.searchPrice!.on).toBe(false);
    expect(p.history).toEqual([]);
  });
});

describe("每日额度: today's people", () => {
  it("says how many came today and how many used up their free points, from the rows there are: who signed in or said something, whose day's use reached the amount", async () => {
    const o = await enrolledOwner(app, db);
    expect((await page(o)).people).toEqual({ came: 0, usedUp: 0 });
    const signedIn = await signUp(people, "sn_came");
    const spoke = await signUp(people, "sn_spoke");
    const away = await signUp(people, "sn_away");
    const { conversationId } = await befriend(people, spoke, away);
    /** Two of them signed in days ago, and their sign-in was last extended then. */
    const signedInLongAgo = () =>
      db.query(`update "session" set "createdAt" = now() - interval '3 days', "updatedAt" = now() - interval '3 days'
                 where "userId" in (select auth_user_id from principals where id = any($1::uuid[]))`, [[spoke.id, away.id]]);
    await signedInLongAgo();
    await db.query("update messages set created_at = now() - interval '3 days'");
    expect((await page(o)).people).toEqual({ came: 1, usedUp: 0 });
    expect((await api(people, spoke, "POST", `/api/conversations/${conversationId}/messages`, { text: "在吗", clientTxn: "sn-came" })).status).toBe(201);
    // What was said counts by itself, whatever the request did to the sign-in. The one away did neither.
    await signedInLongAgo();
    expect((await page(o)).people).toEqual({ came: 2, usedUp: 0 });
    const used = (who: Actor, day: string, micro: bigint) =>
      db.query("insert into free_usage (owner_id, day, used_micro) values ($1, $2::date, $3) on conflict (owner_id, day) do update set used_micro = excluded.used_micro", [who.id, day, micro.toString()]);
    // The amount itself is used up; a little less is not; yesterday's is over. The one away counts: others' use of an Agent spends its owner's.
    await used(signedIn, today(), 200n * M);
    await used(spoke, today(), 200n * M - 1n);
    await used(away, today(), 200n * M);
    await used(spoke, yesterday(), 200n * M);
    expect((await page(o)).people).toEqual({ came: 2, usedUp: 2 });
    // Against today's amount, which a change waiting for the next reset does not move.
    expect((await set(o, "freeDaily", null, 300n * M)).status).toBe(200);
    expect((await page(o)).people).toEqual({ came: 2, usedUp: 2 });
  });
});

describe("每日额度: a daily amount", () => {
  it("changes at the next reset: today stays what it was for everybody, and until then the change can be taken back; the receipt, the audit row and the page's list say what, when and by whom", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sn_daily");
    expect((await usage(person)).free.allowance).toBe("200");

    const r = await set(o, "freeDaily", null, 300n * M);
    expect(r.status).toBe(200);
    const entry = { value: 300_000_000, from: tomorrow(), earlier: null };
    expect(r.json.receipt.result).toEqual({ name: "freeDaily", kind: "set", before: "200", after: "300", from: tomorrow(), at: expect.any(String), entry });
    expect(await stored()).toEqual([{ freeDaily: entry }]);
    // The running app has it at once (no restart) — for tomorrow; today is the deployment's.
    expect([siteNumber(cfg(), "freeDaily", today()), siteNumber(cfg(), "freeDaily", tomorrow())]).toEqual([200n * M, 300n * M]);
    expect((await usage(person)).free).toMatchObject({ allowance: "200", resetsAt: r.json.receipt.result.at });
    const p = await page(o);
    expect(p.rows.freeDaily).toMatchObject({ value: "200", source: "deployment", entry, next: { value: "300", from: tomorrow(), at: p.resetsAt, source: "backOffice" } });
    expect((await audit()).at(-1)).toEqual({ command: "siteNumber.set", outcome: "ok", target_ids: ["number:freeDaily"], fields: { before: "200000000", after: "300000000", from: tomorrow() } });
    expect(p.history).toEqual([{ at: r.json.receipt.at, name: "freeDaily", kind: "set", before: "200", after: "300", from: tomorrow(), effectiveAt: r.json.receipt.result.at, operator: "所有者" }]);

    // Taken back before the reset: nothing of it ever reached anybody.
    const back = await withdraw(o, "freeDaily", entry);
    expect(back.json.receipt.result).toMatchObject({ name: "freeDaily", kind: "withdraw", before: "300", after: "200", from: today(), at: null, entry: null });
    expect(await stored()).toEqual([]);
    expect(siteNumber(cfg(), "freeDaily", tomorrow())).toBe(200n * M);
    const after = await page(o);
    expect(after.rows.freeDaily).toMatchObject({ value: "200", entry: null, next: null });
    expect(after.history.map((h: Row) => [h.kind, h.before, h.after])).toEqual([["withdraw", "300", "200"], ["set", "200", "300"]]);
    expect(await reconcile(db)).toMatchObject({ hashMismatch: [], operationWithoutAudit: [] });
  });

  it("once in effect it is what every reader of the day has: the usage page, the wallet's pots, the person's numbers; 恢复 waits for the next reset too, and can itself be taken back", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sn_reset");
    await inEffect({ freeDaily: { value: 300_000_000, from: today(), earlier: null }, othersDaily: { value: 150_000_000 }, memoryDaily: { value: 40_000_000 } });
    const seen = await usage(person);
    expect([seen.free.allowance, seen.memory.allowance]).toEqual(["300", "40"]);
    expect((await db.tx((t) => lockPots(t, cfg(), person.id, new Date()))).pots.A).toBe(300n * M);
    expect(await othersLimitOf(db, cfg(), person.id, new Date())).toBe(150n * M);
    expect(await memoryLeft(db, cfg(), person.id, new Date())).toBe(40n * M);
    // An owner's own number for others still wins over the site's.
    await db.query("update accounts set others_points_micro = $2 where principal_id = $1", [person.id, (77n * M).toString()]);
    expect(await othersLimitOf(db, cfg(), person.id, new Date())).toBe(77n * M);
    expect((await api(people, person, "GET", "/api/me/others-use")).json.limit).toBe("77");

    // 恢复: the deployment's 200 from tomorrow; today's 300 stays.
    const p = await page(o);
    const r = await restore(o, "freeDaily", p.rows.freeDaily!.entry);
    const waiting = { value: null, from: tomorrow(), earlier: 300_000_000 };
    expect(r.json.receipt.result).toMatchObject({ kind: "restore", before: "300", after: "200", from: tomorrow(), entry: waiting });
    expect([siteNumber(cfg(), "freeDaily", today()), siteNumber(cfg(), "freeDaily", tomorrow())]).toEqual([300n * M, 200n * M]);
    expect((await usage(person)).free.allowance).toBe("300");
    expect((await page(o)).rows.freeDaily).toMatchObject({ value: "300", source: "backOffice", next: { value: "200", source: "deployment" } });
    // Taken back: the back office's 300 stays, as it was.
    const again = await withdraw(o, "freeDaily", waiting);
    expect(again.json.receipt.result).toMatchObject({ kind: "withdraw", before: "200", after: "300", entry: { value: 300_000_000 } });
    expect(siteNumber(cfg(), "freeDaily", tomorrow())).toBe(300n * M);
    // Today's own value typed again drops a waiting change instead of scheduling it — and the list says it was taken back.
    const raised = await set(o, "freeDaily", { value: 300_000_000 }, 400n * M);
    expect(raised.json.receipt.result.entry).toEqual({ value: 400_000_000, from: tomorrow(), earlier: 300_000_000 });
    const same = await set(o, "freeDaily", raised.json.receipt.result.entry, 300n * M);
    expect(same.json.receipt.result).toMatchObject({ kind: "withdraw", before: "400", after: "300", from: today(), entry: { value: 300_000_000 } });
    // (A step that changed nothing is not listed.)
    expect((await set(o, "freeDaily", { value: 300_000_000 }, 300n * M)).json.receipt.result).toMatchObject({ kind: "set", before: "300", after: "300" });
    expect((await page(o)).history.map((h: Row) => [h.kind, h.before, h.after])).toEqual([
      ["withdraw", "400", "300"],
      ["set", "300", "400"],
      ["withdraw", "200", "300"],
      ["restore", "300", "200"],
    ]);
  });

  it("撤回 and 恢复 are what the page showed: a page of yesterday, or one whose change is no longer waiting, is told and changes nothing", async () => {
    const o = await enrolledOwner(app, db);
    const entry = (await set(o, "freeDaily", null, 300n * M)).json.receipt.result.entry;
    // The page was opened yesterday: its 撤回 meant yesterday's state, whatever the entry looks like now.
    expect((await withdraw(o, "freeDaily", entry, yesterday())).json).toMatchObject({ error: "site_number_day_changed", message: "页面打开后已经过了每天恢复的时间，请重新打开再改" });
    expect((await set(o, "freeDaily", entry, 400n * M, undefined, yesterday())).json).toMatchObject({ error: "site_number_day_changed" });
    // 恢复 of a change still waiting, 撤回 of one in effect: not what the page offered — told, nothing done.
    expect((await restore(o, "freeDaily", entry)).json).toMatchObject({ error: "site_number_changed" });
    await inEffect({ memoryDaily: { value: 40_000_000 } });
    expect((await withdraw(o, "memoryDaily", { value: 40_000_000 })).json).toMatchObject({ error: "site_number_changed" });
    expect((await restore(o, "memoryDaily", null)).json).toMatchObject({ error: "site_number_changed" });
    expect(await stored()).toEqual([{ memoryDaily: { value: 40_000_000 } }]);
    expect((await post(o, "siteNumber.clear", body({ name: "freeDaily", expected: entry, day: today() }))).json).toMatchObject({ error: "invalid_input" });
  });

  it("lowering it never makes a debt of what was promised under the larger amount: a reply admitted before the reset settles on the allowance it was admitted under", async () => {
    const person = await signUp(people, "sn_lower");
    const agent = await meteredAgent(people, db, person, { source: "site", id: "meter_free" });
    // Admitted yesterday at 200 a day (the deployment's), holding 100 of it; today the back office's 50 is in effect.
    const run = await runningRun(db, person.id, agent);
    await db.tx((t) => admitRun(t, cfg(), run, person.id, agent.resolved, ESTIMATE, new Date(Date.now() - 86_400_000)));
    expect((await db.query<{ f: string }>("select free_daily_micro::text as f from agent_runs where id = $1", [run])).rows[0]!.f).toBe("200000000");
    await db.query("update agent_runs set hold_micro = $2 where id = $1", [run, (100n * M).toString()]);
    await inEffect({ freeDaily: { value: 50_000_000, from: today(), earlier: null } });
    expect((await db.tx((t) => lockPots(t, cfg(), person.id, new Date()))).pots.A).toBe(50n * M);
    expect((await db.tx((t) => lockPots(t, cfg(), person.id, new Date(), 200n * M))).pots.A).toBe(200n * M);
    // It settles today for 100 (1 000 000 tokens in at 100 micro-points): all of it from the allowance it was promised under.
    const settled = await db.tx(async (t) => {
      const s = await settle(t, cfg(), run, { inputTokens: 1_000_000, outputTokens: 0 }, { inputChars: 0, outputChars: 0 }, "done", new Date(), { log: { warn: () => {} } });
      await t.query("update agent_runs set status = 'done' where id = $1", [run]);
      return s;
    });
    expect([settled.balanceMicro, settled.debtMicro]).toEqual([0n, 0n]);
    const record = (await db.query<{ free: string; balance: string; debt: string }>("select free_micro::text as free, balance_micro::text as balance, debt_micro::text as debt from usage_records where run_id = $1", [run])).rows[0];
    expect(record).toEqual({ free: "100000000", balance: "0", debt: "0" });
    expect((await db.query<{ b: string }>("select balance_micro::text as b from accounts where principal_id = $1", [person.id])).rows[0]!.b).toBe("0");
    // A reply admitted today has today's 50, which that one has used up.
    expect((await db.tx((t) => lockPots(t, cfg(), person.id, new Date()))).pots.A).toBe(0n);
  });
});

describe("每日额度: a price", () => {
  const FREE_MODEL = { source: "site", id: "meter_free" } as const;
  /** A free-tier Agent of a person with plenty of points, and a running reply of it admitted now. */
  async function admitted(who: Actor, agent: MeteredAgent): Promise<string> {
    const run = await runningRun(db, who.id, agent);
    await db.tx((t) => admitRun(t, cfg(), run, who.id, agent.resolved, ESTIMATE, new Date()));
    return run;
  }
  const prices = async (run: string) =>
    (await db.query<{ s: string | null; p: string | null }>("select search_price_micro::text as s, picture_price_micro::text as p from agent_runs where id = $1", [run])).rows[0];
  const searchOn = (who: Actor, agent: MeteredAgent, run: string) =>
    db.tx(async (t) => {
      const locked = await lockAgent(t, agent.agentId, agent.conversationId);
      await t.query("select 1 from agent_runs where id = $1 for update", [run]);
      return holdSearch(t, cfg(), { run: { id: run, ownerId: who.id, conversationId: agent.conversationId }, agent: locked, lane: { lane: "own", coversSeq: 0 } }, new Date());
    });

  it("is in effect for the next reply at once; a reply admitted before keeps the search and picture prices it started with", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sn_price");
    // (One running reply per Agent and conversation: an Agent for each.)
    const [one, two, three] = [await meteredAgent(people, db, person, FREE_MODEL), await meteredAgent(people, db, person, FREE_MODEL), await meteredAgent(people, db, person, FREE_MODEL)];
    const before = await admitted(person, one);
    const older = await admitted(person, two);
    expect(await prices(before)).toEqual({ s: "13000000", p: "25000000" });

    const s = await set(o, "searchPrice", null, 7n * M);
    expect(s.json.receipt.result).toEqual({ name: "searchPrice", kind: "set", before: "13", after: "7", from: today(), at: null, entry: { value: 7_000_000 } });
    expect((await set(o, "picturePrice", null, 30_500_000n)).json.receipt.result).toMatchObject({ before: "25", after: "30.5" });
    expect([siteNumber(cfg(), "searchPrice"), siteNumber(cfg(), "picturePrice")]).toEqual([7n * M, 30_500_000n]);
    const p = await page(o);
    expect([p.rows.searchPrice!.value, p.rows.searchPrice!.source, p.rows.searchPrice!.next, p.rows.picturePrice!.value]).toEqual(["7", "backOffice", null, "30.5"]);

    const after = await admitted(person, three);
    expect(await prices(after)).toEqual({ s: "7000000", p: "30500000" });
    // The search of the reply admitted before is held at 13, the later one's at 7.
    expect((await searchOn(person, one, before)).priceMicro).toBe(13n * M);
    expect((await searchOn(person, three, after)).priceMicro).toBe(7n * M);
    // A run admitted before migration 147 has none: the price in effect now.
    await db.query("update agent_runs set search_price_micro = null, picture_price_micro = null where id = $1", [older]);
    expect((await searchOn(person, two, older)).priceMicro).toBe(7n * M);

    // 恢复: the deployment's at once.
    const r = await restore(o, "searchPrice", { value: 7_000_000 });
    expect(r.json.receipt.result).toMatchObject({ kind: "restore", before: "7", after: "13", from: today(), at: null, entry: null });
    expect(siteNumber(cfg(), "searchPrice")).toBe(13n * M);
    expect(await stored()).toEqual([{ picturePrice: { value: 30_500_000 } }]);
  });

  it("a reply may make the deployment's number of searches whatever their price: 8 points spent, a search at 7 or at 21 goes through, and the next is refused by count", async () => {
    const o = await enrolledOwner(app, db);
    const person = await signUp(people, "sn_count");
    // The deployment's 20 points beside its 13 a search: one search a reply.
    expect(searchRoom(cfg())).toBe(1);
    for (const [points, handle] of [[7n, "a"], [21n, "b"]] as const) {
      const now = (await page(o)).rows.searchPrice!;
      expect((await set(o, "searchPrice", now.entry, points * M)).status).toBe(200);
      const agent = await meteredAgent(people, db, person, FREE_MODEL);
      const run = await admitted(person, agent);
      // Its model has spent 8 points so far (what its hold says, no usage reported).
      await db.query("update agent_runs set hold_micro = $2 where id = $1", [run, (8n * M).toString()]);
      const first = await searchOn(person, agent, run);
      expect([handle, first.priceMicro]).toEqual([handle, points * M]);
      // (A search is one of its reply's once the engine has answered it — money lane, hold.ts `recordSearch`.)
      await recordSearch(db, first, { answered: true }, 1_000_000_000n);
      await expect(searchOn(person, agent, run)).rejects.toMatchObject({ by: "reply_cap" });
    }
  });

  it("the most a reply for others can cost: the bound stays the deployment's whatever the price; its searches are added at their price", async () => {
    const o = await enrolledOwner(app, db);
    const web = { ...cfg(), tools: { ...cfg().tools, enabled: true, web: { ...cfg().tools.web, enabled: true } } };
    const model = cfg().siteModels.find((m) => m.id === "meter_free")!;
    const toolsModel = { ...model, tools: true };
    const at13 = othersReplyCeilingMicro(web, toolsModel, "none");
    expect((await set(o, "searchPrice", null, 100n * M, 100n * M)).status).toBe(200);
    const at100 = othersReplyCeilingMicro({ ...web, siteNumbers: cfg().siteNumbers }, toolsModel, "none");
    expect(at100 - at13).toBe(87n * M);
    // Without the web search, or for a model that takes no tools: the price changes nothing.
    expect(othersReplyCeilingMicro(cfg(), toolsModel, "none")).toBe(othersReplyCeilingMicro({ ...cfg(), siteNumbers: {} }, toolsModel, "none"));
    expect(othersReplyCeilingMicro(web, { ...model, tools: false }, "none")).toBe(othersReplyCeilingMicro({ ...web, siteNumbers: {} }, { ...model, tools: false }, "none"));
  });

  it("恢复 more than threefold asks for the number again, as a change does", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, "searchPrice", null, 0n, 0n)).status).toBe(200);
    expect((await restore(o, "searchPrice", { value: 0 })).json).toMatchObject({ error: "site_number_again" });
    expect((await restore(o, "searchPrice", { value: 0 }, 12n * M)).json).toMatchObject({ error: "site_number_again" });
    expect((await restore(o, "searchPrice", { value: 0 }, 13n * M)).json.receipt.result).toMatchObject({ kind: "restore", before: "0", after: "13" });
    expect(siteNumber(cfg(), "searchPrice")).toBe(13n * M);
  });
});

describe("每日额度: refused, changing nothing", () => {
  it("outside the range, not whole points for a daily amount, more than threefold without the number typed again, another tab, another role, a picture's price while pictures are not priced", async () => {
    const o = await enrolledOwner(app, db);
    expect((await set(o, "freeDaily", null, 49n * M)).json).toMatchObject({ error: "site_number_out_of_range", message: expect.stringContaining("50 到 10000 之间的整数") });
    expect((await set(o, "freeDaily", null, 300_500_000n)).json).toMatchObject({ error: "site_number_out_of_range" });
    expect((await set(o, "searchPrice", null, 101n * M)).json).toMatchObject({ error: "site_number_out_of_range", message: expect.stringContaining("最多 6 位小数") });
    for (const value of [-1, 1.5, "300"]) expect((await post(o, "siteNumber.set", body({ name: "freeDaily", expected: null, day: today(), value }))).json).toMatchObject({ error: "invalid_input" });
    expect((await post(o, "siteNumber.set", body({ name: "judgeDaily", expected: null, day: today(), value: 1 }))).json).toMatchObject({ error: "invalid_input" });
    // 200 → 2000 is ten times: typed once it is refused; typed again (the same) it is taken.
    expect((await set(o, "freeDaily", null, 2000n * M)).json).toMatchObject({ error: "site_number_again" });
    expect((await set(o, "freeDaily", null, 2000n * M, 1999n * M)).json).toMatchObject({ error: "site_number_again" });
    expect((await set(o, "searchPrice", null, 0n)).json).toMatchObject({ error: "site_number_again" });
    expect(await stored()).toEqual([]);
    expect((await set(o, "freeDaily", null, 2000n * M, 2000n * M)).status).toBe(200);
    // Another tab opened before that change: told, nothing changed.
    expect((await set(o, "freeDaily", null, 250n * M)).json).toMatchObject({ error: "site_number_changed", message: "别人刚改过，请重新打开" });
    expect((await withdraw(o, "freeDaily", null)).json).toMatchObject({ error: "site_number_changed" });
    await db.query("update operators set role = 'support' where id = $1", [o.operatorId]);
    expect((await post(o, "siteNumber.set", body({ name: "memoryDaily", expected: null, day: today(), value: 30_000_000 }))).json).toMatchObject({ error: "forbidden" });
    expect((await o.b.call("GET", "/api/admin/site-numbers")).status).toBe(403);
    await db.query("update operators set role = 'owner' where id = $1", [o.operatorId]);
    // Pictures not priced in the deployment: no row to change.
    const images = cfg().images;
    cfg().images = { ...images, model: { ...images.model, pointsMicro: null } };
    try {
      expect((await page(o)).rows.picturePrice).toMatchObject({ available: false, value: null, deployed: null });
      expect((await set(o, "picturePrice", null, 5n * M)).json).toMatchObject({ error: "site_number_unknown" });
    } finally {
      cfg().images = images;
    }
    expect(await stored()).toEqual([{ freeDaily: { value: 2_000_000_000, from: tomorrow(), earlier: null } }]);
    expect((await audit()).filter((a) => a.outcome !== "ok").map((a) => a.outcome)).toEqual([
      "site_number_out_of_range",
      "site_number_out_of_range",
      "site_number_out_of_range",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "invalid_input",
      "site_number_again",
      "site_number_again",
      "site_number_again",
      "site_number_changed",
      "site_number_changed",
      "forbidden",
      "site_number_unknown",
    ]);
  });
});
