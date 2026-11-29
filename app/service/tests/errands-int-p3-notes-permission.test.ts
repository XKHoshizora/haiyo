import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { runEnded } from "../src/errands/engine.ts";
import { postOpening, recordAccepted } from "../src/errands/opening.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { disclosedSet, queueTurn } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 3, item 3 (final review Part 2.2): THE DISCLOSED SET HONOURS THE CURRENT MEMORY PERMISSION. A note the notes pass
 * listed (`use`) is supplied to the opening run, and may be in an opening that posts, only while X may still read it — A's notes while X's
 * memory and shared notes are on, X's own while X's memory is on (the rule the pass's candidates follow, notes.ts `candidatesOf`). The
 * permission is part of the recorded basis the post compares: a change between the acceptance and the post → nothing posted, redrafted
 * once, as for any other change of the guard input.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true },
});
let accepted: string[] = [];
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  runEnded,
  acceptOpening: async (_runId, text) => {
    accepted.push(text);
    return "held";
  },
};
function rig(): { worker: AgentWorker; gateway: ScriptedGateway } {
  accepted = [];
  const c = config();
  const gateway = scriptedGateway();
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config: c, log: app.log, errands });
  const port = createAgentPort({ db: pool, config: c, blobs, realtime: app.realtime, conversations, reads, log: app.log, errands, toolbox });
  return { worker: createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools }), gateway };
}
const sent = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}`;

const NOTE = "主人对花生过敏PEANUT_CANARY";

/** A drafting errand of a new owner, X with memory and shared notes on, its pass done: one note of A's listed `use` at revision 0. */
async function listed(name: string): Promise<SeededErrand & { noteId: string }> {
  const e = await seedErrand(app, { a: await signUp(app, name) });
  await db.query("update agents set memory = true, shared_notes = true, model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [e.x]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  const n = (await db.query<{ id: string; version: string }>(`insert into owner_notes (owner_id, text, vault) values ($1, $2, false) returning id, ${exactTs("updated_at")} as version`, [e.errand.ownerId, NOTE])).rows[0]!;
  await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, false, 'use')", [e.errand.id, n.id, n.version]);
  return { ...e, noteId: n.id };
}

async function instructAndQueue(e: SeededErrand): Promise<void> {
  const seq = await db.tx(async (t) => {
    await lockConversation(t, e.own);
    return (await insertMessage(t, e.own, e.errand.ownerId, "text", { text: "去跟对方说一声，买吃的时候注意一下。" }, null)).seq;
  });
  const asked = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
     values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [e.own, e.x, e.errand.ownerId, seq],
  );
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)",
    [e.own, seq, asked.rows[0]!.id, e.errand.id],
  );
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
  if (q === "deferred") throw new Error("owed");
}

describe("item 3: the disclosed set reads X's memory permission as it is now", () => {
  it("with shared notes on, the listed note is supplied (the control)", async () => {
    const r = rig();
    const e = await listed("Pn1");
    expect((await disclosedSet(db, e.errand.id)).notes.map((n) => n.text)).toEqual([NOTE]);
    await instructAndQueue(e);
    r.gateway.reply("你好，买吃的时候请注意。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.some((c) => sent(c).includes("PEANUT_CANARY"))).toBe(true);
  });

  it("the owner switches X's shared notes off between the notes pass and the opening run: the note's text reaches no model request and no opening", async () => {
    const r = rig();
    const e = await listed("Pn2");
    await db.query("update agents set shared_notes = false where principal_id = $1", [e.x]);
    expect((await disclosedSet(db, e.errand.id)).notes).toEqual([]);
    await instructAndQueue(e);
    r.gateway.reply("你好，买吃的时候请注意。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBeGreaterThan(0);
    for (const c of r.gateway.calls) expect(sent(c)).not.toContain("PEANUT_CANARY");
    for (const t of accepted) expect(t).not.toContain("PEANUT_CANARY");
  });

  it("X's memory switched off: neither A's notes nor X's own are in the set", async () => {
    const e = await listed("Pn3");
    const g = (await db.query<{ id: string; version: string }>(`insert into agent_notes (agent_id, text, vault) values ($1, 'X自己记得SELF_CANARY', false) returning id, ${exactTs("updated_at")} as version`, [e.x])).rows[0]!;
    await db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'self', $2, $3, false, 'use')", [e.errand.id, g.id, g.version]);
    expect((await disclosedSet(db, e.errand.id)).notes).toHaveLength(2);
    await db.query("update agents set shared_notes = false where principal_id = $1", [e.x]);
    expect((await disclosedSet(db, e.errand.id)).notes.map((n) => n.kind)).toEqual(["self"]);
    await db.query("update agents set memory = false where principal_id = $1", [e.x]);
    expect((await disclosedSet(db, e.errand.id)).notes).toEqual([]);
  });

  it("the permission is part of the recorded basis: switched off between the acceptance and the post → nothing posted, redrafted once", async () => {
    const e = await listed("Pn4");
    const T0 = Date.parse("2026-11-29T03:00:00.000Z");
    await db.query("update errands set state = 'holding', opening_text = '你好，买吃的时候请注意。', hold_until = $2 where id = $1", [e.errand.id, new Date(T0)]);
    await db.tx((t) => recordAccepted(t, e.errand.id, new Date(T0)));
    await db.query("update agents set shared_notes = false where principal_id = $1", [e.x]);
    const deps = { db, config: config(), log, now: () => T0, conversations: app.deps.conversations, social: app.deps.social, afterCommit: () => {} };
    expect(await postOpening(deps, e.errand.id)).toBe("redrafted");
    expect((await db.query("select state, opening_attempt from errands where id = $1", [e.errand.id])).rows[0]).toEqual({ state: "drafting", opening_attempt: 2 });
  });

  it("…and unchanged, the same basis posts", async () => {
    const e = await listed("Pn5");
    const T0 = Date.parse("2026-11-29T03:00:00.000Z");
    await db.query("update errands set state = 'holding', opening_text = '你好，买吃的时候请注意。', hold_until = $2 where id = $1", [e.errand.id, new Date(T0)]);
    await db.tx((t) => recordAccepted(t, e.errand.id, new Date(T0)));
    const deps = { db, config: config(), log, now: () => T0, conversations: app.deps.conversations, social: app.deps.social, afterCommit: () => {} };
    expect(await postOpening(deps, e.errand.id)).toBe("posted");
  });
});
