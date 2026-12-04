import { describe, expect, test } from "vitest";
import { postAsAgent, routeBeforePost, type ErrandRefused, type PostedReply, type RoutedPost, type StepPost } from "../src/agents/conversation.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Tx } from "../src/db.ts";
import { basisHash, type Built, type QueueClamp } from "../src/errands/basis.ts";
import { guardState } from "../src/errands/guard.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../src/errands/seams.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { addDelivery, oweds, queueTurn, readErrand } from "../src/errands/store.ts";
import type { RouteOutcome } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, R3 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R3; D2, D3, D4): routing at the post — the
 * route asked before the post's transaction (`routeBeforePost`, through the `RouteChecks` seam: a double here until S1 lands); its outcome,
 * `unsure_run`, the writer's consultations and `consulting` written in the claim (the fuse counted there already); then, in the post's
 * transaction, the first that applies of: the fuse (D3) → consultations (2 a side) → the grace (`routeGrace` + 2 unsure posts) → a
 * confident `done` / `circles` (settled) → otherwise the other side's turn queued, and the writer's owner consulted (Y: B's `asks_you` at
 * the message's S seq, through the port's hand; X: an interim report owed). The fuse and the 72 hours are checked at the post too (a turn
 * is never posted past either: the thread settles `fuse_turns` / `fuse_hours`, X's final owed). Every finished thread hands its counts
 * back (`errand_thread_turns {outcome, x, y}`, numbers only). Every rule runs only with the clamp lifted; clamped, milestone 1 is unchanged.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED: Built = { steps: true, extensions: true };
const CLAMPED: Built = { steps: false, extensions: false };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };

const config = (over: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...over },
});

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

type Thread = SeededErrand & { s: string; a: Actor; b: Actor; run: string };

/**
 * A cross-owner open thread of A's X with B's Y, X's opening said, Y next at turn `turn` (X at `turn`, Y at `turn` − 1), with `set`
 * written on the errand (counters); Y's answer queued (lifted, or `queueBuilt`) and admitted by hand (running, the thread position read).
 */
async function answering(tag: string, o: { turn?: number; set?: Record<string, number | string | null>; queue?: QueueClamp } = {}): Promise<Thread> {
  const a = await signUp(app, `r3a_${tag}`);
  const b = await signUp(app, `r3b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  const turn = o.turn ?? 1;
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  const sets = Object.entries({
    initiator_turns: turn,
    target_turns: turn - 1,
    initiator_fuse: turn,
    target_fuse: turn - 1,
    thread_seq: 2 * turn - 1,
    next_side: "target",
    ...o.set,
  });
  await db.query(`update errands set ${sets.map(([k], i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [e.errand.id, ...sets.map(([, v]) => v)]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", o.queue ?? LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  await db.query("update agent_runs r set status = 'running', started_at = now(), errand_thread_seq = e.thread_seq from errands e where r.id = $1 and e.id = r.errand_id", [q.run.id]);
  return { ...e, s, a, b, run: q.run.id };
}

const REPLY = { text: "周六可以，几点合适？", reasoning: "", stopped: false, truncated: false };
type Posted = PostedReply | null | ErrandRefused | { refused: "access_ended" };

/** The port's hand for B's `asks_you` (S2's `addAsksYou` once it lands): B's line at the message's S seq. */
const asksYou = async (t: Tx, errandId: string, seq: number) => {
  const e = (await readErrand(t, errandId))!;
  await addDelivery(t, { errandId, ownerId: e.targetOwnerId, agentId: e.targetId, kind: "line", code: "asks_you", n: seq });
};
const routed = (outcome: RouteOutcome, o: { consults?: boolean; consulted?: boolean } = {}): RoutedPost => ({
  route: { outcome, consults: o.consults === true },
  ...(o.consulted ? { consulted: true } : {}),
  asksYou,
});

/** Y's answer posted as the port posts it, the route handed in. */
const post = (th: Thread, r: RoutedPost | undefined, o: { built?: Built; config?: Config } = {}): Promise<Posted> =>
  db.tx((t) => postAsAgent(t, th.y, th.s, th.run, REPLY, "k7f2ab", o.config ?? config(), "reply", th.errand.id, o.built ?? LIFTED, undefined, r));

const errandOf = async (id: string) => (await readErrand(db, id))!;
const runsOf = async (errandId: string) =>
  (
    await db.query<{ step: string; report: string | null; turn: number | null; status: string; covers: string }>(
      "select errand_step as step, errand_report as report, errand_turn as turn, status, covers_seq::text as covers from agent_runs where errand_id = $1 order by created_at, id",
      [errandId],
    )
  ).rows;
const queuedOf = async (errandId: string) => (await runsOf(errandId)).filter((r) => r.status === "queued").map((r) => [r.step, r.report ?? r.turn]);
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string; n: string }>("select owner_id, code, n::text as n from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows;
/** What `who` posted in S (its text messages; not the system's introduction S opens with). */
const textsOf = async (s: string, who: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [s, who])).rows.map((r) => r.text);
const lastSeq = async (s: string) => Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1", [s])).rows[0]!.s);
const counters = (e: Awaited<ReturnType<typeof errandOf>>) => ({
  unsure: e.unsureRun,
  consults: [e.initiatorConsults, e.targetConsults],
  consulting: e.consulting,
  fuse: [e.initiatorFuse, e.targetFuse],
});
const turnOf = (p: Posted) => (p !== null && "errand" in p ? p.errand : undefined);

describe("R3 (D2): the route's outcome and counters in the claim; continuation (lifted)", () => {
  test("a confident `reply`: unsure_run reset, the post counted on Y's turns and fuse in the claim, X's next step queued; the thread goes on", async () => {
    const th = await answering("reply", { set: { unsure_run: 2 } });
    const p = await post(th, routed("reply"));
    expect(await textsOf(th.s, th.y)).toEqual([REPLY.text]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.targetTurns, e.nextSide, e.provisional, e.fuse]).toEqual(["open", 1, "initiator", false, null]);
    expect(counters(e)).toEqual({ unsure: 0, consults: [0, 0], consulting: null, fuse: [1, 1] });
    expect(await queuedOf(th.errand.id)).toEqual([["step", 2]]);
    expect(turnOf(p)?.queued?.errand.step).toBe("step");
    expect(turnOf(p)?.thread).toBeUndefined();
  });

  test("unsure → bounded continuation: unsure_run + 1 and the other side's turn; the post that brings it to routeGrace + 2 is the last — settled provisionally, X's final owed", async () => {
    const third = await answering("uns3", { set: { unsure_run: 2 } });
    await post(third, routed("unsure_low"));
    expect([(await errandOf(third.errand.id)).state, (await errandOf(third.errand.id)).unsureRun]).toEqual(["open", 3]);
    expect(await queuedOf(third.errand.id)).toEqual([["step", 2]]);

    const fourth = await answering("uns4", { turn: 2, set: { unsure_run: 3 } });
    const p = await post(fourth, routed("unsure_failed"));
    expect(await textsOf(fourth.s, fourth.y)).toEqual([REPLY.text]);
    const e = await errandOf(fourth.errand.id);
    expect([e.state, e.provisional, e.fuse, e.unsureRun, e.endSeq]).toEqual(["done", true, null, 4, await lastSeq(fourth.s)]);
    expect(await queuedOf(fourth.errand.id)).toEqual([["report", "final"]]);
    // (Fix round 1, finding 4: both finals owed at the frozen endpoint — Y's never run before R5, but recorded in the settling's commit.)
    expect((await oweds(db, fourth.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([
      ["initiator", "final", e.endSeq],
      ["target", "final", e.endSeq],
    ]);
    expect(turnOf(p)?.thread).toEqual({ outcome: "provisional", x: 2, y: 2 });
  });

  test("the grace is `routeGrace` + 2: with routeGrace 0 the second consecutive unsure post settles provisionally", async () => {
    const th = await answering("grace0", { set: { unsure_run: 1 } });
    await post(th, routed("unsure_spent"), { config: config({ routeGrace: 0 }) });
    expect([(await errandOf(th.errand.id)).state, (await errandOf(th.errand.id)).provisional]).toEqual(["done", true]);
  });

  test("`owner` (Y consults B): Y's consultations + 1 — once a message, whatever also says so (J2's `consults`, the tool) — `consulting` Y's side, B's `asks_you` at the message's S seq; X still gets its turn", async () => {
    const th = await answering("owner", { set: { unsure_run: 1 } });
    const p = await post(th, routed("owner", { consults: true, consulted: true }));
    const e = await errandOf(th.errand.id);
    expect(counters(e)).toEqual({ unsure: 0, consults: [0, 1], consulting: "target", fuse: [1, 1] });
    const seq = p !== null && "message" in p ? Number(p.message.seq) : NaN;
    expect(await linesOf(th.errand.id)).toEqual([{ owner_id: th.b.id, code: "asks_you", n: String(seq) }]);
    expect([e.state, e.nextSide]).toEqual(["open", "initiator"]);
    expect(await queuedOf(th.errand.id)).toEqual([["step", 2]]);
  });

  test("`consults` yes alone, or the tool alone, consults too and resets nothing: an unsure post that consults counts both", async () => {
    const tool = await answering("tool", { set: { unsure_run: 1 } });
    await post(tool, routed("unsure_low", { consulted: true }));
    expect(counters(await errandOf(tool.errand.id))).toEqual({ unsure: 2, consults: [0, 1], consulting: "target", fuse: [1, 1] });
    const j2 = await answering("j2", {});
    await post(j2, routed("reply", { consults: true }));
    expect(counters(await errandOf(j2.errand.id))).toEqual({ unsure: 0, consults: [0, 1], consulting: "target", fuse: [1, 1] });
    expect((await linesOf(j2.errand.id)).map((l) => l.code)).toEqual(["asks_you"]);
  });

  test("a side's SECOND unanswered consultation settles provisionally (no asks_you for a thread that stops); the other side's posts never answer it", async () => {
    const th = await answering("cons2", { set: { target_consults: 1, consulting: "target" } });
    const p = await post(th, routed("owner"));
    const e = await errandOf(th.errand.id);
    expect([e.state, e.provisional, e.fuse, e.targetConsults, e.consulting]).toEqual(["done", true, null, 2, null]);
    // (I3 step 4: the settling closes the thread — B's closing line, held until Y's final; both finals queued.)
    expect((await linesOf(th.errand.id)).map((l) => l.code).sort()).toEqual(["provisional", "provisional_b"]);
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    expect(turnOf(p)?.thread).toEqual({ outcome: "provisional", x: 1, y: 1 });
    // X's consultation outstanding; Y's confident reply that consults nobody leaves it as it is.
    const other = await answering("cons-x", { set: { initiator_consults: 1, consulting: "initiator" } });
    await post(other, routed("reply"));
    const o = await errandOf(other.errand.id);
    expect([o.state, o.initiatorConsults, o.consulting]).toEqual(["open", 1, "initiator"]);
  });

  test("a confident `done` or `circles` settles the thread (not provisionally): X's final owed at end_seq and queued, no step", async () => {
    for (const outcome of ["done", "circles"] as const) {
      const th = await answering(`set-${outcome}`, { set: { unsure_run: 2 } });
      const p = await post(th, routed(outcome));
      const e = await errandOf(th.errand.id);
      expect([e.state, e.provisional, e.fuse, e.unsureRun, e.endSeq]).toEqual(["done", false, null, 0, await lastSeq(th.s)]);
      expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
      expect(turnOf(p)?.thread).toEqual({ outcome: "done", x: 1, y: 1 });
    }
  });

  test("fix round 1, finding 4: every settling at the post owes BOTH finals at end_seq in its own commit (D2, D3: a crash right after it leaves Y's owed for the sweep); a same-owner thread owes one in all (X's, D12)", async () => {
    for (const [tag, set] of [["f4-done", {}], ["f4-fuse", { target_fuse: 19 }], ["f4-prov", { unsure_run: 3 }]] as const) {
      const th = await answering(tag, { set });
      await post(th, routed(tag === "f4-done" ? "done" : "unsure_low"));
      const e = await errandOf(th.errand.id);
      expect(e.state).toBe("done");
      expect((await oweds(db, th.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([
        ["initiator", "final", e.endSeq],
        ["target", "final", e.endSeq],
      ]);
    }
    // At the post's fuse (nothing posted) too.
    const at = await answering("f4-at");
    await db.query("update errands set initiator_fuse = 20 where id = $1", [at.errand.id]);
    await post(at, routed("reply"));
    expect((await oweds(db, at.errand.id)).map((o) => [o.side, o.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
    // The same owner: X's final alone.
    const a = await signUp(app, "r3a_f4same");
    const same = await seedErrand(app, { a, state: "open", nextSide: "target" });
    await say(same.s!, same.x, "你好。", `errand:${same.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1 where id = $1", [same.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, same.s!);
      return queueTurn(t, same.errand.id, "target", "answer", LIFT20);
    });
    if (q === "deferred") throw new Error("answer not queued");
    await db.query("update agent_runs r set status = 'running', started_at = now(), errand_thread_seq = e.thread_seq from errands e where r.id = $1 and e.id = r.errand_id", [q.run.id]);
    await post({ ...same, s: same.s!, a, b: a, run: q.run.id }, routed("done"));
    expect((await errandOf(same.errand.id)).state).toBe("done");
    expect((await oweds(db, same.errand.id)).map((o) => [o.side, o.kind])).toEqual([["initiator", "final"]]);
  });
});

describe("R3 (D2, D3): pre-emption and the far fuse at the post (lifted)", () => {
  test("the fuse before consultations: the post that brings Y's side to the fuse settles `turns` — not provisionally, though it is Y's second consultation", async () => {
    const th = await answering("fuse-first", { set: { target_fuse: 19, target_consults: 1 } });
    const p = await post(th, routed("owner"));
    expect(await textsOf(th.s, th.y)).toEqual([REPLY.text]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse, e.provisional, e.targetFuse]).toEqual(["done", "turns", false, 20]);
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    expect(turnOf(p)?.thread).toEqual({ outcome: "fuse_turns", x: 1, y: 1 });
  });

  test("the fuse with no route at all: a lifted post reaching it settles `turns` (the fuse is no routing outcome)", async () => {
    const th = await answering("fuse-bare", { set: { target_fuse: 19 } });
    await post(th, undefined);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "turns"]);
  });

  test("a side already at the fuse (its owner's words, an interim counted it): Y's turn is never posted — the run marked, the thread settled `turns`, X's final owed and queued", async () => {
    const th = await answering("fuse-at");
    await db.query("update errands set initiator_fuse = 20 where id = $1", [th.errand.id]);
    const p = await post(th, routed("reply"));
    expect(p).toMatchObject({ refused: "errand_ended", ended: { errandId: th.errand.id, thread: { outcome: "fuse_turns", x: 1, y: 0 } } });
    expect(await textsOf(th.s, th.y)).toEqual([]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse, e.targetTurns]).toEqual(["done", "turns", 0]);
    expect((await db.query("select interrupted from agent_runs where id = $1", [th.run])).rows[0]!.interrupted).toBe("errand_ended");
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
  });

  test("72 hours from opened_at at the post: nothing posted, the thread settled `hours` — never `expired` — X's final owed", async () => {
    const th = await answering("hours", {});
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [th.errand.id]);
    const p = await post(th, routed("reply"));
    expect(p).toMatchObject({ refused: "errand_ended", ended: { errandId: th.errand.id, thread: { outcome: "fuse_hours" } } });
    expect(await textsOf(th.s, th.y)).toEqual([]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse, e.endReason]).toEqual(["done", "hours", null]);
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
  });

  test("privacy before the fuse: X's step whose text the guard holds ends the thread `private`, though the fuse is reached too", async () => {
    const a = await signUp(app, "r3a_priv");
    const b = await signUp(app, "r3b_priv");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以。", "priv-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 19, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    await db.query("update errands set target_fuse = 20 where id = $1", [e.errand.id]);
    const basis = basisHash(await guardState(db, e.errand.id, 0));
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, errand_basis = $2 where id = $1", [q.run.id, basis]);
    const step: StepPost = { basis, revision: 0, text: "那周六中午？", verdict: "hit" };
    const p = await db.tx((t) =>
      postAsAgent(t, e.x, s, q.run.id, { text: "那周六中午？", reasoning: "", stopped: false, truncated: false }, "k7f2ab", config(), "reply", e.errand.id, LIFTED, step, routed("reply")),
    );
    expect(p).toMatchObject({ refused: "errand_ended" });
    const after = await errandOf(e.errand.id);
    expect([after.state, after.endReason, after.fuse]).toEqual(["ended", "private", null]);
  });
});

describe("R3: X consults A — an interim report owed (lifted)", () => {
  test("X's step routed `owner`: X's consultations + 1, `consulting` X's side, X's interim owed (taken at its run's end), Y's answer queued", async () => {
    const a = await signUp(app, "r3a_xc");
    const b = await signUp(app, "r3b_xc");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以，你主人几号有空？", "xc-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    const basis = basisHash(await guardState(db, e.errand.id, 0));
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, errand_basis = $2 where id = $1", [q.run.id, basis]);
    const step: StepPost = { basis, revision: 0, text: "我问问主人再回你。", verdict: "clean" };
    await db.tx((t) =>
      postAsAgent(t, e.x, s, q.run.id, { text: "我问问主人再回你。", reasoning: "", stopped: false, truncated: false }, "k7f2ab", config(), "reply", e.errand.id, LIFTED, step, routed("owner")),
    );
    const after = await errandOf(e.errand.id);
    expect(counters(after)).toEqual({ unsure: 0, consults: [1, 0], consulting: "initiator", fuse: [2, 1] });
    expect((await oweds(db, e.errand.id)).map((o) => [o.side, o.kind])).toEqual([["initiator", "interim"]]);
    expect(await queuedOf(e.errand.id)).toEqual([["answer", 2]]);
    expect(await linesOf(e.errand.id)).toEqual([]);
    // Fix round 1, finding 5: Y answers BEFORE X's consulting run has ended (its interim not taken yet). Y's post owes X's next step —
    // beside the interim, never in its place: A's interim is not lost.
    const answer = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and errand_step = 'answer' and status = 'queued'", [e.errand.id])).rows[0]!.id;
    await db.query("update agent_runs r set status = 'running', started_at = now(), errand_thread_seq = x.thread_seq from errands x where r.id = $1 and x.id = r.errand_id", [answer]);
    await db.tx((t) => postAsAgent(t, e.y, s, answer, REPLY, "k7f2ab", config(), "reply", e.errand.id, LIFTED, undefined, routed("reply")));
    expect((await errandOf(e.errand.id)).nextSide).toBe("initiator");
    expect((await oweds(db, e.errand.id)).map((o) => [o.side, o.kind]).sort()).toEqual([
      ["initiator", "interim"],
      ["initiator", "step"],
    ]);
  });
});

describe("R3: the route is asked before the post's transaction (routeBeforePost)", () => {
  /** A double of S1's `routeChecks`: its answer reads what it was handed (side, step, text), and whether the errand's row is free. */
  const checks: RouteChecks = async (errand, text) => {
    const free = (await db.tx((t) => t.query("select 1 from errands where id = $1 for update nowait", [errand.errandId]))).rowCount === 1;
    return { outcome: free && errand.side === "target" && errand.step === "answer" && text === REPLY.text ? "reply" : "unsure_low", consults: false };
  };

  test("lifted, a turn with text: the seam's route, asked outside any transaction (the errand's row free) with the run's errand and the text", async () => {
    const th = await answering("rb", {});
    expect(await routeBeforePost(db, checks, th.run, REPLY.text, LIFTED)).toEqual({ outcome: "reply", consults: false });
  });

  test("the seam failing (or not built) is `unsure_failed` — the post still goes (O2: nothing parks)", async () => {
    const th = await answering("rb-fail", {});
    const failing: RouteChecks = () => Promise.reject(new Error("errands: not built"));
    expect(await routeBeforePost(db, failing, th.run, REPLY.text, LIFTED)).toEqual({ outcome: "unsure_failed", consults: false });
  });

  test("nothing is asked clamped, without text, or for a run that is no turn", async () => {
    const th = await answering("rb-none", {});
    const never: RouteChecks = () => Promise.reject(new Error("asked"));
    expect(await routeBeforePost(db, never, th.run, REPLY.text, CLAMPED)).toBeUndefined();
    expect(await routeBeforePost(db, never, th.run, null, LIFTED)).toBeUndefined();
    await db.query("update agent_runs set errand_step = 'report', errand_report = 'interim', errand_turn = null where id = $1", [th.run]);
    expect(await routeBeforePost(db, never, th.run, REPLY.text, LIFTED)).toBeUndefined();
  });
});

describe("R3 fix round 1, findings 1 and 6: through the worker (FAIL until the port's written needs W1 and W2 land — port-impl.ts is not this row's)", () => {
  /** Y's answer left queued (as the app leaves it), a port with the seam's double, and a by-hand worker. */
  async function viaWorker(tag: string, checks: RouteChecks) {
    const th = await answering(tag, {});
    await db.query("update agent_runs set status = 'queued', started_at = null, errand_thread_seq = null where id = $1", [th.run]);
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[th.x, th.y]]);
    const { blobs, conversations, reads } = app.deps;
    const c = config();
    const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, routeChecks: checks };
    const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply(REPLY.text);
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
    return { th, gateway, worker };
  }

  // (R4, carried K1: the port routes the worker's post — this test passes since; errands-m2-r4 "K1" states the rest.)
  test("W1 (finding 1): Y's answer posted by the worker is routed — a confident `done` from the seam settles the thread", async () => {
    const { th, worker } = await viaWorker("w1", async () => ({ outcome: "done", consults: false }));
    expect(await worker.runOnce()).toBe(true);
    expect(await textsOf(th.s, th.y)).toEqual([REPLY.text]);
    expect((await errandOf(th.errand.id)).state).toBe("done");
  });

  // (R4, carried K4: the fuses at admission — this test passes since; errands-m2-r4 "K4" states the rest.)
  test("W2 (finding 6): a thread 73 hours from opened_at admits no turn — the model is never called", async () => {
    const { th, gateway, worker } = await viaWorker("w2", async () => ({ outcome: "reply", consults: false }));
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [th.errand.id]);
    await worker.runOnce();
    // (Today the model IS called — paid work — and only the post then settles the thread `hours`.)
    expect(gateway.calls).toHaveLength(0);
  });
});

describe("R3 clamped (milestone 1): a route handed in changes nothing", () => {
  /** The statements one post's transaction sends. */
  async function statementsOf(th: Thread, r: RoutedPost | undefined): Promise<string[]> {
    const sent: string[] = [];
    await db.tx((t) => {
      const proxy = new Proxy(t, {
        get(target, p) {
          if (p === "query") {
            return (q: string | { text: string }, values?: unknown[]) => {
              sent.push((typeof q === "string" ? q : q.text).replace(/\s+/g, " ").trim());
              return (target.query as (...a: unknown[]) => unknown)(q, values);
            };
          }
          const v = Reflect.get(target, p, target) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
      return postAsAgent(proxy as Tx, th.y, th.s, th.run, REPLY, "k7f2ab", config(), "reply", th.errand.id, CLAMPED, undefined, r);
    });
    return sent;
  }

  test("the same statements as without it, the same rows: settled at the cap of 1, no routing counter, no asks_you, X's final queued as milestone 1 queues it", async () => {
    const clamped: QueueClamp = { turnsPerSide: 1 };
    const plain = await answering("m1-plain", { set: { unsure_run: 1 }, queue: clamped });
    const routedOne = await answering("m1-routed", { set: { unsure_run: 1 }, queue: clamped });
    const a = await statementsOf(plain, undefined);
    const b = await statementsOf(routedOne, routed("owner", { consults: true, consulted: true }));
    expect(b).toEqual(a);
    for (const th of [plain, routedOne]) {
      const e = await errandOf(th.errand.id);
      expect([e.state, e.provisional, e.fuse]).toEqual(["done", false, null]);
      expect(counters(e)).toEqual({ unsure: 1, consults: [0, 0], consulting: null, fuse: [1, 1] });
      expect(await linesOf(th.errand.id)).toEqual([]);
      expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    }
  });
});
