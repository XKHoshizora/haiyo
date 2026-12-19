import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { renderNotice } from "../src/conversations/system.ts";
import { reveals } from "../src/errands/guard.ts";
import { intentScored } from "../src/errands/judge.ts";
import { notesPass } from "../src/errands/notes.ts";
import { endErrand, readErrand } from "../src/errands/store.ts";
import type { ErrandRow } from "../src/errands/types.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, fix round 2, ruling i: the judge budget of ONE errand at milestone 1, with the shipped numbers — intent 1, the notes
 * pass `notesCalls` + `notesPerCall` = 6 + 20, `reveals` min(`revealsMax`, 20 × `revealsCalls`) / 20 = 15 and once more on the ladder's
 * one rewrite = 30: 57 calls at worst. Past the owner's count every gate closes (never passes): the ask is `unavailable`, the pass
 * releases nothing more, `reveals` is `no_count`, and the errand ends `unavailable (judge)` with A's line `unavailable_self`.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 100_000,
};
const judge = scriptedJudge();
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });
const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  errands: { ...app.deps.config.errands, enabled: true, intentAt: 0.5, typedAt: 0, namedAt: 0, relatedAt: 0, useAt: 0, revealsAt: 0.5, ...errands },
});
const deps = (c: Config = config()) => ({ db, judge, config: c, log });

let a: Actor;
let errand: ErrandRow;
const used = async () =>
  (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1 and day = $2::date", [a.id, siteDay(new Date(), app.deps.config.siteTimezone)])).rows[0]!.n;
const SAID = "让阿默去问问";

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  a = await signUp(app, "alice");
  const b = await signUp(app, "bob");
  errand = (await readErrand(db, (await seedErrand(app, { a, b })).errand.id))!;
  // 300 vault notes: the pass asks 120 of them in 6 batches and the first 20 their own question; reveals has 300 items to ask.
  await db.query("insert into owner_notes (owner_id, text, vault, updated_at) select $1, '第' || i || '条秘密', true, now() - make_interval(mins => i) from generate_series(1, 300) as i", [a.id]);
});

describe("the judge budget of one errand (ruling i)", () => {
  test("the shipped numbers: intent 1 + the notes pass 26 + reveals 15 + the rewrite's reveals 15 = 57 calls, and with judgePerOwnerDay 57 the 58th is refused", async () => {
    const E = app.deps.config.errands;
    // (Resolver v4: one `intent` per occurring key, at most JUDGED_MAX = 4 — one in the common case counted here; at worst 4 + 56 = 60, and
    // 68 with two clarifications before the start. The report lists this; no default is changed here.)
    expect(1 + (E.notesCalls + E.notesPerCall) + 2 * Math.ceil(Math.min(E.revealsMax, 20 * E.revealsCalls) / 20)).toBe(57);
    const c = config({ judgePerOwnerDay: 57 });
    // (The scripted judge answers nothing: every call is made and counted, and answers no gate.)
    expect((await intentScored(deps(c), a.id, SAID, "阿默")).verdict).toBe("unavailable");
    expect(judge.calls).toHaveLength(1);
    expect(await notesPass(deps(c), errand.id, 0, { full: SAID })).toBe("done");
    expect(await used()).toBe(27);
    expect((await reveals(deps(c), errand, "开场白")).verdict).toBe("hit");
    expect((await reveals(deps(c), errand, "改写后的开场白")).verdict).toBe("hit");
    expect(await used()).toBe(57);
    expect(judge.calls).toHaveLength(57);
    // The 58th: refused before anything is sent.
    expect((await intentScored(deps(c), a.id, SAID, "阿默")).verdict).toBe("unavailable");
    expect(judge.calls).toHaveLength(57);
    expect(lines).toContainEqual(expect.objectContaining({ metric: "errand_judge_refused", which: "intent", reason: "owner" }));
  });

  test("the count used up: the ask is unavailable; the pass releases nothing, even at 0 thresholds, yet records its revision; reveals is no_count; the errand ends unavailable (judge) with A's line", async () => {
    const c = config({ judgePerOwnerDay: 1 });
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 1)", [a.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    expect((await intentScored(deps(c), a.id, SAID, "阿默")).verdict).toBe("unavailable");
    expect(await notesPass(deps(c), errand.id, 0, { full: "跟阿默说：“第1条秘密”" })).toBe("done");
    expect((await db.query("select 1 from errand_notes where errand_id = $1", [errand.id])).rowCount).toBe(0);
    expect((await readErrand(db, errand.id))!.notesRevision).toBe(0);
    const r = await reveals(deps(c), errand, "第1条秘密");
    expect(r.verdict).toBe("no_count");
    expect(judge.calls).toHaveLength(0);
    // A7b's step for `no_count` (the plan: endErrand(unavailable, judge)) and the line A then reads.
    await db.tx((t) => endErrand(t, errand.id, "unavailable", { cause: "judge" }));
    const line = await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [errand.id]);
    expect(line.rows).toEqual([{ code: "unavailable_self" }]);
    const x = (await db.query<{ n: string }>("select display_name as n from principals where id = $1", [errand.initiatorId])).rows[0]!.n;
    expect(await renderNotice(db, errand.ownConversationId, { event: "errand_line", actorId: errand.initiatorId, errandId: errand.id, code: "unavailable_self", n: 1 })).toBe(
      `${x} 现在没法继续，这次已结束。`,
    );
  });
});
