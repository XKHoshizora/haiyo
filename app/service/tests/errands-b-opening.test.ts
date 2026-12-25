import { noActivity } from "./helpers/no-activity.ts";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { OPENING_SENT } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { endErrand, owedSql, queueTurn } from "../src/errands/store.ts";
import { insertMessage, type MessageBody } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { heldToAnswer } from "../src/models/resolve.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { plantedSelf } from "./helpers/planted-self.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * Errands lane B, B4a (T3, T4): the opening run in the owner's own conversation — its request is `loadOpening`'s alone (the persona, whom
 * it writes to, the listed notes, A's other messages without their quotes, X's material-free replies after `material_since`, the full
 * instruction), it is never folded into, streamed, announced, retried, stopped or shown, and its post is `acceptOpening`'s, not a
 * message. On the real port, worker and database; the scripted gateway answers.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
plantedSelf({ app, db });

const configWith = (): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: true },
});

let accepted: Array<{ runId: string; text: string }> = [];
let metrics: Array<Record<string, unknown>> = [];
afterEach(async () => {
  accepted = [];
  metrics = [];
  await closeAllSockets();
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push(o as Record<string, unknown>)),
  warn: () => {},
  error: () => {},
};
const errands: ErrandsDeps = {
  ...errandsNotBuilt,
  acceptOpening: async (runId, text) => {
    accepted.push({ runId, text });
    return "held";
  },
};

function rig(gateway: ScriptedGateway = scriptedGateway(), config: Config = configWith()): { port: DbAgentPort; worker: AgentWorker; gateway: ScriptedGateway } {
  const { db: pool, blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
  return { port, worker, gateway };
}

/** A message in `conv` as `sender`, inserted under the conversation's row; its seq. */
async function say(conv: string, sender: string, body: MessageBody, kind: "text" | "file" = "text"): Promise<number> {
  return db.tx(async (t) => {
    await lockConversation(t, conv);
    return (await insertMessage(t, conv, sender, kind, body, null)).seq;
  });
}

/** `material_since` as `at` says (truncated between tests: absent unless set). */
const markSince = (at: string) => db.query("insert into errand_marks (key, at) values ('material_since', $1::timestamptz) on conflict (key) do update set at = excluded.at", [at]);

/** An owner note of A's (`vault` as given), listed on the errand at revision 0 as `how` when given; its id. */
async function note(e: SeededErrand, text: string, o: { vault?: boolean; how?: string } = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>("insert into owner_notes (owner_id, text, vault) values ($1, $2, $3) returning id", [e.errand.ownerId, text, o.vault ?? false]);
  const id = rows[0]!.id;
  if (o.how) {
    await db.query(
      `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
       select $1, 0, 'owner', id, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), vault, $3 from owner_notes where id = $2`,
      [e.errand.id, id, o.how],
    );
  }
  return id;
}

/** A drafting errand of A's X toward Y (B's when `b`), both on a site model, its notes pass done; nothing written yet. */
async function drafting(a: Actor, b?: Actor): Promise<SeededErrand> {
  const e = await seedErrand(app, { a, ...(b ? { b } : {}) });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
  return e;
}

/** A's instruction (its text, sent now) recorded as the errand's at revision 0; the opening run queued; its id. */
async function instruct(e: SeededErrand, text: string): Promise<string> {
  const seq = await say(e.own, e.errand.ownerId, { text });
  const asked = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
     values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [e.own, e.x, e.errand.ownerId, seq],
  );
  await db.query(
    `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision)
     values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)`,
    [e.own, seq, asked.rows[0]!.id, e.errand.id],
  );
  const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening"));
  if (q === "deferred") throw new Error("instruct: the opening stayed owed");
  return q.run.id;
}

/** Everything a call sent the model, as one string. */
const sent = (call: ModelCall): string => `${call.system}\n${JSON.stringify(call.messages)}`;

/** Runs the queued opening with the gateway answering `text`; the call it made. */
async function runOpening(r: ReturnType<typeof rig>, text = "你好，我是替主人来问一声的。"): Promise<ModelCall> {
  r.gateway.reply(text);
  expect(await r.worker.runOnce()).toBe(true);
  return r.gateway.calls.at(-1)!;
}

describe("the opening's request", () => {
  it("holds the persona, whom it writes to, the listed notes and the instruction — and none of the canaries", async () => {
    const r = rig();
    const a = await signUp(app, "Can");
    const e = await drafting(a, await signUp(app, "Cbb"));
    await markSince("2000-01-01T00:00:00Z");
    await db.query("update agents set persona = '你是一个说话很简短的助手。' where principal_id = $1", [e.x]);
    await db.query("update agents set intro = 'CANARY_YINTRO', persona = 'CANARY_YPERSONA' where principal_id = $1", [e.y]);
    await note(e, "LISTED_NOTE 主人周末有空", { how: "use" });
    await note(e, "CANARY_UNLISTED 主人的存款");
    await note(e, "CANARY_VAULT 主人的病历", { vault: true, how: "related" });
    await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, 'CANARY_HEARSAY 小道消息', false, 'hearsay')", [e.x]);
    await db.query("insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, 1, 'CANARY_SUMMARY')", [e.own, e.x]);
    // A plain earlier exchange (shown), then everything that must not be.
    await say(e.own, a.id, { text: "PLAIN_A 我们下周去爬山吧" });
    await say(e.own, e.x, { text: "PLAIN_X 好的，我记住了。" });
    await say(e.own, e.x, { text: "CANARY_WEB 网页上说……", toolCalls: [], webSources: [{ n: 1 }] } as MessageBody);
    await say(e.own, e.x, { text: "CANARY_EXCERPT 我查到了", lookups: { messages: 1 } } as MessageBody);
    await say(e.own, e.x, { text: "CANARY_TOLD 之前听说", material: true } as MessageBody);
    await say(e.own, e.x, { text: "CANARY_REPORT 对方回复了", errand: { id: e.errand.id, conversationId: e.own } } as MessageBody);
    await say(e.own, e.x, { text: "CANARY_FOUND 找到一条", found: [] } as MessageBody);
    await say(e.own, a.id, { text: "CANARY_FILE 附件说明", attachmentId: "00000000-0000-4000-8000-000000000001" } as MessageBody, "file");
    const g = await group(app, a, "一个群", [await signUp(app, "Gm"), await signUp(app, "Gn")]);
    await say(g, a.id, { text: "CANARY_GROUP 群里说的" });
    await instruct(e, "去跟对方说一声，我们周六见。");
    const call = await runOpening(r);
    noActivity(call);
    const all = sent(call);
    for (const canary of ["CANARY_YINTRO", "CANARY_YPERSONA", "CANARY_UNLISTED", "CANARY_VAULT", "CANARY_HEARSAY", "CANARY_SUMMARY", "CANARY_WEB", "CANARY_EXCERPT", "CANARY_TOLD", "CANARY_REPORT", "CANARY_FOUND", "CANARY_FILE", "CANARY_GROUP"]) {
      expect([canary, all.includes(canary)]).toEqual([canary, false]);
    }
    const names = (await db.query<{ name: string; handle: string }>("select display_name as name, handle from principals where id = $1", [e.y])).rows[0]!;
    for (const present of ["你是一个说话很简短的助手。", "LISTED_NOTE", "PLAIN_A", "PLAIN_X", "去跟对方说一声，我们周六见。", names.name]) {
      expect([present, all.includes(present)]).toEqual([present, true]);
    }
    expect(call.system).toContain(names.handle);
    // The instruction is the last turn.
    expect(JSON.stringify(call.messages.at(-1))).toContain("去跟对方说一声，我们周六见。");
    expect(metrics.find((m) => m.metric === "errand_opening_replies")).toMatchObject({ read: 1, skipped: 5 });
  });

  it("with no material_since mark, none of X's replies is read; one from before the mark is absent, one after it present", async () => {
    const r = rig();
    const a = await signUp(app, "Mk");
    const e = await drafting(a);
    await say(e.own, a.id, { text: "A_EARLIER 周末的事" });
    await say(e.own, e.x, { text: "X_BEFORE 好的" });
    await instruct(e, "告诉对方周六见。");
    expect(sent(await runOpening(r))).not.toContain("X_BEFORE");
    // With the mark: the reply from before it stays out, one after it is read.
    const e2 = await drafting(await signUp(app, "Mk2"));
    await say(e2.own, e2.errand.ownerId, { text: "A_ONE 第一件事" });
    await say(e2.own, e2.x, { text: "X_OLD 记下了" });
    await db.query("update messages set created_at = now() - interval '2 hours' where conversation_id = $1", [e2.own]);
    await markSince(new Date(Date.now() - 3_600_000).toISOString());
    await say(e2.own, e2.x, { text: "X_NEW 好的" });
    await instruct(e2, "告诉对方周六见。");
    const all = sent(await runOpening(r));
    expect([all.includes("X_OLD"), all.includes("X_NEW"), all.includes("A_ONE")]).toEqual([false, true, true]);
  });

  it("A's words an errand was made of before are marked `sent`, no others; what the mark says stands only where one is", async () => {
    const r = rig();
    const e = await drafting(await signUp(app, "Sn"));
    const seq = await say(e.own, e.errand.ownerId, { text: "SENT_ONE 去问对方几点集合" });
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [e.own, e.x, e.errand.ownerId, seq],
    );
    const earlier = await drafting(await signUp(app, "Sn2"));
    await db.query(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision)
       values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)`,
      [e.own, seq, run.rows[0]!.id, earlier.errand.id],
    );
    await say(e.own, e.errand.ownerId, { text: "NOT_SENT 也不知道他有没有多的帐篷" });
    await instruct(e, "好，去问他吧。");
    const { system } = await runOpening(r);
    expect(system).toContain('{"from":"owner","text":"SENT_ONE 去问对方几点集合","sent":true}');
    expect(system).toContain('{"from":"owner","text":"NOT_SENT 也不知道他有没有多的帐篷"}');
    expect(system).toContain(OPENING_SENT);

    const plain = await drafting(await signUp(app, "Sn3"));
    await say(plain.own, plain.errand.ownerId, { text: "NOT_SENT 也不知道他有没有多的帐篷" });
    await instruct(plain, "好，去问他吧。");
    const other = await runOpening(r);
    expect([other.system.includes("NOT_SENT"), other.system.includes('"sent"'), other.system.includes(OPENING_SENT)]).toEqual([true, false, false]);
  });

  it("a canary inside 「…」 in an earlier message of A's is absent; the same inside the instruction is present", async () => {
    const r = rig();
    const e = await drafting(await signUp(app, "Qt"));
    await markSince("2000-01-01T00:00:00Z");
    await say(e.own, e.errand.ownerId, { text: "他说「CANARY_QUOTED 别外传」，我们再看" });
    await instruct(e, "跟对方说：「QUOTED_IN_INSTRUCTION 我对花生过敏」");
    const all = sent(await runOpening(r));
    expect([all.includes("CANARY_QUOTED"), all.includes("我们再看"), all.includes("QUOTED_IN_INSTRUCTION")]).toEqual([false, true, true]);
  });

  it("the history is cut at openingWeight (4 000), the newest kept", async () => {
    const r = rig();
    const e = await drafting(await signUp(app, "Wt"));
    await markSince("2000-01-01T00:00:00Z");
    // 3 003 ASCII characters weigh 1 001; 9 000 weigh 3 000: 4 001 together.
    await say(e.own, e.errand.ownerId, { text: `OLDHEAD${"q".repeat(2989)}OLDTAIL` });
    await say(e.own, e.errand.ownerId, { text: `NEWHEAD${"z".repeat(8986)}NEWTAIL` });
    await instruct(e, "告诉对方周六见。");
    const call = await runOpening(r);
    const all = sent(call);
    expect([all.includes("NEWHEAD"), all.includes("NEWTAIL"), all.includes("OLDTAIL"), all.includes("OLDHEAD")]).toEqual([true, true, true, false]);
    // The newer whole (3 000), the older's last 1 000: its last 3 000 of 3 003 characters ("OLD" gone, "HEAD…" kept). (The history is
    // data in the system text since fix round 2, ruling 3: the instruction is the one turn.)
    const turns = call.system;
    expect([[...turns].filter((c) => c === "z").length, [...turns].filter((c) => c === "q").length, turns.includes(`"HEAD${"q".repeat(5)}`)]).toEqual([8986, 2989, true]);
  });

  it("the call's output is at most openingOutputTokens (800), with no reasoning; attempt 2 holds the instruction and the notes only", async () => {
    const r = rig();
    const e = await drafting(await signUp(app, "Ot"));
    await markSince("2000-01-01T00:00:00Z");
    await note(e, "LISTED_TWO 喜欢喝茶", { how: "use" });
    await say(e.own, e.errand.ownerId, { text: "EARLIER_TWO 之前的话" });
    await db.query("update errands set opening_attempt = 2 where id = $1", [e.errand.id]);
    await instruct(e, "告诉对方我请喝茶。");
    const call = await runOpening(r);
    expect(call.maxOutputTokens).toBeLessThanOrEqual(800);
    expect(call.reasoning).toBe("none");
    const all = sent(call);
    expect([all.includes("LISTED_TWO"), all.includes("告诉对方我请喝茶。"), all.includes("EARLIER_TWO")]).toEqual([true, true, false]);
  });
});

describe("the room a model that may think has for its opening", () => {
  /** The site model `fast`, as one that thinks although it was asked not to can: it lists a level. */
  const thinking = (): Config => ({ ...configWith(), siteModels: configWith().siteModels.map((m) => (m.id === "fast" ? { ...m, reasoning: ["low"] } : m)) });

  it("the lowest level's allowance is on top of openingOutputTokens, sent and held for; another model has the answer's limit alone", async () => {
    const held: number[] = [];
    for (const [name, config, limit] of [["Ka", configWith(), 800], ["Kb", thinking(), 800 + app.deps.config.reasoningAllowanceTokens.low]] as const) {
      const r = rig(undefined, config);
      const e = await drafting(await signUp(app, name));
      const run = await instruct(e, "告诉对方周六见。");
      const now = async () => (await db.query<{ status: string; held: string }>("select status, hold_micro::text as held from agent_runs where id = $1", [run])).rows[0]!;
      const answer = r.gateway.hang();
      const running = r.worker.runOnce();
      const call = await answer.reached;
      expect([call.reasoning, call.maxOutputTokens]).toEqual(["none", limit]);
      held.push(Number((await now()).held));
      answer.release("你好，周六见。");
      await running;
      expect(await now()).toEqual({ status: "done", held: "0" });
    }
    // Two micro-points a token of output; the inputs are alike to a few bytes.
    expect(held[1]! - held[0]!).toBeGreaterThan(2 * app.deps.config.reasoningAllowanceTokens.low - 200);
  });

  it("a model that nothing stops from thinking has the room of the level it is called at, as a reply at that level has", async () => {
    // (The catalogue's own: neither can be asked not to think, and the least each takes is its first.)
    for (const [name, model, reasoning] of [["Kg", "gpt-5.5-pro", ["medium", "high"]], ["Kh", "fugu", ["high", "xhigh"]], ["Ki", "gpt-6.2-sol", ["low", "medium"]]] as const) {
      const c = configWith();
      const r = rig(undefined, { ...c, siteModels: c.siteModels.map((m) => (m.id === "fast" ? { ...m, model, contextTokens: 1_000_000, reasoning: [...reasoning] } : m)) });
      const e = await drafting(await signUp(app, name));
      await instruct(e, "告诉对方周六见。");
      const call = await runOpening(r);
      expect([call.reasoning, call.maxOutputTokens]).toEqual([reasoning[0], 800 + c.reasoningAllowanceTokens[reasoning[0]]]);
    }
  });
});

it("less and less room to think is tried down to what the lowest level would come to, whatever the level (`heldToAnswer`)", () => {
  const { reasoningAllowanceTokens } = configWith();
  const extras = (contextTokens: number, reasoning: "low" | "high") => heldToAnswer({ reasoningAllowanceTokens }, { contextTokens, reasoning, call: { maxOutputTokens: 4096 } }, 800).map((m) => m.call.maxOutputTokens - 800);
  const { low, high } = reasoningAllowanceTokens;
  expect(extras(1_000_000, "low")).toEqual([low, low / 2, low / 4, 0]);
  const tried = extras(1_000_000, "high");
  expect(tried[0]).toBe(high);
  expect(tried.at(-1)).toBe(0);
  expect(tried.at(-2)).toBeGreaterThanOrEqual(low / 4);
  expect(tried.at(-2)).toBeLessThan(low / 2);
});

describe("a small window and a long persona", () => {
  it("the room to think is cut before the opening is given up: none of it, when the words leave none", async () => {
    const c = configWith();
    const small = { ...c, siteModels: c.siteModels.map((m) => (m.id === "fast" ? { ...m, contextTokens: 4096, reasoning: ["low" as const] } : m)) };
    const limits: number[] = [];
    for (const [name, persona] of [["Kc", 200], ["Kd", 1000], ["Ke", 1350], ["Kf", 1750]] as const) {
      const r = rig(undefined, small);
      const e = await drafting(await signUp(app, name));
      await db.query("update agents set persona = $2 where principal_id = $1", [e.x, "稳".repeat(persona)]);
      await instruct(e, "告诉对方周六见。");
      r.gateway.reply("你好，周六见。");
      await r.worker.runOnce();
      limits.push(r.gateway.calls[0]?.maxOutputTokens ?? 0);
    }
    expect(limits).toEqual([2448, 1624, 1212, 800]);
  });
});

describe("the opening run is hidden from its owner", () => {
  it("its post is acceptOpening's with the cleaned text: no message, no acknowledgement", async () => {
    const r = rig();
    const e = await drafting(await signUp(app, "Po"));
    const run = await instruct(e, "告诉对方周六见。");
    const before = (await db.query("select 1 from messages where conversation_id = $1", [e.own])).rowCount;
    await runOpening(r, "  你好，周六见。<af-persona>x</af-persona>");
    expect(accepted).toEqual([{ runId: run, text: "你好，周六见。" }]);
    expect((await db.query("select 1 from messages where conversation_id = $1", [e.own])).rowCount).toBe(before);
    // What it says before a tool is never a message.
    const e2 = await drafting(await signUp(app, "Po2"));
    const second = await instruct(e2, "告诉对方周日见。");
    const ticket = (await r.port.claimNext())!;
    expect(ticket.id).toBe(second);
    expect("status" in (await r.port.begin(ticket))).toBe(false);
    // ("empty": not posted, and not kept with the reply either — fix round 2, finding 6.)
    expect(await r.port.acknowledge(ticket, { text: "我先查一下。", reasoning: "" })).toBe("empty");
    expect((await db.query("select 1 from messages where conversation_id = $1 and client_txn like 'ack:%'", [e2.own])).rowCount).toBe(0);
  });

  it("A's socket receives no frame of it — run, delta or activity — when it answers, fails, or is recovered", async () => {
    const r = rig();
    const a = await signUp(app, "Sk");
    const e = await drafting(a);
    const socket = await connect(app, a);
    const first = await instruct(e, "告诉对方周六见。");
    r.gateway.fail("provider_unavailable", { status: 502 });
    expect(await r.worker.runOnce()).toBe(true);
    const again = (await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and status = 'queued'", [e.errand.id])).rows[0]!.id;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [again]);
    expect(await r.port.releaseRun(again)).toBe(true);
    const e2 = await drafting(a, await signUp(app, "Sk2"));
    const third = await instruct(e2, "告诉对方周日见。");
    await runOpening(r);
    await app.realtime.idle();
    const ours = new Set([first, again, third]);
    const frames = socket.events.filter((f) => ["run", "delta"].includes(f.type) || "activity" in f);
    expect(frames.filter((f) => ours.has(f.run?.id ?? f.runId))).toEqual([]);
    expect(frames.filter((f) => f.conversationId === e.own || f.conversationId === e2.own)).toEqual([]);
  });

  it("A's message sent while the opening is queued is not folded into it: it waits, and gets its own reply after", async () => {
    const r = rig();
    const a = await signUp(app, "Fd");
    const e = await drafting(a);
    const opening = await instruct(e, "告诉对方周六见。");
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/messages`, { text: "顺便问一下明天天气", clientTxn: "fd1" })).status).toBe(201);
    expect((await db.query("select 1 from deferred_calls where conversation_id = $1", [e.own])).rowCount).toBe(1);
    const row = (await db.query<{ call_seqs: string[] }>("select call_seqs from agent_runs where id = $1", [opening])).rows[0]!;
    expect(row.call_seqs).toEqual([]);
    await runOpening(r);
    const next = (await db.query<{ id: string; errand_id: string | null }>("select id, errand_id from agent_runs where conversation_id = $1 and status = 'queued'", [e.own])).rows;
    expect(next.map((n) => n.errand_id)).toEqual([null]);
    r.gateway.reply("明天晴。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2", [e.own, e.x])).rows.map((m) => m.text)).toEqual(["明天晴。"]);
  });

  it("GET …/run never names it; 重试, stop and dismiss do not see it", async () => {
    const r = rig();
    const a = await signUp(app, "Gr");
    const e = await drafting(a);
    const run = await instruct(e, "告诉对方周六见。");
    const shown = async () => (await api(app, a, "GET", `/api/conversations/${e.own}/run`)).json.run;
    const before = await shown();
    expect(before?.id).not.toBe(run);
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/runs/${run}/stop`)).status).toBe(404);
    r.gateway.fail("provider_rejected", { status: 400 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [run])).rows[0]!.status).toBe("failed");
    expect((await shown())?.id).not.toBe(run);
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/runs/retry`, { runId: run })).status).toBe(404);
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/runs/dismiss`)).status).toBe(200);
    expect((await db.query<{ dismissed_at: Date | null }>("select dismissed_at from agent_runs where id = $1", [run])).rows[0]!.dismissed_at).toBe(null);
  });

  it("recovery at start-up ends a running opening as any run and queues it again once, announcing nothing", async () => {
    const e = await drafting(await signUp(app, "Rc"));
    const run = await instruct(e, "告诉对方周六见。");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    const rows = (await db.query<{ status: string }>("select status from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows;
    expect(rows.map((x) => x.status)).toEqual(["failed", "queued"]);
  });

  // A missing errand makes the guard inside acceptOpening throw.
  // A throw there is "not posted" (the run ends `busy`, never charged), and its errand gets exactly one outcome a time: queued again once,
  // then `unavailable (lost)` — the worker goes on.
  it("acceptOpening throwing (the guard's missing errand): not posted, one outcome each time — requeued once, then unavailable (lost)", async () => {
    const throwing: ErrandsDeps = { ...errands, acceptOpening: async () => Promise.reject(new Error("errands: no errand to guard")) };
    const config = configWith();
    const { db: pool, blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: throwing });
    const gateway = scriptedGateway();
    const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
    const e = await drafting(await signUp(app, "Gt"));
    await instruct(e, "告诉对方周六见。");
    gateway.reply("你好，周六见。");
    expect(await worker.runOnce()).toBe(true);
    const row = (await db.query<{ state: string; requeued: boolean }>("select state, requeued from errands where id = $1", [e.errand.id])).rows[0]!;
    expect(row).toEqual({ state: "drafting", requeued: true });
    expect((await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows).toEqual([
      { status: "failed", error: "busy" },
      { status: "queued", error: null },
    ]);
    gateway.reply("你好，周六见。");
    expect(await worker.runOnce()).toBe(true);
    const ended = (await db.query<{ state: string; end_reason: string; end_cause: string }>("select state, end_reason, end_cause from errands where id = $1", [e.errand.id])).rows[0]!;
    expect(ended).toEqual({ state: "ended", end_reason: "unavailable", end_cause: "lost" });
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and status in ('queued', 'running')", [e.errand.id])).rowCount).toBe(0);
  });

  // Fix round 3, ruling 7 (lane A's fix round 3, need 5): a stale call of `acceptOpening` — the same run again, a run no longer running, a
  // moved tuple — answers `ended` and writes nothing; one whose errand ended in its own transaction answers `ended` too. Either way the run
  // ends with nothing more (`done`: it is not tried again) and the errand has exactly the one outcome it had.
  it("acceptOpening answering ended (a stale call, or the errand ended in its transaction): the run ends with nothing more, one outcome on the errand", async () => {
    // (An ending in acceptOpening's transaction marks the running run `errand_ended`, as every ending does: recorded so, not tried again.)
    const cases: Array<[string, (errandId: string) => Promise<void>, { state: string; lines: string[]; run: { status: string; error: string | null } }]> = [
      [
        "stale: the errand moved to holding meanwhile",
        async (id) => void (await db.query("update errands set state = 'holding', opening_text = '别的那一版', hold_until = now() + interval '1 minute' where id = $1", [id])),
        { state: "holding", lines: [], run: { status: "done", error: null } },
      ],
      [
        "ended in acceptOpening's own transaction (unavailable, judge)",
        async (id) => void (await db.tx((t) => endErrand(t, id, "unavailable", { cause: "judge" }))),
        { state: "ended", lines: ["unavailable_self"], run: { status: "cancelled", error: "errand_ended" } },
      ],
    ];
    let n = 0;
    for (const [name, change, want] of cases) {
      const stale: ErrandsDeps = {
        ...errands,
        acceptOpening: async (runId) => {
          const id = (await db.query<{ errand_id: string }>("select errand_id from agent_runs where id = $1", [runId])).rows[0]!.errand_id;
          await change(id);
          return "ended";
        },
      };
      const config = configWith();
      const { db: pool, blobs, conversations, reads } = app.deps;
      const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands: stale });
      const gateway = scriptedGateway();
      const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
      const e = await drafting(await signUp(app, `St${++n}`));
      const run = await instruct(e, "告诉对方周六见。");
      gateway.reply("你好，周六见。");
      expect(await worker.runOnce()).toBe(true);
      expect(await worker.runOnce()).toBe(false);
      const runs = (await db.query<{ id: string; status: string; error: string | null }>("select id, status, error from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows;
      expect([name, runs]).toEqual([name, [{ id: run, ...want.run }]]);
      const row = (await db.query<{ state: string; requeued: boolean; owed: string | null }>(`select state, requeued, ${owedSql("initiator", "errands")} as owed from errands where id = $1`, [e.errand.id])).rows[0]!;
      expect([name, row]).toEqual([name, { state: want.state, requeued: false, owed: null }]);
      const lines = (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line'", [e.errand.id])).rows.map((x) => x.code);
      expect([name, lines]).toEqual([name, want.lines]);
    }
  });

  // Fix round 2, review finding 5: `acceptOpening` committed a first hit (attempt 2, the rewrite owed: plan A7a) and the process died
  // before the run's end. That run did what it was for: the rewrite is queued from the marker, and its own one second try is untouched.
  it("a restart after acceptOpening owed the rewrite and before the run's end queues the rewrite without spending its retry", async () => {
    const e = await drafting(await signUp(app, "Rw"));
    const run = await instruct(e, "告诉对方周六见。");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
    await db.query("update errands set opening_attempt = 2 where id = $1", [e.errand.id]);
    await setOwed(db, e.errand.id, "initiator", "rewrite");
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    const row = (await db.query<{ requeued: boolean; owed: string | null; attempt: number }>(`select requeued, ${owedSql("initiator", "errands")} as owed, opening_attempt as attempt from errands where id = $1`, [e.errand.id])).rows[0]!;
    expect(row).toEqual({ requeued: false, owed: null, attempt: 2 });
    const rows = (await db.query<{ status: string; step: string }>("select status, errand_step as step from agent_runs where errand_id = $1 order by created_at, id", [e.errand.id])).rows;
    expect(rows).toEqual([{ status: "failed", step: "opening" }, { status: "queued", step: "opening" }]);
  });
});
