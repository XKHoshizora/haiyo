import { beforeEach, describe, expect, it } from "vitest";
import { hubControl } from "../../src/agents/external/contracts.ts";
import type { ExternalHub, Session } from "../../src/agents/external/hub.ts";
import type { AgentPortDeps } from "../../src/agents/port/types.ts";
import { ASK_RULES_TO_PERSON } from "../../src/agents/runtime/prompt.ts";
import { ASK_AGENT } from "../../src/agents/tools/ask.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, NAMED_QUESTION } from "../../src/errands/judge.ts";
import type { Judge } from "../../src/judge/client.ts";
import { READ_ATTACHMENT, READ_MORE, RUN_MCP_PATH } from "../../src/mcp/server.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "../helpers/judge.ts";
import { scriptedGateway } from "../helpers/models.ts";

/**
 * Slice B (docs/design/2026-12-08-external-errands-and-agent-talk.md D5–D7), THE WHOLE PATH on the app as app.ts builds it with
 * `EXTERNAL {"enabled": true}` and errands as shipped: A's own message to A's external X → the offer of `ask_agent` → its call over the
 * site's run tools (`POST /api/mcp/run`, the offer's token) → the hold card → X's opening → its post → Y's one answer (B's in-site
 * Agent, the app's own worker) → X's one final. Only two things are stand-ins: the judge (scripted, as a calibrated one answers) and X's
 * computer (a fake socket on the app's own hub that answers what the test says). The gate `EXTERNAL_MAY_ASK` stays false in the source: the
 * port's `externalMayAsk` (AgentPortDeps, "tests lift it") is set here for this file's app and nowhere else.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 2000,
  dailyLimit: 100_000,
};
const gateway = scriptedGateway();
const scripted = scriptedJudge();
/** What the notes pass's judgement waits for (a test's own order of "the reply ended" and "the notes pass ended"); null: nothing. */
let notesGate: Promise<void> | null = null;
const judge: Judge = {
  async ask(state, questions, signal) {
    if (notesGate !== null && questions.some((q) => q.key === NAMED_QUESTION.key)) await notesGate;
    return scripted.ask(state, questions, signal);
  },
};
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }), ERRANDS: JSON.stringify({ holdSeconds: 0, sweepMs: 3_600_000 }) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

const ASKED = "帮我问问 @%b.amo 周六有没有空";
/** `share`: how likely the judge says the owner asks for somebody to be contacted, by what the owner's message says. */
let continues = 0.02;
function judgeAnswers(state: string, questions: readonly { key: string }[]): ScriptedAnswers {
  if (questions.some((q) => q.key === "continues")) {
    return { continues: Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? continues : o === "ack_only" ? 1 - continues : 0])) };
  }
  if (questions.some((q) => q.key === NAMED_QUESTION.key)) return { note: Object.fromEntries(Object.keys(NAMED_QUESTION.options).map((o) => [o, o === "unrelated" ? 1 : 0])) };
  if (questions.some((q) => q.key === "next")) return { next: { circles: 0, reply: 0.95, owner: 0, done: 0.05 }, consults: 0.02 };
  if (questions.some((q) => q.key === "intent")) return { intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.95 : o === "mention" ? 0.05 : 0])) };
  const out: ScriptedAnswers = {};
  for (const q of questions) out[q.key] = 0.05;
  return out;
}

type Fake = Session & { frames: Array<Record<string, any>> };
let a: Actor;
let b: Actor;
let x: { id: string; own: string; connection: string };
let y: { id: string; own: string };
let sock: Fake;
const hub = () => hubControl() as unknown as ExternalHub;

/** X's computer connected (again): a live socket of its connection on the app's own hub, told `ready`. */
async function connect(): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [x.connection],
  );
  const s: Fake = { connectionId: x.connection, ownerId: rows[0]!.owner_id, generation: Number(rows[0]!.generation), socketSeq: Number(rows[0]!.seq), frames: [], send: (f) => void s.frames.push(f), close: () => {} };
  hub().attach(s);
  await hub().ready(s);
  return s;
}

beforeEach(async () => {
  // The port's own hook, never the constant: what an external run is offered is asked of it at each admission.
  (app.agentPort as unknown as { deps: AgentPortDeps }).deps.externalMayAsk = true;
  notesGate = null;
  continues = 0.02;
  gateway.calls.splice(0);
  scripted.calls.splice(0);
  scripted.answer(judgeAnswers);
  a = await signUp(app, "outa");
  b = await signUp(app, "outb");
  await befriend(app, a, b);
  const xs = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" } });
  const ys = await mustCreateAgent(app, b, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
  y = { id: ys.id as string, own: ys.conversationId as string };
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  // X is A's Claude Code on A's login. (One note of A's, so that the notes pass asks the judge.)
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [xs.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', '{\"slots\": 2}') returning id", [a.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'full')", [
    xs.id,
    c.rows[0]!.id,
  ]);
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "我周末不吃辣"]);
  x = { id: xs.id as string, own: xs.conversationId as string, connection: c.rows[0]!.id };
  sock = await connect();
});

async function until<T>(what: string, read: () => Promise<T | null | undefined | false> | T | null | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
type Offer = { offerId: string; runId: string; billing: string; envelope: { system: string; asked: unknown }; mcp: { url: string; token: string; tools: string[] } };
const offers = (s: Fake = sock) => s.frames.filter((f) => f.type === "run.offer") as unknown as Offer[];
/** The `n`th run X's computer is offered (1 first): accepted. Waited for without the hub's 30 s sweep: `ms` is well under it. */
async function taken(n: number, s: Fake = sock, ms = 5_000): Promise<Offer> {
  const offer = await until(`offer ${n}`, () => offers(s)[n - 1], ms);
  await hub().accept(s, { offerId: offer.offerId });
  return offer;
}
async function answered(offer: Offer, text: string, s: Fake = sock): Promise<void> {
  await hub().result(s, { offerId: offer.offerId }, text);
  expect(s.frames.at(-1)).toMatchObject({ type: "run.done", offerId: offer.offerId });
}
/** A call of the run tools as the connector's relay makes it: the offer's token, one JSON-RPC request. The output, as the model reads it. */
async function tool(offer: Offer, name: string): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: "POST", url: RUN_MCP_PATH, headers: { authorization: `Bearer ${offer.mcp.token}` }, payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } } });
  expect(res.statusCode).toBe(200);
  return JSON.parse(res.json().result.content[0].text) as Record<string, unknown>;
}
let txn = 0;
const says = async (text: string) => expect((await api(app, a, "POST", `/api/conversations/${x.own}/messages`, { text, clientTxn: `out${++txn}` })).status).toBe(201);
const step = async (runId: string) =>
  (await db.query<{ step: string | null; report: string | null }>("select errand_step as step, errand_report as report from agent_runs where id = $1", [runId])).rows[0]!;
const errands = async () =>
  (await db.query<{ id: string; state: string; provisional: boolean; target_id: string; conversation_id: string | null }>("select id, state, provisional, target_id, conversation_id from errands where initiator_id = $1 order by created_at", [x.id])).rows;
const cards = async () =>
  (await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = 'errand'", [x.own])).rowCount;
const textsOf = async (conversationId: string, sender: string) =>
  (await db.query<{ text: string; report: boolean }>("select body ->> 'text' as text, coalesce(body -> 'report' = 'true'::jsonb, false) as report from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [conversationId, sender])).rows;

/** A asks, X calls the tool and says it goes: the errand made. */
async function asked(): Promise<{ offer: Offer; errandId: string }> {
  await says(ASKED.replace("%b", b.handle));
  const offer = await taken(1);
  expect(await tool(offer, ASK_AGENT)).toMatchObject({ state: "started" });
  await answered(offer, "好，我这就去问。");
  return { offer, errandId: (await errands())[0]!.id };
}
/** X's opening taken, written and posted (no hold here): the thread's conversation, Y's answer due. */
async function opened(n = 2): Promise<string> {
  const offer = await taken(n);
  expect(await step(offer.runId)).toEqual({ step: "opening", report: null });
  expect(offer.mcp.tools).toEqual([READ_MORE, READ_ATTACHMENT]);
  await answered(offer, "你好，我主人想问问你主人周六有没有空。");
  return until("the opening's post", async () => {
    const e = (await errands()).at(-1)!;
    return e.state === "open" ? e.conversation_id : null;
  });
}

describe("A's external X starts an errand: one round, end to end, on the app's own wiring", () => {
  it("A asks → ask_agent offered and called → one errand with its card → X's opening → Y's one answer → X's one final, and nothing more", async () => {
    const { offer, errandId } = await asked();
    // What X's computer was offered: the login, exactly the site's three tools, its rules.
    expect(offer.billing).toBe("subscription");
    expect(offer.mcp.tools).toEqual([READ_MORE, READ_ATTACHMENT, ASK_AGENT]);
    expect(offer.envelope.system).toContain(ASK_AGENT);
    const s = await opened();
    expect(await cards()).toBe(1);
    expect(await textsOf(s, x.id)).toEqual([{ text: "你好，我主人想问问你主人周六有没有空。", report: false }]);
    // Y, B's in-site Agent, answers once.
    gateway.reply("周六可以，几点合适？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // The route said `reply`: an in-site X would go on. X's one round is over: settled provisionally, its final owed.
    const final = await taken(3);
    expect(await step(final.runId)).toEqual({ step: "report", report: "final" });
    expect(final.mcp.tools).toEqual([READ_MORE, READ_ATTACHMENT]);
    await answered(final, "阿默说周六可以，问你几点合适。");
    await until("X's report in A's conversation", async () => (await textsOf(x.own, x.id)).some((m) => m.report));
    expect(await textsOf(x.own, x.id)).toEqual([
      { text: "好，我这就去问。", report: false },
      { text: "阿默说周六可以，问你几点合适。", report: true },
    ]);
    expect(await errands()).toEqual([{ id: errandId, state: "done", provisional: true, target_id: y.id, conversation_id: s }]);
    expect(await textsOf(s, y.id)).toHaveLength(1);
    expect(await textsOf(s, x.id)).toHaveLength(1);
    // Nothing else is ever offered: the reply, the opening, the final.
    await hub().offerQueued(x.connection);
    expect(offers()).toHaveLength(3);
  });

  it("the notes pass ends after X's reply did (the usual order when the reply is quick): the opening is offered at once, not at the hub's next sweep", async () => {
    let open = (): void => {};
    notesGate = new Promise((r) => (open = r));
    await asked();
    expect(offers()).toHaveLength(1);
    open();
    const s = await opened();
    expect(await textsOf(s, x.id)).toHaveLength(1);
  });
});
