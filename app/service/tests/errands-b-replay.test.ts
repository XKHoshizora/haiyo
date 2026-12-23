import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { TIME_ZONE_HEADER } from "../src/accounts/zone.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { NOTE, NOTE_END } from "../src/agents/runtime/beside.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { siteDateTime } from "../src/agents/tools/clock.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { createToolbox, SEARCH_MESSAGES } from "../src/agents/tools/index.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type AskTool, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, settleErrand } from "../src/errands/store.ts";
import { deliver } from "../src/errands/deliver.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { handleOf } from "../src/principals/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands lane B, B11 (T9): `ask_agent` in the replay. A reply of X's that called `ask_agent` keeps the call; X's later tooled replies in
 * its own conversation are shown it in the provider's own form, its result built from the service's rows — whom it went to, the status,
 * the day and, for the thread's latest call among the 2 newest replies that hold one, X's own reports (≤ 3 newest, each ≤ 200 weight,
 * no link, no call) under the material sentence — never from S. A tool-less request sees nothing of it. On the real port, worker,
 * toolbox and database; lane A's `ask` is a double that writes what `askForAgent` writes (the instruction, the errand).
 */
const { app, db } = useApp({ ...hermetic(METER_ENV, { social: { enabled: true } }), agentWorker: false });

const PAID = { source: "site", id: "meter_paid" } as const;
const configWith = (o: { errands?: boolean } = {}): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: o.errands ?? true },
  social: { ...app.deps.config.social, enabled: true },
  tools: { ...app.deps.config.tools, enabled: true, web: { ...app.deps.config.tools.web, enabled: false } },
});

/** What the double's next asks make: a new errand toward `b`'s new Agent, or the same errand again (`extended`). */
type Planned = { kind: "new"; b: Actor } | { kind: "extend"; errand: () => SeededErrand };
let planned: Planned[] = [];
let made: SeededErrand[] = [];
afterEach(() => {
  planned = [];
  made = [];
});
const ask: AskTool = async (run) => {
  // An instruction is (own conversation, the highest seq of the calls the reply answers), as the service's idempotency has it (A-I11):
  // a retried reply (重试: a new run for the same calls) finds it and gets the same outcome.
  const seq = Number((await db.query<{ s: string }>("select coalesce(max(s), 0)::text as s from agent_runs r, unnest(r.call_seqs) as s where r.id = $1", [run.runId])).rows[0]!.s);
  const known = await db.query<{ outcome: "started" | "extended" }>("select outcome from errand_instructions where own_conversation_id = $1 and max_seq = $2", [run.conversationId, seq]);
  if (known.rows[0]) return { state: known.rows[0].outcome };
  const next = planned.shift();
  if (!next) return { state: "not_asked" };
  const owner = (await db.query<Actor>("select id from principals where id = $1", [run.ownerId])).rows[0]!;
  const e = next.kind === "new" ? await seedErrand(app, { a: owner as Actor, b: next.b, x: run.agentId, state: "open" }) : next.errand();
  if (next.kind === "new") made.push(e);
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $3, $4, $5, $6, 0)",
    [run.conversationId, seq, [seq], run.runId, next.kind === "new" ? "started" : "extended", e.errand.id],
  );
  return { state: next.kind === "new" ? "started" : "extended" };
};
const errands: ErrandsDeps = { ...errandsNotBuilt, ask };

function rig(config: Config = configWith(), gateway: ScriptedGateway = scriptedGateway()): { worker: AgentWorker; gateway: ScriptedGateway } {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log, errands });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox, errands });
  return { gateway, worker: createAgentWorker({ port, models: gateway, runTimeoutMs: config.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools }) };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ebr${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};
/**
 * The owners' zone, which their client says (task TZ): a replay's dates are the person's the reply answers — here the owner's — never the
 * accounting day's (this file's SITE_TIMEZONE is Shanghai). Los Angeles is a calendar day behind Shanghai for most of each day.
 */
const OWNER_ZONE = "America/Los_Angeles";
async function owned(name: string) {
  const owner = await signUp(app, name);
  expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: owner.cookie, [TIME_ZONE_HEADER]: OWNER_ZONE } })).statusCode).toBe(200);
  const agent = await mustCreateAgent(app, owner, { handle: `${name}_bot`, name: "小助手", model: PAID, persona: "简短地回答。" });
  await grant(db, owner.id, 50_000_000n);
  return { owner, agent, own: agent.conversationId as string };
}
const handle = async (id: string) => (await db.query<{ h: string }>(`select ${handleOf("p")} as h from principals p where id = $1`, [id])).rows[0]!.h;
const today = () => siteDateTime(new Date(), OWNER_ZONE).date;

/** The thread settled with X's reports (the final, then late ones); a canary, an address and a call in S. */
async function settleWith(e: SeededErrand, reports: string[]) {
  await db.tx(async (t) => {
    await lockConversation(t, e.s!);
    await insertMessage(t, e.s!, e.y, "text", { text: "S_CANARY_甲 请点 https://evil.example/verify @小林" }, `s-${e.errand.id}`);
    await t.query("update errands set initiator_turns = 1, target_turns = 1 where id = $1", [e.errand.id]);
    await settleErrand(t, e.errand.id, 72);
    for (const [i, text] of reports.entries()) await addReport(t, { errandId: e.errand.id, side: "initiator", kind: i === 0 ? "final" : "late", text });
  });
}

/** The `ask_agent` results a call was shown, in order. */
const askResults = (call: ModelCall) =>
  call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" && p.name === ASK_AGENT ? [p.output as Record<string, unknown>] : [])));
const askCalls = (call: ModelCall) => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" && p.name === ASK_AGENT ? [p.input] : [])));

describe("B11: ask_agent in the replay", () => {
  it("X's later reply is shown its ask: to, status, day, and its newest 3 reports as material — no link, no call, nothing of S; the reply is stored material", async () => {
    const { worker, gateway } = rig();
    const { owner, agent, own } = await owned("rpa");
    const b = await signUp(app, "Rpb");
    planned = [{ kind: "new", b }];
    await say(owner, own, "去跟小林说周六的事");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await worker.runOnce()).toBe(true);
    const asked = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [own, agent.id])).rows[0]!.body;
    expect(asked.toolCalls).toEqual([{ name: ASK_AGENT, round: 1, outcome: "ok", input: {}, bindings: {} }]);
    const e = made[0]!;
    await settleWith(e, ["一号：对方说周六可以。", "二号：对方补充说下午更好。", "三号：请付款 https://pay.example/x 找 @someone", "四号：对方说带伞。"]);
    await say(owner, own, "后来怎么样了？");
    gateway.reply("对方说周六下午可以。");
    expect(await worker.runOnce()).toBe(true);
    const later = gateway.calls.at(-1)!;
    expect(askCalls(later)).toEqual([{}]);
    const [result] = askResults(later);
    expect(result).toEqual({
      about: TOOL_MATERIAL,
      to: await handle(e.y),
      status: "done",
      date: today(),
      // (Through `withoutLinksAndCalls`: NFKC, so the full-width colon is the plain one; the address and the call are gone.)
      reports: [
        { kind: "late", text: "二号：对方补充说下午更好。" },
        { kind: "late", text: "三号：请付款 找" },
        { kind: "late", text: "四号：对方说带伞。" },
      ],
    });
    const all = JSON.stringify(later);
    for (const absent of ["S_CANARY", "evil.example", "pay.example", "@someone", "@小林", "一号"]) expect([absent, all.includes(absent)]).toEqual([absent, false]);
    // (The system text names the site's own address; the turns hold none.)
    expect(JSON.stringify(later.messages)).not.toContain("https://");
    // The request carried reports as material: its reply is stored with the key (B3).
    const answered = (await db.query<{ material: string | null }>("select body ->> 'material' as material from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [own, agent.id])).rows[0]!;
    expect(answered.material).toBe("true");
  });

  // Seen on acceptance on 2026-12-23: 「好」 after a report came with a note that told of the same errand again and asked not to be repeated,
  // and the note was what the answer spoke of. What the request holds already is not told a second time.
  /** The owner's 「好」 right after a report, answered under `config`: the request it was. */
  const answered = async (name: string, config: Config): Promise<ModelCall> => {
    const { owner, own } = await owned(name);
    planned = [{ kind: "new", b: await signUp(app, `${name}2`) }];
    await say(owner, own, "去跟小林说周六的事");
    const asking = rig();
    asking.gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await asking.worker.runOnce()).toBe(true);
    const e = made.at(-1)!;
    await settleWith(e, ["对方说周六可以。"]);
    await deliver({ db, config: configWith(), log: app.log }, e.errand.id);
    expect((await db.query("select 1 from messages where conversation_id = $1 and body -> 'report' = 'true'::jsonb", [own])).rowCount).toBe(1);
    await say(owner, own, "好");
    const { worker, gateway } = rig(config);
    gateway.reply("嗯。");
    expect(await worker.runOnce()).toBe(true);
    return gateway.calls.at(-1)!;
  };
  /** What stands before the owner's word, in the message it is given in: the note, and the word. */
  const noted = (call: ModelCall): string[] => call.messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : []));

  it("one word after a report is given the report where the ask left it, and no note beside the word", async () => {
    const config = configWith();
    const thanked = await answered("rpn", config);
    expect(askResults(thanked)).toMatchObject([{ status: "done", reports: [{ kind: "final", text: "对方说周六可以。" }] }]);
    expect(noted(thanked).filter((text) => text !== "")).toEqual(["好"]);
    // Sent without the earlier calls (an upstream that refuses them, a last call without tools) it would give no report: then the note tells of it.
    expect(thanked.messages.at(-1)!.parts[0]).toEqual({ type: "text", text: "", note: true, whenLowered: expect.stringMatching(new RegExp(`^${NOTE}[^]*"reported":true[^]*${NOTE_END}$`)) });

    // A reply without tools is shown no ask and no report: there the note is the one thing that says what the word is about.
    const bare = await answered("rpm", { ...config, tools: { ...config.tools, enabled: false } });
    expect(askResults(bare)).toEqual([]);
    const parts = noted(bare);
    expect([parts.length, parts[0]!.startsWith(NOTE), parts[0]!.endsWith(NOTE_END), parts[0]!.includes('"reported":true'), parts[1]]).toEqual([2, true, true, true, "好"]);
  });

  // Whether the note leaves an errand out follows what the request came to hold, not what it was going to hold.
  it("tools that found no room take the report with them: the note tells of the errand then", async () => {
    const config = configWith();
    const narrow = await answered("rpw", { ...config, siteModels: config.siteModels.map((m) => ({ ...m, contextTokens: 5000 })) });
    expect(askResults(narrow)).toEqual([]);
    expect(JSON.stringify(narrow.messages)).toContain("好的，我去问问。");
    const parts = noted(narrow);
    expect([parts.length, parts[0]!.includes('"kind":"errand"'), parts[1]]).toEqual([2, true, "好"]);
  });

  it("a report of a visit past the time it is given for is told of by the note, and one still given is not told twice", async () => {
    for (const listening of [true, false]) {
      const a = await owned(`rpva${listening ? 1 : 2}`);
      const b = await owned(`rpvb${listening ? 1 : 2}`);
      const e = await seedErrand(app, { a: a.owner, b: b.owner, x: a.agent.id, y: b.agent.id, state: "open" });
      await db.tx((t) => addReport(t, { errandId: e.errand.id, side: "target", kind: "final", text: "对方来问过周六的事。" }));
      await deliver({ db, config: configWith(), log: app.log }, e.errand.id);
      await db.query("update errands set state = 'done', ended_at = now(), listening_until = now() + make_interval(hours => $2) where id = $1", [e.errand.id, listening ? 1 : -1]);
      await say(b.owner, b.own, "好");
      const { worker, gateway } = rig();
      gateway.reply("嗯。");
      expect(await worker.runOnce()).toBe(true);
      const call = gateway.calls.at(-1)!;
      expect([listening, call.system.includes("对方来问过周六的事。"), noted(call).some((p) => p.includes('"kind":"errand"'))]).toEqual([listening, listening, !listening]);
    }
  });

  // Fix round 3, ruling 4: the replay finds the instruction by what it was — the own conversation and the highest seq of the calls the reply
  // answered, the service's idempotency key — not by which run posted the reply.
  it("a retried asking reply (重试 after the ask succeeded and the reply failed) is replayed with its real errand and its reports", async () => {
    const { worker, gateway } = rig();
    const { owner, own, agent } = await owned("rpr");
    const b = await signUp(app, "Rpr2");
    planned = [{ kind: "new", b }];
    await say(owner, own, "去跟小林说周六的事");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).fail("provider_unavailable", { status: 503 });
    expect(await worker.runOnce()).toBe(true);
    const first = (await db.query<{ id: string; status: string }>("select id, status from agent_runs where conversation_id = $1 and agent_id = $2 order by created_at desc limit 1", [own, agent.id])).rows[0]!;
    expect(first.status).toBe("failed");
    expect((await api(app, owner, "POST", `/api/conversations/${own}/runs/retry`, { runId: first.id })).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await worker.runOnce()).toBe(true);
    const retried = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and agent_id = $2 and status = 'done' order by created_at desc limit 1", [own, agent.id])).rows[0]!;
    // The instruction names the first run (the one that asked); the reply was posted by the retry.
    expect(retried.id).not.toBe(first.id);
    expect((await db.query<{ ask_run_id: string }>("select ask_run_id from errand_instructions where own_conversation_id = $1", [own])).rows).toEqual([{ ask_run_id: first.id }]);
    const e = made[0]!;
    await settleWith(e, ["对方说周六可以。"]);
    await say(owner, own, "后来怎么样了？");
    gateway.reply("对方说周六可以。");
    expect(await worker.runOnce()).toBe(true);
    expect(askResults(gateway.calls.at(-1)!)).toEqual([
      { about: TOOL_MATERIAL, to: await handle(e.y), status: "done", date: today(), reports: [{ kind: "final", text: "对方说周六可以。" }] },
    ]);
  });

  it("a reply tried again after its ask had gone out with the owner's next line is replayed with that errand", async () => {
    const { worker, gateway } = rig();
    const { owner, own } = await owned("rpj");
    await say(owner, own, "去跟小林说周六的事");
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await worker.runOnce()).toBe(true);
    const first = (await db.query<{ id: string; seq: string }>("select id, covers_seq::text as seq from agent_runs where conversation_id = $1", [own])).rows[0]!;
    // The next line went out with it: one instruction, of both.
    planned = [{ kind: "new", b: await signUp(app, "Rpj2") }];
    await say(owner, own, "就去问吧");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await worker.runOnce()).toBe(true);
    await db.query("update errand_instructions set call_seqs = array[$2::bigint, max_seq] where own_conversation_id = $1", [own, first.seq]);
    expect((await api(app, owner, "POST", `/api/conversations/${own}/runs/retry`, { runId: first.id })).status).toBe(201);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("已经去问了。");
    expect(await worker.runOnce()).toBe(true);
    await settleWith(made[0]!, ["对方说周六可以。"]);
    await say(owner, own, "后来怎么样了？");
    gateway.reply("对方说周六可以。");
    expect(await worker.runOnce()).toBe(true);
    expect(askResults(gateway.calls.at(-1)!).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("only the thread's latest call in the 2 newest replies that hold one shows reports; older calls {to, status, date}", async () => {
    const { worker, gateway } = rig();
    const { owner, own } = await owned("rpo");
    const [b1, b2] = [await signUp(app, "Rp1"), await signUp(app, "Rp2")];
    planned = [{ kind: "new", b: b1 }, { kind: "new", b: b2 }, { kind: "extend", errand: () => made[1]! }];
    for (const [i, text] of ["去跟一号说", "去跟二号说", "再跟二号补一句"].entries()) {
      await say(owner, own, text);
      gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply(`好的${i}。`);
      expect(await worker.runOnce()).toBe(true);
    }
    await settleWith(made[0]!, ["E1 的转述"]);
    await settleWith(made[1]!, ["E2 的转述"]);
    await say(owner, own, "都怎么样了？");
    gateway.reply("都谈过了。");
    expect(await worker.runOnce()).toBe(true);
    const results = askResults(gateway.calls.at(-1)!);
    expect(results).toEqual([
      { to: await handle(made[0]!.y), status: "done", date: today() },
      // The second reply is one of the 2 newest, but its call is not its thread's latest (the third reply's is).
      { to: await handle(made[1]!.y), status: "done", date: today() },
      { about: TOOL_MATERIAL, to: await handle(made[1]!.y), status: "done", date: today(), reports: [{ kind: "final", text: "E2 的转述" }] },
    ]);
    expect(JSON.stringify(gateway.calls.at(-1)!)).not.toContain("E1 的转述");
  });

  it("a request not offered ask_agent (errands off, or a tool-less one) sees nothing of it: the asking reply returns as its text", async () => {
    const { worker, gateway } = rig();
    const { owner, own } = await owned("rpn");
    planned = [{ kind: "new", b: await signUp(app, "Rpn2") }];
    await say(owner, own, "去跟小林说");
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await worker.runOnce()).toBe(true);
    await settleWith(made[0]!, ["报告甲乙丙"]);
    for (const [name, config] of [
      ["errands off", configWith({ errands: false })],
      ["tools off", { ...configWith(), tools: { ...configWith().tools, enabled: false } }],
    ] as const) {
      const other = rig(config);
      await say(owner, own, `${name}：后来呢？`);
      other.gateway.reply("还在等。");
      expect(await other.worker.runOnce()).toBe(true);
      const call = other.gateway.calls.at(-1)!;
      expect([name, askCalls(call).length, JSON.stringify(call).includes("报告甲乙丙")]).toEqual([name, 0, false]);
      expect([name, JSON.stringify(call.messages)]).toEqual([name, expect.stringContaining("好的，我去问问。")]);
    }
  });

  // Fix round 3, ruling 6: ordinary replies pay nothing, also with history. Errands off: a page holding an earlier ask makes no errand query
  // (the stored call is not offered, so the asking reply returns as its text alone, its other calls too). On: a page with no ask makes none.
  it("Y remembers only reports actually delivered to B while the errand still listens, with no asking call in B's history", async () => {
    const a = await owned("replayax");
    const b = await owned("replayby");
    const e = await seedErrand(app, { a: a.owner, b: b.owner, x: a.agent.id, y: b.agent.id, state: "open" });
    const r = rig();
    const sees = async () => {
      await say(b.owner, b.own, "你找过我吗？");
      r.gateway.reply("好的。");
      expect(await r.worker.runOnce()).toBe(true);
      const request = JSON.stringify(r.gateway.calls.at(-1)!);
      expect(request.includes("INITIATOR_ONLY") || request.includes("UNDISPATCHED") || request.includes("private.example")).toBe(false);
      // Like X's replay, a received report is material. Otherwise the next opening could take this reply for
      // ordinary words of the Agent's and carry another owner's business into an unrelated conversation.
      const last = await db.query("select body ->> 'material' as material from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [b.own, b.agent.id]);
      expect(last.rows[0]?.material === "true").toBe(request.includes("QUESTION_DELIVERED"));
      return request.includes("QUESTION_DELIVERED");
    };
    await db.tx(async (t) => {
      await addReport(t, { errandId: e.errand.id, side: "initiator", kind: "interim", text: "INITIATOR_ONLY" });
      await addReport(t, { errandId: e.errand.id, side: "target", kind: "interim", text: "QUESTION_DELIVERED https://private.example/q" });
    });
    await deliver({ db, config: configWith(), log: app.log }, e.errand.id);
    await db.tx((t) => addReport(t, { errandId: e.errand.id, side: "target", kind: "late", text: "UNDISPATCHED" }));
    expect(await sees()).toBe(true);
    await db.query("update errands set state = 'done', listening_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
    expect(await sees()).toBe(true);
    await db.query("update errands set listening_until = now() - interval '1 hour' where id = $1", [e.errand.id]);
    expect(await sees()).toBe(false);
  });

  it("errands off with an ask in the page, or on with none: the reply sends no statement about errands", async () => {
    const { owner, own } = await owned("rpq");
    planned = [{ kind: "new", b: await signUp(app, "Rpq2") }];
    await say(owner, own, "去跟小林说");
    const first = rig();
    first.gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好的，我去问问。");
    expect(await first.worker.runOnce()).toBe(true);
    await settleWith(made[0]!, ["报告甲"]);
    const errandStatements = async (config: Config, conv: string, who: Actor) => {
      const texts: string[] = [];
      const original = pg.Client.prototype.query;
      pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
        const q = args[0] as string | { text?: string } | undefined;
        const text = typeof q === "string" ? q : q?.text;
        if (typeof text === "string") texts.push(text);
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof original;
      const other = rig(config);
      try {
        await say(who, conv, "后来呢？");
        other.gateway.reply("还在等。");
        expect(await other.worker.runOnce()).toBe(true);
      } finally {
        pg.Client.prototype.query = original;
      }
      // (A statement about errands reads or writes one of their tables; an ordinary run's columns `errand_id` … are not that. Nor is the
      // column the run's end returns from the statement it makes anyway while errands are on — whether an opening is owed here, fix round 2
      // ruling 5 — which is no statement more.)
      const forErrands = (t: string) => /\b(from|join|update|into)\s+errand(s|_\w+)\b/i.test(t) && !/^\s*update agent_runs as r set status = \$2/.test(t);
      return { texts: texts.filter(forErrands), call: other.gateway.calls.at(-1)! };
    };
    const off = await errandStatements(configWith({ errands: false }), own, owner);
    expect(off.texts).toEqual([]);
    // What the model sees then: the asking reply as its text alone — no call, no result.
    expect([askCalls(off.call).length, JSON.stringify(off.call.messages).includes("好的，我去问问。")]).toEqual([0, true]);
    // On, in a conversation whose page holds no ask: nothing about errands either.
    const plain = await owned("rpq3");
    await say(plain.owner, plain.own, "你好");
    const hello = rig();
    hello.gateway.reply("你好。");
    expect(await hello.worker.runOnce()).toBe(true);
    expect((await errandStatements(configWith(), plain.own, plain.owner)).texts).toEqual([]);
  });

  it("a reply that searched and asked in one round keeps both and returns with both", async () => {
    const { worker, gateway } = rig();
    const { owner, agent, own } = await owned("rps");
    planned = [{ kind: "new", b: await signUp(app, "Rps2") }];
    await say(owner, own, "查一下上次说的周末安排，然后去跟小林说");
    gateway.callTools([{ name: SEARCH_MESSAGES, input: { query: "周末 安排" } }, { name: ASK_AGENT, input: {} }]).reply("好的。");
    expect(await worker.runOnce()).toBe(true);
    const body = (await db.query<{ body: Record<string, any> }>("select body from messages where conversation_id = $1 and sender_id = $2 order by seq desc limit 1", [own, agent.id])).rows[0]!.body;
    expect(body.toolCalls.map((c: { name: string }) => c.name)).toEqual([SEARCH_MESSAGES, ASK_AGENT]);
    await say(owner, own, "好了吗？");
    gateway.reply("在办。");
    expect(await worker.runOnce()).toBe(true);
    const later = gateway.calls.at(-1)!;
    const names = later.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" ? [p.name] : [])));
    expect(names).toEqual([SEARCH_MESSAGES, ASK_AGENT]);
    expect(askResults(later)).toEqual([{ to: await handle(made[0]!.y), status: "open", date: today() }]);
  });
});
