import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import { createAskTool, type ContinuationJudge } from "../src/errands/ask.ts";
import type { Built } from "../src/errands/basis.ts";
import { deliver, ownerCardOf } from "../src/errands/deliver.ts";
import type { ExtensionDeps } from "../src/errands/extension.ts";
// (R7x, finding 2: the post compares the run's own basis; these hand-made runs record it as an admission would, just before the post.)
import { acceptAdmitted as acceptExtension } from "./helpers/extension-basis.ts";
import { INTENT_QUESTION, NAMED_QUESTION } from "../src/errands/judge.ts";
import { extensionPass, startNotesPass, type NotesDeps } from "../src/errands/notes.ts";
import { addDelivery, addExtension, addReport, passExtension, readErrand, readExtension, takeOwed } from "../src/errands/store.ts";
import type { QueuedTurn } from "../src/errands/types.ts";
import { exactTs } from "../src/memory/write.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands milestone 2, S3 (docs/design/2026-12-01-errands-m2-plan.md, the row S3; D9, D7, J3; §5): continuation and extension. With the
 * clamp lifted (`built`, the pattern of errands-m2-s0b): A's later instruction on X's own open thread is an extension — the row written
 * with the ask, bound to the latest delivered report (named) or to the report the turn directly follows or replies to (unnamed); the
 * notes pass for R + 1 (`use` ≤ `extensionUse`, every named vault note offered: J3 → `ask`); `passed` and the owed row in its one commit;
 * `busy` only for a live thread that is not X's own open one. And the post (`acceptExtension`, D7): guarded against revision R, the
 * revision raised, the row `posted`, the message, A's card listing the new notes from that commit. As shipped: milestone 1's answers.
 * I3's flip: the constants are lifted, so "as shipped" here — no `built` named — is pinned to the clamp (`CLAMPED`, the helpers' default).
 */
const LIFTED: Built = { steps: true, extensions: true };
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
  social: { ...app.deps.config.social, enabled: true },
  errands: {
    ...app.deps.config.errands,
    enabled: true,
    crossOwner: true,
    intentAt: 0.5,
    useAt: 0.5,
    typedAt: 0.5,
    namedAt: 0.5,
    relatedAt: 0.5,
    revealsAt: 0.5,
    vaultNamed: "release",
    turnsPerSide: 20,
    ...errands,
  },
});
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
let started: string[] = [];
/** The continuation judgement's double (J's wording not built yet): what it was asked, and its answer. */
let asked: Array<{ said: string; report: string }> = [];
let continues: "yes" | "no" | "unavailable" | null = "yes";
const continuesDouble: ContinuationJudge = async (_ownerId, state) => {
  asked.push(state);
  return continues ?? "unavailable";
};
const tool = (o: { built?: Built; c?: Config } = {}) =>
  createAskTool({
    db,
    judge,
    config: o.c ?? config(),
    log,
    started: (id) => void started.push(id),
    built: o.built ?? CLAMPED,
    ...(continues !== null ? { continues: continuesDouble } : {}),
  });
let told: Array<QueuedTurn | null | undefined> = [];
const notesDeps = (o: { built?: Built; c?: Config } = {}): NotesDeps => ({
  db,
  judge,
  config: o.c ?? config(),
  log,
  afterCommit: (_id, x) => void told.push(x?.queued),
  built: o.built ?? CLAMPED,
});
const extDeps = (o: { built?: Built; c?: Config } = {}): ExtensionDeps => ({
  db,
  judge,
  config: o.c ?? config(),
  log,
  afterCommit: (_id, x) => void told.push(x?.queued),
  built: o.built ?? CLAMPED,
});

let a: Actor;
let b: Actor;
interface AgentOf {
  id: string;
  own: string;
  handle: string;
}
let x: AgentOf;
let y: AgentOf;

async function agentOf(owner: Actor, part: string, name: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, owner, { handle: part, name, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string, handle: `${owner.handle}.${part}` };
}

/** A message in `conversation`, as `sender` (body `extra` beside its text); its seq. */
async function message(conversation: string, sender: string, text: string, extra: Record<string, unknown> = {}): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [
    conversation,
    seq,
    sender,
    JSON.stringify({ text, ...extra }),
  ]);
  return seq;
}

/** The asking run answering `seqs` in X's own conversation (any earlier run of X ended). */
async function askingRun(seqs: number[]): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [x.id, x.own]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, $5::bigint[], now()) returning id`,
    [x.own, x.id, a.id, Math.max(...seqs), seqs],
  );
  return rows[0]!.id;
}

/** A turn of A's in X's own conversation, and the lifted (or shipped) tool asked from its run. */
async function turn(text: string, o: { built?: Built; c?: Config; extra?: Record<string, unknown> } = {}) {
  const seq = await message(x.own, a.id, text, o.extra);
  const runId = await askingRun([seq]);
  return { seq, runId, got: await tool(o)({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own }) };
}

/** X's open thread with Y (revision 0), as the opening's post leaves it, with A's card delivered. */
async function openThread(o: { nextSide?: "initiator" | "target" } = {}) {
  const s = await seedErrand(app, { a, b, state: "open", x: x.id, y: y.id, nextSide: o.nextSide ?? "target" });
  // The opening's pass ran (revision 0), as before any post.
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: x.id, kind: "card" }));
  await deliver({ db, config: config(), log }, s.errand.id);
  return s;
}

/** X's report `kind` to A on errand `errandId`, delivered into X's own conversation: its row id and its message's seq. */
async function report(errandId: string, text: string): Promise<{ id: string; seq: number }> {
  await db.tx((t) => addReport(t, { errandId, side: "initiator", kind: "interim", text }));
  await deliver({ db, config: config(), log }, errandId);
  const { rows } = await db.query<{ id: string; seq: string }>(
    `select r.id, m.seq::text as seq from errand_reports r join errand_deliveries d on d.report_id = r.id join messages m on m.id = d.message_id
      where r.errand_id = $1 order by m.seq desc limit 1`,
    [errandId],
  );
  return { id: rows[0]!.id, seq: Number(rows[0]!.seq) };
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const extensions = async (errandId: string) =>
  (await db.query<{ revision: number; state: string; call_seqs: string[]; report_id: string | null }>(
    "select revision, state, call_seqs::text[] as call_seqs, report_id from errand_extensions where errand_id = $1 order by revision",
    [errandId],
  )).rows;

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({ intent: intentIs(0.9) }));
  lines.splice(0);
  started = [];
  told = [];
  asked = [];
  continues = "yes";
  a = await signUp(app, "alice");
  b = await signUp(app, "lin");
  x = await agentOf(a, "xa", "小记");
  y = await agentOf(b, "amo", "阿默");
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("the continuation (D9): the row with the ask", () => {
  test("as shipped: naming Y while X's thread with Y is open is `busy`, nothing written (milestone 1)", async () => {
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    const { got } = await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`);
    expect(got.state).toBe("busy");
    expect(await count("errand_extensions")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);
    expect(started).toEqual([]);
  });

  test("lifted, named: `extended` — the row staged at R + 1 with the turn's seqs and the LATEST delivered report, the instruction stored at R + 1, no new errand, the pass started; a retry answers the stored outcome", async () => {
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    const latest = await report(s.errand.id, "阿默又问要不要订酒店");
    await message(x.own, x.id, "好的，我等你的回复");
    const { seq, runId, got } = await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED });
    expect(got).toEqual({ state: "extended" });
    expect(await extensions(s.errand.id)).toEqual([{ revision: 1, state: "staged", call_seqs: [String(seq)], report_id: latest.id }]);
    expect((await db.query("select outcome, errand_id, revision, matched_id from errand_instructions")).rows).toEqual([
      { outcome: "extended", errand_id: s.errand.id, revision: 1, matched_id: y.id },
    ]);
    expect(await count("errands")).toBe(1);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "open", revision: 0 });
    expect(started).toEqual([s.errand.id]);
    // The same run again: the stored outcome, nothing written twice.
    expect(await tool({ built: LIFTED })({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own })).toEqual({ state: "extended" });
    expect(await count("errand_extensions")).toBe(1);
    expect(lines.filter((l) => l.metric === "errand_gate").map((l) => l.state)).toEqual(["extended", "extended"]);
  });

  test("lifted, named with no report delivered yet: extended, bound to no report", async () => {
    const s = await openThread();
    expect((await turn(`跟 @${y.handle} 说一声我晚点到`, { built: LIFTED })).got).toEqual({ state: "extended" });
    expect((await extensions(s.errand.id)).map((r) => r.report_id)).toEqual([null]);
  });

  test("lifted: an extension is no new thread — A's daily number of threads reached does not refuse it (no count cap, O1)", async () => {
    const s = await openThread();
    const c = config({ threadsPerDay: 1, threadsPerTargetOwnerDay: 1 });
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED, c })).got).toEqual({ state: "extended" });
    expect(await extensions(s.errand.id)).toHaveLength(1);
  });

  test("lifted: one extension not yet posted → the next is `unavailable` (said so, not stored, no second row)", async () => {
    const s = await openThread();
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED })).got.state).toBe("extended");
    await message(x.own, x.id, "好的");
    expect((await turn(`再跟 @${y.handle} 说一下我想住海边`, { built: LIFTED })).got.state).toBe("unavailable");
    expect(await extensions(s.errand.id)).toHaveLength(1);
    expect(await count("errand_instructions")).toBe(1);
  });

  test("lifted: `busy` only for another pair's thread — Y's open thread toward X (B's) is busy; X's own thread before its post is `unavailable` (retried); B's undisclosed draft is unavailable", async () => {
    // X may reach Y (Y's row for X, live).
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    // Y's thread toward X, B's, open.
    const s = await seedErrand(app, { a: b, b: a, state: "open", x: y.id, y: x.id, nextSide: "target" });
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED })).got.state).toBe("busy");
    expect(await count("errand_extensions")).toBe(0);
    // B's thread not posted yet: nothing A may learn of.
    await db.query("update errands set state = 'drafting', conversation_id = null, opened_at = null where id = $1", [s.errand.id]);
    await message(x.own, x.id, "好的");
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED })).got.state).toBe("unavailable");
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [s.errand.id]);
    // X's own thread, still held (not open): no extension yet, and no other pair's thread either — `unavailable`, not stored (重试 after
    // its post extends it).
    const own = await seedErrand(app, { a, b, state: "holding", x: x.id, y: y.id });
    await message(x.own, x.id, "好的");
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`, { built: LIFTED })).got.state).toBe("unavailable");
    expect(await extensions(own.errand.id)).toEqual([]);
    expect(await count("errand_instructions")).toBe(0);
  });

  test("as shipped: X's own thread before its post is still `busy` (milestone 1)", async () => {
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    await seedErrand(app, { a, b, state: "holding", x: x.id, y: y.id });
    expect((await turn(`跟 @${y.handle} 说我 5 月 2 号到 6 号有空`)).got.state).toBe("busy");
  });

  test("lifted, unnamed: A's turn directly after X's latest report (no owner message between), judged its answer → extended, bound to that report; the judgement read A's words and the report AS DELIVERED", async () => {
    const s = await openThread();
    const r = await report(s.errand.id, "阿默问你 5 月哪几天有空 https://trip.example.test/plan");
    const { seq, got } = await turn("5 月 2 号到 6 号", { built: LIFTED });
    expect(got).toEqual({ state: "extended" });
    expect(await extensions(s.errand.id)).toEqual([{ revision: 1, state: "staged", call_seqs: [String(seq)], report_id: r.id }]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.said).toBe("5 月 2 号到 6 号");
    expect(asked[0]!.report).toContain("阿默问你 5 月哪几天有空");
    expect(asked[0]!.report).not.toContain("example.test");
    expect(started).toEqual([s.errand.id]);
  });

  test("lifted, unnamed (fix round 1, #1): no continuation judgement wired → `unavailable` (judge), nothing staged, nothing stored — never extended on structure alone", async () => {
    continues = null;
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    expect((await turn("我晚上想吃火锅", { built: LIFTED })).got.state).toBe("unavailable");
    expect(await count("errand_extensions")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);
    expect(started).toEqual([]);
  });

  test("lifted, unnamed (fix round 1, #1): judged NOT its answer → read as before (not_named), nothing staged", async () => {
    continues = "no";
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    expect((await turn("我晚上想吃火锅", { built: LIFTED })).got.state).toBe("not_named");
    expect(asked).toHaveLength(1);
    expect(await extensions(s.errand.id)).toEqual([]);
  });

  test("lifted, unnamed (fix round 1, #1): the judgement unavailable, or its call not reserved (A's judge day spent) → `unavailable`, nothing staged or stored", async () => {
    continues = "unavailable";
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    expect((await turn("5 月 2 号到 6 号", { built: LIFTED })).got.state).toBe("unavailable");
    continues = "yes";
    await message(x.own, x.id, "好的");
    await report(s.errand.id, "阿默又问了一次");
    asked = [];
    const spent = config();
    const { got } = await turn("5 月 2 号到 6 号", { built: LIFTED, c: { ...spent, errands: { ...spent.errands, judgePerOwnerDay: 0 } } });
    expect(got.state).toBe("unavailable");
    expect(asked).toEqual([]);
    expect(await count("errand_extensions")).toBe(0);
    expect(await count("errand_instructions")).toBe(0);
  });

  test("lifted, unnamed: an owner message between the report and the turn → no continuation (not_named), nothing staged", async () => {
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    await message(x.own, a.id, "等一下");
    expect((await turn("5 月 2 号到 6 号", { built: LIFTED })).got.state).toBe("not_named");
    expect(await count("errand_extensions")).toBe(0);
  });

  test("lifted, unnamed: an older report of the thread replied to (replyToSeq) → extended; the quote names the THREAD, the row binds its LATEST report delivered before A spoke (D9)", async () => {
    const s = await openThread();
    const older = await report(s.errand.id, "阿默问你 5 月哪几天有空");
    const latest = await report(s.errand.id, "阿默说酒店他来订");
    await message(x.own, a.id, "好");
    await message(x.own, x.id, "收到");
    const { got } = await turn("5 月 2 号到 6 号", { built: LIFTED, extra: { replyToSeq: older.seq } });
    expect(got).toEqual({ state: "extended" });
    expect((await extensions(s.errand.id)).map((r) => r.report_id)).toEqual([latest.id]);
    expect(asked[0]!.report).toBe("阿默说酒店他来订");
  });

  test("lifted, unnamed: a report of a thread no longer open → no continuation (no extension); F1: the answer goes back as a NEW errand X → Y", async () => {
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [s.errand.id]);
    expect((await turn("5 月 2 号到 6 号", { built: LIFTED })).got.state).toBe("started");
    expect(await count("errand_extensions")).toBe(0);
    expect(await count("errands")).toBe(2);
    expect(await count("errands where id <> $1 and initiator_id = $2 and target_id = $3 and state = 'drafting'", [s.errand.id, x.id, y.id])).toBe(1);
  });

  test("lifted, unnamed: two open threads whose latest reports the turn follows → `ambiguous` with both recipients, never the incoming peer (D9); nothing staged", async () => {
    const s = await openThread();
    const z = await agentOf(b, "bai", "阿白");
    const t2 = await seedErrand(app, { a, b, state: "open", x: x.id, y: z.id, nextSide: "target" });
    // An incoming open thread toward X (B's Agent Y asks X): what milestone 1 answers an unnamed ask with (`in_thread`).
    const w = await agentOf(b, "wu", "阿吴");
    await seedErrand(app, { a: b, b: a, state: "open", x: w.id, y: x.id, nextSide: "target" });
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    await report(t2.errand.id, "阿白问你周末去不去");
    const { got } = await turn("好的，都可以", { built: LIFTED });
    expect(got.state).toBe("ambiguous");
    expect([...(got.handles ?? [])].sort()).toEqual([y.handle, z.handle].sort());
    expect(await count("errand_extensions")).toBe(0);
    expect(asked).toEqual([]);
  });

  test("as shipped, unnamed after a report: not_named, as milestone 1", async () => {
    const s = await openThread();
    await report(s.errand.id, "阿默问你 5 月哪几天有空");
    expect((await turn("5 月 2 号到 6 号")).got.state).toBe("not_named");
    expect(await count("errand_extensions")).toBe(0);
  });
});

/** The script of an extension's pass: `use` by text, the vault note question by text (a choice), RELATED by text. */
const passScript =
  (o: { use: (t: string) => number | undefined; related?: (t: string) => number | undefined; vault?: (t: string) => Record<string, number> | undefined }) =>
  (state: string, questions: readonly { key: string }[]): ScriptedAnswers => {
    const out: ScriptedAnswers = {};
    if (state.startsWith("{")) {
      const notes = (JSON.parse(state) as { notes: Record<string, string> }).notes;
      for (const q of questions) {
        const [question, key] = q.key.split("_") as [string, string];
        const p = question === "use" ? o.use(notes[key]!) : o.related?.(notes[key]!);
        if (p !== undefined) out[q.key] = p;
      }
      return out;
    }
    const note = state.slice(state.lastIndexOf("\n") + 1);
    const v = o.vault?.(note);
    if (v !== undefined) out[NAMED_QUESTION.key] = v;
    return out;
  };
const pointed = (p: number): Record<string, number> => Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((k) => [k, k === "pointed" ? p : k === "unrelated" ? 1 - p : 0]));
const written = (p: number): Record<string, number> => Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((k) => [k, k === "written" ? p : k === "unrelated" ? 1 - p : 0]));

/** A note of A's; its id. */
async function note(text: string, vault = false): Promise<string> {
  return (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault, vault_by) values ($1, $2, $3, 'auto') returning id", [a.id, text, vault])).rows[0]!.id;
}
const listed = async (errandId: string) =>
  (await db.query<{ note_id: string; how: string; revision: number }>("select note_id, how, revision from errand_notes where errand_id = $1 order by how, note_id", [errandId])).rows;

/** X's open thread, a report delivered, and A's extension staged at R + 1 from `text` (the ask's row, as the continuation writes it). */
async function staged(text: string) {
  const s = await openThread();
  const r = await report(s.errand.id, "阿默问你对什么过敏，餐厅要提前说");
  const seq = await message(x.own, a.id, text);
  await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [seq], reportId: r.id }));
  return { ...s, reportId: r.id, seq };
}

describe("the extension's notes pass (D9, J3): R + 1, passed and owed in one commit", () => {
  test("use ≤ extensionUse, the report in the judge's state, a named vault note OFFERED (J3 → ask) though release, strong and tied; the rows at R + 1; passed, owed, notes_revision R + 1 and the run queued in S — A's card still at R", async () => {
    const s = await staged("告诉他我对什么过敏");
    const uses = [];
    for (let i = 1; i <= 5; i++) uses.push(await note(`喜欢的菜 ${i}`));
    const allergy = await note("我对花生过敏", true);
    judge.answer(passScript({ use: (t) => (t.startsWith("喜欢的菜") ? 0.9 : undefined), related: () => 0.1, vault: (t) => (t === "我对花生过敏" ? pointed(0.95) : undefined) }));
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("done");
    const got = await listed(s.errand.id);
    expect(got.filter((r) => r.how === "use")).toHaveLength(3);
    expect(got.filter((r) => r.how === "related").map((r) => r.note_id)).toEqual([allergy]);
    expect(got.every((r) => r.revision === 1)).toBe(true);
    expect(got.some((r) => r.how === "named")).toBe(false);
    const batched = judge.calls.find((c) => c.state.startsWith("{"))!;
    // The report as A read it (the delivered message; fix round 1, #4).
    const delivered = (await db.query<{ text: string }>(
      "select m.body ->> 'text' as text from errand_deliveries d join messages m on m.id = d.message_id where d.report_id = $1",
      [s.reportId],
    )).rows[0]!.text;
    expect(delivered).toContain("餐厅要提前说");
    expect(JSON.parse(batched.state)).toMatchObject({ instruction: "告诉他我对什么过敏", report: delivered });
    // The vault note question reads A's words only.
    expect(judge.calls.filter((c) => !c.state.startsWith("{")).every((c) => !c.state.includes("餐厅"))).toBe(true);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("passed");
    const e = (await readErrand(db, s.errand.id))!;
    expect(e).toMatchObject({ revision: 0, notesRevision: 1, state: "open" });
    // The vault card of revision 1, for A.
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'vault' and n = 1", [s.errand.id])).toBe(1);
    // The extension run queued in S at R + 1 (its obligation taken in the same commit).
    expect(told).toHaveLength(1);
    expect(told[0]!.errand).toEqual({ step: "extension", own: false, errandId: s.errand.id });
    expect((await db.query("select conversation_id, errand_step, errand_revision, lane, caller_id from agent_runs where errand_id = $1 and errand_step = 'extension'", [s.errand.id])).rows).toEqual([
      { conversation_id: s.s, errand_step: "extension", errand_revision: 1, lane: "own", caller_id: a.id },
    ]);
    expect(await count("errand_owed where errand_id = $1", [s.errand.id])).toBe(0);
    // Publish before use (D7): A's card lists nothing of revision 1 yet.
    const card = (await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: { steps: true, extensions: true } as const }))!;
    expect(card.notes).toEqual([]);
  });

  test("a typed vault note (A wrote it out) is still `typed`; a tie found only in the report releases nothing", async () => {
    const s = await staged("跟他说我对花生过敏");
    const typed = await note("我对花生过敏", true);
    const reportOnly = await note("餐厅要提前预订", true);
    judge.answer(passScript({ use: () => undefined, related: () => 0.1, vault: (t) => (t === "我对花生过敏" ? written(0.95) : pointed(0.95)) }));
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("done");
    const got = await listed(s.errand.id);
    expect(got.find((r) => r.note_id === typed)?.how).toBe("typed");
    expect(got.find((r) => r.note_id === reportOnly)?.how).toBe("related");
  });

  test("X busy in S: the run is not queued, but the obligation is in the pass's commit — the next queue takes it (the sweep's owed-run pass)", async () => {
    const s = await staged("告诉他我 5 月 2 号到 6 号有空");
    const busy = (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'agent', 0, '{}', now()) returning id`,
      [s.s, x.id, a.id],
    )).rows[0]!.id;
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("done");
    expect(told).toEqual([null]);
    expect((await db.query("select side, kind, revision from errand_owed where errand_id = $1", [s.errand.id])).rows).toEqual([{ side: "initiator", kind: "extension", revision: 1 }]);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("passed");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
    const queued = await db.tx(async (t) => {
      await t.query("select 1 from conversations where id = $1 for update", [s.s]);
      return takeOwed(t, { agentId: x.id, conversationId: s.s! }, { built: LIFTED, turnsPerSide: 20 });
    });
    expect(queued?.errand.step).toBe("extension");
    expect(queued?.conversationId).toBe(s.s);
  });

  test("one commit: when the row cannot pass (another revision's extension owed), nothing of the pass stands — no notes, no card, notes_revision unchanged, the row staged", async () => {
    const s = await staged("告诉他我对什么过敏");
    await note("喜欢的菜", false);
    await note("我对花生过敏", true);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'extension', 7)", [s.errand.id]);
    judge.answer(passScript({ use: () => 0.9, related: () => 0.9, vault: () => pointed(0.9) }));
    const before = (await readErrand(db, s.errand.id))!.notesRevision;
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("lost");
    expect(await listed(s.errand.id)).toEqual([]);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'vault'", [s.errand.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!.notesRevision).toBe(before);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("staged");
    expect(told).toEqual([]);
  });

  test("the thread ended while the judge was asked → lost: the row stays staged, nothing owed, nothing listed", async () => {
    const s = await staged("告诉他我对什么过敏");
    await note("喜欢的菜", false);
    judge.answer(passScript({ use: () => 0.9 }));
    await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [s.errand.id]);
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("lost");
    expect(await listed(s.errand.id)).toEqual([]);
    expect(await count("errand_owed where errand_id = $1", [s.errand.id])).toBe(0);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("staged");
  });

  test("the ask's `started` hook (startNotesPass) runs the staged extension's pass when lifted; as shipped it leaves the row staged", async () => {
    const s = await staged("告诉他我 5 月 2 号到 6 号有空");
    await note("喜欢的菜", false);
    judge.answer(passScript({ use: () => 0.9 }));
    await startNotesPass(notesDeps(), s.errand.id);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("staged");
    expect(await listed(s.errand.id)).toEqual([]);
    expect(await startNotesPass(notesDeps({ built: LIFTED }), s.errand.id)).toBe("done");
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("passed");
    expect((await listed(s.errand.id)).map((r) => [r.how, r.revision])).toEqual([["use", 1]]);
  });
});

/** An extension passed at R + 1 (a `use` note listed at R + 1), and its run running in S. */
async function passedWithRun(o: { nextSide?: "initiator" | "target" } = {}) {
  const s = await openThread(o);
  const seq = await message(x.own, a.id, "告诉他我 5 月 2 号到 6 号有空");
  const useNote = await note("喜欢靠海的酒店");
  await db.tx(async (t) => {
    await addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [seq], reportId: null });
    await t.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 1, 'owner', o.id, ${exactTs("o.updated_at")}, false, 'use' from owner_notes o where o.id = $2`,
      [s.errand.id, useNote],
    );
    await t.query("update errands set notes_revision = 1 where id = $1", [s.errand.id]);
    expect(await passExtension(t, s.errand.id, 1)).toBe(true);
    await t.query("delete from errand_owed where errand_id = $1 and kind = 'extension'", [s.errand.id]);
  });
  const runId = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at,
                             errand_id, errand_step, errand_revision)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', now(), $4, 'extension', 1) returning id`,
    [s.s, x.id, a.id, s.errand.id],
  )).rows[0]!.id;
  return { ...s, runId, useNote };
}
const TEXT = "我主人说 5 月 2 号到 6 号都有空";

describe("the extension's post (acceptExtension, D7)", () => {
  test("posted: X's message in S (the run's), the revision R + 1, the row posted, the version raised, counted on the fuse; A's card lists the R + 1 note from that commit; A's `said` line; Y's answer owed, X's step no more", async () => {
    const s = await passedWithRun({ nextSide: "initiator" });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 0)", [s.errand.id]);
    const before = (await readErrand(db, s.errand.id))!;
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("posted");
    const msg = (await db.query<{ seq: string; sender_id: string; text: string; client_txn: string }>(
      "select seq::text as seq, sender_id, body ->> 'text' as text, client_txn from messages where conversation_id = $1 and sender_id = $2",
      [s.s, x.id],
    )).rows;
    expect(msg).toHaveLength(1);
    expect(msg[0]).toMatchObject({ text: TEXT, client_txn: s.runId });
    const e = (await readErrand(db, s.errand.id))!;
    expect(e).toMatchObject({ revision: 1, extensions: 1, initiatorFuse: before.initiatorFuse + 1, nextSide: "target", state: "open" });
    expect(e.version).toBeGreaterThan(before.version);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("posted");
    const card = (await ownerCardOf(db, s.errand.id, { errandsOn: true, socialOn: true, built: { steps: true, extensions: true } as const }))!;
    expect(card.notes.map((n) => n.id)).toEqual([s.useNote]);
    expect((await db.query("select owner_id, kind, code, n::int as n from errand_deliveries where errand_id = $1 and kind = 'line'", [s.errand.id])).rows).toEqual([
      { owner_id: a.id, kind: "line", code: "said", n: Number(msg[0]!.seq) },
    ]);
    // Y answers next: queued now (Y is free in S), with the revision the post raised; X's step is owed no more.
    expect(await count("errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [s.errand.id])).toBe(0);
    expect((await db.query("select errand_step, errand_turn, errand_revision from agent_runs where errand_id = $1 and agent_id = $2", [s.errand.id, y.id])).rows).toEqual([
      { errand_step: "answer", errand_turn: 1, errand_revision: 1 },
    ]);
    expect(told.at(-1)?.errand.step).toBe("answer");
    // The card push survives a crash (S2's mark).
    expect(await count("errand_marks where key = $1", [`errand-cards-stale:${s.errand.id}`])).toBe(1);
  });

  test("private: a vault note staged at R + 1 (typed) is held against revision R — nothing posted, nothing raised", async () => {
    const s = await passedWithRun();
    const typed = await note("我对花生过敏很严重", true);
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 1, 'owner', o.id, ${exactTs("o.updated_at")}, true, 'typed' from owner_notes o where o.id = $2`,
      [s.errand.id, typed],
    );
    judge.answer(() => ({ "reveals*": 0.1 }));
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, "主人说他我对花生过敏很严重")).toBe("private");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ revision: 0, extensions: 0 });
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("passed");
  });

  test("private: `reveals` fails closed (no threshold: every unreleased item a hit)", async () => {
    const s = await passedWithRun();
    await note("工资卡密码 9921", true);
    expect(await acceptExtension(extDeps({ built: LIFTED, c: config({ revealsAt: null }) }), s.runId, TEXT)).toBe("private");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
  });

  test("clean with reveals asked: posted", async () => {
    const s = await passedWithRun();
    await note("工资卡密码 9921", true);
    judge.answer(() => ({ "reveals*": 0.1 }));
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("posted");
  });

  test("refused: not built; the row not passed; the thread ended; the run not running; a second call of the same run", async () => {
    const s = await passedWithRun();
    expect(await acceptExtension(extDeps(), s.runId, TEXT)).toBe("refused");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [s.runId]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    await db.query("update agent_runs set status = 'running', finished_at = null where id = $1", [s.runId]);
    await db.query("update errand_extensions set state = 'staged' where errand_id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    await db.query("update errand_extensions set state = 'passed' where errand_id = $1", [s.errand.id]);
    await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    await db.query("update errands set state = 'open', end_reason = null where id = $1", [s.errand.id]);
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("posted");
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(1);
    expect((await readErrand(db, s.errand.id))!.extensions).toBe(1);
  });
});

/** The run's `interrupted` mark. */
const interrupted = async (runId: string) => (await db.query<{ i: string | null }>("select interrupted as i from agent_runs where id = $1", [runId])).rows[0]!.i;
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, code", [errandId])).rows;
const owedOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string; revision: number }>("select side, kind, revision from errand_owed where errand_id = $1 order by side, kind", [errandId])).rows;

describe("fix round 1: the extension's post under its locks (#2, #3, #5, #6)", () => {
  test("#2: crossOwner switched off before the post → nothing posted; the thread ended `unavailable (switch)` in that commit, the run marked `access_ended`, both finals owed", async () => {
    const s = await passedWithRun();
    expect(await acceptExtension(extDeps({ built: LIFTED, c: config({ crossOwner: false }) }), s.runId, TEXT)).toBe("refused");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "ended", endReason: "unavailable", endCause: "switch", revision: 0 });
    expect(await interrupted(s.runId)).toBe("access_ended");
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", revision: 0 },
      { side: "target", kind: "final", revision: 0 },
    ]);
  });

  test("#2: Y's way to X closed (Y's row for X gone) → nothing posted; the thread ended `declined` by the post", async () => {
    const s = await passedWithRun();
    await db.query("delete from agent_contacts where agent_id = $1 and subject_id = $2", [y.id, x.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "ended", endReason: "declined" });
    expect(await interrupted(s.runId)).toBe("access_ended");
  });

  test("#5: past 72 hours at the post (the clock read under the locks) → nothing posted; settled by the fuse (`hours`), both finals owed, A and B read `fuse_hours`", async () => {
    const s = await passedWithRun();
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "done", fuse: "hours", revision: 0 });
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("passed");
    expect(await interrupted(s.runId)).toBe("errand_ended");
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", revision: 0 },
      { side: "target", kind: "final", revision: 0 },
    ]);
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "fuse_hours" }, { owner_id: b.id, code: "fuse_hours" }]));
  });

  test("#5: a side at the fuse (`turnsPerSide` posts) → nothing posted; settled by the fuse (`turns`), both finals owed", async () => {
    const s = await passedWithRun();
    await db.query("update errands set target_fuse = 20 where id = $1", [s.errand.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("refused");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "done", fuse: "turns" });
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "fuse_turns" }, { owner_id: b.id, code: "fuse_turns" }]));
  });

  test("#3: a privacy hit is recorded in a commit of its own — the thread ended `private` (A's line), B told `peer_stopped`, both finals owed, the run marked: the extension never wedges the thread", async () => {
    const s = await passedWithRun();
    const typed = await note("我对花生过敏很严重", true);
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 1, 'owner', o.id, ${exactTs("o.updated_at")}, true, 'typed' from owner_notes o where o.id = $2`,
      [s.errand.id, typed],
    );
    judge.answer(() => ({ "reveals*": 0.1 }));
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, "主人说他我对花生过敏很严重")).toBe("private");
    expect(await count("messages where conversation_id = $1 and sender_id = $2", [s.s, x.id])).toBe(0);
    expect((await readErrand(db, s.errand.id))!).toMatchObject({ state: "ended", endReason: "private", revision: 0 });
    expect(await interrupted(s.runId)).toBe("errand_ended");
    expect(await linesOf(s.errand.id)).toEqual(expect.arrayContaining([{ owner_id: a.id, code: "private" }, { owner_id: b.id, code: "peer_stopped" }]));
    expect(await owedOf(s.errand.id)).toEqual([
      { side: "initiator", kind: "final", revision: 0 },
      { side: "target", kind: "final", revision: 0 },
    ]);
  });

  test("#6: Y's answer owed already at R (Y busy in S) → the post refreshes it to R + 1, the revision Y's admission reads", async () => {
    const s = await passedWithRun();
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $4, 'others', 'agent', 0, '{}', now())`,
      [s.s, y.id, b.id, a.id],
    );
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'target', 'answer', 0)", [s.errand.id]);
    expect(await acceptExtension(extDeps({ built: LIFTED }), s.runId, TEXT)).toBe("posted");
    expect(await owedOf(s.errand.id)).toEqual([{ side: "target", kind: "answer", revision: 1 }]);
  });
});

describe("fix round 1: the extension's pass (#4, #7, #8)", () => {
  test("#4: the report in the judge's state is the report AS DELIVERED to A (links stripped), not the raw report row", async () => {
    const s = await openThread();
    await db.tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "interim", text: "阿默问你 https://menu.example.test/x 想吃什么" }));
    await deliver({ db, config: config(), log }, s.errand.id);
    const r = (await db.query<{ id: string }>("select id from errand_reports where errand_id = $1", [s.errand.id])).rows[0]!.id;
    const seq = await message(x.own, a.id, "告诉他我想吃海鲜");
    await db.tx((t) => addExtension(t, { errandId: s.errand.id, revision: 1, callSeqs: [seq], reportId: r }));
    await note("喜欢的菜 1");
    judge.answer(passScript({ use: () => 0.9 }));
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("done");
    const state = JSON.parse(judge.calls.find((c) => c.state.startsWith("{"))!.state) as { report: string };
    expect(state.report).toContain("阿默问你");
    expect(state.report).not.toContain("example.test");
  });

  test("#7: as shipped, `extensionPass` called directly does nothing — no judge call, the row staged", async () => {
    const s = await staged("告诉他我对什么过敏");
    await note("喜欢的菜", false);
    judge.answer(passScript({ use: () => 0.9 }));
    expect(await extensionPass(notesDeps(), s.errand.id, 1)).toBe("lost");
    expect(judge.calls).toEqual([]);
    expect((await readExtension(db, s.errand.id, 1))!.state).toBe("staged");
    expect((await readErrand(db, s.errand.id))!.notesStartedAt).toBeNull();
  });

  test("#7: a thread no longer open at R is never leased nor judged (a recovery after each lease expiry asks nothing)", async () => {
    const s = await staged("告诉他我对什么过敏");
    await note("喜欢的菜", false);
    judge.answer(passScript({ use: () => 0.9 }));
    await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [s.errand.id]);
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("lost");
    expect(judge.calls).toEqual([]);
    expect((await readErrand(db, s.errand.id))!.notesStartedAt).toBeNull();
  });

  test("#8: a vault note offered at R already is not offered again — no vault card of R + 1 that would list nothing", async () => {
    const s = await staged("告诉他我对什么过敏");
    const allergy = await note("我对花生过敏", true);
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 0, 'owner', o.id, ${exactTs("o.updated_at")}, true, 'related' from owner_notes o where o.id = $2`,
      [s.errand.id, allergy],
    );
    judge.answer(passScript({ use: () => undefined, related: () => 0.9, vault: () => pointed(0.95) }));
    expect(await extensionPass(notesDeps({ built: LIFTED }), s.errand.id, 1)).toBe("done");
    expect(await listed(s.errand.id)).toEqual([{ note_id: allergy, how: "related", revision: 0 }]);
    expect(await count("errand_deliveries where errand_id = $1 and kind = 'vault' and n = 1", [s.errand.id])).toBe(0);
  });
});
