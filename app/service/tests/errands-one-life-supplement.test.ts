import { describe, expect, test } from "vitest";
import {
  ASK_EXTENDED_POSTED,
  ASK_EXTENDED_UNSENT,
  ASK_HELD,
  ASK_HELD_PREPARING,
  ASK_NOTES_PERSON,
  askAgentTool,
} from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { postOpening } from "../src/errands/opening.ts";
import type { ErrandsDeps } from "../src/errands/seams.ts";
import { haltPerson } from "../src/errands/person-close.ts";
import { lockErrand, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { recallMessage } from "../src/messages/recall.ts";
import { api } from "./helpers/actors.ts";
import { HOLD, oneLife } from "./errands-one-life-harness.ts";

/**
 * A person card has one life, supplements and the ask (docs/design/2026-12-08-person-card-one-life.md §4, §9, §10 task 6): X's step never
 * drops a supplement (nothing settles) and a posted supplement never drops P's step — the step owed, queued or running still answers P;
 * 撤回 is bound to the preview shown (the card version, as 立即发送); the ask tool's answer for a person is read from the state NOW, a replay
 * too — (extended, staged | posted | unsent), (held, preview | preparing) — and the tool's note is chosen by the pair. B2 of the review
 * (etp-whole-review-fable.md): a supplement staged while X's step is queued, and one held when P's reply gets X's step. Synthetic data.
 */
const h = oneLife({ tag: "ols" });
const { w } = h;
const db = w.db;

const SUPPLEMENT = "阿丽说顺便带上三脚架。";
const ANSWER = "好的，那就周六上午九点见！";

let n = 0;
/** A's ask to X in A–X (the tool's call), its answer, and the same run's call again (a replay: another copy, or 重试). */
async function askTurn(text: string): Promise<{ got: Record<string, unknown>; again: () => Promise<Record<string, unknown>> }> {
  const seq = await db.tx(async (t) => {
    await lockConversation(t, w.x.own);
    return Number((await insertMessage(t, w.x.own, w.a.id, "text", { text }, `ols-turn-${++n}`)).seq);
  });
  const run = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [w.x.own, w.x.id, w.a.id, seq],
  )).rows[0]!.id;
  const call = async () => (await w.app.deps.errands.ask({ runId: run, agentId: w.x.id, ownerId: w.a.id, conversationId: w.x.own })) as unknown as Record<string, unknown>;
  const got = await call();
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
  await h.idle();
  await db.tx(async (t) => {
    await lockConversation(t, w.x.own);
    await takeOwed(t, { agentId: w.x.id, conversationId: w.x.own }, queueClamp(20, 72));
  });
  return { got, again: call };
}
/** What the tool answer is about, without who (`named`) — the pair the note is chosen by. */
const pair = (got: Record<string, unknown>) => ({ state: got.state, reason: got.reason });

/** X's queued runs on the card run one by one, each given the text its step writes, until none is queued. */
async function drain(id: string, texts: { step?: string; extension?: string; report?: string }): Promise<string[]> {
  const ran: string[] = [];
  for (let i = 0; i < 6; i++) {
    const q = (await h.queuedOf(id))[0];
    if (!q) break;
    const key = (q.step === "report" ? "report" : q.step) as keyof typeof texts;
    const text = texts[key];
    if (text === undefined) throw new Error(`no text for a queued ${q.step}`);
    expect(await h.runWith(text)).toBe(true);
    ran.push(q.step ?? "");
  }
  return ran;
}
/** A's supplement held on the card: asked (extended, staged), its run written and held. */
async function held(id: string): Promise<{ again: () => Promise<Record<string, unknown>> }> {
  const turn = await askTurn("跟小周说顺便带上三脚架");
  expect(pair(turn.got)).toEqual({ state: "extended", reason: "staged" });
  expect(await drain(id, { extension: SUPPLEMENT })).toEqual(["extension"]);
  expect((await h.cardOf(id)).supplement).toEqual({ text: SUPPLEMENT, holdUntil: expect.any(String) });
  return turn;
}
/** The hold's own post (the timer's): what came of it. */
const timer = async (id: string) => {
  const out = await postOpening(h.postDeps(Date.now() + (HOLD + 1) * 1000), id);
  await h.idle();
  return out;
};
const stepOwed = async (id: string) =>
  (await db.query<{ revision: number }>("select revision from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [id])).rows;
const stepRuns = async (id: string) =>
  (await db.query<{ status: string; revision: number; interrupted: string | null }>(
    "select status, errand_revision as revision, interrupted from agent_runs where errand_id = $1 and errand_step = 'step' order by created_at, id",
    [id],
  )).rows;
const withdraw = async (id: string, body: Record<string, unknown>) => {
  const res = await api(w.app, w.a, "POST", `/api/errands/${id}/withdraw`, body);
  await h.idle();
  return res.status;
};

describe("B2: a supplement in flight while X answers P — nothing drops it, nothing settles", () => {
  test("staged while X's step is queued: X's step posts (route done), the card stays open, the supplement is written, held and posted", async () => {
    const { id, s } = await h.openCard();
    await h.reply(id, s, "周六可以");
    expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
    const turn = await askTurn("跟小周说顺便带上三脚架");
    expect(pair(turn.got)).toEqual({ state: "extended", reason: "staged" });
    w.route = "done";
    expect(await h.runWith(ANSWER)).toBe(true);
    expect((await h.errandRow(id)).state).toBe("open");
    w.route = "reply";
    expect((await drain(id, { extension: SUPPLEMENT, report: "小周说周六可以。" })).sort()).toEqual(["extension", "report"]);
    expect((await h.cardOf(id)).supplement).toEqual({ text: SUPPLEMENT, holdUntil: expect.any(String) });
    expect(await timer(id)).toBe("posted");
    expect((await h.xPosts(s)).map((p) => [p.text, p.tag])).toEqual([
      [expect.any(String), id],
      [ANSWER, id],
      [SUPPLEMENT, id],
    ]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1 });
    expect(await h.linesOf(id)).not.toContain("supplement_unsent");
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "posted" });
  });

  test("held when P's reply gets X's step: X answers P (route done), the card stays open; the supplement is written again (it was written before P's words) and posted", async () => {
    const { id, s } = await h.openCard();
    await held(id);
    await h.reply(id, s, "周六可以");
    w.route = "done";
    expect(await h.runWith(ANSWER)).toBe(true);
    w.route = "reply";
    expect((await h.errandRow(id)).state).toBe("open");
    expect((await h.cardOf(id)).supplement).toEqual({ text: SUPPLEMENT, holdUntil: expect.any(String) });
    // (The integrated fix round, D, kept: P wrote after what the supplement was written on → written again, never dropped.)
    expect(await timer(id)).toBe("redrafted");
    const AGAIN = "阿丽说周六记得带上三脚架。";
    expect((await drain(id, { extension: AGAIN, report: "小周说周六可以。" })).sort()).toEqual(["extension", "report"]);
    expect(await timer(id)).toBe("posted");
    expect((await h.xPosts(s)).map((p) => p.text).slice(1)).toEqual([ANSWER, AGAIN]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1 });
    expect(await h.linesOf(id)).not.toContain("supplement_unsent");
  });
});

/** X busy in S with an ordinary run (P's step is then owed, not queued): its row. */
const busy = (s: string) =>
  db.query(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, started_at) values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', now())",
    [s, w.x.id, w.a.id],
  );
/** X's ordinary run in S ends; what X owes there is taken, as a run's end takes it. */
const notBusy = (s: string) =>
  db.tx(async (t) => {
    await t.query("update agent_runs set status = 'done', finished_at = now() where conversation_id = $1 and errand_id is null and status = 'running'", [s]);
    await lockConversation(t, s);
    await takeOwed(t, { agentId: w.x.id, conversationId: s }, queueClamp(20, 72));
  });
/**
 * P's reply, then A's supplement written AFTER it (so nothing redrafts it) while P's step still waits: X busy in S when P replies (the step
 * owed), A asks, X's run ends — X takes the supplement first (`extension` ranks ahead of `step`) and writes it, reading P's reply; held;
 * that run's end queues the step.
 */
async function heldAfterReply(id: string, s: string): Promise<void> {
  await busy(s);
  await h.reply(id, s, "周六可以");
  expect(await stepOwed(id)).toEqual([{ revision: 0 }]);
  const turn = await askTurn("跟小周说顺便带上三脚架");
  expect(pair(turn.got)).toEqual({ state: "extended", reason: "staged" });
  await notBusy(s);
  expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["extension"]);
  expect(await h.runWith(SUPPLEMENT)).toBe(true);
  expect((await h.cardOf(id)).supplement).toEqual({ text: SUPPLEMENT, holdUntil: expect.any(String) });
}

describe("§4: posting a supplement never drops P's step — the step owed, queued or running still answers", () => {
  test("OWED (X busy in S): the post moves it to R + 1 and makes it X's turn; taken after, it answers P", async () => {
    const { id, s } = await h.openCard();
    await heldAfterReply(id, s);
    // (A hand-made state, reachable: P's step owed while another run of X's in S is active — one active run per Agent and conversation,
    // so the queued step run is put back to owed and X made busy.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and errand_step = 'step' and status = 'queued'", [id]);
    await db.query("insert into errand_obligations (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 0)", [id]);
    await busy(s);
    expect(await stepOwed(id)).toEqual([{ revision: 0 }]);
    expect(await h.queuedOf(id)).toEqual([]);
    expect(await timer(id)).toBe("posted");
    expect(await stepOwed(id)).toEqual([{ revision: 1 }]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1, next_side: "initiator" });
    await notBusy(s);
    expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
    expect(await h.runWith(ANSWER)).toBe(true);
    expect((await h.xPosts(s)).map((p) => [p.text, p.tag]).slice(1)).toEqual([
      [SUPPLEMENT, id],
      [ANSWER, id],
    ]);
  });

  test("QUEUED: the post moves the queued run to R + 1; it is admitted and answers P", async () => {
    const { id, s } = await h.openCard();
    await heldAfterReply(id, s);
    expect(await stepRuns(id)).toEqual([{ status: "queued", revision: 0, interrupted: null }]);
    expect(await timer(id)).toBe("posted");
    expect(await stepRuns(id)).toEqual([{ status: "queued", revision: 1, interrupted: null }]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1, next_side: "initiator" });
    expect(await h.runWith(ANSWER)).toBe(true);
    expect((await h.xPosts(s)).map((p) => p.text).slice(1)).toEqual([SUPPLEMENT, ANSWER]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", next_side: "target" });
  });

  test("RUNNING: the post marks the run notes_changed — it posts nothing; its end regenerates it free and the new one answers P", async () => {
    const { id, s } = await h.openCard();
    await heldAfterReply(id, s);
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    expect(await timer(id)).toBe("posted");
    expect(await stepRuns(id)).toEqual([{ status: "running", revision: 0, interrupted: "notes_changed" }]);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1, next_side: "initiator" });
    hold.release("没读到补充的回答");
    await running;
    await h.idle();
    expect((await h.queuedOf(id)).map((r) => r.step)).toEqual(["step"]);
    expect(await h.runWith(ANSWER)).toBe(true);
    expect((await h.xPosts(s)).map((p) => p.text).slice(1)).toEqual([SUPPLEMENT, ANSWER]);
  });

  test("no step anywhere: the post makes it P's turn, as before", async () => {
    const { id, s } = await h.openCard();
    await held(id);
    expect(await timer(id)).toBe("posted");
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 1, next_side: "target" });
    expect((await h.xPosts(s)).map((p) => p.text).slice(1)).toEqual([SUPPLEMENT]);
  });
});

/** The held supplement's window as A's card shows it (`supplement.holdUntil`), and the card's version. */
const shown = async (id: string) => {
  const card = await h.cardOf(id);
  return { holdUntil: (card.supplement as { holdUntil: string }).holdUntil, version: card.version as number };
};
/** A's 立即发送 on the card: its status and outcome. */
const sendNow = async (id: string, body: Record<string, unknown>) => {
  const res = await api(w.app, w.a, "POST", `/api/errands/${id}/send`, body);
  await h.idle();
  return { status: res.status, outcome: res.json?.outcome as string | undefined };
};

describe("§4: 撤回 is bound to the preview shown — the supplement's own window, not the card's version", () => {
  test("another window, or none, is refused and changes nothing; the window shown withdraws it", async () => {
    const { id, s } = await h.openCard();
    const turn = await held(id);
    const { holdUntil, version } = await shown(id);
    expect(await withdraw(id, { holdUntil: new Date(Date.parse(holdUntil) - 1000).toISOString() })).toBe(404);
    expect(await withdraw(id, {})).toBe(404);
    expect(await withdraw(id, { version })).toBe(404);
    expect((await h.cardOf(id)).supplement).toEqual({ text: SUPPLEMENT, holdUntil });
    expect(await withdraw(id, { holdUntil })).toBe(200);
    expect((await h.cardOf(id)).supplement).toBeNull();
    expect((await h.xPosts(s)).length).toBe(1);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 0 });
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "unsent" });
  });

  test("review #1: P's tagged reply during the hold raises the card's version — 撤回 of the same preview still withdraws it; nothing reaches P", async () => {
    const { id, s } = await h.openCard();
    await held(id);
    const before = await shown(id);
    await h.reply(id, s, "周六可以");
    const after = await shown(id);
    expect(after.version).toBeGreaterThan(before.version);
    expect(after.holdUntil).toBe(before.holdUntil);
    expect(await withdraw(id, { holdUntil: before.holdUntil })).toBe(200);
    expect((await h.cardOf(id)).supplement).toBeNull();
    expect(await timer(id)).toBe("not_holding");
    expect((await h.xPosts(s)).map((p) => p.text)).not.toContain(SUPPLEMENT);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 0 });
    // (P's step still answers.)
    await drain(id, { step: ANSWER });
  });

  test("立即发送 of a supplement: bound to the window shown — an unrelated raise of the card does not refuse it; another window does", async () => {
    const { id, s } = await h.openCard();
    await held(id);
    const before = await shown(id);
    // (A's word in S raises the card's version; it is no reply of P's, so nothing redrafts the supplement.)
    expect(await h.aSend(s, "我也想一起去")).toBe(201);
    expect((await shown(id)).version).toBeGreaterThan(before.version);
    const other = new Date(Date.parse(before.holdUntil) + 1000).toISOString();
    expect((await sendNow(id, { version: before.version, holdUntil: other })).status).toBe(404);
    expect((await sendNow(id, { version: before.version, holdUntil: before.holdUntil })).outcome).toBe("posted");
    expect((await h.xPosts(s)).map((p) => p.text)).toContain(SUPPLEMENT);
  });
});

describe("a supplement whose message was recalled never reaches P", () => {
  /** The message A's supplement came from: its seq in A–X. */
  const saidAt = async (id: string) =>
    (await db.query<{ seq: number }>("select call_seqs[1]::int as seq from errand_extensions where errand_id = $1 and revision = 1", [id])).rows[0]!.seq;
  /** Nothing of the supplement is left; the card stands as it did before it, and nobody was told a thing. */
  async function untouched(id: string, s: string): Promise<void> {
    expect((await h.cardOf(id)).supplement).toBeNull();
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(0);
    expect(await h.errandRow(id)).toMatchObject({ state: "open", revision: 0 });
    expect((await h.xPosts(s)).length).toBe(1);
    expect(await h.linesOf(id)).toEqual([]);
    expect(await h.queuedOf(id)).toEqual([]);
  }

  test("recalled while X is writing it: it is not held for A's look, and no timer posts it", async () => {
    const { id, s } = await h.openCard();
    expect(pair((await askTurn("再跟小周说一句，顺便带上三脚架")).got)).toEqual({ state: "extended", reason: "staged" });
    const seq = await saidAt(id);
    const hold = w.gateway.hang();
    const running = w.app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(w.app, w.a, "POST", `/api/conversations/${w.x.own}/messages/${seq}/recall`, {})).status).toBe(200);
    hold.release(SUPPLEMENT);
    await running;
    await h.idle();
    await untouched(id, s);
    expect(await timer(id)).toBe("not_holding");
    await untouched(id, s);
    // (What A asks next is a supplement of its own.)
    await held(id);
    expect(await timer(id)).toBe("posted");
  });

  test.each(["the hold's timer", "立即发送"] as const)("recalled while it is held, the service stopping before it was withdrawn: %s posts nothing and takes it away", async (by) => {
    const { id, s } = await h.openCard();
    await held(id);
    const before = await shown(id);
    // (The recall's commit alone: what the route does after it never came.)
    const seq = await saidAt(id);
    await db.tx((t) => recallMessage(t, w.a.id, w.x.own, seq));
    if (by === "立即发送") expect((await sendNow(id, { version: before.version, holdUntil: before.holdUntil })).status).toBe(404);
    else expect(await timer(id)).toBe("not_holding");
    await untouched(id, s);
  });
});

/** A's live card(s) to P: id and state. */
const liveCards = async () =>
  (await db.query<{ id: string; state: string }>(
    "select id, state from errands where owner_id = $1 and target_id = $2 and state in ('drafting', 'holding', 'open') order by created_at",
    [w.a.id, w.zhou.id],
  )).rows;
const extensionRows = async (id: string) => (await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount;

describe("review #3: askPerson asks R-open under its locks before it stages a supplement", () => {
  test("due to close (its deadline passed, the sweep not yet run): closed in place through the one close, and the turn becomes a NEW card", async () => {
    const { id } = await h.openCard();
    await h.age(id, h.lifetimeMs() + 60_000);
    const turn = await askTurn("再问问小周周日行不行");
    expect(turn.got.state).toBe("started");
    expect(await h.errandRow(id)).toMatchObject({ state: "ended", end_reason: "expired", end_cause: "no_reply" });
    expect(await h.linesOf(id)).toContain("no_reply");
    expect(await h.linesOf(id)).not.toContain("supplement_unsent");
    expect(await extensionRows(id)).toBe(0);
    const live = await liveCards();
    expect(live).toHaveLength(1);
    expect(live[0]!.id).not.toBe(id);
    // (The new card: its opening to be drafted by X.)
    expect(live[0]!.state).toBe("drafting");
    // (Nothing of it is left for the next test's worker.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
  });

  test("halted (an unfriending's mark, its close not yet made): `unavailable` — nothing staged, the card left to its close", async () => {
    const { id } = await h.openCard();
    await db.tx(async (t) => {
      await lockErrand(t, id);
      await haltPerson(t, id, { reason: "unavailable", cause: "unreachable", side: "target" });
    });
    const turn = await askTurn("跟小周说顺便带上三脚架");
    expect(turn.got.state).toBe("unavailable");
    expect(await extensionRows(id)).toBe(0);
    expect((await liveCards()).map((c) => c.id)).toEqual([id]);
  });

  test("X disabled by the operator: X cannot ask now (as paused or deleted) — nothing staged on the card", async () => {
    const { id } = await h.openCard();
    await db.query("update agents set disabled_at = now() where principal_id = $1", [w.x.id]);
    await expect(askTurn("跟小周说顺便带上三脚架")).rejects.toThrow();
    expect(await extensionRows(id)).toBe(0);
    await db.query("update agent_runs set status = 'done', finished_at = now() where status = 'running'");
  });
});

describe("§4: the ask's answer is read from the state now — each pair, also on a replay", () => {
  test("extended, staged: this turn's supplement not yet posted (a replay answers the same while it is so)", async () => {
    const { id } = await h.openCard();
    const turn = await askTurn("跟小周说顺便带上三脚架");
    expect(pair(turn.got)).toEqual({ state: "extended", reason: "staged" });
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "staged" });
    await drain(id, { extension: SUPPLEMENT });
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "staged" });
  });

  test("extended, posted: a replay after the supplement went out", async () => {
    const { id } = await h.openCard();
    const turn = await held(id);
    expect(await timer(id)).toBe("posted");
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "posted" });
  });

  test("extended, unsent: the supplement removed by a close (A's 结束) — a replay says so; a later supplement does not make it posted", async () => {
    const { id } = await h.openCard();
    const turn = await askTurn("跟小周说顺便带上三脚架");
    expect(await h.end(id)).toBe(200);
    expect(await h.linesOf(id)).toContain("supplement_unsent");
    expect(pair(await turn.again())).toEqual({ state: "extended", reason: "unsent" });
  });

  test("extended, unsent after 撤回, while ANOTHER supplement of the card is staged at the same revision", async () => {
    const { id } = await h.openCard();
    const first = await held(id);
    expect(await withdraw(id, { holdUntil: (await shown(id)).holdUntil })).toBe(200);
    const second = await askTurn("跟小周说周日也行");
    expect(pair(second.got)).toEqual({ state: "extended", reason: "staged" });
    expect(pair(await first.again())).toEqual({ state: "extended", reason: "unsent" });
    await drain(id, { extension: "阿丽说周日也行。" });
  });

  test("held, preview: another supplement's text is on the card, its hold running — this turn adds nothing; a replay answers the same", async () => {
    const { id } = await h.openCard();
    await held(id);
    const turn = await askTurn("再跟小周说一声别迟到");
    expect(pair(turn.got)).toEqual({ state: "held", reason: "preview" });
    expect(pair(await turn.again())).toEqual({ state: "held", reason: "preview" });
    expect((await db.query("select 1 from errand_extensions where errand_id = $1", [id])).rowCount).toBe(1);
  });

  test("held, preparing: another supplement is being prepared (staged, not yet on the card) — this turn adds nothing; a replay answers the same", async () => {
    const { id } = await h.openCard();
    const first = await askTurn("跟小周说顺便带上三脚架");
    expect(pair(first.got)).toEqual({ state: "extended", reason: "staged" });
    const turn = await askTurn("再跟小周说一声别迟到");
    expect(pair(turn.got)).toEqual({ state: "held", reason: "preparing" });
    expect(pair(await turn.again())).toEqual({ state: "held", reason: "preparing" });
    await drain(id, { extension: SUPPLEMENT });
    expect(pair(await turn.again())).toEqual({ state: "held", reason: "preview" });
  });
});

describe("§4: the tool's note is chosen by (state, reason)", () => {
  const person = [{ name: "小周", handle: "@olszhou", type: "好友" as const }];
  const noteFor = async (answer: Record<string, unknown>) => {
    const errands = { ask: async () => answer } as unknown as ErrandsDeps;
    const scope = { id: "r", agentId: w.x.id, ownerId: w.a.id, conversationId: w.x.own, roundsWithResults: 0 } as unknown as RunScope;
    const out = (await askAgentTool(errands, scope)).output as Record<string, unknown>;
    expect(out).not.toHaveProperty("reason");
    return out.note;
  };
  test.each([
    ["extended", "staged", ASK_NOTES_PERSON.extended],
    ["extended", "posted", ASK_EXTENDED_POSTED],
    ["extended", "unsent", ASK_EXTENDED_UNSENT],
    ["held", "preview", ASK_HELD],
    ["held", "preparing", ASK_HELD_PREPARING],
  ])("(%s, %s)", async (state, reason, note) => {
    expect(await noteFor({ state, reason, named: person })).toBe(note);
  });
  test("the five notes are distinct; both held notes say this turn's words were not added and can be said again after the one before is sent or withdrawn", () => {
    const all = [ASK_NOTES_PERSON.extended, ASK_EXTENDED_POSTED, ASK_EXTENDED_UNSENT, ASK_HELD, ASK_HELD_PREPARING];
    expect(new Set(all).size).toBe(5);
    for (const note of [ASK_HELD, ASK_HELD_PREPARING]) {
      expect(note).toMatch(/没有加进去|还没有加进去/);
      expect(note).toMatch(/发出去或者撤回以后/);
    }
    for (const note of all) {
      expect([note, /系统|账号|@|它|！|!/.test(note)]).toEqual([note, false]);
      expect(note).toContain("用你自己的话");
    }
  });
});
