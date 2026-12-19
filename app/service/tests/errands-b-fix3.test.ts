import { deliverPending } from "../src/errands/deliver.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { AgentPort } from "../src/agents/runtime/port.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { REPORT_DATA } from "../src/agents/runtime/prompt.ts";
import { lateMessage } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { oweds, queueTurn, readErrand, stopListening, takeOwed } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { insertMessage } from "../src/messages/model.ts";
import { exactTs } from "../src/memory/write.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { writeFinal, seedDone, type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";


/**
 * Errands lane B, fix round 3: the controller's rulings 1–3 and 5 on X's report run (its post's access check, the count of late reports,
 * the range each report covers, the whole disclosed set). Use the real delivery path between runs.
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

/** The port and a worker on it; `wrap` may stand between them (to act between a post and the run's end). */
function rig(o: { wrap?: (port: DbAgentPort) => AgentPort } = {}): Rig {
  const config = configWith();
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
 * `done`, listening; X's final report queued (its run's id), or written already (`final: "written"`).
 */
async function settled(a: Actor, b: Actor, o: { extra?: string; final?: "written" | "queued"; x?: string; y?: string } = {}): Promise<SeededErrand & { final: string | null }> {
  const e = await seedErrand(app, { a, b, ...(o.x ? { x: o.x } : {}), ...(o.y ? { y: o.y } : {}), state: "open" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const final = await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`);
    await insertMessage(t, e.s!, e.y, "text", { text: ANSWER }, `y-answer-${e.errand.id}`);
    if (o.extra) await insertMessage(t, e.s!, e.y, "text", { text: o.extra }, "long-y");
    await t.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, opening_text = $2, opened_at = now() - interval '1 hour' where id = $1", [e.errand.id, OPENING]);
    await seedDone(t, e.errand.id);
    const q = await queueTurn(t, e.errand.id, "initiator", "final");
    if (q === "deferred") throw new Error("deferred");
    if ((o.final ?? "queued") === "written") {
      // Written by a report run that read the thread so far (fix round 4, item 4: the run records what its row covers).
      await t.query("update agent_runs set status = 'done', started_at = now(), finished_at = now(), errand_thread_seq = covers_seq where id = $1", [q.run.id]);
      await writeFinal(t, e.errand.id, (await readErrand(t, e.errand.id))!.endSeq!);
      return null;
    }
    return q.run.id;
  });
  if (o.final === "written") await deliverPending({ db, log: app.log });
  return { ...e, final };
}

let txn = 0;
const says = async (who: Actor, s: string, text: string) => expect((await api(app, who, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `fix3-${++txn}` })).status).toBe(201);
const reportsOf = async (errandId: string) =>
  (await db.query<{ n: number; kind: string }>("select n, kind from errand_reports where errand_id = $1 and side = 'initiator' order by n", [errandId])).rows.map((r) => [r.n, r.kind]);
const reportRuns = async (errandId: string) =>
  (await db.query<{ status: string; error: string | null; errand_report: string }>(
    "select status, error, errand_report from agent_runs where errand_id = $1 and errand_step = 'report' order by created_at, id",
    [errandId],
  )).rows.map((r) => [r.status, r.error, r.errand_report]);
const linesOf = async (errandId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows.map((r) => r.code);

/** A port whose post, once it has returned, runs `between` before the worker records the run's end. */
const postThen = (between: () => Promise<void>) => (port: DbAgentPort): AgentPort => {
  const wrapped = Object.create(port) as DbAgentPort;
  wrapped.post = async (run, reply) => {
    const posted = await port.post(run, reply);
    await between();
    return posted;
  };
  return wrapped;
};

describe("ruling 2: late reports are counted once", () => {
  it("B's second message committing between the first late report's row and its run's end → a second late report is owed and written", async () => {
    let b!: Actor;
    let e!: SeededErrand;
    let once = false;
    const r = rig({
      wrap: postThen(async () => {
        if (once) return;
        once = true;
        // The first late report's row is committed; its run is still running.
        expect([await reportsOf(e.errand.id), (await reportRuns(e.errand.id)).at(-1)]).toEqual([[[1, "final"], [2, "late"]], ["running", null, "late"]]);
        await says(b, e.s!, "第二句：周日全天都行。");
      }),
    });
    b = await signUp(app, "Cb");
    e = await settled(await signUp(app, "Ca"), b, { final: "written" });
    await says(b, e.s!, "第一句：周日上午也可以。");
    r.gateway.reply("对方后来说周日上午也可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await readErrand(db, e.errand.id))!.initiatorOwed === "late" || (await reportRuns(e.errand.id)).at(-1)![0] === "queued").toBe(true);
    r.gateway.reply("对方又说周日全天都行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(JSON.stringify(r.gateway.calls.at(-1)!.system)).toContain("周日全天都行");
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
      [3, "late"],
    ]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.initiatorLate, row.initiatorOwed]).toEqual([2, null]);
  });

  it("B's message committing while the first late report runs (before its row) → owed behind it, the cap still holds at two", async () => {
    const r = rig();
    const b = await signUp(app, "Db");
    const e = await settled(await signUp(app, "Da"), b, { final: "written" });
    await says(b, e.s!, "一");
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await says(b, e.s!, "二");
    await says(b, e.s!, "三");
    held.release("第一次转述。");
    expect(await running).toBe(true);
    r.gateway.reply("第二次转述。");
    expect(await r.worker.runOnce()).toBe(true);
    await says(b, e.s!, "四");
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
      [3, "late"],
    ]);
  });
});

/** The JSON data a report run was given (`reportSystemText`: the line after `REPORT_DATA`). */
const reportData = (call: { system: string }): { thread: Array<{ from: string; text?: string; caption?: string }>; opening?: string; instructions?: string[]; notes: string[] } =>
  JSON.parse(call.system.split(`${REPORT_DATA}\n`)[1]!.split("\n")[0]!);
const said = (call: { system: string }) => reportData(call).thread.map((m) => m.text ?? `caption:${m.caption}`);

describe("ruling 3: every report knows what it covers", () => {
  it("a late report is given only what came after the previous report's endpoint; the next late only what came after that one's", async () => {
    const r = rig();
    const b = await signUp(app, "Rb");
    const e = await settled(await signUp(app, "Ra"), b);
    r.gateway.reply("对方说周六下午可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual([OPENING, ANSWER]);
    await says(b, e.s!, "周日上午也可以。");
    r.gateway.reply("对方后来说周日上午也可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["周日上午也可以。"]);
    await says(b, e.s!, "其实周日全天都行。");
    r.gateway.reply("对方又说周日全天都行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["其实周日全天都行。"]);
  });

  it("the endpoint is what the report read: B's words written while the final was being written are in the late report, not taken as covered", async () => {
    const r = rig();
    const b = await signUp(app, "Wb");
    const e = await settled(await signUp(app, "Wa"), b);
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await says(b, e.s!, "补一句：带伞。");
    held.release("对方说周六下午可以。");
    expect(await running).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).not.toContain("补一句：带伞。");
    r.gateway.reply("对方补了一句：带伞。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["补一句：带伞。"]);
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
    ]);
  });

  it("a late report owed of an old thread reads only that thread, never a later thread opened on the same S", async () => {
    const r = rig();
    const a = await signUp(app, "Oa");
    const b = await signUp(app, "Ob");
    const e = await settled(a, b, { final: "written" });
    // B's word for the old thread, owed as a late report while X's slot in S is taken (here: the marker alone, no run yet).
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, b.id, "text", { text: "旧事：周日也行。" }, "old-b");
      await setOwed(t, e.errand.id, "initiator", "late");
    });
    // A new thread on the pair opens in the same S (its own opening), and stops the old one listening.
    const f = await seedErrand(app, { a, b, x: e.x, y: e.y, state: "open" });
    expect(f.s).toBe(e.s);
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await stopListening(t, e.x, e.y);
      await insertMessage(t, e.s!, e.x, "text", { text: "新事：下周一起吃饭吗？" }, `errand:${f.errand.id}:opening`);
      await insertMessage(t, e.s!, b.id, "text", { text: "新事：好啊。" }, "new-b");
      const q = await takeOwed(t, { agentId: e.x, conversationId: e.s! });
      expect(q?.errand.errandId).toBe(e.errand.id);
    });
    r.gateway.reply("对方后来说周日也行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["旧事：周日也行。"]);
  });

  it("a file's caption is something B said: it owes a late report and is shown to it marked as a caption, the file itself not", async () => {
    const r = rig();
    const b = await signUp(app, "Fb");
    const e = await settled(await signUp(app, "Fa"), b, { final: "written" });
    await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      await insertMessage(t, e.s!, b.id, "file", { text: "这是周日的路线图", attachment: { id: "00000000-0000-0000-0000-000000000001", name: "route-secret-name.png", mime: "image/png", size: 10, inline: true } }, "b-file");
      expect(await lateMessage(t, e.s!, b.id, r.config)).not.toBe(null);
    });
    r.gateway.reply("对方发了周日的路线图。");
    expect(await r.worker.runOnce()).toBe(true);
    const data = reportData(r.gateway.calls.at(-1)!);
    expect(data.thread).toEqual([{ from: "their_owner", caption: "这是周日的路线图", files: 1 }]);
    expect(r.gateway.calls.at(-1)!.system).not.toContain("route-secret-name");
    expect(await reportsOf(e.errand.id)).toEqual([
      [1, "final"],
      [2, "late"],
    ]);
  });

  it("a late report with nothing new in its range is never started: no call, no row, its slot unspent", async () => {
    const r = rig();
    const b = await signUp(app, "Nb");
    const e = await settled(await signUp(app, "Na"), b);
    r.gateway.reply("对方说周六下午可以。");
    expect(await r.worker.runOnce()).toBe(true);
    // A late report owed with nothing said since the final's endpoint (a file with no caption, say).
    const late = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return queueTurn(t, e.errand.id, "initiator", "late");
    });
    expect(late).not.toBe("deferred");
    const calls = r.gateway.calls.length;
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(calls);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"]]);
    expect(await reportRuns(e.errand.id)).toEqual([
      ["done", null, "final"],
      ["done", null, "late"],
    ]);
    expect((await readErrand(db, e.errand.id))!.initiatorLate).toBe(0);
  });
});

describe("review finding 4 (fixed in fix round 2): a lost final keeps B's late report owed", () => {
  it("a final lost twice leaves the late report owed from the frozen endpoint", async () => {
    const r = rig();
    const b = await signUp(app, "Xb");
    const e = await settled(await signUp(app, "Xa"), b);
    const ticket = (await r.port.claimNext())!;
    expect("status" in (await r.port.begin(ticket))).toBe(false);
    await says(b, e.s!, "我再说一句：周日也行");
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["final", "late"]);
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    r.gateway.reply("对方说周六下午可以，后来又说周日也行。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(said(r.gateway.calls.at(-1)!)).toEqual(["我再说一句：周日也行"]);
    expect(await r.worker.runOnce()).toBe(false);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "late"]]);
  });
});

describe("ruling 5: the report run gets the whole disclosed set", () => {
  /** A's first instruction (revision 0) and a later one (revision 1) in A's own conversation; a listed note; a note listed but edited since. */
  async function disclose(a: Actor, e: SeededErrand & { final: string | null }) {
    const runId = e.final!;
    await db.tx(async (t) => {
      await lockConversation(t, e.own);
      const first = await insertMessage(t, e.own, a.id, "text", { text: "去问问小林周末的安排" }, "own-i1");
      const later = await insertMessage(t, e.own, a.id, "text", { text: "顺便问问能不能带狗" }, "own-i2");
      for (const [m, rev, outcome] of [[first, 0, "started"], [later, 1, "extended"]] as const) {
        await t.query(
          "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, $4, $5, $6)",
          [e.own, m.seq, runId, outcome, e.errand.id, rev],
        );
      }
      await t.query("update errands set revision = 1, notes_revision = 1 where id = $1", [e.errand.id]);
      await t.query("update agent_runs set errand_revision = 1 where id = $1", [runId]);
      for (const [text, edited] of [["笔记：小林不吃辣", false], ["笔记：后来改过的", true]] as const) {
        const note = await t.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, $2, false) returning id", [a.id, text]);
        await t.query(
          `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
           select $1, 0, 'owner', o.id, ${exactTs("o.updated_at")}, false, 'use' from owner_notes o where o.id = $2`,
          [e.errand.id, note.rows[0]!.id],
        );
        if (edited) await t.query("update owner_notes set text = '笔记：改过以后的', updated_at = now() + interval '1 second' where id = $1", [note.rows[0]!.id]);
      }
    });
  }

  it("the final: the approved opening as its own item, the owner's later instructions, the listed notes at their recorded versions, and the thread", async () => {
    const r = rig();
    const a = await signUp(app, "Ka");
    const e = await settled(a, await signUp(app, "Kb"));
    await disclose(a, e);
    r.gateway.reply("对方说周六下午可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const data = reportData(r.gateway.calls.at(-1)!);
    expect(data.opening).toBe(OPENING);
    expect(data.instructions).toEqual(["顺便问问能不能带狗"]);
    // (The edited note is no longer at its recorded version: not in the set.)
    expect(data.notes).toEqual(["笔记：小林不吃辣"]);
    expect(said(r.gateway.calls.at(-1)!)).toEqual([OPENING, ANSWER]);
  });

  it("a late report, whose range holds only B's new words, still has the opening and the instructions: never dependent on the bounded transcript", async () => {
    const r = rig();
    const a = await signUp(app, "La");
    const b = await signUp(app, "Lb");
    const e = await settled(a, b);
    await disclose(a, e);
    r.gateway.reply("对方说周六下午可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await says(b, e.s!, "带狗没问题。");
    r.gateway.reply("对方说带狗没问题。");
    expect(await r.worker.runOnce()).toBe(true);
    const data = reportData(r.gateway.calls.at(-1)!);
    expect([data.opening, data.instructions, said(r.gateway.calls.at(-1)!)]).toEqual([OPENING, ["顺便问问能不能带狗"], ["带狗没问题。"]]);
  });

  it("a long final keeps the opening as its own item on the first page", async () => {
    const r = rig();
    const a = await signUp(app, "Ta");
    const e = await settled(a, await signUp(app, "Tb"), { extra: "很长的一段。".repeat(1500) });
    r.gateway.reply("对方说了很多。");
    expect(await r.worker.runOnce()).toBe(true);
    const data = reportData(r.gateway.calls.at(-1)!);
    // The long message starts on the next page of this same final.
    expect(said(r.gateway.calls.at(-1)!)).toEqual([OPENING, ANSWER]);
    expect(data.opening).toBe(OPENING);
    expect(await reportsOf(e.errand.id)).toEqual([]);
  });
});

describe("ruling 1: a report's post re-checks access", () => {
  const cases: Array<[string, (r: Rig, e: SeededErrand) => Promise<void>]> = [
    ["B removed X's row on Y while X wrote its final", async (_r, e) => void (await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]))],
    ["the errands switch turned off", async (r) => void ((r.config as { errands: Config["errands"] }).errands = { ...r.config.errands, enabled: false })],
    ["the social switch turned off", async (r) => void ((r.config as { social: Config["social"] }).social = { ...r.config.social, enabled: false })],
  ];
  for (const [name, change] of cases) {
    it(`${name} → no report is written; the thread stops listening, the done line closes it once, nothing is tried again`, async () => {
      const r = rig();
      const a = await signUp(app, "Aa");
      const b = await signUp(app, "Ab");
      const e = await settled(a, b);
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      await change(r, e);
      held.release("对方说周六下午可以。");
      expect(await running).toBe(true);
      expect(await r.worker.runOnce()).toBe(false);
      expect(await reportsOf(e.errand.id)).toEqual([]);
      expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "final"]]);
      const row = (await readErrand(db, e.errand.id))!;
      expect([row.state, row.initiatorOwed, row.listeningUntil]).toEqual(["done", null, null]);
      expect(await linesOf(e.errand.id)).toEqual(["done"]);
      expect(await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'report'", [e.errand.id]).then((x) => x.rowCount)).toBe(0);
    });
  }

  it("access ended before the final's begin → no call, no report, the done line once, never queued again", async () => {
    const r = rig();
    const e = await settled(await signUp(app, "Ga"), await signUp(app, "Gb"));
    await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]);
    expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
    expect(r.gateway.calls.length).toBe(0);
    expect(await reportRuns(e.errand.id)).toEqual([["cancelled", "access_ended", "final"]]);
    expect(await linesOf(e.errand.id)).toEqual(["done"]);
    expect((await readErrand(db, e.errand.id))!.listeningUntil).toBe(null);
  });

  it("revoking access during a late report stops listening and delivers a refusal before the sweep clears the cutoff", async () => {
    const r = rig();
    const a = await signUp(app, "Al");
    const b = await signUp(app, "Bl");
    const e = await settled(a, b, { final: "written" });
    await says(b, e.s!, "周日上午也可以。");
    const before = (await readErrand(db, e.errand.id))!;
    expect(before.initiatorLate).toBe(0);
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    const owed = await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'late'", [e.errand.id]);
    await db.query("update agent_contacts set state = 'ended', end_reason = 'removed' where agent_id = $1 and subject_id = $2", [e.y, e.x]);
    held.release("对方后来说周日上午也可以。");
    expect(await running).toBe(true);
    expect(owed.rowCount).toBe(1);
    expect(await reportsOf(e.errand.id)).toEqual([[1, "final"]]);
    expect(await reportRuns(e.errand.id)).toEqual([["done", null, "final"], ["cancelled", "access_ended", "late"]]);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.initiatorOwed, row.initiatorLate]).toEqual(["done", null, before.initiatorLate]);
    expect(await linesOf(e.errand.id)).toEqual(["done", "late_spent"]);
    const refusal = await db.query(
      `select d.code, d.message_id is not null as delivered
         from errand_obligations o join errand_deliveries d on d.id = o.refusal_line_id
        where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'late'`,
      [e.errand.id],
    );
    expect(refusal.rows).toEqual([{ code: "late_spent", delivered: true }]);
    // The refusal needs the cutoff to check for earlier words. It already excludes new arrivals.
    const cutoff = await db.query("select listening_until <= clock_timestamp() as stopped from errands where id = $1", [e.errand.id]);
    expect(cutoff.rows).toEqual([{ stopped: true }]);
    await sweep({ db, config: r.config, log: app.log, post: async () => {}, notesPass: () => {}, now: () => row.listeningUntil!.getTime() + 1 });
    expect((await readErrand(db, e.errand.id))!.listeningUntil).toBeNull();
    expect(await r.worker.runOnce()).toBe(false);
  });
});
