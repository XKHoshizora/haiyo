import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { hubControl } from "../../src/agents/external/contracts.ts";
import { CONNECTOR_WS_PATH } from "../../src/agents/external/socket.ts";
import { externalRowsExist, externalWanted } from "../../src/agents/external/wire.ts";
import { buildApp } from "../../src/app.ts";
import { RUN_MCP_PATH } from "../../src/mcp/server.ts";
import { externalWire } from "../../src/messages/principals.ts";
import type { FastifyInstance } from "fastify";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { listen } from "../helpers/ws.ts";

/**
 * External Agents, wiring task X2: THE SWITCH (docs/design/2026-12-08-external-agents-wiring.md §1 "Switch", §2; agents/external/wire.ts).
 *  - Unset and no external row: the app is the app without the feature — no seam on the configuration, no wire, none of its routes, no
 *    `external` in /api/models.
 *  - Unset WITH an external row (the switch turned off after someone connected): wired all the same — the seam, the wire (marks and
 *    company lines stay), the hub and its sweep (queued runs end by their stored outcomes) — and only what is NEW is refused: a
 *    connector socket (1013, "try again later": the client keeps its key), a pairing, an Agent.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });

const EXTERNAL_ROUTES = [CONNECTOR_WS_PATH, RUN_MCP_PATH, "/api/external/pairings", "/api/connector/pair", "/api/external/agents", "/api/agents/:id/external/disconnect"];
const urlsOf = (a: FastifyInstance) => new Set(a.routeList.map((r) => r.url));

const built: FastifyInstance[] = [];
afterEach(async () => {
  for (const a of built.splice(0)) await a.close();
});

/** An external Agent as migration 103's tables hold one (no pairing needed: the rows are what the switch reads). */
async function anExternalAgent(): Promise<{ agentId: string; ownerCookie: string; conversationId: string; ownerId: string }> {
  const owner = await signUp(app, `off${Math.floor(Math.random() * 1e9)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'subscription', 'subscription', 'owner_only')", [made.id, c.rows[0]!.id]);
  return { agentId: made.id, ownerCookie: owner.cookie, conversationId: made.conversationId, ownerId: owner.id };
}

describe("EXTERNAL unset, no external row", () => {
  it("nothing of it exists: no seam, no wire, none of its routes, /api/models says nothing", async () => {
    expect(await externalRowsExist(db)).toBe(false);
    expect(await externalWanted(db, app.deps.config)).toBe(false);
    expect((app.deps.config as { external?: unknown }).external).toBeUndefined();
    expect(externalWire()).toBeNull();
    const urls = urlsOf(app);
    for (const u of EXTERNAL_ROUTES) expect([u, urls.has(u)]).toEqual([u, false]);
    expect([...urls].filter((u) => /external|connector|\/mcp\//.test(u))).toEqual([]);
    const owner = await signUp(app, `offm${Math.floor(Math.random() * 1e9)}`);
    const models = await app.inject({ method: "GET", url: "/api/models", headers: { cookie: owner.cookie } });
    expect(models.statusCode).toBe(200);
    expect("external" in JSON.parse(models.body)).toBe(false);
  });
});

describe("EXTERNAL unset, an external row exists", () => {
  it("wired, and only what is new is refused: a queued run ends by its stored outcome at the start's sweep; the socket is told to try later; no pairing, no Agent", async () => {
    const x = await anExternalAgent();
    expect(await externalRowsExist(db)).toBe(true);
    expect(await externalWanted(db, app.deps.config)).toBe(true);
    // A run queued 13 h ago, never stamped: over its 12 h (design §2.4). The hub's start sweeps before anything is offered.
    const run = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, producer, created_at)
         values ('reply', $1, $2, $3, 'queued', 'own', $3, '{}', 0, 'human', 'external', now() - interval '13 hours') returning id`,
        [x.conversationId, x.agentId, x.ownerId],
      )
    ).rows[0]!.id;

    const second = await buildApp({ config: app.deps.config, db: app.deps.db, blobs: app.deps.blobs }, { agentWorker: false, staleRunSweep: false, heartbeat: false, pushTimer: false, mail: { sender: false }, noteJudgeTimer: false, errandsSweepTimer: false });
    built.push(second);
    await second.ready();
    expect((second.deps.config as { external?: unknown }).external).toBeDefined();
    expect(externalWire()).not.toBeNull();
    expect(hubControl()).not.toBeNull();
    const urls = urlsOf(second);
    for (const u of EXTERNAL_ROUTES) expect([u, urls.has(u)]).toEqual([u, true]);
    // Its stored outcome, not silence: failed `agent_offline`.
    expect((await db.query("select status, error from agent_runs where id = $1", [run])).rows[0]).toEqual({ status: "failed", error: "agent_offline" });

    // New things are refused, each plainly.
    const models = await second.inject({ method: "GET", url: "/api/models", headers: { cookie: x.ownerCookie } });
    expect("external" in JSON.parse(models.body)).toBe(false);
    const pairing = await second.inject({ method: "POST", url: "/api/external/pairings", headers: { cookie: x.ownerCookie }, payload: {} });
    expect(pairing.statusCode).toBeGreaterThanOrEqual(400);
    expect(String(JSON.parse(pairing.body).message ?? "")).not.toBe("");
    const { ws } = await listen(second);
    const code = await new Promise<number>((resolve, reject) => {
      const s = new WebSocket(`${ws}${CONNECTOR_WS_PATH}`, "haiyo-connector.1");
      s.once("close", (c) => resolve(c));
      s.once("error", reject);
    });
    expect(code).toBe(1013);

    await second.close();
    built.length = 0;
    // The wire and the hub's handle are the closing app's own: unset with it.
    expect(externalWire()).toBeNull();
    expect(hubControl()).toBeNull();

    // Its last external Agent deleted and its connection revoked: nothing of it can run any more, but what it SAID is still in its
    // conversations — the owner's `via` (which company processed a reply) and a caller's receipt are read through the wire. So the
    // next start is still wired (review 2026-12-07 #1); new things stay refused by the switch, as above.
    await db.query("update agents set deleted_at = now() where principal_id = $1", [x.agentId]);
    await db.query("update external_connections set revoked_at = now()");
    expect(await externalRowsExist(db)).toBe(true);
    expect(await externalWanted(db, app.deps.config)).toBe(true);
    const third = await buildApp({ config: app.deps.config, db: app.deps.db, blobs: app.deps.blobs }, { agentWorker: false, staleRunSweep: false, heartbeat: false, pushTimer: false, mail: { sender: false }, noteJudgeTimer: false, errandsSweepTimer: false });
    built.push(third);
    await third.ready();
    expect(externalWire()).not.toBeNull();
    await third.close();
    built.length = 0;
  });
});
