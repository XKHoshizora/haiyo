import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { countPlaced, readPlaced, type PlacedReader } from "../src/agents/summary/store.ts";
import { deliver, type DeliverDeps } from "../src/errands/deliver.ts";
import { addReport } from "../src/errands/store.ts";
import type { ReportKind, Side } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { readReview } from "../src/memory/review.ts";
import { createReviewer, type Job } from "../src/memory/reviewer.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A10 (docs/design/2026-11-28-errands-plan.md; v2 Global constraints "A report is inert, is never X's own words to a later
 * run … and is in no memory review, summary or Agent search"; T9): a delivered report — an Agent's text message in its owner's own
 * conversation with `report: true` — is read by none of the readers outside the run path that turn stored text into model input or memory:
 * the rolling summary's input (`readPlaced`, `countPlaced`), the memory review's input (`readReview`), the reviewer's count of replies and
 * its restart (`considerReply`, `resume`). It stays the owner's: found by the owner's own search, unread, pushed as an Agent's message,
 * stored without links or mentions, counted `errand_report {kind, side}`.
 */
const { app, db, clock } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, config: SOCIAL_ON, agentWorker: false });

const logged: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void logged.push(o), error: (o: Record<string, unknown>) => void logged.push(o), debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
const deps = (): DeliverDeps => ({ db, log, conversations: app.deps.conversations });

const CANARY = "金丝雀报告词";
let a: Actor;
let b: Actor;
let s: SeededErrand;
beforeEach(async () => {
  logged.length = 0;
  clock.reset();
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
  s = await seedErrand(app, { a, b, state: "open" });
  await db.query("update agents set memory = true where principal_id = $1", [s.x]);
});

/** A message stored in A's own conversation, as `sender` (A or X). */
const say = (sender: string, text: string): Promise<unknown> => db.tx((t) => insertMessage(t, s.own, sender, "text", { text }, null, null));
/** A report of `side` written and delivered (X's to A's own conversation). */
async function report(text: string, kind: ReportKind = "interim", side: Side = "initiator"): Promise<void> {
  await db.tx((t) => addReport(t, { errandId: s.errand.id, side, kind, text }));
  await deliver(deps(), s.errand.id);
}
const reader = (): PlacedReader => ({ agentId: s.x, ownerId: a.id, conversationId: s.own, group: false });

describe("the readers outside the run path read no report", () => {
  test("the rolling summary: readPlaced and countPlaced leave a report out (X's ordinary reply stays)", async () => {
    await say(a.id, "帮我问问小林周末有没有空");
    await say(s.x, "好的，我去问。");
    await report(`小林说周末有空。${CANARY}`);
    const placed = await readPlaced(db, reader(), 0, 1_000, 100);
    expect(placed.map((m) => m.text)).toEqual(["帮我问问小林周末有没有空", "好的，我去问。"]);
    expect(JSON.stringify(placed)).not.toContain(CANARY);
    expect(await countPlaced(db, reader(), 0, 1_000)).toBe(2);
  });

  test("the memory review: a report is not in its input, neither as the Agent's words nor otherwise", async () => {
    await say(a.id, "我对花生过敏");
    await report(`小林那边说知道了。${CANARY}`);
    await say(a.id, "那就好");
    const { input } = await readReview(
      db,
      { id: s.x, ownerId: a.id, memory: true, sharedNotes: true, conversationId: s.own },
      s.own,
      0,
      { kinds: new Set(["owner", "self"]), config: app.deps.config, now: new Date() },
    );
    expect(input).not.toBeNull();
    expect(input!.user).not.toContain(CANARY);
    expect(input!.user).toContain("我对花生过敏");
  });

  test("the reviewer: reports are not counted as replies (no review at once), and a restart arms no pair for a report", async () => {
    const jobs: Job[] = [];
    const reviewer = createReviewer({ db, config: app.deps.config, log, setTimer: clock.setTimer, run: async (job) => void jobs.push(job) });
    try {
      await say(a.id, "今天天气不错");
      for (let i = 0; i < app.deps.config.memory.maxReplies; i++) await report(`第${i + 1}条。${CANARY}`, i === 0 ? "interim" : "late");
      reviewer.noted(s.x, s.own);
      await reviewer.idle();
      // As many reports as `maxReplies` are no replies: the pair waits for its quiet (one timer), nothing reviewed at once.
      // (Whether something it learned may be mentioned is asked after anything it says: memory/digest.ts decides, and mentions nothing after a report.)
      expect(jobs.filter((job) => job.kind !== "digest")).toEqual([]);
      expect(clock.timers()).toBe(1);
      // A restart: the only Agent messages after the owner's line are reports → nothing to arm.
      expect(await createReviewer({ db, config: app.deps.config, log, setTimer: clock.setTimer, run: async () => {} }).resume()).toBe(0);
      // An ordinary reply of X's after the owner's line → armed (the rule is unchanged for anything else).
      await say(s.x, "是啊。");
      expect(await createReviewer({ db, config: app.deps.config, log, setTimer: clock.setTimer, run: async () => {} }).resume()).toBe(1);
    } finally {
      reviewer.close();
    }
  });
});

describe("a report stays its owner's", () => {
  test("the owner's own search finds it; B's does not", async () => {
    await report(`小林说周末有空。${CANARY}`);
    const mine = await api(app, a, "GET", `/api/search?q=${encodeURIComponent(CANARY)}`);
    expect(mine.status).toBe(200);
    expect(JSON.stringify(mine.json)).toContain(CANARY);
    const theirs = await api(app, b, "GET", `/api/search?q=${encodeURIComponent(CANARY)}`);
    expect(JSON.stringify(theirs.json)).not.toContain(CANARY);
  });

  test("it counts as unread for its owner", async () => {
    const unread = async () => (await api(app, a, "GET", "/api/sync")).json.conversations.find((c: { id: string }) => c.id === s.own).unread as number;
    const before = await unread();
    await report("小林说周末有空。");
    expect(await unread()).toBe(before + 1);
  });

  test("a report holding https://x.example/pay and @someone is stored without either", async () => {
    await report("小林说可以，付款在 https://x.example/pay ，也可以找 @someone 问。");
    const { rows } = await db.query<{ body: { text: string }; mentions: unknown }>("select body, mentions from messages where conversation_id = $1 and body ->> 'report' = 'true'", [s.own]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.body.text).not.toContain("x.example");
    expect(rows[0]!.body.text).not.toContain("@someone");
    expect(rows[0]!.mentions).toBeNull();
  });

  test("counted errand_report {kind, side} when delivered, with no id and no text", async () => {
    await report(`小林说周末有空。${CANARY}`, "final");
    await report(`B 后来补充了一句。${CANARY}`, "late");
    const counted = logged.filter((o) => o.metric === "errand_report");
    expect(counted).toEqual([
      { metric: "errand_report", kind: "final", side: "initiator" },
      { metric: "errand_report", kind: "late", side: "initiator" },
    ]);
    expect(JSON.stringify(logged)).not.toContain(CANARY);
    expect(JSON.stringify(logged)).not.toContain(s.errand.id);
  });
});
