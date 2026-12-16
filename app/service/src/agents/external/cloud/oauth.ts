import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { MICRO_PER_POINT } from "../../../accounts/store.ts";
import type { Change } from "../../../conversations/events.ts";
import { companyOf } from "../../../conversations/system.ts";
import type { Tx } from "../../../db.ts";
import { AppError, notFound } from "../../../errors.ts";
import { perPrincipalLimit } from "../../../limits.ts";
import { PRODUCT_NAMES } from "../../../messages/principals.ts";
import { NAME_PART_PATTERN } from "../../../principals/store.ts";
import { agentName, uuidParam } from "../../../schemas.ts";
import { accountEligible, liveSessions, requirePrincipal } from "../../../session.ts";
import { createAgent } from "../../conversation.ts";
import { lockAgent, readOwnedAgent } from "../../store.ts";
import { byUrlSql } from "../kind.ts";
import type { HubControl } from "../contracts.ts";
import { detach, endDetached, lockBinding, type Detached } from "../pairing.ts";
import { endConnection, hashOf, isSecret, issueTokens, refreshTokens, secretOf, type Tokens } from "./grant.ts";
import { CLOUD_MCP_PATH, CLOUD_REDIRECTS, CLOUD_SCOPE, isCloudProduct, type CloudProduct } from "./products.ts";

/**
 * THE SIGN-IN an assistant in a vendor's cloud connects through (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice,
 * 2026-12-16"; MCP authorization 2026-07-28 and 2025-11-25, OAuth 2.1 draft 13, RFC 7591, 8414, 8707, 9207, 9728). Haiyo is the
 * authorization server and the resource in one, for exactly one resource, one scope and one kind of client.
 *
 *  1. The documents (`/.well-known/…`), built from the configured origin, never from a request's Host.
 *  2. `POST /oauth/register`: a client registers itself. Of what it says only its addresses are read, and of those only the one that is an
 *     open product's is taken (`CLOUD_REDIRECTS`), character by character. Its name is not kept: it would only ever be a claim. Every client
 *     is public: there is no secret to steal, and what ties a code to whoever asked for it is the proof (PKCE, S256 only). Nothing is
 *     stored either: the id it is given says its product and carries a mark only this site can make (`clientIdOf`), so anybody may
 *     register as often as they like and fill nothing.
 *  3. `GET /oauth/authorize`: reads no cookie and decides nothing. It keeps the request and sends the browser to Haiyo's own page with a
 *     handle after the `#`, where no log and no Referer sees it. It never redirects to a client or an address it does not know.
 *  4. That page's three routes (`/api/external/grants…`), signed in as any: what is asked, 连接, 取消. The first session that opens a request
 *     owns it. 连接 names ONE Agent (one of this product's, or a new one), always by the owner's press: no consent is remembered, and
 *     nothing skips it.
 *  5. `POST /oauth/token`: the code, once, within a minute. Presenting it spends it whatever comes of it, and presenting it AGAIN ends the
 *     connection it made. Only here does the Agent get its connection, and only while its binding is still the one the owner saw.
 *
 * The client's own revocation endpoint is neither served nor announced: the owner takes the connection away on Haiyo's page (断开,
 * pairing.ts), and a refresh token nobody uses ends by itself. Nothing here logs an id, an address, a name or a secret.
 */

export const REGISTER_PATH = "/oauth/register";
export const AUTHORIZE_PATH = "/oauth/authorize";
export const TOKEN_PATH = "/oauth/token";
export const RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${CLOUD_MCP_PATH}`;
/** Haiyo's own page the browser is sent to (the web client's `/connect`); the handle follows after `#`. */
export const CONNECT_PAGE = "/connect";
export const GRANTS_PATH = "/api/external/grants";

const CODE_SECONDS = 60;
const REQUEST_MINUTES = 10;
/** What a client may have echoed back: its own signed state can be long. */
const STATE_MAX = 4096;
/** A SHA-256 in base64url, and what it was made from (RFC 7636 §4.1, §4.2). */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
/** A client's id (`clientIdOf`): its product, 128 random bits and the mark, the last two in base64url. */
const CLIENT_ID = /^([a-z_]{1,32})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{22})$/;
/** HKDF `info`: binds the key a client's id is marked with to this one use of `AUTH_SECRET` (as push/avatar-link.ts derives its own). */
const CLIENT_ID_INFO = "agent-family/cloud-oauth-client/v1";
/** No request of these needs more; a longer body is refused before it is read. */
export const CLOUD_BODY_LIMIT = 64 * 1024;
/** Beginning a sign-in writes a row for anyone who asks, and registering costs a signature, so both are held per address. A vendor's servers share few. */
const OPEN_WRITES_PER_MINUTE = 60;
/**
 * Refreshes a minute one connection may make. A client refreshes once a quarter of an hour; every refresh keeps its spent token until it
 * would have run out (its reuse must be seen), so one refreshing in a loop is held here.
 */
const REFRESHES_PER_MINUTE = 6;
/** What `POST /api/agents` gives an Agent made without one, as pairing.ts. */
const DEFAULT_CHAIN_BUDGET = 50n * MICRO_PER_POINT;

export interface CloudDeps {
  hub: HubControl | null;
  /** The products open on this site (`EXTERNAL.cloud`), read at each request. */
  open(): readonly CloudProduct[];
}

/** One value of a query or a form: null when absent, undefined when given twice or as anything but text (refused wherever it matters). */
type Read = (name: string) => string | null | undefined;
const ofQuery =
  (q: unknown): Read =>
  (name) => {
    const v = (q as Record<string, unknown> | null)?.[name];
    return v === undefined ? null : typeof v === "string" ? v : undefined;
  };
const ofForm =
  (f: URLSearchParams): Read =>
  (name) => {
    const all = f.getAll(name);
    return all.length === 0 ? null : all.length === 1 ? all[0]! : undefined;
  };

/** A registered client, as its id says it: the product, and from that the one address a code may be sent to. */
interface Client {
  id: string;
  product: CloudProduct;
  redirect_uri: string;
}
interface RequestRow extends Client {
  state: string | null;
  code_challenge: string;
  owner_id: string | null;
  login: string | null;
  agent_id: string | null;
  replaces: string | null;
  replaces_generation: string | null;
  code_live: boolean;
  ended: boolean;
  connection_id: string | null;
  live: boolean;
}
const REQUEST = `select r.client_id as id, r.product, r.state, r.code_challenge, r.owner_id, r.login, r.agent_id, r.replaces, r.replaces_generation::text as replaces_generation,
    coalesce(r.code_expires_at > clock_timestamp(), false) as code_live, r.ended_at is not null as ended, r.connection_id, r.expires_at > clock_timestamp() as live
  from external_oauth_requests r`;
/** A row of `REQUEST` with its client's address beside it. */
const asRequest = (r: Omit<RequestRow, "redirect_uri"> | undefined): RequestRow | undefined => (r === undefined ? undefined : { ...r, redirect_uri: CLOUD_REDIRECTS[r.product] });

export function registerCloudOauth(app: FastifyInstance, o: CloudDeps): void {
  const { db, config } = app.deps;
  const issuer = new URL(config.appOrigin).origin;
  const resource = `${issuer}${CLOUD_MCP_PATH}`;
  const isOpen = (p: string): boolean => (o.open() as readonly string[]).includes(p);
  const anyone = { rateLimit: { max: Math.max(1, Math.round(OPEN_WRITES_PER_MINUTE * config.rateLimitScale)), timeWindow: "1 minute" } };

  /**
   * A client's id: `<product>.<128 random bits>.<mark>`, the mark an HMAC of the two under a key only this site holds. It is no secret
   * (it travels in the browser's address bar) and confers nothing: it only lets the site know, without keeping anything, that it gave
   * this id out and for which product. (A new `AUTH_SECRET` voids every one: the apps register again, as everybody signs in again.)
   */
  const clientKey = Buffer.from(hkdfSync("sha256", config.authSecret, Buffer.alloc(0), CLIENT_ID_INFO, 32));
  const markOf = (product: string, nonce: string): string => createHmac("sha256", clientKey).update(`v1\u0000${product}\u0000${nonce}`, "utf8").digest().subarray(0, 16).toString("base64url");
  const clientIdOf = (product: CloudProduct): string => {
    const nonce = randomBytes(16).toString("base64url");
    return `${product}.${nonce}.${markOf(product, nonce)}`;
  };
  /** The client `id` names, if this site gave it out (open product or not: the callers ask that themselves); null otherwise. */
  const clientOf = (id: unknown): Client | null => {
    const m = typeof id === "string" ? CLIENT_ID.exec(id) : null;
    if (m === null || !isCloudProduct(m[1]!)) return null;
    const made = Buffer.from(markOf(m[1], m[2]!), "ascii");
    const given = Buffer.from(m[3]!, "ascii");
    return made.length === given.length && timingSafeEqual(made, given) ? { id: id as string, product: m[1], redirect_uri: CLOUD_REDIRECTS[m[1]] } : null;
  };

  // ───────── 1. what a client finds by itself

  const protectedResource = { resource, authorization_servers: [issuer], scopes_supported: [CLOUD_SCOPE], bearer_methods_supported: ["header"] };
  // (At the endpoint's own path and at the root: a client that was given no address of it asks both.)
  for (const url of [RESOURCE_METADATA_PATH, "/.well-known/oauth-protected-resource"]) app.get(url, async () => protectedResource);
  app.get("/.well-known/oauth-authorization-server", async () => ({
    issuer,
    authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${TOKEN_PATH}`,
    registration_endpoint: `${issuer}${REGISTER_PATH}`,
    scopes_supported: [CLOUD_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
  }));

  // ───────── 2. a client registers itself

  const refused = (reply: FastifyReply, status: number, error: string, error_description: string) =>
    reply.code(status).headers({ "cache-control": "no-store", pragma: "no-cache" }).send({ error, error_description });

  app.post(REGISTER_PATH, { config: anyone, bodyLimit: CLOUD_BODY_LIMIT }, async (req, reply) => {
    const asked = (req.body as { redirect_uris?: unknown } | null | undefined)?.redirect_uris;
    const uris = Array.isArray(asked) ? asked : [];
    // RFC 7591 §2: what is asked for may be narrowed, and the answer says to what. One vendor registers a custom scheme and a loopback
    // address beside its own: those are left out and the rest stands.
    const products = (Object.keys(CLOUD_REDIRECTS) as CloudProduct[]).filter((p) => isOpen(p) && uris.includes(CLOUD_REDIRECTS[p]));
    if (products.length !== 1) {
      app.log.info({ metric: "cloud_register_refused" }, "external assistant: a registration with no address of one open product was refused");
      return refused(reply, 400, "invalid_redirect_uri", "Haiyo connects only the assistants it lists, each at its own published redirect address.");
    }
    const product = products[0]!;
    return reply.code(201).header("cache-control", "no-store").send({
      client_id: clientIdOf(product),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      redirect_uris: [CLOUD_REDIRECTS[product]],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: CLOUD_SCOPE,
    });
  });

  // ───────── 3. a sign-in begins

  /** The client's own address with an answer on it. `iss` on every one, the refusals too (RFC 9207). */
  const answerAt = (redirectUri: string, state: string | null, answer: Record<string, string>): string => {
    const url = new URL(redirectUri);
    for (const [k, v] of Object.entries(answer)) url.searchParams.set(k, v);
    if (state !== null) url.searchParams.set("state", state);
    url.searchParams.set("iss", issuer);
    return url.href;
  };
  /** Only the one scope there is, or none named. */
  const scopeOk = (s: string | null | undefined): boolean => s === null || (typeof s === "string" && s.split(" ").every((x) => x === "" || x === CLOUD_SCOPE));
  /**
   * The resource named is this one. Naming none is no refusal (a client of an older revision): there is one resource here, and a token of
   * this server opens nothing else. Scheme and host compare without case, as the specification asks.
   */
  const resourceOk = (r: string | null | undefined): boolean => r === null || (typeof r === "string" && URL.canParse(r) && new URL(r).href === resource);

  app.get(AUTHORIZE_PATH, { config: anyone }, async (req, reply) => {
    const read = ofQuery(req.query);
    const go = (to: string) => reply.headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" }).redirect(to, 302);
    const client = clientOf(read("client_id"));
    // Who asks, or where to answer, is not certain: the person stays here, and Haiyo's page says what to do.
    if (!client || !isOpen(client.product) || read("redirect_uri") !== client.redirect_uri) return go(`${issuer}${CONNECT_PAGE}`);
    const state = read("state");
    const stateOk = state === null || (typeof state === "string" && state.length <= STATE_MAX);
    const no = (error: string) => go(answerAt(client.redirect_uri, stateOk ? state : null, { error }));
    if (!stateOk) return no("invalid_request");
    if (read("response_type") !== "code") return no("unsupported_response_type");
    const challenge = read("code_challenge");
    if (typeof challenge !== "string" || !CHALLENGE.test(challenge) || read("code_challenge_method") !== "S256") return no("invalid_request");
    if (!scopeOk(read("scope"))) return no("invalid_scope");
    if (!resourceOk(read("resource"))) return no("invalid_target");
    const handle = secretOf("hyq");
    await db.query("insert into external_oauth_requests (handle_hash, client_id, product, state, code_challenge, expires_at) values ($1, $2, $3, $4, $5, now() + make_interval(mins => $6))", [
      hashOf(handle),
      client.id,
      client.product,
      state,
      challenge,
      REQUEST_MINUTES,
    ]);
    return go(`${issuer}${CONNECT_PAGE}#${handle}`);
  });

  // ───────── 4. Haiyo's page: what is asked, 连接, 取消

  const api = app.withTypeProvider<ZodTypeProvider>();
  const ownerLimit = perPrincipalLimit(app, 30);
  const empty = z.object({});
  const requestParam = z.string().max(64);
  /** One answer for every request that is not this session's to decide: unknown, run out, answered already, opened in another session. */
  const gone = (): AppError => new AppError(404, "connect_gone");

  /** The request the page holds, if it is `me`'s session's to decide now (or nobody's yet). `lock`: last, after the Agent's rows. */
  async function pending(t: Tx, handle: string, me: { id: string; sessionId: string }, lock: boolean): Promise<RequestRow> {
    const r = isSecret(handle) ? asRequest((await t.query<Omit<RequestRow, "redirect_uri">>(`${REQUEST} where r.handle_hash = $1${lock ? " for update of r" : ""}`, [hashOf(handle)])).rows[0]) : undefined;
    if (!r || !r.live || r.ended || r.agent_id !== null || !isOpen(r.product)) throw gone();
    if (r.owner_id !== null && (r.owner_id !== me.id || r.login !== me.sessionId)) throw gone();
    return r;
  }

  const view = z.object({
    product: z.string(),
    name: z.string(),
    /** Where the browser goes when this is answered: shown, so the person can see it is the app they came from. */
    host: z.string(),
    /** The company that processes what it reads, as its company line says it. */
    processor: z.string(),
    agents: z.array(z.object({ id: z.string(), name: z.string(), connected: z.boolean() })),
  });
  api.post(GRANTS_PATH, { bodyLimit: CLOUD_BODY_LIMIT, schema: { querystring: empty, body: z.strictObject({ request: requestParam }), response: { 200: view } } }, async (req) => {
    const me = await requirePrincipal(req);
    await ownerLimit(req, me.id);
    return db.tx(async (t) => {
      const r = await pending(t, req.body.request, me, true);
      await t.query("update external_oauth_requests set owner_id = $2, login = $3 where handle_hash = $1 and owner_id is null", [hashOf(req.body.request), me.id, me.sessionId]);
      const { rows } = await t.query<{ id: string; name: string; connected: boolean }>(
        `select p.id, p.display_name as name, xc.revoked_at is null as connected
           from external_agents xa join agents a on a.principal_id = xa.agent_id join principals p on p.id = xa.agent_id
           join external_connections xc on xc.id = xa.connection_id
          where p.owner_id = $1 and ${byUrlSql("xa")} and xa.product = $2 and a.deleted_at is null order by a.created_at, p.id`,
        [me.id, r.product],
      );
      return { product: r.product, name: PRODUCT_NAMES[r.product], host: new URL(r.redirect_uri).host, processor: companyOf({ product: r.product, processor: null }), agents: rows };
    });
  });

  const answered = z.object({ redirect: z.string() });
  const approval = z.union([z.strictObject({ request: requestParam, agentId: uuidParam }), z.strictObject({ request: requestParam, name: agentName, namePart: z.string().regex(NAME_PART_PATTERN) })]);
  api.post(`${GRANTS_PATH}/approve`, { bodyLimit: CLOUD_BODY_LIMIT, schema: { querystring: empty, body: approval, response: { 200: answered } } }, async (req) => {
    const me = await requirePrincipal(req);
    await ownerLimit(req, me.id);
    const b = req.body;
    const done = await db.tx(async (t) => {
      const seen = await pending(t, b.request, me, false);
      // ONE Agent: one of this owner's that this very product was connected to before, or a new one — made now, so that a name already
      // taken or a full quota is said here and not in the vendor's app. It is 未连接 until the code is exchanged.
      let agentId: string;
      let change: Change | null = null;
      if ("agentId" in b) {
        if (!(await readOwnedAgent(t, me.id, b.agentId))) throw notFound();
        const agent = await lockAgent(t, b.agentId);
        const same = await t.query(`select 1 from external_agents xa where xa.agent_id = $1 and ${byUrlSql("xa")} and xa.product = $2`, [agent.id, seen.product]);
        if (agent.ownerId !== me.id || agent.deleted || same.rowCount !== 1) throw notFound();
        agentId = agent.id;
      } else {
        ({ agentId, change } = await makeAgent(t, me.id, { name: b.name, namePart: b.namePart, product: seen.product, clientId: seen.id }));
      }
      const r = await pending(t, b.request, me, true);
      if (r.owner_id === null) throw gone();
      const x = await lockBinding(t, agentId);
      if (!x) throw notFound();
      const code = secretOf("hyc");
      await t.query(
        `update external_oauth_requests r
            set agent_id = $2, replaces = xc.id, replaces_generation = xc.generation, code_hash = $3, code_expires_at = clock_timestamp() + make_interval(secs => $4)
           from external_connections xc where r.handle_hash = $1 and xc.id = $5`,
        [hashOf(b.request), agentId, hashOf(code), CODE_SECONDS, x.connection_id],
      );
      return { redirect: answerAt(r.redirect_uri, r.state, { code }), change };
    });
    if (done.change !== null) app.deps.conversations.publish(done.change, req.log);
    return { redirect: done.redirect };
  });

  api.post(`${GRANTS_PATH}/deny`, { bodyLimit: CLOUD_BODY_LIMIT, schema: { querystring: empty, body: z.strictObject({ request: requestParam }), response: { 200: answered } } }, async (req) => {
    const me = await requirePrincipal(req);
    await ownerLimit(req, me.id);
    return db.tx(async (t) => {
      const r = await pending(t, req.body.request, me, true);
      if (r.owner_id === null) throw gone();
      await t.query("update external_oauth_requests set ended_at = now() where handle_hash = $1", [hashOf(req.body.request)]);
      return { redirect: answerAt(r.redirect_uri, r.state, { error: "access_denied" }) };
    });
  });

  /**
   * A new Agent of this kind, through `createAgent` (the quota, the name's rules): no model, nothing switched on that would make the site
   * call one for it (its assistant has a memory of its own), answering its owner alone (150's check holds the row to that), on a
   * connection that was never live.
   */
  async function makeAgent(t: Tx, ownerId: string, a: { name: string; namePart: string; product: CloudProduct; clientId: string }): Promise<{ agentId: string; change: Change }> {
    const made = await createAgent(
      t,
      ownerId,
      {
        namePart: a.namePart,
        name: a.name,
        intro: "",
        field: "",
        persona: "",
        replyMode: "always",
        groupMentions: "owner",
        chainBudgetMicro: DEFAULT_CHAIN_BUDGET,
        proactive: false,
        proactiveLevel: "normal",
        memory: false,
        memoryAsk: false,
        sharedNotes: false,
        whisperElsewhere: false,
        webSearch: false,
        ownerAppellation: null,
        reasoning: "none",
        model: null,
      },
      config,
      false,
    );
    await t.query("update agents set producer = 'external' where principal_id = $1", [made.agent.id]);
    const connectionId = await newConnection(t, ownerId, a.product, a.clientId, false, null);
    await t.query(
      "insert into external_agents (agent_id, connection_id, product, family, route, billing, form) values ($1, $2, $3, 'hosted', 'mcp', 'subscription', 'owner_only')",
      [made.agent.id, connectionId, a.product],
    );
    return { agentId: made.agent.id, change: made.change };
  }
  /** `sinceSeq`: where a live connection begins (its assistant reads only what is written after it); none for one never live. */
  async function newConnection(t: Tx, ownerId: string, product: CloudProduct, clientId: string, live: boolean, sinceSeq: string | null): Promise<string> {
    const { rows } = await t.query<{ id: string }>(
      "insert into external_connections (owner_id, kind, oauth_client, product, revoked_at, since_seq) values ($1, 'oauth', $2, $3, case when $4 then null else now() end, $5) returning id",
      [ownerId, clientId, product, live, sinceSeq],
    );
    return rows[0]!.id;
  }

  // ───────── 5. the code, then each refresh

  /** The code's exchange. Null for every refusal alike: which of them it was is nobody's to learn. */
  async function exchange(p: { code: string; clientId: string; verifier: string; redirectUri: string | null }): Promise<Tokens | null> {
    const hash = hashOf(p.code);
    const seen = (await db.query<{ agent_id: string }>("select agent_id from external_oauth_requests where code_hash = $1", [hash])).rows[0];
    if (!seen) return null;
    const done = await db.tx(async (t): Promise<{ tokens: Tokens | null; ended: Detached | null; again?: true }> => {
      const agent = await lockAgent(t, seen.agent_id);
      const r = asRequest((await t.query<Omit<RequestRow, "redirect_uri">>(`${REQUEST} where r.code_hash = $1 for update of r`, [hash])).rows[0]);
      if (!r) return { tokens: null, ended: null };
      // Shown again: whoever holds the connection it made may not be who it was made for.
      if (r.ended) return { tokens: null, ended: r.connection_id === null ? null : await endConnection(t, agent.id, r.connection_id), again: true };
      // Spent here, before anything is looked at: this commits whatever is decided below.
      await t.query("update external_oauth_requests set ended_at = now() where code_hash = $1", [hash]);
      const no = { tokens: null, ended: null };
      if (!r.code_live || r.id !== p.clientId || !isOpen(r.product)) return no;
      if (p.redirectUri !== null && p.redirectUri !== r.redirect_uri) return no;
      if (!proves(p.verifier, r.code_challenge)) return no;
      // The owner is still signed in where they pressed 连接, their account is in order, and the Agent is still theirs.
      if (agent.deleted || agent.ownerId !== r.owner_id || r.login === null) return no;
      if (!(await liveSessions(t, [r.login])).has(r.login) || !(await accountEligible(t, agent.ownerId, config.legal.required))) return no;
      const x = await lockBinding(t, agent.id);
      if (!x || x.connection_id !== r.replaces) return no;
      const now = await t.query("select 1 from external_connections where id = $1 and generation = $2", [x.connection_id, r.replaces_generation]);
      if (now.rowCount !== 1) return no;
      // Where it begins: the chat as it stands now (its row is held by `lockAgent`, so nothing is written meanwhile). Nothing before it is
      // this connection's to read — not the chat's history, not what an assistant it replaces was shown, not what waited while none was
      // connected — and the reply that waited for such words is ended, as 断开 ends one: the owner writes again to this assistant.
      const at = await t.query<{ seq: string }>("select seq::text as seq from conversations where id = $1", [agent.conversationId]);
      const stale = await t.query<{ id: string; owner_id: string; conversation_id: string; offer_id: string | null }>(
        `select id, owner_id, conversation_id, offer_id::text as offer_id from agent_runs
          where agent_id = $1 and conversation_id = $2 and producer = 'external' and status = 'queued' and lane = 'own' and errand_id is null order by created_at, id`,
        [agent.id, agent.conversationId],
      );
      const connectionId = await newConnection(t, agent.ownerId, r.product, r.id, true, at.rows[0]!.seq);
      const left = await detach(t, agent.id, x.connection_id, connectionId, ["running"]);
      left.runs.push(...stale.rows.map((s) => ({ id: s.id, ownerId: s.owner_id, conversationId: s.conversation_id, status: "queued" as const, offerId: s.offer_id })));
      await t.query("update external_oauth_requests set connection_id = $2 where code_hash = $1", [hash, connectionId]);
      return { tokens: await issueTokens(t, { ownerId: agent.ownerId, agentId: agent.id, connectionId, generation: 1 }, null), ended: left };
    });
    if (done.again) app.log.warn({ metric: "cloud_code_reused" }, "external assistant: a spent code was shown again; what it made is ended");
    if (done.ended !== null) await endDetached(app, o.hub, done.ended);
    if (done.tokens !== null) app.log.info({ metric: "cloud_connected" }, "external assistant: connected");
    return done.tokens;
  }

  const refreshing = new WeakMap<FastifyRequest, string>();
  const perConnection = app.createRateLimit({
    max: Math.max(1, Math.round(REFRESHES_PER_MINUTE * config.rateLimitScale)),
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `cloud-refresh:${refreshing.get(req) ?? ""}`,
  });

  app.post(TOKEN_PATH, { bodyLimit: CLOUD_BODY_LIMIT }, async (req: FastifyRequest, reply) => {
    if (!(req.body instanceof URLSearchParams)) return refused(reply, 400, "invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
    const read = ofForm(req.body);
    const clientId = read("client_id");
    if (typeof clientId !== "string" || clientOf(clientId) === null) return refused(reply, 401, "invalid_client", "This client is not registered here.");
    if (!scopeOk(read("scope"))) return refused(reply, 400, "invalid_scope", "There is one scope.");
    if (!resourceOk(read("resource"))) return refused(reply, 400, "invalid_target", "Tokens are for Haiyo's own endpoint only.");
    let tokens: Tokens | null;
    const grant = read("grant_type");
    if (grant === "authorization_code") {
      const [code, verifier, redirectUri] = [read("code"), read("code_verifier"), read("redirect_uri")];
      if (typeof code !== "string" || redirectUri === undefined) return refused(reply, 400, "invalid_request", "A code is needed, once.");
      // (A missing or malformed verifier spends the code, as a wrong one does.)
      tokens = isSecret(code) ? await exchange({ code, clientId, verifier: typeof verifier === "string" ? verifier : "", redirectUri }) : null;
    } else if (grant === "refresh_token") {
      const raw = read("refresh_token");
      if (typeof raw !== "string") return refused(reply, 400, "invalid_request", "A refresh token is needed, once.");
      const admit = async (connectionId: string): Promise<boolean> => {
        refreshing.set(req, connectionId);
        const counted = await perConnection(req);
        return !("isExceeded" in counted && counted.isExceeded);
      };
      const got = isSecret(raw) ? await refreshTokens(app, o.hub, { raw, clientId, open: o.open(), admit }) : null;
      if (got === "slow") return reply.code(429).headers({ "retry-after": "60", "cache-control": "no-store", pragma: "no-cache" }).send({ error: "slow_down", error_description: "Refresh less often." });
      tokens = got;
    } else return refused(reply, 400, "unsupported_grant_type", "authorization_code or refresh_token.");
    if (tokens === null) return refused(reply, 400, "invalid_grant", "Connect again from your assistant.");
    return reply.headers({ "cache-control": "no-store", pragma: "no-cache" }).send(tokens);
  });
}

/** Whether `verifier` is what `challenge` was made from (RFC 7636 §4.6, S256). */
function proves(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  const made = Buffer.from(createHash("sha256").update(verifier, "ascii").digest("base64url"), "ascii");
  const kept = Buffer.from(challenge, "ascii");
  return made.length === kept.length && timingSafeEqual(made, kept);
}
