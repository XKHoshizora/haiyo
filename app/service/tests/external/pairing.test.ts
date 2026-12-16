import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { describe, expect, it } from "vitest";
import { claim, makeKey, pairingCheck as stubCheck, status, type StubPairKey, type StubPost } from "../../../connector-stub/pair.mjs";
import { CONNECTOR_PAIR_PATH, CONNECTOR_STATUS_PATH, PAIRING_CODE, pairingCheck, type HubControl } from "../../src/agents/external/contracts.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { detachForDelete, registerPairingRoutes } from "../../src/agents/external/pairing.ts";
import { FORMS } from "../../src/agents/external/profile.ts";
import { lockAgent } from "../../src/agents/store.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import { registerAgentRoutes } from "../../src/agents/routes.ts";
import { redactUrl } from "../../src/app.ts";
import type { Config } from "../../src/config.ts";
import { AppError, registerErrorHandling } from "../../src/errors.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { clientIp, perPrincipalLimit } from "../../src/limits.ts";
import { hermetic } from "../errands-b-config.ts";
import { cookieHeaderFrom, signIn, signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * External Agents, the wiring pass, task P1 (docs/design/2026-12-08-external-agents-wiring.md §1 "Test turn", "断开 / re-pair / delete /
 * second machine", "Switch"; §2 "Pairing"): agents/external/pairing.ts on real rows — the owner's code, the connector's claim (as the stub
 * connector makes it, app/connector-stub/pair.mjs), the six digits, the owner's 确认 in one statement; the external Agent made on the
 * connection; the test turn; 断开, pairing again and deleting. The routes are not in app.ts (task X2 registers them): each test serves
 * them on a Fastify of its own that shares the test app's database, sessions and port, with a fake hub that records what it is asked.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

interface FakeHub extends HubControl {
  revokes: Array<{ connectionId: string; agentId: string | null; runsThen: string[]; offers: readonly string[] | null }>;
  /** Run when the hub is told, after the binding committed (what happens meanwhile elsewhere). */
  onRevoke: (() => Promise<void>) | null;
}
/** A hub that records each `revoke`, with the statuses of the Agent's runs at that moment (they must not be ended before it is told). */
function fakeHub(): FakeHub {
  const revokes: FakeHub["revokes"] = [];
  const hub: FakeHub = {
    revokes,
    onRevoke: null,
    online: () => false,
    cancel: () => {},
    wake: () => {},
    revoke: async (connectionId, o) => {
      const { rows } = await db.query<{ status: string }>(
        "select r.status from agent_runs r where r.producer = 'external' and ($1::uuid is null or r.agent_id = $1) order by r.created_at",
        [o?.agentId ?? null],
      );
      revokes.push({ connectionId, agentId: o?.agentId ?? null, runsThen: rows.map((r) => r.status), offers: o?.offers ?? null });
      await hub.onRevoke?.();
    },
  };
  return hub;
}
/** Run `runId` as a product accepted it on offer `offerId` (what hub.ts `accept` writes). */
const accepted = (runId: string, offerId: string) =>
  db.query(
    `update agent_runs set status = 'running', offer_id = $2, attempt = attempt + 1, offers = offers + 1, offered_at = now(), started_at = now(), accepted_at = now(),
            lease_until = now() + interval '45 seconds', deadline_at = now() + interval '300 seconds', outcome_at_deadline = 'agent_no_answer'
      where id = $1`,
    [runId, offerId],
  );

interface Served {
  server: FastifyInstance;
  hub: FakeHub;
  /** Every line the server logged. */
  log: string[];
  /** The stub connector's transport. */
  post: StubPost;
  call(actor: { cookie: string } | null, method: "GET" | "POST" | "DELETE", url: string, body?: unknown): Promise<{ status: number; json: any }>;
}
/** The pairing routes on a server of their own (switch on unless said), sharing the app's deps, sessions and port; `agents`: with the Agent routes (delete). */
async function serve(o: { enabled?: boolean; agents?: boolean; runsPerMinute?: number; rateLimitScale?: number } = {}): Promise<Served> {
  const log: string[] = [];
  const server = Fastify({ logger: { level: "info", stream: { write: (l: string) => void log.push(l) } }, disableRequestLogging: true });
  server.setValidatorCompiler(validatorCompiler);
  server.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(server);
  await server.register(rateLimit, { global: false, keyGenerator: clientIp, errorResponseBuilder: () => new AppError(429, "rate_limited") });
  server.decorate("deps", {
    ...app.deps,
    config: {
      ...app.deps.config,
      externalSwitch: { enabled: o.enabled ?? true, download: false },
      ...(o.runsPerMinute === undefined ? {} : { agentRunsPerMinute: o.runsPerMinute }),
      ...(o.rateLimitScale === undefined ? {} : { rateLimitScale: o.rateLimitScale }),
    },
  });
  server.decorate("auth", app.auth);
  server.decorate("agentPort", app.agentPort);
  server.decorate("realtime", app.realtime);
  if (o.agents) registerAgentRoutes(server, { draftRuns: new Set(), readLimit: perPrincipalLimit(server, 60) });
  const hub = fakeHub();
  registerPairingRoutes(server, { hub });
  await server.ready();
  const call: Served["call"] = async (actor, method, url, body) => {
    const res = await server.inject({ method, url, headers: actor ? { cookie: actor.cookie } : {}, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };
  return { server, hub, log, call, post: (path, body) => call(null, "POST", path, body) };
}

let n = 0;
const person = (): Promise<Actor> => signUp(app, `expr${++n}x${Math.floor(Math.random() * 1e6)}`);
/** The same person signed in again: another session. */
async function again(a: Actor): Promise<Actor> {
  const res = await signIn(app, a.email, a.password);
  return { ...a, cookie: cookieHeaderFrom(res.headers["set-cookie"]) };
}
const MACHINE = "MACHINE-NAME-书房的电脑";

/** Code → claimed (by `key`) on `s`. */
async function claimed(s: Served, owner: Actor, o: { agentId?: string; key?: StubPairKey } = {}): Promise<{ code: string; key: StubPairKey; check: string }> {
  const made = await s.call(owner, "POST", "/api/external/pairings", o.agentId ? { agentId: o.agentId } : {});
  expect(made.status).toBe(201);
  const key = o.key ?? makeKey();
  const c = await claim(s.post, { code: made.json.code, key, machine: MACHINE, os: "windows", products: ["claude_code"] });
  if (!c.ok) throw new Error(`claim refused ${c.status}`);
  return { code: made.json.code, key, check: c.check };
}
/** A confirmed connection of `owner`'s. */
async function connection(s: Served, owner: Actor, o: { agentId?: string } = {}): Promise<{ connectionId: string; key: StubPairKey; code: string }> {
  const { code, key, check } = await claimed(s, owner, o);
  const ok = await s.call(owner, "POST", `/api/external/pairings/${code}/confirm`, { check });
  expect(ok.status).toBe(200);
  return { connectionId: ok.json.connectionId, key, code };
}
const agentBody = (connectionId: string, over: Record<string, unknown> = {}) => ({
  connectionId,
  product: "claude_code",
  billing: "subscription",
  namePart: `cc${++n}`,
  name: "书房的克劳德",
  ...over,
});
/** An external Agent of `owner`'s on a new connection. */
async function externalAgent(s: Served, owner: Actor): Promise<{ agentId: string; conversationId: string; connectionId: string; key: StubPairKey }> {
  const c = await connection(s, owner);
  const made = await s.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId));
  expect(made.status).toBe(201);
  return { agentId: made.json.id, conversationId: made.json.conversationId, connectionId: c.connectionId, key: c.key };
}

describe("pairing", () => {
  it("the owner's code (8 characters, 10 minutes, this session), the connector's claim, the same six digits on both screens, the owner's 确认: a connection, which the connector learns by its signed question", async () => {
    const s = await serve();
    const owner = await person();
    const made = await s.call(owner, "POST", "/api/external/pairings", {});
    expect(made.status).toBe(201);
    expect(made.json.code).toMatch(PAIRING_CODE);
    const row = (
      await db.query<{ session_id: string | null; owner_id: string; life: number; expires_at: Date }>(
        "select session_id, owner_id, extract(epoch from expires_at - created_at)::int as life, expires_at from external_pairings where code = $1",
        [made.json.code],
      )
    ).rows[0]!;
    expect(row.life).toBe(600);
    expect(made.json.expiresAt).toBe(row.expires_at.toISOString());
    expect(row.owner_id).toBe(owner.id);
    expect(row.session_id).not.toBeNull();

    expect((await s.call(owner, "GET", `/api/external/pairings/${made.json.code}`)).json).toEqual({ state: "open", claim: null, connectionId: null });

    const key = makeKey();
    const c = await claim(s.post, { code: made.json.code, key, machine: MACHINE, os: "macos", products: ["claude_code", "codex"] });
    expect(c).toEqual({ ok: true, check: stubCheck(made.json.code, key.publicKey), agrees: true });
    if (!c.ok) return;
    expect(c.check).toBe(pairingCheck(made.json.code, key.publicKey));
    expect(await status(s.post, made.json.code, key)).toEqual({ ok: true, state: "waiting" });

    const look = await s.call(owner, "GET", `/api/external/pairings/${made.json.code}`);
    expect(look.json).toEqual({ state: "claimed", claim: { machine: MACHINE, os: "macos", products: ["claude_code", "codex"], check: c.check }, connectionId: null });

    const ok = await s.call(owner, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check });
    expect(ok.status).toBe(200);
    expect(ok.json.state).toBe("confirmed");
    const conn = (await db.query<{ owner_id: string; kind: string; machine: string; public_key: string; generation: string; revoked_at: Date | null }>(
      "select owner_id, kind, machine, public_key, generation::text as generation, revoked_at from external_connections where id = $1",
      [ok.json.connectionId],
    )).rows[0]!;
    expect(conn).toEqual({ owner_id: owner.id, kind: "connector", machine: MACHINE, public_key: key.publicKey, generation: "1", revoked_at: null });
    // (Connector-several-products §2) With the product the connection is bound to: the card named none, so the one product there was.
    expect(await status(s.post, made.json.code, key)).toEqual({ ok: true, state: "confirmed", connectionId: ok.json.connectionId, generation: 1, product: "claude_code" });
    expect((await s.call(owner, "GET", `/api/external/pairings/${made.json.code}`)).json.connectionId).toBe(ok.json.connectionId);
  });

  it("refused ALIKE on the owner's side: another session, another owner, expired, reused, a second claim, a claim changed between look and 确认, a wrong check (which voids the code)", async () => {
    const s = await serve();
    const owner = await person();
    const answers: Array<{ status: number; json: any }> = [];
    const confirm = async (who: Actor, code: string, check: string) => {
      const r = await s.call(who, "POST", `/api/external/pairings/${code}/confirm`, { check });
      answers.push(r);
      return r;
    };

    // Another session of the same owner: neither the look nor the confirm; the owner's own session still can.
    const a = await claimed(s, owner);
    const other = await again(owner);
    expect((await s.call(other, "GET", `/api/external/pairings/${a.code}`)).status).toBe(404);
    await confirm(other, a.code, a.check);
    // Another owner.
    await confirm(await person(), a.code, a.check);
    expect((await confirm(owner, a.code, a.check)).status).toBe(200);
    // Reused: confirmed once.
    await confirm(owner, a.code, a.check);

    // Expired.
    const b = await claimed(s, owner);
    await db.query("update external_pairings set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where code = $1", [b.code]);
    await confirm(owner, b.code, b.check);

    // A second claim (another key): void for both sides.
    const c = await claimed(s, owner);
    const second = await claim(s.post, { code: c.code, key: makeKey(), machine: "其他电脑", os: "linux", products: [] });
    expect(second.ok).toBe(false);
    await confirm(owner, c.code, c.check);
    expect(await status(s.post, c.code, c.key)).toEqual({ ok: true, state: "void" });

    // A claim changed between the owner's look and the 确认: the look shows one claim; a second claim comes; the 确认 of what was seen is refused.
    const d = await claimed(s, owner);
    const seen = (await s.call(owner, "GET", `/api/external/pairings/${d.code}`)).json;
    expect(seen.claim.check).toBe(d.check);
    await claim(s.post, { code: d.code, key: makeKey(), machine: MACHINE, os: "windows", products: ["claude_code"] });
    expect((await s.call(owner, "GET", `/api/external/pairings/${d.code}`)).json).toEqual({ state: "void", claim: null, connectionId: null });
    await confirm(owner, d.code, seen.claim.check);

    // A wrong check: refused, and the code is void (the right one is refused after it).
    const e = await claimed(s, owner);
    const wrong = e.check === "000000" ? "000001" : "000000";
    await confirm(owner, e.code, wrong);
    await confirm(owner, e.code, e.check);
    expect(await status(s.post, e.code, e.key)).toEqual({ ok: true, state: "void" });

    // An unknown code.
    await confirm(owner, "ABCDEFGH", "123456");

    const refused = answers.filter((r) => r.status !== 200);
    expect(refused).toHaveLength(answers.length - 1);
    expect(refused.length).toBe(9);
    for (const r of refused) expect(r).toEqual(refused[0]);
    expect(refused[0]!.status).toBe(404);
    // A plain sentence with the next step, never a bare code.
    expect(typeof refused[0]!.json.message).toBe("string");
    expect(refused[0]!.json.message).toMatch(/配对码/);
    expect(await db.query("select 1 from external_connections where owner_id = $1", [owner.id]).then((r) => r.rowCount)).toBe(1);
  });

  it("the connector's side: the first claim is final (the same claim again is answered the same), a second claim voids the code; unknown, expired, used, void: one 404", async () => {
    const s = await serve();
    const owner = await person();
    const replies: Array<{ status: number; json: any }> = [];
    const raw = async (body: Record<string, unknown>) => {
      const r = await s.post(CONNECTOR_PAIR_PATH, body);
      if (r.status !== 200) replies.push(r);
      return r;
    };
    const made = (await s.call(owner, "POST", "/api/external/pairings", {})).json;
    const key = makeKey();
    const body = { code: made.code, publicKey: key.publicKey, machine: MACHINE, os: "windows", products: ["claude_code"] };
    const first = await raw(body);
    expect(first).toEqual({ status: 200, json: { check: pairingCheck(made.code, key.publicKey) } });
    // The same connector asking again (a retry): the same answer; the claim did not change.
    expect(await raw(body)).toEqual(first);
    // Another machine name with the same key is another claim: void.
    await raw({ ...body, machine: "别的名字" });
    expect(await status(s.post, made.code, key)).toEqual({ ok: true, state: "void" });
    await raw(body);

    await raw({ ...body, code: "ABCDEFGH" });
    const old = (await s.call(owner, "POST", "/api/external/pairings", {})).json;
    await db.query("update external_pairings set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where code = $1", [old.code]);
    await raw({ ...body, code: old.code });
    const used = await connection(s, owner);
    await raw({ ...body, code: used.code });

    expect(replies.length).toBe(5);
    for (const r of replies) expect(r).toEqual({ status: 404, json: { error: "not_found" } });
    // A body that is not a claim is the router's 400, before any of it is read.
    expect((await s.post(CONNECTOR_PAIR_PATH, { code: made.code })).status).toBe(400);
  });

  it("status is answered only to the claimed key: another key's signature, a bad one, an unclaimed or unknown code — the same 404", async () => {
    const s = await serve();
    const owner = await person();
    const { code, key } = await claimed(s, owner);
    expect(await status(s.post, code, key)).toEqual({ ok: true, state: "waiting" });
    expect(await status(s.post, code, makeKey())).toEqual({ ok: false, status: 404 });
    const bad = await s.post(CONNECTOR_STATUS_PATH, { code, nonce: "n".repeat(24), sig: Buffer.alloc(64).toString("base64") });
    expect(bad).toEqual({ status: 404, json: { error: "not_found" } });
    // (EXT-3) The code travels in the body of a constant path: the code's own path is no route (the 404 of a path that does not exist).
    expect(CONNECTOR_STATUS_PATH).toBe("/api/connector/pair/status");
    expect((await s.post(`/api/connector/pair/${code}/status`, { nonce: "n".repeat(24), sig: Buffer.alloc(64).toString("base64") })).status).toBe(404);
    expect((await s.post(CONNECTOR_STATUS_PATH, { code: "not a code", nonce: "n".repeat(24), sig: Buffer.alloc(64).toString("base64") })).status).toBe(404);
    const open = (await s.call(owner, "POST", "/api/external/pairings", {})).json.code;
    expect(await status(s.post, open, key)).toEqual({ ok: false, status: 404 });
    expect(await status(s.post, "ABCDEFGH", key)).toEqual({ ok: false, status: 404 });
    await db.query("update external_pairings set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where code = $1", [code]);
    expect(await status(s.post, code, key)).toEqual({ ok: true, state: "expired" });
  });

  it("while the switch is off: no new pairing, no claim and no new external Agent — each a plain sentence", async () => {
    const on = await serve();
    const owner = await person();
    const c = await connection(on, owner);
    const pending = (await on.call(owner, "POST", "/api/external/pairings", {})).json.code;
    const off = await serve({ enabled: false });
    const made = await off.call(owner, "POST", "/api/external/pairings", {});
    expect(made.status).toBe(409);
    expect(made.json.error).toBe("external_off");
    expect(made.json.message).toMatch(/\S/);
    const agent = await off.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId));
    expect(agent).toEqual(made);
    expect((await claim(off.post, { code: pending, key: makeKey(), machine: MACHINE, os: "windows", products: [] })).ok).toBe(false);
    expect(await db.query("select 1 from external_agents xa join external_connections xc on xc.id = xa.connection_id where xc.owner_id = $1", [owner.id]).then((r) => r.rowCount)).toBe(0);
  });
});

describe("an external Agent", () => {
  it("made on the caller's confirmed connection through createAgent: producer external, no model, the form FORMS gives (full), web search, proactive and whisper off", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, conversationId, connectionId } = await externalAgent(s, owner);
    const row = (await db.query(
      `select a.producer, a.model_source, a.web_search, a.proactive, a.whisper_elsewhere, xa.connection_id, xa.product, xa.family, xa.route, xa.billing, xa.billing_seen, xa.form, xa.context_choice,
              ac.conversation_id
         from agents a join external_agents xa on xa.agent_id = a.principal_id join agent_conversations ac on ac.agent_id = a.principal_id
        where a.principal_id = $1`,
      [agentId],
    )).rows[0];
    expect(row).toEqual({
      producer: "external",
      model_source: null,
      web_search: false,
      proactive: false,
      whisper_elsewhere: false,
      connection_id: connectionId,
      product: "claude_code",
      family: "local",
      route: "cli",
      billing: "subscription",
      billing_seen: "unknown",
      form: "full",
      context_choice: null,
      conversation_id: conversationId,
    });
    // The handle check is createAgent's.
    const taken = await s.call(owner, "POST", "/api/external/agents", agentBody(connectionId, { namePart: (await db.query<{ handle: string }>("select handle from principals where id = $1", [agentId])).rows[0]!.handle }));
    expect(taken.status).toBe(409);
    expect(taken.json.error).toBe("handle_taken");
  });

  it("refused: another owner's connection, a revoked one, a product FORMS does not list — and nothing is made", async () => {
    const s = await serve();
    const owner = await person();
    const stranger = await person();
    const theirs = await connection(s, stranger);
    expect((await s.call(owner, "POST", "/api/external/agents", agentBody(theirs.connectionId))).status).toBe(404);
    const mine = await connection(s, owner);
    // (Connector-several-products §9) Creation takes every product of §9 — FORMS alone says what is offered: a product it lists nothing
    // for is the route's 409 `not_offered`, with a plain sentence (no separate list of v1's products is left to say 400).
    // (Hermes: no usable launch yet — connector-several-products Order 4; Codex, the example before, is opened since 2026-12-11.)
    const closed = await s.call(owner, "POST", "/api/external/agents", agentBody(mine.connectionId, { product: "hermes" }));
    expect([closed.status, closed.json.error]).toEqual([409, "not_offered"]);
    expect(closed.json.message).toMatch(/Hermes Agent/);
    await db.query("update external_connections set revoked_at = now() where id = $1", [mine.connectionId]);
    expect((await s.call(owner, "POST", "/api/external/agents", agentBody(mine.connectionId))).status).toBe(404);
    expect(await db.query("select 1 from agents a join principals p on p.id = a.principal_id where p.owner_id = $1", [owner.id]).then((r) => r.rowCount)).toBe(0);
  });

  it("once the controller offers the key (FORMS), an Agent made on a key reads what its window said at its last authentication; on a subscription, unknown", async () => {
    const forms = FORMS.claude_code as Record<string, string>;
    forms.key = "full";
    try {
      const s = await serve();
      const seenOf = async (id: string) => (await db.query<{ s: string }>("select billing_seen as s from external_agents where agent_id = $1", [id])).rows[0]!.s;
      for (const [capabilities, billing, want] of [
        [{ key: true }, "key", "key"],
        [{ key: false }, "key", "subscription"],
        [{}, "key", "subscription"],
        [{ key: true }, "subscription", "unknown"],
      ] as const) {
        // An owner each (one Agent: no tier limit meets it).
        const owner = await person();
        const c = await connection(s, owner);
        await db.query("update external_connections set capabilities = $2::jsonb where id = $1", [c.connectionId, JSON.stringify(capabilities)]);
        const made = await s.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId, { billing }));
        expect(made.status).toBe(201);
        expect(await seenOf(made.json.id)).toBe(want);
      }
    } finally {
      delete forms.key;
    }
  });
});

const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held", afterCommit: () => {} };
/** The real hub over a port with the external seam (as tests/external/hub.test.ts builds it). */
function realHub(): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, errands: { ...app.deps.config.errands, enabled: true }, social: { ...app.deps.config.social, enabled: true }, external: seam } as Config & {
    external: typeof seam;
  };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
  return new ExternalHub({ db: app.deps.db, config, port, log: quiet });
}
interface Fake extends Session {
  frames: Array<Record<string, any>>;
}
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = {
    connectionId: c,
    ownerId: rows[0]!.owner_id,
    generation: Number(rows[0]!.generation),
    socketSeq: Number(rows[0]!.seq),
    frames: [],
    send: (f) => void s.frames.push(f),
    close: () => {},
  };
  return s;
}
const ANSWER = "TEST-ANSWER 我在，能回复";

describe("the test turn", () => {
  it("queued as the owner's act `owner_test` (seq 0) in the Agent's own conversation, answering no call; status only, `waiting`; refused while a run is active there", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, conversationId } = await externalAgent(s, owner);
    const t = await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {});
    expect(t.status).toBe(201);
    const run = (await db.query("select status, conversation_id, lane, caller_id, call_seqs::text[] as call_seqs, covers_seq::text as covers, producer from agent_runs where id = $1", [t.json.runId])).rows[0];
    expect(run).toEqual({ status: "queued", conversation_id: conversationId, lane: "own", caller_id: owner.id, call_seqs: [], covers: "0", producer: "external" });
    const asks = (await db.query("select seq::text as seq, kind, authorised_by, via from external_run_asks where run_id = $1", [t.json.runId])).rows;
    expect(asks).toEqual([{ seq: "0", kind: "owner_test", authorised_by: owner.id, via: "human" }]);
    expect((await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${t.json.runId}`)).json).toEqual({ state: "waiting", code: null });
    const busy = await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {});
    expect(busy.status).toBe(409);
    expect(busy.json.error).toBe("busy_run");
    // Somebody else: the 404 of an id that does not exist.
    const stranger = await person();
    expect((await s.call(stranger, "GET", `/api/external/agents/${agentId}/test/${t.json.runId}`)).status).toBe(404);
    expect((await s.call(stranger, "POST", `/api/external/agents/${agentId}/test`, {})).status).toBe(404);
  });

  it("takes the owner's own-lane reply limit as any reply of theirs does (review #12): over it, 429 with what to do, and nothing queued", async () => {
    const s = await serve({ runsPerMinute: 1 });
    const owner = await person();
    const { agentId } = await externalAgent(s, owner);
    const first = await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {});
    expect(first.status).toBe(201);
    // Ended (so the Agent is not busy), it still counts in the owner's minute.
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [first.json.runId]);
    const second = await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {});
    expect([second.status, second.json.error]).toEqual([429, "rate_limited"]);
    expect(second.json.message).toMatch(/一分钟再试/);
    expect(await db.query("select 1 from agent_runs where agent_id = $1", [agentId]).then((r) => r.rowCount)).toBe(1);
  });

  it("the table takes a test turn's row only at seq 0, in the Agent's own conversation, the owner's", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const row = (k: string, seq: number) =>
      db.query(
        `insert into external_run_asks (run_id, conversation_id, seq, kind, authorised_by, caller_id, lane, via)
         select r.id, r.conversation_id, $2, $3, case when $3 = 'key' then null else r.owner_id end, r.caller_id, r.lane, 'human' from agent_runs r where r.id = $1`,
        [runId, seq, k],
      );
    await expect(row("owner_test", 1)).rejects.toThrow(/test turn/);
    // Seq 0 is the test turn's alone.
    await expect(row("key", 0)).rejects.toThrow(/seq_check/);
  });

  it("its state as the card reads it: `waiting` while queued or running, `answered` once done, else `failed` with the run's code — never the answer", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const read = async (status: string, error: string | null) => {
      await db.query("update agent_runs set status = $2, error = $3, started_at = coalesce(started_at, now()), finished_at = case when $2 in ('queued', 'running') then null else now() end where id = $1", [runId, status, error]);
      return (await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${runId}`)).json;
    };
    expect(await read("running", null)).toEqual({ state: "waiting", code: null });
    expect(await read("failed", "agent_lost")).toEqual({ state: "failed", code: "agent_lost" });
    expect(await read("cancelled", null)).toEqual({ state: "failed", code: "cancelled" });
    expect(await read("done", null)).toEqual({ state: "answered", code: null });
    // A run that is no test turn is not read here.
    const other = (await db.query<{ id: string }>("select id from agent_runs where id <> $1 limit 1", [runId])).rows[0];
    if (other) expect((await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${other.id}`)).status).toBe(404);
  });

  // (X2: the planner gives the test turn its own informing turn, port-impl.ts `TEST_TURN`, asked as an errand's instruction is.)
  it("offered like an owner's run by the hub and accepted: still `waiting`; a failure is `failed` with its code", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const hub = realHub();
    const sock = await socketOf(connectionId);
    hub.attach(sock);
    await hub.ready(sock);
    const offer = sock.frames.find((f) => f.type === "run.offer");
    expect([offer?.runId, (await db.query("select status, error from agent_runs where id = $1", [runId])).rows[0]]).toEqual([runId, { status: "queued", error: null }]);
    await hub.accept(sock, { offerId: offer!.offerId });
    expect(sock.frames.some((f) => f.type === "run.accepted")).toBe(true);
    expect((await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${runId}`)).json).toEqual({ state: "waiting", code: null });
    await hub.failed(sock, { offerId: offer!.offerId });
    expect((await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${runId}`)).json).toEqual({ state: "failed", code: "agent_error" });
    hub.stop();
  });

  // (X2: port-impl.ts `postExternal` ends a test turn `done` and posts nothing.)
  it("answered: NOTHING is posted in the Agent's conversation, and the card reads `answered` (status only, never the answer)", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId, conversationId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const hub = realHub();
    const sock = await socketOf(connectionId);
    hub.attach(sock);
    await hub.ready(sock);
    const offer = sock.frames.find((f) => f.type === "run.offer")!;
    await hub.accept(sock, { offerId: offer.offerId });
    await hub.result(sock, { offerId: offer.offerId }, ANSWER);
    hub.stop();
    expect(await db.query("select 1 from messages where conversation_id = $1", [conversationId]).then((r) => r.rowCount)).toBe(0);
    const state = await s.call(owner, "GET", `/api/external/agents/${agentId}/test/${runId}`);
    expect(state.json).toEqual({ state: "answered", code: null });
    expect(JSON.stringify(state.json)).not.toContain("TEST-ANSWER");
  });
});

describe("断开, pairing again, deleting", () => {
  it("断开 an Agent its connection serves alone: the connection revoked (generation raised), its tokens void, the hub told `revoke(connection)` BEFORE its runs end, then they are cancelled — 204", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    await db.query(
      `insert into external_tokens (kind, owner_id, agent_id, connection_id, family, token_hash, generation, expires_at)
       values ('access', $1, $2, $3, gen_random_uuid(), 'hash-1', 1, now() + interval '1 hour')`,
      [owner.id, agentId, connectionId],
    );
    const off = await s.call(owner, "POST", `/api/agents/${agentId}/external/disconnect`, {});
    expect(off.status).toBe(204);
    const c = (await db.query<{ revoked: boolean; generation: string }>("select revoked_at is not null as revoked, generation::text as generation from external_connections where id = $1", [connectionId])).rows[0]!;
    expect(c).toEqual({ revoked: true, generation: "2" });
    expect((await db.query("select revoked_at from external_tokens where agent_id = $1", [agentId])).rows[0]!.revoked_at).not.toBeNull();
    expect(s.hub.revokes).toEqual([{ connectionId, agentId: null, runsThen: ["queued"], offers: [] }]);
    expect((await db.query("select status from agent_runs where id = $1", [runId])).rows[0]!.status).toBe("cancelled");
    // Unbound now (未连接); 断开 again changes nothing.
    expect((await s.call(owner, "POST", `/api/agents/${agentId}/external/disconnect`, {})).status).toBe(204);
    expect(s.hub.revokes).toHaveLength(1);
    // Not the owner's: 404.
    expect((await s.call(await person(), "POST", `/api/agents/${agentId}/external/disconnect`, {})).status).toBe(404);
  });

  it("断开 one of two Agents on one connection: only that Agent is detached (unbound, its mark kept), `revoke(connection, {agentId})`; the connection and the other Agent stay", async () => {
    const s = await serve();
    const owner = await person();
    const c = await connection(s, owner);
    const one = (await s.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId))).json.id;
    const two = (await s.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId))).json.id;
    expect((await s.call(owner, "POST", `/api/agents/${one}/external/disconnect`, {})).status).toBe(204);
    const bound = async (id: string) => ((await db.query(`select ${standingSql("$1::uuid")} as s`, [id])).rows[0]!.s as { bound: boolean }).bound;
    expect(await bound(one)).toBe(false);
    expect(await bound(two)).toBe(true);
    expect((await db.query("select product from external_agents where agent_id = $1", [one])).rows[0]!.product).toBe("claude_code");
    expect((await db.query("select revoked_at from external_connections where id = $1", [c.connectionId])).rows[0]!.revoked_at).toBeNull();
    expect(s.hub.revokes).toEqual([{ connectionId: c.connectionId, agentId: one, runsThen: [], offers: [] }]);
  });

  it("pairing an Agent again (another machine) replaces its connection: the Agent on the new one, the old one revoked and the hub told", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    // (Key billing D4) What the old window paid with says nothing of the new one's: unknown until its `ready` says.
    await db.query("update external_agents set billing = 'key', billing_seen = 'key' where agent_id = $1", [agentId]);
    const fresh = await connection(s, owner, { agentId });
    expect((await db.query("select connection_id from external_agents where agent_id = $1", [agentId])).rows[0]!.connection_id).toBe(fresh.connectionId);
    expect((await db.query("select billing_seen from external_agents where agent_id = $1", [agentId])).rows[0]!.billing_seen).toBe("unknown");
    expect((await db.query("select revoked_at is not null as r from external_connections where id = $1", [connectionId])).rows[0]!.r).toBe(true);
    expect(s.hub.revokes.map((r) => [r.connectionId, r.agentId])).toEqual([[connectionId, null]]);
    // Someone else's Agent cannot be paired again by this owner: refused as the code is made.
    const other = await externalAgent(s, await person());
    expect((await s.call(owner, "POST", "/api/external/pairings", { agentId: other.agentId })).status).toBe(404);
  });

  it("pairing again cancels only what ran on the old connection, read under the binding's lock: what the new one accepted meanwhile runs on (review #6)", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    // Queued before the re-pair (it stays, to be offered on the new connection) — and accepted there right after the binding commits,
    // before the old connection's cleanup has run.
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const NEW_OFFER = "22222222-2222-4222-8222-222222222222";
    s.hub.onRevoke = () => accepted(runId, NEW_OFFER).then(() => {});
    await connection(s, owner, { agentId });
    expect((await db.query("select status, offer_id::text as offer from agent_runs where id = $1", [runId])).rows[0]).toEqual({ status: "running", offer: NEW_OFFER });
    expect(s.hub.revokes.map((r) => [r.connectionId, r.offers])).toEqual([[connectionId, []]]);
  });

  it("pairing again while a run runs on the old connection: the hub is told exactly that run's offer, and that run is cancelled (review #6)", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    const OLD_OFFER = "33333333-3333-4333-8333-333333333333";
    await accepted(runId, OLD_OFFER);
    await connection(s, owner, { agentId });
    expect(s.hub.revokes.map((r) => [r.connectionId, r.offers, r.runsThen])).toEqual([[connectionId, [OLD_OFFER], ["running"]]]);
    expect((await db.query("select status from agent_runs where id = $1", [runId])).rows[0]!.status).toBe("cancelled");
  });

  it("a delete the route refuses (429) disconnects nothing and cancels nothing (review #7)", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const runId = (await s.call(owner, "POST", `/api/external/agents/${agentId}/test`, {})).json.runId;
    // The Agent routes' write budget (30 a minute) scaled to one: a write spends it, the delete is then refused.
    const tight = await serve({ agents: true, rateLimitScale: 1 / 30 });
    expect((await tight.call(owner, "POST", "/api/agents/00000000-0000-4000-8000-000000000000/pause", {})).status).toBe(404);
    expect((await tight.call(owner, "DELETE", `/api/agents/${agentId}`)).status).toBe(429);
    expect((await db.query("select revoked_at from external_connections where id = $1", [connectionId])).rows[0]!.revoked_at).toBeNull();
    expect((await db.query("select status from agent_runs where id = $1", [runId])).rows[0]!.status).toBe("queued");
    expect((await db.query("select deleted_at from agents where principal_id = $1", [agentId])).rows[0]!.deleted_at).toBeNull();
    expect(tight.hub.revokes).toEqual([]);
  });

  it("detachForDelete in the delete's transaction: rolled back with it, nothing is revoked; committed with it, the connection is revoked (review #7)", async () => {
    const s = await serve();
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const revoked = async () => (await db.query("select revoked_at is not null as r from external_connections where id = $1", [connectionId])).rows[0]!.r;
    const req = {} as FastifyRequest;
    await expect(
      db.tx(async (t) => {
        await lockAgent(t, agentId);
        await detachForDelete(t, req, agentId);
        throw new Error("the delete was refused after it");
      }),
    ).rejects.toThrow(/refused/);
    expect(await revoked()).toBe(false);
    await db.tx(async (t) => {
      await lockAgent(t, agentId);
      await detachForDelete(t, req, agentId);
    });
    expect(await revoked()).toBe(true);
  });

  // Needs the controller's one line in agents/routes.ts's delete transaction, right after `lockOwned` (the report's request, review #7):
  //   if ("deleted" in change) await detachForDelete(t, req, current.id);
  // Until it is there the delete no longer disconnects (the old pre-handler, which disconnected even a refused delete, is gone).
  it("deleting an Agent disconnects it in the delete's own transaction: the connection revoked and the Agent deleted together; then the hub is told", async () => {
    const s = await serve({ agents: true });
    const owner = await person();
    const { agentId, connectionId } = await externalAgent(s, owner);
    const gone = await s.call(owner, "DELETE", `/api/agents/${agentId}`);
    expect(gone.status).toBe(200);
    expect((await db.query("select revoked_at is not null as r from external_connections where id = $1", [connectionId])).rows[0]!.r).toBe(true);
    expect(s.hub.revokes.map((r) => r.connectionId)).toEqual([connectionId]);
    expect((await db.query("select deleted_at is not null as d from agents where principal_id = $1", [agentId])).rows[0]!.d).toBe(true);
  });
});

describe("what is logged", () => {
  it("nothing of a code, a key, a machine's name or an answer: the whole flow, every line the routes wrote", async () => {
    const s = await serve();
    const owner = await person();
    const { code, key, check } = await claimed(s, owner);
    await s.call(owner, "POST", `/api/external/pairings/${code}/confirm`, { check: check === "000000" ? "000001" : "000000" });
    const c = await connection(s, owner);
    await status(s.post, c.code, c.key);
    await claim(s.post, { code: "ABCDEFGH", key, machine: MACHINE, os: "windows", products: [] });
    const made = (await s.call(owner, "POST", "/api/external/agents", agentBody(c.connectionId))).json;
    await s.call(owner, "POST", `/api/external/agents/${made.id}/test`, {});
    await s.call(owner, "POST", `/api/agents/${made.id}/external/disconnect`, {});
    const log = s.log.join("\n");
    // (Not the six digits: they are shown on both screens, and six digits may stand in any log line's time.)
    for (const secret of [code, c.code, key.publicKey, c.key.publicKey, MACHINE, ANSWER]) expect(log).not.toContain(secret);
  });

  // Pinned for X2 (app.ts `redactUrl`, not P1's file — the report's request): the request log carries the path, and these paths carry a code.
  it("the request log redacts the code in the pairing paths; the connector's constant paths are logged as they are", () => {
    expect(redactUrl("/api/external/pairings/ABCDEFGH", "/api/external/pairings/:code")).not.toContain("ABCDEFGH");
    expect(redactUrl("/api/external/pairings/ABCDEFGH/confirm", "/api/external/pairings/:code/confirm")).not.toContain("ABCDEFGH");
    // (EXT-3) The connector's status question carries its code in the body: its path is constant, nothing in it to redact.
    expect(redactUrl(CONNECTOR_STATUS_PATH, CONNECTOR_STATUS_PATH)).toBe("/api/connector/pair/status");
    expect(redactUrl(CONNECTOR_PAIR_PATH, CONNECTOR_PAIR_PATH)).toBe("/api/connector/pair");
    // An old connector's path with the code in it is no route (a 404, no route known): still never logged.
    expect(redactUrl("/api/connector/pair/ABCDEFGH/status", undefined)).not.toContain("ABCDEFGH");
  });
});

describe("the product bound to the connection at pairing (docs/design/2026-12-10-connector-several-products.md §2, §9)", () => {
  /**
   * `fn` with Codex opened in FORMS on a subscription — as it is since 2026-12-11 (Order step 2; it was a stand-in for the next product
   * before): said here so these cases keep meaning what they say should the row change; its row put back as it was, after.
   */
  async function withCodexOpen<T>(fn: () => Promise<T>): Promise<T> {
    const forms = FORMS as Record<string, Record<string, string> | undefined>;
    const before = forms.codex;
    forms.codex = { subscription: "full" };
    try {
      return await fn();
    } finally {
      if (before === undefined) delete forms.codex;
      else forms.codex = before;
    }
  }
  /** A code of `owner`'s claimed by a computer that found `products`. */
  async function claimedWith(s: Served, owner: Actor, products: string[], o: { agentId?: string } = {}): Promise<{ code: string; key: StubPairKey; check: string }> {
    const made = await s.call(owner, "POST", "/api/external/pairings", o.agentId ? { agentId: o.agentId } : {});
    expect(made.status).toBe(201);
    const key = makeKey();
    const c = await claim(s.post, { code: made.json.code, key, machine: MACHINE, os: "windows", products });
    if (!c.ok) throw new Error(`claim refused ${c.status}`);
    return { code: made.json.code, key, check: c.check };
  }
  const productOf = async (connectionId: string) => (await db.query<{ product: string }>("select product from external_connections where id = $1", [connectionId])).rows[0]!.product;

  it("the owner's choice on the card is bound with 确认 and told to the connector; a page that names none binds Claude Code", async () => {
    const s = await serve();
    const owner = await person();
    const a = await claimedWith(s, owner, ["claude_code", "codex"]);
    const ok = await s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "claude_code" });
    expect(ok.status).toBe(200);
    expect(await productOf(ok.json.connectionId)).toBe("claude_code");
    expect(await status(s.post, a.code, a.key)).toEqual({ ok: true, state: "confirmed", connectionId: ok.json.connectionId, generation: 1, product: "claude_code" });
    const b = await claimedWith(s, owner, ["claude_code"]);
    const before = await s.call(owner, "POST", `/api/external/pairings/${b.code}/confirm`, { check: b.check });
    expect(await productOf(before.json.connectionId)).toBe("claude_code");
  });

  it("refused, with what to do, and nothing bound: a product the computer did not say it found; a product FORMS does not open — the code still good for the right one", async () => {
    const s = await serve();
    const owner = await person();
    const a = await claimedWith(s, owner, ["claude_code"]);
    const missing = await withCodexOpen(() => s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "codex" }));
    expect([missing.status, missing.json.error]).toEqual([409, "product_not_found"]);
    expect(missing.json.message).toMatch(/没有找到 Codex/);
    const closed = await s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "codex" });
    expect(closed.status).toBe(409);
    expect(await db.query("select 1 from external_connections where owner_id = $1", [owner.id]).then((r) => r.rowCount)).toBe(0);
    // A product FORMS does not open (Hermes: no usable launch yet), though the computer found it.
    const c = await claimedWith(s, owner, ["claude_code", "hermes"]);
    const notOpen = await s.call(owner, "POST", `/api/external/pairings/${c.code}/confirm`, { check: c.check, product: "hermes" });
    expect([notOpen.status, notOpen.json.error]).toEqual([409, "not_offered"]);
    expect(await db.query("select 1 from external_connections where owner_id = $1", [owner.id]).then((r) => r.rowCount)).toBe(0);
    // The same code, the product it found: bound.
    expect((await s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "claude_code" })).status).toBe(200);
  });

  it("every Agent made on the connection is of its product — another refused, concurrent creates included; the product never changes; 断开 keeps it on the Agent's copy", async () => {
    await withCodexOpen(async () => {
      const s = await serve();
      const owner = await person();
      const a = await claimedWith(s, owner, ["codex", "claude_code"]);
      const ok = await s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "codex" });
      expect(ok.status).toBe(200);
      const c = ok.json.connectionId as string;
      expect(await productOf(c)).toBe("codex");
      expect(await status(s.post, a.code, a.key)).toMatchObject({ ok: true, state: "confirmed", product: "codex" });
      const other = await s.call(owner, "POST", "/api/external/agents", agentBody(c, { product: "claude_code" }));
      expect([other.status, other.json.error]).toEqual([409, "product_mismatch"]);
      expect(other.json.message).toMatch(/Codex/);
      const [x, y] = await Promise.all([
        s.call(owner, "POST", "/api/external/agents", agentBody(c, { product: "claude_code" })),
        s.call(owner, "POST", "/api/external/agents", agentBody(c, { product: "codex" })),
      ]);
      expect([x.status, y.status]).toEqual([409, 201]);
      const made = await s.call(owner, "POST", "/api/external/agents", agentBody(c, { product: "codex" }));
      expect(made.status).toBe(201);
      expect((await db.query<{ product: string }>("select product from external_agents where connection_id = $1", [c])).rows.map((r) => r.product)).toEqual(["codex", "codex"]);
      await expect(db.query("update external_connections set product = 'claude_code' where id = $1", [c])).rejects.toThrow(/product never changes/);
      // 断开 one of the two: its revoked copy of the connection keeps the product.
      expect((await s.call(owner, "POST", `/api/agents/${y.json.id}/external/disconnect`, {})).status).toBe(204);
      const moved = (await db.query<{ connection_id: string }>("select connection_id from external_agents where agent_id = $1", [y.json.id])).rows[0]!.connection_id;
      expect(moved).not.toBe(c);
      expect(await productOf(moved)).toBe("codex");
    });
  });

  it("pairing an Agent again binds its own product: the card naming another is refused; naming none binds the Agent's", async () => {
    await withCodexOpen(async () => {
      const s = await serve();
      const owner = await person();
      const a = await claimedWith(s, owner, ["codex"]);
      const c = (await s.call(owner, "POST", `/api/external/pairings/${a.code}/confirm`, { check: a.check, product: "codex" })).json.connectionId as string;
      const agentId = (await s.call(owner, "POST", "/api/external/agents", agentBody(c, { product: "codex" }))).json.id as string;
      const again = await claimedWith(s, owner, ["codex", "claude_code"], { agentId });
      const wrong = await s.call(owner, "POST", `/api/external/pairings/${again.code}/confirm`, { check: again.check, product: "claude_code" });
      expect([wrong.status, wrong.json.error]).toEqual([409, "product_own"]);
      const ok = await s.call(owner, "POST", `/api/external/pairings/${again.code}/confirm`, { check: again.check });
      expect(ok.status).toBe(200);
      expect(await productOf(ok.json.connectionId)).toBe("codex");
      expect((await db.query("select connection_id from external_agents where agent_id = $1", [agentId])).rows[0]!.connection_id).toBe(ok.json.connectionId);
    });
  });
});
