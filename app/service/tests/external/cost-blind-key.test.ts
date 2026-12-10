import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { claim, makeKey, type StubPost } from "../../../connector-stub/pair.mjs";
import { standingKind, parseStanding } from "../../src/agents/external/authority.ts";
import { hubControl, setHubControl, type HubControl } from "../../src/agents/external/contracts.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { BOUNDS_KEY_LAUNCH, formOf, FORMS } from "../../src/agents/external/profile.ts";
import { createWaitingSeam, WAITING_COPY } from "../../src/agents/external/waiting.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { createAskTool } from "../../src/errands/ask.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, befriend, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";
import { seedSocial } from "../helpers/social.ts";

/**
 * One connector, several products §6 (docs/design/2026-12-10-connector-several-products.md): A PRODUCT THAT CANNOT BOUND AND REPORT A KEY
 * LAUNCH IS NOT OFFERED TO OTHER PEOPLE ON A KEY — the one rule in profile.ts `formOf`, fed by the per-product fact `BOUNDS_KEY_LAUNCH`.
 * Here a FAKE cost-blind product holding a key — `opencode` (an id §9's check takes; Codex, the stand-in before it, is opened for real
 * since 2026-12-11) with FORMS opened for it as `full` on a key, injected for this file only and its row put back as it was after each test
 * — is paired and made through the real routes, its window having said it holds a key; the
 * rule makes it `owner_only`, and the site's EXISTING owner_only paths keep it to its owner: a visitor's @ in a group and a person's own
 * message wait as 留言 (no run, the owner may not release them), an incoming errand finds it unavailable (its computer online), and a
 * friend chat cannot be made with it. The app is built as app.ts builds it with `EXTERNAL {"enabled": true}`; nothing is launched.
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
const base = hermetic(
  { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }), ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  { social: { enabled: true } },
);
const { app, db } = useApp({ ...base, config: { ...base.config, judge: JUDGE }, judge, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

/** THE FAKE (tests only): OpenCode as a cost-blind product FORMS would open `full` on a key — the fact says it cannot bound a key launch. */
const forms = FORMS as Record<string, Record<string, string> | undefined>;
const facts = BOUNDS_KEY_LAUNCH as Record<string, boolean>;
const formBefore = forms.opencode;
const factBefore = facts.opencode;
function injectCostBlind(): void {
  forms.opencode = { key: "full" };
  facts.opencode = false;
}
afterEach(() => {
  if (formBefore === undefined) delete forms.opencode;
  else forms.opencode = formBefore;
  facts.opencode = factBefore!;
});

const call = async (actor: Actor, method: "GET" | "POST", url: string, body?: unknown) => {
  const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};
const post: StubPost = async (path, body) => {
  const res = await app.inject({ method: "POST", url: path, payload: body as object });
  return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
};

const NAME = "阿默";
let n = 0;
const tag = () => `${++n}x${Math.floor(Math.random() * 1e6)}`;

/**
 * A's cost-blind Agent 阿默 on A's own API key, through the real routes: a code, the stub connector's claim (it found the product), 确认
 * binding that product, the Agent made — then its window authenticates holding a key (`billing_seen` key, as socket.ts writes it).
 */
async function costBlindAgent(): Promise<{ a: Actor; y: string; connectionId: string; form: string }> {
  injectCostBlind();
  const k = tag();
  const a = await signUp(app, `cbk${k}`);
  await db.query("update principals set display_name = '主人乙' where id = $1", [a.id]);
  const made = await call(a, "POST", "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const key = makeKey();
  const c = await claim(post, { code: made.json.code, key, machine: "书房的电脑", os: "windows", products: ["opencode"] });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  const ok = await call(a, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check, product: "opencode" });
  expect(ok.status).toBe(200);
  const agent = await call(a, "POST", "/api/external/agents", { connectionId: ok.json.connectionId, product: "opencode", billing: "key", namePart: "amo", name: NAME });
  expect(agent.status).toBe(201);
  await db.query("update external_agents set billing_seen = 'key' where agent_id = $1", [agent.json.id]);
  return { a, y: agent.json.id as string, connectionId: ok.json.connectionId as string, form: agent.json.external.form as string };
}

const runsOf = async (agentId: string, conversationId: string) =>
  (await db.query("select id from agent_runs where agent_id = $1 and conversation_id = $2", [agentId, conversationId])).rows;
const receiptsOf = async (who: Actor, conversationId: string, seq: number) =>
  ((await call(who, "GET", `/api/conversations/${conversationId}/messages`)).json.messages as Array<{ seq: number; receipts?: unknown }>).find((m) => m.seq === seq)?.receipts;

describe("a cost-blind product holding a key (§6): owner_only by the one rule, kept to its owner by the site's existing paths", () => {
  it("the rule: FORMS says `full` on a key, the product cannot bound a key launch — it is made owner_only, and no key standing runs others' calls though the window holds a key", async () => {
    const { y, form } = await costBlindAgent();
    expect(formOf("opencode", "key")).toBe("owner_only");
    expect(form).toBe("owner_only");
    expect((await db.query("select product, billing, billing_seen, form from external_agents where agent_id = $1", [y])).rows).toEqual([
      { product: "opencode", billing: "key", billing_seen: "key", form: "owner_only" },
    ]);
    const standing = parseStanding((await db.query<{ s: unknown }>(`select ${standingSql("$1::uuid")} as s`, [y])).rows[0]!.s)!;
    expect(standingKind(standing)).toBeNull();
  });

  it("a visitor's @ in a group and a person's own message wait as 留言 — no run, the sender told; the owner may not release them", async () => {
    const { a, y } = await costBlindAgent();
    const k = tag();
    const [mia, ned] = [await signUp(app, `cbm${k}`), await signUp(app, `cbn${k}`)];
    const g = await group(app, a, "外接的群", [mia, ned]);
    expect((await call(a, "POST", `/api/conversations/${g}/members`, { principalId: y })).status).toBe(201);
    const asked = await call(mia, "POST", `/api/conversations/${g}/messages`, { text: `@${NAME} 帮我看看这段`, clientTxn: `cb-mia-${k}`, mentions: [{ id: y, start: 0, length: NAME.length + 1 }] });
    expect(asked.status).toBe(201);
    expect(await runsOf(y, g)).toEqual([]);
    expect(await receiptsOf(mia, g, asked.json.message.seq as number)).toEqual([{ agentId: y, state: "waiting", text: WAITING_COPY.receipt(NAME, "主人乙") }]);

    const dm = await seedSocial(app, { owner: a, agentId: y, visitor: ned });
    const direct = await call(ned, "POST", `/api/conversations/${dm.conversationId}/messages`, { text: "你好，想请你帮个忙", clientTxn: `cb-ned-${k}` });
    expect(direct.status).toBe(201);
    expect(await runsOf(y, dm.conversationId)).toEqual([]);
    expect(await receiptsOf(ned, dm.conversationId, direct.json.message.seq as number)).toEqual([{ agentId: y, state: "waiting", text: WAITING_COPY.receipt(NAME, "主人乙") }]);

    // The owner's 留言 list: 仅主人 — nothing of it may be released (the release route refuses it as for any owner_only Agent).
    const list = await call(a, "GET", `/api/agents/${y}/waiting`);
    expect(list.json).toMatchObject({ form: "owner_only", releasable: false });
    const ids = (list.json.groups as Array<{ calls: Array<{ id: string }> }>).flatMap((x) => x.calls.map((c) => c.id));
    expect(ids.length).toBe(2);
    const release = await call(a, "POST", `/api/agents/${y}/waiting/release`, { calls: ids });
    expect([release.status, release.json.error]).toEqual([409, "owner_only"]);
    expect([...(await runsOf(y, g)), ...(await runsOf(y, dm.conversationId))]).toEqual([]);
  });

  it("an incoming errand finds it unavailable — its owner's own Agent's errand too, its computer online — and no errand is made", async () => {
    const { a, y } = await costBlindAgent();
    const made = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
    const x = { id: made.id as string, own: made.conversationId as string };
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const seq = await db.tx(async (t) => {
      await lockConversation(t, x.own);
      return Number((await insertMessage(t, x.own, a.id, "text", { text: `让${NAME}去问问周末的安排` }, null)).seq);
    });
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [x.own, x.id, a.id, seq],
    );
    // 阿默's computer online at the ask: what makes it unavailable is its form alone. (The app's own hub is put back after.)
    const hubBefore = hubControl();
    const online: HubControl = { online: (id) => id === y, cancel: () => {}, revoke: async () => {}, wake: () => {} };
    setHubControl(online);
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
    const config = {
      ...app.deps.config,
      judge: JUDGE,
      errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, turnsPerSide: 20 },
      social: { ...app.deps.config.social, enabled: true },
      external: seam,
    } as Config;
    let out: unknown;
    try {
      out = await createAskTool({ db, judge, config, log: quiet as unknown as FastifyBaseLogger })({ runId: rows[0]!.id, agentId: x.id, ownerId: a.id, conversationId: x.own });
    } finally {
      setHubControl(hubBefore, online);
    }
    expect(out).toEqual({ state: "unavailable" });
    expect((await db.query<{ n: number }>("select count(*)::int as n from errands where target_id = $1", [y])).rows[0]!.n).toBe(0);
  });

  it("a friend chat cannot be made with it, from either side — 404, no row", async () => {
    const { a, y } = await costBlindAgent();
    const b = await signUp(app, `cbf${tag()}`);
    await befriend(app, a, b);
    const z = (await mustCreateAgent(app, b, { handle: "tuan", name: "团子", model: { source: "site", id: "fast" } })).id as string;
    expect((await api(app, b, "POST", "/api/agent-friends", { agentId: z, with: y })).status).toBe(404);
    expect((await api(app, a, "POST", "/api/agent-friends", { agentId: y, with: z })).status).toBe(404);
    expect((await db.query("select 1 from agent_friendships where lo_id = least($1::uuid, $2::uuid) and hi_id = greatest($1::uuid, $2::uuid)", [y, z])).rowCount).toBe(0);
  });
});
