import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { setHubControl, type HubControl } from "../../src/agents/external/contracts.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { EXTERNAL_TAKES_ERRANDS } from "../../src/agents/external/profile.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { createAskTool } from "../../src/errands/ask.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";

/**
 * Slice A, task A3 and D1's table (docs/design/2026-12-08-external-errands-and-agent-talk.md): who may errand an external Agent, with the
 * gate `EXTERNAL_TAKES_ERRANDS` as shipped — OPEN since 2026-12-10 (the owner's decision after E-ERR R1–R5); the last cases set it closed
 * through the ask's `externalTakesErrands` to show the gate still holds. A's own in-site Agent may errand A's external Agent on either
 * billing; another owner's Agent only on a key; and an external Agent whose computer is not online at the ask is `unavailable` — no
 * thread is started that could only lapse.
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
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, config: { ...base.config, judge: JUDGE }, judge, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
const log = quiet as unknown as FastifyBaseLogger;

const installed: HubControl[] = [];
afterEach(() => {
  for (const c of installed.splice(0)) setHubControl(null, c);
});
/** The hub as the ask reads it: which external Agents are online now. */
function hubWith(online: (id: string) => boolean): void {
  const c: HubControl = { online, cancel: () => {}, revoke: async () => {}, wake: () => {} };
  setHubControl(c);
  installed.push(c);
}

function configOf(): Config {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  return {
    ...app.deps.config,
    judge: JUDGE,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
}

let n = 0;
const tag = () => `${++n}k${Math.floor(Math.random() * 1e6)}`;

/**
 * An in-site X asked in its owner's own conversation to have 阿默 (`y`, A's Agent made external billed `billing`) ask: what the ask tool
 * answers, under the gate as shipped unless `gate` sets it. X is A's own (`across` false), or another owner's reaching 阿默 by a live row.
 */
async function ask(o: { billing: "subscription" | "key"; across?: boolean; gate?: boolean; online?: boolean }) {
  const k = tag();
  const a = await signUp(app, `eka${k}`);
  const asker = o.across === true ? await signUp(app, `ekp${k}`) : a;
  const made = await mustCreateAgent(app, asker, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  const x = { id: made.id as string, own: made.conversationId as string };
  const y = (await mustCreateAgent(app, a, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" } })).id as string;
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [y]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [a.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, $3, 'full')",
    [y, c.rows[0]!.id, o.billing],
  );
  if (o.across === true) await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y, x.id, asker.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
  hubWith((id) => (id === y ? o.online !== false : false));
  const seq = await db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, asker.id, "text", { text: o.across === true ? `让 @${a.handle}.amo 去问问周末的安排` : "让阿默去问问周末的安排" }, null)).seq);
  });
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, asker.id, seq],
  );
  judge.answer(() => ({ intent: intentIs(0.9) }));
  const out = await createAskTool({ db, judge, config: configOf(), log, ...(o.gate === undefined ? {} : { externalTakesErrands: o.gate }) })({
    runId: rows[0]!.id,
    agentId: x.id,
    ownerId: asker.id,
    conversationId: x.own,
  });
  const errands = (await db.query<{ n: number }>("select count(*)::int as n from errands where target_id = $1", [y])).rows[0]!.n;
  return { out, errands };
}

describe("who may errand an external Agent (D1), the gate as shipped", () => {
  it("another owner's Agent, the external Agent on a key and online: the errand starts", async () => {
    const r = await ask({ billing: "key", across: true });
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });

  it("A's own in-site Agent, the external Agent on a subscription and online: the errand starts (every turn its owner's act)", async () => {
    const r = await ask({ billing: "subscription" });
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });

  it("another owner's Agent, the external Agent on a subscription: unavailable, no errand (unchanged)", async () => {
    const r = await ask({ billing: "subscription", across: true });
    expect(r.out).toEqual({ state: "unavailable" });
    expect(r.errands).toBe(0);
  });
});

describe("offline at the ask (A3)", () => {
  it("its computer not online now: unavailable — the line of an Agent that cannot be asked — and no errand, whoever asks", async () => {
    for (const o of [{ billing: "key", across: true }, { billing: "subscription" }] as const) {
      const r = await ask({ ...o, online: false });
      expect(r.out).toEqual({ state: "unavailable" });
      expect(r.errands).toBe(0);
    }
  });
});

describe("the gate (EXTERNAL_TAKES_ERRANDS)", () => {
  it("as shipped it is open (the owner's decision of 2026-12-10, after E-ERR R1–R5): another owner's Agent, a key, online — the errand starts", async () => {
    expect(EXTERNAL_TAKES_ERRANDS).toBe(true);
    const r = await ask({ billing: "key", across: true });
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });

  it("set closed, no external Agent takes an incoming errand — not another owner's on a key, not its owner's own on a subscription: unavailable, no errand", async () => {
    for (const o of [{ billing: "key", across: true }, { billing: "subscription" }] as const) {
      const r = await ask({ ...o, gate: false });
      expect(r.out).toEqual({ state: "unavailable" });
      expect(r.errands).toBe(0);
    }
  });
});
