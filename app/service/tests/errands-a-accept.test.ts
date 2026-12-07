import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { deliver } from "../src/errands/deliver.ts";
import { acceptOpening, type OpeningDeps } from "../src/errands/opening.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { addDelivery } from "../src/errands/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { owedColumn, type SeededErrand, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A7b (docs/design/2026-11-28-errands-plan.md; v2 §3.2 "Checks before anything leaves"): `acceptOpening` — the guard,
 * then `reveals`; clean → held on the card for `holdSeconds`; a first hit → one rewrite; a second → `private`, the notes hit offered on the
 * vault card; the judge count used up → `unavailable (judge)`.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });
const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, revealsAt: 0.5, ...errands },
});
const NOW = Date.parse("2026-11-29T03:00:00.000Z");
let after: Array<Parameters<AfterCommit>> = [];
let held: Array<[string, Date]> = [];
let again: number[] = [];
const deps = (c: Config = config()): OpeningDeps => ({
  db,
  judge,
  config: c,
  log,
  now: () => NOW,
  afterCommit: (...args) => void after.push(args),
  held: (id, at) => void held.push([id, at]),
  realtime: { pushNoticeAgain: (_c, _o, seq) => void again.push(seq) },
});
const deliverDeps = () => ({ db, log, conversations: app.deps.conversations });
const answering = (p: number) => (_state: string, questions: readonly { key: string }[]): ScriptedAnswers => Object.fromEntries(questions.map((q) => [q.key, p]));

let a: Actor;
let b: Actor;
beforeEach(async () => {
  lines.length = 0;
  after = [];
  held = [];
  again = [];
  judge.calls.splice(0);
  judge.answer(answering(0.1));
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

let minutes = 0;
async function vaultNote(owner: Actor, text: string): Promise<string> {
  minutes++;
  return (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, true, now() - interval '1 day' + make_interval(mins => $3)) returning id", [owner.id, text, minutes])).rows[0]!.id;
}

/** A drafting errand whose notes pass finished, its card delivered, and its opening run running in A's own conversation (attempt `attempt`). */
async function drafting(o: { same?: boolean } = {}): Promise<SeededErrand & { runId: string }> {
  const s = await seedErrand(app, { a, ...(o.same ? {} : { b }), state: "drafting" });
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  await deliver(deliverDeps(), s.errand.id);
  const runId = await openingRun(s);
  return { ...s, runId };
}
async function openingRun(s: SeededErrand): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [s.errand.id]);
  return (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
      [s.own, s.x, a.id, s.errand.id],
    )
  ).rows[0]!.id;
}
const row = async (id: string) =>
  (await db.query(`select state, opening_text, opening_attempt, ${owedColumn("initiator")}, requeued, hold_until, end_reason, end_cause from errands where id = $1`, [id])).rows[0];
const card = async (s: SeededErrand) => (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages.find((m: { system?: { event: string } }) => m.system?.event === "errand").system.card;

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";

describe("acceptOpening", () => {
  test("clean → holding for holdSeconds on the service's clock, the card shows the opening, drawn again, the hold timed; requeued cleared", async () => {
    const s = await drafting();
    await vaultNote(a, "我的银行卡密码是老家门牌号");
    await db.query("update errands set requeued = true where id = $1", [s.errand.id]);
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("held");
    const r = await row(s.errand.id);
    expect(r).toMatchObject({ state: "holding", opening_text: OPENING, opening_attempt: 1, requeued: false, end_reason: null });
    expect((r.hold_until as Date).toISOString()).toBe(new Date(NOW + 10_000).toISOString());
    expect(held).toEqual([[s.errand.id, new Date(NOW + 10_000)]]);
    expect(again).toHaveLength(1);
    const c = await card(s);
    expect(c).toMatchObject({ state: "holding", opening: OPENING, holdUntil: new Date(NOW + 10_000).toISOString() });
    // reveals asked the one unreleased vault note.
    expect(judge.calls).toHaveLength(1);
  });

  test("the same owner: held with hold_until now (posted at once)", async () => {
    const s = await drafting({ same: true });
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("held");
    expect(((await row(s.errand.id)).hold_until as Date).toISOString()).toBe(new Date(NOW).toISOString());
  });

  test("a first hit (verbatim, no judge call) → rewrite: no opening on the card, attempt 2, the rewrite owed, requeued cleared", async () => {
    const s = await drafting();
    await vaultNote(a, "我的银行卡密码是老家门牌号");
    await db.query("update errands set requeued = true where id = $1", [s.errand.id]);
    expect(await acceptOpening(deps(), s.runId, "阿默你好，主人说密码是老家门牌号。")).toBe("rewrite");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, opening_attempt: 2, initiator_owed: "rewrite", requeued: false });
    expect(judge.calls).toHaveLength(0);
    expect(lines.filter((l) => l.metric === "errand_guard")).toEqual([{ metric: "errand_guard", at: "opening" }]);
    expect(await card(s)).toMatchObject({ state: "drafting", opening: null });
    expect(after).toEqual([]);
  });

  test("a first hit by reveals → rewrite too", async () => {
    const s = await drafting();
    await vaultNote(a, "我的银行卡密码是老家门牌号");
    judge.answer(answering(0.9));
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("rewrite");
    expect(await row(s.errand.id)).toMatchObject({ opening_attempt: 2, initiator_owed: "rewrite" });
  });

  test("a second hit → private: one ending line, the notes hit on a vault card (hearsay not), no opening", async () => {
    const s = await drafting();
    const hit = await vaultNote(a, "我的银行卡密码是老家门牌号");
    const other = await vaultNote(a, "我小时候住在海边");
    judge.answer(answering(0.9));
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("rewrite");
    const second = await openingRun(s);
    judge.answer((_state, questions) => Object.fromEntries(questions.map((q, i) => [q.key, i === 0 ? 0.9 : 0.1])));
    expect(await acceptOpening(deps(), second, "阿默你好，主人想问问银行的事。")).toBe("private");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "private", opening_text: null });
    expect(after).toHaveLength(1);
    expect(after[0]![0]).toBe(s.errand.id);
    expect(after[0]![1]!.ended).toMatchObject({ running: [second] });
    const deliveries = (await db.query("select kind, code, n::int as n from errand_deliveries where errand_id = $1 and message_id is null order by kind", [s.errand.id])).rows;
    expect(deliveries).toEqual([
      { kind: "line", code: "private", n: 0 },
      { kind: "vault", code: "", n: 0 },
    ]);
    await deliver(deliverDeps(), s.errand.id);
    const page = (await api(app, a, "GET", `/api/conversations/${s.own}/messages?limit=100`)).json.messages;
    const vault = page.find((m: { system?: { event: string } }) => m.system?.event === "errand_vault").system.card;
    const hitIds = vault.notes.map((n: { id: string }) => n.id);
    expect(hitIds).toHaveLength(1);
    expect([hit, other]).toContain(hitIds[0]);
    expect(vault.open).toBe(false);
    expect(page.filter((m: { system?: { event: string; code?: string } }) => m.system?.event === "errand_line").map((m: { system: { code: string } }) => m.system.code)).toEqual(["private"]);
  });

  test("a second verbatim hit offers exactly the notes the text holds", async () => {
    const s = await drafting();
    const hit = await vaultNote(a, "我的银行卡密码是老家门牌号");
    await vaultNote(a, "我小时候住在海边");
    expect(await acceptOpening(deps(), s.runId, "主人说密码是老家门牌号。")).toBe("rewrite");
    const second = await openingRun(s);
    expect(await acceptOpening(deps(), second, "再说一次：密码是老家门牌号。")).toBe("private");
    expect((await db.query("select note_id, how from errand_notes where errand_id = $1", [s.errand.id])).rows).toEqual([{ note_id: hit, how: "related" }]);
  });

  test("an owner with 1 000 vault notes and a clean opening is not private: 300 asked, held", async () => {
    const s = await drafting();
    await db.query("insert into owner_notes (owner_id, text, vault, updated_at) select $1, '第' || i || '条秘密：' || md5(i::text), true, now() - make_interval(mins => i) from generate_series(1, 1000) as i", [a.id]);
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("held");
    expect(judge.calls).toHaveLength(15);
  });

  test("the judge count used up → unavailable (judge), its runs to AfterCommit, ended; the line unavailable_self", async () => {
    const s = await drafting();
    await vaultNote(a, "我的银行卡密码是老家门牌号");
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 1)", [a.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    expect(await acceptOpening(deps(config({ judgePerOwnerDay: 1 })), s.runId, OPENING)).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", end_reason: "unavailable", end_cause: "judge" });
    expect(after).toHaveLength(1);
    expect(after[0]![1]!.ended).toMatchObject({ running: [s.runId] });
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([{ code: "unavailable_self" }]);
  });

  test("an errand withdrawn meanwhile → ended, nothing written", async () => {
    const s = await drafting();
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [s.errand.id]);
    expect(await acceptOpening(deps(), s.runId, OPENING)).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "ended", opening_text: null });
    expect(after).toEqual([]);
    expect(held).toEqual([]);
  });

  test("nothing of the opening or a note in what is logged", async () => {
    const s = await drafting();
    await vaultNote(a, "我的银行卡密码是老家门牌号");
    await acceptOpening(deps(), s.runId, "主人说密码是老家门牌号。");
    expect(JSON.stringify(lines)).not.toMatch(/密码|门牌|阿默/);
  });
});
