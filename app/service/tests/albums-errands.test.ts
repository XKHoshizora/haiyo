import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { REPORT_DATA } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_MATERIAL, ASK_NOTES, askAgentTool } from "../src/agents/tools/ask.ts";
import type { RunScope } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { createAskTool } from "../src/errands/ask.ts";
import { BUILT, queueClamp } from "../src/errands/basis.ts";
import { deliver } from "../src/errands/deliver.ts";
import { runEnded, takeFinals } from "../src/errands/engine.ts";
import { unreadInThread } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { settleErrand } from "../src/errands/store.ts";
import type { ToolState } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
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

  it("REPORT_DATA says what files is", () => {
    expect(REPORT_DATA).toContain("files 是随这句话一起发的文件个数（文件本身你看不到）");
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
