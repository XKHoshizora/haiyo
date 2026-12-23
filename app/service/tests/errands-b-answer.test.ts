import { noActivity } from "./helpers/no-activity.ts";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { CURRENT_TIME, createToolbox, SEARCH_MESSAGES, SEARCH_WEB } from "../src/agents/tools/index.ts";
import type { WebEngine } from "../src/agents/tools/web/engine.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { plantedSelf } from "./helpers/planted-self.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { seedSocial } from "./helpers/social.ts";


/**
 * Errands lane B, B6b (T16): Y's answer — a social reply in S whose tools are S's search, the clock and (if Y has it) the web search, no
 * `read_file`; its request holds B's non-vault notes, never B's vault, and one line of whose Agent asks for whom; `shown_notes`
 * recorded; a shown note put in the vault between its begin and its post → nothing posted, requeued once, lost the second time; its
 * output bound is the social reply's own.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
plantedSelf({ app, db });

const config = (web = false): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
  // The web search on or off as the test says (never as the machine's environment file has it: block 3).
  tools: { ...app.deps.config.tools, enabled: true, web: { ...app.deps.config.tools.web, enabled: web, ...(web ? { pointsMicroPerSearch: 770_350, costMicroUsdPerSearch: 2000 } : {}) } },
});
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };
const engine: WebEngine = { name: "fake", searchWeb: async () => ({ results: [] }) };

function rig(o: { web?: boolean } = {}, gateway: ScriptedGateway = scriptedGateway()): { worker: AgentWorker; gateway: ScriptedGateway } {
  const c = config(o.web);
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config: c, log: app.log, errands, ...(o.web ? { webEngine: engine } : {}) });
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands, toolbox });
  return { worker: createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools }), gateway };
}

/** An open errand of A's X toward B's Y: X's opening in S, Y's answer queued. */
async function answerDue(a: Actor, b: Actor): Promise<SeededErrand> {
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
  if (q === "deferred") throw new Error("answerDue: owed");
  return e;
}

/** A note of Y's own (`agent_notes`), in the vault or not; its id. */
const yNote = async (e: SeededErrand, text: string, vault: boolean) =>
  (await db.query<{ id: string }>("insert into agent_notes (agent_id, text, vault) values ($1, $2, $3) returning id", [e.y, text, vault])).rows[0]!.id;

const namesOf = async (id: string) => (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [id])).rows[0]!.name;
const yMessages = async (e: SeededErrand) => (await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind <> 'system'", [e.s, e.y])).rowCount;

describe("Y's answer", () => {
  it("is offered S's search and the clock — no read_file — and the web search when Y has it", async () => {
    const r = rig();
    const e = await answerDue(await signUp(app, "Oa"), await signUp(app, "Ob"));
    r.gateway.reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls[0]!.tools?.map((t) => t.name)).toEqual([SEARCH_MESSAGES, CURRENT_TIME, "consult_owner"]);
    noActivity(r.gateway.calls[0]!);
    expect(r.gateway.calls[0]!.system).not.toContain("read_file");
    // ... nor in the tools' own descriptions (fix round 2, review finding 7: the search's said "可以用 read_file 读").
    expect(JSON.stringify(r.gateway.calls[0]!.tools)).not.toContain("read_file");
    expect(await yMessages(e)).toBe(1);
    // (X's final report, queued as that thread settled (B7a), is not this test's: out of the worker's way.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [e.errand.id]);
    const w = rig({ web: true });
    const e2 = await answerDue(await signUp(app, "Wa"), await signUp(app, "Wb"));
    await db.query("update agents set web_search = true where principal_id = $1", [e2.y]);
    w.gateway.reply("周日可以。");
    expect(await w.worker.runOnce()).toBe(true);
    expect(w.gateway.calls[0]!.tools?.map((t) => t.name)).toEqual([SEARCH_MESSAGES, CURRENT_TIME, SEARCH_WEB, "consult_owner"]);
  });

  it("its request holds B's non-vault notes, never the vault, and the line of whose Agent asks for whom; shown_notes recorded", async () => {
    const r = rig();
    const a = await signUp(app, "Na");
    const e = await answerDue(a, await signUp(app, "Nb"));
    const open = await yNote(e, "Y_OPEN_NOTE 主人周末一般在家", false);
    await yNote(e, "Y_VAULT_NOTE 主人的体检结果", true);
    r.gateway.reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const system = r.gateway.calls[0]!.system;
    expect([system.includes("Y_OPEN_NOTE"), system.includes("Y_VAULT_NOTE")]).toEqual([true, false]);
    expect(system).toContain(JSON.stringify({ asked_by: { agent: await namesOf(e.x), on_behalf_of: await namesOf(a.id) } }));
    const shown = (await db.query<{ shown_notes: Array<{ id: string }> | null }>("select shown_notes from agent_runs where errand_id = $1 and errand_step = 'answer'", [e.errand.id])).rows[0]!.shown_notes;
    expect(shown?.map((n) => n.id)).toEqual([open]);
  });

  it("the line of whose Agent asks for whom says which owner that is, when its own owner has the same name", async () => {
    const r = rig();
    const a = await signUp(app, "Sa"), b = await signUp(app, "Sb");
    const e = await answerDue(a, b);
    await db.query("update principals set display_name = '小周' where id = any($1::uuid[])", [[a.id, b.id]]);
    r.gateway.reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls[0]!.system).toContain(JSON.stringify({ asked_by: { agent: await namesOf(e.x), on_behalf_of: `小周（@${a.handle}）` } }));
  });

  it("a shown note put in the vault between its begin and its post → nothing posted, requeued once; the second time → unavailable (lost)", async () => {
    const r = rig();
    const e = await answerDue(await signUp(app, "Va"), await signUp(app, "Vb"));
    const first = await yNote(e, "Y_ONE 第一条", false);
    const second = await yNote(e, "Y_TWO 第二条", false);
    const lose = async (note: string) => {
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      await db.query("update agent_notes set vault = true where id = $1", [note]);
      held.release("周六可以。");
      expect(await running).toBe(true);
    };
    await lose(first);
    expect(await yMessages(e)).toBe(0);
    let row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.requeued, row.targetTurns]).toEqual(["open", true, 0]);
    expect((await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows).toEqual([
      { status: "cancelled", error: "notes_changed" },
      { status: "queued", error: null },
    ]);
    await lose(second);
    expect(await yMessages(e)).toBe(0);
    row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.endReason, row.endCause, row.endSide]).toEqual(["ended", "unavailable", "lost", "target"]);
  });

  // Fix round 2, ruling 1 (the review's Critical): the recheck and the message's insert are atomic with respect to a vault change. The
  // post is held AFTER its recheck, at its message's insert; B vaults the shown note through the real route on another connection then.
  // Either the vault change waits for the post (the answer goes out with the note as it was when it went: allowed) — or, as before the
  // fix, it commits between the recheck and the insert and the answer is posted holding a note already in the vault (never allowed).
  it("a shown note vaulted between the post's recheck and its insert (two connections) waits for the post: never in an answer posted after it", async () => {
    const r = rig();
    const b = await signUp(app, "Rb");
    const e = await answerDue(await signUp(app, "Ra"), b);
    const note = await yNote(e, "Y_RACE 主人周末在家", false);
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    let reached!: () => void;
    const atInsert = new Promise<void>((done) => (reached = done));
    const original = pg.Client.prototype.query;
    let armed = true;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      if (armed && typeof text === "string" && text.includes("insert into messages as m")) {
        armed = false;
        reached();
        return gate.then(() => (original as (...a: unknown[]) => unknown).apply(this, args));
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof original;
    try {
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      held.release("周六可以。");
      await atInsert;
      let committed = false;
      const vault = api(app, b, "PATCH", `/api/agents/${e.y}/memory/notes/${note}`, { vault: true }).then((res) => ((committed = true), res));
      // Until the vault change has committed, or is seen waiting for a lock.
      for (let i = 0; i < 200 && !committed; i++) {
        // (A lock this database's own sessions wait for: other test files' databases share the server.)
        const waiting = await db.query("select 1 from pg_locks l join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()");
        if (waiting.rowCount !== 0) break;
        await new Promise((done) => setTimeout(done, 10));
      }
      const vaultedFirst = committed;
      release();
      expect(await running).toBe(true);
      expect((await vault).status).toBe(200);
      expect({ vaultedFirst, posted: await yMessages(e) }).toEqual({ vaultedFirst: false, posted: 1 });
      expect((await db.query<{ vault: boolean }>("select vault from agent_notes where id = $1", [note])).rows[0]!.vault).toBe(true);
    } finally {
      pg.Client.prototype.query = original;
      release();
    }
  });

  it("a shown note EDITED (its text, its version) before the post's recheck → nothing posted, requeued once (ruling 1: vault state or content)", async () => {
    const r = rig();
    const e = await answerDue(await signUp(app, "Ea"), await signUp(app, "Eb"));
    const note = await yNote(e, "Y_EDIT 主人周末在家", false);
    const held = r.gateway.hang();
    const running = r.worker.runOnce();
    await held.reached;
    await db.query("update agent_notes set text = 'Y_EDIT 主人周末出差', updated_at = clock_timestamp() where id = $1", [note]);
    held.release("周六可以。");
    expect(await running).toBe(true);
    expect(await yMessages(e)).toBe(0);
    const row = (await readErrand(db, e.errand.id))!;
    expect([row.state, row.requeued]).toEqual(["open", true]);
    expect((await db.query<{ error: string | null }>("select error from agent_runs where errand_id = $1 and status <> 'queued'", [e.errand.id])).rows).toEqual([{ error: "notes_changed" }]);
  });

  // Fix round 4, item 1: every note shown to the run must exist at the version it was shown at. A note B vaulted and then deleted (or
  // deleted outright) since Y read it refuses the answer exactly as a vaulted or edited one does.
  for (const [name, change] of [
    ["deleted", (note: string) => db.query("delete from agent_notes where id = $1", [note])],
    ["vaulted, then deleted", async (note: string) => {
      await db.query("update agent_notes set vault = true where id = $1", [note]);
      await db.query("delete from agent_notes where id = $1", [note]);
    }],
  ] as const) {
    it(`a shown note ${name} before the post's recheck → nothing posted, requeued once (fix round 4, item 1)`, async () => {
      const r = rig();
      const e = await answerDue(await signUp(app, "Da"), await signUp(app, "Db"));
      const note = await yNote(e, "Y_GONE 主人下周住院", false);
      const held = r.gateway.hang();
      const running = r.worker.runOnce();
      await held.reached;
      await change(note);
      held.release("周六可以，不过主人下周住院。");
      expect(await running).toBe(true);
      expect(await yMessages(e)).toBe(0);
      const row = (await readErrand(db, e.errand.id))!;
      expect([row.state, row.requeued]).toEqual(["open", true]);
      expect((await db.query<{ error: string | null }>("select error from agent_runs where errand_id = $1 and status <> 'queued'", [e.errand.id])).rows).toEqual([{ error: "notes_changed" }]);
    });
  }

  it("its output bound is the social reply's own", async () => {
    const r = rig();
    const due = await answerDue(await signUp(app, "Ma"), await signUp(app, "Mb"));
    r.gateway.reply("周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const answer = r.gateway.calls.at(-1)!;
    // (X's final report, queued as that thread settled (B7a), is not this test's: out of the worker's way.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [due.errand.id]);
    // An ordinary social reply of an Agent on the same model.
    const owner = await signUp(app, "Mo");
    const agent = await mustCreateAgent(app, owner, { handle: "mo_bot", name: "小莫", model: { source: "site", id: "fast" } });
    const visitor = await signUp(app, "Mv");
    const s = (await seedSocial(app, { owner, agentId: agent.id, visitor })).conversationId;
    expect((await api(app, visitor, "POST", `/api/conversations/${s}/messages`, { text: "你好", clientTxn: "mb1" })).status).toBe(201);
    r.gateway.reply("你好。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(answer.maxOutputTokens).toBe(r.gateway.calls.at(-1)!.maxOutputTokens);
  });
});
