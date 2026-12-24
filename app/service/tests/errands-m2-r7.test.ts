import { describe, expect, test } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { EXTENSION_ANSWERING, EXTENSION_NO_WORDS, EXTENSION_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { basisHash, type QueueClamp } from "../src/errands/basis.ts";
import { guardState } from "../src/errands/guard.ts";
import { deliver, ownerCardOf } from "../src/errands/deliver.ts";
import { acceptExtension, extensionRetryKey } from "../src/errands/extension.ts";
import { loadExtension } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addDelivery, addExtension, passExtension, readErrand, readExtension, takeOwed } from "../src/errands/store.ts";
import type { Judge } from "../src/judge/client.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import { getMessage } from "../src/messages/read.ts";
import type { ModelGateway } from "../src/models/gateway.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { saying } from "./helpers/holding.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/** An extension is posted once at the next revision. A lost extension can retry once. */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFT20: QueueClamp = { turnsPerSide: 20 };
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
const dropNote = async (ownerId: string, text: string) =>
  db.query("delete from owner_notes where id = any($1::uuid[])", [await saying(db, text, "select id, text as words from owner_notes where owner_id = $1", [ownerId])]);

function rig(
  o: {
    gateway?: ScriptedGateway;
    judge?: Judge | null;
    beforeCall?: () => Promise<void>;
    results?: Array<{ url: string; title: string; snippet: string }>;
    contextTokens?: number;
    /** (R7x, finding 8: A's judge count for the day — 0, used up.) */
    judgePerOwnerDay?: number;
  } = {},
) {
  const plain = config();
  const base: Config = o.judgePerOwnerDay === undefined ? plain : { ...plain, errands: { ...plain.errands, judgePerOwnerDay: o.judgePerOwnerDay } };
  const c: Config = o.contextTokens === undefined ? base : { ...base, siteModels: base.siteModels.map((m) => ({ ...m, contextTokens: o.contextTokens! })) };
  const judge = o.judge === undefined ? cleanJudge() : o.judge;
  const queries: string[] = [];
  const engine: WebEngine = { name: "fake", searchWeb: async (q) => (queries.push(q), { results: o.results ?? [] }) };
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    consultOwner: async () => "noted",
    acceptExtension: (runId, text, cited) => acceptExtension({ db, judge, config: c, log }, runId, text, cited),
  };
  const gateway = o.gateway ?? scriptedGateway();
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db, blobs, searches, config: c, log, errands, webEngine: engine });
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, toolbox, judge });
  const hook = o.beforeCall;
  const models: ModelGateway =
    hook === undefined
      ? gateway
      : {
          async *stream(call) {
            await hook();
            yield* gateway.stream(call);
          },
          listModels: (p) => gateway.listModels(p),
        };
  const worker = createAgentWorker({ port, models, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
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
/** A private file's caption of A's, named by an instruction's call seqs (fix round 1, finding 1): never an instruction. */
const CAPTION = "私人扫描件说明乾坤震巽";

type Ready = SeededErrand & { s: string; a: Actor; b: Actor; run: string; staged: string };

/** A version a note is written at (one minute apart, a day ago). */
const at = (m: number) => `now() - interval '1 day' + make_interval(mins => ${m})`;

/**
 * A cross-owner thread of A's X with B's Y at revision 1 (R), open: the opening, Y's answer, B's word; A's instructions at revisions 0 (the
 * raw one) and 1; a note listed `use` at 1; A's extension at revision 2 (R + 1) — its instruction in A's own conversation (none for a 说 on
 * the vault card: `words` false), its row `passed` with its obligation, a note staged `use` at 2 by its pass; an unlisted note, a vault note,
 * a hearsay item, A's word elsewhere. X's extension run queued in S (lifted).
 */
async function extensionReady(
  tag: string,
  o: { words?: boolean; web?: boolean; stagedVault?: boolean; stagedText?: string; caption?: boolean; heavy?: number; report?: string } = {},
): Promise<Ready> {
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
  // (Fix round 1, finding 6: a thread heavier than the model's context holds whole.)
  for (let i = 0; i < (o.heavy ?? 0); i++) await say(s, i % 2 === 0 ? e.y : e.x, `${i}号长消息`.padEnd(3000, "长"), `h-${tag}-${i}`);
  const askRun = (await db.query<{ id: string }>("insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id", [e.own, e.x, a.id])).rows[0]!.id;
  // (Fix round 1, finding 1: with `caption`, each released instruction's call seqs also name a private file of A's with a caption.)
  const captioned = async (rev: number) =>
    db.tx(async (t) => {
      await lockConversation(t, e.own);
      const att = { id: "00000000-0000-0000-0000-000000000007", name: "scan.png", mime: "image/png", size: 10, inline: true };
      return Number((await insertMessage(t, e.own, a.id, "file", { text: `${CAPTION}${rev}`, attachment: att }, `c-${tag}-${rev}`)).seq);
    });
  const instruct = async (text: string, rev: number, outcome: string) => {
    const file = o.caption === true && rev >= 1 ? await captioned(rev) : null;
    const seq = await say(e.own, a.id, text, `i-${tag}-${rev}`);
    const seqs = file === null ? [seq] : [file, seq];
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $7::bigint[], $3, $4, $5, $6)", [e.own, seq, askRun, outcome, id, rev, seqs]);
    return seqs;
  };
  await instruct(NEVER.raw, 0, "started");
  await instruct(ALWAYS.later, 1, "extended");
  let reportId: string | null = null;
  if (o.report !== undefined) {
    reportId = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', $2) returning id", [id, o.report])).rows[0]!.id;
    const seq = await say(e.own, e.x, o.report, `rep-${tag}`);
    await db.query(
      "insert into errand_deliveries (errand_id, owner_id, agent_id, kind, report_id, message_id) select $1, $2, $3, 'report', $4, m.id from messages m where m.conversation_id = $5 and m.seq = $6",
      [id, a.id, e.x, reportId, e.own, seq],
    );
  }
  const extensionSeqs = o.words === false ? null : await instruct(EXTENSION, 2, "extended");
  await say(e.own, a.id, NEVER.other, `o-${tag}`);
  const note = async (text: string, vault: boolean, m: number) =>
    (await db.query<{ id: string }>(`insert into owner_notes (owner_id, text, vault, updated_at) values ($1, $2, $3, ${at(m)}) returning id`, [a.id, text, vault])).rows[0]!;
  const listed = await note(ALWAYS.listed, false, 1);
  await note(NEVER.unlisted, false, 2);
  await note(NEVER.vault, true, 3);
  const vaultStaged = o.stagedVault === true;
  const staged = await note(o.stagedText ?? NEVER.staged, vaultStaged, 4);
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
    await addExtension(t, { errandId: id, revision: 2, callSeqs: extensionSeqs ?? [], reportId });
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
const cardNotes = async (errandId: string) => (await ownerCardOf(db, errandId, { errandsOn: true, socialOn: true }))!.notes.map((n) => n.id);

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
    await extensionReady("leak");
    const w = rig();
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.gateway.calls).toHaveLength(1);
    const request = requestOf(w.gateway, 0);
    for (const t of [...Object.values(ALWAYS), EXTENSION]) expect(request).toContain(t.slice(-6));
    for (const t of Object.values(NEVER)) expect(request).not.toContain(t.slice(-6));
    expect(JSON.stringify(w.gateway.calls[0]!.messages)).toContain(EXTENSION_TURN);
    expect(request).not.toContain(EXTENSION_NO_WORDS.slice(0, 12));
  });

  test("the report the owner's words answer stands beside them: 「好」 says nothing by itself", async () => {
    const report = "小林的 Agent 说周日中午可以。你周日中午有空一起吃饭吗？";
    const r = await extensionReady("answers", { report });
    expect((await loadExtension(db, { errandId: r.errand.id, revision: 2, conversationId: r.s, upTo: 1_000_000, maxWeight: 6000 })).answering).toBe(report);
    const w = rig();
    w.gateway.reply("我主人周日中午可以。");
    expect(await w.worker.runOnce()).toBe(true);
    const system = JSON.stringify(w.gateway.calls[0]!.system);
    expect(system).toContain(EXTENSION_ANSWERING);
    expect(system).toContain(report);
  });

  test("which report: the one the owner's words quote, else the last above them; never one that came after them", async () => {
    const r = await extensionReady("which", { report: "他问你周六几点到。" });
    const answering = async () => (await loadExtension(db, { errandId: r.errand.id, revision: 2, conversationId: r.s, upTo: 1_000_000, maxWeight: 6000 })).answering;
    const deliver = async (n: number, text: string, seq?: number) => {
      const rep = (await db.query<{ id: string }>("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', $2, 'interim', $3) returning id", [r.errand.id, n, text])).rows[0]!.id;
      const at = seq ?? (await say(r.own, r.x, text, `rep-which-${n}`));
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, n, report_id, message_id) select $1, $2, $3, 'report', $7, $4, m.id from messages m where m.conversation_id = $5 and m.seq = $6", [r.errand.id, r.a.id, r.x, rep, r.own, at, n]);
      return at;
    };
    await deliver(2, "他又问要不要带伞。");
    expect(await answering()).toBe("他问你周六几点到。");
    // An older one, quoted by the owner's words, before the one just above them.
    const { rows } = await db.query<{ seq: string }>("select min(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [r.own, r.a.id]);
    const old = Number(rows[0]!.seq);
    await db.query("update messages set sender_id = $3, body = jsonb_build_object('text', '他问你想吃什么。', 'report', true) where conversation_id = $1 and seq = $2", [r.own, old, r.x]);
    await deliver(3, "他问你想吃什么。", old);
    expect(await answering()).toBe("他问你周六几点到。");
    await db.query(`update messages set body = body || '{"replyToSeq": ${old}}'::jsonb where conversation_id = $1 and seq = (select x.call_seqs[1] from errand_extensions x where x.errand_id = $2 and x.revision = 2)`, [r.own, r.errand.id]);
    expect(await answering()).toBe("他问你想吃什么。");
    await dropQueued(r.errand.id);
  });

  test("a 说 on the vault card (no words of A's): the request says so, and still holds nothing staged", async () => {
    const r = await extensionReady("said", { words: false });
    const w = rig();
    w.gateway.reply("我主人刚补充了些情况，我们接着说。");
    expect(await w.worker.runOnce()).toBe(true);
    const request = requestOf(w.gateway, 0);
    expect(request).toContain(EXTENSION_NO_WORDS.slice(0, 12));
    expect(request).not.toContain(NEVER.staged.slice(-6));
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening, "我主人刚补充了些情况，我们接着说。"]);
  });
});

describe("R7 (D7): the post — publish before first use, in one commit (AcceptExtension)", () => {
  test.each(["title", "url"] as const)("a vault passage in the cited %s (an address percent-encoded) is left out of the extension's message, which goes: only X's words end it", async (field) => {
    // The search and the answer carry none of the vault passage. Only the source that the answer actually cites
    // carries it: that stored, reader-visible page is left out, and the citation draws nothing (guard.ts `shownFields`).
    const digits = "314159265358979";
    const r = await extensionReady(field, { web: true, stagedVault: true, stagedText: digits });
    const encoded = [...digits].map((c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join("");
    const url = field === "url" ? `https://example.org/${encoded}` : "https://example.org/";
    const w = rig({ results: [{ url, title: field === "title" ? digits : "日历", snippet: "日期" }] });
    w.gateway.callTools([{ name: SEARCH_WEB, input: { query: "日历" } }]).reply("查到日期了。〔w1〕");
    expect(await w.worker.runOnce()).toBe(true);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason]).toEqual(["open", null]);
    expect((await xMessages(r.s, r.x)).length).toBe(2);
    const posted = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [r.s, r.x])).rows[0]!.body;
    expect([posted.webSources, posted.webCites, posted.plainLinks]).toEqual([undefined, undefined, true]);
    expect(JSON.stringify(posted).includes(digits) || JSON.stringify(posted).includes(encoded)).toBe(false);
    await dropQueued(r.errand.id);
  });

  test("posted: X's text in S, the revision R + 1, the row posted, the version raised, A's card lists the staged note from that commit, A's `said` line, Y's answer queued at R + 1; the run done", async () => {
    const r = await extensionReady("post");
    await db.tx((t) => addDelivery(t, { errandId: r.errand.id, ownerId: r.a.id, agentId: r.x, kind: "card" }));
    await deliver({ db, config: config(), log }, r.errand.id);
    const before = (await readErrand(db, r.errand.id))!;
    expect(await cardNotes(r.errand.id)).not.toContain(r.staged);
    const w = rig();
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
    const w = rig();
    w.gateway.reply(`我主人说：${NEVER.staged}。`);
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason, e.revision]).toEqual(["ended", "private", 1]);
    expect((await readExtension(db, r.errand.id, 2))!.state).toBe("passed");
    expect((await extensionRuns(r.errand.id))[0]).toMatchObject({ status: "cancelled", error: "errand_ended" });
    await dropQueued(r.errand.id);
  });

  test("`reveals` fails closed (no judge): nothing posted, the thread ends", async () => {
    const r = await extensionReady("nojudge");
    const w = rig({ judge: null });
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    // (Which ending — `unavailable (judge)` with A's `privacy_spent` — is pinned by "finding 8" below.)
    expect((await readErrand(db, r.errand.id))!.state).toBe("ended");
    await dropQueued(r.errand.id);
  });

  test("its search works from revision R: a query holding the staged note never leaves; offered search_web where X has it", async () => {
    const r = await extensionReady("web", { web: true });
    const w = rig();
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
    const w = rig();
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

/** A's lines on the errand's card (`kind = 'line'`), and B's, in the order written. */
const linesOf = async (errandId: string, ownerId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' order by id", [errandId, ownerId])).rows.map((r) => r.code);

describe("R7 fix round 1 (errm2-R7-review-codex.md)", () => {
  test("finding 1: a private file's caption that shares an instruction's call seqs is never an instruction — the extension's own or a released one", async () => {
    const r = await extensionReady("caption", { caption: true });
    const input = await loadExtension(db, { errandId: r.errand.id, revision: 2, conversationId: r.s, upTo: 1_000_000, maxWeight: 6000 });
    expect(input.instruction).toBe(EXTENSION);
    expect(input.instructions).toEqual([ALWAYS.later]);
    expect(JSON.stringify(input)).not.toContain(CAPTION);
    await dropQueued(r.errand.id);
  });

  test("finding 3: a staged vault note's 4-digit code (held at revision R) never leaves in an extension's query", async () => {
    const r = await extensionReady("code", { web: true, stagedVault: true, stagedText: "家里门禁密码是四八二一 号码 4821" });
    const w = rig();
    w.gateway.callTools([{ name: SEARCH_WEB, input: { query: "门禁 4821 怎么改" } }]).reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.queries).toEqual([]);
    expect((await readErrand(db, r.errand.id))!.revision).toBe(2);
    await dropQueued(r.errand.id);
  });

  test("finding 6: an extension whose whole thread does not fit is never given part of it — it ends too_long, visibly, and X's final is owed at R", async () => {
    const r = await extensionReady("long", { heavy: 6 });
    const w = rig({ contextTokens: 12_000 });
    const before = await xMessages(r.s, r.x);
    w.gateway.reply("不应发出");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.gateway.calls).toHaveLength(0);
    expect(await xMessages(r.s, r.x)).toEqual(before);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason, e.endCause, e.revision]).toEqual(["ended", "unavailable", "too_long", 1]);
    expect((await db.query("select revision from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'final'", [r.errand.id])).rows).toEqual([{ revision: 1 }]);
    await dropQueued(r.errand.id);
  });

  test("finding 7: an extension lost twice ends the thread with B told (`peer_stopped`), as the sweep's recovery does", async () => {
    const r = await extensionReady("lostb");
    const w = rig();
    w.gateway.fail("provider_rejected").fail("provider_rejected");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await w.worker.runOnce()).toBe(true);
    expect((await readErrand(db, r.errand.id))!.state).toBe("ended");
    expect(await linesOf(r.errand.id, r.b.id)).toContain("peer_stopped");
    await dropQueued(r.errand.id);
  });

  // ---- In errands/extension.ts and its neighbours (written needs 1, 2, 5 and 6 of the fix round).

  test("finding 2: a listed note A deletes while the extension's text is written is never posted to Y — the run is regenerated free, as a step's", async () => {
    const r = await extensionReady("moved");
    let calls = 0;
    const w = rig({
      beforeCall: async () => {
        if (calls++ === 0) await dropNote(r.a.id, ALWAYS.listed);
      },
    });
    w.gateway.reply(`我主人说：${ALWAYS.listed}。`).reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect((await xMessages(r.s, r.x)).join("")).not.toContain(ALWAYS.listed);
    // (R7x: nothing posted, no ending — the run marked `notes_changed` and owed again FREE: queued at R + 1, its one retry untouched.)
    expect(await extensionRuns(r.errand.id)).toEqual([
      { status: "cancelled", error: "notes_changed" },
      { status: "queued", error: null },
    ]);
    expect((await readErrand(db, r.errand.id))!).toMatchObject({ state: "open", revision: 1 });
    expect((await readExtension(db, r.errand.id, 2))!.state).toBe("passed");
    expect((await db.query("select 1 from errand_marks where key = $1", [extensionRetryKey(r.errand.id, 2)])).rowCount).toBe(0);
    // The regeneration reads the state as it is now and posts.
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening, "我主人补充一下：五月二号到六号他都有空。"]);
    expect((await readErrand(db, r.errand.id))!.revision).toBe(2);
    await dropQueued(r.errand.id);
  });

  test("finding 2: a moved basis comes before the privacy checks' ending, as at a step's post — regenerated, the thread still open", async () => {
    const r = await extensionReady("movedhit");
    let calls = 0;
    const w = rig({
      beforeCall: async () => {
        if (calls++ === 0) await dropNote(r.a.id, ALWAYS.listed);
      },
    });
    w.gateway.reply(`我主人说：${NEVER.vault}。`).reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect((await readErrand(db, r.errand.id))!.state).toBe("open");
    expect(await extensionRuns(r.errand.id)).toEqual([
      { status: "cancelled", error: "notes_changed" },
      { status: "queued", error: null },
    ]);
    await dropQueued(r.errand.id);
  });

  test("finding 2: the regeneration's own moved basis is a lost attempt — the one retry (`recoverExtension`), then its own free regeneration", async () => {
    const r = await extensionReady("moved2");
    let calls = 0;
    const w = rig({
      beforeCall: async () => {
        calls++;
        // The worker has admitted revision 2 against revision 1's notes. Read what admission wrote before moving those notes:
        // setting the basis here, as a hand-made run needs, would let the test pass even if admission never wrote it.
        if (calls === 1) {
          const saved = (await db.query("select errand_basis from agent_runs where id = $1", [r.run])).rows[0]!;
          expect(saved.errand_basis === basisHash(await guardState(db, r.errand.id, 1))).toBe(true);
          await dropNote(r.a.id, ALWAYS.listed);
        }
        // (A vault note of A's typed meanwhile: an unreleased item more, so the basis moves again.)
        if (calls === 2) await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [r.a.id, "新加的保险箱笔记"]);
        if (calls === 3) await dropNote(r.a.id, NEVER.vault);
      },
    });
    w.gateway.reply("第一次").reply("第二次").reply("还在核对。").reply("第三次");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await w.worker.runOnce()).toBe(true);
    // Run 1: free; run 2 (its regeneration, moved again): the engine's rule — the one retry spent, owed and queued again; nothing posted.
    expect(await extensionRuns(r.errand.id)).toEqual([
      { status: "cancelled", error: "notes_changed" },
      { status: "cancelled", error: "notes_changed" },
      { status: "queued", error: null },
    ]);
    expect((await db.query("select 1 from errand_marks where key = $1", [extensionRetryKey(r.errand.id, 2)])).rowCount).toBe(1);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    // Move the retry's input too. It cannot spend a second retry: only its own free regeneration can leave a fourth run.
    expect(await w.worker.runOnce()).toBe(true);
    expect(await extensionRuns(r.errand.id)).toEqual([
      { status: "cancelled", error: "notes_changed" },
      { status: "cancelled", error: "notes_changed" },
      { status: "cancelled", error: "notes_changed" },
      { status: "queued", error: null },
    ]);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening, "第三次"]);
    await dropQueued(r.errand.id);
  });

  /** Finding 8's ending, whichever way `reveals` could not run: nothing posted; `unavailable (judge)`; A reads `privacy_spent` alone, B `peer_stopped`; both finals owed. */
  const unjudgedEnding = async (r: Ready) => {
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason, e.endCause, e.revision]).toEqual(["ended", "unavailable", "judge", 1]);
    expect(await linesOf(r.errand.id, r.a.id)).toEqual(["privacy_spent"]);
    expect(await linesOf(r.errand.id, r.b.id)).toEqual(["peer_stopped"]);
    // (One final obligation a side: the closing's, written once.)
    const finals = await db.query<{ side: string }>("select side from errand_owed where errand_id = $1 and kind = 'final' order by side", [r.errand.id]);
    expect(finals.rows.map((f) => f.side)).toEqual(["initiator", "target"]);
    expect((await extensionRuns(r.errand.id))[0]).toMatchObject({ status: "cancelled", error: "errand_ended" });
  };

  test("finding 8: `reveals` with no judge configured is no privacy hit — the thread ends unavailable (judge), A reads `privacy_spent`, B `peer_stopped`", async () => {
    const r = await extensionReady("spent");
    const w = rig({ judge: null });
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    await unjudgedEnding(r);
    await dropQueued(r.errand.id);
  });

  test("finding 8: `reveals` with A's judge count used up is no privacy hit either — the same ending", async () => {
    const r = await extensionReady("spentcount");
    const w = rig({ judgePerOwnerDay: 0 });
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    await unjudgedEnding(r);
    await dropQueued(r.errand.id);
  });

  test("finding 8: a real hit stays `private` — the judge says the text reveals a vault note; A reads `private`, B `peer_stopped`", async () => {
    const r = await extensionReady("realhit");
    const w = rig({ judge: scriptedJudge().answer(() => ({ "reveals_*": 0.9 })) });
    w.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    const e = (await readErrand(db, r.errand.id))!;
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "private", null]);
    expect(await linesOf(r.errand.id, r.a.id)).not.toContain("privacy_spent");
    expect(await linesOf(r.errand.id, r.b.id)).toEqual(["peer_stopped"]);
    await dropQueued(r.errand.id);
  });

  test("finding 9: a searched extension keeps its sources and cites in the message it posts — and its readers get `plainLinks`, as a step's", async () => {
    const r = await extensionReady("cites", { web: true });
    const w = rig({ results: [{ url: "https://weather.example.test/a", title: "成都天气", snippet: "周六晴" }] });
    w.gateway.callTools([{ name: SEARCH_WEB, input: { query: "成都 周六 天气" } }]).reply("我主人补充：五月二号到六号都有空，那天成都晴〔w1〕。");
    expect(await w.worker.runOnce()).toBe(true);
    const row = (await db.query<{ seq: string; body: { text: string; webSources?: unknown[]; webCites?: Array<{ at: number; n: number }> } }>(
      "select seq::text as seq, body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1",
      [r.s, r.x],
    )).rows[0]!;
    // Stored as `postAsAgent` stores a step's (`citedFields`): the page handed, its token out of the text, where the text cites it.
    expect(row.body.webSources).toEqual([{ n: 1, url: "https://weather.example.test/a", title: "成都天气" }]);
    expect(row.body.text).not.toContain("〔w1〕");
    expect(row.body.webCites).toEqual([{ at: row.body.text.indexOf("晴") + 1, n: 1 }]);
    // What B reads of it in S: the page, the cite, and its links shown as plain text.
    const wire = (await getMessage(db, r.b.id, r.s, Number(row.seq), app.deps.config))!;
    expect(wire).toMatchObject({ plainLinks: true, webSources: [{ n: 1, url: "https://weather.example.test/a", title: "成都天气" }], webCites: [{ n: 1 }] });
    await dropQueued(r.errand.id);
  });

  test("finding 9: an extension that searched and cites nothing still keeps the pages it was handed (`plainLinks`); one that did not search keeps none", async () => {
    const r = await extensionReady("nocite", { web: true });
    const w = rig({ results: [{ url: "https://weather.example.test/b", title: "天气", snippet: "晴" }] });
    w.gateway.callTools([{ name: SEARCH_WEB, input: { query: "成都 天气" } }]).reply("我主人补充一下：五月二号到六号他都有空。 https://example.test/uncited");
    expect(await w.worker.runOnce()).toBe(true);
    const body = async (s: string, x: string) =>
      (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [s, x])).rows[0]!.body;
    const searched = await body(r.s, r.x);
    expect(searched.webSources).toEqual([{ n: 1, url: "https://weather.example.test/b", title: "天气" }]);
    expect(searched.webCites).toBeUndefined();
    const seq = (await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2", [r.s, r.x])).rows[0]!.seq;
    const wire = (await getMessage(db, r.b.id, r.s, Number(seq), app.deps.config))!;
    expect(wire.text?.includes("https://example.test/uncited")).toBe(true);
    expect(wire.plainLinks).toBe(true);
    expect(wire.webCites).toBeUndefined();
    await dropQueued(r.errand.id);
    const q = await extensionReady("noweb");
    const v = rig();
    v.gateway.reply("我主人补充一下：五月二号到六号他都有空。");
    expect(await v.worker.runOnce()).toBe(true);
    const plain = await body(q.s, q.x);
    // (No page handed: no source beside the text — `webFields` writes nothing, as for a step's reply. The other side's lines were
    // before it all the same, so its links are held to what it was given: agents/given.ts.)
    expect(plain).toEqual({ text: "我主人补充一下：五月二号到六号他都有空。", plainLinks: true });
    await dropQueued(q.errand.id);
  });
});

describe("an addition whose message was recalled while X was writing it", () => {
  test.each([
    ["clean", "我主人补充一下：五月二号到六号他都有空。"],
    ["hit", `我主人说：${NEVER.vault}。`],
  ])("is never said, and goes as if it had never been asked — words the privacy checks would stop too (%s): the thread stays open where it was, and X's own turn is taken", async (tag, text) => {
    const r = await extensionReady(`rc${tag}`);
    // (X's own turn was waiting behind the addition.)
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 1)", [r.errand.id]);
    const seq = (await db.query<{ seq: number }>("select call_seqs[1]::int as seq from errand_extensions where errand_id = $1 and revision = 2", [r.errand.id])).rows[0]!.seq;
    let recalled = 0;
    const w = rig({
      beforeCall: async () => {
        recalled = (await api(app, r.a, "POST", `/api/conversations/${r.own}/messages/${seq}/recall`, {})).status;
      },
    });
    w.gateway.reply(text);
    expect(await w.worker.runOnce()).toBe(true);
    expect(recalled).toBe(200);

    expect(await xMessages(r.s, r.x)).toEqual([ALWAYS.opening]);
    expect((await readErrand(db, r.errand.id))!).toMatchObject({ state: "open", revision: 1, notesRevision: 1, extensions: 0 });
    // Nothing of it is left: not its row, not the note it would have released, not its place among what A asked for.
    expect(await readExtension(db, r.errand.id, 2)).toBeNull();
    expect((await db.query("select 1 from errand_notes where errand_id = $1 and revision = 2", [r.errand.id])).rowCount).toBe(0);
    expect((await db.query("select revision from errand_instructions where errand_id = $1 and max_seq = $2", [r.errand.id, seq])).rows).toEqual([{ revision: null }]);
    // Neither owner is told anything, and it is not written again.
    expect((await db.query("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [r.errand.id])).rows).toEqual([]);
    expect(await extensionRuns(r.errand.id)).toEqual([{ status: "cancelled", error: "errand_ended" }]);
    expect((await db.query("select errand_step from agent_runs where errand_id = $1 and status = 'queued'", [r.errand.id])).rows).toEqual([{ errand_step: "step" }]);
    await dropQueued(r.errand.id);
  });
});
