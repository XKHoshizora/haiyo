import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import type { Config } from "../../src/config.ts";
import { createAskTool } from "../../src/errands/ask.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S1, fix round 2, F4 (re-review I6, carried K6): the errand judge's small call when the TARGET is an external Agent —
 * with the seam on the configuration, as the wired app has it (wire.ts; re-pointed 2026-12-07 after X2 and E1). The target is in a reduced
 * form, `owner_only` (v1's form until 2026-12-07; kept here because it is a target that cannot be asked): a key judged no is `not_asked`,
 * stored, its judge call debited; a key judged yes is debited BEFORE the target is found unable to reply (`canReply`: an owner_only Agent
 * takes no incoming errand — `unavailable`, not stored; a `full` form goes on as its standing lets it: errands-m2.test.ts); the owner's
 * judge allowance exhausted: `unavailable`, no call sent, nothing debited.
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
// The app as wire.ts builds it once anything external exists: the seam on the configuration (every Agent's standing read with its row).
const seam = () => createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: log as never, db });
const config = (errands: Partial<Config["errands"]> = {}): Config =>
  ({
  ...app.deps.config,
  external: seam(),
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, ...errands },
  }) as Config;

let a: Actor;
let x: { id: string; own: string };
let y: string;
let n = 0;

async function message(conversation: string, sender: string, text: string): Promise<number> {
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [conversation])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', $4::jsonb)", [conversation, seq, sender, JSON.stringify({ text })]);
  return seq;
}
async function turn(text: string, c: Config = config()) {
  const seq = await message(x.own, a.id, text);
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, a.id, seq],
  );
  return createAskTool({ db, judge, config: c, log })({ runId: rows[0]!.id, agentId: x.id, ownerId: a.id, conversationId: x.own });
}
const debited = async (): Promise<number> => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [a.id])).rows[0]!.n;
const count = async (sql: string, params: unknown[]): Promise<number> => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;

beforeEach(async () => {
  judge.calls.splice(0);
  a = await signUp(app, `exet${++n}x${Math.floor(Math.random() * 1e6)}`);
  const made = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  x = { id: made.id as string, own: made.conversationId as string };
  // Y: an Agent of A's named 阿默, EXTERNAL: Claude Code on a subscription in the reduced form `owner_only` (no incoming errand).
  y = (await mustCreateAgent(app, a, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" } })).id as string;
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [y]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [a.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'owner_only')", [y, c.rows[0]!.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("the errand judge's call for an external TARGET (K6, by fixture)", () => {
  test("judged no: not_asked — stored with its key's verdict — and the judge's one call debited", async () => {
    judge.answer(() => ({ intent: intentIs(0.1) }));
    expect(await turn("阿默最近怎么样")).toMatchObject({ state: "not_asked" });
    expect(judge.calls).toHaveLength(1);
    expect(await debited()).toBe(1);
    expect((await db.query<{ outcome: string }>("select outcome from errand_instructions where own_conversation_id = $1", [x.own])).rows).toEqual([{ outcome: "not_asked" }]);
    expect(await count("errands where target_id = $1", [y])).toBe(0);
  });

  test("judged yes: the call is debited BEFORE the target is found unable to reply — unavailable (an owner_only Agent takes no incoming errand: `canReply`, read through the wired seam), nothing stored, no errand", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    // Step 3's `unavailable` (the target's): the judge was called and said yes.
    expect(await turn("让阿默去问问")).toEqual({ state: "unavailable" });
    expect(judge.calls).toHaveLength(1);
    expect(await debited()).toBe(1);
    expect(await count("errand_instructions where own_conversation_id = $1", [x.own])).toBe(0);
    expect(await count("errands where target_id = $1", [y])).toBe(0);
  });

  test("the owner's judge allowance exhausted: unavailable, no call sent, nothing more debited", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const day = (await db.query<{ d: string }>("select (now() at time zone $1)::date::text as d", [app.deps.config.siteTimezone])).rows[0]!.d;
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 300)", [a.id, day]);
    // (The tool hands the model the state alone; the judge's reason is told apart by what follows: no call, no debit.)
    expect(await turn("让阿默去问问", config({ judgePerOwnerDay: 300 }))).toEqual({ state: "unavailable" });
    expect(judge.calls).toHaveLength(0);
    expect(await debited()).toBe(300);
    expect(await count("errands where target_id = $1", [y])).toBe(0);
  });
});
