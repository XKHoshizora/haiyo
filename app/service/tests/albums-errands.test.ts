import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { EXTENSION_DATA, extensionSystemText, PERSON_EXTENSION_DATA, PERSON_STEP_DATA, REPORT_DATA, STEP_DATA } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_MATERIAL, ASK_NOTES, askAgentTool } from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import { startReading } from "../src/attachments/reading/gate.ts";
import { childrenStarted } from "../src/attachments/reading/launch.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { BUILT, queueClamp } from "../src/errands/basis.ts";
import { deliver } from "../src/errands/deliver.ts";
import { runEnded, takeFinals } from "../src/errands/engine.ts";
import { loadExtension, loadReport, loadStep, unreadInThread } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { disclosedSet, settleErrand } from "../src/errands/store.ts";
import { withoutLinksAndCalls } from "../src/errands/text.ts";
import type { ToolState } from "../src/errands/types.ts";
import { insertMessage, type AlbumFiles, type MessageBody } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, PNG, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * Several attachments in one message, step 1 (design 2026-12-01 §7.2, S27, S28; §10 "Step 1"): errands and messages with files. A
 * message with files is never an errand instruction — when the asking run's calls hold the owner's file messages and no text message,
 * `ask_agent` answers `with_files`, never stored; with a text among them that text is read as before. A report is given a file message of
 * the thread as `{from, caption?, files: N}` (a captionless one too), and `unreadInThread` counts a file row, captionless or not. Albums go
 * through the real album route (switch on); the report runs on the real port, worker and database.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ATTACHMENTS_PER_MESSAGE: "10", ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const configWith = (): Config => ({
  ...app.deps.config,
  judge: null,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});

let txn = 0;
const upload = async (who: Actor, conv: string, name: string, data: Buffer | string = `file ${name} ${++txn}`): Promise<string> => {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename: name, type: "application/octet-stream", data }]),
  });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
/** An album of `names` sent by `who` in `conv` through the album route; its seq. */
const album = async (who: Actor, conv: string, names: string[], text?: string): Promise<number> => {
  const ids: string[] = [];
  for (const name of names) ids.push(await upload(who, conv, name, name.endsWith(".png") ? PNG : undefined));
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/albums`, { clientTxn: `ae${++txn}`, attachmentIds: ids, ...(text === undefined ? {} : { text }) });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
};
/** One file through today's route (§4.1), with its caption; its seq. */
const oneFile = async (who: Actor, conv: string, name: string, text?: string): Promise<number> => {
  const attachmentId = await upload(who, conv, name);
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { clientTxn: `ae${++txn}`, attachmentId, ...(text === undefined ? {} : { text }) });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
};
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { clientTxn: `ae${++txn}`, text });
  expect(sent.status, JSON.stringify(sent.json)).toBe(201);
  return sent.json.message.seq as number;
};

describe("ask_agent over messages with files (§7.2)", () => {
  /** The owner's Agent X, its own conversation. */
  async function owned(name: string): Promise<{ a: Actor; x: string; own: string }> {
    const a = await signUp(app, name);
    const made = await mustCreateAgent(app, a, { handle: `${name}x`, name: "小助", model: { source: "site", id: "fast" } });
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    return { a, x: made.id as string, own: made.conversationId as string };
  }
  /** The reply the owner's messages queued in X's own conversation, made running as a claim makes it, and what `ask_agent` shows its model. */
  async function asked(w: { a: Actor; x: string; own: string }): Promise<{ shown: Record<string, unknown>; calls: number[]; again: () => Promise<Record<string, unknown>> }> {
    const run = await db.query<{ id: string; calls: number[] }>(
      "update agent_runs set status = 'running', started_at = now() where agent_id = $1 and conversation_id = $2 and status = 'queued' returning id, call_seqs::int[] as calls",
      [w.x, w.own],
    );
    expect(run.rows).toHaveLength(1);
    const real: ErrandsDeps = { ...errandsNotBuilt, ask: createAskTool({ db, judge: null, config: configWith(), log }) };
    const scope = { id: run.rows[0]!.id, agentId: w.x, ownerId: w.a.id, conversationId: w.own, roundsWithResults: 0 } as unknown as RunScope;
    const call = async () => (await askAgentTool(real, scope)).output as Record<string, unknown>;
    return { shown: await call(), calls: run.rows[0]!.calls, again: call };
  }
  const instructions = async (own: string) => Number((await db.query<{ n: string }>("select count(*) n from errand_instructions where own_conversation_id = $1", [own])).rows[0]!.n);

  it("the note is the design's sentence", () => {
    expect(ASK_NOTES.with_files).toBe(
      "主人这次的话是和文件一起发的。带着文件的消息现在不能用来托办（文件带不过去）。用你自己的话告诉主人：想让你去找别的 Agent，就不带文件、单独说一次。",
    );
  });

  it("with_files is one of the seam's own states (types.ts `ToolState`): the `AskTool` seam answers it with no cast, and the tool shows it with its note", async () => {
    // (A compile-time check as much as a run-time one: `tsc --noEmit` refuses this double while `ToolState` lacks the state.)
    const state: ToolState = "with_files";
    const seam: ErrandsDeps = { ...errandsNotBuilt, ask: async () => ({ state }) };
    const scope = { id: "r", agentId: "x", ownerId: "a", conversationId: "c", roundsWithResults: 0 } as unknown as RunScope;
    expect((await askAgentTool(seam, scope)).output).toEqual({ about: ASK_MATERIAL, state: "with_files", note: ASK_NOTES.with_files });
  });

  it("an album whose caption asks for an errand: with_files, nothing stored, no errand — and the same answer when the tool is called again", async () => {
    const w = await owned("wfa");
    const seq = await album(w.a, w.own, ["a.png", "b.txt", "c.txt"], "请把这些文件转给阿默，问问他怎么看");
    const { shown, calls, again } = await asked(w);
    expect(calls).toEqual([seq]);
    expect(shown).toEqual({ about: ASK_MATERIAL, state: "with_files", note: ASK_NOTES.with_files });
    expect(await instructions(w.own)).toBe(0);
    expect((await db.query("select 1 from errands where own_conversation_id = $1", [w.own])).rowCount).toBe(0);
    expect(await again()).toEqual(shown);
    expect(await instructions(w.own)).toBe(0);
  });

  it("one file sent with a caption through today's route: with_files too; a captionless album as well", async () => {
    const one = await owned("wfo");
    await oneFile(one.a, one.own, "plan.txt", "去跟阿默说一声，看看这个");
    expect((await asked(one)).shown).toEqual({ about: ASK_MATERIAL, state: "with_files", note: ASK_NOTES.with_files });
    const bare = await owned("wfb");
    await album(bare.a, bare.own, ["a.txt", "b.txt"]);
    expect((await asked(bare)).shown.state).toBe("with_files");
  });

  it("a text message among the run's calls is read as before: the same answer as that text alone, not with_files", async () => {
    const alone = await owned("wfc");
    await say(alone.a, alone.own, "今天天气真不错");
    const expected = (await asked(alone)).shown;
    expect(expected.state).not.toBe("with_files");

    const both = await owned("wfd");
    const text = await say(both.a, both.own, "今天天气真不错");
    const files = await album(both.a, both.own, ["a.txt", "b.txt"], "顺便看看这些");
    const { shown, calls } = await asked(both);
    // The album folded into the reply the text queued: one run, both calls.
    expect(calls).toEqual([text, files]);
    expect(shown).toEqual(expected);
  });
});

describe("a report reads file messages (§7.2, S28)", () => {
  const OPENING = "你好，我替主人来问问周末的安排。";
  const ANSWER = "周六可以，下午三点以后。";
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok" };

  function rig() {
    const config = configWith();
    const gateway = scriptedGateway();
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    return { gateway, worker };
  }

  /**
   * A settled one-exchange thread of A's X with B's Y, both finals written: settling owes them and queues them (milestone 2: reports go by
   * obligation), and the rig's own worker makes them. `covered`: the endpoint X's final was written to.
   */
  async function settled(a: Actor, b: Actor, r = rig()): Promise<SeededErrand & { covered: number }> {
    const e = await seedErrand(app, { a, b, state: "open" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    const { turnsPerSide, lifetimeHours } = app.deps.config.errands;
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`);
      await insertMessage(t, e.s!, e.y, "text", { text: ANSWER }, `y-answer-${e.errand.id}`);
      await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, opening_text = $2, opened_at = now() - interval '1 hour' where id = $1", [e.errand.id, OPENING]);
      await settleErrand(t, e.errand.id, lifetimeHours, { built: BUILT });
      await takeFinals(t, e.errand.id, queueClamp(turnsPerSide, BUILT, lifetimeHours));
    });
    for (let i = 0; i < 2; i++) {
      r.gateway.reply("对方说周六下午可以。");
      expect(await r.worker.runOnce()).toBe(true);
    }
    expect((await db.query("select side, kind from errand_reports where errand_id = $1 order by side", [e.errand.id])).rows).toEqual([
      { side: "initiator", kind: "final" },
      { side: "target", kind: "final" },
    ]);
    const covered = (await db.query<{ upto: number }>("select upto_seq::int as upto from errand_reports where errand_id = $1 and side = 'initiator'", [e.errand.id])).rows[0]!.upto;
    return { ...e, covered };
  }
  const reportData = (call: { system: string }): { thread: Array<Record<string, unknown>> } => JSON.parse(call.system.split(`${REPORT_DATA}\n`)[1]!.split("\n")[0]!);
  const reportsOf = async (errandId: string) =>
    (await db.query<{ n: number; kind: string }>("select n, kind from errand_reports where errand_id = $1 and side = 'initiator' order by n", [errandId])).rows.map((r) => [r.n, r.kind]);

  /** The one clause every errand data sentence says of words and files (prompt.ts `FILES_DATA`). */
  const FILES_CLAUSE = "text 是写的话；caption 是和文件一起发来的话；files 是一条文件消息带的文件个数，图片也算（只发了文件、没写话的消息只有 files；和文字消息一起发的图片或文件不在其中）。文件本身你看不到。";

  it("REPORT_DATA says what files is", () => {
    expect(REPORT_DATA).toContain(FILES_CLAUSE);
  });

  it("so do the step's and the extension's data sentences, which are given the same entries (MA-STEP-FILES)", () => {
    for (const data of [STEP_DATA, PERSON_STEP_DATA, EXTENSION_DATA, PERSON_EXTENSION_DATA]) expect(data).toContain(FILES_CLAUSE);
  });

  it("what the clause says is exactly what a thread gives: words alone, a file message's count with or without its words, and nothing of a file sent with a text message", async () => {
    const e = await openThread(await signUp(app, "fda"), await signUp(app, "fdb"));
    const [bare, captioned, album, said] = await store(e.s!, e.y, [
      { attachment: albumFiles(1)[0]! },
      { text: "这是车票", attachment: albumFiles(2)[1]! },
      { attachments: albumFiles(3) },
      { text: "收到了吗" },
    ]);
    // An Agent's text reply that carries a file (as one that drew a picture or wrote a file does): a text message, its file not given.
    const carried = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return (await insertMessage(t, e.s!, e.y, "text", { text: "附上图片", attachment: albumFiles(2)[0]! }, null)).seq;
    });
    const step = await loadStep(db, { errandId: e.errand.id, revision: 0, conversationId: e.s!, upTo: carried, maxWeight: 10_000 });
    expect(step.thread.filter((m) => m.seq !== e.opening).map(({ seq, text, files, caption }) => ({ seq, text, files, caption }))).toEqual([
      { seq: bare, text: "", files: 1, caption: true },
      { seq: captioned, text: "这是车票", files: 1, caption: true },
      { seq: album, text: "", files: 3, caption: true },
      { seq: said, text: "收到了吗", files: undefined, caption: undefined },
      { seq: carried, text: "附上图片", files: undefined, caption: undefined },
    ]);
  });

  it("an extension's request gives a file message as a step's does: {from, files} with no caption, {from, caption, files} with one", () => {
    const thread = [
      { from: "you", text: "你好" },
      { from: "them", text: "", caption: true as const, files: 3 },
      { from: "them", text: "这是车票", caption: true as const, files: 2 },
    ];
    const at = new Date("2026-12-05T04:00:00Z");
    const system = extensionSystemText({ name: "小助", persona: "我是小助。" }, { displayName: "阿丽" }, { to: { name: "阿默", handle: "amo" }, opening: "开场", instructions: [], notes: [], thread, instruction: "周日也行" }, at, "Asia/Shanghai").text;
    const data = JSON.parse(system.split(`${EXTENSION_DATA}\n`)[1]!.split("\n")[0]!) as { thread: unknown };
    expect(data.thread).toEqual([{ from: "you", text: "你好" }, { from: "them", files: 3 }, { from: "them", caption: "这是车票", files: 2 }]);
  });

  it("B's album with a caption: a late report is given {from, caption, files: N}, never a file's name", async () => {
    const r = rig();
    const b = await signUp(app, "rab");
    const e = await settled(await signUp(app, "raa"), b, r);
    await album(b, e.s!, ["route-secret-a.png", "ticket-secret-b.txt"], "这是周日的路线图和车票");
    r.gateway.reply("对方发来了周日的路线图和车票。");
    expect(await r.worker.runOnce()).toBe(true);
    const call = r.gateway.calls.at(-1)!;
    expect(reportData(call).thread).toEqual([{ from: "their_owner", caption: "这是周日的路线图和车票", files: 2 }]);
    expect(call.system).not.toMatch(/secret/);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
    ]);
  });

  it("B's captionless album, and B's captionless single file: each is something to report — {from, files: N}, no caption", async () => {
    const r = rig();
    const b = await signUp(app, "rbb");
    const e = await settled(await signUp(app, "rba"), b, r);
    await album(b, e.s!, ["a.txt", "b.txt", "c.txt"]);
    r.gateway.reply("对方发来了三个文件。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(reportData(r.gateway.calls.at(-1)!).thread).toEqual([{ from: "their_owner", files: 3 }]);
    // The outbox puts that report in A's chat (its obligation is met by its message): only then is a later line something new to report.
    await deliver({ db, log, built: BUILT }, e.errand.id);

    await oneFile(b, e.s!, "map.txt");
    r.gateway.reply("对方又发来一个文件。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(reportData(r.gateway.calls.at(-1)!).thread).toEqual([{ from: "their_owner", files: 1 }]);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
      [3, "late"],
    ]);
  });

  it("unreadInThread: true for a captionless album from B past the last report's endpoint; false with nothing after it", async () => {
    const b = await signUp(app, "rcb");
    const e = await settled(await signUp(app, "rca"), b);
    expect(await unreadInThread(db, { errandId: e.errand.id, upTo: e.covered })).toBe(false);
    await album(b, e.s!, ["a.txt", "b.txt"]);
    expect(await unreadInThread(db, { errandId: e.errand.id, upTo: e.covered })).toBe(true);
  });
});

/** The files of an album body (`attachments`), `n` of them: their shape only — no loader reads a file. */
const albumFiles = (n: number): AlbumFiles =>
  Array.from({ length: n }, (_, i) => ({ id: `0f000000-0000-4000-8000-00000000000${i}`, name: `f${i}.txt`, size: 3, inline: false })) as AlbumFiles;
/** An open errand of A's X toward B's Y with its opening posted in S (seq 1 of S's thread); the seq of the opening. */
async function openThread(a: Actor, b: Actor): Promise<SeededErrand & { opening: number }> {
  const e = await seedErrand(app, { a, b, state: "open" });
  const opening = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    return (await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`)).seq;
  });
  await db.query("update errands set opening_text = '你好，我替主人来问问周末的安排。' where id = $1", [e.errand.id]);
  return { ...e, opening };
}
/** Messages `bodies` stored in `conv` by `sender` (kind `file` when the body has files), in order; their seqs. */
const store = (conv: string, sender: string, bodies: MessageBody[]) =>
  db.tx(async (t) => {
    await lockConversation(t, conv);
    const seqs: number[] = [];
    for (const body of bodies) seqs.push((await insertMessage(t, conv, sender, "attachments" in body || "attachment" in body ? "file" : "text", body, null)).seq);
    return seqs;
  });

describe("errands and file messages: the loaders' rules, each on its own", () => {
  it("an errand's instructions are its owner's TEXT messages only (a26efe32): a captioned file at an instruction's call seqs is never read — not by the disclosed set, a step's instructions or an extension's own", async () => {
    const a = await signUp(app, "ina");
    const e = await openThread(a, await signUp(app, "inb"));
    const [t0, t1, f1, t2, f2] = await store(e.own, a.id, [
      { text: "去问问小林周末的安排" },
      { text: "顺便问问能不能带狗" },
      { text: "私下的说明：这些照片别给别人看", attachments: albumFiles(2) },
      { text: "再问问几点到" },
      { text: "私下的说明：这张票也别外传", attachments: albumFiles(2) },
    ]);
    const asked = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [e.own, e.x, a.id, t0],
    );
    for (const [seqs, revision, outcome] of [[[t0!], 0, "started"], [[t1!, f1!], 1, "extended"]] as const) {
      await db.query(
        "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $3::bigint[], $4, $5, $6, $7)",
        [e.own, Math.max(...seqs), seqs, asked.rows[0]!.id, outcome, e.errand.id, revision],
      );
    }
    await db.query("update errands set revision = 1 where id = $1", [e.errand.id]);
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs) values ($1, 2, $2::bigint[])", [e.errand.id, [t2, f2]]);
    const range = { errandId: e.errand.id, conversationId: e.s!, upTo: e.opening, maxWeight: 10_000 };

    const disclosed = await disclosedSet(db, e.errand.id, { revision: 1 });
    expect(disclosed.instructions.filter((t) => t !== "")).toEqual(["去问问小林周末的安排", "顺便问问能不能带狗"]);
    expect((await loadStep(db, { ...range, revision: 1 })).instructions).toEqual(["顺便问问能不能带狗"]);
    expect((await loadExtension(db, { ...range, revision: 2 })).instruction).toBe("再问问几点到");
    const everything = JSON.stringify([disclosed, await loadStep(db, { ...range, revision: 1 }), await loadExtension(db, { ...range, revision: 2 })]);
    expect(everything).not.toContain("私下的说明");
  });

  it("a report's file entry is weighed before its caption is fitted (a26efe32): a page of captionless albums stops at the report's weight; a first entry with a long caption keeps room for its count", async () => {
    const e = await openThread(await signUp(app, "wta"), await signUp(app, "wtb"));
    const bare = await store(e.s!, e.y, Array.from({ length: 6 }, () => ({ attachments: albumFiles(2) })));
    const upTo = bare.at(-1)!;
    // Each captionless album weighs `files: 2` (3); a page of 10 holds three of them, and the opening (its own text) before.
    const page = (maxWeight: number, whole: boolean) =>
      loadReport(db, { errandId: e.errand.id, revision: 0, conversationId: e.s!, side: "initiator", upTo, maxWeight, ...(whole ? { whole: true as const, after: e.opening } : {}) });
    const files = (r: { thread: Array<{ files?: number }> }) => r.thread.filter((m) => m.files !== undefined).length;
    const opening = (await page(1_000, false)).thread[0]!;
    const room = 10 + Math.ceil(new TextEncoder().encode(opening.text).length / 3);
    const once = await page(room, false);
    expect([files(once), once.endpoint]).toEqual([3, bare[3]! - 1]);
    const paged = await page(10, true);
    expect([paged.thread.map((m) => m.files), paged.endpoint, paged.last]).toEqual([[2, 2, 2], bare[3]! - 1, false]);

    // The first entry of a page: a file with a caption too heavy for the page is given cut to what is left once its count is counted.
    const e2 = await openThread(await signUp(app, "wtc"), await signUp(app, "wtd"));
    const [long] = await store(e2.s!, e2.y, [{ text: "长".repeat(40), attachments: albumFiles(3) }]);
    const first = await loadReport(db, { errandId: e2.errand.id, revision: 0, conversationId: e2.s!, side: "initiator", upTo: long!, maxWeight: 12, whole: true, after: e2.opening });
    expect(first.thread[0]).toMatchObject({ files: 3, caption: true });
    // `files: 3` weighs 3: 9 of the 12 are left for the caption — three of its characters (3 bytes each).
    expect(first.thread[0]!.text).toBe("长".repeat(9));
  });

  it("with reading on (design 2026-12-09: not for errands), a step, a report and an extension over a thread with file messages start no reading child", async () => {
    expect(await startReading({ env: { READING_UNBOUNDED: "1" }, log })).toBe(true);
    const e = await openThread(await signUp(app, "rda"), await signUp(app, "rdb"));
    const [, , said] = await store(e.s!, e.y, [{ attachments: albumFiles(2) }, { text: "这是报告", attachments: albumFiles(2) }, { text: "收到了吗？" }]);
    const range = { errandId: e.errand.id, revision: 0, conversationId: e.s!, upTo: said! };
    const before = childrenStarted();
    await loadStep(db, { ...range, maxWeight: 10_000 });
    await loadReport(db, { ...range, side: "initiator", maxWeight: 10_000 });
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs) values ($1, 1, '{}')", [e.errand.id]);
    await loadExtension(db, { ...range, revision: 1, maxWeight: 10_000 });
    expect(childrenStarted()).toBe(before);
  });

  it("X's step is given a file message as the reports are (hardening, merge albums × errands M2): {from, files} with no caption, {from, caption, files} with one — and weighed so", async () => {
    const e = await openThread(await signUp(app, "sta"), await signUp(app, "stb"));
    const [bare, captioned, said] = await store(e.s!, e.y, [{ attachments: albumFiles(3) }, { text: "这是车票", attachments: albumFiles(2) }, { text: "收到了吗？" }]);
    const range = { errandId: e.errand.id, revision: 0, conversationId: e.s!, upTo: said! };
    const step = await loadStep(db, { ...range, maxWeight: 10_000 });
    // (Each text as a loader cleans it: `withoutLinksAndCalls`, which also writes full-width punctuation plainly.)
    const clean = (s: string) => withoutLinksAndCalls(s).trim();
    expect(step.thread.map(({ from, text, files, caption }) => ({ from, text, files, caption }))).toEqual([
      { from: "you", text: clean("你好，我替主人来问问周末的安排。"), files: undefined, caption: undefined },
      { from: "them", text: "", files: 3, caption: true },
      { from: "them", text: "这是车票", files: 2, caption: true },
      { from: "them", text: clean("收到了吗？"), files: undefined, caption: undefined },
    ]);
    expect(step.thread.map((m) => m.seq)).toEqual([e.opening, bare, captioned, said]);
    expect(step.leftOut).toBe(0);
    // An extension reads the same thread (a step's at its revision).
    await db.query("insert into errand_extensions (errand_id, revision, call_seqs) values ($1, 1, '{}')", [e.errand.id]);
    expect((await loadExtension(db, { ...range, revision: 1, maxWeight: 10_000 })).thread).toEqual(step.thread);
    // Newest first to the weight: `收到了吗？` (5), then `这是车票` with `files: 2` (4 + 3); the captionless album's `files: 3` (3) does
    // not fit in 13 and is left out, with the opening.
    const tight = await loadStep(db, { ...range, maxWeight: 13 });
    expect([tight.thread.map((m) => m.seq), tight.leftOut]).toEqual([[captioned, said], 2]);
  });
});
