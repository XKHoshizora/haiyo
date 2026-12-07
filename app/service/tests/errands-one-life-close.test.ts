import { describe, expect, test } from "vitest";
import { BUILT, lockForPost } from "../src/errands/basis.ts";
import { endDeferred } from "../src/errands/deferred.ts";
import { closePerson, haltPerson, personOpen, type How } from "../src/errands/person-close.ts";
import { endErrand, isHalted, lockErrand, owe, personCloseSql, readErrand, settleErrand } from "../src/errands/store.ts";
import { oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life, R-close and R-open (docs/design/2026-12-08-person-card-one-life.md §1, §10 task 2): `closePerson` is THE one
 * real close (an unposted supplement removed and told, `endErrand` with the named delete — never a fixed report obligation — A's line by the
 * table or none, the fuse mark, one final iff the person said something no report covers, the marks gone); `haltPerson` hands a close to
 * `endDeferred`, which takes S → X → errand and calls `closePerson`; `personOpen` is the one admission; `settleErrand` throws for a person,
 * `owe` refuses a final or a late on an open person card. B1 (an ending meeting a fixed report obligation), H5 (a close after unreported
 * words: one final from after the last written report) and the race assertions, each on a hand-made card in its state. Synthetic data.
 */
const h = oneLife({ tag: "olc" });
const { w } = h;
const db = w.db;

/** `closePerson` under the post's locks (pairs → S → X → the errand), as a caller holding S's row does. */
const closeNow = (id: string, how: How) =>
  db.tx(async (t) => {
    const head = (await readErrand(t, id))!;
    await lockForPost(t, head);
    const e = (await lockErrand(t, id))!;
    return closePerson(t, e, how, { built: BUILT });
  });
const finalsOf = async (id: string) => (await h.owedOf(id)).filter((o) => o.kind === "final");
const endSeq = async (id: string) => (await h.errandRow(id)).end_seq as number;
/** An interim written by X for A, covering S up to `upto` (its delivery pending unless `delivered`). */
async function interimWritten(id: string, upto: number): Promise<void> {
  const r = await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'interim', 'i', $2) returning id", [id, upto]);
  await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, report_id) values ($1, $2, $3, 'report', 'initiator', 1, $4)", [id, w.a.id, w.x.id, r.rows[0]!.id]);
}
const lastSeq = async (s: string) => (await db.query<{ n: number }>("select max(seq)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n;
/** A supplement of A's at revision 1 in `state` (held when `held`), as the ask, the notes pass and the acceptance leave it. */
async function supplement(id: string, state: "staged" | "passed" | "held"): Promise<void> {
  const seq = await h.ownSay(w.a.id, "跟小周说带上三脚架", `olc-sup-${id}`);
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [w.x.own, w.x.id, w.a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, $2, array[$2::bigint], $3, 'extended', $4, 1, $5)",
    [w.x.own, seq, askRun, id, w.zhou.id],
  );
  await db.query("insert into errand_extensions (errand_id, revision, call_seqs, state) values ($1, 1, array[$2::bigint], $3)", [id, seq, state === "staged" ? "staged" : "passed"]);
  if (state !== "staged") await db.query("insert into errand_obligations (errand_id, side, kind, revision) values ($1, 'initiator', 'extension', 1)", [id]);
  if (state === "held") await db.query("update errand_extensions set held_text = 't', held_run = gen_random_uuid(), hold_until = now() + interval '10 seconds' where errand_id = $1", [id]);
}

const A_ENDS = (): How => ({ reason: "cancelled", by: w.a.id });

describe("B1: no ending deletes a fixed report obligation", () => {
  test("endErrand on an open person card holding a fixed late (a legacy row): no throw; the fixed row stays owed, every unfixed one is gone", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    await db.query("insert into errand_obligations (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'late', 0, $2)", [id, await lastSeq(s)]);
    await db.query("insert into errand_obligations (errand_id, side, kind, revision) values ($1, 'initiator', 'interim', 0)", [id]);
    await db.tx((t) => endErrand(t, id, "cancelled", { by: w.a.id }));
    expect((await h.errandRow(id)).state).toBe("ended");
    // (The hand review, A1: `endErrand` on an open person card IS the one close — P's unreported word owes the final beside the legacy row.)
    expect((await h.owedOf(id)).map((o) => o.kind).sort()).toEqual(["final", "late"]);
  });

  test("the hand review, A1 — a path that calls endErrand itself (a lost run, the points, a switch at a report's post) still closes through the ONE close", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    await supplement(id, "held");
    await db.query("insert into errand_marks (key) values ($1)", [`errand-halted:${id}|unavailable|lost|initiator`]);
    await db.tx(async (t) => {
      await lockForPost(t, (await readErrand(t, id))!);
      return endErrand(t, id, "unavailable", { cause: "lost", side: "initiator", built: BUILT });
    });
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "lost" });
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
    expect((await h.linesOf(id)).sort()).toEqual(["supplement_unsent", "unavailable_self"]);
    expect(await finalsOf(id)).toEqual([{ side: "initiator", kind: "final", upto: await endSeq(id) }]);
    expect(await db.tx((t) => isHalted(t, id))).toBe(false);
  });

  test("A's 结束 on such a card through the route: 200, not 500 (the review's scenario b)", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    await db.query("insert into errand_obligations (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'late', 0, $2)", [id, await lastSeq(s)]);
    expect(await h.end(id)).toBe(200);
    expect((await h.errandRow(id)).state).toBe("ended");
  });
});

describe("R-close: closePerson, row by row of §1's table", () => {
  const cases: Array<[string, () => How, boolean, Record<string, unknown>, string | null]> = [
    ["A's 结束", A_ENDS, false, { end_reason: "cancelled", end_cause: null, fuse: null }, "ended_self"],
    ["P's 不回答, never replied", () => ({ reason: "declined", by: w.zhou.id, cause: "declined", side: "target" }), false, { end_reason: "declined", end_cause: "declined", end_side: "target" }, "declined_by_person"],
    ["P's 不回答, had replied", () => ({ reason: "declined", by: w.zhou.id, cause: "declined", side: "target", line: "ended_other" }), true, { end_reason: "declined", end_cause: "declined" }, "ended_other"],
    ["unreachable", () => ({ reason: "unavailable", cause: "unreachable", side: "target" }), true, { end_reason: "unavailable", end_cause: "unreachable", end_side: "target" }, "unreachable"],
    ["X paused", () => ({ reason: "unavailable", cause: "paused", side: "initiator" }), false, { end_cause: "paused", end_side: "initiator" }, "unavailable_self"],
    ["X deleted", () => ({ reason: "unavailable", cause: "deleted", side: "initiator" }), false, { end_cause: "deleted", end_side: "initiator" }, "unavailable_self"],
    ["X disabled", () => ({ reason: "declined", side: "initiator" }), false, { end_reason: "declined", end_side: "initiator" }, "unavailable_self"],
    ["a lost step", () => ({ reason: "unavailable", cause: "lost", side: "initiator" }), true, { end_cause: "lost" }, "unavailable_self"],
    ["a switch", () => ({ reason: "unavailable", cause: "switch" }), false, { end_cause: "switch" }, "unavailable_self"],
    ["a guard hit", () => ({ reason: "private" }), true, { end_reason: "private" }, "private"],
    ["the judge spent", () => ({ reason: "unavailable", cause: "judge", line: "privacy_spent" }), true, { end_cause: "judge" }, "privacy_spent"],
    ["the deadline, P never replied", () => ({ reason: "expired", cause: "no_reply", side: "target" }), false, { end_reason: "expired", end_cause: "no_reply" }, "no_reply"],
    ["the deadline, P replied", () => ({ reason: "expired", line: null }), true, { end_reason: "expired", end_cause: null }, null],
    ["the turns' fuse", () => ({ reason: "expired", fuse: "turns", line: "fuse_turns" }), true, { end_reason: "expired", fuse: "turns" }, "fuse_turns"],
  ];
  test.each(cases)("%s: ended as the table says, A's line (or none), its wire close; a final iff P said something", async (_name, how, replied, row, line) => {
    const { id, s } = await h.openCard();
    if (replied) await h.reply(id, s, "周六可以，几点？");
    const out = await closeNow(id, how());
    expect(out).not.toBeNull();
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", ...row });
    expect(await h.linesOf(id)).toEqual(line === null ? [] : [line]);
    expect((await finalsOf(id)).length).toBe(replied ? 1 : 0);
    const close = (await db.query<{ c: string | null }>(`select ${personCloseSql("e")} as c from errands e where e.id = $1`, [id])).rows[0]!.c;
    expect(close).toBe(line === null ? "answered" : line);
  });

  test("personCloseSql: null while open; a legacy done card reads answered", async () => {
    const { id } = await h.openCard();
    const read = async () => (await db.query<{ c: string | null }>(`select ${personCloseSql("e")} as c from errands e where e.id = $1`, [id])).rows[0]!.c;
    expect(await read()).toBeNull();
    await db.query("update errands set state = 'done', end_seq = 1 where id = $1", [id]);
    expect(await read()).toBe("answered");
  });

  test("the halt mark and the accepted marks are gone; the card's version raised; a second close changes nothing (null)", async () => {
    const { id } = await h.openCard();
    await db.query("insert into errand_marks (key) values ($1), ($2)", [`errand-halted:${id}|unavailable|switch|`, `errand-accepted:${id}:x`]);
    const v0 = (await db.query<{ v: string }>("select version::text as v from errands where id = $1", [id])).rows[0]!.v;
    expect(await closeNow(id, A_ENDS())).not.toBeNull();
    const left = (await db.query<{ key: string }>("select key from errand_marks where key like $1", [`%${id}%`])).rows.map((r) => r.key.split(id)[0]);
    // (What remains is the card's own publishing — its push and its stale mark, deliver.ts `bumpCard` — never the halt or an acceptance.)
    expect(left.filter((k) => k !== "errand-card-push:" && k !== "errand-cards-stale:")).toEqual([]);
    expect(BigInt((await db.query<{ v: string }>("select version::text as v from errands where id = $1", [id])).rows[0]!.v)).toBeGreaterThan(BigInt(v0));
    expect(await closeNow(id, A_ENDS())).toBeNull();
    expect(await h.linesOf(id)).toEqual(["ended_self"]);
  });
});

describe("H5 and the race assertions: the finals a close owes, on a hand-made card in each state", () => {
  test("a fresh card (no word of P's): zero finals, nothing queued", async () => {
    const { id } = await h.openCard();
    const out = await closeNow(id, A_ENDS());
    expect(out!.queued).toBeNull();
    expect(await finalsOf(id)).toEqual([]);
    expect(await h.queuedOf(id)).toEqual([]);
  });

  test("unreported words (H5): exactly one final, fixed at the frozen endpoint, queued; X's queued step cancelled, never posted", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    expect(await h.queuedOf(id)).toEqual([expect.objectContaining({ step: "step" })]);
    const out = await closeNow(id, A_ENDS());
    expect(await finalsOf(id)).toEqual([{ side: "initiator", kind: "final", upto: await endSeq(id) }]);
    expect(out!.queued).not.toBeNull();
    expect((await h.runsOf(id)).map((r) => [r.step, r.report, r.status])).toEqual([
      ["step", null, "cancelled"],
      ["report", "final", "queued"],
    ]);
  });

  test("a running step at the close: interrupted (its post is refused), the final owed and left for its end", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await db.query("update agent_runs set status = 'running', started_at = now() where errand_id = $1 and status = 'queued'", [id]);
    const out = await closeNow(id, A_ENDS());
    expect(out!.queued).toBeNull();
    expect((await db.query("select interrupted from agent_runs where errand_id = $1 and errand_step = 'step'", [id])).rows).toEqual([{ interrupted: "errand_ended" }]);
    expect((await finalsOf(id)).length).toBe(1);
  });

  test("everything P said is in a written interim: no final", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await interimWritten(id, await lastSeq(s));
    await closeNow(id, A_ENDS());
    expect(await finalsOf(id)).toEqual([]);
  });

  test("(i) the interim owed, not yet run: the interim obligation goes, one final in its place", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [id]);
    await db.query("insert into errand_obligations (errand_id, side, kind, revision) values ($1, 'initiator', 'interim', 0)", [id]);
    await closeNow(id, A_ENDS());
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["final"]);
  });

  test("(ii) the interim running: interrupted, nothing of it written; one final owed in its place", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await db.query("update agent_runs set errand_step = 'report', errand_report = 'interim', status = 'running', started_at = now() where errand_id = $1 and status = 'queued'", [id]);
    await closeNow(id, A_ENDS());
    expect((await db.query("select interrupted from agent_runs where errand_id = $1", [id])).rows).toEqual([{ interrupted: "errand_ended" }]);
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["final"]);
    expect(await h.reportsOf(id)).toEqual([]);
  });

  test("(iii) the interim written, not yet delivered: it survives; a final only for P's newer words", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await interimWritten(id, await lastSeq(s));
    const quiet = await closeNow(id, A_ENDS());
    expect(quiet).not.toBeNull();
    expect(await h.reportsOf(id)).toEqual([{ kind: "interim", upto: await lastSeq(s) }]);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'report'", [id])).rowCount).toBe(1);
    expect(await finalsOf(id)).toEqual([]);

    const two = await h.openCard();
    await h.reply(two.id, two.s, "周六可以");
    await interimWritten(two.id, await lastSeq(two.s));
    await h.reply(two.id, two.s, "我还想带上小李");
    await closeNow(two.id, A_ENDS());
    expect(await h.reportsOf(two.id)).toEqual([{ kind: "interim", upto: (await lastSeq(two.s)) - 1 }]);
    expect((await finalsOf(two.id)).length).toBe(1);
  });

  test.each(["staged", "passed", "held"] as const)("a supplement %s at the close: removed, exactly one supplement_unsent line beside the ending's", async (state) => {
    const { id } = await h.openCard();
    await supplement(id, state);
    await closeNow(id, A_ENDS());
    expect((await h.linesOf(id)).sort()).toEqual(["ended_self", "supplement_unsent"]);
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
    expect((await db.query("select revision from errand_instructions where errand_id = $1 and outcome = 'extended'", [id])).rows).toEqual([{ revision: null }]);
    expect(await h.owedOf(id)).toEqual([]);
  });

  test("a supplement already posted (its post committed first): no supplement_unsent line", async () => {
    const { id } = await h.openCard();
    await supplement(id, "passed");
    await db.query("update errand_extensions set state = 'posted' where errand_id = $1", [id]);
    await db.query("delete from errand_obligations where errand_id = $1", [id]);
    await db.query("update errands set revision = 1 where id = $1", [id]);
    await closeNow(id, A_ENDS());
    expect(await h.linesOf(id)).toEqual(["ended_self"]);
  });
});

describe("the halt: haltPerson, then endDeferred closes through closePerson", () => {
  test("haltPerson marks the card and halts its runs, changing nothing else; endDeferred closes it under S → X → errand with the mark's ending, its final and its supplement told", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await supplement(id, "passed");
    await db.tx(async (t) => {
      await lockErrand(t, id);
      await haltPerson(t, id, { reason: "unavailable", cause: "unreachable", side: "target" });
    });
    expect((await h.errandRow(id)).state).toBe("open");
    expect(await isHalted(db, id)).toBe(true);
    expect((await h.runsOf(id)).map((r) => r.status)).toEqual(["cancelled"]);
    await db.tx(async (t) => expect(await personOpen(t, (await lockErrand(t, id))!, Date.now(), { config: w.app.deps.config })).toEqual({ closed: true }));
    await endDeferred({ db, built: BUILT }, id);
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "unreachable", end_side: "target" });
    expect((await h.linesOf(id)).sort()).toEqual(["supplement_unsent", "unreachable"]);
    expect((await finalsOf(id)).length).toBe(1);
    expect(await isHalted(db, id)).toBe(false);
  });

  test("a drafting card halted: ended at once by plain endErrand (no S yet)", async () => {
    const { rows } = await db.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind)
       values ($1, $2, $3, $3, $4, true, 'drafting', 'person') returning id`,
      [w.a.id, w.x.id, w.zhou.id, w.x.own],
    );
    await db.tx((t) => haltPerson(t, rows[0]!.id, { reason: "unavailable", cause: "unreachable", side: "target" }));
    expect((await h.errandRow(rows[0]!.id)).state).toBe("ended");
  });
});

describe("the sweep's ending of a person card goes through closePerson", () => {
  test("errands switched off: the open card is closed (switch), its supplement told, its final owed when P said something", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以，几点？");
    await supplement(id, "staged");
    const config = w.app.deps.config;
    await h.sweepNow({ ...config, errands: { ...config.errands, crossOwner: false } });
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_cause: "switch" });
    expect((await h.linesOf(id)).sort()).toEqual(["supplement_unsent", "unavailable_self"]);
    expect((await finalsOf(id)).length).toBe(1);
  });
});

describe("R-open and the loud guards", () => {
  test("personOpen: ok on an open card; closed on an ended or halted one; close with the reason on a past deadline, a paused X, a lost way, a switch", async () => {
    const { id } = await h.openCard();
    const ask = (now = Date.now(), config = w.app.deps.config) => db.tx(async (t) => personOpen(t, (await lockErrand(t, id))!, now, { config }));
    expect(await ask()).toBe("ok");
    expect(await ask(Date.now() + h.lifetimeMs() + 60_000)).toEqual({ close: { reason: "expired", cause: "no_reply", side: "target" } });
    const errands = { ...w.app.deps.config.errands, crossOwner: false };
    expect(await ask(Date.now(), { ...w.app.deps.config, errands })).toEqual({ close: { reason: "unavailable", cause: "switch" } });
    await db.query("update agents set paused = true where principal_id = $1", [w.x.id]);
    expect(await ask()).toEqual({ close: { reason: "unavailable", cause: "paused", side: "initiator" } });
    await db.query("update agents set paused = false where principal_id = $1", [w.x.id]);
    await db.query("delete from friendships where (a_id = $1 and b_id = $2) or (a_id = $2 and b_id = $1)", [w.a.id, w.zhou.id]);
    expect(await ask()).toEqual({ close: { reason: "unavailable", cause: "unreachable", side: "target" } });
    await db.query("insert into errand_marks (key) values ($1)", [`errand-halted:${id}|unavailable|unreachable|target`]);
    expect(await ask()).toEqual({ closed: true });
    await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [id]);
    expect(await ask()).toEqual({ closed: true });
  });

  test("settleErrand throws for a person card; owe refuses a final or a late on an open person card (an Agent's paths: their suites)", async () => {
    const { id } = await h.openCard();
    await expect(db.tx((t) => settleErrand(t, id, 72, { built: BUILT }))).rejects.toThrow(/person/);
    await expect(db.tx((t) => owe(t, id, "initiator", "final", { keep: true }))).rejects.toThrow(/person/);
    await expect(db.tx((t) => owe(t, id, "initiator", "late", { keep: true }))).rejects.toThrow(/person/);
    await db.tx((t) => owe(t, id, "initiator", "interim", { keep: true }));
    expect((await h.owedOf(id)).map((o) => o.kind)).toEqual(["interim"]);
  });
});
