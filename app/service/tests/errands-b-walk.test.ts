import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { ensureSocial, lockConversation } from "../src/conversations/store.ts";
import { appendSystem } from "../src/conversations/system.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { countMessage, lockErrand, queueTurn, readErrand } from "../src/errands/store.ts";
import type { LineCode } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { hermetic } from "./errands-b-config.ts";
import { type SeededErrand, seedErrand, setOwed, pinMilestone1 } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { scriptedJudge } from "./helpers/judge.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands lane B, block 3: milestone 1 of the run lane walked end to end — one exchange — through the run path, on the real port,
 * worker, toolbox, engine and database, with the scripted gateway (and the scripted judge, which nothing of lane B asks). A's
 * instruction → X's asking reply (`ask_agent`) → the opening run in A's own conversation → its acceptance and post → Y's one answer
 * → the thread settles at one turn a side → X's final report written and delivered to A's own conversation → B writes in S later →
 * X's late report → nothing further; and X's next reply is shown its ask with the reports as material (B11).
 *
 * STUBS of lane A's parts (each does here only what the plan says the real one leaves in the database): `ask` (A3–A5: the
 * instruction row, the errand `drafting` owing its opening; the notes pass, A6, finished at revision 0), `acceptOpening` (A7a/b: the
 * guard and the `reveals` check — here it stores the text and holds), the post after the 10-second hold (A9 `postOpening`: S, the
 * row for X on Y, the opening message, the count, Y's answer queued), `askerAdmissible` (A5: admitted), and the outbox's delivery
 * (A8a `deliver`: each pending report and line becomes a message or notice in its owner's own conversation).
 */
// (Errands on for the app too: the message route's trigger reads a listening thread only while they are.)
const { app, db } = useApp({ ...hermetic({ ...METER_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false, judge: scriptedJudge() });

const PAID = { source: "site", id: "meter_paid" } as const;
const config: () => Config = () => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true, turnsPerSide: 1, lateReports: 2, lifetimeHours: 72 },
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true, web: { ...app.deps.config.tools.web, enabled: false } },
});

let errand: SeededErrand;
let a: Actor;
let committed = 0;

/** Lane A's `askAgent` (stub): the instruction, the errand owing its opening, its notes pass done at revision 0. */
const ask: ErrandsDeps["ask"] = async (run) => {
  await db.tx(async (t) => {
    const seq = Number((await t.query<{ s: string }>("select coalesce(max(seq), 0)::text as s from messages where conversation_id = $1", [run.conversationId])).rows[0]!.s);
    await t.query("update errands set notes_revision = 0 where id = $1", [errand.errand.id]);
    await setOwed(t, errand.errand.id, "initiator", "opening");
    await t.query(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $3, $4, 'started', $5, 0)",
      [run.conversationId, seq, [seq], run.runId, errand.errand.id],
    );
  });
  return { state: "started" };
};
/** Lane A's `acceptOpening` (stub): the guard and the judged check passed; the text stored, the errand holding. */
const acceptOpening: ErrandsDeps["acceptOpening"] = async (runId, text) => {
  await db.query(
    "update errands set opening_text = $2, state = 'holding', hold_until = now() + interval '10 seconds' where id = (select errand_id from agent_runs where id = $1)",
    [runId, text],
  );
  return "held";
};
/** Lane A's `postOpening` (stub), after the hold: S and the row for X on Y, the opening as X's message, counted, Y's answer queued. */
async function postOpening(e: SeededErrand): Promise<string> {
  return db.tx(async (t) => {
    const { conversationId: s } = await ensureSocial(t, e.x, e.y);
    await t.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved') on conflict do nothing", [e.y, e.x, a.id]);
    await lockConversation(t, s);
    const row = (await lockErrand(t, e.errand.id))!;
    await t.query("update errands set conversation_id = $2, state = 'open', opened_at = now(), hold_until = null where id = $1", [e.errand.id, s]);
    await insertMessage(t, s, e.x, "text", { text: row.openingText! }, `errand:${e.errand.id}:opening`);
    await countMessage(t, e.errand.id, "initiator", "target");
    const q = await queueTurn(t, e.errand.id, "target", "answer");
    if (q === "deferred") throw new Error("postOpening: owed");
    return s;
  });
}
/** Lane A's outbox delivery (stub): each pending report as X's message in its owner's own conversation (`report: true`), each line a notice. */
async function deliverPending(): Promise<void> {
  await db.tx(async (t) => {
    const { rows } = await t.query<{ id: string; errand_id: string; agent_id: string; kind: string; code: string; n: number; text: string | null; own: string; s: string }>(
      `select d.id, d.errand_id, d.agent_id, d.kind, d.code, d.n, p.text, e.own_conversation_id as own, e.conversation_id as s
         from errand_deliveries d join errands e on e.id = d.errand_id left join errand_reports p on p.id = d.report_id
        where d.message_id is null order by d.created_at, (d.kind = 'line'), d.n`,
    );
    for (const d of rows) {
      await lockConversation(t, d.own);
      const m =
        d.kind === "report"
          ? await insertMessage(t, d.own, d.agent_id, "text", { text: d.text!, report: true, errand: { id: d.errand_id, conversationId: d.s } }, `errand:${d.errand_id}:report:${d.code}:${d.n}`)
          : await appendSystem(t, d.own, { event: "errand_line", actorId: d.agent_id, errandId: d.errand_id, code: d.code as LineCode, n: d.n });
      await t.query("update errand_deliveries set message_id = $2 where id = $1", [d.id, m.id]);
    }
  });
}

const errands: ErrandsDeps = { ...errandsNotBuilt, ask, acceptOpening, runEnded, askerAdmissible: async () => "ok", afterCommit: () => void committed++ };

describe("milestone 1 of the run lane: one exchange, walked", () => {
  it("A's instruction → the opening → its post → Y's answer → done → X's final report to A → B's later line → X's late report → nothing further", async () => {
    const c = config();
    const gateway = scriptedGateway();
    const { db: pool, blobs, conversations, reads, searches } = app.deps;
    const toolbox = createToolbox({ db: pool, blobs, searches, config: c, log: app.log, errands });
    const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox, errands });
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });

    a = await signUp(app, "Wka");
    const b = await signUp(app, "Wkb");
    errand = await seedErrand(app, { a, b });
    await db.query("update agents set model_source = 'site', site_model_id = $2, provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[errand.x, errand.y], PAID.id]);
    await grant(db, a.id, 50_000_000n);
    await grant(db, b.id, 50_000_000n);
    const e = errand;
    const ownMessages = async () =>
      (await db.query<{ kind: string; text: string | null; report: string | null }>(
        "select kind, body ->> 'text' as text, body ->> 'report' as report from messages where conversation_id = $1 order by seq",
        [e.own],
      )).rows;
    const state = async () => (await readErrand(db, e.errand.id))!;

    // 1. A's instruction; X's reply asks (`ask_agent`), and its end queues the opening the errand owes.
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/messages`, { text: "去跟小林说，周六一起吃饭", clientTxn: "wk1" })).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我这就去跟小林说。");
    expect(await worker.runOnce()).toBe(true);
    expect((await db.query("select errand_step from agent_runs where errand_id = $1 and status = 'queued'", [e.errand.id])).rows).toEqual([{ errand_step: "opening" }]);

    // 2. The opening run, in A's own conversation: its text goes to acceptOpening; nothing is posted there.
    const before = (await ownMessages()).length;
    gateway.reply("你好，我是替主人来的：主人想约你的主人周六一起吃饭。");
    expect(await worker.runOnce()).toBe(true);
    expect((await state()).state).toBe("holding");
    expect((await ownMessages()).length).toBe(before);

    // 3. The post after the hold (lane A): S, the opening as X's message, Y's answer queued.
    const s = await postOpening(e);
    expect((await state()).state).toBe("open");

    // 4. Y's one answer: posted under its claim; both sides at their cap — done, X's final report queued.
    gateway.reply("周六可以，下午更好。");
    expect(await worker.runOnce()).toBe(true);
    let row = await state();
    expect([row.state, row.initiatorTurns, row.targetTurns]).toEqual(["done", 1, 1]);
    expect(row.listeningUntil!.getTime() - row.openedAt!.getTime()).toBe(72 * 3600_000);

    // 5. X's final report: its row, then delivered to A's own conversation as X's message, with the done line.
    gateway.reply("小林说周六可以，下午更好。");
    expect(await worker.runOnce()).toBe(true);
    // (The thread reaches it through `withoutLinksAndCalls`: NFKC, the full-width comma plain.)
    expect(JSON.stringify(gateway.calls.at(-1)!.system)).toContain("周六可以,下午更好");
    await deliverPending();
    expect((await ownMessages()).slice(before)).toEqual([
      { kind: "text", text: "小林说周六可以，下午更好。", report: "true" },
      { kind: "system", text: expect.any(String), report: null },
    ]);

    // 6. B writes in S later: X owes a late report, queued at once.
    expect((await api(app, b, "POST", `/api/conversations/${s}/messages`, { text: "其实周日也行。", clientTxn: "wk2" })).status).toBe(201);
    gateway.reply("小林的主人后来说周日也行。");
    expect(await worker.runOnce()).toBe(true);
    await deliverPending();
    expect((await ownMessages()).at(-1)).toEqual({ kind: "text", text: "小林的主人后来说周日也行。", report: "true" });

    // 7. Nothing further: no run, nothing owed, two reports.
    expect(await worker.runOnce()).toBe(false);
    row = await state();
    expect([row.state, row.initiatorOwed, row.targetOwed, row.initiatorLate]).toEqual(["done", null, null, 1]);
    expect((await db.query<{ kind: string }>("select kind from errand_reports where errand_id = $1 order by n", [e.errand.id])).rows.map((r) => r.kind)).toEqual(["final", "late"]);
    expect(committed).toBeGreaterThan(0);

    // And X's next reply in A's own conversation is shown its ask with both reports as material (B11) — never S itself.
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/messages`, { text: "那就定周日？", clientTxn: "wk3" })).status).toBe(201);
    gateway.reply("好，周日。");
    expect(await worker.runOnce()).toBe(true);
    const results = gateway.calls.at(-1)!.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" && p.name === ASK_AGENT ? [p.output] : [])));
    expect(results).toEqual([
      expect.objectContaining({ about: TOOL_MATERIAL, status: "done", reports: [{ kind: "final", text: "小林说周六可以,下午更好。" }, { kind: "late", text: "小林的主人后来说周日也行。" }] }),
    ]);
    expect(JSON.stringify(gateway.calls.at(-1)!.messages)).not.toContain("其实周日也行");
    expect(await worker.runOnce()).toBe(false);
  });
});
