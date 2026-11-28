import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { askErrandJudge, INTENT, intent, type ErrandJudgeDeps } from "../src/errands/judge.ts";
import { JudgeError } from "../src/judge/client.ts";
import { sortNote, type SortDeps } from "../src/memory/sort.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * Errands, lane A, A2 (docs/design/2026-11-28-errands-plan.md; X5): errands' judge calls, counted in their own table and in the site's
 * total before they are sent, held to the owner's day and errands' share; `intent`; and memory's share reading memory's own calls.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 10_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { judge: JUDGE } });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {} } as unknown as FastifyBaseLogger;
let owner = "";
let names = 0;

const config = (errands: Partial<Config["errands"]> = {}, memory: Partial<Config["memory"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  errands: { ...app.deps.config.errands, intentAt: 0.5, ...errands },
  memory: { ...app.deps.config.memory, ...memory },
});
const deps = (c: Config = config()): ErrandJudgeDeps => ({ db, judge, config: c, log });
const today = () => siteDay(new Date(), app.deps.config.siteTimezone);
const errandCalls = async (id = owner) =>
  (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [id])).rows[0]!.n;
const siteCalls = async () => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from judge_usage")).rows[0]!.n;
const seedSite = (n: number) => db.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = excluded.calls", [today(), n]);
const seedErrands = (id: string, n: number) =>
  db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, $3) on conflict (owner_id, day) do update set calls = excluded.calls", [id, today(), n]);
const refused = () => lines.filter((l) => l.metric === "errand_judge_refused");

const TEXT = "让阿默去问问小林";
const SPAN: [number, number] = [1, 3];

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  owner = (await signUp(app, `judgeowner${++names}`)).id;
});

describe("intent", () => {
  test("0.9, 0.5 and 0.49 against intentAt 0.5: yes, yes, no; each call counted in both tables before it is sent", async () => {
    for (const [p, want] of [
      [0.9, "yes"],
      [0.5, "yes"],
      [0.49, "no"],
    ] as const) {
      judge.answer(() => ({ intent: p }));
      expect(await intent(deps(), owner, TEXT, SPAN)).toBe(want);
    }
    expect(judge.calls).toHaveLength(3);
    expect(await errandCalls()).toBe(3);
    expect(await siteCalls()).toBe(3);
  });

  test("the state is A's typed words with the span marked, and nothing else; the question is INTENT", async () => {
    judge.answer(() => ({ intent: 0.9 }));
    await intent(deps(), owner, TEXT, SPAN);
    expect(judge.calls[0]!.state).toBe("让【阿默】去问问小林");
    expect(judge.calls[0]!.questions).toEqual([{ key: "intent", type: "noul", instructions: INTENT }]);
    // A mark typed by the owner is no mark: only the service's span is one.
    await intent(deps(), owner, "【小林】让阿默去", [5, 7]);
    expect(judge.calls[1]!.state).toBe("[小林]让【阿默】去");
  });

  test("intentAt null: unavailable, and no call", async () => {
    judge.answer(() => ({ intent: 0.99 }));
    expect(await intent(deps(config({ intentAt: null })), owner, TEXT, SPAN)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(await errandCalls()).toBe(0);
  });

  test("a JudgeError, a missing key, no judgement model: unavailable", async () => {
    judge.answer(() => new JudgeError("timeout"));
    expect(await intent(deps(), owner, TEXT, SPAN)).toBe("unavailable");
    judge.answer(() => ({}));
    expect(await intent(deps(), owner, TEXT, SPAN)).toBe("unavailable");
    expect(await intent({ ...deps(), judge: null }, owner, TEXT, SPAN)).toBe("unavailable");
    expect(await intent(deps({ ...config(), judge: null }), owner, TEXT, SPAN)).toBe("unavailable");
  });

  test("the owner's judgePerOwnerDay used: unavailable, nothing sent, counted refused {which}", async () => {
    judge.answer(() => ({ intent: 0.9 }));
    await seedErrands(owner, 300);
    expect(await intent(deps(), owner, TEXT, SPAN)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(await errandCalls()).toBe(300);
    expect(refused()).toEqual([expect.objectContaining({ metric: "errand_judge_refused", which: "intent", reason: "owner" })]);
    // Another owner is not held by it.
    const other = (await signUp(app, `judgeother${++names}`)).id;
    expect(await intent(deps(), other, TEXT, SPAN)).toBe("yes");
  });

  test("errands' share of the site's day reached (by any owners): unavailable, nothing sent", async () => {
    judge.answer(() => ({ intent: 0.9 }));
    const other = (await signUp(app, `judgeother${++names}`)).id;
    await seedErrands(other, 0.2 * JUDGE.dailyLimit - 1);
    expect(await intent(deps(), owner, TEXT, SPAN)).toBe("yes");
    expect(await intent(deps(), owner, TEXT, SPAN)).toBe("unavailable");
    expect(judge.calls).toHaveLength(1);
    expect(refused()).toEqual([expect.objectContaining({ which: "intent", reason: "share" })]);
  });

  test("two calls racing for the owner's 300th: one is sent", async () => {
    judge.answer(() => ({ intent: 0.9 }));
    await seedErrands(owner, 299);
    const both = await Promise.all([intent(deps(), owner, TEXT, SPAN), intent(deps(), owner, TEXT, SPAN)]);
    expect([...both].sort()).toEqual(["unavailable", "yes"]);
    expect(judge.calls).toHaveLength(1);
    expect(await errandCalls()).toBe(300);
  });
});

describe("the shares of the site's day", () => {
  const sortDeps = (c: Config): SortDeps => ({ db, judge, ownerId: owner, config: c, log });

  test("errands at their whole share leave memory's sort able to judge", async () => {
    // Memory's share as errands' (0.2): the site's total at it, all of it errands'.
    const c = config({}, { judgeShare: 0.2 });
    const other = (await signUp(app, `judgeother${++names}`)).id;
    await seedErrands(other, 0.2 * JUDGE.dailyLimit);
    await seedSite(0.2 * JUDGE.dailyLimit);
    judge.answer(() => ({ sort: 0.99 }));
    expect(await sortNote(sortDeps(c), "喜欢川菜", "owner", "auto")).toEqual({ vault: false, unsure: false });
    expect(judge.calls).toHaveLength(1);
  });

  test("memory at its whole share leaves errands able", async () => {
    const c = config();
    await seedSite(c.memory.judgeShare * JUDGE.dailyLimit);
    judge.answer(() => ({ sort: 0.99, intent: 0.9 }));
    expect(await sortNote(sortDeps(c), "喜欢川菜", "owner", "auto")).toEqual({ vault: true, unsure: false });
    expect(judge.calls).toHaveLength(0);
    expect(await intent(deps(c), owner, TEXT, SPAN)).toBe("yes");
  });

  test("the site's total at dailyLimit stops both", async () => {
    const c = config({}, { judgeShare: 1 });
    await seedSite(JUDGE.dailyLimit);
    judge.answer(() => ({ sort: 0.99, intent: 0.9 }));
    expect(await sortNote(sortDeps(c), "喜欢川菜", "owner", "auto")).toEqual({ vault: true, unsure: false });
    expect(await intent(deps(c), owner, TEXT, SPAN)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(refused()).toEqual([expect.objectContaining({ which: "intent", reason: "site" })]);
  });
});

describe("askErrandJudge", () => {
  test("the answers it gave, by key; a refusal or a failure: null", async () => {
    judge.answer(() => ({ a: 0.3 }));
    const q = [
      { key: "a", type: "noul" as const, instructions: INTENT },
      { key: "b", type: "noul" as const, instructions: INTENT },
    ];
    const got = await askErrandJudge(deps(), owner, "s", q, "reveals");
    expect(got && [...got.keys()]).toEqual(["a"]);
    judge.answer(() => new JudgeError("status"));
    expect(await askErrandJudge(deps(), owner, "s", q, "reveals")).toBeNull();
    expect(await errandCalls()).toBe(2);
  });
});
