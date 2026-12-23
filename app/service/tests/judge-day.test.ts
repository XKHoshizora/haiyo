import { beforeEach, describe, expect, it, vi } from "vitest";
import { midnightAfter, siteDay } from "../src/accounts/store.ts";
import { askedForLook, agreesToLook } from "../src/agents/first-look.ts";
import { askJudgement } from "../src/agents/proactive/decide.ts";
import { unkeptPromise } from "../src/agents/promise.ts";
import { carriesOthers } from "../src/agents/tools/image.ts";
import { JudgeError } from "../src/judge/client.ts";
import { countedJudge, reserveJudgement, reserveMemoryJudgement, type JudgeKind } from "../src/judge/day.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * The site's day of judgements (src/judge/day.ts): every kind takes its unit before it asks, in one statement that succeeds only under
 * its own share, so two callers racing for a kind's last unit cannot both have it; a unit whose request never went out is given back.
 * A day of 20: groups 4 (of them, listening alone 2), memory 4, pictures 1, the optional question 1. Synthetic data only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 20 };
const judge = scriptedJudge();
const { app, db } = useApp({ env: SITE_ENV, config: { judge: JUDGE } as never, judge, agentWorker: false });
const today = () => siteDay(new Date(), app.deps.config.siteTimezone);
const usage = async () =>
  (
    await db.query<{ calls: number; unasked: number; optional: number; pictures: number }>(
      "select calls, unasked_calls as unasked, optional_calls as optional, picture_calls as pictures from judge_usage where day = $1::date",
      [today()],
    )
  ).rows[0] ?? { calls: 0, unasked: 0, optional: 0, pictures: 0 };
const REQUEST = { state: "s", questions: [{ key: "k", type: "noul" as const, instructions: "i" }], flaggable: [] };

beforeEach(() => {
  judge.calls.splice(0);
  judge.answer(() => ({ k: 0.5 }));
});

describe("each kind takes its unit before it asks", () => {
  it.each([
    ["groups", 4],
    ["listen", 2],
    ["pictures", 1],
    ["optional", 1],
  ] as Array<[JudgeKind, number]>)("%s: racing for the last unit of its share (%i), exactly one has it", async (kind, room) => {
    const config = app.deps.config;
    for (let i = 0; i < room - 1; i++) expect(await reserveJudgement(db, config, today(), kind)).toBe(true);
    const raced = await Promise.all([1, 2, 3, 4].map(() => reserveJudgement(db, config, today(), kind)));
    expect(raced.filter(Boolean)).toHaveLength(1);
    expect(await reserveJudgement(db, config, today(), kind)).toBe(false);
    const u = await usage();
    expect(u.calls).toBe(room);
    expect(kind === "groups" || kind === "listen" ? u.unasked : kind === "optional" ? u.optional : u.pictures).toBe(room);
  });

  it("memory: racing for the last unit of its share (4), every owner's together, exactly one has it", async () => {
    const [a, b] = [await signUp(app, "jdmema"), await signUp(app, "jdmemb")];
    await db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, 3)", [b.id, today()]);
    const raced = await Promise.all([1, 2, 3, 4].map(() => reserveMemoryJudgement(db, app.deps.config, a.id, today())));
    expect(raced.filter((r) => r === null)).toHaveLength(1);
    expect(raced.filter((r) => r === "site_share")).toHaveLength(3);
    const { rows } = await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from memory_judge_usage where day = $1::date", [today()]);
    expect(rows[0]!.n).toBe(4);
  });

  it("a group judgement takes its unit first: at a full share nothing is asked; one whose request never went out gives it back; one that went out keeps it, answered or not", async () => {
    const config = app.deps.config;
    const ask = () => askJudgement({ db, judge, config, log: app.log }, REQUEST, "00000000-0000-0000-0000-000000000000", today(), "groups");
    judge.answer(() => new JudgeError("busy"));
    expect(await ask()).toBeNull();
    expect(await usage()).toMatchObject({ calls: 0, unasked: 0 });
    judge.answer(() => new JudgeError("status"));
    expect(await ask()).toBeNull();
    judge.answer(() => ({ k: 0.5 }));
    expect(await ask()).not.toBeNull();
    expect(await usage()).toMatchObject({ calls: 2, unasked: 2 });
    for (let i = 0; i < 2; i++) await ask();
    const asked = judge.calls.length;
    expect(await ask()).toBeNull();
    expect(judge.calls).toHaveLength(asked);
    expect(await usage()).toMatchObject({ calls: 4, unasked: 4 });
  });

  it.each(["the judge had no place for it", "the reply was stopped before it was asked"])("an optional question's unit taken just before midnight goes back to the day it was taken from, never to the new one: %s", async (why) => {
    const { config } = app.deps;
    const day = today();
    const midnight = midnightAfter(day, config.siteTimezone).getTime();
    const next = siteDay(new Date(midnight), config.siteTimezone);
    // Somebody's question of the new day, which went out.
    await db.query("insert into judge_usage (day, calls, optional_calls) values ($1::date, 1, 1)", [next]);
    vi.useFakeTimers({ toFake: ["Date"], now: midnight - 50 });
    try {
      judge.answer(() => {
        vi.setSystemTime(midnight + 50);
        return new JudgeError("busy");
      });
      const stops = why.startsWith("the reply");
      let looks = 0;
      const stopped = () => {
        // (Looked at before the unit is taken, and again after.)
        if (!stops || ++looks < 2) return false;
        vi.setSystemTime(midnight + 50);
        return true;
      };
      await unkeptPromise({ db, judge, config, log: app.log }, { tools: ["current_time"], owner: "o", reply: "r", used: [], card: false }, new AbortController().signal, stopped, () => {}, async () => []);
      expect(judge.calls).toHaveLength(stops ? 0 : 1);
      expect(today()).toBe(next);
    } finally {
      vi.useRealTimers();
    }
    const { rows } = await db.query("select day::text as day, calls, optional_calls as optional from judge_usage order by day");
    expect(rows).toEqual([{ day, calls: 0, optional: 0 }, { day: next, calls: 1, optional: 1 }]);
  });

  it("a picture's question has a share of its own: past it the question is not asked (the caller's no answer); one that never went out gives its unit back", async () => {
    const counted = countedJudge({ db, config: app.deps.config }, judge)!;
    const signal = new AbortController().signal;
    judge.answer(() => new JudgeError("busy"));
    await expect(counted.ask("s", REQUEST.questions, signal)).rejects.toBeInstanceOf(JudgeError);
    expect(await usage()).toMatchObject({ calls: 0, pictures: 0 });
    judge.answer(() => ({ k: 0.5 }));
    expect((await counted.ask("s", REQUEST.questions, signal)).get("k")).toEqual({ type: "noul", p: 0.5 });
    expect(await usage()).toMatchObject({ calls: 1, pictures: 1 });
    const asked = judge.calls.length;
    await expect(counted.ask("s", REQUEST.questions, signal)).rejects.toThrow();
    expect(judge.calls).toHaveLength(asked);
    expect(await usage()).toMatchObject({ calls: 1, pictures: 1 });
  });

  it("a picture's questions that are not asked fail as each must: the group check that protects other members reads unchecked (nothing drawn); agreement to a portrait reads no; the offer of one is not made", async () => {
    const counted = countedJudge({ db, config: app.deps.config }, judge)!;
    const signal = new AbortController().signal;
    judge.answer(() => ({ foreign: 0.01, portrait: 0.99, asks: 0.99 }));
    // Asked while there is room: the answers as given.
    expect(await carriesOthers(counted, "画只猫", ["给它加个猪鼻子"], "一只猫", signal)).toBe("no");
    // The pictures' share (1 of a day of 20) is used: nothing more is asked.
    const asked = judge.calls.length;
    expect(await carriesOthers(counted, "画只猫", ["给它加个猪鼻子"], "一只猫", signal)).toBe("unchecked");
    expect(await agreesToLook(counted, "好，画吧", signal, "要不要画一张我自己做形象？")).toBe(false);
    expect(await askedForLook(counted, "要不要画一张我自己做形象？", signal)).toBe(false);
    expect(judge.calls).toHaveLength(asked);
    // No judgement model at all, and one that fails: the same.
    expect(await carriesOthers(null, "画只猫", ["给它加个猪鼻子"], "一只猫", signal)).toBe("unchecked");
    expect(await agreesToLook(null, "好，画吧", signal, "要不要画一张我自己做形象？")).toBe(false);
    expect(await askedForLook(null, "要不要画一张我自己做形象？", signal)).toBe(false);
    judge.answer(() => new Error("upstream down"));
    expect(await carriesOthers(judge, "画只猫", ["给它加个猪鼻子"], "一只猫", signal)).toBe("unchecked");
    judge.answer(() => ({ foreign: 0.97 }));
    expect(await carriesOthers(judge, "画只猫", ["给它加个猪鼻子"], "一只猫", signal)).toBe("yes");
    judge.answer(() => new Error("upstream down"));
    expect(await agreesToLook(judge, "好，画吧", signal, "要不要画一张我自己做形象？")).toBe(false);
    expect(await askedForLook(judge, "要不要画一张我自己做形象？", signal)).toBe(false);
  });
});
