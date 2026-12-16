import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Actor } from "./actors.ts";

/**
 * A SCRIPTED ASSISTANT IN A VENDOR'S CLOUD (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"): it connects to
 * Haiyo knowing nothing but the address its owner pasted, and does what the vendors' documents say their clients do, in their order and
 * with their refusals. Read 2026-12-16:
 *  - claude.com/docs/connectors/building/authentication.md: a 401 starts it, `resource` must equal the address as pasted, the first
 *    authorization server only, its own client registered by DCR as a public one where CIMD is not offered, S256 always, form-encoded
 *    token requests, a refresh at a 401, `invalid_grant` for one that is over;
 *  - developers.openai.com/plugins/build/auth.md: `resource` on both requests, refused unless S256 is announced and unless every answer
 *    carries the very `iss` the metadata names;
 *  - docs.grok.com/grok-bot/mcp.md and forum.cursor.com 171877: DCR with three addresses, only one of them an https one;
 *  - modelcontextprotocol.io 2026-07-28 (`modern`: `_meta` on every request and the headers repeating it) and 2025-11-25 (`initialize`).
 * Nobody here reads the service's code or database: what it knows came in an answer.
 */
export const SITE = "http://localhost:5173";
export const ADDRESS = `${SITE}/api/mcp`;

export interface Vendor {
  /** What it registers with, as its own documents or reports show it. */
  registration: Record<string, unknown>;
  redirect: string;
  modern: boolean;
}
export const VENDORS = {
  claude_app: {
    registration: {
      client_name: "Claude",
      client_uri: "https://claude.ai",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    redirect: "https://claude.ai/api/mcp/auth_callback",
    modern: false,
  },
  chatgpt: {
    registration: {
      client_name: "ChatGPT",
      application_type: "web",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    redirect: "https://chatgpt.com/connector_platform_oauth_redirect",
    modern: true,
  },
  grok: {
    registration: {
      client_name: "Cursor",
      redirect_uris: ["cursor://anysphere.cursor-mcp/oauth/callback", "https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    redirect: "https://www.cursor.com/agents/mcp/oauth/callback",
    modern: false,
  },
} as const satisfies Record<string, Vendor>;

export interface Answer {
  status: number;
  headers: Record<string, unknown>;
  json: any;
}
export interface Begun {
  /** Where the client sends its owner's browser. */
  url: string;
  state: string;
  verifier: string;
}

const b64 = (n: number): string => randomBytes(n).toString("base64url");
export const challengeOf = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

export class CloudClient {
  clientId: string | null = null;
  access: string | null = null;
  refresh: string | null = null;
  metadata: any = null;
  private n = 0;

  constructor(
    private readonly app: FastifyInstance,
    readonly vendor: Vendor,
  ) {}

  /** One request from the vendor's servers: no cookie, no Origin. */
  async http(method: "GET" | "POST", url: string, o: { json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}): Promise<Answer> {
    const u = new URL(url);
    const res = await this.app.inject({
      method,
      url: u.pathname + u.search,
      headers: {
        ...(o.json === undefined ? {} : { "content-type": "application/json" }),
        ...(o.form === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
        ...o.headers,
      },
      ...(o.json === undefined ? {} : { payload: JSON.stringify(o.json) }),
      ...(o.form === undefined ? {} : { payload: new URLSearchParams(o.form).toString() }),
    });
    let json: any = null;
    try {
      json = res.body === "" ? null : JSON.parse(res.body);
    } catch {
      json = res.body;
    }
    return { status: res.statusCode, headers: res.headers, json };
  }

  /** One MCP request, as this vendor's revision of the protocol writes it. */
  rpc(method: string, params: Record<string, unknown> = {}, o: { token?: string | null; headers?: Record<string, string> } = {}): Promise<Answer> {
    const token = o.token === undefined ? this.access : o.token;
    const { modern } = this.vendor;
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "scripted", version: "1" }, "io.modelcontextprotocol/clientCapabilities": {} };
    return this.http("POST", ADDRESS, {
      json: { jsonrpc: "2.0", id: ++this.n, method, params: modern ? { ...params, _meta } : params },
      headers: {
        accept: "application/json, text/event-stream",
        ...(modern ? { "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}) } : method === "initialize" ? {} : { "mcp-protocol-version": "2025-11-25" }),
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...o.headers,
      },
    });
  }

  /** A tool's answer: what it says as data, and the same as text (both must say one thing). */
  async tool(name: string, args?: Record<string, unknown>): Promise<{ status: number; isError: boolean; said: any; raw: string }> {
    const res = await this.rpc("tools/call", { name, ...(args === undefined ? {} : { arguments: args }) });
    if (res.status !== 200 || res.json.result === undefined) return { status: res.status, isError: true, said: res.json?.error ?? res.json, raw: JSON.stringify(res.json) };
    const { content, structuredContent, isError } = res.json.result;
    const said = JSON.parse(content[0].text);
    if (structuredContent !== undefined && JSON.stringify(structuredContent) !== JSON.stringify(said)) throw new Error("the two forms of an answer differ");
    return { status: 200, isError: isError === true, said, raw: JSON.stringify(res.json) };
  }

  /** From nothing but the address: the 401, the two documents (each checked as the vendors check it). */
  async discover(): Promise<void> {
    const first = await this.rpc(this.vendor.modern ? "tools/list" : "initialize", this.vendor.modern ? {} : { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "scripted", version: "1" } }, { token: null });
    if (first.status !== 401) throw new Error(`a first request without a token was answered ${first.status}`);
    const where = /resource_metadata="([^"]+)"/.exec(String(first.headers["www-authenticate"]))?.[1];
    if (!where) throw new Error("the 401 does not say where to look");
    const resource = (await this.http("GET", where)).json;
    if (resource.resource !== ADDRESS) throw new Error("the resource is not the address its owner pasted");
    const issuer: string = resource.authorization_servers[0];
    const meta = (await this.http("GET", `${issuer}/.well-known/oauth-authorization-server`)).json;
    if (meta.issuer !== issuer) throw new Error("the issuer is not who the resource named");
    if (!meta.code_challenge_methods_supported?.includes("S256")) throw new Error("S256 is not announced");
    if (meta.authorization_response_iss_parameter_supported !== true) throw new Error("iss is not announced: this vendor would use another redirect address");
    if (!meta.token_endpoint_auth_methods_supported.includes("none")) throw new Error("no public client is taken");
    this.metadata = meta;
  }

  async register(): Promise<Answer> {
    const res = await this.http("POST", this.metadata.registration_endpoint, { json: this.vendor.registration });
    if (res.status === 201) {
      this.clientId = res.json.client_id;
      // (RFC 7591 §3.2.1: what was registered is what the answer says, not what was asked.)
      if (!res.json.redirect_uris.includes(this.vendor.redirect)) throw new Error("its own address was not registered");
    }
    return res;
  }

  /** The address its owner's browser is sent to; `over` changes or (null) leaves out a parameter. */
  begin(over: Record<string, string | null> = {}): Begun {
    const state = b64(24);
    const verifier = b64(32);
    const q: Record<string, string | null> = {
      response_type: "code",
      client_id: this.clientId!,
      redirect_uri: this.vendor.redirect,
      code_challenge: challengeOf(verifier),
      code_challenge_method: "S256",
      state,
      scope: "haiyo.agent",
      resource: ADDRESS,
      ...over,
    };
    const url = new URL(this.metadata.authorization_endpoint);
    for (const [k, v] of Object.entries(q)) if (v !== null) url.searchParams.set(k, v);
    return { url: url.href, state, verifier };
  }

  /** The browser came back: the answer is checked as RFC 9207 §2.4 has it, and the code taken out. */
  callback(begun: Begun, redirect: string): string {
    const back = new URL(redirect);
    if (`${back.origin}${back.pathname}` !== this.vendor.redirect) throw new Error("the browser was sent somewhere else");
    if (back.searchParams.get("iss") !== this.metadata.issuer) throw new Error("the answer does not say who it is from");
    if (back.searchParams.get("state") !== begun.state) throw new Error("the answer is not to this request");
    const error = back.searchParams.get("error");
    if (error !== null) throw new Error(error);
    return back.searchParams.get("code")!;
  }

  async token(form: Record<string, string>): Promise<Answer> {
    const res = await this.http("POST", this.metadata.token_endpoint, { form: { client_id: this.clientId!, resource: ADDRESS, ...form } });
    if (res.status === 200) {
      this.access = res.json.access_token;
      this.refresh = res.json.refresh_token;
    }
    return res;
  }
  exchange(begun: Begun, code: string): Promise<Answer> {
    return this.token({ grant_type: "authorization_code", code, code_verifier: begun.verifier, redirect_uri: this.vendor.redirect });
  }
  refreshNow(refresh = this.refresh!): Promise<Answer> {
    return this.token({ grant_type: "refresh_token", refresh_token: refresh });
  }
}

/** The owner's browser, signed in to Haiyo: it follows the vendor's link to Haiyo's page, and the page asks and answers with its cookie. */
export function browserOf(app: FastifyInstance, owner: { cookie: string }) {
  const call = async (method: "GET" | "POST", url: string, body?: unknown) => {
    const res = await app.inject({ method, url, headers: { cookie: owner.cookie, origin: SITE }, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };
  return {
    call,
    /** Opens the vendor's link: the handle Haiyo's page is given after the `#`; null when it is sent there with none. Throws elsewhere. */
    async open(url: string): Promise<string | null> {
      const u = new URL(url);
      const res = await app.inject({ method: "GET", url: u.pathname + u.search, headers: { cookie: owner.cookie } });
      if (res.statusCode !== 302) throw new Error(`the sign-in was answered ${res.statusCode}`);
      const to = new URL(String(res.headers.location));
      if (to.origin !== SITE || to.pathname !== "/connect") throw new Error(`sent on to ${to.origin}${to.pathname}${to.search}`);
      return to.hash === "" ? null : to.hash.slice(1);
    },
    ask: (request: string) => call("POST", "/api/external/grants", { request }),
    approve: (request: string, choice: { agentId: string } | { name: string; namePart: string }) => call("POST", "/api/external/grants/approve", { request, ...choice }),
    deny: (request: string) => call("POST", "/api/external/grants/deny", { request }),
  };
}

let parts = 0;
/** The whole way, once: from the address to tokens, for `owner`, with a new Agent named `name` (or an existing one). */
export async function connect(app: FastifyInstance, owner: Actor, vendor: Vendor, choice: { agentId: string } | { name: string } = { name: "云上的助手" }): Promise<{ client: CloudClient; agentId: string; conversationId: string; begun: Begun; code: string }> {
  const client = new CloudClient(app, vendor);
  await client.discover();
  const registered = await client.register();
  if (registered.status !== 201) throw new Error(`not registered: ${registered.status}`);
  const { begun, code, agentId } = await consent(app, owner, client, choice);
  const got = await client.exchange(begun, code);
  if (got.status !== 200) throw new Error(`no tokens: ${got.status} ${JSON.stringify(got.json)}`);
  const { rows } = await app.deps.db.query<{ id: string }>("select conversation_id as id from agent_conversations where agent_id = $1", [agentId]);
  return { client, agentId, conversationId: rows[0]!.id, begun, code };
}

/** The owner's part: the link opened, the page read, 连接 pressed. The code as the client got it. */
export async function consent(app: FastifyInstance, owner: { cookie: string }, client: CloudClient, choice: { agentId: string } | { name: string }): Promise<{ begun: Begun; code: string; agentId: string }> {
  const browser = browserOf(app, owner);
  const begun = client.begin();
  const request = await browser.open(begun.url);
  if (request === null) throw new Error("the page was given no request");
  const seen = await browser.ask(request);
  if (seen.status !== 200) throw new Error(`the page was refused: ${seen.status} ${JSON.stringify(seen.json)}`);
  const done = await browser.approve(request, "agentId" in choice ? choice : { name: choice.name, namePart: `cloud${++parts}` });
  if (done.status !== 200) throw new Error(`连接 was refused: ${done.status} ${JSON.stringify(done.json)}`);
  const code = client.callback(begun, done.json.redirect);
  const { rows } = await app.deps.db.query<{ agent_id: string }>("select agent_id from external_oauth_requests where code_hash = encode(sha256(convert_to($1, 'UTF8')), 'hex')", [code]);
  return { begun, code, agentId: rows[0]!.agent_id };
}
