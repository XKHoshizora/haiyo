import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyBaseLogger } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { claim, makeKey } from "../../../connector-stub/pair.mjs";
import { setHubControl } from "../../src/agents/external/contracts.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { registerPairingRoutes } from "../../src/agents/external/pairing.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { createAskTool } from "../../src/errands/ask.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { AppError, registerErrorHandling } from "../../src/errors.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { clientIp } from "../../src/limits.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";

/**
 * The live run of 2026-12-09 (scripts/dev/live/ext-errands.mjs, the gate lifted on a build of its own): the connector paired and said
 * `ready`, THEN the owner made the external Agent on that connection (POST /api/external/agents), then an in-site Agent of the same owner
 * was asked to ask it — and the answer was `unavailable`. The hub's `online(agentId)` knew a socket's Agents only as its `ready` listed
 * them, so an Agent made on a live connection was offline until the connector connected again. Here in that ORDER, with the real hub the
 * ask reads (`hubControl`) and the real create route: an Agent made on a live connection is online at once, and the errand starts.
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

const hubs: ExternalHub[] = [];
afterEach(() => {
  for (const h of hubs.splice(0)) {
    h.stop();
    setHubControl(null, h);
  }
});
/** The hub of the process, as wire.ts binds it: the one the ask reads and the one the create route is given. */
function realHub(): ExternalHub {
  const config = configOf();
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, afterCommit: () => {} };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
  const hub = new ExternalHub({ db, config, port, log: quiet });
  setHubControl(hub);
  hubs.push(hub);
  return hub;
}

/** The pairing routes on a server of their own (switch on) sharing the app's deps, given `hub` — as app.ts registers them. */
async function serve(hub: ExternalHub) {
  const server = Fastify({ logger: false });
  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(server);
  await server.register(rateLimit, { global: false, keyGenerator: clientIp, errorResponseBuilder: () => new AppError(429, "rate_limited") });
  server.decorate("deps", { ...app.deps, config: { ...app.deps.config, externalSwitch: { enabled: true, download: false } } });
  server.decorate("auth", app.auth);
  server.decorate("agentPort", app.agentPort);
  server.decorate("realtime", app.realtime);
  registerPairingRoutes(server, { hub });
  await server.ready();
  return async (actor: Actor | null, url: string, body: unknown) => {
    const res = await server.inject({ method: "POST", url, headers: actor ? { cookie: actor.cookie } : {}, payload: body as object });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };
}

/** The connector's socket, authenticated (its fence raised as socket.ts raises it), attached and told `ready`. */
async function connect(hub: ExternalHub, connectionId: string): Promise<Session> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [connectionId],
  );
  const s: Session = { connectionId, ownerId: rows[0]!.owner_id, generation: Number(rows[0]!.generation), socketSeq: Number(rows[0]!.seq), send: () => {}, close: () => {} };
  hub.attach(s);
  await hub.ready(s);
  return s;
}

let n = 0;
const tag = () => `${++n}g${Math.floor(Math.random() * 1e6)}`;

/** The runner's order: pair → confirm → `ready` → the Agent made on that connection → A's in-site Agent asked to ask it. */
async function runnerOrder(billing: "subscription" | "key", pausedMeanwhile = false) {
  const hub = realHub();
  const post = await serve(hub);
  const a = await signUp(app, `ega${tag()}`);
  const made = await post(a, "/api/external/pairings", {});
  expect(made.status).toBe(201);
  const c = await claim((path: string, body: unknown) => post(null, path, body), { code: made.json.code, key: makeKey(), machine: "egt-machine", os: "windows", products: ["claude_code"] });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  const ok = await post(a, `/api/external/pairings/${made.json.code}/confirm`, { check: c.check });
  expect(ok.status).toBe(200);
  const connectionId = ok.json.connectionId as string;
  await connect(hub, connectionId);

  const y = await post(a, "/api/external/agents", { connectionId, product: "claude_code", billing, namePart: "amo", name: "阿默" });
  expect(y.status).toBe(201);
  if (pausedMeanwhile) {
    // Paused, its computer connecting again meanwhile (a restart), then resumed.
    await db.query("update agents set paused = true where principal_id = $1", [y.json.id]);
    await connect(hub, connectionId);
    await db.query("update agents set paused = false where principal_id = $1", [y.json.id]);
  }
  const x = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
  await db.query("update principals set name_changed_at = now() - interval '30 days' where id = any($1::uuid[])", [[x.id, y.json.id]]);
  const seq = await db.tx(async (t) => {
    await lockConversation(t, x.conversationId);
    return Number((await insertMessage(t, x.conversationId, a.id, "text", { text: "让阿默去问问周末的安排" }, null)).seq);
  });
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.conversationId, x.id, a.id, seq],
  );
  judge.answer(() => ({ intent: intentIs(0.9) }));
  const out = await createAskTool({ db, judge, config: configOf(), log, externalTakesErrands: true })({ runId: rows[0]!.id, agentId: x.id, ownerId: a.id, conversationId: x.conversationId });
  const errands = (await db.query<{ n: number }>("select count(*)::int as n from errands where target_id = $1", [y.json.id])).rows[0]!.n;
  return { out, errands, online: hub.online(y.json.id) };
}

describe("an external Agent made on a connection already online (the live run's order), the gate lifted", () => {
  for (const billing of ["subscription", "key"] as const) {
    it(`on ${billing}: online at once — A's own in-site Agent asked to ask it starts the errand, no reconnect needed`, async () => {
      const r = await runnerOrder(billing);
      expect(r.online).toBe(true);
      expect(r.out).toMatchObject({ state: "started" });
      expect(r.errands).toBe(1);
    });
  }

  it("paused, its computer connecting again meanwhile, then resumed: asked as before — it was `unavailable` until the computer connected once more", async () => {
    const r = await runnerOrder("subscription", true);
    expect(r.online).toBe(true);
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });
});
