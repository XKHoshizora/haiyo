import { beforeEach, describe, expect, test } from "vitest";
import { siteDayStart } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { askerAdmissible } from "../src/errands/limits.ts";
import { createErrands } from "../src/errands/service.ts";
import type { ErrandRow } from "../src/errands/types.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { setOwnerLimit } from "./helpers/others.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A5 (docs/design/2026-11-28-errands-plan.md; v2 §4; T11, T12; X9): the per-asker numbers. Per asking owner A, per target
 * owner B, per site day: what B's side of A's errands settled, against `askerTurnShare` (0.85) of ⌊N × askerShare⌋ for an answer and the
 * whole of it for a report (N: B's own number, else 300). (I3's flip removed the count of answers, `askerTurnsPerDay` 8 → `asker_turns`:
 * no number of answers refuses anything now, clamped or lifted — "the turns" below says so.)
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const config = (): Pick<Config, "errands" | "others" | "siteTimezone"> => app.deps.config;
const POINT = 1_000_000n;

let a: Actor;
let b: Actor;
let errand: ErrandRow;
let s: string;

/** A run of Y's for `errand` (`step` answer or report), admitted at `at`, that settled `micro` points then. */
async function yRun(o: { step?: "answer" | "report"; at?: Date; micro?: bigint; e?: ErrandRow; conversation?: string; noErrand?: boolean } = {}) {
  const e = o.e ?? errand;
  const at = o.at ?? new Date();
  const step = o.step ?? "answer";
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, finished_at,
                             errand_id, errand_step, errand_report)
     values ('reply', 'done', $1, $2, $3, $4, 'others', 'agent', $5, $5, $6, $7, $8) returning id`,
    [o.conversation ?? s, e.targetId, e.targetOwnerId, e.ownerId, at, o.noErrand ? null : e.id, o.noErrand ? null : step, !o.noErrand && step === "report" ? "final" : null],
  );
  if (o.micro !== undefined) {
    await db.query(
      `insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, free_micro, outcome, created_at)
       values ($1, $2, $3, 'reply', 'site', 'fast', $4, $4, 'done', $5)`,
      [e.targetOwnerId, e.targetId, run.rows[0]!.id, o.micro.toString(), at],
    );
  }
  return run.rows[0]!.id;
}

const yesterday = () => new Date(siteDayStart(new Date(), app.deps.config.siteTimezone, 0).getTime() - 3_600_000);
const admit = (kind?: "answer" | "report") => db.tx((t) => askerAdmissible(t, config(), errand, new Date(), kind ? { kind } : undefined));

beforeEach(async () => {
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  const seeded = await seedErrand(app, { a, b, state: "open" });
  errand = seeded.errand;
  s = seeded.s!;
});

describe("askerAdmissible: the turns", () => {
  test("no count of answers refuses (askerTurnsPerDay removed): 8, then 41 admitted answer runs today → ok, clamped or lifted", async () => {
    for (let i = 0; i < 8; i++) await yRun();
    expect(await admit()).toBe("ok");
    for (let i = 0; i < 33; i++) await yRun();
    expect(await admit()).toBe("ok");
    expect(await db.tx((t) => askerAdmissible(t, config(), errand, new Date(), { built: CLAMPED }))).toBe("ok");
  });

  test("yesterday's points are not today's; the points of every thread of A's on B's Agents count together", async () => {
    await yRun({ at: yesterday(), micro: 120n * POINT });
    await yRun({ micro: 100n * POINT });
    // A second thread of A's toward another of B's Agents, today.
    const other = (await seedErrand(app, { a, b, state: "open" })).errand;
    const sOther = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [other.id])).rows[0]!.c;
    await yRun({ e: other, conversation: sOther, micro: 27n * POINT });
    expect(await admit()).toBe("ok");
    await yRun({ e: other, conversation: sOther, micro: 500_000n });
    expect(await admit()).toBe("asker_share");
  });

  test("A's ordinary chat with Y counts toward neither number", async () => {
    for (let i = 0; i < 12; i++) await yRun({ noErrand: true, micro: 100n * POINT });
    expect(await admit()).toBe("ok");
    expect(await admit("report")).toBe("ok");
  });

  test("another asker's errands on B's Agents are not A's", async () => {
    const c = await signUp(app, "carol");
    const theirs = (await seedErrand(app, { a: c, b, state: "open" })).errand;
    const sc = (await db.query<{ c: string }>("select conversation_id as c from errands where id = $1", [theirs.id])).rows[0]!.c;
    for (let i = 0; i < 9; i++) await yRun({ e: theirs, conversation: sc, micro: 20n * POINT });
    expect(await admit()).toBe("ok");
  });
});

describe("askerAdmissible: the points", () => {
  test("N = 300 (none of B's own): 127.4 settled → ok, 127.5 → asker_share; a report is admitted at 149, not at 150", async () => {
    await yRun({ micro: 100n * POINT });
    await yRun({ micro: 27n * POINT + 400_000n });
    expect(await admit()).toBe("ok");
    await yRun({ step: "report", micro: 100_000n });
    expect(await admit()).toBe("asker_share");
    // A report: up to the whole share, ⌊300 × 0.5⌋ = 150.
    await yRun({ step: "report", micro: 21n * POINT + 500_000n });
    expect(await admit("report")).toBe("ok");
    await yRun({ step: "report", micro: POINT });
    expect(await admit("report")).toBe("asker_share");
  });

  test("N = 40 (B's own): the share is 20 — answers below 17, reports below 20", async () => {
    await setOwnerLimit(db, b.id, 40n * POINT);
    await yRun({ micro: 16n * POINT + 900_000n });
    expect(await admit()).toBe("ok");
    await yRun({ micro: 100_000n });
    expect(await admit()).toBe("asker_share");
    expect(await admit("report")).toBe("ok");
    await yRun({ step: "report", micro: 2n * POINT + 900_000n });
    expect(await admit("report")).toBe("ok");
    await yRun({ step: "report", micro: 100_000n });
    expect(await admit("report")).toBe("asker_share");
  });

  test("points settled yesterday are not today's", async () => {
    await yRun({ micro: 140n * POINT, at: yesterday() });
    expect(await admit()).toBe("ok");
  });

  test("a report is refused only at the whole share: answers' threshold reached, a report is still admitted", async () => {
    for (let i = 0; i < 8; i++) await yRun();
    await yRun({ micro: 130n * POINT });
    expect(await admit()).toBe("asker_share");
    expect(await admit("report")).toBe("ok");
  });

  test("the service's seam passes `o` on: a report through `createErrands` is a report", async () => {
    const errands = createErrands({ db, judge: null, config: app.deps.config, log: { info: () => {}, error: () => {} } });
    await yRun({ micro: 130n * POINT });
    expect(await db.tx((t) => errands.askerAdmissible(t, config(), errand, new Date()))).toBe("asker_share");
    expect(await db.tx((t) => errands.askerAdmissible(t, config(), errand, new Date(), { kind: "report" }))).toBe("ok");
  });
});
