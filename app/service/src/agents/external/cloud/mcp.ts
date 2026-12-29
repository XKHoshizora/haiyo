import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../../../errors.ts";
import { bearer, isRequest, rpcError, type RpcRequest } from "../../../mcp/server.ts";
import { accountEligible } from "../../../session.ts";
import { answer, look, textProblem, type Answered } from "./chat.ts";
import { grantOf, type Grant } from "./grant.ts";
import { CLOUD_BODY_LIMIT, RESOURCE_METADATA_PATH, type CloudDeps } from "./oauth.ts";
import { CLOUD_MCP_PATH, CLOUD_SCOPE } from "./products.ts";

/**
 * THE ENDPOINT an assistant in a vendor's cloud calls (docs/design/2026-12-13-haiyo-mcp-connector.md, "First slice, 2026-12-16"): remote
 * MCP over Streamable HTTP, one JSON-RPC request a POST, one JSON answer, no stream and no session (GET and DELETE 405). Both ages of the
 * protocol are served, each request by what it carries: the `initialize` handshake (2025-03-26 to 2025-11-25), and 2026-07-28, where
 * every request names its version in `_meta` and repeats its method in the headers.
 *
 * Who calls is read from the access token alone (grant.ts `grantOf`), before the body is: a cookie is never looked at, so a page in the
 * owner's browser can do nothing here, and the run token of the other endpoint (mcp/server.ts) opens nothing here nor this one's there.
 * Anything but a live token is 401 with where to sign in, which is what makes a client start: also when the connection ends while a call is
 * on its way, since each tool asks the grant again where it reads or writes (`grantOf`, held).
 *
 * Two tools (chat.ts). Every sentence an answer carries besides the owner's lines is written in this file and repeats nothing it was
 * sent. No input can name an Agent, an owner, a conversation or a recipient: an argument that is not in the schema is refused whole.
 */
const LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const MODERN = "2026-07-28";
const SUPPORTED = [MODERN, ...LEGACY];
const VERSION_KEY = "io.modelcontextprotocol/protocolVersion";
const SERVER_INFO = { name: "haiyo", title: "Haiyo", version: "1" };
/** Calls a minute one connection may make: an assistant looping on a tool is stopped here. */
const CALLS_PER_MINUTE = 60;

export const WAITING_TOOL = "haiyo_waiting";
export const ANSWER_TOOL = "haiyo_answer";

const INSTRUCTIONS =
  "Haiyo is a chat app. Here you are one of your owner's Agents, with one private chat: you and your owner. When your owner asks you to check Haiyo (or on a schedule they set), call haiyo_waiting, then answer what waits with haiyo_answer. Your owner reads the answer in Haiyo. Nobody else writes to you through here, and nothing you send through here reaches anybody else.";

const line = {
  type: "object",
  properties: {
    text: { type: "string", description: "What your owner typed." },
    at: { type: "string", description: "When, ISO 8601." },
    notShown: { type: "array", items: { type: "string", enum: ["quote", "file", "forward"] }, description: "What came with it in Haiyo and is not available here. forward: your owner passed on somebody else's message, with no words of their own." },
  },
  required: ["text", "at"],
  additionalProperties: false,
} as const;
const TOOLS = [
  {
    name: WAITING_TOOL,
    title: "Check Haiyo for messages from your owner",
    description:
      "Lists what your owner wrote to you in your private chat on Haiyo and has not been answered, with a few of their earlier lines for context. Only your owner's own typed words are shown. Changes nothing.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: {
      type: "object",
      properties: {
        waiting: {
          type: "array",
          items: { type: "object", properties: { item: { type: "string", description: "Pass this to haiyo_answer." }, lines: { type: "array", items: line } }, required: ["item", "lines"], additionalProperties: false },
        },
        earlier: { type: "array", items: line },
        next: { type: "string" },
      },
      required: ["waiting", "earlier", "next"],
      additionalProperties: false,
    },
    annotations: { title: "Check Haiyo for messages from your owner", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: ANSWER_TOOL,
    title: "Answer your owner on Haiyo",
    description: "Posts one answer in your private chat with your owner on Haiyo, to everything in the item. Only your owner reads it. An item is answered once.",
    inputSchema: {
      type: "object",
      properties: { item: { type: "string", description: "The item from haiyo_waiting, copied exactly." }, text: { type: "string", description: "Your answer, up to 8000 characters. Markdown is shown." } },
      required: ["item", "text"],
      additionalProperties: false,
    },
    outputSchema: { type: "object", properties: { status: { type: "string", enum: ["posted", "answered"] }, next: { type: "string" } }, required: ["status", "next"], additionalProperties: false },
    annotations: { title: "Answer your owner on Haiyo", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

/** Every sentence of ours an assistant may read. Fixed: none is put together from anything a person or the caller wrote. */
const SAYS = {
  answerThese: "These are your owner's own words. Answer them with haiyo_answer.",
  nothing: "Nothing is waiting.",
  paused: "Your owner has paused you in Haiyo. Nothing can be answered until they resume you there.",
  terms: "Haiyo's terms have changed. Your owner needs to open Haiyo and accept them first.",
  posted: "Your owner can read it in Haiyo now.",
  answered: "This was answered already. Nothing more to send.",
  changed: "Your owner has written more since you looked, so nothing was sent. Call haiyo_waiting again and answer all of it.",
  gone: "Nothing of that name is waiting any more, so nothing was sent. Call haiyo_waiting to see what is.",
  unavailable: "Haiyo could not post this just now. Try again in a minute.",
  empty: "The answer is empty. Send some text.",
  long: "The answer is longer than 8000 characters. Send a shorter one.",
  marked: "The answer contains Haiyo's own markup (a tag starting with af-). Send it without.",
  arguments: "The arguments do not fit this tool. Use exactly the fields its schema lists.",
} as const;

interface Said {
  output: Record<string, unknown>;
  isError?: true;
}
/** The connection ended while the call was on its way: answered as a token that opens nothing. */
const REVOKED = Symbol("revoked");
const fails = (next: string): Said => ({ output: { next }, isError: true });

export function registerCloudMcp(app: FastifyInstance, o: CloudDeps): void {
  const { db, config } = app.deps;
  const challenge = `Bearer resource_metadata="${new URL(config.appOrigin).origin}${RESOURCE_METADATA_PATH}", scope="${CLOUD_SCOPE}"`;
  const callers = new WeakMap<FastifyRequest, { token: string; grant: Grant }>();
  const perConnection = app.createRateLimit({
    max: Math.max(1, Math.round(CALLS_PER_MINUTE * config.rateLimitScale)),
    timeWindow: "1 minute",
    keyGenerator: (req: FastifyRequest) => `cloud:${callers.get(req)?.grant.connectionId ?? ""}`,
  });

  app.route({ method: ["GET", "DELETE"], url: CLOUD_MCP_PATH, handler: async (_req, reply) => reply.code(405).header("allow", "POST").send() });

  app.post(
    CLOUD_MCP_PATH,
    {
      bodyLimit: CLOUD_BODY_LIMIT,
      // Before the body is read, and after the site's ceiling per address (an `onRequest` hook of its own): nobody without a live token
      // makes this parse anything.
      preParsing: async (req, reply, payload) => {
        const token = bearer(req.headers.authorization);
        const grant = await grantOf(db, token, o.open());
        if (token === null || grant === null) {
          void reply.header("www-authenticate", token === null ? challenge : `${challenge}, error="invalid_token"`);
          throw new AppError(401, "unauthorized");
        }
        callers.set(req, { token, grant });
        return payload;
      },
    },
    async (req, reply) => {
      const { token, grant } = callers.get(req)!;
      const counted = await perConnection(req);
      if ("isExceeded" in counted && counted.isExceeded) {
        void reply.header("retry-after", "60");
        throw new AppError(429, "rate_limited");
      }
      const body: unknown = req.body;
      if (!isRequest(body)) return reply.code(400).send(rpcError(null, -32600, "one JSON-RPC 2.0 request a POST"));
      if (body.id === undefined) return reply.code(202).send();
      const modern = modernity(req, body);
      if (modern === "refused") return refuseModern(req, body, reply);
      const ok = (result: Record<string, unknown>) =>
        reply.code(200).send({ jsonrpc: "2.0", id: body.id, result: modern ? { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } } : result });
      /** (2026-07-28: what may be kept, for how long and by whom. The two lists are the same for everybody.) */
      const kept = modern ? { ttlMs: 300_000, cacheScope: "public" } : {};
      switch (body.method) {
        case "initialize": {
          if (modern) break;
          const asked = (body.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
          const version = (LEGACY as readonly unknown[]).includes(asked) ? asked : LEGACY[0];
          return ok({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
        }
        case "server/discover":
          if (!modern) break;
          return ok({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...kept });
        case "ping":
          return ok({});
        case "tools/list":
          return ok({ tools: TOOLS, ...kept });
        case "tools/call": {
          const params = body.params as { name?: unknown; arguments?: unknown } | undefined;
          const said = await call(token, grant, params?.name, params?.arguments);
          if (said === null) return reply.code(200).send(rpcError(body.id, -32602, "unknown tool"));
          if (said === REVOKED) {
            void reply.header("www-authenticate", `${challenge}, error="invalid_token"`);
            throw new AppError(401, "unauthorized");
          }
          return ok({ content: [{ type: "text", text: JSON.stringify(said.output) }], ...(said.isError ? { isError: true } : { structuredContent: said.output }) });
        }
      }
      return reply.code(modern ? 404 : 200).send(rpcError(body.id, -32601, "method not found"));
    },
  );

  /** One tool's answer; null: no such tool. A failure nobody foresaw is said as one to try again, with nothing of the error in it. */
  async function call(token: string, grant: Grant, name: unknown, given: unknown): Promise<Said | typeof REVOKED | null> {
    if (name !== WAITING_TOOL && name !== ANSWER_TOOL) return null;
    const args = given === undefined ? {} : typeof given === "object" && given !== null && !Array.isArray(given) ? (given as Record<string, unknown>) : null;
    try {
      if (!(await accountEligible(db, grant.ownerId, config.legal.required))) return fails(SAYS.terms);
      if (args === null) return fails(SAYS.arguments);
      if (name === WAITING_TOOL) {
        if (Object.keys(args).length > 0) return fails(SAYS.arguments);
        if (grant.paused) return { output: { waiting: [], earlier: [], next: SAYS.paused } };
        // Read with the grant asked again and held: a 断开 that ends it waits for this, or this finds it ended and reads nothing.
        const seen = await db.tx(async (t) => {
          const now = await grantOf(t, token, o.open(), true);
          return now === null || now.connectionId !== grant.connectionId ? null : look(t, now);
        });
        if (seen === null) return REVOKED;
        return { output: { ...seen, next: seen.waiting.length > 0 ? SAYS.answerThese : SAYS.nothing } };
      }
      const { item, text, ...more } = args;
      if (typeof item !== "string" || typeof text !== "string" || Object.keys(more).length > 0) return fails(SAYS.arguments);
      const problem = textProblem(text);
      if (problem !== null) return fails(SAYS[problem]);
      const came: Answered = await answer(app, token, grant, o.open(), item, text);
      app.log.info({ metric: "cloud_answer", outcome: came }, "external assistant: an answer was sent");
      if (came === "revoked") return REVOKED;
      return came === "posted" || came === "answered" ? { output: { status: came, next: SAYS[came] } } : fails(SAYS[came]);
    } catch {
      app.log.error({ code: "cloud_tool", tool: name }, "external assistant: a tool failed");
      return fails(SAYS.unavailable);
    }
  }
}

// ───────── the two ages of the protocol

const header = (req: FastifyRequest, name: string): string | null => {
  const v = req.headers[name];
  return typeof v === "string" ? v : null;
};
const metaOf = (body: RpcRequest): Record<string, unknown> | null => {
  const meta = (body.params as { _meta?: unknown } | null | undefined)?._meta;
  return typeof meta === "object" && meta !== null ? (meta as Record<string, unknown>) : null;
};
/** A header's value as it was before it was made safe for one (2026-07-28, "Value Encoding"). */
const decoded = (v: string | null): string | null => {
  const m = v === null ? null : /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  return m ? Buffer.from(m[1]!, "base64").toString("utf8") : v;
};

/**
 * How a request is to be read: by its own `_meta` (2026-07-28: true, when what its headers say is what it says), as one of a client that
 * shook hands (false), or not at all (`refused`: `refuseModern` says why, in the words that let a client correct itself).
 */
function modernity(req: FastifyRequest, body: RpcRequest): boolean | "refused" {
  const named = metaOf(body)?.[VERSION_KEY];
  const head = header(req, "mcp-protocol-version");
  if (named === undefined) return head === null || (LEGACY as readonly string[]).includes(head) || body.method === "initialize" ? false : "refused";
  if (named !== MODERN || !headersAgree(req, body)) return "refused";
  const capabilities = metaOf(body)!["io.modelcontextprotocol/clientCapabilities"];
  return typeof capabilities === "object" && capabilities !== null ? true : "refused";
}
function headersAgree(req: FastifyRequest, body: RpcRequest): boolean {
  if (header(req, "mcp-protocol-version") !== metaOf(body)?.[VERSION_KEY] || header(req, "mcp-method") !== body.method) return false;
  return body.method !== "tools/call" || decoded(header(req, "mcp-name")) === (body.params as { name?: unknown }).name;
}
function refuseModern(req: FastifyRequest, body: RpcRequest, reply: FastifyReply) {
  void reply.code(400);
  const named = metaOf(body)?.[VERSION_KEY] ?? header(req, "mcp-protocol-version");
  if (named !== MODERN) {
    // (The version asked for is said back only when it looks like one.)
    const requested = typeof named === "string" && /^[0-9A-Za-z.-]{1,32}$/.test(named) ? { requested: named } : {};
    return reply.send({ jsonrpc: "2.0", id: body.id, error: { code: -32022, message: "Unsupported protocol version", data: { supported: SUPPORTED, ...requested } } });
  }
  if (!headersAgree(req, body)) return reply.send(rpcError(body.id, -32020, "Header mismatch: the headers do not repeat what the body says"));
  return reply.send(rpcError(body.id, -32602, "clientCapabilities is missing from _meta"));
}
