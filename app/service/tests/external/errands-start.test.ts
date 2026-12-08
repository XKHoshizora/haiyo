import type { FastifyBaseLogger } from "fastify";
import { describe, expect, it } from "vitest";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { type AskDeps, askAgent, createAskTool } from "../../src/errands/ask.ts";
import type { Built } from "../../src/errands/basis.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import type { AskPerson, PersonAsk } from "../../src/errands/to-person.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { befriend, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { pinToPerson, seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

pinToPerson();

/**
 * Slice B, task B2, the ask's side (docs/design/2026-12-08-external-errands-and-agent-talk.md D6): an external Agent starts AGENT errands
 * and takes one round. So its owner's further words to an OPEN thread (which an in-site X turns into an extension — a turn of X's inside
 * the thread) and a PERSON as its target (a card X would follow up by itself) are answered `unavailable`: nothing staged, nothing
 * written, `askPerson` never called. An in-site X beside each case is unchanged. Synthetic rows; a fake `askPerson`.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const { app, db } = useApp({ env: SITE_ENV, judge, agentWorker: false, config: { ...SOCIAL_ON, judge: JUDGE } });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const LIFTED: Built = { steps: true, extensions: true, toPerson: true };
const config = (): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5 },
});

let n = 0;
const tag = () => `${++n}s${Math.floor(Math.random() * 1e6)}`;
const say = (s: string, who: string, text: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, null)).seq);
  });
/** Agent `agentId` of `owner`'s made external: Claude Code on a subscription, `full`. */
async function makeExternal(owner: Actor, agentId: string): Promise<void> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'full')",
    [agentId, c.rows[0]!.id],
  );
}
/** X's asking run in its own conversation on its owner's message at `seq` (running, as the tool finds it). */
async function askingRun(own: string, x: string, owner: string, seq: number): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [own, x, owner, seq],
  );
  return rows[0]!.id;
}

describe("A's further words to an open thread (an extension for an in-site X)", () => {
  /** A's X has an open thread with A's own Y; A says more in X's own conversation: what the ask comes to, and what it staged. */
  async function more(external: boolean) {
    const a = await signUp(app, `esa${tag()}`);
    const e = await seedErrand(app, { a, state: "open", nextSide: "target" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    if (external) await makeExternal(a, e.x);
    const seq = await say(e.own, a.id, "再补充一句：最好是中午。");
    const runId = await askingRun(e.own, e.x, a.id, seq);
    const deps: AskDeps = { db, config: config(), log, built: LIFTED };
    const out = await askAgent(deps, { ownerId: a.id, agentId: e.x, targetId: e.y, ownConversationId: e.own, runId, maxSeq: seq, callSeqs: [seq], strong: true });
    const staged = (await db.query("select 1 from errand_extensions where errand_id = $1", [e.errand.id])).rowCount ?? 0;
    const stored = (await db.query("select 1 from errand_instructions where own_conversation_id = $1 and max_seq = $2", [e.own, seq])).rowCount ?? 0;
    return { state: out.state, staged, stored };
  }

  it("an in-site X: the thread is extended (unchanged)", async () => {
    expect(await more(false)).toEqual({ state: "extended", staged: 1, stored: 1 });
  });

  it("an external X: `unavailable` — no extension staged, nothing stored (a 重试 after the thread settled starts a new errand)", async () => {
    expect(await more(true)).toEqual({ state: "unavailable", staged: 0, stored: 0 });
  });
});

describe("a person as the target", () => {
  /** A's X asked, in its own conversation, to ask A's friend 小周 — a person: what the tool answers and whether `askPerson` was reached. */
  async function toPerson(external: boolean) {
    const k = tag();
    const a = await signUp(app, `esp${k}`);
    const zhou = await signUp(app, `esz${k}`);
    await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
    const made = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
    const x = { id: made.id as string, own: made.conversationId as string };
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await befriend(app, a, zhou);
    if (external) await makeExternal(a, x.id);
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const calls: PersonAsk[] = [];
    const fake: AskPerson = async (_deps, ask) => {
      calls.push(ask);
      return { state: "unavailable" };
    };
    const seq = await say(x.own, a.id, "帮我问问小周这周末要不要一起旅行");
    const runId = await askingRun(x.own, x.id, a.id, seq);
    const got = await createAskTool({ db, judge, config: config(), log, askPerson: fake })({ runId, agentId: x.id, ownerId: a.id, conversationId: x.own });
    return { state: got.state, reached: calls.length, errands: (await db.query("select 1 from errands where initiator_id = $1", [x.id])).rowCount ?? 0 };
  }

  it("an in-site X: the ask reaches the person arm (`askPerson`), as before", async () => {
    expect(await toPerson(false)).toMatchObject({ reached: 1 });
  });

  it("an external X: `unavailable`, and the person arm is never reached — no card, no errand", async () => {
    expect(await toPerson(true)).toEqual({ state: "unavailable", reached: 0, errands: 0 });
  });
});
