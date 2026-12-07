import { describe, expect, test } from "vitest";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life, the reports (docs/design/2026-12-08-person-card-one-life.md §2, §3, §10 task 5): the route of X's post
 * decides one thing — whether an interim is owed (news, and not a plain `reply`); nothing settles and no route counter is written (H7);
 * an interim records what its own run read; P writing again while it is written regenerates it once (R2-7); a person final starts after
 * the last WRITTEN report and ends at the frozen endpoint, so nothing is told twice. ⚠ every test asserts `errand_reports.upto_seq`
 * (and the final's range), not only the texts. Synthetic data.
 */
const h = oneLife({ tag: "olr" });
const { w } = h;
const db = w.db;

const lastSeq = async (s: string) => (await db.query<{ n: number }>("select max(seq)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n;
const reportRuns = async (id: string) =>
  (await db.query<{ report: string; status: string; error: string | null; endpoint: number | null; covers: number }>(
    "select errand_report as report, status, error, errand_thread_seq::int as endpoint, covers_seq::int as covers from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
    [id],
  )).rows;
const counters = async (id: string) =>
  (await db.query("select unsure_run, initiator_consults, target_consults, consulting, provisional from errands where id = $1", [id])).rows[0] as Record<string, unknown>;
const lastRequest = () => {
  const c = w.gateway.calls.at(-1)!;
  return JSON.stringify({ system: c.system, messages: c.messages });
};
const reportTexts = async (id: string) =>
  (await db.query<{ text: string }>("select text from errand_reports where errand_id = $1 and side = 'initiator' order by n", [id])).rows.map((r) => r.text);

describe("§2: the route of X's post decides only whether an interim is owed", () => {
  for (const route of ["done", "circles", "owner"] as const) {
    test(`route ${route}: the card stays OPEN, an interim is owed and queued at X's run's end, written with its run's endpoint; P's next reply gets X's step`, async () => {
      const { id, s } = await h.openCard();
      await h.reply(id, s, "周六可以，中午来拿。");
      w.route = route;
      expect(await h.runWith("好的，周六中午见。")).toBe(true);
      expect(await h.errandRow(id)).toMatchObject({ state: "open", end_reason: null, end_seq: null, fuse: null });
      expect((await h.queuedOf(id)).map((r) => r.report)).toEqual(["interim"]);
      expect(await h.linesOf(id)).toEqual([]);
      const at = await lastSeq(s);
      expect(await h.runWith("小周说周六中午可以来拿。")).toBe(true);
      const runs = await reportRuns(id);
      expect(runs).toEqual([{ report: "interim", status: "done", error: null, endpoint: at, covers: at }]);
      expect(await h.reportsOf(id)).toEqual([{ kind: "interim", upto: at }]);
      expect(await h.owedOf(id)).toEqual([]);
      expect(await h.errandRow(id)).toMatchObject({ state: "open", initiator_fuse: 1, target_fuse: 1 });
      w.route = "reply";
      await h.reply(id, s, "对了，带上三脚架");
      expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
      expect(await h.runWith("好的，带上。")).toBe(true);
    });
  }

  test("route reply (X asked P something back): nothing is owed; P's words reach A with the next report", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    w.route = "reply";
    expect(await h.runWith("那几点方便？")).toBe(true);
    expect(await h.owedOf(id)).toEqual([]);
    expect(await h.queuedOf(id)).toEqual([]);
    await h.reply(id, s, "中午");
    w.route = "done";
    expect(await h.runWith("好的，中午见。")).toBe(true);
    const at = await lastSeq(s);
    expect(await h.runWith("小周说周六中午可以。")).toBe(true);
    expect(await h.reportsOf(id)).toEqual([{ kind: "interim", upto: at }]);
    expect(lastRequest()).toContain("周六可以");
    expect(lastRequest()).toContain("中午");
  });

  test("an inconclusive route (the judge gives no clear answer): the interim is owed — inconclusive goes to A (R2-6)", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "这个我说不好");
    w.judge.answer((_state: string, questions: readonly { key: string; type: string }[]) =>
      Object.fromEntries(questions.map((q) => [q.key, q.key === "next" ? { reply: 0.25, owner: 0.25, done: 0.25, circles: 0.25 } : q.key.startsWith("reveals") ? 0.1 : 0.05])),
    );
    expect(await h.runWith("嗯，我明白了。")).toBe(true);
    expect(await h.errandRow(id)).toMatchObject({ state: "open" });
    expect((await h.queuedOf(id)).map((r) => r.report)).toEqual(["interim"]);
    expect(await h.runWith("小周说他说不好。")).toBe(true);
  });

  test("H7: two `owner` routes with no word of A's — no counter written, no settling; the third reply is answered like the first", async () => {
    const { id, s } = await h.openCard();
    w.route = "owner";
    for (const [said, back] of [["油钱怎么分？", "我问问阿丽。"], ["那几点出发？", "这个我也问问阿丽。"]] as const) {
      await h.reply(id, s, said);
      expect(await h.runWith(back)).toBe(true);
      expect(await h.runWith(`小周问：${said}`)).toBe(true);
      expect(await counters(id)).toEqual({ unsure_run: 0, initiator_consults: 0, target_consults: 0, consulting: null, provisional: false });
      expect(await h.errandRow(id)).toMatchObject({ state: "open", end_seq: null });
    }
    expect((await h.reportsOf(id)).map((r) => r.kind)).toEqual(["interim", "interim"]);
    await h.reply(id, s, "还在吗？");
    expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
    expect(await h.runWith("在的，我再问问阿丽。")).toBe(true);
    expect(await h.errandRow(id)).toMatchObject({ state: "open" });
    expect(await h.runWith("小周问还在吗。")).toBe(true);
    expect(await h.sweepNow()).toMatchObject({ provisional: 0, stranded: 0, fused: 0 });
    expect(await h.errandRow(id)).toMatchObject({ state: "open" });
  });
});

describe("§3: an interim is truthful and fresh", () => {
  test("P corrects while the interim is being written: nothing written, regenerated ONCE reading the correction", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    w.route = "done";
    expect(await h.runWith("好的，周六见。")).toBe(true);
    const held = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await held.reached;
    const correction = await h.reply(id, s, "等等，改成周日");
    held.release("小周说周六可以。");
    expect(await running).toBe(true);
    await h.idle();
    expect(await h.reportsOf(id)).toEqual([]);
    expect(await reportTexts(id)).toEqual([]);
    expect((await reportRuns(id)).map((r) => r.status)).toEqual(["cancelled", "queued"]);
    // The regenerated interim runs before X's step for the correction, and reads it.
    expect(await h.runWith("小周先说周六可以，又改成了周日。")).toBe(true);
    expect(lastRequest()).toContain("改成周日");
    const rows = await h.reportsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.upto).toBeGreaterThanOrEqual(correction);
    w.route = "reply";
    expect(await h.runWith("好的，那周日几点？")).toBe(true);
  });

  test("regenerated once only: P writes again while the regenerated interim is written — it posts, with its own endpoint; the newer word is still news", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    w.route = "done";
    expect(await h.runWith("好的，周六见。")).toBe(true);
    let held = w.gateway.hang();
    let running = w.app.agentWorker.runOnce();
    await held.reached;
    const second = await h.reply(id, s, "等等，改成周日");
    held.release("小周说周六可以。");
    expect(await running).toBe(true);
    await h.idle();
    held = w.gateway.hang();
    running = w.app.agentWorker.runOnce();
    await held.reached;
    const third = await h.reply(id, s, "算了还是周六");
    held.release("小周先说周六，又改成周日。");
    expect(await running).toBe(true);
    await h.idle();
    const rows = await h.reportsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.upto).toBeGreaterThanOrEqual(second);
    expect(rows[0]!.upto).toBeLessThan(third);
    // The newer word is news: a close now owes exactly one final, from after that interim.
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    expect(await h.end(id)).toBe(200);
    expect((await h.owedOf(id)).filter((o) => o.kind === "final")).toHaveLength(1);
    w.gateway.calls.splice(0);
    expect(await h.runWith("小周最后说还是周六。")).toBe(true);
    expect(lastRequest()).toContain("算了还是周六");
    expect(lastRequest()).not.toContain("改成周日");
  });
});

describe("§3: the final never repeats what a written report told", () => {
  test("an interim, then newer words, then A's 结束: the final reads from after the interim's endpoint to the frozen endpoint", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "紫藤花周六可以");
    w.route = "done";
    expect(await h.runWith("好的，周六见。")).toBe(true);
    expect(await h.runWith("小周说周六可以。")).toBe(true);
    const interim = (await h.reportsOf(id))[0]!;
    w.route = "reply";
    await h.reply(id, s, "腊梅那天也开了吗");
    expect(await h.runWith("你想一起看腊梅吗？")).toBe(true);
    expect(await h.owedOf(id)).toEqual([]);
    expect(await h.end(id)).toBe(200);
    const end = (await h.errandRow(id)).end_seq as number;
    expect(await h.owedOf(id)).toEqual([{ side: "initiator", kind: "final", upto: end }]);
    w.gateway.calls.splice(0);
    expect(await h.runWith("小周后来问腊梅开了没有。")).toBe(true);
    const req = lastRequest();
    expect(req).toContain("腊梅那天也开了吗");
    expect(req).not.toContain("紫藤花周六可以");
    expect(await h.reportsOf(id)).toEqual([interim, { kind: "final", upto: end }]);
    expect(end).toBeGreaterThan(interim.upto!);
  });

  test("no report written before the close: the final reads from the opening", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "紫藤花周六可以");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    await db.query("delete from errand_owed where errand_id = $1", [id]);
    expect(await h.end(id)).toBe(200);
    w.gateway.calls.splice(0);
    expect(await h.runWith("小周说周六可以。")).toBe(true);
    expect(lastRequest()).toContain("紫藤花周六可以");
    expect((await h.reportsOf(id)).map((r) => r.kind)).toEqual(["final"]);
  });
});
