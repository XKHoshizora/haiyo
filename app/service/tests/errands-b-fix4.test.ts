import { deliverPending } from "../src/errands/deliver.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { AgentPort } from "../src/agents/runtime/port.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { REPORT_DATA } from "../src/agents/runtime/prompt.ts";
import { lateMessage } from "../src/errands/engine.ts";
import { loadReport } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { writeFinal, seedDone, type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";


/**
 * Errands lane B, fix round 4: the items of the re-review of fix rounds 2 and 3 on X's report run and its admission (a target-side
 * report refused, the thread bounded by message sequences, coverage what was read, an empty late run losing nothing, a settled errand's
 * queued final in bulk cancellation). Use the real message route, worker and outbox.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let metrics: string[] = [];
afterEach(() => {
  metrics = [];
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push((o as { metric: string }).metric)),
  warn: () => {},
  error: () => {},
};
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };

interface Rig {
  port: DbAgentPort;
  worker: AgentWorker;
  gateway: ScriptedGateway;
  config: Config;
}

function rig(o: { wrap?: (port: DbAgentPort) => AgentPort; config?: Config } = {}): Rig {
  const config = o.config ?? configWith();
  const gateway = scriptedGateway();
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: { ...errands, afterCommit: app.deps.errands.afterCommit } });
  const worker = createAgentWorker({ port: o.wrap ? o.wrap(port) : port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  const runOnce = worker.runOnce.bind(worker);
  worker.runOnce = async () => {
    const ran = await runOnce();
    await app.deps.errands.idle();
    return ran;
  };
  return { port, gateway, worker, config };
}

const OPENING = "你好，我替主人来问问周末的安排。";
const ANSWER = "周六可以，下午三点以后。";

/**
 * A one-exchange thread of A's X with B's Y that settled an hour ago: X's opening (also the errand's `opening_text`) and Y's answer in S,
 * `done`, listening; X's final report queued (its run's id), or written already by a report run that read the thread so far
 * (`final: "written"`: a run recorded `done` whose endpoint is S's last seq, and its row).
 */
async function settled(a: Actor, b: Actor, o: { final?: "written" | "queued"; x?: string; y?: string } = {}): Promise<SeededErrand & { final: string | null }> {
  const e = await seedErrand(app, { a, b, ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}), state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const final = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: ANSWER }, `y-answer-${e.errand.id}`);
    await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, opening_text = $2, opened_at = now() - interval '1 hour' where id = $1", [e.errand.id, OPENING]);
    await seedDone(t, e.errand.id);
    const q = await queueTurn(t, e.errand.id, "initiator", "final");
    if (q === "deferred") throw new Error("deferred");
    if ((o.final ?? "queued") === "written") {
      await t.query(
        "update agent_runs set status = 'done', started_at = now(), finished_at = now(), errand_thread_seq = covers_seq where id = $1",
        [q.run.id],
      );
      await writeFinal(t, e.errand.id, (await readErrand(t, e.errand.id))!.endSeq!);
      return null;
    }
    return q.run.id;
  });
  if (o.final === "written") await deliverPending({ db, log: app.log });
  return { ...e, final };
}

let txn = 0;
const says = async (who: Actor, s: string, text: string) => expect((await api(app, who, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `fix4-${++txn}` })).status).toBe(201);
const reportsOf = async (errandId: string, side = "initiator") =>
  (await db.query<{ n: number; kind: string }>("select n, kind from errand_reports where errand_id = $1 and side = $2 order by n", [errandId, side])).rows.map((r) => [r.n, r.kind]);
const reportRuns = async (errandId: string) =>
  (await db.query<{ status: string; error: string | null; errand_report: string }>(
    "select status, error, errand_report from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
    [errandId],
  )).rows.map((r) => [r.status, r.error, r.errand_report]);
const linesOf = async (errandId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows.map((r) => r.code);

const reportData = (call: { system: string }): { thread: Array<{ from: string; text?: string; caption?: string }>; opening?: string; instructions?: string[]; notes: string[] } =>
  JSON.parse(call.system.split(`${REPORT_DATA}\n`)[1]!.split("\n")[0]!);
const said = (call: { system: string }) => reportData(call).thread.map((m) => m.text ?? `caption:${m.caption}`);

describe("a target cannot read the initiator’s instructions", () => {
  it("a stale target ticket on a same-owner thread is refused and leaves X’s markers alone", async () => {
    const r = rig();
    const a = await signUp(app, "Ta");
    const b = a;
    const e = await settled(a, b, { final: "written" });
    // A listed note of A's: the asker's disclosed set, never Y's to see.
    await db.tx(async (t) => {
      const note = await t.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, 'A_NOTE 主人对花生过敏', false) returning id", [a.id]);
      await t.query(
        `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
         select $1, 0, 'owner', o.id, to_char(o.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), false, 'use' from owner_notes o where o.id = $2`,
        [e.errand.id, note.rows[0]!.id],
      );
      await setOwed(t, e.errand.id, "initiator", "late");
    });
    const before = (await readErrand(db, e.errand.id))!;
    const ticket = await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq,
         errand_id, errand_step, errand_report, errand_revision)
       values ('reply', 'queued', $1, $2, $3, $3, 'own', 'human', $4, $5, 'report', 'final', 0)`,
      [e.s, e.y, a.id, before.endSeq, e.errand.id],
    );
    expect(ticket.rowCount).toBe(1);
    r.gateway.reply("A_NOTE 对方主人对花生过敏。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect(await reportsOf(e.errand.id, "target")).toEqual([]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.initiatorOwed, row.listeningUntil?.getTime()]).toEqual(["done", before.initiatorOwed, before.listeningUntil?.getTime()]);
    // (The written final's own done line only.)
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    expect(await reportRuns(e.errand.id)).toEqual([["done", null, "final"], ["cancelled", "access_ended", "final"]]);
  });

  it("the report builder cannot hand the asker's disclosed set to a target-side run", async () => {
    const e = await settled(await signUp(app, "Ua"), await signUp(app, "Ub"), { final: "written" });
    await expect(loadReport(db, { errandId: e.errand.id, revision: 0, conversationId: e.s!, side: "target" as "initiator", upTo: 99, maxWeight: 1000 })).rejects.toThrow();
  });
});

/** A file message of B's in S with no caption (nothing anyone said), and the late message it is (`lateMessage`). */
const captionless = (e: SeededErrand, b: Actor, cfg: Config) =>
  db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, b.id, "file", { attachment: { id: "00000000-0000-0000-0000-000000000002", name: "map.png", mime: "image/png", size: 10, inline: true } }, `b-file-${++txn}`);
    return lateMessage(t, e.s!, b.id, cfg);
  });

/** What is owed of X in S queued now (X idle there), under S's row. */
const takeX = (e: SeededErrand) =>
  db.tx(async (t) => {
    await lockConversation(t, e.s!);
    return takeOwed(t, { agentId: e.x, conversationId: e.s! });
  });

describe("item 3: a thread is bounded by message sequences, not timestamps", () => {
  it("B's send begun before the next opening on the pair and committed after it is not the old errand's: its owed late report never reads it", async () => {
    const r = rig();
    const a = await signUp(app, "Sa");
    const b = await signUp(app, "Sb");
    const e = await settled(a, b, { final: "written" });
    // B's word for the old thread, owed as a late report (the marker alone: X's run comes later).
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, b.id, "text", { text: "旧事：周日也行。" }, "old-b");
      await setOwed(t, e.errand.id, "initiator", "late");
    });
    // B's send: its transaction begins (its `created_at` is now) ...
    let go!: () => void;
    const opened = new Promise<void>((done) => (go = done));
    let begun!: () => void;
    const started = new Promise<void>((done) => (begun = done));
    const send = db.tx(async (t) => {
      await t.query("select 1");
      begun();
      await opened;
      // ... and takes S, writing its message, only after the next thread's opening was posted and committed.
      await lockConversation(t, e.s!);
      return insertMessage(t, e.s!, b.id, "text", { text: "新事：带上猫。" }, "new-b-late");
    });
    await started;
    const f = await seedErrand(app, { a, b, x: e.x, y: e.y, state: "open" });
    expect(f.s).toBe(e.s);
    const opening = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return insertMessage(t, e.s!, e.x, "text", { text: "新事：下周一起吃饭吗？" }, `errand:${f.errand.id}:opening`);
    });
    go();
    const late = await send;
    // Its seq is after the opening; its created_at before it.
    const at = await db.query<{ before: boolean }>("select (select created_at from messages where id = $1) < (select created_at from messages where id = $2) as before", [late.id, opening.id]);
    expect([late.seq > opening.seq, at.rows[0]!.before]).toEqual([true, true]);
    expect((await takeX(e))?.errand.errandId).toBe(e.errand.id);
    r.gateway.reply("对方后来说周日也行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["旧事：周日也行。"]);
  });
});

describe("item 4: coverage is what was actually read", () => {
  const LONG = "主人贴的很长的一段。".repeat(1200);

  async function readRest(r: Rig): Promise<void> {
    // Each page makes another call. Only the last page writes the report.
    const pieces: string[] = [];
    while (pieces.join("").length < LONG.length) {
      r.gateway.reply("主人贴了一段很长的话。");
      expect(await r.worker.runOnce()).toBe(true);
      const part = said(r.gateway.calls.at(-1)!);
      expect(part.length).toBe(1);
      expect(part[0]!.length).toBeGreaterThan(0);
      pieces.push(part[0]!);
    }
    expect(pieces.join("") === LONG).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
  }

  it("a short correction before a long message is read first, then the whole long message in the same late report", async () => {
    const r = rig();
    const a = await signUp(app, "Ca");
    const b = await signUp(app, "Cb");
    const e = await settled(a, b, { final: "written" });
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, b.id, "text", { text: "更正：是周日，不是周六。" }, "b-fix");
      await insertMessage(t, e.s!, a.id, "text", { text: LONG }, "a-long");
      await setOwed(t, e.errand.id, "initiator", "late");
    });
    expect(await takeX(e)).not.toBe(null);
    r.gateway.reply("对方更正说是周日。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["更正：是周日，不是周六。"]);
    // The next page covers the remaining text before the late report can be delivered.
    await readRest(r);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"], [2, "late"]]);
  });

  it("the last late slot covers the whole message over pages and never spends a third slot", async () => {
    const r = rig();
    const a = await signUp(app, "Pa");
    const b = await signUp(app, "Pb");
    const e = await settled(a, b, { final: "written" });
    await db.query("update errands set initiator_late = 1 where id = $1", [e.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, b.id, "text", { text: "更正：是周日。" }, "b-fix");
      await insertMessage(t, e.s!, a.id, "text", { text: LONG }, "a-long");
      await setOwed(t, e.errand.id, "initiator", "late");
    });
    expect(await takeX(e)).not.toBe(null);
    r.gateway.reply("对方更正说是周日。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["更正：是周日。"]);
    await readRest(r);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorLate, row.initiatorOwed]).toEqual([2, null]);
    // The completed report covers the last page, including the long message.
    const end = await db.query<{ end: string; last: string }>(
      `select p.upto_seq::text as end, (select seq::text from messages where conversation_id = $2 and client_txn = 'a-long') as last
      from errand_reports p where p.errand_id = $1 and p.kind = 'late'`,
      [e.errand.id, e.s],
    );
    expect(end.rows).toHaveLength(1);
    expect(end.rows[0]!.end).toBe(end.rows[0]!.last);
  });
});

describe("item 6: a settled errand's queued final in the social switch's bulk cancellation", () => {
  it("the social switch off cancels the queued final of a done errand → A gets the done line, exactly once; the marker cleared", async () => {
    const off = configWith();
    const r = rig({ config: { ...off, social: { ...off.social, enabled: false } } });
    const e = await settled(await signUp(app, "Ka"), await signUp(app, "Kb"));
    expect(await r.port.claimNext()).toBe(null);
    expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "final"]]);
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.initiatorOwed]).toEqual(["done", null]);
    // Once: a second claim (nothing queued now) adds nothing.
    expect(await r.port.claimNext()).toBe(null);
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    expect(r.gateway.calls.length).toBe(0);
  });
});

describe("item 5: an empty late run loses nothing", () => {
  it("one late report written, then a captionless file, then B's text while its run is queued → the file is reported by its count, as the last late report under the cap", async () => {
    const r = rig();
    const a = await signUp(app, "Ea");
    const b = await signUp(app, "Eb");
    const e = await settled(a, b, { final: "written" });
    await says(b, e.s!, "周日上午也可以。");
    r.gateway.reply("对方后来说周日上午也可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"], [2, "late"]]);
    // The captionless file owes a late report (slot two), queued at once ...
    expect((await captionless(e, b, r.config))?.queued).not.toBe(null);
    // ... and B's text arrives while that run is queued.
    await says(b, e.s!, "其实周日全天都行。");
    const calls = r.gateway.calls.length;
    // Since albums' step 1 a file is something to report (design 2026-12-01 §7.2): the file's run reports it, by its count alone ...
    r.gateway.reply("对方发来了一个文件。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(calls + 1);
    expect(reportData(r.gateway.calls.at(-1)!).thread).toEqual([{ from: "their_owner", files: 1 }]);
    // ... as late report two of two (`lateReports`): it is a written report, so it counts, and B's text that came while it was queued is
    // past the cap (read in S by 查看对话, as any message after the last late report).
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"], [2, "late"], [3, "late"]]);
  });
});
