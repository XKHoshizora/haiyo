import { describe, expect, test } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { EXTENSION_NO_WORDS, EXTENSION_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { deliver, ownerCardOf } from "../src/errands/deliver.ts";
import { runEnded } from "../src/errands/engine.ts";
import { createAcceptExtension } from "../src/errands/extension.ts";
import { loadExtension } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addDelivery, addExtension, passExtension, readErrand, readExtension, takeOwed } from "../src/errands/store.ts";
import type { Judge } from "../src/judge/client.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, R7 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R7; D7, D9): X's extension RUN — its input at
 * revision R plus the extension's own instruction (nothing staged at R + 1 is usable before the post publishes it), its text guarded against
 * revision R, and its post through S3's `AcceptExtension` (the revision raised to R + 1, the card version bumped, the row `posted`, in one
 * commit). A lost extension run is owed again once, then the thread ends lost. Every rule runs with the clamp lifted through the `built`
 * dependency; with the shipped constants an extension is never begun (milestone 1 unchanged). The app here is SHIPPED.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED: Built = { steps: true, extensions: true };
const CLAMPED: Built = { steps: false, extensions: false };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };

const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, revealsAt: 0.5 },
  tools: { ...app.deps.config.tools, enabled: true, web: { ...app.deps.config.tools.web, enabled: true, pointsMicroPerSearch: 770_350, costMicroUsdPerSearch: 2000 } },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const cleanJudge = () => scriptedJudge().answer(() => ({ "reveals_*": 0.1 }));

function rig(built: Built, o: { gateway?: ScriptedGateway; judge?: Judge | null } = {}) {
  const c = config();
  const judge = o.judge === undefined ? cleanJudge() : o.judge;
  const queries: string[] = [];
  const engine: WebEngine = { name: "fake", searchWeb: async (q) => (queries.push(q), { results: [] }) };
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    consultOwner: async () => "noted",
    acceptExtension: createAcceptExtension({ db, judge, config: c, log, built }),
  };
  const gateway = o.gateway ?? scriptedGateway();
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db, blobs, searches, config: c, log, errands, webEngine: engine });
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built, toolbox, judge });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway, queries };
}

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

/** What must never reach an extension's request (D7), and what must. Each a distinct marker. */
const NEVER = {
  raw: "原始托付甲乙丙丁说一下周末",
  unlisted: "未列出笔记子丑寅卯",
  vault: "主人下周三去医院复查身体",
  staged: "暂存笔记辰巳午未靠海",
  hearsay: "传闻申酉戌亥要出差",
  other: "别处对话天地玄黄",
} as const;
const ALWAYS = {
  opening: "开场白 你好 我主人想约你主人周末吃饭",
  later: "后来补充 顺便问问能不能带狗",
  listed: "列出笔记 喜欢川菜",
  y: "对方说 周六可以几点",
  b: "对方主人说 最好下午",
} as const;
const EXTENSION = "这次补充 告诉他我五月二号到六号都有空";

type Ready = SeededErrand & { s: string; a: Actor; b: Actor; run: string; staged: string };

/** A version a note is written at (one minute apart, a day ago). */
const at = (m: number) => `now() - interval '1 day' + make_interval(mins => ${m})`;

/**
 * A cross-owner thread of A's X with B's Y at revision 1 (R), open: the opening, Y's answer, B's word; A's instructions at revisions 0 (the
 * raw one) and 1; a note listed `use` at 1; A's extension at revision 2 (R + 1) — its instruction in A's own conversation (none for a 说 on
 * the vault card: `words` false), its row `passed` with its obligation, a note staged `use` at 2 by its pass; an unlisted note, a vault note,
 * a hearsay item, A's word elsewhere. X's extension run queued in S (lifted).
 */
async function extensionReady(tag: string, o: { words?: boolean; web?: boolean; stagedVault?: boolean } = {}): Promise<Ready> {
  const a = await signUp(app, `r7a_${tag}`);
  const b = await signUp(app, `r7b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  const id = e.errand.id;
  await db.query(
    `update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null, memory = true, shared_notes = true,
            web_search = $2 where principal_id = any($1::uuid[])`,
    [[e.x, e.y], o.web === true],
  );
  await say(s, e.x, ALWAYS.opening, `errand:${id}:opening`);
  await say(s, e.y, ALWAYS.y, `y-${tag}`);
  await say(s, b.id, ALWAYS.b, `b-${tag}`);
  const askRun = (await db.query<{ id: string }>("insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id", [e.own, e.x, a.id])).rows[0]!.id;
  const instruct = async (text: string, rev: number, outcome: string) => {
    const seq = await say(e.own, a.id, text, `i-${tag}-${rev}`);
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, $4, $5, $6)", [e.own, seq, askRun, outcome, id, rev]);
    return seq;
  };
  await instruct(NEVER.raw, 0, "started");
  await instruct(ALWAYS.later, 1, "extended");
  const extensionSeq = o.words === false ? null : await instruct(EXTENSION, 2, "extended");
  await say(e.own, a.id, NEVER.other, `o-${tag}`);
  const note = async (text: string, vault: boolean, m: number) =>
    (await db.query<{ id: string }>(`insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, $3, ${at(m)}) returning id`, [a.id, text, vault])).rows[0]!;
  const listed = await note(ALWAYS.listed, false, 1);
  await note(NEVER.unlisted, false, 2);
  await note(NEVER.vault, true, 3);
  const vaultStaged = o.stagedVault === true;
  const staged = await note(NEVER.staged, vaultStaged, 4);
  const listAt = (n: { id: string }, rev: number, how: string, vault: boolean) =>
    db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, $2, 'owner', o.id, ${exactTs("o.updated_at")}, $4, $5 from owner_notes o where o.id = $3`,
      [id, rev, n.id, vault, how],
    );
  await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', $3, now())", [e.x, e.own, NEVER.hearsay]);
  await db.query("update errands set opening_text = $2, revision = 1, notes_revision = 2, initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [id, ALWAYS.opening]);
  await listAt(listed, 1, "use", false);
  await listAt(staged, 2, vaultStaged ? "typed" : "use", vaultStaged);
  const queued = await db.tx(async (t) => {
    await addExtension(t, { errandId: id, revision: 2, callSeqs: extensionSeq === null ? [] : [extensionSeq], reportId: null });
    if (!(await passExtension(t, id, 2))) throw new Error("extension not passed");
    await lockConversation(t, s);
    return takeOwed(t, { agentId: e.x, conversationId: s }, LIFT20);
  });
  if (queued === null || queued.errand.step !== "extension") throw new Error("extension not queued");
  return { ...e, s, a, b, run: queued.run.id, staged: staged.id };
}

const requestOf = (g: ScriptedGateway, i: number) => JSON.stringify({ system: g.calls[i]!.system, messages: g.calls[i]!.messages });
const xMessages = async (s: string, x: string) => (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 order by seq", [s, x])).rows.map((r) => r.text);
const extensionRuns = async (errandId: string) =>
  (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1 and errand_step = 'extension' order by created_at, id", [errandId])).rows;
const dropQueued = (errandId: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [errandId]);
const cardNotes = async (errandId: string) => (await ownerCardOf(db, errandId, { errandsOn: true, socialOn: true, built: LIFTED }))!.notes.map((n) => n.id);

describe("R7 (D7): the extension's input — revision R's set, its own instruction, the thread; nothing staged", () => {
  test("loadExtension: revision R's listed notes and released instructions, the extension's own instruction apart, the thread", async () => {
    const r = await extensionReady("load");
    const input = await loadExtension(db, { errandId: r.errand.id, revision: 2, conversationId: r.s, upTo: 1_000_000, maxWeight: 6000 });
    expect(input.notes).toEqual([ALWAYS.listed]);
    expect(input.instructions).toEqual([ALWAYS.later]);
    expect(input.instruction).toBe(EXTENSION);
    expect(input.opening).toBe(ALWAYS.opening);
    expect(input.thread.map((m) => [m.from, m.text])).toEqual([
      ["you", ALWAYS.opening],
      ["them", ALWAYS.y],
      ["their_owner", ALWAYS.b],
    ]);
    await dropQueued(r.errand.id);
  });

  test("the request holds the opening, revision 1's instruction, the extension's instruction, the listed note and the thread — never revision 0's, the note staged at R + 1, unlisted, vault, hearsay or another conversation", async () => {
    const r = await extensionReady("leak");
    const w = rig(LIFTED);
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.gateway.calls).toHaveLength(1);
    const request = requestOf(w.gateway, 0);
    for (const t of [...Object.values(ALWAYS), EXTENSION]) expect(request).toContain(t.slice(-6));
    for (const t of Object.values(NEVER)) expect(request).not.toContain(t.slice(-6));
    expect(JSON.stringify(w.gateway.calls[0]!.messages)).toContain(EXTENSION_TURN);
    expect(request).not.toContain(EXTENSION_NO_WORDS.slice(0, 12));
  });

  test("a 说 on the vault card (no words of A's): the request says so, and still holds nothing staged", async () => {
    const r = await extensionReady("said", { words: false });
    const w = rig(LIFTED);
    w.gateway.reply("我主人刚补充了些情况，我们接着说。");
    expect(await w.worker.runOnce()).toBe(true);
    const request = requestOf(w.gateway, 0);
    expect(request).toContain(EXTENSION_NO_WORDS.slice(0, 12));
    expect(request).not.toContain(NEVER.staged.slice(-6));
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening, "我主人刚补充了些情况，我们接着说。"]);
  });
});

describe("R7 (D7): the post — publish before first use, in one commit (AcceptExtension)", () => {
  test("posted: X's text in S, the revision R + 1, the row posted, the version raised, A's card lists the staged note from that commit, A's `said` line, Y's answer queued at R + 1; the run done", async () => {
    const r = await extensionReady("post");
    await db.tx((t) => addDelivery(t, { errandId: r.errand.id, ownerId: r.a.id, agentId: r.x, kind: "card" }));
    await deliver({ db, config: config(), log }, r.errand.id);
    const before = (await readErrand(db, r.errand.id))!;
    expect(await cardNotes(r.errand.id)).not.toContain(r.staged);
    const w = rig(LIFTED);
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening, "我主人补充一下：五月二号到六号他都有空。"]);
    const e = (await readErrand(db, r.errand.id))!;
    expect(e).toMatchObject({ state: "open", revision: 2, extensions: before.extensions + 1, nextSide: "target" });
    expect(e.version).toBeGreaterThan(before.version);
    expect((await readExtension(db, r.errand.id, 2))!.state).toBe("posted");
    expect(await cardNotes(r.errand.id)).toContain(r.staged);
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [r.errand.id])).rows).toEqual([{ code: "said" }]);
    expect((await db.query("select errand_step, errand_revision, status from agent_runs where errand_id = $1 and agent_id = $2", [r.errand.id, r.y])).rows).toEqual([
      { errand_step: "answer", errand_revision: 2, status: "queued" },
    ]);
    expect(await extensionRuns(r.errand.id)).toEqual([{ status: "done", error: null }]);
    await dropQueued(r.errand.id);
  });

  test("guarded against revision R: the staged note (a vault note A typed, released only at R + 1) quoted → nothing posted, the thread ends private, the revision stays R", async () => {
    const r = await extensionReady("guard", { stagedVault: true });
    const w = rig(LIFTED);
    w.gateway.reply(`我主人说：${NEVER.staged}。`);
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason, e.revision]).toEqual(["ended", "private", 1]);
    expect((await readExtension(db, r.errand.id, 2))!.state).toBe("passed");
    expect((await extensionRuns(r.errand.id))[0]).toMatchObject({ status: "cancelled", error: "errand_ended" });
    await dropQueued(r.errand.id);
  });

  test("`reveals` fails closed (no judge): nothing posted, the thread ends private", async () => {
    const r = await extensionReady("nojudge");
    const w = rig(LIFTED, { judge: null });
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect((await readErrand(db, r.errand.id))!.endReason).toBe("private");
    await dropQueued(r.errand.id);
  });

  test("its search works from revision R: a query holding the staged note never leaves; offered search_web where X has it", async () => {
    const r = await extensionReady("web", { web: true });
    const w = rig(LIFTED);
    w.gateway.callTools([{ name: SEARCH_WEB, input: { query: NEVER.staged } }]).reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.gateway.calls[0]!.tools?.map((t) => t.name)).toEqual([SEARCH_WEB]);
    expect(w.queries).toEqual([]);
    expect((await readErrand(db, r.errand.id))!.revision).toBe(2);
    await dropQueued(r.errand.id);
  });
});

describe("R7 (D9): a lost extension run is owed again once, then the thread ends lost", () => {
  test("lost (the provider refused the call): owed again and queued at R + 1; lost again → ended unavailable (lost) on X's side, X's final owed", async () => {
    const r = await extensionReady("lost");
    const w = rig(LIFTED);
    w.gateway.fail("provider_rejected");
    expect(await w.worker.runOnce()).toBe(true);
    const queued = await db.query<{ errand_revision: number }>("select errand_revision from agent_runs where errand_id = $1 and errand_step = 'extension' and status = 'queued'", [r.errand.id]);
    expect(queued.rows).toEqual([{ errand_revision: 2 }]);
    expect((await readErrand(db, r.errand.id))!.state).toBe("open");
    w.gateway.fail("provider_rejected");
    expect(await w.worker.runOnce()).toBe(true);
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and errand_step = 'extension' and status = 'queued'", [r.errand.id])).rowCount).toBe(0);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason]).toEqual(["ended", "unavailable"]);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'final' union all select 1 from agent_runs where errand_id = $1 and errand_report = 'final'", [r.errand.id])).rowCount).toBeGreaterThan(0);
    await dropQueued(r.errand.id);
  });
});

describe("R7: milestone 1 unchanged", () => {
  test("clamped, a queued extension is never begun: no model call, nothing posted, the revision unchanged", async () => {
    const r = await extensionReady("clamped");
    const w = rig(CLAMPED);
    w.gateway.reply("不应发出");
    await w.worker.runOnce();
    expect(w.gateway.calls).toHaveLength(0);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect((await readErrand(db, r.errand.id))!.revision).toBe(1);
    await dropQueued(r.errand.id);
  });
});
