import { beforeEach, describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import { ERRAND_LINES, renderNotice } from "../src/conversations/system.ts";
import type { Tx } from "../src/db.ts";
import { deliverPending, noticeDetailWithAskNames, storeAskNames } from "../src/errands/deliver.ts";
import {
  addExtension,
  addReport,
  bumpVersion,
  cardVersion,
  claimTurn,
  countMessage,
  countRoute,
  endErrand,
  owe,
  oweds,
  oweFinal,
  passExtension,
  postExtension,
  queueSummary,
  readErrand,
  readExtension,
  refuseOwed,
  settleErrand,
  takeOwed,
  unpostedExtensions,
} from "../src/errands/store.ts";
import type { LineCode } from "../src/errands/types.ts";
import { insertMessage, type SystemEvent } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { writeFinal, seedDone, seedEnded, seedErrand, setOwed, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, S0a (docs/design/2026-12-01-errands-m2-plan.md, §3): the store over migration 084's shape — what an errand owes as
 * rows (milestone 1's one-a-side rule kept), the card version and the four names as columns, a report's endpoint on its row, the frozen
 * endpoint of an ending, the counters, the owner's summary and the extension rows — and the 14 new line codes with their pins. Behaviour,
 * read back from the database; milestone 1's own suites show nothing else changed.
 */
const { app, db } = useApp({ agentWorker: false });
const tx = <T>(fn: (t: Tx) => Promise<T>): Promise<T> => db.tx(fn);
const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "Alice");
  b = await signUp(app, "Bob");
});

/** Says `n` text messages in S as `sender`; the last seq. */
async function say(s: SeededErrand, sender: string, n = 1): Promise<number> {
  let seq = 0;
  for (let i = 0; i < n; i++) seq = (await tx((t) => insertMessage(t, s.s!, sender, "text", { text: `第 ${i + 1} 句` }, null))).seq;
  return seq;
}
const owedKinds = async (id: string) => (await oweds(db, id)).map((o) => `${o.side}:${o.kind}`);
/**
 * R1S (migration 084's trigger: a report obligation ends only by its report or a told refusal): a `line` delivery telling `side`'s owner —
 * what a refusal names (`refuseOwed`'s `lineId`). Its id.
 */
// (R2, carried C1: `refuseOwed` writes the line itself, FOR the obligation it refuses — the test names only its code.)
const told = async (_s: SeededErrand, _side: "initiator" | "target", code: LineCode = "no_summary"): Promise<{ code: LineCode }> => ({ code });
/** Once reports go by obligation (R1S): a ticket never takes a report obligation fixed to its endpoint (`takeOwed`'s clamp). */
const ONE_TURN = { turnsPerSide: 1 };

const NEW_CODES: LineCode[] = [
  "provisional", "provisional_b", "fuse_turns", "fuse_hours", "done_b", "ended_b", "points_self", "share_self", "privacy_spent",
  "peer_stopped", "stopped_b", "no_summary", "no_summary_b", "late_spent",
];

describe("the 14 new line codes (§4)", () => {
  test("the service says each one with the errand's names; the stored-names rendering is the same sentence (27 codes in all)", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await tx((t) => storeAskNames(t, s.errand.id));
    // (27, then 28: an errand to a person's `unreachable`, P2; 29: its `declined_by_person`, P3; 30: its `no_reply`, P5; 31: one life's `supplement_unsent`;
    // 32: the back office's `ended_operator`, migration 118; 34: `unsettled` and `unsettled_b`, a provisional settling whose summary will not be written.)
    expect(Object.keys(ERRAND_LINES)).toHaveLength(34);
    const rows = (await db.query<{ x: string; y: string }>("select px.display_name as x, py.display_name as y from principals px, principals py where px.id = $1 and py.id = $2", [s.x, s.y])).rows[0]!;
    const want: Record<string, string> = {
      provisional: `先谈到这里，还有没定的，${rows.x} 在总结里写了。`,
      provisional_b: `先谈到这里，还有没定的，${rows.y} 在总结里写了。`,
      ended_b: "Alice 结束了这次对话。",
      share_self: `你今天能用 ${rows.y} 的额度用完了，这次先停在这里。`,
      no_summary: `对话已结束，今天的额度不够 ${rows.x} 写总结了。`,
      done_b: "已谈完",
      unsettled: "先谈到这里，还有没定的。",
      unsettled_b: "先谈到这里，还有没定的。",
    };
    for (const code of Object.keys(ERRAND_LINES)) {
      const e = { event: "errand_line", actorId: s.x, errandId: s.errand.id, code, n: 0 } as Extract<SystemEvent, { event: "errand_line" }>;
      const now = await renderNotice(db, s.own, e);
      expect([code, now]).not.toEqual([code, "托办有了新进展"]);
      expect([code, (await noticeDetailWithAskNames(db, e))?.text ?? null]).toEqual([code, now]);
      if (code in want) expect([code, now]).toEqual([code, want[code]]);
    }
    for (const code of NEW_CODES) expect(Object.hasOwn(ERRAND_LINES, code), code).toBe(true);
  });

  test("fuse_hours' 3 天 is lifetimeHours' default (72 / 24); fuse_turns' 20 is turnsPerSide's top, the default I3's flip ships", () => {
    const E = loadConfig(base).errands;
    expect(E.lifetimeHours / 24).toBe(3);
    expect(ERRAND_LINES.fuse_hours).toContain(`已经谈了 ${E.lifetimeHours / 24} 天`);
    expect(loadConfig({ ...base, ERRANDS: '{"turnsPerSide":20}' }).errands.turnsPerSide).toBe(20);
    expect(() => loadConfig({ ...base, ERRANDS: '{"turnsPerSide":21}' })).toThrow(/ERRANDS/);
    expect(ERRAND_LINES.fuse_turns).toContain("已经来回谈了 20 轮");
    // I3's flip shipped them (was: one turn a side, every routing threshold closed): 20 a side, J1's tuning half, the grace 2.
    expect(E).toMatchObject({ turnsPerSide: 20, routeReplyAt: 0.85, routeReplyNoAt: 0.7, routeOwnerAt: 0.05, routeDoneAt: 0.3, routeCirclesAt: 0.25, consultsAt: 0.85, routeGrace: 2 });
  });
});

describe("the row (084's columns)", () => {
  test("a new errand: version 0, no names, every counter 0, nobody consulted, no fuse, not provisional, no endpoint", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    expect(s.errand).toMatchObject({
      version: 0, names: null, unsureRun: 0, initiatorConsults: 0, targetConsults: 0, initiatorFuse: 0, targetFuse: 0,
      consulting: null, fuse: null, provisional: false, endSeq: null, initiatorOwed: null, targetOwed: null,
    });
  });

  test("the version rises strictly with every bump (the clock's microseconds, never back), and cardVersion reads it", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const before = Date.now() * 1000;
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) seen.push(await tx(async (t) => (await bumpVersion(t, s.errand.id), cardVersion(t, s.errand.id))));
    for (let i = 1; i < seen.length; i++) expect(seen[i]!).toBeGreaterThan(seen[i - 1]!);
    expect(seen[0]!).toBeGreaterThanOrEqual(before - 5_000_000);
    expect((await readErrand(db, s.errand.id))!.version).toBe(seen.at(-1));
    // Pushed far ahead (as a clock set back would leave it): the next bump is one above, not back to the clock.
    await db.query("update errands set version = $2 where id = $1", [s.errand.id, String(seen.at(-1)! + 10_000_000_000)]);
    expect(await tx(async (t) => (await bumpVersion(t, s.errand.id), cardVersion(t, s.errand.id)))).toBe(seen.at(-1)! + 10_000_000_001);
    expect(await cardVersion(db, "00000000-0000-4000-8000-000000000000")).toBe(0);
  });

  test("the names are stored once, at the ask; renames after it change none of them", async () => {
    const s = await seedErrand(app, { a, b, state: "drafting" });
    await tx((t) => storeAskNames(t, s.errand.id));
    const names = (await readErrand(db, s.errand.id))!.names!;
    expect(names).toMatchObject({ a: "Alice", b: "Bob" });
    await db.query("update principals set display_name = 'Alice2' where id = $1", [a.id]);
    await tx((t) => storeAskNames(t, s.errand.id));
    expect((await readErrand(db, s.errand.id))!.names).toEqual(names);
    // All four or none: a half-written set is refused by the schema.
    await expect(db.query("update errands set owner_name = null where id = $1", [s.errand.id])).rejects.toThrow(/errands_names_all_or_none/);
  });
});

describe("what an errand owes (errand_owed)", () => {
  test("owe keeps milestone 1's one obligation a side: a higher one replaces a lower, a lower leaves a higher; with keep, beside it", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const id = s.errand.id;
    await tx((t) => owe(t, id, "initiator", "late"));
    await tx((t) => owe(t, id, "initiator", "interim"));
    expect(await owedKinds(id)).toEqual(["initiator:interim"]);
    await tx((t) => owe(t, id, "initiator", "late"));
    expect(await owedKinds(id)).toEqual(["initiator:interim"]);
    await tx((t) => owe(t, id, "initiator", "step"));
    await tx((t) => owe(t, id, "target", "answer"));
    expect(await owedKinds(id)).toEqual(["initiator:step", "target:answer"]);
    expect((await readErrand(db, id))!).toMatchObject({ initiatorOwed: "step", targetOwed: "answer" });
    // Milestone 2: owed beside what the side owes, once per kind; the side's marker is its highest.
    await tx((t) => owe(t, id, "initiator", "late", { keep: true }));
    await tx((t) => owe(t, id, "initiator", "late", { keep: true }));
    expect(await owedKinds(id)).toEqual(["initiator:step", "initiator:late", "target:answer"]);
    expect((await readErrand(db, id))!.initiatorOwed).toBe("step");
    // A state that does not admit it: nothing written.
    const drafting = await seedErrand(app, { a, b, state: "drafting" });
    await tx((t) => owe(t, drafting.errand.id, "initiator", "step"));
    expect(await owedKinds(drafting.errand.id)).toEqual([]);
    // Revision: the errand's; an extension's, the errand's + 1.
    await db.query("update errands set revision = 3 where id = $1", [id]);
    await tx((t) => owe(t, id, "initiator", "extension"));
    expect((await oweds(db, id)).find((o) => o.kind === "extension")).toMatchObject({ revision: 4, uptoSeq: null, tries: 0, refusedAt: null });
  });

  test("takeOwed queues the side's highest obligation and retains it through delivery; a fixed upto_seq is what the run covers", async () => {
    const s = await seedErrand(app, { a, b, state: "done", nextSide: null });
    const id = s.errand.id;
    const last = await say(s, s.y, 3);
    await tx((t) => owe(t, id, "initiator", "final"));
    await tx((t) => owe(t, id, "initiator", "late", { keep: true }));
    // The final stays owed while its ticket is active.
    const first = await tx((t) => takeOwed(t, { agentId: s.x, conversationId: s.s! }, { turnsPerSide: 1 }));
    expect(first?.errand.step).toBe("final");
    expect(await owedKinds(id)).toEqual(["initiator:final", "initiator:late"]);
    const covers = async (runId: string) => Number((await db.query<{ c: string }>("select covers_seq::text as c from agent_runs where id = $1", [runId])).rows[0]!.c);
    expect(await covers(first!.run.id)).toBe(last);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [first!.run.id]);
    await tx((t) => writeFinal(t, id, last));
    await deliverPending({ db, log: app.log });
    await db.query("update errand_owed set upto_seq = $2 where errand_id = $1 and kind = 'late'", [id, last - 2]);
    // (R1S: a late one fixed to its endpoint is a report obligation — once reports go by obligation its ticket never takes its row.)
    const second = await tx((t) => takeOwed(t, { agentId: s.x, conversationId: s.s! }, ONE_TURN));
    expect(second?.errand.step).toBe("late");
    expect(await covers(second!.run.id)).toBe(last - 2);
    expect(await owedKinds(id)).toEqual(["initiator:late"]);
  });

  test("refuseOwed records a refused final on its obligation, which stays owed; queueSummary queues it as the owner's own run", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await say(s, s.x, 2);
    await tx((t) => seedDone(t, id));
    const endSeq = (await readErrand(db, id))!.endSeq!;
    await say(s, s.y, 2);
    // Nothing refused yet: no summary to queue.
    await setOwed(db, id, "target", "final");
    expect(await tx((t) => queueSummary(t, id, "target"))).toBeNull();
    await db.query("delete from errand_owed where errand_id = $1", [id]);
    // The final's run refused at admission (the run took its obligation when queued): recorded from the run.
    const refusedRun = await reportRun(s, "target", "final", { covers: endSeq, status: "cancelled" });
    expect(await tx(async (t) => refuseOwed(t, refusedRun, await told(s, "target", "no_summary_b")))).toBe(true);
    expect((await oweds(db, id))[0]).toMatchObject({ side: "target", kind: "final", tries: 1, uptoSeq: endSeq });
    expect((await oweds(db, id))[0]!.refusedAt).toBeInstanceOf(Date);
    const queued = await tx((t) => queueSummary(t, id, "target"));
    expect(queued).toMatchObject({ ownerId: b.id, conversationId: s.s, errand: { step: "final", own: false, errandId: id } });
    const run = (await db.query("select agent_id, owner_id, caller_id, lane, status, errand_step, errand_report, covers_seq::int as covers from agent_runs where id = $1", [queued!.run.id])).rows[0];
    // B's press: B's own run, on B's own points (never the others' share), covering the thread to its frozen end.
    expect(run).toEqual({ agent_id: s.y, owner_id: b.id, caller_id: b.id, lane: "own", status: "queued", errand_step: "report", errand_report: "final", covers: endSeq });
    // The obligation stays (refused) until the final is written; pressed again while the run is active: nothing.
    expect(await owedKinds(id)).toEqual(["target:final"]);
    expect(await tx((t) => queueSummary(t, id, "target"))).toBeNull();
  });
});

describe("the claim, the counters and the endings", () => {
  test("claimTurn and countMessage count the post on its side's fuse; claimTurn's counters and countRoute change only what they name", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const id = s.errand.id;
    await tx((t) => countMessage(t, id, "initiator", "initiator"));
    const claimed = await tx((t) =>
      claimTurn(t, { errandId: id, side: "initiator", turn: 2, revision: 0, threadSeq: 1, next: "target", idle: false, counters: { unsure: "add", consults: { initiator: "add" }, consulting: "initiator" } }),
    );
    expect(claimed).toBe(true);
    expect(await readErrand(db, id)).toMatchObject({ initiatorTurns: 2, initiatorFuse: 2, targetFuse: 0, unsureRun: 1, initiatorConsults: 1, targetConsults: 0, consulting: "initiator", threadSeq: 2, nextSide: "target" });
    // Without counters the claim is milestone 1's: the turn, the fuse, nothing else.
    expect(await tx((t) => claimTurn(t, { errandId: id, side: "target", turn: 1, revision: 0, threadSeq: 2, next: null, idle: true }))).toBe(true);
    expect(await readErrand(db, id)).toMatchObject({ targetTurns: 1, targetFuse: 1, unsureRun: 1, initiatorConsults: 1, consulting: "initiator" });
    // An owner's message in S (R4's use): its side's fuse, the unsure run reset, that side's consultations answered, nobody consulted.
    expect(await tx((t) => countRoute(t, id, { fuse: "initiator", unsure: "reset", consults: { initiator: "reset" }, consulting: null }))).toEqual({
      unsureRun: 0, initiatorConsults: 0, targetConsults: 0, initiatorFuse: 3, targetFuse: 1, consulting: null,
    });
    expect(await tx((t) => countRoute(t, id, {}))).toBeNull();
  });

  test("endErrand freezes S's endpoint and replaces turns with finals; settleErrand freezes it, keeps only reports owed, and records provisional and the fuse", async () => {
    const ended = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const endAt = await say(ended, ended.y, 2);
    await setOwed(db, ended.errand.id, "target", "answer");
    await setOwed(db, ended.errand.id, "initiator", "interim");
    await tx((t) => endErrand(t, ended.errand.id, "expired"));
    await say(ended, ended.y);
    expect(await readErrand(db, ended.errand.id)).toMatchObject({ state: "ended", endSeq: endAt, initiatorOwed: "final", targetOwed: "final" });
    expect(await owedKinds(ended.errand.id)).toEqual(["initiator:final", "target:final"]);
    // No S: no endpoint.
    const draft = await seedErrand(app, { a, state: "drafting" });
    await tx((t) => endErrand(t, draft.errand.id, "withdrawn"));
    expect((await readErrand(db, draft.errand.id))!.endSeq).toBeNull();

    const settled = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const settleAt = await say(settled, settled.x, 3);
    await setOwed(db, settled.errand.id, "target", "answer");
    await setOwed(db, settled.errand.id, "initiator", "final");
    await db.query("update errands set consulting = 'target' where id = $1", [settled.errand.id]);
    const v0 = (await readErrand(db, settled.errand.id))!.version;
    expect(await tx((t) => settleErrand(t, settled.errand.id, 72, { provisional: true, fuse: "turns" }))).toBe(true);
    expect(await readErrand(db, settled.errand.id)).toMatchObject({ state: "done", endSeq: settleAt, provisional: true, fuse: "turns", consulting: null, initiatorOwed: "final", targetOwed: "final" });
    expect((await readErrand(db, settled.errand.id))!.version).toBeGreaterThan(v0);
    expect(await tx((t) => settleErrand(t, settled.errand.id, 72))).toBe(false);
    // Milestone 1's call: not provisional, no fuse.
    const plain = await seedErrand(app, { a, b, state: "open" });
    await tx((t) => settleErrand(t, plain.errand.id, 72));
    expect(await readErrand(db, plain.errand.id)).toMatchObject({ state: "done", provisional: false, fuse: null });
  });
});

describe("a report's endpoint (errand_reports.upto_seq)", () => {
  test("recorded from the report run's errand_thread_seq (what milestone 1 read), else given; an interim counts on its side's fuse", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const id = s.errand.id;
    await say(s, s.y, 4);
    const run = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                                 errand_id, errand_step, errand_report, errand_revision, errand_thread_seq, started_at)
         values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 4, '{}', $4, 'report', 'interim', 0, 3, now() - interval '1 second') returning id`,
        [s.s, s.x, a.id, id],
      )
    ).rows[0]!.id;
    await tx((t) => addReport(t, { errandId: id, side: "initiator", kind: "interim", text: "进展" }));
    await tx((t) => addReport(t, { errandId: id, side: "initiator", kind: "late", text: "后来", uptoSeq: 4 }));
    const rows = (await db.query("select kind, upto_seq::int as upto from errand_reports where errand_id = $1 order by n", [id])).rows;
    expect(rows).toEqual([{ kind: "interim", upto: 3 }, { kind: "late", upto: 4 }]);
    expect(await readErrand(db, id)).toMatchObject({ initiatorReports: 1, initiatorFuse: 1, initiatorLate: 1 });
    expect(run).toBeTruthy();
    // No run recorded one and no opening posted: 0 (the opening's seq − 1 when there is one).
    const other = await seedErrand(app, { a, b, state: "open" });
    await tx((t) => addReport(t, { errandId: other.errand.id, side: "initiator", kind: "interim", text: "进展" }));
    expect((await db.query("select upto_seq::int as upto from errand_reports where errand_id = $1", [other.errand.id])).rows).toEqual([{ upto: 0 }]);
  });
});

describe("extensions (errand_extensions)", () => {
  test("staged with the ask; passed with its obligation in one statement; posted raises the revision, bumps the version, counts and resets", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await db.query("update errands set unsure_run = 2, initiator_consults = 1 where id = $1", [id]);
    expect(await tx((t) => addExtension(t, { errandId: id, revision: 1, callSeqs: [7, 8], reportId: null }))).toBe(true);
    expect(await tx((t) => addExtension(t, { errandId: id, revision: 1, callSeqs: [9], reportId: null }))).toBe(false);
    expect(await readExtension(db, id, 1)).toMatchObject({ errandId: id, revision: 1, callSeqs: [7, 8], reportId: null, state: "staged" });
    expect((await unpostedExtensions(db)).map((x) => x.state)).toEqual(["staged"]);
    // Posting before it passed: nothing.
    expect(await tx((t) => postExtension(t, id, 1))).toBe(false);
    expect(await tx((t) => passExtension(t, id, 1))).toBe(true);
    expect(await tx((t) => passExtension(t, id, 1))).toBe(false);
    expect((await oweds(db, id)).map((o) => [o.side, o.kind, o.revision])).toEqual([["initiator", "extension", 1]]);
    const v0 = (await readErrand(db, id))!.version;
    expect(await tx((t) => postExtension(t, id, 1))).toBe(true);
    expect(await readExtension(db, id, 1)).toMatchObject({ state: "posted" });
    expect(await readErrand(db, id)).toMatchObject({ revision: 1, extensions: 1, initiatorFuse: 1, unsureRun: 0, initiatorConsults: 0 });
    expect((await readErrand(db, id))!.version).toBeGreaterThan(v0);
    expect(await unpostedExtensions(db)).toEqual([]);
    // A second post, or one for a revision that is not the next: nothing.
    expect(await tx((t) => postExtension(t, id, 1))).toBe(false);
    await tx((t) => addExtension(t, { errandId: id, revision: 3, callSeqs: [10], reportId: null }));
    expect(await tx((t) => passExtension(t, id, 3))).toBe(false);
    expect(await tx((t) => postExtension(t, id, 3))).toBe(false);
    expect((await readErrand(db, id))!.revision).toBe(1);
  });
});

// ---------- fix round 1 (errm2-S0a-review-codex.md)

const waitingOnLock = async () =>
  (await db.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rows[0]!.n;
async function untilWaiting(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if ((await waitingOnLock()) > 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no transaction came to wait on a lock");
}
/** A report run of `side`'s Agent in S, as `takeOwed` would have queued it (raw, to set its revision and endpoint). */
async function reportRun(s: SeededErrand, side: "initiator" | "target", kind: string, c: { revision?: number; covers?: number; status?: string } = {}): Promise<string> {
  const agent = side === "initiator" ? s.x : s.y;
  const owner = side === "initiator" ? a.id : b.id;
  return (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs,
                               errand_id, errand_step, errand_report, errand_revision)
       values ('reply', $7, $1, $2, $3, $4, 'own', 'human', $5, '{}', $6, 'report', $8, $9) returning id`,
      [s.s, agent, owner, a.id, c.covers ?? 0, s.errand.id, c.status ?? "queued", kind, c.revision ?? 0],
    )
  ).rows[0]!.id;
}

describe("fix round 1, finding 2: two writers of one side's obligation rank as milestone 1's one marker did", () => {
  test("a `late` owed while a `final` is being owed waits for the errand's row and then sees the final: one obligation, the final", async () => {
    const s = await seedErrand(app, { a, b, state: "done", nextSide: null });
    const id = s.errand.id;
    let owed!: () => void;
    const finalOwed = new Promise<void>((r) => (owed = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = tx(async (t) => {
      await owe(t, id, "initiator", "final");
      owed();
      await gate;
    });
    await finalOwed;
    const second = tx((t) => owe(t, id, "initiator", "late"));
    await untilWaiting();
    release();
    await Promise.all([first, second]);
    expect(await owedKinds(id)).toEqual(["initiator:final"]);
  });
});

describe("fix round 1, finding 3: a final owed after an ending (D12) is queued to the frozen endpoint at its own revision", () => {
  test("oweFinal: only once the endpoint is frozen (done or ended), once, not after that side's final; takeOwed admits it on an ended errand", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await say(s, s.x, 2);
    expect(await tx((t) => oweFinal(t, id, "initiator"))).toBe(false);
    await tx((t) => seedEnded(t, s));
    const endSeq = (await readErrand(db, id))!.endSeq!;
    await say(s, s.y, 3);
    expect(await tx((t) => oweFinal(t, id, "initiator"))).toBe(true);
    expect(await tx((t) => oweFinal(t, id, "initiator"))).toBe(false);
    expect(await tx((t) => oweFinal(t, id, "target"))).toBe(true);
    expect((await oweds(db, id)).map((o) => [o.side, o.kind, o.uptoSeq, o.revision])).toEqual([
      ["initiator", "final", endSeq, 0],
      ["target", "final", endSeq, 0],
    ]);
    // The obligation's own revision is the run's, whatever the errand's says now. (R1S: the table never lets an obligation's revision
    // change, so it is the errand's that moves here; and its ticket never takes its row.)
    await db.query("update errands set revision = 2 where id = $1", [id]);
    const queued = await tx((t) => takeOwed(t, { agentId: s.x, conversationId: s.s! }, ONE_TURN));
    expect(queued?.errand.step).toBe("final");
    const run = (await db.query("select errand_step, errand_report, errand_revision, covers_seq::int as covers from agent_runs where id = $1", [queued!.run.id])).rows[0];
    expect(run).toEqual({ errand_step: "report", errand_report: "final", errand_revision: 0, covers: endSeq });
    expect(await owedKinds(id)).toEqual(["initiator:final", "target:final"]);
    // That side's final written: owed no more.
    const other = await seedErrand(app, { a, b, state: "done", nextSide: null });
    await db.query("update errands set end_seq = 0 where id = $1", [other.errand.id]);
    await tx((t) => addReport(t, { errandId: other.errand.id, side: "initiator", kind: "final", text: "谈好了" }));
    expect(await tx((t) => oweFinal(t, other.errand.id, "initiator"))).toBe(false);
  });

  test("milestone 1's `owe` is unchanged: no final on an ended errand", async () => {
    const s = await seedErrand(app, { a, b, state: "ended", opened: true });
    await tx((t) => owe(t, s.errand.id, "initiator", "final"));
    expect(await owedKinds(s.errand.id)).toEqual([]);
  });
});

describe("fix round 1, finding 4: a refused final is kept, never run by the sweep, and queued only by its owner's press", () => {
  test("refused while its ticket ran: recorded on the obligation, which the ticket never took; skipped by takeOwed; kept through the press and a second refusal; discharged when its told line is stored (R2S), never deleted", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await say(s, s.x, 2);
    await tx((t) => seedDone(t, id));
    const endSeq = (await readErrand(db, id))!.endSeq!;
    await tx((t) => oweFinal(t, id, "target"));
    // R2 fix round 2, F2: lifted, no ticket is ever queued for the target's final (Y's reports are R5's) — takeOwed leaves it owed.
    expect(await tx((t) => takeOwed(t, { agentId: s.y, conversationId: s.s! }, ONE_TURN))).toBeNull();
    // A ticket of Y's final as R5 will queue it (its run row, at the obligation's endpoint and revision): an attempt at the obligation,
    // whose row stands until its report or a told refusal.
    const taken = { run: { id: await reportRun(s, "target", "final", { covers: endSeq, status: "running" }) } };
    expect(await owedKinds(id)).toEqual(["target:final"]);
    // Its admission refused (R1/R5's call, in the begin's transaction): refused on the obligation, with the run's endpoint and revision.
    expect(await tx(async (t) => refuseOwed(t, taken!.run.id, await told(s, "target", "no_summary_b")))).toBe(true);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [taken!.run.id]);
    expect(await oweds(db, id)).toMatchObject([{ side: "target", kind: "final", uptoSeq: endSeq, revision: 0, tries: 1 }]);
    // Not the sweep's: no automatic run, no marker.
    expect(await tx((t) => takeOwed(t, { agentId: s.y, conversationId: s.s! }))).toBeNull();
    expect((await readErrand(db, id))!.targetOwed).toBeNull();
    // B presses: B's own run; the obligation stays (refused) until the final is written.
    const press = await tx((t) => queueSummary(t, id, "target"));
    expect(press).not.toBeNull();
    expect(await oweds(db, id)).toMatchObject([{ kind: "final", tries: 1 }]);
    expect(await tx(async (t) => refuseOwed(t, press!.run.id, await told(s, "target", "no_summary_b")))).toBe(true);
    expect(await oweds(db, id)).toMatchObject([{ kind: "final", tries: 2 }]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [press!.run.id]);
    const again = await tx((t) => queueSummary(t, id, "target"));
    expect(again).not.toBeNull();
    // R2S (D1, D2): a refused final is never deleted — it is discharged in the transaction that STORES its told line in B's own chat (the
    // outbox: the one line the first refusal wrote; the second counted a try on it). The press still reads it, discharged.
    expect((await db.query("select 1 from errand_obligations where errand_id = $1 and refusal_line_id is not null", [id])).rowCount).toBe(0);
    await deliverPending({ db, log: app.log });
    expect(await oweds(db, id)).toEqual([]);
    const discharged = await db.query<{ tries: number; told: boolean }>(
      "select tries, refusal_line_id = line_id as told from errand_obligations where errand_id = $1 and side = 'target' and kind = 'final'",
      [id],
    );
    expect(discharged.rows).toEqual([{ tries: 2, told: true }]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [again!.run.id]);
    expect(await tx((t) => queueSummary(t, id, "target"))).not.toBeNull();
    // The final written: nothing owed, and the discharged obligation kept (never deleted).
    await tx((t) => addReport(t, { errandId: id, side: "target", kind: "final", text: "谈好了" }));
    expect(await oweds(db, id)).toEqual([]);
    expect((await db.query("select 1 from errand_obligations where errand_id = $1 and refusal_line_id is not null", [id])).rowCount).toBe(1);
    // A run that is no report, or none at all: nothing.
    expect(await tx(async (t) => refuseOwed(t, "00000000-0000-4000-8000-000000000000", await told(s, "target", "no_summary_b")))).toBe(false);
  });

  test("a refused final while the side also owes a late: takeOwed queues the late, never the refused final", async () => {
    const s = await seedErrand(app, { a, b, state: "done", nextSide: null });
    const id = s.errand.id;
    await db.query("update errands set end_seq = 0 where id = $1", [id]);
    const run = await reportRun(s, "initiator", "final", { status: "cancelled" });
    expect(await tx(async (t) => refuseOwed(t, run, await told(s, "initiator")))).toBe(true);
    await tx((t) => owe(t, id, "initiator", "late", { keep: true }));
    expect((await readErrand(db, id))!.initiatorOwed).toBe("late");
    expect((await tx((t) => takeOwed(t, { agentId: s.x, conversationId: s.s! }, { turnsPerSide: 1 })))?.errand.step).toBe("late");
    expect(await owedKinds(id)).toEqual(["initiator:final", "initiator:late"]);
  });
});

describe("fix round 1, finding 5 (not real): an ending's endpoint is a consistent cut of S without S's row", () => {
  test("a message in flight in S while an errand ends (its seq taken, not committed) lands after the endpoint, never at or below it", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const before = await say(s, s.x, 2);
    let said!: () => void;
    const inFlight = new Promise<void>((r) => (said = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let seq = 0;
    const speaker = tx(async (t) => {
      seq = (await insertMessage(t, s.s!, s.y, "text", { text: "同时说的" }, null)).seq;
      said();
      await gate;
    });
    await inFlight;
    // The ending neither waits for S's row nor sees the uncommitted message.
    await tx((t) => endErrand(t, s.errand.id, "expired"));
    release();
    await speaker;
    expect((await readErrand(db, s.errand.id))!.endSeq).toBe(before);
    expect(seq).toBe(before + 1);
  });
});

describe("fix round 1, finding 6: an extension passes and posts only on its open errand at the next revision", () => {
  test("passExtension: refused on an ended errand, at a revision that is not the next, or beside another revision's obligation; true only with its obligation", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await tx((t) => addExtension(t, { errandId: id, revision: 2, callSeqs: [1], reportId: null }));
    expect(await tx((t) => passExtension(t, id, 2))).toBe(false);
    expect((await readExtension(db, id, 2))!.state).toBe("staged");
    await tx((t) => addExtension(t, { errandId: id, revision: 1, callSeqs: [1], reportId: null }));
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'extension', 5)", [id]);
    expect(await tx((t) => passExtension(t, id, 1))).toBe(false);
    expect((await readExtension(db, id, 1))!.state).toBe("staged");
    await db.query("delete from errand_owed where errand_id = $1", [id]);
    await tx((t) => endErrand(t, id, "expired"));
    expect(await tx((t) => passExtension(t, id, 1))).toBe(false);
    expect((await readExtension(db, id, 1))!.state).toBe("staged");
    expect(await owedKinds(id)).toEqual(["initiator:final", "target:final"]);
  });

  test("postExtension: a passed extension of an errand ended since is not posted (the revision, the count and the row as they were)", async () => {
    const s = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const id = s.errand.id;
    await tx((t) => addExtension(t, { errandId: id, revision: 1, callSeqs: [1], reportId: null }));
    expect(await tx((t) => passExtension(t, id, 1))).toBe(true);
    await tx((t) => endErrand(t, id, "expired"));
    expect(await tx((t) => postExtension(t, id, 1))).toBe(false);
    expect(await readErrand(db, id)).toMatchObject({ revision: 0, extensions: 0, initiatorFuse: 0 });
    expect((await readExtension(db, id, 1))!.state).toBe("passed");
  });
});
