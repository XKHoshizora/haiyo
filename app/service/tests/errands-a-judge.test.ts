import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import {
  askErrandJudge,
  askNotes,
  askReveals,
  askVaultNote,
  INTENT,
  INTENT_QUESTION,
  intent,
  NAMED,
  NAMED_QUESTION,
  RELATED,
  REVEALS,
  reserveIntent,
  USE,
  type ErrandJudgeDeps,
} from "../src/errands/judge.ts";
import { JudgeError } from "../src/judge/client.ts";
import { sortNote, type SortDeps } from "../src/memory/sort.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { pinMilestone1 } from "./helpers/errands.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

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
// (Integration part 3, item 4: `judgePerOwnerDay` defaults to 3500 now; this file's owner day is 300, set explicitly.)
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ judgePerOwnerDay: 300 }) }, judge, agentWorker: false, config: { judge: JUDGE } });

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
/** The typed text of the one key asked about (resolver v4: `who` is the key's typed code points, a string). */
const WHO = "阿默";

/** A whole answer to INTENT: P(ask_contact) = `p`, the rest on `mention`, every other option 0 (they sum to 1, as the model's do). */
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  owner = (await signUp(app, `judgeowner${++names}`)).id;
});

describe("intent", () => {
  test("P(ask_contact) 0.9, 0.5 and 0.49 against intentAt 0.5: yes, yes, no; each call counted in both tables before it is sent", async () => {
    for (const [p, want] of [
      [0.9, "yes"],
      [0.5, "yes"],
      [0.49, "no"],
    ] as const) {
      judge.answer(() => ({ intent: intentIs(p) }));
      expect(await intent(deps(), owner, TEXT, WHO)).toBe(want);
    }
    expect(judge.calls).toHaveLength(3);
    expect(await errandCalls()).toBe(3);
    expect(await siteCalls()).toBe(3);
  });

  test("the state is { said, who, others } (J3b, reading c): A's words unmarked and verbatim, the typed text of the key asked about, the other keys as given; ONE choice question, INTENT's eight options", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    await intent(deps(), owner, TEXT, WHO);
    // No other key given: others is [].
    expect(judge.calls[0]!.state).toBe(JSON.stringify({ said: TEXT, who: "阿默", others: [] }));
    await intent(deps(), owner, TEXT, WHO, { others: ["小林"] });
    expect(judge.calls[1]!.state).toBe(JSON.stringify({ said: TEXT, who: "阿默", others: ["小林"] }));
    judge.calls.splice(0);
    await intent(deps(), owner, TEXT, WHO);
    expect(judge.calls[0]!.questions).toEqual([{ key: "intent", type: "choice", instructions: INTENT, options: INTENT_QUESTION.options }]);
    expect(Object.keys(judge.calls[0]!.questions[0]!.type === "choice" ? judge.calls[0]!.questions[0]!.options : {})).toEqual([
      "ask_contact",
      "other_one",
      "owner_self",
      "forbid",
      "about",
      "done",
      "mention",
      "not_name",
    ]);
    // The owner's own 【】 stays as typed: nothing is marked any more.
    await intent(deps(), owner, "【小林】让阿默去", "阿默");
    expect(JSON.parse(judge.calls[1]!.state)).toEqual({ said: "【小林】让阿默去", who: "阿默", others: [] });
  });

  test("a failed, cut-off or malformed choice answer is no answer: unavailable, never a pass nor a no", async () => {
    const at = { intentAt: 0.5 };
    const cases: Array<[string, () => Record<string, unknown> | Error]> = [
      ["failed", () => new JudgeError("timeout")],
      ["no key", () => ({})],
      ["a noul", () => ({ intent: 0.9 })],
      ["cut off (an option missing)", () => ({ intent: { ask_contact: 0.95, other_one: 0.05 } })],
      ["the positive missing", () => ({ intent: Object.fromEntries(Object.entries(intentIs(0)).filter(([k]) => k !== "ask_contact")) })],
      ["summing to 1.5", () => ({ intent: { ...intentIs(0.9), forbid: 0.5 } })],
      ["summing to 0.5", () => ({ intent: { ...intentIs(0.5), mention: 0 } })],
    ];
    for (const [name, script] of cases) {
      judge.answer(script as never);
      expect(await intent(deps(config(at)), owner, TEXT, WHO), name).toBe("unavailable");
    }
    // Whole, and low: no.
    judge.answer(() => ({ intent: intentIs(0.1) }));
    expect(await intent(deps(config(at)), owner, TEXT, WHO)).toBe("no");
  });

  test("intentAt null: unavailable, and no call", async () => {
    judge.answer(() => ({ intent: intentIs(0.99) }));
    expect(await intent(deps(config({ intentAt: null })), owner, TEXT, WHO)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(await errandCalls()).toBe(0);
  });

  test("a JudgeError, a missing key, no judgement model: unavailable", async () => {
    judge.answer(() => new JudgeError("timeout"));
    expect(await intent(deps(), owner, TEXT, WHO)).toBe("unavailable");
    judge.answer(() => ({}));
    expect(await intent(deps(), owner, TEXT, WHO)).toBe("unavailable");
    expect(await intent({ ...deps(), judge: null }, owner, TEXT, WHO)).toBe("unavailable");
    expect(await intent(deps({ ...config(), judge: null }), owner, TEXT, WHO)).toBe("unavailable");
  });

  test("the owner's judgePerOwnerDay used: unavailable, nothing sent, counted refused {which}", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    await seedErrands(owner, 300);
    expect(await intent(deps(), owner, TEXT, WHO)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(await errandCalls()).toBe(300);
    expect(refused()).toEqual([expect.objectContaining({ metric: "errand_judge_refused", which: "intent", reason: "owner" })]);
    // Another owner is not held by it.
    const other = (await signUp(app, `judgeother${++names}`)).id;
    expect(await intent(deps(), other, TEXT, WHO)).toBe("yes");
  });

  test("errands' share of the site's day reached (by any owners): unavailable, nothing sent", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const other = (await signUp(app, `judgeother${++names}`)).id;
    // (The share as configured — `ERRANDS.judgeShare`, 0.3 since I3's flip, 0.2 before.)
    await seedErrands(other, app.deps.config.errands.judgeShare * JUDGE.dailyLimit - 1);
    expect(await intent(deps(), owner, TEXT, WHO)).toBe("yes");
    expect(await intent(deps(), owner, TEXT, WHO)).toBe("unavailable");
    expect(judge.calls).toHaveLength(1);
    expect(refused()).toEqual([expect.objectContaining({ which: "intent", reason: "share" })]);
  });

  test("resolver v4, R-k: a decision's calls are reserved together before any is sent — refused whole past the owner's day (nothing counted), and a reserved call is not counted again", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    await seedErrands(owner, 297);
    // Four keys would pass 300: refused whole, nothing counted, nothing sent.
    expect(await reserveIntent(deps(), owner, 4)).toBe(false);
    expect(await errandCalls()).toBe(297);
    expect(refused()).toEqual([expect.objectContaining({ which: "intent", reason: "owner" })]);
    // Three fit: counted at once; the three calls made with `reserved` count nothing more.
    expect(await reserveIntent(deps(), owner, 3)).toBe(true);
    expect(await errandCalls()).toBe(300);
    expect(await siteCalls()).toBe(3);
    for (let i = 0; i < 3; i++) expect(await intent(deps(), owner, TEXT, WHO, { reserved: true })).toBe("yes");
    expect(judge.calls).toHaveLength(3);
    expect(await errandCalls()).toBe(300);
    // No judgement model: refused, nothing counted.
    expect(await reserveIntent({ ...deps(), judge: null }, owner, 1)).toBe(false);
  });

  test("two calls racing for the owner's 300th: one is sent", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    await seedErrands(owner, 299);
    const both = await Promise.all([intent(deps(), owner, TEXT, WHO), intent(deps(), owner, TEXT, WHO)]);
    expect([...both].sort()).toEqual(["unavailable", "yes"]);
    expect(judge.calls).toHaveLength(1);
    expect(await errandCalls()).toBe(300);
  });
});

describe("the shares of the site's day", () => {
  const sortDeps = (c: Config): SortDeps => ({ db, judge, ownerId: owner, config: c, log });

  test("errands at their whole share leave memory's sort able to judge", async () => {
    // Memory's share as errands' (0.2): the site's total at it, all of it errands'. (Errands on: off, memory reads the site's total alone.)
    const c = config({ enabled: true }, { judgeShare: 0.2 });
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
    judge.answer(() => ({ sort: 0.99, intent: intentIs(0.9) }));
    expect(await sortNote(sortDeps(c), "喜欢川菜", "owner", "auto")).toEqual({ vault: true, unsure: false });
    expect(judge.calls).toHaveLength(0);
    expect(await intent(deps(c), owner, TEXT, WHO)).toBe("yes");
  });

  test("memory reads the site's total and errands' part in one snapshot (fix round 1, I-4): an errand call counted between cannot let memory past its share", async () => {
    const c = config({ enabled: true });
    // Memory at its whole share, all of it memory's.
    await seedSite(c.memory.judgeShare * JUDGE.dailyLimit);
    // An errand call is counted right after memory's first read of the site's day.
    let raced = false;
    const racing: Db = {
      ...db,
      query: (async (text: string, params?: unknown[]) => {
        const result = await db.query(text, params);
        if (!raced && /\bfrom judge_usage\b/.test(text)) {
          raced = true;
          await seedErrands(owner, 1);
          await db.query("update judge_usage set calls = calls + 1 where day = $1::date", [today()]);
        }
        return result;
      }) as Db["query"],
      tx: (fn) => db.tx(fn),
    };
    judge.answer(() => ({ sort: 0.99 }));
    expect(await sortNote({ ...sortDeps(c), db: racing }, "喜欢川菜", "owner", "auto")).toEqual({ vault: true, unsure: false });
    expect(raced).toBe(true);
    expect(judge.calls).toHaveLength(0);
  });

  test("with ERRANDS off, an ordinary note sort makes no errand query (fix round 1, I-4): a failing errand table cannot fail it", async () => {
    const c = config({ enabled: false });
    const errandsFail: Db = {
      ...db,
      query: ((text: string, params?: unknown[]) => (/errand_/.test(text) ? Promise.reject(new Error("errand table down")) : db.query(text, params))) as Db["query"],
      tx: (fn) => db.tx(fn),
    };
    judge.answer(() => ({ sort: 0.99 }));
    expect(await sortNote({ ...sortDeps(c), db: errandsFail }, "喜欢川菜", "owner", "auto")).toEqual({ vault: false, unsure: false });
    expect(judge.calls).toHaveLength(1);
  });

  test("the site's total at dailyLimit stops both", async () => {
    const c = config({}, { judgeShare: 1 });
    await seedSite(JUDGE.dailyLimit);
    judge.answer(() => ({ sort: 0.99, intent: intentIs(0.9) }));
    expect(await sortNote(sortDeps(c), "喜欢川菜", "owner", "auto")).toEqual({ vault: true, unsure: false });
    expect(await intent(deps(c), owner, TEXT, WHO)).toBe("unavailable");
    expect(judge.calls).toHaveLength(0);
    expect(refused()).toEqual([expect.objectContaining({ which: "intent", reason: "site" })]);
  });
});

describe("the notes pass's questions and reveals (errand-wordings.json)", () => {
  const vaultIs = (written: number, pointed: number): Record<string, number> =>
    Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((o) => [o, o === "written" ? written : o === "pointed" ? pointed : o === "unrelated" ? 1 - written - pointed : 0]));

  test("askNotes: one call, JSON { instruction, notes }, use_<key> / related_<key> noul questions, each wording followed by its note's line", async () => {
    judge.answer(() => ({ use_n1: 0.7, related_n2: 0.4 }));
    const got = await askNotes(deps(), owner, { instruction: "订周六的餐厅" }, [
      { key: "n1", text: "喜欢川菜", vault: false },
      { key: "n2", text: "对花生过敏", vault: true },
    ]);
    expect(got).toEqual(new Map([["n1", { use: 0.7 }], ["n2", { related: 0.4 }]]));
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0]!.state).toBe(JSON.stringify({ instruction: "订周六的餐厅", notes: { n1: "喜欢川菜", n2: "对花生过敏" } }));
    expect(judge.calls[0]!.questions).toEqual([
      { key: "use_n1", type: "noul", instructions: `${USE}\n（这道题问的是 notes 里的 n1）` },
      { key: "related_n2", type: "noul", instructions: `${RELATED}\n（这道题问的是 notes 里的 n2）` },
    ]);
  });

  test("askVaultNote: one call for one note, the prose state, ONE six-option choice question; typed = P(written) and named = P(pointed) from that one answer", async () => {
    judge.answer(() => ({ note: vaultIs(0.25, 0.6) }));
    expect(await askVaultNote(deps(), owner, "告诉他我对什么过敏", "对花生过敏")).toEqual({ typed: 0.25, named: 0.6 });
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0]!.state).toBe("主人对助手说的话：\n告诉他我对什么过敏\n\n助手笔记里的一条：\n对花生过敏");
    expect(judge.calls[0]!.questions).toEqual([{ key: "note", type: "choice", instructions: NAMED, options: NAMED_QUESTION.options }]);
    expect(await errandCalls()).toBe(1);
  });

  test("askVaultNote: a cut-off or malformed answer gives neither reading; a failed call is null — never a zero", async () => {
    judge.answer(() => ({ note: { written: 0.9, pointed: 0.1 } }));
    expect(await askVaultNote(deps(), owner, "i", "n")).toEqual({});
    judge.answer(() => ({ note: { ...vaultIs(0.5, 0.4), forbidden: 0.6 } }));
    expect(await askVaultNote(deps(), owner, "i", "n")).toEqual({});
    judge.answer(() => ({ note: 0.9 }));
    expect(await askVaultNote(deps(), owner, "i", "n")).toEqual({});
    judge.answer(() => new JudgeError("timeout"));
    expect(await askVaultNote(deps(), owner, "i", "n")).toBeNull();
  });

  test("askReveals: JSON { opening, items: { r1, … } }, reveals_r<i> noul questions with the item's line; fail closed per item", async () => {
    judge.answer(() => ({ reveals_r1: 0.1, reveals_r3: 0.9 }));
    const got = await askReveals(deps(config({ revealsAt: 0.5 })), owner, "开场白", ["一", "二", "三"]);
    expect(got).toEqual({ revealed: [false, true, true], count: false });
    expect(judge.calls[0]!.state).toBe(JSON.stringify({ opening: "开场白", items: { r1: "一", r2: "二", r3: "三" } }));
    expect(judge.calls[0]!.questions[2]).toEqual({ key: "reveals_r3", type: "noul", instructions: `${REVEALS}\n（这道题问的是 items 里的 r3）` });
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
